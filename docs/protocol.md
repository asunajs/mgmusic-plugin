# 协议与契约

本文记录插件与上游之间的请求结构、身份字段和登录链路。供排障与开发使用，普通用户无需阅读。

## H5 身份字段

账号身份由 `uid`、`msisdn`、`deviceid` 与 `ce` 组成：

- `uid` / `deviceid` / `msisdn` 由登录或身份校验自动维护，不要求手填。
- `ce` 由 deviceid + uid + msisdn 按 16 字节 ASCII 加法 Vigenère 生成。
- `songTime` 按 `ce` 记账，上报与领奖必须使用同一 `ce`。
- `uid=0` 会被 H5 当作游客或其他账号，必须拒绝。每次身份校验都以 `getMyPage` 返回的 `userId` 为准；与配置不一致时，本轮不执行任何写操作。

## 短信登录协议

1. 输入手机号并请求短信验证码。
2. 请求 passport 公钥，以 RSA PKCS#1 v1.5 加密手机号与验证码。
3. 通过 `/password/publickey`、`/login/dynamicpassword` 与 `/authn/dynamicpassword` 完成网页版登录。
4. 用手机号调用 `/v2.0/user/getMyPage.do` 获取真实 `userId`，生成 uid/msisdn/deviceid/ce 并保存。
5. 登录后执行一次 H5 查询，确认凭据可用。

发码限流按手机号分别计算。验证码仅用于确认号码归属；手机号、uid、ce 与 cookie 只能保存在插件数据目录。

## 云盘授权登录协议

添加账号对话框的「手动兜底」接受 `Basic ...` 或解码后的 `pc:手机号:token`。该值只用于本次换票，不写入配置；成功后仅保存 `msisdn`、`uid`、`deviceid`、`ce`，来源标记为 `mcloud-auth`。

换票顺序：

1. 使用云盘 `Authorization` 请求统一认证，`toSourceId=012008`。
2. 临时票据加 `ANDT` 前缀，请求 `/user/h5/token-validate/v3.0?type=2&sourceId=220029`。
3. 使用返回的 `userId` 生成 `ce` 并保存账号。

失败或账号能力不足时显示上游错误，不保存不完整账号。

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

## 任务契约

| 动作 | 入口 | 行为 |
|---|---|---|
| `daily` | 面板默认计划或「立即跑一次」 | 同步云盘后逐账号执行身份校验、login-access、补报、签到、评论、qsq 与领奖 |
| `sign` | WebUI 或 `POST api/sign` | 普通账号走 `/act-jbzx/sign`；新账号走 `/act-jbzx/new-user-receive`；无资格时按跳过处理 |
| `report` | WebUI 或 `POST api/report` | 上报一次 `song-duration` 并领取已达档位 |
| `comment` | WebUI 或 `POST api/comment` | 使用配置的 Android/iOS/H5 评论头；完成后跳过 |

- 领奖与查询不依赖 sign；`song-duration` 需要 V005 sign。
- `qsq` 为纯上报任务，上游窗口为每天 08:00 至次日 00:00，左闭右开；窗口外跳过。该时间由上游决定。
- 上游已移除 `zyd-sign`、`noon-check`、`night-check`，继续上报会返回 `200013`，因此不在任务列表中。
- 签到不在通用任务列表中；状态接口返回 `isSign`、`signNum` 与七日奖励。
- 评论由 App 评论事件记账，不走 `task-report`。
- 任一账号或动作失败会使 `daily` 以失败结束；无账号时记录警告并跳过。
- daily 内部执行预算 100 秒，为面板 120 秒预算预留收尾时间；超预算时跳过剩余账号或动作。
- 面板只注册 `daily` 一条计划任务，默认表达式为 `0 5 0,12,22 * * *`，预算 120 秒。默认时间由插件注册，实际执行时间与次数由面板计划决定；计划可修改、暂停、删除或手动触发，不保证固定频率。`sign`、`comment`、`report` 仅走 HTTP 路由，不占任务表。
