# Installs the local download helper (native messaging host) for the
# YT Downloader Chrome extension. Current user only; no admin rights needed.
#   1. creates host\.venv and installs yt-dlp, ffmpeg (imageio-ffmpeg) and deno
#   2. registers host\com.ytdownloader.host.json with Chrome (HKCU registry)
# Safe to run again; it also updates yt-dlp.

$ErrorActionPreference = 'Stop'
$HostName   = 'com.ytdownloader.host'
$Root       = Split-Path -Parent $MyInvocation.MyCommand.Path
$HostDir    = Join-Path $Root 'host'
$Venv       = Join-Path $HostDir '.venv'
$VenvPython = Join-Path $Venv 'Scripts\python.exe'
$Manifest   = Join-Path $HostDir "$HostName.json"
$RegKey     = "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$HostName"

function Write-Step($text) { Write-Host "`n==> $text" -ForegroundColor Cyan }

function Find-Python {
    $candidates = @(
        @{ Exe = 'py';      Args = @('-3') },
        @{ Exe = 'python';  Args = @() },
        @{ Exe = 'python3'; Args = @() }
    )
    foreach ($c in $candidates) {
        if (-not (Get-Command $c.Exe -ErrorAction SilentlyContinue)) { continue }
        try {
            $out = & $c.Exe @($c.Args) -c 'import sys; print(sys.version_info >= (3, 10)); print(sys.executable)' 2>$null
        } catch { continue }
        if ($LASTEXITCODE -eq 0 -and $out -and $out[0] -eq 'True') { return $out[1] }
    }
    return $null
}

function Test-VenvPython {
    if (-not (Test-Path $VenvPython)) { return $false }
    try { & $VenvPython -c 'pass' 2>$null; return ($LASTEXITCODE -eq 0) } catch { return $false }
}

Write-Step 'Checking Python (3.10 or newer)'
if (-not (Test-VenvPython)) {
    $python = Find-Python
    if (-not $python) {
        Write-Host 'Python 3.10+ was not found.' -ForegroundColor Red
        Write-Host 'Install it from https://www.python.org/downloads/ (or: winget install Python.Python.3.12)'
        Write-Host 'then run install.bat again.'
        exit 1
    }
    Write-Host "Using $python"
    if (Test-Path $Venv) { Remove-Item -Recurse -Force $Venv }
    Write-Step 'Creating virtual environment (host\.venv)'
    & $python -m venv $Venv
    if ($LASTEXITCODE -ne 0) { throw 'Failed to create the virtual environment.' }
} else {
    Write-Host "Reusing $VenvPython"
}

Write-Step 'Installing / updating yt-dlp, ffmpeg and deno (this can take a minute)'
& $VenvPython -m pip install --disable-pip-version-check -U 'yt-dlp[default]' yt-dlp-ejs imageio-ffmpeg deno
if ($LASTEXITCODE -ne 0) { throw 'pip install failed. Check your internet connection and try again.' }

Write-Step 'Checking the helper'
& $VenvPython (Join-Path $HostDir 'yt_host.py') --selftest
if ($LASTEXITCODE -ne 0) { throw 'Self-test failed (see above).' }

Write-Step 'Registering the native messaging host with Chrome'
New-Item -Path $RegKey -Value $Manifest -Force | Out-Null
Write-Host "$RegKey"
Write-Host "  -> $Manifest"

$ExtDir = Join-Path $Root 'extension'
Write-Host ''
Write-Host 'Done.' -ForegroundColor Green
Write-Host 'Next: open chrome://extensions, turn on Developer mode, click "Load unpacked"'
Write-Host "and choose this folder: $ExtDir"
Write-Host '(If the extension was already loaded, just reopen its popup.)'
