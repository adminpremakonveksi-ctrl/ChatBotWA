import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const read = (file) => fs.readFileSync(path.resolve(file), 'utf8');

test('Update tidak menulis marker apa pun dan tidak menyiapkan pemasangan Ollama atau model', () => {
    const localAi = read('scripts/local-ai.ps1');
    assert.doesNotMatch(localAi, /cloud-mode/);
    assert.doesNotMatch(localAi, /Install-LocalAi|Save-Installer|Install-LocalModel|OllamaSetup|ollama\.com\/download/);
});

test('launcher menyiapkan dependensi, Update membersihkan AI lokal, dan Mulai tidak menjalankan Ollama', () => {
    const launcher = read('scripts/launcher.ps1');
    const localAi = read('scripts/local-ai.ps1');
    const botInit = launcher.slice(launcher.indexOf('function Initialize-Bot'), launcher.indexOf('function Install-Dependencies'));
    const update = launcher.slice(launcher.indexOf('function Invoke-Update'), launcher.indexOf('function Show-Menu'));
    const prepareAction = launcher.slice(launcher.indexOf("'prepare' {"), launcher.indexOf("'stop' {"));

    assert.match(botInit, /Get-Node -InstallIfMissing/);
    assert.match(botInit, /Install-Dependencies \$node/);
    assert.match(update, /Install-UpdateFiles \$latest[\s\S]*?-Action prepare/);
    assert.match(prepareAction, /Initialize-Bot \| Out-Null\s+if \(-not \(Invoke-LocalAiSetup\)\) \{ exit \$script:AiNotReadyExitCode \}/);
    assert.doesNotMatch(launcher.slice(launcher.indexOf('function Invoke-Mulai'), launcher.indexOf('function Test-DevCheckout')), /Ollama|LocalAi/);
    assert.match(launcher, /function Invoke-LocalAiSetup[\s\S]*Remove-LocalAi/);
    assert.match(localAi, /function Remove-LocalAi/);
});

test('kedua jalur Update menjalankan pembersihan dan Mulai tidak menjalankan Ollama', () => {
    const launcher = read('scripts/launcher.ps1');
    const localAi = read('scripts/local-ai.ps1');
    const init = launcher.slice(launcher.indexOf('function Initialize-Bot'), launcher.indexOf('function Install-Dependencies'));
    const updateFiles = launcher.slice(launcher.indexOf('function Install-UpdateFiles'), launcher.indexOf('function Get-RepoSource'));
    const invokeMulai = launcher.slice(launcher.indexOf('function Invoke-Mulai'), launcher.indexOf('function Test-DevCheckout'));

    assert.match(updateFiles, /robocopy .*\/XD data media logs node_modules \.git \/XF \.env/);
    assert.match(init, /if \(-not \(Test-Path \$envPath\)\)[\s\S]*?Copy-Item .*\.env\.example/);
    assert.match(init, /if \(-not \(Test-Database \$node\)\)[\s\S]*?Remove-Item .*node_modules/);
    assert.doesNotMatch(invokeMulai, /Ollama|LocalAi/);
    assert.match(launcher, /function Invoke-LocalAiSetup[\s\S]*Remove-LocalAi/);
    assert.match(localAi, /function Remove-LocalAi/);
});

test('Update memberi pesan cloud hijau atau tindakan kuning jika AI lokal belum bersih', () => {
    const launcher = read('scripts/launcher.ps1');
    const setup = launcher.slice(launcher.indexOf('function Invoke-LocalAiSetup'), launcher.indexOf('function Write-UpdateEnd'));
    const ending = launcher.slice(launcher.indexOf('function Write-UpdateEnd'), launcher.indexOf('function Invoke-Update'));
    const update = launcher.slice(launcher.indexOf('function Invoke-Update'), launcher.indexOf('function Show-Menu'));

    assert.match(setup, /return \[bool\]\(Remove-LocalAi/);
    assert.match(ending, /AI lokal sudah tidak dipakai[\s\S]*kunci Ollama Cloud terisi[\s\S]*saldo kredit[\s\S]*Atur AI/);
    assert.match(ending, /sisa AI lokal yang belum terhapus[\s\S]*hapus sisa Ollama/);
    assert.match(update, /\$aiReady = Invoke-LocalAiSetup\s+Write-UpdateEnd \$aiReady/);
    assert.match(update, /\$aiReady = \$LASTEXITCODE -ne \$script:AiNotReadyExitCode/);
    assert.match(update, /if \(\$LASTEXITCODE -ne 0 -and \$aiReady\) \{ throw/);
    assert.match(update, /Set-InstalledVersion \$sha[\s\S]*Write-UpdateEnd \$aiReady/);
    assert.doesNotMatch(update, /Update selesai/);
});
