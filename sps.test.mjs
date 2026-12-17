import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { makeFilter, magDb, fft, amplitudeSpectrum, RmsWindow, Ring } from './dsp.js';
import { combine, latchStep, truthTable, rowIndex } from './logic.js';
import { WarningSystem } from './system.js';
import * as B from './bmkg-parse.js';

const db = (f, hz, fs) => magDb(f.response(hz, fs));

test('Butterworth: -3 dB di frekuensi potong, DC dan stopband benar', () => {
  const lp = makeFilter({ type: 'lowpass', fc: 0.5, fs: 10 });
  assert.ok(Math.abs(db(lp, 0.001, 10)) < 0.01);
  assert.ok(Math.abs(db(lp, 0.5, 10) + 3.0103) < 0.05);
  const hp = makeFilter({ type: 'highpass', fc: 0.1, fs: 15 });
  assert.ok(db(hp, 0.1, 15) > -3.2 && db(hp, 0.1, 15) < -2.8);
  assert.ok(db(hp, 0.001, 15) < -100);
  const bp = makeFilter({ type: 'bandpass', f1: 0.1, f2: 20, fs: 200 });
  assert.ok(Math.abs(db(bp, 5, 200)) < 0.1, 'sinyal 5 Hz lewat');
  assert.ok(db(bp, 50, 200) < -40, 'gangguan 50 Hz teredam >40 dB');
  assert.ok(db(bp, 0.02, 200) < -60, 'drift 0,02 Hz teredam');
  const bs = makeFilter({ type: 'bandstop', f1: 1, f2: 5, fs: 20 });
  assert.ok(Math.abs(db(bs, 0.01, 20)) < 0.1, 'DC lewat');
  assert.ok(db(bs, 2.7, 20) < -25, 'chatter 2,7 Hz teredam');
});

test('Filter stabil: respons impuls meluruh', () => {
  for (const [type, extra, fs] of [['bandpass', { f1: 0.1, f2: 20 }, 200], ['bandstop', { f1: 1, f2: 5 }, 20], ['lowpass', { fc: 0.5 }, 10], ['highpass', { fc: 0.1 }, 15]]) {
    const f = makeFilter({ type, fs, ...extra });
    let last = 0;
    f.step(1);
    for (let i = 0; i < 200 * fs; i++) last = f.step(0);
    assert.ok(Math.abs(last) < 1e-3, `${type} tidak meluruh: ${last}`);
  }
});

test('FFT menemukan puncak 5 Hz dengan amplitudo benar', () => {
  const N = 1024, fs = 200, x = new Float64Array(N);
  for (let i = 0; i < N; i++) x[i] = 0.3 * Math.sin((2 * Math.PI * 5 * i) / fs);
  const { f, mag } = amplitudeSpectrum(x, fs);
  let k = 0; for (let i = 1; i < mag.length; i++) if (mag[i] > mag[k]) k = i;
  assert.ok(Math.abs(f[k] - 5) < fs / N);
  assert.ok(Math.abs(mag[k] - 0.3) < 0.03);
  assert.throws(() => fft(new Float64Array(6), new Float64Array(6)));
});

test('RmsWindow dan Ring', () => {
  const w = new RmsWindow(4); let r; for (const v of [1, 1, 1, 1]) r = w.push(v);
  assert.ok(Math.abs(r - 1) < 1e-12);
  const g = new Ring(3); [1, 2, 3, 4].forEach((v) => g.push(v));
  const out = new Float32Array(3); assert.equal(g.copyTo(out), 3); assert.deepEqual([...out], [2, 3, 4]);
});

test('Logika: persamaan A1/A2/A3 dan kumparan NC untuk 8 baris tabel kebenaran', () => {
  const T = truthTable(); assert.equal(T.length, 8);
  for (const r of T) {
    const [s1, s2, s3] = r.S;
    assert.equal(r.A1, s1 || s2 || s3);
    assert.equal(r.A2, s2);
    assert.equal(r.A3, s1 || s3);
    assert.equal(r.coil, !(s1 || s3));
  }
  assert.equal(rowIndex([true, false, true]), 5);
  assert.deepEqual(combine([false, false, false]), { A1: false, A2: false, A3: false, coil: true });
});

test('Flip-flop: mengunci, RESET hanya melepas bila kondisi aman', () => {
  let L = [false, false, false];
  L = latchStep(L, [true, false, false], false);
  L = latchStep(L, [false, false, false], false);
  assert.deepEqual(L, [true, false, false], 'tetap terkunci saat kondisi hilang');
  L = latchStep(L, [true, false, false], true);
  assert.deepEqual(L, [true, false, false], 'RESET saat bahaya aktif: tetap terkunci');
  L = latchStep(L, [false, false, false], true);
  assert.deepEqual(L, [false, false, false], 'RESET saat aman: dilepas');
});

test('Sistem: kondisi diam tidak memicu; tanpa filter terjadi pemicu palsu', () => {
  const s = new WarningSystem({ seed: 7 });
  let rawFalse = 0;
  for (let i = 0; i < 200 * 120; i++) { s.tick(); if (s.flagRaw.s1) rawFalse++; assert.deepEqual(s.L, [false, false, false]); }
  assert.ok(rawFalse > 1000, 'pembanding tanpa filter seharusnya sering salah picu');
});

test('Sistem: gempa -> A1 & A3, kumparan OFF, terkunci sampai RESET', () => {
  const s = new WarningSystem({ seed: 7 });
  s.setEvent('quake', true); s.advance(3);
  assert.deepEqual(s.L, [true, false, false]);
  assert.deepEqual(s.A, { A1: true, A2: false, A3: true, coil: false });
  assert.equal(s.act.valveClosed, true);
  s.setEvent('quake', false); s.advance(5);
  assert.equal(s.A.A1, true, 'alarm tetap menyala');
  s.pressReset(); s.advance(0.05);
  assert.deepEqual(s.A, { A1: false, A2: false, A3: false, coil: true });
});

test('Sistem: banjir -> A1 & A2 saja, volume pompa bertambah; gas -> A1 & A3', () => {
  const s = new WarningSystem({ seed: 9 });
  s.setEvent('flood', true); s.advance(6);
  assert.deepEqual(s.A, { A1: true, A2: true, A3: false, coil: true });
  assert.ok(s.act.pumpLiters > 0.05);
  s.setEvent('flood', false); s.advance(5); s.pressReset(); s.advance(0.05);
  assert.deepEqual(s.L, [false, false, false]);
  s.setEvent('gas', true); s.advance(12);
  assert.deepEqual(s.A, { A1: true, A2: false, A3: true, coil: false });
});

test('Sistem: RESET saat bahaya masih aktif tidak melepas alarm', () => {
  const s = new WarningSystem({ seed: 4 });
  s.setEvent('flood', true); s.advance(6);
  s.pressReset(); s.advance(0.05);
  assert.equal(s.L[1], true);
});

/* ------------------------------- BMKG ------------------------------- */

const seed = JSON.parse(readFileSync(new URL('./bmkg.json', import.meta.url), 'utf8'));

test('BMKG: normalisasi gempa (objek tunggal dan larik) dan penggabungan', () => {
  const m = B.buildModel(seed);
  assert.equal(m.quakes.terbaru.length, 1);
  assert.equal(m.quakes.m5.length, 2);
  assert.equal(m.quakes.dirasakan.length, 2);
  assert.equal(m.quakes.all.length, 4, 'duplikat 16 Des 07:47:27 digabung');
  assert.equal(m.latest.mag, 3.8);
  assert.equal(m.latest.lat, -8.33);
  assert.equal(m.latest.lon, 120.39);
  assert.equal(m.latest.depth, 9);
  assert.equal(m.latest.shakemap, '20261216074727.mmi.jpg');
  assert.equal(B.SHAKEMAP_URL(m.latest.shakemap), 'https://cdn.bmkg.go.id/20261216074727.mmi.jpg');
});

test('BMKG: jarak haversine dan pemicu gempa', () => {
  const d = B.haversineKm(-7.2819, 112.7949, -8.33, 120.39);
  assert.ok(d > 800 && d < 900, `jarak Surabaya-Ruteng ${d}`);
  const m = B.buildModel(seed);
  const now = Date.parse('2026-12-16T01:00:00Z');
  const base = { lat: -8.0, lon: 120.0, radiusKm: 200, minMag: 3.5, maxAgeMin: 60 };
  assert.equal(B.quakeTrigger(m.quakes.all, base, now).triggered, true);
  assert.equal(B.quakeTrigger(m.quakes.all, { ...base, minMag: 5 }, now).triggered, false, 'magnitudo kurang');
  assert.equal(B.quakeTrigger(m.quakes.all, { ...base, radiusKm: 10 }, now).triggered, false, 'terlalu jauh');
  assert.equal(B.quakeTrigger(m.quakes.all, base, now + 3 * 3600e3).triggered, false, 'terlalu lama');
  assert.equal(B.isTsunamiPotential({ potensi: 'Tidak berpotensi tsunami' }), false);
  assert.equal(B.isTsunamiPotential({ potensi: 'Berpotensi tsunami' }), true);
});

test('BMKG: parser RSS dan CAP (fixture sesuai nama tag pada dokumentasi BMKG)', () => {
  const rss = `<?xml version="1.0"?><rss><channel><lastBuildDate>Wed, 16 Dec 2026 11:33:25 +0000</lastBuildDate>
  <item><title>Hujan Lebat disertai Petir di Jakarta</title><link>https://www.bmkg.go.id/alerts/nowcast/id/CJK20261216007_alert.xml</link>
  <description><![CDATA[Hujan lebat & petir]]></description><author>cuaca.ekstrem@bmkg.go.id (BMKG)</author><pubDate>Wed, 16 Dec 2026 18:00:00 +0700</pubDate></item></channel></rss>`;
  const r = B.parseNowcastRss(rss);
  assert.equal(r.items.length, 1);
  assert.equal(r.items[0].code, 'CJK20261216007');
  assert.equal(r.items[0].provinsi, 'Jakarta');
  assert.equal(r.items[0].description, 'Hujan lebat & petir');
  assert.equal(r.lastBuild, Date.parse('2026-12-16T11:33:25Z'));
  const cap = `<alert><identifier>2.49.0.1.360.0.2026.12.16.13.31.007</identifier><sender>x</sender><info><event>Hujan Lebat dan Petir</event>
  <urgency>Immediate</urgency><severity>Moderate</severity><certainty>Observed</certainty><effective>2026-12-16T18:10:00+07:00</effective>
  <expires>2026-12-16T21:00:00+07:00</expires><senderName>BMKG</senderName><headline>Hujan Lebat disertai Petir di Jakarta</headline>
  <web>https://nowcasting.bmkg.go.id/x.jpg</web><area><areaDesc>Jakarta</areaDesc><polygon>-6.1,106.8 -6.2,106.9</polygon></area></info></alert>`;
  const c = B.parseCap(cap);
  assert.equal(c.severity, 'Moderate'); assert.equal(c.areaDesc, 'Jakarta');
  assert.equal(c.expires, Date.parse('2026-12-16T21:00:00+07:00'));
  const items = [{ ...r.items[0], ...c }];
  assert.equal(B.activeAlerts(items, Date.parse('2026-12-16T19:00:00+07:00')).length, 1);
  assert.equal(B.activeAlerts(items, Date.parse('2026-12-16T22:00:00+07:00')).length, 0);
  assert.equal(B.isFloodRiskAlert(items[0]), true);
});

test('BMKG: peringatan pada snapshot awal (CAP Jakarta) aktif hanya pada jendela waktunya', () => {
  const m = B.buildModel(seed);
  assert.equal(B.activeAlerts(m.nowcast.items, Date.parse('2026-12-16T19:00:00+07:00')).some((a) => a.provinsi === 'Jakarta'), true);
  assert.equal(B.activeAlerts(m.nowcast.items, Date.parse('2026-12-17T13:00:00+07:00')).length, 0);
});

test('BMKG: prakiraan cuaca diratakan dan risiko hujan lebat', () => {
  const m = B.buildModel(seed);
  const c = m.cuaca['31.71.03.1001'];
  assert.equal(c.slots.length, 2);
  assert.equal(c.lokasi.kecamatan, 'Kemayoran');
  assert.equal(c.slots[0].t, 26); assert.equal(c.slots[0].hu, 94);
  assert.equal(B.weatherRisk(c.slots, Date.parse('2026-12-16T21:00:00Z')).risk, false);
  const heavy = [{ time: Date.parse('2026-12-17T01:00:00Z'), code: 95 }];
  assert.equal(B.weatherRisk(heavy, Date.parse('2026-12-17T00:00:00Z')).risk, true);
  assert.equal(B.weatherRisk(heavy, Date.parse('2026-12-17T12:00:00Z')).risk, false);
});
