import './setup.js';

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test, { mock } from 'node:test';

import {
    SILENCE_PENDING_KEY,
    SILENCE_RECOVERY_KEY,
    SILENCE_SENT_KEY,
    checkAlerts,
    deliverSilenceNotices,
    queueSilenceNotice,
    queueSilenceRecovery,
    resetAlertState,
    silenceNoticeAllowed,
    silenceNoticeText,
    silenceRecoveryText,
} from '../src/alerts.js';
import { Bot } from '../src/bot/bot.js';
import { localDateString } from '../src/bot/schedule.js';
import { config } from '../src/config.js';
import { getSetting, now, run, setSetting } from '../src/db.js';
import { latestErrorId } from '../src/errors.js';
import { Session } from '../src/session.js';

const until = async (condition) => {
    for (let i = 0; i < 2000 && !condition(); i++) await new Promise((resolve) => setImmediate(resolve));
    assert.ok(condition(), 'the expected state was never reached');
};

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

const EVENING = Date.parse('2026-12-07T11:00:00Z');
const today = (at) => localDateString(new Date(at), config.bot.timezone);

const resetAlertSettings = () => {
    for (const key of [SILENCE_PENDING_KEY, SILENCE_RECOVERY_KEY, SILENCE_SENT_KEY, 'alert:connected_at', 'alert:sent', 'incoming:last_day']) {
        run(`DELETE FROM settings WHERE "key" = ?`, [key]);
    }
};

function harness(key) {
    const bot = new Bot({ isActive: () => true, debounceMs: 0, chat: async () => ({ actions: [], patch: { step: 'chat' } }) });
    const stamp = now();
    const id = Number(run('INSERT INTO wa_sessions ("key", label, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)', [key, key, 'disconnected', stamp, stamp]).lastInsertRowid);
    const ev = new EventEmitter();
    ev.setMaxListeners(50);
    const socket = {
        ev,
        ws: new EventEmitter(),
        user: { id: '628999999999:78@s.whatsapp.net' },
        signalRepository: { decryptMessage: async () => Buffer.from('simulation') },
        sendPresenceUpdate: async () => {},
        end() {},
    };
    socket.ws.setMaxListeners(50);
    const session = new Session({ id, key, label: key }, bot, {
        fetchVersion: async () => ({ version: [2, 3000, 1] }),
        authState: async () => ({ state: { creds: {}, keys: { get: async () => ({}), set: async () => {} } }, saveCreds: async () => {}, clear: async () => {} }),
        makeSocket: () => socket,
    });
    const log = capture();
    session.log = log;

    return { session, ev, log, socket };
}

const open = async (session, ev) => {
    clearTimeout(session.reconnectTimer);
    await session.start();
    await new Promise(setImmediate);
    ev.emit('connection.update', { connection: 'open' });
    await until(() => session.state === 'connected');
};

test('the owner message names the hour the bot went deaf, and only adds the Ollama line when the credit is out', () => {
    const since = Date.parse('2026-12-07T12:59:00Z');
    assert.equal(
        silenceNoticeText({ since, keyState: 'siap' }),
        'Peringatan: bot tersambung tetapi tidak menerima pesan apa pun sejak 19.59. Kalau ada pelanggan yang menulis di HP toko, pesannya belum sampai ke bot. Mohon balas langsung dari HP toko, dan kabari developer jamnya.',
    );
    assert.match(silenceNoticeText({ since, keyState: 'habis' }), /Catatan: saldo Ollama juga habis, jadi isi kredit di ollama\.com\/plans\.$/);
    assert.equal(silenceRecoveryText({ since: Date.parse('2026-12-07T13:20:00Z') }), 'Bot sudah menerima pesan lagi sejak 20.20.');
    assert.match(silenceRecoveryText({ since: '2026-12-07T11:00:00.000Z' }), /sejak 18\.00\.$/);
});

test('the owner is told only in the evening, after forty silent minutes, and only when a customer wrote earlier that day', async () => {
    const savedTo = [...config.recap.to];
    const savedAlerts = config.recap.alerts;
    config.recap.to = ['628111222333'];
    config.recap.alerts = true;
    resetAlertSettings();
    const { session, ev, socket } = harness('diam-kabar');
    mock.timers.enable({ apis: ['setInterval'] });
    let at = EVENING;
    session.now = () => at;
    try {
        await open(session, ev);
        socket.ws.emit('frame', { tag: 'message', attrs: { id: 'S1' } });

        setSetting('incoming:last_day', today(at));
        at += 30 * 60000;
        mock.timers.tick(300000);
        assert.equal(getSetting(SILENCE_PENDING_KEY), null, 'thirty minutes is not enough');

        at += 10 * 60000;
        mock.timers.tick(300000);
        const pending = JSON.parse(getSetting(SILENCE_PENDING_KEY));
        assert.ok(pending, 'forty silent minutes in the evening tells the owner');
        assert.match(pending.since, /^2026-12-07T11:00:00/);
        assert.match(silenceNoticeText(pending), /sejak 18\.00/);
        assert.equal(getSetting(SILENCE_SENT_KEY), String(at));

        resetAlertSettings();
        setSetting('incoming:last_day', localDateString(new Date(at - 86400000), config.bot.timezone));
        socket.ws.emit('frame', { tag: 'message', attrs: { id: 'S2' } });
        at += 45 * 60000;
        mock.timers.tick(300000);
        assert.equal(getSetting(SILENCE_PENDING_KEY), null, 'no customer wrote earlier that day');

        resetAlertSettings();
        setSetting('incoming:last_day', today(at));
        at = Date.parse('2026-12-08T09:50:00Z');
        session.now = () => at;
        socket.ws.emit('frame', { tag: 'message', attrs: { id: 'S3' } });
        at += 45 * 60000;
        mock.timers.tick(300000);
        assert.equal(getSetting(SILENCE_PENDING_KEY), null, '16.35 is before the window');

        at = Date.parse('2026-12-08T16:10:00Z');
        setSetting('incoming:last_day', today(at));
        socket.ws.emit('frame', { tag: 'message', attrs: { id: 'S4' } });
        at += 45 * 60000;
        mock.timers.tick(300000);
        assert.equal(getSetting(SILENCE_PENDING_KEY), null, '23.55 is after the window');
    } finally {
        config.recap.to = savedTo;
        config.recap.alerts = savedAlerts;
        mock.timers.reset();
        await session.stop();
    }
});

test('one owner message per silent episode, not again within two hours, and one message when the bot hears again', async () => {
    const savedTo = [...config.recap.to];
    const savedAlerts = config.recap.alerts;
    config.recap.to = ['628111222333'];
    config.recap.alerts = true;
    resetAlertSettings();
    const { session, ev, socket } = harness('diam-sekali');
    mock.timers.enable({ apis: ['setInterval'] });
    let at = EVENING;
    session.now = () => at;
    try {
        await open(session, ev);
        setSetting('incoming:last_day', today(at));
        socket.ws.emit('frame', { tag: 'message', attrs: { id: 'T1' } });

        at += 41 * 60000;
        mock.timers.tick(300000);
        const first = getSetting(SILENCE_PENDING_KEY);
        assert.ok(first);
        const sentAt = getSetting(SILENCE_SENT_KEY);

        mock.timers.tick(300000);
        assert.equal(getSetting(SILENCE_SENT_KEY), sentAt, 'not queued again in the same episode');

        socket.ws.emit('frame', { tag: 'message', attrs: { id: 'T2' } });
        assert.ok(getSetting(SILENCE_RECOVERY_KEY), 'hearing a message again queues the recovery note');
        at += 41 * 60000;
        mock.timers.tick(300000);
        assert.equal(getSetting(SILENCE_SENT_KEY), sentAt, 'the episode restarted, but the two hour limit holds');
        assert.ok(silenceNoticeAllowed(at) === false);

        at += 2 * 3600000;
        mock.timers.tick(300000);
        assert.notEqual(getSetting(SILENCE_SENT_KEY), sentAt, 'after two hours a new episode is told again');
    } finally {
        config.recap.to = savedTo;
        config.recap.alerts = savedAlerts;
        mock.timers.reset();
        await session.stop();
    }
});

test('pending owner notices go out in order once connected, stay pending when a send fails, and are off when alerts are off', async () => {
    const savedTo = [...config.recap.to];
    const savedAlerts = config.recap.alerts;
    config.recap.to = ['628111222333', '628444555666'];
    config.recap.alerts = true;
    resetAlertSettings();
    try {
        const calls = [];
        const bot = { sendNotice: async (key, transport, jid, text) => calls.push({ key, jid, text }) };
        const session = { key: 'utama' };

        assert.equal(queueSilenceNotice({ since: EVENING, keyState: 'siap' }), true);
        queueSilenceRecovery(EVENING + 30 * 60000);
        const sent = await deliverSilenceNotices({ session, bot }, []);
        assert.deepEqual(sent, ['diam', 'diam-pulih']);
        assert.equal(getSetting(SILENCE_PENDING_KEY), '');
        assert.equal(getSetting(SILENCE_RECOVERY_KEY), '');
        assert.equal(calls.length, 4);
        assert.match(calls[0].text, /Peringatan: bot tersambung tetapi tidak menerima pesan apa pun sejak 18\.00/);
        assert.match(calls[2].text, /Bot sudah menerima pesan lagi sejak 18\.30/);
        assert.equal(calls[0].jid, '628111222333@s.whatsapp.net');

        resetAlertSettings();
        queueSilenceNotice({ since: EVENING, keyState: 'habis', at: Date.now() + 3 * 3600000 });
        const failing = { sendNotice: async () => { throw new Error('Connection Closed'); } };
        const afterFailure = await deliverSilenceNotices({ session, bot: failing }, []);
        assert.deepEqual(afterFailure, []);
        assert.ok(getSetting(SILENCE_PENDING_KEY), 'a failed send stays pending for the next tick');

        resetAlertSettings();
        config.recap.alerts = false;
        assert.equal(queueSilenceNotice({ since: EVENING }), false, 'alertsOn off means nothing is even queued');
        assert.deepEqual(await deliverSilenceNotices({ session, bot }, []), []);
        assert.equal(calls.length, 4);
    } finally {
        config.recap.to = savedTo;
        config.recap.alerts = savedAlerts;
    }
});

test('the alert tick sends a queued silence notice to the owner numbers', async () => {
    const savedTo = [...config.recap.to];
    const savedAlerts = config.recap.alerts;
    config.recap.to = ['628111222333'];
    config.recap.alerts = true;
    resetAlertSettings();
    resetAlertState(latestErrorId());
    try {
        queueSilenceNotice({ since: EVENING, keyState: 'siap', at: Date.now() + 3 * 3600000 });
        const calls = [];
        const bot = { sendNotice: async (key, transport, jid, text) => calls.push({ jid, text }) };
        const manager = { defaultSession: async () => ({ key: 'utama', state: 'connected' }) };
        const result = await checkAlerts({ manager, bot });

        assert.ok(result.sent.includes('diam'));
        assert.equal(calls.length, 1);
        assert.match(calls[0].text, /Peringatan: bot tersambung/);
        assert.equal(getSetting(SILENCE_PENDING_KEY), '');
    } finally {
        config.recap.to = savedTo;
        config.recap.alerts = savedAlerts;
    }
});

test('the owner is told when frames keep coming but no customer message has arrived for ninety minutes in the evening (client, 2026-12-11)', async () => {
    const savedTo = [...config.recap.to];
    const savedAlerts = config.recap.alerts;
    config.recap.to = ['628111222333'];
    config.recap.alerts = true;
    resetAlertSettings();
    const { session, ev, socket } = harness('diam-pelanggan');
    mock.timers.enable({ apis: ['setInterval'] });
    let at = EVENING;
    session.now = () => at;
    try {
        await open(session, ev);
        setSetting('incoming:last_day', today(at));
        setSetting('incoming:last_at', new Date(at - 60 * 60000).toISOString());

        at += 10 * 60000;
        socket.ws.emit('frame', { tag: 'message', attrs: { id: 'R1' } });
        mock.timers.tick(300000);
        assert.equal(getSetting(SILENCE_PENDING_KEY), null, 'seventy minutes without a customer is not enough');

        at += 30 * 60000;
        socket.ws.emit('frame', { tag: 'message', attrs: { id: 'R2' } });
        mock.timers.tick(300000);
        const pending = JSON.parse(getSetting(SILENCE_PENDING_KEY));
        assert.ok(pending, 'a replayed message node cannot hide a bot that no customer reaches');
        assert.equal(pending.kind, 'pelanggan');
        assert.match(silenceNoticeText(pending), /tidak ada pesan pelanggan yang sampai ke bot/);
        assert.match(silenceNoticeText(pending), /Jangan scan ulang dulu/);
    } finally {
        config.recap.to = savedTo;
        config.recap.alerts = savedAlerts;
        mock.timers.reset();
        await session.stop();
    }
});
