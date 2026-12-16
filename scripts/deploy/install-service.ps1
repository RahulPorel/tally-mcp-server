<#
.SYNOPSIS
    Installs Matrix3D Tally MCP as a Windows service via NSSM on Staging/Production.

.DESCRIPTION
    Run as Administrator on the target Windows Server VM.
    Supports both AUTH_MODE=entra-jwt (with ENTRA_TENANT_ID, ENTRA_AUDIENCE, AUTH_POLICY_PATH)
    and pilot AUTH_MODE=local-oauth-password (with PASSWORD).
    Never copies .env secrets into NSSM AppEnvironmentExtra; sets only TALLY_MCP_STATE_DIR.
    Keep this file pure ASCII for Windows PowerShell 5.1 compatibility.
#>
param(
    [string]$InstallDir = 'C:\Apps\Matrix3D-Tally-MCP\current',
    [string]$StateDir = 'C:\ProgramData\Matrix3D-Tally-MCP',
    [string]$NodePath = '',
    [string]$ServiceName = 'Matrix3D-Tally-MCP',
    [string]$NssmPath = '',
    [string]$ServiceAccount = '',
    [switch]$ConfigureNtfsAcls
)

$ErrorActionPreference = 'Stop'

function Test-IsAdmin {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object Security.Principal.WindowsPrincipal($identity)
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

if (-not (Test-IsAdmin)) {
    Write-Error 'Run this script in an elevated (Administrator) PowerShell session.'
    exit 1
}

function Get-EnvValue {
    param([string]$Path, [string]$Key)
    if (-not (Test-Path -LiteralPath $Path)) { return $null }
    foreach ($line in (Get-Content -LiteralPath $Path -Encoding UTF8 -ErrorAction SilentlyContinue)) {
        $t = $line.Trim()
        if (-not $t -or $t.StartsWith('#')) { continue }
        $eq = $t.IndexOf('=')
        if ($eq -lt 1) { continue }
        if ($t.Substring(0, $eq).Trim() -ne $Key) { continue }
        $v = $t.Substring($eq + 1).Trim()
        if ($v.Length -ge 2 -and $v.StartsWith('"') -and $v.EndsWith('"')) {
            return $v.Substring(1, $v.Length - 2) -replace '\\"', '"'
        }
        $hash = $v.IndexOf('#')
        if ($hash -ge 0) { $v = $v.Substring(0, $hash).TrimEnd() }
        return $v.Trim("'")
    }
    return $null
}

function Invoke-Native {
    param([scriptblock]$Block)
    $prev = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try { & $Block } finally { $ErrorActionPreference = $prev }
}

$InstallDir = $InstallDir.TrimEnd('\')
$StateDir = $StateDir.TrimEnd('\')
$entryPoint = Join-Path $InstallDir 'dist\server.mjs'
$envFile = Join-Path $StateDir '.env'

if (-not (Test-Path -LiteralPath $entryPoint)) {
    Write-Error "Server entrypoint not found at $entryPoint. Extract the release and run 'npm ci --omit=dev --ignore-scripts' first."
    exit 1
}
if (-not (Test-Path -LiteralPath (Join-Path $InstallDir 'node_modules\@modelcontextprotocol\sdk'))) {
    Write-Error "Production dependencies not found under $InstallDir\node_modules. Run 'npm ci --omit=dev --ignore-scripts' in $InstallDir first."
    exit 1
}
if (-not (Test-Path -LiteralPath $envFile)) {
    Write-Error "Environment file missing at $envFile. Create $envFile before registering the service."
    exit 1
}

# Validate auth configuration fail-closed without printing secret values.
$authMode = (Get-EnvValue -Path $envFile -Key 'AUTH_MODE')
if (-not $authMode) { $authMode = 'local-oauth-password' }
$bindHost = (Get-EnvValue -Path $envFile -Key 'BIND_HOST')
if ($bindHost -and $bindHost -ne '127.0.0.1') {
    Write-Warning "BIND_HOST is '$bindHost' in .env. Strongly recommend BIND_HOST=127.0.0.1 behind Caddy HTTPS."
}

if ($authMode -eq 'entra-jwt') {
    foreach ($k in @('ENTRA_TENANT_ID', 'ENTRA_AUDIENCE', 'AUTH_POLICY_PATH')) {
        if (-not (Get-EnvValue -Path $envFile -Key $k)) {
            Write-Error "AUTH_MODE=entra-jwt requires $k to be set in $envFile."
            exit 1
        }
    }
    $policyPath = Get-EnvValue -Path $envFile -Key 'AUTH_POLICY_PATH'
    if (-not (Test-Path -LiteralPath $policyPath)) {
        Write-Error "AUTH_POLICY_PATH points to missing file: $policyPath"
        exit 1
    }
    Write-Host '[OK] Verified entra-jwt configuration presence in .env' -ForegroundColor Green
} elseif ($authMode -eq 'local-oauth-password') {
    if (-not (Get-EnvValue -Path $envFile -Key 'PASSWORD')) {
        Write-Error "AUTH_MODE=local-oauth-password requires PASSWORD to be set in $envFile."
        exit 1
    }
    Write-Host '[OK] Verified pilot local-oauth-password configuration presence in .env' -ForegroundColor Green
} else {
    Write-Error "Unsupported AUTH_MODE='$authMode' in $envFile."
    exit 1
}

# Resolve Node.js >= 22.
if (-not $NodePath) {
    $cmdNode = Get-Command node -ErrorAction SilentlyContinue
    if ($cmdNode) { $NodePath = $cmdNode.Source }
    elseif (Test-Path -LiteralPath 'C:\Program Files\nodejs\node.exe') { $NodePath = 'C:\Program Files\nodejs\node.exe' }
}
if (-not $NodePath -or -not (Test-Path -LiteralPath $NodePath)) {
    Write-Error 'Node.js executable not found. Install Node.js >= 22 LTS (x64) first.'
    exit 1
}
$verRaw = (& $NodePath --version).Trim().TrimStart('v')
$major = [int]($verRaw.Split('.')[0])
if ($major -lt 22) {
    Write-Error "Node.js >= 22 required; found v$verRaw at $NodePath."
    exit 1
}
Write-Host "[OK] Node.js v$verRaw ($NodePath)" -ForegroundColor Green

# Resolve NSSM.
if (-not $NssmPath) {
    $cmdNssm = Get-Command nssm -ErrorAction SilentlyContinue
    if ($cmdNssm) {
        $NssmPath = $cmdNssm.Source
    } else {
        foreach ($candidate in @(
            'C:\Tools\nssm\nssm.exe',
            'C:\Program Files\nssm\win64\nssm.exe',
            'C:\Program Files\nssm\nssm.exe'
        )) {
            if (Test-Path -LiteralPath $candidate) { $NssmPath = $candidate; break }
        }
    }
}
if (-not $NssmPath -or -not (Test-Path -LiteralPath $NssmPath)) {
    Write-Error 'nssm.exe not found. Install NSSM (e.g. winget install nssm.nssm or extract to C:\Tools\nssm\nssm.exe) and re-run.'
    exit 1
}
Write-Host "[OK] NSSM ($NssmPath)" -ForegroundColor Green

# Prepare state and log directories.
$logsDir = Join-Path $StateDir 'logs'
foreach ($d in @($StateDir, $logsDir)) {
    if (-not (Test-Path -LiteralPath $d)) {
        New-Item -ItemType Directory -Path $d -Force | Out-Null
    }
}

# Optionally lock down NTFS permissions when a dedicated non-admin ServiceAccount is supplied.
if ($ConfigureNtfsAcls) {
    if (-not $ServiceAccount) {
        Write-Error '-ConfigureNtfsAcls requires -ServiceAccount (e.g. .\svc-tallymcp or NT SERVICE\Matrix3D-Tally-MCP).'
        exit 1
    }
    Write-Host "[*] Applying strict NTFS ACLs for $ServiceAccount..." -ForegroundColor Yellow
    # Program binaries: Administrators Full, ServiceAccount Read & Execute.
    Invoke-Native { & icacls $InstallDir /inheritance:r /grant:r 'BUILTIN\Administrators:(OI)(CI)F' 'NT AUTHORITY\SYSTEM:(OI)(CI)F' "${ServiceAccount}:(OI)(CI)RX" | Out-Null }
    if ($LASTEXITCODE -ne 0) { throw 'icacls on InstallDir failed' }
    # State dir (.env, auth-policy.json): Administrators Full, ServiceAccount Read only.
    Invoke-Native { & icacls $StateDir /inheritance:r /grant:r 'BUILTIN\Administrators:(OI)(CI)F' 'NT AUTHORITY\SYSTEM:(OI)(CI)F' "${ServiceAccount}:(OI)(CI)R" | Out-Null }
    if ($LASTEXITCODE -ne 0) { throw 'icacls on StateDir failed' }
    # Logs dir: ServiceAccount Modify so logs rotate cleanly.
    Invoke-Native { & icacls $logsDir /grant "${ServiceAccount}:(OI)(CI)M" | Out-Null }
    if ($LASTEXITCODE -ne 0) { throw 'icacls on logsDir failed' }
}

$existing = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
if ($existing) {
    Write-Host "[*] Stopping and replacing existing service '$ServiceName'..." -ForegroundColor Yellow
    Invoke-Native { & $NssmPath stop $ServiceName 2>$null | Out-Null }
    Invoke-Native { & $NssmPath remove $ServiceName confirm 2>$null | Out-Null }
    $deadline = (Get-Date).AddSeconds(15)
    while ((Get-Service -Name $ServiceName -ErrorAction SilentlyContinue) -and ((Get-Date) -lt $deadline)) {
        Start-Sleep -Milliseconds 500
    }
}

& $NssmPath install $ServiceName $NodePath $entryPoint
if ($LASTEXITCODE -ne 0) { throw 'nssm install failed' }

& $NssmPath set $ServiceName AppDirectory $InstallDir
& $NssmPath set $ServiceName DisplayName 'Matrix3D Tally MCP Server'
& $NssmPath set $ServiceName Description 'Read-only Matrix3D TallyPrime MCP Streamable HTTP Service'
& $NssmPath set $ServiceName AppEnvironmentExtra "TALLY_MCP_STATE_DIR=$StateDir"
& $NssmPath set $ServiceName AppStdout (Join-Path $logsDir 'service-stdout.log')
& $NssmPath set $ServiceName AppStderr (Join-Path $logsDir 'service-stderr.log')
& $NssmPath set $ServiceName AppRotateFiles 1
& $NssmPath set $ServiceName AppRotateOnline 1
& $NssmPath set $ServiceName AppRotateBytes 10485760
& $NssmPath set $ServiceName AppStopMethodSkip 0
& $NssmPath set $ServiceName AppStopMethodConsole 6000
& $NssmPath set $ServiceName AppStopMethodWindow 1500
& $NssmPath set $ServiceName AppStopMethodThreads 1500
& $NssmPath set $ServiceName AppExit Default Restart
& $NssmPath set $ServiceName AppThrottle 5000
& $NssmPath set $ServiceName AppRestartDelay 2000
& $NssmPath set $ServiceName Start SERVICE_AUTO_START

if ($ServiceAccount) {
    $sec = Read-Host "Enter Windows password for service account '$ServiceAccount' (leave blank for gMSA/NT SERVICE virtual account)" -AsSecureString
    if ($sec.Length -gt 0) {
        $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
        try {
            $plain = [Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr)
            & $NssmPath set $ServiceName ObjectName $ServiceAccount $plain
        } finally {
            [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
        }
    } else {
        & $NssmPath set $ServiceName ObjectName $ServiceAccount
    }
} else {
    Write-Warning 'Service registered without custom -ServiceAccount (defaults to LocalSystem). For production hardening, configure a dedicated non-admin account with Logon as a service rights.'
}

Invoke-Native { & $NssmPath start $ServiceName 2>$null | Out-Null }

$svc = $null
for ($i = 0; $i -lt 15; $i++) {
    Start-Sleep -Seconds 1
    $svc = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
    if ($svc -and $svc.Status -eq 'Running') { break }
}

if (-not $svc -or $svc.Status -ne 'Running') {
    $stderrLog = Join-Path $logsDir 'service-stderr.log'
    if (Test-Path -LiteralPath $stderrLog) {
        Write-Host '--- Recent service-stderr.log ---' -ForegroundColor Red
        Get-Content -LiteralPath $stderrLog -Tail 20
    }
    Write-Error "Service '$ServiceName' did not reach Running state (status=$($svc.Status)). Check $stderrLog"
    exit 1
}

Write-Host "[OK] Service '$ServiceName' is Running." -ForegroundColor Green
Write-Host "[*] Verify locally: Invoke-WebRequest 'http://127.0.0.1:3000/.well-known/oauth-protected-resource' -UseBasicParsing"
