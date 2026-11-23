import './setup.js';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { Bot } from '../src/bot/bot.js';
import { Session } from '../src/session.js';
import { config } from '../src/config.js';
import { now, run } from '../src/db.js';
import { guideOf } from '../src/errors.js';

test('a message WhatsApp refuses with an ack error is recorded with its chat and whether the bot sent it, and says so in plain words (client, 2026-11-22)', async () => {
    const previous = { mode: config.bot.mode, typingMs: config.bot.typingMs, forceMode: config.bot.forceMode };
    Object.assign(config.bot, { mode: 'ai', typingMs: 0, forceMode: 'always' });
    const bot = new Bot({ isActive: () => true, debounceMs: 0, chat: async () => ({ actions: [{ type: 'text', text: 'Halo, saya bantu ya.' }], patch: { step: 'chat' } }) });
    const stamp = now();
    const id = Number(run('INSERT INTO wa_sessions ("key", label, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)', ['ackerr', 'Ack errors', 'disconnected', stamp, stamp]).lastInsertRowid);
    const ev = new EventEmitter();
    const sentIds = [];
    const socket = {
        ev, ws: new EventEmitter(), user: { id: '628999999999:80@s.whatsapp.net' },
        signalRepository: { decryptMessage: async () => Buffer.from('simulation') },
        sendPresenceUpdate: async () => {}, end() {},
        sendMessage: async (jid, content, options) => {
            sentIds.push(options.messageId);
            const message = { key: { id: options.messageId, fromMe: true, remoteJid: jid }, message: { conversation: content.text }, messageTimestamp: Math.floor(Date.now() / 1000) };
            ev.emit('messages.upsert', { type: 'notify', messages: [message] });
            return message;
        },
    };
    const session = new Session({ id, key: 'ackerr', label: 'Ack errors' }, bot, {
        fetchVersion: async () => ({ version: [2, 3000, 1] }),
        authState: async () => ({ state: { creds: {}, keys: { get: async () => ({}), set: async () => {} } }, saveCreds: async () => {}, clear: async () => {} }),
        makeSocket: () => socket,
    });
    const warned = [];
    const quiet = () => {};
    session.log = { warn: (detail, message) => warned.push({ detail, message }), info: quiet, error: quiet, debug: quiet, child: () => session.log };
    try {
        await session.start();
        ev.emit('connection.update', { connection: 'open' });
        await new Promise(setImmediate);
        const jid = '233452964192362@lid';
        ev.emit('messages.upsert', { type: 'notify', messages: [{ key: { id: 'ack-customer', remoteJid: jid, fromMe: false }, message: { conversation: 'Halo kak' }, messageTimestamp: Math.floor(Date.now() / 1000) }] });
        await bot.drain();
        assert.equal(sentIds.length, 1);

        ev.emit('messages.update', [{ key: { id: sentIds[0], remoteJid: jid, fromMe: true }, update: { status: 0, messageStubParameters: ['400'] } }]);
        ev.emit('messages.update', [{ key: { id: 'sent-from-phone', remoteJid: jid, fromMe: true }, update: { status: 0, messageStubParameters: ['400'] } }]);
        ev.emit('messages.update', [{ key: { id: sentIds[0], remoteJid: jid, fromMe: true }, update: { status: 2 } }]);
        ev.emit('messages.update', [{ key: { id: 'customer-side', remoteJid: jid, fromMe: false }, update: { status: 0, messageStubParameters: ['400'] } }]);

        assert.equal(warned.length, 2, JSON.stringify(warned));
        assert.deepEqual(warned[0].detail, { code: '400', messageId: sentIds[0], chat: jid, botMessage: true });
        assert.match(warned[0].message, /menolak satu balasan bot ke pelanggan/);
        assert.equal(warned[1].detail.botMessage, false);
        assert.match(warned[1].message, /dari perangkat toko/);

        const guide = guideOf(warned[0].message);
        assert.equal(guide.level, 'cek');
        assert.match(guide.title, /menolak satu balasan/);
        assert.doesNotMatch(`${guide.meaning} ${guide.todo}`, /\b(HTTP|API|kuota|token|ack)\b|\b400\b/i, 'plain words for the shop owner');
        assert.equal(guideOf(warned[1].message).level, 'info');
    } finally {
        await session.stop();
        Object.assign(config.bot, previous);
    }
});
