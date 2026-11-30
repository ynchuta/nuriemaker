// 「線をなぞって描き直す」処理。
//
// 見つけた線（白黒の画素）をそのまま太らせるのではなく、
//   1. 1px の中心線を「始点・終点・分かれ道」でつながった 1 本 1 本のストローク（点の列）に分ける
//   2. 短いゴミのストロークを捨て、途切れた線の端を近くの線へつなぐ（塗り分けやすくする）
//   3. 各ストロークをなめらかにし、丸いペンで同じ太さで引き直す（線の端は少し細くして手描き風に）
// ことで、ガタガタ・太さのムラ・途切れのない、ペンで描いたような線にする。
// 瞳のような丸い黒い塊は線にせず「塗り」として残す（別処理、lineart.ts 側）。

export type Pt = [number, number];

export interface Stroke {
  pts: Pt[];
  /** 始点・終点が線の端（どこにもつながっていない）か */
  freeStart: boolean;
  freeEnd: boolean;
}

/** 線の端を細くするときの、いちばん細いところの太さ（ふつうの太さに対する割合） */
const TAPER_MIN = 0.6;

const OFFS8 = (w: number) => [-w - 1, -w, -w + 1, 1, w + 1, w, w - 1, -1];

/**
 * 細線化した線の「階段の角」（上下左右の 2 方向に隣がいて、消してもつながりが変わらない画素）を取り除き、
 * どの線の途中の画素も隣が 2 つだけになるようにする。外周 1px は白である前提。
 */
export function removeStaircase(mask: Uint8Array, w: number, h: number): void {
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      if (!mask[i]) continue;
      const n = mask[i - w], e = mask[i + 1], s = mask[i + w], wv = mask[i - 1];
      if (!((n && e) || (e && s) || (s && wv) || (wv && n))) continue;
      // 8 連結の連結数（横井の式）が 1 なら、消してもつながりは保たれる
      // x[0..7] = 右, 右上, 上, 左上, 左, 左下, 下, 右下
      const x8 = [mask[i + 1], mask[i - w + 1], mask[i - w], mask[i - w - 1], mask[i - 1], mask[i + w - 1], mask[i + w], mask[i + w + 1]];
      let conn = 0;
      let b = 0;
      for (let k = 0; k < 8; k++) b += x8[k];
      for (const k of [0, 2, 4, 6]) {
        const a0 = 1 - x8[k], a1 = 1 - x8[(k + 1) % 8], a2 = 1 - x8[(k + 2) % 8];
        conn += a0 - a0 * a1 * a2;
      }
      if (conn === 1 && b >= 2) mask[i] = 0;
    }
  }
}

/** 1px の中心線をストロークの集まりに分ける */
export function traceSkeleton(mask: Uint8Array, w: number, h: number): Stroke[] {
  const n = w * h;
  const offs = OFFS8(w);
  const deg = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    if (!mask[i]) continue;
    const x = i % w;
    if (x === 0 || x === w - 1 || i < w || i >= n - w) continue;
    let c = 0;
    for (const o of offs) if (mask[i + o]) c++;
    deg[i] = c;
  }
  const isNode = (i: number) => mask[i] === 1 && deg[i] !== 2;
  const visited = new Uint8Array(n);
  const strokes: Stroke[] = [];
  const toPt = (i: number): Pt => [i % w, Math.floor(i / w)];

  const walk = (start: number, first: number): Stroke | null => {
    const path = [start, first];
    let prev = start;
    let cur = first;
    visited[first] = 1;
    while (!isNode(cur)) {
      let next = -1;
      for (const o of offs) {
        const j = cur + o;
        if (j === prev || !mask[j]) continue;
        if (isNode(j)) { next = j; break; }
        if (!visited[j]) next = j;
      }
      if (next < 0) break;
      if (!isNode(next)) {
        visited[next] = 1;
      }
      path.push(next);
      prev = cur;
      cur = next;
    }
    const last = path[path.length - 1];
    return {
      pts: path.map(toPt),
      freeStart: deg[start] <= 1,
      freeEnd: isNode(last) ? deg[last] <= 1 : false,
    };
  };

  // 分かれ道・端から出発してたどる
  for (let i = 0; i < n; i++) {
    if (!isNode(i)) continue;
    if (deg[i] === 0) {
      continue; // 孤立した 1 画素は捨てる
    }
    for (const o of offs) {
      const j = i + o;
      if (!mask[j]) continue;
      if (isNode(j)) {
        if (j > i) strokes.push({ pts: [toPt(i), toPt(j)], freeStart: deg[i] <= 1, freeEnd: deg[j] <= 1 });
        continue;
      }
      if (visited[j]) continue;
      const s = walk(i, j);
      if (s) strokes.push(s);
    }
  }
  // 分かれ道のない輪っか
  for (let i = 0; i < n; i++) {
    if (!mask[i] || visited[i] || isNode(i)) continue;
    visited[i] = 1;
    let first = -1;
    for (const o of offs) if (mask[i + o] && !isNode(i + o)) { first = i + o; break; }
    if (first < 0) continue;
    const s = walk(i, first);
    if (s) {
      s.pts.push(s.pts[0]);
      s.freeStart = s.freeEnd = false;
      strokes.push(s);
    }
  }
  return strokes;
}

const strokeLength = (pts: Pt[]) => {
  let l = 0;
  for (let k = 1; k < pts.length; k++) l += Math.hypot(pts[k][0] - pts[k - 1][0], pts[k][1] - pts[k - 1][1]);
  return l;
};

/**
 * ストロークどうしのつながり（端点の位置が同じかどうか）でまとまりを作り、
 * 合計の長さが minLen 未満のまとまりを捨てる（細かいかすれ・模様のゴミ）。
 */
export function dropShortGroups(strokes: Stroke[], minLen: number): Stroke[] {
  const parent = strokes.map((_, k) => k);
  const find = (k: number): number => (parent[k] === k ? k : (parent[k] = find(parent[k])));
  const owner = new Map<string, number>();
  strokes.forEach((s, k) => {
    for (const p of [s.pts[0], s.pts[s.pts.length - 1]]) {
      const key = p[0] + ',' + p[1];
      const o = owner.get(key);
      if (o === undefined) owner.set(key, k);
      else parent[find(o)] = find(k);
    }
  });
  // 隣り合う分かれ道画素どうしもつなぐ
  for (const [key, k] of owner) {
    const [x, y] = key.split(',').map(Number);
    for (let dy = -1; dy <= 1; dy++)
      for (let dx = -1; dx <= 1; dx++) {
        const o = owner.get(x + dx + ',' + (y + dy));
        if (o !== undefined) parent[find(o)] = find(k);
      }
  }
  const total = new Map<number, number>();
  strokes.forEach((s, k) => {
    const r = find(k);
    total.set(r, (total.get(r) ?? 0) + strokeLength(s.pts));
  });
  return strokes.filter((_, k) => total.get(find(k))! >= minLen);
}

/**
 * 途切れた線の端（つながっていない端点）から、線の向きの先 maxGap px 以内にある別の線へ橋をかける。
 * 塗り絵ではすき間があると塗り分けにくいので、近くの線へつないで領域を閉じる。
 */
export function closeGaps(strokes: Stroke[], w: number, h: number, maxGap: number): Stroke[] {
  if (maxGap <= 0) return strokes;
  // どの画素がどのストロークの何番目か
  const owner = new Int32Array(w * h).fill(-1);
  const index = new Int32Array(w * h);
  strokes.forEach((s, k) =>
    s.pts.forEach((p, idx) => {
      const i = p[1] * w + p[0];
      owner[i] = k;
      index[i] = idx;
    }),
  );
  const bridges: Stroke[] = [];
  const g = Math.ceil(maxGap);
  const cosMax = Math.cos((40 * Math.PI) / 180);
  const usedTarget = new Set<number>();
  strokes.forEach((s, k) => {
    for (const atStart of [true, false]) {
      if (atStart ? !s.freeStart : !s.freeEnd) continue;
      const pts = s.pts;
      if (pts.length < 4) continue;
      const end = atStart ? pts[0] : pts[pts.length - 1];
      const back = atStart ? pts[Math.min(pts.length - 1, 8)] : pts[Math.max(0, pts.length - 9)];
      let dx = end[0] - back[0];
      let dy = end[1] - back[1];
      const dl = Math.hypot(dx, dy);
      if (dl < 1) continue;
      dx /= dl;
      dy /= dl;
      const myIdx = atStart ? 0 : pts.length - 1;
      let best = -1;
      let bestScore = Infinity;
      for (let yy = Math.max(0, end[1] - g); yy <= Math.min(h - 1, end[1] + g); yy++) {
        for (let xx = Math.max(0, end[0] - g); xx <= Math.min(w - 1, end[0] + g); xx++) {
          const i = yy * w + xx;
          const o = owner[i];
          if (o < 0) continue;
          const vx = xx - end[0];
          const vy = yy - end[1];
          const d = Math.hypot(vx, vy);
          if (d < 1.5 || d > maxGap) continue;
          // 自分自身の近くの部分にはつながない
          if (o === k && Math.abs(index[i] - myIdx) < maxGap * 2.5) continue;
          const cos = (vx * dx + vy * dy) / d;
          if (cos < cosMax) continue;
          const score = d * (2 - cos);
          if (score < bestScore) {
            bestScore = score;
            best = i;
          }
        }
      }
      if (best < 0) continue;
      // 向かい合う 2 つの端点が互いに同じ橋をかけないように
      const key = Math.min(best, end[1] * w + end[0]) * 1e7 + Math.max(best, end[1] * w + end[0]);
      if (usedTarget.has(key)) continue;
      usedTarget.add(key);
      if (atStart) s.freeStart = false;
      else s.freeEnd = false;
      bridges.push({ pts: [end, [best % w, Math.floor(best / w)]], freeStart: false, freeEnd: false });
    }
  });
  return strokes.concat(bridges);
}

/** 点の列をなめらかにする（両端は動かさない）。radius は平均をとる前後の点の数 */
export function smoothStroke(pts: Pt[], radius: number, passes = 2): Pt[] {
  if (pts.length < 3 || radius < 1) return pts;
  const closed = pts.length > 3 && pts[0][0] === pts[pts.length - 1][0] && pts[0][1] === pts[pts.length - 1][1];
  let cur = pts.map((p) => [p[0], p[1]] as Pt);
  const n = cur.length;
  for (let pass = 0; pass < passes; pass++) {
    const next = cur.map((p) => [p[0], p[1]] as Pt);
    for (let k = closed ? 0 : 1; k < (closed ? n - 1 : n - 1); k++) {
      // 端に近いところは窓を小さくして、端の位置がずれないようにする
      const r = closed ? radius : Math.min(radius, k, n - 1 - k);
      let sx = 0, sy = 0, c = 0;
      for (let j = -r; j <= r; j++) {
        let m = k + j;
        if (closed) m = ((m % (n - 1)) + (n - 1)) % (n - 1);
        sx += cur[m][0];
        sy += cur[m][1];
        c++;
      }
      next[k] = [sx / c, sy / c];
    }
    if (closed) next[n - 1] = next[0];
    cur = next;
  }
  return cur;
}

/**
 * ストロークを丸いペンで描く。coverage（0〜1）に、濃い方を残す形で書き込む。
 * taper: 線の端（どこにもつながらない端）を細くする長さ（px）。0 で同じ太さのまま。
 */
export function drawStrokes(coverage: Float32Array, w: number, h: number, strokes: Stroke[], radius: number, taper: number): void {
  const minR = Math.max(0.6, radius * TAPER_MIN);
  for (const s of strokes) {
    const pts = s.pts;
    if (pts.length === 0) continue;
    // 端からの距離（弧長）
    const acc = [0];
    for (let k = 1; k < pts.length; k++) acc.push(acc[k - 1] + Math.hypot(pts[k][0] - pts[k - 1][0], pts[k][1] - pts[k - 1][1]));
    const total = acc[acc.length - 1];
    // 短い線（口・まつ毛など）は細くすると点のようになって見えなくなるので、細くしない
    const tp = total < radius * 8 ? 0 : Math.min(taper, total * 0.3);
    const rAt = (k: number) => {
      let r = radius;
      if (tp > 0) {
        if (s.freeStart && acc[k] < tp) r = Math.min(r, minR + (radius - minR) * (acc[k] / tp));
        if (s.freeEnd && total - acc[k] < tp) r = Math.min(r, minR + (radius - minR) * ((total - acc[k]) / tp));
      }
      return r;
    };
    if (pts.length === 1) {
      capsule(coverage, w, h, pts[0], pts[0], radius, radius);
      continue;
    }
    for (let k = 1; k < pts.length; k++) capsule(coverage, w, h, pts[k - 1], pts[k], rAt(k - 1), rAt(k));
  }
}

/** 2 点を結ぶ、両端の半径が r0・r1 のカプセル形を描く（縁は 1px なめらか） */
function capsule(cov: Float32Array, w: number, h: number, a: Pt, b: Pt, r0: number, r1: number) {
  const rm = Math.max(r0, r1);
  const x0 = Math.max(0, Math.floor(Math.min(a[0], b[0]) - rm - 1));
  const x1 = Math.min(w - 1, Math.ceil(Math.max(a[0], b[0]) + rm + 1));
  const y0 = Math.max(0, Math.floor(Math.min(a[1], b[1]) - rm - 1));
  const y1 = Math.min(h - 1, Math.ceil(Math.max(a[1], b[1]) + rm + 1));
  const vx = b[0] - a[0];
  const vy = b[1] - a[1];
  const ll = vx * vx + vy * vy;
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      let t = ll > 0 ? ((x - a[0]) * vx + (y - a[1]) * vy) / ll : 0;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const px = a[0] + vx * t - x;
      const py = a[1] + vy * t - y;
      const r = r0 + (r1 - r0) * t;
      const ink = r + 0.5 - Math.sqrt(px * px + py * py);
      if (ink <= 0) continue;
      const i = y * w + x;
      const v = ink >= 1 ? 1 : ink;
      if (v > cov[i]) cov[i] = v;
    }
  }
}

/**
 * 細線化すると線の端が「線の太さの半分」ほど短くなる。どこにもつながらない端を、
 * 線の向きのまま元の線（mask）の外に出るところまで伸ばして、元の長さに戻す。
 */
export function extendFreeEnds(strokes: Stroke[], mask: Uint8Array, w: number, h: number, maxExt: number): void {
  for (const s of strokes) {
    for (const atStart of [true, false]) {
      if (atStart ? !s.freeStart : !s.freeEnd) continue;
      const pts = s.pts;
      if (pts.length < 3) continue;
      const end = atStart ? pts[0] : pts[pts.length - 1];
      const back = atStart ? pts[Math.min(pts.length - 1, 6)] : pts[Math.max(0, pts.length - 7)];
      let dx = end[0] - back[0];
      let dy = end[1] - back[1];
      const dl = Math.hypot(dx, dy);
      if (dl < 1) continue;
      dx /= dl;
      dy /= dl;
      const add: Pt[] = [];
      for (let k = 1; k <= maxExt; k++) {
        const x = Math.round(end[0] + dx * k);
        const y = Math.round(end[1] + dy * k);
        if (x < 0 || y < 0 || x >= w || y >= h || !mask[y * w + x]) break;
        add.push([x, y]);
      }
      if (!add.length) continue;
      if (atStart) s.pts = add.reverse().concat(pts);
      else s.pts = pts.concat(add);
    }
  }
}

/**
 * 鋭い角（前髪の先など）の点の番号を探す。各点で「arm px 手前から来る向き」と「arm px 先へ行く向き」を比べ、
 * cornerDeg 度以上曲がっていて、前後 arm px の中でいちばん大きく曲がっている点を角とする。
 * 円のようにゆるやかに曲がる線は、arm の長さでは少ししか曲がらないので角にならない。
 */
export function findCorners(pts: Pt[], cornerDeg: number, arm: number): number[] {
  const n = pts.length;
  if (n < 5) return [];
  const acc = [0];
  for (let k = 1; k < n; k++) acc.push(acc[k - 1] + Math.hypot(pts[k][0] - pts[k - 1][0], pts[k][1] - pts[k - 1][1]));
  const turn = new Float32Array(n);
  let lo = 0, hi = 0;
  for (let k = 0; k < n; k++) {
    while (acc[k] - acc[lo] > arm) lo++;
    if (hi < k) hi = k;
    while (hi < n - 1 && acc[hi] - acc[k] < arm) hi++;
    // 両側に arm の長さがとれないところ（線の端の近く）は角にしない
    if (acc[k] - acc[0] < arm * 0.9 || acc[n - 1] - acc[k] < arm * 0.9) continue;
    const a = lo > 0 ? lo - 1 : lo;
    const ux = pts[k][0] - pts[a][0], uy = pts[k][1] - pts[a][1];
    const vx = pts[hi][0] - pts[k][0], vy = pts[hi][1] - pts[k][1];
    const lu = Math.hypot(ux, uy), lv = Math.hypot(vx, vy);
    if (lu === 0 || lv === 0) continue;
    turn[k] = (Math.acos(clamp1((ux * vx + uy * vy) / (lu * lv))) * 180) / Math.PI;
  }
  const corners: number[] = [];
  for (let k = 0; k < n; k++) {
    if (turn[k] < cornerDeg) continue;
    let isMax = true;
    for (let j = k - 1; j >= 0 && acc[k] - acc[j] <= arm; j--) if (turn[j] > turn[k]) { isMax = false; break; }
    for (let j = k + 1; isMax && j < n && acc[j] - acc[k] <= arm; j++) if (turn[j] >= turn[k]) { isMax = false; break; }
    if (isMax) corners.push(k);
  }
  return corners;
}

const clamp1 = (v: number) => (v < -1 ? -1 : v > 1 ? 1 : v);

/** 点の列を角の点で区切った区間ごとになめらかにする（角と両端は動かさない） */
export function smoothKeepingCorners(pts: Pt[], radius: number, corners: number[], passes = 2): Pt[] {
  const closed = pts.length > 3 && pts[0][0] === pts[pts.length - 1][0] && pts[0][1] === pts[pts.length - 1][1];
  if (!corners.length) return smoothStroke(pts, radius, passes);
  const cuts = [0, ...corners.filter((c) => c > 0 && c < pts.length - 1), pts.length - 1];
  const out: Pt[] = [];
  for (let k = 0; k < cuts.length - 1; k++) {
    // 閉じた線を区切った区間は、端を固定した開いた線として扱う（つなぎ目＝角はそのまま）
    const seg = smoothStroke(pts.slice(cuts[k], cuts[k + 1] + 1), radius, passes);
    if (k > 0) seg.shift();
    out.push(...seg);
  }
  if (closed) out[out.length - 1] = out[0];
  return out;
}

// ---- ベジェ曲線あてはめ（点を減らしてなめらかな曲線にする） ----
type V = [number, number];
const vsub = (a: V, b: V): V => [a[0] - b[0], a[1] - b[1]];
const vadd = (a: V, b: V): V => [a[0] + b[0], a[1] + b[1]];
const vmul = (a: V, s: number): V => [a[0] * s, a[1] * s];
const vdot = (a: V, b: V) => a[0] * b[0] + a[1] * b[1];
const vlen = (a: V) => Math.hypot(a[0], a[1]);
const vnorm = (a: V): V => { const l = vlen(a) || 1; return [a[0] / l, a[1] / l]; };
export type Bezier = [V, V, V, V];
function bez(b: Bezier, t: number): V {
  const mt = 1 - t;
  const a = mt * mt * mt, c = 3 * mt * mt * t, d = 3 * mt * t * t, e = t * t * t;
  return [a * b[0][0] + c * b[1][0] + d * b[2][0] + e * b[3][0], a * b[0][1] + c * b[1][1] + d * b[2][1] + e * b[3][1]];
}
function bezD1(b: Bezier, t: number): V {
  const mt = 1 - t;
  return vadd(vadd(vmul(vsub(b[1], b[0]), 3 * mt * mt), vmul(vsub(b[2], b[1]), 6 * mt * t)), vmul(vsub(b[3], b[2]), 3 * t * t));
}
function bezD2(b: Bezier, t: number): V {
  return vadd(vmul(vadd(vsub(b[2], vmul(b[1], 2)), b[0]), 6 * (1 - t)), vmul(vadd(vsub(b[3], vmul(b[2], 2)), b[1]), 6 * t));
}
function chordParams(p: V[], a: number, b: number): number[] {
  const u = [0];
  for (let i = a + 1; i <= b; i++) u.push(u[u.length - 1] + vlen(vsub(p[i], p[i - 1])));
  const L = u[u.length - 1] || 1;
  return u.map((x) => x / L);
}
function generate(p: V[], a: number, b: number, u: number[], t1: V, t2: V): Bezier {
  const p0 = p[a], p3 = p[b];
  let c00 = 0, c01 = 0, c11 = 0, x0 = 0, x1 = 0;
  for (let i = 0; i < u.length; i++) {
    const t = u[i], mt = 1 - t;
    const A1 = vmul(t1, 3 * mt * mt * t), A2 = vmul(t2, 3 * mt * t * t);
    c00 += vdot(A1, A1); c01 += vdot(A1, A2); c11 += vdot(A2, A2);
    const tmp = vsub(p[a + i], vadd(vmul(p0, mt * mt * mt + 3 * mt * mt * t), vmul(p3, 3 * mt * t * t + t * t * t)));
    x0 += vdot(A1, tmp); x1 += vdot(A2, tmp);
  }
  const det = c00 * c11 - c01 * c01;
  let al = det === 0 ? 0 : (x0 * c11 - x1 * c01) / det;
  let ar = det === 0 ? 0 : (c00 * x1 - c01 * x0) / det;
  const seg = vlen(vsub(p3, p0));
  const eps = 1e-6 * seg;
  if (al < eps || ar < eps || al > seg * 2 || ar > seg * 2) al = ar = seg / 3;
  return [p0, vadd(p0, vmul(t1, al)), vadd(p3, vmul(t2, ar)), p3];
}
function maxErr(p: V[], a: number, b: number, bz: Bezier, u: number[]): [number, number] {
  let m = 0, at = Math.floor((a + b) / 2);
  for (let i = a + 1; i < b; i++) {
    const d = vlen(vsub(bez(bz, u[i - a]), p[i]));
    if (d > m) { m = d; at = i; }
  }
  return [m, at];
}
function reparam(p: V[], a: number, bz: Bezier, u: number[]): number[] {
  return u.map((t, k) => {
    const d = vsub(bez(bz, t), p[a + k]);
    const d1 = bezD1(bz, t), d2 = bezD2(bz, t);
    const num = vdot(d, d1), den = vdot(d1, d1) + vdot(d, d2);
    if (Math.abs(den) < 1e-9) return t;
    const nt = t - num / den;
    return nt < 0 ? 0 : nt > 1 ? 1 : nt;
  });
}
function tangentAt(p: V[], i: number, dir: 1 | -1, lo: number, hi: number, reach: number): V {
  // 端から reach ぶん先の点への向き（数点ぶん平均して、ギザギザに引っぱられないようにする）
  let j = i, acc = 0;
  while (j + dir >= lo && j + dir <= hi && acc < reach) { acc += vlen(vsub(p[j + dir], p[j])); j += dir; }
  return vnorm(vsub(p[j], p[i]));
}
function fitRange(p: V[], a: number, b: number, t1: V, t2: V, err: number, out: Bezier[], reach: number, depth: number) {
  if (b - a === 1) {
    const d = vlen(vsub(p[b], p[a])) / 3;
    out.push([p[a], vadd(p[a], vmul(t1, d)), vadd(p[b], vmul(t2, d)), p[b]]);
    return;
  }
  let u = chordParams(p, a, b);
  let bz = generate(p, a, b, u, t1, t2);
  let [e, split] = maxErr(p, a, b, bz, u);
  if (e < err) { out.push(bz); return; }
  if (e < err * 4) {
    for (let k = 0; k < 6; k++) {
      u = reparam(p, a, bz, u);
      bz = generate(p, a, b, u, t1, t2);
      [e, split] = maxErr(p, a, b, bz, u);
      if (e < err) { out.push(bz); return; }
    }
  }
  if (depth > 40) { out.push(bz); return; }
  // いちばんずれた点で 2 つに分ける。分け目の向きは前後の点から決める（なめらかにつながる）
  const tc = vnorm(vsub(p[Math.min(b, split + 1)], p[Math.max(a, split - 1)]));
  fitRange(p, a, split, t1, vmul(tc, -1), err, out, reach, depth + 1);
  fitRange(p, split, b, tc, t2, err, out, reach, depth + 1);
}
/** 点の列を、ずれが err 以内のベジェ曲線の列にする。corners の点では向きを折ってよい（角） */
export function fitBeziers(pts: Pt[], err: number, corners: number[], reach: number): Bezier[] {
  const p = pts.map((q) => [q[0], q[1]] as V);
  const out: Bezier[] = [];
  const cuts = [0, ...corners.filter((c) => c > 0 && c < p.length - 1), p.length - 1];
  const closed = p.length > 3 && p[0][0] === p[p.length - 1][0] && p[0][1] === p[p.length - 1][1] && corners.length === 0;
  for (let k = 0; k + 1 < cuts.length; k++) {
    const a = cuts[k], b = cuts[k + 1];
    if (b <= a) continue;
    let t1 = tangentAt(p, a, 1, a, b, reach), t2 = tangentAt(p, b, -1, a, b, reach);
    if (closed) {
      // 閉じた輪は継ぎ目もなめらかに
      const n = p.length - 1;
      const tc = vnorm(vsub(p[1], p[n - 1]));
      t1 = tc; t2 = vmul(tc, -1);
    }
    fitRange(p, a, b, t1, t2, err, out, reach, 0);
  }
  return out;
}
/** ベジェ曲線の列を、step 間隔くらいの点の列に戻す（描くため） */
export function sampleBeziers(bs: Bezier[], step: number): Pt[] {
  const out: Pt[] = [];
  for (const b of bs) {
    const L = vlen(vsub(b[1], b[0])) + vlen(vsub(b[2], b[1])) + vlen(vsub(b[3], b[2]));
    const n = Math.max(1, Math.ceil(L / step));
    for (let i = out.length ? 1 : 0; i <= n; i++) out.push(bez(b, i / n) as Pt);
  }
  return out;
}

/**
 * 線のタッチ。
 *   clean  = すっきり（今までどおり、同じ太さのなめらかな線）
 *   pen    = ペン風（線の向きで太さが変わり、端がすっと細くなる）
 *   hand   = 手書き風（少しゆらぐ線。太さもわずかに変わる）
 *   crayon = クレヨン風（手書き風のゆらぎに、ざらっとした質感）
 * どのタッチでも、線と線がつながる所（線の端）は動かさないので、塗り分けの区切りは閉じたまま。
 */
export type LineTouch = 'clean' | 'pen' | 'hand' | 'crayon';
export const LINE_TOUCHES: LineTouch[] = ['clean', 'pen', 'hand', 'crayon'];

/** 太さ付きの線（点ごとの半径） */
export interface StyledStroke {
  pts: Pt[];
  r: number[];
}

/** 決まった種から作る乱数（同じ絵なら何度描いても同じゆらぎになる） */
function rng(seed: number) {
  let s = (seed * 2654435761) >>> 0 || 1;
  return () => {
    s ^= s << 13; s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5; s >>>= 0;
    return s / 4294967296;
  };
}

/** ストロークに、タッチに合わせたゆらぎ・太さの変化をつける */
export function styleStrokes(strokes: Stroke[], radius: number, taper: number, touch: LineTouch = 'clean'): StyledStroke[] {
  const minR = Math.max(0.6, radius * TAPER_MIN);
  return strokes.map((s, idx) => {
    const pts = s.pts;
    if (pts.length === 0) return { pts: [], r: [] };
    const acc = [0];
    for (let k = 1; k < pts.length; k++) acc.push(acc[k - 1] + Math.hypot(pts[k][0] - pts[k - 1][0], pts[k][1] - pts[k - 1][1]));
    const total = acc[acc.length - 1];
    const closed = pts.length > 2 && pts[0][0] === pts[pts.length - 1][0] && pts[0][1] === pts[pts.length - 1][1];
    // 端を細くする長さ（ペン風は長め・細め）
    const penLike = touch === 'pen';
    const tpBase = penLike ? taper * 1.6 : taper;
    const tp = total < radius * 8 ? 0 : Math.min(tpBase, total * (penLike ? 0.4 : 0.3));
    const tipR = penLike ? Math.max(0.5, radius * 0.25) : minR;
    const rand = rng(idx + 1);
    // ゆらぎ: 波長の違う 2 つの波を重ねる。つながる端（free でない端）では 0 にして、線どうしのつながりを保つ
    const wobble = touch === 'hand' || touch === 'crayon';
    const amp = wobble ? Math.min(radius * 0.9, 0.9 + radius * 0.45) : 0;
    const wl1 = radius * 60 + 120, wl2 = radius * 18 + 40;
    const ph1 = rand() * Math.PI * 2, ph2 = rand() * Math.PI * 2;
    const wph = rand() * Math.PI * 2;
    const fade = Math.max(radius * 6, 8);
    const outPts: Pt[] = [];
    const outR: number[] = [];
    for (let k = 0; k < pts.length; k++) {
      const d = acc[k];
      let r = radius;
      if (tp > 0) {
        if (s.freeStart && d < tp) r = Math.min(r, tipR + (radius - tipR) * (d / tp));
        if (s.freeEnd && total - d < tp) r = Math.min(r, tipR + (radius - tipR) * ((total - d) / tp));
      }
      // 線の向き
      const a = pts[Math.max(0, k - 2)], b = pts[Math.min(pts.length - 1, k + 2)];
      let tx = b[0] - a[0], ty = b[1] - a[1];
      const tl = Math.hypot(tx, ty) || 1;
      tx /= tl; ty /= tl;
      if (penLike) {
        // 斜めに持ったペン先: 右上がりの向きは細く、左上がり（はらい）の向きは太く
        const nib = Math.abs(tx * Math.SQRT1_2 + ty * Math.SQRT1_2);
        r *= 0.55 + 0.75 * nib;
      }
      let x = pts[k][0], y = pts[k][1];
      if (wobble) {
        // 端がほかの線とつながる所では動かさない（閉じた輪は全体をゆらしてよい）
        let env = 1;
        if (!closed) {
          if (!s.freeStart) env = Math.min(env, d / fade);
          if (!s.freeEnd) env = Math.min(env, (total - d) / fade);
          env = Math.max(0, Math.min(1, env));
          env = env * env * (3 - 2 * env);
        }
        const off = amp * env * (0.75 * Math.sin((d / wl1) * Math.PI * 2 + ph1) + 0.25 * Math.sin((d / wl2) * Math.PI * 2 + ph2));
        x += -ty * off;
        y += tx * off;
        r *= 0.88 + 0.2 * (0.5 + 0.5 * Math.sin((d / (wl1 * 0.7)) * Math.PI * 2 + wph));
      }
      outPts.push([x, y]);
      outR.push(Math.max(0.5, r));
    }
    return { pts: outPts, r: outR };
  });
}

/** 太さ付きの線を描く */
export function drawStyledStrokes(coverage: Float32Array, w: number, h: number, strokes: StyledStroke[]): void {
  for (const s of strokes) {
    if (s.pts.length === 0) continue;
    if (s.pts.length === 1) { capsule(coverage, w, h, s.pts[0], s.pts[0], s.r[0], s.r[0]); continue; }
    for (let k = 1; k < s.pts.length; k++) capsule(coverage, w, h, s.pts[k - 1], s.pts[k], s.r[k - 1], s.r[k]);
  }
}

/** なめらかな値ノイズ（0〜1）。クレヨンのざらつきに使う */
function valueNoise(x: number, y: number, seed: number): number {
  const hash = (ix: number, iy: number) => {
    let n = (ix * 374761393 + iy * 668265263 + seed * 982451653) | 0;
    n = Math.imul(n ^ (n >>> 13), 1274126177);
    return ((n ^ (n >>> 16)) >>> 0) / 4294967296;
  };
  const x0 = Math.floor(x), y0 = Math.floor(y);
  const fx = x - x0, fy = y - y0;
  const sx = fx * fx * (3 - 2 * fx), sy = fy * fy * (3 - 2 * fy);
  const a = hash(x0, y0), b = hash(x0 + 1, y0), c = hash(x0, y0 + 1), d = hash(x0 + 1, y0 + 1);
  return (a + (b - a) * sx) * (1 - sy) + (c + (d - c) * sx) * sy;
}

/**
 * クレヨンのざらっとした質感。線の濃さを場所ごとに少し薄くする。
 * 線の真ん中は濃いまま残すので、線が途切れて塗り分けがつながることはない。
 */
export function applyCrayonGrain(coverage: Float32Array, w: number, h: number, radius: number): void {
  const cell = Math.max(1.2, radius * 0.45);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    const v = coverage[i];
    if (v <= 0) continue;
    const g = 0.6 * valueNoise(x / cell, y / cell, 7) + 0.4 * valueNoise(x / (cell * 3.1), y / (cell * 3.1), 13);
    // 縁（薄いところ）ほど欠けやすく、芯は 0.7 以上の濃さを保つ
    const keep = v >= 0.999 ? 0.7 + 0.3 * g : v * (0.35 + 0.65 * g);
    coverage[i] = Math.min(v, keep);
  }
}
