import './setup.js';

import assert from 'node:assert/strict';
import test from 'node:test';

import { config } from '../src/config.js';
import { all, getSetting, run, setSetting } from '../src/db.js';
import { listHealed } from '../src/heal-log.js';
import { handleLibraryRejection, resetLibraryRejections } from '../src/library-rejection.js';
import {
    HEALTH_MS,
    MAX_STEPS_HOUR,
    SILENT_FRAME_MS,
    STEP3_LIMIT,
    STEP3_WINDOW_MS,
    STEP_GAP_MS,
    WARNED_RETRY_MS,
    healthTick,
    resetSelfHeal,
    selfHealState,
    selfHealTick,
} from '../src/self-heal.js';

const BASE = Date.parse('2026-12-08T03:00:00Z');
const MINUTE = 60000;

const capture = () => {
    const entries = [];
    const log = {
        entries,
        child: () => log,
        debug() {},
        trace() {},
        fatal() {},
        info: (...args) => entries.push(['info', ...args]),
        warn: (...args) => entries.push(['warn', ...args]),
        error: (...args) => entries.push(['error', ...args]),
    };

    return log;
};

const reset = () => {
    resetSelfHeal();
    run('DELETE FROM activity_log');
    run('DELETE FROM outgoing_queue');
    for (const key of ['update:last_attempt', 'alert:heal_pending', 'alert:heal_sent_at']) run(`DELETE FROM settings WHERE "key" = ?`, [key]);
};

function fixture(key, at, options = {}) {
    const state = {
        connected: true,
        startedAt: at - 60 * MINUTE,
        lastNodeAt: options.lastNodeAt ?? at - SILENT_FRAME_MS - MINUTE,
        lastMessageNodeAt: options.lastMessageNodeAt ?? at - SILENT_FRAME_MS - MINUTE,
        pendingCustomers: options.pendingCustomers ?? 0,
    };
    const uploaded = [];
    const refreshes = [];
    const log = capture();
    const session = {
        key,
        state: 'connected',
        log,
        uploaded,
        refreshes,
        healthState: () => ({
            key,
            state: state.connected ? 'connected' : 'disconnected',
            connected: state.connected,
            startedAt: state.startedAt,
            connectedAt: options.connectedAt ?? state.startedAt,
            lastNodeAt: state.lastNodeAt,
            lastMessageNodeAt: state.lastMessageNodeAt,
            lastCustomerAt: options.lastCustomerAt ?? new Date(at - 5 * MINUTE).toISOString(),
            nodes: { message: 2, ack: 7, receipt: 3 },
            intake: {},
            prekeys: { jumlah: 33, pada: at, diunggah: 0 },
            version: '2.3000.1043857760',
            lastStatusCode: 428,
            lastError: 'Stream Errored (ack)',
            pendingCustomers: state.pendingCustomers,
            pending: state.pendingCustomers,
        }),
        socket: {
            query: async () => {
                if (options.failQuery) throw new Error('tidak dijawab');
                if (options.reviveFrame) state.lastNodeAt = at;

                return { tag: 'iq', attrs: { type: 'result' }, content: [{ tag: 'count', attrs: { value: '5' } }] };
            },
            generateMessageTag: () => 'TAG',
            uploadPreKeys: async (size) => {
                uploaded.push(size);
            },
        },
        refreshConnection: () => {
            refreshes.push(state.lastNodeAt);

            return options.refreshOk ?? true;
        },
    };

    return { session, state };
}

test.afterEach(() => {
    config.bot.forceMode = '';
    reset();
});

test('three silent minutes climb the ladder one step at a time with the gap, and recovering at step one stops it', async () => {
    reset();
    const force = config.bot.forceMode;
    config.bot.forceMode = 'never';
    try {
        const { session } = fixture('tangga-satu', BASE, { reviveFrame: true });

        const first = await selfHealTick({ sessions: [session], at: BASE, log: session.log });
        assert.equal(first.steps.length, 1);
        assert.deepEqual(first.steps[0], { step: 1, ok: true });
        assert.ok(session.log.entries.some((entry) => entry[2] === 'pulih sendiri: sambungan hidup kembali'));
        assert.ok(listHealed(1).some((row) => row.action === 'pulih sendiri: sambungan hidup kembali'));
        assert.equal(selfHealState().ladders[0].step, 0);

        const again = await selfHealTick({ sessions: [session], at: BASE + MINUTE, log: session.log });
        assert.deepEqual(again.steps, [], 'the recovered connection needs no further step');
    } finally {
        config.bot.forceMode = force;
    }
});

test('a step that does not recover waits the two minutes before the next step, in order', async () => {
    reset();
    const force = config.bot.forceMode;
    config.bot.forceMode = 'never';
    try {
        const { session } = fixture('tangga-urutan', BASE);

        const one = await selfHealTick({ sessions: [session], at: BASE, log: session.log });
        assert.equal(one.steps[0].step, 1);
        assert.equal(one.steps[0].ok, false);

        const inside = await selfHealTick({ sessions: [session], at: BASE + STEP_GAP_MS - 1, log: session.log });
        assert.deepEqual(inside.steps, [], 'the two minute gap is respected');

        const two = await selfHealTick({ sessions: [session], at: BASE + STEP_GAP_MS, log: session.log });
        assert.equal(two.steps[0].step, 2);
        assert.equal(two.steps[0].ok, true);
        assert.deepEqual(session.uploaded, [30], 'the pre-key top-up ran');

        const three = await selfHealTick({ sessions: [session], at: BASE + 2 * STEP_GAP_MS, log: session.log });
        assert.equal(three.steps[0].step, 3);
        assert.equal(three.steps[0].ok, true);
        assert.equal(session.refreshes.length, 1, 'only the socket is refreshed, never the credentials');
        assert.deepEqual(session.log.entries.filter((entry) => /^pemulihan sambungan langkah \d$/.test(entry[2])).map((entry) => entry[1].langkah), [1, 2, 3]);
    } finally {
        config.bot.forceMode = force;
    }
});

test('customer decryption failures also start the ladder, even while frames flow', async () => {
    reset();
    const force = config.bot.forceMode;
    config.bot.forceMode = 'never';
    try {
        const { session } = fixture('tangga-dekrip', BASE, { lastNodeAt: BASE, pendingCustomers: 2 });

        const result = await selfHealTick({ sessions: [session], at: BASE, log: session.log });
        assert.equal(result.steps[0].step, 1);
        assert.ok(session.log.entries.some((entry) => /^pemulihan sambungan langkah 1$/.test(entry[2]) && /pesan pelanggan gagal dibuka/.test(entry[1].pemicu)));
    } finally {
        config.bot.forceMode = force;
    }
});

test('a socket that has just reconnected is not called silent because of frames from before the outage', async () => {
    reset();
    const force = config.bot.forceMode;
    config.bot.forceMode = 'never';
    try {
        const { session } = fixture('tangga-sambung', BASE, { lastNodeAt: BASE - 2 * 3600000, connectedAt: BASE - 30000 });

        const fresh = await selfHealTick({ sessions: [session], at: BASE, log: session.log });
        assert.deepEqual(fresh.steps, [], 'the silence counts from the new connection');

        const later = await selfHealTick({ sessions: [session], at: BASE + SILENT_FRAME_MS, log: session.log });
        assert.equal(later.steps[0].step, 1, 'three minutes after the connection opened without a frame is silent');
    } finally {
        config.bot.forceMode = force;
    }
});

test('internet down means waiting, and coming back records the length of the outage', async () => {
    reset();
    const force = config.bot.forceMode;
    config.bot.forceMode = 'never';
    try {
        const { session } = fixture('tangga-internet', BASE, { lastNodeAt: BASE });

        const waiting = await selfHealTick({ sessions: [session], at: BASE, network: { internet: false }, log: session.log });
        assert.equal(waiting.waiting, true);
        assert.deepEqual(waiting.steps, []);
        assert.ok(session.log.entries.some((entry) => entry[0] === 'warn' && /^menunggu internet/.test(entry[2])));
        assert.equal(session.log.entries.filter((entry) => /^menunggu internet/.test(entry[2])).length, 1, 'once per outage');

        const still = await selfHealTick({ sessions: [session], at: BASE + MINUTE, network: { internet: false }, log: session.log });
        assert.equal(still.waiting, true);
        assert.equal(session.log.entries.filter((entry) => /^menunggu internet/.test(entry[2])).length, 1);

        const back = await selfHealTick({
            sessions: [session],
            at: BASE + 2 * MINUTE,
            network: { internet: true, offlineSince: new Date(BASE).toISOString() },
            log: session.log,
        });
        assert.equal(back.waiting, false);
        assert.deepEqual(back.steps, [], 'a healthy connection needs no step');
        assert.ok(listHealed(1).some((row) => /Internet kembali setelah putus 120 detik/.test(row.action)));
        assert.ok(session.log.entries.some((entry) => entry[2] === 'internet kembali setelah putus 120 detik'));
    } finally {
        config.bot.forceMode = force;
    }
});

test('three socket refreshes in two hours write one warning with the evidence and one owner message, then keep trying every ten minutes', async () => {
    reset();
    const savedTo = [...config.recap.to];
    const savedAlerts = config.recap.alerts;
    const force = config.bot.forceMode;
    config.recap.to = ['628111222333'];
    config.recap.alerts = true;
    config.bot.forceMode = 'never';
    try {
        const { session } = fixture('tangga-macet', BASE, { refreshOk: false });

        const at = [BASE, BASE + STEP_GAP_MS, BASE + 2 * STEP_GAP_MS, BASE + 3 * STEP_GAP_MS, BASE + 4 * STEP_GAP_MS];
        await selfHealTick({ sessions: [session], at: at[0], log: session.log });
        await selfHealTick({ sessions: [session], at: at[1], log: session.log });
        const third = await selfHealTick({ sessions: [session], at: at[2], log: session.log });
        assert.equal(third.steps[0].step, 3);
        const fourth = await selfHealTick({ sessions: [session], at: at[3], log: session.log });
        assert.equal(fourth.steps[0].step, 3);
        const fifth = await selfHealTick({ sessions: [session], at: at[4], log: session.log });
        assert.equal(fifth.steps[0].step, 3);
        assert.equal(session.refreshes.length, STEP3_LIMIT);

        const warned = await selfHealTick({ sessions: [session], at: at[4] + STEP_GAP_MS, log: session.log });
        assert.equal(warned.steps[0].warned, true);
        const warning = session.log.entries.filter((entry) => entry[0] === 'error');
        assert.equal(warning.length, 1, 'one warning per stuck episode');
        assert.equal(warning[0][2], 'sambungan bot tidak pulih setelah tiga kali penyegaran; perlu diperiksa');
        assert.equal(warning[0][1].internet, 'belum dicek');
        assert.equal(warning[0][1].versiWhatsApp, '2.3000.1043857760');
        assert.equal(warning[0][1].kodePutus, 428);

        const pending = JSON.parse(getSetting('alert:heal_pending'));
        assert.ok(pending, 'the owner is told once');
        assert.match(pending.text, /internet/);
        assert.match(pending.text, /2\.3000\.1043857760/);
        assert.match(pending.text, /Jangan lepas perangkat atau scan ulang/);

        const waiting = await selfHealTick({ sessions: [session], at: at[4] + 2 * STEP_GAP_MS, log: session.log });
        assert.deepEqual(waiting.steps, [], 'after the warning the ladder waits ten minutes between attempts');
        assert.equal(session.refreshes.length, STEP3_LIMIT);

        const retry = await selfHealTick({ sessions: [session], at: at[4] + STEP_GAP_MS + WARNED_RETRY_MS, log: session.log });
        assert.equal(retry.steps[0].step, 3, 'the bot keeps trying to heal after warning the owner');
        assert.equal(session.refreshes.length, STEP3_LIMIT + 1);
        assert.equal(session.log.entries.filter((entry) => entry[0] === 'error').length, 1, 'the owner is warned only once');
        assert.ok(STEP3_WINDOW_MS <= 2 * 3600000);
    } finally {
        config.recap.to = savedTo;
        config.recap.alerts = savedAlerts;
        config.bot.forceMode = force;
    }
});

test('the six steps per hour are a hard limit and auto-update pauses the ladder', async () => {
    reset();
    const force = config.bot.forceMode;
    config.bot.forceMode = 'never';
    try {
        const log = capture();
        const sessions = Array.from({ length: MAX_STEPS_HOUR + 1 }, (_, index) => fixture(`batas-${index}`, BASE, { failQuery: true }).session);

        const result = await selfHealTick({ sessions, at: BASE, log });
        assert.equal(result.steps.length, MAX_STEPS_HOUR);
        assert.equal(result.steps.filter((step) => step.step === 1).length, MAX_STEPS_HOUR);
        assert.ok(sessions.some((session) => session.log.entries.some((entry) => entry[2] === `pemulihan sambungan dibatasi ${MAX_STEPS_HOUR} langkah per jam`)));
        assert.equal(selfHealState().stepsLastHour, MAX_STEPS_HOUR);

        reset();
        const { session } = fixture('tangga-pembaruan', BASE);
        setSetting('update:last_attempt', JSON.stringify({ at: BASE }));
        const paused = await selfHealTick({ sessions: [session], at: BASE + MINUTE, log: session.log });
        assert.equal(paused.paused, true);
        assert.deepEqual(paused.steps, []);
        assert.equal(session.log.entries.filter((entry) => /^pemulihan sambungan langkah/.test(entry[2])).length, 0);

        const cleanStop = await selfHealTick({ sessions: [session], at: BASE + 2 * MINUTE, paused: true, log: session.log });
        assert.equal(cleanStop.paused, true);
        assert.deepEqual(cleanStop.steps, []);
    } finally {
        config.bot.forceMode = force;
    }
});

test('the ladder never touches the pairing or the Signal tables', async () => {
    reset();
    const force = config.bot.forceMode;
    config.bot.forceMode = 'never';
    try {
        const stamp = new Date(BASE).toISOString().slice(0, 19).replace('T', ' ');
        run('INSERT INTO wa_sessions ("key", label, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)', ['tangga-tabel', 'tangga-tabel', 'connected', stamp, stamp]);
        run('INSERT INTO wa_auth_creds (wa_session_id, creds, created_at, updated_at) VALUES (?, ?, ?, ?)', [1, '{"me":{"id":"628:1@s.whatsapp.net"}}', stamp, stamp]);
        run('INSERT INTO wa_auth_keys (wa_session_id, category, key_id, value, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)', [1, 'session', 'sess-1', '{"v":1}', stamp, stamp]);
        run('INSERT INTO wa_auth_keys (wa_session_id, category, key_id, value, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)', [1, 'pre-key', 'pk-1', '{"v":2}', stamp, stamp]);

        const snapshot = () => ({
            sessions: all('SELECT "key", label, status FROM wa_sessions ORDER BY "key"'),
            creds: all('SELECT wa_session_id, creds FROM wa_auth_creds ORDER BY wa_session_id'),
            keys: all('SELECT wa_session_id, category, key_id, value FROM wa_auth_keys ORDER BY key_id'),
        });
        const before = snapshot();
        assert.equal(before.keys.length, 2);

        const { session } = fixture('tangga-tabel', BASE);
        await selfHealTick({ sessions: [session], at: BASE, log: session.log });
        await selfHealTick({ sessions: [session], at: BASE + STEP_GAP_MS, log: session.log });
        await selfHealTick({ sessions: [session], at: BASE + 2 * STEP_GAP_MS, log: session.log });

        assert.deepEqual(snapshot(), before, 'credentials and Signal keys are untouched');
    } finally {
        config.bot.forceMode = force;
    }
});

test('the five minute health check resends a stuck outgoing queue and records it', async () => {
    reset();
    const force = config.bot.forceMode;
    config.bot.forceMode = 'always';
    try {
        run(`INSERT INTO outgoing_queue (id, session_key, jid, action, staff, created_at) VALUES (?, ?, ?, ?, 0, datetime('now', '-11 minutes'))`,
            ['STUCK-1', 'sehat-antrean', '6281@s.whatsapp.net', JSON.stringify({ type: 'text', text: 'halo' })]);
        const flushed = [];
        const bot = { flushPending: async (key) => flushed.push(key) };
        const log = capture();
        const session = { key: 'sehat-antrean', state: 'connected', log };

        const result = await healthTick({ sessions: [session], bot, at: Date.now(), log });
        assert.deepEqual(flushed, ['sehat-antrean']);
        assert.ok(result.results.some((item) => item.kind === 'antrean' && item.count === 1));
        assert.ok(listHealed(1).some((row) => /Antrean balasan macet 11 menit dikirim ulang \(1 pesan\)/.test(row.action)));
        assert.ok(session.log.entries.some((entry) => entry[2] === 'antrean balasan macet, dikirim ulang'));
        assert.ok(HEALTH_MS === 5 * MINUTE);
    } finally {
        config.bot.forceMode = force;
    }
});

test('three refused retry requests start the ladder at the pre-key step and end in a socket refresh', async () => {
    reset();
    const force = config.bot.forceMode;
    config.bot.forceMode = 'never';
    try {
        const { session, state } = fixture('bad-request', BASE, { lastNodeAt: BASE, lastMessageNodeAt: BASE });
        state.lastNodeAt = BASE + 5 * MINUTE;
        state.lastMessageNodeAt = BASE + 5 * MINUTE;
        const at = BASE + 5 * MINUTE;
        const refused = Object.assign(new Error('bad-request'), {
            stack: 'Error: bad-request\n    at x (file:///C:/bot/node_modules/baileys/lib/Socket/messages-recv.js:1:1)\n    at async sendRetryRequest (file:///C:/bot/node_modules/baileys/lib/Socket/messages-recv.js:100:27)',
        });
        for (let n = 0; n < 3; n += 1) handleLibraryRejection(refused, capture(), at - n * 1000);

        const second = await selfHealTick({ sessions: [session], at, log: session.log });
        assert.equal(second.steps[0].step, 2);

        const third = await selfHealTick({ sessions: [session], at: at + STEP_GAP_MS, log: session.log });
        assert.equal(third.steps[0].step, 3);
        assert.equal(session.refreshes.length, 1);
    } finally {
        config.bot.forceMode = force;
        resetLibraryRejections();
    }
});

test('fewer than three refused retry requests do not start the ladder', async () => {
    reset();
    const { session } = fixture('bad-request-dua', BASE, { lastNodeAt: BASE + 5 * MINUTE, lastMessageNodeAt: BASE + 5 * MINUTE });
    const refused = Object.assign(new Error('bad-request'), {
        stack: 'Error: bad-request\n    at x (node_modules/baileys/lib/a.js:1:1)\n    at async sendRetryRequest (node_modules/baileys/lib/b.js:1:1)',
    });
    handleLibraryRejection(refused, capture(), BASE + 5 * MINUTE);
    handleLibraryRejection(refused, capture(), BASE + 5 * MINUTE);

    const result = await selfHealTick({ sessions: [session], at: BASE + 5 * MINUTE, log: session.log });
    assert.deepEqual(result.steps, []);
    resetLibraryRejections();
});

test('a bot that no customer reaches for ninety minutes in its active hours tries to heal itself, once per quiet episode (client, 2026-12-11)', async () => {
    reset();
    const force = config.bot.forceMode;
    config.bot.forceMode = 'always';
    try {
        const customerAt = new Date(BASE - 100 * MINUTE).toISOString();
        const { session, state } = fixture('tangga-pelanggan-diam', BASE, { lastNodeAt: BASE, lastMessageNodeAt: BASE - MINUTE, lastCustomerAt: customerAt });

        let at = BASE;
        const steps = [];
        for (let i = 0; i < 6; i++) {
            state.lastNodeAt = at;
            state.lastMessageNodeAt = at - MINUTE;
            const result = await selfHealTick({ sessions: [session], at, log: session.log });
            if (result?.steps?.length) steps.push(...result.steps.map((step) => step.step));
            at += STEP_GAP_MS + 1000;
        }

        assert.deepEqual(steps, [1, 2, 3], 'liveness, pre-keys, one socket refresh, then it stops for this quiet spell');
        assert.equal(session.refreshes.length, 1);
        assert.ok(session.log.entries.some((entry) => /^pemulihan sambungan langkah 1$/.test(entry[2]) && /mungkin bot tuli diam-diam/.test(entry[1].pemicu)));
        assert.equal(session.log.entries.some((entry) => /dibatasi|peringatan/i.test(entry[2] ?? '') && entry[0] === 'warn'), false, 'a quiet evening never raises an alarm');
    } finally {
        config.bot.forceMode = force;
    }
});

test('a customer who wrote five minutes ago, or six hours ago, does not start the ladder', async () => {
    reset();
    const force = config.bot.forceMode;
    config.bot.forceMode = 'always';
    try {
        for (const [name, ago] of [['recent', 5], ['old', 7 * 60]]) {
            const { session } = fixture(`tangga-${name}`, BASE, { lastNodeAt: BASE, lastMessageNodeAt: BASE - MINUTE, lastCustomerAt: new Date(BASE - ago * MINUTE).toISOString() });
            const result = await selfHealTick({ sessions: [session], at: BASE, log: session.log });
            assert.equal(result?.steps?.length ?? 0, 0, name);
        }
    } finally {
        config.bot.forceMode = force;
    }
});
