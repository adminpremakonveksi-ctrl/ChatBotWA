import './setup.js';

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test, { mock } from 'node:test';

import { Bot } from '../src/bot/bot.js';
import { config } from '../src/config.js';
import { getSetting, now, run } from '../src/db.js';
import { Session } from '../src/session.js';

const until = async (condition) => {
    for (let i = 0; i < 4000 && !condition(); i++) await new Promise((resolve) => setImmediate(resolve));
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

const clock = (at) => new Intl.DateTimeFormat('id-ID', { timeZone: config.bot.timezone, hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(new Date(at)).replace(/:/g, '.');

const customer = (id, at = Math.floor(Date.now() / 1000)) => ({
    key: { remoteJid: '628123400001@s.whatsapp.net', fromMe: false, id },
    message: { conversation: 'halo kak' },
    messageTimestamp: at,
});

function harness(key, socketExtra = {}) {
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
        ...socketExtra,
    };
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

const close = async (session, ev) => {
    ev.emit('connection.update', { connection: 'close', lastDisconnect: { error: { message: 'Stream Errored (ack)', output: { statusCode: 428 } } } });
    await until(() => session.state === 'disconnected');
    clearTimeout(session.reconnectTimer);
};

const silenceWarnings = (log) => log.entries.filter((entry) => entry[0] === 'warn' && /^tersambung tetapi tidak ada pesan masuk sejak \d{2}\.\d{2}\.\d{2}$/.test(entry[2]));

test('the hourly summary belongs to the session: reconnects inside the hour do not restart or drop it', async () => {
    const { session, ev, log } = harness('ringkas');
    mock.timers.enable({ apis: ['setInterval'] });
    try {
        await open(session, ev);
        for (let i = 0; i < 5; i++) {
            ev.emit('messages.upsert', { type: 'notify', messages: [customer(`HOUR-${i}`)] });
            await until(() => session.intake.customers === i + 1);
            await close(session, ev);
            await open(session, ev);
        }

        assert.equal(log.entries.filter((entry) => entry[2] === 'ringkasan pesan satu jam').length, 0, 'nothing before the hour is over');
        mock.timers.tick(3600000);
        const reports = log.entries.filter((entry) => entry[2] === 'ringkasan pesan satu jam');
        assert.equal(reports.length, 1);
        assert.equal(reports[0][1].events, 5, 'the counters of the whole hour survived the reconnects');
        assert.equal(reports[0][1].customers, 5);
        assert.equal(reports[0][1].putusSejam, 5);
        assert.equal(reports[0][1].keadaan, 'connected');
        assert.deepEqual(session.intake, { events: 0, notify: 0, append: 0, customers: 0, ownDevices: 0, waiting: 0 });
    } finally {
        mock.timers.reset();
        await session.stop();
    }
});

test('node frames are counted by tag, and the time of the last message node is kept where the dashboard can read it', async () => {
    run(`DELETE FROM settings WHERE "key" = 'incoming:last_node_at'`);
    const { session, ev, log, socket } = harness('node');
    mock.timers.enable({ apis: ['setInterval'] });
    try {
        await open(session, ev);
        const at = 1_800_000_000_000;
        session.now = () => at;
        socket.ws.emit('frame', Buffer.from([1, 2, 3]));
        socket.ws.emit('frame', { tag: 'message', attrs: { id: 'N1' } });
        socket.ws.emit('frame', { tag: 'receipt', attrs: {} });
        socket.ws.emit('frame', { tag: 'presence', attrs: {} });
        socket.ws.emit('frame', { tag: 'iq', attrs: {} });
        socket.ws.emit('frame', { tag: 'stream:error', attrs: {} });

        assert.deepEqual(session.nodes, { message: 1, receipt: 1, notification: 0, ack: 0, presence: 1, iq: 1, ib: 0, call: 0, chatstate: 0, lain: 1 });
        assert.equal(session.lastNodeAt, at);
        assert.equal(session.lastMessageNodeAt, at);
        assert.equal(getSetting('incoming:last_node_at'), new Date(at).toISOString().slice(0, 19).replace('T', ' '));

        session.now = () => at + 30000;
        socket.ws.emit('frame', { tag: 'message', attrs: { id: 'N2' } });
        assert.equal(getSetting('incoming:last_node_at'), new Date(at).toISOString().slice(0, 19).replace('T', ' '), 'a second message inside the same minute is not written again');

        session.now = () => at + 61000;
        socket.ws.emit('frame', { tag: 'message', attrs: { id: 'N3' } });
        assert.equal(getSetting('incoming:last_node_at'), new Date(at + 61000).toISOString().slice(0, 19).replace('T', ' '));

        mock.timers.tick(3600000);
        const report = log.entries.find((entry) => entry[2] === 'ringkasan pesan satu jam');
        assert.equal(report[1].node.message, 3);
        assert.equal(report[1].node.lain, 1);
        assert.equal(report[1].nodeTerakhir, new Date(at + 61000).toISOString());
        assert.equal(report[1].pesanTerakhir, new Date(at + 61000).toISOString());
        assert.deepEqual(session.nodes, { message: 0, receipt: 0, notification: 0, ack: 0, presence: 0, iq: 0, ib: 0, call: 0, chatstate: 0, lain: 0 });
    } finally {
        mock.timers.reset();
        await session.stop();
    }
});

test('the bot warns once when it is connected but WhatsApp has sent nothing for an hour', async () => {
    const { session, ev, log, socket } = harness('diam');
    mock.timers.enable({ apis: ['setInterval'] });
    let at = 1_800_000_000_000;
    session.now = () => at;
    const force = config.bot.forceMode;
    config.bot.forceMode = 'always';
    try {
        await open(session, ev);
        mock.timers.tick(300000);
        assert.equal(silenceWarnings(log).length, 0, 'a fresh connection is not called silent');

        socket.ws.emit('frame', { tag: 'message', attrs: { id: 'M1' } });
        at += 61 * 60000;
        mock.timers.tick(300000);
        assert.equal(silenceWarnings(log).length, 1);
        assert.equal(silenceWarnings(log)[0][2], `tersambung tetapi tidak ada pesan masuk sejak ${clock(1_800_000_000_000)}`);
        assert.equal(silenceWarnings(log)[0][1].quiet, true);
        assert.ok(silenceWarnings(log)[0][1].menitDiam >= 60);

        mock.timers.tick(300000);
        assert.equal(silenceWarnings(log).length, 1, 'one warning per silent episode');

        socket.ws.emit('frame', { tag: 'message', attrs: { id: 'M2' } });
        at += 61 * 60000;
        mock.timers.tick(300000);
        assert.equal(silenceWarnings(log).length, 2, 'a new episode after a message warns again');

        config.bot.forceMode = 'never';
        socket.ws.emit('frame', { tag: 'message', attrs: { id: 'M3' } });
        at += 61 * 60000;
        mock.timers.tick(300000);
        assert.equal(silenceWarnings(log).length, 3, 'outside the active hours only the frame silence is written, once');
        assert.equal(silenceWarnings(log).at(-1)[1].sumberDiam, 'frame');

        mock.timers.tick(300000);
        assert.equal(silenceWarnings(log).length, 3, 'still one warning for that episode');
        config.bot.forceMode = 'always';
        socket.ws.emit('frame', { tag: 'message', attrs: { id: 'M4' } });
        at += 61 * 60000;
        mock.timers.tick(300000);
        assert.equal(silenceWarnings(log).length, 4, 'a message starts a new episode');
        assert.equal(silenceWarnings(log).at(-1)[1].sumberDiam, 'frame, pesan pelanggan', 'one line carries both kinds of evidence');
    } finally {
        config.bot.forceMode = force;
        mock.timers.reset();
        await session.stop();
    }
});

test('a long uptime with no message node at all is also silent, and a disconnected session is not', async () => {
    const { session, ev, log } = harness('diam-baru');
    mock.timers.enable({ apis: ['setInterval'] });
    let at = 1_800_000_000_000;
    session.now = () => at;
    const force = config.bot.forceMode;
    config.bot.forceMode = 'always';
    try {
        await open(session, ev);
        session.state = 'disconnected';
        at += 61 * 60000;
        mock.timers.tick(300000);
        assert.equal(silenceWarnings(log).length, 0);
        session.state = 'connected';
        mock.timers.tick(300000);
        assert.equal(silenceWarnings(log).length, 1);
        assert.equal(silenceWarnings(log)[0][2], `tersambung tetapi tidak ada pesan masuk sejak ${clock(1_800_000_000_000)}`);
    } finally {
        config.bot.forceMode = force;
        mock.timers.reset();
        await session.stop();
    }
});

test('the heartbeat prints every ten minutes with the node counts of that stretch, survives reconnects, and a stopped session prints nothing more', async () => {
    const { session, ev, log, socket } = harness('denyut');
    mock.timers.enable({ apis: ['setInterval'] });
    try {
        await open(session, ev);
        for (let hour = 0; hour < 6; hour++) {
            mock.timers.tick(50 * 60000);
            socket.ws.emit('frame', { tag: 'message', attrs: { id: `BEAT-${hour}` } });
            ev.emit('messages.upsert', { type: 'notify', messages: [customer(`BEAT-C-${hour}`)] });
            await until(() => session.intake.customers >= 1);
            await close(session, ev);
            await open(session, ev);
            mock.timers.tick(10 * 60000);
        }

        const beats = log.entries.filter((entry) => entry[2] === 'denyut bot');
        const hours = log.entries.filter((entry) => entry[2] === 'ringkasan pesan satu jam');
        assert.equal(beats.length, 36);
        assert.equal(hours.length, 6);
        assert.equal(beats.reduce((sum, entry) => sum + entry[1].node.message, 0), 6);
        assert.equal(beats.reduce((sum, entry) => sum + entry[1].pelanggan, 0), 6);
        const line = beats[0][1];
        assert.equal(line.keadaan, 'connected');
        assert.equal(typeof line.tersambungMenit, 'number');
        assert.ok('nodeTerakhir' in line && 'pesanTerakhir' in line && 'pelangganTerakhir' in line);
        assert.ok('kunciSekaliPakai' in line && 'kunciPada' in line);
        assert.equal(typeof line.antreanKeluar, 'number');
        assert.equal(typeof line.antreanMasuk, 'number');
        assert.equal(typeof line.botAktif, 'boolean');
        assert.equal(JSON.parse(getSetting('run:last_beat')).keadaan, 'connected');

        await session.stop();
        mock.timers.tick(6 * 3600000);
        assert.equal(log.entries.filter((entry) => entry[2] === 'denyut bot').length, 36, 'a stopped session prints nothing more');
        assert.equal(log.entries.filter((entry) => entry[2] === 'ringkasan pesan satu jam').length, 6);
    } finally {
        mock.timers.reset();
        await session.stop();
    }
});

test('a late heartbeat says how late it was, with the delay in minutes', async () => {
    const { session, ev, log } = harness('denyut-lambat');
    mock.timers.enable({ apis: ['setInterval'] });
    let at = 1_800_000_000_000;
    session.now = () => at;
    try {
        await open(session, ev);
        at += 40 * 60000;
        mock.timers.tick(10 * 60000);
        const late = log.entries.find((entry) => entry[0] === 'warn' && entry[2] === 'denyut bot terlambat');
        assert.ok(late);
        assert.equal(late[1].terlambatMenit, 30);
    } finally {
        mock.timers.reset();
        await session.stop();
    }
});

test('the pre-key top-up runs after the connection opens and every twenty minutes across reconnects, and the hourly line carries the last count', async () => {
    const queries = [];
    const uploads = [];
    let count = 3;
    const socketExtra = {
        generateMessageTag: () => `TAG-${queries.length}`,
        query: async (node) => {
            queries.push(node);

            return { tag: 'iq', attrs: { type: 'result' }, content: [{ tag: 'count', attrs: { value: String(count) } }] };
        },
        uploadPreKeys: async (size) => {
            uploads.push(size);
            count = 33;
        },
    };
    const { session, ev, log } = harness('kunci', socketExtra);
    mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
    try {
        await open(session, ev);
        mock.timers.tick(5000);
        await until(() => session.prekeys.jumlah === 3);
        assert.equal(queries.length, 1);
        assert.deepEqual(uploads, [30]);

        for (let i = 0; i < 5; i++) {
            await close(session, ev);
            await open(session, ev);
            mock.timers.tick(5000);
            await until(() => queries.length === 2 + i * 2);
            mock.timers.tick(20 * 60000);
            await until(() => queries.length === 3 + i * 2);
        }
        assert.equal(queries.length, 11, 'one check after each connection and one every twenty minutes');
        assert.deepEqual(uploads, [30], 'a healthy count after the upload is not uploaded again');

        mock.timers.tick(3600000);
        const report = log.entries.find((entry) => entry[2] === 'ringkasan pesan satu jam');
        assert.equal(report[1].kunciSekaliPakai.jumlah, 33);
        assert.equal(report[1].kunciSekaliPakai.diunggah, 30);
        assert.equal(typeof report[1].kunciSekaliPakai.pada, 'number');
        assert.ok(log.entries.some((entry) => entry[2] === 'kunci sekali pakai di server' && entry[1].jumlah === 33));
        assert.ok(log.entries.some((entry) => entry[2] === 'kunci sekali pakai diunggah'));
    } finally {
        mock.timers.reset();
        await session.stop();
    }
});
