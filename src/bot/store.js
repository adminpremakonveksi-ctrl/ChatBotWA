import { config } from '../config.js';
import { recordActivity } from '../activity.js';
import { all, get, now, run } from '../db.js';
import { healed } from '../heal-log.js';
import { logger } from '../logger.js';
import { CS_REASONS, UNREADABLE_OWN, csQuietMinutes, minutesSince, resumeStep, returnMinutes, returnsToBot } from './handover-reasons.js';
import { confirmTopic } from './confirm-topic.js';
import { isBotActive, utcOffsetMinutes } from './schedule.js';
import { normalise } from '../text.js';
import { wordSet } from './words.js';
import { cancelDeliveries } from '../delivery.js';
import { cancelIncoming } from '../inbox.js';

const local = () => `${utcOffsetMinutes() >= 0 ? '+' : ''}${utcOffsetMinutes()} minutes`;

const COLUMNS = ['step', 'name', 'origin', 'product', 'return_step', 'handed_over_at', 'handover_reason', 'last_message_at', 'quantity', 'details', 'detail_index', 'misses', 'notes', 'offered_cs', 'order_info', 'introduced_at', 'confirm_cs_since', 'confirm_cs_reason', 'confirm_cs_topic', 'confirm_cs_asks', 'confirm_cs_asked_at', 'cs_needed', 'clarify_count', 'clarify_topic', 'retype_at'];

const EMPTY_CONVERSATION = {
    step: 'new', name: null, origin: null, product: null, return_step: null, quantity: null, details: null, detail_index: null, misses: 0,
    notes: null, offered_cs: 0, order_info: null, introduced_at: null, confirm_cs_since: null, confirm_cs_reason: null, confirm_cs_topic: null,
    confirm_cs_asks: 0, confirm_cs_asked_at: null, cs_needed: null, clarify_count: 0, clarify_topic: null, retype_at: null,
};

const log = logger.child({ part: 'bot' });

const toDate = (stamp) => (stamp ? new Date(`${stamp.replace(' ', 'T')}Z`) : null);

const hoursSince = (stamp, at) => {
    const date = toDate(stamp);

    return date ? (at.getTime() - date.getTime()) / 3600000 : Infinity;
};

export function loadConversation(sessionKey, jid, at = new Date()) {
    const row = get('SELECT * FROM conversations WHERE session_key = ? AND jid = ?', [sessionKey, jid]);

    if (!row) {
        return { ...EMPTY_CONVERSATION };
    }

    if (row.step === 'handed_over' && returnsToBot(row.handover_reason) && minutesSince(row.handed_over_at, at) >= returnMinutes()) {
        return { ...row, step: resumeStep(row), handed_over_at: null, handover_reason: null, misses: 0, introduced_at: null };
    }

    if (row.step === 'handed_over' && row.handover_reason === 'CS membalas' && minutesSince(row.handed_over_at, at) >= csQuietMinutes()) {
        return { ...row, step: resumeStep(row), handed_over_at: null, handover_reason: null, misses: 0 };
    }

    const expired =
        row.step === 'handed_over'
            ? !CS_REASONS.includes(row.handover_reason) && hoursSince(row.handed_over_at, at) >= config.bot.handoverHours
            : row.step === 'awaiting_detail' || row.step === 'chat'
              ? hoursSince(row.last_message_at, at) >= (config.bot.detailWaitDays ?? 14) * 24
              : row.step !== 'new' && hoursSince(row.last_message_at, at) >= config.bot.resetHours;

    if (expired) {
        return {
            ...row, step: 'new', product: null, return_step: null, handed_over_at: null, handover_reason: null, quantity: null, details: null,
            detail_index: null, misses: 0, notes: null, offered_cs: 0, order_info: null, introduced_at: null,
            confirm_cs_since: null, confirm_cs_reason: null, confirm_cs_topic: null, confirm_cs_asks: 0, confirm_cs_asked_at: null, cs_needed: null,
            clarify_count: 0, clarify_topic: null, retype_at: null,
        };
    }

    return row;
}

export function saveConversation(sessionKey, jid, values) {
    const stamp = now();
    const current = loadConversation(sessionKey, jid);
    const merged = { ...current, ...values, last_message_at: stamp };

    run(
        `INSERT INTO conversations (session_key, jid, ${COLUMNS.join(', ')}, created_at, updated_at)
         VALUES (?, ?, ${COLUMNS.map(() => '?').join(', ')}, ?, ?)
         ON CONFLICT(session_key, jid) DO UPDATE SET
         ${COLUMNS.map((column) => `${column} = excluded.${column}`).join(', ')}, updated_at = excluded.updated_at`,
        [sessionKey, jid, ...COLUMNS.map((column) => merged[column] ?? null), stamp, stamp],
    );
}

export function resetConversation(sessionKey, jid) {
    cancelDeliveries(sessionKey, jid);
    cancelIncoming(sessionKey, jid);
    run(
        `UPDATE conversations SET step = 'new', product = NULL, return_step = NULL, handed_over_at = NULL, handover_reason = NULL,
         quantity = NULL, details = NULL, detail_index = NULL, misses = 0, notes = NULL, offered_cs = 0, order_info = NULL, introduced_at = NULL,
         confirm_cs_since = NULL, confirm_cs_reason = NULL, confirm_cs_topic = NULL, confirm_cs_asks = 0, confirm_cs_asked_at = NULL, cs_needed = NULL,
         clarify_count = 0, clarify_topic = NULL, retype_at = NULL
         WHERE session_key = ? AND jid = ?`,
        [sessionKey, jid],
    );
}

export const countAiFailures = () =>
    get(`SELECT COUNT(*) AS n FROM conversations WHERE step = 'handed_over' AND handover_reason LIKE 'AI tidak dapat menjawab%'`).n;

export function recordConfirm(sessionKey, jid, outcome) {
    run(
        `INSERT INTO message_log (session_key, jid, direction, wa_message_id, text, intent, created_at) VALUES (?, ?, 'confirm', NULL, ?, NULL, ?)`,
        [sessionKey, jid, String(outcome), now()],
    );
}

export function confirmStats(hours = 24) {
    const window = Math.min(24 * 14, Math.max(1, Number(hours) || 24));
    const rows = all(
        `SELECT text AS outcome, COUNT(*) AS n FROM message_log WHERE direction = 'confirm' AND created_at >= datetime('now', ?) GROUP BY text`,
        [`-${window} hours`],
    );
    const stats = { tanya: 0, ya: 0, tidak: 0, lain: 0, kedaluwarsa: 0 };

    for (const row of rows) stats[row.outcome] = row.n;

    return stats;
}

export function expireConfirmations(at = new Date(), minutes = 15, { log: sink = log } = {}) {
    const rows = all(`SELECT session_key, jid, confirm_cs_since, confirm_cs_reason, confirm_cs_topic FROM conversations WHERE confirm_cs_since IS NOT NULL`);
    const expired = rows.filter((row) => minutesSince(row.confirm_cs_since, at) >= minutes);

    for (const row of expired) {
        run(
            `UPDATE conversations SET confirm_cs_since = NULL, confirm_cs_topic = NULL, confirm_cs_asks = 0, cs_needed = ?, updated_at = ? WHERE session_key = ? AND jid = ?`,
            [`${row.confirm_cs_reason || 'perlu CS'} (belum dikonfirmasi)`, now(), row.session_key, row.jid],
        );
        recordConfirm(row.session_key, row.jid, 'kedaluwarsa');
        const lastText = get(
            `SELECT text FROM message_log WHERE session_key = ? AND jid = ? AND direction = 'in' ORDER BY id DESC LIMIT 1`,
            [row.session_key, row.jid],
        )?.text ?? '';
        const topik = row.confirm_cs_topic ?? confirmTopic(lastText, row.confirm_cs_reason);
        const menit = Math.round(minutesSince(row.confirm_cs_since, at));
        sink.info({ jid: row.jid, alasan: row.confirm_cs_reason, topik, menit }, `konfirmasi kedaluwarsa setelah ${menit} menit (topik ${topik}), chat ditandai perlu dibalas CS`);
    }

    return expired;
}

export function releaseAiFailures() {
    const rows = all(`SELECT session_key, jid FROM conversations WHERE step = 'handed_over' AND handover_reason LIKE 'AI tidak dapat menjawab%'`);
    for (const row of rows) resetConversation(row.session_key, row.jid);

    return rows.length;
}

const whoIs = (jid) => (phoneOf(jid) ? `+${phoneOf(jid)}` : jid.split('@')[0]);

export function releaseUnreadableHandovers(at = new Date(), { log: sink = log } = {}) {
    const held = all(
        `SELECT session_key, jid, name, product, order_info, notes, handed_over_at FROM conversations
         WHERE step = 'handed_over' AND handover_reason = ?`,
        [UNREADABLE_OWN],
    ).filter((row) => minutesSince(row.handed_over_at, at) >= returnMinutes());

    for (const row of held) {
        const minutes = Math.round(minutesSince(row.handed_over_at, at));
        run(
            `UPDATE conversations SET step = ?, handed_over_at = NULL, handover_reason = NULL, misses = 0, introduced_at = NULL
             WHERE session_key = ? AND jid = ? AND step = 'handed_over' AND handover_reason = ?`,
            [resumeStep(row), row.session_key, row.jid, UNREADABLE_OWN],
        );
        logMessage({ sessionKey: row.session_key, jid: row.jid, direction: 'step', text: 'kembali ke bot' });
        sink.info({ jid: row.jid, menitHold: minutes }, `hold berakhir setelah ${minutes} menit`);
    }

    return held.map((row) => row.jid);
}

export function releaseCsLocks(at = new Date()) {
    const held = all(
        `SELECT session_key, jid, name, product, order_info, notes, handed_over_at FROM conversations
         WHERE step = 'handed_over' AND handover_reason = 'CS membalas'`,
    ).filter((row) => minutesSince(row.handed_over_at, at) >= csQuietMinutes());

    for (const row of held) {
        const minutes = Math.round(minutesSince(row.handed_over_at, at));
        run(
            `UPDATE conversations SET step = ?, handed_over_at = NULL, handover_reason = NULL, misses = 0
             WHERE session_key = ? AND jid = ? AND step = 'handed_over' AND handover_reason = 'CS membalas'`,
            [resumeStep(row), row.session_key, row.jid],
        );
        logMessage({ sessionKey: row.session_key, jid: row.jid, direction: 'step', text: 'kembali ke bot' });
        log.info({ jid: row.jid, menitSejakBalasanCs: minutes }, 'bot kembali menjawab setelah balasan CS terakhir');
        healed(`bot kembali menjawab chat ${whoIs(row.jid)} setelah ${minutes} menit sejak balasan CS terakhir`, 'otomatis');
    }

    return held.map((row) => row.jid);
}

export function markHandover(sessionKey, jid, reason) {
    const before = loadConversation(sessionKey, jid);
    const held = before.step === 'handed_over';
    if (reason === UNREADABLE_OWN && held && before.handover_reason !== UNREADABLE_OWN) return;
    const repeated = held && before.handover_reason === reason;
    if ([...CS_REASONS, UNREADABLE_OWN].includes(reason)) {
        cancelDeliveries(sessionKey, jid);
        cancelIncoming(sessionKey, jid);
    }
    saveConversation(sessionKey, jid, {
        step: 'handed_over', handed_over_at: now(), handover_reason: reason,
        confirm_cs_since: null, confirm_cs_topic: null, confirm_cs_asks: 0, cs_needed: null, clarify_count: 0, clarify_topic: null,
    });
    logMessage({ sessionKey, jid, direction: 'handover', text: reason });
    if (repeated) return;
    const byCs = CS_REASONS.includes(reason);
    log.info({ jid, reason }, byCs ? 'CS memegang chat ini' : 'chat diserahkan ke CS');
    recordActivity({ source: 'bot', action: `${byCs ? 'CS mengambil alih' : 'Diserahkan ke CS'}: ${whoIs(jid)}`, detail: reason });
}

export function handoverReasons(hours = 24, limit = 5) {
    const since = `-${Math.min(24 * 14, Math.max(1, Number(hours) || 24))} hours`;
    const rows = all(
        `SELECT text AS reason, COUNT(DISTINCT session_key || '|' || jid) AS n FROM message_log
         WHERE direction = 'handover' AND created_at >= datetime('now', ?) AND text NOT IN (?, ?)
         GROUP BY text ORDER BY n DESC LIMIT ?`,
        [since, ...CS_REASONS, limit],
    );

    return { total: rows.reduce((sum, row) => sum + row.n, 0), reasons: rows };
}

export function logMessage({ sessionKey, jid, direction, waMessageId = null, text = null, intent = null }) {
    run(
        `INSERT INTO message_log (session_key, jid, direction, wa_message_id, text, intent, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [sessionKey, jid, direction, waMessageId, text, intent, now()],
    );
}

export const hasReceived = (sessionKey, jid, id) => Boolean(id && get(
    `SELECT 1 FROM message_log WHERE session_key = ? AND jid = ? AND wa_message_id = ? AND direction IN ('in', 'cs', 'auto') LIMIT 1`,
    [sessionKey, jid, id],
));

export function recentlySent(sessionKey, jid, text, minutes) {
    return get(
        `SELECT COUNT(*) AS n FROM message_log
         WHERE session_key = ? AND jid = ? AND direction = 'out' AND text = ? AND created_at >= datetime('now', ?)`,
        [sessionKey, jid, text, `-${Number(minutes)} minutes`],
    ).n;
}

export function isBotMessage(waMessageId) {
    return Boolean(get(`SELECT 1 FROM message_log WHERE wa_message_id = ? AND direction = 'out' LIMIT 1`, [waMessageId]));
}

export function stats(days = 30) {
    return all(
        `SELECT date(created_at, '${local()}') AS tanggal,
                SUM(direction = 'in') AS masuk,
                SUM(direction = 'out') AS keluar,
                COUNT(DISTINCT CASE WHEN direction = 'in' THEN jid END) AS pelanggan,
                SUM(direction = 'handover') AS handover
         FROM message_log
         WHERE created_at >= datetime('now', ?)
         GROUP BY tanggal ORDER BY tanggal DESC`,
        [`-${Number(days)} days`],
    );
}

export const phoneOf = (jid) => (jid.endsWith('@s.whatsapp.net') ? jid.split('@')[0].split(':')[0] : null);

export const OWNER_LABEL = 'nomor pemilik (rekap)';
const OUTSIDE_HOURS_LABEL = 'di luar jam bot';

function unansweredReason(row) {
    if (config.recap.to.includes(phoneOf(row.jid))) return OWNER_LABEL;
    if (config.bot.forceMode || !row.last_in_at || row.replied_after_last_in) return null;

    return isBotActive(toDate(row.last_in_at)) ? null : OUTSIDE_HOURS_LABEL;
}

export function listConversations(since) {
    return all(
        `SELECT c.*, k.session_key AS chat_session, k.jid AS chat_jid,
                (SELECT MAX(m.created_at) FROM message_log m
                  WHERE m.session_key = k.session_key AND m.jid = k.jid AND m.direction NOT IN ('step', 'confirm')) AS last_log_at,
                (SELECT text FROM message_log m
                  WHERE m.session_key = k.session_key AND m.jid = k.jid AND m.direction = 'in'
                  ORDER BY m.id DESC LIMIT 1) AS last_text,
                (SELECT COUNT(*) FROM message_log m
                  WHERE m.session_key = k.session_key AND m.jid = k.jid AND m.direction = 'in'
                    AND m.created_at >= ?) AS incoming,
                (SELECT m.created_at FROM message_log m
                  WHERE m.session_key = k.session_key AND m.jid = k.jid AND m.direction = 'in'
                  ORDER BY m.id DESC LIMIT 1) AS last_in_at,
                EXISTS (SELECT 1 FROM message_log o
                  WHERE o.session_key = k.session_key AND o.jid = k.jid AND o.direction IN ('out', 'cs')
                    AND o.id > COALESCE((SELECT MAX(i.id) FROM message_log i
                      WHERE i.session_key = k.session_key AND i.jid = k.jid AND i.direction = 'in'), 0)) AS replied_after_last_in
         FROM (SELECT session_key, jid FROM conversations WHERE last_message_at >= ?
               UNION
               SELECT session_key, jid FROM message_log WHERE direction = 'in' AND created_at >= ?) k
         LEFT JOIN conversations c ON c.session_key = k.session_key AND c.jid = k.jid`,
        [since, since, since],
    )
        .map(({ chat_session, chat_jid, last_log_at, last_in_at, replied_after_last_in, last_text, incoming, ...row }) => {
            const base = {
                ...(row.session_key ? row : { ...EMPTY_CONVERSATION, session_key: chat_session, jid: chat_jid }),
                last_text,
                incoming,
            };
            const lastAt = [row.last_message_at, last_log_at].filter(Boolean).sort().pop() ?? null;
            const chat = { ...base, last_message_at: lastAt, phone: phoneOf(chat_jid), stored: Boolean(row.session_key) };

            return { ...chat, tidak_dibalas_karena: unansweredReason({ jid: chat_jid, last_in_at, replied_after_last_in }) };
        })
        .sort((a, b) => (a.last_message_at < b.last_message_at ? 1 : a.last_message_at > b.last_message_at ? -1 : 0));
}

export function messagesOf(sessionKey, jid, limit = 200) {
    return all(
        `SELECT direction, text, intent, created_at, wa_message_id FROM message_log
         WHERE session_key = ? AND jid = ? AND direction NOT IN ('step', 'confirm') ORDER BY id DESC LIMIT ?`,
        [sessionKey, jid, limit],
    ).reverse();
}

export function markSeen(sessionKey, messageId) {
    run('INSERT OR IGNORE INTO seen_messages (session_key, message_id, seen_at) VALUES (?, ?, ?)', [sessionKey, messageId, now()]);
}

export const wasSeen = (sessionKey, messageId) =>
    Boolean(get('SELECT 1 FROM seen_messages WHERE session_key = ? AND message_id = ? LIMIT 1', [sessionKey, messageId]));

export function prune(days) {
    const cutoff = `-${Number(days)} days`;
    run(`DELETE FROM seen_messages WHERE seen_at < datetime('now', '-7 days')`);
    const messages = run(`DELETE FROM message_log WHERE created_at < datetime('now', ?)`, [cutoff]).changes;
    const conversations = run(`DELETE FROM conversations WHERE last_message_at < datetime('now', ?)`, [cutoff]).changes;

    return { messages, conversations };
}

export function tagIncoming(sessionKey, jid, intent) {
    run(
        `UPDATE message_log SET intent = ? WHERE session_key = ? AND jid = ? AND direction = 'in' AND intent IS NULL`,
        [intent, sessionKey, jid],
    );
}

export function unrecognised(days = 30) {
    return all(
        `SELECT text, COUNT(*) AS times, MAX(created_at) AS last_at
         FROM message_log
         WHERE direction = 'in' AND intent = 'other' AND TRIM(COALESCE(text, '')) <> ''
           AND created_at >= datetime('now', ?)
         GROUP BY LOWER(TRIM(text))
         ORDER BY last_at DESC
         LIMIT 100`,
        [`-${Number(days)} days`],
    );
}

function funnel(since) {
    const count = (sql, params = []) => get(sql, [since, ...params]).n;
    const reached = (steps) =>
        count(
            `SELECT COUNT(DISTINCT jid) AS n FROM message_log
             WHERE direction = 'step' AND created_at >= datetime('now', ?) AND text IN (${steps.map(() => '?').join(', ')})`,
            steps,
        );

    return [
        { stage: 'Menghubungi', n: count(`SELECT COUNT(DISTINCT jid) AS n FROM message_log WHERE direction = 'in' AND created_at >= datetime('now', ?)`) },
        { stage: 'Menyebut produk', n: reached(['awaiting_design', 'awaiting_quantity']) },
        { stage: 'Ditanya jumlah', n: reached(['awaiting_quantity']) },
        {
            stage: 'Alur selesai, menunggu CS',
            n: count(`SELECT COUNT(DISTINCT jid) AS n FROM message_log WHERE direction = 'handover' AND text = 'alur selesai' AND created_at >= datetime('now', ?)`),
        },
    ];
}

export function analytics(days = 30) {
    const since = `-${Number(days)} days`;
    const offset = local();

    const byDay = new Map(stats(days).map((row) => [row.tanggal, row]));
    const daily = [];
    for (let i = days - 1; i >= 0; i--) {
        const date = new Date(Date.now() + utcOffsetMinutes() * 60000 - i * 86400000).toISOString().slice(0, 10);
        const row = byDay.get(date) ?? {};
        daily.push({ date, masuk: row.masuk ?? 0, pelanggan: row.pelanggan ?? 0, handover: row.handover ?? 0 });
    }

    const hourRows = all(
        `SELECT CAST(strftime('%H', created_at, '${offset}') AS INTEGER) AS hour, COUNT(*) AS n
         FROM message_log WHERE direction = 'in' AND created_at >= datetime('now', ?) GROUP BY hour`,
        [since],
    );
    const hours = Array.from({ length: 24 }, (_, hour) => ({ hour, n: hourRows.find((r) => r.hour === hour)?.n ?? 0 }));

    const intents = all(
        `SELECT intent, COUNT(*) AS n FROM message_log
         WHERE direction = 'in' AND intent IS NOT NULL AND created_at >= datetime('now', ?)
         GROUP BY intent ORDER BY n DESC`,
        [since],
    );

    const handovers = all(
        `SELECT text AS reason, COUNT(*) AS n FROM message_log
         WHERE direction = 'handover' AND created_at >= datetime('now', ?)
         GROUP BY text ORDER BY n DESC`,
        [since],
    );

    const labelled = intents.reduce((sum, row) => sum + row.n, 0);
    const other = intents.find((row) => row.intent === 'other')?.n ?? 0;

    return {
        days,
        daily,
        hours,
        intents,
        handovers,
        recognisedRate: labelled ? (labelled - other) / labelled : null,
        funnel: funnel(since),
        products: all(
            `SELECT product AS key, COUNT(*) AS n FROM conversations
             WHERE product IS NOT NULL AND last_message_at >= datetime('now', ?) GROUP BY product ORDER BY n DESC LIMIT 8`,
            [since],
        ),
        conversations: get(
            `SELECT COUNT(*) AS total, COALESCE(SUM(step = 'handed_over' AND handover_reason NOT IN ('CS membalas', 'diambil alih dari konsol')), 0) AS handed
             FROM conversations WHERE last_message_at >= datetime('now', ?)`,
            [since],
        ),
        patterns: intents.filter((row) => row.intent.startsWith('pola: ')).map((row) => ({ name: row.intent.slice(6), n: row.n })),
        totals: {
            masuk: daily.reduce((sum, d) => sum + d.masuk, 0),
            pelanggan: get(
                `SELECT COUNT(DISTINCT jid) AS n FROM message_log WHERE direction = 'in' AND created_at >= datetime('now', ?)`,
                [since],
            ).n,
            handover: daily.reduce((sum, d) => sum + d.handover, 0),
        },
    };
}


const FILLERS = () => wordSet('pengisi_saran');

export function suggestPhrase(text) {
    const words = normalise(text).trim().split(' ').filter((w) => w && !FILLERS().has(w));

    return words.slice(0, 6).join(' ').slice(0, 60);
}

const DISMISSED = 'teach:dismissed';

export const dismissKey = (text) => String(text ?? '').trim().toLowerCase();

export function dismissedTexts() {
    try {
        return JSON.parse(get(`SELECT value FROM settings WHERE "key" = ?`, [DISMISSED])?.value ?? '[]');
    } catch {
        return [];
    }
}

export function dismissText(text, undo = false) {
    const key = dismissKey(text);
    if (!key) return;

    const list = dismissedTexts().filter((t) => t !== key);
    if (!undo) list.push(key);

    run(
        `INSERT INTO settings ("key", value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT("key") DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        [DISMISSED, JSON.stringify(list.slice(-500)), now()],
    );
}

export function recentHistory(sessionKey, jid, skip = 1, limit = 6) {
    if (Array.isArray(skip)) {
        return all(`SELECT m.direction, m.text FROM message_log m
            WHERE m.session_key = ? AND m.jid = ? AND m.direction IN ('in', 'out', 'cs')
            AND TRIM(COALESCE(m.text, '')) <> ''
            AND NOT EXISTS (SELECT 1 FROM incoming_queue q WHERE q.session_key = m.session_key AND q.message_id = m.wa_message_id AND m.direction = 'in')
            ORDER BY m.id DESC LIMIT ?`, [sessionKey, jid, limit]).reverse()
            .map((row) => ({ who: row.direction === 'in' ? 'pelanggan' : row.direction === 'cs' ? 'cs' : 'bot', text: String(row.text).slice(0, 300) }));
    }
    const rows = all(
        `SELECT direction, text FROM message_log
         WHERE session_key = ? AND jid = ? AND direction IN ('in', 'out', 'cs') AND TRIM(COALESCE(text, '')) <> ''
         ORDER BY id DESC LIMIT ?`,
        [sessionKey, jid, limit + skip],
    );

    let dropped = 0;
    const before = rows.filter((row) => {
        if (dropped < skip && row.direction === 'in') {
            dropped++;

            return false;
        }

        return true;
    });

    return before
        .slice(0, limit)
        .reverse()
        .map((row) => ({ who: row.direction === 'in' ? 'pelanggan' : row.direction === 'cs' ? 'cs' : 'bot', text: String(row.text).slice(0, 300) }));
}
