import { gridSideModules } from './qr-painter';
import type { QrProfile } from './qr-encode';

/**
 * 「密度 × 格數」呢個組合，相機實際上解唔解得到。
 *
 * 實測嘅硬底線：**每個模組要有 3 個相機像素**，跌到 2 就完全解唔到
 * （唔係差啲，係 0%）。所以喺 1080p 鏡頭之下，可用嘅模組總數大約係
 * `REF_CAMERA_PX × REF_FILL / MIN_PX_PER_MODULE`，而總模組 = (QR 邊長 + 兩邊靜區) × 格數。
 *
 * 呢個約束令「最密嘅 QR」唔等於「最快」—— 實測 1080p：
 *   極速 v40 單碼 153 KB/s ＜ 平衡 v27 2×2 **232 KB/s** ＞ 穩陣 v20 3×3 214 KB/s
 *
 * 實測數據（README「揀啱設定」嗰個表）：
 *   v40 2×2 ≈ 2.6 px → 0/4、v27 3×3 ≈ 2.4 px → 0/9、v20 3×3 ≈ 3.1 px → 9/9
 */

/** 設計基準：1080p 鏡頭 */
export const REF_CAMERA_PX = 1080;
/** 用戶對準之後，成個 QR 區大約佔鏡頭畫面短邊幾多 */
export const REF_FILL = 0.9;
/** 低過呢個就解唔到 */
export const MIN_PX_PER_MODULE = 3;
/** 高過呢個先算有餘裕；中間就係「要拿穩部機」 */
export const COMFORT_PX_PER_MODULE = 3.4;

export type GridFit = 'fail' | 'tight' | 'ok';

/** 1080p 鏡頭之下，每個模組大約有幾多個相機像素。 */
export function cameraPxPerModule(profile: QrProfile, grid: number): number {
  return (REF_CAMERA_PX * REF_FILL) / gridSideModules(profile.size, grid);
}

export function gridFit(profile: QrProfile, grid: number): GridFit {
  const px = cameraPxPerModule(profile, grid);
  if (px < MIN_PX_PER_MODULE) return 'fail';
  if (px < COMFORT_PX_PER_MODULE) return 'tight';
  return 'ok';
}
