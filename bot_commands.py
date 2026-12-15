"""
Обробка команд і кнопок бота.

Бот не працює постійно: під час кожного запуску в GitHub Actions він забирає
нові повідомлення через getUpdates і відповідає на них. Тому відповідь
приходить із затримкою в кілька хвилин.
"""

from __future__ import annotations

from typing import Callable

from gpv_parser import GROUPS
from subscribers import Subscribers
from tg import call

DELAY_NOTE = "⏳ Бот перевіряє повідомлення раз на кілька хвилин, тож відповідь може прийти не одразу."

QUEUE_KEYBOARD = {
    "inline_keyboard": [
        [{"text": f"Черга {g}", "callback_data": f"q:{g}"} for g in (f"{n}.1", f"{n}.2")]
        for n in range(1, 7)
    ]
}

KNOWN_COMMANDS = {"/start", "/add", "/adresy", "/cherga", "/queue", "/stop", "/now", "/status", "/help", "/info"}

FIND_QUEUE = "Свою чергу можна дізнатися за адресою на сайті Волиньобленерго або з квитанції."

# Кнопки замість команд: (напис, дія). Ті самі написи — у cloudflare/worker.js
# Кілька адрес уміє лише Cloudflare; тут «Додати» й «Мої адреси» просто змінюють чергу.
ACTIONS = (("📊 Мій графік", "now"), ("➕ Додати адресу", "add"), ("⚙️ Мої адреси", "adresy"),
           ("ℹ️ Інфо", "info"))
BUTTON_COMMANDS = {
    **{label: f"/{action}" for label, action in ACTIONS},
    "🔄 Змінити чергу": "/cherga",  # кнопки старого меню
    "🔕 Відписатися": "/stop",
}
MENU_CALLBACKS = {f"a:{action}" for action in ("now", "add", "adresy", "info", "cherga", "stop")}


def menu_for(chat_id: int | str) -> dict:
    """Кнопки внизу екрана; у групі — під повідомленням, бо звичайного тексту бот там не бачить."""
    now, add, places, info = ACTIONS
    rows = ((now,), (add, places), (info,))
    if str(chat_id).startswith("-"):
        return {"inline_keyboard": [
            [{"text": label, "callback_data": f"a:{action}"} for label, action in row] for row in rows
        ]}
    return {"keyboard": [[label for label, _ in row] for row in rows], "resize_keyboard": True, "is_persistent": True}


def process_updates(
    token: str,
    state: dict,
    subs: Subscribers,
    schedule_text: Callable[[str], str],
    info_text: str,
    bot_username: str | None = None,
) -> int:
    """
    Обробити нові повідомлення. Повертає кількість оброблених оновлень.

    Бота можна додати в груповий чат (напр. чат будинку): там він реагує лише
    на свої команди (/start, /cherga, /now, /stop або /start@імʼя_бота) і
    ігнорує звичайну переписку та команди інших ботів.
    """
    request = {
        "offset": state.get("tg_offset"),
        "timeout": 0,
        "allowed_updates": ["message", "callback_query"],
    }
    ok, updates, code = call(token, "getUpdates", request)
    if code == 409 and state.pop("webhook", None):
        # Cloudflare вимкнули (прибрали WORKER_URL) — повертаємо відповіді сюди
        call(token, "deleteWebhook")
        ok, updates, code = call(token, "getUpdates", request)
    if not ok or not updates:
        return 0

    def send(chat_id, text, keyboard=None):
        call(token, "sendMessage", {
            "chat_id": chat_id,
            "text": text,
            "reply_markup": keyboard,
            "disable_web_page_preview": "true",
        })

    def handle_message(message):
        chat = message.get("chat") or {}
        chat_id = chat.get("id")
        text = (message.get("text") or "").strip()
        if chat_id is None or not text:
            return
        text = BUTTON_COMMANDS.get(text, text)
        first = text.split()[0]
        command, _, addressee = first.partition("@")
        command = command.lower()

        if chat.get("type") in ("group", "supergroup"):
            # У групі не відповідаємо на звичайні повідомлення сусідів
            if command not in KNOWN_COMMANDS:
                return
            # /start@ІншийБот — команда іншому боту
            if addressee and bot_username and addressee.lower() != bot_username.lower():
                return

        if command in ("/info", "/help"):
            send(chat_id, info_text, menu_for(chat_id) if subs.get(chat_id) else QUEUE_KEYBOARD)
        elif command == "/start":
            send(chat_id,
                 "Привіт! Я повідомляю про графік відключень світла на Волині "
                 "і зміни в ньому — лише для вашої черги.\n\nОберіть свою чергу. " + FIND_QUEUE + "\n\n" + DELAY_NOTE,
                 QUEUE_KEYBOARD)
        elif command in ("/cherga", "/queue", "/add", "/adresy"):
            send(chat_id, "Оберіть свою чергу:", QUEUE_KEYBOARD)
        elif command == "/stop":
            removed = subs.remove(chat_id)
            send(chat_id, "Вас відписано. Щоб повернутися, оберіть чергу:" if removed
                 else "Ви й так не підписані. Щоб підписатися, оберіть чергу:", QUEUE_KEYBOARD)
        elif command in ("/now", "/status"):
            queue = subs.get(chat_id)
            if queue:
                send(chat_id, f"Ваша черга: {queue}\n\n{schedule_text(queue)}", menu_for(chat_id))
            else:
                send(chat_id, "Ви ще не обрали чергу:", QUEUE_KEYBOARD)
        else:
            queue = subs.get(chat_id)
            send(chat_id, f"Ваша черга: {queue}\n\nСкористайтеся кнопками нижче 👇" if queue
                 else "Оберіть свою чергу. " + FIND_QUEUE,
                 menu_for(chat_id) if queue else QUEUE_KEYBOARD)

    for update in updates:
        state["tg_offset"] = update["update_id"] + 1

        if "callback_query" in update:
            cq = update["callback_query"]
            data = cq.get("data", "")
            msg = cq.get("message") or {}
            chat_id = (msg.get("chat") or {}).get("id")
            if chat_id is not None and data in MENU_CALLBACKS:
                # Кнопка меню в групі — те саме, що відповідна команда
                call(token, "answerCallbackQuery", {"callback_query_id": cq["id"]})
                handle_message({"chat": msg["chat"], "text": f"/{data[2:]}"})
                continue
            queue = data[2:] if data.startswith("q:") else None
            if chat_id is None or queue not in GROUPS:
                call(token, "answerCallbackQuery", {"callback_query_id": cq["id"]})
                continue
            subs.set(chat_id, queue)
            call(token, "answerCallbackQuery", {"callback_query_id": cq["id"], "text": f"Обрано чергу {queue}"})
            call(token, "editMessageText", {
                "chat_id": chat_id,
                "message_id": msg.get("message_id"),
                "text": f"✅ Ваша черга: {queue}",
            })
            send(chat_id,
                 f"Готово! Надсилатиму графік черги {queue} щодня о 06:00 і 21:00, а зміни — одразу.\n\n{schedule_text(queue)}", menu_for(chat_id))
            continue

        handle_message(update.get("message") or {})

    return len(updates)
