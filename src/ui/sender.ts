import { packFile, SOFT_SIZE_LIMIT, type Packed } from '../codec/pack';
import { manifestPeriod } from '../protocol/frame';
import {
  PROFILES,
  DEFAULT_PROFILE,
  getProfile,
  type ProfileId,
  type QrProfile,
} from '../render/qr-encode';
import { QrPainter } from '../render/qr-painter';
import { cameraPxPerModule, gridFit, MIN_PX_PER_MODULE } from '../render/grid-advice';
import { ScreenWakeLock } from '../render/wake-lock';
import { StatsPanel, RateMeter, formatBytes, formatRate, formatDuration } from './stats';
import { must, setMessage } from './dom';
import { errorMessage, formatSessionId } from '../util';
import type { FromWorker, StartMessage, ToWorker } from '../workers/encode.worker';
import { spawnWorker } from '../workers/spawn';
import encodeWorkerUrl from '../workers/encode.worker.ts?worker&url';

/**
 * 發送端：揀檔案 → 打包 → 開 worker 產 QR → 逐幀閃。
 *
 * 主線程喺播放期間每幀只做：`painter.setMatrix()`（模組寫入 ImageData）、
 * `painter.draw()`（放大畫出嚟）、ack 返畀 worker，同埋更新記憶體入面嘅
 * 統計。fountain 產包同 QR 編碼呢啲重工全部喺 worker，所以幀率好穩。
 */

/** 預先準備幾多幀。太少會斷流，太多食記憶體又令 stop 反應慢。 */
const PREBUFFER = 8;

/**
 * 一個編碼 worker 每秒編幾多個 QR 就要開第二個。
 *
 * 釘死 mask 之後單核已經好夠（最密 v40 實測 2.3 ms/個 ≈ 400 個/秒），
 * 呢度留返一半餘裕。每個 worker 都要抄一份 payload，所以唔好無謂開。
 */
const CODES_PER_WORKER = 200;

/** 估計要播幾多幀：實測掉幀之下大約 1.5 × K */
const FRAMES_PER_BLOCK_ESTIMATE = 1.5;

/** 非全螢幕時 QR 最多佔視窗高度幾多（留返位畀統計面板同掣） */
const STAGE_HEIGHT_FRACTION = 0.62;
/** `.qr-stage` 上下左右 padding 加埋（style.css 12px × 2）；全螢幕時係 0 */
const STAGE_PADDING = 24;

/** 用戶睇過閃光警告並確認咗（只問一次） */
const FLASH_ACK_KEY = 'qrtrans.flash-warning-ack';
const FLASH_CONFIRM =
  '播放嗰陣個 QR 會高速閃爍（每秒 10–60 次，黑白高對比），有機會誘發光敏性癲癇。\n\n' +
  '有光敏病史嘅人請唔好望住個螢幕。確定開始？';

function encodeWorkerCount(targetFps: number, grid: number): number {
  const cores = navigator.hardwareConcurrency || 4;
  if (cores <= 2) return 1;
  // 每秒要編碼嘅 QR 數 = fps × grid²
  return targetFps * grid * grid > CODES_PER_WORKER ? 2 : 1;
}

/** 一句話講呢個「密度 × 格數」組合實唔實際（計法見 grid-advice.ts）。 */
function gridAdvice(profile: QrProfile, grid: number): string {
  const px = cameraPxPerModule(profile, grid).toFixed(1);
  switch (gridFit(profile, grid)) {
    case 'fail':
      return `⚠ 1080p 鏡頭得 ${px} px/模組 —— 實測低過 ${MIN_PX_PER_MODULE} 就解唔到。揀疏啲嘅密度或者少啲格。`;
    case 'tight':
      return `1080p 鏡頭約 ${px} px/模組 —— 啱啱夠，要拿穩部機。`;
    case 'ok':
      return `1080p 鏡頭約 ${px} px/模組，有餘裕。`;
  }
}

const STAT_KEYS = [
  '檔案',
  '原始大細',
  '實際傳送',
  'BLOCK LEN',
  'BLOCK 數 (K)',
  '目標 FPS',
  '實際 FPS',
  '已播幀數',
  '理論吞吐',
  'ELAPSED',
  'SESSION',
  '緩衝',
] as const;

interface QueuedFrame {
  size: number;
  modules: Uint8Array;
  grid: number;
  /** 邊個 worker 產嘅 —— 消耗咗要 ack 返畀佢 */
  source: Worker;
}

/** 播緊嘅嘢。**一定要用開始嗰陣定落嘅值**，唔好播到一半再讀返個下拉選單。 */
interface Playback {
  profile: QrProfile;
  grid: number;
  /** 扣走 manifest 插播之後，有幾多成嘅格真係載資料（計理論吞吐） */
  dataFraction: number;
}

export class SenderView {
  private readonly setupEl: HTMLElement;
  private readonly playingEl: HTMLElement;
  private readonly dropZone: HTMLElement;
  private readonly fileInput: HTMLInputElement;
  private readonly profileSelect: HTMLSelectElement;
  private readonly profileHint: HTMLElement;
  private readonly gridSelect: HTMLSelectElement;
  private readonly gridHint: HTMLElement;
  private readonly fpsSelect: HTMLSelectElement;
  private readonly startBtn: HTMLButtonElement;
  private readonly stopBtn: HTMLButtonElement;
  private readonly fullscreenBtn: HTMLButtonElement;
  private readonly errorEl: HTMLElement;
  /** 播放期間嘅提示（setup 面板收埋咗，錯誤寫落嗰度用戶睇唔到） */
  private readonly playNoticeEl: HTMLElement;
  private readonly stage: HTMLElement;
  private readonly painter: QrPainter;
  private readonly stats: StatsPanel;

  private file: File | null = null;
  private workers: Worker[] = [];
  private queue: QueuedFrame[] = [];
  private rafId: number | null = null;
  private resizeObserver: ResizeObserver | null = null;
  /** 上次量尺寸嗰陣係幾多個模組；變咗就要重新量 */
  private sizedFor = 0;

  private playback: Playback | null = null;
  /** 打包緊（gzip + SHA-256 大檔案要幾百毫秒） */
  private packing = false;
  /**
   * 每次 start / stop 都遞增。打包係 async 嘅，完成嗰陣如果對唔上，
   * 即係期間用戶已經撳咗停止、轉咗 tab、或者換咗檔案 —— 唔好照播。
   */
  private startSeq = 0;

  private startedAt = 0;
  private framesShown = 0;
  private lastFrameAt = 0;
  private readonly fpsMeter = new RateMeter();
  /** 播放期間唔畀螢幕熄／變暗 —— 一暗 QR 就解唔到 */
  private readonly wakeLock = new ScreenWakeLock();
  private targetFps = 30;

  constructor(root: HTMLElement) {
    this.setupEl = must(root, '#send-setup');
    this.playingEl = must(root, '#send-playing');
    this.dropZone = must(root, '#drop-zone');
    this.fileInput = must(root, '#file-input');
    this.profileSelect = must(root, '#profile-select');
    this.profileHint = must(root, '#profile-hint');
    this.gridSelect = must(root, '#grid-select');
    this.gridHint = must(root, '#grid-hint');
    this.fpsSelect = must(root, '#fps-select');
    this.startBtn = must(root, '#send-start');
    this.stopBtn = must(root, '#send-stop');
    this.fullscreenBtn = must(root, '#send-fullscreen');
    this.errorEl = must(root, '#send-error');
    this.playNoticeEl = must(root, '#send-play-notice');
    this.stage = must(root, '#qr-stage');

    this.painter = new QrPainter(must<HTMLCanvasElement>(root, '#qr-canvas'));
    this.stats = new StatsPanel(must(root, '#send-stats'), STAT_KEYS);

    this.buildProfileOptions();
    this.wireFilePicking();

    this.profileSelect.addEventListener('change', () => this.onProfileChange());
    this.gridSelect.addEventListener('change', () => this.onProfileChange());
    this.fpsSelect.addEventListener('change', () => {
      this.targetFps = Number(this.fpsSelect.value);
      this.stats.set('目標 FPS', String(this.targetFps));
      if (this.file) this.showFileSummary(this.file);
    });
    this.startBtn.addEventListener('click', () => void this.start());
    this.stopBtn.addEventListener('click', () => this.stop());

    // iPhone Safari 只准 <video> 全螢幕，個掣撳咗都冇反應 —— 唔好擺個假掣出嚟
    this.fullscreenBtn.hidden =
      !document.fullscreenEnabled || typeof this.stage.requestFullscreen !== 'function';
    this.fullscreenBtn.addEventListener('click', () => this.toggleFullscreen());
    document.addEventListener('fullscreenchange', () => {
      this.fullscreenBtn.textContent = document.fullscreenElement ? '退出全螢幕' : '全螢幕';
      this.applySize();
    });
  }

  /** 打包緊或者播緊。 */
  get isBusy(): boolean {
    return this.playback !== null || this.packing;
  }

  // ── 設定階段 ──────────────────────────────────────────

  private buildProfileOptions(): void {
    for (const profile of Object.values(PROFILES)) {
      const opt = document.createElement('option');
      opt.value = profile.id;
      opt.textContent = `${profile.label} — v${profile.version}-${profile.level}，每幀 ${profile.blockSize} B`;
      this.profileSelect.append(opt);
    }
    // 手機螢幕細，QR 畫得細，v40 幾乎唔可能掃得到 —— 預設幫用戶降檔
    const isSmallScreen = Math.min(window.screen.width, window.screen.height) < 600;
    this.profileSelect.value = isSmallScreen ? 'safe' : DEFAULT_PROFILE;
    if (isSmallScreen) {
      // 手機做發送端：螢幕細，多格會令每格細到解唔到
      this.fpsSelect.value = '20';
      this.gridSelect.value = '1';
    }
    // 用戶喺系統揀咗「減少動態效果」：預設用最慢嘅閃爍（佢仲可以自己調高）
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      this.fpsSelect.value = '10';
    }
    this.targetFps = Number(this.fpsSelect.value);
    this.onProfileChange();
  }

  private onProfileChange(): void {
    const profile = getProfile(this.selectedProfileId());
    const grid = this.selectedGrid();
    this.profileHint.textContent = profile.hint;
    this.gridHint.textContent = gridAdvice(profile, grid);
    if (this.file) this.showFileSummary(this.file);
  }

  private selectedProfileId(): ProfileId {
    return this.profileSelect.value as ProfileId;
  }

  private selectedGrid(): number {
    return Number(this.gridSelect.value) || 1;
  }

  private wireFilePicking(): void {
    // 拖放區係一個 role="button" 嘅 div（唔係 <label>）：label 本身撳落就會
    // 開一次揀檔案，再加埋呢度嘅 click() 就會彈兩次
    this.dropZone.addEventListener('click', (e) => {
      if (e.target !== this.fileInput) this.fileInput.click();
    });
    this.dropZone.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        this.fileInput.click();
      }
    });
    this.fileInput.addEventListener('change', () => {
      const file = this.fileInput.files?.[0];
      if (file) this.acceptFile(file);
      // 清返，等用戶可以再揀同一個檔案（唔清嘅話唔會觸發 change）
      this.fileInput.value = '';
    });

    for (const type of ['dragenter', 'dragover'] as const) {
      this.dropZone.addEventListener(type, (e) => {
        e.preventDefault();
        this.dropZone.classList.add('dragover');
      });
    }
    for (const type of ['dragleave', 'drop'] as const) {
      this.dropZone.addEventListener(type, () => this.dropZone.classList.remove('dragover'));
    }
    this.dropZone.addEventListener('drop', (e) => {
      e.preventDefault();
      const file = e.dataTransfer?.files?.[0];
      if (file) this.acceptFile(file);
    });
  }

  private acceptFile(file: File): void {
    if (this.playback) return; // 播緊嘅時候 setup 面板根本睇唔到，保險起見
    if (this.packing) {
      // 打包到一半換咗檔案：當用戶改變主意，取消嗰次 start
      this.startSeq++;
      this.setPacking(false);
    }
    this.file = file;
    this.startBtn.disabled = false;
    this.hideError();
    this.showFileSummary(file);
    if (file.size > SOFT_SIZE_LIMIT) {
      this.showError(
        `${formatBytes(file.size)} 係大咗啲。傳得完，但要播好耐，而且接收端會食唔少記憶體。`,
      );
    }
  }

  private showFileSummary(file: File): void {
    const profile = getProfile(this.selectedProfileId());
    const cells = this.selectedGrid() ** 2;
    // 未壓縮前嘅粗略估算，畀用戶有個心理準備
    const blocks = Math.ceil(file.size / profile.blockSize);
    const seconds = (blocks * FRAMES_PER_BLOCK_ESTIMATE) / (this.targetFps * cells);
    const title = must<HTMLElement>(this.dropZone, '.dropzone-title');
    const hint = must<HTMLElement>(this.dropZone, '.dropzone-hint');
    title.textContent = file.name;
    hint.textContent = `${formatBytes(file.size)} · 約 ${blocks} 個 block · 估計 ${formatDuration(seconds * 1000)}（未計壓縮）`;
  }

  private setPacking(on: boolean): void {
    this.packing = on;
    this.startBtn.disabled = on || this.file === null;
    this.startBtn.textContent = on ? '打包緊…' : '開始播放';
  }

  // ── 播放 ──────────────────────────────────────────────

  private async start(): Promise<void> {
    if (!this.file || this.playback || this.packing) return;
    // 高對比高速閃爍有機會誘發光敏性癲癇：第一次播之前一定要用戶確認
    if (!flashWarningAcknowledged()) {
      if (!confirm(FLASH_CONFIRM)) return;
      acknowledgeFlashWarning();
    }
    const file = this.file;
    const profile = getProfile(this.selectedProfileId());
    const grid = this.selectedGrid();
    const seq = ++this.startSeq;
    this.hideError();
    this.setPacking(true);

    let packed: Packed;
    try {
      packed = await packFile(file, profile.blockSize);
    } catch (err) {
      if (seq !== this.startSeq) return;
      this.setPacking(false);
      this.showError(`打包失敗：${errorMessage(err)}`);
      return;
    }
    // 打包期間用戶撳咗停止、轉咗 tab、或者換咗檔案 —— 呢次 start 已經作廢
    if (seq !== this.startSeq) return;
    this.setPacking(false);
    this.beginPlayback(packed, profile, grid);
  }

  private beginPlayback(packed: Packed, profile: QrProfile, grid: number): void {
    const sessionId = crypto.getRandomValues(new Uint16Array(1))[0]!;
    const blockCount = packed.manifest.blockCount;

    this.playback = {
      profile,
      grid,
      dataFraction: 1 - 1 / manifestPeriod(blockCount, grid * grid),
    };
    this.queue = [];
    this.framesShown = 0;
    this.startedAt = performance.now();
    this.lastFrameAt = 0;
    const hadFocus = this.setupEl.contains(document.activeElement);
    this.setupEl.hidden = true;
    this.playingEl.hidden = false;
    setMessage(this.playNoticeEl, '');
    // 開始掣收埋咗：鍵盤／讀屏用戶嘅焦點唔好跌返去頁頂
    if (hadFocus) this.stopBtn.focus({ preventScroll: true });
    this.stage.scrollIntoView({ block: 'nearest' });

    this.stats.set('檔案', packed.manifest.fileName);
    this.stats.set('原始大細', formatBytes(packed.manifest.originalSize));
    const compressed = packed.compressionRatio > 0.01;
    this.stats.set(
      '實際傳送',
      compressed
        ? `${formatBytes(packed.payload.length)}（壓縮 ${(packed.compressionRatio * 100).toFixed(0)}%）`
        : formatBytes(packed.payload.length),
      compressed ? 'good' : 'plain',
    );
    this.stats.set('BLOCK LEN', `${packed.manifest.blockSize} B`);
    this.stats.set('BLOCK 數 (K)', String(blockCount));
    this.stats.set('目標 FPS', String(this.targetFps));
    this.stats.set('SESSION', formatSessionId(sessionId));
    this.stats.start();

    this.spawnEncoders(packed, profile, grid, sessionId);
    void this.wakeLock.request();
    this.observeResize();
    this.rafId = requestAnimationFrame((t) => this.tick(t));
  }

  private spawnEncoders(packed: Packed, profile: QrProfile, grid: number, sessionId: number): void {
    const workerCount = encodeWorkerCount(this.targetFps, grid);
    for (let i = 0; i < workerCount; i++) {
      const worker = spawnWorker(encodeWorkerUrl);
      worker.onmessage = (e: MessageEvent<FromWorker>) => this.onWorkerMessage(worker, e.data);
      worker.onerror = (e) => this.failPlayback(e.message || 'worker 出錯');

      const startMsg: StartMessage = {
        type: 'start',
        // 只有最後一個先可以 transfer —— 之前幾個要各自留一份
        payload: i === workerCount - 1 ? packed.payload : packed.payload.slice(),
        manifest: packed.manifest,
        profileId: profile.id,
        sessionId,
        workerId: i,
        workerCount,
        prebuffer: Math.max(2, Math.ceil(PREBUFFER / workerCount)),
        grid,
      };
      worker.postMessage(startMsg, [startMsg.payload.buffer]);
      this.workers.push(worker);
    }
  }

  private onWorkerMessage(source: Worker, msg: FromWorker): void {
    if (!this.workers.includes(source)) return; // 已經停咗嘅舊 worker
    if (msg.type === 'error') {
      this.failPlayback(msg.message);
      return;
    }
    this.queue.push({ size: msg.size, modules: msg.modules, grid: msg.grid, source });
  }

  /**
   * 每個顯示刷新叫一次。用累積時間去決定要唔要換下一幀 ——
   * 咁樣 30fps 目標喺 60Hz / 120Hz 螢幕上都準。
   */
  private tick(now: number): void {
    if (!this.playback) return;
    this.rafId = requestAnimationFrame((t) => this.tick(t));

    const interval = 1000 / this.targetFps;
    // 容忍一成誤差，唔好因為 rAF 差少少就跳過一整幀
    if (this.lastFrameAt !== 0 && now - this.lastFrameAt < interval * 0.9) return;

    const frame = this.queue.shift();
    if (!frame) return; // worker 未追到，今個刷新維持上一幀

    this.painter.setMatrix(frame.size, frame.modules, frame.grid);
    // 第一幀到咗（或者用戶轉咗檔位令 QR 版本變）之後先至知道要點樣量尺寸
    if (this.sizedFor !== this.painter.modulesPerSide) this.applySize();
    this.painter.draw();
    // ack 返畀產生呢一幀嗰個 worker，佢先會再產多一幀
    frame.source.postMessage({ type: 'ack' } satisfies ToWorker);

    this.lastFrameAt = now;
    this.framesShown++;
    this.fpsMeter.tick(now);
    this.updateLiveStats(now, this.playback);
  }

  private updateLiveStats(now: number, playback: Playback): void {
    const fps = this.fpsMeter.rate(now);
    this.stats.set('實際 FPS', fps.toFixed(1), fps >= this.targetFps * 0.9 ? 'good' : 'hot');
    this.stats.set('已播幀數', String(this.framesShown));
    this.stats.set('ELAPSED', formatDuration(now - this.startedAt));
    this.stats.set(
      '緩衝',
      `${this.queue.length} / ${PREBUFFER}${this.workers.length > 1 ? ` (${this.workers.length}w)` : ''}`,
      this.queue.length === 0 ? 'hot' : 'plain',
    );
    // 「理論吞吐」= 假設接收端一幀都唔漏嘅上限，用嚟同接收端實際 goodput 對比
    const cells = playback.grid * playback.grid;
    this.stats.set(
      '理論吞吐',
      formatRate(playback.profile.blockSize * this.targetFps * cells * playback.dataFraction),
    );
  }

  /**
   * 重新計 QR 顯示尺寸。
   *
   * 平時一定要由**闊度**同視窗高度去計，唔可以用 `.qr-stage` 嘅高度 ——
   * 個 stage 嘅高度係由入面個 canvas 撐起嘅，攞佢嚟計就會變成循環依賴，
   * canvas 會永遠卡喺 300px 預設值。
   *
   * 全螢幕就唔同：stage 由瀏覽器定死做成個螢幕咁大、冇 padding，統計面板
   * 同掣亦都唔喺畫面，所以直接用 stage 自己嘅闊高，唔好再留位。
   */
  private applySize = (): void => {
    if (this.painter.modulesPerSide === 0) return;
    const fullscreen = document.fullscreenElement === this.stage;
    const available = fullscreen
      ? Math.min(this.stage.clientWidth, this.stage.clientHeight)
      : Math.min(this.stage.clientWidth - STAGE_PADDING, window.innerHeight * STAGE_HEIGHT_FRACTION);
    this.painter.resize(Math.max(120, available), window.devicePixelRatio || 1);
    this.sizedFor = this.painter.modulesPerSide;
    this.painter.draw();
  };

  private observeResize(): void {
    this.resizeObserver?.disconnect();
    this.resizeObserver = new ResizeObserver(this.applySize);
    // 觀察 stage 嘅父元素：佢嘅闊度先係真正嘅可用空間
    this.resizeObserver.observe(this.stage.parentElement ?? this.stage);
    window.addEventListener('resize', this.applySize);
    this.applySize();
  }

  private toggleFullscreen(): void {
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => undefined);
      return;
    }
    if (typeof this.stage.requestFullscreen !== 'function') {
      setMessage(this.playNoticeEl, '呢個瀏覽器唔支援全螢幕。可以將視窗拉大啲代替。');
      return;
    }
    this.stage.requestFullscreen().catch(() => {
      setMessage(this.playNoticeEl, '開唔到全螢幕。可以將視窗拉大啲代替。');
    });
  }

  private failPlayback(message: string): void {
    this.stop();
    this.showError(`播放出錯：${message}`);
  }

  stop(): void {
    // 作廢任何打包緊嘅 start()
    this.startSeq++;
    this.setPacking(false);
    this.playback = null;
    this.wakeLock.release();
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    window.removeEventListener('resize', this.applySize);
    this.sizedFor = 0;

    for (const worker of this.workers) worker.terminate();
    this.workers = [];
    this.queue = [];

    this.stats.stop();
    this.painter.clear();
    setMessage(this.playNoticeEl, '');
    // 轉 tab／離開頁面都會叫 stop()：嗰陣焦點唔喺度，唔好搶走佢
    const hadFocus = this.playingEl.contains(document.activeElement);
    this.playingEl.hidden = true;
    this.setupEl.hidden = false;
    if (hadFocus) this.startBtn.focus({ preventScroll: true });
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
  }

  private showError(message: string): void {
    setMessage(this.errorEl, message);
  }

  private hideError(): void {
    setMessage(this.errorEl, '');
  }
}

function flashWarningAcknowledged(): boolean {
  try {
    return localStorage.getItem(FLASH_ACK_KEY) === '1';
  } catch {
    return false; // 私隱模式：每次都問，寧願煩少少
  }
}

function acknowledgeFlashWarning(): void {
  try {
    localStorage.setItem(FLASH_ACK_KEY, '1');
  } catch {
    // 記唔到就下次再問
  }
}
