import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { IS_WINDOWS, gitBashDir } from "../platform.mjs";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../..",
);
const INSTALL_PATH = path.join(REPO_ROOT, "install.sh");
const BASH = IS_WINDOWS ? path.join(gitBashDir(), "bash.exe") : "/bin/bash";

/**
 * Run install.sh's `install_windows_cmd_shim` under Git Bash with stub `uname`,
 * `cygpath` and `node` executables, and report what it asked `node` to run.
 *
 * install.sh no longer hand-writes `nexus.cmd`/`nexus.ps1` with a heredoc. The
 * CLI is the single writer, so the shim only delegates to
 * `nexus internal install-launchers --home <windows home>`. The launcher text
 * itself, including the Node 22 `--disable-warning` flag, is covered by the
 * CLI's own launcher tests, so this spec pins the delegation instead.
 */
async function runInstallWindowsShim(root, label) {
  const home = path.join(root, `home-${label}`);
  const tools = path.join(root, `tools-${label}`);
  const nodeLog = path.join(root, `node-${label}.log`);
  const cli = path.join(root, "cli.mjs");
  await mkdir(tools, { recursive: true });
  await writeFile(path.join(tools, "uname"), "#!/usr/bin/env bash\necho MSYS_NT-10.0\n");
  // `cygpath -w <path>` answers with a Windows path built from the leaf name.
  await writeFile(
    path.join(tools, "cygpath"),
    `#!/usr/bin/env bash
if [ "\${1:-}" = "-w" ]; then
  printf 'C:\\\\repro\\\\%s\\n' "$(basename "$2")"
else
  printf '%s\\n' "$2"
fi
`,
  );
  await writeFile(
    path.join(tools, "node"),
    `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> '${nodeLog}'\n`,
  );
  await Promise.all([
    chmod(path.join(tools, "uname"), 0o755),
    chmod(path.join(tools, "cygpath"), 0o755),
    chmod(path.join(tools, "node"), 0o755),
  ]);

  const installSource = await readFile(INSTALL_PATH, "utf8");
  const runner = path.join(root, `install-functions-${label}.sh`);
  // install.sh runs under `set -euo pipefail` and reads ${CLI}; only that one
  // variable needs a value here, because install_note appends to an array the
  // script initialises itself.
  await writeFile(
    runner,
    installSource.replace(/\nmain "\$@"\s*$/, `\nCLI="${cli}"\ninstall_windows_cmd_shim "$1"\n`),
  );

  const env = {
    ...process.env,
    HOME: home,
    // The stubs come first so they win; Git Bash's own directory follows so
    // coreutils (dirname, basename, grep) stay reachable on Windows.
    PATH: IS_WINDOWS
      ? [tools, gitBashDir(), process.env.PATH ?? process.env.Path ?? ""].filter(Boolean).join(";")
      : [tools, process.env.PATH ?? ""].filter(Boolean).join(":"),
  };
  const result = spawnSync(BASH, [runner, path.join(tools, "node")], { encoding: "utf8", env });
  assert.equal(result.status, 0, result.stderr);

  return { home, installSource, nodeCalls: existsSync(nodeLog) ? await readFile(nodeLog, "utf8") : "" };
}

describe("Windows installer launcher", () => {
  it("delegates Windows launcher writes to nexus internal install-launchers", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "fc-windows-launcher-"));
    try {
      const { home, installSource, nodeCalls } = await runInstallWindowsShim(root, "run");
      const lines = nodeCalls.trim().split("\n").filter(Boolean);

      // One delegation, to the CLI's hidden command, for the Windows home.
      assert.deepEqual(lines, [
        `${path.join(root, "cli.mjs")} internal install-launchers --home C:\\repro\\home-run`,
      ]);
      // The default launcher directory is used, so no --launcher-dir override.
      assert.doesNotMatch(lines[0], /--launcher-dir/);

      // install.sh hands off instead of emitting a shim of its own. The
      // delegation names the Windows home and leaves the launcher directory at
      // its default, so it must not pass --launcher-dir as an argument.
      assert.match(installSource, /internal install-launchers --home "\$\{home_win\}"/);
      assert.doesNotMatch(installSource, /@echo off/);
      assert.doesNotMatch(installSource, /internal install-launchers[^\n]*--launcher-dir/);

      // Nothing was written into the POSIX bin directory any more.
      assert.equal(existsSync(path.join(home, ".local/bin/nexus.cmd")), false);
      assert.equal(existsSync(path.join(home, ".local/bin/nexus.ps1")), false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});