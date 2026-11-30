import { describe, expect, it } from 'vitest';
import { ERASE, KEEP, RESTORE, composeColored, hasValue, paintDisc, paintSegment } from './touchup';

describe('手直しマスク', () => {
  it('円は内側だけを塗り、画像の外にはみ出さない', () => {
    const w = 10;
    const h = 10;
    const m = new Int8Array(w * h);
    const dirty = paintDisc(m, w, h, 0, 0, 2, ERASE);
    expect(dirty).toEqual({ x0: 0, y0: 0, x1: 3, y1: 3 });
    expect(m[0]).toBe(ERASE);
    expect(m[9 * w + 9]).toBe(KEEP);
  });

  it('速く動かしても線の途中が途切れない', () => {
    const w = 100;
    const h = 5;
    const m = new Int8Array(w * h);
    paintSegment(m, w, h, 2, 2.5, 97, 2.5, 1.5, RESTORE);
    for (let x = 2; x <= 97; x++) expect(m[2 * w + x]).toBe(RESTORE);
    expect(hasValue(m, ERASE)).toBe(false);
  });

  it('消した所は白、ふやした所は細かい線画の線が足される', () => {
    const w = 3;
    const gray = (v: number[]) => new Uint8ClampedArray(v.flatMap((g) => [g, g, g, 255]));
    const base = gray([0, 255, 255]);
    const detail = gray([0, 0, 255]);
    const mask = Int8Array.from([ERASE, RESTORE, KEEP]);
    const out = new Uint8ClampedArray(w * 4);
    composeColored(base, detail, mask, w, { x0: 0, y0: 0, x1: 3, y1: 1 }, [255, 0, 0], out);
    expect([...out.slice(0, 4)]).toEqual([255, 255, 255, 255]); // 消した
    expect([...out.slice(4, 8)]).toEqual([255, 0, 0, 255]); // ふやした線（赤）
    expect([...out.slice(8, 12)]).toEqual([255, 255, 255, 255]); // そのまま
  });
});
