import { createHash } from 'node:crypto';

import { keyStatus } from './ai-keys.js';
import { config } from './config.js';
import { getSetting, setSetting } from './db.js';
import { describeError } from './error-detail.js';
import { errorsSince, latestErrorId } from './errors.js';
import { healed } from './heal-log.js';
import { logger } from './logger.js';
import { quietError } from './quiet-log.js';

const log = logger.child({ part: 'alerts' });

export const REPEAT_AFTER_MS = 6 * 3600000;
export const GAP_MS = 10 * 60000;
const MAX_ITEMS = 3;
const SENT_KEY = 'alert:sent';
const SEEN_KEY = 'alert:connected_at';
export const UPDATE_NOTICE_KEY = 'update:notice_pending';
export const SILENCE_PENDING_KEY = 'alert:silence_pending';
export const SILENCE_RECOVERY_KEY = 'alert:silence_recovery_pending';
export const SILENCE_SENT_KEY = 'alert:silence_sent_at';
export const HEAL_PENDING_KEY = 'alert:heal_pending';
export const HEAL_SENT_KEY = 'alert:heal_sent_at';
export const SILENCE_FROM = '17:15';
export const SILENCE_UNTIL = '23:00';
export const SILENCE_NOTICE_MS = 40 * 60000;
export const CUSTOMER_SILENCE_NOTICE_MS = 90 * 60000;
export const SILENCE_REPEAT_MS = 2 * 3600000;

const state = { cursor: 0 };

export const resetAlertState = (cursor = 0) => {
    state.cursor = cursor;
};

const readSent = () => {
    try {
        return JSON.parse(getSetting(SENT_KEY) || '{}');
    } catch {
        return {};
    }
};

const clock = (date) => new Intl.DateTimeFormat('id-ID', { timeZone: config.bot.timezone, hour: '2-digit', minute: '2-digit', hour12: false }).format(date).replace(':', '.');

const length = (ms) => {
    const minutes = Math.round(ms / 60000);
    if (minutes < 60) return `${minutes} menit`;

    return `${Math.floor(minutes / 60)} jam${minutes % 60 ? ` ${minutes % 60} menit` : ''}`;
};

export function actionAlerts(entries, sent, at = Date.now()) {
    const fresh = new Map();

    for (const entry of entries) {
        if (entry.guide?.level !== 'tindak' || !entry.guide.known || !entry.guide.push) continue;
        const key = entry.guide.meaning;
        if (fresh.has(key) || at - (sent[key] ?? 0) < REPEAT_AFTER_MS) continue;
        fresh.set(key, entry.guide);
    }

    return [...fresh.entries()].slice(0, MAX_ITEMS).map(([key, guide]) => ({ key, meaning: guide.meaning, todo: guide.todo }));
}

export function actionText(items) {
    const blocks = items.map((item) => `*${item.meaning}*\n${item.todo}`).join('\n\n');

    return `⚠️ ${config.bot.botName} perlu dicek\n\n${blocks}\n\nRincian lengkap ada di dashboard bot, halaman Ringkasan.`;
}

export function gapText(from, to) {
    return `ℹ️ ${config.bot.botName} sempat tidak tersambung ke WhatsApp sekitar ${length(to - from)} (${clock(new Date(from))} sampai ${clock(new Date(to))}). Pelanggan yang menulis di jam itu belum dibalas bot. Cek chat masuk pada jam tersebut di WhatsApp Business. Sekarang bot sudah tersambung lagi.`;
}

export function updateNoticeText(result) {
    const sha = String(result?.sha ?? '').slice(0, 7);
    const from = String(result?.from ?? '').slice(0, 7);

    if (result?.ok === false && result?.stalled) {
        return `Pembaruan otomatis ke versi ${sha} berhenti di tengah jalan. Bot tetap berjalan dan akan mencoba memasang lagi sendiri. Tidak perlu apa-apa.`;
    }

    if (result?.ok === false) {
        return `Pembaruan otomatis ke versi ${sha} gagal, jadi bot kembali ke versi sebelumnya${from ? ` (${from})` : ''}. Tidak perlu apa-apa; bot tetap berjalan.`;
    }

    return `Bot diperbarui otomatis ke versi ${sha}.`;
}

export function queueUpdateNotice(result) {
    setSetting(UPDATE_NOTICE_KEY, JSON.stringify({
        sha: result?.sha ?? null,
        from: result?.from ?? null,
        ok: result?.ok !== false,
        at: result?.at ?? new Date().toISOString(),
    }));
}

const pendingUpdateNotice = () => {
    try {
        return JSON.parse(getSetting(UPDATE_NOTICE_KEY) || 'null');
    } catch {
        return null;
    }
};

const moment = (value) => {
    if (value === null || value === undefined || value === '') return null;
    const date = typeof value === 'number' ? new Date(value) : new Date(String(value).includes('T') ? value : `${String(value).replace(' ', 'T')}Z`);

    return Number.isNaN(date.getTime()) ? null : date;
};

const clockOf = (value) => {
    const date = moment(value);

    return date ? clock(date) : '-';
};

export function silenceNoticeText({ since, keyState = null, kind = 'pesan' } = {}) {
    const first = kind === 'pelanggan'
        ? `Peringatan: sudah lama tidak ada pesan pelanggan yang sampai ke bot, terakhir ${clockOf(since)}. Bisa jadi memang sepi. Tetapi kalau di HP toko ada pelanggan yang menulis, pesannya tidak sampai ke bot. Mohon cek HP toko dan balas langsung bila ada, lalu kabari developer jamnya. Jangan scan ulang dulu.`
        : `Peringatan: bot tersambung tetapi tidak menerima pesan apa pun sejak ${clockOf(since)}. Kalau ada pelanggan yang menulis di HP toko, pesannya belum sampai ke bot. Mohon balas langsung dari HP toko, dan kabari developer jamnya.`;
    const state = keyState ?? keyStatus()[0]?.state ?? null;

    return state === 'habis' ? `${first}\nCatatan: saldo Ollama juga habis, jadi isi kredit di ollama.com/plans.` : first;
}

export function silenceRecoveryText({ since } = {}) {
    return `Bot sudah menerima pesan lagi sejak ${clockOf(since)}.`;
}

export function silenceNoticeAllowed(at = Date.now()) {
    if (!config.recap.alerts || !config.recap.to.length) return false;
    const last = Number(getSetting(SILENCE_SENT_KEY) || 0);

    return !last || at - last >= SILENCE_REPEAT_MS;
}

export function queueSilenceNotice({ since, keyState = null, kind = 'pesan', at = Date.now() } = {}) {
    if (!silenceNoticeAllowed(at)) return false;
    setSetting(SILENCE_PENDING_KEY, JSON.stringify({ since: moment(since)?.toISOString() ?? null, keyState, kind, at: new Date(at).toISOString() }));
    setSetting(SILENCE_SENT_KEY, String(at));

    return true;
}

export function queueSilenceRecovery(since) {
    setSetting(SILENCE_RECOVERY_KEY, JSON.stringify({ since: moment(since)?.toISOString() ?? null, at: new Date().toISOString() }));
}

export function queueHealWarning(text, at = Date.now()) {
    if (!config.recap.alerts || !config.recap.to.length) return false;
    const last = Number(getSetting(HEAL_SENT_KEY) || 0);
    if (last && at - last < REPEAT_AFTER_MS) return false;
    setSetting(HEAL_PENDING_KEY, JSON.stringify({ text: String(text).slice(0, 800), at: new Date(at).toISOString() }));
    setSetting(HEAL_SENT_KEY, String(at));

    return true;
}

export async function deliverHealWarning({ session, bot }, sent = []) {
    if (!config.recap.alerts || !config.recap.to.length) return sent;
    const pending = readPending(HEAL_PENDING_KEY);
    if (!pending?.text) return sent;
    try {
        await deliver({ session, bot }, pending.text, `pulih-${pending.at}`);
        setSetting(HEAL_PENDING_KEY, '');
        sent.push('pemulihan');
    } catch (error) {
        log.info({ err: error.message, rincian: describeError(error) }, 'kabar sambungan tidak pulih belum terkirim, dicoba lagi');
    }

    return sent;
}

const readPending = (key) => {
    try {
        return JSON.parse(getSetting(key) || 'null');
    } catch {
        return null;
    }
};

export async function deliverSilenceNotices({ session, bot }, sent = []) {
    if (!config.recap.alerts || !config.recap.to.length) return sent;
    const notice = readPending(SILENCE_PENDING_KEY);
    if (notice) {
        try {
            await deliver({ session, bot }, silenceNoticeText(notice), `diam-${notice.since}`);
            setSetting(SILENCE_PENDING_KEY, '');
            sent.push('diam');
        } catch (error) {
            log.info({ err: error.message, rincian: describeError(error) }, 'kabar bot tidak menerima pesan belum terkirim, dicoba lagi');

            return sent;
        }
    }

    const recovery = readPending(SILENCE_RECOVERY_KEY);
    if (recovery) {
        try {
            await deliver({ session, bot }, silenceRecoveryText(recovery), `diam-pulih-${recovery.since}`);
            setSetting(SILENCE_RECOVERY_KEY, '');
            sent.push('diam-pulih');
        } catch (error) {
            log.info({ err: error.message, rincian: describeError(error) }, 'kabar bot menerima pesan lagi belum terkirim, dicoba lagi');
        }
    }

    return sent;
}

async function deliver({ session, bot }, text, tag) {
    for (const number of config.recap.to) {
        const id = `3EB0${createHash('sha256').update(`${session.key}|${tag}|${number}|${text}`).digest('hex').slice(0, 28).toUpperCase()}`;
        await bot.sendNotice(session.key, session, `${number}@s.whatsapp.net`, text, id);
    }
}

export async function checkAlerts({ manager, bot }, at = Date.now()) {
    if (!config.recap.alerts || !config.recap.to.length) {
        state.cursor = latestErrorId();

        return { sent: [] };
    }

    const session = await manager.defaultSession().catch((error) => {
        quietError(log, { kind: 'sesi-rekap', error, message: 'nomor WhatsApp untuk peringatan pemilik belum bisa dipakai' });

        return null;
    });
    if (!session || session.state !== 'connected') return { sent: [] };

    const sent = [];
    const lastSeen = Number(getSetting(SEEN_KEY) || 0);

    if (lastSeen && at - lastSeen >= GAP_MS) {
        healed(`WhatsApp tersambung lagi setelah terputus sekitar ${length(at - lastSeen)}`, 'otomatis');
        await deliver({ session, bot }, gapText(lastSeen, at), `gap-${lastSeen}`);
        sent.push('terputus');
    }
    setSetting(SEEN_KEY, String(at));

    const notice = pendingUpdateNotice();
    const noticeDelivery = notice
        ? deliver({ session, bot }, updateNoticeText(notice), `pembaruan-${notice.at}`).then(() => {
            setSetting(UPDATE_NOTICE_KEY, '');
            sent.push('pembaruan');
        }).catch((error) => {
            log.info({ err: error.message, rincian: describeError(error) }, 'pemberitahuan pembaruan belum terkirim, dicoba lagi');
        })
        : Promise.resolve();

    const remembered = readSent();
    const entries = errorsSince(state.cursor);
    const items = actionAlerts(entries, remembered, at);
    const alertsDelivery = items.length
        ? deliver({ session, bot }, actionText(items), `act-${at}`).then(() => {
            for (const item of items) remembered[item.key] = at;
            setSetting(SENT_KEY, JSON.stringify(remembered));
            sent.push(...items.map((item) => item.meaning));
        })
        : Promise.resolve();

    const results = await Promise.allSettled([noticeDelivery, alertsDelivery]);
    const failure = results.find((result) => result.status === 'rejected');
    if (failure) throw failure.reason;

    await deliverSilenceNotices({ session, bot }, sent);
    await deliverHealWarning({ session, bot }, sent);

    state.cursor = latestErrorId();

    return { sent };
}

export function startAlerts({ manager, bot }) {
    let running = false;

    const tick = async () => {
        if (running) return;
        running = true;

        try {
            const { sent } = await checkAlerts({ manager, bot });
            if (sent.length) log.info({ sent }, 'peringatan dikirim ke pemilik');
        } catch (error) {
            log.info({ err: error.message, rincian: describeError(error) }, 'peringatan ke pemilik belum terkirim, dicoba lagi');
        } finally {
            running = false;
        }
    };

    const first = setTimeout(tick, 45000);
    const timer = setInterval(tick, 60000);

    return () => {
        clearTimeout(first);
        clearInterval(timer);
    };
}
