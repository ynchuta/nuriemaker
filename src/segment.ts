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

/**
 * 黒っぽい服・黒ベタの「まだら」をまとめる。
 * 暗い領域どうし（L* が darkL 以下）の境目のうち、境目をまたぐ明るさの変化がなだらか（グラデーション）で、
 * 描かれた線（ink）も通っていないものは、色みに関係なく 1 つの面にまとめる。
 * 暗い色は色み（色相）がぶれやすく、影やハイライトのグラデーションで細かく分かれてしまうため。
 * smallMax 以下の小さな領域どうし（目の瞳と虹彩など）はまとめない。
 */
export function mergeDarkGradients(seg: Seg, w: number, h: number, gray: Float32Array, ink: Uint8Array, darkL: number, maxStep: number, smallMax: number): Seg {
  const n = w * h, R = seg.count;
  const L = new Float32Array(R);
  for (let r = 0; r < R; r++) L[r] = toLab(seg.mean[r * 3], seg.mean[r * 3 + 1], seg.mean[r * 3 + 2])[0];
  // 組ごとに: 境目の長さ・明るさの段差の合計・線の通っている数
  const stat = new Map<number, [number, number, number]>();
  const add = (a: number, b: number, step: number, inked: boolean) => {
    const key = a < b ? a * R + b : b * R + a;
    let s = stat.get(key);
    if (!s) stat.set(key, (s = [0, 0, 0]));
    s[0]++; s[1] += step; if (inked) s[2]++;
  };
  // 領域ごとの境目の長さ（ほかの領域と接している長さ）
  const perim = new Float64Array(R);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x, a = seg.label[i];
    if (x + 1 < w && seg.label[i + 1] !== a) { perim[a]++; perim[seg.label[i + 1]]++; }
    if (y + 1 < h && seg.label[i + w] !== a) { perim[a]++; perim[seg.label[i + w]]++; }
  }
  const D = 2;
  for (let y = D; y < h - D; y++) for (let x = D; x < w - D; x++) {
    const i = y * w + x, a = seg.label[i];
    if (L[a] > darkL) continue;
    const bx = seg.label[i + 1];
    if (bx !== a && L[bx] <= darkL) add(a, bx, Math.abs(gray[i - D + 1] - gray[i + D]) , !!(ink[i] || ink[i + 1]));
    const by = seg.label[i + w];
    if (by !== a && L[by] <= darkL) add(a, by, Math.abs(gray[i - (D - 1) * w] - gray[i + D * w]), !!(ink[i] || ink[i + w]));
  }
  const parent = new Int32Array(R); for (let r = 0; r < R; r++) parent[r] = r;
  const find = (r: number) => { while (parent[r] !== r) { parent[r] = parent[parent[r]]; r = parent[r]; } return r; };
  const size = Float64Array.from(seg.size);
  const sum = new Float64Array(R * 3);
  for (let r = 0; r < R; r++) for (let c = 0; c < 3; c++) sum[r * 3 + c] = seg.mean[r * 3 + c] * seg.size[r];
  // グラデーションらしい組（明るさの段差がなだらかで、描かれた線が通っていない）
  const cand: [number, number][] = [];
  const compat = new Float64Array(R);
  for (const [key, [len, steps, inked]] of stat) {
    const a0 = Math.floor(key / R), b0 = key % R;
    if (Math.max(seg.size[a0], seg.size[b0]) <= smallMax) continue;
    if (len < 4 || steps / len > maxStep || inked > len * 0.45) continue;
    // グラデーションなら、境目での段差は 2 つの面の明るさの差よりずっと小さい（だんだん変わっている）。
    // 段差が面どうしの差と同じくらいなら、似た暗い色どうしの本当の境目（黒い服と濃い色の髪など）なのでまとめない
    const ga = 0.299 * seg.mean[a0 * 3] + 0.587 * seg.mean[a0 * 3 + 1] + 0.114 * seg.mean[a0 * 3 + 2];
    const gb = 0.299 * seg.mean[b0 * 3] + 0.587 * seg.mean[b0 * 3 + 1] + 0.114 * seg.mean[b0 * 3 + 2];
    if (steps / len > 0.5 * Math.abs(ga - gb)) continue;
    cand.push([a0, b0]);
    compat[a0] += len; compat[b0] += len;
  }
  // 境目の半分以上がこうしたなだらかな境目である面（同じ服の中のグラデーションの帯や明るい部分）だけをまとめる。
  // 境目のごく一部でなだらかに接しているだけなら、別の物（髪と服など）の境目なので残す
  //  ただし、色み（色相）がそろっている組（茶色→こげ茶→黒っぽい茶のような、同じ色の明るさ違い）は、まわりの様子によらずまとめる
  const labs = Array.from({ length: R }, (_, r) => toLab(seg.mean[r * 3], seg.mean[r * 3 + 1], seg.mean[r * 3 + 2]));
  const sameHue = (a: number, b: number) => {
    const A = labs[a], B = labs[b];
    const ca = Math.hypot(A[1], A[2]), cb = Math.hypot(B[1], B[2]);
    if (Math.min(ca, cb) < 4) return Math.max(ca, cb) < 10;
    let dh = Math.abs(Math.atan2(A[2], A[1]) - Math.atan2(B[2], B[1])) * 180 / Math.PI;
    if (dh > 180) dh = 360 - dh;
    return dh <= 40;
  };
  for (const [a0, b0] of cand) {
    const s0 = perim[a0] <= perim[b0] ? a0 : b0;
    if (compat[s0] < 0.5 * perim[s0] && !sameHue(a0, b0)) continue;
    const a = find(a0), b = find(b0);
    if (a === b) continue;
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

