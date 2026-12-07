// 构建 panel-llrt 产物：dist/panel-llrt/mgmusic.js、清单与 mgmusic.webui/。
// src/ 与面板仓的宿主契约独立维护，不做旧版源码转换。

import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = join(ROOT, 'src');
const OUT = process.env.PANEL_LLRT_DIST ?? join(ROOT, 'dist', 'panel-llrt');
const NAME = 'mgmusic';
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));

const src = readFileSync(join(SRC, 'mgmusic.js'), 'utf8');

// 构建前验证 LLRT 宿主契约、云盘联动与删除联动账号入口，避免装入旧版源码。
const must = [
  ["import host from './panel-host.mjs'", '宿主契约：相对导入 panel-host.mjs（node 没有 panel: 协议）'],
  ['register_web(', '新面板的 WebUI 分发器'],
  ['await host.sqlite_exec(', 'state 表存储（异步）'],
  // 云盘账号表只读与同步路由是发布契约。
  ['function readMcloudAccounts(', '云盘账号表只读'],
  ["'POST api/link/sync'", '云盘同步路由'],
  // 删除联动账号必须同时写入 link_disabled，否则下次同步会重建。
  ['function removeDevice(', '删账号 + 禁用联动'],
  ["'POST api/remove'", '删账号路由'],
];
for (const [needle, why] of must) {
  if (!src.includes(needle)) {
    console.error(`❌ src/mgmusic.js 缺少 ${JSON.stringify(needle)}（${why}）`);
    process.exit(1);
  }
}
if (/^import[^\n]*from ['"]host-api['"]/m.test(src)) {
  console.error("❌ src/mgmusic.js 里还有 0.3.x 的 `from 'host-api'` 导入");
  process.exit(1);
}

const verInJs = (src.match(/^const VERSION = '([^']+)';$/m) || [])[1];
const manifest = JSON.parse(readFileSync(join(ROOT, 'mgmusic.panel.json'), 'utf8'));
const verInManifest = String(manifest.version || '');
if (verInJs !== pkg.version || verInManifest !== pkg.version) {
  console.error('❌ 版本不一致：package.json=' + pkg.version
    + ' / src/mgmusic.js=' + String(verInJs)
    + ' / mgmusic.panel.json=' + verInManifest);
  console.error('   三处要一起改（面板列表读清单，界面读 VERSION）');
  process.exit(1);
}

const banner = [
  `// 由 cmusic-others/mgmusic-plugin/src/mgmusic.js 构建生成（panel-llrt 0.4.x 版）—— **不要手改这个文件**。`,
  '//',
  '//   改代码：编辑插件项目的 src/，然后 `npm run deploy:panel`（构建 + 装进实例）',
  `//   mgmusic-plugin ${pkg.version} · 插件 \`${NAME}\``,
  '',
].join('\n');

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });
writeFileSync(join(OUT, `${NAME}.js`), banner + src);
console.log(`  ✅ ${OUT}/${NAME}.js（${(Buffer.byteLength(banner + src) / 1024).toFixed(1)} KB）`);

// 整目录替换可清除已删除的旧 UI 文件。
const webOut = join(OUT, `${NAME}.webui`);
cpSync(join(SRC, 'webui'), webOut, { recursive: true });
for (const f of ['index.html', 'style.css', 'app.js', 'boot.js']) {
  const kb = (Buffer.byteLength(readFileSync(join(webOut, f))) / 1024).toFixed(1);
  console.log(`  ✅ ${webOut}/${f}（${kb} KB）`);
}

// 面板样式门禁要求界面包含 --style-ver。
const css = readFileSync(join(webOut, 'style.css'), 'utf8');
if (!css.includes('--style-ver')) {
  console.error('❌ 产物 style.css 里没有 --style-ver：panel-llrt 的 check-plugin-style 会红');
  process.exit(1);
}

const manifestSrc = join(ROOT, `${NAME}.panel.json`);
const manifestDst = join(OUT, `${NAME}.panel.json`);
cpSync(manifestSrc, manifestDst);
console.log(`  ✅ ${manifestDst}`);
console.log(`\n产物已写到 dist/panel-llrt/（${NAME}.js + ${NAME}.webui/ + ${NAME}.panel.json）；装进实例用 npm run deploy:panel`);
