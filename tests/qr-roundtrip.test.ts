import { describe, it, expect } from 'vitest';
import { readBarcodes } from 'zxing-wasm/reader';
import { encodeQrMatrix, PROFILES, type QrMatrix, type QrProfile } from '../src/render/qr-encode';
import { encodeDataFrame, decodeFrame } from '../src/protocol/frame';
import { READ_OPTIONS } from '../src/workers/decode-options';
import { decodeImage, initZxing, randomBytes, renderQr } from './helpers';

/**
 * 成個系統最高風險嘅一段：任意二進位 → QR → 光學 → 解碼 → 一模一樣嘅二進位。
 *
 * 呢度冇真相機，但我哋驗證咗編碼器同解碼器之間嘅**位元合約**：
 * byte mode 冇被當成文字、冇多咗 ECI header、容量數字啱、
 * zxing 嘅 `.bytes` 係原封不動嘅原始 bytes。解碼設定同接收端 worker 一模一樣。
 * 相機噪聲交畀 QR 本身嘅 Reed-Solomon 同我哋嘅 CRC 處理。
 */

async function decodeMatrix(matrix: QrMatrix, scale = 3): Promise<Uint8Array | null> {
  const symbols = await decodeImage(renderQr(matrix, scale));
  return symbols[0] ?? null;
}

describe('QR 二進位往返', () => {
  for (const profile of Object.values(PROFILES) as QrProfile[]) {
    describe(`${profile.label}（v${profile.version}-${profile.level}）`, () => {
      it('矩陣大細 = 17 + 4 × version', () => {
        const m = encodeQrMatrix(new Uint8Array([1, 2, 3]), profile);
        expect(m.size).toBe(17 + 4 * profile.version);
        expect(m.size).toBe(profile.size);
      });

      it('容量數字啱：啱啱好塞得落，多一個 byte 就爆', () => {
        expect(() => encodeQrMatrix(new Uint8Array(profile.capacity), profile)).not.toThrow();
        expect(() => encodeQrMatrix(new Uint8Array(profile.capacity + 1), profile)).toThrow();
      });

      it('滿載嘅隨機二進位可以 byte-for-byte 還原', async () => {
        const payload = randomBytes(profile.capacity, profile.version);
        const decoded = await decodeMatrix(encodeQrMatrix(payload, profile));
        expect(decoded).not.toBeNull();
        expect(decoded).toEqual(payload);
      });

      it('高位 byte（0x80–0xFF）唔會俾人當成 UTF-8 搞爛', async () => {
        // 呢啲 byte 序列如果被當 UTF-8 解就會出替換字元
        const payload = new Uint8Array(profile.capacity);
        for (let i = 0; i < payload.length; i++) payload[i] = 0x80 + (i % 0x80);
        const decoded = await decodeMatrix(encodeQrMatrix(payload, profile));
        expect(decoded).toEqual(payload);
      });

      it('全零同全 0xFF 都過到', async () => {
        for (const fill of [0x00, 0xff]) {
          const payload = new Uint8Array(profile.capacity).fill(fill);
          const decoded = await decodeMatrix(encodeQrMatrix(payload, profile));
          expect(decoded, `fill=0x${fill.toString(16)}`).toEqual(payload);
        }
      });

      it('blockSize 對齊 4 而且啱啱好連表頭塞得落一幀', () => {
        expect(profile.blockSize % 4).toBe(0);
        const frame = encodeDataFrame(
          1,
          2,
          { blockCount: 1, payloadSize: profile.blockSize },
          new Uint8Array(profile.blockSize),
        );
        expect(frame.length).toBeLessThanOrEqual(profile.capacity);
        expect(() => encodeQrMatrix(frame, profile)).not.toThrow();
      });

      it('完整一幀（DATA 幀 → QR → 解碼 → 幀解析）行得通', async () => {
        const block = randomBytes(profile.blockSize, profile.version * 31);
        const stream = { blockCount: 1, payloadSize: profile.blockSize };
        const frame = encodeDataFrame(0xa5a5, 0x12345678, stream, block);
        const decodedBytes = await decodeMatrix(encodeQrMatrix(frame, profile));
        expect(decodedBytes).not.toBeNull();

        const parsed = decodeFrame(decodedBytes!);
        expect(parsed?.kind).toBe('data');
        if (parsed?.kind !== 'data') throw new Error('unreachable');
        expect(parsed.sessionId).toBe(0xa5a5);
        expect(parsed.seed).toBe(0x12345678);
        expect(parsed.stream.blockSize).toBe(profile.blockSize);
        expect(parsed.payload).toEqual(block);
      });
    });
  }

  it('冇多咗 ECI header —— 否則每幀白蝕幾個 byte', async () => {
    // 用滿載 payload 測：如果編碼器插咗 ECI，容量就會唔夠，encode 會掟錯
    const profile = PROFILES.turbo;
    const payload = randomBytes(profile.capacity, 7);
    initZxing();
    const image = renderQr(encodeQrMatrix(payload, profile), 3);
    const results = await readBarcodes(image as unknown as ImageData, READ_OPTIONS);
    expect(results[0]?.hasECI).toBe(false);
  });
});
