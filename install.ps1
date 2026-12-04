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
}

$profilePath = $PROFILE.CurrentUserAllHosts
$planned = @('Ensure install root parent exists')
if ($ArchivePath) {
    $planned += ('Verify SHA-256 of {0} against SHA256SUMS' -f $ArchivePath)
    $planned += ('Extract {0} and stage into {1}.new' -f $ArchivePath, $InstallRoot)
} else {
    $planned += 'Download the release archive over HTTPS'
    $planned += 'Verify SHA-256 against the published SHA256SUMS'
    $planned += ('Extract the archive and stage into {0}.new' -f $InstallRoot)
}
$planned += ('Swap the staged tree into {0}' -f $InstallRoot)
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
$work = $null
$relativeEntry = Join-Path 'packages' 'setup-cli\bin\nexus.mjs'
try {
    $downloadDir = $env:TEMP
    if ([string]::IsNullOrWhiteSpace($downloadDir)) { $downloadDir = [IO.Path]::GetTempPath() }
    $work = Join-Path $downloadDir ('nexus-install-' + [Guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Force -Path $work | Out-Null

    if ($PSBoundParameters.ContainsKey('ArchivePath')) {
        $archive = (Resolve-Path -LiteralPath $ArchivePath).Path
        $sumsFile = Join-Path (Split-Path -Parent $archive) 'SHA256SUMS'
        if (-not (Test-Path -LiteralPath $sumsFile)) { Fail ("SHA256SUMS not found next to the archive: {0}" -f $sumsFile) }
    } else {
        $repo = 'fw-ai-external/nexus-cli'
        $releaseBase = $env:NEXUS_RELEASE_BASE
        if ([string]::IsNullOrWhiteSpace($releaseBase)) { $releaseBase = 'https://github.com/{0}/releases/download' -f $repo }
        $releaseBase = $releaseBase.TrimEnd('/')
        $version = $env:NEXUS_VERSION
        $tag = $version
        if ([string]::IsNullOrWhiteSpace($version)) {
            $latest = Invoke-RestMethod -Uri ('https://api.github.com/repos/{0}/releases/latest' -f $repo) -UseBasicParsing
            $tag = $latest.tag_name
            $version = $tag -replace '^v', ''
        }
        $archiveName = 'nexus-cli-{0}.zip' -f $version
        $archive = Join-Path $work $archiveName
        $sumsFile = Join-Path $work 'SHA256SUMS'
        Invoke-WebRequest -Uri ('{0}/{1}/{2}' -f $releaseBase, $tag, $archiveName) -OutFile $archive -UseBasicParsing
        Invoke-WebRequest -Uri ('{0}/{1}/SHA256SUMS' -f $releaseBase, $tag) -OutFile $sumsFile -UseBasicParsing
    }

    # Verify SHA-256 against the published SHA256SUMS value before extraction.
    $archiveLeaf = Split-Path -Leaf $archive
    $expected = $null
    foreach ($line in (Get-Content -LiteralPath $sumsFile)) {
        if ([string]::IsNullOrWhiteSpace($line)) { continue }
        $parts = $line.Trim() -split '\s+', 2
        if ($parts.Count -lt 2) { continue }
        if ((Split-Path -Leaf $parts[1]) -ieq $archiveLeaf) { $expected = $parts[0]; break }
    }
    if (-not $expected) { Fail ("No SHA256SUMS entry for {0}." -f $archiveLeaf) }
    if ($expected -notmatch '^[0-9a-fA-F]{64}$') { Fail ("Malformed SHA256SUMS entry for {0}." -f $archiveLeaf) }
    $actual = (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash
    if ($actual -ine $expected) {
        Fail ("SHA-256 mismatch for {0}. Expected {1}, got {2}." -f $archiveLeaf, $expected.ToLowerInvariant(), $actual.ToLowerInvariant())
    }

    # Extract: prefer Expand-Archive for .zip; use System32\tar.exe for .tar.gz.
    $extract = Join-Path $work 'extract'
    New-Item -ItemType Directory -Force -Path $extract | Out-Null
    $leafLower = $archive.ToLowerInvariant()
    if ($leafLower.EndsWith('.zip')) {
        Expand-Archive -LiteralPath $archive -DestinationPath $extract -Force
    } elseif ($leafLower.EndsWith('.tar.gz') -or $leafLower.EndsWith('.tgz')) {
        $tar = Join-Path $env:SystemRoot 'System32\tar.exe'
        if (-not (Test-Path -LiteralPath $tar)) { Fail ("tar.exe was not found at {0}." -f $tar) }
        & $tar -xf $archive -C $extract
        if ($LASTEXITCODE -ne 0) { Fail ("tar.exe failed to extract {0}." -f $archive) }
    } else {
        Fail ("Unsupported archive format: {0}" -f $archive)
    }

    # Verify the extracted tree contains packages\setup-cli\bin\nexus.mjs.
    $entryFile = Get-ChildItem -LiteralPath $extract -Recurse -File -Filter 'nexus.mjs' -ErrorAction SilentlyContinue | Where-Object {
        $_.FullName.Substring($extract.Length).TrimStart([char[]]'\') -ieq $relativeEntry
    } | Select-Object -First 1
    if (-not $entryFile) { Fail ("The archive does not contain {0}." -f $relativeEntry) }

    # Stage at <install root>.new beside the install root, same volume.
    $parent = Split-Path -Parent $InstallRoot
    if (-not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Force -Path $parent | Out-Null }
    $stagedNew = $InstallRoot + '.new'
    if (Test-Path -LiteralPath $stagedNew) { Remove-Item -LiteralPath $stagedNew -Recurse -Force }
    New-Item -ItemType Directory -Force -Path $stagedNew | Out-Null
    Copy-Item -Path (Join-Path $extract '*') -Destination $stagedNew -Recurse -Force
    if (-not (Test-Path -LiteralPath (Join-Path $stagedNew $relativeEntry))) { Fail ("The staged tree is missing {0}." -f $relativeEntry) }

    New-Item -ItemType Directory -Force -Path $LauncherDir | Out-Null

    # Swap the staged tree into place; keep any existing install working on failure.
    $backup = $InstallRoot + '.old-' + [Guid]::NewGuid().ToString('N')
    $hadOld = Test-Path -LiteralPath $InstallRoot
    if ($hadOld) { Rename-Item -LiteralPath $InstallRoot -NewName (Split-Path -Leaf $backup) }
    try {
        Move-Item -LiteralPath $stagedNew -Destination $InstallRoot
    } catch {
        if ($hadOld) { Rename-Item -LiteralPath $backup -NewName (Split-Path -Leaf $InstallRoot) }
        throw
    }
    if ($hadOld) { Remove-Item -LiteralPath $backup -Recurse -Force }
} finally {
    if ($work -and (Test-Path -LiteralPath $work)) {
        Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
    }
    if (Test-Path -LiteralPath ($InstallRoot + '.new')) {
        Remove-Item -LiteralPath ($InstallRoot + '.new') -Recurse -Force -ErrorAction SilentlyContinue
    }
}

$entry = Join-Path $InstallRoot $relativeEntry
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