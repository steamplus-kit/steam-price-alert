import { isLimitedTimeFree, isHistoricalLowPrice } from './steamlive.mjs';

export function isValidDiscordWebhookUrl(raw) {
    try {
        const u = new URL(String(raw || '').trim());
        if (u.protocol !== 'https:') return false;
        if (u.hostname !== 'discord.com' && u.hostname !== 'discordapp.com' && u.hostname !== 'canary.discord.com') return false;
        return /^\/api\/webhooks\/\d+\/[\w.-]+$/.test(u.pathname);
    } catch {
        return false;
    }
}

export function gameToDiscordEmbed(game, reasons = []) {
    const priceText = game.priceCny == null ? '未知' : `¥${Number(game.priceCny).toFixed(2)}`;
    const origText = game.originalCny != null ? `¥${Number(game.originalCny).toFixed(2)}` : '—';
    const lowText = game.lowestCny != null ? `¥${Number(game.lowestCny).toFixed(2)}` : '—';
    const tag = isLimitedTimeFree(game) ? '🆓 限时免费' : isHistoricalLowPrice(game) ? '🏆 史低特惠' : '🔥 Steam 促销';
    const desc = `${tag}  **-${Math.round(game.discount)}%**\n命中规则：${(reasons || []).slice(0, 4).join('、') || '精选折扣'}`;
    return {
        title: String(game.title || game.appid).slice(0, 250),
        url: game.steamUrl || `https://store.steampowered.com/app/${game.appid}/`,
        color: isLimitedTimeFree(game) ? 0x3ba55c : isHistoricalLowPrice(game) ? 0xf5c518 : 0x66c0f4,
        description: desc.slice(0, 2000),
        fields: [
            { name: '现价', value: priceText, inline: true },
            { name: '原价', value: origText, inline: true },
            { name: '史低参考', value: lowText, inline: true },
            { name: 'AppID', value: String(game.appid), inline: true },
        ],
        ...(game.header ? { thumbnail: { url: game.header } } : {}),
        footer: { text: 'SteamPlus Price Alert · SteamLive' },
        timestamp: new Date().toISOString(),
    };
}

export class DiscordPusher {
    constructor({ fetchImpl = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), logger = console, timeoutMs = 10000 } = {}) {
        this.fetchImpl = fetchImpl;
        this.sleep = sleep;
        this.logger = logger;
        this.timeoutMs = timeoutMs;
    }

    async postWebhook(webhookUrl, payload) {
        if (!isValidDiscordWebhookUrl(webhookUrl)) throw new Error('非法 Discord Webhook URL（仅允许 https://discord.com/api/webhooks/...）');
        let attempt = 0;
        while (true) {
            attempt += 1;
            const res = await this.fetchImpl(webhookUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload),
                signal: AbortSignal.timeout(this.timeoutMs),
            });
            if (res.status === 429 && attempt <= 4) {
                let retrySec = Number(res.headers?.get?.('retry-after')) || 0;
                try {
                    const j = await res.json();
                    if (j && Number.isFinite(Number(j.retry_after))) retrySec = Number(j.retry_after);
                } catch { /* ignore */ }
                await this.sleep(Math.max(100, (retrySec || 1) * 1000) + 50);
                continue;
            }
            if (res.status === 204) return true;
            if (!res.ok) throw new Error(`Discord Webhook HTTP ${res.status}`);
            return true;
        }
    }

    /** 单次 ≤10 embeds 自动分批，返回实际发送的 embed 数。 */
    async sendEmbeds(webhookUrl, embeds) {
        let sent = 0;
        for (let i = 0; i < embeds.length; i += 10) {
            const batch = embeds.slice(i, i + 10);
            await this.postWebhook(webhookUrl, { username: 'SteamPlus Price Alert', embeds: batch });
            sent += batch.length;
        }
        return sent;
    }

    async sendGameBatch(webhookUrl, items) {
        const embeds = items.map(({ game, reasons }) => gameToDiscordEmbed(game, reasons));
        return this.sendEmbeds(webhookUrl, embeds);
    }
}
