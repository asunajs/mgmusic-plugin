# mgmusic-plugin

咪咕音乐金币中心面板插件：面板 id `mgmusic`，版本 `0.8.1`，最低面板版本 `0.8.3`。

## 能做什么

- **daily**：同步云盘账号，逐账号校验身份，执行签到、评论、听歌时长上报与领奖。面板只注册这一条计划任务，默认表达式 `0 5 0,12,22 * * *`，预算 120 秒。计划可修改、暂停、删除或手动触发，实际执行时间与次数由面板决定，不保证固定频率。
- **手动动作**：签到（`sign`）、听歌补报（`report`）、评论一次（`comment`），均通过插件 WebUI 或 HTTP 路由执行，不占任务表。
- **云盘联动**：只读移动云盘账号表，按账号身份同步；可单独禁用某条联动。
- **账号管理**：WebUI 提供短信登录、云盘联动、手动兜底登录、改名、删除与状态查询；uid、deviceid、ce 由登录自动维护。

插件运行在用户的面板实例中，配置与凭据只写入自己的 `plugin-data/mgmusic/`。面板能力要求以清单 `min_panel` 为准；当前面板能力（`node:fs`、`node:crypto` 子集、`CompressionStream` 等）由面板仓 `scripts/panel-capabilities.mjs` 统一定义。

## 安装

面板插件页搜索 `mgmusic` 安装，或把发布包中的 `mgmusic.js`、`mgmusic.panel.json` 与 `mgmusic.webui/` 放到面板插件目录后在插件页重载。源码目录不能直接安装；安装后重载插件页或重启面板服务。首次运行会创建默认配置，账号通过下述登录方式添加。

macOS 安装版的默认目录（本机示例，可通过环境变量覆盖）：

```text
PLUGINS_DIR     = ~/Library/Application Support/plugin-panel/plugins
PLUGIN_DATA_DIR = ~/Library/Application Support/plugin-panel/data/plugin-data
```

CLI 一行调用（与面板共用配置）：

```bash
node src/cli.mjs status
```

更细的安装路径、开发实例部署与发布资产见 [运维与开发参考](docs/operations.md)。

## 登录

三种方式任选其一，账号之间完全隔离：

- **短信登录**：在 WebUI 输入手机号并接收验证码，登录后自动建立 H5 身份。验证码仅用于确认号码归属，发码限流按手机号分别计算。
- **云盘联动**：安装移动云盘插件并登录，本插件只读其账号表并按身份同步；可单独禁用某条联动。云盘不可用时短信账号继续可用。
- **手动兜底**：云盘不可用或联动被禁用时，在「添加账号」对话框粘贴云盘 `Authorization` 换取咪咕凭据；该值只用于本次换票，不写入配置。

登录后会自动校验 H5 身份：`uid=0` 会被拒绝，身份不一致时本轮不执行任何写操作。短信与云盘授权的完整协议见 [协议与契约](docs/protocol.md)。

## 日常与动作

- **自动**：面板按计划触发 `daily`，逐账号完成身份校验、签到、评论、补报、qsq 上报与领奖。qsq 上报窗口为每天 08:00 至次日 00:00，由上游决定；窗口外跳过。任一账号或动作失败会使本次 daily 以失败结束；无账号时记录警告并跳过。
- **手动**：WebUI 账号卡片提供单账号签到、状态查询、补报一次、评论一次；也可通过 `POST /plugins/mgmusic/api/sign`、`/report`、`/comment` 触发。
- **云盘联动**：WebUI「云盘联动」清单里可禁用或恢复单个账号；CLI 对应 `link off|on`。删除联动账号时，插件会把该账号的云盘 id 与手机号记入禁用名单，防止后续同步重建。

`daily` 逐阶段记录账号数、身份校验、期初音符与任务数、每个动作及跳过原因、期末音符与耗时。失败行走 error，正常结果走 info/success；通知由面板统一配置，插件不维护 webhook。

### 各动作说明

- **签到**：普通账号走 `/act-jbzx/sign`，新账号走新人礼包路径；无资格时按跳过处理。签到状态由接口返回，不根据当前时钟推断。
- **听歌补报**：按配置的分钟数上报 `song-duration` 并领取已达档位；上报与领奖使用同一 `ce` 记账。
- **评论**：使用配置的 Android/iOS/H5 评论头；完成后跳过，由 App 评论事件记账，不走 `task-report`。
- **qsq**：纯上报任务，上游窗口之外不执行。

## WebUI

插件页面分为账号、运行和设置三块。设置默认可见，低频选项位于「高级设置」，不依赖 URL 参数。

- 账号卡片展示脱敏手机号、uid、来源与补报目标；支持短信登录、改名、调整目标、签到、查询和删除。
- 「立即跑一次 daily」通过面板任务接口入队并轮询运行记录；插件 HTTP 请求预算 30 秒，并与计划任务共用 busy 锁。
- 页面主题由 `boot.js` 跟随面板：读取同源 localStorage 的 `panel-theme-v2`，并监听 `storage` 事件。
- uid、deviceid、ce 由登录与身份校验自动维护；配置页不要求手填。

## 账号与数据

- 用户配置只有一份：`<PANEL_DATA_DIR>/plugin-data/mgmusic/config.json`，权限 `0600`，面板表单、WebUI 与 CLI 共用；插件每次动作重新读取，不缓存配置。
- 每个账号独立运行、完全隔离：凭据、设备、进度与缓存按账号键分区，不借用其他账号的凭据，不使用 `accounts[0]` 兜底。
- 凭据与运行中间态存入 state，不写回 `config.json`。云盘联动只读 `<PANEL_DATA_DIR>/plugin-data/mcloud/shared.json`，不写云盘数据目录。
- `readonly` 与 `app_import` 是废弃字段，读取时忽略，写回时移除。
- 恢复路径：账号异常时重新登录、重新同步云盘或启用联动；不要直接编辑运行时 JSON。

## 隐私边界

- 手机号、uid、ce 与 cookie 只保存在用户自己的 `<PANEL_DATA_DIR>/plugin-data/mgmusic/`，不写入仓库，不提交到 Git。
- 文档与示例里只能出现合成号（如 `13800013800` / `19900000000`）或 `<手机号>` 占位，不写真实号码、真实路径或凭据。
- WebUI 动态显示的账号、日志与运行记录里按用户配置输出的账号属于产品功能，不是泄漏。
- 隐私口径与门禁见 [AGENTS.md](AGENTS.md) 与 `scripts/check-phone-leak.mjs`。

## 注意事项

- 上游可能临时调整接口或返回额外校验；插件如实显示上游原话，不承诺某个账号一定不会出现验证码或滑块。
- 请求统一发送 `Accept-Encoding: identity`；上游仍返回 gzip 时明确报错，不静默解码。
- 短命票自动续期，不提供手动「续期」按钮；需要排查时只能做「自检 / 看登录态」（诊断入口）。
- 重装或重载插件不会删除插件数据；账号恢复走重新登录、同步或启用联动，不手工改 JSON。

## 开发者

```bash
npm run check    # 手机号门禁 + 类型契约 + typecheck + 发布工作流 + CLI/配置自检
npm run build    # 构建 LLRT 产物到 dist/panel-llrt/
```

仓库约定、账号隔离、短命票续期与写入边界见 [AGENTS.md](AGENTS.md)。其余主题按需查阅：

- [配置字段参考](docs/config-reference.md) — 字段表、JSON 示例与云盘联动细节
- [协议与契约](docs/protocol.md) — H5 身份、短信登录、云盘授权、评论协议与任务契约
- [历史迁移说明](docs/migration.md) — 旧 state 配置与旧 id 迁移（历史，不是用户必读）
- [运维与开发参考](docs/operations.md) — 文件结构、CLI 全部命令、构建发布与审计记录