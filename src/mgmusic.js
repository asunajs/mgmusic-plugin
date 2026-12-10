// 咪咕音乐金币中心 LLRT 插件。
//
// 用户配置唯一来源：<PANEL_DATA_DIR>/plugin-data/mgmusic/config.json（UTF-8、0600）。
// loadConfig() 每次重读；面板表单与 WebUI 共用该文件。state 只保存登录中间态和迁移数据。
//
// 迁移契约：旧 state 的 mgmusic.config 与文件合并，state 优先、devices 去重；
// 先备份再原子写，旧配置存入 mgmusic.config.legacy，migration_v1 保证幂等。
// 坏 JSON 留档；文件 schema 更新时只读，防止旧插件覆盖；迁移失败不阻断加载。
//
// WebUI 与 cron 共用 busy 锁。daily 预算 120 秒，WebUI 请求预算 30 秒；
// 「立即跑一次」必须走面板任务接口，插件 /run 仅保留兼容。
//
// 协议约束：songTime 按 ce 记账，上报与领奖使用同一 ce；请求统一 Accept-Encoding: identity。
import host from './panel-host.mjs';
// LLRT node:fs 不支持 copyFileSync/unlinkSync，existsSync 不可靠；备份用读后写，存在性用 statSync + try/catch。
import { chmodSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const VERSION = '0.9.1';
const PLUGIN = 'mgmusic';
const API = '/plugins/mgmusic/api';
const RUN_BUDGET_MS = 100000; // cron 预算 120 秒，内部预留 20 秒收尾。

// 日志 op 异步返回 Promise；success/fail 分别映射为 info/error，保持调用方语义。
function emitLog(level, msg) {
    try {
        // 日志失败不改变业务结果；吞掉拒绝避免未处理 rejection。
        void Promise.resolve(host[level](String(msg))).catch(function () {});
    } catch (e) {
    }
}
function info(msg) { emitLog('info', msg); }
function warn(msg) { emitLog('warn', msg); }
function error(msg) { emitLog('error', msg); }
function success(msg) { emitLog('info', msg); }
function fail(msg) { emitLog('error', msg); }
// 自动换票属于内部机制，正常时用户不该看到；宿主没有 debug 就丢弃，不降级到 info。
function debug(msg) {
    if (typeof host.debug !== 'function') return;
    try {
        void Promise.resolve(host.debug(String(msg))).catch(function () {});
    } catch (e) {
    }
}

// 同步 SQL 占住插件引擎线程，以保持原同步步骤机语义；配置读写保持同步。
const ST_LOGIN_PENDING = 'mgmusic.login_pending';
const ST_MIGRATION = 'mgmusic.migration_v1';
const ST_LEGACY_CONFIG = 'mgmusic.config.legacy';
const ST_LEGACY_STATE_CONFIG = 'mgmusic.config';
const ST_SEED_MARK_OLD = 'mgmusic.seed_marker';

// state 表由插件加载时幂等创建，面板不预建。
// 顶层可以 await（ESM）：面板的 host API 一律异步，插件这边不再有「同步版」。
await host.sqlite_exec(
    'CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)',
    [],
);

async function stateGet(key) {
    const r = await host.sqlite_query('SELECT value FROM state WHERE key = ?1', [key]);
    const rows = (r && Array.isArray(r.rows)) ? r.rows : [];
    if (!rows.length) return null;
    const v = rows[0].value;
    return (v === undefined || v === null) ? null : String(v);
}

async function stateSet(key, text) {
    await host.sqlite_exec(
        'INSERT INTO state (key, value, updated_at) VALUES (?1, ?2, ?3) '
        + 'ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
        [key, String(text), String(Date.now())],
    );
}

async function stateDel(key) {
    await host.sqlite_exec('DELETE FROM state WHERE key = ?1', [key]);
}

const BASE = 'https://app.c.nf.migu.cn';
const COMMENT_BASE = 'https://app.pd.nf.migu.cn';
const ACTIVITY = 'MAC_KF_CBH_JBZX';
const REFERER = 'https://h5.nf.migu.cn/app/v4/n/gold-coin-center/index.html';
const UA = 'Mozilla/5.0 (iPad; CPU OS 18_7 like Mac OS X) AppleWebKit/605.1.15 '
    + '(KHTML, like Gecko) Mobile/15E148 migumobilemusic/8.9.4';

const PASSPORT = 'https://passport.migu.cn';
const LOGIN_PAGE = 'https://passport.migu.cn/login?sourceid=100001&apptype=0&authType=MiguPassport&display=web&logintype=1';

// 云盘 auth 换票契约：先以 toSourceId=012008 取临时票，再加 ANDT 前缀调咪咕 token-validate 换 userId。
const MCLOUD_SPEC_URL = 'https://user-njs.yun.139.com/user/querySpecTokenV2';
const MCLOUD_SPEC_SOURCE = '012008';
const MCLOUD_UA = 'MCloudApp/4.2.1 (Macintosh; macOS)';
const MIGU_H5_TOKEN_URL = 'https://c.musicapp.migu.cn/user/h5/token-validate/v3.0';
const MIGU_TOKEN_SOURCE = '220029';
const LOGIN_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 '
    + '(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

const SD_PATH = '/act-message/report/song-duration/v1';
const SD_UA = 'Mozilla/5.0 (Linux; U; Android 16; zh-cn; M2102K1C Build/SKQ1.211006.001) AppleWebKit/537.36 '
    + '(KHTML, like Gecko) Version/4.0 Chrome/148.0.7778.215 Mobile Safari/537.36';

// ce 与 song-duration 共用 16 字节 ASCII 加法 Vigenère key。
const MG_KEY = 'ccTWaprX2aWmTIgA';

// mgSign 只追加 cert hex 前 32 个 ASCII 字符；配置 cert 可覆盖内置前缀。
const DEFAULT_CERT_PREFIX = '308202333082019ca00302010202044d';

// 任务窗口单位为小时，左闭右开；null 表示全天。
const REPORT_TASKS = [
    ['qsq', '每日浏览社区频道', 8, null],
// 上游已移除 zyd-sign、noon-check、night-check；这些任务统一返回 200013，继续上报会误判 daily 失败。
];

// 评论任务由 App 评论事件记账，不走 task-report。
const COMMENT_TASK_ID = 'c840d039adfd4c04920d92c04120baa8';

const DEFAULTS = {
    devices: [],
// link_disabled 仅跳过云盘联动：不新建、更新或重换票；已有咪咕账号保留。禁用不等同删除。
    link_disabled: [],
    topup_min: 30,
    report_ms: 60000,
    timeout_ms: 15000,
    task_interval: {
        min_ms: 1000,
        max_ms: 3000,
    },
    cert: '',
    tls: '', // 空串使用 rustls；'native' 使用平台 TLS。
    comment: {
        enabled: true,
        song_id: '600929000006498997',
        content: '好听',
        resource_type: '2',
        comment_info: '',
        target_comment_id: '',
        log_id: '',
        fk_token: '',
        source: 'app',
        mode: 'android', // android 使用 Android V005 评论头；ios 使用 iOS 头；h5 使用 H5 头。
        path: '/user/api/comment/add/v2.0',
        body: null,
        extra: {},
    },
};

const HEX = '0123456789abcdef';


// LLRT 无 TextEncoder；按 Unicode 码点编码为 UTF-8。
function utf8(s) {
    const out = [];
    for (let i = 0; i < s.length; i += 1) {
        let cp = s.charCodeAt(i);
        if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < s.length) {
            const low = s.charCodeAt(i + 1);
            if (low >= 0xdc00 && low <= 0xdfff) {
                cp = 0x10000 + ((cp - 0xd800) << 10) + (low - 0xdc00);
                i += 1;
            } else {
                cp = 0xfffd;
            }
        } else if (cp >= 0xd800 && cp <= 0xdfff) {
            cp = 0xfffd;
        }
        if (cp < 0x80) {
            out.push(cp);
        } else if (cp < 0x800) {
            out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
        } else if (cp < 0x10000) {
            out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
        } else {
            out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f),
                0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
        }
    }
    return Uint8Array.from(out);
}

function toHexUpper(bytes) {
    let s = '';
    for (let i = 0; i < bytes.length; i += 1) {
        const b = bytes[i];
        s += HEX[(b >> 4) & 15] + HEX[b & 15];
    }
    return s.toUpperCase();
}

// 加法 Vigenère：字节加 key[i % 16] 后输出大写 hex；ce 与 song-duration 共用。
function vigenereHex(text, key) {
    const b = utf8(text);
    const k = utf8(key);
    let s = '';
    for (let i = 0; i < b.length; i += 1) {
        const v = (b[i] + k[i % k.length]) & 0xff;
        s += HEX[(v >> 4) & 15] + HEX[v & 15];
    }
    return s.toUpperCase();
}

function mgEncode(text) {
    return vigenereHex(text, MG_KEY);
}

function makeCe(uid, msisdn, deviceId) {
    // H5 ce 明文顺序为 deviceId → uid → msisdn，不含 ip。
    const pt = 'deviceId=' + deviceId + '&uid=' + uid + '&msisdn=' + msisdn;
    return vigenereHex(pt, MG_KEY);
}


const MD5_S = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];

const MD5_K = (() => {
    const k = new Uint32Array(64);
    for (let i = 0; i < 64; i += 1) {
        k[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) >>> 0;
    }
    return k;
})();

// MD5 变体交换标准 IV 的 B/D；不能替换为标准 MD5。
const MD5_IV = [0x67452301, 0x10325476, 0x98badcfe, 0xefcdab89];

function rotl(x, n) {
    return ((x << n) | (x >>> (32 - n))) >>> 0;
}

function md5Block(state, block) {
    let a = state[0];
    let b = state[1];
    let c = state[2];
    let d = state[3];
    const aa = a;
    const bb = b;
    const cc = c;
    const dd = d;
    const m = new Uint32Array(16);
    for (let j = 0; j < 16; j += 1) {
        const o = j * 4;
        m[j] = ((block[o] | (block[o + 1] << 8) | (block[o + 2] << 16) | (block[o + 3] << 24)) >>> 0);
    }
    for (let i = 0; i < 64; i += 1) {
        let f;
        let g;
        if (i < 16) {
            f = (b & c) | (~b & d);
            g = i;
        } else if (i < 32) {
            f = (d & b) | (~d & c);
            g = (5 * i + 1) & 15;
        } else if (i < 48) {
            f = b ^ c ^ d;
            g = (3 * i + 5) & 15;
        } else {
            f = c ^ (b | ~d);
            g = (7 * i) & 15;
        }
        f = (f + a + MD5_K[i] + m[g]) >>> 0;
        a = d;
        d = c;
        c = b;
        b = (b + rotl(f, MD5_S[i])) >>> 0;
    }
    return [
        (aa + a) >>> 0,
        (bb + b) >>> 0,
        (cc + c) >>> 0,
        (dd + d) >>> 0,
    ];
}

function whiten(bytes, s) {
    const out = new Uint8Array(bytes.length);
    for (let i = 0; i < bytes.length; i += 1) {
        s = (s + (bytes[i] << 1) + 1) & 0xff;
        out[i] = s;
    }
    return { bytes: out, s: s };
}

/**
 * mgSign 契约：start(cert) → append(...) → end()。
 * 输入为各 append 字节与 cert 前 32 个 ASCII 字符。
 * 每个 64 字节块先执行 (s + 2b + 1) & 0xff 链式白化，再做 MD5 压缩。
 * 填充 0x80 与 0，不写 64 位长度；尾部为空时不补 0x80。
 */
function mgSign(appends, cert) {
    const certPrefix = (cert && cert.length >= 32 ? cert : DEFAULT_CERT_PREFIX).slice(0, 32);
    const chunks = appends.concat([utf8(certPrefix)]);
    let total = 0;
    for (let i = 0; i < chunks.length; i += 1) total += chunks[i].length;
    const data = new Uint8Array(total);
    let off = 0;
    for (let i = 0; i < chunks.length; i += 1) {
        data.set(chunks[i], off);
        off += chunks[i].length;
    }

    let state = MD5_IV.slice();
    let s = 0x7a;
    const full = Math.floor(data.length / 64);
    for (let bi = 0; bi < full; bi += 1) {
        const w = whiten(data.subarray(bi * 64, (bi + 1) * 64), s);
        s = w.s;
        state = md5Block(state, w.bytes);
    }
    const rem = data.subarray(full * 64);
    if (rem.length > 0) {
        const w = whiten(rem, s);
        s = w.s;
        const last = new Uint8Array(64);
        last.set(w.bytes);
        last[rem.length] = 0x80;
        state = md5Block(state, last);
    }

    // 16 字节 state 按小端每 4 字节转 hex。
    let out = '';
    for (let i = 0; i < 4; i += 1) {
        const v = state[i];
        for (let j = 0; j < 4; j += 1) {
            const byte = (v >>> (8 * j)) & 0xff;
            out += HEX[(byte >> 4) & 15] + HEX[byte & 15];
        }
    }
    return out.toUpperCase();
}


function clampInt(v, min, max, def) {
    const n = Number(v);
    if (!Number.isFinite(n)) return def;
    return Math.min(max, Math.max(min, Math.floor(n)));
}

function deviceLabel(dev, i) {
    return (dev && dev.label) ? String(dev.label) : ('device-' + (i + 1));
}

function mask(v, head, tail) {
    const s = String(v === undefined || v === null ? '' : v);
    if (s.length <= head + tail) return s.slice(0, 2) + '***';
    return s.slice(0, head) + '***' + s.slice(-tail);
}

function parseJsonSafe(text) {
    try {
        return JSON.parse(text);
    } catch (e) {
        return null;
    }
}

function apiCode(data) {
    if (!data || data.code === undefined || data.code === null) return '';
    return String(data.code);
}

function apiInfo(data) {
    if (!data) return '';
    const v = data.info !== undefined ? data.info
        : (data.message !== undefined ? data.message : data.msg);
    return v === undefined || v === null ? '' : String(v);
}

function uuidV4() {
    let s = '';
    for (let i = 0; i < 36; i += 1) {
        if (i === 8 || i === 13 || i === 18 || i === 23) {
            s += '-';
        } else if (i === 14) {
            s += '4';
        } else if (i === 19) {
            s += HEX[(Math.random() * 4 | 0) + 8];
        } else {
            s += HEX[Math.random() * 16 | 0];
        }
    }
    return s;
}



const lastLoginSendAt = {};
let pendingLogin = null;

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function base64Bytes(bytes) {
    let out = '';
    for (let i = 0; i < bytes.length; i += 3) {
        const b0 = bytes[i];
        const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
        const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
        out += B64.charAt(b0 >> 2);
        out += B64.charAt(((b0 & 3) << 4) | (b1 >> 4));
        out += i + 1 < bytes.length ? B64.charAt(((b1 & 15) << 2) | (b2 >> 6)) : '=';
        out += i + 2 < bytes.length ? B64.charAt(b2 & 63) : '=';
    }
    return out;
}

function base64ToBytes(s) {
    const clean = String(s || '').replace(/\s+/g, '');
    if (/[^A-Za-z0-9+/=]/.test(clean)) throw new Error('云盘 auth 不是合法 Base64');
    const out = [];
    for (let i = 0; i < clean.length; i += 4) {
        const c0 = B64.indexOf(clean.charAt(i));
        const c1 = B64.indexOf(clean.charAt(i + 1));
        const c2 = clean.charAt(i + 2) === '=' ? -1 : B64.indexOf(clean.charAt(i + 2));
        const c3 = clean.charAt(i + 3) === '=' ? -1 : B64.indexOf(clean.charAt(i + 3));
        if (c0 < 0 || c1 < 0) throw new Error('云盘 auth 不是合法 Base64');
        out.push((c0 << 2) | (c1 >> 4));
        if (c2 >= 0) out.push(((c1 & 15) << 4) | (c2 >> 2));
        if (c3 >= 0) out.push(((c2 & 3) << 6) | c3);
    }
    return new Uint8Array(out);
}

function base64Text(s) {
    const bytes = base64ToBytes(s);
    let out = '';
    for (let i = 0; i < bytes.length; i += 1) out += String.fromCharCode(bytes[i]);
    return out;
}

/** @param {bigint} base @param {bigint} exp @param {bigint} mod @returns {bigint} */
function modPow(base, exp, mod) {
    let r = 1n;
    let b = base % mod;
    let e = exp;
    while (e > 0n) {
        if ((e & 1n) === 1n) r = (r * b) % mod;
        b = (b * b) % mod;
        e >>= 1n;
    }
    return r;
}

// passport 使用 RSA PKCS#1 v1.5；RSAKey.encrypt 输出 hex，不是 Base64。
function rsaEncrypt(text, modulusHex, exponentHex) {
    let hex = String(modulusHex || '').replace(/^0x/i, '').replace(/\s+/g, '');
    if (hex.length % 2 === 1) hex = '0' + hex;
    // 1024 位模数的 JSON 表示可能带符号字节 00；实际 k=128。
    if (hex.length > 256 && hex.slice(0, 2) === '00') hex = hex.slice(2);
    const k = hex.length / 2;
    if (k < 64 || k > 512) throw new Error('passport 公钥长度异常: ' + hex.length);
    const n = BigInt('0x' + hex);
    const e = BigInt('0x' + String(exponentHex || '010001'));
    const msg = utf8(String(text));
    if (msg.length > k - 11) throw new Error('RSA 明文过长');
    const em = new Uint8Array(k);
    em[0] = 0;
    em[1] = 2;
    let pos = 2;
    while (pos < k - msg.length - 1) {
        let b = 0;
        while (b === 0) b = Math.floor(Math.random() * 256);
        em[pos] = b;
        pos += 1;
    }
    em[pos] = 0;
    pos += 1;
    for (let i = 0; i < msg.length; i += 1) em[pos + i] = msg[i];
    let m = 0n;
    for (let i = 0; i < em.length; i += 1) m = (m << 8n) + BigInt(em[i]);
    let c = modPow(m, e, n);
    const out = new Uint8Array(k);
    for (let i = k - 1; i >= 0; i -= 1) {
        out[i] = Number(c & 255n);
        c >>= 8n;
    }
    let hexOut = '';
    for (let i = 0; i < out.length; i += 1) {
        hexOut += HEX[(out[i] >> 4) & 15] + HEX[out[i] & 15];
    }
    return hexOut;
}

function loginHeaders(extra) {
    return Object.assign({
        'user-agent': LOGIN_UA,
        accept: 'application/json, text/javascript, */*; q=0.01',
        'accept-language': 'zh-CN,zh;q=0.9',
        'accept-encoding': 'identity',
        referer: LOGIN_PAGE,
        origin: 'https://passport.migu.cn',
        'x-requested-with': 'XMLHttpRequest',
    }, extra || {});
}

async function passportFetch(method, path, body, extra) {
    return await fetchRaw(method, PASSPORT + path, loginHeaders(extra), body,
        { timeout_ms: 15000, tls: '' });
}

function setCookieHeader(res) {
    const h = (res && res.headers) || {};
    let raw = h['set-cookie'] || h['Set-Cookie'] || '';
    if (Array.isArray(raw)) raw = raw.join('\n');
    if (typeof raw !== 'string' || !raw) return '';
    const out = [];
    const parts = raw.split(/\n|,(?=\s*[A-Za-z0-9_-]+=)/);
    for (let i = 0; i < parts.length; i += 1) {
        const m = parts[i].match(/^\s*([^=;,\s]+)=([^;\n,]*)/);
        if (m && !/^(path|expires|max-age|domain|secure|httponly|samesite)$/i.test(m[1])) {
            out.push(m[1] + '=' + m[2]);
        }
    }
    return out.join('; ');
}

function mergeCookies() {
    const map = {};
    for (let i = 0; i < arguments.length; i += 1) {
        const raw = String(arguments[i] || '');
        const parts = raw.split(';');
        for (let j = 0; j < parts.length; j += 1) {
            const m = parts[j].match(/^\s*([^=;\s]+)=([\s\S]*)$/);
            if (m && m[1] && !/^(path|expires|max-age|domain|secure|httponly|samesite)$/i.test(m[1])) {
                map[m[1]] = m[2];
            }
        }
    }
    return Object.keys(map).map(function (k) { return k + '=' + map[k]; }).join('; ');
}

function findUid(obj, depth) {
    if (obj === null || obj === undefined || depth > 6) return '';
    if (Array.isArray(obj)) {
        for (let i = 0; i < obj.length; i += 1) {
            const u = findUid(obj[i], depth + 1);
            if (u) return u;
        }
        return '';
    }
    if (typeof obj !== 'object') return '';
    const keys = Object.keys(obj);
    for (let i = 0; i < keys.length; i += 1) {
        const k = keys[i];
        if (/^(uid|userId|user_id|passportUid|accountId)$/i.test(k)) {
            const v = obj[k];
            if (typeof v === 'string' || typeof v === 'number') {
                const s = String(v).trim();
                if (s.length >= 6 && s.length <= 128) return s;
            }
        }
    }
    for (let i = 0; i < keys.length; i += 1) {
        const u = findUid(obj[keys[i]], depth + 1);
        if (u) return u;
    }
    return '';
}

function uidFromText(text) {
    const s = String(text || '');
    const pats = [
        /"uid"\s*:\s*"([^"]+)"/i,
        /"userId"\s*:\s*"([^"]+)"/i,
        /[?&]uid=([^&"'\s]+)/i,
        /\buid\s*[:=]\s*['"]([^'"]+)['"]/i,
    ];
    for (let i = 0; i < pats.length; i += 1) {
        const m = s.match(pats[i]);
        if (m && m[1]) {
            let v = m[1];
            try { v = decodeURIComponent(v); } catch (e) {  }
            if (v.length >= 6 && v.length <= 128) return v;
        }
    }
    return '';
}

function uidFromCookies(cookie) {
    const parts = String(cookie || '').split(';');
    for (let i = 0; i < parts.length; i += 1) {
        const m = parts[i].match(/^\s*(uid|userId|user_id)\s*=\s*([^;]+)$/i);
        if (m && m[2]) {
            let v = m[2].trim();
            try { v = decodeURIComponent(v); } catch (e) {  }
            if (v.length >= 6 && v.length <= 128) return v;
        }
    }
    return '';
}

async function loginPublicKey() {
    const r = await passportFetch('POST', '/password/publickey', '',
        { 'content-type': 'application/x-www-form-urlencoded; charset=UTF-8' });
    const d = parseJsonSafe(r.body) || {};
    if (Number(d.status) !== 2000 || !d.result || !d.result.modulus) {
        throw new Error('获取 passport 公钥失败: HTTP ' + r.status + ' status=' + d.status
            + ' ' + (d.message || ''));
    }
    return {
        modulus: String(d.result.modulus),
        exponent: String(d.result.publicExponent || '010001'),
        cookie: setCookieHeader(r),
    };
}

async function sendLoginCode(msisdn) {
    const phone = String(msisdn || '').trim();
    if (!/^1[3-9]\d{9}$/.test(phone)) throw new Error('手机号格式不对');
    const now = Date.now();
    // 短信发码限流按手机号隔离。
    if (lastLoginSendAt[phone] && now - lastLoginSendAt[phone] < 60000) {
        throw new Error('该手机号发码太频繁，请 60 秒后再试');
    }
    lastLoginSendAt[phone] = now;
    const key = await loginPublicKey();
    const enc = rsaEncrypt(phone, key.modulus, key.exponent);
    const qs = [
        'msisdn=' + encodeURIComponent(enc),
        'captcha=',
        'sourceID=100001',
        'imgcodeType=',
        'fingerPrint=',
        'fingerPrintDetail=',
        'isAsync=true',
        '_=' + now,
    ].join('&');
    const sendExtra = {};
    if (key.cookie) sendExtra.cookie = key.cookie;
    const r = await passportFetch('GET', '/login/dynamicpassword?' + qs, undefined, sendExtra);
    const d = parseJsonSafe(r.body) || {};
    if (Number(d.status) !== 2000) {
        throw new Error('发码失败: ' + (d.message || ('status=' + d.status)));
    }
    return {
        ok: true,
        message: d.message || '验证码已发送，请查收短信',
        cookie: mergeCookies(key.cookie, setCookieHeader(r)),
    };
}

function uidFromToken(token) {
    const parts = String(token || '').split('.');
    if (parts.length < 2) return '';
    try {
        let p = parts[1].replace(/-/g, '+').replace(/_/g, '/');
        while (p.length % 4) p += '=';
        const txt = atob(p);
        const d = parseJsonSafe(txt);
        return (d ? findUid(d, 0) : '') || uidFromText(txt);
    } catch (e) {
        return '';
    }
}

async function probeLoginUser(token, cookie) {
    const paths = [
        '/portal/userinfo',
        '/portal/user/info',
        '/portal/account/info',
        '/portal/user/getUserInfo',
        '/portal/user/current',
        '/user/nav?sourceid=100001',
    ];
    const cookies = [
        cookie,
        mergeCookies(cookie, 'mgpt_session_id=' + token),
        mergeCookies(cookie, 'mgnd_session_id=' + token),
        mergeCookies(cookie, 'token=' + token),
    ];
    for (let i = 0; i < paths.length; i += 1) {
        for (let j = 0; j < cookies.length; j += 1) {
            try {
                const sep = paths[i].indexOf('?') >= 0 ? '&' : '?';
                const url = paths[i] + sep + 'token=' + encodeURIComponent(token);
                const r = await passportFetch('GET', url, undefined, {
                    cookie: cookies[j] || '',
                    authorization: 'Bearer ' + token,
                    'x-token': token,
                    accept: 'application/json, text/html, */*; q=0.01',
                });
                const d = parseJsonSafe(r.body);
                let uid = d ? findUid(d, 0) : '';
                if (!uid) uid = uidFromText(r.body);
                if (uid) return { uid: uid, cookie: mergeCookies(cookies[j], setCookieHeader(r)) };
            } catch (e) {
                // 探测失败继续后续身份路径；日志不得输出 token。
            }
        }
    }
    return null;
}

async function fetchH5Cookies(cookie, token) {
    try {
        const url = REFERER + (token ? ('?token=' + encodeURIComponent(token)) : '');
        const r = await fetchRaw('GET', url, {
            'user-agent': UA,
            accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'accept-language': 'zh-CN,zh-Hans;q=0.9',
            'accept-encoding': 'identity',
            cookie: cookie || '',
        }, undefined, { timeout_ms: 15000, tls: '' });
        return {
            cookie: setCookieHeader(r),
            uid: uidFromText(r.body),
        };
    } catch (e) {
        return { cookie: '', uid: '' };
    }
}

function saveLoginDevice(msisdn, uid, deviceid, ce, cookie, label, source) {
    if (!uid || String(uid) === '0') {
        throw new Error('拒绝保存 uid=0：服务端会把它当游客/其他账号，不能用于领豆');
    }
    const cfg = loadConfig();
    let idx = -1;
    for (let i = 0; i < cfg.devices.length; i += 1) {
        if (String(cfg.devices[i].msisdn || '') === String(msisdn)) {
            idx = i;
            break;
        }
    }
    const fallbackLabel = 'migu-' + String(msisdn).slice(-4);
    const finalLabel = String(label || '').trim() || fallbackLabel;
    if (idx < 0) {
        cfg.devices.push({
            label: finalLabel,
            msisdn: String(msisdn),
            uid: String(uid),
            deviceid: String(deviceid),
            ce: String(ce),
            cookie: String(cookie || ''),
            source: String(source || ''),
            topup_min: cfg.topup_min,
        });
        idx = cfg.devices.length - 1;
    } else {
        cfg.devices[idx].label = cfg.devices[idx].label || finalLabel;
        cfg.devices[idx].msisdn = String(msisdn);
        cfg.devices[idx].uid = String(uid);
        cfg.devices[idx].deviceid = String(deviceid);
        cfg.devices[idx].ce = String(ce);
        cfg.devices[idx].cookie = String(cookie || '');
        if (source) cfg.devices[idx].source = String(source);
    }
    return saveConfig(cfg);
}

function parseMcloudAuth(raw) {
    let value = String(raw || '').trim();
    if (!value) throw new Error('请粘贴移动云盘 Authorization');
    let decoded;
    if (/^basic\s+/i.test(value)) {
        decoded = base64Text(value.replace(/^basic\s+/i, ''));
    } else if (/^(pc|mobile):/i.test(value)) {
        decoded = value;
    } else if (/^[A-Za-z0-9+/=]{20,}$/.test(value)) {
        decoded = base64Text(value);
    } else {
        throw new Error('云盘 Authorization 格式不对：需要 Basic ... 或 pc:手机号:token');
    }
    const first = decoded.indexOf(':');
    const second = decoded.indexOf(':', first + 1);
    if (first < 0 || second < 0) throw new Error('云盘 Authorization 解码后缺少手机号或 token');
    const platform = decoded.slice(0, first).trim();
    const phone = decoded.slice(first + 1, second).trim();
    const token = decoded.slice(second + 1).trim();
    if (platform !== 'pc' && platform !== 'mobile') {
        throw new Error('云盘 Authorization 的平台字段不是 pc/mobile');
    }
    if (!/^1\d{10}$/.test(phone)) throw new Error('云盘 Authorization 里的手机号不合法');
    if (token.length < 20) throw new Error('云盘 Authorization 里的 token 长度异常');
    return {
        header: 'Basic ' + base64Bytes(utf8(decoded)),
        platform: platform,
        phone: phone,
        token: token,
    };
}

/**
 * 云盘 auth 换票唯一入口，手贴、同步与重换票共用。
 * 先 querySpecTokenV2(toSourceId=012008)，再 token-validate(token=ANDT<票>, type=2, sourceId=220029)。
 * deviceid 为空时新建，非空时沿用；返回值不包含云盘 auth。
 */
async function mintAndValidate(rawAuth, cfg, deviceid) {
    const auth = parseMcloudAuth(rawAuth);
    const mintHeaders = {
        'content-type': 'application/json;charset=UTF-8',
        authorization: auth.header,
        accept: 'application/json',
        'user-agent': MCLOUD_UA,
        'accept-encoding': 'identity',
    };
    const mintRes = await fetchRaw(
        'POST',
        MCLOUD_SPEC_URL,
        mintHeaders,
        JSON.stringify({ toSourceId: MCLOUD_SPEC_SOURCE }),
        cfg
    );
    const mint = parseJsonSafe(mintRes.body);
    if (!mint || String(mint.code) !== '0000' || !mint.data || !mint.data.token) {
        const msg = mint && (mint.message || mint.msg) ? (mint.message || mint.msg) : '未知错误';
        throw new Error('云盘换票失败：' + msg);
    }
    const temp = String(mint.data.token);
    const did = String(deviceid || '').trim() || uuidV4().toUpperCase();
    const query = [
        'token=' + encodeURIComponent('ANDT' + temp),
        'type=2',
        'sourceId=' + encodeURIComponent(MIGU_TOKEN_SOURCE),
    ].join('&');
    const exchangeHeaders = {
        deviceId: did,
        origin: 'https://music.migu.cn',
        referer: 'https://music.migu.cn/',
        accept: 'application/json, text/plain, */*',
        'accept-encoding': 'identity',
        'user-agent': UA,
    };
    const exchangeRes = await fetchRaw('GET', MIGU_H5_TOKEN_URL + '?' + query, exchangeHeaders, undefined, cfg);
    const exchange = parseJsonSafe(exchangeRes.body);
    if (!exchange || String(exchange.code) !== '000000' || !exchange.data) {
        const msg = exchange && exchange.info ? exchange.info : '未知错误';
        throw new Error('咪咕登录换票失败：' + msg);
    }
    const uid = String(exchange.data.userId || '').trim();
    if (!uid || uid === '0') throw new Error('咪咕登录成功但没有返回 userId');
    return { phone: auth.phone, uid: uid, deviceid: did };
}

async function importMcloudAuth(rawAuth, label) {
    const cfg = loadConfig();
    const id = await mintAndValidate(rawAuth, cfg, '');
    const ce = makeCe(id.uid, id.phone, id.deviceid);
    const next = saveLoginDevice(
        id.phone,
        id.uid,
        id.deviceid,
        ce,
        '',
        String(label || '').trim() || '云盘授权',
        'mcloud-auth'
    );
    return {
        ok: true,
        lines: [
            '[mgmusic] 云盘授权登录成功',
            '  账号: ' + mask(id.phone, 3, 4),
            '  uid: ' + mask(id.uid, 6, 4),
            '  来源: 移动云盘 auth',
            '  已保存 ' + next.devices.length + ' 个账号，可先点「查询状态」确认。',
        ],
        account: {
            msisdn: mask(id.phone, 3, 4),
            uid: mask(id.uid, 6, 4),
            source: 'mcloud-auth',
        },
    };
}

// 云盘账号表只读；不缓存 auth，每次同步或重换票重新读取。
// link_disabled 跳过联动但保留已有账号；云盘不可读与账号已删除必须区分，不能据此删除本地账号。
// 跨插件账号表路径契约：join(dirname(自己的 data_dir), 'mcloud')。

const MCLOUD_ACCOUNTS_KEY = 'mcloud.accounts';
// MGMUSIC_MCLOUD_STORE 仅供自检或排查覆盖账号表路径；不存在时用于验证降级。
const MCLOUD_STORE_ENV = 'MGMUSIC_MCLOUD_STORE';

// 数据目录加载期缓存；空串表示配置读写与联动不可用。
let MY_DATA_DIR = null;
async function initDataDir() {
    if (MY_DATA_DIR) return MY_DATA_DIR;
    try {
        MY_DATA_DIR = String((await host.plugin_data_dir()) || '');
    } catch (e) {
        MY_DATA_DIR = '';
        warn('[' + PLUGIN + '] 拿不到 plugin_data_dir：配置读写与云盘联动都不可用（'
            + (e && e.message ? e.message : e) + '）');
    }
    return MY_DATA_DIR;
}
async function initMcloudStore() {
    await initDataDir();
}

function mcloudStoreFile() {
    let override = '';
    try {
        if (typeof process !== 'undefined' && process && process.env) {
            override = String(process.env[MCLOUD_STORE_ENV] || '').trim();
        }
    } catch (e) {
        override = '';
    }
    if (override) return override;
    if (!MY_DATA_DIR) return '';
    return join(dirname(MY_DATA_DIR), 'mcloud', 'shared.json');
}

// 读取失败抛出 MCLOUD_UNAVAILABLE，调用方降级；不能当作空账号表。
function mcloudUnavailable(reason) {
    const e = /** @type {Error & {code?: string}} */ (new Error('读不到云盘账号：' + reason));
    e.code = 'MCLOUD_UNAVAILABLE';
    return e;
}

// 解析 shared.json 并过滤停用、缺 id/auth 或形状错误的账号。
// auth 无法解析手机号时保留 broken 项，供界面显示和禁用。
function parseMcloudAccounts(text) {
    let doc;
    try {
        doc = JSON.parse(String(text));
    } catch (e) {
        throw mcloudUnavailable('shared.json 不是合法 JSON');
    }
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
        throw mcloudUnavailable('shared.json 形状不对');
    }
    const raw = doc[MCLOUD_ACCOUNTS_KEY];
    if (raw === undefined || raw === null || String(raw).trim() === '') return [];
    let list;
    try {
        list = JSON.parse(String(raw));
    } catch (e) {
        throw mcloudUnavailable('账号表不是合法 JSON');
    }
    if (!Array.isArray(list)) throw mcloudUnavailable('账号表不是数组');
    const out = [];
    for (let i = 0; i < list.length; i += 1) {
        const item = list[i];
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const id = String(item.id || '').trim();
        const auth = String(item.auth || '').trim();
        if (!id || !auth || item.disabled === true) continue;
        let phone = '';
        try {
            phone = parseMcloudAuth(auth).phone;
        } catch (e) {
            phone = '';
        }
        out.push({
            id: id,
            label: String(item.label || '').trim(),
            auth: auth,
            phone: phone,
            broken: phone === '',
        });
    }
    return out;
}

// 只读云盘账号表；读取失败抛 MCLOUD_UNAVAILABLE。
function readMcloudAccounts() {
    const file = mcloudStoreFile();
    if (!file) throw mcloudUnavailable('宿主没给数据目录');
    try {
        statSync(file);
    } catch (e) {
        throw mcloudUnavailable('云盘插件的账号表不在（' + file + '）');
    }
    let text;
    try {
        text = String(readFileSync(file, 'utf8'));
    } catch (e) {
        throw mcloudUnavailable('账号表读不出来（' + (e && e.message ? e.message : e) + '）');
    }
    return parseMcloudAccounts(text);
}

function linkDisabledList(cfg) {
    const raw = (cfg && cfg.link_disabled) || [];
    const out = [];
    if (Array.isArray(raw)) {
        for (let i = 0; i < raw.length; i += 1) {
            const s = String(raw[i] || '').trim();
            if (s && out.indexOf(s) < 0) out.push(s);
        }
    }
    return out;
}

// 禁用同时匹配云盘 id 与手机号；anon id 与手机号可能不同。
function isLinkDisabled(cfg, acc) {
    const list = linkDisabledList(cfg);
    for (let i = 0; i < list.length; i += 1) {
        if (list[i] === acc.id) return true;
        if (acc.phone && list[i] === acc.phone) return true;
    }
    return false;
}

// 联动禁用/启用必须成对处理云盘 id 与手机号，避免入口间键不一致。
function accountLinkKeys(acc) {
    const out = [];
    if (!acc) return out;
    const id = String(acc.id || '').trim();
    const phone = String(acc.phone || '').trim();
    if (id) out.push(id);
    if (phone && phone !== id) out.push(phone);
    return out;
}

function deviceLinkKeys(dev) {
    const out = [];
    if (!dev) return out;
    const id = String(dev.mcloudId || '').trim();
    const phone = String(dev.msisdn || '').trim();
    if (id) out.push(id);
    if (phone && phone !== id) out.push(phone);
    return out;
}

// 联动状态只读配置，不依赖云盘文件可读。
function isDeviceLinkDisabled(cfg, dev) {
    const list = linkDisabledList(cfg);
    const keys = deviceLinkKeys(dev);
    for (let i = 0; i < keys.length; i += 1) {
        if (list.indexOf(keys[i]) >= 0) return true;
    }
    return false;
}

function addLinkKeys(cfg, keys) {
    const list = linkDisabledList(cfg);
    const added = [];
    for (let i = 0; i < keys.length; i += 1) {
        const k = String(keys[i] || '').trim();
        if (!k || list.indexOf(k) >= 0) continue;
        list.push(k);
        added.push(k);
    }
    cfg.link_disabled = list;
    return added;
}

function dropLinkKeys(cfg, keys) {
    const list = linkDisabledList(cfg);
    const removed = [];
    const keep = [];
    for (let i = 0; i < list.length; i += 1) {
        if (keys.indexOf(list[i]) >= 0) removed.push(list[i]);
        else keep.push(list[i]);
    }
    cfg.link_disabled = keep;
    return removed;
}

// 查找设备先 mcloudId 后手机号；旧账号可能没有 mcloudId，仅按 id 会重复建号。
function findLinkIndex(cfg, acc) {
    for (let i = 0; i < cfg.devices.length; i += 1) {
        const d = cfg.devices[i];
        if (d && d.mcloudId && String(d.mcloudId) === acc.id) return i;
    }
    if (!acc.phone) return -1;
    for (let i = 0; i < cfg.devices.length; i += 1) {
        const d = cfg.devices[i];
        if (d && String(d.msisdn || '') === acc.phone) return i;
    }
    return -1;
}

// 同步为幂等操作：新建、认回或仅在缺身份时换票。
// 禁用账号跳过；云盘中消失的本地账号不删除，因为无法区分读取失败与真实删除。
async function syncFromMcloud() {
    let accounts;
    try {
        accounts = readMcloudAccounts();
    } catch (e) {
        if (e && e.code === 'MCLOUD_UNAVAILABLE') {
            const line = '[mgmusic] ' + (e.message || '读不到云盘账号');
            warn(line);
            return { ok: false, available: false, reason: e.message, lines: [line] };
        }
        throw e;
    }
    const cfg = loadConfig();
    const lines = [];
    let added = 0;
    let adopted = 0;
    let minted = 0;
    let skipped = 0;
    let failed = 0;
    let touched = false;
    for (let i = 0; i < accounts.length; i += 1) {
        const acc = accounts[i];
        const name = acc.label || (acc.phone ? mask(acc.phone, 3, 4) : acc.id);
        if (isLinkDisabled(cfg, acc)) {
            skipped += 1;
            continue;
        }
        if (acc.broken) {
            failed += 1;
            lines.push('  ' + name + '：云盘那条 auth 解析不出手机号，跳过（去云盘插件重新登录）');
            continue;
        }
        const idx = findLinkIndex(cfg, acc);
        if (idx >= 0) {
            const dev = cfg.devices[idx];
            const already = String(dev.mcloudId || '') === acc.id && dev.source === 'mcloud-auth';
            if (!already) {
                dev.mcloudId = acc.id;
                dev.source = 'mcloud-auth';
                touched = true;
                if (!dev.uid || !dev.ce) {
                    try {
                        const id = await mintAndValidate(acc.auth, cfg, String(dev.deviceid || ''));
                        dev.uid = id.uid;
                        dev.deviceid = id.deviceid;
                        dev.ce = makeCe(id.uid, acc.phone, id.deviceid);
                        if (!dev.msisdn) dev.msisdn = acc.phone;
                        minted += 1;
                        lines.push('  ' + name + '：认回并补齐身份（换票）');
                    } catch (e) {
                        failed += 1;
                        lines.push('  ' + name + '：换票失败 ' + (e && e.message ? e.message : e));
                    }
                    continue;
                }
                lines.push('  ' + name + '：认回已有账号 ' + deviceLabel(dev, idx));
            }
            adopted += 1;
            continue;
        }
        try {
            const id = await mintAndValidate(acc.auth, cfg, '');
            cfg.devices.push({
                label: acc.label || ('migu-' + String(acc.phone).slice(-4)),
                msisdn: acc.phone,
                uid: id.uid,
                deviceid: id.deviceid,
                ce: makeCe(id.uid, acc.phone, id.deviceid),
                cookie: '',
                source: 'mcloud-auth',
                mcloudId: acc.id,
                topup_min: cfg.topup_min,
            });
            added += 1;
            touched = true;
            lines.push('  ' + name + '：新建账号');
        } catch (e) {
            failed += 1;
            lines.push('  ' + name + '：换票失败 ' + (e && e.message ? e.message : e));
        }
    }
    if (touched) saveConfig(cfg);
    const head = '[mgmusic] 云盘同步：' + accounts.length + ' 个号（禁用 ' + skipped + '）'
        + ' ⇒ 新建 ' + added + ' / 认回 ' + adopted + ' / 换票 ' + minted
        + (failed ? (' / 失败 ' + failed) : '');
    return {
        ok: failed === 0,
        available: true,
        lines: [head].concat(lines),
        counts: {
            total: accounts.length,
            added: added,
            adopted: adopted,
            minted: minted,
            skipped: skipped,
            failed: failed,
        },
    };
}

// 联动账号失败时使用云盘当前凭据重换票；禁用账号不换票。
async function relinkDevice(cfg, dev) {
    const accounts = readMcloudAccounts();
    let acc = null;
    for (let i = 0; i < accounts.length; i += 1) {
        const one = accounts[i];
        if (dev.mcloudId && one.id === String(dev.mcloudId)) { acc = one; break; }
    }
    if (!acc) {
        const phone = String(dev.msisdn || '');
        for (let i = 0; i < accounts.length; i += 1) {
            if (phone && accounts[i].phone === phone) { acc = accounts[i]; break; }
        }
    }
    if (!acc) throw new Error('云盘账号表里没有这个号（可能被删了）');
    if (isLinkDisabled(cfg, acc)) throw new Error('这个号在云盘联动里被禁用了');
    const id = await mintAndValidate(acc.auth, cfg, String(dev.deviceid || ''));
    dev.uid = id.uid;
    dev.deviceid = id.deviceid;
    dev.ce = makeCe(id.uid, acc.phone, id.deviceid);
    if (!dev.msisdn) dev.msisdn = acc.phone;
    dev.source = 'mcloud-auth';
    dev.mcloudId = acc.id;
    return acc;
}

/**
 * 联动账号失败时最多重换票并重试一次；短信账号与禁用账号不处理。
 * TODO(待确认): 票据重放/会话叠加风险未验证，因此不做预防性换票。
 */
async function relinkIfLinked(cfg, dev, index, attempt, fn) {
    if (!dev || dev.source !== 'mcloud-auth' || attempt.relinked) return null;
    try {
        await relinkDevice(cfg, dev);
    } catch (e) {
        error('[' + deviceLabel(dev, index) + '] 重换票失败：' + (e && e.message ? e.message : e));
        return null;
    }
    attempt.relinked = true;
    saveConfig(cfg);
    debug('[' + deviceLabel(dev, index) + '] 用云盘最新凭据重换票成功（uid '
        + mask(String(dev.uid || ''), 6, 4) + '），重试一次');
    return await fn();
}

// 身份校验失败时，联动账号可用云盘最新凭据重换票再校验一次；短信账号不自动换票。
async function ensureIdentity(cfg, dev, index) {
    try {
        return await assertIdentity(dev, cfg);
    } catch (e) {
        // 只有明确的认证失败才重换票；网络/解析错误换票修不好。
        if (!dev || dev.source !== 'mcloud-auth' || !isAuthFailure(e)) throw e;
        try {
            await relinkDevice(cfg, dev);
        } catch (e2) {
            error('[' + deviceLabel(dev, index) + '] 重换票失败：' + (e2 && e2.message ? e2.message : e2));
            throw e;
        }
        saveConfig(cfg);
        debug('[' + deviceLabel(dev, index) + '] 身份校验失败，已用云盘最新凭据重换票，重试一次');
        return await assertIdentity(dev, cfg);
    }
}

// 上游明确表示「这张票不认了」的判据。只有命中才换票：超时、非 JSON、403 风控
// 换票修不好，换一次就白耗云盘额度。
function isAuthFailure(e) {
    const m = e && e.message ? String(e.message) : String(e);
    return /未登录|登录已失效|登录状态已过期|token.{0,6}(失效|过期|无效)|请重新登录|05050009|90001/.test(m);
}

// 同步步骤机的自救包装：仅联动账号在**明确认证失败**时重换票并重试一次；其余异常原样抛。
async function withRelinkSync(cfg, dev, index, fn) {
    try {
        return await fn();
    } catch (e) {
        if (!isAuthFailure(e)) throw e;
        const again = await relinkIfLinked(cfg, dev, index, { relinked: false }, fn);
        if (again !== null && again !== undefined) return again;
        throw e;
    }
}

function linkReport() {
    const cfg = loadConfig();
    let accounts = null;
    let reason = '';
    try {
        accounts = readMcloudAccounts();
    } catch (e) {
        if (e && e.code === 'MCLOUD_UNAVAILABLE') {
            reason = e.message;
        } else {
            throw e;
        }
    }
    const out = {
        ok: true,
        available: accounts !== null,
        reason: reason,
        file: mcloudStoreFile(),
        disabled: linkDisabledList(cfg),
        accounts: [],
    };
    if (accounts === null) return out;
    for (let i = 0; i < accounts.length; i += 1) {
        const acc = accounts[i];
        const idx = findLinkIndex(cfg, acc);
        const dev = idx >= 0 ? cfg.devices[idx] : null;
        out.accounts.push({
            id: acc.id,
            label: acc.label,
            msisdn: acc.phone ? mask(acc.phone, 3, 4) : '',
            linked: !!(dev && dev.uid && dev.ce),
            deviceLabel: dev ? deviceLabel(dev, idx) : '',
            uid: dev && dev.uid ? mask(String(dev.uid), 6, 4) : '',
            disabled: isLinkDisabled(cfg, acc),
            broken: acc.broken,
        });
    }
    return out;
}

// 禁用/启用只修改 link_disabled，不修改 devices。
// 云盘可读时成对处理 id 与手机号；不可读时仍允许修改显式 key，避免临时故障阻断恢复。
function setLinkDisabled(id, disabled) {
    const key = String(id || '').trim();
    if (!key) throw new Error('要给云盘账号的 id');
    const cfg = loadConfig();
    let keys = [key];
    try {
        const accounts = readMcloudAccounts();
        for (let i = 0; i < accounts.length; i += 1) {
            const one = accounts[i];
            if (one.id !== key && !(one.phone && one.phone === key)) continue;
            const dev = cfg.devices[findLinkIndex(cfg, one)];
            keys = accountLinkKeys(one).concat(deviceLinkKeys(dev));
            break;
        }
    } catch (e) {
        // 云盘不可读时只改显式 key，恢复联动不依赖云盘可用。
    }
    if (disabled) addLinkKeys(cfg, keys);
    else dropLinkKeys(cfg, keys);
    saveConfig(cfg);
    return linkReport();
}

// 删除账号默认同时禁用联动，防止下次同步重建。
// index 用于定位，uid 用于校验；不一致时拒绝删除。只有显式 disable_link=false 才保留联动。
function removeDevice(opts) {
    const options = opts || {};
    const cfg = loadConfig();
    const wantUid = String(options.uid || '').trim();
    const wantIndex = Number(options.index);
    const hasIndex = Number.isInteger(wantIndex) && wantIndex >= 0 && wantIndex < cfg.devices.length;
    let at = -1;
    if (hasIndex) {
        at = wantIndex;
        if (wantUid && String(cfg.devices[at].uid || '') !== wantUid) {
            throw new Error('账号列表已经变了，刷新一下再删');
        }
    } else if (wantUid) {
        for (let i = 0; i < cfg.devices.length; i += 1) {
            if (String(cfg.devices[i].uid || '') === wantUid) { at = i; break; }
        }
        if (at < 0) throw new Error('找不到这个账号（可能已经删过了，刷新一下）');
    } else {
        throw new Error('要删哪个账号？给 uid 或 index');
    }
    const dev = cfg.devices[at];
    const linked = String(dev.source || '') === 'mcloud-auth' || !!dev.mcloudId;
    const disableLink = options.disable_link === undefined ? linked : !!options.disable_link;
    const keys = deviceLinkKeys(dev);
    const label = deviceLabel(dev, at);
    cfg.devices.splice(at, 1);
    // 账号与禁用名单在同一 cfg 中一次 saveConfig，避免删除成功但未禁用的中间态。
    const added = disableLink ? addLinkKeys(cfg, keys) : [];
    saveConfig(cfg);
    return {
        ok: true,
        label: label,
        linked: linked,
        disable_link: disableLink,
        link_keys: added,
        devices: cfg.devices.length,
        link_disabled: linkDisabledList(cfg),
    };
}
async function followLoginRedirect(redirectURL, token, cookie) {
    let raw = String(redirectURL || '').trim();
    if (!raw) return { cookie: cookie, uid: '', body: '' };
    if (raw.indexOf('//') === 0) raw = 'https:' + raw;
    else if (raw.charAt(0) === '/') raw = PASSPORT + raw;
    else if (!/^https?:\/\//i.test(raw)) raw = PASSPORT + '/' + raw;
    if (!/^https?:\/\//i.test(raw)) return { cookie: cookie, uid: '', body: '' };
    const sep = raw.indexOf('?') >= 0 ? '&' : '?';
    const url = raw + sep + 'callbackURL=&relayState=&token=' + encodeURIComponent(token || '')
        + '&logintype=SMS_CODE';
    try {
        const ck = mergeCookies(cookie, 'mgpt_session_id=' + token);
        const r = await fetchRaw('GET', url, loginHeaders({
            cookie: ck,
            accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        }), undefined, { timeout_ms: 15000, tls: '' });
        return {
            cookie: mergeCookies(ck, setCookieHeader(r)),
            uid: uidFromText(r.body) || uidFromText(url),
            body: r.body || '',
        };
    } catch (e) {
        return { cookie: cookie, uid: '', body: '' };
    }
}

async function loginWithCode(msisdn, code) {
    const phone = String(msisdn || '').trim();
    const sms = String(code || '').trim();
    if (!/^1[3-9]\d{9}$/.test(phone)) throw new Error('手机号格式不对');
    if (!/^\d{6}$/.test(sms)) throw new Error('验证码必须是 6 位数字');

    const key = await loginPublicKey();
    const encPhone = rsaEncrypt(phone, key.modulus, key.exponent);
    const encCode = rsaEncrypt(sms, key.modulus, key.exponent);
    const body = [
        'sourceID=100001',
        'appType=0',
        'relayState=',
        'msisdn=' + encodeURIComponent(encPhone),
        'dynamicPassword=' + encodeURIComponent(encCode),
        'captcha=',
        'fingerPrint=',
        'fingerPrintDetail=',
        'isAsync=true',
    ].join('&');
    const authExtra = { 'content-type': 'application/x-www-form-urlencoded; charset=UTF-8' };
    if (key.cookie) authExtra.cookie = key.cookie;
    const r = await passportFetch('POST', '/authn/dynamicpassword', body, authExtra);
    const d = parseJsonSafe(r.body) || {};
    if (Number(d.status) !== 2000) {
        throw new Error('登录失败: ' + (d.message || ('status=' + d.status)));
    }

// passport 不返回 uid 时按手机号解析真实身份；未取得真实 uid 不保存设备，防止写入错误账号。
    let uid = '';
    const cfgNow = loadConfig();
// 同一手机号沿用既有 deviceid；设备变化会被上游视为新登录。
    let deviceid = '';
    for (let i = 0; i < cfgNow.devices.length; i += 1) {
        const dv = cfgNow.devices[i];
        if (String(dv.msisdn || '') === phone && dv.deviceid) {
            deviceid = String(dv.deviceid);
            break;
        }
    }
    if (!deviceid) deviceid = uuidV4();
    if (!uid) uid = findUid(d);
    if (!uid || String(uid) === '0') {
        try {
            uid = await resolveUidByPhone(phone, deviceid, cfgNow);
        } catch (e) {
            throw new Error('登录成功，但按手机号解析真实 uid 失败：'
                + (e && e.message ? e.message : e));
        }
    }
    if (!uid || String(uid) === '0') {
        throw new Error('登录成功，但没解析到真实 uid；为避免写错账号，本次不保存设备。');
    }
    const ce = makeCe(uid, phone, deviceid);
    const cfg = saveLoginDevice(phone, uid, deviceid, ce, '');
    let dev = null;
    for (let i = 0; i < cfg.devices.length; i += 1) {
        if (String(cfg.devices[i].msisdn || '') === phone) {
            dev = cfg.devices[i];
            break;
        }
    }
    // 登录成功后删除 state 中的 pending 键；不存在时忽略，保持幂等。
    try { await stateDel(ST_LOGIN_PENDING); } catch (e) {  }
    const lines = ['[migu-' + phone.slice(-4) + '] 短信登录成功，H5 凭证已生成'
        + '（uid=' + mask(String(uid), 6, 4) + ', deviceid=' + mask(deviceid, 8, 4) + '）'];
    try {
        const st = await queryState(dev, cfg);
        lines.push('[migu-' + phone.slice(-4) + '] H5 凭证测试：音符=' + st.bean
            + ' 任务=' + Object.keys(st.tasks).length + ' 个');
    } catch (e) {
        lines.push('[migu-' + phone.slice(-4) + '] H5 凭证测试失败：'
            + (e && e.message ? e.message : e));
    }
    return { ok: true, lines: lines, config: cfg };
}

function inWindow(win) {
    if (!win) return true;
    const h = new Date().getHours();
    return h >= win[0] && h < win[1];
}

// 随机间隔累计超过 45 秒后停止等待，避免超过面板 60 秒预算。
function sleepMs(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

async function taskPause(cfg, started) {
    const t = (cfg && cfg.task_interval) || {};
    const min = Number(t.min_ms || 0);
    const max = Number(t.max_ms || 0);
    if (max <= 0) return;
    if (started && Date.now() - started > 45000) return;
    let ms = min + Math.floor(Math.random() * (Math.max(min, max) - min + 1));
// LLRT setTimeout 上限 5000ms；配置间隔收敛到 5 秒，更长等待使用 host.sleep。
    if (ms > 5000) ms = 5000;
    if (ms > 0) await sleepMs(ms);
}

function progress(label, text) {
    info('[' + label + '] ' + text);
}

function overBudget(started) {
    return started && Date.now() - started > RUN_BUDGET_MS;
}

// config.json 是唯一用户配置，UTF-8、0600；面板表单、WebUI、短信登录与联动均写该文件。
// loadConfig() 每次重读，写入无需重载即可生效。
const SCHEMA_VERSION = 1;

// 无数据目录时返回空路径；配置读写报错，不回退到 state。
function configFilePath() {
    return MY_DATA_DIR ? join(MY_DATA_DIR, 'config.json') : '';
}

// LLRT existsSync 不可靠，文件存在性统一用 statSync + try/catch。
function fileExists(path) {
    if (!path) return false;
    try {
        statSync(path);
        return true;
    } catch (e) {
        return false;
    }
}

// missing 表示文件从未写入；损坏 JSON 必须报错且不覆盖。
function readConfigFile() {
    const path = configFilePath();
    if (!path) {
        return { ok: false, missing: true, path: '', text: '', error: '拿不到 plugin_data_dir' };
    }
    if (!fileExists(path)) {
        return { ok: false, missing: true, path: path, text: '', error: '' };
    }
    try {
        return { ok: true, missing: false, path: path, text: readFileSync(path, 'utf8'), error: '' };
    } catch (e) {
        return {
            ok: false, missing: false, path: path, text: '',
            error: (e && e.message) ? e.message : String(e),
        };
    }
}

// 备份当前配置为 0600；LLRT 无 copyFileSync，使用读后写。备份失败仅告警。
function backupConfigFile(tag) {
    const cur = readConfigFile();
    if (!cur.ok || !cur.text) return '';
    const to = cur.path + '.bak-' + String(tag || 'save') + '-' + Date.now();
    try {
        writeFileSync(to, cur.text, { mode: 0o600 });
        try { chmodSync(to, 0o600); } catch (e2) {  }
        return to;
    } catch (e) {
        warn('[' + PLUGIN + '] 配置备份失败（继续写）：' + (e && e.message ? e.message : e));
        return '';
    }
}

// 同目录 0600 临时文件原子 rename，避免中断留下半截 JSON；rename 失败时保留临时文件。
function writeConfigFile(cfg, opts) {
    const path = configFilePath();
    if (!path) throw new Error('拿不到 plugin_data_dir，没法写配置');
    mkdirSync(MY_DATA_DIR, { recursive: true });
    if (opts && opts.backup) backupConfigFile(opts.backup);
    const body = JSON.stringify(cfg, null, 2) + '\n';
    const tmp = path + '.tmp';
    writeFileSync(tmp, body, { mode: 0o600 });
    try { chmodSync(tmp, 0o600); } catch (e) {  }
    renameSync(tmp, path);
    return { path: path, bytes: body.length };
}

// 归一化配置：补默认值、限制范围并丢弃废弃字段；纯函数。
function normalizeConfig(raw) {
    const src = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
    const cfg = Object.assign({}, DEFAULTS, src);
    cfg.schema_version = SCHEMA_VERSION;
    if (!Array.isArray(cfg.devices)) cfg.devices = [];
    delete cfg.app_import; // app_import 已废弃；旧字段忽略，不恢复到运行配置。
    cfg.comment = Object.assign({}, DEFAULTS.comment,
        (typeof src.comment === 'object' && !Array.isArray(src.comment)) ? src.comment : {});
    cfg.topup_min = clampInt(cfg.topup_min, 0, 1440, DEFAULTS.topup_min);
    delete cfg.readonly; // readonly 已废弃；旧字段忽略。
    cfg.report_ms = clampInt(cfg.report_ms, 1000, 6 * 3600 * 1000, DEFAULTS.report_ms);
    cfg.timeout_ms = clampInt(cfg.timeout_ms, 1000, 60000, DEFAULTS.timeout_ms);
    cfg.task_interval = Object.assign({}, DEFAULTS.task_interval,
        (typeof src.task_interval === 'object' && !Array.isArray(src.task_interval)) ? src.task_interval : {});
    cfg.task_interval.min_ms = clampInt(cfg.task_interval.min_ms, 0, 15000, DEFAULTS.task_interval.min_ms);
    cfg.task_interval.max_ms = clampInt(cfg.task_interval.max_ms, 0, 15000, DEFAULTS.task_interval.max_ms);
    if (cfg.task_interval.max_ms < cfg.task_interval.min_ms) cfg.task_interval.max_ms = cfg.task_interval.min_ms;
    cfg.cert = typeof cfg.cert === 'string' ? cfg.cert.trim() : '';
    cfg.tls = cfg.tls === 'native' ? 'native' : '';
    cfg.link_disabled = linkDisabledList({ link_disabled: cfg.link_disabled });
    return cfg;
}

// 每次读取磁盘配置：缺失时用默认值；坏 JSON 抛错且不覆盖；正常时归一化返回。
function loadConfig() {
    const path = configFilePath();
    if (!path) throw new Error('拿不到 plugin_data_dir，配置不可用');
    if (!fileExists(path)) return normalizeConfig({});
    let text;
    try {
        text = readFileSync(path, 'utf8');
    } catch (e) {
        throw new Error('读取配置失败（' + path + '）：' + (e && e.message ? e.message : e));
    }
    let raw;
    try {
        raw = JSON.parse(text);
    } catch (e) {
        throw new Error('配置文件不是合法 JSON（' + path + '）：'
            + (e && e.message ? e.message : e)
            + '。改好它、或删掉它再重载插件 —— 插件不会覆盖坏文件。');
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new Error('配置文件顶层必须是 JSON 对象（' + path + '）');
    }
    return normalizeConfig(raw);
}

// 插件侧配置写入口；面板表单直接写同一文件。
function saveConfig(input) {
    const cfg = validateConfig(Object.assign({}, input, { schema_version: SCHEMA_VERSION }));
    cfg.schema_version = SCHEMA_VERSION;
    writeConfigFile(cfg, { backup: 'save' });
    return cfg;
}

// 设备身份键优先级：ce、uid+msisdn、deviceid。
function deviceKeyOf(d) {
    if (!d || typeof d !== 'object') return '';
    if (d.ce) return 'ce:' + String(d.ce);
    if (d.uid && d.msisdn) return 'uid:' + String(d.uid) + '|' + String(d.msisdn);
    if (d.deviceid) return 'dev:' + String(d.deviceid);
    return '';
}

// 迁移合并：标量 state 优先；comment/task_interval 逐键合并；devices 按身份键并集去重，state 顺序优先；link_disabled 取并集。
function mergeConfigs(fileRaw, legacyRaw) {
    const file = (fileRaw && typeof fileRaw === 'object' && !Array.isArray(fileRaw)) ? fileRaw : {};
    const legacy = (legacyRaw && typeof legacyRaw === 'object' && !Array.isArray(legacyRaw)) ? legacyRaw : {};
    const out = Object.assign({}, file);
    const nested = { devices: 1, comment: 1, task_interval: 1, link_disabled: 1, schema_version: 1 };
    const keys = Object.keys(legacy);
    for (let i = 0; i < keys.length; i += 1) {
        const k = keys[i];
        if (nested[k]) continue;
        out[k] = legacy[k];
    }
    out.comment = Object.assign({},
        (file.comment && typeof file.comment === 'object') ? file.comment : {},
        (legacy.comment && typeof legacy.comment === 'object') ? legacy.comment : {});
    out.task_interval = Object.assign({},
        (file.task_interval && typeof file.task_interval === 'object') ? file.task_interval : {},
        (legacy.task_interval && typeof legacy.task_interval === 'object') ? legacy.task_interval : {});
    const seen = {};
    const devices = [];
    const push = function (d) {
        const key = deviceKeyOf(d);
        if (key && seen[key]) return;
        if (key) seen[key] = true;
        devices.push(d);
    };
    const legacyDevs = Array.isArray(legacy.devices) ? legacy.devices : [];
    const fileDevs = Array.isArray(file.devices) ? file.devices : [];
    for (let i = 0; i < legacyDevs.length; i += 1) push(legacyDevs[i]);
    for (let i = 0; i < fileDevs.length; i += 1) push(fileDevs[i]);
    out.devices = devices;
    out.link_disabled = linkDisabledList({
        link_disabled: (Array.isArray(legacy.link_disabled) ? legacy.link_disabled : [])
            .concat(Array.isArray(file.link_disabled) ? file.link_disabled : []),
    });
    out.schema_version = SCHEMA_VERSION;
    return out;
}

/**
 * 一次性迁移旧 state 配置与磁盘文件到唯一 config.json。
 * migration_v1 存在时跳过。坏 JSON 留档；校验失败则备份后写默认配置。
 * 文件先备份再原子写；旧 state 原文存入 config.legacy，随后删除旧键与 seed_marker。
 */
async function migrateConfigOnce() {
    if (await stateGet(ST_MIGRATION) !== null) return { migrated: false, reason: '已迁移过' };
    const path = configFilePath();
    if (!path) {
        warn('[' + PLUGIN + '] 拿不到 plugin_data_dir，跳过配置迁移（配置文件不可用）');
        return { migrated: false, reason: '没有数据目录' };
    }

    let fileRaw = null;
    let fileText = '';
    let badMoved = '';
    const cur = readConfigFile();
    if (cur.ok && cur.text) {
        fileText = cur.text;
        try {
            const v = JSON.parse(cur.text);
            if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('顶层不是 JSON 对象');
            fileRaw = v;
        } catch (e) {
            badMoved = path + '.bad-' + Date.now();
            try {
                renameSync(path, badMoved); // 坏文件原样改名留档，不覆盖或删除。
            } catch (e2) {
                badMoved = '';
            }
            warn('[' + PLUGIN + '] plugin-data/' + PLUGIN + '/config.json 不是合法 JSON（'
                + (e && e.message ? e.message : e) + '）'
                + (badMoved ? '，已原样移到 ' + badMoved : '') + '；按「没有文件」继续迁移');
            fileText = '';
        }
    } else if (!cur.missing && cur.error) {
        warn('[' + PLUGIN + '] 读 config.json 失败（按没有文件处理）：' + cur.error);
    }

// 文件 schema 比插件新时只读使用，不改文件或旧 state，防止旧版本覆盖新格式。
    const fileSchema = (fileRaw && typeof fileRaw.schema_version === 'number') ? fileRaw.schema_version : null;
    if (fileSchema !== null && fileSchema > SCHEMA_VERSION) {
        warn('[' + PLUGIN + '] config.json 的 schema_version=' + fileSchema
            + ' 比本插件新（本插件 ' + SCHEMA_VERSION + '）：按只读使用，不改写它、也不迁移旧 state。'
            + '请升级插件，或从 config.json.bak-* 回滚。');
        return { migrated: false, reason: '文件是更新版本写的' };
    }

    const legacyText = await stateGet(ST_LEGACY_STATE_CONFIG);
    let legacyRaw = null;
    if (legacyText) {
        try {
            const v = JSON.parse(legacyText);
            if (v && typeof v === 'object' && !Array.isArray(v)) legacyRaw = v;
        } catch (e) {
            warn('[' + PLUGIN + '] state 里的旧配置不是合法 JSON，迁移时忽略它');
        }
    }

    let source = 'defaults';
    if (fileRaw && legacyRaw) source = 'merge';
    else if (legacyRaw) source = 'state';
    else if (fileRaw) source = 'file';
    let merged;
    try {
        merged = (source === 'defaults')
            ? normalizeConfig(DEFAULTS)
            : validateConfig(mergeConfigs(fileRaw, legacyRaw));
    } catch (e) {
        warn('[' + PLUGIN + '] 迁移合并出来的配置不合法（回落到默认值，原文件已备份）：'
            + (e && e.message ? e.message : e));
        if (fileText) backupConfigFile('migrate-bad');
        merged = normalizeConfig(DEFAULTS);
        source = 'defaults';
    }
    merged.schema_version = SCHEMA_VERSION;

    try {
        writeConfigFile(merged, { backup: fileRaw ? 'migrate' : '' });
    } catch (e) {
        warn('[' + PLUGIN + '] 写 config.json 失败（迁移没完成，下次加载重试）：'
            + (e && e.message ? e.message : e));
        return { migrated: false, reason: '写文件失败' };
    }

    if (legacyText) await stateSet(ST_LEGACY_CONFIG, legacyText);
    if (legacyText !== null) await stateDel(ST_LEGACY_STATE_CONFIG);
    await stateDel(ST_SEED_MARK_OLD);
    await stateSet(ST_MIGRATION, JSON.stringify({
        at: Date.now(),
        from: source,
        schema: SCHEMA_VERSION,
        devices: merged.devices.length,
        bad_file: badMoved || null,
    }));

    info('[' + PLUGIN + '] 配置已统一到 plugin-data/' + PLUGIN + '/config.json：'
        + merged.devices.length + ' 个设备（来源 ' + source
        + (badMoved ? '，坏文件已留档 ' + badMoved : '') + '）');
    return { migrated: true, from: source, devices: merged.devices.length, path: path, bad: badMoved };
}
function devCe(dev) {
    if (dev && dev.ce) return String(dev.ce);
    if (!dev || !dev.uid || !dev.msisdn) {
        throw new Error('缺 ce 且缺 uid/msisdn，无法自铸 ce');
    }
    return makeCe(String(dev.uid), String(dev.msisdn), String(dev.deviceid || ''));
}

function certOf(cfg) {
    return cfg.cert && cfg.cert.length >= 32 ? cfg.cert : DEFAULT_CERT_PREFIX;
}


async function fetchRaw(method, url, headers, body, cfg) {
    // 0.10 起网络不在 host API 里：直接用 node 的原生 fetch。
    // 以前传给面板的 tls:'native' 不再存在 —— node 自带 OpenSSL，能谈 rustls 谈不了的 CBC。
    const init = { method: method, headers: headers };
    if (body !== undefined) init.body = body;
    const tmo = Number(cfg && cfg.timeout_ms) || 15000;
    init.signal = AbortSignal.timeout(tmo);
    let res;
    try {
        res = await fetch(url, init);
    } catch (e) {
        throw new Error('请求失败: ' + (e && e.message ? e.message : e));
    }
    const out = { status: res.status, body: await res.text(), headers: {} };
    res.headers.forEach((v, k) => { out.headers[k] = v; });
    const enc = out.headers['content-encoding'] || out.headers['Content-Encoding'];
    if (enc && String(enc).toLowerCase().indexOf('gzip') >= 0) {
        throw new Error('响应是 gzip（插件未内置解压）；请把 accept-encoding 设为 identity');
    }
    return out;
}

function h5Headers(dev, ce) {
    const h = {
        appid: 'music',
        test: '00',
        ce: ce,
        deviceid: dev.deviceid ? String(dev.deviceid) : '',
        imei: 'h5page',
        imsi: 'h5page',
        channel: '0140070',
        subchannel: '0140070',
        activityid: ACTIVITY,
        platform: 'iOS',
        uid: dev.uid ? String(dev.uid) : '',
        logid: 'cfrom=&appId=music',
        'user-agent': UA,
        version: '8.9.4',
        ua: 'Ios_migu',
        origin: 'https://h5.nf.migu.cn',
        referer: REFERER,
        accept: 'application/json, text/plain, */*',
        'accept-language': 'zh-CN,zh-Hans;q=0.9',
        'accept-encoding': 'identity',
    };
    if (dev.cookie) h.cookie = String(dev.cookie);
    return h;
}

function reportHeaders(dev, ce, ts, sign, bodyHex) {
    return {
        randomsessionkey: '000000',
        'mgm-user-agent': 'M2102K1C',
        'user-agent': SD_UA,
        channel: '0147151',
        language: 'Chinese',
        ua: 'Android_migu',
        mode: 'android',
        appid: 'music',
        brand: 'OnePlus',
        recommendstatus: '1',
        version: '8.9.3',
        'mgm-network-type': '03',
        'mgm-network-operators': '03',
        'mgm-network-standard': '05',
        'accept-language': 'zh-CN,zh;q=0.8',
        subchannel: '',
        hwid: '',
        oaid: '',
        platform: 'M2102K1C',
        userlevel: '0',
        osversion: 'Android 16',
        pkgname: 'cmccwm.mobilemusic',
        verify: 'verify',
        logid: ts,
        ce: ce,
        os: 'Android',
        buildid: '20260929205658',
        token: '',
        'content-type': 'application/json;charset=utf-8',
        'content-length': String(bodyHex.length),
        signversion: 'V005',
        sign: sign,
        timestamp: ts,
        'accept-encoding': 'identity',
    };
}

function nativeHeaders(dev, ce, ts, sign, body) {
    const h = {
        appid: 'music',
        channel: '0140070',
        subchannel: '0140070',
        ce: ce,
        deviceid: dev.deviceid ? String(dev.deviceid) : '',
        uid: dev.uid ? String(dev.uid) : '',
        imei: 'h5page',
        imsi: 'h5page',
        'user-agent': 'MGMobileMusic/8.9.4 (iPad; iOS 26.6; Scale/2.00)',
        ua: 'Ios_migu',
        version: '8.9.4',
        platform: 'iOS',
        os: 'iOS',
        osversion: 'iOS 26.6',
        brand: 'Apple',
        pkgname: 'com.migu.migumobilemusic',
        language: 'Chinese',
        'accept-language': 'zh-CN,zh;q=0.9',
        'accept-encoding': 'identity',
        'content-type': 'application/json;charset=utf-8',
        'content-length': String(utf8(body).length),
        signversion: 'V005',
        sign: sign,
        timestamp: ts,
    };
    if (dev.cookie) h.cookie = String(dev.cookie);
    return h;
}

// Android V005 评论头与内置 mgSign 配套使用。
function androidCommentHeaders(dev, ce, ts, sign, body, resourceId) {
    const h = {
        appid: 'music',
        language: 'zh-Hans-CN',
        'user-agent': 'MGMobileMusic/8.9.4 (Linux; Android 16)',
        signversion: 'V005',
        randomsessionkey: '1',
        brand: 'OnePlus',
        channel: '0147151',
        ua: 'Android_migu',
        version: '8.9.3',
        os: 'Android',
        platform: 'Android',
        subchannel: '0147151',
        pkgname: 'cmccwm.mobilemusic',
        'accept-language': 'zh-Hans-CN;q=1',
        timestamp: ts,
        sign: sign,
        accept: '*/*',
        'content-type': 'application/json',
        'accept-encoding': 'identity',
        recommendstatus: '1',
        mode: 'android',
        ce: ce,
        uid: dev.uid ? String(dev.uid) : '',
        logid: 'gd@' + String(resourceId || '') + '@90000002',
        'content-length': String(utf8(body).length),
    };
    if (dev.cookie) h.cookie = String(dev.cookie);
    return h;
}

function commentBody(dev, cfg) {
    const c = cfg.comment || {};
    if (c.body && typeof c.body === 'object') return JSON.stringify(c.body);
// 评论体使用 source='app'；Android fkToken 可空，iOS 需要 App 生成的 fkToken。
    const obj = {
        commentInfo: String(c.comment_info || c.content || '好听'),
        resourceType: String(c.resource_type || '2021'),
        resourceId: String(c.song_id || ''),
        userId: String(dev.uid || ''),
        fkToken: String(c.fk_token || ''),
        source: 'app',
    };
    if (c.extra && typeof c.extra === 'object') Object.assign(obj, c.extra);
    return JSON.stringify(obj);
}

// 评论任务由 comment.enabled 控制；默认开启，Android V005 路径可用。
async function commentTask(dev, cfg, label) {
    const c = cfg.comment || {};
    const st = await queryState(dev, cfg);
    const t = st.tasks[COMMENT_TASK_ID] || {};
    const done = Number(t.completeTime || 0) >= Number(t.needCompleteTime || 1);
    if (!c.enabled) {
        return ['[' + label + '] 评论: 未开启（任务 '
            + Number(t.completeTime || 0) + '/' + Number(t.needCompleteTime || 1) + '），跳过'];
    }
    if (!c.song_id && !(c.body && typeof c.body === 'object')) {
        return ['[' + label + '] 评论: 缺 comment.song_id，跳过'];
    }
    if (done) {
        return ['[' + label + '] 评论: 今日已完成,跳过'];
    }

    const ce = devCe(dev);
    const ts = String(Date.now());
    const body = commentBody(dev, cfg);
    const path = c.path || DEFAULTS.comment.path;
    let res;
    if (c.mode === 'h5') {
        const headers = h5Headers(dev, ce);
        headers['content-type'] = 'application/json';
        headers['content-length'] = String(utf8(body).length);
        res = await fetchRaw('POST', COMMENT_BASE + path, headers, body, cfg);
    } else if (c.mode === 'ios') {
        const sign = mgSign([utf8(path + ce + ts + body)], certOf(cfg));
        const headers = nativeHeaders(dev, ce, ts, sign, body);
        headers['content-type'] = 'application/json';
        headers.pkgname = 'iOSMigu';
        headers.logid = 'gd@' + String(c.song_id || '') + '@90000002';
        headers.accept = '*/*';
        res = await fetchRaw('POST', COMMENT_BASE + path, headers, body, cfg);
    } else {
// Android 评论签名输入为 path+ce+ts+body；fkToken 可空，成功以任务状态变为完成确认。
        const sign = mgSign([utf8(path + ce + ts + body)], certOf(cfg));
        const headers = androidCommentHeaders(dev, ce, ts, sign, body, c.song_id);
        res = await fetchRaw('POST', COMMENT_BASE + path, headers, body, cfg);
    }
    const data = parseJsonSafe(res.body) || {};
    const code = apiCode(data);
    const lines = ['[' + label + '] 评论: HTTP ' + res.status
        + ' code=' + code + ' ' + (apiInfo(data) || res.body.slice(0, 120))];
    if (code === '000000') {
        const st2 = await queryState(dev, cfg);
        const t2 = st2.tasks[COMMENT_TASK_ID] || {};
        if (Number(t2.completeTime || 0) >= Number(t2.needCompleteTime || 1)) {
            lines.push('[' + label + '] 评论: OK 任务已完成');
        } else {
            lines.push('[' + label + '] 评论: WARN 接口成功但任务未变 1/1（可能审核/延迟，勿重复）');
        }
    } else {
        lines.push('[' + label + '] 评论: FAIL ' + (apiInfo(data) || '接口未成功'));
    }
    return lines;
}

async function callApi(dev, cfg, method, path, bodyObj) {
    const ce = devCe(dev);
    const headers = h5Headers(dev, ce);
    let body;
    if (bodyObj !== undefined) {
        body = JSON.stringify(bodyObj);
        headers['content-type'] = 'application/json;charset=utf-8';
    }
    const res = await fetchRaw(method, BASE + path, headers, body, cfg);
    let data;
    try {
        data = JSON.parse(res.body);
    } catch (e) {
        throw new Error('接口返回非 JSON (HTTP ' + res.status + '): ' + res.body.slice(0, 120));
    }
    return { status: res.status, data: data, raw: res.body, headers: res.headers };
}

function ensureOk(res, what) {
    const code = apiCode(res.data);
    if (code !== '000000') {
        throw new Error(what + ': ' + (code || '?') + ' ' + apiInfo(res.data));
    }
    return res.data;
}


async function queryState(dev, cfg) {
    const qt = ensureOk(await callApi(dev, cfg, 'GET', '/act-task/query-tasks'), 'query-tasks');
    const tasks = {};
    const list = Array.isArray(qt.data) ? qt.data : [];
    for (let i = 0; i < list.length; i += 1) {
        const t = list[i];
        if (t && t.id !== undefined) tasks[t.id] = t;
    }
    const beanRes = await callApi(dev, cfg, 'GET', '/act-jbzx/ai-bean/query-available');
    const beanData = ensureOk(beanRes, 'ai-bean');
    const bean = (beanData.data && beanData.data.availableNum !== undefined)
        ? Number(beanData.data.availableNum) : -1;
    return { tasks: tasks, bean: bean };
}

// 签到独立于 task-report，使用 /act-jbzx/sign。
async function querySignState(dev, cfg) {
    const r = ensureOk(await callApi(dev, cfg, 'GET', '/act-jbzx/sign/status'), 'sign-status');
    return r.data || {};
}

// 新人签到状态以 days/isSign 为判据。
async function queryNewUserSignState(dev, cfg) {
    const r = ensureOk(await callApi(dev, cfg, 'GET', '/act-jbzx/new-user-receive/status'), 'new-user-sign-status');
    return r.data || {};
}

// 新人签到走 /act-jbzx/new-user-receive，body 为 {}；普通 /sign 对无资格账号返回 200013。
async function newUserSignTask(dev, cfg, label) {
    let st;
    try {
        st = await queryNewUserSignState(dev, cfg);
    } catch (e) {
        return null;
    }
    if (!Array.isArray(st.days) || st.isSign === undefined) return null;
    const num = Number(st.currentDay || 0);
    if (st.isSign) {
        return {
            ok: true,
            skipped: true,
            lines: ['[' + label + '] 签到: 新人签到 今日已领（第' + (num || 1) + '天），跳过'],
        };
    }
    const r = await callApi(dev, cfg, 'POST', '/act-jbzx/new-user-receive', {});
    const code = apiCode(r.data);
    if (code === '000000') {
        const score = (r.data && r.data.data && r.data.data.scoreNum !== undefined)
            ? ' +' + r.data.data.scoreNum : '';
        const lines = ['[' + label + '] 签到: 新人签到 OK' + score];
        try {
            const after = await queryNewUserSignState(dev, cfg);
            if (after.isSign) {
                lines.push('[' + label + '] 签到: 已确认（新人第' + Number(after.currentDay || num + 1) + '天）');
            }
        } catch (e) {
            lines.push('[' + label + '] 签到: 回读失败 ' + (e && e.message ? e.message : e));
        }
        return { ok: true, action: true, lines: lines };
    }
    if (code === '200001') {
        return { ok: true, skipped: true, lines: ['[' + label + '] 签到: 新人签到 今日已领，跳过'] };
    }
    return null;
}

// 每日签到已签时跳过；新人账号走 new-user-receive，普通 sign 返回 200013。
async function signTask(dev, cfg, label) {
    const lines = [];
    const nu = await newUserSignTask(dev, cfg, label);
    if (nu) return nu;
    let before;
    try {
        before = await querySignState(dev, cfg);
    } catch (e) {
        return { ok: false, lines: ['[' + label + '] 签到: 查询失败 ' + (e && e.message ? e.message : e)] };
    }
    const num = Number(before.signNum || 0);
    if (before.isSign) {
        return {
            ok: true,
            skipped: true,
            lines: ['[' + label + '] 签到: 今日已签（第' + (num || 1) + '天），跳过'],
        };
    }
    const r = await callApi(dev, cfg, 'POST', '/act-jbzx/sign');
    const code = apiCode(r.data);
    if (code === '000000') {
        lines.push('[' + label + '] 签到: OK' + (r.data && r.data.data && r.data.data.scoreNum !== undefined
            ? ' +' + r.data.data.scoreNum : ''));
    } else if (code === '200001') {
        lines.push('[' + label + '] 签到: 今日已签，跳过');
    } else if (code === '200013') {
        // 普通签到无资格时尝试一次新人签到。
        const retry = await newUserSignTask(dev, cfg, label);
        if (retry) return retry;
        // 200013 且无新人资格时记跳过，不计为插件失败。
        lines.push('[' + label + '] 签到: SKIP 200013 暂无法参与（账号不符合活动资格）');
        return { ok: true, skipped: true, lines: lines };
    } else {
        return { ok: false, lines: ['[' + label + '] 签到: FAIL ' + code + ' ' + apiInfo(r.data)] };
    }
    try {
        const after = await querySignState(dev, cfg);
        if (after.isSign) {
            lines.push('[' + label + '] 签到: 已确认（第' + Number(after.signNum || num + 1) + '天）');
        }
    } catch (e) {
        // 写操作成功但回读失败不误报失败。
        lines.push('[' + label + '] 签到: 回读失败 ' + (e && e.message ? e.message : e));
    }
    return { ok: true, action: code === '000000', skipped: code === '200001', lines: lines };
}

// getMyPage 身份硬校验：userId 与配置不一致时禁止写操作。
async function queryIdentity(dev, cfg) {
    const r = ensureOk(await callApi(dev, cfg, 'GET', '/v2.0/user/getMyPage.do'), 'getMyPage');
    const u = (r.data && r.data.userInfo) || {};
    return {
        uid: String(u.userId || ''),
        nick: String(u.nickName || ''),
        msisdn: String(u.msisdn || ''),
    };
}

async function assertIdentity(dev, cfg) {
    const id = await queryIdentity(dev, cfg);
    if (!id.uid) throw new Error('身份校验失败：getMyPage 没返回 userId');
    if (dev.uid && String(dev.uid) !== id.uid) {
        throw new Error('身份校验失败：配置 uid=' + mask(String(dev.uid), 6, 4)
            + '，服务端返回 uid=' + mask(id.uid, 6, 4) + '（拒绝写错账号）');
    }
    return id;
}

// 按 ce 中的 msisdn 解析真实 uid；临时 uid 可用于探测，取得 userId 后再重建 ce。
async function resolveUidByPhone(phone, deviceid, cfg) {
    const probeUid = 'probe';
    const probe = {
        uid: probeUid,
        msisdn: String(phone),
        deviceid: String(deviceid),
        ce: makeCe(probeUid, String(phone), String(deviceid)),
    };
    const id = await queryIdentity(probe, cfg);
    if (!id.uid || id.uid === '0') {
        throw new Error('按手机号解析 uid 失败：getMyPage 没返回 userId');
    }
    return id.uid;
}

async function getSongTask(dev, cfg) {
    const r = ensureOk(await callApi(dev, cfg, 'GET', '/act-jbzx/song-task/v2.0'), 'song-task');
    return r.data || {};
}

/** 返回 { status, body, headers, ts }。 */
async function reportDuration(dev, durMs, cfg) {
    const ce = devCe(dev);
    const ts = String(Date.now());
    const pt = JSON.stringify({ duration: Math.floor(durMs), transactionId: uuidV4() });
    const bodyHex = mgEncode(pt);
    const sign = mgSign([utf8(SD_PATH + ce + ts + bodyHex)], certOf(cfg));
    const headers = reportHeaders(dev, ce, ts, sign, bodyHex);
    const res = await fetchRaw('POST', BASE + SD_PATH, headers, bodyHex, cfg);
    return { status: res.status, body: res.body, headers: res.headers, ts: ts };
}

function reportCode(body) {
    const data = parseJsonSafe(body);
    return data ? apiCode(data) : '';
}

async function receiveSongRewards(dev, cfg, label) {
    const lines = [];
    const st = await getSongTask(dev, cfg);
    const songTime = Number(st.songTime || 0);
    const tasks = Array.isArray(st.tasks) ? st.tasks : [];
    let gained = 0;
    let failed = 0;
    for (let i = 0; i < tasks.length; i += 1) {
        const t = tasks[i];
        if (!t || t.id === undefined) continue;
        if (Number(t.status) === 2) continue; // 状态值 2 表示已领取。
        const r = await callApi(dev, cfg, 'POST', '/act-jbzx/receive-task-rewards/v2.0', { taskId: t.id });
        const code = apiCode(r.data);
        if (code === '000000') {
            const n = Number((r.data.data || {}).aiBeanNum || 0);
            gained += n;
            lines.push('[' + label + '] ' + t.id + ': 领取 +' + n + ' 音符');
        } else if (code === '200002') {
        } else {
            failed += 1;
            lines.push('[' + label + '] ' + t.id + ': FAIL ' + code + ' ' + apiInfo(r.data));
        }
    }
    lines.push('[' + label + '] 听歌: songTime=' + (songTime / 60000).toFixed(1) + 'min 本轮领奖+' + gained);
    return { lines: lines, gained: gained, failed: failed, songTime: songTime };
}

async function topupSongtime(dev, cfg, label) {
    const targetMin = Number(dev.topup_min !== undefined ? dev.topup_min : cfg.topup_min);
    if (!(targetMin > 0)) {
        return { lines: ['[' + label + '] 听歌补报已关闭(topup_min=0)'], ok: true };
    }
    const st = await getSongTask(dev, cfg);
    const songTime = Number(st.songTime || 0);
    const targetMs = Math.floor(targetMin * 60000);
    const need = targetMs - songTime;
    if (need <= 0) {
        return {
            lines: ['[' + label + '] 听歌 ' + (songTime / 60000).toFixed(1) + 'min ≥ ' + targetMin + 'min, 无需补报'],
            ok: true,
        };
    }
    let r;
    try {
        r = await reportDuration(dev, need, cfg);
    } catch (e) {
        return {
            lines: ['[' + label + '] 补报 ' + (need / 60000).toFixed(1) + 'min 失败: '
                + (e && e.message ? e.message : e), '[' + label + '] 补报失败, 中止'],
            ok: false,
        };
    }
    const code = reportCode(r.body);
    const ok = code === '000000' || r.body.indexOf('000000') >= 0;
    const lines = ['[' + label + '] 补报 ' + (need / 60000).toFixed(1) + 'min: HTTP '
        + r.status + ' ' + r.body.slice(0, 120)];
    if (!ok) lines.push('[' + label + '] 补报失败, 中止');
    return { lines: lines, ok: ok };
}

async function runDevice(dev, cfg, label, started) {
    const lines = [];
    progress(label, '开始');
    const meta = {
        failed: false,
        errors: 0,
        before: -1,
        after: -1,
        done: 0,
        total: 0,
        claimed: 0,
        signed: 0,
        actions: 0,
        skips: 0,
    };
    async function markFail() {
        meta.failed = true;
        meta.errors += 1;
    }

    let id;
    try {
        id = await ensureIdentity(cfg, dev, 0);
        lines.push('[' + label + '] 身份: uid=' + mask(id.uid, 6, 4)
            + (id.nick ? (' nick=' + id.nick) : ''));
        progress(label, '身份校验通过');
    } catch (e) {
        await markFail();
        lines.push('[' + label + '] 身份校验失败: ' + (e && e.message ? e.message : e));
        lines.push('[' + label + '] 本轮不执行任何写操作');
        /** @type {any} */ (lines).meta = meta;
        return lines;
    }

    const st = await queryState(dev, cfg);
    meta.before = st.bean;
    meta.total = Object.keys(st.tasks).length;
    lines.push('[' + label + '] 期初: 音符=' + st.bean + ' 任务数=' + meta.total);
    progress(label, '期初 音符=' + st.bean + ' 任务数=' + meta.total);

    const login = await callApi(dev, cfg, 'GET', '/act-task/login-access');
    const loginCode = apiCode(login.data);
    if (loginCode !== '000000') {
        await markFail();
        lines.push('[' + label + '] login-access: FAIL ' + loginCode + ' ' + apiInfo(login.data));
    } else {
        lines.push('[' + label + '] login-access: OK');
        progress(label, 'login-access OK');
    }

// 需 mgSign 的写操作在首次 await 前完成，避免执行边界中断签名。
    progress(label, '听歌补报/领奖: 检查中');
    const top = await topupSongtime(dev, cfg, label);
    if (!top.ok) await markFail();
    for (let i = 0; i < top.lines.length; i += 1) lines.push(top.lines[i]);

    progress(label, '签到: 检查中');
    const sg = await signTask(dev, cfg, label);
    for (let j = 0; j < sg.lines.length; j += 1) { lines.push(sg.lines[j]); info(sg.lines[j]); }
    if (!sg.ok) await markFail();
    else if (sg.action) { meta.actions += 1; meta.signed += 1; }
    else if (sg.skipped) meta.skips += 1;

    progress(label, '评论: 检查任务');
    const cmt = await commentTask(dev, cfg, label);
    for (let i = 0; i < cmt.length; i += 1) {
        lines.push(cmt[i]);
        if (cmt[i].indexOf('FAIL') >= 0) await markFail();
    }

    await taskPause(cfg, started);
    for (let i = 0; i < REPORT_TASKS.length; i += 1) {
        const tid = REPORT_TASKS[i][0];
        const name = REPORT_TASKS[i][1];
        const win = REPORT_TASKS[i][3];
        const t = st.tasks[tid] || {};
        if (Number(t.completeTime || 0) >= Number(t.needCompleteTime || 1)) {
            meta.skips += 1;
            lines.push('[' + label + '] ' + name + ': 今日已完成,跳过');
            continue;
        }
        if (!inWindow(win)) {
            meta.skips += 1;
            lines.push('[' + label + '] ' + name + ': 非窗口时段(' + /** @type {any} */ (win).join('-') + '),跳过');
            continue;
        }
        if (overBudget(started)) {
            lines.push('[' + label + '] ' + name + ': 超出本轮预算,跳过');
            meta.skips += 1;
            break;
        }
        await taskPause(cfg, started);
        meta.actions += 1;
        progress(label, name + ': 上报中');
        const r = await callApi(dev, cfg, 'POST', '/act-task/task-report', { taskId: tid });
        const code = apiCode(r.data);
        const extra = (r.data.data && r.data.data.drawNum !== undefined)
            ? ' drawNum=' + r.data.data.drawNum : '';
        if (code === '000000') {
            lines.push('[' + label + '] ' + name + ': OK' + extra);
            progress(label, name + ': OK' + extra);
        } else {
            await markFail();
            lines.push('[' + label + '] ' + name + ': FAIL ' + code + ' ' + apiInfo(r.data) + extra);
            progress(label, name + ': FAIL ' + code);
        }
    }

    const rec = await receiveSongRewards(dev, cfg, label);
    meta.claimed += rec.gained;
    if (rec.failed > 0) {
        meta.failed = true;
        meta.errors += rec.failed;
    }
    for (let i = 0; i < rec.lines.length; i += 1) lines.push(rec.lines[i]);

    let st2;
    try {
        st2 = await queryState(dev, cfg);
    } catch (e) {
        await markFail();
        lines.push('[' + label + '] 期末查询失败: ' + (e && e.message ? e.message : e));
        /** @type {any} */ (lines).meta = meta;
        return lines;
    }
    meta.after = st2.bean;
    const ids = Object.keys(st2.tasks);
    meta.total = ids.length;
    for (let i = 0; i < ids.length; i += 1) {
        const t = st2.tasks[ids[i]];
        if (Number(t.completeTime || 0) >= Number(t.needCompleteTime || 1)) meta.done += 1;
    }
    const delta = (meta.before >= 0 && meta.after >= 0) ? (meta.after - meta.before) : 0;
    lines.push('[' + label + '] 结果: 音符=' + meta.before + '→' + meta.after
        + ' (' + (delta >= 0 ? '+' : '') + delta + ')'
        + ' 完成=' + meta.done + '/' + meta.total
        + ' 领取=+' + meta.claimed
        + ' 动作=' + meta.actions
        + ' 跳过=' + meta.skips
        + ' 失败=' + meta.errors);
    info(lines[lines.length - 1]);
    /** @type {any} */ (lines).meta = meta;
    return lines;
}

function logLines(lines) {
    for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
// 汇总文案中的“失败 0”不代表失败；仅异常、身份校验失败或非零失败计数使用 error 级别。
        const nonZeroFail = /失败\s*(?:账号|数)?\s*[=:：]?\s*[1-9]\d*/.test(line);
        if (/FAIL|异常|身份校验失败|补报失败/.test(line) || nonZeroFail) fail(line);
        else if (/OK|领取|无需补报|已完成/.test(line)) success(line);
        else info(line);
    }
}

async function runDaily() {
    const started = Date.now();
// daily 同步云盘新增账号；已有身份不发请求，云盘不可读仅告警，不使任务失败。
    let linkLines = [];
    try {
        const linked = await syncFromMcloud();
        linkLines = linked.lines || [];
        for (let i = 0; i < linkLines.length; i += 1) info(linkLines[i]);
    } catch (e) {
        warn('[mgmusic] 云盘同步异常（不影响本趟）：' + (e && e.message ? e.message : e));
    }
    const cfg = loadConfig(); // 同步可能改变 devices，随后重读配置。
    if (!cfg.devices.length) {
        const line = '[mgmusic] 未配置 devices，跳过';
        warn(line);
        return { ok: true, skipped: true, lines: [line] };
    }

    const lines = ['[mgmusic] daily 开始：' + cfg.devices.length + ' 个账号'];
    let failedDevices = 0;
    let claimed = 0;
    let signed = 0;
    let before = -1;
    let after = -1;
    let done = 0;
    let total = 0;
    for (let i = 0; i < cfg.devices.length; i += 1) {
        const dev = cfg.devices[i];
        const label = deviceLabel(dev, i);
        if (overBudget(started)) {
            lines.push('[mgmusic] 超出本轮预算，剩余账号跳过');
            break;
        }
        try {
            const part = await runDevice(dev, cfg, label, started);
            const meta = /** @type {any} */ (part).meta || {};
            for (let j = 0; j < part.length; j += 1) lines.push(part[j]);
            if (meta.failed) failedDevices += 1;
            claimed += Number(meta.claimed || 0);
            signed += Number(meta.signed || 0);
            if (meta.before >= 0) before = before < 0 ? meta.before : before + meta.before;
            if (meta.after >= 0) after = after < 0 ? meta.after : after + meta.after;
            done += Number(meta.done || 0);
            total += Number(meta.total || 0);
            await taskPause(cfg, started);
        } catch (e) {
            failedDevices += 1;
            lines.push('[' + label + '] FAIL ' + (e && e.message ? e.message : e));
        }
    }

    const duration = Date.now() - started;
    const summary = '[mgmusic] daily 完成：' + cfg.devices.length
        + ' 个账号，失败 ' + failedDevices
        + '，签到 +' + signed
        + '，领取 +' + claimed
        + '，耗时 ' + duration + 'ms';
    lines.push(summary);
    logLines([summary]);

    const beforeText = before < 0 ? '?' : String(before);
    const afterText = after < 0 ? '?' : String(after);
    const short = cfg.devices.length + ' 个账号 · 音符 ' + beforeText + '→' + afterText
        + ' · 完成 ' + done + '/' + total
        + ' · 领取 +' + claimed
        + (failedDevices > 0 ? (' · 失败 ' + failedDevices) : '');
// 不写任务摘要；运行数字属于日志与运行记录。

    if (failedDevices > 0) {
        const err = /** @type {Error & {lines?: string[]}} */ (new Error(failedDevices + '/' + cfg.devices.length + ' 个账号失败'));
        err.lines = lines;
        throw err;
    }
    return { ok: true, lines: lines, summary: short };
}

async function statusAll(uid) {
    const cfg = loadConfig();
    const targets = pickDevices(cfg, uid);
    if (uid && !targets.length) throw new Error('没有匹配 uid 的账号');
    const lines = [];
    let failCount = 0;
    for (let i = 0; i < targets.length; i += 1) {
        const dev = targets[i];
        const label = deviceLabel(dev, i);
        try {
            const id = await ensureIdentity(cfg, dev, i);
            lines.push('[' + label + '] 身份: uid=' + mask(id.uid, 6, 4)
                + (id.nick ? (' nick=' + id.nick) : ''));
            const st = await queryState(dev, cfg);
            lines.push('[' + label + '] 音符=' + st.bean + ' ce=' + mask(devCe(dev), 8, 4));
            try {
                let nu = null;
                try { nu = await queryNewUserSignState(dev, cfg); } catch (e) { nu = null; }
                if (nu && Array.isArray(nu.days) && nu.isSign !== undefined) {
                    lines.push('  签到: 新人签到' + (nu.isSign ? '今日已领' : '今日未领')
                        + '（第' + Number(nu.currentDay || 0) + '天）');
                } else {
                    const sg = await querySignState(dev, cfg);
                    lines.push('  签到: ' + (sg.isSign ? '今日已签' : '今日未签')
                        + '（第' + Number(sg.signNum || 0) + '天）');
                }
            } catch (e) {
                lines.push('  签到: 查询失败 ' + (e && e.message ? e.message : e));
            }
            const ids = Object.keys(st.tasks);
            for (let j = 0; j < ids.length; j += 1) {
                const t = st.tasks[ids[j]];
                lines.push('  ' + (t.taskName || ids[j]) + ': '
                    + Number(t.completeTime || 0) + '/' + Number(t.needCompleteTime || 1));
            }
        } catch (e) {
            failCount += 1;
            lines.push('[' + label + '] FAIL ' + (e && e.message ? e.message : e));
        }
    }
    if (!targets.length) lines.push('（未配置 devices）');
    return { ok: failCount === 0, lines: lines };
}

function pickDevices(cfg, uid) {
    if (!uid) return cfg.devices;
    return cfg.devices.filter(function (d) {
        return String(d.uid || '') === String(uid) || String(d.label || '') === String(uid);
    });
}

async function signAll(uid) {
    const cfg = loadConfig();
    if (!cfg.devices.length) throw new Error('未配置 devices');
    const devices = pickDevices(cfg, uid);
    if (!devices.length) throw new Error('没有匹配 uid 的账号');
    const lines = [];
    let failCount = 0;
    let signed = 0;
    for (let i = 0; i < devices.length; i += 1) {
        const dev = devices[i];
        const label = deviceLabel(dev, i);
        try {
            const r = withRelinkSync(cfg, dev, i, async function () { return await signTask(dev, cfg, label); });
            for (let j = 0; j < r.lines.length; j += 1) lines.push(r.lines[j]);
            if (!r.ok) failCount += 1;
            if (r.action) signed += 1;
        } catch (e) {
            failCount += 1;
            lines.push('[' + label + '] 签到 FAIL ' + (e && e.message ? e.message : e));
        }
    }
    lines.push('[mgmusic] 签到完成：' + devices.length + ' 个账号，签到 +' + signed + '，失败 ' + failCount);
    logLines(lines);
    return { ok: failCount === 0, lines: lines };
}

async function commentAll(uid) {
    const cfg = loadConfig();
    if (!cfg.devices.length) throw new Error('未配置 devices');
    if (!cfg.comment.enabled) throw new Error('comment.enabled=false；在管理设置里开启评论');
    const devices = pickDevices(cfg, uid);
    if (!devices.length) throw new Error('没有匹配 uid 的账号');
    const lines = [];
    let failCount = 0;
    for (let i = 0; i < devices.length; i += 1) {
        const dev = devices[i];
        const label = deviceLabel(dev, i);
        try {
            const part = await commentTask(dev, cfg, label);
            for (let j = 0; j < part.length; j += 1) lines.push(part[j]);
            for (let j = 0; j < part.length; j += 1) {
                if (part[j].indexOf('FAIL') >= 0 || part[j].indexOf('WARN') >= 0) failCount += 1;
            }
        } catch (e) {
            failCount += 1;
            lines.push('[' + label + '] 评论 FAIL ' + (e && e.message ? e.message : e));
        }
    }
    lines.push('[mgmusic] 评论完成：' + devices.length + ' 个账号，失败 ' + failCount);
    logLines(lines);
    return { ok: failCount === 0, lines: lines };
}

async function reportAll(ms) {
    const started = Date.now();
    const cfg = loadConfig();
    if (!cfg.devices.length) throw new Error('未配置 devices');
    const lines = [];
    let failCount = 0;
    for (let i = 0; i < cfg.devices.length; i += 1) {
        const dev = cfg.devices[i];
        const label = deviceLabel(dev, i);
        try {
            const r = await reportDuration(dev, ms, cfg);
            const code = reportCode(r.body);
            lines.push('[' + label + '] song-duration +' + ms + 'ms: HTTP ' + r.status
                + ' ' + r.body.slice(0, 120));
            if (code !== '000000' && r.body.indexOf('000000') < 0) failCount += 1;
            const rec = await receiveSongRewards(dev, cfg, label);
            if (rec.failed > 0) failCount += rec.failed;
            for (let j = 0; j < rec.lines.length; j += 1) lines.push(rec.lines[j]);
            lines.push('[' + label + '] 补报结果: 领取 +' + rec.gained
                + '，失败 ' + rec.failed + '，songTime='
                + (Number(rec.songTime || 0) / 60000).toFixed(1) + 'min');
        } catch (e) {
            failCount += 1;
            lines.push('[' + label + '] report FAIL ' + (e && e.message ? e.message : e));
        }
    }
    lines.push('[mgmusic] 补报完成：' + cfg.devices.length + ' 个账号，失败 '
        + failCount + '，耗时 ' + (Date.now() - started) + 'ms');
    logLines(lines);
    return { ok: failCount === 0, lines: lines };
}

function selftest() {
    const got = mgSign([utf8('hello')], DEFAULT_CERT_PREFIX);
    const want = '0B646EAD2072F5A932D2F0A742BE72ED';
// 联动自检只验证本地账号表与 auth 解析；失败时再检查上游换票。
    let link = { available: false, count: 0, parsed: 0, reason: '', file: mcloudStoreFile() };
    try {
        const accounts = readMcloudAccounts();
        let parsed = 0;
        for (let i = 0; i < accounts.length; i += 1) {
            if (!accounts[i].broken) parsed += 1;
        }
        link = { available: true, count: accounts.length, parsed: parsed, reason: '', file: link.file };
    } catch (e) {
        link.reason = (e && e.message) ? e.message : String(e);
    }
// 配置自检只报告路径、schema、设备数量与权限，不输出 ce/cookie。
    const cfgPath = configFilePath();
    const conf = { path: cfgPath, exists: fileExists(cfgPath), schema_version: null, devices: 0, mode: '', readable: false, error: '' };
    if (conf.exists) {
        try {
            const st = statSync(cfgPath);
            conf.mode = (st.mode & 0o777).toString(8);
        } catch (e) {  }
        try {
            const raw = JSON.parse(readFileSync(cfgPath, 'utf8'));
            conf.schema_version = (raw && raw.schema_version !== undefined) ? raw.schema_version : null;
            conf.devices = (raw && Array.isArray(raw.devices)) ? raw.devices.length : 0;
            conf.readable = true;
        } catch (e) {
            conf.error = (e && e.message) ? e.message : String(e);
        }
    }
    return {
        ok: got === want,
        got: got,
        want: want,
        version: VERSION,
        link: link,
        config: conf,
    };
}


function validateConfig(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
        throw new Error('配置必须是 JSON 对象');
    }
    const cfg = Object.assign({}, DEFAULTS, input);
    if (!Array.isArray(cfg.devices)) throw new Error('devices 必须是数组');
    if (input.comment !== undefined && (typeof input.comment !== 'object' || Array.isArray(input.comment))) {
        throw new Error('comment 必须是对象');
    }
    delete cfg.app_import; // 废弃字段在写回前移除，防止旧界面字段重新进入配置。
    cfg.comment = Object.assign({}, DEFAULTS.comment, input.comment || {});
    cfg.comment.enabled = cfg.comment.enabled === undefined ? true : !!cfg.comment.enabled;
    cfg.comment.song_id = String(cfg.comment.song_id || '').trim();
    cfg.comment.content = String(cfg.comment.content || '好听').trim() || '好听';
    cfg.comment.resource_type = String(cfg.comment.resource_type || '2021').trim() || '2021';
    cfg.comment.comment_info = String(cfg.comment.comment_info || '');
    cfg.comment.target_comment_id = String(cfg.comment.target_comment_id || '');
    cfg.comment.log_id = String(cfg.comment.log_id || '');
    cfg.comment.fk_token = String(cfg.comment.fk_token || '');
    cfg.comment.source = String(cfg.comment.source || '1');
    cfg.comment.mode = cfg.comment.mode === 'h5' ? 'h5' : (cfg.comment.mode === 'ios' ? 'ios' : 'android');
    cfg.comment.path = String(cfg.comment.path || DEFAULTS.comment.path);
    if (cfg.comment.path.charAt(0) !== '/') throw new Error('comment.path 必须以 / 开头');
    if (cfg.comment.body !== null && cfg.comment.body !== undefined
        && (typeof cfg.comment.body !== 'object' || Array.isArray(cfg.comment.body))) {
        throw new Error('comment.body 必须是对象或 null');
    }
    if (cfg.comment.extra !== null && cfg.comment.extra !== undefined
        && (typeof cfg.comment.extra !== 'object' || Array.isArray(cfg.comment.extra))) {
        throw new Error('comment.extra 必须是对象');
    }
    cfg.topup_min = clampInt(cfg.topup_min, 0, 1440, DEFAULTS.topup_min);
    delete cfg.readonly; // readonly 已废弃，写入时忽略。
    cfg.report_ms = clampInt(cfg.report_ms, 1000, 6 * 3600 * 1000, DEFAULTS.report_ms);
    cfg.timeout_ms = clampInt(cfg.timeout_ms, 1000, 60000, DEFAULTS.timeout_ms);
    if (input.task_interval !== undefined && (typeof input.task_interval !== 'object' || Array.isArray(input.task_interval))) {
        throw new Error('task_interval 必须是对象');
    }
    cfg.task_interval = Object.assign({}, DEFAULTS.task_interval, input.task_interval || {});
    cfg.task_interval.min_ms = clampInt(cfg.task_interval.min_ms, 0, 15000, DEFAULTS.task_interval.min_ms);
    cfg.task_interval.max_ms = clampInt(cfg.task_interval.max_ms, 0, 15000, DEFAULTS.task_interval.max_ms);
    if (cfg.task_interval.max_ms < cfg.task_interval.min_ms) cfg.task_interval.max_ms = cfg.task_interval.min_ms;
    // 整份替换时漏传 link_disabled 则沿用现值，避免旧界面重新启用禁用账号。
    let skipList = input.link_disabled;
    if (skipList === undefined) {
        let prev = {};
        try {
            prev = loadConfig(); // 整份替换时漏传 task_interval 则沿用现值。
        } catch (e) {
            prev = {};
        }
        skipList = prev.link_disabled;
    }
    cfg.link_disabled = linkDisabledList({ link_disabled: skipList });
    cfg.cert = typeof cfg.cert === 'string' ? cfg.cert.trim() : '';
    cfg.tls = cfg.tls === 'native' ? 'native' : '';
    if (cfg.cert && cfg.cert.length < 32) throw new Error('cert 至少 32 个 hex 字符（或留空用内置前缀）');
    for (let i = 0; i < cfg.devices.length; i += 1) {
        const d = cfg.devices[i];
        if (!d || typeof d !== 'object' || Array.isArray(d)) {
            throw new Error('devices[' + i + '] 必须是对象');
        }
        if (!d.ce && (!d.uid || !d.msisdn)) {
            throw new Error('devices[' + i + ']: ce 为空时必须给 uid + msisdn');
        }
        if (!d.deviceid) throw new Error('devices[' + i + ']: 缺 deviceid');
        if (d.topup_min !== undefined) d.topup_min = clampInt(d.topup_min, 0, 1440, DEFAULTS.topup_min);
    }
    return cfg;
}

function json(status, obj) {
    return {
        status: status,
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify(obj),
    };
}

function route(fn) {
    return async function (req) {
        try {
            return await fn(req);
        } catch (e) {
            const out = { ok: false, error: (e && e.message ? e.message : String(e)) };
            if (e && e.lines) out.lines = e.lines;
            return json(200, out);
        }
    };
}

async function parseBody(req) {
    if (!req || req.body === undefined || req.body === null || req.body === '') return {};
    if (typeof req.body === 'object') return req.body;
    try {
        return JSON.parse(req.body);
    } catch (e) {
        throw new Error('请求体不是 JSON');
    }
}


// 加载期初始化数据目录并执行幂等迁移；迁移失败仅告警，配置错误由后续接口报告。
try {
    await initDataDir();
    await migrateConfigOnce();
} catch (e) {
    warn('[' + PLUGIN + '] 配置迁移失败（插件照常加载，配置以文件为准）：'
        + (e && e.message ? e.message : e));
}

// 侧栏不注册 icon；0.4.x 契约无该字段。
await host.sidebar({ title: '咪咕音乐', order: 80 });

// 单一 register_web 按 method + evt.rel 分发；URL 与 JSON 载荷保持既有契约。
// 数据目录必须在注册路由前初始化：plugin_data_dir 异步，后续联动读写为同步。
await initMcloudStore();

const WEB_ROUTES = {
    'GET api/config': function () {
        // 坏 JSON 错误携带配置路径，便于定位。
        let cfg = null;
        let error = '';
        try {
            cfg = loadConfig();
        } catch (e) {
            error = (e && e.message) ? e.message : String(e);
        }
// status 的 link 字段仅追加摘要，兼容旧字段；完整清单由 GET api/link 提供。
        let link = { available: false, count: 0, reason: '' };
        try {
            const accounts = readMcloudAccounts();
            link = { available: true, count: accounts.length, reason: '' };
        } catch (e) {
            link = { available: false, count: 0, reason: (e && e.message) ? e.message : String(e) };
        }
        const out = {
            ok: !error,
            config_path: configFilePath(),
            schema_version: SCHEMA_VERSION,
            config: cfg || normalizeConfig({}),
            link: link,
        };
        if (error) out.error = error;
        return json(200, out);
    },
    'POST api/config': async function (req) {
        const body = await parseBody(req);
        const input = body && body.config ? body.config : body;
// 整份替换接口要求显式 devices；漏传会被解释为删除全部账号。
        if (!input || typeof input !== 'object' || !Object.prototype.hasOwnProperty.call(input, 'devices')) {
            throw new Error('config.devices 必须给：这个接口是整份替换，只改某一项也要带上现有的 devices，'
                + '否则等于把账号全删了');
        }
        const cfg = saveConfig(input);
        return json(200, {
            ok: true,
            config: cfg,
            config_path: configFilePath(),
            saved_at: Date.now(),
        });
    },
    'POST api/login/send': async function (req) {
        const body = await parseBody(req);
        return json(200, await sendLoginCode(body.msisdn));
    },
    'POST api/login/verify': async function (req) {
        const body = await parseBody(req);
        return json(200, await loginWithCode(body.msisdn, body.code));
    },
// 手贴云盘 auth 仅作云盘不可用或联动禁用时的手动路径；主路径为 api/link/sync。
    'POST api/cloud-auth': async function (req) {
        const body = await parseBody(req);
        return json(200, await importMcloudAuth(body.auth, body.label));
    },
    'GET api/link': function () {
        return json(200, linkReport());
    },
    // 禁用/启用只修改 link_disabled，不修改 devices。
    'POST api/link': async function (req) {
        const body = await parseBody(req);
        const id = String((body && body.id) || '').trim();
        if (!id) throw new Error('要给云盘账号的 id');
        const disabled = body && body.disabled !== undefined ? !!body.disabled : true;
        return json(200, setLinkDisabled(id, disabled));
    },
    // 同步幂等；禁用账号跳过，重复同步不新建。
    'POST api/link/sync': async function () {
        return json(200, await syncFromMcloud());
    },
// 删除联动账号默认同时禁用联动，防止后续同步重建。
    'POST api/remove': async function (req) {
        const body = await parseBody(req);
        return json(200, removeDevice(body));
    },
    'GET api/status': async function () {
        return json(200, await statusAll());
    },
    'POST api/status': async function (req) {
        const body = await parseBody(req);
        return json(200, await statusAll(body.uid || body.label || ''));
    },
// 兼容 /run 仍受 WebUI 30 秒预算限制；界面 daily 必须走面板 120 秒任务接口。
    'POST api/run': async function () {
        return json(200, await runDaily());
    },
    'POST api/sign': async function (req) {
        const body = await parseBody(req);
        return json(200, await signAll(body.uid));
    },
    'POST api/comment': async function (req) {
        const body = await parseBody(req);
        return json(200, await commentAll(body.uid));
    },
    'POST api/report': async function (req) {
        const body = await parseBody(req);
        const cfg = loadConfig();
        const ms = clampInt(body.ms, 1000, 6 * 3600 * 1000, cfg.report_ms);
        return json(200, await reportAll(ms));
    },
    'GET api/selftest': function () {
        return json(200, selftest());
    },
};

await host.register_web(async function (evt) {
    const method = String((evt && evt.method) || 'GET').toUpperCase();
    const rel = String((evt && evt.rel) || '').replace(/^\/+/, '').replace(/\/+$/, '');
    const key = method + ' ' + rel;
    const fn = WEB_ROUTES[key];
    if (!fn) return json(404, { ok: false, error: '没有这条路由: ' + key });
    return route(fn)(evt);
});

// register_cron 只接受 params/lead_ms；cron 为含秒的 6 段表达式。
await host.register_cron('daily', '0 5 0,12,22 * * *', 120000);
// register_cron 不绑定函数；必须注册同名 handler，否则调度器派发失败。
await host.register_handler('daily', async function () {
    return await runDaily();
});
// 不写任务摘要，任务表仅保留名称、计划、预算与状态。
// 加载期不得 await set_job_summary：此时任务尚未入调度器，会抛错并阻断加载；如需摘要应在首次运行时写。

// 仅注册 daily 一条任务；sign/comment/report 只走 HTTP 路由。
// 额外 handler 会显示为手动任务；三个动作保留插件页入口，不占任务表。

// 加载日志只记录实际配置路径。
try {
    const cfg = loadConfig();
    info(PLUGIN + ' v' + VERSION + ' 已加载：' + cfg.devices.length
        + ' 个设备，topup_min=' + cfg.topup_min
        + '，配置=' + configFilePath());
} catch (e) {
    warn(PLUGIN + ' v' + VERSION + ' 已加载，但配置读取失败：'
        + (e && e.message ? e.message : e));
}
