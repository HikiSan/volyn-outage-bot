"""Картинка графіка для однієї черги: великі години й смуга на всю добу."""

from __future__ import annotations

from functools import lru_cache
from io import BytesIO
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

from gpv_parser import GROUPS, off_ranges, slot_time

SIGN = "@Lightoff8_bot"  # підпис унизу картки (нік бота)

# Шрифт лежить у репозиторії (fonts/, ліцензія SIL OFL) — нічого не треба встановлювати.
# Запасні: Arial на Windows або системний Liberation Sans; розміри літер однакові.
FONT_DIR = Path(__file__).with_name("fonts")
FONTS = {
    True: ("LiberationSans-Bold.ttf", "arialbd.ttf"),
    False: ("LiberationSans-Regular.ttf", "arial.ttf"),
}
WIDTH, MARGIN = 1080, 60
BACK, INK, MUTED = (246, 248, 251), (24, 39, 61), (98, 112, 132)
ON, OFF, OFF_NOTE = (255, 205, 84), (45, 62, 88), (205, 215, 230)


@lru_cache(maxsize=None)
def _font(size: int, bold: bool = True) -> ImageFont.FreeTypeFont:
    for name in (str(FONT_DIR / FONTS[bold][0]), *FONTS[bold]):
        try:
            return ImageFont.truetype(name, size)
        except OSError:
            continue
    raise OSError("немає шрифту з українськими літерами")


def _duration(hours: str) -> str:
    start, end = (int(t[:2]) * 60 + int(t[3:]) for t in hours.split("–"))
    h, m = divmod(end - start, 60)
    return " ".join(part for part in (f"{h} год" if h else "", f"{m} хв" if m else "") if part)


def draw_card(queue: str, row: str, title: str) -> bytes:
    """PNG для черги. row — 48 півгодин, "1" = немає світла."""
    ranges = off_ranges(row)
    size = 88 if len(ranges) <= 2 else 64 if len(ranges) <= 4 else 46
    img = Image.new("RGB", (WIDTH, 900 + len(ranges) * (size + 62)), BACK)
    d = ImageDraw.Draw(img)
    right = WIDTH - MARGIN

    d.text((MARGIN, 58), f"Черга {queue}", font=_font(84), fill=INK)
    d.text((MARGIN, 160), title, font=_font(42, False), fill=MUTED)
    d.text((MARGIN, 262), "Без світла" if ranges else "Відключень немає", font=_font(42), fill=INK)

    y = 326
    for hours in ranges:
        middle = y + (size + 42) // 2
        d.rounded_rectangle((MARGIN, y, right, y + size + 42), 22, fill=OFF)
        d.text((MARGIN + 36, middle), hours, font=_font(size), fill="white", anchor="lm")
        d.text((right - 36, middle), _duration(hours), font=_font(40, False), fill=OFF_NOTE, anchor="rm")
        y += size + 62

    y += 34
    cell = (WIDTH - 2 * MARGIN) / 24
    small = _font(30, False)
    for half in (0, 24):
        for i in range(24):
            x = MARGIN + i * cell
            d.rectangle((x + 1, y, x + cell - 2, y + 96), fill=OFF if row[half + i] == "1" else ON)
        for hour in range(0, 13, 2):
            anchor = {0: "la", 12: "ra"}.get(hour, "ma")
            d.text((MARGIN + hour * 2 * cell, y + 108), f"{hour + half // 2:02d}:00",
                   font=small, fill=MUTED, anchor=anchor)
        y += 186

    legend = _font(32, False)
    for x, color, label in ((MARGIN, ON, "світло є"), (290, OFF, "світла немає")):
        d.rectangle((x, y + 8, x + 36, y + 44), fill=color)
        d.text((x + 50, y + 26), label, font=legend, fill=INK, anchor="lm")
    d.text((right, y + 26), SIGN, font=legend, fill=MUTED, anchor="rm")

    return _png(img.crop((0, 0, WIDTH, y + 100)))


def draw_overview(rows: list[str], heading: str, title: str) -> bytes:
    """PNG з усіма 12 чергами області: рядок — черга, клітинка — півгодини."""
    left, right, top, step = MARGIN + 96, WIDTH - MARGIN, 250, 62
    cell = (right - left) / 48
    bottom = top + step * len(rows)
    img = Image.new("RGB", (WIDTH, bottom + 150), BACK)
    d = ImageDraw.Draw(img)
    d.text((MARGIN, 50), heading, font=_font(56), fill=INK)
    d.text((MARGIN, 128), title, font=_font(38, False), fill=MUTED)
    small = _font(28, False)
    for hour in range(0, 25, 3):
        x = left + hour * 2 * cell
        anchor = {0: "la", 24: "ra"}.get(hour, "ma")
        d.text((x, top - 40), slot_time(hour * 2)[:2], font=small, fill=MUTED, anchor=anchor)
    for i, (group, row) in enumerate(zip(GROUPS, rows)):
        y = top + i * step
        d.text((MARGIN, y + 23), group, font=_font(38), fill=INK, anchor="lm")
        for slot in range(48):
            x = left + slot * cell
            d.rectangle((x, y, x + cell - (1 if slot % 2 == 0 else 3), y + 46), fill=OFF if row[slot] == "1" else ON)
    y = bottom + 30
    legend = _font(32, False)
    for x, color, label in ((MARGIN, ON, "світло є"), (290, OFF, "світла немає")):
        d.rectangle((x, y + 8, x + 36, y + 44), fill=color)
        d.text((x + 50, y + 26), label, font=legend, fill=INK, anchor="lm")
    d.text((right, y + 26), SIGN, font=legend, fill=MUTED, anchor="rm")
    return _png(img)


def _png(img: Image.Image) -> bytes:
    out = BytesIO()
    img.save(out, "PNG", optimize=True)
    return out.getvalue()
