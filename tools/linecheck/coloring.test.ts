// 「実際に塗り分けられるか」のテスト。
// お手本 small-faces（赤い背景の集合絵）の左から 2 人目（黒い前髪の子）を線画にし、
// 髪の内側からバケツ塗り（4 近傍の塗りつぶし）をして、
//   - 髪の大部分が塗れる（髪が黒くつぶれたり、細かく区切られたりしていない）
//   - 額（前髪の下の肌）には色がもれない（前髪と額の境目の線が切れていない）
// ことを確かめる。座標を使うのはこのテストの確かめ方だけで、線画化の処理はどの画像にも同じものを使う。
import sharp from 'sharp';
import { beforeAll, describe, expect, it } from 'vitest';
import { SCENES, sceneSvg } from './scenes';
import { computeEdgeMaps, distanceTransform, PRESETS, renderLineArt, type EdgeMaps } from '../../src/lineart';

const scene = SCENES.find((s) => s.id === 'small-faces')!;
// アプリ・線画チェックと同じ前処理（長辺 1600px、拡大は 4 倍まで）
const SCALE = Math.min(1600 / Math.max(scene.width, scene.height), 4);
const W = Math.round(scene.width * SCALE);
const H = Math.round(scene.height * SCALE);

// 左から 2 人目の顔（scenes.ts の smallFaces と同じ式）
const CX = 130 + 1 * 260;
const CY = 200;
const hairPath = `M${CX - 72} ${CY + 10} C${CX - 80} ${CY - 90} ${CX + 80} ${CY - 110} ${CX + 72} ${CY + 10} L${CX + 50} ${CY - 30} L${CX + 20} ${CY - 15} L${CX} ${CY - 40} L${CX - 25} ${CY - 15} L${CX - 50} ${CY - 30} Z`;

/** SVG の図形を、作業用画像と同じ大きさの白黒（1 = 図形の中）にする */
async function shapeMask(body: string): Promise<Uint8Array> {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${scene.viewW} ${scene.viewH}"><rect width="100%" height="100%" fill="#fff"/>${body}</svg>`;
  const { data } = await sharp(Buffer.from(svg)).flatten({ background: '#fff' }).raw().toBuffer({ resolveWithObject: true });
  const m = new Uint8Array(W * H);
  for (let i = 0; i < m.length; i++) m[i] = data[i * 3] < 128 ? 1 : 0;
  return m;
}

/** 4 近傍のバケツ塗り。白（0）の画素だけを塗る */
function floodFill(ink: Uint8Array, seed: number): Uint8Array {
  const filled = new Uint8Array(ink.length);
  const stack = [seed];
  filled[seed] = 1;
  while (stack.length) {
    const i = stack.pop()!;
    const x = i % W;
    for (const j of [i - W, i + W, x > 0 ? i - 1 : -1, x < W - 1 ? i + 1 : -1]) {
      if (j < 0 || j >= ink.length || filled[j] || ink[j]) continue;
      filled[j] = 1;
      stack.push(j);
    }
  }
  return filled;
}

let maps: EdgeMaps;
let hair: Uint8Array;
let forehead: Uint8Array;
let hairNear: Uint8Array;

beforeAll(async () => {
  let img = await sharp(Buffer.from(sceneSvg(scene))).png().toBuffer();
  if (scene.jpegQuality) img = await sharp(img).jpeg({ quality: scene.jpegQuality }).toBuffer();
  const { data } = await sharp(img).flatten({ background: '#fff' }).resize(W, H, { fit: 'fill', kernel: 'lanczos3' }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  maps = computeEdgeMaps(new Uint8ClampedArray(data.buffer, data.byteOffset, data.length), W, H, SCALE);

  hair = await shapeMask(`<path d="${hairPath}" fill="#000"/>`);
  // 額: 顔の楕円のうち、前髪より下で目より上（肌の部分）
  const face = await shapeMask(`<ellipse cx="${CX}" cy="${CY}" rx="62" ry="76" fill="#000"/>`);
  // 髪の形から 8px 以内（線の位置と太さのぶんのずれを許す範囲）
  const d = distanceTransform(hair, W, H);
  hairNear = new Uint8Array(W * H);
  for (let i = 0; i < d.length; i++) if (d[i] <= 8) hairNear[i] = 1;
  // 額: 顔の楕円のうち、前髪の縁から 8px より離れていて、目より上の肌の部分
  const eyeTop = Math.round(CY * (H / scene.viewH));
  forehead = new Uint8Array(W * H);
  for (let i = 0; i < forehead.length; i++) if (face[i] && !hairNear[i] && Math.floor(i / W) < eyeTop) forehead[i] = 1;
}, 60_000);

describe('塗り分けられるか（small-faces 左から 2 人目の黒い前髪）', () => {
  for (const preset of ['age3', 'age5', 'age8'] as const) {
    it(`${PRESETS[preset].label}: 髪の内側から塗ると髪が塗れて、額にはもれない`, () => {
      const out = renderLineArt(maps, { ...PRESETS[preset], centerLine: true });
      const ink = new Uint8Array(W * H);
      for (let i = 0; i < ink.length; i++) ink[i] = out[i * 4] < 128 ? 1 : 0;

      // 髪の内側（縁から 12px 以上内側）で、白く残っている画素のうち髪の中心にいちばん近いところから塗る
      const inside = distanceTransform(Uint8Array.from(hair, (v) => 1 - v), W, H);
      let hairArea = 0, sx = 0, sy = 0;
      for (let i = 0; i < hair.length; i++) if (hair[i]) { hairArea++; sx += i % W; sy += Math.floor(i / W); }
      const cx = sx / hairArea, cy = sy / hairArea;
      let seed = -1, best = Infinity;
      for (let i = 0; i < hair.length; i++) {
        if (!hair[i] || inside[i] < 12 || ink[i]) continue;
        const dd = (i % W - cx) ** 2 + (Math.floor(i / W) - cy) ** 2;
        if (dd < best) { best = dd; seed = i; }
      }
      // 髪が黒くつぶれていたら塗り始める場所がない
      expect(seed, '髪の内側に白いところがない（黒くつぶれている）').toBeGreaterThanOrEqual(0);

      const filled = floodFill(ink, seed);
      let inHair = 0, inForehead = 0, total = 0, outside = 0;
      for (let i = 0; i < filled.length; i++) {
        if (!filled[i]) continue;
        total++;
        if (hair[i]) inHair++;
        if (forehead[i]) inForehead++;
        if (!hairNear[i]) outside++;
      }
      // 髪の大部分が 1 回で塗れる（黒くつぶれたり、細かく区切られたりしていない）
      expect(inHair / hairArea, '髪のうち塗れた割合').toBeGreaterThan(0.6);
      // 額にも背景にももれない
      expect(inForehead, '額にもれた画素数').toBe(0);
      expect(outside / total, '髪の外にもれた割合').toBeLessThan(0.02);
    });
  }
});
