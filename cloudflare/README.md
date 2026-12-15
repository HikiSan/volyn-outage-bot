# Миттєві відповіді через Cloudflare Workers

Cloudflare приймає команди й кнопки (відповідь за 1–2 секунди) і кожні 3 хвилини
дивиться, чи змінився графік. Якщо змінився — запускає GitHub Actions, який
розбирає картинку й розсилає повідомлення. О 06:00 і 21:00 за Києвом так само
запускається щоденний графік.

Якщо `worker.js` у репозиторії оновився, вставте його в Cloudflare ще раз
(**Edit code** → замінити все → **Deploy**). Налаштування й підписники збережуться.

Назви пунктів меню в Cloudflare і GitHub можуть трохи відрізнятися.

## 1. Ключ

Придумувати його не треба, виконайте на своєму ПК:

```powershell
python -c "import secrets; print(secrets.token_hex(24))"
```

Це `WORKER_KEY`. Він знадобиться двічі: у Cloudflare (крок 4) і на GitHub (крок 6).

## 2. Токен GitHub

GitHub → ваш аватар → **Settings → Developer settings → Personal access tokens →
Fine-grained tokens → Generate new token**:

- **Repository access:** Only select repositories → `volyn-outage-bot`
- **Permissions → Repository permissions → Actions:** Read and write
- **Expiration:** на ваш вибір. Коли строк мине, токен треба замінити в Cloudflare.

## 3. Worker і сховище

1. Cloudflare → **Storage & databases → Workers KV → Create**: назва `bot-kv`.
2. **Workers & Pages → Create → Worker** («Hello World»), назва `volyn-bot`, **Deploy**.
3. **Edit code** → видаліть усе, вставте вміст `worker.js` → **Deploy**.

## 4. Налаштування Worker

У Worker відкрийте **Settings** (або вкладку **Bindings**):

- **Bindings → Add → KV namespace:** Variable name `BOT_KV`, namespace `bot-kv`
- **Variables and Secrets → Add**, тип **Secret**:
  - `TELEGRAM_BOT_TOKEN` — токен від @BotFather
  - `WORKER_KEY` — ключ із кроку 1
  - `GITHUB_TOKEN` — токен із кроку 2
- **Triggers → Cron Triggers → Add:** `*/3 * * * *`

Після змін натисніть **Deploy**, якщо Cloudflare попросить.

## 5. Перевірка

Відкрийте адресу Worker у браузері (`https://volyn-bot.….workers.dev`).
Усі чотири рядки мають починатися з `OK`.

## 6. З'єднати з GitHub

Репозиторій → **Settings → Secrets and variables → Actions → New repository secret**:

- `WORKER_URL` — адреса Worker, напр. `https://volyn-bot.….workers.dev`
- `WORKER_KEY` — той самий ключ із кроку 1

Потім **Actions → Моніторинг графіка відключень → Run workflow**. Цей запуск сам
перемкне Telegram на Cloudflare і перенесе наявних підписників.

## Як повернутися до старого режиму

Видаліть секрет `WORKER_URL` на GitHub і запустіть workflow. Бот знову відповідатиме
під час запусків Actions, але підписникам доведеться обрати чергу заново.
