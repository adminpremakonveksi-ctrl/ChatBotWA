import './setup.js';

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';

import { sessionHandledLog } from '../src/baileys-fixes.js';
import { Bot } from '../src/bot/bot.js';
import { describeDeviceChange, describeDeviceNode, noteDevices, noteIdentity, resetDevices } from '../src/devices.js';
import { now, run } from '../src/db.js';
import { Session } from '../src/session.js';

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

const devicesNode = (account, ids, extra = {}) => ({
    tag: 'notification',
    attrs: { type: 'devices', jid: account, ...extra },
    content: ids.map((id) => ({ tag: 'device', attrs: { jid: `6281234000001:${id}@s.whatsapp.net`, ...(id === 0 ? {} : { type: 'desktop' }) } })),
});

test('a devices notification is read into the account and its device numbers, without any key material', () => {
    const described = describeDeviceNode(devicesNode('6281234000001@s.whatsapp.net', [0, 79]));

    assert.equal(described.account, '6281234000001');
    assert.deepEqual(described.devices.map((device) => device.id), [0, 79]);
    assert.deepEqual(described.devices.map((device) => device.type), [null, 'desktop']);
    assert.equal(JSON.stringify(described).includes('key'), false);

    const change = describeDeviceChange(described.devices, [
        ...described.devices,
        { id: 81, jid: '6281234000001:81@s.whatsapp.net', user: '6281234000001', type: 'desktop' },
    ]);
    assert.deepEqual(change.added.map((device) => device.id), [81]);
    assert.deepEqual(change.removed, []);
    assert.equal(change.count, 3);
});

test('a linked-device change is one line with what changed and how many devices there are now', () => {
    resetDevices('utama');
    const log = capture();

    noteDevices({ key: 'utama', node: devicesNode('6281234000001@s.whatsapp.net', [0, 79]), log });
    noteDevices({ key: 'utama', node: devicesNode('6281234000001@s.whatsapp.net', [0, 79, 81]), log });
    noteDevices({ key: 'utama', node: devicesNode('6281234000001@s.whatsapp.net', [0, 81]), log });

    const lines = log.entries.filter((entry) => /^perangkat tertaut berubah: /.test(entry[2]));
    assert.equal(lines.length, 3);
    assert.match(lines[0][2], /bertambah perangkat 0, perangkat 79 .*jumlah perangkat sekarang 2/);
    assert.match(lines[1][2], /bertambah perangkat 81 \(desktop\) .*jumlah perangkat sekarang 3/);
    assert.match(lines[2][2], /dilepas perangkat 79 \(desktop\) .*jumlah perangkat sekarang 2/);
    assert.deepEqual(lines[1][1].bertambah, [81]);
    assert.deepEqual(lines[2][1].dilepas, [79]);
    assert.equal(lines[2][1].jumlah, 2);
    assert.equal(lines[2][1].akun, '6281234000001');
    assert.equal(JSON.stringify(lines.map((entry) => entry[1])).includes('key'), false);

    resetDevices('utama');
});

test('the same list again says the list was refreshed, never that nothing happened', () => {
    resetDevices('utama');
    const log = capture();
    const node = devicesNode('6281234000001@s.whatsapp.net', [0]);

    noteDevices({ key: 'utama', node, log });
    noteDevices({ key: 'utama', node, log });

    assert.match(log.entries[1][2], /daftar perangkat diperbarui .*jumlah perangkat sekarang 1/);
    resetDevices('utama');
});

test('an identity change reported by the library is its own line with the device and the time', () => {
    const log = capture();

    noteIdentity({ log, jid: '6281234000001:79@s.whatsapp.net', message: 'identity changed', at: new Date('2026-12-08T11:00:00Z') });

    const line = log.entries.find((entry) => /^identitas perangkat berubah: /.test(entry[2]));
    assert.ok(line);
    assert.equal(line[0], 'warn');
    assert.equal(line[1].perangkat, 79);
    assert.equal(line[1].pada, '2026-12-08T11:00:00.000Z');
    assert.match(line[2], /perangkat 79/);
    assert.doesNotMatch(JSON.stringify(line), /key|token|secret/i);
});

test('the session log wrapper passes identity changes to the hook and still writes the library line', () => {
    const said = capture();
    const seen = [];
    const handled = sessionHandledLog(said, said, () => false, () => false, new Map(), (level, first, message) => {
        seen.push([level, first, message]);
    });

    handled.warn({ jid: '6281234000001:79@s.whatsapp.net', err: new Error('identity changed') }, 'identity changed for 6281234000001:79');
    handled.info({ jid: '6281234000001:79@s.whatsapp.net' }, 'pre-keys updated');

    assert.equal(seen.length, 2, 'every library line reaches the hook, so the session can pick the identity ones');
    assert.equal(seen[0][2], 'identity changed for 6281234000001:79');
    assert.equal(said.entries.length, 2, 'the library line is still written as before');
});

test('a devices notification on the socket writes the line while the session is connected', async () => {
    resetDevices('perangkat');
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
    const id = Number(run('INSERT INTO wa_sessions ("key", label, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)', ['perangkat', 'perangkat', 'disconnected', stamp, stamp]).lastInsertRowid);
    const session = new Session({ id, key: 'perangkat', label: 'perangkat' }, bot, {
        fetchVersion: async () => ({ version: [2, 3000, 1] }),
        authState: async () => ({ state: { creds: {}, keys: { get: async () => ({}), set: async () => {} } }, saveCreds: async () => {}, clear: async () => {} }),
        makeSocket: () => socket,
    });
    const log = capture();
    session.log = log;

    try {
        await session.start();
        ev.emit('connection.update', { connection: 'open' });
        await new Promise((resolve) => setImmediate(resolve));

        socket.ws.emit('CB:notification', devicesNode('628999999999@s.whatsapp.net', [0, 78, 79]));

        const line = log.entries.find((entry) => /^perangkat tertaut berubah: /.test(entry[2]));
        assert.ok(line, 'the notification becomes a log line');
        assert.equal(line[1].jumlah, 3);
        assert.deepEqual(line[1].bertambah, [0, 78, 79]);
    } finally {
        await session.stop();
        resetDevices('perangkat');
    }
});
