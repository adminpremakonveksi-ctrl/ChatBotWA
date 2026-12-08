import './setup.js';

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { blackBoxEvents, resetBlackBox } from '../src/blackbox.js';
import { Bot } from '../src/bot/bot.js';
import { ollamaJson } from '../src/bot/classify-ollama.js';
import { config } from '../src/config.js';
import { now, run } from '../src/db.js';
import { disableIncidents, enableIncidents, recordIncident, resetIncidentState } from '../src/incident-log.js';
import { loggedReply, loggedText, LOG_TEXT_LIMIT, scrubSecrets } from '../src/log-text.js';
import { currentSettings, updateSettings } from '../src/settings.js';
import { Session } from '../src/session.js';

const SESSION = 'utama';
const CUSTOMER = '6281234700001@s.whatsapp.net';
const KEY = 'sk-uji-LOGTEXT1234567890';
const REAL_KEY = 'sk-live9f8e7d6c5b4a3210fedcba9876543210';
const CUSTOMER_WORD = 'Bandung';

const withSetting = async (on, fn) => {
    const before = config.logging.messageText;
    config.logging.messageText = on;
    try {
        return await fn();
    } finally {
        config.logging.messageText = before;
    }
};

const withKey = async (fn) => {
    const before = config.ollama.apiKey;
    config.ollama.apiKey = KEY;
    try {
        return await fn();
    } finally {
        config.ollama.apiKey = before;
    }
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

const transport = () => {
    let counter = 0;

    return { newMessageId: () => `TXT-${++counter}`, send: async () => {} };
};

const fresh = () => {
    run('DELETE FROM conversations');
    run('DELETE FROM message_log');
};

test('the logged message text is clipped to 300 characters, keeps no key, and is left out when the setting is off', async () => {
    assert.equal(LOG_TEXT_LIMIT, 300);
    assert.equal(loggedText('  halo   kak \n mau tanya '), 'halo kak mau tanya');
    assert.equal(loggedText('x'.repeat(400)).length, 300);
    assert.equal(loggedText(''), null);
    assert.equal(loggedText(null), null);

    assert.doesNotMatch(scrubSecrets(`kuncinya ${KEY} ya`), /LOG T|LOGTE|LOG-?TEXT/i);
    assert.match(scrubSecrets(`kuncinya ${KEY} ya`), /\[disamarkan\]/);
    assert.match(scrubSecrets('Bearer abcdefghijklmnop'), /\[disamarkan\]/);

    await withSetting(false, () => {
        assert.equal(loggedText('halo kak'), undefined, 'off means the field is not written at all');
        assert.equal(loggedReply({ type: 'text', text: 'Halo kak' }), undefined);
    });
    await withSetting(true, () => {
        assert.equal(loggedReply({ type: 'text', text: 'Halo kak' }), 'Halo kak');
        assert.equal(loggedReply({ type: 'file', file: 'C:/media/katalog.pdf' }), undefined, 'a file is not message text');
    });
    assert.equal(config.logging.messageText, true, 'the helper leaves the setting as it found it');
});
test('the secret pattern masks real key shapes, cut keys included, and leaves ordinary order codes alone', () => {
    assert.match(scrubSecrets(`pakai kunci ${REAL_KEY} ya`), /\[disamarkan\]/);
    assert.match(scrubSecrets('kunci terpotong sk-live9f8e7d6c5b4a'), /\[disamarkan\]/);
    assert.match(scrubSecrets('sk-proj-AbCdEf123456'), /\[disamarkan\]/);
    assert.match(scrubSecrets('Bearer abcdefghijklmnop'), /\[disamarkan\]/);
    assert.match(scrubSecrets('eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U'), /\[disamarkan\]/);

    assert.equal(scrubSecrets('sku sk-12345678 warna hitam'), 'sku sk-12345678 warna hitam', 'an order code that starts with sk- is not a key');
    assert.equal(scrubSecrets('kode pesanan sk-2026-0001'), 'kode pesanan sk-2026-0001');
    assert.equal(scrubSecrets('pesanan INV-20261208-000123'), 'pesanan INV-20261208-000123');
});

test('a key inside a URL query or an Authorization header is masked without breaking the URL', () => {
    const key = 'sk-ant-abcdef1234567890';

    const masked = scrubSecrets(`buka https://host/x?api_key=${key} ya kak`);
    assert.equal(masked.includes(key), false);
    assert.match(masked, /https:\/\/host\/x\?api_key=\[disamarkan\] ya kak/);

    assert.equal(scrubSecrets('https://toko.id/lacak?key=rahasia123&page=2'), 'https://toko.id/lacak?key=[disamarkan]&page=2');
    assert.equal(scrubSecrets('https://toko.id/lacak?page=2&sort=baru'), 'https://toko.id/lacak?page=2&sort=baru', 'an ordinary URL is untouched');
    assert.equal(scrubSecrets('https://toko.id/katalog/kaos'), 'https://toko.id/katalog/kaos', 'an ordinary URL without a query is untouched');
    assert.equal(scrubSecrets('?key='), '?key=', 'an empty value has nothing to mask');

    for (const [text, expected] of [
        ['https://host/cb?access_token=abc123&x=1', /access_token=\[disamarkan\]&x=1/],
        ['https://host/cb?apikey=abc123', /apikey=\[disamarkan\]/],
        ['https://host/cb?secret=abc123', /secret=\[disamarkan\]/],
        ['https://host/cb?password=abc123', /password=\[disamarkan\]/],
        ['https://host/cb?auth=abc123', /auth=\[disamarkan\]/],
        ['https://host/cb?x-api-key=abc123', /x-api-key=\[disamarkan\]/],
        ['https://host/cb?token=abc.def.ghi', /token=\[disamarkan\]/],
        ['https://host/cb?API_KEY=abc123', /API_KEY=\[disamarkan\]/],
        ['Authorization: tokendatar123', /Authorization: \[disamarkan\]/],
        ['authorization=abc123', /authorization=\[disamarkan\]/],
        ['Authorization: Bearer abcdefghijklmnop', /Authorization: \[disamarkan\]/],
    ]) assert.match(scrubSecrets(text), expected, text);

    assert.match(loggedText(`lihat https://host/x?token=abc123`), /token=\[disamarkan\]/);
    return withSetting(false, () => {
        assert.equal(loggedText(`lihat https://host/x?token=abc123`), undefined, 'off: the text is not logged at all');
    });
});

test('a one megabyte line is scrubbed in linear time, a long token included', () => {
    const filler = 'kata '.repeat(100000);
    const started = Date.now();
    const masked = scrubSecrets(`${filler} https://host/x?api_key=sk-ant-abcdef1234567890 ${filler}`);
    const oneToken = scrubSecrets('x'.repeat(1048576));
    const elapsed = Date.now() - started;

    assert.equal(masked.includes('sk-ant-abcdef1234567890'), false);
    assert.equal(oneToken.length, 1048576);
    assert.ok(elapsed < 2000, `scrubbing one megabyte took ${elapsed} ms`);
});

test('the setting is on by default, is saved from the dashboard, and applies without a restart', () => {
    const before = config.logging.messageText;
    try {
        assert.equal(currentSettings().logMessageText, true);
        assert.equal(updateSettings({ logMessageText: false }).logMessageText, false);
        assert.equal(config.logging.messageText, false, 'the running config follows the saved setting');
        assert.equal(updateSettings({ logMessageText: true }).logMessageText, true);
        assert.equal(config.logging.messageText, true);
    } finally {
        updateSettings({ logMessageText: before ? true : false });
    }

    const page = fs.readFileSync(new URL('../src/console.html', import.meta.url), 'utf8');
    assert.match(page, /name="logMessageText"/);
    assert.match(page, /'logRetentionHours', 'logMessageText'/);
    assert.match(page, /disimpan sesuai "Lama simpan log"/i);
    assert.match(page, /dikirim ke developer, isi percakapan pelanggan ikut terkirim/i);
});

test('the incoming message line carries the customer text only while the setting is on', async () => {
    const ev = new EventEmitter();
    const socket = {
        ev,
        ws: new EventEmitter(),
        user: { id: '628999999999:78@s.whatsapp.net' },
        signalRepository: { decryptMessage: async () => Buffer.from('simulation') },
        sendPresenceUpdate: async () => {},
        end() {},
    };
    const bot = new Bot({ isActive: () => true, debounceMs: 0, chat: async () => ({ actions: [], patch: { step: 'chat' } }) });
    const stamp = now();
    const id = Number(run('INSERT INTO wa_sessions ("key", label, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)', ['teks', 'teks', 'disconnected', stamp, stamp]).lastInsertRowid);
    const session = new Session({ id, key: 'teks', label: 'teks' }, bot, {
        fetchVersion: async () => ({ version: [2, 3000, 1] }),
        authState: async () => ({ state: { creds: {}, keys: { get: async () => ({}), set: async () => {} } }, saveCreds: async () => {}, clear: async () => {} }),
        makeSocket: () => socket,
    });
    const log = capture();
    session.log = log;
    const incoming = () => log.entries.find((entry) => entry[0] === 'info' && entry[2] === 'pesan masuk');
    const send = async (messageId, text) => {
        ev.emit('messages.upsert', { type: 'notify', messages: [{ key: { id: messageId, remoteJid: CUSTOMER, fromMe: false }, message: { conversation: text }, messageTimestamp: Math.floor(Date.now() / 1000) }] });
        await new Promise((resolve) => setTimeout(resolve, 30));
    };

    try {
        await session.start();
        ev.emit('connection.update', { connection: 'open' });
        await new Promise(setImmediate);

        await withSetting(true, () => send('masuk-1', 'halo kak mau tanya kaos'));
        assert.equal(incoming()[1].teks, 'halo kak mau tanya kaos');

        log.entries.length = 0;
        await withSetting(false, () => send('masuk-2', 'halo kak mau tanya jaket'));
        assert.equal('teks' in incoming()[1], false, 'the field is left out completely when the setting is off');
        assert.equal(incoming()[1].type, 'conversation', 'the rest of the line is unchanged');
    } finally {
        await bot.drain().catch(() => {});
        await session.stop();
    }
});

test('the delivery line carries the bot text, and the outcome line carries the decision the AI made', async () => {
    fresh();
    const mode = config.bot.mode;
    config.bot.mode = 'ai';
    const ai = { model: 'gemma4:31b', ms: 1234, tokenMasuk: 900, tokenKeluar: 120 };
    const bot = new Bot({
        isActive: () => true,
        debounceMs: 0,
        chat: async () => ({ actions: [{ type: 'text', text: 'Bisa kak, minimal 6 pcs.' }], patch: { step: 'chat', product: 'kaos' }, fakta: 'minimal 6 pcs ada di data', belumTahu: 'harga belum ada di data', ai }),
    });
    const log = capture();
    bot.log = log;
    try {
        await withSetting(true, async () => {
            bot.onIncoming(SESSION, transport(), { jid: CUSTOMER, id: 'hasil-1', text: 'minimal berapa kak?' });
            await new Promise((resolve) => setTimeout(resolve, 10));
            await bot.drain();
        });

        const delivered = log.entries.find((entry) => entry[2] === 'balasan terkirim');
        assert.equal(delivered[1].teks, 'Bisa kak, minimal 6 pcs.');

        const outcome = log.entries.find((entry) => entry[2] === 'hasil pemrosesan pesan')[1];
        assert.equal(outcome.maksud, 'ai');
        assert.equal(outcome.produk, 'kaos');
        assert.equal(outcome.pikirFakta, 'minimal 6 pcs ada di data');
        assert.equal(outcome.pikirBelumTahu, 'harga belum ada di data');
        assert.equal(outcome.penjaga, null);
        assert.equal(outcome.model, 'gemma4:31b');
        assert.equal(outcome.durasiAiMs, 1234);
        assert.equal(outcome.tokenMasuk, 900);
        assert.equal(outcome.tokenKeluar, 120);

        log.entries.length = 0;
        await withSetting(false, async () => {
            bot.onIncoming(SESSION, transport(), { jid: CUSTOMER, id: 'hasil-2', text: 'minimal berapa kak?' });
            await new Promise((resolve) => setTimeout(resolve, 10));
            await bot.drain();
        });
        assert.equal(log.entries.find((entry) => entry[2] === 'balasan terkirim')[1].teks, undefined, 'off hides the bot text too');
    } finally {
        config.bot.mode = mode;
    }
});

test('a reply held by the guard says in the outcome line which word held it, with the model and the call time', async () => {
    fresh();
    const mode = config.bot.mode;
    config.bot.mode = 'ai';
    const bot = new Bot({
        isActive: () => true,
        debounceMs: 0,
        chat: async () => ({
            actions: [],
            patch: {},
            silent: 'balasan AI ditolak: memakai kata terlarang "dijamin"',
            guard: 'memakai kata terlarang "dijamin"',
            ai: { model: 'gemma4:31b', ms: 800, tokenMasuk: 700, tokenKeluar: 90 },
        }),
    });
    const log = capture();
    bot.log = log;
    try {
        bot.onIncoming(SESSION, transport(), { jid: CUSTOMER, id: 'jaga-1', text: 'dijamin jadi kak?' });
        await new Promise((resolve) => setTimeout(resolve, 10));
        await bot.drain();

        const outcome = log.entries.find((entry) => entry[2] === 'hasil pemrosesan pesan')[1];
        assert.equal(outcome.penjaga, 'memakai kata terlarang "dijamin"');
        assert.match(String(outcome.serahKeCs), /balasan AI ditahan penjaga/);
        assert.equal(outcome.model, 'gemma4:31b');
        assert.equal(outcome.durasiAiMs, 800);
    } finally {
        config.bot.mode = mode;
    }
});

test('the AI call reports its model, duration and token counts when Ollama sends them', async () => {
    const body = {
        model: 'gemma4:31b',
        prompt_eval_count: 1234,
        eval_count: 321,
        message: { content: JSON.stringify({ ok: true }) },
    };
    const fetchImpl = async () => ({ ok: true, status: 200, json: async () => body });
    const { z } = await import('zod');

    const result = await withKey(() => ollamaJson({ system: 'x', user: 'y', schema: z.object({ ok: z.boolean() }) }, { fetchImpl }));

    assert.equal(result.answer.ok, true);
    assert.equal(result.meta.model, 'gemma4:31b');
    assert.equal(result.meta.tokenMasuk, 1234);
    assert.equal(result.meta.tokenKeluar, 321);
    assert.equal(typeof result.meta.ms, 'number');

    const bare = await withKey(() => ollamaJson({ system: 'x', user: 'y', schema: z.object({ ok: z.boolean() }) }, {
        fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ message: { content: '{"ok": true}' } }) }),
    }));
    assert.equal(bare.meta.tokenMasuk, null, 'a server that sends no counts is not invented');
    assert.equal(bare.meta.model, config.ollama.model);
});

const runBot = async (over = {}) => {
    fresh();
    const mode = config.bot.mode;
    config.bot.mode = 'ai';
    const bot = new Bot({
        isActive: () => true,
        debounceMs: 0,
        chat: async () => ({ actions: [{ type: 'text', text: 'Baik kak' }], patch: { step: 'chat' }, ...over }),
    });
    const log = capture();
    bot.log = log;
    try {
        bot.onIncoming(SESSION, transport(), { jid: CUSTOMER, id: 'bocor-1', text: `halo kak, kirim ke ${CUSTOMER_WORD}` });
        await new Promise((resolve) => setTimeout(resolve, 10));
        await bot.drain();
    } finally {
        config.bot.mode = mode;
    }

    return { log, outcome: log.entries.find((entry) => entry[2] === 'hasil pemrosesan pesan')[1] };
};

const incidentTextOf = (outcome, dir) => {
    fs.writeFileSync(path.join(dir, 'bot.log'), `${JSON.stringify({ level: 30, time: Date.now(), msg: 'hasil pemrosesan pesan', ...outcome })}\n`);
    enableIncidents({ dir });
    try {
        resetIncidentState();

        return fs.readFileSync(recordIncident({ reason: 'uji kebocoran', at: Date.now(), completeAfterMs: 0 }), 'utf8');
    } finally {
        disableIncidents();
    }
};

test('a key quoted by the AI is masked in the decision line, the black box and an incident file', async () => {
    const beforeKey = config.ollama.apiKey;
    config.ollama.apiKey = REAL_KEY;
    resetBlackBox();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatbot-bocor-'));
    try {
        const { outcome } = await withSetting(true, () => runBot({
            fakta: `Pelanggan menulis "kirim ke ${CUSTOMER_WORD}", kunci saya ${REAL_KEY}`,
            belumTahu: `nomor ${REAL_KEY} belum ada di data`,
            guard: `memakai kata terlarang "${REAL_KEY}"`,
        }));

        assert.equal(JSON.stringify(outcome).includes(REAL_KEY), false, 'the decision line never carries the key');
        assert.match(String(outcome.pikirFakta), /\[disamarkan\]/);
        assert.match(String(outcome.pikirBelumTahu), /\[disamarkan\]/);
        assert.equal(JSON.stringify(blackBoxEvents()).includes(REAL_KEY), false, 'the black box never carries the key');
        assert.equal(incidentTextOf(outcome, dir).includes(REAL_KEY), false, 'the incident file never carries the key');
    } finally {
        config.ollama.apiKey = beforeKey;
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('with the message setting off, no customer word reaches the log, the black box or an incident file', async () => {
    resetBlackBox();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatbot-bocor-'));

    try {
        const { log, outcome } = await withSetting(false, () => runBot({
            fakta: `Pelanggan menulis "saya mau pesan kaos 30 pcs ke ${CUSTOMER_WORD}"`,
            belumTahu: `alamat ${CUSTOMER_WORD} belum ada di data`,
            guard: 'memakai kata terlarang "dijamin"',
        }));

        assert.equal(JSON.stringify(log.entries).includes(CUSTOMER_WORD), false, 'no line of the log quotes the customer');
        assert.equal(JSON.stringify(log.entries).includes('dijamin'), false, 'the guard keeps no quoted word');
        assert.match(String(outcome.pikirFakta), /^disembunyikan \(\d+ huruf\)$/);
        assert.match(String(outcome.pikirBelumTahu), /^disembunyikan \(\d+ huruf\)$/);
        assert.equal(String(outcome.penjaga).includes('dijamin'), false);
        assert.equal(JSON.stringify(blackBoxEvents()).includes(CUSTOMER_WORD), false);
        assert.equal(incidentTextOf(outcome, dir).includes(CUSTOMER_WORD), false, 'the incident file keeps no customer text either');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
