import { isLimitedTimeFree, isPermanentF2p, isHistoricalLowPrice } from './steamlive.mjs';

export const DAY_MS = 24 * 60 * 60 * 1000;

/** 显式单游戏规则条件判断（appid 相同前提下）。 */
export function matchesAppRule(game, rule) {
    if (!game || !rule || Number(game.appid) !== Number(rule.appid)) return false;
    if (rule.onlyHistoricalLow && !isHistoricalLowPrice(game)) return false;
    if (rule.maxPrice != null && !(game.priceCny != null && game.priceCny <= Number(rule.maxPrice) + 1e-9)) return false;
    if (rule.minDiscount != null && !(game.discount >= Number(rule.minDiscount))) return false;
    // 未设任何阈值：仅在打折或限时免费时提醒，避免原价不变时每 24h 重复提醒
    const hasThreshold = rule.maxPrice != null || rule.minDiscount != null || rule.onlyHistoricalLow;
    if (!hasThreshold) return game.discount > 0 || isLimitedTimeFree(game);
    return true;
}

export function matchesGlobalThreshold(game, { maxPrice = null, minDiscount = null, minRating = null } = {}) {
    if (!game) return false;
    const hasAny = maxPrice != null || minDiscount != null || minRating != null;
    if (!hasAny) return false;
    // 全局阈值只针对促销/免费活动游戏，防止「20 元以下」把海量原价廉价小游戏全推一遍
    if (!(game.discount > 0 || isLimitedTimeFree(game))) return false;
    if (maxPrice != null && !(game.priceCny != null && game.priceCny <= Number(maxPrice) + 1e-9)) return false;
    if (minDiscount != null && !(game.discount >= Number(minDiscount))) return false;
    if (minRating != null && !((game.rating || 0) >= Number(minRating))) return false;
    return true;
}

/** 判断某游戏是否命中某个订阅目标（不处理冷却与截断，纯函数便于单测与 RSS 复用）。 */
export function matchReasonsForGame(game, target, context = {}) {
    if (!game || !Number.isInteger(Number(game.appid))) return [];
    const { prevSnapshot = {}, snapshotInitialized = false } = context;
    const reasons = [];
    const appid = Number(game.appid);
    const freeLimited = isLimitedTimeFree(game);

    for (const rule of target.rules || []) {
        if (Number(rule.appid) === appid && matchesAppRule(game, rule)) {
            if (rule.onlyHistoricalLow) reasons.push('订阅史低');
            else if (rule.maxPrice != null && game.priceCny <= Number(rule.maxPrice) + 1e-9) reasons.push(`≤¥${rule.maxPrice}`);
            else if (rule.minDiscount != null) reasons.push(`折扣≥${rule.minDiscount}%`);
            else reasons.push('游戏降价');
        }
    }

    const wishlistSet = target._wishlistSet || new Set(target.wishlistAppids || []);
    if (wishlistSet.has(appid) && (game.discount > 0 || freeLimited || (target.maxPrice != null && game.priceCny != null && game.priceCny <= target.maxPrice))) {
        reasons.push('愿望单优惠');
    }

    if (Array.isArray(target.keywords) && target.keywords.length) {
        const hay = `${game.title || ''} ${game.titleEn || ''}`.toLowerCase();
        if (target.keywords.some((kw) => kw && hay.includes(String(kw).toLowerCase())) && (game.discount > 0 || freeLimited)) {
            reasons.push('关键词折扣');
        }
    }

    if (matchesGlobalThreshold(game, target)) {
        reasons.push('全局阈值');
    }

    if (target.free) {
        // 关键：绝不推送常驻 F2P（prev.priceCny > 0 -> 现价 0 代表真实从付费转为免费）
        if (freeLimited) reasons.push('限时免费');
        else if (snapshotInitialized && game.priceCny === 0) {
            const prev = prevSnapshot[String(appid)];
            if (prev && prev.priceCny != null && prev.priceCny > 0) reasons.push('转为免费');
        }
    }

    if ((target.historicalLow || target.low) && game.discount > 0 && isHistoricalLowPrice(game)) {
        reasons.push('史低促销');
    }

    if (target.broadcast && !isPermanentF2p(game)) {
        const minB = target.minDiscount != null ? Number(target.minDiscount) : 50;
        if (game.discount >= minB) reasons.push('精选促销');
    }

    if (Array.isArray(target.appids) && target.appids.length) {
        const idSet = target._appidSet || new Set(target.appids.map(Number));
        if (idSet.has(appid) && (game.discount > 0 || freeLimited || (target.maxPrice != null && game.priceCny != null && game.priceCny <= target.maxPrice))) {
            reasons.push('自选游戏');
        }
    }

    return [...new Set(reasons)];
}

export function gameMatchesTarget(game, target, context = {}) {
    return matchReasonsForGame(game, target, context).length > 0;
}

export function defaultCanPushFromHistory(history = {}, now = Date.now(), cooldownMs = DAY_MS) {
    return (key, price) => {
        const last = history[key];
        if (!last) return true;
        const p = Number(price);
        if (!Number.isFinite(p) || p < Number(last.price) - 1e-6) return true;
        return now - last.at >= cooldownMs;
    };
}

function mergeGame(prev, g) {
    if (!prev) return { ...g };
    return {
        ...prev,
        ...g,
        atLow: Boolean(prev.atLow || g.atLow),
        isHistoricalLow: Boolean(prev.isHistoricalLow || g.isHistoricalLow),
        low: g.low || prev.low,
        lowestCny: g.lowestCny ?? prev.lowestCny,
    };
}

function candidatePool(target, datasets) {
    const map = new Map();
    const add = (list) => {
        for (const g of list || []) {
            if (g && g.appid > 0) map.set(Number(g.appid), mergeGame(map.get(Number(g.appid)), g));
        }
    };
    add(datasets.deals);
    add(datasets.thresholdDeals);
    add(datasets.lowRank);
    add(datasets.extraGames);
    if (datasets.gamesById instanceof Map) {
        for (const [id, g] of datasets.gamesById) map.set(Number(id), mergeGame(map.get(Number(id)), g));
    }
    void target;
    return [...map.values()];
}

export function collectTargetMatches(target, datasets = {}, opts = {}) {
    const {
        cooldownMs = DAY_MS,
        maxPerTarget = 12,
        canPush = defaultCanPushFromHistory(datasets.pushHistory || {}, opts.now || Date.now(), cooldownMs),
        applyCooldown = true,
        maxBroadcastPerTarget,
    } = opts;

    let pool = candidatePool(target, datasets);
    // 对非广播类个人订阅，优先只检查候选相关游戏以降低噪音（如 pool 很大但有 appids 时保留其他匹配项）
    const matched = [];
    for (const game of pool) {
        const reasons = matchReasonsForGame(game, target, datasets);
        if (!reasons.length) continue;
        const price = game.priceCny == null ? 0 : game.priceCny;
        const key = `push:${target.kind}:${target.id}:${game.appid}`;
        if (applyCooldown && !canPush(key, price)) continue;
        matched.push({ appid: game.appid, game, price, reasons, key });
    }
    matched.sort((a, b) => {
        const af = isLimitedTimeFree(a.game) ? 1 : 0;
        const bf = isLimitedTimeFree(b.game) ? 1 : 0;
        if (af !== bf) return bf - af;
        if (b.game.discount !== a.game.discount) return b.game.discount - a.game.discount;
        return (b.game.rating || 0) - (a.game.rating || 0);
    });
    const cap = maxBroadcastPerTarget && target.broadcast ? maxBroadcastPerTarget : maxPerTarget;
    return matched.slice(0, cap);
}

/** 汇总全部需要主动推送的目标（chat / channel / discord）。RSS 不主动推送，只按需过滤。 */
export function planPushBatches({ chats = {}, channels = {}, staticChannelIds = [], discordRules = [], channelBroadcastMinDiscount = 50 }, datasets = {}, opts = {}) {
    const maxPerTarget = opts.maxPerTarget || 12;
    const batches = [];
    for (const chat of Object.values(chats)) {
        const hasRule = (chat.rules && chat.rules.length) || (chat.wishlistAppids && chat.wishlistAppids.length)
            || chat.maxPrice != null || chat.minDiscount != null || chat.free || chat.low;
        if (!hasRule) continue;
        const items = collectTargetMatches({
            kind: 'chat',
            id: String(chat.chatId),
            rules: chat.rules || [],
            wishlistAppids: chat.wishlistAppids || [],
            maxPrice: chat.maxPrice,
            minDiscount: chat.minDiscount,
            minRating: chat.minRating,
            free: chat.free,
            low: chat.low,
        }, datasets, { ...opts, maxPerTarget });
        if (items.length) batches.push({ targetType: 'chat', targetId: String(chat.chatId), items });
    }

    const mergedChannels = { ...channels };
    for (const cid of staticChannelIds || []) {
        if (!mergedChannels[cid]) mergedChannels[cid] = { chatId: cid, minDiscount: channelBroadcastMinDiscount };
    }
    for (const ch of Object.values(mergedChannels)) {
        const minB = ch.minDiscount != null ? Number(ch.minDiscount) : channelBroadcastMinDiscount;
        const cleanItems = collectTargetMatches({
            kind: 'channel',
            id: String(ch.chatId),
            broadcast: true,
            minDiscount: minB,
        }, datasets, { ...opts, cooldownMs: opts.channelCooldownMs || 12 * 3600_000, maxPerTarget: Math.min(maxPerTarget, 8), maxBroadcastPerTarget: 8 });
        let chosen = cleanItems;
        if (ch.maxPrice != null) {
            const cheap = candidatePool({}, datasets)
                .filter((g) => g.priceCny != null && g.priceCny <= ch.maxPrice && g.discount >= minB)
                .map((g) => ({ appid: g.appid, game: g, price: g.priceCny, reasons: ['频道低价'], key: `push:channel:${ch.chatId}:${g.appid}` }));
            chosen = [...cleanItems, ...cheap]
                .filter((v, i, arr) => arr.findIndex((x) => x.appid === v.appid) === i)
                .slice(0, 8);
        }
        if (chosen.length) batches.push({ targetType: 'channel', targetId: String(ch.chatId), items: chosen });
    }

    for (const rule of discordRules || []) {
        if (!rule || rule.enabled === false || !rule.webhookUrl) continue;
        const items = collectTargetMatches({
            kind: 'discord',
            id: String(rule.id || rule.webhookUrl.slice(-12)),
            webhookUrl: rule.webhookUrl,
            rules: (rule.appids || []).map((appid) => ({ appid })),
            maxPrice: rule.maxPrice,
            minDiscount: rule.minDiscount,
            free: Boolean(rule.free),
            low: Boolean(rule.historicalLow),
            historicalLow: Boolean(rule.historicalLow),
            broadcast: rule.broadcast !== false && rule.maxPrice == null && rule.minDiscount != null,
        }, datasets, { ...opts, cooldownMs: opts.channelCooldownMs || 12 * 3600_000, maxPerTarget: 10, maxBroadcastPerTarget: 10 });
        if (items.length) batches.push({ targetType: 'discord', targetId: rule.id || String(rule.webhookUrl), webhookUrl: rule.webhookUrl, items });
    }
    return batches;
}
