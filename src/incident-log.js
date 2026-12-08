import fs from 'node:fs';
import path from 'node:path';

import { config } from './config.js';
import { logLineTime } from './log-files.js';
import { safeWrite } from './log-safety.js';
import { scrubSecrets } from './log-text.js';

export const INCIDENT_PREFIX = 'kejadian-';
export const INCIDENT_BEFORE_MS = 15 * 60000;
export const INCIDENT_AFTER_MS = 15 * 60000;
export const INCIDENT_MERGE_MS = 60 * 60000;
export const INCIDENT_MAX_BYTES = 2 * 1048576;
export const INCIDENT_TAIL_BYTES = 262144;
export const INCIDENT_SECTION_BYTES = 98304;
export const INCIDENT_MAX_SECTIONS = 20;
export const INCIDENT_NEW_FILE_MS = 10 * 60000;
export const INCIDENT_KEEP_DAYS = 14;
export const INCIDENT_KEEP_FILES = 30;
export const INCIDENT_PENDING_KEY = 'kejadian:pending';

const TEXT_FIELDS = /"(teks|pikirFakta|pikirBelumTahu|penjaga)":(?:"(?:[^"\\]|\\.)*"|null)/g;

const pad = (value) => String(value).padStart(2, '0');

const say = (sink, detail, message) => safeWrite(() => sink?.info(detail, message));

export function incidentName(at) {
    const date = new Date(at);

    return `${INCIDENT_PREFIX}${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}.log`;
}

const freeName = (dir, at) => {
    const base = incidentName(at).replace(/\.log$/, '');
    let name = `${base}.log`;

    for (let index = 2; fs.existsSync(path.join(dir, name)); index++) name = `${base}-${index}.log`;

    return name;
};

const activeLog = (dir) => path.join(dir, 'bot.log');

const closeQuietly = (fd) => {
    try {
        fs.closeSync(fd);
    } catch {
        return false;
    }

    return true;
};

export function readTail(dir, source = null, maxBytes = INCIDENT_TAIL_BYTES) {
    const file = source ?? activeLog(dir);
    let fd = null;

    try {
        const size = fs.statSync(file).size;
        const start = Math.max(0, size - maxBytes);
        const length = size - start;
        if (length <= 0) return '';
        const buffer = Buffer.alloc(length);
        fd = fs.openSync(file, 'r');
        let read = 0;
        while (read < length) {
            const bytes = fs.readSync(fd, buffer, read, length - read, start + read);
            if (!bytes) break;
            read += bytes;
        }
        const text = buffer.subarray(0, read).toString('utf8');
        const firstBreak = start > 0 ? text.indexOf('\n') : -1;

        return firstBreak >= 0 ? text.slice(firstBreak + 1) : text;
    } catch {
        return '';
    } finally {
        if (fd !== null) closeQuietly(fd);
    }
}

export function windowOf(text, from, to) {
    const kept = [];
    let keep = null;

    for (const line of String(text ?? '').split(/\r?\n/)) {
        const at = logLineTime(line);

        if (at) keep = at.getTime() >= from && at.getTime() <= to;
        if (keep && line !== '') kept.push(line);
    }

    return kept.join('\n');
}

export function trimToBytes(text, maxBytes = INCIDENT_MAX_BYTES) {
    const value = String(text ?? '');
    if (Buffer.byteLength(value) <= maxBytes) return value;
    const lines = value.split(/\r?\n/);
    const sizes = lines.map((line) => Buffer.byteLength(line) + 1);
    const total = sizes.reduce((sum, size) => sum + size, 0);
    let excess = total - maxBytes;
    let first = 0;

    while (first < lines.length - 1 && excess > 0) {
        excess -= sizes[first];
        first += 1;
    }

    return lines.slice(first).join('\n');
}

export const normalizeReason = (reason) => String(reason ?? '')
    .replace(/\d+/g, '#')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120) || 'error';

export const keepPrivate = (text) => (config.logging.messageText
    ? String(text ?? '')
    : String(text ?? '').replace(TEXT_FIELDS, (match, field) => `"${field}":"[disembunyikan]"`));

const headerOf = (reason, at, continuation = false) => {
    const date = new Date(at);
    const tail = continuation ? ' (lanjutan sesudahnya)' : '';

    return `===== ${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())} kejadian: ${scrubSecrets(String(reason ?? '')).slice(0, 120)}${tail} =====`;
};

const lastTimeOf = (body, fallback) => {
    const lines = String(body ?? '').split(/\r?\n/);

    for (let index = lines.length - 1; index >= 0; index--) {
        const at = logLineTime(lines[index]);

        if (at) return at.getTime();
    }

    return fallback;
};

const boundFile = (file) => {
    if (fs.statSync(file).size <= INCIDENT_MAX_BYTES) return;
    fs.writeFileSync(file, `${trimToBytes(fs.readFileSync(file, 'utf8'))}\n`);
};

const appendTo = (file, content) => fs.appendFileSync(file, `${content}\n`);

const state = {
    files: new Map(),
    timers: new Map(),
    last: new Map(),
    lastNewFile: null,
    lastNewAt: 0,
    enabled: false,
    dir: null,
    source: null,
    store: null,
    cleanup: null,
    writer: null,
    writing: false,
};

export function enableIncidents({ dir = config.logsDir, source = null, store = null, cleanup = null, writer = null } = {}) {
    state.enabled = true;
    state.dir = dir;
    state.source = source;
    state.store = store;
    state.cleanup = cleanup;
    state.writer = writer;

    return state.dir;
}

export function disableIncidents() {
    state.enabled = false;
    state.dir = null;
    state.source = null;
    state.store = null;
    state.cleanup = null;
    state.writer = null;
    resetIncidentState();
}

export const incidentsEnabled = () => state.enabled;

export function resetIncidentState() {
    for (const timer of state.timers.values()) clearTimeout(timer);
    state.timers.clear();
    state.files.clear();
    state.last.clear();
    state.lastNewFile = null;
    state.lastNewAt = 0;
    state.writing = false;
}

const appendSection = ({ file, reason, at, text, line = null, from = null, to = null, continuation = false }) => {
    const body = trimToBytes(windowOf(scrubSecrets(keepPrivate(text)), from ?? at - INCIDENT_BEFORE_MS, to ?? at + INCIDENT_AFTER_MS), INCIDENT_SECTION_BYTES);
    const extra = line ? scrubSecrets(keepPrivate(String(line).slice(0, 4000))) : '';
    const content = [headerOf(reason, at, continuation), body, extra].filter(Boolean).join('\n');
    const write = state.writer ?? appendTo;

    write(file, content);
    boundFile(file);

    return lastTimeOf(body, at);
};

const pendingList = () => {
    const list = [];

    for (const [file, record] of state.files) {
        for (const section of record.pending) list.push({ dir: path.dirname(file), file: path.basename(file), reason: section.reason, at: section.at, writtenTo: section.writtenTo });
    }

    return list;
};

const savePending = () => {
    if (!state.store) return;

    try {
        state.store.set(INCIDENT_PENDING_KEY, JSON.stringify(pendingList()));
    } catch {
        state.store = null;
    }
};

const clearStorePending = (sink = null) => {
    try {
        state.store?.set?.(INCIDENT_PENDING_KEY, '[]');
    } catch (error) {
        say(sink, { quiet: true, kode: error.code ?? error.message }, `daftar kejadian tertunda tidak bisa dibersihkan (${error.code ?? error.message})`);
    }
};

export function pendingIncidents() {
    return pendingList();
}

function completeFile({ file, dir, sink = null, source = null }) {
    const record = state.files.get(file);
    const pending = record?.pending ?? [];
    if (!pending.length) return 0;
    const text = readTail(dir, source);
    let done = 0;

    for (const section of pending) {
        try {
            appendSection({ file, reason: section.reason, at: section.at, text, from: Number(section.writtenTo ?? section.at) + 1, to: section.at + INCIDENT_AFTER_MS, continuation: true });
            done += 1;
        } catch (error) {
            say(sink, { quiet: true, berkas: path.basename(file), kode: error.code ?? error.message }, `bukti kejadian gagal dilengkapi: ${path.basename(file)} (${error.code ?? error.message})`);
        }
    }
    record.pending = [];
    savePending();
    if (done) say(sink, { berkas: path.basename(file), menitSesudah: Math.round(INCIDENT_AFTER_MS / 60000) }, 'bukti kejadian dilengkapi');

    return done;
}

function completeLater({ file, dir, sink, completeAfterMs, source = null }) {
    if (!completeAfterMs) return;
    clearTimeout(state.timers.get(file));
    const timer = setTimeout(() => {
        state.timers.delete(file);
        completeFile({ file, dir, sink, source });
    }, completeAfterMs);
    timer.unref?.();
    state.timers.set(file, timer);
}

export function completePendingIncidents({ log: sink = null } = {}) {
    let list = [];
    const raw = state.store?.get(INCIDENT_PENDING_KEY);

    if (raw) {
        try {
            list = JSON.parse(raw) ?? [];
        } catch {
            list = [];
        }
    }
    if (!Array.isArray(list) || !list.length) {
        clearStorePending(sink);

        return 0;
    }

    let done = 0;

    for (const item of list) {
        const dir = item?.dir ?? state.dir;
        if (!dir || !item?.file) continue;
        const file = path.join(dir, item.file);
        if (!fs.existsSync(file)) continue;
        const text = readTail(dir, dir === state.dir ? state.source : null);

        try {
            appendSection({ file, reason: item.reason, at: Number(item.at), text, from: Number(item.writtenTo ?? item.at) + 1, to: Number(item.at) + INCIDENT_AFTER_MS, continuation: true });
            done += 1;
        } catch (error) {
            say(sink, { quiet: true, berkas: item.file, kode: error.code ?? error.message }, `bukti kejadian gagal dilengkapi: ${item.file} (${error.code ?? error.message})`);
        }
    }

    clearStorePending(sink);
    if (done) say(sink, { berkas: done }, 'bukti kejadian yang belum lengkap dilengkapi setelah bot menyala lagi');

    return done;
}

export function recordIncident({
    reason,
    at = Date.now(),
    dir = null,
    log: sink = null,
    completeAfterMs = INCIDENT_AFTER_MS,
    text = null,
    source = null,
    line = null,
} = {}) {
    const target = dir ?? state.dir;
    const sourceFile = source ?? state.source;
    if (!target || (!dir && !state.enabled)) return null;
    if (state.writing) return null;

    const label = scrubSecrets(String(reason ?? '')).slice(0, 120) || 'error';
    const key = normalizeReason(label);
    const last = state.last.get(key);
    const folder = path.resolve(target);
    const sameDir = (file) => Boolean(file) && path.dirname(path.resolve(file)) === folder;
    const merged = last && sameDir(last.file) && at - last.at <= INCIDENT_MERGE_MS && fs.existsSync(last.file) ? last : null;
    const limited = !merged && sameDir(state.lastNewFile) && at - state.lastNewAt < INCIDENT_NEW_FILE_MS && fs.existsSync(state.lastNewFile);
    const file = merged ? merged.file : limited ? state.lastNewFile : path.join(target, freeName(target, at));
    const record = state.files.get(file) ?? { count: 0, pending: [] };

    if (record.count >= INCIDENT_MAX_SECTIONS) {
        say(sink, { berkas: path.basename(file), batas: INCIDENT_MAX_SECTIONS }, `bukti kejadian tidak ditambah: batas ${INCIDENT_MAX_SECTIONS} bagian per berkas sudah tercapai`);

        return null;
    }

    const textOfLog = text ?? readTail(target, sourceFile);
    if (!textOfLog && !line) return null;

    state.writing = true;
    let writtenTo = at;

    try {
        fs.mkdirSync(target, { recursive: true });
        writtenTo = appendSection({ file, reason: label, at, text: textOfLog, line });
    } catch (error) {
        say(sink, { quiet: true, kode: error.code ?? error.message, alasan: label }, `bukti kejadian gagal disimpan: ${path.basename(file)} (${error.code ?? error.message})`);

        return null;
    } finally {
        state.writing = false;
    }

    if (!merged && !limited) {
        state.lastNewFile = file;
        state.lastNewAt = at;
    }
    record.count += 1;
    record.pending.push({ reason: label, at, writtenTo, dueAt: at + INCIDENT_AFTER_MS });
    if (record.pending.length > INCIDENT_MAX_SECTIONS) record.pending.shift();
    state.files.set(file, record);
    state.last.set(key, { file, at });
    savePending();

    say(sink, { berkas: path.basename(file), alasan: label, menitSebelum: Math.round(INCIDENT_BEFORE_MS / 60000), digabung: Boolean(merged || limited) }, `bukti kejadian disimpan: ${path.basename(file)} (alasan ${label})`);

    state.writing = true;
    try {
        state.cleanup?.({ dir: target, log: sink });
    } catch (error) {
        say(sink, { quiet: true, kode: error.code ?? error.message }, `pembersihan bukti kejadian gagal setelah menulis (${error.code ?? error.message})`);
    } finally {
        state.writing = false;
    }

    completeLater({ file, dir: target, sink, completeAfterMs, source: sourceFile });

    return file;
}
