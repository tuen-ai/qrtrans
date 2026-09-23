import { encodeDataFrame, manifestPeriod, type StreamInfo } from './frame';
import type { LtEncoder } from './lt-encoder';

/**
 * 發送端「每一格播乜」嘅規則。encode worker 同測試都用呢度，唔好各自抄一份 ——
 * 抄咗嘅話 worker 改咗、測試照過，等於冇測。
 *
 * **全域序號（serial）**：第 `frameIndex` 個畫面嘅第 `cell` 格係
 * `frameIndex × cells + cell`。serial 同時就係 DATA 幀嘅 seed，所以唔同
 * worker、唔同格永遠唔會撞 seed，亦唔使任何協調。
 *
 * 每 `period` 個 serial 插播一次 MANIFEST（period 同格數互質，見 `manifestPeriod`）。
 */

export function cellSerial(frameIndex: number, cells: number, cell: number): number {
  return frameIndex * cells + cell;
}

/**
 * 一個 encode worker 負責邊啲畫面：`workerId, workerId + workerCount, …`。
 *
 * 幾個 worker 之間唔使任何協調，就係靠呢個分工保證冇兩個 worker 產同一個
 * 畫面。分錯嘅話完全睇唔出（每個畫面照樣解得到），淨係會靜靜雞重複播
 * 同一批包，傳輸慢一倍 —— 所以一定要有測試守住。
 */
export class ScreenCursor {
  private nextIndex: number;

  constructor(
    workerId: number,
    private readonly workerCount: number,
  ) {
    this.nextIndex = workerId;
  }

  /** 攞下一個屬於呢個 worker 嘅全域畫面編號。 */
  take(): number {
    const index = this.nextIndex;
    this.nextIndex += this.workerCount;
    return index;
  }
}

export class FrameSchedule {
  readonly period: number;
  private readonly scratch: Uint8Array;

  constructor(
    private readonly encoder: LtEncoder,
    /** 已經編好嘅 MANIFEST 幀（成個 session 都係同一幀） */
    private readonly manifestFrame: Uint8Array,
    private readonly sessionId: number,
    private readonly stream: Pick<StreamInfo, 'blockCount' | 'payloadSize'>,
    cells: number,
  ) {
    this.period = manifestPeriod(stream.blockCount, cells);
    this.scratch = new Uint8Array(encoder.blockSize);
  }

  isManifest(serial: number): boolean {
    return serial % this.period === 0;
  }

  /**
   * 全域第 `serial` 格要播嘅幀 bytes。
   *
   * DATA 幀每次都係新配嘅陣列（可以放心 transfer）；MANIFEST 幀就係
   * 同一個共用物件，唔好改佢。
   */
  frameAt(serial: number): Uint8Array {
    if (this.isManifest(serial)) return this.manifestFrame;
    this.encoder.encodeSeed(serial, this.scratch);
    return encodeDataFrame(this.sessionId, serial, this.stream, this.scratch);
  }
}
