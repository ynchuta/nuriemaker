import { describe, expect, it } from 'vitest';
import { closeGaps, extendFreeEnds, removeStaircase, traceSkeleton, type Stroke } from './strokes';
import { computeEdgeMaps, distanceTransform, pruneSpurs, removeSmallComponents, renderLineArt, thin } from './lineart';

function makeImage(w: number, h: number, paint: (x: number, y: number) => [number, number, number]) {
  const px = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const [r, g, b] = paint(x, y);
      const i = (y * w + x) * 4;
      px[i] = r;
      px[i + 1] = g;
      px[i + 2] = b;
      px[i + 3] = 255;
    }
  return px;
}

const isBlack = (out: Uint8ClampedArray, w: number, x: number, y: number) => out[(y * w + x) * 4] < 128;

describe('lineart', () => {
  it('細い黒線を拾い、白地は白のまま', () => {
    const w = 200, h = 200;
    const img = makeImage(w, h, (x) => (x >= 99 && x <= 101 ? [0, 0, 0] : [255, 255, 255]));
    const out = renderLineArt(computeEdgeMaps(img, w, h), { thickness: 1, detail: 5 });
    expect(isBlack(out, w, 100, 100)).toBe(true);
    expect(isBlack(out, w, 50, 100)).toBe(false);
  });

  it('黒く塗られた広い面は輪郭だけ残す', () => {
    const w = 200, h = 200;
    const img = makeImage(w, h, (x, y) => (x > 40 && x < 160 && y > 40 && y < 160 ? [10, 10, 10] : [255, 255, 255]));
    for (const centerLine of [true, false]) {
      const out = renderLineArt(computeEdgeMaps(img, w, h), { thickness: 1, detail: 5, centerLine });
      let edge = false;
      for (let x = 40; x <= 50; x++) if (isBlack(out, w, x, 100)) edge = true;
      expect(edge).toBe(true); // 縁
      expect(isBlack(out, w, 100, 100)).toBe(false); // 中
    }
  });

  it('太い黒線は中心線モードで 1 本の線になる（白抜きにならない）', () => {
    const w = 300, h = 300;
    // 元画像 4px の線を 4 倍に拡大した想定（16px 幅）
    const img = makeImage(w, h, (x) => (x >= 142 && x < 158 ? [0, 0, 0] : [255, 255, 255]));
    const maps = computeEdgeMaps(img, w, h, 4);
    const row = (out: Uint8ClampedArray) => {
      let s = '';
      for (let x = 130; x < 170; x++) s += isBlack(out, w, x, 150) ? '#' : '.';
      return s;
    };
    const center = row(renderLineArt(maps, { thickness: 3, detail: 5, centerLine: true }));
    // 黒い部分が 1 かたまりだけ
    expect(center.replace(/\.+/g, ' ').trim().split(' ')).toHaveLength(1);
    // 太さは元の線（16px）ではなく「線の太さ」で決まる
    expect(center.split('#').length - 1).toBeLessThan(12);
  });

  it('細線化で幅 1px の線になる', () => {
    const w = 30, h = 30;
    const m = new Uint8Array(w * h);
    for (let y = 5; y < 25; y++) for (let x = 10; x < 17; x++) m[y * w + x] = 1;
    thin(m, w, h);
    let widthAtMiddle = 0;
    for (let x = 0; x < w; x++) widthAtMiddle += m[15 * w + x];
    expect(widthAtMiddle).toBe(1);
  });

  it('色の境目にも線が出る', () => {
    const w = 200, h = 200;
    const img = makeImage(w, h, (x) => (x < 100 ? [240, 120, 120] : [120, 160, 240]));
    const out = renderLineArt(computeEdgeMaps(img, w, h), { thickness: 1, detail: 8 });
    const row = 100;
    let found = false;
    for (let x = 95; x <= 105; x++) if (isBlack(out, w, x, row)) found = true;
    expect(found).toBe(true);
    expect(isBlack(out, w, 30, row)).toBe(false);
  });

  it('太さを上げると黒い画素が増える', () => {
    // アプリでは長辺 1600px 前後で処理するので、それに近い大きさで確かめる
    const w = 800, h = 800;
    const img = makeImage(w, h, (x) => (x === 400 ? [0, 0, 0] : [255, 255, 255]));
    const maps = computeEdgeMaps(img, w, h);
    const count = (o: Uint8ClampedArray) => { let c = 0; for (let i = 0; i < o.length; i += 4) if (o[i] < 128) c++; return c; };
    expect(count(renderLineArt(maps, { thickness: 8, detail: 5 }))).toBeGreaterThan(count(renderLineArt(maps, { thickness: 1, detail: 5 })));
  });

  it('小さな点を消す', () => {
    const w = 10, h = 10;
    const m = new Uint8Array(w * h);
    m[11] = 1; // 1 画素の点
    for (let x = 2; x < 9; x++) m[5 * w + x] = 1; // 7 画素の線
    removeSmallComponents(m, w, h, 3);
    expect(m[11]).toBe(0);
    expect(m[5 * w + 4]).toBe(1);
  });

  it('距離変換', () => {
    const m = new Uint8Array(25);
    m[12] = 1;
    const d = distanceTransform(m, 5, 5);
    expect(d[12]).toBe(0);
    expect(d[13]).toBeCloseTo(1);
    expect(d[18]).toBeCloseTo(Math.SQRT2);
  });

  it('中心線を始点・終点・分かれ道で区切ったストロークに分ける（T 字は 3 本）', () => {
    const w = 40, h = 40;
    const m = new Uint8Array(w * h);
    for (let x = 5; x < 35; x++) m[10 * w + x] = 1; // 横棒
    for (let y = 11; y < 30; y++) m[y * w + 20] = 1; // 縦棒
    removeStaircase(m, w, h);
    const strokes = traceSkeleton(m, w, h);
    expect(strokes).toHaveLength(3);
    // 3 本とも片方の端はどこにもつながっていない
    expect(strokes.every((s) => s.freeStart || s.freeEnd)).toBe(true);
  });

  it('分かれ道のない輪っかも 1 本のストロークになる', () => {
    const w = 40, h = 40;
    const m = new Uint8Array(w * h);
    for (let k = 10; k <= 30; k++) {
      m[10 * w + k] = m[30 * w + k] = m[k * w + 10] = m[k * w + 30] = 1;
    }
    removeStaircase(m, w, h);
    const strokes = traceSkeleton(m, w, h);
    expect(strokes).toHaveLength(1);
    expect(strokes[0].freeStart || strokes[0].freeEnd).toBe(false);
  });

  it('途切れた線の端を、向きの先にある線へつなぐ', () => {
    const w = 60, h = 60;
    const line = (x0: number, x1: number, y: number, free: boolean): Stroke => {
      const pts: [number, number][] = [];
      for (let x = x0; x <= x1; x++) pts.push([x, y]);
      return { pts, freeStart: free, freeEnd: free };
    };
    // 横線の右端の 8px 先に縦線がある
    const a = line(5, 30, 30, true);
    const b: Stroke = { pts: Array.from({ length: 40 }, (_, k) => [38, 10 + k] as [number, number]), freeStart: false, freeEnd: false };
    const out = closeGaps([a, b], w, h, 12);
    expect(out).toHaveLength(3);
    expect(out[2].pts[1][0]).toBe(38);
    // 遠すぎる線にはつながない
    expect(closeGaps([line(5, 30, 30, true), b], w, h, 5)).toHaveLength(2);
  });

  it('細い線の短い枝（口の端など）はヒゲとして消さない', () => {
    const w = 60, h = 40;
    const m = new Uint8Array(w * h);
    for (let x = 5; x < 55; x++) m[20 * w + x] = 1; // 横線
    for (let y = 8; y < 20; y++) m[y * w + 30] = 1; // 12px の枝
    pruneSpurs(m, w, h, 30, () => 1 * 2 + 3); // 線の太さの半分が 1px のところ
    expect(m[10 * w + 30]).toBe(1);
    pruneSpurs(m, w, h, 30); // 上限だけだと消える（今までの動き）
    expect(m[10 * w + 30]).toBe(0);
  });

  it('細線化で短くなった線の端を、元の線の長さまで伸ばす', () => {
    const w = 40, h = 20;
    const mask = new Uint8Array(w * h);
    for (let y = 8; y <= 12; y++) for (let x = 5; x <= 34; x++) mask[y * w + x] = 1;
    const pts: [number, number][] = [];
    for (let x = 8; x <= 31; x++) pts.push([x, 10]);
    const s: Stroke = { pts, freeStart: true, freeEnd: true };
    extendFreeEnds([s], mask, w, h, 10);
    expect(s.pts[0][0]).toBe(5);
    expect(s.pts[s.pts.length - 1][0]).toBe(34);
  });

  it('口のような短い線が、すぐそばの輪郭線とくっついて消えない', () => {
    const w = 400, h = 300;
    // 顔の輪郭（太め）と、その内側すぐ近くの短い口の線
    const img = makeImage(w, h, (x, y) => {
      if (y >= 200 && y < 205 && x > 60 && x < 340) return [0, 0, 0];
      if (y >= 190 && y < 192 && x > 185 && x < 215) return [0, 0, 0];
      return [255, 255, 255];
    });
    const out = renderLineArt(computeEdgeMaps(img, w, h, 2), { thickness: 2, detail: 7 });
    let mouth = false;
    for (let y = 186; y <= 192; y++) if (isBlack(out, w, 190, y) || isBlack(out, w, 210, y)) mouth = true;
    expect(mouth).toBe(true);
  });

  it('とても薄い短い線（小さく描かれた口）も、ほかの線とつながっていなくても残す', () => {
    const w = 800, h = 600;
    // 肌色の上に、うすい色の短い口の線だけがぽつんとある（拡大した画像を想定して sourceScale 2.5）
    // 同じくらいの濃さの丸いぼんやりした影は、線ではないので出さない
    const img = makeImage(w, h, (x, y) => {
      if (y >= 300 && y < 304 && x >= 380 && x < 420) return [200, 150, 135];
      const d = Math.hypot(x - 600, y - 300);
      if (d < 8) return [200, 150, 135];
      return [250, 222, 205];
    });
    const out = renderLineArt(computeEdgeMaps(img, w, h, 2.5), { thickness: 3, detail: 5, centerLine: true });
    let mouth = 0;
    for (let y = 290; y <= 314; y++) for (let x = 370; x <= 430; x++) if (isBlack(out, w, x, y)) mouth++;
    expect(mouth).toBeGreaterThan(30);
    let blob = 0;
    for (let y = 285; y <= 315; y++) for (let x = 585; x <= 615; x++) if (isBlack(out, w, x, y)) blob++;
    expect(blob).toBe(0);
  });

  it('明るさではあまり暗くない色の細い線（肌の上の茶色い線）も拾う（色ごとのブラックトップハット）', () => {
    const w = 400, h = 300;
    const img = makeImage(w, h, (x, y) => (y >= 149 && y < 152 && x >= 100 && x < 300 ? [225, 150, 90] : [250, 220, 200]));
    const out = renderLineArt(computeEdgeMaps(img, w, h), { thickness: 3, detail: 5, centerLine: true });
    let hit = 0;
    for (let x = 120; x < 280; x += 10) {
      let col = false;
      for (let y = 144; y <= 157; y++) if (isBlack(out, w, x, y)) col = true;
      if (col) hit++;
    }
    expect(hit).toBeGreaterThanOrEqual(14);
  });

  it('黒い服のグラデーション（茶色→黒）は 1 つの面にし、黒い服と濃い色の髪の境目は残す', () => {
    const w = 600, h = 600;
    // 左: 上が茶色、下が黒へなめらかに変わる黒い服。右: 黒い服と、となりに濃い青緑の髪（くっきりした境目）
    const img = makeImage(w, h, (x, y) => {
      if (x >= 60 && x < 280 && y >= 60 && y < 540) {
        const t = Math.min(1, Math.max(0, (y - 120) / 300));
        return [Math.round(110 - 95 * t), Math.round(70 - 58 * t), Math.round(45 - 33 * t)];
      }
      if (x >= 330 && x < 540 && y >= 60 && y < 540) return y < 300 ? [20, 60, 70] : [14, 14, 16];
      return [255, 255, 255];
    });
    const out = renderLineArt(computeEdgeMaps(img, w, h, 2), { thickness: 3, detail: 5, centerLine: true });
    // 左の服の中（縁から離れたところ）には線がない
    let inside = 0;
    for (let y = 100; y < 500; y++) for (let x = 100; x < 240; x++) if (isBlack(out, w, x, y)) inside++;
    expect(inside).toBe(0);
    // 右の髪と服の境目（y = 300 あたり）には線がある
    let hit = 0;
    for (let x = 360; x < 510; x += 10) {
      let col = false;
      for (let y = 292; y <= 308; y++) if (isBlack(out, w, x, y)) col = true;
      if (col) hit++;
    }
    expect(hit).toBeGreaterThanOrEqual(13);
  });

  it('目の黒いところのような太い黒い面は、中心線ではなくふちをなぞる（白い光も残る）', () => {
    const w = 600, h = 600;
    // 肌色の上に、黒いだ円の目と白い光。拡大した画像を想定して sourceScale 4
    const img = makeImage(w, h, (x, y) => {
      const e = ((x - 300) / 32) ** 2 + ((y - 300) / 60) ** 2;
      const hl = ((x - 296) / 12) ** 2 + ((y - 275) / 20) ** 2;
      if (hl < 1) return [255, 255, 255];
      if (e < 1) return [20, 30, 40];
      return [240, 180, 130];
    });
    const out = renderLineArt(computeEdgeMaps(img, w, h, 4), { thickness: 3, detail: 5, centerLine: true });
    // 目のふち（左右）に線がある
    const near = (x0: number, y0: number) => {
      for (let y = y0 - 8; y <= y0 + 8; y++) for (let x = x0 - 8; x <= x0 + 8; x++) if (isBlack(out, w, x, y)) return true;
      return false;
    };
    expect(near(268, 300)).toBe(true);
    expect(near(332, 300)).toBe(true);
    // 白い光のふちにも線がある
    expect(near(296, 255)).toBe(true);
    // 黒い面の中（ふちから離れたところ）は塗りつぶさず、中心線も引かない
    let inner = 0;
    for (let y = 312; y <= 340; y++) for (let x = 290; x <= 310; x++) if (isBlack(out, w, x, y)) inner++;
    expect(inner).toBe(0);
  });

  it('黒い瞳と濃い青の虹彩の目は、白い光の丸と、瞳と虹彩の境目の線が残る（塗り分けられる）', () => {
    const w = 600, h = 600;
    // 肌色の上に、黒いふち線で囲んだだ円の目。上は黒、下は濃い青、黒の中に白い光
    const img = makeImage(w, h, (x, y) => {
      const e = ((x - 300) / 40) ** 2 + ((y - 300) / 72) ** 2;
      const hl = ((x - 296) / 13) ** 2 + ((y - 268) / 22) ** 2;
      if (hl < 1) return [255, 255, 255];
      if (e < 0.8) return y > 315 ? [20, 95, 120] : [25, 30, 40];
      if (e < 1) return [30, 25, 25];
      return [240, 180, 130];
    });
    const out = renderLineArt(computeEdgeMaps(img, w, h, 4), { thickness: 3, detail: 5, centerLine: true });
    const near = (x0: number, y0: number, r = 6) => {
      for (let y = y0 - r; y <= y0 + r; y++) for (let x = x0 - r; x <= x0 + r; x++) if (isBlack(out, w, x, y)) return true;
      return false;
    };
    // 白い光は上下左右どこにも線があって、閉じた丸になる
    expect(near(296, 246)).toBe(true);
    expect(near(296, 290)).toBe(true);
    expect(near(283, 268)).toBe(true);
    expect(near(309, 268)).toBe(true);
    // 黒と濃い青のさかいめ（y = 315 あたり）には、目の左右をつなぐ線がある
    for (const x of [285, 300, 315]) expect(near(x, 315, 5)).toBe(true);
    // 境目の線は 1 本で、まっすぐに近い（上下にギザギザしない）
    for (const x of [285, 300, 315]) {
      let ys: number[] = [];
      for (let y = 300; y <= 330; y++) if (isBlack(out, w, x, y)) ys.push(y);
      expect(ys.length).toBeGreaterThan(0);
      expect(ys[ys.length - 1] - ys[0]).toBeLessThan(10);
    }
  });

  it('線の合流点が黒い塊にならない', () => {
    const w = 600, h = 600;
    // 太めの線が T 字に合流する（合流点は線より太くなる）
    const img = makeImage(w, h, (x, y) => {
      if (y >= 290 && y < 310 && x > 100 && x < 500) return [0, 0, 0];
      if (x >= 292 && x < 308 && y >= 300 && y < 500) return [0, 0, 0];
      return [255, 255, 255];
    });
    const out = renderLineArt(computeEdgeMaps(img, w, h, 4), { thickness: 3, detail: 5, centerLine: true });
    const ink = new Uint8Array(w * h);
    for (let i = 0; i < w * h; i++) ink[i] = out[i * 4] < 128 ? 0 : 1;
    // 黒いところの太さ（白からの距離の最大）が、ふつうの線の太さとほぼ同じ
    const d = distanceTransform(ink, w, h);
    let maxD = 0, lineD = 0;
    for (let i = 0; i < w * h; i++) if (d[i] > maxD) maxD = d[i];
    for (let x = 150; x < 250; x++) for (let y = 280; y <= 320; y++) lineD = Math.max(lineD, d[y * w + x]);
    expect(maxD).toBeLessThanOrEqual(lineD + 1.5);
  });
});
