# 配置字段参考

用户配置只有一份：`<PANEL_DATA_DIR>/plugin-data/mgmusic/config.json`，UTF-8 JSON 对象，权限 `0600`。面板配置表单、插件 WebUI 与 CLI 共用该文件；插件每次动作重新读取，不缓存配置。运行中间态存入 state，不写回此文件。

写入路径：

- 面板表单：`PUT /api/plugins/mgmusic/config`，由面板原子写入并重载插件。
- WebUI：`POST /plugins/mgmusic/api/config`，插件先校验、备份，再以同目录临时文件原子替换。
- CLI 写操作：仅 `link off|on`，写前重新校验并创建 `.bak-cli-<时间戳>` 备份。

## JSON 示例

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

## 字段表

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

## 云盘联动与禁用

- 每次同步或重换票都现读 `<PANEL_DATA_DIR>/plugin-data/mcloud/shared.json` 中的 `mcloud.accounts`，不缓存、不写入云盘数据目录。
- 身份匹配先使用 `mcloudId`，再按手机号认回没有 `mcloudId` 的旧账号，避免重复创建。
- `link_disabled` 接受云盘账号 id 或手机号；禁用只跳过该账号的云盘联动，已有咪咕账号及其任务不受影响。
- 删除联动账号时，插件将该账号的 `mcloudId` 与手机号一起写入 `link_disabled`，防止后续同步重建。
- 身份校验失败时，使用该账号在云盘中的当前凭据重换票并重试一次；不进行预防性换票。
- 云盘插件未安装、文件不可读或账号表损坏时，界面报告原因；短信账号继续可用，不修改任何账号。
- 文件缺失无法区分「云盘暂不可用」与「账号已被删除」，不据此清空本地账号。

离线回归：`npm run check:link`，覆盖同步、幂等、禁用、删除后不重建与降级。
