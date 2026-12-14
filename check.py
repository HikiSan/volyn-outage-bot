"""
Одноразова перевірка графіка погодинних відключень Волиньобленерго.

Запускається за розкладом у GitHub Actions. Окрім самого файлу графіка,
розбирає зображення по клітинках і повідомляє, які саме черги та півгодини
змінилися: наприклад, «Черга 1.1: 18:30–20:00 — світло зникло».

Типи повідомлень:
  * новий графік (напр. «на завтра» вперше опубліковано) — години для всіх черг;
  * зміни в уже опублікованому графіку — лише те, що змінилося;
  * картинку не вдалося розібрати — повідомлення + зображення.
Після півночі графік «на завтра» стає графіком «на сьогодні» — це не зміна,
тож новий «сьогоднішній» графік порівнюється зі збереженим «завтрашнім».
"""

from __future__ import annotations

import json
import os
import sys
from datetime import date, datetime
from pathlib import Path

import requests

from gpv_parser import changed_groups, format_diff, format_schedule, parse_image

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

TODAY, TOMORROW = "pw_gpv_image_today", "pw_gpv_image_tomorrow"
# Порядок важливий: «сьогодні» обробляється першим, поки в стані ще є «завтра»
TRACKED = {
    TODAY: "Графік на сьогодні",
    TOMORROW: "Графік на завтра",
}

STATE_FILE = Path(__file__).with_name("state.json")
SEND_IMAGE = os.getenv("SEND_IMAGE", "1").strip() not in ("0", "false", "False", "no")
NO_CHANGES = "Клітинки графіка не змінилися"
FOOTER = "ℹ️ Проєкт некомерційний. З питань і пропозицій пишіть у Telegram: @Hikisan"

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


def fetch_grid(value: str) -> dict[str, str]:
    """Завантажити PNG і розібрати його на черги/півгодини."""
    response = requests.get(image_url(value), timeout=40)
    response.raise_for_status()
    return parse_image(response.content)


def try_grid(value: str, what: str) -> dict[str, str] | None:
    try:
        return fetch_grid(value)
    except Exception as exc:
        print(f"::warning::Не вдалося розібрати {what}: {exc}")
        return None


def kyiv_day(iso_date: str) -> date | None:
    try:
        return datetime.fromisoformat(iso_date.replace("Z", "+00:00")).astimezone(KYIV_TZ).date()
    except (ValueError, AttributeError):
        return None


def fmt_date(iso_date: str) -> str:
    if not iso_date:
        return "невідомо"
    try:
        dt = datetime.fromisoformat(iso_date.replace("Z", "+00:00"))
        return dt.astimezone(KYIV_TZ).strftime("%d.%m.%Y %H:%M")
    except ValueError:
        return iso_date


def unchanged(previous: dict | None, current: dict) -> bool:
    return bool(previous) and (
        previous.get("value") == current["value"]
        and previous.get("date") == current["date"]
    )


def is_new_day(previous: dict | None, current: dict) -> bool:
    """Чи опубліковано графік уже в інший (київський) день, ніж попередній."""
    if not previous:
        return True
    old, new = kyiv_day(previous.get("date", "")), kyiv_day(current["date"])
    return old is None or new is None or old != new


def pick_baseline(key: str, current: dict, options: dict) -> tuple[dict | None, bool]:
    """
    З чим порівнювати новий графік. Повертає (база, чи_це_перехід_через_північ).
    База None — порівнювати нема з чим, надсилаємо графік повністю.
    """
    previous = options.get(key)
    if key == TODAY:
        tomorrow = options.get(TOMORROW)
        if tomorrow and tomorrow.get("value") and (
            is_new_day(previous, current)
            or (current.get("grid") and current.get("grid") == tomorrow.get("grid"))
        ):
            # Настав новий день: учорашній «завтрашній» графік став «сьогоднішнім»
            return tomorrow, True
        if is_new_day(previous, current):
            return None, False
        return previous, False
    # «На завтра»: якщо опубліковано в інший день — це вже графік на новий день
    if is_new_day(previous, current):
        return None, False
    return previous, False


def build_message(label: str, current: dict, baseline: dict | None, rollover: bool) -> tuple[str | None, bool]:
    """
    Текст повідомлення і чи прикладати зображення.
    (None, _) — надсилати нічого не треба (у клітинках нічого не змінилося).
    """
    new_grid = current.get("grid")
    head = f"🕓 Оновлено: {fmt_date(current.get('date', ''))}"

    if not new_grid:
        return (
            f"🔔 {label} оновлено, але розібрати картинку не вдалося — "
            f"дивіться зображення.\n{head}\n\n🌐 {PAGE_URL}",
            True,
        )

    old_grid = None
    if baseline:
        old_grid = baseline.get("grid")
        if not old_grid and baseline.get("value"):
            # Стан зі старої версії скрипта без grid — розбираємо стару картинку
            old_grid = try_grid(baseline["value"], "попереднє зображення")

    if old_grid:
        diff = format_diff(old_grid, new_grid)
        if diff.startswith(NO_CHANGES):
            return None, False
        title = (
            f"🔔 {label} — зміни порівняно з учорашнім графіком на завтра!"
            if rollover
            else f"🔔 {label} — зміни в графіку!"
        )
        summary = format_schedule(new_grid, changed_groups(old_grid, new_grid))
        return (
            f"{title}\n{head}\n\n{diff}\n\n"
            f"📋 Тепер без світла:\n{summary}\n\n🌐 {PAGE_URL}",
            True,
        )

    if baseline and baseline.get("value") == current["value"]:
        return None, False  # той самий файл, порівняти клітинки не вдалося

    return (
        f"🆕 {label}: години без світла\n{head}\n\n"
        f"{format_schedule(new_grid)}\n\n🌐 {PAGE_URL}",
        True,
    )


def tg_post(token: str, method: str, data: dict) -> bool:
    try:
        response = requests.post(f"{TELEGRAM_API}{token}/{method}", data=data, timeout=40)
    except requests.RequestException as exc:
        print(f"::warning::Telegram {method} не вдався: {type(exc).__name__}")
        return False
    if not response.ok:
        print(f"::warning::Telegram {method} не вдався: {response.status_code} {response.text[:300]}")
    return response.ok


def send_telegram(token: str, chat_id: str, label: str, current: dict, text: str, with_image: bool) -> bool:
    """True, якщо головне (текстове) повідомлення доставлено."""
    if not tg_post(token, "sendMessage", {
        "chat_id": chat_id,
        "text": f"{text}\n\n{FOOTER}",
        "disable_web_page_preview": "true",
    }):
        return False
    print(f"Надіслано: {label}")
    if with_image and (SEND_IMAGE or not current.get("grid")):
        # Невдале фото — не причина повторювати вже надісланий текст
        tg_post(token, "sendPhoto", {
            "chat_id": chat_id,
            "photo": image_url(current["value"]),
            "caption": f"🖼 {label}",
        })
    return True


def main() -> int:
    token = os.getenv("TELEGRAM_BOT_TOKEN", "").strip()
    chat_id = os.getenv("TELEGRAM_CHAT_ID", "").strip()
    dry_run = not token or not chat_id

    if dry_run:
        print("DRY RUN: TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID не задані — "
              "повідомлення не надсилаються, але state.json оновлюється.")
    else:
        try:
            me = requests.get(f"{TELEGRAM_API}{token}/getMe", timeout=20)
            token_ok = me.ok and me.json().get("ok")
        except requests.RequestException as exc:
            print(f"::error::Telegram недоступний: {type(exc).__name__}")
            return 1
        if not token_ok:
            print(f"::error::Некоректний TELEGRAM_BOT_TOKEN: {me.text[:300]}")
            return 1

    state = load_state()
    options = state["options"]
    first_run = not options
    fetched_any = False
    sent_any = False

    for key, label in TRACKED.items():
        try:
            current = fetch_option(key)
        except Exception as exc:
            print(f"::warning::Помилка отримання {key}: {exc}")
            continue
        fetched_any = True

        if not current or not current.get("value"):
            # Графік прибрали (напр. «на завтра» до публікації) — забуваємо його,
            # щоб наступна публікація прийшла як новий графік
            if options.pop(key, None) is not None:
                print(f"{label}: графік прибрано з сайту")
            continue

        previous = options.get(key)
        if unchanged(previous, current):
            continue  # нічого не змінилося — навіть картинку не завантажуємо

        current["grid"] = try_grid(current["value"], f"зображення {key}")

        if first_run:
            # Найперший запуск — лише запам'ятовуємо стан без спаму
            options[key] = current
            continue

        baseline, rollover = pick_baseline(key, current, options)
        text, with_image = build_message(label, current, baseline, rollover)

        if text is None:
            print(f"{label}: файл оновлено, але клітинки не змінилися")
            options[key] = current
            continue

        print(f"Виявлено зміну: {label}\n{text}")
        if dry_run:
            delivered = True
        else:
            delivered = send_telegram(token, chat_id, label, current, text, with_image)
            sent_any = sent_any or delivered

        if delivered:
            options[key] = current
        else:
            # Стан не оновлюємо — наступний запуск спробує надіслати ще раз
            print(f"::warning::{label}: не надіслано, повторимо наступного разу")

    save_state(state)

    if not fetched_any:
        print("::error::Не вдалося отримати жодних даних з API сайту")
        return 1
    if not sent_any:
        print("Нових повідомлень немає.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
