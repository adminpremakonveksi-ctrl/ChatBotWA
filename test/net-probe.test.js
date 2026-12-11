import './setup.js';

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';

import { Bot } from '../src/bot/bot.js';
import { config } from '../src/config.js';
import { now, run } from '../src/db.js';
import {
    CLOCK_SKEW_SECONDS,
    NO_CUSTOMER_MS,
    NO_FRAME_MS,
    checkSilence,
    networkHourly,
    networkStatus,
    networkTick,
    probeNetwork,
    readAdapters,
    resetNetworkState,
    resetProbeDependencies,
    setProbeDependencies,
} from '../src/net-probe.js';
import { Session } from '../src/session.js';

const BASE = Date.parse('2026-12-08T03:00:00Z');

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

const find = (log, level, text) => log.entries.find((entry) => entry[0] === level && (typeof entry[2] === 'string' ? entry[2].includes(text) : false));

const shopClock = (at) => new Intl.DateTimeFormat('id-ID', { timeZone: config.bot.timezone, hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(new Date(at)).replace(/:/g, '.');

const failing = (code, name = 'target') => Object.assign(new Error(`${code} ${name}`), { code });

function healthyDependencies(clock, overrides = {}) {
    return {
        now: () => clock.now,
        resolve: async () => {
            clock.now += 4;

            return ['1.2.3.4'];
        },
        tcp: async () => {
            clock.now += 6;
        },
        https: async () => {
            clock.now += 8;

            return { status: 200, date: new Date(BASE).toUTCString() };
        },
        lag: async () => 12,
        memory: () => 512,
        ...overrides,
    };
}

test.afterEach(() => {
    resetProbeDependencies();
    resetNetworkState();
});

test('internet going down and coming back writes one line per change, with the duration and the real DNS code', async () => {
    resetNetworkState();
    const log = capture();
    const clock = { now: BASE };
    let online = true;
    setProbeDependencies(healthyDependencies(clock, {
        resolve: async (name) => {
            if (!online) throw failing(name === 'ollama.com' ? 'EAI_AGAIN' : 'ENOTFOUND', name);
            clock.now += 4;

            return ['1.2.3.4'];
        },
        tcp: async () => {
            if (!online) throw failing('ETIMEDOUT', 'g.whatsapp.net:443');
            clock.now += 6;
        },
        https: async () => {
            if (!online) throw failing('ENOTFOUND', 'web.whatsapp.com');
            clock.now += 8;

            return { status: 200, date: new Date(BASE).toUTCString() };
        },
    }));

    await probeNetwork({ log });
    assert.equal(log.entries.filter((entry) => entry[2] === 'internet: ada').length, 1);

    clock.now += 60000;
    online = false;
    await probeNetwork({ log });
    const down = log.entries.find((entry) => entry[0] === 'warn');
    assert.ok(down, 'going offline is a warning');
    assert.match(down[2], /^internet: ada -> tidak ada sejak \d{2}\.\d{2}\.\d{2}, yang gagal: /);
    assert.match(down[2], /ollama\.com \(EAI_AGAIN\)/, 'the errno is written exactly as the resolver returned it');
    assert.match(down[2], /web\.whatsapp\.com \(ENOTFOUND\)/);
    assert.equal((down[2].match(/web\.whatsapp\.com/g) ?? []).length, 1, 'a host that fails twice is named once');
    assert.equal(down[1].quiet, true);
    assert.equal(down[1].internet, 'tidak ada');

    clock.now += 90000;
    online = true;
    await probeNetwork({ log });
    const up = log.entries.filter((entry) => entry[0] === 'info').find((entry) => /^internet pulih setelah \d+ detik$/.test(entry[2]));
    assert.ok(up, 'coming back is its own line');
    assert.equal(up[2], 'internet pulih setelah 90 detik');
    assert.equal(up[1].pulihSetelahDetik, 90);

    await probeNetwork({ log });
    assert.equal(log.entries.filter((entry) => /^internet: ada$|^internet pulih/.test(entry[2])).length, 2, 'nothing is written while the state stays the same');
});

test('a check that hangs is cut at the deadline while the other checks still answer', async () => {
    resetNetworkState();
    const log = capture();
    setProbeDependencies({
        now: () => Date.now(),
        resolve: (name) => (name === 'g.whatsapp.net' ? new Promise(() => {}) : Promise.resolve(['1.2.3.4'])),
        tcp: async () => {},
        https: async () => ({ status: 204, date: new Date().toUTCString() }),
        lag: async () => 2,
        memory: () => 256,
    });

    const started = Date.now();
    const snapshot = await probeNetwork({ log, timeoutMs: 60 });

    assert.ok(Date.now() - started < 2000, 'one hanging check does not hold the probe open');
    assert.equal(snapshot.dns['g.whatsapp.net'].ok, false);
    assert.equal(snapshot.dns['g.whatsapp.net'].code, 'ETIMEDOUT');
    assert.equal(snapshot.dns['web.whatsapp.com'].ok, true);
    assert.equal(snapshot.dns['ollama.com'].ok, true);
    assert.equal(snapshot.tcp.ok, true);
    assert.equal(snapshot.https['https://web.whatsapp.com/'].status, 204);
    assert.equal(snapshot.internet, true);
});

test('a clock that is 90 seconds off is warned about once, with the number of seconds', async () => {
    resetNetworkState();
    const log = capture();
    const clock = { now: BASE };
    setProbeDependencies(healthyDependencies(clock, {
        https: async () => ({ status: 200, date: new Date(BASE - 90000).toUTCString() }),
    }));

    const snapshot = await probeNetwork({ log });
    assert.equal(snapshot.skewSeconds, 90);
    const warn = find(log, 'warn', 'jam komputer salah');
    assert.ok(warn);
    assert.equal(warn[2], 'jam komputer salah 90 detik');
    assert.equal(warn[1].selisihDetik, 90);
    assert.ok(CLOCK_SKEW_SECONDS < 90);

    await probeNetwork({ log });
    assert.equal(log.entries.filter((entry) => /jam komputer salah/.test(entry[2])).length, 1, 'one warning per wrong-clock episode');
    assert.equal(networkStatus().clock.text, 'jam komputer salah 90 detik');
    assert.equal(networkStatus().kesimpulan, 'jam komputer salah 90 detik');

    clock.now = BASE + 60000;
    setProbeDependencies(healthyDependencies(clock, {
        https: async () => ({ status: 200, date: new Date(BASE + 60000).toUTCString() }),
    }));
    await probeNetwork({ log });
    const fixed = log.entries.find((entry) => entry[0] === 'info' && /^jam komputer kembali benar \(selisih \d+ detik\)$/.test(String(entry[2] ?? '')));
    assert.ok(fixed, 'the end of a wrong-clock episode is its own line');
    assert.equal(fixed[2], 'jam komputer kembali benar (selisih 0 detik)');
    assert.equal(networkStatus().clock.text, 'jam komputer benar');
});

test('a WhatsApp close runs one network check and writes the result right next to the close line', async () => {
    resetNetworkState();
    const clock = { now: BASE };
    setProbeDependencies(healthyDependencies(clock));
    const bot = new Bot({ isActive: () => true, debounceMs: 0, chat: async () => ({ actions: [], patch: { step: 'chat' } }) });
    const stamp = now();
    const id = Number(run('INSERT INTO wa_sessions ("key", label, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)', ['putus-jaringan', 'putus-jaringan', 'disconnected', stamp, stamp]).lastInsertRowid);
    const ev = new EventEmitter();
    const socket = {
        ev,
        ws: new EventEmitter(),
        user: { id: '628999999999:78@s.whatsapp.net' },
        signalRepository: { decryptMessage: async () => Buffer.from('simulation') },
        sendPresenceUpdate: async () => {},
        end() {},
    };
    const session = new Session({ id, key: 'putus-jaringan', label: 'putus-jaringan' }, bot, {
        fetchVersion: async () => ({ version: [2, 3000, 1] }),
        authState: async () => ({ state: { creds: {}, keys: { get: async () => ({}), set: async () => {} } }, saveCreds: async () => {}, clear: async () => {} }),
        makeSocket: () => socket,
    });
    const log = capture();
    session.log = log;

    try {
        clearTimeout(session.reconnectTimer);
        await session.start();
        await new Promise(setImmediate);
        ev.emit('connection.update', { connection: 'open' });
        for (let i = 0; i < 200 && session.state !== 'connected'; i++) await new Promise(setImmediate);
        assert.equal(session.state, 'connected');

        ev.emit('connection.update', { connection: 'close', lastDisconnect: { error: { message: 'Stream Errored (ack)', output: { statusCode: 428 } } } });
        for (let i = 0; i < 400 && !(find(log, 'warn', 'saat putus:') && find(log, 'info', 'menyambung ulang')); i++) await new Promise(setImmediate);
        clearTimeout(session.reconnectTimer);

        const line = find(log, 'warn', 'saat putus:');
        assert.ok(line, 'the disconnect carries the network state');
        assert.equal(
            line[2],
            'saat putus: internet ada, DNS web.whatsapp.com ok, g.whatsapp.net ok, ollama.com ok, g.whatsapp.net:443 terjangkau, kode putus WhatsApp 428',
        );
        assert.equal(line[1].kodePutus, 428);

        const retry = find(log, 'info', 'menyambung ulang');
        assert.ok(retry);
        assert.equal(typeof retry[1].jaringan, 'string');
        assert.equal(retry[1].jaringan, 'belum diperiksa', 'the reconnect line never waits for the network check');

        for (let i = 0; i < 400 && !find(log, 'info', 'hasil pemeriksaan jaringan saat putus'); i++) await new Promise(setImmediate);
        const after = find(log, 'info', 'hasil pemeriksaan jaringan saat putus');
        assert.ok(after, 'the fresh result follows in its own line');
        assert.match(after[2], /internet normal/);
    } finally {
        clearTimeout(session.reconnectTimer);
        await session.stop();
    }
});

test('the hourly line carries the network fields and one plain conclusion', async () => {
    resetNetworkState();
    const log = capture();
    const clock = { now: BASE };
    let online = true;
    setProbeDependencies(healthyDependencies(clock, {
        resolve: async () => {
            if (!online) throw failing('EAI_AGAIN', 'dns');
            clock.now += 4;

            return ['1.2.3.4'];
        },
        tcp: async () => {
            if (!online) throw failing('ETIMEDOUT', 'tcp');
            clock.now += 6;
        },
        https: async () => {
            if (!online) throw failing('ENOTFOUND', 'https');
            clock.now += 8;

            return { status: 200, date: new Date(BASE).toUTCString() };
        },
    }));

    await probeNetwork({ log });
    online = false;
    await probeNetwork({ log });
    online = true;
    await probeNetwork({ log });
    online = false;
    await probeNetwork({ log });
    online = true;
    await probeNetwork({ log });

    const summary = networkHourly({ log });
    const line = log.entries.find((entry) => typeof entry[2] === 'string' && entry[2].startsWith('kesimpulan jaringan: '));
    assert.ok(line);
    assert.equal(line[0], 'info');
    assert.equal(line[2], 'kesimpulan jaringan: internet putus-putus (2 kali)');
    assert.equal(summary.pemeriksaan, 5);
    assert.equal(summary.internetPutus, 2);
    assert.ok(summary.gagal['web.whatsapp.com'] >= 2, 'failed checks are counted per target');
    assert.ok(summary.gagal['g.whatsapp.net:443'] >= 2);
    assert.equal(typeof summary.responsMedianMs, 'number');
    assert.ok(summary.responsTerburukMs > 0);
    assert.equal(summary.selisihJamDetik, 0);
    assert.equal(summary.lagTerburukMs, 12);
    assert.equal(summary.memoriBebasTerendahMb, 512);
    assert.equal(summary.kesimpulan, 'internet putus-putus (2 kali)');
    assert.equal(line[1].kesimpulan, 'internet putus-putus (2 kali)');
});

test('the Windows adapter info is read once, and a failure says so instead of falling over', async () => {
    const okExec = (command, args, options, callback) => callback(null, JSON.stringify([
        { nama: 'Wi-Fi', status: 'Up', jenis: 'wifi', gateway: true, dns: ['192.168.1.1', '1.1.1.1'], sinyal: '80%' },
        { nama: 'Ethernet', status: 'Disconnected', jenis: 'kabel', gateway: false, dns: [], sinyal: null },
    ]));
    const adapters = await readAdapters({ exec: okExec, platform: 'win32' });
    assert.equal(adapters.ok, true);
    assert.deepEqual(adapters.items[0], { name: 'Wi-Fi', status: 'Up', type: 'wifi', gateway: true, dns: ['192.168.1.1', '1.1.1.1'], signal: '80%' });
    assert.equal(adapters.items[1].type, 'kabel');

    const failed = await readAdapters({ exec: (command, args, options, callback) => callback(Object.assign(new Error('boom'), { code: 'ENOENT' })), platform: 'win32' });
    assert.equal(failed.ok, false);
    assert.equal(failed.code, 'ENOENT');

    const other = await readAdapters({ platform: 'linux' });
    assert.equal(other.ok, false);
    assert.equal(other.code, 'bukan Windows');

    resetNetworkState();
    const log = capture();
    const clock = { now: BASE };
    setProbeDependencies(healthyDependencies(clock));
    await networkTick({ log, adapters: { ok: false, code: 'ENOENT', items: [] } });
    assert.ok(find(log, 'info', 'info adaptor tidak tersedia: ENOENT'));
});

const SILENCE_LINE = /^tersambung tetapi tidak ada pesan masuk sejak \d{2}\.\d{2}\.\d{2}$/;
const silenceLines = (log) => log.entries.filter((entry) => SILENCE_LINE.test(entry[2] ?? ''));

test('silence is one warning per episode, carrying the evidence of both the frames and the customer messages', async () => {
    resetNetworkState();
    const log = capture();
    const clock = { now: BASE };
    setProbeDependencies(healthyDependencies(clock));
    const force = config.bot.forceMode;
    config.bot.forceMode = 'always';
    try {
        const health = {
            key: 'utama',
            connected: true,
            startedAt: BASE - 10 * 60000,
            lastNodeAt: BASE - 4 * 60000,
            lastMessageNodeAt: BASE - 4 * 60000,
            lastCustomerAt: new Date(BASE - 5 * 60000).toISOString(),
            nodes: { message: 1, receipt: 4 },
        };
        const session = { key: 'utama', healthState: () => health, log };

        checkSilence([session], log);
        const frame = silenceLines(log)[0];
        assert.ok(frame);
        assert.equal(frame[2], `tersambung tetapi tidak ada pesan masuk sejak ${shopClock(BASE - 4 * 60000)}`);
        assert.equal(frame[1].sumberDiam, 'frame');
        assert.equal(frame[1].quiet, true);
        assert.equal(frame[1].node.receipt, 4, 'the frame evidence is in the same line');
        assert.equal(frame[1].pesanPelangganTerakhir, health.lastCustomerAt, 'and so is the last customer message');
        assert.equal(frame[1].menitDiam, 4);
        assert.ok(frame[1].jaringan);

        checkSilence([session], log);
        assert.equal(silenceLines(log).length, 1, 'one warning per episode');

        health.lastNodeAt = BASE;
        health.lastMessageNodeAt = BASE;
        checkSilence([session], log);
        assert.equal(silenceLines(log).length, 1, 'a fresh frame ends the episode');

        health.lastNodeAt = BASE;
        health.lastMessageNodeAt = BASE;
        health.connectedAt = BASE - 2 * 3600000;
        health.startedAt = BASE - 2 * 3600000;
        health.lastCustomerAt = new Date(BASE - NO_CUSTOMER_MS - 60000).toISOString();
        checkSilence([session], log);
        const customer = silenceLines(log).at(-1);
        assert.equal(customer[1].sumberDiam, 'pesan pelanggan');
        assert.equal(customer[1].menitDiam, 61);
        assert.equal(customer[1].pesanPelangganTerakhir, health.lastCustomerAt);
        assert.equal(silenceLines(log).length, 2, 'the customer silence of the same session is still one line, not a second warning beside the frame one');

        health.lastNodeAt = BASE - 3 * 3600000;
        health.lastMessageNodeAt = BASE - 3 * 3600000;
        clock.now = BASE + NO_CUSTOMER_MS;
        checkSilence([session], log);
        const both = silenceLines(log).at(-1);
        assert.equal(both[1].sumberDiam, 'frame, pesan pelanggan', 'one line carries the evidence of both checks');
        assert.equal(both[1].sejak, new Date(BASE - 2 * 3600000).toISOString(), 'the earliest of the two silences inside this connection is the start');
        assert.equal(silenceLines(log).length, 3);

        const fresh = clock.now;
        health.lastNodeAt = fresh;
        health.lastMessageNodeAt = fresh;
        health.lastCustomerAt = new Date(fresh).toISOString();
        checkSilence([session], log);
        assert.equal(silenceLines(log).length, 3, 'fresh data ends the episode without another warning');

        health.connected = false;
        checkSilence([session], log);
        health.connected = true;
        health.lastNodeAt = fresh - NO_FRAME_MS - 1000;
        health.lastMessageNodeAt = fresh - NO_FRAME_MS - 1000;
        health.lastCustomerAt = new Date(fresh).toISOString();
        checkSilence([session], log);
        assert.equal(silenceLines(log).length, 4, 'a disconnected session forgets its episode');

        health.connectedAt = fresh - 1000;
        health.lastNodeAt = fresh - 2 * 3600000;
        health.lastMessageNodeAt = fresh - 2 * 3600000;
        checkSilence([session], log);
        assert.equal(silenceLines(log).length, 4, 'a just-reconnected socket counts its silence from the connection, not from the frames of before the outage');

        clock.now = fresh + NO_FRAME_MS;
        checkSilence([session], log);
        assert.equal(silenceLines(log).at(-1)[1].menitDiam, 3);
    } finally {
        config.bot.forceMode = force;
    }
});

const openSession = async (key, extra = {}) => {
    const bot = new Bot({ isActive: () => true, debounceMs: 0, chat: async () => ({ actions: [], patch: { step: 'chat' } }) });
    const stamp = now();
    const id = Number(run('INSERT INTO wa_sessions ("key", label, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)', [key, key, 'disconnected', stamp, stamp]).lastInsertRowid);
    const ev = new EventEmitter();
    const socket = {
        ev,
        ws: new EventEmitter(),
        user: { id: '628999999999:78@s.whatsapp.net' },
        signalRepository: { decryptMessage: async () => Buffer.from('simulation') },
        sendPresenceUpdate: async () => {},
        end() {},
    };
    const session = new Session({ id, key, label: key }, bot, {
        fetchVersion: async () => ({ version: [2, 3000, 1] }),
        authState: async () => ({ state: { creds: {}, keys: { get: async () => ({}), set: async () => {} } }, saveCreds: async () => {}, clear: async () => {} }),
        makeSocket: () => socket,
        ...extra,
    });
    const log = capture();
    session.log = log;
    clearTimeout(session.reconnectTimer);
    await session.start();
    await new Promise(setImmediate);
    ev.emit('connection.update', { connection: 'open' });
    for (let i = 0; i < 200 && session.state !== 'connected'; i++) await new Promise(setImmediate);

    return { session, ev, log };
};

const closeEvent = (ev) => ev.emit('connection.update', { connection: 'close', lastDisconnect: { error: { message: 'Stream Errored (ack)', output: { statusCode: 428 } } } });

test('the reconnect line is written at once and the network result follows in its own line', async () => {
    resetNetworkState();
    const clock = { now: BASE };
    setProbeDependencies(healthyDependencies(clock));
    let release = null;
    let asked = 0;
    const { session, ev, log } = await openSession('putus-cepat', {
        probeOnDisconnect: () => {
            asked++;

            return new Promise((resolve) => { release = resolve; });
        },
    });
    try {
        closeEvent(ev);
        for (let i = 0; i < 400 && !find(log, 'info', 'menyambung ulang'); i++) await new Promise(setImmediate);
        clearTimeout(session.reconnectTimer);

        assert.equal(asked, 1, 'the injected checker is the one that runs');
        assert.ok(find(log, 'info', 'menyambung ulang'), 'the reconnect line never waits for the network check');
        assert.equal(log.entries.filter((entry) => /hasil pemeriksaan jaringan saat putus/.test(entry[2] ?? '')).length, 0, 'the result comes later, not inside the reconnect line');

        release({ internet: true, whatsapp: true, ai: true, dns: {}, tcp: { ok: true }, https: {}, skewSeconds: 0 });
        for (let i = 0; i < 400 && !find(log, 'info', 'hasil pemeriksaan jaringan saat putus'); i++) await new Promise(setImmediate);
        const result = find(log, 'info', 'hasil pemeriksaan jaringan saat putus');
        assert.ok(result, 'the result is a separate line');
        assert.equal(result[1].statusCode, 428);
        assert.match(result[2], /^hasil pemeriksaan jaringan saat putus: /);
    } finally {
        clearTimeout(session.reconnectTimer);
        await session.stop();
    }
});

test('a network checker that throws cannot stop the bot or reach the real internet', async () => {
    resetNetworkState();
    const calls = { resolve: 0, tcp: 0, https: 0 };
    const boom = (name) => () => {
        calls[name]++;
        throw new Error(`jaringan nyata dipanggil: ${name}`);
    };
    setProbeDependencies({ now: () => Date.now(), resolve: boom('resolve'), tcp: boom('tcp'), https: boom('https'), lag: async () => 1, memory: () => 512 });
    const { session, ev, log } = await openSession('putus-palsu');
    try {
        closeEvent(ev);
        for (let i = 0; i < 400 && !find(log, 'info', 'menyambung ulang'); i++) await new Promise(setImmediate);
        for (let i = 0; i < 400 && !find(log, 'warn', 'saat putus:'); i++) await new Promise(setImmediate);
        clearTimeout(session.reconnectTimer);

        assert.ok(calls.resolve > 0 && calls.tcp > 0 && calls.https > 0, 'every check went through the injected checker');
        assert.ok(find(log, 'warn', 'saat putus:'), 'the result is still written, with the failures it found');
        assert.equal(session.state, 'disconnected');
        assert.ok(session.reconnectTimer, 'the bot keeps trying to reconnect');
    } finally {
        clearTimeout(session.reconnectTimer);
        await session.stop();
    }
});

test('no probe line carries a key, a token or customer text', async () => {
    resetNetworkState();
    const log = capture();
    const clock = { now: BASE };
    setProbeDependencies(healthyDependencies(clock));
    const health = {
        key: 'utama',
        connected: true,
        startedAt: BASE - 10 * 60000,
        lastNodeAt: BASE - 5 * 60000,
        lastMessageNodeAt: BASE - 5 * 60000,
        lastCustomerAt: new Date(BASE - 2 * 60000).toISOString(),
        nodes: { message: 3 },
    };

    await probeNetwork({ log });
    checkSilence([{ key: 'utama', healthState: () => health, log }], log);
    networkHourly({ log });
    await networkTick({ log, adapters: { ok: true, items: [{ name: 'Wi-Fi', status: 'Up', type: 'wifi', gateway: true, dns: ['192.168.1.1'], signal: '80%' }] } });

    const text = JSON.stringify(log.entries);
    assert.ok(log.entries.length > 3);
    assert.ok(silenceLines(log).length === 1, 'the silence line is one of them');
    assert.doesNotMatch(text, /sk-[A-Za-z0-9]{8,}/);
    assert.doesNotMatch(text, /Bearer\s/);
    assert.doesNotMatch(text, /halo kak/);
    assert.doesNotMatch(text, /apiKey|api_key|OLLAMA_API_KEY/);
});

test('a PowerShell adapter read that is killed by the timeout says so instead of a clipped command line', async () => {
    const killed = await readAdapters({
        exec: (command, args, options, callback) => callback(Object.assign(new Error('Command failed: powershell.exe -NoProfile -NonInteractive -Command long'), { killed: true, signal: 'SIGTERM', code: null }), '', ''),
        platform: 'win32',
        timeoutMs: 30000,
    });
    assert.equal(killed.ok, false);
    assert.match(killed.code, /tidak selesai dalam 30 detik/);

    const failed = await readAdapters({
        exec: (command, args, options, callback) => callback(Object.assign(new Error('Command failed'), { code: 1 }), '', 'Get-NetAdapter : tidak dikenali\n  baris dua'),
        platform: 'win32',
    });
    assert.equal(failed.code, '1: Get-NetAdapter : tidak dikenali baris dua');
});

test('customer silence is measured from the last customer message, so a reconnect every fifty minutes cannot hide it (client, 2026-12-11)', () => {
    resetNetworkState();
    const log = capture();
    const clock = { now: BASE };
    setProbeDependencies(healthyDependencies(clock));
    const force = config.bot.forceMode;
    config.bot.forceMode = 'always';
    try {
        const health = {
            key: 'utama',
            connected: true,
            startedAt: BASE - 12 * 3600000,
            connectedAt: BASE - 5 * 60000,
            lastNodeAt: BASE,
            lastMessageNodeAt: BASE,
            lastCustomerAt: new Date(BASE - 3 * 3600000).toISOString(),
            nodes: { message: 9, receipt: 4 },
        };
        const session = { key: 'utama', healthState: () => health, log };

        checkSilence([session], log);
        const line = silenceLines(log)[0];
        assert.ok(line, 'three hours without a customer message is reported although the socket reconnected five minutes ago');
        assert.equal(line[1].sumberDiam, 'pesan pelanggan');
        assert.equal(line[1].menitDiam, 180);
    } finally {
        config.bot.forceMode = force;
    }
});

test('the silence warning carries the key store summary, numbers only, and survives a summary that throws', () => {
    resetNetworkState();
    const log = capture();
    const clock = { now: BASE };
    setProbeDependencies(healthyDependencies(clock));
    const force = config.bot.forceMode;
    config.bot.forceMode = 'always';
    try {
        const health = { key: 'utama', connected: true, startedAt: BASE - 12 * 3600000, connectedAt: BASE - 5 * 60000, lastNodeAt: BASE, lastMessageNodeAt: BASE, lastCustomerAt: new Date(BASE - 3 * 3600000).toISOString(), nodes: {} };
        const summary = { kunciSekaliPakaiTersimpan: 30, nomorKunciTerkecil: 101, nomorKunciTerbesar: 130, sesiTersimpan: 12 };
        const session = { key: 'utama', healthState: () => health, log, keySummary: () => summary };

        checkSilence([session], log);
        assert.deepEqual(silenceLines(log)[0][1].kunci, summary);

        resetNetworkState();
        const broken = { key: 'utama', healthState: () => health, log, keySummary: () => { throw Object.assign(new Error('x'), { code: 'SQLITE_BUSY' }); } };
        checkSilence([broken], log);
        assert.equal(silenceLines(log).at(-1)[1].kunci.tidakTerbaca, 'SQLITE_BUSY');
    } finally {
        config.bot.forceMode = force;
    }
});
