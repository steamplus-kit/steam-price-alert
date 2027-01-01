import { fetchWishlist, isLimitedTimeFree, isHistoricalLowPrice } from './steamlive.mjs';

export function escapeHtml(value) {
    return String(value == null ? '' : value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

const money = (v) => (v == null || !Number.isFinite(Number(v)) ? '—' : `¥${Number(v).toFixed(2)}`);
const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class TelegramApiError extends Error {
    constructor(message, { status = 0, errorCode = 0, retryAfter = null, description = '' } = {}) {
        super(message);
        this.name = 'TelegramApiError';
        this.status = status || errorCode;
        this.errorCode = errorCode || status;
        this.retryAfter = retryAfter;
        this.description = description;
    }
}

export const BOT_COMMANDS = [
    { command: 'start', description: '开始 / 深链快捷订阅' },
    { command: 'subscribe', description: '订阅游戏：/subscribe 游戏名或appid [最高价]' },
    { command: 'unsubscribe', description: '退订游戏（不带参数弹出选择）' },
    { command: 'list', description: '查看我的订阅与快捷退订按钮' },
    { command: 'free', description: '开关限时免费/喜加一提醒' },
    { command: 'low', description: '开关史低促销提醒' },
    { command: 'threshold', description: '全局降价阈值：/threshold 20 [最低折扣]' },
    { command: 'wishlist', description: '导入 Steam 愿望单或 appid 列表' },
    { command: 'deals', description: '查看当前热门折扣 Top 5（封面图）' },
    { command: 'bindchannel', description: '在频道内绑定精选促销广播' },
    { command: 'help', description: '查看帮助' },
];

export function parseDeepLinkPayload(payload) {
    const p = String(payload || '').trim();
    if (!p || !/^[A-Za-z0-9_-]{1,64}$/.test(p)) return { type: 'welcome' };
    const gm = p.match(/^g_(\d{1,10})$/i);
    if (gm) return { type: 'game', appid: Number(gm[1]) };
    if (p === 'free') return { type: 'free' };
    if (p === 'low') return { type: 'low' };
    if (p === 'help') return { type: 'help' };
    return { type: 'welcome' };
}

/**
 * 零三方依赖 Telegram Bot（长轮询 getUpdates + 限速发送队列 + 429 retry_after + HTML 严格转义）。
 */
export class TelegramBot {
    constructor({
        token = '',
        config = {},
        store,
        steamlive,
        fetchImpl = fetch,
        logger = console,
        apiBase,
        longPollTimeoutSec = 25,
        globalGapMs = 35,
        chatGapMs = 1000,
        sleep = defaultSleep,
        sdkPreview = null,
        wishlistFetcher = null,
        maxSendRetries = 3,
    } = {}) {
        this.token = token || config.telegramBotToken || '';
        this.config = config;
        this.store = store;
        this.steamlive = steamlive;
        this.fetchImpl = fetchImpl;
        this.logger = logger;
        this.apiBase = (apiBase || config.telegramApiBase || 'https://api.telegram.org').replace(/\/+$/, '');
        this.longPollTimeoutSec = longPollTimeoutSec;
        this.globalGapMs = globalGapMs;
        this.chatGapMs = chatGapMs;
        this.sleep = sleep;
        this.sdkPreview = sdkPreview;
        this.wishlistFetcher = wishlistFetcher;
        this.maxSendRetries = maxSendRetries;

        this.configured = Boolean(this.token);
        this.running = false;
        this.username = '';
        this.botId = 0;
        this.offset = Number(store?.state?.botOffset || 0);
        this.lastPollAt = null;
        this.lastError = null;
        this._abort = new AbortController();
        this._loopPromise = null;
        this._sendTail = Promise.resolve();
        this._lastGlobalAt = 0;
        this._lastChatAt = new Map();
    }

    status() {
        return { configured: this.configured, running: this.running, username: this.username || null };
    }

    async _rawApi(method, payload = {}, { timeoutMs = 15000, signal = null } = {}) {
        const url = `${this.apiBase}/bot${this.token}/${method}`;
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(new Error('Telegram request timeout')), timeoutMs);
        const onAbort = () => ctrl.abort();
        if (signal) {
            if (signal.aborted) ctrl.abort();
            else signal.addEventListener('abort', onAbort, { once: true });
        }
        try {
            const res = await this.fetchImpl(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload),
                signal: ctrl.signal,
            });
            const text = await res.text();
            let body;
            try { body = JSON.parse(text); } catch { body = { ok: false, description: text.slice(0, 200) }; }
            if (!res.ok || body.ok === false) {
                const retryAfter = body?.parameters?.retry_after != null ? Number(body.parameters.retry_after) : null;
                throw new TelegramApiError(`Telegram ${method} failed (${res.status}): ${body.description || ''}`, {
                    status: res.status,
                    errorCode: body.error_code || res.status,
                    retryAfter: Number.isFinite(retryAfter) ? retryAfter : null,
                    description: body.description || '',
                });
            }
            return body.result;
        } finally {
            clearTimeout(timer);
            if (signal) signal.removeEventListener('abort', onAbort);
        }
    }

    /** 普通 API（getUpdates / getMe / deleteWebhook / setMyCommands / answerCallbackQuery）。 */
    api(method, payload = {}, opts = {}) {
        return this._rawApi(method, payload, opts);
    }

    /** 发送队列：全局间隔 >= globalGapMs（默认 35ms），同 chat 间隔 >= chatGapMs（默认 1s），内置 429 retry_after 重试。 */
    _enqueue(chatId, fn) {
        const run = this._sendTail.then(async () => {
            if (this.globalGapMs > 0 || this.chatGapMs > 0) {
                const now = Date.now();
                const waitGlobal = this.globalGapMs - (now - this._lastGlobalAt);
                const lastChat = this._lastChatAt.get(String(chatId)) || 0;
                const waitChat = this.chatGapMs - (now - lastChat);
                const delay = Math.max(0, waitGlobal, waitChat);
                if (delay > 0) await this.sleep(delay);
            }
            const ts = Date.now();
            this._lastGlobalAt = ts;
            this._lastChatAt.set(String(chatId), ts);
            return fn();
        });
        this._sendTail = run.then(() => {}, () => {});
        return run;
    }

    async _callSendWithRetry(method, payload, chatId) {
        let attempt = 0;
        while (true) {
            try {
                return await this._rawApi(method, payload, { timeoutMs: 20000 });
            } catch (err) {
                const is429 = err.status === 429 || err.errorCode === 429;
                if (is429 && attempt < this.maxSendRetries) {
                    attempt += 1;
                    const waitSec = err.retryAfter != null ? Math.max(0, err.retryAfter) : 1;
                    this.logger.warn?.(`[telegram] 429 限流，${waitSec}s 后重试 ${method} (chat=${chatId})`);
                    await this.sleep(waitSec * 1000 + 20);
                    continue;
                }
                throw err;
            }
        }
    }

    async sendMessage(chatId, text, { replyMarkup = null, parseMode = 'HTML' } = {}) {
        const chunks = [];
        const str = String(text || '');
        for (let i = 0; i < str.length; i += 4000) chunks.push(str.slice(i, i + 4000));
        if (!chunks.length) chunks.push('');
        let lastResult = null;
        for (let i = 0; i < chunks.length; i += 1) {
            const payload = {
                chat_id: chatId,
                text: chunks[i],
                ...(parseMode ? { parse_mode: parseMode } : {}),
                disable_web_page_preview: true,
                ...(replyMarkup && i === chunks.length - 1 ? { reply_markup: replyMarkup } : {}),
            };
            lastResult = await this._enqueue(chatId, () => this._callSendWithRetry('sendMessage', payload, chatId));
        }
        return lastResult;
    }

    async sendPhoto(chatId, photo, caption, { replyMarkup = null } = {}) {
        const payload = {
            chat_id: chatId,
            photo: String(photo || ''),
            caption: String(caption || '').slice(0, 1024),
            parse_mode: 'HTML',
            ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
        };
        return this._enqueue(chatId, () => this._callSendWithRetry('sendPhoto', payload, chatId));
    }

    /** 封面图 URL 被拒或下载失败时自动降级纯文本 sendMessage。 */
    async sendPhotoWithFallback(chatId, photo, caption, opts = {}) {
        if (photo) {
            try {
                return await this.sendPhoto(chatId, photo, caption, opts);
            } catch (err) {
                this.logger.warn?.(`[telegram] sendPhoto 失败，降级 sendMessage：${err.message}`);
            }
        }
        return this.sendMessage(chatId, caption, opts);
    }

    async start() {
        if (!this.configured) {
            this.logger.info?.('[telegram] 未配置 TELEGRAM_BOT_TOKEN：Bot 暂不启动（RSS / Discord / HTTP 订阅门户照常运行）。在 .env 填入 BotFather Token 并重启即可上线。');
            return false;
        }
        this._abort = new AbortController();
        try {
            const me = await this.api('getMe', {});
            this.botId = me.id;
            this.username = me.username || '';
            await this.api('deleteWebhook', { drop_pending_updates: false });
            await this.api('setMyCommands', { commands: BOT_COMMANDS });
        } catch (err) {
            this.lastError = err.message;
            this.logger.error?.(`[telegram] 初始化失败（getMe/deleteWebhook/setMyCommands）：${err.message}。请检查 TELEGRAM_BOT_TOKEN 是否有效、网络是否可访问 api.telegram.org。`);
            this.running = false;
            return false;
        }
        this.running = true;
        this._loopPromise = this._pollLoop();
        this.logger.info?.(`[telegram] Bot 已启动：@${this.username}（long polling timeout=${this.longPollTimeoutSec}s）`);
        return true;
    }

    async stop() {
        this.running = false;
        this._abort.abort();
        if (this._loopPromise) await Promise.race([this._loopPromise, this.sleep(1500)]);
    }

    async _pollLoop() {
        let backoffMs = 1000;
        while (this.running) {
            try {
                await this.pollOnce();
                backoffMs = 1000;
            } catch (err) {
                if (!this.running || err.name === 'AbortError' || this._abort.signal.aborted) break;
                this.lastError = err.message;
                if (err.status === 409 || err.errorCode === 409) {
                    this.logger.error?.(`[telegram] 409 Conflict：同一 Token 已有另一个 getUpdates 实例在运行（或 Webhook 未释放）。30s 后重试，请只保留一个 Bot 进程。${err.description || ''}`);
                    await this.sleep(30000);
                } else {
                    this.logger.warn?.(`[telegram] getUpdates 异常：${err.message}，${backoffMs}ms 后重试`);
                    await this.sleep(backoffMs);
                    backoffMs = Math.min(backoffMs * 2, 30000);
                }
            }
        }
    }

    /** 单次长轮询拉取并处理，成功后 offset = max(update_id) + 1 确认。 */
    async pollOnce({ timeout = this.longPollTimeoutSec, limit = 100 } = {}) {
        const payload = {
            timeout,
            limit,
            allowed_updates: ['message', 'channel_post', 'callback_query'],
        };
        if (this.offset > 0) payload.offset = this.offset;
        const updates = await this.api('getUpdates', payload, {
            timeoutMs: (timeout + 15) * 1000,
            signal: this._abort.signal,
        });
        this.lastPollAt = Date.now();
        if (!Array.isArray(updates) || !updates.length) return updates || [];
        for (const update of updates) {
            try {
                await this.handleUpdate(update);
            } catch (err) {
                this.logger.error?.(`[telegram] 处理 update ${update.update_id} 出错：${err.message}`);
            }
        }
        const maxId = Math.max(...updates.map((u) => Number(u.update_id) || 0));
        this.offset = maxId + 1;
        if (this.store?.update) await this.store.update((s) => { s.botOffset = this.offset; });
        else if (this.store?.state) this.store.state.botOffset = this.offset;
        return updates;
    }

    async safeGetGame(appid) {
        try {
            const g = await this.steamlive.getGame(appid);
            if (g) return g;
        } catch { /* fallback */ }
        if (this.sdkPreview) {
            try {
                const extra = await this.sdkPreview(appid);
                if (extra?.steamLiveGame) {
                    const s = extra.steamLiveGame;
                    return { appid, title: s.titleCn || s.title || String(appid), titleEn: s.title, priceCny: s.priceCny, originalCny: s.originalCny, discount: s.discount, header: s.header, lowestCny: s.lowestCny, steamUrl: s.steamUrl || `https://store.steampowered.com/app/${appid}/` };
                }
            } catch { /* ignore */ }
        }
        return null;
    }

    async sdkExtraSafe(appid) {
        if (!this.sdkPreview) return null;
        try { return await this.sdkPreview(appid); } catch { return null; }
    }

    gameSummaryText(game, reasons = [], extra = null) {
        const label = isLimitedTimeFree(game) ? '🆓 限时免费' : isHistoricalLowPrice(game) ? '🏆 史低特惠' : '🔥 折扣';
        const lines = [
            `${label} <b><a href="${escapeHtml(game.steamUrl || `https://store.steampowered.com/app/${game.appid}/`)}">${escapeHtml(game.title)}</a></b>`,
            `价格：<b>${money(game.priceCny)}</b>${game.originalCny != null ? `（原价 ${money(game.originalCny)}，-${Math.round(game.discount)}%）` : ''}`,
        ];
        if (game.lowestCny != null) lines.push(`史低参考：${money(game.lowestCny)}${game.lowestRegion ? `（${escapeHtml(game.lowestRegion)}）` : ''}`);
        if (extra?.history?.isHistoricalLow) lines.push('✅ steam-sdk 历史价校验：当前为史低');
        else if (extra?.steamPrice && extra.steamPrice.final != null) lines.push(`steam-sdk 实时商店价：${money(extra.steamPrice.final)}`);
        if (reasons.length) lines.push(`命中：${escapeHtml(reasons.join('、'))}`);
        return lines.join('\n');
    }

    gameKeyboard(game) {
        return {
            inline_keyboard: [
                [
                    { text: '🎮 Steam 商店', url: game.steamUrl || `https://store.steampowered.com/app/${game.appid}/` },
                    { text: '退订该游戏', callback_data: `unsub:${game.appid}` },
                ],
            ],
        };
    }

    async sendHelp(chatId) {
        return this.sendMessage(chatId, [
            '<b>🎮 SteamPlus 降价订阅助手 · 使用帮助</b>',
            '支持游戏名 / AppID / 价格阈值 / 史低 / 限时免费 / Steam 愿望单订阅，数据来自本机 SteamLive。',
            '',
            '<b>常用命令</b>',
            '/subscribe 游戏名或appid [最高价] — 如 <code>/subscribe 550 10</code> 或 <code>/subscribe 黑神话悟空 200</code>',
            '/list — 我的订阅列表（带一键退订按钮）',
            '/unsubscribe [appid] — 退订指定游戏',
            '/free — 开关限时免费提醒（只推 100% 折扣/新转免费，不刷常驻 F2P）',
            '/low — 开关史低促销提醒',
            '/threshold 价格 [最低折扣] — 如 <code>/threshold 20 50</code>，取消发 <code>/threshold off</code>',
            '/wishlist SteamID64或appid列表 — 导入愿望单，如 <code>/wishlist 550,413150</code>',
            '/deals — 热门折扣 Top 5（带封面图）',
            '',
            '<b>频道精选广播</b>',
            '把 Bot 拉进你的公开频道并设为管理员（开启发消息权限），在频道发 <code>/bindchannel</code> 即可绑定，或 <code>/bindchannel 100 70</code> 指定最高价 ¥100 / 最低折扣 70%。发 <code>/getid</code> 可查看频道 chat_id。',
            '深链直达：<code>https://t.me/' + escapeHtml(this.username || 'your_bot') + '?start=g_550</code>',
        ].join('\n'));
    }

    async sendList(chatId, page = 0) {
        const chat = this.store.getChat(chatId);
        const perPage = 6;
        const pages = Math.max(1, Math.ceil(chat.rules.length / perPage));
        const p = Math.max(0, Math.min(pages - 1, page));
        const slice = chat.rules.slice(p * perPage, p * perPage + perPage);
        const lines = [
            `<b>📋 我的订阅</b>（共 ${chat.rules.length} 款指定游戏${pages > 1 ? ` · 第 ${p + 1}/${pages} 页` : ''}）`,
            `限时免费提醒：${chat.free ? '✅ 已开启' : '❌ 未开启'} ｜ 史低提醒：${chat.low ? '✅ 已开启' : '❌ 未开启'}`,
            `全局阈值：${chat.maxPrice != null ? `¥${chat.maxPrice}` : '未设'} / 最低折扣 ${chat.minDiscount != null ? `${chat.minDiscount}%` : '不限'}`,
            `愿望单导入：${(chat.wishlistAppids || []).length} 款`,
        ];
        const keyboardRows = [];
        for (const rule of slice) {
            const g = await this.safeGetGame(rule.appid);
            const title = g ? g.title : `AppID ${rule.appid}`;
            const cond = [
                rule.maxPrice != null ? `≤¥${rule.maxPrice}` : '',
                rule.minDiscount != null ? `折扣≥${rule.minDiscount}%` : '',
                rule.onlyHistoricalLow ? '仅史低' : '',
            ].filter(Boolean).join(' ') || '降价即提醒';
            const cur = g ? `${money(g.priceCny)} (-${Math.round(g.discount)}%)` : '';
            lines.push(`• <b>${escapeHtml(title)}</b> (<code>${rule.appid}</code>) — ${cond} ${escapeHtml(cur)}`);
            keyboardRows.push([{ text: `❌ 退订 ${title.slice(0, 22)}`, callback_data: `unsub:${rule.appid}` }]);
        }
        if (!chat.rules.length) lines.push('\n暂无指定游戏订阅，试试 /subscribe 550 10 或点击商店深链。');
        if (pages > 1) {
            const nav = [];
            if (p > 0) nav.push({ text: '⬅ 上一页', callback_data: `list:${p - 1}` });
            if (p < pages - 1) nav.push({ text: '下一页 ➡', callback_data: `list:${p + 1}` });
            keyboardRows.push(nav);
        }
        keyboardRows.push([
            { text: chat.free ? '关闭免费提醒' : '开启免费提醒', callback_data: 'toggle:free' },
            { text: chat.low ? '关闭史低提醒' : '开启史低提醒', callback_data: 'toggle:low' },
        ]);
        return this.sendMessage(chatId, lines.join('\n'), { replyMarkup: { inline_keyboard: keyboardRows } });
    }

    async handleUpdate(update) {
        if (update.callback_query) return this.handleCallbackQuery(update.callback_query);
        if (update.message) return this.handleMessage(update.message, false);
        if (update.channel_post) return this.handleMessage(update.channel_post, true);
        return undefined;
    }

    async handleMessage(msg, isChannelPost = false) {
        const chatId = msg.chat?.id;
        if (chatId === undefined || chatId === null) return;
        const text = String(msg.text || msg.caption || '').trim();
        if (!text.startsWith('/')) return;
        const m = text.match(/^\/([A-Za-z_]+)(?:@([A-Za-z0-9_]+))?(?:\s+([\s\S]*))?$/);
        if (!m) return;
        const cmd = m[1].toLowerCase();
        if (m[2] && this.username && m[2].toLowerCase() !== this.username.toLowerCase()) return;
        const args = (m[3] || '').trim();
        const isChannel = isChannelPost || msg.chat.type === 'channel';
        const channelOnlyCmds = new Set(['bindchannel', 'unbindchannel', 'getid', 'id', 'help', 'start']);

        if (isChannel && !channelOnlyCmds.has(cmd)) {
            return this.sendMessage(chatId, '频道内支持 /bindchannel [最低折扣或最高价]、/unbindchannel、/getid。个人订阅请私聊 Bot。');
        }

        switch (cmd) {
            case 'start': {
                const deep = parseDeepLinkPayload(args.split(/\s+/)[0]);
                if (deep.type === 'game') {
                    await this.store.upsertRule(chatId, { appid: deep.appid });
                    const g = await this.safeGetGame(deep.appid);
                    const extra = await this.sdkExtraSafe(deep.appid);
                    const body = g
                        ? `✅ 已通过深链订阅游戏！\n\n${this.gameSummaryText(g, ['游戏降价'], extra)}`
                        : `✅ 已订阅游戏 AppID <code>${deep.appid}</code>，促销时自动通知你。`;
                    return this.sendMessage(chatId, body, g ? { replyMarkup: this.gameKeyboard(g) } : {});
                }
                if (deep.type === 'free') {
                    await this.store.updateChat(chatId, (c) => { c.free = true; });
                    return this.sendMessage(chatId, '🆓 已开启<b>限时免费 / 喜加一</b>提醒！只推送 100% 折扣限时免费与新转免费游戏，不会用常驻 F2P 刷屏。');
                }
                if (deep.type === 'low') {
                    await this.store.updateChat(chatId, (c) => { c.low = true; });
                    return this.sendMessage(chatId, '🏆 已开启<b>史低促销</b>提醒！有游戏降至史低且正在打折时通知你。');
                }
                if (deep.type === 'help') return this.sendHelp(chatId);
                await this.store.ensureChat(chatId, msg.from?.username || '');
                return this.sendMessage(chatId, [
                    '👋 欢迎使用 <b>SteamPlus 降价订阅助手</b>！',
                    '数据直连本机 SteamLive（万款游戏实时折扣、14 区比价与史低）。',
                    '',
                    '• 订阅游戏：<code>/subscribe 550 10</code> 或 <code>/subscribe 黑神话悟空 200</code>',
                    '• 价格阈值：<code>/threshold 20 50</code>（所有降到 ¥20 内且折扣≥50% 的游戏）',
                    '• 愿望单：<code>/wishlist 你的SteamID64</code>',
                    '• 免费/史低开关与热门榜单：点击下方按钮',
                ].join('\n'), {
                    replyMarkup: {
                        inline_keyboard: [
                            [
                                { text: '🆓 开启限时免费提醒', callback_data: 'set:free' },
                                { text: '🏆 开启史低提醒', callback_data: 'set:low' },
                            ],
                            [
                                { text: '📋 我的订阅', callback_data: 'list:0' },
                                { text: '🔥 热门折扣', callback_data: 'deals' },
                            ],
                            [{ text: '❓ 使用帮助', callback_data: 'help' }],
                        ],
                    },
                });
            }
            case 'help': return this.sendHelp(chatId);
            case 'subscribe': return this.cmdSubscribe(chatId, args);
            case 'unsubscribe': {
                if (args && /^\d+$/.test(args)) {
                    await this.store.removeRule(chatId, Number(args));
                    return this.sendMessage(chatId, `✅ 已退订 AppID <code>${Number(args)}</code>。`, { replyMarkup: { inline_keyboard: [[{ text: '📋 查看剩余订阅', callback_data: 'list:0' }]] } });
                }
                return this.sendList(chatId, 0);
            }
            case 'list': return this.sendList(chatId, 0);
            case 'free': {
                const next = !(this.store.getChat(chatId).free);
                await this.store.updateChat(chatId, (c) => { c.free = next; });
                return this.sendMessage(chatId, next ? '🆓 限时免费提醒已<b>开启</b>（仅推限时 100% 免费 / 新转免费，不推常驻 F2P）。' : '限时免费提醒已<b>关闭</b>。');
            }
            case 'low': {
                const next = !(this.store.getChat(chatId).low);
                await this.store.updateChat(chatId, (c) => { c.low = next; });
                return this.sendMessage(chatId, next ? '🏆 史低促销提醒已<b>开启</b>。' : '史低促销提醒已<b>关闭</b>。');
            }
            case 'threshold': return this.cmdThreshold(chatId, args);
            case 'wishlist': return this.cmdWishlist(chatId, args);
            case 'deals': return this.cmdDeals(chatId);
            case 'bindchannel': {
                const maxP = args && Number.isFinite(Number(args.split(/\s+/)[0])) ? Number(args.split(/\s+/)[0]) : null;
                const minD = args && args.includes(' ') && Number.isFinite(Number(args.split(/\s+/)[1])) ? Number(args.split(/\s+/)[1]) : null;
                await this.store.update((s) => {
                    const prev = s.channels[String(chatId)] || {};
                    s.channels[String(chatId)] = {
                        chatId: String(chatId),
                        title: msg.chat.title || msg.chat.username || String(chatId),
                        maxPrice: maxP != null && maxP > 0 ? maxP : null,
                        minDiscount: minD != null ? minD : (prev.minDiscount != null ? prev.minDiscount : (this.config.channelBroadcastMinDiscount ?? 50)),
                        boundAt: Date.now(),
                    };
                });
                return this.sendMessage(chatId, `✅ 已绑定本频道/群组接收<b>精选促销广播</b>！\nchat_id: <code>${chatId}</code>\n最低折扣阈值：${minD != null ? minD : (this.config.channelBroadcastMinDiscount ?? 50)}%${maxP != null ? `\n附加最高价格：¥${maxP}` : ''}\n请确保 Bot 保持管理员身份并开启「发消息」权限。`);
            }
            case 'unbindchannel': {
                await this.store.update((s) => { delete s.channels[String(chatId)]; });
                return this.sendMessage(chatId, '✅ 已解绑本频道的周期精选广播。');
            }
            case 'getid':
            case 'id': {
                return this.sendMessage(chatId, `本聊天 chat_id：<code>${chatId}</code>${msg.from?.id ? `\n你的 user_id：<code>${msg.from.id}</code>` : ''}`);
            }
            default:
                return this.sendMessage(chatId, '未识别命令，发送 /help 查看支持的指令。');
        }
    }

    async cmdSubscribe(chatId, args) {
        if (!args) return this.sendMessage(chatId, '用法：<code>/subscribe 游戏名或appid [最高价CNY]</code>\n例如 <code>/subscribe 550 10</code> 或 <code>/subscribe 黑神话悟空 200</code>');
        let query = args;
        let maxPrice = null;
        const m = args.match(/^([\s\S]+?)\s+(\d+(?:\.\d+)?)$/);
        if (m) {
            const p = Number(m[2]);
            if (p > 0 && p <= 1e6) { query = m[1].trim(); maxPrice = p; }
        }
        await this.store.ensureChat(chatId, '');

        let games = [];
        if (/^\d{1,10}$/.test(query)) {
            const g = await this.safeGetGame(Number(query));
            games = g ? [g] : [{ appid: Number(query), title: `App ${query}`, priceCny: null, discount: 0, steamUrl: `https://store.steampowered.com/app/${query}/` }];
        } else {
            try { games = await this.steamlive.searchGames(query); } catch (err) {
                this.logger.warn?.(`[telegram] 搜索失败：${err.message}`);
                return this.sendMessage(chatId, `搜索「${escapeHtml(query)}」暂时失败，请稍后重试或直接输入数字 AppID。`);
            }
        }
        if (!games.length) return this.sendMessage(chatId, `未找到与「<b>${escapeHtml(query)}</b>」匹配的游戏，试试英文原名或 AppID。`);

        const exact = games.find((g) => g.title === query || (g.titleEn && g.titleEn.toLowerCase() === query.toLowerCase()));
        if (games.length > 1 && !exact) {
            const top = games.slice(0, 5);
            const rows = top.map((g) => [{
                text: `${g.title.slice(0, 28)}${g.priceCny != null ? ` · ${money(g.priceCny)}` : ''}`.slice(0, 60),
                callback_data: `sub:${g.appid}${maxPrice != null ? `:${maxPrice}` : ''}`,
            }]);
            return this.sendMessage(chatId, `找到多个与「<b>${escapeHtml(query)}</b>」相关的游戏，请点击要订阅的一款${maxPrice != null ? `（阈值 ¥${maxPrice}）` : ''}：`, { replyMarkup: { inline_keyboard: rows } });
        }

        const game = exact || games[0];
        await this.store.upsertRule(chatId, { appid: game.appid, maxPrice });
        const detail = (await this.safeGetGame(game.appid)) || game;
        const extra = await this.sdkExtraSafe(detail.appid);
        const cond = maxPrice != null ? `（目标：价格 ≤ ¥${maxPrice}）` : '（目标：促销降价或特惠时提醒）';
        return this.sendMessage(chatId, `✅ 已订阅！${cond}\n\n${this.gameSummaryText(detail, [], extra)}`, { replyMarkup: this.gameKeyboard(detail) });
    }

    async cmdThreshold(chatId, args) {
        if (!args || /^(off|cancel|取消|关闭|0)$/i.test(args)) {
            await this.store.updateChat(chatId, (c) => { c.maxPrice = null; c.minDiscount = null; });
            return this.sendMessage(chatId, '✅ 已取消全局价格阈值提醒。');
        }
        const parts = args.split(/\s+/);
        const maxPrice = Number(parts[0]);
        const minDiscount = parts[1] !== undefined ? Number(parts[1]) : null;
        if (!Number.isFinite(maxPrice) || maxPrice <= 0 || maxPrice > 1e6) {
            return this.sendMessage(chatId, '价格阈值需为 0~1000000 之间的数字。例如 <code>/threshold 20 50</code> 或 <code>/threshold off</code>');
        }
        if (minDiscount != null && (!Number.isFinite(minDiscount) || minDiscount < 0 || minDiscount > 100)) {
            return this.sendMessage(chatId, '最低折扣需在 0~100 之间（如 50 表示至少五折）。');
        }
        await this.store.updateChat(chatId, (c) => { c.maxPrice = maxPrice; c.minDiscount = minDiscount; });
        return this.sendMessage(chatId, `✅ 已设置全局促销阈值：<b>现价 ≤ ¥${maxPrice}</b>${minDiscount != null ? ` 且 <b>折扣 ≥ ${minDiscount}%</b>` : ''}。命中时会聚合推送给你。`);
    }

    async cmdWishlist(chatId, args) {
        if (!args) return this.sendMessage(chatId, '用法：\n• <code>/wishlist 7656119xxxxxxxxxx</code>（17 位 SteamID64，需愿望单公开）\n• <code>/wishlist 550,413150,2358720</code>（直接导入 appid 列表）');
        try {
            let ids = [];
            let steamId = '';
            if (/^\d+([\s,，]+\d+)*$/.test(args)) {
                ids = [...new Set(args.split(/[\s,，]+/).map(Number).filter((n) => Number.isInteger(n) && n > 0 && n < 1e9))].slice(0, 500);
            } else if (this.wishlistFetcher) {
                const r = await this.wishlistFetcher(args);
                ids = r.appids || r || [];
                steamId = r.steamId || '';
            } else {
                const r = await fetchWishlist(args, { apiKey: this.config.steamApiKey || '' });
                ids = r.appids;
                steamId = r.steamId;
            }
            if (!ids.length) throw new Error('未解析到有效的游戏 AppID');
            await this.store.updateChat(chatId, (c) => {
                c.wishlistAppids = [...new Set([...(c.wishlistAppids || []), ...ids])].slice(0, 500);
                if (steamId) c.wishlistSteamId = steamId;
            });
            return this.sendMessage(chatId, `✅ 已导入愿望单！本次新增/合并 <b>${ids.length}</b> 款，当前共跟踪 <b>${this.store.getChat(chatId).wishlistAppids.length}</b> 款愿望单游戏。它们进入折扣时会推送给你。`);
        } catch (err) {
            return this.sendMessage(chatId, `⚠️ 愿望单导入失败：${escapeHtml(err.message)}\n也可以直接发 <code>/wishlist 550,413150</code> 粘贴 AppID 列表。`);
        }
    }

    async cmdDeals(chatId) {
        let items = [];
        try {
            const res = await this.steamlive.getDeals({ sort: 'discount', size: 30, minDiscount: 40 });
            items = (res.items || []).filter((g) => g.discount > 0).slice(0, 5);
        } catch (err) {
            return this.sendMessage(chatId, `获取折扣榜暂时失败：${escapeHtml(err.message)}`);
        }
        if (!items.length) return this.sendMessage(chatId, '暂时没有可用的折扣数据，请稍后再试。');
        await this.sendMessage(chatId, `🔥 <b>当前热门折扣 Top ${items.length}</b>（来自 SteamLive）`);
        let count = 0;
        for (const g of items) {
            const caption = `${isLimitedTimeFree(g) ? '🆓' : '🔥'} <b>${escapeHtml(g.title)}</b>  -${Math.round(g.discount)}%\n现价 <b>${money(g.priceCny)}</b>${g.originalCny != null ? `（原价 ${money(g.originalCny)}）` : ''}${g.lowestCny != null ? ` · 史低参考 ${money(g.lowestCny)}` : ''}`;
            const markup = {
                inline_keyboard: [[
                    { text: '查看 Steam 商店', url: g.steamUrl || `https://store.steampowered.com/app/${g.appid}/` },
                    { text: '订阅该游戏', callback_data: `sub:${g.appid}` },
                ]],
            };
            await this.sendPhotoWithFallback(chatId, g.header, caption, { replyMarkup: markup });
            count += 1;
        }
        return count;
    }

    async handleCallbackQuery(cq) {
        // 每个 callback_query 都必须尽快 answerCallbackQuery
        try { await this.api('answerCallbackQuery', { callback_query_id: cq.id }); } catch { /* best effort */ }
        const data = String(cq.data || '');
        const chatId = cq.message?.chat?.id ?? cq.from?.id;
        if (chatId === undefined || chatId === null) return;

        if (data.startsWith('sub:')) {
            const [, idStr, priceStr] = data.split(':');
            const appid = Number(idStr);
            const maxPrice = priceStr && Number(priceStr) > 0 ? Number(priceStr) : null;
            if (Number.isInteger(appid) && appid > 0) {
                await this.store.upsertRule(chatId, { appid, maxPrice });
                const g = await this.safeGetGame(appid);
                const text = g ? `✅ 已订阅！\n\n${this.gameSummaryText(g, [])}` : `✅ 已订阅游戏 AppID <code>${appid}</code>`;
                return this.sendMessage(chatId, text, g ? { replyMarkup: this.gameKeyboard(g) } : {});
            }
        }
        if (data.startsWith('unsub:')) {
            const appid = Number(data.slice(6));
            await this.store.removeRule(chatId, appid);
            return this.sendMessage(chatId, `✅ 已退订 <code>${appid}</code>。`, { replyMarkup: { inline_keyboard: [[{ text: '📋 查看我的订阅', callback_data: 'list:0' }]] } });
        }
        if (data === 'toggle:free' || data === 'set:free') {
            const cur = this.store.getChat(chatId).free;
            const next = data === 'set:free' ? true : !cur;
            await this.store.updateChat(chatId, (c) => { c.free = next; });
            return this.sendMessage(chatId, next ? '🆓 限时免费提醒已开启。' : '限时免费提醒已关闭。');
        }
        if (data === 'toggle:low' || data === 'set:low') {
            const cur = this.store.getChat(chatId).low;
            const next = data === 'set:low' ? true : !cur;
            await this.store.updateChat(chatId, (c) => { c.low = next; });
            return this.sendMessage(chatId, next ? '🏆 史低促销提醒已开启。' : '史低促销提醒已关闭。');
        }
        if (data.startsWith('list')) {
            const p = Number(data.split(':')[1] || 0);
            return this.sendList(chatId, Number.isFinite(p) ? p : 0);
        }
        if (data === 'deals') return this.cmdDeals(chatId);
        if (data === 'help') return this.sendHelp(chatId);
        return undefined;
    }

    /** 聚合推送：一次周期命中多款时按组发送摘要（每组 ≤8 款且 <4096 字符），返回发送成功的条数与消息数。 */
    async sendAlertBatch(chatId, items, { title = '🔔 Steam 订阅降价提醒' } = {}) {
        if (!items || !items.length) return { sent: 0, messages: 0 };
        let messages = 0;
        for (let i = 0; i < items.length; i += 8) {
            const chunk = items.slice(i, i + 8);
            const header = `<b>${escapeHtml(title)}</b>${items.length > 8 ? `（第 ${Math.floor(i / 8) + 1} 批）` : ''}\n`;
            const body = chunk.map((m, idx) => {
                const g = m.game;
                const line1 = `${i + idx + 1}. <a href="${escapeHtml(g.steamUrl || `https://store.steampowered.com/app/${g.appid}/`)}">${escapeHtml(g.title)}</a>`;
                const line2 = `   <b>${money(g.priceCny)}</b>${g.originalCny != null ? ` <s>${money(g.originalCny)}</s>` : ''}  <b>-${Math.round(g.discount)}%</b>  ·  ${escapeHtml((m.reasons || []).join('、'))}`;
                return `${line1}\n${line2}`;
            }).join('\n');
            let text = header + body;
            if (text.length > 4000) text = `${text.slice(0, 3980)}\n…`;
            const rows = chunk.slice(0, 6).map((m) => ([{ text: `🎮 ${String(m.game.title).slice(0, 20)}`, url: m.game.steamUrl || `https://store.steampowered.com/app/${m.game.appid}/` }]));
            await this.sendMessage(chatId, text, { replyMarkup: { inline_keyboard: rows } });
            messages += 1;
        }
        return { sent: items.length, messages };
    }
}
