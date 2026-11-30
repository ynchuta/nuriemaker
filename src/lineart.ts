// 線画化の処理本体。DOM に依存しないので Web Worker とテストの両方から使える。
//
// 流れ:
//   1. 色を少しぼかしてノイズや JPEG のモヤを消す
//   2. 「線らしさ」を 2 種類の手がかりで拾う
//        - 周りより暗い細い部分（ブラックトップハット）: 描かれた線。背景が赤や黒でも、
//          「その場所の周りと比べてどれだけ暗いか」で見るので、暗い色の面そのものは線にならない
//        - 色の境目（Sobel）: 線が描かれていない色の切り替わり（髪と背景の境目など）
//   3. しきい値で白黒にする（「細かさ」）
//   4. 小さな黒い点を消す
//   5. （中心線モード・初期値）「なぞり直し」: 線を 1px の中心線にし、始点・終点・分かれ道で区切った
//      ストロークに分けて、途切れをつなぎ、なめらかにしてから同じ太さのペンで引き直す。
//      瞳のような丸い塊や、目・口などの小さな部品は元の形のまま塗り足す（src/strokes.ts）
//   6. （中心線モードでないとき）見つけた線をそのまま太らせる（「線の太さ」）

import { closeGaps, drawStrokes, dropShortGroups, extendFreeEnds, findCorners, removeStaircase, smoothKeepingCorners, traceSkeleton } from './strokes';

export interface LineArtParams {
  /** 線の太さ 1〜10 */
  thickness: number;
  /** 細かさ 1〜10（大きいほど細かい線まで残す） */
  detail: number;
  /**
   * 太い輪郭線を白抜きにせず、線の中心を取り出して「線の太さ」で描き直す（初期値 true）。
   * false のときは見つけた線をそのまま太らせる。
   */
  centerLine?: boolean;
}

/** 画像から一度だけ計算しておけば、スライダー操作のたびに使い回せる中間データ */
export interface EdgeMaps {
  width: number;
  height: number;
  /** 線らしさ（周りの明るさに比べてどれだけ暗いか、0〜255） */
  line: Float32Array;
  /** 色の境目の強さ（0〜1020 程度、境目の中心だけ） */
  colorEdge: Float32Array;
  /** 線とみなす最大の太さの半分（作業用画像の px） */
  lineRadius: number;
  /** 少しぼかした明るさ（0〜255）。境目の両側の濃淡差を調べるのに使う */
  gray?: Float32Array;
  /** 元画像 1px が作業用画像で何 px か */
  sourceScale?: number;
}

/**
 * 調べもの用: sink を入れると、途中の白黒画像（1 = 線）を工程ごとに受け取れる。アプリでは使わない。
 * binary: 白黒にした直後 / cleaned: 小さな点を消した後 / skeleton: 細線化・ヒゲ取り後 / strokes: 短いゴミを捨てた後のストローク
 */
export const debugStages: {
  sink?: (stage: string, mask: Uint8Array) => void;
  corners?: (pts: [number, number][], corners: number[]) => void;
} = {};

/** 元画像で、1 本の線とみなす太さの半分（px） */
const LINE_HALF_WIDTH_SOURCE = 4;
/** 強い線につながっていれば残す、弱い線のしきい値の割合 */
const WEAK_RATIO = 0.45;
/**
 * 境目の追跡: 見つけた線から、色の境目をたどって伸ばすときの弱いしきい値（色の境目のしきい値に対する割合）。
 * 黒い前髪と肌の境目のように、両側の明るさがはっきり違う境目だけをたどる（下の TRACK_CONTRAST）
 */
const TRACK_RATIO = 0.25;
/** 境目の追跡: 境目の両側の明るさの差がこれ以上あるときだけたどる（0〜255） */
const TRACK_CONTRAST = 45;
/** 境目の追跡: 暗い側がこれより暗い「暗い面」（黒い髪・黒い服など）の境目だけをたどる（0〜255） */
const TRACK_DARK = 70;
/** うすい線の拾い直し: 弱い線とみなす強さ（暗い線のしきい値に対する割合） */
const FAINT_RATIO = 0.45;
/** うすい線の拾い直し: かたまりのいちばん強いところが、暗い線のしきい値のこの割合以上 */
const FAINT_PEAK = 0.7;
/** うすい線の拾い直し: 長さの範囲（長辺 1600px 換算の px）。小さな口・鼻くらいの長さ */
const FAINT_MIN_LEN = 8;
const FAINT_MAX_LEN = 80;
/** うすい線の拾い直し: 長さが太さの何倍以上なら「線の形」とみなすか */
const FAINT_ASPECT = 3;

/** なぞり直し: これより短い線のまとまりは捨てる（長辺 1600px 換算、細かさ 1 → 10） */
const STROKE_MIN_LEN = [16, 6];
/** なぞり直し: 途切れた線の端をこの距離（長辺 1600px 換算）まで先の線につなぐ */
const GAP_CLOSE = 14;
/** なぞり直し: 線の半径に足す分（長辺 1600px 換算） */
const STROKE_EXTRA_RADIUS = 1.8;
/** なぞり直し: 「塗り」にする塊の太さ（線とみなす太さの何倍より太いか） */
const FILL_CORE_RATIO = 1.4;
/** なぞり直し: 縦横ともこれより小さい塊（長辺 1600px 換算）は元の形のまま塗る */
const SMALL_PART = 40;
/** なぞり直し: どこでも埋める、ごく小さなすき間の面積（長辺 1600px 換算） */
const TINY_HOLE_AREA = 20;
/** なぞり直し: これ以上向きが変わる点は「角」として丸めない（度） */
const CORNER_DEG = 30;

const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);

/** 分離型ガウスぼかし（端は端の値で延長） */
export function gaussianBlur(src: Float32Array, w: number, h: number, sigma: number): Float32Array {
  if (sigma <= 0) return src.slice();
  const r = Math.max(1, Math.ceil(sigma * 3));
  const kernel = new Float32Array(r * 2 + 1);
  let sum = 0;
  for (let i = -r; i <= r; i++) {
    const v = Math.exp(-(i * i) / (2 * sigma * sigma));
    kernel[i + r] = v;
    sum += v;
  }
  for (let i = 0; i < kernel.length; i++) kernel[i] /= sum;

  const tmp = new Float32Array(w * h);
  const out = new Float32Array(w * h);
  // 横方向
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      let acc = 0;
      for (let k = -r; k <= r; k++) {
        const xx = clamp(x + k, 0, w - 1);
        acc += src[row + xx] * kernel[k + r];
      }
      tmp[row + x] = acc;
    }
  }
  // 縦方向
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let acc = 0;
      for (let k = -r; k <= r; k++) {
        const yy = clamp(y + k, 0, h - 1);
        acc += tmp[yy * w + x] * kernel[k + r];
      }
      out[y * w + x] = acc;
    }
  }
  return out;
}

/**
 * 2 値画像に対する近似ユークリッド距離変換（チャンファー 3-4）。
 * 各画素から「target === 1 の画素」までの距離（px 単位）を返す。
 */
export function distanceTransform(target: Uint8Array, w: number, h: number): Float32Array {
  const INF = 1e9;
  const d = new Float32Array(w * h);
  for (let i = 0; i < d.length; i++) d[i] = target[i] ? 0 : INF;
  const a = 1;
  const b = Math.SQRT2;
  // 前方走査
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      let v = d[i];
      if (v === 0) continue;
      if (x > 0) v = Math.min(v, d[i - 1] + a);
      if (y > 0) {
        v = Math.min(v, d[i - w] + a);
        if (x > 0) v = Math.min(v, d[i - w - 1] + b);
        if (x < w - 1) v = Math.min(v, d[i - w + 1] + b);
      }
      d[i] = v;
    }
  }
  // 後方走査
  for (let y = h - 1; y >= 0; y--) {
    for (let x = w - 1; x >= 0; x--) {
      const i = y * w + x;
      let v = d[i];
      if (v === 0) continue;
      if (x < w - 1) v = Math.min(v, d[i + 1] + a);
      if (y < h - 1) {
        v = Math.min(v, d[i + w] + a);
        if (x < w - 1) v = Math.min(v, d[i + w + 1] + b);
        if (x > 0) v = Math.min(v, d[i + w - 1] + b);
      }
      d[i] = v;
    }
  }
  return d;
}

/** 8 近傍でつながった黒画素のかたまりのうち、面積が minArea 未満のものを消す */
export function removeSmallComponents(mask: Uint8Array, w: number, h: number, minArea: number): void {
  if (minArea <= 1) return;
  const visited = new Uint8Array(w * h);
  const stack = new Int32Array(w * h);
  const members = new Int32Array(w * h);
  for (let start = 0; start < mask.length; start++) {
    if (!mask[start] || visited[start]) continue;
    let sp = 0;
    let count = 0;
    stack[sp++] = start;
    visited[start] = 1;
    while (sp > 0) {
      const i = stack[--sp];
      members[count++] = i;
      const x = i % w;
      const y = (i - x) / w;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx;
          if (xx < 0 || xx >= w) continue;
          const j = yy * w + xx;
          if (mask[j] && !visited[j]) {
            visited[j] = 1;
            stack[sp++] = j;
          }
        }
      }
    }
    if (count < minArea) {
      for (let k = 0; k < count; k++) mask[members[k]] = 0;
    }
  }
}

/** 1 次元の最大値／最小値フィルタ（van Herk / Gil-Werman 法、半径 r） */
function minMax1D(src: Float32Array, dst: Float32Array, len: number, offset: number, stride: number, r: number, isMax: boolean) {
  const k = 2 * r + 1;
  const n = len + 2 * r;
  const ext = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const j = Math.min(len - 1, Math.max(0, i - r));
    ext[i] = src[offset + j * stride];
  }
  const g = new Float32Array(n);
  const hbuf = new Float32Array(n);
  const pick = isMax ? Math.max : Math.min;
  for (let i = 0; i < n; i++) g[i] = i % k === 0 ? ext[i] : pick(g[i - 1], ext[i]);
  for (let i = n - 1; i >= 0; i--) hbuf[i] = i % k === k - 1 || i === n - 1 ? ext[i] : pick(hbuf[i + 1], ext[i]);
  for (let x = 0; x < len; x++) {
    // 窓 [x, x + 2r]（ext 上）
    dst[offset + x * stride] = pick(hbuf[x], g[x + 2 * r]);
  }
}

/** 正方形の窓での最大値／最小値フィルタ */
export function rankFilter(src: Float32Array, w: number, h: number, r: number, isMax: boolean): Float32Array {
  const tmp = new Float32Array(w * h);
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) minMax1D(src, tmp, w, y * w, 1, r, isMax);
  for (let x = 0; x < w; x++) minMax1D(tmp, out, h, x, w, r, isMax);
  return out;
}

/**
 * RGBA 画像から中間データを作る。重い処理はここに集めてあり、画像ごとに 1 回だけ呼ぶ。
 * 透明な部分は白として扱う。sourceScale は元画像 1px が作業用画像で何 px になったか。
 */
export function computeEdgeMaps(rgba: Uint8ClampedArray, w: number, h: number, sourceScale = 1): EdgeMaps {
  const n = w * h;
  const r = new Float32Array(n);
  const g = new Float32Array(n);
  const b = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const alpha = rgba[i * 4 + 3] / 255;
    r[i] = rgba[i * 4] * alpha + 255 * (1 - alpha);
    g[i] = rgba[i * 4 + 1] * alpha + 255 * (1 - alpha);
    b[i] = rgba[i * 4 + 2] * alpha + 255 * (1 - alpha);
  }

  // 1. ごく弱くぼかす
  const blurSigma = clamp(0.5 * sourceScale, 0.7, 1.6);
  const rb = gaussianBlur(r, w, h, blurSigma);
  const gb = gaussianBlur(g, w, h, blurSigma);
  const bb = gaussianBlur(b, w, h, blurSigma);
  const gray = new Float32Array(n);
  for (let i = 0; i < n; i++) gray[i] = 0.299 * rb[i] + 0.587 * gb[i] + 0.114 * bb[i];

  // 2a. ブラックトップハット: 「線の太さより広い範囲での明るさ（クロージング）」と自分の差。
  //     線より広い暗い面（黒髪・赤い背景など）は差が 0 になるので線にならない。
  //     暗い背景の上の線も拾えるよう、周りの明るさで割って比率にする。
  const lineRadius = Math.round(clamp(LINE_HALF_WIDTH_SOURCE * sourceScale, 3, 16));
  const closed = rankFilter(rankFilter(gray, w, h, lineRadius, true), w, h, lineRadius, false);
  const line = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const c = closed[i];
    line[i] = Math.max(0, ((c - gray[i]) / Math.max(c, 110)) * 255);
  }

  // 2b. 色の境目: 「色み」だけの Sobel。明るさで割った色み（色相と鮮やかさ）を使うので、
  //     同じ色の影やハイライト（明るさだけが変わる境目）は線にならず、違う色どうしの境目だけが残る
  const ca = new Float32Array(n);
  const cb = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const inten = Math.max((rb[i] + gb[i] + bb[i]) / 3, 60);
    ca[i] = ((rb[i] - gb[i]) / inten) * 128;
    cb[i] = ((rb[i] + gb[i] - 2 * bb[i]) / (2 * inten)) * 128;
  }
  //     明るさの差も、黒髪と明るい背景のようなはっきりした差だけ拾えるよう重みを下げて加える
  const lum = new Float32Array(n);
  for (let i = 0; i < n; i++) lum[i] = gray[i] * 0.7;
  const colorEdge = new Float32Array(n);
  const chans = [ca, cb, lum];
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      let best = 0;
      for (const c of chans) {
        const gx =
          c[i - w + 1] + 2 * c[i + 1] + c[i + w + 1] - c[i - w - 1] - 2 * c[i - 1] - c[i + w - 1];
        const gy =
          c[i + w - 1] + 2 * c[i + w] + c[i + w + 1] - c[i - w - 1] - 2 * c[i - w] - c[i - w + 1];
        const m = Math.sqrt(gx * gx + gy * gy);
        if (m > best) best = m;
      }
      colorEdge[i] = best;
    }
  }
  // Sobel は境目の両側で反応して線が 2 本になりやすいので、勾配方向の極大だけ残す（簡易版）
  const thinEdge = new Float32Array(n);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const v = colorEdge[i];
      if (v === 0) continue;
      const horizMax = v >= colorEdge[i - 1] && v >= colorEdge[i + 1];
      const vertMax = v >= colorEdge[i - w] && v >= colorEdge[i + w];
      if (horizMax || vertMax) thinEdge[i] = v;
    }
  }

  return { width: w, height: h, line, colorEdge: thinEdge, lineRadius, gray, sourceScale };
}

/** 細かさ 1〜10 からしきい値類を決める */
export function thresholdsFor(detail: number) {
  const t = clamp((detail - 1) / 9, 0, 1);
  return {
    lineThreshold: lerp(110, 35, t),
    colorThreshold: lerp(620, 220, t),
    minArea: Math.round(lerp(160, 30, t)),
  };
}

/** 線の太さ 1〜10 から、線を太らせる半径（px）を決める */
export function radiusFor(thickness: number, width: number, height: number): number {
  // 長辺 1600px を基準にし、画像が小さいときは比例して細くする
  const scale = Math.max(width, height) / 1600;
  return (clamp(thickness, 1, 10) - 1) * 0.75 * scale;
}

/** 中心線モードの線の半径（px）。中心線は 1px なので、太さ 1 でも見える太さから始める */
export function centerRadiusFor(thickness: number, width: number, height: number): number {
  const scale = Math.max(width, height) / 1600;
  return (0.8 + (clamp(thickness, 1, 10) - 1) * 0.5) * scale;
}

/**
 * Zhang-Suen 法による細線化。黒画素（1）の線を、つながりを保ったまま幅 1px の中心線にする（mask を直接書き換える）。
 */
export function thin(mask: Uint8Array, w: number, h: number): void {
  // 端の 1px は扱いを簡単にするため白にする
  for (let x = 0; x < w; x++) {
    mask[x] = 0;
    mask[(h - 1) * w + x] = 0;
  }
  for (let y = 0; y < h; y++) {
    mask[y * w] = 0;
    mask[y * w + w - 1] = 0;
  }
  // 調べる候補（黒画素）の一覧。消えた画素は次の回から外す
  let candidates: number[] = [];
  for (let i = 0; i < mask.length; i++) if (mask[i]) candidates.push(i);
  const toDelete: number[] = [];
  let changed = true;
  while (changed) {
    changed = false;
    for (let step = 0; step < 2; step++) {
      toDelete.length = 0;
      for (const i of candidates) {
        if (!mask[i]) continue;
        // 近傍 P2..P9（上から時計回り）
        const p2 = mask[i - w], p3 = mask[i - w + 1], p4 = mask[i + 1], p5 = mask[i + w + 1];
        const p6 = mask[i + w], p7 = mask[i + w - 1], p8 = mask[i - 1], p9 = mask[i - w - 1];
        const b = p2 + p3 + p4 + p5 + p6 + p7 + p8 + p9;
        if (b < 2 || b > 6) continue;
        const a =
          (!p2 && p3 ? 1 : 0) + (!p3 && p4 ? 1 : 0) + (!p4 && p5 ? 1 : 0) + (!p5 && p6 ? 1 : 0) +
          (!p6 && p7 ? 1 : 0) + (!p7 && p8 ? 1 : 0) + (!p8 && p9 ? 1 : 0) + (!p9 && p2 ? 1 : 0);
        if (a !== 1) continue;
        if (step === 0) {
          if (p2 && p4 && p6) continue;
          if (p4 && p6 && p8) continue;
        } else {
          if (p2 && p4 && p8) continue;
          if (p2 && p6 && p8) continue;
        }
        toDelete.push(i);
      }
      if (toDelete.length) {
        changed = true;
        for (const i of toDelete) mask[i] = 0;
      }
    }
    if (changed) candidates = candidates.filter((i) => mask[i] === 1);
  }
}

/** 8 近傍の塊のうち、縦か横の広がりが minExtent px 未満のものを消す */
export function keepElongatedComponents(mask: Uint8Array, w: number, h: number, minExtent: number): void {
  const visited = new Uint8Array(w * h);
  const stack: number[] = [];
  const members: number[] = [];
  for (let start = 0; start < mask.length; start++) {
    if (!mask[start] || visited[start]) continue;
    stack.length = 0;
    members.length = 0;
    stack.push(start);
    visited[start] = 1;
    let x0 = w, x1 = 0, y0 = h, y1 = 0;
    while (stack.length) {
      const i = stack.pop()!;
      members.push(i);
      const x = i % w;
      const y = (i - x) / w;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx;
          if (xx < 0 || xx >= w) continue;
          const j = yy * w + xx;
          if (mask[j] && !visited[j]) {
            visited[j] = 1;
            stack.push(j);
          }
        }
      }
    }
    if (Math.max(x1 - x0, y1 - y0) < minExtent) for (const i of members) mask[i] = 0;
  }
}

/** 2 値画像をぼかしてからしきい値をかけ直し、縁のギザギザをならす */
export function smoothMask(mask: Uint8Array, w: number, h: number, sigma: number): void {
  const f = new Float32Array(mask.length);
  for (let i = 0; i < mask.length; i++) f[i] = mask[i];
  const b = gaussianBlur(f, w, h, sigma);
  // 細い線が消えないよう、元の黒画素は残す
  for (let i = 0; i < mask.length; i++) mask[i] = mask[i] || b[i] > 0.5 ? 1 : 0;
}

/**
 * 1px の中心線から、分かれ道から伸びた maxLen px 未満の短い枝を取り除く（mask を直接書き換える）。
 * limitAt を渡すと、たどり着いた分かれ道ごとに上限を変えられる（maxLen より短くするだけ）。
 * 分かれ道につながっていない線（1 本だけの線）は残す。
 */
export function pruneSpurs(
  mask: Uint8Array,
  w: number,
  h: number,
  maxLen: number,
  limitAt?: (junction: number) => number,
): void {
  const offsets = [-w - 1, -w, -w + 1, -1, 1, w - 1, w, w + 1];
  const neighbors = (i: number, out: number[]) => {
    out.length = 0;
    const x = i % w;
    for (const o of offsets) {
      const j = i + o;
      if (j < 0 || j >= w * h) continue;
      const xx = j % w;
      if (Math.abs(xx - x) > 1) continue;
      if (mask[j]) out.push(j);
    }
    return out;
  };
  const nb: number[] = [];
  const endpoints: number[] = [];
  for (let i = 0; i < mask.length; i++) if (mask[i] && neighbors(i, nb).length === 1) endpoints.push(i);
  const onPath = new Uint8Array(mask.length);
  for (const start of endpoints) {
    if (!mask[start]) continue;
    const path = [start];
    onPath[start] = 1;
    let cur = start;
    let reachedJunction = false;
    while (path.length < maxLen) {
      const next = neighbors(cur, nb).filter((j) => !onPath[j]);
      if (next.length === 0) break; // 線の反対の端まで来た
      // 今いる画素以外に 2 方向以上へ分かれていたら分かれ道
      if (next.length >= 2 && path.length > 1) {
        reachedJunction = true;
        break;
      }
      if (next.length >= 2) break;
      cur = next[0];
      if (neighbors(cur, nb).length >= 3) {
        reachedJunction = true;
        break;
      }
      path.push(cur);
      onPath[cur] = 1;
    }
    for (const i of path) onPath[i] = 0;
    const limit = limitAt ? Math.min(maxLen, limitAt(cur)) : maxLen;
    if (reachedJunction && path.length < limit) for (const i of path) mask[i] = 0;
  }
}

/**
 * 中間データとパラメータから線画を作る。戻り値は RGBA（白地に黒線、縁は少しなめらか）。
 */
export function renderLineArt(maps: EdgeMaps, params: LineArtParams): Uint8ClampedArray {
  const { width: w, height: h, lineRadius } = maps;
  const n = w * h;
  const centerLine = params.centerLine ?? true;
  const mask = detectLineMask(maps, params.detail);

  // 5. 中心線モード: 見つけた線を 1 本 1 本のストロークとしてなぞり直す（ペンで描き直す）
  if (centerLine) return strokeRender(mask, w, h, lineRadius, params);

  // 6. 線を太らせる。距離変換を使うと丸いペンでなぞったような太り方になる
  const radius = radiusFor(params.thickness, w, h);
  const dist = distanceTransform(mask, w, h);
  const out = new Uint8ClampedArray(n * 4);
  for (let i = 0; i < n; i++) {
    // 縁を 1px ぶんなめらかにする
    const ink = clamp(radius + 1 - dist[i], 0, 1);
    writeGray(out, i, ink);
  }
  return out;
}

/**
 * 拡大画面の「線をふやす」筆で重ねる線。
 * なぞり直し（細線化）をする前の、元の絵で見つかった線の形そのもの（細かさ最大で検出）。
 * 自動の線画では消えたり形が崩れたりする目・口・小さな線も、元の絵のとおりに出る。
 */
export function renderRestoreLayer(maps: EdgeMaps): Uint8ClampedArray {
  const { width: w, height: h } = maps;
  const n = w * h;
  const mask = detectLineMask(maps, 10);
  // 縁を少しなめらかにする（線の内側からの距離で濃さを決める）
  const white = new Uint8Array(n);
  for (let i = 0; i < n; i++) white[i] = mask[i] ? 0 : 1;
  const inside = distanceTransform(white, w, h);
  const out = new Uint8ClampedArray(n * 4);
  for (let i = 0; i < n; i++) writeGray(out, i, mask[i] ? clamp(inside[i] + 0.5, 0, 1) : 0);
  return out;
}

/** 元の絵から線のある所を見つけて、白黒の mask（1 = 線）にする（なぞり直し前） */
function detectLineMask(maps: EdgeMaps, detail: number): Uint8Array {
  const { width: w, height: h, line, colorEdge } = maps;
  const n = w * h;
  const th = thresholdsFor(detail);

  // 3. 白黒にする。はっきりした線（強）から、つながっている薄めの線（弱）までたどって残す
  //    （ヒステリシスしきい値。線が途切れ途切れになるのを防ぐ）
  const mask = new Uint8Array(n);
  const weak = new Uint8Array(n);
  const stack: number[] = [];
  for (let i = 0; i < n; i++) {
    const l = line[i];
    const c = colorEdge[i];
    if (l > th.lineThreshold || c > th.colorThreshold) {
      mask[i] = 1;
      stack.push(i);
    } else if (l > th.lineThreshold * WEAK_RATIO || c > th.colorThreshold * WEAK_RATIO) {
      weak[i] = 1;
    }
  }
  while (stack.length) {
    const i = stack.pop()!;
    const x = i % w;
    const y = (i - x) / w;
    for (let dy = -1; dy <= 1; dy++) {
      const yy = y + dy;
      if (yy < 0 || yy >= h) continue;
      for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx;
        if (xx < 0 || xx >= w) continue;
        const j = yy * w + xx;
        if (weak[j] && !mask[j]) {
          mask[j] = 1;
          stack.push(j);
        }
      }
    }
  }
  // 3b. 境目の追跡。黒い髪と肌のように「暗い面と明るい面の境目」は、暗い線（面が広いので反応しない）でも
  //     色の境目（黒には色みがないので弱い）でもしきい値に届かず、前髪の線が消えてしまう。
  //     そこで、すでに見つかった線から、境目の向きに沿って「黒っぽい面と、それよりはっきり明るい面の境目」だけを
  //     弱いしきい値でたどる。背景のもようや体の影のような、両側の明るさが近い境目・暗い面でない境目はたどらない
  if (maps.gray) trackBoundaries(mask, maps, th.colorThreshold * TRACK_RATIO);

  // 画像の外周 2px は誤検出が多いので消す
  for (let x = 0; x < w; x++) {
    for (const y of [0, 1, h - 2, h - 1]) if (y >= 0 && y < h) mask[y * w + x] = 0;
  }
  for (let y = 0; y < h; y++) {
    for (const x of [0, 1, w - 2, w - 1]) if (x >= 0 && x < w) mask[y * w + x] = 0;
  }

  // 4. 小さな点を消す（画像サイズに合わせて面積を調整）
  const sizeScale = Math.max(w, h) / 1600;
  debugStages.sink?.('binary', mask.slice());
  removeSmallComponents(mask, w, h, Math.max(2, Math.round(th.minArea * sizeScale ** 2)));
  // 3c. うすい短い線（小さく描かれた口・鼻など）を拾い直す。どの強い線にもつながっていない弱い線は
  //     ふつう捨てるが、「細長い線の形」をしていて、まわりより十分暗いものは残す
  rescueFaintStrokes(mask, maps, th.lineThreshold);
  debugStages.sink?.('cleaned', mask.slice());
  return mask;
}

/**
 * 見つかった線（mask）から、色の境目（colorEdge）の尾根をたどって線を伸ばす（mask を直接書き換える）。
 * たどる先は (1) 境目の強さが minEdge を超え、(2) 境目と直角の向きに見て、片側が少し離れたところまで
 * TRACK_DARK より暗く（暗い面）、反対側がそれより TRACK_CONTRAST 以上明るく、
 * (3) 今いる点から見て境目の向き（勾配と直角）に近い方向にある画素だけ。
 */
export function trackBoundaries(mask: Uint8Array, maps: EdgeMaps, minEdge: number): void {
  const { width: w, height: h, colorEdge } = maps;
  const gray = maps.gray!;
  const reach = 2;
  const contrastOk = new Int8Array(w * h); // 0 = 未計算, 1 = たどれる, -1 = たどれない
  const gradAt = (i: number): [number, number] => {
    const gx = gray[i - w + 1] + 2 * gray[i + 1] + gray[i + w + 1] - gray[i - w - 1] - 2 * gray[i - 1] - gray[i + w - 1];
    const gy = gray[i + w - 1] + 2 * gray[i + w] + gray[i + w + 1] - gray[i - w - 1] - 2 * gray[i - w] - gray[i - w + 1];
    return [gx, gy];
  };
  const sample = (x: number, y: number) => gray[clamp(Math.round(y), 0, h - 1) * w + clamp(Math.round(x), 0, w - 1)];
  const ok = (i: number) => {
    if (contrastOk[i]) return contrastOk[i] > 0;
    let res = false;
    const x = i % w;
    const y = (i - x) / w;
    if (colorEdge[i] > minEdge && x > 0 && y > 0 && x < w - 1 && y < h - 1) {
      const [gx, gy] = gradAt(i);
      const gl = Math.hypot(gx, gy);
      if (gl > 0) {
        // 勾配は明るい側を向く。暗い側は「線」ではなく「暗い面」（黒い髪など）であること、
        // つまり少し離れたところまでずっと暗いことを確かめる（体の影や、輪郭線のすぐ横の境目はたどらない）
        const nx = gx / gl, ny = gy / gl;
        let darkMax = 0, brightMin = 255;
        // 一番遠い点は「線とみなす太さ」より外にとる（太い黒い輪郭線の外側の縁を、暗い面の縁と見まちがえない）
        for (const d of [reach + 1, (reach + 1) * 2, (reach + 1) * 3, maps.lineRadius * 2.5]) {
          darkMax = Math.max(darkMax, sample(x - nx * d, y - ny * d));
          brightMin = Math.min(brightMin, sample(x + nx * d, y + ny * d));
        }
        res = darkMax <= TRACK_DARK && brightMin - darkMax >= TRACK_CONTRAST;
      }
    }
    contrastOk[i] = res ? 1 : -1;
    return res;
  };
  const stack: number[] = [];
  for (let i = 0; i < mask.length; i++) if (mask[i]) stack.push(i);
  while (stack.length) {
    const i = stack.pop()!;
    const x = i % w;
    const y = (i - x) / w;
    for (let dy = -reach; dy <= reach; dy++) {
      const yy = y + dy;
      if (yy < 1 || yy >= h - 1) continue;
      for (let dx = -reach; dx <= reach; dx++) {
        const xx = x + dx;
        if (xx < 1 || xx >= w - 1 || (dx === 0 && dy === 0)) continue;
        const j = yy * w + xx;
        if (mask[j] || !ok(j)) continue;
        // 境目に沿った向きか（勾配の向きと直角に近い）
        const [gx, gy] = gradAt(j);
        const gl = Math.hypot(gx, gy);
        const sl = Math.hypot(dx, dy);
        if (gl > 0 && Math.abs((dx * gx + dy * gy) / (gl * sl)) > 0.6) continue;
        mask[j] = 1;
        stack.push(j);
      }
    }
  }
}

/**
 * どの線ともつながっていない、うすい線のかたまりのうち「細長い線の形」のものを mask に足す（mask を直接書き換える）。
 *   - 暗い線の強さが lineThreshold × FAINT_RATIO を超える画素のかたまりで、まだ線になっていないもの
 *   - 長さ（いちばん長い向きの広がり）が FAINT_MIN_LEN 以上、FAINT_MAX_LEN 以下（長辺 1600px 換算）
 *   - 太さ（面積 ÷ 長さ）が線らしく細く、長さが太さの FAINT_ASPECT 倍以上
 *   - かたまりの中でいちばん強いところが lineThreshold × FAINT_PEAK 以上（ノイズのような、全体にうすいものは捨てる）
 */
export function rescueFaintStrokes(mask: Uint8Array, maps: EdgeMaps, lineThreshold: number): void {
  const { width: w, height: h, line } = maps;
  const n = w * h;
  const sizeScale = Math.max(w, h) / 1600;
  const src = maps.sourceScale ?? 1;
  const lo = lineThreshold * FAINT_RATIO;
  const cand = new Uint8Array(n);
  for (let i = 0; i < n; i++) if (!mask[i] && line[i] > lo) cand[i] = 1;
  // 強い線のすぐそばのものは、つながりそこねた線の一部なので対象外（それは境目の追跡などの担当）
  const nearMask = distanceTransform(mask, w, h);
  const visited = new Uint8Array(n);
  const stack: number[] = [];
  const members: number[] = [];
  const maxWidth = Math.max(2.5, 1.6 * src);
  for (let start = 0; start < n; start++) {
    if (!cand[start] || visited[start]) continue;
    stack.length = 0;
    members.length = 0;
    stack.push(start);
    visited[start] = 1;
    let peak = 0, sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0, touches = false;
    while (stack.length) {
      const i = stack.pop()!;
      members.push(i);
      const x = i % w, y = (i - x) / w;
      sx += x; sy += y; sxx += x * x; syy += y * y; sxy += x * y;
      if (line[i] > peak) peak = line[i];
      if (nearMask[i] <= 2) touches = true;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx;
          if (xx < 0 || xx >= w) continue;
          const j = yy * w + xx;
          if (cand[j] && !visited[j]) { visited[j] = 1; stack.push(j); }
        }
      }
    }
    if (touches || peak < lineThreshold * FAINT_PEAK) continue;
    // 形: 主軸方向の広がりから長さを、面積 ÷ 長さから太さを見積もる
    const a = members.length;
    const mx = sx / a, my = sy / a;
    const cxx = sxx / a - mx * mx, cyy = syy / a - my * my, cxy = sxy / a - mx * my;
    const tr = cxx + cyy;
    const l1 = tr / 2 + Math.sqrt(Math.max(0, (tr * tr) / 4 - (cxx * cyy - cxy * cxy)));
    const length = Math.sqrt(12 * l1); // 一様な線分なら長さ² / 12 が分散
    const width = a / Math.max(1, length);
    if (length < FAINT_MIN_LEN * sizeScale || length > FAINT_MAX_LEN * sizeScale) continue;
    if (width > maxWidth || length < width * FAINT_ASPECT) continue;
    for (const i of members) mask[i] = 1;
  }
}

function anyBase(m: Uint8Array): boolean {
  for (let i = 0; i < m.length; i++) if (m[i]) return true;
  return false;
}

function writeGray(out: Uint8ClampedArray, i: number, ink: number) {
  const v = Math.round(255 * (1 - ink));
  out[i * 4] = v;
  out[i * 4 + 1] = v;
  out[i * 4 + 2] = v;
  out[i * 4 + 3] = 255;
}

/**
 * 「なぞり直し」方式。
 *   a. 瞳のような丸い黒い塊は「塗り」として取り出す（線にすると輪っかになってしまうため）
 *   b. 線の中心線を取り出し、始点・終点・分かれ道で区切ったストロークに分ける
 *   c. 短いゴミを捨て、途切れた端を近くの線につなぐ
 *   d. なめらかにして、同じ太さの丸ペンで引き直す（つながっていない端は少し細く）
 */
function strokeRender(mask: Uint8Array, w: number, h: number, lineRadius: number, params: LineArtParams): Uint8ClampedArray {
  const n = w * h;
  const sizeScale = Math.max(w, h) / 1600;
  const t = clamp((params.detail - 1) / 9, 0, 1);
  // 中心線を引き直すので、元の線の太さぶん（約 1.8px）を足して今までと同じくらいの見た目の太さにする
  const radius = centerRadiusFor(params.thickness, w, h) + STROKE_EXTRA_RADIUS * sizeScale;
  const halfWidth = Math.max(4, lineRadius * 0.4 + 1, radius + 1);

  // a. 塗り: 太さが halfWidth を超える芯のうち、丸っこいもの
  const white = new Uint8Array(n);
  for (let i = 0; i < n; i++) white[i] = mask[i] ? 0 : 1;
  const inside = distanceTransform(white, w, h);
  // 細長いかどうかは「線とみなす太さ」で切った芯で判断し、塗りにするのはそのうち特に太いところだけ
  const base = new Uint8Array(n);
  for (let i = 0; i < n; i++) if (inside[i] > halfWidth) base[i] = 1;
  const elongated = base.slice();
  keepElongatedComponents(elongated, w, h, halfWidth * 6);
  const fillT = halfWidth * FILL_CORE_RATIO;
  const core = new Uint8Array(n);
  for (let i = 0; i < n; i++) if (base[i] && !elongated[i] && inside[i] > fillT) core[i] = 1;
  const fill = new Float32Array(n);
  let anyFill = false;
  for (let i = 0; i < n; i++) if (core[i]) { anyFill = true; break; }
  // 小さな部品（目・眉・口など、ほかの線から離れた小さな塊）は、なぞらずに元の形のまま「塗り足す」。
  // 細線化すると形が崩れたり、短すぎて消えたりするため
  const big = mask.slice();
  keepElongatedComponents(big, w, h, SMALL_PART * sizeScale);
  for (let i = 0; i < n; i++) if (mask[i] && !big[i]) { core[i] = 1; anyFill = true; }
  if (anyFill) {
    // 芯を元の太さまで戻す（芯は縁から fillT 以上内側なので、その分広げる）
    const distToCore = distanceTransform(core, w, h);
    const reach = fillT + 1.5;
    // （core が空のときは距離がとても大きくなるので、塗りは増えない）
    for (let i = 0; i < n; i++) if (mask[i] && distToCore[i] <= reach) fill[i] = 1;
    const soft = gaussianBlur(fill, w, h, Math.max(0.8, radius * 0.4));
    for (let i = 0; i < n; i++) fill[i] = clamp((soft[i] - 0.5) * 2.5 + 0.5, 0, 1);
  }

  // b. 中心線。太い線のまわりだけ、すき間を埋めて縁をならしてから細くする（小さな輪っかやヒゲを防ぐ）。
  //    細い線（口・まつ毛など）のまわりでこれをすると、近くの線どうしがくっついて 1 本にまとめられ、
  //    線が消えてしまうので、細い線は元の形のまま細くする
  const skel = mask.slice();
  // ごく小さなすき間（JPEG のノイズでできた穴など）はどこでも埋める
  {
    const holes = new Uint8Array(n);
    for (let i = 0; i < n; i++) holes[i] = skel[i] ? 0 : 1;
    const before = holes.slice();
    removeSmallComponents(holes, w, h, Math.round(TINY_HOLE_AREA * sizeScale * sizeScale));
    for (let i = 0; i < n; i++) if (before[i] && !holes[i]) skel[i] = 1;
  }
  if (anyBase(elongated)) {
    const tidy = skel.slice();
    const holes = new Uint8Array(n);
    for (let i = 0; i < n; i++) holes[i] = tidy[i] ? 0 : 1;
    const before = holes.slice();
    removeSmallComponents(holes, w, h, Math.round(Math.max(20, (lineRadius * 1.2) ** 2)));
    for (let i = 0; i < n; i++) if (before[i] && !holes[i]) tidy[i] = 1;
    smoothMask(tidy, w, h, Math.max(1, lineRadius * 0.3));
    const distToThick = distanceTransform(elongated, w, h);
    const near = halfWidth * 2 + 1.5;
    for (let i = 0; i < n; i++) if (distToThick[i] <= near) skel[i] = tidy[i];
  }
  // 線の太さの半分（ヒゲの長さの目安）
  const skelWhite = new Uint8Array(n);
  for (let i = 0; i < n; i++) skelWhite[i] = skel[i] ? 0 : 1;
  const halfAt = distanceTransform(skelWhite, w, h);
  const srcMask = skel.slice();
  thin(skel, w, h);
  // 細線化でできるヒゲ（分かれ道から出る短い枝）を消す。ヒゲの長さは線の太さくらいなので、
  // 分かれ道での線の太さに合わせて長さの上限を決める（細い線の短い枝＝口の端やまつ毛は残す）
  const spurCap = Math.round(clamp(lineRadius * 3, 8, 45));
  const lim = (j: number) => halfAt[j] * 2 + 3;
  pruneSpurs(skel, w, h, spurCap, lim);
  pruneSpurs(skel, w, h, spurCap, lim);
  removeStaircase(skel, w, h);
  debugStages.sink?.('skeleton', skel.slice());
  let strokes = traceSkeleton(skel, w, h);
  // 細線化で短くなった線の端を、元の線の長さまで戻す
  extendFreeEnds(strokes, srcMask, w, h, Math.ceil(halfWidth * 2));

  // c. 短いゴミを捨て、途切れをつなぐ
  strokes = dropShortGroups(strokes, lerp(STROKE_MIN_LEN[0], STROKE_MIN_LEN[1], t) * sizeScale);
  if (debugStages.sink) {
    const m = new Uint8Array(n);
    for (const st of strokes) for (const [x, y] of st.pts) m[Math.round(y) * w + Math.round(x)] = 1;
    debugStages.sink('strokes', m);
  }
  strokes = closeGaps(strokes, w, h, (GAP_CLOSE * sizeScale) + radius);

  // d. なめらかにして引き直す
  const smoothR = Math.max(1, Math.round(2 * Math.sqrt(sizeScale) + radius * 0.3));
  // 角（前髪の先など）は固定して、角と角の間だけをなめらかにする。角かどうかは、線の太さくらいの長さで向きの変わり方を見る
  //（RDP 法で点を減らしてから曲線でつなぐ方式も試したが、円い輪郭が角ばり、正解の線からのずれも増えたので使わない）
  const cornerArm = Math.max(6, radius * 2, 8 * sizeScale);
  strokes = strokes.map((s) => {
    const corners = findCorners(s.pts, CORNER_DEG, cornerArm);
    debugStages.corners?.(s.pts, corners);
    return { ...s, pts: smoothKeepingCorners(s.pts, smoothR, corners, 2) };
  });
  const cov = new Float32Array(n);
  drawStrokes(cov, w, h, strokes, radius, radius * 5);

  const out = new Uint8ClampedArray(n * 4);
  for (let i = 0; i < n; i++) writeGray(out, i, Math.max(cov[i], fill[i]));
  return out;
}

/** 年齢別プリセット */
export const PRESETS: Record<string, LineArtParams & { label: string }> = {
  age3: { label: '3歳向け', thickness: 6, detail: 3 },
  age5: { label: '5歳向け', thickness: 3, detail: 5 },
  age8: { label: '8歳向け', thickness: 2, detail: 7 },
};
