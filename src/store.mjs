import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

export const DEFAULT_CHAT_PREFS = () => ({
    chatId: '',
    username: '',
    free: false,
    low: false,
    maxPrice: null,
    minDiscount: null,
    minRating: null,
    rules: [],
    wishlistAppids: [],
    wishlistSteamId: '',
    createdAt: 0,
    updatedAt: 0,
});

function initialState() {
    return {
        version: 1,
        chats: {},
        rssTokens: {},
        pushHistory: {},
        priceSnapshot: {},
        channels: {},
        discordRules: [],
        channelBroadcast: { lastAt: 0 },
        botOffset: 0,
    };
}

/**
 * 原子 JSON 持久化：临时文件 + rename；所有写操作进入串行 Promise 队列，避免并发覆盖。
 */
export class JsonStore {
    constructor({ dir = './data', now = () => Date.now() } = {}) {
        this.dir = path.resolve(dir);
        this.file = path.join(this.dir, 'state.json');
        this.now = now;
        this.state = initialState();
        this.loaded = false;
        this._queue = Promise.resolve();
        this._tmpSeq = 0;
    }

    async load() {
        fs.mkdirSync(this.dir, { recursive: true });
        if (fs.existsSync(this.file)) {
            try {
                const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
                const base = initialState();
                this.state = {
                    ...base,
                    ...parsed,
                    chats: { ...base.chats, ...(parsed.chats || {}) },
                    rssTokens: { ...(parsed.rssTokens || {}) },
                    pushHistory: { ...(parsed.pushHistory || {}) },
                    priceSnapshot: { ...(parsed.priceSnapshot || {}) },
                    channels: { ...(parsed.channels || {}) },
                    discordRules: Array.isArray(parsed.discordRules) ? parsed.discordRules : [],
                    channelBroadcast: parsed.channelBroadcast || { lastAt: 0 },
                };
            } catch (err) {
                // 损坏时备份原文件，避免直接丢失所有订阅
                try { fs.copyFileSync(this.file, `${this.file}.corrupt-${Date.now()}`); } catch { /* ignore */ }
            }
        }
        this.loaded = true;
        return this.state;
    }

    _persist() {
        const tmp = path.join(this.dir, `.state-${process.pid}-${++this._tmpSeq}.tmp`);
        fs.writeFileSync(tmp, JSON.stringify(this.state), 'utf8');
        try {
            fs.renameSync(tmp, this.file);
        } catch (err) {
            // Windows 上极端情况下目标被占用时重试一次替换
            if (err.code === 'EPERM' || err.code === 'EEXIST') {
                fs.rmSync(this.file, { force: true });
                fs.renameSync(tmp, this.file);
            } else {
                throw err;
            }
        } finally {
            try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* ignore */ }
        }
    }

    /** 串行执行一次状态修改并落盘。 */
    update(mutator) {
        const run = this._queue.then(() => {
            const result = mutator(this.state);
            this._prune();
            this._persist();
            return result;
        });
        this._queue = run.catch(() => {});
        return run;
    }

    save() {
        return this.update(() => {});
    }

    _prune() {
        const cutoff = this.now() - 7 * 86400_000;
        for (const [k, v] of Object.entries(this.state.pushHistory)) {
            if (!v || v.at < cutoff) delete this.state.pushHistory[k];
        }
        const snapKeys = Object.keys(this.state.priceSnapshot);
        if (snapKeys.length > 60000) {
            const sorted = snapKeys.sort((a, b) => (this.state.priceSnapshot[a].at || 0) - (this.state.priceSnapshot[b].at || 0));
            for (const k of sorted.slice(0, snapKeys.length - 50000)) delete this.state.priceSnapshot[k];
        }
    }

    getChat(chatId) {
        const id = String(chatId);
        const existing = this.state.chats[id];
        if (existing) return { ...existing, rules: [...(existing.rules || [])] };
        return { ...DEFAULT_CHAT_PREFS(), chatId: id };
    }

    async ensureChat(chatId, username = '') {
        return this.update((state) => {
            const id = String(chatId);
            if (!state.chats[id]) state.chats[id] = { ...DEFAULT_CHAT_PREFS(), chatId: id, createdAt: this.now() };
            if (username) state.chats[id].username = String(username).slice(0, 64);
            state.chats[id].updatedAt = this.now();
            return state.chats[id];
        });
    }

    async updateChat(chatId, mutator) {
        return this.update((state) => {
            const id = String(chatId);
            if (!state.chats[id]) state.chats[id] = { ...DEFAULT_CHAT_PREFS(), chatId: id, createdAt: this.now() };
            mutator(state.chats[id]);
            state.chats[id].updatedAt = this.now();
            return state.chats[id];
        });
    }

    async upsertRule(chatId, rule) {
        return this.updateChat(chatId, (chat) => {
            const appid = Number(rule.appid);
            const existing = chat.rules.find((r) => Number(r.appid) === appid);
            const clean = {
                appid,
                maxPrice: rule.maxPrice != null && Number.isFinite(Number(rule.maxPrice)) ? Number(rule.maxPrice) : null,
                minDiscount: rule.minDiscount != null && Number.isFinite(Number(rule.minDiscount)) ? Number(rule.minDiscount) : null,
                onlyHistoricalLow: Boolean(rule.onlyHistoricalLow),
                addedAt: existing ? existing.addedAt : this.now(),
            };
            if (existing) Object.assign(existing, clean);
            else chat.rules.push({ ...clean, id: `${appid}` });
        });
    }

    async removeRule(chatId, appid) {
        return this.updateChat(chatId, (chat) => {
            chat.rules = chat.rules.filter((r) => Number(r.appid) !== Number(appid));
        });
    }

    async createRssSubscription(input) {
        const token = randomBytes(24).toString('hex');
        const record = { token, ...input, createdAt: this.now() };
        await this.update((state) => {
            state.rssTokens[token] = record;
        });
        return record;
    }

    getRssSubscription(token) {
        return this.state.rssTokens[String(token)] || null;
    }

    /** 24h 同价去重；更便宜允许立即再推。 */
    canPush(key, price, { cooldownMs = 86400_000 } = {}) {
        const last = this.state.pushHistory[key];
        if (!last) return true;
        const now = this.now();
        const numericPrice = Number(price);
        if (!Number.isFinite(numericPrice) || numericPrice < last.price - 1e-6) return true;
        return now - last.at >= cooldownMs;
    }

    async recordPush(entries, { now = this.now() } = {}) {
        return this.update((state) => {
            for (const { key, price } of entries) {
                state.pushHistory[key] = { price: Number(price) || 0, at: now };
            }
        });
    }

    async setSnapshot(snapshotMap) {
        return this.update((state) => {
            for (const [appid, info] of Object.entries(snapshotMap)) {
                state.priceSnapshot[String(appid)] = { ...info, at: this.now() };
            }
        });
    }

    stats() {
        return {
            chats: Object.keys(this.state.chats).length,
            rssTokens: Object.keys(this.state.rssTokens).length,
            channels: Object.keys(this.state.channels).length,
            pushHistoryEntries: Object.keys(this.state.pushHistory).length,
            snapshotEntries: Object.keys(this.state.priceSnapshot).length,
        };
    }
}
