# Windows PowerShell 5.1. Keep this file ASCII for machines with different ANSI code pages.
param([switch]$ImportEmail, [switch]$CheckOnly)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$project = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $project
if (-not [Environment]::Is64BitOperatingSystem -or $env:PROCESSOR_ARCHITECTURE -ne 'AMD64') {
    throw 'Please use Windows 11 x64 and 64-bit Windows PowerShell.'
}
$homeDir = Join-Path $env:LOCALAPPDATA 'CBGHelper'
[IO.Directory]::CreateDirectory($homeDir) | Out-Null
if ((Get-Item -LiteralPath $homeDir -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) {
    throw 'Refusing redirected CBGHelper folder.'
}
$nodeVersion = 'v24.24.0'
$nodeSha256 = '97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc'
$archive = "node-$nodeVersion-win-x64"
$runtime = Join-Path $homeDir $archive
$env:Path = "$runtime;$env:Path"

function Get-CbgNode {
    $command = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($command -and (Test-Path -LiteralPath (Join-Path (Split-Path $command.Source) 'npm.cmd'))) {
        $info = & $command.Source -p 'JSON.stringify([process.arch,process.versions.node])' | ConvertFrom-Json
        if ($LASTEXITCODE -eq 0 -and $info[0] -eq 'x64') {
            $v = [Version]$info[1]
            if (($v.Major -eq 22 -and $v.Minor -ge 19) -or
                ($v.Major -eq 24 -and $v.Minor -ge 11) -or $v.Major -gt 24) { return $command.Source }
        }
    }
    if (Test-Path -LiteralPath $runtime) { throw "Invalid existing Node installation: $runtime" }
    $stage = Join-Path $homeDir ([Guid]::NewGuid().ToString())
    [IO.Directory]::CreateDirectory($stage) | Out-Null
    try {
        $zip = Join-Path $stage 'node.zip'
        Write-Host "Installing Node $nodeVersion for this user..."
        [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
        $ProgressPreference = 'SilentlyContinue'
        Invoke-WebRequest -UseBasicParsing -Uri "https://nodejs.org/dist/$nodeVersion/$archive.zip" -OutFile $zip
        if ((Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash -ne $nodeSha256) { throw 'Node SHA-256 mismatch.' }
        Expand-Archive -LiteralPath $zip -DestinationPath $stage
        [IO.Directory]::Move((Join-Path $stage $archive), $runtime)
    } finally { Remove-Item -LiteralPath $stage -Force -Recurse }
    return (Join-Path $runtime 'node.exe')
}

try {
    $lock = [IO.File]::Open((Join-Path $homeDir 'setup.lock'),'OpenOrCreate','ReadWrite','None')
} catch { throw 'Another launcher is open or the setup directory is not writable. Close the old launcher first.' }
try {
    $node = Get-CbgNode
    $bin = Split-Path -Parent $node
    $env:Path = "$bin;$env:Path"
    $package = Get-Content -Raw -LiteralPath (Join-Path $project 'package.json') | ConvertFrom-Json
    $version = $package.devEngines.packageManager.version
    if ($version -notmatch '^\d+\.\d+\.\d+$') { throw 'Invalid package manager version.' }
    $prefix = Join-Path $homeDir "pnpm-$version"
    $pnpmEntry = Join-Path $prefix 'node_modules\pnpm\bin\pnpm.mjs'
    if (-not (Test-Path -LiteralPath $pnpmEntry)) {
        Write-Host "Installing pnpm $version..."
        & (Join-Path $bin 'npm.cmd') install --global --prefix $prefix --no-audit --no-fund "pnpm@$version"
        if ($LASTEXITCODE -ne 0) { throw 'pnpm installation failed.' }
    }
    $installed = & $node $pnpmEntry --version
    if ($LASTEXITCODE -ne 0 -or $installed -ne $version) { throw 'Unexpected pnpm version.' }
    $previousCI = $env:CI
    $env:CI = 'true'
    try { & $node $pnpmEntry install --frozen-lockfile --prod=false }
    finally { $env:CI = $previousCI }
    if ($LASTEXITCODE -ne 0) { throw 'Dependency installation failed.' }
    if ($ImportEmail) {
        & $node scripts/email-transfer.mjs import
    } elseif ($CheckOnly) {
        & $node scripts/windows-check.mjs
    } else {
        & $node scripts/windows-check.mjs --startup
        if ($LASTEXITCODE -ne 0) { throw 'Local component check failed.' }
        Write-Host 'Use Ctrl+C to stop the local service. Keep this window open.'
        & $node scripts/serve-local.mjs --open
    }
    if ($LASTEXITCODE -ne 0) { throw "CBG exited with code $LASTEXITCODE." }
} finally { $lock.Dispose() }
