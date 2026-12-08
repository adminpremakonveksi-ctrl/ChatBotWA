import './setup.js';

import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { Boom } from '@hapi/boom';

import { enqueueDelivery, flushFailureFields } from '../src/delivery.js';
import { describeError, wrapSocketErrors } from '../src/error-detail.js';
import { all, run } from '../src/db.js';
import { errorSummary } from '../src/error-summary.js';
import { guideOf, recordError } from '../src/errors.js';
import { Bot } from '../src/bot/bot.js';
import { logMessage } from '../src/bot/store.js';

const root = fileURLToPath(new URL('../', import.meta.url));

const skipString = (src, start) => {
    const quote = src[start];
    let i = start + 1;
    while (i < src.length) {
        const c = src[i];
        if (c === '\\') { i += 2; continue; }
        if (quote === '`' && c === '$' && src[i + 1] === '{') { i = skipBraces(src, i + 1); continue; }
        if (c === quote) return i + 1;
        i++;
    }

    return i;
};

const skipBraces = (src, start) => {
    let depth = 0;
    let i = start;
    while (i < src.length) {
        const c = src[i];
        if (c === "'" || c === '"' || c === '`') { i = skipString(src, i); continue; }
        if (c === '{') depth++;
        if (c === '}' && --depth === 0) return i + 1;
        i++;
    }

    return i;
};

const callText = (src, open) => {
    let depth = 0;
    for (let i = open; i < src.length; i++) {
        const c = src[i];
        if (c === "'" || c === '"' || c === '`') { i = skipString(src, i) - 1; continue; }
        if (c === '/' && src[i + 1] === '/') { i = src.indexOf('\n', i); if (i < 0) return src.slice(open); continue; }
        if (c === '/' && src[i + 1] === '*') { i = src.indexOf('*/', i) + 1; continue; }
        if (c === '(') depth++;
        if (c === ')') {
            depth--;
            if (depth === 0) return src.slice(open, i + 1);
        }
    }

    return src.slice(open);
};

const lineOf = (src, index) => src.slice(0, index).split('\n').length;

const missingDetail = (src) => {
    const found = [];
    for (const match of src.matchAll(/\.(warn|error)\(/g)) {
        const call = callText(src, match.index + match[0].length - 1);
        if (!/\berr:\s*error\.message\b/.test(call)) continue;
        if (/\brincian\s*:/.test(call)) continue;
        found.push(lineOf(src, match.index));
    }

    return found;
};

const SEND_PATH_FILES = ['src/bot/bot.js', 'src/session.js', 'src/maintenance.js', 'src/alerts.js'];

test('every warn/error on the send, flush, daily job and alert path carries rincian next to the old err message', () => {
    const offenders = SEND_PATH_FILES.flatMap((file) => missingDetail(fs.readFileSync(path.join(root, file), 'utf8')).map((line) => `${file}:${line}`));

    assert.deepEqual(offenders, [], 'add rincian: describeError(error) next to err: error.message');
});

test('the scan fails on a call without rincian and passes on one with it, so it is not too loose', () => {
    assert.deepEqual(missingDetail('log.warn({ err: error.message }, "gagal mengirim");'), [1]);
    assert.deepEqual(missingDetail('log.warn({ err: error.message, rincian: describeError(error) }, "gagal mengirim");'), []);
    assert.deepEqual(missingDetail('log.warn({\n    quiet,\n    err: error.message,\n}, "gagal mengirim");'), [1]);
    assert.deepEqual(missingDetail('log.info({ err: error.message }, "bukan jalur ini");'), []);
});

test('a real Baileys bad-request keeps its status, data, operation and the first stack lines', () => {
    const error = new Boom('bad-request', { data: 400 });
    error.operasi = { tag: 'iq', xmlns: 'encrypt', type: 'get', to: 'pn', tagAnak: 'key', jumlahUser: 1, jenisUser: { pn: 1 } };
    const detail = describeError(error);

    assert.equal(detail.nama, 'Error');
    assert.equal(detail.pesan, 'bad-request');
    assert.equal(detail.status, 500);
    assert.equal(detail.data, '400');
    assert.deepEqual(detail.operasi, error.operasi);
    assert.ok(detail.stack.split('\n').length <= 5, 'only the first five stack lines');
    assert.match(detail.stack, /bad-request/);
    assert.doesNotThrow(() => JSON.stringify(detail));
});

test('a key inside the error data is masked before it reaches the log', () => {
    const error = new Boom('bad-request', { data: { key: 'sk-abcdefghijklmnop1234', jid: '628123@s.whatsapp.net' } });
    const detail = describeError(error);

    assert.doesNotMatch(detail.data, /sk-abcdefghijklmnop1234/);
    assert.match(detail.data, /\[disamarkan\]/);
    assert.match(detail.data, /628123@s\.whatsapp\.net/);
    assert.ok(detail.data.length <= 400);
});

test('describeError never throws for a string, null or an object without a stack', () => {
    assert.deepEqual(describeError(null), { nama: null, pesan: null, kode: null, status: null, data: null, operasi: null, stack: null });
    assert.equal(describeError(undefined).pesan, null);

    const text = describeError('bad-request');
    assert.equal(text.pesan, 'bad-request');
    assert.equal(text.stack, null);

    const plain = describeError({ message: 'tanpa stack', code: 'EPIPE' });
    assert.equal(plain.pesan, 'tanpa stack');
    assert.equal(plain.kode, 'EPIPE');
    assert.equal(plain.stack, null);

    assert.doesNotThrow(() => describeError(Object.freeze({ message: 'beku' })));
});

test('a rejected query gets its iq described without a full phone number, and the same error is rethrown', async () => {
    const error = new Boom('bad-request', { data: 400 });
    const socket = { query: async () => { throw error; } };
    wrapSocketErrors(socket);

    let caught;
    await assert.rejects(socket.query({
        tag: 'iq',
        attrs: { id: 'q1', xmlns: 'encrypt', type: 'get', to: '628123456789@s.whatsapp.net' },
        content: [{ tag: 'key', attrs: {}, content: [{ tag: 'user', attrs: { jid: '628111222333:78@s.whatsapp.net' } }, { tag: 'user', attrs: { jid: '28067997159547@lid' } }] }],
    }), (thrown) => { caught = thrown; return true; });

    assert.equal(caught, error, 'the original error object is rethrown');
    assert.deepEqual(caught.operasi, { tag: 'iq', xmlns: 'encrypt', type: 'get', to: 'pn', tagAnak: 'key', jumlahUser: 2, jenisUser: { 'pn+perangkat': 1, lid: 1 } });
    assert.doesNotMatch(JSON.stringify(caught.operasi), /628123456789|628111222333|28067997159547/);
});

test('a successful query result and a rejected sendNode are passed through unchanged', async () => {
    const answer = { tag: 'iq', attrs: { id: 'q2' } };
    const ok = { query: async () => answer };
    wrapSocketErrors(ok);
    assert.equal(await ok.query({ tag: 'iq', attrs: { xmlns: 'usync', type: 'get' } }), answer);

    const failure = new Boom('bad-request', { data: 400 });
    const node = { tag: 'message', attrs: { to: '628123@s.whatsapp.net', id: 'M1', type: 'text' }, content: [{ tag: 'to', attrs: {} }] };
    const send = { sendNode: async () => { throw failure; } };
    wrapSocketErrors(send);
    let caught;
    await assert.rejects(send.sendNode(node), (thrown) => { caught = thrown; return true; });
    assert.equal(caught, failure);
    assert.deepEqual(caught.operasi, { tag: 'message', xmlns: null, type: 'text', to: 'pn', tagAnak: 'to', jumlahUser: 0, jenisUser: null });
});

test('a refused reply names the message that was being sent, without its text', async () => {
    const error = new Boom('bad-request', { data: 400 });
    const socket = { sendMessage: async () => { throw error; } };
    wrapSocketErrors(socket);

    await assert.rejects(socket.sendMessage('6281234000555@s.whatsapp.net', { text: 'rahasia pelanggan' }, { messageId: 'MSG-9' }));
    assert.equal(error.operasi.kirim, 'pesan');
    assert.equal(error.operasi.to, 'pn');
    assert.equal(error.operasi.jenis, 'text');
    assert.equal(error.operasi.id, 'MSG-9');
    assert.doesNotMatch(JSON.stringify(error.operasi), /rahasia|6281234000555/);
});

test('a rejected reply is something to check from the very first attempt, unless the connection merely dropped', () => {
    const first = guideOf('balasan tertunda, akan dikirim ulang otomatis', { quiet: false, percobaan: 1, rincian: { pesan: 'bad-request' } });
    assert.equal(first.level, 'cek', 'a refused encrypt request is never "no action needed"');
    assert.match(first.meaning, /BELUM sampai/);
    assert.match(first.meaning, /kunci enkripsi/);
    assert.doesNotMatch(`${first.meaning} ${first.todo}`, /Tidak perlu/i);
    assert.match(first.todo, /1\) Balas pelanggan ini manual dari HP toko/);
    assert.match(first.todo, /5 kali/);

    const repeated = guideOf('balasan tertunda, akan dikirim ulang otomatis', { quiet: false, percobaan: 6 });
    assert.equal(repeated.level, 'cek');
    assert.match(repeated.meaning, /BELUM sampai/);
    assert.doesNotMatch(repeated.meaning, /kunci enkripsi/, 'a cause that is not proven is not named');

    assert.equal(guideOf('balasan tertunda, akan dikirim ulang otomatis', { quiet: true, percobaan: 9 }).level, 'info');
    assert.match(guideOf('balasan tertunda, akan dikirim ulang otomatis', { quiet: true }).todo, /Tidak perlu/);
    assert.equal(guideOf('balasan tertunda, akan dikirim ulang otomatis', {}).level, 'cek');
});

test('the device probe card carries the numbers it measured, and claims no skipping it did not do', () => {
    const unmeasured = guideOf('pemeriksaan perangkat saat pengiriman gagal', {});
    assert.match(unmeasured.meaning, /belum dijalankan/);

    const line = {
        ringkasan: { ok: 1, gagal: 4 },
        perangkat: [
            { milik: 'toko', nomorPerangkat: 2, jenisAlamat: 'pn', hasil: 'bad-request', hasilLid: 'ok' },
            { milik: 'toko', nomorPerangkat: 78, jenisAlamat: 'pn', hasil: 'bad-request', hasilLid: 'ok' },
            { milik: 'penerima', nomorPerangkat: 76, jenisAlamat: 'pn', hasil: 'bad-request', hasilLid: 'ok' },
            { milik: 'penerima', nomorPerangkat: 3, jenisAlamat: 'pn', hasil: 'ok' },
        ],
        perangkatNol: [{ milik: 'toko', nomorPerangkat: 0, jenisAlamat: 'pn', hasil: 'ok', hasilLid: 'ok' }],
    };
    const measured = guideOf('pemeriksaan perangkat saat pengiriman gagal', line);
    assert.match(measured.meaning, /Dari 5 perangkat yang diperiksa, 3 ditolak/);
    assert.match(measured.meaning, /perangkat penerima: 1, perangkat toko: 2/);
    assert.match(measured.meaning, /Alamat LID dicoba: 4 diterima, 0 ditolak/);
    assert.match(measured.todo, /melewati 2 perangkat toko dan 1 perangkat penerima/);
    assert.doesNotMatch(`${measured.meaning} ${measured.todo}`, /kuncinya rusak|melewati perangkat toko yang kuncinya rusak itu/);

    const nothingRefused = guideOf('pemeriksaan perangkat saat pengiriman gagal', {
        ringkasan: { ok: 2, gagal: 0 },
        perangkat: [{ milik: 'toko', nomorPerangkat: 2, jenisAlamat: 'pn', hasil: 'ok' }, { milik: 'penerima', nomorPerangkat: 3, jenisAlamat: 'pn', hasil: 'ok' }],
    });
    assert.match(nothingRefused.meaning, /tidak ada yang ditolak/);
    assert.doesNotMatch(nothingRefused.todo, /melewati/, 'no device was skipped, so nothing is claimed');
});

test('a failed send while processing a message says plainly that the customer was not answered', () => {
    const send = guideOf('gagal memproses pesan', { err: 'bad-request', rincian: { pesan: 'bad-request', operasi: { kirim: 'pesan' } } });
    assert.match(send.meaning, /BELUM dibalas/);

    const other = guideOf('gagal memproses pesan', { err: 'JSON tidak terbaca' });
    assert.match(other.meaning, /Pesannya tersimpan dan dicoba lagi otomatis/);
});

test('when every send route is refused, the guide tells the owner to reply from the phone and to send the line', () => {
    const guide = guideOf('semua jalur pengiriman ditolak WhatsApp', {
        penerima: '4143',
        jalur: [{ jalur: 'nomor', hasil: 'bad-request' }, { jalur: 'LID', hasil: 'bad-request' }, { jalur: 'perangkat utama (nomor)', hasil: 'bad-request' }],
        rincian: { pesan: 'bad-request' },
    });
    assert.equal(guide.level, 'tindak');
    assert.match(guide.meaning, /BELUM menerima balasan/);
    assert.match(guide.todo, /1\) Balas pelanggan ini manual dari WhatsApp Business di HP toko/);
    assert.match(guide.todo, /Salin teks/);
    assert.match(guide.todo, /semua jalur pengiriman ditolak WhatsApp/);
});

test('the problem table raises a merged row when the same rejection becomes an action item', () => {
    run('DELETE FROM error_log');
    for (let attempt = 1; attempt <= 6; attempt++) {
        recordError({ level: 'peringatan', message: 'balasan tertunda, akan dikirim ulang otomatis', detail: { quiet: false, percobaan: attempt } });
    }

    const rows = all('SELECT * FROM error_log');
    assert.equal(rows.length, 1, 'the repeats stay one row');
    assert.equal(rows[0].count, 6);
    assert.equal(rows[0].guide_level, 'cek');
    assert.match(rows[0].meaning, /BELUM sampai/);
    assert.equal(errorSummary(24).groups[0].level, 'cek', 'the Ringkasan table shows it as something to check');
});

test('a rejected reply names the customer, the address kind, the queue size and the age of the oldest row', async () => {
    run('DELETE FROM outgoing_queue');
    run('DELETE FROM message_log');
    const jid = '6281234000123@s.whatsapp.net';
    const bot = new Bot({ isActive: () => true, debounceMs: 0 });
    const said = [];
    bot.log.warn = (first, second) => said.push([first, second]);
    logMessage({ sessionKey: 'antre', jid, direction: 'out', waMessageId: 'out-x', text: 'siap kak' });
    enqueueDelivery('antre', jid, { type: 'text', text: 'siap kak' }, 'out-x', 'ai');
    run(`UPDATE outgoing_queue SET created_at = datetime('now', '-40 seconds') WHERE session_key = 'antre'`);

    const error = new Boom('bad-request', { data: 400 });
    const transport = { newMessageId: () => 'out-y', send: async () => { throw error; } };
    await assert.rejects(bot.flushPending('antre', transport));

    assert.deepEqual(error.antrean.jenisAlamat, 'pn');
    assert.equal(error.antrean.jid, '6281234000123');
    assert.equal(error.antrean.barisTertunda, 1);
    assert.ok(error.antrean.umurTertuaDetik >= 39);
    assert.equal(error.antrean.percobaan, 1);

    const fields = flushFailureFields('antre', error);
    assert.equal(fields.jid, '6281234000123', 'the customer number is in the flush line');
    assert.equal(fields.jenisAlamat, 'pn');
    assert.equal(fields.barisTertunda, 1);
    assert.ok(fields.umurTertuaDetik >= 39, 'the age of the oldest pending row is in seconds');
    assert.equal(fields.percobaan, 1);

    await assert.rejects(bot.flushPending('antre', transport));
    assert.equal(bot.deliveryAttemptsOf('out-x'), 2, 'each rejected attempt is counted for the same queued row');

    const fallback = flushFailureFields('antre', new Error('bukan dari pengiriman'));
    assert.equal(fallback.jid, '6281234000123', 'the pending row still names the customer');
    assert.equal(fallback.jenisAlamat, 'pn');
    assert.equal(fallback.barisTertunda, 1);
    assert.equal(typeof fallback.umurTertuaDetik, 'number');

    const empty = flushFailureFields('tidak-ada', null);
    assert.equal(empty.jid, null);
    assert.equal(empty.barisTertunda, 0);

    run('DELETE FROM outgoing_queue');
    run('DELETE FROM message_log');
});

test('the conversation marks an outgoing reply still in the queue as not sent, and the dashboard says so in plain words', async () => {
    run('DELETE FROM message_log');
    run('DELETE FROM outgoing_queue');
    const jid = '6281234000999@s.whatsapp.net';
    logMessage({ sessionKey: 'tampil', jid, direction: 'in', waMessageId: 'in-1', text: 'halo kak' });
    logMessage({ sessionKey: 'tampil', jid, direction: 'out', waMessageId: 'out-1', text: 'siap kak' });
    logMessage({ sessionKey: 'tampil', jid, direction: 'out', waMessageId: 'out-2', text: 'balasan lain' });
    enqueueDelivery('tampil', jid, { type: 'text', text: 'siap kak' }, 'out-1', 'ai');

    const { app } = await import('../src/index.js');
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');

    try {
        const base = `http://127.0.0.1:${server.address().port}`;
        const body = await (await fetch(`${base}/conversations/tampil/${encodeURIComponent(jid)}`)).json();
        const waiting = body.messages.find((m) => m.text === 'siap kak');
        const delivered = body.messages.find((m) => m.text === 'balasan lain');
        const incoming = body.messages.find((m) => m.direction === 'in');

        assert.equal(waiting.terkirim, false, 'a reply still in outgoing_queue is not shown as sent');
        assert.equal(delivered.terkirim, true);
        assert.equal(incoming.terkirim, undefined, 'only outgoing replies get the mark');
        assert.equal(waiting.wa_message_id, undefined, 'the internal message id is not sent to the dashboard');
        assert.equal(incoming.wa_message_id, undefined);
    } finally {
        await new Promise((resolve) => server.close(resolve));
        run('DELETE FROM outgoing_queue');
        run('DELETE FROM message_log');
    }

    const page = fs.readFileSync(path.join(root, 'src/console.html'), 'utf8');
    assert.match(page, /Belum terkirim ke pelanggan/);
    assert.match(page, /m\.terkirim === false/);
});
