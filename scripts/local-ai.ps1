param([switch]$DefineOnly)

$script:LocalAi = @{
    BootTask = 'ChatBot Prema - Ollama'
    DataDir = Join-Path (Split-Path -Parent $PSScriptRoot) 'data'
    UnregisterTask = { param($Name) Unregister-ScheduledTask -TaskName $Name -Confirm:$false -ErrorAction Stop }
    StopProcess = { param($Process) Stop-Process -Id $Process.Id -Force -ErrorAction Stop }
    Uninstall = { param($File) $process = Start-Process -FilePath $File -ArgumentList '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART' -PassThru -ErrorAction Stop; if (-not $process.WaitForExit(120000)) { throw 'uninstaller timeout' } }
    RemoveModel = { param($Exe) $process = Start-Process -FilePath $Exe -ArgumentList @('rm', 'llama3.2:3b') -PassThru -NoNewWindow -ErrorAction Stop; if (-not $process.WaitForExit(60000)) { throw 'model removal timeout' } }
    RemoveInstallFolder = { param($Folder) Remove-Item -LiteralPath $Folder -Recurse -Force -ErrorAction Stop }
    WaitGone = { param($Path) for ($i = 0; $i -lt 30 -and (Test-Path -LiteralPath $Path); $i++) { Start-Sleep -Seconds 2 } }
    ApiUp = { try { $null = Invoke-RestMethod -Uri 'http://127.0.0.1:11434/api/tags' -TimeoutSec 3; $true } catch { $false } }
    Processes = { Get-CimInstance Win32_Process -ErrorAction Stop }
    TaskExists = { param($Name) [bool](Get-ScheduledTask -TaskName $Name -ErrorAction SilentlyContinue) }
    Exists = { param($Path) Test-Path -LiteralPath $Path }
    RemoveFile = { param($Path) Remove-Item -LiteralPath $Path -Force -ErrorAction Stop }
    StartupDir = { [Environment]::GetFolderPath('Startup') }
}

function Get-OllamaModelsFromBootFile {
    param([string]$Path)
    try {
        if (-not (& $script:LocalAi.Exists $Path)) { return $null }
        $content = [IO.File]::ReadAllText($Path)
        if ($content -match '(?im)^\s*set\s+"?OLLAMA_MODELS=([^"\r\n]*)') { return $Matches[1].Trim() }
    } catch { }
    return $null
}

function Remove-LocalAi {
    $folder = Join-Path $env:LOCALAPPDATA 'Programs\Ollama'
    $exe = Join-Path $folder 'ollama.exe'
    $boot = Join-Path $script:LocalAi.DataDir 'ollama-boot.cmd'
    $bootModels = Get-OllamaModelsFromBootFile $boot
    if ($bootModels -match '^(?<profile>.+?)\\\.ollama\\models\\?$') {
        $ownerFolder = Join-Path $Matches['profile'] 'AppData\Local\Programs\Ollama'
        $ownerExe = Join-Path $ownerFolder 'ollama.exe'
        $ownerHasIt = $false
        try { $ownerHasIt = [bool](& $script:LocalAi.Exists $ownerExe) } catch { }
        $hereHasIt = $false
        try { $hereHasIt = [bool](& $script:LocalAi.Exists $exe) } catch { }
        if ($ownerHasIt -and -not $hereHasIt) { $folder = $ownerFolder; $exe = $ownerExe }
    }
    $local = Join-Path $script:LocalAi.DataDir 'local-ai.json'
    $applied = Join-Path $script:LocalAi.DataDir 'local-ai.applied.json'
    $clean = $true
    $remaining = [Collections.Generic.List[string]]::new()
    $task = $false
    $exeFound = $false
    $bootFound = $false
    $localFound = $false
    $appliedFound = $false
    try { $task = [bool](& $script:LocalAi.TaskExists $script:LocalAi.BootTask) } catch { $clean = $false; $remaining.Add("tugas terjadwal '$($script:LocalAi.BootTask)' tidak dapat diperiksa") }
    foreach ($entry in @(@('exeFound', $exe), @('bootFound', $boot), @('localFound', $local), @('appliedFound', $applied))) {
        try { Set-Variable -Name $entry[0] -Value ([bool](& $script:LocalAi.Exists $entry[1])) -Scope Local } catch { $clean = $false; $remaining.Add("$($entry[1]) tidak dapat diperiksa") }
    }
    $found = $task -or $exeFound -or $bootFound -or $localFound -or $appliedFound

    try {
        if (-not $found) { Write-Host 'Tidak ada AI lokal di PC ini.' -ForegroundColor Gray }
        if ($found) {
        if ($task) { try { & $script:LocalAi.UnregisterTask $script:LocalAi.BootTask } catch { $clean = $false; $remaining.Add("tugas terjadwal '$($script:LocalAi.BootTask)'") } }
        if ($bootFound) { try { & $script:LocalAi.RemoveFile $boot } catch { $clean = $false; $remaining.Add($boot) } }

        if ($exeFound -and (& $script:LocalAi.ApiUp)) {
            try { & $script:LocalAi.RemoveModel $exe } catch { }
        }

        if ($exeFound) {
            try {
                $prefix = [IO.Path]::GetFullPath($folder).TrimEnd('\') + '\'
                foreach ($process in (& $script:LocalAi.Processes)) {
                    $path = [string]$process.ExecutablePath
                    if ($path -and $path.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) {
                        try { & $script:LocalAi.StopProcess $process } catch { $clean = $false; $remaining.Add("proses $($process.Name) ($path)") }
                    }
                }
            } catch { $clean = $false; $remaining.Add("proses Ollama di $folder (tidak dapat diperiksa)") }

            $uninstaller = Join-Path $folder 'unins000.exe'
            if (& $script:LocalAi.Exists $uninstaller) {
                try { & $script:LocalAi.Uninstall $uninstaller } catch { $clean = $false; $remaining.Add("pencopot resmi $uninstaller gagal atau melewati batas 120 detik") }
            } else {
                try { & $script:LocalAi.RemoveInstallFolder $folder } catch { $clean = $false; $remaining.Add("folder pemasangan $folder") }
            }
            try { & $script:LocalAi.WaitGone $exe } catch { }
        }

        try {
            $startup = & $script:LocalAi.StartupDir
            if ($startup) {
                $shortcut = Join-Path $startup 'Ollama.lnk'
                if (& $script:LocalAi.Exists $shortcut) { & $script:LocalAi.RemoveFile $shortcut }
            }
        } catch { $clean = $false; $remaining.Add('pintasan Startup\Ollama.lnk') }

        foreach ($path in @($local, $applied)) {
            try { if (& $script:LocalAi.Exists $path) { & $script:LocalAi.RemoveFile $path } } catch { $clean = $false; $remaining.Add($path) }
        }
        if (& $script:LocalAi.Exists $exe) { $clean = $false; $remaining.Add("$exe masih ada") }
        if (& $script:LocalAi.TaskExists $script:LocalAi.BootTask) { $clean = $false; $remaining.Add("tugas terjadwal '$($script:LocalAi.BootTask)' masih ada") }
        foreach ($path in @($boot, $local, $applied)) {
            if (& $script:LocalAi.Exists $path) { $clean = $false; $remaining.Add("$path masih ada") }
        }
        if (-not $clean) {
            foreach ($item in ($remaining | Select-Object -Unique)) { Write-Host "Peringatan: $item masih tersisa. Hapus atau tutup item tersebut, lalu jalankan Update lagi." -ForegroundColor Yellow }
        }
        }
    } catch {
        $clean = $false
        Write-Host "Peringatan: pembersihan AI lokal gagal: $($_.Exception.Message). Perbaiki item tersebut lalu jalankan Update lagi." -ForegroundColor Yellow
    }
    return [bool]$clean
}

if ($DefineOnly) { return }
$null = Remove-LocalAi
