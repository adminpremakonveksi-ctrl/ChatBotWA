import './setup.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { once } from 'node:events';
import test from 'node:test';
import { app } from '../src/index.js';
import { Bot } from '../src/bot/bot.js';
import { listActivity } from '../src/activity.js';
import { get, run } from '../src/db.js';
import { handoverReasons, loadConversation, markHandover, releaseUnreadableHandovers, saveConversation } from '../src/bot/store.js';
import { UNREADABLE_OWN, handoverShort, handoverText, minutesLeft, resumeStep, returnMinutes } from '../src/bot/handover-reasons.js';

const SESSION = 'utama';
const reset = () => {
    run('DELETE FROM conversations');
    run('DELETE FROM message_log');
    run(`DELETE FROM activity_log`);
};
const handedAgo = (jid, minutes) => run(
    `UPDATE conversations SET handed_over_at = datetime('now', ?) WHERE session_key = ? AND jid = ?`,
    [`-${minutes} minutes`, SESSION, jid],
);
const rowOf = (jid) => get('SELECT * FROM conversations WHERE session_key = ? AND jid = ?', [SESSION, jid]);

test('a chat held because a shop-device message was unreadable returns to the bot after thirty minutes and keeps what the customer said (client, 2026-12-05)', () => {
    reset();
    const jid = '6281234500001@s.whatsapp.net';
    saveConversation(SESSION, jid, { step: 'chat', name: 'Rina', product: 'kaos' });
    markHandover(SESSION, jid, UNREADABLE_OWN);
    assert.equal(returnMinutes(), 30);

    handedAgo(jid, 29);
    assert.equal(loadConversation(SESSION, jid).step, 'handed_over', 'not before thirty minutes');
    assert.deepEqual(releaseUnreadableHandovers(), []);
    assert.equal(rowOf(jid).step, 'handed_over');

    handedAgo(jid, 31);
    const live = loadConversation(SESSION, jid);
    assert.equal(live.step, 'chat', 'the bot answers the next message even before the stored row is updated');
    assert.equal(live.handover_reason, null);
    assert.equal(live.name, 'Rina');
    assert.equal(rowOf(jid).step, 'handed_over', 'reading never writes');

    assert.deepEqual(releaseUnreadableHandovers(), [jid]);
    const stored = rowOf(jid);
    assert.equal(stored.step, 'chat');
    assert.equal(stored.name, 'Rina');
    assert.equal(stored.product, 'kaos');
    assert.equal(stored.handover_reason, null);
    assert.equal(stored.handed_over_at, null);
    assert.ok(get(`SELECT 1 AS found FROM message_log WHERE jid = ? AND direction = 'step' AND text = 'kembali ke bot'`, [jid]));
    assert.deepEqual(releaseUnreadableHandovers(), [], 'releasing twice changes nothing');
});

test('a chat with nothing collected yet returns as a new chat', () => {
    reset();
    const jid = '6281234500002@s.whatsapp.net';
    markHandover(SESSION, jid, UNREADABLE_OWN);
    handedAgo(jid, 45);
    assert.deepEqual(releaseUnreadableHandovers(), [jid]);
    assert.equal(rowOf(jid).step, 'new');
    assert.equal(resumeStep({ name: null, product: null, order_info: null, notes: null }), 'new');
    assert.equal(resumeStep({ name: null, product: null, order_info: '{}', notes: null }), 'chat');
});

test('only the unreadable-message hold returns by itself: CS replies, console takeovers and AI hand-overs stay with CS', () => {
    reset();
    const kept = {
        cs: ['6281234500003@s.whatsapp.net', 'CS membalas'],
        console: ['6281234500004@s.whatsapp.net', 'diambil alih dari konsol'],
        ai: ['6281234500005@s.whatsapp.net', 'AI tidak dapat menjawab: harga'],
    };
    for (const [jid, reason] of Object.values(kept)) {
        markHandover(SESSION, jid, reason);
        handedAgo(jid, 600);
    }
    assert.deepEqual(releaseUnreadableHandovers(), []);
    for (const [jid, reason] of Object.values(kept)) {
        assert.equal(rowOf(jid).handover_reason, reason);
        assert.equal(rowOf(jid).step, 'handed_over');
    }
});

test('a readable CS reply while the hold is running turns it into a normal takeover that the hold timer never releases', () => {
    reset();
    const jid = '6281234500006@s.whatsapp.net';
    markHandover(SESSION, jid, UNREADABLE_OWN);
    markHandover(SESSION, jid, 'CS membalas');
    handedAgo(jid, 30);
    assert.deepEqual(releaseUnreadableHandovers(), []);
    assert.equal(loadConversation(SESSION, jid).handover_reason, 'CS membalas', 'the unreadable-message timer does not release a CS takeover');

    handedAgo(jid, 121);
    assert.equal(loadConversation(SESSION, jid).step, 'new', 'the CS quiet minutes end by themselves, so the bot answers the next message');
});

test('every hand-over is written to the activity feed once with its reason, and CS takeovers are not called bot hand-overs', () => {
    reset();
    const jid = '6281234500007@s.whatsapp.net';
    markHandover(SESSION, jid, 'AI tidak dapat menjawab: ongkir');
    markHandover(SESSION, jid, 'AI tidak dapat menjawab: ongkir');
    const handovers = listActivity({ source: 'bot' }).filter((entry) => /^Diserahkan ke CS/.test(entry.action));
    assert.equal(handovers.length, 1, 'a repeated reason is not logged again');
    assert.match(handovers[0].action, /\+6281234500007/);
    assert.match(handovers[0].detail, /ongkir/);

    markHandover(SESSION, jid, 'CS membalas');
    markHandover(SESSION, jid, 'CS membalas');
    const takeovers = listActivity({ source: 'bot' }).filter((entry) => /^CS mengambil alih/.test(entry.action));
    assert.equal(takeovers.length, 1);
    assert.equal(handovers.length, listActivity({ source: 'bot' }).filter((entry) => /^Diserahkan ke CS/.test(entry.action)).length);
});

test('the reason summary counts distinct chats, ignores CS takeovers and names the most common reason first', () => {
    reset();
    for (const jid of ['6281234500008@s.whatsapp.net', '6281234500009@s.whatsapp.net']) {
        markHandover(SESSION, jid, UNREADABLE_OWN);
        markHandover(SESSION, jid, UNREADABLE_OWN);
        markHandover(SESSION, jid, UNREADABLE_OWN);
    }
    markHandover(SESSION, '6281234500010@s.whatsapp.net', 'pesan berulang');
    markHandover(SESSION, '6281234500011@s.whatsapp.net', 'CS membalas');

    const summary = handoverReasons(24, 5);
    assert.equal(summary.total, 3);
    assert.deepEqual(summary.reasons.map((row) => [row.reason, row.n]), [[UNREADABLE_OWN, 2], ['pesan berulang', 1]]);
});

test('the bot returns held chats on its own delivery cycle and records it as a self-recovery; a store without the feature is left alone', () => {
    reset();
    run(`DELETE FROM activity_log`);
    const jid = '6281234500012@s.whatsapp.net';
    markHandover(SESSION, jid, UNREADABLE_OWN);
    handedAgo(jid, 40);
    const bot = new Bot({ isActive: () => true, debounceMs: 0 });
    assert.deepEqual(bot.returnHeldChats(), [jid]);
    assert.ok(listActivity({ source: 'pemulihan' }).some((entry) => /kembali dijawab bot/.test(entry.action)));
    assert.deepEqual(bot.returnHeldChats(), []);
    assert.equal(listActivity({ source: 'pemulihan' }).length, 1, 'nothing to return, nothing recorded');

    const plain = new Bot({ isActive: () => true, debounceMs: 0, store: {} });
    assert.deepEqual(plain.returnHeldChats(), []);
});

test('plain words for the dashboard: the hold says when the bot returns and that no re-scan is needed; other reasons are readable too', () => {
    const at = new Date('2026-12-05T10:00:00Z');
    const text = handoverText(UNREADABLE_OWN, '2026-12-05 09:50:00', at);
    assert.match(text, /sekitar 20 menit lagi/);
    assert.match(text, /Tidak perlu scan ulang/);
    assert.match(handoverText(UNREADABLE_OWN, '2026-12-05 09:20:00', at), /sebentar lagi/);
    assert.equal(minutesLeft('2026-12-05 09:50:00', at), 20);
    assert.equal(minutesLeft('2026-12-05 08:00:00', at), 0);
    assert.match(handoverText('CS membalas'), /CS membalas dari HP/);
    assert.match(handoverText('balasan AI ditahan penjaga: uang'), /ditahan/);
    assert.equal(handoverText('alasan baru yang belum dikenal'), 'alasan baru yang belum dikenal');
    assert.equal(handoverText(''), '');
    assert.equal(handoverShort(UNREADABLE_OWN), 'pesan toko belum terbaca, bot kembali sendiri');
    assert.equal(handoverShort('pesan berulang'), 'pesan berulang');
});

test('the conversation list and Ringkasan carry the plain reason, and the dashboard shows it', async () => {
    reset();
    run(`DELETE FROM settings WHERE "key" = 'incoming:last_at'`);
    const held = '6281234500013@s.whatsapp.net';
    const free = '6281234500014@s.whatsapp.net';
    saveConversation(SESSION, held, { step: 'chat', name: 'Dewi' });
    markHandover(SESSION, held, UNREADABLE_OWN);
    saveConversation(SESSION, free, { step: 'chat', name: 'Sari' });
    run(`INSERT INTO settings ("key", value) VALUES ('incoming:last_at', '2026-12-05 10:00:00') ON CONFLICT("key") DO UPDATE SET value = excluded.value`);

    const server = app.listen(0, '127.0.0.1');
    try {
        await once(server, 'listening');
        const base = `http://127.0.0.1:${server.address().port}`;
        const list = await fetch(`${base}/conversations?hours=24`).then((response) => response.json());
        const byJid = Object.fromEntries(list.conversations.map((row) => [row.jid, row]));
        assert.match(byJid[held].handover_text, /Tidak perlu scan ulang/);
        assert.equal(byJid[held].handover_short, 'pesan toko belum terbaca, bot kembali sendiri');
        assert.equal(byJid[free].handover_text, '');
        assert.equal(byJid[free].handover_short, '');

        const detail = await fetch(`${base}/conversations/${SESSION}/${encodeURIComponent(held)}`).then((response) => response.json());
        assert.match(detail.conversation.handover_text, /menit lagi|sebentar lagi/);

        const info = await fetch(`${base}/info`).then((response) => response.json());
        assert.equal(info.lastIncomingAt, '2026-12-05 10:00:00');
        assert.ok(info.handovers.some((row) => row.n === 1 && /Tidak perlu scan ulang/.test(row.text)));
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }

    const page = fs.readFileSync(new URL('../src/console.html', import.meta.url), 'utf8');
    assert.match(page, /id="handoverNote"/);
    assert.match(page, /function renderHandovers/);
    assert.match(page, /renderHandovers\(info\)/);
    assert.match(page, /c\.handover_short \|\| c\.handover_reason/);
    assert.match(page, /c\.handover_text \|\| c\.handover_reason/);
    assert.match(page, /di luar jam aktif/);
});

test('an unreadable shop-device message never takes over a chat that CS or the AI hand-over already holds, so no timer can return it', () => {
    reset();
    const csChat = '6281234500015@s.whatsapp.net';
    const aiChat = '6281234500016@s.whatsapp.net';
    markHandover(SESSION, csChat, 'CS membalas');
    markHandover(SESSION, aiChat, 'AI tidak dapat menjawab: stok');
    markHandover(SESSION, csChat, UNREADABLE_OWN);
    markHandover(SESSION, aiChat, UNREADABLE_OWN);
    handedAgo(csChat, 120);
    handedAgo(aiChat, 120);

    assert.equal(rowOf(csChat).handover_reason, 'CS membalas');
    assert.equal(rowOf(aiChat).handover_reason, 'AI tidak dapat menjawab: stok');
    assert.deepEqual(releaseUnreadableHandovers(), []);
    handedAgo(csChat, 30);
    handedAgo(aiChat, 30);
    assert.equal(loadConversation(SESSION, csChat).step, 'handed_over', 'inside the CS quiet minutes the bot stays quiet');
    assert.equal(loadConversation(SESSION, aiChat).step, 'handed_over', 'an AI hand-over never returns by timer');
});

test('a stale hand-over that already expired does not block a new unreadable-message hold', () => {
    reset();
    const jid = '6281234500017@s.whatsapp.net';
    markHandover(SESSION, jid, 'CS membalas');
    handedAgo(jid, 60 * 30);
    assert.equal(loadConversation(SESSION, jid).step, 'new', 'the old takeover expired after the hand-over hours');

    markHandover(SESSION, jid, UNREADABLE_OWN);
    assert.equal(rowOf(jid).handover_reason, UNREADABLE_OWN);
    assert.equal(rowOf(jid).step, 'handed_over');
});

test('a returned chat that gets another unreadable message is held again, because CS is clearly still writing there', () => {
    reset();
    const jid = '6281234500018@s.whatsapp.net';
    saveConversation(SESSION, jid, { step: 'chat', name: 'Wati' });
    markHandover(SESSION, jid, UNREADABLE_OWN);
    handedAgo(jid, 40);
    assert.deepEqual(releaseUnreadableHandovers(), [jid]);
    assert.equal(rowOf(jid).step, 'chat');

    markHandover(SESSION, jid, UNREADABLE_OWN);
    assert.equal(rowOf(jid).step, 'handed_over');
    assert.equal(rowOf(jid).handover_reason, UNREADABLE_OWN);
    assert.equal(rowOf(jid).name, 'Wati');
    assert.equal(listActivity({ source: 'bot' }).filter((entry) => /^Diserahkan ke CS/.test(entry.action)).length, 2, 'the second hold after a return is a new event');
});
