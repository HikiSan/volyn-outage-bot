"""
Одноразова перевірка графіка погодинних відключень Волиньобленерго.

Призначена для запуску за розкладом у GitHub Actions (або будь-де в хмарі).
Порівнює поточні зображення графіка з state.json і надсилає нові у Telegram
через Bot API напряму (без python-telegram-bot).
"""

from __future__ import annotations

import json
import os
import sys
from datetime import datetime
from pathlib import Path

import requests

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
    "pw_gpv_image_today": "Графік відключень на сьогодні",
    "pw_gpv_image_tomorrow": "Графік відключень на завтра",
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


def fmt_date(iso_date: str) -> str:
    if not iso_date:
        return "невідомо"
    try:
        dt = datetime.fromisoformat(iso_date.replace("Z", "+00:00"))
        return dt.astimezone(KYIV_TZ).strftime("%d.%m.%Y %H:%M (Київ)")
    except ValueError:
        return iso_date


def image_url(value: str) -> str:
    return value if value.startswith(("http://", "https://")) else API_BASE + value


def caption(label: str, current: dict) -> str:
    lines = [
        f"🔔 {label} — оновлено!",
        f"🕓 Час публікації: {fmt_date(current.get('date', ''))}",
    ]
    if not SEND_IMAGE:
        lines.append(f"🖼 Графік: {image_url(current['value'])}")
    lines.append(f"🌐 {PAGE_URL}")
    return "\n".join(lines)


def send_to_telegram(token: str, chat_id: str, label: str, current: dict) -> bool:
    method = "sendPhoto" if SEND_IMAGE else "sendMessage"
    payload = {
        "chat_id": chat_id,
        "caption" if SEND_IMAGE else "text": caption(label, current),
    }
    if SEND_IMAGE:
        payload["photo"] = image_url(current["value"])
    else:
        payload["disable_web_page_preview"] = "true"

    response = requests.post(
        f"{TELEGRAM_API}{token}/{method}", data=payload, timeout=40
    )
    if not response.ok:
        print(
            f"::warning::Telegram {method} не вдався: "
            f"{response.status_code} {response.text[:300]}"
        )
        return False
    print(f"Надіслано в Telegram: {label}")
    return True


def main() -> int:
    token = os.getenv("TELEGRAM_BOT_TOKEN", "").strip()
    chat_id = os.getenv("TELEGRAM_CHAT_ID", "").strip()
    dry_run = not token or not chat_id

    if dry_run:
        print("DRY RUN: TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID не задані — "
              "повідомлення не надсилаються, але state.json оновлюється.")
    else:
        # Перевіряємо токен, але не надсилаємо жодного повідомлення
        me = requests.get(f"{TELEGRAM_API}{token}/getMe", timeout=20)
        if not me.ok or not me.json().get("ok"):
            print(f"::error::Некоректний TELEGRAM_BOT_TOKEN: {me.text[:300]}")
            return 1

    state = load_state()
    first_run = not state["options"]
    changed: list[tuple[str, dict]] = []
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
        previous = state["options"].get(key)

        if previous is None or first_run:
            # Перший запуск — запам'ятовуємо базовий стан без спаму
            state["options"][key] = current
            continue

        if (
            previous.get("value") != current.get("value")
            or previous.get("date") != current.get("date")
        ):
            state["options"][key] = current
            changed.append((label, current))
            print(f"Виявлено зміну: {label} -> {current['value']}")

    save_state(state)

    for label, current in changed:
        if dry_run:
            print(f"[DRY RUN] {caption(label, current)} | фото: {image_url(current['value'])}")
            continue
        send_to_telegram(token, chat_id, label, current)

    if not fetched_any:
        print("::error::Не вдалося отримати жодних даних з API сайту")
        return 1

    if not changed:
        print("Змін не знайдено.")

    return 0


if __name__ == "__main__":
    sys.exit(main())
