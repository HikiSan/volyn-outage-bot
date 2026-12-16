/**
 * Миттєві відповіді Telegram-бота (Cloudflare Workers).
 *
 *  - Telegram надсилає сюди кожне повідомлення (webhook), відповідь іде одразу.
 *  - Підписники зберігаються у Workers KV: ключ "sub:<chat_id>", у metadata —
 *    до 4 адрес: { p: [["1.1", "🏠 Дім"], ["4.2", "💼 Робота"]] }.
 *    Старий запис { q: "1.1" } читається як одна адреса «🏠 Дім».
 *    Черги Рівного мають префікс "r": "r1.1"; без префікса — Волинь.
 *  - Щохвилини (Cron Trigger) дивимося, чи змінився графік на сайті, і якщо так —
 *    запускаємо GitHub Actions, який розбирає картинку й розсилає зміни.
 *  - О 06:00 і 21:00 за Києвом запускаємо його ж для щоденного графіка.
 *  - За 15 хв до вимкнення й увімкнення світла нагадуємо про це (remind).
 *  - GitHub Actions малює картинки черг і кладе їх сюди (ключ "card:<день>:<черга>"),
 *    тож на вибір черги й «Мій графік» відповідаємо картинкою.
 *
 * Налаштування в Cloudflare (Settings):
 *   KV binding  BOT_KV
 *   Secrets     TELEGRAM_BOT_TOKEN, WORKER_KEY, GITHUB_TOKEN
 *   Cron        * * * * *   (щохвилини)
 */

const GITHUB_REPO = "HikiSan/volyn-outage-bot";
const GITHUB_WORKFLOW = "monitor.yml";
const GITHUB_BRANCH = "main";
const SITE_API = "https://api-voe-poweron.inneti.net";
const SCHEDULE_API = `${SITE_API}/api/options?option_key=`;
const TODAY = "pw_gpv_image_today";
const TOMORROW = "pw_gpv_image_tomorrow";

const RIVNE_PAGE = "https://www.roe.vsei.ua/disconnections";
const RIVNE_EVERY = 3; // хв: сторінка Рівного велика, тож дивимося її рідше, ніж Волинь
const VERSION = "Волинь і Рівне (обл.), нагадування за 15 хв (нічні — о 22:45 і 07:00, вимкнення для кожної адреси), /stats, привітання, зворотний зв'язок, режим розробника, Франківськ (для всіх), вночі без звуку, день графіка з check.py, картинки Франківська, Тернопіль 🧪, швидше (Волинь двічі на хвилину), сховати кнопки, підписка на всю область, оптимізовано, пасхалки файлом";

const NUMBERS = [1, 2, 3, 4, 5, 6].flatMap((n) => [`${n}.1`, `${n}.2`]);
// Області: код для кнопок → назва, префікс черги, підказка, де дізнатися чергу
const REGIONS = {
  v: { name: "Волинська обл.", prefix: "", find: "Свою чергу можна дізнатися за адресою на сайті Волиньобленерго або з квитанції." },
  r: { name: "Рівненська обл.", prefix: "r", find: `Свою чергу можна дізнатися у списках на сайті Рівнеобленерго: ${RIVNE_PAGE}` },
  // Дані бере сам Worker з be-svitlo.oe.if.ua (frankivskTick) і віддає GitHub через /api/frankivsk;
  // зміни й щоденний графік розсилає GitHub (check.py) — так само, як для Волині й Рівного.
  // beta: true — бачать і обирають лише адміни (OWNER_ID), а розсилає сам Worker (betaChanged, frankivskDigest)
  i: { name: "Івано-Франківська обл.", prefix: "i", key: "frankivsk", area: "Івано-Франківська область",
       find: "Свою чергу можна дізнатися на svitlo.oe.if.ua або у Viber-боті Прикарпаттяобленерго." },
  // Тернопільобленерго з 28.01.2026 не публікує загального графіка — лише «за адресою» на poweron.toe.com.ua.
  // Загальний збираємо самі: по одній адресі на кожну підчергу (див. ternopilTick).
  t: { name: "Тернопільська обл.", prefix: "t", beta: true, key: "ternopil", area: "Тернопільська область",
       find: "Загального графіка Тернопільобленерго не публікує: свою підчергу дізнайтеся за адресою на poweron.toe.com.ua." },
};
const QUEUES = Object.values(REGIONS).flatMap(({ prefix }) => NUMBERS.map((n) => prefix + n));
// «Уся область» (для груп міст): "*", "r*", "i*" — загальний графік і всі зміни області, без нагадувань по чергах
const WHOLES = Object.values(REGIONS).filter((region) => !region.beta).map(({ prefix }) => prefix + "*");
const CODES = [...QUEUES, ...WHOLES]; // усе, що можна зберегти як адресу
const isWhole = (queue) => queue.endsWith("*");
const regionOf = (queue) => (queue.startsWith("r") ? "r" : queue.startsWith("i") ? "i" : queue.startsWith("t") ? "t" : "v");
const bare = (queue) => queue.replace(/^[rit]/, "");
// Хто адмін: OWNER_ID — один chat id або кілька через кому (перший — власник)
let admins = new Set();
const isAdmin = (chatId) => admins.has(String(chatId));
const allowed = (chatId, queue) => !REGIONS[regionOf(queue)].beta || isAdmin(chatId);
// Хто що бачить: бета-області — лише адмінам; назву області з тексту питання → код
const regionsFor = (chatId) => Object.entries(REGIONS).filter(([, region]) => !region.beta || isAdmin(chatId));
const codeByName = (text) => (text || "").startsWith("Рівненська") ? "r" : (text || "").startsWith("Івано") ? "i"
  : (text || "").startsWith("Тернопільська") ? "t" : "";
const titleOf = (queue) => isWhole(queue) ? `усі черги (${REGIONS[regionOf(queue)].name})` : `${bare(queue)} (${REGIONS[regionOf(queue)].name})`;
const MAX_PLACES = 4;
const NAME_LIMIT = 24;
const PRESETS = ["🏠 Мій дім", "❤️ Рідні", "💼 Робота"];
const LEGACY_NAME = PRESETS[0]; // так називаємо чергу, обрану до появи кількох адрес
// Пасхалка: адреса з назвою «Мусікус» замість картинки графіка отримує котика
// Картинки пасхалок лежать у репозиторії (assets/). Telegram сам їх за посиланням не бере,
// тож Worker завантажує файл і надсилає його, а file_id запам'ятовує на добу.
const ASSETS = `https://raw.githubusercontent.com/${GITHUB_REPO}/${GITHUB_BRANCH}/assets/`;
const CAT_FILE = "musikus.jpg";
// Пасхалка: кнопка «Увімкнути світло» в «Інфо»
const NO_LIGHT_FILE = "no-light.png";
const LIGHT_BUTTON = { inline_keyboard: [
  [{ text: "✉️ Написати розробнику", callback_data: "x:fb" }],
  [{ text: "💡 Увімкнути світло", callback_data: "x:light" }],
] };
const CAT_TEXT = "🍽 Саме час його кормити!";
const isCat = (name) => ["мусікус", "мусикус"].includes(name.toLowerCase().replace(/[^a-zа-яіїєґ]/g, ""));

const COMMANDS = new Set(["/start", "/add", "/adresy", "/cherga", "/queue", "/stop", "/now", "/status", "/help", "/info", "/all", "/hide", "/menu"]);
const PAGE_URL = "https://energy.volyn.ua/spozhyvacham/perervy-u-elektropostachanni/hrafik-vidkliuchen/pagephp.php";
// Сайт, примітка й контакт — лише тут, щоб не захаращувати сповіщення. Лише в цьому файлі
const INFO_TEXT =
  "ℹ️ Про бота\n\n" +
  "Надсилаю графік погодинних відключень світла для ваших адрес у Волинській, Рівненській та Івано-Франківській областях: " +
  "щодня о 06:00 (на сьогодні) і о 21:00 (на завтра), а зміни — одразу. " +
  "За 15 хвилин до вимкнення й увімкнення світла за графіком — нагадаю (крім 23:00–07:00); " +
  "вимкнути можна в «⚙️ Мої адреси» (для кожної адреси окремо). " +
  "Уночі (23:00–07:00) повідомлення приходять без звуку, щоб не будити.\n\n" +
  "📢 Для групи чи каналу міста: «➕ Додати адресу» → область → «Уся область» — загальний графік і всі зміни без вибору черги.\n" +
  "🙈 Кнопки внизу можна згорнути значком ⌨️ біля поля вводу або сховати зовсім («🙈 Сховати кнопки»); повернути — /menu.\n\n" +
  `🌐 Графіки на сайтах:\nВолиньобленерго: ${PAGE_URL}\nРівнеобленерго: ${RIVNE_PAGE}\nПрикарпаттяобленерго: https://svitlo.oe.if.ua\n\n` +
  "🔎 Свою чергу можна дізнатися за адресою на сайті обленерго або з квитанції.\n\n" +
  "Проєкт некомерційний. Питання чи пропозиція — кнопка «✉️ Написати розробнику» нижче.";
// Що вміє бот — у привітанні /start
const FEATURES =
  "Що я вмію:\n" +
  "📊 Показую графік вашої черги — картинкою й текстом\n" +
  "🔔 Одразу повідомляю, коли обленерго змінює графік (було / стало)\n" +
  "☀️ Щодня о 06:00 надсилаю графік на сьогодні, о 21:00 — на завтра\n" +
  "⏰ За 15 хв нагадую про вимкнення й увімкнення світла (з 23:00 до 07:00 не турбую)\n" +
  "🏠 Стежу одразу за кількома адресами (до 4) — для себе й рідних, кожна зі своєю назвою\n" +
  "🗓 Показую загальний графік усіх черг області\n" +
  "📢 Для груп міст — підписка на всю область, без вибору черги";
const WELCOME =
  "👋 Привіт! Я стежу за графіками відключень світла у Волинській, Рівненській та Івано-Франківській областях " +
  "і надсилаю лише те, що стосується ваших черг.\n\n" + FEATURES +
  "\n\nПочнімо: оберіть область першої адреси 👇";

// Опис бота в Telegram: description — у порожньому чаті до «Почати» («Що вміє цей бот?»),
// short_description — у профілі бота. Worker виставляє їх сам, коли змінюється PROFILE_MARK.
const PROFILE_MARK = "2026-12-16if";
const BOT_DESCRIPTION =
  "👋 Графіки відключень світла для Волинської, Рівненської та Івано-Франківської областей — лише для ваших черг.\n\n" +
  "📊 Графік вашої черги картинкою й текстом\n" +
  "🔔 Зміни графіка — одразу, з «було / стало»\n" +
  "☀️ Щодня о 06:00 і 21:00 — графік на сьогодні й на завтра\n" +
  "⏰ Нагадування за 15 хв до вимкнення й увімкнення світла\n" +
  "🏠 До 4 адрес — для себе й рідних, кожна зі своєю назвою\n\n" +
  "Натисніть «Почати» й оберіть свою чергу.";
const BOT_SHORT = "Графіки відключень світла Волині, Рівненщини й Прикарпаття: зміни одразу, нагадування за 15 хв.";

async function syncProfile(env) {
  if ((await env.BOT_KV.get("profile")) === PROFILE_MARK) return;
  const long = await tg(env, "setMyDescription", { description: BOT_DESCRIPTION });
  const short = await tg(env, "setMyShortDescription", { short_description: BOT_SHORT });
  // Кнопка «Меню» біля поля вводу: через неї можна повернути сховані кнопки
  const commands = await tg(env, "setMyCommands", { commands: [
    { command: "now", description: "📊 Мій графік" },
    { command: "all", description: "🗓 Загальний графік області" },
    { command: "add", description: "➕ Додати адресу" },
    { command: "adresy", description: "⚙️ Мої адреси" },
    { command: "menu", description: "⌨️ Показати кнопки" },
    { command: "hide", description: "🙈 Сховати кнопки" },
    { command: "info", description: "ℹ️ Інфо" },
  ] });
  if (long.ok && short.ok && commands.ok) await env.BOT_KV.put("profile", PROFILE_MARK);
}

// Донат: посилання на банку зі змінної DONATE_URL (Cloudflare → Settings → Variables).
// Немає змінної — немає ні кнопки, ні рядка про підтримку.
function infoMessage(env) {
  const url = String(env.DONATE_URL || "").trim();
  if (!/^https:\/\/\S+$/.test(url)) return { text: INFO_TEXT, keyboard: LIGHT_BUTTON };
  return {
    text: `${INFO_TEXT}\n\n☕ Бот безкоштовний. Якщо він вам допомагає, можна підтримати проєкт кнопкою нижче — це добровільно.`,
    keyboard: { inline_keyboard: [[{ text: "☕ Підтримати бота", url }], ...LIGHT_BUTTON.inline_keyboard] },
  };
}

// Спершу область, потім черга
const regionKeyboard = (kind, chatId) => ({
  inline_keyboard: regionsFor(chatId).map(([code, { name, beta }]) =>
    ({ text: beta ? `${name} 🧪` : name, callback_data: `${kind}:${code}` })).reduce((rows, button) => {
    if (!rows.length || rows[rows.length - 1].length === 2) rows.push([]);
    rows[rows.length - 1].push(button);
    return rows;
  }, []),
});
const queueKeyboard = (code) => ({
  inline_keyboard: [
    ...[1, 2, 3, 4, 5, 6].map((n) =>
      [`${n}.1`, `${n}.2`].map((q) => ({ text: `Черга ${q}`, callback_data: `q:${REGIONS[code].prefix}${q}` }))),
    ...(REGIONS[code].beta ? [] : [[{ text: "📢 Уся область — усі черги (для груп)", callback_data: `q:${REGIONS[code].prefix}*` }]]),
    [{ text: "⬅️ Інша область", callback_data: "o:" }],
  ],
});

// Кнопки замість команд: [напис, дія]. Ті самі написи — у bot_commands.py
const NOW = ["📊 Мій графік", "now"];
const ADD = ["➕ Додати адресу", "add"];
const PLACES = ["⚙️ Мої адреси", "adresy"];
const INFO = ["ℹ️ Інфо", "info"];
const ALL = ["🗓 Загальний графік", "all"];
const DEV = ["🛠 Розробник", "dev"]; // бачить лише власник (OWNER_ID)
const HIDE = ["🙈 Сховати кнопки", "hide"]; // повернути — /menu
const BUTTON_COMMANDS = new Map([
  ...[NOW, ALL, ADD, PLACES, INFO, DEV, HIDE].map(([label, action]) => [label, `/${action}`]),
  // Кнопки зі старого меню, що ще висять у людей
  ["🔄 Змінити чергу", "/adresy"],
  ["🔕 Відписатися", "/stop"],
]);

// Кнопки внизу екрана; у групі — під повідомленням, бо звичайного тексту бот там не бачить
// is_persistent: false — кнопки можна згорнути значком ⌨️ біля поля вводу; «🙈 Сховати кнопки» прибирає їх зовсім
function menuFor(chatId, hidden = false) {
  if (hidden) return undefined; // людина сховала кнопки — не повертаємо їх, доки не попросить (/menu)
  const rows = [[NOW, ALL], [ADD, PLACES], [INFO, HIDE], ...(isAdmin(chatId) ? [[DEV]] : [])];
  return Number(chatId) < 0
    ? { inline_keyboard: rows.map((row) => row.map(([text, action]) => ({ text, callback_data: `a:${action}` }))) }
    : { keyboard: rows.map((row) => row.map(([text]) => ({ text }))), resize_keyboard: true, is_persistent: false };
}
// Меню з урахуванням того, чи людина сховала кнопки (h у metadata підписки)
async function menu(env, chatId) {
  const { metadata } = await env.BOT_KV.getWithMetadata(`sub:${chatId}`);
  return menuFor(chatId, Boolean(metadata?.h));
}
// Сховати (true) чи повернути (false) кнопки; без підписки ховати нема чого зберігати
async function setHidden(env, chatId, hidden) {
  const { metadata } = await env.BOT_KV.getWithMetadata(`sub:${chatId}`);
  if (!metadata || Boolean(metadata.h) === hidden) return;
  const { h, ...rest } = metadata;
  await env.BOT_KV.put(`sub:${chatId}`, "1", { metadata: hidden ? { ...rest, h: 1 } : rest });
}

let botUsername = null; // кеш між запитами
let ownerId = ""; // chat id власника — перший у OWNER_ID; оновлюється на кожному запиті
function readAdmins(env) {
  const ids = String(env.OWNER_ID || "").split(",").map((id) => id.trim()).filter(Boolean);
  ownerId = ids[0] || "";
  admins = new Set(ids);
}
let setupDone = ""; // разові справи вже зроблено в цьому екземплярі Worker
let lastDispatch = 0; // коли востаннє запускали GitHub (у межах одного екземпляра Worker)
const DISPATCH_GAP = 100_000; // мс: GitHub ще працює над попереднім запуском — не дублюємо
const SECOND_LOOK = 30_000; // мс від початку хвилини: другий погляд на сайт Волині
const FALLBACK_EVERY = 3; // хв: як часто запускати GitHub, коли сайт не відповідає Cloudflare

export default {
  async fetch(request, env) {
    readAdmins(env);
    const path = new URL(request.url).pathname;

    if (path === "/" && request.method === "GET") return statusPage(env);
    if (!env.WORKER_KEY || !env.BOT_KV) return new Response("not configured", { status: 503 });

    if (path === "/telegram" && request.method === "POST") {
      const expected = await webhookSecret(env.WORKER_KEY);
      if (request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== expected) {
        return new Response("forbidden", { status: 403 });
      }
      try {
        await handleUpdate(await request.json(), env);
      } catch (err) {
        // 200 у будь-якому разі: інакше Telegram повторював би те саме повідомлення
        console.error("update failed:", err && err.message);
      }
      return new Response("ok");
    }

    if (path.startsWith("/api/")) {
      if (request.headers.get("Authorization") !== `Bearer ${env.WORKER_KEY}`) {
        return new Response("forbidden", { status: 403 });
      }
      return api(path, request, env);
    }
    return new Response("not found", { status: 404 });
  },

  async scheduled(event, env) {
    readAdmins(env);
    let reminded = 0; // скільки повідомлень уже надіслали в цьому запуску (ліміт — 50 зовнішніх запитів)
    try {
      if (setupDone !== PROFILE_MARK) {
        await migrateMutes(env);
        await syncProfile(env);
        setupDone = PROFILE_MARK; // у цьому екземплярі Worker більше не перевіряємо
      }
      reminded = (await remind(event, env)) || 0;
    } catch (err) {
      // Нагадування не має зупинити перевірку графіка
      console.error("remind failed:", err && err.message);
    }
    const started = await checkSchedule(event, env).catch((err) => {
      console.error("schedule check failed:", err && err.message);
      return true; // другого погляду не робимо
    });
    try {
      await frankivskDigest(event, env);
      await frankivskTick(event, env, reminded);
      if (!reminded) await ternopilTick(event, env);
    } catch (err) {
      console.error("frankivsk failed:", err && err.message);
    }
    // Cron — щохвилини, тож у середньому зміну Волині помічали б за ~30 с. Дивимося сайт ще раз
    // посеред хвилини: очікування не витрачає процесорного часу (ліміт — 10 мс CPU), а запитів +2.
    if (!started) {
      const wait = event.scheduledTime + SECOND_LOOK - Date.now();
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      await checkSchedule(event, env, true).catch((err) => console.error("second look failed:", err && err.message));
    }
  },
};

// ---------- Івано-Франківська обл. (бета, лише адміни) ----------
// Прикарпаттяобленерго віддає графік JSON-ом: be-svitlo.oe.if.ua/schedule-by-queue?queue=1.1 →
// [{eventDate: "16.12.2026", queues: {"1.1": [{from: "06:00", to: "08:00", status: 1}]}, createdAt, scheduleApprovedSince}]
// Раз на 2 хв тягнемо всі 12 черг (паралельно): у черг може бути свій час оновлення, тож одна черга-«проба»
// могла б пропустити зміну в іншій. Так само робить PowerOutageIF (12 запитів кожні 120 с).
// Дані — у KV "frankivsk" {mark, updated, days: {"2026-12-16": {"i1.1": "0101…" (48 півгодин)}}}.
const IF_API = "https://be-svitlo.oe.if.ua/schedule-by-queue?queue=";
const IF_EVERY = 1; // хв між перевірками (раніше — 2)
const IF_BUDGET = 25; // якщо в цій хвилині вже надіслано більше нагадувань — Франківськ перевіримо наступної

async function ifFetch(queue) {
  const response = await fetch(IF_API + encodeURIComponent(queue), {
    headers: { "User-Agent": "Mozilla/5.0 (volyn-outage-bot)", Accept: "application/json" },
  });
  if (!response.ok) throw new Error(`be-svitlo ${response.status}`);
  const days = await response.json();
  if (!Array.isArray(days)) throw new Error("be-svitlo: not a list");
  return days;
}

const ifDate = (text) => { const [d, m, y] = String(text).split("."); return `${y}-${m}-${d}`; };
const ifSlot = (time, up) => { const [h, m] = String(time).split(":").map(Number); return Math.min(48, h * 2 + (up ? Math.ceil(m / 30) : Math.floor(m / 30))); };
const ifMark = (days) => days.map((day) => `${day.eventDate}|${day.createdAt}|${day.scheduleApprovedSince}`).join(";");

function ifRow(periods) {
  const row = Array(48).fill("0");
  for (const period of periods || []) {
    const from = ifSlot(period.from, false);
    let to = ifSlot(period.to, true);
    if (to <= from) to = 48; // "22:00"–"00:00": до кінця доби
    for (let slot = from; slot < to; slot++) row[slot] = "1";
  }
  return row.join("");
}

async function frankivskTick(event, env, reminded = 0) {
  const minute = new Date(event.scheduledTime).getUTCMinutes();
  // 12 запитів; у хвилину великої хвилі нагадувань (понад IF_BUDGET листів) пропускаємо, щоб не перевищити 50
  if (minute % IF_EVERY || reminded > IF_BUDGET) return;
  const known = JSON.parse((await env.BOT_KV.get("frankivsk")) || "null");
  const answers = await Promise.all(NUMBERS.map((number) => ifFetch(number)));
  const days = {};
  answers.forEach((list, i) => {
    for (const day of list) (days[ifDate(day.eventDate)] ||= {})[`i${NUMBERS[i]}`] = ifRow(day.queues?.[NUMBERS[i]]);
  });
  const all = answers.flat();
  const mark = ifMark(all);
  const same = known && JSON.stringify(known.days) === JSON.stringify(days);
  if (same && known.pending) {
    // Зміну ще не передали GitHub (попередній запуск був щойно) — пробуємо знову
    if (await startGitHub(env).catch(() => false)) await env.BOT_KV.put("frankivsk", JSON.stringify({ ...known, pending: false }));
    return;
  }
  if (known && known.mark === mark && same) return; // без змін — без запису
  // «Оновлено» — найпізніший час публікації ("15.12.2026 21:33" → "15.12 21:33")
  const stamp = (text) => { const [d, t = ""] = String(text || "").split(" "); return `${ifDate(d)} ${t}`; };
  const latest = all.map((day) => day.createdAt).filter(Boolean).sort((a, b) => stamp(a).localeCompare(stamp(b))).pop();
  const updated = String(latest || "").replace(/^(\d\d\.\d\d)\.\d{4}/, "$1");
  const next = { mark, updated, days };
  if (known && JSON.stringify(known.days) === JSON.stringify(days)) {
    if (known.mark !== mark) await env.BOT_KV.put("frankivsk", JSON.stringify(next));
    return;
  }
  // Розсилку змін і картинки робить GitHub — він забере дані через /api/frankivsk.
  // Якщо GitHub щойно запускали (DISPATCH_GAP), позначаємо pending і запустимо наступної хвилини
  const started = await startGitHub(env).catch((err) => {
    console.error("frankivsk dispatch failed:", err && err.message);
    return false;
  });
  await env.BOT_KV.put("frankivsk", JSON.stringify({ ...next, pending: !started }));
  if (known) await frankivskChanged(env, known, next); // режим розробника (і бета — адмінам)
}

// Зміни: підписникам (адмінам) — «Було / Стало» по їхніх чергах; у режимі розробника — усі черги
const frankivskChanged = (env, before, after) => betaChanged(env, "i", before, after);

// Зміни в бета-області (Франківськ, Тернопіль): адмінам з адресами — «Було / Стало», у режимі розробника — усі черги
async function betaChanged(env, code, before, after) {
  const view = (row) => (row ? offRanges(row).join(", ") || "без відключень" : "—");
  const changes = [];
  for (const [offset, label] of [[0, "на сьогодні"], [1, "на завтра"]]) {
    const date = kyivDate(offset);
    const now = after.days[date];
    if (!now) continue;
    const old = before.days?.[date];
    for (const number of NUMBERS) {
      const queue = `${code}${number}`;
      if (!now[queue] || (old && (old[queue] === now[queue] || old[queue] === undefined))) continue; // undefined — підчергу щойно знайшли
      changes.push({ queue, label, date, old: old?.[queue], now: now[queue] });
    }
  }
  if (!changes.length) return;
  // Відкриту область (Франківськ) розсилає GitHub разом із картинками; тут — лише бета (адмінам)
  const people = REGIONS[code].beta ? Object.entries(await listSubs(env)).filter(([id]) => isAdmin(id)) : [];
  for (const [chatId, places] of people) {
    const sections = [];
    for (const [queue, names] of byQueue(places)) {
      for (const change of changes.filter((c) => c.queue === queue)) {
        const head = `${names.filter(Boolean).join(", ") || "Черга"} — черга ${titleOf(queue)}, ${change.label} (${change.date.slice(8)}.${change.date.slice(5, 7)})`;
        sections.push(change.old
          ? `🔔 Графік змінився\n${head}\nБуло: ${view(change.old)}\nСтало: ${view(change.now)}`
          : `🆕 Опубліковано графік\n${head}\n${offRanges(change.now).length ? "Без світла: " + view(change.now) : "Відключень немає ✅"}`);
      }
    }
    if (sections.length) await sendAuto(env, chatId, `${sections.join("\n\n")}\n\n🕓 Оновлено обленерго: ${after.updated} · 🧪 бета`);
  }
  if (ownerId && (await env.BOT_KV.get("dev"))) {
    const groups = new Map();
    for (const c of changes) {
      const key = `${c.old ? "🔁 Зміни" : "🆕 Опубліковано"} · ${REGIONS[code].name}, ${c.label} (${c.date.slice(8)}.${c.date.slice(5, 7)})`;
      (groups.get(key) || groups.set(key, []).get(key)).push(`${bare(c.queue)}: ${c.old ? `${view(c.old)} → ` : ""}${view(c.now)}`);
    }
    await sendAuto(env, ownerId, `🛠 Графіки змінилися\n\n${[...groups].map(([k, lines]) => `${k}:\n${lines.join("\n")}`).join("\n\n")}`);
  }
}

// Щоденна розсилка для франківських адрес (о 06:00 — на сьогодні, о 21:00 — на завтра).
// Волинь і Рівне розсилає GitHub; ці черги він не бачить, тож тут — сам Worker.
async function frankivskDigest(event, env) {
  const parts = kyivParts(event.scheduledTime);
  const name = { "06": "morning", "21": "evening" }[parts.hour];
  if (!name || Number(parts.minute) >= 10) return;
  const today = `${parts.year}-${parts.month}-${parts.day}`;
  const done = JSON.parse((await env.BOT_KV.get("ifdigest")) || "{}");
  if (done[name] === today) return;
  await env.BOT_KV.put("ifdigest", JSON.stringify({ ...done, [name]: today }), { expirationTtl: 3 * 86400 });

  const date = name === "morning" ? today : addDays(today, 1);
  const data = { i: JSON.parse((await env.BOT_KV.get("frankivsk")) || "null"), t: JSON.parse((await env.BOT_KV.get("ternopil")) || "null") };
  const title = `${name === "morning" ? "☀️ Графік на сьогодні" : "🌙 Графік на завтра"}, ${date.slice(8)}.${date.slice(5, 7)}`;
  for (const [chatId, places] of Object.entries(await listSubs(env))) {
    const mine = [...byQueue(places)].filter(([queue]) => REGIONS[regionOf(queue)].beta);
    if (!mine.length || !isAdmin(chatId)) continue;
    const updated = [...new Set(mine.map(([queue]) => data[regionOf(queue)]?.updated).filter(Boolean))].join(", ");
    const sections = mine.map(([queue, names]) => {
      const grid = data[regionOf(queue)]?.days?.[date];
      const hours = grid?.[queue] ? offRanges(grid[queue]) : null;
      return `${names.filter(Boolean).join(", ") || "Черга"} — черга ${titleOf(queue)}:\n` +
        (names.every((n) => n && isCat(n)) ? CAT_TEXT
          : hours === null ? "графіка ще немає (очікується)" : hours.length ? `без світла ${hours.join(", ")}` : "відключень немає ✅");
    });
    await sendAuto(env, chatId, `${title}\n\n${sections.join("\n\n")}\n\n🧪 Бета · оновлено ${updated || "—"}`);
  }
}

// ---------- Тернопільська обл. (бета, лише адміни) ----------
// Тернопільобленерго віддає графік лише за адресою (poweron.toe.com.ua, той самий тип сервісу, що й у Волині):
//   GET /a_gpv_g?after&before&time=<cityId><streetId><будинок>, X-debug-key: base64("місто/вулиця/будинок")
//   → {"hydra:member": [{dateGraph, dateCreate, dataJson: {"3.2": {times: {"00:00": "0", "19:30": "10", "20:00": "1"…}}}}]}
//   "0" — світло є, "1" — немає, "10" — можливе відключення (у бета-версії рахуємо відключенням).
// Загальний графік збираємо самі: у довіднику будинків (pw-accounts/building-names, поле chergGpv) шукаємо
// по одній адресі на кожну з 12 підчерг. У самому Тернополі лише 8 підчерг — решту шукаємо в інших громадах.
// Формат — з бібліотеки ukraine-energy-monitor (MIT, Yevhen Fastiuk).
const TE_API = "https://api-poweron.toe.com.ua/api";
const TE_HOME = 1032;            // Тернопіль
const TE_BUDGET = 15;            // запитів до довідника за один запуск, поки шукаємо адреси
const TE_STREETS_PER_CITY = 40;  // більше вулиць одного міста не перебираємо — далі інші громади
const TE_STATES = { "0": "0", "1": "1", "10": "1" };
const TE_TIMES = [...Array(48)].map((_, n) => `${String(n >> 1).padStart(2, "0")}:${n % 2 ? "30" : "00"}`);
const teGroup = (value) => { const m = /^\s*([1-6])\s*[.,\-/]\s*([12])\s*$/.exec(String(value ?? "")); return m ? `${m[1]}.${m[2]}` : null; };
const TE_ADDRESS = /^\d{1,9}\/\d{1,9}\/[^\x00-\x1f\x7f]{1,30}$/;
const b64 = (text) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));

async function teGet(path, params, headers = {}) {
  const response = await fetch(`${TE_API}${path}?${new URLSearchParams(params)}`, {
    headers: { "User-Agent": "Mozilla/5.0 (volyn-outage-bot)", Accept: "application/json", ...headers },
  });
  if (!response.ok) throw new Error(`${path} ${response.status}`);
  return response.json();
}
// Довідник відповідає то списком, то JSON-LD колекцією
const teList = (payload, key) => {
  const list = key ? payload?.[key] : Array.isArray(payload) ? payload : payload?.["hydra:member"] ?? payload?.member;
  return Array.isArray(list) ? list : [];
};

// Графік однієї адреси: {days: {день: {row, created}}, moved: адреса вже в іншій підчерзі}
async function teSchedule(address, group, today) {
  const [city, street, ...rest] = address.split("/");
  const payload = await teGet("/a_gpv_g", {
    after: `${addDays(today, -1)}T12:00:00+00:00`, before: `${addDays(today, 2)}T00:00:00+00:00`,
    time: `${city}${street}${rest.join("/")}`,
  }, { Accept: "application/ld+json", "X-debug-key": b64(address) });
  const members = payload?.["hydra:member"];
  const result = { days: {}, moved: false };
  if (members == null) return result; // нічого не опубліковано
  if (!Array.isArray(members)) throw new Error("a_gpv_g: не список");
  for (const member of members.slice(0, 10)) {
    const when = Date.parse(member?.dateGraph || "");
    if (Number.isNaN(when)) continue;
    const data = member.dataJson && typeof member.dataJson === "object" ? member.dataJson : {};
    const entry = Object.entries(data).find(([key]) => teGroup(key) === group);
    if (!entry) {
      if (Object.keys(data).some(teGroup)) result.moved = true;
      continue;
    }
    const row = TE_TIMES.map((time) => TE_STATES[entry[1]?.times?.[time]]);
    if (row.includes(undefined)) continue; // нерозпізнаний графік
    const day = kyivMoment(when).day;
    const created = member.dateCreate || "";
    if (!result.days[day] || created >= result.days[day].created) result.days[day] = { row: row.join(""), created };
  }
  return result;
}

// Пошук адрес підчерг у довіднику: потроху за кожен запуск, прогрес — у te.scan
async function teDiscover(te, budget, today) {
  let used = 0;
  while (!te.done && used < budget) {
    const scan = te.scan;
    if (scan.cities && scan.ci >= scan.cities.length && Object.keys(te.addr).length < 12 && scan.restarted !== today) {
      // Дійшли до кінця, а підчерги бракує (будинок перевели) — шукаємо спочатку, не частіше разу на добу
      Object.assign(scan, { cities: null, restarted: today });
    }
    if (!scan.cities) {
      const ids = teList(await teGet("/pw_cities", { pagination: "false" })).map((c) => Number(c?.id)).filter(Boolean);
      used++;
      Object.assign(scan, { cities: [TE_HOME, ...ids.filter((id) => id !== TE_HOME)], ci: 0, streets: null, si: 0 });
      continue;
    }
    if (scan.ci >= scan.cities.length) { te.done = true; break; } // перебрали все — що знайшли, те й маємо
    const city = scan.cities[scan.ci];
    if (!scan.streets) {
      scan.streets = teList(await teGet("/pw_streets", { pagination: "false", "city.id": city }))
        .map((x) => Number(x?.id)).filter(Boolean).slice(0, TE_STREETS_PER_CITY);
      scan.si = 0;
      used++;
      continue;
    }
    if (scan.si >= scan.streets.length) { scan.ci++; scan.streets = null; continue; }
    const street = scan.streets[scan.si++];
    const buildings = teList(await teGet("/pw-accounts/building-names", { cityId: city, streetId: street }), "buildingNames");
    used++;
    for (const building of buildings) {
      const group = teGroup(building?.chergGpv);
      const address = `${city}/${street}/${String(building?.buildingName || "").trim()}`;
      if (group && !te.addr[group] && TE_ADDRESS.test(address) && !(te.bad || []).includes(address)) te.addr[group] = address;
    }
    if (Object.keys(te.addr).length >= 12) te.done = true;
  }
  return used;
}

async function ternopilTick(event, env) {
  const ms = event.scheduledTime;
  const minute = new Date(ms).getUTCMinutes();
  if (minute % 2 === 0 || waveOf(ms)) return; // парні хвилини — Франківськ; у хвилини нагадувань — без запитів
  const known = JSON.parse((await env.BOT_KV.get("ternopil")) || "null");
  const te = known ? JSON.parse(JSON.stringify(known)) : { addr: {}, scan: {}, done: false, days: {}, updated: "" };
  te.scan ||= {};
  te.addr ||= {};
  try {
    if (!te.done) await teDiscover(te, TE_BUDGET, kyivDay(ms));
    te.error = "";
  } catch (err) {
    te.error = String((err && err.message) || err).slice(0, 80);
  }

  // Графік — раз на ~5 хв (і одразу, щойно знайшли перші адреси)
  const hadDays = Object.keys(known?.days || {}).length > 0;
  if (Object.keys(te.addr).length && (!hadDays || minute % 10 === 1 || minute % 10 === 5)) {
    const today = kyivDay(ms);
    const days = {};
    const failed = [];
    let created = "";
    await Promise.all(Object.entries(te.addr).map(async ([group, address]) => {
      try {
        const answer = await teSchedule(address, group, today);
        if (answer.moved) { // будинок перевели в іншу підчергу — шукаємо іншу адресу, цю більше не беремо
          te.bad = [...(te.bad || []), address].slice(-20);
          delete te.addr[group];
          te.done = false;
          return;
        }
        for (const [day, value] of Object.entries(answer.days)) {
          (days[day] ||= {})[`t${group}`] = value.row;
          if (value.created > created) created = value.created;
        }
      } catch (err) {
        failed.push(group);
        te.error = String((err && err.message) || err).slice(0, 80);
      }
    }));
    for (const group of failed) { // не відповіла — лишаємо, що знали, щоб не було хибних «змін»
      for (const [day, grid] of Object.entries(known?.days || {})) if (grid[`t${group}`]) (days[day] ||= {})[`t${group}`] = grid[`t${group}`];
    }
    for (const day of Object.keys(days)) if (day < today) delete days[day];
    te.days = days;
    if (created) te.updated = kyivTime(Date.parse(created));
    const changed = JSON.stringify(known?.days || {}) !== JSON.stringify(days);
    if (JSON.stringify(known) !== JSON.stringify(te)) await env.BOT_KV.put("ternopil", JSON.stringify(te)); // лише якщо щось змінилося
    if (changed && hadDays) await betaChanged(env, "t", known, te);
    if (changed) await startGitHub(env).catch((err) => console.error("ternopil cards dispatch failed:", err && err.message));
    return;
  }
  if (JSON.stringify(known) !== JSON.stringify(te)) await env.BOT_KV.put("ternopil", JSON.stringify(te)); // прогрес пошуку
}

// Графік і Франківськ разом — для показу, нагадувань і статистики
async function loadOptions(env) {
  const options = JSON.parse((await env.BOT_KV.get("schedule")) || "{}");
  for (const key of ["frankivsk", "ternopil"]) {
    const data = await env.BOT_KV.get(key);
    if (data) options[key] = JSON.parse(data);
  }
  return options;
}

// ---------- сторінка стану (без секретів) ----------

function statusPage(env) {
  const row = (name) => `${env[name] ? "OK " : "НЕМАЄ"}  ${name}`;
  const names = ["BOT_KV", "TELEGRAM_BOT_TOKEN", "WORKER_KEY", "GITHUB_TOKEN", "OWNER_ID", "DONATE_URL"];
  return new Response("Бот графіка відключень\n\n" + names.map(row).join("\n") + `\n\nВерсія: ${VERSION}\n`, {
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
}

// ---------- API для GitHub Actions ----------

async function api(path, request, env) {
  if (path === "/api/subscribers" && request.method === "GET") {
    // Черги бета-областей (Франківськ) обслуговує сам Worker — check.py їх не отримує
    const places = Object.fromEntries(Object.entries(await listSubs(env))
      .map(([id, list]) => [id, list.filter(([queue]) => !REGIONS[regionOf(queue)].beta)])
      .filter(([, list]) => list.length));
    // subs — для старого check.py (лише перша адреса), places — усі адреси
    const subs = Object.fromEntries(Object.entries(places).map(([id, list]) => [id, list[0][0]]));
    return Response.json({ subs, places });
  }
  if (path === "/api/ternopil" && request.method === "GET") {
    const data = JSON.parse((await env.BOT_KV.get("ternopil")) || "{}");
    return Response.json({ days: data.days || {}, updated: data.updated || "" });
  }
  if (path === "/api/frankivsk" && request.method === "GET") {
    // Дані Франківська для GitHub: розсилка змін, щоденний графік і картинки
    const data = JSON.parse((await env.BOT_KV.get("frankivsk")) || "{}");
    return Response.json({ days: data.days || {}, updated: data.updated || "" });
  }
  if (path === "/api/rivne" && request.method === "GET") {
    // Запасний шлях для GitHub, якщо звідти сайт Рівного не відкриється
    try {
      return Response.json({ html: await rivnePage() });
    } catch (err) {
      return new Response("rivne unavailable", { status: 502 });
    }
  }
  if (request.method !== "POST") return new Response("not found", { status: 404 });

  if (path === "/api/card") {
    // Картинка черги на день ("r"/"i" — усі черги Рівного/Франківська разом); сама зникне через 3 доби
    const params = new URL(request.url).searchParams;
    const day = params.get("day") || "";
    const queue = params.get("q") || "";
    const row = params.get("row") || "";
    const png = await request.arrayBuffer();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !(queue === "r" || queue === "i" || queue === "t" ? /^[01]{576}$/.test(row) : QUEUES.includes(queue) && /^[01]{48}$/.test(row))
        || png.byteLength < 8 || png.byteLength > 5_000_000) {
      return new Response("bad card", { status: 400 });
    }
    await env.BOT_KV.put(`card:${day}:${queue}`, png, { expirationTtl: 3 * 86400, metadata: { row } });
    return Response.json({ ok: true });
  }

  const body = await request.json();

  if (path === "/api/sync") {
    // Записуємо лише зміни: у безкоштовному тарифі кількість записів обмежена
    const next = JSON.stringify(body.options || {});
    const previous = await env.BOT_KV.get("schedule");
    const changed = previous !== next;
    if (changed) await env.BOT_KV.put("schedule", next);
    if (changed && previous) {
      try {
        await notifyDev(env, JSON.parse(previous), body.options || {});
      } catch (err) {
        console.error("dev notify failed:", err && err.message);
      }
    }
    const digest = JSON.stringify(body.digest || {});
    if ((await env.BOT_KV.get("digest") || "{}") !== digest) await env.BOT_KV.put("digest", digest);
    return Response.json({ ok: true, changed });
  }
  if (path === "/api/remove") {
    for (const id of body.ids || []) await forget(env, id, "blocked"); // GitHub отримав 403
    return Response.json({ ok: true });
  }
  return new Response("not found", { status: 404 });
}

// ---------- підписники ----------

// Адреси з metadata: [["1.1", "🏠 Дім"], ["r3.1", "👪 Батьки", 1], ...]; назва може бути порожньою,
// третій елемент 1 — для цієї адреси нагадування за 15 хв вимкнено (check.py його пропускає)
function placesFrom(metadata) {
  if (!metadata) return [];
  if (Array.isArray(metadata.p)) {
    return metadata.p
      .filter((place) => Array.isArray(place) && CODES.includes(place[0]))
      .map(([queue, name, quiet]) => (quiet ? [queue, String(name || ""), 1] : [queue, String(name || "")]));
  }
  return QUEUES.includes(metadata.q) ? [[metadata.q, LEGACY_NAME]] : [];
}

async function getPlaces(env, chatId) {
  const { metadata } = await env.BOT_KV.getWithMetadata(`sub:${chatId}`);
  return placesFrom(metadata);
}

// s — день, коли людина підписалася (для статистики); у старих підписників його немає
async function savePlaces(env, chatId, places) {
  if (!places.length) return forget(env, chatId, "left");
  const { metadata } = await env.BOT_KV.getWithMetadata(`sub:${chatId}`);
  const since = metadata ? metadata.s : kyivDay();
  await env.BOT_KV.put(`sub:${chatId}`, "1", {
    metadata: { p: places, ...(since ? { s: since } : {}), ...(metadata?.h ? { h: 1 } : {}) },
  });
}

// Відписка: left — сам відписався, blocked — заблокував бота. Рахуємо лише справжніх підписників.
async function forget(env, chatId, reason) {
  const key = `sub:${chatId}`;
  const { metadata } = await env.BOT_KV.getWithMetadata(key);
  if (!metadata) return;
  await env.BOT_KV.delete(key);
  await bump(env, reason);
}

// ---------- статистика для власника (/stats) ----------

const kyivDay = (ms = Date.now()) => kyivMoment(ms).day;

// Лічильник за день: stat:2026-12-15 → {"new":3,"left":1,"blocked":0}; живе 40 днів
async function bump(env, field) {
  const key = `stat:${kyivDay()}`;
  try {
    const day = JSON.parse((await env.BOT_KV.get(key)) || "{}");
    day[field] = (day[field] || 0) + 1;
    await env.BOT_KV.put(key, JSON.stringify(day), { expirationTtl: 40 * 86400 });
  } catch (err) {
    console.error("stat failed:", err && err.message);
  }
}

const KYIV_TIME = new Intl.DateTimeFormat("uk-UA", {
  timeZone: "Europe/Kiev", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit",
});
const kyivTime = (ms) => KYIV_TIME.format(new Date(ms)).replace(",", "");

// Коли обленерго завантажило картинку (PHP uniqid у назві файлу)
function uploadedAt(item) {
  const uid = /\/([0-9a-f]{8})[0-9a-f]{5}_/.exec(item?.value || "");
  return uid ? kyivTime(parseInt(uid[1], 16) * 1000) : "невідомо";
}

async function statsText(env) {
  const people = [];
  for (const key of await listAll(env, "sub:")) {
    const places = placesFrom(key.metadata);
    if (places.length) people.push({ id: key.name.slice(4), places, since: key.metadata.s });
  }

  const all = people.flatMap((person) => person.places);
  const groups = people.filter((person) => person.id.startsWith("-")).length;
  const inRegion = (code) => all.filter(([queue]) => regionOf(queue) === code).length;
  const quiet = people.filter((person) => person.places.every(isQuiet)).length;
  const partly = people.filter((person) => person.places.some(isQuiet)).length - quiet;
  const cats = all.filter(([, name]) => isCat(name)).length;

  const top = (code) => {
    const counts = new Map();
    for (const [queue] of all) if (regionOf(queue) === code) counts.set(bare(queue), (counts.get(bare(queue)) || 0) + 1);
    return [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 6)
      .map(([queue, count]) => `${queue} — ${count}`).join(", ") || "—";
  };

  const days = [...Array(7)].map((_, i) => kyivDay(Date.now() - i * 86400000));
  const counters = await Promise.all(days.map(async (day) => JSON.parse((await env.BOT_KV.get(`stat:${day}`)) || "{}")));
  const sum = (field) => counters.reduce((total, day) => total + (day[field] || 0), 0);
  const dayLines = days.map((day, i) => [day, counters[i]])
    .filter(([, c], i) => i === 0 || c.new || c.left || c.blocked)
    .map(([day, c]) => `${day.slice(8)}.${day.slice(5, 7)}  +${c.new || 0} / −${c.left || 0} / ⛔${c.blocked || 0}`);

  const options = await loadOptions(env);
  const rivne = options.rivne?.updated ? kyivTime(Date.parse(options.rivne.updated)) : "невідомо";

  return [
    "📈 Статистика бота",
    "",
    `👥 Підписників: ${people.length} (особисті ${people.length - groups}, групи ${groups})`,
    `📍 Адрес: ${all.length} — Волинь ${inRegion("v")}, Рівне ${inRegion("r")}, Франківськ ${inRegion("i")}, Тернопіль 🧪 ${inRegion("t")}`,
    `🔔 Нагадування: усі ${people.length - quiet - partly} · частково ${partly} · вимкнено ${quiet}`,
    `🐱 Мусікусів: ${cats}`,
    `📬 Побажань у пошті: ${(await inboxKeys(env)).length}`,
    "",
    "Нові / відписалися / заблокували:",
    ...dayLines,
    `За 7 днів: +${sum("new")} / −${sum("left")} / ⛔${sum("blocked")}`,
    "(лічильники ведуться з 15.12.2026)",
    "",
    "Популярні черги:",
    `Волинь: ${top("v")}`,
    `Рівне: ${top("r")}`,
    `Франківськ: ${top("i")}`,
    `Тернопіль 🧪: ${top("t")}`,
    "",
    "📊 Графіки на сайтах",
    `Волинь: сьогодні — ${uploadedAt(options[TODAY])}, завтра — ${uploadedAt(options[TOMORROW])}`,
    `Рівне: оновлено ${rivne}`,
    `Франківськ: оновлено ${options.frankivsk?.updated || "невідомо"}`,
    `Тернопіль 🧪: оновлено ${options.ternopil?.updated || "невідомо"}, адрес підчерг ${Object.keys(options.ternopil?.addr || {}).length}/12`,
    "",
    `⚙️ Worker: ${VERSION}`,
  ].join("\n");
}

// Усі ключі з префіксом (KV віддає до 1000 за раз). Кожен виклик list — це «перелік» у лімітах KV.
async function listAll(env, prefix) {
  const keys = [];
  let cursor;
  do {
    const page = await env.BOT_KV.list({ prefix, cursor });
    keys.push(...page.keys);
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return keys;
}

async function listSubs(env) {
  const subs = {};
  for (const key of await listAll(env, "sub:")) {
    const places = placesFrom(key.metadata);
    if (places.length) subs[key.name.slice(4)] = places;
  }
  return subs;
}

// Нагадування вимикаються для кожної адреси окремо (позначка в самій адресі).
const isQuiet = (place) => place[2] === 1;
const setQuiet = ([queue, name], quiet) => (quiet ? [queue, name, 1] : [queue, name]);

// Раніше нагадування вимикалися ключем "mute:<chat_id>" для всіх адрес одразу.
// Один раз переносимо ці ключі в позначки адрес і більше не перелічуємо їх щохвилини
// (у безкоштовному тарифі KV — до 1000 переліків на добу).
async function migrateMutes(env) {
  if (await env.BOT_KV.get("mute-migrated")) return;
  for (const key of await listAll(env, "mute:")) {
    const chatId = key.name.slice(5);
    const places = await getPlaces(env, chatId);
    if (places.length) await savePlaces(env, chatId, places.map((place) => setQuiet(place, true)));
    await env.BOT_KV.delete(key.name);
  }
  await env.BOT_KV.put("mute-migrated", "1");
}

function labelOf([queue, name]) {
  const where = `${REGIONS[regionOf(queue)].name}, ${isWhole(queue) ? "усі черги" : `черга ${bare(queue)}`}`;
  return name ? `${name} — ${where}` : where;
}

// Адреси з однаковою чергою показуємо разом: Map("1.1" → ["🏠 Дім", "👪 Батьки"])
function byQueue(places) {
  const groups = new Map();
  for (const [queue, name] of places) {
    if (!groups.has(queue)) groups.set(queue, []);
    groups.get(queue).push(name);
  }
  return groups;
}

const headerOf = (queue, names) => labelOf([queue, names.filter(Boolean).join(", ")]);

// Своя назва: одним рядком, до 24 символів; без емодзі на початку додаємо 📍
function cleanName(text) {
  const name = [...text.replace(/\s+/g, " ").trim()].slice(0, NAME_LIMIT).join("").trim();
  if (!name) return "";
  return /^\p{Extended_Pictographic}/u.test(name) ? name : `📍 ${name}`;
}

// ---------- Telegram ----------

async function tg(env, method, data) {
  const response = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
  });
  const body = await response.json().catch(() => ({}));
  if (!body.ok) console.error(`Telegram ${method}: ${body.error_code} ${body.description}`);
  return body;
}

// Запит із файлами (multipart) — для картинок
async function tgForm(env, method, fields, files) {
  const form = new FormData();
  for (const [name, value] of Object.entries(fields)) {
    form.append(name, typeof value === "string" ? value : JSON.stringify(value));
  }
  for (const [name, file] of Object.entries(files)) {
    const { data, type } = file instanceof ArrayBuffer || ArrayBuffer.isView(file) ? { data: file, type: "image/png" } : file;
    form.append(name, new Blob([data], { type }), `${name}.${type === "image/jpeg" ? "jpg" : "png"}`);
  }
  const response = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: "POST",
    body: form,
  });
  const body = await response.json().catch(() => ({}));
  if (!body.ok) console.error(`Telegram ${method}: ${body.error_code} ${body.description}`);
  return body;
}

// Картинка з assets/: спершу збережений file_id, інакше сам файл із GitHub
// Змінили картинки в assets/ — змініть і версію, щоб Telegram не надсилав старі з кешу
const ASSET_CACHE = "asset:v2:";

async function loadAsset(env, name, fresh = false) {
  const id = fresh ? null : await env.BOT_KV.get(`${ASSET_CACHE}${name}`);
  if (id) return { asset: name, id };
  const response = await fetch(ASSETS + name);
  if (!response.ok) throw new Error(`asset ${name}: HTTP ${response.status}`);
  return { asset: name, file: { data: await response.arrayBuffer(), type: response.headers.get("content-type") || "image/png" } };
}

async function rememberAsset(env, card, message) {
  const sizes = message?.photo;
  if (card?.asset && !card.id && sizes?.length) {
    await env.BOT_KV.put(`${ASSET_CACHE}${card.asset}`, sizes[sizes.length - 1].file_id, { expirationTtl: 86400 });
  }
}

// Надіслати одну картинку пасхалки; false — не вийшло (тоді шлемо текст)
async function sendAsset(env, chatId, name, fields) {
  try {
    for (const fresh of [false, true]) {
      const card = await loadAsset(env, name, fresh);
      const sent = card.id
        ? await tg(env, "sendPhoto", { ...fields, chat_id: chatId, photo: card.id })
        : await tgForm(env, "sendPhoto", { ...fields, chat_id: String(chatId) }, { photo: card.file });
      if (sent.ok) {
        await rememberAsset(env, card, sent.result);
        return true;
      }
      if (!card.id) return false; // сам файл не прийняли — далі не пробуємо
    }
  } catch (err) {
    console.error("asset failed:", err && err.message);
  }
  return false;
}

function send(env, chatId, text, keyboard) {
  return tg(env, "sendMessage", {
    chat_id: chatId,
    text,
    disable_web_page_preview: true,
    ...(keyboard ? { reply_markup: keyboard } : {}),
  });
}

// Те, що бот надсилає сам (не у відповідь людині): з 23:00 до 07:00 — без звуку
const quietNow = (ms = Date.now()) => { const hour = kyivMoment(ms).slot >> 1; return hour >= QUIET_FROM || hour < QUIET_TO; };
function sendAuto(env, chatId, text, keyboard) {
  return tg(env, "sendMessage", {
    chat_id: chatId,
    text,
    disable_web_page_preview: true,
    ...(quietNow() ? { disable_notification: true } : {}),
    ...(keyboard ? { reply_markup: keyboard } : {}),
  });
}

// Питання, на яке людина відповідає текстом (назва адреси)
function ask(env, chatId, text) {
  return tg(env, "sendMessage", {
    chat_id: chatId,
    text,
    reply_markup: { force_reply: true, input_field_placeholder: "Наприклад: Квартира" },
  });
}

const addPrompt = (queue) =>
  `✏️ Як назвати адресу з чергою ${isWhole(queue) ? `«усі черги» (${REGIONS[regionOf(queue)].name})` : titleOf(queue)}? Напишіть назву у відповідь на це повідомлення, наприклад: Квартира.`;
const renamePrompt = (index, [queue, name]) =>
  `✏️ Нова назва для адреси №${index + 1} (${REGIONS[regionOf(queue)].name}, черга ${bare(queue)}), зараз «${name || "без назви"}». ` +
  "Напишіть її у відповідь на це повідомлення.";

function nameKeyboard(queue) {
  const button = (text, choice) => ({ text, callback_data: `n:${queue}:${choice}` });
  return {
    inline_keyboard: [
      [button(PRESETS[0], 0), button(PRESETS[1], 1)],
      [button(PRESETS[2], 2), button("✏️ Своя назва", "c")],
      [button("Без назви", "-")],
    ],
  };
}

function placesView(places) {
  const quiet = places.filter(isQuiet).length;
  const own = places.filter(([queue]) => !isWhole(queue)).length; // лише черги мають нагадування
  const status = !own ? "📢 Для всієї області нагадувань за 15 хв немає — лише графік і зміни."
    : quiet === own
    ? "🔕 Нагадування за 15 хв до вимкнення й увімкнення світла вимкнено."
    : "🔔 За 15 хв до вимкнення й увімкнення світла надішлю нагадування (крім 23:00–07:00)" +
      (quiet ? " — для адрес без 🔕." : ".");
  const text = places.length
    ? `Ваші адреси (${places.length} з ${MAX_PLACES}):\n` +
      places.map((place, i) => `${i + 1}. ${labelOf(place)}${isQuiet(place) ? " 🔕" : ""}`).join("\n") +
      "\n\n✏️ — перейменувати, 🔔/🔕 — нагадування для цієї адреси, 🗑 — прибрати.\n" + status
    : "У вас поки немає адрес.";
  const rows = places.map((place, i) => [
    { text: `✏️ ${place[1] || (isWhole(place[0]) ? `📢 ${REGIONS[regionOf(place[0])].name}` : `Черга ${titleOf(place[0])}`)}`, callback_data: `r:${i}:${place[0]}` },
    ...(isWhole(place[0]) ? [] : [{ text: isQuiet(place) ? "🔕" : "🔔", callback_data: `m:${i}:${place[0]}` }]),
    { text: "🗑", callback_data: `d:${i}:${place[0]}` },
  ]);
  if (places.length < MAX_PLACES) rows.push([{ text: ADD[0], callback_data: "x:add" }]);
  if (own) rows.push([{ text: quiet === own ? "🔔 Увімкнути всі нагадування" : "🔕 Вимкнути всі нагадування", callback_data: "x:remind" }]);
  if (places.length) rows.push([{ text: "🔕 Відписатися від усього", callback_data: "x:stop" }]);
  return { text, keyboard: { inline_keyboard: rows } };
}

async function handleUpdate(update, env) {
  if (update.callback_query) return onButton(update.callback_query, env);
  if (update.my_chat_member) {
    // Бота заблокували або видалили з групи
    const status = update.my_chat_member.new_chat_member?.status;
    if (status === "kicked" || status === "left") {
      // kicked — людина заблокувала бота (або вигнала з групи), left — бота прибрали з групи
      await forget(env, update.my_chat_member.chat.id, status === "kicked" ? "blocked" : "left");
    }
    return;
  }
  if (update.message) return onMessage(update.message, env);
}

async function askQueue(env, chatId, places) {
  if (places.length >= MAX_PLACES) {
    const view = placesView(places);
    return send(env, chatId, `Можна мати до ${MAX_PLACES} адрес. Приберіть одну, щоб додати нову.\n\n${view.text}`,
      view.keyboard);
  }
  return send(env, chatId, places.length ? "Оберіть область нової адреси:" : "Оберіть свою область:", regionKeyboard("o", chatId));
}

// Додати адресу й показати її графік
async function addPlace(env, chatId, queue, name) {
  if (!allowed(chatId, queue)) return send(env, chatId, "Ця область поки недоступна.", (await menu(env, chatId)));
  const places = await getPlaces(env, chatId);
  const place = [queue, name];
  if (!places.some(([q, n]) => q === queue && n === name)) {
    if (places.length >= MAX_PLACES) return askQueue(env, chatId, places);
    places.push(place);
    try {
      await savePlaces(env, chatId, places);
      if (places.length === 1) await bump(env, "new"); // перша адреса — новий підписник
    } catch (err) {
      console.error("KV put failed:", err && err.message);
      return send(env, chatId, "Не вдалося зберегти адресу. Спробуйте трохи пізніше.", (await menu(env, chatId)));
    }
  }
  const more = places.length < MAX_PLACES ? `\nЩе одну адресу можна додати кнопкою «${ADD[0]}».` : "";
  return sendMine(env, chatId, [place], isWhole(queue)
    ? `Готово! ${labelOf(place)}: надсилатиму загальний графік області щодня о 06:00 і 21:00 і всі зміни — одразу (нагадувань за 15 хв для всієї області немає).${more}`
    : `Готово! ${labelOf(place)}: надсилатиму графік щодня о 06:00 і 21:00, зміни — одразу, а за 15 хв до вимкнення й увімкнення світла — нагадування.${more}`,
    (await menu(env, chatId)));
}

async function onButton(query, env) {
  const chatId = query.message?.chat?.id;
  const data = query.data || "";
  const answer = (text, alert) => tg(env, "answerCallbackQuery", {
    callback_query_id: query.id, ...(text ? { text, show_alert: Boolean(alert) } : {}),
  });
  const edit = (text, keyboard) => tg(env, "editMessageText", {
    chat_id: chatId, message_id: query.message.message_id, text,
    ...(keyboard ? { reply_markup: keyboard } : {}),
  });
  if (chatId === undefined) return answer();
  const [kind, first, second] = data.split(":");

  if (kind === "a" && COMMANDS.has(`/${first}`)) {
    // Кнопка меню в групі — те саме, що відповідна команда
    await answer();
    return onMessage({ chat: query.message.chat, text: `/${first}` }, env);
  }
  if (kind === "dev") {
    if (!isAdmin(chatId)) return answer();
    if (first === "stats") {
      await answer();
      return send(env, chatId, await statsText(env));
    }
    if (first === "inbox") {
      await answer();
      return showInbox(env, chatId);
    }
    if (first === "exit") {
      await env.BOT_KV.delete("dev");
      await answer("Режим розробника вимкнено");
      return edit("🛠 Режим розробника вимкнено.\n\nПобажання тепер тихо складаються в пошту, зміни графіків — як у всіх. " +
        `Повернутися — кнопка «${DEV[0]}» або /dev.`);
    }
    return answer();
  }
  if (data === "x:fb") {
    if (query.message.chat.type !== "private") return answer("Напишіть боту в особисті повідомлення", true);
    if (!env.OWNER_ID) return answer("Зворотний зв'язок поки недоступний", true);
    await answer();
    return tg(env, "sendMessage", {
      chat_id: chatId, text: FEEDBACK_PROMPT,
      reply_markup: { force_reply: true, input_field_placeholder: "Ваше повідомлення" },
    });
  }
  if (data === "x:light") {
    await answer("Вмикаю… 🔌");
    if (!(await sendAsset(env, chatId, NO_LIGHT_FILE, { caption: "Спроба була хороша 😏" }))) {
      await send(env, chatId, "Спроба була хороша 😏 Світла немає 00:00–24:00.");
    }
    return;
  }
  if (data === "x:remind") {
    // Усі адреси разом: якщо хоч одна з нагадуваннями — вимикаємо всі, інакше вмикаємо всі
    const places = await getPlaces(env, chatId);
    if (!places.length) return answer();
    const own = places.filter(([queue]) => !isWhole(queue));
    if (!own.length) return answer();
    const quiet = !own.every(isQuiet);
    await savePlaces(env, chatId, places.map((place) => (isWhole(place[0]) ? place : setQuiet(place, quiet))));
    await answer(quiet ? "Нагадування вимкнено для всіх адрес" : "Нагадування увімкнено для всіх адрес");
    const view = placesView(await getPlaces(env, chatId));
    return edit(view.text, view.keyboard);
  }
  if (data === "x:add") {
    await answer();
    return askQueue(env, chatId, await getPlaces(env, chatId));
  }
  if (data === "x:stop") {
    await forget(env, chatId, "left");
    await answer("Вас відписано");
    await edit("Вас відписано від усіх адрес.");
    return send(env, chatId, "Щоб повернутися, оберіть область:", regionKeyboard("o", chatId));
  }
  if (kind === "o") {
    // Область обрано — показуємо її черги ("o:" — назад до областей)
    await answer();
    if (!REGIONS[first] || (REGIONS[first].beta && !isAdmin(chatId))) return edit("Оберіть область:", regionKeyboard("o", chatId));
    return edit(`${REGIONS[first].name} — оберіть чергу.\n\n${REGIONS[first].find}`, queueKeyboard(first));
  }
  if (kind === "l" && REGIONS[first] && (!REGIONS[first].beta || isAdmin(chatId))) {
    await answer();
    await edit(`Загальний графік: ${REGIONS[first].name}`);
    return sendGeneral(env, chatId, first, (await getPlaces(env, chatId)).length ? await menu(env, chatId) : regionKeyboard("o", chatId));
  }
  if ((kind === "q" || kind === "n") && CODES.includes(first) && !allowed(chatId, first)) return answer();
  if ((kind === "q" || kind === "n") && CODES.includes(first)) {
    const places = await getPlaces(env, chatId);
    const known = kind === "n" && places.some(([q, n]) => q === first && n === (second === "-" ? "" : PRESETS[Number(second)]));
    if (places.length >= MAX_PLACES && !known) {
      await answer(`Можна мати до ${MAX_PLACES} адрес`, true);
      return askQueue(env, chatId, places);
    }
  }
  if (kind === "q" && CODES.includes(first)) {
    // Черга обрана — питаємо назву
    await answer();
    return edit(`${labelOf([first, ""])}. Як назвати цю адресу?`, nameKeyboard(first));
  }
  if (kind === "n" && CODES.includes(first)) {
    if (second === "c") {
      await answer();
      await edit(`${labelOf([first, ""])}: напишіть назву у відповідь на наступне повідомлення.`);
      return ask(env, chatId, addPrompt(first));
    }
    const name = second === "-" ? "" : PRESETS[Number(second)];
    if (name === undefined) return answer();
    await answer(`Додано: ${labelOf([first, name])}`);
    await edit(`✅ ${labelOf([first, name])}`);
    return addPlace(env, chatId, first, name);
  }
  if ((kind === "r" || kind === "d" || kind === "m") && CODES.includes(second)) {
    const places = await getPlaces(env, chatId);
    const index = Number(first);
    if (places[index]?.[0] !== second) {
      await answer("Список адрес змінився. Відкрийте «⚙️ Мої адреси» ще раз.", true);
      return;
    }
    if (kind === "r") {
      await answer();
      return ask(env, chatId, renamePrompt(index, places[index]));
    }
    if (kind === "m") {
      // Нагадування лише для цієї адреси
      const quiet = !isQuiet(places[index]);
      places[index] = setQuiet(places[index], quiet);
      await savePlaces(env, chatId, places);
      await answer(`${places[index][1] || `Черга ${titleOf(second)}`}: нагадування ${quiet ? "вимкнено 🔕" : "увімкнено 🔔"}`);
      const view = placesView(places);
      return edit(view.text, view.keyboard);
    }
    const [removed] = places.splice(index, 1);
    await savePlaces(env, chatId, places);
    await answer(`Прибрано: ${labelOf(removed)}`);
    const view = placesView(places);
    return edit(view.text, view.keyboard);
  }
  return answer();
}

// ---------- зворотний зв'язок: людина → бот → власник (OWNER_ID) і назад ----------
// Нік власника ніде не показуємо. Не більше FEEDBACK_LIMIT повідомлень на добу від однієї людини.
const FEEDBACK_PROMPT = "✉️ Напишіть повідомлення розробнику у відповідь на це повідомлення (до 3 на добу).";
const FEEDBACK_LIMIT = 3;

async function onFeedback(env, message, typed, question) {
  const chat = message.chat;
  if (typed.startsWith("/") || BUTTON_COMMANDS.has(typed) || !env.OWNER_ID) return false;
  const owner = ownerId;

  // Власник відповідає на переслане повідомлення — надсилаємо відповідь людині
  const from = /· id (-?\d+):/.exec(question); // і з пересланого, і з пошти (там може стояти 🆕)
  if (isAdmin(chat.id) && from && /^(🆕 )?✉️ Повідомлення від/.test(question)) {
    const sent = await send(env, from[1], `✉️ Відповідь розробника:\n\n${typed.slice(0, 3500)}`);
    await send(env, chat.id, sent.ok ? "✅ Відповідь надіслано." : "Не вдалося надіслати: людина, мабуть, заблокувала бота.");
    return true;
  }
  if (!question.startsWith("✉️ Напишіть повідомлення розробнику") || chat.type !== "private") return false;

  const key = `fb:${chat.id}:${kyivDay()}`;
  const count = Number((await env.BOT_KV.get(key)) || 0);
  if (count >= FEEDBACK_LIMIT) {
    await send(env, chat.id, `Сьогодні вже надіслано ${FEEDBACK_LIMIT} повідомлення. Спробуйте завтра 🙏`, (await menu(env, chat.id)));
    return true;
  }
  await env.BOT_KV.put(key, String(count + 1), { expirationTtl: 2 * 86400 });
  const user = message.from || {};
  const letter = {
    who: [user.first_name, user.last_name].filter(Boolean).join(" ") || "без імені",
    username: user.username || "", id: String(chat.id), text: typed.slice(0, 3500), at: Date.now(),
  };
  // Пошта: новіші ключі йдуть першими; зберігаємо 60 днів
  await env.BOT_KV.put(`inbox:${String(9e12 - letter.at).padStart(13, "0")}:${chat.id}`, JSON.stringify(letter),
    { expirationTtl: 60 * 86400 });
  if (await env.BOT_KV.get("dev")) await sendAuto(env, owner, letterText(letter)); // режим розробника — одразу
  await send(env, chat.id, "✅ Надіслано розробнику. Дякуємо!", (await menu(env, chat.id)));
  return true;
}

const letterText = (letter) =>
  `✉️ Повідомлення від ${letter.who}${letter.username ? ` (@${letter.username})` : ""} · id ${letter.id}:\n\n${letter.text}` +
  `\n\n🕓 ${kyivTime(letter.at)} · ↩️ Щоб відповісти, напишіть відповідь на це повідомлення.`;

// ---------- режим розробника (лише власник) ----------

const inboxKeys = async (env) => (await listAll(env, "inbox:")).map((key) => key.name); // новіші першими
const letterAt = (key) => 9e12 - Number(key.split(":")[1]);

async function unreadCount(env, keys) {
  const seen = Number((await env.BOT_KV.get("inbox-seen")) || 0);
  return keys.filter((key) => letterAt(key) > seen).length;
}

async function devPanel(env, justEntered = false) {
  const keys = await inboxKeys(env);
  const fresh = await unreadCount(env, keys);
  // Пробний запуск Франківська: чи віддає be-svitlo.oe.if.ua дані серверам Cloudflare
  const frankivsk = JSON.parse((await env.BOT_KV.get("frankivsk")) || "null");
  const ifLine = frankivsk
    ? `🏔 Франківськ: дані є (${Object.keys(frankivsk.days).sort().map((d) => `${d.slice(8)}.${d.slice(5, 7)}`).join(", ")}), оновлено обленерго ${frankivsk.updated}`
    : "🏔 Франківськ: даних ще немає — зачекайте 2–3 хв після деплою; якщо не з'являться, сервер обленерго не пускає Cloudflare";
  const te = JSON.parse((await env.BOT_KV.get("ternopil")) || "null");
  const teLine = !te ? "🧪 Тернопіль: ще не починали — зачекайте 2–3 хв після деплою"
    : te.error && !Object.keys(te.addr || {}).length ? `🧪 Тернопіль: сервер обленерго не відповідає Cloudflare (${te.error})`
    : `🧪 Тернопіль: адрес підчерг ${Object.keys(te.addr || {}).length}/12` +
      (Object.keys(te.days || {}).length ? `, дані є (${Object.keys(te.days).sort().map((d) => `${d.slice(8)}.${d.slice(5, 7)}`).join(", ")}), оновлено ${te.updated}` : ", графіка ще немає") +
      (te.done ? "" : " · шукаю адреси…");
  return {
    text: (justEntered ? "🛠 Режим розробника увімкнено.\n\n" : "🛠 Режим розробника\n\n") +
      "• Усі зміни графіків (обидві області, усі черги) приходять сюди.\n" +
      "• Побажання людей — одразу, щойно хтось напише.\n\n" +
      `📬 Побажань: ${keys.length}${fresh ? `, нових ${fresh}` : ""}\n${ifLine}\n${teLine}`,
    keyboard: { inline_keyboard: [
      [{ text: "📈 Статистика", callback_data: "dev:stats" }],
      [{ text: `📬 Пошта побажань${fresh ? ` (${fresh})` : ""}`, callback_data: "dev:inbox" }],
      [{ text: "🚪 Вийти з режиму розробника", callback_data: "dev:exit" }],
    ] },
  };
}

const INBOX_SHOW = 5;
async function showInbox(env, chatId) {
  const keys = await inboxKeys(env);
  const fresh = await unreadCount(env, keys);
  if (!keys.length) return send(env, chatId, "📬 Пошта побажань порожня.");
  await send(env, chatId, `📬 Пошта побажань: усього ${keys.length}, нових ${fresh}. ` +
    `Нижче — останні ${Math.min(INBOX_SHOW, keys.length)}, новіші першими. Щоб відповісти, відповідайте на потрібне.`);
  for (const key of keys.slice(0, INBOX_SHOW)) {
    const letter = JSON.parse((await env.BOT_KV.get(key)) || "null");
    if (letter) await send(env, chatId, (letterAt(key) > Number((await env.BOT_KV.get("inbox-seen")) || 0) ? "🆕 " : "") + letterText(letter));
  }
  await env.BOT_KV.put("inbox-seen", String(Date.now()));
}

// Зміни графіка для власника в режимі розробника: усі черги обох областей
async function notifyDev(env, before, after) {
  if (!ownerId || !(await env.BOT_KV.get("dev"))) return;
  const today = kyivDay();
  const view = (row) => (row ? offRanges(row).join(", ") || "без відключень" : "—");
  const parts = [];
  let picture = null; // оригінальна картинка обленерго, якщо змінилася Волинь
  for (const [day, label] of [[today, "на сьогодні"], [addDays(today, 1), "на завтра"]]) {
    const date = `${day.slice(8)}.${day.slice(5, 7)}`;
    const pairs = [
      ["v", gridFor(before, day, Date.now()), gridFor(after, day, Date.now())],
      ["r", before.rivne?.days?.[day], after.rivne?.days?.[day]],
    ];
    for (const [code, old, now] of pairs) {
      if (!now) continue;
      const queues = QUEUES.filter((queue) => regionOf(queue) === code && now[queue]);
      const lines = old
        ? queues.filter((q) => old[q] !== now[q]).map((q) => `${bare(q)}: ${view(old[q])} → ${view(now[q])}`)
        : queues.map((q) => `${bare(q)}: ${view(now[q])}`);
      if (!lines.length) continue;
      parts.push(`${old ? "🔁 Зміни" : "🆕 Опубліковано"} · ${REGIONS[code].name}, ${label} (${date}):\n${lines.join("\n")}`);
      if (code === "v") {
        const item = [after[TODAY], after[TOMORROW]].find((option) => option?.grid === now);
        if (item?.value) picture = SITE_API + item.value;
      }
    }
  }
  if (!parts.length) return;
  const text = `🛠 Графіки змінилися\n\n${parts.join("\n\n")}`;
  if (picture && text.length <= 1024) {
    // Telegram сам бере картинку із сайту обленерго; не вийшло — надсилаємо текстом
    const sent = await tg(env, "sendPhoto", {
      chat_id: ownerId, photo: picture, caption: text, ...(quietNow() ? { disable_notification: true } : {}),
    });
    if (sent.ok) return;
  }
  await sendAuto(env, ownerId, picture ? `${text}\n\n🖼 ${picture}` : text);
}

// Відповідь на питання про назву. true — повідомлення оброблено.
async function onNameReply(env, chat, typed, question) {
  if (typed.startsWith("/") || BUTTON_COMMANDS.has(typed)) return false;
  // Без назви області — питання, надіслані до появи Рівного
  const adding = question.match(/адресу з чергою (\d\.\d|«усі черги»)(?: \(([^)]+)\))?\?/);
  const renaming = question.match(/адреси №(\d) \((?:([^,()]+), )?черга (\d\.\d|\*)\)/);
  if (!adding && !renaming) return false;
  const number = (text) => (/^\d\.\d$/.test(text) ? text : "*"); // «усі черги» → "*"
  const queue = adding
    ? codeByName(adding[2]) + number(adding[1])
    : codeByName(renaming[2]) + number(renaming[3]);
  const name = cleanName(typed);
  if (!name) {
    await send(env, chat.id, "Назва порожня. Спробуйте ще раз.", (await menu(env, chat.id)));
    return true;
  }
  if (adding) {
    await addPlace(env, chat.id, queue, name);
    return true;
  }
  const places = await getPlaces(env, chat.id);
  const index = Number(renaming[1]) - 1;
  if (places[index]?.[0] !== queue) {
    await send(env, chat.id, "Список адрес змінився. Відкрийте «⚙️ Мої адреси» ще раз.", (await menu(env, chat.id)));
    return true;
  }
  places[index] = setQuiet([queue, name], isQuiet(places[index]));
  await savePlaces(env, chat.id, places);
  const done = `✅ Тепер це «${labelOf(places[index])}».`;
  if (isCat(name)) {
    if (await sendAsset(env, chat.id, CAT_FILE, { caption: `${done} Мур! 🐱`, reply_markup: await menu(env, chat.id) })) return true;
  }
  await send(env, chat.id, done, (await menu(env, chat.id)));
  return true;
}

async function onMessage(message, env) {
  const chat = message.chat;
  if (message.migrate_to_chat_id) {
    // Група стала супергрупою й отримала новий id
    const places = await getPlaces(env, chat.id);
    if (places.length) {
      await savePlaces(env, message.migrate_to_chat_id, places);
      await env.BOT_KV.delete(`sub:${chat.id}`);
    }
    return;
  }
  const typed = (message.text || "").trim();
  if (!typed) return;

  const question = message.reply_to_message;
  if (question?.from?.is_bot && question.text && (await onNameReply(env, chat, typed, question.text))) return;
  if (question?.from?.is_bot && question.text && (await onFeedback(env, message, typed, question.text))) return;

  const text = BUTTON_COMMANDS.get(typed) || typed;
  const [rawCommand, addressee] = text.split(/\s+/)[0].split("@");
  const command = rawCommand.toLowerCase();

  if (chat.type === "group" || chat.type === "supergroup") {
    // У групі — лише власні команди, без відповідей на переписку сусідів
    if (!COMMANDS.has(command)) return;
    if (addressee) {
      botUsername = botUsername || (await tg(env, "getMe", {})).result?.username;
      if (botUsername && addressee.toLowerCase() !== botUsername.toLowerCase()) return;
    }
  }

  if (command === "/dev" && chat.type === "private" && isAdmin(chat.id)) {
    // Вхід у режим розробника — лише з Telegram власника
    await env.BOT_KV.put("dev", "1");
    const panel = await devPanel(env, true);
    return send(env, chat.id, panel.text, panel.keyboard);
  }
  if (command === "/stats" && chat.type === "private") {
    // Лише для власника: його chat id у змінній OWNER_ID (Cloudflare → Settings → Variables)
    if (!env.OWNER_ID) {
      return send(env, chat.id, `Щоб бачити статистику, додайте в Cloudflare змінну OWNER_ID зі значенням ${chat.id} і натисніть Deploy.`);
    }
    if (isAdmin(chat.id)) return send(env, chat.id, await statsText(env));
  }

  const places = await getPlaces(env, chat.id);
  if (command === "/all") {
    const regions = [...new Set(places.map(([queue]) => regionOf(queue)))];
    return regions.length === 1
      ? sendGeneral(env, chat.id, regions[0], (await menu(env, chat.id)))
      : send(env, chat.id, "Для якої області показати загальний графік?", regionKeyboard("l", chat.id));
  }
  if (command === "/info" || command === "/help") {
    const info = infoMessage(env);
    return send(env, chat.id, info.text, info.keyboard);
  }
  if (command === "/hide") {
    await setHidden(env, chat.id, true);
    return send(env, chat.id, "🙈 Кнопки сховано. Повернути — команда /menu (або кнопка «Меню» біля поля вводу).",
      Number(chat.id) < 0 ? undefined : { remove_keyboard: true });
  }
  if (command === "/menu") {
    await setHidden(env, chat.id, false);
    return places.length
      ? send(env, chat.id, "Кнопки повернуто 👇", menuFor(chat.id))
      : send(env, chat.id, "Оберіть свою область:", regionKeyboard("o", chat.id));
  }
  if (command === "/start") {
    if (places.length) {
      await setHidden(env, chat.id, false);
      return send(env, chat.id,
        "👋 Привіт! Ваші адреси:\n" + places.map(labelOf).join("\n") +
        "\n\nСкористайтеся кнопками нижче 👇 Що я вмію — у «ℹ️ Інфо».",
        (await menu(env, chat.id)));
    }
    return send(env, chat.id, WELCOME, regionKeyboard("o", chat.id));
  }
  if (command === "/add") return askQueue(env, chat.id, places);
  if (command === "/adresy" || command === "/cherga" || command === "/queue") {
    if (!places.length) return send(env, chat.id, "Оберіть свою область:", regionKeyboard("o", chat.id));
    const view = placesView(places);
    return send(env, chat.id, view.text, view.keyboard);
  }
  if (command === "/stop") {
    if (places.length) await forget(env, chat.id, "left");
    return send(env, chat.id, places.length
      ? "Вас відписано від усіх адрес. Щоб повернутися, оберіть область:"
      : "Ви й так не підписані. Щоб підписатися, оберіть область:", regionKeyboard("o", chat.id));
  }
  if (command === "/now" || command === "/status") {
    return places.length
      ? sendMine(env, chat.id, places, "📊 Ваш графік", await menu(env, chat.id))
      : send(env, chat.id, "Ви ще не обрали чергу. Оберіть область:", regionKeyboard("o", chat.id));
  }
  return places.length
    ? send(env, chat.id, "Скористайтеся кнопками нижче 👇", (await menu(env, chat.id)))
    : send(env, chat.id, "Оберіть свою область:", regionKeyboard("o", chat.id));
}

// ---------- графік ----------

function offRanges(row) {
  const time = (slot) => `${String(slot >> 1).padStart(2, "0")}:${slot % 2 ? "30" : "00"}`;
  const ranges = [];
  for (let slot = 0; slot < row.length; ) {
    if (row[slot] !== "1") { slot++; continue; }
    let end = slot;
    while (end < row.length && row[end] === "1") end++;
    ranges.push(`${time(slot)}–${time(end)}`);
    slot = end;
  }
  return ranges;
}

// Рядки черги: [день, 48 півгодин або undefined, що писати без графіка]
function rowsOf(options, queue) {
  const byDay = { r: options.rivne, i: options.frankivsk, t: options.ternopil }[regionOf(queue)];
  const [today, tomorrow] = byDay
    ? [0, 1].map((offset) => byDay.days?.[kyivDate(offset)])
    : [TODAY, TOMORROW].map((key) => options[key]?.grid);
  return [["Сьогодні", today?.[queue], "немає даних"], ["Завтра", tomorrow?.[queue], "графіка ще немає (очікується)"]];
}

function scheduleLines(options, queue) {
  return rowsOf(options, queue).map(([name, row, empty]) => {
    if (!row) return `${name}: ${empty}`;
    const hours = offRanges(row);
    return `${name}: ` + (hours.length ? `без світла ${hours.join(", ")}` : "відключень немає ✅");
  });
}

// Дата за Києвом: "2026-12-15"; offset — скільки днів додати
function kyivDate(offset = 0) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Kiev", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date(Date.now() + offset * 86400000));
}

// Картинки черги на сьогодні й завтра. Беремо лише ті, що збігаються з чинним
// графіком: якщо новий графік ще не розібрали, застарілої картинки не показуємо.
async function queueCards(env, queue, options) {
  const rows = new Set(rowsOf(options, queue).map(([, row]) => row).filter(Boolean));
  const cards = [];
  for (const [offset, when] of [[0, "сьогодні"], [1, "завтра"]]) {
    const { value, metadata } = await env.BOT_KV.getWithMetadata(`card:${kyivDate(offset)}:${queue}`, "arrayBuffer");
    if (value && metadata && rows.has(metadata.row)) cards.push({ png: value, when });
  }
  return cards;
}

// «Мій графік»: черги — як завжди, «уся область» — загальним графіком області
async function sendMine(env, chatId, places, intro, keyboard) {
  const own = places.filter(([queue]) => !isWhole(queue));
  const regions = [...new Set(places.filter(([queue]) => isWhole(queue)).map(([queue]) => regionOf(queue)))];
  if (!regions.length) return sendSchedule(env, chatId, places, intro, keyboard);
  if (own.length) await sendSchedule(env, chatId, own, intro, undefined);
  else if (intro) await send(env, chatId, intro);
  let last;
  for (const [i, region] of regions.entries()) last = await sendGeneral(env, chatId, region, i === regions.length - 1 ? keyboard : undefined);
  return last;
}

// Графік адрес: картинки (одна — з підписом, кілька — альбомом) і текст; без картинок — лише текст
async function sendSchedule(env, chatId, places, intro, keyboard) {
  const options = await loadOptions(env);
  const groups = byQueue(places);
  const sections = [...groups].map(([queue, names]) =>
    `${headerOf(queue, names)}\n${names.every((n) => n && isCat(n)) ? CAT_TEXT : scheduleLines(options, queue).join("\n")}`);
  const text = [intro, ...sections].filter(Boolean).join("\n\n");

  let cards = [];
  try {
    for (const [queue, names] of groups) {
      const short = names.filter(Boolean).join(", ") || `Черга ${titleOf(queue)}`;
      if (names.every((name) => name && isCat(name))) {
        cards.push({ ...(await loadAsset(env, CAT_FILE)), caption: `${short} · мур 🐱` });
        continue;
      }
      for (const card of await queueCards(env, queue, options)) cards.push({ ...card, caption: `${short} · ${card.when}` });
    }
  } catch (err) {
    console.error("cards failed:", err && err.message);
    cards = [];
  }
  cards = cards.slice(0, 10); // більше в альбом Telegram не бере

  const caption = text;
  if (cards.length === 1) {
    const fits = caption.length <= 1000;
    const fields = { chat_id: String(chatId), ...(fits ? { caption, reply_markup: keyboard } : { caption: cards[0].caption }) };
    const card = cards[0];
    const sent = card.asset
      ? { ok: await sendAsset(env, chatId, card.asset, fields) }
      : await tgForm(env, "sendPhoto", fields, { photo: card.png });
    if (sent.ok && fits) return sent;
  } else if (cards.length > 1) {
    const media = cards.map((card, i) => ({ type: "photo", media: card.id || `attach://card${i}`, caption: card.caption }));
    const files = Object.fromEntries(cards.flatMap((card, i) =>
      card.id ? [] : [[`card${i}`, card.png || card.file]]));
    let sent = await tgForm(env, "sendMediaGroup", { chat_id: String(chatId), media }, files);
    if (!sent.ok && cards.some((card) => card.id)) {
      // Збережений file_id котика застарів — беремо файл заново
      for (const card of cards) if (card.id) Object.assign(card, await loadAsset(env, card.asset, true), { id: undefined });
      const retry = cards.map((card, i) => ({ type: "photo", media: `attach://card${i}`, caption: card.caption }));
      sent = await tgForm(env, "sendMediaGroup", { chat_id: String(chatId), media: retry },
        Object.fromEntries(cards.map((card, i) => [`card${i}`, card.png || card.file])));
    }
    if (sent.ok) for (const [i, card] of cards.entries()) await rememberAsset(env, card, sent.result?.[i]);
  }
  return send(env, chatId, text, keyboard);
}

const allHours = (grid, prefix) => NUMBERS.map((n) => {
  const hours = offRanges(grid[prefix + n] || "");
  return `• ${n}: ${hours.length ? hours.join(", ") : "без відключень"}`;
});

// Загальний графік Рівного: на сайті таблиця, тож картинку малює GitHub
const sendGeneralRivne = (env, chatId, options, keyboard) =>
  sendGeneralDays(env, chatId, "r", options.rivne, "Рівненська область", keyboard);

// Загальний графік області з даними по днях (Рівне, Франківськ): картинка від GitHub + години текстом
async function sendGeneralDays(env, chatId, code, data, area, keyboard, footer = "") {
  const days = [];
  for (const [offset, title] of [[0, `☀️ ${area}, графік на сьогодні`], [1, `🌙 ${area}, графік на завтра`]]) {
    const grid = data?.days?.[kyivDate(offset)];
    if (!grid) continue;
    const { value, metadata } = await env.BOT_KV.getWithMetadata(`card:${kyivDate(offset)}:${code}`, "arrayBuffer");
    const fresh = value && metadata?.row === NUMBERS.map((n) => grid[`${code}${n}`]).join("");
    days.push({ title, text: `${title}:\n${allHours(grid, code).join("\n")}`, png: fresh ? value : null });
  }
  if (!days.length) return send(env, chatId, `Графіка (${area}) поки немає.`, keyboard);
  const text = days.map((day) => day.text).join("\n\n") + footer;
  const pictures = days.filter((day) => day.png);
  if (days.length === 1 && pictures.length === 1 && text.length <= 1000) {
    const sent = await tgForm(env, "sendPhoto", { chat_id: String(chatId), caption: text, reply_markup: keyboard },
      { photo: pictures[0].png });
    if (sent.ok) return sent;
  } else if (pictures.length === 1) {
    await tgForm(env, "sendPhoto", { chat_id: String(chatId), caption: pictures[0].title }, { photo: pictures[0].png });
  } else if (pictures.length > 1) {
    await tgForm(env, "sendMediaGroup", {
      chat_id: String(chatId),
      media: pictures.map((day, i) => ({ type: "photo", media: `attach://day${i}`, caption: day.title })),
    }, Object.fromEntries(pictures.map((day, i) => [`day${i}`, day.png])));
  }
  return send(env, chatId, text, keyboard);
}

// Загальний графік: офіційна картинка з сайту (сьогодні й завтра) і години всіх черг текстом
async function sendGeneral(env, chatId, region, keyboard) {
  const options = await loadOptions(env);
  if (region === "r") return sendGeneralRivne(env, chatId, options, keyboard);
  if (REGIONS[region]?.key) {
    const data = options[REGIONS[region].key];
    return sendGeneralDays(env, chatId, region, data, REGIONS[region].area, keyboard,
      `\n\n${REGIONS[region].beta ? "🧪 Бета · о" : "🕓 О"}новлено обленерго ${data?.updated || "—"}` +
      (region === "t" ? `\nℹ️ Загального графіка Тернопільобленерго не публікує — бот збирає його з адрес кожної підчерги${data?.addr ? ` (знайдено ${Object.keys(data.addr).length} з 12)` : ""}.` : ""));
  }
  const days = [[TODAY, "☀️ Волинська область, графік на сьогодні"], [TOMORROW, "🌙 Волинська область, графік на завтра"]]
    .filter(([key]) => options[key]?.value)
    .map(([key, title]) => {
      const grid = options[key].grid;
      const lines = grid ? allHours(grid, "") : ["Години дивіться на картинці."];
      const value = options[key].value;
      return { title, text: `${title}:\n${lines.join("\n")}`,
               photo: /^https?:\/\//.test(value) ? value : SITE_API + value };
    });
  if (!days.length) return send(env, chatId, "Графіка поки немає. Напишу, щойно зʼявиться.", keyboard);

  const text = days.map((day) => day.text).join("\n\n");
  if (days.length === 1 && text.length <= 1000) {
    const sent = await tg(env, "sendPhoto", { chat_id: chatId, photo: days[0].photo, caption: text, reply_markup: keyboard });
    if (sent.ok) return sent;
  } else if (days.length > 1) {
    await tg(env, "sendMediaGroup", {
      chat_id: chatId,
      media: days.map((day) => ({ type: "photo", media: day.photo, caption: day.title })),
    });
  }
  return send(env, chatId, text, keyboard);
}

// ---------- нагадування за 15 хв ----------

const REMIND_BEFORE = 15; // хв до вимкнення чи увімкнення
// Безкоштовний Cloudflare дозволяє до 50 зовнішніх запитів за один запуск, тому надсилаємо
// частинами: перші 40 людей — за 15 хв, наступні 40 — за 14 хв і так далі (до 400 людей).
const REMIND_BATCH = 40;
const REMIND_BATCHES = 10;
// Нічна тиша 23:00–07:00 (київський час): уночі нагадувань немає. Нічні зміни графіка
// надсилаємо заздалегідь, разом із нагадуванням о 22:45, а те, що мало б прийти о 06:45, — о 07:00.
const QUIET_FROM = 23, QUIET_TO = 7;

const addDays = (day, count) => new Date(Date.parse(day) + count * 86400000).toISOString().slice(0, 10);

const KYIV_PARTS = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Europe/Kiev", hourCycle: "h23",
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
});
const kyivParts = (ms) => Object.fromEntries(KYIV_PARTS.formatToParts(new Date(ms)).map((p) => [p.type, p.value]));

function kyivMoment(ms) {
  const parts = kyivParts(ms);
  return { day: `${parts.year}-${parts.month}-${parts.day}`, slot: Number(parts.hour) * 2 + (parts.minute >= "30" ? 1 : 0) };
}

// Графік саме на потрібний день; якщо його немає або він застарів — null, тоді не нагадуємо
function gridFor(options, day, now) {
  const published = (item) => {
    if (!item?.grid) return null;
    // Справжній час завантаження — у назві картинки (PHP uniqid), як і в check.py
    const uid = /\/([0-9a-f]{8})[0-9a-f]{5}_/.exec(item.value || "");
    if (uid) return kyivMoment(parseInt(uid[1], 16) * 1000).day;
    const at = Date.parse(item.date || "");
    if (Number.isNaN(at)) return null;
    // Сайт інколи підписує київський час як UTC — «майбутнього» не буває
    return at > now + 300_000 ? item.date.slice(0, 10) : kyivMoment(at).day;
  };
  // На який день графік: check.py записує це в "day" (опівночі сайт переносить учорашню картинку
  // «на завтра» в «на сьогодні», і за часом завантаження день уже не визначити)
  const target = (item, shift) => (!item?.grid ? null : item.day || (published(item) && addDays(published(item), shift)));
  if (target(options[TODAY], 0) === day) return options[TODAY].grid;
  if (target(options[TOMORROW], 1) === day) return options[TOMORROW].grid;
  return null;
}

const slotTime = (slot) =>
  slot === 48 ? "24:00" : `${String((slot % 48) >> 1).padStart(2, "0")}:${slot % 2 ? "30" : "00"}`;

// Графік черги на 4 дні поспіль (учора, сьогодні, завтра, післязавтра) одним рядком по 48 півгодин;
// невідомий день — "?". Півгодина slot сьогоднішнього дня має номер 48 + slot.
const DAY0 = 48;
const hhmm = (i) => slotTime((i - DAY0) % 48);

// "1" — о цій півгодині вимикають світло, "0" — вмикають, null — змін немає або графік невідомий
function changeAt(line, i) {
  const [was, now] = [line[i - 1], line[i]];
  return was && now && was !== "?" && now !== "?" && was !== now ? now : null;
}

function offUntil(line, i) {
  let end = i;
  while (line[end] === "1") end++;
  return line[end] === "0" ? `Без світла: ${hhmm(i)}–${slotTime(end - DAY0 === 48 ? 48 : (end - DAY0) % 48)}` : `Без світла з ${hhmm(i)}`;
}

function nextOff(line, i) {
  const next = line.indexOf("1", i);
  if (next < 0 || line.slice(i, next).includes("?")) return "";
  return `, наступне відключення ${next - DAY0 >= 48 ? "завтра " : ""}о ${hhmm(next)}`;
}

// Звичайне нагадування: «через N хв»
function soonText(queue, line, i, minutes) {
  const kind = changeAt(line, i);
  if (kind === "1") return `⚠️ Через ${minutes} хв за графіком вимкнуть світло, черга ${titleOf(queue)}\n${offUntil(line, i)}`;
  if (kind === "0") return `💡 Через ${minutes} хв за графіком увімкнуть світло, черга ${titleOf(queue)}\nУвімкнення о ${hhmm(i)}${nextOff(line, i)}`;
  return null;
}

// Подія о 07:00: нагадування о 06:45 припало на тишу, тож надсилаємо рівно о 07:00
function morningText(queue, line, i) {
  const kind = changeAt(line, i);
  const note = "\n🌅 Нагадування перенесено з 06:45 на 07:00 (нічна тиша)";
  if (kind === "1") return `⚠️ О ${hhmm(i)} за графіком вимикають світло, черга ${titleOf(queue)}\n${offUntil(line, i)}${note}`;
  if (kind === "0") return `💡 О ${hhmm(i)} за графіком вмикають світло, черга ${titleOf(queue)}${nextOff(line, i).replace(/^, н/, "\nН")}${note}`;
  return null;
}

// О 22:45: усі зміни з 23:30 до 06:30, про які вночі не нагадуватимемо
function nightText(queue, line, from) {
  const items = [];
  for (let i = from; i < DAY0 + 48 + QUIET_TO * 2; i++) {
    const kind = changeAt(line, i);
    if (kind === "1") items.push(`• ${hhmm(i)} — вимкнуть світло`);
    if (kind === "0") items.push(`• ${hhmm(i)} — увімкнуть світло`);
  }
  return items.length
    ? `🌙 Уночі за графіком, черга ${titleOf(queue)}:\n${items.join("\n")}\n(з 23:00 до 07:00 нагадувань немає, тому повідомляю заздалегідь)`
    : null;
}

// Яку хвилю нагадувань надсилати зараз. Хвиля йде частинами по REMIND_BATCH людей, по одній на хвилину.
function waveOf(ms) {
  const minute = new Date(ms).getUTCMinutes(); // хвилини в Києві ті самі, що й за UTC
  const now = kyivMoment(ms);
  if (now.slot === QUIET_TO * 2 && minute < REMIND_BATCHES) {
    return { batch: minute, day: now.day, slot: now.slot, morning: true }; // 07:00–07:09
  }
  const batch = (minute + REMIND_BEFORE) % 30; // звичайні хвилі починаються о :15 і :45
  if (batch >= REMIND_BATCHES) return null;
  const hour = kyivMoment(ms - batch * 60000).slot >> 1;
  if (hour >= QUIET_FROM || hour < QUIET_TO) return null; // ніч: усе вже сказано о 22:45 або буде о 07:00
  const minutes = REMIND_BEFORE - batch;
  const event = kyivMoment(ms + minutes * 60000);
  return { batch, day: event.day, slot: event.slot, minutes, night: event.slot === QUIET_FROM * 2 };
}

async function remind(event, env) {
  const wave = waveOf(event.scheduledTime);
  if (!wave) return;
  const { batch, day } = wave;

  const options = await loadOptions(env);
  // Графіки обох областей разом: номери черг не збігаються завдяки префіксу
  const days = [-1, 0, 1, 2].map((shift) => {
    const date = addDays(day, shift);
    return { ...gridFor(options, date, event.scheduledTime), ...options.rivne?.days?.[date],
      ...options.frankivsk?.days?.[date], ...options.ternopil?.days?.[date] };
  });
  const i = DAY0 + wave.slot;
  const texts = new Map();
  for (const queue of QUEUES) {
    const line = days.map((grid) => (grid[queue]?.length === 48 ? grid[queue] : "?".repeat(48))).join("");
    const text = [
      wave.morning ? morningText(queue, line, i) : soonText(queue, line, i, wave.minutes),
      wave.night ? nightText(queue, line, i + 1) : null,
    ].filter(Boolean).join("\n\n");
    if (text) texts.set(queue, text);
  }
  if (!texts.size) return;

  // Адресатів хвилі рахуємо один раз (перша частина) і кладемо в KV на 15 хв: наступні 9 частин
  // беруть список звідти, а не перелічують усіх підписників щохвилини (ліміт переліків KV — 1000/добу)
  const waveId = `${day}:${wave.slot}:${wave.morning ? "m" : wave.night ? "n" : "s"}`;
  let letters = null;
  if (batch > 0) {
    const cached = JSON.parse((await env.BOT_KV.get("wave")) || "null");
    if (cached?.id === waveId) letters = cached.letters;
  }
  if (!letters) {
    letters = await waveLetters(env, texts);
    if (batch === 0) {
      // Якщо всі вмістилися в першу частину, решті частин нічого робити — зберігаємо порожній список
      // Не вдалося зберегти — не страшно: наступні частини перелічать підписників самі
      await env.BOT_KV.put("wave", JSON.stringify({ id: waveId, letters: letters.length > REMIND_BATCH ? letters : [] }),
        { expirationTtl: 900 }).catch((err) => console.error("wave cache failed:", err && err.message));
    }
  }
  const part = letters.slice(batch * REMIND_BATCH, (batch + 1) * REMIND_BATCH);
  await Promise.all(part.map(async ([chatId, groups]) => {
    try {
      const sent = await sendAuto(env, chatId, letterOf(groups, texts));
      if (sent.error_code === 403) await forget(env, chatId, "blocked"); // бота заблокували
    } catch (err) {
      console.error("reminder failed:", err && err.message);
    }
  }));
  return part.length;
}

// Кому надіслати в цій хвилі: [[chat_id, [[черга, [назви]], ...]], ...]; адреси з 🔕 пропускаємо.
// Текст тут не складаємо: у кожній частині хвилі він свій («через 15 хв», «через 14 хв»…)
async function waveLetters(env, texts) {
  const letters = [];
  for (const [chatId, all] of Object.entries(await listSubs(env))) {
    const groups = [...byQueue(all.filter((place) => !isQuiet(place)))].filter(([queue]) => texts.has(queue));
    if (groups.length) letters.push([chatId, groups]);
  }
  return letters;
}

const letterOf = (groups, texts) => groups
  .map(([queue, names]) => names.every((name) => name && isCat(name))
    ? `🐱 ${names.join(", ")}: ${CAT_TEXT}`
    : [names.filter(Boolean).join(", "), texts.get(queue)].filter(Boolean).join("\n"))
  .join("\n\n");

// Чи час щоденного графіка. Повторюємо пів години, доки GitHub не підтвердить розсилку.
async function digestDue(event, env) {
  const parts = kyivParts(event.scheduledTime);
  const name = { "06": "morning", "21": "evening" }[parts.hour];
  if (!name || Number(parts.minute) >= 30) return false;
  const done = JSON.parse((await env.BOT_KV.get("digest")) || "{}");
  return done[name] !== `${parts.year}-${parts.month}-${parts.day}`;
}

// Сторінка Рівнеобленерго; якщо на ній немає таблиці графіка — помилка
async function rivnePage() {
  const response = await fetch(RIVNE_PAGE, { headers: { "User-Agent": "Mozilla/5.0 (volyn-outage-bot)" } });
  if (!response.ok) throw new Error(`Rivne page ${response.status}`);
  const html = await response.text();
  rivneTable(html);
  return html;
}

function rivneTable(html) {
  const anchor = html.indexOf("Підчерга");
  const start = html.lastIndexOf("<table", Math.max(anchor, 0));
  const end = html.indexOf("</table>", Math.max(anchor, 0));
  if (anchor < 0 || start < 0 || end < 0) throw new Error("Rivne page has no schedule");
  return html.slice(start, end);
}

// Відбиток таблиці. Так само рахує rivne.py (fingerprint) — міняти разом
async function rivneMark(html) {
  const text = rivneTable(html).replace(/<[^>]*>/g, " ").replace(/[ \t\r\n]+/g, " ").replace(/^ +| +$/g, "");
  return (await sha256(text)).slice(0, 16);
}

// Чи змінилася таблиця Рівного. Поки GitHub жодного разу її не прочитав, не турбуємо його
async function rivneChanged(event, schedule) {
  const minute = new Date(event.scheduledTime).getUTCMinutes();
  if (minute % RIVNE_EVERY) return false;
  const known = schedule.rivne;
  if (!known?.mark) return false;
  try {
    return (await rivneMark(await rivnePage())) !== known.mark;
  } catch (err) {
    console.error("Rivne check failed:", err && err.message);
    return minute % FALLBACK_EVERY === 0; // доручаємо перевірку GitHub
  }
}

// Повертає true, якщо запустили GitHub. second — повторний погляд посеред хвилини: лише Волинь
async function checkSchedule(event, env, second = false) {
  let needRun;
  let known = {};
  try {
    known = JSON.parse((await env.BOT_KV.get("schedule")) || "{}");
    const stamps = await Promise.all([TODAY, TOMORROW].map(async (key) => {
      const response = await fetch(SCHEDULE_API + key, { headers: { Accept: "application/ld+json" } });
      if (!response.ok) throw new Error(`schedule API ${response.status}`);
      const item = (await response.json())["hydra:member"]?.[0];
      const live = item?.value ? `${item.value}|${item.date}` : "";
      const saved = known[key]?.value ? `${known[key].value}|${known[key].date}` : "";
      return live !== saved;
    }));
    needRun = stamps.some(Boolean);
  } catch (err) {
    // Не змогли перевірити самі (сайт буває недоступний з Cloudflare) — раз на 3 хв доручаємо це GitHub,
    // інакше новий графік чекав би до 15–30 хв
    console.error("schedule check failed:", err && err.message);
    if (second) return false;
    needRun = new Date(event.scheduledTime).getUTCMinutes() % FALLBACK_EVERY === 0;
  }
  if (second && !needRun) return false;
  if (!needRun && !(await rivneChanged(event, known)) && !(await digestDue(event, env))) return false;
  return startGitHub(env);
}

// Запустити GitHub Actions (не частіше ніж раз на DISPATCH_GAP)
async function startGitHub(env) {
  if (Date.now() - lastDispatch < DISPATCH_GAP) return false;
  const response = await fetch(
    `https://api.github.com/repos/${GITHUB_REPO}/actions/workflows/${GITHUB_WORKFLOW}/dispatches`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.GITHUB_TOKEN}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "volyn-outage-bot",
      },
      body: JSON.stringify({ ref: GITHUB_BRANCH }),
    }
  );
  if (!response.ok) throw new Error(`GitHub dispatch failed: ${response.status}`);
  lastDispatch = Date.now();
  console.log("GitHub Actions started");
  return true;
}

async function sha256(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const webhookSecret = (key) => sha256(`telegram:${key}`);
