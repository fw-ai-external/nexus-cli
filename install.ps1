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

# Locate npm-cli.js the same way lib\system\win-command.mjs does:
# 1) <dir of node>\node_modules\npm\bin\npm-cli.js
# 2) For each PATH entry with npm.cmd/npm.exe: <dir of npm>\node_modules\npm\bin\npm-cli.js
function Resolve-NpmCli([string]$NodePath) {
    $candidate = Join-Path (Split-Path -Parent $NodePath) 'node_modules\npm\bin\npm-cli.js'
    if (Test-Path -LiteralPath $candidate) { return (Resolve-Path -LiteralPath $candidate).Path }
    foreach ($dir in ($env:Path -split ';' | Where-Object { $_ -ne '' })) {
        if (-not [IO.Path]::IsPathRooted($dir)) { continue }
        foreach ($ext in 'npm.cmd', 'npm.exe') {
            $npmExe = Join-Path $dir.TrimEnd('\') $ext
            if (-not (Test-Path -LiteralPath $npmExe)) { continue }
            $cli = Join-Path (Split-Path -Parent $npmExe) 'node_modules\npm\bin\npm-cli.js'
            if (Test-Path -LiteralPath $cli) { return $cli }
        }
    }
    return $null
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

$NpmCli = Resolve-NpmCli $NodePath
if (-not $NpmCli) { Fail ("npm-cli.js was not found next to Node ({0}) or any npm on PATH. Reinstall Node.js with npm." -f $NodePath) }

$InstallRoot = Join-Path $HomePath '.nexus\cli'
Assert-PathLength 'Home' $HomePath
Assert-PathLength 'Install root' $InstallRoot
Assert-PathLength 'Launcher directory' $LauncherDir

# M14-I3: hash verification is mandatory for a remote download. A local
# -ArchivePath build may ship without SHA256SUMS beside the archive. That case
# is allowed (M14.R16), but the installer must warn that verification was skipped.
$hashSkipped = $false
if ($PSBoundParameters.ContainsKey('ArchivePath')) {
    if (-not (Test-Path -LiteralPath $ArchivePath)) { Fail ("Archive not found: {0}" -f $ArchivePath) }
    $archiveFull = (Resolve-Path -LiteralPath $ArchivePath).Path
    $localSums = Join-Path (Split-Path -Parent $archiveFull) 'SHA256SUMS'
    if (-not (Test-Path -LiteralPath $localSums)) { $hashSkipped = $true }
}

$profilePath = $PROFILE.CurrentUserAllHosts
$planned = @('Ensure install root parent exists')
if ($ArchivePath) {
    if ($hashSkipped) {
        $planned += ('Skip SHA-256 verification (no SHA256SUMS beside {0})' -f $ArchivePath)
    } else {
        $planned += ('Verify SHA-256 of {0} against SHA256SUMS' -f $ArchivePath)
    }
    $planned += ('Extract {0} and stage into {1}.new' -f $ArchivePath, $InstallRoot)
} else {
    $planned += 'Download the release archive over HTTPS'
    $planned += 'Verify SHA-256 against the published SHA256SUMS'
    $planned += ('Extract the archive and stage into {0}.new' -f $InstallRoot)
}
$planned += ('Install dependencies in the staged tree: node {0} install --omit=dev --no-fund --no-audit --ignore-scripts' -f $NpmCli)
$planned += ('Swap the staged tree into {0} (keep the old tree at {0}.previous and restore it on failure)' -f $InstallRoot)
$planned += ('Write launcher {0}' -f (Join-Path $LauncherDir 'nexus.cmd'))
if (-not $NoPath) { $planned += ('Add {0} to the user PATH' -f $LauncherDir) }
if (-not $NoProfile) { $planned += ('Add launcher block to {0}' -f $profilePath) }

# ---------- dry run ----------
if ($DryRun) {
    Write-Output ("Resolved home:      {0}" -f $HomePath)
    Write-Output ("Install root:       {0}" -f $InstallRoot)
    Write-Output ("Launcher directory: {0}" -f $LauncherDir)
    Write-Output ("Node:               {0}" -f $NodePath)
    Write-Output ("npm-cli.js:         {0}" -f $NpmCli)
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
        try {
            Invoke-WebRequest -Uri ('{0}/{1}/{2}' -f $releaseBase, $tag, $archiveName) -OutFile $archive -UseBasicParsing
        } catch {
            Fail ('Could not download the release archive {0}: {1}' -f $archiveName, $_.Exception.Message)
        }
        # SHA256SUMS is mandatory for a remote download. Never install an
        # unverified remote archive.
        try {
            Invoke-WebRequest -Uri ('{0}/{1}/SHA256SUMS' -f $releaseBase, $tag) -OutFile $sumsFile -UseBasicParsing
        } catch {
            Fail ('SHA256SUMS is mandatory for a remote download but it could not be fetched from {0}/{1}/SHA256SUMS: {2}' -f $releaseBase, $tag, $_.Exception.Message)
        }
        if (-not (Test-Path -LiteralPath $sumsFile)) {
            Fail ('SHA256SUMS is mandatory for a remote download but {0} is missing.' -f $sumsFile)
        }
    }

    # Verify SHA-256 against the published SHA256SUMS value before extraction.
    if ($hashSkipped) {
        # M14.R16: unsigned local build with no sums file beside the archive.
        Write-Warning ('SHA-256 verification was SKIPPED: no SHA256SUMS beside {0}. Install only archives you trust.' -f $archive)
    } else {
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
    # Use Test-Path, not substring math: $env:TEMP can be an 8.3 short path
    # while provider output uses the long form, which breaks Substring offsets.
    if (-not (Test-Path -LiteralPath (Join-Path $extract $relativeEntry))) {
        Fail ("The archive does not contain {0}." -f $relativeEntry)
    }

    # Stage at <install root>.new beside the install root, same volume.
    $parent = Split-Path -Parent $InstallRoot
    if (-not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Force -Path $parent | Out-Null }
    $stagedNew = $InstallRoot + '.new'
    if (Test-Path -LiteralPath $stagedNew) { Remove-Item -LiteralPath $stagedNew -Recurse -Force }
    New-Item -ItemType Directory -Force -Path $stagedNew | Out-Null
    Copy-Item -Path (Join-Path $extract '*') -Destination $stagedNew -Recurse -Force
    if (-not (Test-Path -LiteralPath (Join-Path $stagedNew $relativeEntry))) { Fail ("The staged tree is missing {0}." -f $relativeEntry) }

    # Install dependencies into the staged tree. The finalize step is skipped
    # here; the launcher/PATH steps run after the swap succeeds.
    $prevSkipFinalize = $env:NEXUS_SKIP_POSTINSTALL_FINALIZE
    $env:NEXUS_SKIP_POSTINSTALL_FINALIZE = '1'
    try {
        Push-Location -LiteralPath $stagedNew
        & $NodePath $NpmCli install --omit=dev --no-fund --no-audit --ignore-scripts
        if ($LASTEXITCODE -ne 0) { Fail ("npm install failed with exit code {0}." -f $LASTEXITCODE) }
    } finally {
        Pop-Location
        $env:NEXUS_SKIP_POSTINSTALL_FINALIZE = $prevSkipFinalize
    }

    New-Item -ItemType Directory -Force -Path $LauncherDir | Out-Null

    # Swap the staged tree into place with rollback. The old install moves to
    # <install root>.previous; any failure restores it before exiting non-zero.
    $previous = $InstallRoot + '.previous'
    if (Test-Path -LiteralPath $previous) { Remove-Item -LiteralPath $previous -Recurse -Force }
    $hadOld = Test-Path -LiteralPath $InstallRoot
    $backedUp = $false
    try {
        if ($hadOld) {
            Rename-Item -LiteralPath $InstallRoot -NewName (Split-Path -Leaf $previous)
            $backedUp = $true
        }
        # Test hook: lets the test suite exercise the rollback path.
        if ($env:NEXUS_TEST_FAIL_SWAP_AFTER_BACKUP) { Fail 'Simulated swap failure after backup.' }
        Move-Item -LiteralPath $stagedNew -Destination $InstallRoot
    } catch {
        if ($backedUp) {
            if (Test-Path -LiteralPath $InstallRoot) { Remove-Item -LiteralPath $InstallRoot -Recurse -Force -ErrorAction SilentlyContinue }
            Rename-Item -LiteralPath $previous -NewName (Split-Path -Leaf $InstallRoot)
        }
        throw
    }
    if ($hadOld) { Remove-Item -LiteralPath $previous -Recurse -Force }
} finally {
    if ($work -and (Test-Path -LiteralPath $work)) {
        Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
    }
    if (Test-Path -LiteralPath ($InstallRoot + '.new')) {
        Remove-Item -LiteralPath ($InstallRoot + '.new') -Recurse -Force -ErrorAction SilentlyContinue
    }
}

$entry = Join-Path $InstallRoot $relativeEntry

# The CLI is the single writer of the launchers, the user PATH entry, the
# install record, and the PowerShell hook block. No launcher text lives in
# this script, and no machine-level installer is invoked. Both steps are
# idempotent, so a second run replaces the install without duplicating the
# PATH entry or the profile block.
$launcherArgs = @('internal', 'install-launchers', '--home', $HomePath)
if ($PSBoundParameters.ContainsKey('LauncherDir')) { $launcherArgs += @('--launcher-dir', $LauncherDir) }
if ($NoPath) { $launcherArgs += '--no-path' }
if (-not $NoProfile) { $launcherArgs += '--with-profile' }
& $NodePath $entry @launcherArgs
if ($LASTEXITCODE -ne 0) { Fail ("nexus internal install-launchers failed with exit code {0}." -f $LASTEXITCODE) }

# Finalize the new tree: key-storage probe, harness migrations, key rebake.
$env:HOME = $HomePath
& $NodePath $entry finalize-install --home $HomePath
if ($LASTEXITCODE -ne 0) { Fail ("nexus finalize-install failed with exit code {0}." -f $LASTEXITCODE) }

# Install version comes from the installed package.json; 'unknown' when absent.
$installVersion = 'unknown'
$manifestPath = Join-Path $InstallRoot 'packages\setup-cli\package.json'
if (Test-Path -LiteralPath $manifestPath) {
    try {
        $manifestVersion = (Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json).version
        if ($manifestVersion) { $installVersion = [string]$manifestVersion }
    } catch {
        $installVersion = 'unknown'
    }
}

# Banner art and version come from the installed CLI itself (single source).
Write-Output ''
& $NodePath $entry banner

Write-Output ''
Write-Output ('Nexus CLI {0} installed.' -f $installVersion)
Write-Output ('Launcher directory: {0}' -f $LauncherDir)
Write-Output ''
Write-Output 'Open a new terminal window to start using nexus.'