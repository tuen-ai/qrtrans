import { Camera, FATAL_CAMERA_ERRORS, listCameras, type CameraOption } from '../render/camera';
import { ScreenWakeLock } from '../render/wake-lock';
import { decodeFrame, FLAG_GZIP } from '../protocol/frame';
import { expectedPackets } from '../protocol/lt-decoder';
import { ReceiveSession } from '../protocol/session';
import { canGunzip, displayText, safeFileName, unpackPayload, type Unpacked } from '../codec/unpack';
import { StatsPanel, RateMeter, formatBytes, formatRate, formatDuration } from './stats';
import { must, setMessage } from './dom';
import { errorMessage, formatSessionId } from '../util';
import type { DecodeRequest, DecodeResponse, DecodeResult } from '../workers/decode.worker';
import { spawnWorker } from '../workers/spawn';
import decodeWorkerUrl from '../workers/decode.worker.ts?worker&url';

/**
 * 接收端：相機 → worker pool 解 QR → LT 解碼 → 還原檔案。
 *
 * 三個令佢快得起嚟嘅決定：
 *  1. **ROI 鎖定** —— 一解到就記住 QR 喺畫面邊度，之後淨係解嗰一小舊，
 *     解碼速度可以翻幾倍（對應畫面上嘅 LOCK 欄位）。
 *  2. **Worker pool 唔排隊** —— 全部 worker 忙就直接掉幀。排隊只會令
 *     延遲愈滾愈大，而掉幀對 fountain code 完全無傷。
 *  3. **統計節流** —— 每幀改 DOM 會實測拖低 decode fps。
 */

/** ROI 相對 QR 實際範圍放大幾多，畀手震留啲餘地 */
const ROI_MARGIN = 1.35;
/** 連續幾多幀解唔到就放棄 ROI，返去掃全畫面 */
const ROI_UNLOCK_MISSES = 15;
/** 送去解碼嘅圖最長邊上限；再大就淨係燒 CPU，對解碼率冇幫助 */
const MAX_DECODE_DIM = 1280;
/** 取幀 canvas 每邊對齊到幾多像素 —— ROI 每幀郁一兩個像素都唔使重配 */
const CAPTURE_CANVAS_STEP = 64;
/** 記住用戶揀咗邊個鏡頭，下次唔使再揀 */
const CAMERA_PREF_KEY = 'qrtrans.camera-device-id';

const STAT_KEYS = [
  'CAPTURE FPS',
  'CAPTURE MS',
  'DECODE FPS',
  'LOCK',
  'DROPPED',
  'GOODPUT',
  'ELAPSED',
  'FRAMES NEW/DUP/RED',
  '已解符號',
  'SESSION',
  'BLOCK LEN',
  'PAYLOAD',
] as const;

interface Region {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface PoolWorker {
  worker: Worker;
  busy: boolean;
  /** 送咗入去、未有回覆嘅請求（worker 死咗要清走） */
  pendingId: number | null;
}

interface InFlight {
  region: Region;
  /** 送入 worker 嗰張圖相對原始相機幀嘅縮放比例 */
  scale: number;
  /** 影嗰陣用緊邊一條鏡頭 stream（換過鏡頭嘅話，舊座標唔再作準） */
  cameraEpoch: number;
}

export class ReceiverView {
  private readonly setupEl: HTMLElement;
  private readonly scanningEl: HTMLElement;
  private readonly doneEl: HTMLElement;
  private readonly startBtn: HTMLButtonElement;
  private readonly stopBtn: HTMLButtonElement;
  private readonly againBtn: HTMLButtonElement;
  private readonly downloadBtn: HTMLButtonElement;
  private readonly errorEl: HTMLElement;
  /** 掃描期間嘅提示（setup 面板收埋咗，寫落 errorEl 用戶睇唔到） */
  private readonly noticeEl: HTMLElement;
  private readonly video: HTMLVideoElement;
  private readonly cameraPicker: HTMLElement;
  private readonly cameraSelect: HTMLSelectElement;
  private readonly cameraHint: HTMLElement;
  private readonly roiBox: HTMLElement;
  private readonly stage: HTMLElement;
  private readonly progressBar: HTMLElement;
  private readonly progressTrack: HTMLElement;
  private readonly progressLabel: HTMLElement;
  /** 讀屏軟件用嘅進度播報（每 10% 一次） */
  private readonly announceEl: HTMLElement;
  private lastAnnounced = -1;
  private readonly banner: HTMLElement;
  private readonly meta: HTMLElement;
  private readonly stats: StatsPanel;

  private readonly camera: Camera;
  /** 掃描期間唔畀螢幕熄 —— 一熄相機就停 */
  private readonly wakeLock = new ScreenWakeLock();
  private pool: PoolWorker[] = [];
  private readonly inflight = new Map<number, InFlight>();
  private requestId = 0;

  private capture: { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } | null = null;
  /** 取幀（drawImage + getImageData）平均幾多毫秒 —— 主線程上面最重嘅一步 */
  private captureMs = 0;

  private roi: Region | null = null;
  /** ROI 係按住幾多格 QR 定出嚟 —— 防止部分偵測令佢愈縮愈細 */
  private roiCells = 0;
  /** 一共解到幾多個 QR 符號（可以多過相機幀數，因為一幀有幾格） */
  private symbolsDecoded = 0;
  private missStreak = 0;
  private dropped = 0;
  private startedAt = 0;
  private readonly captureMeter = new RateMeter();
  private readonly decodeMeter = new RateMeter();

  private readonly session = new ReceiveSession();
  /** 呢次掃描已經行到還原嗰步（成功或者失敗都好），下次開鏡頭要由頭嚟 */
  private completed = false;
  /** 每次重新開始一次掃描就遞增；還原完嗰陣對唔上就唔好畫結果 */
  private scanId = 0;

  private result: Unpacked | null = null;
  private resultName = '';
  private objectUrl: string | null = null;
  private running = false;
  private starting = false;
  /**
   * 每次 start / teardown 都遞增。開鏡頭要等權限對話框，期間用戶可能已經
   * 撳咗停止或者轉咗 tab —— 等完對唔上就即刻收手，唔好喺背後偷偷開住鏡頭。
   */
  private epoch = 0;
  /** 每次換鏡頭遞增（見 InFlight.cameraEpoch） */
  private cameraEpoch = 0;
  /** 鏡頭俾系統截斷咗之後已經自動重開過一次 */
  private recoveredFromEnded = false;

  constructor(root: HTMLElement) {
    this.setupEl = must(root, '#recv-setup');
    this.scanningEl = must(root, '#recv-scanning');
    this.doneEl = must(root, '#recv-done');
    this.startBtn = must(root, '#recv-start');
    this.stopBtn = must(root, '#recv-stop');
    this.againBtn = must(root, '#recv-again');
    this.downloadBtn = must(root, '#recv-download');
    this.errorEl = must(root, '#recv-error');
    this.noticeEl = must(root, '#recv-notice');
    this.video = must(root, '#camera-video');
    this.cameraPicker = must(root, '#camera-picker');
    this.cameraSelect = must(root, '#camera-select');
    this.cameraHint = must(root, '#camera-hint');
    this.roiBox = must(root, '#roi-box');
    this.stage = must(root, '.camera-stage');
    this.progressBar = must(root, '#recv-progress');
    this.progressTrack = must(root, '#recv-progress-track');
    this.progressLabel = must(root, '#recv-progress-label');
    this.announceEl = must(root, '#recv-announce');
    this.banner = must(root, '#recv-banner');
    this.meta = must(root, '#recv-meta');
    this.stats = new StatsPanel(must(root, '#recv-stats'), STAT_KEYS);

    this.camera = new Camera(this.video, {
      onFrame: (now) => this.onCameraFrame(now),
      onError: (err) => this.fail(`取幀出錯：${errorMessage(err)}`),
      onEnded: () => void this.recoverCamera(),
    });

    this.startBtn.addEventListener('click', () => void this.start());
    this.stopBtn.addEventListener('click', () => this.stop());
    this.againBtn.addEventListener('click', () => void this.restart());
    this.downloadBtn.addEventListener('click', () => this.download());
    this.cameraSelect.addEventListener('change', () => void this.switchCamera(this.cameraSelect.value));
  }

  /** 開緊鏡頭或者掃緊。 */
  get isBusy(): boolean {
    return this.running || this.starting;
  }

  // ── 生命週期 ──────────────────────────────────────────

  private async start(): Promise<void> {
    if (this.running || this.starting) return;
    const epoch = ++this.epoch;
    this.starting = true;
    this.hideError();
    this.startBtn.disabled = true;

    // 停咗再開：之前收到嘅 block 仲喺度就接住收，唔好由頭嚟過（例如
    // 撳錯停止、或者轉咗去另一個 tab 再返嚟）。發送端真係換咗檔案嘅話，
    // ReceiveSession 會自己認得出同切換
    const resume = this.session.decoder !== null && !this.completed;
    if (!resume) this.resetSession();

    let opened: boolean;
    try {
      this.spawnPool();
      opened = await this.openCamera(epoch);
    } catch (err) {
      this.starting = false;
      if (epoch !== this.epoch) return;
      this.teardown();
      this.showError(this.explainCameraError(err));
      this.startBtn.disabled = false;
      return;
    }
    this.starting = false;
    // 開緊鏡頭嗰陣已經俾人叫停（stop() 已經收埋 pool 同 UI）
    if (epoch !== this.epoch) return;
    if (!opened) {
      this.teardown();
      this.startBtn.disabled = false;
      return;
    }

    void this.wakeLock.request();
    this.running = true;
    this.recoveredFromEnded = false;
    if (!resume) this.startedAt = performance.now();
    const hadFocus = this.setupEl.contains(document.activeElement) || this.doneEl.contains(document.activeElement);
    this.setupEl.hidden = true;
    this.doneEl.hidden = true;
    this.scanningEl.hidden = false;
    setMessage(this.noticeEl, '');
    // 開始掣收埋咗：鍵盤／讀屏用戶嘅焦點唔好跌返去頁頂
    if (hadFocus) this.stopBtn.focus({ preventScroll: true });
    this.stage.scrollIntoView({ block: 'nearest' });

    const s = this.camera.settings;
    if (!resume && s?.width && s.height) {
      this.progressLabel.textContent = `鏡頭 ${s.width}×${s.height}${s.frameRate ? ` @ ${Math.round(s.frameRate)}fps` : ''} · 搵緊 QR…`;
    }
    this.stats.start();
    this.updateLiveStats();
    // 一定要喺攞到權限之後先列鏡頭 —— 未授權嘅話 label 全部係空字串
    void this.populateCameraPicker();
  }

  /**
   * 開用戶上次揀嗰個鏡頭；嗰個鏡頭已經唔存在（USB 鏡頭拔咗、清過網站
   * 資料令 deviceId 變咗）就忘記佢，交返畀瀏覽器揀。唔咁做嘅話，每次
   * 開鏡頭都會用住個死咗嘅 deviceId 失敗，而揀鏡頭嘅選單又要開到鏡頭
   * 先會出現 —— 用戶會永遠卡死。
   */
  private async openCamera(epoch: number): Promise<boolean> {
    const preferred = preferredCameraId();
    if (!preferred) return this.camera.start();
    try {
      return await this.camera.start(preferred);
    } catch (err) {
      const name = err instanceof DOMException ? err.name : '';
      // 權限被拒就唔關揀邊個鏡頭事，試第個都冇用
      if (name === 'NotAllowedError') throw err;
      // 等緊嘅時候已經俾人叫停：唔好再開後備鏡頭，否則會喺背後開住個鏡頭
      if (epoch !== this.epoch) return false;
      // 個鏡頭已經唔存在就忘記佢；其他錯（例如暫時俾人佔用）就留住個選擇，今次先用預設
      if (name === 'OverconstrainedError' || name === 'NotFoundError') forgetCameraId();
      return this.camera.start();
    }
  }

  private async restart(): Promise<void> {
    this.releaseResult();
    this.doneEl.hidden = true;
    this.setupEl.hidden = false;
    this.startBtn.disabled = false;
    await this.start();
  }

  stop(): void {
    if (!this.running && !this.starting && this.pool.length === 0) return;
    this.starting = false;
    this.teardown();
    this.stats.stop();
    // 轉 tab／離開頁面都會叫 stop()：嗰陣焦點唔喺度，唔好搶走佢
    const hadFocus = this.scanningEl.contains(document.activeElement);
    this.scanningEl.hidden = true;
    setMessage(this.noticeEl, '');
    // 已經有結果嘅話唔好熄咗個完成畫面
    if (this.doneEl.hidden) {
      this.setupEl.hidden = false;
      this.startBtn.disabled = false;
      if (hadFocus) this.startBtn.focus({ preventScroll: true });
    }
  }

  /** 掃描途中出咗救唔返嘅錯：收皮，返去開始畫面講原因。 */
  private fail(message: string): void {
    if (!this.running) return;
    this.stop();
    this.showError(message);
  }

  private teardown(): void {
    this.epoch++;
    this.running = false;
    this.wakeLock.release();
    this.camera.stop();
    for (const pw of this.pool) pw.worker.terminate();
    this.pool = [];
    this.inflight.clear();
    this.resetRoi();
  }

  private resetSession(): void {
    this.session.reset();
    this.completed = false;
    this.scanId++;
    this.dropped = 0;
    this.missStreak = 0;
    this.symbolsDecoded = 0;
    this.captureMs = 0;
    this.requestId = 0;
    this.stats.reset();
    this.setProgress(0);
    this.progressLabel.textContent = '搵緊 QR…';
    this.lastAnnounced = -1;
    this.announceEl.textContent = '';
  }

  private setProgress(pct: number): void {
    this.progressBar.style.width = `${pct.toFixed(1)}%`;
    this.progressTrack.setAttribute('aria-valuenow', pct.toFixed(0));
    // 每 10% 讀一次就夠；逐幀讀會淹沒晒讀屏軟件
    const step = Math.floor(pct / 10);
    if (step !== this.lastAnnounced && step > 0 && step < 10) {
      this.lastAnnounced = step;
      this.announceEl.textContent = `已收大約 ${step * 10}%`;
    }
  }

  private resetRoi(): void {
    this.roi = null;
    this.roiCells = 0;
    this.missStreak = 0;
    this.roiBox.hidden = true;
  }

  private spawnPool(): void {
    const size = Math.min(4, Math.max(2, (navigator.hardwareConcurrency || 4) - 1));
    for (let i = 0; i < size; i++) {
      const worker = spawnWorker(decodeWorkerUrl);
      const pw: PoolWorker = { worker, busy: false, pendingId: null };
      worker.onmessage = (e: MessageEvent<DecodeResponse>) => {
        const msg = e.data;
        if (msg.type === 'fatal') this.onWorkerFailed(pw, msg.message);
        else this.onDecodeResult(pw, msg);
      };
      // 'error' 淨係會喺 worker 載入失敗／爆咗嗰陣嚟一次，之後佢就唔會再覆任何嘢
      worker.onerror = (e) => this.onWorkerFailed(pw, e.message || '解碼 worker 載入失敗');
      this.pool.push(pw);
    }
  }

  /**
   * 一個解碼 worker 用唔到喇。
   *
   * 唔可以淨係將佢標做「唔忙」—— 佢之後永遠唔會再覆，下一幀送入去就會
   * 變成永遠忙，全部 worker 都死晒之後就每一幀都掉，而畫面上完全冇錯誤，
   * 睇落同「未對準 QR」一模一樣。
   */
  private onWorkerFailed(pw: PoolWorker, reason: string): void {
    const index = this.pool.indexOf(pw);
    if (index < 0) return;
    this.pool.splice(index, 1);
    if (pw.pendingId !== null) this.inflight.delete(pw.pendingId);
    pw.worker.terminate();
    if (this.pool.length > 0) return; // 仲有其他 worker 頂住，繼續掃
    const message = `${reason}。請重新載入頁面；離線用緊嘅話，連一次網等離線快取補返。`;
    if (this.running) {
      this.fail(message);
    } else if (this.starting) {
      // 仲開緊鏡頭：等佢開完先講，唔好同 start() 搶住收皮
      this.epoch++;
      this.starting = false;
      this.teardown();
      this.startBtn.disabled = false;
      this.showError(message);
    }
  }

  // ── 鏡頭選擇 ──────────────────────────────────────────

  /**
   * 列出可用鏡頭。**一定要喺 `getUserMedia` 成功之後先叫** —— 未授權
   * 之前 `enumerateDevices()` 嘅 label 全部係空字串（瀏覽器防指紋追蹤），
   * 用戶就會見到一堆「鏡頭 1 / 鏡頭 2」揀唔落手。
   */
  private async populateCameraPicker(): Promise<void> {
    let cameras: CameraOption[] = [];
    try {
      cameras = await listCameras();
    } catch {
      // 列唔到就唔顯示選擇器，用預設鏡頭照掃
    }
    if (!this.running) return;

    // 得一個鏡頭就冇得揀，唔好嘥位
    if (cameras.length < 2) {
      this.cameraPicker.hidden = true;
      return;
    }

    const active = this.camera.activeDeviceId;
    this.cameraSelect.replaceChildren(
      ...cameras.map((cam) => {
        const opt = document.createElement('option');
        opt.value = cam.deviceId;
        opt.textContent = cam.score < 0 ? `${cam.label}（唔建議）` : cam.label;
        return opt;
      }),
    );
    if (active && cameras.some((c) => c.deviceId === active)) {
      this.cameraSelect.value = active;
    }

    const current = cameras.find((c) => c.deviceId === this.cameraSelect.value);
    this.cameraHint.textContent =
      current && current.score < 0
        ? '⚠ 超廣角／多鏡頭虛擬鏡頭會令 QR 變形又縮細，掃唔到就換返主鏡頭。'
        : '掃唔到就試下換另一個鏡頭 —— 超廣角唔適合掃 QR。';
    this.cameraPicker.hidden = false;
  }

  /**
   * 換鏡頭，但**保留已收到嘅進度**。
   *
   * LT 解碼器嘅狀態同用邊個鏡頭完全無關 —— 收到嘅 block 就係收到咗。
   * 所以掃到一半發現用緊超廣角，換過主鏡繼續掃就得，唔使由頭嚟過。
   * 但 ROI 要清 —— 換咗鏡頭之後視角同焦距都唔同，舊嗰個框已經冇意義。
   */
  private async switchCamera(deviceId: string): Promise<void> {
    if (!this.running || !deviceId) return;

    this.cameraSelect.disabled = true;
    setMessage(this.noticeEl, '');
    try {
      this.restartCameraStream();
      const opened = await this.camera.start(deviceId);
      if (!opened || !this.running) return;
      // 真係開到先記住：記低一個開唔到嘅鏡頭，下次一開就會失敗
      rememberCameraId(deviceId);
    } catch (err) {
      if (!this.running) return;
      setMessage(this.noticeEl, `換鏡頭失敗：${this.explainCameraError(err)}。已經用返預設鏡頭。`);
      // 盡量返返去預設鏡頭，唔好留低一個死咗嘅畫面
      try {
        const opened = await this.camera.start();
        if (!opened) return;
      } catch (fallbackErr) {
        this.fail(this.explainCameraError(fallbackErr));
        return;
      }
    } finally {
      this.cameraSelect.disabled = false;
    }
    await this.populateCameraPicker();
  }

  /** 停咗目前條鏡頭 stream 準備開過另一條；解碼進度原封不動。 */
  private restartCameraStream(): void {
    this.camera.stop();
    this.cameraEpoch++;
    this.resetRoi();
  }

  /**
   * 鏡頭俾系統截斷咗（例如另一個 app 攞咗鏡頭又放返）。自動重開一次，
   * 進度照留；再斷就要用戶自己處理。
   */
  private async recoverCamera(): Promise<void> {
    if (!this.running) return;
    if (this.recoveredFromEnded) {
      this.fail('鏡頭斷咗（可能俾第個 app 用緊，或者權限被收回）。收到嘅進度仲喺度，再開鏡頭就可以繼續。');
      return;
    }
    this.recoveredFromEnded = true;
    this.restartCameraStream();
    setMessage(this.noticeEl, '鏡頭斷咗，重新開緊…');
    try {
      const opened = await this.openCamera(this.epoch);
      if (opened && this.running) setMessage(this.noticeEl, '');
    } catch (err) {
      this.fail(`鏡頭斷咗而且開唔返：${this.explainCameraError(err)}。收到嘅進度仲喺度，再開鏡頭就可以繼續。`);
    }
  }

  // ── 取幀 → 解碼 ───────────────────────────────────────

  private onCameraFrame(now: number): void {
    if (!this.running) return;
    this.captureMeter.tick(now);

    const vw = this.camera.frameWidth;
    const vh = this.camera.frameHeight;
    if (vw === 0 || vh === 0) return;

    const free = this.pool.find((w) => !w.busy);
    if (!free) {
      // 全部 worker 忙 —— 掉咗佢。排隊只會令延遲愈滾愈大，
      // 而 fountain code 對掉幀完全免疫
      this.dropped++;
      return;
    }

    const region = this.clampRegion(this.roi ?? { x: 0, y: 0, w: vw, h: vh }, vw, vh);
    const scale = Math.min(1, MAX_DECODE_DIM / Math.max(region.w, region.h));
    const cw = Math.max(1, Math.round(region.w * scale));
    const ch = Math.max(1, Math.round(region.h * scale));

    const t0 = performance.now();
    const ctx = this.captureContext(cw, ch);
    ctx.drawImage(this.video, region.x, region.y, region.w, region.h, 0, 0, cw, ch);
    const image = ctx.getImageData(0, 0, cw, ch);
    const took = performance.now() - t0;
    this.captureMs = this.captureMs === 0 ? took : this.captureMs * 0.9 + took * 0.1;

    const id = ++this.requestId;
    free.busy = true;
    free.pendingId = id;
    this.inflight.set(id, { region, scale, cameraEpoch: this.cameraEpoch });

    const req: DecodeRequest = {
      type: 'decode',
      id,
      data: image.data,
      width: cw,
      height: ch,
    };
    free.worker.postMessage(req, [image.data.buffer]);
  }

  /**
   * 取幀用嘅 canvas，**只會變大、唔會變細**。
   *
   * ROI 跟住 zxing 報返嚟嘅角位計，每幀都會郁一兩個像素。每次改
   * `canvas.width/height` 都會釋放、重配兼清空成個 backing store ——
   * 實測每幀多蝕 2–3 ms。反正 drawImage / getImageData 都只係用左上角
   * 嗰舊，canvas 大過需要完全冇問題。
   */
  private captureContext(w: number, h: number): CanvasRenderingContext2D {
    if (!this.capture) {
      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext('2d', { alpha: false, willReadFrequently: true });
      if (!ctx) throw new Error('攞唔到取幀用嘅 2D context');
      this.capture = { canvas, ctx };
    }
    const { canvas, ctx } = this.capture;
    if (canvas.width < w || canvas.height < h) {
      canvas.width = Math.max(canvas.width, roundUp(w, CAPTURE_CANVAS_STEP));
      canvas.height = Math.max(canvas.height, roundUp(h, CAPTURE_CANVAS_STEP));
    }
    return ctx;
  }

  private onDecodeResult(pw: PoolWorker, msg: DecodeResult): void {
    pw.busy = false;
    pw.pendingId = null;
    const req = this.inflight.get(msg.id);
    this.inflight.delete(msg.id);
    if (!this.running) return;

    if (msg.symbols.length === 0) {
      this.missStreak++;
      if (this.roi && this.missStreak >= ROI_UNLOCK_MISSES) {
        // 用戶郁咗部機／發送端郁咗，返去掃全畫面重新搵
        this.resetRoi();
      }
      // 解唔到都要更新統計：瞄緊、失咗鎖、鏡頭有問題嗰陣先最需要睇數
      this.updateLiveStats();
      return;
    }

    this.missStreak = 0;
    // 一個相機幀可以帶返幾個獨立嘅 fountain 包（發送端排住 grid）——
    // decode fps 數嘅係相機幀，符號數另外計
    this.decodeMeter.tick(performance.now());
    this.symbolsDecoded += msg.symbols.length;

    // ROI 只喺「見到至少同以往一樣多格」嗰陣先更新。
    // 否則一個只解到一格嘅畫面就會令 ROI 縮到得嗰格咁細，
    // 之後永遠掃唔返其餘幾格 —— 一個會自我鎖死嘅陷阱。
    // 換鏡頭之前送出去嘅圖，座標係舊鏡頭嘅，唔可以攞嚟定 ROI
    if (
      req &&
      msg.box &&
      req.cameraEpoch === this.cameraEpoch &&
      msg.symbols.length >= this.roiCells
    ) {
      this.roiCells = msg.symbols.length;
      this.updateRoi(req, msg.box);
    }

    for (const bytes of msg.symbols) {
      this.handleFrame(bytes);
      if (!this.running) return; // 呢一格已經令傳輸完成，其餘幾格唔使理
    }
    this.updateLiveStats();
  }

  // ── ROI 鎖定 ─────────────────────────────────────────

  private updateRoi(req: InFlight, box: Region): void {
    const vw = this.camera.frameWidth;
    const vh = this.camera.frameHeight;
    if (vw === 0 || vh === 0) return;

    // box 係喺（已裁剪、已縮放）嗰張圖嘅座標，先換返做原始相機幀座標
    const cx = req.region.x + (box.x + box.w / 2) / req.scale;
    const cy = req.region.y + (box.y + box.h / 2) / req.scale;
    const w = (box.w / req.scale) * ROI_MARGIN;
    const h = (box.h / req.scale) * ROI_MARGIN;

    this.roi = this.clampRegion({ x: cx - w / 2, y: cy - h / 2, w, h }, vw, vh);
    this.paintRoiBox(this.roi);
  }

  private clampRegion(r: Region, vw: number, vh: number): Region {
    const w = Math.min(Math.max(16, Math.round(r.w)), vw);
    const h = Math.min(Math.max(16, Math.round(r.h)), vh);
    const x = Math.min(Math.max(0, Math.round(r.x)), vw - w);
    const y = Math.min(Math.max(0, Math.round(r.y)), vh - h);
    return { x, y, w, h };
  }

  /** 將 ROI 畫喺 video 上面。要處理 `object-fit: contain` 造成嘅黑邊。 */
  private paintRoiBox(roi: Region): void {
    const vw = this.camera.frameWidth;
    const vh = this.camera.frameHeight;
    const rect = this.stage.getBoundingClientRect();
    if (vw === 0 || vh === 0 || rect.width === 0) return;

    const scale = Math.min(rect.width / vw, rect.height / vh);
    const offsetX = (rect.width - vw * scale) / 2;
    const offsetY = (rect.height - vh * scale) / 2;

    this.roiBox.style.left = `${offsetX + roi.x * scale}px`;
    this.roiBox.style.top = `${offsetY + roi.y * scale}px`;
    this.roiBox.style.width = `${roi.w * scale}px`;
    this.roiBox.style.height = `${roi.h * scale}px`;
    this.roiBox.hidden = false;
  }

  // ── 幀處理 ────────────────────────────────────────────

  private handleFrame(bytes: Uint8Array): void {
    const frame = decodeFrame(bytes);
    if (!frame) return; // CRC 唔過 / 唔係我哋嘅幀 —— 靜靜哋掉咗佢

    const outcome = this.session.accept(frame);
    if (outcome === 'ignored') return;
    if (outcome === 'started') this.onSessionStarted();
    if (outcome === 'manifest') this.onManifest();
    if (this.session.decoder?.isComplete) void this.finish();
  }

  private onSessionStarted(): void {
    const { sessionId, stream } = this.session;
    if (sessionId === null || !stream) return;
    this.startedAt = performance.now();
    this.stats.set('SESSION', formatSessionId(sessionId));
    this.stats.set('BLOCK LEN', `${stream.blockSize} B`);
    this.stats.set('PAYLOAD', formatBytes(stream.payloadSize));
    this.progressLabel.textContent = `收緊 ${formatBytes(stream.payloadSize)}…`;
  }

  private onManifest(): void {
    const manifest = this.session.manifest;
    if (!manifest) return;
    this.progressLabel.textContent = `${safeFileName(manifest.fileName)} · ${formatBytes(manifest.originalSize)}`;
    // manifest 好早就到（每 4–33 格一次）：部機解唔到 gzip 嘅話即刻講，
    // 唔好等用戶掃足成個檔案先話失敗
    if (manifest.flags & FLAG_GZIP && !canGunzip()) {
      setMessage(
        this.noticeEl,
        '⚠ 呢個檔案係壓縮咗傳嘅，但呢個瀏覽器唔識解壓（要 iOS 16.4 / Chrome 80 或以上）。請更新瀏覽器，或者換部機接收。',
      );
    }
  }

  private async finish(): Promise<void> {
    if (!this.running) return;
    const { decoder, manifest } = this.session;
    if (!decoder?.isComplete) return;
    if (!manifest) {
      // Block 收齊咗但 manifest 未到（細檔案有機會咁）。繼續掃住等 ——
      // manifest 每 4–33 格就插播一次，好快就會嚟
      this.progressLabel.textContent = '資料收齊晒，等緊檔案資料…';
      return;
    }

    const elapsed = performance.now() - this.startedAt;
    const scan = this.scanId;
    this.completed = true;
    // 收皮之前寫低最後嘅數字（收皮會清走 ROI 狀態）
    this.updateLiveStats();
    // teardown 即刻將 running 設做 false —— 同一個相機幀入面其餘幾格
    // 就唔會再觸發多次 finish（每次都要成個檔案解壓兼計 SHA-256）
    this.teardown();
    this.stats.stop();
    this.setProgress(100);
    this.progressLabel.textContent = '還原緊檔案…';
    this.stopBtn.disabled = true;

    let unpacked: Unpacked;
    try {
      unpacked = await unpackPayload(decoder.assemble(manifest.payloadSize), manifest);
    } catch (err) {
      if (scan !== this.scanId) return;
      this.stopBtn.disabled = false;
      this.scanningEl.hidden = true;
      this.setupEl.hidden = false;
      this.startBtn.disabled = false;
      this.showError(`還原失敗：${errorMessage(err)}`);
      this.startBtn.focus({ preventScroll: true });
      return;
    }
    this.stopBtn.disabled = false;
    if (scan !== this.scanId) return; // 還原期間已經開始咗另一次掃描

    this.result = unpacked;
    this.resultName = safeFileName(manifest.fileName);
    this.scanningEl.hidden = true;
    this.doneEl.hidden = false;

    const rate = manifest.originalSize / (elapsed / 1000);
    this.banner.className = `done-banner ${unpacked.hashOk ? 'ok' : 'bad'}`;
    this.banner.textContent = unpacked.hashOk
      ? `✓ 傳輸完成 — ${formatBytes(manifest.originalSize)}，用咗 ${formatDuration(elapsed)}（${formatRate(rate)}）`
      : '⚠ 收齊咗，但 SHA-256 對唔上 — 檔案可能有損';
    // hash 對唔上就唔好用個大大嘅主要掣引人下載一個壞咗嘅檔案
    this.downloadBtn.textContent = unpacked.hashOk ? '下載檔案' : '照樣下載（可能有損）';
    this.downloadBtn.classList.toggle('primary', unpacked.hashOk);

    const rows = [
      `檔名：${this.resultName}`,
      `類型：${displayText(manifest.mimeType) || '未知'}`,
      `大細：${formatBytes(manifest.originalSize)}`,
      `Block：${manifest.blockCount} × ${manifest.blockSize} B`,
      `收到嘅幀：新 ${decoder.packetsNew} / 重複 ${decoder.packetsDup} / 冗餘 ${decoder.packetsRedundant}`,
      `SHA-256：${unpacked.actualHash}`,
    ];
    if (!unpacked.hashOk) rows.push(`發送端聲稱：${unpacked.expectedHash}`);

    this.meta.replaceChildren(
      ...rows.map((text) => {
        const div = document.createElement('div');
        div.textContent = text;
        return div;
      }),
    );
    // 用戶可能拿住部機對住螢幕、冇望住：焦點去下載掣，讀屏軟件會讀出結果
    (unpacked.hashOk ? this.downloadBtn : this.banner).focus({ preventScroll: true });
  }

  private download(): void {
    if (!this.result) return;
    this.revokeUrl();
    this.objectUrl = URL.createObjectURL(this.result.blob);

    const a = document.createElement('a');
    a.href = this.objectUrl;
    a.download = this.resultName;
    a.rel = 'noopener';
    document.body.append(a);
    a.click();
    a.remove();
    // 唔好即刻 revoke —— 部分瀏覽器要等下載真係開始咗先攞得到內容
    window.setTimeout(() => this.revokeUrl(), 60_000);
  }

  private revokeUrl(): void {
    if (this.objectUrl) {
      URL.revokeObjectURL(this.objectUrl);
      this.objectUrl = null;
    }
  }

  private releaseResult(): void {
    this.revokeUrl();
    this.result = null;
  }

  // ── 統計 ──────────────────────────────────────────────

  /**
   * 將最新數字寫入統計面板。`StatsPanel.set` 只係改記憶體，真正寫 DOM
   * 係 250ms 一次，所以每個解碼結果都叫都唔會拖慢解碼。
   */
  private updateLiveStats(): void {
    const now = performance.now();
    const capture = this.captureMeter.rate(now);
    const decode = this.decodeMeter.rate(now);

    this.stats.set('CAPTURE FPS', capture.toFixed(0));
    this.stats.set('CAPTURE MS', this.captureMs > 0 ? this.captureMs.toFixed(1) : '—', this.captureMs > 8 ? 'hot' : 'plain');
    // 一個相機幀可以帶返幾個符號（發送端排住 grid），所以除咗幀率之外
    // 仲要顯示每幀解到幾多格 —— 嗰個先係真正嘅資料流入倍數
    this.stats.set(
      'DECODE FPS',
      this.roiCells > 1 ? `${decode.toFixed(1)} × ${this.roiCells} 格` : decode.toFixed(1),
      decode > 5 ? 'good' : 'hot',
    );
    this.stats.set('LOCK', this.roi ? '鎖定' : '搜尋中', this.roi ? 'good' : 'plain');
    this.stats.set('已解符號', String(this.symbolsDecoded));
    this.stats.set('DROPPED', String(this.dropped));
    this.stats.set('ELAPSED', formatDuration(now - this.startedAt));

    const decoder = this.session.decoder;
    if (!decoder) return;

    this.stats.set(
      'FRAMES NEW/DUP/RED',
      `${decoder.packetsNew}/${decoder.packetsDup}/${decoder.packetsRedundant}`,
    );
    const goodput = (decoder.solvedBlocks * decoder.blockSize) / ((now - this.startedAt) / 1000);
    this.stats.set('GOODPUT', formatRate(goodput), 'hot');

    // 用估算進度而唔係已解 block 數 —— 後者喺整個傳輸期間都會釘死喺 0%
    // 然後最後一刻彈到 100%（見 LtDecoder.estimatedProgress 嘅註釋）
    const pct = decoder.estimatedProgress * 100;
    this.setProgress(pct);
    const manifest = this.session.manifest;
    if (manifest && !decoder.isComplete) {
      this.progressLabel.textContent =
        `${safeFileName(manifest.fileName)} · 收到 ${decoder.packetsNew} / 約 ${Math.ceil(expectedPackets(decoder.blockCount))} 幀（${pct.toFixed(0)}%）`;
    }
  }

  // ── 雜項 ──────────────────────────────────────────────

  private explainCameraError(err: unknown): string {
    const name = err instanceof DOMException ? err.name : '';
    if (name === 'NotAllowedError') {
      return '你拒絕咗鏡頭權限。請喺瀏覽器網址列嘅權限設定度重新允許，然後再試。';
    }
    if (name === 'NotFoundError' || name === 'OverconstrainedError') {
      return '搵唔到可用嘅鏡頭。';
    }
    if (name === 'NotReadableError') {
      return '鏡頭俾第個 app 佔用緊。請關閉其他用緊鏡頭嘅程式再試。';
    }
    if (!window.isSecureContext) {
      return '鏡頭需要 HTTPS。請用 https 開頭嘅網址開呢一頁（localhost 例外）。';
    }
    if (FATAL_CAMERA_ERRORS.has(name)) return '開唔到鏡頭。';
    return errorMessage(err);
  }

  private showError(message: string): void {
    setMessage(this.errorEl, message);
  }

  private hideError(): void {
    setMessage(this.errorEl, '');
  }
}

function roundUp(n: number, step: number): number {
  return Math.ceil(n / step) * step;
}

/**
 * 記住／讀返／忘記用戶揀咗邊個鏡頭。
 *
 * deviceId 喺同一個 origin 之下係穩定嘅（清網站資料或者重新授權會變），
 * 所以記得住。萬一變咗，`openCamera()` 會忘記佢再交返畀瀏覽器揀。
 * localStorage 喺私隱模式會掟錯，所以全部包住。
 */
function preferredCameraId(): string | null {
  try {
    return localStorage.getItem(CAMERA_PREF_KEY);
  } catch {
    return null;
  }
}

function rememberCameraId(deviceId: string): void {
  try {
    localStorage.setItem(CAMERA_PREF_KEY, deviceId);
  } catch {
    // 記唔到就下次再揀，唔係大問題
  }
}

function forgetCameraId(): void {
  try {
    localStorage.removeItem(CAMERA_PREF_KEY);
  } catch {
    // 同上
  }
}
