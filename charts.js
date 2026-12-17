// Gambar grafik di <canvas> tanpa pustaka luar.
const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

export function prep(canvas) {
  const dpr = window.devicePixelRatio || 1;
  const r = canvas.getBoundingClientRect();
  const w = Math.max(10, Math.round(r.width)), h = Math.max(10, Math.round(canvas.getAttribute('height') || r.height));
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  return { ctx, w, h };
}

const niceNum = (v) => (Math.abs(v) >= 1000 ? Math.round(v / 100) / 10 + 'k' : Math.abs(v) >= 10 ? v.toFixed(0) : Math.abs(v) >= 1 ? v.toFixed(1) : v.toFixed(2));

/** Gelombang mentah + tersaring; data rata kanan (sampel terakhir di tepi kanan), kapasitas jendela = cap. */
export function drawSignals(canvas, { raw, filt, n, cap, color, thr = null, unit = '', seconds = 10 }) {
  const { ctx, w, h } = prep(canvas);
  const padL = 44, padR = 8, padT = 8, padB = 18;
  const pw = w - padL - padR, ph = h - padT - padB;
  let lo = Infinity, hi = -Infinity;
  for (let i = 0; i < n; i++) {
    const a = raw[i], b = filt[i];
    if (a < lo) lo = a; if (a > hi) hi = a;
    if (b < lo) lo = b; if (b > hi) hi = b;
  }
  if (thr) for (const t of thr) { lo = Math.min(lo, t.y); hi = Math.max(hi, t.y); }
  if (!isFinite(lo)) { lo = -1; hi = 1; }
  if (hi - lo < 1e-6) { hi += 0.5; lo -= 0.5; }
  const pad = (hi - lo) * 0.1; lo -= pad; hi += pad;
  const Y = (v) => padT + ph * (1 - (v - lo) / (hi - lo));
  ctx.lineWidth = 1; ctx.strokeStyle = '#1b2748'; ctx.fillStyle = css('--faint'); ctx.font = '11px ' + css('--mono');
  ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
  for (let k = 0; k <= 4; k++) {
    const v = lo + ((hi - lo) * k) / 4, y = Y(v);
    ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(w - padR, y); ctx.stroke();
    ctx.fillText(niceNum(v), padL - 6, y);
  }
  ctx.textAlign = 'center'; ctx.textBaseline = 'top';
  for (let s = 0; s <= seconds; s += 2) ctx.fillText(s === seconds ? 'kini' : `-${seconds - s}s`, padL + (pw * s) / seconds, h - padB + 4);
  if (thr) {
    ctx.setLineDash([5, 4]); ctx.strokeStyle = css('--bad');
    for (const t of thr) { ctx.beginPath(); ctx.moveTo(padL, Y(t.y)); ctx.lineTo(w - padR, Y(t.y)); ctx.stroke(); }
    ctx.setLineDash([]);
  }
  const line = (arr, stroke, lw) => {
    if (n < 2) return;
    ctx.strokeStyle = stroke; ctx.lineWidth = lw; ctx.beginPath();
    for (let i = 0; i < n; i++) {
      const x = padL + pw * (1 - (n - 1 - i) / (cap - 1)), y = Y(arr[i]);
      i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
    }
    ctx.stroke();
  };
  line(raw, css('--raw'), 1);
  line(filt, color, 1.8);
  if (unit) { ctx.fillStyle = css('--faint'); ctx.textAlign = 'left'; ctx.textBaseline = 'top'; ctx.fillText(unit, padL + 4, padT + 2); }
}

/** Garis waktu digital: tiap baris satu sinyal 0/1 (ring 20 Hz). */
export function drawTimeline(canvas, rows, seconds = 60) {
  const { ctx, w, h } = prep(canvas);
  const padL = 96, padR = 8, padT = 6, padB = 20;
  const pw = w - padL - padR, rh = (h - padT - padB) / rows.length;
  ctx.font = '11.5px ' + css('--mono');
  rows.forEach((r, i) => {
    const y0 = padT + i * rh, top = y0 + rh * 0.22, bot = y0 + rh * 0.78;
    ctx.fillStyle = i % 2 ? '#0d1530' : '#0b1328'; ctx.fillRect(padL, y0, pw, rh);
    ctx.fillStyle = css('--muted'); ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
    ctx.fillText(r.label, padL - 8, y0 + rh / 2);
    const n = r.n, total = seconds * 20;
    if (!n) return;
    ctx.fillStyle = r.color; ctx.globalAlpha = 0.85;
    let start = -1;
    for (let k = 0; k <= n; k++) {
      const on = k < n && r.data[k] > 0.5;
      if (on && start < 0) start = k;
      if (!on && start >= 0) {
        const x1 = padL + pw * (1 - (n - start) / total), x2 = padL + pw * (1 - (n - k) / total);
        ctx.fillRect(x1, top, Math.max(x2 - x1, 1), bot - top); start = -1;
      }
    }
    ctx.globalAlpha = 1;
  });
  ctx.fillStyle = css('--faint'); ctx.textAlign = 'center'; ctx.textBaseline = 'top';
  for (let s = 0; s <= seconds; s += 10) ctx.fillText(s === seconds ? 'sekarang' : `-${seconds - s}s`, padL + (pw * s) / seconds, h - padB + 4);
}

/** Spektrum amplitudo dalam dB (referensi 1 satuan sinyal), 0..fmax Hz. */
export function drawSpectrum(canvas, specs, fmax = 100) {
  const { ctx, w, h } = prep(canvas);
  const padL = 58, padR = 14, padT = 8, padB = 22, pw = w - padL - padR, ph = h - padT - padB;
  const dbLo = -100, dbHi = 0;
  const X = (f) => padL + (pw * f) / fmax, Y = (d) => padT + ph * (1 - (Math.min(Math.max(d, dbLo), dbHi) - dbLo) / (dbHi - dbLo));
  ctx.strokeStyle = '#1b2748'; ctx.fillStyle = css('--faint'); ctx.font = '11px ' + css('--mono'); ctx.lineWidth = 1;
  ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
  for (let d = dbLo; d <= dbHi; d += 20) { ctx.beginPath(); ctx.moveTo(padL, Y(d)); ctx.lineTo(w - padR, Y(d)); ctx.stroke(); ctx.fillText(`${d} dB`, padL - 4, Y(d)); }
  ctx.textAlign = 'center'; ctx.textBaseline = 'top';
  for (let f = 0; f <= fmax; f += 10) ctx.fillText(f === fmax ? `${f} Hz` : `${f}`, X(f), h - padB + 5);
  for (const s of specs) {
    ctx.strokeStyle = s.color; ctx.lineWidth = s.lw; ctx.beginPath();
    for (let k = 0; k < s.f.length; k++) {
      if (s.f[k] > fmax) break;
      const d = 20 * Math.log10(Math.max(s.mag[k], 1e-6));
      k ? ctx.lineTo(X(s.f[k]), Y(d)) : ctx.moveTo(X(s.f[k]), Y(d));
    }
    ctx.stroke();
  }
}

/** Respons magnitudo filter, sumbu frekuensi logaritmik. */
export function drawBode(canvas, filter, fs, marks = []) {
  const { ctx, w, h } = prep(canvas);
  const padL = 58, padR = 14, padT = 8, padB = 22, pw = w - padL - padR, ph = h - padT - padB;
  const fLo = 0.01, fHi = fs / 2, dbLo = -100, dbHi = 6;
  const lx = (f) => Math.log10(f / fLo) / Math.log10(fHi / fLo);
  const X = (f) => padL + pw * lx(f), Y = (d) => padT + ph * (1 - (Math.min(Math.max(d, dbLo), dbHi) - dbLo) / (dbHi - dbLo));
  ctx.strokeStyle = '#1b2748'; ctx.fillStyle = css('--faint'); ctx.font = '11px ' + css('--mono'); ctx.lineWidth = 1;
  ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
  for (let d = -100; d <= 0; d += 20) { ctx.beginPath(); ctx.moveTo(padL, Y(d)); ctx.lineTo(w - padR, Y(d)); ctx.stroke(); ctx.fillText(`${d} dB`, padL - 4, Y(d)); }
  ctx.textAlign = 'center'; ctx.textBaseline = 'top';
  for (let e = -2; Math.pow(10, e) <= fHi; e++) { const f = Math.pow(10, e); if (f < fLo) continue; ctx.beginPath(); ctx.moveTo(X(f), padT); ctx.lineTo(X(f), padT + ph); ctx.stroke(); ctx.fillText(f >= 1 ? `${f}` : `${f}`, X(f), h - padB + 5); }
  ctx.setLineDash([4, 4]); ctx.strokeStyle = css('--bad');
  for (const f of marks) if (f > fLo && f < fHi) { ctx.beginPath(); ctx.moveTo(X(f), padT); ctx.lineTo(X(f), padT + ph); ctx.stroke(); }
  ctx.setLineDash([]);
  ctx.strokeStyle = css('--c2'); ctx.lineWidth = 2; ctx.beginPath();
  const pts = 240;
  for (let i = 0; i <= pts; i++) {
    const f = fLo * Math.pow(fHi / fLo, i / pts) * (i === pts ? 0.999 : 1);
    const H = filter.response(f, fs), d = 20 * Math.log10(Math.max(Math.hypot(H[0], H[1]), 1e-12));
    i ? ctx.lineTo(X(f), Y(d)) : ctx.moveTo(X(f), Y(d));
  }
  ctx.stroke();
}
