// 手机号泄露门禁（白名单制）。
//
// # 为什么要有这条
//
// 文档示例、测试夹具、更新日志里曾把「中间清零、留真实尾号」的号当成脱敏 ——
// 带真实尾号的形态谁都能认出是哪个账号，掩码不等于可发布。
//
// # 规则（强硬、白名单制）
//
// 任何 11 位手机号形状的字符串，必须是 ALLOW 里的占位号之一；掩码形状的
// 尾四位也必须在 ALLOW 的尾号集合里。不在白名单就是错误（退出码 1），不是警告 ——
// 这类东西一旦进 git，就只能靠改历史收回。
//
// 为什么不做黑名单：尾号空间只有一万，任何形式的黑名单（包括哈希版）都能被
// 穷举还原，黑名单文件本身会变成第二份泄露源。所以只放白名单；
// 真实数据只放本机 data/（已 gitignore），仓里不留。
//
// 多个号并排时用 phone1/phone2 或「手机号一/手机号二」代指区分，不写真实片段。
//
// 用法：
//
//     node scripts/check-phone-leak.mjs            # 扫 git 跟踪的文本文件
//     node scripts/check-phone-leak.mjs --all      # 连未跟踪 + 全部提交信息一起扫（提交前自查用）
//     node scripts/check-phone-leak.mjs --commits  # 只查提交信息
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** 仓库根：从脚本所在目录往上找 `.git`。
 *  ⚠ 不能写死 `..`：这份脚本在面板仓是 `tools/plugin-shared/`（根在上两级），
 *  在插件仓是 `scripts/`（根在上一级）—— 写死一个就有一边扫错目录（静默"全过"）。 */
function findRoot(start) {
  let d = start;
  for (let i = 0; i < 6; i += 1) {
    if (existsSync(join(d, '.git'))) return d;
    const up = dirname(d);
    if (up === d) break;
    d = up;
  }
  return start;
}

const ROOT = findRoot(resolve(dirname(fileURLToPath(import.meta.url)), '..'));

/** 唯一允许出现的手机号（占位号，与任何真实账号无关）。
 *  白名单最小化：只放占位号。确需新增豁免走人工审批，注释里用代指说明，
 *  不写具体号。多个号并排区分时用 phone1/phone2 改写，不往这里加号。 */
const ALLOW = [
  '13800013800',
  '19900000000',
];
const ALLOW_TAILS = new Set(ALLOW.map((n) => n.slice(-4)));

const TEXT_EXT = new Set([
  '.md', '.mjs', '.js', '.ts', '.tsx', '.json', '.txt', '.yml', '.yaml', '.sh', '.css', '.html',
]);
/** 这些目录是构建产物/依赖，不扫（它们要么来自源码，要么不是本项目文本）。 */
const SKIP_DIR = /(^|\/)(node_modules|dist|release|target|\.git|data|\.tmp)\//;

function listFiles() {
  const all = process.argv.includes('--all');
  if (all) {
    const out = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], {
      cwd: ROOT, encoding: 'utf8',
    });
    return out.split('\n').filter(Boolean);
  }
  const out = execFileSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8' });
  return out.split('\n').filter(Boolean);
}

const files = listFiles().filter((f) => TEXT_EXT.has(extname(f)) && !SKIP_DIR.test(`${f}/`));
const bad = [];

for (const f of files) {
  let text;
  try {
    text = readFileSync(join(ROOT, f), 'utf8');
  } catch {
    continue;
  }
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    // 跳过 hex dump / base64 常量：那些长串里随便三个数字就能拼出一个"手机号"，
    // 抓包样本和密钥表全是这种行（实测抓包样本的 hex 里就误报过一串"手机号"）。
    const t = line.trim();
    if (t.length >= 32 && /^[0-9a-fA-F'"+,\s]+$/.test(t)) continue;
    if (t.length >= 32 && /^[A-Za-z0-9+/=]{32,}$/.test(t)) continue;
    // ① 完整 11 位号码：必须在白名单
    for (const m of line.matchAll(/(?<![0-9])1[3-9][0-9]{9}(?![0-9])/g)) {
      const n = m[0];
      if (!ALLOW.includes(n)) bad.push([f, i + 1, `完整号码 ${n}`, '不在白名单里']);
    }
    // ② 掩码形状：尾四位必须在白名单尾号里
    for (const m of line.matchAll(/(?<![0-9])(1[0-9]{2})\*{2,8}([0-9]{4})(?![0-9])/g)) {
      const tail = m[2];
      if (!ALLOW_TAILS.has(tail)) bad.push([f, i + 1, `掩码 ${m[0]}`, `尾号 ${tail} 不在白名单里`]);
    }
  }
}

// ③ 提交信息：**零号码区**。完整号、号段掩码、挂尾号掩码、合成号全都不行。
//
// 为什么比文件还严：文件里的合成号有 ALLOW 兜着，提交信息没有「形状」要保留 ——
// 要指代就写「某号」。而且提交信息改起来要重写历史，代价比改文件高一个量级。
//
// 扫 --branches --tags 而不是 --all：--all 会带上 filter-repo 留下的不可达旧对象
// （改写前的历史），扫它们只会报已经修好的问题。
function checkCommitMessages() {
  let out;
  try {
    out = execFileSync('git', ['log', '--branches', '--tags', '--format=%h%x00%B%x01'], {
      cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
    });
  } catch {
    return; // 空仓（还没提交）时 git log 会失败，不算错误
  }
  // 只认「像手机号」的写法，别把「14」「172」「**1492**」这类当成号码：
  //   ① 完整 11 位：1[3-9] + 9 位数字
  //   ② 号段掩码：1[3-9] + 数字 + ** + 至多 4 位数字（前后不许贴 *，免得吃掉 Markdown 粗体）
  //   ③ 挂尾号掩码：3 个以上 * + 4 位数字（`**1492**` 是粗体，只有 2 个 *，放过）
  // 挂尾号掩码要求 `*` 前面不是数字：真掩码是 `****7542` 这种独立写法，
  // `15006**` 是协议字段值（数字后面跟星号），不算号码。
  const ANY_NUMBER = /(?<![0-9A-Za-z*])(?:1[3-9][0-9]{9}|1[3-9][0-9]{0,8}\*{2,}[0-9]{0,4}(?!\*)|(?<![0-9])\*{3,}[0-9]{4}(?!\*))(?![0-9])/g;
  for (const rec of out.split('\x01')) {
    const trimmed = rec.trim();
    if (trimmed === '') continue;
    const sep = trimmed.indexOf('\x00');
    if (sep < 0) continue;
    const hash = trimmed.slice(0, sep);
    const body = trimmed.slice(sep + 1);
    body.split('\n').forEach((line, idx) => {
      // 40 位 hash 会撞号，提交信息里常见
      if (/[0-9a-f]{40}/.test(line)) return;
      for (const m of line.matchAll(ANY_NUMBER)) {
        bad.push([`提交 ${hash}`, idx + 1, m[0], '提交信息是零号码区，改写成「某号」']);
      }
    });
  }
}

if (process.argv.includes('--commits') || process.argv.includes('--all')) checkCommitMessages();

if (bad.length === 0) {
  console.log(`ok: 没有手机号泄露（扫了 ${files.length} 个文本文件；白名单 ${ALLOW.length} 个占位号）`);
  process.exit(0);
}

console.error(`✗ 发现 ${bad.length} 处手机号泄露：\n`);
for (const [f, ln, what, why] of bad.slice(0, 40)) {
  console.error(`  ${relative(ROOT, join(ROOT, f))}:${ln}  ${what} —— ${why}`);
}
if (bad.length > 40) console.error(`  …还有 ${bad.length - 40} 处`);
console.error(`
改法：文件里的样例换成 ALLOW 里的占位号（${ALLOW.join(' / ')}）；多个号并排用 phone1/phone2 代指。
提交信息是**零号码区**：完整号、号段掩码、挂尾号掩码、合成号全都不行，要指代就写「某号」。
真实数据只放本机 data/（已 gitignore），仓里不留。
`);
process.exit(1);
