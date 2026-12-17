import { WarningSystem, FS, BASE_DT, WINDOW_SEC, PUMP_LPM } from './system.js';
import { truthTable, rowIndex, HAZARDS } from './logic.js';
import { amplitudeSpectrum } from './dsp.js';
import * as G from './charts.js';
import * as B from './bmkg-parse.js';
import { fetchSnapshot, fetchLive, mergePacks } from './bmkg.js';

/* ------------------------------ util ------------------------------ */
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const num = (n, d = 2) => (Number.isFinite(n) ? n.toFixed(d).replace('.', ',') : '–');
const safeUrl = (u) => (/^https:\/\/([a-z0-9-]+\.)*bmkg\.go\.id\//i.test(u ?? '') ? u : null);
const WIB = (ms, opt = {}) => new Date(ms).toLocaleString('id-ID', { timeZone: 'Asia/Jakarta', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false, ...opt });
const ago = (ms) => {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 90) return `${s} dtk lalu`;
  if (s < 5400) return `${Math.round(s / 60)} mnt lalu`;
  if (s < 172800) return `${Math.round(s / 3600)} jam lalu`;
  return `${Math.round(s / 86400)} hari lalu`;
};
const mmss = (t) => `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
const cache = new Map();
const setText = (id, t) => { if (cache.get(id) !== t) { cache.set(id, t); $(id).textContent = t; } };
const store = { get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } }, set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* abaikan */ } } };

/* ------------------------------ state ------------------------------ */
const sys = new WarningSystem({ seed: (Date.now() & 0xffff) || 1 });
const manual = { quake: false, flood: false, gas: false, cam: false };
const src = { s1: 'manual', s2: 'manual' };
const bm = { quakeUntil: 0, seen: new Set(), flood: false, reasonS1: '', reasonS2: '', advisory: [] };
let config = { lokasi: { nama: 'Stasiun', lat: -7.2819, lon: 112.7949 }, gempa: { radiusKm: 500, minMag: 5, maxAgeMin: 60 }, cuaca: [], refreshDetik: 60 };
let model = null, liveState = { ok: false, next: 0, failed: [] }, quakeTab = 'dirasakan';
let paused = false;
const logItems = [];

const COLORS = {};
for (const k of ['c1', 'c2', 'c3', 'c4']) COLORS[k] = getComputedStyle(document.documentElement).getPropertyValue(`--${k}`).trim();
const CH = { s1: COLORS.c1, s2: COLORS.c2, s3: COLORS.c3, cam: COLORS.c4 };

/* ------------------------------ log ------------------------------ */
function log(type, msg) {
  logItems.unshift({ t: sys.t, type, msg });
  if (logItems.length > 60) logItems.pop();
  $('log').innerHTML = logItems.map((e) => `<li class="${esc(e.type)}"><b>${mmss(e.t)}</b>${esc(e.msg)}</li>`).join('');
}
sys.onEvent = (e) => log(e.type, e.msg);

/* ------------------------------ kontrol sensor ------------------------------ */
const EVMAP = { s1: 'quake', s2: 'flood', s3: 'gas', cam: 'cam' };
for (const ch of ['s1', 's2', 's3', 'cam']) {
  $(`ev_${ch}`).addEventListener('click', () => { manual[EVMAP[ch]] = !manual[EVMAP[ch]]; });
  $(`th_${ch}`).addEventListener('input', (e) => { const v = parseFloat(e.target.value); if (v > 0) sys.th[ch] = v; });
}
for (const ch of ['s1', 's2']) $(`src_${ch}`).addEventListener('change', (e) => { src[ch] = e.target.value; evalBmkg(); });
$('btnReset').addEventListener('click', () => sys.pressReset());
$('btnPause').addEventListener('click', (e) => { paused = !paused; e.target.setAttribute('aria-pressed', paused); e.target.textContent = paused ? 'Lanjut' : 'Jeda'; });

/* ------------------------------ sirine (opsional) ------------------------------ */
let audio = null, sirenTimer = null, osc = null;
function sirenOn() {
  if (!audio || sirenTimer) return;
  osc = audio.createOscillator(); const g = audio.createGain(); g.gain.value = 0.04;
  osc.type = 'square'; osc.frequency.value = 760; osc.connect(g).connect(audio.destination); osc.start();
  let hi = false; sirenTimer = setInterval(() => { hi = !hi; osc.frequency.value = hi ? 980 : 760; }, 380);
}
function sirenOff() { if (sirenTimer) { clearInterval(sirenTimer); sirenTimer = null; } if (osc) { try { osc.stop(); } catch { /* sudah berhenti */ } osc = null; } }
$('chkSound').addEventListener('change', (e) => {
  if (e.target.checked) { audio = audio || new (window.AudioContext || window.webkitAudioContext)(); audio.resume?.(); } else sirenOff();
});

/* ------------------------------ BMKG -> sinyal virtual ------------------------------ */
const cfgQ = () => ({ lat: parseFloat($('lk_lat').value), lon: parseFloat($('lk_lon').value), radiusKm: parseFloat($('lk_rad').value), minMag: parseFloat($('lk_mag').value), maxAgeMin: parseFloat($('lk_age').value) });

function evalBmkg() {
  if (!model) return;
  const now = Date.now(), c = cfgQ();
  const adv = [];

  // S1: gempa BMKG yang memenuhi syarat (magnitudo, radius, umur)
  const q = B.quakeTrigger(model.quakes.all, c, now);
  if (q.triggered) {
    bm.reasonS1 = `M${num(q.q.mag, 1)} · ${Math.round(q.distKm)} km dari stasiun · ${Math.round(q.ageMin)} mnt lalu · ${q.q.wilayah}`;
    adv.push(`Gempa BMKG M${num(q.q.mag, 1)} dalam radius ${Math.round(c.radiusKm)} km`);
    if (src.s1 === 'bmkg' && !bm.seen.has(q.q.id)) {
      bm.seen.add(q.q.id); bm.quakeUntil = sys.t + 30;
      log('bmkg', `BMKG: gempa M${num(q.q.mag, 1)} (${q.q.wilayah}) memicu S1 virtual selama 30 dtk`);
    }
  } else bm.reasonS1 = `Tidak ada gempa M ≥ ${num(c.minMag, 1)} dalam ${Math.round(c.radiusKm)} km dan ${Math.round(c.maxAgeMin)} menit terakhir.`;

  // S2: peringatan dini cuaca aktif (provinsi terpilih) atau prakiraan hujan lebat/petir <= 3 jam
  const prov = $('lk_prov').value;
  const alerts = B.activeAlerts(model.nowcast.items, now).filter((a) => B.isFloodRiskAlert(a) && (!prov || a.provinsi === prov));
  const wx = Object.entries(model.cuaca).map(([k, v]) => ({ k, v, r: B.weatherRisk(v.slots, now) })).find((x) => x.r.risk);
  bm.flood = alerts.length > 0 || Boolean(wx);
  const why = [];
  if (alerts.length) why.push(`${alerts.length} peringatan aktif${prov ? ` di ${prov}` : ''}: ${alerts.slice(0, 3).map((a) => a.title).join('; ')}`);
  if (wx) why.push(`prakiraan ${wx.r.slot.desc || 'hujan lebat'} di ${wx.v.lokasi.desa || wx.k}`);
  bm.reasonS2 = why.length ? why.join(' · ') : `Tidak ada peringatan hujan lebat aktif${prov ? ` di ${prov}` : ''} atau prakiraan hujan lebat ≤ 3 jam.`;
  if (alerts.length) adv.push(`Peringatan dini cuaca BMKG aktif${prov ? ` (${prov})` : ''}`);
  if (wx) adv.push('Prakiraan hujan lebat/petir ≤ 3 jam');

  const l = model.latest;
  if (l && B.isTsunamiPotential(l) && now - l.time < 3 * 3600e3) adv.push('Gempa berpotensi tsunami (BMKG)');
  bm.advisory = adv;

  const bn = $('banner');
  if (l && B.isTsunamiPotential(l) && now - l.time < 3 * 3600e3) {
    bn.hidden = false;
    bn.innerHTML = `<strong>BMKG: gempa M${num(l.mag, 1)} berpotensi tsunami.</strong> ${esc(l.wilayah)} · ${esc(l.tanggal)} ${esc(l.jam)}. Ikuti arahan resmi BMKG dan BPBD setempat.`;
  } else bn.hidden = true;
  renderLinkState();
}
setInterval(evalBmkg, 5000);

['lk_lat', 'lk_lon', 'lk_rad', 'lk_mag', 'lk_age'].forEach((id) => $(id).addEventListener('change', () => {
  store.set('sps.link', { lat: $('lk_lat').value, lon: $('lk_lon').value, rad: $('lk_rad').value, mag: $('lk_mag').value, age: $('lk_age').value });
  renderQuake(); renderTable(); evalBmkg();
}));
$('lk_prov').addEventListener('change', () => { store.set('sps.prov', $('lk_prov').value); evalBmkg(); renderAlerts(); });
$('btnGeo').addEventListener('click', () => {
  if (!navigator.geolocation) return alert('Peramban tidak mendukung geolokasi.');
  navigator.geolocation.getCurrentPosition((p) => {
    $('lk_lat').value = p.coords.latitude.toFixed(4); $('lk_lon').value = p.coords.longitude.toFixed(4);
    $('lk_lat').dispatchEvent(new Event('change'));
  }, () => alert('Lokasi tidak dapat diambil. Isi koordinat secara manual.'), { timeout: 8000 });
});
$('btnReplay').addEventListener('click', () => {
  const l = model?.latest; if (!l) return;
  src.s1 = 'bmkg'; $('src_s1').value = 'bmkg';
  bm.quakeUntil = sys.t + 30;
  log('bmkg', `Putar ulang gempa terbaru BMKG M${num(l.mag, 1)} (${l.wilayah}) pada S1 virtual`);
});

function renderLinkState() {
  const el = $('linkState');
  const on1 = bm.quakeUntil > sys.t, on2 = bm.flood;
  el.innerHTML = `<p><b>S1 ← gempa</b> ${src.s1 === 'bmkg' ? (on1 ? '<span class="on">AKTIF</span>' : 'siaga') : '<span class="muted">(sumber manual)</span>'}<br><span class="muted">${esc(bm.reasonS1)}</span></p>
    <p><b>S2 ← cuaca</b> ${src.s2 === 'bmkg' ? (on2 ? '<span class="on">AKTIF</span>' : 'siaga') : '<span class="muted">(sumber manual)</span>'}<br><span class="muted">${esc(bm.reasonS2)}</span></p>`;
}

/* ------------------------------ render BMKG ------------------------------ */
function renderSrc() {
  const m = model?.meta ?? {}, r = m.resources ?? {};
  const chip = $('srcChip');
  if (!model || !Object.keys(model.quakes.all).length && !model.nowcast.items.length) { chip.className = 'chip seed'; chip.textContent = 'Tidak ada data'; return; }
  if (liveState.ok) { chip.className = 'chip live'; chip.textContent = 'Langsung dari BMKG'; }
  else if (m.origin === 'actions') { chip.className = 'chip snap'; chip.textContent = 'Snapshot GitHub Actions'; }
  else { chip.className = 'chip seed'; chip.textContent = 'Data awal (contoh) — jalankan workflow'; }
  const t = (k) => (r[k] ? ago(Date.parse(r[k])) : '–');
  const wxKey = Object.keys(r).find((k) => k.startsWith('cuaca.'));
  $('srcDetail').textContent = `gempa ${t('gempa.terbaru')} · peringatan ${t('nowcast')} · cuaca ${wxKey ? t(wxKey) : '–'}` + (liveState.ok ? '' : ' · pengambilan langsung dari browser belum tersedia (memakai snapshot)');
}

function renderQuake() {
  const l = model?.latest, el = $('quakeBody');
  if (!l) { el.textContent = 'Belum ada data gempa.'; return; }
  const c = cfgQ(), d = Number.isFinite(c.lat) ? Math.round(B.haversineKm(c.lat, c.lon, l.lat, l.lon)) : null;
  const tsu = B.isTsunamiPotential(l);
  const shake = l.shakemap ? `<img class="shake" loading="lazy" referrerpolicy="no-referrer" src="${esc(B.SHAKEMAP_URL(l.shakemap))}" alt="Shakemap gempa M${num(l.mag, 1)} ${esc(l.wilayah)}" onerror="this.remove()">` : '';
  el.innerHTML = `<div class="qbig"><div class="mag">${num(l.mag, 1)}</div><div><strong>${esc(l.wilayah)}</strong><br><span class="muted">${esc(l.tanggal)} · ${esc(l.jam)}</span></div></div>
    <dl class="kv"><dt>Kedalaman</dt><dd>${num(l.depth, 0)} km</dd><dt>Koordinat</dt><dd>${num(l.lat, 2)}, ${num(l.lon, 2)}</dd>
    ${l.dirasakan ? `<dt>Dirasakan</dt><dd>${esc(l.dirasakan)}</dd>` : ''}${l.potensi ? `<dt>Potensi</dt><dd>${esc(l.potensi)}</dd>` : ''}
    ${d !== null ? `<dt>Jarak ke stasiun</dt><dd>${d} km</dd>` : ''}<dt>Umur data</dt><dd>${ago(l.time)}</dd></dl>
    ${tsu ? '<p class="pill hot">Berpotensi tsunami</p>' : ''}${shake}
    <p class="muted small">Sumber: BMKG</p>`;
}

function renderTable() {
  const t = $('quakeTable'), list = model?.quakes[quakeTab] ?? [], c = cfgQ();
  if (!list.length) { t.innerHTML = '<tr><td class="muted">Belum ada data pada snapshot ini.</td></tr>'; return; }
  t.innerHTML = `<thead><tr><th>Waktu</th><th>M</th><th>Dalam</th><th>Wilayah</th><th>${quakeTab === 'm5' ? 'Potensi' : 'Dirasakan'}</th><th>Jarak</th></tr></thead><tbody>` +
    list.map((q) => `<tr><td class="num">${esc(q.tanggal)}<br>${esc(q.jam)}</td><td class="num"><b>${num(q.mag, 1)}</b></td><td class="num">${num(q.depth, 0)} km</td><td>${esc(q.wilayah)}</td><td>${esc(quakeTab === 'm5' ? q.potensi : q.dirasakan)}</td><td class="num">${Number.isFinite(c.lat) ? Math.round(B.haversineKm(c.lat, c.lon, q.lat, q.lon)) + ' km' : '–'}</td></tr>`).join('') + '</tbody>';
}
document.querySelectorAll('.tab').forEach((b) => b.addEventListener('click', () => {
  quakeTab = b.dataset.tab;
  document.querySelectorAll('.tab').forEach((x) => { const on = x === b; x.classList.toggle('on', on); x.setAttribute('aria-selected', on); });
  renderTable();
}));

function renderAlerts() {
  const el = $('alertBody'), items = model?.nowcast.items ?? [], now = Date.now();
  const act = B.activeAlerts(items, now), prov = $('lk_prov').value;
  const lb = model?.nowcast.lastBuild;
  const head = `<p class="muted small">${act.length} aktif dari ${items.length} peringatan pada daftar${lb ? ` · diperbarui ${ago(lb)}` : ''}</p>`;
  if (!act.length) { el.innerHTML = head + '<p>Tidak ada peringatan dini cuaca yang sedang aktif pada data ini.</p>'; return; }
  el.innerHTML = head + act.slice(0, 10).map((a) => {
    const web = safeUrl(a.web), hit = B.isFloodRiskAlert(a) && (!prov || a.provinsi === prov);
    return `<div class="alert"><strong>${esc(a.title || a.headline)}</strong>
      <span class="muted">${Number.isFinite(a.effective) ? `Berlaku ${WIB(a.effective)} – ${WIB(a.expires)} WIB` : `Terbit ${WIB(a.pubDate)} WIB`}</span><br>
      ${a.severity ? `<span class="pill">Severity: ${esc(a.severity)}</span>` : ''}${a.urgency ? `<span class="pill">Urgency: ${esc(a.urgency)}</span>` : ''}${a.certainty ? `<span class="pill">Certainty: ${esc(a.certainty)}</span>` : ''}${hit && src.s2 === 'bmkg' ? '<span class="pill hot">memicu S2</span>' : ''}
      ${web ? ` <a href="${esc(web)}" rel="noopener" target="_blank">Infografis</a>` : ''}</div>`;
  }).join('') + (act.length > 10 ? `<p class="muted small">dan ${act.length - 10} lainnya.</p>` : '');
}

function renderProvinces() {
  const sel = $('lk_prov'), cur = sel.value || store.get('sps.prov', '');
  const provs = [...new Set((model?.nowcast.items ?? []).map((i) => i.provinsi).filter(Boolean))].sort();
  sel.innerHTML = '<option value="">Semua provinsi</option>' + provs.map((p) => `<option value="${esc(p)}">${esc(p)}</option>`).join('');
  if (cur && provs.includes(cur)) sel.value = cur;
}

function renderWx() {
  const el = $('wxBody'), now = Date.now();
  const locs = config.cuaca.filter((l) => model?.cuaca[l.adm4]);
  if (!locs.length) { el.textContent = 'Belum ada data prakiraan. Atur lokasi di config.json.'; return; }
  el.innerHTML = locs.map((l) => {
    const c = model.cuaca[l.adm4], lo = c.lokasi;
    const slots = c.slots.filter((s) => s.time >= now - 3 * 3600e3).slice(0, 10);
    return `<p class="wxh"><strong>${esc(lo.desa || l.nama)}</strong>, ${esc(lo.kecamatan)}, ${esc(lo.kotkab)} <span class="muted">(${esc(l.adm4)})</span></p><div class="wx">` +
      (slots.length ? slots : c.slots.slice(-6)).map((s) => `<div class="slot ${B.WEATHER_HEAVY.has(s.code) ? 'hot' : ''}"><span class="muted">${esc(s.local.slice(5, 16))}</span>
        ${s.image ? `<br><img loading="lazy" referrerpolicy="no-referrer" src="${esc(encodeURI(s.image))}" alt="" onerror="this.remove()">` : ''}<b>${num(s.t, 0)}°C</b>${esc(s.desc)}<br><span class="muted">RH ${num(s.hu, 0)}% · ${num(s.ws, 1)} km/j ${esc(s.wd)}</span></div>`).join('') + '</div>';
  }).join('') + '<p class="muted small">Prakiraan 3 hari, interval 3 jam, diperbarui dua kali sehari. Sumber: BMKG.</p>';
}

function renderAll() { renderSrc(); renderProvinces(); renderQuake(); renderTable(); renderAlerts(); renderWx(); evalBmkg(); }

/* ------------------------------ muat data ------------------------------ */
async function refresh(forceLive = false) {
  let snap = null;
  try { snap = await fetchSnapshot(); } catch (e) { console.warn('Snapshot tidak tersedia:', e.message); }
  let pack = snap ?? { meta: { origin: 'none', resources: {} }, gempa: {}, nowcast: { items: [] }, cuaca: {} };
  if (forceLive || Date.now() >= liveState.next) {
    const live = await fetchLive(config).catch(() => null);
    if (live && live.ok) { pack = mergePacks(pack, live.pack); liveState = { ok: true, next: Date.now() + config.refreshDetik * 1000, failed: live.failed }; }
    else liveState = { ok: false, next: Date.now() + 5 * 60e3, failed: live?.failed ?? [] };
  }
  try { model = B.buildModel(pack); } catch (e) { console.error(e); return; }
  renderAll();
}
$('btnReload').addEventListener('click', () => { $('btnReload').disabled = true; refresh(true).finally(() => { $('btnReload').disabled = false; }); });
setInterval(() => refresh(), 60000);

/* ------------------------------ gambar ------------------------------ */
const bufs = {};
const buf = (k, n) => (bufs[k] ??= new Float32Array(n));
const caps = { s1: FS.s1 * WINDOW_SEC, s2: FS.s2 * WINDOW_SEC, s3: FS.s3 * WINDOW_SEC, cam: FS.cam * WINDOW_SEC };
const UNITS = { s1: 'g', s2: 'level', s3: 'V', cam: 'px' };

function drawChannel(ch) {
  const cap = caps[ch], r = buf(ch + 'r', cap), f = buf(ch + 'f', cap);
  const n = sys.hist[ch + 'raw'].copyTo(r); sys.hist[ch + 'f'].copyTo(f);
  const th = sys.th[ch];
  const thr = ch === 's1' ? [{ y: th * Math.SQRT2 }, { y: -th * Math.SQRT2 }] : [{ y: th }];
  G.drawSignals($(`cv_${ch}`), { raw: r, filt: f, n, cap, color: CH[ch], thr, unit: UNITS[ch] });
}

const rows = [
  ['L1 gempa', 'L1', COLORS.c1], ['L2 banjir', 'L2', COLORS.c2], ['L3 gas/api', 'L3', COLORS.c3],
  ['A1 sirine', 'A1', '#ff5d5d'], ['A2 pompa', 'A2', '#ff5d5d'], ['A3 tutup gas', 'A3', '#ff5d5d'], ['Kumparan', 'coil', '#3ddc97'],
];
function drawOut() {
  G.drawTimeline($('cv_out'), rows.map(([label, k, color]) => {
    const d = buf('o' + k, 1200); return { label, color, data: d, n: sys.outHist[k].copyTo(d) };
  }), 60);
}

let specAt = 0;
function drawAnalysis(now) {
  if (now - specAt < 250) return; specAt = now;
  const r = buf('sr', caps.s1), f = buf('sf', caps.s1);
  const n = sys.hist.s1raw.copyTo(r); sys.hist.s1f.copyTo(f);
  if (n < 1024) return;
  const a = amplitudeSpectrum(r.subarray(n - 1024, n), FS.s1), b = amplitudeSpectrum(f.subarray(n - 1024, n), FS.s1);
  G.drawSpectrum($('cv_spec'), [{ f: a.f, mag: a.mag, color: '#5c6b8c', lw: 1 }, { f: b.f, mag: b.mag, color: COLORS.c1, lw: 1.8 }], 100);
  const k = $('bodeSel').value, marks = { s1: [0.1, 20], s2: [1, 5], s3: [0.5], cam: [0.1] }[k];
  G.drawBode($('cv_bode'), sys.filters[k], FS[k], marks);
}

/* ------------------------------ tabel kebenaran ------------------------------ */
const TT = truthTable();
$('tt').querySelector('tbody').innerHTML = TT.map((r) => `<tr>${[r.S[0], r.S[1], r.S[2], r.A1, r.A2, r.A3, r.coil].map((v) => `<td class="${v ? 'one' : 'zero'}">${v ? 1 : 0}</td>`).join('')}</tr>`).join('');
const ttRows = [...$('tt').querySelectorAll('tbody tr')];

/* ------------------------------ render per frame ------------------------------ */
let lastLevel = -1, lastRow = -1;
function render(now) {
  for (const ch of ['s1', 's2', 's3', 'cam']) drawChannel(ch);
  drawOut(); drawAnalysis(now);

  // lampu dan nilai
  for (const ch of ['s1', 's2', 's3', 'cam']) {
    const f = $(`lf_${ch}`), r = $(`lr_${ch}`);
    f.classList.toggle('on', sys.flag[ch]); r.classList.toggle('on', sys.flagRaw[ch]);
    f.querySelector('b').textContent = ch === 'cam' ? (sys.flag.cam ? 'ya' : 'tidak') : (sys.flag[ch] ? 'TERDETEKSI' : 'aman');
    r.querySelector('b').textContent = sys.flagRaw[ch] ? 'PEMICU (bisa palsu)' : 'aman';
  }
  setText('v_s1', `${num(sys.level.s1, 3)} g RMS`);
  setText('v_s2', `${num(sys.filt.s2, 2)}`);
  setText('v_s3', `${num(sys.filt.s3, 2)} V`);
  setText('v_cam', `${Math.round(sys.filt.cam)} px`);

  // tombol peristiwa
  const eff = { s1: src.s1 === 'bmkg' ? bm.quakeUntil > sys.t : manual.quake, s2: src.s2 === 'bmkg' ? bm.flood : manual.flood, s3: manual.gas, cam: manual.cam };
  for (const ch of ['s1', 's2', 's3', 'cam']) {
    const b = $(`ev_${ch}`); b.setAttribute('aria-pressed', eff[ch]);
    b.disabled = (ch === 's1' && src.s1 === 'bmkg') || (ch === 's2' && src.s2 === 'bmkg');
  }
  setText('n_s1', src.s1 === 'bmkg' ? `BMKG: ${bm.reasonS1}` : 'Tombol memberi getaran 5 Hz (0,35 g) pada sensor virtual. Garis putus-putus = ambang RMS × √2 (setara amplitudo sinus).');
  setText('n_s2', src.s2 === 'bmkg' ? `BMKG: ${bm.reasonS2}` : 'Tombol menaikkan level air; riak 1–4 Hz selalu ada sehingga sinyal mentah sering melewati ambang.');

  // keluaran
  const A = sys.A;
  const led = (id, on, tOn, tOff) => { $(id).classList.toggle('on', on); setText(id + 't', on ? tOn : tOff); };
  led('ledA1', A.A1, 'ON', 'OFF'); led('ledA2', A.A2, 'ON', 'OFF'); led('ledA3', A.A3, 'ON · perintah tutup', 'OFF');
  led('ledCoil', A.coil, 'ON · katup terbuka', 'OFF · katup menutup');
  if (A.A1 && $('chkSound').checked) sirenOn(); else sirenOff();

  const cur = rowIndex(sys.L);
  if (cur !== lastRow) { ttRows.forEach((tr, i) => tr.classList.toggle('cur', i === cur)); lastRow = cur; }

  const ac = sys.act;
  $('acts').innerHTML = `<div>Sirine<b>${A.A1 ? 'ON' : 'OFF'} · ${num(ac.sirenSec, 1)} s</b></div>
    <div>Pompa (${num(PUMP_LPM, 2)} L/mnt)<b>${num(ac.pumpSec, 1)} s · ${num(ac.pumpLiters, 2)} L</b></div>
    <div>Katup solenoid NC<b>${ac.valveClosed ? 'TUTUP' : 'BUKA'}</b></div>`;

  // tingkat sinyal
  const anyL = sys.L.some(Boolean);
  const reasons = [];
  sys.L.forEach((v, i) => v && reasons.push(`${HAZARDS[i]} terkunci`));
  let level = anyL ? 2 : 0;
  if (!anyL) {
    if (bm.advisory.length) { level = 1; reasons.push(...bm.advisory); }
    if (sys.flag.cam) { level = 1; reasons.push('Kamera mendeteksi perubahan'); }
  } else if (sys.flag.cam) reasons.push('dikonfirmasi citra');
  if (level !== lastLevel) { $('levelBox').dataset.level = level; setText('levelText', ['AMAN', 'WASPADA', 'BAHAYA'][level]); lastLevel = level; }
  setText('levelWhy', reasons.length ? reasons.join(' · ') : 'Tidak ada bahaya terdeteksi.');
}

let last = performance.now(), acc = 0;
function frame(now) {
  const dt = Math.min((now - last) / 1000, 0.1); last = now;
  if (!paused) {
    sys.setEvent('quake', src.s1 === 'bmkg' ? bm.quakeUntil > sys.t : manual.quake);
    sys.setEvent('flood', src.s2 === 'bmkg' ? bm.flood : manual.flood);
    sys.setEvent('gas', manual.gas); sys.setEvent('cam', manual.cam);
    acc += dt; const k = Math.floor(acc / BASE_DT); acc -= k * BASE_DT;
    for (let i = 0; i < k; i++) sys.tick();
  }
  render(now);
  requestAnimationFrame(frame);
}

/* ------------------------------ unduh CSV ------------------------------ */
function download(name, text) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' })); a.download = name;
  document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
$('dlSensor').addEventListener('click', () => {
  const g = (k, n) => { const b = new Float32Array(n); return [b, sys.hist[k].copyTo(b)]; };
  const [s1r] = g('s1raw', caps.s1), [s1f] = g('s1f', caps.s1), [s2r] = g('s2raw', caps.s2), [s2f] = g('s2f', caps.s2),
    [s3r] = g('s3raw', caps.s3), [s3f] = g('s3f', caps.s3), [cr] = g('camraw', caps.cam), [cf] = g('camf', caps.cam);
  const nn = sys.hist.s1raw.len, out = ['t_s,s1_mentah_g,s1_filter_g,s2_mentah,s2_filter,s3_mentah_V,s3_filter_V,kamera_mentah_px,kamera_filter_px'];
  const at = (arr, ring, i) => arr[Math.min(ring.len - 1, Math.floor((i * ring.len) / nn))];
  for (let i = 0; i < nn; i++) {
    out.push([(i / FS.s1 - nn / FS.s1).toFixed(3), s1r[i], s1f[i], at(s2r, sys.hist.s2raw, i), at(s2f, sys.hist.s2f, i), at(s3r, sys.hist.s3raw, i), at(s3f, sys.hist.s3f, i), at(cr, sys.hist.camraw, i), at(cf, sys.hist.camf, i)].map((v) => (typeof v === 'number' ? +v.toFixed(5) : v)).join(','));
  }
  download('sps_sensor_10s.csv', out.join('\n'));
});
$('dlOut').addEventListener('click', () => {
  const ks = ['L1', 'L2', 'L3', 'A1', 'A2', 'A3', 'coil'], arrs = ks.map((k) => { const b = new Float32Array(1200); const n = sys.outHist[k].copyTo(b); return [b, n]; });
  const n = arrs[0][1], out = ['t_s,' + ks.join(',')];
  for (let i = 0; i < n; i++) out.push([((i - n) / 20).toFixed(2), ...arrs.map(([b]) => b[i])].join(','));
  out.push('', 'waktu_sim,jenis,pesan', ...[...logItems].reverse().map((e) => `${mmss(e.t)},${e.type},"${e.msg.replace(/"/g, '""')}"`));
  download('sps_keluaran_60s.csv', out.join('\n'));
});
$('bodeSel').addEventListener('change', () => { specAt = 0; });

/* ------------------------------ mulai ------------------------------ */
(async function init() {
  try {
    const res = await fetch('config.json', { cache: 'no-store' });
    if (res.ok) config = { ...config, ...(await res.json()) };
  } catch { /* pakai bawaan */ }
  const saved = store.get('sps.link', null);
  $('lk_lat').value = saved?.lat ?? config.lokasi.lat; $('lk_lon').value = saved?.lon ?? config.lokasi.lon;
  $('lk_rad').value = saved?.rad ?? config.gempa.radiusKm; $('lk_mag').value = saved?.mag ?? config.gempa.minMag; $('lk_age').value = saved?.age ?? config.gempa.maxAgeMin;
  const m = /^([^.]+)\.github\.io$/.exec(location.hostname), repo = location.pathname.split('/')[1];
  if (m && repo) $('ghLink').href = `https://github.com/${m[1]}/${repo}`; else $('ghLink').hidden = true;
  log('reset', 'Simulator dimulai; filter sudah dipanaskan 60 detik data diam');
  requestAnimationFrame(frame);
  await refresh(true);
})();

window.__sps = { sys, manual, src, bm, get model() { return model; }, refresh, evalBmkg };
