import './setup.js';

import assert from 'node:assert/strict';
import test from 'node:test';

import { Bot } from '../src/bot/bot.js';
import { chatTurn, clarifyKind } from '../src/bot/chat.js';
import { confirmTopic } from '../src/bot/confirm-topic.js';
import { UNREADABLE_OWN } from '../src/bot/handover-reasons.js';
import { replies } from '../src/bot/replies.js';
import { expireConfirmations, loadConversation, logMessage, markHandover, releaseUnreadableHandovers, saveConversation } from '../src/bot/store.js';
import { config } from '../src/config.js';
import { get, now, run } from '../src/db.js';
import { logger } from '../src/logger.js';

const media = { has: () => false };
const SESSION = 'utama';
const CUSTOMER = '6281234000201@s.whatsapp.net';
const MINUTE = 60000;

const lines = [];
const originalInfo = logger.info;
const originalWarn = logger.warn;
const originalChild = logger.child;
logger.info = (first, second) => lines.push([first, second]);
logger.warn = (first, second) => lines.push([first, second]);

test.after(() => {
    logger.info = originalInfo;
    logger.warn = originalWarn;
    logger.child = originalChild;
});

const texts = (actions) => actions.filter((a) => a.type === 'text').map((a) => a.text);
const withAi = async (fn) => {
    const before = config.ollama.apiKey;
    config.ollama.apiKey = 'test-key-1234567890';
    try {
        return await fn();
    } finally {
        config.ollama.apiKey = before;
    }
};
const turn = (conversation, input, ask) => withAi(() => chatTurn(conversation, { who: 'log-test', sessionKey: SESSION, jid: CUSTOMER, ...input }, { media, ask }));
const fresh = (jid = CUSTOMER) => {
    run('DELETE FROM conversations');
    run('DELETE FROM message_log');
    saveConversation(SESSION, jid, { step: 'new' });

    return jid;
};
const answer = (over = {}) => ({ reply: 'Siap kak.', send: [], handover: false, reason: '', note: '', name: '', ...over });
const findLine = (pattern) => lines.find(([, message]) => pattern.test(String(message ?? '')));

test('a deferred AI answer says its code, the wait and the attempt number, and a released message says how long it waited', async () => {
    const jid = fresh();
    const mode = config.bot.mode;
    config.bot.mode = 'ai';
    const bot = new Bot({ isActive: () => true, debounceMs: 0, chat: async () => ({ actions: [], patch: {}, silent: 'Ollama 402: saldo kredit habis', retryable: true, retryAfterMs: 60000 }) });
    const said = [];
    bot.log.info = (first, second) => said.push([first, second]);
    bot.log.warn = (first, second) => said.push([first, second]);
    const transport = { newMessageId: () => `out-${said.length}`, send: async () => {} };
    try {
        bot.onIncoming(SESSION, transport, { jid, id: 'defer-1', text: 'harga kaos berapa kak?' });
        await bot.drain();
        await bot.drain();

        const line = said.find(([, message]) => /^balasan AI gagal \(kode 402\), pesan dicoba lagi dalam \d+ menit \(percobaan 1 dari 5\)$/.test(String(message ?? '')));
        assert.ok(line, 'the deferred message is logged with its code and wait');
        assert.equal(line[0].kode, '402');
        assert.equal(line[0].percobaan, 1);
        assert.equal(line[0].maksPercobaan, 5);
        assert.ok(line[0].menit >= 1);
        assert.equal(get('SELECT COUNT(*) AS n FROM incoming_queue WHERE session_key = ?', [SESSION]).n, 1, 'the message really waits in the queue');

        run(`UPDATE incoming_queue SET created_at = datetime('now', '-16 minutes') WHERE session_key = ?`, [SESSION]);
        await bot.recoverIncoming(SESSION, transport);
        const released = said.find(([, message]) => /pesan dilepas ke CS setelah \d+ menit\/\d+ percobaan \(alasan / .test(String(message ?? '')));
        assert.ok(released, 'the release to CS says how long and how many attempts');
        assert.match(String(released[1]), /setelah 16 menit/);
        assert.equal(loadConversation(SESSION, jid).step, 'handed_over');
    } finally {
        config.bot.mode = mode;
        run('DELETE FROM incoming_queue');
    }
});

test('the AI recovery line says how many minutes the AI was unusable, even when no chat was released', async () => {
    const captured = [];
    logger.child = () => ({ info: (first, second) => captured.push([first, second]), warn() {}, error() {} });
    try {
        const { resetProbe, healAi } = await import('../src/ai-recovery.js');
        const { ollamaJson } = await import('../src/bot/classify-ollama.js');
        const { z } = await import('zod');
        resetProbe();
        const schema = z.object({ ok: z.boolean() });
        const failing = async () => ({ ok: false, status: 402, json: async () => ({ error: 'usage credits' }) });
        await withAi(() => ollamaJson({ system: 'x', user: 'y', schema }, { fetchImpl: failing })).catch(() => {});

        const okFetch = async () => ({ ok: true, json: async () => ({ message: { content: '{"ok": true}' } }) });
        const started = Date.now();
        const result = await withAi(() => healAi({ fetchImpl: okFetch, now: started + 3 * MINUTE }));
        assert.equal(result.probe, 'ok');
        const line = captured.find(([, message]) => /^AI sudah bisa dipakai lagi setelah \d+ menit$/.test(String(message ?? '')));
        assert.ok(line, 'the recovery is logged even with no chat to return');
        assert.match(String(line[1]), /setelah 3 menit/);
        assert.equal(line[0].released, 0);
    } finally {
        logger.child = originalChild;
    }
});

test('the unreadable-message hold carries its remaining minutes, and its end says how long it lasted', () => {
    const jid = fresh();
    markHandover(SESSION, jid, UNREADABLE_OWN);
    const bot = new Bot({ isActive: () => true });
    const held = [];
    bot.log.info = (first, second) => held.push([first, second]);
    return bot.handle(SESSION, { newMessageId: () => 'hold-1', send: async () => {} }, jid, { texts: ['halo kak'] }).then(() => {
        const line = held.find(([, message]) => message === 'pesan tidak dibalas bot: chat sedang dipegang CS');
        assert.ok(line, 'the hold is still logged');
        assert.ok(line[0].sisaMenit > 0, 'the remaining minutes are no longer null for an unreadable-message hold');
        assert.ok(line[0].sisaMenit <= 30);

        run(`UPDATE conversations SET handed_over_at = datetime('now', '-40 minutes') WHERE session_key = ? AND jid = ?`, [SESSION, jid]);
        const ended = [];
        releaseUnreadableHandovers(new Date(), { log: { info: (first, second) => ended.push([first, second]) } });
        const end = ended.find(([, message]) => /^hold berakhir setelah \d+ menit$/.test(String(message ?? '')));
        assert.ok(end, 'the end of the hold says how long it lasted');
        assert.match(String(end[1]), /setelah 40 menit/);
        assert.equal(end[0].menitHold, 40);
    });
});

test('a clarification says the kind of its reason and never quotes the customer message', async () => {
    fresh();
    lines.length = 0;
    await turn({ step: 'chat' }, { text: 'kaosnya' }, async () => assert.fail('no AI call for a fragment'));
    const fragment = findLine(/^klarifikasi ke-1 untuk topik /);
    assert.ok(fragment);
    assert.equal(fragment[0].jenis, 'pesan hanya potongan kata');
    assert.doesNotMatch(String(fragment[1]), /kaosnya/, 'no customer text in the log line');

    fresh();
    lines.length = 0;
    await turn({ step: 'chat' }, { text: 'sepatu' }, async () => assert.fail('no AI call'));
    const unknown = findLine(/^klarifikasi ke-\d+ untuk topik /);
    assert.ok(unknown);
    assert.equal(unknown[0].jenis, 'pesan hanya potongan kata', 'a one-word message that is not a known product');
    assert.doesNotMatch(String(unknown[1]), /sepatu/, 'no customer text in the log line');

    assert.equal(clarifyKind('hanya potongan kata', { intent: 'product_unknown' }), 'produk tidak dikenal');
    assert.equal(clarifyKind('pelanggan hanya memanggil', { intent: 'product_unknown' }), 'produk tidak dikenal');
    assert.equal(clarifyKind('hanya potongan kata', { intent: 'other', guessed: true }), 'produk tidak dikenal');
    assert.equal(clarifyKind('maksud pelanggan belum jelas', { intent: 'other' }), 'maksud tidak jelas');

    fresh();
    lines.length = 0;
    await turn({ step: 'chat' }, { text: 'Kak' }, async () => assert.fail('no AI call'));
    const call = findLine(/^klarifikasi ke-\d+ untuk topik /);
    assert.equal(call[0].jenis, 'pelanggan hanya memanggil');
});

test('the confirmation question and its expiry name the topic', async () => {
    fresh();
    lines.length = 0;
    const price = await turn({ step: 'chat' }, { text: 'harga kaosnya berapa kak?' }, async () => answer({ handover: true, reason: 'minta_cs' }));
    assert.deepEqual(texts(price.actions), [replies.confirmCs()]);
    const asked = findLine(/^menanyakan konfirmasi serah-terima ke CS \(topik /);
    assert.ok(asked);
    assert.equal(asked[0].topik, 'harga');
    assert.match(String(asked[1]), /topik harga/);

    fresh();
    lines.length = 0;
    const shipping = await turn({ step: 'chat' }, { text: 'ongkir ke jogja berapa?' }, async () => answer({ handover: true, reason: 'minta_cs' }));
    assert.equal(shipping.patch.confirm_cs_reason, 'minta bicara dengan CS');
    assert.equal(findLine(/^menanyakan konfirmasi serah-terima ke CS \(topik /)[0].topik, 'ongkir');

    fresh();
    lines.length = 0;
    saveConversation(SESSION, CUSTOMER, { step: 'chat', confirm_cs_since: '2026-12-08 18:00:00', confirm_cs_reason: 'minta bicara dengan CS', confirm_cs_asks: 1 });
    run(`UPDATE conversations SET confirm_cs_since = datetime('now', '-20 minutes') WHERE session_key = ? AND jid = ?`, [SESSION, CUSTOMER]);
    logMessage({ sessionKey: SESSION, jid: CUSTOMER, direction: 'in', waMessageId: 'topic-in', text: 'bukti transfer sudah saya kirim ya kak' });
    const expired = [];
    const sink = { info: (first, second) => expired.push([first, second]) };
    expireConfirmations(new Date(), 15, { log: sink });
    const line = expired.find(([, message]) => /^konfirmasi kedaluwarsa setelah \d+ menit \(topik /.test(String(message ?? '')));
    assert.ok(line, 'the expiry says how long it waited and its topic');
    assert.equal(line[0].topik, 'pembayaran');
    assert.ok(line[0].menit >= 20);

    assert.equal(confirmTopic('kapan pesanan selesai kak?'), 'tanggal');
    assert.equal(confirmTopic('ada diskon?'), 'harga');
    assert.equal(confirmTopic('halo kak'), 'lainnya');
    assert.equal(confirmTopic('', 'produk di luar data'), 'produk di luar data');
});

test('a repeated confirmation keeps the topic of the original question, not the word the customer answered with', async () => {
    fresh();
    lines.length = 0;
    const asked = await turn({ step: 'chat' }, { text: 'kak, harga kaos sablon dan ongkir ke Surabaya berapa?' }, async () => answer({ handover: true, reason: 'tidak_bisa_bantu' }));
    assert.equal(asked.patch.confirm_cs_topic, 'ongkir');
    assert.equal(findLine(/^menanyakan konfirmasi serah-terima ke CS \(topik /)[0].topik, 'ongkir');

    saveConversation(SESSION, CUSTOMER, { ...asked.patch });
    lines.length = 0;
    const declined = await turn(loadConversation(SESSION, CUSTOMER), { text: 'tidak' }, async () => answer({ handover: true, reason: 'tidak_bisa_bantu' }));
    const repeat = findLine(/^konfirmasi belum 30 menit, chat ditandai perlu dibalas CS tanpa bertanya lagi$/);
    assert.ok(repeat, 'the second hand-over inside thirty minutes is logged without asking again');
    assert.equal(repeat[0].topik, 'ongkir', 'the topic comes from the stored question, not from "tidak"');
    assert.equal(declined.patch.cs_needed, 'bot tidak bisa membantu (belum dikonfirmasi)');
    assert.equal(declined.patch.confirm_cs_topic, null, 'the answered question is closed');
});

test('the introduction says why it was sent before the first answer', async () => {
    fresh();
    lines.length = 0;
    const first = await turn({ step: 'new' }, { text: 'halo' }, async () => assert.fail('no AI call'));
    assert.match(texts(first.actions)[0], /chatbot AI/);
    assert.ok(findLine(/^perkenalan dikirim sebelum jawaban pertama \(alasan: chat baru\)$/));

    fresh();
    lines.length = 0;
    await turn({ step: 'new' }, { text: 'mau tanya jaket', autoGreeted: true }, async () => answer());
    assert.ok(findLine(/^perkenalan dikirim sebelum jawaban pertama \(alasan: sapaan otomatis WhatsApp Business\)$/));

    fresh();
    lines.length = 0;
    saveConversation(SESSION, CUSTOMER, { step: 'chat', name: 'Rina', introduced_at: null });
    await turn({ step: 'chat', name: 'Rina', introduced_at: null }, { text: 'masih buka kak?' }, async () => answer());
    assert.ok(findLine(/^perkenalan dikirim sebelum jawaban pertama \(alasan: chat kembali ke bot\)$/));
});

test('an unreadable store message that is treated as the greeting says so in plain words', async () => {
    const { MessageHealing } = await import('../src/message-healing.js');
    const said = [];
    const healing = new MessageHealing({
        socket: () => null,
        reconnect: () => {},
        log: { info: (first, second) => said.push([first, second]), warn() {} },
        clock: () => Date.now(),
        likelyAuto: () => ({ auto: true, reason: 'chat baru' }),
    });
    const pending = { key: { id: 'auto-x', remoteJid: CUSTOMER, fromMe: true }, since: Date.now(), requests: 0, error: { message: 'No matching sessions found' } };
    healing.state.pending.push(pending);
    healing.autoOwn(pending);
    const line = said.find(([, message]) => /^pesan otomatis toko tidak terbaca, diabaikan sebagai sapaan \(alasan: chat baru\)$/.test(String(message ?? '')));
    assert.ok(line, 'the decision is logged in plain words with its reason');
    assert.equal(line[0].alasan, 'chat baru');
});
