import './style.css';
import { PRESETS, type LineArtParams, type LineVector } from './lineart';
import type { LineTouch } from './strokes';
import { buildSvg } from './svg';
import type { WorkerRequest, WorkerResponse } from './worker';
import { ERASE, RESTORE, composeColored, hasValue, paintSegment, type DirtyRect } from './touchup';

/** 線画化するときの長辺の大きさ（px）。A4 に印刷して約 150dpi */
const WORK_SIZE = 1600;
/** 小さい画像を拡大する上限倍率 */
const MAX_UPSCALE = 4;

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const startSection = $<HTMLElement>('start');
const editorSection = $<HTMLElement>('editor');
const cropSection = $<HTMLElement>('crop');
const pasteBox = $<HTMLDivElement>('paste-box');
const fileInput = $<HTMLInputElement>('file-input');
const clipboardBtn = $<HTMLButtonElement>('clipboard-btn');
const startMessage = $<HTMLParagraphElement>('start-message');
const editorMessage = $<HTMLParagraphElement>('editor-message');
const sheet = $<HTMLDivElement>('sheet');
const resultCanvas = $<HTMLCanvasElement>('result-canvas');
const originalCanvas = $<HTMLCanvasElement>('original-canvas');
const busy = $<HTMLDivElement>('busy');
const busyText = busy.querySelector<HTMLSpanElement>('.busy-text')!;
const compareBtn = $<HTMLButtonElement>('compare-btn');
const thicknessInput = $<HTMLInputElement>('thickness');
const detailInput = $<HTMLInputElement>('detail');
const thicknessOut = $<HTMLOutputElement>('thickness-out');
const detailOut = $<HTMLOutputElement>('detail-out');
const centerLineInput = $<HTMLInputElement>('center-line');
const printBtn = $<HTMLButtonElement>('print-btn');
const saveBtn = $<HTMLButtonElement>('save-btn');
const svgBtn = $<HTMLButtonElement>('svg-btn');
/** SVG 保存用の線の形（なぞり直したときだけ） */
let lastVector: LineVector | null = null;
/** 線のタッチ */
let lineTouch: LineTouch = 'clean';
const cropBtn = $<HTMLButtonElement>('crop-btn');
const resetBtn = $<HTMLButtonElement>('reset-btn');
const cropCanvas = $<HTMLCanvasElement>('crop-canvas');
const cropApply = $<HTMLButtonElement>('crop-apply');
const cropFull = $<HTMLButtonElement>('crop-full');
const cropCancel = $<HTMLButtonElement>('crop-cancel');
const printImg = $<HTMLImageElement>('print-img');

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

let source: ImageBitmap | HTMLImageElement | null = null;
let sourceW = 0;
let sourceH = 0;
let crop: Rect | null = null;

// ---------------------------------------------------------------------------
// Worker とのやりとり（最新のリクエストだけを処理する）
// ---------------------------------------------------------------------------
const worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
let requestId = 0;
let loadedId = -1; // Worker に読み込ませた画像の id
let renderInFlight = false;
let renderPending = false;
let pendingLoadId = -1;

function currentParams(): LineArtParams {
  return {
    thickness: Number(thicknessInput.value),
    detail: Number(detailInput.value),
    centerLine: centerLineInput.checked,
    touch: lineTouch,
  };
}

function send(msg: WorkerRequest, transfer: Transferable[] = []) {
  worker.postMessage(msg, transfer);
}

function requestRender() {
  if (loadedId < 0 || pendingLoadId >= 0) {
    renderPending = true;
    return;
  }
  if (renderInFlight) {
    renderPending = true;
    return;
  }
  renderInFlight = true;
  renderPending = false;
  showBusy(lastResult !== null);
  send({ type: 'render', id: loadedId, params: currentParams(), withDetail: needDetail() });
}

/**
 * 処理中の表示。
 * すでに線画があるとき（スライダーを動かしている最中など）は、絵を隠さないよう
 * 角に小さく「なおしています」とだけ出す。
 */
function showBusy(soft: boolean) {
  busy.classList.toggle('soft', soft);
  busyText.textContent = soft ? 'なおしています…' : '線画にしています…';
  busy.hidden = false;
}

worker.onmessage = (e: MessageEvent<WorkerResponse>) => {
  const msg = e.data;
  if (msg.type === 'loaded') {
    if (msg.id !== pendingLoadId) return; // 古い画像
    loadedId = msg.id;
    pendingLoadId = -1;
    renderInFlight = false;
    requestRender();
  } else if (msg.type === 'rendered') {
    renderInFlight = false;
    if (msg.id === loadedId) {
      lastVector = msg.vector ?? null;
      drawResult(msg.width, msg.height, msg.pixels, msg.detailPixels);
    }
    if (renderPending || pendingLoadId >= 0) {
      if (pendingLoadId < 0) requestRender();
    } else {
      busy.hidden = true;
    }
  } else if (msg.type === 'error') {
    renderInFlight = false;
    busy.hidden = true;
    editorMessage.textContent = `うまく処理できませんでした（${msg.message}）`;
  }
};

worker.onerror = () => {
  busy.hidden = true;
  editorMessage.textContent = 'このブラウザでは処理できませんでした。別のブラウザでお試しください。';
};

// 線画の元データ（白黒）。線の色を変えるときは、これに色を付け直すだけで済む
let lastResult: { w: number; h: number; pixels: Uint8ClampedArray } | null = null;
/** 元の絵の線の形そのもの（「線をふやす」筆で使う。使うまでは作らない） */
let detailResult: Uint8ClampedArray | null = null;
/** 拡大画面で手直しした所（touchup.ts 参照）。画像や切り抜きを変えると消える */
let editMask: Int8Array | null = null;
/** 色を付けた結果（キャンバスに描く直前のもの） */
let colored: ImageData | null = null;

function drawResult(w: number, h: number, pixels: ArrayBuffer, detailPixels?: ArrayBuffer) {
  lastResult = { w, h, pixels: new Uint8ClampedArray(pixels) };
  detailResult = detailPixels ? new Uint8ClampedArray(detailPixels) : null;
  if (editMask && editMask.length !== w * h) resetEdits();
  paintResult();
  editorMessage.textContent = '';
}

/** 白黒の線画に手直しを重ね、選んだ線の色を付けてキャンバスに描く。rect を渡すとその範囲だけ */
function paintResult(rect?: DirtyRect | null) {
  if (!lastResult) return;
  const { w, h, pixels } = lastResult;
  const full = !rect || !colored || colored.width !== w || colored.height !== h;
  const r: DirtyRect = full ? { x0: 0, y0: 0, x1: w, y1: h } : rect!;
  if (full) colored = new ImageData(w, h);
  const img = colored!;
  composeColored(pixels, detailResult, editMask, w, r, lineColor, img.data);
  if (full) {
    resultCanvas.width = w;
    resultCanvas.height = h;
    resultCanvas.getContext('2d')!.putImageData(img, 0, 0);
  } else {
    resultCanvas.getContext('2d')!.putImageData(img, 0, 0, r.x0, r.y0, r.x1 - r.x0, r.y1 - r.y0);
  }
  if (!zoomOverlay.hidden) {
    if (full || zoomCanvas.width !== w || zoomCanvas.height !== h) refreshZoomImage();
    else zoomCanvas.getContext('2d')!.putImageData(img, 0, 0, r.x0, r.y0, r.x1 - r.x0, r.y1 - r.y0);
  }
}

// ---------------------------------------------------------------------------
// 線の色
// ---------------------------------------------------------------------------
let lineColor: [number, number, number] = [0, 0, 0];
document.querySelectorAll<HTMLButtonElement>('[data-line-color]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const hex = btn.dataset.lineColor!;
    lineColor = [1, 3, 5].map((k) => parseInt(hex.slice(k, k + 2), 16)) as [number, number, number];
    document.querySelectorAll('[data-line-color]').forEach((b) => b.setAttribute('aria-pressed', String(b === btn)));
    paintResult();
  });
});

// ---------------------------------------------------------------------------
// 拡大して確認
// ---------------------------------------------------------------------------
const zoomOverlay = $<HTMLDivElement>('zoom');
const zoomScroller = $<HTMLDivElement>('zoom-scroller');
const zoomCanvas = $<HTMLCanvasElement>('zoom-canvas');
const zoomLevelOut = $<HTMLSpanElement>('zoom-level');
const zoomHint = $<HTMLParagraphElement>('zoom-hint');
const undoBtn = $<HTMLButtonElement>('undo-btn');
const brushRing = $<HTMLDivElement>('brush-ring');
const touchupNote = $<HTMLParagraphElement>('touchup-note');
const ZOOM_MIN = 1;
const ZOOM_MAX = 16;
let zoom = 2;

type Tool = 'move' | 'erase' | 'restore';
let tool: Tool = 'move';
const TOOL_HINTS: Record<Tool, string> = {
  move: '指やマウスで動かせます。2本の指で広げると、もっと大きくなります',
  erase: 'いらない線を、指やマウスでこすって消します',
  restore: '線が足りない所をなぞると、元の絵の線が出てきます',
};

/** 「線をふやす」筆のために、元の絵の線も作る必要があるか */
function needDetail(): boolean {
  return tool === 'restore' || (editMask !== null && hasValue(editMask, RESTORE));
}

function refreshZoomImage() {
  if (!lastResult) return;
  zoomCanvas.width = resultCanvas.width;
  zoomCanvas.height = resultCanvas.height;
  zoomCanvas.getContext('2d')!.drawImage(resultCanvas, 0, 0);
}

/** 「1倍」= 画面にちょうど収まる大きさ（CSS px / 線画の px） */
function fitScale() {
  const fitW = zoomScroller.clientWidth - 16;
  const fitH = zoomScroller.clientHeight - 16;
  return Math.min(fitW / zoomCanvas.width, fitH / zoomCanvas.height);
}

/**
 * 拡大率を変える。絵の上の点 frac（0〜1）が、画面の点 at に来るようにスクロールする。
 * 省略したときは画面の真ん中を中心に拡大する。
 */
function setZoom(z: number, frac?: { x: number; y: number }, at?: { x: number; y: number }) {
  const box = zoomScroller.getBoundingClientRect();
  const center = { x: box.left + box.width / 2, y: box.top + box.height / 2 };
  const anchor = at ?? center;
  if (!frac) {
    const r0 = zoomCanvas.getBoundingClientRect();
    frac = { x: (anchor.x - r0.left) / r0.width, y: (anchor.y - r0.top) / r0.height };
  }
  zoom = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, z));
  zoomCanvas.style.width = `${Math.round(zoomCanvas.width * fitScale() * zoom)}px`;
  const r1 = zoomCanvas.getBoundingClientRect();
  zoomScroller.scrollLeft += r1.left + frac.x * r1.width - anchor.x;
  zoomScroller.scrollTop += r1.top + frac.y * r1.height - anchor.y;
  zoomLevelOut.textContent = `${zoom < 10 ? Math.round(zoom * 10) / 10 : Math.round(zoom)}ばい`;
}

function setTool(next: Tool) {
  tool = next;
  document.querySelectorAll<HTMLButtonElement>('[data-tool]').forEach((b) => {
    b.setAttribute('aria-pressed', String(b.dataset.tool === next));
  });
  zoomOverlay.dataset.tool = next;
  zoomHint.textContent = TOOL_HINTS[next];
  brushRing.hidden = true;
  // 線をふやす筆を選んだら、元の絵の線を先に作っておく
  if (next === 'restore' && !detailResult) requestRender();
}
document.querySelectorAll<HTMLButtonElement>('[data-tool]').forEach((b) => {
  b.addEventListener('click', () => setTool(b.dataset.tool as Tool));
});

$<HTMLButtonElement>('zoom-btn').addEventListener('click', () => {
  refreshZoomImage();
  zoomOverlay.hidden = false;
  document.body.classList.add('no-scroll');
  setTool('move');
  setZoom(2, { x: 0.5, y: 0.5 }); // 真ん中あたりから見せる
});
$<HTMLButtonElement>('zoom-in').addEventListener('click', () => setZoom(zoom * 1.5));
$<HTMLButtonElement>('zoom-out').addEventListener('click', () => setZoom(zoom / 1.5));
$<HTMLButtonElement>('zoom-close').addEventListener('click', () => {
  zoomOverlay.hidden = true;
  brushRing.hidden = true;
  document.body.classList.remove('no-scroll');
  if (tool === 'restore' && !needDetail()) {
    tool = 'move'; // 使わなかったなら、元の絵の線はもう作らない
  }
});
window.addEventListener('resize', () => {
  if (!zoomOverlay.hidden) setZoom(zoom);
});
// トラックパッドのピンチ（ctrl+ホイール）で拡大
zoomScroller.addEventListener(
  'wheel',
  (e) => {
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    setZoom(zoom * Math.exp(-e.deltaY * 0.01), undefined, { x: e.clientX, y: e.clientY });
  },
  { passive: false },
);

// --- 手直しの記録と「ひとつ戻す」 ---
const undoStack: Int8Array[] = [];
const UNDO_LIMIT = 30;

function resetEdits() {
  editMask = null;
  undoStack.length = 0;
  updateEditUi();
}

function updateEditUi() {
  undoBtn.disabled = undoStack.length === 0;
  touchupNote.hidden = !editMask || !(hasValue(editMask, ERASE) || hasValue(editMask, RESTORE));
}

undoBtn.addEventListener('click', () => {
  const prev = undoStack.pop();
  if (!prev) return;
  editMask = prev;
  paintResult();
  updateEditUi();
});

// --- 指・マウスの操作 ---
// 1本指: 「うごかす」なら動かす、消しゴム・筆なら塗る。2本指: 拡大縮小と移動
const pointers = new Map<number, { x: number; y: number }>();
type Gesture =
  | { kind: 'pan'; x: number; y: number; left: number; top: number }
  | { kind: 'draw'; last: { x: number; y: number } }
  | { kind: 'pinch'; frac: { x: number; y: number }; z0: number; d0: number };
let gesture: Gesture | null = null;

/** 筆の大きさ（画面上の半径 CSS px）。拡大しても画面上の大きさは同じ */
const brushCssRadius = (e: PointerEvent) => (e.pointerType === 'mouse' ? 10 : 16);

function toImage(clientX: number, clientY: number) {
  const r = zoomCanvas.getBoundingClientRect();
  return {
    x: ((clientX - r.left) / r.width) * zoomCanvas.width,
    y: ((clientY - r.top) / r.height) * zoomCanvas.height,
  };
}

function showRing(e: PointerEvent) {
  if (tool === 'move') return;
  const d = brushCssRadius(e) * 2;
  brushRing.style.width = brushRing.style.height = `${d}px`;
  brushRing.style.transform = `translate(${e.clientX - d / 2}px, ${e.clientY - d / 2}px)`;
  brushRing.hidden = false;
}

function strokeTo(e: PointerEvent, from: { x: number; y: number } | null) {
  if (!lastResult || !editMask) return;
  const { w, h } = lastResult;
  const p = toImage(e.clientX, e.clientY);
  const r = brushCssRadius(e) / (zoomCanvas.getBoundingClientRect().width / w);
  const value = tool === 'erase' ? ERASE : RESTORE;
  const a = from ?? p;
  const dirty = paintSegment(editMask, w, h, a.x, a.y, p.x, p.y, r, value);
  if (dirty) paintResult(dirty);
  if (gesture?.kind === 'draw') gesture.last = p;
}

function midpoint() {
  const [a, b] = [...pointers.values()];
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, d: Math.hypot(a.x - b.x, a.y - b.y) };
}

zoomScroller.addEventListener('pointerdown', (e) => {
  if (e.pointerType === 'mouse' && e.button !== 0) return;
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  zoomScroller.setPointerCapture(e.pointerId);
  if (pointers.size === 2) {
    // 2本目の指が来たら、描きかけの線は取り消して拡大縮小に切り替える
    if (gesture?.kind === 'draw') {
      editMask = undoStack.pop() ?? editMask;
      paintResult();
      updateEditUi();
    }
    const m = midpoint();
    const r = zoomCanvas.getBoundingClientRect();
    gesture = {
      kind: 'pinch',
      frac: { x: (m.x - r.left) / r.width, y: (m.y - r.top) / r.height },
      z0: zoom,
      d0: Math.max(1, m.d),
    };
    brushRing.hidden = true;
    return;
  }
  if (pointers.size > 2) return;
  if (tool === 'move' || !lastResult) {
    gesture = { kind: 'pan', x: e.clientX, y: e.clientY, left: zoomScroller.scrollLeft, top: zoomScroller.scrollTop };
    return;
  }
  const { w, h } = lastResult;
  if (!editMask) editMask = new Int8Array(w * h);
  undoStack.push(editMask.slice());
  if (undoStack.length > UNDO_LIMIT) undoStack.shift();
  gesture = { kind: 'draw', last: toImage(e.clientX, e.clientY) };
  strokeTo(e, null);
  showRing(e);
});

zoomScroller.addEventListener('pointermove', (e) => {
  if (e.pointerType === 'mouse' && !pointers.has(e.pointerId)) {
    // マウスは押していなくても、筆の大きさの丸を出しておく
    if (tool !== 'move' && e.target === zoomCanvas) showRing(e);
    else brushRing.hidden = true;
    return;
  }
  if (!pointers.has(e.pointerId)) return;
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (!gesture) return;
  if (gesture.kind === 'pan') {
    zoomScroller.scrollLeft = gesture.left - (e.clientX - gesture.x);
    zoomScroller.scrollTop = gesture.top - (e.clientY - gesture.y);
  } else if (gesture.kind === 'draw') {
    strokeTo(e, gesture.last);
    showRing(e);
  } else if (gesture.kind === 'pinch' && pointers.size >= 2) {
    const m = midpoint();
    setZoom((gesture.z0 * m.d) / gesture.d0, gesture.frac, m);
  }
});

const endPointer = (e: PointerEvent) => {
  if (!pointers.delete(e.pointerId)) return;
  if (gesture?.kind === 'draw') {
    updateEditUi();
    if (e.pointerType !== 'mouse') brushRing.hidden = true;
  }
  if (pointers.size === 0 || gesture?.kind === 'pinch') gesture = null;
};
// iPhone の Safari は touch-action: none だけでは中のスクロールや画面全体の拡大が起きることがあり、
// そうなると指で塗る操作が途中で打ち切られる（pointercancel）。指の動きは自前で扱うので、標準の動きを止める
zoomScroller.addEventListener('touchmove', (e) => e.preventDefault(), { passive: false });
zoomOverlay.addEventListener('gesturestart', (e) => e.preventDefault());
zoomScroller.addEventListener('pointerup', endPointer);
zoomScroller.addEventListener('pointercancel', endPointer);
zoomScroller.addEventListener('pointerleave', (e) => {
  if (e.pointerType === 'mouse' && !pointers.has(e.pointerId)) brushRing.hidden = true;
});

// ---------------------------------------------------------------------------
// 画像の読み込み
// ---------------------------------------------------------------------------
async function decodeImage(blob: Blob): Promise<ImageBitmap | HTMLImageElement> {
  // <img> で読むと、スマホ写真の向き（EXIF）が正しく反映される
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.decoding = 'async';
    img.src = url;
    await img.decode();
    return img;
  } catch {
    // 一部ブラウザは createImageBitmap の方が読める形式が多い
    return await createImageBitmap(blob);
  } finally {
    // decode 後は描画に URL が不要
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

async function loadBlob(blob: Blob) {
  startMessage.textContent = '';
  if (!blob.type.startsWith('image/') && blob.type !== '') {
    startMessage.textContent = '画像ファイルを選んでください。';
    return;
  }
  try {
    const img = await decodeImage(blob);
    const w = 'naturalWidth' in img ? img.naturalWidth : img.width;
    const h = 'naturalHeight' in img ? img.naturalHeight : img.height;
    if (!w || !h) throw new Error('empty');
    source = img;
    sourceW = w;
    sourceH = h;
    crop = null;
    showEditor();
    prepareAndSend();
  } catch {
    startMessage.textContent =
      'この画像は読み込めませんでした。スクショを撮って貼り付けるか、JPEG・PNG の画像でお試しください。';
  }
}

/** 切り抜き範囲を作業サイズに合わせて描き、Worker に送る */
function prepareAndSend() {
  if (!source) return;
  const r = crop ?? { x: 0, y: 0, w: sourceW, h: sourceH };
  const scale = Math.min(WORK_SIZE / Math.max(r.w, r.h), MAX_UPSCALE);
  const w = Math.max(1, Math.round(r.w * scale));
  const h = Math.max(1, Math.round(r.h * scale));

  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, w, h);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(source, r.x, r.y, r.w, r.h, 0, 0, w, h);
  const data = ctx.getImageData(0, 0, w, h);

  // 比較用の元画像
  originalCanvas.width = w;
  originalCanvas.height = h;
  originalCanvas.getContext('2d')!.drawImage(canvas, 0, 0);

  // 用紙の向きをプレビューに反映
  const landscape = w > h;
  sheet.classList.toggle('landscape', landscape);
  sheet.classList.toggle('portrait', !landscape);

  // 前の結果は消しておく
  resultCanvas.width = w;
  resultCanvas.height = h;
  const rctx = resultCanvas.getContext('2d')!;
  rctx.fillStyle = '#fff';
  rctx.fillRect(0, 0, w, h);

  const id = ++requestId;
  pendingLoadId = id;
  loadedId = -1;
  lastResult = null; // 前の画像の線画で色の塗り直しをしないように
  detailResult = null;
  resetEdits(); // 手直しは前の画像（切り抜き）の位置のものなので消す
  showBusy(false);
  send({ type: 'load', id, width: w, height: h, pixels: data.data.buffer as ArrayBuffer, sourceScale: scale }, [
    data.data.buffer as ArrayBuffer,
  ]);
}

function imageFromClipboardData(data: DataTransfer | null): File | null {
  if (!data) return null;
  for (const file of Array.from(data.files)) {
    if (file.type.startsWith('image/')) return file;
  }
  for (const item of Array.from(data.items)) {
    if (item.kind === 'file' && item.type.startsWith('image/')) {
      const f = item.getAsFile();
      if (f) return f;
    }
  }
  return null;
}

// 画面のどこで貼り付けても受け取る
document.addEventListener('paste', (e) => {
  const file = imageFromClipboardData(e.clipboardData);
  e.preventDefault();
  pasteBox.innerHTML = '';
  if (file) {
    void loadBlob(file);
    return;
  }
  const text = e.clipboardData?.getData('text/plain')?.trim() ?? '';
  const msg = /^https?:\/\//.test(text)
    ? 'URL からの読み込みは今後対応予定です。画像を長押し（PCは右クリック）して「コピー」してから貼り付けてください。'
    : 'コピーされているのが画像ではないようです。画像をコピーするか、スクショを撮ってから貼り付けてください。';
  (editorSection.hidden ? startMessage : editorMessage).textContent = msg;
});

// 貼り付け欄に文字などが入ってしまったら消す
pasteBox.addEventListener('input', () => {
  const img = pasteBox.querySelector('img');
  if (img && img.src.startsWith('data:')) {
    // 一部ブラウザは paste イベントでファイルを渡さず <img> を直接挿入する
    void fetch(img.src)
      .then((r) => r.blob())
      .then(loadBlob);
  }
  pasteBox.innerHTML = '';
});

// クリップボード API で読み取るボタン（対応ブラウザのみ表示）
if (navigator.clipboard && 'read' in navigator.clipboard) {
  clipboardBtn.hidden = false;
  clipboardBtn.addEventListener('click', async () => {
    startMessage.textContent = '';
    try {
      const items = await navigator.clipboard.read();
      for (const item of items) {
        const type = item.types.find((t) => t.startsWith('image/'));
        if (type) {
          await loadBlob(await item.getType(type));
          return;
        }
      }
      startMessage.textContent = 'コピーされている画像が見つかりませんでした。';
    } catch {
      startMessage.textContent = '貼り付けが許可されませんでした。上の枠を長押しして「ペースト」をお試しください。';
    }
  });
}

fileInput.addEventListener('change', () => {
  const file = fileInput.files?.[0];
  if (file) void loadBlob(file);
  fileInput.value = '';
});

// ドラッグ＆ドロップ
document.addEventListener('dragover', (e) => {
  e.preventDefault();
});
document.addEventListener('drop', (e) => {
  e.preventDefault();
  const file = imageFromClipboardData(e.dataTransfer);
  if (file) void loadBlob(file);
});

// ---------------------------------------------------------------------------
// 調整
// ---------------------------------------------------------------------------
function updateOutputs() {
  thicknessOut.textContent = thicknessInput.value;
  detailOut.textContent = detailInput.value;
  const p = currentParams();
  document.querySelectorAll<HTMLButtonElement>('[data-preset]').forEach((btn) => {
    const preset = PRESETS[btn.dataset.preset!];
    btn.classList.toggle('active', preset.thickness === p.thickness && preset.detail === p.detail);
  });
}

centerLineInput.addEventListener('change', requestRender);

document.querySelectorAll<HTMLButtonElement>('[data-touch]').forEach((btn) => {
  btn.addEventListener('click', () => {
    lineTouch = btn.dataset.touch as LineTouch;
    document.querySelectorAll<HTMLButtonElement>('[data-touch]').forEach((b) => {
      b.classList.toggle('active', b === btn);
      b.setAttribute('aria-pressed', String(b === btn));
    });
    requestRender();
  });
});

for (const input of [thicknessInput, detailInput]) {
  input.addEventListener('input', () => {
    updateOutputs();
    requestRender();
  });
}

document.querySelectorAll<HTMLButtonElement>('[data-preset]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const preset = PRESETS[btn.dataset.preset!];
    thicknessInput.value = String(preset.thickness);
    detailInput.value = String(preset.detail);
    updateOutputs();
    requestRender();
  });
});

// 押している間だけ元の絵を見せる
const showOriginal = (on: boolean) => {
  originalCanvas.hidden = !on;
};
compareBtn.addEventListener('pointerdown', (e) => {
  e.preventDefault();
  showOriginal(true);
});
for (const ev of ['pointerup', 'pointerleave', 'pointercancel']) {
  compareBtn.addEventListener(ev, () => showOriginal(false));
}
compareBtn.addEventListener('contextmenu', (e) => e.preventDefault());

// ---------------------------------------------------------------------------
// 印刷・保存
// ---------------------------------------------------------------------------
let pageStyle: HTMLStyleElement | null = null;

function setPrintOrientation(landscape: boolean) {
  pageStyle?.remove();
  pageStyle = document.createElement('style');
  // A4 = 210×297mm、余白 10mm。ブラウザによっては少し余白が増えるので控えめに
  const [maxW, maxH] = landscape ? [272, 185] : [185, 272];
  pageStyle.textContent = `
    @page { size: A4 ${landscape ? 'landscape' : 'portrait'}; margin: 10mm; }
    @media print { #print-img { max-width: ${maxW}mm; max-height: ${maxH}mm; } }
  `;
  document.head.appendChild(pageStyle);
}

printBtn.addEventListener('click', () => {
  if (!busy.hidden) {
    editorMessage.textContent = '線画ができるまで少しお待ちください。';
    return;
  }
  setPrintOrientation(resultCanvas.width > resultCanvas.height);
  printImg.onload = () => {
    printImg.onload = null;
    // 画像の描画を待ってから印刷画面を開く
    requestAnimationFrame(() => setTimeout(() => window.print(), 50));
  };
  printImg.src = resultCanvas.toDataURL('image/png');
});

function canvasToBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('toBlob failed'))), 'image/png'),
  );
}

svgBtn.addEventListener('click', () => {
  if (!lastResult) return;
  const { w, h, pixels } = lastResult;
  const svg = buildSvg(w, h, { vector: lastVector, pixels, editMask, detail: detailResult, lineColor });
  const blob = new Blob([svg], { type: 'image/svg+xml' });
  downloadBlob(blob, `nurie-${new Date().toISOString().slice(0, 10)}.svg`);
});

function downloadBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

saveBtn.addEventListener('click', async () => {
  const blob = await canvasToBlob(resultCanvas);
  const name = `nurie-${new Date().toISOString().slice(0, 10)}.png`;
  const file = new File([blob], name, { type: 'image/png' });
  // スマホは共有シートから「画像を保存」できる方が分かりやすい
  const isTouch = matchMedia('(pointer: coarse)').matches;
  if (isTouch && navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file] });
      return;
    } catch (err) {
      if ((err as DOMException).name === 'AbortError') return;
    }
  }
  downloadBlob(blob, name);
});

// ---------------------------------------------------------------------------
// 画面の切り替え
// ---------------------------------------------------------------------------
function showEditor() {
  document.body.classList.add('editing');
  startSection.hidden = true;
  cropSection.hidden = true;
  editorSection.hidden = false;
  editorMessage.textContent = '';
  window.scrollTo({ top: 0 });
}

resetBtn.addEventListener('click', () => {
  source = null;
  crop = null;
  document.body.classList.remove('editing');
  editorSection.hidden = true;
  cropSection.hidden = true;
  startSection.hidden = false;
  startMessage.textContent = '';
  window.scrollTo({ top: 0 });
});

// ---------------------------------------------------------------------------
// 切り抜き
// ---------------------------------------------------------------------------
let cropDraft: Rect | null = null;
let cropScale = 1; // 表示用キャンバス px → 元画像 px
let dragStart: { x: number; y: number } | null = null;

function openCrop() {
  if (!source) return;
  const maxSide = 1200;
  cropScale = Math.max(1, Math.max(sourceW, sourceH) / maxSide);
  cropCanvas.width = Math.round(sourceW / cropScale);
  cropCanvas.height = Math.round(sourceH / cropScale);
  cropDraft = crop ? { ...crop } : null;
  document.body.classList.remove('editing');
  editorSection.hidden = true;
  cropSection.hidden = false;
  drawCrop();
  window.scrollTo({ top: 0 });
}

function drawCrop() {
  if (!source) return;
  const ctx = cropCanvas.getContext('2d')!;
  const W = cropCanvas.width;
  const H = cropCanvas.height;
  ctx.clearRect(0, 0, W, H);
  ctx.drawImage(source, 0, 0, W, H);
  if (!cropDraft) return;
  const r = {
    x: cropDraft.x / cropScale,
    y: cropDraft.y / cropScale,
    w: cropDraft.w / cropScale,
    h: cropDraft.h / cropScale,
  };
  ctx.fillStyle = 'rgba(0,0,0,0.5)';
  ctx.fillRect(0, 0, W, r.y);
  ctx.fillRect(0, r.y + r.h, W, H - r.y - r.h);
  ctx.fillRect(0, r.y, r.x, r.h);
  ctx.fillRect(r.x + r.w, r.y, W - r.x - r.w, r.h);
  const lw = Math.max(2, W / 300);
  ctx.lineWidth = lw;
  ctx.strokeStyle = '#ff8a3d';
  ctx.setLineDash([lw * 4, lw * 2]);
  ctx.strokeRect(r.x, r.y, r.w, r.h);
  ctx.setLineDash([]);
}

function toSourceCoords(e: PointerEvent) {
  const rect = cropCanvas.getBoundingClientRect();
  const x = ((e.clientX - rect.left) / rect.width) * sourceW;
  const y = ((e.clientY - rect.top) / rect.height) * sourceH;
  return { x: Math.min(Math.max(x, 0), sourceW), y: Math.min(Math.max(y, 0), sourceH) };
}

cropCanvas.addEventListener('pointerdown', (e) => {
  e.preventDefault();
  cropCanvas.setPointerCapture(e.pointerId);
  dragStart = toSourceCoords(e);
  cropDraft = null;
  drawCrop();
});
cropCanvas.addEventListener('pointermove', (e) => {
  if (!dragStart) return;
  const p = toSourceCoords(e);
  cropDraft = {
    x: Math.min(dragStart.x, p.x),
    y: Math.min(dragStart.y, p.y),
    w: Math.abs(p.x - dragStart.x),
    h: Math.abs(p.y - dragStart.y),
  };
  drawCrop();
});
const endDrag = () => {
  dragStart = null;
  // 小さすぎる範囲（タップしただけなど）は無視
  const minSide = Math.max(sourceW, sourceH) * 0.03;
  if (cropDraft && (cropDraft.w < minSide || cropDraft.h < minSide)) {
    cropDraft = null;
    drawCrop();
  }
};
cropCanvas.addEventListener('pointerup', endDrag);
cropCanvas.addEventListener('pointercancel', endDrag);

cropApply.addEventListener('click', () => {
  crop = cropDraft
    ? {
        x: Math.round(cropDraft.x),
        y: Math.round(cropDraft.y),
        w: Math.round(cropDraft.w),
        h: Math.round(cropDraft.h),
      }
    : null;
  showEditor();
  prepareAndSend();
});
cropFull.addEventListener('click', () => {
  cropDraft = null;
  drawCrop();
});
cropCancel.addEventListener('click', () => {
  showEditor();
});
cropBtn.addEventListener('click', openCrop);

updateOutputs();
