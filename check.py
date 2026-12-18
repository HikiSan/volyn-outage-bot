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

Рівне (rivne.py) — окремо: там таблиця з датами, тож кожен день порівнюємо сам із собою.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Callable

import requests

import rivne
from card import SIGN, draw_card, draw_overview
from gpv_parser import changed_groups, format_diff, format_schedule, off_ranges, parse_image
from tg import call
from worker_client import Cloudflare, WorkerError

# Щоб емодзі в повідомленнях не ламали консоль на Windows (cp1251)
try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except (AttributeError, OSError):
    pass

API_BASE = "https://api-voe-poweron.inneti.net"

TODAY, TOMORROW = "pw_gpv_image_today", "pw_gpv_image_tomorrow"
# Порядок важливий: «сьогодні» обробляється першим, поки в стані ще є «завтра»
TRACKED = {
    TODAY: "Графік на сьогодні",
    TOMORROW: "Графік на завтра",
}

IF_PREFIX = "i"  # Івано-Франківська обл.: дані збирає Cloudflare, тут — розсилка змін, щоденний графік і картинки
IF_QUEUES = [f"{IF_PREFIX}{n}.{h}" for n in range(1, 7) for h in (1, 2)]
TE_PREFIX = "t"  # Тернопільська обл. (бета): так само
TE_QUEUES = [f"{TE_PREFIX}{n}.{h}" for n in range(1, 7) for h in (1, 2)]
BETA = {IF_PREFIX: IF_QUEUES, TE_PREFIX: TE_QUEUES}  # префікс → черги; дані — у Cloudflare
REGIONS = {"": "Волинська обл.", rivne.PREFIX: "Рівненська обл.", IF_PREFIX: "Івано-Франківська обл.",
           TE_PREFIX: "Тернопільська обл."}  # префікс черги → область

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
# (Cloudflare запускає перевірку щохвилини, зазвичай вдається за 5–10 хв).
WARN_AFTER = 3  # після стількох невдалих запусків старий графік у «Мій графік» не показуємо
GIVE_UP_AFTER = 40  # і після стількох припиняємо спроби (близько 2 годин)
# Захист від спаму для всіх областей: що й коли вже розсилали по кожному дню
FLICKER_WINDOW = 30 * 60  # сек
FLICKER_LIMIT = 4  # стільки розсилок змін на один день за 30 хв — далі сайт «блимає», ставимо паузу
NO_CHANGES = "Клітинки графіка не змінилися"
WEEKDAYS = ("Понеділок", "Вівторок", "Середа", "Четвер", "Пʼятниця", "Субота", "Неділя")
WORKERS = 20  # скільки людям надсилаємо одночасно (загальну швидкість стримує tg.RATE)
# Пасхалка: адреса з назвою «Мусікус» замість картинки графіка отримує котика
CAT_FILE = Path(__file__).parent / "assets" / "musikus.jpg"
CAT_NAMES = {"мусікус", "мусикус"}
CAT_TEXT = "🍽 Саме час його кормити!"
# Меню, «Інфо» й відповіді на кнопки — у cloudflare/worker.js; тут лише розсилка.

try:
    from zoneinfo import ZoneInfo

    KYIV_TZ = ZoneInfo("Europe/Kyiv")
except Exception:
    KYIV_TZ = timezone.utc


def region_of(queue: str) -> str:
    return next((prefix for prefix in (rivne.PREFIX, IF_PREFIX, TE_PREFIX) if queue.startswith(prefix)), "")


def bare(queue: str) -> str:
    """Номер черги без області: "r1.1" → "1.1"."""
    return queue.removeprefix(region_of(queue))


def is_whole(queue: str) -> bool:
    """«Уся область» ("*", "r*", "i*"): загальний графік і всі зміни області — для груп міст."""
    return queue.endswith("*")


def title_of(queue: str) -> str:
    return f"усі черги ({REGIONS[region_of(queue)]})" if is_whole(queue) else f"{bare(queue)} ({REGIONS[region_of(queue)]})"


def what_of(queue: str, capital: bool = False) -> str:
    """«черга 1.1 (Волинська обл.)» або «Волинська обл., усі черги»."""
    if is_whole(queue):
        return f"{REGIONS[region_of(queue)]}, усі черги"
    return f"{'Черга' if capital else 'черга'} {title_of(queue)}"


def region_queues(prefix: str) -> list[str]:
    return [f"{prefix}{n}.{h}" for n in range(1, 7) for h in (1, 2)]


def hours_text(row: str) -> str:
    hours = off_ranges(row or "")
    return ", ".join(hours) if hours else "без відключень"


def region_message(label: str, current: dict, old_grid: dict | None, prefix: str) -> str | None:
    """Повідомлення для «усієї області»: що змінилося в будь-якій черзі; None — змін немає."""
    grid = current["grid"]
    queues = [q for q in region_queues(prefix) if q in grid]
    if not queues:
        return None
    region = REGIONS[prefix]
    if old_grid is None:
        lines = "\n".join(f"• {bare(q)}: {hours_text(grid[q])}" for q in queues)
        return f"🆕 {label} — {region}, усі черги:\n{lines}"
    changed = [q for q in queues if old_grid.get(q) != grid[q]]
    if not changed:
        return None
    lines = "\n".join(f"• {bare(q)}: {hours_text(old_grid[q])} → {hours_text(grid[q])}" if old_grid.get(q) is not None
                      else f"• {bare(q)}: {hours_text(grid[q])} (опубліковано)" for q in changed)
    return f"🔔 {label} — {region}: зміни в графіку!\n\nБуло → стало:\n{lines}"


def make_overview(key: str, current: dict, prefix: str, day: date | None = None) -> dict:
    """Загальна картинка всіх 12 черг області; порожній словник — надсилаємо лише текст."""
    grid = current.get("grid") or {}
    rows = [grid.get(q, "") for q in region_queues(prefix)]
    if not SEND_IMAGE or any(len(row) != 48 for row in rows):
        return {}
    if day is None:
        day = now_kyiv().date() + timedelta(days=1 if key == TOMORROW else 0)
    try:
        return {"png": draw_overview(rows, f"{REGIONS[prefix]} — усі черги", f"{TRACKED[key]}, {day:%d.%m.%Y}")}
    except Exception as exc:
        print(f"::warning::Загальну картинку не намальовано, надсилаємо текст: {exc}")
        return {}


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


# Ім'я файлу картинки на сайті починається з PHP uniqid: перші 8 hex-цифр — справжній час
# завантаження (Unix-секунди). Поле "date" для цього не годиться: хвилини в ньому — сміття
# (10:10, 11:11, 18:06, 21:09…), а час підписано як UTC, хоча він київський.
UNIQID = re.compile(r"/([0-9a-f]{8})[0-9a-f]{5}_")


def uploaded_at(item: dict | None) -> datetime | None:
    """Коли графік справді з'явився на сайті (київський час)."""
    item = item or {}
    found = UNIQID.search(item.get("value") or "")
    if found:
        return datetime.fromtimestamp(int(found.group(1), 16), timezone.utc).astimezone(KYIV_TZ)
    return published_at(item.get("date", ""))


def item_day(item: dict | None) -> date | None:
    moment = uploaded_at(item)
    return moment.date() if moment else None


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


def times_line(item: dict | None) -> str:
    """Останній рядок сповіщення: коли графік з'явився на сайті й коли бот його надіслав."""
    sent = now_kyiv()

    def short(moment: datetime) -> str:
        return f"о {moment:%H:%M}" if moment.date() == sent.date() else f"{moment:%d.%m} о {moment:%H:%M}"

    published = uploaded_at(item)
    return f"🕓 Графік оновлено {short(published) if published else '(невідомо коли)'}, надіслано {short(sent)}"


def unchanged(previous: dict | None, current: dict) -> bool:
    return bool(previous) and (
        previous.get("value") == current["value"]
        and previous.get("date") == current["date"]
    )


def target_day(item: dict | None, key: str) -> date | None:
    """
    На який день графік. Зберігається в самому записі ("day"), бо опівночі сайт переносить
    учорашню картинку «на завтра» в «на сьогодні» — за часом завантаження її день не визначити.
    Записи без "day" (стара версія): «на завтра» — день після завантаження, «на сьогодні» — день завантаження.
    """
    if not item:
        return None
    if item.get("day"):
        try:
            return date.fromisoformat(item["day"])
        except ValueError:
            pass
    uploaded = item_day(item)
    if uploaded is None:
        return None
    return uploaded + timedelta(days=1) if key == TOMORROW else uploaded


def assign_day(key: str, current: dict, options: dict, seen: dict | None = None) -> None:
    """Визначає current["day"] один раз — коли картинка вперше з'являється на сайті."""
    remembered = (seen or {}).get(current.get("value") or "")
    if remembered and remembered.get("day"):
        # Картинку вже бачили (навіть якщо сайт її ненадовго прибирав) — день той самий
        current["day"] = remembered["day"]
        return
    for known_key in (key, TOMORROW, TODAY):
        known = options.get(known_key)
        if known and known.get("value") == current.get("value") and target_day(known, known_key):
            current["day"] = target_day(known, known_key).isoformat()  # та сама картинка — той самий день
            return
    day = target_day(current, key)
    today = now_kyiv().date()
    if key == TODAY and day and today - timedelta(days=1) <= day < today:
        # Нова для нас картинка «на сьогодні», завантажена вчора ввечері, — це графік на сьогодні.
        # 18.12 о 00:10 сайт показав картинку з 22:07 одразу «на сьогодні», а «на завтра» перед тим
        # зникло — за днем завантаження бот вирішив, що це графік за 17.12
        day = today
    if day:
        current["day"] = day.isoformat()


def remember(seen: dict, value: str, day: str | None, sent: bool = False) -> None:
    """Пам'ять про картинки: на який день і чи вже надсилали (сайт опівночі «блимає»)."""
    if not value:
        return
    entry = seen.pop(value, {})
    entry["day"] = day or entry.get("day")
    if sent:
        entry["sent"] = entry["day"]
    seen[value] = entry
    while len(seen) > 12:
        seen.pop(next(iter(seen)))


def grid_mark(grid: dict) -> str:
    return hashlib.sha1(json.dumps(grid, sort_keys=True).encode()).hexdigest()[:12]


def announce_gate(state: dict, region: str, day: str, grid: dict) -> tuple[str | None, dict | None]:
    """
    Чи можна розсилати графік області на день. Повертає (причина НЕ надсилати, останній надісланий графік).
    «same» — люди вже отримали саме такий графік (сайт прибрав його і повернув, або картинка «блимнула»);
    «flicker» — за 30 хв уже FLICKER_LIMIT розсилок на цей день, сайт «стрибає» між версіями.
    """
    entry = state.setdefault("announced", {}).get(f"{region}:{day}") or {}
    if entry.get("mark") == grid_mark(grid):
        return "same", entry.get("grid")
    now = now_kyiv().timestamp()
    if len([t for t in entry.get("times", []) if now - t < FLICKER_WINDOW]) >= FLICKER_LIMIT:
        return "flicker", entry.get("grid")
    return None, entry.get("grid")


def note_announced(state: dict, region: str, day: str, grid: dict) -> None:
    book = state.setdefault("announced", {})
    now = now_kyiv().timestamp()
    entry = book.get(f"{region}:{day}") or {}
    book[f"{region}:{day}"] = {"mark": grid_mark(grid), "grid": grid,
                               "times": [t for t in entry.get("times", []) if now - t < FLICKER_WINDOW] + [now]}
    oldest = (now_kyiv().date() - timedelta(days=1)).isoformat()
    for key in [key for key in book if key.split(":", 1)[1] < oldest]:
        del book[key]


def seed_announced(state: dict, region: str, days: dict) -> None:
    """Перший запуск із захистом: те, що вже збережено, люди вже отримали (без лічильника пауз)."""
    book = state.setdefault("announced", {})
    for day, grid in days.items():
        if grid and day and f"{region}:{day}" not in book:
            book[f"{region}:{day}"] = {"mark": grid_mark(grid), "grid": grid, "times": []}


def flicker_note(state: dict, region: str, day: str, name: str) -> None:
    """Сказати власнику (раз на паузу), що розсилку по області призупинено."""
    entry = state.setdefault("announced", {}).setdefault(f"{region}:{day}", {})
    now = now_kyiv().timestamp()
    print(f"::warning::{name}, {day}: сайт «блимає» — розсилку змін призупинено на 30 хв")
    token, chat_id = os.getenv("TELEGRAM_BOT_TOKEN", "").strip(), os.getenv("TELEGRAM_CHAT_ID", "").strip()
    if token and chat_id and now - entry.get("noted", 0) > FLICKER_WINDOW:
        entry["noted"] = now
        call(token, "sendMessage", {"chat_id": chat_id, "disable_notification": True, "text":
             f"⚠️ {name}: графік на {day[8:]}.{day[5:7]} за 30 хв змінювався {FLICKER_LIMIT}+ рази — "
             "схоже, сайт обленерго «блимає». Розсилку змін по ньому призупинено на 30 хв, "
             "потім люди отримають лише актуальну версію."})


def is_new_day(previous: dict | None, current: dict, key: str = TODAY) -> bool:
    """Чи цей графік уже на інший день, ніж попередній (тоді «Було / Стало» не буває)."""
    if not previous:
        return True
    old, new = target_day(previous, key), target_day(current, key)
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
            target_day(current, TODAY) == target_day(tomorrow, TOMORROW) != target_day(previous, TODAY)
            or (current.get("grid") and current.get("grid") == tomorrow.get("grid"))
        ):
            # Настав новий день: учорашній «завтрашній» графік став «сьогоднішнім»
            return tomorrow, True
        if is_new_day(previous, current, TODAY):
            return None, False
        return previous, False
    # «На завтра»: якщо це вже графік на інший день — порівнювати нема з чим
    if is_new_day(previous, current, TOMORROW):
        return None, False
    return previous, False


def build_message(
    label: str, current: dict, baseline: dict | None, rollover: bool
) -> tuple[str | None, dict | None]:
    """
    Повне повідомлення (для власника) і з чим порівнювали.
    (None, ...) — надсилати нічого не треба (у клітинках нічого не змінилося).
    """
    new_grid = current["grid"]
    head = times_line(current)

    old_grid = None
    if baseline:
        old_grid = baseline.get("grid")
        if not old_grid and baseline.get("value"):
            # Стан зі старої версії скрипта без grid — розбираємо стару картинку
            old_grid = try_grid(baseline["value"], "попереднє зображення")

    if old_grid:
        diff = format_diff(old_grid, new_grid)
        if diff.startswith(NO_CHANGES):
            return None, old_grid
        title = (
            f"🔔 {label} — зміни порівняно з учорашнім графіком на завтра!"
            if rollover
            else f"🔔 {label} — зміни в графіку!"
        )
        summary = format_schedule(new_grid, changed_groups(old_grid, new_grid))
        return (
            f"{title}\n\n{diff}\n\n"
            f"📋 Тепер без світла:\n{summary}\n\n{head}",
            old_grid,
        )

    if baseline and baseline.get("value") == current["value"]:
        return None, None  # той самий файл, порівняти клітинки не вдалося

    return (
        f"🆕 {label}: години без світла\n\n"
        f"{format_schedule(new_grid)}\n\n{head}",
        None,
    )


def queue_message(label: str, current: dict, old_grid: dict | None, queue: str) -> str | None:
    """Повідомлення для підписника лише про його чергу; None — його черги не стосується."""
    new_grid = current["grid"]
    hours = off_ranges(new_grid.get(queue, ""))
    now_line = ("без світла: " + ", ".join(hours)) if hours else "відключень немає ✅"
    if old_grid is None or old_grid.get(queue) is None:
        # Немає з чим порівнювати (графік щойно опубліковано, або ця черга з'явилася пізніше за інші)
        return f"🆕 {label}, черга {title_of(queue)}:\n{now_line}"
    if old_grid.get(queue) == new_grid.get(queue):
        return None
    before = off_ranges(old_grid.get(queue, ""))
    old_line = ("Було без світла: " + ", ".join(before)) if before else "Було: без відключень"
    return (f"🔔 {label}: зміни для черги {title_of(queue)}!\n\n{old_line}\n"
            f"Стало: {', '.join(hours) if hours else 'відключень немає ✅'}")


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
    def for_day(option_key: str, day: date) -> dict | None:
        item = options.get(option_key)
        fresh = item and item.get("grid") and target_day(item, option_key) == day
        return item if fresh else None

    if key == TOMORROW:
        return for_day(TOMORROW, today + timedelta(days=1))
    # Сайт міг ще не оновити «сьогодні» — тоді це вчорашній «завтрашній» графік
    return for_day(TODAY, today) or for_day(TOMORROW, today)


def group_places(places: list[tuple[str, str]]) -> dict[str, list[str]]:
    """Адреси з однаковою чергою разом: {"1.1": ["🏠 Дім", "👪 Батьки"]}."""
    groups: dict[str, list[str]] = {}
    for queue, name in places:
        groups.setdefault(queue, []).append(name)
    return groups


def names_of(names: list[str]) -> str:
    return ", ".join(name for name in names if name)


def is_cat(name: str) -> bool:
    return re.sub(r"[^a-zа-яіїєґ]", "", name.lower()) in CAT_NAMES


_cat: dict = {}


def all_cats(names: list[str]) -> bool:
    return bool(names) and all(is_cat(name) for name in names)


def card_for(names: list[str], card: dict) -> dict:
    """Картинка для адрес однієї черги; якщо всі вони «Мусікус» — котик."""
    if not (all_cats(names) and SEND_IMAGE and CAT_FILE.exists()):
        return card
    if not _cat:
        _cat["png"] = CAT_FILE.read_bytes()  # один словник на всіх: котика вантажимо раз
    return _cat


def with_names(names: list[str], text: str) -> str:
    """Назва адреси першим рядком: «🏠 Дім» над повідомленням про чергу."""
    header = names_of(names)
    return f"{header}\n{text}" if header else text


# ---------- розсилка ----------
# Кожній людині надсилаємо в окремому потоці (до WORKERS одночасно), загальну
# швидкість стримує tg.call. Картинку черги вантажимо в Telegram один раз, далі
# всі беруть її за file_id; щоб двоє не вантажили ту саму, завантаження йдуть по черзі.
_upload_lock = threading.Lock()


def remember_ids(cards: list[dict], messages: list) -> None:
    for card, message in zip(cards, messages):
        sizes = (message or {}).get("photo") if isinstance(message, dict) else None
        if sizes:
            card["id"] = sizes[-1]["file_id"]


def as_file(card: dict, name: str) -> tuple[str, bytes, str]:
    """Картка черги — PNG, фото котика — JPEG."""
    png = card["png"].startswith(b"\x89PNG")
    return (f"{name}.{'png' if png else 'jpg'}", card["png"], "image/png" if png else "image/jpeg")


def send_photo(token: str, chat_id: str, card: dict, caption: str) -> tuple[bool, int | None]:
    if not card.get("id"):
        with _upload_lock:
            if not card.get("id"):  # поки чекали, інший потік міг уже завантажити
                ok, result, code = call(token, "sendPhoto", {"chat_id": chat_id, "caption": caption},
                                        files={"photo": as_file(card, "grafik")})
                remember_ids([card], [result])
                return ok, code
    ok, _, code = call(token, "sendPhoto", {"chat_id": chat_id, "photo": card["id"], "caption": caption})
    return ok, code


def send_album(token: str, chat_id: str, items: list[tuple[dict, str]]) -> None:
    """Кілька картинок одним альбомом; items — (картинка черги, підпис)."""
    usable = [(card, caption) for card, caption in items if card][:10]
    if len(usable) < 2:
        for card, caption in usable:
            send_photo(token, chat_id, card, caption)
        return

    def media() -> tuple[list, dict]:
        result, files = [], {}
        for i, (card, caption) in enumerate(usable):
            if card.get("id"):
                result.append({"type": "photo", "media": card["id"], "caption": caption})
            else:
                files[f"c{i}"] = as_file(card, f"c{i}")
                result.append({"type": "photo", "media": f"attach://c{i}", "caption": caption})
        return result, files

    if all(card.get("id") for card, _ in usable):
        call(token, "sendMediaGroup", {"chat_id": chat_id, "media": media()[0]})
        return
    with _upload_lock:
        items_, files = media()
        ok, result, _ = call(token, "sendMediaGroup", {"chat_id": chat_id, "media": items_}, files=files or None)
        remember_ids([card for card, _ in usable], result if ok and isinstance(result, list) else [])


def send_queue(token: str, chat_id: str, text: str, card: dict) -> tuple[bool, int | None]:
    """Картинка з підписом; якщо з нею не вийшло — той самий текст без неї."""
    if card and len(text.encode("utf-16-le")) // 2 <= 1024:  # ліміт підпису Telegram
        ok, code = send_photo(token, chat_id, card, text)
        if ok or code == 403:
            return ok, code
    ok, _, code = call(token, "sendMessage", {
        "chat_id": chat_id, "text": text, "disable_web_page_preview": "true",
    })
    return ok, code


def broadcast(cf: Cloudflare, people: dict, deliver: Callable[[str, list], tuple[int, bool]]) -> int:
    """deliver(chat_id, адреси) → (скільки надіслано, чи заблокував бота). Повертає загальну кількість."""
    def safe(item):
        try:
            return deliver(*item)
        except Exception as exc:  # одна людина не має зупинити розсилку решті
            print(f"::warning::Не вдалося надіслати: {type(exc).__name__}: {exc}")
            return 0, False

    sent = 0
    with ThreadPoolExecutor(WORKERS) as pool:
        for chat_id, (count, blocked) in zip(people, pool.map(safe, people.items())):
            sent += count
            if blocked:
                cf.remove(chat_id)  # людина заблокувала бота
    return sent


def send_owner(token: str, chat_id: str, label: str, current: dict, text: str) -> bool:
    """Повне повідомлення власнику. True, якщо текст доставлено."""
    ok, _, _ = call(token, "sendMessage", {
        "chat_id": chat_id,
        "text": text,
        "disable_web_page_preview": "true",
    })
    if not ok:
        return False
    print(f"Надіслано власнику: {label}")
    if SEND_IMAGE and current.get("value"):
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
        return {"png": draw_card(bare(queue), row,
                                 f"{TRACKED[key]}, {day:%d.%m.%Y} · {REGIONS[region_of(queue)]}")}
    except Exception as exc:
        print(f"::warning::Картинку черги не намальовано, надсилаємо текст: {exc}")
        return {}


def send_subscribers(token: str, cf: Cloudflare, key: str, current: dict, old_grid: dict | None) -> int:
    """Розіслати кожному лише його адреси, яких стосується зміна. Повертає кількість надісланих."""
    people = cf.people()
    queues = {queue for places in people.values() for queue, _ in places if queue in current["grid"]}
    texts = {queue: text for queue in sorted(queues)
             if (text := queue_message(TRACKED[key], current, old_grid, queue))}
    cards = {queue: make_card(key, current, queue) for queue in texts}
    # «Уся область»: область цієї розсилки — за чергами в графіку
    prefix = region_of(next(iter(current["grid"]), ""))
    whole = prefix + "*"
    if any(queue == whole for places in people.values() for queue, _ in places):
        if text := region_message(TRACKED[key], current, old_grid, prefix):
            texts[whole] = text
            cards[whole] = make_overview(key, current, prefix)
    times = times_line(current)

    def deliver(chat_id: str, places: list) -> tuple[int, bool]:
        count = 0
        for queue, names in group_places(places).items():
            if queue not in texts:
                continue  # цієї черги зміна не стосується
            text = with_names(names, CAT_TEXT) if all_cats(names) else f"{with_names(names, texts[queue])}\n\n{times}"
            ok, code = send_queue(token, chat_id, text,
                                  card_for(names, cards[queue]))
            if code == 403:
                return count, True
            count += ok
        return count, False

    sent = broadcast(cf, people, deliver)
    if sent:
        print(f"Надіслано підписникам: {sent}")
    return sent


def send_digest(token: str, cf: Cloudflare, owner_id: str, options: dict, key: str, now: datetime,
                rivne_state: dict | None = None, if_state: dict | None = None) -> bool:
    """Щоденний графік: власнику без адрес — всі черги, підписникам — лише їхні адреси."""
    morning = key == TODAY
    day = now.date() if morning else now.date() + timedelta(days=1)
    title = f"{'☀️' if morning else '🌙'} {TRACKED[key]}, {day:%d.%m}"
    current = digest_source(options, key, now.date())
    missing = f"{title}: ще не опубліковано. Напишу, щойно зʼявиться."
    times = times_line(current) if current else ""

    if owner_id and not cf.places(owner_id):
        text = f"{title}: години без світла\n\n{format_schedule(current['grid'])}\n\n{times}" if current else missing
        if not send_owner(token, owner_id, title, current or {}, text):
            return False

    people = cf.people()
    rivne_state = rivne_state or {}
    rivne_grid = rivne_state.get("days", {}).get(day.isoformat())
    if_state = if_state or {}
    if_grid = if_state.get("days", {}).get(day.isoformat())
    sources = {region: None for region in REGIONS}  # бета-областей тут немає: їх розсилає Cloudflare
    sources.update({"": current, rivne.PREFIX: rivne_grid and {"grid": rivne_grid, "date": rivne_state.get("updated", "")},
                    IF_PREFIX: if_grid and {"grid": if_grid, "date": if_state.get("updated", "")}})
    queues = sorted({queue for places in people.values() for queue, _ in places})
    cards = {queue: (make_overview(key, sources[region_of(queue)] or {}, region_of(queue), day) if is_whole(queue)
                     else make_card(key, sources[region_of(queue)] or {}, queue, day)) for queue in queues}

    def times_for(groups: dict) -> str:
        """Час оновлення графіка кожної області, де є адреси людини."""
        known = [region for region in REGIONS if sources[region] and any(region_of(q) == region for q in groups)]
        lines = [times_line(sources[region]) for region in known]
        if len(lines) > 1:
            lines = [f"{REGIONS[region]}: {line}" for region, line in zip(known, lines)]
        return "\n".join(lines)

    def queue_line(queue: str) -> str:
        source = sources[region_of(queue)]
        if not source:
            return "графіка ще немає (очікується)"
        if is_whole(queue):
            return "\n".join(f"• {bare(q)}: {hours_text(source['grid'].get(q, ''))}" for q in region_queues(region_of(queue)))
        hours = off_ranges(source["grid"].get(queue, ""))
        return "без світла: " + ", ".join(hours) if hours else "відключень немає ✅"

    def deliver(chat_id: str, places: list) -> tuple[int, bool]:
        groups = group_places(places)
        times = times_for(groups)
        if not times:
            ok, code = send_queue(token, chat_id, missing, {})
        elif len(groups) == 1:
            (queue, names), = groups.items()
            text = (with_names(names, CAT_TEXT) if all_cats(names)
                    else with_names(names, f"{title}, {what_of(queue)}:\n{queue_line(queue)}") + f"\n\n{times}")
            ok, code = send_queue(token, chat_id, text, card_for(names, cards[queue]))
        else:
            # Кілька адрес — альбом картинок і під ним текст про кожну
            send_album(token, chat_id, [(card_for(names, cards[queue]), names_of(names) or what_of(queue, True))
                                        for queue, names in groups.items()])
            sections = [f"{names_of(names) + ' — ' + what_of(queue) if names_of(names) else what_of(queue, True)}:\n{CAT_TEXT if all_cats(names) else queue_line(queue)}"
                        for queue, names in groups.items()]
            ok, code = send_queue(token, chat_id, f"{title}\n\n" + "\n\n".join(sections) + f"\n\n{times}", {})
        return int(ok), code == 403

    print(f"Щоденний графік надіслано підписникам: {broadcast(cf, people, deliver)}")
    return True


def card_days(options: dict, today: date) -> dict[str, dict[str, str]]:
    """Розпізнані графіки за днями (сьогодні й завтра): {"2026-12-15": {"1.1": "0011…"}}."""
    days = {}
    for key in (TOMORROW, TODAY):  # «сьогодні» важливіше за вчорашній «завтра»
        item = options.get(key) or {}
        day = target_day(item, key)
        if not item.get("grid") or not day:
            continue
        if today <= day <= today + timedelta(days=1):
            days[day.isoformat()] = item["grid"]
    return days


def overview_row(grid: dict, queues: list[str] = rivne.QUEUES) -> str:
    return "".join(grid[queue] for queue in queues)


def update_rivne(token: str, cf: Cloudflare, state: dict, dry_run: bool) -> tuple[bool, bool]:
    """Перевірити графік Рівного й розіслати зміни. Повертає (чи щось надіслано, чи була помилка)."""
    try:
        page = rivne.fetch_page()
    except Exception as exc:
        print(f"::warning::Сайт Рівнеобленерго не відкрився з GitHub: {type(exc).__name__}: {exc}")
        if not cf.enabled:
            return False, False
        try:
            page = cf.rivne_page()
            rivne.find_table(page)
        except (WorkerError, ValueError) as error:
            print(f"::warning::Через Cloudflare теж не вийшло: {error}")
            return False, False

    first_run = "rivne" not in state
    saved = state.setdefault("rivne", {"mark": "", "updated": "", "days": {}})
    mark = rivne.fingerprint(page)
    try:
        days, updated = rivne.parse(page, KYIV_TZ)
    except ValueError as exc:
        # Запам'ятовуємо відбиток, щоб Cloudflare не запускав нас щохвилини заради тієї самої таблиці
        print(f"::error::Графік Рівного не розібрано: {exc}")
        saved.update(mark=mark, broken=True)
        return False, False
    saved.pop("broken", None)

    today = now_kyiv().date()
    tracked = {today.isoformat(): TODAY, (today + timedelta(days=1)).isoformat(): TOMORROW}
    seed_announced(state, "r", saved["days"])
    sent_any = changed = paused = False
    for day, key in tracked.items():
        grid, old_grid = days.get(day), saved["days"].get(day)
        if not grid:
            saved["days"].pop(day, None)  # графік прибрали — наступна публікація прийде як нова
            continue
        if grid == old_grid:
            continue
        reason, last = announce_gate(state, "r", day, grid)
        if reason == "flicker" and not first_run:
            flicker_note(state, "r", day, "Рівне")
            paused = True
            continue  # не запам'ятовуємо: коли сайт заспокоїться, надішлемо актуальне
        if reason == "same":
            print(f"Рівне, {TRACKED[key]}: такий графік уже надсилали — сайт лише повернув його")
        elif not first_run and not dry_run and cf.enabled:
            print(f"Виявлено зміну: Рівне, {TRACKED[key]}")
            try:
                cf.load()
                sent_any = bool(send_subscribers(token, cf, key, {"grid": grid, "date": updated}, old_grid or last)) or sent_any
            except WorkerError as exc:
                print(f"::error::{exc}")
                return sent_any, True  # відбиток не оновлено — наступний запуск повторить
            note_announced(state, "r", day, grid)
        elif first_run or dry_run:
            note_announced(state, "r", day, grid)
        saved["days"][day] = grid
        changed = True
    for day in [day for day in saved["days"] if day < today.isoformat()]:
        del saved["days"][day]
    if changed:
        saved["updated"] = updated
    if not paused:  # на паузі відбиток не оновлюємо — Cloudflare запустить нас знову
        saved["mark"] = mark
    return sent_any, False


def if_iso(updated: str, today: date) -> str:
    """Час оновлення з Cloudflare ("16.12 13:40") → ISO з київським поясом; рік — найближчий до сьогодні."""
    found = re.match(r"(\d\d)\.(\d\d)\s+(\d\d):(\d\d)", updated or "")
    if not found:
        return ""
    day, month, hour, minute = map(int, found.groups())
    year = today.year + (1 if month == 1 and today.month == 12 else -1 if month == 12 and today.month == 1 else 0)
    try:
        return datetime(year, month, day, hour, minute, tzinfo=KYIV_TZ).isoformat()
    except ValueError:
        return ""


def update_frankivsk(token: str, cf: Cloudflare, state: dict, dry_run: bool) -> tuple[bool, bool]:
    """Графік Франківська (його збирає Cloudflare): розіслати зміни. Повертає (чи щось надіслано, чи була помилка)."""
    if not cf.enabled:
        return False, False
    try:
        data = cf.frankivsk()
    except WorkerError as exc:
        print(f"::warning::Франківськ: {exc}")
        return False, False
    if not data.get("days"):
        return False, False

    first_run = "frankivsk" not in state
    saved = state.setdefault("frankivsk", {"updated": "", "days": {}})
    today = now_kyiv().date()
    updated = if_iso(data.get("updated", ""), today)
    tracked = {today.isoformat(): TODAY, (today + timedelta(days=1)).isoformat(): TOMORROW}
    seed_announced(state, "i", saved["days"])
    sent_any = changed = False
    for day, key in tracked.items():
        raw = data["days"].get(day) or {}
        grid = {queue: row for queue, row in raw.items() if queue in IF_QUEUES and len(row) == 48}
        old_grid = saved["days"].get(day)
        if not grid:
            saved["days"].pop(day, None)  # графік прибрали — наступна публікація прийде як нова
            continue
        if grid == old_grid:
            continue
        reason, last = announce_gate(state, "i", day, grid)
        if reason == "flicker" and not first_run:
            flicker_note(state, "i", day, "Франківськ")
            continue  # не запам'ятовуємо: наступний запуск надішле актуальне
        if reason == "same":
            print(f"Франківськ, {TRACKED[key]}: такий графік уже надсилали — сайт лише повернув його")
        elif not first_run and not dry_run:
            print(f"Виявлено зміну: Франківськ, {TRACKED[key]}")
            try:
                cf.load()
                sent_any = bool(send_subscribers(token, cf, key, {"grid": grid, "date": updated}, old_grid or last)) or sent_any
            except WorkerError as exc:
                print(f"::error::{exc}")
                return sent_any, True  # стан не оновлено — наступний запуск повторить
            note_announced(state, "i", day, grid)
        else:
            note_announced(state, "i", day, grid)
        saved["days"][day] = grid
        changed = True
    for day in [day for day in saved["days"] if day < today.isoformat()]:
        del saved["days"][day]
    if changed:
        saved["updated"] = updated
    return sent_any, False


def upload_cards(cf: Cloudflare, state: dict, options: dict, rivne_state: dict | None = None) -> int:
    """Намалювати картинки всіх черг і передати в Cloudflare — лише ті, що змінилися."""
    today = now_kyiv().date()
    done = state.setdefault("cards", {})
    for name in [name for name in done if name[:10] < today.isoformat()]:
        del done[name]  # минулі дні забуваємо, у Cloudflare вони зникнуть самі
    uploaded = 0
    # Спершу Волинь, потім Рівне: стара версія Worker картинок Рівного не приймає
    jobs = list(card_days(options, today).items())
    for day_iso, grid in (rivne_state or {}).get("days", {}).items():
        jobs.append((day_iso, {**grid, rivne.PREFIX: overview_row(grid)}))  # "r" — усі черги разом
    for prefix, queues in BETA.items():  # бета-області: дані збирає Cloudflare
        try:
            days = (cf.frankivsk() if prefix == IF_PREFIX else cf.ternopil()).get("days", {})
        except WorkerError as exc:
            print(f"::warning::{REGIONS[prefix]}: {exc}")
            continue
        for day_iso, grid in days.items():
            if day_iso < today.isoformat():
                continue
            grid = {q: row for q, row in grid.items() if q in queues and len(row) == 48}
            if len(grid) == len(queues):  # загальна картинка — лише коли відомі всі 12 підчерг
                grid[prefix] = overview_row(grid, queues)
            jobs.append((day_iso, grid))
    try:
        for day_iso, grid in jobs:
            day = date.fromisoformat(day_iso)
            weekday = f"{WEEKDAYS[day.weekday()]}, {day:%d.%m.%Y}"
            for queue, row in sorted(grid.items()):
                region = REGIONS[region_of(queue)]
                title = f"{weekday} · {region}"
                mark = hashlib.sha256(f"{title}|{row}|{SIGN}".encode()).hexdigest()[:12]  # новий підпис — нові картки
                name = f"{day_iso}:{queue}"
                if len(row) not in (48, 576) or done.get(name) == mark:
                    continue
                png = (draw_overview([row[i:i + 48] for i in range(0, 576, 48)], f"{region} — усі черги", weekday)
                       if queue in (rivne.PREFIX, *BETA) else draw_card(bare(queue), row, title))
                cf.upload_card(day_iso, queue, row, png)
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
    cf = Cloudflare()
    failed = False
    if not cf.enabled:
        print("::warning::Не задано WORKER_URL / WORKER_KEY — підписників немає, надсилаємо лише власнику.")

    dry_run = not token or not (chat_id or cf.enabled)
    if dry_run:
        print("DRY RUN: TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID не задані — "
              "повідомлення не надсилаються, але state.json оновлюється.")
    else:
        ok, _, code = call(token, "getMe", timeout=20)
        if not ok:
            print(f"::error::Telegram недоступний або некоректний TELEGRAM_BOT_TOKEN ({code})")
            return 1

    state = load_state()
    options = state["options"]
    first_run = not options
    owner_done = state.setdefault("owner_done", {})
    unread = state.setdefault("unread", {})  # графіки, картинку яких поки не розібрали
    seen = state.setdefault("seen", {})  # картинка → {"day", "sent"}: пам'ять, навіть коли сайт її прибрав
    fetched_any = False
    sent_any = False

    def owner_subscribed() -> bool:
        """Власник обрав адреси — шлемо йому те саме, що й усім, без повного списку черг."""
        try:
            cf.load()
        except WorkerError as exc:
            print(f"::warning::{exc}")
        return bool(chat_id and cf.places(chat_id))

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
        assign_day(key, current, options, seen)
        remember(seen, current["value"], current.get("day"))
        if unchanged(previous, current):
            previous.setdefault("day", current.get("day"))  # стан зі старої версії
            if not previous.get("grid"):
                # Стан без розпізнаних годин (збій завантаження) — доповнюємо,
                # інакше «Мій графік» показував би «немає даних»
                previous["grid"] = try_grid(previous["value"], f"зображення {key}")
            unread.pop(key, None)
            continue  # нічого не змінилося — навіть картинку не завантажуємо

        current["grid"] = try_grid(current["value"], f"зображення {key}")

        day = target_day(current, key)
        today = now_kyiv().date()
        if not first_run and day and (day < today if key == TODAY else day <= today):
            # Опівночі сайт кілька хвилин може «стрибати» між учорашньою і сьогоднішньою картинкою
            # (17.12 о 00:08 «на сьогодні» знову показало графік за 16.12). Такий графік запам'ятовуємо,
            # щоб Cloudflare не запускав нас щохвилини, але людям не надсилаємо
            print(f"{label}: на сайті графік за {day:%d.%m} — застарілий, не надсилаємо")
            options[key] = current
            unread.pop(key, None)
            continue
        if not first_run and day and seen.get(current["value"], {}).get("sent") == day.isoformat():
            # Ту саму картинку на той самий день уже надсилали: сайт її ненадовго прибирав
            # і повернув (18.12 00:10–00:17 тричі прийшло «🆕 Графік на завтра»)
            print(f"{label}: цей графік уже надсилали — сайт лише повернув його, не надсилаємо")
            options[key] = current
            unread.pop(key, None)
            continue

        if first_run:
            # Найперший запуск — лише запам'ятовуємо стан без спаму
            options[key] = current
            continue
        if not any(key.startswith("v:") for key in state.get("announced", {})):
            seed_announced(state, "v", {old.get("day"): old.get("grid") for old in options.values() if old})

        stamp = f"{current['value']}|{current['date']}"
        if current["grid"]:
            unread.pop(key, None)
        else:
            # Новий графік не приймаємо, доки не розберемо: Cloudflare бачить, що він
            # відрізняється від збереженого, і запускає нас знову за хвилину-дві
            known = unread.get(key, {})
            fails = known.get("count", 0) + 1 if known.get("stamp") == stamp else 1
            unread[key] = {"stamp": stamp, "count": fails}
            if fails >= GIVE_UP_AFTER:
                options[key] = current
                unread.pop(key)
            else:
                print(f"{label}: картинка ще не готова, спроба {fails}")
            continue

        baseline, rollover = pick_baseline(key, current, options)
        text, old_grid = build_message(label, current, baseline, rollover)

        if text is None:
            print(f"{label}: файл оновлено, але клітинки не змінилися")
            options[key] = current
            continue

        reason, _ = announce_gate(state, "v", current.get("day") or "", current["grid"])
        if reason == "same":
            print(f"{label}: такий графік на {current.get('day')} уже надсилали — не надсилаємо")
            options[key] = current
            continue
        if reason == "flicker":
            flicker_note(state, "v", current.get("day") or "", "Волинь")
            continue  # стан не оновлюємо: Cloudflare запускатиме нас, доки сайт не заспокоїться

        print(f"Виявлено зміну: {label}\n{text}")
        if dry_run:
            delivered = True
        else:
            # Спершу власник: якщо Telegram недоступний, нікому не надсилаємо й
            # повторимо наступного разу (без дублів для підписників)
            delivered = (not chat_id or owner_done.get(key) == stamp or owner_subscribed()
                         or send_owner(token, chat_id, label, current, text))
            if delivered and cf.enabled:
                owner_done[key] = stamp  # при повторі власнику вдруге не шлемо
                try:
                    cf.load()
                    send_subscribers(token, cf, key, current, old_grid)
                except WorkerError as exc:
                    print(f"::error::{exc}")
                    delivered, failed = False, True
            sent_any = sent_any or delivered

        if delivered:
            options[key] = current
            owner_done.pop(key, None)
            remember(seen, current["value"], current.get("day"), sent=True)
            if current.get("day"):
                note_announced(state, "v", current["day"], current["grid"])
        else:
            # Стан не оновлюємо — наступний запуск спробує надіслати ще раз
            print(f"::warning::{label}: не надіслано, повторимо наступного разу")

    # Франківськ раніше за Рівне: його дані вже в Cloudflare, а сайт Рівного буває повільним
    sent, broken = update_frankivsk(token, cf, state, dry_run)
    sent_any, failed = sent_any or sent, failed or broken
    sent, broken = update_rivne(token, cf, state, dry_run)
    sent_any, failed = sent_any or sent, failed or broken
    rivne_visible = dict(state.get("rivne", {}))
    if rivne_visible.pop("broken", False):
        rivne_visible["days"] = {}  # нову таблицю не розібрали — стару за чинну не видаємо

    # Якщо новий графік так і не розібрали, старий за чинний не видаємо
    hidden = {key for key, item in unread.items() if item["count"] >= WARN_AFTER}
    visible = {key: {**item, "grid": None} if key in hidden else item for key, item in options.items()}

    # Щоденний графік о 06:00 і 21:00 — після змін, щоб був найсвіжішим
    now = now_kyiv()
    digest = None if dry_run or first_run else due_digest(state, now)
    if digest and digest[1] in hidden:
        # Новий графік ще не розібрали — щоденну розсилку відкладаємо до наступного запуску
        print("Щоденний графік відкладено: картинку ще не розібрано")
        digest = None
    if digest:
        name, key = digest
        try:
            cf.load()
            if send_digest(token, cf, chat_id, options, key, now, rivne_visible, state.get("frankivsk")):
                state.setdefault("digest", {})[name] = now.date().isoformat()
                sent_any = True
        except WorkerError as exc:
            print(f"::error::{exc}")
            failed = True

    # Графік і картинки для кнопок бота — після розсилки, щоб були найсвіжішими
    if not dry_run and cf.enabled:
        try:
            cf.sync({**visible, **({"rivne": rivne_visible} if rivne_visible else {})}, state.get("digest", {}))
            upload_cards(cf, state, visible, rivne_visible)
            cf.ensure_webhook(token, state)
        except WorkerError as exc:
            print(f"::error::{exc}")
            failed = True

    if not owner_done:
        del state["owner_done"]
    if not unread:
        del state["unread"]
    save_state(state)
    try:
        if cf.save():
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
