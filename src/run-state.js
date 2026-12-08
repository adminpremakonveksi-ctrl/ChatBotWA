import fs from 'node:fs';
import { all, getSetting, setSetting } from './db.js';
import { recordActivity } from './activity.js';
import { logger } from './logger.js';
import { quietError } from './quiet-log.js';

export const RUN_SOURCE = 'sistem';
export const ABRUPT_ACTION = 'bot berhenti tanpa ditutup rapi';

const STATE = 'run:state';
const ALIVE = 'run:alive_at';
const LAST_BEAT = 'run:last_beat';
const HEARTBEAT_MS = 60000;

let timer = null;

const beat = (now) => setSetting(ALIVE, String(now()));

export function lastBeat() {
    try {
        const parsed = JSON.parse(getSetting(LAST_BEAT) || 'null');

        return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
        return null;
    }
}

export function noteBeat({ pada, keadaan }) {
    try {
        setSetting(LAST_BEAT, JSON.stringify({ pada: pada ?? null, keadaan: keadaan ?? null }));
    } catch (error) {
        quietError(logger, { kind: 'denyut', error, message: 'denyut bot tidak tersimpan di setelan' });
    }
}

export function markBoot({ flagFile = null, now = Date.now } = {}) {
    const wasRunning = getSetting(STATE) === 'running';
    const aliveAt = Number(getSetting(ALIVE)) || null;
    const planned = Boolean(flagFile) && fs.existsSync(flagFile);
    if (flagFile) fs.rmSync(flagFile, { force: true });

    const abrupt = wasRunning && !planned;
    if (abrupt) {
        recordActivity({
            source: RUN_SOURCE,
            action: ABRUPT_ACTION,
            detail: {
                terakhirHidup: aliveAt ? new Date(aliveAt).toISOString() : null,
                menitMati: aliveAt ? Math.max(0, Math.round((now() - aliveAt) / 60000)) : null,
            },
        });
    }

    setSetting(STATE, 'running');
    beat(now);
    clearInterval(timer);
    timer = setInterval(() => beat(now), HEARTBEAT_MS);
    timer.unref?.();

    return {
        abrupt,
        lastAliveAt: aliveAt ? new Date(aliveAt).toISOString() : null,
        downMinutes: aliveAt ? Math.max(0, Math.round((now() - aliveAt) / 60000)) : null,
    };
}

export function markCleanStop() {
    clearInterval(timer);
    timer = null;
    setSetting(STATE, 'stopped');
}

export function abruptSummary(days = 7) {
    const window = Math.min(90, Math.max(1, Number(days) || 7));
    const rows = all(
        'SELECT at, detail FROM activity_log WHERE source = ? AND action = ? AND at >= datetime(\'now\', ?) ORDER BY id DESC',
        [RUN_SOURCE, ABRUPT_ACTION, '-' + window + ' days'],
    );
    let lastDownMinutes = null;
    try { lastDownMinutes = JSON.parse(rows[0]?.detail ?? 'null')?.menitMati ?? null; } catch {}

    return { days: window, count: rows.length, lastAt: rows[0]?.at ?? null, lastDownMinutes };
}
