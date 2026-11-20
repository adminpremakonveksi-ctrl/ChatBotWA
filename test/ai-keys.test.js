import './setup.js';

import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { z } from 'zod';

import { classifyRefusal, keyStatus } from '../src/ai-keys.js';
import { aiSettings, updateAiSettings } from '../src/ai-settings.js';
import { ollamaJson } from '../src/bot/classify-ollama.js';
import { chatTurn } from '../src/bot/chat.js';
import { config } from '../src/config.js';
import { getSetting } from '../src/db.js';

const secret = 'single-secret-key-1234';
const schema = z.object({ ok: z.boolean() });
const response = (status, error = '') => ({ ok: status < 400, status, json: async () => status < 400 ? { message: { content: '{"ok":true}' } } : { error } });

test.beforeEach(() => updateAiSettings({ aiKey1: secret }));
test.afterEach(() => updateAiSettings({ aiKey1: '' }));

test('one request uses the only key and never exposes it in settings', async () => {
    const seen = [];
    const result = await ollamaJson({ system: 'x', user: 'y', schema }, { fetchImpl: async (url, options) => { seen.push({ url, options }); return response(200); } });
    assert.deepEqual(result.answer, { ok: true });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].options.headers.Authorization, `Bearer ${secret}`);
    assert.equal(JSON.stringify(aiSettings()).includes(secret), false);
    assert.equal(aiSettings().keyMasked.slice(-4), '1234');
    assert.deepEqual(keyStatus()[0], { slot: 1, state: 'siap', status: 200, message: '' });
});

test('402 and explicit quota 429 are spent, while a plain limit and ordinary 429 are busy', async () => {
    assert.equal(classifyRefusal(402, 'Add usage credits'), 'habis');
    assert.equal(classifyRefusal(429, 'quota exceeded'), 'habis');
    assert.equal(classifyRefusal(429, 'concurrent limit'), 'sibuk');
    assert.equal(classifyRefusal(429, 'rate limit'), 'sibuk');
});

test('latest refusal status and original message are retained without recording the key', async () => {
    await assert.rejects(ollamaJson({ system: 'x', user: 'y', schema }, { fetchImpl: async () => response(402, 'Add usage credits') }), /Ollama 402/);
    assert.equal(keyStatus()[0].state, 'habis');
    const saved = JSON.parse(getSetting('ai:key_last'));
    assert.equal(saved.status, 402);
    assert.equal(saved.message, 'Add usage credits');
    assert.equal(JSON.stringify(saved).includes(secret), false);
});

test('a rejected key becomes rejected and a later successful call marks it ready', async () => {
    await assert.rejects(ollamaJson({ system: 'x', user: 'y', schema }, { fetchImpl: async () => response(401, 'Unauthorized') }));
    assert.equal(keyStatus()[0].state, 'ditolak');
    await ollamaJson({ system: 'x', user: 'y', schema }, { fetchImpl: async () => response(200) });
    assert.equal(keyStatus()[0].state, 'siap');
});

test('402 and 429 stay retryable, while 401 and 403 are not', async () => {
    for (const status of [402, 429]) {
        const error = Object.assign(new Error(`Ollama ${status}: quota`), { refused: false });
        const result = await chatTurn({ step: 'chat' }, { text: 'Pertanyaan yang belum ada di data?', who: `retry-${status}` }, { media: {}, ask: async () => { throw error; } });
        assert.equal(result.retryable, true);
    }
    for (const status of [401, 403]) {
        const error = Object.assign(new Error(`Ollama ${status}: Unauthorized`), { refused: true });
        const result = await chatTurn({ step: 'chat' }, { text: 'Pertanyaan yang belum ada di data?', who: `retry-${status}` }, { media: {}, ask: async () => { throw error; } });
        assert.equal(result.retryable, false);
    }
});

test('saving rejects non-HTTPS and local Ollama addresses; empty address restores cloud', () => {
    for (const host of ['http://ollama.com', 'https://localhost', 'https://127.0.0.1', 'https://10.0.0.1', 'https://192.168.1.5', 'https://172.16.1.1', 'https://[::1]']) {
        assert.throws(() => updateAiSettings({ host }), { statusCode: 422 });
    }
    assert.equal(updateAiSettings({ host: '' }).host, 'https://ollama.com');
    assert.equal(updateAiSettings({ host: 'https://ollama.com' }).host, 'https://ollama.com');
    assert.ok(config.ollama.host.startsWith('https://'));
});

const aiPageOf = (page) => page.slice(page.indexOf('<section data-page="ai"'), page.indexOf('<section data-page="promo"'));

test('the dashboard has exactly one key field with its state, an edit and a remove button, and no rotation controls', () => {
    const page = fs.readFileSync(new URL('../src/console.html', import.meta.url), 'utf8');
    const section = aiPageOf(page);
    assert.match(section, /name="aiKey1"/);
    for (const gone of ['aiKey2', 'aiKey3', 'aiKey4', 'aiKeyCooldown', 'aiTestAll', 'data-key-use', 'data-key-test']) assert.equal(section.includes(gone), false, `${gone} must not return`);
    for (const id of ['aiKeyState', 'aiKeyMeta', 'aiKeyEdit', 'aiKeyRemove']) assert.match(section, new RegExp(`id="${id}"`));
    assert.equal(page.includes('/ai/key/'), false, 'the per-slot key routes are gone');
    assert.match(page, /body\.aiKey1 = f\.aiKey1\.value/);
    assert.match(page, /aiKey1: ''/, 'removing the key sends an empty aiKey1');
});

test('Cek saldo reads the balance by hand and the page draws the usage donut and the seven day bars from the server', () => {
    const page = fs.readFileSync(new URL('../src/console.html', import.meta.url), 'utf8');
    const section = aiPageOf(page);
    assert.match(section, /id="aiBalanceBtn"/);
    assert.match(page, /api\('\/ai\/balance', \{ method:'POST'/);
    assert.match(page, /api\('\/ai\/usage'\)/);
    assert.match(page, /function donutSvg/);
    assert.match(page, /function periodText/, 'Ollama sends the period as an object with from and until');
    for (const id of ['aBalanceNum', 'aFreeDonut', 'aUseDonut', 'aBars', 'aBarsTable']) assert.match(section, new RegExp(`id="${id}"`));
    assert.match(page, /Membaca saldo tidak memakai saldo/);
});

test('the Atur AI page has five numbered sections and a sticky save bar, every field the save code reads is there, and no local AI is offered', () => {
    const page = fs.readFileSync(new URL('../src/console.html', import.meta.url), 'utf8');
    const section = aiPageOf(page);
    for (const field of ['aiKey1', 'aiModel', 'aiHost', 'aiChatPrompt', 'aiChatExamples', 'aiPerCustomer', 'aiTotal', 'aiTimeout', 'aiTrim', 'aiRewrite']) assert.match(section, new RegExp(`name="${field}"`));
    assert.equal((section.match(/class="aistep"/g) || []).length, 5);
    assert.match(section, /class="aisave"/);
    assert.equal(section.includes('127.0.0.1'), false);
    assert.equal(/AI lokal gratis|memasangnya/.test(section), false);
    assert.match(page, /f\.aiKey1\.value/);
});
