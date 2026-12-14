"""
Розбір зображення графіка ГПВ (Волиньобленерго) у матрицю станів.

Зображення — таблиця:
  • 12 рядків: черги 1.1, 1.2, 2.1, 2.2, ..., 6.2
  • 48 колонок: півгодинні інтервали від 00:00 до 24:00
      - перші 24  → 00:00–12:00
      - останні 24 → 12:00–24:00
  • світлий колір (185,200,215) — НАЯВНЕ ЕЛЕКТРОПОСТАЧАННЯ
  • темний колір (68,110,155)  — ВІДСУТНЄ ЕЛЕКТРОПОСТАЧАННЯ

Результат — словник {"1.1": "001100...", ...}, де "1" = немає світла.
"""

from __future__ import annotations

from io import BytesIO

from PIL import Image

GROUPS = [f"{group}.{sub}" for group in range(1, 7) for sub in (1, 2)]

LIGHT = (185, 200, 215)  # світло є
DARK = (68, 110, 155)  # світла немає

# Геометрія еталонного зображення 1750x2250
BASE_W, BASE_H = 1750, 2250
COL_START, COL_STEP = 207, 65  # центри колонок
ROW_STARTS = (448, 1339)  # центри першого рядка кожної половини
ROW_STEP = 60
COLS_PER_HALF = 24


# Якщо піксель далі від обох кольорів, ніж чверть відстані між ними, —
# це не клітинка графіка (змінився макет картинки), і розбір не довіряємо.
MAX_COLOR_DIST = 25389 // 4  # dist(LIGHT, DARK) == 25389


def dist(a: tuple[int, int, int], b: tuple[int, int, int]) -> int:
    return sum((x - y) ** 2 for x, y in zip(a, b))


def parse_image(data: bytes) -> dict[str, str]:
    """Повернути стан усіх 48 півгодин для кожної черги."""
    img = Image.open(BytesIO(data)).convert("RGB")
    width, height = img.size
    sx, sy = width / BASE_W, height / BASE_H
    pixels = img.load()

    grid: dict[str, str] = {}
    for row_start in ROW_STARTS:
        for row in range(len(GROUPS)):
            y = min(height - 1, max(0, int((row_start + ROW_STEP * row) * sy)))
            chars: list[str] = []
            for col in range(COLS_PER_HALF):
                x = min(width - 1, max(0, int((COL_START + COL_STEP * col) * sx)))
                pixel = pixels[x, y][:3]
                d_dark, d_light = dist(pixel, DARK), dist(pixel, LIGHT)
                if min(d_dark, d_light) > MAX_COLOR_DIST:
                    raise ValueError(
                        f"Невідомий колір {pixel} у клітинці ({x}, {y}) — "
                        "схоже, змінився макет графіка"
                    )
                chars.append("1" if d_dark <= d_light else "0")
            grid[GROUPS[row]] = grid.get(GROUPS[row], "") + "".join(chars)

    if any(len(v) != 48 for v in grid.values()):
        raise ValueError("Не вдалося розпізнати сітку графіка")
    return grid


def slot_time(slot: int) -> str:
    """Півгодинний слот (0..48) у форматі HH:MM."""
    minutes = slot * 30
    return f"{minutes // 60:02d}:{minutes % 60:02d}"


def off_ranges(row: str) -> list[str]:
    """'0011100...' -> ['01:00–02:30', ...] — проміжки без світла."""
    ranges: list[str] = []
    slot = 0
    while slot < len(row):
        if row[slot] != "1":
            slot += 1
            continue
        end = slot
        while end < len(row) and row[end] == "1":
            end += 1
        ranges.append(f"{slot_time(slot)}–{slot_time(end)}")
        slot = end
    return ranges


def changed_groups(old: dict[str, str], new: dict[str, str]) -> list[str]:
    """Черги, у яких змінилася хоча б одна півгодина (у порядку 1.1 … 6.2)."""
    return [g for g in GROUPS if old.get(g) != new.get(g)]


def format_schedule(grid: dict[str, str], groups: list[str] | None = None) -> str:
    """Години без світла для вказаних черг (за замовчуванням — для всіх)."""
    lines = []
    for group in groups or GROUPS:
        ranges = off_ranges(grid.get(group, ""))
        lines.append(f"• {group}: {', '.join(ranges) if ranges else 'без відключень'}")
    return "\n".join(lines)


def format_diff(old: dict[str, str], new: dict[str, str], max_lines: int = 40) -> str:
    """Описати, які саме черги та години змінилися."""
    lines: list[str] = []

    for group in GROUPS:
        before = old.get(group, "")
        after = new.get(group, "")
        if len(before) != 48 or len(after) != 48:
            continue

        slot = 0
        while slot < 48:
            if before[slot] == after[slot]:
                slot += 1
                continue

            state = (before[slot], after[slot])
            end = slot + 1
            while end < 48 and (before[end], after[end]) == state:
                end += 1

            if state == ("0", "1"):
                description = "світло зникло (відключення)"
            elif state == ("1", "0"):
                description = "світло повернулося"
            else:
                description = "зміна стану"

            lines.append(
                f"• Черга {group}: {slot_time(slot)}–{slot_time(end)} — {description}"
            )
            slot = end

    if not lines:
        return "Клітинки графіка не змінилися (змінився лише файл/час публікації)."

    result = lines[:max_lines]
    if len(lines) > max_lines:
        result.append(f"… і ще {len(lines) - max_lines} змін")
    return "\n".join(result)
