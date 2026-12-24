<#
.SYNOPSIS
    Packages Matrix3D Tally MCP into a clean release ZIP without secrets, .env, or tests.

.DESCRIPTION
    Windows PowerShell 5.1 compatible. Builds TypeScript (unless -SkipBuild) and writes
    dist-release\Matrix3D-Tally-MCP-<version>.zip plus a matching .sha256 checksum file.
    Pass -BundleDeps to run `npm ci --omit=dev --ignore-scripts` inside the staging folder
    if the target VM cannot reach the npm registry.
#>
param(
    [string]$OutDir = '',
    [switch]$SkipBuild,
    [switch]$BundleDeps
)

$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
if (-not $OutDir) { $OutDir = Join-Path $repoRoot 'dist-release' }

if (-not $SkipBuild) {
    Write-Host '[*] Compiling TypeScript (tsc)...' -ForegroundColor Yellow
    Push-Location $repoRoot
    try {
        node .\node_modules\typescript\bin\tsc
        if ($LASTEXITCODE -ne 0) { throw "TypeScript build failed with exit code $LASTEXITCODE" }
    } finally {
        Pop-Location
    }
}

$pkg = Get-Content -LiteralPath (Join-Path $repoRoot 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$version = [string]$pkg.version
if (-not $version) { throw 'Could not read version from package.json' }

$serverEntry = Join-Path $repoRoot 'dist\server.mjs'
if (-not (Test-Path -LiteralPath $serverEntry)) {
    throw "Compiled entrypoint not found at $serverEntry. Run build first."
}

$stage = Join-Path ([System.IO.Path]::GetTempPath()) ("matrix3d-tally-release-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $stage -Force | Out-Null

try {
    Write-Host "[*] Staging runtime files into $stage..." -ForegroundColor Yellow

    # Copy dist\ excluding test suites and testkit helpers.
    $distDest = Join-Path $stage 'dist'
    New-Item -ItemType Directory -Path $distDest -Force | Out-Null
    Get-ChildItem -Path (Join-Path $repoRoot 'dist') -Recurse -File | Where-Object {
        $_.Name -notmatch '\.test\.' -and $_.Name -notlike 'testkit*'
    } | ForEach-Object {
        $rel = $_.FullName.Substring((Join-Path $repoRoot 'dist').Length).TrimStart('\')
        $target = Join-Path $distDest $rel
        $parent = Split-Path -Parent $target
        if (-not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
        Copy-Item -LiteralPath $_.FullName -Destination $target -Force
    }

    foreach ($dirName in @('pull', 'push')) {
        $src = Join-Path $repoRoot $dirName
        if (Test-Path -LiteralPath $src) {
            Copy-Item -LiteralPath $src -Destination (Join-Path $stage $dirName) -Recurse -Force
        }
    }

    $deployDest = Join-Path $stage 'scripts\deploy'
    New-Item -ItemType Directory -Path $deployDest -Force | Out-Null
    foreach ($deployFile in @('install-service.ps1', 'Caddyfile.example')) {
        $src = Join-Path $PSScriptRoot $deployFile
        if (Test-Path -LiteralPath $src) {
            Copy-Item -LiteralPath $src -Destination (Join-Path $deployDest $deployFile) -Force
        }
    }

    foreach ($deploySubdir in @('deploy\teams-app', 'deploy\m365-declarative-agent')) {
        $src = Join-Path $repoRoot $deploySubdir
        if (Test-Path -LiteralPath $src) {
            Copy-Item -LiteralPath $src -Destination (Join-Path $stage $deploySubdir) -Recurse -Force
        }
    }

    foreach ($rootFile in @(
        'authorize.html',
        'package.json',
        'package-lock.json',
        'LICENSE',
        'NOTICE',
        'README.md',
        'MAINTAINERS.md',
        '.env.example'
    )) {
        $src = Join-Path $repoRoot $rootFile
        if (Test-Path -LiteralPath $src) {
            Copy-Item -LiteralPath $src -Destination (Join-Path $stage $rootFile) -Force
        }
    }

    if ($BundleDeps) {
        Write-Host '[*] Installing production-only dependencies (--omit=dev --ignore-scripts)...' -ForegroundColor Yellow
        Push-Location $stage
        try {
            npm ci --omit=dev --ignore-scripts
            if ($LASTEXITCODE -ne 0) { throw "npm ci failed with exit code $LASTEXITCODE" }
        } finally {
            Pop-Location
        }
    }

    if (-not (Test-Path -LiteralPath $OutDir)) {
        New-Item -ItemType Directory -Path $OutDir -Force | Out-Null
    }
    $zipName = "Matrix3D-Tally-MCP-$version.zip"
    $zipPath = Join-Path $OutDir $zipName
    if (Test-Path -LiteralPath $zipPath) { Remove-Item -LiteralPath $zipPath -Force }

    $prevProgress = $ProgressPreference
    $ProgressPreference = 'SilentlyContinue'
    try {
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        [System.IO.Compression.ZipFile]::CreateFromDirectory(
            $stage,
            $zipPath,
            [System.IO.Compression.CompressionLevel]::Optimal,
            $false
        )
    } finally {
        $ProgressPreference = $prevProgress
    }
    $hash = (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash.ToLowerInvariant()
    "$hash  $zipName" | Out-File -LiteralPath "$zipPath.sha256" -Encoding ascii -Force

    $sizeMb = [math]::Round(((Get-Item -LiteralPath $zipPath).Length / 1MB), 2)
    Write-Host "[OK] Created: $zipPath ($sizeMb MB)" -ForegroundColor Green
    Write-Host "[OK] SHA-256: $hash" -ForegroundColor Green
} finally {
    if (Test-Path -LiteralPath $stage) {
        Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue
    }
}
