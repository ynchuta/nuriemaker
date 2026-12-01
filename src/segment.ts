/**
 * 色の領域分け。画像を「色がほぼ同じひとまとまり」の領域に分ける。
 * 線画は、この領域どうしの境目（＝子どもが塗り分ける境目）として求める（lineart.ts の regionRender）。
 *
 * 分け方は Statistical Region Merging（Nock & Nielsen 2004）: となりあう画素の組を色の差が小さい順に見て、
 * 2 つの領域の平均色の差が「その大きさの領域なら偶然でもこれくらいは違う」範囲に収まればまとめる。
 * 速く（画素数にほぼ比例）、グラデーションや JPEG のノイズに強い。
 */
export function rgbToLab(px: Uint8ClampedArray, n: number): Float32Array {
  const lab = new Float32Array(n * 3);
  const f = (t: number) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  const lin = (c: number) => { c /= 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
  const LUT = new Float32Array(256); for (let i = 0; i < 256; i++) LUT[i] = lin(i);
  for (let i = 0; i < n; i++) {
    const r = LUT[px[i * 4]], g = LUT[px[i * 4 + 1]], b = LUT[px[i * 4 + 2]];
    const X = (0.4124 * r + 0.3576 * g + 0.1805 * b) / 0.95047, Y = 0.2126 * r + 0.7152 * g + 0.0722 * b, Z = (0.0193 * r + 0.1192 * g + 0.9505 * b) / 1.08883;
    const fx = f(X), fy = f(Y), fz = f(Z);
    lab[i * 3] = 116 * fy - 16; lab[i * 3 + 1] = 500 * (fx - fy); lab[i * 3 + 2] = 200 * (fy - fz);
  }
  return lab;
}

export interface Seg { label: Int32Array; count: number; mean: Float32Array; size: Int32Array }

/** SRM。col は 1 画素 3 チャンネル（0..255 くらいの尺度）。Q が大きいほど細かく分ける */
export function srm(col: Float32Array, w: number, h: number, Q: number): Seg {
  const n = w * h;
  const parent = new Int32Array(n); for (let i = 0; i < n; i++) parent[i] = i;
  const size = new Int32Array(n).fill(1);
  const sum = new Float64Array(n * 3); for (let i = 0; i < n * 3; i++) sum[i] = col[i];
  const find = (i: number) => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
  // 隣どうしの組を差の大きさ順に（バケツソート）
  const NB = 1024;
  const diffOf = (a: number, b: number) => Math.max(Math.abs(col[a * 3] - col[b * 3]), Math.abs(col[a * 3 + 1] - col[b * 3 + 1]), Math.abs(col[a * 3 + 2] - col[b * 3 + 2]));
  const cnt = new Int32Array(NB + 1);
  const m = 2 * n;
  const key = new Int32Array(m);
  const ea = new Int32Array(m);
  let k = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    if (x + 1 < w) { ea[k] = i * 2; key[k] = Math.min(NB - 1, Math.round(diffOf(i, i + 1) * 4)); k++; }
    if (y + 1 < h) { ea[k] = i * 2 + 1; key[k] = Math.min(NB - 1, Math.round(diffOf(i, i + w) * 4)); k++; }
  }
  for (let e = 0; e < k; e++) cnt[key[e] + 1]++;
  for (let b = 0; b < NB; b++) cnt[b + 1] += cnt[b];
  const order = new Int32Array(k);
  for (let e = 0; e < k; e++) order[cnt[key[e]]++] = ea[e];
  const g = 256;
  const logdelta = 2 * Math.log(6 * n);
  const bnd = (s: number) => (g * g * (Math.log(1 + s) * Math.min(g, s) + logdelta)) / (2 * Q * s);
  for (let e = 0; e < k; e++) {
    const code = order[e];
    const a = code >> 1;
    const b = code & 1 ? a + w : a + 1;
    let ra = find(a), rb = find(b);
    if (ra === rb) continue;
    const sa = size[ra], sb = size[rb];
    const lim = bnd(sa) + bnd(sb);
    let ok = true;
    for (let c = 0; c < 3; c++) {
      const d = sum[ra * 3 + c] / sa - sum[rb * 3 + c] / sb;
      if (d * d > lim) { ok = false; break; }
    }
    if (!ok) continue;
    if (sa < sb) { const t = ra; ra = rb; rb = t; }
    parent[rb] = ra; size[ra] += size[rb];
    for (let c = 0; c < 3; c++) sum[ra * 3 + c] += sum[rb * 3 + c];
  }
  return compact(parent, size, sum, n, find);
}

function compact(parent: Int32Array, size: Int32Array, sum: Float64Array, n: number, find: (i: number) => number): Seg {
  const label = new Int32Array(n);
  const id = new Int32Array(n).fill(-1);
  let count = 0;
  for (let i = 0; i < n; i++) { const r = find(i); if (id[r] < 0) id[r] = count++; label[i] = id[r]; }
  const mean = new Float32Array(count * 3), sz = new Int32Array(count);
  for (let i = 0; i < n; i++) { const r = find(i); if (parent[i] === i) { const l = id[r]; sz[l] = size[r]; for (let c = 0; c < 3; c++) mean[l * 3 + c] = sum[r * 3 + c] / size[r]; } }
  return { label, count, mean, size: sz };
}

/** minArea より小さい領域を、いちばん色の近い隣の領域にまとめる */
export function mergeSmall(seg: Seg, col: Float32Array, w: number, h: number, minArea: number): Seg {
  const n = w * h;
  const parent = new Int32Array(n); for (let i = 0; i < n; i++) parent[i] = i;
  const size = new Int32Array(n);
  const sum = new Float64Array(n * 3);
  // 代表＝各ラベルの最初の画素
  const rep = new Int32Array(seg.count).fill(-1);
  for (let i = 0; i < n; i++) { const l = seg.label[i]; if (rep[l] < 0) rep[l] = i; parent[i] = rep[l]; }
  for (let i = 0; i < n; i++) { const r = parent[i]; size[r]++; for (let c = 0; c < 3; c++) sum[r * 3 + c] += col[i * 3 + c]; }
  const find = (i: number) => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
  for (let pass = 0; pass < 3; pass++) {
    let changed = false;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = y * w + x;
      for (const j of [x + 1 < w ? i + 1 : -1, y + 1 < h ? i + w : -1]) {
        if (j < 0) continue;
        const a = find(i), b = find(j);
        if (a === b) continue;
        if (size[a] >= minArea && size[b] >= minArea) continue;
        // 小さい側をこの隣へ。1 周目は色の近い隣だけ、2 周目以降はどの隣でもよい
        let d = 0; for (let c = 0; c < 3; c++) { const t = sum[a * 3 + c] / size[a] - sum[b * 3 + c] / size[b]; d += t * t; }
        if (pass === 0 && d > 40 * 40) continue;
        const [big, small] = size[a] >= size[b] ? [a, b] : [b, a];
        parent[small] = big; size[big] += size[small]; for (let c = 0; c < 3; c++) sum[big * 3 + c] += sum[small * 3 + c];
        changed = true;
      }
    }
    if (!changed) break;
  }
  return compact(parent, size, sum, n, find);
}

export const toLab = (r: number, g: number, b: number): [number, number, number] => {
  const px = new Uint8ClampedArray([r, g, b, 255]);
  const l = rgbToLab(px, 1);
  return [l[0], l[1], l[2]];
};

/**
 * 影やハイライト（同じ色みで明るさだけ違う）の境目をまとめる。
 * hueDeg: 色み（色相）の差がこれ以下、maxDE: 色の差がこれ以下ならまとめる
 */
export function mergeShading(seg: Seg, w: number, h: number, hueDeg: number, maxDE: number, grayDL: number, keep?: Uint8Array): Seg {
  const n = w * h, R = seg.count;
  const parent = new Int32Array(R); for (let i = 0; i < R; i++) parent[i] = i;
  const find = (i: number) => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
  const size = Float64Array.from(seg.size);
  const sum = new Float64Array(R * 3);
  for (let r = 0; r < R; r++) for (let c = 0; c < 3; c++) sum[r * 3 + c] = seg.mean[r * 3 + c] * seg.size[r];
  // 隣り合う組
  const pairs = new Set<number>();
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x, a = seg.label[i];
    if (x + 1 < w) { const b = seg.label[i + 1]; if (a !== b) pairs.add(a < b ? a * R + b : b * R + a); }
    if (y + 1 < h) { const b = seg.label[i + w]; if (a !== b) pairs.add(a < b ? a * R + b : b * R + a); }
  }
  const labOf = (r: number) => toLab(sum[r * 3] / size[r], sum[r * 3 + 1] / size[r], sum[r * 3 + 2] / size[r]);
  const similar = (A: [number, number, number], B: [number, number, number]) => {
    const dE = Math.hypot(A[0] - B[0], A[1] - B[1], A[2] - B[2]);
    if (dE > maxDE) return false;
    const ca = Math.hypot(A[1], A[2]), cb = Math.hypot(B[1], B[2]);
    if (Math.min(ca, cb) < 12) return Math.hypot(A[1] - B[1], A[2] - B[2]) < 10 && Math.abs(A[0] - B[0]) < grayDL;
    let dh = Math.abs(Math.atan2(A[2], A[1]) - Math.atan2(B[2], B[1])) * 180 / Math.PI;
    if (dh > 180) dh = 360 - dh;
    return dh <= hueDeg;
  };
  const list = [...pairs].map((p) => [Math.floor(p / R), p % R]);
  // 差の小さい組から
  const d0 = list.map(([a, b]) => { const A = labOf(a), B = labOf(b); return Math.hypot(A[0] - B[0], A[1] - B[1], A[2] - B[2]); });
  const idx = list.map((_, i) => i).sort((i, j) => d0[i] - d0[j]);
  for (const k of idx) {
    if (keep && (keep[list[k][0]] || keep[list[k][1]])) continue;
    const a = find(list[k][0]), b = find(list[k][1]);
    if (a === b) continue;
    if (!similar(labOf(a), labOf(b))) continue;
    parent[b] = a; size[a] += size[b]; for (let c = 0; c < 3; c++) sum[a * 3 + c] += sum[b * 3 + c];
  }
  const id = new Int32Array(R).fill(-1);
  let count = 0;
  for (let r = 0; r < R; r++) { const q = find(r); if (id[q] < 0) id[q] = count++; }
  const label = new Int32Array(n);
  for (let i = 0; i < n; i++) label[i] = id[find(seg.label[i])];
  const mean = new Float32Array(count * 3), sz = new Int32Array(count);
  for (let r = 0; r < R; r++) if (find(r) === r) { const l = id[r]; sz[l] = size[r]; for (let c = 0; c < 3; c++) mean[l * 3 + c] = sum[r * 3 + c] / size[r]; }
  return { label, count, mean, size: sz };
}
