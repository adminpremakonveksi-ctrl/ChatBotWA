import './setup.js';

import assert from 'node:assert/strict';
import test from 'node:test';
import Database from 'better-sqlite3';

import { MessageHealing } from '../src/message-healing.js';
import { Bot } from '../src/bot/bot.js';
import { isAutoMessage, storeMessageLooksAuto } from '../src/bot/auto-messages.js';
import { askChat, chatTurn, confirmAnswer } from '../src/bot/chat.js';
import { csQuietMinutes } from '../src/bot/handover-reasons.js';
import { replies, resetTemplate, updateTemplate } from '../src/bot/replies.js';
import {
    expireConfirmations, loadConversation, logMessage, markHandover, releaseCsLocks,
    saveConversation, confirmStats, messagesOf, releaseUnreadableHandovers,
} from '../src/bot/store.js';
import { config } from '../src/config.js';
import { get, run } from '../src/db.js';
import { runMigrations } from '../src/migrations.js';
import { listActivity } from '../src/activity.js';

const media = { has: () => false };
const answer = (over = {}) => ({ reply: 'Siap kak.', send: [], handover: false, reason: '', note: '', name: '', ...over });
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
const SESSION = 'utama';
const CUSTOMER = '6281234000001@s.whatsapp.net';
const MINUTE = 60000;

const PHONE_SALAM = 'Halo kak 👋🏻! Saya ANGGUN, Narahubung Prema Konveksi. Sebelumnya ini dengan kak siapa dan darimana ya? Rencana mau pesan/tanya-tanya produk apa nih?';
const PHONE_AWAY = 'Terima kasih telah menghubungi Prema Konveksi. Mohon menunggu ya kak, pesan kakak akan segera kami respon ketika customer service online kembali. Jam kerja customer service (fast response), adalah pukul 08.30 sd 17.00';
const STRANGER = 'Halo, ini pesan otomatis toko yang teksnya sudah diganti pemilik sama sekali.';

const fresh = (jid = CUSTOMER) => {
    run('DELETE FROM conversations');
    run('DELETE FROM message_log');
    run('DELETE FROM activity_log');
    saveConversation(SESSION, jid, { step: 'new' });
    return jid;
};
const customerWrote = (jid = CUSTOMER, minutesAgo = 0, text = 'halo kak') => {
    logMessage({ sessionKey: SESSION, jid, direction: 'in', waMessageId: `in-${Math.random()}`, text });
    if (minutesAgo) run(`UPDATE message_log SET created_at = datetime('now', ?) WHERE session_key = ? AND jid = ? AND direction = 'in'`, [`-${minutesAgo} minutes`, SESSION, jid]);
};
const csWrote = (jid = CUSTOMER, text = 'Halo kak, saya Anggun dari CS') => logMessage({ sessionKey: SESSION, jid, direction: 'cs', waMessageId: `cs-${Math.random()}`, text });
const unreadable = (jid = CUSTOMER) => ({ key: { id: `u-${Math.random()}`, remoteJid: jid, fromMe: true }, err: Object.assign(new Error('No matching sessions found for message'), { senderJid: '6281999911895:66@s.whatsapp.net' }) });
const healingOf = (onUnresolved = () => {}) => new MessageHealing({
    socket: () => null,
    reconnect: () => {},
    log: { info: () => {}, warn: () => {} },
    clock: () => Date.now(),
    likelyAuto: (pending) => {
        const reason = storeMessageLooksAuto(SESSION, pending.key.remoteJid, pending.since);
        return { auto: Boolean(reason), reason };
    },
    onUnresolvedOwn: (key) => onUnresolved(key),
});
const turn = (conversation, input, ask = async () => answer()) =>
    withAi(() => chatTurn(conversation, { who: 'flow-test', sessionKey: SESSION, jid: CUSTOMER, ...input }, { media, ask }));

test.afterEach(() => {
    for (const key of ['confirmCs', 'confirmCsAgain', 'clarifyIntent', 'retypeMessage', 'waitForCs']) resetTemplate(key);
    config.bot.csReplyQuietMinutes = 60;
});

test('the two real WhatsApp Business texts are recognised and never take over a chat', () => {
    assert.equal(confirmAnswer('iya'), 'yes');
    assert.equal(confirmAnswer('nggak usah'), 'no');
    assert.equal(confirmAnswer('hmm'), 'unclear');
    assert.equal(confirmAnswer('mau tanya ukuran'), 'other');

    assert.ok(isAutoMessage(PHONE_SALAM));
    assert.ok(isAutoMessage(PHONE_AWAY));
    assert.ok(isAutoMessage(STRANGER) === false, 'the strong markers are the bonus, not the rule');

    fresh();
    const bot = new Bot({ isActive: () => true });
    bot.onOwnMessage(SESSION, { jid: CUSTOMER, id: 'auto-1', text: PHONE_SALAM });
    bot.onOwnMessage(SESSION, { jid: CUSTOMER, id: 'auto-2', text: PHONE_AWAY });
    assert.equal(loadConversation(SESSION, CUSTOMER).step, 'new', 'neither automatic message is CS');
});

test('two unreadable store messages right after a new customer "halo" are the automatic greeting: no hold, no handover, the bot answers', async () => {
    const jid = fresh();
    customerWrote(jid);
    const handed = [];
    const healing = healingOf((key) => handed.push(key.id));
    healing.start();
    try {
        for (let i = 0; i < 2; i++) healing.failed(unreadable(jid));
        assert.equal(healing.waitingForOwn(jid, (value) => value, () => false), false, 'no hold');
        healing.tick();
        assert.deepEqual(handed, [], 'no handover');
        assert.equal(loadConversation(SESSION, jid).step, 'new', 'the chat is still the bot’s');
    } finally {
        healing.stop();
    }

    const turnResult = await turn({ step: 'new' }, { text: 'halo', autoGreeted: true });
    assert.match(texts(turnResult.actions)[0], /chatbot AI/, 'the bot answers with its own introduction');
});

test('an unreadable store message ten minutes after the customer, in a chat CS already answered, still holds and hands over', () => {
    const jid = fresh();
    saveConversation(SESSION, jid, { step: 'chat', name: 'Rina' });
    csWrote(jid, 'Halo kak Rina, saya bantu ya');
    customerWrote(jid, 10, 'kaosnya jadi berapa lama?');
    assert.equal(storeMessageLooksAuto(SESSION, jid), null, 'a real CS chat is not automation');

    const handed = [];
    const healing = healingOf((key) => handed.push(key.id));
    healing.start();
    try {
        const pending = unreadable(jid);
        healing.failed(pending);
        assert.equal(healing.waitingForOwn(jid, (value) => value, () => false), true, 'the reply is held for three minutes');
        healing.clock = () => Date.now() + 4 * MINUTE;
        healing.handoverOwn(healing.state.pending[0]);
        assert.deepEqual(handed, [pending.key.id]);
    } finally {
        healing.stop();
    }
});

test('an unreadable store message thirty seconds after the customer is the automatic one even in a chat CS answered before', () => {
    const jid = fresh();
    saveConversation(SESSION, jid, { step: 'chat' });
    csWrote(jid, 'Saya bantu ya kak');
    customerWrote(jid, 0);
    assert.equal(storeMessageLooksAuto(SESSION, jid), 'dalam 120 detik setelah pesan pelanggan', 'the timing decides before the CS row, so an automatic message never extends the lock');

    const human = fresh('6281234000010@s.whatsapp.net');
    saveConversation(SESSION, human, { step: 'chat' });
    csWrote(human, 'Saya bantu ya kak');
    customerWrote(human, 10, 'kaosnya jadi berapa lama?');
    assert.equal(storeMessageLooksAuto(SESSION, human), null, 'ten minutes later the same chat gets a person');
});

test('a changed automatic text is still handled by the timing rule, readable or unreadable', async () => {
    const readable = fresh();
    saveConversation(SESSION, readable, { step: 'chat' });
    customerWrote(readable);
    const bot = new Bot({ isActive: () => true });
    bot.onOwnMessage(SESSION, { jid: readable, id: 'stranger-1', text: STRANGER });
    assert.equal(loadConversation(SESSION, readable).step, 'chat', 'a readable automatic message seconds after the customer is not CS');
    assert.equal(get(`SELECT COUNT(*) AS n FROM message_log WHERE jid = ? AND direction = 'cs'`, [readable]).n, 0);
    assert.equal(storeMessageLooksAuto(SESSION, readable), 'dalam 120 detik setelah pesan pelanggan');

    const unreadableChat = fresh('6281234000002@s.whatsapp.net');
    customerWrote(unreadableChat);
    assert.equal(storeMessageLooksAuto(SESSION, unreadableChat), 'chat baru', 'an unreadable store message in a brand-new chat is the automatic greeting');

    const later = fresh('6281234000003@s.whatsapp.net');
    saveConversation(SESSION, later, { step: 'chat' });
    customerWrote(later, 10, 'masih di sana kak?');
    assert.equal(storeMessageLooksAuto(SESSION, later), null, 'ten minutes later a store message is a person');
});

test('a human reply ten minutes later takes over as before', () => {
    const jid = fresh();
    saveConversation(SESSION, jid, { step: 'chat' });
    customerWrote(jid, 10);
    const bot = new Bot({ isActive: () => true });
    bot.onOwnMessage(SESSION, { jid, id: 'human-1', text: 'Halo kak, ini Anggun. Ada yang bisa dibantu?' });
    assert.equal(loadConversation(SESSION, jid).step, 'handed_over');
    assert.equal(loadConversation(SESSION, jid).handover_reason, 'CS membalas');
});

test('a CS reply no longer silences the bot for a day: the lock ends after csReplyQuietMinutes (31 CS replies, 11 chats went silent, 2026-12-08)', () => {
    const jid = fresh();
    saveConversation(SESSION, jid, { step: 'chat', name: 'Rina' });
    markHandover(SESSION, jid, 'CS membalas');
    assert.equal(csQuietMinutes(), 60);

    const at = (minutes) => new Date(Date.now() + minutes * MINUTE);
    assert.equal(loadConversation(SESSION, jid, at(20)).step, 'handed_over', 'inside the hour the bot stays quiet');
    assert.equal(loadConversation(SESSION, jid, at(61)).step, 'chat', 'CS replied at 08:43, the customer at 18:59 is answered');

    saveConversation(SESSION, jid, { step: 'handed_over', handover_reason: 'CS membalas' });
    run(`UPDATE conversations SET handed_over_at = datetime('now', '-90 minutes') WHERE session_key = ? AND jid = ?`, [SESSION, jid]);
    run('DELETE FROM activity_log');
    assert.deepEqual(releaseCsLocks(), [jid]);
    assert.equal(loadConversation(SESSION, jid).step, 'chat');
    assert.ok(listActivity({ source: 'pemulihan' }).some((entry) => /bot kembali menjawab/.test(entry.action)));
});

test('a console takeover still holds the bot until the owner releases it', () => {
    const jid = fresh();
    markHandover(SESSION, jid, 'diambil alih dari konsol');
    assert.equal(loadConversation(SESSION, jid, new Date(Date.now() + 2 * 60 * MINUTE)).step, 'handed_over');
    assert.deepEqual(releaseCsLocks(), []);
});

test('a console takeover never expires by itself, not even after the 24 hours of handoverHours', () => {
    const jid = fresh();
    markHandover(SESSION, jid, 'diambil alih dari konsol');
    const held = get('SELECT handed_over_at FROM conversations WHERE jid = ?', [jid]).handed_over_at;
    const at = (hours) => new Date(Date.parse(`${held.replace(' ', 'T')}Z`) + hours * 60 * MINUTE);
    const handoverHours = config.bot.handoverHours;

    assert.ok(handoverHours < 25);
    assert.equal(loadConversation(SESSION, jid, at(handoverHours + 1)).step, 'handed_over', 'the owner has not released it yet');
    assert.equal(loadConversation(SESSION, jid, at(25)).step, 'handed_over');
    assert.deepEqual(releaseCsLocks(at(25)), []);
    assert.deepEqual(releaseUnreadableHandovers(at(25)), []);
});

test('the bot asks the customer before handing over to CS, and only "ya" hands the chat over (2026-12-08)', async () => {
    fresh();
    const asked = [];
    const ask = async (input) => { asked.push(input); return answer({ handover: true, reason: 'minta_cs' }); };
    const price = await turn({ step: 'chat' }, { text: 'Sekarang kami butuh harga nya kak, sama ongkir nya berapa?' }, ask);

    assert.deepEqual(texts(price.actions), [replies.confirmCs()], 'one fixed question, no AI text and no handover');
    assert.equal(price.actions.some((action) => action.type === 'handover'), false);
    assert.equal(price.patch.confirm_cs_reason, 'minta bicara dengan CS');
    assert.match(price.patch.confirm_cs_since, /^\d{4}/);
    assert.equal(price.patch.cs_needed, null, 'nothing is marked before the customer answers');
    assert.equal(asked.length, 1, 'one message is still one AI call');

    const yes = await turn({ ...price.patch, step: 'chat' }, { text: 'iya', confirm_cs_since: price.patch.confirm_cs_since, confirm_cs_reason: price.patch.confirm_cs_reason }, async () => assert.fail('the answer costs no AI call'));
    assert.deepEqual(texts(yes.actions), [replies.waitForCs()]);
    assert.equal(yes.actions.at(-1).type, 'handover');
    assert.equal(yes.patch.confirm_cs_since, null);

    assert.equal(confirmStats().ya >= 1, true);
});

test('"nggak usah" keeps the chat with the bot and marks nothing', async () => {
    fresh();
    const conversation = { step: 'chat', confirm_cs_since: new Date().toISOString().slice(0, 19).replace('T', ' '), confirm_cs_reason: 'minta bicara dengan CS', confirm_cs_asks: 1 };
    const no = await turn(conversation, { text: 'nggak usah' }, async () => answer({ reply: 'Siap kak, saya bantu jelaskan dulu.' }));
    assert.equal(no.patch.confirm_cs_since, null);
    assert.equal(no.patch.cs_needed, null);
    assert.ok(!no.actions.some((action) => action.type === 'handover'));
    assert.equal(texts(no.actions).includes(replies.waitForCs()), false);
});

test('a customer who asks for a person is handed over at once, without the question', async () => {
    fresh();
    const human = await turn({ step: 'chat' }, { text: 'mau bicara dengan CS' }, async () => assert.fail('no AI call'));
    assert.deepEqual(texts(human.actions), [replies.waitForCs()]);
    assert.equal(human.actions.at(-1).type, 'handover');
});

test('a transfer proof goes through the same confirmation question', async () => {
    fresh();
    const proof = await turn({ step: 'chat' }, { text: 'Bukti transfer Rp1.633.000' }, async () => answer({ handover: true, reason: 'lainnya' }));
    assert.deepEqual(texts(proof.actions), [replies.confirmCs()]);
    assert.equal(proof.actions.some((action) => action.type === 'handover'), false);
});

test('an unanswered confirmation expires after fifteen minutes: the chat is marked for CS, with no lock and no message', async () => {
    const jid = fresh();
    saveConversation(SESSION, jid, { step: 'chat', confirm_cs_since: '2026-12-08 18:00:00', confirm_cs_reason: 'minta bicara dengan CS', confirm_cs_asks: 1 });
    run(`UPDATE conversations SET confirm_cs_since = datetime('now', '-16 minutes') WHERE session_key = ? AND jid = ?`, [SESSION, jid]);
    run('DELETE FROM message_log');

    assert.deepEqual(expireConfirmations().map((row) => row.jid), [jid]);

    const row = get('SELECT step, handover_reason, cs_needed, confirm_cs_since FROM conversations WHERE jid = ?', [jid]);
    assert.equal(row.step, 'chat', 'no hand-over, no lock');
    assert.equal(row.handover_reason, null);
    assert.match(row.cs_needed, /belum dikonfirmasi/);
    assert.equal(row.confirm_cs_since, null);
    assert.equal(confirmStats().kedaluwarsa >= 1, true);
    assert.equal(messagesOf(SESSION, jid).length, 0, 'no message was sent');
});

test('a customer writing something else while the confirmation waits is answered normally', async () => {
    fresh();
    const conversation = { step: 'chat', confirm_cs_since: new Date().toISOString().slice(0, 19).replace('T', ' '), confirm_cs_reason: 'minta bicara dengan CS', confirm_cs_asks: 1 };
    const other = await turn(conversation, { text: 'berat kaosnya berapa kak?' }, async () => answer({ reply: 'Ada S sampai XL kak.' }));
    assert.deepEqual(texts(other.actions), [`Ada S sampai XL kak.\n\n${replies.askName()}`], 'the answer is normal, plus the name question the chat still needs');
    assert.equal(other.patch.confirm_cs_since, null);
    assert.equal(other.patch.cs_needed, null);
});

test('asking again within thirty minutes marks the chat without repeating the question', async () => {
    fresh();
    const conversation = { step: 'chat', confirm_cs_asked_at: new Date().toISOString().slice(0, 19).replace('T', ' '), confirm_cs_asks: 1 };
    const again = await turn(conversation, { text: 'jadi harganya berapa kak?' }, async () => answer({ handover: true, reason: 'minta_cs' }));
    assert.equal(texts(again.actions).includes(replies.confirmCs()), false, 'the same question is not repeated');
    assert.match(again.patch.cs_needed, /belum dikonfirmasi/);
    assert.ok(!again.actions.some((action) => action.type === 'handover'));
});

test('an unclear answer to the confirmation is asked once more, then the chat is marked', async () => {
    fresh();
    const first = { step: 'chat', confirm_cs_since: new Date().toISOString().slice(0, 19).replace('T', ' '), confirm_cs_reason: 'minta bicara dengan CS', confirm_cs_asks: 1 };
    const unclear = await turn(first, { text: 'hmm' });
    assert.deepEqual(texts(unclear.actions), [replies.confirmCsAgain()]);
    assert.equal(unclear.patch.confirm_cs_asks, 2);

    const second = { ...first, confirm_cs_asks: 2 };
    const done = await turn(second, { text: 'bisa ga?' });
    assert.deepEqual(texts(done.actions), [], 'no more questions');
    assert.match(done.patch.cs_needed, /belum dikonfirmasi/);
    assert.equal(done.patch.confirm_cs_since, null);
});

test('the customer is never left silent: a single call, a fragment and an unknown product all get an answer or a question', async () => {
    fresh();
    const kak = await turn({ step: 'chat' }, { text: 'Kak' }, async () => assert.fail('no AI call for a call word'));
    assert.deepEqual(texts(kak.actions), [replies.clarifyIntent()]);

    const minn = await turn({ step: 'chat' }, { text: 'minn' }, async () => assert.fail('no AI call'));
    assert.deepEqual(texts(minn.actions), [replies.clarifyIntent()]);

    const unknown = await turn({ step: 'chat' }, { text: 'workshit min bisa buat ga ya' }, async () => answer({ reply: 'Untuk produk itu nanti dicek CS ya kak 🙏' }));
    assert.equal(texts(unknown.actions).length, 1, 'the AI answers, nothing stays silent');
});

test('two clarifications on the same topic, then the CS question', async () => {
    fresh();
    const one = await turn({ step: 'chat' }, { text: 'hmm' });
    assert.deepEqual(texts(one.actions), [replies.clarifyIntent()]);
    assert.equal(one.patch.clarify_count, 1);

    const two = await turn({ step: 'chat', clarify_count: 1, clarify_topic: one.patch.clarify_topic }, { text: 'hmm' });
    assert.deepEqual(texts(two.actions), [replies.clarifyIntent()]);
    assert.equal(two.patch.clarify_count, 2);

    const three = await turn({ step: 'chat', clarify_count: 2, clarify_topic: one.patch.clarify_topic }, { text: 'hmm' });
    assert.deepEqual(texts(three.actions), [replies.confirmCs()], 'after two clarifications the CS question comes');
    assert.match(three.patch.confirm_cs_since, /^\d{4}/);
});

test('a voice note is answered with a request to type, and a sticker alone is recorded but not answered', async () => {
    fresh();
    const voice = await turn({ step: 'chat' }, { text: '', hasAudio: true, attachments: [{ kind: 'suara' }] }, async () => assert.fail('no AI call'));
    assert.deepEqual(texts(voice.actions), [replies.voiceNote()]);

    const sticker = await turn({ step: 'chat' }, { text: '', attachments: [{ kind: 'stiker' }] }, async () => assert.fail('no AI call'));
    assert.deepEqual(sticker.actions, []);
});

test('a message the bot cannot read is answered with one request to type it again, once per ten minutes', async () => {
    fresh();
    const picture = await turn({ step: 'chat' }, { text: '', hasImage: true, attachments: [{ kind: 'gambar' }] }, async () => assert.fail('no AI call'));
    assert.deepEqual(texts(picture.actions), [replies.retypeMessage()]);
    assert.match(picture.patch.retype_at, /^\d{4}/);

    const again = await turn({ step: 'chat', retype_at: picture.patch.retype_at }, { text: '', hasImage: true, attachments: [{ kind: 'gambar' }] });
    assert.deepEqual(again.actions, [], 'the request is not repeated within ten minutes');
});

test('no computed price is ever spoken by the code path that hands a price question to CS', () => {
    const text = replies.waitForCs();
    assert.doesNotMatch(text, /Rp|ribu|juta|\d{3}/);
    assert.doesNotMatch(replies.confirmCs(), /Rp|ribu|juta/);
});

test('the CS quiet minutes are editable between 5 and 1440, saved at once', async () => {
    const { currentSettings, updateSettings } = await import('../src/settings.js');
    const before = config.bot.csReplyQuietMinutes;
    try {
        assert.equal(updateSettings({ csReplyQuietMinutes: 90 }).csReplyQuietMinutes, 90);
        assert.equal(currentSettings().csReplyQuietMinutes, 90);
        assert.throws(() => updateSettings({ csReplyQuietMinutes: 4 }), /5-1440/);
        assert.throws(() => updateSettings({ csReplyQuietMinutes: 1441 }), /5-1440/);
        assert.equal(csQuietMinutes(), 90);
    } finally {
        updateSettings({ csReplyQuietMinutes: before });
    }
});

test('migration 033 releases the chats a CS reply locked for a day, and keeps a real CS chat that is still inside the hour', () => {
    const fresh = new Database(':memory:');
    try {
        runMigrations(fresh);
        const insert = fresh.prepare(`INSERT INTO conversations (session_key, jid, step, handover_reason, handed_over_at, created_at, updated_at) VALUES ('utama', ?, 'handed_over', 'CS membalas', datetime('now', ?), '2026-12-01 08:00:00', '2026-12-01 08:00:00')`);
        insert.run('old@s.whatsapp.net', '-10 hours');
        insert.run('fresh@s.whatsapp.net', '-20 minutes');
        fresh.prepare(`DELETE FROM migrations WHERE id = '033_cs_reply_lock_minutes'`).run();
        runMigrations(fresh);

        const rows = Object.fromEntries(fresh.prepare('SELECT jid, step, handover_reason FROM conversations').all().map((row) => [row.jid, row]));
        assert.equal(rows['old@s.whatsapp.net'].step, 'new', 'the morning CS reply no longer silences the bot at night');
        assert.equal(rows['old@s.whatsapp.net'].handover_reason, null);
        assert.equal(rows['fresh@s.whatsapp.net'].step, 'handed_over', 'a lock still inside the hour stays');
    } finally {
        fresh.close();
    }
});

test('migration 035 returns the chats that were held by an unreadable store message or by an automatic message, keeping their history', () => {
    const fresh = new Database(':memory:');
    try {
        runMigrations(fresh);
        const insert = fresh.prepare(`INSERT INTO conversations (session_key, jid, step, name, handover_reason, handed_over_at, created_at, updated_at) VALUES ('utama', ?, 'handed_over', ?, ?, '2026-12-08 09:00:00', '2026-12-01 08:00:00', '2026-12-01 08:00:00')`);
        insert.run('unreadable@s.whatsapp.net', 'Rina', 'pesan perangkat toko belum terbaca');
        insert.run('auto@s.whatsapp.net', 'Budi', 'CS membalas');
        insert.run('human@s.whatsapp.net', 'Dewi', 'CS membalas');
        fresh.prepare(`INSERT INTO message_log (session_key, jid, direction, text, created_at) VALUES ('utama', 'auto@s.whatsapp.net', 'cs', ?, '2026-12-08 09:00:00')`).run(PHONE_AWAY);
        fresh.prepare(`INSERT INTO message_log (session_key, jid, direction, text, created_at) VALUES ('utama', 'human@s.whatsapp.net', 'cs', 'Halo kak, ini Anggun. Mau berapa pcs?', '2026-12-08 09:00:00')`).run();
        fresh.prepare(`DELETE FROM migrations WHERE id = '035_release_holds_that_were_never_cs'`).run();
        runMigrations(fresh);

        const rows = Object.fromEntries(fresh.prepare('SELECT jid, step, handover_reason, name FROM conversations').all().map((row) => [row.jid, row]));
        assert.equal(rows['unreadable@s.whatsapp.net'].step, 'chat', 'the unreadable-message hold goes back to the bot');
        assert.equal(rows['unreadable@s.whatsapp.net'].name, 'Rina', 'the history stays');
        assert.equal(rows['auto@s.whatsapp.net'].step, 'chat', 'a chat silenced by an automatic message goes back to the bot');
        assert.equal(rows['auto@s.whatsapp.net'].handover_reason, null);
        assert.equal(rows['human@s.whatsapp.net'].step, 'handed_over', 'a real CS reply keeps its chat');
        assert.equal(rows['human@s.whatsapp.net'].handover_reason, 'CS membalas');
    } finally {
        fresh.close();
    }
});

test('the dashboard shows the CS quiet minutes and counts the confirmations of the last day', async () => {
    const fs = await import('node:fs');
    const page = fs.readFileSync(new URL('../src/console.html', import.meta.url), 'utf8');
    assert.match(page, /name="csReplyQuietMinutes"/);
    assert.match(page, /'handoverHours', 'csReplyQuietMinutes'/);
    assert.match(page, /i\.confirmations/);
    assert.match(page, /perlu dibalas CS \(belum dikonfirmasi\)/i);
    for (const key of ['confirmCs', 'confirmCsAgain', 'clarifyIntent', 'retypeMessage', 'askName']) {
        assert.ok(page.includes(`'${key}'`), `${key} is editable on Sapaan & pesan`);
    }

    const { app } = await import('../src/index.js');
    const { once } = await import('node:events');
    run('DELETE FROM message_log');
    saveConversation(SESSION, CUSTOMER, { step: 'chat' });
    markHandover(SESSION, CUSTOMER, 'CS membalas');
    const server = app.listen(0, '127.0.0.1');
    try {
        await once(server, 'listening');
        const info = await fetch(`http://127.0.0.1:${server.address().port}/info`).then((response) => response.json());
        assert.equal(info.csReplyQuietMinutes, csQuietMinutes());
        assert.ok(info.confirmations && typeof info.confirmations.ya === 'number');
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
});

test('a CS reply at 17:20 silences the bot at 17:40 but not at 18:30, so the night guard is never muted by the daytime CS', () => {
    const jid = fresh();
    saveConversation(SESSION, jid, { step: 'chat', name: 'Rina' });
    markHandover(SESSION, jid, 'CS membalas');
    const repliedAt = get('SELECT handed_over_at FROM conversations WHERE jid = ?', [jid]).handed_over_at;
    const at = (minutes) => new Date(Date.parse(`${repliedAt.replace(' ', 'T')}Z`) + minutes * MINUTE);

    assert.equal(loadConversation(SESSION, jid, at(20)).step, 'handed_over', '17:40 is still inside the hour');
    assert.equal(loadConversation(SESSION, jid, at(70)).step, 'chat', '18:30 is answered again');

    saveConversation(SESSION, jid, { step: 'handed_over', handover_reason: 'CS membalas' });
    run(`UPDATE conversations SET handed_over_at = datetime('now', '-30 minutes') WHERE session_key = ? AND jid = ?`, [SESSION, jid]);
    markHandover(SESSION, jid, 'CS membalas');
    const extended = get('SELECT handed_over_at FROM conversations WHERE jid = ?', [jid]).handed_over_at;
    assert.notEqual(extended, null, 'every new CS reply starts the hour again');
    assert.equal(loadConversation(SESSION, jid, new Date(Date.parse(`${extended.replace(' ', 'T')}Z`) + 30 * MINUTE)).step, 'handed_over', 'the lock counts from the last CS reply');
});

test('the silence log line says the remaining minutes of a CS lock and the time of the last CS reply', async () => {
    const jid = fresh();
    saveConversation(SESSION, jid, { step: 'chat' });
    markHandover(SESSION, jid, 'CS membalas');
    const lines = [];
    const bot = new Bot({ isActive: () => true });
    bot.log.info = (fields, message) => lines.push({ fields, message });
    await bot.handle(SESSION, { newMessageId: () => 'held-1', send: async () => {} }, jid, { texts: ['halo kak'] });
    const line = lines.find((entry) => entry.message === 'pesan tidak dibalas bot: chat sedang dipegang CS');
    assert.ok(line, 'the hold is logged with its reason');
    assert.equal(line.fields.alasan, 'CS membalas');
    assert.ok(line.fields.sisaMenit > 0, 'the remaining minutes are in the line');
    assert.equal(line.fields.balasanCsTerakhir, get('SELECT handed_over_at FROM conversations WHERE jid = ?', [jid]).handed_over_at);
});

test('nothing depends on the automatic message existing, its text, or its order (owner, 2026-12-08)', async () => {
    const noAuto = await turn({ step: 'new' }, { text: 'halo', who: 't-noauto' });
    assert.match(texts(noAuto.actions)[0], /chatbot AI/, 'a new customer with no store message at all is introduced');
    assert.equal(noAuto.actions.some((action) => action.type === 'handover'), false);

    const readable = fresh();
    saveConversation(SESSION, readable, { step: 'chat' });
    customerWrote(readable);
    new Bot({ isActive: () => true }).onOwnMessage(SESSION, { jid: readable, id: 'foreign-readable', text: 'Pesan toko yang teksnya benar-benar berbeda dan tidak dikenali bot.' });
    assert.equal(loadConversation(SESSION, readable).step, 'chat', 'a readable automatic message with unknown wording does not hand over');

    const unreadableChat = fresh('6281234000009@s.whatsapp.net');
    customerWrote(unreadableChat);
    assert.equal(storeMessageLooksAuto(SESSION, unreadableChat), 'chat baru', 'an unreadable one is handled by the timing rule');
});

test('a customer sticker is recorded in the log, even though the bot does not answer it', async () => {
    const jid = fresh();
    const bot = new Bot({ isActive: () => true, chat: async () => ({ actions: [], patch: { step: 'chat' } }), debounceMs: 0 });
    bot.onIncoming(SESSION, { newMessageId: () => 'sticker-1', send: async () => {} }, { jid, id: 'sticker-in-1', text: '', attachment: { kind: 'stiker' } });
    await new Promise((resolve) => setTimeout(resolve, 30));
    await bot.drain();
    assert.equal(get(`SELECT COUNT(*) AS n FROM message_log WHERE jid = ? AND direction = 'in'`, [jid]).n, 1, 'the sticker is kept in the chat log');
});

test('the prompt tells the AI to ask a clear question instead of guessing, and never to hand over without a reason', async () => {
    let system = '';
    const fetchImpl = async (url, options) => {
        system = JSON.parse(options.body).messages[0].content;
        return { ok: true, json: async () => ({ message: { content: JSON.stringify({ pikir: { fakta: 'x', belum_tahu: '' }, balasan: 'Siap kak', kirim: [], serahkan_cs: false, alasan: '', catatan_cs: '', nama_pelanggan: '', produk: '', terjawab: [] }) } }) };
    };
    await withAi(() => askChat({ text: 'halo kak' }, { media, fetchImpl }));
    assert.match(system, /Tidak yakin maksud pelanggan atau produknya mirip beberapa: tanyakan satu pertanyaan jelas, jangan menebak/);
    const rules = system.slice(0, system.indexOf('DATA TOKO:'));
    assert.ok(rules.length / 3.6 < 1400, `rules and format are ${Math.round(rules.length / 3.6)} tokens`);
});
