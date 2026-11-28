// 必须在首帧前同步执行：设置主题并标记 iframe 嵌入。
// iframe 不继承父文档 data-theme；主题优先取 URL、localStorage、系统偏好，随后监听 storage 与 postMessage。
// URL 主题仅用于首帧，后续切换不覆盖新主题。
// CSS 不得使用 prefers-color-scheme，否则会覆盖面板显式主题。
// embed 标记挂在 documentElement；脚本位于 head，此时 body 尚不存在。

(() => {
  'use strict';

  // 主题存储键与面板 web/app.js 的 THEME_KEY 一致。
  const THEME_KEY = 'panel-llrt-theme';

  const fromQuery = () => {
    const t = new URLSearchParams(location.search).get('theme');
    return t === 'light' || t === 'dark' ? t : null;
  };

  const initial = fromQuery();
  let urlWins = !!initial;

  const readTheme = () => {
    if (urlWins && initial) return initial;
    try {
      const v = localStorage.getItem(THEME_KEY);
      if (v === 'light' || v === 'dark') return v;
    } catch {
      // 存储不可用时回退系统偏好，不阻断页面。
    }
    const dark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
    return dark ? 'dark' : 'light';
  };

  const apply = (t) => {
    document.documentElement.dataset.theme = t === 'dark' ? 'dark' : 'light';
  };

  apply(readTheme());

  addEventListener('message', (e) => {
    const d = e.data;
    if (!d || d.type !== 'panel-theme') return;
    if (d.theme !== 'light' && d.theme !== 'dark') return;
    urlWins = false;
    apply(d.theme);
  });

  // storage 的 key=null 表示全部清空，需重新读取主题。
  addEventListener('storage', (e) => {
    if (e.key && e.key !== THEME_KEY) return;
    urlWins = false;
    apply(readTheme());
  });

  if (new URLSearchParams(location.search).get('embed') === '1') {
    document.documentElement.dataset.embed = '1';
  }

})();
