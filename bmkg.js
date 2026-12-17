// Pemuat data BMKG di browser.
// 1) Snapshot data/bmkg.json (ditulis GitHub Actions; satu origin, tanpa masalah CORS).
// 2) Pengambilan langsung dari www.bmkg.go.id; hanya berhasil bila BMKG mengizinkan CORS
//    untuk origin ini. Bila gagal, aplikasi tetap memakai snapshot.
import { ENDPOINTS, parseNowcastRss, parseCap, normalizeGempa, normalizeCuaca } from './bmkg-parse.js';

const withTimeout = (ms) => AbortSignal.timeout(ms);

export async function fetchSnapshot() {
  const res = await fetch(`bmkg.json?t=${Date.now()}`, { cache: 'no-store', signal: withTimeout(10000) });
  if (!res.ok) throw new Error(`snapshot HTTP ${res.status}`);
  return res.json();
}

async function getJson(url) {
  const res = await fetch(url, { signal: withTimeout(10000), headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}
async function getText(url) {
  const res = await fetch(url, { signal: withTimeout(10000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

/**
 * Ambil langsung. Mengembalikan {pack, ok, failed}: pack berisi hanya sumber yang berhasil.
 * Dipanggil jarang (batas BMKG 60 permintaan/menit/IP).
 */
export async function fetchLive(config) {
  const now = new Date().toISOString();
  const pack = { gempa: {}, cuaca: {}, meta: { resources: {} } };
  const failed = [];
  const tasks = [];

  for (const [key, name] of [['gempa', 'terbaru'], ['m5', 'm5'], ['dirasakan', 'dirasakan']]) {
    tasks.push(getJson(ENDPOINTS[key]).then((j) => {
      if (!normalizeGempa(j).length) throw new Error('kosong');
      pack.gempa[name] = j; pack.meta.resources[`gempa.${name}`] = now;
    }).catch((e) => failed.push(`gempa.${name}: ${e.message}`)));
  }

  tasks.push((async () => {
    const rss = parseNowcastRss(await getText(ENDPOINTS.nowcast));
    const items = await Promise.all(rss.items.slice(0, 20).map(async (it) => {
      if (!it.code) return it;
      try {
        const cap = parseCap(await getText(`${ENDPOINTS.nowcast}/${it.code}_alert.xml`));
        return { ...it, ...Object.fromEntries(Object.entries(cap).filter(([, v]) => v != null && !(typeof v === 'number' && Number.isNaN(v)))) };
      } catch { return it; }
    }));
    pack.nowcast = { lastBuild: rss.lastBuild, items };
    pack.meta.resources.nowcast = now;
  })().catch((e) => failed.push(`nowcast: ${e.message}`)));

  for (const loc of config.cuaca ?? []) {
    tasks.push(getJson(ENDPOINTS.cuaca(loc.adm4)).then((j) => {
      if (!normalizeCuaca(j).slots.length) throw new Error('kosong');
      pack.cuaca[loc.adm4] = j; pack.meta.resources[`cuaca.${loc.adm4}`] = now;
    }).catch((e) => failed.push(`cuaca.${loc.adm4}: ${e.message}`)));
  }

  await Promise.all(tasks);
  return { pack, ok: Object.keys(pack.meta.resources).length, failed };
}

/** Timpa snapshot dengan sumber yang berhasil diambil langsung. */
export function mergePacks(snapshot, live) {
  const out = JSON.parse(JSON.stringify(snapshot));
  out.meta = { ...(out.meta ?? {}), resources: { ...(out.meta?.resources ?? {}), ...live.meta.resources } };
  out.gempa = { ...(out.gempa ?? {}), ...live.gempa };
  if (live.nowcast) out.nowcast = live.nowcast;
  out.cuaca = { ...(out.cuaca ?? {}), ...live.cuaca };
  return out;
}
