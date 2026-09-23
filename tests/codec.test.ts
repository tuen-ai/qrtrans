import { describe, it, expect, afterEach } from 'vitest';
import { packFile } from '../src/codec/pack';
import { unpackPayload } from '../src/codec/unpack';
import { readAllBytes, sha256, toHex, transformBytes } from '../src/codec/bytes';
import { FLAG_GZIP, type Manifest } from '../src/protocol/frame';
import { compressibleBytes, makeFile, randomBytes } from './helpers';

/**
 * 打包／還原嘅錯誤路徑。以前淨係測過「一切正常」同「SHA-256 捉到損壞」，
 * 解壓失敗、長度唔啱、壓縮炸彈呢啲一個都冇測 —— 其中一個仲會喺瀏覽器
 * 留低 unhandled rejection。
 */

const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => unhandled.push(reason);
process.on('unhandledRejection', onUnhandled);
afterEach(async () => {
  // 俾啲殘留嘅 promise 有機會 reject
  await new Promise((r) => setTimeout(r, 20));
  expect(unhandled, '有 promise reject 咗冇人接').toEqual([]);
  unhandled.length = 0;
});

const BLOCK = 644;

describe('packFile', () => {
  it('空檔案要掟錯', async () => {
    await expect(packFile(makeFile('empty', new Uint8Array(0)), BLOCK)).rejects.toThrow(/空檔案/);
  });

  it('壓得細嘅檔案會用 gzip', async () => {
    const packed = await packFile(makeFile('a.txt', compressibleBytes(50_000)), BLOCK);
    expect(packed.manifest.flags & FLAG_GZIP).toBe(FLAG_GZIP);
    expect(packed.payload.length).toBeLessThan(50_000 / 4);
    expect(packed.manifest.blockCount).toBe(Math.ceil(packed.payload.length / BLOCK));
  });

  it('gzip 慳唔到一整個 block 就唔好壓 —— 幀數一樣，但接收端要多解一次壓', async () => {
    // 已壓縮嘅檔案（jpg / mp4 / zip）好常見：前面有少少可壓縮嘅表頭，
    // 後面係壓唔到嘅資料。gzip 可以慳幾個 byte，但一幀都慳唔到
    const bytes = randomBytes(20 * BLOCK, 9);
    bytes.fill(0, 0, 200);
    const packed = await packFile(makeFile('photo.jpg', bytes), BLOCK);
    expect(packed.manifest.flags & FLAG_GZIP).toBe(0);
    expect(packed.payload).toEqual(bytes);
    expect(packed.compressionRatio).toBe(0);
  });

  it('SHA-256 係原檔嘅 hash', async () => {
    const bytes = compressibleBytes(10_000);
    const packed = await packFile(makeFile('a.txt', bytes), BLOCK);
    expect(toHex(packed.manifest.sha256)).toBe(toHex(await sha256(bytes)));
  });
});

describe('unpackPayload', () => {
  async function packedText(): Promise<{ payload: Uint8Array<ArrayBuffer>; manifest: Manifest; original: Uint8Array }> {
    const original = compressibleBytes(50_000);
    const packed = await packFile(makeFile('a.txt', original), BLOCK);
    expect(packed.manifest.flags & FLAG_GZIP).toBe(FLAG_GZIP);
    return { payload: packed.payload, manifest: packed.manifest, original };
  }

  it('正常還原', async () => {
    const { payload, manifest, original } = await packedText();
    const out = await unpackPayload(payload, manifest);
    expect(out.hashOk).toBe(true);
    expect(out.bytes).toEqual(original);
    expect(out.blob.size).toBe(original.length);
  });

  it('壞咗嘅 gzip 會乾淨噉 reject，而且有一句講得明嘅錯誤', async () => {
    const { payload, manifest } = await packedText();
    const bad = payload.slice();
    bad[20]! ^= 0xff;
    bad[21]! ^= 0xff;
    await expect(unpackPayload(bad, manifest)).rejects.toThrow(/解壓失敗|長度唔啱/);
  });

  it('截短咗嘅 gzip 都係', async () => {
    const { payload, manifest } = await packedText();
    await expect(unpackPayload(payload.slice(0, -10), manifest)).rejects.toThrow();
  });

  it('解壓後長度同 manifest 唔啱要掟錯', async () => {
    const { payload, manifest } = await packedText();
    await expect(unpackPayload(payload, { ...manifest, originalSize: manifest.originalSize + 1 })).rejects.toThrow(
      /長度唔啱/,
    );
  });

  it('壓縮炸彈：解到超過 manifest 講嘅大細就即刻停，唔會解晒落記憶體', async () => {
    // 幾十 KB 嘅 gzip 可以解出幾十 MB。manifest 講明原檔得 1000 bytes，
    // 解到超過就一定係假嘅，唔使解埋落去
    const zeros = new Uint8Array(64 * 1024 * 1024);
    const bomb = await transformBytes(zeros, new CompressionStream('gzip'));
    expect(bomb.length).toBeLessThan(100_000);
    const manifest: Manifest = {
      payloadSize: bomb.length,
      originalSize: 1000,
      blockSize: BLOCK,
      blockCount: Math.ceil(bomb.length / BLOCK),
      flags: FLAG_GZIP,
      sha256: new Uint8Array(32),
      fileName: 'bomb.bin',
      mimeType: '',
    };
    // 一定要係「超過上限即刻停」嗰個錯，唔係解晒之後先發覺長度唔啱
    await expect(unpackPayload(bomb, manifest)).rejects.toThrow(/超過/);
  });

  it('冇壓縮嘅 payload 唔會多抄一份', async () => {
    const bytes = randomBytes(5_000, 5);
    const packed = await packFile(makeFile('x.bin', bytes), BLOCK);
    expect(packed.manifest.flags & FLAG_GZIP).toBe(0);
    const out = await unpackPayload(packed.payload, packed.manifest);
    expect(out.bytes).toBe(packed.payload);
  });
});

describe('readAllBytes', () => {
  function streamOf(chunks: number[]): ReadableStream<Uint8Array> {
    return new ReadableStream({
      start(c) {
        for (const n of chunks) c.enqueue(new Uint8Array(n).fill(n));
        c.close();
      },
    });
  }

  it('砌返所有 chunk', async () => {
    const out = await readAllBytes(streamOf([3, 5, 7]));
    expect(out.length).toBe(15);
    expect(out[0]).toBe(3);
    expect(out[14]).toBe(7);
  });

  it('超過上限即刻停，並且 cancel 條 stream', async () => {
    let cancelled = false;
    let pulls = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(c) {
        pulls++;
        c.enqueue(new Uint8Array(1024));
      },
      cancel() {
        cancelled = true;
      },
    });
    await expect(readAllBytes(endless, 10_000)).rejects.toThrow(RangeError);
    expect(cancelled).toBe(true);
    expect(pulls).toBeLessThan(20);
  });
});
