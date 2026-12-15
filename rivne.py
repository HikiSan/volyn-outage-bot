"""
Графік погодинних відключень Рівнеобленерго.

На відміну від Волині, сайт дає не картинку, а таблицю: рядок — день із датою,
стовпці — черги 1.1 … 6.2, у клітинці — години відключення або «Очікується».
Черги Рівного в боті мають префікс "r": "r1.1", щоб не плутати з волинськими.
"""

from __future__ import annotations

import hashlib
import html as html_lib
import re
from datetime import datetime

import requests

from gpv_parser import GROUPS

PAGE_URL = "https://www.roe.vsei.ua/disconnections"
PREFIX = "r"
QUEUES = [PREFIX + group for group in GROUPS]

_TIME_RANGE = re.compile(r"(\d{1,2})[:.](\d{2})\s*[-–—]\s*(\d{1,2})[:.](\d{2})")
# Як сайт може написати «відключень немає»; на незнайомий текст краще помилка, ніж вигадка
_NO_OUTAGES = re.compile(r"^[-–—]*$|\bне\b|\bнема|відсутн|без ", re.IGNORECASE)


def fetch_page() -> str:
    response = requests.get(PAGE_URL, timeout=30, headers={
        "User-Agent": "Mozilla/5.0 (gpv-github-actions-monitor)", "Cache-Control": "no-cache",
    })
    response.raise_for_status()
    page = response.content.decode("utf-8", "replace")
    find_table(page)  # заглушка замість сторінки — теж помилка завантаження
    return page


def find_table(page: str) -> str:
    anchor = page.find("Підчерга")
    start, end = page.rfind("<table", 0, max(anchor, 0)), page.find("</table>", max(anchor, 0))
    if anchor < 0 or start < 0 or end < 0:
        raise ValueError("на сторінці немає таблиці графіка")
    return page[start:end]


def _text(fragment: str) -> str:
    return re.sub(r"[ \t\r\n]+", " ", re.sub(r"<[^>]*>", " ", fragment)).strip(" ")


def fingerprint(page: str) -> str:
    """Відбиток таблиці. Так само рахує cloudflare/worker.js (rivneMark) — міняти разом."""
    return hashlib.sha256(_text(find_table(page)).encode("utf-8")).hexdigest()[:16]


def _cell(fragment: str) -> str | None:
    """Клітинка → 48 півгодин ("1" = немає світла); None — графік ще не оголошено."""
    text = html_lib.unescape(_text(fragment)).replace("\xa0", " ").strip()
    if "очіку" in text.lower():
        return None
    ranges = _TIME_RANGE.findall(text)
    if not ranges:
        if _NO_OUTAGES.search(text):
            return "0" * 48
        raise ValueError(f"незрозуміла клітинка «{text[:40]}»")
    row = ["0"] * 48
    for h1, m1, h2, m2 in ranges:
        start, end = int(h1) * 60 + int(m1), int(h2) * 60 + int(m2)
        end = end or 1440  # 00:00 наприкінці — це північ
        if not 0 <= start < end <= 1440:
            raise ValueError(f"незрозумілі години «{text[:40]}»")
        # Кінець доби сайт пише як 23:59. Нецілі півгодини розширюємо, щоб не пообіцяти світла зайвого
        for slot in range(start // 30, -(-end // 30)):
            row[slot] = "1"
    return "".join(row)


def parse(page: str, tz) -> tuple[dict[str, dict[str, str]], str]:
    """({"2026-12-15": {"r1.1": "0011…"}}, час оновлення ISO). Неоголошених днів у словнику немає."""
    table = find_table(page)
    rows = [re.findall(r"<td\b[^>]*>(.*?)</td>", tr, re.S) for tr in re.findall(r"<tr\b[^>]*>(.*?)</tr>", table, re.S)]

    header = next((cells for cells in rows if cells and "Підчерга" in cells[0]), [])
    if [_text(cell) for cell in header[1:]] != GROUPS:
        raise ValueError("змінився порядок черг у таблиці")

    days, seen = {}, 0
    for cells in rows:
        found = re.fullmatch(r"(\d{2})\.(\d{2})\.(\d{4})", _text(cells[0])) if cells else None
        if not found:
            continue
        seen += 1
        if len(cells) != len(GROUPS) + 1:
            raise ValueError("у рядку графіка не 12 черг")
        if not any(_text(cell) for cell in cells[1:]):
            continue  # порожній рядок — графік ще не внесли
        grid = [_cell(cell) for cell in cells[1:]]
        if None not in grid:
            days[f"{found[3]}-{found[2]}-{found[1]}"] = dict(zip(QUEUES, grid))
    if not seen:
        raise ValueError("у таблиці немає жодного дня")

    stamp = re.search(r"Оновлено:\s*(\d{2})\.(\d{2})\.(\d{4})\s+(\d{1,2}):(\d{2})", page)
    updated = ""
    if stamp:
        day, month, year, hour, minute = map(int, stamp.groups())
        updated = datetime(year, month, day, hour, minute, tzinfo=tz).isoformat()
    return days, updated
