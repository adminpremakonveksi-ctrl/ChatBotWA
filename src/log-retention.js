import fs from 'node:fs';
import path from 'node:path';

import { config } from './config.js';
import { logger } from './logger.js';


const log = logger.child({ part: 'log-retention' });

const ACTIVE_LOG = 'bot.log';
const LOG_NAMES = [/^bot\.log$/, /^bot\.old\d*\.log$/, /^bot-\d{4}-\d{2}-\d{2}\.log$/, /^bot\.\d{4}-\d{2}-\d{2}\.log$/];
const PRINTED_TIME = /^(?:\[|===== )?\s*(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/;
const JSON_TIME = /"time":(\d{10,16})/;

export const isBotLogFile = (name) => LOG_NAMES.some((pattern) => pattern.test(String(name)));

export function logLineTime(line) {
    const text = String(line ?? '');
    const stamped = text.match(JSON_TIME);

    if (stamped) {
        const at = new Date(Number(stamped[1]));

        if (!Number.isNaN(at.getTime())) return at;
    }

    const printed = text.match(PRINTED_TIME);

    if (!printed) return null;

    const [, year, month, day, hour, minute, second] = printed.map(Number);

    return new Date(year, month - 1, day, hour, minute, second);
}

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

    return removed;
}
