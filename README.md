# mgmusic-plugin

`mgmusic-plugin` 是仓库与发布包名，面板插件 id 为 `mgmusic`。插件运行在 panel-llrt / LLRT 用户实例中，提供咪咕音乐金币中心的签到、评论、听歌补报与领奖能力。

## 功能

- `daily`：同步云盘账号，逐账号校验身份，执行 `login-access`、听歌补报、签到、评论、社区频道上报和领奖。
- 手动动作：签到、查询状态、补报一次 `song-duration`、评论一次。
- 移动云盘联动：只读云盘账号表，按账号身份同步；可单独禁用某条联动。
- 移动云盘授权登录：云盘不可用或联动被禁用时，可粘贴 `Authorization` 手动换取咪咕凭据。
- WebUI：账号管理、短信登录、云盘联动、任务执行、状态查询、高级设置与签名自检。

面板只注册 `daily` 一条计划任务，默认表达式为 `0 5 0,12,22 * * *`，预算 120 秒。默认时间由插件注册，实际执行时间与次数由面板计划决定；计划可修改、暂停、删除或手动触发，不保证固定频率。`sign`、`comment`、`report` 仅走 HTTP 路由，不占任务表。

## WebUI

页面分为账号、运行和设置三块。设置默认可见，低频选项位于「高级设置」，不依赖 URL 参数。

- 账号卡片展示脱敏手机号、uid、来源与补报目标；支持短信登录、改名、调整目标、签到、查询和删除。
- 「立即跑一次 daily」通过面板任务接口入队并轮询运行记录。插件 HTTP 请求预算为 30 秒，并与计划任务共用 busy 锁。
- uid、deviceid、ce 由登录与身份校验自动维护；配置页不要求手填。
- `readonly` 与 `app_import` 是废弃字段，读取时忽略，写回时移除。

页面主题由 `boot.js` 跟随面板：读取同源 localStorage 的 `panel-theme-v2`，并监听 `storage` 事件。iframe 是独立 document，必须在加载面板样式前同步设置主题。

## 移动云盘联动

### 数据来源与身份

每次同步或重换票都现读：

```text
<PANEL_DATA_DIR>/plugin-data/mcloud/shared.json
```

读取其中的 `mcloud.accounts`，不缓存、不写入云盘数据目录。路径按面板架构约定 derive 自插件数据目录的父目录。

身份匹配先使用 `mcloudId`，再按手机号认回没有 `mcloudId` 的旧账号，避免重复创建。已有账号且身份齐全时不发上游请求；重复同步只做认回。

### 禁用与删除

`link_disabled` 接受云盘账号 id 或手机号。禁用只跳过该账号的云盘联动：不新建、不更新、不重换票；已有咪咕账号及其任务不受影响。取消禁用后，下次同步恢复跟随。

删除联动账号时，插件将该账号的 `mcloudId` 与手机号一起写入 `link_disabled`，防止后续同步重建。恢复入口为 WebUI「云盘联动」清单、单账号设置开关，或：

```bash
node src/cli.mjs link off <id|手机号>
node src/cli.mjs link on <id|手机号>
```

删除必须调用 `POST /plugins/mgmusic/api/remove`，不能由前端修改本地数组后整份写配置，否则会跳过禁用联动步骤。

### 失败语义

- 身份校验失败时，使用该账号在云盘中的当前凭据重换票并重试一次。
- 不进行预防性换票。`TODO(待确认)`：票据重放与多会话叠加风险尚未验证。
- 云盘插件未安装、文件不可读或账号表损坏时，界面报告原因；短信账号继续可用，不修改任何账号。
- 文件缺失无法区分「云盘暂不可用」与「账号已被删除」，因此不能据此清空本地账号。

离线回归：`npm run check:link`，覆盖同步、幂等、禁用、删除后不重建与降级。

## 移动云盘授权登录

添加账号对话框的「手动兜底」折叠区接受 `Basic ...` 或解码后的 `pc:手机号:token`。该值只用于本次换票，不写入配置；成功后仅保存 `msisdn`、`uid`、`deviceid`、`ce`，来源标记为 `mcloud-auth`。

换票顺序：

1. 使用云盘 `Authorization` 请求统一认证，`toSourceId=012008`。
2. 临时票据加 `ANDT` 前缀，请求 `/user/h5/token-validate/v3.0?type=2&sourceId=220029`。
3. 使用返回的 `userId` 生成 `ce` 并保存账号。

失败或账号能力不足时显示上游错误，不保存不完整账号。

## macOS App 同步脚本

```bash
node scripts/sync-macos-account.mjs [输出路径]
```

脚本从本机咪咕 App 偏好设置读取 uid/msisdn，并复用已有 deviceid，生成 `app-account.json`；不写 passId/token。当前插件不自动导入该文件，脚本仅供旧版或外部工具使用。launchd 默认没有 App 容器读取权限，定时执行前需单独配置运行权限。

## 短信登录

1. 输入手机号并请求短信验证码。
2. 请求 passport 公钥，以 RSA PKCS#1 v1.5 加密手机号与验证码。
3. 通过 `/password/publickey`、`/login/dynamicpassword` 与 `/authn/dynamicpassword` 完成网页版登录。
4. 用手机号调用 `/v2.0/user/getMyPage.do` 获取真实 `userId`，生成 uid/msisdn/deviceid/ce 并保存。
5. 登录后执行一次 H5 查询，确认凭据可用。

`uid=0` 会被 H5 当作游客或其他账号，必须拒绝。每次身份校验都以 `getMyPage` 返回的 `userId` 为准；与配置不一致时，本轮不执行任何写操作。

发码限流按手机号分别计算。验证码仅用于确认号码归属；手机号、uid、ce 与 cookie 只能保存在插件数据目录。

## 配置

唯一用户配置：

```text
<PANEL_DATA_DIR>/plugin-data/mgmusic/config.json
```

文件为 UTF-8 JSON 对象，权限 `0600`。面板配置表单、WebUI 与 CLI 共用该文件；插件每次动作重新读取，不缓存配置。运行中间态与迁移数据存入 `state` 表。

- 面板表单：`PUT /api/plugins/mgmusic/config`，由面板原子写入并重载插件。
- WebUI：`POST /plugins/mgmusic/api/config`，插件先校验、备份，再以同目录临时文件原子替换。
- CLI 写操作：仅 `link off|on`，写前重新校验并创建 `.bak-cli-<时间戳>` 备份。

示例结构：

```json
{
  "schema_version": 1,
  "devices": [
    {
      "label": "account-1",
      "uid": "<H5 页 uid>",
      "deviceid": "<deviceid>",
      "msisdn": "<手机号>",
      "ce": "",
      "topup_min": 30,
      "cookie": "",
      "source": "sms"
    }
  ],
  "topup_min": 30,
  "report_ms": 60000,
  "timeout_ms": 15000,
  "task_interval": { "min_ms": 1000, "max_ms": 3000 },
  "cert": "",
  "tls": "",
  "comment": {
    "enabled": true,
    "song_id": "600929000006498997",
    "content": "好听",
    "resource_type": "2",
    "comment_info": "",
    "target_comment_id": "",
    "fk_token": "",
    "source": "app",
    "mode": "android",
    "body": null,
    "extra": {}
  }
}
```

| 字段 | 契约 |
|---|---|
| `schema_version` | 当前为 `1`，由插件补写 |
| `devices[].uid` / `deviceid` / `msisdn` | H5 身份字段；deviceid 必填 |
| `devices[].ce` | 可留空，由 deviceid + uid + msisdn 按 16 字节 ASCII 加法 Vigenère 生成 |
| `devices[].cookie` | 可空；H5 请求头使用 `mgAppH5CookieId` 与 `task-session-id`，以 `; ` 拼接 |
| `devices[].source` | 来源标记，如 `sms`、`mcloud-auth` |
| `topup_min` | 全局听歌补报目标，单位分钟，`0` 关闭；账号级优先 |
| `report_ms` | 手动补报时长，范围 1000–21600000 毫秒，默认 60000 |
| `timeout_ms` | 单次 HTTP 超时，范围 1000–60000 毫秒 |
| `task_interval` | 任务间随机等待，默认 1000–3000 毫秒；`max_ms=0` 关闭；超过 45 秒墙钟后不再等待 |
| `cert` | 空值使用内置证书 hex 前缀；覆盖时填完整 hex |
| `tls` | 空值使用 rustls；`native` 使用平台 TLS |
| `link_disabled` | 云盘联动禁用名单，接受账号 id 或手机号 |
| `comment.enabled` | 默认 `true`；`daily` 与手动评论共用 |
| `comment.song_id` | 歌曲 contentId |
| `comment.content` | 评论正文 |
| `comment.resource_type` | 默认 `2`；`2021` 可请求歌单评论但不计数 |
| `comment.comment_info` | 非空时覆盖 `content` |
| `comment.fk_token` | Android 头可空；iOS 头需要 App 生成值 |
| `comment.mode` | `android` 为默认；`ios` 需要额外 token；`h5` 上游返回 `870001` |
| `comment.body` | 非空对象直接作为请求体 |
| `comment.extra` | 合并到默认请求体的额外字段 |

### 旧 state 配置迁移

旧版将配置真值存放在 `mgmusic.config`。加载时执行一次幂等迁移：

1. 读取磁盘配置；坏 JSON 原样改名为 `config.json.bad-<时间戳>`。
2. 合并旧 state 与文件：标量以 state 为准，`comment` 与 `task_interval` 逐键合并；devices 按 ce、uid+msisdn、deviceid 去重；`link_disabled` 取并集。
3. 原文件先备份为 `.bak-migrate-<时间戳>`，再原子写入 `0600` 配置。
4. 旧 state 原文保存到只读键 `mgmusic.config.legacy`，删除旧配置键与 `seed_marker`，写入 `mgmusic.migration_v1`。

`mgmusic.login_pending` 不参与迁移。迁移失败只记录警告，不阻断加载；下次加载在标记未写入时重试。

文件 `schema_version` 高于插件支持版本时只读使用，不改写、不迁移，避免旧插件覆盖新格式。坏 JSON 在常规加载路径中不会被静默覆盖，需修复、移走或重新登录恢复。

## CLI

```bash
node src/cli.mjs status
node src/cli.mjs check
node src/cli.mjs paths
node src/cli.mjs link
node src/cli.mjs link off <key>
node src/cli.mjs link on <key>
node src/cli.mjs --help
node src/cli.mjs --version
node src/cli.mjs status --json
```

`status` 为默认命令；`check` 校验配置形状，失败退出码为 `1`；`paths` 打印候选路径；`link` 查看云盘账号与禁用状态。`bin` 名为 `mgmusic`。

配置候选按以下顺序选择第一个存在的文件：

```text
--config <path>
--data-dir <dir>/config.json
$MGMUSIC_CONFIG_PATH
$PANEL_DATA_DIR/plugin-data/mgmusic/config.json
~/panel-3030/data/plugin-data/mgmusic/config.json  （本机开发示例）
./data/config.json
```

显式 `--config`、`--data-dir` 或 `MGMUSIC_CONFIG_PATH` 不存在时直接报错，不回退到其他文件。`link off|on` 应避免与面板保存配置并行执行。

## 任务与协议契约

| 动作 | 入口 | 行为 |
|---|---|---|
| `daily` | 面板默认计划或「立即跑一次」 | 同步云盘后逐账号执行身份校验、login-access、补报、签到、评论、qsq 与领奖 |
| `sign` | WebUI 或 `POST api/sign` | 普通账号走 `/act-jbzx/sign`；新账号走 `/act-jbzx/new-user-receive`；无资格时按跳过处理 |
| `report` | WebUI 或 `POST api/report` | 上报一次 `song-duration` 并领取已达档位 |
| `comment` | WebUI 或 `POST api/comment` | 使用配置的 Android/iOS/H5 评论头；完成后跳过 |

- `songTime` 按 `ce` 记账，上报与领奖必须使用同一 `ce`。
- 领奖与查询不依赖 sign；`song-duration` 需要 V005 sign。
- `qsq` 为纯上报任务，上游窗口为每天 08:00 至次日 00:00，左闭右开；窗口外跳过。
- 上游已移除 `zyd-sign`、`noon-check`、`night-check`，继续上报会返回 `200013`，因此不在任务列表中。
- 签到不在通用任务列表中；状态接口返回 `isSign`、`signNum` 与七日奖励。
- 评论由 App 评论事件记账，不走 `task-report`。
- 任一账号或动作失败会使 `daily` 以失败结束；无账号时记录警告并跳过。
- daily 内部执行预算 100 秒，为面板 120 秒预算预留收尾时间；超预算时跳过剩余账号或动作。

## 评论协议

默认使用 Android V005 头：

```text
POST https://app.pd.nf.migu.cn/user/api/comment/add/v2.0
```

顶层评论请求体：

```json
{
  "source": "app",
  "userId": "<H5 uid>",
  "fkToken": "",
  "resourceId": "600929000006498997",
  "resourceType": "2",
  "commentInfo": "好听"
}
```

约束：

- host 为 `app.pd.nf.migu.cn`，不是 `app.c.nf.migu.cn`。
- `source` 固定为 `app`；顶层评论不发送 `logId`。
- Android 头使用内置 `mgSign(path + ce + ts + body)`，`fkToken` 可空。
- `resourceType=2` 表示歌曲；歌单评论可能成功但不计入任务。
- 回复评论才需要 `targetCommentId` / `mainCommentId`。
- 评论完成后跳过；默认由 daily 执行，WebUI 保留手动入口。

审计记录：

- 2026-11-05：确认 `uid=0` 的身份错配风险、App 评论请求结构及评论不走 `task-report`。
- 2026-11-06：Android V005 头与空 `fkToken` 评论成功，任务 1/1、音符增加 5；普通签到与新人签到路径分别验证。

## 日志与通知

`daily` 逐阶段记录账号数、身份校验、期初音符与任务数、每个动作及跳过原因、期末音符、完成数、领取数、动作数、跳过数、失败数和耗时。失败行走 error，正常结果走 info/success；面板运行记录与通知正文可读取这些日志。

通知由面板统一配置，插件不维护 webhook。插件不写任务摘要；任务表保留名称、计划、预算与状态，运行数字以日志和运行记录为准。WebUI 手动触发 daily 同样经过面板任务接口，因此遵循面板的通知配置。

## 文件结构

| 文件 | 作用 |
|---|---|
| `src/mgmusic.js` | LLRT / ESM 插件后端 |
| `src/webui/` | WebUI 源文件 |
| `mgmusic.panel.json` | 插件清单与配置表单真源 |
| `scripts/build-panelllrt.mjs` | 构建到 `dist/panel-llrt/` |
| `scripts/pack-panelllrt.mjs` | 生成发布 zip、sha256 与 SHA256SUMS |
| `scripts/zip.mjs` | 可复现 zip 封装 |
| `scripts/check-link.mjs` | 云盘联动离线回归 |
| `scripts/test-config.mjs` | 配置存储回归 |
| `scripts/check-cli.mjs` | CLI 冒烟测试 |
| `scripts/deploy-panel.sh` | 构建、样式门禁、目录式部署与逐文件校验 |
| `install.sh` | 安装构建产物并迁移旧插件 id 与数据目录 |
| `types/` | 由面板同步的宿主类型契约副本 |

旧版 QuickJS / `plugins/js/` 布局不再支持。LLRT 实现独立维护，不做构建期代码转换。

## 安装

macOS 安装版默认目录（本机示例）：

```text
PLUGINS_DIR     = ~/Library/Application Support/plugin-panel/plugins
PLUGIN_DATA_DIR = ~/Library/Application Support/plugin-panel/data/plugin-data
```

```bash
npm run build
./install.sh
```

手动安装：

```bash
npm run build
cp dist/panel-llrt/mgmusic.js "$PLUGINS_DIR/"
cp dist/panel-llrt/mgmusic.panel.json "$PLUGINS_DIR/"
rm -rf "$PLUGINS_DIR/mgmusic.webui"
cp -R dist/panel-llrt/mgmusic.webui "$PLUGINS_DIR/"
```

源码目录不能直接安装。安装后在面板插件页重载，或重启面板服务。首次运行会创建默认配置；账号通过 WebUI 短信登录或云盘联动添加。

### 旧 id 迁移

旧面板 id `mgmusic-plugin` 与更早的 `cmusic-plugin` 可被 `install.sh` 迁移：

- 旧后端与 UI 目录改名为 `.bak-rename`，避免重复加载。
- `plugin-data/mgmusic-plugin/` 迁到 `plugin-data/mgmusic/`；新目录存在时只补缺文件，不覆盖。
- 更早的 `cmusic-plugin/config.json` 仅在目标配置缺失时复制。

重装或重载不会删除插件数据。恢复账号应重新登录、同步或启用联动，不直接编辑运行时 JSON。

### 开发实例部署

```bash
npm run deploy:panel
PANEL_PLUGINS_DIR=/opt/panel/plugins npm run deploy:panel
bash scripts/deploy-panel.sh --restart
```

默认目标 `~/panel-3030/plugins` 是本机开发示例。部署使用目录式布局，并在临时目录中运行面板样式门禁；安装后逐个 `cmp` 校验主文件、清单与四个 WebUI 文件。`--restart` 会重启 launchd 服务 `dev.panel`。

## 构建、验证与发布

```bash
npm run check          # 敏感信息、类型、语法、CLI 与配置回归
npm run check:link     # 云盘联动离线回归
npm run typecheck
npm run build
npm run pack
```

发布资产名为 `mgmusic-plugin-<version>-panel<NN>.zip`，`NN` 由清单 `min_panel` 推导。当前清单要求面板 `0.8.3`，对应 `panel08`。zip 根目录平铺 `mgmusic.js`、`mgmusic.panel.json` 与 `mgmusic.webui/`，同目录生成 `.sha256` 与 `SHA256SUMS`。

必须从干净 worktree 或已发布 tag 打包。`scripts/zip.mjs` 固定 DOS 时间戳，同输入得到相同 sha256；脏工作树会改变包内容。

Release 工作流仅手动触发已有 tag。发布入口：

- [插件商城](https://github.com/asunajs/mgmusic-plugin)对应条目 `mgmusic`。
- [GitHub Releases](https://github.com/asunajs/mgmusic-plugin/releases)。

## 运行时边界

- 配置与凭据只写入 `<PANEL_DATA_DIR>/plugin-data/mgmusic/`，不写面板级配置、任务表、日志表、通知表或其他插件数据。
- 云盘联动仅只读 mcloud 账号表。
- 插件使用 ECMAScript、`panel:host` 与 LLRT 提供的 `node:` 子集；不得依赖 `fetch`、`URL`、`TextEncoder` 或 `crypto` 全局。
- 请求统一发送 `Accept-Encoding: identity`；上游仍返回 gzip 时明确报错，不静默解码。
- 面板能力要求以清单 `min_panel` 为准，当前为 `0.8.3`。
