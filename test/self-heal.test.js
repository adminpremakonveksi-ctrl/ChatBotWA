import './setup.js';

import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';

import { updateAiSettings } from '../src/ai-settings.js';
import { PROBE_EVERY_MS, healAi, resetProbe } from '../src/ai-recovery.js';
import { loadConversation, saveConversation } from '../src/bot/store.js';
import { run } from '../src/db.js';
import { healed, listHealed } from '../src/heal-log.js';

const KEY = 'heal-key-0000000001';
const answered = { ok: true, status: 200, json: async () => ({ message: { content: '{"ok":true}' } }) };
const refused = (status) => ({ ok: false, status, json: async () => ({ error: 'Add usage credits' }) });
const BASE = Date.now();
const stamp = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
const failedChat = (jid) => saveConversation('toko', jid, { step: 'handed_over', handover_reason: 'AI tidak dapat menjawab: Ollama 402', handed_over_at: stamp() });

const fresh = () => {
    updateAiSettings({ aiKey1: KEY });
    resetProbe();
    run(`DELETE FROM activity_log WHERE source = 'pemulihan'`);
    run(`DELETE FROM conversations`);
};

test.afterEach(() => {
    updateAiSettings({ aiKey1: '' });
});

test('with nothing wrong the AI is not tested and no quota is used', async () => {
    fresh();
    let calls = 0;
    const result = await healAi({ fetchImpl: async () => { calls++; return answered; } });

    assert.equal(result.probe, 'tidak perlu');
    assert.equal(calls, 0);
});

test('chats handed over by a failing AI are tested first and returned only when the AI really answers', async () => {
    fresh();
    failedChat('6281@s.whatsapp.net');

    const down = await healAi({ fetchImpl: async () => refused(402), now: BASE });
    assert.equal(down.probe, 'gagal');
    assert.equal(down.released, 0);
    assert.equal(loadConversation('toko', '6281@s.whatsapp.net').step, 'handed_over');

    const up = await healAi({ fetchImpl: async () => answered, now: BASE + PROBE_EVERY_MS + 1 });
    assert.equal(up.probe, 'ok');
    assert.equal(up.released, 1);
    assert.equal(loadConversation('toko', '6281@s.whatsapp.net').step, 'new');
    assert.ok(listHealed(1).some((h) => /dikembalikan ke bot/.test(h.action)));
});

test('the test is not repeated more often than every five minutes', async () => {
    fresh();
    failedChat('6282@s.whatsapp.net');
    let calls = 0;
    const fetchImpl = async () => { calls++; return refused(402); };

    await healAi({ fetchImpl, now: BASE });
    const again = await healAi({ fetchImpl, now: BASE + 60000 });

    assert.equal(again.probe, 'baru dicek');
    const afterFirst = calls;
    await healAi({ fetchImpl, now: BASE + 120000 });
    assert.equal(calls, afterFirst, 'no new request inside the five minutes');
});

test('the recovery route and the Ringkasan list exist', async () => {
    fresh();
    healed('AI bisa dipakai lagi: 1 chat yang dioper karena AI gagal dikembalikan ke bot', 'otomatis');

    const { app } = await import('../src/index.js');
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');

    try {
        const body = await (await fetch(`http://127.0.0.1:${server.address().port}/heal/summary?hours=24`)).json();
        assert.ok(body.items.length >= 1);
    } finally {
        server.close();
    }

    const fs = await import('node:fs');
    const page = fs.readFileSync(new URL('../src/console.html', import.meta.url), 'utf8');
    assert.ok(page.includes('id="healList"'));
});
