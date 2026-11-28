#!/usr/bin/env bash
# 将构建产物安装到指定 panel-llrt 实例的插件目录。
#
# 用法：
#   npm run deploy:panel                                  # 默认日常实例 ~/panel-3030/plugins
#   PANEL_PLUGINS_DIR=/path/to/plugins npm run deploy:panel
#   PANEL_PLUGINS_DIR=... bash scripts/deploy-panel.sh --restart
#
# 流程：离线自检 → 构建 → 样式门禁 → 整份复制并逐文件校验 → 提示生效方式。
# 不修改面板数据目录或账号配置。
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# 使用物理路径，避免工作区软链使 ROOT 与面板仓的相对位置失效。
ROOT="$(cd "$HERE/.." && pwd -P)"
DEST="${PANEL_PLUGINS_DIR:-$HOME/panel-3030/plugins}"
NAME=mgmusic
RESTART=0
for arg in "$@"; do
  case "$arg" in
    --restart) RESTART=1 ;;
    -h|--help) sed -n '2,14p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) echo "不认识的参数：$arg" >&2; exit 2 ;;
  esac
done

cd "$ROOT"
# 云盘联动离线自检覆盖同步、幂等、禁用与降级。
node scripts/check-link.mjs
node scripts/build-panelllrt.mjs

# 样式门禁按 cwd/plugins 扫描，因此在临时目录中还原插件布局后执行。
PANEL_REPO="${PANEL_REPO:-$ROOT/../../panel-llrt}"
GATE="$PANEL_REPO/scripts/check-plugin-style.mjs"
if [ -f "$GATE" ]; then
  TMP="$(mktemp -d)"
  mkdir -p "$TMP/plugins"
  cp -R "dist/panel-llrt/." "$TMP/plugins/"
  echo "→ 样式门禁（$GATE）"
  ( cd "$TMP" && node "$GATE" ) || { rm -rf "$TMP"; echo "❌ 样式门禁没过，没装" >&2; exit 1; }
  rm -rf "$TMP"
else
  echo "（跳过样式门禁：没找到 $GATE）"
fi

if [ ! -d "$DEST" ]; then
  echo "❌ 插件目录不存在：$DEST（面板装过吗？或者用 PANEL_PLUGINS_DIR 指定）" >&2
  exit 1
fi

echo "→ 装到 $DEST"
# 目录式安装要求主文件、清单与界面位于同一插件目录。
mkdir -p "${DEST:?}/$NAME"
cp "dist/panel-llrt/$NAME.js" "$DEST/$NAME/$NAME.js"
cp "dist/panel-llrt/$NAME.panel.json" "$DEST/$NAME/$NAME.panel.json"
rm -rf "${DEST:?}/$NAME/$NAME.webui"
cp -R "dist/panel-llrt/$NAME.webui" "$DEST/$NAME/$NAME.webui"

cmp "dist/panel-llrt/$NAME.js" "$DEST/$NAME/$NAME.js"
cmp "dist/panel-llrt/$NAME.panel.json" "$DEST/$NAME/$NAME.panel.json"
for f in index.html style.css app.js boot.js; do
  cmp "dist/panel-llrt/$NAME.webui/$f" "$DEST/$NAME/$NAME.webui/$f"
done
echo "✅ 6 个文件逐个 cmp 一致"

if [ "$RESTART" = 1 ]; then
  echo "→ 重启 launchd 服务（dev.panel）"
  launchctl kickstart -k "gui/$(id -u)/dev.panel"
  echo "✅ 已重启；看日志确认真加载了："
  echo "   sqlite3 \"$HOME/panel-3030/data/panel.db\" \"select message from logs where plugin='$NAME' order by id desc limit 1\""
else
  cat <<'TIP'

下一步（二选一让它生效）：
  · 面板界面 → 插件列表 → mgmusic 卡片 → 「重载」（只影响这一个插件）
  · 或重来一次带 --restart（重启整个面板服务）
TIP
fi
