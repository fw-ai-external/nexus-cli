# Release

This document defines the release policy for Nexus CLI. It covers versioning, supported
versions, the installer URL, signing, hash checking, and release artifacts.

## Version policy

Nexus CLI uses semantic versioning: `major.minor.patch`. The version lives in
`packages/setup-cli/package.json`. The current version is `0.12.5`. The release tag is
`v<version>`, so version `0.12.5` ships as tag `v0.12.5`.

| Class | Meaning | Example |
|---|---|---|
| `minor` | A new platform claim: a new supported platform, harness claim, or documented capability. | Add support for a new operating system. |
| `patch` | A fix: a defect fix or documentation fix. No new claim. | Fix an install defect; correct a wrong statement. |
| `major` | A breaking change to configuration or command-line flags. | Rename or remove a config key; remove or rename a flag; change a default that breaks an existing setup. |

Bump exactly one class per release. Pick the highest class that applies.

## Supported versions

| Platform | Requirement |
|---|---|
| Windows | `Windows 10` and `Windows 11`, x64 |
| PowerShell | `PowerShell 5.1` or later (Windows PowerShell 5.1 is the minimum; PowerShell 7 is supported) |
| Node.js | `Node.js 22` or later |
| POSIX | macOS and Linux with bash and Node.js 22 or later |

POSIX only: macOS and Linux with bash and Node.js 22 or later. install.sh is not a Windows path.
Windows uses `install.ps1`. Run every Windows command in PowerShell. Do not use Git Bash. Do not
use WSL.

## Installer URL

The hosted installer URL is https://nexus.fireworks.ai/install.ps1

Run this one-line PowerShell command to install from the hosted URL:

```powershell
irm https://nexus.fireworks.ai/install.ps1 | iex
```

## Signing gate

Code signing of `install.ps1` and of any `.exe` runs only when the release identity secret is
present. Signing never runs on a developer workstation without the secret.

The secrets are named literally:

- `NEXUS_WINDOWS_SIGNING_P12_BASE64`
- `NEXUS_WINDOWS_SIGNING_P12_PASSWORD`

When the secret is present, `signtool` adds an RFC 3161 timestamp. When the secret is absent,
an unsigned release artifact is labelled unsigned.

## Hash check

Every zip artifact has a matching line in `SHA256SUMS`. Each line uses this format:
`<64 lowercase hex><two spaces><file name>`.

If the downloaded artifact hash does not match `SHA256SUMS`, the hash check fails. On failure,
the installer leaves the old install in place and deletes the partial download. The exit code is
non-zero and no files are replaced.

## Release artifacts

A release produces these artifacts:

- The zip: `nexus-cli-<version>.zip`
- `SHA256SUMS`
- `install.ps1`
- The windows-native job result

Build the zip and the checksums with these commands:

```sh
node scripts/release/build-release.mjs tmp/release
node scripts/release/write-checksums.mjs tmp/release
```

`build-release.mjs` writes `tmp/release/nexus-cli-<version>.zip`. `write-checksums.mjs` reads
every zip in that folder and writes `tmp/release/SHA256SUMS`.
