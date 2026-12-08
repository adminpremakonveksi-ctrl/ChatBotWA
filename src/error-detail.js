import { scrubSecrets } from './log-text.js';

export const DATA_LIMIT = 400;
export const STACK_LINES = 5;

const emptyDetail = () => ({ nama: null, pesan: null, kode: null, status: null, data: null, operasi: null, stack: null });

const clipped = (value, limit) => {
    try {
        if (value === null || value === undefined) return null;
        const text = scrubSecrets(String(value));

        return text ? text.slice(0, limit) : null;
    } catch {
        return null;
    }
};

const serialised = (value) => {
    if (value === undefined || value === null) return null;
    try {
        const text = JSON.stringify(value);

        return typeof text === 'string' ? text : String(value);
    } catch {
        try {
            return String(value);
        } catch {
            return null;
        }
    }
};

const SECRET_JSON_VALUE = /("(?:[A-Za-z0-9_.-]*[-_])?(?:authorization|access[_-]?token|api[_-]?key|apikey|password|passwd|secret|token|auth|key)"\s*:\s*)"(?:[^"\\]|\\.)*"/gi;

const maskedJson = (text) => text.replace(SECRET_JSON_VALUE, '$1"[disamarkan]"');

const stackOf = (error) => {
    if (typeof error?.stack !== 'string') return null;
    const lines = error.stack.split('\n').slice(0, STACK_LINES).join('\n');

    return clipped(lines, 2000);
};

export function describeError(error) {
    if (error === null || error === undefined) return emptyDetail();
    if (typeof error !== 'object' && typeof error !== 'function') {
        return { ...emptyDetail(), nama: typeof error, pesan: clipped(error, DATA_LIMIT) };
    }
    try {
        const status = error.output?.statusCode ?? error.statusCode ?? null;

        return {
            nama: clipped(error.name, 60),
            pesan: clipped(error.message, DATA_LIMIT),
            kode: clipped(error.code, 80),
            status: typeof status === 'number' ? status : clipped(status, 40),
            data: clipped(maskedJson(serialised(error.data) ?? ''), DATA_LIMIT),
            operasi: error.operasi ?? null,
            stack: stackOf(error),
        };
    } catch {
        return emptyDetail();
    }
}

export function addressKind(value) {
    const text = String(value ?? '').trim();
    if (!text) return null;
    const at = text.lastIndexOf('@');
    if (at === -1) return 'server';
    const head = text.slice(0, at);
    const server = text.slice(at + 1);
    const base = server === 'lid' ? 'lid' : server === 's.whatsapp.net' ? 'pn' : server === 'g.us' ? 'grup' : 'lain';

    return head.includes(':') ? `${base}+perangkat` : base;
}

const usersIn = (content, found = []) => {
    if (!Array.isArray(content)) return found;
    for (const node of content) {
        if (!node || typeof node !== 'object') continue;
        if (node.tag === 'user') found.push(node);
        usersIn(node.content, found);
    }

    return found;
};

function describeNode(node) {
    const attrs = node?.attrs ?? {};
    const content = Array.isArray(node?.content) ? node.content : [];
    const users = usersIn(content);
    const jenisUser = {};

    for (const user of users) {
        const kind = addressKind(user?.attrs?.jid) ?? 'tanpa alamat';
        jenisUser[kind] = (jenisUser[kind] ?? 0) + 1;
    }

    return {
        tag: node?.tag ?? null,
        xmlns: attrs.xmlns ?? null,
        type: attrs.type ?? null,
        to: addressKind(attrs.to),
        tagAnak: content[0]?.tag ?? null,
        jumlahUser: users.length,
        jenisUser: users.length ? jenisUser : null,
    };
}

const messageKind = (content) => {
    if (!content || typeof content !== 'object') return 'lain';
    if (typeof content.text === 'string') return 'text';
    for (const key of ['image', 'video', 'audio', 'document', 'sticker']) if (content[key]) return key;

    return 'lain';
};

const operationOf = (method, args) => {
    if (method === 'query' || method === 'sendNode') return describeNode(args[0]);

    return { kirim: 'pesan', to: addressKind(args[0]), jenis: messageKind(args[1]), id: args[2]?.messageId ?? null };
};

const annotate = (error, operation) => {
    if (!error || typeof error !== 'object') return;
    try {
        if (!error.operasi) error.operasi = operation;
    } catch {
        return;
    }
};

const WRAPPED = Symbol('operasi');

const OPERATION_METHODS = ['query', 'sendNode', 'sendMessage', 'relayMessage'];

export function wrapSocketErrors(socket) {
    if (!socket || (typeof socket !== 'object' && typeof socket !== 'function')) return socket;

    for (const method of OPERATION_METHODS) {
        const original = socket[method];
        if (typeof original !== 'function' || original[WRAPPED]) continue;
        const wrapped = function (...args) {
            let result;
            try {
                result = original.apply(this, args);
            } catch (error) {
                annotate(error, operationOf(method, args));
                throw error;
            }
            if (!result || typeof result.then !== 'function') return result;

            return result.catch((error) => {
                annotate(error, operationOf(method, args));
                throw error;
            });
        };
        wrapped[WRAPPED] = true;
        try {
            socket[method] = wrapped;
        } catch {
            continue;
        }
    }

    return socket;
}
