/**
 * Миттєві відповіді Telegram-бота (Cloudflare Workers).
 *
 *  - Telegram надсилає сюди кожне повідомлення (webhook), відповідь іде одразу.
 *  - Підписники зберігаються у Workers KV: ключ "sub:<chat_id>", черга в metadata.
 *  - За Cron Trigger дивимося, чи змінився графік на сайті, і якщо так —
 *    запускаємо GitHub Actions, який розбирає картинку й розсилає зміни.
 *  - О 06:00 і 21:00 за Києвом запускаємо його ж для щоденного графіка.
 *
 * Налаштування в Cloudflare (Settings):
 *   KV binding  BOT_KV
 *   Secrets     TELEGRAM_BOT_TOKEN, WORKER_KEY, GITHUB_TOKEN
 *   Cron        *\/3 * * * *   (без зворотної риски)
 */

const GITHUB_REPO = "HikiSan/volyn-outage-bot";
const GITHUB_WORKFLOW = "monitor.yml";
const GITHUB_BRANCH = "main";
const SCHEDULE_API = "https://api-voe-poweron.inneti.net/api/options?option_key=";
const TODAY = "pw_gpv_image_today";
const TOMORROW = "pw_gpv_image_tomorrow";

const QUEUES = [1, 2, 3, 4, 5, 6].flatMap((n) => [`${n}.1`, `${n}.2`]);
const COMMANDS = new Set(["/start", "/cherga", "/queue", "/stop", "/now", "/status", "/help"]);
const FOOTER = "ℹ️ Проєкт некомерційний. З питань і пропозицій пишіть у Telegram: @Hikisan";
const FIND_QUEUE = "Свою чергу можна дізнатися за адресою на сайті Волиньобленерго або з квитанції.";
const KEYBOARD = {
  inline_keyboard: [1, 2, 3, 4, 5, 6].map((n) =>
    [`${n}.1`, `${n}.2`].map((q) => ({ text: `Черга ${q}`, callback_data: `q:${q}` }))
  ),
};

// Кнопки замість команд: [напис, дія]. Ті самі написи — у bot_commands.py
const NOW = ["📊 Мій графік", "now"];
const CHANGE = ["🔄 Змінити чергу", "cherga"];
const STOP = ["🔕 Відписатися", "stop"];
const BUTTON_COMMANDS = new Map([NOW, CHANGE, STOP].map(([label, action]) => [label, `/${action}`]));

// Кнопки внизу екрана; у групі — під повідомленням, бо звичайного тексту бот там не бачить
function menuFor(chatId) {
  const rows = [[NOW], [CHANGE, STOP]];
  return Number(chatId) < 0
    ? { inline_keyboard: rows.map((row) => row.map(([text, action]) => ({ text, callback_data: `a:${action}` }))) }
    : { keyboard: rows.map((row) => row.map(([text]) => ({ text }))), resize_keyboard: true, is_persistent: true };
}

let botUsername = null; // кеш між запитами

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
    await checkSchedule(event, env);
  },
};

// ---------- сторінка стану (без секретів) ----------

function statusPage(env) {
  const row = (name) => `${env[name] ? "OK " : "НЕМАЄ"}  ${name}`;
  const names = ["BOT_KV", "TELEGRAM_BOT_TOKEN", "WORKER_KEY", "GITHUB_TOKEN"];
  return new Response("Бот графіка відключень\n\n" + names.map(row).join("\n") + "\n", {
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
}

// ---------- API для GitHub Actions ----------

async function api(path, request, env) {
  if (path === "/api/subscribers" && request.method === "GET") {
    return Response.json({ subs: await listSubs(env) });
  }
  if (request.method !== "POST") return new Response("not found", { status: 404 });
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
  if (path === "/api/import") {
    // Перенесення зі старого списку; вибір, уже зроблений тут, не затираємо
    for (const [id, queue] of Object.entries(body.subs || {})) {
      if (QUEUES.includes(queue) && !(await getSub(env, id))) await setSub(env, id, queue);
    }
    return Response.json({ ok: true });
  }
  if (path === "/api/remove") {
    for (const id of body.ids || []) await env.BOT_KV.delete(`sub:${id}`);
    return Response.json({ ok: true });
  }
  return new Response("not found", { status: 404 });
}

// ---------- підписники ----------

async function getSub(env, chatId) {
  const { metadata } = await env.BOT_KV.getWithMetadata(`sub:${chatId}`);
  return metadata ? metadata.q : null;
}

async function setSub(env, chatId, queue) {
  if ((await getSub(env, chatId)) === queue) return;
  await env.BOT_KV.put(`sub:${chatId}`, "1", { metadata: { q: queue } });
}

async function listSubs(env) {
  const subs = {};
  let cursor;
  do {
    const page = await env.BOT_KV.list({ prefix: "sub:", cursor });
    for (const key of page.keys) if (key.metadata) subs[key.name.slice(4)] = key.metadata.q;
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return subs;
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

function send(env, chatId, text, keyboard) {
  return tg(env, "sendMessage", {
    chat_id: chatId,
    text: `${text}\n\n${FOOTER}`,
    disable_web_page_preview: true,
    ...(keyboard ? { reply_markup: keyboard } : {}),
  });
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

async function onButton(query, env) {
  const chatId = query.message?.chat?.id;
  const action = (query.data || "").startsWith("a:") ? `/${query.data.slice(2)}` : null;
  if (chatId !== undefined && [...BUTTON_COMMANDS.values()].includes(action)) {
    // Кнопка меню в групі — те саме, що відповідна команда
    await tg(env, "answerCallbackQuery", { callback_query_id: query.id });
    return onMessage({ chat: query.message.chat, text: action }, env);
  }
  const queue = (query.data || "").startsWith("q:") ? query.data.slice(2) : null;
  if (chatId === undefined || !QUEUES.includes(queue)) {
    await tg(env, "answerCallbackQuery", { callback_query_id: query.id });
    return;
  }
  try {
    await setSub(env, chatId, queue);
  } catch (err) {
    console.error("KV put failed:", err && err.message);
    await tg(env, "answerCallbackQuery", {
      callback_query_id: query.id,
      text: "Не вдалося зберегти вибір. Спробуйте пізніше.",
      show_alert: true,
    });
    return;
  }
  await tg(env, "answerCallbackQuery", { callback_query_id: query.id, text: `Обрано чергу ${queue}` });
  await tg(env, "editMessageText", {
    chat_id: chatId,
    message_id: query.message.message_id,
    text: `✅ Ваша черга: ${queue}`,
  });
  await send(env, chatId,
    `Готово! Надсилатиму графік черги ${queue} щодня о 06:00 і 21:00, а зміни — одразу.\n\n${await scheduleText(env, queue)}`,
    menuFor(chatId));
}

async function onMessage(message, env) {
  const chat = message.chat;
  if (message.migrate_to_chat_id) {
    // Група стала супергрупою й отримала новий id
    const queue = await getSub(env, chat.id);
    if (queue) {
      await setSub(env, message.migrate_to_chat_id, queue);
      await env.BOT_KV.delete(`sub:${chat.id}`);
    }
    return;
  }
  const typed = (message.text || "").trim();
  if (!typed) return;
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

  if (command === "/start") {
    return send(env, chat.id,
      "Привіт! Я повідомляю про графік відключень світла на Волині " +
      "і зміни в ньому — лише для вашої черги.\n\nОберіть свою чергу. " + FIND_QUEUE, KEYBOARD);
  }
  if (command === "/cherga" || command === "/queue") {
    return send(env, chat.id, "Оберіть свою чергу:", KEYBOARD);
  }
  const queue = await getSub(env, chat.id);
  if (command === "/stop") {
    if (queue) await env.BOT_KV.delete(`sub:${chat.id}`);
    return send(env, chat.id, queue
      ? "Вас відписано. Щоб повернутися, оберіть чергу:"
      : "Ви й так не підписані. Щоб підписатися, оберіть чергу:", KEYBOARD);
  }
  if (command === "/now" || command === "/status") {
    return queue
      ? send(env, chat.id, `Ваша черга: ${queue}\n\n${await scheduleText(env, queue)}`, menuFor(chat.id))
      : send(env, chat.id, "Ви ще не обрали чергу:", KEYBOARD);
  }
  return queue
    ? send(env, chat.id, `Ваша черга: ${queue}\n\nСкористайтеся кнопками нижче 👇`, menuFor(chat.id))
    : send(env, chat.id, `Оберіть свою чергу. ${FIND_QUEUE}`, KEYBOARD);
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

async function scheduleText(env, queue) {
  const options = JSON.parse((await env.BOT_KV.get("schedule")) || "{}");
  return [[TODAY, "Сьогодні", "немає даних"], [TOMORROW, "Завтра", "графіка ще немає"]]
    .map(([key, name, empty]) => {
      const row = options[key]?.grid?.[queue];
      if (!row) return `${name}: ${empty}`;
      const hours = offRanges(row);
      return `${name}: ` + (hours.length ? `без світла ${hours.join(", ")}` : "відключень немає ✅");
    })
    .join("\n");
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
  if (!needRun && !(await digestDue(event, env))) return;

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
  console.log("GitHub Actions started");
}

async function webhookSecret(key) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`telegram:${key}`));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
