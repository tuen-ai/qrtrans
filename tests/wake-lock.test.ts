import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { ScreenWakeLock } from '../src/render/wake-lock';

/**
 * 螢幕防熄。重點係：**放咗就一定要放得返**。漏咗一個 sentinel 冇人記住，
 * 螢幕就會一直唔熄到用戶切走頁面為止 —— 冇錯誤、冇提示，淨係部機好快冇電。
 */

class FakeSentinel extends EventTarget {
  released = false;
  async release(): Promise<void> {
    if (this.released) return;
    this.released = true;
    this.dispatchEvent(new Event('release'));
  }
}

let pending: Array<{ resolve: () => void; sentinel: FakeSentinel }> = [];
let issued: FakeSentinel[] = [];
let reject = false;

class FakeDocument extends EventTarget {
  visibilityState: 'visible' | 'hidden' = 'visible';
}
let doc: FakeDocument;

const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
const originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');

beforeEach(() => {
  pending = [];
  issued = [];
  reject = false;
  doc = new FakeDocument();
  Object.defineProperty(globalThis, 'document', { configurable: true, value: doc });
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      wakeLock: {
        // 手動 resolve：模擬「request 仲未返嚟」嗰段時間
        request: () =>
          new Promise<FakeSentinel>((resolve, rejectFn) => {
            if (reject) {
              rejectFn(new DOMException('battery saver', 'NotAllowedError'));
              return;
            }
            const sentinel = new FakeSentinel();
            issued.push(sentinel);
            pending.push({ resolve: () => resolve(sentinel), sentinel });
          }),
      },
    },
  });
});

afterEach(() => {
  if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator);
  if (originalDocument) Object.defineProperty(globalThis, 'document', originalDocument);
  else delete (globalThis as { document?: unknown }).document;
});

async function resolveAll(): Promise<void> {
  const batch = pending;
  pending = [];
  for (const p of batch) p.resolve();
  await new Promise((r) => setTimeout(r, 0));
}

const held = () => issued.filter((s) => !s.released);

describe('ScreenWakeLock', () => {
  it('request 攞到，release 放返', async () => {
    const lock = new ScreenWakeLock();
    const p = lock.request();
    await resolveAll();
    await p;
    expect(lock.isHeld).toBe(true);
    lock.release();
    await new Promise((r) => setTimeout(r, 0));
    expect(held()).toEqual([]);
  });

  it('request 未返嚟就 release：遲到嘅 sentinel 會即刻放返', async () => {
    const lock = new ScreenWakeLock();
    const p = lock.request();
    lock.release();
    await resolveAll();
    await p;
    expect(held()).toEqual([]);
    expect(lock.isHeld).toBe(false);
  });

  it('request → release → request 重疊：最後 release 之後一個都唔可以留低', async () => {
    // 快速停止再開始（或者轉 tab 再返嚟）就係咁
    const lock = new ScreenWakeLock();
    const p1 = lock.request();
    lock.release();
    const p2 = lock.request();
    await resolveAll();
    await Promise.all([p1, p2]);
    expect(held().length).toBeLessThanOrEqual(1);
    lock.release();
    await new Promise((r) => setTimeout(r, 0));
    expect(held()).toEqual([]);
  });

  it('頁面返到前台會重新攞（系統喺隱藏時會自動放咗）', async () => {
    const lock = new ScreenWakeLock();
    const p = lock.request();
    await resolveAll();
    await p;
    // 系統收返
    await issued[0]!.release();
    expect(lock.isHeld).toBe(false);

    doc.visibilityState = 'visible';
    doc.dispatchEvent(new Event('visibilitychange'));
    await resolveAll();
    expect(lock.isHeld).toBe(true);
    lock.release();
    await new Promise((r) => setTimeout(r, 0));
    expect(held()).toEqual([]);
  });

  it('release 之後唔會再因為 visibilitychange 攞返', async () => {
    const lock = new ScreenWakeLock();
    const p = lock.request();
    await resolveAll();
    await p;
    lock.release();
    doc.dispatchEvent(new Event('visibilitychange'));
    await resolveAll();
    expect(held()).toEqual([]);
  });

  it('冇 API 或者被拒都唔會 reject', async () => {
    reject = true;
    await expect(new ScreenWakeLock().request()).resolves.toBeUndefined();
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {} });
    await expect(new ScreenWakeLock().request()).resolves.toBeUndefined();
  });
});
