const numOrNull = (v) => {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
};

export function normalizeGame(raw = {}) {
    const appid = Number(raw.appid);
    const priceCny = numOrNull(raw.priceCny ?? raw.price_cny ?? raw.priceLocal);
    const originalCny = numOrNull(raw.originalCny ?? raw.original_cny ?? raw.originalLocal);
    const discount = numOrNull(raw.discount ?? raw.discount_pct ?? raw.discountPercent) ?? 0;
    const isFreeFlag = raw.isFree === true || raw.is_free === 1 || raw.is_free === true;
    return {
        appid,
        title: raw.titleCn || raw.title || raw.name_cn || raw.name || `App ${appid}`,
        titleEn: raw.titleEn || raw.name || raw.title || '',
        header: raw.header || raw.headerImage || (appid ? `https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/${appid}/header.jpg` : ''),
        discount: Math.max(0, discount),
        priceCny,
        originalCny,
        priceLocal: numOrNull(raw.priceLocal ?? raw.priceLocalUnit),
        originalLocal: numOrNull(raw.originalLocal),
        lowestCny: numOrNull(raw.lowestCny),
        lowestRegion: raw.lowestRegion || '',
        low: raw.low || null,
        atLow: raw.atLow === true || raw.isHistoricalLow === true,
        isHistoricalLow: raw.isHistoricalLow === true,
        isFree: isFreeFlag,
        rating: numOrNull(raw.rating ?? raw.review_pct),
        reviewCount: numOrNull(raw.reviewCount ?? raw.review_count),
        players: numOrNull(raw.players),
        discountEnd: raw.discountEnd || null,
        steamUrl: raw.steamUrl || `https://store.steampowered.com/app/${appid}/`,
    };
}

/** 限时免费 / 喜加一：折扣 100% 或（原价>0 且现价 0）。 */
export function isLimitedTimeFree(game) {
    if (!game) return false;
    if (game.discount >= 100) return true;
    return game.originalCny != null && game.originalCny > 0 && game.priceCny === 0;
}

/** 常驻 F2P（非限时 100% 折扣的免费游戏）：绝不参与 free 提醒自动推送。 */
export function isPermanentF2p(game) {
    if (!game || isLimitedTimeFree(game)) return false;
    if (game.isFree) return true;
    return game.priceCny === 0 && (game.originalCny == null || game.originalCny === 0);
}

/** 史低判定：显式标记或现价不高于史低价（容差 0.01 元）。 */
export function isHistoricalLowPrice(game) {
    if (!game || game.priceCny == null) return false;
    if (game.isHistoricalLow || game.atLow) return true;
    if (game.lowestCny != null && game.priceCny <= game.lowestCny + 0.01) return true;
    if (game.low && game.low.cny != null && game.priceCny <= Number(game.low.cny) + 0.01) return true;
    return false;
}

export function createSteamLiveClient({ baseUrl, token = '', fetchImpl = fetch, timeoutMs = 30000 } = {}) {
    const root = String(baseUrl || 'http://127.0.0.1:19001/steamlive').replace(/\/+$/, '');

    async function request(pathname, params = {}) {
        const qs = new URLSearchParams();
        for (const [k, v] of Object.entries(params)) {
            if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
        }
        const url = `${root}${pathname}${qs.size ? `?${qs}` : ''}`;
        const headers = { Accept: 'application/json' };
        if (token) headers.Authorization = `Bearer ${token}`;
        const res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
        if (!res.ok) throw new Error(`SteamLive HTTP ${res.status} for ${pathname}`);
        const json = await res.json();
        if (json && json.error && json.error !== 'not_found') throw new Error(`SteamLive ${json.error}`);
        return json;
    }

    async function getDeals(opts = {}) {
        const data = await request('/api/deals', {
            region: opts.region || 'cn',
            sort: opts.sort || 'discount',
            page: opts.page || 1,
            size: Math.min(120, opts.size || 120),
            minDiscount: opts.minDiscount,
            maxPrice: opts.maxPrice,
            q: opts.q,
            genre: opts.genre,
            minRating: opts.minRating,
        });
        return {
            total: Number(data.total) || 0,
            page: Number(data.page) || 1,
            size: Number(data.size) || (data.items || []).length,
            items: (data.items || []).map(normalizeGame).filter((g) => g.appid > 0),
        };
    }

    async function getAllDeals({ maxItems = 1500, pageSize = 120, minDiscount = 1, sort = 'discount', region = 'cn' } = {}) {
        const items = [];
        let page = 1;
        let total = Infinity;
        while (items.length < Math.min(maxItems, total) && page <= 60) {
            const batch = await getDeals({ page, size: pageSize, minDiscount, sort, region });
            total = batch.total || 0;
            if (!batch.items.length) break;
            items.push(...batch.items);
            page += 1;
        }
        return items.slice(0, maxItems);
    }

    async function getGame(appid) {
        const data = await request(`/api/game/${Number(appid)}`);
        if (!data || data.error === 'not_found' || !data.appid) return null;
        return { ...normalizeGame(data), raw: data };
    }

    async function searchGames(q) {
        const data = await request('/api/search', { q: String(q || '').trim().slice(0, 40) });
        return (data.items || []).map((row) => normalizeGame({
            appid: row.appid,
            title: row.titleCn || row.title || row.name_cn || row.name,
            titleCn: row.name_cn || row.titleCn,
            titleEn: row.name || row.titleEn,
            header: row.header,
            priceCny: row.priceCny ?? row.price_cny,
            originalCny: row.originalCny ?? row.original_cny,
            discount: row.discount ?? row.discount_pct,
            isFree: row.isFree ?? row.is_free,
            rating: row.rating ?? row.review_pct,
        })).filter((g) => g.appid > 0);
    }

    async function getRank(type = 'low', { limit = 200, region = 'cn' } = {}) {
        const data = await request('/api/rank', { type, limit: Math.min(200, limit), region });
        return (data.items || []).map(normalizeGame).filter((g) => g.appid > 0);
    }

    async function getHome(region = 'cn') {
        const data = await request('/api/home', { region });
        const arr = (v) => (Array.isArray(v) ? v : []);
        return {
            ...data,
            free: arr(data.free).map(normalizeGame),
            topGame: data.top && !Array.isArray(data.top) && typeof data.top === 'object' ? normalizeGame(data.top) : null,
            hot: arr(data.hot).map(normalizeGame),
            picks: arr(data.picks).map(normalizeGame),
            ranks: data.ranks ? {
                players: arr(data.ranks.players).map(normalizeGame),
                discount: arr(data.ranks.discount).map(normalizeGame),
                low: arr(data.ranks.low).map(normalizeGame),
            } : { players: [], discount: [], low: [] },
        };
    }

    return { baseUrl: root, getDeals, getAllDeals, getGame, searchGames, getRank, getHome, request };
}

/**
 * 解析公开 Steam 愿望单（支持 SteamID64、profiles URL，或 Steam Web API 兜底）。
 * 返回去重 appid 数组；失败抛中文可读错误（可降级让用户直接粘贴 appid 列表）。
 */
export async function fetchWishlist(input, { fetchImpl = fetch, apiKey = '', maxPages = 5, maxItems = 500, timeoutMs = 12000 } = {}) {
    const raw = String(input || '').trim();
    let steamId = '';
    const mId = raw.match(/^(\d{17})$/);
    const mUrl = raw.match(/steamcommunity\.com\/profiles\/(\d{17})/i);
    if (mId) steamId = mId[1];
    else if (mUrl) steamId = mUrl[1];
    else if (/steamcommunity\.com\/id\//i.test(raw)) {
        throw new Error('暂不支持自定义 URL（vanity）名称解析愿望单，请改用 17 位 SteamID64（个人资料页右键「复制网页 URL」查看 profiles/7656119…）或直接粘贴逗号分隔的 appid 列表');
    } else throw new Error('无法识别 SteamID64 或资料链接（应为 17 位数字或 https://steamcommunity.com/profiles/<SteamID64>）');

    if (apiKey) {
        try {
            const u = `https://api.steampowered.com/IPlayerService/GetWishlist/v1/?key=${encodeURIComponent(apiKey)}&steamid=${steamId}`;
            const r = await fetchImpl(u, { signal: AbortSignal.timeout(timeoutMs) });
            if (r.ok) {
                const j = await r.json();
                const items = j?.response?.items || [];
                const ids = items.map((x) => Number(x.appid)).filter((n) => Number.isInteger(n) && n > 0);
                if (ids.length) return { steamId, appids: [...new Set(ids)].slice(0, maxItems) };
            }
        } catch { /* fall back to public endpoint */ }
    }

    const found = new Set();
    for (let p = 0; p < maxPages; p += 1) {
        const url = `https://store.steampowered.com/wishlist/profiles/${steamId}/wishlistdata/?p=${p}`;
        const res = await fetchImpl(url, {
            headers: { Accept: 'application/json', 'User-Agent': 'Mozilla/5.0 (compatible; SteamPlusPriceAlert/1.0)' },
            signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) throw new Error(`Steam 愿望单接口返回 HTTP ${res.status}，请确认愿望单已设为公开，或改用逗号分隔 appid 导入`);
        const text = await res.text();
        let data;
        try { data = JSON.parse(text); } catch {
            throw new Error('Steam 未返回 JSON（可能是私密愿望单或登录页跳转）。请确认 Steam 隐私设置「我的愿望单」为公开，或直接发送 /wishlist appid1,appid2,...');
        }
        if (!data || typeof data !== 'object') break;
        const entries = Array.isArray(data) ? data : Object.entries(data).map(([k, v]) => ({ appid: Number(k), ...(v || {}) }));
        if (!entries.length) break;
        for (const item of entries) {
            const id = Number(item.appid);
            if (Number.isInteger(id) && id > 0) found.add(id);
        }
        if (entries.length < 100 || found.size >= maxItems) break;
    }
    if (!found.size) throw new Error('未读取到愿望单游戏（愿望单为空、设为私密，或 Steam 返回空页）。也可直接发送 /wishlist appid1,appid2 导入');
    return { steamId, appids: [...found].slice(0, maxItems) };
}

/** 并发受限的批量 getGame 查询，返回 Map<appid, game>。 */
export async function fetchGamesMap(steamlive, appids, { concurrency = 8, maxLookups = 120 } = {}) {
    const list = [...new Set(appids.map(Number).filter((n) => Number.isInteger(n) && n > 0))].slice(0, maxLookups);
    const map = new Map();
    let idx = 0;
    async function worker() {
        while (idx < list.length) {
            const id = list[idx++];
            try {
                const g = await steamlive.getGame(id);
                if (g) map.set(Number(g.appid), g);
            } catch { /* 单游戏失败不影响其他 */ }
        }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, list.length || 1) }, worker));
    return map;
}
