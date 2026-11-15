import './setup.js';

import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';

import { KEY_TEST_TIMEOUT_MS, testKey } from '../src/ai-key-test.js';
import { keyStatus, markKey, resetKeyStates } from '../src/ai-keys.js';
import { updateAiSettings } from '../src/ai-settings.js';

const KEYS = ['probe-key-0000000001', 'probe-key-0000000002'];
const reply = (status, error) => ({ ok: status === 200, status, json: async () => (error ? { error } : { message: { content: 'ok' } }) });
const stateOf = (slot) => keyStatus().find((k) => k.slot === slot).state;

test.beforeEach(() => {
    updateAiSettings({ key: KEYS[0], key2: KEYS[1], key3: '', key4: '' });
    resetKeyStates();
});

test.afterEach(() => {
    updateAiSettings({ key: '', key2: '', key3: '', key4: '' });
    resetKeyStates();
});

test('a working key is reported as usable and sends only one tiny request with its own key', async () => {
    const seen = [];
    const result = await testKey(2, { fetchImpl: async (url, options) => { seen.push({ url, options }); return reply(200); } });

    assert.equal(result.ok, true);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].options.headers.Authorization, `Bearer ${KEYS[1]}`);
    assert.equal(JSON.parse(seen[0].options.body).options.num_predict, 4);
    assert.equal(JSON.stringify(result).includes(KEYS[1]), false, 'the key never leaves in the answer');
});

test('402 and a usage-limit 429 mean the key is spent, and the key is marked so the bot moves on', async () => {
    const credits = await testKey(1, { fetchImpl: async () => reply(402, 'Add usage credits or subscribe') });
    assert.equal(credits.reason, 'habis');
    assert.match(credits.advice, /akun yang sama/);
    assert.equal(stateOf(1), 'habis');

    const weekly = await testKey(2, { fetchImpl: async () => reply(429, 'you have reached your weekly usage limit') });
    assert.equal(weekly.reason, 'habis');
    assert.equal(stateOf(2), 'habis');
});

test('a plain rate limit is busy, not spent; a refused key is rejected; anything else is explained', async () => {
    assert.equal((await testKey(1, { fetchImpl: async () => reply(429, 'too many requests') })).reason, 'sibuk');

    const refused = await testKey(2, { fetchImpl: async () => reply(401, 'unauthorized') });
    assert.equal(refused.reason, 'ditolak');
    assert.equal(stateOf(2), 'ditolak');

    resetKeyStates();
    const other = await testKey(1, { fetchImpl: async () => reply(503, 'overloaded') });
    assert.equal(other.reason, 'lainnya');
    assert.match(other.message, /503/);
    assert.equal(stateOf(1), 'aktif', 'a server error never marks a key');

    const said = await testKey(1, { fetchImpl: async () => reply(429, 'something unexpected') });
    assert.equal(said.reason, 'sibuk');
    assert.match(said.message, /Jawaban Ollama: 429 "something unexpected"/);
});

test('a slow or unreachable Ollama is not blamed on the key and leaves its status alone', async () => {
    const slow = await testKey(1, { fetchImpl: async () => { throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }); } });
    assert.equal(slow.reason, 'timeout');
    assert.match(slow.advice, /bukan berarti kunci habis/);

    const down = await testKey(1, { fetchImpl: async () => { throw new Error('fetch failed'); } });
    assert.equal(down.reason, 'tidak_terhubung');
    assert.equal(stateOf(1), 'aktif');
    assert.ok(KEY_TEST_TIMEOUT_MS <= 20000);
});

test('a key that works again after resting is released at once', async () => {
    markKey(KEYS[0], 402, 'Add usage credits');
    assert.equal(stateOf(1), 'habis');

    const result = await testKey(1, { fetchImpl: async () => reply(200) });

    assert.equal(result.ok, true);
    assert.notEqual(stateOf(1), 'habis');
});

test('an empty column cannot be tested', async () => {
    await assert.rejects(testKey(3, { fetchImpl: async () => reply(200) }), /belum diisi/);
    await assert.rejects(testKey('abc', { fetchImpl: async () => reply(200) }), /belum diisi/);
});

test('the route and the buttons exist', async () => {
    const fs = await import('node:fs');
    const page = fs.readFileSync(new URL('../src/console.html', import.meta.url), 'utf8');

    for (const marker of ['id="aiTestAll"', 'data-key-test="1"', 'data-key-test="4"', 'data-key-test-result="2"']) assert.ok(page.includes(marker), marker);

    const { app } = await import('../src/index.js');
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');

    try {
        const empty = await fetch(`http://127.0.0.1:${server.address().port}/ai/key/4/test`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
        assert.equal(empty.status, 422);
    } finally {
        server.close();
    }
});
