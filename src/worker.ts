// 画面が固まらないよう、線画化は Web Worker で行う
import { computeEdgeMaps, renderLineArt, renderRestoreLayer, type EdgeMaps, type LineArtParams, type LineVector } from './lineart';

export type WorkerRequest =
  | { type: 'load'; id: number; width: number; height: number; pixels: ArrayBuffer; sourceScale: number }
  | { type: 'render'; id: number; params: LineArtParams; withDetail: boolean };

export type WorkerResponse =
  | { type: 'loaded'; id: number }
  | { type: 'rendered'; id: number; width: number; height: number; pixels: ArrayBuffer; detailPixels?: ArrayBuffer; vector?: LineVector }
  | { type: 'error'; id: number; message: string };

let maps: EdgeMaps | null = null;
let restoreLayer: Uint8ClampedArray | null = null;

const post = (msg: WorkerResponse, transfer: Transferable[] = []) =>
  (self as unknown as Worker).postMessage(msg, transfer);

self.onmessage = (e: MessageEvent<WorkerRequest>) => {
  const msg = e.data;
  try {
    if (msg.type === 'load') {
      restoreLayer = null;
      maps = computeEdgeMaps(new Uint8ClampedArray(msg.pixels), msg.width, msg.height, msg.sourceScale);
      post({ type: 'loaded', id: msg.id });
    } else if (msg.type === 'render') {
      if (!maps) throw new Error('画像がまだ読み込まれていません');
      const vec: { out?: LineVector } = {};
      const out = renderLineArt(maps, msg.params, vec);
      // 「線をふやす」筆のために、元の絵の線も渡す（使う時だけ）
      // 元の絵の線の形そのもの（細かさ・太さに関係しないので、一度作ったら使い回す）
      let detail: Uint8ClampedArray | undefined;
      if (msg.withDetail) {
        restoreLayer ??= renderRestoreLayer(maps);
        detail = restoreLayer.slice();
      }
      const transfer = [out.buffer as ArrayBuffer];
      if (detail) transfer.push(detail.buffer as ArrayBuffer);
      post(
        {
          type: 'rendered',
          id: msg.id,
          width: maps.width,
          height: maps.height,
          pixels: out.buffer as ArrayBuffer,
          detailPixels: detail?.buffer as ArrayBuffer | undefined,
          // SVG 保存用の線の形（線のタッチを付けたもの）
          vector: vec.out,
        },
        transfer,
      );
    }
  } catch (err) {
    post({ type: 'error', id: msg.id, message: err instanceof Error ? err.message : String(err) });
  }
};
