import './setup.js';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test, { mock } from 'node:test';
import { proto } from 'baileys';
import { Bot } from '../src/bot/bot.js';
import { NO_CATALOG_LINK_NOTE } from '../src/bot/catalog.js';
import { get, getSetting, now, run, setSetting } from '../src/db.js';
import { sessionSummary, withLidFallback } from '../src/lid.js';
import { MessageHealing } from '../src/message-healing.js';
import { disconnectDetail, disconnectText } from '../src/relink-log.js';
import { Session } from '../src/session.js';

const until = async (condition) => {
    for (let i = 0; i < 200 && !condition(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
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

const deviceRemoved = {
    message: 'Stream Errored (conflict)',
    output: { statusCode: 401 },
    data: { tag: 'stream:error', attrs: { code: '401' }, content: [{ tag: 'conflict', attrs: { type: 'device_removed' } }] },
};

function harness(key) {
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
        fetchVersion: async () => ({ version: [2, 3000, 1] }),
        authState: async () => ({ state: { creds: {}, keys: { get: async () => ({}), set: async () => {} } }, saveCreds: async () => {}, clear: async () => {} }),
        makeSocket: () => socket,
    });
    const log = capture();
    session.log = log;

    return { session, ev, log };
}

test('the reason WhatsApp gives for unlinking the bot is read from the stream error, the failure node, or reported as unknown', () => {
    assert.deepEqual(disconnectDetail(deviceRemoved), { statusCode: 401, reason: 'device_removed', message: 'Stream Errored (conflict)' });
    assert.equal(disconnectText(disconnectDetail(deviceRemoved)), 'kode 401, alasan device_removed, pesan "Stream Errored (conflict)"');

    const failure = { message: 'Connection Failure', output: { statusCode: 401 }, data: { reason: '401' } };
    assert.deepEqual(disconnectDetail(failure), { statusCode: 401, reason: '401', message: 'Connection Failure' });

    assert.deepEqual(disconnectDetail({ message: 'logged out', output: { statusCode: 401 } }), { statusCode: 401, reason: null, message: 'logged out' });
    assert.deepEqual(disconnectDetail(undefined), { statusCode: null, reason: null, message: '' });
    assert.equal(disconnectText(disconnectDetail(undefined)), 'WhatsApp tidak menyebut alasannya');
    assert.equal(disconnectDetail({ message: 'x'.repeat(500), output: { statusCode: 401 } }).message.length, 120);
});

test('being unlinked from the phone records WhatsApp\'s own reason in the log and in the re-link activity before the credentials are cleared', async () => {
    run(`DELETE FROM activity_log WHERE source = 'tautan'`);
    const { session, ev, log } = harness('alasan');
    try {
        await session.start();
        ev.emit('connection.update', { connection: 'open' });
        await new Promise(setImmediate);
        ev.emit('connection.update', { connection: 'close', lastDisconnect: { error: deviceRemoved } });
        await until(() => session.state === 'logged_out');

        const warning = log.entries.find((entry) => entry[0] === 'warn' && /^sesi dilepas dari HP, kredensial dibersihkan/.test(entry[2]));
        assert.ok(warning, 'the unlink is still logged as a warning');
        assert.equal(warning[1].reason, 'device_removed');
        assert.equal(warning[1].statusCode, 401);
        assert.match(warning[2], /7 hari terakhir \d+ kali ditautkan dan \d+ kali dilepas/, 'the 7-day re-link history is in the same line');
        assert.equal(typeof warning[1].tautan7Hari.ditautkan, 'number');
        assert.equal(typeof warning[1].tautan7Hari.dilepas, 'number');
        const stopped = log.entries.find((entry) => entry[0] === 'info' && /^bot berhenti menyambung sampai ditautkan ulang$/.test(entry[2]));
        assert.ok(stopped, 'the line after it says the bot stays disconnected until a new pairing');
        assert.equal(stopped[1].kodePutus, 401);

        const row = get(`SELECT action, detail FROM activity_log WHERE source = 'tautan' AND action = 'dilepas dari HP'`);
        assert.match(row.detail, /alasan device_removed/);
        assert.match(row.detail, /kode 401/);
    } finally {
        await session.stop();
    }
});

test('a catalog timeout while the number is only guessed from the bot is a plain note, not a warning; with a saved catalog link it stays a warning', async () => {
    run(`DELETE FROM settings WHERE "key" IN ('link:katalog', 'catalog:error')`);
    const guessed = new Session({ id: 1, key: 'tebak', label: 'Tebak' }, null);
    const guessedLog = capture();
    guessed.log = guessedLog;
    guessed.state = 'connected';
    guessed.socket = { user: { id: '628:1@s.whatsapp.net' }, getCatalog: async () => { throw new Error('Timed Out'); } };
    await assert.doesNotReject(guessed.syncCatalogWithRetry(2));
    clearTimeout(guessed.catalogRetry);

    assert.equal(guessedLog.entries.filter((entry) => entry[0] === 'warn' && /katalog WhatsApp gagal dibaca/.test(entry[2])).length, 0);
    const quiet = guessedLog.entries.find((entry) => entry[0] === 'info' && /katalog WhatsApp gagal dibaca/.test(entry[2]));
    assert.ok(quiet, 'still logged, quietly, with the raw error for the developer');
    assert.match(quiet[1].err, /Timed Out/);
    assert.equal(getSetting('catalog:error'), NO_CATALOG_LINK_NOTE);
    assert.match(NO_CATALOG_LINK_NOTE, /wa\.me\/c\/nomor/);

    setSetting('link:katalog', 'https://wa.me/c/6281999911895');
    try {
        const linked = new Session({ id: 2, key: 'tautan-katalog', label: 'Tautan' }, null);
        const linkedLog = capture();
        linked.log = linkedLog;
        linked.state = 'connected';
        linked.socket = { user: { id: '628:1@s.whatsapp.net' }, getCatalog: async () => { throw new Error('Timed Out'); } };
        await linked.syncCatalogWithRetry(2);
        clearTimeout(linked.catalogRetry);

        assert.equal(linkedLog.entries.filter((entry) => entry[0] === 'warn' && /katalog WhatsApp gagal dibaca/.test(entry[2])).length, 1);
        assert.match(String(getSetting('catalog:error')), /Timed Out/);
    } finally {
        run(`DELETE FROM settings WHERE "key" = 'link:katalog'`);
    }

    const other = new Session({ id: 3, key: 'lain', label: 'Lain' }, null);
    const otherLog = capture();
    other.log = otherLog;
    other.state = 'connected';
    other.socket = { user: { id: '628:1@s.whatsapp.net' }, getCatalog: async () => { throw new Error('item-not-found'); } };
    await other.syncCatalogWithRetry(2);
    clearTimeout(other.catalogRetry);
    assert.equal(otherLog.entries.filter((entry) => entry[0] === 'warn' && /katalog WhatsApp gagal dibaca/.test(entry[2])).length, 1, 'only the timeout is made quiet');
    assert.match(String(getSetting('catalog:error')), /item-not-found/);
});

test('a stored Signal session is summarised without any key material: how many, how many open, how old', () => {
    const at = Date.parse('2026-12-05T10:00:00Z');
    const record = {
        _sessions: {
            current: { indexInfo: { closed: -1, created: at - 10 * 60000, used: at - 2 * 60000 }, _chains: { secret: 'never shown' } },
            old: { indexInfo: { closed: at - 3600000, created: at - 3 * 3600000, used: at - 3600000 } },
        },
        version: 'v1',
    };
    assert.deepEqual(sessionSummary(record, at), { total: 2, open: 1, newestCreatedMinutesAgo: 10, lastUsedMinutesAgo: 2 });
    assert.deepEqual(sessionSummary({ _sessions: {} }, at), { total: 0, open: 0, newestCreatedMinutesAgo: null, lastUsedMinutesAgo: null });
    assert.equal(sessionSummary(true), null);
    assert.equal(sessionSummary(undefined), null);
    assert.equal(sessionSummary('x'), null);
    assert.ok(!JSON.stringify(sessionSummary(record, at)).includes('secret'));
});

test('a decrypt failure carries the session summary of each address next to the existing record flags', async () => {
    const created = Date.now() - 5 * 60000;
    const stored = { 100: { _sessions: { a: { indexInfo: { closed: -1, created, used: created } } } } };
    const repository = {
        decryptMessage: async () => { throw new Error('No matching sessions found for message'); },
        jidToSignalProtocolAddress: (jid) => jid.split('@')[0].split(':')[0],
    };
    withLidFallback(repository, () => '628111:7@s.whatsapp.net', null, async (jid) => stored[repository.jidToSignalProtocolAddress(jid)]);

    let caught;
    await assert.rejects(repository.decryptMessage({ jid: '100:7@lid', type: 'msg', ciphertext: Buffer.from('x') }), (error) => { caught = error; return true; });
    assert.deepEqual(caught.records, { lid: true, pn: false });
    assert.equal(caught.sessionInfo.lid.total, 1);
    assert.equal(caught.sessionInfo.lid.open, 1);
    assert.ok([5, 6].includes(caught.sessionInfo.lid.newestCreatedMinutesAgo));
    assert.equal(caught.sessionInfo.pn, undefined);

    let saved;
    const healing = new MessageHealing({ socket: () => null, reconnect() {}, log: { info() {}, warn() {} }, write: (state) => { saved = structuredClone(state); } });
    healing.failed({ key: { remoteJid: 'c@lid', fromMe: true, id: 'EVID1' }, err: caught });
    assert.equal(saved.pending[0].error.sessions.lid.total, 1);
    assert.deepEqual(saved.pending[0].error.records, { lid: true, pn: false });

    const plain = { decryptMessage: async () => { throw new Error('No session record'); }, jidToSignalProtocolAddress: (jid) => jid };
    withLidFallback(plain, () => null, null, async () => true);
    await assert.rejects(plain.decryptMessage({ jid: '1@lid', type: 'msg' }), (error) => {
        assert.equal(error.sessionInfo, undefined, 'a boolean result has nothing to summarise');
        return true;
    });
});

test('the bot says when it renews its session with another linked device, so renewals can be lined up with failures', async () => {
    let time = 0;
    const calls = [];
    const logs = [];
    const socket = {
        assertSessions: async (jids, force) => calls.push([jids, force]),
        uploadPreKeys: async () => {},
        requestPlaceholderResend: async () => {},
    };
    const healing = new MessageHealing({
        socket: () => socket, clock: () => time, reconnect() {}, write() {},
        log: { info: (...args) => logs.push(['info', ...args]), warn: (...args) => logs.push(['warn', ...args]) },
    });
    healing.start();
    try {
        healing.failed({
            key: { remoteJid: 'c@lid', fromMe: true, id: 'ADM1' },
            err: Object.assign(new Error('No matching sessions found for message'), { senderJid: '28067997159547:78@lid', e2eType: 'msg' }),
        });
        time += 3 * 60000;
        await healing.tick();
        assert.deepEqual(calls, [[['28067997159547:78@lid'], true]]);
        const line = logs.find((entry) => entry[0] === 'info' && entry[2] === 'sesi enkripsi dengan perangkat tertaut diperbarui otomatis');
        assert.ok(line);
        assert.equal(line[1].jid, '28067997159547:78@lid');
    } finally {
        healing.stop();
    }
});

test('the session counts what reaches it and remembers the last customer message, so a message that never arrived can be told from a quiet night', async () => {
    run(`DELETE FROM settings WHERE "key" = 'incoming:last_at'`);
    const { session, ev, log } = harness('intake');
    mock.timers.enable({ apis: ['setInterval'] });
    try {
        await session.start();
        ev.emit('connection.update', { connection: 'open' });
        await new Promise(setImmediate);

        const stamp = Math.floor(Date.now() / 1000);
        const customer = { key: { remoteJid: '628123400001@s.whatsapp.net', fromMe: false, id: 'IN1' }, message: { conversation: 'halo kak' }, messageTimestamp: stamp };
        const own = { key: { remoteJid: '628123400001@s.whatsapp.net', fromMe: true, id: 'OWN1' }, message: { conversation: 'siap kak' }, messageTimestamp: stamp };
        const waiting = { key: { remoteJid: '628123400002@s.whatsapp.net', fromMe: false, id: 'WAIT1' }, messageStubType: proto.WebMessageInfo.StubType.CIPHERTEXT, messageTimestamp: stamp };
        ev.emit('messages.upsert', { type: 'notify', messages: [customer, own, waiting] });
        await until(() => session.intake.customers === 1 && session.intake.ownDevices === 1 && session.intake.waiting === 1);
        assert.deepEqual(session.intake, { events: 3, notify: 3, append: 0, customers: 1, ownDevices: 1, waiting: 1 });
        assert.match(String(getSetting('incoming:last_at')), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);

        ev.emit('messages.upsert', { type: 'append', messages: [{ key: { remoteJid: '628123400003@s.whatsapp.net', fromMe: false, id: 'OLD1' }, message: { conversation: 'lama' }, messageTimestamp: stamp - 7200 }] });
        await until(() => session.intake.append === 1);
        assert.equal(session.intake.events, 4);
        assert.equal(session.intake.customers, 1, 'an old synced message is not a new customer message');

        mock.timers.tick(3600000);
        const report = log.entries.find((entry) => entry[0] === 'info' && entry[2] === 'ringkasan pesan satu jam');
        assert.ok(report, 'one summary line per hour');
        const { events: eventCount, notify: notifyCount, append: appendCount, customers: customerCount, ownDevices: ownCount, waiting: waitingCount, ...state } = report[1];
        assert.deepEqual(
            { events: eventCount, notify: notifyCount, append: appendCount, customers: customerCount, ownDevices: ownCount, waiting: waitingCount },
            { events: 4, notify: 3, append: 1, customers: 1, ownDevices: 1, waiting: 1 },
        );
        assert.equal(state.keadaan, 'connected');
        assert.equal(typeof state.tersambungMenit, 'number');
        assert.equal(state.putusSejam, 0);
        assert.equal(typeof state.botAktif, 'boolean');
        assert.ok(state.riwayatSejam.in >= 1, 'customer messages of the last hour are counted from the history');
        assert.equal(typeof state.antreanKeluar, 'number');
        assert.equal(typeof state.antreanMasuk, 'number');
        assert.deepEqual(state.pemulihan.gagalBaru, {});
        assert.equal(typeof state.pemulihan.tertunda, 'number');
        assert.match(String(state.pesanPelangganTerakhir), /^\d{4}-\d{2}-\d{2} /);
        assert.deepEqual(session.intake, { events: 0, notify: 0, append: 0, customers: 0, ownDevices: 0, waiting: 0 }, 'counted afresh each hour');
    } finally {
        mock.timers.reset();
        await session.stop();
    }
});

test('a dropped connection is counted, and the next "tersambung" line says how long the bot was offline', async () => {
    const { session, ev, log } = harness('putus');
    try {
        await session.start();
        ev.emit('connection.update', { connection: 'open' });
        await new Promise(setImmediate);
        assert.equal(session.drops, 0);
        assert.equal(log.entries.find((entry) => entry[2] === 'tersambung')[1].offlineDetik, null, 'the first connection has no earlier gap');

        ev.emit('connection.update', { connection: 'close', lastDisconnect: { error: { message: 'Connection Closed', output: { statusCode: 428 } } } });
        await until(() => session.drops === 1);
        assert.equal(session.connectedAt, null);

        for (let i = 0; i < 600 && !session.socket; i++) await new Promise((resolve) => setTimeout(resolve, 10));
        assert.ok(session.socket, 'the session reconnects by itself');
        ev.emit('connection.update', { connection: 'open' });
        await until(() => log.entries.filter((entry) => entry[2] === 'tersambung').length === 2);
        const second = log.entries.filter((entry) => entry[2] === 'tersambung')[1][1];
        assert.equal(typeof second.offlineDetik, 'number');
        assert.ok(second.offlineDetik >= 0 && second.offlineDetik < 30);
        assert.equal(typeof session.connectedAt, 'number');
        assert.equal(session.disconnectedAt, null);
    } finally {
        await session.stop();
    }
});
