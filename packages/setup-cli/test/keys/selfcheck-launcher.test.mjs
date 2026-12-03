import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";

import { verifyKeyExportWorks, windowsLauncherProblem, windowsLauncherTargets } from "../../lib/keys/selfcheck.mjs";
import { withTempHome } from "../helpers.mjs";

// The launcher install.sh writes to ~/.local/bin/nexus, taken from its own
// heredoc so a change to the installer's launcher format fails these specs.
const INSTALL_SH = fileURLToPath(new URL("../../../../install.sh", import.meta.url));
const LAUNCHER_TEMPLATE = (() => {
  const source = readFileSync(INSTALL_SH, "utf8");
  const body = source.match(/^install_cli_launcher\(\) \{[\s\S]*?^\}$/m)?.[0] ?? "";
  return body.match(/cat > "\$\{launcher_path\}" <<EOF\n([\s\S]*?)\nEOF\n/)?.[1] ?? "";
})();

/** The launcher install.sh would write for `cli` with Node at `node`. */
const launcher = (cli, node = "/c/Program Files/nodejs/node") => `${LAUNCHER_TEMPLATE
  .replaceAll("${node_bin}", node)
  .replaceAll("${CLI}", cli)
  .replaceAll("\\$", "$")
  .replaceAll("\\`", "`")}\n`;

it("builds the fixture from install.sh's launcher", () => {
  assert.match(LAUNCHER_TEMPLATE, /\$\{node_bin\}/, "the launcher bakes in Node");
  assert.match(LAUNCHER_TEMPLATE, /"\$\{CLI\}"/, "the launcher execs the CLI entry");
});

it("reads the Windows entry point and Node a bash launcher runs", async () => {
  await withTempHome("selfcheck-launcher-", async (home) => {
    const file = path.join(home, "nexus");
    const cases = [
      ["/c/Users/example/.nexus/cli/packages/setup-cli/bin/nexus.mjs", "C:\\Users\\example\\.nexus\\cli\\packages\\setup-cli\\bin\\nexus.mjs"],
      ["D:/tools/nexus/packages/setup-cli/bin/nexus.mjs", "D:\\tools\\nexus\\packages\\setup-cli\\bin\\nexus.mjs"],
      ["/c/Users/example/.fireconnect/cli/packages/setup-cli/bin/fireconnect.mjs", "C:\\Users\\example\\.fireconnect\\cli\\packages\\setup-cli\\bin\\fireconnect.mjs"],
      // No drive: the path means nothing outside Git Bash.
      ["/home/example/.nexus/cli/packages/setup-cli/bin/nexus.mjs", ""],
    ];
    for (const [cli, entry] of cases) {
      await writeFile(file, launcher(cli));
      assert.deepEqual(windowsLauncherTargets(file), { entry, node: "C:\\Program Files\\nodejs\\node" }, cli);
    }
    await writeFile(file, launcher("/c/x/packages/setup-cli/bin/nexus.mjs", ""));
    assert.equal(windowsLauncherTargets(file).node, "", "no Node found at install time");
    await writeFile(file, "#!/bin/sh\nexec /usr/bin/other-tool \"$@\"\n");
    assert.deepEqual(windowsLauncherTargets(file), { entry: "", node: "" }, "another program's launcher");
    assert.deepEqual(windowsLauncherTargets(path.join(home, "missing")), { entry: "", node: "" }, "no launcher");
  });
});

it("flags a launcher the shell hook could not run", () => {
  const entry = "C:\\nexus\\packages\\setup-cli\\bin\\nexus.mjs";
  const node = "C:\\Program Files\\nodejs\\node";
  const present = new Set([entry, `${node}.exe`]);
  const check = (targets, { files = present, nodeOnPath = false, env = {} } = {}) => windowsLauncherProblem("nexus", targets, {
    exists: (file) => files.has(file),
    nodeOnPath: () => nodeOnPath,
    env,
  });
  assert.equal(check({ entry, node }), "", "both present (Node found as node.exe)");
  assert.match(check({ entry, node }, { files: new Set([`${node}.exe`]) }), /runs C:\\nexus.*does not exist/);
  const noNode = new Set([entry]);
  assert.match(check({ entry, node }, { files: noNode }), /runs Node from .*no `node` is on PATH/);
  assert.equal(check({ entry, node }, { files: noNode, nodeOnPath: true }), "", "the launcher falls back to PATH");
  assert.equal(check({ entry, node }, { files: noNode, env: { NEXUS_NODE_BIN: "C:\\other\\node.exe" } }), "", "overridden");
  // An existing launcher that names no Nexus entry (unreadable, or another
  // program's) leaves the hook nothing to run.
  assert.match(check({ entry: "", node: "" }, { files: new Set() }), /can't be read or doesn't run Nexus/);
  assert.match(check({ entry: "", node }), /can't be read or doesn't run Nexus/);
});

it("looks for a fallback node on the PATH it was given", () => {
  const entry = "C:\\nexus\\packages\\setup-cli\\bin\\nexus.mjs";
  const problem = windowsLauncherProblem("nexus", { entry, node: "C:\\gone\\node" }, {
    env: { PATH: "" },
    exists: (file) => file === entry,
  });
  // The default PATH check reads `env`, not this process's PATH.
  assert.match(problem, /no `node` is on PATH/);
  // A node.exe on the given PATH is enough, checked through the same `exists`.
  assert.equal(windowsLauncherProblem("nexus", { entry, node: "C:\\gone\\node" }, {
    env: { PATH: "C:\\node" },
    exists: (file) => file === entry || file === "C:\\node\\node.exe",
  }), "");
});

// Runs on every OS: CI has no Windows job, so this pins the Windows branch of
// verifyKeyExportWorks itself, not just its helpers.
it("fails the Windows self-check for a launcher the shell hook can't run", async () => {
  await withTempHome("selfcheck-windows-", async (home) => {
    const file = path.join(home, ".local", "bin", "nexus");
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, launcher("/c/nexus-removed-install-example/packages/setup-cli/bin/nexus.mjs"));
    const removed = await verifyKeyExportWorks(home, { platform: "win32" });
    assert.equal(removed.ok, false);
    assert.match(removed.reason, /does not exist; re-run the Nexus CLI installer/);

    await writeFile(file, "#!/bin/sh\nexec /usr/bin/other-tool \"$@\"\n");
    const foreign = await verifyKeyExportWorks(home, { platform: "win32" });
    assert.equal(foreign.ok, false);
    assert.match(foreign.reason, /doesn't run Nexus/);
  });
});
