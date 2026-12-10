import './setup.js';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { app } from '../src/index.js';
import { config } from '../src/config.js';
import { now, run } from '../src/db.js';
import { OWNER_LABEL, listConversations, loadConversation, saveConversation } from '../src/bot/store.js';

const SESSION = 'daftar';
const OUTSIDE_HOURS = '2026-12-09 05:00:00';
const INSIDE_HOURS = '2026-12-09 12:00:00';
const SINCE = '2026-12-09 00:00:00';

const addMessage = (jid, direction, createdAt, text = 'pesan') =>
    run(`INSERT INTO message_log (session_key, jid, direction, wa_message_id, text, created_at) VALUES (?, ?, ?, NULL, ?, ?)`, [SESSION, jid, direction, text, createdAt]);

function fresh() {
    run('DELETE FROM conversations');
    run('DELETE FROM message_log');
    config.bot.forceMode = null;
    config.recap.to = ['6281200000000'];
}

const find = (rows, jid) => rows.filter((row) => row.jid === jid);

test('incoming outside active hours without a conversation row is listed with its reason', () => {
    fresh();
    const jid = '6281300000001@s.whatsapp.net';
    addMessage(jid, 'in', OUTSIDE_HOURS, 'Halo kak');

    const rows = find(listConversations(SINCE), jid);

    assert.equal(rows.length, 1);
    assert.equal(rows[0].tidak_dibalas_karena, 'di luar jam bot');
    assert.equal(rows[0].step, 'new');
    assert.equal(rows[0].session_key, SESSION);
    assert.equal(rows[0].last_text, 'Halo kak');
    assert.equal(rows[0].incoming, 1);
    assert.equal(rows[0].phone, '6281300000001');
    assert.equal(rows[0].last_message_at, OUTSIDE_HOURS);
});

test('a chat inside active hours without a reply has no reason', () => {
    fresh();
    const jid = '6281300000002@s.whatsapp.net';
    addMessage(jid, 'in', INSIDE_HOURS);

    assert.equal(find(listConversations(SINCE), jid)[0].tidak_dibalas_karena, null);
});

test('a reply after the last incoming message removes the reason', () => {
    fresh();
    const jid = '6281300000003@s.whatsapp.net';
    addMessage(jid, 'in', OUTSIDE_HOURS);
    addMessage(jid, 'cs', OUTSIDE_HOURS);

    assert.equal(find(listConversations(SINCE), jid)[0].tidak_dibalas_karena, null);
});

test('a forced bot mode never guesses a reason for old messages', () => {
    fresh();
    const jid = '6281300000004@s.whatsapp.net';
    addMessage(jid, 'in', OUTSIDE_HOURS);
    config.bot.forceMode = 'never';

    assert.equal(find(listConversations(SINCE), jid)[0].tidak_dibalas_karena, null);
    config.bot.forceMode = null;
});

test('the owner recap number is listed with the owner label', () => {
    fresh();
    const jid = '6281200000000@s.whatsapp.net';
    addMessage(jid, 'in', INSIDE_HOURS, 'tes bot');

    const rows = find(listConversations(SINCE), jid);

    assert.equal(rows.length, 1);
    assert.equal(rows[0].tidak_dibalas_karena, OWNER_LABEL);
});

test('a customer with an old conversation row moves to the top when writing again', () => {
    fresh();
    const known = '6281300000005@s.whatsapp.net';
    const other = '6281300000006@s.whatsapp.net';
    saveConversation(SESSION, known, { step: 'chat' });
    saveConversation(SESSION, other, { step: 'chat' });
    run(`UPDATE conversations SET last_message_at = '2026-12-09 01:00:00' WHERE jid = ?`, [known]);
    run(`UPDATE conversations SET last_message_at = '2026-12-09 03:00:00' WHERE jid = ?`, [other]);
    addMessage(known, 'in', OUTSIDE_HOURS);

    const rows = listConversations(SINCE);

    assert.deepEqual(rows.map((row) => row.jid).slice(0, 2), [known, other]);
    assert.equal(find(rows, known)[0].last_message_at, OUTSIDE_HOURS);
    assert.equal(find(rows, known)[0].tidak_dibalas_karena, 'di luar jam bot');
    assert.equal(find(rows, known)[0].step, 'chat');
});

test('chats outside the window are not listed and each chat appears once', () => {
    fresh();
    const old = '6281300000007@s.whatsapp.net';
    const busy = '6281300000008@s.whatsapp.net';
    addMessage(old, 'in', '2026-12-07 05:00:00');
    saveConversation(SESSION, busy, { step: 'chat' });
    run(`UPDATE conversations SET last_message_at = ? WHERE jid = ?`, [INSIDE_HOURS, busy]);
    addMessage(busy, 'in', OUTSIDE_HOURS);
    addMessage(busy, 'in', INSIDE_HOURS);

    const rows = listConversations(SINCE);

    assert.equal(find(rows, old).length, 0);
    assert.equal(find(rows, busy).length, 1);
    assert.equal(find(rows, busy)[0].incoming, 2);
});

test('listing never creates conversation rows', () => {
    fresh();
    addMessage('6281300000009@s.whatsapp.net', 'in', OUTSIDE_HOURS);

    listConversations(SINCE);

    assert.equal(loadConversation(SESSION, '6281300000009@s.whatsapp.net').step, 'new');
    assert.equal(run('DELETE FROM conversations').changes, 0);
});

test('conversation panel works for a chat without a conversation row', async () => {
    fresh();
    const jid = '6281300000010@s.whatsapp.net';
    addMessage(jid, 'in', OUTSIDE_HOURS, 'Tanya katalog');
    const server = app.listen(0, '127.0.0.1');

    try {
        await once(server, 'listening');
        const base = `http://127.0.0.1:${server.address().port}`;
        const panel = await fetch(`${base}/conversations/${SESSION}/${encodeURIComponent(jid)}`);
        const body = await panel.json();

        assert.equal(panel.status, 200);
        assert.equal(body.conversation.step, 'new');
        assert.deepEqual(body.messages.map((message) => message.text), ['Tanya katalog']);

        addMessage(jid, 'in', now());
        const list = await fetch(`${base}/conversations?hours=2`).then((response) => response.json());

        assert.equal(list.conversations.filter((row) => row.jid === jid).length, 1);
    } finally {
        server.close();
    }
});
