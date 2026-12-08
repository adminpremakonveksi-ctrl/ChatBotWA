import './setup.js';

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';

import { Boom } from '@hapi/boom';

import { makePlaceholderCache } from '../src/baileys-fixes.js';
import { config } from '../src/config.js';
import { now, run } from '../src/db.js';
import { rememberLid, userOf } from '../src/lid.js';
import { SendDeviceProbe, badRequestOfSessions } from '../src/send-probe.js';
import { Session } from '../src/session.js';

const OWN_ID = '628999999999:12@s.whatsapp.net';
const OWN_LID = '999:12@lid';
const CUSTOMER = '628111111111@s.whatsapp.net';
const OWN_USER = '628999999999';
const CUSTOMER_USER = '628111111111';

const badRequest = (withSessions = true) => {
    const error = new Boom('bad-request', { data: 400 });
    if (withSessions) error.stack = `${error.stack}\n    at async assertSessions (node_modules/baileys/lib/Socket/messages-send.js:176:22)`;

    return error;
};

const collector = () => {
    const lines = [];

    return {
        lines,
        log: {
            warn: (first, second) => lines.push({ level: 'warn', fields: first, message: second }),
            info: (first, second) => lines.push({ level: 'info', fields: first, message: second }),
        },
        of: (message) => lines.filter((line) => line.message === message),
    };
};

const fakeCache = () => makePlaceholderCache(5 * 60000);

const devicesOf = (devices) => {
    const map = {};
    for (const device of devices) {
        map[device.user] ??= [];
        map[device.user].push(device);
    }

    return map;
};

const fakeSocket = ({ devices, cache, refuse = () => null, onGet } = {}) => ({
    user: { id: OWN_ID, lid: OWN_LID },
    ws: { readyState: 1 },
    getUSyncDevices: async (jids, useCache, ignoreZeroDevices) => {
        onGet?.({ jids, useCache, ignoreZeroDevices });
        for (const [user, list] of Object.entries(devicesOf(devices))) cache.set(user, list);

        return devices.filter((device) => jids.some((jid) => userOf(jid) === device.user));
    },
    assertSessions: async ([jid], force) => {
        const error = refuse(jid, force);
        if (error) throw error;
    },
});

test('a rejected send starts one device probe, names the refused store device and drops it from the cache', async (t) => {
    const devices = [
        { user: OWN_USER, device: 78 },
        { user: OWN_USER, device: 80 },
        { user: OWN_USER, device: 86 },
        { user: CUSTOMER_USER, device: 3 },
    ];
    const refused = `${OWN_USER}:78@s.whatsapp.net`;
    const key = `send-probe-${now()}`;
    const stamp = now();
    const row = { id: Number(run('INSERT INTO wa_sessions ("key", label, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)', [key, key, 'disconnected', stamp, stamp]).lastInsertRowid), key, label: key };
    const seen = [];
    let options;
    const error = badRequest();
    const session = new Session(row, { isBotMessage: () => true, flushPending: async () => {}, recoverIncoming: async () => {} }, {
        fetchVersion: async () => ({ version: [2, 3000, 1] }),
        authState: async () => ({ state: { creds: { me: { id: OWN_ID, lid: OWN_LID } }, keys: { get: async () => ({}), set: async () => {} } }, saveCreds: async () => {}, clear: async () => {} }),
        makeSocket: (value) => {
            options = value;

            return {
                ev: new EventEmitter(), ws: new EventEmitter(),
                user: { id: OWN_ID, lid: OWN_LID },
                signalRepository: { decryptMessage: async () => Buffer.from('simulation') },
                sendPresenceUpdate: async () => {},
                end() {},
                sendMessage: async () => { throw error; },
                getUSyncDevices: async (jids, useCache, ignoreZeroDevices) => {
                    seen.push({ jids, useCache, ignoreZeroDevices });
                    for (const [user, list] of Object.entries(devicesOf(devices))) options.userDevicesCache.set(user, list);

                    return devices.filter((device) => jids.some((jid) => userOf(jid) === device.user));
                },
                assertSessions: async ([jid], force) => {
                    assert.equal(force, false, 'each device is asked on its own without forcing a refetch');
                    if (jid === refused) throw badRequest();
                },
            };
        },
    });
    t.after(() => session.stop());
    const lines = collector();
    session.log.warn = (first, second) => lines.log.warn(first, second);
    session.log.info = (first, second) => lines.log.info(first, second);
    await session.start();
    session.socket.ev.emit('connection.update', { connection: 'open' });
    await new Promise(setImmediate);
    const previous = config.bot.typingMs;
    config.bot.typingMs = 0;
    t.after(() => { config.bot.typingMs = previous; });

    let caught;
    await assert.rejects(session.send(CUSTOMER, { type: 'text', text: 'siap kak' }, 'probe-send-1'), (thrown) => { caught = thrown; return true; });
    assert.equal(caught, error, 'the original send error is rethrown unchanged');
    await session.sendProbe.last;

    assert.deepEqual(seen, [{ jids: [OWN_ID, CUSTOMER], useCache: false, ignoreZeroDevices: true }]);
    const [probe] = lines.of('pemeriksaan perangkat saat pengiriman gagal');
    assert.ok(probe, 'one probe line is written');
    assert.equal(probe.level, 'warn');
    assert.equal(probe.fields.penerima, CUSTOMER_USER);
    assert.equal(probe.fields.jenisAlamat, 'pn');
    assert.deepEqual(probe.fields.ringkasan, { ok: 3, gagal: 1 });
    assert.equal(probe.fields.catatan, undefined);
    const refusedDevice = probe.fields.perangkat.find((device) => device.nomorPerangkat === 78);
    assert.deepEqual(refusedDevice, { milik: 'toko', nomorPerangkat: 78, jenisAlamat: 'pn', hasil: 'bad-request', hasilLid: 'ok' });
    assert.deepEqual(probe.fields.perangkat.filter((device) => device.hasil === 'ok').map((device) => device.nomorPerangkat).sort(), [3, 80, 86]);
    assert.equal(probe.fields.perangkat.find((device) => device.nomorPerangkat === 3).milik, 'penerima');
    assert.doesNotMatch(JSON.stringify(probe.fields.perangkat), /628999999999|628111111111/, 'no full number is written for a device');

    const storeDevices = options.userDevicesCache.get(OWN_USER).map((device) => device.device);
    assert.deepEqual(storeDevices, [80, 86], 'the refused store device is dropped from the cache, the other devices stay');
    assert.deepEqual(options.userDevicesCache.get(CUSTOMER_USER).map((device) => device.device), [3], 'the customer device stays');

    const [dropped] = lines.of('perangkat toko dilewati karena server menolak kuncinya');
    assert.ok(dropped, 'the dropped device is recorded');
    assert.equal(dropped.fields.nomorPerangkat, 78);
    assert.equal(dropped.fields.penerima, CUSTOMER_USER);
    assert.equal(dropped.fields.alasan, undefined, 'the entry was really removed from the cache');

    const nextList = await session.socket.getUSyncDevices([OWN_ID, CUSTOMER], false, true);
    assert.deepEqual(nextList.map((device) => device.device).sort(), [3, 80, 86], 'the next send, which refreshes the device list, no longer asks the refused store device for a key');
    assert.deepEqual(options.userDevicesCache.get(OWN_USER).map((device) => device.device), [78, 80, 86], 'the refreshed list itself is not rewritten, only the skipped device is filtered out');

    await assert.rejects(session.send(CUSTOMER, { type: 'text', text: 'siap kak' }, 'probe-send-2'));
    await session.sendProbe.last;
    assert.equal(lines.of('pemeriksaan perangkat saat pengiriman gagal').length, 1, 'the same chat is not probed twice within ten minutes');
});

test('the probe runs at most once per chat in ten minutes', async () => {
    const cache = fakeCache();
    const devices = [{ user: OWN_USER, device: 78 }, { user: CUSTOMER_USER, device: 3 }];
    const socket = fakeSocket({ devices, cache, refuse: (jid) => (jid.startsWith(`${OWN_USER}:78`) ? badRequest() : null) });
    const lines = collector();
    let at = 1_800_000_000_000;
    const probe = new SendDeviceProbe({ log: lines.log, clock: () => at, cache: () => cache, isConnected: () => true });

    await probe.noteFailure(socket, CUSTOMER, badRequest());
    assert.equal(lines.of('pemeriksaan perangkat saat pengiriman gagal').length, 1);

    at += 9 * 60000;
    assert.equal(probe.noteFailure(socket, CUSTOMER, badRequest()), null);
    assert.equal(lines.of('pemeriksaan perangkat saat pengiriman gagal').length, 1, 'a second failure nine minutes later is not probed');

    at += 2 * 60000;
    await probe.noteFailure(socket, CUSTOMER, badRequest());
    assert.equal(lines.of('pemeriksaan perangkat saat pengiriman gagal').length, 2, 'after ten minutes the chat is probed again');
});

test('the probe never throws when the device list fails, and it changes nothing', async () => {
    const cache = fakeCache();
    cache.set(OWN_USER, [{ user: OWN_USER, device: 78 }]);
    const lines = collector();
    const probe = new SendDeviceProbe({ log: lines.log, clock: () => Date.now(), cache: () => cache, isConnected: () => true });
    const socket = { user: { id: OWN_ID, lid: OWN_LID }, ws: { readyState: 1 }, getUSyncDevices: async () => { throw new Error('usync ditolak'); }, assertSessions: async () => {} };

    await assert.doesNotReject(probe.noteFailure(socket, CUSTOMER, badRequest()));
    const [line] = lines.of('pemeriksaan perangkat saat pengiriman gagal');
    assert.ok(line);
    assert.deepEqual(line.fields.perangkat, []);
    assert.deepEqual(line.fields.ringkasan, { ok: 0, gagal: 0 });
    assert.match(line.fields.catatan, /daftar perangkat gagal: usync ditolak/);
    assert.deepEqual(cache.get(OWN_USER).map((device) => device.device), [78], 'the cache is untouched');
});

test('a disconnected socket is never probed and never throws', async () => {
    const cache = fakeCache();
    let calls = 0;
    let renewed = 0;
    const lines = collector();
    const probe = new SendDeviceProbe({ log: lines.log, clock: () => Date.now(), cache: () => cache, isConnected: () => calls++ === 0 });
    const socket = {
        user: { id: OWN_ID, lid: OWN_LID },
        ws: { readyState: 1 },
        getUSyncDevices: async () => [{ user: OWN_USER, device: 78 }],
        assertSessions: async () => { renewed++; },
    };

    await assert.doesNotReject(probe.noteFailure(socket, CUSTOMER, badRequest()));
    const [line] = lines.of('pemeriksaan perangkat saat pengiriman gagal');
    assert.equal(line.fields.catatan, 'socket tidak tersambung');
    assert.equal(renewed, 0, 'no device key is asked of a socket that went away');

    const offline = new SendDeviceProbe({ log: lines.log, clock: () => Date.now(), cache: () => cache, isConnected: () => false });
    assert.equal(offline.noteFailure(socket, CUSTOMER, badRequest()), null);
    assert.equal(lines.of('pemeriksaan perangkat saat pengiriman gagal').length, 1, 'an already disconnected socket writes no line');
});

test('a refused phone address is asked again through the LID address, and device zero is checked for both', async () => {
    const cache = fakeCache();
    const other = '6281319504998@s.whatsapp.net';
    const otherUser = userOf(other);
    rememberLid('168814411010209@lid', other);
    const devices = [{ user: OWN_USER, device: 78 }, { user: otherUser, device: 76 }];
    const socket = fakeSocket({ devices, cache, refuse: (jid) => (jid.includes(':') && jid.endsWith('@s.whatsapp.net') ? badRequest() : null) });
    const lines = collector();
    const probe = new SendDeviceProbe({ log: lines.log, clock: () => Date.now(), cache: () => cache, isConnected: () => true });

    await probe.noteFailure(socket, other, badRequest());
    const [line] = lines.of('pemeriksaan perangkat saat pengiriman gagal');
    assert.deepEqual(line.fields.ringkasan, { ok: 0, gagal: 2 });
    assert.deepEqual(
        line.fields.perangkat.map((device) => [device.milik, device.nomorPerangkat, device.hasil, device.hasilLid]),
        [['toko', 78, 'bad-request', 'ok'], ['penerima', 76, 'bad-request', 'ok']],
        'each refused phone device is asked again through its LID address',
    );
    assert.deepEqual(
        line.fields.perangkatNol.map((device) => [device.milik, device.nomorPerangkat, device.jenisAlamat, device.hasil, device.hasilLid]),
        [['toko', 0, 'pn', 'ok', 'ok'], ['penerima', 0, 'pn', 'ok', 'ok']],
        'device zero, the phone itself, is asked for both addresses without a device number',
    );
    assert.doesNotMatch(JSON.stringify([line.fields.perangkat, line.fields.perangkatNol]), /628999999999|6281319504998|168814411010209/, 'no full number is written for a device');
    assert.deepEqual(cache.get(OWN_USER), [], 'the store device refused on the phone address is still dropped for this connection');
    const [skipped] = lines.of('perangkat penerima dilewati karena server menolak kuncinya (1 dari 1)');
    assert.ok(skipped, 'the refused customer device is skipped for this connection');
    assert.equal(skipped.level, 'info');
    assert.deepEqual(skipped.fields.nomorPerangkat, [76]);
    assert.equal(skipped.fields.n, 1);
    assert.equal(skipped.fields.m, 1);
});

test('a refused phone address with no known LID is recorded as such', async () => {
    const cache = fakeCache();
    const other = '6281319504999@s.whatsapp.net';
    const devices = [{ user: OWN_USER, device: 78 }, { user: userOf(other), device: 5 }];
    const socket = fakeSocket({ devices, cache, refuse: (jid) => (jid.endsWith('@s.whatsapp.net') ? badRequest() : null) });
    const lines = collector();
    const probe = new SendDeviceProbe({ log: lines.log, clock: () => Date.now(), cache: () => cache, isConnected: () => true });

    await probe.noteFailure(socket, other, badRequest());
    const [line] = lines.of('pemeriksaan perangkat saat pengiriman gagal');
    assert.equal(line.fields.perangkatNol.find((device) => device.milik === 'penerima').hasilLid, 'tidak ada LID');
    assert.equal(line.fields.perangkatNol.find((device) => device.milik === 'penerima').hasil, 'bad-request', 'the phone itself was refused too');
    assert.equal(line.fields.perangkat.find((device) => device.milik === 'toko').hasilLid, 'ok', 'the store LID is still known');
});

test('a refused customer device is only recorded, and the cache stays as it was', async () => {
    const cache = fakeCache();
    const devices = [{ user: OWN_USER, device: 78 }, { user: CUSTOMER_USER, device: 3 }];
    const socket = fakeSocket({ devices, cache, refuse: (jid) => (jid.startsWith(`${CUSTOMER_USER}:3`) ? badRequest() : null) });
    const lines = collector();
    const probe = new SendDeviceProbe({ log: lines.log, clock: () => Date.now(), cache: () => cache, isConnected: () => true });

    await probe.noteFailure(socket, CUSTOMER, badRequest());
    const [line] = lines.of('pemeriksaan perangkat saat pengiriman gagal');
    assert.deepEqual(line.fields.perangkat.find((device) => device.nomorPerangkat === 3), { milik: 'penerima', nomorPerangkat: 3, jenisAlamat: 'pn', hasil: 'bad-request', hasilLid: 'tidak ada LID' });
    assert.deepEqual(line.fields.ringkasan, { ok: 1, gagal: 1 });
    assert.deepEqual(cache.get(CUSTOMER_USER).map((device) => device.device), [3], 'a customer device is never dropped');
    assert.deepEqual(cache.get(OWN_USER).map((device) => device.device), [78], 'store devices are left alone');
    assert.equal(lines.of('perangkat toko dilewati karena server menolak kuncinya').length, 0);
    assert.equal(lines.of('perangkat penerima dilewati karena server menolak kuncinya (1 dari 1)').length, 1, 'the refused customer device is skipped, so the phone itself still receives the reply');
});

test('no customer device is skipped when every path to the customer was refused', async () => {
    const cache = fakeCache();
    const other = '6281319504997@s.whatsapp.net';
    const devices = [{ user: OWN_USER, device: 78 }, { user: userOf(other), device: 3 }];
    const socket = fakeSocket({ devices, cache, refuse: () => badRequest() });
    const lines = collector();
    const probe = new SendDeviceProbe({ log: lines.log, clock: () => Date.now(), cache: () => cache, isConnected: () => true });

    await probe.noteFailure(socket, other, badRequest());
    assert.equal(lines.of('perangkat penerima dilewati karena server menolak kuncinya (1 dari 1)').length, 0, 'skipping the only path would send the reply to nobody');
    assert.deepEqual(cache.get(userOf(other)).map((device) => device.device), [3], 'the customer device stays in the cache');
});

test('a send failure that is not a refused encrypt request starts no probe', async () => {
    const lines = collector();
    let asked = 0;
    const probe = new SendDeviceProbe({ log: lines.log, clock: () => Date.now(), cache: () => fakeCache(), isConnected: () => true });
    const socket = { user: { id: OWN_ID, lid: OWN_LID }, ws: { readyState: 1 }, getUSyncDevices: async () => { asked++; return []; }, assertSessions: async () => { asked++; } };

    assert.equal(badRequestOfSessions(new Error('Connection Closed')), false);
    assert.equal(badRequestOfSessions(badRequest(false)), false, 'bad-request without a sessions stack and without a send operation');
    assert.equal(badRequestOfSessions(badRequest()), true);
    assert.equal(badRequestOfSessions(Object.assign(badRequest(false), { operasi: { kirim: 'pesan' } })), true);

    assert.equal(probe.noteFailure(socket, CUSTOMER, new Error('Connection Closed')), null);
    assert.equal(probe.noteFailure(socket, '123456-987654@g.us', badRequest()), null, 'a group is never probed');
    await probe.noteFailure(socket, CUSTOMER, badRequest(false));
    assert.equal(asked, 0);
    assert.equal(lines.lines.length, 0);
});

test('a socket without getUSyncDevices is reported and the probe stops', async () => {
    const lines = collector();
    const probe = new SendDeviceProbe({ log: lines.log, clock: () => Date.now(), cache: () => fakeCache(), isConnected: () => true });

    await assert.doesNotReject(probe.noteFailure({ user: { id: OWN_ID, lid: OWN_LID }, ws: { readyState: 1 } }, CUSTOMER, badRequest()));
    const [line] = lines.of('pemeriksaan perangkat saat pengiriman gagal');
    assert.equal(line.fields.catatan, 'getUSyncDevices tidak tersedia');
    assert.deepEqual(line.fields.perangkat, []);
});

test('a new connection asks the refused store device again, because the skip lives only for one socket', async () => {
    const devices = [{ user: OWN_USER, device: 78 }];
    const lines = collector();
    const probe = new SendDeviceProbe({ log: lines.log, clock: () => Date.now(), cache: () => fakeCache(), isConnected: () => true });
    const make = () => ({
        user: { id: OWN_ID, lid: OWN_LID },
        ws: { readyState: 1 },
        getUSyncDevices: async () => devices,
        assertSessions: async ([jid]) => { if (jid.startsWith(`${OWN_USER}:78`)) throw badRequest(); },
    });
    const first = make();
    assert.equal(probe.install(first), true);
    assert.equal(probe.install(first), false, 'one socket is wrapped once');
    await probe.noteFailure(first, CUSTOMER, badRequest());
    await probe.last;
    assert.deepEqual(await first.getUSyncDevices([OWN_ID, CUSTOMER], false, true), [], 'the refused device is filtered out on that socket');

    const second = make();
    probe.install(second);
    assert.deepEqual(await second.getUSyncDevices([OWN_ID, CUSTOMER], false, true), devices, 'a reconnect tries the device again');
});
