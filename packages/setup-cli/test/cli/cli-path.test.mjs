import { chmod, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  keyExportCommand,
  quoteCommandForPlatform,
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

/**
 * Run `body` with process.platform reported as win32 and LOCALAPPDATA pointed
 * at a fake launcher directory. resolveCliPath branches on process.platform
 * (and ignores `home` on win32), so Windows cases must fake the platform.
 * @param {string | undefined} localAppData value for LOCALAPPDATA
 * @param {string | undefined} [argvEntry] value for process.argv[1]
 * @param {() => unknown} body
 */
async function withFakeWin32(localAppData, body, argvEntry) {
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
  const previousLocalAppData = process.env.LOCALAPPDATA;
  const previousArgv1 = process.argv[1];
  Object.defineProperty(process, "platform", {
    value: "win32",
    configurable: true,
    enumerable: descriptor ? descriptor.enumerable : true,
  });
  if (localAppData === undefined) delete process.env.LOCALAPPDATA;
  else process.env.LOCALAPPDATA = localAppData;
  if (argvEntry !== undefined) process.argv[1] = argvEntry;
  try {
    return await body();
  } finally {
    if (descriptor) Object.defineProperty(process, "platform", descriptor);
    if (previousLocalAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = previousLocalAppData;
    process.argv[1] = previousArgv1;
  }
}

/**
 * Write an empty launcher file and return its path.
 * @param {string} binDir
 * @param {string} name file name, extension included
 */
async function writeFakeLauncher(binDir, name) {
  await mkdir(binDir, { recursive: true });
  const file = path.join(binDir, name);
  await writeFile(file, "", "utf8");
  return file;
}

/**
 * Compare against the canonical path, the way resolveCliPath returns it.
 * @param {string} p
 */
function canonical(p) {
  return realpathSync(p);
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
          // keyExportCommand is pinned to darwin, so shellQuote is the right
          // expectation there. The status-line command quotes for the host
          // shell, so build its prefix with quoteCommandForPlatform.
          const node = available ? stable : cellar;
          const expected = `${shellQuote(node)} `;
          assert.ok(keyExportCommand(home, "darwin").startsWith(expected));
          assert.ok(claudeStatusLineCommand().startsWith(`${quoteCommandForPlatform([node])} `));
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
        assert.equal(keyExportCommand(home, "linux"), `${shellQuote(process.execPath)} ${shellQuote(realpathSync(entry))} --home ${shellQuote(home)} key export --stored-only`);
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

      const resolved = resolveCliPath(home, "darwin");
      // resolveCliPath follows symlinks via realpathSync, which
      // canonicalizes (e.g. macOS /var → /private/var) — compare canonically.
      assert.equal(resolved, realpathSync(entry));

      const cmd = keyExportCommand(home, "darwin");
      assert.ok(cmd.startsWith(`${shellQuote(stableNodeExec(process.execPath))} `));
      assert.match(cmd, /--home /);
      if (process.platform === "win32") {
        // Windows host paths contain spaces, so the POSIX shell quoting used
        // by the "darwin" platform argument wraps each path in single quotes.
        // Rebuild the command with the same quoteCommandForPlatform call that
        // keyExportCommand uses and compare exactly.
        const expected = quoteCommandForPlatform(
          [
            stableNodeExec(process.execPath),
            realpathSync(entry),
            "--home",
            home,
            "key",
            "export",
            "--stored-only",
          ],
          "darwin",
        );
        assert.equal(cmd, expected);
      } else {
        assert.match(cmd, /nexus\.mjs --home .+ key export --stored-only$/);
      }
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

      const cmd = keyExportCommand(home, "linux");
      // The launcher path is canonicalized via realpathSync (macOS /var → /private/var).
      assert.equal(cmd, `${shellQuote(realpathSync(launcher))} --home ${shellQuote(home)} key export --stored-only`);
    });
  });

  // win32 launcher resolution (M5.R15 / M7): %LOCALAPPDATA%\nexus\bin only.
  describe("win32", () => {
    it("prefers nexus.cmd, then nexus.ps1, then nexus.mjs", async () => {
      await withTempHome("cli-path-win32-order", async (home) => {
        const localAppData = path.join(home, "localappdata");
        const binDir = path.join(localAppData, "nexus", "bin");
        const cmd = await writeFakeLauncher(binDir, "nexus.cmd");
        const ps1 = await writeFakeLauncher(binDir, "nexus.ps1");
        const mjs = await writeFakeLauncher(home, "nexus.mjs");

        // Both launchers present: nexus.cmd wins.
        await withFakeWin32(localAppData, () => {
          assert.equal(resolveCliPath(home, "win32"), canonical(cmd));
        }, mjs);

        // nexus.cmd removed: nexus.ps1 wins.
        await rm(cmd);
        await withFakeWin32(localAppData, () => {
          assert.equal(resolveCliPath(home, "win32"), canonical(ps1));
        }, mjs);

        // Both removed: the argv[1] fallback resolves nexus.mjs.
        await rm(ps1);
        await withFakeWin32(localAppData, () => {
          assert.equal(resolveCliPath(home, "win32"), canonical(mjs));
          assert.equal(path.extname(resolveCliPath(home, "win32")), ".mjs");
        }, mjs);
      });
    });

    it("never returns the extension-less bash launcher on win32", async () => {
      await withTempHome("cli-path-win32-no-bash", async (home) => {
        const localAppData = path.join(home, "localappdata");
        const binDir = path.join(localAppData, "nexus", "bin");
        const bash = await writeFakeLauncher(binDir, "nexus");
        const cmd = await writeFakeLauncher(binDir, "nexus.cmd");
        const mjs = await writeFakeLauncher(home, "nexus.mjs");

        // The extension-less launcher sits next to nexus.cmd: cmd wins.
        await withFakeWin32(localAppData, () => {
          const resolved = resolveCliPath(home, "win32");
          assert.notEqual(resolved, canonical(bash));
          assert.equal(resolved, canonical(cmd));
        }, mjs);

        // Only the extension-less launcher exists: the argv[1] fallback wins.
        await rm(cmd);
        await withFakeWin32(localAppData, () => {
          const resolved = resolveCliPath(home, "win32");
          assert.notEqual(resolved, canonical(bash));
          assert.equal(resolved, canonical(mjs));
          assert.notEqual(path.extname(resolved), "");
          assert.ok(!resolved.endsWith(`${path.sep}nexus`));
        }, mjs);

        // Without LOCALAPPDATA at all, the bash launcher is still not used.
        await withFakeWin32(undefined, () => {
          const resolved = resolveCliPath(home, "win32");
          assert.notEqual(resolved, canonical(bash));
          assert.equal(resolved, canonical(mjs));
        }, mjs);
      });
    });

    it("keyExportCommand has no single-quoted Windows path", async () => {
      await withTempHome("cli-path-win32-quote", async (home) => {
        const binDir = path.join(home, "localappdata", "nexus", "bin");
        const cmdLauncher = await writeFakeLauncher(binDir, "nexus.cmd");

        await withFakeWin32(path.join(home, "localappdata"), () => {
          const command = keyExportCommand(home, "win32");
          // cmd quoting double-quotes every value; no POSIX single quotes.
          assert.ok(!command.includes("'"), `no single quotes expected: ${command}`);
          assert.ok(command.startsWith(`"${canonical(cmdLauncher)}" `), command);
          assert.ok(command.includes(`"--home" "${home}"`), command);
          assert.match(command, /"key" "export" "--stored-only"$/, command);
        });
      });
    });
  });
});
