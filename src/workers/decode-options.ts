import type { ReaderOptions } from 'zxing-wasm/reader';

/** 一畫面最多搵幾多個 QR（對應發送端最大嘅 3×3 grid）。 */
export const MAX_SYMBOLS = 9;

/**
 * zxing 嘅解碼設定。解碼 worker 同測試共用呢一份 —— 測試用第二套設定
 * 嘅話，就等於測緊一個唔會出街嘅解碼器。
 */
export const READ_OPTIONS: ReaderOptions = {
  formats: ['QRCode'],
  // 以下全部都係為咗**速度**：追唔到相機幀率就等於資料流失
  tryHarder: false,
  tryRotate: false,
  tryInvert: false,
  tryDownscale: false,
  // 一畫面可以排住幾個獨立 QR。實測多符號解碼幾乎唔使額外時間
  // （2×2 同 1×1 一樣快），所以呢度直接開到 grid 上限
  maxNumberOfSymbols: MAX_SYMBOLS,
  binarizer: 'LocalAverage',
};
