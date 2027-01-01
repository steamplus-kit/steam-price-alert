import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildRssXml, escapeXml, cdataSafe } from '../src/rss.mjs';
import { normalizeGame } from '../src/steamlive.mjs';

/** 极简 XML 标签配对检查（忽略 XML 声明、注释、CDATA、自闭合标签） */
function assertBalancedXml(xml) {
    const cleaned = xml
        .replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, '')
        .replace(/<!--[\s\S]*?-->/g, '')
        .replace(/<\?[\s\S]*?\?>/g, '');
    const stack = [];
    const re = /<([^>]+)>/g;
    let m;
    while ((m = re.exec(cleaned))) {
        const raw = m[1].trim();
        if (!raw || raw.startsWith('!')) continue;
        if (raw.endsWith('/')) continue;
        if (raw.startsWith('/')) {
            const tag = raw.slice(1).trim();
            const top = stack.pop();
            assert.equal(top, tag, `标签不匹配：期待闭合 ${top}，实际闭合 ${tag}`);
        } else {
            stack.push(raw.split(/\s+/)[0]);
        }
    }
    assert.deepEqual(stack, [], '所有 XML 标签都应闭合');
}

test('RSS 2.0 XML 特殊字符转义、CDATA 拆分、atom:link、RFC-822 与唯一 guid', () => {
    const nasty = 'Steam & SteamDeck <Deluxe> "Pro" \'Ed\' ]]><script>alert(1)</script>';
    const items = [
        { game: normalizeGame({ appid: 550, title: nasty, priceCny: 7, originalCny: 35, discount: 80, header: 'https://img.test/a?x=1&y=2' }), reasons: [`阈值 ]]><b>x</b> & 'y'`] },
        { game: normalizeGame({ appid: 551, title: 'Second & Game', priceCny: 10, originalCny: 20, discount: 50 }) },
    ];
    const xml = buildRssXml({
        title: `榜单 A&B <tag>`,
        link: 'https://example.com/?a=1&b=2',
        description: 'desc & <x>',
        selfUrl: 'https://hub.leansoftx.com/steamlive/price-alert/rss/deals.xml?a=1&b=2',
        items,
        now: Date.UTC(2027, 0, 1, 8, 0, 0),
    });

    assert.ok(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">'));
    assert.ok(xml.includes('<atom:link href="https://hub.leansoftx.com/steamlive/price-alert/rss/deals.xml?a=1&amp;b=2" rel="self" type="application/rss+xml"/>'));
    assert.ok(xml.includes('<pubDate>Sat, 02 Jan 2027') || xml.includes('<pubDate>Fri, 01 Jan 2027') || xml.includes('GMT</pubDate>'), 'pubDate 为 RFC-822 UTC 格式');
    assert.equal(cdataSafe('前缀 ]]> 后缀'), '前缀 ]]]]><![CDATA[> 后缀');
    for (const m of xml.matchAll(/<!\[CDATA\[([\s\S]*?)\]\]>/g)) {
        assert.equal(m[1].includes(']]>'), false, '每个 CDATA 段内部都不能再出现未拆分的 ]]> ');
    }

    // 去掉 CDATA 后不允许出现未转义的裸 &
    const noCdata = xml.replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, '');
    assert.equal(/&(?!amp;|lt;|gt;|quot;|apos;|#\d+;)/.test(noCdata), false, `发现未转义 &: ${noCdata.match(/.{0,30}&.{0,30}/)?.[0]}`);

    // 去掉 CDATA 内文本后也不存在裸脚本标签（防注入）
    assert.equal(noCdata.includes('<script>'), false);
    const guids = [...xml.matchAll(/<guid[^>]*>([^<]+)<\/guid>/g)].map((m) => m[1]);
    assert.equal(guids.length, 2);
    assert.notEqual(guids[0], guids[1], '不同游戏 guid 唯一');
    assertBalancedXml(xml);
    assert.equal(escapeXml(`&<>"'`), '&amp;&lt;&gt;&quot;&apos;');
    assert.equal(cdataSafe('a]]>b'), 'a]]]]><![CDATA[>b');
});
