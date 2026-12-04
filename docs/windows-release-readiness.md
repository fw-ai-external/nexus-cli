# Windows Release Readiness

Branch: `feat/windows`
Date: 2026-12-04

## 1. Status summary

- Milestones M1 through M15 are implemented.
- 140 of 141 tasks are done.
- Task M10-I8 is no longer blocked; Q7 is resolved.
- All work is on branch `feat/windows`.
- The M7.A7 profile-block fix and the NEXUS_TEST key-verification isolation are committed.

## 2. Open-question probe results

- Q1: RESOLVED (partial). Claude Code 2.1.336 on this host runs UserPromptSubmit command hooks in Git Bash (`bash.exe`, SHELL=C:\Program Files\Git\bin\bash.exe); statusLine did not run in `--print` mode, so its runtime shell is inferred from hooks, not directly observed. The generated `"<node>" "<script>"` command runs in cmd.exe and Git Bash. It fails as a direct PowerShell statement (ParserError, no call operator). A `cmd.exe /d /s /c` wrapper was tested and rejected: with a Node path containing spaces it fails in cmd, and no single quoted form works in cmd, Git Bash, and PowerShell simultaneously. The raw cmd/Git-Bash form is retained.
- Q2: RESOLVED YES. Git Bash converts HOME for a native child: bash sees `/c/Users/<name>`, node sees `C:\Users\<name>` (= `cygpath -w`).
- Q3: RESOLVED. `CLAUDE_CODE_PLUGIN_DIRS` separates with `:` on Unix and `;` on Windows (official Claude Code docs, v2.1.280+); platform delimiter is correct.
- Q4: NOT TESTED (Codex not installed).
- Q5: NOT TESTED (Copilot app not installed).
- Q6: RESOLVED YES. `file:...?mode=rw` works on Node 22.23.5, including paths with spaces (literal and %20); a missing file fails.
- Q7: RESOLVED. Windows Claude Desktop is MSIX 18.19841.1.0. Its real userData is `%LOCALAPPDATA%\Claude-Data\claude_pzs8sxrjxfjjc`, `%APPDATA%\Claude` does not exist, and the app exposes Developer -> Configure Third-Party Inference. The real third-party data directory is `%LOCALAPPDATA%\Claude-3p`, and `desktopDataDir` is fixed to that path. `nexus claude-desktop on` succeeded: the shim is healthy on port 8799 and 16 connectors migrated. The user confirmed the Fireworks picker works. The gate is open. M10-I8 is no longer blocked.

## 3. Version choice

- The tree is at version 0.12.5.
- Per SPEC M14.R11, a new platform claim is a MINOR release.
- Recommendation: 0.13.0.
- This document records the choice only. It does not bump the version.

## 4. Signing

- No Authenticode certificate is available to this third-party port.
- Release artifacts are unsigned.
- SHA-256 verification is the fallback.
- Note this fact in the PR.

## 5. Hosting

- `install.ps1` is not hosted at `https://nexus.fireworks.ai/install.ps1`.
- Install locally from a checkout.
- This is a friendly third-party PR, not an official release.

## 6. CI

- `.github/workflows/test.yml` exists.
- `.github/workflows/release.yml` exists.
- The 3-OS matrix has not run.
- The windows-native job has not run.
- M13.A1 is pending a green run.

## 7. Q7 / Claude Desktop

Host facts for Windows:

- Claude Desktop is installed as MSIX package `Claude_18.19841.1.0_x64__pzs8sxrjxfjjc`.
- Its real userData is `%LOCALAPPDATA%\Claude-Data\claude_pzs8sxrjxfjjc` (see section 2, Q7).
- `%APPDATA%\Claude` does not exist.
- The platform gate is open.

Result:

- `desktopDataDir` is fixed to the real third-party directory `%LOCALAPPDATA%\Claude-3p`.
- `nexus claude-desktop on` succeeded: the shim is healthy on port 8799 and 16 connectors migrated.
- The user confirmed the Fireworks model picker works.

## 8. Manual verification checklist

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

## 9. Known test-environment limits

- The full suite currently has 92 failures.
- Causes of the failures:
  - An empty `FIREWORKS_API_KEY` drives live gateway calls.
  - Host tools are absent: Pi, Codex, Copilot.
  - `.secret-memory` cleanup hits EPERM on this host.
- The same Pi tests fail on a clean baseline worktree.
- Targeted branch tests pass.

## 10. PR notes

- No signing.
- No official hosting.
- CI will run separately.
- The Q7 gate is open.