import { getPrice, getSteamLiveGame, getPriceHistory } from 'steam-sdk';

/**
 * 使用正式 npm 包 steam-sdk 做补充价格预览 / 史低历史补充。
 * 所有调用都有超时与异常兜底：SDK 失败绝不阻塞主 steamlive 数据源流程。
 */
export async function previewWithSdk(appid, { steamliveBaseUrl, fetchImpl, timeoutMs = 6000 } = {}) {
    const opts = { cc: 'cn', timeoutMs, retries: 0, ...(steamliveBaseUrl ? { steamLiveBaseUrl: steamliveBaseUrl } : {}), ...(fetchImpl ? { fetch: fetchImpl } : {}) };
    const [priceRes, liveRes, histRes] = await Promise.allSettled([
        getPrice(appid, opts),
        getSteamLiveGame(appid, opts),
        getPriceHistory(appid, opts),
    ]);
    return {
        steamPrice: priceRes.status === 'fulfilled' ? priceRes.value : null,
        steamLiveGame: liveRes.status === 'fulfilled' ? liveRes.value : null,
        history: histRes.status === 'fulfilled' ? histRes.value : null,
    };
}
