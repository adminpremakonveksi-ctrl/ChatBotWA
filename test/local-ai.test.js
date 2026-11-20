import './setup.js';

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { z } from 'zod';
import { ollamaJson } from '../src/bot/classify-ollama.js';
import { updateAiSettings } from '../src/ai-settings.js';

test.afterEach(() => {
    updateAiSettings({ host: '', model: '', aiKey1: '' });
});

const script = fs.readFileSync('scripts/local-ai.ps1', 'utf8');
const launcher = fs.readFileSync('scripts/launcher.ps1', 'utf8');
const windows = process.platform === 'win32';
const ps = (code) => spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(`$ErrorActionPreference='Stop'; . '${path.resolve('scripts/local-ai.ps1')}' -DefineOnly; ${code}`, 'utf16le').toString('base64')], { encoding: 'utf8', timeout: 30000, windowsHide: true });

test('PC bersih tidak melempar dan tidak menulis berkas penanda apa pun', { skip: !windows }, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prema-cloud-clean-'));
    try {
        const out = ps(`$script:LocalAi.DataDir='${dir}'; $script:LocalAi.TaskExists={ $false }; $script:LocalAi.Exists={ param($p) Test-Path -LiteralPath $p }; $script:LocalAi.StartupDir={ '${dir}' }; try { $result=Remove-LocalAi; 'result: '+$result } catch { 'threw: '+$_.Exception.Message }`);
        assert.equal(out.status, 0, out.stderr);
        assert.match(out.stdout, /Tidak ada AI lokal di PC ini\./);
        assert.match(out.stdout, /result: True/);
        assert.equal(fs.existsSync(path.join(dir, 'cloud-mode.json')), false);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('pembersihan berurutan, menghapus hanya model milik produk dan tidak menyentuh folder model', { skip: !windows }, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prema-cloud-order-'));
    try {
        const exeDir = path.join(dir, 'Programs', 'Ollama');
        fs.mkdirSync(exeDir, { recursive: true });
        fs.writeFileSync(path.join(exeDir, 'ollama.exe'), 'fake');
        fs.writeFileSync(path.join(dir, 'ollama-boot.cmd'), 'set "OLLAMA_MODELS=C:\\Users\\x\\.ollama\\models"');
        const out = ps(`$env:LOCALAPPDATA='${dir}'; $script:LocalAi.DataDir='${dir}'; $script:LocalAi.TaskExists={ $true }; $script:LocalAi.Exists={ param($p) if ($p -like '*unins000.exe') { return $true }; Test-Path -LiteralPath $p }; $script:LocalAi.UnregisterTask={ $script:events.Add('task') }; $script:LocalAi.RemoveFile={ param($p) $script:events.Add('file:'+([IO.Path]::GetFileName($p))) }; $script:LocalAi.ApiUp={ $true }; $script:LocalAi.RemoveModel={ param($e) $script:events.Add('rm:llama3.2:3b') }; $script:LocalAi.Processes={ @() }; $script:LocalAi.Uninstall={ $script:events.Add('uninstall') }; $script:LocalAi.WaitGone={}; $script:LocalAi.StartupDir={ '${dir}' }; $script:events=[Collections.Generic.List[string]]::new(); $null=Remove-LocalAi; $script:events -join ','; 'models='+(Get-OllamaModelsFromBootFile '${path.join(dir, 'ollama-boot.cmd')}')`);
        assert.equal(out.status, 0, out.stderr);
        const sequence = out.stdout.split(/\r?\n/).find((line) => line.startsWith('task,')).split(',');
        assert.deepEqual(sequence.slice(0, 4), ['task', 'file:ollama-boot.cmd', 'rm:llama3.2:3b', 'uninstall']);
        assert.ok(!sequence.some((item) => /gemma|models/i.test(item)));
        assert.match(out.stdout, /models=C:\\Users\\x\\\.ollama\\models/);
        assert.equal(fs.existsSync(path.join(dir, '.ollama', 'models')), false);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('hanya proses dengan ExecutablePath di bawah folder Ollama dihentikan', { skip: !windows }, () => {
    const code = `$env:LOCALAPPDATA='C:\\fake'; $script:LocalAi.DataDir='C:\\none'; $script:LocalAi.TaskExists={ $false }; $script:LocalAi.Exists={ param($p) if ($p -eq 'C:\\fake\\Programs\\Ollama\\ollama.exe') { return $true }; if ($p -eq 'C:\\fake\\Programs\\Ollama\\unins000.exe') { return $true }; $false }; $script:LocalAi.ApiUp={ $false }; $script:LocalAi.Processes={ @([pscustomobject]@{Name='ollama app.exe';ExecutablePath='C:\\fake\\Programs\\Ollama\\ollama app.exe';Id=1},[pscustomobject]@{Name='ollama.exe';ExecutablePath='C:\\other\\ollama.exe';Id=2}) }; $script:stopped=@(); $script:LocalAi.StopProcess={ param($p) $script:stopped += $p.Id }; $script:LocalAi.Uninstall={}; $script:LocalAi.WaitGone={}; $script:LocalAi.StartupDir={ $null }; $null=Remove-LocalAi; $script:stopped -join ','`;
    const out = ps(code);
    assert.equal(out.status, 0, out.stderr);
    assert.match(out.stdout, /1\s*$/);
    assert.doesNotMatch(out.stdout, /2/);
});

test('penghapusan hanya menghapus pintasan Startup Ollama, bukan pintasan lain', { skip: !windows }, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prema-cloud-startup-'));
    try {
        fs.writeFileSync(path.join(dir, 'local-ai.json'), '{}');
        fs.writeFileSync(path.join(dir, 'Ollama.lnk'), 'x');
        fs.writeFileSync(path.join(dir, 'Lainnya.lnk'), 'x');
        const out = ps(`$script:LocalAi.DataDir='${dir}'; $script:LocalAi.TaskExists={ $false }; $script:LocalAi.Exists={ param($p) Test-Path -LiteralPath $p }; $script:LocalAi.RemoveFile={ param($p) $script:removed += [IO.Path]::GetFileName($p) }; $script:LocalAi.StartupDir={ '${dir}' }; $script:removed=@(); $null=Remove-LocalAi; $script:removed -join ','`);
        assert.equal(out.status, 0, out.stderr);
        assert.match(out.stdout, /Ollama\.lnk,local-ai\.json/);
        assert.doesNotMatch(out.stdout, /Lainnya\.lnk/);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('operasi sistem nyata hanya berada di bawaan seam yang dapat diganti', () => {
    for (const [operation, seams] of [['Unregister-ScheduledTask', ['UnregisterTask']], ['Stop-Process', ['StopProcess']], ['Start-Process', ['Uninstall', 'RemoveModel']], ['Remove-Item', ['RemoveInstallFolder', 'RemoveFile']]]) {
        const matches = [...script.matchAll(new RegExp(operation, 'g'))];
        assert.equal(matches.length, seams.length, `${operation} hanya muncul dalam seam`);
        for (const match of matches) assert.ok(seams.some((seam) => {
            const start = script.indexOf(`${seam} = {`);
            const end = script.indexOf('\n', start);
            return start >= 0 && match.index > start && match.index < end;
        }), `${operation} harus berada dalam nilai seam`);
    }
});

test('Update selalu membersihkan, Mulai tidak menyebut atau memanggil Ollama, dan aksi prepare gagal dengan kode 2 bila belum bersih', () => {
    const start = launcher.slice(launcher.indexOf('function Invoke-Mulai'), launcher.indexOf('function Test-DevCheckout'));
    const setup = launcher.slice(launcher.indexOf('function Invoke-LocalAiSetup'), launcher.indexOf('function Write-UpdateEnd'));
    const update = launcher.slice(launcher.indexOf('function Invoke-Update'), launcher.indexOf('function Show-Menu'));
    assert.doesNotMatch(start, /Ollama|LocalAi/);
    assert.match(setup, /Remove-LocalAi/);
    assert.match(update, /Sudah versi terbaru[\s\S]*Invoke-LocalAiSetup/);
    assert.match(update, /-Action prepare/);
    assert.match(launcher, /'prepare' \{\s+Initialize-Bot \| Out-Null\s+if \(-not \(Invoke-LocalAiSetup\)\) \{ exit \$script:AiNotReadyExitCode \}/);
    assert.match(launcher, /AI lokal sudah tidak dipakai[\s\S]*kunci Ollama Cloud terisi[\s\S]*saldo kredit[\s\S]*Atur AI/);
    assert.match(launcher, /sisa AI lokal yang belum terhapus[\s\S]*hapus sisa Ollama/);
});

test('scripts no longer contain Ollama download sources or installer names', () => {
    const files = fs.readdirSync('scripts').filter((name) => name.endsWith('.ps1'));
    for (const file of files) {
        const contents = fs.readFileSync(path.join('scripts', file), 'utf8');
        for (const forbidden of ['OllamaSetup', 'ollama.com/download', 'github.com/ollama']) assert.equal(contents.includes(forbidden), false, `${file} retains ${forbidden}`);
    }
});

test('permintaan cloud tidak mengirim keep_alive', async () => {
    updateAiSettings({ host: '', model: '', aiKey1: 'cloud-test-key-1234567890' });
    let body;
    const schema = z.object({ ok: z.boolean() });
    await ollamaJson({ system: 'uji', user: 'uji', schema }, { fetchImpl: async (_url, options) => {
        body = JSON.parse(options.body);
        return { ok: true, status: 200, json: async () => ({ message: { content: '{"ok":true}' } }) };
    } });
    assert.equal(body.keep_alive, undefined);
});

test('skrip PowerShell ter-parse dan tetap ASCII', { skip: !windows }, () => {
    const out = spawnSync('powershell.exe', ['-NoProfile', '-Command', "foreach ($file in 'scripts/local-ai.ps1','scripts/launcher.ps1') { $tokens=$null; $errors=$null; [System.Management.Automation.Language.Parser]::ParseFile((Resolve-Path $file),[ref]$tokens,[ref]$errors) > $null; if ($errors.Count) { throw ($errors | Out-String) } }"], { encoding: 'utf8' });
    assert.equal(out.status, 0, out.stderr);
    assert.doesNotMatch(script + launcher, /[^\x00-\x7f]/);
});

test('Update dari akun administrator lain tetap menemukan Ollama milik pengguna lewat folder model di ollama-boot.cmd', { skip: !windows }, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prema-cloud-owner-'));
    try {
        fs.writeFileSync(path.join(dir, 'ollama-boot.cmd'), 'set "OLLAMA_MODELS=C:\\Users\\kasir\\.ollama\\models"\r\n');
        const owner = 'C:\\Users\\kasir\\AppData\\Local\\Programs\\Ollama';
        const code = `$env:LOCALAPPDATA='C:\\Users\\admin\\AppData\\Local'; $script:LocalAi.DataDir='${dir}'; $script:LocalAi.TaskExists={ $false }; $script:LocalAi.Exists={ param($p) if ($p -like '${owner}\\*') { return $true }; Test-Path -LiteralPath $p }; $script:LocalAi.ApiUp={ $false }; $script:LocalAi.Processes={ @() }; $script:LocalAi.RemoveFile={}; $script:LocalAi.StartupDir={ $null }; $script:LocalAi.WaitGone={}; $script:ran=@(); $script:LocalAi.Uninstall={ param($f) $script:ran += $f }; $null=Remove-LocalAi; $script:ran -join ','`;
        const out = ps(code);
        assert.equal(out.status, 0, out.stderr);
        assert.ok(out.stdout.includes(`${owner}\\unins000.exe`), out.stdout);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
