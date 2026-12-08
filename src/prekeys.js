import { getBinaryNodeChild } from 'baileys';

import { withDeadline } from './deadline.js';

export const DEFAULT_PREKEY_MINIMUM = 20;
export const DEFAULT_PREKEY_BATCH = 30;
export const DEFAULT_PREKEY_DEADLINE_MS = 20000;

const SERVER_JID = 's.whatsapp.net';
const inFlight = new WeakSet();

const countOf = (answer) => {
    const child = getBinaryNodeChild(answer, 'count');
    const value = child?.attrs?.value;

    return value === undefined || value === null || value === '' ? null : Number(value);
};

export async function ensurePreKeys({
    socket,
    minimum = DEFAULT_PREKEY_MINIMUM,
    batch = DEFAULT_PREKEY_BATCH,
    log = null,
    deadlineMs = DEFAULT_PREKEY_DEADLINE_MS,
} = {}) {
    const failure = (error) => {
        const message = error?.message ?? String(error);
        log?.warn({ quiet: true, err: message }, 'gagal memeriksa kunci sekali pakai');

        return { ok: false, count: null, uploaded: 0, error: message };
    };

    if (!socket || typeof socket.query !== 'function' || typeof socket.generateMessageTag !== 'function') {
        return { ok: false, count: null, uploaded: 0, skipped: 'socket' };
    }
    if (inFlight.has(socket)) {
        return { ok: false, count: null, uploaded: 0, skipped: 'berjalan' };
    }

    inFlight.add(socket);
    try {
        const answer = await withDeadline(() => socket.query({
            tag: 'iq',
            attrs: { id: socket.generateMessageTag(), xmlns: 'encrypt', type: 'get', to: SERVER_JID },
            content: [{ tag: 'count', attrs: {} }],
        }), deadlineMs, 'pre-key count');
        const count = countOf(answer);
        if (count === null || !Number.isFinite(count)) {
            return failure(new Error('jawaban jumlah kunci sekali pakai tidak terbaca'));
        }

        log?.info({ jumlah: count, minimum }, 'kunci sekali pakai di server');
        if (count > minimum) {
            return { ok: true, count, uploaded: 0 };
        }

        await withDeadline(() => socket.uploadPreKeys(batch), deadlineMs, 'pre-key upload');
        log?.info({ jumlah: count, diunggah: batch }, 'kunci sekali pakai diunggah');

        return { ok: true, count, uploaded: batch };
    } catch (error) {
        return failure(error);
    } finally {
        inFlight.delete(socket);
    }
}
