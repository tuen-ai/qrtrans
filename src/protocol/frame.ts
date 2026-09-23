import { crc32 } from './crc32';

/**
 * 幀格式 v2 —— 一幀 = 一個 QR 嘅 byte payload。全部多 byte 欄位一律 little-endian。
 *
 * 共通結構：
 * ```
 * [0]      magic 0x51 ('Q')
 * [1]      高 4 bit = 協定版本，低 4 bit = 幀類型
 * [2..3]   sessionId (uint16)
 * [4..]    類型專屬內容
 * [末 4]   CRC-32（覆蓋前面所有 byte）
 * ```
 *
 * ## v2 改咗乜：自述式 DATA 幀
 *
 * v1 嘅 DATA 幀淨係帶一個 seed，接收端**一定要**先收到一個 MANIFEST 幀
 * 先至知道 K 同 blockSize，喺嗰之前收到嘅 DATA 幀全部要掉。而 MANIFEST
 * 幀本身唔載任何資料，即係每 12 幀就有一幀係純開銷。
 *
 * v2 將「開始解碼所需嘅最少資料」（blockCount + payloadSize）搬入每一個
 * DATA 幀。blockSize 唔使傳 —— 由幀長度減表頭就推得返。咁樣：
 *
 *  - **第一個解到嘅幀就即刻開始砌**，唔會浪費任何幀
 *  - MANIFEST 由每 12 幀降到最疏每 32 幀，浪費嘅幀由 8.3% 跌到 3.1%
 *  - 表頭由 12 bytes 加到 20 bytes
 *
 * 淨計每幀有效載荷（極速檔位）：2695 → 2840 bytes，+5.4%。
 *
 * MANIFEST 剩返嘅嘢（檔名、MIME、SHA-256、gzip flag）淨係喺**完成嗰陣**
 * 先需要，所以疏啲送完全冇問題。
 */

export const MAGIC = 0x51;
/** v1 = 舊格式（DATA 幀唔自述）。舊版接收端會直接拒收 v2 幀，唔會出垃圾。 */
export const PROTOCOL_VERSION = 2;

export const FRAME_MANIFEST = 0;
export const FRAME_DATA = 1;

const HEADER_BYTES = 4;
const CRC_BYTES = 4;
/** DATA 幀專屬欄位：seed + blockCount + payloadSize */
const DATA_FIELDS = 12;

/** DATA 幀除咗 block 內容之外嘅固定開銷（byte）。 */
export const DATA_FRAME_OVERHEAD = HEADER_BYTES + DATA_FIELDS + CRC_BYTES; // 20

const SHA256_BYTES = 32;
/** MANIFEST 幀固定欄位：payloadSize + originalSize + blockCount + flags + sha256 + 兩個長度 byte */
const MANIFEST_FIXED = 4 + 4 + 4 + 1 + SHA256_BYTES + 1 + 1;

/** manifest flags */
export const FLAG_GZIP = 1 << 0;

/** 檔名 / MIME 喺幀入面各自最多 255 bytes（長度用 uint8 表示）。 */
const NAME_CAP = 255;
/** 截短檔名嗰陣，副檔名（連個點）喺呢個長度以內就保留 */
const EXT_KEEP_MAX = 16;

/** 最細嘅 block：LtEncoder 嘅下限，所有檔位都遠大過佢。 */
const MIN_BLOCK_SIZE = 4;

/**
 * 接收端肯接受嘅最大 block 數。發送端超過就唔准播（見 packFile）。
 *
 * 呢個係記憶體防線：接收端一見到第一個 DATA 幀就會照佢講嘅 K 開解碼器。
 * CRC-32 唔係認證 —— 一個特登砌出嚟（或者極罕有咁撞啱 CRC）嘅幀可以話
 * K = 四十億，冇上限嘅話接收端即刻配爆記憶體、成個分頁卡死。
 * 2^18 塊喺「穩陣」檔位已經係 160 MB，遠超呢個 app 實際用得著嘅範圍。
 */
export const MAX_BLOCK_COUNT = 1 << 18;

/** 原檔（解壓後）大細上限。解壓嗰陣亦會以 manifest 講嘅大細做硬上限。 */
export const MAX_ORIGINAL_SIZE = 1024 * 1024 * 1024;

/**
 * 隔幾多格插播一次 MANIFEST。
 *
 * 大檔案（K 大）疏啲送，慳頻寬；細檔案密啲送，因為佢可能喺幾十幀之內
 * 就傳完 —— 冇 manifest 就算 block 收齊都改唔到檔名、驗唔到 hash。
 *
 * **一定要同格數互質。** 一畫面排 N×N 格嘅時候，第 m 個 manifest 落喺
 * 第 `(m × period) mod 格數` 格。如果 period 同格數有公因數（例如 2×2
 * 配 period 32），manifest 就會**永遠釘死喺同一格**。嗰格一旦反光、
 * 失焦、或者 ROI 啱啱冇框到，block 收齊晒都攞唔到檔名同 SHA-256，
 * 永遠卡喺「等緊檔案資料」。互質就保證 manifest 輪流喺每一格出現。
 *
 * 接收端唔會讀呢個數，所以改佢唔影響協定兼容。
 */
export function manifestPeriod(blockCount: number, cells = 1): number {
  let period = Math.min(32, Math.max(4, Math.ceil(blockCount / 6)));
  while (gcd(period, cells) !== 1) period++;
  return period;
}

function gcd(a: number, b: number): number {
  while (b !== 0) [a, b] = [b, a % b];
  return a;
}

/** DATA 幀入面已經帶咗、足以開始解碼嘅資料。 */
export interface StreamInfo {
  blockCount: number;
  blockSize: number;
  payloadSize: number;
}

/** 完成傳輸先至需要嘅資料，由 MANIFEST 幀帶。 */
export interface Manifest extends StreamInfo {
  /** 原始檔案長度（解壓後） */
  originalSize: number;
  /** 見 FLAG_* */
  flags: number;
  /** 原始檔案嘅 SHA-256（32 bytes） */
  sha256: Uint8Array;
  fileName: string;
  mimeType: string;
}

export type DecodedFrame =
  | { kind: 'manifest'; sessionId: number; manifest: Omit<Manifest, 'blockSize'> }
  | { kind: 'data'; sessionId: number; seed: number; stream: StreamInfo; payload: Uint8Array };

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/** 轉 UTF-8 並截到 `cap` bytes；`encodeInto` 保證唔會切爛一個 codepoint。 */
function encodeUtf8Capped(s: string, cap: number): Uint8Array {
  const buf = new Uint8Array(cap);
  const { written } = textEncoder.encodeInto(s, buf);
  return buf.subarray(0, written);
}

/**
 * 檔名專用嘅截短：**保留副檔名**，截走主檔名嘅尾。
 *
 * 中文字一個 3 bytes，85 個字就爆 255 —— 而 macOS / Windows 容許嘅長度
 * 遠長過呢個數，所以長中文檔名好常見。直接截尾會斬走 `.pdf`，接收端
 * 下載落嚟就變成開唔到嘅無副檔名檔案。
 */
function encodeFileName(name: string): Uint8Array {
  const full = textEncoder.encode(name);
  if (full.length <= NAME_CAP) return full;

  const dot = name.lastIndexOf('.');
  if (dot > 0) {
    const ext = textEncoder.encode(name.slice(dot));
    if (ext.length <= EXT_KEEP_MAX) {
      const stem = encodeUtf8Capped(name.slice(0, dot), NAME_CAP - ext.length);
      const out = new Uint8Array(stem.length + ext.length);
      out.set(stem);
      out.set(ext, stem.length);
      return out;
    }
  }
  return encodeUtf8Capped(name, NAME_CAP);
}

function writeHeader(view: DataView, type: number, sessionId: number): void {
  view.setUint8(0, MAGIC);
  view.setUint8(1, (PROTOCOL_VERSION << 4) | (type & 0x0f));
  view.setUint16(2, sessionId & 0xffff, true);
}

function sealCrc(bytes: Uint8Array): Uint8Array {
  const end = bytes.length - CRC_BYTES;
  const sum = crc32(bytes, 0, end);
  new DataView(bytes.buffer, bytes.byteOffset).setUint32(end, sum, true);
  return bytes;
}

/** 編碼一個 MANIFEST 幀。 */
export function encodeManifestFrame(sessionId: number, m: Manifest): Uint8Array {
  if (m.sha256.length !== SHA256_BYTES) {
    throw new RangeError(`sha256 必須係 ${SHA256_BYTES} bytes，收到 ${m.sha256.length}`);
  }
  const name = encodeFileName(m.fileName);
  const mime = encodeUtf8Capped(m.mimeType, NAME_CAP);

  const total = HEADER_BYTES + MANIFEST_FIXED + name.length + mime.length + CRC_BYTES;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);

  writeHeader(view, FRAME_MANIFEST, sessionId);
  let o = HEADER_BYTES;
  view.setUint32(o, m.payloadSize, true); o += 4;
  view.setUint32(o, m.originalSize, true); o += 4;
  view.setUint32(o, m.blockCount, true); o += 4;
  view.setUint8(o, m.flags & 0xff); o += 1;
  out.set(m.sha256, o); o += SHA256_BYTES;
  view.setUint8(o, name.length); o += 1;
  out.set(name, o); o += name.length;
  view.setUint8(o, mime.length); o += 1;
  out.set(mime, o); o += mime.length;

  return sealCrc(out);
}

/**
 * 編碼一個 DATA 幀。`block` 會原封不動抄入去，佢嘅長度就係 blockSize ——
 * 所以 blockSize 唔使佔表頭位置，接收端由幀長度減返 20 就得。
 */
export function encodeDataFrame(
  sessionId: number,
  seed: number,
  stream: Pick<StreamInfo, 'blockCount' | 'payloadSize'>,
  block: Uint8Array,
): Uint8Array {
  const out = new Uint8Array(DATA_FRAME_OVERHEAD + block.length);
  const view = new DataView(out.buffer);
  writeHeader(view, FRAME_DATA, sessionId);
  let o = HEADER_BYTES;
  view.setUint32(o, seed >>> 0, true); o += 4;
  view.setUint32(o, stream.blockCount, true); o += 4;
  view.setUint32(o, stream.payloadSize, true); o += 4;
  out.set(block, o);
  return sealCrc(out);
}

/**
 * 解碼任何一幀。**任何一點對唔上就回傳 `null`** —— 呼叫者直接掉咗佢就算。
 * 相機喺高速閃爍下拍到半新半舊嘅畫面係常態，掉幀完全無傷（fountain code
 * 會源源不絕再送），但收咗一個壞包入解碼器就會靜靜雞污染還原結果。
 */
export function decodeFrame(bytes: Uint8Array): DecodedFrame | null {
  if (bytes.length < HEADER_BYTES + CRC_BYTES) return null;
  if (bytes[0] !== MAGIC) return null;

  const versionAndType = bytes[1]!;
  if (versionAndType >>> 4 !== PROTOCOL_VERSION) return null;
  const type = versionAndType & 0x0f;

  const end = bytes.length - CRC_BYTES;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  if (view.getUint32(end, true) !== crc32(bytes, 0, end)) return null;

  const sessionId = view.getUint16(2, true);

  if (type === FRAME_DATA) {
    if (bytes.length <= DATA_FRAME_OVERHEAD) return null;
    let o = HEADER_BYTES;
    const seed = view.getUint32(o, true); o += 4;
    const blockCount = view.getUint32(o, true); o += 4;
    const payloadSize = view.getUint32(o, true); o += 4;

    // blockSize 由幀長度推導 —— 唔使佔表頭位
    const blockSize = end - o;
    if (!isSaneStream(blockCount, blockSize, payloadSize)) return null;

    // 複製出嚟：來源 buffer 隨時會被 worker 重用
    const payload = bytes.slice(o, end);
    return { kind: 'data', sessionId, seed, stream: { blockCount, blockSize, payloadSize }, payload };
  }

  if (type === FRAME_MANIFEST) {
    let o = HEADER_BYTES;
    if (end - o < MANIFEST_FIXED) return null;
    const payloadSize = view.getUint32(o, true); o += 4;
    const originalSize = view.getUint32(o, true); o += 4;
    const blockCount = view.getUint32(o, true); o += 4;
    const flags = view.getUint8(o); o += 1;
    const sha256 = bytes.slice(o, o + SHA256_BYTES); o += SHA256_BYTES;

    const nameLen = view.getUint8(o); o += 1;
    if (o + nameLen + 1 > end) return null;
    const fileName = textDecoder.decode(bytes.subarray(o, o + nameLen)); o += nameLen;

    const mimeLen = view.getUint8(o); o += 1;
    if (o + mimeLen > end) return null;
    const mimeType = textDecoder.decode(bytes.subarray(o, o + mimeLen));

    if (blockCount < 1 || blockCount > MAX_BLOCK_COUNT || payloadSize < 1) return null;
    if (originalSize < 1 || originalSize > MAX_ORIGINAL_SIZE) return null;
    // 冇壓縮嘅話原檔就係 payload 本身，兩個數一定一樣
    if (!(flags & FLAG_GZIP) && originalSize !== payloadSize) return null;

    return {
      kind: 'manifest',
      sessionId,
      manifest: { payloadSize, originalSize, blockCount, flags, sha256, fileName, mimeType },
    };
  }

  return null;
}

/**
 * 基本合理性檢查 —— 壞資料會令接收端配錯記憶體。
 *
 * CRC 擋得住意外嘅壞幀，但擋唔住特登砌出嚟嘅幀；而接收端會照第一個
 * DATA 幀講嘅 K 開解碼器，所以 K 一定要有絕對上限（見 MAX_BLOCK_COUNT）。
 */
function isSaneStream(blockCount: number, blockSize: number, payloadSize: number): boolean {
  if (blockCount < 1 || blockCount > MAX_BLOCK_COUNT) return false;
  if (blockSize < MIN_BLOCK_SIZE || payloadSize < 1) return false;
  // payload 一定要塞得落 blockCount 個 block，而且唔可以少過（blockCount - 1）個
  if (payloadSize > blockCount * blockSize) return false;
  if (payloadSize <= (blockCount - 1) * blockSize) return false;
  return true;
}
