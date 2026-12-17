// Mengambil data resmi BMKG dan menulis data/bmkg.json (dijalankan oleh GitHub Actions).
// Bila satu sumber gagal, nilai lama dipertahankan dan galat dicatat di meta.errors.
// Menghormati batas 60 permintaan/menit/IP: permintaan CAP diberi jeda.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ENDPOINTS, parseNowcastRss, parseCap, normalizeGempa, normalizeCuaca } from './bmkg-parse.js';

const root = dirname(fileURLToPath(import.meta.url));
const OUT = join(root, 'bmkg.json');
const HEADERS = { 'User-Agent': 'SPS-Peringatan-Dini/1.0 (proyek pembelajaran; sumber data: BMKG)', Accept: '*/*' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function get(url, kind) {
  const res = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} untuk ${url}`);
  return kind === 'json' ? res.json() : res.text();
}

const readJson = async (p, fallback) => { try { return JSON.parse(await readFile(p, 'utf8')); } catch { return fallback; } };

const config = await readJson(join(root, 'config.json'), { cuaca: [] });
const old = await readJson(OUT, {});
const pack = {
  meta: { ...(old.meta ?? {}), resources: { ...(old.meta?.resources ?? {}) }, errors: [] },
  gempa: { ...(old.gempa ?? {}) },
  nowcast: old.nowcast ?? { lastBuild: null, items: [] },
  cuaca: { ...(old.cuaca ?? {}) },
};
const nowIso = () => new Date().toISOString();
const fail = (name, e) => { pack.meta.errors.push(`${name}: ${e.message}`); console.error('GAGAL', name, e.message); };

// 1) Gempa bumi (3 daftar)
for (const key of ['gempa', 'm5', 'dirasakan']) {
  const name = key === 'gempa' ? 'terbaru' : key;
  try {
    const json = await get(ENDPOINTS[key], 'json');
    if (normalizeGempa(json).length === 0) throw new Error('struktur JSON tidak dikenali / kosong');
    pack.gempa[name] = json;
    pack.meta.resources[`gempa.${name}`] = nowIso();
  } catch (e) { fail(`gempa.${name}`, e); }
  await sleep(300);
}

// 2) Peringatan dini cuaca: RSS + detail CAP tiap item
try {
  const rss = parseNowcastRss(await get(ENDPOINTS.nowcast, 'text'));
  const items = [];
  for (const it of rss.items.slice(0, 40)) {
    let cap = {};
    if (it.code) {
      try { cap = parseCap(await get(`${ENDPOINTS.nowcast}/${it.code}_alert.xml`, 'text')); }
      catch (e) { fail(`cap.${it.code}`, e); }
      await sleep(1100);
    }
    items.push({ ...it, ...Object.fromEntries(Object.entries(cap).filter(([, v]) => v != null && !(typeof v === 'number' && Number.isNaN(v)))) });
  }
  pack.nowcast = { lastBuild: rss.lastBuild, items };
  pack.meta.resources.nowcast = nowIso();
  console.log(`nowcast: ${items.length} peringatan aktif`);
} catch (e) { fail('nowcast', e); }

// 3) Prakiraan cuaca per lokasi (kode adm4)
for (const loc of config.cuaca ?? []) {
  try {
    const json = await get(ENDPOINTS.cuaca(loc.adm4), 'json');
    if (normalizeCuaca(json).slots.length === 0) throw new Error('tidak ada slot prakiraan');
    pack.cuaca[loc.adm4] = json;
    pack.meta.resources[`cuaca.${loc.adm4}`] = nowIso();
  } catch (e) { fail(`cuaca.${loc.adm4}`, e); }
  await sleep(300);
}

pack.meta.fetchedAt = nowIso();
pack.meta.origin = pack.meta.errors.length && !Object.keys(pack.meta.resources).length ? 'seed' : 'actions';
pack.meta.source = 'BMKG (Badan Meteorologi, Klimatologi, dan Geofisika) - https://data.bmkg.go.id';


await writeFile(OUT, JSON.stringify(pack));
console.log(`Ditulis ${OUT}; galat: ${pack.meta.errors.length}`);
