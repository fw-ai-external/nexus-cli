import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, readFile, realpath, stat, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";

import { resolveHarnessCommand } from "../../../lib/harness/detect.mjs";
import { darwinSpecCmdlineMatches, ensureIdeStopped } from "../../../lib/io/ide-running.mjs";
import {
  CHATGPT_PROCESS_SPEC,
  CHATGPT_RUNNING_MESSAGE,
  ensureChatGptStopped,
  isChatGptRunning,
  stopDaemonViaCodex,
} from "../../../lib/harnesses/codex/ide-running.mjs";
import { withTempHome, withTempHomeEnv } from "../../helpers.mjs";

const SPEC = CHATGPT_PROCESS_SPEC;
const MSG = CHATGPT_RUNNING_MESSAGE;

/** POSIX ERE check (same dialect as `pgrep -f`). Node RegExp lacks `[[:space:]]`. */
function linuxCmdlineMatchesPattern(pattern, cmdline) {
  const r = spawnSync("grep", ["-E", pattern], { input: cmdline, encoding: "utf8" });
  return r.status === 0;
}

describe("ChatGPT app pgrep pattern", () => {
  it("matches the real ChatGPT.app binary path on macOS", () => {
    // Real cmdline observed on macOS: /Applications/ChatGPT.app/Contents/MacOS/ChatGPT
    const { darwinPattern } = SPEC;
    const r = spawnSync("grep", ["-E", darwinPattern], { input: "/Applications/ChatGPT.app/Contents/MacOS/ChatGPT", encoding: "utf8" });
    assert.equal(r.status, 0);
  });

  it("does not match unrelated paths that merely contain 'chatgpt'", () => {
    const { darwinPattern } = SPEC;
    for (const cmdline of [
      "/Users/x/scripts/chatgpt-helper.mjs",
      "/opt/chatgptify/bin/chatgptify",
    ]) {
      const r = spawnSync("grep", ["-E", darwinPattern], { input: cmdline, encoding: "utf8" });
      assert.notEqual(r.status, 0, `should not match: ${cmdline}`);
    }
  });

  it("matches a Linux chatgpt binary at common paths (either casing)", () => {
    assert.ok(linuxCmdlineMatchesPattern(SPEC.linuxPattern, "/usr/bin/chatgpt --no-sandbox"));
    assert.ok(linuxCmdlineMatchesPattern(SPEC.linuxPattern, "/opt/ChatGPT/ChatGPT"));
    assert.ok(linuxCmdlineMatchesPattern(SPEC.linuxPattern, "/opt/chatgpt/chatgpt"));
  });

  it("does not match unrelated Linux paths that merely contain 'chatgpt'", () => {
    assert.ok(!linuxCmdlineMatchesPattern(SPEC.linuxPattern, "/home/x/bin/chatgptify --foo"));
    assert.ok(!linuxCmdlineMatchesPattern(SPEC.linuxPattern, "/usr/bin/mychatgpt-tool"));
  });

  it("treats Electron helper processes as not running once the main process exits", () => {
    const { linuxCmdlineMatches } = SPEC;
    assert.equal(linuxCmdlineMatches("/opt/ChatGPT/ChatGPT --type=utility --utility-sub-type=network.mojom.NetworkService"), false);
    assert.equal(linuxCmdlineMatches("/opt/ChatGPT/ChatGPT --type=renderer --enable-crashpad"), false);
    assert.equal(linuxCmdlineMatches("/opt/ChatGPT/ChatGPT --no-sandbox"), true);
  });

  it("macOS verifier drops the pgrep invocation itself and Electron helpers", () => {
    // macOS `pgrep -f` does not exclude the searching pgrep: its argv carries
    // the pattern text verbatim, so every lookup reports itself as a hit.
    const matches = darwinSpecCmdlineMatches(SPEC.darwinPattern);
    const pgrepArgv = `pgrep -f ${SPEC.darwinPattern}`;
    assert.equal(matches(pgrepArgv), false);
    assert.equal(matches("/Applications/ChatGPT.app/Contents/MacOS/ChatGPT --type=renderer"), false);
    assert.equal(matches("/Applications/ChatGPT.app/Contents/MacOS/ChatGPT"), true);
  });
});

describe("ensureChatGptStopped", () => {
  it("returns immediately when the app is not running", async () => {
    // Inject isRunning=false to avoid depending on a real app state.
    await ensureIdeStopped(SPEC, MSG, { isRunning: () => false });
  });

  it("throws the ChatGPT running message in non-TTY mode when running", async () => {
    await assert.rejects(
      ensureIdeStopped(SPEC, MSG, {
        isRunning: () => true,
        stdin: { isTTY: false },
      }),
      /ChatGPT app is running/,
    );
  });

  it("warns instead of waiting when force is set and the app is running", async () => {
    // Should not throw or hang.
    await ensureIdeStopped(SPEC, MSG, { force: true, isRunning: () => true });
  });

  it("isChatGptRunning returns a boolean without throwing", () => {
    assert.equal(typeof isChatGptRunning(), "boolean");
  });
});

describe("stopDaemonViaCodex", () => {
  it("rejects node_modules/.bin, relative PATH, UNC paths, empty/relative home, and non-absolute binaries cross-platform", async () => {
    await withTempHomeEnv("codex-stop-cross-platform-", async (home) => {
      const emptyRoot = path.join(home, "empty-root");
      const shimDir = path.join(home, "project", "node_modules", ".bin");
      const workDir = path.join(home, "work");
      const relDir = path.join(workDir, "planted");
      const cwdLocalBin = path.join(workDir, ".local", "bin");
      const cwdAppDataNpm = path.join(workDir, "AppData", "Roaming", "npm");
      for (const dir of [emptyRoot, shimDir, relDir, cwdLocalBin, cwdAppDataNpm]) {
        await mkdir(dir, { recursive: true });
      }
      for (const dir of [shimDir, relDir, cwdLocalBin, cwdAppDataNpm]) {
        await writeFile(path.join(dir, "codex"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
        await writeFile(path.join(dir, "codex.exe"), "");
        await writeFile(path.join(dir, "codex.cmd"), "@echo off\r\n");
      }

      const resolve = (name, h, opts) => resolveHarnessCommand(name, h, { ...opts, root: emptyRoot });
      const savedCwd = process.cwd();
      process.chdir(workDir);
      try {
        const untrustedPaths = [
          shimDir,
          "planted",
          "\\\\evil-server\\share",
          [shimDir, "planted", "\\\\evil-server\\share"].join(path.delimiter),
        ];
        for (const homeArg of [home, "", "."]) {
          for (const untrustedPath of untrustedPaths) {
            const env = {
              HOME: homeArg === "" ? "" : home,
              USERPROFILE: home,
              APPDATA: homeArg === home ? path.join(home, "AppData", "Roaming") : "",
              PATH: untrustedPath,
              PATHEXT: ".COM;.EXE;.BAT;.CMD",
              NEXUS_TEST: "",
            };
            let spawnCalls = 0;
            const spawned = stopDaemonViaCodex(homeArg, {
              env,
              resolve,
              spawn: () => {
                spawnCalls += 1;
                return { status: 0, stdout: '{"status":"stopped"}\n', stderr: "" };
              },
            });
            assert.equal(spawned, false, `home=${JSON.stringify(homeArg)} PATH=${untrustedPath}`);
            assert.equal(spawnCalls, 0, `spawn must not run for home=${JSON.stringify(homeArg)} PATH=${untrustedPath}`);
          }
        }

        for (const badBin of ["", "codex", "./codex", "planted/codex.exe", "\\\\evil-server\\share\\codex.exe"]) {
          let spawnCalls = 0;
          assert.equal(stopDaemonViaCodex(home, {
            env: { HOME: home, PATH: "", NEXUS_TEST: "" },
            resolve: () => badBin,
            spawn: () => {
              spawnCalls += 1;
              return { status: 0, stdout: '{"status":"stopped"}\n', stderr: "" };
            },
          }), false, `badBin=${JSON.stringify(badBin)}`);
          assert.equal(spawnCalls, 0, `spawn must not run for badBin=${JSON.stringify(badBin)}`);
        }
      } finally {
        process.chdir(savedCwd);
      }
    });
  });

  it("returns false and never spawns planted codex scripts in node_modules/.bin, relative PATH, or cwd/.local/bin", { skip: process.platform === "win32" }, async () => {
    await withTempHomeEnv("codex-stop-untrusted-", async (home) => {
      const emptyRoot = path.join(home, "empty-root");
      const shimDir = path.join(home, "project", "node_modules", ".bin");
      const workDir = path.join(home, "work");
      const relDir = path.join(workDir, "planted");
      const cwdLocalBin = path.join(workDir, ".local", "bin");
      const marker = path.join(home, "planted-ran");
      for (const dir of [emptyRoot, shimDir, relDir, cwdLocalBin]) {
        await mkdir(dir, { recursive: true });
      }
      const plantedScript = `#!/bin/sh\nprintf 'ran\\n' > ${JSON.stringify(marker)}\nprintf '{"status":"stopped"}\\n'\n`;
      for (const dir of [shimDir, relDir, cwdLocalBin]) {
        await writeFile(path.join(dir, "codex"), plantedScript, { mode: 0o755 });
      }

      const resolve = (name, h, opts) => resolveHarnessCommand(name, h, { ...opts, root: emptyRoot });
      const savedCwd = process.cwd();
      process.chdir(workDir);
      try {
        for (const homeArg of [home, "", "."]) {
          for (const untrustedPath of [shimDir, "planted", `${shimDir}${path.delimiter}planted`]) {
            const env = { HOME: homeArg === "" ? "" : home, PATH: untrustedPath, NEXUS_TEST: "" };
            assert.equal(stopDaemonViaCodex(homeArg, { env, resolve }), false);
            await assert.rejects(stat(marker), { code: "ENOENT" });
          }
        }
      } finally {
        process.chdir(savedCwd);
      }
    });
  });

  it("runs a trusted codex binary via real spawnSync with root cwd, windowsHide, and sanitized PATH", { skip: process.platform === "win32" }, async () => {
    await withTempHomeEnv("codex-stop-trusted-", async (home) => {
      const emptyRoot = path.join(home, "empty-root");
      const trustedDir = path.join(home, "bin");
      const shimDir = path.join(home, "project", "node_modules", ".bin");
      const workDir = path.join(home, "work");
      const workBin = path.join(workDir, "evil-bin");
      const cwdLocalBin = path.join(workDir, ".local", "bin");
      const marker = path.join(home, "planted-ran");
      const childCwdFile = path.join(home, "child-cwd");
      const childPathFile = path.join(home, "child-path");
      for (const dir of [emptyRoot, trustedDir, shimDir, workBin, cwdLocalBin]) {
        await mkdir(dir, { recursive: true });
      }

      const trustedBin = path.join(trustedDir, "codex");
      await writeFile(trustedBin, [
        "#!/bin/sh",
        '[ "$1 $2 $3" = "app-server daemon stop" ] || exit 2',
        `pwd > ${JSON.stringify(childCwdFile)}`,
        `printf '%s' "$PATH" > ${JSON.stringify(childPathFile)}`,
        'printf \'{"status":"stopped"}\\n\'',
        "",
      ].join("\n"), { mode: 0o755 });
      const plantedScript = `#!/bin/sh\nprintf 'ran\\n' > ${JSON.stringify(marker)}\nexit 1\n`;
      for (const dir of [shimDir, workBin, cwdLocalBin]) {
        await writeFile(path.join(dir, "codex"), plantedScript, { mode: 0o755 });
      }

      const rawPath = [shimDir, workBin, "relative-bin", trustedDir].join(path.delimiter);
      const resolve = (name, h, opts) => resolveHarnessCommand(name, h, { ...opts, root: emptyRoot });
      const savedCwd = process.cwd();
      process.chdir(workDir);
      try {
        // Real spawnSync execution without a stub, including empty and relative home values.
        for (const homeArg of [home, "", "."]) {
          const env = { HOME: homeArg === "" ? "" : home, PATH: rawPath, NEXUS_TEST: "" };
          assert.equal(stopDaemonViaCodex(homeArg, { env, resolve }), true, `home=${JSON.stringify(homeArg)}`);
          assert.equal((await readFile(childCwdFile, "utf8")).trim(), path.parse(trustedBin).root);
          const childPathDirs = (await readFile(childPathFile, "utf8")).split(path.delimiter);
          assert.equal(childPathDirs.includes(shimDir), false);
          assert.equal(childPathDirs.includes(workBin), false);
          assert.equal(childPathDirs.includes("relative-bin"), false);
          assert.equal(childPathDirs.includes(trustedDir), true);
          assert.equal(env.PATH, rawPath);
          await assert.rejects(stat(marker), { code: "ENOENT" });
        }

        // Spy wrapping real spawnSync to assert spawn options (including windowsHide).
        const calls = [];
        const env = { HOME: home, PATH: rawPath, NEXUS_TEST: "" };
        assert.equal(stopDaemonViaCodex(home, {
          env,
          resolve,
          spawn: (command, args, options) => {
            calls.push({ command, args, options });
            return spawnSync(command, args, options);
          },
        }), true);
        assert.equal(calls.length, 1);
        assert.equal(calls[0].command, trustedBin);
        assert.equal(path.isAbsolute(calls[0].command), true);
        assert.deepEqual(calls[0].args, ["app-server", "daemon", "stop"]);
        assert.equal(calls[0].options.cwd, path.parse(trustedBin).root);
        assert.equal(calls[0].options.windowsHide, true);

        assert.equal(stopDaemonViaCodex(home, {
          env,
          resolve,
          spawn: () => ({ status: 0, stdout: '{"status":"notRunning"}\n', stderr: "" }),
        }), true);

        let resolved = false;
        let spawned = false;
        assert.equal(stopDaemonViaCodex(home, {
          env: { ...env, NEXUS_TEST: "1" },
          resolve: () => {
            resolved = true;
            return trustedBin;
          },
          spawn: () => {
            spawned = true;
            return { status: 0, stdout: '{"status":"stopped"}\n', stderr: "" };
          },
        }), false);
        assert.equal(resolved, false);
        assert.equal(spawned, false);
      } finally {
        process.chdir(savedCwd);
      }
    });
  });

  it("returns false when codex daemon stop exits non-zero, errors, or reports an unknown status", async () => {
    await withTempHomeEnv("codex-stop-failures-", async (home) => {
      const fakeBin = path.join(home, "bin", process.platform === "win32" ? "codex.exe" : "codex");
      const env = { HOME: home, PATH: "", NEXUS_TEST: "" };
      const resolve = () => fakeBin;
      const cases = [
        ["non-zero exit with empty stdout", { status: 1, stdout: "", stderr: "boom" }],
        ["non-zero exit even with stopped stdout", { status: 1, stdout: '{"status":"stopped"}\n', stderr: "boom" }],
        ["unknown status payload", { status: 0, stdout: '{"status":"error"}\n', stderr: "" }],
        ["spawn error", { error: new Error("ETIMEDOUT"), status: null, stdout: '{"status":"stopped"}\n', stderr: "" }],
      ];
      for (const [label, result] of cases) {
        let spawnCalls = 0;
        assert.equal(
          stopDaemonViaCodex(home, {
            env,
            resolve,
            spawn: () => {
              spawnCalls += 1;
              return result;
            },
          }),
          false,
          label,
        );
        assert.equal(spawnCalls, 1, label);
      }
    });
  });

  it("resolves a relative CODEX_HOME against the original cwd without mutating caller env", { skip: process.platform === "win32" }, async () => {
    await withTempHomeEnv("codex-stop-relative-home-", async (home) => {
      const emptyRoot = path.join(home, "empty-root");
      const trustedDir = path.join(home, "bin");
      const workDir = path.join(home, "work");
      await mkdir(emptyRoot, { recursive: true });
      await mkdir(trustedDir, { recursive: true });
      await mkdir(workDir, { recursive: true });
      const trustedBin = path.join(trustedDir, "codex");
      await writeFile(trustedBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

      const resolve = (name, h, opts) => resolveHarnessCommand(name, h, { ...opts, root: emptyRoot });
      const savedCwd = process.cwd();
      process.chdir(workDir);
      try {
        for (const relativeCodexHome of [".", path.join("profiles", "work")]) {
          const expectedCodexHome = path.resolve(relativeCodexHome);
          const env = { HOME: home, PATH: trustedDir, CODEX_HOME: relativeCodexHome, NEXUS_TEST: "" };
          const envSnapshot = { ...env };
          const calls = [];
          const spawn = (command, args, options) => {
            calls.push({ command, args, options });
            return { status: 0, stdout: '{"status":"stopped"}\n', stderr: "" };
          };

          assert.equal(stopDaemonViaCodex(home, { env, resolve, spawn }), true);
          assert.equal(calls.length, 1);
          assert.equal(calls[0].options.cwd, path.parse(trustedBin).root);
          assert.equal(calls[0].options.env.CODEX_HOME, expectedCodexHome);
          assert.equal(path.isAbsolute(calls[0].options.env.CODEX_HOME), true);
          assert.deepEqual(env, envSnapshot);
        }
      } finally {
        process.chdir(savedCwd);
      }
    });
  });

  it("follows symlinks before collapsing '..' when resolving a relative CODEX_HOME", { skip: process.platform === "win32" }, async () => {
    await withTempHomeEnv("codex-stop-symlink-home-", async (home) => {
      const emptyRoot = path.join(home, "empty-root");
      const trustedDir = path.join(home, "bin");
      const workDir = path.join(home, "work");
      const decoySibling = path.join(workDir, "sibling-profile");
      const realParent = path.join(home, "real-profiles");
      const realTarget = path.join(realParent, "nested");
      const existingSibling = path.join(realParent, "sibling-profile");
      for (const dir of [emptyRoot, trustedDir, decoySibling, realTarget, existingSibling]) {
        await mkdir(dir, { recursive: true });
      }
      const linkDir = path.join(workDir, "current");
      await symlink(realTarget, linkDir);
      const trustedBin = path.join(trustedDir, "codex");
      await writeFile(trustedBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

      const canonicalParent = await realpath(realParent);
      const resolve = (name, h, opts) => resolveHarnessCommand(name, h, { ...opts, root: emptyRoot });
      const savedCwd = process.cwd();
      process.chdir(workDir);
      try {
        for (const [relativeCodexHome, expectedCodexHome] of [
          [`current${path.sep}..${path.sep}sibling-profile`, path.join(canonicalParent, "sibling-profile")],
          [`current${path.sep}..${path.sep}new-sibling-profile`, path.join(canonicalParent, "new-sibling-profile")],
        ]) {
          const env = { HOME: home, PATH: trustedDir, CODEX_HOME: relativeCodexHome, NEXUS_TEST: "" };
          const envSnapshot = { ...env };
          const calls = [];
          const spawn = (command, args, options) => {
            calls.push({ command, args, options });
            return { status: 0, stdout: '{"status":"stopped"}\n', stderr: "" };
          };

          assert.equal(stopDaemonViaCodex(home, { env, resolve, spawn }), true);
          assert.equal(calls.length, 1);
          assert.equal(calls[0].options.cwd, path.parse(trustedBin).root);
          assert.equal(calls[0].options.env.CODEX_HOME, expectedCodexHome);
          assert.notEqual(calls[0].options.env.CODEX_HOME, path.resolve(relativeCodexHome));
          assert.deepEqual(env, envSnapshot);
        }
      } finally {
        process.chdir(savedCwd);
      }
    });
  });

  it("strips checkout PATH entries even when an alternate --home sits inside the checkout", { skip: process.platform === "win32" }, async () => {
    await withTempHome("codex-stop-alt-home-", async (base) => {
      const realHome = path.join(base, "real-home");
      const emptyRoot = path.join(base, "empty-root");
      const trustedDir = path.join(base, "trusted-bin");
      const outerAltHome = path.join(base, "alt-home");
      const checkout = path.join(outerAltHome, "checkout");
      const checkoutBin = path.join(checkout, "bin");
      const innerAltHome = path.join(checkout, "sandbox-home");
      for (const dir of [realHome, emptyRoot, trustedDir, checkoutBin, innerAltHome]) {
        await mkdir(dir, { recursive: true, mode: 0o755 });
      }
      const trustedBin = path.join(trustedDir, "codex");
      await writeFile(trustedBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      await writeFile(path.join(checkoutBin, "codex"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });

      const resolve = (name, h, opts) => resolveHarnessCommand(name, h, { ...opts, root: emptyRoot });
      const savedHome = process.env.HOME;
      const savedCwd = process.cwd();
      process.env.HOME = realHome;
      process.chdir(checkout);
      try {
        for (const altHome of [innerAltHome, checkout, outerAltHome]) {
          const env = { HOME: realHome, PATH: [checkoutBin, trustedDir].join(path.delimiter), NEXUS_TEST: "" };
          const calls = [];
          const spawn = (command, args, options) => {
            calls.push({ command, args, options });
            return { status: 0, stdout: '{"status":"stopped"}\n', stderr: "" };
          };
          assert.equal(stopDaemonViaCodex(altHome, { env, resolve, spawn }), true);
          assert.equal(calls.length, 1);
          assert.equal(calls[0].command, trustedBin);
          const childPathDirs = calls[0].options.env.PATH.split(path.delimiter);
          assert.equal(childPathDirs.includes(checkoutBin), false, altHome);
          assert.equal(childPathDirs.includes(trustedDir), true, altHome);
        }
      } finally {
        process.chdir(savedCwd);
        if (savedHome === undefined) delete process.env.HOME;
        else process.env.HOME = savedHome;
      }
    });
  });
});
