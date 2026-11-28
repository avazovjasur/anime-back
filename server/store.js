// Файловое хранилище (data/db.json), без зависимостей.
// users    — данные пользователя (история, избранное, настройки) + способы входа и профиль
// sessions — sid -> { uid, createdAt, seenAt, ua }
// index    — быстрый поиск аккаунта по способу входа: login / google / apple -> uid
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const SESSION_TTL = 1000 * 3600 * 24 * 365; // год

export function createStore(dataDir) {
  const file = path.join(dataDir, 'db.json');
  fs.mkdirSync(dataDir, { recursive: true });
  let db = { users: {}, sessions: {}, index: { login: {}, google: {}, apple: {} } };
  try {
    db = { ...db, ...JSON.parse(fs.readFileSync(file, 'utf8')) };
    db.sessions ||= {};
    db.index ||= {};
    for (const k of ['login', 'google', 'apple']) db.index[k] ||= {};
  } catch {}

  let timer = null;
  const write = () => {
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(db));
    fs.renameSync(tmp, file);
  };
  const save = () => {
    clearTimeout(timer);
    timer = setTimeout(() => { timer = null; write(); }, 400);
  };
  process.on('exit', () => timer && write());

  const blank = () => ({
    createdAt: Date.now(),
    progress: {}, // releaseId -> { episodes: { epId: {t, d, ordinal, at} }, last, release }
    favorites: {}, // releaseId -> { at, release }
    reactions: {}, // releaseId -> 1 | -1
    hidden: {},
    settings: { adult: false, quality: 720, autoplay: true, autoskip: false },
    auth: {}, // password: { login, hash, salt }, google: { sub, email }, apple: { sub, email }
    profile: {}, // name, avatar, email
  });

  const getUser = (uid) => db.users[uid] || null;
  const user = (uid) => {
    if (!db.users[uid]) {
      db.users[uid] = blank();
      save();
    }
    const u = db.users[uid];
    u.auth ||= {};
    u.profile ||= {};
    return u;
  };

  // ---------- индекс способов входа ----------
  const findBy = (kind, key) => (key ? db.index[kind][String(key).toLowerCase()] || null : null);
  const setIndex = (kind, key, uid) => { db.index[kind][String(key).toLowerCase()] = uid; save(); };
  const delIndex = (kind, key) => { delete db.index[kind][String(key).toLowerCase()]; save(); };

  // ---------- сессии ----------
  function createSession(uid, ua = '') {
    const sid = crypto.randomBytes(32).toString('base64url');
    db.sessions[sid] = { uid, createdAt: Date.now(), seenAt: Date.now(), ua: String(ua).slice(0, 200) };
    save();
    return sid;
  }
  function session(sid) {
    const s = sid && db.sessions[sid];
    if (!s) return null;
    if (Date.now() - s.seenAt > SESSION_TTL || !db.users[s.uid]) {
      delete db.sessions[sid];
      save();
      return null;
    }
    if (Date.now() - s.seenAt > 60_000) { s.seenAt = Date.now(); save(); }
    return s;
  }
  const deleteSession = (sid) => { delete db.sessions[sid]; save(); };
  const sessionsOf = (uid) => Object.entries(db.sessions).filter(([, s]) => s.uid === uid).map(([sid, s]) => ({ sid, ...s }));
  function deleteSessionsOf(uid, exceptSid = null) {
    for (const [sid, s] of Object.entries(db.sessions)) if (s.uid === uid && sid !== exceptSid) delete db.sessions[sid];
    save();
  }

  // ---------- слияние гостя в аккаунт ----------
  function merge(fromUid, toUid) {
    const a = getUser(fromUid);
    const b = getUser(toUid);
    if (!a || !b || fromUid === toUid) return;
    for (const [id, p] of Object.entries(a.progress || {})) {
      const q = b.progress[id];
      if (!q) { b.progress[id] = p; continue; }
      for (const [epId, e] of Object.entries(p.episodes || {})) {
        const f = q.episodes[epId];
        if (!f || (e.at || 0) > (f.at || 0)) q.episodes[epId] = e;
      }
      if ((p.last?.at || 0) > (q.last?.at || 0)) q.last = p.last;
      q.release ||= p.release;
      q.dismissed = q.dismissed && p.dismissed;
    }
    for (const [id, f] of Object.entries(a.favorites || {})) b.favorites[id] ||= f;
    for (const [id, r] of Object.entries(a.reactions || {})) if (!(id in b.reactions)) b.reactions[id] = r;
    for (const id of Object.keys(a.hidden || {})) b.hidden[id] = true;
    b.reactCache = { ...(a.reactCache || {}), ...(b.reactCache || {}) };
    if (a.settings?.adult) b.settings.adult = true;
    save();
  }

  function deleteUser(uid) {
    const u = getUser(uid);
    if (!u) return;
    if (u.auth?.password) delIndex('login', u.auth.password.login);
    if (u.auth?.google) delIndex('google', u.auth.google.sub);
    if (u.auth?.apple) delIndex('apple', u.auth.apple.sub);
    deleteSessionsOf(uid);
    delete db.users[uid];
    save();
  }

  return { user, getUser, save, findBy, setIndex, delIndex, createSession, session, deleteSession, sessionsOf, deleteSessionsOf, merge, deleteUser };
}
