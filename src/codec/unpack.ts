import { FLAG_GZIP, type Manifest } from '../protocol/frame';
import { DEFAULT_MIME, sha256, toHex, transformBytes, type Bytes } from './bytes';

/**
 * 還原：payload →（解 gzip）→ 驗 SHA-256 → Blob。
 *
 * 同 pack.ts 一樣，全程本機，零網絡。
 */

export { toHex } from './bytes';

export interface Unpacked {
  blob: Blob;
  bytes: Bytes;
  /** SHA-256 對唔對得上原檔 */
  hashOk: boolean;
  /** 收到嘅 hash（十六進位，出錯時顯示畀用戶睇） */
  expectedHash: string;
  actualHash: string;
}

/**
 * 控制字元同雙向覆寫字元。檔名係由 QR 收返嚟嘅 —— 即係任何人都砌得出 ——
 * 而 `invoice_\u202Efdp.exe` 喺畫面上會顯示成 `invoice_exe.pdf`。
 */
const UNSAFE_CHARS = /[\p{Cc}\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/gu;

/** 移除控制／雙向字元，畀收返嚟嘅文字安全咁顯示。 */
export function displayText(s: string): string {
  return s.normalize('NFC').replace(UNSAFE_CHARS, '');
}

/** 顯示同下載用嘅檔名：冇控制字元、冇路徑、唔會係空白或者隱藏檔。 */
export function safeFileName(name: string): string {
  const cleaned = displayText(name)
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/^[\s.]+/, '')
    .trim();
  return cleaned || 'download.bin';
}

/**
 * 明確冇害、可以照發送端講嘅用嘅 MIME。其他（text/html、image/svg+xml、
 * XML、JavaScript……）一律當 octet-stream：呢啲類型喺某啲平台（例如
 * 主畫面 app）有機會被直接喺呢個 origin 打開，等於俾發送端喺度行 script。
 * 副檔名照舊保留，所以部機一樣知道點開個檔案。
 */
const PASSIVE_MIME =
  /^(?:image\/(?:png|jpeg|gif|webp|avif|bmp|heic|heif)|video\/[\w.+-]+|audio\/[\w.+-]+|text\/(?:plain|csv)|application\/(?:pdf|zip|gzip|json|x-7z-compressed|x-tar|vnd\.[\w.+-]+))$/;

export function safeMimeType(mime: string): string {
  const m = mime.trim().toLowerCase();
  return PASSIVE_MIME.test(m) ? m : DEFAULT_MIME;
}

/** 呢部機解唔解得 gzip。冇嘅話要喺傳輸途中就講，唔好等收齊先話失敗。 */
export function canGunzip(): boolean {
  return typeof DecompressionStream === 'function';
}

/**
 * 解 gzip，最多出 `limit` bytes。
 *
 * 上限就係 manifest 講嘅原檔大細：誠實嘅發送端一定啱啱好等於佢，
 * 多一個 byte 都係出錯或者惡意（壓縮炸彈），唔使解埋落去。
 */
async function gunzip(bytes: Bytes, limit: number): Promise<Bytes> {
  try {
    return await transformBytes(bytes, new DecompressionStream('gzip'), limit);
  } catch (err) {
    if (err instanceof RangeError) {
      throw new Error(`解壓後長度唔啱：超過 manifest 講嘅 ${limit} bytes`);
    }
    // 部分瀏覽器嘅解壓錯誤冇 message，唔好出一句空白嘅「還原失敗：」
    throw new Error('解壓失敗 —— 資料有損壞');
  }
}

export async function unpackPayload(payload: Bytes, manifest: Manifest): Promise<Unpacked> {
  const bytes = manifest.flags & FLAG_GZIP ? await gunzip(payload, manifest.originalSize) : payload;

  // manifest 講明原檔幾長，唔啱嘅一定係哪裡出錯
  if (bytes.length !== manifest.originalSize) {
    throw new Error(
      `解壓後長度唔啱：拎到 ${bytes.length} bytes，manifest 話應該 ${manifest.originalSize} bytes`,
    );
  }

  const actual = await sha256(bytes);
  const expectedHash = toHex(manifest.sha256);
  const actualHash = toHex(actual);

  return {
    bytes,
    blob: new Blob([bytes], { type: safeMimeType(manifest.mimeType) }),
    hashOk: expectedHash === actualHash,
    expectedHash,
    actualHash,
  };
}
