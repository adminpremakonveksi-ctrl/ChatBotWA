import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { recordActivity } from './activity.js';
import { queueUpdateNotice } from './alerts.js';
import { config, root } from './config.js';
import { getSetting, setSetting } from './db.js';
import { logger } from './logger.js';
import { updateStatus } from './update-check.js';

const log = logger.child({ part: 'pembaruan' });

export const RESULT_NAME = 'pembaruan-hasil.json';
export const REPORTED_NAME = 'pembaruan-hasil.dilaporkan.json';
export const BROKEN_NAME = 'pembaruan-hasil.rusak.json';
export const MARKER_NAME = 'pembaruan-mulai.json';
export const RUNNING_NAME = 'pembaruan-jalan.json';
export const REFUSED_NAME = 'pembaruan-ditolak.json';
export const ATTEMPT_KEY = 'update:last_attempt';
export const LAST_RESULT_KEY = 'update:last_result';

export const dataDir = path.join(root, 'data');

const FIRST_CHECK_MS = 2 * 60000;
const EVERY_MS = 5 * 60000;
const MIN_BOOT_MS = 5 * 60000;
const MIN_ATTEMPT_MS = 60 * 60000;
const QUIET_MS = 15 * 60000;
const STALLED_AFTER_MS = 10 * 60000;
const RETRY_BASE_MS = 2 * 3600000;
const RETRY_MAX_MS = 24 * 3600000;
export const FAILURES_KEY = 'update:failures';
const START_TIMEOUT_MS = 15 * 1000;
export const MARKER_WAIT_MS = 6 * 60 * 1000;
const MARKER_NAMES = [MARKER_NAME, RUNNING_NAME, REFUSED_NAME];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const SKIP_REASON = {
    git: 'salinan developer',
    versi: 'versi terpasang belum tercatat',
    repo: 'alamat repo belum diatur',
};

const sha7 = (sha) => String(sha ?? '').slice(0, 7);

const moment = (value) => {
    if (!value) return null;
    const text = String(value).trim();
    const zoned = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(text);
    const time = Date.parse(zoned ? text : `${text.replace(' ', 'T')}Z`);

    return Number.isNaN(time) ? null : time;
};

export const defaultPowershellPath = () =>
    path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

export function startUpdater({ launcherPath, powershellPath = defaultPowershellPath(), spawnImpl = spawnSync, timeoutMs = START_TIMEOUT_MS } = {}) {
    if (!launcherPath) return { ok: false, reason: 'berkas launcher tidak ditemukan' };

    const quote = (value) => String(value ?? '').replace(/'/g, "''");
    const launcherArgs = `-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "${launcherPath}" -Action autoupdate -NoPause`;
    const command = `Start-Process -FilePath '${quote(powershellPath)}' -ArgumentList '${quote(launcherArgs)}' -WindowStyle Hidden`;

    try {
        const result = spawnImpl(powershellPath, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', command], { stdio: 'ignore', windowsHide: true, timeout: timeoutMs });
        if (result?.error) return { ok: false, reason: result.error.message };
        if (result?.signal) return { ok: false, reason: 'powershell terlalu lama menjawab' };

        return result?.status === 0 ? { ok: true, status: 0 } : { ok: false, status: result?.status ?? null, reason: `powershell keluar dengan kode ${result?.status ?? '?'}` };
    } catch (error) {
        return { ok: false, reason: error.message };
    }
}

const readJson = (file) => {
    try {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));

        return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
        return null;
    }
};

export const readStartMarker = (dir = dataDir) => readJson(path.join(dir, MARKER_NAME));
export const readRunningMarker = (dir = dataDir) => readJson(path.join(dir, RUNNING_NAME));
export const readRefusedMarker = (dir = dataDir) => readJson(path.join(dir, REFUSED_NAME));

export const clearUpdateMarkers = (dir = dataDir) => {
    for (const name of MARKER_NAMES) {
        try {
            fs.rmSync(path.join(dir, name), { force: true });
        } catch {
        }
    }
};

export async function waitForUpdateStart({ dir = dataDir, timeoutMs = MARKER_WAIT_MS, wait = sleep, now = Date.now } = {}) {
    const deadline = now() + timeoutMs;
    let sawStart = false;

    while (true) {
        if (readRunningMarker(dir)) return { started: true };

        const refused = readRefusedMarker(dir);
        if (refused) return { started: false, refused: true, reason: String(refused.reason ?? '') || 'pembaruan otomatis dilewati' };

        if (readStartMarker(dir)) sawStart = true;
        if (now() >= deadline) {
            return { started: false, reason: sawStart ? 'program pembaruan berhenti sebelum memasang' : 'program pembaruan tidak menjawab' };
        }

        await wait(Math.max(10, Math.min(250, deadline - now())));
    }
}

export async function beginUpdate({ dir = dataDir, launcherPath, powershellPath, start, timeoutMs = MARKER_WAIT_MS, wait, now } = {}) {
    clearUpdateMarkers(dir);

    let outcome;
    try {
        outcome = (start ?? (() => startUpdater({ launcherPath, powershellPath })))();
    } catch (error) {
        outcome = { ok: false, reason: error.message };
    }

    const result = await waitForUpdateStart({ dir, timeoutMs, wait, now });
    if (result.started || result.refused) return result;

    return { started: false, reason: outcome?.ok === false && outcome.reason ? outcome.reason : result.reason };
}

export function decideAutoUpdate({
    enabled = false,
    update = {},
    lastResult = null,
    connected = false,
    busy = false,
    lastIncomingAt = null,
    now = Date.now(),
    bootedAt = now,
    lastAttemptAt = null,
    failures = 1,
} = {}) {
    if (!enabled) return { install: false, reason: 'pembaruan otomatis mati' };

    if (update.skipped || !update.available) {
        return { install: false, reason: SKIP_REASON[update.skipped] ?? (update.error ? 'versi terbaru belum bisa dicek' : 'sudah versi terbaru') };
    }

    const latest = sha7(update.latest);
    if (lastResult?.ok === false && String(lastResult.sha ?? '').startsWith(latest)) {
        const failedAt = moment(lastResult.at);
        const wait = Math.min(RETRY_BASE_MS * 2 ** Math.max(0, failures - 1), RETRY_MAX_MS);
        if (failedAt === null || now - failedAt < wait) {
            const minutes = failedAt === null ? null : Math.ceil((wait - (now - failedAt)) / 60000);

            return { install: false, reason: `versi ${latest} sudah pernah gagal di sini${minutes === null ? '' : `, dicoba lagi sekitar ${minutes} menit lagi`}` };
        }
    }

    if (now - bootedAt < MIN_BOOT_MS) return { install: false, reason: 'bot baru saja menyala' };
    if (lastAttemptAt && now - lastAttemptAt < MIN_ATTEMPT_MS) return { install: false, reason: 'baru mencoba belum lama ini' };
    if (!connected) return { install: true, reason: 'bot tidak tersambung' };
    if (busy) return { install: false, reason: 'bot sedang sibuk' };

    const incoming = moment(lastIncomingAt);
    if (incoming && now - incoming < QUIET_MS) return { install: false, reason: 'ada pesan pelanggan baru' };

    return { install: true, reason: 'bot sepi' };
}

export function readUpdateResult(dir = dataDir) {
    return readJson(path.join(dir, RESULT_NAME)) ?? readJson(path.join(dir, REPORTED_NAME));
}

const rememberedResult = () => {
    try {
        const parsed = JSON.parse(getSetting(LAST_RESULT_KEY) || 'null');

        return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
        return null;
    }
};

export function lastUpdateResult(dir = dataDir) {
    const result = readUpdateResult(dir) ?? rememberedResult();
    if (!result) return null;

    const time = moment(result.at);

    return { sha: sha7(result.sha), from: sha7(result.from), time: time ? new Date(time).toISOString().slice(0, 19).replace('T', ' ') : null, ok: result.ok !== false };
}

const lastAttempt = () => {
    try {
        return JSON.parse(getSetting(ATTEMPT_KEY) || 'null');
    } catch {
        return null;
    }
};

const moveReport = (from, to, io = fs) => {
    try {
        io.rmSync(to, { force: true });
        io.renameSync(from, to);

        return true;
    } catch (error) {
        try {
            io.rmSync(from, { force: true });
            log.info({ err: error.message }, 'laporan pembaruan otomatis tidak bisa dipindahkan, dibuang');

            return false;
        } catch (second) {
            log.warn({ quiet: true, err: second.message }, 'laporan pembaruan otomatis tidak bisa dipindahkan atau dibuang');

            return false;
        }
    }
};

const reportMissedStart = ({ dir = dataDir } = {}) => {
    const attempt = lastAttempt();
    if (!attempt?.at || attempt.reported) return null;
    if (readStartMarker(dir) || readRunningMarker(dir) || readRefusedMarker(dir)) return null;

    setSetting(ATTEMPT_KEY, JSON.stringify({ ...attempt, reported: true }));
    recordActivity({ source: 'pembaruan', action: 'Pembaruan otomatis tidak bisa dimulai, bot tetap berjalan', detail: attempt.sha ? `versi ${sha7(attempt.sha)}` : null });
    log.warn({ sha: sha7(attempt.sha) || null }, 'pembaruan otomatis tidak bisa dimulai, bot tetap berjalan');

    return attempt;
};

const failureCount = (sha) => {
    try {
        const saved = JSON.parse(getSetting(FAILURES_KEY) || 'null');

        return saved && saved.sha === sha ? Number(saved.count) || 0 : 0;
    } catch {
        return 0;
    }
};

const countFailure = (result) => {
    const sha = sha7(result.sha);
    if (!sha) return;
    setSetting(FAILURES_KEY, JSON.stringify({ sha, count: result.ok === false ? failureCount(sha) + 1 : 0 }));
};

export function reportUpdateResult({ dir = dataDir, io = fs } = {}) {
    const file = path.join(dir, RESULT_NAME);
    let text;

    try {
        text = io.readFileSync(file, 'utf8');
    } catch {
        reportMissedStart({ dir });

        return null;
    }

    let result;
    try {
        result = JSON.parse(text.replace(/^\uFEFF/, ''));
    } catch {
        result = null;
    }

    if (!result || typeof result !== 'object') {
        log.info({ file: RESULT_NAME }, 'laporan pembaruan otomatis tidak bisa dibaca');
        moveReport(file, path.join(dir, BROKEN_NAME), io);

        return null;
    }

    const sha = sha7(result.sha);
    const from = sha7(result.from);

    setSetting(LAST_RESULT_KEY, JSON.stringify(result));
    countFailure(result);
    queueUpdateNotice(result);

    if (result.ok === false && result.stalled) {
        recordActivity({ source: 'pembaruan', action: `Pembaruan otomatis ke versi ${sha} berhenti di tengah jalan, bot tetap berjalan`, detail: result.reason ?? null });
        log.info({ sha, reason: result.reason ?? null }, 'pembaruan otomatis berhenti di tengah jalan, bot tetap berjalan dan akan mencoba lagi sendiri');
    } else if (result.ok === false) {
        recordActivity({
            source: 'pembaruan',
            action: `Pembaruan otomatis ke versi ${sha} gagal, bot kembali ke versi sebelumnya`,
            detail: `${from ? `versi lama ${from}` : 'versi lama'}${result.reason ? `: ${result.reason}` : ''}`,
        });
        log.warn({ sha, from, rolledBack: result.rolledBack !== false, reason: result.reason ?? null }, 'pembaruan otomatis gagal, bot kembali ke versi sebelumnya');
    } else {
        recordActivity({ source: 'pembaruan', action: `Bot diperbarui otomatis ke versi ${sha}`, detail: from ? `dari versi ${from}` : null });
        log.info({ sha, from }, 'bot diperbarui otomatis');
    }

    moveReport(file, path.join(dir, REPORTED_NAME), io);

    return result;
}

const updaterNote = () => {
    try {
        const lines = fs.readFileSync(path.join(root, 'logs', 'pembaruan.log'), 'utf8').trim().split(/\r?\n/);

        return lines.slice(-6).join(' | ').slice(0, 1200);
    } catch {
        return null;
    }
};

export function reportStalledUpdate({ dir = dataDir, now = Date.now(), installed = null } = {}) {
    const attempt = lastAttempt();
    if (!attempt?.at || attempt.stalled) return null;
    if (installed && attempt.sha && sha7(attempt.sha) === sha7(installed)) {
        setSetting(ATTEMPT_KEY, JSON.stringify({ ...attempt, stalled: true }));

        return null;
    }
    if (now - attempt.at < STALLED_AFTER_MS) return null;
    if (!readRunningMarker(dir)) return null;
    if (fs.existsSync(path.join(dir, RESULT_NAME))) return null;

    const reported = readJson(path.join(dir, REPORTED_NAME));
    const remembered = rememberedResult();
    const answered = [reported, remembered].some((result) => result && Date.parse(result.at) >= attempt.at - 60000);
    if (answered) return null;

    setSetting(ATTEMPT_KEY, JSON.stringify({ ...attempt, stalled: true }));

    const result = {
        ok: false,
        sha: attempt.sha ?? null,
        from: null,
        at: new Date(now).toISOString(),
        reason: `pembaruan berhenti di tengah jalan tanpa laporan; program pembaruan tidak sempat menulis sebabnya${updaterNote() ? `. Baris terakhir catatannya: ${updaterNote()}` : ', dan tidak ada catatan logs\\pembaruan.log'}`,
        rolledBack: false,
        stalled: true,
    };

    try {
        fs.writeFileSync(path.join(dir, RESULT_NAME), JSON.stringify(result));
    } catch (error) {
        log.warn({ quiet: true, err: error.message }, 'laporan pembaruan yang berhenti tidak bisa ditulis');

        return null;
    }

    return reportUpdateResult({ dir });
}

export async function autoUpdateTick({ manager, bot, actions, clock = Date.now, status = updateStatus, dir = dataDir, bootedAt = Date.now() - process.uptime() * 1000 }) {
    try {
        const update = status();
        reportStalledUpdate({ dir, now: clock(), installed: update.installed ?? null });
        const decision = decideAutoUpdate({
            enabled: config.update.auto,
            update,
            lastResult: readUpdateResult(dir) ?? rememberedResult(),
            connected: manager.list().some((session) => session.connected),
            busy: bot.isBusy(),
            lastIncomingAt: getSetting('incoming:last_at'),
            now: clock(),
            bootedAt,
            lastAttemptAt: lastAttempt()?.at ?? null,
            failures: Math.max(1, failureCount(sha7(update.latest))),
        });

        if (!decision.install) return decision;

        const sha = sha7(update.latest);

        setSetting(ATTEMPT_KEY, JSON.stringify({ sha, at: clock() }));
        recordActivity({ source: 'pembaruan', action: `Memasang pembaruan otomatis ke versi ${sha}`, detail: decision.reason });
        log.info({ sha, alasan: decision.reason }, 'memasang pembaruan otomatis');

        const outcome = await actions.autoUpdate();
        if (outcome?.started === false) {
            if (outcome.skip) return { install: false, reason: outcome.reason ?? 'pembaruan otomatis dilewati' };

            if (outcome.refused) {
                recordActivity({ source: 'pembaruan', action: 'Pembaruan otomatis dilewati', detail: outcome.reason ?? null });
                log.info({ reason: outcome.reason ?? null }, 'pembaruan otomatis dilewati, bot tetap berjalan');

                return { install: false, reason: outcome.reason ?? 'pembaruan otomatis dilewati' };
            }

            recordActivity({ source: 'pembaruan', action: 'Pembaruan otomatis tidak bisa dimulai, bot tetap berjalan', detail: outcome.reason ?? null });
            log.info({ reason: outcome.reason ?? null }, 'pembaruan otomatis tidak bisa dimulai, bot tetap berjalan');

            return { install: false, reason: 'pembaruan tidak bisa dimulai' };
        }

        return decision;
    } catch (error) {
        log.info({ err: error.message }, 'pembaruan otomatis ditunda, dicoba lagi nanti');

        return { install: false, reason: 'pembaruan belum bisa diperiksa' };
    }
}

export function startAutoUpdate(options) {
    const bootedAt = options.bootedAt ?? Date.now() - process.uptime() * 1000;
    const run = () => autoUpdateTick({ ...options, bootedAt });
    const first = setTimeout(run, FIRST_CHECK_MS);
    const timer = setInterval(run, EVERY_MS);

    first.unref();
    timer.unref();

    return () => {
        clearTimeout(first);
        clearInterval(timer);
    };
}
