import { chmod, mkdir, symlink, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  keyExportCommand,
  resolveCliPath,
  shellQuote,
} from "../../lib/cli/path.mjs";
import { CAN_SYMLINK, itIfSymlinks, slashes, withTempHome } from "../helpers.mjs";
import { stableNodeExec } from "../../lib/system/node-exec.mjs";
import { claudeStatusLineCommand } from "../../lib/harnesses/claude/statusline.mjs";

/**
 * Make `entry` the CLI that resolveCliPath finds: through a ~/.local/bin/nexus
 * symlink where symlinks are allowed, else (Windows without the privilege)
 * through the argv[1] fallback, which resolves to the same real path.
 * @returns {() => void} undo
 */
async function useCliEntry(home, entry) {
  if (CAN_SYMLINK) {
    await mkdir(path.join(home, ".local/bin"), { recursive: true });
    await symlink(entry, path.join(home, ".local/bin/nexus"));
    return () => {};
  }
  const previous = process.argv[1];
  process.argv[1] = entry;
  return () => { process.argv[1] = previous; };
}

describe("cli-path", () => {
  it("uses an existing Homebrew opt Node in saved helper and status-line commands", async () => {
    await withTempHome("cli-stable-node", async (home) => {
      const previous = process.execPath;
      // Homebrew paths use `/`; slashes() keeps them so under a Windows temp home.
      const cellar = slashes(path.join(home, "brew prefix", "Cellar/node@24/24.21.0/bin/node"));
      const stable = slashes(path.join(home, "brew prefix", "opt/node@24/bin/node"));
      const entry = path.join(home, "nexus.mjs");
      await writeFile(entry, "");
      const undo = await useCliEntry(home, entry);
      process.execPath = cellar;
      try {
        for (const available of [false, true]) {
          if (available) {
            await mkdir(path.dirname(stable), { recursive: true });
            await writeFile(stable, "");
          }
          const expected = `${shellQuote(available ? stable : cellar)} `;
          assert.ok(keyExportCommand(home).startsWith(expected));
          assert.ok(claudeStatusLineCommand().startsWith(expected));
        }
      } finally { process.execPath = previous; undo(); }
    });
  });
  it("quotes an interpreter path containing spaces and shell metacharacters", async () => {
    await withTempHome("cli-path-interpreter", async (home) => {
      const entry = path.join(home, "nexus.mjs");
      await writeFile(entry, "");
      const undo = await useCliEntry(home, entry);
      const previous = process.execPath;
      process.execPath = "/example/Node's runtime/node;echo example";
      try {
        assert.equal(keyExportCommand(home), `${shellQuote(process.execPath)} ${shellQuote(realpathSync(entry))} --home ${shellQuote(home)} key export --stored-only`);
      } finally { process.execPath = previous; undo(); }
    });
  });
  // Following the launcher symlink is the behavior under test, so it needs one.
  itIfSymlinks("follows npm-global launcher symlink to nexus.mjs for apiKeyHelper", async () => {
    await withTempHome("cli-path-symlink", async (home) => {
      const binDir = path.join(home, ".local/bin");
      const pkgDir = path.join(home, "pkg");
      const entry = path.join(pkgDir, "nexus.mjs");
      await mkdir(binDir, { recursive: true });
      await mkdir(pkgDir, { recursive: true });
      await writeFile(entry, "#!/usr/bin/env node\n", "utf8");
      await chmod(entry, 0o755);
      await symlink(entry, path.join(binDir, "nexus"));

      const resolved = resolveCliPath(home);
      // resolveCliPath follows symlinks via realpathSync, which
      // canonicalizes (e.g. macOS /var → /private/var) — compare canonically.
      assert.equal(resolved, realpathSync(entry));

      const cmd = keyExportCommand(home);
      assert.ok(cmd.startsWith(`${shellQuote(stableNodeExec(process.execPath))} `));
      assert.match(cmd, /--home /);
      assert.match(cmd, /nexus\.mjs --home .+ key export --stored-only$/);
    });
  });

  it("uses install.sh bash launcher without a node prefix", async () => {
    await withTempHome("cli-path-bash", async (home) => {
      const binDir = path.join(home, ".local/bin");
      const launcher = path.join(binDir, "nexus");
      await mkdir(binDir, { recursive: true });
      await writeFile(
        launcher,
        "#!/usr/bin/env bash\nexec /usr/bin/node /opt/nexus.mjs \"$@\"\n",
        "utf8",
      );
      await chmod(launcher, 0o755);

      const cmd = keyExportCommand(home);
      // The launcher path is canonicalized via realpathSync (macOS /var → /private/var).
      assert.equal(cmd, `${shellQuote(realpathSync(launcher))} --home ${shellQuote(home)} key export --stored-only`);
    });
  });
});
