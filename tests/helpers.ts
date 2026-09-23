import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { prepareZXingModule, readBarcodes, type ReaderOptions } from 'zxing-wasm/reader';
import { Prng } from '../src/protocol/prng';
import { gridSideModules, writeGridPixels } from '../src/render/qr-painter';
import { READ_OPTIONS } from '../src/workers/decode-options';

/**
 * 測試共用嘅工具。唔係 `*.test.ts`，vitest 唔會當佢係測試檔。
 *
 * 集中喺度嘅原因：以前每個測試檔各自抄一份，抄抄下就唔一樣（例如有個
 * 測試用嘅 zxing 設定同 worker 唔同，即係測緊一個唔會出街嘅解碼器）。
 */

/** 決定性嘅隨機 bytes（同一個 seed 永遠一樣）。 */
export function randomBytes(n: number, seed: number): Uint8Array<ArrayBuffer> {
  const rng = new Prng(seed);
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = rng.nextInt(256);
  return out;
}

/** 壓得好細嘅重複文字。 */
export function compressibleBytes(n: number): Uint8Array<ArrayBuffer> {
  const text = new TextEncoder().encode('閃爍二維碼傳輸 flickering QR transfer 0123456789 ');
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = text[i % text.length]!;
  return out;
}

export function makeFile(name: string, bytes: Uint8Array<ArrayBuffer>, type = ''): File {
  return new File([bytes], name, { type });
}

const require = createRequire(import.meta.url);
let zxingReady = false;

/** 喺 Node 度用本地嘅 zxing wasm（唔准行 CDN）。 */
export function initZxing(): void {
  if (zxingReady) return;
  const wasm = readFileSync(require.resolve('zxing-wasm/reader/zxing_reader.wasm'));
  prepareZXingModule({
    overrides: {
      wasmBinary: wasm.buffer.slice(wasm.byteOffset, wasm.byteOffset + wasm.byteLength) as ArrayBuffer,
    },
  });
  zxingReady = true;
}

export interface Rgba {
  data: Uint8ClampedArray<ArrayBuffer>;
  width: number;
  height: number;
}

/**
 * 用**發送端真正嘅排版**（`writeGridPixels`）畫出 `grid × grid` 個碼，
 * 再放大 `scale` 倍（最近鄰）。
 */
export function renderGrid(size: number, modules: Uint8Array, grid: number, scale: number): Rgba {
  const side = gridSideModules(size, grid);
  const small = new Uint32Array(side * side);
  writeGridPixels(small, size, modules, grid);

  const width = side * scale;
  const big = new Uint32Array(width * width);
  for (let y = 0; y < width; y++) {
    const srcRow = Math.floor(y / scale) * side;
    for (let x = 0; x < width; x++) big[y * width + x] = small[srcRow + Math.floor(x / scale)]!;
  }
  return { data: new Uint8ClampedArray(big.buffer), width, height: width };
}

/** 單個碼（連靜區）畫成圖。 */
export function renderQr(matrix: { size: number; modules: Uint8Array }, scale = 3): Rgba {
  return renderGrid(matrix.size, matrix.modules, 1, scale);
}

/** 用同解碼 worker 一模一樣嘅設定解碼；回傳每個符號嘅原始 bytes。 */
export async function decodeImage(image: Rgba, overrides: ReaderOptions = {}): Promise<Uint8Array[]> {
  initZxing();
  const results = await readBarcodes(image as unknown as ImageData, { ...READ_OPTIONS, ...overrides });
  return results.filter((r) => r.isValid && r.bytes.length > 0).map((r) => r.bytes);
}
