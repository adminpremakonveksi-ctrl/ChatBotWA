import './setup.js';

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { z } from 'zod';

import { pickKey, resetKeyStates } from '../src/ai-keys.js';
import { aiSettings, updateAiSettings } from '../src/ai-settings.js';
import { ollamaJson } from '../src/bot/classify-ollama.js';
import { config } from '../src/config.js';
import { guideOf } from '../src/errors.js';
import { listHealed } from '../src/heal-log.js';
import { applyLocalAiMarker, isLocalHost } from '../src/local-ai.js';
import { startupChecks } from '../src/startup-check.js';

const HOST = 'http://127.0.0.1:11434';
const SCRIPT = path.resolve('scripts/local-ai.ps1');
const WINDOWS = process.platform === 'win32';
const made = [];
const folder = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'localai-'));
    made.push(dir);

    return dir;
};
const schema = z.object({ ok: z.boolean() });
const answered = async () => ({ ok: true, status: 200, json: async () => ({ message: { content: '{"ok":true}' } }) });

const marker = (dir, value, bom = false) => {
    const file = path.join(dir, 'local-ai.json');
    fs.writeFileSync(file, (bom ? '\uFEFF' : '') + JSON.stringify(value));

    return file;
};

const reset = () => {
    updateAiSettings({ host: '', model: '', key: '', key2: '', key3: '', key4: '', timeoutSeconds: 60 });
    resetKeyStates();
};

const ps = (code, env = '') => spawnSync(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(`$ErrorActionPreference='Stop'; ${env} . '${SCRIPT}' -DefineOnly; ${code}`, 'utf16le').toString('base64')],
    { encoding: 'utf8', timeout: 30000, windowsHide: true },
);

test.afterEach(reset);

after(() => {
    for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

test('only an address on this PC counts as local', () => {
    for (const host of ['http://localhost:11434', 'http://127.0.0.1:11434', 'http://127.0.0.1', 'http://[::1]:11434', 'https://localhost']) assert.equal(isLocalHost(host), true, host);
    for (const host of ['https://ollama.com', 'http://192.168.1.5:11434', 'http://localhost.evil.com', 'http://127.0.0.1.evil.com:11434', '', undefined]) assert.equal(isLocalHost(host), false, String(host));
});

test('the update marker switches the bot to the local model once, with a longer wait, and is consumed', async () => {
    reset();
    const dir = folder();
    const file = marker(dir, { host: HOST, model: 'llama3.2:3b', timeoutSeconds: 180, at: '2026-11-15T20:00:00' });

    const applied = await applyLocalAiMarker(file);

    assert.deepEqual(applied, { host: HOST, model: 'llama3.2:3b' });
    assert.equal(config.ollama.host, HOST);
    assert.equal(config.ollama.model, 'llama3.2:3b');
    assert.equal(config.ollama.timeoutMs, 180000);
    assert.equal(aiSettings().local, true);
    assert.equal(fs.existsSync(file), false, 'the marker is consumed');
    assert.ok(fs.existsSync(path.join(dir, 'local-ai.applied.json')));
    assert.ok(listHealed(1).some((h) => /AI lokal dari update dipakai bot: llama3\.2:3b/.test(h.action)));
    assert.equal(await applyLocalAiMarker(file), null, 'a second start does not apply it again');
});

test('a marker written by Windows PowerShell with a BOM is still read', async () => {
    reset();

    assert.ok(await applyLocalAiMarker(marker(folder(), { host: 'http://localhost:11434', model: 'llama3.2:3b', timeoutSeconds: 180 }, true)));
});

test('a marker that points anywhere but this PC, names a strange model, or is broken is ignored and changes nothing', async () => {
    reset();
    const before = config.ollama.host;

    assert.equal(await applyLocalAiMarker(marker(folder(), { host: 'https://evil.example.com', model: 'llama3.2:3b' })), null);
    assert.equal(await applyLocalAiMarker(marker(folder(), { host: HOST, model: 'x; rm -rf /' })), null);
    const broken = path.join(folder(), 'local-ai.json');
    fs.writeFileSync(broken, '{ not json');
    assert.equal(await applyLocalAiMarker(broken), null);
    assert.equal(await applyLocalAiMarker(path.join(folder(), 'missing.json')), null);
    assert.equal(config.ollama.host, before);
});

test('the wait is never shortened by the marker', async () => {
    reset();
    updateAiSettings({ timeoutSeconds: 180 });
    await applyLocalAiMarker(marker(folder(), { host: HOST, model: 'llama3.2:3b', timeoutSeconds: 120 }));

    assert.equal(config.ollama.timeoutMs, 180000);
});

test('with a local address the cloud keys are not used: no Authorization header, no rotation, model kept in memory', async () => {
    reset();
    updateAiSettings({ key: 'cloud-key-0000000001', key2: 'cloud-key-0000000002', host: HOST, model: 'llama3.2:3b' });
    const seen = [];
    const fetchImpl = async (url, options) => {
        seen.push({ url, headers: options.headers, body: JSON.parse(options.body) });

        return answered();
    };

    const result = await ollamaJson({ system: 'x', user: 'y', schema }, { fetchImpl });

    assert.deepEqual(result.answer, { ok: true });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].url, `${HOST}/api/chat`);
    assert.equal(seen[0].headers.Authorization, undefined);
    assert.equal(seen[0].body.keep_alive, '30m');
    assert.equal(seen[0].body.model, 'llama3.2:3b');
    assert.deepEqual(pickKey(), { slot: 0, key: '' });
});

test('the cloud request does not carry keep_alive', async () => {
    reset();
    updateAiSettings({ key: 'cloud-key-0000000001' });
    let body;
    await ollamaJson({ system: 'x', user: 'y', schema }, { fetchImpl: async (url, options) => { body = JSON.parse(options.body); return answered(); } });

    assert.equal(body.keep_alive, undefined);
});

test('a local Ollama that is not running gives a plain, retryable error with its own guide', async () => {
    reset();
    updateAiSettings({ host: HOST });
    const refused = async () => { throw Object.assign(new Error('fetch failed'), { name: 'TypeError' }); };

    await assert.rejects(
        ollamaJson({ system: 'x', user: 'y', schema }, { fetchImpl: refused }),
        (error) => /Ollama lokal tidak menjawab \(http:\/\/127\.0\.0\.1:11434\): fetch failed/.test(error.message),
    );

    const guide = guideOf('Ollama lokal tidak menjawab (http://127.0.0.1:11434): fetch failed');
    assert.equal(guide.level, 'tindak');
    assert.match(guide.todo, /Update ChatBot Prema/);
});

test('"Siap mulai" understands the local AI: running, model missing, not running', async () => {
    reset();
    const mode = config.bot.mode;
    config.bot.mode = 'ai';
    after(() => { config.bot.mode = mode; });
    updateAiSettings({ host: HOST, model: 'llama3.2:3b' });
    const tags = (names) => async () => ({ ok: true, status: 200, json: async () => ({ models: names.map((name) => ({ name })) }) });
    const aiCheck = async (fetchImpl) => (await startupChecks({ fresh: true, fetchImpl })).checks.find((c) => c.key === 'ai');

    await ollamaJson({ system: 'x', user: 'y', schema }, { fetchImpl: answered });
    const good = await aiCheck(tags(['llama3.2:3b']));
    assert.equal(good.ok, true);
    assert.match(good.detail, /AI lokal \(gratis\)/);

    const noModel = await aiCheck(tags(['gemma3:4b']));
    assert.equal(noModel.ok, false);
    assert.match(noModel.detail, /model llama3\.2:3b belum diunduh/);
    assert.match(noModel.fix, /Update ChatBot Prema/);

    const down = await aiCheck(async () => { throw new Error('fetch failed'); });
    assert.equal(down.ok, false);
    assert.match(down.detail, /AI lokal tidak jalan/);
    assert.match(down.fix, /Update ChatBot Prema/);
});

test('the setup script plans only what is missing', { skip: !WINDOWS }, () => {
    const out = ps([
        "'fresh: ' + ((Get-LocalAiPlan -ExeFound $false -ApiUp $false -ModelReady $false) -join ',')",
        "'noserver: ' + ((Get-LocalAiPlan -ExeFound $true -ApiUp $false -ModelReady $false) -join ',')",
        "'nomodel: ' + ((Get-LocalAiPlan -ExeFound $true -ApiUp $true -ModelReady $false) -join ',')",
        "'ready: ' + ((Get-LocalAiPlan -ExeFound $true -ApiUp $true -ModelReady $true) -join ',')",
    ].join('; '));

    assert.equal(out.status, 0, out.stderr);
    assert.match(out.stdout, /fresh: cek,unduh,verifikasi,pasang,jalankan,model,uji,boot,atur/);
    assert.match(out.stdout, /noserver: cek,jalankan,model,uji,boot,atur/);
    assert.match(out.stdout, /nomodel: cek,model,uji,boot,atur/);
    assert.match(out.stdout, /ready: cek,uji,boot,atur/);
});

test('the setup script recognises the model by name, with or without :latest', { skip: !WINDOWS }, () => {
    const out = ps([
        "$tags = [pscustomobject]@{ models = @([pscustomobject]@{ name = 'llama3.2:3b' }, [pscustomobject]@{ name = 'gemma3:latest' }) }",
        "'exact: ' + (Test-ModelReady $tags 'llama3.2:3b')",
        "'latest: ' + (Test-ModelReady $tags 'gemma3')",
        "'other: ' + (Test-ModelReady $tags 'llama3.2:1b')",
        "'none: ' + (Test-ModelReady $null 'llama3.2:3b')",
    ].join('; '));

    assert.equal(out.status, 0, out.stderr);
    assert.match(out.stdout, /exact: True/);
    assert.match(out.stdout, /latest: True/);
    assert.match(out.stdout, /other: False/);
    assert.match(out.stdout, /none: False/);
});

test('the setup script finds an installed Ollama in the per-user folder', { skip: !WINDOWS }, () => {
    const home = folder();
    const exeDir = path.join(home, 'Programs', 'Ollama');
    fs.mkdirSync(exeDir, { recursive: true });
    fs.writeFileSync(path.join(exeDir, 'ollama.exe'), 'x');

    const found = ps('Get-OllamaExe', `$env:LOCALAPPDATA='${home}';`);

    assert.equal(found.stdout.trim(), path.join(exeDir, 'ollama.exe'));
});

test('an installer without a valid Ollama signature is refused', { skip: !WINDOWS }, () => {
    const file = path.join(folder(), 'OllamaSetup.exe');
    fs.writeFileSync(file, 'MZ not a signed installer');

    const out = ps(`'signed: ' + (Test-InstallerSignature '${file}'); 'missing: ' + (Test-InstallerSignature 'C:/no/such/file.exe')`);

    assert.equal(out.status, 0, out.stderr);
    assert.match(out.stdout, /signed: False/);
    assert.match(out.stdout, /missing: False/);
});

test('the marker the script writes has no BOM and is exactly what the bot reads', { skip: !WINDOWS }, async () => {
    reset();
    const dir = folder();
    const out = ps(`$script:LocalAi.DataDir = '${dir}'; $null = Write-LocalAiMarker 'llama3.2:3b' 180`);
    assert.equal(out.status, 0, out.stderr);

    const file = path.join(dir, 'local-ai.json');
    assert.notDeepEqual([...fs.readFileSync(file).subarray(0, 3)], [0xef, 0xbb, 0xbf], 'no BOM');
    assert.deepEqual(await applyLocalAiMarker(file), { host: HOST, model: 'llama3.2:3b' });
});

test('the setup never throws into the update: a failure is explained and the update goes on', { skip: !WINDOWS }, () => {
    const out = ps("function Get-FreeGb { param([string]$Path) return 1 }; $result = Install-LocalAi; 'result: ' + $result");

    assert.equal(out.status, 0, out.stderr);
    assert.match(out.stdout, /Ruang disk kurang: tersisa 1 GB/);
    assert.match(out.stdout, /Bot tetap bisa dipakai dengan pengaturan AI yang lama/);
    assert.match(out.stdout, /result: False/);
});

test('the update always sets up the local AI, Mulai never does, and the scripts stay ASCII', () => {
    const launcher = fs.readFileSync('scripts/launcher.ps1', 'utf8');
    const setup = fs.readFileSync('scripts/local-ai.ps1', 'utf8');
    const mulai = launcher.slice(launcher.indexOf('function Invoke-Mulai'), launcher.indexOf('function Test-DevCheckout'));
    const update = launcher.slice(launcher.indexOf('function Invoke-Update'), launcher.indexOf('function Show-Menu'));

    assert.match(mulai, /Start-LocalOllama/, 'Mulai starts an installed Ollama');
    for (const forbidden of ['Install-LocalAi', 'Invoke-LocalAiSetup', 'Save-Installer', 'Install-LocalModel', ' pull']) assert.equal(mulai.includes(forbidden), false, `Mulai must never ${forbidden}`);
    assert.match(launcher, /'prepare' \{ Initialize-Bot \| Out-Null; Invoke-LocalAiSetup \}/, 'the prepare step of an update runs the NEW script, so the first click is enough');
    assert.match(update, /Sudah versi terbaru[\s\S]*Invoke-LocalAiSetup/, 'also when the code is already the latest');
    assert.match(update, /-Action prepare/);
    for (const text of [launcher, setup]) assert.equal(/[^\x00-\x7f]/.test(text), false, 'ASCII only (Windows PowerShell 5.1)');
    assert.match(setup, /--proto '=https'/);
    assert.match(setup, /Get-TrustVerdict/);
    assert.match(setup, /\/VERYSILENT/);
    assert.doesNotMatch(setup, /Stop-Process|taskkill|Kill\(/, 'never kills processes');
});

test('the dashboard explains the local address and marks the local mode', () => {
    const page = fs.readFileSync('src/console.html', 'utf8');

    assert.ok(page.includes('id="aiLocalNote"'));
    assert.ok(page.includes('Update ChatBot Prema memasangnya dan mengisi kolom ini sendiri'));
});

test('the official release data gives the exact tag URL, size and SHA-256 of OllamaSetup.exe', { skip: !WINDOWS }, () => {
    const release = {
        tag_name: 'v0.40.16',
        assets: [
            { name: 'ollama-windows-amd64.zip', size: 1618244995, digest: 'sha256:50fcf5ad' },
            { name: 'OllamaSetup.exe', size: 1857663944, digest: 'sha256:84db4f756ddc9e091142a85cdc0f7ae5db68bc9b3e075f114388b326f8ed912d' },
        ],
    };
    const json = JSON.stringify(release).replace(/'/g, "''");
    const out = ps(`$r = '${json}' | ConvertFrom-Json; $i = Read-OfficialInstaller $r; $i.Tag; $i.Url; $i.Sha256; $i.Size; 'none1: ' + ($null -eq (Read-OfficialInstaller $null)); 'none2: ' + ($null -eq (Read-OfficialInstaller ('{"tag_name":"v1","assets":[]}' | ConvertFrom-Json))); $x = '{"tag_name":"v1","assets":[{"name":"OllamaSetup.exe","size":5,"digest":"md5:abc"}]}' | ConvertFrom-Json; 'nodigest: ' + ($null -eq (Read-OfficialInstaller $x).Sha256)`);

    assert.equal(out.status, 0, out.stderr);
    const lines = out.stdout.trim().split(/\r?\n/);
    assert.equal(lines[0], 'v0.40.16');
    assert.equal(lines[1], 'https://github.com/ollama/ollama/releases/download/v0.40.16/OllamaSetup.exe');
    assert.equal(lines[2], '84db4f756ddc9e091142a85cdc0f7ae5db68bc9b3e075f114388b326f8ed912d');
    assert.equal(lines[3], '1857663944');
    assert.match(out.stdout, /none1: True/);
    assert.match(out.stdout, /none2: True/);
    assert.match(out.stdout, /nodigest: True/);
});

test('the SHA-256 of a file is computed the way the release lists it', { skip: !WINDOWS }, () => {
    const file = path.join(folder(), 'OllamaSetup.exe');
    fs.writeFileSync(file, 'pretend installer bytes');
    const expected = crypto.createHash('sha256').update('pretend installer bytes').digest('hex');

    const out = ps(`Get-FileSha256 '${file}'`);

    assert.equal(out.stdout.trim(), expected);
});

test('the installer is trusted only when the checks agree', { skip: !WINDOWS }, () => {
    const verdict = (known, matches, valid, ollama) => {
        const out = ps(`$v = Get-TrustVerdict -DigestKnown $${known} -DigestMatches $${matches} -SignatureValid $${valid} -SignerIsOllama $${ollama}; $v.Ok; $v.Why`);
        assert.equal(out.status, 0, out.stderr);
        const [ok, ...why] = out.stdout.trim().split(/\r?\n/);

        return { ok: ok === 'True', why: why.join(' ') };
    };

    assert.equal(verdict(true, true, true, true).ok, true);
    assert.equal(verdict(true, true, false, false).ok, true, 'the official digest alone is enough');
    assert.equal(verdict(true, false, true, true).ok, false, 'a file that does not match the official digest is refused even when signed');
    assert.match(verdict(true, false, true, true).why, /SHA-256/);
    assert.equal(verdict(false, false, true, true).ok, true, 'without the digest a valid Ollama signature is accepted');
    assert.equal(verdict(false, false, true, false).ok, false, 'a valid signature from someone else is refused');
    assert.equal(verdict(false, false, false, false).ok, false);
});

test('the setup downloads from the exact release tag and needs room for the 1.9 GB installer, the install and the model', () => {
    const setup = fs.readFileSync('scripts/local-ai.ps1', 'utf8');

    assert.match(setup, /MinFreeGb\s+=\s+10/);
    assert.match(setup, /releases\/download\/\$\(\$Release\.tag_name\)\/OllamaSetup\.exe/);
    assert.match(setup, /Get-FileSha256 \$installer/);
});


const ENV_TEMP = (dir) => `$script:LocalAi.DataDir = '${dir}';`;

test('the boot script sets the address and the model folder, quotes every path and uses Windows line endings', { skip: !WINDOWS }, () => {
    const out = ps(`$t = New-OllamaBootScript 'C:\\Users\\Toko Prema\\AppData\\Local\\Programs\\Ollama\\ollama.exe' 'C:\\Users\\Toko Prema\\.ollama\\models'; $t.Replace("\`r\`n", '<CRLF>')`);

    assert.equal(out.status, 0, out.stderr);
    const text = out.stdout.trim();
    assert.match(text, /^@echo off<CRLF>/);
    assert.match(text, /set "OLLAMA_HOST=127\.0\.0\.1:11434"<CRLF>/);
    assert.match(text, /set "OLLAMA_MODELS=C:\\Users\\Toko Prema\\\.ollama\\models"<CRLF>/);
    assert.match(text, /"C:\\Users\\Toko Prema\\AppData\\Local\\Programs\\Ollama\\ollama\.exe" serve<CRLF>$/);
});

test('the boot task is registered for system start-up, runs as SYSTEM and restarts on failure, through a stand-in registrar so the real scheduler is never touched', { skip: !WINDOWS }, () => {
    const dir = folder();
    const code = [
        ENV_TEMP(dir),
        '$script:Captured = $null',
        '$script:LocalAi.Registrar = { param($Definition) $script:Captured = $Definition }',
        "$file = Register-OllamaBootTask 'C:/fake/Ollama/ollama.exe'",
        '$c = $script:Captured',
        "'name: ' + $c.TaskName",
        "'exe: ' + $c.Action.Execute",
        "'args: ' + $c.Action.Arguments",
        "'trigger: ' + $c.Trigger.CimClass.CimClassName",
        "'user: ' + $c.Principal.UserId",
        "'run: ' + $c.Principal.RunLevel",
        "'restart: ' + $c.Settings.RestartCount",
        "'multi: ' + $c.Settings.MultipleInstances",
        "'force: ' + $c.Force",
    ].join('; ');
    const out = ps(code);

    assert.equal(out.status, 0, out.stderr);
    assert.match(out.stdout, /name: ChatBot Prema - Ollama/);
    assert.match(out.stdout, /exe: .*cmd\.exe/i);
    assert.match(out.stdout, /args: \/C ".*ollama-boot\.cmd"/);
    assert.match(out.stdout, /trigger: MSFT_TaskBootTrigger/);
    assert.match(out.stdout, /user: SYSTEM/);
    assert.match(out.stdout, /run: Highest/);
    assert.match(out.stdout, /restart: 20/);
    assert.match(out.stdout, /multi: IgnoreNew/);
    assert.match(out.stdout, /force: True/);

    const script = fs.readFileSync(path.join(dir, 'ollama-boot.cmd'), 'latin1');
    assert.match(script, /set "OLLAMA_HOST=127\.0\.0\.1:11434"/);
    assert.match(script, /"C:\/fake\/Ollama\/ollama\.exe" serve/);
});

test('no test can reach the real scheduler: the only call to Register-ScheduledTask is inside the default registrar', () => {
    const setup = fs.readFileSync('scripts/local-ai.ps1', 'utf8');
    const calls = setup.match(/Register-ScheduledTask/g) ?? [];

    assert.equal(calls.length, 1, 'exactly one real call, inside the replaceable registrar');
    assert.match(setup, /Registrar\s+=\s+\{ param\(\$Definition\) Register-ScheduledTask @Definition/);
});

test('registering the boot task without ollama.exe is an error the update can report', { skip: !WINDOWS }, () => {
    const out = ps("try { Register-OllamaBootTask $null; 'no error' } catch { 'error: ' + $_.Exception.Message }");

    assert.match(out.stdout, /error: ollama\.exe tidak ditemukan/);
});

test('only Ollama\'s own start-up shortcut is removed, and nothing else in the start-up folder', { skip: !WINDOWS }, () => {
    const dir = folder();
    fs.writeFileSync(path.join(dir, 'Ollama.lnk'), 'x');
    fs.writeFileSync(path.join(dir, 'Lainnya.lnk'), 'x');

    const out = ps(`Remove-OllamaLoginItem '${dir}'; Remove-OllamaLoginItem '${dir}'; Remove-OllamaLoginItem 'C:/tidak/ada'`);

    assert.equal(out.status, 0, out.stderr);
    assert.deepEqual(out.stdout.trim().split(/\r?\n/), ['1', '0', '0']);
    assert.equal(fs.existsSync(path.join(dir, 'Ollama.lnk')), false);
    assert.equal(fs.existsSync(path.join(dir, 'Lainnya.lnk')), true);
});

test('Mulai starts Ollama only when it is installed and not answering, in the background, and reports what it did', { skip: !WINDOWS }, () => {
    const scenario = (installed, answering) => ps([
        '$script:Started = @()',
        `function Get-OllamaExe { ${installed ? "'C:/fake/ollama.exe'" : '$null'} }`,
        `function Get-OllamaTags { ${answering ? "[pscustomobject]@{ models = @() }" : '$null'} }`,
        'function Start-Process { param($FilePath, $ArgumentList, $WindowStyle) $script:Started += "$FilePath|$ArgumentList|$WindowStyle" }',
        "$state = Start-OllamaWhenInstalled; 'state: ' + $state; 'started: ' + ($script:Started -join ';')",
    ].join('; ')).stdout;

    assert.match(scenario(false, false), /state: tidak-terpasang\r?\nstarted: $/m);
    assert.match(scenario(true, true), /state: sudah-jalan\r?\nstarted: $/m);
    assert.match(scenario(true, false), /state: dinyalakan\r?\nstarted: C:\/fake\/ollama\.exe\|serve\|Hidden/);
});

test('the update registers the boot start only after the model answered, a failure there is reported and never fails the update, and uninstall removes the task', () => {
    const setup = fs.readFileSync('scripts/local-ai.ps1', 'utf8');
    const launcher = fs.readFileSync('scripts/launcher.ps1', 'utf8');
    const afterTest = setup.slice(setup.indexOf('Test-LocalModelAnswers $Name'));

    assert.match(afterTest, /Write-LocalAiMarker[\s\S]*try \{[\s\S]*Register-OllamaBootTask[\s\S]*Remove-OllamaLoginItem[\s\S]*\} catch \{[\s\S]*Mulai ChatBot Prema tetap menyalakannya/);
    assert.ok(afterTest.indexOf('Register-OllamaBootTask') > afterTest.indexOf('Write-LocalAiMarker'));
    assert.match(launcher, /Unregister-ScheduledTask -TaskName 'ChatBot Prema - Ollama'/);
    assert.match(setup, /-UserId 'SYSTEM'[\s\S]*-RunLevel Highest/);
    assert.match(setup, /OLLAMA_HOST=127\.0\.0\.1:11434/);
});

test('a second update downloads nothing: installed Ollama skips the installer, a model that is already there skips the pull even when the server was off when the plan was made', () => {
    const setup = fs.readFileSync('scripts/local-ai.ps1', 'utf8');

    assert.match(setup, /if \(\$plan -contains 'model' -and -not \(Test-ModelReady \(Get-OllamaTags\) \$Name\)\)/);
    assert.match(setup, /if \(\$plan -contains 'unduh'\)/);
    assert.match(setup, /\$plan = Get-LocalAiPlan -ExeFound \(\[bool\]\$exe\)/);
});
