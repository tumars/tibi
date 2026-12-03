// 把 core-node 打成单文件 dist/tibi-core.js（better-sqlite3 的原生模块保持外部依赖）。
// Tauri sidecar 的可执行文件由 scripts/sidecar.mjs 再用 Bun --compile / Node SEA 封装。
import { copyFileSync, readdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const pkgDir = dirname(fileURLToPath(import.meta.url));
const distDir = join(pkgDir, 'dist');
const require = createRequire(import.meta.url);
const workerEntry = require.resolve('tesseract.js/src/worker-script/node/index.js');
const tesseractCoreDir = dirname(createRequire(workerEntry).resolve('tesseract.js-core/package.json'));

await build({
  entryPoints: [join(pkgDir, 'src/bin.ts')],
  outfile: join(distDir, 'tibi-core.js'),
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  banner: { js: "import { createRequire as __tibiCreateRequire } from 'node:module'; const require = __tibiCreateRequire(import.meta.url);" },
  external: ['better-sqlite3', 'bun:sqlite'],
  sourcemap: true,
  logLevel: 'info',
});

// OCR 的 worker（tesseract.js 在 worker_threads 里跑）：单独打成一个 CJS 文件，和 sidecar 放在一起（见 src/ocr.ts workerPath）
await build({
  entryPoints: [workerEntry],
  outfile: join(distDir, 'tesseract-worker.cjs'),
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  logLevel: 'info',
});

// tesseract.js-core 的 wasm 从 worker 所在目录读；Tibi 固定 OEM=1（LSTM_ONLY），只拷贝 *-lstm.wasm 省 ~6.6 MB 死体积
for (const old of readdirSync(distDir).filter(f => f.endsWith('.wasm'))) rmSync(join(distDir, old), { force: true });
const allWasms = readdirSync(tesseractCoreDir).filter(f => f.endsWith('.wasm'));
const lstmWasms = allWasms.filter(f => f.endsWith('-lstm.wasm'));
const selectedWasms = lstmWasms.length ? lstmWasms : allWasms;
for (const f of selectedWasms) copyFileSync(join(tesseractCoreDir, f), join(distDir, f));
console.log(`dist/*.wasm（tesseract.js-core: ${selectedWasms.join(', ')}）`);
