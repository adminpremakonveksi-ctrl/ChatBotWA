import { recordActivity } from './activity.js';
import { all } from './db.js';

export const RELINK_SOURCE = 'tautan';

const RELEASED = ['scan ulang dari dashboard', 'dilepas dari HP'];

export const noteRelink = (action, detail = null) => recordActivity({ source: RELINK_SOURCE, action, detail });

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
