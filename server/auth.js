// Аккаунты: логин+пароль, Google и Apple (OAuth 2.0 / OpenID Connect), без внешних зависимостей.
// К одному аккаунту можно привязать все три способа входа — так его невозможно «потерять».
import crypto from 'node:crypto';
import fs from 'node:fs';

const env = (k) => (process.env[k] || '').trim();

export const providers = () => ({
  google: !!(env('GOOGLE_CLIENT_ID') && env('GOOGLE_CLIENT_SECRET')),
  apple: !!(env('APPLE_CLIENT_ID') && env('APPLE_TEAM_ID') && env('APPLE_KEY_ID') && (env('APPLE_PRIVATE_KEY') || env('APPLE_PRIVATE_KEY_PATH'))),
});

export const isGuest = (u) => !u.auth?.password && !u.auth?.google && !u.auth?.apple;

export function accountInfo(u, uid) {
  if (!u) return null;
  const a = u.auth || {};
  const p = u.profile || {};
  let episodes = 0, seconds = 0;
  for (const pr of Object.values(u.progress || {})) {
    for (const e of Object.values(pr.episodes || {})) {
      seconds += Math.min(e.t || 0, e.d || e.t || 0);
      if (e.d && e.t / e.d > 0.8) episodes++;
    }
  }
  return {
    id: uid,
    guest: isGuest(u),
    name: p.name || a.password?.login || a.google?.name || (a.google?.email || a.apple?.email || '').split('@')[0] || '',
    avatar: p.avatar || a.google?.picture || null,
    email: p.email || a.google?.email || a.apple?.email || null,
    createdAt: u.createdAt,
    methods: {
      password: a.password ? { login: a.password.login, at: a.password.at } : null,
      google: a.google ? { email: a.google.email, at: a.google.at } : null,
      apple: a.apple ? { email: a.apple.email, at: a.apple.at } : null,
    },
    stats: {
      titles: Object.keys(u.progress || {}).length,
      episodes,
      hours: Math.round(seconds / 360) / 10,
      favorites: Object.keys(u.favorites || {}).length,
    },
  };
}

// ---------- пароли ----------
const scrypt = (pw, salt) => new Promise((res, rej) => crypto.scrypt(pw, salt, 64, { N: 16384, r: 8, p: 1 }, (e, k) => (e ? rej(e) : res(k))));
async function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('base64');
  return { salt, hash: (await scrypt(pw, salt)).toString('base64') };
}
async function checkPassword(pw, rec) {
  if (!rec?.hash) return false;
  const k = await scrypt(pw, rec.salt);
  const h = Buffer.from(rec.hash, 'base64');
  return h.length === k.length && crypto.timingSafeEqual(h, k);
}
const LOGIN_RE = /^(?:[a-z0-9_.-]{3,32}|[^\s@]+@[^\s@]+\.[^\s@]+)$/i;
const normLogin = (s) => String(s || '').trim().toLowerCase();

// простая защита от перебора: 10 неудачных попыток на IP за 10 минут
const attempts = new Map();
function limited(ip) {
  const a = attempts.get(ip);
  return a && a.n >= 10 && Date.now() < a.until;
}
function fail(ip) {
  const a = attempts.get(ip);
  if (!a || Date.now() > a.until) attempts.set(ip, { n: 1, until: Date.now() + 600_000 });
  else a.n++;
}

// ---------- OAuth ----------
const states = new Map(); // state -> { provider, mode, sid, ret, verifier, exp }
setInterval(() => { for (const [k, v] of states) if (v.exp < Date.now()) states.delete(k); }, 60_000).unref();

const b64url = (buf) => Buffer.from(buf).toString('base64url');
const jwtPayload = (t) => JSON.parse(Buffer.from(String(t).split('.')[1] || '', 'base64url').toString('utf8') || '{}');
const safeReturn = (r) => (typeof r === 'string' && r.startsWith('/') && !r.startsWith('//') ? r : '/me');

function appleClientSecret() {
  const pem = env('APPLE_PRIVATE_KEY') ? env('APPLE_PRIVATE_KEY').replace(/\\n/g, '\n') : fs.readFileSync(env('APPLE_PRIVATE_KEY_PATH'), 'utf8');
  const now = Math.floor(Date.now() / 1000);
  const head = b64url(JSON.stringify({ alg: 'ES256', kid: env('APPLE_KEY_ID') }));
  const body = b64url(JSON.stringify({ iss: env('APPLE_TEAM_ID'), iat: now, exp: now + 300, aud: 'https://appleid.apple.com', sub: env('APPLE_CLIENT_ID') }));
  const sig = crypto.sign('sha256', Buffer.from(`${head}.${body}`), { key: crypto.createPrivateKey(pem), dsaEncoding: 'ieee-p1363' });
  return `${head}.${body}.${b64url(sig)}`;
}

async function tokenRequest(url, params) {
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body: new URLSearchParams(params) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.id_token) throw new Error(j.error_description || j.error || 'token_exchange_failed');
  return j;
}

// id_token получен напрямую от провайдера по TLS с нашим client_secret — проверяем aud/iss/exp
function checkIdToken(p, aud, issuers) {
  if (p.aud !== aud && !(Array.isArray(p.aud) && p.aud.includes(aud))) throw new Error('bad_audience');
  if (!issuers.includes(p.iss)) throw new Error('bad_issuer');
  if (p.exp && p.exp * 1000 < Date.now() - 60_000) throw new Error('token_expired');
  if (!p.sub) throw new Error('no_subject');
}

// ======================================================================
export function registerAuthRoutes(route, { store, startSession, clearSession, baseUrl }) {
  const err = (status, error, message) => ({ status, body: { error, message } });

  // переключение на аккаунт: гостевые данные переносим, старую сессию закрываем
  function switchTo(ctx, targetUid) {
    if (ctx.uid !== targetUid) {
      const cur = store.getUser(ctx.uid);
      if (cur && isGuest(cur)) {
        store.merge(ctx.uid, targetUid);
        store.deleteUser(ctx.uid);
      } else store.deleteSession(ctx.sid);
    }
    startSession(ctx.res, targetUid, ctx.req);
  }

  route('GET', /^\/api\/auth\/me$/, async ({ u, uid }) => ({ account: accountInfo(u, uid), providers: providers() }));

  // ---------- регистрация по логину и паролю ----------
  route('POST', /^\/api\/auth\/register$/, async (ctx) => {
    const { u, uid, body } = ctx;
    const login = normLogin(body.login);
    const password = String(body.password || '');
    const name = String(body.name || '').trim().slice(0, 40);
    if (!LOGIN_RE.test(login)) return err(400, 'bad_login', 'Логин: 3–32 символа (буквы, цифры, _ . -) или e-mail');
    if (password.length < 8) return err(400, 'weak_password', 'Пароль должен быть не короче 8 символов');
    if (store.findBy('login', login)) return err(409, 'login_taken', 'Этот логин уже занят');
    // гость превращается в аккаунт — вся история остаётся; вошедший пользователь получает новый аккаунт
    let target = uid;
    if (!isGuest(u)) {
      target = crypto.randomUUID();
      store.user(target);
    }
    const t = store.user(target);
    t.auth.password = { login, ...(await hashPassword(password)), at: Date.now() };
    if (name) t.profile.name = name;
    if (login.includes('@')) t.profile.email ||= login;
    store.setIndex('login', login, target);
    if (target !== uid) switchTo(ctx, target);
    else { store.deleteSession(ctx.sid); startSession(ctx.res, target, ctx.req); } // новая сессия после смены привилегий
    return { account: accountInfo(t, target) };
  });

  // ---------- вход по логину и паролю ----------
  route('POST', /^\/api\/auth\/login$/, async (ctx) => {
    const ip = ctx.ip || ctx.req.socket.remoteAddress; // реальный IP за прокси (см. TRUST_PROXY)
    if (limited(ip)) return err(429, 'too_many', 'Слишком много попыток. Подождите 10 минут');
    const login = normLogin(ctx.body.login);
    const target = store.findBy('login', login);
    const t = target && store.getUser(target);
    if (!t || !(await checkPassword(String(ctx.body.password || ''), t.auth?.password))) {
      fail(ip);
      return err(401, 'bad_credentials', 'Неверный логин или пароль');
    }
    attempts.delete(ip);
    switchTo(ctx, target);
    return { account: accountInfo(t, target) };
  });

  route('POST', /^\/api\/auth\/logout$/, async (ctx) => {
    store.deleteSession(ctx.sid);
    clearSession(ctx.res);
    return { ok: true };
  });

  // ---------- профиль ----------
  route('POST', /^\/api\/auth\/profile$/, async ({ u, uid, body }) => {
    if (isGuest(u)) return err(403, 'guest', 'Сначала создайте аккаунт');
    if ('name' in body) u.profile.name = String(body.name || '').trim().slice(0, 40);
    store.save();
    return { account: accountInfo(u, uid) };
  });

  // ---------- пароль: задать (если входили через Google/Apple) или сменить ----------
  route('POST', /^\/api\/auth\/password$/, async (ctx) => {
    const { u, uid, body } = ctx;
    if (isGuest(u)) return err(403, 'guest', 'Сначала создайте аккаунт');
    const password = String(body.password || '');
    if (password.length < 8) return err(400, 'weak_password', 'Пароль должен быть не короче 8 символов');
    if (u.auth.password) {
      if (!(await checkPassword(String(body.current || ''), u.auth.password))) return err(401, 'bad_current', 'Текущий пароль указан неверно');
      Object.assign(u.auth.password, await hashPassword(password), { at: Date.now() });
      store.deleteSessionsOf(uid, ctx.sid); // смена пароля — выходим на остальных устройствах
    } else {
      const login = normLogin(body.login);
      if (!LOGIN_RE.test(login)) return err(400, 'bad_login', 'Логин: 3–32 символа (буквы, цифры, _ . -) или e-mail');
      if (store.findBy('login', login)) return err(409, 'login_taken', 'Этот логин уже занят');
      u.auth.password = { login, ...(await hashPassword(password)), at: Date.now() };
      store.setIndex('login', login, uid);
    }
    store.save();
    return { account: accountInfo(u, uid) };
  });

  // ---------- отвязка способа входа (последний отвязать нельзя) ----------
  route('POST', /^\/api\/auth\/unlink$/, async ({ u, uid, body }) => {
    const p = body.provider;
    if (!['password', 'google', 'apple'].includes(p) || !u.auth[p]) return err(400, 'not_linked', 'Этот способ входа не привязан');
    const left = ['password', 'google', 'apple'].filter((k) => k !== p && u.auth[k]);
    if (!left.length) return err(400, 'last_method', 'Нельзя отвязать единственный способ входа — иначе вы потеряете аккаунт');
    if (p === 'password') store.delIndex('login', u.auth.password.login);
    else store.delIndex(p, u.auth[p].sub);
    delete u.auth[p];
    store.save();
    return { account: accountInfo(u, uid) };
  });

  // ---------- устройства ----------
  route('GET', /^\/api\/auth\/sessions$/, async ({ uid, sid }) => ({
    sessions: store.sessionsOf(uid)
      .sort((a, b) => b.seenAt - a.seenAt)
      .map((s) => ({ id: crypto.createHash('sha256').update(s.sid).digest('hex').slice(0, 16), current: s.sid === sid, ua: s.ua, createdAt: s.createdAt, seenAt: s.seenAt })),
  }));
  route('POST', /^\/api\/auth\/sessions\/revoke$/, async ({ uid, sid, body }) => {
    if (body.all) store.deleteSessionsOf(uid, sid);
    else {
      const s = store.sessionsOf(uid).find((x) => crypto.createHash('sha256').update(x.sid).digest('hex').slice(0, 16) === body.id);
      if (s && s.sid !== sid) store.deleteSession(s.sid);
    }
    return { ok: true };
  });

  // ---------- удаление аккаунта ----------
  route('POST', /^\/api\/auth\/delete$/, async (ctx) => {
    if (ctx.body.confirm !== 'УДАЛИТЬ') return err(400, 'confirm', 'Подтвердите удаление');
    store.deleteUser(ctx.uid);
    clearSession(ctx.res);
    return { ok: true };
  });

  // ======================= OAuth: Google и Apple =======================
  function start(provider) {
    return async ({ q, sid, req }) => {
      if (!providers()[provider]) return { redirect: `/me?auth_error=${provider}_disabled` };
      const state = b64url(crypto.randomBytes(24));
      const verifier = b64url(crypto.randomBytes(32));
      const mode = q.get('mode') === 'link' ? 'link' : 'login';
      // фронт присылает свой адрес (?origin=): сайт может быть открыт на нескольких адресах (Vercel, свой домен),
      // а Vercel не передаёт исходный Host. Принимается только адрес из списка своих сайтов (PUBLIC_URL)
      const redirectUri = `${baseUrl(req, q.get('origin'))}/api/auth/${provider}/callback`;
      // sid храним в state: Apple возвращает пользователя POST-запросом с другого сайта, куда cookie SameSite=Lax не приходят
      states.set(state, { provider, mode, sid, ret: safeReturn(q.get('return')), verifier, redirectUri, exp: Date.now() + 600_000 });
      if (provider === 'google') {
        const p = new URLSearchParams({
          client_id: env('GOOGLE_CLIENT_ID'), redirect_uri: redirectUri, response_type: 'code', scope: 'openid email profile',
          state, prompt: 'select_account', code_challenge: b64url(crypto.createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256',
        });
        return { redirect: `https://accounts.google.com/o/oauth2/v2/auth?${p}` };
      }
      const p = new URLSearchParams({ client_id: env('APPLE_CLIENT_ID'), redirect_uri: redirectUri, response_type: 'code', response_mode: 'form_post', scope: 'name email', state });
      return { redirect: `https://appleid.apple.com/auth/authorize?${p}` };
    };
  }

  async function complete(ctx, provider, params) {
    const st = states.get(params.state);
    states.delete(params.state);
    if (!st || st.provider !== provider) return { redirect: '/me?auth_error=state' };
    const back = (qs) => ({ redirect: `${st.ret}${st.ret.includes('?') ? '&' : '?'}${qs}` });
    if (params.error) return back(`auth_error=${params.error === 'access_denied' || params.error === 'user_cancelled_authorize' ? 'cancelled' : 'provider'}`);
    try {
      let profile;
      if (provider === 'google') {
        const t = await tokenRequest('https://oauth2.googleapis.com/token', {
          code: params.code, client_id: env('GOOGLE_CLIENT_ID'), client_secret: env('GOOGLE_CLIENT_SECRET'),
          redirect_uri: st.redirectUri, grant_type: 'authorization_code', code_verifier: st.verifier,
        });
        const p = jwtPayload(t.id_token);
        checkIdToken(p, env('GOOGLE_CLIENT_ID'), ['accounts.google.com', 'https://accounts.google.com']);
        profile = { sub: p.sub, email: p.email_verified ? p.email : null, name: p.name, picture: p.picture };
      } else {
        const t = await tokenRequest('https://appleid.apple.com/auth/token', {
          code: params.code, client_id: env('APPLE_CLIENT_ID'), client_secret: appleClientSecret(), redirect_uri: st.redirectUri, grant_type: 'authorization_code',
        });
        const p = jwtPayload(t.id_token);
        checkIdToken(p, env('APPLE_CLIENT_ID'), ['https://appleid.apple.com']);
        let name = '';
        try { const usr = JSON.parse(params.user || '{}'); name = [usr.name?.firstName, usr.name?.lastName].filter(Boolean).join(' '); } catch {}
        profile = { sub: p.sub, email: p.email || null, name };
      }

      // текущий посетитель — по sid, сохранённому в state
      const s = store.session(st.sid);
      const curUid = s?.uid || null;
      const cur = curUid && store.getUser(curUid);
      const owner = store.findBy(provider, profile.sub);
      const c = { ...ctx, uid: curUid || ctx.uid, sid: st.sid || ctx.sid };
      const attach = (u, uid) => {
        u.auth[provider] = { sub: profile.sub, email: profile.email, name: profile.name, picture: profile.picture, at: Date.now() };
        if (!u.profile.name && profile.name) u.profile.name = profile.name;
        if (!u.profile.email && profile.email) u.profile.email = profile.email;
        if (!u.profile.avatar && profile.picture) u.profile.avatar = profile.picture;
        store.setIndex(provider, profile.sub, uid);
        store.save();
      };

      // привязка к уже вошедшему аккаунту
      if (st.mode === 'link' && cur && !isGuest(cur)) {
        if (owner && owner !== curUid) return back('auth_error=already_linked');
        if (!owner) attach(cur, curUid);
        return back(`linked=${provider}`);
      }
      // вход в существующий аккаунт
      if (owner) {
        switchTo(c, owner);
        return back('auth=ok');
      }
      // новый способ входа: гость становится аккаунтом (история сохраняется), иначе — новый аккаунт
      if (cur && isGuest(cur)) {
        attach(cur, curUid);
        store.deleteSession(st.sid);
        startSession(ctx.res, curUid, ctx.req);
        return back('auth=new');
      }
      if (cur && !isGuest(cur)) {
        attach(cur, curUid);
        return back(`linked=${provider}`);
      }
      const nu = crypto.randomUUID();
      attach(store.user(nu), nu);
      startSession(ctx.res, nu, ctx.req);
      return back('auth=new');
    } catch (e) {
      console.error(`[auth] ${provider}:`, e.message);
      return back('auth_error=provider');
    }
  }

  route('GET', /^\/api\/auth\/google\/start$/, start('google'));
  route('GET', /^\/api\/auth\/apple\/start$/, start('apple'));
  route('GET', /^\/api\/auth\/google\/callback$/, (ctx) => complete(ctx, 'google', Object.fromEntries(ctx.q)));
  route('POST', /^\/api\/auth\/apple\/callback$/, (ctx) => complete(ctx, 'apple', ctx.body || {}));
}
