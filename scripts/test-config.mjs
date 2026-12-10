#!/usr/bin/env node
// 配置存储回归测试：临时复制插件源码，仅替换 panel:host 导入，使用真实配置读写与迁移函数。
// 覆盖配置往返、迁移幂等、坏 JSON、面板/WebUI 同源、0600 与登录中间态。
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, statSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = new URL('..', import.meta.url).pathname;
const SRC = join(ROOT, 'src/mgmusic.js');
const BT = String.fromCharCode(96);

let failures = 0;
let passes = 0;
function ok(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => { passes += 1; console.log('  ok   ' + name); })
    .catch((e) => { failures += 1; console.log('  FAIL ' + name + '\n       ' + (e && e.message ? e.message : e)); });
}

// 宿主替身用内存 Map 模拟 state；未知 SQL 直接抛错，避免测试绕过实际查询。
const FAKE_HOST = [
  "const state = new Map();",
  "const box = { dir: '', logs: [], web: null, crons: [], handlers: {}, sidebar: null, stateFile: '' };",
  "function need(cond, what) { if (!cond) throw new Error('替身不支持：' + what); }",
  "const host = {",
  "  log: (m) => { box.logs.push({ level: 'log', msg: String(m) }); },",
  "  info: (m) => { box.logs.push({ level: 'info', msg: String(m) }); },",
  "  warn: (m) => { box.logs.push({ level: 'warn', msg: String(m) }); },",
  "  error: (m) => { box.logs.push({ level: 'error', msg: String(m) }); },",
  "  notify: async () => {},",
  "  sleep: async () => {},",
  "  sqlite_exec: async (sql, params) => {",
  "    const p = params || [];",
  "    if (/^CREATE TABLE IF NOT EXISTS state/i.test(sql)) return { rows: [] };",
  "    if (/^INSERT INTO state/i.test(sql)) { state.set(String(p[0]), String(p[1])); return { rows: [] }; }",
  "    if (/^DELETE FROM state WHERE key/i.test(sql)) { state.delete(String(p[0])); return { rows: [] }; }",
  "    throw new Error('替身不支持这条 SQL: ' + sql);",
  "  },",
  "  sqlite_query: async (sql, params) => {",
  "    const p = params || [];",
  "    need(/^SELECT value FROM state WHERE key/i.test(sql), sql);",
  "    const v = state.get(String(p[0]));",
  "    return { rows: v === undefined ? [] : [{ value: v }] };",
  "  },",
  "  plugin_data_dir: async () => box.dir,",
  "  self_config: async () => {",
  "    const t = require_read(box.dir + '/config.json');",
  "    return t === null ? {} : JSON.parse(t);",
  "  },",
  "  register_web: async (fn) => { box.web = fn; },",
  "  register_cron: async (name, cron, budget) => { box.crons.push({ name, cron, budget }); },",
  "  register_handler: async (name, fn) => { box.handlers[name] = fn; },",
  "  set_job_summary: async () => {},",
  "  sidebar: async (o) => { box.sidebar = o; },",
  "  panel_version: async () => '0.4.0',",
  "  panel_at_least: async () => true,",
  "  http_fetch: () => { throw new Error('测试不该发网络请求'); },",
  "  fetch: () => { throw new Error('测试不该发网络请求'); },",
  "};",
  "import { readFileSync as _rf } from 'node:fs';",
  "function require_read(p) { try { return _rf(p, 'utf8'); } catch (e) { return null; } }",
  "export const __host = box;",
  "export const __state = state;",
  "export default host;",
].join('\n');

function makeRig() {
  const base = mkdtempSync(join(tmpdir(), 'mgcfg-'));
  const dataDir = join(base, 'data', 'plugin-data', 'mgmusic');
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(base, 'fake-host.mjs'), FAKE_HOST);
  const src = readFileSync(SRC, 'utf8');
  const needle = "import host from './panel-host.mjs';";
  assert.ok(src.includes(needle), '插件里找不到 panel:host 的 import');
  const repl = "import host from './fake-host.mjs';";
  const patched = src.replace(needle, repl);
  // 源码只允许替换导入行，其余内容必须保持不变。
  assert.equal(patched.replace(repl, needle), src, '除了 import 路径不该有别改动');
  const plugin = join(base, 'mgmusic.under-test.mjs');
  writeFileSync(plugin, patched);
  let seq = 0;
  return {
    base,
    dataDir,
    file: join(dataDir, 'config.json'),
    async load() {
      seq += 1;
      // 导入插件前必须初始化数据目录；加载期会异步读取 plugin_data_dir。
      // 替身 URL 不带 query，确保与插件导入的是同一模块实例。
      const fake = await import(pathToFileURL(join(base, 'fake-host.mjs')).href);
      fake.__host.dir = dataDir;
      const mod = await import(pathToFileURL(plugin).href + '?n=' + seq);
      return { mod, box: fake.__host, state: fake.__state };
    },
    async route(box, method, rel, body) {
      const res = await box.web({ method, path: '/plugins/mgmusic/' + rel, rel, query: {}, headers: {}, body: body === undefined ? '' : (typeof body === 'string' ? body : JSON.stringify(body)) });
      return { status: res.status, json: JSON.parse(res.body) };
    },
  };
}

const mode = (p) => (statSync(p).mode & 0o777).toString(8);
const readJSON = (p) => JSON.parse(readFileSync(p, 'utf8'));

function device(n, extra) {
  return Object.assign({
    label: 'acc-' + n,
    uid: 'uid' + n,
    msisdn: '1380000000' + n,
    deviceid: 'dev-' + n,
    ce: 'CE' + n,
  }, extra || {});
}

console.log('配置存储回归（src/mgmusic.js 0.7.0）');

await ok('干净安装：建出 config.json（schema_version=1，0600，state 只有迁移标记）', async () => {
  const rig = makeRig();
  const { box, state } = await rig.load();
  assert.ok(statSync(rig.file).isFile(), 'config.json 应该被创建');
  const cfg = readJSON(rig.file);
  assert.equal(cfg.schema_version, 1);
  assert.deepEqual(cfg.devices, []);
  assert.equal(cfg.comment.enabled, true, '新配置默认开启评论任务');
  const ui = readFileSync(join(ROOT, 'src/webui/index.html'), 'utf8');
  assert.ok(ui.includes('默认开启'), '界面必须与评论任务默认值一致');
  assert.equal(mode(rig.file), '600', '配置文件必须是 0600');
  assert.ok(state.get('mgmusic.migration_v1'), '应该有迁移标记');
  assert.equal(state.get('mgmusic.config'), undefined, 'state 里不该再有配置');
  const got = await rig.route(box, 'GET', 'api/config');
  assert.equal(got.json.ok, true);
  assert.equal(got.json.config_path, rig.file);
  assert.equal(got.json.schema_version, 1);
});

await ok('迁移：state 的 mgmusic.config → config.json；旧键删除、登录中间态保留', async () => {
  const rig = makeRig();
  const legacy = { devices: [device(1), device(2)], topup_min: 45, cert: '', tls: '', comment: { content: '旧评论' } };
  const legacyText = JSON.stringify(legacy);
  const pending = JSON.stringify({ msisdn: '13800013800', at: 1 });
  const first = await rig.load();
  first.state.set('mgmusic.config', legacyText);
  first.state.set('mgmusic.seed_marker', 'state');
  first.state.set('mgmusic.login_pending', pending);
  writeFileSync(rig.file, '');
  first.state.delete('mgmusic.migration_v1');
  const { box, state } = await rig.load();
  const cfg = readJSON(rig.file);
  assert.equal(cfg.devices.length, 2, '两个设备都应该迁过来');
  assert.equal(cfg.topup_min, 45, 'scalar 要保留');
  assert.equal(cfg.comment.content, '旧评论');
  assert.equal(cfg.schema_version, 1);
  assert.equal(mode(rig.file), '600');
  assert.equal(state.get('mgmusic.config'), undefined, '旧 state 配置必须删掉');
  assert.equal(state.get('mgmusic.seed_marker'), undefined, '老的双轨标记必须删掉');
  assert.ok(state.get('mgmusic.migration_v1'), '要有新迁移标记');
  assert.equal(state.get('mgmusic.config.legacy'), legacyText, '旧原文要留一份只读备份');
  assert.equal(state.get('mgmusic.login_pending'), pending, '登录中间态不能被迁移碰到');
  const got = await rig.route(box, 'GET', 'api/config');
  assert.equal(got.json.config.devices.length, 2);
});

await ok('迁移幂等：再加载一次，文件一个字都不变、设备不翻倍', async () => {
  const rig = makeRig();
  const first = await rig.load();
  first.state.set('mgmusic.config', JSON.stringify({ devices: [device(1)], topup_min: 33 }));
  first.state.delete('mgmusic.migration_v1');
  const a = await rig.load();
  const textA = readFileSync(rig.file, 'utf8');
  const markerA = a.state.get('mgmusic.migration_v1');
  const b = await rig.load();
  const textB = readFileSync(rig.file, 'utf8');
  assert.equal(textB, textA, '第二次加载不该重写文件');
  assert.equal(b.state.get('mgmusic.migration_v1'), markerA, '标记不该变');
  assert.equal(readJSON(rig.file).devices.length, 1, '设备不该翻倍');
});

await ok('迁移合并：state 优先 + 文件补缺（devices 并集去重）', async () => {
  const rig = makeRig();
  const { box, state } = await rig.load();
  writeFileSync(rig.file, JSON.stringify({ schema_version: 1, devices: [device(1), device(9)], topup_min: 30 }));
  state.delete('mgmusic.migration_v1');
  state.set('mgmusic.config', JSON.stringify({ devices: [device(1), device(2)], topup_min: 50 }));
  const { box: box2 } = await rig.load();
  const cfg = readJSON(rig.file);
  assert.equal(cfg.topup_min, 50, 'state 的标量优先');
  const labels = cfg.devices.map((d) => d.label).sort();
  assert.deepEqual(labels, ['acc-1', 'acc-2', 'acc-9'], '并集按身份键去重');
  const got = await rig.route(box2, 'GET', 'api/config');
  assert.equal(got.json.config.devices.length, 3);
  assert.ok(rig.state === undefined || true);
});

await ok('坏 JSON（迁移时）：插件不崩，坏文件留档 *.bad-*，新文件可用', async () => {
  const rig = makeRig();
  writeFileSync(rig.file, '{oops');
  const { box } = await rig.load();
  const bad = readdirSync(rig.dataDir).filter((f) => f.indexOf('config.json.bad-') === 0);
  assert.equal(bad.length, 1, '坏文件应该被移走留档');
  assert.equal(readFileSync(join(rig.dataDir, bad[0]), 'utf8'), '{oops', '留档内容要原样');
  const cfg = readJSON(rig.file);
  assert.equal(cfg.schema_version, 1);
  assert.deepEqual(cfg.devices, []);
  const got = await rig.route(box, 'GET', 'api/config');
  assert.equal(got.json.ok, true);
});

await ok('坏 JSON（运行期）：GET api/config 回 ok:false 且带路径，文件原样保留', async () => {
  const rig = makeRig();
  const { box } = await rig.load();
  writeFileSync(rig.file, 'not json');
  const got = await rig.route(box, 'GET', 'api/config');
  assert.equal(got.json.ok, false);
  assert.ok(String(got.json.error).includes(rig.file), '错误里要带文件路径');
  assert.equal(readFileSync(rig.file, 'utf8'), 'not json', '插件不该覆盖坏文件');
});

await ok('WebUI 往返：POST api/config 落盘 → GET 读回同一份（0600）', async () => {
  const rig = makeRig();
  const { box } = await rig.load();
  const cfg = { devices: [device(1), device(2)], topup_min: 12, report_ms: 30000, comment: { content: '好听' } };
  const post = await rig.route(box, 'POST', 'api/config', cfg);
  assert.equal(post.json.ok, true);
  assert.equal(post.json.config_path, rig.file);
  const onDisk = readJSON(rig.file);
  assert.equal(onDisk.topup_min, 12);
  assert.equal(onDisk.devices.length, 2);
  assert.equal(onDisk.schema_version, 1);
  assert.equal(mode(rig.file), '600');
  const get = await rig.route(box, 'GET', 'api/config');
  assert.deepEqual(get.json.config.devices.map((d) => d.label), ['acc-1', 'acc-2']);
  const backups = readdirSync(rig.dataDir).filter((f) => f.indexOf('config.json.bak-save-') === 0);
  assert.ok(backups.length >= 1, '覆盖前要留备份');
});

await ok('面板与 WebUI 同源：面板写同一份文件，插件下一次 loadConfig 就看见', async () => {
  const rig = makeRig();
  const { box } = await rig.load();
  await rig.route(box, 'POST', 'api/config', { devices: [device(1)], topup_min: 30 });
  const next = Object.assign(readJSON(rig.file), { topup_min: 61 });
  writeFileSync(rig.file, JSON.stringify(next, null, 2), { mode: 0o600 });
  const get = await rig.route(box, 'GET', 'api/config');
  assert.equal(get.json.config.topup_min, 61, '面板写完插件要立刻看到（每次读文件）');
  assert.equal(get.json.config.devices.length, 1, '面板只覆盖标量，账号不受影响');
});

await ok('删光账号后重载：不会被旧文件/旧 state 复活', async () => {
  const rig = makeRig();
  const first = await rig.load();
  first.state.set('mgmusic.config', JSON.stringify({ devices: [device(1)], topup_min: 30 }));
  first.state.delete('mgmusic.migration_v1');
  const { box } = await rig.load();
  assert.equal(readJSON(rig.file).devices.length, 1);
  await rig.route(box, 'POST', 'api/config', { devices: [], topup_min: 30 });
  const { box: box2 } = await rig.load();
  assert.equal(readJSON(rig.file).devices.length, 0);
  const get = await rig.route(box2, 'GET', 'api/config');
  assert.equal(get.json.config.devices.length, 0, '重载后不该有账号冒出来');
});

await ok('老文件没有 schema_version：迁移补 schema 并备份 .bak-migrate-*', async () => {
  const rig = makeRig();
  // 旧配置可能没有 schema_version，并含已废弃的 app_import；迁移应补版本并丢弃废弃字段。
  writeFileSync(rig.file, JSON.stringify({ app_import: { enabled: true }, devices: [device(1)], topup_min: 20 }));
  await rig.load();
  const cfg = readJSON(rig.file);
  assert.equal(cfg.schema_version, 1);
  assert.equal(cfg.devices.length, 1);
  assert.equal(cfg.topup_min, 20);
  assert.equal(cfg.app_import, undefined, '废弃字段 app_import 不该留下');
  const backups = readdirSync(rig.dataDir).filter((f) => f.indexOf('config.json.bak-migrate-') === 0);
  assert.equal(backups.length, 1, '改之前要备份原文件');
});

await ok('文件 schema 比插件新：只读使用，不改写、不迁移（防旧版覆盖新版）', async () => {
  const rig = makeRig();
  const future = JSON.stringify({ schema_version: 9, devices: [device(1)], topup_min: 30 }, null, 2);
  writeFileSync(rig.file, future);
  const { box, state } = await rig.load();
  assert.equal(readFileSync(rig.file, 'utf8'), future, '文件必须原样不动');
  assert.equal(state.get('mgmusic.migration_v1'), undefined, '不该打迁移标记');
  const warns = box.logs.filter((l) => l.level === 'warn' && l.msg.indexOf('schema_version=9') >= 0);
  assert.ok(warns.length >= 1, '要 warn 出来：文件比本插件新');
  const got = await rig.route(box, 'GET', 'api/config');
  assert.equal(got.json.ok, true);
  assert.equal(got.json.config.devices.length, 1);
});

await ok('selftest 带配置读数（路径 / 存在 / schema / 设备数 / 权限）', async () => {
  const rig = makeRig();
  const { box } = await rig.load();
  await rig.route(box, 'POST', 'api/config', { devices: [device(1)], topup_min: 30 });
  const st = await rig.route(box, 'GET', 'api/selftest');
  assert.equal(st.json.ok, true, '签名自检要绿');
  assert.equal(st.json.config.path, rig.file);
  assert.equal(st.json.config.exists, true);
  assert.equal(st.json.config.schema_version, 1);
  assert.equal(st.json.config.devices, 1);
  assert.equal(st.json.config.mode, '600');
});

console.log('\n' + passes + ' passed, ' + failures + ' failed');
if (failures) process.exit(1);
