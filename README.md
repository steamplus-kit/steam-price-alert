# SteamPlus Price Alert · Steam 促销 / 降价订阅推送 Bot

[![CI](https://github.com/steamplus-kit/steam-price-alert/actions/workflows/ci.yml/badge.svg)](https://github.com/steamplus-kit/steam-price-alert/actions/workflows/ci.yml)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

基于 **SteamLive** 数据源的 Steam 促销 / 降价 / 限时免费 / 史低 / Steam 愿望单订阅推送服务：**Telegram Bot + Discord Webhook + 个人专属 RSS**，三种渠道覆盖有无 Telegram 账号的所有玩家。

English summary: A zero-heavy-dependency Node.js 22 service that turns SteamLive discount data into Telegram Bot alerts (long polling, inline keyboards, deep links, wishlists, thresholds, channel broadcasts), Discord webhook embeds and personal RSS 2.0 feeds. Ships with atomic JSON persistence, rate-limit queues, anti-spam cooldowns and Docker / systemd deployment files.

---

## ✨ 核心特性

- **📮 Telegram Bot（零三方库，原生 `fetch` 直连 Bot API）**
  - 长轮询 `getUpdates`（`timeout=25`、自动 `deleteWebhook` 防 409、`offset = max+1` 确认、异常指数退避、遇 409 明确告警并 30s 退避）。
  - 深链一键订阅：`https://t.me/<bot>?start=g_550`（订阅游戏）、`?start=free`（免费提醒）、`?start=low`（史低提醒）。
  - 游戏名搜索（中文名如「黑神话悟空」）自动调 SteamLive `/api/search`，多候选时给内联键盘按钮一键选择。
  - 单游戏阈值（`/subscribe 550 10`）、全局促销阈值（`/threshold 20 50`）、限时免费开关、史低开关、愿望单导入（SteamID64 公开愿望单或直接粘贴 AppID 列表）、`/deals` 热门 Top 5 封面卡片（`sendPhoto` 失败自动降级文本）。
  - 频道广播：Bot 作为管理员加入公开频道后，频道内 `/bindchannel` 一键绑定 `chat_id`（或 `.env` 静态配 `TELEGRAM_CHANNEL_IDS`）。
- **🎯 规则与防刷屏引擎（纯函数、重点单测覆盖）**
  - 严格区分 **限时免费 / 喜加一**（折扣 100% 或原价>0 现价 0、付费快照转 0）与 **常驻免费 F2P**（`isFree:true` 常驻免费）。免费提醒绝不把 600+ 款常驻 F2P 推给你！
  - 史低判定：`atLow` / `isHistoricalLow` 标记或现价 ≤ `lowestCny`（0.01 元容差）。
  - 去重与冷却：**同一订阅对同一游戏相同价格 24h 内不重复推送；降到更便宜立即再推**。
  - 合并摘要：一周期命中多款时合并成摘要消息（每组 ≤8 款，远低于 Telegram 4096 字符上限），而非逐条轰炸。
- **🚀 发送队列与限速**：全局请求间隔 ≥35ms（低于免费 30 msg/s 上限）、同 chat 间隔 ≥1s、429 自动读取 `parameters.retry_after` 等待重试；所有用户输入与游戏标题严格 HTML 转义。
- **🎮 Discord Webhook**：`embeds` 富卡片（价格、折扣、史低、缩略图、时间戳），单次 ≤10 embeds 自动分批，处理 429；支持 `.env` 多 Webhook 配置和管理员 API 配置（**严格白名单校验 Discord 域名与路径，绝不向公网匿名接口开放 Webhook URL，彻底防 SSRF**）。
- **📡 RSS 2.0（含个人专属 RSS）**：公共 `deals` / `free` / `low` 榜 + `POST /api/subscribe` 生成个人规则专属 RSS（支持 appids、关键词、价格阈值、折扣、免费、史低、愿望单 SteamID）——**没有 Telegram 也能订阅自己的规则**！正确的 XML 转义、CDATA 安全拆分、`atom:link`、RFC-822 `pubDate` 与唯一 `guid`。
- **🔌 真实依赖 `steam-sdk`**：调用 `getPrice` / `getSteamLiveGame` / `getPriceHistory` 做订阅即时价格预览与史低历史补充，带异常兜底，SDK 失败不影响主 SteamLive 流程。
- **💾 原子持久化**：所有状态存于 `data/state.json`（写临时文件后 rename，串行写队列，损坏自动备份），重启自动恢复订阅、快照、推送历史与轮询 offset。

---

## 🏗️ 架构

```
┌────────────────────────── SteamLive 数据源 ──────────────────────────┐
│ 本机直连 http://127.0.0.1:19001/steamlive（SQLite 只读 API，无需 Token）│
│ /api/deals  /api/game/<id>  /api/search  /api/home(.ranks.low)        │
└──────────────▲────────────────────────────────────▲──────────────────┘
               │ 30min 周期拉取（带超时与补查）         │ 即时搜索 / 详情
               │                                      │
┌──────────────┴──────────────────────────────────────┴──────────────────┐
│ steam-price-alert (Node.js >= 22, ESM)                                  │
│ ┌──────────┐ ┌────────────┐ ┌─────────────┐ ┌────────────┐ ┌─────────┐  │
│ │ rules.mjs│ │ store.mjs  │ │ telegram.mjs│ │ discord.mjs│ │ rss.mjs │  │
│ │ 纯函数规则│ │ 原子JSON队列│ │ 长轮询+限速队列│ │ Webhook+429 │ │ RSS 2.0 │  │
│ │ 去重/冷却│ │ 快照/历史  │ │ 深链/回调/转义│ │ ≤10 embeds │ │ 专属token│  │
│ └────▲─────┘ └─────▲──────┘ └──────▲──────┘ └─────▲──────┘ └────▲────┘  │
│      └─────────────┴────────────────┴──────────────┴─────────────┘       │
│                    src/index.mjs 周期调度 + CLI (--once)                  │
│                    src/http.mjs  HTTP 门户 /health /rss/* /api/*          │
│                    src/steam-extra.mjs -> import from 'steam-sdk'         │
└───────▲───────────────────────▲───────────────────────▲─────────────────┘
        │                       │                       │
  Telegram 私聊/频道        RSS 阅读器（公网反代）      Discord 频道
```

---

## 📦 安装与依赖说明（`steam-sdk` 分发方式）

`package.json` 中唯一的运行时依赖为：

```json
"steam-sdk": "github:steamplus-kit/steam-sdk#v0.1.0"
```

当前 `steam-sdk@0.1.0` 通过 **GitHub 不可变 tag `v0.1.0`** 正式分发（npm registry 发布暂时受维护者 npm 账号 2FA 限制未上架）。仓库提交的 `package-lock.json` 已将 `resolved` 锁定为 GitHub codeload 的 HTTPS tarball 并附带 `sha512` `integrity` 哈希，因此**任何用户 clone 后直接执行 `npm install` 或 `npm ci` 都无需 GitHub/npm 登录认证即可安装**（推荐使用 `npm ci` 严格按 lock 中的 tarball 下载）。无任何 `file:../steam-sdk` 本地软链依赖。

环境要求：**Node.js >= 22**（使用了内置 `fetch`、`AbortSignal.timeout` 与原生 ESM）。

---

## 🚀 快速开始

### 1. 克隆与安装

```bash
git clone https://github.com/steamplus-kit/steam-price-alert.git
cd steam-price-alert
npm ci
cp .env.example .env   # Windows PowerShell: Copy-Item .env.example .env
```

编辑 `.env`（不填 `TELEGRAM_BOT_TOKEN` 也能正常跑 RSS / Discord / HTTP 门户）：

```dotenv
# 本机裸机运行直连本机 SteamLive（推荐，最快且无需 Token）
STEAMLIVE_BASE_URL=http://127.0.0.1:19001/steamlive
HTTP_PORT=19012
HTTP_HOST=127.0.0.1
PUBLIC_BASE_URL=http://127.0.0.1:19012
RSS_PUBLIC_BASE_URL=https://hub.leansoftx.com/steamlive/price-alert/rss
POLL_INTERVAL_MIN=30
CHANNEL_BROADCAST_MIN_DISCOUNT=50

# 填上 BotFather Token 后重启即上线 Telegram：
TELEGRAM_BOT_TOKEN=

# 管理接口 Bearer Token（强烈建议设置强随机值）：
ADMIN_API_TOKEN=
```

生成强随机 `ADMIN_API_TOKEN`：

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

### 2. 启动与验证

```bash
npm start                 # 常驻服务（默认 http://127.0.0.1:19012）
npm run once              # 或 node src/index.mjs --once：跑一轮拉取与规则匹配，输出 JSON 摘要后退出
npm test                  # 运行 node --test 全部单元与本地假 Telegram HTTP 服务器集成测试
```

浏览器打开 `http://127.0.0.1:19012/` 查看订阅门户；`curl http://127.0.0.1:19012/health` 查看健康状态。

---

## 🐳 Docker 一键部署

```bash
cp .env.example .env
# 编辑 .env —— 特别注意 Docker 容器内 127.0.0.1 是容器自己！
# 若 SteamLive 跑在宿主机上，把 .env 里的 STEAMLIVE_BASE_URL 改为：
#   STEAMLIVE_BASE_URL=http://host.docker.internal:19001/steamlive
# 或直接指向公网前缀：
#   STEAMLIVE_BASE_URL=https://hub.leansoftx.com/steamlive
docker compose up -d --build
docker compose logs -f
curl http://127.0.0.1:19012/health
```

- 默认只把端口映射到宿主机 `127.0.0.1:19012`（改 `.env` 中 `PRICE_ALERT_BIND=0.0.0.0` 可对局域网开放）。
- 镜像基于 `node:22-alpine`，以非 root 的 `node` 用户运行，内置 `/health` 的 `HEALTHCHECK`。
- 数据通过 named volume `price-alert-data` 持久化到 `/app/data`。
- 代码更新后重新执行 `docker compose up -d --build`。

---

## 🖥️ 无 Docker 部署（Linux systemd / Windows 常驻）

### Linux systemd（示例单元文件在 `deploy/steam-price-alert.service`）

```bash
sudo useradd -r -s /usr/sbin/nologin steamalert || true
sudo mkdir -p /opt/steam-price-alert
sudo cp -r package.json package-lock.json src .env /opt/steam-price-alert/
cd /opt/steam-price-alert && sudo npm ci --omit=dev
sudo mkdir -p /opt/steam-price-alert/data && sudo chown -R steamalert:steamalert /opt/steam-price-alert
sudo cp deploy/steam-price-alert.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now steam-price-alert
sudo systemctl status steam-price-alert
```

### Windows 本机生产部署（与 SteamLive 同一台服务器）

本机线上目录为 `C:\ProgramData\svc-code\steam-price-alert`，使用本机统一 supervisor `serve-daemon.js`（位于 `C:\ProgramData\svc-code\gamevault\millennium-plugins\gamevault-update-server\serve-daemon.js`）守护：

```powershell
$dir = 'C:\ProgramData\svc-code\steam-price-alert'
$daemon = 'C:\ProgramData\svc-code\gamevault\millennium-plugins\gamevault-update-server\serve-daemon.js'
$logs = 'C:\ProgramData\hub-runtime\logs'

# 首次启动（detached 无控制台守护进程，关闭当前终端也会继续运行）：
& node $daemon `
  --name=price-alert `
  --server-js="$dir\src\index.mjs" `
  --host=127.0.0.1 `
  --port=19012 `
  --dir=$dir `
  --supervisor-log="$logs\price-alert-supervisor.log" `
  --server-log="$logs\price-alert-serve.log" `
  --health-interval=30 --restart-backoff=2

# 查看状态与日志：
Get-Content "$logs\price-alert-supervisor.log" -Tail 20
Get-Content "$logs\price-alert-serve.log" -Tail 20
curl http://127.0.0.1:19012/health

# 修改 .env（如填入 TELEGRAM_BOT_TOKEN）后平滑重载（supervisor 2 秒内自动拉起子进程）：
Stop-Process -Id (Get-Content C:\ProgramData\hub-runtime\run\price-alert.pid) -Force

# 彻底停止守护与服务（先设置同一 run 目录，再执行 --stop）：
$env:SERVE_DAEMON_RUN_DIR = 'C:\ProgramData\hub-runtime\run'
& node $daemon --stop --name=price-alert --port=19012 --dir=$dir --server-js="$dir\src\index.mjs"
```

> **本机线上已部署实例说明**：本机（与 SteamLive 同机）已按上述机制部署在 `C:\ProgramData\svc-code\steam-price-alert`，supervisor 的 PID 文件在 `C:\ProgramData\hub-runtime\run\price-alert.*`，日志在 `C:\ProgramData\hub-runtime\logs\price-alert-supervisor.log` 与 `price-alert-serve.log`。同时提供：
> - 启动器脚本 `C:\ProgramData\hub-runtime\bin\price-alert.cmd`（launcher 模式幂等：supervisor 已运行则直接退出，不会重复拉起）；
> - 开机自启 + 每 5 分钟兜底巡检计划任务 **`SteamPriceAlert`**（与 `steamlive-site-watchdog` 同机制，SYSTEM 账户运行）；
> - 日常重载只需执行上面的 `Stop-Process` 杀子进程命令，守护进程会自动用最新 `.env` 拉起新子进程。

> `serve-daemon` 会自动传 `--port` `--host` `--dir` 给服务，本服务 CLI 已兼容这些参数（持久化目录自动落在 `<dir>\data`，显式 `DATA_DIR` 环境变量优先）。

---

## ✈️ Telegram 配置与公开订阅频道指南

完整调研文档（API 限制表、深链规则、频率限制与队列策略）见 **[`docs/telegram-research.md`](./docs/telegram-research.md)**。

### 私聊 Bot 指令一览

| 命令 | 示例 | 作用 |
|---|---|---|
| `/start [payload]` | `/start g_550` / `/start free` / `/start low` | 欢迎菜单或深链直接订阅 |
| `/subscribe <名称或appid> [最高价]` | `/subscribe 550 10`、`/subscribe 黑神话悟空 200` | 订阅游戏；多匹配给候选按钮；导入即附当前价格预览（含 `steam-sdk` 补充） |
| `/list` | `/list` | 查看订阅、阈值、开关状态，内联按钮一键退订与翻页 |
| `/unsubscribe [appid]` | `/unsubscribe 550` | 不带参数时弹出订阅列表选择退订 |
| `/free` | `/free` | 开关限时免费提醒（只推 100% 限时免费与快照从付费转免费，**不推常驻 F2P**） |
| `/low` | `/low` | 开关史低促销提醒 |
| `/threshold <价格> [最低折扣]` | `/threshold 20 50`，取消 `/threshold off` | 全局促销阈值提醒（只针对促销中的游戏） |
| `/wishlist <SteamID64或appid列表>` | `/wishlist 7656119...` 或 `/wishlist 550,413150` | 导入公开愿望单或粘贴 AppID；愿望单内游戏打折即推 |
| `/deals` | `/deals` | 热门折扣 Top 5 封面图（失败自动降级文本） |
| `/bindchannel [maxPrice] [minDiscount]` | `/bindchannel` 或 `/bindchannel 100 70` | 在频道内绑定精选促销广播；`/unbindchannel` 解绑 |
| `/getid` | `/getid` | 查看当前聊天/频道的 `chat_id` |

### 公开订阅频道接入（3 步）

1. **BotFather 创建 Bot**：找 [@BotFather](https://t.me/BotFather) 发 `/newbot`，依次填名称和以 `bot` 结尾的用户名（5–32 字符），拿到 `123456:...` Token 填入 `.env` 的 `TELEGRAM_BOT_TOKEN` 并重启服务。
2. **把 Bot 拉为公开频道管理员**：频道设置 -> 管理员 -> 添加你的 Bot，确保勾选 **Post Messages（发送消息）** 权限。
3. **绑定**（二选一）：
   - 在频道内以非匿名管理员身份发送 `/bindchannel`（Bot 自动记录该频道 `chat.id`）；或
   - 在 `.env` 静态配置 `TELEGRAM_CHANNEL_IDS=-1001234567890` 后重启服务。

---

## 🎮 Discord Webhook 配置

### 环境变量方式（最常用）

```dotenv
# 可逗号分隔多个 Discord 频道 Webhook（仅允许 https://discord.com/api/webhooks/...）
DISCORD_WEBHOOK_URL=https://discord.com/api/webhooks/111/aaa,https://discord.com/api/webhooks/222/bbb
DISCORD_MIN_DISCOUNT=50
DISCORD_MAX_PRICE=
DISCORD_KINDS=discount,low,free
```

### 管理员 API 动态添加/删除规则

```bash
# 新增一条 Webhook 推送规则（minDiscount / maxPrice / appids / free / historicalLow 任意组合）
curl -X POST http://127.0.0.1:19012/api/admin/discord \
  -H "Authorization: Bearer 你的ADMIN_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"webhookUrl":"https://discord.com/api/webhooks/123456/abcdefghijk","minDiscount":60,"free":true}'

# 查看已配置规则（token 部分脱敏显示）
curl http://127.0.0.1:19012/api/admin/discord -H "Authorization: Bearer 你的ADMIN_API_TOKEN"

# 删除
curl -X DELETE "http://127.0.0.1:19012/api/admin/discord?id=dc_xxxxxxxx" -H "Authorization: Bearer 你的ADMIN_API_TOKEN"
```

安全保证：非 `discord.com` / `discordapp.com` 的 URL 或伪装内网地址一律返回 `400`，公开 `/api/subscribe` 只要出现 `webhookUrl` 等字段直接 `400` 拒绝，绝不代为请求外部任意 URL。

---

## 📡 RSS 与 HTTP API

### 公共 RSS 地址（已配置公开反代并实测 200）

线上公网可直接订阅（通过 `steamlive-site` 白名单只读反代暴露，返回 `application/rss+xml; charset=utf-8`）：

- 热门折扣榜：`https://hub.leansoftx.com/steamlive/price-alert/rss/deals.xml`
- 限时免费 / 喜加一：`https://hub.leansoftx.com/steamlive/price-alert/rss/free.xml`（含少量明确标注的热门免费推荐，不倾倒全量 F2P）
- 史低促销榜：`https://hub.leansoftx.com/steamlive/price-alert/rss/low.xml`
- 订阅说明与入口页：`https://hub.leansoftx.com/steamlive/price-alert`

> 说明：SteamLive 主站 HTML（`https://steamvault.cn/`）是香港静态服务器的导出镜像，`https://hub.leansoftx.com/steamlive/` 与 `/deals` 的 IIS 规则会 301 跳转到 `steamvault.cn`；而 `/steamlive/price-alert` 与 `/steamlive/price-alert/rss/*.xml` 直达本机实时服务，已实测返回 200 与最新数据。个人专属 RSS 链接在配置了 `RSS_PUBLIC_BASE_URL=https://hub.leansoftx.com/steamlive/price-alert/rss` 后同样通过该公网前缀访问。

本机直连对应地址：`http://127.0.0.1:19012/rss/deals.xml` 等。所有 RSS 响应均为 `application/rss+xml; charset=utf-8` 并允许跨源读取（`Access-Control-Allow-Origin: *`）。

### 生成个人专属 RSS（无需 Telegram）

```bash
curl -X POST http://127.0.0.1:19012/api/subscribe \
  -H "Content-Type: application/json" \
  -d '{"appids":[550,413150],"maxPrice":30,"minDiscount":20,"free":true,"historicalLow":true}'
```

返回示例：

```json
{
  "token": "9f8...（48位hex）",
  "rssUrl": "http://127.0.0.1:19012/rss/sub/9f8....xml",
  "publicRssUrl": "https://hub.leansoftx.com/steamlive/price-alert/rss/sub/9f8....xml",
  "matchesNow": [{ "appid": 550, "title": "求生之路2", "priceCny": 7, "discount": 80 }]
}
```

把 `publicRssUrl`（或 `rssUrl`）加入任意 RSS 阅读器即可按你的个人规则刷新。请求体支持的字段：`appids`（整数数组 ≤100）、`keywords`（字符串数组 ≤10）、`maxPrice`、`minDiscount`、`free`、`historicalLow`、`wishlistSteamId`（17 位 SteamID64 或 `profiles/<id>` URL）、`label`。**token 即订阅凭据，请勿公开分享个人链接。** 接口带每 IP 限流（10 分钟 20 次）。

### 其他 HTTP 端点

| 方法 | 路径 | 鉴权 | 说明 |
|---|---|---|---|
| GET | `/` | 公开 | 现代风格订阅门户（三大渠道入口、状态、在线生成个人 RSS） |
| GET | `/health` | 公开 | `{ ok, uptimeSec, telegram:{configured,running,username}, discord:{configured,count}, subscribers, lastPollAt, dataSource }` |
| POST | `/api/admin/check` | `Bearer ADMIN_API_TOKEN`（未配置 token 时禁用并返回 403） | 立即手动触发一轮拉取与规则匹配，返回命中与发送统计 |
| GET/POST/DELETE | `/api/admin/discord` | 同上 | Discord Webhook 推送规则管理（严格域名校验） |

---

## ⚙️ 环境变量完整参考

见根目录 [`.env.example`](./.env.example)（全部为占位符，仓库绝不包含真实 `.env`）。优先级：**CLI 参数 > 环境变量 > `.env` > 默认值**。日志只打印脱敏配置摘要，绝不打印 Token。

---

## ❓ FAQ

1. **不配置 `TELEGRAM_BOT_TOKEN` 能跑吗？**
   完全可以。HTTP 订阅门户、公共/个人 RSS、Discord Webhook 与定时读取本机 SteamLive 全部正常工作；`/health` 显示 `telegram: { configured: false, running: false, username: null }`，日志给出清晰的待配置提示。填入 Token 重启后 Bot 自动上线。
2. **为什么免费提醒里没有《CS2》《Dota 2》这些免费游戏？**
   它们是**常驻 F2P**（`isFree:true`），本服务刻意只对**限时免费/喜加一（折扣 100% 或原价>0 现价 0）与从付费转为免费的游戏**做主动推送，避免 600 多款常驻免费游戏每轮刷屏。`free.xml` RSS 会少量附带明确标注的热门免费游戏供浏览。
3. **导入 Steam 愿望单提示未返回 JSON / 302 登录页？**
   说明 Steam 隐私设置里「我的愿望单」不是「公开」，或 Steam 对该网络触发了人机校验。请到 Steam 个人资料 -> 编辑个人资料 -> 隐私设置把愿望单设为公开后重试；也可以直接在 Steam 愿望单页用脚本/扩展导出 AppID 后发 `/wishlist 550,413150,...` 导入，100% 可用。
4. **日志出现 `409 Conflict: terminated by other getUpdates request`？**
   同一个 Bot Token 有第二个进程也在 `getUpdates` 轮询（常见于开发机与服务器同时启动）。请停掉多余实例；本服务会自动长退避 30 秒，只保留一个生产实例后自行恢复。启动时的 `deleteWebhook` 已确保 webhook 不会抢占轮询。
5. **`sendPhoto` 发封面失败用户会收不到吗？**
   不会。Telegram 抓取图床失败或返回 400 时会自动降级为 `sendMessage` 纯文本+按钮发送；遇到 429 则按 `retry_after` 等待后重试。
6. **`--once` 会把订阅推送额度消耗掉吗？**
   只有在配置了 Telegram Token 或 Discord Webhook 且真实发送成功时才会记录 24h 推送历史；未配置 Telegram 时只统计命中与「待发送批次」，并更新价格快照供后续免费变化检测使用。
7. **端口启动报 `EADDRINUSE`？**
   先 `netstat -ano | findstr :19012` 查占用进程，改 `.env` 中 `HTTP_PORT`（生产同步调整反代配置），或清理残留测试进程。

---

## 🧪 测试与 CI

```bash
npm test
```

零外部网络依赖的测试覆盖（`test/*.test.mjs`）：

- 规则引擎：单游戏/全局阈值、好评率、史低判定、限时免费 vs 常驻 F2P 区分、愿望单与关键词过滤、24h 同价去重与降价再推、聚合批次截断。
- Telegram：mock `fetch` 覆盖深链解析、HTML 注入转义、多候选按钮与 callback 订阅/退订、429 `retry_after` 重试、`offset` 递增确认、`sendPhoto` 降级文本、409 退避告警；以及**本地真实 HTTP 假 Bot API 服务器**完整跑通 polling -> `/subscribe 550 10` -> `/list` 并重新加载磁盘状态验证持久化。
- RSS：特殊字符 `& < > " '` 转义、CDATA 安全、标签配对、唯一 `guid`、RFC-822 `pubDate`。
- HTTP：随机端口启动服务验证 `/`、`/health`、公共 RSS、`POST /api/subscribe` -> 个人 RSS 闭环，以及 SSRF 字段拒绝、管理 Token 校验与 Discord URL 白名单。

GitHub Actions `.github/workflows/ci.yml` 在每次 push / PR 时使用 Node 22 执行 `npm ci && npm test`。

---

## 🔗 SteamPlus 生态项目

- [SteamLive 数据站](https://github.com/steamplus-kit/steamlive-site)（本服务默认直连其 API，并通过 `/steamlive/price-alert/rss/*.xml` 提供公网 RSS）
- [steam-sdk](https://github.com/steamplus-kit/steam-sdk)（统一 Steam / SteamLive 数据 SDK：TS / Go / Python）
- [steam-mcp-server](https://github.com/steamplus-kit/steam-mcp-server)（AI Agent MCP 接口）
- [steamplus-kit 组织](https://github.com/steamplus-kit)

## License

[MIT](./LICENSE) © 2027 steamplus-kit
