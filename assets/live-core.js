/* PickleCue live events — shared web client.
 *
 * One Supabase backend for app + web. Public pages read through the
 * anon-callable snapshot RPCs (live_tournament_snapshot / live_league_snapshot,
 * privacy enforced server-side by can_access_*); writes go ONLY through the
 * SECURITY DEFINER RPCs (record_score_event / undo_last_score_event), never
 * direct table writes. Live updates arrive as tiny broadcast pings on
 * live:t:<id> / live:l:<id> — on ping, we refetch the snapshot (debounced).
 */
(function () {
  'use strict';

  var SUPABASE_URL = 'https://uejmhtdfbqbotvbqvfja.supabase.co';
  var SUPABASE_ANON = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InVlam1odGRmYnFib3R2YnF2ZmphIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NjcyMjYzMjAsImV4cCI6MjA4MjgwMjMyMH0.oSZlTczSfIe1Jls0DSG6br1pVLKZ1F6e_DOPgndPdOc';

  var client = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON, {
    auth: { persistSession: true, autoRefreshToken: true },
  });

  // ---- data -----------------------------------------------------------------

  // matchId -> { format, p1, p2 } from the last snapshot, so a final score can
  // be routed to the right RPC without another read (s38).
  var matchInfo = {};

  async function tournamentSnapshot(id) {
    var r = await client.rpc('live_tournament_snapshot', { p_tournament_id: id });
    if (r.error) throw r.error;
    var snap = r.data;
    if (snap && snap.tournament && snap.matches) {
      snap.matches.forEach(function (m) {
        matchInfo[m.id] = { format: snap.tournament.format, p1: m.participant1_id, p2: m.participant2_id, summary: m.score_summary || null };
      });
    }
    return snap; // null = not found / no access
  }

  async function leagueSnapshot(id) {
    var r = await client.rpc('live_league_snapshot', { p_league_id: id });
    if (r.error) throw r.error;
    return r.data;
  }

  // Double elimination (s38): a result must move the loser into the losers'
  // bracket too. Only record_tournament_match_result_v2 does that (the apps
  // use it as well); record_score_event only advances the winner.
  async function recordDoubleElimResult(opts, p1, p2) {
    if (opts.score1 === opts.score2) throw new Error('A final score can’t be tied.');
    var r = await client.rpc('record_tournament_match_result_v2', {
      p_match_id: opts.matchId,
      p_winner_id: opts.score1 > opts.score2 ? p1 : p2,
      p_score_summary: opts.score1 + '-' + opts.score2,
      p_score1: opts.score1,
      p_score2: opts.score2,
      p_source: 'web',
    });
    if (r.error) {
      var msg = r.error.message || '';
      if (/INVALID_SOURCE/.test(msg)) {
        throw new Error('Double-elimination results can’t be saved from the web yet. Record this result in the PickleCue app.');
      }
      if (/RESULT_CONFLICT/.test(msg)) {
        throw new Error('This match already has a different winner. To change it, open the bracket in the PickleCue app and reopen it from this match.');
      }
      r.error.status = r.status;
      throw r.error;
    }
    var status = r.data && r.data.status;
    if (status === 'already_recorded') {
      // v2 leaves an already-completed match alone when the winner is the
      // same. A different score with the same winner is an organizer's
      // correction: save it the way the organizer page always has.
      var known = matchInfo[opts.matchId];
      if (!known || known.summary !== opts.score1 + '-' + opts.score2) {
        var c = await client.rpc('record_score_event', {
          p_scope: 'tournament', p_match_id: opts.matchId, p_event_type: 'score_corrected',
          p_score1: opts.score1, p_score2: opts.score2, p_game: opts.game ?? null,
          p_note: opts.note ?? null, p_source: 'web',
        });
        if (c.error) throw c.error;
        return c.data;
      }
    }
    return { status: status, live: { score1: opts.score1, score2: opts.score2, event_type: 'match_completed' } };
  }

  async function recordScoreEvent(opts) {
    var de = opts.scope === 'tournament' && opts.eventType === 'match_completed';
    var info = de ? matchInfo[opts.matchId] : null;
    if (info && info.format === 'double_elimination') {
      return recordDoubleElimResult(opts, info.p1, info.p2);
    }
    var args = {
      p_scope: opts.scope,               // 'tournament' | 'league'
      p_match_id: opts.matchId,
      p_event_type: opts.eventType,      // point_added | point_removed | game_completed | match_started | match_completed | score_corrected
      p_score1: opts.score1 ?? null,
      p_score2: opts.score2 ?? null,
      p_game: opts.game ?? null,
      p_note: opts.note ?? null,
      p_source: 'web',
    };
    // Idempotency key (score_events unique (match_id, client_event_id),
    // migration 20260901120000). A retry with the same key is a server replay,
    // never a second point.
    if (opts.clientEventId) args.p_client_event_id = opts.clientEventId;
    // A half-open mobile connection can hang a request for minutes; give up
    // after timeoutMs so the caller's retry (same key) can take over. The
    // abort surfaces as status 0, which isTransientError treats as retryable.
    var call = function () {
      var q = client.rpc('record_score_event', args);
      if (opts.timeoutMs && typeof AbortSignal !== 'undefined' && AbortSignal.timeout) {
        q = q.abortSignal(AbortSignal.timeout(opts.timeoutMs));
      }
      return q;
    };
    // Invariant: record_score_event accepts p_client_event_id (migration
    // 20260901120000). Never strip it on a retry — a PGRST202 on the first
    // attempt could still mean the write landed, and a retry without the
    // idempotency key would double-count.
    var r = await call();
    if (r.error) {
      // No snapshot for this match on this page: the server says it is double
      // elimination, so read its seats and record it the DE way.
      if (de && (r.error.hint === 'DE_RESULT_RPC' || /record_tournament_match_result_v2/.test(r.error.message || ''))) {
        var m = await client.from('tournament_matches').select('participant1_id,participant2_id').eq('id', opts.matchId).maybeSingle();
        if (m.error || !m.data) throw (m.error || r.error);
        return recordDoubleElimResult(opts, m.data.participant1_id, m.data.participant2_id);
      }
      r.error.status = r.status;
      throw r.error;
    }
    return r.data;
  }

  /** True when a failed write is worth retrying (network down, timeout, 5xx,
   *  rate limit) rather than a server refusal (auth, validation, completed). */
  function isTransientError(e) {
    if (!e) return false;
    var st = e.status;
    if (st === 408 || st === 429 || (st >= 500 && st < 600)) return true;
    if (e.code) return false;            // Postgres / PostgREST refusal
    return st === 0 || st === undefined || /fetch|network|timeout|offline|load failed/i.test(String(e.message || ''));
  }

  /** True when a write failed because the session is missing or expired
   *  (keep the change and resend after sign-in instead of dropping it). */
  function isAuthError(e) {
    if (!e) return false;
    // 401 = no/expired JWT (PostgREST also answers an anon 42501 with 401).
    // 403 is NOT here: that is a signed-in user the server refused.
    return e.status === 401 || /^PGRST30/.test(String(e.code || '')) || e.code === '28000';
  }

  async function undoLastScoreEvent(scope, matchId) {
    var r = await client.rpc('undo_last_score_event', { p_scope: scope, p_match_id: matchId });
    if (r.error) throw r.error;
    return r.data;
  }

  // ---- realtime -------------------------------------------------------------

  /**
   * Subscribe to the live ping channel for an event.
   * kind: 't' | 'l'; isPublic decides public vs private broadcast channel.
   * onPing fires debounced; onState receives 'live' | 'connecting' | 'offline'.
   *
   * onScore (optional, instant-sync Option 1): the database now broadcasts each
   * saved score as event 'score' = { match_id, seq, event_type, game_number,
   * live: {score1, score2, game, event_type, at} | null, at } (migration
   * 20261113210000_live_score_broadcast.sql). `live` is the match's full current
   * score (undo-aware), so a page can paint it with NO refetch. Versions are
   * applied per match: an older or repeated seq is dropped (the newer score
   * always wins); a skipped seq is painted and then healed with one snapshot
   * refetch (onPing). Lifecycle events (start/complete/discard/game end) also
   * refetch, since they change more than the score. When onScore is given and
   * a 'score' message has arrived, the legacy 'change' ping for score_events is
   * ignored (the 'score' message replaces it); before that (migration not yet
   * applied) pings keep refetching. Pings for match/standings rows always
   * refetch. Without onScore, 'score' messages are ignored (pings cover them).
   * Reconnect (SUBSCRIBED), tab wake and the 60 s poll still refetch.
   * Returns an unsubscribe function.
   */
  function subscribeLive(kind, id, isPublic, onPing, onState, onScore) {
    var topic = 'live:' + kind + ':' + id;
    var debounceTimer = null;
    var pollTimer = null;
    var channel = null;
    var stopped = false;

    // Leading-edge + trailing coalesce. An idle→first ping fires onPing
    // immediately so a score change the user is watching doesn't eat a
    // 250 ms floor before the refetch starts. Pings arriving inside a
    // 250 ms window coalesce: one idle→burst sequence produces at most
    // 1 leading + 1 trailing refetch (2 total), so the backend stays
    // safe even if the app sends point-added, game-completed, match-
    // started in quick succession.
    //
    // nowMs(): prefer monotonic performance.now() so an NTP step or a
    // system-clock change can never make `since` negative and defer the
    // trailing timer by minutes. Date.now() as fallback for old envs.
    var COALESCE_MS = 250;
    var nowMs = (typeof performance !== 'undefined' && performance.now)
      ? function () { return performance.now(); }
      : function () { return Date.now(); };
    var lastRun = -Infinity;
    function ping() {
      var now = nowMs();
      var since = now - lastRun;
      if (since >= COALESCE_MS) {
        lastRun = now;
        onPing();
      } else if (!debounceTimer) {
        debounceTimer = setTimeout(function () {
          debounceTimer = null;
          if (stopped) return;
          lastRun = nowMs();
          onPing();
        }, COALESCE_MS - since);
      }
    }

    // ---- instant scores (Option 1) ----
    var lastSeq = {}; // match_id -> highest seq applied
    var REFETCH_TYPES = { match_started: 1, match_resumed: 1, match_completed: 1, match_discarded: 1, game_completed: 1 };

    // Only trust 'score' to replace the score_events ping once one has
    // actually arrived: until the migration is applied (or after a rollback)
    // the server sends pings only, and they must keep refetching.
    var sawScore = false;

    function onChange(msg) {
      var p = msg && msg.payload;
      if (onScore && sawScore && p && p.table === 'score_events') return; // covered by 'score'
      ping();
    }

    function onScoreMessage(msg) {
      if (stopped) return;
      // Pages without onScore already refetch on the matching 'change' ping;
      // reacting here too would double their snapshot load.
      if (!onScore) return;
      sawScore = true;
      var p = msg && msg.payload;
      if (!p || !p.match_id) { ping(); return; }
      var seq = typeof p.seq === 'number' ? p.seq : null;
      var prev = lastSeq[p.match_id];
      if (seq != null && prev != null && seq <= prev) return; // stale or duplicate
      var gap = seq != null && prev != null && seq > prev + 1;
      if (seq != null) lastSeq[p.match_id] = seq;
      var painted = false;
      try { painted = onScore(p) !== false; } catch (e) { painted = false; }
      if (!painted || gap || seq == null || REFETCH_TYPES[p.event_type]) ping();
    }

    // Reconnect fallback. Only the CURRENT channel may schedule it, and only
    // one retry is pending at a time. Before this guard, removing the old
    // channel fired CLOSED on it, that CLOSED scheduled another connect(), and
    // so on: one channel error became a leave/join + snapshot refetch +
    // "Reconnecting\u2026" flash every 4 s, forever. realtime-js also rejoins
    // by itself after an error; when that works first (SUBSCRIBED), the pending
    // fallback is cancelled. The old channel is fully torn down before the new
    // one is made, because client.channel(topic) hands back any channel that
    // is still registered under the same topic.
    var retryTimer = null;
    function scheduleRetry() {
      if (!retryTimer && !stopped) retryTimer = setTimeout(connect, 4000);
    }
    function connect() {
      retryTimer = null;
      if (stopped) return;
      var old = channel;
      channel = null;
      var removed = old
        ? client.removeChannel(old).catch(function () {}).then(function () {
            try { if (client.getChannels().indexOf(old) !== -1) old.teardown(); } catch (_) {}
          })
        : Promise.resolve();
      removed.then(function () {
        if (stopped || channel) return;
        var ch = client
          .channel(topic, { config: { broadcast: { self: true }, private: !isPublic } })
          .on('broadcast', { event: 'change' }, onChange)
          .on('broadcast', { event: 'score' }, onScoreMessage);
        channel = ch;
        ch.subscribe(function (status) {
          if (stopped || ch !== channel) return; // a replaced channel: ignore
          if (status === 'SUBSCRIBED') {
            clearTimeout(retryTimer); retryTimer = null;
            onState && onState('live');
            ping(); // catch anything missed while connecting
          } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
            onState && onState('connecting');
            scheduleRetry();
          }
        });
      });
    }
    connect();

    // Safety net: refetch when the tab wakes up, and slow-poll as backstop.
    function onVisible() { if (document.visibilityState === 'visible') ping(); }
    document.addEventListener('visibilitychange', onVisible);
    pollTimer = setInterval(ping, 60000);

    return function unsubscribe() {
      stopped = true;
      clearTimeout(debounceTimer);
      clearTimeout(retryTimer);
      clearInterval(pollTimer);
      document.removeEventListener('visibilitychange', onVisible);
      if (channel) client.removeChannel(channel);
    };
  }

  // ---- auth -----------------------------------------------------------------

  async function currentUser() {
    var r = await client.auth.getUser();
    return r.data ? r.data.user : null;
  }

  async function signIn(email, password) {
    var r = await client.auth.signInWithPassword({ email: email, password: password });
    if (r.error) throw r.error;
    await client.realtime.setAuth(); // private channels need the fresh JWT
    return r.data.user;
  }

  /** Passwordless: email a one-tap sign-in link that returns to this page. */
  async function sendMagicLink(email) {
    var redirect = location.origin.indexOf('http') === 0
      ? location.origin + location.pathname + location.search
      : 'https://www.picklecue.com/organizer.html';
    var r = await client.auth.signInWithOtp({
      email: email,
      options: { emailRedirectTo: redirect, shouldCreateUser: false },
    });
    if (r.error) throw r.error;
    return true;
  }

  /** Same Apple/Google buttons as the app, on the web. */
  async function signInWithProvider(provider) {
    var redirect = location.origin.indexOf('http') === 0
      ? location.origin + location.pathname + location.search
      : 'https://www.picklecue.com/organizer.html';
    var r = await client.auth.signInWithOAuth({
      provider: provider,
      options: { redirectTo: redirect },
    });
    if (r.error) throw r.error; // browser redirects on success
  }

  /**
   * Shared sign-in card: Apple + Google, email+password, and magic link.
   * opts: { title, blurb, onSignedIn }
   */
  function renderAuthCard(container, opts) {
    opts = opts || {};
    container.innerHTML =
      '<div class="auth-card"><h1>' + esc(opts.title || 'Sign in') + '</h1>' +
      '<p>' + esc(opts.blurb || 'Use the same PickleCue account as the app.') + '</p>' +
      '<div class="auth-providers">' +
      '<button class="btn block auth-apple" id="pcAuthApple">\uF8FF Continue with Apple</button>' +
      '<button class="btn block ghost" id="pcAuthGoogle">Continue with Google</button>' +
      '</div>' +
      '<div class="auth-divider"><span>or use your email</span></div>' +
      '<div class="field"><label>Email</label><input id="pcAuthEmail" type="email" autocomplete="email"></div>' +
      '<div class="field"><label>Password</label><input id="pcAuthPw" type="password" autocomplete="current-password" placeholder="Leave blank to get a sign-in link"></div>' +
      '<button class="btn primary block" id="pcAuthGo">Sign in</button>' +
      '<button class="btn ghost block" id="pcAuthMagic" style="margin-top:8px">Email me a sign-in link</button>' +
      '<p class="err" id="pcAuthErr"></p><p class="ok" id="pcAuthOk"></p>' +
      '<p style="font-size:12px;color:var(--ink-mute);margin-top:10px">No password? Signed up with Apple or Google in the app? Use the matching button above, or the sign-in link \u2014 it works for every account.</p></div>';

    var err = function (m) { container.querySelector('#pcAuthErr').textContent = m || ''; };
    var ok = function (m) { container.querySelector('#pcAuthOk').textContent = m || ''; };

    container.querySelector('#pcAuthApple').addEventListener('click', function () {
      err(''); signInWithProvider('apple').catch(function (e) {
        err('Apple sign-in isn\u2019t available on the web yet \u2014 use Google, your password, or a sign-in link. (' + (e.message || e) + ')');
      });
    });
    container.querySelector('#pcAuthGoogle').addEventListener('click', function () {
      err(''); signInWithProvider('google').catch(function (e) { err(e.message || 'Google sign-in failed.'); });
    });
    container.querySelector('#pcAuthGo').addEventListener('click', doPassword);
    container.querySelector('#pcAuthPw').addEventListener('keydown', function (e) { if (e.key === 'Enter') doPassword(); });
    container.querySelector('#pcAuthMagic').addEventListener('click', async function () {
      err(''); ok('');
      var email = container.querySelector('#pcAuthEmail').value.trim();
      if (!email) { err('Enter your email first, then tap the link button.'); return; }
      this.disabled = true;
      try {
        await sendMagicLink(email);
        ok('Check your email \u2014 tap the sign-in link and you\u2019ll land right back here.');
      } catch (e) {
        err(e.message === 'Signups not allowed for otp'
          ? 'No PickleCue account uses that email \u2014 sign up in the app first.'
          : (e.message || 'Couldn\u2019t send the link.'));
        this.disabled = false;
      }
    });
    async function doPassword() {
      err(''); ok('');
      var email = container.querySelector('#pcAuthEmail').value.trim();
      var pw = container.querySelector('#pcAuthPw').value;
      if (!pw) { container.querySelector('#pcAuthMagic').click(); return; }
      var btn = container.querySelector('#pcAuthGo');
      btn.disabled = true;
      try {
        await signIn(email, pw);
        if (opts.onSignedIn) opts.onSignedIn();
      } catch (e) { err(e.message || 'Sign in failed.'); btn.disabled = false; }
    }
  }

  async function signOut() { await client.auth.signOut(); }

  async function isPro() {
    var r = await client.rpc('is_pro_subscriber');
    return !r.error && r.data === true;
  }

  // ---- tiny dom/format helpers ----------------------------------------------

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // A date-only string ("2026-11-14", e.g. start_date) is a calendar day, not an
  // instant. new Date('2026-11-14') parses it as UTC midnight, which is the
  // evening of Nov 13 in every US time zone, so the chip showed a day early.
  // Build date-only values as a local date; full timestamps parse as before.
  function parseDate(iso) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso == null ? '' : iso).trim());
    return m ? new Date(+m[1], +m[2] - 1, +m[3]) : new Date(iso);
  }

  function fmtDate(iso, opts) {
    if (!iso) return '';
    try {
      var d = parseDate(iso);
      if (isNaN(d.getTime())) return String(iso);
      return d.toLocaleDateString(undefined, opts || { month: 'short', day: 'numeric', year: 'numeric' });
    } catch (_) { return String(iso); }
  }

  function statusLabel(s) {
    return ({
      registration: 'Registration open', in_progress: 'Live', completed: 'Completed',
      scheduled: 'Scheduled', pending: 'Pending', active: 'Live', cancelled: 'Cancelled',
      upcoming: 'Upcoming', draft: 'Draft', bye: 'Bye',
    })[s] || (s || '');
  }

  // ---- avatars ---------------------------------------------------------------
  // Mirrors the iOS app's ProfileAvatarView priority exactly:
  // avatar_id (bundled preset, same PNGs shipped in assets/avatars/) →
  // avatar_url (public storage photo) → avatar_emoji → initials fallback.
  // The profile record is the single source of truth — no event-local avatars.

  function initialsFor(name) {
    var parts = String(name || '').trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return '?';
    return parts.slice(0, 2).map(function (w) { return w[0]; }).join('').toUpperCase();
  }

  // In a stack, each later bubble overlaps the one before it. A fixed -8px
  // overlap (live.css) covered the second initial on small bubbles ("MR" read
  // as "M" at 18-24px). The overlap and the initials' font now scale with the
  // bubble, so two mono initials always clear the next bubble's edge.
  function stackOverlap(size) { return Math.max(3, Math.round(size * 0.2)); }

  function avatarBubble(member, size, overlap) {
    size = size || 24;
    var ml = overlap ? 'margin-left:-' + overlap + 'px;' : '';
    var style = 'width:' + size + 'px;height:' + size + 'px;' + ml;
    var name = esc(member && member.name || '');
    var fallback = 'onerror="this.outerHTML=window.PCLive.initialsBubble(\'' + esc(initialsFor(member && member.name)) + '\',' + size + ',' + (overlap || 0) + ')">';
    if (member && member.avatar_id) {
      return '<img class="pc-avatar" style="' + style + '" src="assets/avatars/' +
        encodeURIComponent(member.avatar_id) + '.png" alt="' + name + '" loading="lazy" ' + fallback;
    }
    if (member && member.avatar_url) {
      return '<img class="pc-avatar" style="' + style + '" src="' + esc(member.avatar_url) + '" alt="' + name + '" loading="lazy" ' + fallback;
    }
    if (member && member.avatar_emoji) {
      return '<span class="pc-avatar pc-avatar-emoji" style="' + style + 'font-size:' + Math.round(size * 0.55) + 'px" aria-hidden="true">' +
        esc(member.avatar_emoji) + '</span>';
    }
    return initialsBubble(initialsFor(member && member.name), size, overlap);
  }

  function initialsBubble(initials, size, overlap) {
    return '<span class="pc-avatar pc-avatar-initials" style="width:' + size + 'px;height:' + size +
      'px;font-size:' + Math.max(8, Math.round(size * 0.34)) + 'px;letter-spacing:0;' +
      (overlap ? 'margin-left:-' + overlap + 'px;' : '') + '" aria-hidden="true">' + esc(initials || '?') + '</span>';
  }

  /** Stacked avatars for a participant/team (members array from snapshot). */
  function avatarStack(members, size) {
    size = size || 24;
    var list = (members && members.length) ? members.slice(0, 2) : [null];
    return '<span class="pc-avatar-stack">' +
      list.map(function (m, i) { return avatarBubble(m, size, i ? stackOverlap(size) : 0); }).join('') + '</span>';
  }

  window.PCLive = {
    avatarBubble: avatarBubble,
    avatarStack: avatarStack,
    initialsBubble: initialsBubble,
    initialsFor: initialsFor,
    client: client,
    tournamentSnapshot: tournamentSnapshot,
    leagueSnapshot: leagueSnapshot,
    recordScoreEvent: recordScoreEvent,
    isTransientError: isTransientError,
    isAuthError: isAuthError,
    undoLastScoreEvent: undoLastScoreEvent,
    subscribeLive: subscribeLive,
    currentUser: currentUser,
    signIn: signIn,
    sendMagicLink: sendMagicLink,
    signInWithProvider: signInWithProvider,
    renderAuthCard: renderAuthCard,
    signOut: signOut,
    isPro: isPro,
    esc: esc,
    fmtDate: fmtDate,
    parseDate: parseDate,
    statusLabel: statusLabel,
  };
})();
