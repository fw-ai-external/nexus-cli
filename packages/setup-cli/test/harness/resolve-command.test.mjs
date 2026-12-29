import assert from "node:assert/strict";
import { chmod, mkdir, readFile, stat, symlink, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { spawnSync } from "node:child_process";
import { it } from "node:test";
import {
  commandFallbackDirs,
  harnessCommandEnv,
  readLoginShellPath,
  resetHarnessCommandPathForTests,
  resolveHarnessCommand,
  resolveHarnessCommandAsync,
} from "../../lib/harness/detect.mjs";
import { installedClaudeCodeVersion } from "../../lib/harnesses/claude/claude-code-version.mjs";
import { listOrgConnectorsViaClaudeCli } from "../../lib/harnesses/claude-desktop/profile-lane.mjs";
import { stopDaemonViaCodex } from "../../lib/harnesses/codex/ide-running.mjs";
import { installedDroidBinaries } from "../../lib/harnesses/droid/key-helper.mjs";
import { withTempHome, withTempHomeEnv } from "../helpers.mjs";
import { stableNodeExec } from "../../lib/system/node-exec.mjs";

it("resolves fallback commands, prefers PATH, and tolerates missing commands", async () => {
  await withTempHomeEnv("resolve-command-", async (home) => {
    const fallback = path.join(home, ".npm-global", "bin");
    const primary = path.join(home, "bin");
    await mkdir(fallback, { recursive: true });
    await mkdir(primary);
    for (const dir of [fallback, primary]) {
      await writeFile(path.join(dir, "example-harness"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    }
    const options = { env: { PATH: primary, NEXUS_TEST: "1" }, platform: "linux", root: home };
    assert.equal(resolveHarnessCommand("example-harness", home, options), path.join(primary, "example-harness"));
    options.env.PATH = "";
    assert.equal(resolveHarnessCommand("example-harness", home, options), path.join(fallback, "example-harness"));
    assert.equal(await resolveHarnessCommandAsync("example-harness", home, options), path.join(fallback, "example-harness"));
    assert.equal(await resolveHarnessCommandAsync("example-absent", home, options), "");
    assert.equal(resolveHarnessCommand("example-absent", home, options), "");
    assert.equal(resolveHarnessCommand(null, home, options), "");
  });
});

it("skips workspace-local, node_modules/.bin, world-writable, and Windows UNC commands", async () => {
  await withTempHomeEnv("resolve-untrusted-", async (home) => {
    const trustedDir = path.join(home, ".local", "bin");
    const workspace = path.join(home, "workspace");
    const workspaceBin = path.join(workspace, "bin");
    const projectShimDir = path.join(home, "other-repo", "node_modules", ".bin");
    await mkdir(trustedDir, { recursive: true, mode: 0o755 });
    await mkdir(workspaceBin, { recursive: true, mode: 0o755 });
    await mkdir(projectShimDir, { recursive: true, mode: 0o755 });

    const trustedBin = path.join(trustedDir, "example-harness");
    const workspaceFile = path.join(workspaceBin, "example-harness");
    const projectShim = path.join(projectShimDir, "example-harness");
    await writeFile(trustedBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await writeFile(workspaceFile, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await writeFile(projectShim, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

    // Windows UNC PATH entries must be ignored.
    assert.equal(
      resolveHarnessCommand("example-harness", home, {
        env: { PATH: "\\\\evil-server\\share", PATHEXT: ".EXE", NEXUS_TEST: "1" },
        platform: "win32",
        root: home,
      }),
      "",
    );

    if (process.platform === "win32") return;

    // Project node_modules/.bin shims are skipped in favor of trusted installs.
    assert.equal(
      resolveHarnessCommand("example-harness", home, {
        env: { PATH: `${projectShimDir}:${trustedDir}`, NEXUS_TEST: "1" },
        platform: process.platform,
        root: home,
      }),
      trustedBin,
    );

    // World-writable files and directories are skipped.
    const wwDir = path.join(home, "world-writable-dir");
    await mkdir(wwDir, { mode: 0o777 });
    await chmod(wwDir, 0o777);
    await writeFile(path.join(wwDir, "example-harness"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const wwFileDir = path.join(home, "world-writable-file-dir");
    await mkdir(wwFileDir, { mode: 0o755 });
    const wwFile = path.join(wwFileDir, "example-harness");
    await writeFile(wwFile, "#!/bin/sh\nexit 0\n", { mode: 0o777 });
    await chmod(wwFile, 0o777);
    assert.equal(
      resolveHarnessCommand("example-harness", home, {
        env: { PATH: `${wwDir}:${wwFileDir}:${trustedDir}`, NEXUS_TEST: "1" },
        platform: process.platform,
        root: home,
      }),
      trustedBin,
    );

    // Workspace-local binaries (direct PATH entries or symlinks targeting cwd) are skipped.
    const cwd = process.cwd();
    process.chdir(workspace);
    try {
      assert.equal(
        resolveHarnessCommand("example-harness", home, {
          env: { PATH: `${workspaceBin}:${trustedDir}`, NEXUS_TEST: "1" },
          platform: process.platform,
          root: home,
        }),
        trustedBin,
      );
      await unlink(trustedBin);
      await symlink(workspaceFile, trustedBin);
      assert.equal(
        resolveHarnessCommand("example-harness", home, {
          env: { PATH: trustedDir, NEXUS_TEST: "1" },
          platform: process.platform,
          root: home,
        }),
        "",
      );
    } finally {
      process.chdir(cwd);
    }
  });
});

it("skips Windows shell shims and keeps searching for native executables", async () => {
  await withTempHomeEnv("resolve-windows-", async (home) => {
    const fallback = path.join(home, "AppData", "Roaming", "npm");
    await mkdir(fallback, { recursive: true });
    await writeFile(path.join(home, "example-harness.CMD"), "");
    const options = { env: { PATH: home, PATHEXT: ".CMD;.BAT;.EXE" }, platform: "win32" };
    assert.equal(resolveHarnessCommand("example-harness", home, options), "");
    await writeFile(path.join(fallback, "example-harness.EXE"), "");
    assert.equal(resolveHarnessCommand("example-harness", home, options), path.join(fallback, "example-harness.EXE"));
  });
});

it("never resolves a command from a relative PATH entry or Windows APPDATA", async () => {
  await withTempHomeEnv("resolve-windows-relative-", async (home) => {
    // A planted program in a directory named relatively to the current
    // directory must not be picked, since callers run it. The test runs from
    // `home` so the entry is relative even when the checkout and the temp
    // directory sit on different drives.
    const planted = path.join(home, "planted");
    await mkdir(planted);
    await writeFile(path.join(planted, "example-harness.EXE"), "", { mode: 0o755 });
    await mkdir(path.join(planted, "npm"));
    await writeFile(path.join(planted, "npm", "example-harness.EXE"), "", { mode: 0o755 });
    const cwd = process.cwd();
    process.chdir(home);
    try {
      const env = { PATH: "planted", PATHEXT: ".EXE", APPDATA: "planted", NEXUS_TEST: "1" };
      assert.equal(resolveHarnessCommand("example-harness", home, { env, platform: "win32", root: home }), "");
      await writeFile(path.join(planted, "example-harness"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      assert.equal(resolveHarnessCommand("example-harness", home, { env, platform: "linux", root: home }), "");
      assert.ok(harnessCommandEnv(path.join(home, "example-harness"), env, "linux").PATH.startsWith(`${home}:`));
    } finally {
      process.chdir(cwd);
    }
  });
});

// Only a real Windows path is a drive-letter PATH entry, so this needs Windows.
it("resolves a Windows command from an absolute PATH entry, quoted or not", {
  skip: process.platform !== "win32" && "needs drive-letter paths",
}, async () => {
  await withTempHomeEnv("resolve-windows-absolute-", async (home) => {
    const dir = path.join(home, "tools dir");
    await mkdir(dir);
    // The match is spelled with PATHEXT's extension, as Windows looks it up.
    await writeFile(path.join(dir, "example-harness.EXE"), "");
    for (const entry of [dir, `"${dir}"`]) {
      const env = { PATH: `${entry};C:\\nonexistent`, PATHEXT: ".EXE", NEXUS_TEST: "1" };
      assert.equal(resolveHarnessCommand("example-harness", home, { env, platform: "win32" }), path.join(dir, "example-harness.EXE"), entry);
    }
  });
});

it("uses the login-shell PATH only after local lookup fails", { skip: process.platform === "win32" }, async () => {
  await withTempHomeEnv("resolve-login-", async (home) => {
    const dir = path.join(home, "custom-bin");
    await mkdir(dir);
    const bin = path.join(dir, "example-harness");
    await writeFile(bin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const shell = path.join(home, "login-shell");
    await writeFile(shell, `#!/bin/sh\nPATH=${JSON.stringify(dir + ":/usr/bin:/bin")}\nexport PATH\n/bin/sh -c "$3"\n`, { mode: 0o755 });
    const options = { env: { PATH: "", NEXUS_TEST: "1" }, platform: "linux", root: home, shell };
    assert.equal(await resolveHarnessCommandAsync("example-harness", home, options), bin);
    assert.equal(await resolveHarnessCommandAsync("example-harness", home, { ...options, shell: path.join(home, "missing-shell") }), "");
  });
});

it("refreshes bundled Codex rows without using project shims, symlinks, or credentials", { skip: process.platform === "win32" }, async () => {
  await withTempHome("resolve-stock-", async (home) => {
    const bin = path.join(home, ".npm-global", "bin", "codex");
    const shimDir = path.join(home, "project", "node_modules", ".bin");
    const shim = path.join(shimDir, "codex");
    const original = path.join(home, ".codex");
    await mkdir(path.dirname(bin), { recursive: true, mode: 0o755 });
    await mkdir(shimDir, { recursive: true });
    await mkdir(original);
    await writeFile(path.join(original, "auth.json"), "example-auth-fixture");
    await writeFile(shim, '#!/bin/sh\nprintf \'%s\\n\' \'{"models":[{"slug":"gpt-example-shadow"}]}\'\n', { mode: 0o755 });
    await symlink(shim, bin);
    const moduleUrl = new URL("../../lib/harnesses/codex/stock-models.mjs", import.meta.url).href;
    const probe = (expected) => spawnSync(process.execPath, ["--input-type=module", "-e", `
      import assert from 'node:assert/strict';
      import { refreshCodexStockModels, cachedCodexStockModels } from ${JSON.stringify(moduleUrl)};
      const refreshed = await refreshCodexStockModels({ home: ${JSON.stringify(home)}, resolverOptions: { root: ${JSON.stringify(home)} } });
      assert.equal(refreshed, process.argv[1] === 'true');
      assert.equal(cachedCodexStockModels()?.[0].slug, refreshed ? 'gpt-example-new' : undefined);
    `, String(expected)], {
      env: { ...process.env, HOME: home, PATH: shimDir, CODEX_HOME: original, OPENAI_API_KEY: "example-env-fixture", NEXUS_TEST: "", NEXUS_CACHE_DIR: path.join(home, "cache") },
      encoding: "utf8", timeout: 15_000,
    });
    let child = probe(false);
    assert.equal(child.status, 0, child.stderr);
    await unlink(bin);
    await writeFile(bin, [
      "#!/bin/sh",
      '[ "$1 $2 $3" = "debug models --bundled" ] || exit 2',
      '[ "$HOME" = "$CODEX_HOME" ] && [ ! -e "$CODEX_HOME/auth.json" ] && [ -z "$OPENAI_API_KEY" ] || exit 3',
      'printf \'%s\\n\' \'{"models":[{"slug":"gpt-example-new"}]}\'',
      "",
    ].join("\n"), { mode: 0o755 });
    child = probe(true);
    assert.equal(child.status, 0, child.stderr);
    assert.equal(await readFile(path.join(original, "auth.json"), "utf8"), "example-auth-fixture");
  });
});

// The probe reads the list with the newer of the `codex` command and the
// ChatGPT app's codex; a tie keeps the command.
const STOCK_PROBE_CASES = [
  { name: "refreshes stock Codex rows with the ChatGPT app's own codex when no command exists", app: "0.169.0", cli: null, wins: "app" },
  { name: "reads the list with the ChatGPT app's codex when it is newer than the command", app: "0.169.0-alpha.11.1", cli: "0.163.0", wins: "app" },
  { name: "reads the list with the codex command when it is newer than the app's", app: "0.169.0-alpha.11.1", cli: "0.170.0", wins: "cli" },
  { name: "keeps the codex command when both report the same version", app: "0.169.0", cli: "0.169.0", wins: "cli" },
  { name: "keeps the codex command when its version is unreadable", app: "0.150.0", cli: "dev", wins: "cli" },
];

for (const { name, app, cli, wins } of STOCK_PROBE_CASES) {
  it(name, { skip: process.platform === "win32" }, async () => {
    await withTempHome("resolve-stock-app-", async (home) => {
      const fakeCodex = async (bin, version, slugs) => {
        await mkdir(path.dirname(bin), { recursive: true, mode: 0o755 });
        await writeFile(bin, [
          "#!/bin/sh",
          `[ "$1" = "--version" ] && { echo 'codex-cli ${version}'; exit 0; }`,
          '[ "$1 $2" = "debug models" ] || exit 2',
          `printf '%s\\n' '${JSON.stringify({ models: slugs.map((slug) => ({ slug })) })}'`,
          "",
        ].join("\n"));
        await chmod(bin, 0o755);
      };
      // The newer install has more bundled rows.
      const appSlugs = ["gpt-example-sol", "gpt-example-newest"];
      const cliSlugs = ["gpt-example-cli"];
      await fakeCodex(path.join(home, "Applications", "ChatGPT.app", "Contents", "Resources", "codex-cli", "bin", "codex"), app, appSlugs);
      if (cli) {
        await fakeCodex(path.join(home, ".npm-global", "bin", "codex"), cli, cliSlugs);
      }
      const withCli = wins === "cli";
      const moduleUrl = new URL("../../lib/harnesses/codex/stock-models.mjs", import.meta.url).href;
      const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
        import assert from 'node:assert/strict';
        import { refreshCodexStockModels, cachedCodexStockModels } from ${JSON.stringify(moduleUrl)};
        assert.equal(await refreshCodexStockModels({ home: ${JSON.stringify(home)}, resolverOptions: { root: ${JSON.stringify(home)}, platform: 'darwin' } }), true);
        assert.deepEqual(cachedCodexStockModels().map((row) => row.slug), ${JSON.stringify(withCli ? cliSlugs : appSlugs)});
      `], { // PATH is empty so a host codex (e.g. /usr/bin/codex) is never found or run.
      env: { ...process.env, HOME: home, PATH: "", NEXUS_TEST: "", NEXUS_DETECT_LOGIN_SHELL: "0", NEXUS_CACHE_DIR: path.join(home, "cache") }, encoding: "utf8", timeout: 15_000 });
      assert.equal(child.status, 0, child.stderr);
    });
  });
}

it("supplies sibling interpreters and the Node runtime to resolved scripts", { skip: process.platform === "win32" }, async () => {
  await withTempHomeEnv("resolve-interpreter-", async (home) => {
    const bin = path.join(home, "example-harness");
    await writeFile(bin, "#!/usr/bin/env example-interpreter\n", { mode: 0o755 });
    await writeFile(path.join(home, "example-interpreter"), '#!/bin/sh\nprintf "example-ok"\n', { mode: 0o755 });
    const env = { PATH: "", HOME: home };
    assert.notEqual(spawnSync(bin, [], { env }).status, 0);
    const childEnv = harnessCommandEnv(bin, env);
    assert.deepEqual(childEnv.PATH.split(path.delimiter), [home, path.dirname(stableNodeExec(process.execPath))]);
    assert.equal(spawnSync(bin, [], { env: childEnv, encoding: "utf8" }).stdout, "example-ok");
    assert.equal(harnessCommandEnv("example-harness", env), env);
    assert.equal(harnessCommandEnv(bin, { PATH: "/example/bin" }).PATH.split(path.delimiter)[0], "/example/bin");
    assert.equal(harnessCommandEnv(bin, childEnv).PATH, childEnv.PATH);
    const preferred = path.join(home, "preferred");
    await mkdir(preferred);
    await writeFile(path.join(preferred, "example-interpreter"), '#!/bin/sh\nprintf "preferred-ok"\n', { mode: 0o755 });
    assert.equal(spawnSync(bin, [], { env: harnessCommandEnv(bin, { PATH: preferred }), encoding: "utf8" }).stdout, "preferred-ok");
    assert.equal(env.PATH, "");

    const workspace = path.join(home, "workspace");
    const workspaceBin = path.join(workspace, "bin");
    const shimBin = path.join(home, "other", "node_modules", ".bin");
    const worldWritable = path.join(home, "world-writable");
    for (const dir of [workspaceBin, shimBin, worldWritable]) {
      await mkdir(dir, { recursive: true, mode: 0o755 });
      await writeFile(path.join(dir, "example-interpreter"), '#!/bin/sh\nprintf "untrusted"\n', { mode: 0o755 });
    }
    await chmod(worldWritable, 0o777);
    const savedCwd = process.cwd();
    process.chdir(workspace);
    try {
      const untrustedEnv = {
        HOME: home,
        PATH: [workspaceBin, shimBin, worldWritable, preferred].join(path.delimiter),
      };
      for (const targetPlatform of [process.platform, process.platform === "darwin" ? "linux" : "darwin"]) {
        const filtered = harnessCommandEnv(bin, untrustedEnv, targetPlatform, { home, root: home });
        const filteredDirs = filtered.PATH.split(path.delimiter);
        assert.equal(filteredDirs.includes(workspaceBin), false, targetPlatform);
        assert.equal(filteredDirs.includes(shimBin), false, targetPlatform);
        assert.equal(filteredDirs.includes(worldWritable), false, targetPlatform);
        assert.equal(filteredDirs[0], preferred, targetPlatform);
        assert.equal(spawnSync(bin, [], { env: filtered, encoding: "utf8" }).stdout, "preferred-ok", targetPlatform);
      }
      const winFiltered = harnessCommandEnv(
        "C:\\Users\\dev\\bin\\claude.exe",
        { PATH: "\\\\evil-host\\share\\bin;C:\\repo\\node_modules\\.bin;C:\\Tools\\bin" },
        "win32",
        { home: "C:\\Users\\dev" },
      );
      assert.equal(winFiltered.PATH.includes("evil-host"), false);
      assert.equal(winFiltered.PATH.includes("node_modules"), false);
      assert.equal(winFiltered.PATH.split(";")[0], "C:\\Tools\\bin");
    } finally {
      process.chdir(savedCwd);
    }
  });
});

it("keeps workspace cwd filtering active when an alternate --home sits inside or around the checkout", { skip: process.platform === "win32" }, async () => {
  await withTempHome("resolve-alt-home-", async (base) => {
    const realHome = path.join(base, "real-home");
    const emptyRoot = path.join(base, "empty-root");
    const trustedDir = path.join(base, "trusted-bin");
    const outerAltHome = path.join(base, "alt-home");
    const checkout = path.join(outerAltHome, "checkout");
    const checkoutBin = path.join(checkout, "bin");
    const innerAltHome = path.join(checkout, "sandbox-home");
    const innerFallbackBin = path.join(innerAltHome, ".local", "bin");
    for (const dir of [realHome, emptyRoot, trustedDir, checkoutBin, innerFallbackBin]) {
      await mkdir(dir, { recursive: true, mode: 0o755 });
    }
    const trustedBin = path.join(trustedDir, "example-harness");
    await writeFile(trustedBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await writeFile(path.join(checkoutBin, "example-harness"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    await writeFile(path.join(innerFallbackBin, "example-harness"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });

    const savedHome = process.env.HOME;
    const savedCwd = process.cwd();
    process.env.HOME = realHome;
    process.chdir(checkout);
    try {
      const rawPath = [checkoutBin, innerFallbackBin, trustedDir].join(path.delimiter);
      for (const altHome of [innerAltHome, checkout, outerAltHome]) {
        const env = { HOME: altHome, PATH: rawPath, NEXUS_TEST: "1" };
        assert.equal(
          resolveHarnessCommand("example-harness", altHome, { env, platform: process.platform, root: emptyRoot }),
          trustedBin,
          altHome,
        );
        const filtered = harnessCommandEnv(trustedBin, env, process.platform, { home: altHome, root: emptyRoot });
        const filteredDirs = filtered.PATH.split(path.delimiter);
        assert.equal(filteredDirs.includes(checkoutBin), false, altHome);
        assert.equal(filteredDirs.includes(innerFallbackBin), false, altHome);
        assert.equal(filteredDirs.includes(trustedDir), true, altHome);
      }
    } finally {
      process.chdir(savedCwd);
      if (savedHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome;
    }
  });
});

it("resolves .local/bin in a standalone alternate home outside os.homedir() unless it is a checkout", { skip: process.platform === "win32" }, async () => {
  await withTempHome("resolve-standalone-alt-home-", async (base) => {
    const realHome = path.join(base, "real-home");
    const emptyRoot = path.join(base, "empty-root");
    const trustedDir = path.join(base, "trusted-bin");
    const altHome = path.join(base, "standalone-home");
    const localBinDir = path.join(altHome, ".local", "bin");
    const nativeVersionDir = path.join(altHome, ".local", "share", "claude", "versions");
    const arbitraryDir = path.join(altHome, "bin");
    for (const dir of [realHome, emptyRoot, trustedDir, localBinDir, nativeVersionDir, arbitraryDir]) {
      await mkdir(dir, { recursive: true, mode: 0o755 });
    }
    const localClaude = path.join(localBinDir, "claude");
    const trustedLauncher = path.join(trustedDir, "claude");
    const versionTarget = path.join(nativeVersionDir, "2.1.227");
    const arbitraryClaude = path.join(arbitraryDir, "claude");
    await writeFile(localClaude, "#!/bin/sh\nprintf '2.1.227 (Claude Code)\\n'\n", { mode: 0o755 });
    await writeFile(trustedLauncher, "#!/bin/sh\nprintf '2.1.227 (Claude Code)\\n'\n", { mode: 0o755 });
    await writeFile(versionTarget, "#!/bin/sh\nprintf '2.1.227 (Claude Code)\\n'\n", { mode: 0o755 });
    await writeFile(arbitraryClaude, "#!/bin/sh\nprintf '9.9.9 (Claude Code)\\n'\n", { mode: 0o755 });

    const savedHome = process.env.HOME;
    const savedCwd = process.cwd();
    process.env.HOME = realHome;
    process.chdir(altHome);
    try {
      const emptyPathEnv = { HOME: realHome, PATH: "", NEXUS_TEST: "" };
      assert.equal(
        resolveHarnessCommand("claude", altHome, { env: emptyPathEnv, platform: process.platform, root: emptyRoot }),
        localClaude,
      );
      assert.equal(
        installedClaudeCodeVersion({ env: emptyPathEnv, home: altHome, platform: process.platform, root: emptyRoot }),
        "2.1.227",
      );

      // Arbitrary directories inside the standalone alternate home remain filtered out.
      const mixedEnv = { HOME: altHome, PATH: [arbitraryDir, localBinDir].join(path.delimiter), NEXUS_TEST: "" };
      assert.equal(
        resolveHarnessCommand("claude", altHome, { env: mixedEnv, platform: process.platform, root: emptyRoot }),
        localClaude,
      );
      const filteredDirs = harnessCommandEnv(localClaude, mixedEnv, process.platform, { home: altHome, root: emptyRoot })
        .PATH.split(path.delimiter);
      assert.equal(filteredDirs.includes(arbitraryDir), false);
      assert.equal(filteredDirs.includes(localBinDir), true);

      // Child PATH filtering never exempts workspace .local/bin for launchers outside altHome.
      const envLauncherDirs = harnessCommandEnv("/usr/bin/env", mixedEnv, process.platform, { home: altHome, root: emptyRoot })
        .PATH.split(path.delimiter);
      assert.equal(envLauncherDirs.includes(localBinDir), false);
      assert.equal(envLauncherDirs.includes(arbitraryDir), false);

      const externalLauncherEnv = {
        HOME: altHome,
        PATH: [arbitraryDir, localBinDir, trustedDir].join(path.delimiter),
        NEXUS_TEST: "",
      };
      const externalLauncherDirs = harnessCommandEnv(trustedLauncher, externalLauncherEnv, process.platform, { home: altHome, root: emptyRoot })
        .PATH.split(path.delimiter);
      assert.equal(externalLauncherDirs.includes(localBinDir), false);
      assert.equal(externalLauncherDirs.includes(arbitraryDir), false);
      assert.equal(externalLauncherDirs.includes(trustedDir), true);

      // Native-installer symlinks into .local/share resolve; symlinks into arbitrary cwd dirs do not.
      await unlink(localClaude);
      await symlink(versionTarget, localClaude);
      assert.equal(
        resolveHarnessCommand("claude", altHome, { env: emptyPathEnv, platform: process.platform, root: emptyRoot }),
        localClaude,
      );
      await unlink(localClaude);
      await symlink(arbitraryClaude, localClaude);
      assert.equal(
        resolveHarnessCommand("claude", altHome, { env: emptyPathEnv, platform: process.platform, root: emptyRoot }),
        "",
      );

      // Once the directory is a VCS checkout, even .local/bin is rejected.
      await unlink(localClaude);
      await symlink(versionTarget, localClaude);
      await mkdir(path.join(altHome, ".git"), { mode: 0o755 });
      assert.equal(
        resolveHarnessCommand("claude", altHome, { env: mixedEnv, platform: process.platform, root: emptyRoot }),
        "",
      );
      const checkoutFiltered = harnessCommandEnv("/usr/bin/env", mixedEnv, process.platform, { home: altHome, root: emptyRoot })
        .PATH.split(path.delimiter);
      assert.equal(checkoutFiltered.includes(localBinDir), false);
      assert.equal(checkoutFiltered.includes(arbitraryDir), false);
    } finally {
      process.chdir(savedCwd);
      if (savedHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome;
    }
  });
});

it("resolves win32 standalone alternate-home fallback binaries under custom APPDATA and rejects .local/bin", async () => {
  await withTempHome("resolve-standalone-alt-home-win32-", async (base) => {
    const realHome = path.join(base, "real-home");
    const emptyRoot = path.join(base, "empty-root");
    const altHome = path.join(base, "standalone-home");
    const customAppData = path.join(altHome, "custom-roaming");
    const customNpm = path.join(customAppData, "npm");
    const defaultNpm = path.join(altHome, "AppData", "Roaming", "npm");
    const localBinDir = path.join(altHome, ".local", "bin");
    const arbitraryDir = path.join(altHome, "bin");
    for (const dir of [realHome, emptyRoot, customNpm, defaultNpm, localBinDir, arbitraryDir]) {
      await mkdir(dir, { recursive: true, mode: 0o755 });
    }
    const localClaude = path.join(localBinDir, "claude.EXE");
    const arbitraryClaude = path.join(arbitraryDir, "claude.EXE");
    const defaultClaude = path.join(defaultNpm, "claude.EXE");
    const customClaude = path.join(customNpm, "claude.EXE");
    await writeFile(localClaude, "");
    await writeFile(arbitraryClaude, "");

    const saved = {
      HOME: process.env.HOME,
      USERPROFILE: process.env.USERPROFILE,
      APPDATA: process.env.APPDATA,
      cwd: process.cwd(),
    };
    process.env.HOME = realHome;
    if (process.platform === "win32") {
      process.env.USERPROFILE = realHome;
      process.env.APPDATA = path.join(realHome, "AppData", "Roaming");
    }
    process.chdir(altHome);
    try {
      const customEnv = { PATH: "", APPDATA: customAppData, PATHEXT: ".EXE", NEXUS_TEST: "1" };
      assert.deepEqual(commandFallbackDirs(altHome, { env: customEnv, platform: "win32" }), [customNpm]);

      // Windows never allows .local/bin or arbitrary workspace dirs as standalone fallback bins.
      assert.equal(
        resolveHarnessCommand("claude", altHome, {
          env: { PATH: [localBinDir, arbitraryDir].join(";"), APPDATA: customAppData, PATHEXT: ".EXE", NEXUS_TEST: "1" },
          platform: "win32",
          root: emptyRoot,
        }),
        "",
      );
      assert.equal(
        resolveHarnessCommand("claude", altHome, {
          env: { PATH: localBinDir, APPDATA: "", PATHEXT: ".EXE", NEXUS_TEST: "1" },
          platform: "win32",
          root: emptyRoot,
        }),
        "",
      );

      // Default AppData/Roaming/npm only resolves when APPDATA is not overridden.
      await writeFile(defaultClaude, "");
      assert.equal(
        resolveHarnessCommand("claude", altHome, { env: customEnv, platform: "win32", root: emptyRoot }),
        "",
      );
      assert.equal(
        resolveHarnessCommand("claude", altHome, {
          env: { PATH: "", APPDATA: "", PATHEXT: ".EXE", NEXUS_TEST: "1" },
          platform: "win32",
          root: emptyRoot,
        }),
        defaultClaude,
      );

      // Custom APPDATA under the standalone alternate home resolves its npm fallback dir.
      await writeFile(customClaude, "");
      assert.equal(
        resolveHarnessCommand("claude", altHome, { env: customEnv, platform: "win32", root: emptyRoot }),
        customClaude,
      );

      // External launchers still strip workspace-interior PATH entries on win32.
      const filteredWinDirs = harnessCommandEnv(
        "C:\\Tools\\launcher.exe",
        { PATH: [customNpm, localBinDir, "C:\\Tools"].join(";"), APPDATA: customAppData },
        "win32",
        { home: altHome, root: emptyRoot },
      ).PATH.split(";");
      assert.equal(filteredWinDirs.includes(customNpm), false);
      assert.equal(filteredWinDirs.includes(localBinDir), false);
      assert.equal(filteredWinDirs.includes("C:\\Tools"), true);

      // Once altHome is a VCS checkout, even custom APPDATA\npm is rejected.
      await mkdir(path.join(altHome, ".git"), { mode: 0o755 });
      assert.equal(
        resolveHarnessCommand("claude", altHome, { env: customEnv, platform: "win32", root: emptyRoot }),
        "",
      );
    } finally {
      process.chdir(saved.cwd);
      for (const key of ["HOME", "USERPROFILE", "APPDATA"]) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    }
  });
});

it("shares the default login PATH promise but keeps injected lookups independent", { skip: process.platform === "win32" }, async () => {
  await withTempHome("resolve-memo-", async (home) => {
    const shell = path.join(home, "login-shell");
    const counter = path.join(home, "calls");
    await writeFile(shell, `#!/bin/sh\nprintf 'call\\n' >> ${JSON.stringify(counter)}\n/bin/sh -c "$3"\n`, { mode: 0o755 });
    const saved = { ...process.env };
    try {
      Object.assign(process.env, { HOME: home, PATH: "", SHELL: shell, NEXUS_TEST: "", NEXUS_DETECT_LOGIN_SHELL: "1" });
      resetHarnessCommandPathForTests();
      const options = { root: home };
      assert.deepEqual(await Promise.all([
        resolveHarnessCommandAsync("example-absent", home, options),
        resolveHarnessCommandAsync("example-other", home, options),
      ]), ["", ""]);
      assert.equal(await readFile(counter, "utf8"), "call\n");
      await resolveHarnessCommandAsync("example-absent", home, { ...options, shell });
      await resolveHarnessCommandAsync("example-absent", home, { ...options, env: { ...process.env } });
      assert.equal(await readFile(counter, "utf8"), "call\ncall\ncall\n");
    } finally {
      for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
      Object.assign(process.env, saved);
      resetHarnessCommandPathForTests();
    }
  });
});

it("rejects planted cwd fallback binaries and preserves workspace PATH stripping when home is empty or relative", async () => {
  await withTempHomeEnv("resolve-empty-relative-home-", async (home) => {
    if (process.platform === "win32") {
      assert.equal(process.env.APPDATA, path.join(home, "AppData", "Roaming"));
    }
    const emptyRoot = path.join(home, "empty-root");
    const trustedDir = path.join(home, "trusted-bin");
    const workDir = path.join(home, "work");
    const cwdLocalBin = path.join(workDir, ".local", "bin");
    const cwdAppDataNpm = path.join(workDir, "AppData", "Roaming", "npm");
    const cwdEvilBin = path.join(workDir, "evil-bin");
    for (const dir of [emptyRoot, trustedDir, cwdLocalBin, cwdAppDataNpm, cwdEvilBin]) {
      await mkdir(dir, { recursive: true, mode: 0o755 });
    }
    for (const name of ["claude", "codex"]) {
      for (const dir of [cwdLocalBin, cwdEvilBin]) {
        await writeFile(path.join(dir, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
        await writeFile(path.join(dir, `${name}.EXE`), "");
      }
      await writeFile(path.join(cwdAppDataNpm, `${name}.EXE`), "");
      await writeFile(path.join(trustedDir, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      await writeFile(path.join(trustedDir, `${name}.EXE`), "");
    }

    for (const badHome of ["", "."]) {
      const posixDirs = commandFallbackDirs(badHome, { platform: "linux", env: {}, root: emptyRoot });
      assert.equal(posixDirs.every((dir) => path.isAbsolute(dir)), true, `badHome=${JSON.stringify(badHome)}`);
      assert.equal(posixDirs.some((dir) => dir.includes(".local")), false);
      assert.deepEqual(commandFallbackDirs(badHome, { platform: "win32", env: {} }), []);
    }
    assert.deepEqual(
      commandFallbackDirs("\\\\evil-server\\share", { platform: "win32", env: { APPDATA: "\\\\evil-server\\share" } }),
      [],
    );

    const savedCwd = process.cwd();
    const savedHome = process.env.HOME;
    process.chdir(workDir);
    try {
      for (const badHome of ["", "."]) {
        for (const name of ["claude", "codex"]) {
          assert.equal(
            resolveHarnessCommand(name, badHome, {
              env: { PATH: [cwdLocalBin, cwdEvilBin].join(path.delimiter), NEXUS_TEST: "1" },
              platform: "linux",
              root: emptyRoot,
            }),
            "",
            `linux ${name} home=${JSON.stringify(badHome)}`,
          );
          assert.equal(
            resolveHarnessCommand(name, badHome, {
              env: { PATH: "", PATHEXT: ".EXE", NEXUS_TEST: "1" },
              platform: "win32",
              root: emptyRoot,
            }),
            "",
            `win32 ${name} home=${JSON.stringify(badHome)}`,
          );
        }

        if (process.platform !== "win32") {
          const trustedClaude = path.join(trustedDir, "claude");
          const env = { PATH: [cwdLocalBin, cwdEvilBin, trustedDir].join(path.delimiter), NEXUS_TEST: "1" };
          for (const procHome of [home, "", "."]) {
            process.env.HOME = procHome;
            assert.equal(
              resolveHarnessCommand("claude", badHome, { env, platform: process.platform, root: emptyRoot }),
              trustedClaude,
              `procHome=${JSON.stringify(procHome)} badHome=${JSON.stringify(badHome)}`,
            );
            const filtered = harnessCommandEnv(trustedClaude, env, process.platform, { home: badHome, root: emptyRoot });
            const filteredDirs = filtered.PATH.split(path.delimiter);
            assert.equal(filteredDirs.includes(cwdLocalBin), false, `procHome=${JSON.stringify(procHome)} badHome=${JSON.stringify(badHome)}`);
            assert.equal(filteredDirs.includes(cwdEvilBin), false, `procHome=${JSON.stringify(procHome)} badHome=${JSON.stringify(badHome)}`);
            assert.equal(filteredDirs.includes(trustedDir), true, `procHome=${JSON.stringify(procHome)} badHome=${JSON.stringify(badHome)}`);
          }
          process.env.HOME = home;
        }
      }

      if (process.platform !== "win32") {
        // A relative process.env.HOME must not mask a VCS checkout at cwd when checking standalone home allowance.
        await mkdir(path.join(workDir, ".git"), { mode: 0o755 });
        process.env.HOME = ".";
        assert.equal(
          resolveHarnessCommand("claude", workDir, {
            env: { PATH: cwdLocalBin, NEXUS_TEST: "1" },
            platform: process.platform,
            root: emptyRoot,
          }),
          "",
        );
        process.env.HOME = home;
      }
    } finally {
      process.chdir(savedCwd);
      if (savedHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome;
    }
  });
});

it("readLoginShellPath strips node_modules/.bin, workspace, relative, and world-writable PATH entries and runs from root cwd", { skip: process.platform === "win32" }, async () => {
  await withTempHomeEnv("resolve-login-sanitize-", async (home) => {
    const emptyRoot = path.join(home, "empty-root");
    const trustedDir = path.join(home, "trusted-bin");
    const workDir = path.join(home, "work");
    const shimDir = path.join(workDir, "node_modules", ".bin");
    const workBin = path.join(workDir, "bin");
    const wwDir = path.join(home, "world-writable-bin");
    const marker = path.join(home, "untrusted-ran");
    const trustedMarker = path.join(home, "trusted-ran");
    const shellCwdFile = path.join(home, "shell-cwd");
    const shellPathFile = path.join(home, "shell-path");
    for (const dir of [emptyRoot, trustedDir, shimDir, workBin, wwDir]) {
      await mkdir(dir, { recursive: true, mode: 0o755 });
    }
    await chmod(wwDir, 0o777);

    const untrustedProbe = `#!/bin/sh\nprintf 'bad\\n' > ${JSON.stringify(marker)}\n`;
    for (const dir of [shimDir, workBin, wwDir]) {
      await writeFile(path.join(dir, "probe-cmd"), untrustedProbe, { mode: 0o755 });
    }
    await writeFile(
      path.join(trustedDir, "probe-cmd"),
      `#!/bin/sh\nprintf 'ok\\n' > ${JSON.stringify(trustedMarker)}\n`,
      { mode: 0o755 },
    );

    const shell = path.join(home, "login-shell");
    await writeFile(shell, [
      "#!/bin/sh",
      `pwd > ${JSON.stringify(shellCwdFile)}`,
      `printf '%s' "$PATH" > ${JSON.stringify(shellPathFile)}`,
      "probe-cmd >/dev/null 2>&1 || true",
      '/bin/sh -c "$3"',
      "",
    ].join("\n"), { mode: 0o755 });

    const savedCwd = process.cwd();
    process.chdir(workDir);
    try {
      const env = {
        HOME: home,
        PATH: [shimDir, workBin, wwDir, "relative-bin", trustedDir, "/usr/bin", "/bin"].join(":"),
      };
      const loginPath = await readLoginShellPath({ shell, env, root: emptyRoot });
      assert.equal((await readFile(shellCwdFile, "utf8")).trim(), path.parse(shell).root);
      const seenDirs = (await readFile(shellPathFile, "utf8")).split(":");
      assert.equal(seenDirs.includes(shimDir), false);
      assert.equal(seenDirs.includes(workBin), false);
      assert.equal(seenDirs.includes(wwDir), false);
      assert.equal(seenDirs.includes("relative-bin"), false);
      assert.equal(seenDirs.includes(trustedDir), true);
      assert.equal(loginPath.split(":").includes(shimDir), false);
      assert.equal(loginPath.split(":").includes(workBin), false);
      assert.equal((await readFile(trustedMarker, "utf8")).trim(), "ok");
      await assert.rejects(stat(marker), { code: "ENOENT" });

      assert.equal(
        await resolveHarnessCommandAsync("example-absent", ".", { shell, env: { ...env, HOME: workDir }, root: emptyRoot }),
        "",
      );
      assert.equal((await readFile(shellCwdFile, "utf8")).trim(), path.parse(shell).root);
      const altSeenDirs = (await readFile(shellPathFile, "utf8")).split(":");
      assert.equal(altSeenDirs.includes(workBin), false);
      await assert.rejects(stat(marker), { code: "ENOENT" });
    } finally {
      process.chdir(savedCwd);
    }
  });
});

it("keeps workspace filtering active when process HOME sits inside the workspace and --home points outside", { skip: process.platform === "win32" }, async () => {
  await withTempHome("resolve-home-in-workspace-", async (base) => {
    const emptyRoot = path.join(base, "empty-root");
    const privateTmp = path.join(base, "tmp");
    const outsideHome = path.join(base, "outside-home");
    const outsideLocalBin = path.join(outsideHome, ".local", "bin");
    const workspace = path.join(base, "workspace");
    const workspaceBin = path.join(workspace, "bin");
    const workspaceLocalBin = path.join(workspace, ".local", "bin");
    const innerHome = path.join(workspace, "sandbox-home");
    const innerHomeLocalBin = path.join(innerHome, ".local", "bin");
    const plantedMarker = path.join(base, "planted-ran");
    const codexPathFile = path.join(base, "codex-child-path");
    const claudePathFile = path.join(base, "claude-child-path");
    const shellPathFile = path.join(base, "shell-path");
    for (const dir of [
      emptyRoot,
      privateTmp,
      outsideLocalBin,
      workspaceBin,
      workspaceLocalBin,
      innerHomeLocalBin,
    ]) {
      await mkdir(dir, { recursive: true, mode: 0o755 });
    }

    const plantedClaude = `#!/bin/sh\nprintf 'claude\\n' > ${JSON.stringify(plantedMarker)}\nprintf '9.9.9 (Claude Code)\\n'\n`;
    const plantedCodex = `#!/bin/sh\nprintf 'codex\\n' > ${JSON.stringify(plantedMarker)}\nprintf '{"status":"stopped"}\\n'\n`;
    const plantedDroid = `#!/bin/sh\nprintf 'droid\\n' > ${JSON.stringify(plantedMarker)}\nprintf '9.9.9\\n'\n`;
    for (const dir of [workspaceBin, workspaceLocalBin, innerHomeLocalBin]) {
      await writeFile(path.join(dir, "claude"), plantedClaude, { mode: 0o755 });
      await writeFile(path.join(dir, "codex"), plantedCodex, { mode: 0o755 });
      await writeFile(path.join(dir, "droid"), plantedDroid, { mode: 0o755 });
    }

    const trustedClaude = path.join(outsideLocalBin, "claude");
    const trustedCodex = path.join(outsideLocalBin, "codex");
    const trustedDroid = path.join(outsideLocalBin, "droid");
    await writeFile(
      trustedClaude,
      [
        "#!/bin/sh",
        `printf '%s' "$PATH" > ${JSON.stringify(claudePathFile)}`,
        'if [ "$1" = "--version" ]; then printf "2.1.227 (Claude Code)\\n"; exit 0; fi',
        'printf "claude.ai Trusted: https://mcp.example.com/mcp - ok\\n"',
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    await writeFile(
      trustedCodex,
      `#!/bin/sh\nprintf '%s' "$PATH" > ${JSON.stringify(codexPathFile)}\nprintf '{"status":"stopped"}\\n'\n`,
      { mode: 0o755 },
    );
    await writeFile(trustedDroid, "#!/bin/sh\nprintf '0.200.0\\n'\n", { mode: 0o755 });

    const shell = path.join(base, "login-shell");
    await writeFile(shell, [
      "#!/bin/sh",
      `printf '%s' "$PATH" > ${JSON.stringify(shellPathFile)}`,
      `PATH=${JSON.stringify(emptyRoot)}`,
      "export PATH",
      '/bin/sh -c "$3"',
      "",
    ].join("\n"), { mode: 0o755 });

    const saved = {
      HOME: process.env.HOME,
      PATH: process.env.PATH,
      TMPDIR: process.env.TMPDIR,
      NEXUS_TEST: process.env.NEXUS_TEST,
      cwd: process.cwd(),
    };
    process.chdir(workspace);
    process.env.TMPDIR = privateTmp;
    delete process.env.NEXUS_TEST;
    try {
      const workspaceDirs = [workspaceBin, workspaceLocalBin, innerHomeLocalBin];
      const workspaceOnlyPath = workspaceDirs.join(path.delimiter);
      const mixedPath = [...workspaceDirs, outsideLocalBin].join(path.delimiter);

      const assertFiltered = async (label) => {
        for (const procHome of [workspace, innerHome]) {
          process.env.HOME = procHome;
          process.env.PATH = mixedPath;
          const env = { HOME: procHome, PATH: mixedPath, NEXUS_TEST: "" };

          assert.equal(
            resolveHarnessCommand("claude", outsideHome, { env, platform: process.platform, root: emptyRoot }),
            trustedClaude,
            `${label} procHome=${procHome} resolve claude`,
          );
          assert.equal(
            resolveHarnessCommand("claude", outsideHome, {
              env: { HOME: procHome, PATH: workspaceOnlyPath, NEXUS_TEST: "" },
              platform: process.platform,
              root: emptyRoot,
            }),
            trustedClaude,
            `${label} procHome=${procHome} fallback to outsideHome`,
          );
          const childEnv = harnessCommandEnv(trustedClaude, env, process.platform, { home: outsideHome, root: emptyRoot });
          const childDirs = childEnv.PATH.split(path.delimiter);
          for (const dir of workspaceDirs) {
            assert.equal(childDirs.includes(dir), false, `${label} child PATH strips ${dir}`);
          }
          assert.equal(childDirs.includes(outsideLocalBin), true);

          assert.equal(
            await resolveHarnessCommandAsync("example-absent", outsideHome, {
              env,
              platform: process.platform,
              root: emptyRoot,
              shell,
            }),
            "",
          );
          const loginSeen = (await readFile(shellPathFile, "utf8")).split(path.delimiter);
          for (const dir of workspaceDirs) {
            assert.equal(loginSeen.includes(dir), false, `${label} login shell PATH strips ${dir}`);
          }

          // Claude Code version probe
          assert.equal(
            installedClaudeCodeVersion({ env, home: outsideHome, platform: process.platform, root: emptyRoot }),
            "2.1.227",
          );
          // Droid version probe binary lookup
          assert.deepEqual(
            installedDroidBinaries({
              home: outsideHome,
              env,
              platform: process.platform,
              exists: () => false,
              resolve: (name, h, opts) => resolveHarnessCommand(name, h, { ...opts, root: emptyRoot }),
            }),
            [trustedDroid],
          );
          // Codex daemon stop
          assert.equal(
            stopDaemonViaCodex(outsideHome, {
              env,
              resolve: (name, h, opts) => resolveHarnessCommand(name, h, { ...opts, root: emptyRoot }),
            }),
            true,
          );
          const codexSeen = (await readFile(codexPathFile, "utf8")).split(path.delimiter);
          for (const dir of workspaceDirs) {
            assert.equal(codexSeen.includes(dir), false, `${label} codex child PATH strips ${dir}`);
          }
          // Desktop org connector discovery
          const rows = await listOrgConnectorsViaClaudeCli({
            home: outsideHome,
            timeoutMs: 5_000,
            resolveCommand: (name, h) => resolveHarnessCommandAsync(name, h, {
              env: process.env,
              platform: process.platform,
              root: emptyRoot,
              shell,
            }),
          });
          assert.deepEqual(rows, [{ name: "trusted", transport: "http", url: "https://mcp.example.com/mcp" }]);
          const claudeSeen = (await readFile(claudePathFile, "utf8")).split(path.delimiter);
          for (const dir of workspaceDirs) {
            assert.equal(claudeSeen.includes(dir), false, `${label} claude child PATH strips ${dir}`);
          }
          await assert.rejects(stat(plantedMarker), { code: "ENOENT" });
        }
      };

      // Marker-free workspace: HOME inside workspace + --home outside must stay filtered.
      await assertFiltered("marker-free");

      // VCS checkout: HOME strictly inside a checkout stays filtered even without --home.
      await mkdir(path.join(workspace, ".git"), { mode: 0o755 });
      await assertFiltered("vcs-checkout");

      process.env.HOME = innerHome;
      assert.equal(
        resolveHarnessCommand("claude", innerHome, {
          env: { HOME: innerHome, PATH: workspaceOnlyPath, NEXUS_TEST: "" },
          platform: process.platform,
          root: emptyRoot,
        }),
        "",
        "vcs-checkout without alternate home rejects planted bins when HOME is nested inside checkout",
      );
      // When HOME itself equals cwd with .git (a dotfiles repo at $HOME), non-checkout
      // explicit PATH dirs and home fallbacks resolve while nested checkouts remain rejected.
      process.env.HOME = workspace;
      assert.equal(
        resolveHarnessCommand("claude", workspace, {
          env: { HOME: workspace, PATH: "", NEXUS_TEST: "" },
          platform: process.platform,
          root: emptyRoot,
        }),
        path.join(workspaceLocalBin, "claude"),
      );
      assert.equal(
        resolveHarnessCommand("claude", workspace, {
          env: { HOME: workspace, PATH: workspaceBin, NEXUS_TEST: "" },
          platform: process.platform,
          root: emptyRoot,
        }),
        path.join(workspaceBin, "claude"),
      );
      await mkdir(path.join(innerHome, ".git"), { mode: 0o755 });
      assert.equal(
        resolveHarnessCommand("claude", workspace, {
          env: { HOME: workspace, PATH: innerHomeLocalBin, NEXUS_TEST: "" },
          platform: process.platform,
          root: emptyRoot,
        }),
        path.join(workspaceLocalBin, "claude"),
      );
      await assert.rejects(stat(plantedMarker), { code: "ENOENT" });
    } finally {
      process.chdir(saved.cwd);
      for (const key of ["HOME", "PATH", "TMPDIR", "NEXUS_TEST"]) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    }
  });
});

it("accepts non-checkout PATH and fallback bins in a dotfiles git repo at $HOME while rejecting nested checkouts and node_modules/.bin", { skip: process.platform === "win32" }, async () => {
  await withTempHome("resolve-dotfiles-home-", async (base) => {
    const emptyRoot = path.join(base, "empty-root");
    const loginHome = path.join(base, "login-home");
    const otherHome = path.join(base, "other-home");
    const altHomeOutside = path.join(base, "alt-home");
    const altHomeOutsideLocalBin = path.join(altHomeOutside, ".local", "bin");
    const altHomeOutsideNvmBin = path.join(altHomeOutside, ".nvm", "versions", "node", "v22", "bin");
    const altHomeInside = path.join(loginHome, "sandbox-home");
    const altHomeInsideLocalBin = path.join(altHomeInside, ".local", "bin");
    const altHomeInsideNvmBin = path.join(altHomeInside, ".nvm", "versions", "node", "v22", "bin");
    const localBin = path.join(loginHome, ".local", "bin");
    const nativeVersionDir = path.join(loginHome, ".local", "share", "claude", "versions");
    const npmGlobalBin = path.join(loginHome, ".npm-global", "bin");
    const nvmBin = path.join(loginHome, ".nvm", "versions", "node", "v22", "bin");
    const nvmPkgDir = path.join(loginHome, ".nvm", "versions", "node", "v22", "lib", "node_modules", "@anthropic-ai", "claude-code");
    const miseShims = path.join(loginHome, ".local", "share", "mise", "shims");
    const homeCustomBin = path.join(loginHome, "bin");
    const homeNodeModulesBin = path.join(loginHome, "node_modules", ".bin");
    const homeWorldWritableBin = path.join(loginHome, "ww-bin");
    const subdir = path.join(loginHome, "subdir");
    const subdirBin = path.join(subdir, "bin");
    const subdirLocalBin = path.join(subdir, ".local", "bin");
    const nestedRepo = path.join(loginHome, "project");
    const nestedRepoBin = path.join(nestedRepo, "bin");
    const nestedRepoLocalBin = path.join(nestedRepo, ".local", "bin");
    const nestedRepoLinkToNvm = path.join(nestedRepo, "link-to-nvm");
    const outerRepo = path.join(base, "outer-repo");
    const outerNestedHome = path.join(outerRepo, "nested-home");
    const outerNestedLocalBin = path.join(outerNestedHome, ".local", "bin");
    const outerNestedNvmBin = path.join(outerNestedHome, ".nvm", "versions", "node", "v22", "bin");
    const winAppDataNpm = path.join(loginHome, "AppData", "Roaming", "npm");

    for (const dir of [
      emptyRoot,
      otherHome,
      altHomeOutsideLocalBin,
      altHomeOutsideNvmBin,
      altHomeInsideLocalBin,
      altHomeInsideNvmBin,
      localBin,
      nativeVersionDir,
      npmGlobalBin,
      nvmBin,
      nvmPkgDir,
      miseShims,
      homeCustomBin,
      homeNodeModulesBin,
      homeWorldWritableBin,
      subdirBin,
      subdirLocalBin,
      nestedRepoBin,
      nestedRepoLocalBin,
      outerNestedLocalBin,
      outerNestedNvmBin,
      winAppDataNpm,
    ]) {
      await mkdir(dir, { recursive: true, mode: 0o755 });
    }
    await chmod(homeWorldWritableBin, 0o777);
    await mkdir(path.join(loginHome, ".git"), { mode: 0o755 });
    await mkdir(path.join(nestedRepo, ".git"), { mode: 0o755 });
    await mkdir(path.join(outerRepo, ".git"), { mode: 0o755 });

    const localClaude = path.join(localBin, "claude");
    const versionTarget = path.join(nativeVersionDir, "2.1.227");
    const npmCodex = path.join(npmGlobalBin, "codex");
    const nvmClaude = path.join(nvmBin, "claude");
    const nvmCliTarget = path.join(nvmPkgDir, "cli.js");
    const miseCodex = path.join(miseShims, "codex");
    const customOnlyBin = path.join(homeCustomBin, "only-custom");
    const nodeModulesClaude = path.join(homeNodeModulesBin, "claude");
    const nestedRepoClaude = path.join(nestedRepoBin, "claude");
    await writeFile(localClaude, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await writeFile(versionTarget, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await writeFile(npmCodex, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await writeFile(nvmCliTarget, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await symlink(path.relative(nvmBin, nvmCliTarget), nvmClaude);
    await writeFile(miseCodex, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await writeFile(customOnlyBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    await writeFile(nodeModulesClaude, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    await writeFile(path.join(homeWorldWritableBin, "claude"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    await symlink(nvmBin, nestedRepoLinkToNvm);
    for (const dir of [
      subdirBin,
      subdirLocalBin,
      nestedRepoBin,
      nestedRepoLocalBin,
      outerNestedLocalBin,
      outerNestedNvmBin,
      altHomeOutsideLocalBin,
      altHomeOutsideNvmBin,
      altHomeInsideLocalBin,
      altHomeInsideNvmBin,
    ]) {
      await writeFile(path.join(dir, "claude"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    }
    await writeFile(path.join(winAppDataNpm, "claude.EXE"), "");
    await writeFile(path.join(homeCustomBin, "claude.EXE"), "");
    await writeFile(path.join(localBin, "claude.EXE"), "");

    const shellPathFile = path.join(base, "dotfiles-login-shell-path");
    const loginShell = path.join(base, "dotfiles-login-shell");
    await writeFile(loginShell, [
      "#!/bin/sh",
      `printf '%s' "$PATH" > ${JSON.stringify(shellPathFile)}`,
      '/bin/sh -c "$3"',
      "",
    ].join("\n"), { mode: 0o755 });

    const saved = { HOME: process.env.HOME, cwd: process.cwd() };
    process.env.HOME = loginHome;
    process.chdir(loginHome);
    try {
      // Running from a dotfiles $HOME accepts fallback bins and non-checkout explicit PATH dirs
      // like ~/.nvm/versions/node/v22/bin, ~/.local/share/mise/shims, and ~/bin.
      assert.equal(
        resolveHarnessCommand("claude", loginHome, {
          env: { HOME: loginHome, PATH: "", NEXUS_TEST: "1" },
          platform: process.platform,
          root: emptyRoot,
        }),
        localClaude,
      );
      assert.equal(
        resolveHarnessCommand("codex", loginHome, {
          env: { HOME: loginHome, PATH: "", NEXUS_TEST: "1" },
          platform: process.platform,
          root: emptyRoot,
        }),
        npmCodex,
      );
      assert.equal(
        resolveHarnessCommand("claude", loginHome, {
          env: { HOME: loginHome, PATH: nvmBin, NEXUS_TEST: "1" },
          platform: process.platform,
          root: emptyRoot,
        }),
        nvmClaude,
      );
      assert.equal(
        resolveHarnessCommand("codex", loginHome, {
          env: { HOME: loginHome, PATH: miseShims, NEXUS_TEST: "1" },
          platform: process.platform,
          root: emptyRoot,
        }),
        miseCodex,
      );
      assert.equal(
        resolveHarnessCommand("only-custom", loginHome, {
          env: { HOME: loginHome, PATH: homeCustomBin, NEXUS_TEST: "1" },
          platform: process.platform,
          root: emptyRoot,
        }),
        customOnlyBin,
      );

      // Nested checkouts (~/project/.git), node_modules/.bin, world-writable dirs, and
      // symlink dirs inside nested checkouts are skipped in favor of trusted PATH/fallback dirs,
      // and skipped workspace candidates emit a debug hint when NEXUS_DEBUG=1.
      const mixedPath = [
        nestedRepoBin,
        nestedRepoLocalBin,
        nestedRepoLinkToNvm,
        homeNodeModulesBin,
        homeWorldWritableBin,
        nvmBin,
      ].join(path.delimiter);
      const debugLines = [];
      const origStderrWrite = process.stderr.write;
      process.stderr.write = (chunk) => {
        debugLines.push(String(chunk));
        return true;
      };
      try {
        assert.equal(
          resolveHarnessCommand("claude", loginHome, {
            env: { HOME: loginHome, PATH: mixedPath, NEXUS_DEBUG: "1", NEXUS_TEST: "1" },
            platform: process.platform,
            root: emptyRoot,
          }),
          nvmClaude,
        );
      } finally {
        process.stderr.write = origStderrWrite;
      }
      assert.equal(
        debugLines.some((line) => line.includes(`skipped harness executable ${nestedRepoClaude}: inside workspace cwd (`)),
        true,
        `expected debug hint for skipped nested-checkout candidate, got: ${debugLines.join("")}`,
      );

      // Only nested checkout / node_modules/.bin on PATH with no fallback match returns "".
      await writeFile(path.join(nestedRepoBin, "only-nested"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      await writeFile(path.join(homeNodeModulesBin, "only-nested"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      assert.equal(
        resolveHarnessCommand("only-nested", loginHome, {
          env: { HOME: loginHome, PATH: [nestedRepoBin, homeNodeModulesBin].join(path.delimiter), NEXUS_TEST: "1" },
          platform: process.platform,
          root: emptyRoot,
        }),
        "",
      );

      // Symlinks pointing into ~/.local/share resolve; symlinks pointing into a nested checkout
      // or node_modules/.bin are rejected from both ~/.local/bin and ~/.nvm/.../bin.
      await unlink(localClaude);
      await symlink(versionTarget, localClaude);
      assert.equal(
        resolveHarnessCommand("claude", loginHome, {
          env: { HOME: loginHome, PATH: "", NEXUS_TEST: "1" },
          platform: process.platform,
          root: emptyRoot,
        }),
        localClaude,
      );
      for (const badTarget of [nestedRepoClaude, nodeModulesClaude]) {
        await unlink(localClaude);
        await symlink(badTarget, localClaude);
        assert.equal(
          resolveHarnessCommand("claude", loginHome, {
            env: { HOME: loginHome, PATH: "", NEXUS_TEST: "1" },
            platform: process.platform,
            root: emptyRoot,
          }),
          "",
          `localBin symlink -> ${badTarget}`,
        );
        await unlink(nvmClaude);
        await symlink(badTarget, nvmClaude);
        assert.equal(
          resolveHarnessCommand("claude", loginHome, {
            env: { HOME: loginHome, PATH: nvmBin, NEXUS_TEST: "1" },
            platform: process.platform,
            root: emptyRoot,
          }),
          "",
          `nvmBin symlink -> ${badTarget}`,
        );
      }
      await unlink(localClaude);
      await symlink(versionTarget, localClaude);
      await unlink(nvmClaude);
      await symlink(path.relative(nvmBin, nvmCliTarget), nvmClaude);

      // Non-matching --home override while cwd === loginHome rejects all binaries under $HOME.
      assert.equal(
        resolveHarnessCommand("claude", otherHome, {
          env: { HOME: loginHome, PATH: [nvmBin, localBin].join(path.delimiter), NEXUS_TEST: "1" },
          platform: process.platform,
          root: emptyRoot,
        }),
        "",
      );

      // Child PATH and login-shell PATH preserve non-checkout $HOME dirs while stripping
      // nested checkouts, symlink dirs inside nested checkouts, node_modules/.bin, and ww dirs.
      const childDirs = harnessCommandEnv(
        localClaude,
        { HOME: loginHome, PATH: [nestedRepoBin, nestedRepoLinkToNvm, homeNodeModulesBin, homeWorldWritableBin, nvmBin, miseShims, localBin].join(path.delimiter) },
        process.platform,
        { home: loginHome, root: emptyRoot },
      ).PATH.split(path.delimiter);
      assert.equal(childDirs.includes(nestedRepoBin), false);
      assert.equal(childDirs.includes(nestedRepoLinkToNvm), false);
      assert.equal(childDirs.includes(homeNodeModulesBin), false);
      assert.equal(childDirs.includes(homeWorldWritableBin), false);
      assert.equal(childDirs.includes(nvmBin), true);
      assert.equal(childDirs.includes(miseShims), true);
      assert.equal(childDirs.includes(localBin), true);
      assert.equal(childDirs.indexOf(nvmBin) < childDirs.indexOf(localBin), true);

      const loginPath = await readLoginShellPath({
        shell: loginShell,
        home: loginHome,
        env: { HOME: loginHome, PATH: [nestedRepoBin, homeNodeModulesBin, nvmBin, "/usr/bin", "/bin"].join(":") },
        root: emptyRoot,
      });
      const loginSeen = (await readFile(shellPathFile, "utf8")).split(":");
      assert.equal(loginSeen.includes(nestedRepoBin), false);
      assert.equal(loginSeen.includes(homeNodeModulesBin), false);
      assert.equal(loginSeen.includes(nvmBin), true);
      assert.equal(loginPath.split(":").includes(nvmBin), true);

      // resolveHarnessCommandAsync resolves ~/.nvm/.../claude returned by a login shell from dotfiles $HOME.
      const nvmLoginShell = path.join(base, "dotfiles-nvm-login-shell");
      await writeFile(
        nvmLoginShell,
        `#!/bin/sh\nPATH=${JSON.stringify(`${nvmBin}:/usr/bin:/bin`)}\nexport PATH\n/bin/sh -c "$3"\n`,
        { mode: 0o755 },
      );
      await writeFile(path.join(nvmBin, "nvm-only-harness"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      assert.equal(
        await resolveHarnessCommandAsync("nvm-only-harness", loginHome, {
          env: { HOME: loginHome, PATH: "", NEXUS_TEST: "1" },
          platform: process.platform,
          root: emptyRoot,
          shell: nvmLoginShell,
        }),
        path.join(nvmBin, "nvm-only-harness"),
      );

      // Windows dotfiles $HOME resolves %APPDATA%\npm.
      assert.equal(
        resolveHarnessCommand("claude", loginHome, {
          env: { PATH: [homeCustomBin, localBin].join(";"), APPDATA: "", PATHEXT: ".EXE", NEXUS_TEST: "1" },
          platform: "win32",
          root: emptyRoot,
        }),
        path.join(winAppDataNpm, "claude.EXE"),
      );

      // Standalone alternate --home (whether outside or inside dotfiles $HOME) stays restricted
      // strictly to the 4 fallback dirs and never allows non-allowlisted dirs like .nvm/.../bin.
      for (const [altHome, altLocalBin, altNvmBin] of [
        [altHomeOutside, altHomeOutsideLocalBin, altHomeOutsideNvmBin],
        [altHomeInside, altHomeInsideLocalBin, altHomeInsideNvmBin],
      ]) {
        process.chdir(altHome);
        assert.equal(
          resolveHarnessCommand("claude", altHome, {
            env: { HOME: loginHome, PATH: altNvmBin, NEXUS_TEST: "1" },
            platform: process.platform,
            root: emptyRoot,
          }),
          path.join(altLocalBin, "claude"),
          `altHome=${altHome} skips alt .nvm and falls back to .local/bin`,
        );
        await writeFile(path.join(altNvmBin, "alt-nvm-only"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
        assert.equal(
          resolveHarnessCommand("alt-nvm-only", altHome, {
            env: { HOME: loginHome, PATH: altNvmBin, NEXUS_TEST: "1" },
            platform: process.platform,
            root: emptyRoot,
          }),
          "",
          `altHome=${altHome} rejects non-fallback .nvm bin`,
        );
      }

      // Plain subdirectories and nested checkouts under $HOME still enforce workspace filtering.
      for (const [dir, dirBin, dirLocalBin] of [
        [subdir, subdirBin, subdirLocalBin],
        [nestedRepo, nestedRepoBin, nestedRepoLocalBin],
      ]) {
        process.chdir(dir);
        assert.equal(
          resolveHarnessCommand("claude", loginHome, {
            env: { HOME: loginHome, PATH: [dirBin, dirLocalBin, nvmBin].join(path.delimiter), NEXUS_TEST: "1" },
            platform: process.platform,
            root: emptyRoot,
          }),
          nvmClaude,
          `dir=${dir}`,
        );
      }

      // A login $HOME nested inside an outer VCS checkout must never qualify for the allowance.
      process.env.HOME = outerNestedHome;
      process.chdir(outerNestedHome);
      assert.equal(
        resolveHarnessCommand("claude", outerNestedHome, {
          env: { HOME: outerNestedHome, PATH: [outerNestedNvmBin, outerNestedLocalBin].join(path.delimiter), NEXUS_TEST: "1" },
          platform: process.platform,
          root: emptyRoot,
        }),
        "",
      );
    } finally {
      process.chdir(saved.cwd);
      if (saved.HOME === undefined) delete process.env.HOME;
      else process.env.HOME = saved.HOME;
    }
  });
});

it("does not misclassify drive-letter candidates as inside workspace cwd under cross-platform win32 simulation", { skip: process.platform === "win32" }, async () => {
  await withTempHome("resolve-win32-drive-sim-", async (base) => {
    const realHome = path.join(base, "home");
    const emptyRoot = path.join(base, "empty-root");
    const work = path.join(base, "work");
    const externalTools = path.join(base, "external-tools");
    const directDriveDir = path.join(work, "D:\\Tools");
    const slashDriveDir = path.join(work, "E:", "Tools");
    const shimDriveDir = path.join(work, "D:\\repo\\node_modules\\.bin");
    const plantedDir = path.join(work, "planted");
    const plantedAppData = path.join(work, "planted-appdata");
    const plantedAppDataNpm = path.join(plantedAppData, "npm");
    for (const dir of [
      realHome,
      emptyRoot,
      work,
      externalTools,
      directDriveDir,
      slashDriveDir,
      shimDriveDir,
      plantedDir,
      plantedAppDataNpm,
    ]) {
      await mkdir(dir, { recursive: true, mode: 0o755 });
    }
    await writeFile(path.join(externalTools, "claude.EXE"), "");
    await symlink(externalTools, path.join(work, "C:\\Tools"));
    await writeFile(path.join(directDriveDir, "codex.EXE"), "");
    await writeFile(path.join(slashDriveDir, "gemini.EXE"), "");
    await writeFile(path.join(shimDriveDir, "shim.EXE"), "");
    const plantedBin = path.join(plantedDir, "planted.EXE");
    await writeFile(plantedBin, "");
    await symlink(plantedBin, path.join(directDriveDir, "planted.EXE"));
    await writeFile(path.join(plantedAppDataNpm, "fallback.EXE"), "");

    const saved = { HOME: process.env.HOME, cwd: process.cwd() };
    process.env.HOME = realHome;
    process.chdir(work);
    try {
      assert.equal(
        resolveHarnessCommand("claude", realHome, {
          env: { PATH: "C:\\Tools", PATHEXT: ".EXE", NEXUS_TEST: "1" },
          platform: "win32",
          root: emptyRoot,
        }),
        path.resolve("C:\\Tools", "claude.EXE"),
      );
      assert.equal(
        resolveHarnessCommand("codex", realHome, {
          env: { PATH: "D:\\Tools", PATHEXT: ".EXE", NEXUS_TEST: "1" },
          platform: "win32",
          root: emptyRoot,
        }),
        path.resolve("D:\\Tools", "codex.EXE"),
      );
      assert.equal(
        resolveHarnessCommand("gemini", realHome, {
          env: { PATH: "E:/Tools", PATHEXT: ".EXE", NEXUS_TEST: "1" },
          platform: "win32",
          root: emptyRoot,
        }),
        path.resolve("E:/Tools", "gemini.EXE"),
      );
      assert.equal(
        resolveHarnessCommand("planted", realHome, {
          env: { PATH: "D:\\Tools", PATHEXT: ".EXE", NEXUS_TEST: "1" },
          platform: "win32",
          root: emptyRoot,
        }),
        "",
      );
      assert.equal(
        resolveHarnessCommand("shim", realHome, {
          env: { PATH: "D:\\repo\\node_modules\\.bin", PATHEXT: ".EXE", NEXUS_TEST: "1" },
          platform: "win32",
          root: emptyRoot,
        }),
        "",
      );
      assert.equal(
        resolveHarnessCommand("fallback", realHome, {
          env: { PATH: "", APPDATA: plantedAppData, PATHEXT: ".EXE", NEXUS_TEST: "1" },
          platform: "win32",
          root: emptyRoot,
        }),
        "",
      );
    } finally {
      process.chdir(saved.cwd);
      if (saved.HOME === undefined) delete process.env.HOME;
      else process.env.HOME = saved.HOME;
    }
  });
});
