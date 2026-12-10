import './setup.js';

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { config } from '../src/config.js';
import { DIAGNOSE_HEADER, diagnose, headlineOf, summaryOf } from '../src/diagnose.js';
import { logger } from '../src/logger.js';

const capture = () => {
    const entries = [];
    const log = {
        entries,
        child: () => log,
        debug() {},
        trace() {},
        fatal() {},
        info: (...args) => entries.push(['info', ...args]),
        warn: (...args) => entries.push(['warn', ...args]),
        error: (...args) => entries.push(['error', ...args]),
    };

    return log;
};

const snapshot = (over = {}) => ({
    internet: true,
    whatsapp: true,
    ai: true,
    skewSeconds: 3,
    dns: {},
    tcp: { ok: true },
    https: {},
    ...over,
});

const withDir = async (fn) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatbot-diagnose-'));

    try {
        return await fn(dir);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
};

test('one press runs every check once and writes one TES DIAGNOSIS section with the result of each', async () => {
    await withDir(async (dir) => {
        fs.writeFileSync(path.join(dir, 'bot.log'), 'x'.repeat(2048));
        fs.writeFileSync(path.join(dir, 'kejadian-2026-12-08-101010.log'), 'y'.repeat(1024));
        const log = capture();
        const result = await diagnose({
            manager: { list: () => [{ state: 'connected', phoneNumber: '62812', socket: { query: async () => ({}), generateMessageTag: () => 'tag' } }] },
            probe: async () => snapshot(),
            adapters: async () => ({ ok: true, items: [{ name: 'Wi-Fi', status: 'Up', type: 'wifi', dns: ['1.1.1.1'], gateway: true, signal: '80%' }] }),
            prekeys: async () => ({ ok: true, count: 42, uploaded: 0 }),
            dir,
            log,
        });

        for (const name of ['jaringan', 'jam', 'adaptor', 'log', 'disk', 'versi', 'kunciAi', 'kunciSekaliPakai', 'antrean', 'pembaruan']) {
            assert.ok(result.checks[name], `the check ${name} ran`);
            assert.match(result.checks[name].status, /^(ok|gagal)$/);
        }
        assert.equal(result.checks.jaringan.status, 'ok');
        assert.equal(result.checks.jam.status, 'ok');
        assert.equal(result.checks.adaptor.status, 'ok');
        assert.equal(result.checks.kunciSekaliPakai.status, 'ok');
        assert.match(result.checks.log.detail, /berkas log, terbesar .* MB, termuda \d+ jam, tertua \d+ jam/);
        assert.match(result.checks.pembaruan.detail, /pembaruan otomatis (nyala|mati)/);

        const line = log.entries.find((entry) => String(entry[2]).startsWith(DIAGNOSE_HEADER));
        assert.ok(line, 'one section is written in the log');
        assert.equal(line[0], 'info');
        assert.match(line[2], /^TES DIAGNOSIS: jaringan ok, jam ok, adaptor ok/);
        assert.ok(line[1].hasil.jaringan);
        assert.equal(line[1].sambungan.keadaan, 'connected');
        assert.equal(line[1].tautan7Hari.paired >= 0, true);
        assert.equal(line[1].tautan7Hari.released >= 0, true);
        assert.match(String(line[1].folder), /\w/);

        assert.ok(result.summary.length >= 10);
        for (const item of result.summary) assert.match(item.kalimat, /: baik$|: perlu dicek/);
    });
});

test('a failing check says it failed with the original code, and the rest still run', async () => {
    await withDir(async (dir) => {
        const log = capture();
        const result = await diagnose({
            manager: { list: () => [{ state: 'disconnected', phoneNumber: null, socket: { query: async () => ({}), generateMessageTag: () => 'tag' } }] },
            probe: async () => snapshot({ internet: false, whatsapp: false, ai: false, skewSeconds: 90 }),
            adapters: async () => ({ ok: false, code: 'ENOENT', items: [] }),
            prekeys: async () => ({ ok: false, error: 'Timed Out' }),
            dir,
            log,
        });

        assert.equal(result.checks.jaringan.status, 'gagal');
        assert.equal(result.checks.jam.status, 'gagal');
        assert.equal(result.checks.adaptor.status, 'gagal');
        assert.equal(result.checks.adaptor.kode, 'ENOENT');
        assert.equal(result.checks.kunciSekaliPakai.status, 'gagal');
        assert.equal(result.checks.kunciSekaliPakai.kode, 'Timed Out');
        assert.equal(result.checks.log.status, 'ok', 'the other checks are not skipped because one failed');
        const line = log.entries.find((entry) => String(entry[2]).startsWith(DIAGNOSE_HEADER));
        assert.match(line[2], /adaptor gagal \(ENOENT\)/);
        assert.match(line[2], /jaringan gagal/);
    });
});

test('a probe that throws is one failing check, never a crash of the diagnosis', async () => {
    await withDir(async (dir) => {
        const log = capture();
        const result = await diagnose({
            manager: null,
            probe: async () => { throw Object.assign(new Error('probe mati'), { code: 'EPROBE' }); },
            adapters: async () => ({ ok: true, items: [] }),
            prekeys: async () => ({ ok: true, count: 30 }),
            dir,
            log,
        });

        assert.equal(result.checks.jaringan.status, 'gagal');
        assert.equal(result.checks.jaringan.kode, 'EPROBE');
        assert.equal(result.checks.jam.status, 'gagal');
        assert.equal(result.checks.versi.status, 'ok');
    });
});

test('a check that does not finish in time says "belum selesai" instead of hanging the screen', async () => {
    await withDir(async (dir) => {
        const log = capture();
        const started = Date.now();
        const result = await diagnose({
            manager: { list: () => [{ state: 'connected', phoneNumber: '62812', socket: { query: async () => ({}), generateMessageTag: () => 'tag' } }] },
            probe: () => new Promise(() => {}),
            adapters: async () => ({ ok: true, items: [] }),
            prekeys: () => new Promise(() => {}),
            limitMs: 25,
            dir,
            log,
        });

        assert.ok(Date.now() - started < 1000, 'the diagnosis ends by itself');
        assert.equal(result.checks.jaringan.status, 'gagal');
        assert.match(result.checks.jaringan.detail, /belum selesai dalam/);
        assert.equal(result.checks.jam.status, 'gagal');
        assert.equal(result.checks.kunciSekaliPakai.status, 'gagal');
        assert.match(result.checks.kunciSekaliPakai.detail, /belum selesai/);
        assert.equal(result.checks.adaptor.status, 'ok', 'the other checks still run');
    });
});

test('the endpoint needs confirm:true and the dashboard offers the button', () => {
    const page = fs.readFileSync(new URL('../src/console.html', import.meta.url), 'utf8');
    assert.match(page, /id="diagnoseBot"/);
    assert.match(page, /\/system\/diagnose/);
    assert.match(page, /confirm: true/);
    assert.match(page, /TES DIAGNOSIS/);
    assert.match(page, /dibatasi 10 detik/);
    assert.doesNotMatch(page, /sekitar sepuluh detik/);
    assert.equal(config.logsDir.endsWith('logs'), true);
});

test('the plain sentences name each check in words a client understands', () => {
    const summary = summaryOf({ jaringan: { status: 'gagal', detail: 'internet tidak ada', kode: 'ENOTFOUND' } });
    assert.equal(summary[0].nama, 'Internet dan sambungan WhatsApp');
    assert.match(summary[0].kalimat, /perlu dicek — internet tidak ada/);
    assert.equal(summary[0].kode, 'ENOTFOUND');
    assert.match(summaryOf({ disk: { status: 'ok', detail: 'ruang bebas 900 MB' } })[0].kalimat, /Ruang disk: baik/);
    assert.ok(logger);
});

test('the pre-key check uses the live socket of the session, because the manager list only returns status summaries without it', async () => {
    await withDir(async (dir) => {
        const liveSocket = { query: async () => ({}), generateMessageTag: () => 'tag' };
        const received = [];
        const manager = {
            list: () => [{ key: 'utama', state: 'connected', connected: true, phoneNumber: '62812' }],
            get: (key) => (key === 'utama' ? { socket: liveSocket } : null),
        };
        const result = await diagnose({
            manager,
            probe: async () => snapshot(),
            adapters: async () => ({ ok: true, items: [] }),
            prekeys: async ({ socket }) => {
                received.push(socket);
                return { ok: true, count: 42, uploaded: 0 };
            },
            dir,
            log: capture(),
        });

        assert.deepEqual(received, [liveSocket]);
        assert.equal(result.checks.kunciSekaliPakai.status, 'ok');
    });
});

test('the pre-key check says not connected only when the session has no socket', async () => {
    await withDir(async (dir) => {
        const manager = {
            list: () => [{ key: 'utama', state: 'disconnected', connected: false, phoneNumber: null }],
            get: () => ({ socket: null }),
        };
        const result = await diagnose({
            manager,
            probe: async () => snapshot(),
            adapters: async () => ({ ok: true, items: [] }),
            prekeys: async () => { throw new Error('must not run'); },
            dir,
            log: capture(),
        });

        assert.equal(result.checks.kunciSekaliPakai.status, 'gagal');
        assert.match(result.checks.kunciSekaliPakai.kode ?? '', /belum tersambung/);
    });
});

test('the headline says in plain words whether the bot is safe, and never mentions keys or codes', () => {
    const ok = { status: 'ok', detail: 'x' };
    const bad = { status: 'gagal', detail: 'x', kode: 'E' };
    const healthy = { jaringan: ok, jam: ok, log: ok, disk: ok, kunciAi: ok, kunciSekaliPakai: ok, antrean: ok };

    const safe = headlineOf(healthy, true);
    assert.equal(safe.aman, true);
    assert.match(safe.judul, /Sudah aman/);
    assert.deepEqual(safe.langkah, []);

    const notConnected = headlineOf(healthy, false);
    assert.equal(notConnected.aman, false);
    assert.match(notConnected.langkah[0], /scan QR/);

    const keyFailed = headlineOf({ ...healthy, kunciSekaliPakai: bad }, true);
    assert.equal(keyFailed.aman, true);
    assert.equal(keyFailed.catatan.length, 1);

    const aiFailed = headlineOf({ ...healthy, kunciAi: bad, jaringan: bad }, true);
    assert.equal(aiFailed.aman, false);
    assert.equal(aiFailed.langkah.length, 2);
    for (const text of [...safe.langkah, ...aiFailed.langkah, ...keyFailed.catatan]) assert.doesNotMatch(text, /\b[A-Z]{4,}\b|sekali pakai|socket/);
});
