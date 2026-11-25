$ErrorActionPreference = 'Stop'

Write-Host '=== SnapgentV3 Chrome Extension Persistence Fix ===' -ForegroundColor Cyan

# 1. Tutup semua proses Chrome yang masih berjalan agar file Preferences tidak terkunci
$chromeProcs = Get-Process -Name 'chrome' -ErrorAction SilentlyContinue
if ($chromeProcs) {
    Write-Host 'Menutup proses Google Chrome yang aktif...' -ForegroundColor Yellow
    $chromeProcs | Stop-Process -Force -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 2
}

# 2. Backup dan reset file Secure Preferences yang korup di semua profil Chrome
$userDataDir = Join-Path $env:LOCALAPPDATA 'Google\Chrome\User Data'
if (Test-Path -LiteralPath $userDataDir) {
    $profiles = Get-ChildItem -Path $userDataDir -Directory | Where-Object { $_.Name -eq 'Default' -or $_.Name -like 'Profile *' }
    foreach ($prof in $profiles) {
        $secPref = Join-Path $prof.FullName 'Secure Preferences'
        if (Test-Path -LiteralPath $secPref -PathType Leaf) {
            $backupPath = "$secPref.bak_$(Get-Date -Format 'yyyyMMdd_HHmmss')"
            Copy-Item -LiteralPath $secPref -Destination $backupPath -Force
            Remove-Item -LiteralPath $secPref -Force
            Write-Host "[OK] Reset Secure Preferences pada profil: $($prof.Name)" -ForegroundColor Green
        }
    }
} else {
    Write-Host '[INFO] Folder User Data Chrome tidak ditemukan di lokasi standar.' -ForegroundColor Yellow
}

# 3. Pastikan Native Messaging Host terdaftar dengan benar di Windows Registry
$nativeHostScript = Join-Path $PSScriptRoot 'native_host.py'
if (Test-Path -LiteralPath $nativeHostScript -PathType Leaf) {
    $pyCmd = Get-Command python.exe -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($pyCmd) {
        & $pyCmd.Source $nativeHostScript --install --browser chrome
    }
}

$extPath = Join-Path $PSScriptRoot 'snapgent-extension'
Write-Host ''
Write-Host 'Selesai! Langkah terakhir (cukup 1 kali):' -ForegroundColor Cyan
Write-Host '1. Buka Google Chrome dan masuk ke: chrome://extensions'
Write-Host '2. Aktifkan Developer mode di pojok kanan atas'
Write-Host "3. Klik 'Load unpacked' dan pilih folder: $extPath"
Write-Host '4. Tutup Chrome normal (Ctrl+Shift+Q) lalu coba restart laptop untuk memastikan extension tetap tersimpan.'
Read-Host 'Tekan Enter untuk keluar'
