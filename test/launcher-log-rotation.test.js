import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const launcher = fs.readFileSync(new URL('../scripts/launcher.ps1', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

const rotationBlock = () => {
    const start = launcher.indexOf('if ((Test-Path $logFile) -and (Get-Item $logFile).Length -gt 20MB) {');
    assert.ok(start > 0, 'the rotation block exists');
    const end = launcher.indexOf('\n            }\n', start);

    return launcher.slice(start, end + '\n            }'.length);
};

const rotate = (dir) => execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `$logDir = '${dir}'; $logFile = Join-Path $logDir 'bot.log'; ${rotationBlock()}`], { windowsHide: true });

test('the launcher keeps the three previous log files, so a long investigation is not lost at the next rotation', { skip: process.platform !== 'win32' }, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'log-rotation-'));
    const file = (name) => path.join(dir, name);
    try {
        fs.writeFileSync(file('bot.log'), Buffer.alloc(21 * 1024 * 1024, 65));
        fs.writeFileSync(file('bot.old.log'), 'one');
        fs.writeFileSync(file('bot.old2.log'), 'two');
        fs.writeFileSync(file('bot.old3.log'), 'three');
        rotate(dir);
        assert.equal(fs.existsSync(file('bot.log')), false, 'the next start opens a fresh file');
        assert.equal(fs.statSync(file('bot.old.log')).size, 21 * 1024 * 1024);
        assert.equal(fs.readFileSync(file('bot.old2.log'), 'utf8'), 'one');
        assert.equal(fs.readFileSync(file('bot.old3.log'), 'utf8'), 'two', 'only the oldest is dropped');

        fs.writeFileSync(file('bot.log'), 'small');
        rotate(dir);
        assert.equal(fs.readFileSync(file('bot.log'), 'utf8'), 'small', 'a log under 20 MB is left alone');
        assert.equal(fs.readFileSync(file('bot.old2.log'), 'utf8'), 'one');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('rotation also works when only some of the older files exist yet', { skip: process.platform !== 'win32' }, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'log-rotation-'));
    const file = (name) => path.join(dir, name);
    try {
        fs.writeFileSync(file('bot.log'), Buffer.alloc(21 * 1024 * 1024, 66));
        rotate(dir);
        assert.equal(fs.existsSync(file('bot.old.log')), true);
        assert.equal(fs.existsSync(file('bot.old2.log')), false);

        fs.writeFileSync(file('bot.log'), Buffer.alloc(21 * 1024 * 1024, 67));
        rotate(dir);
        assert.equal(fs.readFileSync(file('bot.old2.log')).length, 21 * 1024 * 1024);
        assert.equal(fs.readFileSync(file('bot.old2.log'))[0], 66);
        assert.equal(fs.readFileSync(file('bot.old.log'))[0], 67);
        assert.equal(fs.existsSync(file('bot.old3.log')), false);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
