#requires -Version 5.1
<#
.SYNOPSIS
    Installs the Nexus CLI for the current user.
.DESCRIPTION
    User-scoped installer. No administrator rights are required. It writes
    only under the user profile and the launcher directory. It does not
    modify machine-wide settings and never calls a machine-level installer.
#>
[CmdletBinding()]
param(
    [Alias('Home')]
    [string]$HomePath = $env:USERPROFILE,
    [string]$LauncherDir = (Join-Path $env:LOCALAPPDATA 'nexus\bin'),
    [switch]$NoPath,
    [switch]$NoProfile,
    [switch]$DryRun,
    [switch]$AllowLongPath,
    [string]$ArchivePath
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

# Windows PowerShell 5.1 needs TLS 1.2 added explicitly.
if ($PSVersionTable.PSVersion.Major -le 5) {
    try {
        $proto = [Net.ServicePointManager]::SecurityProtocol
        if (-not ($proto -band [Net.SecurityProtocolType]::Tls12)) {
            [Net.ServicePointManager]::SecurityProtocol = $proto -bor [Net.SecurityProtocolType]::Tls12
        }
    } catch {
        Write-Warning 'Could not set TLS 1.2; continuing.'
    }
}

function Fail([string]$Message) {
    throw $Message
}

function Assert-PathLength([string]$Label, [string]$Value) {
    if ($AllowLongPath) { return }
    if (-not [string]::IsNullOrWhiteSpace($Value) -and ($Value.Length + 80) -ge 260) {
        throw ('{0} is {1} characters. With overhead it may exceed the legacy 260 character limit. Enable Win32 long paths (LongPathsEnabled) or pick a shorter root, or rerun with -AllowLongPath.' -f $Label, $Value.Length)
    }
}

# ---------- preflight ----------
foreach ($name in 'LOCALAPPDATA', 'APPDATA') {
    if ([string]::IsNullOrWhiteSpace([Environment]::GetEnvironmentVariable($name))) {
        Fail ("Environment variable {0} must not be empty." -f $name)
    }
}
if ([string]::IsNullOrWhiteSpace($env:USERPROFILE)) { Fail 'USERPROFILE must not be empty.' }
if ([string]::IsNullOrWhiteSpace($HomePath)) { Fail 'Home is empty. Pass -Home or set USERPROFILE.' }

$nodeCommand = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCommand) { Fail 'node was not found on PATH. Install Node.js 22 or newer.' }
$NodePath = $nodeCommand.Source
$raw = (& node -p 'process.versions.node') 2>$null
if (-not $raw) { Fail 'Could not read the Node.js version.' }
$raw = $raw.Trim()
$major = 0
if (-not [int]::TryParse($raw.Split('.')[0], [ref]$major)) { Fail ("Unexpected Node version output: {0}" -f $raw) }
if ($major -lt 22) { Fail ("Node.js 22 or newer is required. Found {0}." -f $raw) }

$InstallRoot = Join-Path $HomePath '.nexus\cli'
Assert-PathLength 'Home' $HomePath
Assert-PathLength 'Install root' $InstallRoot
Assert-PathLength 'Launcher directory' $LauncherDir

if ($PSBoundParameters.ContainsKey('ArchivePath')) {
    if (-not (Test-Path -LiteralPath $ArchivePath)) { Fail ("Archive not found: {0}" -f $ArchivePath) }
} elseif (-not $DryRun) {
    Fail 'Pass -ArchivePath with a local zip archive to place the package files.'
}

$profilePath = $PROFILE.CurrentUserAllHosts
$planned = @('Ensure install root exists')
if ($ArchivePath) {
    $planned += ('Expand {0} into {1}' -f $ArchivePath, $InstallRoot)
} else {
    $planned += 'No archive supplied: package files would not be placed'
}
$planned += ('Write launcher {0}' -f (Join-Path $LauncherDir 'nexus.cmd'))
if (-not $NoPath) { $planned += ('Add {0} to the user PATH' -f $LauncherDir) }
if (-not $NoProfile) { $planned += ('Add launcher block to {0}' -f $profilePath) }

# ---------- dry run ----------
if ($DryRun) {
    Write-Output ("Resolved home:      {0}" -f $HomePath)
    Write-Output ("Install root:       {0}" -f $InstallRoot)
    Write-Output ("Launcher directory: {0}" -f $LauncherDir)
    Write-Output ("Node:               {0}" -f $NodePath)
    Write-Output 'Planned commands:'
    foreach ($step in $planned) { Write-Output ('  - {0}' -f $step) }
    return
}

# ---------- install ----------
New-Item -ItemType Directory -Force -Path $InstallRoot | Out-Null
New-Item -ItemType Directory -Force -Path $LauncherDir | Out-Null

$staging = Join-Path ([IO.Path]::GetTempPath()) ('nexus-install-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $staging | Out-Null
try {
    Expand-Archive -LiteralPath $ArchivePath -DestinationPath $staging -Force
    Copy-Item -Path (Join-Path $staging '*') -Destination $InstallRoot -Recurse -Force
} finally {
    Remove-Item -LiteralPath $staging -Recurse -Force -ErrorAction SilentlyContinue
}

$entry = Join-Path $InstallRoot 'bin\nexus.mjs'
$launcher = Join-Path $LauncherDir 'nexus.cmd'
$launcherLines = @(
    '@echo off'
    'node "' + $entry + '" %*'
)
Set-Content -LiteralPath $launcher -Value $launcherLines -Encoding ASCII

if (-not $NoPath) {
    $current = [Environment]::GetEnvironmentVariable('Path', 'User')
    $parts = @()
    if ($current) { $parts = @($current.Split(';') | Where-Object { $_ -ne '' }) }
    $target = $LauncherDir.TrimEnd('\')
    $already = $false
    foreach ($part in $parts) {
        if ($part.TrimEnd('\') -eq $target) { $already = $true; break }
    }
    if (-not $already) {
        [Environment]::SetEnvironmentVariable('Path', (($parts + $LauncherDir) -join ';'), 'User')
    }
    $env:Path = $LauncherDir + ';' + $env:Path
}

if (-not $NoProfile) {
    $begin = '# >>> nexus-cli >>>'
    $end = '# <<< nexus-cli <<<'
    $existing = ''
    if (Test-Path -LiteralPath $profilePath) { $existing = Get-Content -LiteralPath $profilePath -Raw }
    if ($existing -notlike ('*' + $begin + '*')) {
        $dir = Split-Path -Parent $profilePath
        if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
        $block = "`n" + $begin + "`n" + '$env:Path = ''' + $LauncherDir + ';'' + $env:Path' + "`n" + $end + "`n"
        Add-Content -LiteralPath $profilePath -Value $block -Encoding UTF8
    }
}

Write-Output ('Nexus CLI installed to {0}' -f $InstallRoot)
Write-Output ('Launcher written to {0}' -f $launcher)