import type { DecodedFrame, Manifest, StreamInfo } from './frame';
import { LtDecoder } from './lt-decoder';

/** 陌生 session 嘅 DATA 幀要**連續**見到幾多個先當發送端換咗檔案 */
export const SESSION_SWITCH_THRESHOLD = 3;

/**
 * 一幀收咗之後發生咩事。
 *  - `started`：開咗一個新 session（第一次見到、或者切換咗），呢幀已經入咗新 decoder
 *  - `data`：DATA 幀入咗目前嘅 decoder
 *  - `manifest`：第一次收到目前 session 嘅 manifest
 *  - `ignored`：唔屬於目前 session、重複嘅 manifest、或者對唔上
 */
export type AcceptOutcome = 'started' | 'data' | 'manifest' | 'ignored';

type DataFrame = Extract<DecodedFrame, { kind: 'data' }>;

function sameStream(a: StreamInfo, b: StreamInfo): boolean {
  return a.blockCount === b.blockCount && a.blockSize === b.blockSize && a.payloadSize === b.payloadSize;
}

function streamKey(sessionId: number, s: StreamInfo): string {
  return `${sessionId}:${s.blockCount}:${s.blockSize}:${s.payloadSize}`;
}

/**
 * 接收端「信邊啲幀」嘅狀態機。唔掂 DOM，所以可以直接單元測試。
 *
 *  1. 第一個 DATA 幀定落 session（sessionId + 串流參數），即刻開 decoder ——
 *     v2 嘅 DATA 幀自述 K 同大細，唔使等 manifest。
 *  2. 之後 **sessionId 同串流參數全部**對得上先收。sessionId 得 16 bit，
 *     發送端換檔重播有 1/65536 機會撞號；淨睇 sessionId 就會將兩個檔案
 *     嘅包溝埋落同一個 decoder，最後砌出垃圾。
 *  3. 陌生幀要**連續**見到 `SESSION_SWITCH_THRESHOLD` 個先切換。發送端真係
 *     換咗檔案嘅話，舊嘅幀即刻消失，好快就夠數；但如果鏡頭同時影到兩部機，
 *     兩邊嘅幀會交替出現 —— 用累積次數嘅話就會不停來回切換，每次都將收咗
 *     一半嘅進度扔咗，永遠收唔完。
 *  4. MANIFEST 唔會開 decoder；佢只喺已經有 session 而且參數對得上先收。
 */
export class ReceiveSession {
  sessionId: number | null = null;
  /** 由 DATA 幀自述嘅資料 —— 收到第一幀就有 */
  stream: StreamInfo | null = null;
  /** 由 MANIFEST 幀帶嘅檔案資料 —— 完成前一定要有 */
  manifest: Manifest | null = null;
  decoder: LtDecoder | null = null;

  private foreignKey: string | null = null;
  private foreignStreak = 0;

  /** block 收齊晒，而且有埋檔名同 SHA-256，可以還原檔案。 */
  get readyToFinish(): boolean {
    return this.decoder !== null && this.decoder.isComplete && this.manifest !== null;
  }

  reset(): void {
    this.sessionId = null;
    this.stream = null;
    this.manifest = null;
    this.decoder = null;
    this.foreignKey = null;
    this.foreignStreak = 0;
  }

  accept(frame: DecodedFrame): AcceptOutcome {
    return frame.kind === 'manifest'
      ? this.acceptManifest(frame.sessionId, frame.manifest)
      : this.acceptData(frame);
  }

  private acceptData(frame: DataFrame): AcceptOutcome {
    if (
      this.decoder &&
      this.stream &&
      this.sessionId === frame.sessionId &&
      sameStream(this.stream, frame.stream)
    ) {
      this.foreignStreak = 0;
      // 收齊咗之後嘅幀冇用：一律當 ignored，令「完成」呢個狀態轉變只會
      // 報一次。一個相機幀可以帶幾格，唔咁做嘅話完成嗰幀其餘幾格會令
      // 接收端重複還原成個檔案（每次都要解壓兼計 SHA-256）
      if (this.decoder.isComplete) return 'ignored';
      this.decoder.push(frame.seed, frame.payload);
      return 'data';
    }

    if (this.sessionId !== null) {
      // 已經收緊另一個 session。發送端可能換咗檔案重播 —— 但都可能係
      // 一個誤解碼，所以要連續見到幾次先切換，唔好將收咗一半嘅進度扔咗
      const key = streamKey(frame.sessionId, frame.stream);
      this.foreignStreak = key === this.foreignKey ? this.foreignStreak + 1 : 1;
      this.foreignKey = key;
      if (this.foreignStreak < SESSION_SWITCH_THRESHOLD) return 'ignored';
    }

    // 先開 decoder 再改狀態：萬一配唔到記憶體，舊 session 原封不動
    let decoder: LtDecoder;
    try {
      decoder = new LtDecoder(frame.stream.blockCount, frame.stream.blockSize);
    } catch {
      return 'ignored';
    }
    this.sessionId = frame.sessionId;
    this.stream = frame.stream;
    this.manifest = null; // 新 session，舊檔案資料唔再算數
    this.decoder = decoder;
    this.foreignKey = null;
    this.foreignStreak = 0;
    decoder.push(frame.seed, frame.payload);
    return 'started';
  }

  private acceptManifest(sessionId: number, m: Omit<Manifest, 'blockSize'>): AcceptOutcome {
    // 未見過任何 DATA 幀就唔好認 —— blockSize 只有 DATA 幀先知
    if (this.sessionId !== sessionId || !this.stream) return 'ignored';
    if (this.manifest) return 'ignored'; // 已經有咗，之後嘅插播唔使理
    if (m.blockCount !== this.stream.blockCount || m.payloadSize !== this.stream.payloadSize) {
      return 'ignored'; // 同 DATA 幀講嘅對唔上，寧可等下一個
    }
    this.manifest = { ...m, blockSize: this.stream.blockSize };
    return 'manifest';
  }
}
