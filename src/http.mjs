import http from 'node:http';
import crypto from 'node:crypto';
import { buildRssXml } from './rss.mjs';
import { collectTargetMatches } from './rules.mjs';
import { fetchGamesMap, fetchWishlist } from './steamlive.mjs';
import { isValidDiscordWebhookUrl } from './discord.mjs';

export function escapeHtml(value) {
    return String(value == null ? '' : value)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function safeEqual(a, b) {
    const ba = Buffer.from(String(a || ''), 'utf8');
    const bb = Buffer.from(String(b || ''), 'utf8');
    if (!ba.length || ba.length !== bb.length) return false;
    return crypto.timingSafeEqual(ba, bb);
}

function isHexToken(token) {
    return /^[a-f0-9]{32,64}$/i.test(String(token || ''));
}

async function readJsonBody(req, maxBytes = 65536) {
    return new Promise((resolve, reject) => {
        let size = 0;
        const chunks = [];
        req.on('data', (chunk) => {
            size += chunk.length;
            if (size > maxBytes) {
                reject(Object.assign(new Error('request body too large'), { statusCode: 413 }));
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => {
            try {
                const text = Buffer.concat(chunks).toString('utf8');
                if (!text.trim()) { resolve({}); return; }
                const data = JSON.parse(text);
                if (!data || typeof data !== 'object' || Array.isArray(data)) {
                    reject(Object.assign(new Error('JSON body must be an object'), { statusCode: 400 }));
                    return;
                }
                resolve(data);
            } catch (err) {
                reject(Object.assign(new Error('invalid JSON body'), { statusCode: 400 }));
            }
        });
        req.on('error', reject);
    });
}

class SimpleRateLimiter {
    constructor({ limit = 20, windowMs = 600000, maxKeys = 5000 } = {}) {
        this.limit = limit;
        this.windowMs = windowMs;
        this.maxKeys = maxKeys;
        this.map = new Map();
    }
    hit(key, now = Date.now()) {
        if (this.map.size > this.maxKeys) {
            for (const [k, arr] of this.map) {
                const alive = arr.filter((t) => now - t < this.windowMs);
                if (alive.length) this.map.set(k, alive); else this.map.delete(k);
            }
            if (this.map.size > this.maxKeys) this.map.clear();
        }
        const arr = (this.map.get(key) || []).filter((t) => now - t < this.windowMs);
        if (arr.length >= this.limit) return { ok: false, retryAfterSec: Math.ceil((arr[0] + this.windowMs - now) / 1000) };
        arr.push(now);
        this.map.set(key, arr);
        return { ok: true };
    }
}

function validateSubscribeBody(body) {
    const allowed = new Set(['appids', 'keywords', 'maxPrice', 'minDiscount', 'free', 'historicalLow', 'wishlistSteamId', 'label']);
    for (const k of Object.keys(body)) {
        if (!allowed.has(k) || /webhook|callback/i.test(k)) {
            return { error: 'webhook_not_allowed', message: '公开接口只生成 RSS 订阅链接，不接受 webhook / callback URL 或其他未知字段（防 SSRF）' };
        }
    }
    const out = { appids: [], keywords: [], maxPrice: null, minDiscount: null, free: false, historicalLow: false, wishlistSteamId: '', wishlistAppids: [], label: '' };
    if (body.appids !== undefined) {
        if (!Array.isArray(body.appids) || body.appids.length > 100 || !body.appids.every((n) => Number.isInteger(n) && n > 0 && n < 1e9)) {
            return { error: 'invalid_appids', message: 'appids 必须是长度 ≤100 的正整数数组' };
        }
        out.appids = [...new Set(body.appids)];
    }
    if (body.keywords !== undefined) {
        if (!Array.isArray(body.keywords) || body.keywords.length > 10 || !body.keywords.every((s) => typeof s === 'string' && s.trim().length >= 1 && s.trim().length <= 30)) {
            return { error: 'invalid_keywords', message: 'keywords 必须是 1~10 个字符串（每个 1~30 字符）的数组' };
        }
        out.keywords = body.keywords.map((s) => s.trim());
    }
    if (body.maxPrice !== undefined && body.maxPrice !== null) {
        if (typeof body.maxPrice !== 'number' || !Number.isFinite(body.maxPrice) || body.maxPrice < 0 || body.maxPrice > 1e6) {
            return { error: 'invalid_maxPrice', message: 'maxPrice 必须是 0~1000000 之间的数值（单位 CNY 元）' };
        }
        out.maxPrice = body.maxPrice;
    }
    if (body.minDiscount !== undefined && body.minDiscount !== null) {
        if (typeof body.minDiscount !== 'number' || !Number.isFinite(body.minDiscount) || body.minDiscount < 0 || body.minDiscount > 100) {
            return { error: 'invalid_minDiscount', message: 'minDiscount 必须是 0~100 之间的数值' };
        }
        out.minDiscount = body.minDiscount;
    }
    for (const flag of ['free', 'historicalLow']) {
        if (body[flag] !== undefined) {
            if (typeof body[flag] !== 'boolean') return { error: `invalid_${flag}`, message: `${flag} 必须是布尔值 true/false` };
            out[flag] = body[flag];
        }
    }
    if (body.label !== undefined) {
        if (typeof body.label !== 'string' || body.label.length > 60) return { error: 'invalid_label', message: 'label 最长 60 字符' };
        out.label = body.label.trim();
    }
    if (body.wishlistSteamId !== undefined && body.wishlistSteamId !== '') {
        if (typeof body.wishlistSteamId !== 'string' || !/^(\d{17}|https?:\/\/steamcommunity\.com\/profiles\/\d{17}\/?)$/i.test(body.wishlistSteamId.trim())) {
            return { error: 'invalid_wishlistSteamId', message: 'wishlistSteamId 需为 17 位 SteamID64 或 steamcommunity.com/profiles/<ID> 链接' };
        }
        out.wishlistSteamId = body.wishlistSteamId.trim();
    }
    if (!out.appids.length && !out.keywords.length && out.maxPrice == null && out.minDiscount == null && !out.free && !out.historicalLow && !out.wishlistSteamId) {
        return { error: 'empty_rule', message: '至少指定一项订阅条件（appids / keywords / maxPrice / minDiscount / free / historicalLow / wishlistSteamId）' };
    }
    return { value: out };
}

function portalHtml({ config, bot, store, runtime }) {
    const botUsername = bot?.username && /^[A-Za-z0-9_]+$/.test(bot.username) ? bot.username : '';
    const botConfigured = Boolean(config.telegramBotToken);
    const rssPublicRoot = config.rssPublicBaseUrl || `${config.publicBaseUrl}/rss`;
    const repoUrl = 'https://github.com/steamplus-kit/steam-price-alert';
    const liveBase = escapeHtml(config.publicBaseUrl);
    const tStatus = !botConfigured
        ? '<span class="badge warn">待配置 TELEGRAM_BOT_TOKEN</span>'
        : bot?.running ? `<span class="badge ok">运行中 @${escapeHtml(botUsername || 'bot')}</span>` : '<span class="badge warn">Token 已配置，正在连接 Telegram</span>';
    const botBtn = botUsername
        ? `<a class="btn primary" href="https://t.me/${escapeHtml(botUsername)}" target="_blank" rel="noopener">打开 @${escapeHtml(botUsername)}</a>`
        : `<a class="btn ghost" href="${repoUrl}/blob/main/docs/telegram-research.md" target="_blank" rel="noopener">查看 BotFather 配置指南</a>`;
    const deepLinks = botUsername ? `
        <div class="deep-links">
          <a href="https://t.me/${escapeHtml(botUsername)}?start=free" target="_blank" rel="noopener">一键免费提醒</a>
          <a href="https://t.me/${escapeHtml(botUsername)}?start=low" target="_blank" rel="noopener">一键史低提醒</a>
          <a href="https://t.me/${escapeHtml(botUsername)}?start=g_550" target="_blank" rel="noopener">示例：订阅 L4D2</a>
        </div>` : '';

    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>SteamPlus 降价订阅提醒 · Telegram / RSS / Discord</title>
<meta name="description" content="基于 SteamLive 的 Steam 促销、降价、限时免费、史低与愿望单订阅推送服务，支持 Telegram Bot、专属 RSS 与 Discord Webhook。">
<style>
:root{color-scheme:dark;--bg:#0b1220;--panel:#131c2e;--panel2:#1a2640;--line:#273858;--text:#e8eef8;--muted:#94a7c7;--accent:#66c0f4;--green:#4cd38a;--amber:#f6c453}
*{box-sizing:border-box}
body{margin:0;font-family:"Segoe UI","PingFang SC","Microsoft YaHei",system-ui,sans-serif;background:radial-gradient(1100px 600px at 85% -10%,rgba(102,192,244,.18),transparent 60%),radial-gradient(800px 500px at -10% 20%,rgba(76,211,138,.1),transparent 55%),var(--bg);color:var(--text);line-height:1.6}
.wrap{max-width:1120px;margin:0 auto;padding:32px 20px 64px}
header{display:flex;justify-content:space-between;align-items:center;gap:16px;flex-wrap:wrap;margin-bottom:28px}
.brand{display:flex;align-items:center;gap:12px}
.logo{width:44px;height:44px;border-radius:12px;background:linear-gradient(135deg,#66c0f4,#3d8bfd);display:grid;place-items:center;font-weight:900;font-size:22px;color:#07111f}
h1{font-size:24px;margin:0;letter-spacing:.3px}
.sub{color:var(--muted);margin:2px 0 0;font-size:14px}
.hero{padding:26px 28px;border-radius:18px;background:linear-gradient(135deg,rgba(102,192,244,.14),rgba(19,28,46,.95));border:1px solid var(--line);margin-bottom:22px}
.hero h2{margin:0 0 8px;font-size:28px}
.hero p{color:var(--muted);margin:0 0 16px;max-width:780px}
.badges{display:flex;gap:10px;flex-wrap:wrap;font-size:13px;color:var(--muted)}
.badge{padding:4px 10px;border-radius:999px;background:rgba(255,255,255,.06);border:1px solid var(--line)}
.badge.ok{color:var(--green);border-color:rgba(76,211,138,.3)}
.badge.warn{color:var(--amber);border-color:rgba(246,196,83,.3)}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(310px,1fr));gap:18px}
.card{background:rgba(19,28,46,.92);border:1px solid var(--line);border-radius:16px;padding:22px;display:flex;flex-direction:column;gap:12px}
.card h3{margin:0;font-size:19px;display:flex;align-items:center;gap:8px}
.card p{margin:0;color:var(--muted);font-size:14px}
.links{display:grid;gap:8px}
.links a,.deep-links a{color:var(--accent);text-decoration:none;font-size:14px}
.links a:hover,.deep-links a:hover{text-decoration:underline}
.deep-links{display:flex;flex-wrap:wrap;gap:12px;font-size:13px}
.btn{display:inline-flex;justify-content:center;align-items:center;padding:10px 16px;border-radius:10px;font-weight:600;font-size:14px;text-decoration:none;cursor:pointer;border:1px solid transparent;transition:.15s}
.btn.primary{background:var(--accent);color:#071320}
.btn.primary:hover{background:#85d0fa}
.btn.ghost{border-color:var(--line);color:var(--text);background:rgba(255,255,255,.04)}
.btn.ghost:hover{border-color:var(--accent)}
code,pre{font-family:Consolas,"JetBrains Mono",monospace;background:#0d1626;border:1px solid #21314e;border-radius:8px;color:#cde6ff}
code{padding:2px 6px;font-size:12.5px;word-break:break-all}
pre{padding:12px;overflow:auto;font-size:12px;margin:4px 0}
label{font-size:13px;color:var(--muted);display:grid;gap:4px}
input[type=text],input[type=number]{width:100%;padding:9px 10px;border-radius:8px;border:1px solid var(--line);background:#0d1626;color:var(--text);font-size:14px}
.row2{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.checks{display:flex;gap:14px;flex-wrap:wrap;font-size:13px;color:var(--muted)}
.checks label{display:flex;align-items:center;gap:5px}
#rssResult{white-space:pre-wrap;word-break:break-all;font-size:12px;color:#a9e5c5;display:none}
footer{margin-top:28px;color:var(--muted);font-size:13px;display:flex;justify-content:space-between;flex-wrap:wrap;gap:10px}
a{color:var(--accent)}
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div class="brand"><div class="logo">SP</div><div><h1>SteamPlus 降价订阅提醒</h1><p class="sub">直连 SteamLive · 促销 / 史低 / 限时免费 / 愿望单 实时订阅推送</p></div></div>
    <a class="btn ghost" href="${repoUrl}" target="_blank" rel="noopener">GitHub 开源仓库 ↗</a>
  </header>

  <section class="hero">
    <h2>三种渠道，把 Steam 降价送到你眼前</h2>
    <p>支持 Telegram Bot 交互订阅、无需账号的专属 RSS 链接、Discord Webhook 频道推送。内置 24h 同价去重、降价自动再提醒与常驻 F2P 防刷屏保护。</p>
    <div class="badges">
      <span class="badge">SteamLive 数据源：<code>${escapeHtml(config.steamliveBaseUrl)}</code></span>
      ${tStatus}
      <span class="badge ${config.discordWebhookUrls.length || (store.state.discordRules || []).length ? 'ok' : ''}">Discord Webhook：${config.discordWebhookUrls.length + (store.state.discordRules || []).length} 个目标</span>
      <span class="badge">已服务订阅：${store.stats().rssTokens} 个 RSS · ${store.stats().chats} 个聊天 · ${store.stats().channels} 个频道</span>
      <span class="badge ${runtime.lastPollAt ? 'ok' : ''}">最近轮询：${runtime.lastPollAt ? new Date(runtime.lastPollAt).toISOString() : '启动初始化中'}</span>
    </div>
  </section>

  <div class="grid">
    <section class="card">
      <h3>✈️ Telegram Bot 订阅</h3>
      <p>命令订阅游戏名 / AppID / 价格阈值、导入 Steam 愿望单、开关限时免费与史低提醒；支持公开频道精选促销广播。</p>
      <div>${botBtn}</div>
      ${deepLinks}
      <pre>/subscribe 550 10        订阅求生之路2，≤¥10 提醒
/subscribe 黑神话悟空 200  中文名搜索订阅
/threshold 20 50         所有 ≤¥20 且折扣≥50%
/wishlist 550,413150     导入愿望单 / AppID
/free · /low · /list · /deals</pre>
      <p>在公开频道把 Bot 设为管理员（开启发消息权限）后发送 <code>/bindchannel</code> 绑定精选广播。</p>
    </section>

    <section class="card">
      <h3>📡 RSS 订阅（无需账号）</h3>
      <p>直接用任意 RSS 阅读器订阅公共榜单；公网稳定地址（SteamLive 同源反代）：</p>
      <div class="links">
        <a href="https://hub.leansoftx.com/steamlive/price-alert/rss/deals.xml" target="_blank" rel="noopener">🔥 热门折扣榜 deals.xml ↗</a>
        <a href="https://hub.leansoftx.com/steamlive/price-alert/rss/free.xml" target="_blank" rel="noopener">🆓 免费 / 喜加一 free.xml ↗</a>
        <a href="https://hub.leansoftx.com/steamlive/price-alert/rss/low.xml" target="_blank" rel="noopener">🏆 史低促销 low.xml ↗</a>
      </div>
      <p style="margin-top:6px">本机直连地址前缀：<code>${escapeHtml(rssPublicRoot)}</code></p>
      <hr style="border:none;border-top:1px solid var(--line);margin:2px 0">
      <b style="font-size:14px">生成你的专属规则 RSS 链接</b>
      <form id="rssForm">
        <label>AppID 列表（逗号分隔，可选）<input type="text" id="fAppids" placeholder="例如：550, 413150, 2358720"></label>
        <div class="row2">
          <label>最高价 ¥<input type="number" id="fMaxPrice" min="0" step="0.5" placeholder="如 30"></label>
          <label>最低折扣 %<input type="number" id="fMinDiscount" min="0" max="100" placeholder="如 50"></label>
        </div>
        <div class="checks">
          <label><input type="checkbox" id="fFree"> 限时免费提醒</label>
          <label><input type="checkbox" id="fLow"> 史低提醒</label>
        </div>
        <button class="btn primary" type="submit">生成专属 RSS</button>
      </form>
      <div id="rssResult"></div>
    </section>

    <section class="card">
      <h3>🎮 Discord Webhook 推送</h3>
      <p>将促销精选、史低或免费提醒推送到你的 Discord 服务器频道（Embed 富卡片 + 封面缩略图，自动限速分批与 429 重试）。</p>
      <p><b>方式一：环境变量（推荐）</b>在服务端 <code>.env</code> 配置：</p>
      <pre>DISCORD_WEBHOOK_URL=https://discord.com/api/webhooks/...
DISCORD_MIN_DISCOUNT=50
DISCORD_KINDS=discount,low,free</pre>
      <p><b>方式二：管理员 API</b>通过带 <code>Authorization: Bearer &lt;ADMIN_API_TOKEN&gt;</code> 的接口配置，公网匿名接口绝不接收 Webhook URL（防 SSRF）。详见 <a href="${repoUrl}" target="_blank" rel="noopener">README</a>。</p>
      <p>服务健康探针：<a href="/health"><code>GET /health</code></a></p>
    </section>
  </div>
  <footer>
    <span>SteamPlus 生态项目 · 数据由本机 SteamLive 提供 · 当前页面不含任何密钥</span>
    <span><a href="${repoUrl}" target="_blank" rel="noopener">steam-price-alert</a> · <a href="https://github.com/steamplus-kit/steam-sdk" target="_blank" rel="noopener">steam-sdk</a></span>
  </footer>
</div>
<script>
document.getElementById('rssForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const out = document.getElementById('rssResult');
  const body = {};
  const rawIds = document.getElementById('fAppids').value.trim();
  if (rawIds) body.appids = rawIds.split(/[,，\\s]+/).filter(Boolean).map(Number);
  const mp = document.getElementById('fMaxPrice').value.trim();
  if (mp) body.maxPrice = Number(mp);
  const md = document.getElementById('fMinDiscount').value.trim();
  if (md) body.minDiscount = Number(md);
  if (document.getElementById('fFree').checked) body.free = true;
  if (document.getElementById('fLow').checked) body.historicalLow = true;
  out.style.display = 'block';
  out.textContent = '生成中…';
  try {
    const res = await fetch('/api/subscribe', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const data = await res.json();
    if (!res.ok) { out.textContent = '生成失败：' + (data.message || data.error || res.status); return; }
    out.textContent = '专属 RSS 已生成，把下面链接加入你的 RSS 阅读器即可：\\n' + data.rssUrl + (data.publicRssUrl ? '\\n公网加速地址：' + data.publicRssUrl : '') + '\\n当前命中 ' + (data.matchesNow ? data.matchesNow.length : 0) + ' 款游戏。';
  } catch (err) { out.textContent = '请求失败：' + err.message; }
});
</script>
</body>
</html>`;
}

export function createHttpServer({ config, store, steamlive, bot = null, discord = null, runCheck, getRuntime = () => ({}) }) {
    const subLimiter = new SimpleRateLimiter({ limit: 20, windowMs: 600000 });
    const startedAt = Date.now();
    const rssCache = new Map();
    const cacheXml = (key, fn) => {
        const hit = rssCache.get(key);
        if (hit && Date.now() - hit.at < 30_000) return hit.xml;
        const xml = fn();
        if (rssCache.size > 300) rssCache.clear();
        rssCache.set(key, { at: Date.now(), xml });
        return xml;
    };
    void cacheXml;

    const rssRoot = () => (config.rssPublicBaseUrl || `${config.publicBaseUrl}/rss`).replace(/\/+$/, '');

    async function buildRss(kind, token = null, reqUrl = '') {
        const baseLink = `${config.publicBaseUrl}/`;
        if (kind === 'deals') {
            // 优先用 /api/home 已预热的口碑热门与折扣榜组合，避免触发慢冷查询
            const home = await steamlive.getHome('cn').catch(() => null);
            let list = home ? [...(home.hot || []), ...(home.picks || []), ...(home.ranks?.discount || [])].filter((g) => g.discount > 0) : [];
            list = list.filter((g, i, arr) => arr.findIndex((x) => x.appid === g.appid) === i);
            if (list.length < 10) {
                const fallback = await steamlive.getDeals({ sort: 'discount', size: 60, page: 1 }).catch(() => ({ items: [] }));
                list = fallback.items;
            }
            return buildRssXml({ title: 'SteamPlus 热门折扣榜', link: 'https://hub.leansoftx.com/steamlive/deals', selfUrl: `${rssRoot()}/deals.xml`, description: 'SteamLive 实时热门促销折扣精选', items: list.slice(0, 40).map((g) => ({ game: g, reasons: [] })) });
        }
        if (kind === 'low') {
            const home = await steamlive.getHome('cn').catch(() => null);
            let items = home?.ranks?.low || [];
            if (items.length < 5) {
                const fallback = await steamlive.getRank('low', { limit: 60 }).catch(() => []);
                const merged = new Map(items.map((g) => [g.appid, g]));
                for (const g of fallback) merged.set(g.appid, g);
                items = [...merged.values()];
            }
            return buildRssXml({ title: 'SteamPlus 史低促销榜', link: 'https://hub.leansoftx.com/steamlive/rank', selfUrl: `${rssRoot()}/low.xml`, description: 'Steam 当前处于历史低价的折扣游戏（SteamLive 精选史低榜）', items: items.slice(0, 60).map((g) => ({ game: g, reasons: ['史低'] })) });
        }
        if (kind === 'free') {
            const home = await steamlive.getHome('cn').catch(() => ({ free: [] }));
            const runtimeFree = getRuntime().lastFreeGames || [];
            const merged = new Map();
            for (const g of runtimeFree) merged.set(g.appid, { game: g, reasons: ['限时免费'] });
            // 附带少量热门常驻免费游戏并在标题明确标注，绝不批量全推 600+ F2P
            for (const g of (home.free || []).slice(0, 8)) if (!merged.has(g.appid)) merged.set(g.appid, { game: g, reasons: ['热门免费'] });
            return buildRssXml({ title: 'SteamPlus 限时免费与喜加一', link: 'https://hub.leansoftx.com/steamlive/', selfUrl: `${rssRoot()}/free.xml`, description: '限时 100% 免费 / 新转免费游戏，附少量热门免费推荐（明确标注）', items: [...merged.values()].slice(0, 40) });
        }
        // sub/<token>
        const sub = store.getRssSubscription(token);
        if (!sub) return null;
        const datasets = await loadRssDatasets(sub, steamlive);
        const items = collectTargetMatches({
            kind: 'rss',
            id: token,
            appids: sub.appids || [],
            keywords: sub.keywords || [],
            rules: (sub.appids || []).map((appid) => ({ appid })),
            wishlistAppids: sub.wishlistAppids || [],
            maxPrice: sub.maxPrice,
            minDiscount: sub.minDiscount,
            free: sub.free,
            historicalLow: sub.historicalLow,
        }, { ...datasets, prevSnapshot: store.state.priceSnapshot, snapshotInitialized: true }, { applyCooldown: false, maxPerTarget: 100 });
        const name = sub.label || (sub.appids?.length ? `自选 ${sub.appids.length} 款游戏` : sub.wishlistAppids?.length ? '愿望单折扣' : '个性化规则');
        return buildRssXml({
            title: `SteamPlus 专属订阅 · ${name}`,
            link: baseLink,
            selfUrl: reqUrl || `${rssRoot()}/sub/${token}.xml`,
            description: `个人专属 RSS 规则订阅（token 即凭据，请勿公开分享）`,
            items,
        });
    }

    async function loadRssDatasets(sub, sl) {
        const tasks = [
            sl.getDeals({ sort: 'discount', size: 60, page: 1 }).then((r) => r.items).catch(() => []),
            fetchGamesMap(sl, [...(sub.appids || []), ...(sub.wishlistAppids || [])], { concurrency: 6, maxLookups: 120 }),
        ];
        tasks.push(sl.getHome('cn').catch(() => null));
        if (sub.maxPrice != null || sub.minDiscount != null) {
            tasks.push(sl.getDeals({ maxPrice: sub.maxPrice, minDiscount: sub.minDiscount || 1, size: 120 }).then((r) => r.items).catch(() => []));
        } else tasks.push(Promise.resolve([]));
        const [deals, gamesById, home, thresholdDeals] = await Promise.all(tasks);
        const lowRank = sub.historicalLow ? (home?.ranks?.low || []) : [];
        const curated = home ? [...(home.hot || []), ...(home.picks || []), ...(home.ranks?.discount || [])] : [];
        return { deals: [...deals, ...curated], gamesById, lowRank, thresholdDeals };
    }

    function isAdminAuthorized(req) {
        if (!config.adminApiToken) return { ok: false, status: 403, error: 'admin_not_configured', message: '服务端未配置 ADMIN_API_TOKEN，管理接口已禁用' };
        const h = String(req.headers.authorization || '');
        const m = h.match(/^Bearer\s+(.+)$/i);
        if (!m || !safeEqual(m[1].trim(), config.adminApiToken)) return { ok: false, status: 401, error: 'unauthorized', message: '无效的管理员 Bearer Token' };
        return { ok: true };
    }

    async function handle(req, res) {
        const sendJson = (status, obj, extra = {}) => {
            const body = Buffer.from(JSON.stringify(obj), 'utf8');
            res.writeHead(status, {
                'Content-Type': 'application/json; charset=utf-8',
                'Cache-Control': 'no-store',
                'Access-Control-Allow-Origin': '*',
                'X-Content-Type-Options': 'nosniff',
                ...extra,
            });
            res.end(req.method === 'HEAD' ? undefined : body);
        };
        const sendXml = (xml) => {
            res.writeHead(200, {
                'Content-Type': 'application/rss+xml; charset=utf-8',
                'Cache-Control': 'public, max-age=60',
                'Access-Control-Allow-Origin': '*',
                'X-Content-Type-Options': 'nosniff',
            });
            res.end(req.method === 'HEAD' ? undefined : Buffer.from(xml, 'utf8'));
        };

        let url;
        try { url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`); } catch {
            sendJson(400, { error: 'bad_request' });
            return;
        }
        const pathname = url.pathname.replace(/\/+$/, '') || '/';

        try {
            if (req.method === 'OPTIONS') {
                res.writeHead(204, {
                    'Access-Control-Allow-Origin': '*',
                    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
                    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
                    'Access-Control-Max-Age': '86400',
                });
                res.end();
                return;
            }

            if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/') {
                const html = portalHtml({ config, bot, store, runtime: getRuntime() });
                res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'SAMEORIGIN' });
                res.end(req.method === 'HEAD' ? undefined : Buffer.from(html, 'utf8'));
                return;
            }

            if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/health') {
                const discordRuleCount = config.discordWebhookUrls.length + (store.state.discordRules || []).filter((r) => r.enabled !== false).length;
                sendJson(200, {
                    ok: true,
                    uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
                    telegram: bot ? bot.status() : { configured: Boolean(config.telegramBotToken), running: false, username: null },
                    discord: { configured: discordRuleCount > 0, count: discordRuleCount },
                    subscribers: Object.keys(store.state.chats).length + Object.keys(store.state.rssTokens).length,
                    breakdown: store.stats(),
                    lastPollAt: getRuntime().lastPollAt ? new Date(getRuntime().lastPollAt).toISOString() : null,
                    lastPollSummary: getRuntime().lastPollSummary || null,
                    dataSource: config.steamliveBaseUrl,
                });
                return;
            }

            if ((req.method === 'GET' || req.method === 'HEAD') && pathname.startsWith('/rss/')) {
                const sub = pathname.slice(5);
                let xml = null;
                if (sub === 'deals.xml') xml = await buildRss('deals');
                else if (sub === 'free.xml') xml = await buildRss('free');
                else if (sub === 'low.xml') xml = await buildRss('low');
                else {
                    const m = sub.match(/^sub\/([a-f0-9]{32,64})\.xml$/i);
                    if (m && isHexToken(m[1])) xml = await buildRss('sub', m[1], `${config.publicBaseUrl}/rss/${sub}`);
                }
                if (xml === null) { sendJson(404, { error: 'rss_not_found', message: '未找到对应的 RSS 订阅（检查链接 token 是否正确）' }); return; }
                sendXml(xml);
                return;
            }

            if (req.method === 'POST' && pathname === '/api/subscribe') {
                const ip = req.socket.remoteAddress || 'unknown';
                const rl = subLimiter.hit(ip);
                if (!rl.ok) { sendJson(429, { error: 'rate_limited', message: '订阅请求过于频繁，请稍后再试' }, { 'Retry-After': String(rl.retryAfterSec) }); return; }
                if (Object.keys(store.state.rssTokens).length >= 20000) {
                    sendJson(503, { error: 'subscription_capacity_full', message: '订阅数已达容量上限，请联系管理员清理' });
                    return;
                }
                let body;
                try { body = await readJsonBody(req); } catch (err) { sendJson(err.statusCode || 400, { error: 'bad_request', message: err.message }); return; }
                const checked = validateSubscribeBody(body);
                if (checked.error) { sendJson(400, { error: checked.error, message: checked.message }); return; }
                const value = checked.value;
                if (value.wishlistSteamId) {
                    try {
                        const w = await fetchWishlist(value.wishlistSteamId, { apiKey: config.steamApiKey || '', maxItems: 300 });
                        value.wishlistAppids = w.appids;
                    } catch (err) {
                        sendJson(400, { error: 'wishlist_fetch_failed', message: err.message });
                        return;
                    }
                }
                const record = await store.createRssSubscription(value);
                // 计算当前命中预览（best-effort，数据源瞬时抖动不影响已保存订阅）
                let matchesNow = [];
                try {
                    const datasets = await loadRssDatasets(value, steamlive);
                    matchesNow = collectTargetMatches({
                        kind: 'rss', id: record.token,
                        appids: value.appids, keywords: value.keywords,
                        rules: value.appids.map((appid) => ({ appid })),
                        wishlistAppids: value.wishlistAppids,
                        maxPrice: value.maxPrice, minDiscount: value.minDiscount,
                        free: value.free, historicalLow: value.historicalLow,
                    }, { ...datasets, prevSnapshot: store.state.priceSnapshot, snapshotInitialized: true }, { applyCooldown: false, maxPerTarget: 20 })
                        .map(({ game, reasons }) => ({ appid: game.appid, title: game.title, priceCny: game.priceCny, discount: game.discount, steamUrl: game.steamUrl, reasons }));
                } catch { /* ignore preview errors */ }
                const localRss = `${config.publicBaseUrl}/rss/sub/${record.token}.xml`;
                sendJson(201, {
                    token: record.token,
                    rssUrl: localRss,
                    publicRssUrl: config.rssPublicBaseUrl ? `${rssRoot()}/sub/${record.token}.xml` : null,
                    matchesNow,
                });
                return;
            }

            if (pathname.startsWith('/api/admin/')) {
                const auth = isAdminAuthorized(req);
                if (!auth.ok) { sendJson(auth.status, { ok: false, error: auth.error, message: auth.message }); return; }

                if (req.method === 'POST' && pathname === '/api/admin/check') {
                    const result = await runCheck({ manual: true });
                    sendJson(200, { ok: true, ...result });
                    return;
                }

                if (pathname === '/api/admin/discord') {
                    if (req.method === 'GET') {
                        sendJson(200, { ok: true, rules: (store.state.discordRules || []).map((r) => ({ ...r, webhookUrl: String(r.webhookUrl).replace(/(webhooks\/\d+\/).+/, '$1***') })) });
                        return;
                    }
                    if (req.method === 'POST') {
                        const body = await readJsonBody(req);
                        if (!isValidDiscordWebhookUrl(body.webhookUrl)) {
                            sendJson(400, { ok: false, error: 'invalid_webhook_url', message: 'webhookUrl 必须是合法的 https://discord.com/api/webhooks/<id>/<token> 地址' });
                            return;
                        }
                        const id = body.id && /^[a-zA-Z0-9_-]{1,40}$/.test(body.id) ? body.id : `dc_${crypto.randomBytes(5).toString('hex')}`;
                        const rule = {
                            id,
                            webhookUrl: body.webhookUrl,
                            enabled: body.enabled !== false,
                            minDiscount: body.minDiscount != null && Number.isFinite(Number(body.minDiscount)) ? Number(body.minDiscount) : null,
                            maxPrice: body.maxPrice != null && Number.isFinite(Number(body.maxPrice)) ? Number(body.maxPrice) : null,
                            appids: Array.isArray(body.appids) ? body.appids.filter((n) => Number.isInteger(n) && n > 0).slice(0, 100) : [],
                            free: Boolean(body.free),
                            historicalLow: Boolean(body.historicalLow),
                        };
                        await store.update((s) => {
                            s.discordRules = (s.discordRules || []).filter((r) => r.id !== id);
                            s.discordRules.push(rule);
                        });
                        sendJson(200, { ok: true, id, rule: { ...rule, webhookUrl: rule.webhookUrl.replace(/(webhooks\/\d+\/).+/, '$1***') } });
                        return;
                    }
                    if (req.method === 'DELETE') {
                        const id = url.searchParams.get('id');
                        await store.update((s) => { s.discordRules = (s.discordRules || []).filter((r) => r.id !== id); });
                        sendJson(200, { ok: true, deleted: id });
                        return;
                    }
                }
            }

            sendJson(404, { error: 'not_found' });
        } catch (err) {
            sendJson(err.statusCode || 502, { error: 'upstream_error', message: `处理请求失败：${String(err.message || err).slice(0, 200)}` });
        }
    }

    return http.createServer((req, res) => {
        handle(req, res).catch(() => {
            try {
                if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
                res.end(JSON.stringify({ error: 'internal_error' }));
            } catch { /* ignore */ }
        });
    });
}
