import './setup.js';

import assert from 'node:assert/strict';
import test from 'node:test';
import Database from 'better-sqlite3';

import { askChat, bareNameAnswer, chatTurn, introducedName, trustedName } from '../src/bot/chat.js';
import { classifyWithRules } from '../src/bot/classify-rules.js';
import { replies, resetTemplate, updateTemplate } from '../src/bot/replies.js';
import { config } from '../src/config.js';
import { db, get, run } from '../src/db.js';
import { migrationIds, runMigrations } from '../src/migrations.js';
import { SEED_WORDS } from '../src/seeds.js';
import { wordSet } from '../src/bot/words.js';

const media = { has: () => false };
const answer = (over = {}) => ({ reply: 'Siap kak, jerseynya ada.', send: [], handover: false, reason: '', note: '', name: '', ...over });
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
const turn = (conversation, input, ask = async () => answer()) => withAi(() => chatTurn(conversation, { who: 'names-test', ...input }, { media, ask }));

test.afterEach(() => {
    resetTemplate('askName');
    resetTemplate('welcome');
});

test('the incident texts never become a customer name: "Berapaan" and "Rekomendasikan" come from the question (client, 2026-12-07)', async () => {
    const question = 'Mau tnya kak jersey yang ini berapaan?';
    assert.equal(trustedName('Berapaan', { texts: [question], origin: null }), null);
    assert.equal(trustedName('Rekomendasikan', { texts: ['Rekomendasikan dong kak yang bagus'], origin: null }), null);
    assert.equal(introducedName(question), null, 'a question holds no self-introduction');

    const asked = await turn({ step: 'chat' }, { text: question, who: 't-berapaan' }, async () => answer({ name: 'Berapaan' }));
    assert.equal(asked.patch.name ?? null, null, 'the AI name taken from the question is refused');
    assert.match(texts(asked.actions).at(-1), /boleh tahu dengan kakak siapa/i, 'so the bot asks for the name instead of guessing');

    const recommended = await turn({ step: 'chat' }, { text: 'Rekomendasikan dong kak yang bagus', who: 't-rekomendasikan' }, async () => answer({ name: 'Rekomendasikan' }));
    assert.equal(recommended.patch.name ?? null, null);
});

test('"Nama saya sydney." sets the name even though another name was stored, and a name the customer never said never replaces a stored one', async () => {
    const corrected = await turn({ step: 'chat', name: 'Berapaan' }, { text: 'Nama saya sydney.', who: 't-sydney' });
    assert.equal(corrected.patch.name, 'Sydney');

    const kept = await turn({ step: 'chat', name: 'Sydney' }, { text: 'jerseynya ada?', who: 't-sydney' }, async () => answer({ name: 'Budi' }));
    assert.equal(kept.patch.name, undefined, 'an AI name that was not self-introduced never replaces a stored name');
});

test('a bare name answer counts only right after the bot asked for the name, and never a stop-list word', () => {
    const asked = [{ who: 'bot', text: `${replies.greetUnknown()}\n\n${replies.askName()}` }];
    assert.equal(bareNameAnswer('Budi', asked), 'Budi');
    assert.equal(bareNameAnswer('rina kartika', asked), 'Rina Kartika');
    assert.equal(bareNameAnswer('Budi', []), null, 'no question before it');
    assert.equal(bareNameAnswer('Budi', [{ who: 'bot', text: 'Mau pesan apa kak?' }]), null);
    assert.equal(bareNameAnswer('Budi?', asked), null, 'a question mark means it is not a name');
    assert.equal(bareNameAnswer('Berapaan', asked), null, 'a stop-list word is not a name');
    assert.equal(bareNameAnswer('jersey', asked), null, 'a product is not a name');
});

test('askName is added once, only when the name is unknown, and the shop can switch it off', async () => {
    const once = await turn({ step: 'chat' }, { text: 'jerseynya ada?', who: 't-ask-1' });
    assert.equal(texts(once.actions).length, 1);
    assert.match(texts(once.actions)[0], /boleh tahu dengan kakak siapa/i);

    const history = [{ who: 'bot', text: `${replies.greetUnknown()}\n\n${replies.askName()}` }];
    const alreadyAsked = await turn({ step: 'chat' }, { text: 'jerseynya ada?', who: 't-ask-2', history });
    assert.doesNotMatch(texts(alreadyAsked.actions)[0], /boleh tahu dengan kakak siapa/i, 'the history already has the question');

    const greetingAsks = await turn({ step: 'new' }, { text: 'halo kak', who: 't-ask-3' });
    assert.doesNotMatch(texts(greetingAsks.actions)[0], /boleh tahu dengan kakak siapa/i, 'the shipped greeting already asks the name in its own words');
    assert.match(texts(greetingAsks.actions)[0], /dengan kak \*siapa\*/i);

    const known = await turn({ step: 'chat', name: 'Budi' }, { text: 'jerseynya ada?', who: 't-ask-4' });
    assert.doesNotMatch(texts(known.actions)[0], /boleh tahu dengan kakak siapa/i, 'a known name needs no question');

    const handed = await turn({ step: 'chat' }, { text: 'kok belum dikirim sih', who: 't-ask-5' }, async () => answer({ handover: true, reason: 'keluhan' }));
    assert.doesNotMatch(texts(handed.actions).at(-1), /boleh tahu dengan kakak siapa/i, 'never on a hand-over');

    updateTemplate('askName', '');
    const off = await turn({ step: 'chat' }, { text: 'jerseynya ada?', who: 't-ask-6' });
    assert.doesNotMatch(texts(off.actions)[0], /boleh tahu dengan kakak siapa/i, 'empty switches it off');
});

test('migration 032 seeds the not-a-name words once, respects a removed seed, and clears only polluted names', () => {
    assert.ok(migrationIds().includes('032_names_are_not_questions'));
    const fresh = new Database(':memory:');
    try {
        runMigrations(fresh);
        const has = (word) => Boolean(fresh.prepare(`SELECT 1 FROM word_lists WHERE list = 'bukan_nama' AND word = ?`).get(word));
        for (const word of ['berapaan', 'rekomendasikan', 'ongkir', 'katalog', 'kak', 'admin', 'jersey']) assert.ok(has(word), `${word} is on the list`);

        fresh.prepare(`DELETE FROM word_lists WHERE list = 'bukan_nama' AND word = 'berapaan'`).run();
        fresh.prepare(`INSERT INTO seed_removed (kind, value, removed_at) VALUES ('word:bukan_nama', 'berapaan', '2026-12-08 00:00:00')`).run();
        fresh.prepare(`DELETE FROM migrations WHERE id = '032_names_are_not_questions'`).run();
        runMigrations(fresh);
        assert.equal(has('berapaan'), false, 'a seed the shop removed stays removed');
        assert.equal(has('rekomendasikan'), true);
    } finally {
        fresh.close();
    }

    const migrated = new Database(':memory:');
    try {
        runMigrations(migrated);
        const insert = migrated.prepare(`INSERT INTO conversations (session_key, jid, step, name, created_at, updated_at) VALUES ('utama', ?, 'chat', ?, '2026-12-01 08:00:00', '2026-12-01 08:00:00')`);
        insert.run('a@s.whatsapp.net', 'Berapaan');
        insert.run('b@s.whatsapp.net', 'Rekomendasikan');
        insert.run('c@s.whatsapp.net', 'Budi');
        insert.run('d@s.whatsapp.net', 'Rina Kartika');
        migrated.prepare(`DELETE FROM migrations WHERE id = '032_names_are_not_questions'`).run();
        runMigrations(migrated);

        const names = Object.fromEntries(migrated.prepare('SELECT jid, name FROM conversations').all().map((row) => [row.jid, row.name]));
        assert.equal(names['a@s.whatsapp.net'], null, 'the question word is gone');
        assert.equal(names['b@s.whatsapp.net'], null);
        assert.equal(names['c@s.whatsapp.net'], 'Budi', 'a real name stays');
        assert.equal(names['d@s.whatsapp.net'], 'Rina Kartika', 'a two-word name is not touched');
    } finally {
        migrated.close();
    }
});

test('no shipped product keyword can become a customer name, and real first names are not on the stop list', () => {
    const stop = wordSet('bukan_nama');
    const products = SEED_WORDS.produk?.words ?? [];
    for (const entry of products) {
        const words = [entry.word, ...(entry.aliases ?? [])].filter(Boolean).map((word) => String(word).toLowerCase());
        for (const word of words) assert.ok(stop.has(word) || !/^\p{L}+$/u.test(word), `product word "${word}" must not be a name`);
    }
    for (const name of ['budi', 'sydney', 'bunga', 'valent', 'rina', 'aditya', 'dewi', 'andi', 'wati', 'haikal']) {
        assert.equal(stop.has(name), false, `${name} is a real name`);
    }
    for (const word of ['berapaan', 'rekomendasikan', 'ongkir', 'katalog', 'kak', 'admin', 'jersey', 'jaket']) {
        assert.ok(stop.has(word), `${word} must never be a name`);
    }
});

test('after the WhatsApp Business Salam every first message is answered with the identity greeting, including a single "Kak"', async () => {
    for (const text of ['Kak', 'halo', 'min', 'ok', 'makasih']) {
        const greeted = await turn({ step: 'new' }, { text, who: `t-salam-${text}`, autoGreeted: true });
        assert.equal(texts(greeted.actions).length, 1, `${text} is answered`);
        assert.match(texts(greeted.actions)[0], /chatbot AI/);
        assert.ok(!greeted.actions.some((action) => action.type === 'handover'));
    }

    const question = await turn({ step: 'new' }, { text: 'jerseynya bisa custom?', who: 't-salam-question', autoGreeted: true });
    assert.equal(texts(question.actions)[0], replies.introBot(), 'a real question still gets the introduction first');
    assert.equal(texts(question.actions).length, 2);
});

test('a chat with no Salam at all still answers a new customer, so nothing depends on the automatic message', async () => {
    const hello = await turn({ step: 'new' }, { text: 'halo', who: 't-no-salam' });
    assert.equal(texts(hello.actions).length, 1);
    assert.match(texts(hello.actions)[0], /chatbot AI/);
    assert.match(texts(hello.actions)[0], /siapa/);
    assert.equal(hello.patch.step, 'chat');
    assert.equal(hello.patch.introduced_at !== undefined, true);
});

test('the AI prompt asks for a name only from the customer\'s own introduction', async () => {
    let system = '';
    const fetchImpl = async (url, options) => {
        system = JSON.parse(options.body).messages[0].content;
        return { ok: true, json: async () => ({ message: { content: JSON.stringify({ balasan: 'Siap kak', kirim: [], serahkan_cs: false, alasan: '', catatan_cs: '', nama_pelanggan: '', produk: '', terjawab: [] }) } }) };
    };
    await withAi(() => askChat({ text: 'jerseynya ada?' }, { media, fetchImpl }));
    assert.match(system, /nama_pelanggan: hanya dari perkenalan pelanggan sendiri/);
    assert.match(system, /jangan ambil kata lain/);
    assert.equal(classifyWithRules({ text: 'Mau tnya kak jersey yang ini berapaan?', step: 'chat', usePatterns: false }).name, null, 'the rules never lift a question word as a name');
});
