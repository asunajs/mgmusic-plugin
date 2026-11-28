# AGENTS.md — mgmusic-plugin

本仓是独立 Git 仓库，通用规则见 [`../AGENTS.md`](../AGENTS.md)。安装、配置与发布说明见 `README.md`。

## 验证

```bash
npm run check    # 手机号门禁 + 类型契约 + typecheck + 发布工作流 + CLI/配置自检
npm run build
```

发布工作流必须调用 `package.json` 中已定义的脚本，安装包按清单推导的 `dist/*-panel*.zip` 选择；
`scripts/check-release-workflow.mjs` 守着这两条。

## 存储与边界

- 用户配置只有一份：`<PANEL_DATA_DIR>/plugin-data/mgmusic/config.json`（0600，已 gitignore）。
- 跨仓只读契约：`<PANEL_DATA_DIR>/plugin-data/mcloud/shared.json` 的 `mcloud.accounts`，只读，不写云盘数据目录。
- 运行时凭据与进度进 state，不写回 `config.json`。

## 手机号与凭据边界

判据只有一条：**这个字符串会不会随公开仓库一起被别人看到**。

- **属于泄漏**：源码、注释、文档、测试夹具、mock 数据、截图、提交信息里写死的可识别号码或凭据。
  样例只能用 `scripts/check-phone-leak.mjs` 的 `ALLOW` 占位号。
- **不属于泄漏**：WebUI 动态渲染的账号、日志与运行记录里按用户自己配置输出的账号、变量名与占位符。
  这些是产品功能，数据在用户自己的实例里，不得为了"看起来脱敏"去改运行时输出。

不得一刀切。多账号用例用两个占位号加非号码标识区分，不要为了过门禁把账号压成同号。

## 发布

tag 使用 `v<version>`；版本在 `package.json` 与清单中保持一致。Release 资产名由清单推导，不写死。
