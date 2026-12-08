import './setup.js';

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { Bot } from '../src/bot/bot.js';
import { config } from '../src/config.js';
import { get, now, run } from '../src/db.js';
import { disableIncidents, enableIncidents, recordIncident, resetIncidentState } from '../src/incident-log.js';
import { makeLogger } from '../src/logger.js';
import { quietError, resetQuietLog } from '../src/quiet-log.js';
import { Session } from '../src/session.js';

const SESSION = 'utama';
const CUSTOMER = '6281234000901@s.whatsapp.net';

const throwingLogger = () => makeLogger({ write() { throw new Error('tulis log gagal'); } });

const fresh = () => {
    run('DELETE FROM conversations');
    run('DELETE FROM message_log');
    run('DELETE FROM outgoing_queue');
    run('DELETE FROM incoming_queue');
};

test('a log destination that throws at every level never reaches the caller', () => {
    const bad = throwingLogger();

    assert.doesNotThrow(() => bad.trace('jejak'));
    assert.doesNotThrow(() => bad.debug('rincian'));
    assert.doesNotThrow(() => bad.info({ jid: CUSTOMER }, 'pesan masuk'));
    assert.doesNotThrow(() => bad.warn({ kode: 'UJI' }, 'peringatan uji'));
    assert.doesNotThrow(() => bad.error({ err: 'x' }, 'kesalahan uji'));
    assert.doesNotThrow(() => bad.child({ part: 'bot' }).info('baris anak'));
});

test('a customer message is still processed and answered when every log write throws', async () => {
    fresh();
    const mode = config.bot.mode;
    config.bot.mode = 'ai';
    const bot = new Bot({ isActive: () => true, debounceMs: 0, chat: async () => ({ actions: [{ type: 'text', text: 'Siap kak' }], patch: { step: 'chat' } }) });
    bot.log = throwingLogger().child({ part: 'bot' });
    try {
        bot.onIncoming(SESSION, { newMessageId: () => 'aman-1', send: async () => {} }, { jid: CUSTOMER, id: 'aman-masuk-1', text: 'halo kak mau tanya kaos' });
        await new Promise((resolve) => setTimeout(resolve, 10));
        await bot.drain();

        assert.equal(get(`SELECT COUNT(*) AS n FROM message_log WHERE jid = ? AND direction = 'out'`, [CUSTOMER]).n > 0, true, 'the answer is still logged and queued');
        assert.equal(get(`SELECT COUNT(*) AS n FROM outgoing_queue WHERE jid = ?`, [CUSTOMER]).n, 0, 'and it was delivered');
    } finally {
        config.bot.mode = mode;
    }
});

test('a session keeps receiving messages when its log destination throws', async () => {
    fresh();
    const ev = new EventEmitter();
    const socket = {
        ev,
        ws: new EventEmitter(),
        user: { id: '628999999999:78@s.whatsapp.net' },
        signalRepository: { decryptMessage: async () => Buffer.from('simulation') },
        sendPresenceUpdate: async () => {},
        end() {},
    };
    const bot = new Bot({ isActive: () => true, debounceMs: 0, chat: async () => ({ actions: [], patch: { step: 'chat' } }) });
    const stamp = now();
    const id = Number(run('INSERT INTO wa_sessions ("key", label, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)', ['aman', 'aman', 'disconnected', stamp, stamp]).lastInsertRowid);
    const session = new Session({ id, key: 'aman', label: 'aman' }, bot, {
        fetchVersion: async () => ({ version: [2, 3000, 1] }),
        authState: async () => ({ state: { creds: {}, keys: { get: async () => ({}), set: async () => {} } }, saveCreds: async () => {}, clear: async () => {} }),
        makeSocket: () => socket,
    });
    session.log = throwingLogger().child({ session: 'aman' });

    try {
        await session.start();
        ev.emit('connection.update', { connection: 'open' });
        await new Promise(setImmediate);

        assert.doesNotThrow(() => ev.emit('messages.upsert', { type: 'notify', messages: [{ key: { id: 'aman-sesi-1', remoteJid: CUSTOMER, fromMe: false }, message: { conversation: 'halo kak' }, messageTimestamp: Math.floor(Date.now() / 1000) }] }));
        await new Promise((resolve) => setTimeout(resolve, 40));

        assert.equal(get(`SELECT COUNT(*) AS n FROM message_log WHERE wa_message_id = 'aman-sesi-1'`).n, 1, 'the message still reaches the database');
    } finally {
        await bot.drain().catch(() => {});
        await session.stop();
    }
});

test('a quiet warning and an incident file still work when the log destination throws', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatbot-aman-'));
    resetQuietLog();

    try {
        assert.doesNotThrow(() => quietError(throwingLogger(), { kind: 'uji-tulis', error: Object.assign(new Error('EBUSY'), { code: 'EBUSY' }), message: 'uji pencatatan' }));

        fs.writeFileSync(path.join(dir, 'bot.log'), JSON.stringify({ level: 30, time: Date.now(), msg: 'baris' }));
        enableIncidents({ dir });
        resetIncidentState();
        let file = null;
        assert.doesNotThrow(() => {
            file = recordIncident({ reason: 'uji tujuan log melempar', at: Date.now(), log: throwingLogger(), completeAfterMs: 0 });
        });
        assert.ok(file && fs.existsSync(file), 'the incident file is still written');
        assert.match(fs.readFileSync(file, 'utf8'), /kejadian: uji tujuan log melempar/);
    } finally {
        disableIncidents();
        resetQuietLog();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
