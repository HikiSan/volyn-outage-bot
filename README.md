# Моніторинг графіка відключень через GitHub Actions

Версія бота, яка **не потребує увімкненого ПК**. GitHub запускає перевірку
кожні 10 хвилин, читає той самий відкритий API, що й сайт, і надсилає новий
графік у Telegram.

## Як це працює

1. Workflow `.github/workflows/monitor.yml` запускається за розкладом (`*/10 * * * *`).
2. `check.py` отримує `pw_gpv_image_today` і `pw_gpv_image_tomorrow` з API.
3. Порівнює шлях зображення й час публікації з `state.json`.
4. Якщо є зміни — надсилає нове зображення через Telegram Bot API.
5. Оновлений `state.json` комітиться назад у репозиторій.

## Налаштування (один раз)

### 1. Створіть репозиторій на GitHub

Створіть **новий приватний репозиторій** (наприклад `volyn-outage-bot`) і
завантажте сюди всі файли з цієї папки, включно з `.github/workflows/monitor.yml`.

Приклад через командний рядок (якщо встановлено `git`):

```powershell
cd outage_bot_gha
git init
git add .
git commit -m "initial"
git remote add origin https://github.com/<ваш-логін>/volyn-outage-bot.git
git branch -M main
git push -u origin main
```

> Папка `.github` починається з крапки — переконайтеся, що вона потрапила в коміт.

### 2. Додайте Secrets

У репозиторії: **Settings → Secrets and variables → Actions → New repository secret**

| Назва | Значення |
|-------|----------|
| `TELEGRAM_BOT_TOKEN` | токен від @BotFather |
| `TELEGRAM_CHAT_ID` | ваш Telegram chat id |

Дізнатися chat id: надішліть боту команду `/start`, потім відкрийте
`https://api.telegram.org/bot<ТОКЕН>/getUpdates` у браузері — знайдіть
`"chat":{"id":...}`. Або просто напишіть мені — я підкажу ваш id.

### 3. Увімкніть workflow

Перейдіть у вкладку **Actions**. Якщо workflows вимкнено, натисніть
«I understand my workflows, go ahead and enable them».

Потім натисніть **Run workflow** для першого тесту. Перший запуск лише
записує поточний графік у `state.json` (**без** повідомлення), щоб не було спаму.
Наступні запуски вже надсилатимуть зміни.

## Корисне

- Щоб не отримувати великі зображення: додайте **Variables → New repository
  variable** з назвою `SEND_IMAGE` і значенням `0`.
- Час у підписі подано за Києвом (`Europe/Kyiv`).
- GitHub Actions іноді затримує заплановані запуски на 5–15 хвилин — це нормально.
- Для локального тесту: `python check.py` (без секретів працює в DRY RUN і
  оновлює `state.json`, але нічого не надсилає).

## Важливо

Після того, як GitHub Actions запрацює, **зупиніть локального бота**
(`outage_bot\bot.py`), бо інакше прийдуть дублікати повідомлень.
