param(
    [switch]$DefineOnly,
    [string]$Model = 'llama3.2:3b',
    [int]$TimeoutSeconds = 180
)

try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch { }

$script:LocalAi = @{
    InstallerUrl = 'https://ollama.com/download/OllamaSetup.exe'
    ReleaseApi   = 'https://api.github.com/repos/ollama/ollama/releases/latest'
    ApiBase      = 'http://127.0.0.1:11434'
    BotHost      = 'http://127.0.0.1:11434'
    MinFreeGb    = 10
    BootTask     = 'ChatBot Prema - Ollama'
    Registrar    = { param($Definition) Register-ScheduledTask @Definition | Out-Null }
    DataDir      = Join-Path (Split-Path -Parent $PSScriptRoot) 'data'
}

function Get-LocalAiPlan {
    param([bool]$ExeFound, [bool]$ApiUp, [bool]$ModelReady)
    $plan = @('cek')
    if (-not $ExeFound) { $plan += @('unduh', 'verifikasi', 'pasang') }
    if (-not $ApiUp) { $plan += 'jalankan' }
    if (-not $ModelReady) { $plan += 'model' }
    $plan += @('uji', 'boot', 'atur')
    return $plan
}

function Get-OllamaExe {
    $candidates = @()
    if ($env:LOCALAPPDATA) { $candidates += (Join-Path $env:LOCALAPPDATA 'Programs\Ollama\ollama.exe') }
    foreach ($path in $candidates) { if (Test-Path -LiteralPath $path) { return $path } }
    $found = Get-Command ollama -ErrorAction SilentlyContinue
    if ($found -and $found.Source) { return $found.Source }
    return $null
}

function Get-ModelsDir {
    if ($env:OLLAMA_MODELS) { return $env:OLLAMA_MODELS }
    return (Join-Path $env:USERPROFILE '.ollama\models')
}

function New-OllamaBootScript {
    param([string]$Exe, [string]$ModelsDir)
    $lines = @(
        '@echo off',
        'set "OLLAMA_HOST=127.0.0.1:11434"',
        "set `"OLLAMA_MODELS=$ModelsDir`"",
        "`"$Exe`" serve"
    )
    return (($lines -join "`r`n") + "`r`n")
}

function Write-OllamaBootScript {
    param([string]$Exe, [string]$ModelsDir)
    $dir = $script:LocalAi.DataDir
    if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    $target = Join-Path $dir 'ollama-boot.cmd'
    $oem = [Text.Encoding]::GetEncoding([Globalization.CultureInfo]::CurrentCulture.TextInfo.OEMCodePage)
    [IO.File]::WriteAllText($target, (New-OllamaBootScript $Exe $ModelsDir), $oem)
    return $target
}

function Register-OllamaBootTask {
    param([string]$Exe)
    if (-not $Exe) { throw 'ollama.exe tidak ditemukan.' }
    $cmdFile = Write-OllamaBootScript $Exe (Get-ModelsDir)
    $action = New-ScheduledTaskAction -Execute (Join-Path $env:SystemRoot 'System32\cmd.exe') -Argument "/C `"$cmdFile`""
    $trigger = New-ScheduledTaskTrigger -AtStartup
    $principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -RestartCount 20 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
    $definition = @{ TaskName = $script:LocalAi.BootTask; Action = $action; Trigger = $trigger; Principal = $principal; Settings = $settings; Force = $true }
    & $script:LocalAi.Registrar $definition
    return $cmdFile
}

function Remove-OllamaLoginItem {
    param([string]$StartupDir = [Environment]::GetFolderPath('Startup'))
    $removed = 0
    if ($StartupDir -and (Test-Path -LiteralPath $StartupDir)) {
        $shortcut = Join-Path $StartupDir 'Ollama.lnk'
        if (Test-Path -LiteralPath $shortcut) {
            Remove-Item -LiteralPath $shortcut -Force -ErrorAction SilentlyContinue
            $removed = 1
        }
    }
    return $removed
}

function Start-OllamaWhenInstalled {
    $exe = Get-OllamaExe
    if (-not $exe) { return 'tidak-terpasang' }
    if (Get-OllamaTags) { return 'sudah-jalan' }
    Start-Process -FilePath $exe -ArgumentList 'serve' -WindowStyle Hidden
    return 'dinyalakan'
}

function Get-OllamaTags {
    try { return Invoke-RestMethod -Uri "$($script:LocalAi.ApiBase)/api/tags" -TimeoutSec 4 } catch { return $null }
}

function Test-ModelReady {
    param($Tags, [string]$Name)
    if (-not $Tags -or -not $Tags.models) { return $false }
    $wanted = $Name.ToLowerInvariant()
    foreach ($item in $Tags.models) {
        $have = [string]$item.name
        if ($have.ToLowerInvariant() -eq $wanted) { return $true }
        if ($wanted -notmatch ':' -and $have.ToLowerInvariant() -eq "${wanted}:latest") { return $true }
    }
    return $false
}

function Get-FreeGb {
    param([string]$Path)
    try {
        $root = [IO.Path]::GetPathRoot([IO.Path]::GetFullPath($Path))
        $drive = New-Object IO.DriveInfo $root
        return [math]::Round($drive.AvailableFreeSpace / 1GB, 1)
    } catch { return 999 }
}

function Read-OfficialInstaller {
    param($Release)
    if (-not $Release -or -not $Release.tag_name -or -not $Release.assets) { return $null }
    $asset = @($Release.assets) | Where-Object { $_.name -eq 'OllamaSetup.exe' } | Select-Object -First 1
    if (-not $asset) { return $null }
    $digest = [string]$asset.digest
    $sha = $null
    if ($digest -match '^sha256:([0-9a-fA-F]{64})$') { $sha = $Matches[1].ToLowerInvariant() }
    return [pscustomobject]@{
        Tag    = [string]$Release.tag_name
        Url    = "https://github.com/ollama/ollama/releases/download/$($Release.tag_name)/OllamaSetup.exe"
        Sha256 = $sha
        Size   = [int64]$asset.size
    }
}

function Get-OfficialInstaller {
    try {
        $release = Invoke-RestMethod -Uri $script:LocalAi.ReleaseApi -Headers @{ 'User-Agent' = 'ChatBotPrema-Update' } -TimeoutSec 20
        return Read-OfficialInstaller $release
    } catch { return $null }
}

function Get-FileSha256 {
    param([string]$File)
    return (Get-FileHash -LiteralPath $File -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Get-TrustVerdict {
    param([bool]$DigestKnown, [bool]$DigestMatches, [bool]$SignatureValid, [bool]$SignerIsOllama)
    if ($DigestKnown -and -not $DigestMatches) { return [pscustomobject]@{ Ok = $false; Why = 'Sidik jari (SHA-256) file tidak sama dengan yang diumumkan Ollama di GitHub: file rusak atau diubah.' } }
    if ($DigestKnown -and $DigestMatches -and $SignatureValid) { return [pscustomobject]@{ Ok = $true; Why = 'sidik jari cocok dan tanda tangan digital sah' } }
    if ($DigestKnown -and $DigestMatches) { return [pscustomobject]@{ Ok = $true; Why = 'sidik jari cocok dengan rilis resmi Ollama di GitHub' } }
    if ($SignatureValid -and $SignerIsOllama) { return [pscustomobject]@{ Ok = $true; Why = 'tanda tangan digital Ollama sah (sidik jari rilis tidak terbaca)' } }
    return [pscustomobject]@{ Ok = $false; Why = 'Sidik jari rilis tidak terbaca dan tanda tangan digital Ollama tidak sah.' }
}

function Save-Installer {
    param([string]$Target, [string]$Url, [int64]$MinBytes = 50MB)
    $dir = Split-Path -Parent $Target
    if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    $curl = Join-Path $env:SystemRoot 'System32\curl.exe'
    if (-not (Test-Path -LiteralPath $curl)) { throw 'curl.exe tidak ada di Windows ini (butuh Windows 10 22H2 atau lebih baru).' }
    for ($try = 1; $try -le 4; $try++) {
        & $curl --location --proto '=https' --proto-redir '=https' --max-redirs 5 --continue-at - --retry 3 --retry-delay 5 --connect-timeout 30 --speed-limit 1000 --speed-time 60 --output $Target $Url
        if ($LASTEXITCODE -eq 0 -and (Test-Path -LiteralPath $Target) -and (Get-Item -LiteralPath $Target).Length -ge $MinBytes) { return }
        Write-Host "    unduhan terputus, mencoba lagi ($try dari 4)..." -ForegroundColor Yellow
        Start-Sleep -Seconds (5 * $try)
    }
    throw 'Unduhan pemasang Ollama gagal setelah 4 percobaan. Cek internet PC, lalu klik Update lagi (unduhan dilanjutkan, bukan mulai dari nol).'
}

function Test-InstallerSignature {
    param([string]$File)
    try {
        $signature = Get-AuthenticodeSignature -LiteralPath $File
        if ($signature.Status -ne 'Valid') { return $false }
        return ([string]$signature.SignerCertificate.Subject) -match 'Ollama'
    } catch { return $false }
}

function Test-SignatureValid {
    param([string]$File)
    try { return ((Get-AuthenticodeSignature -LiteralPath $File).Status -eq 'Valid') } catch { return $false }
}

function Install-OllamaApp {
    param([string]$Installer)
    $process = Start-Process -FilePath $Installer -ArgumentList @('/VERYSILENT', '/SP-', '/NORESTART', '/SUPPRESSMSGBOXES') -PassThru
    if (-not $process.WaitForExit(600000)) { throw 'Pemasangan Ollama lebih dari 10 menit dan dihentikan menunggu.' }
    for ($i = 0; $i -lt 30; $i++) {
        if (Get-OllamaExe) { return }
        Start-Sleep -Seconds 2
    }
    throw "Pemasang Ollama selesai tetapi ollama.exe tidak ditemukan. Jalankan file ini sekali secara manual: $Installer"
}

function Wait-OllamaApi {
    param([int]$Seconds)
    $until = (Get-Date).AddSeconds($Seconds)
    while ((Get-Date) -lt $until) {
        if (Get-OllamaTags) { return $true }
        Start-Sleep -Seconds 2
    }
    return $false
}

function Start-OllamaServer {
    param([string]$Exe)
    if (Wait-OllamaApi 45) { return }
    Start-Process -FilePath $Exe -ArgumentList 'serve' -WindowStyle Hidden
    if (-not (Wait-OllamaApi 90)) { throw 'Server Ollama tidak menjawab di 127.0.0.1:11434 setelah dinyalakan. Buka aplikasi Ollama dari menu Start, lalu klik Update lagi.' }
}

function Install-LocalModel {
    param([string]$Exe, [string]$Name)
    for ($try = 1; $try -le 3; $try++) {
        & $Exe pull $Name
        if ($LASTEXITCODE -eq 0 -and (Test-ModelReady (Get-OllamaTags) $Name)) { return }
        Write-Host "    unduhan model terputus, mencoba lagi ($try dari 3)..." -ForegroundColor Yellow
        Start-Sleep -Seconds (5 * $try)
    }
    throw "Model $Name gagal diunduh. Cek internet dan ruang disk, lalu klik Update lagi (unduhan dilanjutkan)."
}

function Test-LocalModelAnswers {
    param([string]$Name)
    $body = @{ model = $Name; stream = $false; format = 'json'; keep_alive = '30m'; options = @{ num_predict = 24; temperature = 0 }; messages = @(@{ role = 'user'; content = 'Balas hanya dengan {"ok": true}' }) } | ConvertTo-Json -Depth 6
    $watch = [Diagnostics.Stopwatch]::StartNew()
    $reply = Invoke-RestMethod -Uri "$($script:LocalAi.ApiBase)/api/chat" -Method Post -ContentType 'application/json' -Body $body -TimeoutSec 600
    $watch.Stop()
    if (-not $reply.message -or -not ([string]$reply.message.content).Trim()) { throw 'Model terpasang tetapi tidak membalas apa pun.' }
    return [math]::Round($watch.Elapsed.TotalSeconds, 1)
}

function Write-LocalAiMarker {
    param([string]$Name, [int]$Seconds)
    $dir = $script:LocalAi.DataDir
    if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    $payload = [ordered]@{ host = $script:LocalAi.BotHost; model = $Name; timeoutSeconds = $Seconds; at = (Get-Date).ToString('s') } | ConvertTo-Json
    $target = Join-Path $dir 'local-ai.json'
    [IO.File]::WriteAllText($target, $payload, (New-Object Text.UTF8Encoding $false))
    return $target
}

function Install-LocalAi {
    param([string]$Name = $Model, [int]$Seconds = $TimeoutSeconds)
    $ok = $false
    try {
        Write-Host ''
        Write-Host "==> Menyiapkan AI lokal gratis ($Name)" -ForegroundColor Cyan

        if ($env:OS -ne 'Windows_NT') { throw 'Pemasangan otomatis hanya untuk Windows.' }
        $free = Get-FreeGb $env:USERPROFILE
        if ($free -lt $script:LocalAi.MinFreeGb) { throw "Ruang disk kurang: tersisa $free GB, butuh sekitar $($script:LocalAi.MinFreeGb) GB (Ollama + model). Kosongkan disk, lalu klik Update lagi." }

        $exe = Get-OllamaExe
        $tags = Get-OllamaTags
        $plan = Get-LocalAiPlan -ExeFound ([bool]$exe) -ApiUp ([bool]$tags) -ModelReady (Test-ModelReady $tags $Name)
        Write-Host "    Langkah: $($plan -join ' > ')" -ForegroundColor Gray

        if ($plan -contains 'unduh') {
            $installer = Join-Path $script:LocalAi.DataDir 'installer\OllamaSetup.exe'
            $official = Get-OfficialInstaller
            $url = if ($official) { $official.Url } else { $script:LocalAi.InstallerUrl }
            $minBytes = if ($official -and $official.Size -gt 0) { $official.Size } else { 50MB }
            Write-Host '    Mengunduh pemasang Ollama (sekitar 1,9 GB, bisa belasan menit; bila terputus dilanjutkan)...' -ForegroundColor Gray
            Save-Installer $installer $url $minBytes
            Write-Host '    Memeriksa keaslian pemasang (sidik jari SHA-256 dan tanda tangan digital)...' -ForegroundColor Gray
            $known = [bool]($official -and $official.Sha256)
            $matches256 = $known -and ((Get-FileSha256 $installer) -eq $official.Sha256)
            $verdict = Get-TrustVerdict -DigestKnown $known -DigestMatches $matches256 -SignatureValid (Test-SignatureValid $installer) -SignerIsOllama (Test-InstallerSignature $installer)
            if (-not $verdict.Ok) {
                Remove-Item -LiteralPath $installer -Force -ErrorAction SilentlyContinue
                throw "Pemasang yang diunduh TIDAK dijalankan: $($verdict.Why) Unduh manual dari ollama.com/download."
            }
            Write-Host "    Pemasang asli: $($verdict.Why)." -ForegroundColor Green
            Write-Host '    Memasang Ollama...' -ForegroundColor Gray
            Install-OllamaApp $installer
            Remove-Item -LiteralPath $installer -Force -ErrorAction SilentlyContinue
            $exe = Get-OllamaExe
        }
        if ($plan -contains 'jalankan') {
            Write-Host '    Menyalakan server Ollama...' -ForegroundColor Gray
            Start-OllamaServer $exe
        }
        if ($plan -contains 'model' -and -not (Test-ModelReady (Get-OllamaTags) $Name)) {
            Write-Host "    Mengunduh model $Name (sekitar 2 GB)..." -ForegroundColor Gray
            Install-LocalModel $exe $Name
        }

        Write-Host '    Menguji satu balasan (pertama kali bisa lama karena model dimuat ke memori)...' -ForegroundColor Gray
        $took = Test-LocalModelAnswers $Name
        Write-Host "    Balasan uji selesai dalam $took detik." -ForegroundColor Green
        if ($took -gt 90) { Write-Host '    Catatan: komputer ini lambat untuk AI lokal. Balasan ke pelanggan bisa memakan waktu lama.' -ForegroundColor Yellow }

        $marker = Write-LocalAiMarker $Name $Seconds

        try {
            $null = Register-OllamaBootTask (Get-OllamaExe)
            $null = Remove-OllamaLoginItem
            Write-Host '    Ollama akan menyala sendiri saat komputer dihidupkan, tanpa perlu login.' -ForegroundColor Green
        } catch {
            Write-Host "    Ollama belum diatur menyala saat komputer boot: $($_.Exception.Message)" -ForegroundColor Yellow
            Write-Host '    Mulai ChatBot Prema tetap menyalakannya. Klik Update lagi untuk mencoba mengatur ulang.' -ForegroundColor Yellow
        }
        Write-Host "    AI lokal siap. Bot memakainya saat Mulai ChatBot Prema dijalankan ($($script:LocalAi.BotHost), model $Name)." -ForegroundColor Green
        $ok = $true
    } catch {
        Write-Host "    AI lokal belum siap: $($_.Exception.Message)" -ForegroundColor Yellow
        Write-Host '    Bot tetap bisa dipakai dengan pengaturan AI yang lama. Klik Update lagi setelah masalahnya beres.' -ForegroundColor Yellow
    }
    return $ok
}

if ($DefineOnly) { return }
$null = Install-LocalAi
