# YumeFlix — бэкенд

**https://yumeflix.uz** — аниме онлайн с русской озвучкой.
Фронтенд лежит в отдельном репозитории: [anime-front](https://github.com/avazovjasur/anime-front).

Сервер написан на Node.js без внешних зависимостей. Он:
- проксирует [AniLibria API](https://anilibria.top/api/docs/v1) с кэшем;
- ведёт локальный индекс каталога, на нём строятся топы, рекомендации и блок «Похожие»;
- хранит аккаунты, сессии, историю просмотра, избранное и настройки;
- раздаёт собранный фронтенд и обрабатывает обновление страницы на любом адресе (SPA fallback).

## Запуск

Нужен Node.js версии 21 или новее: `.env` читается встроенным `process.loadEnvFile`.

```bash
cp .env.example .env     # ключи Google/Apple, PUBLIC_URL (всё необязательно)
npm start                # http://localhost:3000
```

Для полной локальной разработки положите фронтенд рядом, в папку `frontend/`:

```bash
git clone git@github.com:avazovjasur/anime-front.git frontend
npm --prefix frontend install
npm run dev              # API :3000 с автоперезапуском + Vite :5173 с hot reload
```

Если папки `frontend/` нет, `npm run dev` запускает только API.

При первом старте сервер скачивает каталог AniLibria (~2000 тайтлов, 10–30 секунд) в `data/catalog-index.json` и обновляет его раз в 12 часов.
Пользователи и сессии лежат в `data/db.json`. Делайте резервные копии этой папки.

## Переменные окружения (`.env`)

| Переменная | Зачем |
|---|---|
| `PORT` | порт сервера, по умолчанию 3000 |
| `PUBLIC_URL` | адреса сайта через запятую, первый основной: `https://anime-front-two.vercel.app,https://yumeflix.uz`. С них принимаются изменяющие запросы, на них возвращают Google и Apple |
| `FRONTEND_DIST` | путь к собранному фронтенду, по умолчанию `./frontend/dist` |
| `DATA_DIR` | папка данных, по умолчанию `./data`; на Railway это Volume `/data` |
| `TRUST_PROXY` | `1`, если сервер стоит за прокси (Vercel, Railway): берёт реальный IP из X-Forwarded-For |
| `ALLOWED_ORIGINS` | дополнительные сайты для изменяющих запросов (через запятую) |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | вход через Google |
| `APPLE_CLIENT_ID`, `APPLE_TEAM_ID`, `APPLE_KEY_ID`, `APPLE_PRIVATE_KEY_PATH` | вход через Apple |

Подробные шаги получения ключей описаны в [.env.example](.env.example).

## Аккаунты

- **Способы входа:** логин (или e-mail) с паролем, Google, Apple.
  К одному аккаунту можно привязать все три. Отвязать последний оставшийся способ нельзя.
- **Гостевая история не теряется.** При регистрации она переходит в новый аккаунт, при входе сливается с существующим.
- **Безопасность:**
  - пароли хэшируются через `scrypt` с солью;
  - сессии лежат на сервере в HttpOnly-cookie;
  - при смене пароля все остальные устройства разлогиниваются;
  - перебор пароля ограничен: 10 попыток за 10 минут;
  - защита от CSRF: изменяющие запросы принимаются только в JSON и только со своего Origin;
  - OAuth реализован через `state`, для Google дополнительно PKCE.

## Railway (бесплатный хостинг)

1. **New Project → Deploy from GitHub repo → anime-back.** Команда запуска и перезапуск при падении берутся из [railway.json](railway.json).
   Healthcheck в Railway не включайте: с подключённым Volume старый контейнер всё равно останавливается до старта нового, а проверка только срывает деплой. `/api/health` можно открыть вручную, чтобы проверить настройку.
2. **Обязательно подключите Volume:** в меню сервиса выберите **Add Volume**, укажите **Mount path** `/data`.
   Без этого `data/db.json` (аккаунты, история) сотрётся при каждом передеплое.
3. В разделе **Variables** задайте:
   ```
   DATA_DIR=/data
   PUBLIC_URL=https://anime-front-two.vercel.app,https://yumeflix.uz
   TRUST_PROXY=1
   GOOGLE_CLIENT_ID=...        # если нужен вход через Google
   GOOGLE_CLIENT_SECRET=...
   ```
4. В **Settings → Networking → Generate Domain** получите адрес вида `xxx.up.railway.app`. Его нужно вписать в `vercel.json` фронтенда.

Фронтенд хостится на Vercel и проксирует `/api/*` сюда. Подробности в README репозитория anime-front.

## Выкладка на свой сервер (VPS)

```bash
# на сервере
git clone git@github.com:avazovjasur/anime-back.git /opt/yumeflix && cd /opt/yumeflix
git clone git@github.com:avazovjasur/anime-front.git frontend
npm --prefix frontend ci && npm --prefix frontend run build
cp .env.example .env     # PUBLIC_URL=https://yumeflix.uz, ключи Google/Apple
npm start                # лучше под systemd или pm2
```

nginx с HTTPS (Let's Encrypt) проксирует всё на Node:

```nginx
server {
  server_name yumeflix.uz;
  location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
  }
  # listen 443 ssl; ssl_certificate ... — добавит certbot --nginx
}
```

## API (кратко)

| Метод | Путь | Что |
|---|---|---|
| GET | `/api/home` | главная: продолжить, «Для вас», хиты, новые серии, онгоинги, этти (18+) |
| GET | `/api/catalog` | каталог: `genres, types, seasons, from, to, status, sort, search, page` |
| GET | `/api/top` | топы: `genre, year, types, ongoing, limit` |
| GET | `/api/release/:alias` | тайтл: серии, франшиза, похожие, состояние пользователя |
| GET | `/api/search?q=` | поиск |
| GET | `/api/schedule` | расписание недели |
| GET | `/api/references` | жанры (с количеством), годы, типы, сезоны, сортировки |
| GET | `/api/me` | аккаунт, настройки, «Продолжить», избранное, история |
| POST | `/api/me/progress`, `/favorite`, `/reaction`, `/settings`, `/dismiss` | действия пользователя |
| POST | `/api/auth/register`, `/login`, `/logout`, `/password`, `/unlink`, `/profile`, `/delete` | аккаунт |
| GET/POST | `/api/auth/sessions`, `/api/auth/sessions/revoke` | устройства |
| GET | `/api/auth/{google,apple}/start` | OAuth (`mode=login\|link`) |

## Структура

```
server/
  server.js      HTTP-сервер, роутинг, сессии, CSRF, статика фронтенда
  auth.js        аккаунты: пароль, Google, Apple, привязка способов, устройства
  anilibria.js   клиент AniLibria с кэшем, индекс каталога, формула рейтинга
  recommend.js   рекомендации, топы, похожие
  store.js       хранилище data/db.json: пользователи, сессии, индексы входа, слияние гостя
scripts/dev.mjs  локальная разработка (API + Vite, если есть ./frontend)
```
