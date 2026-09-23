import { describe, it, expect } from 'vitest';
import { PROFILES, encodeQrMatrix } from '../src/render/qr-encode';
import { gridFit, cameraPxPerModule, MIN_PX_PER_MODULE } from '../src/render/grid-advice';
import { gridSideModules, QUIET_MODULES } from '../src/render/qr-painter';
import { decodeFrame, encodeDataFrame } from '../src/protocol/frame';
import { decodeImage, randomBytes, renderGrid } from './helpers';

/**
 * 多碼並排：發送端點排版、接收端解唔解得晒、UI 嘅警告準唔準。
 */

describe('多碼並排嘅排版（發送端真正用緊嘅 writeGridPixels）', () => {
  for (const grid of [1, 2, 3]) {
    it(`${grid}×${grid}：每一格都係獨立、解得到嘅 QR，seed 一個都唔少`, async () => {
      const profile = PROFILES.safe;
      const cells = grid * grid;
      const firstSeed = 1000;
      const perCell = profile.size * profile.size;
      const modules = new Uint8Array(perCell * cells);
      for (let cell = 0; cell < cells; cell++) {
        const block = randomBytes(profile.blockSize, cell + 1);
        const frame = encodeDataFrame(0x77, firstSeed + cell, { blockCount: 1, payloadSize: profile.blockSize }, block);
        modules.set(encodeQrMatrix(frame, profile).modules, cell * perCell);
      }

      // 畫成一張「每模組 3 像素」嘅乾淨圖，用同接收端 worker 一樣嘅設定解
      const image = renderGrid(profile.size, modules, grid, 3);
      expect(image.width).toBe(gridSideModules(profile.size, grid) * 3);
      const symbols = await decodeImage(image);
      const seeds = symbols
        .map((bytes) => decodeFrame(bytes))
        .map((f) => (f?.kind === 'data' ? f.seed : -1))
        .sort((a, b) => a - b);
      expect(seeds).toEqual(Array.from({ length: cells }, (_, i) => firstSeed + i));
    });
  }

  it('每格各自有完整嘅靜區，相鄰兩格之間係 8 個模組嘅白邊', () => {
    const size = 21;
    const modules = new Uint8Array(size * size * 4).fill(1); // 全黑，易睇邊界
    const image = renderGrid(size, modules, 2, 1);
    const side = image.width;
    const isBlack = (x: number, y: number) => image.data[(y * side + x) * 4] === 0;
    const cell = size + QUIET_MODULES * 2;
    // 第一格嘅碼由 (4,4) 開始；兩格之間 [size+4, size+12) 係白
    expect(isBlack(QUIET_MODULES, QUIET_MODULES)).toBe(true);
    expect(isBlack(QUIET_MODULES - 1, QUIET_MODULES)).toBe(false);
    for (let x = QUIET_MODULES + size; x < cell + QUIET_MODULES; x++) {
      expect(isBlack(x, QUIET_MODULES + 1), `x=${x}`).toBe(false);
    }
    expect(isBlack(cell + QUIET_MODULES, QUIET_MODULES)).toBe(true);
  });
});

describe('px/模組 警告', () => {
  it('同 README 嘅實測表一致', () => {
    // 1080p 實測：v40 單碼 5 px 1/1、v27 2×2 3.65 px 4/4、v20 3×3 3.1 px 9/9、
    //            v27 3×3 2.4 px 0/9、v40 2×2 2.6 px 0/4
    expect(gridFit(PROFILES.turbo, 1)).toBe('ok');
    expect(gridFit(PROFILES.balanced, 2)).toBe('ok');
    expect(gridFit(PROFILES.safe, 3)).toBe('tight');
    expect(gridFit(PROFILES.balanced, 3)).toBe('fail');
    // 以前門檻寫咗 2.6，呢個實測 0/4 嘅組合會顯示「啱啱夠」
    expect(gridFit(PROFILES.turbo, 2)).toBe('fail');
  });

  it('用嘅模組數同發送端真正畫出嚟嘅一樣（連靜區）', () => {
    for (const profile of Object.values(PROFILES)) {
      for (const grid of [1, 2, 3]) {
        const px = cameraPxPerModule(profile, grid);
        expect(px * gridSideModules(profile.size, grid)).toBeCloseTo(1080 * 0.9, 6);
      }
    }
    expect(MIN_PX_PER_MODULE).toBe(3);
  });
});
