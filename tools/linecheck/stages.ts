// 調べもの用: 1 枚の画像の一部分について、線画化の工程ごとの途中結果を横に並べた画像を作る。
//   npx vite-node tools/linecheck/stages.ts -- <お手本の id か画像ファイル> <設定 age3|age5|age8|max> <x0,y0,x1,y1（作業画像の座標）> <出力.png> [倍率]
import sharp from 'sharp';
import { readFileSync } from 'node:fs';
import { SCENES, sceneSvg } from './scenes';
import * as L from '../../src/lineart';

const args = process.argv.slice(2).filter((a) => a !== '--');
const [src, presetName, boxStr, out, zoomStr] = args;
const zoom = Number(zoomStr ?? 3);

async function load(): Promise<Buffer> {
  const scene = SCENES.find((s) => s.id === src);
  if (!scene) return readFileSync(src);
  let img = await sharp(Buffer.from(sceneSvg(scene))).png().toBuffer();
  if (scene.jpegQuality) img = await sharp(img).jpeg({ quality: scene.jpegQuality }).toBuffer();
  return img;
}

const img = await load();
const meta = await sharp(img).metadata();
const scale = Math.min(1600 / Math.max(meta.width!, meta.height!), 4);
const w = Math.round(meta.width! * scale), h = Math.round(meta.height! * scale);
const { data } = await sharp(img).flatten({ background: '#fff' }).resize(w, h, { fit: 'fill', kernel: 'lanczos3' }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
const rgba = new Uint8ClampedArray(data.buffer, data.byteOffset, data.length);
const params = presetName === 'max' ? { thickness: 6, detail: 10 } : L.PRESETS[presetName];
const maps = L.computeEdgeMaps(rgba, w, h, scale);
const stages: Record<string, Uint8Array> = {};
L.debugStages.sink = (k, m) => (stages[k] = m);
const fin = L.renderLineArt(maps, { ...params, centerLine: true });
L.debugStages.sink = undefined;
const th = L.thresholdsFor(params.detail);
const [x0, y0, x1, y1] = boxStr.split(',').map(Number);
const cw = x1 - x0, ch = y1 - y0;

type Px = (x: number, y: number) => [number, number, number];
const panels: { title: string; px: Px }[] = [
  { title: '1 元画像', px: (x, y) => { const i = (y * w + x) * 4; return [rgba[i], rgba[i + 1], rgba[i + 2]]; } },
  // 暗い線の強さ: しきい値以上 = 黒、弱い線（つながれば残る）= 灰
  { title: `2 暗い線 (強>${th.lineThreshold.toFixed(0)})`, px: (x, y) => { const v = maps.line[y * w + x]; const g = 255 - Math.min(255, (v / th.lineThreshold) * 160); return v > th.lineThreshold ? [0, 0, 0] : v > th.lineThreshold * 0.45 ? [g, g, 255] : [g, g, g]; } },
  { title: `3 色の境目 (強>${th.colorThreshold.toFixed(0)})`, px: (x, y) => { const v = maps.colorEdge[y * w + x]; const g = 255 - Math.min(255, (v / th.colorThreshold) * 160); return v > th.colorThreshold ? [0, 0, 0] : v > th.colorThreshold * 0.45 ? [g, g, 255] : [g, g, g]; } },
  { title: '4 白黒化直後', px: (x, y) => (stages.binary[y * w + x] ? [0, 0, 0] : [255, 255, 255]) },
  { title: '5a ゴミ取り後', px: (x, y) => (stages.cleaned[y * w + x] ? [0, 0, 0] : [255, 255, 255]) },
  { title: '5b 細線化後', px: (x, y) => (stages.skeleton?.[y * w + x] ? [0, 0, 0] : stages.cleaned[y * w + x] ? [215, 215, 215] : [255, 255, 255]) },
  { title: '5c 短いゴミ除去後', px: (x, y) => (stages.strokes?.[y * w + x] ? [0, 0, 0] : stages.skeleton?.[y * w + x] ? [230, 40, 40] : [255, 255, 255]) },
  { title: '6 描き直し後', px: (x, y) => { const v = fin[(y * w + x) * 4]; return [v, v, v]; } },
];
const pw = cw * zoom, ph = ch * zoom, gap = 8, lh = 36;
const W = panels.length * pw + (panels.length - 1) * gap;
const buf = Buffer.alloc(W * ph * 3, 136);
panels.forEach((p, k) => {
  for (let y = 0; y < ph; y++) for (let x = 0; x < pw; x++) {
    const c = p.px(x0 + Math.floor(x / zoom), y0 + Math.floor(y / zoom));
    const o = (y * W + k * (pw + gap) + x) * 3;
    buf[o] = c[0]; buf[o + 1] = c[1]; buf[o + 2] = c[2];
  }
});
const labels = panels.map((p, k) => `<text x="${k * (pw + gap) + 6}" y="25" font-size="18" font-family="WenQuanYi Zen Hei, sans-serif" fill="#fff">${p.title.replace(/</g, '&lt;').replace(/>/g, '&gt;')}</text>`).join('');
await sharp({ create: { width: W, height: ph + lh, channels: 3, background: '#333' } })
  .composite([
    { input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${lh}">${labels}</svg>`), top: 0, left: 0 },
    { input: await sharp(buf, { raw: { width: W, height: ph, channels: 3 } }).png().toBuffer(), top: lh, left: 0 },
  ])
  .png()
  .toFile(out);
console.log('saved', out, `${w}x${h} scale ${scale}`);
