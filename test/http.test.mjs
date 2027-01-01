import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { JsonStore } from '../src/store.mjs';
import { normalizeGame } from '../src/steamlive.mjs';
import { createHttpServer } from '../src/http.mjs';

function fixtureDeals() {
    return [
        normalizeGame({ appid: 550, title: '求生之路2 & L4D', priceCny: 7, originalCny: 35, discount: 80, lowestCny: 6.73, rating: 97 }),
        normalizeGame({ appid: 413150, title: '星露谷物语', priceCny: 28.8, originalCny: 48, discount: 40, rating: 98 }),
    ];
}

async function setupServer({ adminToken = 'test-admin-secret-123' } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spa-http-'));
    const store = new JsonStore({ dir });
    await store.load();
    const deals = fixtureDeals();
    const fakeSl = {
        getDeals: async (opts = {}) => {
            let list = [...deals];
            if (opts.minDiscount) list = list.filter((g) => g.discount >= opts.minDiscount);
            if (opts.maxPrice != null) list = list.filter((g) => g.priceCny <= opts.maxPrice);
            return { total: list.length, items: list };
        },
        getAllDeals: async () => deals,
        getRank: async () => [normalizeGame({ appid: 1091500, title: '赛博朋克2077', priceCny: 89.4, originalCny: 298, discount: 70, atLow: true })],
        getGame: async (id) => deals.find((g) => g.appid === Number(id)) || null,
        getHome: async () => ({ free: [normalizeGame({ appid: 730, title: 'CS2 免费', isFree: true, priceCny: 0 })] }),
    };
    const config = {
        httpPort: 0,
        httpHost: '127.0.0.1',
        publicBaseUrl: 'http://127.0.0.1:0',
        rssPublicBaseUrl: 'https://hub.leansoftx.com/steamlive/price-alert/rss',
        steamliveBaseUrl: 'http://127.0.0.1:19001/steamlive',
        telegramBotToken: '',
        telegramChannelIds: [],
        discordWebhookUrls: [],
        discordRules: [],
        adminApiToken: adminToken,
    };
    let checks = 0;
    const server = createHttpServer({
        config, store, steamlive: fakeSl, bot: null, discord: null,
        runCheck: async () => { checks += 1; return { matchedItems: 3, durationMs: 12, marker: checks }; },
        getRuntime: () => ({ lastPollAt: Date.now(), lastFreeGames: [] }),
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    config.publicBaseUrl = `http://127.0.0.1:${server.address().port}`;
    const base = config.publicBaseUrl;
    return {
        base, store, server,
        close: async () => { await new Promise((r) => server.close(r)); fs.rmSync(dir, { recursive: true, force: true }); },
    };
}

test('HTTP 集成：门户、健康探针、公共 RSS、订阅 API、个人 RSS 与 SSRF/管理鉴权防护', async (t) => {
    const env = await setupServer();
    t.after(() => env.close());

    await t.test('GET / 门户 HTML 包含三大渠道且不泄露任何 Token', async () => {
        const r = await fetch(`${env.base}/`);
        assert.equal(r.status, 200);
        const html = await r.text();
        assert.ok(html.includes('Telegram'));
        assert.ok(html.includes('RSS'));
        assert.ok(html.includes('Discord'));
        assert.equal(html.includes('test-admin-secret-123'), false, 'HTML 绝不泄露 ADMIN_API_TOKEN');
        assert.ok(html.includes('steam-price-alert'));
    });

    await t.test('GET /health 字段完整且 Telegram 未配置时降级健康', async () => {
        const r = await fetch(`${env.base}/health`);
        assert.equal(r.status, 200);
        const j = await r.json();
        assert.equal(j.ok, true);
        assert.equal(typeof j.uptimeSec, 'number');
        assert.deepEqual(j.telegram, { configured: false, running: false, username: null });
        assert.deepEqual(j.discord, { configured: false, count: 0 });
        assert.equal(typeof j.subscribers, 'number');
        assert.equal(j.dataSource, 'http://127.0.0.1:19001/steamlive');
    });

    await t.test('公共 RSS：deals / free / low 均返回合法 XML 与 CORS 头', async () => {
        for (const name of ['deals', 'free', 'low']) {
            const r = await fetch(`${env.base}/rss/${name}.xml`);
            assert.equal(r.status, 200);
            assert.match(r.headers.get('content-type'), /application\/rss\+xml; charset=utf-8/);
            assert.equal(r.headers.get('access-control-allow-origin'), '*');
            const xml = await r.text();
            assert.ok(xml.includes('<item>'), `${name} 应包含 item`);
        }
        const dealsXml = await (await fetch(`${env.base}/rss/deals.xml`)).text();
        assert.ok(dealsXml.includes('求生之路2 &amp; L4D'));
    });

    await t.test('POST /api/subscribe -> 个人 RSS 链路闭环', async () => {
        const r = await fetch(`${env.base}/api/subscribe`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ appids: [550], maxPrice: 10 }),
        });
        assert.equal(r.status, 201);
        const j = await r.json();
        assert.match(j.token, /^[a-f0-9]{48}$/);
        assert.ok(j.rssUrl.endsWith(`/rss/sub/${j.token}.xml`));
        assert.ok(Array.isArray(j.matchesNow) && j.matchesNow.some((x) => x.appid === 550));
        assert.ok(env.store.getRssSubscription(j.token), '订阅规则已持久化到 store');

        const rss = await fetch(j.rssUrl);
        assert.equal(rss.status, 200);
        const xml = await rss.text();
        assert.ok(xml.includes('求生之路2'));

        const pubXml = await (await fetch(`${env.base}/rss/sub/${j.token}.xml`)).text();
        assert.ok(pubXml.includes(`<atom:link href="${env.base}/rss/sub/${j.token}.xml"`));
    });

    await t.test('SSRF 字段 / 非法输入拒绝且不写入 webhook', async () => {
        const ssrf = await fetch(`${env.base}/api/subscribe`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ appids: [550], webhookUrl: 'http://169.254.169.254/latest/meta-data' }),
        });
        assert.equal(ssrf.status, 400);
        const j = await ssrf.json();
        assert.equal(j.error, 'webhook_not_allowed');
        assert.equal(Object.keys(env.store.state.rssTokens).length, 1, '拒绝的请求不应落库');

        for (const bad of [{}, { appids: ['abc'] }, { maxPrice: -5 }, { keywords: 'not-array' }, { free: 'yes' }, { wishlistSteamId: '123' }]) {
            const r = await fetch(`${env.base}/api/subscribe`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(bad) });
            assert.equal(r.status, 400, `应拒绝 ${JSON.stringify(bad)}`);
        }
        assert.equal((await fetch(`${env.base}/rss/sub/not-a-token.xml`)).status, 404);
        assert.ok([401, 403, 404, 405].includes((await fetch(`${env.base}/api/admin/check`)).status));
    });

    await t.test('管理 API 鉴权与 Discord webhook URL 白名单', async () => {
        assert.equal((await fetch(`${env.base}/api/admin/check`, { method: 'POST' })).status, 401);
        assert.equal((await fetch(`${env.base}/api/admin/check`, { method: 'POST', headers: { Authorization: 'Bearer wrong' } })).status, 401);
        const ok = await fetch(`${env.base}/api/admin/check`, { method: 'POST', headers: { Authorization: 'Bearer test-admin-secret-123' } });
        assert.equal(ok.status, 200);
        assert.equal((await ok.json()).matchedItems, 3);

        const badDc = await fetch(`${env.base}/api/admin/discord`, {
            method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-admin-secret-123' },
            body: JSON.stringify({ webhookUrl: 'http://127.0.0.1:9999/internal-ssrf' }),
        });
        assert.equal(badDc.status, 400);
        const okDc = await fetch(`${env.base}/api/admin/discord`, {
            method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-admin-secret-123' },
            body: JSON.stringify({ webhookUrl: 'https://discord.com/api/webhooks/123456789/abcdefTOKEN', minDiscount: 50 }),
        });
        assert.equal(okDc.status, 200);
    });

    await t.test('未配置 ADMIN_API_TOKEN 时禁止远程管理调用', async () => {
        const s2 = await setupServer({ adminToken: '' });
        try {
            const r = await fetch(`${s2.base}/api/admin/check`, { method: 'POST' });
            assert.equal(r.status, 403);
        } finally { await s2.close(); }
    });
});
