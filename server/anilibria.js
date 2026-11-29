// Клиент AniLibria API v1 + кэш + локальный индекс всего каталога
import fs from 'node:fs/promises';
import path from 'node:path';

export const API = 'https://anilibria.top/api/v1';
export const HOST = 'https://anilibria.top';

const cache = new Map(); // url -> { exp, data }

export async function get(pathname, ttlSec = 300) {
  const url = pathname.startsWith('http') ? pathname : API + pathname;
  const hit = cache.get(url);
  if (hit && hit.exp > Date.now()) return hit.data;
  const res = await fetch(url, { headers: { Accept: 'application/json', 'User-Agent': 'YumeFlix/1.0 (+https://yumeflix.uz)' } });
  if (!res.ok) {
    const err = new Error(`AniLibria ${res.status} ${url}`);
    err.status = res.status;
    throw err;
  }
  const data = await res.json();
  cache.set(url, { exp: Date.now() + ttlSec * 1000, data });
  if (cache.size > 2000) cache.delete(cache.keys().next().value);
  return data;
}

const img = (p) => (p ? (p.startsWith('http') ? p : HOST + p) : null);

// Компактное представление релиза для карточек
export function slim(r) {
  if (!r) return null;
  const p = r.poster || {};
  return {
    id: r.id,
    alias: r.alias,
    title: r.name?.main,
    title_en: r.name?.english,
    year: r.year,
    type: r.type?.description || r.type?.value,
    type_value: r.type?.value,
    season: r.season?.description,
    season_value: r.season?.value,
    poster: img(p.optimized?.src || p.src),
    poster_small: img(p.optimized?.preview || p.preview || p.src),
    // крошечная версия (~250 байт): размытая заглушка, пока грузится постер (эффект как BlurHash у Wolt)
    poster_thumb: img(p.optimized?.thumbnail || p.thumbnail),
    genres: (r.genres || []).map((g) => ({ id: g.id, name: g.name })),
    age: r.age_rating?.label,
    age_value: r.age_rating?.value,
    is_adult: !!r.age_rating?.is_adult,
    shiki: r.shikimori?.rating || null,
    shiki_votes: r.shikimori?.votes || 0,
    mal: r.mal?.rating || null,
    mal_votes: r.mal?.votes || 0,
    lib_rating: r.rating?.average || null,
    lib_votes: r.rating?.votes || 0,
    favorites: r.added_in_users_favorites || 0,
    episodes_total: r.episodes_total,
    is_ongoing: !!r.is_ongoing,
    fresh_at: r.fresh_at,
    duration: r.average_duration_of_episode,
    description: r.description ? r.description.slice(0, 320) : '',
  };
}

export function full(r) {
  const s = slim(r);
  s.description = r.description || '';
  s.background = img(r.background_covers?.[0]?.optimized?.src || r.background_covers?.[0]?.src) || null;
  s.publish_day = r.publish_day?.description;
  s.notification = r.notification;
  // команда релиза, сгруппированная по ролям: [{ role: 'Озвучка', names: [...] }]
  const team = new Map();
  for (const m of r.members || []) {
    const role = m.role?.description || 'Команда';
    if (!team.has(role)) team.set(role, []);
    if (m.nickname) team.get(role).push(m.nickname);
  }
  s.team = [...team].map(([role, names]) => ({ role, names }));
  s.age_label = r.age_rating?.description;
  s.in_production = !!r.is_in_production;
  s.updated_at = r.fresh_at || r.updated_at;
  s.episodes = (r.episodes || [])
    .slice()
    .sort((a, b) => (a.sort_order ?? a.ordinal) - (b.sort_order ?? b.ordinal))
    .map((e) => ({
      id: e.id,
      ordinal: e.ordinal,
      name: e.name,
      duration: e.duration,
      preview: img(e.preview?.optimized?.preview || e.preview?.preview || e.preview?.src),
      hls: { 480: e.hls_480, 720: e.hls_720, 1080: e.hls_1080 },
      opening: e.opening?.start != null ? e.opening : null,
      ending: e.ending?.start != null ? e.ending : null,
    }));
  s.blocked = !!(r.is_blocked_by_geo || r.is_blocked_by_copyrights);
  return s;
}

// ---------- Индекс каталога (нужен для хитов и рекомендаций) ----------
const INDEX_TTL = 12 * 3600 * 1000;
const INDEX_VERSION = 3; // увеличить при изменении полей slim() — индекс пересоберётся
let index = { builtAt: 0, items: [] };
let building = null;

export function getIndex() {
  return index;
}

export async function loadIndex(dataDir) {
  const file = path.join(dataDir, 'catalog-index.json');
  try {
    const raw = JSON.parse(await fs.readFile(file, 'utf8'));
    if (raw.items?.length) index = raw;
  } catch {}
  const stale = index.version !== INDEX_VERSION;
  if (stale && index.items.length) console.log('[index] формат индекса устарел — пересобираю');
  if (stale || Date.now() - index.builtAt > INDEX_TTL) {
    const p = rebuildIndex(file);
    if (!index.items.length) await p; // первый запуск — ждём
  }
  setInterval(() => rebuildIndex(file).catch(() => {}), INDEX_TTL).unref();
  return index;
}

async function rebuildIndex(file) {
  if (building) return building;
  building = (async () => {
    console.log('[index] собираю каталог AniLibria…');
    const first = await get('/anime/catalog/releases?limit=50&page=1', 60);
    const pages = first.meta.pagination.total_pages;
    const items = first.data.map(slim);
    let next = 2;
    const worker = async () => {
      while (next <= pages) {
        const n = next++;
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            const r = await get(`/anime/catalog/releases?limit=50&page=${n}`, 60);
            items.push(...r.data.map(slim));
            break;
          } catch (e) {
            await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
          }
        }
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    const uniq = [...new Map(items.map((i) => [i.id, i])).values()];
    for (const it of uniq) it.score = qualityScore(it);
    index = { version: INDEX_VERSION, builtAt: Date.now(), items: uniq };
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, JSON.stringify(index));
    console.log(`[index] готово: ${uniq.length} релизов`);
    return index;
  })().finally(() => (building = null));
  return building;
}

// Байесовская оценка: рейтинг Shikimori/MAL с поправкой на число голосов + популярность на AniLibria
export function qualityScore(it) {
  const C = 7.2, M = 3000;
  const v = it.shiki_votes || it.mal_votes || 0;
  const R = it.shiki || it.mal || (it.lib_rating ? it.lib_rating * 0.85 : C);
  const bayes = (v / (v + M)) * R + (M / (v + M)) * C;
  const pop = Math.log10((it.favorites || 0) + 10); // 1..~5
  return +(bayes * 0.75 + pop * 0.6).toFixed(4);
}
