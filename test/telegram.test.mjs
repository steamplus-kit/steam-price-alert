import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { JsonStore } from '../src/store.mjs';
import { TelegramBot } from '../src/telegram.mjs';
import { normalizeGame } from '../src/steamlive.mjs';

const tgOk = (result = { message_id: 1 }) => ({ status: 200, json: { ok: true, result } });

function mockFetchRouter(handler) {
    const calls = [];
    const fetchImpl = async (url, init = {}) => {
        const method = String(url).split('/').pop();
        const payload = init.body ? JSON.parse(init.body) : {};
        calls.push({ method, payload, url });
        const out = await handler(method, payload, calls.length);
        const status = out?.status || 200;
        const body = out?.json !== undefined ? out.json : { ok: true, result: out?.result ?? { message_id: 1 } };
        return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) };
    };
    return { calls, fetchImpl };
}

async function makeBot({ fetchImpl, steamlive = {}, ...opts } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spa-tg-'));
    const store = new JsonStore({ dir });
    await store.load();
    const defaultSl = {
        getGame: async (id) => normalizeGame({ appid: Number(id), title: id === 550 ? '求生之路2' : '游戏 ' + id, priceCny: 7, originalCny: 35, discount: 80 }),
        searchGames: async (q) => [normalizeGame({ appid: 2358720, title: q || '黑神话：悟空', priceCny: 187.6, originalCny: 268, discount: 30 })],
        getDeals: async () => ({ items: [550, 2, 3, 4, 5].map((id, i) => normalizeGame({ appid: 550 + i, title: 'Game ' + i, priceCny: 10 + i, originalCny: 50, discount: 80, header: 'https://img/' + id + '.jpg' })) }),
        ...steamlive,
    };
    const bot = new TelegramBot({
        token: '123456:TEST_TOKEN', store, steamlive: defaultSl, fetchImpl,
        config: { channelBroadcastMinDiscount: 50, telegramApiBase: 'https://api.telegram.org' },
        logger: { info() {}, warn() {}, error() {} },
        globalGapMs: 0, chatGapMs: 0, sleep: async () => {},
        ...opts,
    });
    return { bot, store, dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

const msgUpdate = (id, chatId, text, extra = {}) => ({ update_id: id, message: { message_id: id, chat: { id: chatId, type: 'private' }, from: { id: chatId, username: 'tester' }, text, ...extra } });

test('Telegram：/start 深链 g_<appid> / free / low / 普通欢迎', async (t) => {
    const mock = mockFetchRouter(() => tgOk());
    const { bot, store, cleanup } = await makeBot({ fetchImpl: mock.fetchImpl });
    t.after(cleanup);

    await bot.handleUpdate(msgUpdate(1, 42, '/start g_550'));
    assert.equal(store.getChat(42).rules.length, 1);
    assert.equal(store.getChat(42).rules[0].appid, 550);
    assert.ok(mock.calls.some((c) => c.method === 'sendMessage' && c.payload.chat_id === 42 && c.payload.text.includes('已')));

    await bot.handleUpdate(msgUpdate(2, 42, '/start free'));
    assert.equal(store.getChat(42).free, true);
    await bot.handleUpdate(msgUpdate(3, 42, '/start low'));
    assert.equal(store.getChat(42).low, true);

    await bot.handleUpdate(msgUpdate(4, 43, '/start'));
    const welcome = mock.calls.filter((c) => c.method === 'sendMessage' && c.payload.chat_id === 43).pop();
    assert.ok(welcome.payload.reply_markup.inline_keyboard.length >= 2, '欢迎消息带 inline keyboard');
});

test('Telegram：HTML 注入防护（用户输入与游戏名中的 < > & 全部转义）', async (t) => {
    const mock = mockFetchRouter(() => tgOk());
    const { bot, cleanup } = await makeBot({
        fetchImpl: mock.fetchImpl,
        steamlive: {
            searchGames: async (q) => (q === 'nasty' ? [normalizeGame({ appid: 999, title: '<script>alert("x")</script> & <b>Bad</b>', priceCny: 5, discount: 50 })] : []),
            getGame: async () => normalizeGame({ appid: 999, title: '<script>alert("x")</script> & <b>Bad</b>', priceCny: 5, discount: 50 }),
        },
    });
    t.after(cleanup);

    await bot.handleUpdate(msgUpdate(10, 77, '/subscribe <img src=x onerror=alert(1)> & 999'));
    const badSearch = mock.calls.filter((c) => c.method === 'sendMessage').pop();
    assert.equal(badSearch.payload.text.includes('<img'), false, '用户输入不能作为 HTML 标签发送');
    assert.ok(badSearch.payload.text.includes('&lt;img'));

    await bot.handleUpdate(msgUpdate(11, 77, '/subscribe nasty'));
    const subMsg = mock.calls.filter((c) => c.method === 'sendMessage').pop();
    assert.equal(subMsg.payload.parse_mode, 'HTML');
    assert.equal(subMsg.payload.text.includes('<script>'), false);
    assert.equal(subMsg.payload.text.includes('<b>Bad</b>'), false, '游戏名内嵌的 <b> 必须被转义');
    assert.ok(subMsg.payload.text.includes('&lt;b&gt;Bad&lt;/b&gt;'));
    assert.ok(subMsg.payload.text.includes('&lt;script&gt;'));
    assert.ok(subMsg.payload.text.includes('&amp;'));
});

test('Telegram：多个搜索候选返回 inline 按钮；callback_data 订阅与退订闭环', async (t) => {
    const mock = mockFetchRouter(() => tgOk());
    const { bot, store, cleanup } = await makeBot({
        fetchImpl: mock.fetchImpl,
        steamlive: {
            searchGames: async () => [
                normalizeGame({ appid: 550, title: '游戏A', priceCny: 10, discount: 50 }),
                normalizeGame({ appid: 551, title: '游戏B', priceCny: 20, discount: 30 }),
            ],
        },
    });
    t.after(cleanup);

    await bot.handleUpdate(msgUpdate(20, 88, '/subscribe 游戏 15'));
    assert.equal(store.getChat(88).rules.length, 0, '多个候选未选择前不盲目订阅');
    const prompt = mock.calls.filter((c) => c.method === 'sendMessage').pop();
    const btn = prompt.payload.reply_markup.inline_keyboard[0][0];
    assert.equal(btn.callback_data, 'sub:550:15');

    await bot.handleUpdate({ update_id: 21, callback_query: { id: 'cbq1', from: { id: 88 }, message: { chat: { id: 88 } }, data: btn.callback_data } });
    assert.ok(mock.calls.some((c) => c.method === 'answerCallbackQuery' && c.payload.callback_query_id === 'cbq1'), '必须 answerCallbackQuery');
    assert.equal(store.getChat(88).rules[0].maxPrice, 15);

    await bot.handleUpdate(msgUpdate(22, 88, '/list'));
    const listMsg = mock.calls.filter((c) => c.method === 'sendMessage').pop();
    const unsubData = listMsg.payload.reply_markup.inline_keyboard[0][0].callback_data;
    assert.equal(unsubData, 'unsub:550');
    await bot.handleUpdate({ update_id: 23, callback_query: { id: 'cbq2', from: { id: 88 }, message: { chat: { id: 88 } }, data: unsubData } });
    assert.equal(store.getChat(88).rules.length, 0, '点击 inline 退订按钮后规则被删除');
});

test('Telegram：429 读取 parameters.retry_after 等待后重试成功', async (t) => {
    const sleeps = [];
    let sendAttempts = 0;
    const { fetchImpl } = mockFetchRouter((method) => {
        if (method === 'sendMessage') {
            sendAttempts += 1;
            if (sendAttempts === 1) return { status: 429, json: { ok: false, error_code: 429, description: 'Too Many Requests', parameters: { retry_after: 2 } } };
            return tgOk({ message_id: 99 });
        }
        return tgOk();
    });
    const { bot, cleanup } = await makeBot({ fetchImpl, sleep: async (ms) => { sleeps.push(ms); } });
    t.after(cleanup);

    await bot.sendMessage(123, '测试 429');
    assert.equal(sendAttempts, 2);
    assert.ok(sleeps.some((ms) => ms >= 2000), `应按 retry_after=2 等待，实际 sleeps=${sleeps}`);
});

test('Telegram：长轮询 offset = max(update_id)+1 确认与 getUpdates 参数', async (t) => {
    let batch = 0;
    const { calls, fetchImpl } = mockFetchRouter((method) => {
        if (method !== 'getUpdates') return tgOk();
        batch += 1;
        if (batch === 1) return tgOk([msgUpdate(100, 500, '/free'), msgUpdate(101, 500, '/low')]);
        return tgOk([]);
    });
    const { bot, store, cleanup } = await makeBot({ fetchImpl });
    t.after(cleanup);

    await bot.pollOnce();
    assert.equal(bot.offset, 102);
    assert.equal(store.getChat(500).free, true);
    assert.equal(store.getChat(500).low, true);

    await bot.pollOnce();
    const getCalls = calls.filter((c) => c.method === 'getUpdates');
    assert.equal(getCalls[0].payload.timeout, 25);
    assert.deepEqual(getCalls[0].payload.allowed_updates, ['message', 'channel_post', 'callback_query']);
    assert.equal(getCalls[0].payload.offset, undefined);
    assert.equal(getCalls[1].payload.offset, 102, '第二次请求携带 offset=102 确认之前更新');
    assert.equal(store.state.botOffset, 102);
});

test('Telegram：sendPhoto 失败自动降级 sendMessage', async (t) => {
    const { calls, fetchImpl } = mockFetchRouter((method) => {
        if (method === 'sendPhoto') return { status: 400, json: { ok: false, error_code: 400, description: 'PHOTO_INVALID_DIMENSIONS' } };
        return tgOk();
    });
    const { bot, cleanup } = await makeBot({ fetchImpl });
    t.after(cleanup);

    await bot.handleUpdate(msgUpdate(30, 606, '/deals'));
    const photoCalls = calls.filter((c) => c.method === 'sendPhoto');
    const msgCalls = calls.filter((c) => c.method === 'sendMessage');
    assert.equal(photoCalls.length, 5, 'Top 5 尝试发封面图');
    assert.ok(msgCalls.length >= 6, '1 条标题 + 5 条降级文本');
    assert.ok(msgCalls.some((c) => c.payload.text.includes('Game 0') && c.payload.reply_markup));
});

test('Telegram：/threshold 与 /wishlist appid 列表及频道 /bindchannel', async (t) => {
    const { fetchImpl } = mockFetchRouter(() => tgOk());
    const { bot, store, cleanup } = await makeBot({ fetchImpl });
    t.after(cleanup);

    await bot.handleUpdate(msgUpdate(40, 700, '/threshold 20 50'));
    assert.equal(store.getChat(700).maxPrice, 20);
    assert.equal(store.getChat(700).minDiscount, 50);
    await bot.handleUpdate(msgUpdate(41, 700, '/threshold off'));
    assert.equal(store.getChat(700).maxPrice, null);

    await bot.handleUpdate(msgUpdate(42, 700, '/wishlist 550,413150, 2358720'));
    assert.deepEqual(store.getChat(700).wishlistAppids, [550, 413150, 2358720]);

    await bot.handleUpdate({
        update_id: 43,
        channel_post: { message_id: 5, chat: { id: -1001234567890, type: 'channel', title: 'Steam 优惠情报' }, text: '/bindchannel 100 30' },
    });
    assert.ok(store.state.channels['-1001234567890'], '频道 channel_post 绑定 chat.id');
    assert.equal(store.state.channels['-1001234567890'].minDiscount, 30);
    assert.equal(store.state.channels['-1001234567890'].maxPrice, 100);
});

test('Telegram 集成：本地假 Bot API HTTP 服务器跑完整 polling -> /subscribe 550 10 -> /list 持久化', async (t) => {
    const sentMessages = [];
    const seenUpdates = [];
    const serverRequests = [];
    let deliveredBatch = 0;

    const fakeServer = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
            const method = req.url.split('/').pop();
            const payload = body ? JSON.parse(body) : {};
            serverRequests.push({ method, payload });
            const reply = (result) => {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: true, result }));
            };
            if (method === 'getMe') return reply({ id: 99999, is_bot: true, username: 'SteamPlusFakeBot' });
            if (method === 'deleteWebhook' || method === 'setMyCommands') return reply(true);
            if (method === 'getUpdates') {
                if (deliveredBatch === 0) {
                    deliveredBatch += 1;
                    seenUpdates.push('sub');
                    return reply([msgUpdate(5001, 314159, '/subscribe 550 10')]);
                }
                if (deliveredBatch === 1) {
                    deliveredBatch += 1;
                    seenUpdates.push('list');
                    return reply([msgUpdate(5002, 314159, '/list')]);
                }
                // 后续请求模拟真实长轮询挂起（避免空结果立即返回造成空转，贴近 Telegram 行为）
                setTimeout(() => { try { reply([]); } catch { /* aborted */ } }, 4000);
                return;
            }
            if (method === 'sendMessage') {
                sentMessages.push(payload);
                return reply({ message_id: sentMessages.length });
            }
            return reply({});
        });
    });

    await new Promise((r) => fakeServer.listen(0, '127.0.0.1', r));
    const apiBase = `http://127.0.0.1:${fakeServer.address().port}`;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spa-tg-int-'));
    const store = new JsonStore({ dir });
    await store.load();
    const steamlive = {
        getGame: async (id) => normalizeGame({ appid: Number(id), title: '求生之路2', priceCny: 7, originalCny: 35, discount: 80 }),
        searchGames: async () => [],
    };
    const bot = new TelegramBot({
        token: '123456:FAKE_TOKEN', store, steamlive, logger: { info() {}, warn() {}, error() {} },
        apiBase, longPollTimeoutSec: 1, globalGapMs: 0, chatGapMs: 0, sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 20))),
    });

    const cleanup = async () => {
        await bot.stop();
        await new Promise((r) => fakeServer.close(r));
        fs.rmSync(dir, { recursive: true, force: true });
    };
    t.after(cleanup);

    await bot.start();
    assert.equal(bot.username, 'SteamPlusFakeBot');
    assert.equal(bot.running, true);

    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && !serverRequests.some((r) => r.method === 'getUpdates' && r.payload.offset >= 5003)) {
        await new Promise((r) => setTimeout(r, 30));
    }
    // 停止长轮询（abort 正在进行的 getUpdates）
    await bot.stop();
    assert.equal(bot.running, false);

    assert.ok(sentMessages.length >= 2, `应至少收到 2 条回复，实际 ${sentMessages.length}`);
    assert.ok(sentMessages[0].text.includes('已订阅') && sentMessages[0].text.includes('求生之路2'), '第一条为 /subscribe 确认');
    assert.ok(sentMessages[1].text.includes('我的订阅') && sentMessages[1].text.includes('550'), '第二条 /list 展示已订阅的 550');

    const offsets = serverRequests.filter((r) => r.method === 'getUpdates').map((r) => r.payload.offset);
    assert.ok(offsets.includes(5002) && offsets.includes(5003), `getUpdates offset 应递增确认 5001/5002，实际 ${JSON.stringify(offsets)}`);
    assert.ok(serverRequests.some((r) => r.method === 'deleteWebhook'), '启动时调用了 deleteWebhook');
    assert.ok(serverRequests.some((r) => r.method === 'setMyCommands'), '启动时注册了命令菜单');

    // 重新加载 JsonStore 验证持久化
    const reloaded = new JsonStore({ dir });
    await reloaded.load();
    assert.equal(reloaded.getChat(314159).rules[0].appid, 550);
    assert.equal(reloaded.getChat(314159).rules[0].maxPrice, 10);
});

test('Telegram：409 Conflict 清晰告警并长退避（30s），不疯狂重试', async (t) => {
    const sleeps = [];
    const errors = [];
    let getCalls = 0;
    const { fetchImpl } = mockFetchRouter((method) => {
        if (method === 'getUpdates') {
            getCalls += 1;
            if (getCalls === 1) return { status: 409, json: { ok: false, error_code: 409, description: 'Conflict: terminated by other getUpdates request' } };
            return { status: 409, json: { ok: false, error_code: 409 } };
        }
        return tgOk();
    });
    const { bot, cleanup } = await makeBot({ fetchImpl, sleep: async (ms) => { sleeps.push(ms); } });
    t.after(cleanup);
    bot.logger = { info() {}, warn() {}, error: (m) => errors.push(m) };
    bot.running = true;
    const loop = bot._pollLoop();
    // 在两次 sleep(30000) 后停止
    const origSleep = bot.sleep;
    bot.sleep = async (ms) => {
        await origSleep(ms);
        if (sleeps.length >= 2) bot.running = false;
    };
    await loop;
    assert.ok(sleeps.filter((s) => s === 30000).length >= 2, '409 每次退避 30 秒');
    assert.ok(errors.some((m) => m.includes('409') && m.includes('另一个')), '输出清晰 409 冲突告警');
    assert.equal(getCalls, 2, '不在 409 时死循环狂刷 API');
});
