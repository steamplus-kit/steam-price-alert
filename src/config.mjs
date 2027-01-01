import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 轻量 .env 解析（支持 export 前缀、单双引号、行尾注释），不覆盖已有 process.env。 */
export function loadDotEnv(filePath, env = process.env) {
    if (env.PRICE_ALERT_NO_DOTENV === '1') return [];
    const file = filePath || path.join(ROOT_DIR, '.env');
    if (!fs.existsSync(file)) return [];
    const loaded = [];
    for (const rawLine of fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        const body = line.startsWith('export ') ? line.slice(7).trim() : line;
        const eq = body.indexOf('=');
        if (eq <= 0) continue;
        const key = body.slice(0, eq).trim();
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
        let value = body.slice(eq + 1).trim();
        if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
            value = value.slice(1, -1);
        } else {
            value = value.replace(/\s+#.*$/, '').trimEnd();
        }
        if (env[key] === undefined) {
            env[key] = value;
            loaded.push(key);
        }
    }
    return loaded;
}

/** 解析 --key=value / --key value / --once 参数。 */
export function parseArgs(argv = process.argv.slice(2)) {
    const out = {};
    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        if (!arg.startsWith('--')) continue;
        const body = arg.slice(2);
        const eq = body.indexOf('=');
        if (eq > 0) out[body.slice(0, eq)] = body.slice(eq + 1);
        else if (i + 1 < argv.length && !argv[i + 1].startsWith('--') && ['port', 'host', 'dir', 'env-file'].includes(body)) {
            out[body] = argv[++i];
        } else out[body] = true;
    }
    return out;
}

function toInt(v, fallback, min, max) {
    const n = Number(v);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, Math.round(n)));
}

function toNum(v, fallback, min, max) {
    if (v === undefined || v === null || v === '') return fallback;
    const n = Number(v);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
}

function stripSlash(s) {
    return String(s || '').trim().replace(/\/+$/, '');
}

/**
 * 优先级：CLI 参数 > process.env > .env > 默认值。
 * 注意：serve-daemon 会以 `--port=19012 --host=127.0.0.1 --dir=...` 形式传参。
 */
export function loadConfig({ argv = process.argv.slice(2), env = process.env } = {}) {
    const flags = parseArgs(argv);
    const envFile = flags['env-file'] || env.PRICE_ALERT_ENV_FILE;
    loadDotEnv(envFile ? path.resolve(String(envFile)) : undefined, env);
    const pick = (flagName, envName, def) => {
        const v = flags[flagName] !== undefined ? flags[flagName] : env[envName];
        return v !== undefined && v !== '' && v !== true ? v : def;
    };

    const httpPort = toInt(pick('port', 'HTTP_PORT', 19012), 19012, 1, 65535);
    const publicBaseUrl = stripSlash(pick('public-base-url', 'PUBLIC_BASE_URL', `http://127.0.0.1:${httpPort}`));
    // serve-daemon 会自动透传 --dir=<项目目录>；--dir 视作工作目录，实际持久化在 <dir>/data（显式 DATA_DIR 优先）
    const dataDir = path.resolve(String(env.DATA_DIR || (flags.dir ? path.join(String(flags.dir), 'data') : path.join(ROOT_DIR, 'data'))));
    const channelIdsRaw = String(pick('channel-ids', 'TELEGRAM_CHANNEL_IDS', ''));
    const discordRaw = String(pick('discord-webhook', 'DISCORD_WEBHOOK_URL', ''));
    const kindsRaw = String(env.DISCORD_KINDS || 'discount');

    return {
        rootDir: ROOT_DIR,
        dataDir,
        telegramBotToken: String(env.TELEGRAM_BOT_TOKEN || '').trim(),
        telegramChannelIds: channelIdsRaw.split(',').map((s) => s.trim()).filter(Boolean).slice(0, 100),
        telegramApiBase: stripSlash(env.TELEGRAM_API_BASE || 'https://api.telegram.org'),
        discordWebhookUrls: discordRaw.split(',').map((s) => s.trim()).filter(Boolean),
        discordMinDiscount: toNum(env.DISCORD_MIN_DISCOUNT, 50, 0, 100),
        discordMaxPrice: toNum(env.DISCORD_MAX_PRICE, null, 0, 1e7),
        discordKinds: kindsRaw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
        steamliveBaseUrl: stripSlash(pick('steamlive-base', 'STEAMLIVE_BASE_URL', 'http://127.0.0.1:19001/steamlive')),
        steamliveApiToken: String(env.STEAMLIVE_API_TOKEN || '').trim(),
        pollIntervalMin: toNum(env.POLL_INTERVAL_MIN, 30, 0.1, 1440),
        httpPort,
        httpHost: String(pick('host', 'HTTP_HOST', '127.0.0.1')),
        publicBaseUrl,
        rssPublicBaseUrl: stripSlash(env.RSS_PUBLIC_BASE_URL || ''),
        adminApiToken: String(env.ADMIN_API_TOKEN || '').trim(),
        channelBroadcastMinDiscount: toNum(env.CHANNEL_BROADCAST_MIN_DISCOUNT, 50, 0, 100),
        maxAlertsPerCycle: toInt(env.MAX_ALERTS_PER_CYCLE, 12, 1, 50),
        steamApiKey: String(env.STEAM_API_KEY || '').trim(),
        once: flags.once === true || flags.once === 'true',
    };
}

/** 可安全打印的配置摘要（不含 token / 密钥）。 */
export function safeConfigSummary(cfg) {
    return {
        dataDir: cfg.dataDir,
        httpHost: cfg.httpHost,
        httpPort: cfg.httpPort,
        publicBaseUrl: cfg.publicBaseUrl,
        steamliveBaseUrl: cfg.steamliveBaseUrl,
        pollIntervalMin: cfg.pollIntervalMin,
        telegramConfigured: Boolean(cfg.telegramBotToken),
        telegramStaticChannels: cfg.telegramChannelIds.length,
        discordWebhookCount: cfg.discordWebhookUrls.length,
        adminEnabled: Boolean(cfg.adminApiToken),
        channelBroadcastMinDiscount: cfg.channelBroadcastMinDiscount,
    };
}
