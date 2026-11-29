param(
    [string]$AppDir = (Join-Path $env:LOCALAPPDATA 'Programs\SUSHI ROLLS')
)

# One-time repair for the 1.0.43/1.0.44 upgrade failure:
#   "Failed to uninstall old application files. Please try running the installer again.: 2"
#
# Those versions installed the ZKTeco service from the app folder and removed
# inherited permissions from it. The running LocalSystem service locked its EXE
# and the per-user uninstaller could not delete the read-only folder.
#
# Run elevated (right-click PowerShell -> Run as administrator) when upgrading
# from 1.0.43/1.0.44 with the fingerprint service configured. 1.0.45 and later
# host the service in C:\ProgramData\SUSHI ROLLS\zkteco and do not need this.

$ErrorActionPreference = 'Continue'
$service = 'SushiRolls.ZkTeco'

$svc = Get-Service -Name $service -ErrorAction SilentlyContinue
if ($svc) {
  if ($svc.Status -ne 'Stopped') {
    Stop-Service -Name $service -Force -ErrorAction SilentlyContinue
  }
  Start-Sleep -Seconds 2
  & sc.exe delete $service | Out-Null
}

Get-Process -Name 'ZkTecoBridge' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
Start-Sleep -Seconds 1

if (Test-Path -LiteralPath $AppDir) {
  & icacls.exe $AppDir /reset /T /C /Q | Out-Null
}

$after = Get-Service -Name $service -ErrorAction SilentlyContinue
Write-Output "SERVICE_AFTER: $(if ($after) { $after.Status } else { 'removed' })"
Write-Output "BRIDGE_PROCS: $((Get-Process -Name ZkTecoBridge -ErrorAction SilentlyContinue | Measure-Object).Count)"
Write-Output "APP_DIR_EXISTS: $(Test-Path -LiteralPath $AppDir)"
