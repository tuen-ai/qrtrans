import { describe, it, expect } from 'vitest';

import { packFile } from '../src/codec/pack';
import { unpackPayload } from '../src/codec/unpack';
import { LtEncoder } from '../src/protocol/lt-encoder';
import { encodeManifestFrame, decodeFrame, type Manifest } from '../src/protocol/frame';
import { FrameSchedule } from '../src/protocol/schedule';
import { ReceiveSession } from '../src/protocol/session';
import { encodeQrMatrix, PROFILES, type QrProfile } from '../src/render/qr-encode';
import { Prng } from '../src/protocol/prng';
import { compressibleBytes, decodeImage, makeFile, randomBytes, renderQr } from './helpers';

/**
 * 成個系統嘅端到端測試 —— 由一個真檔案，一路行到還原並驗 hash：
 *
 *   File → gzip → SHA-256 → manifest
 *        → LT fountain 產包 → 幀編碼 → QR 圖片
 *        →（模擬光學通道：隨機掉幀）
 *        → zxing 解 QR → 幀解析（CRC）→ LT peeling
 *        → gunzip → SHA-256 對數
 *
 * 唯一冇覆蓋到嘅就係真實相機同 canvas。發送端「每格播乜」用嘅係 encode
 * worker 同一個 `FrameSchedule`，接收端「信邊啲幀」用嘅係 ReceiverView 同一個
 * `ReceiveSession`，解 QR 用嘅係解碼 worker 同一套設定 —— 冇一段係另寫嘅
 * 簡化版，所以協定改壞咗呢度即刻會爆。
 */

/** 一幀 bytes → QR 圖 → zxing 解返出嚟。回傳 null 代表解唔到。 */
async function throughOpticalChannel(frame: Uint8Array, profile: QrProfile): Promise<Uint8Array | null> {
  const symbols = await decodeImage(renderQr(encodeQrMatrix(frame, profile), 3));
  return symbols[0] ?? null;
}

interface LoopbackOutcome {
  framesSent: number;
  framesDecoded: number;
  /** 由接收端開始睇起計，第幾幀先開到 decoder */
  framesUntilFirstBlock: number;
  manifest: Manifest;
  hashOk: boolean;
  restored: Uint8Array;
}

/**
 * 完整走一次傳輸。`dropRate` 模擬相機掉幀（真實情況通常 20–40%）；
 * `startSerial` 模擬接收端遲咗舉起手機（發送端已經播咗一輪）。
 */
async function loopback(
  file: File,
  profile: QrProfile,
  dropRate: number,
  channelSeed: number,
  startSerial = 0,
): Promise<LoopbackOutcome> {
  const packed = await packFile(file, profile.blockSize);
  const sessionId = 0x4242;
  const manifestFrame = encodeManifestFrame(sessionId, packed.manifest);
  expect(manifestFrame.length).toBeLessThanOrEqual(profile.capacity);
  const schedule = new FrameSchedule(
    new LtEncoder(packed.payload, packed.manifest.blockSize),
    manifestFrame,
    sessionId,
    packed.manifest,
    1,
  );

  const session = new ReceiveSession();
  const channel = new Prng(channelSeed);
  let framesSent = 0;
  let framesDecoded = 0;
  let framesUntilFirstBlock = -1;

  // 上限係一個安全網：正常應該遠遠早過呢個數就收齊
  const maxFrames = packed.manifest.blockCount * 8 + 200;

  for (let serial = startSerial; framesSent < maxFrames; serial++) {
    const frame = schedule.frameAt(serial);
    framesSent++;
    if (channel.nextInt(10_000) < dropRate * 10_000) continue; // 相機掉咗呢一幀

    const bytes = await throughOpticalChannel(frame, profile);
    if (!bytes) continue;
    framesDecoded++;

    const parsed = decodeFrame(bytes);
    if (!parsed) continue;
    if (session.accept(parsed) === 'started' && framesUntilFirstBlock < 0) {
      framesUntilFirstBlock = framesSent;
    }
    if (session.readyToFinish) break;
  }

  const { decoder, manifest } = session;
  if (!decoder?.isComplete || !manifest) {
    throw new Error(`收唔齊：送咗 ${framesSent} 幀，解到 ${framesDecoded} 幀`);
  }

  const unpacked = await unpackPayload(decoder.assemble(manifest.payloadSize), manifest);
  return {
    framesSent,
    framesDecoded,
    framesUntilFirstBlock,
    manifest,
    hashOk: unpacked.hashOk,
    restored: unpacked.bytes,
  };
}

describe('端到端 loopback', () => {
  it('可壓縮嘅文字檔（平衡檔位，掉 25% 幀）', async () => {
    const original = compressibleBytes(120_000);
    const file = makeFile('筆記 notes.txt', original, 'text/plain');
    const out = await loopback(file, PROFILES.balanced, 0.25, 1);

    expect(out.hashOk).toBe(true);
    expect(out.restored).toEqual(original);
    expect(out.manifest.fileName).toBe('筆記 notes.txt');
    expect(out.manifest.mimeType).toBe('text/plain');
    // gzip 應該幫到手：實際傳嘅 payload 遠細過原檔
    expect(out.manifest.payloadSize).toBeLessThan(original.length / 4);
  }, 300_000);

  it('不可壓縮嘅二進位（極速檔位，掉 30% 幀）', async () => {
    const original = randomBytes(150_000, 99);
    const file = makeFile('random.bin', original, 'application/octet-stream');
    const out = await loopback(file, PROFILES.turbo, 0.3, 2);

    expect(out.hashOk).toBe(true);
    expect(out.restored).toEqual(original);
    // 壓唔細就唔應該用壓縮版本
    expect(out.manifest.payloadSize).toBe(original.length);
    expect(out.manifest.flags & 1).toBe(0);
  }, 300_000);

  it('穩陣檔位 + 高掉幀率（50%）都收得齊', async () => {
    const original = randomBytes(20_000, 7);
    const file = makeFile('small.dat', original);
    const out = await loopback(file, PROFILES.safe, 0.5, 3);

    expect(out.hashOk).toBe(true);
    expect(out.restored).toEqual(original);
  }, 300_000);

  it('接收端由中途開始都 lock 得到（模擬遲啲先舉起手機）', async () => {
    const original = randomBytes(60_000, 11);
    // 發送端已經播咗一大輪，接收端先至開始睇
    const out = await loopback(makeFile('late.bin', original), PROFILES.balanced, 0, 4, 137);
    expect(out.hashOk).toBe(true);
    expect(out.restored).toEqual(original);
    // v2 嘅重點：第一個 DATA 幀就開始砌，唔使等 manifest。
    // 只要唔係啱啱撞正 manifest 幀，第一幀就應該收到
    expect(out.framesUntilFirstBlock).toBeLessThanOrEqual(2);
  }, 300_000);

  it('v2 自述式表頭真係慳到頻寬（對比 v1 嘅每 12 幀插播）', () => {
    // v1：每幀表頭 12 B，但每 12 幀就有一幀係純 manifest（唔載任何資料）
    // v2：每幀表頭 20 B（多帶 blockCount + payloadSize），
    //     manifest 最疏降到每 32 幀
    for (const profile of [PROFILES.turbo, PROFILES.balanced, PROFILES.safe]) {
      const v1Effective = (((profile.capacity - 12) & ~3) * 11) / 12;
      const v2Effective = (profile.blockSize * 31) / 32;
      const gain = v2Effective / v1Effective - 1;
      console.log(
        `${profile.label}：v1 ${v1Effective.toFixed(0)} → v2 ${v2Effective.toFixed(0)} B/幀（+${(gain * 100).toFixed(1)}%）`,
      );
      expect(gain, `${profile.label} 冇慳到`).toBeGreaterThan(0.03);
    }
  });

  it('SHA-256 真係捉得到損壞（唔係擺個樣）', async () => {
    const original = randomBytes(5_000, 5);
    const packed = await packFile(makeFile('x.bin', original), PROFILES.safe.blockSize);
    const corrupted = packed.payload.slice();
    corrupted[100]! ^= 0xff;

    const good = await unpackPayload(packed.payload, packed.manifest);
    const bad = await unpackPayload(corrupted, packed.manifest);
    expect(good.hashOk).toBe(true);
    expect(bad.hashOk).toBe(false);
  }, 60_000);
});
