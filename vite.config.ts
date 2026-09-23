import { defineConfig, type Plugin } from 'vite';
import basicSsl from '@vitejs/plugin-basic-ssl';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('.', import.meta.url));

/** 遞迴列出 `public/` 入面所有檔案（相對 public 嘅路徑）。 */
function listPublicFiles(dir: string, base = dir): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...listPublicFiles(full, base));
    else out.push(relative(base, full).split('\\').join('/'));
  }
  return out;
}

/** 由 HTML 抽出 `<meta>` CSP（連埋啲換行縮排壓成一行）。 */
export function extractCsp(html: string): string | null {
  const match = html.match(/http-equiv="Content-Security-Policy"\s+content="([^"]+)"/);
  return match ? match[1]!.replace(/\s+/g, ' ').trim() : null;
}

/**
 * Service worker 嘅 cache 版本 = **所有會被快取嘅檔案內容**嘅 hash。
 *
 * 唔可以淨係 hash 檔名：index.html 嘅檔名永遠唔變，淨係改 index.html
 * （例如收緊 CSP）嘅話，sw.js 會一個 byte 都唔變 —— 瀏覽器就唔會裝新版，
 * 離線開嘅 app shell 永遠停留喺舊版。SW 自己嘅程式碼都要計埋，否則改咗
 * SW 邏輯都會沿用同一個 cache 名，舊 cache 永遠唔會清。
 */
export function computeCacheVersion(entries: Iterable<[name: string, content: string | Uint8Array]>): string {
  const hasher = createHash('sha256');
  for (const [name, content] of entries) {
    hasher.update(name).update('\0').update(content).update('\0');
  }
  return hasher.digest('hex').slice(0, 12);
}

/**
 * 將 `src/sw.ts` build 成一個唔帶 hash 嘅 `sw.js`，並且填入 precache 清單、
 * cache 版本同 CSP。
 *
 * Service worker 嘅檔名一定要**穩定**（唔可以帶 hash）：瀏覽器係靠同一條
 * URL 去認返「同一個 SW」先知有冇更新。至於要 precache 邊啲檔案，就要
 * 等到 build 尾聲、所有帶 hash 嘅檔名都定咗之後先知，所以喺 `generateBundle`
 * 階段先填入去。
 */
function serviceWorker(): Plugin {
  return {
    name: 'qrtrans:service-worker',
    apply: 'build',
    // 一定要 post：Vite 內建嘅 HTML 插件都係喺 generateBundle 先 emit
    // index.html，早過佢行嘅話 app shell 就唔會入到 precache 清單，
    // 離線開頁面會 503
    enforce: 'post',
    buildStart() {
      this.emitFile({
        type: 'chunk',
        id: join(ROOT, 'src/sw.ts'),
        fileName: 'sw.js',
      });
    },
    generateBundle(_options, bundle) {
      const chunk = bundle['sw.js'];
      if (!chunk || chunk.type !== 'chunk') {
        this.error('搵唔到 sw.js chunk —— service worker build 唔到');
        return;
      }

      // rollup 產出嘅嘢（index.html、assets/*.js、*.css、*.wasm）
      const bundled = Object.keys(bundle).filter((f) => f !== 'sw.js' && !f.endsWith('.map'));
      // public/ 入面嘅嘢係 Vite 直接抄過去嘅，唔會出現喺 bundle 度
      const publicFiles = listPublicFiles(join(ROOT, 'public'));
      const precache = [...new Set([...bundled, ...publicFiles])].sort();

      // app shell 冇咗就冇離線能力，靜靜雞漏咗好難察覺，所以喺度截住
      if (!precache.includes('index.html')) {
        this.error('precache 清單入面冇 index.html —— 離線就開唔到頁面');
        return;
      }

      const html = bundle['index.html'];
      const csp = html && html.type === 'asset' ? extractCsp(String(html.source)) : null;
      if (!csp) {
        this.error('index.html 入面搵唔到 CSP —— worker 會冇 CSP 保護');
        return;
      }

      const entries: Array<[string, string | Uint8Array]> = [['sw.js', chunk.code]];
      for (const file of bundled) {
        const out = bundle[file]!;
        entries.push([file, out.type === 'chunk' ? out.code : out.source]);
      }
      for (const file of publicFiles) entries.push([file, readFileSync(join(ROOT, 'public', file))]);
      const version = computeCacheVersion(entries);

      // 唔可以寫死引號款式：minifier 會將單引號轉做雙引號，
      // 寫死就會靜靜雞取代唔到，出街嘅 SW precache 一個檔案都冇
      const before = chunk.code;
      chunk.code = before
        .replace(/(['"])__PRECACHE_MANIFEST__\1/, JSON.stringify(JSON.stringify(precache)))
        .replace(/(['"])__CSP__\1/, JSON.stringify(csp))
        .replace('__CACHE_VERSION__', version);

      for (const placeholder of ['__PRECACHE_MANIFEST__', '__CACHE_VERSION__', '__CSP__']) {
        if (chunk.code.includes(placeholder)) {
          this.error(`service worker 嘅 ${placeholder} 取代唔到 —— sw.js 出唔到街`);
          return;
        }
      }

      this.info(`service worker：precache ${precache.length} 個檔案，版本 ${version}`);
    },
  };
}

/**
 * 喺 build 產物層面物理性廢除任何 CDN 後備路徑。
 *
 * `zxing-wasm` 內建一個預設 `locateFile`，會去 jsDelivr 攞 wasm。
 * 我哋喺 decode.worker.ts 覆寫咗佢指去自我托管嘅檔案，而 worker 亦都
 * 受 CSP 管（見 workers/spawn.ts）—— 但「應該行唔到嗰度」唔係一個好嘅私隱保證。
 *
 * 呢個插件將 CDN 主機名改成一個唔存在嘅 scheme，令就算有人日後
 * 唔小心搞爛咗覆寫，結果都係**即刻失敗**而唔係靜靜雞出街攞嘢。
 */
function forbidCdnFallbacks(): Plugin {
  const hosts = [
    'https://fastly.jsdelivr.net',
    'https://cdn.jsdelivr.net',
    'https://unpkg.com',
  ];
  return {
    name: 'qrtrans:forbid-cdn-fallbacks',
    apply: 'build',
    enforce: 'post',
    renderChunk(code) {
      let out = code;
      for (const host of hosts) {
        out = out.split(host).join('qrtrans-cdn-disabled://blocked');
      }
      return out === code ? null : { code: out, map: null };
    },
  };
}

/**
 * dev server 專用：放寬 `style-src`。
 *
 * 正式版嘅 CSP 唔准 inline style（冇需要，亦少一個被注入嘅位）。但 Vite dev
 * server 係靠 JS 塞 `<style>` 嚟做 CSS 熱更新，唔放寬嘅話 `npm run dev` 會
 * 冇晒樣式。只喺 serve 模式生效 —— build 出街嘅永遠係 index.html 原文。
 */
function relaxCspForDev(): Plugin {
  return {
    name: 'qrtrans:dev-csp',
    apply: 'serve',
    transformIndexHtml(html) {
      return html.replace("style-src 'self'", "style-src 'self' 'unsafe-inline'");
    },
  };
}

/**
 * `base` 用相對路徑，令 build 出嚟嘅檔案喺 GitHub Pages 嘅
 * `/<repo>/` 子路徑下面都行得，唔使寫死 repo 名。
 *
 * dev server 行 HTTPS：手機要用鏡頭就一定要 secure context，
 * 而 `localhost` 例外唔適用於區網 IP。
 */
export default defineConfig({
  base: './',
  plugins: [basicSsl(), relaxCspForDev(), forbidCdnFallbacks(), serviceWorker()],
  server: {
    host: true, // 綁 0.0.0.0，手機喺同一個 Wi-Fi 下就連得到
    port: 5173,
  },
  build: {
    target: 'es2022',
    // wasm 唔好被 inline 成 base64 —— 咁樣會令 JS bundle 爆大，
    // 而且失去 streaming compile。同時保證佢係一個獨立嘅同源檔案，
    // 唔會走去 CDN 攞
    assetsInlineLimit: 0,
  },
  worker: {
    format: 'es',
    // worker 係獨立一條 build 管線，插件要另外掛一次
    plugins: () => [forbidCdnFallbacks()],
  },
});
