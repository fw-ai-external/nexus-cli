# Windows Release Readiness

Branch: `feat/windows`
Date: 2026-12-04

## 1. Status summary

- Milestones M1 through M15 are implemented.
- 140 of 141 tasks are done.
- Task M10-I8 is blocked on question Q7.
- All work is on branch `feat/windows`.

## 2. Version choice

- The tree is at version 0.12.5.
- Per SPEC M14.R11, a new platform claim is a MINOR release.
- Recommendation: 0.13.0.
- This document records the choice only. It does not bump the version.

## 3. Signing

- No Authenticode certificate is available to this third-party port.
- Release artifacts are unsigned.
- SHA-256 verification is the fallback.
- Note this fact in the PR.

## 4. Hosting

- `install.ps1` is not hosted at `https://nexus.fireworks.ai/install.ps1`.
- Install locally from a checkout.
- This is a friendly third-party PR, not an official release.

## 5. CI

- `.github/workflows/test.yml` exists.
- `.github/workflows/release.yml` exists.
- The 3-OS matrix has not run.
- The windows-native job has not run.
- M13.A1 is pending a green run.

## 6. Q7 / Claude Desktop

Host facts for Windows:

- Claude Desktop is installed as MSIX package `Claude_18.19841.1.0_x64__pzs8sxrjxfjjc`.
- Its data is under `%LOCALAPPDATA%\Packages\Claude_pzs8sxrjxfjjc\LocalCache\Roaming\Claude`.
- `%APPDATA%\Claude` does not exist.
- The platform gate remains closed.

Probe steps:

- [ ] Sign in to Claude Desktop.
- [ ] Send one message.
- [ ] Close Claude Desktop.
- [ ] Locate the profile.
- [ ] Write Fireworks profile candidates.
- [ ] Start Desktop again.
- [ ] Confirm the model picker shows Fireworks.

If the model picker does not show Fireworks, keep the gate closed and
document the limit.

## 7. Manual verification checklist

Source: SPEC section 8. All boxes are unchecked. No item below is
verified yet.

Environment baselines:

- [ ] Windows 11 baseline (Node 22/24; cmd/PS5/PS7)
- [ ] Windows 10 22H2
- [ ] Profile with space and non-ASCII
- [ ] Profile on non-C drive
- [ ] OneDrive-redirected profile
- [ ] Defender on and no Git Bash
- [ ] Locked-file simulations
- [ ] PowerShell 7 absent
- [ ] Both PowerShell tools absent
- [ ] macOS 14
- [ ] Ubuntu 24.04

Scenario list:

- [ ] install
- [ ] login
- [ ] per-harness on/off/status
- [ ] model list
- [ ] update
- [ ] uninstall
- [ ] demo readiness
- [ ] Claude status line
- [ ] nexus status
- [ ] locked write
- [ ] no inspection tool
- [ ] Git-free host

## 8. Known test-environment limits

- The full suite currently has 92 failures.
- Causes of the failures:
  - An empty `FIREWORKS_API_KEY` drives live gateway calls.
  - Host tools are absent: Pi, Codex, Copilot.
  - `.secret-memory` cleanup hits EPERM on this host.
- The same Pi tests fail on a clean baseline worktree.
- Targeted branch tests pass.

## 9. PR notes

- No signing.
- No official hosting.
- CI will run separately.
- The Q7 gate is closed.