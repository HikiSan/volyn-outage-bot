"""
Зв'язок із Cloudflare Worker (cloudflare/worker.js), який миттєво відповідає людям.

Вмикається секретами WORKER_URL і WORKER_KEY. Тоді підписники зберігаються
в Cloudflare, а команди Telegram отримує Worker, а не цей скрипт.
"""

from __future__ import annotations

import hashlib
import os
import time

import requests

from subscribers import Subscribers
from tg import call

ALLOWED_UPDATES = ["message", "callback_query", "my_chat_member"]


class WorkerError(RuntimeError):
    pass


class WorkerSubscribers(Subscribers):
    """Той самий інтерфейс, що й Subscribers, але список лежить у Cloudflare."""

    def __init__(self):
        self.url = os.getenv("WORKER_URL", "").strip().rstrip("/")
        self.key = os.getenv("WORKER_KEY", "").strip()
        if self.url and "://" not in self.url:
            self.url = "https://" + self.url
        self.enabled = bool(self.url and self.key)
        self.data: dict[str, str] = {}
        self._removed: list[str] = []

    def _request(self, method: str, path: str, payload: dict | None = None) -> dict:
        error = ""
        for attempt in range(3):
            if attempt:
                time.sleep(2)
            try:
                response = requests.request(
                    method, self.url + path, json=payload, timeout=20,
                    headers={"Authorization": f"Bearer {self.key}",
                             "User-Agent": "volyn-outage-bot"},
                )
                if response.ok:
                    return response.json()
                error = f"HTTP {response.status_code}"
                if response.status_code == 403:
                    error += " — WORKER_KEY на GitHub і в Cloudflare різні"
                    break
            except (requests.RequestException, ValueError) as exc:
                error = type(exc).__name__
        raise WorkerError(f"Cloudflare {path}: {error}")

    def load(self) -> None:
        answer = self._request("GET", "/api/subscribers")
        # Новий Cloudflare віддає всі адреси (places), старий — лише чергу (subs)
        places = answer.get("places")
        self.data = dict(places) if isinstance(places, dict) else dict(answer["subs"])

    def remove(self, chat_id: int | str) -> bool:
        self._removed.append(str(chat_id))
        return super().remove(chat_id)

    def save(self) -> bool:
        if not self._removed:
            return False
        self._request("POST", "/api/remove", {"ids": self._removed})
        self._removed = []
        return True

    def sync(self, options: dict, digest: dict | None = None) -> None:
        """Передати розпізнаний графік (для /now) і які щоденні розсилки вже зроблено."""
        self._request("POST", "/api/sync", {"options": options, "digest": digest or {}})

    def upload_card(self, day: str, queue: str, row: str, png: bytes) -> None:
        """Картинка черги на день — Cloudflare надсилає її, коли людина обирає чергу."""
        try:
            response = requests.post(
                f"{self.url}/api/card", params={"day": day, "q": queue, "row": row},
                data=png, timeout=20,
                headers={"Authorization": f"Bearer {self.key}", "Content-Type": "image/png",
                         "User-Agent": "volyn-outage-bot"},
            )
        except requests.RequestException as exc:
            raise WorkerError(f"Cloudflare /api/card: {type(exc).__name__}") from exc
        if not response.ok:
            hint = " — оновіть worker.js у Cloudflare" if response.status_code == 404 else ""
            raise WorkerError(f"Cloudflare /api/card: HTTP {response.status_code}{hint}")

    def import_from(self, old: Subscribers) -> int:
        """Одноразово перенести підписників із subscribers.enc."""
        count = len(old.data)
        if count:
            self._request("POST", "/api/import", {"subs": old.data})
            old.data = {}
            old.save()
        return count

    def ensure_webhook(self, token: str, state: dict) -> None:
        """Спрямувати повідомлення Telegram у Cloudflare (якщо ще не спрямовані)."""
        target = f"{self.url}/telegram"
        secret = hashlib.sha256(f"telegram:{self.key}".encode()).hexdigest()
        # Відбиток налаштувань: зміниться адреса або ключ — webhook оновиться
        mark = hashlib.sha256(f"{target}|{secret}|{ALLOWED_UPDATES}".encode()).hexdigest()[:16]
        ok, info, _ = call(token, "getWebhookInfo")
        if not ok:
            raise WorkerError("Telegram getWebhookInfo не відповів")
        if info.get("url") == target and state.get("webhook") == mark:
            return
        if not info.get("url") and state.get("tg_offset"):
            # Підтверджуємо вже оброблені повідомлення, щоб Telegram не надіслав їх удруге
            call(token, "getUpdates", {"offset": state["tg_offset"], "limit": 1, "timeout": 0})
        ok, _, _ = call(token, "setWebhook", {
            "url": target, "secret_token": secret, "allowed_updates": ALLOWED_UPDATES,
        })
        if not ok:
            raise WorkerError("Telegram не прийняв адресу WORKER_URL")
        state["webhook"] = mark
        state.pop("tg_offset", None)
        print("Повідомлення Telegram тепер отримує Cloudflare")
