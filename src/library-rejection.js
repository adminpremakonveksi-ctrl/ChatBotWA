import { describeError } from './error-detail.js';
import { quietError } from './quiet-log.js';

const LIBRARY_RETRY_FRAMES = ['sendRetryRequest', 'sendPeerDataOperationMessage'];

export function isLibraryRetryRejection(reason) {
    const stack = String(reason?.stack ?? '');

    return String(reason?.message ?? '') === 'bad-request'
        && stack.includes('node_modules/baileys')
        && LIBRARY_RETRY_FRAMES.some((frame) => stack.includes(frame));
}

export const REJECTION_WINDOW_MS = 10 * 60000;

const rejectionTimes = [];

export function resetLibraryRejections() {
    rejectionTimes.length = 0;
}

export function recentLibraryRejections(at = Date.now(), windowMs = REJECTION_WINDOW_MS) {
    while (rejectionTimes.length && at - rejectionTimes[0] > windowMs) rejectionTimes.shift();

    return rejectionTimes.length;
}

export function handleLibraryRejection(reason, log, at = Date.now()) {
    if (!isLibraryRetryRejection(reason)) return false;
    rejectionTimes.push(at);
    quietError(log, {
        kind: 'baileys-retry-bad-request',
        error: reason,
        message: 'WhatsApp menolak permintaan kirim ulang pesan masuk (kunci perangkat ditolak), bot tetap berjalan',
        detail: { rincian: describeError(reason) },
        at,
    });

    return true;
}

export function createRejectionPolicy({ limit = 10, windowMs = 5 * 60000 } = {}) {
    const times = [];

    return function shouldExit(at = Date.now()) {
        times.push(at);
        while (times.length && at - times[0] > windowMs) times.shift();

        return times.length >= limit;
    };
}
