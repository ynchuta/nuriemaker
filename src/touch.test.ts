import { describe, expect, it } from 'vitest';
import { computeEdgeMaps, renderLineArt, type LineVector } from './lineart';
import { LINE_TOUCHES } from './strokes';
import { buildSvg } from './svg';

function makeImage(w: number, h: number, paint: (x: number, y: number) => [number, number, number]) {
  const px = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const [r, g, b] = paint(x, y);
    px.set([r, g, b, 255], (y * w + x) * 4);
  }
  return px;
}

/** (sx, sy) から白い所を塗って、塗れた画素数を返す（線 = 濃さ 50% 以上は壁） */
function flood(out: Uint8ClampedArray, w: number, h: number, sx: number, sy: number) {
  const seen = new Uint8Array(w * h);
  const st = [sy * w + sx];
  seen[st[0]] = 1;
  let cnt = 0;
  while (st.length) {
    const i = st.pop()!;
    cnt++;
    const x = i % w, y = (i / w) | 0;
    for (const [nx, ny] of [[x + 1, y], [x - 1, y], [x, y + 1], [x, y - 1]]) {
      if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
      const j = ny * w + nx;
      if (seen[j] || out[j * 4] < 128) continue;
      seen[j] = 1;
      st.push(j);
    }
  }
  return cnt;
}

// 円と、その中を横切る線（線どうしがつながる所がある絵）
const w = 500, h = 500;
const img = makeImage(w, h, (x, y) => {
  const d = Math.hypot(x - 250, y - 250);
  if (Math.abs(d - 160) < 3) return [0, 0, 0];
  if (Math.abs(y - 250) < 3 && d < 160) return [0, 0, 0];
  return [255, 255, 255];
});
const maps = computeEdgeMaps(img, w, h, 1);

describe('線のタッチ', () => {
  for (const touch of LINE_TOUCHES) {
    it(`${touch}: 線がつながったままで、塗り分けがもれない`, () => {
      const out = renderLineArt(maps, { thickness: 3, detail: 5, centerLine: true, touch });
      const upper = flood(out, w, h, 250, 170);
      const lower = flood(out, w, h, 250, 330);
      // 上半分・下半分はそれぞれ半円くらいの広さで、外（約 17 万画素）にはもれない
      expect(upper).toBeGreaterThan(25000);
      expect(upper).toBeLessThan(45000);
      expect(lower).toBeGreaterThan(25000);
      expect(lower).toBeLessThan(45000);
    });
  }

  it('手書き風は、すっきりと少しだけ違う線になる', () => {
    const a = renderLineArt(maps, { thickness: 3, detail: 5, centerLine: true, touch: 'clean' });
    const b = renderLineArt(maps, { thickness: 3, detail: 5, centerLine: true, touch: 'hand' });
    let diff = 0;
    for (let i = 0; i < w * h; i++) if ((a[i * 4] < 128) !== (b[i * 4] < 128)) diff++;
    expect(diff).toBeGreaterThan(200);
  });
});

describe('SVG 保存', () => {
  it('線の形を path として書き出す（手直しも反映）', () => {
    const vec: { out?: LineVector } = {};
    const out = renderLineArt(maps, { thickness: 3, detail: 5, centerLine: true, touch: 'pen' }, vec);
    expect(vec.out).toBeDefined();
    expect(vec.out!.strokes.length).toBeGreaterThan(0);
    const edit = new Int8Array(w * h);
    for (let x = 10; x < 20; x++) edit[10 * w + x] = -1;
    const svg = buildSvg(w, h, { vector: vec.out!, pixels: out, editMask: edit, detail: null, lineColor: [30, 95, 214] });
    expect(svg.startsWith('<svg')).toBe(true);
    expect(svg).toContain('viewBox="0 0 500 500"');
    expect(svg).toContain('stroke="#1e5fd6"');
    expect(svg).toContain('<path stroke-width=');
    expect(svg).toContain('fill="#fff" d="M10 10h10v1h-10z"');
    expect(svg.trim().endsWith('</svg>')).toBe(true);
  });

  it('線の形がない（なぞり直さない）ときも、画素から書き出せる', () => {
    const out = renderLineArt(maps, { thickness: 3, detail: 5, centerLine: false });
    const svg = buildSvg(w, h, { vector: null, pixels: out, editMask: null, detail: null, lineColor: [0, 0, 0] });
    expect(svg).toMatch(/<path fill="#000000" d="M\d+ \d+h\d+/);
  });
});
