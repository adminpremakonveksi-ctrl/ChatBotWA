
import { jidDecode } from 'baileys';

export const NON_CHANNEL_MEX = 'mex-update';

export const isNonChannelMex = (node) =>
    node?.attrs?.type === 'mex' && !(Array.isArray(node.content) && node.content.some((child) => child?.tag === 'mex'));

export function fixMexNotifications(socket) {
    const ws = socket?.ws;
    if (typeof ws?.prependListener !== 'function') return false;

    ws.prependListener('CB:notification', (node) => {
        if (isNonChannelMex(node)) node.attrs.type = NON_CHANNEL_MEX;
    });

    return true;
}

export function fixDeviceCacheNotifications(socket, cache) {
    if (typeof socket?.ws?.prependListener !== 'function' || typeof cache?.del !== 'function') return false;
    socket.ws.prependListener('CB:notification', (node) => {
        if (node?.attrs?.type !== 'devices' || !Array.isArray(node.content)) return;
        const address = node.content.find((child) => child?.attrs?.jid)?.attrs.jid;
        const notified = jidDecode(address)?.user;
        if (!notified) return;
        cache.del(notified);
        const own = [socket.user?.id, socket.user?.lid].map((jid) => jidDecode(jid)?.user).filter(Boolean);
        if (own.includes(notified)) for (const id of own) cache.del(id);
    });
    return true;
}

export function makePlaceholderCache(ttlMs = 60 * 60 * 1000, clock = () => Date.now()) {
    const entries = new Map();
    const valid = (key) => key !== null && key !== undefined && key !== '';

    return {
        get(key) {
            if (!valid(key)) return undefined;
            const entry = entries.get(String(key));
            if (!entry) return undefined;
            if (entry.until <= clock()) {
                entries.delete(String(key));

                return undefined;
            }

            return entry.value;
        },
        set(key, value) {
            if (!valid(key)) return false;
            entries.set(String(key), { value, until: clock() + ttlMs });
            if (entries.size > 1000) for (const [k, e] of entries) if (e.until <= clock()) entries.delete(k);
            while (entries.size > 1000) entries.delete(entries.keys().next().value);

            return true;
        },
        del(key) {
            return valid(key) ? Number(entries.delete(String(key))) : 0;
        },
    };
}

export function compactDecryptError(err) {
    if (!err || typeof err !== 'object') return String(err ?? '');

    return {
        name: err.name,
        message: String(err.message ?? '').slice(0, 300),
        senderJid: err.senderJid,
        e2eType: err.e2eType,
        records: err.records,
        sessionInfo: err.sessionInfo,
    };
}

const FULL_ERROR_WINDOW_MS = 60 * 60000;
const FULL_ERROR_KEPT = 500;

export function errorForLog(err, seen = new Map(), now = Date.now()) {
    if (!err || typeof err !== 'object') return String(err ?? '');
    const key = [err.name, String(err.message ?? '').slice(0, 80), err.senderJid, err.e2eType].join('|');
    const last = seen.get(key);
    if (last !== undefined && now - last < FULL_ERROR_WINDOW_MS) return compactDecryptError(err);
    seen.set(key, now);
    if (seen.size > FULL_ERROR_KEPT) seen.delete(seen.keys().next().value);

    return err;
}

export const HANDLED_BY_SESSION = /^(stream errored out|error in validating connection|dropping spoofed self-only protocolMessage)/;

export const PREKEY_INFO_LINE = /pre-keys?|identity changed|unknown encrypt notification/i;

export function sessionHandledLog(log, infoLog = log, recover = () => {}, healMessage = () => false, seen = new Map(), onNote = null) {
    const note = (level, first, message) => {
        try {
            onNote?.(level, first, message);
        } catch {
        }
    };
    const pass = (level) => (first, second, ...rest) => {
        const message = typeof first === 'string' ? first : second;
        note(level, first, message);
        if (message === 'failed to decrypt message' && healMessage(first)) {
            return log[level]({ ...first, err: errorForLog(first.err, seen), quiet: true, recovery: 'automatic' }, second, ...rest);
        }
        const detail = first?.err?.message ?? first?.err ?? first?.trace ?? '';
        if (message === 'error in sending keep alive' || (/unexpected error in 'processing message'/.test(String(message)) && /connection closed|timed? ?out/i.test(String(detail)))) {
            if (recover() === true) return log[level]({ ...first, quiet: true, recovery: 'reconnect' }, second, ...rest);
        }
        if (HANDLED_BY_SESSION.test(String(message ?? ''))) return infoLog.info(first, second, ...rest);

        return log[level](first, second, ...rest);
    };

    return {
        get level() { return log.level; },
        set level(value) { log.level = value; },
        trace: (...args) => log.trace(...args),
        debug: (...args) => log.debug(...args),
        info: (first, second, ...rest) => {
            const message = typeof first === 'string' ? first : second;
            note('info', first, message);
            if (PREKEY_INFO_LINE.test(String(message ?? ''))) return infoLog.info(first, second, ...rest);

            return log.info(first, second, ...rest);
        },
        warn: pass('warn'),
        error: pass('error'),
        fatal: (...args) => log.fatal(...args),
        child: (bindings, options) => sessionHandledLog(log.child(bindings, options), infoLog.child(bindings), recover, healMessage, seen, onNote),
    };
}
