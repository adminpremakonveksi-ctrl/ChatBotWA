import { DEFAULT_CONNECTION_CONFIG, fetchLatestBaileysVersion, fetchLatestWaWebVersion } from 'baileys';

import { getSetting, setSetting } from './db.js';
import { logger } from './logger.js';
import { quietError } from './quiet-log.js';

const SAVED_KEY = 'wa:version';
const CACHE_MS = 10 * 60000;

let cached = null;

export const validVersion = (version) => Array.isArray(version) && version.length === 3 && version.every((part) => Number.isInteger(part) && part > 0);

export function compareVersions(a, b) {
    for (let index = 0; index < 3; index++) {
        if (a[index] !== b[index]) return a[index] - b[index];
    }

    return 0;
}

function savedVersion() {
    try {
        const version = JSON.parse(getSetting(SAVED_KEY) ?? 'null');

        return validVersion(version) ? version : null;
    } catch {
        return null;
    }
}

function remember(version) {
    try {
        setSetting(SAVED_KEY, JSON.stringify(version));
    } catch (error) {
        quietError(logger, { kind: 'simpan-versi-wa', error, message: 'versi WhatsApp Web yang bagus tidak tersimpan, bot memakai versi bawaan setelah mulai ulang' });

        return false;
    }

    return true;
}

async function attempt(source, fetcher, options) {
    try {
        const result = await fetcher(options);
        if (result?.isLatest && validVersion(result.version)) return { source, version: result.version };

        return { source, error: String(result?.error?.message ?? 'jawaban tidak memuat versi').slice(0, 120), fallback: result?.version };
    } catch (error) {
        return { source, error: String(error?.message ?? error).slice(0, 120) };
    }
}

export async function resolveWaVersion({ timeout = 10000, force = false, now = Date.now, fetchers = {} } = {}) {
    if (!force && cached && now() - cached.at < CACHE_MS) return cached.result;

    const found = await Promise.all([
        attempt('web.whatsapp.com', fetchers.web ?? fetchLatestWaWebVersion, { timeout }),
        attempt('github', fetchers.github ?? fetchLatestBaileysVersion, { timeout }),
    ]);
    const failures = found.filter((item) => item.error).map(({ source, error }) => ({ source, error }));
    const fetched = found.filter((item) => item.version);
    const stored = savedVersion();

    if (fetched.length) {
        const candidates = stored ? [...fetched, { source: 'tersimpan', version: stored }] : fetched;
        const best = candidates.reduce((top, item) => (compareVersions(item.version, top.version) > 0 ? item : top));
        if (best.source !== 'tersimpan') remember(best.version);
        const result = { version: best.version, source: best.source, isLatest: true, failures };
        cached = { at: now(), result };

        return result;
    }

    if (stored) return { version: stored, source: 'tersimpan', isLatest: false, failures };

    const bundled = found.map((item) => item.fallback).find(validVersion) ?? DEFAULT_CONNECTION_CONFIG.version;

    return { version: bundled, source: 'bawaan bot', isLatest: false, failures };
}
