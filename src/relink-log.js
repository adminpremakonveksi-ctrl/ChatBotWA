import { recordActivity } from './activity.js';
import { all } from './db.js';

export const RELINK_SOURCE = 'tautan';

const RELEASED = ['scan ulang dari dashboard', 'dilepas dari HP'];

export const noteRelink = (action, detail = null) => recordActivity({ source: RELINK_SOURCE, action, detail });

const childOf = (data) => (Array.isArray(data?.content) ? data.content.find((child) => child && typeof child === 'object') : null);

export function disconnectDetail(error) {
    const data = error?.data;
    const child = childOf(data);
    const reason = child?.attrs?.type ?? child?.tag ?? data?.reason ?? null;
    const statusCode = error?.output?.statusCode ?? error?.statusCode ?? null;

    return {
        statusCode: Number.isFinite(Number(statusCode)) && statusCode !== null ? Number(statusCode) : null,
        reason: reason == null ? null : String(reason).slice(0, 60),
        message: String(error?.message ?? '').slice(0, 120),
    };
}

export const disconnectText = ({ statusCode, reason, message }) => [
    statusCode != null && `kode ${statusCode}`,
    reason && `alasan ${reason}`,
    message && `pesan "${message}"`,
].filter(Boolean).join(', ') || 'WhatsApp tidak menyebut alasannya';

export function relinkSummary(days = 7) {
    const rows = all(
        `SELECT at, action FROM activity_log WHERE source = ? AND at >= datetime('now', ?) ORDER BY id DESC`,
        [RELINK_SOURCE, `-${Math.min(90, Math.max(1, Number(days) || 7))} days`],
    );
    const paired = rows.filter((row) => row.action === 'nomor ditautkan');
    const released = rows.filter((row) => RELEASED.includes(row.action));

    return {
        days: Number(days) || 7,
        paired: paired.length,
        released: released.length,
        lastPairedAt: paired[0]?.at ?? null,
        lastReleasedAt: released[0]?.at ?? null,
    };
}
