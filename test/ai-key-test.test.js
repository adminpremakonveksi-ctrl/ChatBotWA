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
    assert.match(credits.message, /tidak membuktikan kuncinya pernah dipakai/);
    assert.match(credits.advice, /akses model/);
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

test('a failed dashboard request carries its guide, so the pop-up explains a known error instead of calling it unknown', async () => {
    const { app } = await import('../src/index.js');
    const { manager } = await import('../src/manager.js');
    const original = manager.defaultSession;
    manager.defaultSession = async () => ({ syncCatalog: async () => { throw new Error('Ollama 402: Add usage credits or subscribe'); } });
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');

    try {
        const known = await fetch(`http://127.0.0.1:${server.address().port}/catalog/sync`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
        const body = await known.json();
        assert.equal(known.status, 500);
        assert.equal(body.guide.level, 'tindak');
        assert.match(body.guide.todo, /usage credits/);

        manager.defaultSession = async () => ({ syncCatalog: async () => { throw new Error('sesuatu yang belum pernah terjadi'); } });
        const unknown = await (await fetch(`http://127.0.0.1:${server.address().port}/catalog/sync`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json();
        assert.equal(unknown.guide, undefined, 'an unknown error carries no guide, so the page keeps its own wording');
    } finally {
        manager.defaultSession = original;
        server.close();
    }
});

test('402 and a retired model each have their own plain guide, and the model hint no longer promises a free plan', async () => {
    const { guideOf } = await import('../src/errors.js');
    const fs = await import('node:fs');

    const credits = guideOf('Ollama 402: Add usage credits or subscribe and save up to 66%');
    assert.equal(credits.level, 'tindak');
    assert.match(credits.todo, /ollama\.com\/settings/);
    assert.match(credits.todo, /lokal/);

    const retired = guideOf('Ollama 410: gemma3:4b was retired on July 15, 2026. Try glm-5.3-flash:cloud.');
    assert.equal(retired.level, 'tindak');
    assert.match(retired.todo, /Ganti nama model/);

    const page = fs.readFileSync(new URL('../src/console.html', import.meta.url), 'utf8');
    assert.equal(page.includes('Paket gratis Ollama Cloud'), false);
});

test('on a 402 the test also tries the /v1 path Ollama shows on its key page and reads the balance', async () => {
    const seen = [];
    const fetchImpl = async (url) => {
        seen.push(String(url).replace(/^https?:\/\/[^/]+/, ''));
        if (String(url).endsWith('/api/chat')) return reply(402, 'Add usage credits or subscribe');
        if (String(url).endsWith('/v1/chat/completions')) return { ok: true, status: 200, json: async () => ({ choices: [] }) };

        return { ok: true, status: 200, text: async () => '{"credits":0}' };
    };

    const result = await testKey(1, { fetchImpl });

    assert.equal(result.reason, 'habis');
    assert.deepEqual(seen.sort(), ['/api/balance', '/api/chat', '/v1/chat/completions']);
    assert.match(result.message, /Jalur \/v1 .*BERHASIL/);
    assert.match(result.message, /Saldo menurut Ollama: \{"credits":0\}/);
    assert.match(result.advice, /pindah ke jalur \/v1/);
});

test('when /v1 is refused too, the answer says so and points at credits; other statuses make no extra requests', async () => {
    const seen = [];
    const refused402 = async (url) => {
        seen.push(String(url));
        return String(url).endsWith('/api/balance') ? { ok: false, status: 404, text: async () => '' } : reply(402, 'Add usage credits');
    };
    const result = await testKey(2, { fetchImpl: refused402 });

    assert.match(result.message, /Jalur \/v1 .*402/);
    assert.match(result.message, /tidak bisa dibaca \(404\)/);
    assert.match(result.advice, /tambah kredit/);

    seen.length = 0;
    await testKey(1, { fetchImpl: async (url) => { seen.push(String(url)); return reply(429, 'you have reached your weekly usage limit'); } });
    assert.equal(seen.length, 1, 'only a 402 triggers the extra checks');
});
