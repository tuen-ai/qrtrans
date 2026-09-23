import { describe, it, expect } from 'vitest';
import { ReceiveSession, SESSION_SWITCH_THRESHOLD } from '../src/protocol/session';
import { LtEncoder } from '../src/protocol/lt-encoder';
import {
  decodeFrame,
  encodeDataFrame,
  encodeManifestFrame,
  FLAG_GZIP,
  type DecodedFrame,
  type Manifest,
} from '../src/protocol/frame';
import { randomBytes } from './helpers';

/**
 * 接收端「信邊啲幀」嘅規則。以前呢啲邏輯埋喺 ReceiverView 入面冇得測，
 * 而 loopback 測試用嘅係一個簡化版 —— 所以兩個真 bug 一直冇人發現：
 * 16-bit sessionId 撞號會將兩個檔案溝埋，同埋完成嗰幀嘅其餘幾格會令
 * 接收端重複還原成個檔案。
 */

const BLOCK = 64;

/** 一條真嘅 fountain 串流，出嚟嘅幀同 app 一模一樣（經過編碼 + CRC + 解碼）。 */
function makeStream(sessionId: number, payloadSize: number, seed: number) {
  const payload = randomBytes(payloadSize, seed);
  const encoder = new LtEncoder(payload, BLOCK);
  const stream = { blockCount: encoder.blockCount, payloadSize };
  const scratch = new Uint8Array(BLOCK);
  const manifest: Manifest = {
    ...stream,
    blockSize: BLOCK,
    originalSize: payloadSize,
    flags: 0,
    sha256: new Uint8Array(32),
    fileName: `file-${sessionId}.bin`,
    mimeType: 'application/octet-stream',
  };
  return {
    payload,
    blockCount: encoder.blockCount,
    data(seedValue: number): DecodedFrame {
      encoder.encodeSeed(seedValue, scratch);
      return decodeFrame(encodeDataFrame(sessionId, seedValue, stream, scratch))!;
    },
    manifest(overrides: Partial<Manifest> = {}): DecodedFrame {
      return decodeFrame(encodeManifestFrame(sessionId, { ...manifest, ...overrides }))!;
    },
  };
}

describe('ReceiveSession', () => {
  it('第一個 DATA 幀就開 decoder，唔使等 manifest', () => {
    const a = makeStream(0x1111, 1000, 1);
    const s = new ReceiveSession();
    expect(s.accept(a.data(1))).toBe('started');
    expect(s.sessionId).toBe(0x1111);
    expect(s.decoder?.blockCount).toBe(a.blockCount);
    expect(s.accept(a.data(2))).toBe('data');
  });

  it('未見過 DATA 幀之前嘅 manifest 唔認（唔知 blockSize）', () => {
    const a = makeStream(0x1111, 1000, 1);
    const s = new ReceiveSession();
    expect(s.accept(a.manifest())).toBe('ignored');
    expect(s.manifest).toBeNull();
    s.accept(a.data(1));
    expect(s.accept(a.manifest())).toBe('manifest');
    expect(s.manifest?.blockSize).toBe(BLOCK);
    // 之後嘅插播唔使理
    expect(s.accept(a.manifest())).toBe('ignored');
  });

  it('參數同 DATA 幀對唔上嘅 manifest 唔收', () => {
    const a = makeStream(0x1111, 1000, 1);
    const s = new ReceiveSession();
    s.accept(a.data(1));
    expect(s.accept(a.manifest({ blockCount: a.blockCount + 1 }))).toBe('ignored');
    // payloadSize 唔同但仲喺同一個 K 入面
    expect(s.accept(a.manifest({ payloadSize: 999, originalSize: 999 }))).toBe('ignored');
    // 第二個 session 嘅 manifest
    const b = makeStream(0x2222, 1000, 2);
    expect(s.accept(b.manifest())).toBe('ignored');
    expect(s.manifest).toBeNull();
  });

  it('同一個 sessionId 但串流參數唔同（撞號）唔會溝入舊 decoder', () => {
    // 發送端換檔重播，16-bit 隨機 id 啱啱撞正（1/65536）
    const a = makeStream(0x4242, 1000, 1);
    const b = makeStream(0x4242, 3000, 2);
    const s = new ReceiveSession();
    s.accept(a.data(1));
    s.accept(a.data(2));
    const before = s.decoder!.packetsNew;

    expect(s.accept(b.data(1))).toBe('ignored');
    expect(s.accept(b.data(2))).toBe('ignored');
    expect(s.decoder!.packetsNew).toBe(before);
    expect(s.decoder!.blockCount).toBe(a.blockCount);

    // 連續夠數就當係新檔案，切過去
    expect(s.accept(b.data(3))).toBe('started');
    expect(s.decoder!.blockCount).toBe(b.blockCount);
    expect(s.stream?.payloadSize).toBe(3000);
  });

  it(`陌生 session 要連續 ${SESSION_SWITCH_THRESHOLD} 幀先切換`, () => {
    const a = makeStream(0x1111, 1000, 1);
    const b = makeStream(0x2222, 1000, 2);
    const s = new ReceiveSession();
    s.accept(a.data(1));
    for (let i = 1; i < SESSION_SWITCH_THRESHOLD; i++) {
      expect(s.accept(b.data(i))).toBe('ignored');
    }
    expect(s.sessionId).toBe(0x1111);
    expect(s.accept(b.data(SESSION_SWITCH_THRESHOLD))).toBe('started');
    expect(s.sessionId).toBe(0x2222);
    expect(s.manifest).toBeNull(); // 舊檔案嘅資料唔再算數
  });

  it('兩個 session 交替出現（鏡頭同時影到兩部機）唔會不停來回切換', () => {
    const a = makeStream(0x1111, 1000, 1);
    const b = makeStream(0x2222, 1000, 2);
    const s = new ReceiveSession();
    s.accept(a.data(1));
    let switches = 0;
    for (let i = 2; i < 400; i++) {
      // A B B A B B ……：B 多過 A，但從來冇連續夠數
      const outcome = s.accept(i % 3 === 0 ? a.data(i) : b.data(i));
      if (outcome === 'started') switches++;
      if (s.decoder?.isComplete) break;
    }
    expect(switches).toBe(0);
    expect(s.sessionId).toBe(0x1111);
    expect(s.decoder!.packetsNew).toBeGreaterThan(10);
  });

  it('收齊之後嘅 DATA 幀一律 ignored —— 「完成」只會報一次', () => {
    // 一個相機幀有幾格。完成嗰格之後，其餘幾格唔可以再觸發還原
    const a = makeStream(0x1111, 3 * BLOCK, 1);
    const s = new ReceiveSession();
    let seed = 1;
    let completions = 0;
    const outcomes: string[] = [];
    while (seed < 500) {
      const wasComplete = s.decoder?.isComplete ?? false;
      const outcome = s.accept(a.data(seed++));
      outcomes.push(outcome);
      if (!wasComplete && s.decoder?.isComplete) completions++;
      if (s.decoder?.isComplete && outcomes.filter((o) => o === 'ignored').length >= 5) break;
    }
    expect(completions).toBe(1);
    // 完成之後嘅都係 ignored
    const firstIgnored = outcomes.indexOf('ignored');
    expect(firstIgnored).toBeGreaterThan(0);
    expect(outcomes.slice(firstIgnored).every((o) => o === 'ignored')).toBe(true);
    // 完成之後都可以等 manifest
    expect(s.readyToFinish).toBe(false);
    expect(s.accept(a.manifest())).toBe('manifest');
    expect(s.readyToFinish).toBe(true);
    expect(s.decoder!.assemble(a.payload.length)).toEqual(a.payload);
  });

  it('收齊咗但等緊 manifest 嗰陣發送端換咗檔案，會切去新 session', () => {
    // 舊 session 嘅 manifest 永遠唔會再嚟，唔切就永遠卡住
    const a = makeStream(0x1111, BLOCK, 1);
    const b = makeStream(0x2222, 1000, 2);
    const s = new ReceiveSession();
    s.accept(a.data(1)); // K=1，一幀就收齊
    expect(s.decoder!.isComplete).toBe(true);
    for (let i = 1; i < SESSION_SWITCH_THRESHOLD; i++) s.accept(b.data(i));
    expect(s.accept(b.data(SESSION_SWITCH_THRESHOLD))).toBe('started');
    expect(s.sessionId).toBe(0x2222);
  });

  it('配唔到 decoder 嘅幀唔會搞爛目前嘅 session', () => {
    const a = makeStream(0x1111, 1000, 1);
    const s = new ReceiveSession();
    s.accept(a.data(1));
    const decoder = s.decoder;
    // decodeFrame 會擋住呢種幀；呢度直接砌一個，測狀態機本身嘅防線
    const bogus: DecodedFrame = {
      kind: 'data',
      sessionId: 0x9999,
      seed: 1,
      stream: { blockCount: 2 ** 32, blockSize: BLOCK, payloadSize: 2 ** 32 * BLOCK },
      payload: new Uint8Array(BLOCK),
    };
    for (let i = 0; i < SESSION_SWITCH_THRESHOLD + 2; i++) {
      expect(s.accept(bogus)).toBe('ignored');
    }
    expect(s.sessionId).toBe(0x1111);
    expect(s.decoder).toBe(decoder);
    expect(s.accept(a.data(2))).toBe('data');
  });

  it('reset 之後乜都冇', () => {
    const a = makeStream(0x1111, 1000, 1);
    const s = new ReceiveSession();
    s.accept(a.data(1));
    s.accept(a.manifest({ flags: FLAG_GZIP }));
    s.reset();
    expect(s.sessionId).toBeNull();
    expect(s.decoder).toBeNull();
    expect(s.manifest).toBeNull();
    expect(s.accept(a.data(2))).toBe('started');
  });
});
