# Telegram Bot API 调研与服务接入指南

> 调研来源：Telegram 官方文档（2027-01 核对）：
> - Bot API 手册：https://core.telegram.org/bots/api 与 https://core.telegram.org/bots/api.md
> - 官方 FAQ（更新确认、广播限速）：https://core.telegram.org/bots/faq
> - Deep Linking / Bot Features：https://core.telegram.org/bots/features#deep-linking
> - 更新日志：https://core.telegram.org/bots/api-changelog

## 1. 核心结论摘要

1. **接口形式**：HTTP/HTTPS 接口，地址 `https://api.telegram.org/bot<token>/<METHOD>`，方法名不区分大小写；支持 GET / POST，本服务统一使用 `application/json` POST（上传文件才需要 multipart/form-data）。响应恒为 `{ ok, result?, error_code?, description?, parameters? }`。
2. **接收更新二选一**：`getUpdates`（长轮询）与 `setWebhook`（Webhook）**互斥**。设置了 outgoing webhook 时 `getUpdates` 不工作；切换到轮询前必须先调用 `deleteWebhook`（本服务启动时自动调用，避免 409 Conflict）。
3. **offset 确认机制**：`offset` 表示「希望返回的第一条更新 ID」。调用 `getUpdates` 且传入 `offset > update_id`（即 `offset = 已处理最大 update_id + 1`）时，对应更新才被服务器确认并移除。未传新 offset 会反复拿到旧更新。服务器最多保留未接收更新 **24 小时**。
4. **update 字段**：每个 `Update` 最多只有 1 个主要可选字段非空。本服务订阅 `allowed_updates = ["message", "channel_post", "callback_query"]`：`message` 私聊/群消息，`channel_post` 频道新帖，`callback_query` 内联按钮点击。
5. **深链参数严格白名单**：`https://t.me/<bot_username>?start=<payload>` 中 `<payload>` 最长 **64 字符**，只允许 `A-Z a-z 0-9 _ -`。用户点击后 Bot 收到文本 `/start <payload>`（群聊 `?startgroup=<payload>` 收到 `/start@<bot> <payload>`）。本服务约定：`g_<appid>`（订阅某游戏）、`free`（开免费提醒）、`low`（开史低提醒）、`help`（帮助）。
6. **长度与转义硬限制**：
   - `sendMessage.text`：**1–4096** 字符（实体解析后计）。
   - `sendPhoto.caption`：**0–1024** 字符。
   - `InlineKeyboardButton.callback_data`：**1–64 字节（UTF-8 字节而非字符数！）**。
   - HTML `parse_mode`：只支持白名单标签（`<b>/<strong>`、`<i>/<em>`、`<u>/<ins>`、`<s>/<strike>/<del>`、`<tg-spoiler>`、`<a href>`、`<code>`、`<pre>`、`<blockquote>` 等）。标签外的 `&` `<` `>` 以及 `href` 内的 `"` 必须转义为 `&amp;` `&lt;` `&gt;` `&quot;`。不转义会直接返回 `400 Bad Request: can't parse entities`。
   - 机器人命令：`BotCommand.command` 1–32 字符（小写字母、数字、下划线），`description` 1–256 字符，每个 scope 最多 100 条命令。
7. **频道推送权限**：Bot 要往公开频道发消息，必须**先把 Bot 加入该频道并提升为管理员（Administrator），且开启「Post Messages / 发送消息」权限**。频道 `chat.id` 通常是 `-100` 开头的负数（如 `-1001234567890`）。只要 Bot 是频道成员/管理员，就能收到 `channel_post` 更新（官方 FAQ 明确「All bots ... will receive all messages from channels where they are a member」）。

## 2. 关键 API 速查表

| 方法 | 关键参数 | 说明 / 本服务用法 |
|---|---|---|
| `getMe` | 无 | 启动验证 Token 并拿到 `bot.username`（用于拼深链和识别 `/cmd@bot`） |
| `deleteWebhook` | `drop_pending_updates?` | 启动时清除 webhook，避免与 `getUpdates` 冲突触发 409 |
| `setMyCommands` | `commands: BotCommand[]`, `scope?`, `language_code?` | 注册中文命令菜单；scope 匹配优先级为「具体 chat > 私聊/群管理员/群默认 > default」 |
| `getUpdates` | `offset`, `limit` (1–100, 默认 100), `timeout`（秒）, `allowed_updates` | `timeout=25` 长轮询；`allowed_updates` 服务端会记忆，不传沿用上次，显式传最稳妥 |
| `sendMessage` | `chat_id`, `text` (≤4096), `parse_mode`, `reply_markup`, `disable_web_page_preview` | 摘要/命令回复主力；超过 4000 字符本服务主动分段发送 |
| `sendPhoto` | `chat_id`, `photo`（URL/file_id/文件）, `caption` (≤1024), `parse_mode`, `reply_markup` | `/deals` 封面图卡片；URL 图床被 Telegram 拒抓时自动降级 `sendMessage` |
| `answerCallbackQuery` | `callback_query_id`, `text?`, `show_alert?` | 每次收到 `callback_query` 都应尽快调用，否则客户端按钮一直转圈 |
| `getChat` | `chat_id`（整数或 `@channelusername`） | 可用于校验公开频道 username 对应的数字 `chat_id`（`@name` 也可直接当发送目标） |

## 3. 速率限制与队列策略

官方 FAQ「Broadcasting to Users」给出的免费额度基线：

| 场景 | 官方建议上限 | 本服务策略 |
|---|---|---|
| 同一单聊（private chat） | 避免超过 **1 条/秒**（短时突发后易 429） | 同一 `chat_id` 发送起始时间间隔 **≥ 1000ms** |
| 群聊（group/supergroup） | 不超过 **20 条/分钟** | 命中结果合并为**聚合摘要消息**（每 8 款一条），而非逐款刷屏 |
| 全局限流 / 群发广播 | 默认约 **30 条/秒** | 全局串行发送队列，相邻请求间隔 **≥ 35ms**（理论峰值 ≤ 28.5 条/秒，留出安全余量） |

补充说明：

- **Paid Broadcasts**：BotFather 开启付费广播后可突破免费 ~30 msg/s（官方文档当前说明最高可达 1000 msg/s，超出免费额度的部分按 Stars 计费，且对余额与月活有门槛要求；具体数值以 BotFather 当前提示为准）。本服务**不启用付费广播**，按免费速率排队即可。
- **429 处理**：触发限流返回 HTTP 429，响应体 `parameters.retry_after`（单位秒）。本服务读取该值 `sleep(retry_after * 1000 + 20ms)` 后自动重试（默认最多重试 3 次），绝不忽略 `retry_after` 硬冲。
- **409 处理**：出现 `409 Conflict: terminated by other getUpdates request` 说明同一个 Token 有另一个实例在跑（或旧实例未退干净）。本服务打印明确中文告警并 **30 秒退避**重试，不疯狂重连；部署时确保全机只有一个生产 Bot 实例。
- **聚合与去重**：一个轮询周期命中多款游戏时合并成摘要（每组最多 8 款、总长控制在 4000 字符内），并按「同一目标 + 同一 appid 同价 24h 不重复、更便宜立即再推」去重，从源头减少消息量。

## 4. 从 @BotFather 创建 Bot（完整步骤）

1. 在 Telegram 搜索官方验证账号 **[@BotFather](https://t.me/BotFather)**（有蓝色官方认证勾，谨防高仿）。
2. 发送 `/newbot`。
3. 按提示输入 **Bot 名称（Name）**：可随时改，例如 `SteamPlus 降价提醒`。
4. 按提示输入 **用户名（Username）**：5–32 位，仅含拉丁字母、数字、下划线，**必须以 `bot` 结尾**（例如 `steamplus_price_alert_bot`）。用户名全局唯一且创建后不可改，被占用就换一个。
5. 创建成功后 BotFather 返回 Token，形如 `123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw`。**这是完整密钥，等同于密码，不要发到群里或提交进 Git。**
6. （可选）在 BotFather 发送 `/setprivacy` -> 选择你的 Bot -> 选 `Disable`：只有在 Bot 被拉进普通群且希望它看到所有群成员非命令消息时才需要；只用 `/subscribe` 等命令或拉进**频道**不需要关隐私模式。
7. （可选）用 `/mybots` -> 选 Bot -> `Edit Bot` 设置头像与简介；命令菜单无需手动维护，本服务启动时会自动调 `setMyCommands`。

## 5. 创建公开订阅频道并绑定本 Bot

### 方式 A：让 Bot 自动绑定（推荐）

1. Telegram 客户端：「新建频道」-> 频道类型选 **公开频道（Public Channel）** -> 设置公开链接用户名如 `@mysteamdeals`。
2. 进入频道资料页 -> **管理员（Administrators）** -> 添加管理员 -> 搜索你的 Bot 用户名并添加。
3. 确认勾选 **「发送消息 / Post Messages」** 权限（通常默认勾选，部分客户端需展开「剩余权限」确认）。
4. 在频道里以**非匿名管理员身份**（发送者显示为本人名字而非频道名）发送一条消息：
   ```
   /bindchannel
   ```
   或指定最高价与最低折扣：`/bindchannel 100 70`（额外补充现价 ≤¥100 的游戏，最低折扣阈值 70%）。
   如需查询频道数字 `chat_id`，发送 `/getid` 或 `/id`。
5. 想解绑在频道内发送 `/unbindchannel`。绑定记录持久化在 `data/state.json`，重启不丢。

> **注意匿名管理员陷阱**：如果频道开启了「剩余权限 -> 匿名管理员 / Remain Anonymous」，消息发送者会显示为 Telegram 系统匿名身份（其他 Bot），Telegram Bot API 通常不会把其他 Bot 的消息推给本 Bot，导致 `/bindchannel` 收不到。解决方法：临时关闭匿名管理员后发送 `/bindchannel`，发送成功后会收到绑定回执（绑定与匿名发帖互不影响，之后可再开回匿名）；或者直接用方式 B 静态配置数字 `chat_id`。

### 方式 B：环境变量静态配置 `chat_id`

1. 获取频道 `chat_id` 的可靠办法：
   - 用方式 A 临时关匿名发 `/getid`；或
   - 在 Telegram 中把频道里任意一条帖子「转发（Forward）」给 [@RawDataBot](https://t.me/RawDataBot) 或 [@getmyid_bot](https://t.me/getmyid_bot)，读取返回 JSON 中的 `forward_origin.chat.id`（形如 `-1001234567890`）。
2. 在 `.env` 写入（可多个逗号分隔，也支持 `@公开频道用户名`）：
   ```dotenv
   TELEGRAM_CHANNEL_IDS=-1001234567890
   CHANNEL_BROADCAST_MIN_DISCOUNT=50
   ```
3. 重启服务后自动生效。

频道收到的是**精选促销广播**：默认最低折扣 50%（`CHANNEL_BROADCAST_MIN_DISCOUNT` 可调），只推真正在促销的游戏，绝不推送常驻 F2P；同一频道对同一游戏有长冷却，不会每半小时重复发同样几款游戏。

## 6. 本服务如何启用 Telegram

本机生产环境路径与命令：

1. 编辑 `C:\ProgramData\svc-code\steam-price-alert\.env`，填入：
   ```dotenv
   TELEGRAM_BOT_TOKEN=123456789:你的真实Token
   # 可选（不配也能私聊用 /bindchannel 绑定频道）：
   # TELEGRAM_CHANNEL_IDS=-1001234567890
   ```
2. 重启守护进程（先停再拉起，supervisor 会自动托管新子进程）：
   ```powershell
   $d = 'C:\ProgramData\svc-code\gamevault\millennium-plugins\gamevault-update-server\serve-daemon.js'
   & node $d --stop --name=price-alert --port=19012 --server-js=C:\ProgramData\svc-code\steam-price-alert\src\index.mjs
   & node $d --name=price-alert --server-js=C:\ProgramData\svc-code\steam-price-alert\src\index.mjs --host=127.0.0.1 --port=19012 --dir=C:\ProgramData\svc-code\steam-price-alert --supervisor-log=C:\ProgramData\hub-runtime\logs\price-alert-supervisor.log --server-log=C:\ProgramData\hub-runtime\logs\price-alert-serve.log
   ```
   （详见 README「本机部署」章节；也可直接结束 `C:\sqlite-data\run\price-alert.pid` 对应子进程 PID，supervisor 会在数秒内自动拉起读取新 `.env` 的子进程——因为 `.env` 由服务自身在启动时读取，这是最简单的重载方式。）
3. 验证：
   - `curl http://127.0.0.1:19012/health` 中 `telegram.configured` 变为 `true`，`telegram.running` 变为 `true`，并显示 `telegram.username`。
   - 在 Telegram 私聊你的 Bot 发送 `/start`，或打开 `https://t.me/<你的Bot用户名>?start=g_550` 一键订阅《求生之路 2》。

### Linux systemd / Docker 环境启用

- systemd：修改 `/opt/steam-price-alert/.env` 后执行 `sudo systemctl restart steam-price-alert`。
- Docker Compose：修改项目目录 `.env` 后执行 `docker compose up -d --force-recreate`。
