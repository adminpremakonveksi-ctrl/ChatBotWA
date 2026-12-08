import './setup.js';

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { chatTurn } from '../src/bot/chat.js';
import { config } from '../src/config.js';
import { logger } from '../src/logger.js';
import { cleanOldLogs, dropOldLines, isBotLogFile, logLineTime } from '../src/log-retention.js';
import { dailyJobs } from '../src/maintenance.js';
import { currentSettings, updateSettings } from '../src/settings.js';


const HOUR = 3600000;
const media = { has: () => false };
const localStamp = (at) => {
    const date = new Date(at);
    const pad = (value) => String(value).padStart(2, '0');

    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
};
const pretty = (at, message) => `[${localStamp(at)}] INFO: ${message}`;
const json = (at, message) => JSON.stringify({ level: 30, time: new Date(at).getTime(), msg: message });

const withDir = (fn) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatbot-logs-'));

    try {
        return fn(dir);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
};

const collector = () => {
    const lines = [];

    return {
        lines,
        sink: { info: (first, second) => lines.push([first, second]), warn: (first, second) => lines.push([first, second]) },
        texts: () => lines.map(([, message]) => String(message ?? '')),
    };
};

test('a log line carries its own time in both the printed and the JSON format', () => {
    const at = Date.now() - 3 * HOUR;

    assert.equal(logLineTime(pretty(at, 'halo'))?.getTime(), Math.floor(at / 1000) * 1000);
    assert.equal(logLineTime(json(at, 'halo'))?.getTime(), at);
    assert.equal(logLineTime('===== 2026-12-08 11:00:00 bot dinyalakan =====')?.getFullYear(), 2026);
    assert.equal(logLineTime('    a: 1'), null, 'a continuation line has no time of its own');
    assert.equal(logLineTime(''), null);
});

test('only bot log files are on the whitelist, so the folder is never cleaned of anything else', () => {
    for (const name of ['bot.log', 'bot.old.log', 'bot.old2.log', 'bot.old3.log', 'bot.2026-12-08.log', 'bot-2026-12-08.log']) {
        assert.equal(isBotLogFile(name), true, name);
    }

    for (const name of ['chatbot.sqlite', 'bot.sqlite', 'launcher.log', 'health.log', 'catatan.txt', 'bot.log.bak', 'lainnya.old.log']) {
        assert.equal(isBotLogFile(name), false, name);
    }
});

test('lines older than the limit are dropped with their continuation lines, newer ones stay whole', () => {
    const now = Date.now();
    const text = [
        pretty(now - 72 * HOUR, 'lama sekali'),
        '    a: 1',
        pretty(now - 60 * HOUR, 'lama'),
        pretty(now - 47 * HOUR, 'masih baru'),
        '    b: 2',
        pretty(now - 1 * HOUR, 'baru'),
    ].join('\n');

    const { text: kept, dropped } = dropOldLines(text, now - 48 * HOUR);

    assert.equal(dropped, 3);
    assert.match(kept, /masih baru/);
    assert.match(kept, /b: 2/);
    assert.match(kept, /baru/);
    assert.doesNotMatch(kept, /lama sekali|lama\n|a: 1/);
    assert.ok(kept.endsWith('\n'), 'the file still ends with a line break, so the launcher redirect starts a new line');
});

test('old whole log files go, fresh ones and non-log files stay, and the line is written once', () => withDir((dir) => {
    const now = Date.now();
    const file = (name) => path.join(dir, name);
    const old = new Date(now - 72 * HOUR);
    const fresh = new Date(now - HOUR);

    fs.writeFileSync(file('bot.old.log'), pretty(now - 72 * HOUR, 'giliran lama'));
    fs.writeFileSync(file('bot.old2.log'), pretty(now - 71 * HOUR, 'giliran lama 2'));
    fs.writeFileSync(file('bot.old3.log'), pretty(now - HOUR, 'giliran baru'));
    fs.writeFileSync(file('bot.2026-12-01.log'), pretty(now - 80 * HOUR, 'tanggal lama'));
    fs.writeFileSync(file('catatan.txt'), 'jangan dihapus');
    fs.writeFileSync(file('chatbot-2026-12-01.sqlite'), 'bukan log');
    for (const name of ['bot.old.log', 'bot.old2.log', 'bot.2026-12-01.log']) fs.utimesSync(file(name), old, old);
    fs.utimesSync(file('bot.old3.log'), fresh, fresh);
    fs.utimesSync(file('catatan.txt'), old, old);
    fs.utimesSync(file('chatbot-2026-12-01.sqlite'), old, old);

    const said = collector();
    const removed = cleanOldLogs({ dir, hours: 48, now: new Date(now), log: said.sink });

    assert.equal(removed.files, 3);
    assert.equal(fs.existsSync(file('bot.old.log')), false);
    assert.equal(fs.existsSync(file('bot.old2.log')), false);
    assert.equal(fs.existsSync(file('bot.2026-12-01.log')), false);
    assert.equal(fs.existsSync(file('bot.old3.log')), true, 'a log file newer than the limit stays');
    assert.equal(fs.existsSync(file('catatan.txt')), true, 'a file that is not a bot log is never touched');
    assert.equal(fs.existsSync(file('chatbot-2026-12-01.sqlite')), true);

    const lines = said.texts().filter((text) => /log lama dibersihkan/.test(text));
    assert.equal(lines.length, 1, 'one plain line, not one per file');
    assert.match(lines[0], /^log lama dibersihkan: 3 berkas dihapus \(\d+(?:\.\d)? MB\), 0 baris dibuang, batas 48 jam$/);
}));

test('the active bot.log keeps its last two days and loses only the older lines', () => withDir((dir) => {
    const now = Date.now();
    const file = path.join(dir, 'bot.log');

    fs.writeFileSync(file, [
        pretty(now - 96 * HOUR, 'dua hari lalu'),
        '    err: kode lama',
        pretty(now - 72 * HOUR, 'tiga hari lalu'),
        pretty(now - 40 * HOUR, 'kemarin'),
        pretty(now - 2 * HOUR, 'hari ini'),
    ].join('\n'));

    const said = collector();
    const removed = cleanOldLogs({ dir, hours: 48, now: new Date(now), log: said.sink });
    const kept = fs.readFileSync(file, 'utf8');

    assert.equal(removed.files, 0, 'the active file is not deleted');
    assert.equal(removed.lines, 3);
    assert.match(kept, /kemarin/);
    assert.match(kept, /hari ini/);
    assert.doesNotMatch(kept, /dua hari lalu|tiga hari lalu|kode lama/);
    assert.match(said.texts().find((text) => /log lama dibersihkan/.test(text)), /3 baris dibuang/);
}));

test('nothing is logged when nothing was removed, and a locked file does not fall over', () => withDir((dir) => {
    const now = Date.now();
    const fresh = new Date(now - HOUR);

    fs.writeFileSync(path.join(dir, 'bot.old.log'), pretty(now - HOUR, 'baru'));
    fs.writeFileSync(path.join(dir, 'bot.log'), pretty(now - HOUR, 'baru juga'));
    fs.utimesSync(path.join(dir, 'bot.old.log'), fresh, fresh);

    const quiet = collector();
    const removed = cleanOldLogs({ dir, hours: 48, now: new Date(now), log: quiet.sink });

    assert.deepEqual(removed, { files: 0, bytes: 0, lines: 0, failed: 0 });
    assert.deepEqual(quiet.texts(), [], 'a clean run writes nothing at all');

    const blocked = path.join(dir, 'bot.old2.log');
    fs.writeFileSync(blocked, pretty(now - 96 * HOUR, 'lama dan terkunci'));
    const old = new Date(now - 96 * HOUR);
    fs.utimesSync(blocked, old, old);
    fs.chmodSync(blocked, 0o444);

    const said = collector();
    const originalRm = fs.rmSync;
    fs.rmSync = (target, options) => {
        if (String(target) === blocked) throw Object.assign(new Error('EBUSY: file is locked'), { code: 'EBUSY' });

        return originalRm(target, options);
    };
    try {
        const result = cleanOldLogs({ dir, hours: 48, now: new Date(now), log: said.sink });
        assert.equal(result.failed, 1);
        assert.equal(result.files, 0);
        assert.match(said.texts().join('\n'), /gagal membersihkan log lama: bot\.old2\.log \(EBUSY\)/);
    } finally {
        fs.rmSync = originalRm;
        fs.chmodSync(blocked, 0o666);
    }
}));

test('the limit comes from the setting and applies without a restart', () => {
    const before = config.maintenance.logRetentionHours;

    try {
        assert.equal(currentSettings().logRetentionHours, 48);
        assert.equal(updateSettings({ logRetentionHours: '24' }).logRetentionHours, 24);
        assert.equal(config.maintenance.logRetentionHours, 24, 'the running config follows the saved setting');
        assert.throws(() => updateSettings({ logRetentionHours: '6' }), /12-720/);
        assert.throws(() => updateSettings({ logRetentionHours: '721' }), /12-720/);

        withDir((dir) => {
            const now = Date.now();
            const file = path.join(dir, 'bot.log');
            fs.writeFileSync(file, [pretty(now - 30 * HOUR, 'tiga puluh jam'), pretty(now - 2 * HOUR, 'baru')].join('\n'));

            cleanOldLogs({ dir, now: new Date(now), log: collector().sink });

            assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /tiga puluh jam/);
        });
    } finally {
        updateSettings({ logRetentionHours: String(before) });
    }
});

test('the retention job is part of the daily jobs, so boot catches up a missed day', () => {
    const jobs = dailyJobs({ manager: {}, bot: {} });
    const job = jobs.find((item) => item.name === 'logs');

    assert.ok(job, 'the daily log job exists');
    assert.equal(job.at(), '00:00', 'it also runs at the date change');
    assert.equal(jobs.filter((item) => item.name === 'logs').length, 1);
});

test('the size fence stays: the launcher still rotates at 20 MB and keeps three old files', { skip: process.platform !== 'win32' }, () => {
    const launcher = fs.readFileSync(new URL('../scripts/launcher.ps1', import.meta.url), 'utf8');

    assert.match(launcher, /Length -gt 20MB/);
    assert.match(launcher, /@\('bot\.old\.log', 'bot\.old2\.log', 'bot\.old3\.log'\)/);
});

test('the dashboard offers the retention hours and warns that older logs are gone', () => {
    const page = fs.readFileSync(new URL('../src/console.html', import.meta.url), 'utf8');

    assert.match(page, /name="logRetentionHours"/);
    assert.match(page, /'detailWaitDays', 'logRetentionHours'/);
    assert.match(page, /kirim log ke developer paling lambat 2 hari/i);
});

test('the AI-failure line never says the bot went silent when another reply of that turn is sent', async () => {
    const said = [];
    const originalError = logger.error;
    logger.error = (first, second) => said.push(String(second ?? first));

    try {
        config.ollama.apiKey = 'test-key-1234567890';
        const failed = await chatTurn(
            { step: 'chat' },
            { text: 'bahan kaos apa saja?', who: 'retention-test' },
            { media, ask: async () => { throw new Error('Ollama 503: busy'); } },
        );
        assert.deepEqual(failed.actions, []);
        assert.ok(said.includes('AI gagal membalas: bot diam untuk pesan ini'), 'a turn with nothing else queued says it stayed silent');

        said.length = 0;
        const first = await chatTurn(
            { step: 'new' },
            { text: 'halo kak mau bikin kaos 50 pcs', who: 'retention-test' },
            { media, ask: async () => { throw new Error('Ollama 503: busy'); } },
        );
        assert.deepEqual(first.actions.map((action) => action.type), ['text'], 'the identity greeting is still queued');
        assert.ok(said.includes('AI gagal membalas: balasan lain pada giliran ini tetap dikirim'), 'the line matches what happened');
        assert.ok(!said.includes('AI gagal membalas: bot diam untuk pesan ini'));
    } finally {
        logger.error = originalError;
        config.ollama.apiKey = '';
    }
});

test('rewriting bot.log in place keeps the launcher redirect writing whole lines (Windows holds it open)', { skip: process.platform !== 'win32' }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'log-rewrite-'));
    const file = path.join(dir, 'bot.log');
    const now = Date.now();
    let writer = null;

    try {
        fs.writeFileSync(file, [pretty(now - 96 * HOUR, 'baris lama'), pretty(now - HOUR, 'baris baru')].join('\r\n') + '\r\n');
        writer = spawn('cmd.exe', ['/c', `for /l %i in (1,1,6) do @(echo ping-%i >>"${file}" & ping -n 2 127.0.0.1 >nul)`], { windowsHide: true, stdio: 'ignore', windowsVerbatimArguments: true });
        const waitFor = async (condition, label) => {
            for (let attempt = 0; attempt < 80 && !condition(); attempt++) await new Promise((resolve) => setTimeout(resolve, 250));
            assert.ok(condition(), label);
        };
        await waitFor(() => /ping-\d/.test(fs.readFileSync(file, 'utf8')), 'the launcher redirect starts writing');

        const removed = cleanOldLogs({ dir, hours: 48, now: new Date(now), log: collector().sink });
        assert.equal(removed.lines, 1);
        const afterRewrite = fs.readFileSync(file, 'utf8');
        const pingsAfterRewrite = (afterRewrite.match(/ping-\d/g) ?? []).length;

        await waitFor(() => (fs.readFileSync(file, 'utf8').match(/ping-\d/g) ?? []).length > pingsAfterRewrite, 'the launcher redirect keeps writing after the rewrite');

        const kept = fs.readFileSync(file, 'utf8');
        assert.ok(kept.length > afterRewrite.length, 'the launcher redirect keeps writing after the rewrite');
        assert.match(kept, /baris baru/, 'the kept line survives the rewrite');
        assert.doesNotMatch(kept, /baris lama/);
        const pings = kept.split(/\r?\n/).filter((line) => /ping-\d/.test(line));
        for (const line of pings) assert.match(line.trim(), /^ping-\d+$/, `a line is written whole: ${JSON.stringify(line)}`);
    } finally {
        writer?.kill();
        await new Promise((resolve) => setTimeout(resolve, 500));
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
});
