# 运维与开发参考

本文汇总文件结构、CLI 全部命令、构建验证与审计记录。面向需要排障或二次开发的读者。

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

## CLI 全部命令

```bash
node src/cli.mjs status           # 账号 / 云盘联动开关 / 关键参数（默认命令）
node src/cli.mjs check            # 校验配置形状；有问题退出码 1
node src/cli.mjs paths            # 打印配置解析顺序与最终选中的文件
node src/cli.mjs link             # 云盘联动清单（每个云盘账号跟不跟着同步）
node src/cli.mjs link off <key>   # 禁用某个云盘账号的联动
node src/cli.mjs link on  <key>   # 恢复联动
node src/cli.mjs --help
node src/cli.mjs --version
node src/cli.mjs status --json    # 机器可读输出
```

`bin` 名为 `mgmusic`。配置候选按以下顺序选择第一个存在的文件：

```text
--config <path>
--data-dir <dir>/config.json
$MGMUSIC_CONFIG_PATH
$PANEL_DATA_DIR/plugin-data/mgmusic/config.json
~/panel-3030/data/plugin-data/mgmusic/config.json  （本机开发示例）
./data/config.json
```

显式 `--config`、`--data-dir` 或 `MGMUSIC_CONFIG_PATH` 不存在时直接报错，不回退到其他文件。`link off|on` 应避免与面板保存配置并行执行。

退出码：`0` 正常 · `1` 配置有问题 · `2` 用法错误 · `3` 找不到配置。

## 构建与验证

```bash
npm run check          # 敏感信息、类型、语法、CLI 与配置回归
npm run check:link     # 云盘联动离线回归
npm run typecheck
npm run build
npm run pack
```

发布资产名为 `mgmusic-plugin-<version>-panel<NN>.zip`，`NN` 由清单 `min_panel` 推导。zip 根目录平铺 `mgmusic.js`、`mgmusic.panel.json` 与 `mgmusic.webui/`，同目录生成 `.sha256` 与 `SHA256SUMS`。

必须从干净 worktree 或已发布 tag 打包。`scripts/zip.mjs` 固定 DOS 时间戳，同输入得到相同 sha256；脏工作树会改变包内容。

Release 工作流仅手动触发已有 tag。发布入口：

- [GitHub Releases](https://github.com/asunajs/mgmusic-plugin/releases)。
- 插件商城对应条目 `mgmusic`。

## 开发实例部署

```bash
npm run deploy:panel
PANEL_PLUGINS_DIR=/opt/panel/plugins npm run deploy:panel
bash scripts/deploy-panel.sh --restart
```

默认目标 `~/panel-3030/plugins` 是本机开发示例。部署使用目录式布局，并在临时目录中运行面板样式门禁；安装后逐个 `cmp` 校验主文件、清单与四个 WebUI 文件。`--restart` 会重启 launchd 服务 `dev.panel`。

## macOS App 同步脚本

```bash
node scripts/sync-macos-account.mjs [输出路径]
```

脚本从本机咪咕 App 偏好设置读取 uid/msisdn，并复用已有 deviceid，生成 `app-account.json`；不写 passId/token。当前插件不自动导入该文件，脚本仅供旧版或外部工具使用。launchd 默认没有 App 容器读取权限，定时执行前需单独配置运行权限。

## 日志与通知

`daily` 逐阶段记录账号数、身份校验、期初音符与任务数、每个动作及跳过原因、期末音符、完成数、领取数、动作数、跳过数、失败数和耗时。失败行走 error，正常结果走 info/success；面板运行记录与通知正文可读取这些日志。

通知由面板统一配置，插件不维护 webhook。插件不写任务摘要；任务表保留名称、计划、预算与状态，运行数字以日志和运行记录为准。WebUI 手动触发 daily 同样经过面板任务接口，因此遵循面板的通知配置。

## 审计记录

- 确认 `uid=0` 的身份错配风险、App 评论请求结构及评论不走 `task-report`。
- Android V005 头与空 `fkToken` 评论成功，任务 1/1；普通签到与新人签到路径分别验证。
