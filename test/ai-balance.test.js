import './setup.js';

import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import test from 'node:test';

import { checkAiBalance } from '../src/ai-balance.js';
import { keyStatus } from '../src/ai-keys.js';
import { aiSettings, updateAiSettings } from '../src/ai-settings.js';
import { config } from '../src/config.js';
import { app } from '../src/index.js';

const key = 'balance-secret-token-9876';
const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, text: async () => typeof body === 'string' ? body : JSON.stringify(body) });
const base = { included: { balance_usd: '1.25', allowance_usd: 10, period: 'monthly', unknown: 'ignored' }, purchased: { balance_usd: '2.50', extra: true }, unknown: 'ignored' };

test.beforeEach(() => updateAiSettings({ aiKey1: key, host: 'https://ollama.com' }));
test.afterEach(() => updateAiSettings({ aiKey1: '' }));

test('balance accepts numeric strings, ignores unknown fields and sends one GET with its bearer key', async () => {
    const calls = [];
    const result = await checkAiBalance({ fetchImpl: async (url, options) => { calls.push({ url, options }); return reply(200, base); }, now: () => new Date('2026-11-20T00:00:00.000Z') });
    assert.deepEqual(result, { ok: true, checkedAt: '2026-11-20T00:00:00.000Z', included: { balanceUsd: 1.25, allowanceUsd: 10, period: 'monthly' }, purchased: { balanceUsd: 2.5 } });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://ollama.com/api/balance');
    assert.equal(calls[0].options.method, 'GET');
    assert.equal(calls[0].options.headers.Authorization, `Bearer ${key}`);
    assert.equal(calls[0].options.signal.aborted, false);
    assert.equal(JSON.stringify(result).includes(key), false);
    assert.deepEqual(aiSettings().balanceLast, result);
});

test('empty key returns the Indonesian missing-key result without making a request', async () => {
    updateAiSettings({ aiKey1: '' });
    let calls = 0;
    const result = await checkAiBalance({ fetchImpl: async () => { calls++; } });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'belum_diisi');
    assert.equal(calls, 0);
});

test('401 and 403 are refused and the key never appears in the result', async () => {
    const result = await checkAiBalance({ fetchImpl: async () => reply(401, { error: `bad ${key}` }) });
    assert.equal(result.reason, 'ditolak');
    assert.equal(JSON.stringify(result).includes(key), false);
    assert.equal(keyStatus()[0].state, 'ditolak');
});

test('network failure keeps the prior key status', async () => {
    await checkAiBalance({ fetchImpl: async () => reply(200, base) });
    const before = keyStatus()[0];
    const result = await checkAiBalance({ fetchImpl: async () => { throw Object.assign(new Error(`ENOTFOUND ${key}`), { code: 'ENOTFOUND' }); } });
    assert.equal(result.reason, 'jaringan');
    assert.equal(JSON.stringify(result).includes(key), false);
    assert.deepEqual(keyStatus()[0], before);
});

test('an unexpected response shape returns a clipped explanation without the key', async () => {
    const result = await checkAiBalance({ fetchImpl: async () => reply(200, { nope: `${key}${'x'.repeat(300)}` }) });
    assert.equal(result.reason, 'tidak_dikenal');
    assert.ok(result.message.length <= 240);
    assert.equal(JSON.stringify(result).includes(key), false);
});

test('POST /ai/balance always returns HTTP 200 JSON and performs one simulated request', async () => {
    const oldFetch = globalThis.fetch;
    const calls = [];
    globalThis.fetch = async (url, options) => { calls.push({ url, options }); return reply(200, base); };
    const server = app.listen(0, '127.0.0.1');
    try {
        await once(server, 'listening');
        const response = await new Promise((resolve, reject) => {
            const request = http.request({ host: '127.0.0.1', port: server.address().port, path: '/ai/balance', method: 'POST' }, (incoming) => {
                let body = '';
                incoming.setEncoding('utf8');
                incoming.on('data', (chunk) => { body += chunk; });
                incoming.on('end', () => resolve({ status: incoming.statusCode, body: JSON.parse(body) }));
            });
            request.on('error', reject);
            request.end();
        });
        assert.equal(response.status, 200);
        assert.equal(response.body.ok, true);
        assert.equal(calls.length, 1);
    } finally {
        globalThis.fetch = oldFetch;
        await new Promise((resolve) => server.close(resolve));
    }
});

test('the real Ollama answer of 2026-11-20 is accepted: period is an object with from and until, and the purchased balance is read', async () => {
    const real = { included: { balance_usd: 0, allowance_usd: 0, period: { from: '2026-11-20T10:30:08.052774Z', until: '2026-12-20T10:30:08.052774Z' } }, purchased: { balance_usd: 10 } };
    const result = await checkAiBalance({ fetchImpl: async () => reply(200, real), now: () => new Date('2026-11-20T11:00:00.000Z') });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.purchased.balanceUsd, 10);
    assert.deepEqual(result.included, { balanceUsd: 0, allowanceUsd: 0, period: { from: '2026-11-20T10:30:08.052774Z', until: '2026-12-20T10:30:08.052774Z' } });
});

test('an unusual period shape never rejects an otherwise valid balance', async () => {
    const odd = { included: { balance_usd: 1, allowance_usd: 5, period: 12345 }, purchased: { balance_usd: 3 } };
    const result = await checkAiBalance({ fetchImpl: async () => reply(200, odd) });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.included.period, null);
    assert.equal(result.purchased.balanceUsd, 3);
});
