import { isLimitedTimeFree, isHistoricalLowPrice } from './steamlive.mjs';

export function escapeXml(value) {
    return String(value == null ? '' : value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');
}

export function cdataSafe(value) {
    return String(value == null ? '' : value).replace(/\]\]>/g, ']]]]><![CDATA[>');
}

export function rfc822(dateInput) {
    const d = dateInput ? new Date(dateInput) : new Date();
    return (Number.isNaN(d.getTime()) ? new Date() : d).toUTCString();
}

/**
 * 生成 RSS 2.0 XML（atom:link self 引用、RFC-822 pubDate、稳定唯一 guid、CDATA 防 `]]>` 截断）。
 */
export function buildRssXml({ title, link, description, selfUrl, items = [], now = Date.now() }) {
    const itemXml = items.map((entry) => {
        const game = entry.game || entry;
        const reasons = entry.reasons || [];
        const label = isLimitedTimeFree(game) ? '限时免费/喜加一' : isHistoricalLowPrice(game) ? '史低促销' : (game.priceCny === 0 && game.isFree ? '免费游戏' : 'Steam 折扣');
        const priceStr = game.priceCny == null ? '价格未知' : `¥${Number(game.priceCny).toFixed(2)}`;
        const origStr = game.originalCny != null ? `¥${Number(game.originalCny).toFixed(2)}` : '未知';
        const itemLink = game.steamUrl || `https://store.steampowered.com/app/${game.appid}/`;
        const descHtml = `<p><strong>${escapeXml(label)}</strong> · -${Math.round(game.discount)}%</p>`
            + `<p>现价：<b>${priceStr}</b>（原价 ${origStr}）${game.lowestCny != null ? ` · 史低参考 ¥${Number(game.lowestCny).toFixed(2)}` : ''}</p>`
            + (reasons.length ? `<p>命中规则：${escapeXml(reasons.join('、'))}</p>` : '')
            + (game.header ? `<p><img src="${escapeXml(game.header)}" alt="" width="460"/></p>` : '');
        const guid = `steamplus-price-alert:${game.appid}:${priceStr}:${Math.round(game.discount)}:${reasons.join(',') || label}`;
        return [
            '    <item>',
            `      <title>${escapeXml(`[${label} -${Math.round(game.discount)}%] ${game.title}`)}</title>`,
            `      <link>${escapeXml(itemLink)}</link>`,
            `      <guid isPermaLink="false">${escapeXml(guid)}</guid>`,
            `      <pubDate>${rfc822(game.fetchedAt || now)}</pubDate>`,
            `      <category>${escapeXml(label)}</category>`,
            `      <description><![CDATA[${cdataSafe(descHtml)}]]></description>`,
            '    </item>',
        ].join('\n');
    }).join('\n');

    return [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">',
        '  <channel>',
        `    <atom:link href="${escapeXml(selfUrl || link)}" rel="self" type="application/rss+xml"/>`,
        `    <title>${escapeXml(title)}</title>`,
        `    <link>${escapeXml(link)}</link>`,
        `    <description>${escapeXml(description || '')}</description>`,
        '    <language>zh-CN</language>',
        `    <lastBuildDate>${rfc822(now)}</lastBuildDate>`,
        `    <generator>steam-price-alert (SteamPlus)</generator>`,
        itemXml,
        '  </channel>',
        '</rss>',
        '',
    ].join('\n');
}
