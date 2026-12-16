"""Мінімальний клієнт Telegram Bot API (лише requests), придатний для розсилки з кількох потоків."""

from __future__ import annotations

import json
import threading
import time
from datetime import datetime, timedelta, timezone

import requests

try:
    from zoneinfo import ZoneInfo
    KYIV = ZoneInfo("Europe/Kyiv")
except Exception:  # немає бази часових поясів — приблизно, без переходу на літній час
    KYIV = timezone(timedelta(hours=2))

TELEGRAM_API = "https://api.telegram.org/bot"
# Telegram дозволяє близько 30 повідомлень на секунду загалом — тримаємо запас
RATE = 25
SENDING = {"sendMessage", "sendPhoto", "sendMediaGroup"}
NETWORK_DELAYS = (3, 10, 20)  # паузи перед повтором, якщо з'єднання з Telegram не вдалося, с
# Нічна тиша: з 23:00 до 07:00 за Києвом усе надсилаємо без звуку (розсилка о 06:00, зміни вночі).
# GitHub відповідей на дії людей не надсилає — лише розсилки, тож без звуку вночі — усе.
QUIET_FROM, QUIET_TO = 23, 7


def quiet_now(now: datetime | None = None) -> bool:
    hour = (now or datetime.now(KYIV)).astimezone(KYIV).hour
    return hour >= QUIET_FROM or hour < QUIET_TO

_local = threading.local()
_lock = threading.Lock()
_next_slot = 0.0


def _session() -> requests.Session:
    """Своє з'єднання для кожного потоку: без нового TLS-рукостискання на кожне повідомлення."""
    if not hasattr(_local, "session"):
        _local.session = requests.Session()
    return _local.session


def _throttle(count: int) -> None:
    """Не більше RATE повідомлень на секунду на всі потоки разом (альбом — кілька повідомлень)."""
    global _next_slot
    with _lock:
        now = time.monotonic()
        start = max(now, _next_slot)
        _next_slot = start + count / RATE
    if start > now:
        time.sleep(start - now)


def _not_sent(exc: requests.RequestException) -> bool:
    """Чи запит точно не дійшов до Telegram: з'єднання навіть не встановилося."""
    return isinstance(exc, requests.ConnectTimeout) or "NewConnectionError" in repr(exc)


def call(token: str, method: str, data: dict | None = None, timeout: int = 40,
         files: dict | None = None) -> tuple[bool, object, int | None]:
    """
    Виклик методу Bot API. Повертає (успіх, result, код_помилки).
    Значення-словники/списки (reply_markup тощо) автоматично кодуються в JSON.
    У лог не пишемо chat id — у публічному репозиторії логи Actions відкриті.
    """
    payload = {
        k: json.dumps(v, ensure_ascii=False) if isinstance(v, (dict, list)) else v
        for k, v in (data or {}).items()
        if v is not None
    }
    if method in SENDING:
        media = (data or {}).get("media")
        _throttle(len(media) if isinstance(media, list) else 1)
        if quiet_now() and "disable_notification" not in payload:
            payload["disable_notification"] = "true"  # уночі — без звуку

    delays = iter(NETWORK_DELAYS)
    asked_to_wait = False
    while True:
        try:
            response = _session().post(f"{TELEGRAM_API}{token}/{method}", data=payload,
                                       timeout=timeout, files=files)
        except requests.RequestException as exc:
            # Надсилання повторюємо, лише якщо воно точно не дійшло, інакше буде дубль
            delay = next(delays, None) if method not in SENDING or _not_sent(exc) else None
            if delay is not None:
                time.sleep(delay)
                continue
            print(f"::warning::Telegram {method} не вдався: {type(exc).__name__}")
            return False, None, None
        try:
            body = response.json()
        except ValueError:
            body = {}
        if response.ok and body.get("ok", False):
            return True, body.get("result"), None
        code = body.get("error_code", response.status_code)
        wait = (body.get("parameters") or {}).get("retry_after")
        if code == 429 and not asked_to_wait and isinstance(wait, int) and wait <= 30:
            asked_to_wait = True
            time.sleep(wait)  # Telegram попросив зачекати — пробуємо ще раз
            continue
        print(f"::warning::Telegram {method} не вдався: {code} {str(body.get('description', ''))[:200]}")
        return False, None, code
