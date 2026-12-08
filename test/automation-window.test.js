import './setup.js';

import assert from 'node:assert/strict';
import test from 'node:test';

import { Bot } from '../src/bot/bot.js';
import { storeMessageLooksAuto } from '../src/bot/auto-messages.js';
import { loadConversation, logMessage, saveConversation } from '../src/bot/store.js';
import { rememberLid } from '../src/lid.js';
import { get, run } from '../src/db.js';

const SESSION = 'utama';
const PHONE_AWAY = 'Terima kasih telah menghubungi Prema Konveksi. Mohon menunggu ya kak, pesan kakak akan segera kami respon ketika customer service online kembali. Jam kerja customer service (fast response), adalah pukul 08.30 sd 17.00';

const fresh = (jid) => {
    run('DELETE FROM conversations');
    run('DELETE FROM message_log');
    saveConversation(SESSION, jid, { step: 'new' });

    return jid;
};

const customerWrote = (jid, minutesAgo = 0, text = 'halo kak') => {
    logMessage({ sessionKey: SESSION, jid, direction: 'in', waMessageId: `in-${Math.random()}`, text });
    if (minutesAgo) run(`UPDATE message_log SET created_at = datetime('now', ?) WHERE session_key = ? AND jid = ? AND direction = 'in'`, [`-${minutesAgo} minutes`, SESSION, jid]);
};

const csWrote = (jid, minutesAgo = 0, text = 'Halo kak, saya Anggun dari CS') => {
    logMessage({ sessionKey: SESSION, jid, direction: 'cs', waMessageId: `cs-${Math.random()}`, text });
    if (minutesAgo) run(`UPDATE message_log SET created_at = datetime('now', ?) WHERE session_key = ? AND jid = ? AND direction = 'cs'`, [`-${minutesAgo} minutes`, SESSION, jid]);
};

test('a human reply ten minutes later in a chat the bot never answered takes over as CS (harness J)', () => {
    const jid = fresh('6281110000101@s.whatsapp.net');
    customerWrote(jid, 10, 'halo kak, mau tanya harga');

    assert.equal(storeMessageLooksAuto(SESSION, jid), null, 'ten minutes later a store message is a person, not the greeting');

    new Bot({ isActive: () => true }).onOwnMessage(SESSION, { jid, id: 'human-j', text: 'Halo kak, ini Anggun. Harga kaos mulai 85 ribu ya.' });
    const conversation = loadConversation(SESSION, jid);
    assert.equal(conversation.step, 'handed_over', 'the human reply locks the chat even though the bot never answered it');
    assert.equal(conversation.handover_reason, 'CS membalas');
});

test('an automatic store message is only automatic inside the 120 seconds after the customer', () => {
    const brandNew = fresh('6281110000102@s.whatsapp.net');
    customerWrote(brandNew);
    assert.equal(storeMessageLooksAuto(SESSION, brandNew), 'chat baru');

    const later = fresh('6281110000103@s.whatsapp.net');
    customerWrote(later, 3);
    assert.equal(storeMessageLooksAuto(SESSION, later), null, 'three minutes later it is not automation anymore');
});

test('a chat with no customer message at all is still the automatic greeting', () => {
    const jid = fresh('6281110000104@s.whatsapp.net');
    assert.equal(storeMessageLooksAuto(SESSION, jid), 'chat baru');
});

test('an unreadable store message inside the 120 seconds is automation even in a chat CS answered before', () => {
    const jid = fresh('6281110000105@s.whatsapp.net');
    saveConversation(SESSION, jid, { step: 'chat' });
    csWrote(jid, 90);
    customerWrote(jid, 0, 'kak masih buka?');

    assert.equal(
        storeMessageLooksAuto(SESSION, jid),
        'dalam 120 detik setelah pesan pelanggan',
        'the timing decides before the CS row, so the automatic message never extends the lock',
    );

    const quiet = fresh('6281110000106@s.whatsapp.net');
    saveConversation(SESSION, quiet, { step: 'chat' });
    csWrote(quiet, 90);
    customerWrote(quiet, 10, 'kaosnya jadi berapa lama?');
    assert.equal(storeMessageLooksAuto(SESSION, quiet), null, 'ten minutes later the same chat gets a person');
});

test('a readable human reply inside the 120 seconds still counts as CS', () => {
    const jid = fresh('6281110000107@s.whatsapp.net');
    saveConversation(SESSION, jid, { step: 'chat' });
    csWrote(jid, 90);
    customerWrote(jid, 0, 'kak masih buka?');

    assert.equal(storeMessageLooksAuto(SESSION, jid, Date.now(), { readable: true }), null, 'a readable store message with unrecognised words is a person in a chat CS already answered');

    const bot = new Bot({ isActive: () => true });
    bot.onOwnMessage(SESSION, { jid, id: 'human-readable', text: 'Iya kak, masih buka sampai jam 5 sore.' });
    assert.equal(loadConversation(SESSION, jid).handover_reason, 'CS membalas', 'the readable reply locks the chat');

    const auto = fresh('6281110000108@s.whatsapp.net');
    saveConversation(SESSION, auto, { step: 'chat' });
    csWrote(auto, 90);
    customerWrote(auto, 0, 'halo kak');
    new Bot({ isActive: () => true }).onOwnMessage(SESSION, { jid: auto, id: 'auto-away', text: PHONE_AWAY });
    assert.equal(get(`SELECT COUNT(*) AS n FROM message_log WHERE jid = ? AND direction = 'cs'`, [auto]).n, 1, 'the recognised automatic text is never counted as a CS reply');
    assert.equal(loadConversation(SESSION, auto).step, 'chat', 'and it locks nothing');
});

test('the last customer message is looked up through both the LID and the phone alias', () => {
    run('DELETE FROM lid_map');
    const lid = '28067997159547@lid';
    const pn = '6281110000109@s.whatsapp.net';
    rememberLid(lid, pn);

    const jid = fresh(pn);
    customerWrote(pn, 0, 'halo kak, mau tanya kaos');

    assert.equal(storeMessageLooksAuto(SESSION, lid), 'chat baru', 'the customer message under the phone number is found for the LID chat');

    fresh(pn);
    customerWrote(pn, 10, 'halo kak');
    assert.equal(storeMessageLooksAuto(SESSION, lid), null, 'and its time is used, not a made up greeting');});

test('a LID chat whose phone number is not known yet is never called automatic without time evidence', () => {
    run('DELETE FROM lid_map');
    const lid = '28067997159599@lid';
    const jid = fresh(lid);

    assert.equal(storeMessageLooksAuto(SESSION, jid), null, 'no mapping and no customer message: the safe answer is a person');

    customerWrote(lid);
    assert.equal(storeMessageLooksAuto(SESSION, jid), 'chat baru', 'a customer message in the same LID chat is real evidence');
});
