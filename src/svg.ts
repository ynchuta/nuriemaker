// 線画を SVG（拡大しても線がガタガタにならない形式）にする
import type { LineVector } from './lineart';
import { ERASE, RESTORE } from './touchup';

const f = (v: number) => (Math.round(v * 10) / 10).toString();

/** 白黒の画素（true = 塗る）を、横に並んだ長方形の集まりの path にする */
function runsPath(w: number, h: number, on: (i: number) => boolean): string {
  const parts: string[] = [];
  for (let y = 0; y < h; y++) {
    let x = 0;
    while (x < w) {
      if (!on(y * w + x)) { x++; continue; }
      const x0 = x;
      while (x < w && on(y * w + x)) x++;
      parts.push(`M${x0} ${y}h${x - x0}v1h${x0 - x}z`);
    }
  }
  return parts.join('');
}

/**
 * 太さ付きの線を path にする。太さがほぼ同じ間は 1 本の path（丸い端・丸い角）にまとめ、
 * 太さが変わる所（端を細くする所、手書き風のゆらぎ）は短く区切って、それぞれの太さで描く。
 */
function strokePaths(v: LineVector): string[] {
  const groups = new Map<string, string[]>();
  const add = (width: number, d: string) => {
    const key = f(width);
    let g = groups.get(key);
    if (!g) groups.set(key, (g = []));
    g.push(d);
  };
  for (const s of v.strokes) {
    const n = s.pts.length;
    if (n === 0) continue;
    if (n === 1) { add(s.r[0] * 2, `M${f(s.pts[0][0])} ${f(s.pts[0][1])}h0`); continue; }
    let start = 0;
    while (start < n - 1) {
      const r0 = s.r[start];
      let end = start + 1;
      // 太さの差が 0.15px 以内なら同じ path にまとめる
      while (end < n - 1 && Math.abs(s.r[end + 1] - r0) <= 0.15) end++;
      let rs = 0;
      for (let k = start; k <= end; k++) rs += s.r[k];
      const d = 'M' + s.pts.slice(start, end + 1).map((p) => `${f(p[0])} ${f(p[1])}`).join('L');
      add((rs / (end - start + 1)) * 2, d);
      start = end;
    }
  }
  return [...groups].map(([width, ds]) => `<path stroke-width="${width}" d="${ds.join('')}"/>`);
}

export interface SvgInput {
  vector: LineVector | null;
  /** 画面に出している白黒の線画（RGBA。線 = 暗い）。線の形がないとき・手直しの所に使う */
  pixels: Uint8ClampedArray;
  /** 拡大画面で手直しした所 */
  editMask: Int8Array | null;
  /** 「線をふやす」筆で足す、元の絵の線（RGBA） */
  detail: Uint8ClampedArray | null;
  lineColor: [number, number, number];
}

export function buildSvg(w: number, h: number, input: SvgInput): string {
  const { vector, pixels, editMask, detail } = input;
  const color = '#' + input.lineColor.map((c) => c.toString(16).padStart(2, '0')).join('');
  const dark = (img: Uint8ClampedArray, i: number) => img[i * 4] < 128;
  const out: string[] = [];
  out.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">`);
  out.push(`<rect width="${w}" height="${h}" fill="#fff"/>`);
  const crayon = vector?.touch === 'crayon';
  if (crayon) {
    // クレヨン風のざらつき（線の縁を少し欠けさせる）
    out.push(
      '<defs><filter id="crayon" x="-5%" y="-5%" width="110%" height="110%">' +
        '<feTurbulence type="fractalNoise" baseFrequency="0.9" numOctaves="2" seed="7" result="n"/>' +
        '<feColorMatrix in="n" type="matrix" values="0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 -1.2 1.5" result="a"/>' +
        '<feComposite in="SourceGraphic" in2="a" operator="in"/>' +
        '</filter></defs>',
    );
  }
  if (vector && vector.width === w && vector.height === h) {
    out.push(`<g fill="none" stroke="${color}" stroke-linecap="round" stroke-linejoin="round"${crayon ? ' filter="url(#crayon)"' : ''}>`);
    out.push(...strokePaths(vector));
    out.push('</g>');
    if (vector.fill) {
      const fill = vector.fill;
      out.push(`<path fill="${color}" d="${runsPath(w, h, (i) => fill[i] >= 0.5)}"/>`);
    }
  } else {
    // 線の形がない（なぞり直さない設定）ときは、画素のまま長方形で描く
    out.push(`<path fill="${color}" d="${runsPath(w, h, (i) => dark(pixels, i))}"/>`);
  }
  if (editMask) {
    // 手直し: 消した所は白で上から塗り、ふやした所は元の絵の線を足す
    const erased = runsPath(w, h, (i) => editMask[i] === ERASE);
    if (erased) out.push(`<path fill="#fff" d="${erased}"/>`);
    if (detail) {
      const restored = runsPath(w, h, (i) => editMask[i] === RESTORE && dark(detail, i));
      if (restored) out.push(`<path fill="${color}" d="${restored}"/>`);
    }
  }
  out.push('</svg>');
  return out.join('\n');
}
