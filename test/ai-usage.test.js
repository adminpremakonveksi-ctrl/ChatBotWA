import './setup.js';

import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import test from 'node:test';

import { recordAiUsage, aiUsage, shopDate } from '../src/ai-usage.js';
import { checkAiBalance } from '../src/ai-balance.js';
import { updateAiSettings } from '../src/ai-settings.js';
import { app } from '../src/index.js';

test('GET /ai/usage reports limits and seven shop-timezone days in chronological order', async () => {
    const today = shopDate();
    recordAiUsage(false, today);
    recordAiUsage(true, today);
    const result = aiUsage(today);
    assert.deepEqual(result.today, { calls: 2, failed: 1, limitTotal: 60, limitPerCustomer: 40 });
    assert.equal(result.days.length, 7);
    assert.deepEqual(result.days.map((day) => day.date), [...result.days.map((day) => day.date)].sort());
    assert.deepEqual(result.days.at(-1), { date: today, calls: 2, failed: 1 });
    assert.match(JSON.stringify(result), /"limitTotal":60/);
});

test('Cek saldo does not add an AI usage call', async () => {
    updateAiSettings({ aiKey1: 'usage-balance-key-1234' });
    const before = aiUsage().today.calls;
    await checkAiBalance({ fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ included: { balance_usd: 1, allowance_usd: 2, period: 'monthly' } }) }) });
    assert.equal(aiUsage().today.calls, before);
    updateAiSettings({ aiKey1: '' });
});

test('GET /ai/usage exposes the dashboard response shape', async () => {
    const server = app.listen(0, '127.0.0.1');
    try {
        await once(server, 'listening');
        const result = await new Promise((resolve, reject) => {
            http.get({ host: '127.0.0.1', port: server.address().port, path: '/ai/usage' }, (incoming) => {
                let body = '';
                incoming.setEncoding('utf8');
                incoming.on('data', (chunk) => { body += chunk; });
                incoming.on('end', () => resolve({ status: incoming.statusCode, body: JSON.parse(body) }));
            }).on('error', reject);
        });
        assert.equal(result.status, 200);
        assert.deepEqual(Object.keys(result.body), ['today', 'days']);
        assert.equal(result.body.days.length, 7);
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
});
