import './setup.js';

import assert from 'node:assert/strict';
import test from 'node:test';

import { updateAiSettings } from '../src/ai-settings.js';
import { Bot } from '../src/bot/bot.js';
import { askChat, chatTurn } from '../src/bot/chat.js';
import { saveTopic } from '../src/bot/knowledge.js';
import { config } from '../src/config.js';
import { run } from '../src/db.js';

const SESSION = 'utama';
const CUSTOMER = '6281234000601@s.whatsapp.net';
const LONG = 'kalimat panjang pengisi. '.repeat(20);

const body = () => ({
    pikir: { fakta: 'ada di data', belum_tahu: '' },
    balasan: 'Siap, Kak 😊',
    kirim: [],
    serahkan_cs: false,
    alasan: '',
    catatan_cs: '',
    nama_pelanggan: '',
    produk: '',
    terjawab: [],
});

const answerFetch = () => async () => ({
    ok: true,
    status: 200,
    json: async () => ({ model: 'gemma4:31b', prompt_eval_count: 1100, eval_count: 40, message: { content: JSON.stringify(body()) } }),
});

const outcomeOf = async (text, fetchImpl) => {
    run('DELETE FROM conversations');
    run('DELETE FROM message_log');
    run('DELETE FROM outgoing_queue');
    run('DELETE FROM incoming_queue');
    const bot = new Bot({
        isActive: () => true,
        debounceMs: 0,
        chat: (conversation, input, context) => chatTurn(conversation, input, { ...(context ?? {}), ask: (value, extra) => askChat(value, { ...(extra ?? {}), fetchImpl }) }),
    });
    const said = [];
    bot.log.info = (first, second) => said.push([first, second]);
    bot.log.warn = (first, second) => said.push([first, second]);
    bot.onIncoming(SESSION, { newMessageId: () => 'kn-1', send: async () => {} }, { jid: CUSTOMER, id: `kn-${Date.now()}`, text });
    await new Promise((resolve) => setTimeout(resolve, 10));
    await bot.drain();

    return said.find(([, message]) => message === 'hasil pemrosesan pesan')[0];
};

test('the outcome line names the knowledge that reached the prompt, full or shortened, without its content', async () => {
    run('DELETE FROM store_info');
    saveTopic({ title: 'Pembayaran dan DP', content: `DP lima puluh persen lewat transfer rekening toko. ${LONG}` });
    saveTopic({ title: 'Pengiriman luar kota', content: `Pengiriman memakai ekspedisi pilihan pelanggan. ${LONG}` });
    saveTopic({ title: 'Nama toko', content: 'Prema Konveksi' });

    const before = config.ollama.apiKey;
    const mode = config.bot.mode;
    updateAiSettings({ trimKnowledge: true });
    config.ollama.apiKey = 'test-key-1234567890';
    config.bot.mode = 'ai';
    try {
        const outcome = await outcomeOf('cara bayar DP gimana kak?', answerFetch());
        const titles = outcome.pengetahuanDikirim;

        assert.ok(Array.isArray(titles), 'the titles are written to the log');
        assert.ok(titles.some((item) => item.judul === 'Pembayaran dan DP' && item.penuh === true), 'the topic that answers is kept in full');
        assert.ok(titles.some((item) => item.judul === 'Nama toko' && item.penuh === true), 'a short topic is always kept in full');
        assert.ok(titles.some((item) => item.judul === 'Pengiriman luar kota' && item.penuh === false), 'an unrelated long topic is a one-line summary');
        assert.equal(titles.length <= 12, true);
        assert.equal(titles.every((item) => item.judul.length <= 40), true);
        assert.equal(outcome.hematToken, true);
        assert.ok(outcome.perkiraanTokenPrompt > 100, 'the prompt size is given in estimated tokens');
        assert.equal(JSON.stringify(outcome).includes('DP lima puluh persen'), false, 'no knowledge content reaches the log');
        assert.equal(JSON.stringify(outcome).includes('ekspedisi pilihan pelanggan'), false);
    } finally {
        config.ollama.apiKey = before;
        config.bot.mode = mode;
        updateAiSettings({ trimKnowledge: true });
    }
});

test('with the token saving off every topic is sent in full and the line says so', async () => {
    run('DELETE FROM store_info');
    saveTopic({ title: 'Pembayaran dan DP', content: `DP lima puluh persen lewat transfer rekening toko. ${LONG}` });
    saveTopic({ title: 'Pengiriman luar kota', content: `Pengiriman memakai ekspedisi pilihan pelanggan. ${LONG}` });

    const before = config.ollama.apiKey;
    const mode = config.bot.mode;
    updateAiSettings({ trimKnowledge: false });
    config.ollama.apiKey = 'test-key-1234567890';
    config.bot.mode = 'ai';
    try {
        const outcome = await outcomeOf('cara bayar DP gimana kak?', answerFetch());

        assert.equal(outcome.hematToken, false);
        assert.equal(outcome.pengetahuanDikirim.every((item) => item.penuh === true), true, 'nothing is shortened when the saving is off');
        assert.ok(outcome.pengetahuanDikirim.some((item) => item.judul === 'Pengiriman luar kota'));
    } finally {
        config.ollama.apiKey = before;
        config.bot.mode = mode;
        updateAiSettings({ trimKnowledge: true });
    }
});

test('a long topic title is clipped to forty characters in the log', async () => {
    run('DELETE FROM store_info');
    saveTopic({ title: 'Judul topik yang sengaja dibuat sangat panjang sekali untuk uji potong', content: `Isi topik panjang. ${LONG}` });

    const before = config.ollama.apiKey;
    const mode = config.bot.mode;
    updateAiSettings({ trimKnowledge: false });
    config.ollama.apiKey = 'test-key-1234567890';
    config.bot.mode = 'ai';
    try {
        const outcome = await outcomeOf('halo kak, bahan kaosnya apa saja?', answerFetch());
        const title = outcome.pengetahuanDikirim.find((item) => item.judul.startsWith('Judul topik'));
        assert.ok(title);
        assert.equal(title.judul.length, 40);
    } finally {
        config.ollama.apiKey = before;
        config.bot.mode = mode;
        updateAiSettings({ trimKnowledge: true });
    }
});
