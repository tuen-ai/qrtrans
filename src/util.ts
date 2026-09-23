/**
 * 細嘢工具。**唔可以掂 DOM** —— worker 都會 import 呢個檔案。
 */

/** 任何 throw 出嚟嘅嘢 → 一句顯示得嘅訊息。 */
export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Session 編號嘅顯示格式。發送端同接收端**一定要一樣**：用戶係靠肉眼
 * 對兩部機上面呢個數，確認掃緊嘅係咪自己播緊嗰個。
 */
export function formatSessionId(id: number): string {
  return id.toString(16).toUpperCase().padStart(4, '0');
}
