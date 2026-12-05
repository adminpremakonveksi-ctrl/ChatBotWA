import './setup.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Bot } from '../src/bot/bot.js';
import { compactDecryptError, errorForLog, sessionHandledLog } from '../src/baileys-fixes.js';
import { bootFacts } from '../src/boot-log.js';
import { config } from '../src/config.js';
import { markBoot, markCleanStop } from '../src/run-state.js';
import { MessageHealing } from '../src/message-healing.js';
import { markHandover } from '../src/bot/store.js';
import { run } from '../src/db.js';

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

const pause = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms));

const transport = () => {
    let counter = 0;
    const sent = [];

    return { sent, newMessageId: () => `LOG-${++counter}`, send: async (jid, action, id) => { sent.push({ jid, action, id }); } };
};

const decryptError = () => Object.assign(new Error('No matching sessions found for message'), {
    name: 'SessionError',
    senderJid: '28067997159547:78@lid',
    e2eType: 'msg',
    records: { lid: true, pn: true },
    sessionInfo: { lid: { total: 2, open: 1, newestCreatedMinutesAgo: 4, lastUsedMinutesAgo: 1 } },
});

test('a recoverable decrypt failure is logged as one compact entry without the library stack, keeping every field needed to diagnose it', () => {
    const error = decryptError();
    assert.ok(error.stack.length > 20);

    const compact = compactDecryptError(error);
    assert.deepEqual(compact, {
        name: 'SessionError',
        message: 'No matching sessions found for message',
        senderJid: '28067997159547:78@lid',
        e2eType: 'msg',
        records: { lid: true, pn: true },
        sessionInfo: { lid: { total: 2, open: 1, newestCreatedMinutesAgo: 4, lastUsedMinutesAgo: 1 } },
    });
    assert.equal(JSON.stringify(compact).includes('at '), false);
    assert.equal(compactDecryptError('plain text'), 'plain text');
    assert.equal(compactDecryptError(undefined), '');
    assert.equal(compactDecryptError(new Error('x'.repeat(900))).message.length, 300);

    const sink = capture();
    const handled = sessionHandledLog(sink, sink, () => false, () => true);
    handled.error({ session: 'utama', key: { remoteJid: 'c@lid', fromMe: true, id: 'LOGDEC1' }, err: error }, 'failed to decrypt message');
    const [level, detail, message] = sink.entries[0];
    assert.equal(level, 'error');
    assert.equal(message, 'failed to decrypt message');
    assert.equal(detail.quiet, true);
    assert.equal(detail.recovery, 'automatic');
    assert.equal(detail.err, error, 'the first failure of a kind keeps the original error and its stack, as the repair rules require');

    handled.error({ session: 'utama', key: { remoteJid: 'c@lid', fromMe: true, id: 'LOGDEC2' }, err: decryptError() }, 'failed to decrypt message');
    const repeat = sink.entries[1][1];
    assert.equal(repeat.err.stack, undefined, 'an identical repeat within the hour is compact');
    assert.equal(repeat.err.senderJid, '28067997159547:78@lid');
    assert.equal(repeat.key.id, 'LOGDEC2');
    assert.equal(repeat.quiet, true);

    const child = handled.child({ part: 'decrypt' });
    child.error({ key: { remoteJid: 'c@lid', fromMe: true, id: 'LOGDEC3' }, err: decryptError() }, 'failed to decrypt message');
    assert.equal(sink.entries[2][1].err.stack, undefined, 'children share what was already logged in full');

    const other = decryptError();
    other.senderJid = '28067997159547:80@lid';
    handled.error({ key: { remoteJid: 'c@lid', fromMe: true, id: 'LOGDEC4' }, err: other }, 'failed to decrypt message');
    assert.equal(sink.entries[3][1].err, other, 'another sender device is a new kind and is logged in full');
});

test('the full error comes back after an hour, and the memory of seen kinds stays bounded', () => {
    const seen = new Map();
    const kind = (n) => Object.assign(new Error('No matching sessions found for message'), { name: 'SessionError', senderJid: `${n}:78@lid`, e2eType: 'msg' });
    const first = kind(1);
    assert.equal(errorForLog(first, seen, 0), first);
    assert.equal(errorForLog(kind(1), seen, 59 * 60000).stack, undefined);
    const again = kind(1);
    assert.equal(errorForLog(again, seen, 61 * 60000), again);
    for (let n = 2; n < 700; n++) errorForLog(kind(n), seen, 61 * 60000);
    assert.ok(seen.size <= 500);
    assert.equal(errorForLog('text', seen), 'text');
});

test('a failure that is not recoverable keeps its full error in the log', () => {
    const sink = capture();
    const handled = sessionHandledLog(sink, sink, () => false, () => false);
    const error = new Error('something else');
    handled.error({ err: error }, 'failed to decrypt message');
    assert.equal(sink.entries[0][1].err, error);
});

test('the hourly recovery report counts new failures by sender kind and device, resets, and shows what is still waiting', () => {
    let time = 0;
    let saved;
    const healing = new MessageHealing({
        socket: () => null, clock: () => time, reconnect() {}, ownDevice: () => 12,
        log: { info() {}, warn() {} }, write: (state) => { saved = structuredClone(state); },
    });
    const fail = (id, remoteJid, fromMe, sender) => healing.failed({
        key: { remoteJid, fromMe, id },
        err: Object.assign(new Error('No matching sessions found for message'), { senderJid: sender, e2eType: 'msg' }),
    });
    fail('P1', 'c@lid', true, '1:0@lid');
    fail('P2', 'c@lid', true, '1:0@lid');
    fail('A1', 'c@lid', true, '1:78@lid');
    fail('A1', 'c@lid', true, '1:78@lid');
    fail('C1', 'cust@lid', false, '555:0@lid');
    time += 7 * 60000;

    const report = healing.report();
    assert.deepEqual(report.gagalBaru, { 'phone:0': 2, 'other:78': 1, 'pelanggan:0': 1 });
    assert.equal(report.tertunda, 4);
    assert.equal(report.tertuaMenit, 7);
    assert.equal(report.dipulihkan, 0);
    assert.equal(report.dilepas, 0);
    assert.equal(report.perluScanUlang, false);
    assert.equal(typeof report.sesiHpRusak, 'boolean');
    assert.equal(report.pembaruanSesiHp, 0);
    assert.deepEqual(healing.report().gagalBaru, {}, 'counted afresh each hour');
    assert.ok(saved);
});

test('every customer message ends in a log line that says why it was not answered, or what was sent', async () => {
    run('DELETE FROM conversations');
    run('DELETE FROM message_log');
    const wa = transport();
    const actions = [{ type: 'text', text: 'Halo kak, ada yang bisa kami bantu?' }];
    const make = (over = {}) => {
        const bot = new Bot({ isActive: () => true, debounceMs: 0, chat: async () => ({ actions, patch: { step: 'chat' } }), ...over });
        bot.log = capture();

        return bot;
    };
    const lines = (bot, text) => bot.log.entries.filter((entry) => entry[2] === text);

    const closed = make({ isActive: () => false });
    closed.onIncoming('utama', wa, { jid: '6281234600001@s.whatsapp.net', id: 'OFF1', text: 'halo' });
    assert.equal(lines(closed, 'pesan dicatat tetapi tidak dibalas: di luar jam aktif bot').length, 1);
    assert.equal(wa.sent.length, 0);

    const owner = make();
    const before = [...config.recap.to];
    config.recap.to = ['6281234600002'];
    try {
        owner.onIncoming('utama', wa, { jid: '6281234600002@s.whatsapp.net', id: 'OWN1', text: 'tes dari pemilik' });
    } finally {
        config.recap.to = before;
    }
    assert.equal(lines(owner, 'pesan dari nomor penerima rekap (pemilik), tidak dibalas bot').length, 1);

    const held = make();
    markHandover('utama', '6281234600003@s.whatsapp.net', 'CS membalas');
    held.onIncoming('utama', wa, { jid: '6281234600003@s.whatsapp.net', id: 'HELD1', text: 'ada stok?' });
    await pause();
    await held.drain();
    const heldLine = lines(held, 'pesan tidak dibalas bot: chat sedang dipegang CS');
    assert.equal(heldLine.length, 1);
    assert.equal(heldLine[0][1].alasan, 'CS membalas');
    assert.equal(heldLine[0][1].tahap, 'sebelum diproses');
    assert.equal(wa.sent.length, 0);

    const answered = make();
    const jid = '6281234600004@s.whatsapp.net';
    answered.onIncoming('utama', wa, { jid, id: 'ANS1', text: 'halo kak' });
    await pause();
    await answered.drain();
    const outcome = lines(answered, 'hasil pemrosesan pesan');
    assert.equal(outcome.length, 1);
    assert.equal(outcome[0][1].balasan, 1);
    assert.equal(outcome[0][1].serahKeCs, null);
    const delivered = lines(answered, 'balasan terkirim');
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0][1].jenis, 'text');
    assert.equal(delivered[0][1].untukStaf, false);
    assert.equal(typeof delivered[0][1].detikSejakDisiapkan, 'number');
    assert.equal(wa.sent.filter((item) => item.jid === jid).length, 1);

    answered.onIncoming('utama', wa, { jid, id: 'ANS1', text: 'halo kak' });
    assert.equal(lines(answered, 'pesan sudah pernah diterima, tidak diproses lagi').length, 1, 'a redelivery is named, not silent');
});

test('in AI mode a hand-over decided during processing is part of the outcome line', async () => {
    run('DELETE FROM conversations');
    const wa = transport();
    const mode = config.bot.mode;
    config.bot.mode = 'ai';
    try {
        const bot = new Bot({ isActive: () => true, debounceMs: 0, chat: async () => ({ actions: [{ type: 'handover', reason: 'pesan berulang' }], patch: { step: 'chat' } }) });
        bot.log = capture();
        bot.onIncoming('utama', wa, { jid: '6281234600005@s.whatsapp.net', id: 'HAND1', text: 'tolong' });
        await pause();
        await bot.drain();
        const outcome = bot.log.entries.find((entry) => entry[2] === 'hasil pemrosesan pesan');
        assert.equal(outcome[1].serahKeCs, 'pesan berulang');
        assert.equal(outcome[1].balasan, 0);
    } finally {
        config.bot.mode = mode;
    }
});

test('in AI mode an answer thrown away because CS took the chat while the AI was thinking says so', async () => {
    run('DELETE FROM conversations');
    const wa = transport();
    const jid = '6281234600006@s.whatsapp.net';
    const mode = config.bot.mode;
    config.bot.mode = 'ai';
    try {
        const bot = new Bot({
            isActive: () => true,
            debounceMs: 0,
            chat: async () => {
                markHandover('utama', jid, 'CS membalas');

                return { actions: [{ type: 'text', text: 'Halo kak' }], patch: { step: 'chat' } };
            },
        });
        bot.log = capture();
        bot.onIncoming('utama', wa, { jid, id: 'RACE1', text: 'halo' });
        await pause();
        await bot.drain();
        const dropped = bot.log.entries.filter((entry) => entry[2] === 'pesan tidak dibalas bot: chat sedang dipegang CS');
        assert.equal(dropped.length, 1);
        assert.equal(dropped[0][1].tahap, 'jawaban AI dibuang karena chat diambil CS saat diproses');
        assert.equal(dropped[0][1].alasan, 'CS membalas');
        assert.equal(wa.sent.length, 0, 'nothing was sent over the CS reply');
    } finally {
        config.bot.mode = mode;
    }
});

test('boot reports how long the bot was down, and whether the whole computer restarted in that time', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'boot-log-'));
    const flagFile = path.join(dir, 'berhenti-baik.flag');
    try {
        assert.equal(markBoot({ flagFile, now: () => 1_000_000 }).abrupt, false);
        const boot = markBoot({ flagFile, now: () => 1_000_000 + 25 * 60000 });
        assert.equal(boot.abrupt, true);
        assert.equal(boot.downMinutes, 25);
        assert.equal(boot.lastAliveAt, '1970-01-01T00:16:40.000Z');
        markCleanStop();
        assert.equal(markBoot({ flagFile, now: () => 9_000_000 }).abrupt, false);
        markCleanStop();
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }

    const at = new Date('2026-12-05T10:00:00Z');
    const clean = bootFacts({ boot: { abrupt: false, lastAliveAt: null, downMinutes: null }, version: 'abc1234', folder: 'C:\\bot', database: 'C:\\bot\\data\\chatbot.sqlite', uptimeMinutes: 120, now: at });
    assert.equal(clean.abrupt, null);
    assert.equal(clean.environment.versi, 'abc1234');
    assert.equal(clean.environment.komputerNyalaMenit, 120);
    assert.equal(clean.environment.hentiTerakhir, 'ditutup rapi');
    assert.equal(clean.environment.jamUtc, '2026-12-05T10:00:00.000Z');
    assert.equal(clean.environment.node, process.version);
    assert.equal(clean.environment.folder, 'C:\\bot');
    assert.match(clean.environment.os, /\(/);
    assert.ok(clean.environment.zonaWaktu);

    const cut = bootFacts({ boot: { abrupt: true, lastAliveAt: '2026-12-05T09:30:00.000Z', downMinutes: 30 }, version: 'abc1234', folder: 'f', database: 'd', uptimeMinutes: 3, now: at });
    assert.equal(cut.environment.hentiTerakhir, 'tanpa ditutup rapi');
    assert.deepEqual(cut.abrupt, { terakhirHidup: '2026-12-05T09:30:00.000Z', menitMati: 30, komputerBaruNyala: true });

    const crash = bootFacts({ boot: { abrupt: true, lastAliveAt: '2026-12-05T09:30:00.000Z', downMinutes: 30 }, version: 'v', folder: 'f', database: 'd', uptimeMinutes: 600, now: at });
    assert.equal(crash.abrupt.komputerBaruNyala, false, 'the computer was up all along: the bot itself stopped');

    const unknown = bootFacts({ boot: { abrupt: true, lastAliveAt: null, downMinutes: null }, version: 'v', folder: 'f', database: 'd', uptimeMinutes: 1, now: at });
    assert.equal(unknown.abrupt.komputerBaruNyala, false);
});
