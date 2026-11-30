// 拡大画面での手直し（消しゴム・線をふやす筆）
//
// 手で直した所は「直しマスク」として、線画と同じ大きさで持っておく。
// スライダーを動かして線画を作り直しても、マスクを重ね直すだけなので直した所は消えない。
//   0  = 自動のまま
//   -1 = 消した所（白にする）
//   1  = 線をふやした所（なぞり直す前の、元の絵の線の形をそのまま足す）

export const KEEP = 0;
export const ERASE = -1;
export const RESTORE = 1;

export interface DirtyRect {
  x0: number;
  y0: number;
  x1: number; // 含まない
  y1: number; // 含まない
}

/** 円を塗る。変わった範囲を返す */
export function paintDisc(
  mask: Int8Array,
  w: number,
  h: number,
  cx: number,
  cy: number,
  r: number,
  value: number,
): DirtyRect | null {
  const x0 = Math.max(0, Math.floor(cx - r));
  const y0 = Math.max(0, Math.floor(cy - r));
  const x1 = Math.min(w, Math.ceil(cx + r) + 1);
  const y1 = Math.min(h, Math.ceil(cy + r) + 1);
  if (x0 >= x1 || y0 >= y1) return null;
  const r2 = r * r;
  for (let y = y0; y < y1; y++) {
    const dy = y + 0.5 - cy;
    for (let x = x0; x < x1; x++) {
      const dx = x + 0.5 - cx;
      if (dx * dx + dy * dy <= r2) mask[y * w + x] = value;
    }
  }
  return { x0, y0, x1, y1 };
}

/** 2点の間を、すき間ができないように円を並べて塗る */
export function paintSegment(
  mask: Int8Array,
  w: number,
  h: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  r: number,
  value: number,
): DirtyRect | null {
  const len = Math.hypot(bx - ax, by - ay);
  const steps = Math.max(1, Math.ceil(len / Math.max(0.5, r / 2)));
  let dirty: DirtyRect | null = null;
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    dirty = unionRect(dirty, paintDisc(mask, w, h, ax + (bx - ax) * t, ay + (by - ay) * t, r, value));
  }
  return dirty;
}

export function unionRect(a: DirtyRect | null, b: DirtyRect | null): DirtyRect | null {
  if (!a) return b;
  if (!b) return a;
  return {
    x0: Math.min(a.x0, b.x0),
    y0: Math.min(a.y0, b.y0),
    x1: Math.max(a.x1, b.x1),
    y1: Math.max(a.y1, b.y1),
  };
}

export function hasValue(mask: Int8Array, value: number): boolean {
  for (let i = 0; i < mask.length; i++) if (mask[i] === value) return true;
  return false;
}

/**
 * 線画（白黒、RGBA の R を使う）に直しマスクを重ね、線の色を付けて out（RGBA）に書く。
 * detail が無いときは、ふやした所も自動の線画のまま。
 */
export function composeColored(
  base: Uint8ClampedArray,
  detail: Uint8ClampedArray | null,
  mask: Int8Array | null,
  w: number,
  rect: DirtyRect,
  color: [number, number, number],
  out: Uint8ClampedArray,
): void {
  const [cr, cg, cb] = color;
  for (let y = rect.y0; y < rect.y1; y++) {
    for (let x = rect.x0; x < rect.x1; x++) {
      const p = y * w + x;
      const i = p * 4;
      let v = base[i];
      const m = mask ? mask[p] : KEEP;
      if (m === ERASE) v = 255;
      else if (m === RESTORE && detail) v = Math.min(v, detail[i]);
      const ink = 1 - v / 255; // 0 = 白、1 = 線
      out[i] = 255 - (255 - cr) * ink;
      out[i + 1] = 255 - (255 - cg) * ink;
      out[i + 2] = 255 - (255 - cb) * ink;
      out[i + 3] = 255;
    }
  }
}
