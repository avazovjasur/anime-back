import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { get, slim, full, loadIndex, getIndex } from './anilibria.js';
import { createStore } from './store.js';
import { recommend, top, similar, ECCHI_GENRE } from './recommend.js';
import { registerAuthRoutes, accountInfo, providers } from './auth.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// ключи Google/Apple и прочие настройки — из .env (встроенная загрузка Node, без dotenv)
try { process.loadEnvFile(path.join(ROOT, '.env')); } catch {}

// собранный фронтенд (репозиторий anime-front): FRONTEND_DIST из .env или ./frontend/dist рядом с сервером
const PUBLIC = path.resolve(ROOT, process.env.FRONTEND_DIST || path.join('frontend', 'dist'));
// данные пользователей и кэш каталога. На Railway/Render это должен быть подключённый Volume (DATA_DIR=/data),
// иначе файловая система контейнера очищается при каждом деплое и аккаунты пропадут
const DATA = (() => {
  // DATA_DIR вручную, иначе путь подключённого Volume Railway (переменную задаёт сам Railway), иначе ./data
  const want = path.resolve(ROOT, process.env.DATA_DIR || process.env.RAILWAY_VOLUME_MOUNT_PATH || 'data');
  try {
    fs.mkdirSync(want, { recursive: true });
    fs.accessSync(want, fs.constants.W_OK);
    return want;
  } catch (e) {
    // не падаем (иначе деплой не пройдёт проверку живости), но громко предупреждаем
    const fallback = path.join(ROOT, 'data');
    console.error(`[data] ⚠ Папка ${want} недоступна для записи (${e.code}). Использую ${fallback} — данные НЕ сохранятся после передеплоя. Подключите Volume с mount path ${want}.`);
    fs.mkdirSync(fallback, { recursive: true });
    return fallback;
  }
})();
if (process.env.RAILWAY_ENVIRONMENT && !process.env.RAILWAY_VOLUME_MOUNT_PATH) {
  console.warn('[data] ⚠ На Railway не подключён Volume: аккаунты и история сотрутся при следующем деплое.');
}
const PORT = Number(process.env.PORT) || 3000;
// адрес без схемы («yumeflix.uz»), в кавычках или со слэшем на конце приводим к виду https://yumeflix.uz
const normOrigin = (raw, name) => {
  const s = String(raw || '').trim().replace(/^["']|["']$/g, '');
  if (!s) return '';
  try { return new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`).origin; }
  catch { if (name) console.error(`[config] ⚠ ${name}="${s}" — это не адрес сайта, игнорирую`); return ''; }
};
const csv = (v) => String(v || '').split(',');
// PUBLIC_URL — адреса, на которых открыт сайт, через запятую: первый основной (для него строятся ссылки по умолчанию),
// например «https://anime-front-two.vercel.app,https://yumeflix.uz». Фронт на Vercel ходит сюда через прокси,
// а Vercel не передаёт исходный Host — поэтому список задаётся явно
const PUBLIC_URLS = csv(process.env.PUBLIC_URL).map((x) => normOrigin(x, 'PUBLIC_URL')).filter(Boolean);
const PUBLIC_URL = PUBLIC_URLS[0] || '';
// свои сайты: PUBLIC_URL (+ www для доменов вида yumeflix.uz) и ALLOWED_ORIGINS
const SITE_ORIGINS = new Set([
  ...PUBLIC_URLS.flatMap((o) => {
    const u = new URL(o);
    return u.hostname.split('.').length === 2 ? [o, `${u.protocol}//www.${u.host}`] : [o];
  }),
  ...csv(process.env.ALLOWED_ORIGINS).map((x) => normOrigin(x, 'ALLOWED_ORIGINS')).filter(Boolean),
]);

const store = createStore(DATA);
const indexReady = loadIndex(DATA).catch((e) => console.error('[index] ошибка', e.message));

// ---------- helpers ----------
const send = (res, code, body, headers = {}) => {
  const isStr = typeof body === 'string' || Buffer.isBuffer(body);
  res.writeHead(code, { 'Content-Type': isStr ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(isStr ? body : JSON.stringify(body));
};
const readBody = (req) =>
  new Promise((resolve) => {
    let d = '';
    req.on('data', (c) => (d += d.length < 1e5 ? c : ''));
    req.on('end', () => {
      const type = req.headers['content-type'] || '';
      try {
        if (type.includes('application/x-www-form-urlencoded')) resolve(Object.fromEntries(new URLSearchParams(d)));
        else resolve(JSON.parse(d || '{}'));
      } catch { resolve({}); }
    });
  });
const cookies = (req) =>
  Object.fromEntries((req.headers.cookie || '').split(';').map((c) => c.trim().split('=').map((x) => { try { return decodeURIComponent(x); } catch { return x; } })).filter((x) => x[0]));

// базовый адрес сайта (для redirect_uri в OAuth):
// 1) адрес, который прислал сам фронт (?origin=), если он в списке своих сайтов;
// 2) Origin/Referer запроса, если это один из своих сайтов; 3) основной PUBLIC_URL; 4) адрес из заголовков запроса
const baseUrl = (req, wanted) => {
  for (const c of [wanted, req.headers.origin, req.headers.referer]) {
    const o = normOrigin(c);
    if (o && SITE_ORIGINS.has(o)) return o;
  }
  if (PUBLIC_URL) return PUBLIC_URL;
  const proto = req.headers['x-forwarded-proto'] || (req.socket.encrypted ? 'https' : 'http');
  return `${proto}://${req.headers['x-forwarded-host'] || req.headers.host}`;
};
const secure = (req) => baseUrl(req).startsWith('https://');

// IP посетителя. За прокси (Vercel → Railway) socket видит адрес прокси, поэтому при TRUST_PROXY=1
// берём первый адрес из X-Forwarded-For (Vercel выставляет его сам, клиент подменить не может)
const clientIp = (req) =>
  (process.env.TRUST_PROXY === '1' && String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()) || req.socket.remoteAddress;

// с каких сайтов принимаем изменяющие запросы: свой хост и свои сайты (PUBLIC_URL + www, ALLOWED_ORIGINS)
function originAllowed(origin, req) {
  let o;
  try { o = new URL(origin); } catch { return false; }
  if (o.host === (req.headers['x-forwarded-host'] || req.headers.host)) return true;
  return SITE_ORIGINS.has(o.origin);
}

function addCookie(res, str) {
  const prev = res.getHeader('Set-Cookie');
  res.setHeader('Set-Cookie', [...(Array.isArray(prev) ? prev : prev ? [prev] : []), str]);
}
const sidCookie = (req, sid, maxAge) => `sid=${sid}; Path=/; Max-Age=${maxAge}; SameSite=Lax; HttpOnly${secure(req) ? '; Secure' : ''}`;
function startSession(res, uid, req) {
  const sid = store.createSession(uid, req.headers['user-agent']);
  addCookie(res, sidCookie(req, sid, 3600 * 24 * 365));
  return sid;
}
const clearSession = (res) => addCookie(res, 'sid=; Path=/; Max-Age=0; SameSite=Lax; HttpOnly');

// Кто это: по сессии. Старые гости с cookie uid переносятся на сессии без потери истории.
function identify(req, res) {
  const c = cookies(req);
  let s = store.session(c.sid);
  let sid = c.sid;
  if (!s) {
    const legacy = c.uid && /^[a-f0-9-]{36}$/.test(c.uid) && store.getUser(c.uid) ? c.uid : null;
    const uid = legacy || crypto.randomUUID();
    store.user(uid);
    sid = startSession(res, uid, req);
    if (c.uid) addCookie(res, 'uid=; Path=/; Max-Age=0');
    s = store.session(sid);
  }
  return { uid: s.uid, sid, u: store.user(s.uid) };
}

async function releaseSlim(id) {
  const fromIndex = getIndex().items.find((i) => String(i.id) === String(id));
  if (fromIndex) return fromIndex;
  try { return slim(await get(`/anime/releases/${id}`, 3600)); } catch { return null; }
}

function continueList(u) {
  return Object.entries(u.progress)
    .filter(([, p]) => p.last && p.release && !p.dismissed)
    .map(([id, p]) => {
      const done = p.last.d && p.last.t / p.last.d > 0.92;
      const total = p.release.episodes_total;
      const finished = done && total && p.last.ordinal >= total && !p.release.is_ongoing;
      return {
        ...p.release,
        progress: {
          episodeId: p.last.epId,
          ordinal: p.last.ordinal,
          t: p.last.t,
          d: p.last.d,
          at: p.last.at,
          nextOrdinal: done ? p.last.ordinal + 1 : null,
          watchedCount: Object.values(p.episodes || {}).filter((e) => e.d && e.t / e.d > 0.8).length,
          finished: !!finished,
        },
      };
    })
    .filter((x) => !x.progress.finished)
    .sort((a, b) => b.progress.at - a.progress.at);
}

function userState(u, id) {
  const p = u.progress[id];
  return {
    favorite: !!u.favorites[id],
    reaction: u.reactions[id] || 0,
    last: p?.last || null,
    episodes: p?.episodes || {},
  };
}

// ---------- API ----------
const routes = [];
const route = (method, re, fn) => routes.push({ method, re, fn });

route('GET', /^\/api\/references$/, async () => {
  const [genres, years, types, sorting, seasons, ages] = await Promise.all([
    get('/anime/catalog/references/genres', 86400),
    get('/anime/catalog/references/years', 86400),
    get('/anime/catalog/references/types', 86400),
    get('/anime/catalog/references/sorting', 86400),
    get('/anime/catalog/references/seasons', 86400).catch(() => []),
    get('/anime/catalog/references/age-ratings', 86400).catch(() => []),
  ]);
  // количество тайтлов в жанре — из индекса (для подсказок в селекте)
  const counts = new Map();
  for (const it of getIndex().items) for (const g of it.genres) counts.set(g.id, (counts.get(g.id) || 0) + 1);
  return {
    genres: genres.map((g) => ({ id: g.id, name: g.name, count: counts.get(g.id) || 0 })),
    years, types, sorting, seasons,
    ages: ages.map((a) => ({ value: a.value, label: a.label })),
  };
});

route('GET', /^\/api\/home$/, async ({ u }) => {
  await indexReady;
  const items = getIndex().items;
  const latest = await get('/anime/releases/latest?limit=24', 600).catch(() => []);
  const rec = recommend(u, items, { limit: 24, adult: u.settings.adult });
  const ongoing = items.filter((i) => i.is_ongoing).sort((a, b) => b.score - a.score).slice(0, 24);
  return {
    continue: continueList(u).slice(0, 20),
    recommended: rec,
    hits: top(items, { limit: 24, adult: u.settings.adult }),
    latest: latest.map((r) => ({ ...slim(r), latest_episode: r.latest_episode?.ordinal })),
    ongoing,
    ecchi: u.settings.adult ? top(items, { genre: ECCHI_GENRE, limit: 24, adult: true }) : [],
    ecchiLocked: !u.settings.adult,
  };
});

route('GET', /^\/api\/top$/, async ({ q, u }) => {
  await indexReady;
  const genre = q.get('genre') ? Number(q.get('genre')) : null;
  if (genre === ECCHI_GENRE && !u.settings.adult) return { status: 403, body: { error: 'age_gate' } };
  const year = q.get('year') ? Number(q.get('year')) : null;
  const types = q.get('types') ? q.get('types').split(',').filter(Boolean) : null;
  const ongoing = q.get('ongoing') === '1';
  const items = top(getIndex().items, {
    genre, year, types, ongoing,
    limit: Math.min(200, Number(q.get('limit')) || 100),
    adult: u.settings.adult || genre === ECCHI_GENRE,
  });
  return { items, total: items.length };
});

route('GET', /^\/api\/catalog$/, async ({ q }) => {
  const p = new URLSearchParams({ limit: '30', page: q.get('page') || '1' });
  if (q.get('genres')) p.set('f[genres]', q.get('genres'));
  if (q.get('sort')) p.set('f[sorting]', q.get('sort'));
  if (q.get('search')) p.set('f[search]', q.get('search'));
  if (q.get('from')) p.set('f[years][from_year]', q.get('from'));
  if (q.get('to')) p.set('f[years][to_year]', q.get('to'));
  const multi = (key, param) => { for (const v of (q.get(key) || '').split(',').filter(Boolean)) p.append(param, v); };
  multi('types', 'f[types][]');
  multi('seasons', 'f[seasons][]');
  multi('ages', 'f[age_ratings][]');
  // status: ongoing | finished (старый параметр ongoing=1 тоже поддерживаем)
  const status = q.get('status') || (q.get('ongoing') === '1' ? 'ongoing' : '');
  if (status === 'ongoing') p.append('f[publish_statuses][]', 'IS_ONGOING');
  if (status === 'finished') p.append('f[publish_statuses][]', 'IS_NOT_ONGOING');
  const r = await get('/anime/catalog/releases?' + p.toString(), 600);
  return { items: r.data.map(slim), page: r.meta.pagination.current_page, pages: r.meta.pagination.total_pages, total: r.meta.pagination.total };
});

route('GET', /^\/api\/search$/, async ({ q }) => {
  const query = (q.get('q') || '').trim();
  if (query.length < 2) return { items: [] };
  const r = await get('/app/search/releases?query=' + encodeURIComponent(query), 600);
  return { items: r.slice(0, 20).map(slim) };
});

route('GET', /^\/api\/random$/, async () => {
  const r = await get('/anime/releases/random?limit=1&_=' + Date.now(), 0);
  return slim(r[0]);
});

route('GET', /^\/api\/schedule$/, async () => {
  const r = await get('/anime/schedule/week', 1800);
  return {
    items: r.map((x) => ({
      ...slim(x.release),
      day: x.release.publish_day?.value,
      next_episode: x.next_release_episode_number,
      last_episode: x.published_release_episode?.ordinal,
    })),
  };
});

route('GET', /^\/api\/release\/([\w-]+)$/, async ({ m, u }) => {
  const r = await get(`/anime/releases/${m[1]}`, 900);
  const rel = full(r);
  let franchise = [];
  try {
    const fr = await get(`/anime/franchises/release/${rel.id}`, 3600);
    const f = fr?.[0];
    franchise = (f?.franchise_releases || [])
      .map((x) => x.release && { ...slim(x.release), current: x.release.id === rel.id })
      .filter(Boolean);
  } catch {}
  const exclude = new Set(franchise.map((f) => f.id));
  const sim = similar(getIndex().items, rel, { limit: 18, adult: u.settings.adult, exclude });
  return { ...rel, franchise, similar: sim, user: userState(u, String(rel.id)) };
});

route('GET', /^\/api\/me$/, async ({ u, uid }) => ({
  account: accountInfo(u, uid),
  providers: providers(),
  settings: u.settings,
  continue: continueList(u),
  favorites: Object.values(u.favorites).sort((a, b) => b.at - a.at).map((f) => f.release),
  history: Object.values(u.progress)
    .filter((p) => p.last && p.release)
    .sort((a, b) => b.last.at - a.last.at)
    .map((p) => ({ ...p.release, progress: { ordinal: p.last.ordinal, t: p.last.t, d: p.last.d, at: p.last.at } })),
}));

route('POST', /^\/api\/me\/progress$/, async ({ body, u }) => {
  const { releaseId, episodeId, ordinal, t, d } = body;
  if (!releaseId || !episodeId) return { status: 400, body: { error: 'bad_request' } };
  const id = String(releaseId);
  const p = (u.progress[id] ||= { episodes: {} });
  if (!p.release) p.release = await releaseSlim(id);
  const now = Date.now();
  const prev = p.episodes[episodeId];
  p.episodes[episodeId] = { t: Math.max(0, +t || 0), d: +d || prev?.d || 0, ordinal, at: now };
  p.last = { epId: episodeId, ordinal, t: +t || 0, d: +d || 0, at: now };
  p.dismissed = false;
  store.save();
  return { ok: true };
});

route('POST', /^\/api\/me\/dismiss$/, async ({ body, u }) => {
  const p = u.progress[String(body.releaseId)];
  if (p) { p.dismissed = true; store.save(); }
  return { ok: true };
});

route('POST', /^\/api\/me\/favorite$/, async ({ body, u }) => {
  const id = String(body.releaseId);
  if (body.on) u.favorites[id] = { at: Date.now(), release: await releaseSlim(id) };
  else delete u.favorites[id];
  store.save();
  return { ok: true, favorite: !!body.on };
});

route('POST', /^\/api\/me\/reaction$/, async ({ body, u }) => {
  const id = String(body.releaseId);
  const v = Math.sign(Number(body.value) || 0);
  if (v) {
    u.reactions[id] = v;
    (u.reactCache ||= {})[id] = await releaseSlim(id);
  } else delete u.reactions[id];
  store.save();
  return { ok: true, reaction: v };
});

route('POST', /^\/api\/me\/hide$/, async ({ body, u }) => {
  u.hidden[String(body.releaseId)] = true;
  store.save();
  return { ok: true };
});

route('POST', /^\/api\/me\/settings$/, async ({ body, u }) => {
  const allowed = ['adult', 'quality', 'autoplay', 'autoskip', 'autoskipEnding', 'volume', 'muted', 'speed', 'theater'];
  for (const k of allowed) if (k in body) u.settings[k] = body[k];
  store.save();
  return { settings: u.settings };
});

// ---------- аккаунты ----------
registerAuthRoutes(route, { store, startSession, clearSession, baseUrl });

// ---------- static ----------
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json', '.webmanifest': 'application/manifest+json',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.eot': 'application/vnd.ms-fontobject',
};

function serveStatic(req, res, pathname) {
  let file = path.normalize(path.join(PUBLIC, decodeURIComponent(pathname)));
  if (!file.startsWith(PUBLIC)) return send(res, 403, 'Forbidden');
  fs.stat(file, (err, st) => {
    if (err || st.isDirectory()) file = path.join(PUBLIC, 'index.html'); // SPA fallback
    if (!fs.existsSync(file)) {
      return send(res, 503, `Фронтенд не найден в ${PUBLIC}. Соберите anime-front (npm run build) и положите dist сюда или укажите путь в FRONTEND_DIST. API доступно по /api/.`);
    }
    const ext = path.extname(file);
    const immutable = pathname.startsWith('/assets/'); // у Vite хэш в имени файла
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': ext === '.html' ? 'no-cache' : immutable ? 'public, max-age=31536000, immutable' : 'public, max-age=300',
    });
    fs.createReadStream(file).pipe(res);
  });
}

// ошибка в одном запросе не должна ронять весь сервер (иначе Railway перезапускает контейнер)
process.on('unhandledRejection', (e) => console.error('[unhandled]', e));

http
  .createServer((req, res) =>
    handle(req, res).catch((e) => {
      console.error('[request]', req.method, req.url, e);
      if (!res.headersSent) send(res, 500, { error: 'internal' });
      else res.end();
    }),
  )
  .on('error', (e) => { console.error(`[server] не удалось занять порт ${PORT}:`, e.message); process.exit(1); })
  .listen(PORT, () => {
    const cfg = providers();
    console.log(`▶ YumeFlix API слушает порт ${PORT} (http://localhost:${PORT})`);
    console.log(`  данные: ${DATA}${process.env.RAILWAY_VOLUME_MOUNT_PATH ? ` · Volume: ${process.env.RAILWAY_VOLUME_MOUNT_PATH}` : ''}`);
    console.log(`  свои сайты: ${[...SITE_ORIGINS].join(', ') || '—'} · TRUST_PROXY: ${process.env.TRUST_PROXY === '1' ? 'да' : 'нет'} · Google: ${cfg.google ? 'да' : 'нет'} · Apple: ${cfg.apple ? 'да' : 'нет'}`);
  });

async function handle(req, res) {
    const url = new URL(req.url, 'http://x');
    if (!url.pathname.startsWith('/api/')) return serveStatic(req, res, url.pathname);

    // проверка живости для Railway/Render (без сессии и cookie)
    // via — что сервер видит за прокси (помогает проверить связку Vercel → Railway)
    if (url.pathname === '/api/health') {
      return send(res, 200, {
        ok: true,
        catalog: getIndex().items.length,
        uptime: Math.round(process.uptime()),
        via: { host: req.headers.host, forwardedHost: req.headers['x-forwarded-host'] || null, proto: req.headers['x-forwarded-proto'] || null, publicUrl: PUBLIC_URL || null, sites: [...SITE_ORIGINS], dataDir: DATA },
        // состояние настройки без самих секретов
        config: {
          volume: process.env.RAILWAY_ENVIRONMENT ? !!process.env.RAILWAY_VOLUME_MOUNT_PATH && DATA.startsWith(process.env.RAILWAY_VOLUME_MOUNT_PATH) : null,
          trustProxy: process.env.TRUST_PROXY === '1',
          ...providers(),
        },
      });
    }

    // CSRF: изменяющие запросы — только JSON и только со своего сайта (исключение — callback Apple, он приходит формой с appleid.apple.com)
    if (req.method === 'POST' && url.pathname !== '/api/auth/apple/callback') {
      const origin = req.headers.origin;
      if (origin && !originAllowed(origin, req)) return send(res, 403, { error: 'bad_origin' });
      if (!(req.headers['content-type'] || '').includes('application/json')) return send(res, 415, { error: 'json_only' });
    }

    const { u, uid, sid } = identify(req, res);
    for (const r of routes) {
      const m = r.method === req.method && url.pathname.match(r.re);
      if (!m) continue;
      try {
        const body = req.method === 'POST' ? await readBody(req) : null;
        const out = await r.fn({ m, q: url.searchParams, body, u, uid, sid, req, res, ip: clientIp(req) });
        if (out && out.redirect) { res.writeHead(302, { Location: out.redirect, 'Cache-Control': 'no-store' }); return res.end(); }
        if (out && out.status) return send(res, out.status, out.body);
        return send(res, 200, out ?? {});
      } catch (e) {
        console.error(e.message);
        return send(res, e.status === 404 ? 404 : 502, { error: e.message });
      }
    }
    send(res, 404, { error: 'not_found' });
}
