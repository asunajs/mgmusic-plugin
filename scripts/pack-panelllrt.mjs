// 打包 panel-llrt 发布资产：mgmusic.js、清单与 mgmusic.webui/ 平铺在 zip 根。
// 面板加载器只扫描插件顶层的 JS、清单和 WebUI 目录。
// 输出 dist/mgmusic-plugin-<version>-panel<NN>.zip、.sha256 与 SHA256SUMS；NN 由清单 min_panel 推导。

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { makeZip } from './zip.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DIST = join(ROOT, 'dist', 'panel-llrt');
const NAME = 'mgmusic';
const WEBUI_FILES = ['index.html', 'style.css', 'app.js', 'boot.js'];

function die(msg) {
  console.error(`❌ ${msg}`);
  process.exit(1);
}

const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const version = pkg.version;
// panel 标签由清单 min_panel 推导，避免与清单不一致。
const manifestSrc = readFileSync(join(ROOT, 'dist/panel-llrt/mgmusic.panel.json'), 'utf8');
const minPanel = String(JSON.parse(manifestSrc).min_panel || '');
if (!minPanel) die('清单缺 min_panel');
const SERIES = minPanel.split('.').slice(0, 2).join('.');
const PANEL_TAG = 'panel' + SERIES.split('.')[1].padStart(2, '0');
const zipName = `mgmusic-plugin-${version}-${PANEL_TAG}.zip`;
const outDir = join(ROOT, 'dist');
const zipPath = join(outDir, zipName);

const files = [];
for (const f of [`${NAME}.js`, `${NAME}.panel.json`]) {
  const p = join(DIST, f);
  if (!existsSync(p)) die(`缺 ${f}（先 npm run build:panelllrt）`);
  files.push({ name: f, path: p });
}
for (const f of WEBUI_FILES) {
  const p = join(DIST, `${NAME}.webui`, f);
  if (!existsSync(p)) die(`缺 ${NAME}.webui/${f}（先 npm run build:panelllrt）`);
  files.push({ name: `${NAME}.webui/${f}`, path: p });
}

for (const f of files) {
  if (f.name.split('/').some((s) => s === '' || s === '.' || s === '..')) {
    die(`zip 里有面板会拒绝的路径：${f.name}`);
  }
  if (f.name.split('/').some((s) => s.startsWith('.'))) {
    die(`zip 里不允许隐藏路径段（面板会拒）：${f.name}`);
  }
}
if (!files.some((f) => f.name === `${NAME}.js`)) die(`${NAME}.js 不在包根目录（0.4 要求平铺）`);

// 发布前验证产物用的是 0.10 的 host 契约（`./panel-host.mjs`）：
// 0.9 的 `panel:host` 是内置 llrt 的 native module，node 侧靠解析钩子，0.10 已经没有那条路了。
const js = readFileSync(join(DIST, `${NAME}.js`), 'utf8');
if (!js.includes("from './panel-host.mjs'")) {
  die(`${NAME}.js 里没有 panel:host —— 这是旧契约的产物 —— 0.10 起插件必须 import './panel-host.mjs'，重跑 build:panelllrt`);
}

const entries = files.map((f) => ({ name: f.name, data: readFileSync(f.path) }));
const zip = makeZip(entries);
const sum = createHash('sha256').update(zip).digest('hex');

mkdirSync(outDir, { recursive: true });
rmSync(zipPath, { force: true });
writeFileSync(zipPath, zip);
writeFileSync(`${zipPath}.sha256`, `${sum}  ${zipName}\n`);
writeFileSync(join(outDir, 'SHA256SUMS'), `${sum}  ${zipName}\n`);

const total = entries.reduce((n, e) => n + e.data.length, 0);
console.log(`✅ ${zipPath}`);
console.log(
  `   ${entries.length} 个文件，解压后 ${(total / 1024).toFixed(1)} KB，zip ${(zip.length / 1024).toFixed(1)} KB`,
);
console.log(`   sha256 ${sum}`);
for (const e of entries) console.log(`   · ${e.name}  ${(e.data.length / 1024).toFixed(1)} KB`);
