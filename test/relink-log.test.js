import './setup.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { EventEmitter, once } from 'node:events';
import test from 'node:test';
import { app } from '../src/index.js';
import { Bot } from '../src/bot/bot.js';
import { Session } from '../src/session.js';
import { now, run } from '../src/db.js';
import { noteRelink, relinkSummary } from '../src/relink-log.js';

const until = async (condition) => {
    for (let i = 0; i < 200 && !condition(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(condition(), 'the expected state was never reached');
};

test('the summary counts re-links and releases of the last seven days and ignores older ones', () => {
    run(`DELETE FROM activity_log WHERE source = 'tautan'`);
    noteRelink('nomor ditautkan');
    noteRelink('nomor ditautkan');
    noteRelink('scan ulang dari dashboard');
    noteRelink('dilepas dari HP');
    run(`INSERT INTO activity_log (at, source, action) VALUES (datetime('now', '-30 days'), 'tautan', 'nomor ditautkan')`);

    const summary = relinkSummary();
    assert.equal(summary.paired, 2);
    assert.equal(summary.released, 2);
    assert.ok(summary.lastPairedAt);
    assert.ok(summary.lastReleasedAt);
    assert.equal(relinkSummary(60).paired, 3, 'a wider window sees the older one');
});

test('a scan that pairs the number and a release from the phone are recorded, so repeated re-linking becomes visible (client, 2026-11-28)', async () => {
    run(`DELETE FROM activity_log WHERE source = 'tautan'`);
    const bot = new Bot({ isActive: () => true, debounceMs: 0, chat: async () => ({ actions: [], patch: { step: 'chat' } }) });
    const stamp = now();
    const id = Number(run('INSERT INTO wa_sessions ("key", label, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)', ['relink', 'Relink', 'disconnected', stamp, stamp]).lastInsertRowid);
    const ev = new EventEmitter();
    const socket = {
        ev, ws: new EventEmitter(), user: { id: '628999999999:78@s.whatsapp.net' },
        signalRepository: { decryptMessage: async () => Buffer.from('simulation') },
        sendPresenceUpdate: async () => {}, end() {},
    };
    const session = new Session({ id, key: 'relink', label: 'Relink' }, bot, {
        fetchVersion: async () => ({ version: [2, 3000, 1] }),
        authState: async () => ({ state: { creds: {}, keys: { get: async () => ({}), set: async () => {} } }, saveCreds: async () => {}, clear: async () => {} }),
        makeSocket: () => socket,
    });
    try {
        await session.start();
        ev.emit('connection.update', { qr: 'simulated-qr' });
        await until(() => Boolean(session.qr));
        assert.equal(relinkSummary().paired, 0, 'showing a QR is not a pairing');
        ev.emit('connection.update', { connection: 'open' });
        await new Promise(setImmediate);
        assert.equal(relinkSummary().paired, 1);

        ev.emit('connection.update', { connection: 'open' });
        await new Promise(setImmediate);
        assert.equal(relinkSummary().paired, 1, 'a plain reconnect is not a re-link');

        ev.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: 401 }, message: 'logged out' } } });
        await until(() => relinkSummary().released === 1);
        assert.equal(relinkSummary().released, 1, 'being released from the phone is recorded');
    } finally {
        await session.stop();
    }
});

test('Ringkasan data carries the re-link summary, and the dashboard warns before re-linking and after repeated re-links', async () => {
    run(`DELETE FROM activity_log WHERE source = 'tautan'`);
    noteRelink('nomor ditautkan');
    noteRelink('nomor ditautkan');
    const server = app.listen(0, '127.0.0.1');
    try {
        await once(server, 'listening');
        const info = await fetch(`http://127.0.0.1:${server.address().port}/info`).then((response) => response.json());
        assert.equal(info.relink.paired, 2);
        assert.equal(info.relink.released, 0);
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }

    const page = fs.readFileSync(new URL('../src/console.html', import.meta.url), 'utf8');
    assert.match(page, /id="relinkNote"/);
    assert.match(page, /function renderRelink/);
    assert.match(page, /renderRelink\(info\.relink\)/);
    assert.match(page, /Menautkan ulang adalah PILIHAN TERAKHIR/);
    assert.match(page, /Sudah menyalin teks galatnya dan mengirimnya ke developer/);
});
