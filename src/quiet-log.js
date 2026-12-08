import { safeWrite } from './log-safety.js';

export const QUIET_WINDOW_MS = 10 * 60000;

const seen = new Map();

export function resetQuietLog() {
    seen.clear();
}

export function quietError(log, { kind, error, message, detail = {}, at = Date.now() }) {
    const key = String(kind ?? message ?? 'gagal');
    const previous = seen.get(key);
    const code = error?.code ?? error?.name ?? null;
    const text = String(error?.message ?? error ?? 'tanpa pesan').slice(0, 160);

    if (previous && at - previous.at < QUIET_WINDOW_MS) {
        previous.count += 1;

        return false;
    }
    const count = previous ? previous.count : 0;
    seen.set(key, { at, count: 0 });
    safeWrite(() => log?.warn(
        { quiet: true, kode: code, err: text, ...(count ? { sebelumnya: count } : {}), ...detail },
        count ? `${message} (${count} kali sejak baris terakhir)` : message,
    ));

    return true;
}
