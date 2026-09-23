import { FLAG_GZIP, MAX_BLOCK_COUNT, MAX_ORIGINAL_SIZE, type Manifest } from '../protocol/frame';
import { DEFAULT_MIME, sha256, transformBytes, type Bytes } from './bytes';

/**
 * 檔案打包：File → （可選 gzip）→ SHA-256 → manifest。
 *
 * **全程喺瀏覽器記憶體入面做，冇任何網絡請求。** 呢個檔案入面唔應該
 * 出現 fetch / XHR / WebSocket —— 檔案內容淨係會經螢幕上嘅 QR 離開。
 */

export type { Bytes } from './bytes';

/** 超過呢個大細就警告：K 太大會食好多記憶體，而且傳輸時間長到唔實際。 */
export const SOFT_SIZE_LIMIT = 8 * 1024 * 1024;

export interface Packed {
  manifest: Manifest;
  /** 真正經 QR 傳嘅 bytes（壓縮後，如果有壓縮） */
  payload: Bytes;
  /** 壓縮省咗幾多（0 = 冇壓縮） */
  compressionRatio: number;
}

/** 用瀏覽器原生 CompressionStream 做 gzip —— 唔使夾任何第三方庫。 */
function gzip(bytes: Bytes): Promise<Bytes> {
  return transformBytes(bytes, new CompressionStream('gzip'));
}

/**
 * 打包一個檔案，準備開始播。
 *
 * gzip 係「試咗先算」，而且比較嘅係**要播幾多幀**而唔係 byte 數：
 * 已壓縮嘅 jpg / mp4 / zip 好常見，gzip 頂多慳幾個 byte、一幀都慳唔到。
 * 嗰陣照用原檔 —— 幀數一樣，但接收端唔使多行一次解壓，亦唔使部機
 * 支援 DecompressionStream。
 */
export async function packFile(file: File, blockSize: number): Promise<Packed> {
  if (file.size > MAX_ORIGINAL_SIZE) {
    throw new RangeError(`檔案太大：上限 ${MAX_ORIGINAL_SIZE / 1024 / 1024} MB`);
  }
  const original = new Uint8Array(await file.arrayBuffer());
  if (original.length === 0) {
    throw new Error('空檔案冇嘢好傳');
  }

  const digest = await sha256(original);

  let payload = original;
  let flags = 0;
  try {
    const compressed = await gzip(original);
    if (Math.ceil(compressed.length / blockSize) < Math.ceil(original.length / blockSize)) {
      payload = compressed;
      flags |= FLAG_GZIP;
    }
  } catch {
    // 舊瀏覽器冇 CompressionStream —— 唔壓就算，唔好因為咁而用唔到
  }

  const blockCount = Math.ceil(payload.length / blockSize);
  if (blockCount > MAX_BLOCK_COUNT) {
    // 接收端會拒收咁大嘅串流（防壞幀令佢配爆記憶體），所以喺呢度就講明
    throw new RangeError(
      `檔案切出 ${blockCount} 個 block，超過上限 ${MAX_BLOCK_COUNT}。揀密啲嘅 QR 檔位，或者傳細啲嘅檔案。`,
    );
  }

  return {
    payload,
    compressionRatio: 1 - payload.length / original.length,
    manifest: {
      payloadSize: payload.length,
      originalSize: original.length,
      blockSize,
      blockCount,
      flags,
      sha256: digest,
      fileName: file.name || 'download.bin',
      mimeType: file.type || DEFAULT_MIME,
    },
  };
}
