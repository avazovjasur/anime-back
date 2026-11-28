// Рекомендации: профиль вкуса по жанрам из истории/лайков/избранного + качество тайтла
export const ECCHI_GENRE = 23;

function seedsOf(u) {
  const seeds = new Map(); // id -> { release, w }
  const add = (id, release, w) => {
    if (!release) return;
    const s = seeds.get(id) || { release, w: 0 };
    s.w += w;
    seeds.set(id, s);
  };
  for (const [id, p] of Object.entries(u.progress)) {
    const watched = Object.values(p.episodes || {}).filter((e) => e.d && e.t / e.d > 0.8).length;
    const total = p.release?.episodes_total || Math.max(watched, 1);
    const frac = Math.min(1, watched / total);
    const ageDays = (Date.now() - (p.last?.at || 0)) / 864e5;
    const recency = Math.max(0.4, 1 - ageDays / 120);
    add(id, p.release, (0.6 + frac * 2) * recency);
  }
  for (const [id, f] of Object.entries(u.favorites)) add(id, f.release, 2);
  for (const [id, r] of Object.entries(u.reactions)) {
    const rel = u.progress[id]?.release || u.favorites[id]?.release || u.reactCache?.[id];
    add(id, rel, r > 0 ? 3 : -3);
  }
  return seeds;
}

export function recommend(u, items, { limit = 24, adult = false } = {}) {
  const seeds = seedsOf(u);
  const pool = items.filter(
    (it) =>
      !seeds.has(String(it.id)) &&
      !u.hidden[it.id] &&
      (adult || !it.is_adult)
  );

  if (!seeds.size) return { personal: false, items: starter(pool, limit) };

  // профиль жанров
  const pref = new Map();
  for (const { release, w } of seeds.values()) {
    const gs = release.genres || [];
    for (const g of gs) pref.set(g.id, (pref.get(g.id) || 0) + w / Math.sqrt(gs.length || 1));
  }
  const maxPref = Math.max(...pref.values(), 0.0001);
  for (const [k, v] of pref) pref.set(k, v / maxPref);

  const positives = [...seeds.values()].filter((s) => s.w > 0);
  const scores = pool.map((it) => {
    const gs = it.genres || [];
    let taste = 0;
    for (const g of gs) taste += pref.get(g.id) || 0;
    taste /= Math.sqrt(gs.length || 1);
    const quality = (it.score - 5) / 4; // ~0..1
    // объяснение: самый похожий из понравившихся
    let because = null, best = 0;
    for (const s of positives) {
      const sg = new Set((s.release.genres || []).map((g) => g.id));
      const overlap = gs.filter((g) => sg.has(g.id)).length;
      const sim = overlap / Math.sqrt((sg.size || 1) * (gs.length || 1));
      if (sim * s.w > best) { best = sim * s.w; because = s.release.title; }
    }
    return { it, s: taste * 0.65 + quality * 0.35, because };
  });

  scores.sort((a, b) => b.s - a.s);
  // немного разнообразия: не более 3 подряд с одинаковым главным жанром
  const out = [], streak = new Map();
  for (const x of scores) {
    const g = x.it.genres[0]?.id;
    if ((streak.get(g) || 0) >= 3 && out.length < limit - 2) continue;
    streak.set(g, (streak.get(g) || 0) + 1);
    out.push({ ...x.it, because: x.because });
    if (out.length >= limit) break;
  }
  const topGenres = [...pref.entries()].filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([id]) => id);
  return { personal: true, items: out, topGenres };
}

// Подборка для новичка: свежие сильные тайтлы разных жанров, не пересекается с «Хитами всех времён»
function starter(pool, limit) {
  const sorted = [...pool].sort((a, b) => b.score - a.score);
  const hits = new Set(sorted.slice(0, 24).map((x) => x.id));
  const minYear = new Date().getFullYear() - 7;
  const out = [];
  const perGenre = new Map();
  for (const it of sorted) {
    if (hits.has(it.id) || (it.year || 0) < minYear) continue;
    const g = it.genres[0]?.id;
    if ((perGenre.get(g) || 0) >= 2) continue;
    perGenre.set(g, (perGenre.get(g) || 0) + 1);
    out.push(it);
    if (out.length >= limit) break;
  }
  return out;
}

export function top(items, { genre = null, limit = 100, adult = false, types = null, ongoing = false, year = null } = {}) {
  return items
    .filter((it) => (genre ? it.genres.some((g) => g.id === genre) : true))
    .filter((it) => !types || types.includes(it.type_value))
    .filter((it) => !ongoing || it.is_ongoing)
    .filter((it) => !year || it.year === year)
    .filter((it) => adult || !it.is_adult)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

// Похожие: пересечение жанров (Жаккар) + качество; без других частей той же франшизы
export function similar(items, rel, { limit = 18, adult = false, exclude = new Set() } = {}) {
  const gs = new Set((rel.genres || []).map((g) => g.id));
  if (!gs.size) return [];
  const stem = (t) => String(t || '').toLowerCase().replace(/[^a-zа-яё0-9 ]/gi, '').split(' ').slice(0, 2).join(' ');
  const relStem = stem(rel.title);
  return items
    .filter((it) => it.id !== rel.id && !exclude.has(it.id) && (adult || !it.is_adult) && stem(it.title) !== relStem)
    .map((it) => {
      const ig = it.genres.map((g) => g.id);
      const inter = ig.filter((g) => gs.has(g)).length;
      const jac = inter / (gs.size + ig.length - inter || 1);
      return { it, s: jac * 0.7 + ((it.score - 5) / 4) * 0.3, inter };
    })
    .filter((x) => x.inter >= Math.min(2, gs.size))
    .sort((a, b) => b.s - a.s)
    .slice(0, limit)
    .map((x) => x.it);
}
