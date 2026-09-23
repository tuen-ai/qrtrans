import { LtEncoder } from '../protocol/lt-encoder';
import { encodeManifestFrame, type Manifest } from '../protocol/frame';
import { FrameSchedule, cellSerial } from '../protocol/schedule';
import { encodeQrMatrix, getProfile, type ProfileId, type QrProfile } from '../render/qr-encode';
import { errorMessage } from '../util';

/**
 * 發送端 worker：不停產生 fountain 包 → 編成 QR 模組矩陣 → 送返主線程。
 *
 * 點解要放喺 worker：QR 編碼加 Reed-Solomon 每幀都要一至幾毫秒。放喺
 * 主線程做就一定 jank，QR 閃到唔穩定，相機一掃就掉幀。主線程淨係應該
 * 做「將模組寫入 ImageData 再放大畫出嚟」。
 *
 * **可以開幾個。** 每個 worker 只負責 `frameIndex % workerCount === workerId`
 * 嗰批幀，各自數自己嗰條。因為 fountain 包完全獨立、次序亦都無所謂，
 * 所以幾個 worker 之間唔使任何協調 —— 冇鎖、冇共享狀態、冇排序。
 *
 * 流量控制用 credit：主線程每消耗一幀就向**產生嗰個 worker** ack 一次，
 * 佢先再產多一幀。咁樣 queue 唔會愈積愈多食爆記憶體。
 */

export interface StartMessage {
  type: 'start';
  payload: Uint8Array;
  manifest: Manifest;
  profileId: ProfileId;
  sessionId: number;
  /** 呢個 worker 喺 pool 入面排第幾（0-based） */
  workerId: number;
  /** pool 一共幾多個 worker */
  workerCount: number;
  /** 呢個 worker 預先準備幾多幀 */
  prebuffer: number;
  /** 一畫面排 grid × grid 個獨立 QR */
  grid: number;
}

export type ToWorker = StartMessage | { type: 'ack' };

export interface FrameMessage {
  type: 'frame';
  /** 每個 QR 嘅模組邊長 */
  size: number;
  /** grid × grid 個 QR 嘅模組，順序平鋪 */
  modules: Uint8Array;
  grid: number;
}

export type FromWorker = FrameMessage | { type: 'error'; message: string };

interface Session {
  profile: QrProfile;
  grid: number;
  workerCount: number;
  schedule: FrameSchedule;
  /**
   * MANIFEST 幀成個 session 都一樣，所以佢嘅 QR 矩陣只需要編一次。
   * 細檔案嘅 manifest 每 4–5 格就出一次，唔 cache 就等於白白重編四分一嘅格。
   */
  manifestModules: Uint8Array;
}

let session: Session | null = null;
/** 呢個 worker 下一個要產嘅全域幀編號 */
let frameIndex = 0;
let credits = 0;
let pumping = false;

function post(msg: FromWorker, transfer: Transferable[] = []): void {
  (self as unknown as Worker).postMessage(msg, transfer);
}

/**
 * 產生下一「幀」（即係成個 grid × grid 嘅畫面），送返主線程。
 *
 * 一畫面入面每一格都係一個**完全獨立**嘅 fountain 包。接收端一次過解
 * 晒佢哋，實測多符號解碼幾乎唔使額外時間 —— 即係四個碼一個價。
 */
function produceFrame(s: Session): void {
  const { profile, grid, schedule } = s;
  const cells = grid * grid;
  const perCell = profile.size * profile.size;
  const modules = new Uint8Array(perCell * cells);

  for (let cell = 0; cell < cells; cell++) {
    const serial = cellSerial(frameIndex, cells, cell);
    const matrix = schedule.isManifest(serial)
      ? s.manifestModules
      : encodeQrMatrix(schedule.frameAt(serial), profile).modules;
    modules.set(matrix, cell * perCell);
  }

  post({ type: 'frame', size: profile.size, modules, grid }, [modules.buffer]);
  // 跳去下一個屬於自己嘅編號
  frameIndex += s.workerCount;
}

/**
 * 有 credit 就繼續產幀。每產一幀就讓返控制權出去（`setTimeout(0)`），
 * 否則 worker 會塞住自己嘅 message queue，收唔到 `ack`。
 */
function pump(): void {
  if (pumping) return;
  pumping = true;
  const step = () => {
    if (!session || credits <= 0) {
      pumping = false;
      return;
    }
    try {
      produceFrame(session);
      credits--;
    } catch (err) {
      post({ type: 'error', message: errorMessage(err) });
      session = null;
      pumping = false;
      return;
    }
    setTimeout(step, 0);
  };
  step();
}

function startSession(msg: StartMessage): Session {
  const profile = getProfile(msg.profileId);
  const encoder = new LtEncoder(msg.payload, msg.manifest.blockSize);
  const manifestFrame = encodeManifestFrame(msg.sessionId, msg.manifest);
  if (manifestFrame.length > profile.capacity) {
    throw new Error(
      `manifest 幀 ${manifestFrame.length} bytes 塞唔落 ${profile.label}（${profile.capacity} bytes）—— 檔名太長？`,
    );
  }
  const cells = msg.grid * msg.grid;
  return {
    profile,
    grid: msg.grid,
    workerCount: msg.workerCount,
    schedule: new FrameSchedule(encoder, manifestFrame, msg.sessionId, msg.manifest, cells),
    manifestModules: encodeQrMatrix(manifestFrame, profile).modules,
  };
}

self.onmessage = (event: MessageEvent<ToWorker>) => {
  const msg = event.data;

  if (msg.type === 'start') {
    try {
      session = startSession(msg);
      frameIndex = msg.workerId;
      credits = msg.prebuffer;
      pump();
    } catch (err) {
      post({ type: 'error', message: errorMessage(err) });
      session = null;
    }
    return;
  }

  if (msg.type === 'ack') {
    credits++;
    pump();
  }
};
