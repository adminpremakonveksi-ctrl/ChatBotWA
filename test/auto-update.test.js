import './setup.js';

import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { mock } from 'node:test';

import { app, systemActions } from '../src/index.js';
import { ATTEMPT_KEY, BROKEN_NAME, LAST_RESULT_KEY, MARKER_NAME, REFUSED_NAME, REPORTED_NAME, RESULT_NAME, RUNNING_NAME, autoUpdateTick, decideAutoUpdate, lastUpdateResult, reportStalledUpdate, reportUpdateResult, startAutoUpdate, startUpdater, waitForUpdateStart } from '../src/auto-update.js';
import { UPDATE_NOTICE_KEY, checkAlerts, queueUpdateNotice, resetAlertState, updateNoticeText } from '../src/alerts.js';
import { Bot } from '../src/bot/bot.js';
import { config } from '../src/config.js';
import { all, getSetting, now, run, setSetting } from '../src/db.js';
import { enqueueDelivery } from '../src/delivery.js';
import { errorsSince, guideOf, latestErrorId, recordError } from '../src/errors.js';
import { enqueueIncoming } from '../src/inbox.js';
import { logger } from '../src/logger.js';
import { currentSettings, updateSettings } from '../src/settings.js';
import { checkUpdate } from '../src/update-check.js';

const NOW = Date.parse('2026-12-06T10:00:00Z');
const LATEST = 'bbbbbbb2222cccccccccccccccccccccccccc';
const OLD = 'aaaaaaa1111dddddddddddddddddddddddddd';
const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'auto-update-'));

const input = (overrides = {}) => ({
    enabled: true,
    update: { available: true, latest: 'bbbbbbb', latestSha: LATEST, skipped: null, error: null },
    lastResult: null,
    connected: true,
    busy: false,
    lastIncomingAt: null,
    now: NOW,
    bootedAt: NOW - 60 * 60000,
    lastAttemptAt: null,
    ...overrides,
});

const activity = () => all(`SELECT action, detail FROM activity_log WHERE source = 'pembaruan' ORDER BY id`);

const clearUpdateState = () => {
    run(`DELETE FROM activity_log WHERE source = 'pembaruan'`);
    run(`DELETE FROM settings WHERE "key" IN (?, ?, ?)`, [ATTEMPT_KEY, LAST_RESULT_KEY, UPDATE_NOTICE_KEY]);
};

test('automatic update only runs when the bot is quiet, and each rule is checked in order', () => {
    assert.deepEqual(decideAutoUpdate(input()), { install: true, reason: 'bot sepi' });

    assert.match(decideAutoUpdate(input({ enabled: false })).reason, /mati/);
    assert.equal(decideAutoUpdate(input({ enabled: false, connected: false })).install, false, 'the switch wins over everything');

    assert.match(decideAutoUpdate(input({ update: { skipped: 'git', available: true, latest: 'bbbbbbb' } })).reason, /developer/);
    assert.match(decideAutoUpdate(input({ update: { skipped: 'versi' } })).reason, /belum tercatat/);
    assert.match(decideAutoUpdate(input({ update: { available: false, latest: 'bbbbbbb' } })).reason, /sudah versi terbaru/);
    assert.match(decideAutoUpdate(input({ update: { available: false, error: 'GitHub menjawab 500' } })).reason, /belum bisa dicek/);

    const failed = { ok: false, sha: LATEST, from: OLD };
    assert.match(decideAutoUpdate(input({ lastResult: failed })).reason, /sudah pernah gagal/);
    assert.equal(decideAutoUpdate(input({ lastResult: { ...failed, sha: 'ccccccc9999' } })).install, true, 'a failure of another version does not block this one');
    assert.equal(decideAutoUpdate(input({ lastResult: { ...failed, ok: true } })).install, true, 'a successful install is not a failure');

    assert.match(decideAutoUpdate(input({ bootedAt: NOW - 4 * 60000 })).reason, /baru saja menyala/);
    assert.match(decideAutoUpdate(input({ lastAttemptAt: NOW - 59 * 60000 })).reason, /belum lama/);
    assert.equal(decideAutoUpdate(input({ lastAttemptAt: NOW - 61 * 60000 })).install, true);

    assert.deepEqual(decideAutoUpdate(input({ connected: false })), { install: true, reason: 'bot tidak tersambung' });
    assert.match(decideAutoUpdate(input({ busy: true })).reason, /sibuk/);
    assert.match(decideAutoUpdate(input({ lastIncomingAt: '2026-12-06 09:50:00' })).reason, /pesan pelanggan/);
    assert.equal(decideAutoUpdate(input({ lastIncomingAt: '2026-12-06 09:40:00' })).install, true);

    assert.equal(decideAutoUpdate(input({ connected: false, busy: true, lastIncomingAt: '2026-12-06 09:59:00' })).install, true, 'nobody is affected when no session is connected');
    assert.equal(decideAutoUpdate(input({ bootedAt: NOW - 60000, connected: false })).install, false, 'a fresh boot waits first');
    assert.match(decideAutoUpdate(input({ lastResult: failed, bootedAt: NOW - 60000 })).reason, /sudah pernah gagal/);
    assert.match(decideAutoUpdate(input({ lastAttemptAt: NOW - 60000, busy: true })).reason, /belum lama/);
});

test('Bot.isBusy sees in-memory work and both durable queues', () => {
    const bot = new Bot({ isActive: () => true, debounceMs: 60000 });
    run('DELETE FROM wa_sessions');
    run('DELETE FROM outgoing_queue');
    run('DELETE FROM incoming_queue');
    try {
        assert.equal(bot.isBusy(), false);

        bot.buffers.set('toko|628111', { ids: [], timer: null });
        assert.equal(bot.isBusy(), true);
        bot.buffers.clear();

        bot.deliveries.set('toko|628111', Promise.resolve());
        assert.equal(bot.isBusy(), true);
        bot.deliveries.clear();

        bot.claimedIncoming.add('toko|msg-1');
        assert.equal(bot.isBusy(), true);
        bot.claimedIncoming.clear();

        const stamp = now();
        run('INSERT INTO wa_sessions ("key", label, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)', ['toko', 'Toko', 'connected', stamp, stamp]);

        enqueueDelivery('toko', '628111@s.whatsapp.net', { type: 'text', text: 'halo' }, 'q-1', 'test');
        assert.equal(bot.isBusy(), true, 'a queued reply still waiting');
        run('DELETE FROM outgoing_queue');

        enqueueIncoming('toko', '628111@s.whatsapp.net', 'in-1', { text: 'halo' });
        assert.equal(bot.isBusy(), true, 'a customer message still waiting');
        run('DELETE FROM incoming_queue');

        assert.equal(bot.isBusy(), false);
    } finally {
        run('DELETE FROM wa_sessions');
        run('DELETE FROM outgoing_queue');
        run('DELETE FROM incoming_queue');
    }
});

test('a quiet bot installs once, saves the attempt before the launcher runs and waits an hour before trying again', async () => {
    const dir = tempDir();
    let clock = NOW;
    const calls = [];
    const actions = { autoUpdate: async () => { calls.push(getSetting(ATTEMPT_KEY)); return { started: true }; } };
    const manager = { list: () => [{ connected: false }] };
    const bot = { isBusy: () => false };
    const status = () => ({ available: true, latest: 'bbbbbbb', latestSha: LATEST, skipped: null, error: null });
    const options = { manager, bot, actions, clock: () => clock, status, dir, bootedAt: NOW - 3600000 };

    clearUpdateState();
    updateSettings({ autoUpdate: true });

    try {
        const first = await autoUpdateTick(options);
        assert.equal(first.install, true);
        assert.equal(calls.length, 1);
        assert.match(calls[0], /bbbbbbb/, 'the attempt is written before the launcher is started');
        assert.equal(JSON.parse(getSetting(ATTEMPT_KEY)).at, NOW);
        assert.ok(activity().some((row) => row.action === 'Memasang pembaruan otomatis ke versi bbbbbbb'));
        assert.match(activity().find((row) => /Memasang/.test(row.action)).detail, /tidak tersambung/);

        clock += 10 * 60000;
        const second = await autoUpdateTick(options);
        assert.equal(second.install, false);
        assert.match(second.reason, /belum lama/);
        assert.equal(calls.length, 1, 'the cooldown keeps the launcher from running again');

        clock += 51 * 60000;
        assert.equal((await autoUpdateTick(options)).install, true);
        assert.equal(calls.length, 2);

        updateSettings({ autoUpdate: false });
        clock += 3600000;
        const off = await autoUpdateTick(options);
        assert.equal(off.install, false);
        assert.match(off.reason, /mati/);
        assert.equal(calls.length, 2, 'the switch in Pengaturan stops it');
    } finally {
        updateSettings({ autoUpdate: true });
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('a failed launcher or a broken status never throws out of the timer', async () => {
    const dir = tempDir();
    const base = {
        manager: { list: () => [{ connected: false }] },
        bot: { isBusy: () => false },
        actions: { autoUpdate: async () => { throw new Error('spawn gagal'); } },
        clock: () => NOW,
        status: () => ({ available: true, latest: 'ccccccc', skipped: null }),
        dir,
        bootedAt: NOW - 3600000,
    };

    clearUpdateState();
    updateSettings({ autoUpdate: true });

    try {
        const failed = await autoUpdateTick(base);
        assert.equal(failed.install, false);
        assert.match(failed.reason, /belum bisa diperiksa/);

        setSetting(ATTEMPT_KEY, '');
        const broken = await autoUpdateTick({ ...base, manager: { list: () => { throw new Error('database tertutup'); } } });
        assert.equal(broken.install, false);
        assert.match(broken.reason, /belum bisa diperiksa/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('the first automatic check runs two minutes after start and then every five minutes', () => {
    mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    const dir = tempDir();
    try {
        const calls = [];
        const stop = startAutoUpdate({
            manager: { list: () => [] },
            bot: { isBusy: () => false },
            actions: { autoUpdate: async () => {} },
            clock: () => NOW,
            status: () => {
                calls.push('cek');

                return { available: false };
            },
            dir,
            bootedAt: NOW,
        });

        mock.timers.tick(119000);
        assert.equal(calls.length, 0, 'not before two minutes');
        mock.timers.tick(2000);
        assert.equal(calls.length, 1);
        mock.timers.tick(5 * 60000);
        assert.equal(calls.length, 2);

        stop();
        mock.timers.tick(5 * 60000);
        assert.equal(calls.length, 2, 'a stopped timer does nothing');
    } finally {
        mock.timers.reset();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('the result file is reported once: activity, log line and a pending owner notice', () => {
    const dir = tempDir();
    const write = (payload) => fs.writeFileSync(path.join(dir, RESULT_NAME), typeof payload === 'string' ? payload : JSON.stringify(payload));

    clearUpdateState();
    try {
        write({ ok: true, sha: LATEST, from: OLD, at: '2026-12-06T09:00:00Z' });
        const result = reportUpdateResult({ dir });

        assert.equal(result.ok, true);
        assert.equal(fs.existsSync(path.join(dir, RESULT_NAME)), false, 'reported once, never twice');
        assert.equal(fs.existsSync(path.join(dir, REPORTED_NAME)), true);
        assert.deepEqual(activity().map((row) => row.action), ['Bot diperbarui otomatis ke versi bbbbbbb']);
        assert.match(activity()[0].detail, /aaaaaaa/);

        const notice = JSON.parse(getSetting(UPDATE_NOTICE_KEY));
        assert.equal(notice.ok, true);
        assert.equal(notice.sha, LATEST);
        assert.equal(updateNoticeText(notice), 'Bot diperbarui otomatis ke versi bbbbbbb.');

        const remembered = lastUpdateResult(dir);
        assert.equal(remembered.sha, 'bbbbbbb');
        assert.equal(remembered.from, 'aaaaaaa');
        assert.equal(remembered.ok, true);
        assert.equal(remembered.time, '2026-12-06 09:00:00');

        assert.equal(reportUpdateResult({ dir }), null, 'the renamed file is not reported again');
        assert.equal(activity().length, 1);

        write({ ok: false, sha: 'ccccccc9999ffff', from: OLD, at: '2026-12-06T09:30:00Z', reason: 'versi baru tidak menjawab dalam 90 detik', rolledBack: true });
        const failed = reportUpdateResult({ dir });
        assert.equal(failed.ok, false);
        assert.match(activity().at(-1).action, /gagal, bot kembali ke versi sebelumnya/);
        assert.equal(lastUpdateResult(dir).ok, false);

        const failureText = updateNoticeText(JSON.parse(getSetting(UPDATE_NOTICE_KEY)));
        assert.match(failureText, /Pembaruan otomatis ke versi ccccccc gagal, jadi bot kembali ke versi sebelumnya \(aaaaaaa\)\. Tidak perlu apa-apa; bot tetap berjalan\./);

        write('{ rusak');
        assert.equal(reportUpdateResult({ dir }), null);
        assert.equal(fs.existsSync(path.join(dir, RESULT_NAME)), false, 'a broken report is moved aside, so the note is not repeated at every boot');
        assert.equal(fs.readFileSync(path.join(dir, BROKEN_NAME), 'utf8'), '{ rusak');
        assert.equal(activity().length, 2, 'nothing is reported for a broken file');

        write('{ rusak lagi');
        assert.equal(reportUpdateResult({ dir }), null);
        assert.equal(fs.readFileSync(path.join(dir, BROKEN_NAME), 'utf8'), '{ rusak lagi', 'the older broken copy is replaced');
        assert.equal(fs.existsSync(path.join(dir, RESULT_NAME)), false);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('the owner gets one short WhatsApp message about the update after the bot is connected again', async () => {
    const sent = [];
    const manager = { defaultSession: async () => ({ key: 'toko', state: 'connected' }) };
    const bot = { sendNotice: async (key, transport, jid, text, id) => sent.push({ jid, text, id }) };

    const reset = () => {
        setSetting('alert:sent', '{}');
        setSetting('alert:connected_at', String(Date.now()));
        setSetting(UPDATE_NOTICE_KEY, '');
        resetAlertState(latestErrorId());
        config.recap.to = ['6281234567890', '6289876543210'];
        config.recap.alerts = true;
    };

    reset();
    try {
        queueUpdateNotice({ ok: true, sha: LATEST, from: OLD, at: '2026-12-06T09:00:00Z' });
        const first = await checkAlerts({ manager, bot });
        assert.deepEqual(first.sent, ['pembaruan']);
        assert.equal(sent.length, 2);
        assert.deepEqual(sent.map((row) => row.jid), ['6281234567890@s.whatsapp.net', '6289876543210@s.whatsapp.net']);
        assert.equal(sent[0].text, 'Bot diperbarui otomatis ke versi bbbbbbb.');
        assert.equal(getSetting(UPDATE_NOTICE_KEY), '', 'a sent notice is cleared');

        const again = await checkAlerts({ manager, bot });
        assert.deepEqual(again.sent, []);
        assert.equal(sent.length, 2, 'never repeated');

        reset();
        const broken = { sendNotice: async () => { throw new Error('belum tersambung'); } };
        queueUpdateNotice({ ok: false, sha: LATEST, from: OLD, at: '2026-12-06T09:10:00Z' });
        const failed = await checkAlerts({ manager, bot: broken });
        assert.deepEqual(failed.sent, [], 'a failed notice is not reported as sent');
        assert.notEqual(getSetting(UPDATE_NOTICE_KEY), '', 'a failed send stays pending');

        const after = await checkAlerts({ manager, bot });
        assert.deepEqual(after.sent, ['pembaruan']);
        assert.match(sent.at(-1).text, /gagal, jadi bot kembali ke versi sebelumnya/);

        reset();
        updateSettings({ alertsOn: false });
        queueUpdateNotice({ ok: true, sha: LATEST, from: OLD, at: '2026-12-06T09:20:00Z' });
        const before = sent.length;
        await checkAlerts({ manager, bot });
        assert.equal(sent.length, before, 'alerts switched off: no message');
        assert.notEqual(getSetting(UPDATE_NOTICE_KEY), '', 'and it waits instead of being lost');
    } finally {
        updateSettings({ alertsOn: true });
        reset();
    }
});

test('automatic update is on by default and the switch is saved at once', () => {
    updateSettings({ autoUpdate: true });
    assert.equal(config.update.auto, true);
    assert.equal(currentSettings().autoUpdate, true);

    const saved = updateSettings({ autoUpdate: false });
    assert.equal(saved.autoUpdate, false);
    assert.equal(config.update.auto, false);
    assert.equal(getSetting('cfg:autoUpdate'), 'false');
    assert.equal(currentSettings().autoUpdate, false);

    updateSettings({ autoUpdate: 'true' });
    assert.equal(config.update.auto, true);
    assert.equal(currentSettings().autoUpdate, true);
});

test('/info carries the switch and the last update result', async () => {
    clearUpdateState();
    setSetting(LAST_RESULT_KEY, JSON.stringify({ ok: false, sha: LATEST, from: OLD, at: '2026-12-06T09:00:00Z', rolledBack: true }));
    updateSettings({ autoUpdate: true });

    const server = app.listen(0, '127.0.0.1');
    try {
        await once(server, 'listening');
        const info = await fetch(`http://127.0.0.1:${server.address().port}/info`).then((response) => response.json());

        assert.equal(info.autoUpdate, true);
        assert.equal(typeof info.update, 'object');
        assert.equal(info.lastUpdateResult.sha, 'bbbbbbb');
        assert.equal(info.lastUpdateResult.from, 'aaaaaaa');
        assert.equal(info.lastUpdateResult.ok, false);
        assert.equal(info.lastUpdateResult.time, '2026-12-06 09:00:00');

        updateSettings({ autoUpdate: false });
        const off = await fetch(`http://127.0.0.1:${server.address().port}/info`).then((response) => response.json());
        assert.equal(off.autoUpdate, false);
    } finally {
        updateSettings({ autoUpdate: true });
        await new Promise((resolve) => server.close(resolve));
    }
});

test('the dashboard shows the switch and one compact line about versions', () => {
    const page = fs.readFileSync(new URL('../src/console.html', import.meta.url), 'utf8');

    for (const text of ['name="autoUpdate"', 'Pasang pembaruan otomatis', 'id="updateLine"', 'renderUpdateLine', 'pembaruan otomatis nyala', 'data-src="pembaruan"']) {
        assert.ok(page.includes(text), text);
    }
    assert.match(page, /saveForm\(e\.target, \[[^\]]*'autoUpdate'\]/);
    assert.match(page, /esc\(i\.commit \|\| up\.installed/);
    assert.match(page, /esc\(last\.sha\)/);
});

test('a failed automatic update has a plain guide: what happened, why it is safe, one step', () => {
    const guide = guideOf('pembaruan otomatis gagal, bot kembali ke versi sebelumnya');

    assert.equal(guide.known, true);
    assert.equal(guide.level, 'tindak');
    assert.equal(guide.push, false, 'the owner already gets the short WhatsApp notice');
    assert.match(guide.title, /kembali ke versi lama/);
    assert.match(guide.meaning, /kembali ke versi sebelumnya/);
    assert.match(guide.meaning, /tetap berjalan/);
    assert.match(guide.todo, /Tidak perlu apa-apa/);
    assert.match(guide.todo, /Salin teks/);
    assert.doesNotMatch(`${guide.title} ${guide.meaning} ${guide.todo}`, /sha|commit|rollback|deploy|exit code/i);
});

test('the update reminder says the bot installs the new version itself when the switch is on', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-update-check-'));
    fs.mkdirSync(path.join(dir, 'data'));
    fs.mkdirSync(path.join(dir, 'scripts'));
    fs.writeFileSync(path.join(dir, 'data', 'versi.txt'), 'aaaaaaa1111\n');
    fs.writeFileSync(path.join(dir, 'scripts', 'repo.txt'), 'https://github.com/pemilik/ChatBotWA main\n');
    const github = (sha) => async () => ({ ok: true, status: 200, json: async () => ({ sha }) });
    const level = logger.level;

    logger.level = 'warn';
    config.update.auto = true;
    try {
        let before = latestErrorId();
        const result = await checkUpdate({ dir, fetchImpl: github(LATEST) });
        assert.equal(result.latest, 'bbbbbbb');
        assert.equal(result.latestSha, LATEST, 'the full sha is available next to the short one');
        assert.equal(result.installed, 'aaaaaaa');
        const auto = errorsSince(before).find((entry) => /belum versi terbaru/.test(entry.message));
        assert.match(auto.message, /memasangnya sendiri/);
        assert.doesNotMatch(auto.message, /Klik "Mulai/);

        config.update.auto = false;
        before = latestErrorId();
        await checkUpdate({ dir, fetchImpl: github('ccccccc3333dddddddddddddddddddddddddd') });
        const manual = errorsSince(before).find((entry) => /belum versi terbaru/.test(entry.message));
        assert.match(manual.message, /Klik "Mulai ChatBot Prema"/);
    } finally {
        config.update.auto = true;
        logger.level = level;
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('startUpdater really starts the launcher through Start-Process, even from a folder with spaces and parentheses', { skip: process.platform !== 'win32' }, async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'chatbot-start-'));

    try {
        for (const name of ['ChatBotWA-main (1)', "ChatBotWA's copy (2)"]) {
            const dir = path.join(base, name);
            const launcher = path.join(dir, 'stub launcher.ps1');
            const marker = path.join(dir, 'started.json');
            fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(launcher, [
                'param([string]$Action, [switch]$NoPause)',
                '$payload = [ordered]@{ pid = $PID; action = $Action; noPause = [bool]$NoPause }',
                '[System.IO.File]::WriteAllText((Join-Path $PSScriptRoot "started.json"), ($payload | ConvertTo-Json -Compress))',
            ].join('\r\n'));

            const result = startUpdater({ launcherPath: launcher });
            assert.equal(result.ok, true, `${name}: ${result.reason ?? 'the intermediary must exit cleanly'}`);

            for (let i = 0; i < 300 && !fs.existsSync(marker); i++) await new Promise((resolve) => setTimeout(resolve, 100));
            assert.ok(fs.existsSync(marker), `${name}: the launcher must really run: a detached intermediary exits at once and runs nothing`);

            const started = JSON.parse(fs.readFileSync(marker, 'utf8'));
            assert.equal(started.action, 'autoupdate');
            assert.equal(started.noPause, true);
            assert.ok(started.pid > 0);
        }
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
    }
});

test('startUpdater reports a launcher that cannot be started instead of pretending it worked', () => {
    const missing = startUpdater({ launcherPath: '' });
    assert.equal(missing.ok, false);
    assert.match(missing.reason, /launcher/);

    const refused = startUpdater({ launcherPath: 'C:\\tidak ada\\launcher.ps1', spawnImpl: () => ({ status: 1, error: null, signal: null }) });
    assert.equal(refused.ok, false);
    assert.match(refused.reason, /kode 1/);

    const broken = startUpdater({ launcherPath: 'C:\\tidak ada\\launcher.ps1', spawnImpl: () => { throw new Error('spawn EPERM'); } });
    assert.equal(broken.ok, false);
    assert.match(broken.reason, /EPERM/);
});

test('the bot closes only after the launcher says it will go on, keeps running when a guard refuses, and when nothing answers', async () => {
    const before = { close: systemActions.close, exit: systemActions.exit, platform: systemActions.platform };
    const calls = [];
    systemActions.close = async () => { calls.push('close'); };
    systemActions.exit = (code) => { calls.push(`exit:${code}`); };
    systemActions.platform = 'win32';
    const dir = tempDir();
    const file = (name) => path.join(dir, name);

    try {
        let staleAtStart = null;
        const started = await systemActions.autoUpdate({
            dir,
            waitMs: 3000,
            start: () => {
                staleAtStart = [MARKER_NAME, RUNNING_NAME, REFUSED_NAME].filter((name) => fs.existsSync(file(name)));
                fs.writeFileSync(file(MARKER_NAME), JSON.stringify({ pid: 4242, at: '2026-12-06T10:00:00Z' }));
                fs.writeFileSync(file(RUNNING_NAME), JSON.stringify({ pid: 4242, at: '2026-12-06T10:00:00Z' }));

                return { ok: true };
            },
        });
        assert.equal(started.started, true);
        assert.deepEqual(staleAtStart, [], 'old copies of all three markers are removed first');
        assert.deepEqual(calls, ['close', 'exit:0'], 'a clean close marks the planned stop, then the service starts the bot again');

        calls.length = 0;
        const refused = await systemActions.autoUpdate({
            dir,
            waitMs: 300,
            start: () => {
                fs.writeFileSync(file(MARKER_NAME), JSON.stringify({ pid: 4242, at: '2026-12-06T10:00:00Z' }));
                fs.writeFileSync(file(REFUSED_NAME), JSON.stringify({ reason: 'pembaruan lain sedang berjalan', at: '2026-12-06T10:00:00Z' }));

                return { ok: true };
            },
        });
        assert.equal(refused.started, false);
        assert.equal(refused.refused, true);
        assert.match(refused.reason, /pembaruan lain sedang berjalan/);
        assert.deepEqual(calls, [], 'a refusing guard costs the client no restart');

        calls.length = 0;
        const stalled = await systemActions.autoUpdate({
            dir,
            waitMs: 300,
            start: () => {
                fs.writeFileSync(file(MARKER_NAME), '{"pid":1,"at":"lama"}');

                return { ok: true };
            },
        });
        assert.equal(stalled.started, false);
        assert.match(stalled.reason, /berhenti sebelum memasang/, 'the launcher started but never said it would go on');
        assert.deepEqual(calls, [], 'no close and no exit: the bot keeps serving customers');

        calls.length = 0;
        const silent = await systemActions.autoUpdate({ dir, waitMs: 300, start: () => ({ ok: true }) });
        assert.equal(silent.started, false);
        assert.match(silent.reason, /tidak menjawab/);
        assert.deepEqual(calls, []);
        assert.equal(fs.existsSync(file(MARKER_NAME)), false, 'the stale marker is never mistaken for a fresh start');

        calls.length = 0;
        const spawnFailed = await systemActions.autoUpdate({ dir, waitMs: 300, start: () => ({ ok: false, reason: 'powershell keluar dengan kode 1' }) });
        assert.equal(spawnFailed.started, false);
        assert.match(spawnFailed.reason, /kode 1/);
        assert.deepEqual(calls, []);

        systemActions.platform = 'linux';
        const elsewhere = await systemActions.autoUpdate({ dir, waitMs: 10, start: () => ({ ok: true }) });
        assert.equal(elsewhere.skip, true);
        assert.deepEqual(calls, [], 'nothing is started on a system without the Windows launcher');

        const source = fs.readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
        const body = source.slice(source.indexOf('autoUpdate: async ('), source.indexOf('async function main()'));
        assert.doesNotMatch(body, /detached/, 'a detached intermediary exits at once and installs nothing');
        assert.match(body, /beginUpdate\(/);
        assert.match(source, /reportUpdateResult\(\)/);
    } finally {
        Object.assign(systemActions, before);
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('the start marker alone is not enough: only the running marker closes the bot', async () => {
    const dir = tempDir();

    try {
        fs.writeFileSync(path.join(dir, MARKER_NAME), JSON.stringify({ pid: 4242 }));
        const waited = await waitForUpdateStart({ dir, timeoutMs: 200 });
        assert.equal(waited.started, false, 'a launcher that only started has not promised to install anything');
        assert.match(waited.reason, /berhenti sebelum memasang/);

        fs.writeFileSync(path.join(dir, RUNNING_NAME), JSON.stringify({ pid: 4242 }));
        assert.deepEqual(await waitForUpdateStart({ dir, timeoutMs: 200 }), { started: true });

        fs.rmSync(path.join(dir, RUNNING_NAME), { force: true });
        fs.writeFileSync(path.join(dir, REFUSED_NAME), JSON.stringify({ reason: 'sudah versi terbaru' }));
        const refused = await waitForUpdateStart({ dir, timeoutMs: 200 });
        assert.equal(refused.refused, true);
        assert.equal(refused.reason, 'sudah versi terbaru');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('a refused update keeps the bot running, records the reason as a note and still holds the cooldown', async () => {
    const dir = tempDir();
    let clock = NOW;
    const options = {
        manager: { list: () => [{ connected: false }] },
        bot: { isBusy: () => false },
        actions: { autoUpdate: async () => ({ started: false, refused: true, reason: 'sudah versi terbaru' }) },
        clock: () => clock,
        status: () => ({ available: true, latest: 'bbbbbbb', skipped: null }),
        dir,
        bootedAt: NOW - 3600000,
    };

    clearUpdateState();
    updateSettings({ autoUpdate: true });

    try {
        const refused = await autoUpdateTick(options);
        assert.equal(refused.install, false);
        assert.match(refused.reason, /sudah versi terbaru/);
        const entry = activity().find((row) => row.action === 'Pembaruan otomatis dilewati');
        assert.ok(entry, 'the reason is recorded');
        assert.match(entry.detail, /sudah versi terbaru/);
        assert.equal(activity().some((row) => /tidak bisa dimulai/.test(row.action)), false, 'a refusal is not a failure');

        clock += 20 * 60000;
        assert.match((await autoUpdateTick(options)).reason, /belum lama/);
    } finally {
        updateSettings({ autoUpdate: true });
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('a start that timed out is only raised as a problem at the next boot, and not when the update then went on', () => {
    const dir = tempDir();

    clearUpdateState();
    try {
        setSetting(ATTEMPT_KEY, JSON.stringify({ sha: LATEST, at: NOW }));

        const before = latestErrorId();
        assert.equal(reportUpdateResult({ dir }), null);
        assert.equal(errorsSince(before).length, 0, 'nothing is raised while the launcher may still be working');

        const attempt = JSON.parse(getSetting(ATTEMPT_KEY));
        assert.equal(attempt.reported, true, 'the late report is made once');
        assert.equal(attempt.at, NOW, 'the cooldown keeps its time');
        assert.ok(activity().some((row) => row.action === 'Pembaruan otomatis tidak bisa dimulai, bot tetap berjalan'));

        setSetting(ATTEMPT_KEY, JSON.stringify({ sha: LATEST, at: NOW }));
        fs.writeFileSync(path.join(dir, RUNNING_NAME), JSON.stringify({ pid: 4242 }));
        assert.equal(reportUpdateResult({ dir }), null);
        assert.equal(JSON.parse(getSetting(ATTEMPT_KEY)).reported, undefined, 'a launcher that went on is not blamed');

        fs.rmSync(path.join(dir, RUNNING_NAME), { force: true });
        fs.writeFileSync(path.join(dir, RESULT_NAME), JSON.stringify({ ok: true, sha: LATEST, from: OLD, at: '2026-12-06T09:00:00Z' }));
        assert.equal(reportUpdateResult({ dir }).ok, true, 'a result file wins over the late report');
        assert.equal(activity().filter((row) => /tidak bisa dimulai/.test(row.action)).length, 1);
    } finally {
        clearUpdateState();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('a report that cannot be renamed is thrown away, and when even that fails it is logged once as a quiet warning', () => {
    const dir = tempDir();
    const file = path.join(dir, RESULT_NAME);
    const io = (overrides) => ({ readFileSync: fs.readFileSync, rmSync: fs.rmSync, renameSync: fs.renameSync, ...overrides });

    try {
        fs.writeFileSync(file, '{ rusak');
        assert.equal(reportUpdateResult({ dir, io: io({ renameSync: () => { throw new Error('EBUSY'); } }) }), null);
        assert.equal(fs.existsSync(file), false, 'a report that cannot be moved is deleted so the note is not repeated');
        assert.equal(fs.existsSync(path.join(dir, BROKEN_NAME)), false);

        fs.writeFileSync(file, '{ rusak lagi');
        assert.equal(reportUpdateResult({ dir, io: io({ renameSync: () => { throw new Error('EBUSY'); }, rmSync: () => { throw new Error('EPERM'); } }) }), null);
        assert.equal(fs.existsSync(file), true, 'nothing can be done, and the bot does not crash');

        const source = fs.readFileSync(new URL('../src/auto-update.js', import.meta.url), 'utf8');
        assert.match(source, /log\.warn\(\{ quiet: true, err: second\.message \}/, 'the stubborn failure is one quiet warning, not a pop-up every boot');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('when the updater cannot start, the tick records it once, keeps the bot running and holds the cooldown', async () => {
    const dir = tempDir();
    let clock = NOW;
    const actions = { autoUpdate: async () => ({ started: false, reason: 'program pembaruan tidak menjawab' }) };
    const options = {
        manager: { list: () => [{ connected: false }] },
        bot: { isBusy: () => false },
        actions,
        clock: () => clock,
        status: () => ({ available: true, latest: 'bbbbbbb', skipped: null }),
        dir,
        bootedAt: NOW - 3600000,
    };

    clearUpdateState();
    updateSettings({ autoUpdate: true });

    try {
        const failed = await autoUpdateTick(options);
        assert.equal(failed.install, false);
        assert.match(failed.reason, /tidak bisa dimulai/);
        assert.ok(activity().some((row) => row.action === 'Pembaruan otomatis tidak bisa dimulai, bot tetap berjalan'));
        assert.match(activity().find((row) => /tidak bisa dimulai/.test(row.action)).detail, /tidak menjawab/);

        const guide = guideOf('pembaruan otomatis tidak bisa dimulai, bot tetap berjalan');
        assert.equal(guide.known, true);
        assert.equal(guide.level, 'tindak');

        clock += 30 * 60000;
        const again = await autoUpdateTick(options);
        assert.equal(again.install, false);
        assert.match(again.reason, /belum lama/, 'the cooldown keeps it from retrying every tick');
        assert.equal(activity().filter((row) => /tidak bisa dimulai/.test(row.action)).length, 1, 'the failure is not repeated on every tick');
    } finally {
        updateSettings({ autoUpdate: true });
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('a time without a zone is read as UTC and a time with a zone is kept as written', () => {
    const dir = tempDir();
    const at = (value) => {
        fs.writeFileSync(path.join(dir, RESULT_NAME), JSON.stringify({ ok: true, sha: LATEST, from: OLD, at: value }));

        return lastUpdateResult(dir).time;
    };

    try {
        for (const value of ['2026-12-06 09:00:00', '2026-12-06T09:00:00', '2026-12-06T09:00:00Z']) assert.equal(at(value), '2026-12-06 09:00:00', value);
        assert.equal(at('2026-12-06T16:00:00+07:00'), '2026-12-06 09:00:00', 'an explicit offset is honoured');
        assert.equal(at('2026-12-06T09:00:00.000Z'), '2026-12-06 09:00:00');
        assert.equal(at('bukan tanggal'), null);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('a failed update notice never skips or delays the ordinary owner alerts, and the other way round', async () => {
    const reset = () => {
        setSetting('alert:sent', '{}');
        setSetting('alert:connected_at', String(Date.now()));
        setSetting(UPDATE_NOTICE_KEY, '');
        resetAlertState(latestErrorId());
        config.recap.to = ['6281234567890'];
        config.recap.alerts = true;
    };

    const recordAction = () => {
        recordError({ level: 'error', message: 'saldo Ollama habis; bot mencoba lagi sesuai aturan' });
    };

    reset();
    try {
        const sent = [];
        const noticeFails = { sendNotice: async (key, transport, jid, text) => {
            if (/diperbarui otomatis|kembali ke versi sebelumnya/.test(text)) throw new Error('notice gagal');
            sent.push(text);
        } };
        const manager = { defaultSession: async () => ({ key: 'toko', state: 'connected' }) };

        queueUpdateNotice({ ok: true, sha: LATEST, from: OLD, at: '2026-12-06T09:00:00Z' });
        recordAction();
        const result = await checkAlerts({ manager, bot: noticeFails });

        assert.equal(result.sent.length, 1, 'the ordinary alert still went out');
        assert.match(sent[0], /perlu dicek/);
        assert.notEqual(getSetting(UPDATE_NOTICE_KEY), '', 'the failed notice stays pending');
        assert.ok(getSetting('alert:sent').includes('saldo akun Ollama'), 'the alert is remembered as sent');

        reset();
        const alertFails = { sendNotice: async (key, transport, jid, text) => {
            if (/perlu dicek/.test(text)) throw new Error('alert gagal');
            sent.push(text);
        } };
        queueUpdateNotice({ ok: true, sha: LATEST, from: OLD, at: '2026-12-06T09:05:00Z' });
        recordAction();
        const before = sent.length;
        await assert.rejects(checkAlerts({ manager, bot: alertFails }), /alert gagal/);
        assert.equal(getSetting(UPDATE_NOTICE_KEY), '', 'the notice was still sent and cleared');
        assert.equal(sent.length, before + 1);
        assert.match(sent.at(-1), /Bot diperbarui otomatis ke versi bbbbbbb\./);
        assert.equal(getSetting('alert:sent'), '{}', 'the failed alert is not marked as sent');
    } finally {
        reset();
    }
});


test('an updater that started but never reported is recorded as failed once, so the same version is not retried every hour', async () => {
    const dir = tempDir();
    const attemptAt = NOW - 30 * 60000;

    clearUpdateState();
    try {
        setSetting(ATTEMPT_KEY, JSON.stringify({ sha: 'bbbbbbb', at: attemptAt }));
        fs.writeFileSync(path.join(dir, RUNNING_NAME), JSON.stringify({ pid: 4242 }));

        assert.equal(reportStalledUpdate({ dir, now: attemptAt + 5 * 60000 }), null, 'the launcher may still be working');
        assert.equal(JSON.parse(getSetting(ATTEMPT_KEY)).stalled, undefined);

        const result = reportStalledUpdate({ dir, now: NOW });
        assert.equal(result.ok, false);
        assert.match(result.reason, /berhenti di tengah jalan/);
        assert.ok(activity().some((row) => /berhenti di tengah jalan/.test(row.action)));
        assert.equal(JSON.parse(getSetting(LAST_RESULT_KEY)).sha, 'bbbbbbb');

        assert.equal(reportStalledUpdate({ dir, now: NOW + 60000 }), null, 'reported once');

        let clock = NOW + 3600000;
        const options = {
            manager: { list: () => [{ connected: true }] },
            bot: { isBusy: () => false },
            actions: { autoUpdate: async () => ({ started: false, refused: true, reason: 'dicoba lagi' }) },
            clock: () => clock,
            status: () => ({ available: true, latest: 'bbbbbbb', skipped: null }),
            dir,
            bootedAt: NOW - 3 * 3600000,
        };
        updateSettings({ autoUpdate: true });
        assert.match((await autoUpdateTick(options)).reason, /sudah pernah gagal.*lagi sekitar \d+ menit/);

        clock = NOW + 3 * 3600000;
        assert.match((await autoUpdateTick(options)).reason, /dicoba lagi/, 'after the wait the bot tries the same version again by itself');
    } finally {
        clearUpdateState();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('a finished update is not mistaken for a stalled one', () => {
    const dir = tempDir();

    clearUpdateState();
    try {
        setSetting(ATTEMPT_KEY, JSON.stringify({ sha: 'bbbbbbb', at: NOW - 30 * 60000 }));
        fs.writeFileSync(path.join(dir, RUNNING_NAME), JSON.stringify({ pid: 4242 }));
        fs.writeFileSync(path.join(dir, REPORTED_NAME), JSON.stringify({ ok: true, sha: LATEST, from: OLD, at: new Date(NOW - 20 * 60000).toISOString() }));

        assert.equal(reportStalledUpdate({ dir, now: NOW }), null);
        assert.equal(activity().some((row) => /gagal/.test(row.action)), false);
    } finally {
        clearUpdateState();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('a failed version is retried by itself with a growing wait, up to a day', () => {
    const failed = { ok: false, sha: LATEST, from: OLD, at: new Date(NOW).toISOString() };
    const at = (hours, failures) => decideAutoUpdate(input({ lastResult: failed, failures, now: NOW + hours * 3600000, bootedAt: NOW - 3600000 }));

    assert.equal(at(1, 1).install, false);
    assert.equal(at(2.1, 1).install, true);
    assert.equal(at(3, 2).install, false);
    assert.equal(at(4.1, 2).install, true);
    assert.equal(at(23, 9).install, false);
    assert.equal(at(24.1, 9).install, true, 'the wait never grows past a day');
});

test('a stalled update is a quiet note that says the bot keeps running, and an update that actually installed is not reported at all', () => {
    const dir = tempDir();

    clearUpdateState();
    try {
        setSetting(ATTEMPT_KEY, JSON.stringify({ sha: 'bbbbbbb', at: NOW - 30 * 60000 }));
        fs.writeFileSync(path.join(dir, RUNNING_NAME), JSON.stringify({ pid: 4242 }));
        assert.equal(reportStalledUpdate({ dir, now: NOW, installed: 'bbbbbbb' }), null, 'the version is already installed');
        assert.equal(activity().length, 0);

        setSetting(ATTEMPT_KEY, JSON.stringify({ sha: 'bbbbbbb', at: NOW - 30 * 60000 }));
        const before = latestErrorId();
        const result = reportStalledUpdate({ dir, now: NOW, installed: 'aaaaaaa' });
        assert.equal(result.stalled, true);
        assert.ok(activity().some((row) => /berhenti di tengah jalan, bot tetap berjalan/.test(row.action)));
        assert.equal(errorsSince(before).filter((row) => row.guide_level !== 'info').length, 0, 'no pop-up and no table row for a note');
        assert.equal(guideOf('pembaruan otomatis berhenti di tengah jalan, bot tetap berjalan dan akan mencoba lagi sendiri').level, 'info');
        assert.match(updateNoticeText(result), /berhenti di tengah jalan\. Bot tetap berjalan dan akan mencoba memasang lagi sendiri/);
    } finally {
        clearUpdateState();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
