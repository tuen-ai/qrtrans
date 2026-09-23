/// <reference lib="webworker" />

/**
 * Service worker —— 令 app 裝得落機同埋完全離線行得到。
 *
 * 點解手寫而唔用 Workbox：service worker 係整個 app 入面**唯一**可以
 * 攔截所有網絡請求嘅嘢。呢個專案有「檔案永遠唔會離開部機」嘅硬性要求，
 * 所以嗰段程式碼必須夠短、夠明、審得晒。呢度就係全部：
 *
 *  - 淨係處理**同源 GET**。其他一律唔理，直接交返畀瀏覽器
 *  - 只從 cache 讀或者向自己個 origin 攞，**永遠唔會送任何嘢出街**
 *  - 唔會讀請求／回應嘅內容，唔會記錄，唔會轉發
 *
 * 快取策略：
 *  - 帶 hash 嘅資源（assets/…）內容永遠唔變 → cache-first，慳返網絡
 *  - 導覽請求 → 先試網絡（攞到最新版），失敗或者卡住就返 cache 入面嘅
 *    app shell。咁樣離線／飛行模式／得一格訊號都一樣開得到
 *
 * **CSP header**：index.html 嘅 `<meta>` CSP 管唔到 worker —— worker 睇嘅係
 * 自己個 script 嘅 response header，而 GitHub Pages 送唔到 header。所以呢度
 * 喺 worker script 同導覽嘅 response 加返**同一份** CSP（build 時由 Vite 插件
 * 由 index.html 抄過嚟，唔會兩份唔同步）。導覽嗰份仲會加 `frame-ancestors
 * 'none'`：`<meta>` 做唔到呢樣，冇佢就可以俾其他網站用 iframe 包住個 app。
 *
 * 更新策略：**唔會自己 skipWaiting**。呢點好緊要 —— app 會喺用戶按「開始播放」
 * 嗰陣先至去 load worker 同 1MB 嘅 wasm（都係帶 hash 嘅檔名）。如果喺頁面
 * 行緊嗰陣強行換咗新版 SW 兼清走舊 cache，嗰啲舊 hash 就會 404，傳輸即刻
 * 爆。所以平時等所有分頁閂晒先切版本；只有用戶喺「有新版本」提示撳咗更新
 * （頁面會即刻重新載入），先會即時切換。
 */

// 用一個 typed 別名而唔係 `declare const self` —— 後者會同 lib.dom 嘅
// 全域 `self` 撞，而且會逼呢個檔案變成 module（多咗 import/export 就唔
// 再係一個乾淨嘅 classic service worker script）
const sw = self as unknown as ServiceWorkerGlobalScope;

/** build 時由 Vite 插件填入：所有要預先快取嘅檔案（相對 SW 位置）。 */
const PRECACHE: string[] = JSON.parse('__PRECACHE_MANIFEST__');
/** build 時由 Vite 插件填入：所有檔案內容嘅 hash，任何一個 byte 變咗就換 cache。 */
const CACHE_NAME = 'qrtrans-__CACHE_VERSION__';
/** build 時由 Vite 插件由 index.html 嘅 `<meta>` CSP 抄過嚟。 */
const CSP = '__CSP__';

/** 網絡慢過呢個就先出 cache 入面嘅 app shell（「有訊號但冇反應」嗰種網絡）。 */
const NAVIGATION_TIMEOUT_MS = 4000;

/** 頁面喺「有新版本」提示撳咗更新先會送呢個嚟（見 ui/install.ts）。 */
const SKIP_WAITING_MESSAGE = 'qrtrans:skip-waiting';

/** 將相對路徑解析成絕對 URL（SW 嘅 scope 就係 app 嘅根）。 */
function resolve(path: string): string {
  return new URL(path, sw.registration.scope).href;
}

/** 加上 CSP header。讀唔到嘅 response（opaque／redirect）原封不動。 */
function withCsp(response: Response, isDocument: boolean): Response {
  if (response.type !== 'basic' && response.type !== 'default') return response;
  const headers = new Headers(response.headers);
  headers.set('Content-Security-Policy', isDocument ? `${CSP}; frame-ancestors 'none'` : CSP);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

sw.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      // 理論上唔會有同名嘅舊 cache（版本係全部內容嘅 hash），但萬一有，失敗
      // 嗰陣唔好連佢一齊刪走
      const existed = await caches.has(CACHE_NAME);
      const cache = await caches.open(CACHE_NAME);
      try {
        // 全部成功先算裝好。漏咗任何一個（例如 1MB 嘅 wasm 喺差訊號下斷咗）
        // 都唔准呢個新版本接手 —— 佢一 activate 就會刪走舊嘅完整 cache，
        // 離線就用唔到。失敗嘅話舊版照用，瀏覽器下次檢查更新會再試
        await cache.addAll(PRECACHE.map((path) => new Request(resolve(path), { cache: 'reload' })));
      } catch (err) {
        if (!existed) await caches.delete(CACHE_NAME);
        throw err;
      }
    })(),
  );
});

sw.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      // 行到呢度即係所有用緊舊版嘅分頁都已經閂咗（或者用戶揀咗即刻更新），
      // 清走舊 cache 係安全嘅
      const names = await caches.keys();
      await Promise.all(
        names.map((name) =>
          name.startsWith('qrtrans-') && name !== CACHE_NAME ? caches.delete(name) : undefined,
        ),
      );
      await sw.clients.claim();
    })(),
  );
});

sw.addEventListener('message', (event) => {
  if (event.data === SKIP_WAITING_MESSAGE) void sw.skipWaiting();
});

async function cachedShell(): Promise<Response | undefined> {
  const cache = await caches.open(CACHE_NAME);
  return cache.match(resolve('index.html'));
}

/**
 * 導覽：網絡優先（拎到最新版）。但唔可以死等 —— 得一格訊號、或者連住
 * 一個唔會應嘅 Wi-Fi，fetch 可以幾十秒都唔成功又唔失敗，裝咗嘅 app 就
 * 一直白畫面。所以網絡慢過 NAVIGATION_TIMEOUT_MS 就先出 cache 嘅版本。
 */
async function navigate(request: Request): Promise<Response> {
  const network = fetch(request);
  const timeout = new Promise<null>((r) => setTimeout(() => r(null), NAVIGATION_TIMEOUT_MS));
  const first = await Promise.race([network.catch(() => null), timeout]);
  if (first?.ok) return withCsp(first, true);

  const shell = await cachedShell();
  if (shell) return withCsp(shell, true);
  if (first) return withCsp(first, true); // 冇 cache：照交網絡嘅錯誤頁

  try {
    return withCsp(await network, true);
  } catch {
    return new Response('離線，而且未快取到 app。請連一次網再試。', {
      status: 503,
      headers: { 'content-type': 'text/plain; charset=utf-8' },
    });
  }
}

sw.addEventListener('fetch', (event) => {
  const request = event.request;

  // 只理同源 GET。跨域嘅嘢我哋根本冇（CSP 都擋住），
  // 但明確唔掂佢會令呢個 SW 嘅職責範圍清清楚楚
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== sw.location.origin) return;

  if (request.mode === 'navigate') {
    event.respondWith(navigate(request));
    return;
  }

  // 其他資源：cache 優先。帶 hash 嘅檔名內容唔會變，所以唔使再驗
  event.respondWith(
    (async () => {
      let response = await caches.match(request);
      if (!response) {
        response = await fetch(request);
        // 順手補入 cache（例如舊版 SW 未見過嘅新資源）
        if (response.ok && response.type === 'basic') {
          const cache = await caches.open(CACHE_NAME);
          void cache.put(request, response.clone());
        }
      }
      // worker 要靠呢個 header 先有 CSP（見檔案開頭）
      return request.destination === 'worker' ? withCsp(response, false) : response;
    })(),
  );
});
