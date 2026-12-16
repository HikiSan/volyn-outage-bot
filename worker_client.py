"""
Зв'язок із Cloudflare Worker (cloudflare/worker.js).

Cloudflare зберігає підписників і їхні адреси, відповідає на кнопки бота
й показує картинки черг. Вмикається секретами WORKER_URL і WORKER_KEY.
"""

from __future__ import annotations

import hashlib
import os
import time

import requests

from tg import call

ALLOWED_UPDATES = ["message", "callback_query", "my_chat_member"]


class WorkerError(RuntimeError):
    pass


def places_of(value) -> list[tuple[str, str]]:
    """Адреси підписника: [(черга, назва)]; стара форма "3.1" — одна адреса без назви."""
    if isinstance(value, str):
        return [(value, "")] if value else []
    if isinstance(value, (list, tuple)):
        return [(str(p[0]), str(p[1]) if len(p) > 1 and p[1] else "")
                for p in value if isinstance(p, (list, tuple)) and p]
    return []


class Cloudflare:
    def __init__(self):
        self.url = os.getenv("WORKER_URL", "").strip().rstrip("/")
        self.key = os.getenv("WORKER_KEY", "").strip()
        if self.url and "://" not in self.url:
            self.url = "https://" + self.url
        self.enabled = bool(self.url and self.key)
        self.data: dict = {}
        self.loaded = False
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

    # ---------- підписники ----------

    def load(self) -> None:
        """Завантажити підписників (раз за запуск)."""
        if self.loaded or not self.enabled:
            return
        answer = self._request("GET", "/api/subscribers")
        # Новий Cloudflare віддає всі адреси (places), старий — лише чергу (subs)
        places = answer.get("places")
        self.data = dict(places) if isinstance(places, dict) else dict(answer["subs"])
        self.loaded = True

    def places(self, chat_id: int | str) -> list[tuple[str, str]]:
        return places_of(self.data.get(str(chat_id)))

    def people(self) -> dict[str, list[tuple[str, str]]]:
        """Усі підписники з їхніми адресами: {chat_id: [(черга, назва)]}."""
        return {chat_id: places for chat_id, value in self.data.items() if (places := places_of(value))}

    def remove(self, chat_id: int | str) -> None:
        """Людина заблокувала бота — приберемо її в Cloudflare наприкінці запуску."""
        if self.data.pop(str(chat_id), None) is not None:
            self._removed.append(str(chat_id))

    def save(self) -> bool:
        if not self._removed:
            return False
        self._request("POST", "/api/remove", {"ids": self._removed})
        self._removed = []
        return True

    # ---------- графік і картинки ----------

    def sync(self, options: dict, digest: dict | None = None) -> None:
        """Передати розпізнаний графік (для «Мій графік») і які щоденні розсилки вже зроблено."""
        self._request("POST", "/api/sync", {"options": options, "digest": digest or {}})

    def rivne_page(self) -> str:
        """Сторінка Рівнеобленерго через Cloudflare — якщо з GitHub сайт не відкрився."""
        return str(self._request("GET", "/api/rivne").get("html", ""))

    def frankivsk(self) -> dict:
        """Дані Франківська (бета), які збирає Cloudflare: {"days": {"2026-12-16": {"i1.1": "0101…"}}, "updated": …}."""
        return self._request("GET", "/api/frankivsk")

    def ternopil(self) -> dict:
        """Дані Тернополя (бета), які збирає Cloudflare з адрес кожної підчерги."""
        return self._request("GET", "/api/ternopil")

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
        ok, _, _ = call(token, "setWebhook", {
            "url": target, "secret_token": secret, "allowed_updates": ALLOWED_UPDATES,
        })
        if not ok:
            raise WorkerError("Telegram не прийняв адресу WORKER_URL")
        state["webhook"] = mark
        state.pop("tg_offset", None)
        print("Повідомлення Telegram тепер отримує Cloudflare")
