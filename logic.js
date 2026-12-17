// Logika peringatan (Bab 3.4 laporan):
//   A1 = S1 + S2 + S3   (sirine)
//   A2 = S2             (pompa)
//   A3 = S1 + S3        (perintah tutup gas); kumparan katup NC = NOT A3
// Setiap bahaya dikunci flip-flop sampai RESET ditekan DAN kondisi sudah aman:
//   jika RESET maka L = kondisi saat ini; selain itu L = L OR kondisi.

export const HAZARDS = ['Gempa', 'Banjir', 'Gas/Api'];

/** Persamaan keluaran dari tiga status terkunci L = [L1, L2, L3]. */
export function combine(L) {
  const [l1, l2, l3] = L;
  const A1 = l1 || l2 || l3;
  const A2 = l2;
  const A3 = l1 || l3;
  return { A1, A2, A3, coil: !A3 };
}

/** Satu langkah flip-flop pengunci. Mengembalikan array L baru. */
export function latchStep(L, cond, reset) {
  return reset ? cond.slice(0, 3).map(Boolean) : L.map((v, i) => Boolean(v || cond[i]));
}

/** Tabel kebenaran 8 baris (S1 S2 S3 -> A1 A2 A3 kumparan). */
export function truthTable() {
  const rows = [];
  for (let i = 0; i < 8; i++) {
    const S = [(i >> 2) & 1, (i >> 1) & 1, i & 1].map(Boolean);
    rows.push({ S, ...combine(S) });
  }
  return rows;
}

/** Indeks baris tabel kebenaran untuk status S1..S3. */
export const rowIndex = (S) => (S[0] ? 4 : 0) | (S[1] ? 2 : 0) | (S[2] ? 1 : 0);

/** Ambang deteksi bawaan. Nilai awal; dapat diubah di antarmuka. */
export const DEFAULT_THRESHOLDS = {
  s1: 0.08,    // g RMS (jendela 50 sampel = 0,25 s) setelah band-pass
  s2: 0.5,     // level logika setelah band-stop
  s3: 1.2,     // volt setelah low-pass
  cam: 15000,  // jumlah piksel berubah setelah high-pass
};
