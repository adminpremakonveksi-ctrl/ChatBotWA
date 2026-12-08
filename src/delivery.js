import { BufferJSON, proto } from 'baileys';

import { all, get, now, run } from './db.js';
import { conversationJid, isLid, isPn, userOf } from './lid.js';

const sameConversation = (jid, key) => !key?.remoteJid || Boolean(jid && conversationJid(jid) === conversationJid(key.remoteJid));

export function enqueueDelivery(sessionKey, jid, action, id, intent, staff = false) {
    run(`INSERT OR IGNORE INTO outgoing_queue (id, session_key, jid, action, intent, staff, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [id, sessionKey, jid, JSON.stringify(action), intent ?? null, Number(staff), now()]);
}

export const pendingDeliveries = (sessionKey, jid = null) => all(
    `SELECT rowid AS sequence, * FROM outgoing_queue WHERE session_key = ? ${jid ? 'AND jid = ?' : ''} ORDER BY rowid`,
    jid ? [sessionKey, jid] : [sessionKey],
).map((row) => ({ ...row, action: JSON.parse(row.action) }));

export const addressOf = (jid) => {
    const text = String(jid ?? '');
    const jenisAlamat = isLid(text) ? 'lid' : isPn(text) ? 'pn' : text.endsWith('@g.us') ? 'grup' : 'lain';

    return { nomor: jenisAlamat === 'pn' ? userOf(text) : null, jenisAlamat };
};

export function queueAge(sessionKey, jid = null) {
    const rows = pendingDeliveries(sessionKey, jid);
    if (!rows.length) return { rows: 0, oldestSeconds: null };
    const oldest = Date.parse(`${String(rows[0].created_at).replace(' ', 'T')}Z`);

    return { rows: rows.length, oldestSeconds: Number.isNaN(oldest) ? null : Math.max(0, Math.round((Date.now() - oldest) / 1000)) };
}

export function flushFailureFields(sessionKey, error = null) {
    const detail = error?.antrean ?? null;
    if (detail) {
        return {
            jid: detail.jid ?? null,
            jenisAlamat: detail.jenisAlamat ?? null,
            barisTertunda: detail.barisTertunda ?? null,
            umurTertuaDetik: detail.umurTertuaDetik ?? null,
            percobaan: detail.percobaan ?? null,
        };
    }
    const rows = pendingDeliveries(sessionKey);
    if (!rows.length) return { jid: null, jenisAlamat: null, barisTertunda: 0, umurTertuaDetik: null, percobaan: null };
    const alamat = addressOf(rows[0].jid);

    return {
        jid: alamat.nomor ?? userOf(rows[0].jid),
        jenisAlamat: alamat.jenisAlamat,
        barisTertunda: rows.length,
        umurTertuaDetik: queueAge(sessionKey).oldestSeconds,
        percobaan: null,
    };
}

export function noteDeliveryFailure(sessionKey, jid, error, extra = {}) {
    if (!error || typeof error !== 'object' || error.antrean) return error;
    const alamat = addressOf(jid);
    const queue = queueAge(sessionKey, jid);
    error.antrean = {
        jid: alamat.nomor ?? userOf(jid),
        jenisAlamat: alamat.jenisAlamat,
        barisTertunda: queue.rows,
        umurTertuaDetik: queue.oldestSeconds,
        ...extra,
    };

    return error;
}

export const completeDelivery = (id) => run('DELETE FROM outgoing_queue WHERE id = ?', [id]);
export const cancelDeliveries = (sessionKey, jid) => run('DELETE FROM outgoing_queue WHERE session_key = ? AND jid = ? AND staff = 0', [sessionKey, jid]);

export function rememberRetryMessage(sessionKey, message) {
    if (!message?.key?.id || !message.message) return;
    const original = message.message.deviceSentMessage?.message ?? message.message;
    run(`INSERT OR IGNORE INTO wa_retry_messages (session_key, message_id, jid, message, created_at) VALUES (?, ?, ?, ?, ?)`,
        [sessionKey, message.key.id, message.key.remoteJid ?? '', JSON.stringify(original, BufferJSON.replacer), now()]);
}

export function preparedRetryMessage(sessionKey, key) {
    const row = get('SELECT jid, message FROM wa_retry_messages WHERE session_key = ? AND message_id = ?', [sessionKey, key?.id ?? '']);
    return row && sameConversation(row.jid, key) ? proto.Message.fromObject(JSON.parse(row.message, BufferJSON.reviver)) : undefined;
}

export function retryMessage(sessionKey, key) {
    const prepared = preparedRetryMessage(sessionKey, key);
    if (prepared) return prepared;
    const old = get(`SELECT jid, text FROM message_log WHERE session_key = ? AND wa_message_id = ? AND direction = 'out' LIMIT 1`, [sessionKey, key?.id ?? '']);
    return old?.text && sameConversation(old.jid, key) && !old.text.startsWith('[file]') ? proto.Message.fromObject({ conversation: old.text }) : undefined;
}

export function pruneRetryMessages() {
    run(`DELETE FROM wa_retry_messages WHERE created_at < datetime('now', '-7 days')
        AND NOT EXISTS (SELECT 1 FROM outgoing_queue q WHERE q.session_key = wa_retry_messages.session_key AND q.id = wa_retry_messages.message_id)`);
}

export function clearSessionState(sessionKey) {
    const queue = run('DELETE FROM outgoing_queue WHERE session_key = ?', [sessionKey]).changes;
    const retry = run('DELETE FROM wa_retry_messages WHERE session_key = ?', [sessionKey]).changes;

    return { queue, retry };
}
