import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const launcherPath = fileURLToPath(new URL('../scripts/launcher.ps1', import.meta.url));
const quote = (value) => value.replace(/'/g, "''");

const scenarios = String.raw`
$ErrorActionPreference = 'Stop'
. '${quote(launcherPath)}' -DefineOnly

$script:healthy = $true
$script:healthCalls = 0
$script:taskStarted = 0
$script:stopped = 0
$script:installedFiles = 0
$script:latestSha = ''
$script:dev = $false
$script:installThrows = $false
$script:stageThrows = $false
$script:staged = 0
$script:addsFile = $false
$script:botRunning = $false
$script:taskState = 'Ready'
$script:lockAtTaskStart = @()

function Reset-Stubs {
    $script:healthy = $true
    $script:healthCalls = 0
    $script:taskStarted = 0
    $script:stopped = 0
    $script:installedFiles = 0
    $script:latestSha = ''
    $script:dev = $false
    $script:installThrows = $false
    $script:stageThrows = $false
    $script:staged = 0
    $script:addsFile = $false
    $script:botRunning = $false
    $script:taskState = 'Ready'
    $script:lockAtTaskStart = @()
}

function New-Scenario {
    param([string]$Name)
    Reset-Stubs
    $dir = Join-Path $env:TEMP ('autoupdate-' + $Name + '-' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Force -Path (Join-Path $dir 'src') | Out-Null
    New-Item -ItemType Directory -Force -Path (Join-Path $dir 'scripts') | Out-Null
    New-Item -ItemType Directory -Force -Path (Join-Path $dir 'data') | Out-Null
    Set-Content -LiteralPath (Join-Path $dir 'src\index.js') -Value 'old' -Encoding ascii
    Set-Content -LiteralPath (Join-Path $dir 'data\versi.txt') -Value 'aaaaaaa1111' -Encoding ascii
    $script:root = $dir
    $script:versionFile = Join-Path $dir 'data\versi.txt'
    $script:logDir = Join-Path $dir 'logs'
    $script:logFile = Join-Path $dir 'logs\bot.log'
    $script:entry = Join-Path $dir 'src\index.js'
    return $dir
}

function Test-DevCheckout { return $script:dev }
function Test-Admin { return $true }
function Get-LatestVersion {
    if (-not $script:latestSha) { return $null }
    return @{ Src = @{ Owner = 'o'; Repo = 'r'; Branch = 'main' }; Sha = $script:latestSha }
}
function Get-StagedUpdate {
    param($Latest, [string]$StageDir)
    $script:staged++
    if ($script:stageThrows) { throw 'codeload tidak terjangkau' }
    return $StageDir
}
function Install-UpdateFiles {
    param($Latest, [string]$Staged)
    $script:installedFiles++
    Set-Content -LiteralPath (Join-Path $root 'src\index.js') -Value 'new' -Encoding ascii
    if ($script:addsFile) { Set-Content -LiteralPath (Join-Path $root 'src\baru.js') -Value 'baru' -Encoding ascii }
    if ($script:installThrows) { throw 'unduhan rusak' }
}
function Initialize-Bot { return 'node.exe' }
function Wait-Health {
    param([int]$Seconds = 30)
    $script:healthCalls++
    if ($script:healthy) { return $true }
    return ($script:healthCalls -gt 1)
}
function Invoke-Stop {
    param([switch]$Quiet)
    $script:stopped++
}
function Start-ScheduledTask {
    param($TaskName)
    $script:taskStarted++
    $script:taskState = 'Running'
    $script:lockAtTaskStart += ,(Test-Path (Join-Path $root 'data\pembaruan.lock'))
}
function Get-ScheduledTask {
    [CmdletBinding()]
    param($TaskName)
    return [pscustomobject]@{ TaskName = $TaskName; State = $script:taskState }
}
function Get-BotProcesses {
    if ($script:botRunning) { return @([pscustomobject]@{ ProcessId = 4242; Name = 'node.exe' }) }
    return @()
}

$resultFile = 'data\pembaruan-hasil.json'
$lockFile = 'data\pembaruan.lock'
$markerFile = 'data\pembaruan-mulai.json'
$runningFile = 'data\pembaruan-jalan.json'
$refusedFile = 'data\pembaruan-ditolak.json'
$backupFile = 'data\kode-sebelumnya\src\index.js'
$newSha = 'bbbbbbb2222cccccccccccccccccccccccccc'

function Assert-Refused {
    param([string]$Dir, [string]$Name)

    if (-not (Test-Path (Join-Path $Dir $refusedFile))) { throw "$Name - the launcher says why it refused" }
    if (Test-Path (Join-Path $Dir $runningFile)) { throw "$Name - a refused run must not tell the bot to close" }
    $refused = Get-Content -LiteralPath (Join-Path $Dir $refusedFile) -Raw | ConvertFrom-Json
    if (-not $refused.reason) { throw "$Name - the refusal carries a reason" }
    if ($refused.reason -match '[a-z]{6,} (failed|error)') { throw "$Name - the reason is plain Indonesian" }
    if (-not (Test-Path (Join-Path $Dir $markerFile))) { throw "$Name - the start marker is still written first" }
}

$dir = New-Scenario 'success'
$script:latestSha = $newSha
Invoke-AutoUpdate
$result = Get-Content -LiteralPath (Join-Path $dir $resultFile) -Raw | ConvertFrom-Json
if (-not $result.ok) { throw 'success: the result must be ok' }
if ($result.sha -ne $newSha) { throw 'success: the full new sha is written' }
if ($result.from -ne 'aaaaaaa1111') { throw 'success: the old sha is written' }
if (-not $result.at) { throw 'success: the time is written' }
if ((Get-Content -LiteralPath (Join-Path $dir 'data\versi.txt') -Raw).Trim() -ne $newSha) { throw 'success: the installed version is updated' }
if (Test-Path (Join-Path $dir $lockFile)) { throw 'success: the lock is removed' }
if ($script:taskStarted -lt 1) { throw 'success: the task is started' }
if (-not (Test-Path (Join-Path $dir $backupFile))) { throw 'success: the old code is backed up' }
if (-not (Test-Path (Join-Path $dir 'logs\bot.log'))) { throw 'success: progress is logged' }
if ((Get-Content -LiteralPath (Join-Path $dir 'logs\bot.log') -Raw) -notmatch 'pembaruan otomatis') { throw 'success: the log lines name the action' }
if (-not (Test-Path (Join-Path $dir $markerFile))) { throw 'success: the start marker is written' }
$marker = Get-Content -LiteralPath (Join-Path $dir $markerFile) -Raw | ConvertFrom-Json
if (-not $marker.pid) { throw 'success: the marker carries the launcher pid' }
if (-not $marker.at) { throw 'success: the marker carries the time' }
if (-not (Test-Path (Join-Path $dir $runningFile))) { throw 'success: the running marker is written' }
if (Test-Path (Join-Path $dir $refusedFile)) { throw 'success: nothing is refused' }
if ($script:lockAtTaskStart[0]) { throw 'success: the lock is released before the bot is started, so the service is not held back' }
Remove-Item $dir -Recurse -Force -ErrorAction SilentlyContinue

$dir = New-Scenario 'unhealthy'
$script:latestSha = $newSha
$script:healthy = $false
Invoke-AutoUpdate
$result = Get-Content -LiteralPath (Join-Path $dir $resultFile) -Raw | ConvertFrom-Json
if ($result.ok) { throw 'unhealthy: the result must be a failure' }
if (-not $result.rolledBack) { throw 'unhealthy: the old code is back and healthy' }
if (-not $result.reason) { throw 'unhealthy: a reason is written' }
if ($result.sha -ne $newSha) { throw 'unhealthy: the failed version is remembered' }
if ((Get-Content -LiteralPath (Join-Path $dir 'data\versi.txt') -Raw).Trim() -ne 'aaaaaaa1111') { throw 'unhealthy: the installed version stays unchanged' }
if ((Get-Content -LiteralPath (Join-Path $dir 'src\index.js') -Raw).Trim() -ne 'old') { throw 'unhealthy: the backup is restored' }
if ($script:stopped -lt 1) { throw 'unhealthy: the service is stopped before the rollback' }
if (Test-Path (Join-Path $dir $lockFile)) { throw 'unhealthy: the lock is removed' }
if ($script:lockAtTaskStart[1]) { throw 'unhealthy: the lock is released before the rolled-back bot is started' }
Remove-Item $dir -Recurse -Force -ErrorAction SilentlyContinue

$dir = New-Scenario 'throws'
$script:latestSha = $newSha
$script:installThrows = $true
Invoke-AutoUpdate
$result = Get-Content -LiteralPath (Join-Path $dir $resultFile) -Raw | ConvertFrom-Json
if ($result.ok) { throw 'throws: the result must be a failure' }
if (-not $result.rolledBack) { throw 'throws: the old code is back and healthy' }
if ($result.reason -notmatch 'unduhan rusak') { throw 'throws: the raw reason is kept' }
if ((Get-Content -LiteralPath (Join-Path $dir 'src\index.js') -Raw).Trim() -ne 'old') { throw 'throws: the backup is restored' }
if ((Get-Content -LiteralPath (Join-Path $dir 'data\versi.txt') -Raw).Trim() -ne 'aaaaaaa1111') { throw 'throws: the installed version stays unchanged' }
if (Test-Path (Join-Path $dir $lockFile)) { throw 'throws: the lock is removed' }
Remove-Item $dir -Recurse -Force -ErrorAction SilentlyContinue

$dir = New-Scenario 'downloadfails'
$script:latestSha = $newSha
$script:stageThrows = $true
Invoke-AutoUpdate
Assert-Refused $dir 'downloadfails'
if ($script:installedFiles -ne 0) { throw 'downloadfails: nothing is installed' }
if ($script:stopped -ne 0) { throw 'downloadfails: the bot is never stopped for a download that failed' }
if (Test-Path (Join-Path $dir 'data\kode-sebelumnya')) { throw 'downloadfails: the old code is not even backed up' }
if (Test-Path (Join-Path $dir $resultFile)) { throw 'downloadfails: no failure result, the bot just keeps running' }
if ((Get-Content -LiteralPath (Join-Path $dir $refusedFile) -Raw) -notmatch 'codeload tidak terjangkau') { throw 'downloadfails: the real reason is kept' }
Remove-Item $dir -Recurse -Force -ErrorAction SilentlyContinue

$dir = New-Scenario 'uptodate'
$script:latestSha = 'aaaaaaa1111'
Invoke-AutoUpdate
if (Test-Path (Join-Path $dir $resultFile)) { throw 'uptodate: no result file' }
if (Test-Path (Join-Path $dir 'data\kode-sebelumnya')) { throw 'uptodate: no backup' }
if ($script:installedFiles -ne 0) { throw 'uptodate: nothing installed' }
if ($script:taskStarted -lt 1) { throw 'uptodate: the task is started' }
Assert-Refused $dir 'uptodate'
Remove-Item $dir -Recurse -Force -ErrorAction SilentlyContinue

$dir = New-Scenario 'unreachable'
$script:latestSha = ''
Invoke-AutoUpdate
if (Test-Path (Join-Path $dir $resultFile)) { throw 'unreachable: no result file' }
if ($script:installedFiles -ne 0) { throw 'unreachable: nothing installed' }
if ($script:taskStarted -lt 1) { throw 'unreachable: the task is started' }
Assert-Refused $dir 'unreachable'
Remove-Item $dir -Recurse -Force -ErrorAction SilentlyContinue

$dir = New-Scenario 'locked'
$script:latestSha = $newSha
Set-Content -LiteralPath (Join-Path $dir $lockFile) -Value ([ordered]@{ pid = $PID; at = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ') } | ConvertTo-Json -Compress) -Encoding ascii
Invoke-AutoUpdate
if (-not (Test-Path (Join-Path $dir $lockFile))) { throw 'locked: the other run still holds the lock' }
if (Test-Path (Join-Path $dir $resultFile)) { throw 'locked: no result file' }
if ($script:installedFiles -ne 0) { throw 'locked: nothing installed' }
if ($script:taskStarted -lt 1) { throw 'locked: the task is started' }
Assert-Refused $dir 'locked'
Remove-Item $dir -Recurse -Force -ErrorAction SilentlyContinue

$dir = New-Scenario 'dev'
$script:dev = $true
$script:latestSha = $newSha
Invoke-AutoUpdate
if (Test-Path (Join-Path $dir $resultFile)) { throw 'dev: no result file' }
if (Test-Path (Join-Path $dir 'data\kode-sebelumnya')) { throw 'dev: no backup' }
if ($script:installedFiles -ne 0) { throw 'dev: nothing installed' }
if (Test-Path (Join-Path $dir $lockFile)) { throw 'dev: no lock is created' }
if ($script:taskStarted -lt 1) { throw 'dev: the task is started' }
Assert-Refused $dir 'dev'
Remove-Item $dir -Recurse -Force -ErrorAction SilentlyContinue

$dir = New-Scenario 'waitcap'
$script:latestSha = $newSha
$script:botRunning = $true
$script:BotExitWaitSeconds = 2
$watch = [System.Diagnostics.Stopwatch]::StartNew()
Invoke-AutoUpdate
$watch.Stop()
if ($watch.Elapsed.TotalSeconds -lt 1.5) { throw 'waitcap: the launcher waits for the bot to exit' }
if (-not (Test-Path (Join-Path $dir $resultFile))) { throw 'waitcap: it carries on after the cap and the update still completes' }
if ((Get-Content -LiteralPath (Join-Path $dir 'logs\bot.log') -Raw) -notmatch 'bot belum berhenti') { throw 'waitcap: the log says the bot had to be stopped by force' }
Remove-Item $dir -Recurse -Force -ErrorAction SilentlyContinue

$dir = New-Scenario 'mir'
$script:latestSha = $newSha
$script:healthy = $false
$script:addsFile = $true
New-Item -ItemType Directory -Force -Path (Join-Path $dir 'media') | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $dir 'node_modules\pkg') | Out-Null
Set-Content -LiteralPath (Join-Path $dir 'media\katalog.pdf') -Value 'media-lama' -Encoding ascii
Set-Content -LiteralPath (Join-Path $dir 'node_modules\pkg\index.js') -Value 'modul' -Encoding ascii
Set-Content -LiteralPath (Join-Path $dir '.env') -Value 'PORT=3001' -Encoding ascii
Set-Content -LiteralPath (Join-Path $dir 'data\penting.txt') -Value 'data-lama' -Encoding ascii
Invoke-AutoUpdate
if (Test-Path (Join-Path $dir 'src\baru.js')) { throw 'mir: a file only the new version has is removed by the rollback' }
if ((Get-Content -LiteralPath (Join-Path $dir 'src\index.js') -Raw).Trim() -ne 'old') { throw 'mir: the old code is back' }
if ((Get-Content -LiteralPath (Join-Path $dir 'media\katalog.pdf') -Raw).Trim() -ne 'media-lama') { throw 'mir: media is untouched' }
if ((Get-Content -LiteralPath (Join-Path $dir 'node_modules\pkg\index.js') -Raw).Trim() -ne 'modul') { throw 'mir: node_modules is untouched' }
if ((Get-Content -LiteralPath (Join-Path $dir '.env') -Raw).Trim() -ne 'PORT=3001') { throw 'mir: .env is untouched' }
if ((Get-Content -LiteralPath (Join-Path $dir 'data\penting.txt') -Raw).Trim() -ne 'data-lama') { throw 'mir: data is untouched' }
if (-not (Test-Path (Join-Path $dir 'logs\bot.log'))) { throw 'mir: logs are untouched' }
if (-not (Test-Path (Join-Path $dir $markerFile))) { throw 'mir: the marker is still there' }
Remove-Item $dir -Recurse -Force -ErrorAction SilentlyContinue

$dir = New-Scenario 'stale'
$script:latestSha = $newSha
Set-Content -LiteralPath (Join-Path $dir $lockFile) -Value 'x' -Encoding ascii
(Get-Item -LiteralPath (Join-Path $dir $lockFile)).LastWriteTime = (Get-Date).AddHours(-2)
Invoke-AutoUpdate
if (-not (Test-Path (Join-Path $dir $resultFile))) { throw 'stale: an old lock is ignored' }
if (Test-Path (Join-Path $dir $lockFile)) { throw 'stale: the old lock is removed' }
Remove-Item $dir -Recurse -Force -ErrorAction SilentlyContinue

$dir = New-Scenario 'locks'
$lockPath = Join-Path $dir $lockFile
if (Test-LiveUpdateLock $lockPath) { throw 'locks: without a lock nothing is live' }
Set-Content -LiteralPath $lockPath -Value ([ordered]@{ pid = $PID; at = 'x' } | ConvertTo-Json -Compress) -Encoding ascii
if (-not (Test-LiveUpdateLock $lockPath)) { throw 'locks: a lock held by a running process is live' }
Set-Content -LiteralPath $lockPath -Value ([ordered]@{ pid = 2147483647; at = 'x' } | ConvertTo-Json -Compress) -Encoding ascii
if (Test-LiveUpdateLock $lockPath) { throw 'locks: a lock whose process is gone ends at once' }
Set-Content -LiteralPath $lockPath -Value 'x' -Encoding ascii
if (-not (Test-LiveUpdateLock $lockPath)) { throw 'locks: a lock without a process id keeps the old thirty minute rule' }
(Get-Item -LiteralPath $lockPath).LastWriteTime = (Get-Date).AddHours(-2)
if (Test-LiveUpdateLock $lockPath) { throw 'locks: a lock older than thirty minutes is stale' }
Remove-Item $dir -Recurse -Force -ErrorAction SilentlyContinue

$dir = New-Scenario 'service'
$script:latestSha = $newSha
$script:botRunning = $false
$script:lockPath = Join-Path $dir $lockFile
Set-Content -LiteralPath $script:lockPath -Value ([ordered]@{ pid = $PID; at = 'x' } | ConvertTo-Json -Compress) -Encoding ascii
$script:polls = 0
function Start-Sleep {
    param([int]$Seconds)
    $script:polls++
    if ($script:polls -ge 2) { Remove-Item -LiteralPath $script:lockPath -Force -ErrorAction SilentlyContinue }
}
if (-not @(Get-BotProcesses).Count) { $script:botGone = $true }
$waited = Wait-UpdateLock
if (-not $waited) { throw 'service: the loop must wait while the updater holds the lock' }
if ($script:polls -lt 2) { throw 'service: it polls until the lock is gone instead of starting the bot' }
if ((Get-Content -LiteralPath (Join-Path $dir 'logs\bot.log') -Raw) -notmatch 'ditahan sebentar') { throw 'service: the wait is written to the log' }
$pollsAfterLock = $script:polls
if (Wait-UpdateLock) { throw 'service: with no live lock the loop starts the bot at once' }
if ($script:polls -ne $pollsAfterLock) { throw 'service: it does not keep waiting once the update is done' }
$script:botRunning = $true
if (-not @(Get-BotProcesses).Count) { throw 'service: the bot is seen again after the service starts it' }
if (-not $script:botGone) { throw 'service: the scenario starts with the bot gone' }
Remove-Item function:Start-Sleep
Remove-Item $dir -Recurse -Force -ErrorAction SilentlyContinue

Write-Output 'Auto update scenarios OK'
`;

test('the launcher offers a hidden autoupdate action that never asks anything', () => {
    const launcher = fs.readFileSync(launcherPath, 'utf8');
    assert.match(launcher, /'service', 'autoupdate'/);
    assert.match(launcher, /'autoupdate' \{ Invoke-AutoUpdate \}/);

    const body = launcher.slice(launcher.indexOf('function Invoke-AutoUpdate'), launcher.indexOf('function Show-Menu'));
    assert.doesNotMatch(body, /Read-Host|Start-Process|Write-Host|ReadKey/);
    assert.match(body, /pembaruan\.lock/);
    assert.match(body, /kode-sebelumnya/);
    assert.match(body, /Install-UpdateFiles \$latest \$staged/);
    assert.match(body, /Wait-Health -Seconds 90/);
    assert.match(body, /Set-InstalledVersion \$latest\.Sha/);
    assert.match(body, /Write-UpdateResult -Ok \$true/);
    assert.match(body, /Write-UpdateResult -Ok \$false/);
    assert.match(launcher, /pembaruan-hasil\.json/);
    assert.ok(body.indexOf('Invoke-Stop -Quiet') < body.indexOf('robocopy $backupDir $root'), 'stop before the rollback copy');
    assert.ok(body.indexOf('Write-StartMarker') < body.indexOf('Test-DevCheckout'), 'the start marker is written before any guard');
    assert.ok(body.indexOf('Write-RefusedMarker') > body.indexOf('Test-DevCheckout'), 'a refusal is announced after the guard decided');
    assert.ok(body.indexOf('Write-RunningMarker') < body.indexOf('Wait-BotExit -Seconds $script:BotExitWaitSeconds'), 'the bot is only told to close once the version check passed');
    assert.match(body, /Wait-BotExit -Seconds \$script:BotExitWaitSeconds/);
    assert.match(launcher, /pembaruan-mulai\.json/);
    assert.match(launcher, /pembaruan-jalan\.json/);
    assert.match(launcher, /pembaruan-ditolak\.json/);

    const lock = launcher.slice(launcher.indexOf('function Test-LiveUpdateLock'), launcher.indexOf('function Write-StartMarker'));
    assert.match(lock, /TotalMinutes -ge 30/, 'one place decides whether a lock is live');
    assert.match(lock, /Get-Process -Id \$owner/, 'the process id decides it at once');
    const service = launcher.slice(launcher.indexOf('function Invoke-Service'), launcher.indexOf('function Invoke-Mulai'));
    assert.ok(service.indexOf('Wait-UpdateLock') > -1 && service.indexOf('Wait-UpdateLock') < service.indexOf('bot dinyalakan'), 'the service waits for the updater before it starts the bot');
    assert.equal((launcher.match(/Test-LiveUpdateLock/g) ?? []).length, 3, 'the live rule is defined once and reused');
    assert.equal((launcher.match(/robocopy \$backupDir \$root \/MIR/g) ?? []).length, 1, 'the restore mirrors the backup, so files only the new version had are removed');
    assert.equal((launcher.match(/robocopy \$root \$backupDir \/MIR/g) ?? []).length, 1, 'the backup mirrors the code folder');
});

test('Invoke-AutoUpdate installs, rolls back, skips and locks as decided, in a throwaway folder with stubbed commands', { skip: process.platform !== 'win32' }, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'launcher-autoupdate-'));
    const file = path.join(dir, 'scenarios.ps1');
    fs.writeFileSync(file, scenarios, 'utf8');
    try {
        const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], { encoding: 'utf8', timeout: 180000, windowsHide: true });
        assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
        assert.match(result.stdout, /Auto update scenarios OK/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});


const latestScenarios = String.raw`
$ErrorActionPreference = 'Stop'
. '${quote(launcherPath)}' -DefineOnly

$sha = ('c' * 40)
$script:calls = @()
$script:apiFails = $true
$script:atomFails = $false
$script:infos = @()

function Get-RepoSource { return @{ Owner = 'pemilik'; Repo = 'ChatBotWA'; Branch = 'main' } }
function Write-Info { param([string]$Text) $script:infos += $Text }
function Invoke-RestMethod {
    param($Uri, $Headers, $TimeoutSec)
    $script:calls += $Uri
    if ($script:apiFails) { throw 'The remote server returned an error: (403) Forbidden.' }
    return [pscustomobject]@{ sha = $sha }
}
function Invoke-WebRequest {
    param($Uri, $Headers, [switch]$UseBasicParsing, $TimeoutSec)
    $script:calls += $Uri
    if ($Uri -like '*.atom') {
        if ($script:atomFails) { throw 'atom down' }
        return [pscustomobject]@{ Content = "<feed><entry><id>tag:github.com,2008:Grit::Commit/$sha</id></entry></feed>" }
    }
    $nul = [char]0
    return [pscustomobject]@{ Content = ("001e# service=git-upload-pack" + [char]10 + ('e' * 40) + " HEAD" + $nul + "caps" + [char]10 + ('a' * 40) + " refs/heads/dev" + [char]10 + $sha + " refs/heads/main" + [char]10) }
}

$latest = Get-LatestVersion
if (-not $latest -or $latest.Sha -ne $sha) { throw 'atom: the atom feed gives the latest sha' }
if ($script:calls.Count -ne 2 -or $script:calls[1] -ne 'https://github.com/pemilik/ChatBotWA/commits/main.atom') { throw 'atom: api then atom' }
if (-not ($script:infos -match 'jalur cadangan dipakai \(API GitHub menolak: .*403')) { throw 'atom: the fallback is announced with the refusal' }

$script:calls = @(); $script:infos = @(); $script:atomFails = $true
$latest = Get-LatestVersion
if (-not $latest -or $latest.Sha -ne $sha) { throw 'refs: the refs listing gives the branch sha' }
if ($script:calls.Count -ne 3) { throw 'refs: api, atom, refs in that order' }

$script:calls = @(); $script:apiFails = $false
$latest = Get-LatestVersion
if ($latest.Sha -ne $sha -or $script:calls.Count -ne 1) { throw 'api: a working API needs no fallback' }

function Read-LatestSha { throw 'nothing works' }
if ($null -ne (Get-LatestVersion)) { throw 'all failed: no version is returned' }

Write-Output 'Latest version scenarios OK'
`;

test('Get-LatestVersion falls back from the API to the atom feed and the refs listing, and reports only when all fail', { skip: process.platform !== 'win32' }, () => {
    const launcher = fs.readFileSync(launcherPath, 'utf8');
    assert.match(launcher, /jalur cadangan dipakai \(API GitHub menolak: /);
    assert.match(launcher, /commits\/\$\(\$Src\.Branch\)\.atom/);
    assert.match(launcher, /info\/refs\?service=git-upload-pack/);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'launcher-latest-'));
    const file = path.join(dir, 'scenarios.ps1');
    fs.writeFileSync(file, latestScenarios, 'utf8');
    try {
        const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], { encoding: 'utf8', timeout: 120000, windowsHide: true });
        assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
        assert.match(result.stdout, /Latest version scenarios OK/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('the installer turns off sleep and hibernation so an idle PC keeps the bot alive', () => {
    const script = fs.readFileSync(fileURLToPath(new URL('../scripts/launcher.ps1', import.meta.url)), 'utf8');

    assert.match(script, /function Set-NeverSleep/);
    for (const setting of ['standby-timeout-ac', 'standby-timeout-dc', 'hibernate-timeout-ac', 'hibernate-timeout-dc']) {
        assert.ok(script.includes(`'${setting}'`), setting);
    }
    assert.ok(script.indexOf('    Set-NeverSleep') > script.indexOf('task terdaftar'));
});
