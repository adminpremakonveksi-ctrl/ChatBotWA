import './setup.js';

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';

import { Boom } from '@hapi/boom';

import { config } from '../src/config.js';
import { now, run } from '../src/db.js';
import { rememberLid } from '../src/lid.js';
import { Session } from '../src/session.js';

const OWN_ID = '628999999999:12@s.whatsapp.net';
const OWN_LID = '999:12@lid';

let serial = 0;

const badRequest = () => {
    const error = new Boom('bad-request', { data: 400 });
    error.stack = `${error.stack}\n    at async assertSessions (node_modules/baileys/lib/Socket/messages-send.js:176:22)`;

    return error;
};

const collector = () => {
    const lines = [];
    const log = {
        warn: (first, second) => lines.push({ level: 'warn', fields: first, message: second }),
        info: (first, second) => lines.push({ level: 'info', fields: first, message: second }),
    };

    return { lines, log, of: (message) => lines.filter((line) => line.message === message) };
};

const delivered = (jid, messageId, text) => ({ key: { id: messageId, remoteJid: jid }, message: { conversation: text } });

async function start(t, handler, clock = () => Date.now(), relay = null) {
    const key = `lid-send-${++serial}`;
    const stamp = now();
    const row = {
        id: Number(run('INSERT INTO wa_sessions ("key", label, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)', [key, key, 'disconnected', stamp, stamp]).lastInsertRowid),
        key,
        label: key,
    };
    const sent = [];
    const relayed = [];
    let socket;
    const session = new Session(row, { isBotMessage: () => true, flushPending: async () => {}, recoverIncoming: async () => {} }, {
        now: clock,
        fetchVersion: async () => ({ version: [2, 3000, 1] }),
        authState: async () => ({
            state: { creds: { me: { id: OWN_ID, lid: OWN_LID } }, keys: { get: async () => ({}), set: async () => {} } },
            saveCreds: async () => {},
            clear: async () => {},
        }),
        makeSocket: () => {
            socket = {
                ev: new EventEmitter(),
                ws: new EventEmitter(),
                user: { id: OWN_ID, lid: OWN_LID },
                signalRepository: { decryptMessage: async () => Buffer.from('simulation') },
                sendPresenceUpdate: async () => {},
                end() {},
                sendMessage: async (jid, content, { messageId }) => {
                    sent.push({ jid, messageId });

                    return handler(jid, content, messageId);
                },
                relayMessage: async (jid, message, options) => {
                    relayed.push({ jid, message, options });

                    return relay ? relay(jid, message, options) : `relayed-${options.messageId}`;
                },
            };

            return socket;
        },
    });
    t.after(() => session.stop());
    await session.start();
    socket.ev.emit('connection.update', { connection: 'open' });
    await new Promise(setImmediate);
    const previous = config.bot.typingMs;
    config.bot.typingMs = 0;
    t.after(() => { config.bot.typingMs = previous; });

    return { session, sent, relayed };
}

const capture = (session) => {
    const lines = collector();
    session.log.info = (first, second) => lines.log.info(first, second);
    session.log.warn = (first, second) => lines.log.warn(first, second);

    return lines;
};

test('a phone address refused with bad-request is sent again through the LID address and then remembered', async (t) => {
    const phone = '6281319504143@s.whatsapp.net';
    const lid = '168814411010209@lid';
    rememberLid(lid, phone);
    const at = 1_800_000_000_000;
    const { session, sent } = await start(t, async (jid, content, messageId) => {
        if (jid === phone) throw badRequest();

        return delivered(jid, messageId, content.text);
    }, () => at);
    const lines = capture(session);

    await session.send(phone, { type: 'text', text: 'Halo Kak' }, 'lid-send-a1');
    assert.deepEqual(
        sent.map((item) => [item.jid, item.messageId]),
        [[phone, 'lid-send-a1'], [lid, 'lid-send-a1']],
        'the same message ID and content are sent again through the LID address',
    );
    const [repeated] = lines.of('pengiriman diulang lewat alamat LID setelah alamat nomor ditolak');
    assert.ok(repeated, 'the repeated send is logged');
    assert.equal(repeated.level, 'info');
    assert.equal(repeated.fields.hasil, 'ok');
    assert.equal(repeated.fields.penerima, '4143', 'only the last four digits are written');
    assert.doesNotMatch(JSON.stringify(repeated.fields), /6281319504143|168814411010209/);

    sent.length = 0;
    await session.send(phone, { type: 'text', text: 'Halo lagi' }, 'lid-send-a2');
    assert.deepEqual(sent.map((item) => item.jid), [lid], 'the remembered LID address is used without trying the phone address first');
    const [remembered] = lines.of('pengiriman memakai alamat LID yang diingat');
    assert.ok(remembered, 'the remembered route is logged');
    assert.equal(remembered.fields.penerima, '4143');
    assert.equal(lines.of('pengiriman diulang lewat alamat LID setelah alamat nomor ditolak').length, 1, 'the fallback line is written only when the fallback ran');
});

test('when the LID address fails too, every route is tried, the phone error is thrown and nothing is remembered', async (t) => {
    const phone = '6281319504144@s.whatsapp.net';
    const lid = '168814411010210@lid';
    rememberLid(lid, phone);
    const phoneError = badRequest();
    const lidError = badRequest();
    const refused = badRequest();
    const { session, sent, relayed } = await start(t, async (jid) => {
        if (jid === phone) throw phoneError;
        throw lidError;
    }, () => Date.now(), async () => { throw refused; });
    const lines = capture(session);

    let caught;
    await assert.rejects(session.send(phone, { type: 'text', text: 'Halo' }, 'lid-send-b1'), (error) => { caught = error; return true; });
    assert.equal(caught, phoneError, 'the first error, the phone address, is thrown unchanged');
    const [repeated] = lines.of('pengiriman diulang lewat alamat LID setelah alamat nomor ditolak');
    assert.equal(repeated.fields.hasil, 'gagal');
    assert.ok(repeated.fields.rincian, 'the LID failure carries its detail');
    assert.deepEqual(sent.map((item) => item.jid), [phone, lid], 'the LID address was really tried');
    assert.deepEqual(
        relayed.map((item) => [item.jid, item.options.participant.jid, item.options.messageId]),
        [[phone, phone, 'lid-send-b1'], [lid, lid, 'lid-send-b1']],
        'the main phone of the customer is tried for both addresses with the same message ID',
    );
    assert.equal(relayed[0].message.conversation, 'Halo', 'the same text is relayed to the main phone only');

    const [all] = lines.of('semua jalur pengiriman ditolak WhatsApp');
    assert.ok(all, 'the owner-facing warning names every route');
    assert.equal(all.level, 'warn');
    assert.deepEqual(all.fields.jalur.map((item) => [item.jalur, item.hasil]), [
        ['nomor', 'bad-request'], ['LID', 'bad-request'],
        ['perangkat utama (nomor)', 'bad-request'], ['perangkat utama (LID)', 'bad-request'],
    ]);
    assert.equal(all.fields.penerima, '4144');
    assert.ok(all.fields.rincian, 'the warning carries the detail of the first error');

    sent.length = 0;
    relayed.length = 0;
    await assert.rejects(session.send(phone, { type: 'text', text: 'Halo' }, 'lid-send-b2'));
    assert.deepEqual(sent.map((item) => item.jid), [phone, lid], 'the next send tries the phone address first, because nothing was remembered');
    assert.deepEqual(relayed.map((item) => item.jid), [phone, lid]);
    assert.equal(lines.of('pengiriman memakai alamat LID yang diingat').length, 0);
    assert.equal(lines.of('pengiriman memakai jalur perangkat utama yang diingat').length, 0);
});

test('when both addresses are refused, the reply goes to the customer\'s main phone only and that route is remembered', async (t) => {
    const phone = '6281319504149@s.whatsapp.net';
    const lid = '168814411010216@lid';
    rememberLid(lid, phone);
    const at = 1_800_000_000_000;
    const { session, sent, relayed } = await start(t, async () => { throw badRequest(); }, () => at);
    const lines = capture(session);
    session.sendProbe.verdicts.set(phone, { pn: 'ok', lid: 'bad-request', gagal: 4, total: 5 });

    await session.send(phone, { type: 'text', text: 'Halo Kak' }, 'lid-send-g1');
    assert.deepEqual(sent.map((item) => item.jid), [phone, lid], 'the two address routes are tried first');
    assert.deepEqual(
        relayed.map((item) => [item.jid, item.options.participant.jid, item.options.participant.count, item.options.messageId]),
        [[phone, phone, 0, 'lid-send-g1']],
        'the phone address is asked first for the main phone only, with device fan-out off',
    );
    assert.equal(relayed[0].options.useUserDevicesCache, false);
    assert.equal(relayed[0].message.conversation, 'Halo Kak');

    const [line] = lines.of('balasan hanya dikirim ke perangkat utama pelanggan karena server menolak kunci perangkat lain (4 dari 5 ditolak)');
    assert.ok(line, 'the route and the probe numbers are logged');
    assert.equal(line.level, 'info');
    assert.equal(line.fields.hasil, 'ok');
    assert.equal(line.fields.penerima, '4149');
    const [copy] = lines.of('salinan untuk perangkat tertaut toko (komputer, admin) tidak dikirim pada jalur ini');
    assert.ok(copy, 'the missing store copy is stated');
    assert.equal(lines.of('semua jalur pengiriman ditolak WhatsApp').length, 0);

    sent.length = 0;
    relayed.length = 0;
    await session.send(phone, { type: 'text', text: 'Halo lagi' }, 'lid-send-g2');
    assert.deepEqual(sent.length, 0, 'the remembered route needs no address attempt');
    assert.deepEqual(relayed.map((item) => item.options.participant.jid), [phone], 'the next send goes straight to the main phone');
    const [remembered] = lines.of('pengiriman memakai jalur perangkat utama yang diingat');
    assert.ok(remembered);
});

test('the total send budget is shared, so no new route starts once the 120 seconds are spent', async (t) => {
    const phone = '6281319504150@s.whatsapp.net';
    const lid = '168814411010215@lid';
    rememberLid(lid, phone);
    let at = 1_800_000_000_000;
    const { session, sent, relayed } = await start(t, async () => {
        at += 130000;
        throw badRequest();
    }, () => at);
    const lines = capture(session);
    assert.equal(session.sendDeadlineMs, 120000, 'the send still has one 120 second budget');

    let caught;
    await assert.rejects(session.send(phone, { type: 'text', text: 'Halo' }, 'lid-send-h1'), (error) => { caught = error; return true; });
    assert.equal(caught.message, 'bad-request');
    assert.deepEqual(sent.map((item) => item.jid), [phone], 'the LID route is not started after the budget is spent');
    assert.equal(relayed.length, 0);
    const [skipped] = lines.of('batas waktu pengiriman habis, jalur berikutnya tidak dicoba');
    assert.ok(skipped, 'the skipped route is logged');
    assert.equal(skipped.fields.jalur, 'LID');
});

test('a file reply without a stored message cannot use the main-phone route, and says so', async (t) => {
    const phone = '6281319504151@s.whatsapp.net';
    const lid = '168814411010217@lid';
    rememberLid(lid, phone);
    const { session, sent, relayed } = await start(t, async () => { throw badRequest(); });
    const lines = capture(session);

    await assert.rejects(session.send(phone, { type: 'file', file: 'catalog.jpg' }, 'lid-send-i1'));
    assert.deepEqual(sent.map((item) => item.jid), [phone, lid]);
    assert.equal(relayed.length, 0, 'nothing is relayed without a prepared message');
    const [skipped] = lines.of('jalur perangkat utama tidak bisa dipakai untuk pesan ini');
    assert.ok(skipped);
    assert.equal(skipped.fields.alasan, 'isi pesan yang akan dikirim tidak tersimpan');
});

test('a probe that proved the main phone is refused makes the next send skip that route', async (t) => {
    const phone = '6281319504152@s.whatsapp.net';
    const lid = '168814411010218@lid';
    rememberLid(lid, phone);
    let mainDeviceWorks = false;
    const { session, sent, relayed } = await start(t, async () => { throw badRequest(); }, () => Date.now(), async (jid, message, options) => {
        if (!options.participant.jid.endsWith('@lid') || !mainDeviceWorks) throw badRequest();

        return `relayed-${options.messageId}`;
    });
    const lines = capture(session);
    session.socket.getUSyncDevices = async () => [{ user: '6281319504152', device: 3 }];
    session.socket.assertSessions = async ([jid]) => {
        if (jid.endsWith('@s.whatsapp.net')) throw badRequest();
    };

    await assert.rejects(session.send(phone, { type: 'text', text: 'Halo' }, 'lid-send-j1'));
    await session.sendProbe.last;
    assert.deepEqual(session.sendProbe.zeroVerdict(phone), { pn: 'bad-request', lid: 'ok', gagal: 1, total: 3 }, 'the probe proved the main phone refused on the phone address and accepted on the LID address');

    mainDeviceWorks = true;
    sent.length = 0;
    relayed.length = 0;
    await session.send(phone, { type: 'text', text: 'Halo' }, 'lid-send-j2');
    assert.deepEqual(
        relayed.map((item) => [item.jid, item.options.participant.jid]),
        [[lid, lid]],
        'only the LID variant of the main phone is tried, because the probe proved the phone address refused',
    );
    const [skipped] = lines.of('jalur perangkat utama dilewati karena pemeriksaan perangkat membuktikan perangkat nol ditolak');
    assert.ok(skipped);
    assert.equal(skipped.fields.jenisAlamat, 'pn');
    assert.equal(lines.of('balasan hanya dikirim ke perangkat utama pelanggan karena server menolak kunci perangkat lain (1 dari 3 ditolak)').length, 1, 'the delivered main-phone route carries the probe numbers');
});

test('a refused phone address with no known LID keeps the original error and is noted once in ten minutes', async (t) => {
    const phone = '6281319504145@s.whatsapp.net';
    let at = 1_800_000_000_000;
    const phoneError = badRequest();
    const { session, sent, relayed } = await start(t, async () => { throw phoneError; }, () => at, async () => { throw badRequest(); });
    const lines = capture(session);

    let caught;
    await assert.rejects(session.send(phone, { type: 'text', text: 'Halo' }, 'lid-send-c1'), (error) => { caught = error; return true; });
    assert.equal(caught, phoneError);
    assert.deepEqual(sent.map((item) => item.jid), [phone], 'nothing else is tried');
    assert.equal(lines.of('alamat LID penerima belum diketahui, tidak ada yang dicoba').length, 1);

    await assert.rejects(session.send(phone, { type: 'text', text: 'Halo' }, 'lid-send-c2'));
    assert.equal(lines.of('alamat LID penerima belum diketahui, tidak ada yang dicoba').length, 1, 'not repeated within ten minutes');

    at += 10 * 60000 + 1;
    await assert.rejects(session.send(phone, { type: 'text', text: 'Halo' }, 'lid-send-c3'));
    assert.equal(lines.of('alamat LID penerima belum diketahui, tidak ada yang dicoba').length, 2, 'noted again after ten minutes');
    assert.deepEqual(sent.map((item) => item.jid), [phone, phone, phone]);
});

test('the remembered LID address expires 24 hours after the last successful LID send', async (t) => {
    const phone = '6281319504146@s.whatsapp.net';
    const lid = '168814411010212@lid';
    rememberLid(lid, phone);
    let at = 1_800_000_000_000;
    const { session, sent } = await start(t, async (jid, content, messageId) => {
        if (jid === phone) throw badRequest();

        return delivered(jid, messageId, content.text);
    }, () => at);

    await session.send(phone, { type: 'text', text: 'Halo' }, 'lid-send-d1');
    assert.deepEqual(sent.map((item) => item.jid), [phone, lid]);

    sent.length = 0;
    at += 24 * 3600000 - 1000;
    await session.send(phone, { type: 'text', text: 'Halo' }, 'lid-send-d2');
    assert.deepEqual(sent.map((item) => item.jid), [lid], 'still remembered just before 24 hours');

    sent.length = 0;
    at += 24 * 3600000;
    await session.send(phone, { type: 'text', text: 'Halo' }, 'lid-send-d3');
    assert.deepEqual(sent.map((item) => item.jid), [phone, lid], 'after 24 hours without a LID send the phone address is tried first again');

    sent.length = 0;
    at += 5000;
    await session.send(phone, { type: 'text', text: 'Halo' }, 'lid-send-d4');
    assert.deepEqual(sent.map((item) => item.jid), [lid], 'the successful fallback refreshes the memory for another 24 hours');
});

test('an error that is not a refused encrypt request never tries the LID address', async (t) => {
    const phone = '6281319504147@s.whatsapp.net';
    const lid = '168814411010213@lid';
    rememberLid(lid, phone);
    const closed = new Error('Connection Closed');
    const { session, sent } = await start(t, async () => { throw closed; });
    const lines = capture(session);

    let caught;
    await assert.rejects(session.send(phone, { type: 'text', text: 'Halo' }, 'lid-send-e1'), (error) => { caught = error; return true; });
    assert.equal(caught, closed);
    assert.deepEqual(sent.map((item) => item.jid), [phone], 'the LID address is not tried');
    assert.equal(lines.of('pengiriman diulang lewat alamat LID setelah alamat nomor ditolak').length, 0);
    assert.equal(lines.of('pengiriman memakai alamat LID yang diingat').length, 0);
});

test('a remembered LID address that is refused falls back to the phone address once and forgets the memory', async (t) => {
    const phone = '6281319504148@s.whatsapp.net';
    const lid = '168814411010214@lid';
    rememberLid(lid, phone);
    let lidRefused = false;
    const { session, sent } = await start(t, async (jid, content, messageId) => {
        if (jid === phone && !lidRefused) throw badRequest();
        if (jid === lid && lidRefused) throw badRequest();

        return delivered(jid, messageId, content.text);
    });
    const lines = capture(session);

    await session.send(phone, { type: 'text', text: 'Halo' }, 'lid-send-f1');
    assert.deepEqual(sent.map((item) => item.jid), [phone, lid]);

    lidRefused = true;
    sent.length = 0;
    await session.send(phone, { type: 'text', text: 'Halo' }, 'lid-send-f2');
    assert.deepEqual(sent.map((item) => item.jid), [lid, phone], 'the remembered LID is tried first, then the phone address');
    const [fallback] = lines.of('alamat LID yang diingat ditolak, pengiriman kembali ke alamat nomor');
    assert.ok(fallback, 'the fallback is logged');
    assert.equal(fallback.fields.hasil, 'ok');

    lidRefused = false;
    sent.length = 0;
    await session.send(phone, { type: 'text', text: 'Halo' }, 'lid-send-f3');
    assert.deepEqual(sent.map((item) => item.jid), [phone, lid], 'the memory is forgotten, so the phone address is tried first again');
});
