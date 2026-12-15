"""
Одноразова перевірка графіка погодинних відключень Волиньобленерго.

Запускається за розкладом у GitHub Actions. Окрім самого файлу графіка,
розбирає зображення по клітинках і повідомляє, які саме черги та півгодини
змінилися: наприклад, «Черга 1.1: 18:30–20:00 — світло зникло».

Типи повідомлень:
  * новий графік (напр. «на завтра» вперше опубліковано) — години для всіх черг;
  * зміни в уже опублікованому графіку — лише те, що змінилося;
  * картинку ще не вдалося розібрати — нічого не пишемо, пробуємо знову за кілька хвилин.
Після півночі графік «на завтра» стає графіком «на сьогодні» — це не зміна,
тож новий «сьогоднішній» графік порівнюється зі збереженим «завтрашнім».
"""

from __future__ import annotations

import hashlib
import json
import os
import sys
import time
from datetime import date, datetime, timedelta
from pathlib import Path

import requests

from bot_commands import menu_for, process_updates
from card import draw_card
from gpv_parser import changed_groups, format_diff, format_schedule, off_ranges, parse_image
from subscribers import Subscribers
from tg import call
from worker_client import WorkerError, WorkerSubscribers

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
# Щоденна розсилка за київським часом: (назва, з якої години, до якої, який графік).
# Запас у 2 години — якщо запуск запізнився; двічі за день те саме не надсилається.
DIGESTS = (
    ("morning", 6, 8, TODAY),
    ("evening", 21, 23, TOMORROW),
)
# Сайт інколи оголошує графік раніше, ніж картинка справді готова.
RETRY_DELAYS = (5, 10, 15)  # паузи між спробами в межах одного запуску, с
# Людям про це не пишемо: просто чекаємо, доки картинку вдасться розібрати
# (Cloudflare запускає перевірку кожні 3 хв, зазвичай вдається за 5–10 хв).
WARN_AFTER = 3  # після стількох невдалих запусків старий графік у «Мій графік» не показуємо
GIVE_UP_AFTER = 40  # і після стількох припиняємо спроби (близько 2 годин)
NO_CHANGES = "Клітинки графіка не змінилися"
WEEKDAYS = ("Понеділок", "Вівторок", "Середа", "Четвер", "Пʼятниця", "Субота", "Неділя")
# Сайт, примітка й контакт — лише в кнопці «ℹ️ Інфо», щоб не захаращувати сповіщення
INFO_TEXT = (
    "ℹ️ Про бота\n\n"
    "Надсилаю графік погодинних відключень світла Волиньобленерго для ваших адрес: "
    "щодня о 06:00 (на сьогодні) і о 21:00 (на завтра), а зміни — одразу.\n\n"
    f"🌐 Графік на сайті: {PAGE_URL}\n\n"
    "🔎 Свою чергу можна дізнатися за адресою на сайті Волиньобленерго або з квитанції.\n\n"
    "Проєкт некомерційний. З питань і пропозицій пишіть у Telegram: @Hikisan"
)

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
    response = requests.get(image_url(value), timeout=40, headers={"Cache-Control": "no-cache"})
    response.raise_for_status()
    if not response.content.startswith(b"\x89PNG"):
        kind = response.headers.get("Content-Type", "?")
        raise ValueError(f"замість PNG прийшло {kind}, {len(response.content)} байт")
    return parse_image(response.content)


def try_grid(value: str, what: str) -> dict[str, str] | None:
    for delay in (*RETRY_DELAYS, None):
        try:
            return fetch_grid(value)
        except Exception as exc:
            error = exc
        if delay is not None:
            time.sleep(delay)
    print(f"::warning::Не вдалося розібрати {what}: {error}")
    return None


def kyiv_day(iso_date: str) -> date | None:
    try:
        return datetime.fromisoformat(iso_date.replace("Z", "+00:00")).astimezone(KYIV_TZ).date()
    except (ValueError, AttributeError):
        return None


def published_at(iso_date: str) -> datetime | None:
    """Коли графік оновили на сайті, за київським часом."""
    try:
        dt = datetime.fromisoformat(iso_date.replace("Z", "+00:00"))
    except (ValueError, AttributeError):
        return None
    local = dt.astimezone(KYIV_TZ)
    if local > now_kyiv() + timedelta(minutes=5):
        local = dt  # сайт інколи підписує київський час як UTC — «майбутнього» не буває
    return local


def fmt_date(iso_date: str) -> str:
    if not iso_date:
        return "невідомо"
    local = published_at(iso_date)
    return local.strftime("%d.%m.%Y %H:%M") if local else iso_date


def times_line(iso_date: str) -> str:
    """Останній рядок сповіщення: коли графік оновили на сайті й коли бот його надіслав."""
    sent = now_kyiv()

    def short(moment: datetime) -> str:
        return f"о {moment:%H:%M}" if moment.date() == sent.date() else f"{moment:%d.%m} о {moment:%H:%M}"

    published = published_at(iso_date)
    return f"🕓 Графік оновлено {short(published) if published else '(невідомо коли)'}, надіслано {short(sent)}"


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


def build_message(
    label: str, current: dict, baseline: dict | None, rollover: bool
) -> tuple[str | None, bool, dict | None]:
    """
    Повне повідомлення (для власника), чи прикладати зображення, і з чим порівнювали.
    (None, ...) — надсилати нічого не треба (у клітинках нічого не змінилося).
    """
    new_grid = current.get("grid")
    head = times_line(current.get("date", ""))

    if not new_grid:
        return (
            f"🔔 {label} оновлено, але розібрати картинку не вдалося — "
            f"дивіться зображення.\n\n{head}",
            True,
            None,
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
            return None, False, old_grid
        title = (
            f"🔔 {label} — зміни порівняно з учорашнім графіком на завтра!"
            if rollover
            else f"🔔 {label} — зміни в графіку!"
        )
        summary = format_schedule(new_grid, changed_groups(old_grid, new_grid))
        return (
            f"{title}\n\n{diff}\n\n"
            f"📋 Тепер без світла:\n{summary}\n\n{head}",
            True,
            old_grid,
        )

    if baseline and baseline.get("value") == current["value"]:
        return None, False, None  # той самий файл, порівняти клітинки не вдалося

    return (
        f"🆕 {label}: години без світла\n\n"
        f"{format_schedule(new_grid)}\n\n{head}",
        True,
        None,
    )


def queue_message(label: str, current: dict, old_grid: dict | None, queue: str) -> str | None:
    """Повідомлення для підписника лише про його чергу; None — його черги не стосується."""
    new_grid = current.get("grid")
    if not new_grid:
        return (f"🔔 {label} оновлено, але розібрати картинку не вдалося — "
                f"перевірте свою чергу {queue} на сайті.")
    hours = off_ranges(new_grid.get(queue, ""))
    now_line = ("без світла: " + ", ".join(hours)) if hours else "відключень немає ✅"
    if old_grid is None:
        return f"🆕 {label}, черга {queue}:\n{now_line}"
    if old_grid.get(queue) == new_grid.get(queue):
        return None
    diff = format_diff({queue: old_grid.get(queue, "")}, {queue: new_grid.get(queue, "")})
    return (f"🔔 {label}: зміни для черги {queue}!\n\n{diff}\n\n"
            f"📋 Тепер {now_line}")


def queue_schedule_text(options: dict, queue: str) -> str:
    """Графік черги на сьогодні й завтра — для /now і після вибору черги."""
    lines = []
    for key, name in ((TODAY, "Сьогодні"), (TOMORROW, "Завтра")):
        grid = (options.get(key) or {}).get("grid")
        if not grid:
            lines.append(f"{name}: графіка ще немає" if key == TOMORROW else f"{name}: немає даних")
            continue
        hours = off_ranges(grid.get(queue, ""))
        lines.append(f"{name}: " + (("без світла " + ", ".join(hours)) if hours else "відключень немає ✅"))
    return "\n".join(lines)


def now_kyiv() -> datetime:
    return datetime.now(KYIV_TZ)


def due_digest(state: dict, now: datetime) -> tuple[str, str] | None:
    """Яку щоденну розсилку час надіслати: (назва, ключ графіка) або None."""
    for name, start, end, key in DIGESTS:
        if start <= now.hour < end and state.get("digest", {}).get(name) != now.date().isoformat():
            return name, key
    return None


def digest_source(options: dict, key: str, today: date) -> dict | None:
    """Розпізнаний графік саме на потрібний день; застарілий не повертаємо."""
    def published(option_key: str, day: date) -> dict | None:
        item = options.get(option_key)
        fresh = item and item.get("grid") and kyiv_day(item.get("date", "")) == day
        return item if fresh else None

    if key == TOMORROW:
        return published(TOMORROW, today)
    # Сайт міг ще не оновити «сьогодні» — тоді це вчорашній «завтрашній» графік
    return published(TODAY, today) or published(TOMORROW, today - timedelta(days=1))


def group_places(places: list[tuple[str, str]]) -> dict[str, list[str]]:
    """Адреси з однаковою чергою разом: {"1.1": ["🏠 Дім", "👪 Батьки"]}."""
    groups: dict[str, list[str]] = {}
    for queue, name in places:
        groups.setdefault(queue, []).append(name)
    return groups


def names_of(names: list[str]) -> str:
    return ", ".join(name for name in names if name)


def with_names(names: list[str], text: str) -> str:
    """Назва адреси першим рядком: «🏠 Дім» над повідомленням про чергу."""
    header = names_of(names)
    return f"{header}\n{text}" if header else text


def send_album(token: str, chat_id: str, items: list[tuple[dict, str]]) -> None:
    """Кілька картинок одним альбомом; items — (картинка черги, підпис)."""
    usable = [(card, caption) for card, caption in items if card][:10]
    if not usable:
        return
    media, files = [], {}
    for i, (card, caption) in enumerate(usable):
        if card.get("id"):
            media.append({"type": "photo", "media": card["id"], "caption": caption})
        else:
            files[f"c{i}"] = (f"c{i}.png", card["png"], "image/png")
            media.append({"type": "photo", "media": f"attach://c{i}", "caption": caption})
    if len(media) == 1:
        single = files.get("c0")
        ok, result, _ = call(token, "sendPhoto", {
            "chat_id": chat_id, "photo": None if single else media[0]["media"], "caption": media[0]["caption"],
        }, files={"photo": single} if single else None)
        result = [result] if ok else []
    else:
        ok, result, _ = call(token, "sendMediaGroup", {"chat_id": chat_id, "media": media}, files=files or None)
    for (card, _), message in zip(usable, result if ok and isinstance(result, list) else []):
        sizes = (message or {}).get("photo")
        if sizes:
            card["id"] = sizes[-1]["file_id"]  # далі Telegram бере картинку за file_id


def send_digest(token: str, subs: Subscribers, owner_id: str, options: dict,
                key: str, now: datetime, unreadable: bool = False) -> bool:
    """Щоденний графік: власнику — всі черги, підписникам — лише їхня."""
    morning = key == TODAY
    day = now.date() if morning else now.date() + timedelta(days=1)
    title = f"{'☀️' if morning else '🌙'} {TRACKED[key]}, {day:%d.%m}"
    current = None if unreadable else digest_source(options, key, now.date())
    missing = (f"{title}: не вдалося розібрати картинку, дивіться на сайті." if unreadable
               else f"{title}: ще не опубліковано. Напишу, щойно зʼявиться.")

    # Власник з адресами отримує те саме, що й усі; без адрес — повний список черг
    if owner_id and not subs.places(owner_id):
        text = (f"{title}: години без світла\n\n{format_schedule(current['grid'])}\n\n"
                f"{times_line(current.get('date', ''))}" if current else missing)
        if not send_owner(token, owner_id, title, current or {}, text, bool(current)):
            return False
    sent, cards = 0, {}

    def queue_line(queue: str) -> str:
        hours = off_ranges(current["grid"].get(queue, ""))
        return "без світла: " + ", ".join(hours) if hours else "відключень немає ✅"

    for sub_id, places in (subs.people() if subs.enabled else {}).items():
        groups = group_places(places)
        if not current:
            ok, code = send_queue(token, sub_id, missing, {})
        else:
            for queue in groups:
                if queue not in cards:
                    cards[queue] = make_card(key, current, queue, day)
            if len(groups) == 1:
                (queue, names), = groups.items()
                text = (with_names(names, f"{title}, черга {queue}:\n{queue_line(queue)}")
                        + f"\n\n{times_line(current.get('date', ''))}")
                ok, code = send_queue(token, sub_id, text, cards[queue])
            else:
                # Кілька адрес — альбом картинок і під ним текст про кожну
                send_album(token, sub_id, [(cards[queue], names_of(names) or f"Черга {queue}")
                                           for queue, names in groups.items()])
                sections = [f"{names_of(names) + ' — черга' if names_of(names) else 'Черга'} {queue}:\n{queue_line(queue)}"
                            for queue, names in groups.items()]
                text = f"{title}\n\n" + "\n\n".join(sections) + f"\n\n{times_line(current.get('date', ''))}"
                ok, code = send_queue(token, sub_id, text, {})
        if ok:
            sent += 1
        elif code == 403:
            subs.remove(sub_id)
        time.sleep(0.05)  # ліміти Telegram
    print(f"Щоденний графік надіслано підписникам: {sent}")
    return True


def send_owner(token: str, chat_id: str, label: str, current: dict, text: str, with_image: bool) -> bool:
    """Повне повідомлення власнику (як і раніше). True, якщо текст доставлено."""
    ok, _, _ = call(token, "sendMessage", {
        "chat_id": chat_id,
        "text": text,
        "disable_web_page_preview": "true",
    })
    if not ok:
        return False
    print(f"Надіслано власнику: {label}")
    if with_image and (SEND_IMAGE or not current.get("grid")):
        # Невдале фото — не причина повторювати вже надісланий текст
        call(token, "sendPhoto", {
            "chat_id": chat_id,
            "photo": image_url(current["value"]),
            "caption": f"🖼 {label}",
        })
    return True


def make_card(key: str, current: dict, queue: str, day: date | None = None) -> dict:
    """Картинка черги для розсилки; порожній словник — надсилаємо лише текст."""
    row = (current.get("grid") or {}).get(queue, "")
    if not SEND_IMAGE or len(row) != 48:
        return {}
    if day is None:
        day = now_kyiv().date()
        if key == TOMORROW:
            day += timedelta(days=1)
    try:
        return {"png": draw_card(queue, row, f"{TRACKED[key]}, {day:%d.%m.%Y}")}
    except Exception as exc:
        print(f"::warning::Картинку черги не намальовано, надсилаємо текст: {exc}")
        return {}


def send_queue(token: str, chat_id: str, text: str, card: dict) -> tuple[bool, int | None]:
    """Картинка з підписом; якщо з нею не вийшло — той самий текст без неї."""
    menu = menu_for(chat_id)
    if card and len(text.encode("utf-16-le")) // 2 <= 1024:  # ліміт підпису Telegram
        # Файл вантажимо один раз на чергу, далі Telegram бере його за file_id
        files = None if card.get("id") else {"photo": ("grafik.png", card["png"], "image/png")}
        ok, result, code = call(token, "sendPhoto", {
            "chat_id": chat_id, "photo": card.get("id"), "caption": text, "reply_markup": menu,
        }, files=files)
        if ok:
            sizes = result.get("photo") if isinstance(result, dict) else None
            if sizes:
                card["id"] = sizes[-1]["file_id"]
            return True, None
        if code == 403:
            return False, code
    ok, _, code = call(token, "sendMessage", {
        "chat_id": chat_id, "text": text, "reply_markup": menu, "disable_web_page_preview": "true",
    })
    return ok, code


def send_subscribers(token: str, subs: Subscribers, key: str,
                     current: dict, old_grid: dict | None) -> int:
    """Розіслати кожному лише його адреси, яких стосується зміна. Повертає кількість надісланих."""
    sent, texts, cards = 0, {}, {}
    for sub_id, places in subs.people().items():
        for queue, names in group_places(places).items():
            if queue not in texts:
                texts[queue] = queue_message(TRACKED[key], current, old_grid, queue)
            if texts[queue] is None:
                continue  # цієї черги зміна не стосується
            if queue not in cards:
                cards[queue] = make_card(key, current, queue)
            text = f"{with_names(names, texts[queue])}\n\n{times_line(current.get('date', ''))}"
            ok, code = send_queue(token, sub_id, text, cards[queue])
            time.sleep(0.05)  # ліміти Telegram
            if ok:
                sent += 1
            elif code == 403:
                subs.remove(sub_id)  # людина заблокувала бота
                break
    if sent:
        print(f"Надіслано підписникам: {sent}")
    return sent


def card_days(options: dict, today: date) -> dict[str, dict[str, str]]:
    """Розпізнані графіки за днями (сьогодні й завтра): {"2026-12-15": {"1.1": "0011…"}}."""
    days = {}
    for key in (TOMORROW, TODAY):  # «сьогодні» важливіше за вчорашній «завтра»
        item = options.get(key) or {}
        published = kyiv_day(item.get("date", ""))
        if not item.get("grid") or not published:
            continue
        day = published + timedelta(days=1 if key == TOMORROW else 0)
        if today <= day <= today + timedelta(days=1):
            days[day.isoformat()] = item["grid"]
    return days


def upload_cards(worker: WorkerSubscribers, state: dict, options: dict) -> int:
    """Намалювати картинки всіх черг і передати в Cloudflare — лише ті, що змінилися."""
    today = now_kyiv().date()
    done = state.setdefault("cards", {})
    for name in [name for name in done if name[:10] < today.isoformat()]:
        del done[name]  # минулі дні забуваємо, у Cloudflare вони зникнуть самі
    uploaded = 0
    try:
        for day_iso, grid in card_days(options, today).items():
            day = date.fromisoformat(day_iso)
            title = f"{WEEKDAYS[day.weekday()]}, {day:%d.%m.%Y}"
            for queue, row in sorted(grid.items()):
                mark = hashlib.sha256(f"{title}|{row}".encode()).hexdigest()[:12]
                name = f"{day_iso}:{queue}"
                if len(row) != 48 or done.get(name) == mark:
                    continue
                worker.upload_card(day_iso, queue, row, draw_card(queue, row, title))
                done[name] = mark
                uploaded += 1
    except Exception as exc:
        # Не страшно: решту картинок передамо наступного запуску
        print(f"::warning::Картинки черг не передано в Cloudflare: {exc}")
    finally:
        if not done:
            state.pop("cards", None)
    if uploaded:
        print(f"Картинок черг передано в Cloudflare: {uploaded}")
    return uploaded


def main() -> int:
    token = os.getenv("TELEGRAM_BOT_TOKEN", "").strip()
    chat_id = os.getenv("TELEGRAM_CHAT_ID", "").strip()

    try:
        local_subs = Subscribers()
    except RuntimeError as exc:
        print(f"::error::{exc}")
        return 1
    # Якщо налаштовано Cloudflare — підписники й команди там, інакше все тут
    worker = WorkerSubscribers()
    subs = worker if worker.enabled else local_subs
    failed = False
    if not subs.enabled:
        print("::warning::Секрет SUBSCRIBERS_KEY не задано — вибір черги вимкнено, працює лише TELEGRAM_CHAT_ID.")

    dry_run = not token or not (chat_id or subs.enabled)
    bot_username = None
    if dry_run:
        print("DRY RUN: TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID не задані — "
              "повідомлення не надсилаються, але state.json оновлюється.")
    else:
        ok, me, code = call(token, "getMe", timeout=20)
        bot_username = (me or {}).get("username") if isinstance(me, dict) else None
        if not ok:
            print(f"::error::Telegram недоступний або некоректний TELEGRAM_BOT_TOKEN ({code})")
            return 1

    state = load_state()
    options = state["options"]
    first_run = not options
    owner_done = state.setdefault("owner_done", {})
    unread = state.setdefault("unread", {})  # графіки, картинку яких поки не розібрали
    fetched_any = False
    sent_any = False
    owner_cache: dict[str, bool] = {}

    def owner_subscribed() -> bool:
        """Власник обрав адреси — шлемо йому те саме, що й усім, без повного списку черг."""
        if "value" not in owner_cache:
            value = False
            if chat_id and subs.enabled:
                try:
                    if worker.enabled:
                        worker.load()
                    value = bool(subs.places(chat_id))
                except WorkerError as exc:
                    print(f"::warning::{exc}")
            owner_cache["value"] = value
        return owner_cache["value"]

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
            unread.pop(key, None)
            continue

        previous = options.get(key)
        if unchanged(previous, current):
            if not previous.get("grid"):
                # Стан без розпізнаних годин (старша версія або збій завантаження) —
                # доповнюємо, інакше /now показував би «немає даних»
                previous["grid"] = try_grid(previous["value"], f"зображення {key}")
            unread.pop(key, None)
            continue  # нічого не змінилося — навіть картинку не завантажуємо

        current["grid"] = try_grid(current["value"], f"зображення {key}")

        if first_run:
            # Найперший запуск — лише запам'ятовуємо стан без спаму
            options[key] = current
            continue

        stamp = f"{current['value']}|{current['date']}"
        fails = 0
        if current["grid"]:
            unread.pop(key, None)
        else:
            # Новий графік не приймаємо, доки не розберемо: Cloudflare бачить, що він
            # відрізняється від збереженого, і запускає нас знову кожні 3 хвилини
            known = unread.get(key, {})
            fails = known.get("count", 0) + 1 if known.get("stamp") == stamp else 1
            unread[key] = {"stamp": stamp, "count": fails}
            if fails >= GIVE_UP_AFTER:
                options[key] = current
                unread.pop(key)
                continue
            print(f"{label}: картинка ще не готова, спроба {fails}")
            continue

        baseline, rollover = pick_baseline(key, current, options)
        text, with_image, old_grid = build_message(label, current, baseline, rollover)

        if text is None:
            print(f"{label}: файл оновлено, але клітинки не змінилися")
            options[key] = current
            continue

        print(f"Виявлено зміну: {label}\n{text}")
        if dry_run:
            delivered = True
        else:
            # Спершу власник: якщо Telegram недоступний, нікому не надсилаємо й
            # повторимо наступного разу (без дублів для підписників)
            delivered = (not chat_id or owner_done.get(key) == stamp or owner_subscribed()
                         or send_owner(token, chat_id, label, current, text, with_image))
            if delivered and subs.enabled:
                owner_done[key] = stamp  # при повторі власнику вдруге не шлемо
                try:
                    if worker.enabled:
                        worker.load()
                    send_subscribers(token, subs, key, current, old_grid)
                except WorkerError as exc:
                    print(f"::error::{exc}")
                    delivered, failed = False, True
            sent_any = sent_any or delivered

        if delivered:
            if not fails:
                options[key] = current
            owner_done.pop(key, None)
        else:
            # Стан не оновлюємо — наступний запуск спробує надіслати ще раз
            if fails:
                unread[key]["count"] -= 1
            print(f"::warning::{label}: не надіслано, повторимо наступного разу")

    # Якщо новий графік так і не розібрали, старий за чинний не видаємо
    hidden = {key for key, item in unread.items() if item["count"] >= WARN_AFTER}
    visible = {key: {**item, "grid": None} if key in hidden else item for key, item in options.items()}

    # Щоденний графік о 06:00 і 21:00 — після змін, щоб був найсвіжішим
    now = now_kyiv()
    digest = None if dry_run or first_run else due_digest(state, now)
    if digest and digest[1] in hidden:
        # Новий графік ще не розібрали — щоденну розсилку відкладаємо до наступного запуску
        print(f"Щоденний графік відкладено: картинку ще не розібрано")
        digest = None
    if digest:
        name, key = digest
        try:
            if worker.enabled:
                worker.load()
            if send_digest(token, subs, chat_id, options, key, now):
                state.setdefault("digest", {})[name] = now.date().isoformat()
                sent_any = True
        except WorkerError as exc:
            print(f"::error::{exc}")
            failed = True

    # Команди й кнопки — після розсилки, щоб /now показував свіжий графік
    if not dry_run and worker.enabled:
        try:
            worker.sync(visible, state.get("digest", {}))
            upload_cards(worker, state, visible)
            moved = worker.import_from(local_subs)
            if moved:
                print(f"Перенесено підписників у Cloudflare: {moved}")
            worker.ensure_webhook(token, state)
        except WorkerError as exc:
            print(f"::error::{exc}")
            failed = True
    elif not dry_run and subs.enabled:
        handled = process_updates(
            token, state, subs, lambda q: queue_schedule_text(visible, q), INFO_TEXT,
            bot_username=bot_username,
        )
        if handled:
            print(f"Оброблено повідомлень від користувачів: {handled}")

    if not owner_done:
        del state["owner_done"]
    if not unread:
        del state["unread"]
    save_state(state)
    try:
        if subs.save():
            print("Список підписників оновлено")
    except WorkerError as exc:
        print(f"::warning::{exc}")

    if not fetched_any:
        print("::error::Не вдалося отримати жодних даних з API сайту")
        return 1
    if not sent_any:
        print("Нових повідомлень немає.")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
