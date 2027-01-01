import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    matchesAppRule,
    matchesGlobalThreshold,
    matchReasonsForGame,
    gameMatchesTarget,
    collectTargetMatches,
    planPushBatches,
} from '../src/rules.mjs';
import { normalizeGame, isLimitedTimeFree, isPermanentF2p, isHistoricalLowPrice } from '../src/steamlive.mjs';

const g = (over = {}) => normalizeGame({
    appid: 550, title: '求生之路2', priceCny: 7, originalCny: 35, discount: 80, lowestCny: 6.73, rating: 97, isFree: false, ...over,
});

test('免费分类：区分 100% 限时免费 / 转为免费 与 常驻 F2P', () => {
    const l4d = g();
    const limited = g({ appid: 1, priceCny: 0, originalCny: 68, discount: 100, isFree: false });
    const f2p = g({ appid: 2, title: 'CS2', priceCny: 0, originalCny: 0, discount: 0, isFree: true });
    assert.equal(isLimitedTimeFree(limited), true);
    assert.equal(isPermanentF2p(limited), false);
    assert.equal(isPermanentF2p(f2p), true);
    assert.equal(isLimitedTimeFree(l4d), false);

    // 常驻 F2P 即使 free 开关打开，也不会自动匹配（防 612 款刷屏）
    assert.equal(gameMatchesTarget(f2p, { free: true }, { snapshotInitialized: false }), false);
    assert.equal(gameMatchesTarget(f2p, { free: true }, { snapshotInitialized: true, prevSnapshot: { 2: { priceCny: 0 } } }), false);
    assert.equal(gameMatchesTarget(limited, { free: true }), true);

    // 非折扣标记但原价>0现价0也视为限时免费；有快照时从付费变免费也算
    const toZero = g({ appid: 3, priceCny: 0, originalCny: 30, discount: 0 });
    assert.equal(isLimitedTimeFree(toZero), true);
    const toFreeSnap = g({ appid: 4, priceCny: 0, originalCny: null, discount: 0, isFree: true });
    assert.equal(matchReasonsForGame(toFreeSnap, { free: true }, { snapshotInitialized: true, prevSnapshot: { 4: { priceCny: 25 } } }).includes('转为免费'), true);
});

test('单游戏阈值规则：maxPrice / minDiscount / onlyHistoricalLow', () => {
    const cur = g({ priceCny: 7, discount: 80, lowestCny: 6.73 });
    assert.equal(matchesAppRule(cur, { appid: 550, maxPrice: 10 }), true);
    assert.equal(matchesAppRule(cur, { appid: 550, maxPrice: 5 }), false);
    assert.equal(matchesAppRule(cur, { appid: 550, minDiscount: 75 }), true);
    assert.equal(matchesAppRule(cur, { appid: 550, minDiscount: 85 }), false);
    assert.equal(matchesAppRule(cur, { appid: 550, maxPrice: 10, onlyHistoricalLow: true }), false); // 7 > 6.73 史低，只有 atLow 才命中
    const atLow = g({ priceCny: 6.73, discount: 81, atLow: true });
    assert.equal(isHistoricalLowPrice(atLow), true);
    assert.equal(matchesAppRule(atLow, { appid: 550, maxPrice: 10, onlyHistoricalLow: true }), true);
    // 无阈值纯订阅：原价不促销不提醒，打折才提醒
    assert.equal(matchesAppRule(g({ discount: 0, priceCny: 35 }), { appid: 550 }), false);
    assert.equal(matchesAppRule(g({ discount: 10, priceCny: 31.5 }), { appid: 550 }), true);
});

test('全局阈值：支持价格+折扣+好评率，且不把未打折廉价游戏全推一遍', () => {
    const rule = { maxPrice: 20, minDiscount: 50, minRating: 80 };
    assert.equal(matchesGlobalThreshold(g({ priceCny: 18, discount: 60, rating: 90 }), rule), true);
    assert.equal(matchesGlobalThreshold(g({ priceCny: 18, discount: 60, rating: 60 }), rule), false); // 好评率不够
    assert.equal(matchesGlobalThreshold(g({ priceCny: 25, discount: 60, rating: 90 }), rule), false); // 超价
    assert.equal(matchesGlobalThreshold(g({ priceCny: 18, discount: 30, rating: 90 }), rule), false); // 折扣不够
    assert.equal(matchesGlobalThreshold(g({ priceCny: 5, discount: 0, rating: 95 }), { maxPrice: 20 }), false); // 原价 5 元小游戏不算促销
});

test('愿望单与关键词过滤', () => {
    const cur = g({ appid: 413150, title: '星露谷物语', titleEn: 'Stardew Valley', priceCny: 28.8, originalCny: 48, discount: 40 });
    assert.equal(gameMatchesTarget(cur, { wishlistAppids: [413150, 550] }), true);
    assert.equal(gameMatchesTarget(cur, { wishlistAppids: [550] }), false);
    assert.equal(gameMatchesTarget(cur, { keywords: ['stardew'] }), true);
    assert.equal(gameMatchesTarget(cur, { keywords: ['黑神话'] }), false);
});

test('24h 冷却去重：同价 24h 内不重复，降价更便宜立即再推', () => {
    const now = Date.UTC(2027, 0, 1, 12);
    const history = { 'push:chat:100:550': { price: 10, at: now - 3600_000 } };
    const datasets = { deals: [g({ priceCny: 10 })], pushHistory: history };
    const target = { kind: 'chat', id: '100', rules: [{ appid: 550 }] };

    assert.equal(collectTargetMatches(target, datasets, { now }).length, 0, '1h 前 10 元已推过，现价 10 元不应重复');
    assert.equal(collectTargetMatches(target, { ...datasets, deals: [g({ priceCny: 12 })] }, { now }).length, 0, '涨价也不应重复');
    assert.equal(collectTargetMatches(target, { ...datasets, deals: [g({ priceCny: 8 })] }, { now }).length, 1, '降价到更便宜 8 元必须再推');
    assert.equal(collectTargetMatches(target, datasets, { now: now + 24 * 3600_000 }).length, 1, '超过 24h 同价可再次提醒');
});

test('聚合与频道阈值：多游戏合并为一个批次并按 maxPerTarget 截断，不推 F2P', () => {
    const now = Date.now();
    const deals = [
        g({ appid: 1, title: 'A', priceCny: 8, originalCny: 20, discount: 60 }),
        g({ appid: 2, title: 'B', priceCny: 8, originalCny: 40, discount: 80 }),
        g({ appid: 3, title: 'C', priceCny: 30, originalCny: 60, discount: 50 }),
        g({ appid: 4, title: 'F2P', priceCny: 0, originalCny: 0, discount: 0, isFree: true }),
    ];
    const batches = planPushBatches({
        chats: {
            1001: { chatId: '1001', rules: [], free: true, low: false, maxPrice: 20, minDiscount: 50, wishlistAppids: [] },
        },
        channels: { '-100999': { chatId: '-100999', minDiscount: 70 } },
        staticChannelIds: [],
        discordRules: [],
        channelBroadcastMinDiscount: 50,
    }, { deals, pushHistory: {}, prevSnapshot: {}, snapshotInitialized: true }, { now, maxPerTarget: 12 });

    const chatBatch = batches.find((b) => b.targetType === 'chat');
    assert.ok(chatBatch, '应有聊天命中批次');
    assert.equal(chatBatch.items.length, 2, '仅 appid 1,2 同时满足 ≤20 且折扣≥50%');
    assert.equal(batches.some((b) => b.items.some((i) => i.appid === 4)), false, '任何推送目标都不能收到常驻 F2P');

    const chBatch = batches.find((b) => b.targetType === 'channel');
    assert.ok(chBatch);
    assert.deepEqual(chBatch.items.map((i) => i.appid), [2], '频道阈值 70% 只命中折扣 80% 的 B');
});

test('并发/重复命中同一 appid 时去重并合并原因', () => {
    const items = collectTargetMatches(
        { kind: 'chat', id: 'x', rules: [{ appid: 550, maxPrice: 20 }], wishlistAppids: [550], low: true, maxPrice: 50, minDiscount: 10 },
        { deals: [g({ atLow: true, lowestCny: 7 })], pushHistory: {} },
    );
    assert.equal(items.length, 1);
    assert.ok(items[0].reasons.length >= 2, '多个规则原因合并显示');
});
