import fs from 'node:fs';
import path from 'node:path';

import { config } from './config.js';
import { logger } from './logger.js';
import { isIncidentFile, logLineTime } from './log-files.js';

export { isIncidentFile, logLineTime };


const log = logger.child({ part: 'log-retention' });

const ACTIVE_LOG = 'bot.log';
const LOG_NAMES = [/^bot\.log$/, /^bot\.old\d*\.log$/, /^bot-\d{4}-\d{2}-\d{2}\.log$/, /^bot\.\d{4}-\d{2}-\d{2}\.log$/];
export const INCIDENT_KEEP_DAYS = 14;
export const INCIDENT_KEEP_FILES = 30;
export const INCIDENT_MAX_BYTES = 2 * 1048576;

export const isBotLogFile = (name) => LOG_NAMES.some((pattern) => pattern.test(String(name)));

export function dropOldLines(text, cutoff) {
    const source = String(text);
    const eol = source.includes('\r\n') ? '\r\n' : '\n';
    const lines = source.split(/\r?\n/);
    if (lines.length && lines.at(-1) === '') lines.pop();
    const kept = [];
    let keep = null;
    let dropped = 0;

    for (const line of lines) {
        const at = logLineTime(line);

        if (at) keep = at.getTime() >= cutoff;
        if (keep === false) dropped += 1;
        else kept.push(line);
    }

    return { text: kept.length ? kept.join(eol) + eol : '', dropped };
}

const megabytes = (bytes) => Math.round((bytes / 1048576) * 10) / 10;

const logFilesIn = (dir) => {
    try {
        return fs.readdirSync(dir).filter(isBotLogFile);
    } catch {
        return [];
    }
};

const incidentFilesIn = (dir) => {
    try {
        return fs.readdirSync(dir).filter(isIncidentFile);
    } catch {
        return [];
    }
};

export function trimIncidentFile(file, maxBytes = INCIDENT_MAX_BYTES) {
    const before = fs.readFileSync(file, 'utf8');
    if (Buffer.byteLength(before) <= maxBytes) return 0;
    const lines = before.split(/\r?\n/);
    const sizes = lines.map((line) => Buffer.byteLength(line) + 1);
    const total = sizes.reduce((sum, size) => sum + size, 0);
    let excess = total - maxBytes;
    let first = 0;

    while (first < lines.length - 1 && excess > 0) {
        excess -= sizes[first];
        first += 1;
    }

    fs.writeFileSync(file, `${lines.slice(first).join('\n').trim()}\n`);

    return first;
}

export function cleanIncidents({ dir = config.logsDir, now = new Date(), log: sink = log } = {}) {
    const limit = now.getTime() - INCIDENT_KEEP_DAYS * 86400000;
    const removed = { files: 0, bytes: 0, trimmed: 0 };
    const kept = [];

    for (const name of incidentFilesIn(dir)) {
        const file = path.join(dir, name);

        try {
            const stat = fs.statSync(file);

            if (!stat.isFile()) continue;
            if (stat.mtimeMs < limit) {
                fs.rmSync(file, { force: true });
                removed.files += 1;
                removed.bytes += stat.size;
                continue;
            }
            kept.push({ name, file, mtimeMs: stat.mtimeMs, size: stat.size });
        } catch (error) {
            if (error.code === 'ENOENT') continue;
            sink.warn({ quiet: true, berkas: name, kode: error.code ?? error.message }, `gagal membersihkan bukti kejadian: ${name} (${error.code ?? error.message})`);
        }
    }

    kept.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const item of kept.slice(INCIDENT_KEEP_FILES)) {
        try {
            fs.rmSync(item.file, { force: true });
            removed.files += 1;
            removed.bytes += item.size;
        } catch (error) {
            sink.warn({ quiet: true, berkas: item.name, kode: error.code ?? error.message }, `gagal membersihkan bukti kejadian: ${item.name} (${error.code ?? error.message})`);
        }
    }
    for (const item of kept.slice(0, INCIDENT_KEEP_FILES)) {
        try {
            removed.trimmed += trimIncidentFile(item.file);
        } catch (error) {
            sink.warn({ quiet: true, berkas: item.name, kode: error.code ?? error.message }, `gagal memotong bukti kejadian: ${item.name} (${error.code ?? error.message})`);
        }
    }

    if (removed.files || removed.trimmed) {
        sink.info(
            { berkas: removed.files, mb: megabytes(removed.bytes), baris: removed.trimmed, batasHari: INCIDENT_KEEP_DAYS, batasBerkas: INCIDENT_KEEP_FILES },
            `bukti kejadian lama dibersihkan: ${removed.files} berkas dihapus (${megabytes(removed.bytes)} MB), ${removed.trimmed} baris dibuang, batas ${INCIDENT_KEEP_DAYS} hari dan ${INCIDENT_KEEP_FILES} berkas`,
        );
    }

    return removed;
}

export function cleanOldLogs({ dir = config.logsDir, hours = config.maintenance.logRetentionHours, now = new Date(), log: sink = log } = {}) {
    const batasJam = Math.max(1, Math.round(Number(hours)) || 48);
    const cutoff = now.getTime() - batasJam * 3600000;
    const removed = { files: 0, bytes: 0, lines: 0, failed: 0 };

    for (const name of logFilesIn(dir)) {
        const file = path.join(dir, name);

        try {
            const stat = fs.statSync(file);

            if (!stat.isFile()) continue;

            if (name === ACTIVE_LOG) {
                const before = fs.readFileSync(file, 'utf8');
                const after = dropOldLines(before, cutoff);

                if (!after.dropped) continue;

                fs.writeFileSync(file, after.text);
                removed.lines += after.dropped;
                removed.bytes += Math.max(0, Buffer.byteLength(before) - Buffer.byteLength(after.text));

                continue;
            }

            if (stat.mtimeMs >= cutoff) continue;

            fs.rmSync(file, { force: true });
            removed.files += 1;
            removed.bytes += stat.size;
        } catch (error) {
            if (error.code === 'ENOENT') continue;

            removed.failed += 1;
            sink.warn({ quiet: true, berkas: name, kode: error.code ?? error.message }, `gagal membersihkan log lama: ${name} (${error.code ?? error.message})`);
        }
    }

    if (removed.files || removed.lines) {
        sink.info(
            { berkas: removed.files, mb: megabytes(removed.bytes), baris: removed.lines, batasJam },
            `log lama dibersihkan: ${removed.files} berkas dihapus (${megabytes(removed.bytes)} MB), ${removed.lines} baris dibuang, batas ${batasJam} jam`,
        );
    }

    cleanIncidents({ dir, now, log: sink });

    return removed;
}
