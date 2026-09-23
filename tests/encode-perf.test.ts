import { describe, it, expect } from 'vitest';
import { encodeQrMatrix, PROFILES, type QrProfile } from '../src/render/qr-encode';
import { randomBytes } from './helpers';

/**
 * QR mask 釘死嘅迴歸守衛。
 *
 * 背景：舊實作由編碼器自動揀 mask pattern。規格要求試晒 8 個 mask、逐個
 * 計罰分再揀最好 —— v40 即係 8 × 177² 次評估。實測 30.7 ms/幀，等於**單核
 * 33 fps 上限**，「極速」檔位揀 60fps 根本追唔到。釘死 mask 之後 2.3 ms/幀。
 *
 * 呢個倒退最陰濕嘅地方係**功能完全正常**，淨係幀率靜靜雞跌。以前用計時
 * 守住，但計時喺 CI 兩邊都會飄：機器慢就誤報，機器快就連自動揀 mask 都
 * 過到。所以改為直接讀 QR 嘅 format info，睇 mask 係咪真係 4。
 */

/** EC 等級喺 format info 入面嘅編碼（ISO/IEC 18004 表 C.1） */
const EC_BITS = { L: 1, M: 0, Q: 3, H: 2 } as const;

/**
 * 讀返 QR 左上角嗰份 format info（15 bit，BCH + XOR 0x5412）。
 * 位置同 node-qrcode 嘅 setupFormatInfo 一樣：第 8 列，由上而下。
 */
function readFormatInfo(size: number, modules: Uint8Array): { ec: number; mask: number } {
  let bits = 0;
  for (let i = 0; i < 15; i++) {
    const row = i < 6 ? i : i < 8 ? i + 1 : size - 15 + i;
    if (modules[row * size + 8]) bits |= 1 << i;
  }
  const data = (bits ^ 0x5412) >> 10;
  return { ec: data >> 3, mask: data & 7 };
}

function msPerFrame(payload: Uint8Array, profile: QrProfile): number {
  encodeQrMatrix(payload, profile); // 熱身
  const n = 20;
  const t0 = performance.now();
  for (let i = 0; i < n; i++) {
    payload[0] = i & 0xff;
    encodeQrMatrix(payload, profile);
  }
  return (performance.now() - t0) / n;
}

describe('QR 編碼', () => {
  it('mask 釘死喺 4，而且 EC 等級啱', () => {
    // 每個檔位試幾個唔同 payload：自動揀嘅話，大約 15% 機會啱啱都揀到 4
    for (const profile of Object.values(PROFILES)) {
      for (let seed = 0; seed < 8; seed++) {
        const m = encodeQrMatrix(randomBytes(profile.capacity, seed * 31 + profile.version), profile);
        expect(readFormatInfo(m.size, m.modules), `${profile.label} seed=${seed}`).toEqual({
          ec: EC_BITS[profile.level],
          mask: 4,
        });
      }
    }
  });

  it('模組值淨係 0 或 1（painter 靠佢查表）', () => {
    const m = encodeQrMatrix(randomBytes(PROFILES.balanced.capacity, 1), PROFILES.balanced);
    expect(m.modules.every((v) => v === 0 || v === 1)).toBe(true);
  });

  it('記錄每個檔位嘅編碼速度（只係參考，唔做門檻）', () => {
    for (const profile of Object.values(PROFILES)) {
      const ms = msPerFrame(randomBytes(profile.capacity, profile.version), profile);
      console.log(
        `${profile.label} v${profile.version}-${profile.level}：${ms.toFixed(2)} ms/幀（單核 ${(1000 / ms).toFixed(0)} 個/秒）`,
      );
      expect(ms).toBeGreaterThan(0);
    }
  });
});
