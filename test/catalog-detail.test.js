import './setup.js';

import assert from 'node:assert/strict';
import test from 'node:test';

import { Boom } from '@hapi/boom';

import { CATALOG_QUERY_TIMEOUT_MS } from '../src/bot/catalog.js';
import { BUSINESS_CHECK_LIMIT_MS, BusinessAccountCheck } from '../src/catalog-business.js';
import { getSetting, run } from '../src/db.js';
import { guideOf } from '../src/errors.js';
import { Session } from '../src/session.js';

const OWN_ID = '6281999911895:12@s.whatsapp.net';
const OWN_NUMBER = '6281999911895';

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

const timedOut = () => new Boom('Timed Out', { statusCode: 408 });

const readable = () => ({ products: [{ id: '1', name: 'Jersey Basket', isHidden: false }], nextPageCursor: undefined });

const sessionOf = (id, key, socket, deps = {}) => {
    const session = new Session({ id, key, label: key }, null, deps);
    const log = capture();
    session.log = log;
    session.businessCheck.log = log;
    session.state = 'connected';
    session.socket = socket;

    return { session, log };
};

const catalogSocket = (overrides = {}) => ({
    user: { id: OWN_ID },
    ws: { readyState: 1 },
    getCatalog: async () => { throw timedOut(); },
    ...overrides,
});

const lineOf = (log, pattern) => log.entries.find((entry) => pattern.test(String(entry[2] ?? '')));

const lastLineOf = (log, pattern) => log.entries.filter((entry) => pattern.test(String(entry[2] ?? ''))).at(-1);

test('a Timed Out from WhatsApp is logged with its detail and its context, without the full number', async () => {
    run(`DELETE FROM settings WHERE "key" IN ('link:katalog', 'catalog:error')`);
    const { session, log } = sessionOf(1, 'rincian-katalog', catalogSocket());

    await session.syncCatalogWithRetry(0);
    clearTimeout(session.catalogRetry);
    await session.syncCatalogWithRetry(2);
    clearTimeout(session.catalogRetry);

    const retry = lineOf(log, /^katalog WhatsApp belum terbaca, dicoba lagi$/);
    assert.ok(retry, 'the retry line is still written');
    assert.equal(retry[0], 'info');
    assert.equal(retry[1].rincian.pesan, 'Timed Out');
    assert.equal(retry[1].rincian.status, 408);
    assert.equal(retry[1].jidAkhir, '1895');
    assert.equal(retry[1].jenisAlamat, 'pn');
    assert.equal(retry[1].sumberNomor, 'nomor bot');
    assert.equal(retry[1].batasWaktuMs, CATALOG_QUERY_TIMEOUT_MS);
    assert.equal(typeof retry[1].lamaMenungguMs, 'number');
    assert.equal(retry[1].tersambung, true);
    assert.equal(retry[1].attempts, 1);
    assert.equal(retry[1].gagalBerturut, 1);
    assert.match(String(retry[1].sejak), /^\d{2}\.\d{2}\.\d{2}$/);
    assert.match(retry[1].err, /berakhiran 1895/);
    assert.doesNotMatch(JSON.stringify(retry[1]), new RegExp(OWN_NUMBER), 'the full number is never logged');

    const failed = lineOf(log, /^katalog WhatsApp gagal dibaca$/);
    assert.ok(failed, 'the failure line is written');
    assert.equal(failed[0], 'info', 'a guessed bot number keeps the timeout quiet');
    assert.equal(failed[1].rincian.status, 408);
    assert.equal(failed[1].jidAkhir, '1895');
    assert.equal(failed[1].gagalBerturut, 2, 'two failed attempts in one episode');
    assert.doesNotMatch(JSON.stringify(failed[1]), new RegExp(OWN_NUMBER));
});

test('a saved catalog link keeps the warning and says where the number came from', async () => {
    run(`DELETE FROM settings WHERE "key" IN ('link:katalog', 'catalog:error')`);
    run(`INSERT INTO settings ("key", value) VALUES ('link:katalog', 'https://wa.me/c/6281999911895')`);

    try {
        const { session, log } = sessionOf(2, 'rincian-tautan', catalogSocket());

        await session.syncCatalogWithRetry(2);
        clearTimeout(session.catalogRetry);

        const failed = lineOf(log, /^katalog WhatsApp gagal dibaca$/);
        assert.equal(failed[0], 'warn');
        assert.equal(failed[1].sumberNomor, 'link katalog');
        assert.equal(failed[1].rincian.pesan, 'Timed Out');
        assert.match(String(getSetting('catalog:error')), /Timed Out/);
    } finally {
        run(`DELETE FROM settings WHERE "key" = 'link:katalog'`);
    }
});

test('the business account is asked once per failure episode, at most once per six hours', async () => {
    run(`DELETE FROM settings WHERE "key" IN ('link:katalog', 'catalog:error')`);
    let at = Date.parse('2026-12-08T10:00:00Z');
    let asked = 0;
    const socket = catalogSocket({ getBusinessProfile: async () => { asked++; throw new Error('item-not-found'); } });
    const { session, log } = sessionOf(3, 'akun-bisnis', socket, { now: () => at });

    await session.syncCatalogWithRetry(0);
    clearTimeout(session.catalogRetry);
    await session.businessCheck.last;
    assert.equal(asked, 1);

    await session.syncCatalogWithRetry(2);
    clearTimeout(session.catalogRetry);
    await session.businessCheck.last;
    assert.equal(asked, 1, 'a later attempt in the same episode does not ask again');

    const line = lineOf(log, /^pemeriksaan akun bisnis saat katalog gagal$/);
    assert.ok(line);
    assert.equal(line[0], 'info');
    assert.equal(line[1].adaProfilBisnis, null);
    assert.equal(line[1].nomorAkhir, '1895');
    assert.equal(line[1].batasWaktuMs, BUSINESS_CHECK_LIMIT_MS);
    assert.match(line[1].catatan, /item-not-found/);
    assert.doesNotMatch(JSON.stringify(line[1]), new RegExp(OWN_NUMBER));

    socket.getCatalog = async () => readable();
    await session.syncCatalog();
    assert.equal(session.catalogAttempts, 0, 'a readable catalog ends the episode');

    socket.getCatalog = async () => { throw timedOut(); };
    await session.syncCatalogWithRetry(0);
    clearTimeout(session.catalogRetry);
    await session.businessCheck.last;
    assert.equal(asked, 1, 'the six-hour limit still holds');

    at += 7 * 3600000;
    socket.getCatalog = async () => readable();
    await session.syncCatalog();
    socket.getCatalog = async () => { throw timedOut(); };
    await session.syncCatalogWithRetry(0);
    clearTimeout(session.catalogRetry);
    await session.businessCheck.last;
    assert.equal(asked, 2, 'after six hours a new episode asks again');
});

test('the business check answers "no business profile" without profile content and never throws', async () => {
    const log = capture();
    const check = new BusinessAccountCheck({ log, limitMs: 20 });
    const socket = { user: { id: OWN_ID }, ws: { readyState: 1 }, getBusinessProfile: async () => undefined };

    await check.noteFailure(socket, { phone: OWN_NUMBER });
    const none = lineOf(log, /^pemeriksaan akun bisnis saat katalog gagal$/);
    assert.equal(none[1].adaProfilBisnis, false);
    assert.match(none[1].catatan, /tidak mengirim profil bisnis/);
    assert.deepEqual(Object.keys(none[1]).sort(), ['adaProfilBisnis', 'batasWaktuMs', 'catatan', 'jenisAlamat', 'nomorAkhir', 'tersambung'], 'no profile content is written');

    const slow = new BusinessAccountCheck({ log, limitMs: 20 });
    await slow.noteFailure({ user: { id: OWN_ID }, getBusinessProfile: () => new Promise(() => {}) }, { phone: OWN_NUMBER });
    assert.match(String(lastLineOf(log, /^pemeriksaan akun bisnis saat katalog gagal$/)[1].catatan), /melewati batas/);

    const broken = new BusinessAccountCheck({ log });
    await assert.doesNotReject(broken.noteFailure({ user: { id: OWN_ID }, getBusinessProfile: async () => { throw new Error('boom'); } }, { phone: OWN_NUMBER }));
    assert.match(String(lastLineOf(log, /^pemeriksaan akun bisnis saat katalog gagal$/)[1].catatan), /boom/);

    const missing = new BusinessAccountCheck({ log });
    await assert.doesNotReject(missing.noteFailure({ user: { id: OWN_ID } }, { phone: OWN_NUMBER }));
    assert.match(String(lastLineOf(log, /^pemeriksaan akun bisnis saat katalog gagal$/)[1].catatan), /getBusinessProfile tidak tersedia/);

    const disconnected = new BusinessAccountCheck({ log });
    await disconnected.noteFailure({ getBusinessProfile: async () => ({ wid: OWN_ID }) }, { phone: OWN_NUMBER });
    assert.equal(lastLineOf(log, /^pemeriksaan akun bisnis saat katalog gagal$/)[1].tersambung, false);

    const known = new BusinessAccountCheck({ log });
    await known.noteFailure({ user: { id: OWN_ID }, getBusinessProfile: async () => ({ wid: OWN_ID, description: 'rahasia toko' }) }, { phone: OWN_NUMBER });
    const found = lastLineOf(log, /^pemeriksaan akun bisnis saat katalog gagal$/);
    assert.equal(found[1].adaProfilBisnis, true);
    assert.doesNotMatch(JSON.stringify(found[1]), /rahasia toko/);
});

test('the catalog guide states the facts it has and names no unproven cause', () => {
    const guide = guideOf('katalog WhatsApp gagal dibaca', { attempts: 2, gagalBerturut: 4, sejak: '21.40.12', lamaMenungguMs: 120004 });

    assert.equal(guide.level, 'cek');
    assert.match(guide.meaning, /Gagal dibaca 4 kali berturut-turut sejak 21\.40\.12/);
    assert.match(guide.meaning, /menunggu 120 detik/);
    assert.doesNotMatch(guide.meaning, /bukan WhatsApp Business|katalog kosong|internet lambat/);
    assert.equal(guide.todo, 'Bot tetap membalas pelanggan. Tautan produk dari katalog belum bisa dipakai. Tekan Tes koneksi di halaman Media; bila tetap gagal, kirim teks ini ke developer.');

    const bare = guideOf('katalog WhatsApp gagal dibaca');
    assert.match(bare.meaning, /^Katalog WhatsApp belum bisa dibaca\./);
    assert.doesNotMatch(bare.meaning, /undefined|null/);
});
