# Windows Baseline

Measured baseline for the Windows support milestones. Source: SPEC NEXUS-WIN-001, section 4.3 (Measured Baseline).

Date: 2026-12-03
Host: Windows 11 24H2, x64
Node: v24.22.1
Install step: `npm ci --ignore-scripts`, 39 packages, 4.5 MB
Command: `npm test`
Tests: 4275
Pass: 3904
Fail: 37
Skip: 333
Marked incomplete: 1
Suites: 498
Duration: 297 s
CI: None
`.gitattributes`: Absent
`core.autocrlf`: true

## Failure classes

The counts are per failing subtest (they total 38 failure blocks). The run reports
37 failing tests because one test reports two failing subtests.

| Class | Count | Cause |
|---|---|---|
| CRLF line endings | 9 | `install.sh` and the `*.mjs` files are checked out with CRLF. Regex extraction and `\n` assertions fail. |
| POSIX path and quoting assumptions | about 14 | Tests assert macOS or Linux absolute paths and POSIX quoting against the Windows host. |
| Windows 8.3 short paths | 1 | `pwd -W` returns `RWBASK~1` where the test expects the long profile name. |
| Symlink versus junction semantics | 1 | A junction reports `lstat().isSymbolicLink() === true`, but the guard under test expects the opposite. |
| Real Windows defects | 2 | Concurrent data-dir migration reports 6 moves instead of 1. CIM batch inspection fails or times out. |
| Hermes child-output noise | 4 | A helper prints a download banner into JSON stdout. |
| Pi extension install | 6 | `installPiExtension()` returns false. The cause needs triage. CRLF in the generated `index.js` is a candidate. |
| Timing | 1 | A rate-hook end-to-end test depends on a keyring bound. |

Only two of the 37 failures are confirmed product defects. The other failures are
environment, packaging, or test-portability defects. The implementation MUST NOT
describe all 37 failures as product defects.
