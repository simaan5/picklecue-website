#!/usr/bin/env python3
"""Write honest <lastmod> values into sitemap.xml.

Why every URL had zero lastmod entries: neither the hand-maintained marketing
block nor tools/courtgen/build_site.py ever emitted the element. Google uses
lastmod only when it is consistently accurate, so this script never stamps
today's date on an unchanged URL.

A lastmod is written only when a real source date exists:
  - the page file's last non-mechanical git commit date, or
  - today's date, but only when the working tree file differs from HEAD
    (this change set actually edited that page).

Mechanical ?v= cache-bust commits are ignored because they did not change
page content.
"""
from __future__ import annotations

import datetime as dt
import subprocess
from pathlib import Path
from xml.sax.saxutils import escape

ROOT = Path(__file__).resolve().parents[1]
SITEMAP = ROOT / "sitemap.xml"
HOST = "https://www.picklecue.com"
SKIP_SUBJECTS = (
    "chore(cache): bump site-v2.css",
    "chore: move the 3,958-file ?v= bump",
)


def loc_to_path(loc: str) -> Path | None:
    if not loc.startswith(HOST):
        return None
    path = loc[len(HOST):] or "/"
    if path == "/":
        return ROOT / "index.html"
    rel = path.lstrip("/")
    candidates = []
    if rel.endswith("/"):
        candidates.append(ROOT / rel / "index.html")
    else:
        candidates.extend([
            ROOT / f"{rel}.html",
            ROOT / rel / "index.html",
            ROOT / rel,
        ])
    for candidate in candidates:
        if candidate.is_file():
            return candidate
    return None


def git(*args: str) -> str:
    return subprocess.check_output(["git", *args], cwd=ROOT, text=True).strip()


def file_dirty(path: Path) -> bool:
    rel = str(path.relative_to(ROOT))
    out = git("status", "--porcelain", "--", rel)
    return bool(out)


def last_source_date(path: Path) -> str | None:
    rel = str(path.relative_to(ROOT))
    log = git("log", "--format=%cs%x09%s", "--", rel)
    if not log:
        return None
    for line in log.splitlines():
        date, _, subject = line.partition("\t")
        if any(subject.startswith(skip) for skip in SKIP_SUBJECTS):
            continue
        return date
    return None


def lastmod_for(path: Path, today: str) -> str | None:
    if file_dirty(path):
        return today
    return last_source_date(path)


def write_lastmods(root: Path | None = None) -> tuple[int, int]:
    root = root or ROOT
    sitemap = root / "sitemap.xml"
    text = sitemap.read_text(encoding="utf-8")
    today = dt.date.today().isoformat()
    written = 0
    omitted = 0

    def replace_url(block: str) -> str:
        nonlocal written, omitted
        start = block.find("<loc>")
        end = block.find("</loc>")
        if start < 0 or end < 0:
            return block
        loc = block[start + 5:end]
        path = loc_to_path(loc)
        # Drop any previous lastmod so a re-run stays idempotent.
        lines = [ln for ln in block.splitlines() if "<lastmod>" not in ln]
        rebuilt = "\n".join(lines)
        if path is None:
            omitted += 1
            return rebuilt
        date = lastmod_for(path, today)
        if not date:
            omitted += 1
            return rebuilt
        written += 1
        return rebuilt.replace(
            f"<loc>{escape(loc)}</loc>",
            f"<loc>{escape(loc)}</loc>\n    <lastmod>{date}</lastmod>",
            1,
        )

    parts = text.split("<url>")
    out = [parts[0]]
    for part in parts[1:]:
        body, sep, rest = part.partition("</url>")
        out.append("<url>" + replace_url(body) + sep + rest)
    sitemap.write_text("".join(out), encoding="utf-8")
    print(f"sitemap lastmod: {written} written, {omitted} omitted")
    return written, omitted


if __name__ == "__main__":
    write_lastmods()
