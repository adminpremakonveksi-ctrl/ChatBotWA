import './setup.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import Database from 'better-sqlite3';
import { Bot } from '../src/bot/bot.js';
import { chatTurn } from '../src/bot/chat.js';
import { config } from '../src/config.js';
import { get, run } from '../src/db.js';
import { runMigrations } from '../src/migrations.js';
import { listTemplates, replies, resetTemplate, updateTemplate, withFooter, withIdentity } from '../src/bot/replies.js';
import { loadConversation, markHandover, releaseUnreadableHandovers, resetConversation, saveConversation } from '../src/bot/store.js';
import { UNREADABLE_OWN } from '../src/bot/handover-reasons.js';

const media = { has: () => false };
const FOOTER = '_Dikirim oleh Mawar, chatbot Prema_';
const answer = (over = {}) => ({ reply: 'Siap kak, kaosnya mau bahan apa?', send: [], handover: false, reason: '', note: '', name: '', ...over });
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
const turn = (conversation, input, ask = async () => answer()) => withAi(() => chatTurn(conversation, { who: 'intro-test', ...input }, { media, ask }));
const restore = () => {
    for (const key of ['welcome', 'introBot', 'reintroBot', 'footer', 'greetUnknown', 'greetKnown', 'askName']) resetTemplate(key);
    updateTemplate('footer', '');
};

test.afterEach(() => restore());

test('the footer is a template the shop can edit and empty, listed with the other greetings', () => {
    const footer = listTemplates().find((template) => template.key === 'footer');
    assert.ok(footer);
    assert.equal(footer.optional, true);
    assert.equal(footer.group, 'Sapaan');
    assert.equal(footer.default, '_Dikirim oleh {bot}, chatbot Prema_');
    assert.deepEqual(footer.vars, ['bot', 'cs']);
    for (const key of ['introBot', 'reintroBot']) assert.equal(listTemplates().find((template) => template.key === key).optional, true);

    assert.throws(() => updateTemplate('footer', 'Dikirim oleh {produk}'), /tidak bisa dipakai/);
    updateTemplate('footer', '');
    assert.equal(withFooter('Halo kak'), 'Halo kak', 'empty switches it off');
});

test('every text gets the footer once, with the bot name filled in, and an edit is used at once', () => {
    resetTemplate('footer');
    assert.equal(withFooter('Halo kak, ada yang bisa dibantu?'), `Halo kak, ada yang bisa dibantu?\n\n${FOOTER}`);
    assert.equal(withFooter(`Halo kak\n\n${FOOTER}`), `Halo kak\n\n${FOOTER}`, 'never twice');
    assert.equal(withFooter('Halo kak\n\n\n'), `Halo kak\n\n${FOOTER}`, 'trailing blank lines do not pile up');
    assert.equal(withFooter(''), '');
    assert.equal(withFooter('   '), '   ');
    assert.equal(withFooter(undefined), '');

    updateTemplate('footer', 'Balasan otomatis dari {bot}, bukan {cs}');
    assert.equal(withFooter('Siap kak'), 'Siap kak\n\nBalasan otomatis dari Mawar, bukan Anggun');
});

test('the bot sends the footer with each text to the customer, but the chat history and owner notices stay clean', async () => {
    run('DELETE FROM conversations');
    run('DELETE FROM message_log');
    resetTemplate('footer');
    const sent = [];
    let counter = 0;
    const transport = { newMessageId: () => `FOOT-${++counter}`, send: async (jid, action, id) => { sent.push({ jid, action, id }); } };
    const mode = config.bot.mode;
    config.bot.mode = 'ai';
    try {
        const bot = new Bot({
            isActive: () => true,
            debounceMs: 0,
            chat: async () => ({ actions: [{ type: 'text', text: 'Halo kak, saya Mawar.' }, { type: 'text', text: 'Mau pesan apa kak?' }], patch: { step: 'chat' } }),
        });
        const jid = '6281234700001@s.whatsapp.net';
        bot.onIncoming('utama', transport, { jid, id: 'FOOT-IN-1', text: 'halo' });
        await new Promise((resolve) => setTimeout(resolve, 30));
        await bot.drain();

        const texts = sent.filter((item) => item.jid === jid).map((item) => item.action.text);
        assert.deepEqual(texts, [`Halo kak, saya Mawar.\n\n${FOOTER}`, `Mau pesan apa kak?\n\n${FOOTER}`]);

        const logged = get(`SELECT GROUP_CONCAT(text, '|') AS joined FROM message_log WHERE jid = ? AND direction = 'out'`, [jid]).joined;
        assert.equal(logged.includes('chatbot Prema'), false, 'the history the AI reads has no footer');
        assert.match(logged, /Halo kak, saya Mawar\./);

        await bot.sendNotice('utama', transport, '6281999911895@s.whatsapp.net', 'Rekap pagi: 3 chat');
        const notice = sent.find((item) => item.jid === '6281999911895@s.whatsapp.net');
        assert.equal(notice.action.text, 'Rekap pagi: 3 chat', 'messages to the owner carry no footer');
    } finally {
        config.bot.mode = mode;
    }
});

test('the first reply always says who is talking: the greeting names the chatbot, or a short introduction comes first', async () => {
    const hello = await turn({ step: 'new' }, { text: 'halo kak' });
    assert.equal(hello.actions.filter((action) => action.type === 'text').length, 1);
    assert.match(hello.actions[0].text, /chatbot AI/, 'the shipped greeting names the chatbot');
    assert.doesNotMatch(hello.actions[0].text, /Narahubung/);
    assert.match(hello.patch.introduced_at, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);

    updateTemplate('welcome', 'Halo kak 👋 Selamat datang di Prema Konveksi. Ada yang bisa dibantu?');
    const edited = await turn({ step: 'new' }, { text: 'halo kak' });
    assert.deepEqual(texts(edited.actions), [`${replies.introBot()}\n\nHalo kak 👋 Selamat datang di Prema Konveksi. Ada yang bisa dibantu?\n\n${replies.askName()}`], 'a greeting the shop edited without the word AI gets the introduction in front, and the name is asked');

    updateTemplate('welcome', 'Halo kak, saya Mawar, asisten AI Prema. Ada yang bisa dibantu?');
    const named = await turn({ step: 'new' }, { text: 'halo kak' });
    assert.deepEqual(texts(named.actions), [`Halo kak, saya Mawar, asisten AI Prema. Ada yang bisa dibantu?\n\n${replies.askName()}`], 'no second introduction when the greeting already says it');

    updateTemplate('welcome', 'Halo kak 👋 Selamat datang di Prema Konveksi.');
    updateTemplate('introBot', '');
    const off = await turn({ step: 'new' }, { text: 'halo kak' });
    assert.deepEqual(texts(off.actions), [`Halo kak 👋 Selamat datang di Prema Konveksi.\n\n${replies.askName()}`], 'the shop can switch the introduction off');

    const known = await turn({ step: 'new' }, { text: 'saya Budi dari Jogja' });
    assert.match(texts(known.actions)[0], /Kak Budi/);
    assert.match(known.patch.introduced_at, /^\d{4}/);
});

test('a customer greeted only by the WhatsApp Business Salam still gets the introduction before the first answer', async () => {
    const question = await turn({ step: 'new' }, { text: 'mau tanya jaket', autoGreeted: true });
    assert.deepEqual(texts(question.actions), [replies.introBot(), `${answer().reply}\n\n${replies.askName()}`]);
    assert.match(replies.introBot(), /chatbot AI/);
    assert.doesNotMatch(replies.introBot(), /bukan manusia|\(/, 'the introduction states it plainly, with no defensive aside');
    assert.match(question.patch.introduced_at, /^\d{4}/);
    assert.equal(question.patch.step, 'chat');

    const introduction = await turn({ step: 'new' }, { text: 'saya Budi dari Jogja', autoGreeted: true });
    assert.equal(introduction.actions.filter((action) => action.type === 'text').length, 1);
    assert.equal(texts(introduction.actions)[0], replies.greetKnown('Budi'), 'a known name gets the name greeting, which already says who is talking');
    assert.equal(introduction.patch.name, 'Budi');
});

test('after the Business Salam the bot answers every first call itself: halo, Kak, min and even ok get the identity greeting', async () => {
    const asked = [];
    const ask = async (request) => { asked.push(request); return answer(); };

    for (const text of ['halo kak', 'Kak', 'min', 'ok siap']) {
        const greeted = await turn({ step: 'new' }, { text, autoGreeted: true }, ask);
        assert.equal(greeted.actions.filter((action) => action.type === 'text').length, 1, `${text} is answered`);
        assert.match(texts(greeted.actions)[0], /chatbot AI/, 'the answer says who is talking');
        assert.match(texts(greeted.actions)[0], /siapa/, 'and asks who the customer is');
        assert.equal(greeted.patch.step, 'chat', 'the chat is no longer new');
        assert.match(greeted.patch.introduced_at, /^\d{4}/);
        assert.ok(!greeted.actions.some((action) => action.type === 'handover'), 'never handed to CS for a greeting');
    }
    assert.equal(asked.length, 0, 'a greeting costs no AI call');

    const next = await turn({ step: 'new' }, { text: 'mau tanya kaos', autoGreeted: false }, ask);
    assert.match(texts(next.actions)[0], /chatbot AI/);
    assert.equal(texts(next.actions).length, 2);
    assert.equal(asked[0].greeted, true, 'the AI is told the customer was already greeted, so it does not greet again');
});

test('a chat that returns to the bot after CS or a hold is reintroduced once; established and older chats are left alone', async () => {
    const asked = [];
    const ask = async (request) => { asked.push(request); return answer(); };

    const back = await turn({ step: 'chat', introduced_at: null, name: 'Rina' }, { text: 'jadi berapa lama ya' }, ask);
    assert.deepEqual(texts(back.actions), [replies.reintroBot(), answer().reply]);
    assert.match(replies.reintroBot(), /chatbot AI/);
    assert.match(back.patch.introduced_at, /^\d{4}/);
    assert.equal(asked[0].greeted, true);

    const settled = await turn({ step: 'chat', introduced_at: '2026-12-05 10:00:00', name: 'Rina' }, { text: 'jadi berapa lama ya' }, ask);
    assert.deepEqual(texts(settled.actions), [answer().reply]);
    assert.equal(settled.patch.introduced_at, undefined);

    const legacy = await turn({ step: 'chat', name: 'Rina' }, { text: 'jadi berapa lama ya' }, ask);
    assert.deepEqual(texts(legacy.actions), [answer().reply], 'a conversation without the field is treated as already introduced');

    updateTemplate('reintroBot', '');
    updateTemplate('askName', '');
    const off = await turn({ step: 'chat', introduced_at: null }, { text: 'jadi berapa lama ya' }, ask);
    assert.deepEqual(texts(off.actions), [answer().reply]);
    assert.equal(off.patch.introduced_at, undefined, 'nothing said, nothing recorded');
});

test('what was introduced is stored with the chat, and every way back to the bot clears it so the bot introduces itself again', () => {
    run('DELETE FROM conversations');
    run('DELETE FROM message_log');
    const jid = '6281234700002@s.whatsapp.net';
    saveConversation('utama', jid, { step: 'chat', name: 'Wati', introduced_at: '2026-12-05 09:00:00' });
    assert.equal(loadConversation('utama', jid).introduced_at, '2026-12-05 09:00:00');

    markHandover('utama', jid, UNREADABLE_OWN);
    assert.equal(loadConversation('utama', jid).introduced_at, '2026-12-05 09:00:00', 'still introduced while held');
    run(`UPDATE conversations SET handed_over_at = datetime('now', '-40 minutes') WHERE jid = ?`, [jid]);
    const live = loadConversation('utama', jid);
    assert.equal(live.step, 'chat');
    assert.equal(live.introduced_at, null, 'the return to the bot reads as not yet reintroduced');
    assert.deepEqual(releaseUnreadableHandovers(), [jid]);
    assert.equal(get('SELECT introduced_at FROM conversations WHERE jid = ?', [jid]).introduced_at, null);
    assert.equal(loadConversation('utama', jid).name, 'Wati');

    saveConversation('utama', jid, { step: 'chat', introduced_at: '2026-12-05 11:00:00' });
    resetConversation('utama', jid);
    assert.equal(get('SELECT introduced_at FROM conversations WHERE jid = ?', [jid]).introduced_at, null);
    assert.equal(loadConversation('utama', jid).step, 'new');

    const stale = '6281234700003@s.whatsapp.net';
    saveConversation('utama', stale, { step: 'chat', introduced_at: '2026-12-01 09:00:00' });
    markHandover('utama', stale, 'CS membalas');
    run(`UPDATE conversations SET handed_over_at = datetime('now', '-30 hours') WHERE jid = ?`, [stale]);
    const expired = loadConversation('utama', stale);
    assert.equal(expired.step, 'new', 'a CS lock ends after its quiet minutes, not after a day');
    assert.equal(expired.introduced_at, '2026-12-01 09:00:00', 'the bot does not introduce itself again in a chat it already introduced');

    assert.equal(loadConversation('utama', '6281234700004@s.whatsapp.net').introduced_at, null, 'a customer the bot has never met');
});

test('the bot stores what chatTurn says about the introduction', async () => {
    run('DELETE FROM conversations');
    const mode = config.bot.mode;
    config.bot.mode = 'ai';
    try {
        const wa = { newMessageId: () => 'INTRO-1', send: async () => {} };
        const bot = new Bot({
            isActive: () => true,
            debounceMs: 0,
            chat: async () => ({ actions: [{ type: 'text', text: 'Halo kak' }], patch: { step: 'chat', introduced_at: '2026-12-06 08:00:00' } }),
        });
        const jid = '6281234700005@s.whatsapp.net';
        bot.onIncoming('utama', wa, { jid, id: 'INTRO-IN-1', text: 'halo' });
        await new Promise((resolve) => setTimeout(resolve, 30));
        await bot.drain();
        assert.equal(get('SELECT introduced_at FROM conversations WHERE jid = ?', [jid]).introduced_at, '2026-12-06 08:00:00');
    } finally {
        config.bot.mode = mode;
    }
});

test('migration 031 adds the column for existing clients and treats chats already under way as introduced', () => {
    const db = new Database(':memory:');
    try {
        runMigrations(db);
        db.exec('ALTER TABLE conversations DROP COLUMN introduced_at');
        const insert = db.prepare(`INSERT INTO conversations (session_key, jid, step, last_message_at, created_at, updated_at) VALUES ('utama', ?, ?, ?, '2026-12-01 08:00:00', '2026-12-01 08:00:00')`);
        insert.run('a@s.whatsapp.net', 'chat', '2026-12-04 10:00:00');
        insert.run('b@s.whatsapp.net', 'new', '2026-12-04 11:00:00');
        insert.run('c@s.whatsapp.net', 'handed_over', '2026-12-04 12:00:00');
        db.prepare(`DELETE FROM migrations WHERE id = '031_conversation_introduced_at'`).run();

        assert.deepEqual(runMigrations(db), ['031_conversation_introduced_at']);
        const rows = Object.fromEntries(db.prepare('SELECT jid, introduced_at FROM conversations').all().map((row) => [row.jid, row.introduced_at]));
        assert.equal(rows['a@s.whatsapp.net'], '2026-12-04 10:00:00');
        assert.equal(rows['b@s.whatsapp.net'], null);
        assert.equal(rows['c@s.whatsapp.net'], '2026-12-04 12:00:00');
        assert.deepEqual(runMigrations(db), [], 'runs once');
    } finally {
        db.close();
    }
});

test('the identity guard recognises the words chatbot and AI only as whole words', () => {
    assert.equal(withIdentity('Halo kak, saya Mawar chatbot Prema'), 'Halo kak, saya Mawar chatbot Prema');
    assert.equal(withIdentity('Saya asisten AI Prema'), 'Saya asisten AI Prema');
    assert.match(withIdentity('Halo kak, mau pesan apa? Kami jual jaket dan kemeja'), /^Halo kak 👋 Saya Mawar, chatbot AI/);
    assert.equal(withIdentity(''), '');
    assert.equal(withIdentity(null), '');
});
