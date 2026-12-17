// Pengolah sinyal digital: filter Butterworth (kaskade biquad, transformasi bilinear),
// FFT, dan utilitas statistik. Tanpa dependensi; dipakai browser dan Node (tes).

const TWO_PI = 2 * Math.PI;

/** Seksi orde-2 Butterworth, lowpass ('lp') atau highpass ('hp'), dengan pra-lengkung (prewarp). */
function butterSections(kind, fc, fs, order) {
  if (order % 2 !== 0 || order < 2) throw new Error('Orde filter harus genap');
  if (!(fc > 0 && fc < fs / 2)) throw new Error(`fc=${fc} harus di antara 0 dan fs/2=${fs / 2}`);
  const K = Math.tan((Math.PI * fc) / fs);
  const out = [];
  for (let k = 1; k <= order / 2; k++) {
    const a = 2 * Math.sin(((2 * k - 1) * Math.PI) / (2 * order));
    const norm = 1 / (1 + a * K + K * K);
    const a1 = 2 * (K * K - 1) * norm;
    const a2 = (1 - a * K + K * K) * norm;
    let b0, b1, b2;
    if (kind === 'lp') { b0 = K * K * norm; b1 = 2 * b0; b2 = b0; }
    else { b0 = norm; b1 = -2 * norm; b2 = norm; }
    out.push({ b0, b1, b2, a1, a2 });
  }
  return out;
}

const cmul = (a, b) => [a[0] * b[0] - a[1] * b[1], a[0] * b[1] + a[1] * b[0]];
const cdiv = (a, b) => {
  const d = b[0] * b[0] + b[1] * b[1];
  return [(a[0] * b[0] + a[1] * b[1]) / d, (a[1] * b[0] - a[0] * b[1]) / d];
};

/** Kaskade seksi biquad. Bentuk transposed direct-form II, sama dengan pseudocode laporan. */
export class Cascade {
  constructor(sections) {
    this.sections = sections;
    this.z1 = new Float64Array(sections.length);
    this.z2 = new Float64Array(sections.length);
  }
  step(x) {
    const S = this.sections;
    for (let i = 0; i < S.length; i++) {
      const s = S[i];
      const y = s.b0 * x + this.z1[i];
      this.z1[i] = s.b1 * x - s.a1 * y + this.z2[i];
      this.z2[i] = s.b2 * x - s.a2 * y;
      x = y;
    }
    return x;
  }
  reset() { this.z1.fill(0); this.z2.fill(0); }
  /** Respons frekuensi kompleks H(e^{jw}) pada f (Hz). */
  response(f, fs) {
    const w = (TWO_PI * f) / fs;
    const e1 = [Math.cos(-w), Math.sin(-w)];
    const e2 = [Math.cos(-2 * w), Math.sin(-2 * w)];
    let H = [1, 0];
    for (const s of this.sections) {
      const num = [s.b0 + s.b1 * e1[0] + s.b2 * e2[0], s.b1 * e1[1] + s.b2 * e2[1]];
      const den = [1 + s.a1 * e1[0] + s.a2 * e2[0], s.a1 * e1[1] + s.a2 * e2[1]];
      H = cmul(H, cdiv(num, den));
    }
    return H;
  }
}

/** Dua filter paralel yang keluarannya dijumlahkan (dipakai untuk band-stop = LP + HP). */
export class Parallel {
  constructor(a, b) { this.a = a; this.b = b; }
  step(x) { return this.a.step(x) + this.b.step(x); }
  reset() { this.a.reset(); this.b.reset(); }
  response(f, fs) {
    const A = this.a.response(f, fs), B = this.b.response(f, fs);
    return [A[0] + B[0], A[1] + B[1]];
  }
}

/**
 * Pabrik filter. Jenis: lowpass(fc), highpass(fc), bandpass(f1,f2), bandstop(f1,f2).
 * Band-pass = HP(f1) kaskade LP(f2); band-stop = LP(f1) + HP(f2). Orde per cabang = order,
 * sehingga orde total band-pass/band-stop = 2 x order (12 untuk order 6), sesuai laporan.
 */
export function makeFilter({ type, fc, f1, f2, fs, order = 6 }) {
  switch (type) {
    case 'lowpass': return new Cascade(butterSections('lp', fc, fs, order));
    case 'highpass': return new Cascade(butterSections('hp', fc, fs, order));
    case 'bandpass':
      return new Cascade([...butterSections('hp', f1, fs, order), ...butterSections('lp', f2, fs, order)]);
    case 'bandstop':
      return new Parallel(
        new Cascade(butterSections('lp', f1, fs, order)),
        new Cascade(butterSections('hp', f2, fs, order)),
      );
    default: throw new Error(`Jenis filter tidak dikenal: ${type}`);
  }
}

export const magDb = (H) => 20 * Math.log10(Math.max(Math.hypot(H[0], H[1]), 1e-12));

/** FFT radix-2 in-place; panjang harus pangkat dua. */
export function fft(re, im) {
  const n = re.length;
  if (n & (n - 1)) throw new Error('Panjang FFT harus pangkat dua');
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-TWO_PI) / len;
    const wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k, b = i + k + len / 2;
        const tr = re[b] * cr - im[b] * ci;
        const ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr; im[b] = im[a] - ti;
        re[a] += tr; im[a] += ti;
        const ncr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr; cr = ncr;
      }
    }
  }
}

/** Spektrum amplitudo satu sisi (jendela Hann), keluaran dalam satuan sinyal (mis. g). */
export function amplitudeSpectrum(samples, fs) {
  const N = samples.length;
  const re = new Float64Array(N), im = new Float64Array(N);
  let mean = 0;
  for (let i = 0; i < N; i++) mean += samples[i];
  mean /= N;
  for (let i = 0; i < N; i++) re[i] = (samples[i] - mean) * (0.5 - 0.5 * Math.cos((TWO_PI * i) / (N - 1)));
  fft(re, im);
  const half = N / 2, f = new Float64Array(half), mag = new Float64Array(half);
  for (let k = 0; k < half; k++) { f[k] = (k * fs) / N; mag[k] = (4 * Math.hypot(re[k], im[k])) / N; }
  return { f, mag };
}

export function rms(arr) {
  let s = 0;
  for (let i = 0; i < arr.length; i++) s += arr[i] * arr[i];
  return Math.sqrt(s / Math.max(arr.length, 1));
}

/** RMS geser dengan jendela n sampel (O(1) per sampel). */
export class RmsWindow {
  constructor(n) { this.n = n; this.buf = new Float64Array(n); this.i = 0; this.sum = 0; this.filled = 0; }
  push(x) {
    const old = this.buf[this.i];
    this.sum += x * x - old * old;
    this.buf[this.i] = x;
    this.i = (this.i + 1) % this.n;
    if (this.filled < this.n) this.filled++;
    if (this.sum < 0) this.sum = 0; // koreksi galat pembulatan
    return Math.sqrt(this.sum / this.n);
  }
  reset() { this.buf.fill(0); this.i = 0; this.sum = 0; this.filled = 0; }
}

/** Penyangga melingkar untuk riwayat sinyal. */
export class Ring {
  constructor(n) { this.n = n; this.buf = new Float32Array(n); this.head = 0; this.len = 0; }
  push(v) { this.buf[this.head] = v; this.head = (this.head + 1) % this.n; if (this.len < this.n) this.len++; }
  copyTo(out) {
    const start = (this.head - this.len + this.n) % this.n;
    for (let i = 0; i < this.len; i++) out[i] = this.buf[(start + i) % this.n];
    return this.len;
  }
  clear() { this.head = 0; this.len = 0; }
}
