"""
Одноразова перевірка графіка погодинних відключень Волиньобленерго.

Запускається за розкладом у GitHub Actions. Окрім самого файлу графіка,
розбирає зображення по клітинках і повідомляє, які саме черги та півгодини
змінилися: наприклад, «Черга 1.1: 18:30–20:00 — світло зникло».
"""

from __future__ import annotations

import json
import os
import sys
from datetime import datetime
from pathlib import Path

import requests

from gpv_parser import format_diff, parse_image

# Щоб емодзі в повідомленнях не ламали консоль на Windows (cp1251)
try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except (AttributeError, OSError):
    pass

API_BASE = "https://api-voe-poweron.inneti.net"
TELEGRAM_API = "https://api.telegram.org/bot"
PAGE_URL = (
    "https://energy.volyn.ua/spozhyvacham/perervy-u-elektropostachanni/"
    "hrafik-vidkliuchen/pagephp.php"
)

TRACKED = {
    "pw_gpv_image_today": "Графік на сьогодні",
    "pw_gpv_image_tomorrow": "Графік на завтра",
}

STATE_FILE = Path(__file__).with_name("state.json")
SEND_IMAGE = os.getenv("SEND_IMAGE", "1").strip() not in ("0", "false", "False", "no")

try:
    from zoneinfo import ZoneInfo

    KYIV_TZ = ZoneInfo("Europe/Kyiv")
except Exception:
    from datetime import timezone

    KYIV_TZ = timezone.utc


def load_state() -> dict:
    if not STATE_FILE.exists():
        return {"options": {}}
    try:
        data = json.loads(STATE_FILE.read_text(encoding="utf-8-sig"))
    except (json.JSONDecodeError, OSError) as exc:
        print(f"::warning::Не вдалося прочитати state.json ({exc}), починаємо з чистого")
        return {"options": {}}
    data.setdefault("options", {})
    return data


def save_state(state: dict) -> None:
    STATE_FILE.write_text(
        json.dumps(state, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )


def fetch_option(option_key: str) -> dict | None:
    response = requests.get(
        f"{API_BASE}/api/options",
        params={"option_key": option_key},
        timeout=25,
        headers={"User-Agent": "Mozilla/5.0 (gpv-github-actions-monitor)"},
    )
    response.raise_for_status()
    members = response.json().get("hydra:member", [])
    if not members:
        return None
    member = members[0]
    return {"value": member.get("value", ""), "date": member.get("date", "")}


def image_url(value: str) -> str:
    return value if value.startswith(("http://", "https://")) else API_BASE + value


def fetch_grid(value: str) -> dict[str, str] | None:
    """Завантажити PNG і розібрати його на черги/півгодини."""
    response = requests.get(image_url(value), timeout=40)
    response.raise_for_status()
    return parse_image(response.content)


def fmt_date(iso_date: str) -> str:
    if not iso_date:
        return "невідомо"
    try:
        dt = datetime.fromisoformat(iso_date.replace("Z", "+00:00"))
        return dt.astimezone(KYIV_TZ).strftime("%d.%m.%Y %H:%M")
    except ValueError:
        return iso_date


def full_text(label: str, current: dict, diff: str) -> str:
    return "\n".join(
        [
            f"🔔 {label} — зміни в графіку!",
            f"🕓 Оновлено: {fmt_date(current.get('date', ''))}",
            "",
            diff,
            "",
            f"🌐 {PAGE_URL}",
        ]
    )


def photo_caption(label: str) -> str:
    return f"🖼 {label} — оновлений графік\n🌐 {PAGE_URL}"


def send_telegram(
    token: str,
    chat_id: str,
    label: str,
    current: dict,
    diff: str | None,
) -> bool:
    ok = True

    if diff:
        response = requests.post(
            f"{TELEGRAM_API}{token}/sendMessage",
            data={
                "chat_id": chat_id,
                "text": full_text(label, current, diff),
            },
            timeout=40,
        )
        if not response.ok:
            print(f"::warning::Telegram sendMessage не вдався: {response.status_code} {response.text[:300]}")
            ok = False
        else:
            print(f"Надіслано текст зі змінами: {label}")

    if SEND_IMAGE:
        response = requests.post(
            f"{TELEGRAM_API}{token}/sendPhoto",
            data={
                "chat_id": chat_id,
                "photo": image_url(current["value"]),
                "caption": photo_caption(label),
            },
            timeout=40,
        )
        if not response.ok:
            print(f"::warning::Telegram sendPhoto не вдався: {response.status_code} {response.text[:300]}")
            ok = False
        else:
            print(f"Надіслано зображення: {label}")
    elif not diff:
        response = requests.post(
            f"{TELEGRAM_API}{token}/sendMessage",
            data={"chat_id": chat_id, "text": photo_caption(label)},
            timeout=40,
        )
        ok = ok and response.ok

    return ok


def main() -> int:
    token = os.getenv("TELEGRAM_BOT_TOKEN", "").strip()
    chat_id = os.getenv("TELEGRAM_CHAT_ID", "").strip()
    dry_run = not token or not chat_id

    if dry_run:
        print("DRY RUN: TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID не задані — "
              "повідомлення не надсилаються, але state.json оновлюється.")
    else:
        me = requests.get(f"{TELEGRAM_API}{token}/getMe", timeout=20)
        if not me.ok or not me.json().get("ok"):
            print(f"::error::Некоректний TELEGRAM_BOT_TOKEN: {me.text[:300]}")
            return 1

    state = load_state()
    first_run = not state["options"]
    changed: list[tuple[str, dict, str | None]] = []
    fetched_any = False

    for key, label in TRACKED.items():
        try:
            current = fetch_option(key)
        except Exception as exc:
            print(f"::warning::Помилка отримання {key}: {exc}")
            continue

        if not current or not current.get("value"):
            continue

        fetched_any = True

        try:
            current["grid"] = fetch_grid(current["value"])
        except Exception as exc:
            print(f"::warning::Не вдалося розібрати зображення {key}: {exc}")
            current["grid"] = None

        previous = state["options"].get(key)

        if previous is None or first_run:
            # Перший запуск — просто запам'ятовуємо базовий стан без спаму
            state["options"][key] = current
            continue

        old_grid = previous.get("grid")
        new_grid = current.get("grid")

        # Після оновлення скрипта в state.json може не бути grid —
        # спробуємо розібрати старе зображення напряму, щоб не втратити diff
        if not old_grid and previous.get("value"):
            try:
                old_grid = fetch_grid(previous["value"])
            except Exception as exc:
                print(f"::warning::Не вдалося розібрати попереднє зображення: {exc}")

        if old_grid and new_grid:
            diff = format_diff(old_grid, new_grid)
            if diff.startswith("Клітинки графіка не змінилися"):
                diff = None
        else:
            diff = None
            if previous.get("value") != current.get("value"):
                diff = "Файл графіка оновлено, але попередню версію не збережено — порівняти години неможливо."

        state["options"][key] = current

        if diff:
            changed.append((label, current, diff))
            print(f"Виявлено зміну: {label}")
            print(diff)

    save_state(state)

    for label, current, diff in changed:
        if dry_run:
            print(f"[DRY RUN] {full_text(label, current, diff) if diff else photo_caption(label)}")
            continue
        send_telegram(token, chat_id, label, current, diff)

    if not fetched_any:
        print("::error::Не вдалося отримати жодних даних з API сайту")
        return 1

    if not changed:
        print("Змін у графіку не знайдено.")

    return 0


if __name__ == "__main__":
    sys.exit(main())
