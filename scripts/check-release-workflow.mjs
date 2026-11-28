#!/usr/bin/env node
// 发布工作流必须调用已定义的 npm 脚本，并按通配符选择由当前清单生成的安装包。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const workflow = readFileSync(join(ROOT, '.github/workflows/release.yml'), 'utf8');

const commands = [...workflow.matchAll(/npm run ([\w:-]+)/g)].map((m) => m[1]);
assert.ok(commands.length > 0, '发布工作流没有调用 npm 脚本');
for (const command of commands) {
  assert.ok(pkg.scripts[command], `发布工作流调用不存在的脚本：${command}`);
}

const zip = workflow.match(/ZIP=\$\(ls ([^)]+)\)/);
assert.ok(zip, '发布工作流没有选择 zip');
assert.equal(zip[1], 'dist/*-panel*.zip', '安装包后缀由 min_panel 推导，工作流不能写死');

console.log(`ok: 发布工作流的 ${commands.length} 个 npm 脚本与安装包通配符有效`);
