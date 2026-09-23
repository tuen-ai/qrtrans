import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TestProject } from 'vitest/node';

const REPO = fileURLToPath(new URL('..', import.meta.url));

declare module 'vitest' {
  export interface ProvidedContext {
    /** globalSetup build 出嚟嘅產物喺邊（每次跑測試都係一個新嘅臨時資料夾） */
    distDir: string;
  }
}

/**
 * 喺所有測試之前 build 一次，令依賴 build 產物嘅測試有嘢可讀。
 *
 * **build 去一個臨時資料夾，唔係 repo 嘅 `dist/`。** 幾個 vitest 同時行
 * （watch 模式 + CI、幾個 worktree）嘅話，大家一齊清空同一個 `dist/`，
 * 出嚟嘅失敗會飄忽又難查；而 `dist/` 亦係部署嘅產物，唔好俾測試郁。
 *
 * **一定要明確設 `NODE_ENV=production`。** Vitest 會將 `NODE_ENV` 設成
 * `'test'`，而 Vite 就係睇 `NODE_ENV` 嚟決定係咪 production build ——
 * 唔覆寫嘅話 `import.meta.env.DEV` 會變 `true`，於是所有 `if (DEV) return`
 * 嘅程式碼（例如 service worker 註冊）就會喺產物入面被消除。
 * 咁樣測試就會喺度測一個同真正部署**唔同**嘅產物。
 */
export function setup(project: TestProject): () => void {
  const out = mkdtempSync(join(tmpdir(), 'qrtrans-dist-'));
  execFileSync('npx', ['vite', 'build', '--outDir', out, '--emptyOutDir'], {
    cwd: REPO,
    stdio: 'pipe',
    env: { ...process.env, NODE_ENV: 'production' },
  });
  project.provide('distDir', out);
  return () => rmSync(out, { recursive: true, force: true });
}
