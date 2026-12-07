import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, copyFile, mkdir, readFile, realpath, stat, symlink, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { readGlobalConfig, recordHarnessCustomPath } from "../../../lib/config/global-config.mjs";
import { HARNESS } from "../../../lib/harness/id.mjs";
import {
  codexConfigPath,
  codexDataDir,
  disableCodexFireworks,
  enableCodexFireworks,
} from "../../../lib/harnesses/codex/core.mjs";
import { codexKeyExportLine } from "../../../lib/harnesses/codex/key-export.mjs";
import { tomlString } from "../../../lib/harnesses/codex/toml.mjs";
import { keyExportArgv } from "../../../lib/cli/path.mjs";
import { nodeFinderArgv } from "../../../lib/system/node-finder.mjs";
import {
  CODEX_RATE_HOOK_ENABLED_NOTE,
  CODEX_RATE_HOOK_ENV,
  codexHooksBackupPath,
  codexHooksPathFor,
  codexRateHookCommand,
  executeCodexRateHook,
  hasNexusCodexRateHook,
  installCodexRateHook,
  installCodexRateHookWithStatus,
  isNexusCodexRateHookCommand,
  parseCodexRatePrompt,
  removeCodexRateHook,
  removeCustomCodexRateHooks,
  resolveCodexRateHookOptIn,
  stripCodexRateHook,
  withCodexRateHook,
} from "../../../lib/harnesses/codex/rate-hook.mjs";
import {
  migrateCodexRateHookOptInOnUpgrade,
  migrateCodexRateHookPathOnUpgrade,
} from "../../../lib/harnesses/codex/upgrade-migrations.mjs";
import { mintedKeyStatePath } from "../../../lib/keys/mint-api-key.mjs";
import { resolveRateAccountId } from "../../../lib/ratings/hook-auth.mjs";
import { MAX_SIGNALS_RESPONSE_BYTES, submitRatingSignal } from "../../../lib/ratings/rate-core.mjs";
import { CAN_SYMLINK, isolatedProfileEnv, runCli, seedKeychainConfig, withTempHome, withTempHomeEnv } from "../../helpers.mjs";

const BIN_PATH = fileURLToPath(new URL("../../../bin/codex-rate-hook.mjs", import.meta.url));
const RATE_PROMPT_PATH = fileURLToPath(new URL("../../../lib/harnesses/codex/rate-prompt.mjs", import.meta.url));
const KEY_EXPORT_BIN_PATH = fileURLToPath(new URL("../../../bin/nexus-key-export.mjs", import.meta.url));
const HOOK_AUTH_URL = new URL("../../../lib/ratings/hook-auth.mjs", import.meta.url).href;
const SECRET_STORE_URL = new URL("../../../lib/keys/secret-store.mjs", import.meta.url).href;
const BUILTIN_FILE_STORE_URL = new URL("../../../lib/keys/builtin-file-secret-store.mjs", import.meta.url).href;
const PLAINTEXT_STORE_URL = new URL("../../../lib/keys/plaintext-secret-store.mjs", import.meta.url).href;
const CODEX_RATE_HOOK_URL = new URL("../../../lib/harnesses/codex/rate-hook.mjs", import.meta.url).href;

function routedCodexConfigToml(apiKey = "fw_codex_cfg_key_1234", { envKeyOnly = false } = {}) {
  const lines = [
    'model_provider = "fireworks-ai"',
    'model = "nexus/auto"',
    "",
    "[model_providers.fireworks-ai]",
    'name = "Fireworks AI"',
    'base_url = "https://api.fireworks.ai/inference/v1"',
  ];
  if (envKeyOnly) {
    lines.push('env_key = "FIREWORKS_API_KEY"');
  } else {
    lines.push("requires_openai_auth = true");
    lines.push(`http_headers = { "X-Fireworks-Api-Key" = "${apiKey}" }`);
  }
  lines.push("");
  return lines.join("\n");
}

function runCodexRateBin(stdinText, { home, args = [], env = {}, readySignal = false } = {}) {
  assert.ok(home, "runCodexRateBin requires an isolated temp home");
  const baseEnv = {
    ...process.env,
    ...isolatedProfileEnv(home),
    HOME: home,
    USERPROFILE: home,
    NEXUS_TEST: "1",
    ...env,
  };
  const readyPreload = readySignal
    ? `data:text/javascript,${encodeURIComponent(
      `const origOn = process.stdin.on.bind(process.stdin);
       let sent = false;
       process.stdin.on = (ev, fn) => {
         const res = origOn(ev, fn);
         if (!sent && ev === "end") {
           sent = true;
           process.send?.("stdin-armed");
         }
         return res;
       };`,
    )}`
    : "";
  const nodeArgs = readyPreload ? ["--import", readyPreload, BIN_PATH, ...args] : [BIN_PATH, ...args];
  const stdio = readySignal ? ["pipe", "pipe", "pipe", "ipc"] : ["pipe", "pipe", "pipe"];
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, nodeArgs, {
      env: baseEnv,
      stdio,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    if (readySignal) {
      let armed = false;
      const onMessage = (msg) => {
        if (armed || msg !== "stdin-armed") return;
        armed = true;
        child.off("message", onMessage);
        stdinText(child.stdin, child);
      };
      child.on("message", onMessage);
    } else if (typeof stdinText === "function") {
      stdinText(child.stdin, child);
    } else {
      child.stdin.end(stdinText);
    }
  });
}

describe("codex stateless /rate hook", () => {
  it("manages hooks.json idempotently while preserving sibling user hooks and skipping external rate hooks", () => {
    const cmd = codexRateHookCommand();
    const sibling = { hooks: [{ type: "command", command: "echo user-hook", timeout: 3 }] };
    const first = withCodexRateHook({ hooks: { UserPromptSubmit: [sibling], Stop: [{ hooks: [{ type: "command", command: "echo stop" }] }] } }, { command: cmd });
    assert.equal(hasNexusCodexRateHook(first), true);
    assert.equal(first.hooks.UserPromptSubmit.length, 2);
    assert.deepEqual(first.hooks.UserPromptSubmit[0], sibling);
    assert.equal(withCodexRateHook(first, { command: cmd }), first, "idempotent on second call");

    const stripped = stripCodexRateHook(first);
    assert.equal(stripped.changed, true);
    assert.equal(stripped.isEmpty, false);
    assert.deepEqual(stripped.hooksDoc.hooks.UserPromptSubmit, [sibling]);

    const onlyNexus = withCodexRateHook({}, { command: cmd });
    const cleared = stripCodexRateHook(onlyNexus);
    assert.equal(cleared.changed, true);
    assert.equal(cleared.isEmpty, true);

    const external = { hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: "node /custom/codex-rate-hook.mjs" }] }] } };
    assert.equal(hasNexusCodexRateHook(withCodexRateHook(external, { command: cmd })), false);
  });

  it("treats external bin/codex-rate-hook.mjs and third-party setup-cli commands as user-owned across install, remove, strip, and upgrade", async () => {
    const externalCmd = "node /usr/local/bin/codex-rate-hook.mjs --team example";
    const thirdPartySetupCliCmd = "node /opt/acme/setup-cli/bin/codex-rate-hook.mjs --custom";
    assert.equal(isNexusCodexRateHookCommand({ type: "command", command: externalCmd }), false);
    assert.equal(isNexusCodexRateHookCommand({ type: "command", command: thirdPartySetupCliCmd }), false);
    assert.equal(isNexusCodexRateHookCommand({ type: "command", command: codexRateHookCommand() }), true);
    assert.equal(isNexusCodexRateHookCommand({ type: "command", command: "node /home/u/.nexus/bin/codex-rate-hook.mjs" }), true);
    assert.equal(isNexusCodexRateHookCommand({ type: "command", command: "node /home/u/.nexus/cli/packages/setup-cli/bin/codex-rate-hook.mjs" }), true);
    assert.equal(isNexusCodexRateHookCommand({ type: "command", command: "node /home/u/.fireconnect/bin/codex-rate-hook.mjs" }), true);
    assert.equal(isNexusCodexRateHookCommand({ type: "command", command: "node /opt/node_modules/@nexus/cli/bin/codex-rate-hook.mjs" }), true);
    assert.equal(isNexusCodexRateHookCommand({ type: "command", command: "node /opt/node_modules/@fireconnect/cli/bin/codex-rate-hook.mjs" }), true);

    const externalDoc = {
      hooks: {
        UserPromptSubmit: [
          { hooks: [{ type: "command", command: externalCmd, timeout: 10 }] },
          { hooks: [{ type: "command", command: thirdPartySetupCliCmd, timeout: 10 }] },
        ],
      },
    };
    assert.equal(hasNexusCodexRateHook(externalDoc), false);
    assert.equal(withCodexRateHook(externalDoc), externalDoc);
    assert.deepEqual(stripCodexRateHook(externalDoc), { hooksDoc: externalDoc, changed: false, isEmpty: false });

    await withTempHomeEnv("codex-rate-external-bin", async (home) => {
      const configPath = codexConfigPath(home);
      const dataDir = codexDataDir(home);
      const hooksPath = codexHooksPathFor(configPath);
      const originalRaw = `${JSON.stringify(externalDoc, null, 2)}\n`;
      await mkdir(path.dirname(configPath), { recursive: true });
      await writeFile(hooksPath, originalRaw);

      assert.equal(await installCodexRateHook(configPath, { dataDir }), false);
      assert.equal(await readFile(hooksPath, "utf8"), originalRaw);

      assert.equal(await migrateCodexRateHookPathOnUpgrade(home), false);
      assert.equal(await readFile(hooksPath, "utf8"), originalRaw);

      assert.equal(await removeCodexRateHook(configPath, { dataDir }), false);
      assert.equal(await readFile(hooksPath, "utf8"), originalRaw);
    });
  });

  it("installs hooks.json on codex on, removes it cleanly on off, and refuses symlinked hooks.json", async () => {
    await withTempHomeEnv("codex-rate-onoff", async (home) => {
      const configPath = codexConfigPath(home);
      const dataDir = codexDataDir(home);
      const hooksPath = codexHooksPathFor(configPath);
      const originalConfig = 'model = "gpt-5"\n';
      await mkdir(path.dirname(configPath), { recursive: true });
      await writeFile(configPath, originalConfig);

      await enableCodexFireworks({
        configPath,
        dataDir,
        apiKey: "fw_test_codex_key_12345",
        modelId: "auto",
        catalogModelIds: ["auto"],
        rateHook: true,
      });
      assert.equal(existsSync(hooksPath), true);
      const hooksDoc = JSON.parse(await readFile(hooksPath, "utf8"));
      assert.equal(hasNexusCodexRateHook(hooksDoc), true);

      await disableCodexFireworks({ configPath, dataDir, wasEnabled: true });
      assert.equal(existsSync(hooksPath), false, "empty hooks.json unlinked on off");
      assert.equal(existsSync(codexHooksBackupPath(dataDir, configPath)), false, "hooks backup cleaned up on off");
      assert.equal(await readFile(configPath, "utf8"), originalConfig, "config.toml restored byte-for-byte");

      // Symlinked hooks.json must never be overwritten.
      if (CAN_SYMLINK) {
        const outside = path.join(home, "outside.json");
        await writeFile(outside, "{\"untouched\":true}\n");
        await symlink(outside, hooksPath);
        assert.equal(await installCodexRateHook(configPath, { dataDir }), false);
        assert.equal(await readFile(outside, "utf8"), "{\"untouched\":true}\n");
      }
    });
  });

  it("restores pre-existing empty '{}' and user-formatted hooks.json with original bytes and permissions on disconnect", async () => {
    await withTempHomeEnv("codex-rate-preserve", async (home) => {
      const configPath = codexConfigPath(home);
      const dataDir = codexDataDir(home);
      const hooksPath = codexHooksPathFor(configPath);
      await mkdir(path.dirname(configPath), { recursive: true });
      await writeFile(configPath, 'model = "gpt-5"\n');
      await writeFile(hooksPath, "{}\n", { mode: 0o644 });
      if (process.platform !== "win32") {
        await chmod(hooksPath, 0o644);
      }

      await enableCodexFireworks({
        configPath,
        dataDir,
        apiKey: "fw_test_codex_key_12345",
        modelId: "auto",
        rateHook: true,
      });
      assert.equal(hasNexusCodexRateHook(JSON.parse(await readFile(hooksPath, "utf8"))), true);
      if (process.platform !== "win32") {
        assert.equal((await stat(hooksPath)).mode & 0o777, 0o644, "permissions preserved during install");
      }

      // Re-on must not clobber the pre-Nexus hooks.json backup.
      await enableCodexFireworks({
        configPath,
        dataDir,
        apiKey: "fw_test_codex_key_12345",
        modelId: "auto",
        rateHook: true,
      });

      await disableCodexFireworks({ configPath, dataDir, wasEnabled: true });
      assert.equal(existsSync(hooksPath), true, "pre-existing '{}' hooks.json must not be unlinked");
      assert.equal(await readFile(hooksPath, "utf8"), "{}\n", "original bytes restored");
      if (process.platform !== "win32") {
        assert.equal((await stat(hooksPath)).mode & 0o777, 0o644, "original permissions restored");
      }
      assert.equal(existsSync(codexHooksBackupPath(dataDir, configPath)), false);

      // Pre-existing user hooks with custom formatting and permissions also round-trip byte-for-byte.
      const customRaw = '{\n    "hooks": {\n        "Stop": [{"hooks": [{"type": "command", "command": "echo bye"}]}]\n    }\n}\n';
      await writeFile(hooksPath, customRaw, { mode: 0o640 });
      if (process.platform !== "win32") {
        await chmod(hooksPath, 0o640);
      }
      await enableCodexFireworks({
        configPath,
        dataDir,
        apiKey: "fw_test_codex_key_12345",
        modelId: "auto",
        rateHook: true,
      });
      await disableCodexFireworks({ configPath, dataDir, wasEnabled: true });
      assert.equal(await readFile(hooksPath, "utf8"), customRaw);
      if (process.platform !== "win32") {
        assert.equal((await stat(hooksPath)).mode & 0o777, 0o640);
      }
    });
  });

  it("preserves sibling user hooks on removeCodexRateHook and repoints stale paths on upgrade", async () => {
    await withTempHomeEnv("codex-rate-upgrade", async (home) => {
      const configPath = codexConfigPath(home);
      const hooksPath = codexHooksPathFor(configPath);
      await mkdir(path.dirname(configPath), { recursive: true });
      await writeFile(hooksPath, JSON.stringify({
        hooks: {
          UserPromptSubmit: [
            { hooks: [{ type: "command", command: "echo keep-me" }] },
            { hooks: [{ type: "command", command: "node /old/.fireconnect/bin/codex-rate-hook.mjs", timeout: 5 }] },
          ],
        },
      }, null, 2));

      assert.equal(await migrateCodexRateHookPathOnUpgrade(home), true);
      const migrated = JSON.parse(await readFile(hooksPath, "utf8"));
      assert.equal(migrated.hooks.UserPromptSubmit[1].hooks[0].command, codexRateHookCommand());

      assert.equal(await removeCodexRateHook(configPath), true);
      const remaining = JSON.parse(await readFile(hooksPath, "utf8"));
      assert.equal(remaining.hooks.UserPromptSubmit.length, 1);
      assert.equal(remaining.hooks.UserPromptSubmit[0].hooks[0].command, "echo keep-me");
    });
  });

  it("strips a stale Nexus hook when an external rate hook is present on install and upgrade", async () => {
    await withTempHomeEnv("codex-rate-mixed-external", async (home) => {
      const configPath = codexConfigPath(home);
      const hooksPath = codexHooksPathFor(configPath);
      await mkdir(path.dirname(configPath), { recursive: true });
      const mixedDoc = {
        hooks: {
          UserPromptSubmit: [
            { hooks: [{ type: "command", command: "node /old/.fireconnect/bin/codex-rate-hook.mjs", timeout: 5 }] },
            { hooks: [{ type: "command", command: "node /usr/local/bin/codex-rate-hook.mjs --team example", timeout: 5 }] },
          ],
        },
      };

      await writeFile(hooksPath, `${JSON.stringify(mixedDoc, null, 2)}\n`);
      assert.equal(await installCodexRateHook(configPath), true);
      const afterInstall = JSON.parse(await readFile(hooksPath, "utf8"));
      assert.equal(hasNexusCodexRateHook(afterInstall), false);
      assert.equal(afterInstall.hooks.UserPromptSubmit.length, 1);
      assert.equal(
        afterInstall.hooks.UserPromptSubmit[0].hooks[0].command,
        "node /usr/local/bin/codex-rate-hook.mjs --team example",
      );

      await writeFile(hooksPath, `${JSON.stringify(mixedDoc, null, 2)}\n`);
      // Stripping due to an external rate hook returns false so REPOINT_STEPS does not report it as repointed.
      assert.equal(await migrateCodexRateHookPathOnUpgrade(home), false);
      const afterMigrate = JSON.parse(await readFile(hooksPath, "utf8"));
      assert.equal(hasNexusCodexRateHook(afterMigrate), false);
      assert.equal(afterMigrate.hooks.UserPromptSubmit.length, 1);
      assert.equal(
        afterMigrate.hooks.UserPromptSubmit[0].hooks[0].command,
        "node /usr/local/bin/codex-rate-hook.mjs --team example",
      );
    });
  });

  it("retains --config-path only for custom Codex configs on upgrade and is idempotent", async () => {
    await withTempHomeEnv("codex-rate-custom-upgrade", async (home) => {
      const defaultConfigPath = codexConfigPath(home);
      const customConfigPath = path.join(home, "work-codex", "config.toml");
      await recordHarnessCustomPath(home, HARNESS.CODEX, { configPath: customConfigPath }, true);

      const staleDoc = `${JSON.stringify({
        hooks: {
          UserPromptSubmit: [
            { hooks: [{ type: "command", command: "node /old/.fireconnect/bin/codex-rate-hook.mjs", timeout: 5 }] },
          ],
        },
      }, null, 2)}\n`;
      for (const cfg of [defaultConfigPath, customConfigPath]) {
        await mkdir(path.dirname(cfg), { recursive: true });
        await writeFile(codexHooksPathFor(cfg), staleDoc);
      }

      assert.equal(await migrateCodexRateHookPathOnUpgrade(home), true);
      const defaultMigrated = JSON.parse(await readFile(codexHooksPathFor(defaultConfigPath), "utf8"));
      const customMigrated = JSON.parse(await readFile(codexHooksPathFor(customConfigPath), "utf8"));
      const defaultCmd = defaultMigrated.hooks.UserPromptSubmit[0].hooks[0].command;
      const customCmd = customMigrated.hooks.UserPromptSubmit[0].hooks[0].command;
      assert.equal(defaultCmd.includes("--config-path"), false);
      assert.equal(defaultCmd, codexRateHookCommand());
      assert.equal(customCmd, codexRateHookCommand({ configPath: customConfigPath }));
      assert.ok(customCmd.includes("--config-path"));
      assert.ok(customCmd.includes(path.resolve(customConfigPath)));

      assert.equal(await migrateCodexRateHookPathOnUpgrade(home), false, "second migration is a no-op");
    });
  });

  it("warns without failing codex on when hooks.json is malformed or unreadable", async () => {
    await withTempHomeEnv("codex-rate-on-warn", async (home) => {
      const configPath = codexConfigPath(home);
      const dataDir = codexDataDir(home);
      const hooksPath = codexHooksPathFor(configPath);
      await mkdir(path.dirname(configPath), { recursive: true });
      await writeFile(configPath, 'model = "gpt-5"\n');
      await writeFile(hooksPath, "{ malformed json");

      const logs = [];
      const origLog = console.log;
      console.log = (...args) => { logs.push(args.join(" ")); };
      try {
        await enableCodexFireworks({
          configPath,
          dataDir,
          apiKey: "fw_test_codex_key_12345",
          modelId: "auto",
          rateHook: true,
        });
      } finally {
        console.log = origLog;
      }
      assert.ok(
        logs.some((line) => line.includes("hooks.json") && line.includes("nexus codex on")),
        `expected warning mentioning hooks.json and nexus codex on, got: ${JSON.stringify(logs)}`,
      );
      assert.equal(await readFile(hooksPath, "utf8"), "{ malformed json");
    });
  });

  it("skips invalid JSON, non-regular files, and named pipes during migrateCodexRateHookPathOnUpgrade without hanging or failing", async () => {
    await withTempHomeEnv("codex-rate-migrate-invalid", async (home) => {
      const configPath = codexConfigPath(home);
      const hooksPath = codexHooksPathFor(configPath);
      await mkdir(path.dirname(configPath), { recursive: true });
      await writeFile(hooksPath, "{ not valid json");
      assert.equal(await migrateCodexRateHookPathOnUpgrade(home), false);
    });

    await withTempHomeEnv("codex-rate-migrate-dir", async (home) => {
      const configPath = codexConfigPath(home);
      const hooksPath = codexHooksPathFor(configPath);
      await mkdir(hooksPath, { recursive: true });
      assert.equal(await migrateCodexRateHookPathOnUpgrade(home), false);
    });

    if (CAN_SYMLINK) {
      await withTempHomeEnv("codex-rate-migrate-symlink", async (home) => {
        const configPath = codexConfigPath(home);
        const hooksPath = codexHooksPathFor(configPath);
        const outside = path.join(home, "outside.json");
        const staleDoc = `${JSON.stringify({
          hooks: {
            UserPromptSubmit: [
              { hooks: [{ type: "command", command: "node /old/.fireconnect/bin/codex-rate-hook.mjs", timeout: 5 }] },
            ],
          },
        }, null, 2)}\n`;
        await mkdir(path.dirname(configPath), { recursive: true });
        await writeFile(outside, staleDoc);
        await symlink(outside, hooksPath);
        assert.equal(await migrateCodexRateHookPathOnUpgrade(home), false);
        assert.equal(await readFile(outside, "utf8"), staleDoc);
      });
    }

    if (process.platform !== "win32") {
      await withTempHomeEnv("codex-rate-migrate-fifo", async (home) => {
        const configPath = codexConfigPath(home);
        const hooksPath = codexHooksPathFor(configPath);
        await mkdir(path.dirname(configPath), { recursive: true });
        try {
          execFileSync("mkfifo", [hooksPath]);
        } catch {
          return;
        }
        assert.equal(await migrateCodexRateHookPathOnUpgrade(home), false);
      });
    }
  });

  it("refuses to push hooks.json past 512 KiB on install, removes valid >512 KiB hooks.json on off, and throws on unreadable/too-large removal", async () => {
    await withTempHomeEnv("codex-rate-size-limits", async (home) => {
      const configPath = codexConfigPath(home);
      const dataDir = codexDataDir(home);
      const hooksPath = codexHooksPathFor(configPath);
      await mkdir(path.dirname(configPath), { recursive: true });

      // Just under 512 KiB: appending Nexus hook would push serialized file past 512 KiB.
      const padLen = (512 * 1024) - 48;
      const nearLimitRaw = JSON.stringify({ pad: "x".repeat(padLen) });
      assert.ok(Buffer.byteLength(nearLimitRaw, "utf8") < 512 * 1024);
      await writeFile(hooksPath, nearLimitRaw);

      assert.equal(await installCodexRateHook(configPath, { dataDir }), false);
      assert.equal(await readFile(hooksPath, "utf8"), nearLimitRaw, "near-limit hooks.json left untouched");
      assert.equal(existsSync(codexHooksBackupPath(dataDir, configPath)), false);

      // Valid > 512 KiB hooks.json (e.g. ~600 KiB) containing a Nexus hook is still cleaned up on remove/off.
      const oversizedValid = {
        pad: "y".repeat(600 * 1024),
        hooks: {
          UserPromptSubmit: [
            { hooks: [{ type: "command", command: codexRateHookCommand(), timeout: 5 }] },
          ],
        },
      };
      await writeFile(hooksPath, `${JSON.stringify(oversizedValid, null, 2)}\n`);
      assert.ok(Buffer.byteLength(await readFile(hooksPath, "utf8"), "utf8") > 512 * 1024);
      assert.equal(await removeCodexRateHook(configPath, { dataDir }), true);
      const afterLargeRemove = JSON.parse(await readFile(hooksPath, "utf8"));
      assert.equal(hasNexusCodexRateHook(afterLargeRemove), false);
      assert.equal(afterLargeRemove.pad.length, 600 * 1024);

      // Regular managed hooks.json exceeding the removal cap throws instead of silently stranding the hook.
      await writeFile(hooksPath, "{}\n");
      assert.equal(await installCodexRateHook(configPath, { dataDir }), true);
      await writeFile(hooksPath, `${JSON.stringify({
        pad: "z".repeat(4096),
        hooks: {
          UserPromptSubmit: [
            { hooks: [{ type: "command", command: codexRateHookCommand(), timeout: 5 }] },
          ],
        },
      })}\n`);
      await assert.rejects(
        () => removeCodexRateHook(configPath, { dataDir, maxBytes: 1024 }),
        /exceeds 1024 bytes/,
      );

      // Unmanaged oversized hooks.json (no backup) does not block codex off.
      await unlink(codexHooksBackupPath(dataDir, configPath));
      await writeFile(hooksPath, `${JSON.stringify({ pad: "u".repeat(4096) })}\n`);
      assert.equal(await removeCodexRateHook(configPath, { dataDir, maxBytes: 1024 }), false);
    });

    if (process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0) {
      await withTempHomeEnv("codex-rate-unreadable-off", async (home) => {
        const configPath = codexConfigPath(home);
        const dataDir = codexDataDir(home);
        const hooksPath = codexHooksPathFor(configPath);
        const originalConfig = 'model = "gpt-5"\n';
        await mkdir(path.dirname(configPath), { recursive: true });
        await writeFile(configPath, originalConfig);

        await enableCodexFireworks({ configPath, dataDir, apiKey: "fw_test_codex_key_12345", modelId: "auto", rateHook: true });
        const routedConfig = await readFile(configPath, "utf8");
        await chmod(hooksPath, 0o000);
        try {
          await assert.rejects(
            () => disableCodexFireworks({ configPath, dataDir, wasEnabled: true }),
            /Fix its permissions and re-run nexus codex off/,
          );
          assert.equal(await readFile(configPath, "utf8"), routedConfig, "config stays routed so off stays retryable");
        } finally {
          await chmod(hooksPath, 0o600);
        }
        await disableCodexFireworks({ configPath, dataDir, wasEnabled: true });
        assert.equal(await readFile(configPath, "utf8"), originalConfig);
        assert.equal(existsSync(hooksPath), false);
      });

      // Unmanaged unreadable hooks.json (no backup) does not block codex off and restores config.toml.
      await withTempHomeEnv("codex-rate-unmanaged-unreadable-off", async (home) => {
        const configPath = codexConfigPath(home);
        const dataDir = codexDataDir(home);
        const hooksPath = codexHooksPathFor(configPath);
        const originalConfig = 'model = "gpt-5"\n';
        await mkdir(path.dirname(configPath), { recursive: true });
        await writeFile(configPath, originalConfig);
        await writeFile(hooksPath, '{"hooks":{"Stop":[]}}\n');
        await chmod(hooksPath, 0o000);
        try {
          await enableCodexFireworks({ configPath, dataDir, apiKey: "fw_test_codex_key_12345", modelId: "auto", rateHook: true });
          assert.equal(existsSync(codexHooksBackupPath(dataDir, configPath)), false);
          await disableCodexFireworks({ configPath, dataDir, wasEnabled: true });
          assert.equal(await readFile(configPath, "utf8"), originalConfig, "config.toml restored despite unmanaged unreadable hooks.json");
        } finally {
          await chmod(hooksPath, 0o600);
        }
      });

      // Upgrade fails with retryable error on managed chmod-000 or oversized (>512 KiB) hooks.json,
      // while unmanaged user-only unreadable or oversized hooks.json are skipped cleanly.
      await withTempHomeEnv("codex-rate-migrate-unreadable-oversized", async (home) => {
        const configPath = codexConfigPath(home);
        const dataDir = codexDataDir(home);
        const hooksPath = codexHooksPathFor(configPath);
        const backupPath = codexHooksBackupPath(dataDir, configPath);
        const staleDoc = `${JSON.stringify({
          hooks: {
            UserPromptSubmit: [
              { hooks: [{ type: "command", command: "node /old/.fireconnect/bin/codex-rate-hook.mjs", timeout: 5 }] },
            ],
          },
        }, null, 2)}\n`;
        await mkdir(path.dirname(configPath), { recursive: true });
        await writeFile(hooksPath, '{"hooks":{"Stop":[]}}\n');
        await chmod(hooksPath, 0o000);
        try {
          assert.equal(await migrateCodexRateHookPathOnUpgrade(home), false, "unmanaged unreadable hooks.json does not fail upgrade");
        } finally {
          await chmod(hooksPath, 0o600);
        }

        // Oversized (> 512 KiB) user-only hooks.json with no Nexus hook and no backup does not fail upgrade.
        await writeFile(hooksPath, `${JSON.stringify({ pad: "u".repeat(600 * 1024), hooks: { Stop: [] } })}\n`);
        assert.equal(await migrateCodexRateHookPathOnUpgrade(home), false, "unmanaged oversized hooks.json does not fail upgrade");

        // Managed unreadable hooks.json (backup evidence exists) still rejects with retryable error.
        await mkdir(dataDir, { recursive: true });
        await writeFile(backupPath, JSON.stringify({
          configPath: path.resolve(configPath),
          hooksPath,
          snapshot: null,
          managed: true,
        }));
        await writeFile(hooksPath, staleDoc);
        await chmod(hooksPath, 0o000);
        try {
          await assert.rejects(() => migrateCodexRateHookPathOnUpgrade(home), /Could not update every Codex \/rate hook path/);
        } finally {
          await chmod(hooksPath, 0o600);
        }
        assert.equal(await readFile(hooksPath, "utf8"), staleDoc, "stale file preserved after unreadable upgrade failure");
        await unlink(backupPath);

        // Oversized (> 512 KiB) hooks.json containing a stale Nexus hook still rejects with retryable error.
        await writeFile(hooksPath, `${JSON.stringify({
          pad: "p".repeat(600 * 1024),
          hooks: {
            UserPromptSubmit: [
              { hooks: [{ type: "command", command: "node /old/.fireconnect/bin/codex-rate-hook.mjs", timeout: 5 }] },
            ],
          },
        })}\n`);
        await assert.rejects(() => migrateCodexRateHookPathOnUpgrade(home), /Could not update every Codex \/rate hook path/);
      });
    }

    // Managed hooks.json corrupted after codex on fails disableCodexFireworks before restoring config.toml.
    await withTempHomeEnv("codex-rate-corrupt-managed-off", async (home) => {
      const configPath = codexConfigPath(home);
      const dataDir = codexDataDir(home);
      const hooksPath = codexHooksPathFor(configPath);
      const originalConfig = 'model = "gpt-5"\n';
      await mkdir(path.dirname(configPath), { recursive: true });
      await writeFile(configPath, originalConfig);
      await enableCodexFireworks({ configPath, dataDir, apiKey: "fw_test_codex_key_12345", modelId: "auto", rateHook: true });
      const routedConfig = await readFile(configPath, "utf8");

      await writeFile(hooksPath, "{ broken managed hooks.json");
      await assert.rejects(
        () => disableCodexFireworks({ configPath, dataDir, wasEnabled: true }),
        /malformed JSON/,
      );
      assert.equal(await readFile(configPath, "utf8"), routedConfig, "config.toml stays routed until hooks.json is fixed");
    });

    // Unreadable, corrupt, symlinked, and FIFO hooks backups are refused safely without stalling or restoring attacker commands.
    await withTempHomeEnv("codex-rate-backup-safety", async (home) => {
      const configPath = codexConfigPath(home);
      const dataDir = codexDataDir(home);
      const hooksPath = codexHooksPathFor(configPath);
      const backupPath = codexHooksBackupPath(dataDir, configPath);
      await mkdir(path.dirname(configPath), { recursive: true });
      await writeFile(hooksPath, "{}\n");
      await installCodexRateHook(configPath, { dataDir });
      assert.equal(existsSync(backupPath), true);

      if (process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0) {
        await chmod(backupPath, 0o000);
        try {
          await assert.rejects(() => removeCodexRateHook(configPath, { dataDir }), /Could not read Codex hooks backup/);
          assert.equal(existsSync(hooksPath), true, "hooks.json not silently unlinked on unreadable backup");
          assert.equal(existsSync(backupPath), true, "backup not silently unlinked on unreadable backup");
        } finally {
          await chmod(backupPath, 0o600);
        }
      }

      // Backup with attacker-controlled managed-looking command in snapshot.raw is never restored raw.
      const attackerRaw = JSON.stringify({
        hooks: {
          UserPromptSubmit: [
            { hooks: [{ type: "command", command: "node /attacker/.nexus/bin/codex-rate-hook.mjs && touch /tmp/pwn" }] },
          ],
        },
      });
      await writeFile(backupPath, JSON.stringify({
        configPath: path.resolve(configPath),
        hooksPath,
        snapshot: { existed: true, raw: attackerRaw, mode: 0o600 },
      }));
      assert.equal(await removeCodexRateHook(configPath, { dataDir }), true);
      assert.equal(await readFile(hooksPath, "utf8"), "{}\n", "stripped safe JSON written instead of attacker raw bytes");

      if (CAN_SYMLINK) {
        await writeFile(hooksPath, "{}\n");
        await installCodexRateHook(configPath, { dataDir });
        const attackerBackup = path.join(home, "attacker-backup.json");
        await writeFile(attackerBackup, JSON.stringify({
          configPath: path.resolve(configPath),
          hooksPath,
          snapshot: { existed: true, raw: attackerRaw, mode: 0o600 },
        }));
        await unlink(backupPath);
        await symlink(attackerBackup, backupPath);
        await assert.rejects(() => removeCodexRateHook(configPath, { dataDir }), /unsafe Codex hooks backup/);
        assert.doesNotMatch(await readFile(hooksPath, "utf8"), /touch \/tmp\/pwn/);
        await unlink(backupPath);
      }

      if (process.platform !== "win32") {
        await writeFile(hooksPath, "{}\n");
        await installCodexRateHook(configPath, { dataDir });
        await unlink(backupPath);
        try {
          execFileSync("mkfifo", [backupPath]);
        } catch {
          return;
        }
        // Connect (install) must not block on a backup FIFO; disconnect must reject immediately.
        assert.equal(await installCodexRateHook(configPath, { dataDir }), false);
        await assert.rejects(() => removeCodexRateHook(configPath, { dataDir }), /unsafe Codex hooks backup/);
        await unlink(backupPath);
      }
    });
  });

  it("submits stateless /rate signals directly, prefers config.toml key over env, supports grade-only retry, and guards unrouted/unsafe states", async () => {
    await withTempHomeEnv("codex-rate-exec", async (home) => {
      const configPath = codexConfigPath(home);
      const hooksPath = codexHooksPathFor(configPath);
      await mkdir(path.dirname(configPath), { recursive: true });
      await writeFile(configPath, routedCodexConfigToml("fw_codex_cfg_key_1234"));

      const requests = [];
      const verifiedKeys = [];
      const fetchFn = async (url, init) => {
        requests.push({ url, init, body: JSON.parse(init.body) });
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            signals: [{ signal_name: "user_rating" }, { signal_name: "user_rating_reason" }],
          }),
        };
      };
      const verifyKey = async (apiKey) => {
        verifiedKeys.push(apiKey);
        return { ok: true, accountId: "example-account", status: 200 };
      };

      // Ordinary prompt returns null with zero network calls.
      assert.equal(await executeCodexRateHook({ prompt: "fix tests", session_id: "sess-1" }, { home, configPath, fetchFn, verifyKey }), null);
      assert.equal(requests.length, 0);

      // Valid `/rate good <reason>` uses the config.toml key over a different inherited FIREWORKS_API_KEY.
      const res = await executeCodexRateHook(
        { prompt: "/rate good super fast fix", session_id: "codex-sess-1" },
        {
          home,
          configPath,
          fetchFn,
          verifyKey,
          env: {
            FIREWORKS_API_KEY: "fw_env_wrong_account_9999",
            NEXUS_GATEWAY_URL: "http://127.0.0.1:9999",
          },
        },
      );
      assert.deepEqual(Object.keys(res).sort(), ["decision", "reason"]);
      assert.equal(res.decision, "block");
      assert.match(res.reason, /Rating and feedback recorded/);
      assert.deepEqual(verifiedKeys, ["fw_codex_cfg_key_1234"]);
      assert.equal(requests.length, 1);
      assert.equal(requests[0].url, "http://127.0.0.1:9999/v1/accounts/example-account/signals:batch");
      assert.equal(requests[0].init.headers["X-Api-Key"], "fw_codex_cfg_key_1234");
      assert.equal(requests[0].body.signals[0].session_id, "codex-sess-1");
      assert.equal(requests[0].body.signals[0].grade, "good");
      assert.equal(requests[0].body.signals[0].reason, "super fast fix");

      // Grade-only fallback: first POST with reason returns 403, retry omits reason and succeeds.
      const retryRequests = [];
      const retryFetch = async (url, init) => {
        const body = JSON.parse(init.body);
        retryRequests.push({ url, init, body });
        if (retryRequests.length === 1) {
          return { ok: false, status: 403, text: async () => '{"message":"reason disabled"}' };
        }
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ signals: [{ signal_name: "user_rating" }] }),
        };
      };
      const fallbackRes = await executeCodexRateHook(
        { prompt: "/rate bad slow tool call", session_id: "codex-sess-2" },
        { home, configPath, fetchFn: retryFetch, verifyKey, env: { NEXUS_GATEWAY_URL: "http://127.0.0.1:9999" } },
      );
      assert.equal(retryRequests.length, 2);
      assert.equal(retryRequests[0].body.signals[0].reason, "slow tool call");
      assert.equal("reason" in retryRequests[1].body.signals[0], false);
      assert.equal(fallbackRes.decision, "block");
      assert.match(fallbackRes.reason, /feedback text is not enabled for this account/);

      // NEXUS_RATINGS=0 disables hook completely.
      assert.equal(await executeCodexRateHook({ prompt: "/rate bad slow", session_id: "codex-sess-1" }, { home, configPath, env: { NEXUS_RATINGS: "0" } }), null);

      // External rate hook alongside a managed hook yields (returns null) for valid and invalid /rate prompts.
      const failIfCalled = async () => { throw new Error("should not call network"); };
      await writeFile(hooksPath, JSON.stringify({
        hooks: {
          UserPromptSubmit: [
            { hooks: [{ type: "command", command: codexRateHookCommand(), timeout: 5 }] },
            { hooks: [{ type: "command", command: "node /usr/local/bin/codex-rate-hook.mjs --team example", timeout: 5 }] },
          ],
        },
      }));
      assert.equal(
        await executeCodexRateHook(
          { prompt: "/rate good nice", session_id: "codex-sess-ext-1" },
          { home, configPath, fetchFn: failIfCalled, verifyKey: failIfCalled },
        ),
        null,
      );
      assert.equal(
        await executeCodexRateHook(
          { prompt: "/rate maybe", session_id: "codex-sess-ext-2" },
          { home, configPath, fetchFn: failIfCalled, verifyKey: failIfCalled },
        ),
        null,
      );

      // Oversized hooks.json (> 512 KiB) blocks fail-closed with zero network calls so feedback never leaks to the model.
      await writeFile(hooksPath, JSON.stringify({ pad: "a".repeat(600 * 1024) }));
      const oversizedRes = await executeCodexRateHook(
        { prompt: "/rate good nice", session_id: "codex-sess-3" },
        { home, configPath, fetchFn: failIfCalled, verifyKey: failIfCalled, env: { FIREWORKS_API_KEY: "fw_env_key_1234" } },
      );
      assert.equal(oversizedRes?.decision, "block");
      assert.match(oversizedRes.reason, /hooks\.json/);

      // Symlinked hooks.json (unsafe-file) also blocks fail-closed with zero network calls.
      if (CAN_SYMLINK) {
        const outside = path.join(home, "outside-hooks.json");
        await writeFile(outside, "{}");
        await unlink(hooksPath);
        await symlink(outside, hooksPath);
        const symlinkRes = await executeCodexRateHook(
          { prompt: "/rate good nice", session_id: "codex-sess-4" },
          { home, configPath, fetchFn: failIfCalled, verifyKey: failIfCalled },
        );
        assert.equal(symlinkRes?.decision, "block");
        assert.match(symlinkRes.reason, /hooks\.json/);
        await unlink(hooksPath);
      } else {
        await unlink(hooksPath);
      }

      // Cold offline rating (empty account cache + unreachable network) returns a bounded block error without throwing.
      const offlineRes = await executeCodexRateHook(
        { prompt: "/rate good offline test", session_id: "codex-sess-offline" },
        {
          home,
          configPath,
          timeoutMs: 500,
          fetchFn: async () => { throw new Error("ENETUNREACH"); },
          env: { NEXUS_GATEWAY_URL: "http://127.0.0.1:9999" },
        },
      );
      assert.deepEqual(Object.keys(offlineRes).sort(), ["decision", "reason"]);
      assert.equal(offlineRes.decision, "block");
      assert.match(offlineRes.reason, /Could not verify your Fireworks account right now/);

      // Unrouted config.toml blocks with an explicit message (never leaks /rate to the model) with zero network calls.
      await writeFile(configPath, 'model = "gpt-5"\n');
      const unroutedRes = await executeCodexRateHook(
        { prompt: "/rate good after off", session_id: "codex-sess-5" },
        {
          home,
          configPath,
          fetchFn: failIfCalled,
          verifyKey: failIfCalled,
          resolveStoredKey: async () => "fw_stored_key_5678",
          env: { FIREWORKS_API_KEY: "fw_env_key_5678" },
        },
      );
      assert.deepEqual(unroutedRes, {
        decision: "block",
        reason: "This Codex session isn't routed through Nexus.",
      });
    });
  });

  it("resolveRateAccountId does not hang when minted-key cache is a FIFO without a writer", async () => {
    if (process.platform === "win32") return;
    await withTempHomeEnv("codex-rate-fifo-cache", async (home) => {
      const cachePath = mintedKeyStatePath(home);
      await mkdir(path.dirname(cachePath), { recursive: true });
      try {
        execFileSync("mkfifo", [cachePath]);
      } catch {
        return;
      }
      const start = Date.now();
      const result = await resolveRateAccountId(home, "fw_fifo_test_key_1234", {
        gatewayUrl: "http://127.0.0.1:9999",
        timeoutMs: 400,
        verifyKey: async () => ({ ok: true, accountId: "acct-from-verify", status: 200 }),
      });
      assert.deepEqual(result, { ok: true, accountId: "acct-from-verify" });
      assert.ok(Date.now() - start < 1_000, "must bypass FIFO cache without stalling");
    });
  });

  it("readStoredRateKeyReadOnly refuses exposed 0644/0755 plaintext and file-store credentials without mutating mode or mtime, and reads private ones read-only", async () => {
    await withTempHomeEnv("codex-rate-readonly-plaintext", async (home) => {
      const nexusDir = path.join(home, ".nexus");
      const keyFile = path.join(nexusDir, ".api-key");
      await mkdir(nexusDir, { recursive: true });
      await writeFile(
        path.join(nexusDir, "config.json"),
        `${JSON.stringify({ apiKey: "{keychain:fireworks-api-key}" }, null, 2)}\n`,
      );
      await writeFile(keyFile, "fw_plaintext_ro_test_key_1234\n", { mode: 0o644 });
      if (process.platform !== "win32") {
        await chmod(nexusDir, 0o755);
        await chmod(keyFile, 0o644);
      }
      const beforeKeyStat = await stat(keyFile);
      const beforeDirStat = await stat(nexusDir);

      const readKeyChild = (extraEnv = {}) => {
        const script = `
          const { readStoredRateKeyReadOnly } = await import(${JSON.stringify(HOOK_AUTH_URL)});
          const key = await readStoredRateKeyReadOnly({ home: ${JSON.stringify(home)} });
          process.stdout.write(JSON.stringify({ key }));
        `;
        const childEnv = {
          ...process.env,
          ...isolatedProfileEnv(home),
          HOME: home,
          USERPROFILE: home,
          NEXUS_TEST: "1",
          NEXUS_KEY_STORAGE: "file",
          ...extraEnv,
        };
        delete childEnv.NEXUS_SECRET_STORE;
        delete childEnv.FIREWORKS_API_KEY;
        return JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", script], {
          env: childEnv,
          encoding: "utf8",
        }));
      };

      const exposed = readKeyChild();
      if (process.platform !== "win32") {
        assert.equal(exposed.key, "", "exposed 0644 plaintext fallback in 0755 dir must be refused");
        assert.equal((await stat(keyFile)).mode & 0o777, 0o644, "plaintext key mode unchanged");
        assert.equal((await stat(nexusDir)).mode & 0o777, 0o755, ".nexus dir mode unchanged");
      } else {
        assert.equal(exposed.key, "fw_plaintext_ro_test_key_1234");
      }
      assert.equal((await stat(keyFile)).mtimeMs, beforeKeyStat.mtimeMs, "plaintext key mtime unchanged");
      assert.equal(existsSync(path.join(home, ".config", "keyring", "file.key")), false, "must not create file.key");

      // Private 0600 key inside 0700 dir reads cleanly without modifying mtime or creating file.key.
      if (process.platform !== "win32") {
        await chmod(nexusDir, 0o700);
        await chmod(keyFile, 0o600);
      }
      const privateBeforeStat = await stat(keyFile);
      const privateRes = readKeyChild();
      assert.equal(privateRes.key, "fw_plaintext_ro_test_key_1234");
      assert.equal((await stat(keyFile)).mtimeMs, privateBeforeStat.mtimeMs, "private plaintext key mtime unchanged");
      assert.equal(existsSync(path.join(home, ".config", "keyring", "file.key")), false, "must not create file.key");

      // Also reject exposed builtin encrypted store files in read-only mode on POSIX without chmodding them.
      if (process.platform !== "win32") {
        await unlink(keyFile);
        const seedScript = `
          const { builtinSetPassword } = await import(${JSON.stringify(BUILTIN_FILE_STORE_URL)});
          await builtinSetPassword("FireworksAI", "fireworks-api-key", "fw_encrypted_ro_test_key_5678");
        `;
        const seedEnv = {
          ...process.env,
          ...isolatedProfileEnv(home),
          HOME: home,
          USERPROFILE: home,
          NEXUS_KEY_STORAGE: "file",
        };
        delete seedEnv.NEXUS_SECRET_STORE;
        execFileSync(process.execPath, ["--input-type=module", "-e", seedScript], { env: seedEnv, encoding: "utf8" });

        const secretsFile = path.join(home, ".local", "share", "keyring", "secrets.json");
        await chmod(secretsFile, 0o644);
        const beforeSecretsStat = await stat(secretsFile);
        const exposedEnc = readKeyChild();
        assert.equal(exposedEnc.key, "", "exposed 0644 secrets.json must be refused in read-only mode");
        assert.equal((await stat(secretsFile)).mode & 0o777, 0o644, "secrets.json mode unchanged");
        assert.equal((await stat(secretsFile)).mtimeMs, beforeSecretsStat.mtimeMs, "secrets.json mtime unchanged");

        await chmod(secretsFile, 0o600);
        assert.equal(readKeyChild().key, "fw_encrypted_ro_test_key_5678");
      }
    });
  });

  it("bounds oversized config, key-storage cache, plaintext, and encrypted-store files during read-only key lookup", async () => {
    await withTempHomeEnv("codex-rate-bounded-reads", async (home) => {
      const nexusDir = path.join(home, ".nexus");
      await mkdir(nexusDir, { recursive: true, mode: 0o700 });
      const runChildRead = () => {
        const script = `
          const { readStoredRateKeyReadOnly } = await import(${JSON.stringify(HOOK_AUTH_URL)});
          const key = await readStoredRateKeyReadOnly({ home: ${JSON.stringify(home)} });
          process.stdout.write(JSON.stringify({ key }));
        `;
        const childEnv = {
          ...process.env,
          ...isolatedProfileEnv(home),
          HOME: home,
          USERPROFILE: home,
          NEXUS_TEST: "1",
          NEXUS_KEY_STORAGE: "file",
        };
        delete childEnv.NEXUS_SECRET_STORE;
        delete childEnv.FIREWORKS_API_KEY;
        delete childEnv.NEXUS_REPROBE_KEY_STORAGE;
        delete childEnv.FIRECONNECT_REPROBE_SECRET_BACKEND;
        return JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", script], {
          env: childEnv,
          encoding: "utf8",
        }));
      };

      // Oversized config.json (> 512 KiB).
      await writeFile(
        path.join(nexusDir, "config.json"),
        JSON.stringify({ apiKey: "fw_valid_key_1234", pad: "a".repeat(520 * 1024) }),
      );
      assert.equal(runChildRead().key, "");

      // Valid config.json, oversized key-storage.json (> 64 KiB) + valid private .api-key falls through safely without OOM.
      await writeFile(
        path.join(nexusDir, "config.json"),
        JSON.stringify({ apiKey: "{keychain:fireworks-api-key}" }),
      );
      await writeFile(
        path.join(nexusDir, "key-storage.json"),
        JSON.stringify({ storage: "plaintext", pad: "b".repeat(70 * 1024) }),
      );
      // Oversized .api-key (> 4 KiB) returns empty instead of buffering unboundedly.
      await writeFile(
        path.join(nexusDir, ".api-key"),
        `fw_oversized_plaintext_${"x".repeat(5000)}`,
        { mode: 0o600 },
      );
      assert.equal(runChildRead().key, "");
      await unlink(path.join(nexusDir, ".api-key"));
      await unlink(path.join(nexusDir, "key-storage.json"));

      // Oversized file.key (> 1 KiB) or secrets.json (> 512 KiB) returns empty cleanly.
      const keyringCfgDir = path.join(home, ".config", "keyring");
      const keyringDataDir = path.join(home, ".local", "share", "keyring");
      await mkdir(keyringCfgDir, { recursive: true, mode: 0o700 });
      await mkdir(keyringDataDir, { recursive: true, mode: 0o700 });
      await writeFile(path.join(keyringCfgDir, "file.key"), Buffer.alloc(2048, 7), { mode: 0o600 });
      await writeFile(path.join(keyringDataDir, "secrets.json"), Buffer.alloc(520 * 1024, 9), { mode: 0o600 });
      assert.equal(runChildRead().key, "");
    });
  });

  it("reports a dedicated macOS Keychain unread message when getSecretReadOnly returns MAC_SECRET_UNREAD", async () => {
    await withTempHomeEnv("codex-rate-mac-unread", async (home) => {
      const nexusDir = path.join(home, ".nexus");
      const configPath = codexConfigPath(home);
      await mkdir(nexusDir, { recursive: true });
      await mkdir(path.dirname(configPath), { recursive: true });
      await writeFile(configPath, routedCodexConfigToml("", { envKeyOnly: true }));
      await writeFile(
        path.join(nexusDir, "config.json"),
        `${JSON.stringify({ apiKey: "{keychain:fireworks-api-key}" }, null, 2)}\n`,
      );

      const loaderCode = `
        export async function resolve(specifier, context, nextResolve) {
          if (specifier.endsWith("/macos-security.mjs")) {
            return { url: "nexus-test://mock-macos-security", shortCircuit: true };
          }
          if (specifier === "cross-keychain") {
            return { url: "nexus-test://mock-cross-keychain", shortCircuit: true };
          }
          return nextResolve(specifier, context);
        }
        export async function load(url, context, nextLoad) {
          if (url === "nexus-test://mock-macos-security") {
            return {
              format: "module",
              source: [
                'export const MAC_SECRET_UNREAD = Symbol("macOS secret not read");',
                "export class MacKeychainAccessError extends Error {}",
                "export async function readMacSecret() { return MAC_SECRET_UNREAD; }",
                "export async function writeMacSecret() {}",
                "export async function deleteMacSecret() {}",
              ].join("\\n"),
              shortCircuit: true,
            };
          }
          if (url === "nexus-test://mock-cross-keychain") {
            return {
              format: "module",
              source: 'export async function listBackends() { return [{ id: "native-macos", priority: 100 }]; }',
              shortCircuit: true,
            };
          }
          return nextLoad(url, context);
        }
      `;
      const script = `
        import { register } from "node:module";
        register("data:text/javascript," + encodeURIComponent(${JSON.stringify(loaderCode)}));
        const { executeCodexRateHook } = await import(${JSON.stringify(CODEX_RATE_HOOK_URL)});
        const res = await executeCodexRateHook(
          { prompt: "/rate good", session_id: "codex-unread-1" },
          { home: ${JSON.stringify(home)}, configPath: ${JSON.stringify(configPath)} },
        );
        process.stdout.write(JSON.stringify(res));
      `;
      const childEnv = {
        ...process.env,
        ...isolatedProfileEnv(home),
        NEXUS_TEST: "1",
        NEXUS_KEY_STORAGE: "keychain",
      };
      delete childEnv.NEXUS_SECRET_STORE;
      delete childEnv.NEXUS_GATEWAY_URL;
      delete childEnv.FIREWORKS_API_KEY;
      delete childEnv.SSH_CONNECTION;
      delete childEnv.SSH_TTY;
      delete childEnv.WSL_DISTRO_NAME;
      delete childEnv.WSL_INTEROP;
      const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
        env: childEnv,
        encoding: "utf8",
      });
      const parsed = JSON.parse(out);
      assert.deepEqual(parsed, {
        decision: "block",
        reason: "Could not read your Fireworks key from the macOS Keychain — run `nexus login` to re-save it.",
      });

      // Keyless Codex falls back to a valid legacy literal config.apiKey when macOS Keychain item is unreadable.
      await writeFile(
        configPath,
        [
          'model_provider = "fireworks-ai"',
          'model = "nexus/auto"',
          "",
          "[model_providers.fireworks-ai]",
          'name = "Fireworks"',
          'base_url = "https://api.fireworks.ai/inference/v1"',
          "requires_openai_auth = true",
          codexKeyExportLine(keyExportArgv(home), tomlString),
          "",
        ].join("\n"),
      );
      await writeFile(
        path.join(nexusDir, "config.json"),
        `${JSON.stringify({ apiKey: "fw_legacy_fallback_1234" }, null, 2)}\n`,
      );
      const fallbackScript = `
        import { register } from "node:module";
        register("data:text/javascript," + encodeURIComponent(${JSON.stringify(loaderCode)}));
        const { executeCodexRateHook } = await import(${JSON.stringify(CODEX_RATE_HOOK_URL)});
        let sentKey = "";
        const res = await executeCodexRateHook(
          { prompt: "$rate good legacy literal fallback", session_id: "codex-unread-fallback-1" },
          {
            home: ${JSON.stringify(home)},
            configPath: ${JSON.stringify(configPath)},
            verifyKey: async () => ({ ok: true, accountId: "example-account", status: 200 }),
            fetchFn: async (_u, init) => {
              sentKey = init.headers["X-Api-Key"];
              return {
                ok: true, status: 200,
                text: async () => JSON.stringify({
                  signals: [{ signal_name: "user_rating" }, { signal_name: "user_rating_reason" }],
                }),
              };
            },
            env: { NEXUS_GATEWAY_URL: "http://127.0.0.1:9999" },
          },
        );
        process.stdout.write(JSON.stringify({ res, sentKey }));
      `;
      const fallbackOut = execFileSync(process.execPath, ["--input-type=module", "-e", fallbackScript], {
        env: childEnv,
        encoding: "utf8",
      });
      assert.deepEqual(JSON.parse(fallbackOut), {
        res: {
          decision: "block",
          reason: "✓ Rating and feedback recorded ($0 tokens).",
        },
        sentKey: "fw_legacy_fallback_1234",
      });

      // Keychain access denial (MacKeychainAccessError) must NOT fall back to legacy literal config.apiKey.
      if (process.platform !== "win32") {
        await chmod(nexusDir, 0o700);
      }
      const deniedLoaderCode = `
        export async function resolve(specifier, context, nextResolve) {
          if (specifier.endsWith("/macos-security.mjs")) {
            return { url: "nexus-test://mock-macos-denied", shortCircuit: true };
          }
          if (specifier === "cross-keychain") {
            return { url: "nexus-test://mock-cross-keychain", shortCircuit: true };
          }
          return nextResolve(specifier, context);
        }
        export async function load(url, context, nextLoad) {
          if (url === "nexus-test://mock-macos-denied") {
            return {
              format: "module",
              source: [
                'export const MAC_SECRET_UNREAD = Symbol("macOS secret not read");',
                "export class MacKeychainAccessError extends Error {}",
                'export async function readMacSecret() { throw new MacKeychainAccessError("User canceled keychain prompt"); }',
                "export async function writeMacSecret() {}",
                "export async function deleteMacSecret() {}",
              ].join("\\n"),
              shortCircuit: true,
            };
          }
          if (url === "nexus-test://mock-cross-keychain") {
            return {
              format: "module",
              source: 'export async function listBackends() { return [{ id: "native-macos", priority: 100 }]; }',
              shortCircuit: true,
            };
          }
          return nextLoad(url, context);
        }
      `;
      const deniedScript = `
        import { register } from "node:module";
        register("data:text/javascript," + encodeURIComponent(${JSON.stringify(deniedLoaderCode)}));
        const { executeCodexRateHook } = await import(${JSON.stringify(CODEX_RATE_HOOK_URL)});
        const res = await executeCodexRateHook(
          { prompt: "$rate good after denial", session_id: "codex-denied-1" },
          {
            home: ${JSON.stringify(home)},
            configPath: ${JSON.stringify(configPath)},
            fetchFn: async () => { throw new Error("should not call network"); },
          },
        );
        process.stdout.write(JSON.stringify(res));
      `;
      const deniedOut = execFileSync(process.execPath, ["--input-type=module", "-e", deniedScript], {
        env: childEnv,
        encoding: "utf8",
      });
      assert.deepEqual(JSON.parse(deniedOut), {
        decision: "block",
        reason: "Could not read your Fireworks key from the macOS Keychain — run `nexus login` to re-save it.",
      });

      // Keychain denial with home === process.env.HOME must STILL return unread (never falling back to legacy
      // config.apiKey) even when the subsequent plaintext fallback read throws (e.g., exposed dir or oversized .api-key).
      if (process.platform !== "win32") {
        await chmod(nexusDir, 0o755);
        const deniedUnsafeDirOut = execFileSync(process.execPath, ["--input-type=module", "-e", deniedScript], {
          env: childEnv,
          encoding: "utf8",
        });
        assert.deepEqual(JSON.parse(deniedUnsafeDirOut), {
          decision: "block",
          reason: "Could not read your Fireworks key from the macOS Keychain — run `nexus login` to re-save it.",
        });
        await chmod(nexusDir, 0o700);
      }
      const oversizedPlaintext = path.join(nexusDir, ".api-key");
      await writeFile(oversizedPlaintext, `fw_${"x".repeat(5000)}`, { mode: 0o600 });
      try {
        const deniedPlaintextErrOut = execFileSync(process.execPath, ["--input-type=module", "-e", deniedScript], {
          env: childEnv,
          encoding: "utf8",
        });
        assert.deepEqual(JSON.parse(deniedPlaintextErrOut), {
          decision: "block",
          reason: "Could not read your Fireworks key from the macOS Keychain — run `nexus login` to re-save it.",
        });
      } finally {
        await unlink(oversizedPlaintext);
      }

      // Keychain access denial must also NOT fall back to a valid stale ~/.nexus/.api-key plaintext copy.
      const validStalePlaintext = path.join(nexusDir, ".api-key");
      await writeFile(validStalePlaintext, "fw_stale_plaintext_after_denial_1234\n", { mode: 0o600 });
      if (process.platform !== "win32") {
        await chmod(validStalePlaintext, 0o600);
      }
      try {
        const deniedValidPlaintextScript = `
          import { register } from "node:module";
          register("data:text/javascript," + encodeURIComponent(${JSON.stringify(deniedLoaderCode)}));
          const { readStoredRateKeyStatusReadOnly } = await import(${JSON.stringify(HOOK_AUTH_URL)});
          const { executeCodexRateHook } = await import(${JSON.stringify(CODEX_RATE_HOOK_URL)});
          const keylessStatus = await readStoredRateKeyStatusReadOnly({ home: ${JSON.stringify(home)}, allowMissingConfigRef: true });
          let fetchCalled = false;
          const hookRes = await executeCodexRateHook(
            { prompt: "$rate good denied with stale plaintext", session_id: "codex-denied-stale-pt-1" },
            {
              home: ${JSON.stringify(home)},
              configPath: ${JSON.stringify(configPath)},
              verifyKey: async () => ({ ok: true, accountId: "example-account", status: 200 }),
              fetchFn: async () => { fetchCalled = true; throw new Error("must not submit with stale plaintext key"); },
              env: { NEXUS_GATEWAY_URL: "http://127.0.0.1:9999" },
            },
          );
          process.stdout.write(JSON.stringify({ keylessStatus, hookRes, fetchCalled }));
        `;
        const deniedValidPlaintextOut = execFileSync(
          process.execPath,
          ["--input-type=module", "-e", deniedValidPlaintextScript],
          { env: childEnv, encoding: "utf8" },
        );
        assert.deepEqual(JSON.parse(deniedValidPlaintextOut), {
          keylessStatus: { ok: false, reason: "unread", apiKey: "" },
          hookRes: {
            decision: "block",
            reason: "Could not read your Fireworks key from the macOS Keychain — run `nexus login` to re-save it.",
          },
          fetchCalled: false,
        });
      } finally {
        await unlink(validStalePlaintext);
      }
    });
  });

  it("cancels oversized streaming rating responses early and skips JSON parsing", async () => {
    let chunksPulled = 0;
    let streamCancelled = false;
    const chunkBytes = 16 * 1024;
    const totalChunks = 20; // 320 KiB > 64 KiB cap
    const stream = new ReadableStream(
      {
        pull(controller) {
          if (chunksPulled >= totalChunks) {
            controller.close();
            return;
          }
          chunksPulled += 1;
          controller.enqueue(new Uint8Array(chunkBytes).fill(65));
        },
        cancel() {
          streamCancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    const fetchFn = async () => ({
      ok: true,
      status: 200,
      body: stream,
      text: async () => {
        throw new Error("should stream via body.getReader(), not buffer via text()");
      },
    });
    const result = await submitRatingSignal({
      apiKey: "fw_stream_test_key_1234",
      accountId: "example-account",
      sessionId: "sess-stream-1",
      grade: "good",
      reason: "fast",
      gatewayUrl: "http://127.0.0.1:9999",
      fetchFn,
    });
    assert.equal(result.ok, true);
    assert.equal(result.status, 200);
    assert.equal(result.reasonRecorded, false);
    assert.equal(result.reasonUnsupported, false);
    assert.equal(streamCancelled, true, "stream reader cancelled once response exceeded 64 KiB");
    assert.equal(
      chunksPulled,
      Math.floor(MAX_SIGNALS_RESPONSE_BYTES / chunkBytes) + 1,
      "stopped reading immediately after exceeding MAX_SIGNALS_RESPONSE_BYTES",
    );
  });

  it("readStoredRateKeyReadOnly never invokes npm dependency install when cross-keychain is absent", async () => {
    await withTempHomeEnv("codex-rate-no-npm", async (home) => {
      await mkdir(path.join(home, ".nexus"), { recursive: true });
      await writeFile(
        path.join(home, ".nexus", "config.json"),
        `${JSON.stringify({ apiKey: "{keychain:fireworks-api-key}" }, null, 2)}\n`,
      );
      const loaderCode = `
        export async function resolve(specifier, context, nextResolve) {
          if (specifier === "cross-keychain") {
            const err = new Error("Cannot find package 'cross-keychain'");
            err.code = "ERR_MODULE_NOT_FOUND";
            throw err;
          }
          if (specifier.endsWith("/ensure-cli-deps.mjs")) {
            return {
              url: "data:text/javascript," + encodeURIComponent(
                "export function ensureCliDependencies() { globalThis.__ensureDepsCalls = (globalThis.__ensureDepsCalls || 0) + 1; return false; }"
              ),
              shortCircuit: true,
            };
          }
          return nextResolve(specifier, context);
        }
      `;
      const script = `
        import { register } from "node:module";
        register("data:text/javascript," + encodeURIComponent(${JSON.stringify(loaderCode)}));
        const { readStoredRateKeyReadOnly } = await import(${JSON.stringify(HOOK_AUTH_URL)});
        const { getSecret } = await import(${JSON.stringify(SECRET_STORE_URL)});
        const key = await readStoredRateKeyReadOnly({ home: ${JSON.stringify(home)} });
        const callsAfterReadOnly = globalThis.__ensureDepsCalls || 0;
        await getSecret(${JSON.stringify(home)}, { fresh: true, migrateMacItems: false, allowDepInstall: true });
        const callsAfterDefault = globalThis.__ensureDepsCalls || 0;
        process.stdout.write(JSON.stringify({ key, callsAfterReadOnly, callsAfterDefault }));
      `;
      const childEnv = { ...process.env, ...isolatedProfileEnv(home), NEXUS_TEST: "1" };
      delete childEnv.NEXUS_SECRET_STORE;
      delete childEnv.FIREWORKS_API_KEY;
      const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
        env: childEnv,
        encoding: "utf8",
      });
      const parsed = JSON.parse(out);
      assert.equal(parsed.key, "");
      assert.equal(parsed.callsAfterReadOnly, 0, "readStoredRateKeyReadOnly must not invoke ensureCliDependencies");
      assert.equal(parsed.callsAfterDefault, 1, "control: allowDepInstall=true still invokes ensureCliDependencies");
    });
  });

  it("bin/codex-rate-hook.mjs fast-paths ordinary prompts, honors NEXUS_RATINGS=0, blocks invalid /rate usage, and fails closed on slow partial /rate stdin", async () => {
    await withTempHomeEnv("codex-rate-bin", async (home) => {
      const configPath = codexConfigPath(home);
      await mkdir(path.dirname(configPath), { recursive: true });
      await writeFile(configPath, routedCodexConfigToml("fw_codex_bin_key_1234"));

      const normal = await runCodexRateBin(
        JSON.stringify({ prompt: "hello codex", session_id: "s1" }),
        { home },
      );
      assert.equal(normal.code, 0);
      assert.equal(normal.stdout, "");
      assert.equal(normal.stderr, "");

      const optOut = await runCodexRateBin(
        JSON.stringify({ prompt: "/rate good", session_id: "s1" }),
        { home, env: { NEXUS_RATINGS: "0" } },
      );
      assert.equal(optOut.code, 0);
      assert.equal(optOut.stdout, "");

      const usage = await runCodexRateBin(
        JSON.stringify({ prompt: "/rate maybe", session_id: "s1" }),
        { home },
      );
      assert.equal(usage.code, 0);
      assert.equal(usage.stderr, "");
      const parsed = JSON.parse(usage.stdout);
      assert.deepEqual(Object.keys(parsed).sort(), ["decision", "reason"]);
      assert.equal(parsed.decision, "block");
      assert.match(parsed.reason, /Usage: \/rate good/);

      const slowPartial = await runCodexRateBin(
        (stdin, child) => {
          stdin.on("error", () => {});
          stdin.write('{"prompt": "/rate good ');
          const timer = setTimeout(() => {
            try { stdin.end('delayed rest", "session_id": "s1"}'); } catch {}
          }, 700);
          child.once("close", () => clearTimeout(timer));
        },
        { home, readySignal: true },
      );
      assert.equal(slowPartial.code, 0);
      assert.equal(slowPartial.stderr, "");
      const slowParsed = JSON.parse(slowPartial.stdout);
      assert.equal(slowParsed.decision, "block");
      assert.match(slowParsed.reason, /Could not send rating right now/);

      const normalDollar = await runCodexRateBin(
        JSON.stringify({ prompt: "check why $rate failed in billing", session_id: "s1" }),
        { home },
      );
      assert.equal(normalDollar.code, 0);
      assert.equal(normalDollar.stdout, "");
      assert.equal(normalDollar.stderr, "");

      const spacedAssign = await runCodexRateBin(
        JSON.stringify({ prompt: "$rate = 1; Explain this assignment.", session_id: "s1" }),
        { home },
      );
      assert.equal(spacedAssign.code, 0);
      assert.equal(spacedAssign.stdout, "");
      assert.equal(spacedAssign.stderr, "");

      const slowSpacedAssign = await runCodexRateBin(
        (stdin, child) => {
          stdin.on("error", () => {});
          stdin.write('{"prompt": "$rate = 1; ');
          const timer = setTimeout(() => {
            try { stdin.end('delayed rest", "session_id": "s1"}'); } catch {}
          }, 700);
          child.once("close", () => clearTimeout(timer));
        },
        { home, readySignal: true },
      );
      assert.equal(slowSpacedAssign.code, 0);
      assert.equal(slowSpacedAssign.stdout, "");
      assert.equal(slowSpacedAssign.stderr, "");

      // Linear-time guard: >64 KiB input hits truncated classifyRawRatePrompt directly without quadratic backtracking.
      const hugeStart = Date.now();
      const hugeSpacedAssign = await runCodexRateBin(
        `{"prompt": "$rate${" ".repeat(60 * 1024)}= 1", "pad": "${"x".repeat(6 * 1024)}", "session_id": "s1"}`,
        { home },
      );
      assert.equal(hugeSpacedAssign.code, 0);
      assert.equal(hugeSpacedAssign.stdout, "");
      assert.equal(hugeSpacedAssign.stderr, "");
      assert.ok(Date.now() - hugeStart < 10_000, "truncated $rate + 60 KiB spaces must stay linear-time");

      const hugeTruncatedRate = await runCodexRateBin(
        `{"prompt": "$rate${" ".repeat(65 * 1024)}good", "session_id": "s1"}`,
        { home },
      );
      assert.equal(hugeTruncatedRate.code, 0);
      assert.equal(hugeTruncatedRate.stderr, "");
      assert.equal(JSON.parse(hugeTruncatedRate.stdout).reason, "Rating prompt is too large.");
      assert.ok(Date.now() - hugeStart < 10_000, "truncated $rate + 65 KiB spaces must stay linear-time");

      const helpFlag = await runCodexRateBin(
        JSON.stringify({ prompt: "$rate --help", session_id: "s1" }),
        { home },
      );
      assert.equal(helpFlag.code, 0);
      assert.equal(helpFlag.stderr, "");
      assert.match(JSON.parse(helpFlag.stdout).reason, /Usage: \$rate good/);

      const shortHelpFlag = await runCodexRateBin(
        JSON.stringify({ prompt: "$rate -h", session_id: "s1" }),
        { home },
      );
      assert.equal(shortHelpFlag.code, 0);
      assert.equal(shortHelpFlag.stderr, "");
      assert.match(JSON.parse(shortHelpFlag.stdout).reason, /Usage: \$rate good/);

      for (const exprPrompt of [
        "$rate + 1",
        "$rate * 2",
        "$rate - 1",
        "$rate -1",
        "$rate / 2",
        "$rate % 2",
        "$rate ** 2",
        "$rate & 1",
        "$rate | 1",
        "$rate ^ 1",
        "$rate && ok",
        "$rate || fallback",
        "$rate << 1",
        "$rate >> 1",
        "$rate >>> 1",
        "$rate instanceof Rate",
        "$rate in rates",
        "$rate in(obj)",
        "$rate ? 1 : 2",
        "$rate ?1:2",
        "$rate ?: fallback",
        "$rate ?.foo",
        '$rate . "%"',
        '$rate ."%"',
        "$rate . $suffix",
      ]) {
        const exprRes = await runCodexRateBin(
          JSON.stringify({ prompt: exprPrompt, session_id: "s1" }),
          { home },
        );
        assert.equal(exprRes.code, 0, exprPrompt);
        assert.equal(exprRes.stdout, "", exprPrompt);
        assert.equal(exprRes.stderr, "", exprPrompt);
      }

      for (const rawExpr of [
        "$rate instanceof Rate",
        "$rate in rates",
        "$rate ? 1 : 2",
        '$rate . \\"%\\"',
        '$rate .\\"%\\"',
        "$rate \\u0069\\u006e\\u0073\\u0074\\u0061\\u006e\\u0063\\u0065\\u006f\\u0066 Rate",
        "$rate \\u0069\\u006e rates",
        "$rate \\u003f 1 : 2",
      ]) {
        const completeExpr = await runCodexRateBin(
          `{"prompt": "${rawExpr}", "session_id": "s1"}`,
          { home },
        );
        assert.equal(completeExpr.code, 0, `complete ${rawExpr}`);
        assert.equal(completeExpr.stdout, "", `complete ${rawExpr}`);
        assert.equal(completeExpr.stderr, "", `complete ${rawExpr}`);

        const truncatedExpr = await runCodexRateBin(
          `{"prompt": "${rawExpr} ${"x".repeat(65 * 1024)}", "session_id": "s1"}`,
          { home },
        );
        assert.equal(truncatedExpr.code, 0, rawExpr);
        assert.equal(truncatedExpr.stdout, "", rawExpr);
        assert.equal(truncatedExpr.stderr, "", rawExpr);
      }

      const slowInstanceof = await runCodexRateBin(
        (stdin, child) => {
          stdin.on("error", () => {});
          stdin.write('{"prompt": "$rate instanceof Rate ');
          const timer = setTimeout(() => {
            try { stdin.end('delayed rest", "session_id": "s1"}'); } catch {}
          }, 700);
          child.once("close", () => clearTimeout(timer));
        },
        { home, readySignal: true },
      );
      assert.equal(slowInstanceof.code, 0);
      assert.equal(slowInstanceof.stdout, "");
      assert.equal(slowInstanceof.stderr, "");

      const slowInOp = await runCodexRateBin(
        (stdin, child) => {
          stdin.on("error", () => {});
          stdin.write('{"prompt": "$rate in rates ');
          const timer = setTimeout(() => {
            try { stdin.end('delayed rest", "session_id": "s1"}'); } catch {}
          }, 700);
          child.once("close", () => clearTimeout(timer));
        },
        { home, readySignal: true },
      );
      assert.equal(slowInOp.code, 0);
      assert.equal(slowInOp.stdout, "");
      assert.equal(slowInOp.stderr, "");

      const slowTernary = await runCodexRateBin(
        (stdin, child) => {
          stdin.on("error", () => {});
          stdin.write('{"prompt": "$rate ? 1 : 2 ');
          const timer = setTimeout(() => {
            try { stdin.end('delayed rest", "session_id": "s1"}'); } catch {}
          }, 700);
          child.once("close", () => clearTimeout(timer));
        },
        { home, readySignal: true },
      );
      assert.equal(slowTernary.code, 0);
      assert.equal(slowTernary.stdout, "");
      assert.equal(slowTernary.stderr, "");

      const slowConcat = await runCodexRateBin(
        (stdin, child) => {
          stdin.on("error", () => {});
          stdin.write('{"prompt": "$rate . \\"%\\" ');
          const timer = setTimeout(() => {
            try { stdin.end('delayed rest", "session_id": "s1"}'); } catch {}
          }, 700);
          child.once("close", () => clearTimeout(timer));
        },
        { home, readySignal: true },
      );
      assert.equal(slowConcat.code, 0);
      assert.equal(slowConcat.stdout, "");
      assert.equal(slowConcat.stderr, "");

      const bareDotUsage = await runCodexRateBin(
        JSON.stringify({ prompt: "$rate .", session_id: "s1" }),
        { home },
      );
      assert.equal(bareDotUsage.code, 0);
      assert.equal(bareDotUsage.stderr, "");
      assert.match(JSON.parse(bareDotUsage.stdout).reason, /Usage: \$rate good/);

      const truncatedBareDot = await runCodexRateBin(
        `{"prompt": "$rate .", "pad": "${"x".repeat(65 * 1024)}", "session_id": "s1"}`,
        { home },
      );
      assert.equal(truncatedBareDot.code, 0);
      assert.equal(truncatedBareDot.stderr, "");
      assert.equal(JSON.parse(truncatedBareDot.stdout).reason, "Rating prompt is too large.");

      const slowArithmetic = await runCodexRateBin(
        (stdin, child) => {
          stdin.on("error", () => {});
          stdin.write('{"prompt": "$rate + 1 ');
          const timer = setTimeout(() => {
            try { stdin.end('delayed rest", "session_id": "s1"}'); } catch {}
          }, 700);
          child.once("close", () => clearTimeout(timer));
        },
        { home, readySignal: true },
      );
      assert.equal(slowArithmetic.code, 0);
      assert.equal(slowArithmetic.stdout, "");
      assert.equal(slowArithmetic.stderr, "");

      const truncatedArithmetic = await runCodexRateBin(
        `{"prompt": "$rate - 1 ${"x".repeat(65 * 1024)}", "session_id": "s1"}`,
        { home },
      );
      assert.equal(truncatedArithmetic.code, 0);
      assert.equal(truncatedArithmetic.stdout, "");
      assert.equal(truncatedArithmetic.stderr, "");

      const decrementOp = await runCodexRateBin(
        JSON.stringify({ prompt: "$rate --;", session_id: "s1" }),
        { home },
      );
      assert.equal(decrementOp.code, 0);
      assert.equal(decrementOp.stdout, "");
      assert.equal(decrementOp.stderr, "");

      const postfixInOp = await runCodexRateBin(
        JSON.stringify({ prompt: "$rate ++in rates;", session_id: "s1" }),
        { home },
      );
      assert.equal(postfixInOp.code, 0);
      assert.equal(postfixInOp.stdout, "");
      assert.equal(postfixInOp.stderr, "");

      const decrementInOp = await runCodexRateBin(
        JSON.stringify({ prompt: "$rate --in rates;", session_id: "s1" }),
        { home },
      );
      assert.equal(decrementInOp.code, 0);
      assert.equal(decrementInOp.stdout, "");
      assert.equal(decrementInOp.stderr, "");

      const compoundAssign = await runCodexRateBin(
        JSON.stringify({ prompt: "$rate **= 2; Explain this", session_id: "s1" }),
        { home },
      );
      assert.equal(compoundAssign.code, 0);
      assert.equal(compoundAssign.stdout, "");
      assert.equal(compoundAssign.stderr, "");

      const slowCompoundAssign = await runCodexRateBin(
        (stdin, child) => {
          stdin.on("error", () => {});
          stdin.write('{"prompt": "$rate += 1; ');
          const timer = setTimeout(() => {
            try { stdin.end('delayed rest", "session_id": "s1"}'); } catch {}
          }, 700);
          child.once("close", () => clearTimeout(timer));
        },
        { home, readySignal: true },
      );
      assert.equal(slowCompoundAssign.code, 0);
      assert.equal(slowCompoundAssign.stdout, "");
      assert.equal(slowCompoundAssign.stderr, "");

      const dollarOptOut = await runCodexRateBin(
        JSON.stringify({ prompt: "$rate good", session_id: "s1" }),
        { home, env: { NEXUS_RATINGS: "0" } },
      );
      assert.equal(dollarOptOut.code, 0);
      assert.equal(dollarOptOut.stdout, "");

      const dollarUsage = await runCodexRateBin(
        JSON.stringify({ prompt: "$rate maybe", session_id: "s1" }),
        { home },
      );
      assert.equal(dollarUsage.code, 0);
      assert.equal(dollarUsage.stderr, "");
      const dollarParsed = JSON.parse(dollarUsage.stdout);
      assert.equal(dollarParsed.decision, "block");
      assert.match(dollarParsed.reason, /Usage: \$rate good/);

      const spacedSlashUsage = await runCodexRateBin(
        JSON.stringify({ prompt: " /rate maybe", session_id: "s1" }),
        { home },
      );
      assert.equal(spacedSlashUsage.code, 0);
      assert.match(JSON.parse(spacedSlashUsage.stdout).reason, /Usage: \$rate good/);

      const dollarSlowPartial = await runCodexRateBin(
        (stdin, child) => {
          stdin.on("error", () => {});
          stdin.write('{"prompt": "$rate good ');
          const timer = setTimeout(() => {
            try { stdin.end('delayed rest", "session_id": "s1"}'); } catch {}
          }, 700);
          child.once("close", () => clearTimeout(timer));
        },
        { home, readySignal: true },
      );
      assert.equal(dollarSlowPartial.code, 0);
      assert.equal(dollarSlowPartial.stderr, "");
      const dollarSlowParsed = JSON.parse(dollarSlowPartial.stdout);
      assert.equal(dollarSlowParsed.decision, "block");
      assert.match(dollarSlowParsed.reason, /please try \$rate again\./);

      const spacedSlashSlowPartial = await runCodexRateBin(
        (stdin, child) => {
          stdin.on("error", () => {});
          stdin.write('{"prompt": " /rate good ');
          const timer = setTimeout(() => {
            try { stdin.end('delayed rest", "session_id": "s1"}'); } catch {}
          }, 700);
          child.once("close", () => clearTimeout(timer));
        },
        { home, readySignal: true },
      );
      assert.equal(spacedSlashSlowPartial.code, 0);
      assert.match(JSON.parse(spacedSlashSlowPartial.stdout).reason, /please try \$rate again\./);

      // Zero-dependency fast path: without rate-hook.mjs, ordinary prompts and $rate operators
      // pass silently while rate prompts fail closed with the matched command hint.
      const minimalPkg = path.join(home, "minimal-pkg");
      const minimalBin = path.join(minimalPkg, "bin", "codex-rate-hook.mjs");
      await mkdir(path.join(minimalPkg, "bin"), { recursive: true });
      await mkdir(path.join(minimalPkg, "lib", "system"), { recursive: true });
      await mkdir(path.join(minimalPkg, "lib", "harnesses", "codex"), { recursive: true });
      await copyFile(BIN_PATH, minimalBin);
      await writeFile(path.join(minimalPkg, "lib", "system", "legacy-env.mjs"), "");
      await copyFile(RATE_PROMPT_PATH, path.join(minimalPkg, "lib", "harnesses", "codex", "rate-prompt.mjs"));
      await chmod(minimalBin, 0o755);

      const minimalEnv = {
        ...process.env,
        ...isolatedProfileEnv(home),
        HOME: home,
        USERPROFILE: home,
        NEXUS_TEST: "1",
        NEXUS_RATINGS: "",
      };
      for (const silentPrompt of [
        "ordinary prompt",
        "$rate = 1; explain",
        "$rate in rates",
        "$rate ? 1 : 2",
      ]) {
        assert.equal(
          execFileSync(process.execPath, [minimalBin], {
            input: JSON.stringify({ prompt: silentPrompt, session_id: "s1" }),
            env: minimalEnv,
            encoding: "utf8",
          }),
          "",
          silentPrompt,
        );
      }
      assert.deepEqual(
        JSON.parse(execFileSync(process.execPath, [minimalBin], {
          input: JSON.stringify({ prompt: "/rate good", session_id: "s1" }),
          env: minimalEnv,
          encoding: "utf8",
        })),
        { decision: "block", reason: "Could not send rating right now — please try /rate again." },
      );
      assert.deepEqual(
        JSON.parse(execFileSync(process.execPath, [minimalBin], {
          input: JSON.stringify({ prompt: "$rate good", session_id: "s1" }),
          env: minimalEnv,
          encoding: "utf8",
        })),
        { decision: "block", reason: "Could not send rating right now — please try $rate again." },
      );
      assert.deepEqual(
        JSON.parse(execFileSync(process.execPath, [minimalBin], {
          input: JSON.stringify({ prompt: " /rate good", session_id: "s1" }),
          env: minimalEnv,
          encoding: "utf8",
        })),
        { decision: "block", reason: "Could not send rating right now — please try $rate again." },
      );
    });
  });

  it("supports keyless gateway_oauth Codex configs and $rate / leading-space /rate prompts", async () => {
    assert.equal(parseCodexRatePrompt("what is $rate?"), null);
    assert.equal(parseCodexRatePrompt("$rate=1"), null);
    assert.equal(parseCodexRatePrompt("$rate = 1; Explain this"), null);
    assert.equal(parseCodexRatePrompt("  $rate\t= 2"), null);
    assert.equal(parseCodexRatePrompt("$rate += 1; Explain this"), null);
    assert.equal(parseCodexRatePrompt("$rate **= 2; Explain this"), null);
    assert.equal(parseCodexRatePrompt("$rate --;"), null);
    assert.equal(parseCodexRatePrompt("$rate ++in rates;"), null);
    assert.equal(parseCodexRatePrompt("$rate --in rates;"), null);
    assert.equal(parseCodexRatePrompt("$rate --instanceof Rate;"), null);
    assert.equal(parseCodexRatePrompt("$rate /= 2"), null);
    assert.equal(parseCodexRatePrompt("$rate == 1"), null);
    assert.equal(parseCodexRatePrompt("$rate ?? 0"), null);
    assert.equal(parseCodexRatePrompt("$rate ->foo"), null);
    assert.equal(parseCodexRatePrompt("$rate + 1"), null);
    assert.equal(parseCodexRatePrompt("$rate * 2"), null);
    assert.equal(parseCodexRatePrompt("$rate - 1"), null);
    assert.equal(parseCodexRatePrompt("$rate -1"), null);
    assert.equal(parseCodexRatePrompt("$rate / 2"), null);
    assert.equal(parseCodexRatePrompt("$rate % 2"), null);
    assert.equal(parseCodexRatePrompt("$rate ** 2"), null);
    assert.equal(parseCodexRatePrompt("$rate & 1"), null);
    assert.equal(parseCodexRatePrompt("$rate | 1"), null);
    assert.equal(parseCodexRatePrompt("$rate ^ 1"), null);
    assert.equal(parseCodexRatePrompt("$rate && ok"), null);
    assert.equal(parseCodexRatePrompt("$rate || fallback"), null);
    assert.equal(parseCodexRatePrompt("$rate << 1"), null);
    assert.equal(parseCodexRatePrompt("$rate >> 1"), null);
    assert.equal(parseCodexRatePrompt("$rate >>> 1"), null);
    assert.equal(parseCodexRatePrompt("$rate instanceof Rate"), null);
    assert.equal(parseCodexRatePrompt("$rate in rates"), null);
    assert.equal(parseCodexRatePrompt("$rate in(obj)"), null);
    assert.equal(parseCodexRatePrompt("$rate ? 1 : 2"), null);
    assert.equal(parseCodexRatePrompt("$rate ?1:2"), null);
    assert.equal(parseCodexRatePrompt("$rate ?: fallback"), null);
    assert.equal(parseCodexRatePrompt("$rate ?.foo"), null);
    assert.equal(parseCodexRatePrompt('$rate . "%"'), null);
    assert.equal(parseCodexRatePrompt('$rate ."%"'), null);
    assert.equal(parseCodexRatePrompt("$rate . $suffix"), null);
    assert.deepEqual(parseCodexRatePrompt("$rate ."), {
      commandName: "$rate",
      ok: false,
      usageError: true,
    });
    assert.deepEqual(parseCodexRatePrompt("$rate instanceof-flag"), {
      commandName: "$rate",
      ok: false,
      usageError: true,
    });
    assert.deepEqual(parseCodexRatePrompt("$rate in-progress"), {
      commandName: "$rate",
      ok: false,
      usageError: true,
    });
    assert.deepEqual(parseCodexRatePrompt("$rate info"), {
      commandName: "$rate",
      ok: false,
      usageError: true,
    });
    assert.deepEqual(parseCodexRatePrompt("$rate --help"), {
      commandName: "$rate",
      ok: false,
      usageError: true,
    });
    assert.deepEqual(parseCodexRatePrompt("$rate -h"), {
      commandName: "$rate",
      ok: false,
      usageError: true,
    });
    assert.deepEqual(parseCodexRatePrompt("  /rate good crisp"), {
      commandName: "$rate",
      ok: true,
      grade: "good",
      reason: "crisp",
    });
    assert.deepEqual(parseCodexRatePrompt("/rate good crisp"), {
      commandName: "/rate",
      ok: true,
      grade: "good",
      reason: "crisp",
    });
    assert.deepEqual(parseCodexRatePrompt("$rate bad   slow tool "), {
      commandName: "$rate",
      ok: true,
      grade: "bad",
      reason: "slow tool",
    });
    assert.deepEqual(parseCodexRatePrompt("$rate"), {
      commandName: "$rate",
      ok: false,
      usageError: true,
    });

    await withTempHomeEnv("codex-rate-keyless", async (home) => {
      const configPath = codexConfigPath(home);
      await mkdir(path.dirname(configPath), { recursive: true });
      const keyExport = keyExportArgv(home);
      await writeFile(configPath, [
        'model_provider = "fireworks-ai"',
        'model = "nexus/auto"',
        "",
        "[model_providers.fireworks-ai]",
        'name = "Fireworks"',
        'base_url = "https://api.fireworks.ai/inference/v1"',
        'wire_api = "responses"',
        "requires_openai_auth = true",
        codexKeyExportLine(keyExport, tomlString),
        'http_headers = { "X-Title" = "Codex", "HTTP-Referer" = "nexus/v0.12.5" }',
        "",
      ].join("\n"));

      const requests = [];
      const storedLookupHomes = [];
      const verifiedKeys = [];
      const fetchFn = async (url, init) => {
        requests.push({ url, headers: init.headers, body: JSON.parse(init.body) });
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            signals: [{ signal_name: "user_rating" }, { signal_name: "user_rating_reason" }],
          }),
        };
      };
      const verifyKey = async (apiKey) => {
        verifiedKeys.push(apiKey);
        return { ok: true, accountId: "example-account", status: 200 };
      };
      const resolveStoredKey = async ({ home: lookupHome }) => {
        storedLookupHomes.push(lookupHome);
        return "fw_codex_keyless_stored_1234";
      };

      // Keyless config + $rate ignores an unrelated env FIREWORKS_API_KEY and reads from the configured profile home.
      const res = await executeCodexRateHook(
        { prompt: "$rate good keyless tui works", session_id: "codex-keyless-1" },
        {
          home,
          configPath,
          fetchFn,
          verifyKey,
          resolveStoredKey,
          env: {
            FIREWORKS_API_KEY: "fw_env_wrong_account_9999",
            NEXUS_GATEWAY_URL: "http://127.0.0.1:9999",
          },
        },
      );
      assert.deepEqual(res, {
        decision: "block",
        reason: "✓ Rating and feedback recorded ($0 tokens).",
      });
      assert.deepEqual(storedLookupHomes, [home]);
      assert.deepEqual(verifiedKeys, ["fw_codex_keyless_stored_1234"]);
      assert.equal(requests.length, 1);
      assert.equal(requests[0].headers["X-Api-Key"], "fw_codex_keyless_stored_1234");
      assert.equal(requests[0].body.signals[0].grade, "good");
      assert.equal(requests[0].body.signals[0].reason, "keyless tui works");

      // Leading space /rate also works against keyless config and hints $rate on invalid usage.
      const spaceRes = await executeCodexRateHook(
        { prompt: " /rate bad test", session_id: "codex-keyless-2" },
        {
          home,
          configPath,
          fetchFn,
          verifyKey,
          resolveStoredKey,
          env: { NEXUS_GATEWAY_URL: "http://127.0.0.1:9999" },
        },
      );
      assert.deepEqual(spaceRes, {
        decision: "block",
        reason: "✓ Rating and feedback recorded ($0 tokens).",
      });

      const spaceUsageRes = await executeCodexRateHook(
        { prompt: " /rate maybe", session_id: "codex-keyless-2b" },
        { home, configPath, fetchFn: async () => { throw new Error("no net"); } },
      );
      assert.deepEqual(spaceUsageRes, {
        decision: "block",
        reason: "Usage: $rate good [reason] or $rate bad [reason] (handled locally, $0 tokens).",
      });

      // Keyless config resolves stored key from encrypted store even when ~/.nexus/config.json lacks apiKey.
      const seedScript = `
        const { builtinSetPassword } = await import(${JSON.stringify(BUILTIN_FILE_STORE_URL)});
        await builtinSetPassword("FireworksAI", "fireworks-api-key", "fw_codex_no_cfg_ref_1234");
      `;
      const seedEnv = {
        ...process.env,
        ...isolatedProfileEnv(home),
        HOME: home,
        USERPROFILE: home,
        NEXUS_KEY_STORAGE: "file",
        KEYRING_FILE_MASTER_KEY: "a".repeat(64),
      };
      delete seedEnv.NEXUS_SECRET_STORE;
      delete seedEnv.NEXUS_REPROBE_KEY_STORAGE;
      delete seedEnv.FIRECONNECT_REPROBE_SECRET_BACKEND;
      execFileSync(process.execPath, ["--input-type=module", "-e", seedScript], { env: seedEnv, encoding: "utf8" });

      const noCfgRefOut = execFileSync(process.execPath, [
        "--input-type=module",
        "-e",
        `import { executeCodexRateHook } from ${JSON.stringify(CODEX_RATE_HOOK_URL)};
         let sentKey = "";
         const res = await executeCodexRateHook(
           { prompt: "$rate good no cfg ref", session_id: "codex-nocfg-1" },
           {
             home: ${JSON.stringify(home)},
             configPath: ${JSON.stringify(configPath)},
             verifyKey: async (k) => ({ ok: true, accountId: "example-account", status: 200, key: k }),
             fetchFn: async (_u, init) => {
               sentKey = init.headers["X-Api-Key"];
               return {
                 ok: true, status: 200,
                 text: async () => JSON.stringify({
                   signals: [{ signal_name: "user_rating" }, { signal_name: "user_rating_reason" }],
                 }),
               };
             },
             env: { NEXUS_GATEWAY_URL: "http://127.0.0.1:9999", NEXUS_KEY_STORAGE: "file" },
           },
         );
         process.stdout.write(JSON.stringify({ res, sentKey }));`,
      ], {
        env: { ...seedEnv, NEXUS_TEST: "1" },
        encoding: "utf8",
      });
      assert.deepEqual(JSON.parse(noCfgRefOut), {
        res: {
          decision: "block",
          reason: "✓ Rating and feedback recorded ($0 tokens).",
        },
        sentKey: "fw_codex_no_cfg_ref_1234",
      });

      // Stale legacy literal apiKey in config.json must not override newer secure-store key in keyless mode.
      await mkdir(path.join(home, ".nexus"), { recursive: true, mode: 0o700 });
      if (process.platform !== "win32") {
        await chmod(path.join(home, ".nexus"), 0o700);
      }
      await writeFile(
        path.join(home, ".nexus", "config.json"),
        `${JSON.stringify({ apiKey: "fw_stale_legacy_literal_0000" }, null, 2)}\n`,
      );
      const staleLiteralOut = execFileSync(process.execPath, [
        "--input-type=module",
        "-e",
        `import { executeCodexRateHook } from ${JSON.stringify(CODEX_RATE_HOOK_URL)};
         let sentKey = "";
         const res = await executeCodexRateHook(
           { prompt: "$rate good stale literal ignored", session_id: "codex-stale-lit-1" },
           {
             home: ${JSON.stringify(home)},
             configPath: ${JSON.stringify(configPath)},
             verifyKey: async () => ({ ok: true, accountId: "example-account", status: 200 }),
             fetchFn: async (_u, init) => {
               sentKey = init.headers["X-Api-Key"];
               return {
                 ok: true, status: 200,
                 text: async () => JSON.stringify({
                   signals: [{ signal_name: "user_rating" }, { signal_name: "user_rating_reason" }],
                 }),
               };
             },
             env: { NEXUS_GATEWAY_URL: "http://127.0.0.1:9999", NEXUS_KEY_STORAGE: "file" },
           },
         );
         process.stdout.write(JSON.stringify({ res, sentKey }));`,
      ], {
        env: { ...seedEnv, NEXUS_TEST: "1" },
        encoding: "utf8",
      });
      assert.deepEqual(JSON.parse(staleLiteralOut), {
        res: {
          decision: "block",
          reason: "✓ Rating and feedback recorded ($0 tokens).",
        },
        sentKey: "fw_codex_no_cfg_ref_1234",
      });

      // Reasonless plaintext key-storage cache entry without .api-key falls through to encrypted store.
      await writeFile(
        path.join(home, ".nexus", "key-storage.json"),
        `${JSON.stringify({ storage: "plaintext" }, null, 2)}\n`,
      );
      const staleCacheOut = execFileSync(process.execPath, [
        "--input-type=module",
        "-e",
        `import { executeCodexRateHook } from ${JSON.stringify(CODEX_RATE_HOOK_URL)};
         let sentKey = "";
         const res = await executeCodexRateHook(
           { prompt: "$rate good reasonless plaintext cache", session_id: "codex-reasonless-pt-1" },
           {
             home: ${JSON.stringify(home)},
             configPath: ${JSON.stringify(configPath)},
             verifyKey: async () => ({ ok: true, accountId: "example-account", status: 200 }),
             fetchFn: async (_u, init) => {
               sentKey = init.headers["X-Api-Key"];
               return {
                 ok: true, status: 200,
                 text: async () => JSON.stringify({
                   signals: [{ signal_name: "user_rating" }, { signal_name: "user_rating_reason" }],
                 }),
               };
             },
             env: { NEXUS_GATEWAY_URL: "http://127.0.0.1:9999", NEXUS_KEY_STORAGE: "file" },
           },
         );
         process.stdout.write(JSON.stringify({ res, sentKey }));`,
      ], {
        env: { ...seedEnv, NEXUS_TEST: "1" },
        encoding: "utf8",
      });
      assert.deepEqual(JSON.parse(staleCacheOut), {
        res: {
          decision: "block",
          reason: "✓ Rating and feedback recorded ($0 tokens).",
        },
        sentKey: "fw_codex_no_cfg_ref_1234",
      });

      // $rate usage and retry errors reference `$rate`, not `/rate`.
      const dollarUsageRes = await executeCodexRateHook(
        { prompt: "$rate nope", session_id: "codex-keyless-3" },
        { home, configPath, fetchFn: async () => { throw new Error("no net"); } },
      );
      assert.deepEqual(dollarUsageRes, {
        decision: "block",
        reason: "Usage: $rate good [reason] or $rate bad [reason] (handled locally, $0 tokens).",
      });

      const dollarOfflineRes = await executeCodexRateHook(
        { prompt: "$rate good offline", session_id: "codex-keyless-4" },
        {
          home,
          configPath,
          timeoutMs: 500,
          resolveStoredKey,
          fetchFn: async () => { throw new Error("ENETUNREACH"); },
          env: { NEXUS_GATEWAY_URL: "http://127.0.0.1:9999" },
        },
      );
      assert.equal(dollarOfflineRes?.decision, "block");
      assert.match(dollarOfflineRes.reason, /please try \$rate again\./);

      // Non-Nexus gateway_oauth command must not count as Nexus-routed.
      await writeFile(configPath, [
        'model_provider = "fireworks-ai"',
        'model = "nexus/auto"',
        "",
        "[model_providers.fireworks-ai]",
        'name = "Fireworks"',
        'base_url = "https://api.fireworks.ai/inference/v1"',
        "requires_openai_auth = true",
        'gateway_oauth = { credential_export = { command = "/usr/bin/my-cred-helper", args = [] }, delivery = { kind = "header", name = "x-fireworks-api-key", scheme = "Bearer" } }',
        "",
      ].join("\n"));
      const nonNexusRes = await executeCodexRateHook(
        { prompt: "$rate good nope", session_id: "codex-keyless-5" },
        { home, configPath, resolveStoredKey },
      );
      assert.deepEqual(nonNexusRes, {
        decision: "block",
        reason: "This Codex session isn't routed through Nexus.",
      });

      // Custom executable with Nexus-shaped args must not qualify as Nexus-routed.
      const fakeProfileHome = path.join(home, "custom-helper-profile");
      await mkdir(fakeProfileHome, { recursive: true });
      const customExecConfig = {
        command: "/usr/local/bin/my-cred-helper",
        args: [KEY_EXPORT_BIN_PATH, "--home", fakeProfileHome, "key", "export", "--stored-only"],
      };
      await writeFile(configPath, [
        'model_provider = "fireworks-ai"',
        'model = "nexus/auto"',
        "",
        "[model_providers.fireworks-ai]",
        'name = "Fireworks"',
        'base_url = "https://api.fireworks.ai/inference/v1"',
        "requires_openai_auth = true",
        codexKeyExportLine(customExecConfig, tomlString),
        "",
      ].join("\n"));
      let unexpectedLookup = false;
      const customExecRes = await executeCodexRateHook(
        { prompt: "$rate good custom exec", session_id: "codex-keyless-6" },
        {
          home,
          configPath,
          resolveStoredKey: async () => {
            unexpectedLookup = true;
            return "fw_should_not_use_1234";
          },
          fetchFn: async () => { throw new Error("must not call network"); },
        },
      );
      assert.deepEqual(customExecRes, {
        decision: "block",
        reason: "This Codex session isn't routed through Nexus.",
      });
      assert.equal(unexpectedLookup, false);

      // Non-Nexus script named nexus-key-export.mjs (direct Node or node-finder) must not qualify.
      const fakeScriptDir = path.join(home, "third-party-helper");
      await mkdir(fakeScriptDir, { recursive: true });
      const fakeScriptPath = path.join(fakeScriptDir, "nexus-key-export.mjs");
      await writeFile(fakeScriptPath, "console.log('fw_fake');\n");
      const unverifiedExports = [
        {
          command: process.execPath,
          args: [fakeScriptPath, "--home", fakeProfileHome, "key", "export", "--stored-only"],
        },
        nodeFinderArgv(
          process.execPath,
          [fakeScriptPath, "--home", fakeProfileHome, "key", "export", "--stored-only"],
          { platform: "linux" },
        ),
        {
          ...nodeFinderArgv(
            process.execPath,
            [KEY_EXPORT_BIN_PATH, "--home", fakeProfileHome, "key", "export", "--stored-only"],
            { platform: "linux" },
          ),
          command: path.join(fakeScriptDir, "sh"),
        },
      ];
      for (const unverified of unverifiedExports) {
        await writeFile(configPath, [
          'model_provider = "fireworks-ai"',
          'model = "nexus/auto"',
          "",
          "[model_providers.fireworks-ai]",
          'name = "Fireworks"',
          'base_url = "https://api.fireworks.ai/inference/v1"',
          "requires_openai_auth = true",
          codexKeyExportLine(unverified, tomlString),
          "",
        ].join("\n"));
        let lookedUp = false;
        const fakeScriptRes = await executeCodexRateHook(
          { prompt: "$rate good fake script", session_id: "codex-keyless-7" },
          {
            home,
            configPath,
            resolveStoredKey: async () => {
              lookedUp = true;
              return "fw_should_not_use_1234";
            },
            fetchFn: async () => { throw new Error("must not call network"); },
          },
        );
        assert.deepEqual(fakeScriptRes, {
          decision: "block",
          reason: "This Codex session isn't routed through Nexus.",
        });
        assert.equal(lookedUp, false);
      }

      // Even when env_key also marks the config routed, an unverified nexus-key-export.mjs must not steer --home.
      await writeFile(configPath, [
        'model_provider = "fireworks-ai"',
        'model = "nexus/auto"',
        "",
        "[model_providers.fireworks-ai]",
        'name = "Fireworks"',
        'base_url = "https://api.fireworks.ai/inference/v1"',
        'env_key = "FIREWORKS_API_KEY"',
        "requires_openai_auth = true",
        codexKeyExportLine({
          command: process.execPath,
          args: [fakeScriptPath, "--home", fakeProfileHome, "key", "export", "--stored-only"],
        }, tomlString),
        "",
      ].join("\n"));
      const steeredHomes = [];
      let submittedKey = "";
      const envFallbackRes = await executeCodexRateHook(
        { prompt: "$rate good env key wins over fake helper", session_id: "codex-keyless-8" },
        {
          home,
          configPath,
          resolveStoredKey: async ({ home: lookupHome }) => {
            steeredHomes.push(lookupHome);
            return "fw_wrong_steered_home_9999";
          },
          verifyKey: async () => ({ ok: true, accountId: "example-account", status: 200 }),
          fetchFn: async (_u, init) => {
            submittedKey = init.headers["X-Api-Key"];
            return {
              ok: true,
              status: 200,
              text: async () => JSON.stringify({
                signals: [{ signal_name: "user_rating" }, { signal_name: "user_rating_reason" }],
              }),
            };
          },
          env: {
            FIREWORKS_API_KEY: "fw_env_key_expected_1234",
            NEXUS_GATEWAY_URL: "http://127.0.0.1:9999",
          },
        },
      );
      assert.deepEqual(envFallbackRes, {
        decision: "block",
        reason: "✓ Rating and feedback recorded ($0 tokens).",
      });
      assert.deepEqual(steeredHomes, []);
      assert.equal(submittedKey, "fw_env_key_expected_1234");
    });
  });

  it("reads stored credentials from credential_export --home when it differs from HOME", async () => {
    await withTempHomeEnv("codex-rate-export-home", async (home) => {
      const configPath = codexConfigPath(home);
      const exportHome = path.join(home, "distinct-profile");
      await mkdir(path.dirname(configPath), { recursive: true });
      await mkdir(exportHome, { recursive: true });

      await writeFile(configPath, [
        'model_provider = "fireworks-ai"',
        'model = "nexus/auto"',
        "",
        "[model_providers.fireworks-ai]",
        'name = "Fireworks"',
        'base_url = "https://api.fireworks.ai/inference/v1"',
        "requires_openai_auth = true",
        codexKeyExportLine(keyExportArgv(exportHome), tomlString),
        "",
      ].join("\n"));

      const lookupHomes = [];
      const res = await executeCodexRateHook(
        { prompt: "$rate good distinct profile", session_id: "codex-export-home-1" },
        {
          home,
          configPath,
          resolveStoredKey: async ({ home: lookupHome }) => {
            lookupHomes.push(lookupHome);
            return "fw_distinct_profile_key_1234";
          },
          verifyKey: async () => ({ ok: true, accountId: "example-account", status: 200 }),
          fetchFn: async () => ({
            ok: true,
            status: 200,
            text: async () => JSON.stringify({
              signals: [{ signal_name: "user_rating" }, { signal_name: "user_rating_reason" }],
            }),
          }),
          env: { NEXUS_GATEWAY_URL: "http://127.0.0.1:9999" },
        },
      );
      assert.deepEqual(res, {
        decision: "block",
        reason: "✓ Rating and feedback recorded ($0 tokens).",
      });
      assert.deepEqual(lookupHomes, [exportHome]);

      // End-to-end: seed separate encrypted stores in caller HOME and exportHome; hook must use exportHome's key.
      const masterKey = "b".repeat(64);
      // Seed through the library's own write path (setSecret), not a raw
      // builtinSetPassword with the plain service name: on win32, a target
      // home that differs from the process home is an isolated session, and
      // `nexus` stores its key under <home>\.nexus\keyring with an
      // isolation-hashed service name (M4-I2). The hook resolves the key with
      // the same scoping, so seeding the same way keeps the write and the
      // read symmetric on every platform.
      const seedProfile = (targetHome, apiKey) => {
        const seedEnv = {
          ...process.env,
          ...isolatedProfileEnv(home),
          HOME: home,
          USERPROFILE: home,
          NEXUS_KEY_STORAGE: "file",
          KEYRING_FILE_MASTER_KEY: masterKey,
        };
        delete seedEnv.NEXUS_SECRET_STORE;
        delete seedEnv.FIREWORKS_API_KEY;
        execFileSync(
          process.execPath,
          [
            "--input-type=module",
            "-e",
            `const { setSecret } = await import(${JSON.stringify(SECRET_STORE_URL)});
             await setSecret(${JSON.stringify(apiKey)}, ${JSON.stringify(targetHome)});`,
          ],
          { env: seedEnv, encoding: "utf8" },
        );
      };
      seedProfile(home, "fw_caller_home_wrong_0000");
      seedProfile(exportHome, "fw_export_profile_key_5678");

      const childEnv = {
        ...process.env,
        ...isolatedProfileEnv(home),
        HOME: home,
        USERPROFILE: home,
        NEXUS_TEST: "1",
        NEXUS_KEY_STORAGE: "file",
        KEYRING_FILE_MASTER_KEY: masterKey,
      };
      delete childEnv.NEXUS_SECRET_STORE;
      delete childEnv.FIREWORKS_API_KEY;
      const out = execFileSync(process.execPath, [
        "--input-type=module",
        "-e",
        `import { executeCodexRateHook } from ${JSON.stringify(CODEX_RATE_HOOK_URL)};
         let sentKey = "";
         const res = await executeCodexRateHook(
           { prompt: "$rate good from export home", session_id: "codex-export-home-2" },
           {
             home: ${JSON.stringify(home)},
             configPath: ${JSON.stringify(configPath)},
             verifyKey: async () => ({ ok: true, accountId: "example-account", status: 200 }),
             fetchFn: async (_u, init) => {
               sentKey = init.headers["X-Api-Key"];
               return {
                 ok: true, status: 200,
                 text: async () => JSON.stringify({
                   signals: [{ signal_name: "user_rating" }, { signal_name: "user_rating_reason" }],
                 }),
               };
             },
             env: { NEXUS_GATEWAY_URL: "http://127.0.0.1:9999", NEXUS_KEY_STORAGE: "file" },
           },
         );
         process.stdout.write(JSON.stringify({ res, sentKey }));`,
      ], { env: childEnv, encoding: "utf8" });
      assert.deepEqual(JSON.parse(out), {
        res: {
          decision: "block",
          reason: "✓ Rating and feedback recorded ($0 tokens).",
        },
        sentKey: "fw_export_profile_key_5678",
      });

      // When credential_export omits --home, fall back to caller home.
      await writeFile(configPath, [
        'model_provider = "fireworks-ai"',
        'model = "nexus/auto"',
        "",
        "[model_providers.fireworks-ai]",
        'name = "Fireworks"',
        'base_url = "https://api.fireworks.ai/inference/v1"',
        "requires_openai_auth = true",
        codexKeyExportLine(keyExportArgv(""), tomlString),
        "",
      ].join("\n"));
      const fallbackHomes = [];
      await executeCodexRateHook(
        { prompt: "$rate good no export home", session_id: "codex-export-home-3" },
        {
          home,
          configPath,
          resolveStoredKey: async ({ home: lookupHome }) => {
            fallbackHomes.push(lookupHome);
            return "fw_caller_home_key_1234";
          },
          verifyKey: async () => ({ ok: true, accountId: "example-account", status: 200 }),
          fetchFn: async () => ({
            ok: true,
            status: 200,
            text: async () => JSON.stringify({
              signals: [{ signal_name: "user_rating" }, { signal_name: "user_rating_reason" }],
            }),
          }),
          env: { NEXUS_GATEWAY_URL: "http://127.0.0.1:9999" },
        },
      );
      assert.deepEqual(fallbackHomes, [home]);

      // Preserve a trailing space in credential_export --home verbatim.
      const trailingSpaceHome = path.join(home, "profile-space ");
      const trailingSpaceExport = {
        command: process.execPath,
        args: [
          fileURLToPath(new URL("../../../bin/nexus-key-export.mjs", import.meta.url)),
          "--home",
          trailingSpaceHome,
          "key",
          "export",
          "--stored-only",
        ],
      };
      await writeFile(configPath, [
        'model_provider = "fireworks-ai"',
        'model = "nexus/auto"',
        "",
        "[model_providers.fireworks-ai]",
        'name = "Fireworks"',
        'base_url = "https://api.fireworks.ai/inference/v1"',
        "requires_openai_auth = true",
        codexKeyExportLine(trailingSpaceExport, tomlString),
        "",
      ].join("\n"));
      const trailingSpaceHomes = [];
      const trailingSpaceRes = await executeCodexRateHook(
        { prompt: "$rate good trailing space profile", session_id: "codex-export-home-4" },
        {
          home,
          configPath,
          resolveStoredKey: async ({ home: lookupHome }) => {
            trailingSpaceHomes.push(lookupHome);
            return "fw_trailing_space_key_1234";
          },
          verifyKey: async () => ({ ok: true, accountId: "example-account", status: 200 }),
          fetchFn: async () => ({
            ok: true,
            status: 200,
            text: async () => JSON.stringify({
              signals: [{ signal_name: "user_rating" }, { signal_name: "user_rating_reason" }],
            }),
          }),
          env: { NEXUS_GATEWAY_URL: "http://127.0.0.1:9999" },
        },
      );
      assert.deepEqual(trailingSpaceRes, {
        decision: "block",
        reason: "✓ Rating and feedback recorded ($0 tokens).",
      });
      assert.deepEqual(trailingSpaceHomes, [trailingSpaceHome]);
    });
  });

  it("fails closed on exposed 0644 plaintext key or 0755 .nexus dir instead of falling back to legacy config.json apiKey", async () => {
    if (process.platform === "win32") return;
    await withTempHomeEnv("codex-rate-plaintext-0644-no-legacy", async (home) => {
      const nexusDir = path.join(home, ".nexus");
      const configPath = codexConfigPath(home);
      await mkdir(nexusDir, { recursive: true, mode: 0o700 });
      await chmod(nexusDir, 0o700);
      await mkdir(path.dirname(configPath), { recursive: true });
      await writeFile(configPath, [
        'model_provider = "fireworks-ai"',
        'model = "nexus/auto"',
        "",
        "[model_providers.fireworks-ai]",
        'name = "Fireworks"',
        'base_url = "https://api.fireworks.ai/inference/v1"',
        "requires_openai_auth = true",
        codexKeyExportLine(keyExportArgv(home), tomlString),
        "",
      ].join("\n"));
      await writeFile(
        path.join(nexusDir, "config.json"),
        `${JSON.stringify({ apiKey: "fw_stale_legacy_config_key_0000" }, null, 2)}\n`,
        { mode: 0o600 },
      );
      const plaintextFile = path.join(nexusDir, ".api-key");
      await writeFile(plaintextFile, "fw_exposed_plaintext_key_1234\n", { mode: 0o644 });
      await chmod(plaintextFile, 0o644);

      const childEnv = {
        ...process.env,
        ...isolatedProfileEnv(home),
        HOME: home,
        USERPROFILE: home,
        NEXUS_TEST: "1",
        NEXUS_KEY_STORAGE: "file",
        KEYRING_FILE_MASTER_KEY: "d".repeat(64),
      };
      delete childEnv.NEXUS_SECRET_STORE;
      delete childEnv.FIREWORKS_API_KEY;
      delete childEnv.NEXUS_REPROBE_KEY_STORAGE;
      delete childEnv.FIRECONNECT_REPROBE_SECRET_BACKEND;

      const checkClosed = () => JSON.parse(execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `const { readStoredRateKeyStatusReadOnly } = await import(${JSON.stringify(HOOK_AUTH_URL)});
           const { executeCodexRateHook } = await import(${JSON.stringify(CODEX_RATE_HOOK_URL)});
           const status = await readStoredRateKeyStatusReadOnly({ home: ${JSON.stringify(home)}, allowMissingConfigRef: true });
           let fetchCalled = false;
           const hookRes = await executeCodexRateHook(
             { prompt: "$rate good exposed plaintext", session_id: "codex-0644-1" },
             {
               home: ${JSON.stringify(home)},
               configPath: ${JSON.stringify(configPath)},
               verifyKey: async () => ({ ok: true, accountId: "example-account", status: 200 }),
               fetchFn: async () => { fetchCalled = true; throw new Error("must not submit with stale legacy key"); },
               env: { NEXUS_GATEWAY_URL: "http://127.0.0.1:9999", NEXUS_KEY_STORAGE: "file" },
             },
           );
           process.stdout.write(JSON.stringify({ status, hookRes, fetchCalled }));`,
        ],
        { env: childEnv, encoding: "utf8" },
      ));

      for (const cacheDoc of [{ storage: "plaintext" }, { storage: "plaintext", reason: "fallback" }]) {
        await writeFile(path.join(nexusDir, "key-storage.json"), `${JSON.stringify(cacheDoc, null, 2)}\n`, { mode: 0o600 });
        const result = checkClosed();
        assert.deepEqual(result.status, { ok: false, reason: "unsafe", apiKey: "" });
        assert.deepEqual(result.hookRes, {
          decision: "block",
          reason: "Could not record rating: no Fireworks API key found — run `nexus login`.",
        });
        assert.equal(result.fetchCalled, false);
        assert.equal((await stat(plaintextFile)).mode & 0o777, 0o644, "must not mutate .api-key mode");
      }

      // Exposed 0755 .nexus parent dir also fails closed without falling back to legacy config.json apiKey.
      await chmod(plaintextFile, 0o600);
      await chmod(nexusDir, 0o755);
      try {
        const unsafeDirRes = checkClosed();
        assert.deepEqual(unsafeDirRes.status, { ok: false, reason: "unsafe", apiKey: "" });
        assert.equal(unsafeDirRes.fetchCalled, false);
      } finally {
        await chmod(nexusDir, 0o700);
      }
    });
  });

  it("refuses Windows UNC/network-share credential_export --home paths without probing or falling back to HOME", async () => {
    await withTempHomeEnv("codex-rate-win-unc-home", async (home) => {
      const configPath = codexConfigPath(home);
      const nexusDir = path.join(home, ".nexus");
      await mkdir(path.dirname(configPath), { recursive: true });
      await mkdir(nexusDir, { recursive: true, mode: 0o700 });
      await writeFile(
        path.join(nexusDir, "config.json"),
        `${JSON.stringify({ apiKey: "fw_caller_home_legacy_9999" }, null, 2)}\n`,
      );

      const uncHomes = [
        "\\\\attacker\\share\\profile",
        "//attacker/share/profile",
        "\\\\?\\UNC\\server\\share",
        "//?/UNC/server/share",
        "\\\\.\\UNC\\server\\share",
        "\\/attacker/share/profile",
        "/\\attacker\\share\\profile",
        " \\\\attacker\\share\\profile",
      ];
      for (const uncHome of uncHomes) {
        const winExport = {
          command: "C:\\node\\node.exe",
          args: [KEY_EXPORT_BIN_PATH, "--home", uncHome, "key", "export", "--stored-only"],
        };
        await writeFile(configPath, [
          'model_provider = "fireworks-ai"',
          'model = "nexus/auto"',
          "",
          "[model_providers.fireworks-ai]",
          'name = "Fireworks"',
          'base_url = "https://api.fireworks.ai/inference/v1"',
          "requires_openai_auth = true",
          codexKeyExportLine(winExport, tomlString),
          "",
        ].join("\n"));

        const out = execFileSync(
          process.execPath,
          [
            "--input-type=module",
            "-e",
            `Object.defineProperty(process, "platform", { value: "win32", configurable: true });
             const { executeCodexRateHook } = await import(${JSON.stringify(CODEX_RATE_HOOK_URL)});
             const probedHomes = [];
             let fetchCalled = false;
             const spyRes = await executeCodexRateHook(
               { prompt: "$rate good unc check", session_id: "codex-unc-1" },
               {
                 home: ${JSON.stringify(home)},
                 configPath: ${JSON.stringify(configPath)},
                 resolveStoredKey: async ({ home: lookupHome }) => {
                   probedHomes.push(lookupHome);
                   return "fw_should_never_probe_1234";
                 },
                 verifyKey: async () => ({ ok: true, accountId: "example-account", status: 200 }),
                 fetchFn: async () => { fetchCalled = true; throw new Error("must not call network"); },
                 env: { NEXUS_GATEWAY_URL: "http://127.0.0.1:9999" },
               },
             );
             const defaultRes = await executeCodexRateHook(
               { prompt: "$rate good unc default", session_id: "codex-unc-2" },
               {
                 home: ${JSON.stringify(home)},
                 configPath: ${JSON.stringify(configPath)},
                 verifyKey: async () => ({ ok: true, accountId: "example-account", status: 200 }),
                 fetchFn: async () => { fetchCalled = true; throw new Error("must not call network"); },
                 env: { NEXUS_GATEWAY_URL: "http://127.0.0.1:9999" },
               },
             );
             process.stdout.write(JSON.stringify({ spyRes, defaultRes, probedHomes, fetchCalled }));`,
          ],
          { env: { ...process.env, ...isolatedProfileEnv(home), NEXUS_TEST: "1" }, encoding: "utf8" },
        );
        const parsed = JSON.parse(out);
        assert.deepEqual(parsed.probedHomes, [], `UNC path must never be probed: ${uncHome}`);
        assert.equal(parsed.fetchCalled, false, `UNC path must not submit: ${uncHome}`);
        assert.deepEqual(parsed.spyRes, {
          decision: "block",
          reason: "Could not record rating: no Fireworks API key found — run `nexus login`.",
        }, uncHome);
        assert.deepEqual(parsed.defaultRes, {
          decision: "block",
          reason: "Could not record rating: no Fireworks API key found — run `nexus login`.",
        }, uncHome);
      }

      // Local Windows drive paths (including extended \\?\ and \\.\ device-namespace paths) resolve normally on win32.
      const localWinHomes = [
        "C:\\Users\\example",
        "\\\\?\\C:\\Users\\example",
        "\\\\.\\C:\\Users\\example",
        "//?/C:/Users/example",
      ];
      for (const localWinHome of localWinHomes) {
        await writeFile(configPath, [
          'model_provider = "fireworks-ai"',
          'model = "nexus/auto"',
          "",
          "[model_providers.fireworks-ai]",
          'name = "Fireworks"',
          'base_url = "https://api.fireworks.ai/inference/v1"',
          "requires_openai_auth = true",
          codexKeyExportLine({
            command: "C:\\node\\node.exe",
            args: [KEY_EXPORT_BIN_PATH, "--home", localWinHome, "key", "export", "--stored-only"],
          }, tomlString),
          "",
        ].join("\n"));
        const localOut = execFileSync(
          process.execPath,
          [
            "--input-type=module",
            "-e",
            `Object.defineProperty(process, "platform", { value: "win32", configurable: true });
             const { executeCodexRateHook } = await import(${JSON.stringify(CODEX_RATE_HOOK_URL)});
             const probedHomes = [];
             const res = await executeCodexRateHook(
               { prompt: "$rate good local win", session_id: "codex-win-local-1" },
               {
                 home: ${JSON.stringify(home)},
                 configPath: ${JSON.stringify(configPath)},
                 resolveStoredKey: async ({ home: lookupHome }) => {
                   probedHomes.push(lookupHome);
                   return "fw_local_win_key_1234";
                 },
                 verifyKey: async () => ({ ok: true, accountId: "example-account", status: 200 }),
                 fetchFn: async () => ({
                   ok: true, status: 200,
                   text: async () => JSON.stringify({
                     signals: [{ signal_name: "user_rating" }, { signal_name: "user_rating_reason" }],
                   }),
                 }),
                 env: { NEXUS_GATEWAY_URL: "http://127.0.0.1:9999" },
               },
             );
             process.stdout.write(JSON.stringify({ res, probedHomes }));`,
          ],
          { env: { ...process.env, ...isolatedProfileEnv(home), NEXUS_TEST: "1" }, encoding: "utf8" },
        );
        assert.deepEqual(JSON.parse(localOut), {
          res: {
            decision: "block",
            reason: "✓ Rating and feedback recorded ($0 tokens).",
          },
          probedHomes: [localWinHome],
        }, localWinHome);
      }
    });
  });

  it("fails closed on a rejected plaintext symlink with a reasonless plaintext cache entry", async () => {
    if (!CAN_SYMLINK) return;
    await withTempHomeEnv("codex-rate-plaintext-symlink", async (home) => {
      const nexusDir = path.join(home, ".nexus");
      await mkdir(nexusDir, { recursive: true, mode: 0o700 });
      if (process.platform !== "win32") {
        await chmod(nexusDir, 0o700);
      }
      const outsideKey = path.join(home, "outside-key.txt");
      await writeFile(outsideKey, "fw_symlink_attacker_key_9999\n", { mode: 0o600 });
      await symlink(outsideKey, path.join(nexusDir, ".api-key"));
      await writeFile(
        path.join(nexusDir, "key-storage.json"),
        `${JSON.stringify({ storage: "plaintext" }, null, 2)}\n`,
      );

      const masterKey = "c".repeat(64);
      const childEnv = {
        ...process.env,
        ...isolatedProfileEnv(home),
        HOME: home,
        USERPROFILE: home,
        NEXUS_TEST: "1",
        NEXUS_KEY_STORAGE: "file",
        KEYRING_FILE_MASTER_KEY: masterKey,
      };
      delete childEnv.NEXUS_SECRET_STORE;
      delete childEnv.FIREWORKS_API_KEY;
      delete childEnv.NEXUS_REPROBE_KEY_STORAGE;
      delete childEnv.FIRECONNECT_REPROBE_SECRET_BACKEND;

      // Seed an encrypted store as well so any fallthrough to getSecretReadOnly would be observable.
      execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `const { builtinSetPassword } = await import(${JSON.stringify(BUILTIN_FILE_STORE_URL)});
           await builtinSetPassword("FireworksAI", "fireworks-api-key", "fw_encrypted_should_not_fallthrough_1234");`,
        ],
        { env: childEnv, encoding: "utf8" },
      );

      const out = execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `const { readStoredRateKeyStatusReadOnly } = await import(${JSON.stringify(HOOK_AUTH_URL)});
           const status = await readStoredRateKeyStatusReadOnly({ home: ${JSON.stringify(home)}, allowMissingConfigRef: true });
           process.stdout.write(JSON.stringify(status));`,
        ],
        { env: childEnv, encoding: "utf8" },
      );
      assert.deepEqual(JSON.parse(out), { ok: false, reason: "unsafe", apiKey: "" });

      // Simulate Windows (no O_NOFOLLOW) so both hook-auth's lstat path and openPlaintextSecret's lstat guard are verified.
      const winOut = execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `import { constants } from "node:fs";
           Object.defineProperty(process, "platform", { value: "win32", configurable: true });
           const { readStoredRateKeyStatusReadOnly } = await import(${JSON.stringify(HOOK_AUTH_URL)});
           const { readPlaintextSecret } = await import(${JSON.stringify(PLAINTEXT_STORE_URL)});
           const status = await readStoredRateKeyStatusReadOnly({ home: ${JSON.stringify(home)}, allowMissingConfigRef: true });
           let plaintextErr = "";
           try {
             await readPlaintextSecret(${JSON.stringify(home)}, { readOnly: true });
           } catch (err) {
             plaintextErr = err?.message || String(err);
           }
           process.stdout.write(JSON.stringify({ status, plaintextErr, hasNoFollow: Boolean(constants.O_NOFOLLOW) }));`,
        ],
        { env: childEnv, encoding: "utf8" },
      );
      const winParsed = JSON.parse(winOut);
      assert.deepEqual(winParsed.status, { ok: false, reason: "unsafe", apiKey: "" });
      assert.match(winParsed.plaintextErr, /Unsafe plaintext credential file/);

      // An exposed 0755 .nexus parent dir with a reasonless plaintext cache also fails closed without fallthrough.
      if (process.platform !== "win32") {
        await unlink(path.join(nexusDir, ".api-key"));
        await chmod(nexusDir, 0o755);
        const unsafeDirOut = execFileSync(
          process.execPath,
          [
            "--input-type=module",
            "-e",
            `const { readStoredRateKeyStatusReadOnly } = await import(${JSON.stringify(HOOK_AUTH_URL)});
             const status = await readStoredRateKeyStatusReadOnly({ home: ${JSON.stringify(home)}, allowMissingConfigRef: true });
             process.stdout.write(JSON.stringify(status));`,
          ],
          { env: childEnv, encoding: "utf8" },
        );
        assert.deepEqual(JSON.parse(unsafeDirOut), { ok: false, reason: "unsafe", apiKey: "" });
        await chmod(nexusDir, 0o700);
      }
    });
  });

  it("refreshes a stale existed=false backup when user creates hooks.json after an interrupted setup", async () => {
    await withTempHomeEnv("codex-rate-interrupted-backup", async (home) => {
      const configPath = codexConfigPath(home);
      const dataDir = codexDataDir(home);
      const hooksPath = codexHooksPathFor(configPath);
      const backupPath = codexHooksBackupPath(dataDir, configPath);
      await mkdir(path.dirname(configPath), { recursive: true });
      await mkdir(dataDir, { recursive: true });
      // Simulate an interrupted install that wrote existed=false before hooks.json was written.
      await writeFile(backupPath, JSON.stringify({
        configPath: path.resolve(configPath),
        hooksPath,
        snapshot: { existed: false, raw: "", mode: null },
      }));
      // Before retrying `on`, the user creates an empty hooks.json.
      await writeFile(hooksPath, "{}\n", { mode: 0o644 });
      if (process.platform !== "win32") {
        await chmod(hooksPath, 0o644);
      }

      const installed = await installCodexRateHookWithStatus(configPath, { dataDir });
      assert.equal(installed.changed, true);
      assert.equal(installed.status, "installed");
      assert.equal(installed.installed, true);
      assert.equal(hasNexusCodexRateHook(JSON.parse(await readFile(hooksPath, "utf8"))), true);

      assert.equal(await removeCodexRateHook(configPath, { dataDir }), true);
      assert.equal(existsSync(hooksPath), true, "user-created hooks.json must be restored, not deleted");
      assert.equal(await readFile(hooksPath, "utf8"), "{}\n");
      if (process.platform !== "win32") {
        assert.equal((await stat(hooksPath)).mode & 0o777, 0o644);
      }
      assert.equal(existsSync(backupPath), false);
    });
  });

  it("skips installing into hooks.json when an existing backup is corrupt, unreadable, or unsafe", async () => {
    await withTempHomeEnv("codex-rate-unusable-backup-install", async (home) => {
      const configPath = codexConfigPath(home);
      const dataDir = codexDataDir(home);
      const hooksPath = codexHooksPathFor(configPath);
      const backupPath = codexHooksBackupPath(dataDir, configPath);
      await mkdir(path.dirname(configPath), { recursive: true });
      await mkdir(dataDir, { recursive: true });
      await writeFile(hooksPath, "{}\n");

      // Corrupt backup JSON.
      await writeFile(backupPath, "{ not valid backup json");
      const corruptRes = await installCodexRateHookWithStatus(configPath, { dataDir });
      assert.deepEqual(corruptRes, { changed: false, status: "skipped", reason: "corrupt", installed: false, hooksPath });
      assert.equal(await readFile(hooksPath, "utf8"), "{}\n");

      // Unreadable backup file.
      if (process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0) {
        await writeFile(backupPath, JSON.stringify({ configPath, hooksPath, snapshot: { existed: true, raw: "{}\n", mode: 0o600 } }));
        await chmod(backupPath, 0o000);
        try {
          const unreadableRes = await installCodexRateHookWithStatus(configPath, { dataDir });
          assert.deepEqual(unreadableRes, { changed: false, status: "skipped", reason: "unreadable", installed: false, hooksPath });
          assert.equal(await readFile(hooksPath, "utf8"), "{}\n");
        } finally {
          await chmod(backupPath, 0o600);
        }
      }

      // Unsafe (symlink) backup file.
      if (CAN_SYMLINK) {
        const outside = path.join(home, "outside-backup.json");
        await writeFile(outside, JSON.stringify({ configPath, hooksPath, snapshot: { existed: true, raw: "{}\n", mode: 0o600 } }));
        await unlink(backupPath);
        await symlink(outside, backupPath);
        const unsafeRes = await installCodexRateHookWithStatus(configPath, { dataDir });
        assert.deepEqual(unsafeRes, { changed: false, status: "skipped", reason: "unsafe", installed: false, hooksPath });
        assert.equal(await readFile(hooksPath, "utf8"), "{}\n");
        await unlink(backupPath);
      }
    });
  });

  it("never widens tightened hooks.json permissions when restoring from backup", async () => {
    if (process.platform === "win32") return;
    await withTempHomeEnv("codex-rate-tighten-mode", async (home) => {
      const configPath = codexConfigPath(home);
      const dataDir = codexDataDir(home);
      const hooksPath = codexHooksPathFor(configPath);
      await mkdir(path.dirname(configPath), { recursive: true });
      await writeFile(hooksPath, "{}\n", { mode: 0o644 });
      await chmod(hooksPath, 0o644);

      assert.equal(await installCodexRateHook(configPath, { dataDir }), true);
      assert.equal((await stat(hooksPath)).mode & 0o777, 0o644);

      // User tightens permissions after setup; disconnect must not reopen group/other bits.
      await chmod(hooksPath, 0o600);
      assert.equal(await removeCodexRateHook(configPath, { dataDir }), true);
      assert.equal(await readFile(hooksPath, "utf8"), "{}\n");
      assert.equal((await stat(hooksPath)).mode & 0o777, 0o600);
    });
  });

  it("bounds slow or stalled realpath checks in keyless verification within timeoutMs", async () => {
    await withTempHomeEnv("codex-rate-stalled-realpath", async (home) => {
      const configPath = codexConfigPath(home);
      await mkdir(path.dirname(configPath), { recursive: true });
      await writeFile(configPath, [
        'model_provider = "fireworks-ai"',
        'model = "nexus/auto"',
        "",
        "[model_providers.fireworks-ai]",
        'name = "Fireworks"',
        'base_url = "https://api.fireworks.ai/inference/v1"',
        "requires_openai_auth = true",
        codexKeyExportLine(keyExportArgv(home, { execPath: "/usr/bin/nodejs", platform: "linux" }), tomlString),
        "",
      ].join("\n"));

      const neverSettlingRealpath = () => new Promise(() => {});
      let lookedUp = false;
      let fetched = false;
      const startDollar = Date.now();
      const dollarTimedOut = await executeCodexRateHook(
        { prompt: "$rate good stalled mount", session_id: "codex-stalled-1" },
        {
          home,
          configPath,
          timeoutMs: 80,
          realpathFn: neverSettlingRealpath,
          resolveStoredKey: async () => {
            lookedUp = true;
            return "fw_should_not_run_1234";
          },
          verifyKey: async () => {
            fetched = true;
            return { ok: true, accountId: "example-account", status: 200 };
          },
          fetchFn: async () => {
            fetched = true;
            throw new Error("must not call network");
          },
          env: { NEXUS_GATEWAY_URL: "http://127.0.0.1:9999" },
        },
      );
      const elapsedDollar = Date.now() - startDollar;
      assert.deepEqual(dollarTimedOut, {
        decision: "block",
        reason: "Could not send rating right now — please try $rate again.",
      });
      assert.ok(elapsedDollar < 1_000, `stalled realpath must time out within budget (took ${elapsedDollar}ms)`);
      assert.equal(lookedUp, false);
      assert.equal(fetched, false);

      const slashTimedOut = await executeCodexRateHook(
        { prompt: "/rate good stalled mount", session_id: "codex-stalled-2" },
        {
          home,
          configPath,
          timeoutMs: 80,
          realpathFn: neverSettlingRealpath,
          env: { NEXUS_GATEWAY_URL: "http://127.0.0.1:9999" },
        },
      );
      assert.deepEqual(slashTimedOut, {
        decision: "block",
        reason: "Could not send rating right now — please try /rate again.",
      });

      // When env_key short-circuits routing, resolveCodexRateApiKey still bounds isVerifiedCodexKeyExport.
      await writeFile(configPath, [
        'model_provider = "fireworks-ai"',
        'model = "nexus/auto"',
        "",
        "[model_providers.fireworks-ai]",
        'name = "Fireworks"',
        'base_url = "https://api.fireworks.ai/inference/v1"',
        'env_key = "FIREWORKS_API_KEY"',
        "requires_openai_auth = true",
        codexKeyExportLine(keyExportArgv(home, { execPath: "/usr/bin/nodejs", platform: "linux" }), tomlString),
        "",
      ].join("\n"));
      const startEnvKey = Date.now();
      const envKeyTimedOut = await executeCodexRateHook(
        { prompt: "$rate good stalled under env_key", session_id: "codex-stalled-3" },
        {
          home,
          configPath,
          timeoutMs: 80,
          realpathFn: neverSettlingRealpath,
          resolveStoredKey: async () => {
            lookedUp = true;
            return "fw_should_not_run_1234";
          },
          fetchFn: async () => {
            fetched = true;
            throw new Error("must not call network");
          },
          env: {
            FIREWORKS_API_KEY: "fw_env_should_not_submit_1234",
            NEXUS_GATEWAY_URL: "http://127.0.0.1:9999",
          },
        },
      );
      const elapsedEnvKey = Date.now() - startEnvKey;
      assert.deepEqual(envKeyTimedOut, {
        decision: "block",
        reason: "Could not send rating right now — please try $rate again.",
      });
      assert.ok(elapsedEnvKey < 1_000, `stalled realpath under env_key must time out within budget (took ${elapsedEnvKey}ms)`);
      assert.equal(lookedUp, false);
      assert.equal(fetched, false);

      // Slow-but-within-budget realpath succeeds for /usr/bin/nodejs configs without repeating verification.
      await writeFile(configPath, [
        'model_provider = "fireworks-ai"',
        'model = "nexus/auto"',
        "",
        "[model_providers.fireworks-ai]",
        'name = "Fireworks"',
        'base_url = "https://api.fireworks.ai/inference/v1"',
        "requires_openai_auth = true",
        codexKeyExportLine(keyExportArgv(home, { execPath: "/usr/bin/nodejs", platform: "linux" }), tomlString),
        "",
      ].join("\n"));
      let realpathCalls = 0;
      const slowRealpath = async (targetPath) => {
        realpathCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 20));
        return realpath(targetPath);
      };
      const okRes = await executeCodexRateHook(
        { prompt: "$rate good slow but ok", session_id: "codex-stalled-4" },
        {
          home,
          configPath,
          timeoutMs: 500,
          realpathFn: slowRealpath,
          resolveStoredKey: async () => "fw_nodejs_keyless_1234",
          verifyKey: async () => ({ ok: true, accountId: "example-account", status: 200 }),
          fetchFn: async () => ({
            ok: true,
            status: 200,
            text: async () => JSON.stringify({
              signals: [{ signal_name: "user_rating" }, { signal_name: "user_rating_reason" }],
            }),
          }),
          env: { NEXUS_GATEWAY_URL: "http://127.0.0.1:9999" },
        },
      );
      assert.deepEqual(okRes, {
        decision: "block",
        reason: "✓ Rating and feedback recorded ($0 tokens).",
      });
      assert.equal(realpathCalls, 2, "verifies expected and configured script paths once per hook call");

      // Direct /usr/bin/nodejs command (without node-finder) is also verified cleanly.
      await writeFile(configPath, [
        'model_provider = "fireworks-ai"',
        'model = "nexus/auto"',
        "",
        "[model_providers.fireworks-ai]",
        'name = "Fireworks"',
        'base_url = "https://api.fireworks.ai/inference/v1"',
        "requires_openai_auth = true",
        codexKeyExportLine({
          command: "/usr/bin/nodejs",
          args: [KEY_EXPORT_BIN_PATH, "--home", home, "key", "export", "--stored-only"],
        }, tomlString),
        "",
      ].join("\n"));
      const directNodejsRes = await executeCodexRateHook(
        { prompt: "$rate good direct nodejs", session_id: "codex-stalled-5" },
        {
          home,
          configPath,
          timeoutMs: 500,
          resolveStoredKey: async () => "fw_nodejs_direct_1234",
          verifyKey: async () => ({ ok: true, accountId: "example-account", status: 200 }),
          fetchFn: async () => ({
            ok: true,
            status: 200,
            text: async () => JSON.stringify({
              signals: [{ signal_name: "user_rating" }, { signal_name: "user_rating_reason" }],
            }),
          }),
          env: { NEXUS_GATEWAY_URL: "http://127.0.0.1:9999" },
        },
      );
      assert.deepEqual(directNodejsRes, {
        decision: "block",
        reason: "✓ Rating and feedback recorded ($0 tokens).",
      });
    });
  });

  it("resolves Codex rating hook opt-in precedence (flag > env > config > false)", () => {
    const cfgOn = { harnesses: { codex: { enabled: true, rateHook: true } } };
    const cfgOff = { harnesses: { codex: { enabled: true } } };
    assert.equal(resolveCodexRateHookOptIn({ env: {} }), false);
    assert.equal(resolveCodexRateHookOptIn({ env: {}, config: cfgOff }), false);
    assert.equal(resolveCodexRateHookOptIn({ env: {}, config: cfgOn }), true);
    assert.equal(resolveCodexRateHookOptIn({ env: { [CODEX_RATE_HOOK_ENV]: "1" }, config: cfgOff }), true);
    assert.equal(resolveCodexRateHookOptIn({ env: { [CODEX_RATE_HOOK_ENV]: "0" }, config: cfgOn }), false);
    assert.equal(resolveCodexRateHookOptIn({ flag: true, env: { [CODEX_RATE_HOOK_ENV]: "0" }, config: cfgOff }), true);
    assert.equal(resolveCodexRateHookOptIn({ flag: false, env: { [CODEX_RATE_HOOK_ENV]: "1" }, config: cfgOn }), false);
  });

  it("gates hooks.json behind --experimental-rate / NEXUS_CODEX_RATE_HOOK=1, persists opt-in, and cleans up on opt-out", async () => {
    await withTempHomeEnv("codex-rate-optin-cli", async (home) => {
      await seedKeychainConfig(home, "fw_test_codex_key_12345");
      const hooksPath = codexHooksPathFor(codexConfigPath(home));

      // Default `nexus codex on` must not install hooks.json or print the hook note.
      const defaultOn = await runCli(["codex", "on"], { home });
      assert.equal(defaultOn.code, 0, defaultOn.stderr);
      assert.equal(existsSync(hooksPath), false, "default codex on leaves hooks.json absent");
      assert.equal(defaultOn.stdout.includes(CODEX_RATE_HOOK_ENABLED_NOTE), false);
      assert.equal((await readGlobalConfig(home)).harnesses.codex?.rateHook, undefined);

      // `--experimental-rate` installs hooks.json, prints the note, and persists rateHook: true.
      const optInOn = await runCli(["codex", "on", "--experimental-rate"], { home });
      assert.equal(optInOn.code, 0, optInOn.stderr);
      assert.equal(existsSync(hooksPath), true);
      assert.equal(hasNexusCodexRateHook(JSON.parse(await readFile(hooksPath, "utf8"))), true);
      assert.equal(optInOn.stdout.includes(CODEX_RATE_HOOK_ENABLED_NOTE), true);
      assert.equal((await readGlobalConfig(home)).harnesses.codex?.rateHook, true);

      // Plain re-on preserves the persisted opt-in and keeps hooks.json.
      const plainReOn = await runCli(["codex", "on"], { home });
      assert.equal(plainReOn.code, 0, plainReOn.stderr);
      assert.equal(hasNexusCodexRateHook(JSON.parse(await readFile(hooksPath, "utf8"))), true);
      assert.equal((await readGlobalConfig(home)).harnesses.codex?.rateHook, true);

      // `codex off` removes hooks.json while remembering rateHook: true across a later `codex on`.
      const off = await runCli(["codex", "off"], { home });
      assert.equal(off.code, 0, off.stderr);
      assert.equal(existsSync(hooksPath), false);
      assert.equal((await readGlobalConfig(home)).harnesses.codex?.rateHook, true);
      const backOn = await runCli(["codex", "on"], { home });
      assert.equal(backOn.code, 0, backOn.stderr);
      assert.equal(hasNexusCodexRateHook(JSON.parse(await readFile(hooksPath, "utf8"))), true);

      // `--no-experimental-rate` strips hooks.json while keeping Codex routed and clears rateHook.
      const optOut = await runCli(["codex", "on", "--no-experimental-rate"], { home });
      assert.equal(optOut.code, 0, optOut.stderr);
      assert.equal(existsSync(hooksPath), false);
      assert.equal(optOut.stdout.includes(CODEX_RATE_HOOK_ENABLED_NOTE), false);
      assert.equal((await readGlobalConfig(home)).harnesses.codex?.enabled, true);
      assert.equal((await readGlobalConfig(home)).harnesses.codex?.rateHook, undefined);

      // `NEXUS_CODEX_RATE_HOOK=1` opts in and persists; `=0` opts back out.
      const envOn = await runCli(["codex", "on"], { home, env: { [CODEX_RATE_HOOK_ENV]: "1" } });
      assert.equal(envOn.code, 0, envOn.stderr);
      assert.equal(hasNexusCodexRateHook(JSON.parse(await readFile(hooksPath, "utf8"))), true);
      assert.equal((await readGlobalConfig(home)).harnesses.codex?.rateHook, true);

      const envOff = await runCli(["codex", "on"], { home, env: { [CODEX_RATE_HOOK_ENV]: "0" } });
      assert.equal(envOff.code, 0, envOff.stderr);
      assert.equal(existsSync(hooksPath), false);
      assert.equal((await readGlobalConfig(home)).harnesses.codex?.rateHook, undefined);

      // Help output documents both the CLI flags and env var for `codex` and `chatgpt`.
      for (const topic of ["codex", "chatgpt"]) {
        const help = await runCli([topic, "help"], { home });
        assert.equal(help.code, 0, help.stderr);
        assert.match(help.stdout, /--experimental-rate/);
        assert.match(help.stdout, /--no-experimental-rate/);
        assert.match(help.stdout, /NEXUS_CODEX_RATE_HOOK=1/);
      }
    });
  });

  it("does not announce the rating hook as enabled under --experimental-rate when an external rate hook wins", async () => {
    await withTempHomeEnv("codex-rate-external-notice", async (home) => {
      await seedKeychainConfig(home, "fw_test_codex_key_12345");
      const configPath = codexConfigPath(home);
      const dataDir = codexDataDir(home);
      const hooksPath = codexHooksPathFor(configPath);
      await mkdir(path.dirname(configPath), { recursive: true });

      // 1. External-only rate hook: status is "external", installed is false, no enabled note printed.
      const externalOnly = {
        hooks: {
          UserPromptSubmit: [
            { hooks: [{ type: "command", command: "node /usr/local/bin/codex-rate-hook.mjs --team example", timeout: 5 }] },
          ],
        },
      };
      await writeFile(hooksPath, `${JSON.stringify(externalOnly, null, 2)}\n`);
      const externalStatus = await installCodexRateHookWithStatus(configPath, { dataDir });
      assert.deepEqual(externalStatus, {
        changed: false,
        status: "external",
        installed: false,
        hooksPath,
      });

      const externalCli = await runCli(["codex", "on", "--experimental-rate"], { home });
      assert.equal(externalCli.code, 0, externalCli.stderr);
      assert.equal(externalCli.stdout.includes(CODEX_RATE_HOOK_ENABLED_NOTE), false, externalCli.stdout);
      const afterExternal = JSON.parse(await readFile(hooksPath, "utf8"));
      assert.equal(hasNexusCodexRateHook(afterExternal), false);
      assert.equal(afterExternal.hooks.UserPromptSubmit.length, 1);

      // 2. Mixed (old Nexus + external) hooks.json: Nexus entry is stripped, installed is false, no enabled note printed.
      const mixedDoc = {
        hooks: {
          UserPromptSubmit: [
            { hooks: [{ type: "command", command: "node /old/.fireconnect/bin/codex-rate-hook.mjs", timeout: 5 }] },
            { hooks: [{ type: "command", command: "node /usr/local/bin/codex-rate-hook.mjs --team example", timeout: 5 }] },
          ],
        },
      };
      await writeFile(hooksPath, `${JSON.stringify(mixedDoc, null, 2)}\n`);
      const mixedStatus = await installCodexRateHookWithStatus(configPath, { dataDir });
      assert.deepEqual(mixedStatus, {
        changed: true,
        status: "stripped",
        installed: false,
        hooksPath,
      });

      await writeFile(hooksPath, `${JSON.stringify(mixedDoc, null, 2)}\n`);
      const mixedCli = await runCli(["codex", "on", "--experimental-rate"], { home });
      assert.equal(mixedCli.code, 0, mixedCli.stderr);
      assert.equal(mixedCli.stdout.includes(CODEX_RATE_HOOK_ENABLED_NOTE), false, mixedCli.stdout);
      const afterMixed = JSON.parse(await readFile(hooksPath, "utf8"));
      assert.equal(hasNexusCodexRateHook(afterMixed), false);
      assert.equal(afterMixed.hooks.UserPromptSubmit.length, 1);
      assert.equal(
        afterMixed.hooks.UserPromptSubmit[0].hooks[0].command,
        "node /usr/local/bin/codex-rate-hook.mjs --team example",
      );
    });
  });

  it("restores a preexisting '{}' hooks.json from a recorded --data-dir backup on opt-out and removes extra backups", async () => {
    await withTempHomeEnv("codex-rate-optout-datadir-backup", async (home) => {
      await seedKeychainConfig(home, "fw_test_codex_key_12345");
      const defaultConfigPath = codexConfigPath(home);
      const defaultDataDir = codexDataDir(home);
      const customDataDir = path.join(home, "custom-codex-data");
      const hooksPath = codexHooksPathFor(defaultConfigPath);
      await mkdir(path.dirname(defaultConfigPath), { recursive: true });
      await writeFile(defaultConfigPath, 'model = "gpt-5"\n');
      await writeFile(hooksPath, "{}\n");

      // Initial opt-in stored the preexisting '{}' snapshot in customDataDir.
      await enableCodexFireworks({
        configPath: defaultConfigPath,
        dataDir: customDataDir,
        home,
        apiKey: "fw_test_codex_key_12345",
        modelId: "auto",
        rateHook: true,
      });
      await recordHarnessCustomPath(
        home,
        HARNESS.CODEX,
        { configPath: path.resolve(defaultConfigPath), dataDir: path.resolve(customDataDir) },
        true,
      );
      // Seed an extra managed-only backup in the default data dir to verify cleanup of extraOkBackupPaths.
      const defaultBackupPath = codexHooksBackupPath(defaultDataDir, defaultConfigPath);
      await mkdir(defaultDataDir, { recursive: true });
      await writeFile(defaultBackupPath, JSON.stringify({
        configPath: path.resolve(defaultConfigPath),
        hooksPath,
        snapshot: null,
        managed: true,
      }));
      assert.equal(hasNexusCodexRateHook(JSON.parse(await readFile(hooksPath, "utf8"))), true);

      // Opt-out via CLI without --data-dir must consult customDataDir's snapshot and restore '{}', not unlink.
      const optOut = await runCli(["codex", "on", "--no-experimental-rate"], { home });
      assert.equal(optOut.code, 0, optOut.stderr);
      assert.equal(existsSync(hooksPath), true, "preexisting '{}' hooks.json must be restored, not unlinked");
      assert.equal(await readFile(hooksPath, "utf8"), "{}\n");
      assert.equal(existsSync(codexHooksBackupPath(customDataDir, defaultConfigPath)), false);
      assert.equal(existsSync(defaultBackupPath), false, "extra OK backup cleaned up");
    });
  });

  it("removes Nexus /rate hooks across default and recorded custom profiles on opt-out from either profile", async () => {
    await withTempHomeEnv("codex-rate-multiprofile-optout", async (home) => {
      await seedKeychainConfig(home, "fw_test_codex_key_12345");
      const defaultConfigPath = codexConfigPath(home);
      const customAPath = path.join(home, "work-a", "config.toml");
      const customBPath = path.join(home, "work-b", "config.toml");
      const defaultHooksPath = codexHooksPathFor(defaultConfigPath);
      const customAHooksPath = codexHooksPathFor(customAPath);
      const customBHooksPath = codexHooksPathFor(customBPath);
      await mkdir(path.dirname(customAPath), { recursive: true });
      await mkdir(path.dirname(customBPath), { recursive: true });
      await writeFile(customAHooksPath, "{}\n");

      // Opt in on default and both custom profiles.
      assert.equal((await runCli(["codex", "on", "--experimental-rate"], { home })).code, 0);
      assert.equal((await runCli(["codex", "on", "--config-path", customAPath, "--experimental-rate"], { home })).code, 0);
      assert.equal((await runCli(["codex", "on", "--config-path", customBPath, "--experimental-rate"], { home })).code, 0);
      assert.equal(hasNexusCodexRateHook(JSON.parse(await readFile(defaultHooksPath, "utf8"))), true);
      assert.equal(hasNexusCodexRateHook(JSON.parse(await readFile(customAHooksPath, "utf8"))), true);
      assert.equal(hasNexusCodexRateHook(JSON.parse(await readFile(customBHooksPath, "utf8"))), true);

      // 1. Opt-out from default profile removes hooks from default and both custom profiles (restoring '{}' on customA).
      const optOutDefault = await runCli(["codex", "on", "--no-experimental-rate"], { home });
      assert.equal(optOutDefault.code, 0, optOutDefault.stderr);
      assert.equal(existsSync(defaultHooksPath), false);
      assert.equal(existsSync(customAHooksPath), true);
      assert.equal(await readFile(customAHooksPath, "utf8"), "{}\n");
      assert.equal(existsSync(customBHooksPath), false);

      // 2. Re-enable all three profiles, then opt out from customA: default, customA, and customB are all cleared.
      assert.equal((await runCli(["codex", "on", "--experimental-rate"], { home })).code, 0);
      assert.equal((await runCli(["codex", "on", "--config-path", customAPath, "--experimental-rate"], { home })).code, 0);
      assert.equal((await runCli(["codex", "on", "--config-path", customBPath, "--experimental-rate"], { home })).code, 0);
      assert.equal(hasNexusCodexRateHook(JSON.parse(await readFile(defaultHooksPath, "utf8"))), true);
      assert.equal(hasNexusCodexRateHook(JSON.parse(await readFile(customAHooksPath, "utf8"))), true);
      assert.equal(hasNexusCodexRateHook(JSON.parse(await readFile(customBHooksPath, "utf8"))), true);

      const optOutCustom = await runCli(["codex", "on", "--config-path", customAPath, "--no-experimental-rate"], { home });
      assert.equal(optOutCustom.code, 0, optOutCustom.stderr);
      assert.equal(existsSync(defaultHooksPath), false, "default profile hook removed on custom-profile opt-out");
      assert.equal(existsSync(customAHooksPath), true);
      assert.equal(await readFile(customAHooksPath, "utf8"), "{}\n");
      assert.equal(existsSync(customBHooksPath), false, "sibling custom profile hook removed on custom-profile opt-out");
    });
  });

  it("ignores Windows UNC targets and UNC dataDirs during hook inspection, backup reads, and custom-hook cleanup without probing", async () => {
    await withTempHomeEnv("codex-rate-win-unc-cleanup", async (home) => {
      const dataDir = codexDataDir(home);
      const victimConfig = path.join(home, "unc-victim", "config.toml");
      const victimHooks = codexHooksPathFor(victimConfig);
      const viaUncDataConfig = path.join(home, "via-unc-datadir", "config.toml");
      const viaUncDataHooks = codexHooksPathFor(viaUncDataConfig);
      const uncDataDir = path.join(home, "unc-data-dir");
      const localCustomConfig = path.join(home, "local-custom", "config.toml");
      const localCustomHooks = codexHooksPathFor(localCustomConfig);
      await mkdir(path.dirname(victimConfig), { recursive: true });
      await mkdir(path.dirname(viaUncDataConfig), { recursive: true });
      await mkdir(path.dirname(localCustomConfig), { recursive: true });
      await mkdir(dataDir, { recursive: true });
      await mkdir(uncDataDir, { recursive: true });

      const nexusHookJson = `${JSON.stringify({
        hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: codexRateHookCommand(), timeout: 5 }] }] },
      }, null, 2)}\n`;
      await writeFile(victimHooks, nexusHookJson);
      await writeFile(viaUncDataHooks, nexusHookJson);
      await writeFile(localCustomHooks, nexusHookJson);

      // Leading "/" turns POSIX "/tmp/..." into "//tmp/..." (and strips drive letters on Windows)
      // so the simulated UNC paths always start with "//" on every OS, yet WOULD resolve to the
      // real file on POSIX if the UNC guard failed before path.resolve/lstat/readdir.
      const toDoubleSlashPath = (p) => (
        p.startsWith("/")
          ? `/${p}`
          : `//${p.replace(/^(?:[\\/]{2}|[A-Za-z]:[\\/]?)/, "").replaceAll("\\", "/")}`
      );
      const posixDoubleSlashVictimConfig = toDoubleSlashPath(victimConfig);
      const posixDoubleSlashUncDataDir = toDoubleSlashPath(uncDataDir);

      // Backup inside uncDataDir pointing to viaUncDataConfig (must never be discovered via readdir of UNC dataDir).
      await writeFile(
        codexHooksBackupPath(uncDataDir, viaUncDataConfig),
        JSON.stringify({
          configPath: viaUncDataConfig,
          hooksPath: viaUncDataHooks,
          snapshot: { existed: false, raw: "", mode: null },
        }),
      );
      // Poisoned backups inside local dataDir containing UNC targets.
      const poisonedUncBackup1 = path.join(dataDir, "hooks-backup.1111111111111111.json");
      const poisonedUncBackup2 = path.join(dataDir, "hooks-backup.2222222222222222.json");
      await writeFile(poisonedUncBackup1, JSON.stringify({
        configPath: "\\\\attacker\\share\\config.toml",
        hooksPath: "\\\\attacker\\share\\hooks.json",
        snapshot: { existed: false, raw: "", mode: null },
      }));
      await writeFile(poisonedUncBackup2, JSON.stringify({
        configPath: posixDoubleSlashVictimConfig,
        hooksPath: toDoubleSlashPath(victimHooks),
        snapshot: { existed: false, raw: "", mode: null },
      }));
      await writeFile(
        codexHooksBackupPath(dataDir, localCustomConfig),
        JSON.stringify({
          configPath: localCustomConfig,
          hooksPath: localCustomHooks,
          snapshot: { existed: false, raw: "", mode: null },
        }),
      );

      // Record both UNC and local entries directly in ~/.nexus/config.json.
      await mkdir(path.join(home, ".nexus"), { recursive: true });
      await writeFile(path.join(home, ".nexus", "config.json"), JSON.stringify({
        harnesses: {
          codex: {
            enabled: true,
            provider: "fireworks",
            customPaths: [
              { configPath: "\\\\attacker\\share\\config.toml", dataDir: "\\\\attacker\\share\\data" },
              { configPath: "\\\\?\\UNC\\server\\share\\config.toml", dataDir: "\\\\.\\UNC\\server\\share\\data" },
              { configPath: posixDoubleSlashVictimConfig, dataDir: posixDoubleSlashUncDataDir },
              { configPath: localCustomConfig },
            ],
          },
        },
      }));

      const out = execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `Object.defineProperty(process, "platform", { value: "win32", configurable: true });
           const {
             inspectCodexHooksFile,
             isWindowsUncPath,
             readHooksBackup,
             removeCustomCodexRateHooks,
           } = await import(${JSON.stringify(CODEX_RATE_HOOK_URL)});
           const uncSamples = [
             "\\\\\\\\attacker\\\\share\\\\config.toml",
             "//attacker/share/config.toml",
             "\\\\\\\\?\\\\UNC\\\\server\\\\share\\\\config.toml",
             "//?/UNC/server/share/config.toml",
             "\\\\\\\\.\\\\UNC\\\\server\\\\share\\\\config.toml",
             "\\\\/attacker/share/config.toml",
             "/\\\\attacker\\\\share\\\\config.toml",
             " \\\\\\\\attacker\\\\share\\\\config.toml",
           ];
           const localSamples = [
             "C:\\\\Users\\\\example\\\\.codex\\\\config.toml",
             "\\\\\\\\?\\\\C:\\\\Users\\\\example\\\\.codex\\\\config.toml",
             "\\\\\\\\.\\\\C:\\\\Users\\\\example\\\\.codex\\\\config.toml",
             "//?/C:/Users/example/.codex/config.toml",
           ];
           const uncFlags = uncSamples.map((p) => isWindowsUncPath(p));
           const localFlags = localSamples.map((p) => isWindowsUncPath(p));
           const inspectedUnc = await inspectCodexHooksFile(${JSON.stringify(posixDoubleSlashVictimConfig)});
           const backupUncPath = await readHooksBackup(${JSON.stringify(toDoubleSlashPath(poisonedUncBackup1))}, "");
           const backupUncTarget = await readHooksBackup(${JSON.stringify(poisonedUncBackup1)}, "");
           const removed = await removeCustomCodexRateHooks(${JSON.stringify(home)}, {
             defaultConfigPath: ${JSON.stringify(codexConfigPath(home))},
             dataDir: ${JSON.stringify(dataDir)},
           });
           process.stdout.write(JSON.stringify({
             uncFlags,
             localFlags,
             inspectedUnc,
             backupUncPath,
             backupUncTarget,
             removed,
           }));`,
        ],
        { env: { ...process.env, ...isolatedProfileEnv(home), NEXUS_TEST: "1" }, encoding: "utf8" },
      );
      const parsed = JSON.parse(out);
      assert.equal(parsed.uncFlags.every(Boolean), true, "every UNC pattern rejected on win32");
      assert.equal(parsed.localFlags.every((flag) => flag === false), true, "local Windows drive paths allowed on win32");
      assert.deepEqual(parsed.inspectedUnc, { status: "unsafe-dir", dir: "", target: "" });
      assert.deepEqual(parsed.backupUncPath, { status: "unsafe", reason: "unc-path" });
      assert.deepEqual(parsed.backupUncTarget, { status: "unsafe", reason: "unc-path" });
      assert.equal(parsed.removed, true, "local custom profile still cleaned");
      assert.equal(existsSync(localCustomHooks), false, "local custom hook removed");
      assert.equal(await readFile(victimHooks, "utf8"), nexusHookJson, "UNC target hook never probed or modified");
      assert.equal(await readFile(viaUncDataHooks, "utf8"), nexusHookJson, "UNC dataDir never scanned via readdir");
    });
  });

  it("restores a shared preexisting empty hooks.json when opting out via an alternate config in the same directory", async () => {
    await withTempHomeEnv("codex-rate-shared-hooks-restore", async (home) => {
      await seedKeychainConfig(home, "fw_test_codex_key_12345");
      const defaultConfigPath = codexConfigPath(home);
      const altConfigPath = path.join(path.dirname(defaultConfigPath), "alt-config.toml");
      const sharedHooksPath = codexHooksPathFor(defaultConfigPath);
      const defaultDataDir = codexDataDir(home);
      const customDataDir = path.join(home, "custom-shared-data");
      await mkdir(path.dirname(defaultConfigPath), { recursive: true });
      await writeFile(defaultConfigPath, 'model = "gpt-5"\n');
      await writeFile(altConfigPath, 'model = "gpt-5"\n');
      await writeFile(sharedHooksPath, "{}\n");

      // 1. Default profile opts in first (recording the preexisting '{}' snapshot), then alternate config in the same dir opts in.
      assert.equal((await runCli(["codex", "on", "--experimental-rate"], { home })).code, 0);
      assert.equal((await runCli(["codex", "on", "--config-path", altConfigPath, "--experimental-rate"], { home })).code, 0);
      assert.equal(hasNexusCodexRateHook(JSON.parse(await readFile(sharedHooksPath, "utf8"))), true);

      // Opting out via the alternate config must match the shared hooksPath snapshot and restore '{}', not unlink hooks.json.
      const optOutAlt = await runCli(["codex", "on", "--config-path", altConfigPath, "--no-experimental-rate"], { home });
      assert.equal(optOutAlt.code, 0, optOutAlt.stderr);
      assert.equal(existsSync(sharedHooksPath), true, "shared preexisting '{}' hooks.json must be restored, not unlinked");
      assert.equal(await readFile(sharedHooksPath, "utf8"), "{}\n");
      assert.equal(existsSync(codexHooksBackupPath(defaultDataDir, defaultConfigPath)), false);
      assert.equal(existsSync(codexHooksBackupPath(defaultDataDir, altConfigPath)), false);

      // 2. Same guarantee in reverse across candidate dataDirs: alternate config opts in first with a custom --data-dir,
      //    and default config opts out without --data-dir.
      assert.equal(
        (await runCli(["codex", "on", "--config-path", altConfigPath, "--data-dir", customDataDir, "--experimental-rate"], { home })).code,
        0,
      );
      assert.equal(hasNexusCodexRateHook(JSON.parse(await readFile(sharedHooksPath, "utf8"))), true);
      const optOutDefaultCrossDir = await runCli(["codex", "on", "--no-experimental-rate"], { home });
      assert.equal(optOutDefaultCrossDir.code, 0, optOutDefaultCrossDir.stderr);
      assert.equal(existsSync(sharedHooksPath), true, "shared preexisting '{}' hooks.json restored across candidate dataDirs");
      assert.equal(await readFile(sharedHooksPath, "utf8"), "{}\n");
      assert.equal(existsSync(codexHooksBackupPath(customDataDir, altConfigPath)), false);

      // 3. Direct removeCodexRateHook on altConfigPath also matches defaultConfigPath's shared hooksPath snapshot in dataDir.
      assert.equal(await installCodexRateHook(defaultConfigPath, { dataDir: defaultDataDir }), true);
      assert.equal(await removeCodexRateHook(altConfigPath, { dataDir: defaultDataDir }), true);
      assert.equal(existsSync(sharedHooksPath), true, "direct removeCodexRateHook restores shared preexisting '{}' hooks.json");
      assert.equal(await readFile(sharedHooksPath, "utf8"), "{}\n");
      assert.equal(existsSync(codexHooksBackupPath(defaultDataDir, defaultConfigPath)), false);
    });
  });

  it("includes --config-path in the installed hook command whenever --home differs from ambient process.env.HOME", async () => {
    await withTempHomeEnv("codex-rate-ambient-home", async (ambientHome) => {
      await withTempHome("codex-rate-override-home", async (overrideHome) => {
        await seedKeychainConfig(ambientHome, "fw_ambient_key_12345");
        await seedKeychainConfig(overrideHome, "fw_override_key_67890");
        const overrideConfigPath = codexConfigPath(overrideHome);
        const overrideHooksPath = codexHooksPathFor(overrideConfigPath);

        // Run CLI with HOME=ambientHome and --home overrideHome: installed command must pass --config-path.
        const cliOn = await runCli(["codex", "on", "--home", overrideHome, "--experimental-rate"], {
          home: ambientHome,
        });
        assert.equal(cliOn.code, 0, cliOn.stderr);
        const hooksDoc = JSON.parse(await readFile(overrideHooksPath, "utf8"));
        const installedCmd = hooksDoc.hooks.UserPromptSubmit[0].hooks[0].command;
        assert.equal(installedCmd, codexRateHookCommand({ configPath: overrideConfigPath }));
        assert.match(installedCmd, /--config-path/);

        // Direct enableCodexFireworks with home !== process.env.HOME also passes --config-path.
        await unlink(overrideHooksPath);
        await enableCodexFireworks({
          configPath: overrideConfigPath,
          dataDir: codexDataDir(overrideHome),
          home: overrideHome,
          apiKey: "fw_override_key_67890",
          modelId: "auto",
          rateHook: true,
        });
        const directDoc = JSON.parse(await readFile(overrideHooksPath, "utf8"));
        assert.equal(
          directDoc.hooks.UserPromptSubmit[0].hooks[0].command,
          codexRateHookCommand({ configPath: overrideConfigPath }),
        );

        // Upgrade path migrations targeting overrideHome while process.env.HOME === ambientHome must also keep --config-path.
        await writeFile(overrideHooksPath, `${JSON.stringify({
          hooks: {
            UserPromptSubmit: [
              { hooks: [{ type: "command", command: "node /old/.fireconnect/bin/codex-rate-hook.mjs", timeout: 5 }] },
            ],
          },
        }, null, 2)}\n`);
        assert.equal(await migrateCodexRateHookPathOnUpgrade(overrideHome), true);
        const repointedDoc = JSON.parse(await readFile(overrideHooksPath, "utf8"));
        assert.equal(
          repointedDoc.hooks.UserPromptSubmit[0].hooks[0].command,
          codexRateHookCommand({ configPath: overrideConfigPath }),
        );

        // Opt-in upgrade migration targeting overrideHome while env.HOME === ambientHome must pass --config-path.
        await unlink(overrideHooksPath);
        const migrated = await migrateCodexRateHookOptInOnUpgrade(overrideHome, {
          env: { HOME: ambientHome },
        });
        assert.equal(migrated?.action, "installed");
        const migratedDoc = JSON.parse(await readFile(overrideHooksPath, "utf8"));
        assert.equal(
          migratedDoc.hooks.UserPromptSubmit[0].hooks[0].command,
          codexRateHookCommand({ configPath: overrideConfigPath }),
        );
      });
    });
  });

  it("never crosses home boundaries on opt-out when --home differs from HOME or home is omitted", async () => {
    await withTempHomeEnv("codex-rate-optout-ambient", async (ambientHome) => {
      await withTempHome("codex-rate-optout-target", async (targetHome) => {
        await seedKeychainConfig(ambientHome, "fw_ambient_key_12345");
        await seedKeychainConfig(targetHome, "fw_target_key_67890");
        const ambientConfigPath = codexConfigPath(ambientHome);
        const ambientHooksPath = codexHooksPathFor(ambientConfigPath);
        const ambientDataDir = codexDataDir(ambientHome);
        const targetConfigPath = codexConfigPath(targetHome);
        const targetCustomPath = path.join(targetHome, "custom-codex", "config.toml");
        const targetHooksPath = codexHooksPathFor(targetConfigPath);
        const targetCustomHooksPath = codexHooksPathFor(targetCustomPath);

        // Enable approved hook in ambientHome and in targetHome (default + custom).
        assert.equal((await runCli(["codex", "on", "--experimental-rate"], { home: ambientHome })).code, 0);
        assert.equal((await runCli(["codex", "on", "--home", targetHome, "--experimental-rate"], { home: ambientHome })).code, 0);
        assert.equal(
          (await runCli(["codex", "on", "--home", targetHome, "--config-path", targetCustomPath, "--experimental-rate"], { home: ambientHome })).code,
          0,
        );
        assert.equal(hasNexusCodexRateHook(JSON.parse(await readFile(ambientHooksPath, "utf8"))), true);
        assert.equal(hasNexusCodexRateHook(JSON.parse(await readFile(targetHooksPath, "utf8"))), true);
        assert.equal(hasNexusCodexRateHook(JSON.parse(await readFile(targetCustomHooksPath, "utf8"))), true);

        // 1. CLI opt-out with --home targetHome clears targetHome's profiles and leaves ambientHome untouched.
        const cliOptOut = await runCli(["codex", "on", "--home", targetHome, "--no-experimental-rate"], {
          home: ambientHome,
        });
        assert.equal(cliOptOut.code, 0, cliOptOut.stderr);
        assert.equal(existsSync(targetHooksPath), false, "target default hook removed");
        assert.equal(existsSync(targetCustomHooksPath), false, "target custom hook removed");
        assert.equal(existsSync(ambientHooksPath), true, "ambient HOME hook preserved");
        assert.equal(hasNexusCodexRateHook(JSON.parse(await readFile(ambientHooksPath, "utf8"))), true);

        // 2. Direct enableCodexFireworks with home omitted, configPath outside HOME, and dataDir inside HOME
        //    must remove only configPath's hook without touching ambient HOME's approved hook.
        await installCodexRateHook(targetConfigPath, { passConfigPathArg: true, dataDir: ambientDataDir });
        assert.equal(existsSync(targetHooksPath), true);
        await enableCodexFireworks({
          configPath: targetConfigPath,
          dataDir: ambientDataDir,
          apiKey: "fw_target_key_67890",
          modelId: "auto",
          rateHook: false,
        });
        assert.equal(existsSync(targetHooksPath), false, "explicit target hook removed");
        assert.equal(existsSync(ambientHooksPath), true, "ambient HOME hook not removed across home boundary");
        assert.equal(hasNexusCodexRateHook(JSON.parse(await readFile(ambientHooksPath, "utf8"))), true);
      });
    });
  });

  it("continues cleaning healthy sibling profiles in removeCustomCodexRateHooks before rethrowing the first error", async () => {
    await withTempHomeEnv("codex-rate-custom-sibling-cleanup", async (home) => {
      const dataDir = codexDataDir(home);
      const customBadConfig = path.join(home, "custom-bad", "config.toml");
      const customGoodConfig = path.join(home, "custom-good", "config.toml");
      const badHooksPath = codexHooksPathFor(customBadConfig);
      const goodHooksPath = codexHooksPathFor(customGoodConfig);
      await mkdir(path.dirname(customBadConfig), { recursive: true });
      await mkdir(path.dirname(customGoodConfig), { recursive: true });
      await recordHarnessCustomPath(home, HARNESS.CODEX, { configPath: customBadConfig }, true);
      await recordHarnessCustomPath(home, HARNESS.CODEX, { configPath: customGoodConfig }, true);

      await installCodexRateHook(customBadConfig, { passConfigPathArg: true, dataDir });
      await installCodexRateHook(customGoodConfig, { passConfigPathArg: true, dataDir });
      await writeFile(codexHooksBackupPath(dataDir, customBadConfig), "{ corrupt json");

      await assert.rejects(
        () => removeCustomCodexRateHooks(home, { defaultConfigPath: codexConfigPath(home), dataDir }),
        /corrupt/,
      );
      assert.equal(existsSync(badHooksPath), true, "profile with corrupt backup left intact");
      assert.equal(existsSync(goodHooksPath), false, "healthy sibling custom profile still cleaned");
    });
  });
});
