// mgmusic WebUI。
// 账号凭据由短信登录或云盘联动维护，不提供原始 JSON 编辑。
// 长任务走面板任务接口：WebUI 请求预算 30 秒，daily 可运行约 2 分钟且与 cron 共用 busy 锁。
// 删除账号必须确认仅删除本地凭证；所有动作反馈进行中、成功或失败。

'use strict';

// appVer 与 style.css 的 --style-ver 需同步递增；?diag=1 用于识别混合版本。
document.documentElement.dataset.appVer = '4';

const API = '/plugins/mgmusic/api';

// 面板任务路由使用插件 id 与 daily 任务名。
const PLUGIN = 'mgmusic';
const TASK_DAILY = 'daily';

// WebUI 请求预算 30 秒，额外留 2 秒网络余量。
const WEBUI_TIMEOUT_MS = 32000;

// 等待上限 120 秒；超时返回未完成，不显示成功。
const RUN_WAIT_MAX_MS = 120000;

/** @type {(id: string) => PanelEl} */
const $ = (id) => /** @type {PanelEl} */ (document.getElementById(id));

const S = {
  config: null,
  editing: -1,
  sending: false,
  sendPhone: '',
  running: false,
};


function clone(v) {
  return JSON.parse(JSON.stringify(v));
}

function clampInt(v, min, max, fallback) {
  const n = Math.floor(Number(v));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}


/** 顶部状态徽章 tone 取值 idle/ok/warn/err/accent。 */
function setState(tone, text) {
  const el = $('state');
  if (!el) return;
  el.className = 'badge' + (tone ? ' ' + tone : '');
  el.textContent = text;
}

function setRunBadge(tone, text) {
  const el = $('run-badge');
  if (!el) return;
  el.className = 'badge' + (tone ? ' ' + tone : '');
  el.textContent = text;
}

function show(text) {
  const el = $('out');
  if (el) el.textContent = text;
}

function showLines(lines) {
  show(Array.isArray(lines) ? lines.join('\n') : String(lines || ''));
}

// 提示文本为空时保留占位高度；错误使用 .hint-err。
function setHint(id, kind, text) {
  PanelUI.hint($(id), text, kind);
}



// 请求统一处理超时与非 JSON 错误；业务响应的 lines 附加到 Error 供输出区显示。
// PanelUI.api 处理传输；本层将 502/超时转为可读错误，并保留业务 lines。
async function request(url, opts) {
  const options = opts || {};
  const timeout = options.timeout === undefined ? WEBUI_TIMEOUT_MS : options.timeout;
  try {
    const data = await PanelUI.api(url, {
      method: options.method,
      body: options.body,
      write: !!options.write,
      timeoutMs: timeout,
    });
    if (data && data.ok === false) {
      /** @type {Error & {lines?: unknown}} */
      const err = new Error(data.error || '操作失败');
      if (data.lines) err.lines = data.lines;
      throw err;
    }
    return data || {};
  } catch (e) {
    if (e && e.name === 'PanelApiError') {
      if (e.status === 502) {
        throw new Error('插件正忙（502）：有任务正在跑，或者这一趟超过 30 秒。'
          + '等它跑完再点，或者用「立即跑一次」让面板去跑。');
      }
      if (e.status === 0) {
        throw new Error(e.message + '（面板给插件界面的请求上限是 30 秒，长动作请用「立即跑一次」）');
      }
      throw new Error(e.message);
    }
    throw e;
  }
}

function call(path, opts) {
  return request(API + path, opts);
}

// 写请求必须带 x-panel: 1。
function post(path, body) {
  return call(path, { method: 'POST', write: true, body: body === undefined ? {} : body });
}


function devices() {
  return S.config && Array.isArray(S.config.devices) ? S.config.devices : [];
}

function deviceLabel(dev, index) {
  const label = String((dev && dev.label) || '').trim();
  if (label) return label;
  const phone = String((dev && dev.msisdn) || '');
  return phone ? ('migu-' + phone.slice(-4)) : ('账号 ' + (index + 1));
}

function sourceLabel(dev) {
  const source = String((dev && dev.source) || '');
  if (source === 'macos-app' || source === 'app-account.json') return 'App 同步';
  if (source === 'mcloud-auth') return '云盘授权';
  return '短信登录';
}

function isLinked(dev) {
  return String((dev && dev.source) || '') === 'mcloud-auth' || !!(dev && dev.mcloudId);
}

// 联动键使用 mcloudId 与手机号，与后端 deviceLinkKeys 一致。
function devLinkKeys(dev) {
  const out = [];
  const id = String((dev && dev.mcloudId) || '').trim();
  const phone = String((dev && dev.msisdn) || '').trim();
  if (id) out.push(id);
  if (phone && phone !== id) out.push(phone);
  return out;
}

// 禁用名单只读 config.link_disabled，云盘不可读时仍可判断。
function linkDisabledKeys() {
  const raw = S.config && S.config.link_disabled;
  return Array.isArray(raw) ? raw.map((x) => String(x || '').trim()).filter(Boolean) : [];
}

function isDevLinkDisabled(dev) {
  const list = linkDisabledKeys();
  return devLinkKeys(dev).some((k) => list.indexOf(k) >= 0);
}

// 创建 size=sm 的 p-button；/ui.js 已注册自定义元素。
function smallButton(text, variant, onClick) {
  const b = document.createElement('p-button');
  b.setAttribute('size', 'sm');
  if (variant) b.setAttribute('variant', variant);
  b.textContent = text;
  b.addEventListener('click', onClick);
  return b;
}

function renderAccounts() {
  const list = $('account-list');
  const cfg = S.config || {};
  const devs = devices();
  list.textContent = '';

  $('account-summary').textContent = devs.length ? devs.length + ' 个账号' : '还没有账号';
  const empty = $('account-empty');
  if (empty) empty.hidden = devs.length > 0;

  devs.forEach((dev, index) => {
    const li = document.createElement('li');
    li.className = 'acct-item';

    const main = document.createElement('div');
    main.className = 'acct-main';

    const title = document.createElement('div');
    title.className = 'acct-title';
    const name = document.createElement('strong');
    name.textContent = deviceLabel(dev, index);
    const source = document.createElement('span');
    source.className = 'badge accent';
    source.textContent = sourceLabel(dev);
    title.appendChild(name);
    title.appendChild(source);
    // 禁用状态必须可见，避免误认为仍在跟随云盘续期。
    if (isLinked(dev) && isDevLinkDisabled(dev)) {
      const off = document.createElement('span');
      off.className = 'badge warn';
      off.textContent = '已停用联动';
      title.appendChild(off);
    }
    main.appendChild(title);

    const meta = document.createElement('div');
    meta.className = 'acct-meta';
    meta.textContent = [
      dev.msisdn ? '手机号 ' + PanelUI.mask(dev.msisdn, 3, 4) : '手机号未知',
      dev.uid ? 'uid ' + PanelUI.mask(dev.uid, 6, 4) : 'uid 未解析',
    ].join(' · ');
    main.appendChild(meta);

    const sub = document.createElement('div');
    sub.className = 'acct-sub';
    const topup = Number(dev.topup_min === undefined ? cfg.topup_min : dev.topup_min) || 0;
    sub.textContent = '听歌补报 ' + topup + ' 分钟'
      + (dev.cookie ? ' · 已保存会话 cookie' : ' · 暂无会话 cookie')
      + (isLinked(dev)
        ? (isDevLinkDisabled(dev)
          ? ' · 已停止跟随云盘（凭据不再自动换）'
          : ' · 凭据跟着移动云盘走')
        : '');
    main.appendChild(sub);

    const actions = document.createElement('div');
    actions.className = 'acct-actions';
    const uid = dev.uid || dev.label;
    const sign = smallButton('签到', '', () => doSign(uid, sign));
    const query = smallButton('查询', '', () => doStatus(uid, query));
    const edit = smallButton('设置', '', () => openAccountDialog(index));
    const remove = smallButton('删除', 'danger', () => removeAccount(index));
    actions.appendChild(sign);
    actions.appendChild(query);
    actions.appendChild(edit);
    actions.appendChild(remove);

    li.appendChild(main);
    li.appendChild(actions);
    list.appendChild(li);
  });
}


function fillSettings() {
  const cfg = S.config || {};
  const ti = cfg.task_interval || {};
  const comment = cfg.comment || {};

  $('set-topup').value = cfg.topup_min === undefined ? 30 : cfg.topup_min;
  $('set-timeout').value = cfg.timeout_ms === undefined ? 15000 : cfg.timeout_ms;
  $('set-report-ms').value = cfg.report_ms === undefined ? 60000 : cfg.report_ms;
  $('set-interval-min').value = ti.min_ms === undefined ? 1000 : ti.min_ms;
  $('set-interval-max').value = ti.max_ms === undefined ? 3000 : ti.max_ms;
  $('set-tls').value = cfg.tls === 'native' ? 'native' : '';
  $('set-cert').value = cfg.cert || '';
  $('set-comment-enabled').checked = !!comment.enabled;
  $('set-comment-song').value = comment.song_id || '';
  $('set-comment-content').value = comment.content || '好听';
}

function renderAll() {
  renderAccounts();
  fillSettings();
}

async function loadAll() {
  setState('idle', '读取中…');
  setHint('settings-hint', '', '');
  setHint('accounts-hint', '', '');
  try {
    const data = await call('/config');
    S.config = data.config || {};
    // 配置路径与面板表单写入的唯一文件一致。
    if (data.config_path) S.configPath = data.config_path;
    renderAll();
    setState('ok', '已连接');
    setHint('settings-hint', '', S.configPath ? ('配置文件：' + S.configPath) : '');
  } catch (e) {
    setState('err', '读取失败');
    setHint('settings-hint', 'error', '读配置失败：' + e.message);
  }
}

// 配置接口载荷为完整 config 对象，不是 {config: ...}。
async function saveConfigObject(cfg) {
  const data = await call('/config', { method: 'POST', write: true, body: cfg });
  S.config = data.config || {};
  if (data.config_path) S.configPath = data.config_path;
  renderAll();
  return data.config;
}

// 动作期间禁用按钮、更新文案与运行徽章；失败统一写入输出区。
async function withBusy(btn, busyText, fn) {
  PanelUI.busy(btn, true, busyText);
  try {
    return await fn();
  } catch (e) {
    showLines(e.lines || ('失败：' + e.message));
    setState('err', '有失败');
    setRunBadge('err', '有失败');
    return null;
  } finally {
    PanelUI.busy(btn, false);
  }
}


function resetSendState() {
  $('login-phone-code').stopResend();
  S.sendPhone = '';
}

function openLoginDialog() {
  // 打开添加账号时重置短信倒计时，避免上一手机号状态串用。
  const sms = $('login-phone-code');
  S.sending = false;
  S.sendPhone = '';
  sms.stopResend();
  sms.value = '';
  $('login-code').value = '';
  $('cloud-auth').value = '';
  setHint('login-hint', '', '');
  $('login-dialog').setAttribute('open', '');
  const input = sms.querySelector('input');
  if (input) input.focus();
}

function closeLoginDialog() {
  $('login-dialog').removeAttribute('open');
  resetSendState();
}

async function sendCode() {
  if (S.sending) return;
  const sms = $('login-phone-code');
  const phone = (sms.value || '').trim();
  if (!/^1[3-9]\d{9}$/.test(phone)) {
    setHint('login-hint', 'error', '先填 11 位手机号');
    return;
  }
  S.sending = true;
  sms.busy = true;
  setHint('login-hint', '', '正在向 passport 请求验证码…');
  try {
    const data = await post('/login/send', { msisdn: phone });
    setHint('login-hint', '', data.message || '验证码已发送，请查收短信');
    $('login-code').focus();
    S.sendPhone = phone;
    sms.startResend(60);
  } catch (e) {
    setHint('login-hint', 'error', e.message);
  } finally {
    S.sending = false;
    sms.busy = false;
  }
}

async function doLogin() {
  const phone = ($('login-phone-code').value || '').trim();
  const code = ($('login-code').value || '').trim();
  if (!/^1[3-9]\d{9}$/.test(phone)) {
    setHint('login-hint', 'error', '先填 11 位手机号');
    return;
  }
  if (!/^\d{6}$/.test(code)) {
    setHint('login-hint', 'error', '填 6 位短信验证码');
    return;
  }
  const btn = $('login');
  PanelUI.busy(btn, true, '登录中…');
  setHint('login-hint', '', '正在校验验证码并解析 uid…');
  try {
    const data = await post('/login/verify', { msisdn: phone, code: code });
    S.config = data.config || S.config;
    renderAll();
    closeLoginDialog();
    showLines(data.lines);
    setState('ok', '已登录');
    setRunBadge('ok', '账号已保存');
    setHint('settings-hint', '', '账号已保存；建议先点「查询状态」确认 uid 和音符。');
  } catch (e) {
    setHint('login-hint', 'error', e.message);
    if (e.lines) showLines(e.lines);
  } finally {
    PanelUI.busy(btn, false);
  }
}

async function doCloudLogin() {
  const auth = ($('cloud-auth').value || '').trim();
  if (!auth) {
    setHint('login-hint', 'error', '先粘贴移动云盘 Authorization');
    return;
  }
  const btn = $('cloud-login');
  PanelUI.busy(btn, true, '换票中…');
  setHint('login-hint', '', '正在用云盘 auth 换咪咕登录票据…');
  try {
    const data = await post('/cloud-auth', { auth: auth });
    S.config = data.config || S.config;
    renderAll();
    closeLoginDialog();
    showLines(data.lines);
    setState('ok', '云盘登录成功');
    setRunBadge('ok', '账号已保存');
    setHint('settings-hint', '', '账号已保存；建议先点「查询状态」确认 uid 和音符。');
  } catch (e) {
    setHint('login-hint', 'error', e.message);
    if (e.lines) showLines(e.lines);
  } finally {
    PanelUI.busy(btn, false);
  }
}


// 联动操作：GET /link、POST /link/sync、POST /link。
// 禁用只跳过联动，不删除已有账号；界面不得将其表述为删除。

// 云盘清单需显示读取失败原因，不能渲染为空账号。
async function renderLinkList() {
  const list = $('link-list');
  const empty = $('link-empty');
  if (!list || !empty) return;
  list.textContent = '';
  empty.hidden = true;
  let data;
  try {
    data = await call('/link');
  } catch (e) {
    setHint('link-hint', 'error', '读不到云盘账号：' + e.message);
    empty.textContent = '云盘联动不可用（短信登录照旧可用）';
    empty.hidden = false;
    return;
  }
  if (!data.available) {
    setHint('link-hint', 'error', data.reason || '读不到云盘账号');
    empty.textContent = '云盘联动不可用（短信登录照旧可用）';
    empty.hidden = false;
    return;
  }
  const accounts = Array.isArray(data.accounts) ? data.accounts : [];
  setHint('link-hint', '', accounts.length
    ? '移动云盘里 ' + accounts.length + ' 个账号，可以点「同步」拉过来；不想联动的点「禁用」。'
    : '移动云盘插件里还没有账号（先去那边加一个）。');
  if (!accounts.length) {
    empty.textContent = '云盘还没有账号';
    empty.hidden = false;
    return;
  }
  accounts.forEach((acc) => {
    const li = document.createElement('li');
    li.className = 'acct-item';
    const main = document.createElement('div');
    main.className = 'acct-main';
    const title = document.createElement('div');
    title.className = 'acct-title';
    const name = document.createElement('strong');
    name.textContent = acc.label || acc.msisdn || acc.id;
    const tone = acc.disabled ? 'warn' : (acc.linked ? 'accent' : 'idle');
    const badge = document.createElement('span');
    badge.className = 'badge ' + tone;
    badge.textContent = acc.disabled ? '已禁用联动' : (acc.linked ? '已同步' : '未同步');
    title.appendChild(name);
    title.appendChild(badge);
    main.appendChild(title);
    const meta = document.createElement('div');
    meta.className = 'acct-meta';
    meta.textContent = [
      acc.msisdn ? ('手机号 ' + acc.msisdn) : '手机号未知',
      acc.linked ? ('uid ' + (acc.uid || '?')) : '未同步到咪咕',
      acc.broken ? '云盘那条 auth 解析不出手机号' : '',
    ].filter(Boolean).join(' · ');
    main.appendChild(meta);
    const actions = document.createElement('div');
    actions.className = 'acct-actions';
    if (!acc.linked && !acc.disabled) {
      const sync = smallButton('同步', '', (e) => doLinkSync(e.currentTarget));
      actions.appendChild(sync);
    }
    const toggle = smallButton(acc.disabled ? '启用' : '禁用', acc.disabled ? '' : 'danger',
      () => doLinkToggle(acc.id, !acc.disabled));
    actions.appendChild(toggle);
    li.appendChild(main);
    li.appendChild(actions);
    list.appendChild(li);
  });
}

// 同步使用调用方按钮显示忙碌态，避免首页与弹窗按钮状态串用。
async function doLinkSync(btn) {
  const target = btn || $('link-sync');
  return withBusy(target, '同步中…', async () => {
    const data = await call('/link/sync', { method: 'POST', write: true, body: {} });
    showLines(data.lines || []);
    await loadAll();
    void renderLinkList();
    if (data.available === false) {
      setHint('link-hint', 'error', data.reason || '读不到云盘账号');
      setState('warn', '云盘读不到');
      return data;
    }
    const c = data.counts || {};
    setState('ok', '已同步');
    setRunBadge('ok', '云盘 +' + (c.added || 0) + ' / 认回 ' + (c.adopted || 0));
    return data;
  });
}

// 禁用/启用只改联动名单，不删除已有账号。
async function doLinkToggle(id, disabled) {
  try {
    await call('/link', { method: 'POST', write: true, body: { id: id, disabled: disabled } });
    await loadAll();
    await renderLinkList();
    setHint('link-hint', '', disabled
      ? '已禁用联动：这个号不会再从云盘同步（已同步的账号保持原样照旧跑）'
      : '已恢复联动：下次同步会重新跟随云盘');
  } catch (e) {
    setHint('link-hint', 'error', e.message);
  }
}

function openLinkDialog() {
  $('link-dialog').setAttribute('open', '');
  setHint('link-hint', '', '正在读云盘账号…');
  void renderLinkList();
}

function closeLinkDialog() {
  $('link-dialog').removeAttribute('open');
}

function openAccountDialog(index) {
  const dev = devices()[index];
  if (!dev) return;
  S.editing = index;
  const dlg = $('account-dialog');
  // p-dialog 标题在创建时读取 title 属性；后续修改内部 span。
  const head = dlg.querySelector('.dialog-head span');
  if (head) head.textContent = '账号设置 · ' + deviceLabel(dev, index);
  $('account-label').value = dev.label || '';
  $('account-topup').value = dev.topup_min === undefined
    ? ((S.config && S.config.topup_min) || 0)
    : dev.topup_min;
  // 联动开关仅对云盘来源账号显示。
  const linked = isLinked(dev);
  const disabled = linked && isDevLinkDisabled(dev);
  $('account-link-row').hidden = !linked;
// p-switch 运行时值为布尔，类型契约为 string；传 'on'/'' 可同时满足，true/false 会导致类型检查失败。
  $('account-follow').value = (linked && !disabled) ? 'on' : '';
  setHint('account-link-hint', disabled ? 'warn' : '', linked
    ? (disabled
      ? '现在已停止跟随：这个号不会再从云盘同步，凭据也不再自动换。'
      : '关掉 = 这个号不再从云盘同步；账号不会被删，签到/补报照旧。')
    : '');
  setHint('account-hint', '', '');
  dlg.setAttribute('open', '');
  $('account-label').focus();
}

function closeAccountDialog() {
  $('account-dialog').removeAttribute('open');
  S.editing = -1;
}

async function saveAccount() {
  if (S.editing < 0) return;
  const dev = devices()[S.editing];
  if (!dev) {
    closeAccountDialog();
    return;
  }
  const cfg = clone(S.config);
  const target = cfg.devices[S.editing];
  target.label = ($('account-label').value || '').trim();
  target.topup_min = clampInt($('account-topup').value, 0, 1440, 0);
// 开关关闭时加入全部联动键，打开时删除全部键，避免部分禁用。
  const linked = isLinked(dev);
  const follow = !!$('account-follow').value;
  if (linked) {
    const keys = devLinkKeys(dev);
    const list = Array.isArray(cfg.link_disabled) ? cfg.link_disabled.slice() : [];
    if (follow) {
      cfg.link_disabled = list.filter((k) => keys.indexOf(String(k || '').trim()) < 0);
    } else {
      keys.forEach((k) => { if (k && list.indexOf(k) < 0) list.push(k); });
      cfg.link_disabled = list;
    }
  }
  const btn = $('account-save');
  PanelUI.busy(btn, true, '保存中…');
  try {
    await saveConfigObject(cfg);
    closeAccountDialog();
    // 账号操作反馈写入账号区，与触发按钮保持同一上下文。
    setHint('accounts-hint', '', '账号设置已保存'
      + (linked && !follow ? '；这个号已停止跟随云盘' : ''));
  } catch (e) {
    setHint('account-hint', 'error', e.message);
  } finally {
    PanelUI.busy(btn, false);
  }
}

async function removeAccount(index) {
  const dev = devices()[index];
  if (!dev) return;
  const name = deviceLabel(dev, index);
  const linked = isLinked(dev);
// 确认使用 PanelUI.confirm；原生 confirm 在 iframe 中可能被拦截且与面板样式不一致。
// 删除联动账号会同时禁用联动，否则下次同步重建。
  const ok = await PanelUI.confirm({
    text: linked
      ? '删除账号「' + name + '」？它来自移动云盘：删除时会同时禁止它再从云盘同步，'
        + '否则下次同步（每日任务也会同步）会把它加回来。只删本面板里的凭证，'
        + '咪咕账号不会注销，云盘那边的账号也不动。'
      : '删除账号「' + name + '」？只删除本面板里的凭证，不会注销咪咕账号。',
    okLabel: '删除',
    danger: true,
  });
  if (!ok) return;
  try {
    // 删除与禁用由后端一次落盘；前端不得先 splice 再整份写配置。
    const data = await post('/remove', { uid: String(dev.uid || ''), index: index });
    await loadAll();
    setHint('accounts-hint', '', data.disable_link && data.linked
      ? '账号已删除，并已禁止它再从云盘同步（想恢复：首页「云盘联动」→ 启用）'
      : '账号已删除');
  } catch (e) {
    setHint('accounts-hint', 'error', e.message);
  }
}


async function saveSettings() {
  const cfg = clone(S.config || {});
  cfg.topup_min = clampInt($('set-topup').value, 0, 1440, 30);
  cfg.timeout_ms = clampInt($('set-timeout').value, 1000, 60000, 15000);
  cfg.report_ms = clampInt($('set-report-ms').value, 1000, 21600000, 60000);
  const tiMin = clampInt($('set-interval-min').value, 0, 15000, 1000);
  const tiMax = clampInt($('set-interval-max').value, 0, 15000, 3000);
  cfg.task_interval = { min_ms: tiMin, max_ms: Math.max(tiMin, tiMax) };
  cfg.tls = $('set-tls').value === 'native' ? 'native' : '';
  cfg.cert = ($('set-cert').value || '').trim();
  cfg.comment = Object.assign({}, cfg.comment, {
    enabled: !!$('set-comment-enabled').checked,
    song_id: ($('set-comment-song').value || '').trim(),
    content: ($('set-comment-content').value || '好听').trim() || '好听',
  });

  const btn = $('save-settings');
  PanelUI.busy(btn, true, '保存中…');
  setHint('settings-hint', '', '保存中…');
  try {
    await saveConfigObject(cfg);
// 设置写入唯一 config.json；插件下次动作重读，无需重载。
    setHint('settings-hint', '', '已写入 config.json（面板「插件 → 配置」看到的是同一份）');
    setState('ok', '已保存');
  } catch (e) {
    setHint('settings-hint', 'error', e.message);
  } finally {
    PanelUI.busy(btn, false);
  }
}


async function doStatus(uid, btn) {
  const target = btn || $('status');
  await withBusy(target, '查询中…', async () => {
    const data = uid ? await post('/status', { uid: uid }) : await call('/status');
    showLines(data.lines);
    setRunBadge(data.ok ? 'ok' : 'err', data.ok ? '状态正常' : '有账号失败');
    setState(data.ok ? 'ok' : 'err', data.ok ? '状态正常' : '有账号失败');
  });
}

// daily 入队走面板任务接口并轮询运行记录；插件 /run 受 30 秒 WebUI 预算与 busy 锁限制。
async function doRun() {
  if (S.running) return;
  const btn = $('run');
  S.running = true;
  PanelUI.busy(btn, true, '排入执行…');
  setRunBadge('accent', '执行中…');
  setState('idle', '已排入');
  setHint('run-hint', '', 'daily 由面板的任务去跑，不会卡住这个页面；跑一次通常 1–2 分钟。');

  const t0 = Date.now();
  try {
    const queued = await request(
      '/api/tasks/' + encodeURIComponent(PLUGIN) + '/' + encodeURIComponent(TASK_DAILY) + '/run',
      { method: 'POST', write: true, timeout: 15000 },
    );
    const runId = queued && queued.run_id ? queued.run_id : 0;
    showLines('已排入执行' + (runId ? '（run #' + runId + '）' : '') + '。\n'
      + '这一趟在面板的任务里跑：这里会跟着更新状态，逐条日志在面板的「运行记录」里。');

    const rec = await waitRun(t0, (ms) => {
      PanelUI.busy(btn, true, '跑着呢 ' + Math.round(ms / 1000) + 's');
    });

    if (rec === null) {
      setRunBadge('warn', '还没跑完');
      setState('warn', '还没跑完');
      showLines('已经排上面板的任务队列，但等了 ' + Math.round(RUN_WAIT_MAX_MS / 1000)
        + ' 秒还没结束 —— 去面板的「运行记录」看这一趟（plugin=mgmusic, task=daily）。\n'
        + '（这里不再等：接着轮询会把页面挂在一次已经跑飞的任务上。）');
      return;
    }

    // 耗时小于 500ms 时不显示，避免 0.0s 误导。
    const spent = Number(rec.ended_at) - Number(rec.started_at);
    const secs = Number.isFinite(spent) && spent >= 500 ? '，用时 ' + (spent / 1000).toFixed(1) + 's' : '';
    if (rec.status === 'ok') {
      setRunBadge('ok', 'daily 完成');
      setState('ok', 'daily 完成');
      showLines('daily 跑完了' + secs + '。\n逐条结果在面板的「运行记录」里（plugin=mgmusic, task=daily）。');
    } else {
      setRunBadge('err', '有失败');
      setState('err', '有失败');
      showLines('daily 跑完了但有失败' + secs + '：\n'
        + (rec.error ? String(rec.error) : '（面板没给错误摘要，去「运行记录」看日志）'));
    }
  } catch (e) {
    setRunBadge('err', '没排上');
    setState('err', '没排上');
    showLines('没能排进执行队列：' + e.message + '\n'
      + '（面板的任务接口是 POST /api/tasks/mgmusic/daily/run；插件没加载、任务名变了、'
      + '或者已经有一趟在跑，都会落到这里。也可以在面板的「任务」页手动运行 daily。）');
  } finally {
    S.running = false;
    PanelUI.busy(btn, false);
    // daily 可能同步云盘并改变 devices，结束后重读配置。
    await loadAll();
  }
}

/**
 * 返回本次已结束的运行记录，未开始或未结束返回 null。
 * /api/runs 不支持 task 查询参数；按 plugin 拉取后本地筛选 daily。
 * started_at/ended_at 为毫秒时间戳，status 为 ok/error；ended_at 非空表示结束。
 */
async function runRecordSince(sinceMs) {
  try {
    const url = '/api/runs?plugin=' + encodeURIComponent(PLUGIN) + '&limit=8';
    const res = await fetch(url, { headers: { 'x-panel': '1' }, credentials: 'same-origin' });
    if (!res.ok) return null;
    const j = await res.json();
    const rows = j && Array.isArray(j.runs) ? j.runs : [];
    for (const one of rows) {
      if (!one || one.task !== TASK_DAILY) continue;
      if (one.ended_at === undefined || one.ended_at === null) continue;
      // 只接受本次启动时间之后的记录，避免把上一次完成当作本次完成。
      const started = Number(one.started_at);
      if (Number.isFinite(started) && started < sinceMs - 2000) continue;
      return one;
    }
    return null;
  } catch (e) {
    return null;
  }
}

// 最多等待 RUN_WAIT_MAX_MS；每秒回调一次，超时返回 null。
async function waitRun(sinceMs, onTick) {
  for (;;) {
    const ms = Date.now() - sinceMs;
    if (onTick) onTick(ms);
    const one = await runRecordSince(sinceMs);
    if (one !== null) return one;
    if (ms > RUN_WAIT_MAX_MS) return null;
    await new Promise((r) => setTimeout(r, 2000));
  }
}

async function doReport() {
  await withBusy($('report'), '补报中…', async () => {
    const ms = clampInt((S.config && S.config.report_ms) || 60000, 1000, 21600000, 60000);
    const data = await post('/report', { ms: ms });
    showLines(data.lines);
    setRunBadge(data.ok ? 'ok' : 'err', data.ok ? '补报完成' : '补报有失败');
    setState(data.ok ? 'ok' : 'err', data.ok ? '补报完成' : '补报有失败');
  });
}

async function doSign(uid, btn) {
  await withBusy(btn, '签到中…', async () => {
    const data = await post('/sign', { uid: uid });
    showLines(data.lines);
    setRunBadge(data.ok ? 'ok' : 'err', data.ok ? '签到完成' : '签到有失败');
    setState(data.ok ? 'ok' : 'err', data.ok ? '签到完成' : '签到有失败');
  });
}

async function doComment() {
  await withBusy($('comment'), '评论中…', async () => {
    const data = await post('/comment', {});
    showLines(data.lines);
    setRunBadge(data.ok ? 'ok' : 'err', data.ok ? '评论完成' : '评论有失败');
    setState(data.ok ? 'ok' : 'err', data.ok ? '评论完成' : '评论有失败');
  });
}

async function doSelftest() {
  const out = $('advanced-out');
  out.hidden = false;
  out.textContent = '执行中…';
  try {
    const data = await call('/selftest');
    out.textContent = JSON.stringify(data, null, 2);
    setRunBadge(data.ok ? 'ok' : 'err', data.ok ? '签名自检通过' : '签名自检失败');
  } catch (e) {
    out.textContent = '失败：' + e.message;
    setRunBadge('err', '签名自检失败');
  }
}

// ?diag=1 输出实际样式版本、主题、计算值、样式表与 DOM 结构，用于定位缓存或 CSP 问题。
// 诊断样式必须位于 style.css，CSP 禁止内联 style。

function diag() {
  const box = $('diag-box');
  if (!box) return;

  const collect = () => {
    const root = document.documentElement;
    const cs = getComputedStyle(root);
    const out = [];

    out.push('style.css 版本 = ' + (cs.getPropertyValue('--style-ver').trim() || '（读不到：不是本页面的 CSS？）'));
    out.push('app.js 版本    = ' + (root.dataset.appVer || '（没标记：旧 app.js）'));
    out.push('data-theme     = ' + (root.dataset.theme || '（没有）') + '   embed = ' + (root.dataset.embed || '0'));
    out.push('--surface      = ' + cs.getPropertyValue('--surface').trim());
    out.push('--surface-2    = ' + cs.getPropertyValue('--surface-2').trim());
    out.push('--line         = ' + cs.getPropertyValue('--line').trim());
    out.push('--fg           = ' + cs.getPropertyValue('--fg').trim());
    out.push('--accent       = ' + cs.getPropertyValue('--accent').trim());
    out.push('body 底色      = ' + getComputedStyle(document.body).backgroundColor);

    // 样式表来源含扩展注入项，便于排查外部样式干扰。
    const sheets = Array.prototype.slice.call(document.styleSheets);
    out.push('样式表 ' + sheets.length + ' 份：');
    sheets.forEach((sh) => {
      let n = -1;
      try {
        n = sh.cssRules.length;
      } catch (e) {
        n = -2;
      }
      out.push('  · ' + (sh.href || '内联') + '（规则 ' + n + '）');
    });

    // 账号卡由 JS 渲染，需在渲染后采集数量。
    const cards = document.querySelectorAll('.acct-item');
    out.push('账号卡片 ' + cards.length + ' 个；输出区 ' + (($('out') ? $('out').textContent : '').split('\n').length) + ' 行');
    const first = cards[0];
    if (first) {
      const st = getComputedStyle(first);
      out.push('第一个账号卡 = ' + first.className + '  bg=' + st.backgroundColor + '  border=' + st.borderTopColor);
    }
    const runBtn = $('run');
    out.push('「立即跑一次」= ' + (runBtn ? runBtn.tagName.toLowerCase()
      + (runBtn.label !== '' ? '（内层 button.btn 已就绪）' : '（内层还没建：/ui.js 没加载？）') : '找不到'));
    const cb = $('set-comment-enabled');
    if (cb) {
      const cbs = getComputedStyle(cb);
      out.push('勾选框 = ' + cbs.width + ' × ' + cbs.height + '  bg=' + cbs.backgroundColor
        + (cbs.appearance === 'none' ? '（面板自绘）' : '（原生外观）'));
    }
    out.push('userAgent      = ' + navigator.userAgent);

    box.textContent = out.join('\n');
    box.hidden = false;
  };

  collect();
  setInterval(collect, 2000);
}

// 面板 0.8.x 的 p-switch 将 input 缩为 0×0 且外层不是 label，鼠标无法切换。
// 仅在外层不是 LABEL 时补充点击切换；面板修复后自动跳过。
// preventDefault 避免未来原生点击与 shim 重复切换。
const switchShimSeen = new WeakSet();

function makeSwitchClickable(el) {
  if (!el || switchShimSeen.has(el)) return;
  const wrap = el.firstElementChild;
  if (!wrap || wrap.tagName === 'LABEL') return; // 外层为 LABEL 时跳过 shim，使用面板原生行为。
  switchShimSeen.add(el);
  el.addEventListener('click', (e) => {
    if (el.hasAttribute('disabled')) return;
    e.preventDefault();
    // p-switch setter 使用 !!v，getter 返回布尔；赋值必须为 'on' 或 ''。
    el.value = el.value ? '' : 'on';
    el.dispatchEvent(new CustomEvent('change', { detail: { value: !!el.value }, bubbles: true }));
  });
}


$('refresh').addEventListener('click', loadAll);
$('add-account').addEventListener('click', openLoginDialog);
$('link-manage').addEventListener('click', openLinkDialog);
$('link-close').addEventListener('click', closeLinkDialog);
// 两个同步按钮分别显示忙碌态。
$('link-sync').addEventListener('click', (e) => doLinkSync(e.currentTarget));
$('link-sync-dialog').addEventListener('click', (e) => doLinkSync(e.currentTarget));
$('login-cancel').addEventListener('click', closeLoginDialog);
$('account-cancel').addEventListener('click', closeAccountDialog);
makeSwitchClickable($('account-follow'));
$('account-save').addEventListener('click', saveAccount);
$('login-phone-code').addEventListener('send', sendCode);
$('login').addEventListener('click', doLogin);
$('cloud-login').addEventListener('click', doCloudLogin);
$('save-settings').addEventListener('click', saveSettings);
$('selftest').addEventListener('click', doSelftest);
$('status').addEventListener('click', () => doStatus());
$('run').addEventListener('click', doRun);
$('sign').addEventListener('click', () => doSign('', $('sign')));
$('comment').addEventListener('click', doComment);
$('report').addEventListener('click', doReport);

// 手机号变化时重置上一号码的发码倒计时。
$('login-phone-code').addEventListener('input', () => {
  const sms = $('login-phone-code');
  if (S.sendPhone && (sms.value || '').trim() !== S.sendPhone) {
    resetSendState();
    setHint('login-hint', '', '');
  }
});

$('login-code').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') doLogin();
});

loadAll();
if (new URLSearchParams(location.search).get('diag') === '1') diag();
