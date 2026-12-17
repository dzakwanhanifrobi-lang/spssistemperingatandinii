// Parser data BMKG (tanpa DOM, jalan di browser dan Node).
// Endpoint resmi (https://www.bmkg.go.id/data/...):
//   /publik/gempa, /publik/gempa/m5, /publik/gempa/dirasakan     (JSON)
//   /alerts/nowcast/id (RSS) dan /alerts/nowcast/id/{kode}_alert.xml (CAP)
//   /publik/cuaca/{adm4}                                          (JSON)
// Wajib mencantumkan BMKG sebagai sumber data. Batas akses 60 permintaan/menit/IP.

export const BMKG_BASE = 'https://www.bmkg.go.id';
export const ENDPOINTS = {
  gempa: `${BMKG_BASE}/publik/gempa`,
  m5: `${BMKG_BASE}/publik/gempa/m5`,
  dirasakan: `${BMKG_BASE}/publik/gempa/dirasakan`,
  nowcast: `${BMKG_BASE}/alerts/nowcast/id`,
  cuaca: (adm4) => `${BMKG_BASE}/publik/cuaca/${encodeURIComponent(adm4)}`,
};
export const SHAKEMAP_URL = (file) => `https://cdn.bmkg.go.id/${file}`;

/* ---------------------------- Gempa bumi ---------------------------- */

/** Normalisasi respons {Infogempa:{gempa: objek | larik}} menjadi larik kejadian. */
export function normalizeGempa(json) {
  const g = json?.Infogempa?.gempa;
  const list = Array.isArray(g) ? g : g ? [g] : [];
  return list.map((q) => {
    const [lat, lon] = String(q.Coordinates ?? '').split(',').map(parseFloat);
    return {
      id: q.DateTime ?? `${q.Tanggal} ${q.Jam}`,
      time: Date.parse(q.DateTime),
      tanggal: q.Tanggal, jam: q.Jam,
      mag: parseFloat(q.Magnitude), depth: parseFloat(q.Kedalaman),
      lat, lon,
      wilayah: q.Wilayah ?? '',
      potensi: q.Potensi ?? '',
      dirasakan: q.Dirasakan ?? '',
      shakemap: q.Shakemap ?? '',
    };
  }).filter((q) => Number.isFinite(q.lat) && Number.isFinite(q.lon) && Number.isFinite(q.mag));
}

export function haversineKm(lat1, lon1, lat2, lon2) {
  const R = 6371, rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad, dLon = (lon2 - lon1) * rad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

/** Gabungkan beberapa daftar gempa, buang duplikat (kunci DateTime), urut terbaru dulu. */
export function mergeQuakes(...lists) {
  const map = new Map();
  for (const l of lists) for (const q of l) if (!map.has(q.id)) map.set(q.id, q);
  return [...map.values()].sort((a, b) => b.time - a.time);
}

export function isTsunamiPotential(q) {
  const p = (q?.potensi ?? '').toLowerCase();
  return /berpotensi tsunami/.test(p) && !/tidak berpotensi/.test(p);
}

/**
 * Apakah ada gempa BMKG yang memenuhi syarat memicu S1 virtual?
 * Syarat: magnitudo >= minMag, jarak <= radiusKm dari lokasi stasiun, umur <= maxAgeMin.
 */
export function quakeTrigger(quakes, { lat, lon, radiusKm, minMag, maxAgeMin }, nowMs = Date.now()) {
  const hits = quakes
    .map((q) => ({ q, distKm: haversineKm(lat, lon, q.lat, q.lon), ageMin: (nowMs - q.time) / 60000 }))
    .filter((x) => x.q.mag >= minMag && x.distKm <= radiusKm && x.ageMin >= 0 && x.ageMin <= maxAgeMin);
  hits.sort((a, b) => b.q.time - a.q.time);
  return hits.length ? { triggered: true, ...hits[0] } : { triggered: false };
}

/* ------------------------- Peringatan dini cuaca ------------------------- */

const unCdata = (s) => s.replace(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/, '$1').trim();
const decode = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

/** Ambil isi tag pertama; null bila tidak ada. */
export function xmlTag(xml, name) {
  const m = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i').exec(xml);
  return m ? decode(unCdata(m[1])) : null;
}

/** RSS daftar peringatan aktif -> {lastBuild, items[]} dengan kode CAP dari tautan. */
export function parseNowcastRss(xml) {
  const items = [];
  const re = /<item>([\s\S]*?)<\/item>/gi;
  let m;
  while ((m = re.exec(xml))) {
    const b = m[1];
    const link = xmlTag(b, 'link') ?? '';
    const title = xmlTag(b, 'title') ?? '';
    items.push({
      title, link,
      code: (/([A-Za-z0-9]+)_alert\.xml/.exec(link) || [])[1] ?? null,
      provinsi: (/\bdi\s+(.+)$/i.exec(title) || [])[1]?.trim() ?? null,
      description: xmlTag(b, 'description') ?? '',
      author: xmlTag(b, 'author') ?? '',
      pubDate: Date.parse(xmlTag(b, 'pubDate') ?? ''),
    });
  }
  const lb = Date.parse(xmlTag(xml, 'lastBuildDate') ?? '');
  return { lastBuild: Number.isFinite(lb) ? lb : null, items };
}

/** Detail CAP satu peringatan (tanpa poligon, supaya ringan). */
export function parseCap(xml) {
  const t = (n) => xmlTag(xml, n);
  const area = /<area>([\s\S]*?)<\/area>/i.exec(xml)?.[1] ?? '';
  return {
    identifier: t('identifier'),
    event: t('event'),
    urgency: t('urgency'), severity: t('severity'), certainty: t('certainty'),
    effective: Date.parse(t('effective') ?? ''), expires: Date.parse(t('expires') ?? ''),
    headline: t('headline'), senderName: t('senderName'),
    description: t('description'), web: t('web'),
    areaDesc: xmlTag(area, 'areaDesc'),
  };
}

/** Peringatan aktif pada waktu now. Bila CAP ada, pakai effective/expires; kalau tidak, pubDate + 3 jam. */
export function activeAlerts(items, nowMs = Date.now()) {
  return items.filter((a) => {
    const eff = Number.isFinite(a.effective) ? a.effective : a.pubDate;
    const exp = Number.isFinite(a.expires) ? a.expires : a.pubDate + 3 * 3600e3;
    return Number.isFinite(eff) && Number.isFinite(exp) && nowMs >= eff - 30 * 60e3 && nowMs <= exp;
  });
}

/** Peringatan hujan lebat/petir/angin kencang dianggap sinyal risiko banjir (S2 virtual). */
export const isFloodRiskAlert = (a) => /hujan\s*(lebat|sangat lebat)|banjir|petir/i.test(`${a.event ?? ''} ${a.title ?? ''} ${a.headline ?? ''}`);

/* ----------------------------- Prakiraan cuaca ----------------------------- */

export const WEATHER_HEAVY = new Set([65, 95, 96, 99]); // hujan lebat, hujan petir

/** Ratakan {lokasi, data:[{cuaca:[[...],[...]]}]} menjadi slot waktu terurut. */
export function normalizeCuaca(json) {
  const lokasi = json?.lokasi ?? json?.data?.[0]?.lokasi ?? {};
  const raw = (json?.data?.[0]?.cuaca ?? []).flat();
  const slots = raw.map((c) => {
    const iso = c.datetime ?? (c.utc_datetime ? `${String(c.utc_datetime).replace(' ', 'T')}Z` : null);
    return {
      time: Date.parse(iso), local: c.local_datetime ?? '',
      t: c.t, hu: c.hu, ws: c.ws, wd: c.wd, tcc: c.tcc, tp: c.tp,
      code: c.weather, desc: c.weather_desc ?? '', descEn: c.weather_desc_en ?? '', image: c.image ?? '',
    };
  }).filter((s) => Number.isFinite(s.time)).sort((a, b) => a.time - b.time);
  return { lokasi, slots };
}

/** Risiko dari prakiraan: ada slot dalam `hours` jam ke depan berkode hujan lebat/petir? */
export function weatherRisk(slots, nowMs = Date.now(), hours = 3) {
  // Slot 3-jaman: slot yang dimulai dalam [now-3j, now+hours] masih relevan.
  const hit = slots.find((s) => s.time >= nowMs - 3 * 3600e3 && s.time <= nowMs + hours * 3600e3 && WEATHER_HEAVY.has(s.code));
  return hit ? { risk: true, slot: hit } : { risk: false };
}

/* ------------------------------ Paket snapshot ------------------------------ */

/**
 * Ubah paket mentah (snapshot data/bmkg.json atau hasil ambil langsung) menjadi model siap pakai UI.
 * Paket: {meta, gempa:{terbaru,m5,dirasakan}, nowcast:{lastBuild, items}, cuaca:{[adm4]: json}}
 */
export function buildModel(pack) {
  const terbaru = normalizeGempa(pack?.gempa?.terbaru);
  const m5 = normalizeGempa(pack?.gempa?.m5);
  const dirasakan = normalizeGempa(pack?.gempa?.dirasakan);
  const cuaca = {};
  for (const [k, v] of Object.entries(pack?.cuaca ?? {})) cuaca[k] = normalizeCuaca(v);
  return {
    meta: pack?.meta ?? {},
    quakes: { terbaru, m5, dirasakan, all: mergeQuakes(terbaru, dirasakan, m5) },
    latest: mergeQuakes(terbaru, dirasakan, m5)[0] ?? null,
    nowcast: { lastBuild: pack?.nowcast?.lastBuild ?? null, items: pack?.nowcast?.items ?? [] },
    cuaca,
  };
}
