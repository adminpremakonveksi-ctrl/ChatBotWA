[CmdletBinding()]
param(
    [ValidateSet('menu', 'mulai', 'update', 'prepare', 'start', 'install', 'stop', 'status', 'open', 'log', 'uninstall', 'service', 'autoupdate')]
    [string]$Action = 'menu',

    [switch]$NoPause,

    [switch]$DefineOnly
)

$ErrorActionPreference = 'Stop'
if ($PSVersionTable.PSVersion -lt [Version]'5.1') { throw 'PowerShell 5.1 or newer is required.' }
$root = Split-Path -Parent $PSScriptRoot
$entry = Join-Path $root 'src\index.js'
$logDir = Join-Path $root 'logs'
$logFile = Join-Path $logDir 'bot.log'
$TaskName = 'ChatBot Prema'
$script:AiNotReadyExitCode = 2
$script:BotExitWaitSeconds = 60

function Write-Step { param([string]$Text) Write-Host "`n==> $Text" -ForegroundColor Cyan }
function Write-Ok { param([string]$Text) Write-Host "    $Text" -ForegroundColor Green }
function Write-Info { param([string]$Text) Write-Host "    $Text" -ForegroundColor Gray }
function Write-Warn { param([string]$Text) Write-Host "    $Text" -ForegroundColor Yellow }

function Test-Admin {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    return (New-Object Security.Principal.WindowsPrincipal $identity).IsInRole(
        [Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Get-EnvValue {
    param([string]$Key, [string]$Default)

    $path = Join-Path $root '.env'
    if (Test-Path $path) {
        $line = Select-String -Path $path -Pattern "^$Key=(.*)$" | Select-Object -First 1
        if ($line) {
            $value = $line.Matches[0].Groups[1].Value.Trim()
            if ($value) { return $value }
        }
    }

    return $Default
}

function Get-Port { return [int](Get-EnvValue -Key 'PORT' -Default '3001') }

function Get-Url {
    $url = "http://127.0.0.1:$(Get-Port)/"
    $key = Get-EnvValue -Key 'API_KEY' -Default ''
    if ($key) { $url += "?key=$key" }
    return $url
}

function Update-PathFromRegistry {
    $machine = [Environment]::GetEnvironmentVariable('Path', 'Machine')
    $user = [Environment]::GetEnvironmentVariable('Path', 'User')
    $env:Path = ($machine, $user | Where-Object { $_ }) -join ';'
}

function Get-NodeMajor {
    param($node)

    try { return [int]((& $node.Source -v).TrimStart('v').Split('.')[0]) } catch { return 0 }
}

function Install-NodeFromNodejsOrg {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

    $arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } elseif ([Environment]::Is64BitOperatingSystem) { 'x64' } else { 'x86' }
    $lts = (Invoke-RestMethod -Uri 'https://nodejs.org/dist/index.json' -TimeoutSec 30) |
        Where-Object { $_.lts -and $_.files -contains "win-$arch-msi" } |
        Select-Object -First 1

    if (-not $lts) { throw 'Versi Node.js LTS tidak ditemukan di nodejs.org.' }

    $msi = Join-Path $env:TEMP "node-$($lts.version)-$arch.msi"
    Write-Info "mengunduh Node.js $($lts.version) dari nodejs.org..."
    Invoke-WebRequest -Uri "https://nodejs.org/dist/$($lts.version)/node-$($lts.version)-$arch.msi" -OutFile $msi -UseBasicParsing -TimeoutSec 600

    Write-Info 'memasang Node.js...'
    $p = Start-Process msiexec.exe -ArgumentList "/i `"$msi`" /qn /norestart" -Wait -PassThru
    Remove-Item $msi -Force -ErrorAction SilentlyContinue

    if ($p.ExitCode -ne 0 -and $p.ExitCode -ne 3010) { throw "Pemasang Node.js gagal (kode $($p.ExitCode))." }
}

function Get-Node {
    param([switch]$InstallIfMissing)

    $node = Get-Command node -ErrorAction SilentlyContinue

    if ($InstallIfMissing -and (-not $node -or (Get-NodeMajor $node) -lt 20)) {
        Write-Info $(if ($node) { 'Node.js terlalu lama, memperbarui (butuh internet, beberapa menit)...' } else { 'Node.js belum ada, memasang (butuh internet, beberapa menit)...' })

        if (Get-Command winget -ErrorAction SilentlyContinue) {
            winget install --id OpenJS.NodeJS.LTS --exact --silent --scope machine --accept-package-agreements --accept-source-agreements | Out-Null
            Update-PathFromRegistry
            $node = Get-Command node -ErrorAction SilentlyContinue
        }

        if (-not $node -or (Get-NodeMajor $node) -lt 20) {
            Install-NodeFromNodejsOrg
            Update-PathFromRegistry
            $node = Get-Command node -ErrorAction SilentlyContinue

            $default = Join-Path $env:ProgramFiles 'nodejs\node.exe'
            if (-not $node -and (Test-Path $default)) { $node = Get-Command $default }
        }
    }

    if (-not $node) {
        throw 'Node.js belum terpasang dan pemasangan otomatis gagal. Pastikan PC terhubung ke internet, lalu klik Mulai ChatBot Prema.bat lagi.'
    }

    $major = Get-NodeMajor $node
    if ($major -lt 20) { throw "Node.js terlalu lama (v$major). Butuh minimal v20." }

    return $node.Source
}

function Get-BotProcesses {
    Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" |
        Where-Object { $_.CommandLine -and $_.CommandLine -like "*$entry*" }
}

function Get-ProjectName {
    param([string]$Folder)
    try { return (Get-Content (Join-Path $Folder 'package.json') -Raw | ConvertFrom-Json).name } catch { return $null }
}

function Get-OtherBotCopies {
    param($Processes = $null)

    $mine = Get-ProjectName $root
    if (-not $mine) { return @() }
    if ($null -eq $Processes) {
        $Processes = Get-CimInstance Win32_Process -Filter "Name = 'node.exe' OR Name = 'powershell.exe'"
    }

    $found = @()
    foreach ($p in @($Processes)) {
        if (-not $p.CommandLine -or $p.ProcessId -eq $PID) { continue }

        $folder = $null
        if ($p.Name -eq 'node.exe' -and $p.CommandLine -match '.*([A-Za-z]:\\[^"]*?)\\src\\index\.js') { $folder = $Matches[1] }
        elseif ($p.Name -eq 'powershell.exe' -and $p.CommandLine -match '.*([A-Za-z]:\\[^"]*?)\\scripts\\launcher\.ps1.*-Action service') { $folder = $Matches[1] }

        if (-not $folder) { continue }
        if ($folder.TrimEnd('\') -ieq $root.TrimEnd('\')) { continue }
        if (-not (Test-Path (Join-Path $folder 'scripts\launcher.ps1'))) { continue }
        if ((Get-ProjectName $folder) -ne $mine) { continue }

        $found += [pscustomobject]@{ ProcessId = $p.ProcessId; Name = $p.Name; Folder = $folder }
    }

    return $found
}

function Stop-OtherBotCopies {
    param($Copies)

    foreach ($c in @($Copies | Sort-Object { $_.Name -ne 'powershell.exe' })) {
        Stop-Process -Id $c.ProcessId -Force -ErrorAction SilentlyContinue
    }
    Start-Sleep -Seconds 2
}

function Test-PortBusy {
    return [bool](Get-NetTCPConnection -LocalPort (Get-Port) -State Listen -ErrorAction SilentlyContinue)
}

function Get-Task { Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue }

function Get-Health {
    try {
        return Invoke-RestMethod -Uri "http://127.0.0.1:$(Get-Port)/health" -TimeoutSec 3
    } catch {
        return $null
    }
}

function Wait-Health {
    param([int]$Seconds = 30)

    for ($i = 0; $i -lt $Seconds; $i++) {
        if (Get-Health) { return $true }
        Start-Sleep -Seconds 1
    }

    return $false
}

function Initialize-Bot {

    if ($root -like "$env:TEMP*" -or $root -match '\.zip') {
        throw 'Folder ini masih di dalam file ZIP. Klik kanan ZIP-nya > Extract All, pindahkan foldernya (mis. ke C:\ChatBot Prema), lalu klik Mulai ChatBot Prema.bat dari sana.'
    }

    Get-ChildItem -Path $root -Recurse -File -ErrorAction SilentlyContinue |
        Where-Object { $_.FullName -notlike "*\node_modules\*" -and $_.FullName -notlike "*\data\*" } |
        Unblock-File -ErrorAction SilentlyContinue

    Write-Step 'Memeriksa kebutuhan'
    Update-PathFromRegistry
    $node = Get-Node -InstallIfMissing
    Write-Ok "Node.js $(& $node -v)"

    $envPath = Join-Path $root '.env'
    if (-not (Test-Path $envPath)) {
        Copy-Item (Join-Path $root '.env.example') $envPath
        Write-Ok '.env dibuat dari .env.example'
    }

    $lock = Join-Path $root 'package-lock.json'
    if (-not (Test-Path $lock)) { $lock = Join-Path $root 'package.json' }
    $hashFile = Join-Path $root 'node_modules\.chatbot-deps'
    $wanted = (Get-FileHash $lock -Algorithm SHA256).Hash
    $have = if (Test-Path $hashFile) { (Get-Content $hashFile -Raw).Trim() } else { '' }

    if ($have -ne $wanted) {
        Install-Dependencies $node $lock $hashFile
    }

    if (-not (Test-Database $node)) {
        Write-Warn 'database belum bisa dibuka, memasang ulang dependensi...'
        Remove-Item (Join-Path $root 'node_modules') -Recurse -Force -ErrorAction SilentlyContinue
        Install-Dependencies $node $lock $hashFile

        if (-not (Test-Database $node)) {
            throw 'Database bot tidak bisa dibuka di PC ini setelah dipasang ulang. Kirim foto layar ini ke developer.'
        }
    }
    Write-Ok 'dependensi siap'

    return $node
}

function Install-Dependencies {
    param($node, $lock, $hashFile)

    Write-Info 'memasang dependensi (sekali saja, butuh internet)...'
    $npm = Join-Path (Split-Path $node) 'npm.cmd'
    Push-Location $root
    try {

        & $npm install --no-audit --no-fund --ignore-scripts | Out-Host
        if ($LASTEXITCODE -ne 0) { throw 'npm install gagal. Periksa koneksi internet lalu coba lagi.' }

        Set-Content -Path $hashFile -Value (Get-FileHash $lock -Algorithm SHA256).Hash -Encoding ascii
    } finally {
        Pop-Location
    }
}

function Test-Database {
    param($node)

    Push-Location $root
    try {
        & $node -e "new (require('better-sqlite3'))(':memory:').prepare('select 1').get()" 2>$null | Out-Null
        return $LASTEXITCODE -eq 0
    } finally {
        Pop-Location
    }
}

function Assert-NotRunning {
    $task = Get-Task
    if ($task -and $task.State -eq 'Running') {
        Write-Warn 'Bot sudah jalan sebagai auto-start (Task Scheduler).'
        Write-Info 'Pakai menu "Hentikan" dulu kalau ingin menjalankannya di jendela ini.'
        return $false
    }

    if (Get-BotProcesses) {
        Write-Warn 'Bot sudah jalan di jendela lain. Hanya boleh satu bot per database.'
        return $false
    }

    if (Test-PortBusy) {
        Write-Warn "Port $(Get-Port) sedang dipakai program lain. Ganti PORT di .env atau tutup program itu."
        return $false
    }

    return $true
}

function Invoke-Start {
    if (-not (Assert-NotRunning)) { return }

    $node = Initialize-Bot

    Write-Step 'Menjalankan bot'
    Write-Info 'Halaman QR akan terbuka di browser. Tutup jendela ini (atau Ctrl+C) untuk menghentikan bot.'

    $url = Get-Url
    $port = Get-Port
    Start-Job -ScriptBlock {
        param($url, $port)
        for ($i = 0; $i -lt 40; $i++) {
            try { Invoke-RestMethod "http://127.0.0.1:$port/health" -TimeoutSec 2 | Out-Null; Start-Process $url; return } catch { Start-Sleep 1 }
        }
    } -ArgumentList $url, $port | Out-Null

    Push-Location $root
    try {
        & $node $entry
    } finally {
        Pop-Location
        Get-Job | Remove-Job -Force -ErrorAction SilentlyContinue
    }
}

function Invoke-Install {
    if (-not (Test-Admin)) {
        Write-Info 'Butuh hak Administrator, membuka ulang...'
        Start-Process powershell -Verb RunAs -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$PSCommandPath`"", '-Action', 'install')
        return
    }

    $running = Get-BotProcesses
    $task = Get-Task
    if ($running -and -not ($task -and $task.State -eq 'Running')) {
        Write-Warn 'Bot sedang jalan di jendela lain. Tutup jendela itu dulu, lalu pasang lagi.'
        return
    }

    Initialize-Bot | Out-Null
    Invoke-Stop -Quiet

    Write-Step 'Mendaftarkan auto-start'
    $powershell = Join-Path $PSHOME 'powershell.exe'
    $action = New-ScheduledTaskAction -Execute $powershell `
        -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$PSCommandPath`" -Action service" `
        -WorkingDirectory $root
    $trigger = New-ScheduledTaskTrigger -AtStartup

    $principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
    $settings = New-ScheduledTaskSettingsSet `
        -AllowStartIfOnBatteries `
        -DontStopIfGoingOnBatteries `
        -StartWhenAvailable `
        -RestartCount 999 `
        -RestartInterval (New-TimeSpan -Minutes 1) `
        -ExecutionTimeLimit ([TimeSpan]::Zero) `
        -MultipleInstances IgnoreNew

    Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger `
        -Principal $principal -Settings $settings -Force | Out-Null
    Write-Ok "task terdaftar: $TaskName"
    Set-NeverSleep

    Start-ScheduledTask -TaskName $TaskName
    if (Wait-Health -Seconds 40) {
        Write-Ok 'bot berjalan'
        Start-Process (Get-Url)
    } else {
        Write-Warn "bot belum menjawab. Lihat log: $logFile"
    }

    $from = Get-EnvValue -Key 'ACTIVE_FROM' -Default '17:30'
    $until = Get-EnvValue -Key 'ACTIVE_UNTIL' -Default '07:30'

    Write-Host ''
    Write-Host '  Selesai. Bot menyala terus, juga setelah PC restart, tanpa perlu login.' -ForegroundColor Green
    Write-Host "  Bot membalas Senin-Sabtu $from-$until dan Minggu 24 jam; di luar itu diam." -ForegroundColor Green
    Write-Host ''
    Write-Host "  Halaman QR : $(Get-Url)" -ForegroundColor Cyan
    Write-Host '               (scan sekali dari HP bot; setelah itu tidak perlu lagi)' -ForegroundColor Gray
    Write-Host "  Log        : $logFile" -ForegroundColor Cyan
}

function Set-PlannedStopFlag {
    $dataDir = Join-Path $root 'data'
    New-Item -ItemType Directory -Force -Path $dataDir | Out-Null
    Set-Content -LiteralPath (Join-Path $dataDir 'berhenti-baik.flag') -Value (Get-Date -Format 'o')
}

function Invoke-Stop {
    param([switch]$Quiet)

    $task = Get-Task
    if ($task -and $task.State -eq 'Running') {
        if (-not (Test-Admin)) {
            Write-Info 'Bot jalan sebagai auto-start; menghentikannya butuh Administrator, membuka ulang...'
            Start-Process powershell -Verb RunAs -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$PSCommandPath`"", '-Action', 'stop')
            return
        }
        Set-PlannedStopFlag
        Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    }

    Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe'" |
        Where-Object { $_.CommandLine -like "*$PSCommandPath*-Action service*" } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    if (@(Get-BotProcesses).Count) { Set-PlannedStopFlag }
    Get-BotProcesses | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    Start-Sleep -Seconds 2

    if (-not $Quiet) {
        if (Get-BotProcesses) { Write-Warn 'masih ada proses bot yang jalan; coba jalankan sebagai Administrator' }
        else { Write-Ok 'bot dihentikan' }
        if ($task) { Write-Info 'Auto-start masih terpasang: bot menyala lagi saat PC restart. Pakai "Copot auto-start" untuk mematikannya permanen.' }
    }
}

function Invoke-Status {
    Write-Step 'Status ChatBot Prema'

    $task = Get-Task
    if ($task) { Write-Info "Auto-start     : terpasang ($($task.State))" }
    else { Write-Info 'Auto-start     : tidak terpasang' }

    $count = @(Get-BotProcesses).Count
    if ($count -gt 1) { Write-Warn "Proses bot     : $count  <-- lebih dari satu, hentikan lalu jalankan ulang" }
    else { Write-Info "Proses bot     : $count" }

    $health = Get-Health
    if (-not $health) {
        Write-Warn "Bot            : tidak menjawab di port $(Get-Port)"
        return
    }

    if ($health.botActive) { Write-Ok 'Jam bot        : aktif (di luar jam kerja)' }
    else { Write-Info 'Jam bot        : diam (jam kerja, CS yang menangani)' }

    if ($health.ai) { Write-Info 'Pengenal maksud: AI + kata kunci' }
    else { Write-Info 'Pengenal maksud: kata kunci saja' }

    try {
        $headers = @{}
        $key = Get-EnvValue -Key 'API_KEY' -Default ''
        if ($key) { $headers['X-Api-Key'] = $key }

        $sessions = (Invoke-RestMethod -Uri "http://127.0.0.1:$(Get-Port)/sessions" -Headers $headers -TimeoutSec 3).sessions
        foreach ($s in $sessions) {
            $line = "Nomor $($s.key)".PadRight(15) + ": $($s.state)"
            if ($s.phoneNumber) { $line += " ($($s.phoneNumber))" }
            if ($s.connected) { Write-Ok $line } else { Write-Warn ($line + '  <-- buka halaman QR untuk scan') }
        }

        $today = (Invoke-RestMethod -Uri "http://127.0.0.1:$(Get-Port)/stats?days=1" -Headers $headers -TimeoutSec 3).days | Select-Object -First 1
        if ($today) { Write-Info "Hari ini       : $($today.masuk) masuk, $($today.keluar) dibalas, $($today.handover) diserahkan ke CS" }
    } catch {
        Write-Warn "gagal membaca status: $($_.Exception.Message)"
    }
}

function Invoke-Log {
    if (-not (Test-Path $logFile)) {
        Write-Warn 'Belum ada log. Log hanya ditulis saat bot jalan sebagai auto-start.'
        return
    }

    Write-Info "Mengikuti $logFile (Ctrl+C untuk berhenti)"
    Get-Content $logFile -Tail 50 -Wait
}

function Invoke-Uninstall {
    if (-not (Test-Admin)) {
        Start-Process powershell -Verb RunAs -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$PSCommandPath`"", '-Action', 'uninstall')
        return
    }

    Invoke-Stop -Quiet
    if (Get-Task) {
        Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
        Write-Ok 'auto-start dicopot. Data dan tautan nomor tetap tersimpan.'
        if (Get-ScheduledTask -TaskName 'ChatBot Prema - Ollama' -ErrorAction SilentlyContinue) {
            Unregister-ScheduledTask -TaskName 'ChatBot Prema - Ollama' -Confirm:$false
            Write-Ok 'auto-start Ollama dicopot (Ollama dan modelnya tidak dihapus).'
        }
    } else {
        Write-Info 'auto-start memang tidak terpasang'
    }
}

function Set-NeverSleep {
    $changes = @(
        @('standby-timeout-ac', 0), @('standby-timeout-dc', 0),
        @('hibernate-timeout-ac', 0), @('hibernate-timeout-dc', 0)
    )
    $failed = @()
    foreach ($change in $changes) {
        & powercfg.exe /change $change[0] $change[1] 2>$null | Out-Null
        if ($LASTEXITCODE -ne 0) { $failed += $change[0] }
    }
    if ($failed.Count) {
        Write-Warn "pengaturan tidur komputer tidak bisa diubah ($($failed -join ', ')). Atur manual: Pengaturan Windows > Daya > Layar dan tidur > Tidur: Tidak pernah."
    } else {
        Write-Ok 'komputer diatur tidak tidur sendiri supaya bot tetap hidup'
    }
}

function Invoke-Service {
    Update-PathFromRegistry
    $node = Get-Node
    New-Item -ItemType Directory -Force -Path $logDir | Out-Null
    $watcherFile = Join-Path $PSScriptRoot 'health-watchdog.ps1'
    $watcher = Start-Job -FilePath $watcherFile -ArgumentList $PID, (Get-Process -Id $PID).StartTime.Ticks, $entry, (Get-Port), $logFile

    try {
        while ($true) {
            if ((Test-Path $logFile) -and (Get-Item $logFile).Length -gt 20MB) {
                $kept = @('bot.old.log', 'bot.old2.log', 'bot.old3.log')
                for ($i = $kept.Count - 1; $i -ge 1; $i--) {
                    $from = Join-Path $logDir $kept[$i - 1]
                    if (Test-Path $from) { Move-Item $from (Join-Path $logDir $kept[$i]) -Force }
                }
                Move-Item $logFile (Join-Path $logDir $kept[0]) -Force
            }

            Wait-UpdateLock | Out-Null
            Add-Content -Path $logFile -Value "`r`n===== $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') bot dinyalakan ====="

            $env:PRINT_QR = 'false'
            Push-Location $root
            try {
                & cmd.exe /c "`"$node`" `"$entry`" >> `"$logFile`" 2>&1"
            } finally {
                Pop-Location
            }

            Add-Content -Path $logFile -Value "===== $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') bot berhenti (kode $LASTEXITCODE), menyala lagi dalam 10 detik ====="
            Start-Sleep -Seconds 10
        }
    } finally {
        Stop-Job -Job $watcher -ErrorAction SilentlyContinue
        Remove-Job -Job $watcher -Force -ErrorAction SilentlyContinue
    }
}

function Invoke-Mulai {
    $others = @(Get-OtherBotCopies)
    if ($others.Count) {
        $folders = ($others | ForEach-Object { $_.Folder } | Select-Object -Unique) -join ', '
        Write-Warn "Ada salinan bot lain yang sedang jalan dari folder: $folders"
        Write-Info 'Satu nomor hanya boleh satu bot (dua bot saling merusak kunci enkripsi). Salinan lain dimatikan; foldernya tidak dihapus.'
        if (-not (Test-Admin)) {
            Write-Info 'Mematikannya butuh izin Administrator, membuka ulang...'
            Start-Process powershell -Verb RunAs -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$PSCommandPath`"", '-Action', 'mulai')
            return
        }

        Stop-OtherBotCopies $others
        if (@(Get-OtherBotCopies).Count) { Write-Warn 'salinan lain masih jalan; tutup lewat Task Manager (node.exe dari folder itu), lalu klik Mulai lagi' }
        else { Write-Ok 'salinan lain sudah dimatikan' }
    }

    $latest = $null
    if (Test-DevCheckout) {
        Write-Info 'PC developer (git): cek update otomatis dilewati.'
    } else {
        Write-Step 'Mengecek versi terbaru'
        $latest = Get-LatestVersion
        if (-not $latest) { Write-Warn 'versi terbaru tidak terbaca (internet?), menyalakan versi yang ada' }
    }

    if ($latest -and $latest.Sha -ne (Get-InstalledVersion)) {
        if (-not (Test-Admin)) {
            Write-Info "Ada versi baru ($($latest.Sha.Substring(0, 7))). Memperbarui dulu (perlu izin Administrator)..."
            Start-Process powershell -Verb RunAs -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$PSCommandPath`"", '-Action', 'mulai')
            return
        }

        Write-Ok "Ada versi baru ($($latest.Sha.Substring(0, 7))), dipasang dulu."
        Install-UpdateFiles $latest

        & (Join-Path $PSHOME 'powershell.exe') -NoProfile -ExecutionPolicy Bypass -File $PSCommandPath -Action install -NoPause
        if ($LASTEXITCODE -ne 0) { throw 'Menyalakan bot setelah update gagal; lihat pesan di atas. Klik Mulai ChatBot Prema lagi setelah masalahnya beres.' }

        Set-InstalledVersion $latest.Sha
        Write-Host ''
        Write-Host "  Diperbarui ke versi $($latest.Sha.Substring(0, 7)) dan bot sudah berjalan." -ForegroundColor Green
        Read-Host "`n  Tekan Enter untuk menutup" | Out-Null
        return
    }

    if (Get-Health) {
        Write-Ok 'ChatBot Prema sudah berjalan. Membuka dashboard...'
        Start-Process (Get-Url)
        Start-Sleep -Seconds 2
        return
    }

    Write-Info 'ChatBot Prema belum berjalan. Menyalakan (perlu izin Administrator)...'
    Invoke-Install
}

function Test-DevCheckout { return (Test-Path (Join-Path $root '.git')) -and [bool](Get-Command git -ErrorAction SilentlyContinue) }

$versionFile = Join-Path $root 'data\versi.txt'

function Get-InstalledVersion { if (Test-Path $versionFile) { return (Get-Content $versionFile -Raw).Trim() } return '' }

function Set-InstalledVersion {
    param([string]$Sha)
    New-Item -ItemType Directory -Force -Path (Join-Path $root 'data') | Out-Null
    if ($Sha) { Set-Content -Path $versionFile -Value $Sha -Encoding ascii }
}

function Read-LatestSha {
    param($Src, [string]$Kind)
    $headers = @{ 'User-Agent' = 'ChatBot-Prema-Updater' }
    $base = "https://github.com/$($Src.Owner)/$($Src.Repo)"
    if ($Kind -eq 'api') {
        return (Invoke-RestMethod -Uri "https://api.github.com/repos/$($Src.Owner)/$($Src.Repo)/commits/$($Src.Branch)" -Headers $headers -TimeoutSec 20).sha
    }
    if ($Kind -eq 'atom') {
        $text = [string](Invoke-WebRequest -Uri "$base/commits/$($Src.Branch).atom" -Headers $headers -UseBasicParsing -TimeoutSec 20).Content
        if ($text -match 'Grit::Commit/([0-9a-f]{40})') { return $Matches[1] }
        return $null
    }
    $text = [string](Invoke-WebRequest -Uri "$base.git/info/refs?service=git-upload-pack" -Headers $headers -UseBasicParsing -TimeoutSec 20).Content
    if ($text -match ('([0-9a-f]{40}) refs/heads/' + [regex]::Escape($Src.Branch) + '(?=[\0\s]|$)')) { return $Matches[1] }
    return $null
}

function Get-LatestVersion {
    try {
        $src = Get-RepoSource
        [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    } catch {
        Write-Info "($($_.Exception.Message))"
        return $null
    }
    $apiMessage = $null
    foreach ($kind in 'api', 'atom', 'refs') {
        try {
            $sha = Read-LatestSha -Src $src -Kind $kind
            if ($sha) {
                if ($kind -ne 'api') { Write-Info "jalur cadangan dipakai (API GitHub menolak: $apiMessage)" }
                return @{ Src = $src; Sha = $sha }
            }
            if ($kind -eq 'api') { $apiMessage = 'tidak memberi nomor versi' }
        } catch {
            if ($kind -eq 'api') { $apiMessage = $_.Exception.Message }
            Write-Info "($($_.Exception.Message))"
        }
    }
    return $null
}

function Get-StagedUpdate {
    param($Latest, [string]$StageDir)

    $src = $Latest.Src
    $headers = @{ 'User-Agent' = 'ChatBot-Prema-Updater' }
    $ref = if ($Latest.Sha) { $Latest.Sha } else { $src.Branch }

    Remove-Item $StageDir -Recurse -Force -ErrorAction SilentlyContinue
    New-Item -ItemType Directory -Path $StageDir | Out-Null

    $zip = Join-Path $StageDir 'update.zip'
    Invoke-WebRequest -Uri "https://codeload.github.com/$($src.Owner)/$($src.Repo)/zip/$ref" -OutFile $zip -Headers $headers -UseBasicParsing -TimeoutSec 300
    $unzipped = Join-Path $StageDir 'isi'
    Expand-Archive -Path $zip -DestinationPath $unzipped -Force

    $source = Get-ChildItem $unzipped -Directory | Select-Object -First 1
    if (-not $source -or -not (Test-Path (Join-Path $source.FullName 'src\index.js'))) {
        throw 'Isi unduhan bukan ChatBot Prema. Periksa scripts\repo.txt.'
    }

    return $source.FullName
}

function Install-UpdateFiles {
    param($Latest, [string]$Staged)

    if (Test-DevCheckout) {

        Write-Step 'Mengambil pembaruan (git pull)'
        Invoke-Stop -Quiet
        & git -C $root pull --ff-only | Out-Host
        if ($LASTEXITCODE -ne 0) { throw 'git pull gagal. Ada perubahan lokal yang bentrok?' }
    } else {

        $stage = Join-Path $env:TEMP "chatbot-update-$(Get-Random)"
        try {
            if (-not $Staged) {
                Write-Step 'Mengunduh versi terbaru'
                $Staged = Get-StagedUpdate $Latest $stage
                Write-Ok 'terunduh'
            }

            Write-Step 'Memasang pembaruan'
            Invoke-Stop -Quiet
            & robocopy $Staged $root /E /XD data media logs node_modules .git /XF .env /NFL /NDL /NJH /NJS /NP | Out-Host
            if ($LASTEXITCODE -ge 8) { throw "Gagal menyalin file pembaruan (robocopy $LASTEXITCODE)." }
        } finally {
            Remove-Item $stage -Recurse -Force -ErrorAction SilentlyContinue
        }
    }

    Write-Ok 'file terbaru terpasang'
}

function Get-RepoSource {
    $file = Join-Path $PSScriptRoot 'repo.txt'
    $line = if (Test-Path $file) { Get-Content $file | Where-Object { $_.Trim() -and -not $_.Trim().StartsWith('#') } | Select-Object -First 1 } else { $null }

    if (-not $line -or $line -notmatch 'github\.com[/:]([^/\s]+)/([^/\s#]+?)(?:\.git)?/?(?:\s+(\S+))?\s*$') {
        throw 'Alamat GitHub untuk update belum diatur (scripts\repo.txt). Hubungi developer.'
    }

    $branch = if ($Matches[3]) { $Matches[3] } else { 'main' }

    return @{ Owner = $Matches[1]; Repo = $Matches[2]; Branch = $branch }
}

function Invoke-LocalAiSetup {
    $script = Join-Path $PSScriptRoot 'local-ai.ps1'
    if (-not (Test-Path -LiteralPath $script)) { Write-Warn 'Skrip pembersihan AI lokal tidak ditemukan.'; return $false }
    . $script -DefineOnly
    return [bool](Remove-LocalAi | Select-Object -Last 1)
}

function Write-UpdateEnd {
    param([bool]$AiReady)
    Write-Host ''
    if ($AiReady) {
        Write-Host '  AI lokal sudah tidak dipakai. Pastikan kunci Ollama Cloud terisi dan saldo kredit tersedia lewat menu Atur AI.' -ForegroundColor Green
        Write-Host '  Tutup jendela ini, lalu klik Mulai ChatBot Prema.' -ForegroundColor Green
        return
    }

    Write-Host '  PERHATIAN: masih ada sisa AI lokal yang belum terhapus.' -ForegroundColor Yellow
    Write-Host '  Ikuti tindakan pada pesan kuning di atas, hapus sisa Ollama yang disebutkan, lalu jalankan Update lagi.' -ForegroundColor Yellow
}

function Invoke-Update {
    if (-not (Test-Admin)) {
        Write-Info 'Update butuh izin Administrator, membuka ulang...'
        Start-Process powershell -Verb RunAs -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$PSCommandPath`"", '-Action', 'update')
        return
    }

    $src = Get-RepoSource
    Write-Step "Mengecek versi terbaru ($($src.Owner)/$($src.Repo))"
    $latest = Get-LatestVersion
    if (-not $latest) {
        Write-Warn 'versi terbaru tidak terbaca (internet? repo publik?), tetap mencoba mengunduh'
        $latest = @{ Src = $src; Sha = $null }
    }

    if ($latest.Sha -and $latest.Sha -eq (Get-InstalledVersion)) {
        Write-Ok "Sudah versi terbaru ($($latest.Sha.Substring(0, 7))). Tidak ada yang perlu diperbarui."
        $aiReady = Invoke-LocalAiSetup
        Write-UpdateEnd $aiReady
        return
    }

    Install-UpdateFiles $latest

    & (Join-Path $PSHOME 'powershell.exe') -NoProfile -ExecutionPolicy Bypass -File $PSCommandPath -Action prepare -NoPause
    $aiReady = $LASTEXITCODE -ne $script:AiNotReadyExitCode
    if ($LASTEXITCODE -ne 0 -and $aiReady) { throw 'Menyiapkan versi baru gagal; lihat pesan di atas. Klik Update ChatBot Prema lagi setelah masalahnya beres.' }

    $sha = if ($latest.Sha) { $latest.Sha } elseif (Test-DevCheckout) { (& git -C $root rev-parse HEAD).Trim() } else { $null }
    Set-InstalledVersion $sha

    Write-Host ''
    $color = if ($aiReady) { 'Green' } else { 'Yellow' }
    Write-Host "  File baru terpasang$(if ($sha) { " (versi $($sha.Substring(0, 7)))" }). Bot dihentikan." -ForegroundColor $color
    Write-UpdateEnd $aiReady
}

function Get-ShortSha {
    param([string]$Sha)
    if (-not $Sha) { return '' }
    if ($Sha.Length -le 7) { return $Sha }
    return $Sha.Substring(0, 7)
}

function Write-UpdateLog {
    param([string]$Text)
    $line = "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') pembaruan otomatis: $Text`r`n"
    $script:UpdateSteps = @($script:UpdateSteps) + "$(Get-Date -Format 'HH:mm:ss') $Text"
    foreach ($name in @('pembaruan.log', 'bot.log')) {
        try {
            New-Item -ItemType Directory -Force -Path $logDir | Out-Null
            [System.IO.File]::AppendAllText((Join-Path $logDir $name), $(if ($name -eq 'bot.log') { "===== $line" } else { $line }))
        } catch {
            continue
        }
    }
}

function Write-UpdateResult {
    param([bool]$Ok, [string]$Sha, [string]$From, [string]$Reason, [bool]$RolledBack)

    $dataDir = Join-Path $root 'data'
    New-Item -ItemType Directory -Force -Path $dataDir | Out-Null
    $payload = [ordered]@{ ok = $Ok; sha = $Sha; from = $From; at = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ') }
    if (-not $Ok) {
        $payload.reason = $Reason
        $payload.rolledBack = $RolledBack
    }
    [System.IO.File]::WriteAllText((Join-Path $dataDir 'pembaruan-hasil.json'), ($payload | ConvertTo-Json -Compress))
}

function Start-BotIfStopped {
    try {
        $task = Get-Task
        if (-not $task -or $task.State -ne 'Running') {
            Start-ScheduledTask -TaskName $TaskName
            Write-UpdateLog 'bot dinyalakan lagi'
        }
    } catch {
        Write-UpdateLog "gagal menyalakan bot: $($_.Exception.Message)"
    }
}

function Get-UpdateLockPath { return Join-Path (Join-Path $root 'data') 'pembaruan.lock' }

function Test-LiveUpdateLock {
    param([string]$Path)

    if (-not $Path) { $Path = Get-UpdateLockPath }
    if (-not (Test-Path $Path)) { return $false }

    try {
        if (((Get-Date) - (Get-Item $Path).LastWriteTime).TotalMinutes -ge 30) { return $false }

        $owner = 0
        $raw = Get-Content -LiteralPath $Path -Raw -ErrorAction SilentlyContinue
        if ($raw -and $raw.Trim().StartsWith('{')) {
            try { $owner = [int](($raw | ConvertFrom-Json).pid) } catch { $owner = 0 }
        }
        if ($owner -le 0) { return $true }

        return [bool](Get-Process -Id $owner -ErrorAction SilentlyContinue)
    } catch {
        return $false
    }
}

function Release-UpdateLock {
    param([string]$Path)

    if (-not $Path) { $Path = Get-UpdateLockPath }
    Remove-Item $Path -Force -ErrorAction SilentlyContinue
}

function Wait-UpdateLock {
    param([int]$PollSeconds = 2)

    $waited = $false
    while (Test-LiveUpdateLock) {
        if (-not $waited) {
            $waited = $true
            Write-UpdateLog 'pembaruan otomatis sedang berjalan, bot ditahan sebentar'
        }
        Start-Sleep -Seconds $PollSeconds
    }
    if ($waited) { Write-UpdateLog 'pembaruan otomatis selesai, bot dinyalakan lagi' }

    return $waited
}

function Write-StartMarker {
    $dataDir = Join-Path $root 'data'
    New-Item -ItemType Directory -Force -Path $dataDir | Out-Null
    $payload = [ordered]@{ pid = $PID; at = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ') }
    [System.IO.File]::WriteAllText((Join-Path $dataDir 'pembaruan-mulai.json'), ($payload | ConvertTo-Json -Compress))
}

function Write-RunningMarker {
    $dataDir = Join-Path $root 'data'
    New-Item -ItemType Directory -Force -Path $dataDir | Out-Null
    $payload = [ordered]@{ pid = $PID; at = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ') }
    [System.IO.File]::WriteAllText((Join-Path $dataDir 'pembaruan-jalan.json'), ($payload | ConvertTo-Json -Compress))
}

function Write-RefusedMarker {
    param([string]$Reason)

    $dataDir = Join-Path $root 'data'
    New-Item -ItemType Directory -Force -Path $dataDir | Out-Null
    $payload = [ordered]@{ reason = $Reason; at = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ') }
    [System.IO.File]::WriteAllText((Join-Path $dataDir 'pembaruan-ditolak.json'), ($payload | ConvertTo-Json -Compress))
}

function Wait-BotExit {
    param([int]$Seconds = 60)

    for ($i = 0; $i -lt $Seconds; $i++) {
        if (-not @(Get-BotProcesses).Count) { return $true }
        Start-Sleep -Seconds 1
    }

    return -not @(Get-BotProcesses).Count
}

function Invoke-AutoUpdate {
    $dataDir = Join-Path $root 'data'
    $lockFile = Join-Path $dataDir 'pembaruan.lock'
    $backupDir = Join-Path $dataDir 'kode-sebelumnya'
    $stageDir = Join-Path $dataDir 'pembaruan-siap'
    $previous = Get-InstalledVersion
    $held = $false

    try {
        Write-StartMarker

        if (Test-DevCheckout) {
            Write-UpdateLog 'dilewati: folder developer (git)'
            Write-RefusedMarker 'folder developer, pembaruan otomatis dilewati'
            return
        }
        if (-not (Test-Admin)) {
            Write-UpdateLog 'dilewati: butuh hak Administrator'
            Write-RefusedMarker 'pembaruan otomatis butuh hak Administrator'
            return
        }
        if (Test-LiveUpdateLock $lockFile) {
            Write-UpdateLog 'dilewati: pembaruan lain masih berjalan'
            Write-RefusedMarker 'pembaruan lain sedang berjalan'
            return
        }
        Remove-Item $lockFile -Force -ErrorAction SilentlyContinue

        New-Item -ItemType Directory -Force -Path $dataDir | Out-Null
        $lock = [ordered]@{ pid = $PID; at = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ') }
        Set-Content -LiteralPath $lockFile -Value ($lock | ConvertTo-Json -Compress) -Encoding ascii
        $held = $true

        $latest = Get-LatestVersion
        if (-not $latest -or -not $latest.Sha) {
            Write-UpdateLog 'tidak ada versi baru'
            Write-RefusedMarker 'versi terbaru tidak bisa dibaca'
            return
        }
        if ($latest.Sha -eq $previous) {
            Write-UpdateLog 'tidak ada versi baru'
            Write-RefusedMarker 'sudah versi terbaru'
            return
        }

        $staged = $null
        try {
            Write-UpdateLog "mengunduh versi baru $(Get-ShortSha $latest.Sha) selagi bot masih berjalan"
            $staged = Get-StagedUpdate $latest $stageDir
            Write-UpdateLog 'unduhan diperiksa dan siap dipasang'
        } catch {
            $why = "unduhan versi baru gagal, bot tidak dimatikan: $($_.Exception.Message)"
            Write-UpdateLog $why
            Remove-Item $stageDir -Recurse -Force -ErrorAction SilentlyContinue
            Write-RefusedMarker $why
            return
        }

        Write-RunningMarker
        Write-UpdateLog "versi baru $(Get-ShortSha $latest.Sha) disiapkan"

        if (-not (Wait-BotExit -Seconds $script:BotExitWaitSeconds)) {
            Write-UpdateLog 'bot belum berhenti; bot dihentikan paksa sebelum memasang'
        }

        Remove-Item $backupDir -Recurse -Force -ErrorAction SilentlyContinue
        New-Item -ItemType Directory -Force -Path $backupDir | Out-Null
        & robocopy $root $backupDir /MIR /XD data media logs node_modules .git /XF .env /NFL /NDL /NJH /NJS /NP | Out-Null
        if ($LASTEXITCODE -ge 8) { throw "Gagal menyalin kode lama (robocopy $LASTEXITCODE)." }
        Write-UpdateLog 'kode lama disalin ke data\kode-sebelumnya'

        $healthy = $false
        $reason = ''
        try {
            Install-UpdateFiles $latest $staged
            Initialize-Bot | Out-Null
            Release-UpdateLock $lockFile
            $held = $false
            Start-ScheduledTask -TaskName $TaskName
            $healthy = [bool](Wait-Health -Seconds 90)
            if (-not $healthy) { $reason = 'versi baru tidak menjawab dalam 90 detik' }
        } catch {
            $reason = $_.Exception.Message
        }

        if ($healthy) {
            Set-InstalledVersion $latest.Sha
            Write-UpdateResult -Ok $true -Sha $latest.Sha -From $previous
            Write-UpdateLog "selesai: versi $(Get-ShortSha $latest.Sha) berjalan"
            return
        }

        Write-UpdateLog "gagal: $reason"
        try { Invoke-Stop -Quiet } catch { Write-UpdateLog "gagal menghentikan bot: $($_.Exception.Message)" }

        $restored = $false
        try {
            & robocopy $backupDir $root /MIR /XD data media logs node_modules .git /XF .env /NFL /NDL /NJH /NJS /NP | Out-Null
            if ($LASTEXITCODE -ge 8) { throw "Gagal mengembalikan kode lama (robocopy $LASTEXITCODE)." }
            $restored = $true
            Initialize-Bot | Out-Null
        } catch {
            Write-UpdateLog "pengembalian kode lama gagal: $($_.Exception.Message)"
        }

        try {
            Release-UpdateLock $lockFile
            $held = $false
            Start-ScheduledTask -TaskName $TaskName
        } catch {
            Write-UpdateLog "gagal menyalakan bot: $($_.Exception.Message)"
        }

        $rolledBack = $restored -and [bool](Wait-Health -Seconds 90)
        Write-UpdateResult -Ok $false -Sha $latest.Sha -From $previous -Reason $reason -RolledBack $rolledBack
        Write-UpdateLog "kembali ke versi lama: $rolledBack"
    } catch {
        $stopped = $_.Exception.Message
        $detail = "$($_.Exception.GetType().FullName): $stopped | di: $($_.InvocationInfo.PositionMessage -replace '\s+', ' ') | tahap terakhir: $((@($script:UpdateSteps) | Select-Object -Last 4) -join ' ; ')"
        Write-UpdateLog "berhenti: $detail"
        try {
            $sha = if ($latest -and $latest.Sha) { $latest.Sha } else { $null }
            Write-UpdateResult -Ok $false -Sha $sha -From $previous -Reason "pembaruan berhenti di tengah jalan: $detail" -RolledBack $false
        } catch {
            Write-UpdateLog "laporan kegagalan tidak bisa ditulis: $($_.Exception.Message)"
        }
    } finally {
        if ($held) { Release-UpdateLock $lockFile }
        Remove-Item $stageDir -Recurse -Force -ErrorAction SilentlyContinue
        Start-BotIfStopped
    }
}

function Show-Menu {
    while ($true) {
        Write-Host ''
        Write-Host '  ChatBot Prema' -ForegroundColor White
        Write-Host '  -------------' -ForegroundColor DarkGray
        Write-Host '  1. Jalankan di jendela ini   (untuk scan QR / uji coba)'
        Write-Host '  2. Pasang auto-start         (jalan sendiri setiap PC menyala)'
        Write-Host '  3. Hentikan bot'
        Write-Host '  4. Status'
        Write-Host '  5. Buka halaman QR'
        Write-Host '  6. Lihat log'
        Write-Host '  7. Copot auto-start'
        Write-Host '  0. Keluar'
        $choice = Read-Host '  Pilih'

        try {
            switch ($choice) {
                '1' { Invoke-Start }
                '2' { Invoke-Install }
                '3' { Invoke-Stop }
                '4' { Invoke-Status }
                '5' { Start-Process (Get-Url) }
                '6' { Invoke-Log }
                '7' { Invoke-Uninstall }
                '0' { return }
                default { Write-Warn 'pilihan tidak dikenal' }
            }
        } catch {
            Write-Host "    GAGAL: $($_.Exception.Message)" -ForegroundColor Red
        }
    }
}

function Disable-QuickEdit {
    try {
        if (-not ('ChatBotConsole' -as [type])) {
            Add-Type -Name ChatBotConsole -Namespace '' -MemberDefinition @'
[DllImport("kernel32.dll")] public static extern IntPtr GetStdHandle(int handle);
[DllImport("kernel32.dll")] public static extern bool GetConsoleMode(IntPtr handle, out uint mode);
[DllImport("kernel32.dll")] public static extern bool SetConsoleMode(IntPtr handle, uint mode);
'@
        }

        $stdin = [ChatBotConsole]::GetStdHandle(-10)
        $mode = 0
        if ([ChatBotConsole]::GetConsoleMode($stdin, [ref]$mode)) {

            [ChatBotConsole]::SetConsoleMode($stdin, (($mode -band (-bnot 0x40)) -bor 0x80)) | Out-Null
        }
    } catch {

    }
}

if (-not $DefineOnly) {
    if ($Action -ne 'service') { Disable-QuickEdit }

    try {
        switch ($Action) {
            'menu' { Show-Menu }
            'mulai' { Invoke-Mulai }
            'update' { Invoke-Update; Read-Host "`n  Tekan Enter untuk menutup" | Out-Null }
            'start' { Invoke-Start }
            'install' { Invoke-Install; if (-not $NoPause) { Read-Host "`n  Tekan Enter untuk menutup" | Out-Null } }
            'prepare' {
                Initialize-Bot | Out-Null
                if (-not (Invoke-LocalAiSetup)) { exit $script:AiNotReadyExitCode }
            }
            'stop' { Invoke-Stop }
            'status' { Invoke-Status }
            'open' { Start-Process (Get-Url) }
            'log' { Invoke-Log }
            'uninstall' { Invoke-Uninstall; Read-Host "`n  Tekan Enter untuk menutup" | Out-Null }
            'service' { Invoke-Service }
            'autoupdate' { Invoke-AutoUpdate }
        }
    } catch {
        Write-Host "`n  GAGAL: $($_.Exception.Message)" -ForegroundColor Red
        if ($Action -ne 'service' -and -not $NoPause) { Read-Host '  Tekan Enter untuk menutup' | Out-Null }
        exit 1
    }
}
