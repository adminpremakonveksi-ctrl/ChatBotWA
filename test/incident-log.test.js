import './setup.js';

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { config } from '../src/config.js';
import {
    completePendingIncidents,
    disableIncidents,
    enableIncidents,
    incidentName,
    INCIDENT_MAX_BYTES,
    INCIDENT_NEW_FILE_MS,
    INCIDENT_PENDING_KEY,
    pendingIncidents,
    recordIncident,
    resetIncidentState,
    windowOf,
} from '../src/incident-log.js';
import { cleanIncidents, cleanOldLogs, INCIDENT_KEEP_FILES, isBotLogFile, isIncidentFile } from '../src/log-retention.js';
import { noteLogLine } from '../src/logger.js';

const HOUR = 3600000;
const localStamp = (at) => {
    const date = new Date(at);
    const pad = (value) => String(value).padStart(2, '0');

    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
};
const line = (at, message) => `[${localStamp(at)}] INFO: ${message}`;
const jsonLine = (at, message, extra = {}) => JSON.stringify({ level: 30, time: at, msg: message, ...extra });

const withDir = async (fn) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatbot-kejadian-'));

    try {
        return await fn(dir);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
};

const collector = () => {
    const lines = [];
    const sink = { info: (first, second) => lines.push([first, second]), warn: (first, second) => lines.push([first, second]) };

    return { lines, sink, texts: () => lines.map(([, message]) => String(message ?? '')) };
};

const incidentFiles = (dir) => fs.readdirSync(dir).filter(isIncidentFile);

const memoryStore = () => {
    const data = new Map();

    return { data, get: (key) => data.get(key) ?? null, set: (key, value) => data.set(key, value) };
};

test('an incident file keeps the fifteen minutes before and after, named after the moment it happened', () => withDir((dir) => {
    const now = Date.now();
    fs.writeFileSync(path.join(dir, 'bot.log'), [
        line(now - 40 * 60000, 'terlalu lama, dibuang'),
        line(now - 14 * 60000, 'menit keempat belas sebelum'),
        line(now - 1000, 'tepat sebelum error'),
        line(now + 60000, 'sesudah error, dari tulisan berikutnya'),
        '    lanjutan tanpa waktu',
    ].join('\n'));

    const said = collector();
    const file = recordIncident({ reason: 'gagal memproses pesan', at: now, dir, log: said.sink, completeAfterMs: 0 });

    assert.ok(file);
    assert.equal(path.basename(file), incidentName(now));
    assert.match(path.basename(file), /^kejadian-\d{4}-\d{2}-\d{2}-\d{6}\.log$/);
    assert.equal(isIncidentFile(path.basename(file)), true);
    assert.equal(isBotLogFile(path.basename(file)), false, 'an incident file is not a bot log for the 48-hour rule');

    const text = fs.readFileSync(file, 'utf8');
    assert.match(text, /kejadian: gagal memproses pesan/);
    assert.match(text, /menit keempat belas sebelum/);
    assert.match(text, /tepat sebelum error/);
    assert.match(text, /lanjutan tanpa waktu/, 'the continuation line of a kept line stays');
    assert.doesNotMatch(text, /terlalu lama, dibuang/, 'older than fifteen minutes is left out');

    assert.match(said.texts().join('\n'), /^bukti kejadian disimpan: kejadian-.*\.log \(alasan gagal memproses pesan\)$/m);
}));

test('a similar incident within an hour goes into the same file, and a new file waits ten minutes', () => withDir((dir) => {
    const now = Date.now();
    fs.writeFileSync(path.join(dir, 'bot.log'), line(now, 'baris kejadian'));

    const first = recordIncident({ reason: 'gagal memproses pesan', at: now, dir, completeAfterMs: 0 });
    const again = recordIncident({ reason: 'gagal memproses pesan', at: now + 10 * 60000, dir, completeAfterMs: 0 });
    const other = recordIncident({ reason: 'sesi dilepas dari HP', at: now + 20 * 60000, dir, completeAfterMs: 0 });

    assert.equal(again, first, 'the same cause is merged into the same file');
    assert.notEqual(other, first, 'another cause after the rate limit gets its own file');
    assert.equal(incidentFiles(dir).length, 2);
    const text = fs.readFileSync(first, 'utf8');
    assert.equal(text.match(/baris kejadian/g).length, 2, 'both windows are kept in the merged file');
    assert.match(fs.readFileSync(other, 'utf8'), /kejadian: sesi dilepas dari HP/);
}));

test('a different cause inside ten minutes reuses the newest file instead of adding another one', () => withDir((dir) => {
    const now = Date.now();
    fs.writeFileSync(path.join(dir, 'bot.log'), line(now, 'baris kejadian'));

    const first = recordIncident({ reason: 'gagal memproses pesan', at: now, dir, completeAfterMs: 0 });
    const second = recordIncident({ reason: 'sesi dilepas dari HP', at: now + 1000, dir, completeAfterMs: 0 });

    assert.equal(second, first, 'one new file per ten minutes');
    assert.equal(incidentFiles(dir).length, 1);
    const text = fs.readFileSync(first, 'utf8');
    assert.match(text, /kejadian: gagal memproses pesan/);
    assert.match(text, /kejadian: sesi dilepas dari HP/, 'the second cause still leaves its own section');

    const later = recordIncident({ reason: 'jam komputer salah 90 detik', at: now + 1000 + INCIDENT_NEW_FILE_MS, dir, completeAfterMs: 0 });
    assert.notEqual(later, first, 'after ten minutes a new file is allowed again');
}));

test('a folder written with forward slashes still merges its sections into one file', () => withDir((dir) => {
    const now = Date.now();
    fs.writeFileSync(path.join(dir, 'bot.log'), line(now, 'baris kejadian'));
    const slashDir = dir.replace(/\\/g, '/');
    const first = recordIncident({ reason: 'gagal memproses pesan', at: now, dir: slashDir, completeAfterMs: 0 });
    const second = recordIncident({ reason: 'gagal memproses pesan', at: now + 1000, dir: slashDir, completeAfterMs: 0 });

    assert.equal(second, first, 'the same folder is recognised whatever the separator');
    assert.equal(incidentFiles(dir).length, 1);
}));

test('counted repeats of one warning share one file, so fifteen 405 lines do not make fifteen files', () => withDir((dir) => {
    const now = Date.now();
    fs.writeFileSync(path.join(dir, 'bot.log'), line(now, 'baris kejadian'));

    for (let count = 1; count <= 15; count++) {
        recordIncident({ reason: `WhatsApp menolak sambungan sejak 14.45.08 (${count} kali, ${count} menit)`, at: now + count * 1000, dir, completeAfterMs: 0 });
    }

    assert.equal(incidentFiles(dir).length, 1, 'the numbers are stripped from the merge key');
    const file = path.join(dir, incidentFiles(dir)[0]);
    assert.ok(fs.statSync(file).size <= INCIDENT_MAX_BYTES);
    assert.match(fs.readFileSync(file, 'utf8'), /kejadian: WhatsApp menolak sambungan sejak 14.45.08 \(15 kali, 15 menit\)/);
}));

test('cleanIncidents runs after every write, not only in the daily job', () => withDir((dir) => {
    const now = Date.now();
    fs.writeFileSync(path.join(dir, 'bot.log'), line(now, 'baris kejadian'));
    const cleaned = [];
    enableIncidents({ dir, cleanup: (options) => cleaned.push(options.dir) });
    try {
        resetIncidentState();
        recordIncident({ reason: 'gagal memproses pesan', at: now, completeAfterMs: 0 });
        recordIncident({ reason: 'gagal memproses pesan', at: now + 1000, completeAfterMs: 0 });
        assert.deepEqual(cleaned, [dir, dir]);
    } finally {
        disableIncidents();
    }
}));

const BIG_LOG = `
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    (async () => {
        const moduleUrl = process.argv[2];
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatbot-biglog-'));
        const line = (at, text) => JSON.stringify({ level: 30, time: at, msg: text });
        const chunk = Buffer.from(Array.from({ length: 500 }, (_, index) => line(Date.now() - 3600000, 'baris lama ' + index + ' ' + 'x'.repeat(180))).join('\\n') + '\\n');
        const handle = fs.openSync(path.join(dir, 'bot.log'), 'w');
        for (let index = 0; index < 190; index++) fs.writeSync(handle, chunk);
        fs.writeSync(handle, [1, 2, 3, 4, 5].map((index) => line(Date.now() - index * 1000, 'baris baru ' + index)).join('\\n') + '\\n');
        fs.fsyncSync(handle);
        fs.closeSync(handle);
        const incident = await import(moduleUrl);
        incident.enableIncidents({ dir });
        incident.resetIncidentState();
        if (global.gc) global.gc();
        const heapBefore = process.memoryUsage().heapUsed;
        const at = Date.now();
        const started = Date.now();
        for (let index = 0; index < 10; index++) incident.recordIncident({ reason: 'sebab-' + index, at: at + index * 1000, completeAfterMs: 0 });
        const elapsed = Date.now() - started;
        if (global.gc) global.gc();
        const growth = (process.memoryUsage().heapUsed - heapBefore) / 1048576;
        const files = fs.readdirSync(dir).filter((name) => name.startsWith('kejadian-'));
        const size = fs.statSync(path.join(dir, files[0])).size;
        const newest = fs.readFileSync(path.join(dir, files[0]), 'utf8').includes('baris baru 5');
        process.stdout.write(JSON.stringify({ growth, perIncident: elapsed / 10, files: files.length, size, newest, sourceMb: fs.statSync(path.join(dir, 'bot.log')).size / 1048576 }));
        fs.rmSync(dir, { recursive: true, force: true });
    })();
`;

test('a twenty megabyte bot.log is read from its tail: the heap stays small and no write blocks long', () => {
    const moduleUrl = new URL('../src/incident-log.js', import.meta.url).href;
    const result = spawnSync(process.execPath, ['--expose-gc', '-e', BIG_LOG, path.resolve('.'), moduleUrl], { cwd: path.resolve('.'), encoding: 'utf8' });

    assert.equal(result.status, 0, result.stderr);
    const measured = JSON.parse(result.stdout);

    assert.ok(measured.sourceMb > 20, 'the log really is bigger than twenty megabytes');
    assert.ok(measured.growth < 4, `heap grew ${measured.growth.toFixed(1)} MB, the whole log must not be kept in memory`);
    assert.ok(measured.perIncident < 100, `one incident took ${Math.round(measured.perIncident)} ms`);
    assert.equal(measured.files, 1);
    assert.ok(measured.size < 200 * 1024, `the incident file is ${measured.size} bytes, not a copy of the whole log`);
    assert.equal(measured.newest, true);
});

test('the after-window is completed later, so the lines written after the error are kept too', async () => withDir(async (dir) => {
    const now = Date.now();
    fs.writeFileSync(path.join(dir, 'bot.log'), line(now - 60000, 'sebelum error'));

    const said = collector();
    const file = recordIncident({ reason: 'error tak tertangani', at: now, dir, log: said.sink, completeAfterMs: 30 });

    fs.appendFileSync(path.join(dir, 'bot.log'), `\n${line(now + 2000, 'sesudah error, tertangkap kemudian')}`);
    await new Promise((resolve) => setTimeout(resolve, 120));

    assert.match(fs.readFileSync(file, 'utf8'), /sesudah error, tertangkap kemudian/);
    assert.match(said.texts().join('\n'), /bukti kejadian dilengkapi/);
}));

test('the error line itself is written at once, so a crash before the timer still leaves it in the file', () => withDir((dir) => {
    const now = Date.now();
    fs.writeFileSync(path.join(dir, 'bot.log'), line(now - 60000, 'sebelum error'));

    const said = collector();
    const file = recordIncident({ reason: 'error tak tertangani', at: now, dir, log: said.sink, completeAfterMs: 0, line: jsonLine(now, 'error tak tertangani', { err: 'TypeError: x' }) });

    const text = fs.readFileSync(file, 'utf8');
    assert.match(text, /"msg":"error tak tertangani"/);
    assert.match(text, /"err":"TypeError: x"/);
}));

test('an incomplete incident is remembered in the settings and completed at the next boot', () => withDir((dir) => {
    const now = Date.now();
    const source = path.join(dir, 'bot.log');
    fs.writeFileSync(source, line(now - 60000, 'sebelum error'));
    const store = memoryStore();
    const said = collector();

    enableIncidents({ dir, store });
    try {
        resetIncidentState();
        const file = recordIncident({ reason: 'bot berhenti tanpa ditutup rapi', at: now, completeAfterMs: 60000, line: jsonLine(now, 'bot berhenti tanpa ditutup rapi') });
        assert.equal(pendingIncidents().length, 1);
        assert.ok(JSON.parse(store.data.get(INCIDENT_PENDING_KEY)).length, 'the unfinished incident is kept in the settings');

        resetIncidentState();
        fs.appendFileSync(source, `\n${line(now + 5000, 'baris sesudah jatuh')}`);
        enableIncidents({ dir, store });
        const completed = completePendingIncidents({ log: said.sink });

        assert.equal(completed, 1);
        assert.match(fs.readFileSync(file, 'utf8'), /baris sesudah jatuh/);
        assert.equal(JSON.parse(store.data.get(INCIDENT_PENDING_KEY)).length, 0, 'nothing is left to complete twice');
        assert.match(said.texts().join('\n'), /bukti kejadian yang belum lengkap dilengkapi/);
    } finally {
        disableIncidents();
    }
}));

test('a failing incident write logs one quiet info line for every error code and never recurses', () => withDir((dir) => {
    const now = Date.now();
    fs.writeFileSync(path.join(dir, 'bot.log'), line(now, 'baris kejadian'));
    const said = collector();

    for (const code of ['ENOSPC', 'EACCES', 'EBUSY', 'ENOTDIR']) {
        enableIncidents({ dir, writer: () => { throw Object.assign(new Error(`${code}: tidak bisa menulis`), { code }); } });
        try {
            resetIncidentState();
            let thrown = null;
            let result = null;
            try {
                result = recordIncident({ reason: `uji ${code}`, at: now, log: said.sink, completeAfterMs: 0 });
            } catch (error) {
                thrown = error;
            }
            assert.equal(thrown, null, `${code} must not throw`);
            assert.equal(result, null);
        } finally {
            disableIncidents();
        }
    }

    assert.equal(said.lines.length, 4, 'one line per failure, no recursion');
    assert.equal(said.lines.every(([first]) => first?.quiet === true), true);
    for (const code of ['ENOSPC', 'EACCES', 'EBUSY', 'ENOTDIR']) assert.match(said.texts().join('\n'), new RegExp(code));
}));

test('an error logged while the incident folder cannot be written does not throw', () => withDir((dir) => {
    const fileAsDir = path.join(dir, 'bukan-folder');
    fs.writeFileSync(fileAsDir, 'x');
    enableIncidents({ dir: path.join(fileAsDir, 'logs') });
    try {
        let thrown = null;
        try {
            noteLogLine({ level: 50, first: { kode: 'UJI' }, second: 'kesalahan uji yang tidak dikenal', part: 'uji' });
        } catch (error) {
            thrown = error;
        }
        assert.equal(thrown, null, 'the logger must not throw a RangeError when the incident file cannot be written');
    } finally {
        disableIncidents();
    }
}));

test('a key inside the copied log lines is masked even when the text arrives raw', () => withDir((dir) => {
    const now = Date.now();
    const key = 'sk-live9f8e7d6c5b4a3210fedcba9876543210';
    fs.writeFileSync(path.join(dir, 'bot.log'), line(now, `kunci ${key}`));

    const file = recordIncident({ reason: 'uji kunci', at: now, dir, completeAfterMs: 0 });

    assert.equal(fs.readFileSync(file, 'utf8').includes(key), false);
    assert.match(fs.readFileSync(file, 'utf8'), /\[disamarkan\]/);
}));

test('a key inside the error message is masked in the incident title, the saved line and its fields', () => withDir((dir) => {
    const now = Date.now();
    const key = 'sk-live9f8e7d6c5b4a3210fedcba9876543210';
    fs.writeFileSync(path.join(dir, 'bot.log'), line(now, 'baris kejadian'));
    const said = collector();

    const file = recordIncident({ reason: `Ollama 401: kunci ${key} ditolak`, at: now, dir, log: said.sink, completeAfterMs: 0 });
    const text = fs.readFileSync(file, 'utf8');

    assert.equal(text.includes(key), false, 'the incident title carries no key');
    assert.match(text, /kejadian: Ollama 401: kunci \[disamarkan\] ditolak/);
    assert.equal(said.texts().join('\n').includes(key), false, 'the saved line carries no key');
    assert.match(said.texts().join('\n'), /\(alasan Ollama 401: kunci \[disamarkan\] ditolak\)/);
    assert.equal(JSON.stringify(said.lines.map(([fields]) => fields)).includes(key), false, 'nor do its fields');
}));

test('a key inside a reason that cannot be written is masked in the failure line too', () => withDir((dir) => {
    const now = Date.now();
    const key = 'sk-ant-abcdef1234567890';
    fs.writeFileSync(path.join(dir, 'bot.log'), line(now, 'baris kejadian'));
    const said = collector();
    enableIncidents({ dir, writer: () => { throw Object.assign(new Error('ENOSPC: penuh'), { code: 'ENOSPC' }); } });
    try {
        resetIncidentState();
        assert.equal(recordIncident({ reason: `kunci ${key} tidak bisa disimpan`, at: now, log: said.sink, completeAfterMs: 0 }), null);
    } finally {
        disableIncidents();
    }

    assert.equal(JSON.stringify(said.lines).includes(key), false);
    assert.match(said.texts().join('\n'), /ENOSPC/);
}));

test('customer text is not copied into an incident file when the message setting is off', () => withDir((dir) => {
    const now = Date.now();
    fs.writeFileSync(path.join(dir, 'bot.log'), [
        jsonLine(now - 1000, 'pesan masuk', { jid: '6281@s.whatsapp.net', teks: 'saya mau pesan kaos ke Bandung' }),
        jsonLine(now, 'hasil pemrosesan pesan', { pikirFakta: 'pelanggan minta kirim ke Bandung', pikirBelumTahu: null }),
    ].join('\n'));
    const before = config.logging.messageText;
    config.logging.messageText = false;
    try {
        const file = recordIncident({ reason: 'gagal memproses pesan', at: now, dir, completeAfterMs: 0 });
        const text = fs.readFileSync(file, 'utf8');
        assert.doesNotMatch(text, /Bandung/);
        assert.match(text, /"teks":"\[disembunyikan\]"/);
        assert.match(text, /"pikirFakta":"\[disembunyikan\]"/);
        assert.match(text, /pesan masuk/, 'the decision line itself stays readable');
    } finally {
        config.logging.messageText = before;
    }
}));

test('an incident file never grows past two megabytes; the oldest lines go first', () => withDir((dir) => {
    const now = Date.now();
    const big = Array.from({ length: 20000 }, (_, index) => line(now - 60000 + index, `baris ${index} ${'x'.repeat(150)}`)).join('\n');
    fs.writeFileSync(path.join(dir, 'bot.log'), big);

    const file = recordIncident({ reason: 'bot gagal start', at: now, dir, completeAfterMs: 0 });
    const text = fs.readFileSync(file, 'utf8');

    assert.ok(Buffer.byteLength(text) <= INCIDENT_MAX_BYTES);
    assert.match(text, /baris 19999 /, 'the newest line survives');
    assert.doesNotMatch(text, /baris 0 /, 'the oldest line was dropped to fit');
}));

test('incident files are kept fourteen days and thirty files, and the 48-hour rule never deletes a fresh one', () => withDir((dir) => {
    const now = Date.now();
    const old = new Date(now - 20 * 86400000);
    const fresh = new Date(now - HOUR);
    fs.writeFileSync(path.join(dir, 'bot.log'), line(now - 60000, 'log biasa'));

    const kept = recordIncident({ reason: 'gagal memproses pesan', at: now, dir, completeAfterMs: 0 });
    assert.ok(fs.existsSync(kept));

    const ancient = path.join(dir, 'kejadian-2026-01-01-101010.log');
    fs.writeFileSync(ancient, line(now - 20 * 86400000, 'kejadian lama'));
    fs.utimesSync(ancient, old, old);

    const said = collector();
    const removed = cleanOldLogs({ dir, hours: 48, now: new Date(now), log: said.sink });

    assert.equal(removed.files, 0, 'the 48-hour rule only counts bot logs');
    assert.equal(fs.existsSync(kept), true, 'a fresh incident file survives the 48-hour retention');
    assert.equal(fs.existsSync(ancient), false, 'but the fourteen-day rule removes the old one');
    assert.match(said.texts().join('\n'), /bukti kejadian lama dibersihkan: 1 berkas dihapus/);

    for (let index = 0; index < INCIDENT_KEEP_FILES + 5; index++) {
        const file = path.join(dir, `kejadian-2026-02-${String(index % 28 + 1).padStart(2, '0')}-10${String(index).padStart(2, '0')}00.log`);
        fs.writeFileSync(file, line(now - HOUR, `kejadian ${index}`));
        fs.utimesSync(file, new Date(now - (INCIDENT_KEEP_FILES + 5 - index) * 60000), new Date(now - (INCIDENT_KEEP_FILES + 5 - index) * 60000));
    }
    const before = incidentFiles(dir).length;
    cleanIncidents({ dir, now: new Date(now), log: collector().sink });
    assert.equal(incidentFiles(dir).length, INCIDENT_KEEP_FILES);
    assert.ok(before > INCIDENT_KEEP_FILES);
}));

test('nothing is recorded while the incident recorder is off, so tests and tools never write to the real logs folder', () => withDir((dir) => {
    disableIncidents();
    fs.writeFileSync(path.join(dir, 'bot.log'), line(Date.now(), 'baris'));
    const before = fs.readdirSync(dir).length;
    assert.equal(recordIncident({ reason: 'gagal memproses pesan', at: Date.now(), completeAfterMs: 0 }), null);
    assert.equal(fs.readdirSync(dir).length, before, 'no file is created without an explicit folder or the enabled flag');

    enableIncidents({ dir });
    try {
        assert.ok(recordIncident({ reason: 'gagal memproses pesan', at: Date.now(), completeAfterMs: 0 }));
    } finally {
        disableIncidents();
    }
    assert.equal(incidentFiles(dir).length, 1);
}));

test('a tindak-level log line writes its own incident file once the recorder is on', () => withDir((dir) => {
    const now = Date.now();
    fs.writeFileSync(path.join(dir, 'bot.log'), [line(now - 60000, 'langkah sebelum'), line(now, 'jam komputer salah 90 detik')].join('\n'));
    enableIncidents({ dir });
    try {
        resetIncidentState();
        noteLogLine({ level: 40, first: { selisihDetik: 90 }, second: 'jam komputer salah 90 detik', part: 'jaringan' });
        const file = incidentFiles(dir)[0];
        assert.ok(file, 'the warning left an incident file behind');
        const text = fs.readFileSync(path.join(dir, file), 'utf8');
        assert.match(text, /langkah sebelum/);
        assert.match(text, /"selisihDetik":90/, 'the triggering line itself is kept');

        const before = incidentFiles(dir).length;
        noteLogLine({ level: 30, first: { jid: '6281@s.whatsapp.net' }, second: 'pesan masuk', part: 'bot' });
        assert.equal(incidentFiles(dir).length, before, 'a plain info line writes no incident file');
    } finally {
        disableIncidents();
    }
}));

test('the window keeps only lines whose own time falls inside it', () => {
    const now = Date.now();
    const text = [line(now - 30 * 60000, 'luar'), line(now - 60000, 'dalam'), '    lanjutan', line(now + 60000, 'juga dalam')].join('\n');
    const kept = windowOf(text, now - 15 * 60000, now + 15 * 60000);

    assert.match(kept, /dalam/);
    assert.match(kept, /lanjutan/);
    assert.doesNotMatch(kept, /luar/);
    assert.equal(config.logsDir.endsWith('logs'), true);
});
