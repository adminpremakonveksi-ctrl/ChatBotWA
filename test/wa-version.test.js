import './setup.js';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { Bot } from '../src/bot/bot.js';
import { getSetting, now, run, setSetting } from '../src/db.js';
import { guideOf } from '../src/errors.js';
import { Session } from '../src/session.js';
import { compareVersions, resolveWaVersion, validVersion } from '../src/wa-version.js';

const OLD = [2, 3000, 1043857760];
const NEW = [2, 3000, 1057583332];

const ok = (version) => async () => ({ version, isLatest: true });
const notFound = async () => ({ version: OLD, isLatest: false, error: { message: 'Request failed with status code 404' } });

const reset = () => run(`DELETE FROM settings WHERE "key" = 'wa:version'`);

test('versions are compared part by part and only three positive integers are valid', () => {
    assert.equal(validVersion(NEW), true);
    assert.equal(validVersion([2, 3000]), false);
    assert.equal(validVersion([2, 3000, 'x']), false);
    assert.equal(validVersion([2, 3000, 0]), false);
    assert.equal(validVersion(null), false);
    assert.ok(compareVersions(NEW, OLD) > 0);
    assert.ok(compareVersions(OLD, NEW) < 0);
    assert.equal(compareVersions(NEW, [...NEW]), 0);
    assert.ok(compareVersions([2, 3001, 1], [2, 3000, 9]) > 0);
});

test('when the GitHub file is gone the live WhatsApp Web version is used, and it is kept for later (client, 2026-12-06: error 405 for hours)', async () => {
    reset();
    const result = await resolveWaVersion({ force: true, fetchers: { web: ok(NEW), github: notFound } });
    assert.deepEqual(result.version, NEW);
    assert.equal(result.source, 'web.whatsapp.com');
    assert.equal(result.isLatest, true);
    assert.equal(result.failures.length, 1);
    assert.equal(result.failures[0].source, 'github');
    assert.match(result.failures[0].error, /404/);
    assert.deepEqual(JSON.parse(getSetting('wa:version')), NEW);
});

test('when both sources fail the last good version is used instead of the old one bundled with Baileys', async () => {
    reset();
    setSetting('wa:version', JSON.stringify(NEW));
    const result = await resolveWaVersion({ force: true, fetchers: { web: notFound, github: notFound } });
    assert.deepEqual(result.version, NEW);
    assert.equal(result.source, 'tersimpan');
    assert.equal(result.isLatest, false);
    assert.equal(result.failures.length, 2);
});

test('with nothing saved and nothing reachable the bundled version is the last resort, and a fetcher that throws is only a failure', async () => {
    reset();
    const throwing = async () => { throw new Error('ECONNRESET'); };
    const result = await resolveWaVersion({ force: true, fetchers: { web: throwing, github: notFound } });
    assert.deepEqual(result.version, OLD);
    assert.equal(result.source, 'bawaan bot');
    assert.equal(result.isLatest, false);
    assert.ok(result.failures.some((item) => /ECONNRESET/.test(item.error)));

    const nothing = await resolveWaVersion({ force: true, fetchers: { web: throwing, github: throwing } });
    assert.ok(validVersion(nothing.version), 'never an undefined version for the socket');
    assert.equal(nothing.source, 'bawaan bot');
});

test('the highest version wins, a corrupt saved value is ignored, and an older saved one never replaces a newer live one', async () => {
    reset();
    const higher = [2, 3000, 1060000000];
    const both = await resolveWaVersion({ force: true, fetchers: { web: ok(NEW), github: ok(higher) } });
    assert.deepEqual(both.version, higher);
    assert.equal(both.source, 'github');

    setSetting('wa:version', 'not json');
    const corrupt = await resolveWaVersion({ force: true, fetchers: { web: ok(NEW), github: notFound } });
    assert.deepEqual(corrupt.version, NEW);

    setSetting('wa:version', JSON.stringify([2, 3000, 1070000000]));
    const newerSaved = await resolveWaVersion({ force: true, fetchers: { web: ok(NEW), github: notFound } });
    assert.deepEqual(newerSaved.version, [2, 3000, 1070000000]);
    assert.equal(newerSaved.source, 'tersimpan');
    assert.deepEqual(JSON.parse(getSetting('wa:version')), [2, 3000, 1070000000], 'the saved one is not overwritten by an older fetch');
});

test('a good answer is reused for ten minutes, a forced lookup is not, and a failed lookup is never reused', async () => {
    reset();
    let calls = 0;
    const counted = async () => { calls++; return { version: NEW, isLatest: true }; };
    let clock = 1_000_000;
    const clockNow = () => clock;

    await resolveWaVersion({ force: true, now: clockNow, fetchers: { web: counted, github: notFound } });
    assert.equal(calls, 1);
    await resolveWaVersion({ now: clockNow, fetchers: { web: counted, github: notFound } });
    assert.equal(calls, 1, 'reused inside ten minutes');
    clock += 11 * 60000;
    await resolveWaVersion({ now: clockNow, fetchers: { web: counted, github: notFound } });
    assert.equal(calls, 2, 'looked up again after ten minutes');
    await resolveWaVersion({ force: true, now: clockNow, fetchers: { web: counted, github: notFound } });
    assert.equal(calls, 3, 'forced after a 405');

    clock += 60 * 60000;
    await resolveWaVersion({ force: true, now: clockNow, fetchers: { web: notFound, github: notFound } });
    let retried = 0;
    await resolveWaVersion({ now: clockNow, fetchers: { web: async () => { retried++; return { version: NEW, isLatest: true }; }, github: notFound } });
    assert.equal(retried, 1, 'a failed lookup does not block the next one');
});

test('error 405 is explained as an outdated WhatsApp Web version, not as a problem with the internet', () => {
    for (const message of ['Connection Failure (kode 405)', 'WhatsApp menolak sambungan bot (kode 405): versi WhatsApp Web yang dipakai bot sudah terlalu lama']) {
        const guide = guideOf(message, { statusCode: 405 });
        assert.equal(guide.known, true);
        assert.equal(guide.level, 'tindak');
        assert.match(guide.meaning, /versi WhatsApp Web/);
        assert.match(guide.meaning, /bukan masalah internet/);
        assert.match(guide.todo, /Nyalakan ulang bot/);
    }
    const stale = guideOf('versi WhatsApp Web terbaru tidak bisa diambil, bot memakai versi simpanan');
    assert.equal(stale.known, true);
    assert.equal(stale.level, 'cek');
    assert.equal(guideOf('WhatsApp belum tersambung lagi setelah 3 kali mencoba; bot terus mencoba', { statusCode: 500 }).meaning.includes('405'), false);
});

const harness = (key, fetchVersion) => {
    const bot = new Bot({ isActive: () => true, debounceMs: 0, chat: async () => ({ actions: [], patch: { step: 'chat' } }) });
    const stamp = now();
    const id = Number(run('INSERT INTO wa_sessions ("key", label, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)', [key, key, 'disconnected', stamp, stamp]).lastInsertRowid);
    const ev = new EventEmitter();
    const socket = {
        ev, ws: new EventEmitter(), user: { id: '628999999999:78@s.whatsapp.net' },
        signalRepository: { decryptMessage: async () => Buffer.from('simulation') },
        sendPresenceUpdate: async () => {}, end() {},
    };
    const session = new Session({ id, key, label: key }, bot, {
        fetchVersion,
        authState: async () => ({ state: { creds: {}, keys: { get: async () => ({}), set: async () => {} } }, saveCreds: async () => {}, clear: async () => {} }),
        makeSocket: () => socket,
    });
    const entries = [];
    const log = { child: () => log, debug() {}, trace() {}, fatal() {}, info: (...a) => entries.push(['info', ...a]), warn: (...a) => entries.push(['warn', ...a]), error: (...a) => entries.push(['error', ...a]) };
    session.log = log;

    return { session, ev, entries };
};

test('after a 405 the next attempt forces a fresh version lookup, the failure says its code, and a good connection clears the memory of it', async () => {
    const asked = [];
    const { session, ev, entries } = harness('v405', async (options) => {
        asked.push(options);

        return { version: NEW, source: 'web.whatsapp.com', isLatest: true, failures: [] };
    });
    try {
        await session.start();
        assert.equal(asked[0].force, false, 'a normal start uses the cache');
        assert.deepEqual(session.waVersion, NEW);
        const used = entries.find((entry) => entry[2] === 'versi WhatsApp Web yang dipakai');
        assert.equal(used[1].versi, '2.3000.1057583332');
        assert.equal(used[1].sumber, 'web.whatsapp.com');
        assert.equal(entries.filter((entry) => entry[0] === 'warn').length, 0);

        ev.emit('connection.update', { connection: 'close', lastDisconnect: { error: { message: 'Connection Failure', output: { statusCode: 405 } } } });
        for (let i = 0; i < 100 && session.lastError !== 'Connection Failure (kode 405)'; i++) await new Promise((resolve) => setTimeout(resolve, 10));
        assert.equal(session.lastError, 'Connection Failure (kode 405)');
        assert.equal(session.lastStatusCode, 405);
        for (let i = 0; i < 100 && !entries.some((entry) => entry[2] === 'menyambung ulang'); i++) await new Promise((resolve) => setTimeout(resolve, 10));
        const retry = entries.find((entry) => entry[2] === 'menyambung ulang');
        assert.equal(retry[1].versi, '2.3000.1057583332');

        for (let i = 0; i < 600 && asked.length < 2; i++) await new Promise((resolve) => setTimeout(resolve, 10));
        assert.equal(asked.length, 2, 'the session reconnects by itself');
        assert.equal(asked[1].force, true, 'the lookup is forced after a 405');
        assert.equal(entries.filter((entry) => entry[2] === 'versi WhatsApp Web yang dipakai').length, 1, 'the same version is not announced twice');

        const refused = entries.filter((entry) => /^WhatsApp menolak sambungan sejak \d{2}\.\d{2}\.\d{2} \(\d+ kali, \d+ menit\)$/.test(String(entry[2] ?? '')));
        assert.ok(refused.length >= 1, 'the 405 refusals say since when, how many times and for how long');
        assert.equal(refused[0][1].kode, 405);
        assert.equal(refused[0][1].kali, 1);
        assert.equal(refused[0][1].menit, 0);

        const refreshed = entries.find((entry) => /^versi WhatsApp Web disegarkan karena kode 405: versi /.test(String(entry[2] ?? '')));
        assert.ok(refreshed, 'the forced version refresh says which version and where it came from');
        assert.equal(refreshed[1].versi, '2.3000.1057583332');
        assert.equal(refreshed[1].sumber, 'web.whatsapp.com');
        assert.match(String(refreshed[2]), /\(sumber web\.whatsapp\.com\)$/);

        for (let i = 0; i < 100 && !session.socket; i++) await new Promise((resolve) => setTimeout(resolve, 10));
        ev.emit('connection.update', { connection: 'open' });
        await new Promise(setImmediate);
        assert.equal(session.lastStatusCode, null);
    } finally {
        await session.stop();
    }
});

test('using a saved or bundled version is announced once as a quiet warning with the reason', async () => {
    const { session, entries } = harness('vsaved', async () => ({
        version: NEW, source: 'tersimpan', isLatest: false, failures: [{ source: 'github', error: 'Request failed with status code 404' }],
    }));
    try {
        await session.start();
        const warning = entries.find((entry) => entry[0] === 'warn');
        assert.equal(warning[2], 'versi WhatsApp Web terbaru tidak bisa diambil, bot memakai versi simpanan');
        assert.equal(warning[1].quiet, true);
        assert.equal(warning[1].sumber, 'tersimpan');
        assert.match(warning[1].gagal[0].error, /404/);
    } finally {
        await session.stop();
    }
});

test('a fake lookup that returns only a version still works', async () => {
    const { session, entries } = harness('vplain', async () => ({ version: [2, 3000, 1] }));
    try {
        await session.start();
        assert.deepEqual(session.waVersion, [2, 3000, 1]);
        assert.equal(entries.filter((entry) => entry[0] === 'warn').length, 0);
    } finally {
        await session.stop();
    }
});
