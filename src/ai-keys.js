import { createHash } from 'node:crypto';

import { config } from './config.js';
import { getSetting, setSetting } from './db.js';
import { healed } from './heal-log.js';
import { isLocalHost } from './local-ai.js';
import { logger } from './logger.js';

export const MAX_KEYS = 4;
export const DEFAULT_COOLDOWN_MINUTES = 30;
export const TRANSIENT_COOLDOWN_MS = 60000;
export const REJECTED_COOLDOWN_MS = 24 * 60 * 60000;
export const FULL_RECHECK_EVERY_MS = 30000;

const STATE_KEY = 'ai:key_state';
const SPENT_WORDS = /usage limit|usage credits|reached your|hourly|daily|weekly|monthly|quota|credits|subscribe|upgrade/i;
const BUSY_WORDS = /concurren|too many|rate.?limit|slow down|try again/i;

export function classifyRefusal(status, message = '') {
    const text = String(message);
    if (status === 401 || status === 403) return 'ditolak';
    if (status === 402) return 'habis';
    if (SPENT_WORDS.test(text) && !/concurren/i.test(text)) return 'habis';
    if (BUSY_WORDS.test(text) || !text) return 'sibuk';

    return 'sibuk';
}

const resting = new Map();
let pinned = -1;
let lastUsed = -1;
let lastFullRecheck = 0;
let announcedAllResting = false;
let loaded = false;

const fingerprint = (key) => createHash('sha256').update(key).digest('hex').slice(0, 16);

const persist = (now = Date.now()) => {
    try {
        const live = Object.fromEntries([...resting].filter(([, hold]) => hold.until > now));
        setSetting(STATE_KEY, JSON.stringify({ pinned, resting: live }));
    } catch (error) {
        logger.info({ err: error.message }, 'status kunci AI tidak tersimpan, hanya diingat selama bot jalan');
    }
};

const load = () => {
    if (loaded) return;
    loaded = true;

    try {
        const stored = JSON.parse(getSetting(STATE_KEY) || 'null');
        if (Number.isInteger(stored?.pinned) && stored.pinned >= 0 && stored.pinned < MAX_KEYS) pinned = stored.pinned;
        for (const [hash, hold] of Object.entries(stored?.resting ?? {})) {
            if (Number.isFinite(hold?.until) && ['habis', 'ditolak', 'sibuk'].includes(hold.reason)) resting.set(hash, { until: hold.until, reason: hold.reason, status: hold.status ?? null, message: String(hold.message ?? '') });
        }
    } catch {
        resting.clear();
        pinned = -1;
    }
};

export const keySlots = () => Array.from({ length: MAX_KEYS }, (_, index) => (index === 0 ? config.ollama.apiKey : config.ollama.extraKeys?.[index - 1]) || '');

export const hasKeys = () => keySlots().some(Boolean);

const restingMs = () => (config.ollama.keyCooldownMinutes || DEFAULT_COOLDOWN_MINUTES) * 60000;

const holdOf = (key) => resting.get(fingerprint(key));

const isResting = (key, now) => (holdOf(key)?.until ?? 0) > now;

const order = () => [...(pinned >= 0 ? [pinned] : []), ...Array.from({ length: MAX_KEYS }, (_, index) => index).filter((index) => index !== pinned)];

const firstUsable = (slots, now, { skip = new Set(), ignoreRest = false } = {}) =>
    order().find((index) => slots[index] && !skip.has(index + 1) && (ignoreRest || !isResting(slots[index], now))) ?? -1;

export function pickKey(now = Date.now(), { skip = new Set(), ignoreRest = false } = {}) {
    load();
    const slots = keySlots();
    if (!slots.some(Boolean) || isLocalHost()) return { slot: 0, key: '' };

    const index = firstUsable(slots, now, { skip, ignoreRest });
    if (index < 0) return null;

    const before = lastUsed >= 0 ? lastUsed : 0;
    if (index !== before && !ignoreRest) {
        logger.info({ from: before + 1, to: index + 1 }, `bot memakai kunci AI ${index + 1} (sebelumnya kunci ${before + 1})`);
        healed(index > before ? `Kunci AI ${before + 1} tidak bisa dipakai, bot pindah ke kunci ${index + 1}` : `Kunci AI ${index + 1} sudah pulih, bot kembali memakai kunci ${index + 1}`, 'otomatis');
    }
    lastUsed = index;
    announcedAllResting = false;

    return { slot: index + 1, key: slots[index] };
}

export function fullRecheckDue(now = Date.now()) {
    if (now - lastFullRecheck < FULL_RECHECK_EVERY_MS) return false;
    lastFullRecheck = now;

    return true;
}

export const noteCheckedAll = (now = Date.now()) => {
    lastFullRecheck = now;
};

export function confirmKey(key, now = Date.now()) {
    load();
    if (!holdOf(key)) return false;

    resting.delete(fingerprint(key));
    announcedAllResting = false;
    persist(now);

    return true;
}

export function chooseKey(slot, now = Date.now()) {
    load();
    const number = Number(slot);
    const key = Number.isInteger(number) ? keySlots()[number - 1] : '';
    if (!key) throw Object.assign(new Error(`Kunci ${slot} belum diisi: isi kunci itu dulu di Atur AI`), { statusCode: 422 });

    resting.delete(fingerprint(key));
    pinned = number - 1;
    announcedAllResting = false;
    persist(now);
    logger.info({ slot: number }, `kunci AI ${number} dipilih admin untuk dipakai sekarang`);

    return keyStatus(now);
}

export function releaseKey(key, now = Date.now()) {
    load();
    const was = isResting(key, now);
    resting.delete(fingerprint(key));
    announcedAllResting = false;
    persist(now);

    return was;
}

export const currentKey = () => pickKey()?.key ?? keySlots().find(Boolean) ?? '';

export function markKey(key, status, message = '', now = Date.now()) {
    if (!key) return;
    load();

    const slotIndex = keySlots().indexOf(key);
    if (slotIndex === pinned) pinned = -1;
    const reason = classifyRefusal(status, message);
    const rejected = reason === 'ditolak';
    const duration = rejected ? REJECTED_COOLDOWN_MS : reason === 'habis' ? restingMs() : TRANSIENT_COOLDOWN_MS;
    resting.set(fingerprint(key), { until: now + duration, reason, status, message: String(message ?? '').slice(0, 200) });
    persist(now);

    if (rejected) {
        const slot = keySlots().indexOf(key) + 1;
        logger.warn({ slot, status }, `kunci AI ${slot} ditolak Ollama (tidak valid), dilewati`);
    }
}

export function allRestingError(now = Date.now()) {
    load();
    const filled = keySlots().filter(Boolean);
    const recovery = Math.min(...filled.map((key) => holdOf(key)?.until ?? now));

    if (!announcedAllResting) {
        announcedAllResting = true;
        logger.warn({ keys: filled.length, recoversAt: new Date(recovery).toISOString() }, 'semua kunci AI sudah dicek satu per satu dan semuanya habis jatahnya: bot diam sampai ada yang pulih');
    }

    const said = [...new Set(filled.map((key) => holdOf(key)).filter((hold) => hold?.message).map((hold) => `${hold.status}: ${hold.message}`))].slice(0, 2).join(' | ');

    return Object.assign(new Error(`Ollama 429: semua kunci AI sudah dicek satu per satu dan semuanya habis jatahnya${said ? ` (jawaban Ollama ${said})` : ''}`), { status: 429 });
}

export function keyStatus(now = Date.now()) {
    load();
    const slots = keySlots();
    const active = firstUsable(slots, now);

    return slots.map((key, index) => {
        const slot = index + 1;
        if (!key) return { slot, state: 'kosong', until: null };

        const hold = holdOf(key);
        if (hold && hold.until > now) return { slot, state: hold.reason, until: new Date(hold.until).toISOString(), status: hold.status ?? null, message: hold.message ?? '' };

        return { slot, state: index === active ? 'aktif' : 'siap', until: null };
    });
}

export function resetKeyStates() {
    loaded = true;
    resting.clear();
    pinned = -1;
    lastUsed = -1;
    lastFullRecheck = 0;
    announcedAllResting = false;
    persist();
}

export function reloadKeyStates() {
    loaded = false;
    resting.clear();
    pinned = -1;
    lastUsed = -1;
    lastFullRecheck = 0;
    announcedAllResting = false;
}
