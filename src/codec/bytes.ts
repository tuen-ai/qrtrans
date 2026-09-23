/**
 * 打包同還原共用嘅 byte 工具：串流讀取、壓縮、SHA-256、十六進位。
 *
 * **全部喺本機記憶體入面做，冇任何網絡請求。**
 */

/**
 * 一個「自己擁有一條 ArrayBuffer」嘅 byte 陣列。
 *
 * TypeScript 5.7 之後 `Uint8Array` 對 buffer 型別有泛型，而 `SharedArrayBuffer`
 * 唔可以 transfer 去 worker、亦都唔可以直接餵 WebCrypto。明確標成
 * `Uint8Array<ArrayBuffer>` 就令編譯器幫我哋守住呢個界線。
 */
export type Bytes = Uint8Array<ArrayBuffer>;

export const DEFAULT_MIME = 'application/octet-stream';

/** 餵入壓縮／解壓串流嗰陣每次切幾大舊（見 `transformBytes`）。 */
const SLICE_BYTES = 64 * 1024;

/**
 * 讀晒成條 stream。
 *
 * `limit` 係輸出上限：一超過就即刻 cancel 並掟錯，唔會讀埋落去。
 * 解壓嗰陣用嚟擋「幾百 KB 解壓出幾百 MB」嘅壓縮炸彈 —— 接收端
 * 係由 manifest 知道原檔應該幾大，多過嗰個數就一定係出錯或者惡意。
 */
export async function readAllBytes(
  stream: ReadableStream<Uint8Array>,
  limit = Number.POSITIVE_INFINITY,
): Promise<Bytes> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
      throw new RangeError(`資料多過預期：超過 ${limit} bytes 上限`);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.length;
  }
  return out;
}

/**
 * 將 `bytes` 逐舊餵入一個 CompressionStream / DecompressionStream，讀返輸出。
 *
 * 兩個細節：
 *  1. **用 `pipeThrough`，唔好自己 `writer.write()`。** 自己寫嘅話，解壓失敗
 *     嗰陣 write/close 嗰兩個 promise 都會 reject，冇人接就變成 unhandled
 *     rejection；pipeThrough 嘅錯誤只會經讀嗰邊出返嚟。
 *  2. **切細舊餵。** 解壓串流會一次過處理晒成舊輸入先輪到讀嗰邊 —— 一次過
 *     餵成個 payload 嘅話，`limit` 要等佢全部解壓完先有機會出手。
 */
export function transformBytes(
  bytes: Bytes,
  transform: CompressionStream | DecompressionStream,
  limit?: number,
): Promise<Bytes> {
  let offset = 0;
  const source = new ReadableStream<Bytes>(
    {
      pull(controller) {
        if (offset >= bytes.length) {
          controller.close();
          return;
        }
        const end = Math.min(bytes.length, offset + SLICE_BYTES);
        controller.enqueue(bytes.subarray(offset, end));
        offset = end;
      },
    },
    { highWaterMark: 0 },
  );
  return readAllBytes(source.pipeThrough(transform), limit);
}

/** WebCrypto 直接食 view，只會 hash view 覆蓋嗰段，唔使先抄一份。 */
export async function sha256(bytes: Bytes): Promise<Bytes> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
}

export function toHex(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += b.toString(16).padStart(2, '0');
  return s;
}
