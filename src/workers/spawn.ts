/**
 * 開 worker —— **全個 app 淨係呢度可以 `new Worker()`**（privacy.test.ts 守住）。
 *
 * ## 點解唔可以直接 `new Worker(url)`
 *
 * index.html 嘅 `<meta>` CSP **唔會**套用落 worker。用 http(s) URL 開嘅
 * worker，CSP 係由佢自己個 script 嘅 **response header** 決定，而 GitHub
 * Pages 送唔到自訂 header —— 即係 worker 入面完全冇 CSP。偏偏 worker 就係
 * 揸住成個檔案（編碼 worker）同鏡頭畫面（解碼 worker）嘅地方：將來有人
 * 喺度加咗一句 `fetch()`，或者某個依賴升級之後偷偷出街，瀏覽器都唔會擋。
 * （實測 Chromium：同源 URL worker 嘅外部 fetch 真係去到網絡層。）
 *
 * ## 兩條路，確保 worker 一定受 CSP 管
 *
 *  - **頁面已經俾 service worker 接管**：直接用 URL 開。SW 會喺 worker
 *    script 嘅 response 加返同一份 CSP header（見 sw.ts）。呢條路離線都得。
 *  - **未接管**（第一次開、瀏覽器冇 SW、dev 模式）：用一個 `blob:` 小腳本
 *    `import` 真正嘅 worker。`blob:` worker 會繼承開佢嗰個頁面嘅 CSP。
 *
 * 唔一律用 blob 嘅原因：blob worker 發出嘅請求係咪都經 SW，各瀏覽器唔一致。
 * 唔經嘅話，離線時 import 唔到真正嘅 worker，裝咗嘅 app 離線就用唔到。
 */
export function spawnWorker(scriptUrl: string): Worker {
  const url = new URL(scriptUrl, document.baseURI).href;
  if (navigator.serviceWorker?.controller) {
    return new Worker(url, { type: 'module' });
  }

  const boot = URL.createObjectURL(
    new Blob([`import ${JSON.stringify(url)};`], { type: 'text/javascript' }),
  );
  const worker = new Worker(boot, { type: 'module' });
  // worker 一開始行（或者載入失敗）就唔再需要條 blob URL
  const revoke = () => URL.revokeObjectURL(boot);
  worker.addEventListener('message', revoke, { once: true });
  worker.addEventListener('error', revoke, { once: true });
  return worker;
}
