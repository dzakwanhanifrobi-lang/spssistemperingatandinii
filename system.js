// Sistem peringatan dini lengkap: sensor tersimulasi -> filter -> pembanding ambang
// -> flip-flop pengunci -> aktuator. Satu tick = 5 ms (200 Hz), laju tercepat (ADXL335).

import { makeFilter, RmsWindow, Ring } from './dsp.js';
import { combine, latchStep, DEFAULT_THRESHOLDS } from './logic.js';

export const FS = { s1: 200, s2: 20, s3: 10, cam: 15 };
export const BASE_DT = 1 / FS.s1;
export const WINDOW_SEC = 10;
export const PUMP_LPM = 1.75; // L/menit, tengah rentang 1,5-2 L/menit pada laporan

const TAU = 2 * Math.PI;

function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Model sinyal mentah keempat kanal (asumsi simulasi, bukan pengukuran). */
export class SensorModel {
  constructor(seed = 1) {
    this.rand = mulberry32(seed);
    this.ev = { quake: false, flood: false, gas: false, cam: false };
    this.t = { s1: 0, s2: 0, s3: 0, cam: 0 };
    this.env = { quake: 0, gas: 0, cam: 0 };
    this.quakeAmp = 0.35; // g, getaran 5 Hz
    this.ph = [this.rand() * TAU, this.rand() * TAU, this.rand() * TAU];
  }
  gauss() {
    const u = 1 - this.rand(), v = this.rand();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(TAU * v);
  }
  /** ADXL335 (g): getaran 5 Hz + drift 0,02 Hz + gangguan 50 Hz + noise acak. */
  s1() {
    const dt = 1 / FS.s1, t = this.t.s1; this.t.s1 += dt;
    this.env.quake += ((this.ev.quake ? 1 : 0) - this.env.quake) * (1 - Math.exp(-dt / 0.3));
    return 0.12 * Math.sin(TAU * 0.02 * t) + 0.06 * Math.sin(TAU * 50 * t)
      + this.quakeAmp * this.env.quake * Math.sin(TAU * 5 * t) + 0.02 * this.gauss();
  }
  /** Float switch: level air (0/1) + riak/chatter kontak 1-4 Hz. */
  s2() {
    const dt = 1 / FS.s2, t = this.t.s2; this.t.s2 += dt;
    const ripple = 0.35 * Math.sin(TAU * 1.6 * t + this.ph[0]) + 0.3 * Math.sin(TAU * 2.7 * t + this.ph[1])
      + 0.2 * Math.sin(TAU * 3.4 * t + this.ph[2]);
    return (this.ev.flood ? 1 : 0) + ripple + 0.03 * this.gauss();
  }
  /** MQ-2 (volt, setelah pembagi tegangan): baseline + respons gas orde-1 + lonjakan acak. */
  s3() {
    const dt = 1 / FS.s3; this.t.s3 += dt;
    const tau = this.ev.gas ? 3 : 8;
    this.env.gas += ((this.ev.gas ? 2.0 : 0) - this.env.gas) * (1 - Math.exp(-dt / tau));
    const spike = this.rand() < 0.008 ? 1.0 : 0;
    return 0.35 + this.env.gas + 0.05 * this.gauss() + spike;
  }
  /** Kamera: jumlah piksel berubah per frame, v[n]. */
  cam() {
    const dt = 1 / FS.cam; this.t.cam += dt;
    this.env.cam += ((this.ev.cam ? 1 : 0) - this.env.cam) * (1 - Math.exp(-dt / 0.3));
    return 300 + Math.abs(80 * this.gauss()) + 45000 * this.env.cam;
  }
}

export class WarningSystem {
  constructor({ seed = 1, thresholds = {}, warmupSec = 60 } = {}) {
    this.th = { ...DEFAULT_THRESHOLDS, ...thresholds };
    this.sim = new SensorModel(seed);
    // Filter sesuai Bab 3.6 (Butterworth orde 6)
    this.filters = {
      s1: makeFilter({ type: 'bandpass', f1: 0.1, f2: 20, fs: FS.s1 }),
      s2: makeFilter({ type: 'bandstop', f1: 1, f2: 5, fs: FS.s2 }),
      s3: makeFilter({ type: 'lowpass', fc: 0.5, fs: FS.s3 }),
      cam: makeFilter({ type: 'highpass', fc: 0.1, fs: FS.cam }),
    };
    this.rmsF = new RmsWindow(50);
    this.rmsR = new RmsWindow(50);
    const N = (k) => Math.round(FS[k] * WINDOW_SEC);
    this.hist = {
      s1raw: new Ring(N('s1')), s1f: new Ring(N('s1')),
      s2raw: new Ring(N('s2')), s2f: new Ring(N('s2')),
      s3raw: new Ring(N('s3')), s3f: new Ring(N('s3')),
      camraw: new Ring(N('cam')), camf: new Ring(N('cam')),
    };
    // Garis keluaran, 20 Hz, 60 detik
    const O = 20 * 60;
    this.outHist = { L1: new Ring(O), L2: new Ring(O), L3: new Ring(O), A1: new Ring(O), A2: new Ring(O), A3: new Ring(O), coil: new Ring(O) };
    this.t = 0; this.n = 0; this.camAcc = 0;
    this.raw = { s1: 0, s2: 0, s3: 0, cam: 0 };
    this.filt = { s1: 0, s2: 0, s3: 0, cam: 0 };
    this.level = { s1: 0, s2: 0, s3: 0, cam: 0 }; // besaran yang dibandingkan dengan ambang
    this.flag = { s1: false, s2: false, s3: false, cam: false };
    this.flagRaw = { s1: false, s2: false, s3: false, cam: false };
    this.camHoldUntil = -1;
    this.L = [false, false, false];
    this.A = combine(this.L);
    this.act = { sirenSec: 0, pumpSec: 0, pumpLiters: 0, valveClosed: false };
    this._reset = false;
    this.events = [];
    this.onEvent = null;
    this._warmup(warmupSec);
  }

  /** Jalankan data diam agar transien filter (terutama HP 0,1 Hz) mereda sebelum dipakai. */
  _warmup(sec) {
    const ticks = Math.round(sec / BASE_DT);
    const save = { ...this.sim.ev };
    this.sim.ev = { quake: false, flood: false, gas: false, cam: false };
    for (let i = 0; i < ticks; i++) this.tick();
    this.sim.ev = save;
    for (const r of Object.values(this.hist)) r.clear();
    for (const r of Object.values(this.outHist)) r.clear();
    this.L = [false, false, false]; this.A = combine(this.L);
    this.act = { sirenSec: 0, pumpSec: 0, pumpLiters: 0, valveClosed: false };
    this.events = [];
    this.t = 0; this.n = 0;
  }

  setEvent(name, on) { this.sim.ev[name] = Boolean(on); }
  pressReset() { this._reset = true; }
  _emit(type, msg) {
    const e = { t: this.t, type, msg };
    this.events.push(e);
    if (this.events.length > 200) this.events.shift();
    if (this.onEvent) this.onEvent(e);
  }

  tick() {
    this.t += BASE_DT; this.n++;
    const th = this.th;

    // S1: 200 Hz
    const r1 = this.sim.s1();
    const f1 = this.filters.s1.step(r1);
    this.raw.s1 = r1; this.filt.s1 = f1;
    this.level.s1 = this.rmsF.push(f1);
    const rr1 = this.rmsR.push(r1);
    this.flag.s1 = this.level.s1 > th.s1;
    this.flagRaw.s1 = rr1 > th.s1;
    this.hist.s1raw.push(r1); this.hist.s1f.push(f1);

    // S2: 20 Hz
    if (this.n % 10 === 0) {
      const r = this.sim.s2(), f = this.filters.s2.step(r);
      this.raw.s2 = r; this.filt.s2 = f; this.level.s2 = f;
      this.flag.s2 = f > th.s2; this.flagRaw.s2 = r > th.s2;
      this.hist.s2raw.push(r); this.hist.s2f.push(f);
    }
    // S3: 10 Hz
    if (this.n % 20 === 0) {
      const r = this.sim.s3(), f = this.filters.s3.step(r);
      this.raw.s3 = r; this.filt.s3 = f; this.level.s3 = f;
      this.flag.s3 = f > th.s3; this.flagRaw.s3 = r > th.s3;
      this.hist.s3raw.push(r); this.hist.s3f.push(f);
    }
    // Kamera: 15 fps (konfirmasi tambahan, tidak menggerakkan aktuator)
    this.camAcc += BASE_DT;
    if (this.camAcc >= 1 / FS.cam - 1e-9) {
      this.camAcc -= 1 / FS.cam;
      const r = this.sim.cam(), f = this.filters.cam.step(r);
      this.raw.cam = r; this.filt.cam = f; this.level.cam = f;
      if (f > th.cam) this.camHoldUntil = this.t + 6;
      this.flagRaw.cam = r > th.cam;
      this.hist.camraw.push(r); this.hist.camf.push(f);
    }
    this.flag.cam = this.t < this.camHoldUntil;

    // Flip-flop pengunci + persamaan keluaran
    const prevL = this.L, prevA = this.A;
    const doReset = this._reset; this._reset = false;
    this.L = latchStep(this.L, [this.flag.s1, this.flag.s2, this.flag.s3], doReset);
    this.A = combine(this.L);

    const names = ['Gempa', 'Banjir', 'Gas/Api'];
    for (let i = 0; i < 3; i++) {
      if (this.L[i] && !prevL[i]) this._emit('latch', `${names[i]} terdeteksi dan dikunci (L${i + 1}=1)`);
      if (!this.L[i] && prevL[i]) this._emit('clear', `${names[i]} dilepas oleh RESET (L${i + 1}=0)`);
    }
    if (doReset) this._emit('reset', this.L.some(Boolean) ? 'RESET ditekan, tetapi bahaya masih aktif' : 'RESET ditekan, kondisi aman');
    if (this.A.A1 !== prevA.A1) this._emit('out', `A1 sirine ${this.A.A1 ? 'ON' : 'OFF'}`);
    if (this.A.A2 !== prevA.A2) this._emit('out', `A2 pompa ${this.A.A2 ? 'ON' : 'OFF'}`);
    if (this.A.A3 !== prevA.A3) this._emit('out', `A3 ${this.A.A3 ? 'perintah tutup gas, kumparan katup OFF' : 'dilepas, kumparan katup ON'}`);

    // Data gerak aktuator (Bab 3.3): status, waktu, volume air Q = V/t
    if (this.A.A1) this.act.sirenSec += BASE_DT;
    if (this.A.A2) { this.act.pumpSec += BASE_DT; this.act.pumpLiters += (PUMP_LPM / 60) * BASE_DT; }
    this.act.valveClosed = !this.A.coil;

    if (this.n % 10 === 0) { // catat garis keluaran 20 Hz
      const o = this.outHist, b = (x) => (x ? 1 : 0);
      o.L1.push(b(this.L[0])); o.L2.push(b(this.L[1])); o.L3.push(b(this.L[2]));
      o.A1.push(b(this.A.A1)); o.A2.push(b(this.A.A2)); o.A3.push(b(this.A.A3)); o.coil.push(b(this.A.coil));
    }
  }

  /** Majukan waktu simulasi sebanyak sec detik. */
  advance(sec) { const k = Math.round(sec / BASE_DT); for (let i = 0; i < k; i++) this.tick(); }
}
