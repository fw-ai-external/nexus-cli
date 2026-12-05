import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { NEXUS_OWNED_FILENAMES, NEXUS_STRONG_FILENAMES } from "../../lib/system/data-dir.mjs";
import { LAUNCHER_ENTRY_SOURCE, ownedLaunchers } from "../../lib/system/launchers.mjs";

function repoRoot() {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 10; i += 1) {
    if (existsSync(path.join(dir, "install.sh")) && existsSync(path.join(dir, "packages", "setup-cli"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error("repo root not found");
}

const root = repoRoot();
const INSTALL_PATH = path.join(root, "install.sh");
const LAUNCHERS_PATH = path.join(root, "packages", "setup-cli", "lib", "system", "launchers.mjs");

function quotedNames(block) {
  // `[^"]*` (not `+`) so an empty entry like the bare launcher suffix still parses.
  return [...block.matchAll(/"([^"]*)"/g)].map((match) => match[1]);
}

test("install.sh OWNED list equals NEXUS_OWNED_FILENAMES in order", async () => {
  const source = await readFile(INSTALL_PATH, "utf8");
  const block = source.match(/const OWNED = \[([\s\S]*?)\];/)?.[1];
  assert.ok(block, "install.sh foreign_data_dir must embed a 'const OWNED = [...]' list");
  const installer = quotedNames(block);
  const cli = [...NEXUS_OWNED_FILENAMES];
  assert.deepEqual(
    installer,
    cli,
    "install.sh OWNED list drifted from lib/system/data-dir.mjs NEXUS_OWNED_FILENAMES; both sides must change together.\n"
      + `install.sh OWNED:      ${JSON.stringify(installer)}\n`
      + `NEXUS_OWNED_FILENAMES: ${JSON.stringify(cli)}`,
  );
});

test("install.sh STRONG list equals NEXUS_STRONG_FILENAMES in order", async () => {
  const source = await readFile(INSTALL_PATH, "utf8");
  const block = source.match(/const STRONG = \[([\s\S]*?)\];/)?.[1];
  assert.ok(block, "install.sh foreign_data_dir must embed a 'const STRONG = [...]' list");
  const installer = quotedNames(block);
  const cli = [...NEXUS_STRONG_FILENAMES];
  assert.deepEqual(
    installer,
    cli,
    "install.sh STRONG list drifted from lib/system/data-dir.mjs NEXUS_STRONG_FILENAMES; both sides must change together.\n"
      + `install.sh STRONG:      ${JSON.stringify(installer)}\n`
      + `NEXUS_STRONG_FILENAMES: ${JSON.stringify(cli)}`,
  );
});

test("launcher entry regex agrees between install.sh and launchers.mjs", async () => {
  const source = await readFile(INSTALL_PATH, "utf8");
  const fn = source.match(/^foreign_launcher\(\) \{[\s\S]*?^\}$/m)?.[0];
  assert.ok(fn, "install.sh must define foreign_launcher()");
  const shell = fn.match(/grep -Eq '([^']+)'/)?.[1];
  assert.ok(shell, "foreign_launcher must grep with the launcher entry regex");
  // The shell copy uses a capturing group, the JS source a non-capturing one;
  // that difference is cosmetic. Everything else must match exactly.
  const normalize = (re) => re.replace(/\(\?:/g, "(");
  assert.equal(
    normalize(shell),
    normalize(LAUNCHER_ENTRY_SOURCE),
    "launcher entry regex drifted between install.sh foreign_launcher and lib/system/launchers.mjs LAUNCHER_ENTRY_SOURCE; both sides must change together.\n"
      + `install.sh foreign_launcher:  ${shell}\n`
      + `launchers.mjs LAUNCHER_ENTRY_SOURCE: ${LAUNCHER_ENTRY_SOURCE}`,
  );
});

test("LAUNCHER_SUFFIXES and ownedLaunchers agree with install.sh check_names_are_ours", async () => {
  const installSource = await readFile(INSTALL_PATH, "utf8");
  const check = installSource.match(/^check_names_are_ours\(\) \{[\s\S]*?^\}$/m)?.[0];
  assert.ok(check, "install.sh must define check_names_are_ours()");

  const launchersSource = await readFile(LAUNCHERS_PATH, "utf8");
  const suffixBlock = launchersSource.match(/const LAUNCHER_SUFFIXES = \[([^\]]*)\];/)?.[1];
  assert.ok(suffixBlock, "launchers.mjs must define LAUNCHER_SUFFIXES");
  const suffixes = quotedNames(suffixBlock);
  assert.deepEqual(
    suffixes,
    ["", ".cmd"],
    "launchers.mjs LAUNCHER_SUFFIXES drifted from the launchers install.sh check_names_are_ours guards; both sides must change together.\n"
      + `launchers.mjs LAUNCHER_SUFFIXES: ${JSON.stringify(suffixes)}\n`
      + `install.sh check_names_are_ours: ${check.split("\n").filter((line) => line.includes("launchers=")).join(" | ").trim()}`,
  );

  // Every launcher the CLI owns must be guarded by check_names_are_ours:
  // the POSIX bash launcher under ~/.local/bin and the Windows nexus.cmd shim.
  assert.match(
    check,
    /\$\{HOME\}\/\.local\/bin\/nexus\b/,
    "install.sh check_names_are_ours must guard ${HOME}/.local/bin/nexus (LAUNCHER_SUFFIXES entry '').",
  );
  assert.match(
    check,
    /nexus\.cmd/,
    "install.sh check_names_are_ours must guard nexus.cmd (LAUNCHER_SUFFIXES entry '.cmd').",
  );

  // ownedLaunchers must return exactly the owned launcher files it finds,
  // under both names and both suffixes, and must leave foreign files alone.
  const home = await mkdtemp(path.join(os.tmpdir(), "nexus-invariants-launchers-"));
  try {
    const bin = path.join(home, ".local", "bin");
    await mkdir(bin, { recursive: true });
    const owned = `#!/usr/bin/env bash\nexec node "$HOME/.nexus/cli/packages/setup-cli/bin/nexus.mjs" "$@"\n`;
    const foreign = "#!/usr/bin/env bash\nexec node /usr/local/bin/other-tool \"$@\"\n";
    await writeFile(path.join(bin, "nexus"), owned);
    await writeFile(path.join(bin, "nexus.cmd"), owned);
    await writeFile(path.join(bin, "fireconnect"), owned);
    await writeFile(path.join(bin, "fireconnect.cmd"), owned);
    await writeFile(path.join(bin, "other"), foreign);
    const found = (await ownedLaunchers(home))
      .map((file) => path.relative(bin, file).replaceAll(path.sep, "/"))
      .sort();
    assert.deepEqual(
      found,
      ["fireconnect", "fireconnect.cmd", "nexus", "nexus.cmd"],
      "ownedLaunchers must return every owned launcher for LAUNCHER_SUFFIXES x {nexus, fireconnect}, and no foreign launcher.",
    );
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});