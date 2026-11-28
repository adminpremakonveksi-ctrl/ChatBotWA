import './setup.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter, once } from 'node:events';
import test from 'node:test';
import { app, systemActions } from '../src/index.js';
import { Bot } from '../src/bot/bot.js';
import { Session } from '../src/session.js';
import { all, now, run, setSetting } from '../src/db.js';
import { clearSessionState, enqueueDelivery, rememberRetryMessage } from '../src/delivery.js';
import { abruptSummary, markBoot, markCleanStop } from '../src/run-state.js';

const read = (file) => fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
const until = async (condition) => {
    for (let i = 0; i < 300 && !condition(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(condition(), 'the expected state was never reached');
};

test('a boot that follows a run nobody closed is recorded as abrupt, and a planned stop is not (client powers off by cutting the electricity, 2026-11-28)', () => {
    run(`DELETE FROM activity_log WHERE source = 'sistem'`);
    run(`DELETE FROM settings WHERE "key" IN ('run:state', 'run:alive_at')`);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-state-'));
    const flagFile = path.join(dir, 'berhenti-baik.flag');
    try {
        assert.equal(markBoot({ flagFile, now: () => 1_000_000 }).abrupt, false, 'the very first boot is not abrupt');
        assert.equal(abruptSummary().count, 0);

        assert.equal(markBoot({ flagFile, now: () => 1_000_000 + 25 * 60000 }).abrupt, true, 'it was still running when the next boot began');
        const summary = abruptSummary();
        assert.equal(summary.count, 1);
        assert.equal(summary.lastDownMinutes, 25);
        assert.ok(summary.lastAt);

        fs.writeFileSync(flagFile, 'ok');
        assert.equal(markBoot({ flagFile, now: () => 2_000_000 }).abrupt, false, 'Update or Stop wrote the planned-stop flag');
        assert.equal(fs.existsSync(flagFile), false, 'the flag is used once');

        markCleanStop();
        assert.equal(markBoot({ flagFile, now: () => 3_000_000 }).abrupt, false, 'a clean close is not abrupt');
        assert.equal(abruptSummary().count, 1);
    } finally {
        markCleanStop();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('the restart and shutdown buttons need an explicit confirmation, shut down the bot cleanly first, and never touch the real system in tests', async () => {
    const before = { ...systemActions };
    const calls = [];
    systemActions.close = async () => { calls.push('close'); };
    systemActions.exit = (code) => { calls.push(`exit:${code}`); };
    systemActions.shutdownPc = (done) => { calls.push('shutdownPc'); done(null); };
    systemActions.platform = 'win32';
    const server = app.listen(0, '127.0.0.1');
    try {
        await once(server, 'listening');
        const base = `http://127.0.0.1:${server.address().port}`;
        const post = (url, body) => fetch(base + url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) });

        assert.equal((await post('/system/restart')).status, 422, 'no confirmation, no restart');
        assert.equal((await post('/system/shutdown-pc')).status, 422);
        await new Promise((resolve) => setTimeout(resolve, 450));
        assert.deepEqual(calls, []);

        assert.equal((await post('/system/restart', { confirm: true })).status, 200);
        await until(() => calls.includes('exit:0'));
        assert.deepEqual(calls, ['close', 'exit:0'], 'closed cleanly, then exited so the service starts it again');

        calls.length = 0;
        const response = await post('/system/shutdown-pc', { confirm: true });
        assert.equal(response.status, 200);
        assert.equal((await response.json()).seconds, 20);
        await until(() => calls.includes('shutdownPc'));
        await new Promise((resolve) => setTimeout(resolve, 100));
        assert.deepEqual(calls, ['close', 'shutdownPc'], 'the bot is closed before Windows is told to shut down, and it does not restart itself');

        calls.length = 0;
        systemActions.shutdownPc = (done) => { calls.push('shutdownPc'); done(new Error('access denied')); };
        await post('/system/shutdown-pc', { confirm: true });
        await until(() => calls.includes('exit:0'));
        assert.deepEqual(calls, ['close', 'shutdownPc', 'exit:0'], 'when Windows refuses, the bot starts again instead of staying closed');

        calls.length = 0;
        systemActions.platform = 'linux';
        assert.equal((await post('/system/shutdown-pc', { confirm: true })).status, 422, 'only Windows');
    } finally {
        Object.assign(systemActions, before);
        await new Promise((resolve) => server.close(resolve));
    }
});

test('the launcher leaves a planned-stop flag before it stops the bot, and the bot reads the same file name', () => {
    const launcher = read('scripts/launcher.ps1');
    const stop = launcher.slice(launcher.indexOf('function Invoke-Stop'), launcher.indexOf('function Invoke-Status'));
    assert.match(launcher, /function Set-PlannedStopFlag/);
    assert.match(launcher, /berhenti-baik\.flag/);
    assert.ok(stop.indexOf('Set-PlannedStopFlag') > -1 && stop.indexOf('Set-PlannedStopFlag') < stop.indexOf('Stop-ScheduledTask'), 'flag first, then stop the task');
    assert.match(stop, /Get-BotProcesses\)\.Count\) \{ Set-PlannedStopFlag \}/);
    assert.match(read('src/index.js'), /berhenti-baik\.flag/);
});

test('nothing tells the shop to close a window that does not exist; the restart button replaces that advice', () => {
    for (const file of ['src/errors.js', 'src/startup-check.js', 'src/update-check.js']) {
        assert.doesNotMatch(read(file), /tutup jendela/i, file);
    }
    assert.match(read('src/errors.js'), /Nyalakan ulang bot/);
});

test('Ringkasan and Pengaturan carry the abrupt-stop note and the two buttons', async () => {
    const page = read('src/console.html');
    for (const text of ['id="crashNote"', 'function renderCrash', 'renderCrash(info.abrupt)', 'id="restartBot"', 'id="shutdownPc"', '/system/restart', '/system/shutdown-pc', 'id="sysOverlay"', 'Matikan komputer dengan aman']) {
        assert.ok(page.includes(text), text);
    }
    run(`DELETE FROM activity_log WHERE source = 'sistem'`);
    const server = app.listen(0, '127.0.0.1');
    try {
        await once(server, 'listening');
        const info = await fetch(`http://127.0.0.1:${server.address().port}/info`).then((response) => response.json());
        assert.equal(info.abrupt.count, 0);
        assert.equal(info.abrupt.days, 7);
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
});

test('logging out leaves nothing of the old device behind: queued replies, retry copies and in-memory caches, for that session only', async () => {
    const bot = new Bot({ isActive: () => true, debounceMs: 0, chat: async () => ({ actions: [], patch: { step: 'chat' } }) });
    const stamp = now();
    const id = Number(run('INSERT INTO wa_sessions ("key", label, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)', ['wipe', 'Wipe', 'disconnected', stamp, stamp]).lastInsertRowid);
    const socket = Object.assign(new EventEmitter(), { ev: new EventEmitter(), ws: new EventEmitter(), user: { id: '628999999999:78@s.whatsapp.net' }, signalRepository: { decryptMessage: async () => Buffer.from('simulation') }, sendPresenceUpdate: async () => {}, end() {}, logout: async () => {} });
    const session = new Session({ id, key: 'wipe', label: 'Wipe' }, bot, {
        fetchVersion: async () => ({ version: [2, 3000, 1] }),
        authState: async () => ({ state: { creds: {}, keys: { get: async () => ({}), set: async () => {} } }, saveCreds: async () => {}, clear: async () => {} }),
        makeSocket: () => socket,
    });
    const jid = '628111111111@s.whatsapp.net';
    for (const sessionKey of ['wipe', 'keep']) {
        enqueueDelivery(sessionKey, jid, { type: 'text', text: 'balasan lama' }, `q-${sessionKey}`, 'test');
        rememberRetryMessage(sessionKey, { key: { id: `r-${sessionKey}`, remoteJid: jid, fromMe: true }, message: { conversation: 'lama' } });
    }
    try {
        await session.start();
        session.outgoing.ownRetries.set('x', { participant: 'p', at: Date.now() });
        const caches = [session.retryCounterCache, session.decryptCache];

        await session.logout();

        const left = (table) => all(`SELECT session_key FROM ${table}`).map((row) => row.session_key);
        assert.deepEqual(left('outgoing_queue').filter((key) => ['wipe', 'keep'].includes(key)), ['keep']);
        assert.deepEqual(left('wa_retry_messages').filter((key) => ['wipe', 'keep'].includes(key)), ['keep']);
        assert.notEqual(session.retryCounterCache, caches[0], 'a fresh retry counter cache');
        assert.notEqual(session.decryptCache, caches[1], 'a fresh decrypt cache');
        assert.equal(session.outgoing.ownRetries.size, 0);
        assert.equal(session.state, 'logged_out');
    } finally {
        clearSessionState('keep');
        await session.stop();
    }
});

test('being released from the phone wipes the old device state as well', async () => {
    const bot = new Bot({ isActive: () => true, debounceMs: 0, chat: async () => ({ actions: [], patch: { step: 'chat' } }) });
    const stamp = now();
    const id = Number(run('INSERT INTO wa_sessions ("key", label, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)', ['released', 'Released', 'disconnected', stamp, stamp]).lastInsertRowid);
    const ev = new EventEmitter();
    const socket = { ev, ws: new EventEmitter(), user: { id: '628999999999:78@s.whatsapp.net' }, signalRepository: { decryptMessage: async () => Buffer.from('simulation') }, sendPresenceUpdate: async () => {}, end() {} };
    const session = new Session({ id, key: 'released', label: 'Released' }, bot, {
        fetchVersion: async () => ({ version: [2, 3000, 1] }),
        authState: async () => ({ state: { creds: {}, keys: { get: async () => ({}), set: async () => {} } }, saveCreds: async () => {}, clear: async () => {} }),
        makeSocket: () => socket,
    });
    enqueueDelivery('released', '628111111111@s.whatsapp.net', { type: 'text', text: 'balasan lama' }, 'q-released', 'test');
    setSetting('test:marker', '1');
    try {
        await session.start();
        const cache = session.retryCounterCache;
        ev.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: 401 }, message: 'logged out' } } });
        await until(() => !all(`SELECT 1 FROM outgoing_queue WHERE session_key = 'released'`).length);
        assert.notEqual(session.retryCounterCache, cache);
    } finally {
        await session.stop();
    }
});
