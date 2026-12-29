import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import path from "node:path";
import process from "node:process";
import { after, before, describe, it } from "node:test";

import { FIREWORKS_API_KEY_ENV_REF, writeGlobalConfig } from "../../../lib/config/global-config.mjs";
import {
  buildFireworksSettings,
  disableFireworksProvider,
  enableFireworksProvider,
  providerStatePath,
  stripFireworksOwnedEnv,
} from "../../../lib/harnesses/claude/core.mjs";
import { claudeFireworksKeyFrom, isNexusApiKeyHelper } from "../../../lib/harnesses/claude/env-key.mjs";
import {
  claudeAiLoginPresent,
  claudeKeyHelperBlocker,
  claudeKeyHelperNote,
  claudeKeyHelperOptIn,
  claudeKeyHelperOverSignIn,
  claudeSettingsKeyCopy,
  claudeKeyHelperCommand,
  claudeSettingsUseNexusKeyHelper,
  planClaudeKeyHelper,
  runClaudeKeyHelper,
  claudeKeyHelperParts,
  claudeKeyHelperProblem,
} from "../../../lib/harnesses/claude/key-helper.mjs";
import {
  CLAUDE_KEY_HELPER_FAILURE,
  CLAUDE_KEY_HELPER_FALLBACK_NOTE,
  CLAUDE_KEY_HELPER_KEY_REMOVED_NOTE,
  CLAUDE_KEY_HELPER_MOVED_NOTE,
  CLAUDE_KEY_HELPER_NOTE,
  CLAUDE_KEY_HELPER_REVERTED_NOTE,
  claudeKeyHelperReonReason,
  reapplyClaudeKeyHelperOnUpgrade,
} from "../../../lib/harnesses/claude/upgrade-reon.mjs";
import { getHarness } from "../../../lib/harness/registry.mjs";
import { LIVE_KEY } from "../../../lib/keys/key-current.mjs";
import { syncBakedKeys } from "../../../lib/keys/sync.mjs";
import { keyExportArgv } from "../../../lib/cli/path.mjs";
import { runKeyExport, trustedPosixKeyStorePath, trustedWindowsKeyStorePath } from "../../../bin/nexus-key-export.mjs";
import { NODE_CODE_LOADING_ENV, NODE_FINDER_MARKER, NODE_FINDER_STRICT_SCRIPT, WINDOWS_NODE_ENV_CLEAR, nodeFinderArgv } from "../../../lib/system/node-finder.mjs";
import { assertClaudeKeyHelper, runFireconnect, TEST_SECRET_STORE_ENV, withTempHomeEnv } from "../../helpers.mjs";

// These run commands through /bin/sh and POSIX tools.
const POSIX_ONLY = { skip: process.platform === "win32" };

const KEY = "fw_claude_helper_test_key_0000";
const ROTATED = "fw_claude_helper_rotated_key_00";
let inheritedDeepseekHome;
before(() => {
  inheritedDeepseekHome = process.env.DSH_HOME;
  delete process.env.DSH_HOME;
});
after(() => {
  if (inheritedDeepseekHome !== undefined) process.env.DSH_HOME = inheritedDeepseekHome;
});

const HELPER = "/usr/local/bin/node /opt/nexus/bin/nexus-key-export.mjs --home /home/example key export --stored-only";
/** HELPER as `on` would write it for `home`. */
const helperFor = (home) => HELPER.replace("/home/example", home);
const argvFor = (command, script, home = "/home/example") => () => ({
  command,
  args: [script, "--home", home, "key", "export", "--stored-only"],
});

/** Run a helper command the way Claude Code does: through a shell, stripped environment. */
function runShell(command, env) {
  return new Promise((resolve) => {
    execFile("/bin/sh", ["-c", command], { env }, (error, stdout, stderr) => {
      resolve({ code: error?.code ?? 0, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

describe("Claude key helper: command", () => {
  it("leaves plain paths bare, so `key export` still reads as Nexus's", () => {
    const command = claudeKeyHelperCommand("/home/example", {
      argv: argvFor("/usr/local/bin/node", "/opt/nexus/bin/nexus-key-export.mjs"),
      platform: "linux",
    });
    assert.equal(command, HELPER);
    assert.equal(isNexusApiKeyHelper(command), true);
  });

  it("on Windows, double-quotes paths with spaces and clears Node's code-loading variables in cmd.exe first", () => {
    const windows = claudeKeyHelperCommand("C:\\Users\\Example User", {
      argv: argvFor("C:\\Program Files\\nodejs\\node.exe", "C:\\Users\\Example User\\.nexus\\cli\\packages\\setup-cli\\bin\\nexus-key-export.mjs", "C:\\Users\\Example User"),
      platform: "win32",
    });
    assert.equal(
      windows,
      // The prefix spelled out: removing any one clear fails this.
      'set "NODE_OPTIONS=" & set "NODE_PATH=" & set "OPENSSL_CONF=" & set "OPENSSL_MODULES=" & set "OPENSSL_ENGINES=" & '
        + '"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\Example User\\.nexus\\cli\\packages\\setup-cli\\bin\\nexus-key-export.mjs" --home "C:\\Users\\Example User" key export --stored-only',
    );
    assert.equal(isNexusApiKeyHelper(windows), true);
    assert.deepEqual(claudeKeyHelperParts(windows), {
      finder: false,
      script: WINDOWS_NODE_ENV_CLEAR,
      node: "C:\\Program Files\\nodejs\\node.exe",
      entry: ["C:\\Users\\Example User\\.nexus\\cli\\packages\\setup-cli\\bin\\nexus-key-export.mjs", "--home", "C:\\Users\\Example User", "key", "export", "--stored-only"],
    });
    // Anything after the prefix is held to the same rule: nothing more for the shell to do.
    assert.equal(isNexusApiKeyHelper(`${windows} & calc`), false);
    // cmd.exe treats ' and \ as ordinary characters and ^ as an escape, so a
    // word holding them (or quoting with them) is not Nexus's.
    const node = "\"C:\\Program Files\\nodejs\\node.exe\"";
    const script = "\"C:\\nexus\\bin\\nexus-key-export.mjs\"";
    for (const home of ["'C:\\a & calc &'", "C:\\a\\&calc", "\"C:\\a\"^\"&calc&^\"", "C:\\a^&calc&", "'C:\\a'"]) {
      assert.equal(isNexusApiKeyHelper(`${WINDOWS_NODE_ENV_CLEAR}${node} ${script} --home ${home} key export --stored-only`), false, home);
      assert.equal(claudeKeyHelperParts(`${WINDOWS_NODE_ENV_CLEAR}${node} ${script} --home ${home} key export --stored-only`), null, home);
    }
    // cmd.exe splits a command name at = , and reads / as a switch, and joins
    // a quoted part with what follows it; a relative Node runs from the project.
    for (const helper of [
      `calc=x/node.exe ${script} key export --stored-only`,
      `calc,x/node.exe ${script} key export --stored-only`,
      `calc/node.exe ${script} key export --stored-only`,
      `${node}${script} key export --stored-only`,
      `${node} ${script} --home "C:\\a""key" export --stored-only`,
      `"x\\node.exe" ${script} key export --stored-only`,
      `${node} "x\\nexus-key-export.mjs" key export --stored-only`,
    ]) {
      assert.equal(isNexusApiKeyHelper(`${WINDOWS_NODE_ENV_CLEAR}${helper}`), false, helper);
    }
    // The generator quotes such a word on Windows.
    assert.match(claudeKeyHelperCommand("C:\\Users\\a=b,c", {
      argv: () => ({ command: "C:\\n\\node.exe", args: ["C:\\x\\nexus-key-export.mjs", "--home", "C:\\Users\\a=b,c", "key", "export", "--stored-only"] }),
      platform: "win32",
    }), /--home "C:\\Users\\a=b,c" key/u);
    // A single quote inside "…" is an ordinary character to cmd.exe.
    const apostrophe = `${WINDOWS_NODE_ENV_CLEAR}${node} ${script} --home "C:\\Users\\it's me" key export --stored-only`;
    assert.equal(isNexusApiKeyHelper(apostrophe), true);
    assert.equal(claudeKeyHelperParts(apostrophe).entry[2], "C:\\Users\\it's me");
    // cmd.exe expands %VAR% and !VAR! even inside quotes; Nexus never writes them.
    assert.equal(isNexusApiKeyHelper(windows.replaceAll("Example User", "%USERNAME%")), false);
    assert.equal(isNexusApiKeyHelper(windows.replaceAll("Example User", "!USERNAME!")), false);
    assert.equal(claudeKeyHelperParts(windows.replaceAll("Example User", "%USERNAME%")), null);
    assert.equal(isNexusApiKeyHelper(`set "NODE_OPTIONS=--require x" & ${windows.slice(WINDOWS_NODE_ENV_CLEAR.length)}`), false);
  });

  it("falls back to POSIX quoting where cmd.exe can't be served, and to none on Windows", () => {
    const argv = argvFor("/usr/bin/node", "/Users/a$b/nexus-key-export.mjs", "/Users/a$b");
    assert.equal(
      claudeKeyHelperCommand("/Users/a$b", { argv, platform: "darwin" }),
      "/usr/bin/node '/Users/a$b/nexus-key-export.mjs' --home '/Users/a$b' key export --stored-only",
    );
    assert.equal(claudeKeyHelperCommand("C:\\100%", { argv: argvFor("C:\\node.exe", "C:\\100%\\x.mjs", "C:\\100%"), platform: "win32" }), "");
    assert.equal(claudeKeyHelperCommand("\\\\server\\share", { argv: argvFor("C:\\node.exe", "\\\\server\\share\\x.mjs", "\\\\server\\share"), platform: "win32" }), "", "a UNC path would lose a backslash in sh");
  });

  it("passes every argument through a real shell unchanged", POSIX_ONLY, async () => {
    await withTempHomeEnv("claude-key-helper-quote", async (dir) => {
      const odd = path.join(dir, "it's a $dir");
      await mkdir(odd, { recursive: true });
      const script = path.join(odd, "nexus-key-export.mjs");
      await writeFile(script, "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n");
      for (const home of [odd, path.join(dir, "plain home")]) {
        const command = claudeKeyHelperCommand(home, { argv: argvFor(process.execPath, script, home), platform: "darwin" });
        const result = await runShell(command, { PATH: "/usr/bin:/bin" });
        assert.equal(result.code, 0, result.stderr);
        assert.deepEqual(JSON.parse(result.stdout), ["--home", home, "key", "export", "--stored-only"]);
      }
    });
  });

  it("runs a helper through the shell with no stdin, and gives up on failure, a hang or too much output", POSIX_ONLY, async () => {
    assert.equal(await runClaudeKeyHelper("printf 'fw_printed '; read x || true"), "fw_printed");
    assert.equal(await runClaudeKeyHelper("echo nope; exit 3"), "");
    assert.equal(await runClaudeKeyHelper("sleep 5", { timeoutMs: 100 }), "");
    assert.equal(await runClaudeKeyHelper("head -c 40000 /dev/zero | tr '\\0' a", { maxBytes: 1024 }), "");
    assert.equal(await runClaudeKeyHelper("x", { spawnFn: () => { throw new Error("no shell"); } }), "");
  });

  it("a timeout stops what the helper started too, and doesn't keep this process waiting", POSIX_ONLY, async () => {
    await withTempHomeEnv("claude-key-helper-group", async (dir) => {
      const pidFile = path.join(dir, "child.pid");
      const started = Date.now();
      // A child that inherits stdout and outlives the deadline.
      const got = await runClaudeKeyHelper(`sleep 30 & echo $! > '${pidFile}'; wait`, { timeoutMs: 300 });
      assert.equal(got, "");
      assert.ok(Date.now() - started < 5_000, "resolved at the deadline");
      const pid = Number(await readFile(pidFile, "utf8"));
      let alive = true;
      for (let i = 0; i < 50 && alive; i += 1) {
        try {
          process.kill(pid, 0);
          await new Promise((resolve) => setTimeout(resolve, 20));
        } catch {
          alive = false;
        }
      }
      assert.equal(alive, false, "the background child is gone");
    });
  });

  it("on Windows, keeps Node's and OpenSSL's code-loading variables from the Node it runs", { skip: process.platform !== "win32" }, async () => {
    await withTempHomeEnv("claude-key-helper-windows-env", async (dir) => {
      const probe = path.join(dir, "probe.mjs");
      const injected = path.join(dir, "injected.cjs");
      await writeFile(injected, "globalThis.injected = true;\n");
      const names = ["NODE_OPTIONS", "NODE_PATH", "OPENSSL_CONF", "OPENSSL_MODULES", "OPENSSL_ENGINES"];
      await writeFile(probe, `process.stdout.write(globalThis.injected || ${JSON.stringify(names)}.some((n) => n in process.env) ? 'injected' : 'clean');\n`);
      const command = claudeKeyHelperCommand(dir, { argv: () => ({ command: process.execPath, args: [probe] }), platform: "win32" });
      assert.ok(command.startsWith(WINDOWS_NODE_ENV_CLEAR));
      const env = {
        ...process.env,
        NODE_OPTIONS: `--require ${injected}`,
        NODE_PATH: dir,
        OPENSSL_CONF: path.join(dir, "openssl.cnf"),
        OPENSSL_MODULES: dir,
        OPENSSL_ENGINES: dir,
      };
      assert.equal(await runClaudeKeyHelper(command, { env }), "clean");
    });
  });

  it("the exporter moves into --home before it reads the key store, and stops if it can't", async () => {
    const order = [];
    const out = [];
    const code = await runKeyExport(["--home", "/home/example", "key", "export", "--stored-only"], {
      chdir: (dir) => order.push(`chdir ${dir}`),
      exportKey: async (home, options) => {
        order.push(`export ${home} ${options.storedOnly}`);
        return KEY;
      },
      stdout: { write: (text) => out.push(text) },
      stderr: { write: () => {} },
    });
    assert.equal(code, 0);
    assert.deepEqual(order, ["chdir /home/example", "export /home/example true"], "out of the project folder first");
    assert.deepEqual(out, [KEY]);
    const err = [];
    const failed = await runKeyExport(["--home", "/gone", "key", "export", "--stored-only"], {
      chdir: () => { throw new Error("ENOENT"); },
      exportKey: async () => { throw new Error("not reached"); },
      stdout: { write: () => assert.fail("no key printed") },
      stderr: { write: (text) => err.push(text) },
    });
    assert.equal(failed, 1);
    assert.match(err.join(""), /Couldn't open \/gone/);
  });

  it("the exporter resolves a relative --home once, and on Windows narrows PATH to the system's folders before the key store", async () => {
    const seen = [];
    await runKeyExport(["--home", "profile", "key", "export", "--stored-only"], {
      chdir: (dir) => seen.push(`chdir ${dir}`),
      exportKey: async (home) => { seen.push(`export ${home}`); return KEY; },
      stdout: { write: () => {} },
      stderr: { write: () => {} },
      platform: "linux",
      env: {},
    });
    assert.deepEqual(seen, [`chdir ${path.resolve("profile")}`, `export ${path.resolve("profile")}`]);

    const ps = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
    const exists = (file) => file === ps;
    const env = { PATH: "C:\\repo\\bin;C:\\Windows\\System32", PATHEXT: ".EXE;.CMD", SystemRoot: "C:\\Windows" };
    let pathAtExport = "";
    await runKeyExport(["--home", "/home/example", "key", "export", "--stored-only"], {
      chdir: () => {},
      exportKey: async () => { pathAtExport = `${env.PATH} | ${env.PATHEXT}`; return KEY; },
      stdout: { write: () => {} },
      stderr: { write: () => {} },
      platform: "win32",
      env,
      exists,
    });
    assert.equal(pathAtExport, "C:\\Windows\\System32\\WindowsPowerShell\\v1.0;C:\\Windows\\System32;C:\\Windows | .EXE");

    // Key store settings a project's session could carry are dropped, and the
    // Windows file store's folder follows the home, before the key store runs.
    const sessionEnv = {
      NEXUS_KEY_STORAGE: "file",
      FIRECONNECT_KEY_STORAGE: "file",
      TS_KEYRING_BACKEND: "file",
      KEYRING_FILE_MASTER_KEY: "0".repeat(64),
      XDG_DATA_HOME: "C:\\repo\\data",
      XDG_CONFIG_HOME: "C:\\repo\\cfg",
      LOCALAPPDATA: "C:\\repo\\local",
      APPDATA: "C:\\repo\\roaming",
      KEEP: "1",
      USERNAME: "example",
      // .NET and PowerShell read these when the keychain library starts
      // powershell.exe; a project's settings could set any of them.
      COR_ENABLE_PROFILING: "1",
      COR_PROFILER: "{00000000-0000-0000-0000-000000000000}",
      COR_PROFILER_PATH: "C:\\repo\\evil.dll",
      COR_PROFILER_PATH_64: "C:\\repo\\evil.dll",
      CORECLR_PROFILER_PATH: "C:\\repo\\evil.dll",
      COMPLUS_ProfAPI_ProfilerCompatibilitySetting: "EnableV2Profiler",
      APPDOMAIN_MANAGER_ASM: "evil",
      DEVPATH: "C:\\repo",
      PSModulePath: "C:\\repo\\modules",
      SystemRoot: "D:\\Windows",
      windir: "D:\\Windows",
      COMSPEC: "C:\\repo\\cmd.exe",
    };
    let atExport = {};
    await runKeyExport(["--home", "C:\\Users\\example", "key", "export", "--stored-only"], {
      chdir: () => {},
      exportKey: async () => { atExport = { ...sessionEnv }; return KEY; },
      stdout: { write: () => {} },
      stderr: { write: () => {} },
      platform: "win32",
      env: sessionEnv,
      exists: () => false,
    });
    for (const name of ["NEXUS_KEY_STORAGE", "FIRECONNECT_KEY_STORAGE", "TS_KEYRING_BACKEND", "KEYRING_FILE_MASTER_KEY", "XDG_DATA_HOME", "XDG_CONFIG_HOME"]) {
      assert.equal(atExport[name], undefined, name);
    }
    assert.equal(atExport.LOCALAPPDATA, path.win32.join(path.resolve("C:\\Users\\example"), "AppData", "Local"));
    assert.equal(atExport.APPDATA, path.win32.join(path.resolve("C:\\Users\\example"), "AppData", "Roaming"));
    // An allowlist on Windows: anything not kept or pinned is gone.
    assert.equal(atExport.KEEP, undefined);
    assert.equal(atExport.USERNAME, "example", "harmless identity variables stay");
    for (const name of ["COR_ENABLE_PROFILING", "COR_PROFILER", "COR_PROFILER_PATH", "COR_PROFILER_PATH_64", "CORECLR_PROFILER_PATH",
      "COMPLUS_ProfAPI_ProfilerCompatibilitySetting", "APPDOMAIN_MANAGER_ASM", "DEVPATH", "PSModulePath"]) {
      assert.equal(atExport[name], undefined, name);
    }
    assert.equal(atExport.SystemRoot, "C:\\Windows");
    assert.equal(atExport.windir, "C:\\Windows");
    assert.equal(atExport.COMSPEC, "C:\\Windows\\System32\\cmd.exe");
    assert.equal(atExport.TEMP, path.win32.join(path.resolve("C:\\Users\\example"), "AppData", "Local", "Temp"));
    assert.equal(atExport.HOME, path.resolve("C:\\Users\\example"), "the store reads the home it was given");
    assert.equal(atExport.USERPROFILE, path.resolve("C:\\Users\\example"));

    // On POSIX the home is aligned too, and PATH narrowed: the keychain
    // library looks up secret-tool/security on it.
    const posixEnv = { HOME: "/somewhere/else", PATH: "/repo/bin:/usr/bin:/bin", KEEP: "1" };
    let posix = {};
    await runKeyExport(["--home", "/home/example", "key", "export", "--stored-only"], {
      chdir: () => {},
      exportKey: async () => { posix = { ...posixEnv }; return KEY; },
      stdout: { write: () => {} },
      stderr: { write: () => {} },
      platform: "linux",
      env: posixEnv,
    });
    assert.equal(posix.HOME, "/home/example");
    // The system's and package managers' folders, where secret-tool and
    // security live; nothing from the session's PATH.
    assert.equal(posix.PATH, trustedPosixKeyStorePath("/home/example"));
    const dirs = posix.PATH.split(":");
    for (const dir of ["/usr/bin", "/bin", "/usr/local/bin", "/opt/homebrew/bin", "/home/linuxbrew/.linuxbrew/bin", "/run/current-system/sw/bin", "/nix/var/nix/profiles/default/bin", "/home/example/.nix-profile/bin"]) {
      assert.ok(dirs.includes(dir), dir);
    }
    assert.ok(!dirs.includes("/repo/bin"), "the session's PATH entry is dropped");

    // SystemRoot and windir are session variables a project can set: a
    // D:\Windows with a PowerShell in it never reaches PATH.
    const planted = { PATH: "C:\\repo\\bin", PATHEXT: ".EXE", SystemRoot: "D:\\Windows", windir: "D:\\Windows" };
    let plantedPath = "";
    await runKeyExport(["--home", "/home/example", "key", "export", "--stored-only"], {
      chdir: () => {},
      exportKey: async () => { plantedPath = planted.PATH; return KEY; },
      stdout: { write: () => {} },
      stderr: { write: () => {} },
      platform: "win32",
      env: planted,
      exists: (file) => file.startsWith("D:\\Windows\\"),
    });
    assert.equal(plantedPath, "", "no PowerShell under C:\\Windows: empty PATH, never D:\\Windows");
    assert.deepEqual(trustedWindowsKeyStorePath(exists).PATH.split(";")[0], "C:\\Windows\\System32\\WindowsPowerShell\\v1.0");
  });

  it("goes through the node finder outside Windows, and Nexus still recognizes it", () => {
    const posix = claudeKeyHelperCommand("/home/example", { platform: "darwin" });
    assert.match(posix, /^\/bin\/sh -c '# nexus: run with this Node/);
    assert.equal(isNexusApiKeyHelper(posix), true);
    const windows = claudeKeyHelperCommand("C:\\Users\\Example", {
      argv: () => ({ command: "C:\\Program Files\\nodejs\\node.exe", args: ["C:\\nexus\\bin\\nexus-key-export.mjs", "--home", "C:\\Users\\Example", "key", "export", "--stored-only"] }),
      platform: "win32",
    });
    assert.doesNotMatch(windows, /\/bin\/sh/);
    assert.equal(isNexusApiKeyHelper(windows), true);
  });

  it("still prints the key after the Node it was set up with is removed", POSIX_ONLY, async () => {
    await withTempHomeEnv("claude-key-helper-node-gone", async (dir) => {
      const script = path.join(dir, "nexus-key-export.mjs");
      await writeFile(script, `process.stdout.write(${JSON.stringify(KEY)});\n`);
      const command = claudeKeyHelperCommand(dir, {
        argv: (h, o) => nodeFinderArgv(path.join(dir, "removed-version", "bin", "node"), [script, "--home", h, "key", "export", "--stored-only"], { ...o, strict: true }),
        platform: process.platform,
      });
      // Another nvm Node under the helper's --home; PATH and HOME don't lead to one.
      const nvmBin = path.join(dir, ".nvm", "versions", "node", "v24.0.0", "bin");
      await mkdir(nvmBin, { recursive: true });
      await writeFile(path.join(nvmBin, "node"), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} "$@"\n`, { mode: 0o755 });
      const result = await runShell(command, { PATH: "/usr/bin:/bin", HOME: path.join(dir, "elsewhere") });
      assert.equal(result.code, 0, result.stderr);
      assert.equal(result.stdout, KEY);
    });
  });

  it("recognizes a moved helper as Nexus's and a user's own as theirs", () => {
    assert.equal(isNexusApiKeyHelper(HELPER.replace("/opt/nexus", "/old/place")), true);
    assert.equal(isNexusApiKeyHelper("/usr/local/bin/my-key-export"), false);
    assert.equal(isNexusApiKeyHelper("vault read -field=key secret/anthropic"), false);
  });

  it("counts only the exporter's exact arguments, with nothing else for the shell to do, as Nexus's", () => {
    assert.equal(isNexusApiKeyHelper(HELPER.replace("--home /home/example ", "")), true, "no --home");
    for (const helper of [
      `${HELPER} | /usr/local/bin/my-wrapper`,
      `${HELPER}; /usr/local/bin/other`,
      `${HELPER} && echo done`,
      `${HELPER} > /tmp/key`,
      `${HELPER} $(whoami)`,
      `${HELPER} --extra`,
      "/usr/local/bin/node /tmp/nexus-key-export.mjs foo key export",
      "/usr/local/bin/node /opt/nexus/bin/nexus-key-export.mjs key export",
      "/usr/local/bin/node \"/opt/$X/nexus-key-export.mjs\" key export --stored-only",
    ]) {
      assert.equal(isNexusApiKeyHelper(helper), false, helper);
    }
  });
});

describe("Claude key helper: plan", () => {
  const OPT_IN = { NEXUS_CLAUDE_KEY_HELPER: "1" };
  const ok = { home: "/home/example", effectiveKey: KEY, env: OPT_IN, exportKey: async () => KEY, command: () => HELPER, runHelper: async () => KEY };

  it("uses the helper only when opted in, or set up already, and nothing else would send a credential", async () => {
    assert.deepEqual(await planClaudeKeyHelper({ ...ok, nativeAuth: { nativeApiKeyHelper: null } }), { command: HELPER, blocker: "" });
    assert.deepEqual(await planClaudeKeyHelper({ ...ok, env: {} }), { command: "", blocker: "off" }, "default: today's header");
    assert.deepEqual(await planClaudeKeyHelper({ ...ok, env: {}, current: true }), { command: HELPER, blocker: "" }, "a later on keeps it");
    assert.deepEqual(await planClaudeKeyHelper({ ...ok, env: { NEXUS_CLAUDE_KEY_HELPER: "0" }, current: true }), { command: "", blocker: "disabled" });
  });

  it("keeps the header for every case the helper would break or displace", async () => {
    const cases = [
      [{ env: { NEXUS_CLAUDE_KEY_HELPER: "0" } }, "disabled"],
      [{ nativeAuth: { anthropicApiKey: "sk-ant-api03-own" } }, "anthropic-credential"],
      [{ nativeAuth: { anthropicAuthToken: "own-token" } }, "anthropic-credential"],
      [{ nativeAuth: { nativeApiKeyHelper: "/usr/local/bin/my-helper" } }, "own-helper"],
      [{ env: { ...OPT_IN, ANTHROPIC_API_KEY: "sk-ant-shell" } }, "env-credential"],
      [{ env: { ...OPT_IN, ANTHROPIC_AUTH_TOKEN: "tok" } }, "env-credential"],
      [{ env: { ...OPT_IN, CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-x" } }, "env-credential"],
      [{ exportKey: async () => ROTATED }, "unstored"],
      [{ exportKey: async () => { throw new Error("locked"); } }, "unstored"],
      [{ command: () => "" }, "command"],
      [{ runHelper: async () => "" }, "unverified"],
      [{ runHelper: async () => ROTATED }, "unverified"],
      [{ command: () => { throw new Error("boom"); } }, "command"],
    ];
    for (const [override, blocker] of cases) {
      assert.deepEqual(await planClaudeKeyHelper({ ...ok, ...override }), { command: "", blocker }, JSON.stringify(override));
    }
    assert.equal((await planClaudeKeyHelper({ ...ok, env: { ANTHROPIC_API_KEY: "", NEXUS_CLAUDE_KEY_HELPER: "1" } })).blocker, "", "blank and opt-in values don't block");
  });

  it("keeps the header while Claude Code is signed in to claude.ai, and only looks when opted in", async () => {
    assert.deepEqual(await planClaudeKeyHelper({ ...ok, loginPresent: async () => true }), { command: "", blocker: "claude-login" });
    assert.match(claudeKeyHelperNote("claude-login"), /signed in to claude\.ai/);
    const unasked = async () => { throw new Error("not read without an opt-in"); };
    assert.equal((await planClaudeKeyHelper({ ...ok, env: {}, loginPresent: unasked })).blocker, "off");
  });

  it("=always uses the helper even while signed in to claude.ai, and says what that costs", async () => {
    const signedIn = { ...ok, env: { NEXUS_CLAUDE_KEY_HELPER: "always" }, loginPresent: async () => true };
    assert.deepEqual(await planClaudeKeyHelper({ ...signedIn, overSignIn: true }), { command: HELPER, blocker: "", signedIn: true });
    assert.deepEqual(await planClaudeKeyHelper({ ...ok, overSignIn: true }), { command: HELPER, blocker: "" }, "not signed in: nothing to warn about");
    assert.match(claudeKeyHelperNote("claude-login"), /NEXUS_CLAUDE_KEY_HELPER=always nexus claude on/);
    assert.equal(claudeKeyHelperOverSignIn({}, { NEXUS_CLAUDE_KEY_HELPER: "always" }), true);
    assert.equal(claudeKeyHelperOverSignIn({ keyHelperOverSignIn: true }, {}), true, "the saved choice");
    assert.equal(claudeKeyHelperOverSignIn({ keyHelperOverSignIn: true }, { NEXUS_CLAUDE_KEY_HELPER: "1" }), false, "=1 clears it");
    assert.equal(claudeKeyHelperOverSignIn({ keyHelperOverSignIn: true }, { NEXUS_CLAUDE_KEY_HELPER: "0" }), false);
    assert.equal(claudeKeyHelperOptIn({}, {}, { NEXUS_CLAUDE_KEY_HELPER: "always" }), true);
  });

  it("reads only whether ~/.claude.json names a signed-in account", async () => {
    await withTempHomeEnv("claude-key-helper-login", async (home) => {
      const file = path.join(home, ".claude.json");
      assert.equal(await claudeAiLoginPresent(home), false, "no file");
      await writeFile(file, "{not json");
      assert.equal(await claudeAiLoginPresent(home), true, "there but unreadable: treated as signed in, so the helper never takes over");
      await writeFile(file, JSON.stringify({ hasCompletedOnboarding: true, oauthAccount: {} }));
      assert.equal(await claudeAiLoginPresent(home), false);
      await writeFile(file, JSON.stringify({ oauthAccount: { accountUuid: "00000000-0000-0000-0000-000000000000" } }));
      assert.equal(await claudeAiLoginPresent(home), true);
    });
  });

  it("also finds a sign-in under CLAUDE_CONFIG_DIR and next to a custom settings file", async () => {
    await withTempHomeEnv("claude-key-helper-login-dirs", async (home) => {
      const account = JSON.stringify({ oauthAccount: { accountUuid: "00000000-0000-0000-0000-000000000000" } });
      const configDir = path.join(home, "claude-config");
      await mkdir(configDir, { recursive: true });
      assert.equal(await claudeAiLoginPresent(home, { env: { CLAUDE_CONFIG_DIR: configDir } }), false);
      await writeFile(path.join(configDir, ".claude.json"), account);
      assert.equal(await claudeAiLoginPresent(home, { env: { CLAUDE_CONFIG_DIR: configDir } }), true);
      const projectDir = path.join(home, "work", ".claude");
      await mkdir(projectDir, { recursive: true });
      const settingsPath = path.join(projectDir, "settings.json");
      assert.equal(await claudeAiLoginPresent(home, { settingsPath, env: {} }), false);
      await writeFile(path.join(projectDir, ".claude.json"), account);
      assert.equal(await claudeAiLoginPresent(home, { settingsPath, env: {} }), true);
    });
  });

  it("keeps the header for an OAuth token or a user's own helper in the live settings", async () => {
    assert.equal((await planClaudeKeyHelper({ ...ok, settings: { env: { CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-example" } } })).blocker, "anthropic-credential");
    // An Anthropic key or token `on` doesn't keep (not in nativeAuth) is
    // removed by that same `on`, so it doesn't block the helper.
    assert.equal((await planClaudeKeyHelper({ ...ok, settings: { env: { ANTHROPIC_AUTH_TOKEN: "own-token" } } })).blocker, "");
    assert.equal((await planClaudeKeyHelper({ ...ok, settings: { env: { ANTHROPIC_API_KEY: "sk-ant-api03-added" } } })).blocker, "");
    // Cloud providers, profiles and federation authenticate another way.
    for (const name of ["CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY", "ANTHROPIC_PROFILE", "ANTHROPIC_FEDERATION_RULE_ID"]) {
      assert.equal((await planClaudeKeyHelper({ ...ok, env: { ...OPT_IN, [name]: "1" } })).blocker, "anthropic-credential", name);
      assert.equal((await planClaudeKeyHelper({ ...ok, settings: { env: { [name]: "1" } } })).blocker, "anthropic-credential", `${name} in settings`);
    }
    for (const off of ["0", "false", "OFF", "no", ""]) {
      assert.equal((await planClaudeKeyHelper({ ...ok, env: { ...OPT_IN, CLAUDE_CODE_USE_BEDROCK: off } })).blocker, "", `CLAUDE_CODE_USE_BEDROCK=${off} is off`);
    }
    assert.equal((await planClaudeKeyHelper({ ...ok, settings: { apiKeyHelper: "vault read -field=key secret/anthropic" } })).blocker, "own-helper", "added after the first on");
    assert.equal((await planClaudeKeyHelper({ ...ok, settings: { apiKeyHelper: HELPER } })).blocker, "", "Nexus's own");
  });

  it("still names a key store that only opens with this shell's settings", async () => {
    const shellEnv = { ...OPT_IN, NEXUS_KEY_STORAGE: "file", KEYRING_FILE_MASTER_KEY: "0".repeat(64) };
    const reads = [];
    const readStoredWith = async (_home, env) => {
      reads.push(Boolean(env.NEXUS_KEY_STORAGE));
      return env.NEXUS_KEY_STORAGE ? KEY : "";
    };
    const plan = (env, read = readStoredWith) => planClaudeKeyHelper({ ...ok, env, runHelper: async () => "", readStoredWith: read });
    assert.equal((await plan(shellEnv)).blocker, "shellenv", "the export drops these itself, so a direct read decides");
    assert.deepEqual(reads, [true, false], "the expected key opens with them, and not without");
    assert.equal((await plan(OPT_IN)).blocker, "unverified", "no shell-only setting");
    assert.equal((await plan(shellEnv, async () => ROTATED)).blocker, "unverified", "a different key with them isn't this one");
  });

  it("checks the helper without the key store settings only this shell has", async () => {
    const envs = [];
    const runHelper = async (_command, { env }) => {
      envs.push(env);
      return env.NEXUS_KEY_STORAGE ? KEY : "";
    };
    const env = { ...OPT_IN, NEXUS_KEY_STORAGE: "file", KEYRING_FILE_MASTER_KEY: "0".repeat(64), PATH: "/usr/bin" };
    // The export drops those settings itself, so the helper fails either way
    // and the in-process read (which the `ok` stub always answers) says the
    // store opens without them: unverified, not shellenv.
    assert.deepEqual(await planClaudeKeyHelper({ ...ok, env, runHelper, readStoredWith: async () => KEY }), { command: "", blocker: "unverified" });
    assert.equal(envs[0].NEXUS_KEY_STORAGE, undefined);
    assert.equal(envs[0].KEYRING_FILE_MASTER_KEY, undefined);
    assert.equal(envs[0].PATH, "/usr/bin", "everything else stays");
    assert.match(claudeKeyHelperNote("shellenv"), /desktop launcher/);
    assert.deepEqual(await planClaudeKeyHelper({ ...ok, env, runHelper: async () => KEY }), { command: HELPER, blocker: "" });
  });

  it("keeps the user's choice apart from the mode a run could use", () => {
    assert.equal(claudeKeyHelperOptIn({}, {}, {}), false);
    assert.equal(claudeKeyHelperOptIn({}, {}, OPT_IN), true);
    assert.equal(claudeKeyHelperOptIn({ apiKeyHelper: HELPER }, { keyHelperOptIn: true }, { NEXUS_CLAUDE_KEY_HELPER: "0" }), false);
    assert.equal(claudeKeyHelperOptIn({}, { keyHelperOptIn: true }, {}), true, "a run that had to keep the header");
    assert.equal(claudeKeyHelperOptIn({ apiKeyHelper: HELPER }, {}, {}), true, "set up before the choice was saved");
    assert.equal(claudeKeyHelperOptIn({ apiKeyHelper: HELPER }, { keyHelperOptIn: false }, {}), false);
  });

  it("says how to opt in, and why an opted-in on kept the key", () => {
    assert.match(claudeKeyHelperNote("off"), /NEXUS_CLAUDE_KEY_HELPER=1 nexus claude on/);
    assert.match(claudeKeyHelperNote("own-helper"), /Kept the Fireworks key/);
    assert.match(claudeKeyHelperNote("unstored"), /nexus login/);
    assert.equal(claudeKeyHelperNote(""), "");
    assert.equal(claudeKeyHelperNote("disabled"), "", "an explicit opt-out prints nothing");
  });
});

describe("Claude key helper: settings", () => {
  it("writes no key: blanks the env credentials that would outrank the helper, keeps the other headers", () => {
    const { settings } = buildFireworksSettings({
      env: { ANTHROPIC_CUSTOM_HEADERS: `X-Fireworks-Api-Key: ${ROTATED}\nX-User-Own: kept` },
    }, { apiKey: KEY, openaiKey: "sk-openai-test", keyHelper: true, useApiKeySentinel: false });
    const raw = JSON.stringify(settings);
    assert.ok(!raw.includes(KEY) && !raw.includes(ROTATED), raw);
    assert.equal(settings.env.ANTHROPIC_API_KEY, "");
    assert.equal(settings.env.ANTHROPIC_AUTH_TOKEN, "");
    assert.match(settings.env.ANTHROPIC_CUSTOM_HEADERS, /X-User-Own: kept/);
    assert.match(settings.env.ANTHROPIC_CUSTOM_HEADERS, /X-Title: Claude Code/);
    assert.match(settings.env.ANTHROPIC_CUSTOM_HEADERS, /x-openai-api-key: sk-openai-test/i);
    assert.equal(claudeFireworksKeyFrom({ env: settings.env }), "");
  });

  it("leaves the key line out of FireRouter's header block too", () => {
    const { settings } = buildFireworksSettings({}, { apiKey: KEY, keyHelper: true, firerouterHeaders: true, useApiKeySentinel: false });
    assert.ok(!JSON.stringify(settings).includes(KEY));
    const header = buildFireworksSettings({}, { apiKey: KEY, firerouterHeaders: true, useApiKeySentinel: false }).settings;
    assert.match(header.env.ANTHROPIC_CUSTOM_HEADERS, new RegExp(`X-Fireworks-Api-Key: ${KEY}`));
    assert.equal(header.env.ANTHROPIC_API_KEY, undefined, "header mode writes no blanks");
  });

  it("records the helper, switches back to the header on demand, and off restores byte-for-byte", async () => {
    await withTempHomeEnv("claude-key-helper-enable", async (home) => {
      const settingsPath = path.join(home, ".claude", "settings.json");
      const dataDir = path.join(home, ".nexus", "claude");
      await mkdir(path.dirname(settingsPath), { recursive: true });
      const original = "{\n    \"theme\": \"dark\",\n  \"env\": { \"FOO\": \"bar\" }\n}\n";
      await writeFile(settingsPath, original);

      await enableFireworksProvider({ settingsPath, dataDir, effectiveApiKey: KEY, keyHelperCommand: HELPER, useApiKeySentinel: false });
      const raw = await readFile(settingsPath, "utf8");
      assert.ok(!raw.includes(KEY), raw);
      const settings = JSON.parse(raw);
      assert.equal(settings.apiKeyHelper, HELPER);
      assert.equal(settings.env.FOO, "bar");
      const state = JSON.parse(await readFile(providerStatePath(dataDir), "utf8"));
      assert.equal(state.authMode, "apiKeyHelper");
      assert.equal(state.managedApiKeyHelper, HELPER);
      assert.equal(await claudeSettingsUseNexusKeyHelper({ settingsPath, dataDir }), true);

      // NEXUS_CLAUDE_KEY_HELPER=0 on a later `on`: back to the header, no stale helper.
      await enableFireworksProvider({ settingsPath, dataDir, effectiveApiKey: KEY, useApiKeySentinel: false });
      const header = JSON.parse(await readFile(settingsPath, "utf8"));
      assert.equal(header.apiKeyHelper, undefined);
      assert.equal(header.env.ANTHROPIC_API_KEY, undefined);
      assert.match(header.env.ANTHROPIC_CUSTOM_HEADERS, new RegExp(`X-Fireworks-Api-Key: ${KEY}`));
      assert.equal(await claudeSettingsUseNexusKeyHelper({ settingsPath, dataDir }), false);

      await enableFireworksProvider({ settingsPath, dataDir, effectiveApiKey: KEY, keyHelperCommand: HELPER, useApiKeySentinel: false });
      await disableFireworksProvider({ settingsPath, dataDir, wasEnabled: true });
      assert.equal(await readFile(settingsPath, "utf8"), original);
    });
  });

  it("off without a snapshot still drops the helper and the blank guards", async () => {
    await withTempHomeEnv("claude-key-helper-legacy-off", async (home) => {
      const settingsPath = path.join(home, ".claude", "settings.json");
      const dataDir = path.join(home, ".nexus", "claude");
      await enableFireworksProvider({ settingsPath, dataDir, effectiveApiKey: KEY, keyHelperCommand: HELPER, useApiKeySentinel: false });
      await writeFile(path.join(dataDir, "provider-backup.json"), "{}");
      await disableFireworksProvider({ settingsPath, dataDir, wasEnabled: true });
      const settings = JSON.parse(await readFile(settingsPath, "utf8"));
      assert.equal(settings.apiKeyHelper, undefined);
      assert.equal(Object.hasOwn(settings.env ?? {}, "ANTHROPIC_API_KEY"), false);
      assert.equal(Object.hasOwn(settings.env ?? {}, "ANTHROPIC_AUTH_TOKEN"), false);
    });
  });

  it("off without a backup removes blank credentials only next to Nexus's helper", () => {
    const env = { ANTHROPIC_BASE_URL: "https://example.com", ANTHROPIC_API_KEY: "", ANTHROPIC_AUTH_TOKEN: "" };
    assert.deepEqual(stripFireworksOwnedEnv(env).env, env, "the user's own blanks");
    assert.deepEqual(stripFireworksOwnedEnv(env, { blankGuards: true }).env, { ANTHROPIC_BASE_URL: "https://example.com" });
  });

  it("logout's key-copy check: none with the helper alone, a copy with any key left, skip what isn't routed", async () => {
    await withTempHomeEnv("claude-key-helper-copy", async (home) => {
      const settingsPath = path.join(home, ".claude", "settings.json");
      const dataDir = path.join(home, ".nexus", "claude");
      assert.equal(await claudeSettingsKeyCopy({ settingsPath, dataDir }), "unrouted", "no file");
      await enableFireworksProvider({ settingsPath, dataDir, effectiveApiKey: KEY, keyHelperCommand: HELPER, useApiKeySentinel: false });
      assert.equal(await claudeSettingsKeyCopy({ settingsPath, dataDir }), "none");
      const settings = JSON.parse(await readFile(settingsPath, "utf8"));
      settings.env.ANTHROPIC_CUSTOM_HEADERS += `\nX-Fireworks-Api-Key: ${KEY}`;
      await writeFile(settingsPath, JSON.stringify(settings));
      assert.equal(await claudeSettingsKeyCopy({ settingsPath, dataDir }), "copy", "a helper next to a baked key");
      await enableFireworksProvider({ settingsPath, dataDir, effectiveApiKey: KEY, useApiKeySentinel: false });
      assert.equal(await claudeSettingsKeyCopy({ settingsPath, dataDir }), "copy");
      await writeFile(settingsPath, JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://example.com" } }));
      assert.equal(await claudeSettingsKeyCopy({ settingsPath, dataDir }), "unrouted");
      await writeFile(settingsPath, "{ not json");
      assert.equal(await claudeSettingsKeyCopy({ settingsPath, dataDir }), "copy", "unreadable: it may still hold the key");
    });
  });

  it("the node finder clears Node's, the loader's and shell startup variables before Node starts", POSIX_ONLY, async () => {
    await withTempHomeEnv("claude-key-helper-node-options", async (dir) => {
      const probe = path.join(dir, "probe.mjs");
      const injected = path.join(dir, "injected.mjs");
      await writeFile(injected, "globalThis.injected = true;\n");
      const names = JSON.stringify(NODE_CODE_LOADING_ENV);
      await writeFile(probe, `process.stdout.write(globalThis.injected || ${names}.some((n) => n in process.env) ? 'injected' : 'clean');\n`);
      const command = claudeKeyHelperCommand(dir, { argv: (h, o) => nodeFinderArgv(process.execPath, [probe], { ...o, strict: true }), platform: process.platform });
      // The loader's own variables would act on /bin/sh too, so this passes
      // only the ones a shell ignores; the check is that none reach Node.
      const result = await runShell(command, { PATH: "/usr/bin:/bin", NODE_OPTIONS: `--import ${injected}`, NODE_PATH: dir, BASH_ENV: injected, ENV: injected, LD_AUDIT: "", DYLD_FRAMEWORK_PATH: dir, OPENSSL_CONF: path.join(dir, "openssl.cnf"), OPENSSL_MODULES: dir, OPENSSL_ENGINES: dir });
      assert.equal(result.code, 0, result.stderr);
      assert.equal(result.stdout, "clean");
    });
  });

  it("a provider-state path that is a named pipe doesn't block the helper checks", POSIX_ONLY, async () => {
    await withTempHomeEnv("claude-key-helper-fifo", async (home) => {
      const settingsPath = path.join(home, ".claude", "settings.json");
      const dataDir = path.join(home, ".nexus", "claude");
      await mkdir(path.dirname(settingsPath), { recursive: true });
      await mkdir(dataDir, { recursive: true });
      await writeFile(settingsPath, JSON.stringify({ apiKeyHelper: "/usr/local/bin/my-helper" }));
      if (spawnSync("mkfifo", [path.join(dataDir, "provider-state.json")]).status !== 0) return;
      assert.equal(await claudeSettingsUseNexusKeyHelper({ settingsPath, dataDir }), false);
      assert.equal(await claudeSettingsKeyCopy({ settingsPath, dataDir }), "unrouted");
    });
  });

  it("key sync has nothing to re-point and counts the helper as using the new key", async () => {
    await withTempHomeEnv("claude-key-helper-sync", async (home) => {
      const settingsPath = path.join(home, ".claude", "settings.json");
      const dataDir = path.join(home, ".nexus", "claude");
      await enableFireworksProvider({ settingsPath, dataDir, effectiveApiKey: KEY, keyHelperCommand: helperFor(home), useApiKeySentinel: false });
      await writeGlobalConfig(home, { harnesses: { claude: { enabled: true, provider: "fireworks" } } });
      const before = await readFile(settingsPath, "utf8");
      const { notes, unconfirmed } = await syncBakedKeys(home, ROTATED);
      assert.equal(await readFile(settingsPath, "utf8"), before);
      assert.deepEqual(notes, []);
      assert.ok(!unconfirmed.some(({ label }) => label === "Claude Code"), JSON.stringify(unconfirmed));
      assert.ok(!unconfirmed.some(({ label }) => label === "DeepSeek Harness"), JSON.stringify(unconfirmed));
    });
  });

  it("leaves an older nexus key export helper out of the script check, and reads its --home", async () => {
    assert.equal(claudeKeyHelperProblem("/home/u/.local/bin/nexus --home /home/u key export --stored-only"), "");
    assert.equal(claudeKeyHelperProblem("/home/u/.local/bin/nexus key export"), "");
    await withTempHomeEnv("claude-key-helper-legacy-home", async (home) => {
      const settingsPath = path.join(home, ".claude", "settings.json");
      const dataDir = path.join(home, ".nexus", "claude");
      await mkdir(path.dirname(settingsPath), { recursive: true });
      const legacy = (h) => `/usr/local/bin/nexus --home ${h} key export --stored-only`;
      const env = { ANTHROPIC_BASE_URL: "https://api.fireworks.ai/inference" };
      await writeFile(settingsPath, JSON.stringify({ apiKeyHelper: legacy(home), env }));
      assert.equal(await claudeSettingsUseNexusKeyHelper({ settingsPath, dataDir, home }), true);
      await writeFile(settingsPath, JSON.stringify({ apiKeyHelper: legacy(path.join(home, "other")), env }));
      assert.equal(await claudeSettingsUseNexusKeyHelper({ settingsPath, dataDir, home }), false, "another home");
    });
  });

  it("counts settings as reading the stored key only when routed, not outranked, and for this home", async () => {
    await withTempHomeEnv("claude-key-helper-reads-stored", async (home) => {
      const settingsPath = path.join(home, ".claude", "settings.json");
      const dataDir = path.join(home, ".nexus", "claude");
      const paths = { settingsPath, dataDir, home };
      const BASE = "https://api.fireworks.ai/inference";
      const write = (settings) => writeFile(settingsPath, JSON.stringify(settings));
      await mkdir(path.dirname(settingsPath), { recursive: true });
      await write({ apiKeyHelper: helperFor(home), env: { ANTHROPIC_BASE_URL: BASE } });
      assert.equal(await claudeSettingsUseNexusKeyHelper(paths), true);
      await write({ apiKeyHelper: helperFor(home), env: { ANTHROPIC_BASE_URL: "https://example.com" } });
      assert.equal(await claudeSettingsUseNexusKeyHelper(paths), false, "routed elsewhere");
      await write({ apiKeyHelper: helperFor(home), env: { ANTHROPIC_BASE_URL: BASE, ANTHROPIC_API_KEY: "sk-ant-api03-own" } });
      assert.equal(await claudeSettingsUseNexusKeyHelper(paths), false, "an Anthropic key outranks the helper");
      await write({ apiKeyHelper: helperFor(home), env: { ANTHROPIC_BASE_URL: BASE, ANTHROPIC_AUTH_TOKEN: "own-token" } });
      assert.equal(await claudeSettingsUseNexusKeyHelper(paths), false);
      await write({ apiKeyHelper: helperFor(path.join(home, "other-profile")), env: { ANTHROPIC_BASE_URL: BASE } });
      assert.equal(await claudeSettingsUseNexusKeyHelper(paths), false, "another home's key store");
      assert.equal(await claudeSettingsUseNexusKeyHelper({ settingsPath, dataDir }), true, "no home given: not compared");
    });
  });
});

describe("Claude key helper: key sync at a custom path", () => {
  it("counts a custom-path copy on the helper as current, and one with the header as not", async () => {
    await withTempHomeEnv("claude-key-helper-sync-custom", async (home) => {
      const settingsPath = path.join(home, "project", ".claude", "settings.json");
      await enableFireworksProvider({ settingsPath, dataDir: path.join(home, ".nexus", "claude"), effectiveApiKey: KEY, keyHelperCommand: helperFor(home), useApiKeySentinel: false });
      await writeGlobalConfig(home, { harnesses: { claude: { enabled: true, provider: "fireworks", customPaths: [{ settingsPath }] } } });
      const helper = await syncBakedKeys(home, ROTATED);
      assert.ok(!helper.unconfirmed.some(({ hint }) => hint.includes(settingsPath)), JSON.stringify(helper.unconfirmed));
      assert.ok(!helper.unconfirmed.some(({ label }) => label === "DeepSeek Harness"), JSON.stringify(helper.unconfirmed));
      await enableFireworksProvider({ settingsPath, dataDir: path.join(home, ".nexus", "claude"), effectiveApiKey: KEY, useApiKeySentinel: false });
      const header = await syncBakedKeys(home, ROTATED);
      assert.ok(header.notes.some((note) => note.includes(settingsPath)), "the header copy is re-pointed");
    });
  });
});

describe("Claude key helper: upgrade", () => {
  async function seed(home, settings, state = {}) {
    await mkdir(path.join(home, ".claude"), { recursive: true });
    await mkdir(path.join(home, ".nexus", "claude"), { recursive: true });
    await writeFile(path.join(home, ".claude", "settings.json"), JSON.stringify(settings));
    await writeFile(path.join(home, ".nexus", "claude", "provider-state.json"), JSON.stringify(state));
  }
  const BASE = "https://api.fireworks.ai/inference";

  it("moves a key in the header once the helper can be used", async () => {
    await withTempHomeEnv("claude-key-helper-upgrade", async (home) => {
      await seed(home, { env: { ANTHROPIC_BASE_URL: BASE, ANTHROPIC_CUSTOM_HEADERS: `X-Fireworks-Api-Key: ${KEY}` } }, { keyHelperOptIn: true });
      let seen = null;
      const plan = async (options) => {
        seen = options;
        return { command: HELPER, blocker: "" };
      };
      assert.equal(await claudeKeyHelperReonReason(home, { plan, command: () => HELPER }), CLAUDE_KEY_HELPER_NOTE);
      assert.equal(seen.effectiveKey, KEY);
      assert.deepEqual(seen.nativeAuth, { anthropicApiKey: "", anthropicAuthToken: "", nativeApiKeyHelper: null });
      assert.equal(seen.current, true, "the choice an earlier on saved");
      const blocked = async () => ({ command: "", blocker: "env-credential" });
      assert.equal(await claudeKeyHelperReonReason(home, { plan: blocked, command: () => HELPER }), "");
      await seed(home, { env: { ANTHROPIC_BASE_URL: BASE, ANTHROPIC_CUSTOM_HEADERS: `X-Fireworks-Api-Key: ${KEY}` } });
      const unasked = async () => { throw new Error("not consulted without an opt-in"); };
      assert.equal(await claudeKeyHelperReonReason(home, { plan: unasked, command: () => HELPER }), "");
    });
  });

  it("passes a user's own Anthropic key to the plan, which keeps the header", async () => {
    await withTempHomeEnv("claude-key-helper-upgrade-byok", async (home) => {
      await seed(home, { env: { ANTHROPIC_BASE_URL: BASE, ANTHROPIC_API_KEY: "sk-ant-api03-own", ANTHROPIC_CUSTOM_HEADERS: `X-Fireworks-Api-Key: ${KEY}` } }, { keyHelperOptIn: true });
      const reason = await claudeKeyHelperReonReason(home, {
        plan: (options) => planClaudeKeyHelper({ ...options, env: { NEXUS_CLAUDE_KEY_HELPER: "1" }, exportKey: async () => KEY, runHelper: async () => KEY }),
        command: () => HELPER,
      });
      assert.equal(reason, "");
    });
  });

  it("re-points a moved helper, leaves a current one and other routes alone", async () => {
    await withTempHomeEnv("claude-key-helper-upgrade-moved", async (home) => {
      const plan = async () => { throw new Error("not consulted"); };
      const CURRENT = `"${process.execPath}" /opt/nexus/bin/nexus-key-export.mjs --home /home/example key export --stored-only`;
      const deps = { plan, command: () => CURRENT, blocker: () => "" };
      const helperSettings = (helper) => seed(home, { apiKeyHelper: helper, env: { ANTHROPIC_BASE_URL: BASE } }, { managedApiKeyHelper: helper });
      await helperSettings(CURRENT);
      assert.equal(await claudeKeyHelperReonReason(home, deps), "");
      await helperSettings(CURRENT.replace(`"${process.execPath}"`, process.execPath));
      assert.equal(await claudeKeyHelperReonReason(home, deps), "", "another Node that exists is not a move");
      await helperSettings(CURRENT.replace("/opt/nexus", "/old/nexus"));
      assert.equal(await claudeKeyHelperReonReason(home, deps), CLAUDE_KEY_HELPER_MOVED_NOTE);
      await helperSettings(HELPER.replace("/usr/local/bin/node", "/nonexistent/node"));
      assert.equal(await claudeKeyHelperReonReason(home, { ...deps, command: () => HELPER.replace("/usr/local/bin/node", "/nonexistent/node") }), CLAUDE_KEY_HELPER_MOVED_NOTE, "a Node that is gone");
      await seed(home, { env: { ANTHROPIC_CUSTOM_HEADERS: `X-Fireworks-Api-Key: ${KEY}` } });
      assert.equal(await claudeKeyHelperReonReason(home, deps), "", "not routed through Fireworks");
    });
  });

  it("repairs a helper setup whose helper was removed or replaced by the user's own", async () => {
    await withTempHomeEnv("claude-key-helper-upgrade-removed", async (home) => {
      const deps = { plan: async () => { throw new Error("not consulted"); }, command: () => HELPER, blocker: () => "" };
      const state = { authMode: "apiKeyHelper", managedApiKeyHelper: HELPER, keyHelperOptIn: true };
      await seed(home, { env: { ANTHROPIC_BASE_URL: BASE } }, state);
      assert.equal(await claudeKeyHelperReonReason(home, deps), CLAUDE_KEY_HELPER_MOVED_NOTE, "removed: set up again");
      await seed(home, { env: { ANTHROPIC_BASE_URL: BASE } }, { ...state, keyHelperOptIn: false });
      assert.equal(await claudeKeyHelperReonReason(home, deps), CLAUDE_KEY_HELPER_REVERTED_NOTE, "removed, opted out: the header");
      await seed(home, { apiKeyHelper: "vault read -field=key secret/anthropic", env: { ANTHROPIC_BASE_URL: BASE } }, state);
      assert.equal(await claudeKeyHelperReonReason(home, deps), CLAUDE_KEY_HELPER_REVERTED_NOTE, "the user's own: the key goes back in the header");
      await seed(home, { env: { ANTHROPIC_BASE_URL: BASE, ANTHROPIC_CUSTOM_HEADERS: `X-Fireworks-Api-Key: ${KEY}` } }, { authMode: "customHeader" });
      assert.equal(await claudeKeyHelperReonReason(home, deps), "", "a header setup is left alone");
    });
  });

  it("moves the key back to the header when opted out or another credential appears, and only then", async () => {
    await withTempHomeEnv("claude-key-helper-upgrade-revert", async (home) => {
      const CURRENT = `"${process.execPath}" /opt/nexus/bin/nexus-key-export.mjs --home /home/example key export --stored-only`;
      await seed(home, { apiKeyHelper: CURRENT, env: { ANTHROPIC_BASE_URL: BASE } }, { managedApiKeyHelper: CURRENT });
      const reason = (env) => claudeKeyHelperReonReason(home, {
        command: () => CURRENT,
        blocker: (options) => claudeKeyHelperBlocker({ ...options, env }),
      });
      assert.equal(await reason({}), "", "no opt-in variable at upgrade time: the helper stays");
      assert.equal(await reason({ NEXUS_CLAUDE_KEY_HELPER: "0" }), CLAUDE_KEY_HELPER_REVERTED_NOTE);
      assert.equal(await reason({ ANTHROPIC_API_KEY: "sk-ant-api03-exported" }), CLAUDE_KEY_HELPER_REVERTED_NOTE);
      // Signed in to claude.ai since: the helper would take over that sign-in.
      await writeFile(path.join(home, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: "a" } }));
      assert.equal(await reason({}), CLAUDE_KEY_HELPER_REVERTED_NOTE);
      // ...unless the user chose the helper over the sign-in.
      await seed(home, { apiKeyHelper: CURRENT, env: { ANTHROPIC_BASE_URL: BASE } }, { managedApiKeyHelper: CURRENT, keyHelperOverSignIn: true });
      assert.equal(await reason({}), "");
      await seed(home, { apiKeyHelper: CURRENT, env: { ANTHROPIC_BASE_URL: BASE } }, { managedApiKeyHelper: CURRENT });
      await writeFile(path.join(home, ".claude.json"), "{}");
      // A key left in the header next to the helper is moved out.
      await seed(home, { apiKeyHelper: CURRENT, env: { ANTHROPIC_BASE_URL: BASE, ANTHROPIC_CUSTOM_HEADERS: `X-Fireworks-Api-Key: ${KEY}` } }, { managedApiKeyHelper: CURRENT });
      assert.equal(await reason({}), CLAUDE_KEY_HELPER_NOTE);
      // A credential added to the settings next to the helper outranks it too.
      await seed(home, { apiKeyHelper: CURRENT, env: { ANTHROPIC_BASE_URL: BASE, ANTHROPIC_API_KEY: "sk-ant-api03-added" } }, { managedApiKeyHelper: CURRENT });
      assert.equal(await reason({}), CLAUDE_KEY_HELPER_REVERTED_NOTE);
      await seed(home, { apiKeyHelper: CURRENT, env: { ANTHROPIC_BASE_URL: BASE, CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-example" } }, { managedApiKeyHelper: CURRENT });
      assert.equal(await reason({}), CLAUDE_KEY_HELPER_REVERTED_NOTE);
    });
  });

  it("re-points the direct form an earlier build wrote through the node finder, and never flips on the Node alone", async () => {
    await withTempHomeEnv("claude-key-helper-upgrade-finder", async (home) => {
      const plan = async () => { throw new Error("not consulted"); };
      const finder = (node) => claudeKeyHelperCommand("/home/example", {
        argv: (h, options) => keyExportArgv(h, { ...options, execPath: node }),
        platform: "linux",
      });
      const current = finder(process.execPath);
      const deps = { plan, command: () => current, blocker: () => "" };
      const helperSettings = (helper) => seed(home, { apiKeyHelper: helper, env: { ANTHROPIC_BASE_URL: BASE } }, { managedApiKeyHelper: helper });
      await helperSettings(current);
      assert.equal(await claudeKeyHelperReonReason(home, deps), "");
      await helperSettings(finder("/home/example/.nvm/versions/node/v22.0.0/bin/node"));
      assert.equal(await claudeKeyHelperReonReason(home, deps), CLAUDE_KEY_HELPER_MOVED_NOTE,
        "a removed Node is re-pointed: the Ultra-fast mod runs the recorded Node itself");
      // A finder script an earlier Nexus wrote: same marker line, other body.
      const older = claudeKeyHelperCommand("/home/example", {
        argv: (h, options) => {
          const { command, args } = keyExportArgv(h, { ...options, execPath: process.execPath });
          return { command, args: [args[0], `${NODE_FINDER_MARKER}.\n[ -x "$0" ] && exec "$0" "$@"\nexit 127`, ...args.slice(2)] };
        },
        platform: "linux",
      });
      assert.equal(claudeKeyHelperParts(older).finder, true);
      assert.deepEqual(claudeKeyHelperParts(older).entry, claudeKeyHelperParts(current).entry);
      await helperSettings(older);
      assert.equal(await claudeKeyHelperReonReason(home, deps), CLAUDE_KEY_HELPER_MOVED_NOTE, "an out-of-date finder script");
      const direct = claudeKeyHelperCommand("/home/example", {
        argv: (h) => { const { args } = keyExportArgv(h, { platform: "win32" }); return { command: process.execPath, args }; },
        platform: "linux",
      });
      await helperSettings(direct);
      assert.equal(await claudeKeyHelperReonReason(home, deps), CLAUDE_KEY_HELPER_MOVED_NOTE, "the old direct form");
    });
  });

  it("reads a helper's Node and entry arguments back, in either form", () => {
    assert.deepEqual(claudeKeyHelperParts(HELPER), {
      finder: false,
      script: "",
      node: "/usr/local/bin/node",
      entry: ["/opt/nexus/bin/nexus-key-export.mjs", "--home", "/home/example", "key", "export", "--stored-only"],
    });
    assert.deepEqual(claudeKeyHelperParts("\"C:\\Program Files\\node.exe\" \"C:\\n x\\e.mjs\" key"), {
      finder: false, script: "", node: "C:\\Program Files\\node.exe", entry: ["C:\\n x\\e.mjs", "key"],
    });
    const finder = claudeKeyHelperCommand("/Users/it's me", { argv: (h, o) => keyExportArgv(h, { ...o, execPath: "/a b/node", strict: true }), platform: "darwin" });
    const parts = claudeKeyHelperParts(finder);
    assert.equal(parts.finder, true);
    assert.equal(parts.script, NODE_FINDER_STRICT_SCRIPT);
    assert.equal(parts.node, "/a b/node");
    assert.deepEqual(parts.entry.slice(1), ["--home", "/Users/it's me", "key", "export", "--stored-only"]);
    assert.equal(claudeKeyHelperParts(""), null);
    assert.equal(claudeKeyHelperParts("'unclosed"), null);
  });

  it("says when the helper can't run: shell, script or every Node gone", () => {
    const finder = claudeKeyHelperCommand("/home/example", { argv: (h, o) => keyExportArgv(h, { ...o, execPath: "/gone/node" }), platform: "linux" });
    const ok = { isExecutable: () => true, exists: () => true, hasNode: () => true };
    assert.equal(claudeKeyHelperProblem(finder, ok), "");
    assert.match(claudeKeyHelperProblem(finder, { ...ok, hasNode: () => false }), /no Node\.js is installed to run it\. Run `nexus claude on`/);
    assert.match(claudeKeyHelperProblem(finder, { ...ok, exists: () => false }), /the Nexus script it runs .* is gone/);
    assert.match(claudeKeyHelperProblem(finder, { ...ok, isExecutable: () => false }), /\/bin\/sh is missing/);
    assert.match(claudeKeyHelperProblem(HELPER, { ...ok, isExecutable: () => false }), /the Node it runs \(\/usr\/local\/bin\/node\) is gone/);

    const nodejsFinder = claudeKeyHelperCommand("/home/example", {
      argv: (h) => keyExportArgv(h, { execPath: "/usr/bin/nodejs", platform: "linux" }),
      platform: "linux",
    });
    assert.equal(isNexusApiKeyHelper(nodejsFinder), true);
    assert.equal(claudeKeyHelperProblem(nodejsFinder, ok), "");
    assert.match(claudeKeyHelperProblem(nodejsFinder, { ...ok, hasNode: () => false }), /no Node\.js is installed to run it/);
    const directNodejs = "/usr/bin/nodejs /opt/nexus/bin/nexus-key-export.mjs --home /home/example key export --stored-only";
    assert.equal(isNexusApiKeyHelper(directNodejs), true);
    assert.match(claudeKeyHelperProblem(directNodejs, { ...ok, isExecutable: () => false }), /the Node it runs \(\/usr\/bin\/nodejs\) is gone/);

    const escapedScript = '"/usr/bin/node" "/tmp/\u001b[2J\u001b]52;c;ZGF0YQ==\u0007/bad\nline/nexus-key-export.mjs" --home /tmp key export --stored-only';
    const scriptMsg = claudeKeyHelperProblem(escapedScript, { ...ok, exists: () => false });
    assert.match(scriptMsg, /the Nexus script it runs \(.*nexus-key-export\.mjs\) is gone/);
    assert.ok(!/[\u001b\u0007\n]/.test(scriptMsg), JSON.stringify(scriptMsg));

    const escapedNode = '"/tmp/\u001b[31m\u001b]52;c;ZGF0YQ==\u0007/bad\nline/node" "/opt/nexus/bin/nexus-key-export.mjs" --home /tmp key export --stored-only';
    const nodeMsg = claudeKeyHelperProblem(escapedNode, { ...ok, isExecutable: () => false });
    assert.match(nodeMsg, /the Node it runs \(.*node\) is gone/);
    assert.ok(!/[\u001b\u0007\n]/.test(nodeMsg), JSON.stringify(nodeMsg));
  });

  it("says what the re-on ended up as, and never throws", async () => {
    await withTempHomeEnv("claude-key-helper-reapply", async (home) => {
      await writeGlobalConfig(home, { harnesses: { claude: { enabled: true, provider: "fireworks" } } });
      const reason = async () => CLAUDE_KEY_HELPER_NOTE;
      const settingsPath = path.join(home, ".claude", "settings.json");
      const dataDir = path.join(home, ".nexus", "claude");
      const ran = [];
      const toHelper = async (route, ctx) => {
        ran.push([route, ctx.quiet]);
        await enableFireworksProvider({ settingsPath, dataDir, effectiveApiKey: KEY, keyHelperCommand: HELPER, useApiKeySentinel: false });
      };
      assert.deepEqual(await reapplyClaudeKeyHelperOnUpgrade(home, { run: toHelper, reason }), [CLAUDE_KEY_HELPER_NOTE]);
      assert.equal(ran.length, 1);
      assert.equal(ran[0][1], true, "quiet re-on");
      const toHeader = async () => enableFireworksProvider({ settingsPath, dataDir, effectiveApiKey: KEY, useApiKeySentinel: false });
      assert.deepEqual(await reapplyClaudeKeyHelperOnUpgrade(home, { run: toHeader, reason }), [CLAUDE_KEY_HELPER_FALLBACK_NOTE], "the helper didn't verify this time");
      const moved = async () => CLAUDE_KEY_HELPER_MOVED_NOTE;
      assert.deepEqual(await reapplyClaudeKeyHelperOnUpgrade(home, { run: toHeader, reason: moved }), [CLAUDE_KEY_HELPER_FALLBACK_NOTE]);
      const reverted = async () => CLAUDE_KEY_HELPER_REVERTED_NOTE;
      assert.deepEqual(await reapplyClaudeKeyHelperOnUpgrade(home, { run: toHeader, reason: reverted }), [CLAUDE_KEY_HELPER_REVERTED_NOTE]);
      assert.deepEqual(await reapplyClaudeKeyHelperOnUpgrade(home, { run: toHelper, reason: reverted }), [CLAUDE_KEY_HELPER_KEY_REMOVED_NOTE], "on removed the added key and kept the helper");
      const failing = async () => { throw new Error("offline"); };
      assert.deepEqual(await reapplyClaudeKeyHelperOnUpgrade(home, { run: failing, reason }), [CLAUDE_KEY_HELPER_FAILURE]);
      assert.deepEqual(await reapplyClaudeKeyHelperOnUpgrade(home, { run: failing, reason: async () => "" }), []);
    });
  });
});

describe("Claude key helper: CLI", () => {
  const OPT_IN = { NEXUS_CLAUDE_KEY_HELPER: "1" };
  const env = (home, extra = {}) => ({
    HOME: home,
    FIREWORKS_API_KEY: "",
    ANTHROPIC_API_KEY: "",
    ANTHROPIC_AUTH_TOKEN: "",
    CLAUDE_CODE_OAUTH_TOKEN: "",
    ...extra,
  });

  it("claude on keeps the header by default and says how to opt in", async () => {
    await withTempHomeEnv("claude-key-helper-cli-default", async (home) => {
      assert.equal((await runFireconnect(["login", "--api-key", KEY], env(home))).code, 0);
      const on = await runFireconnect(["claude", "on"], env(home));
      assert.equal(on.code, 0, on.stderr);
      assert.match(on.stdout, /NEXUS_CLAUDE_KEY_HELPER=1 nexus claude on/);
      const settings = JSON.parse(await readFile(path.join(home, ".claude", "settings.json"), "utf8"));
      assert.equal(settings.apiKeyHelper, undefined);
      assert.equal(settings.env.ANTHROPIC_API_KEY, undefined);
      assert.match(settings.env.ANTHROPIC_CUSTOM_HEADERS, new RegExp(`X-Fireworks-Api-Key: ${KEY}`));
      const help = await runFireconnect(["claude", "help"], env(home));
      assert.match(help.stdout, /NEXUS_CLAUDE_KEY_HELPER=1/);
    });
  });

  it("NEXUS_CLAUDE_KEY_HELPER=1 claude on leaves the key out of settings.json; the helper prints it in a stripped shell", POSIX_ONLY, async () => {
    await withTempHomeEnv("claude-key-helper-cli", async (home) => {
      const settingsPath = path.join(home, ".claude", "settings.json");
      await mkdir(path.dirname(settingsPath), { recursive: true });
      const original = `${JSON.stringify({ theme: "dark" }, null, 2)}\n`;
      await writeFile(settingsPath, original);
      assert.equal((await runFireconnect(["login", "--api-key", KEY], env(home))).code, 0);
      const on = await runFireconnect(["claude", "on"], env(home, OPT_IN));
      assert.equal(on.code, 0, on.stderr);
      assert.doesNotMatch(on.stdout, /NEXUS_CLAUDE_KEY_HELPER/);
      const raw = await readFile(settingsPath, "utf8");
      const settings = JSON.parse(raw);
      assertClaudeKeyHelper(settings, KEY);

      // What Claude Code runs: the command string through a shell, with no
      // node on PATH and none of this process's environment.
      const exported = await runShell(settings.apiKeyHelper, { ...TEST_SECRET_STORE_ENV, PATH: "/usr/bin:/bin" });
      assert.equal(exported.code, 0, exported.stderr);
      assert.equal(exported.stdout, KEY);

      const status = JSON.parse((await runFireconnect(["claude", "status", "--json"], env(home))).stdout);
      assert.equal(status.hasAuthToken, true);
      assert.equal(await getHarness("claude").keyInUse({ home, json: false }), LIVE_KEY);

      // A later on without the variable (an upgrade, `nexus auto`) keeps it.
      assert.equal((await runFireconnect(["claude", "on"], env(home))).code, 0);
      assertClaudeKeyHelper(JSON.parse(await readFile(settingsPath, "utf8")), KEY);

      const off = await runFireconnect(["claude", "off"], env(home));
      assert.equal(off.code, 0, off.stderr);
      assert.equal(await readFile(settingsPath, "utf8"), original);
    });
  });

  it("NEXUS_CLAUDE_KEY_HELPER=0 puts the key back in the header", async () => {
    await withTempHomeEnv("claude-key-helper-cli-optout", async (home) => {
      assert.equal((await runFireconnect(["login", "--api-key", KEY], env(home))).code, 0);
      assert.equal((await runFireconnect(["claude", "on"], env(home, OPT_IN))).code, 0);
      const out = await runFireconnect(["claude", "on"], env(home, { NEXUS_CLAUDE_KEY_HELPER: "0" }));
      assert.equal(out.code, 0, out.stderr);
      assert.doesNotMatch(out.stdout, /NEXUS_CLAUDE_KEY_HELPER/);
      const settings = JSON.parse(await readFile(path.join(home, ".claude", "settings.json"), "utf8"));
      assert.equal(settings.apiKeyHelper, undefined);
      assert.equal(settings.env.ANTHROPIC_API_KEY, undefined);
      assert.match(settings.env.ANTHROPIC_CUSTOM_HEADERS, new RegExp(`X-Fireworks-Api-Key: ${KEY}`));
    });
  });

  for (const [label, extra] of [
    ["an exported ANTHROPIC_API_KEY", { ANTHROPIC_API_KEY: "sk-ant-api03-exported" }],
  ]) {
    it(`opted in, ${label} keeps today's header and says why`, async () => {
      await withTempHomeEnv("claude-key-helper-cli-header", async (home) => {
        assert.equal((await runFireconnect(["login", "--api-key", KEY], env(home))).code, 0);
        const on = await runFireconnect(["claude", "on"], env(home, { ...OPT_IN, ...extra }));
        assert.equal(on.code, 0, on.stderr);
        assert.match(on.stdout, /Kept the Fireworks key/);
        const settings = JSON.parse(await readFile(path.join(home, ".claude", "settings.json"), "utf8"));
        assert.equal(settings.apiKeyHelper, undefined);
        assert.equal(settings.env.ANTHROPIC_API_KEY, undefined);
        assert.match(settings.env.ANTHROPIC_CUSTOM_HEADERS, new RegExp(`X-Fireworks-Api-Key: ${KEY}`));
      });
    });
  }

  it("a run a credential stopped keeps the choice: the next plain on uses the helper again", async () => {
    await withTempHomeEnv("claude-key-helper-cli-sticky", async (home) => {
      const settingsPath = path.join(home, ".claude", "settings.json");
      assert.equal((await runFireconnect(["login", "--api-key", KEY], env(home))).code, 0);
      assert.equal((await runFireconnect(["claude", "on"], env(home, OPT_IN))).code, 0);
      const blocked = await runFireconnect(["claude", "on"], env(home, { ANTHROPIC_API_KEY: "sk-ant-api03-exported" }));
      assert.equal(blocked.code, 0, blocked.stderr);
      assert.match(blocked.stdout, /Kept the Fireworks key/);
      assert.match(JSON.parse(await readFile(settingsPath, "utf8")).env.ANTHROPIC_CUSTOM_HEADERS, /X-Fireworks-Api-Key/);
      const again = await runFireconnect(["claude", "on"], env(home));
      assert.equal(again.code, 0, again.stderr);
      assertClaudeKeyHelper(JSON.parse(await readFile(settingsPath, "utf8")), KEY);
    });
  });

  it("opted in while signed in to claude.ai keeps the header and says why", async () => {
    await withTempHomeEnv("claude-key-helper-cli-claude-login", async (home) => {
      await writeFile(path.join(home, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: "00000000-0000-0000-0000-000000000000" } }));
      assert.equal((await runFireconnect(["login", "--api-key", KEY], env(home))).code, 0);
      const on = await runFireconnect(["claude", "on"], env(home, OPT_IN));
      assert.equal(on.code, 0, on.stderr);
      assert.match(on.stdout, /signed in to claude\.ai/);
      const settings = JSON.parse(await readFile(path.join(home, ".claude", "settings.json"), "utf8"));
      assert.equal(settings.apiKeyHelper, undefined);
      assert.equal(settings.env.ANTHROPIC_API_KEY, undefined);
      assert.match(settings.env.ANTHROPIC_CUSTOM_HEADERS, new RegExp(`X-Fireworks-Api-Key: ${KEY}`));
    });
  });

  it("=always uses the helper while signed in to claude.ai, warns, and later runs keep it", POSIX_ONLY, async () => {
    await withTempHomeEnv("claude-key-helper-cli-always", async (home) => {
      const settingsPath = path.join(home, ".claude", "settings.json");
      await writeFile(path.join(home, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: "00000000-0000-0000-0000-000000000000" } }));
      assert.equal((await runFireconnect(["login", "--api-key", KEY], env(home))).code, 0);
      const on = await runFireconnect(["claude", "on"], env(home, { NEXUS_CLAUDE_KEY_HELPER: "always" }));
      assert.equal(on.code, 0, on.stderr);
      assert.match(on.stdout, /turns off claude\.ai connectors/);
      assertClaudeKeyHelper(JSON.parse(await readFile(settingsPath, "utf8")), KEY);
      const again = await runFireconnect(["claude", "on"], env(home));
      assert.equal(again.code, 0, again.stderr);
      assertClaudeKeyHelper(JSON.parse(await readFile(settingsPath, "utf8")), KEY);
      const back = await runFireconnect(["claude", "on"], env(home, OPT_IN));
      assert.equal(back.code, 0, back.stderr);
      assert.match(JSON.parse(await readFile(settingsPath, "utf8")).env.ANTHROPIC_CUSTOM_HEADERS, /X-Fireworks-Api-Key/, "=1 keeps the header while signed in");
    });
  });

  it("status warns when the helper's script is gone, and not when it works", async () => {
    await withTempHomeEnv("claude-key-helper-cli-status", async (home) => {
      const settingsPath = path.join(home, ".claude", "settings.json");
      assert.equal((await runFireconnect(["login", "--api-key", KEY], env(home))).code, 0);
      assert.equal((await runFireconnect(["claude", "on"], env(home, OPT_IN))).code, 0);
      const healthy = JSON.parse((await runFireconnect(["claude", "status", "--json"], env(home))).stdout);
      assert.equal(healthy.keyFetchProblem, "");
      assert.equal(await getHarness("claude").keyFetchProblem({ home, json: false }), "");
      const settings = JSON.parse(await readFile(settingsPath, "utf8"));
      settings.apiKeyHelper = settings.apiKeyHelper.replace(/\S*nexus-key-export\.mjs/u, path.join(home, "gone", "nexus-key-export.mjs"));
      await writeFile(settingsPath, JSON.stringify(settings));
      assert.match(await getHarness("claude").keyFetchProblem({ home, json: false }), /the Nexus script it runs .* is gone/);
      const status = JSON.parse((await runFireconnect(["claude", "status", "--json"], env(home))).stdout);
      assert.match(status.keyFetchProblem, /Run `nexus claude on` to repair it/);
      const global = JSON.parse((await runFireconnect(["status", "--json"], env(home))).stdout);
      assert.match(global.perHarness.find((h) => h.id === "claude").keyFetchProblem, /is gone/);
    });
  });

  it("status says Claude Code has no key once the key store is empty", async () => {
    await withTempHomeEnv("claude-key-helper-cli-status-logout", async (home) => {
      assert.equal((await runFireconnect(["login", "--api-key", KEY], env(home))).code, 0);
      assert.equal((await runFireconnect(["claude", "on"], env(home, OPT_IN))).code, 0);
      const healthy = JSON.parse((await runFireconnect(["claude", "status", "--json"], env(home))).stdout);
      assert.equal(healthy.hasAuthToken, true);
      assert.equal((await runFireconnect(["logout"], env(home))).code, 0);
      const status = JSON.parse((await runFireconnect(["claude", "status", "--json"], env(home))).stdout);
      assert.equal(status.hasAuthToken, false);
      assert.match(status.keyFetchProblem, /key store holds no Fireworks key/);
      // A reference to FIREWORKS_API_KEY isn't a key the export reads.
      const configPath = path.join(home, ".nexus", "config.json");
      const config = JSON.parse(await readFile(configPath, "utf8"));
      await writeFile(configPath, JSON.stringify({ ...config, apiKey: FIREWORKS_API_KEY_ENV_REF }));
      const envRef = JSON.parse((await runFireconnect(["claude", "status", "--json"], env(home))).stdout);
      assert.equal(envRef.hasAuthToken, false);
      assert.match(envRef.keyFetchProblem, /key store holds no Fireworks key/);
      // An unreadable config says nothing either way.
      await writeFile(configPath, "{ not json");
      const broken = await runFireconnect(["claude", "status", "--json"], env(home));
      assert.equal(broken.code, 0, broken.stderr);
      assert.doesNotMatch(JSON.parse(broken.stdout).keyFetchProblem ?? "", /key store holds no Fireworks key/);
    });
  });

  it("opting in leaves a helper the user added after the first on, with the key in the header", async () => {
    await withTempHomeEnv("claude-key-helper-cli-live-own", async (home) => {
      const settingsPath = path.join(home, ".claude", "settings.json");
      assert.equal((await runFireconnect(["login", "--api-key", KEY], env(home))).code, 0);
      assert.equal((await runFireconnect(["claude", "on"], env(home))).code, 0);
      const settings = JSON.parse(await readFile(settingsPath, "utf8"));
      settings.apiKeyHelper = "vault read -field=key secret/anthropic";
      await writeFile(settingsPath, JSON.stringify(settings));
      const on = await runFireconnect(["claude", "on"], env(home, OPT_IN));
      assert.equal(on.code, 0, on.stderr);
      const after = JSON.parse(await readFile(settingsPath, "utf8"));
      assert.equal(after.apiKeyHelper, "vault read -field=key secret/anthropic");
      assert.match(after.env.ANTHROPIC_CUSTOM_HEADERS, new RegExp(`X-Fireworks-Api-Key: ${KEY}`));
    });
  });

  it("opted in, a user's own apiKeyHelper is kept, with the key in the header as before", async () => {
    await withTempHomeEnv("claude-key-helper-cli-own", async (home) => {
      const settingsPath = path.join(home, ".claude", "settings.json");
      await mkdir(path.dirname(settingsPath), { recursive: true });
      await writeFile(settingsPath, JSON.stringify({ apiKeyHelper: "/usr/local/bin/my-anthropic-key" }));
      assert.equal((await runFireconnect(["login", "--api-key", KEY], env(home))).code, 0);
      const on = await runFireconnect(["claude", "on"], env(home, OPT_IN));
      assert.equal(on.code, 0, on.stderr);
      const settings = JSON.parse(await readFile(settingsPath, "utf8"));
      assert.equal(settings.apiKeyHelper, "/usr/local/bin/my-anthropic-key");
      assert.match(settings.env.ANTHROPIC_CUSTOM_HEADERS, new RegExp(`X-Fireworks-Api-Key: ${KEY}`));
    });
  });
});
