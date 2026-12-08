import { config } from './config.js';
import { scrubSecrets } from './log-text.js';

export const BLACKBOX_SIZE = 200;
export const BLACKBOX_SHOWN = 30;
export const BLACKBOX_REPEAT_MS = 10 * 60000;

const LEVEL_NAMES = { 10: 'trace', 20: 'debug', 30: 'info', 40: 'warn', 50: 'error', 60: 'fatal' };
const SUMMARY_FIELDS = ['kode', 'alasan', 'tahap', 'statusCode', 'menit', 'percobaan', 'jenis', 'sisaMenit'];

const state = {
    events: [],
    lastAt: 0,
    lastReason: '',
    repeats: 0,
    clock: () => Date.now(),
};

export const setBlackBoxClock = (fn) => {
    state.clock = typeof fn === 'function' ? fn : () => Date.now();

    return state.clock;
};

export function resetBlackBox() {
    state.events.length = 0;
    state.lastAt = 0;
    state.lastReason = '';
    state.repeats = 0;
}

let shopClockFormat = null;
let shopClockZone = null;

const shopClock = (at) => {
    try {
        if (!shopClockFormat || shopClockZone !== config.bot.timezone) {
            shopClockFormat = new Intl.DateTimeFormat('id-ID', { timeZone: config.bot.timezone, hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
            shopClockZone = config.bot.timezone;
        }

        return shopClockFormat.format(new Date(at)).replace(/:/g, '.');
    } catch {
        return new Date(at).toISOString().slice(11, 19).replace(/:/g, '.');
    }
};

const summaryOf = (message, detail) => {
    const extra = SUMMARY_FIELDS
        .filter((key) => detail?.[key] !== undefined && detail?.[key] !== null && detail?.[key] !== '')
        .map((key) => `${key} ${scrubSecrets(String(detail[key])).slice(0, 40)}`)
        .join(', ');

    return [scrubSecrets(String(message ?? '').slice(0, 120)), extra].filter(Boolean).join(' · ').slice(0, 200);
};

const jidOf = (detail) => detail?.jid ?? detail?.from ?? detail?.chat ?? detail?.who ?? null;

export function noteEvent({ level = 30, message = '', detail = {}, part = null, at = state.clock() } = {}) {
    const name = LEVEL_NAMES[level] ?? String(level);
    state.events.push({
        waktu: shopClock(at),
        jenis: [name, part].filter(Boolean).join(' ').slice(0, 40),
        jid: jidOf(detail),
        ringkas: summaryOf(message, detail),
        level,
    });
    if (state.events.length > BLACKBOX_SIZE) state.events.splice(0, state.events.length - BLACKBOX_SIZE);

    return state.events.length;
}

export const blackBoxEvents = () => state.events.map((event) => ({ ...event }));

export function takeRecording({ reason = '', limit = BLACKBOX_SHOWN, now = state.clock() } = {}) {
    const recent = state.events.slice(-limit);
    if (!recent.length) return null;
    const key = scrubSecrets(String(reason ?? '')).slice(0, 120);
    if (key && key === state.lastReason && now - state.lastAt < BLACKBOX_REPEAT_MS) {
        state.repeats += 1;

        return null;
    }
    const repeats = state.repeats;
    state.repeats = 0;
    state.lastReason = key;
    state.lastAt = now;

    return {
        alasan: key,
        peristiwa: recent.map((event) => ({ waktu: event.waktu, jenis: event.jenis, jid: event.jid, ringkas: event.ringkas })),
        diulang: repeats,
    };
}
