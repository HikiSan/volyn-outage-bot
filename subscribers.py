"""
Зашифрований список підписників: {chat_id: "3.1"}.

Репозиторій може бути публічним, тому Telegram id людей не можна зберігати
відкрито. Файл subscribers.enc шифрується ключем із секрету SUBSCRIBERS_KEY
(Fernet: AES-128 + HMAC). Без ключа його вміст прочитати неможливо.
"""

from __future__ import annotations

import json
import os
from pathlib import Path

from cryptography.fernet import Fernet, InvalidToken

SUBS_FILE = Path(__file__).with_name("subscribers.enc")


class Subscribers:
    def __init__(self, key: str | None = None, path: Path = SUBS_FILE):
        key = (key if key is not None else os.getenv("SUBSCRIBERS_KEY", "")).strip()
        self.path = path
        self.enabled = bool(key)
        try:
            self._fernet = Fernet(key.encode()) if key else None
        except ValueError as exc:
            raise RuntimeError(
                "Секрет SUBSCRIBERS_KEY має неправильний формат — потрібен рядок із 44 символів"
            ) from exc
        self.data: dict[str, str] = {}
        self._loaded: dict[str, str] = {}
        if self.enabled and path.exists():
            try:
                self.data = json.loads(self._fernet.decrypt(path.read_bytes()))
            except InvalidToken as exc:
                # Не перезаписуємо файл, якщо ключ не той, — інакше втратимо підписників
                raise RuntimeError(
                    "Не вдалося розшифрувати subscribers.enc — перевірте секрет SUBSCRIBERS_KEY"
                ) from exc
        self._loaded = dict(self.data)

    def set(self, chat_id: int | str, queue: str) -> None:
        self.data[str(chat_id)] = queue

    def remove(self, chat_id: int | str) -> bool:
        return self.data.pop(str(chat_id), None) is not None

    def get(self, chat_id: int | str) -> str | None:
        return self.data.get(str(chat_id))

    def by_queue(self) -> dict[str, list[str]]:
        result: dict[str, list[str]] = {}
        for chat_id, queue in self.data.items():
            result.setdefault(queue, []).append(chat_id)
        return result

    def save(self) -> bool:
        """Зберегти, лише якщо список змінився (шифротекст щоразу різний — без зайвих комітів)."""
        if not self.enabled or self.data == self._loaded:
            return False
        payload = json.dumps(self.data, sort_keys=True).encode()
        self.path.write_bytes(self._fernet.encrypt(payload))
        self._loaded = dict(self.data)
        return True
