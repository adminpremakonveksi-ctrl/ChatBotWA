import './setup.js';

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { logger } from '../src/logger.js';
import { config } from '../src/config.js';
import { run } from '../src/db.js';
import { quietError, resetQuietLog } from '../src/quiet-log.js';
import { loadSettings } from '../src/settings.js';

const root = fileURLToPath(new URL('../', import.meta.url));

const ALLOWED = {
    'ai-keys.js': 2,
    'auto-update.js': 1,
    'baileys-fixes.js': 1,
    'bot/chat.js': 1,
    'bot/engine.js': 1,
    'bot/media.js': 1,
    'errors.js': 1,
    'maintenance.js': 3,
    'migrations.js': 5,
    'run-state.js': 1,
    'session.js': 2,
    'settings.js': 1,
};

const SCAN = `
    const fs = require('node:fs');
    const path = require('node:path');
    const acorn = require('internal/deps/acorn/acorn/dist/acorn');
    const dir = process.argv[1];
    const walk = (node, visit) => {
        if (!node || typeof node.type !== 'string') return;
        visit(node);
        for (const key of Object.keys(node)) {
            if (key === 'loc' || key === 'start' || key === 'end') continue;
            const value = node[key];
            if (Array.isArray(value)) for (const item of value) walk(item, visit);
            else if (value && typeof value === 'object') walk(value, visit);
        }
    };
    const found = {};
    for (const rel of fs.readdirSync(dir, { recursive: true })) {
        if (!rel.endsWith('.js')) continue;
        const file = path.join(dir, rel);
        if (!fs.statSync(file).isFile()) continue;
        const ast = acorn.parse(fs.readFileSync(file, 'utf8'), { ecmaVersion: 'latest', sourceType: 'module', locations: true });
        let count = 0;
        walk(ast, (node) => {
            if (node.type === 'CatchClause' && node.body.body.length === 0) count += 1;
            if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression' && node.callee.property.name === 'catch') {
                const arg = node.arguments[0];
                if (arg && /Function/.test(arg.type) && arg.body.type === 'BlockStatement' && arg.body.body.length === 0) count += 1;
            }
        });
        if (count) found[path.relative(dir, file).split(path.sep).join('/')] = count;
    }
    process.stdout.write(JSON.stringify(found));
`;

const scan = (dir) => {
    const result = spawnSync(process.execPath, ['--expose-internals', '-e', SCAN, dir], { cwd: root, encoding: 'utf8' });

    assert.equal(result.status, 0, result.stderr);

    return JSON.parse(result.stdout);
};

test('every empty catch in src/ is found by parsing the source and is registered in D:\\tmp\\diam-diam.md', () => {
    assert.deepEqual(scan(path.join(root, 'src')), ALLOWED);
});

test('the scan finds a one-line and a two-line empty catch, which the old per-line regex missed', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatbot-catch-'));

    try {
        fs.writeFileSync(path.join(dir, 'satu-baris.js'), 'export const a = () => { try { a(); } catch {} };\n');
        fs.writeFileSync(path.join(dir, 'dua-baris.js'), 'export const b = () => {\n    try {\n        b();\n    } catch {\n    }\n};\n');
        fs.writeFileSync(path.join(dir, 'diam.js'), 'export const c = () => { try { c(); } catch { return null; } };\n');

        assert.deepEqual(scan(dir), { 'dua-baris.js': 1, 'satu-baris.js': 1 });
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('the quiet warning names the original code and the context, and repeats are counted instead of repeated', () => {
    resetQuietLog();
    const said = [];
    const sink = { warn: (first, second) => said.push([first, second]) };
    const error = Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
    const started = 1_800_000_000_000;

    assert.equal(quietError(sink, { kind: 'uji', error, message: 'berkas tidak bisa dibuka', at: started }), true);
    assert.equal(said.length, 1);
    assert.equal(said[0][0].kode, 'EBUSY');
    assert.match(said[0][0].err, /resource busy/);
    assert.equal(said[0][1], 'berkas tidak bisa dibuka');

    for (let index = 1; index <= 4; index++) {
        assert.equal(quietError(sink, { kind: 'uji', error, message: 'berkas tidak bisa dibuka', at: started + index * 1000 }), false);
    }
    assert.equal(said.length, 1, 'the same kind within ten minutes writes one line only');

    quietError(sink, { kind: 'uji', error, message: 'berkas tidak bisa dibuka', at: started + 10 * 60000 });
    assert.equal(said.length, 2);
    assert.equal(said[1][1], 'berkas tidak bisa dibuka (4 kali sejak baris terakhir)');

    quietError(sink, { kind: 'lain', error: null, message: 'tanpa error', at: started + 10 * 60000 });
    assert.equal(said.length, 3, 'a different kind is its own line');
    assert.match(said[2][0].err, /tanpa pesan/);
});

test('a swallowed failure that can affect a customer is written as one quiet warning with its raw error', () => {
    resetQuietLog();
    const said = [];
    const original = logger.warn;
    logger.warn = (first, second) => said.push([first, second]);
    try {
        const error = Object.assign(new Error('Cannot read properties of undefined'), { code: 'ERR_TEST' });
        quietError(logger, { kind: 'integritas', error, message: 'pesan uji tidak bisa diproses', detail: { sesi: 'utama' } });
        assert.equal(said.length, 1);
        assert.equal(said[0][0].quiet, true);
        assert.equal(said[0][0].kode, 'ERR_TEST');
        assert.equal(said[0][0].sesi, 'utama');
    } finally {
        logger.warn = original;
        resetQuietLog();
    }
});

test('a broken stored setting falls back to the default and says so in one quiet line', () => {
    resetQuietLog();
    const said = [];
    const original = logger.warn;
    logger.warn = (first, second) => said.push([first, second]);
    const before = config.bot.handoverHours;
    try {
        run(`INSERT INTO settings ("key", value) VALUES ('cfg:handoverHours', '{bukan json') ON CONFLICT("key") DO UPDATE SET value = excluded.value`);
        loadSettings();

        assert.equal(config.bot.handoverHours, before, 'the default value is kept');
        const line = said.find(([, message]) => /^setelan tersimpan tidak terbaca, memakai nilai bawaan: handoverHours$/.test(String(message ?? '')));
        assert.ok(line, 'the broken setting is named in one quiet line');
        assert.equal(line[0].quiet, true);
        assert.equal(line[0].kode, 'SyntaxError', 'the original code is kept');

        said.length = 0;
        loadSettings();
        assert.equal(said.length, 0, 'a repeated load inside ten minutes is counted, not written again');
    } finally {
        logger.warn = original;
        run(`DELETE FROM settings WHERE "key" = 'cfg:handoverHours'`);
        resetQuietLog();
    }
});

test('the register file lists every file with an empty catch', () => {
    const register = 'D:\\tmp\\diam-diam.md';
    if (!fs.existsSync(register)) return;
    const text = fs.readFileSync(register, 'utf8');

    for (const file of Object.keys(ALLOWED)) assert.match(text, new RegExp(file.replace('.', '\\.')));
    assert.equal(path.basename(register), 'diam-diam.md');
});
