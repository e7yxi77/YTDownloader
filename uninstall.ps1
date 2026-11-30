# Removes the native messaging host registration and the helper's virtual
# environment. Downloaded videos are not touched. Remove the extension itself
# from chrome://extensions.

$HostName = 'com.ytdownloader.host'
$Root     = Split-Path -Parent $MyInvocation.MyCommand.Path
$Venv     = Join-Path $Root 'host\.venv'
$RegKey   = "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$HostName"

if (Test-Path $RegKey) {
    Remove-Item -Path $RegKey -Force
    Write-Host "Removed $RegKey"
} else {
    Write-Host 'Registry entry not found (already removed).'
}

if (Test-Path $Venv) {
    Remove-Item -Recurse -Force $Venv
    Write-Host "Removed $Venv"
}

Write-Host 'Uninstalled. Remove the extension in chrome://extensions as well.' -ForegroundColor Green
