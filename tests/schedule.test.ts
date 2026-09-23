import { describe, it, expect } from 'vitest';
import { FrameSchedule, ScreenCursor, cellSerial } from '../src/protocol/schedule';
import { LtEncoder } from '../src/protocol/lt-encoder';
import { decodeFrame, encodeManifestFrame, manifestPeriod, type Manifest } from '../src/protocol/frame';
import { randomBytes } from './helpers';

/**
 * 發送端「每一格播乜」嘅規則。呢度用嘅係 encode worker 真正用緊嘅
 * `FrameSchedule` 同 `cellSerial`，唔係另抄一份。
 */

function gcd(a: number, b: number): number {
  while (b) [a, b] = [b, a % b];
  return a;
}

describe('manifestPeriod', () => {
  it('單碼時同以前一樣：4 到 32 之間，K 大就疏啲', () => {
    expect(manifestPeriod(1)).toBe(4);
    expect(manifestPeriod(24)).toBe(4);
    expect(manifestPeriod(60)).toBe(10);
    expect(manifestPeriod(1000)).toBe(32);
  });

  it('一定同格數互質', () => {
    for (const cells of [1, 4, 9]) {
      for (let k = 1; k <= 5000; k += 7) {
        expect(gcd(manifestPeriod(k, cells), cells), `K=${k} cells=${cells}`).toBe(1);
      }
    }
  });

  it('多碼並排時 manifest 會輪流喺每一格出現，唔會釘死喺同一格', () => {
    // 以前 2×2 + K≥187 → period 32 → manifest 永遠喺左上角。嗰格一反光，
    // block 收齊晒都攞唔到檔名同 SHA-256
    for (const grid of [2, 3]) {
      const cells = grid * grid;
      for (const k of [10, 50, 187, 1000, 5000]) {
        const period = manifestPeriod(k, cells);
        const positions = new Set<number>();
        for (let m = 0; m < cells * 2; m++) positions.add((m * period) % cells);
        expect(positions.size, `grid ${grid}×${grid}，K=${k}，period ${period}`).toBe(cells);
      }
    }
  });
});

describe('FrameSchedule', () => {
  const blockSize = 64;
  const payload = randomBytes(60 * blockSize, 3);
  const manifest: Manifest = {
    payloadSize: payload.length,
    originalSize: payload.length,
    blockSize,
    blockCount: 60,
    flags: 0,
    sha256: new Uint8Array(32),
    fileName: 'a.bin',
    mimeType: 'application/octet-stream',
  };

  function schedule(cells: number): FrameSchedule {
    const encoder = new LtEncoder(payload, blockSize);
    return new FrameSchedule(encoder, encodeManifestFrame(7, manifest), 7, manifest, cells);
  }

  it('manifest 喺 period 嘅倍數；其他格嘅 seed 就係 serial', () => {
    const s = schedule(1);
    expect(s.period).toBe(manifestPeriod(60));
    for (let serial = 0; serial < 50; serial++) {
      const frame = decodeFrame(s.frameAt(serial));
      if (serial % s.period === 0) {
        expect(frame?.kind, `serial ${serial}`).toBe('manifest');
      } else {
        expect(frame?.kind, `serial ${serial}`).toBe('data');
        if (frame?.kind === 'data') expect(frame.seed).toBe(serial);
      }
    }
  });

  it('幾個 worker × 幾格：每個 serial 啱啱好出現一次，冇撞 seed、冇漏', () => {
    // 用 encode worker 真正用嘅 ScreenCursor 分工
    for (const workerCount of [1, 2, 3]) {
      for (const grid of [1, 2, 3]) {
        const cells = grid * grid;
        const screensPerWorker = 20;
        const seen = new Set<number>();
        for (let w = 0; w < workerCount; w++) {
          const cursor = new ScreenCursor(w, workerCount);
          for (let n = 0; n < screensPerWorker; n++) {
            const frameIndex = cursor.take();
            for (let cell = 0; cell < cells; cell++) {
              const serial = cellSerial(frameIndex, cells, cell);
              expect(seen.has(serial), `workers=${workerCount} grid=${grid} serial=${serial}`).toBe(false);
              seen.add(serial);
            }
          }
        }
        const total = workerCount * screensPerWorker * cells;
        expect(seen.size).toBe(total);
        expect(Math.max(...seen)).toBe(total - 1);
      }
    }
  });
});
