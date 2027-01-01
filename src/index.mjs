#!/usr/bin/env node
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig, safeConfigSummary } from './config.mjs';
import { JsonStore } from './store.mjs';
import { createSteamLiveClient, fetchGamesMap, isLimitedTimeFree } from './steamlive.mjs';
import { planPushBatches } from './rules.mjs';
import { TelegramBot } from './telegram.mjs';
import { DiscordPusher, isValidDiscordWebhookUrl } from './discord.mjs';
import { createHttpServer } from './http.mjs';

/** 为周期推送收集候选游戏数据集（本机 SteamLive 优先，带全局阈值/指定游戏补查）。 */
export async function collectCycleDatasets(steamlive, store, config, logger = console) {
    const chats = Object.values(store.state.chats || {});
    const explicitIds = new Set();
    const wishlistIds = new Set();
    for (const chat of chats) {
        for (const r of chat.rules || []) explicitIds.add(Number(r.appid));
        for (const id of chat.wishlistAppids || []) wishlistIds.add(Number(id));
    }

    // 保护生产 steamlive（单线程同步 SQLite）：优先使用已预热的缓存键
    //   - /api/home?region=cn（warm 预计算，含 hot/picks/ranks.low/ranks.discount）
    //   - /api/deals?region=cn&sort=discount&page=1&size=60（warm 精确缓存键）
    //   - /api/game/<appid>（主键点查 1~3ms，按 60s 缓存）
    // 避免无索引全表扫的 /api/rank?type=low 冷缓存查询阻塞主站。
    const [dealsRes, homeData] = await Promise.all([
        steamlive.getDeals({ sort: 'discount', size: 60, page: 1 }),
        steamlive.getHome('cn').catch((e) => { logger.warn?.(`[poll] home 获取失败：${e.message}`); return null; }),
    ]);
    const deals = dealsRes.items || [];
    const lowRank = homeData?.ranks?.low || [];
    const curatedExtras = [
        ...(homeData?.hot || []), ...(homeData?.picks || []),
        ...(homeData?.ranks?.discount || []), ...(homeData?.topGame ? [homeData.topGame] : []),
    ];
    // 当前 100% 折扣限时免费通常极少，复用已合并列表检测（isLimitedTimeFree），不额外打冷门查询
    const freeDeals = [];

    // 全局价格阈值补查（避免只扫折扣 Top 1200 漏掉刚好低于阈值的中等折扣游戏）
    const combos = new Map();
    for (const chat of chats) {
        if (chat.maxPrice == null && chat.minDiscount == null) continue;
        const key = `${chat.maxPrice ?? ''}:${chat.minDiscount ?? ''}`;
        if (!combos.has(key)) combos.set(key, { maxPrice: chat.maxPrice, minDiscount: chat.minDiscount || 1 });
    }
    const thresholdDeals = [];
    let idx = 0;
    const comboList = [...combos.values()].slice(0, 20);
    await Promise.all(Array.from({ length: Math.min(4, Math.max(1, comboList.length)) }, async () => {
        while (idx < comboList.length) {
            const c = comboList[idx++];
            try {
                const r = await steamlive.getDeals({ maxPrice: c.maxPrice, minDiscount: c.minDiscount, size: 120 });
                thresholdDeals.push(...r.items);
            } catch (e) { logger.warn?.(`[poll] 阈值补查失败：${e.message}`); }
        }
    }));

    const inDeals = new Set(deals.map((g) => g.appid));
    const needLookup = [
        ...[...explicitIds].filter((id) => !inDeals.has(id)),
        ...[...wishlistIds].filter((id) => !inDeals.has(id)).slice(0, 160),
    ];
    const gamesById = await fetchGamesMap(steamlive, [...new Set([...explicitIds, ...needLookup])], { concurrency: 8, maxLookups: 200 });

    // 合并候选池供聚合匹配
    const mergedPool = new Map();
    for (const g of [...deals, ...curatedExtras, ...thresholdDeals, ...lowRank, ...freeDeals, ...gamesById.values()]) mergedPool.set(g.appid, g);

    const prevSnapshot = { ...store.state.priceSnapshot };
    const snapshotInitialized = Object.keys(prevSnapshot).length > 0;
    return {
        deals,
        thresholdDeals,
        lowRank,
        gamesById,
        extraGames: [...freeDeals],
        pushHistory: store.state.pushHistory,
        prevSnapshot,
        snapshotInitialized,
        _mergedPool: mergedPool,
        _freeDeals: freeDeals,
    };
}

export function buildDiscordEnvRules(config) {
    if (!config.discordWebhookUrls?.length) return [];
    const kinds = new Set(config.discordKinds?.length ? config.discordKinds : ['discount']);
    return config.discordWebhookUrls.filter(isValidDiscordWebhookUrl).map((webhookUrl, i) => ({
        id: `env_${i}`,
        webhookUrl,
        enabled: true,
        minDiscount: kinds.has('discount') ? config.discordMinDiscount : null,
        maxPrice: config.discordMaxPrice,
        free: kinds.has('free'),
        historicalLow: kinds.has('low'),
        broadcast: kinds.has('discount'),
        appids: [],
    }));
}

export async function createApp({ config: configOverride = null, logger = console } = {}) {
    const config = configOverride || loadConfig();
    const store = new JsonStore({ dir: config.dataDir });
    await store.load();
    const steamlive = createSteamLiveClient({ baseUrl: config.steamliveBaseUrl, token: config.steamliveApiToken });
    const discord = new DiscordPusher();

    let sdkPreview = null;
    try {
        const { previewWithSdk } = await import('./steam-extra.mjs');
        sdkPreview = (appid) => previewWithSdk(appid, { steamliveBaseUrl: config.steamliveBaseUrl });
    } catch (err) {
        logger.warn?.(`[steam-sdk] 未能加载（不影响主流程）：${err.message}`);
    }

    const bot = new TelegramBot({ token: config.telegramBotToken, config, store, steamlive, logger, sdkPreview });
    const runtime = { lastPollAt: null, lastPollSummary: null, lastFreeGames: [] };
    let inFlight = false;
    let timer = null;
    let initialTimer = null;
    let server = null;

    async function runCheck({ manual = false } = {}) {
        if (inFlight && !manual) return { skipped: true, reason: 'already_running' };
        inFlight = true;
        const t0 = Date.now();
        const summary = {
            durationMs: 0,
            dealsScanned: 0,
            specificGamesLoaded: 0,
            lowRankCount: 0,
            freeCandidateCount: 0,
            matchedBatches: 0,
            matchedItems: 0,
            chatBatchesSent: 0,
            channelBatchesSent: 0,
            telegramMessagesSent: 0,
            discordBatchesSent: 0,
            discordEmbedsSent: 0,
            pendingChatNotifications: 0,
            sendErrors: 0,
            manual,
        };
        try {
            const datasets = await collectCycleDatasets(steamlive, store, config, logger);
            summary.dealsScanned = datasets.deals.length;
            summary.specificGamesLoaded = datasets.gamesById.size;
            summary.lowRankCount = datasets.lowRank.length;

            const freeMap = new Map(datasets._freeDeals.map((g) => [g.appid, g]));
            for (const g of datasets._mergedPool.values()) {
                if (isLimitedTimeFree(g)) freeMap.set(g.appid, g);
                else if (!g.isFree && datasets.snapshotInitialized && g.priceCny === 0) {
                    const prev = datasets.prevSnapshot[String(g.appid)];
                    if (prev && prev.priceCny > 0) freeMap.set(g.appid, g);
                }
            }
            runtime.lastFreeGames = [...freeMap.values()];
            summary.freeCandidateCount = runtime.lastFreeGames.length;

            const discordRules = [
                ...buildDiscordEnvRules(config),
                ...(store.state.discordRules || []).filter((r) => r.enabled !== false),
            ];
            const batches = planPushBatches({
                chats: store.state.chats,
                channels: store.state.channels,
                staticChannelIds: config.telegramChannelIds,
                discordRules,
                channelBroadcastMinDiscount: config.channelBroadcastMinDiscount,
            }, datasets, { maxPerTarget: config.maxAlertsPerCycle });

            summary.matchedBatches = batches.length;
            summary.matchedItems = batches.reduce((acc, b) => acc + b.items.length, 0);

            for (const batch of batches) {
                if (batch.targetType === 'chat' || batch.targetType === 'channel') {
                    if (bot.configured) {
                        try {
                            const r = await bot.sendAlertBatch(batch.targetId, batch.items, {
                                title: batch.targetType === 'channel' ? '🔥 Steam 精选促销广播' : '🔔 你的 Steam 降价订阅提醒',
                            });
                            await store.recordPush(batch.items.map((m) => ({ key: m.key, price: m.price })));
                            summary.telegramMessagesSent += r.messages;
                            if (batch.targetType === 'chat') summary.chatBatchesSent += 1;
                            else summary.channelBatchesSent += 1;
                        } catch (err) {
                            summary.sendErrors += 1;
                            logger.warn?.(`[push] Telegram 推送失败 chat=${batch.targetId}：${err.message}`);
                        }
                    } else {
                        summary.pendingChatNotifications += 1;
                    }
                } else if (batch.targetType === 'discord') {
                    try {
                        const sent = await discord.sendGameBatch(batch.webhookUrl, batch.items);
                        await store.recordPush(batch.items.map((m) => ({ key: m.key, price: m.price })));
                        summary.discordBatchesSent += 1;
                        summary.discordEmbedsSent += sent;
                    } catch (err) {
                        summary.sendErrors += 1;
                        logger.warn?.(`[push] Discord 推送失败：${err.message}`);
                    }
                }
            }

            // 更新价格快照（用于检测“转为免费”与跨周期变化）
            const snap = {};
            for (const [id, g] of datasets._mergedPool) {
                snap[String(id)] = { priceCny: g.priceCny, discount: g.discount, isFree: g.isFree, originalCny: g.originalCny };
            }
            await store.setSnapshot(snap);

            runtime.lastPollAt = Date.now();
            summary.durationMs = Date.now() - t0;
            runtime.lastPollSummary = summary;
            logger.info?.(`[poll] 完成：扫描 ${summary.dealsScanned} 款折扣，命中 ${summary.matchedItems} 项 / ${summary.matchedBatches} 个目标，Telegram 消息 ${summary.telegramMessagesSent} 条，Discord embeds ${summary.discordEmbedsSent}，耗时 ${summary.durationMs}ms`);
            return summary;
        } finally {
            inFlight = false;
        }
    }

    const serverRef = createHttpServer({ config, store, steamlive, bot, discord, runCheck, getRuntime: () => runtime });
    server = serverRef;

    async function start() {
        await new Promise((resolve, reject) => {
            const onErr = (err) => {
                reject(err);
            };
            server.once('error', onErr);
            server.listen(config.httpPort, config.httpHost, () => {
                server.off('error', onErr);
                resolve();
            });
        }).catch((err) => {
            logger.error?.(`[http] 端口 ${config.httpHost}:${config.httpPort} 启动失败：${err.code || err.message}（请确认端口空闲后重试）`);
            throw err;
        });
        logger.info?.(`[http] 订阅门户已启动：http://${config.httpHost}:${config.httpPort}/  RSS: /rss/deals.xml`);
        logger.info?.(`[config] ${JSON.stringify(safeConfigSummary(config))}`);

        // 后台启动 Bot 长轮询（不阻塞 HTTP 就绪）
        bot.start().catch((err) => logger.error?.(`[telegram] start 异常：${err.message}`));

        initialTimer = setTimeout(() => runCheck().catch((e) => logger.error?.(`[poll] 初始轮询失败：${e.message}`)), 1500);
        initialTimer.unref?.();
        timer = setInterval(() => {
            runCheck().catch((e) => logger.error?.(`[poll] 周期轮询失败：${e.message}`));
        }, Math.round(config.pollIntervalMin * 60_000));
        timer.unref?.();

        return {
            async stop() {
                if (initialTimer) clearTimeout(initialTimer);
                if (timer) clearInterval(timer);
                await bot.stop().catch(() => {});
                await new Promise((r) => server.close(() => r()));
            },
        };
    }

    return { config, store, steamlive, discord, bot, runCheck, start, server, runtime };
}

export async function main(argv = process.argv.slice(2)) {
    const config = loadConfig({ argv });
    if (argv.includes('--help') || argv.includes('-h')) {
        console.log('用法: node src/index.mjs [--once] [--port=19012] [--host=127.0.0.1] [--dir=./data]\n  --once  跑一轮拉取与规则匹配，打印摘要 JSON 后退出');
        return 0;
    }
    if (config.once) {
        const app = await createApp({ config });
        try {
            const result = await app.runCheck();
            console.log(JSON.stringify({ ok: true, mode: 'once', dataSource: config.steamliveBaseUrl, telegramConfigured: app.bot.configured, ...result }, null, 2));
            return 0;
        } catch (err) {
            console.log(JSON.stringify({ ok: false, mode: 'once', error: err.message }, null, 2));
            return 1;
        }
    }

    const app = await createApp({ config });
    let handle;
    try {
        handle = await app.start();
    } catch {
        return 1;
    }
    const shutdown = async (sig) => {
        console.log(`收到 ${sig}，正在优雅关闭...`);
        try { await handle.stop(); } catch { /* ignore */ }
        process.exit(0);
    };
    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGTERM', () => shutdown('SIGTERM'));
    return 0;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
    main().then((code) => {
        if (typeof code === 'number' && code !== 0) process.exitCode = code;
    }).catch((err) => {
        console.error(err.stack || err.message);
        process.exitCode = 1;
    });
}
