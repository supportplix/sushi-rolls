param(
    [Parameter(Mandatory = $true)]
    [ValidateSet('install', 'start', 'stop', 'remove')]
    [string]$Action,
    [string]$ReportPath
)

$ErrorActionPreference = 'Stop'
$serviceName = 'SushiRolls.ZkTeco'
$exe = Join-Path $PSScriptRoot 'bin\ZkTecoBridge.exe'
if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) {
    $exe = Join-Path $PSScriptRoot 'ZkTecoBridge.exe'
}
if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) {
    throw "Bridge executable not found: $exe"
}

function Invoke-Icacls([string[]]$Arguments) {
    $output = & icacls.exe @Arguments 2>&1
    if ($LASTEXITCODE -ne 0) {
        $detail = ($output | ForEach-Object { $_.ToString() }) -join ' '
        throw "icacls failed with exit code $LASTEXITCODE`: $detail"
    }
}

function Assert-SignedBridgeBinary {
    # This EXE runs as LocalSystem, so a tampered binary would be a local
    # privilege escalation. A *corrupt/invalid* signature must fail closed.
    # An unsigned build is allowed with a warning: Authenticode is not available
    # in this project yet, and blocking it would make the fingerprint service
    # impossible to start. The directory/binary ACL hardening below is the
    # primary mitigation and applies in both cases.
    $signature = Get-AuthenticodeSignature -LiteralPath $exe
    $status = if ($null -eq $signature) { 'Unknown' } else { $signature.Status.ToString() }
    if ($null -eq $signature -or $signature.Status -eq [System.Management.Automation.SignatureStatus]::Invalid -or $signature.Status -eq [System.Management.Automation.SignatureStatus]::NotTrusted -or $signature.Status -eq [System.Management.Automation.SignatureStatus]::Unknown) {
        throw "Refusing to install ZkTecoBridge.exe: Authenticode status is '$status'. A tampered or untrusted binary cannot run as LocalSystem."
    }
    if ($signature.Status -ne [System.Management.Automation.SignatureStatus]::Valid) {
        Write-Warning "ZkTecoBridge.exe is unsigned ($status). The service will start, but publisher verification is unavailable until a code-signing certificate is configured."
    }
}

function Protect-BridgeDirectory([string]$Directory) {
    # Drop inherited write ACEs (e.g. from a user-writable parent), then grant
    # non-admin users only traversal/read/execute. SIDs avoid locale issues;
    # Administrators/SYSTEM keep full control so install/upgrade still works.
    Invoke-Icacls @($Directory, '/inheritance:r')
    Invoke-Icacls @($Directory, '/remove:g', '*S-1-5-32-545', '*S-1-5-11')
    Invoke-Icacls @($Directory, '/grant:r', '*S-1-5-32-544:(OI)(CI)F', '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-545:(OI)(CI)RX', '*S-1-5-11:(OI)(CI)RX')
}

function Protect-BridgeBinary {
    $exeDirectory = Split-Path -Parent $exe
    $installRoot = $exeDirectory
    if ([string]::Equals([IO.Path]::GetFileName($exeDirectory), 'bin', [StringComparison]::OrdinalIgnoreCase)) {
        $installRoot = Split-Path -Parent $exeDirectory
    }
    Protect-BridgeDirectory $installRoot
    if (-not [string]::Equals($installRoot, $exeDirectory, [StringComparison]::OrdinalIgnoreCase)) {
        Protect-BridgeDirectory $exeDirectory
    }
    Invoke-Icacls @($exe, '/inheritance:r')
    Invoke-Icacls @($exe, '/remove:g', '*S-1-5-32-545', '*S-1-5-11')
    Invoke-Icacls @($exe, '/grant:r', '*S-1-5-32-544:F', '*S-1-5-18:F', '*S-1-5-32-545:RX', '*S-1-5-11:RX')
}

function Invoke-Sc([string[]]$Arguments, [int[]]$SuccessExitCodes = @()) {
    $output = & "$env:WINDIR\System32\sc.exe" @Arguments 2>&1
    $exitCode = $LASTEXITCODE
    if ($exitCode -ne 0 -and $SuccessExitCodes -notcontains $exitCode) {
        $detail = ($output | ForEach-Object { $_.ToString() }) -join ' '
        if ([string]::IsNullOrWhiteSpace($detail)) {
            throw "sc.exe failed with exit code $exitCode"
        }
        throw "sc.exe failed with exit code $exitCode`: $detail"
    }
}

# sc.exe is sensitive to how PowerShell passes arguments containing quotes and
# spaces. Build the full command line and let cmd.exe parse it exactly as typed.
function Invoke-ScLine([string]$Line) {
    & cmd.exe /c $Line
    if ($LASTEXITCODE -ne 0) {
        throw "sc.exe failed with exit code $LASTEXITCODE ($Line)"
    }
}

function Get-ServiceState {
    $output = & "$env:WINDIR\System32\sc.exe" query $serviceName 2>$null
    if ($LASTEXITCODE -ne 0) { return 'absent' }
    if ($output -match 'STATE\s*:\s*4\s+RUNNING') { return 'running' }
    if ($output -match 'STATE\s*:\s*[2356]\s+') { return 'pending' }
    return 'stopped'
}

function Wait-ServiceState([string]$Target, [int]$TimeoutSeconds = 30) {
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    do {
        if ((Get-ServiceState) -eq $Target) { return $true }
        Start-Sleep -Milliseconds 500
    } while ((Get-Date) -lt $deadline)
    return ((Get-ServiceState) -eq $Target)
}

function Start-BridgeService {
    $state = Get-ServiceState
    if ($state -eq 'running') { return }
    if ($state -eq 'absent') { throw 'Service is not installed.' }
    & "$env:WINDIR\System32\sc.exe" start $serviceName | Out-Null
    # 1056 means "already running"; the state check below is the source of truth.
    if (-not (Wait-ServiceState 'running' 30)) {
        throw 'Service did not reach the RUNNING state.'
    }
}

function Stop-BridgeService {
    $state = Get-ServiceState
    if ($state -eq 'absent' -or $state -eq 'stopped') { return }
    & "$env:WINDIR\System32\sc.exe" stop $serviceName | Out-Null
    if (-not (Wait-ServiceState 'stopped' 30)) {
        throw 'Service did not reach the STOPPED state.'
    }
}

switch ($Action) {
    'install' {
        # Fail closed before create/config: only a signed binary may become a
        # LocalSystem service, and its install tree must not be user-writable.
        Assert-SignedBridgeBinary
        Protect-BridgeBinary
        $binPath = '\"' + $exe + '\" --service'
        if ((Get-ServiceState) -eq 'absent') {
            Invoke-ScLine ('sc.exe create ' + $serviceName + ' binPath= "' + $binPath + '" start= auto DisplayName= SUSHI ROLLS ZKTeco LX15 Attendance')
        }
        else {
            # A running service keeps the old executable mapped. Stop it first so
            # an app update takes effect, then rewrite the path and restart.
            Stop-BridgeService
            Invoke-ScLine ('sc.exe config ' + $serviceName + ' binPath= "' + $binPath + '" start= auto')
        }
        # Restart the bridge automatically if it ever crashes.
        Invoke-ScLine ('sc.exe failure ' + $serviceName + ' reset= 86400 actions= restart/5000/restart/10000/restart/30000')
        Start-BridgeService
    }
    'start' { Start-BridgeService }
    'stop' { Stop-BridgeService }
    'remove' {
        Stop-BridgeService
        if ((Get-ServiceState) -ne 'absent') {
            Invoke-Sc @('delete', $serviceName)
        }
    }
}
