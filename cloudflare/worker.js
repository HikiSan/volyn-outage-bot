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
const VERSION = "Волинь і Рівне, нагадування за 15 хв";

const NUMBERS = [1, 2, 3, 4, 5, 6].flatMap((n) => [`${n}.1`, `${n}.2`]);
// Області: код для кнопок → назва, префікс черги, підказка, де дізнатися чергу
const REGIONS = {
  v: { name: "Волинська", prefix: "", find: "Свою чергу можна дізнатися за адресою на сайті Волиньобленерго або з квитанції." },
  r: { name: "Рівненська", prefix: "r", find: `Свою чергу можна дізнатися у списках на сайті Рівнеобленерго: ${RIVNE_PAGE}` },
};
const QUEUES = Object.values(REGIONS).flatMap(({ prefix }) => NUMBERS.map((n) => prefix + n));
const regionOf = (queue) => (queue.startsWith("r") ? "r" : "v");
const bare = (queue) => queue.replace(/^r/, "");
const titleOf = (queue) => `${bare(queue)} (${REGIONS[regionOf(queue)].name})`;
const MAX_PLACES = 4;
const NAME_LIMIT = 24;
const PRESETS = ["🏠 Дім", "💼 Робота", "👪 Батьки"];
const LEGACY_NAME = PRESETS[0]; // так називаємо чергу, обрану до появи кількох адрес
// Пасхалка: адреса з назвою «Мусікус» замість картинки графіка отримує котика
const CAT_URL = `https://raw.githubusercontent.com/${GITHUB_REPO}/${GITHUB_BRANCH}/assets/musikus.jpg`;
// Пасхалка: кнопка «Увімкнути світло» в «Інфо»
const NO_LIGHT_URL = `https://raw.githubusercontent.com/${GITHUB_REPO}/${GITHUB_BRANCH}/assets/no-light.png`;
const LIGHT_BUTTON = { inline_keyboard: [[{ text: "💡 Увімкнути світло", callback_data: "x:light" }]] };
const CAT_TEXT = "🍽 Саме час його кормити!";
const isCat = (name) => ["мусікус", "мусикус"].includes(name.toLowerCase().replace(/[^a-zа-яіїєґ]/g, ""));

const COMMANDS = new Set(["/start", "/add", "/adresy", "/cherga", "/queue", "/stop", "/now", "/status", "/help", "/info", "/all"]);
const PAGE_URL = "https://energy.volyn.ua/spozhyvacham/perervy-u-elektropostachanni/hrafik-vidkliuchen/pagephp.php";
// Сайт, примітка й контакт — лише тут, щоб не захаращувати сповіщення. Лише в цьому файлі
const INFO_TEXT =
  "ℹ️ Про бота\n\n" +
  "Надсилаю графік погодинних відключень світла для ваших адрес у Волинській і Рівненській областях: " +
  "щодня о 06:00 (на сьогодні) і о 21:00 (на завтра), а зміни — одразу. " +
  "За 15 хвилин до вимкнення й увімкнення світла за графіком — нагадаю.\n\n" +
  `🌐 Графіки на сайтах:\nВолиньобленерго: ${PAGE_URL}\nРівнеобленерго: ${RIVNE_PAGE}\n\n` +
  "🔎 Свою чергу можна дізнатися за адресою на сайті обленерго або з квитанції.\n\n" +
  "Проєкт некомерційний. З питань і пропозицій пишіть у Telegram: @Hikisan";
// Спершу область, потім черга
const regionKeyboard = (kind) => ({
  inline_keyboard: [Object.entries(REGIONS).map(([code, { name }]) => ({ text: name, callback_data: `${kind}:${code}` }))],
});
const KEYBOARD = regionKeyboard("o");
const queueKeyboard = (code) => ({
  inline_keyboard: [
    ...[1, 2, 3, 4, 5, 6].map((n) =>
      [`${n}.1`, `${n}.2`].map((q) => ({ text: `Черга ${q}`, callback_data: `q:${REGIONS[code].prefix}${q}` }))),
    [{ text: "⬅️ Інша область", callback_data: "o:" }],
  ],
});

// Кнопки замість команд: [напис, дія]. Ті самі написи — у bot_commands.py
const NOW = ["📊 Мій графік", "now"];
const ADD = ["➕ Додати адресу", "add"];
const PLACES = ["⚙️ Мої адреси", "adresy"];
const INFO = ["ℹ️ Інфо", "info"];
const ALL = ["🗓 Загальний графік", "all"];
const BUTTON_COMMANDS = new Map([
  ...[NOW, ALL, ADD, PLACES, INFO].map(([label, action]) => [label, `/${action}`]),
  // Кнопки зі старого меню, що ще висять у людей
  ["🔄 Змінити чергу", "/adresy"],
  ["🔕 Відписатися", "/stop"],
]);

// Кнопки внизу екрана; у групі — під повідомленням, бо звичайного тексту бот там не бачить
function menuFor(chatId) {
  const rows = [[NOW, ALL], [ADD, PLACES], [INFO]];
  return Number(chatId) < 0
    ? { inline_keyboard: rows.map((row) => row.map(([text, action]) => ({ text, callback_data: `a:${action}` }))) }
    : { keyboard: rows.map((row) => row.map(([text]) => ({ text }))), resize_keyboard: true, is_persistent: true };
}

let botUsername = null; // кеш між запитами
let lastDispatch = 0; // коли востаннє запускали GitHub (у межах одного екземпляра Worker)
const DISPATCH_GAP = 100_000; // мс: GitHub ще працює над попереднім запуском — не дублюємо

export default {
  async fetch(request, env) {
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
    try {
      await remind(event, env);
    } catch (err) {
      // Нагадування не має зупинити перевірку графіка
      console.error("remind failed:", err && err.message);
    }
    await checkSchedule(event, env);
  },
};

// ---------- сторінка стану (без секретів) ----------

function statusPage(env) {
  const row = (name) => `${env[name] ? "OK " : "НЕМАЄ"}  ${name}`;
  const names = ["BOT_KV", "TELEGRAM_BOT_TOKEN", "WORKER_KEY", "GITHUB_TOKEN"];
  return new Response("Бот графіка відключень\n\n" + names.map(row).join("\n") + `\n\nВерсія: ${VERSION}\n`, {
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
}

// ---------- API для GitHub Actions ----------

async function api(path, request, env) {
  if (path === "/api/subscribers" && request.method === "GET") {
    const places = await listSubs(env);
    // subs — для старого check.py (лише перша адреса), places — усі адреси
    const subs = Object.fromEntries(Object.entries(places).map(([id, list]) => [id, list[0][0]]));
    return Response.json({ subs, places });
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
    // Картинка черги на день ("r" — усі черги Рівного разом); сама зникне через 3 доби
    const params = new URL(request.url).searchParams;
    const day = params.get("day") || "";
    const queue = params.get("q") || "";
    const row = params.get("row") || "";
    const png = await request.arrayBuffer();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !(queue === "r" ? /^[01]{576}$/.test(row) : QUEUES.includes(queue) && /^[01]{48}$/.test(row))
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
    const changed = (await env.BOT_KV.get("schedule")) !== next;
    if (changed) await env.BOT_KV.put("schedule", next);
    const digest = JSON.stringify(body.digest || {});
    if ((await env.BOT_KV.get("digest") || "{}") !== digest) await env.BOT_KV.put("digest", digest);
    return Response.json({ ok: true, changed });
  }
  if (path === "/api/remove") {
    for (const id of body.ids || []) await env.BOT_KV.delete(`sub:${id}`);
    return Response.json({ ok: true });
  }
  return new Response("not found", { status: 404 });
}

// ---------- підписники ----------

// Адреси з metadata: [["1.1", "🏠 Дім"], ...]; назва може бути порожньою
function placesFrom(metadata) {
  if (!metadata) return [];
  if (Array.isArray(metadata.p)) {
    return metadata.p
      .filter((place) => Array.isArray(place) && QUEUES.includes(place[0]))
      .map(([queue, name]) => [queue, String(name || "")]);
  }
  return QUEUES.includes(metadata.q) ? [[metadata.q, LEGACY_NAME]] : [];
}

async function getPlaces(env, chatId) {
  const { metadata } = await env.BOT_KV.getWithMetadata(`sub:${chatId}`);
  return placesFrom(metadata);
}

async function savePlaces(env, chatId, places) {
  if (!places.length) return env.BOT_KV.delete(`sub:${chatId}`);
  await env.BOT_KV.put(`sub:${chatId}`, "1", { metadata: { p: places } });
}

async function listSubs(env) {
  const subs = {};
  let cursor;
  do {
    const page = await env.BOT_KV.list({ prefix: "sub:", cursor });
    for (const key of page.keys) {
      const places = placesFrom(key.metadata);
      if (places.length) subs[key.name.slice(4)] = places;
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return subs;
}

function labelOf([queue, name]) {
  const where = `${REGIONS[regionOf(queue)].name}, черга ${bare(queue)}`;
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
  for (const [name, png] of Object.entries(files)) {
    form.append(name, new Blob([png], { type: "image/png" }), `${name}.png`);
  }
  const response = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: "POST",
    body: form,
  });
  const body = await response.json().catch(() => ({}));
  if (!body.ok) console.error(`Telegram ${method}: ${body.error_code} ${body.description}`);
  return body;
}

function send(env, chatId, text, keyboard) {
  return tg(env, "sendMessage", {
    chat_id: chatId,
    text,
    disable_web_page_preview: true,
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
  `✏️ Як назвати адресу з чергою ${titleOf(queue)}? Напишіть назву у відповідь на це повідомлення, наприклад: Квартира.`;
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
  const text = places.length
    ? `Ваші адреси (${places.length} з ${MAX_PLACES}):\n` +
      places.map((place, i) => `${i + 1}. ${labelOf(place)}`).join("\n") +
      "\n\n✏️ — перейменувати, 🗑 — прибрати."
    : "У вас поки немає адрес.";
  const rows = places.map(([queue, name], i) => [
    { text: `✏️ ${name || `Черга ${titleOf(queue)}`}`, callback_data: `r:${i}:${queue}` },
    { text: "🗑", callback_data: `d:${i}:${queue}` },
  ]);
  if (places.length < MAX_PLACES) rows.push([{ text: ADD[0], callback_data: "x:add" }]);
  if (places.length) rows.push([{ text: "🔕 Відписатися від усього", callback_data: "x:stop" }]);
  return { text, keyboard: { inline_keyboard: rows } };
}

async function handleUpdate(update, env) {
  if (update.callback_query) return onButton(update.callback_query, env);
  if (update.my_chat_member) {
    // Бота заблокували або видалили з групи
    const status = update.my_chat_member.new_chat_member?.status;
    if (status === "kicked" || status === "left") {
      await env.BOT_KV.delete(`sub:${update.my_chat_member.chat.id}`);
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
  return send(env, chatId, places.length ? "Оберіть область нової адреси:" : "Оберіть свою область:", KEYBOARD);
}

// Додати адресу й показати її графік
async function addPlace(env, chatId, queue, name) {
  const places = await getPlaces(env, chatId);
  const place = [queue, name];
  if (!places.some(([q, n]) => q === queue && n === name)) {
    if (places.length >= MAX_PLACES) return askQueue(env, chatId, places);
    places.push(place);
    try {
      await savePlaces(env, chatId, places);
    } catch (err) {
      console.error("KV put failed:", err && err.message);
      return send(env, chatId, "Не вдалося зберегти адресу. Спробуйте трохи пізніше.", menuFor(chatId));
    }
  }
  const more = places.length < MAX_PLACES ? `\nЩе одну адресу можна додати кнопкою «${ADD[0]}».` : "";
  return sendSchedule(env, chatId, [place],
    `Готово! ${labelOf(place)}: надсилатиму графік щодня о 06:00 і 21:00, зміни — одразу, а за 15 хв до вимкнення й увімкнення світла — нагадування.${more}`,
    menuFor(chatId));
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
  if (data === "x:light") {
    await answer("Вмикаю… 🔌");
    const sent = await tg(env, "sendPhoto", { chat_id: chatId, photo: NO_LIGHT_URL, caption: "Спроба була хороша 😏" });
    if (!sent.ok) await send(env, chatId, "Спроба була хороша 😏 Світла немає 00:00–24:00.");
    return;
  }
  if (data === "x:add") {
    await answer();
    return askQueue(env, chatId, await getPlaces(env, chatId));
  }
  if (data === "x:stop") {
    await env.BOT_KV.delete(`sub:${chatId}`);
    await answer("Вас відписано");
    await edit("Вас відписано від усіх адрес.");
    return send(env, chatId, "Щоб повернутися, оберіть область:", KEYBOARD);
  }
  if (kind === "o") {
    // Область обрано — показуємо її черги ("o:" — назад до областей)
    await answer();
    if (!REGIONS[first]) return edit("Оберіть область:", KEYBOARD);
    return edit(`${REGIONS[first].name} область. Оберіть чергу.\n\n${REGIONS[first].find}`, queueKeyboard(first));
  }
  if (kind === "l" && REGIONS[first]) {
    await answer();
    await edit(`Загальний графік: ${REGIONS[first].name} область`);
    return sendGeneral(env, chatId, first, (await getPlaces(env, chatId)).length ? menuFor(chatId) : KEYBOARD);
  }
  if ((kind === "q" || kind === "n") && QUEUES.includes(first)) {
    const places = await getPlaces(env, chatId);
    const known = kind === "n" && places.some(([q, n]) => q === first && n === (second === "-" ? "" : PRESETS[Number(second)]));
    if (places.length >= MAX_PLACES && !known) {
      await answer(`Можна мати до ${MAX_PLACES} адрес`, true);
      return askQueue(env, chatId, places);
    }
  }
  if (kind === "q" && QUEUES.includes(first)) {
    // Черга обрана — питаємо назву
    await answer();
    return edit(`${labelOf([first, ""])}. Як назвати цю адресу?`, nameKeyboard(first));
  }
  if (kind === "n" && QUEUES.includes(first)) {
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
  if ((kind === "r" || kind === "d") && QUEUES.includes(second)) {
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
    const [removed] = places.splice(index, 1);
    await savePlaces(env, chatId, places);
    await answer(`Прибрано: ${labelOf(removed)}`);
    const view = placesView(places);
    return edit(view.text, view.keyboard);
  }
  return answer();
}

// Відповідь на питання про назву. true — повідомлення оброблено.
async function onNameReply(env, chat, typed, question) {
  if (typed.startsWith("/") || BUTTON_COMMANDS.has(typed)) return false;
  // Без назви області — питання, надіслані до появи Рівного
  const adding = question.match(/адресу з чергою (\d\.\d)(?: \((\S+)\))?\?/);
  const renaming = question.match(/адреси №(\d) \((?:(\S+), )?черга (\d\.\d)\)/);
  if (!adding && !renaming) return false;
  const queue = adding
    ? (adding[2] === REGIONS.r.name ? "r" : "") + adding[1]
    : (renaming[2] === REGIONS.r.name ? "r" : "") + renaming[3];
  const name = cleanName(typed);
  if (!name) {
    await send(env, chat.id, "Назва порожня. Спробуйте ще раз.", menuFor(chat.id));
    return true;
  }
  if (adding) {
    await addPlace(env, chat.id, queue, name);
    return true;
  }
  const places = await getPlaces(env, chat.id);
  const index = Number(renaming[1]) - 1;
  if (places[index]?.[0] !== queue) {
    await send(env, chat.id, "Список адрес змінився. Відкрийте «⚙️ Мої адреси» ще раз.", menuFor(chat.id));
    return true;
  }
  places[index] = [queue, name];
  await savePlaces(env, chat.id, places);
  const done = `✅ Тепер це «${labelOf(places[index])}».`;
  if (isCat(name)) {
    const sent = await tg(env, "sendPhoto", { chat_id: chat.id, photo: CAT_URL, caption: `${done} Мур! 🐱`, reply_markup: menuFor(chat.id) });
    if (sent.ok) return true;
  }
  await send(env, chat.id, done, menuFor(chat.id));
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

  const places = await getPlaces(env, chat.id);
  if (command === "/all") {
    const regions = [...new Set(places.map(([queue]) => regionOf(queue)))];
    return regions.length === 1
      ? sendGeneral(env, chat.id, regions[0], menuFor(chat.id))
      : send(env, chat.id, "Для якої області показати загальний графік?", regionKeyboard("l"));
  }
  if (command === "/info" || command === "/help") return send(env, chat.id, INFO_TEXT, LIGHT_BUTTON);
  if (command === "/start") {
    if (places.length) {
      return send(env, chat.id,
        "Привіт! Ваші адреси:\n" + places.map(labelOf).join("\n") + "\n\nСкористайтеся кнопками нижче 👇",
        menuFor(chat.id));
    }
    return send(env, chat.id,
      "Привіт! Я повідомляю про графік відключень світла у Волинській і Рівненській областях " +
      "і зміни в ньому — лише для ваших черг. Можна додати до 4 адрес: дім, роботу, батьків.\n\n" +
      "Оберіть область першої адреси:", KEYBOARD);
  }
  if (command === "/add") return askQueue(env, chat.id, places);
  if (command === "/adresy" || command === "/cherga" || command === "/queue") {
    if (!places.length) return send(env, chat.id, "Оберіть свою область:", KEYBOARD);
    const view = placesView(places);
    return send(env, chat.id, view.text, view.keyboard);
  }
  if (command === "/stop") {
    if (places.length) await env.BOT_KV.delete(`sub:${chat.id}`);
    return send(env, chat.id, places.length
      ? "Вас відписано від усіх адрес. Щоб повернутися, оберіть область:"
      : "Ви й так не підписані. Щоб підписатися, оберіть область:", KEYBOARD);
  }
  if (command === "/now" || command === "/status") {
    return places.length
      ? sendSchedule(env, chat.id, places, "📊 Ваш графік", menuFor(chat.id))
      : send(env, chat.id, "Ви ще не обрали чергу. Оберіть область:", KEYBOARD);
  }
  return places.length
    ? send(env, chat.id, "Скористайтеся кнопками нижче 👇", menuFor(chat.id))
    : send(env, chat.id, "Оберіть свою область:", KEYBOARD);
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
  const [today, tomorrow] = regionOf(queue) === "r"
    ? [0, 1].map((offset) => options.rivne?.days?.[kyivDate(offset)])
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

// Графік адрес: картинки (одна — з підписом, кілька — альбомом) і текст; без картинок — лише текст
async function sendSchedule(env, chatId, places, intro, keyboard) {
  const options = JSON.parse((await env.BOT_KV.get("schedule")) || "{}");
  const groups = byQueue(places);
  const sections = [...groups].map(([queue, names]) =>
    `${headerOf(queue, names)}\n${names.every((n) => n && isCat(n)) ? CAT_TEXT : scheduleLines(options, queue).join("\n")}`);
  const text = [intro, ...sections].filter(Boolean).join("\n\n");

  let cards = [];
  try {
    for (const [queue, names] of groups) {
      const short = names.filter(Boolean).join(", ") || `Черга ${titleOf(queue)}`;
      if (names.every((name) => name && isCat(name))) {
        cards.push({ url: CAT_URL, caption: `${short} · мур 🐱` });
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
    const sent = cards[0].url
      ? await tg(env, "sendPhoto", { ...fields, chat_id: chatId, photo: cards[0].url })
      : await tgForm(env, "sendPhoto", fields, { photo: cards[0].png });
    if (sent.ok && fits) return sent;
  } else if (cards.length > 1) {
    const media = cards.map((card, i) => ({ type: "photo", media: card.url || `attach://card${i}`, caption: card.caption }));
    const files = Object.fromEntries(cards.flatMap((card, i) => (card.png ? [[`card${i}`, card.png]] : [])));
    await tgForm(env, "sendMediaGroup", { chat_id: String(chatId), media }, files);
  }
  return send(env, chatId, text, keyboard);
}

const allHours = (grid, prefix) => NUMBERS.map((n) => {
  const hours = offRanges(grid[prefix + n] || "");
  return `• ${n}: ${hours.length ? hours.join(", ") : "без відключень"}`;
});

// Загальний графік Рівного: на сайті таблиця, тож картинку малює GitHub
async function sendGeneralRivne(env, chatId, options, keyboard) {
  const days = [];
  for (const [offset, title] of [[0, "☀️ Рівненська область, графік на сьогодні"], [1, "🌙 Рівненська область, графік на завтра"]]) {
    const grid = options.rivne?.days?.[kyivDate(offset)];
    if (!grid) continue;
    const { value, metadata } = await env.BOT_KV.getWithMetadata(`card:${kyivDate(offset)}:r`, "arrayBuffer");
    const fresh = value && metadata?.row === NUMBERS.map((n) => grid[`r${n}`]).join("");
    days.push({ title, text: `${title}:\n${allHours(grid, "r").join("\n")}`, png: fresh ? value : null });
  }
  if (!days.length) return send(env, chatId, "Графіка Рівненської області поки немає.", keyboard);
  const text = days.map((day) => day.text).join("\n\n");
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
  const options = JSON.parse((await env.BOT_KV.get("schedule")) || "{}");
  if (region === "r") return sendGeneralRivne(env, chatId, options, keyboard);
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

const addDays = (day, count) => new Date(Date.parse(day) + count * 86400000).toISOString().slice(0, 10);

function kyivMoment(ms) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: "Europe/Kiev", hourCycle: "h23",
      year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
    }).formatToParts(new Date(ms)).map((p) => [p.type, p.value])
  );
  return { day: `${parts.year}-${parts.month}-${parts.day}`, slot: Number(parts.hour) * 2 + (parts.minute >= "30" ? 1 : 0) };
}

// Графік саме на потрібний день; якщо його немає або він застарів — null, тоді не нагадуємо
function gridFor(options, day, now) {
  const published = (item) => {
    const at = Date.parse(item?.date || "");
    if (!item?.grid || Number.isNaN(at)) return null;
    // Сайт інколи підписує київський час як UTC — «майбутнього» не буває
    return at > now + 300_000 ? item.date.slice(0, 10) : kyivMoment(at).day;
  };
  if (published(options[TODAY]) === day) return options[TODAY].grid;
  if (published(options[TOMORROW]) === addDays(day, -1)) return options[TOMORROW].grid;
  return null;
}

const slotTime = (slot) =>
  slot === 48 ? "24:00" : `${String((slot % 48) >> 1).padStart(2, "0")}:${slot % 2 ? "30" : "00"}`;

// Текст про чергу, якщо о slot світло за графіком вимкнуть або увімкнуть; інакше null.
// before, row, after — рядки черги за попередній, цей і наступний день (можуть бути відсутні).
function reminderText(queue, slot, before, row, after, minutes) {
  const previous = slot ? row?.[slot - 1] : before?.[47];
  if (!row || !previous || row[slot] === previous) return null;
  const days = row + (after || "");
  if (row[slot] === "1") {
    const end = days.indexOf("0", slot);
    return `⚠️ Через ${minutes} хв за графіком вимкнуть світло, черга ${titleOf(queue)}\n` +
      `Без світла: ${slotTime(slot)}–${slotTime(end < 0 ? days.length % 96 || 48 : end)}`;
  }
  const next = days.indexOf("1", slot);
  return `💡 Через ${minutes} хв за графіком увімкнуть світло, черга ${titleOf(queue)}\n` +
    `Увімкнення о ${slotTime(slot)}` +
    (next < 0 ? "" : `, наступне відключення ${next < 48 ? "" : "завтра "}о ${slotTime(next % 48)}`);
}

async function remind(event, env) {
  // Графік ділиться на півгодини, тож нагадування починаються о :15 і :45
  const batch = (new Date(event.scheduledTime).getUTCMinutes() + REMIND_BEFORE) % 30;
  if (batch >= REMIND_BATCHES) return;
  const minutes = REMIND_BEFORE - batch;
  const { day, slot } = kyivMoment(event.scheduledTime + minutes * 60000);

  const options = JSON.parse((await env.BOT_KV.get("schedule")) || "{}");
  // Графіки обох областей разом: номери черг не збігаються завдяки префіксу
  const [before, grid, after] = [-1, 0, 1].map((shift) => {
    const date = addDays(day, shift);
    return { ...gridFor(options, date, event.scheduledTime), ...options.rivne?.days?.[date] };
  });
  const texts = new Map();
  for (const queue of QUEUES) {
    const text = reminderText(queue, slot, before[queue], grid[queue], after[queue], minutes);
    if (text) texts.set(queue, text);
  }
  if (!texts.size) return;

  const letters = [];
  for (const [chatId, places] of Object.entries(await listSubs(env))) {
    const sections = [...byQueue(places)]
      .filter(([queue, names]) => texts.has(queue) && !names.every((name) => name && isCat(name)))
      .map(([queue, names]) => [names.filter(Boolean).join(", "), texts.get(queue)].filter(Boolean).join("\n"));
    if (sections.length) letters.push([chatId, sections.join("\n\n")]);
  }
  await Promise.all(letters.slice(batch * REMIND_BATCH, (batch + 1) * REMIND_BATCH).map(async ([chatId, text]) => {
    try {
      const sent = await send(env, chatId, text);
      if (sent.error_code === 403) await env.BOT_KV.delete(`sub:${chatId}`); // бота заблокували
    } catch (err) {
      console.error("reminder failed:", err && err.message);
    }
  }));
}

// Чи час щоденного графіка. Повторюємо пів години, доки GitHub не підтвердить розсилку.
async function digestDue(event, env) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: "Europe/Kiev", hourCycle: "h23",
      year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
    }).formatToParts(new Date(event.scheduledTime)).map((p) => [p.type, p.value])
  );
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
async function rivneChanged(event, env) {
  const minute = new Date(event.scheduledTime).getUTCMinutes();
  if (minute % RIVNE_EVERY) return false;
  const known = JSON.parse((await env.BOT_KV.get("schedule")) || "{}").rivne;
  if (!known?.mark) return false;
  try {
    return (await rivneMark(await rivnePage())) !== known.mark;
  } catch (err) {
    console.error("Rivne check failed:", err && err.message);
    return minute % 15 === 0; // раз на 15 хв доручаємо перевірку GitHub
  }
}

async function checkSchedule(event, env) {
  let needRun;
  try {
    const known = JSON.parse((await env.BOT_KV.get("schedule")) || "{}");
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
    // Не змогли перевірити самі — раз на 15 хв доручаємо це GitHub
    console.error("schedule check failed:", err && err.message);
    needRun = new Date(event.scheduledTime).getUTCMinutes() % 15 === 0;
  }
  if (!needRun && !(await rivneChanged(event, env)) && !(await digestDue(event, env))) return;
  if (Date.now() - lastDispatch < DISPATCH_GAP) return;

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
}

async function sha256(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const webhookSecret = (key) => sha256(`telegram:${key}`);
