"""Картинка графіка для однієї черги: великі години й смуга на всю добу."""

from __future__ import annotations

from functools import lru_cache
from io import BytesIO
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

from gpv_parser import off_ranges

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
    d.text((right, y + 26), "@Hikisan", font=legend, fill=MUTED, anchor="rm")

    out = BytesIO()
    img.crop((0, 0, WIDTH, y + 100)).save(out, "PNG", optimize=True)
    return out.getvalue()
