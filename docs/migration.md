# 历史迁移说明

> 本文只记录旧版本的历史迁移逻辑。当前版本为 `0.8.1`，这些步骤不是用户必读；只在排查非常老的实例时使用。

## 旧 state 配置迁移

旧版将配置真值存放在 `mgmusic.config`。加载时执行一次幂等迁移：

1. 读取磁盘配置；坏 JSON 原样改名为 `config.json.bad-<时间戳>`。
2. 合并旧 state 与文件：标量以 state 为准，`comment` 与 `task_interval` 逐键合并；devices 按 ce、uid+msisdn、deviceid 去重；`link_disabled` 取并集。
3. 原文件先备份为 `.bak-migrate-<时间戳>`，再原子写入 `0600` 配置。
4. 旧 state 原文保存到只读键 `mgmusic.config.legacy`，删除旧配置键与 `seed_marker`，写入 `mgmusic.migration_v1`。

`mgmusic.login_pending` 不参与迁移。迁移失败只记录警告，不阻断加载；下次加载在标记未写入时重试。

文件 `schema_version` 高于插件支持版本时只读使用，不改写、不迁移，避免旧插件覆盖新格式。坏 JSON 在常规加载路径中不会被静默覆盖，需修复、移走或重新登录恢复。

## 旧 id 迁移

旧面板 id `mgmusic-plugin` 与更早的 `cmusic-plugin` 可被 `install.sh` 迁移：

- 旧后端与 UI 目录改名为 `.bak-rename`，避免重复加载。
- `plugin-data/mgmusic-plugin/` 迁到 `plugin-data/mgmusic/`；新目录存在时只补缺文件，不覆盖。
- 更早的 `cmusic-plugin/config.json` 仅在目标配置缺失时复制。

重装或重载不会删除插件数据。恢复账号应重新登录、同步或启用联动，不直接编辑运行时 JSON。
