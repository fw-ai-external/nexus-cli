import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, writeFile, mkdir, access, chmod, lstat, rename, rm, stat, symlink } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parse, parseDocument } from "yaml";
import { providerBackupPath, providerStatePath, removeCustomClaudeCommands, resolveDataDir, userSettingsPath } from "../../lib/harnesses/claude/core.mjs";
import { claudeRateCommandPath, installClaudeRateCommand } from "../../lib/harnesses/claude/rate-hook.mjs";
import { claudeRetryCommandPath, installClaudeRetryCommand } from "../../lib/harnesses/claude/retry-command.mjs";
import { migrateClaudeRetryCommandOnUpgrade } from "../../lib/harnesses/claude/upgrade-migrations.mjs";
import { FIREWORKS_BASE_URL } from "../../lib/fireworks/model-id.mjs";
import { thirdPartyDir } from "../../lib/harnesses/claude-desktop/profile-lane.mjs";
import { opencodeBackupPath, opencodeConfigPath, opencodeDataDir } from "../../lib/harnesses/opencode/core.mjs";
import { piAuthPath, piModelsPath, piSettingsPath } from "../../lib/harnesses/pi/core.mjs";
import { droidBackupPath, droidDataDir, droidSettingsPath, inspectDroidBackup } from "../../lib/harnesses/droid/core.mjs";
import { hermesBackupPath, hermesConfigPath, hermesDataDir, hermesEnvPath, hermesHomePath, inspectHermesBackup } from "../../lib/harnesses/hermes/core.mjs";
import { inspectPiRoamBackup, piRoamBackupPath, piRoamDataDir, piRoamModelsPath } from "../../lib/harnesses/pi-roam/core.mjs";
import { codexBackupPath, codexCatalogPath, codexConfigPath, codexDataDir, CODEX_CATALOG_TOML_REF, enableCodexFireworks } from "../../lib/harnesses/codex/core.mjs";
import { codexHooksBackupPath, codexHooksPathFor, hasNexusCodexRateHook } from "../../lib/harnesses/codex/rate-hook.mjs";
import { resetSecretStoreForTests } from "../../lib/keys/secret-store.mjs";
import { CODEX_AUTO_MODEL_SLUG } from "../../lib/harnesses/codex/catalog.mjs";
import { patchCodexCatalogRefRaw } from "../../lib/harnesses/codex/toml-patch.mjs";
import { globalConfigPath, readGlobalConfig, recordHarnessCustomPath, writeGlobalConfig } from "../../lib/config/global-config.mjs";
import { writeJson } from "../../lib/io/json.mjs";
import { FW_CLAUDE_KEY, FW_CODEX_KEY, seedKeychainConfig, seedServerlessCatalogCache, mockServerlessModel, importSpecifier, isolatedProfileEnv, IS_WINDOWS, itIfPosix, itIfSymlinks, runCli, runFireconnect, supportsVscodeSqlite, withIsolatedProfileEnv, withTempHome } from "../helpers.mjs";
import { fileURLToPath } from "node:url";
import * as registry from "../../lib/harness/registry.mjs";
import { HARNESS } from "../../lib/harness/id.mjs";
import { dedupeRestoreJobs, restoreHarnessConfigs, runUninstallCommand } from "../../lib/cli/commands/global.mjs";
import { vscodeDataDir, vscodeStateDbPath, writeVscodeBackup } from "../../lib/harnesses/vscode/core.mjs";
import { detectVscodeInstall } from "../../lib/harnesses/vscode/install.mjs";
import { ensureItemTable, readItemTableValue, writeItemTableValue } from "../../lib/harnesses/vscode/vscdb-sqlite.mjs";
import { appUserDataDir } from "../../lib/io/user-data-dir.mjs";

const hasVscodeSqlite = await supportsVscodeSqlite();

async function pathExists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function withIsolatedUninstallEnv(home, fn) {
  const prevSecretStore = process.env.NEXUS_SECRET_STORE;
  const prevTest = process.env.NEXUS_TEST;
  const prevKeyStorage = process.env.NEXUS_KEY_STORAGE;
  process.env.NEXUS_TEST = "1";
  process.env.NEXUS_SECRET_STORE = "memory";
  delete process.env.NEXUS_KEY_STORAGE;
  resetSecretStoreForTests();
  try {
    return await withIsolatedProfileEnv(home, fn);
  } finally {
    if (prevSecretStore === undefined) delete process.env.NEXUS_SECRET_STORE;
    else process.env.NEXUS_SECRET_STORE = prevSecretStore;
    if (prevTest === undefined) delete process.env.NEXUS_TEST;
    else process.env.NEXUS_TEST = prevTest;
    if (prevKeyStorage === undefined) delete process.env.NEXUS_KEY_STORAGE;
    else process.env.NEXUS_KEY_STORAGE = prevKeyStorage;
    resetSecretStoreForTests();
  }
}

describe("uninstall", () => {
  it("keeps Nexus data when both harness routing and the fallback flag are unreadable", async () => {
    await withTempHome("uninstall-unverified-routing-", async (home) => {
      const settings = userSettingsPath(home);
      const config = globalConfigPath(home);
      const backup = path.join(path.dirname(config), "claude", "settings-backup.json");
      for (const file of [settings, backup]) await mkdir(path.dirname(file), { recursive: true });
      await writeFile(settings, "{invalid");
      await writeFile(config, "{invalid");
      await writeFile(backup, "saved recovery data");

      const result = await runFireconnect(["uninstall", "--force"], { HOME: home });
      assert.equal(result.code, 1, result.stderr);
      assert.match(result.stdout, /Claude Code could not be restored:\s+Could not verify routing/);
      assert.match(result.stdout, /Nexus CLI is still installed and your backups are intact/);
      assert.equal(await readFile(backup, "utf8"), "saved recovery data");
      assert.equal(await readFile(config, "utf8"), "{invalid");
      assert.equal(await readFile(settings, "utf8"), "{invalid");
    });
  });

  it("does not discover VS Code profiles under the parent process's app data roots", async () => {
    await withTempHome("uninstall-parent-profile-", async (parentHome) => {
      const env = isolatedProfileEnv(parentHome);
      const profilePath = path.join(appUserDataDir(parentHome, "Code - Insiders", { env }), "User", "chatLanguageModels.json");
      await mkdir(path.dirname(profilePath), { recursive: true });
      await writeFile(profilePath, "not valid JSON");

      await withTempHome("uninstall-isolated-profile-", async (home) => {
        const result = await withIsolatedProfileEnv(parentHome, () => runFireconnect(["uninstall", "--force"], { HOME: home }));
        assert.equal(result.code, 0, result.stderr);
        assert.equal(await readFile(profilePath, "utf8"), "not valid JSON");
      });
    });
  });

  for (const platform of ["win32", "linux", "darwin"]) {
    const restoresStandardProfiles = platform === "win32";
    const scope = restoresStandardProfiles ? "the explicit and standard" : "only the explicit";
    it(`${platform}: uninstall --vscode-path restores ${scope} VS Code profiles and clears the install directory`, { skip: !hasVscodeSqlite }, async () => {
      await withTempHome("uninstall-vscode-explicit-profile-", async (home) => {
        const env = isolatedProfileEnv(home);
        const vscodePath = path.join(home, "custom", "User", "chatLanguageModels.json");
        const standardPaths = ["Code", "Code - Insiders"].map((folder) =>
          path.join(appUserDataDir(home, folder, { env }), "User", "chatLanguageModels.json"));
        const original = '[{"name":"User provider"}]\n';
        const routed = '[{"apiKey":"${input:chat.lm.secret.fw-abcdef}"}]';
        const secretId = "chat.lm.secret.fw-abcdef";
        const secretKey = `secret://${secretId}`;
        const profilePaths = [vscodePath, ...standardPaths];
        for (const profilePath of profilePaths) {
          await mkdir(path.dirname(profilePath), { recursive: true });
          await writeFile(profilePath, routed);
          const dbPath = vscodeStateDbPath({ vscodePath: profilePath });
          await ensureItemTable(dbPath);
          await writeItemTableValue(dbPath, secretKey, "test-value");
          await writeVscodeBackup(vscodeDataDir(home), profilePath, {
            fileExisted: true, fileRaw: original, secretIds: [secretId],
          });
        }
        await writeFile(path.join(home, ".nexus", "update-check.json"), "{}");

        await withIsolatedUninstallEnv(home, () => runUninstallCommand(
          { home, platform, vscodePath, force: true }, { checkProcesses: async () => {} },
        ));
        for (const profilePath of profilePaths) {
          const shouldRestore = restoresStandardProfiles || profilePath === vscodePath;
          assert.equal(await readFile(profilePath, "utf8"), shouldRestore ? original : routed, profilePath);
          assert.equal(await readItemTableValue(vscodeStateDbPath({ vscodePath: profilePath }), secretKey), shouldRestore ? "" : "test-value", profilePath);
        }
        await assert.rejects(lstat(path.join(home, ".nexus")), { code: "ENOENT" });
      });
    });
  }

  for (const state of ["backup and marker", "backup only", "marker only"]) {
    it(`win32: restores the non-default VS Code profile with ${state} before removing Nexus state`, { skip: !hasVscodeSqlite }, async () => {
      await withTempHome("uninstall-vscode-profiles-", async (home) => {
        const env = isolatedProfileEnv(home);
        const selected = detectVscodeInstall(undefined, { env, home })?.folder || "Code";
        const other = selected === "Code" ? "Code - Insiders" : "Code";
        const modelsPath = (folder) => path.join(appUserDataDir(home, folder, { env }), "User", "chatLanguageModels.json");
        const selectedPath = modelsPath(selected);
        const otherPath = modelsPath(other);
        const dbPath = vscodeStateDbPath({ vscodePath: otherPath });
        const original = '[{"name":"User provider"}]\n';
        const selectedOriginal = '[{"name":"Default profile provider"}]\n';
        const secretId = "chat.lm.secret.fw-abcdef";
        const secretKey = `secret://${secretId}`;
        await mkdir(path.dirname(selectedPath), { recursive: true });
        await mkdir(path.dirname(otherPath), { recursive: true });
        await writeFile(selectedPath, selectedOriginal);
        const entries = JSON.parse(original);
        if (state !== "backup only") entries.push({ apiKey: "${input:chat.lm.secret.fw-abcdef}" });
        await writeFile(otherPath, JSON.stringify(entries));
        const dataDir = vscodeDataDir(home);
        if (state !== "marker only") {
          await writeVscodeBackup(dataDir, otherPath, { fileExisted: true, fileRaw: original, secretIds: [secretId] });
        }
        await ensureItemTable(dbPath);
        await writeItemTableValue(dbPath, secretKey, "test-value");

        await withIsolatedUninstallEnv(home, async () => {
          for (const platform of ["linux", "darwin"]) {
            const ids = await registry.listHarnessIdsToRestore({ platform }, home);
            assert.ok(!ids.includes(HARNESS.VSCODE), platform);
          }
          await runUninstallCommand({ home, platform: "win32", force: true }, { checkProcesses: async () => {} });
        });
        const restored = await readFile(otherPath, "utf8");
        if (state !== "marker only") assert.equal(restored, original);
        assert.deepEqual(JSON.parse(restored), JSON.parse(original));
        assert.equal(await readItemTableValue(dbPath, secretKey), "");
        assert.equal(await readFile(selectedPath, "utf8"), selectedOriginal);
        assert.equal(await pathExists(dataDir), false);
      });
    });
  }

  it("restores claude, opencode, and codex then removes state", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-uninstall-"));
    const settingsDir = path.join(home, ".claude");
    const opencodeDir = path.join(home, ".config/opencode");
    const codexDir = path.join(home, ".codex");
    await mkdir(settingsDir, { recursive: true });
    await mkdir(opencodeDir, { recursive: true });
    await mkdir(codexDir, { recursive: true });

    const settingsPath = userSettingsPath(home);
    await writeFile(
      settingsPath,
      JSON.stringify({ env: { ANTHROPIC_API_KEY: "sk-ant-original" } }),
    );

    const configPath = opencodeConfigPath(home);
    const opencodeOriginal = JSON.stringify({ model: "openai/gpt-4" }, null, 2) + "\n";
    await writeFile(configPath, opencodeOriginal);

    const codexPath = codexConfigPath(home);
    const codexOriginal = [
      'model_provider = "openai"',
      'model = "gpt-4.1"',
    ].join("\n") + "\n";
    await writeFile(codexPath, codexOriginal);

    await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], { HOME: home }), await runFireconnect(["claude", "on"], { HOME: home }));
    await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], { HOME: home }), await runFireconnect(["opencode", "on"], { HOME: home }));
    await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], { HOME: home, FIREWORKS_API_KEY: "" }), await runFireconnect(["codex", "on"], { HOME: home, FIREWORKS_API_KEY: "" }));

    // Regression (gh fw-ai-external/nexus-cli#12): a leftover ~/.nexus file
    // (e.g. the update-check cache) must not survive uninstall.
    await writeFile(path.join(home, ".nexus/update-check.json"), '{"lastCheck":1}');

    const uninstallResult = await runFireconnect(["uninstall"], { HOME: home });
    assert.equal(uninstallResult.code, 0);

    const restoredClaude = JSON.parse(await readFile(settingsPath, "utf8"));
    assert.equal(restoredClaude.env.ANTHROPIC_API_KEY, "sk-ant-original");

    const restoredOpencode = await readFile(configPath, "utf8");
    assert.equal(restoredOpencode, opencodeOriginal);

    const restoredCodex = await readFile(codexPath, "utf8");
    assert.equal(restoredCodex, codexOriginal);

    assert.equal(await pathExists(globalConfigPath(home)), false);
    assert.equal(await pathExists(path.join(home, ".nexus/claude")), false);
    assert.equal(await pathExists(path.join(home, ".nexus/opencode")), false);
    assert.equal(await pathExists(path.join(home, ".nexus/codex")), false);
    assert.equal(await pathExists(path.join(home, ".codex/fireworks-model-catalog.json")), false);
    // gh #12: nothing left in ~/.nexus, and the dir itself is gone.
    assert.equal(await pathExists(path.join(home, ".nexus/update-check.json")), false);
    assert.equal(await pathExists(path.join(home, ".nexus")), false);
  });

  it("win32: restores other harnesses before aborting uninstall for a malformed VS Code profile", { skip: process.platform !== "win32" }, async () => {
    await withTempHome("uninstall-malformed-vscode-", async (home) => {
      const env = isolatedProfileEnv(home);
      const selected = detectVscodeInstall(undefined, { env, home })?.folder || "Code";
      const other = selected === "Code" ? "Code - Insiders" : "Code";
      const modelsPath = path.join(appUserDataDir(home, other, { env }), "User", "chatLanguageModels.json");
      await mkdir(path.dirname(modelsPath), { recursive: true });
      await writeFile(modelsPath, "not valid JSON");

      const settingsPath = userSettingsPath(home);
      const original = JSON.stringify({ env: { ANTHROPIC_API_KEY: "sk-ant-original" } });
      await mkdir(path.dirname(settingsPath), { recursive: true });
      await writeFile(settingsPath, original);
      const login = await runFireconnect(["login", "--api-key", "fw_test_key_12345"], { HOME: home });
      assert.equal(login.code, 0, login.stderr);
      const on = await runFireconnect(["claude", "on"], { HOME: home });
      assert.equal(on.code, 0, on.stderr);
      assert.notEqual(await readFile(settingsPath, "utf8"), original);
      const cachePath = path.join(home, ".nexus", "update-check.json");
      await writeFile(cachePath, "{}");

      const result = await runCli(["uninstall", "--force"], { home, env });
      assert.equal(result.code, 1);
      assert.match(result.stdout, /Stopped before removing Nexus CLI\./);
      assert.match(result.stdout, /VS Code could not be restored:[\s\S]*chatLanguageModels\.json is not valid JSON/);
      assert.equal(await readFile(settingsPath, "utf8"), original);
      assert.equal(await readFile(modelsPath, "utf8"), "not valid JSON");
      assert.equal(await readFile(cachePath, "utf8"), "{}");
    });
  });

  it("restores codex from a legacy fireworks-azure routing on uninstall", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-uninstall-legacy-azure-"));
    await mkdir(path.join(home, ".codex"), { recursive: true });

    // The state an Azure-enabled install is left in after the Azure removal:
    // config.toml still routes through fireworks-azure (which Codex CLI 0.160+
    // refuses to load), and the pre-Nexus snapshot is the only way back.
    const configPath = codexConfigPath(home);
    const codexOriginal = 'model = "gpt-4.1"\n';
    const legacyAzureRouting = [
      'model_provider = "fireworks-azure"',
      'model = "FW-GLM-5.2"',
      "",
      "[model_providers.fireworks-azure]",
      'name = "Fireworks Azure"',
      'base_url = "https://example-resource.services.ai.azure.com/openai/v1"',
      'wire_api = "chat"',
      'env_key = "AZURE_API_KEY"',
      "requires_openai_auth = false",
    ].join("\n") + "\n";
    await writeFile(configPath, legacyAzureRouting);

    const backupPath = codexBackupPath(codexDataDir(home), configPath);
    await mkdir(path.dirname(backupPath), { recursive: true, mode: 0o700 });
    await writeJson(backupPath, {
      configPath: path.resolve(configPath),
      snapshot: { existed: true, raw: codexOriginal },
    });

    const uninstallResult = await runFireconnect(["uninstall"], { HOME: home });
    assert.equal(uninstallResult.code, 0, uninstallResult.stderr);

    assert.equal(await readFile(configPath, "utf8"), codexOriginal);
    assert.equal(await pathExists(path.join(home, ".nexus/codex")), false);
  });

  it("keeps codex catalog when uninstall cannot disable codex", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-uninstall-codex-off-fail-"));
    await mkdir(path.join(home, ".codex"), { recursive: true });

    await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], { HOME: home, FIREWORKS_API_KEY: "" }), await runFireconnect(["codex", "on"], { HOME: home, FIREWORKS_API_KEY: "" }));

    const configPath = codexConfigPath(home);
    const catalogPath = path.join(home, ".codex/fireworks-model-catalog.json");
    await writeFile(
      configPath,
      patchCodexCatalogRefRaw(await readFile(configPath, "utf8"), CODEX_CATALOG_TOML_REF),
      "utf8",
    );
    await writeFile(catalogPath, '{"models":[]}', "utf8");

    const backupPath = codexBackupPath(codexDataDir(home), configPath);
    await writeJson(backupPath, {
      configPath: "/different/config.toml",
      snapshot: { existed: true, raw: 'model = "gpt-4.1"\n' },
    });

    const uninstallResult = await runFireconnect(["uninstall"], { HOME: home });
    assert.notEqual(uninstallResult.code, 0);
    assert.match(uninstallResult.stderr, /failed to restore codex/i);
    assert.equal(await pathExists(catalogPath), true);
    assert.match(await readFile(configPath, "utf8"), /model_catalog_json/);
  });

  it("keeps codex catalog on uninstall when restored config still references it", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-uninstall-keep-catalog-"));
    await mkdir(path.join(home, ".codex"), { recursive: true });

    await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], { HOME: home, FIREWORKS_API_KEY: "" }), await runFireconnect(["codex", "on"], { HOME: home, FIREWORKS_API_KEY: "" }));

    const configPath = codexConfigPath(home);
    const catalogPath = path.join(home, ".codex/fireworks-model-catalog.json");
    await writeFile(
      configPath,
      patchCodexCatalogRefRaw(await readFile(configPath, "utf8"), CODEX_CATALOG_TOML_REF),
      "utf8",
    );
    await writeFile(catalogPath, '{"models":[]}', "utf8");

    const original = [
      'model_provider = "openai"',
      `model_catalog_json = "${CODEX_CATALOG_TOML_REF}"`,
      'model = "gpt-4.1"',
      "",
    ].join("\n");
    await writeJson(codexBackupPath(codexDataDir(home), configPath), {
      configPath: path.resolve(configPath),
      snapshot: { existed: true, raw: original },
    });

    const offResult = await runFireconnect(["codex", "off"], { HOME: home });
    assert.equal(offResult.code, 0);
    assert.equal(await pathExists(catalogPath), true);

    const uninstallResult = await runFireconnect(["uninstall"], { HOME: home });
    assert.equal(uninstallResult.code, 0);
    assert.equal(await pathExists(catalogPath), true);
    assert.match(await readFile(configPath, "utf8"), /model_catalog_json/);
  });

  it("does not mutate settings when harness was configured but not enabled", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-uninstall-config-only-"));
    const settingsDir = path.join(home, ".claude");
    await mkdir(settingsDir, { recursive: true });

    const settingsPath = userSettingsPath(home);
    const originalSettings = JSON.stringify({
      env: { ANTHROPIC_API_KEY: "sk-ant-original" },
    });
    await writeFile(settingsPath, originalSettings);

    // Harness registered (present in config) but never enabled.
    await writeGlobalConfig(home, { harnesses: { claude: { enabled: false } } });

    const uninstallResult = await runFireconnect(["uninstall"], { HOME: home });
    assert.equal(uninstallResult.code, 0);

    const after = await readFile(settingsPath, "utf8");
    assert.equal(after, originalSettings);
  });

  it("still counts OpenCode as routed when its Nexus backup is unreadable", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-uninstall-opencode-bad-backup-"));
    const configPath = opencodeConfigPath(home);
    await mkdir(path.dirname(configPath), { recursive: true });
    await writeFile(configPath, `${JSON.stringify({
      model: "fireworks-ai/accounts/fireworks/models/example-model",
      provider: { "fireworks-ai": { options: { apiKey: "{env:FIREWORKS_API_KEY}" } } },
    }, null, 2)}\n`);
    const backupPath = opencodeBackupPath(opencodeDataDir(home), configPath);
    await mkdir(path.dirname(backupPath), { recursive: true });
    await writeFile(backupPath, "{ not json");

    assert.equal((await registry.listRoutedHarnessIds({}, home)).includes(HARNESS.OPENCODE), true);
  });

  it("leaves the user's own OpenCode Fireworks provider alone when Nexus never turned it on", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-uninstall-own-opencode-"));
    const configPath = opencodeConfigPath(home);
    await mkdir(path.dirname(configPath), { recursive: true });
    const original = `${JSON.stringify({
      model: "fireworks-ai/accounts/fireworks/models/example-model",
      provider: { "fireworks-ai": { options: { apiKey: "{env:FIREWORKS_API_KEY}" } } },
    }, null, 2)}\n`;
    await writeFile(configPath, original);
    await mkdir(path.join(home, ".nexus"), { recursive: true });

    assert.equal((await registry.listRoutedHarnessIds({}, home)).includes(HARNESS.OPENCODE), false);
    const uninstallResult = await runFireconnect(["uninstall", "--force"], { HOME: home });
    assert.equal(uninstallResult.code, 0, uninstallResult.stderr);
    assert.equal(await readFile(configPath, "utf8"), original);
  });

});

describe("uninstall after a Claude Desktop on that failed midway", { skip: process.platform === "win32" }, () => {
  it("uninstall --force restores Desktop's profile library byte for byte", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-uninstall-desktop-"));
    const lib = path.join(thirdPartyDir(home), "configLibrary");
    const deviceConfig = path.join(thirdPartyDir(home), "claude_desktop_config.json");
    const original = JSON.stringify({ inferenceGatewayBaseUrl: "https://gateway.example.com" });
    const meta = JSON.stringify({ appliedId: "original", entries: [{ id: "original", name: "Original" }] });
    await mkdir(lib, { recursive: true });
    await writeFile(path.join(lib, "original.json"), original);
    await writeFile(path.join(lib, "_meta.json"), meta);
    // A directory where the device config belongs makes `on` fail after
    // Desktop already points at the Fireworks profile.
    await mkdir(deviceConfig);
    // Pin the child's config root so a runner's XDG_CONFIG_HOME can't move Desktop's data dir.
    const env = { HOME: home, XDG_CONFIG_HOME: path.join(home, ".config") };

    await runFireconnect(["login", "--api-key", "fw_test_cataloged_key_12345"], env);
    const failed = await runFireconnect(["claude-desktop", "on"], env);
    assert.notEqual(failed.code, 0, "on fails at the device-config step");
    assert.notEqual(await readFile(path.join(lib, "_meta.json"), "utf8"), meta, "Desktop was left on the Fireworks profile");
    await rm(deviceConfig, { recursive: true });

    const uninstall = await runFireconnect(["uninstall", "--force"], env);
    assert.equal(uninstall.code, 0, uninstall.stderr);
    assert.equal(await readFile(path.join(lib, "_meta.json"), "utf8"), meta, "uninstall restored the profile library");
    assert.equal(await readFile(path.join(lib, "original.json"), "utf8"), original);
    assert.equal(await pathExists(path.join(home, ".nexus")), false);
  });
});

describe("uninstall (interactive path)", () => {
  // Drive runUninstallCommand in-process with a faked TTY so the interactive
  // (per-harness, non-forced) branch runs. Stub the harness registry so we
  // control each `off` outcome and can assert per-harness data-dir deletion
  // ordering: a dir is removed only after its `off` succeeds; a failed harness
  // keeps its dir so `off` stays recoverable.

  function withFakedTTY(fn) {
    const realStdin = process.stdin;
    const realIsTTY = realStdin.isTTY;
    Object.defineProperty(realStdin, "isTTY", { value: true, configurable: true });
    return Promise.resolve(fn()).finally(() => {
      Object.defineProperty(realStdin, "isTTY", { value: realIsTTY, configurable: true });
    });
  }

  const withHome = withIsolatedUninstallEnv;

  /**
   * Present a harness as routed (or not) and optionally stub its `off`.
   *
   * "On" is resolved from the harness's own config via `providerStatus`, not
   * from Nexus's `enabled` flag, so a test that wants a harness treated
   * as on has to say so here — writing `enabled: true` into the global config
   * is not enough and would silently test nothing.
   *
   * @returns {() => void} restores the adapter
   */
  function stubHarness(id, { routed = true, off } = {}) {
    const adapter = registry.getHarness(id);
    const orig = { off: adapter.off, providerStatus: adapter.providerStatus, ownsRouting: adapter.ownsRouting };
    adapter.providerStatus = async () => (routed ? "fireworks" : "none");
    adapter.ownsRouting = async () => routed;
    if (off) {
      adapter.off = off;
    }
    return () => {
      adapter.off = orig.off;
      adapter.providerStatus = orig.providerStatus;
      adapter.ownsRouting = orig.ownsRouting;
    };
  }

  it("deletes each harness data dir only after its off succeeds", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-uninstall-interactive-"));
    // Two registered harnesses with on-disk data dirs.
    await writeGlobalConfig(home, { harnesses: { claude: { enabled: true }, opencode: { enabled: true } } });
    await mkdir(path.join(home, ".nexus/claude"), { recursive: true });
    await mkdir(path.join(home, ".nexus/opencode"), { recursive: true });
    await writeFile(path.join(home, ".nexus/claude/marker"), "1");
    await writeFile(path.join(home, ".nexus/opencode/marker"), "1");

    let claudeOffCalls = 0;
    let opencodeOffCalls = 0;
    const restore = [
      stubHarness(HARNESS.CLAUDE, { off: async () => { claudeOffCalls += 1; } }),
      stubHarness(HARNESS.OPENCODE, {
        off: async () => { opencodeOffCalls += 1; throw new Error("boom"); },
      }),
    ];

    const origExitCode = process.exitCode;
    process.exitCode = undefined;
    try {
      await withHome(home, () => withFakedTTY(() => runUninstallCommand({ force: false })));
    } finally {
      restore.forEach((fn) => fn());
    }

    assert.equal(claudeOffCalls, 1, "claude off ran once");
    assert.equal(opencodeOffCalls, 1, "opencode off ran once");
    // Succeeded harness: its data dir was removed right after off succeeded.
    assert.equal(await pathExists(path.join(home, ".nexus/claude/marker")), false,
      "claude data dir removed after successful off");
    // Failed harness: its backup survives. Uninstall stops before the global
    // cleanup precisely so this stays usable for a retry.
    assert.equal(await pathExists(path.join(home, ".nexus/opencode/marker")), true,
      "failed harness keeps its backup");
    assert.notEqual(process.exitCode, 0, "non-zero exit on off failure");
    process.exitCode = origExitCode;
  });

  it("interactive path does not force (lets the IDE guard run)", async () => {
    // The interactive branch passes ctx.force (false) to off, not hardcoded
    // true. Assert by capturing the force flag the adapter's off receives.
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-uninstall-interactive-force-"));
    await writeGlobalConfig(home, { harnesses: { claude: { enabled: true } } });
    await mkdir(path.join(home, ".nexus/claude"), { recursive: true });

    let capturedForce;
    const restore = stubHarness(HARNESS.CLAUDE, {
      off: async (ctx) => { capturedForce = ctx.force; },
    });
    const origExitCode = process.exitCode;
    process.exitCode = undefined;
    try {
      await withHome(home, () => withFakedTTY(() => runUninstallCommand({ force: false })));
    } finally {
      restore();
    }
    assert.equal(capturedForce, false, "interactive path must not force");
    process.exitCode = origExitCode;
  });

  it("omits harnesses that are not on from the checklist entirely", async () => {
    // A harness that is not routed has nothing to restore. It must not be
    // listed, and its `off` must not run — every harness in the config used to
    // be listed, so ones that were off rendered as "wasn't connected".
    // Note the config claims opencode is enabled: its real config says
    // otherwise, and the harness's own config wins.
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-uninstall-onlyon-"));
    await writeGlobalConfig(home, {
      harnesses: { claude: { enabled: true }, opencode: { enabled: true } },
    });
    await mkdir(path.join(home, ".nexus/cli"), { recursive: true });

    const ran = [];
    const restore = [
      stubHarness(HARNESS.CLAUDE, {
        routed: true,
        off: async () => { ran.push("claude"); return "restored"; },
      }),
      stubHarness(HARNESS.OPENCODE, {
        routed: false,
        off: async () => { ran.push("opencode"); return "restored"; },
      }),
    ];

    let out = "";
    const realWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = (chunk) => { out += String(chunk); return true; };
    const origExitCode = process.exitCode;
    process.exitCode = undefined;
    try {
      await withHome(home, () => withFakedTTY(() => runUninstallCommand({ force: false })));
    } finally {
      process.stdout.write = realWrite;
      restore.forEach((fn) => fn());
      process.exitCode = origExitCode;
    }

    assert.deepEqual(ran, ["claude"], "only the routed harness runs off");
    assert.match(out, /Claude Code/);
    assert.doesNotMatch(out, /OpenCode/, "an unrouted harness must not be listed");
    assert.doesNotMatch(out, /wasn't connected/, "no not-connected noise");
  });

  it("restores a harness that is routed but missing from config", async () => {
    // Regression: discovery used to read only config.harnesses, so a lost or
    // reinstalled ~/.nexus meant no `off` ran at all — uninstall deleted
    // the backup while leaving the harness pointed at Fireworks with its
    // built-in models hidden, which is unrecoverable. providerStatus reads the
    // harness's real config, so it catches what the config map misses.
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-uninstall-orphan-"));
    // No config.json at all — just an installed CLI.
    await mkdir(path.join(home, ".nexus/cli"), { recursive: true });

    let offRan = false;
    const restore = stubHarness(HARNESS.CURSOR, {
      routed: true,
      off: async () => { offRan = true; return "stripped"; },
    });
    const origExitCode = process.exitCode;
    process.exitCode = undefined;
    try {
      await withHome(home, () => withFakedTTY(() => runUninstallCommand({ force: false })));
    } finally {
      restore();
      process.exitCode = origExitCode;
    }
    assert.equal(offRan, true, "a routed harness must be restored even without a config entry");
  });

  it("does not restore harnesses that are not routed", async () => {
    // The discovery probe must not drag in every harness — only routed ones.
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-uninstall-notrouted-"));
    await mkdir(path.join(home, ".nexus/cli"), { recursive: true });

    let offRan = false;
    const restore = stubHarness(HARNESS.CURSOR, {
      routed: false,
      off: async () => { offRan = true; },
    });
    const origExitCode = process.exitCode;
    process.exitCode = undefined;
    try {
      await withHome(home, () => withFakedTTY(() => runUninstallCommand({ force: false })));
    } finally {
      restore();
      process.exitCode = origExitCode;
    }
    assert.equal(offRan, false, "an unrouted harness must be left alone");
  });

  it("aborts before cleanup when a restore fails, keeping FireConnect usable", async () => {
    // Regression: a failed `off` leaves that harness routed through Fireworks,
    // and its backup is the only way back. Uninstall must not remove the
    // backup, the config, or the CLI needed to retry. The likely trigger is
    // the user declining to quit Cursor — deleting their backup in response
    // would be indefensible.
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-uninstall-abort-"));
    await writeGlobalConfig(home, { harnesses: { cursor: { enabled: true } } });
    await mkdir(path.join(home, ".nexus/cursor"), { recursive: true });
    await writeFile(path.join(home, ".nexus/cursor/cursor-backup.json"), '{"snapshot":{}}');
    await mkdir(path.join(home, ".nexus/cli"), { recursive: true });
    await mkdir(path.join(home, ".local/bin"), { recursive: true });
    await writeFile(path.join(home, ".local/bin/nexus"), "exec node /cli/packages/setup-cli/bin/nexus.mjs \"$@\"\n");

    const restore = stubHarness(HARNESS.CURSOR, {
      off: async () => { throw new Error("Cursor is running."); },
    });
    const origExitCode = process.exitCode;
    process.exitCode = undefined;
    try {
      await withHome(home, () => withFakedTTY(() => runUninstallCommand({ force: false })));
    } finally {
      restore();
    }

    assert.notEqual(process.exitCode, 0, "exits non-zero");
    process.exitCode = origExitCode;
    assert.equal(await pathExists(path.join(home, ".nexus/cursor/cursor-backup.json")), true,
      "backup preserved for retry");
    assert.equal(await pathExists(path.join(home, ".nexus/cli")), true,
      "CLI preserved so the retry is runnable");
    assert.equal(await pathExists(path.join(home, ".local/bin/nexus")), true,
      "launcher preserved so the retry is runnable");
    assert.equal(await pathExists(globalConfigPath(home)), true, "config preserved");
  });

  it("passes quiet to off so harness narration does not fight the checklist", async () => {
    // Regression: engineOff (and claude's own off) print restored/restart lines
    // to stdout during the off call. Uninstall prints its own checklist and a
    // single restart reminder, so it must silence them.
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-uninstall-quiet-"));
    await writeGlobalConfig(home, { harnesses: { claude: { enabled: true } } });
    await mkdir(path.join(home, ".nexus/claude"), { recursive: true });

    let capturedQuiet;
    const restore = stubHarness(HARNESS.CLAUDE, {
      off: async (ctx) => { capturedQuiet = ctx.quiet; return "restored"; },
    });
    const origExitCode = process.exitCode;
    process.exitCode = undefined;
    try {
      await withHome(home, () => withFakedTTY(() => runUninstallCommand({ force: false })));
    } finally {
      restore();
      process.exitCode = origExitCode;
    }
    assert.equal(capturedQuiet, true, "interactive uninstall must pass quiet");
  });

  it("reports the real off outcome in the checklist", async () => {
    // A harness that was never connected must not be reported as "restored".
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-uninstall-outcome-"));
    await writeGlobalConfig(home, { harnesses: { claude: { enabled: true } } });
    await mkdir(path.join(home, ".nexus/claude"), { recursive: true });

    // Routed, so it is listed — but `off` finds nothing to undo (state drift).
    const restore = stubHarness(HARNESS.CLAUDE, { off: async () => "none" });
    let out = "";
    const realWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = (chunk) => { out += String(chunk); return true; };
    const origExitCode = process.exitCode;
    process.exitCode = undefined;
    try {
      await withHome(home, () => withFakedTTY(() => runUninstallCommand({ force: false })));
    } finally {
      process.stdout.write = realWrite;
      restore();
      process.exitCode = origExitCode;
    }
    assert.match(out, /wasn't connected/, "outcome 'none' must not claim a restore");
    assert.doesNotMatch(out, /Your original settings are back/,
      "nothing was restored, so the farewell must not claim otherwise");
  });

  it("still removes files when no harnesses are registered (installed CLI only)", async () => {
    // Regression: an install with no `fci <harness> on` yet has an empty
    // harnesses map but Nexus files on disk. Uninstall must remove the
    // files, not bail out with "Nexus is not installed."
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-uninstall-no-harnesses-"));
    // No global config / no harnesses — but the CLI launcher + ~/.nexus exist.
    await mkdir(path.join(home, ".nexus/cli"), { recursive: true });
    await writeFile(path.join(home, ".nexus/cli/marker"), "1");
    await mkdir(path.join(home, ".local/bin"), { recursive: true });
    await writeFile(path.join(home, ".local/bin/nexus"), "exec node /cli/packages/setup-cli/bin/nexus.mjs \"$@\"\n");

    const origExitCode = process.exitCode;
    process.exitCode = undefined;
    try {
      await withHome(home, () => withFakedTTY(() => runUninstallCommand({ force: false })));
    } finally {
      process.exitCode = origExitCode;
    }
    assert.equal(await pathExists(path.join(home, ".nexus")), false,
      "~/.nexus removed even with no harnesses");
    assert.equal(await pathExists(path.join(home, ".local/bin/nexus")), false,
      "launcher removed even with no harnesses");
  });

  it("says 'not installed' only when there are no harnesses and no files", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-uninstall-truly-absent-"));
    // Nothing on disk, no config.
    const origExitCode = process.exitCode;
    process.exitCode = undefined;
    let stdout = "";
    const realWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = (chunk) => { stdout += String(chunk); return true; };
    try {
      await withHome(home, () => withFakedTTY(() => runUninstallCommand({ force: false })));
    } finally {
      process.stdout.write = realWrite;
      process.exitCode = origExitCode;
    }
    assert.match(stdout, /Nexus CLI is not installed\./);
  });

  it("non-interactive --force stops before cleanup when a restore fails", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-uninstall-force-fail-"));
    await writeGlobalConfig(home, { harnesses: { opencode: { enabled: true } } });
    await mkdir(path.join(home, ".nexus/opencode"), { recursive: true });
    await writeFile(path.join(home, ".nexus/opencode/marker"), "1");
    await mkdir(path.join(home, ".nexus/cli"), { recursive: true });
    const restore = stubHarness(HARNESS.OPENCODE, { off: async () => { throw new Error("boom"); } });
    const origExitCode = process.exitCode;
    process.exitCode = undefined;
    try {
      await withHome(home, () => runUninstallCommand({ force: true }));
      assert.equal(process.exitCode, 1);
    } finally {
      restore();
      process.exitCode = origExitCode;
    }
    assert.equal(await pathExists(path.join(home, ".nexus/opencode/marker")), true, "backup kept for a retry");
    assert.equal(await pathExists(path.join(home, ".nexus/cli")), true, "CLI kept for a retry");
  });

  it("non-interactive --force path still forces every off", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-uninstall-force-flag-"));
    await writeGlobalConfig(home, { harnesses: { claude: { enabled: true } } });
    await mkdir(path.join(home, ".nexus/claude"), { recursive: true });

    let capturedForce;
    const restore = stubHarness(HARNESS.CLAUDE, {
      off: async (ctx) => { capturedForce = ctx.force; },
    });
    const origExitCode = process.exitCode;
    process.exitCode = undefined;
    try {
      // --force → ctx.force true → non-interactive branch forces.
      await withHome(home, () => runUninstallCommand({ force: true }));
    } finally {
      restore();
    }
    assert.equal(capturedForce, true, "--force forces every off");
    process.exitCode = origExitCode;
  });

});

describe("uninstall launchers", () => {
  it("removes the launchers it installed under either name but not another tool's", async () => {
    for (const [content, kept] of [
      ["exec node /cli/packages/setup-cli/bin/nexus.mjs \"$@\"\n", false],
      ["#!/bin/sh\nexec other-tool \"$@\"\n", true],
    ]) {
      const home = await mkdtemp(path.join(os.tmpdir(), "fc-uninstall-nexus-"));
      const bin = path.join(home, ".local/bin");
      await mkdir(bin, { recursive: true });
      await writeFile(path.join(bin, "fireconnect"), "exec node /cli/packages/setup-cli/bin/fireconnect.mjs \"$@\"\n");
      await writeFile(path.join(bin, "nexus"), content);

      const result = await runFireconnect(["uninstall"], { HOME: home });
      assert.equal(result.code, 0);
      assert.equal(await pathExists(path.join(bin, "fireconnect")), false);
      assert.equal(await pathExists(path.join(bin, "nexus")), kept);
    }
  });
});

describe("uninstall data directories", () => {
  it("removes ~/.nexus and an unfinished move's ~/.fireconnect", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-uninstall-deferred-"));
    await mkdir(path.join(home, ".fireconnect"), { recursive: true });
    await writeFile(path.join(home, ".fireconnect/update-check.json"), "{}");
    // The deferred-move link: relative elsewhere, an absolute junction on Windows (as the migration makes it).
    await (IS_WINDOWS
      ? symlink(path.join(home, ".fireconnect"), path.join(home, ".nexus"), "junction")
      : symlink(".fireconnect", path.join(home, ".nexus"), "dir"));

    const result = await runFireconnect(["uninstall"], { HOME: home });
    assert.equal(result.code, 0);
    await assert.rejects(lstat(path.join(home, ".nexus")), { code: "ENOENT" });
    await assert.rejects(lstat(path.join(home, ".fireconnect")), { code: "ENOENT" });
  });
});

describe("legacy data directory next to an existing ~/.nexus", () => {
  it("merges the old backups in, so off and uninstall work", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-uninstall-merge-"));
    await mkdir(path.join(home, ".fireconnect/claude"), { recursive: true });
    await writeFile(path.join(home, ".fireconnect/claude/settings.backup.json"), "{}");
    await mkdir(path.join(home, ".nexus"), { recursive: true });

    for (const args of [["claude", "off"], ["uninstall"]]) {
      const result = await runFireconnect(args, { HOME: home });
      assert.equal(result.code, 0, `${args.join(" ")}: ${result.stderr}`);
    }
    assert.equal(await pathExists(path.join(home, ".nexus")), false);
    assert.equal(await pathExists(path.join(home, ".fireconnect")), false);
  });
  it("keeps an unrecorded ~/.nexus-pre with nested personal files and prints no note", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-uninstall-nexus-pre-personal-"));
    await mkdir(path.join(home, ".nexus-pre/cli"), { recursive: true });
    await writeFile(path.join(home, ".nexus-pre/cli/personal-notes.txt"), "personal notes");
    await mkdir(path.join(home, ".nexus"), { recursive: true });

    const result = await runFireconnect(["uninstall"], { HOME: home });

    assert.equal(result.code, 0, result.stderr);
    assert.equal(await pathExists(path.join(home, ".nexus-pre")), true);
    assert.equal(await readFile(path.join(home, ".nexus-pre/cli/personal-notes.txt"), "utf8"), "personal notes");
    assert.doesNotMatch(result.stdout, /Left ~\/\.nexus-pre:/);
  });

  it("leaves stored keys and other files in an unrecorded aside and names the keys", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-uninstall-nexus-pre-strong-"));
    await mkdir(path.join(home, ".nexus-pre"), { recursive: true });
    await writeFile(path.join(home, ".nexus-pre/key-storage.json"), "{}");
    await writeFile(path.join(home, ".nexus-pre/.api-key"), "synthetic-api-key");
    await writeFile(path.join(home, ".nexus-pre/.secret-memory-abc"), "synthetic-memory-key");
    await writeFile(path.join(home, ".nexus-pre/minted-key.json"), JSON.stringify({ keyId: "key-123" }));
    await writeFile(path.join(home, ".nexus-pre/notes.txt"), "personal notes");
    await mkdir(path.join(home, ".nexus"), { recursive: true });

    const result = await runFireconnect(["uninstall"], { HOME: home });

    assert.equal(result.code, 0, result.stderr);
    assert.equal(await pathExists(path.join(home, ".nexus-pre")), true);
    assert.equal(await readFile(path.join(home, ".nexus-pre/key-storage.json"), "utf8"), "{}");
    assert.equal(await readFile(path.join(home, ".nexus-pre/.api-key"), "utf8"), "synthetic-api-key");
    assert.equal(await readFile(path.join(home, ".nexus-pre/.secret-memory-abc"), "utf8"), "synthetic-memory-key");
    assert.equal(await readFile(path.join(home, ".nexus-pre/notes.txt"), "utf8"), "personal notes");
    assert.equal(
      await readFile(path.join(home, ".nexus-pre/minted-key.json"), "utf8"),
      JSON.stringify({ keyId: "key-123" }),
    );
    assert.match(result.stdout, /Left ~\/\.nexus-pre: it looks like a backup from an older Nexus version and still holds stored keys \(\.api-key, \.secret-memory-abc\)\. Delete it yourself if you don't need it\./);
  });

  it("leaves another tool's key-storage.json and .api-key in an unrecorded aside", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-uninstall-foreign-nexus-pre-"));
    const aside = path.join(home, ".nexus-pre");
    await mkdir(aside, { recursive: true });
    await writeFile(path.join(aside, "key-storage.json"), '{"owner":"other-tool"}');
    await writeFile(path.join(aside, ".api-key"), "synthetic-other-tool-key");
    await mkdir(path.join(home, ".nexus"), { recursive: true });

    const result = await runFireconnect(["uninstall"], { HOME: home });

    assert.equal(result.code, 0, result.stderr);
    assert.equal(await readFile(path.join(aside, "key-storage.json"), "utf8"), '{"owner":"other-tool"}');
    assert.equal(await readFile(path.join(aside, ".api-key"), "utf8"), "synthetic-other-tool-key");
    assert.match(result.stdout, /still holds stored keys \(\.api-key\)\./);
  });

  it("prints the backup note when an unrecorded aside has no detected key files", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-uninstall-nexus-pre-no-keys-"));
    await mkdir(path.join(home, ".nexus-pre"), { recursive: true });
    await writeFile(path.join(home, ".nexus-pre/key-storage.json"), "{}");
    await mkdir(path.join(home, ".nexus"), { recursive: true });

    const result = await runFireconnect(["uninstall"], { HOME: home });

    assert.equal(result.code, 0, result.stderr);
    assert.equal(await readFile(path.join(home, ".nexus-pre/key-storage.json"), "utf8"), "{}");
    assert.match(result.stdout, /Left ~\/\.nexus-pre: it looks like a backup from an older Nexus version\. Delete it yourself if you don't need it\./);
  });

  // A file symlink is the case under test; a junction can only point at a directory.
  itIfSymlinks("does not follow a key-file symlink in an unrecorded aside", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-uninstall-nexus-pre-symlink-"));
    const aside = path.join(home, ".nexus-pre");
    const outsideKey = path.join(home, "outside-api-key.txt");
    await mkdir(aside, { recursive: true });
    await writeFile(path.join(aside, "key-storage.json"), "{}");
    await writeFile(path.join(aside, ".secret-memory-abc"), "synthetic-memory-key");
    await writeFile(outsideKey, "synthetic-external-api-key");
    await symlink(outsideKey, path.join(aside, ".api-key"));
    await mkdir(path.join(aside, "cli"), { recursive: true });
    await writeFile(path.join(aside, "notes.txt"), "personal notes");
    await mkdir(path.join(home, ".nexus"), { recursive: true });

    const result = await runFireconnect(["uninstall"], { HOME: home });

    assert.equal(result.code, 0, result.stderr);
    assert.equal((await lstat(path.join(aside, ".api-key"))).isSymbolicLink(), true);
    assert.equal(await readFile(outsideKey, "utf8"), "synthetic-external-api-key");
    assert.equal(await readFile(path.join(aside, ".secret-memory-abc"), "utf8"), "synthetic-memory-key");
    assert.equal(await readFile(path.join(aside, "key-storage.json"), "utf8"), "{}");
    assert.equal(await readFile(path.join(aside, "notes.txt"), "utf8"), "personal notes");
    assert.match(result.stdout, /still holds stored keys \(\.secret-memory-abc\)\./);
  });

  it("keeps an unrecorded ~/.nexus-pre with only .api-key and prints no note", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-uninstall-nexus-pre-api-key-only-"));
    await mkdir(path.join(home, ".nexus-pre"), { recursive: true });
    await writeFile(path.join(home, ".nexus-pre/.api-key"), "synthetic-api-key");
    await mkdir(path.join(home, ".nexus"), { recursive: true });

    const result = await runFireconnect(["uninstall"], { HOME: home });

    assert.equal(result.code, 0, result.stderr);
    assert.equal(await readFile(path.join(home, ".nexus-pre/.api-key"), "utf8"), "synthetic-api-key");
    assert.doesNotMatch(result.stdout, /Left ~\/\.nexus-pre:|Removed stored keys from ~\/\.nexus-pre/);
  });

  it("removes a recorded ~/.nexus-pre aside", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-uninstall-nexus-pre-recorded-"));
    await mkdir(path.join(home, ".nexus-pre"), { recursive: true });
    await writeFile(path.join(home, ".nexus-pre/legacy-copy.txt"), "recorded aside");
    await mkdir(path.join(home, ".nexus"), { recursive: true });
    await writeFile(path.join(home, ".nexus/set-aside.json"), '[".nexus-pre"]\n');

    const result = await runFireconnect(["uninstall"], { HOME: home });

    assert.equal(result.code, 0, result.stderr);
    assert.equal(await pathExists(path.join(home, ".nexus-pre")), false);
    assert.doesNotMatch(result.stdout, /Left ~\/\.nexus-pre:/);
  });

  it("finishes when the recorded ~/.nexus-pre is missing", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-uninstall-nexus-pre-missing-"));
    await mkdir(path.join(home, ".nexus"), { recursive: true });
    await writeFile(path.join(home, ".nexus/set-aside.json"), '[".nexus-pre", ".nexus-pre-1"]\n');

    const result = await runFireconnect(["uninstall"], { HOME: home });

    assert.equal(result.code, 0, result.stderr);
    assert.equal(await pathExists(path.join(home, ".nexus")), false);
    assert.equal(await pathExists(path.join(home, ".nexus-pre")), false);
    assert.doesNotMatch(`${result.stdout}${result.stderr}`, /Left ~\/\.nexus-pre:|Couldn't remove|could not remove/i);
  });

  it("removes a kept ~/.nexus-pre, and only the link when it points into dotfiles", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-uninstall-nexus-pre-"));
    await mkdir(path.join(home, "dotfiles/fireconnect"), { recursive: true });
    await writeFile(path.join(home, "dotfiles/fireconnect/config.json"), "{}");
    // "junction" is ignored off Windows; there it needs no symlink privilege.
    await symlink(path.join(home, "dotfiles/fireconnect"), path.join(home, ".fireconnect"), IS_WINDOWS ? "junction" : "dir");
    await mkdir(path.join(home, ".nexus"), { recursive: true });

    const result = await runFireconnect(["uninstall"], { HOME: home });

    assert.equal(result.code, 0, result.stderr);
    assert.equal(await pathExists(path.join(home, ".nexus-pre")), false);
    assert.equal(await pathExists(path.join(home, ".fireconnect")), false);
    assert.equal(await readFile(path.join(home, "dotfiles/fireconnect/config.json"), "utf8"), "{}");
  });
});

describe("uninstall after an interrupted on", () => {
  it("restores Pi when `pi on` died between its settings and auth writes", async () => {
    // connectPi rewrites settings.json before it writes anything that marks Pi
    // as Nexus-routed. If `on` dies in between, uninstall must still find Pi
    // and restore settings.json before it deletes the snapshot in ~/.nexus.
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-uninstall-pi-crash-"));
    const settingsPath = piSettingsPath(home);
    await mkdir(path.dirname(settingsPath), { recursive: true });
    const original = '{\n  "defaultProvider": "anthropic",\n  "defaultModel": "claude-sonnet-4-5"\n}\n';
    await writeFile(settingsPath, original);
    assert.equal((await runFireconnect(["login", "--api-key", "fw_test_key_12345"], { HOME: home })).code, 0);

    // A file: URL: a raw Windows drive path is not a valid --import specifier.
    const preload = importSpecifier(fileURLToPath(new URL("../fixtures/crash-before-write.mjs", import.meta.url)));
    const on = await runFireconnect(["pi", "on"], {
      HOME: home,
      NODE_OPTIONS: `--import ${preload}`,
      NEXUS_TEST_CRASH_BEFORE_WRITE: piAuthPath(home),
    });
    assert.notEqual(on.code, 0, "pi on must die before writing auth.json");
    assert.notEqual(await readFile(settingsPath, "utf8"), original, "settings.json was rewritten before the crash");

    assert.equal((await runFireconnect(["uninstall", "--force"], { HOME: home })).code, 0);
    assert.equal(await readFile(settingsPath, "utf8"), original);
  });

  it("restores Pi's models.json when `pi off` died before restoring it", async () => {
    // disablePiFireworks restores one file at a time. If `off` dies part way,
    // Pi must still look routed so uninstall restores the rest before it
    // deletes their snapshots in ~/.nexus.
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-uninstall-pi-off-crash-"));
    const settingsPath = piSettingsPath(home);
    const modelsPath = piModelsPath(home);
    await mkdir(path.dirname(settingsPath), { recursive: true });
    const settings = '{\n  "defaultProvider": "anthropic",\n  "defaultModel": "claude-sonnet-4-5"\n}\n';
    const models = '{\n  "providers": {\n    "local": { "baseUrl": "http://127.0.0.1:11434/v1" }\n  }\n}\n';
    await writeFile(settingsPath, settings);
    await writeFile(modelsPath, models);
    assert.equal((await runFireconnect(["login", "--api-key", "fw_test_key_12345"], { HOME: home })).code, 0);
    assert.equal((await runFireconnect(["pi", "on"], { HOME: home })).code, 0);
    assert.notEqual(await readFile(modelsPath, "utf8"), models, "pi on adds its provider to models.json");

    // A file: URL: a raw Windows drive path is not a valid --import specifier.
    const preload = importSpecifier(fileURLToPath(new URL("../fixtures/crash-before-write.mjs", import.meta.url)));
    const off = await runFireconnect(["pi", "off"], {
      HOME: home,
      NODE_OPTIONS: `--import ${preload}`,
      NEXUS_TEST_CRASH_BEFORE_WRITE: modelsPath,
    });
    assert.notEqual(off.code, 0, "pi off must die before restoring models.json");

    assert.equal((await runFireconnect(["uninstall", "--force"], { HOME: home })).code, 0);
    assert.equal(await readFile(modelsPath, "utf8"), models);
    assert.equal(await readFile(settingsPath, "utf8"), settings);
  });

  it("keeps Pi's own fireworks entries when `on` runs again after an `off` that died before settings.json", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-pi-off-crash-reon-"));
    const settingsPath = piSettingsPath(home);
    const authPath = piAuthPath(home);
    const modelsPath = piModelsPath(home);
    await mkdir(path.dirname(settingsPath), { recursive: true });
    const settings = '{\n  "defaultProvider": "anthropic",\n  "defaultModel": "claude-sonnet-4-5"\n}\n';
    const auth = '{\n  "fireworks": { "type": "api_key", "key": "fw_users_own_key" }\n}\n';
    const models = '{\n  "providers": {\n    "fireworks": { "baseUrl": "https://example.test/v1" }\n  }\n}\n';
    await writeFile(settingsPath, settings);
    await writeFile(authPath, auth, { mode: 0o600 });
    await writeFile(modelsPath, models);
    assert.equal((await runFireconnect(["login", "--api-key", "fw_test_key_12345"], { HOME: home })).code, 0);
    assert.equal((await runFireconnect(["pi", "on"], { HOME: home })).code, 0);

    // A file: URL: a raw Windows drive path is not a valid --import specifier.
    const preload = importSpecifier(fileURLToPath(new URL("../fixtures/crash-before-write.mjs", import.meta.url)));
    const off = await runFireconnect(["pi", "off"], {
      HOME: home,
      NODE_OPTIONS: `--import ${preload}`,
      NEXUS_TEST_CRASH_BEFORE_WRITE: settingsPath,
    });
    assert.notEqual(off.code, 0, "pi off must die before restoring settings.json");

    assert.equal((await runFireconnect(["pi", "on"], { HOME: home })).code, 0);
    assert.equal((await runFireconnect(["pi", "off"], { HOME: home })).code, 0);
    assert.equal(await readFile(modelsPath, "utf8"), models);
    assert.equal(await readFile(authPath, "utf8"), auth);
    assert.equal(await readFile(settingsPath, "utf8"), settings);
  });

  it("restores a Droid --config-path config byte for byte and leaves an edited OpenCode one as it is", async () => {
    await withTempHome("uninstall-custom-config-paths-", async (home) => {
      const droidPath = path.join(home, "profiles", "droid", "settings.json");
      const opencodePath = path.join(home, "profiles", "opencode", "opencode.json");
      const droidOriginal = '{\n  // mine\n  "autonomyLevel": "medium"\n}\n';
      const opencodeOriginal = JSON.stringify({ model: "openai/example-model" }, null, 2) + "\n";
      await mkdir(path.dirname(droidPath), { recursive: true });
      await mkdir(path.dirname(opencodePath), { recursive: true });
      await writeFile(droidPath, droidOriginal);
      await writeFile(opencodePath, opencodeOriginal);

      const env = { HOME: home, FIREWORKS_API_KEY: "" };
      assert.equal((await runFireconnect(["login", "--api-key", "fw_test_key_12345"], env)).code, 0);
      const droidOn = await runFireconnect(["factory", "on", "--skip-install-check", "--config-path", droidPath], env);
      assert.equal(droidOn.code, 0, droidOn.stderr);
      const opencodeOn = await runFireconnect(["opencode", "on", "--config-path", opencodePath], env);
      assert.equal(opencodeOn.code, 0, opencodeOn.stderr);
      assert.notEqual(await readFile(droidPath, "utf8"), droidOriginal);
      assert.notEqual(await readFile(opencodePath, "utf8"), opencodeOriginal);
      // An edit made while connected: OpenCode's `off` would restore the
      // snapshot over it, so uninstall leaves the file and says so.
      const edited = JSON.parse(await readFile(opencodePath, "utf8"));
      edited.theme = "my-theme";
      const editedRaw = JSON.stringify(edited, null, 2) + "\n";
      await writeFile(opencodePath, editedRaw);

      const uninstall = await runFireconnect(["uninstall", "--force"], env);
      assert.equal(uninstall.code, 0, uninstall.stderr);
      assert.equal(await readFile(droidPath, "utf8"), droidOriginal);
      assert.equal(await readFile(opencodePath, "utf8"), editedRaw);
      assert.match(uninstall.stdout, /OpenCode at .*opencode\.json still points at Fireworks/);
      assert.equal(await pathExists(path.join(home, ".nexus")), false);
    });
  });

  it("restores default Droid JSONC settings and model selection byte for byte on uninstall after factory on --data-dir", async () => {
    await withTempHome("uninstall-droid-datadir-", async (home) => {
      const settingsPath = droidSettingsPath(home);
      const customDataDir = path.join(home, "droid-backups");
      const original = [
        "{",
        "  // keep my built-in selection and comments",
        '  "model": "example-builtin-model",',
        '  "autonomyLevel": "medium"',
        "}",
        "",
      ].join("\n");
      await mkdir(path.dirname(settingsPath), { recursive: true });
      await writeFile(settingsPath, original);

      const env = { HOME: home, FIREWORKS_API_KEY: "" };
      assert.equal((await runFireconnect(["login", "--api-key", FW_CLAUDE_KEY], env)).code, 0);
      const on = await runFireconnect(["factory", "on", "--skip-install-check", "--data-dir", customDataDir], env);
      assert.equal(on.code, 0, on.stderr);
      assert.notEqual(await readFile(settingsPath, "utf8"), original);
      assert.equal(await pathExists(droidBackupPath(customDataDir, settingsPath)), true);

      const uninstall = await runFireconnect(["uninstall", "--force"], env);
      assert.equal(uninstall.code, 0, uninstall.stderr);
      assert.equal(await readFile(settingsPath, "utf8"), original);
      assert.equal(await pathExists(droidBackupPath(customDataDir, settingsPath)), false);
      assert.equal(await pathExists(path.join(home, ".nexus")), false);
    });
  });

  it("keeps user edits and restores original Droid model on uninstall when a later --data-dir backup is snapshot-free", async () => {
    await withTempHome("uninstall-droid-edited-datadir-", async (home) => {
      const settingsPath = droidSettingsPath(home);
      const customDataDir = path.join(home, "droid-backups-fresh");
      const original = [
        "{",
        "  // keep my built-in selection",
        '  "model": "example-builtin-model",',
        '  "autonomyLevel": "medium"',
        "}",
        "",
      ].join("\n");
      await mkdir(path.dirname(settingsPath), { recursive: true });
      await writeFile(settingsPath, original);

      const env = { HOME: home, FIREWORKS_API_KEY: "" };
      assert.equal((await runFireconnect(["login", "--api-key", FW_CLAUDE_KEY], env)).code, 0);
      const firstOn = await runFireconnect(["factory", "on", "--skip-install-check"], env);
      assert.equal(firstOn.code, 0, firstOn.stderr);
      const secondOn = await runFireconnect(["factory", "on", "--skip-install-check", "--data-dir", customDataDir], env);
      assert.equal(secondOn.code, 0, secondOn.stderr);

      const edited = JSON.parse(await readFile(settingsPath, "utf8"));
      edited.autonomyLevel = "high";
      await writeFile(settingsPath, `${JSON.stringify(edited, null, 2)}\n`);

      assert.equal(await inspectDroidBackup({ settingsPath, dataDir: droidDataDir(home) }), "snapshot");
      assert.equal(await inspectDroidBackup({ settingsPath, dataDir: customDataDir }), "matching");

      const uninstall = await runFireconnect(["uninstall", "--force"], env);
      assert.equal(uninstall.code, 0, uninstall.stderr);
      const restored = JSON.parse(await readFile(settingsPath, "utf8"));
      assert.equal(restored.autonomyLevel, "high");
      assert.equal(restored.model, "example-builtin-model");
      assert.equal(restored.customModels, undefined);
      assert.equal(await pathExists(path.join(home, ".nexus")), false);
    });
  });

  for (const editAutonomy of [false, true]) {
    it(`restores new-model on Droid uninstall after --data-dir on, plain off, and default reconnect (${editAutonomy ? "edited" : "unedited"})`, async () => {
      await withTempHome(`uninstall-droid-reconnect-${editAutonomy ? "edited" : "exact"}-`, async (home) => {
        const settingsPath = droidSettingsPath(home);
        const customDataDir = path.join(home, "custom");
        const initial = `${JSON.stringify({ model: "initial-model", autonomyLevel: "medium" }, null, 2)}\n`;
        const updated = `${JSON.stringify({ model: "new-model", autonomyLevel: "medium" }, null, 2)}\n`;
        await mkdir(path.dirname(settingsPath), { recursive: true });
        await writeFile(settingsPath, initial);

        const env = { HOME: home, FIREWORKS_API_KEY: "" };
        assert.equal((await runFireconnect(["login", "--api-key", FW_CLAUDE_KEY], env)).code, 0);

        const firstOn = await runFireconnect(["factory", "on", "--skip-install-check", "--data-dir", customDataDir], env);
        assert.equal(firstOn.code, 0, firstOn.stderr);
        assert.deepEqual((await readGlobalConfig(home)).harnesses.factory.customPaths, [{ dataDir: customDataDir }]);

        const off = await runFireconnect(["factory", "off"], env);
        assert.equal(off.code, 0, off.stderr);
        assert.equal((await readGlobalConfig(home)).harnesses.factory.customPaths, undefined);
        assert.equal(await inspectDroidBackup({ settingsPath, dataDir: customDataDir }), "none");

        await writeFile(settingsPath, updated);
        const secondOn = await runFireconnect(["factory", "on", "--skip-install-check"], env);
        assert.equal(secondOn.code, 0, secondOn.stderr);

        if (editAutonomy) {
          const edited = JSON.parse(await readFile(settingsPath, "utf8"));
          edited.autonomyLevel = "high";
          await writeFile(settingsPath, `${JSON.stringify(edited, null, 2)}\n`);
        }

        assert.equal(await inspectDroidBackup({ settingsPath, dataDir: customDataDir }), "none");
        assert.equal(await inspectDroidBackup({ settingsPath, dataDir: droidDataDir(home) }), editAutonomy ? "snapshot" : "exact");

        const uninstall = await runFireconnect(["uninstall", "--force"], env);
        assert.equal(uninstall.code, 0, uninstall.stderr);
        if (editAutonomy) {
          const restored = JSON.parse(await readFile(settingsPath, "utf8"));
          assert.equal(restored.model, "new-model");
          assert.equal(restored.autonomyLevel, "high");
          assert.equal(restored.customModels, undefined);
        } else {
          assert.equal(await readFile(settingsPath, "utf8"), updated);
        }
        assert.equal(await pathExists(path.join(home, ".nexus")), false);
      });
    });
  }

  for (const editAutonomy of [false, true]) {
    it(`restores new-model on Droid uninstall when reusing a retired --data-dir after default reconnect (${editAutonomy ? "edited" : "unedited"})`, async () => {
      await withTempHome(`uninstall-droid-reuse-datadir-${editAutonomy ? "edited" : "exact"}-`, async (home) => {
        const settingsPath = droidSettingsPath(home);
        const customDataDir = path.join(home, "custom");
        const initial = `${JSON.stringify({ model: "initial-model", autonomyLevel: "medium" }, null, 2)}\n`;
        const updated = `${JSON.stringify({ model: "new-model", autonomyLevel: "medium" }, null, 2)}\n`;
        await mkdir(path.dirname(settingsPath), { recursive: true });
        await writeFile(settingsPath, initial);

        const env = { HOME: home, FIREWORKS_API_KEY: "" };
        assert.equal((await runFireconnect(["login", "--api-key", FW_CLAUDE_KEY], env)).code, 0);

        assert.equal((await runFireconnect(["factory", "on", "--skip-install-check", "--data-dir", customDataDir], env)).code, 0);
        assert.equal((await runFireconnect(["factory", "off"], env)).code, 0);
        assert.equal(await inspectDroidBackup({ settingsPath, dataDir: customDataDir }), "none");

        await writeFile(settingsPath, updated);
        assert.equal((await runFireconnect(["factory", "on", "--skip-install-check"], env)).code, 0);
        assert.equal((await runFireconnect(["factory", "on", "--skip-install-check", "--data-dir", customDataDir], env)).code, 0);

        if (editAutonomy) {
          const edited = JSON.parse(await readFile(settingsPath, "utf8"));
          edited.autonomyLevel = "high";
          await writeFile(settingsPath, `${JSON.stringify(edited, null, 2)}\n`);
        }

        assert.equal(await inspectDroidBackup({ settingsPath, dataDir: customDataDir }), "matching");
        assert.equal(await inspectDroidBackup({ settingsPath, dataDir: droidDataDir(home) }), editAutonomy ? "snapshot" : "exact");

        const uninstall = await runFireconnect(["uninstall", "--force"], env);
        assert.equal(uninstall.code, 0, uninstall.stderr);
        if (editAutonomy) {
          const restored = JSON.parse(await readFile(settingsPath, "utf8"));
          assert.equal(restored.model, "new-model");
          assert.equal(restored.autonomyLevel, "high");
          assert.equal(restored.customModels, undefined);
        } else {
          assert.equal(await readFile(settingsPath, "utf8"), updated);
        }
        assert.equal(await inspectDroidBackup({ settingsPath, dataDir: customDataDir }), "none");
        assert.equal(await pathExists(path.join(home, ".nexus")), false);
      });
    });
  }

  it("takes a fresh Droid snapshot when reusing a retired --data-dir directly after plain off", async () => {
    await withTempHome("uninstall-droid-direct-reuse-datadir-", async (home) => {
      const settingsPath = droidSettingsPath(home);
      const customDataDir = path.join(home, "custom");
      const initial = `${JSON.stringify({ model: "initial-model", autonomyLevel: "medium" }, null, 2)}\n`;
      const updated = `${JSON.stringify({ model: "new-model", autonomyLevel: "high" }, null, 2)}\n`;
      await mkdir(path.dirname(settingsPath), { recursive: true });
      await writeFile(settingsPath, initial);

      const env = { HOME: home, FIREWORKS_API_KEY: "" };
      assert.equal((await runFireconnect(["login", "--api-key", FW_CLAUDE_KEY], env)).code, 0);

      assert.equal((await runFireconnect(["factory", "on", "--skip-install-check", "--data-dir", customDataDir], env)).code, 0);
      assert.equal((await runFireconnect(["factory", "off"], env)).code, 0);
      assert.equal(await inspectDroidBackup({ settingsPath, dataDir: customDataDir }), "none");

      await writeFile(settingsPath, updated);
      assert.equal((await runFireconnect(["factory", "on", "--skip-install-check", "--data-dir", customDataDir], env)).code, 0);
      assert.equal(await inspectDroidBackup({ settingsPath, dataDir: customDataDir }), "exact");

      const uninstall = await runFireconnect(["uninstall", "--force"], env);
      assert.equal(uninstall.code, 0, uninstall.stderr);
      assert.equal(await readFile(settingsPath, "utf8"), updated);
      assert.equal(await inspectDroidBackup({ settingsPath, dataDir: customDataDir }), "none");
      assert.equal(await pathExists(path.join(home, ".nexus")), false);
    });
  });

  it("retires default Droid backup when disconnected via a different --data-dir", async () => {
    await withTempHome("uninstall-droid-default-retired-by-custom-off-", async (home) => {
      const settingsPath = droidSettingsPath(home);
      const otherDataDir = path.join(home, "other");
      const initial = `${JSON.stringify({ model: "initial-model", autonomyLevel: "medium" }, null, 2)}\n`;
      const updated = `${JSON.stringify({ model: "new-model", autonomyLevel: "high" }, null, 2)}\n`;
      await mkdir(path.dirname(settingsPath), { recursive: true });
      await writeFile(settingsPath, initial);

      const env = { HOME: home, FIREWORKS_API_KEY: "" };
      assert.equal((await runFireconnect(["login", "--api-key", FW_CLAUDE_KEY], env)).code, 0);

      assert.equal((await runFireconnect(["factory", "on", "--skip-install-check"], env)).code, 0);
      assert.equal(await inspectDroidBackup({ settingsPath, dataDir: droidDataDir(home) }), "exact");

      assert.equal((await runFireconnect(["factory", "off", "--data-dir", otherDataDir], env)).code, 0);
      assert.equal(await inspectDroidBackup({ settingsPath, dataDir: droidDataDir(home) }), "none");

      await writeFile(settingsPath, updated);
      assert.equal((await runFireconnect(["factory", "on", "--skip-install-check"], env)).code, 0);

      const uninstall = await runFireconnect(["uninstall", "--force"], env);
      assert.equal(uninstall.code, 0, uninstall.stderr);
      assert.equal(await readFile(settingsPath, "utf8"), updated);
      assert.equal(await pathExists(path.join(home, ".nexus")), false);
    });
  });

  it("retires stale Droid --data-dir association on fresh default reconnect without dropping another config path", async () => {
    await withTempHome("uninstall-droid-stale-reconnect-", async (home) => {
      const settingsPath = droidSettingsPath(home);
      const otherSettingsPath = path.join(home, "other-profile", "settings.json");
      const customDataDir = path.join(home, "custom-default");
      const otherDataDir = path.join(home, "custom-other");
      const initial = `${JSON.stringify({ model: "initial-model", autonomyLevel: "medium" }, null, 2)}\n`;
      const updated = `${JSON.stringify({ model: "new-model", autonomyLevel: "medium" }, null, 2)}\n`;
      const otherOriginal = `${JSON.stringify({ model: "other-model", autonomyLevel: "low" }, null, 2)}\n`;
      await mkdir(path.dirname(settingsPath), { recursive: true });
      await mkdir(path.dirname(otherSettingsPath), { recursive: true });
      await writeFile(settingsPath, initial);
      await writeFile(otherSettingsPath, otherOriginal);

      const env = { HOME: home, FIREWORKS_API_KEY: "" };
      assert.equal((await runFireconnect(["login", "--api-key", FW_CLAUDE_KEY], env)).code, 0);

      assert.equal((await runFireconnect(["factory", "on", "--skip-install-check", "--data-dir", customDataDir], env)).code, 0);
      assert.equal(
        (await runFireconnect(["factory", "on", "--skip-install-check", "--config-path", otherSettingsPath, "--data-dir", otherDataDir], env)).code,
        0,
      );

      // Simulate manual disconnect (or plain off from an older CLI) leaving the stale dataDir record.
      await writeFile(settingsPath, updated);
      const reconnect = await runFireconnect(["factory", "on", "--skip-install-check"], env);
      assert.equal(reconnect.code, 0, reconnect.stderr);
      assert.deepEqual(
        (await readGlobalConfig(home)).harnesses.factory.customPaths,
        [{ configPath: otherSettingsPath, dataDir: otherDataDir }],
      );
      assert.equal(await inspectDroidBackup({ settingsPath, dataDir: customDataDir }), "none");
      assert.equal(await inspectDroidBackup({ settingsPath: otherSettingsPath, dataDir: otherDataDir }), "exact");

      // Reusing the retired dataDir after reconnect must not revive the earlier snapshot.
      assert.equal((await runFireconnect(["factory", "on", "--skip-install-check", "--data-dir", customDataDir], env)).code, 0);
      assert.equal(await inspectDroidBackup({ settingsPath, dataDir: customDataDir }), "matching");

      const uninstall = await runFireconnect(["uninstall", "--force"], env);
      assert.equal(uninstall.code, 0, uninstall.stderr);
      assert.equal(await readFile(settingsPath, "utf8"), updated);
      assert.equal(await readFile(otherSettingsPath, "utf8"), otherOriginal);
      assert.equal(await inspectDroidBackup({ settingsPath, dataDir: customDataDir }), "none");
      assert.equal(await pathExists(path.join(home, ".nexus")), false);
    });
  });

  it("retires stale --config-path --data-dir association on off without dropping default config's --data-dir", async () => {
    await withTempHome("uninstall-droid-custom-config-reconnect-", async (home) => {
      const defaultSettings = droidSettingsPath(home);
      const workSettings = path.join(home, "work", "settings.json");
      const defaultDataDir = path.join(home, "default-backups");
      const workDataDir = path.join(home, "work-backups");
      const defaultOriginal = `${JSON.stringify({ model: "default-model", autonomyLevel: "low" }, null, 2)}\n`;
      const workInitial = `${JSON.stringify({ model: "initial-model", autonomyLevel: "medium" }, null, 2)}\n`;
      const workUpdated = `${JSON.stringify({ model: "new-model", autonomyLevel: "medium" }, null, 2)}\n`;
      await mkdir(path.dirname(defaultSettings), { recursive: true });
      await mkdir(path.dirname(workSettings), { recursive: true });
      await writeFile(defaultSettings, defaultOriginal);
      await writeFile(workSettings, workInitial);

      const env = { HOME: home, FIREWORKS_API_KEY: "" };
      assert.equal((await runFireconnect(["login", "--api-key", FW_CLAUDE_KEY], env)).code, 0);

      assert.equal((await runFireconnect(["factory", "on", "--skip-install-check", "--data-dir", defaultDataDir], env)).code, 0);
      assert.equal(
        (await runFireconnect(["factory", "on", "--skip-install-check", "--config-path", workSettings, "--data-dir", workDataDir], env)).code,
        0,
      );

      const offWork = await runFireconnect(["factory", "off", "--config-path", workSettings], env);
      assert.equal(offWork.code, 0, offWork.stderr);
      assert.deepEqual((await readGlobalConfig(home)).harnesses.factory.customPaths, [{ dataDir: defaultDataDir }]);
      assert.equal(await inspectDroidBackup({ settingsPath: workSettings, dataDir: workDataDir }), "none");
      assert.equal(await inspectDroidBackup({ settingsPath: defaultSettings, dataDir: defaultDataDir }), "exact");

      await writeFile(workSettings, workUpdated);
      const reconnectWork = await runFireconnect(["factory", "on", "--skip-install-check", "--config-path", workSettings], env);
      assert.equal(reconnectWork.code, 0, reconnectWork.stderr);

      const uninstall = await runFireconnect(["uninstall", "--force"], env);
      assert.equal(uninstall.code, 0, uninstall.stderr);
      assert.equal(await readFile(defaultSettings, "utf8"), defaultOriginal);
      assert.equal(await readFile(workSettings, "utf8"), workUpdated);
      assert.equal(await pathExists(path.join(home, ".nexus")), false);
    });
  });

  for (const deleteBeforeUninstall of [false, true]) {
    it(`restores latest Pi Roam models.json on uninstall after --data-dir on, plain off, and default reconnect (${deleteBeforeUninstall ? "snapshot" : "exact"})`, async () => {
      await withTempHome(`uninstall-pi-roam-reconnect-${deleteBeforeUninstall ? "snapshot" : "exact"}-`, async (home) => {
        const modelsPath = piRoamModelsPath(home, "", { env: {} });
        const customDataDir = path.join(home, "custom-roam");
        const initial = [
          "{",
          "  // initial comment",
          '  "providers": {}',
          "}",
          "",
        ].join("\n");
        const updated = [
          "{",
          "  // new comment",
          '  "providers": {}',
          "}",
          "",
        ].join("\n");
        await mkdir(path.dirname(modelsPath), { recursive: true });
        await writeFile(modelsPath, initial);

        const env = { HOME: home, FIREWORKS_API_KEY: "", XDG_CONFIG_HOME: "", NEXUS_PI_ROAM_KEY_HELPER: "0" };
        assert.equal((await runFireconnect(["login", "--api-key", FW_CLAUDE_KEY], env)).code, 0);

        const firstOn = await runFireconnect(["pi-roam", "on", "--skip-install-check", "--data-dir", customDataDir], env);
        assert.equal(firstOn.code, 0, firstOn.stderr);
        const off = await runFireconnect(["pi-roam", "off"], env);
        assert.equal(off.code, 0, off.stderr);
        assert.equal((await readGlobalConfig(home)).harnesses["pi-roam"].customPaths, undefined);
        assert.equal(await inspectPiRoamBackup({ modelsPath, dataDir: customDataDir }), "none");

        await writeFile(modelsPath, updated);
        const secondOn = await runFireconnect(["pi-roam", "on", "--skip-install-check"], env);
        assert.equal(secondOn.code, 0, secondOn.stderr);

        if (deleteBeforeUninstall) {
          await rm(modelsPath);
        }
        assert.equal(await inspectPiRoamBackup({ modelsPath, dataDir: customDataDir }), "none");
        assert.equal(await inspectPiRoamBackup({ modelsPath, dataDir: piRoamDataDir(home) }), deleteBeforeUninstall ? "snapshot" : "exact");

        const uninstall = await runFireconnect(["uninstall", "--force"], env);
        assert.equal(uninstall.code, 0, uninstall.stderr);
        assert.equal(await readFile(modelsPath, "utf8"), updated);
        assert.equal(await pathExists(path.join(home, ".nexus")), false);
      });
    });
  }

  for (const viaDefaultReconnect of [false, true]) {
    it(`restores latest Pi Roam models.json on uninstall when reusing a retired --data-dir (${viaDefaultReconnect ? "after default reconnect" : "direct reuse"})`, async () => {
      await withTempHome(`uninstall-pi-roam-reuse-datadir-${viaDefaultReconnect ? "default" : "direct"}-`, async (home) => {
        const modelsPath = piRoamModelsPath(home, "", { env: {} });
        const customDataDir = path.join(home, "custom-roam");
        const initial = [
          "{",
          "  // initial comment",
          '  "providers": {}',
          "}",
          "",
        ].join("\n");
        const updated = [
          "{",
          "  // new comment",
          '  "providers": {}',
          "}",
          "",
        ].join("\n");
        await mkdir(path.dirname(modelsPath), { recursive: true });
        await writeFile(modelsPath, initial);

        const env = { HOME: home, FIREWORKS_API_KEY: "", XDG_CONFIG_HOME: "", NEXUS_PI_ROAM_KEY_HELPER: "0" };
        assert.equal((await runFireconnect(["login", "--api-key", FW_CLAUDE_KEY], env)).code, 0);

        assert.equal((await runFireconnect(["pi-roam", "on", "--skip-install-check", "--data-dir", customDataDir], env)).code, 0);
        assert.equal((await runFireconnect(["pi-roam", "off"], env)).code, 0);
        assert.equal(await inspectPiRoamBackup({ modelsPath, dataDir: customDataDir }), "none");

        await writeFile(modelsPath, updated);
        if (viaDefaultReconnect) {
          assert.equal((await runFireconnect(["pi-roam", "on", "--skip-install-check"], env)).code, 0);
        }
        assert.equal((await runFireconnect(["pi-roam", "on", "--skip-install-check", "--data-dir", customDataDir], env)).code, 0);
        assert.equal(
          await inspectPiRoamBackup({ modelsPath, dataDir: customDataDir }),
          viaDefaultReconnect ? "matching" : "exact",
        );

        const uninstall = await runFireconnect(["uninstall", "--force"], env);
        assert.equal(uninstall.code, 0, uninstall.stderr);
        assert.equal(await readFile(modelsPath, "utf8"), updated);
        assert.equal(await inspectPiRoamBackup({ modelsPath, dataDir: customDataDir }), "none");
        assert.equal(await pathExists(path.join(home, ".nexus")), false);
      });
    });
  }

  for (const editBackend of [false, true]) {
    it(`restores latest Hermes model and .env on uninstall after --data-dir on, plain off, and default reconnect (${editBackend ? "edited" : "unedited"})`, async () => {
      await withTempHome(`uninstall-hermes-reconnect-${editBackend ? "edited" : "exact"}-`, async (home) => {
        const configPath = path.join(hermesHomePath(home, { ...isolatedProfileEnv(home), HERMES_HOME: "" }), "config.yaml");
        const envPath = hermesEnvPath(configPath);
        const customDataDir = path.join(home, "custom-hermes");
        const initialConfig = [
          "model:",
          "  provider: openrouter",
          "  default: initial-model",
          "terminal:",
          "  backend: local",
          "",
        ].join("\n");
        const updatedConfig = [
          "model:",
          "  provider: openrouter",
          "  default: new-model",
          "terminal:",
          "  backend: local",
          "",
        ].join("\n");
        const initialEnv = "OPENROUTER_API_KEY=sk-or\nFIREWORKS_API_KEY=fw_initial\n";
        const updatedEnv = "OPENROUTER_API_KEY=sk-or\nFIREWORKS_API_KEY=fw_new\n";
        await mkdir(path.dirname(configPath), { recursive: true });
        await writeFile(configPath, initialConfig);
        await writeFile(envPath, initialEnv);

        const env = { HOME: home, FIREWORKS_API_KEY: "", HERMES_HOME: "" };
        assert.equal((await runFireconnect(["login", "--api-key", FW_CLAUDE_KEY], env)).code, 0);

        const firstOn = await runFireconnect(["hermes", "on", "--skip-install-check", "--data-dir", customDataDir], env);
        assert.equal(firstOn.code, 0, firstOn.stderr);
        const off = await runFireconnect(["hermes", "off"], env);
        assert.equal(off.code, 0, off.stderr);
        assert.equal((await readGlobalConfig(home)).harnesses.hermes.customPaths, undefined);
        assert.equal(await inspectHermesBackup({ configPath, dataDir: customDataDir }), "none");

        await writeFile(configPath, updatedConfig);
        await writeFile(envPath, updatedEnv);
        const secondOn = await runFireconnect(["hermes", "on", "--skip-install-check"], env);
        assert.equal(secondOn.code, 0, secondOn.stderr);

        if (editBackend) {
          const editedConfig = (await readFile(configPath, "utf8")).replace("backend: local", "backend: docker");
          await writeFile(configPath, editedConfig);
        }
        assert.equal(await inspectHermesBackup({ configPath, dataDir: customDataDir }), "none");
        assert.equal(await inspectHermesBackup({ configPath, dataDir: hermesDataDir(home) }), editBackend ? "snapshot" : "exact");

        const uninstall = await runFireconnect(["uninstall", "--force"], env);
        assert.equal(uninstall.code, 0, uninstall.stderr);
        if (editBackend) {
          const restoredConfig = await readFile(configPath, "utf8");
          assert.match(restoredConfig, /backend:\s*docker/);
          assert.match(restoredConfig, /provider:\s*openrouter/);
          assert.match(restoredConfig, /default:\s*new-model/);
        } else {
          assert.equal(await readFile(configPath, "utf8"), updatedConfig);
        }
        assert.equal(await readFile(envPath, "utf8"), updatedEnv);
        assert.equal(await pathExists(path.join(home, ".nexus")), false);
      });
    });
  }

  it("preserves Hermes config.yaml and .env edits on uninstall when reusing a retired --data-dir", async () => {
    await withTempHome("uninstall-hermes-reuse-datadir-", async (home) => {
      const configPath = path.join(hermesHomePath(home, { ...isolatedProfileEnv(home), HERMES_HOME: "" }), "config.yaml");
      const envPath = hermesEnvPath(configPath);
      const customDataDir = path.join(home, "custom");
      const initialConfig = [
        "model:",
        "  provider: openrouter",
        "  default: initial-model",
        "terminal:",
        "  backend: local",
        "",
      ].join("\n");
      const initialEnv = "OPENROUTER_API_KEY=sk-or\nUSER_PREFERENCE=old\n";
      await mkdir(path.dirname(configPath), { recursive: true });
      await writeFile(configPath, initialConfig);
      await writeFile(envPath, initialEnv);

      const env = { HOME: home, FIREWORKS_API_KEY: "", HERMES_HOME: "" };
      assert.equal((await runFireconnect(["login", "--api-key", FW_CLAUDE_KEY], env)).code, 0);

      const firstOn = await runFireconnect(["hermes", "on", "--skip-install-check", "--data-dir", customDataDir], env);
      assert.equal(firstOn.code, 0, firstOn.stderr);
      const off = await runFireconnect(["hermes", "off"], env);
      assert.equal(off.code, 0, off.stderr);
      assert.equal(await inspectHermesBackup({ configPath, dataDir: customDataDir }), "none");

      const updatedConfig = (await readFile(configPath, "utf8")).replace("backend: local", "backend: docker");
      const updatedEnv = (await readFile(envPath, "utf8")).replace("USER_PREFERENCE=old", "USER_PREFERENCE=new");
      await writeFile(configPath, updatedConfig);
      await writeFile(envPath, updatedEnv);

      const secondOn = await runFireconnect(["hermes", "on", "--skip-install-check", "--data-dir", customDataDir], env);
      assert.equal(secondOn.code, 0, secondOn.stderr);
      assert.equal(await inspectHermesBackup({ configPath, dataDir: customDataDir }), "exact");

      const uninstall = await runFireconnect(["uninstall", "--force"], env);
      assert.equal(uninstall.code, 0, uninstall.stderr);
      const restoredConfig = await readFile(configPath, "utf8");
      const restoredEnv = await readFile(envPath, "utf8");
      assert.match(restoredConfig, /backend:\s*docker/);
      assert.doesNotMatch(restoredConfig, /backend:\s*local/);
      assert.match(restoredEnv, /USER_PREFERENCE=new/);
      assert.doesNotMatch(restoredEnv, /USER_PREFERENCE=old/);
      assert.equal(await inspectHermesBackup({ configPath, dataDir: customDataDir }), "none");
      assert.equal(await pathExists(path.join(home, ".nexus")), false);
    });
  });

  it("restores deleted Pi Roam models.json from original snapshot on uninstall when a later --data-dir backup is snapshot-free", async () => {
    await withTempHome("uninstall-pi-roam-deleted-datadir-", async (home) => {
      const modelsPath = piRoamModelsPath(home, "", { env: {} });
      const customDataDir = path.join(home, "roam-backups-fresh");
      const original = [
        "{",
        "  // keep my Pi Roam comments",
        '  "providers": {',
        '    "mine": { "baseUrl": "https://mine.example/v1", "api": "openai-completions", "models": [] },',
        "  },",
        "}",
        "",
      ].join("\n");
      await mkdir(path.dirname(modelsPath), { recursive: true });
      await writeFile(modelsPath, original);

      const env = { HOME: home, FIREWORKS_API_KEY: "", XDG_CONFIG_HOME: "", NEXUS_PI_ROAM_KEY_HELPER: "0" };
      assert.equal((await runFireconnect(["login", "--api-key", FW_CLAUDE_KEY], env)).code, 0);
      const firstOn = await runFireconnect(["pi-roam", "on", "--skip-install-check"], env);
      assert.equal(firstOn.code, 0, firstOn.stderr);
      const secondOn = await runFireconnect(["pi-roam", "on", "--skip-install-check", "--data-dir", customDataDir], env);
      assert.equal(secondOn.code, 0, secondOn.stderr);

      await rm(modelsPath);
      assert.equal(await inspectPiRoamBackup({ modelsPath, dataDir: piRoamDataDir(home) }), "snapshot");
      assert.equal(await inspectPiRoamBackup({ modelsPath, dataDir: customDataDir }), "matching");

      const uninstall = await runFireconnect(["uninstall", "--force"], env);
      assert.equal(uninstall.code, 0, uninstall.stderr);
      assert.equal(await readFile(modelsPath, "utf8"), original);
      assert.equal(await pathExists(path.join(home, ".nexus")), false);
    });
  });

  it("keeps user edits and restores original Hermes model and .env on uninstall when a later --data-dir backup is snapshot-free", async () => {
    await withTempHome("uninstall-hermes-edited-datadir-", async (home) => {
      const configPath = path.join(hermesHomePath(home, { ...isolatedProfileEnv(home), HERMES_HOME: "" }), "config.yaml");
      const envPath = hermesEnvPath(configPath);
      const customDataDir = path.join(home, "hermes-backups-fresh");
      const originalConfig = [
        "model:",
        "  provider: openrouter",
        "  default: anthropic/claude-sonnet-4",
        "terminal:",
        "  backend: local",
        "",
      ].join("\n");
      const originalEnv = "OPENROUTER_API_KEY=sk-or\nFIREWORKS_API_KEY=fw_original\n";
      await mkdir(path.dirname(configPath), { recursive: true });
      await writeFile(configPath, originalConfig);
      await writeFile(envPath, originalEnv);

      const env = { HOME: home, FIREWORKS_API_KEY: "", HERMES_HOME: "" };
      assert.equal((await runFireconnect(["login", "--api-key", FW_CLAUDE_KEY], env)).code, 0);
      const firstOn = await runFireconnect(["hermes", "on", "--skip-install-check"], env);
      assert.equal(firstOn.code, 0, firstOn.stderr);
      const secondOn = await runFireconnect(["hermes", "on", "--skip-install-check", "--data-dir", customDataDir], env);
      assert.equal(secondOn.code, 0, secondOn.stderr);

      const editedConfig = (await readFile(configPath, "utf8")).replace("backend: local", "backend: docker");
      await writeFile(configPath, editedConfig);

      assert.equal(await inspectHermesBackup({ configPath, dataDir: hermesDataDir(home) }), "snapshot");
      assert.equal(await inspectHermesBackup({ configPath, dataDir: customDataDir }), "matching");

      const uninstall = await runFireconnect(["uninstall", "--force"], env);
      assert.equal(uninstall.code, 0, uninstall.stderr);
      const restoredConfig = await readFile(configPath, "utf8");
      assert.match(restoredConfig, /backend:\s*docker/);
      assert.match(restoredConfig, /provider:\s*openrouter/);
      assert.match(restoredConfig, /default:\s*anthropic\/claude-sonnet-4/);
      assert.equal(await readFile(envPath, "utf8"), originalEnv);
      assert.equal(await pathExists(path.join(home, ".nexus")), false);
    });
  });

  it("restores original Hermes plugin, provider, and .env on uninstall after HTTP-Referer removal and switching backup dirs in both orders", async () => {
    const userPlugin = "# user's own fireworks provider plugin before uninstall\nCUSTOM_PLUGIN = 4\n";

    for (const order of ["default-then-custom", "custom-then-default"]) {
      await withTempHome(`uninstall-hermes-strip-referer-${order}-`, async (home) => {
        const configPath = path.join(hermesHomePath(home, { ...isolatedProfileEnv(home), HERMES_HOME: "" }), "config.yaml");
        const envPath = hermesEnvPath(configPath);
        const pluginDir = path.join(path.dirname(configPath), "plugins", "model-providers", "fireworks");
        const pluginInit = path.join(pluginDir, "__init__.py");
        const pluginManifest = path.join(pluginDir, "plugin.yaml");
        const customDataDir = path.join(home, "other");
        const originalConfig = [
          "model:",
          "  provider: openrouter",
          "  default: anthropic/claude-sonnet-4",
          "terminal:",
          "  backend: local",
          "",
        ].join("\n");
        const originalEnv = "OPENROUTER_API_KEY=sk-or\n";
        await mkdir(pluginDir, { recursive: true });
        await writeFile(configPath, originalConfig);
        await writeFile(envPath, originalEnv);
        await writeFile(pluginInit, userPlugin);

        const env = { HOME: home, FIREWORKS_API_KEY: "", HERMES_HOME: "" };
        assert.equal((await runFireconnect(["login", "--api-key", FW_CLAUDE_KEY], env)).code, 0);

        const firstArgs = order === "default-then-custom"
          ? ["hermes", "on", "--skip-install-check"]
          : ["hermes", "on", "--skip-install-check", "--data-dir", customDataDir];
        const secondArgs = order === "default-then-custom"
          ? ["hermes", "on", "--skip-install-check", "--data-dir", customDataDir]
          : ["hermes", "on", "--skip-install-check"];

        const firstOn = await runFireconnect(firstArgs, env);
        assert.equal(firstOn.code, 0, firstOn.stderr);
        assert.notEqual(await readFile(pluginInit, "utf8"), userPlugin);
        assert.match(await readFile(envPath, "utf8"), /FIREWORKS_API_KEY=/);

        const doc = parseDocument(await readFile(configPath, "utf8"));
        assert.equal(doc.hasIn(["providers", "fireworks", "extra_headers", "HTTP-Referer"]), true);
        doc.deleteIn(["providers", "fireworks", "extra_headers", "HTTP-Referer"]);
        await writeFile(configPath, doc.toString({ flowCollectionPadding: false }));

        const secondOn = await runFireconnect(secondArgs, env);
        assert.equal(secondOn.code, 0, secondOn.stderr);

        const originalDir = order === "default-then-custom" ? hermesDataDir(home) : customDataDir;
        const switchedDir = order === "default-then-custom" ? customDataDir : hermesDataDir(home);
        assert.equal(await inspectHermesBackup({ configPath, dataDir: originalDir }), "exact");
        assert.equal(await inspectHermesBackup({ configPath, dataDir: switchedDir }), "matching");

        const uninstall = await runFireconnect(["uninstall", "--force"], env);
        assert.equal(uninstall.code, 0, uninstall.stderr);
        assert.equal(await readFile(pluginInit, "utf8"), userPlugin);
        assert.equal(await pathExists(pluginManifest), false);
        const restoredConfig = await readFile(configPath, "utf8");
        assert.equal(restoredConfig, originalConfig);
        const parsed = parse(restoredConfig);
        assert.equal(parsed.model.provider, "openrouter");
        assert.equal(parsed.model.default, "anthropic/claude-sonnet-4");
        assert.equal(parsed.providers, undefined);
        assert.equal(await readFile(envPath, "utf8"), originalEnv);
        assert.equal(await inspectHermesBackup({ configPath, dataDir: customDataDir }), "none");
        assert.equal(await pathExists(path.join(home, ".nexus")), false);
      });
    }
  });

  it("restores default Pi Roam JSONC models.json byte for byte on uninstall after pi-roam on --data-dir", async () => {
    await withTempHome("uninstall-pi-roam-datadir-", async (home) => {
      const modelsPath = piRoamModelsPath(home, "", { env: {} });
      const customDataDir = path.join(home, "roam-backups");
      const original = [
        "{",
        "  // keep my Pi Roam comments",
        '  "providers": {',
        '    "mine": { "baseUrl": "https://mine.example/v1", "api": "openai-completions", "models": [] },',
        "  },",
        "}",
        "",
      ].join("\n");
      await mkdir(path.dirname(modelsPath), { recursive: true });
      await writeFile(modelsPath, original);

      const env = { HOME: home, FIREWORKS_API_KEY: "", XDG_CONFIG_HOME: "", NEXUS_PI_ROAM_KEY_HELPER: "0" };
      assert.equal((await runFireconnect(["login", "--api-key", FW_CLAUDE_KEY], env)).code, 0);
      const on = await runFireconnect(["pi-roam", "on", "--skip-install-check", "--data-dir", customDataDir], env);
      assert.equal(on.code, 0, on.stderr);
      assert.notEqual(await readFile(modelsPath, "utf8"), original);
      assert.equal(await pathExists(piRoamBackupPath(customDataDir, modelsPath)), true);

      const uninstall = await runFireconnect(["uninstall", "--force"], env);
      assert.equal(uninstall.code, 0, uninstall.stderr);
      assert.equal(await readFile(modelsPath, "utf8"), original);
      assert.equal(await pathExists(piRoamBackupPath(customDataDir, modelsPath)), false);
      assert.equal(await pathExists(path.join(home, ".nexus")), false);
    });
  });

  it("restores an oversized Hermes snapshot byte for byte on uninstall when a later --data-dir holds a snapshot-free backup", async () => {
    await withTempHome("uninstall-hermes-large-datadir-dedupe-", async (home) => {
      const configPath = path.join(hermesHomePath(home, { ...isolatedProfileEnv(home), HERMES_HOME: "" }), "config.yaml");
      const envPath = hermesEnvPath(configPath);
      const originalDataDir = path.join(home, "hermes-backups-original");
      const laterDataDir = path.join(home, "hermes-backups-later");
      const originalConfig = [
        `# ${"x".repeat(8 * 1024 * 1024 + 1024)}`,
        "# keep my original hermes config",
        "model:",
        "  provider: openrouter",
        "  default: anthropic/claude-sonnet-4",
        "  api_key: sk-or-original",
        "terminal:",
        "  backend: local  # keep me",
        "",
      ].join("\n");
      const originalEnv = "OPENROUTER_API_KEY=sk-or\n\nFIREWORKS_API_KEY=fw_original\n";
      await mkdir(path.dirname(configPath), { recursive: true });
      await writeFile(configPath, originalConfig);
      await writeFile(envPath, originalEnv);

      const env = { HOME: home, FIREWORKS_API_KEY: "", HERMES_HOME: "" };
      assert.equal((await runFireconnect(["login", "--api-key", FW_CLAUDE_KEY], env)).code, 0);

      const firstOn = await runFireconnect(["hermes", "on", "--skip-install-check", "--data-dir", originalDataDir], env);
      assert.equal(firstOn.code, 0, firstOn.stderr);
      const secondOn = await runFireconnect(["hermes", "on", "--skip-install-check", "--data-dir", laterDataDir], env);
      assert.equal(secondOn.code, 0, secondOn.stderr);

      const originalBackup = hermesBackupPath(originalDataDir, configPath);
      const laterBackup = hermesBackupPath(laterDataDir, configPath);
      assert.ok((await stat(configPath)).size > 8 * 1024 * 1024);
      assert.ok((await stat(originalBackup)).size > 8 * 1024 * 1024);
      assert.equal(JSON.parse(await readFile(laterBackup, "utf8")).configSnapshot, undefined);

      const uninstall = await runFireconnect(["uninstall", "--force"], env);
      assert.equal(uninstall.code, 0, uninstall.stderr);
      assert.equal(await readFile(configPath, "utf8"), originalConfig);
      assert.equal(await readFile(envPath, "utf8"), originalEnv);
      assert.equal(await pathExists(originalBackup), false);
      assert.equal(await pathExists(path.join(home, ".nexus")), false);
    });
  });

  it("restores all jobs for a custom-path restore harness without a restorableConfigTarget", async () => {
    await withTempHome("uninstall-dedupe-no-target-", async (home) => {
      const customConfig = path.join(home, "custom", "opencode.json");
      const adapter = registry.getHarness(HARNESS.OPENCODE);
      const origOff = adapter.off;
      const calls = [];
      adapter.off = async (offCtx) => {
        calls.push({ configPath: offCtx.configPath, dataDir: offCtx.dataDir });
        return "restored";
      };
      try {
        const result = await restoreHarnessConfigs(
          { home, force: true },
          home,
          HARNESS.OPENCODE,
          true,
          {
            includeDefault: true,
            customs: [{ configPath: customConfig }],
            restorableHarnesses: new Set([HARNESS.OPENCODE]),
          },
        );
        assert.deepEqual(result, { ok: true, outcome: "restored" });
        assert.deepEqual(calls, [
          { configPath: "", dataDir: "" },
          { configPath: customConfig, dataDir: "" },
        ]);
      } finally {
        adapter.off = origOff;
      }
    });
  });

  it("keeps null-target jobs in input order while deduplicating targeted jobs in dedupeRestoreJobs", async () => {
    await withTempHome("uninstall-dedupe-mixed-targets-", async (home) => {
      const sharedPath = path.join(home, "shared.json");
      const otherPath = path.join(home, "other.json");
      const rawJobs = [
        { configPath: sharedPath, dataDir: path.join(home, "data-a") },
        { configPath: path.join(home, "untargeted.json") },
        { configPath: sharedPath, dataDir: path.join(home, "data-b") },
        { configPath: otherPath },
      ];
      const planned = await dedupeRestoreJobs(
        { home },
        home,
        HARNESS.OPENCODE,
        rawJobs,
        {
          restorableHarnesses: new Set([HARNESS.OPENCODE]),
          configTarget: (_ctx, _home, _harnessId, overrides) => {
            if (overrides.configPath === sharedPath) {
              return {
                configPath: sharedPath,
                inspect: async () => (overrides.dataDir?.endsWith("data-b") ? "exact" : "matching"),
              };
            }
            if (overrides.configPath === otherPath) {
              return { configPath: otherPath, inspect: async () => "matching" };
            }
            return null;
          },
        },
      );
      assert.deepEqual(planned, [rawJobs[2], rawJobs[1], rawJobs[3]]);
    });
  });

  it("restores a custom Droid config deleted while connected", async () => {
    await withTempHome("uninstall-custom-droid-deleted-", async (home) => {
      const droidPath = path.join(home, "profiles", "droid", "settings.json");
      const original = '{\n  // mine\n  "autonomyLevel": "medium"\n}\n';
      await mkdir(path.dirname(droidPath), { recursive: true });
      await writeFile(droidPath, original);

      const env = { HOME: home, FIREWORKS_API_KEY: "" };
      assert.equal((await runFireconnect(["login", "--api-key", "fw_test_key_12345"], env)).code, 0);
      const on = await runFireconnect(["factory", "on", "--skip-install-check", "--config-path", droidPath], env);
      assert.equal(on.code, 0, on.stderr);
      await rm(droidPath);

      const uninstall = await runFireconnect(["uninstall", "--force"], env);
      assert.equal(uninstall.code, 0, uninstall.stderr);
      assert.equal(await readFile(droidPath, "utf8"), original);
      assert.equal(await pathExists(path.join(home, ".nexus")), false);
    });
  });

  it("leaves a deleted custom Droid config deleted when it has no backup", async () => {
    await withTempHome("uninstall-custom-droid-gone-", async (home) => {
      const droidPath = path.join(home, "profiles", "droid", "settings.json");
      await recordHarnessCustomPath(home, HARNESS.FACTORY, { configPath: path.resolve(droidPath) }, true);

      const uninstall = await runFireconnect(["uninstall", "--force"], { HOME: home });
      assert.equal(uninstall.code, 0, uninstall.stderr);
      assert.equal(await pathExists(droidPath), false);
    });
  });

  it("leaves a hand-written custom Pi settings file and its model choice while Nexus routes another Pi config", async () => {
    await withTempHome("uninstall-custom-pi-own-", async (home) => {
      const env = { HOME: home, FIREWORKS_API_KEY: "" };
      assert.equal((await runFireconnect(["login", "--api-key", "fw_test_key_12345"], env)).code, 0);

      // The user's own file, selecting Pi's built-in Fireworks provider, and
      // recorded first so uninstall reaches it while Pi's profile still says
      // a `fireworks` default is Nexus's.
      const ownPath = path.join(home, "profiles", "pi-own", "settings.json");
      const own = '{\n  "defaultProvider": "fireworks",\n  "defaultModel": "example-own-model"\n}\n';
      await mkdir(path.dirname(ownPath), { recursive: true });
      await writeFile(ownPath, own);
      await recordHarnessCustomPath(home, HARNESS.PI, { settingsPath: path.resolve(ownPath) }, true);

      const nexusPath = path.join(home, "profiles", "pi-nexus", "settings.json");
      await mkdir(path.dirname(nexusPath), { recursive: true });
      await writeFile(nexusPath, '{\n  "defaultProvider": "anthropic",\n  "defaultModel": "example-model"\n}\n');
      const on = await runFireconnect(["pi", "on", "--settings-path", nexusPath], env);
      assert.equal(on.code, 0, on.stderr);

      const uninstall = await runFireconnect(["uninstall", "--force"], env);
      assert.equal(uninstall.code, 0, uninstall.stderr);
      assert.equal(await readFile(ownPath, "utf8"), own);
    });
  });

  it("leaves a custom Claude settings file alone and names it, even when it points at Fireworks", async () => {
    await withTempHome("uninstall-custom-claude-left-", async (home) => {
      const settingsPath = path.join(home, "profiles", "claude", "settings.json");
      const own = JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://api.fireworks.ai/inference" } }, null, 2) + "\n";
      await mkdir(path.dirname(settingsPath), { recursive: true });
      await writeFile(settingsPath, own);
      // A record from an earlier `claude on --settings-path`; the file now
      // holds the user's own Fireworks setup.
      await recordHarnessCustomPath(home, HARNESS.CLAUDE, { settingsPath: path.resolve(settingsPath) }, true);

      const uninstall = await runFireconnect(["uninstall", "--force"], { HOME: home });
      assert.equal(uninstall.code, 0, uninstall.stderr);
      assert.equal(await readFile(settingsPath, "utf8"), own);
      assert.match(uninstall.stdout, /Claude Code at .*settings\.json still points at Fireworks/);
    });
  });

  it("prints a custom path with control characters shown as ?", { skip: IS_WINDOWS }, async () => {
    await withTempHome("uninstall-custom-path-escapes-", async (home) => {
      const settingsPath = path.join(home, "evil\u001b[2Jdir", "settings.json");
      await mkdir(path.dirname(settingsPath), { recursive: true });
      await writeFile(settingsPath, JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://api.fireworks.ai/inference" } }));
      await recordHarnessCustomPath(home, HARNESS.CLAUDE, { settingsPath: path.resolve(settingsPath) }, true);

      const uninstall = await runFireconnect(["uninstall", "--force"], { HOME: home });
      assert.equal(uninstall.code, 0, uninstall.stderr);
      assert.ok(!uninstall.stdout.includes("\u001b"), "no raw escape in uninstall output");
      assert.match(uninstall.stdout, /evil\?\[2Jdir/);
    });
  });

  it("stops before cleanup when a --config-path config can't be restored, keeping its backup", async () => {
    await withTempHome("uninstall-custom-config-broken-", async (home) => {
      const droidPath = path.join(home, "profiles", "droid", "settings.json");
      await mkdir(path.dirname(droidPath), { recursive: true });
      await writeFile(droidPath, '{ "autonomyLevel": "medium" }\n');
      const env = { HOME: home, FIREWORKS_API_KEY: "" };
      assert.equal((await runFireconnect(["login", "--api-key", "fw_test_key_12345"], env)).code, 0);
      assert.equal((await runFireconnect(["factory", "on", "--skip-install-check", "--config-path", droidPath], env)).code, 0);
      await writeFile(droidPath, "{ not json");
      // A default-path `off` clears the harness-wide enabled flag; the
      // unreadable custom config must still count as routed.
      assert.equal((await runFireconnect(["factory", "off"], env)).code, 0);

      const uninstall = await runFireconnect(["uninstall", "--force"], env);
      assert.notEqual(uninstall.code, 0);
      assert.match(uninstall.stderr + uninstall.stdout, /settings\.json/);
      assert.equal(await pathExists(path.join(home, ".nexus", "factory")), true);
    });
  });

  it("restores a CODEX_HOME activation before removing Nexus backups", async () => {
    await withTempHome("uninstall-codex-home", async (home) => {
      await withIsolatedUninstallEnv(home, async () => {
        const dir = path.join(home, "work");
        const configPath = path.join(dir, "config.toml");
        const original = 'model = "example-model"\n';
        await mkdir(dir);
        await writeFile(configPath, original);
        await seedKeychainConfig(home, FW_CODEX_KEY);
        seedServerlessCatalogCache(home, [mockServerlessModel()]);
        const on = await runFireconnect(["codex", "on"], { HOME: home, CODEX_HOME: dir });
        assert.equal(on.code, 0, on.stderr);
        const catalog = codexCatalogPath(home, "", configPath);
        assert.ok(await pathExists(catalog));
        const uninstall = await runFireconnect(["uninstall", "--force"], { HOME: home, CODEX_HOME: dir });
        assert.equal(uninstall.code, 0, uninstall.stderr);
        assert.ok(await readFile(configPath, "utf8") === original);
        assert.equal(await pathExists(catalog), false);
        assert.equal(await pathExists(codexDataDir(home)), false);
      });
    });
  });

  it("cleans inactive Codex tables while keeping a new selection in both homes", async () => {
    await withTempHome("uninstall-codex-inactive", async (home) => {
      await withIsolatedUninstallEnv(home, async () => {
        const custom = path.join(home, "other", "config.toml");
        const customDir = path.join(home, "other-backups");
        const configs = [codexConfigPath(home), custom];
        for (const configPath of configs) {
          const dataDir = configPath === custom ? customDir : codexDataDir(home);
          await enableCodexFireworks({
            configPath, dataDir, home, catalogPath: codexCatalogPath(home, "", configPath),
            apiKey: FW_CODEX_KEY, modelId: "auto",
          });
          const raw = await readFile(configPath, "utf8");
          await writeFile(configPath, raw.replace('model_provider = "fireworks-ai"', 'model_provider = "openai"')
            .replace(JSON.stringify(CODEX_AUTO_MODEL_SLUG), '"example-model"'));
        }
        await recordHarnessCustomPath(home, HARNESS.CODEX, { configPath: custom, dataDir: customDir }, true);
        const uninstall = await runFireconnect(["uninstall", "--force"], { HOME: home });
        assert.equal(uninstall.code, 0, uninstall.stderr);
        for (const configPath of configs) {
          const restored = await readFile(configPath, "utf8");
          assert.ok(restored.includes('model_provider = "openai"'));
          assert.ok(restored.includes('model = "example-model"'));
          assert.ok(!restored.includes("fireworks-ai"));
        }
        assert.equal(await pathExists(codexBackupPath(customDir, custom)), false);
      });
    });
  });

  for (const unsafe of ["file", "directory", "parent"]) {
    it("refuses a writable Codex backup " + unsafe + " on uninstall", { skip: process.platform === "win32" }, async () => {
      await withTempHome("uninstall-codex-permissions", async (home) => {
        const configPath = path.join(home, "other", "config.toml");
        const dataDir = codexDataDir(home);
        const backup = codexBackupPath(dataDir, configPath);
        await mkdir(dataDir, { recursive: true });
        await writeFile(backup, JSON.stringify({ configPath, snapshot: { existed: true, raw: 'model = "example"\n' } }));
        const target = unsafe === "file" ? backup : unsafe === "directory" ? dataDir : path.dirname(dataDir);
        await chmod(target, unsafe === "file" ? 0o666 : 0o777);
        const result = await runFireconnect(["uninstall", "--force"], { HOME: home });
        assert.notEqual(result.code, 0);
        assert.match(result.stderr, /failed to restore codex/i);
        assert.equal(await pathExists(configPath), false);
        assert.equal(await pathExists(backup), true);
      });
    });
  }

  it("stops before deleting a custom Codex backup it cannot verify", async () => {
    await withTempHome("uninstall-codex-damaged", async (home) => {
      const configPath = path.join(home, "other", "config.toml");
      const backup = codexBackupPath(codexDataDir(home), configPath);
      await mkdir(path.dirname(backup), { recursive: true });
      await writeFile(backup, "{");
      const result = await runFireconnect(["uninstall", "--force"], { HOME: home });
      assert.notEqual(result.code, 0);
      assert.match(result.stderr, /failed to restore codex/i);
      assert.equal(await readFile(backup, "utf8"), "{");
    });
  });

  it("restores a custom Codex config, preserving edits and its original legacy catalog", async () => {
    await withTempHome("uninstall-codex-custom-catalog-", async (home) => {
      await withIsolatedUninstallEnv(home, async () => {
        const customConfigPath = path.join(home, "work-codex", "config.toml");
        const catalogPath = codexCatalogPath(home);
        const original = `model = "gpt-5"\nmodel_catalog_json = "${CODEX_CATALOG_TOML_REF}"\n`;
        await mkdir(path.dirname(customConfigPath), { recursive: true });
        await mkdir(path.dirname(catalogPath), { recursive: true });
        await writeFile(customConfigPath, original);
        await writeFile(catalogPath, '{"models":[]}\n');

        await enableCodexFireworks({
          configPath: customConfigPath,
          dataDir: codexDataDir(home),
          catalogPath,
          apiKey: "fw_test_codex_key_12345",
          modelId: "auto",
        });
        await recordHarnessCustomPath(home, HARNESS.CODEX, { configPath: customConfigPath }, true);
        const editedRaw = `${await readFile(customConfigPath, "utf8")}\n[projects.work]\ntrust_level = "trusted"\n`;
        await writeFile(customConfigPath, editedRaw);

        await runUninstallCommand({ home, force: true }, { checkProcesses: async () => {} });

        const restored = await readFile(customConfigPath, "utf8");
        assert.ok(restored.includes(original));
        assert.ok(restored.includes('[projects.work]\ntrust_level = "trusted"'));
        assert.ok(!restored.includes("[model_providers.fireworks-ai]"));
        assert.equal(await readFile(catalogPath, "utf8"), '{"models":[]}\n');
        assert.equal(await pathExists(path.join(home, ".nexus")), false);
      });
    });
  });

  it("removes Codex /rate hooks installed beside custom --config-path locations during uninstall", async () => {
    await withTempHome("uninstall-codex-custom-hooks-", async (home) => {
      await withIsolatedUninstallEnv(home, async () => {
        const customConfigPath = path.join(home, "custom-codex", "config.toml");
        const customHooksPath = codexHooksPathFor(customConfigPath);
        const dataDir = codexDataDir(home);
        await mkdir(path.dirname(customConfigPath), { recursive: true });
        await writeFile(customConfigPath, 'model = "gpt-5"\n');
        await writeFile(customHooksPath, "{}\n");

        await enableCodexFireworks({
          configPath: customConfigPath,
          dataDir,
          // Legacy custom configs shared the default catalog.
          catalogPath: codexCatalogPath(home),
          apiKey: "fw_test_codex_key_12345",
          modelId: "auto",
          rateHook: true,
        });
        await recordHarnessCustomPath(home, HARNESS.CODEX, { configPath: customConfigPath }, true);
        assert.equal(hasNexusCodexRateHook(JSON.parse(await readFile(customHooksPath, "utf8"))), true);

        await runUninstallCommand(
          { home, force: true },
          { checkProcesses: async () => {} },
        );

        assert.equal(await readFile(customHooksPath, "utf8"), "{}\n", "custom Codex hooks.json restored on uninstall");
        assert.equal(await pathExists(path.join(home, ".nexus")), false);
      });
    });
  });

  it("restores original contents and mode for custom Codex --config-path + --data-dir on uninstall even with a managed marker in default dataDir", async () => {
    await withTempHome("uninstall-codex-custom-datadir-", async (home) => {
      await withIsolatedUninstallEnv(home, async () => {
        const customConfigPath = path.join(home, "work-codex", "config.toml");
        const customDataDir = path.join(home, ".nexus", "work-backups");
        const customHooksPath = codexHooksPathFor(customConfigPath);
        const originalHooks = '{ "hooks": {} }\n';
        await mkdir(path.dirname(customConfigPath), { recursive: true });
        await writeFile(customConfigPath, 'model = "gpt-5"\n');
        await writeFile(customHooksPath, originalHooks, { mode: 0o644 });
        if (process.platform !== "win32") {
          await chmod(customHooksPath, 0o644);
        }

        await enableCodexFireworks({
          configPath: customConfigPath,
          dataDir: customDataDir,
          // Legacy custom configs shared the default catalog.
          catalogPath: codexCatalogPath(home),
          apiKey: "fw_test_codex_key_12345",
          modelId: "auto",
          rateHook: true,
        });
        await recordHarnessCustomPath(
          home,
          HARNESS.CODEX,
          { configPath: customConfigPath, dataDir: customDataDir },
          true,
        );
        // Seed a competing managed-only marker in the default data dir; uninstall must prefer the real snapshot.
        const defaultBackupPath = codexHooksBackupPath(codexDataDir(home), customConfigPath);
        await mkdir(path.dirname(defaultBackupPath), { recursive: true });
        await writeFile(defaultBackupPath, JSON.stringify({
          configPath: path.resolve(customConfigPath),
          hooksPath: customHooksPath,
          snapshot: null,
          managed: true,
        }));
        assert.equal(hasNexusCodexRateHook(JSON.parse(await readFile(customHooksPath, "utf8"))), true);

        await runUninstallCommand(
          { home, force: true },
          { checkProcesses: async () => {} },
        );

        assert.equal(await pathExists(customHooksPath), true, "preexisting hooks.json must not be deleted");
        assert.equal(await readFile(customHooksPath, "utf8"), originalHooks, "original bytes restored");
        if (process.platform !== "win32") {
          assert.equal((await stat(customHooksPath)).mode & 0o777, 0o644, "original mode restored");
        }
        assert.equal(await pathExists(path.join(home, ".nexus")), false);
      });
    });
  });

  it("leaves custom Codex /rate hooks intact when interactive uninstall is canceled at the Codex stop guard", async () => {
    await withTempHome("uninstall-codex-canceled-stop-", async (home) => {
      await withIsolatedUninstallEnv(home, async () => {
        const defaultConfigPath = codexConfigPath(home);
        const customConfigPath = path.join(home, "work-codex", "config.toml");
        const dataDir = codexDataDir(home);
        const defaultHooksPath = codexHooksPathFor(defaultConfigPath);
        const customHooksPath = codexHooksPathFor(customConfigPath);
        await mkdir(path.dirname(defaultConfigPath), { recursive: true });
        await mkdir(path.dirname(customConfigPath), { recursive: true });
        await writeFile(defaultConfigPath, 'model = "gpt-5"\n');
        await writeFile(customConfigPath, 'model = "gpt-5"\n');

        await enableCodexFireworks({
          configPath: defaultConfigPath,
          dataDir,
          apiKey: "fw_test_codex_key_12345",
          modelId: "auto",
          rateHook: true,
        });
        await enableCodexFireworks({
          configPath: customConfigPath,
          dataDir,
          // Legacy custom configs shared the default catalog.
          catalogPath: codexCatalogPath(home),
          apiKey: "fw_test_codex_key_12345",
          modelId: "auto",
          rateHook: true,
        });
        await recordHarnessCustomPath(home, HARNESS.CODEX, { configPath: customConfigPath }, true);
        const defaultHooks = JSON.parse(await readFile(defaultHooksPath, "utf8"));
        const customHooks = JSON.parse(await readFile(customHooksPath, "utf8"));
        assert.equal(hasNexusCodexRateHook(defaultHooks), true);
        assert.equal(hasNexusCodexRateHook(customHooks), true);
        assert.equal(defaultHooks.hooks.UserPromptSubmit[0].hooks[0].command.includes("--config-path"), false);
        assert.equal(customHooks.hooks.UserPromptSubmit[0].hooks[0].command.includes("--config-path"), true);

        // 1. Real Codex adapter prepareOff guard (Codex running, non-forced) must abort before touching custom hooks.
        const prevCodexPs = process.env.NEXUS_TEST_CODEX_PS;
        process.env.NEXUS_TEST_CODEX_PS = "301 /usr/local/bin/codex";
        try {
          await assert.rejects(
            () => registry.getHarness(HARNESS.CODEX).off({
              home,
              force: false,
              quiet: true,
              removeCustomCodexRateHooks: true,
            }),
            /Codex is running/,
          );
        } finally {
          if (prevCodexPs === undefined) delete process.env.NEXUS_TEST_CODEX_PS;
          else process.env.NEXUS_TEST_CODEX_PS = prevCodexPs;
        }
        assert.equal(hasNexusCodexRateHook(JSON.parse(await readFile(defaultHooksPath, "utf8"))), true);
        assert.equal(hasNexusCodexRateHook(JSON.parse(await readFile(customHooksPath, "utf8"))), true);

        // 2. Interactive runUninstallCommand with the real Codex prepareOff stop guard declining
        //    must also leave default/custom /rate hooks and ~/.nexus intact.
        const origStdinDesc = Object.getOwnPropertyDescriptor(process, "stdin");
        const origDateNow = Date.now;
        const origExitCode = process.exitCode;
        const origLog = console.log;
        const prevInteractiveCodexPs = process.env.NEXUS_TEST_CODEX_PS;
        const fakeStdin = new PassThrough();
        fakeStdin.isTTY = true;
        fakeStdin.end("n\n");
        let fakeNow = origDateNow();
        const logs = [];
        let exitCode;
        process.exitCode = undefined;
        process.env.NEXUS_TEST_CODEX_PS = "301 /usr/local/bin/codex";
        Object.defineProperty(process, "stdin", { value: fakeStdin, configurable: true });
        console.log = (...args) => logs.push(args.join(" "));
        Date.now = () => {
          const current = fakeNow;
          fakeNow += 100_000;
          return current;
        };
        try {
          await runUninstallCommand(
            { home, force: false },
            { checkProcesses: async () => {} },
          );
          exitCode = process.exitCode;
        } finally {
          Date.now = origDateNow;
          console.log = origLog;
          Object.defineProperty(process, "stdin", origStdinDesc);
          if (prevInteractiveCodexPs === undefined) delete process.env.NEXUS_TEST_CODEX_PS;
          else process.env.NEXUS_TEST_CODEX_PS = prevInteractiveCodexPs;
          process.exitCode = origExitCode;
        }
        assert.equal(exitCode, 1);
        assert.match(logs.join("\n"), /Codex is running/);
        assert.equal(hasNexusCodexRateHook(JSON.parse(await readFile(defaultHooksPath, "utf8"))), true);
        assert.equal(hasNexusCodexRateHook(JSON.parse(await readFile(customHooksPath, "utf8"))), true);
        assert.equal(await pathExists(path.join(home, ".nexus")), true);
      });
    });
  });

  it("removes a stranded default Codex /rate hook during uninstall after the user switched default config away from Fireworks", async () => {
    await withTempHome("uninstall-codex-default-unrouted-", async (home) => {
      await withIsolatedUninstallEnv(home, async () => {
        const defaultConfigPath = codexConfigPath(home);
        const dataDir = codexDataDir(home);
        const defaultHooksPath = codexHooksPathFor(defaultConfigPath);
        await mkdir(path.dirname(defaultConfigPath), { recursive: true });
        await writeFile(defaultConfigPath, 'model = "gpt-5"\n');
        await writeFile(defaultHooksPath, "{}\n");

        await enableCodexFireworks({
          configPath: defaultConfigPath,
          dataDir,
          apiKey: "fw_test_codex_key_12345",
          modelId: "auto",
          rateHook: true,
        });
        const defaultHooks = JSON.parse(await readFile(defaultHooksPath, "utf8"));
        assert.equal(hasNexusCodexRateHook(defaultHooks), true);
        assert.equal(defaultHooks.hooks.UserPromptSubmit[0].hooks[0].command.includes("--config-path"), false);

        // User manually switches default Codex config away from Fireworks without running `codex off`.
        await writeFile(defaultConfigPath, 'model_provider = "openai"\nmodel = "gpt-5"\n');

        await runUninstallCommand(
          { home, force: true },
          { checkProcesses: async () => {} },
        );

        assert.equal(await readFile(defaultHooksPath, "utf8"), "{}\n", "stranded default Codex hooks.json restored on uninstall");
        assert.equal(await pathExists(path.join(home, ".nexus")), false);
      });
    });
  });

  it("removes managed Claude /retry and /rate commands from recorded custom profiles during uninstall while preserving user-owned files", async () => {
    await withTempHome("uninstall-claude-custom-commands-", async (home) => {
      await withIsolatedUninstallEnv(home, async () => {
        const projectSettings = path.join(home, "work-project", ".claude", "settings.json");
        const foreignProjectSettings = path.join(home, "foreign-project", ".claude", "settings.json");
        const arbitrarySettings = path.join(home, "settings.json");
        await mkdir(path.dirname(projectSettings), { recursive: true });
        await mkdir(path.dirname(foreignProjectSettings), { recursive: true });
        await writeJson(projectSettings, { env: { ANTHROPIC_BASE_URL: FIREWORKS_BASE_URL } });
        await writeJson(foreignProjectSettings, { env: { ANTHROPIC_BASE_URL: FIREWORKS_BASE_URL } });
        await writeJson(arbitrarySettings, { env: { ANTHROPIC_BASE_URL: FIREWORKS_BASE_URL } });

        await recordHarnessCustomPath(home, HARNESS.CLAUDE, { settingsPath: projectSettings }, true);
        await recordHarnessCustomPath(home, HARNESS.CLAUDE, { settingsPath: foreignProjectSettings }, true);
        await recordHarnessCustomPath(home, HARNESS.CLAUDE, { settingsPath: arbitrarySettings }, true);

        const foreignRetryPath = claudeRetryCommandPath(foreignProjectSettings, { home });
        await mkdir(path.dirname(foreignRetryPath), { recursive: true });
        await writeFile(foreignRetryPath, "# user-owned retry\n", { mode: 0o600 });

        assert.equal(await migrateClaudeRetryCommandOnUpgrade(home), true);
        await installClaudeRateCommand(projectSettings, { home });
        await installClaudeRateCommand(arbitrarySettings, { home });
        const projectRetryPath = claudeRetryCommandPath(projectSettings, { home });
        const projectRatePath = claudeRateCommandPath(projectSettings, { home });
        const userRetryPath = claudeRetryCommandPath(arbitrarySettings, { home });
        const userRatePath = claudeRateCommandPath(arbitrarySettings, { home });
        assert.equal(await pathExists(projectRetryPath), true);
        assert.equal(await pathExists(projectRatePath), true);
        assert.equal(await pathExists(userRetryPath), true);
        assert.equal(await pathExists(userRatePath), true);

        await runUninstallCommand(
          { home, force: true },
          { checkProcesses: async () => {} },
        );

        assert.equal(await pathExists(projectRetryPath), false, "custom project retry.md removed on uninstall");
        assert.equal(await pathExists(projectRatePath), false, "custom project rate.md removed on uninstall");
        assert.equal(await pathExists(userRetryPath), false, "shared user retry.md removed on uninstall");
        assert.equal(await pathExists(userRatePath), false, "shared user rate.md removed on uninstall");
        assert.equal(await readFile(foreignRetryPath, "utf8"), "# user-owned retry\n", "user-owned foreign retry.md preserved");
        assert.equal(await pathExists(path.join(home, ".nexus")), false);
      });
    });

    await withTempHome("uninstall-claude-default-and-custom-", async (home) => {
      await withIsolatedUninstallEnv(home, async () => {
        const defaultSettings = userSettingsPath(home);
        const projectSettings = path.join(home, "repo", ".claude", "settings.json");
        await mkdir(path.dirname(defaultSettings), { recursive: true });
        await mkdir(path.dirname(projectSettings), { recursive: true });
        await writeFile(defaultSettings, '{"theme":"dark"}\n', { mode: 0o600 });
        await writeJson(projectSettings, { env: { ANTHROPIC_BASE_URL: FIREWORKS_BASE_URL } });

        await runFireconnect(["login", "--api-key", FW_CLAUDE_KEY], { HOME: home });
        const onRes = await runFireconnect(["claude", "on"], { HOME: home });
        assert.equal(onRes.code, 0, onRes.stderr);

        await recordHarnessCustomPath(home, HARNESS.CLAUDE, { settingsPath: projectSettings }, true);
        await installClaudeRetryCommand(projectSettings, { home });
        await installClaudeRateCommand(projectSettings, { home });
        const defaultRetryPath = claudeRetryCommandPath(defaultSettings, { home });
        const projectRetryPath = claudeRetryCommandPath(projectSettings, { home });
        const projectRatePath = claudeRateCommandPath(projectSettings, { home });
        assert.equal(await pathExists(defaultRetryPath), true);
        assert.equal(await pathExists(projectRetryPath), true);
        assert.equal(await pathExists(projectRatePath), true);

        await runUninstallCommand(
          { home, force: true },
          { checkProcesses: async () => {} },
        );

        assert.equal(await pathExists(defaultRetryPath), false, "default retry.md removed");
        assert.equal(await pathExists(projectRetryPath), false, "custom project retry.md removed");
        assert.equal(await pathExists(projectRatePath), false, "custom project rate.md removed");
        assert.equal(await readFile(defaultSettings, "utf8"), '{"theme":"dark"}\n');
        assert.equal(await pathExists(path.join(home, ".nexus")), false);
      });
    });
  });

  itIfPosix("aborts uninstall and keeps ~/.nexus when unrouted default Claude has recorded retry.md that is unreadable", async () => {
    if (typeof process.getuid === "function" && process.getuid() === 0) {
      return;
    }
    await withTempHome("uninstall-claude-unrouted-unreadable-retry-", async (home) => {
      await withIsolatedUninstallEnv(home, async () => {
        const defaultSettings = userSettingsPath(home);
        const defaultDataDir = resolveDataDir({ home });
        const retryPath = claudeRetryCommandPath(defaultSettings, { home });
        await mkdir(path.dirname(defaultSettings), { recursive: true });
        await mkdir(defaultDataDir, { recursive: true });
        await writeJson(defaultSettings, { env: { ANTHROPIC_BASE_URL: "https://api.anthropic.com" } });
        await installClaudeRetryCommand(defaultSettings, { home });
        await writeJson(providerStatePath(defaultDataDir), {
          retryCommandInstalled: true,
          retryCommandPaths: [retryPath],
        });

        const prevExitCode = process.exitCode;
        await chmod(retryPath, 0o000);
        try {
          process.exitCode = 0;
          await runUninstallCommand(
            { home, force: true },
            { checkProcesses: async () => {} },
          );
          assert.equal(process.exitCode, 1, "uninstall must abort on unreadable recorded default retry.md");
          assert.equal(await pathExists(path.join(home, ".nexus")), true, "~/.nexus must survive aborted uninstall");
          assert.equal(await pathExists(retryPath), true);
        } finally {
          await chmod(retryPath, 0o600);
          process.exitCode = prevExitCode;
        }

        const prevExitCode2 = process.exitCode;
        try {
          process.exitCode = 0;
          await runUninstallCommand(
            { home, force: true },
            { checkProcesses: async () => {} },
          );
          assert.equal(process.exitCode, 0);
          assert.equal(await pathExists(retryPath), false);
          assert.equal(await pathExists(path.join(home, ".nexus")), false);
        } finally {
          process.exitCode = prevExitCode2;
        }
      });
    });
  });

  it("aborts uninstall and keeps ~/.nexus when ~/.nexus/config.json is malformed JSON", async (t) => {
    await withTempHome("uninstall-claude-malformed-config-", async (home) => {
      await withIsolatedUninstallEnv(home, async () => {
        const projectSettings = path.join(home, "work", ".claude", "settings.json");
        await mkdir(path.dirname(projectSettings), { recursive: true });
        await installClaudeRetryCommand(projectSettings, { home });
        const projectRetry = claudeRetryCommandPath(projectSettings, { home });
        const cfgPath = globalConfigPath(home);
        await mkdir(path.dirname(cfgPath), { recursive: true });
        await writeFile(cfgPath, "{malformed-json\n", { mode: 0o600 });

        await assert.rejects(
          () => removeCustomClaudeCommands(home, {
            defaultSettingsPath: userSettingsPath(home),
            skipDefaultIfRouted: true,
          }),
          /not valid JSON/,
        );

        const log = t.mock.method(console, "log", () => {});
        const err = t.mock.method(console, "error", () => {});
        const prevExitCode = process.exitCode;
        try {
          process.exitCode = 0;
          await runUninstallCommand(
            { home, force: true },
            { checkProcesses: async () => {} },
          );
          assert.equal(process.exitCode, 1, "uninstall must abort when ~/.nexus/config.json is invalid JSON");
          const output = [...log.mock.calls, ...err.mock.calls].map(({ arguments: args }) => args.join(" ")).join("\n");
          assert.match(output, /Stopped before removing Nexus CLI/);
          assert.match(output, /not valid JSON/);
          assert.equal(await pathExists(path.join(home, ".nexus")), true, "~/.nexus must survive aborted uninstall");
          assert.equal(await pathExists(projectRetry), true, "custom-profile retry.md must survive until config.json is repaired");
        } finally {
          process.exitCode = prevExitCode;
        }
      });
    });
  });

  itIfPosix("does not hang during uninstall when a recorded custom Claude settingsPath is a FIFO", async (t) => {
    await withTempHome("uninstall-claude-custom-fifo-", async (home) => {
      await withIsolatedUninstallEnv(home, async () => {
        const fifoSettings = path.join(home, "fifo-project", ".claude", "settings.json");
        await mkdir(path.dirname(fifoSettings), { recursive: true });
        try {
          execFileSync("mkfifo", [fifoSettings]);
        } catch {
          return;
        }
        await recordHarnessCustomPath(home, HARNESS.CLAUDE, { settingsPath: fifoSettings }, true);
        await installClaudeRetryCommand(fifoSettings, { home });
        const retryPath = claudeRetryCommandPath(fifoSettings, { home });
        assert.equal(await pathExists(retryPath), true);

        const logs = [];
        const logMock = t.mock.method(console, "log", (...args) => {
          logs.push(args.join(" "));
        });
        const prevExitCode = process.exitCode;
        try {
          process.exitCode = 0;
          await runUninstallCommand(
            { home, force: true },
            { checkProcesses: async () => {} },
          );
          assert.equal(process.exitCode, 0);
          assert.equal(await pathExists(retryPath), false);
          assert.equal(await pathExists(path.join(home, ".nexus")), false);
          assert.match(logs.join("\n"), /is not a regular file, so Nexus did not inspect or restore it/);
        } finally {
          logMock.mock.restore();
          process.exitCode = prevExitCode;
        }
      });
    });
  });

  it("skips recorded Windows UNC Claude custom paths and dataDirs during uninstall without probing UNC targets", async () => {
    await withTempHome("uninstall-claude-unc-", async (home) => {
      const victimSettings = path.join(home, "unc-victim", ".claude", "settings.json");
      const victimRetry = claudeRetryCommandPath(victimSettings, { home });
      const victimRate = claudeRateCommandPath(victimSettings, { home });
      const victimDataDir = path.join(home, "unc-data");
      const viaUncDataSettings = path.join(home, "via-unc-data", ".claude", "settings.json");
      const viaUncDataRecordedDir = path.join(home, "unc-recorded-only");
      const viaUncDataRecordedRetry = path.join(viaUncDataRecordedDir, "commands", "retry.md");
      const localCustomSettings = path.join(home, "local-proj", ".claude", "settings.json");
      const localCustomRetry = claudeRetryCommandPath(localCustomSettings, { home });

      await mkdir(path.dirname(victimSettings), { recursive: true });
      await mkdir(victimDataDir, { recursive: true });
      await mkdir(path.dirname(viaUncDataSettings), { recursive: true });
      await mkdir(path.dirname(viaUncDataRecordedRetry), { recursive: true });
      await mkdir(path.dirname(localCustomSettings), { recursive: true });

      await writeJson(victimSettings, { env: { ANTHROPIC_BASE_URL: FIREWORKS_BASE_URL } });
      await installClaudeRetryCommand(victimSettings, { home });
      await installClaudeRateCommand(victimSettings, { home });
      await writeJson(viaUncDataSettings, { env: { ANTHROPIC_BASE_URL: FIREWORKS_BASE_URL } });
      await writeJson(providerStatePath(victimDataDir), { retryCommandPaths: [viaUncDataRecordedRetry] });
      await writeFile(viaUncDataRecordedRetry, await readFile(victimRetry, "utf8"), { mode: 0o600 });
      await writeJson(localCustomSettings, { env: { ANTHROPIC_BASE_URL: FIREWORKS_BASE_URL } });
      await installClaudeRetryCommand(localCustomSettings, { home });

      // On POSIX, prefixing a leading slash produces a "//" path that matches
      // the win32 UNC guard while still pointing at the real victim file if
      // the guard ever failed. On Windows, use a synthetic UNC literal.
      const uncVictimSettings = process.platform === "win32"
        ? "\\\\nexus-unc-test.invalid\\share\\settings.json"
        : `/${victimSettings}`;
      const uncVictimDataDir = process.platform === "win32"
        ? "\\\\nexus-unc-test.invalid\\share\\data"
        : `/${victimDataDir}`;
      await writeGlobalConfig(home, {
        harnesses: {
          claude: {
            enabled: false,
            provider: "fireworks",
            customPaths: [
              { settingsPath: uncVictimSettings },
              { settingsPath: viaUncDataSettings, dataDir: uncVictimDataDir },
              { settingsPath: localCustomSettings },
            ],
          },
        },
      });

      const globalCmdUrl = new URL("../../lib/cli/commands/global.mjs", import.meta.url).href;
      const out = execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `const logs = [];
           const origLog = console.log;
           console.log = (...args) => { logs.push(args.join(" ")); };
           Object.defineProperty(process, "platform", { value: "win32", configurable: true });
           const { runUninstallCommand } = await import(${JSON.stringify(globalCmdUrl)});
           process.exitCode = 0;
           await runUninstallCommand({ home: ${JSON.stringify(home)}, force: true }, { checkProcesses: async () => {} });
           console.log = origLog;
           process.stdout.write(JSON.stringify({ exitCode: process.exitCode, logs }));`,
        ],
        {
          env: {
            ...process.env,
            ...isolatedProfileEnv(home),
            HOME: home,
            USERPROFILE: home,
            NEXUS_TEST: "1",
            NEXUS_SECRET_STORE: "memory",
          },
          encoding: "utf8",
        },
      );
      const parsed = JSON.parse(out.trim().split("\n").pop());
      assert.equal(parsed.exitCode, 0);
      assert.match(parsed.logs.join("\n"), /is a Windows network path, so Nexus did not inspect or restore it/);
      assert.equal(await pathExists(localCustomRetry), false, "local custom profile retry.md removed");
      assert.equal(await pathExists(victimRetry), true, "UNC victim retry.md must never be probed or removed");
      assert.equal(await pathExists(victimRate), true, "UNC victim rate.md must never be probed or removed");
      assert.equal(await pathExists(viaUncDataRecordedRetry), true, "UNC dataDir state must never be opened");
    });
  });

  it("preserves recorded custom Claude commands when uninstall aborts on mismatched default snapshot backup", async () => {
    await withTempHome("uninstall-claude-mismatched-snapshot-", async (home) => {
      await withIsolatedUninstallEnv(home, async () => {
        const defaultSettings = userSettingsPath(home);
        const defaultDataDir = resolveDataDir({ home });
        const customSettings = path.join(home, "custom-proj", ".claude", "settings.json");
        const otherSettings = path.join(home, "other-proj", ".claude", "settings.json");

        await mkdir(path.dirname(defaultSettings), { recursive: true });
        await mkdir(defaultDataDir, { recursive: true });
        await mkdir(path.dirname(customSettings), { recursive: true });

        const defaultRaw = `${JSON.stringify({ env: { ANTHROPIC_BASE_URL: FIREWORKS_BASE_URL } }, null, 2)}\n`;
        await writeFile(defaultSettings, defaultRaw, { mode: 0o600 });
        await writeJson(customSettings, { env: { ANTHROPIC_BASE_URL: FIREWORKS_BASE_URL } });
        await writeJson(providerBackupPath(defaultDataDir), {
          configPath: path.resolve(otherSettings),
          snapshot: { existed: true, raw: '{"theme":"dark"}\n' },
        });
        await writeGlobalConfig(home, {
          harnesses: {
            claude: {
              enabled: true,
              provider: "fireworks",
              customPaths: [{ settingsPath: customSettings }],
            },
          },
        });

        await installClaudeRateCommand(defaultSettings, { home });
        await installClaudeRetryCommand(defaultSettings, { home });
        await installClaudeRateCommand(customSettings, { home });
        await installClaudeRetryCommand(customSettings, { home });

        const defaultRate = claudeRateCommandPath(defaultSettings, { home });
        const defaultRetry = claudeRetryCommandPath(defaultSettings, { home });
        const customRate = claudeRateCommandPath(customSettings, { home });
        const customRetry = claudeRetryCommandPath(customSettings, { home });

        const prevExitCode = process.exitCode;
        try {
          process.exitCode = 0;
          await runUninstallCommand(
            { home, force: true },
            { checkProcesses: async () => {} },
          );
          assert.equal(process.exitCode, 1, "uninstall must abort when default snapshot configPath mismatches");
          assert.equal(await pathExists(path.join(home, ".nexus")), true, "~/.nexus must survive aborted uninstall");
          assert.equal(await readFile(defaultSettings, "utf8"), defaultRaw, "default settings.json must remain untouched");
          assert.equal(await pathExists(defaultRate), true, "default rate.md must survive snapshot mismatch abort");
          assert.equal(await pathExists(defaultRetry), true, "default retry.md must survive snapshot mismatch abort");
          assert.equal(await pathExists(customRate), true, "custom profile rate.md must survive snapshot mismatch abort");
          assert.equal(await pathExists(customRetry), true, "custom profile retry.md must survive snapshot mismatch abort");
        } finally {
          process.exitCode = prevExitCode;
        }
      });
    });
  });

  itIfSymlinks("refuses a second Hermes home sharing only config.yaml before changing either home's files", async () => {
    for (const linkFirst of [true, false]) {
      await withTempHome("hermes-shared-config-", async (home) => {
        await withIsolatedProfileEnv(home, async () => {
          const link = path.join(hermesHomePath(home, isolatedProfileEnv(home)), "config.yaml");
          const target = path.join(home, "other", "config.yaml");
          const original = "model:\n  provider: example\n  default: initial-model\n";
          const files = [link, target].flatMap((config, i) => [
            [hermesEnvPath(config), `SETTING=home-${i}\n`],
            [path.join(path.dirname(config), "plugins", "model-providers", "fireworks", "__init__.py"), `# home ${i}\n`],
          ]);
          for (const [file, value] of files) {
            await mkdir(path.dirname(file), { recursive: true });
            await writeFile(file, value);
          }
          await writeFile(target, original);
          await symlink(target, link);
          const env = { HOME: home, FIREWORKS_API_KEY: "", HERMES_HOME: "" };
          const on = (file) => runFireconnect(["hermes", "on", "--skip-install-check", "--config-path", file], env);
          const [first, second] = linkFirst ? [link, target] : [target, link];
          assert.equal((await runFireconnect(["login", "--api-key", FW_CLAUDE_KEY], env)).code, 0);
          const connected = await on(first);
          assert.equal(connected.code, 0, connected.stderr);
          const contents = () => Promise.all([target, ...files.map(([file]) => file),
            hermesBackupPath(hermesDataDir(home), first)].map((file) => readFile(file, "utf8")));
          const before = await contents();
          const blocked = await on(second);
          assert.notEqual(blocked.code, 0);
          assert.match(blocked.stderr, /Hermes homes/);
          assert.ok((await contents()).every((value, i) => value === before[i]));
          if (linkFirst) {
            const switched = await runFireconnect(["hermes", "on"], { ...env, HERMES_HOME: path.dirname(target) });
            assert.notEqual(switched.code, 0);
            assert.match(switched.stderr, /Hermes homes/);
            assert.ok((await contents()).every((value, i) => value === before[i]));
          }
          assert.equal(await pathExists(hermesBackupPath(hermesDataDir(home), second)), false);
          const result = await runFireconnect(["uninstall", "--force"], env);
          assert.equal(result.code, 0, result.stderr);
          assert.equal((await lstat(link)).isSymbolicLink(), true);
          assert.equal(await readFile(target, "utf8"), original);
          for (const [file, value] of files) assert.equal(await readFile(file, "utf8"), value);
        });
      });
    }
  });

  itIfSymlinks("allows a Hermes directory alias that shares all companion files", async () => {
    await withTempHome("hermes-shared-home-", async (home) => {
      const dir = hermesHomePath(home, isolatedProfileEnv(home));
      const alias = path.join(home, "alias");
      const original = "model:\n  provider: example\n";
      const env = { HOME: home, FIREWORKS_API_KEY: "", HERMES_HOME: "" };
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, "config.yaml"), original);
      await writeFile(path.join(dir, ".env"), "KEEP=1\n");
      await symlink(dir, alias, "dir");
      for (const args of [
        ["login", "--api-key", FW_CLAUDE_KEY],
        ["hermes", "on"],
        ["hermes", "on", "--config-path", path.join(alias, "config.yaml")],
        ["hermes", "off", "--config-path", path.join(alias, "config.yaml")],
      ]) {
        const result = await runFireconnect(args, env);
        assert.equal(result.code, 0, result.stderr);
      }
      assert.equal(await readFile(path.join(dir, "config.yaml"), "utf8"), original);
      assert.ok(await readFile(path.join(dir, ".env"), "utf8") === "KEEP=1\n");
    });
  });

  itIfSymlinks("keeps both backups when competing Hermes homes already share the YAML", async () => {
    await withTempHome("hermes-existing-homes-", async (home) => {
      const link = path.join(hermesHomePath(home, isolatedProfileEnv(home)), "config.yaml");
      const target = path.join(home, "second", "config.yaml");
      const env = { HOME: home, FIREWORKS_API_KEY: "", HERMES_HOME: "" };
      await mkdir(path.dirname(link), { recursive: true });
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, "model:\n  provider: example\n");
      await symlink(target, link);
      assert.equal((await runFireconnect(["login", "--api-key", FW_CLAUDE_KEY], env)).code, 0);
      assert.equal((await runFireconnect(["hermes", "on"], env)).code, 0);
      const first = hermesBackupPath(hermesDataDir(home), link);
      const second = hermesBackupPath(hermesDataDir(home), target);
      await writeJson(second, { ...JSON.parse(await readFile(first, "utf8")), configPath: target });
      const files = [target, hermesEnvPath(link), first, second];
      const before = await Promise.all(files.map((file) => readFile(file, "utf8")));
      for (const args of [["hermes", "off"], ["uninstall", "--force"]]) {
        const result = await runFireconnect(args, env);
        assert.notEqual(result.code, 0);
        assert.match(result.stdout + result.stderr, /Hermes homes/);
        for (const [i, file] of files.entries()) assert.ok(await readFile(file, "utf8") === before[i]);
      }
    });
  });

  it("restores the Hermes plugin and .env when neither backup started with a YAML file", async () => {
    await withTempHome("hermes-companions-only-", async (home) => {
      const env = { HOME: home, FIREWORKS_API_KEY: "", HERMES_HOME: "" };
      const dir = hermesHomePath(home, isolatedProfileEnv(home));
      const config = path.join(dir, "config.yaml");
      const plugin = path.join(dir, "plugins", "model-providers", "fireworks", "__init__.py");
      const moved = path.join(home, "offline");
      const custom = path.join(home, "second");
      await mkdir(path.dirname(plugin), { recursive: true });
      await writeFile(plugin, "# original\n");
      await writeFile(hermesEnvPath(config), "KEEP=1\n");
      assert.equal((await runFireconnect(["login", "--api-key", FW_CLAUDE_KEY], env)).code, 0);
      assert.equal((await runFireconnect(["hermes", "on"], env)).code, 0);
      await rm(config);
      await rename(hermesDataDir(home), moved);
      assert.equal((await runFireconnect(["hermes", "on", "--data-dir", custom], env)).code, 0);
      await rename(moved, hermesDataDir(home));
      const result = await runFireconnect(["hermes", "off", "--data-dir", custom], env);
      assert.equal(result.code, 0, result.stderr);
      assert.equal(await pathExists(config), false);
      assert.equal(await readFile(plugin, "utf8"), "# original\n");
      assert.ok(await readFile(hermesEnvPath(config), "utf8") === "KEEP=1\n");
    });
  });

  it("keeps conflicting original configs when a disconnected Factory backup returns", async () => {
    await withTempHome("factory-conflicting-originals-", async (home) => {
      const env = { HOME: home, FIREWORKS_API_KEY: "" };
      const file = droidSettingsPath(home);
      const first = droidDataDir(home);
      const second = path.join(home, "second");
      const moved = path.join(home, "offline");
      await mkdir(path.dirname(file), { recursive: true });
      await writeJson(file, { model: "first-model" });
      assert.equal((await runFireconnect(["login", "--api-key", FW_CLAUDE_KEY], env)).code, 0);
      assert.equal((await runFireconnect(["factory", "on"], env)).code, 0);
      await rename(first, moved);
      await writeJson(file, { model: "second-model" });
      assert.equal((await runFireconnect(["factory", "on", "--data-dir", second], env)).code, 0);
      await rename(moved, first);
      const files = [file, droidBackupPath(first, file), droidBackupPath(second, file)];
      const before = await Promise.all(files.map((entry) => readFile(entry, "utf8")));
      const result = await runFireconnect(["uninstall", "--force"], env);
      assert.notEqual(result.code, 0);
      assert.match(result.stdout + result.stderr, /Conflicting original configs/);
      for (const [i, entry] of files.entries()) assert.ok(await readFile(entry, "utf8") === before[i]);
    });
  });

  it("carries the original snapshot when re-enabling after deleting the config file (Factory, Pi Roam, Hermes)", async () => {
    for (const harness of ["factory", "pi-roam", "hermes"]) {
      for (const order of ["default-then-custom", "custom-then-default"]) {
        for (const { exitMode, offline } of [
          { exitMode: "off", offline: false }, { exitMode: "uninstall", offline: false },
          { exitMode: "off", offline: true }, { exitMode: "uninstall", offline: true },
        ]) {
          await withTempHome(`uninstall-missing-carry-${harness}-${order}-${exitMode}-`, async (home) => {
            await withIsolatedProfileEnv(home, async () => {
              const customDataDir = path.join(home, "other");
              const env = { HOME: home, FIREWORKS_API_KEY: "", XDG_CONFIG_HOME: "", HERMES_HOME: "" };
              assert.equal((await runFireconnect(["login", "--api-key", FW_CLAUDE_KEY], env)).code, 0);

              let configPath;
              let original;
              let defaultDataDir;
              let hermesEnvPathValue = "";
              let hermesPluginInit = "";
              let hermesPluginManifest = "";
              const originalEnv = "OTHER_PROVIDER_KEY=keep-me\n";
              const userPlugin = "# user plugin\nPROVIDER = 'custom'\n";
              if (harness === "factory") {
                configPath = droidSettingsPath(home);
                original = '{\n  // keep me\n  "model": "initial-model"\n}\n';
                defaultDataDir = droidDataDir(home);
              } else if (harness === "pi-roam") {
                configPath = piRoamModelsPath(home, "", { env: {} });
                original = '{\n  "providers": {\n    "mine": { "baseUrl": "https://mine.example/v1", "api": "openai-completions", "models": [] }\n  }\n}\n';
                defaultDataDir = piRoamDataDir(home);
              } else {
                configPath = path.join(hermesHomePath(home, isolatedProfileEnv(home)), "config.yaml");
                original = "model:\n  provider: openrouter\n  default: anthropic/claude-sonnet-4\n";
                defaultDataDir = hermesDataDir(home);
                hermesEnvPathValue = hermesEnvPath(configPath);
                const pluginDir = path.join(path.dirname(configPath), "plugins", "model-providers", "fireworks");
                hermesPluginInit = path.join(pluginDir, "__init__.py");
                hermesPluginManifest = path.join(pluginDir, "plugin.yaml");
                await mkdir(pluginDir, { recursive: true });
                await writeFile(hermesEnvPathValue, originalEnv);
                await writeFile(hermesPluginInit, userPlugin);
              }
              await mkdir(path.dirname(configPath), { recursive: true });
              await writeFile(configPath, original);

              const customFlags = ["--data-dir", customDataDir];
              const [firstFlags, secondFlags] = order === "default-then-custom" ? [[], customFlags] : [customFlags, []];
              const firstOn = await runFireconnect([harness, "on", ...firstFlags], env);
              assert.equal(firstOn.code, 0, firstOn.stderr);
              await rm(configPath);
              const firstDir = order === "default-then-custom" ? defaultDataDir : customDataDir;
              const moved = path.join(home, "temporarily-offline");
              if (offline) await rename(firstDir, moved);
              const secondOn = await runFireconnect([harness, "on", ...secondFlags], env);
              assert.equal(secondOn.code, 0, secondOn.stderr);
              if (offline) await rename(moved, firstDir);

              const exitArgs = exitMode === "off"
                ? [harness, "off", ...(offline ? secondFlags : firstFlags)]
                : ["uninstall", "--force"];
              if (offline) {
                const backupPath = { factory: droidBackupPath, "pi-roam": piRoamBackupPath, hermes: hermesBackupPath }[harness];
                const files = [configPath, backupPath(defaultDataDir, configPath), backupPath(customDataDir, configPath)];
                const changed = exitMode === "off" ? configPath : backupPath(firstDir, configPath);
                const saved = await readFile(changed, "utf8");
                await writeFile(changed, exitMode === "off" ? saved + "\n" : "{invalid");
                const before = await Promise.all(files.map((file) => readFile(file, "utf8")));
                const blocked = await runFireconnect(exitArgs, env);
                assert.notEqual(blocked.code, 0);
                assert.match(blocked.stdout + blocked.stderr, exitMode === "off" ? /config changed/ : /could not verify/i);
                for (const [i, file] of files.entries()) assert.ok(await readFile(file, "utf8") === before[i]);
                await writeFile(changed, saved);
              }
              const exited = await runFireconnect(exitArgs, env);
              assert.equal(exited.code, 0, exited.stderr);
              assert.equal(await readFile(configPath, "utf8"), original);
              if (harness === "factory") {
                assert.equal(await inspectDroidBackup({ settingsPath: configPath, dataDir: defaultDataDir }), "none");
                assert.equal(await inspectDroidBackup({ settingsPath: configPath, dataDir: customDataDir }), "none");
              } else if (harness === "pi-roam") {
                assert.equal(await inspectPiRoamBackup({ modelsPath: configPath, dataDir: defaultDataDir }), "none");
                assert.equal(await inspectPiRoamBackup({ modelsPath: configPath, dataDir: customDataDir }), "none");
              } else {
                assert.equal(await readFile(hermesEnvPathValue, "utf8"), originalEnv);
                assert.equal(await readFile(hermesPluginInit, "utf8"), userPlugin);
                assert.equal(await pathExists(hermesPluginManifest), false);
                assert.equal(await inspectHermesBackup({ configPath, dataDir: defaultDataDir }), "none");
                assert.equal(await inspectHermesBackup({ configPath, dataDir: customDataDir }), "none");
              }
            });
          });
        }
      }
    }
  });

  it("ranks unusable backups above snapshot-free matching backups in dedupeRestoreJobs", async () => {
    await withTempHome("uninstall-dedupe-unusable-rank-", async (home) => {
      const sharedPath = path.join(home, "shared.json");
      const rawJobs = [
        { dataDir: path.join(home, "matching-dir") },
        { dataDir: path.join(home, "unusable-dir") },
      ];
      const pick = async (ranks) => dedupeRestoreJobs(
        { home },
        home,
        HARNESS.FACTORY,
        rawJobs,
        {
          configTarget: (_ctx, _home, _harnessId, overrides) => ({
            configPath: sharedPath,
            inspect: async () => ranks[overrides.dataDir],
          }),
        },
      );
      assert.deepEqual(
        await pick({ [rawJobs[0].dataDir]: "matching", [rawJobs[1].dataDir]: "unusable" }),
        [rawJobs[1]],
      );
      assert.deepEqual(
        await pick({ [rawJobs[0].dataDir]: "snapshot", [rawJobs[1].dataDir]: "unusable" }),
        [rawJobs[0]],
      );
      assert.deepEqual(
        await pick({ [rawJobs[0].dataDir]: "exact", [rawJobs[1].dataDir]: "unusable" }),
        [rawJobs[0]],
      );
    });
  });

  it("refuses to strip or delete backups when a matching backup masks an unreadable backup", async () => {
    const cases = [
      { harness: "factory", mode: "truncate" },
      { harness: "pi-roam", mode: "truncate" },
      { harness: "hermes", mode: "truncate" },
      ...(IS_WINDOWS || process.getuid?.() === 0 ? [] : [
        { harness: "factory", mode: "chmod" },
        { harness: "pi-roam", mode: "chmod" },
      ]),
    ];
    for (const { harness, mode } of cases) {
      for (const exitMode of ["off", "uninstall"]) {
        await withTempHome(`uninstall-unusable-mask-${harness}-${mode}-${exitMode}-`, async (home) => {
          await withIsolatedProfileEnv(home, async () => {
            const customDataDir = path.join(home, "other");
            const env = { HOME: home, FIREWORKS_API_KEY: "", XDG_CONFIG_HOME: "", HERMES_HOME: "" };
            assert.equal((await runFireconnect(["login", "--api-key", FW_CLAUDE_KEY], env)).code, 0);

            let configPath;
            let backupFile;
            let hermesPluginInit = "";
            const userPlugin = "# keep original plugin\n";
            if (harness === "factory") {
              configPath = droidSettingsPath(home);
              await mkdir(path.dirname(configPath), { recursive: true });
              await writeFile(configPath, '{"model":"initial-model"}\n');
              backupFile = droidBackupPath(droidDataDir(home), configPath);
            } else if (harness === "pi-roam") {
              configPath = piRoamModelsPath(home, "", { env: {} });
              await mkdir(path.dirname(configPath), { recursive: true });
              await writeFile(configPath, '{"providers":{"mine":{"baseUrl":"https://mine.example/v1","api":"openai-completions","models":[]}}}\n');
              backupFile = piRoamBackupPath(piRoamDataDir(home), configPath);
            } else {
              configPath = hermesConfigPath(home);
              await mkdir(path.dirname(configPath), { recursive: true });
              await writeFile(configPath, "model:\n  provider: openrouter\n  default: anthropic/claude-sonnet-4\n");
              const pluginDir = path.join(path.dirname(configPath), "plugins", "model-providers", "fireworks");
              hermesPluginInit = path.join(pluginDir, "__init__.py");
              await mkdir(pluginDir, { recursive: true });
              await writeFile(hermesPluginInit, userPlugin);
              backupFile = hermesBackupPath(hermesDataDir(home), configPath);
            }

            assert.equal((await runFireconnect([harness, "on", "--skip-install-check"], env)).code, 0);
            assert.equal((await runFireconnect([harness, "on", "--skip-install-check", "--data-dir", customDataDir], env)).code, 0);
            const routedConfig = await readFile(configPath, "utf8");
            const routedPlugin = hermesPluginInit ? await readFile(hermesPluginInit, "utf8") : "";

            try {
              if (mode === "chmod") {
                await chmod(backupFile, 0o620);
              } else {
                await writeFile(backupFile, "{", { mode: 0o600 });
              }
              const exitArgs = exitMode === "off" ? [harness, "off"] : ["uninstall", "--force"];
              const exited = await runFireconnect(exitArgs, env);
              assert.notEqual(exited.code, 0, `${harness} ${mode} ${exitMode} must fail instead of masking unusable backup`);
              assert.equal(await readFile(configPath, "utf8"), routedConfig);
              if (hermesPluginInit) {
                assert.equal(await readFile(hermesPluginInit, "utf8"), routedPlugin);
              }
              assert.equal(await pathExists(backupFile), true);
            } finally {
              if (mode === "chmod") {
                await chmod(backupFile, 0o600).catch(() => {});
              }
            }
          });
        });
      }
    }
  });

  it("restores original Hermes plugin and .env while preserving model.provider edit on uninstall and off after switching backup dirs", async () => {
    const userPlugin = "# original user hermes plugin\nUSER_PLUGIN = True\n";
    const initialConfig = [
      "model:",
      "  provider: anthropic",
      "  default: claude-sonnet-4",
      "terminal:",
      "  backend: local",
      "",
    ].join("\n");

    for (const exitMode of ["off", "uninstall"]) {
      await withTempHome(`uninstall-hermes-provider-switch-${exitMode}-`, async (home) => {
        await withIsolatedProfileEnv(home, async () => {
          const configPath = hermesConfigPath(home);
          const envPath = hermesEnvPath(configPath);
          const pluginDir = path.join(path.dirname(configPath), "plugins", "model-providers", "fireworks");
          const pluginInit = path.join(pluginDir, "__init__.py");
          const pluginManifest = path.join(pluginDir, "plugin.yaml");
          const customDataDir = path.join(home, "other");
          await mkdir(pluginDir, { recursive: true });
          await writeFile(configPath, initialConfig);
          await writeFile(pluginInit, userPlugin);

          const env = { HOME: home, FIREWORKS_API_KEY: "", HERMES_HOME: "" };
          assert.equal((await runFireconnect(["login", "--api-key", FW_CLAUDE_KEY], env)).code, 0);
          assert.equal((await runFireconnect(["hermes", "on", "--skip-install-check"], env)).code, 0);

          const switched = (await readFile(configPath, "utf8")).replace(/^  provider: fireworks$/m, "  provider: openrouter");
          await writeFile(configPath, switched);

          const secondOn = await runFireconnect(["hermes", "on", "--skip-install-check", "--data-dir", customDataDir], env);
          assert.equal(secondOn.code, 0, secondOn.stderr);

          const exitArgs = exitMode === "off" ? ["hermes", "off"] : ["uninstall", "--force"];
          const exited = await runFireconnect(exitArgs, env);
          assert.equal(exited.code, 0, exited.stderr);

          assert.equal(await readFile(pluginInit, "utf8"), userPlugin);
          assert.equal(await pathExists(pluginManifest), false);
          assert.equal(await pathExists(envPath), false);
          const parsed = parse(await readFile(configPath, "utf8"));
          assert.equal(parsed.model.provider, "openrouter");
          assert.equal(parsed.providers, undefined);
          assert.equal(parsed.model_aliases, undefined);
          assert.equal(await inspectHermesBackup({ configPath, dataDir: hermesDataDir(home) }), "none");
          assert.equal(await inspectHermesBackup({ configPath, dataDir: customDataDir }), "none");
          if (exitMode === "uninstall") {
            assert.equal(await pathExists(path.join(home, ".nexus")), false);
          } else {
            assert.equal((await readGlobalConfig(home)).harnesses.hermes.customPaths, undefined);
          }
        });
      });
    }
  });

  it("fails closed before writing a replacement existed:false snapshot when config is missing and the original backup is temporarily unreadable", async () => {
    const canChmodUnreadable = !IS_WINDOWS && process.getuid?.() !== 0;
    const failureMode = canChmodUnreadable ? "chmod" : "truncate";
    for (const harness of ["factory", "pi-roam", "hermes"]) {
      for (const exitMode of ["off", "uninstall"]) {
        await withTempHome(`uninstall-missing-unreadable-backup-${harness}-${exitMode}-`, async (home) => {
          await withIsolatedProfileEnv(home, async () => {
            const customDataDir = path.join(home, "other");
            const env = { HOME: home, FIREWORKS_API_KEY: "", XDG_CONFIG_HOME: "", HERMES_HOME: "" };
            assert.equal((await runFireconnect(["login", "--api-key", FW_CLAUDE_KEY], env)).code, 0);

            let configPath;
            let original;
            let defaultDataDir;
            let backupFile;
            let otherBackupFile;
            let hermesEnvPathValue = "";
            let hermesPluginInit = "";
            const originalEnv = "OPENROUTER_API_KEY=sk-or\n";
            const userPlugin = "# keep my original plugin\n";
            if (harness === "factory") {
              configPath = droidSettingsPath(home);
              original = '{\n  // original factory config\n  "model": "initial-model"\n}\n';
              defaultDataDir = droidDataDir(home);
              backupFile = droidBackupPath(defaultDataDir, configPath);
              otherBackupFile = droidBackupPath(customDataDir, configPath);
            } else if (harness === "pi-roam") {
              configPath = piRoamModelsPath(home, "", { env: {} });
              original = '{\n  // original roam config\n  "providers": {\n    "mine": { "baseUrl": "https://mine.example/v1", "api": "openai-completions", "models": [] }\n  }\n}\n';
              defaultDataDir = piRoamDataDir(home);
              backupFile = piRoamBackupPath(defaultDataDir, configPath);
              otherBackupFile = piRoamBackupPath(customDataDir, configPath);
            } else {
              configPath = hermesConfigPath(home);
              original = "model:\n  provider: openrouter\n  default: anthropic/claude-sonnet-4\n";
              defaultDataDir = hermesDataDir(home);
              backupFile = hermesBackupPath(defaultDataDir, configPath);
              otherBackupFile = hermesBackupPath(customDataDir, configPath);
              hermesEnvPathValue = hermesEnvPath(configPath);
              const pluginDir = path.join(path.dirname(configPath), "plugins", "model-providers", "fireworks");
              hermesPluginInit = path.join(pluginDir, "__init__.py");
              await mkdir(pluginDir, { recursive: true });
              await writeFile(hermesEnvPathValue, originalEnv);
              await writeFile(hermesPluginInit, userPlugin);
            }
            await mkdir(path.dirname(configPath), { recursive: true });
            await writeFile(configPath, original);

            const firstOn = await runFireconnect([harness, "on", "--skip-install-check"], env);
            assert.equal(firstOn.code, 0, firstOn.stderr);
            const originalBackupRaw = await readFile(backupFile, "utf8");
            await rm(configPath);

            try {
              if (failureMode === "chmod") {
                await chmod(backupFile, 0o000);
              } else {
                await writeFile(backupFile, "{", { mode: 0o600 });
              }

              const blockedOn = await runFireconnect([harness, "on", "--skip-install-check", "--data-dir", customDataDir], env);
              assert.notEqual(blockedOn.code, 0, `${harness} re-on must fail closed when original backup is unreadable`);
              assert.equal(await pathExists(otherBackupFile), false, `${harness} must not write a replacement existed:false backup`);
              assert.equal(await pathExists(configPath), false, `${harness} must not rewrite missing config on blocked re-on`);
              assert.equal(await pathExists(backupFile), true, `${harness} original backup must remain intact`);
            } finally {
              if (failureMode === "chmod") {
                await chmod(backupFile, 0o600).catch(() => {});
              } else {
                await writeFile(backupFile, originalBackupRaw, { mode: 0o600 }).catch(() => {});
              }
            }

            const exitArgs = exitMode === "off" ? [harness, "off"] : ["uninstall", "--force"];
            const exited = await runFireconnect(exitArgs, env);
            assert.equal(exited.code, 0, exited.stderr);
            assert.equal(await readFile(configPath, "utf8"), original);
            if (harness === "hermes") {
              assert.equal(await readFile(hermesEnvPathValue, "utf8"), originalEnv);
              assert.equal(await readFile(hermesPluginInit, "utf8"), userPlugin);
            }
            assert.equal(await pathExists(backupFile), false);
            if (exitMode === "uninstall") {
              assert.equal(await pathExists(path.join(home, ".nexus")), false);
            }
          });
        });
      }
    }
  });

  itIfSymlinks("carries the original backup when re-enabling through a dangling symlink's target (Factory and Pi Roam)", async () => {
    for (const harness of ["factory", "pi-roam"]) {
      for (const linkStyle of ["absolute", "relative"]) {
        for (const exitMode of ["off", "uninstall"]) {
          await withTempHome(`uninstall-dangling-symlink-${harness}-${linkStyle}-${exitMode}-`, async (home) => {
            await withIsolatedProfileEnv(home, async () => {
              const env = { HOME: home, FIREWORKS_API_KEY: "", XDG_CONFIG_HOME: "" };
              assert.equal((await runFireconnect(["login", "--api-key", FW_CLAUDE_KEY], env)).code, 0);

              const dotfilesDir = path.join(home, "dotfiles");
              await mkdir(dotfilesDir, { recursive: true });
              const defaultConfig = harness === "factory"
                ? droidSettingsPath(home)
                : piRoamModelsPath(home, "", { env: {} });
              const targetFile = path.join(dotfilesDir, harness === "factory" ? "settings.json" : "models.json");
              const original = harness === "factory"
                ? '{\n  // symlinked factory settings\n  "model": "initial-model"\n}\n'
                : '{\n  // symlinked pi-roam models\n  "providers": {\n    "mine": { "baseUrl": "https://mine.example/v1", "api": "openai-completions", "models": [] }\n  }\n}\n';
              const defaultDataDir = harness === "factory" ? droidDataDir(home) : piRoamDataDir(home);

              await writeFile(targetFile, original);
              await mkdir(path.dirname(defaultConfig), { recursive: true });
              const linkTarget = linkStyle === "relative"
                ? path.relative(path.dirname(defaultConfig), targetFile)
                : targetFile;
              await symlink(linkTarget, defaultConfig);

              const firstOn = await runFireconnect([harness, "on", "--skip-install-check"], env);
              assert.equal(firstOn.code, 0, firstOn.stderr);

              await rm(targetFile);
              assert.equal((await lstat(defaultConfig)).isSymbolicLink(), true);
              assert.equal(await pathExists(targetFile), false);

              const secondOn = await runFireconnect([harness, "on", "--skip-install-check", "--config-path", targetFile], env);
              assert.equal(secondOn.code, 0, secondOn.stderr);
              assert.equal(
                harness === "factory"
                  ? await pathExists(droidBackupPath(defaultDataDir, defaultConfig))
                  : await pathExists(piRoamBackupPath(defaultDataDir, defaultConfig)),
                true,
                `${harness} must not delete original symlink backup on target re-on`,
              );

              const exitArgs = exitMode === "off" ? [harness, "off"] : ["uninstall", "--force"];
              const exited = await runFireconnect(exitArgs, env);
              assert.equal(exited.code, 0, exited.stderr);

              assert.equal((await lstat(defaultConfig)).isSymbolicLink(), true);
              assert.equal(await readFile(targetFile, "utf8"), original);
              assert.equal(await readFile(defaultConfig, "utf8"), original);
              if (harness === "factory") {
                assert.equal(await inspectDroidBackup({ settingsPath: defaultConfig, dataDir: defaultDataDir }), "none");
                assert.equal(await inspectDroidBackup({ settingsPath: targetFile, dataDir: defaultDataDir }), "none");
              } else {
                assert.equal(await inspectPiRoamBackup({ modelsPath: defaultConfig, dataDir: defaultDataDir }), "none");
                assert.equal(await inspectPiRoamBackup({ modelsPath: targetFile, dataDir: defaultDataDir }), "none");
              }
              if (exitMode === "uninstall") {
                assert.equal(await pathExists(path.join(home, ".nexus")), false);
              } else {
                assert.equal((await readGlobalConfig(home)).harnesses[harness].customPaths, undefined);
              }
            });
          });
        }
      }
    }
  });

  it("preserves unrelated Hermes .env edits on uninstall and off after carrying a snapshot across a deleted config.yaml", async () => {
    const initialConfig = "model:\n  provider: openrouter\n  default: anthropic/claude-sonnet-4\n";
    const initialEnv = "OPENROUTER_API_KEY=sk-or\n";

    for (const exitMode of ["off", "uninstall"]) {
      await withTempHome(`uninstall-hermes-carry-env-edit-${exitMode}-`, async (home) => {
        await withIsolatedProfileEnv(home, async () => {
          const configPath = hermesConfigPath(home);
          const envPath = hermesEnvPath(configPath);
          const customDataDir = path.join(home, "other");
          await mkdir(path.dirname(configPath), { recursive: true });
          await writeFile(configPath, initialConfig);
          await writeFile(envPath, initialEnv);

          const env = { HOME: home, FIREWORKS_API_KEY: "", HERMES_HOME: "" };
          assert.equal((await runFireconnect(["login", "--api-key", FW_CLAUDE_KEY], env)).code, 0);
          assert.equal((await runFireconnect(["hermes", "on", "--skip-install-check"], env)).code, 0);

          await writeFile(envPath, `${await readFile(envPath, "utf8")}NEW_SETTING=on\n`);
          await rm(configPath);

          const secondOn = await runFireconnect(["hermes", "on", "--skip-install-check", "--data-dir", customDataDir], env);
          assert.equal(secondOn.code, 0, secondOn.stderr);

          const exitArgs = exitMode === "off" ? ["hermes", "off"] : ["uninstall", "--force"];
          const exited = await runFireconnect(exitArgs, env);
          assert.equal(exited.code, 0, exited.stderr);

          assert.equal(await readFile(configPath, "utf8"), initialConfig);
          const finalEnv = await readFile(envPath, "utf8");
          assert.match(finalEnv, /^OPENROUTER_API_KEY=sk-or$/m);
          assert.match(finalEnv, /^NEW_SETTING=on$/m);
          assert.doesNotMatch(finalEnv, /^FIREWORKS_API_KEY=/m);
          assert.equal(await inspectHermesBackup({ configPath, dataDir: hermesDataDir(home) }), "none");
          assert.equal(await inspectHermesBackup({ configPath, dataDir: customDataDir }), "none");
          if (exitMode === "uninstall") {
            assert.equal(await pathExists(path.join(home, ".nexus")), false);
          } else {
            assert.equal((await readGlobalConfig(home)).harnesses.hermes.customPaths, undefined);
          }
        });
      });
    }
  });
});
