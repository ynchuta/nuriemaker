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

import { srm, mergeSmall, mergeShading, mergeDarkGradients, toLab, type Seg } from './segment';
import { fitBeziers, sampleBeziers, closeGaps, drawStyledStrokes, styleStrokes, applyCrayonGrain, type LineTouch, type StyledStroke, dropShortGroups, extendFreeEnds, findCorners, removeStaircase, smoothKeepingCorners, traceSkeleton } from './strokes';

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
  /** 線のタッチ（初期値 clean = すっきり）。なぞり直すときだけ効く */
  touch?: LineTouch;
}

/** SVG 保存用の、線の形そのもの（なぞり直したときだけ作られる） */
export interface LineVector {
  width: number;
  height: number;
  touch: LineTouch;
  strokes: StyledStroke[];
  /** 小さな部品など、線ではなく塗りで描いた所（0〜1）。なければ null */
  fill: Float32Array | null;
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
  /** 少しぼかした色（1 画素 3 チャンネル RGB） */
  rgb?: Float32Array;
}

/**
 * 調べもの用: sink を入れると、途中の白黒画像（1 = 線）を工程ごとに受け取れる。アプリでは使わない。
 * binary: 白黒にした直後 / cleaned: 小さな点を消した後 / skeleton: 細線化・ヒゲ取り後 / strokes: 短いゴミを捨てた後のストローク
 */
export const debugStages: {
  sink?: (stage: string, mask: Uint8Array) => void;
  corners?: (pts: [number, number][], corners: number[]) => void;
  /** 領域分けの途中のラベル（調べもの用） */
  labels?: (stage: string, label: Int32Array, mean: Float32Array) => void;
} = {};

/** 元画像で、1 本の線とみなす太さの半分（px） */
const LINE_HALF_WIDTH_SOURCE = 4;
/** 強い線につながっていれば残す、弱い線のしきい値の割合 */
const WEAK_RATIO = 0.45;
/** 色ごとのブラックトップハットを、明るさのものに比べてどれだけの重みで数えるか */
export const RGB_HAT_WEIGHT = 0.85;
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
/** なぞり直し: 縦横ともこれより小さい塊（長辺 1600px 換算）は元の形のまま塗る */
const SMALL_PART = 40;
/** 最後のゴミ取りで、面積が小さくても残す細長い線の長さ（長辺 1600px あたり。口・まつ毛など） */
const SMALL_LINE_KEEP = 14;
/** 細かさがこれ以上（0〜1。5 歳向けから）のときだけ残す。3 歳向けは小さな線を増やさない */
const SMALL_LINE_KEEP_FROM = 0.3;
/** なぞり直し: どこでも埋める、ごく小さなすき間の面積（長辺 1600px 換算） */
const TINY_HOLE_AREA = 20;
/** なぞり直し: これ以上向きが変わる点は「角」として丸めない（度） */
const CORNER_DEG = 45;
/**
 * 色の領域分け方式の調整値。[a, b] は「細かさ 1 のとき a、10 のとき b」
 */
export const REGION = {
  /** 領域分け（SRM）の細かさ。大きいほど細かく分ける */
  Q: [24, 160] as [number, number],
  /** これより小さい領域は隣にまとめる（元画像の px²） */
  minArea: [40, 12] as [number, number],
  /** 影・ハイライトとみなして同じ領域にまとめる色相の差（度）と色の差（ΔE） */
  shadeHue: [22, 12] as [number, number],
  shadeDE: [40, 25] as [number, number],
  /** 明るさ（0〜255）がこれより暗い領域は「黒っぽい」 */
  darkGray: 90,
  /** となりあう黒っぽい面をまとめるのは、合わせてこの大きさ（元画像の px²）まで。瞳くらい */
  darkMergeMax: 400,
  /** 黒ベタのまだらまとめ: この L* 以下の暗い領域どうしで、 */
  darkMergeL: 38,
  /** 境目をまたぐ明るさの変化（3px あたり）がこれ以下ならまとめる */
  darkMergeStep: 16,
  /** 目の黒いところとしてまとめる面の明るさの上限（黒・濃い青・そのにじみ） */
  eyeGray: 130,
  /** 目としてまとめる面の合計の広さの上限（拡大前の画素数。黒い髪のような大きな面はまとめない） */
  eyeMergeMax: 1200,
  /**
   * 目の中の暗い面どうしでも、色の差（ΔE）がこれより大きければまとめない。
   * 黒い瞳と青い虹彩のように子どもが塗り分けたい境目は残し、黒とそのにじみ（ほぼ同じ色）だけを 1 つにする
   */
  eyeSplitDE: 12,
  /** 目の中の色の境目をならす多数決の半径（元画像の px）と回数 */
  eyeSmoothRadius: 3,
  eyeSmoothPasses: 6,
  /** 塗る面の中の暗い線は、面の平均よりこれ以上暗いところだけ（0〜255） */
  inkContrast: 25,
  /** 面積 ÷ 太さ² がこれ以上なら「長い帯」（輪郭線のつながりなど） */
  longRatio: 8,
  /** 長い帯なら、線とみなす太さの上限をこの倍まで広げる（太い輪郭線） */
  longThickK: 1.7,
  /** 線のふちのにじみとみなす細い帯の太さの半分（元画像の px） */
  sliverHalf: 1.0,
  /** 塗れないほど小さい領域（長辺 1600px 換算の px²）は、最後に隣の領域へまとめる。A4 で約 7mm 四方 / 3mm 四方 */
  paperMinArea: [1400, 250] as [number, number],
  /** 境目の多数決ならしの回数 */
  modePasses: 2,
  /** 多数決ならしの半径（元画像の px） */
  modeRadius: 1.5,
};
/** ベジェ曲線をあてはめるときの、元の点からのずれの許容（元画像の px） */
const CURVE_ERR = 1.5;
/** 細線化の前に縁をならす強さ（元画像の px） */
const PRESMOOTH = 0.5;
/** 面（目の黒いところなど）とみなす芯: 広がり² ÷ 面積 がこれを超える細長いものは線 */
const SOLID_ELONG = 10;
/** 面とみなす最小の大きさ（線とみなす太さの何倍四方か） */
const SOLID_AREA = 4;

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
export function removeSmallComponents(mask: Uint8Array, w: number, h: number, minArea: number, keepLen = Infinity): void {
  if (minArea <= 1) return;
  const visited = new Uint8Array(w * h);
  const stack = new Int32Array(w * h);
  const members = new Int32Array(w * h);
  for (let start = 0; start < mask.length; start++) {
    if (!mask[start] || visited[start]) continue;
    let sp = 0;
    let count = 0;
    let x0 = w, x1 = -1, y0 = h, y1 = -1;
    stack[sp++] = start;
    visited[start] = 1;
    while (sp > 0) {
      const i = stack[--sp];
      members[count++] = i;
      const x = i % w;
      const y = (i - x) / w;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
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
    // keepLen: 小さくても、細長い（長さ keepLen 以上、太さの 3 倍以上の長さ）ものは線として残す（口・まつ毛など）
    const len = Math.hypot(x1 - x0 + 1, y1 - y0 + 1);
    const slender = len >= keepLen && len >= 3 * (count / len);
    if (count < minArea && !slender) {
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
  // 2a'. 色ごとのブラックトップハット（RGB Black-hat）。肌の上の茶色い口の線・赤いまつ毛・色トレス線のように、
  //      明るさではあまり暗くないが、ある色（R/G/B のどれか）でははっきり暗い細い線を拾う。
  //      明るさの線より少し弱めに数え、白黒の線はこれまでどおり明るさの値で決まる
  //      目の虹彩のような小さな色の面まで線にしないよう、窓は明るさのときの半分（細い線だけが反応する）
  const hatR = Math.max(2, Math.round(lineRadius * 0.5));
  for (const ch of [rb, gb, bb]) {
    const cc = rankFilter(rankFilter(ch, w, h, hatR, true), w, h, hatR, false);
    for (let i = 0; i < n; i++) {
      const c = cc[i];
      const v = ((c - ch[i]) / Math.max(c, 110)) * 255 * RGB_HAT_WEIGHT;
      if (v > line[i]) line[i] = v;
    }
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

  const rgb = new Float32Array(n * 3);
  for (let c = 0; c < 3; c++) {
    const ch = new Float32Array(n);
    for (let i = 0; i < n; i++) ch[i] = rgba[i * 4 + c];
    const b = gaussianBlur(ch, w, h, Math.max(0.7, 0.4 * sourceScale));
    for (let i = 0; i < n; i++) rgb[i * 3 + c] = b[i];
  }
  return { width: w, height: h, line, colorEdge: thinEdge, lineRadius, gray, sourceScale, rgb };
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
export function renderLineArt(maps: EdgeMaps, params: LineArtParams, vector?: { out?: LineVector }): Uint8ClampedArray {
  const { width: w, height: h, lineRadius } = maps;
  const n = w * h;
  const centerLine = params.centerLine ?? true;
  // 中心線モード: 色の領域分けで線を求め、1 本 1 本のストロークとしてなぞり直す（regionRender）
  if (maps.rgb && centerLine) return regionRender(maps, params, vector);
  const mask = detectLineMask(maps, params.detail);

  // 5. 中心線モード（色の情報がないとき）: 見つけた線をそのままなぞり直す
  if (centerLine) return strokeRender(mask, w, h, lineRadius, params, maps.sourceScale, vector);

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
 * 「なぞり直し」方式（線 1 本ずつベクトル化して引き直す）。
 *   a. ほかの線から離れた小さな部品（鼻の穴など）は、元の形のまま「塗り足す」
 *   b. 目の黒いところのような太い面は、中心線ではなくふち（輪郭）をなぞる。
 *      それ以外は線の中心線を取り出し、始点・終点・分かれ道で区切ったストロークに分ける
 *   c. 短いゴミを捨て、途切れた端を近くの線につなぐ
 *   d. 中心線に沿って拾った点を、ずれが小さい範囲で少ない頂点のベジェ曲線にまとめ（点を減らしてカーブを整える）、
 *      同じ太さの丸ペンで引き直す（つながっていない端は少し細く）
 */
function strokeRender(mask: Uint8Array, w: number, h: number, lineRadius: number, params: LineArtParams, srcScale?: number, vector?: { out?: LineVector }): Uint8ClampedArray {
  const n = w * h;
  const sizeScale = Math.max(w, h) / 1600;
  const t = clamp((params.detail - 1) / 9, 0, 1);
  // 中心線を引き直すので、元の線の太さぶん（約 1.8px）を足して今までと同じくらいの見た目の太さにする
  // 小さな画像でも線が薄くならないよう、半径は 1px 以上
  const radius = Math.max(1, centerRadiusFor(params.thickness, w, h) + STROKE_EXTRA_RADIUS * sizeScale);
  const halfWidth = Math.max(4, lineRadius * 0.4 + 1, radius + 1);

  // 線の内側の深さ（縁からの距離）
  const white = new Uint8Array(n);
  for (let i = 0; i < n; i++) white[i] = mask[i] ? 0 : 1;
  const inside = distanceTransform(white, w, h);
  // 太い線（細長い芯）。このまわりだけ、細くする前にすき間を埋めて縁をならす
  const elongated = new Uint8Array(n);
  for (let i = 0; i < n; i++) if (inside[i] > halfWidth) elongated[i] = 1;
  keepElongatedComponents(elongated, w, h, halfWidth * 6);
  // a. 小さな部品（目・眉・口など、ほかの線から離れた小さな塊）は、なぞらずに元の形のまま「塗り足す」。
  // 細線化すると形が崩れたり、短すぎて消えたりするため
  const big = mask.slice();
  keepElongatedComponents(big, w, h, SMALL_PART * sizeScale);
  const fill = new Float32Array(n);
  let anyFill = false;
  for (let i = 0; i < n; i++) if (mask[i] && !big[i]) { fill[i] = 1; anyFill = true; }
  if (anyFill) {
    // （以前は線の交わりなどの太い芯も「塗り」にしていたが、線の途中に黒い塊ができるのでやめた）
    const soft = gaussianBlur(fill, w, h, Math.max(0.8, radius * 0.4));
    for (let i = 0; i < n; i++) fill[i] = clamp((soft[i] - 0.5) * 2.5 + 0.5, 0, 1);
  }

  // b. 中心線。太い線のまわりだけ、すき間を埋めて縁をならしてから細くする（小さな輪っかやヒゲを防ぐ）。
  //    細い線（口・まつ毛など）のまわりでこれをすると、近くの線どうしがくっついて 1 本にまとめられ、
  //    線が消えてしまうので、細い線は元の形のまま細くする
  const skel = mask.slice();
  {
    // 太い面（目の黒いところ、黒い髪など）は中心線ではなく、ふち（輪郭）をなぞる
    const wmax = Math.max(halfWidth, 1.6 * (srcScale ?? 1) + 1);
    const core = new Uint8Array(n);
    for (let i = 0; i < n; i++) if (inside[i] > wmax) core[i] = 1;
    // 細長い芯は「太い線」なので線のまま（口の上の太い線など）。丸っこい芯だけ面とみなす
    dropThinComponents(core, w, h, SOLID_ELONG);
    const dc = distanceTransform(core, w, h);
    const solid = new Uint8Array(n);
    for (let i = 0; i < n; i++) if (mask[i] && dc[i] <= wmax + 1) solid[i] = 1;
    // 小さいもの（線の交わりで少し太くなったところ）は線として扱う
    removeSmallComponents(solid, w, h, Math.round((wmax * SOLID_AREA) ** 2));
    for (let i = 0; i < n; i++) if (solid[i] && inside[i] > 2) skel[i] = 0;
    debugStages.sink?.('solid', solid.slice());
  }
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
  // 縁のギザギザ（JPEG や拡大のにじみ）を少しならしてから細くする
  smoothMask(skel, w, h, Math.max(1, PRESMOOTH * (srcScale ?? 1)));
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

  // d. 点を減らしてカーブを整え、引き直す。角（前髪の先など）では曲線を区切って折れを残す。
  //    角かどうかは、線の太さくらいの長さで向きの変わり方を見る。
  //    （以前試した RDP 法＋曲線は円が角ばったが、ベジェ曲線を最小二乗であてはめ、ずれが大きいところだけ
  //     分割する方式なら、円は円のまま頂点を大きく減らせる）
  // 拡大した画像では元の 1 画素が階段になるので、それより長い範囲で向きを見る
  const cornerArm = Math.max(6, radius * 2, 8 * sizeScale, 3 * (srcScale ?? 1));
  strokes = strokes.map((s) => {
    let pts = s.pts;
    let corners = findCorners(pts, CORNER_DEG, cornerArm);
    // 閉じた輪は角から始まるように並べかえて、角と角のあいだを曲線で結ぶ（継ぎ目で線がふくらまないように）
    const last = pts.length - 1;
    if (corners.length && last > 8 && pts[0][0] === pts[last][0] && pts[0][1] === pts[last][1]) {
      const k = corners[0];
      pts = [...pts.slice(k, last), ...pts.slice(0, k + 1)];
      corners = findCorners(pts, CORNER_DEG, cornerArm).filter((c) => c > 2 && c < last - 2);
    }
    debugStages.corners?.(pts, corners);
    const pre = smoothKeepingCorners(pts, 1, corners, 1);
    const err = Math.max(1, CURVE_ERR * (srcScale ?? 1)) * lerp(1.6, 1, t);
    const bs = fitBeziers(pre, err, corners, Math.max(3, radius * 1.5));
    const outPts = sampleBeziers(bs, 1.5);
    return { ...s, pts: outPts };
  });
  const cov = new Float32Array(n);
  const touch = params.touch ?? 'clean';
  const styled = styleStrokes(strokes, radius, radius * 5, touch);
  drawStyledStrokes(cov, w, h, styled);
  if (touch === 'crayon') applyCrayonGrain(cov, w, h, radius);
  if (vector) vector.out = { width: w, height: h, touch, strokes: styled, fill: anyFill ? fill : null };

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

/** 細長い（広がり² / 面積 が ratio を超える）かたまりを消す */
function dropThinComponents(mask: Uint8Array, w: number, h: number, ratio: number) {
  const seen = new Uint8Array(w * h);
  const st: number[] = [];
  const mem: number[] = [];
  for (let s0 = 0; s0 < mask.length; s0++) {
    if (!mask[s0] || seen[s0]) continue;
    st.length = 0; mem.length = 0; st.push(s0); seen[s0] = 1;
    let x0 = w, x1 = 0, y0 = h, y1 = 0;
    while (st.length) {
      const i = st.pop()!; mem.push(i);
      const x = i % w, y = (i - x) / w;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      for (const j of [i - 1, i + 1, i - w, i + w]) if (j >= 0 && j < mask.length && mask[j] && !seen[j]) { seen[j] = 1; st.push(j); }
    }
    const ext = Math.hypot(x1 - x0 + 1, y1 - y0 + 1);
    if ((ext * ext) / mem.length > ratio) for (const i of mem) mask[i] = 0;
  }
}

/** 試作: 色の領域分け＋暗い線 */
/** 同じ画像・同じ細かさなら、領域分けの結果を使い回す（太さを変えたときに速くするため） */
const regionCache = new WeakMap<EdgeMaps, Map<number, Uint8Array>>();

/**
 * 色の領域分け方式。線画を「塗り分けの境目」として求める。
 *   a. 暗い線（まわりより暗い細い線）を見つける
 *   b. 画像を、色がほぼ同じひとまとまりの領域に分ける（SRM）。小さすぎる領域・線のふちのにじみはまとめ、
 *      同じ色みで明るさだけ違う影・ハイライトも 1 つの領域にまとめる
 *   c. 黒っぽくて細い領域や長い帯は「線」。目の黒いところのような太い黒い面は「面」として、そのふちを線にする
 *   d. 線の画素をまわりの領域で埋めて、領域どうしの境目（＝線の中心）を求める
 *   その後は strokeRender で 1 本ずつなぞり直す
 */
function regionRender(maps: EdgeMaps, params: LineArtParams, vector?: { out?: LineVector }): Uint8ClampedArray {
  let byDetail = regionCache.get(maps);
  if (!byDetail) regionCache.set(maps, (byDetail = new Map()));
  let mask = byDetail.get(params.detail);
  if (!mask) {
    mask = regionMask(maps, params.detail);
    // 覚えておくのは 2 つまで（アプリは今の細かさと、手直し用の細かさ 10 を使う）
    if (byDetail.size >= 2) byDetail.delete(byDetail.keys().next().value!);
    byDetail.set(params.detail, mask);
  }
  return strokeRender(mask, maps.width, maps.height, maps.lineRadius, params, maps.sourceScale ?? 1, vector);
}

function regionMask(maps: EdgeMaps, detail: number): Uint8Array {
  const params = { detail };
  const { width: w, height: h, line } = maps;
  const n = w * h;
  const th = thresholdsFor(params.detail);
  const t = clamp((params.detail - 1) / 9, 0, 1);
  const src = maps.sourceScale ?? 1;
  const sizeScale = Math.max(w, h) / 1600;
  // a. 暗い線。はっきりした線から、つながっている薄めの線までたどる（ヒステリシス）
  const ink = new Uint8Array(n);
  const weak = new Uint8Array(n);
  const stack: number[] = [];
  for (let i = 0; i < n; i++) {
    if (line[i] > th.lineThreshold) { ink[i] = 1; stack.push(i); } else if (line[i] > th.lineThreshold * WEAK_RATIO) weak[i] = 1;
  }
  while (stack.length) {
    const i = stack.pop()!;
    const x = i % w, y = (i - x) / w;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const xx = x + dx, yy = y + dy;
      if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
      const j = yy * w + xx;
      if (weak[j] && !ink[j]) { ink[j] = 1; stack.push(j); }
    }
  }
  removeSmallComponents(ink, w, h, Math.max(2, Math.round(th.minArea * sizeScale ** 2)));
  rescueFaintStrokes(ink, maps, th.lineThreshold);
  // b. 色の領域分け
  let seg = srm(maps.rgb!, w, h, lerp(REGION.Q[0], REGION.Q[1], t));
  debugStages.labels?.('srm', seg.label.slice(), seg.mean.slice());
  seg = mergeSmall(seg, maps.rgb!, w, h, lerp(REGION.minArea[0], REGION.minArea[1], t) * src * src);
  debugStages.labels?.('small', seg.label.slice(), seg.mean.slice());

  // 境目のガタつき（階段状・1 画素のでっぱり）を、まわりの多数決でならす
  for (let it = 0; it < REGION.modePasses; it++) modeFilter(seg.label, w, h, Math.max(1, Math.round(src * REGION.modeRadius)));
  dissolveSlivers(seg, w, h, Math.max(1.5, REGION.sliverHalf * src), REGION.darkGray, ink);
  {
    // 細い領域（線）は影とまとめない
    const thinR = thinRegions(seg, w, h, Math.max(3, 2.2 * src), ink);
    seg = mergeShading(seg, w, h, lerp(REGION.shadeHue[0], REGION.shadeHue[1], t), lerp(REGION.shadeDE[0], REGION.shadeDE[1], t), 25, thinR);
  }
  debugStages.labels?.('shading', seg.label.slice(), seg.mean.slice());
  // 塗れないほど小さい領域は、色の近い隣の領域にまとめる（ギザギザの小さな輪っかを出さない）
  seg = mergeSmall(seg, maps.rgb!, w, h, lerp(REGION.paperMinArea[0], REGION.paperMinArea[1], t) * sizeScale * sizeScale);
  debugStages.labels?.('paper', seg.label.slice(), seg.mean.slice());
  // 黒っぽい服・黒ベタの中の、グラデーションで分かれただけの境目（まだら）は 1 つの面にまとめる。
  // 描かれた線が通っている境目と、目くらいの小さな面どうしはそのまま
  seg = mergeDarkGradients(seg, w, h, maps.gray!, ink, REGION.darkMergeL, REGION.darkMergeStep, REGION.eyeMergeMax * src * src);
  debugStages.labels?.('dark', seg.label.slice(), seg.mean.slice());
  // c. 暗くて細い領域は「線」（輪郭線そのもの）。太い暗い領域（目の黒いところ）は面として扱う
  const R = seg.count;
  const gray = maps.gray;
  const meanGray = new Float32Array(R);
  for (let r = 0; r < R; r++) meanGray[r] = 0.299 * seg.mean[r * 3] + 0.587 * seg.mean[r * 3 + 1] + 0.114 * seg.mean[r * 3 + 2];
  const dark = new Uint8Array(R);
  for (let r = 0; r < R; r++) {
    const g = 0.299 * seg.mean[r * 3] + 0.587 * seg.mean[r * 3 + 1] + 0.114 * seg.mean[r * 3 + 2];
    if (g < REGION.darkGray) dark[r] = 1;
  }
  const edgeL = new Uint8Array(n);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x, l = seg.label[i];
    if ((x + 1 < w && seg.label[i + 1] !== l) || (x > 0 && seg.label[i - 1] !== l) || (y + 1 < h && seg.label[i + w] !== l) || (y > 0 && seg.label[i - w] !== l)) edgeL[i] = 1;
  }
  const inside = distanceTransform(edgeL, w, h);
  const wmax = Math.max(3, 2.2 * src);
  // 領域ごとの最大の太さ
  const maxIn = new Float32Array(R);
  const sumIn = new Float64Array(R);
  for (let i = 0; i < n; i++) { const r = seg.label[i]; sumIn[r] += inside[i]; if (inside[i] > maxIn[r]) maxIn[r] = inside[i]; }
  // 暗い線（top-hat）に入っている画素の割合
  const inkCnt = new Int32Array(R);
  for (let i = 0; i < n; i++) if (ink[i]) inkCnt[seg.label[i]]++;
  // 線とみなす領域: 黒っぽくて細いもの、または長い帯（太い輪郭線のつながり）。暗い線の検出が大半を占める細い領域も線
  const inkRegion = new Uint8Array(R);
  for (let r = 0; r < R; r++) {
    // 帯の太さの目安（一様な帯なら、縁からの距離の平均は太さの 1/4）。面積 ÷ 太さ² が大きいほど長い帯
    const thick = Math.max(1, 4 * sumIn[r] / Math.max(1, seg.size[r]));
    const longish = seg.size[r] / (thick * thick) >= REGION.longRatio;
    if (dark[r] && (maxIn[r] <= wmax || (longish && thick / 2 <= wmax * REGION.longThickK))) inkRegion[r] = 1;
    else if (inkCnt[r] > seg.size[r] * 0.5 && (maxIn[r] <= wmax || (longish && (dark[r] || thick / 2 <= wmax)))) inkRegion[r] = 1;
  }
  // 目の黒いところが、まわりの黒いふち線と 1 つの領域になって「線」と判定されたもの（太い部分がある小さな面）が、
  // 濃い青などの暗い面と接していれば、線ではなく目の面に戻す（あとで 1 つの目にまとめる）
  {
    const eyeMax = REGION.eyeMergeMax * src * src;
    const fatInk = (r: number) => inkRegion[r] && dark[r] && seg.size[r] <= eyeMax && maxIn[r] > wmax * 1.5;
    const solidEye = (r: number) => !inkRegion[r] && seg.size[r] <= eyeMax && meanGray[r] < REGION.eyeGray;
    const demote = new Uint8Array(R);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = y * w + x, a = seg.label[i];
      for (const j of [x + 1 < w ? i + 1 : -1, y + 1 < h ? i + w : -1]) {
        if (j < 0) continue;
        const b = seg.label[j];
        if (a === b) continue;
        if (fatInk(a) && solidEye(b)) demote[a] = 1;
        if (fatInk(b) && solidEye(a)) demote[b] = 1;
      }
    }
    for (let r = 0; r < R; r++) if (demote[r]) inkRegion[r] = 0;
  }
  const rgbS = maps.rgb!;
  const chanDarker = (i: number, r: number) => {
    for (let c = 0; c < 3; c++) if (rgbS[i * 3 + c] < seg.mean[r * 3 + c] - REGION.inkContrast / RGB_HAT_WEIGHT) return true;
    return false;
  };
  for (let i = 0; i < n; i++) {
    const r = seg.label[i];
    if (inkRegion[r]) ink[i] = 1;
    else if (dark[r]) ink[i] = 0; // 太い暗い面の中は線にしない（ふちを境目として描く）
    // 塗る面（口の中など）の中では、面の色よりはっきり暗いところだけを線とみなす
    // （茶色い口の線のように、明るさでは差が小さくても、どれかの色ではっきり暗ければ線として残す）
    else if (ink[i] && gray && gray[i] > meanGray[r] - REGION.inkContrast && !chanDarker(i, r)) ink[i] = 0;
  }
  // d. 線（ink）の画素を、まわりの領域から同時に広げて埋める。すると線の真ん中で領域どうしが出会い、
  //    境目が線の中心に来る（線のふちに沿った二重線が出ない）。線そのものも残すので、端が
  //    同じ領域の中で終わる線（まゆ・口など）もそのまま残る
  const lab = seg.label;
  for (let i = 0; i < n; i++) if (ink[i]) lab[i] = -1;
  let front: number[] = [];
  for (let i = 0; i < n; i++) if (lab[i] >= 0) {
    const x = i % w;
    if ((x + 1 < w && lab[i + 1] < 0) || (x > 0 && lab[i - 1] < 0) || (i + w < n && lab[i + w] < 0) || (i - w >= 0 && lab[i - w] < 0)) front.push(i);
  }
  while (front.length) {
    const next: number[] = [];
    const claims: [number, number][] = [];
    for (const i of front) {
      const x = i % w;
      for (const j of [x + 1 < w ? i + 1 : -1, x > 0 ? i - 1 : -1, i + w < n ? i + w : -1, i - w >= 0 ? i - w : -1]) if (j >= 0 && lab[j] < 0) claims.push([j, lab[i]]);
    }
    for (const [j, l] of claims) if (lab[j] < 0) { lab[j] = l; next.push(j); }
    front = next;
  }
  // e. 目の黒いところ（黒・濃い青・その間のにじみ）は、線をはさんでいても 1 つの面にまとめる。
  //    子どもには同じ「目の黒いところ」なので、中の白い光（丸の中の丸）と外の輪郭だけが残る
  {
    const par = new Int32Array(R);
    for (let r = 0; r < R; r++) par[r] = r;
    const find = (r: number) => { while (par[r] !== r) { par[r] = par[par[r]]; r = par[r]; } return r; };
    // 目くらいの小さな面だけ（黒い髪のような大きな面はまとめない）
    const smallMax = REGION.eyeMergeMax * src * src;
    const usz = Float64Array.from(seg.size);
    const hasDark = Uint8Array.from(dark);
    const sum = new Float64Array(R * 3);
    for (let r = 0; r < R; r++) for (let c = 0; c < 3; c++) sum[r * 3 + c] = seg.mean[r * 3 + c] * seg.size[r];
    const labOf = (r: number) => toLab(sum[r * 3] / usz[r], sum[r * 3 + 1] / usz[r], sum[r * 3 + 2] / usz[r]);
    // 色がはっきり違う（黒い瞳と青い虹彩など）なら、塗り分けられるように別の面のままにする
    const sameColor = (a: number, b: number) => {
      const A = labOf(a), B = labOf(b);
      const d = Math.hypot(A[0] - B[0], A[1] - B[1], A[2] - B[2]);
      return d <= REGION.eyeSplitDE;
    };
    const eyeish = (r: number) => !inkRegion[r] && seg.size[r] <= smallMax && meanGray[r] < REGION.eyeGray;
    const epar = new Int32Array(R);
    for (let r = 0; r < R; r++) epar[r] = r;
    const efind = (r: number) => { while (epar[r] !== r) { epar[r] = epar[epar[r]]; r = epar[r]; } return r; };
    const esz = Float64Array.from(seg.size);
    const eDark = Uint8Array.from(dark);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = y * w + x, a = lab[i];
      if (a < 0 || !eyeish(a)) continue;
      for (const j of [x + 1 < w ? i + 1 : -1, y + 1 < h ? i + w : -1]) {
        if (j < 0) continue;
        const b = lab[j];
        if (b < 0 || b === a || !eyeish(b)) continue;
        // 色がちがっても、同じ目のなかの面どうしとして覚えておく（目の中の線を消すため）
        const ea = efind(a), eb = efind(b);
        if (ea !== eb && esz[ea] + esz[eb] <= smallMax) { epar[eb] = ea; esz[ea] += esz[eb]; eDark[ea] = eDark[ea] | eDark[eb]; }
        const ra = find(a), rb = find(b);
        if (ra === rb || !(hasDark[ra] || hasDark[rb]) || usz[ra] + usz[rb] > smallMax || !sameColor(ra, rb)) continue;
        par[rb] = ra; usz[ra] += usz[rb]; hasDark[ra] = hasDark[ra] | hasDark[rb];
        for (let c = 0; c < 3; c++) sum[ra * 3 + c] += sum[rb * 3 + c];
      }
    }
    const eyePart = new Uint8Array(R);
    for (let i = 0; i < n; i++) if (lab[i] >= 0) {
      const g = find(lab[i]);
      // 目の中の線（黒の上の黒い線、目のふち線）は消して、面の境目として描き直す（二重線にしない）
      if (eyeish(lab[i]) && (hasDark[g] || eDark[efind(lab[i])])) ink[i] = 0;
      if (eyeish(lab[i])) eyePart[g] = 1;
      lab[i] = g;
    }
    // 目の中で残した色の境目（瞳と虹彩など）は、元が小さくてギザギザしやすいので、
    // 目の中だけで多数決をくり返して、なめらかな丸い境目にする
    smoothParts(lab, w, h, eyePart, Math.max(2, Math.round(REGION.eyeSmoothRadius * src)), REGION.eyeSmoothPasses);
  }
  debugStages.labels?.('final', lab.slice(), seg.mean.slice());
  const mask = ink.slice();
  for (let y = 0; y < h - 1; y++) for (let x = 0; x < w - 1; x++) {
    const i = y * w + x;
    // 境目の両側の画素に印をつける（細くしたとき、境目のちょうど真ん中に線が来る）
    if (lab[i] !== lab[i + 1]) mask[i] = mask[i + 1] = 1;
    if (lab[i] !== lab[i + w]) mask[i] = mask[i + w] = 1;
  }
  for (let x = 0; x < w; x++) for (const y of [0, 1, h - 2, h - 1]) mask[y * w + x] = 0;
  for (let y = 0; y < h; y++) for (const x of [0, 1, w - 2, w - 1]) mask[y * w + x] = 0;
  debugStages.sink?.('binary', mask.slice());
  removeSmallComponents(mask, w, h, Math.max(2, Math.round(th.minArea * sizeScale ** 2 * 0.5)), t >= SMALL_LINE_KEEP_FROM ? SMALL_LINE_KEEP * sizeScale : Infinity);
  debugStages.sink?.('cleaned', mask.slice());
  return mask;
}

/**
 * 指定した面（part[label] = 1）どうしの境目だけを、丸い窓の多数決でならす。
 * ほかの面の画素は変えず、数にも入れないので、目の外の輪郭や白い光の形は変わらない
 */
function smoothParts(label: Int32Array, w: number, h: number, part: Uint8Array, r: number, passes: number) {
  const n = w * h, R = part.length;
  const isPart = (l: number) => l >= 0 && l < R && part[l] === 1;
  // 面ごとの太さ（縁からの最大距離）。小さい瞳がならしで消えないよう、窓の半径をその 8 割までにする
  const edge = new Uint8Array(n);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x, l = label[i];
    if ((x + 1 < w && label[i + 1] !== l) || (x > 0 && label[i - 1] !== l) || (y + 1 < h && label[i + w] !== l) || (y > 0 && label[i - w] !== l)) edge[i] = 1;
  }
  const d = distanceTransform(edge, w, h);
  const maxIn = new Float32Array(R);
  for (let i = 0; i < n; i++) { const l = label[i]; if (isPart(l) && d[i] > maxIn[l]) maxIn[l] = d[i]; }
  const radOf = (l: number) => Math.max(1, Math.min(r, Math.floor(maxIn[l] * 0.8)));
  const offsByR: number[][][] = [];
  for (let rr = 1; rr <= r; rr++) {
    const o: number[][] = [];
    for (let dy = -rr; dy <= rr; dy++) for (let dx = -rr; dx <= rr; dx++) if (dx * dx + dy * dy <= rr * rr + rr) o.push([dx, dy]);
    offsByR[rr] = o;
  }
  const counts = new Map<number, number>();
  for (let it = 0; it < passes; it++) {
    const src = label.slice();
    let changed = false;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = y * w + x, me = src[i];
      if (!isPart(me)) continue;
      // 境目の近く（窓の中にほかの面がある）だけを見る。窓は、境目をはさむ面のうち細いほうに合わせる
      let rad = radOf(me), mixed = false;
      for (let dy = -r; dy <= r && !mixed; dy += r) for (let dx = -r; dx <= r; dx += r) {
        const xx = x + dx, yy = y + dy;
        if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
        const l = src[yy * w + xx];
        if (l !== me && isPart(l)) { mixed = true; break; }
      }
      if (!mixed) {
        // 粗く見てほかの面がなくても、すぐ隣にあれば見る
        for (const j of [x + 1 < w ? i + 1 : i, x > 0 ? i - 1 : i, y + 1 < h ? i + w : i, y > 0 ? i - w : i]) if (src[j] !== me && isPart(src[j])) mixed = true;
      }
      if (!mixed) continue;
      for (const [dx, dy] of offsByR[r]) {
        const xx = x + dx, yy = y + dy;
        if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
        const l = src[yy * w + xx];
        if (l !== me && isPart(l)) rad = Math.min(rad, radOf(l));
      }
      counts.clear();
      let best = me, bc = 0, kinds = 0;
      for (const [dx, dy] of offsByR[rad]) {
        const xx = x + dx, yy = y + dy;
        if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
        const l = src[yy * w + xx];
        if (!isPart(l)) continue;
        const c = (counts.get(l) ?? 0) + 1;
        if (c === 1) kinds++;
        counts.set(l, c);
        if (c > bc || (c === bc && l === me)) { bc = c; best = l; }
      }
      if (kinds > 1 && best !== me) { label[i] = best; changed = true; }
    }
    if (!changed) break;
  }
}

/** ラベルの多数決フィルタ（半径 r の正方形） */
function modeFilter(label: Int32Array, w: number, h: number, r: number) {
  const src = label.slice();
  const counts = new Map<number, number>();
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    const me = src[i];
    // 周りがすべて同じなら飛ばす（速さのため）
    let uniform = true;
    if (x >= r && y >= r && x + r < w && y + r < h) {
      if (src[i - r] !== me || src[i + r] !== me || src[i - r * w] !== me || src[i + r * w] !== me || src[i - r * w - r] !== me || src[i + r * w + r] !== me || src[i - r * w + r] !== me || src[i + r * w - r] !== me) uniform = false;
    } else uniform = false;
    if (uniform) continue;
    counts.clear();
    let best = me, bc = 0;
    for (let dy = -r; dy <= r; dy++) {
      const yy = y + dy; if (yy < 0 || yy >= h) continue;
      for (let dx = -r; dx <= r; dx++) {
        const xx = x + dx; if (xx < 0 || xx >= w) continue;
        const l = src[yy * w + xx];
        const c = (counts.get(l) ?? 0) + 1;
        counts.set(l, c);
        if (c > bc || (c === bc && l === me)) { bc = c; best = l; }
      }
    }
    label[i] = best;
  }
}

/** 細い帯のような領域（線のふちのにじみ等）を、色のいちばん近い隣の領域に吸収させる。暗いもの（線）は残す */
function dissolveSlivers(seg: Seg, w: number, h: number, maxHalf: number, inkL: number, ink: Uint8Array) {
  const n = w * h, lab = seg.label;
  const edge = new Uint8Array(n);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x, l = lab[i];
    if ((x + 1 < w && lab[i + 1] !== l) || (x > 0 && lab[i - 1] !== l) || (y + 1 < h && lab[i + w] !== l) || (y > 0 && lab[i - w] !== l)) edge[i] = 1;
  }
  const d = distanceTransform(edge, w, h);
  const R = seg.count;
  const maxIn = new Float32Array(R);
  for (let i = 0; i < n; i++) if (d[i] > maxIn[lab[i]]) maxIn[lab[i]] = d[i];
  const sliver = new Uint8Array(R);
  for (let r = 0; r < R; r++) {
    const g = 0.299 * seg.mean[r * 3] + 0.587 * seg.mean[r * 3 + 1] + 0.114 * seg.mean[r * 3 + 2];
    if (maxIn[r] <= maxHalf && g >= inkL) sliver[r] = 1;
  }
  // 暗い線（top-hat）が大半を占める領域は線そのものなので残す
  const ic = new Int32Array(R);
  for (let i = 0; i < n; i++) if (ink[i]) ic[lab[i]]++;
  for (let r = 0; r < R; r++) if (ic[r] > seg.size[r] * 0.5) sliver[r] = 0;
  // 細い領域の画素を、隣の太い領域へ少しずつ広げて置きかえる（色の近いほうを優先）
  const dist2 = (a: number, b: number) => { let s = 0; for (let c = 0; c < 3; c++) { const t = seg.mean[a * 3 + c] - seg.mean[b * 3 + c]; s += t * t; } return s; };
  for (let it = 0; it < Math.ceil(maxHalf * 2) + 2; it++) {
    let changed = false;
    const cur = lab.slice();
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = y * w + x, l = cur[i];
      if (!sliver[l]) continue;
      let best = -1, bd = Infinity;
      for (const j of [x + 1 < w ? i + 1 : -1, x > 0 ? i - 1 : -1, y + 1 < h ? i + w : -1, y > 0 ? i - w : -1]) {
        if (j < 0) continue;
        const m = cur[j];
        if (m === l || sliver[m]) continue;
        const dd = dist2(l, m);
        if (dd < bd) { bd = dd; best = m; }
      }
      if (best >= 0) { lab[i] = best; changed = true; }
    }
    if (!changed) break;
  }
}

/** 最大の太さ（半分）が maxHalf 以下の領域 */
function thinRegions(seg: Seg, w: number, h: number, maxHalf: number, ink: Uint8Array): Uint8Array {
  const n = w * h, lab = seg.label;
  const edge = new Uint8Array(n);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x, l = lab[i];
    if ((x + 1 < w && lab[i + 1] !== l) || (x > 0 && lab[i - 1] !== l) || (y + 1 < h && lab[i + w] !== l) || (y > 0 && lab[i - w] !== l)) edge[i] = 1;
  }
  const d = distanceTransform(edge, w, h);
  const maxIn = new Float32Array(seg.count);
  const sizes = new Int32Array(seg.count);
  const ic = new Int32Array(seg.count);
  for (let i = 0; i < n; i++) { sizes[lab[i]]++; if (ink[i]) ic[lab[i]]++; if (d[i] > maxIn[lab[i]]) maxIn[lab[i]] = d[i]; }
  const out = new Uint8Array(seg.count);
  for (let r = 0; r < seg.count; r++) {
    const thick = Math.max(1, 2 * maxIn[r]);
    let sz = 0;
    sz = sizes[r];
    const g = 0.299 * seg.mean[r * 3] + 0.587 * seg.mean[r * 3 + 1] + 0.114 * seg.mean[r * 3 + 2];
    // 線らしい（暗い、または暗い線の検出に入っている）ものだけ。明るい細い帯（背景のもよう等）はまとめてよい
    if (g >= REGION.darkGray && ic[r] <= sz * 0.5) continue;
    if (maxIn[r] <= maxHalf || (sz / (thick * thick) >= REGION.longRatio && maxIn[r] <= maxHalf * REGION.longThickK)) out[r] = 1;
  }
  return out;
}
