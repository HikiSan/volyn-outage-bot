"""Мінімальний клієнт Telegram Bot API (лише requests)."""

from __future__ import annotations

import json

import requests

TELEGRAM_API = "https://api.telegram.org/bot"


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
    try:
        response = requests.post(f"{TELEGRAM_API}{token}/{method}", data=payload, timeout=timeout, files=files)
    except requests.RequestException as exc:
        print(f"::warning::Telegram {method} не вдався: {type(exc).__name__}")
        return False, None, None
    try:
        body = response.json()
    except ValueError:
        body = {}
    if not response.ok or not body.get("ok", False):
        code = body.get("error_code", response.status_code)
        print(f"::warning::Telegram {method} не вдався: {code} {str(body.get('description', ''))[:200]}")
        return False, None, code
    return True, body.get("result"), None
