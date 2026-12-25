#!/usr/bin/env python3
"""Apply the Dec 2026 playbook SEO fixes to already-published HTML.

build_site.py is the later rebuild path. This updates the tree that is live
now: max-image-preview on indexable pages, matching H1s, courts-hub copy,
and sourced city writeups. Idempotent.

Does not edit privacy.html or terms.html (open legal PR).
Does not add max-image-preview onto noindex pages.
"""
from __future__ import annotations

import html as htmlmod
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
COURTS = ROOT / "courts"
SKIP_FILES = {ROOT / "privacy.html", ROOT / "terms.html"}
INDEXABLE_ROBOTS = "index, follow, max-image-preview:large"
NOINDEX_RE = re.compile(r'<meta name="robots" content="[^"]*noindex[^"]*"', re.I)
ROBOTS_RE = re.compile(r'<meta name="robots" content="[^"]*"\s*/?>', re.I)
H1_RE = re.compile(r"<h1>(.*?)</h1>", re.S)
TITLE_RE = re.compile(r"<title>(.*?)</title>", re.S)
CARD_RE = re.compile(
    r'<span class="cc-name">(.*?)</span><span class="cc-addr">(.*?)</span>'
)
CNUM_RE = re.compile(
    r'<span class="cnum">(\d+)</span>.*?<span class="cc-name">(.*?)</span>'
    r'<span class="cc-addr">(.*?)</span>',
    re.S,
)
LOCAL_RE = re.compile(r"<!-- pc-local:start -->.*?<!-- pc-local:end -->\n?", re.S)
PLAY_RE = re.compile(
    r'<section class="csec" id="play-next">.*?</section>\n?', re.S
)
TOP_RE = re.compile(
    r'<section class="c(?:sec|near)" id="top-cities">.*?</section>\n?', re.S
)

PLAY_NEXT = (
    '<section class="csec" id="play-next">'
    '<h2>Courts, games, tournaments and leagues</h2>'
    '<p class="cnote">These pages list where to play. To find people on a court, '
    '<a href="/players">find a pickleball game</a>. To run a bracket, '
    '<a href="/organizers">organize a pickleball tournament</a> or use the '
    '<a href="/blog/how-to-run-a-pickleball-round-robin">round robin guide</a>. '
    'Clubs can <a href="/clubs">run a pickleball league</a>. Spectators can '
    '<a href="/live-scores">follow live pickleball scores</a>.</p></section>\n'
)

ENRICH = {
    "courts/us/arizona/scottsdale.html",
    "courts/us/texas/austin.html",
    "courts/us/north-carolina/charlotte.html",
    "courts/us/washington/seattle.html",
    "courts/us/washington/bainbridge-island.html",
    "courts/us/california/san-diego.html",
    "courts/us/florida/sanibel.html",
    "courts/us/illinois/chicago.html",
    "courts/us/florida/marco-island.html",
    "courts/us/utah/st-george.html",
    "courts/us/texas/houston.html",
    "courts/us/california/los-angeles.html",
    "courts/us/oregon/portland.html",
    "courts/us/california/lake-forest.html",
    "courts/us/california/costa-mesa.html",
    "courts/us/california/irvine.html",
    "courts/us/california/newport-beach.html",
}

MARKETING = [
    ROOT / "index.html",
    ROOT / "support.html",
    ROOT / "players.html",
    ROOT / "live-scores.html",
    ROOT / "organizers.html",
    ROOT / "organizer-templates.html",
    ROOT / "clubs.html",
    ROOT / "community.html",
    ROOT / "licenses.html",
    ROOT / "demo" / "index.html",
    ROOT / "blog" / "index.html",
    ROOT / "blog" / "free-pickleball-courts.html",
    ROOT / "blog" / "how-to-run-a-pickleball-round-robin.html",
    ROOT / "blog" / "orange-county-pickleball-courts.html",
    ROOT / "events" / "pickle-for-a-purpose" / "index.html",
]


def unescape(s: str) -> str:
    return htmlmod.unescape(s)


def ensure_indexable_robots(text: str) -> str:
    if NOINDEX_RE.search(text):
        return text
    tag = f'<meta name="robots" content="{INDEXABLE_ROBOTS}">'
    if ROBOTS_RE.search(text):
        return ROBOTS_RE.sub(tag, text, count=1)
    if "<!-- /EVENT:META -->" in text:
        return text.replace("<!-- /EVENT:META -->", "<!-- /EVENT:META -->\n  " + tag, 1)
    if '<meta name="description"' in text:
        return re.sub(
            r'(<meta name="description" content="[^"]*">)',
            r"\1\n" + tag,
            text,
            count=1,
        )
    return text.replace("<title>", tag + "\n<title>", 1)


def city_h1(text: str) -> str:
    def repl(match: re.Match) -> str:
        inner = match.group(1).strip()
        if inner.startswith("Pickleball courts in "):
            return match.group(0)
        if "," in inner:
            return f"<h1>Pickleball courts in {inner}</h1>"
        return match.group(0)

    return H1_RE.sub(repl, text, count=1)


def state_h1(text: str) -> str:
    title = TITLE_RE.search(text)
    if not title:
        return text
    m = re.match(r"Pickleball courts in (.+?)(?: \| PickleCue)?$", unescape(title.group(1)))
    if not m:
        return text
    state = m.group(1)
    return H1_RE.sub(f"<h1>Pickleball courts in {htmlmod.escape(state)}</h1>", text, count=1)


def parse_city_stats(text: str) -> tuple[int, int, int]:
    loc = re.search(r"<dt>Locations</dt><dd>(\d+)</dd>", text)
    free = re.search(r"<dt>Free to play</dt><dd>(\d+)</dd>", text)
    dedicated = re.search(r"<dt>Dedicated courts</dt><dd>(\d+)</dd>", text)
    return (
        int(loc.group(1)) if loc else 0,
        int(free.group(1)) if free else 0,
        int(dedicated.group(1)) if dedicated else 0,
    )


def local_guide(path: Path, text: str) -> str:
    h1 = H1_RE.search(text)
    heading = unescape(h1.group(1)) if h1 else path.stem
    prefix = "Pickleball courts in "
    place = heading[len(prefix):] if heading.startswith(prefix) else heading
    city = place.split(",")[0].strip()
    total, free, dedicated = parse_city_stats(text)
    bits = [f"{total} court locations are listed for {htmlmod.escape(place)}."]
    if free == 0:
        bits.append("None are free to play.")
    elif free == 1:
        bits.append("1 is free to play.")
    else:
        bits.append(f"{free} are free to play.")
    if dedicated:
        bits.append(
            f"{dedicated} dedicated courts are counted where a venue publishes a court count."
        )
    bits.append(
        "Hours, fees, and open-play times are not in the court records used here, so they are left out."
    )
    items = []
    hrefs = re.findall(
        r'<a class="cc"[^>]*href="([^"]+)".*?<span class="cnum">(\d+)</span>.*?'
        r'<span class="cc-name">(.*?)</span><span class="cc-addr">(.*?)</span>',
        text,
        re.S,
    )
    for href, n, name, addr in hrefs[:6]:
        items.append(
            f'<li><b>{name}</b> {n} courts, {addr}. '
            f'<a href="{href}">Court page</a></li>'
        )
    listing = f'<ul class="mlist">{"".join(items)}</ul>' if items else ""
    return (
        "<!-- pc-local:start -->\n"
        f'<section class="csec" id="play-here"><h2>Where to play pickleball in {htmlmod.escape(city)}</h2>'
        f'<p class="cnote">{" ".join(bits)}</p>{listing}</section>\n'
        "<!-- pc-local:end -->\n"
    )


def top_city_pages() -> list[tuple[int, str, str]]:
    rows = []
    for path in COURTS.glob("us/*/*.html"):
        text = path.read_text(encoding="utf-8")
        if "noindex" in text[:1500]:
            continue
        total, _, _ = parse_city_stats(text)
        h1 = H1_RE.search(text)
        if not total or not h1:
            continue
        heading = unescape(h1.group(1))
        prefix = "Pickleball courts in "
        place = heading[len(prefix):] if heading.startswith(prefix) else heading
        href = "/" + str(path.relative_to(ROOT)).replace(".html", "")
        rows.append((total, href, place))
    rows.sort(reverse=True)
    return rows[:12]


def patch_hub(text: str) -> str:
    text = text.replace(
        "<title>Pickleball courts | PickleCue</title>",
        "<title>Pickleball courts near you in 298 US cities | PickleCue</title>",
    )
    text = text.replace(
        'content="Pickleball courts | PickleCue"',
        'content="Pickleball courts near you in 298 US cities | PickleCue"',
    )
    text = text.replace(
        'content="3,307 pickleball court locations across 298 cities. Search by court, city or state."',
        'content="Find pickleball courts near you: 3,307 locations in 298 cities. Search by court, city or state."',
    )
    text = text.replace(
        "<h1>Know where to play before you leave.</h1>",
        "<h1>Pickleball courts near you</h1>",
    )
    text = TOP_RE.sub("", text)
    text = PLAY_RE.sub("", text)
    cities = top_city_pages()
    items = "".join(
        f'<li><a href="{href}"><span>{htmlmod.escape(place)}</span>'
        f"<em>{n} locations</em></a></li>"
        for n, href, place in cities
    )
    block = (
        '<section class="cnear" id="top-cities"><h2>Cities with the most court locations</h2>'
        '<p class="cnote">Largest published city pages, counted as court locations '
        "(a park or club, which may hold several courts).</p>"
        f'<ul>{items}</ul></section>\n'
        + PLAY_NEXT
    )
    needle = '<section class="csec" id="browse">'
    if needle in text:
        text = text.replace(needle, block + needle, 1)
    return text


def patch_city(path: Path, text: str) -> str:
    text = city_h1(text)
    rel = str(path.relative_to(ROOT))
    text = LOCAL_RE.sub("", text)
    if rel in ENRICH:
        text = PLAY_RE.sub("", text)
        insert = local_guide(path, text) + PLAY_NEXT
        if '<p class="cmap-jump">' in text:
            text = text.replace('<p class="cmap-jump">', insert + '<p class="cmap-jump">', 1)
        elif '<section class="cnear">' in text:
            text = text.replace('<section class="cnear">', insert + '<section class="cnear">', 1)
    return text


def main() -> None:
    changed = 0
    for path in MARKETING:
        if path in SKIP_FILES or not path.exists():
            continue
        old = path.read_text(encoding="utf-8")
        new = ensure_indexable_robots(old)
        if new != old:
            path.write_text(new, encoding="utf-8")
            changed += 1

    hub = COURTS / "index.html"
    old = hub.read_text(encoding="utf-8")
    new = ensure_indexable_robots(patch_hub(old))
    if new != old:
        hub.write_text(new, encoding="utf-8")
        changed += 1

    meth = COURTS / "methodology.html"
    old = meth.read_text(encoding="utf-8")
    new = ensure_indexable_robots(old)
    if new != old:
        meth.write_text(new, encoding="utf-8")
        changed += 1

    for path in COURTS.rglob("*.html"):
        old = path.read_text(encoding="utf-8")
        if NOINDEX_RE.search(old):
            continue
        new = ensure_indexable_robots(old)
        rel = path.relative_to(COURTS)
        if rel.parts[0] == "us" and len(rel.parts) == 2:
            new = state_h1(new)
        elif rel.parts[0] == "us" and len(rel.parts) == 3 and rel.parts[2] != "all.html":
            new = patch_city(path, new)
        if new != old:
            path.write_text(new, encoding="utf-8")
            changed += 1
    print(f"updated {changed} html files")


if __name__ == "__main__":
    main()
