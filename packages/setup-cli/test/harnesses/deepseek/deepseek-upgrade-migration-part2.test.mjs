import fs from "node:fs";
import {
  chmod,
  mkdtemp,
  readFile,
  mkdir,
  rm,
  stat,
  symlink,
  truncate,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parse, stringify } from "yaml";
import {
  deepseekBackupPath,
  deepseekCredentialsPath,
  deepseekEnvPath,
  deepseekHomePatchPath,
  deepseekNexusProfile,
  deepseekDataDir,
  enableDeepseekFireworks,
  deepseekSettingsPath,
  patchDeepseekFireworksSettings,
  patchDeepseekProfilePatchEntries,
  upsertEnvAssignment,
  readDeepseekSettingsIfExists,
  readDeepseekProviderHeaders,
  readDeepseekProfilePatch,
  readNexusDeepseekKey,
} from "../../../lib/harnesses/deepseek/core.mjs";
import {
  globalConfigPath,
  readGlobalConfig,
  writeGlobalConfig,
} from "../../../lib/config/global-config.mjs";
import {
  deepseekProfileMigrationFailure,
  migrateDeepseekProfileOnUpgrade,
} from "../../../lib/harnesses/deepseek/upgrade-migrations.mjs";
import deepseek from "../../../lib/harnesses/deepseek/index.mjs";
import { engineOn } from "../../../lib/harness/engine.mjs";
import { deepseekPathsFor } from "../../../lib/harness/context.mjs";
import { removeSavedProviderKeysFromHarnesses, syncBakedKeys } from "../../../lib/keys/sync.mjs";
import { seedKeychainConfig } from "../../helpers.mjs";
import {
  isolateDeepseekTestHome,
  runFireconnect,
  tmpRoot,
  readProfileConfig,
} from "./deepseek-test-helpers.mjs";

isolateDeepseekTestHome();
describe("migrateDeepseekProfileOnUpgrade", () => {
  it("writes setup credentials to the recorded destination if the home alias moves", { skip: process.platform === "win32" }, async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-retargeted-home-"));
    const original = path.join(home, "original");
    const replacement = path.join(home, "replacement");
    const alias = path.join(home, "alias");
    await mkdir(original);
    await mkdir(replacement);
    await symlink(original, alias, "dir");
    const key = "fw_test_recorded_destination";
    await engineOn({
      id: "deepseek",
      paths: deepseekPathsFor,
      resolveOnKey: async () => ({ effectiveKey: key }),
      servedOutsideCatalog: () => true,
      enable: async ({ paths, effectiveKey }) => {
        await unlink(alias);
        await symlink(replacement, alias, "dir");
        return enableDeepseekFireworks({ ...paths, effectiveApiKey: effectiveKey });
      },
    }, { home, configPath: path.join(alias, "settings.yaml"), main: "auto", quiet: true, apiKeyFromFlag: true });
    const configPath = path.join(original, "settings.yaml");
    const canonical = path.join(await fs.promises.realpath(original), "settings.yaml");
    assert.ok((await readGlobalConfig(home)).harnesses.deepseek.customPaths.some((row) =>
      row.configPath === canonical));
    assert.equal(await readNexusDeepseekKey(configPath), key);
    assert.equal(await readNexusDeepseekKey(path.join(replacement, "settings.yaml")), "");
  });

  it("does not authorize rotation into a retargeted legacy home during upgrade", { skip: process.platform === "win32" }, async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-retargeted-upgrade-"));
    const alias = path.join(home, "alias");
    const replacement = path.join(home, "replacement");
    await mkdir(replacement, { mode: 0o700 });
    await symlink(replacement, alias, "dir");
    const configPath = path.join(alias, "settings.yaml");
    const dataDir = deepseekDataDir(home);
    await mkdir(dataDir, { recursive: true });
    const backup = JSON.stringify({ settingsSnapshot: { existed: false, raw: "" } });
    await writeFile(deepseekBackupPath(dataDir, configPath), backup);
    const customPaths = [{ configPath }];
    await writeGlobalConfig(home, { harnesses: { deepseek: { enabled: true, provider: "fireworks", customPaths } } });
    await assert.rejects(migrateDeepseekProfileOnUpgrade(home), /legacy DeepSeek home reached through an alias/);
    assert.deepEqual((await readGlobalConfig(home)).harnesses.deepseek.customPaths, customPaths);
    assert.equal(await readFile(deepseekBackupPath(dataDir, configPath), "utf8"), backup);
  });

  it("uninstalls a scoped key after the ambient DeepSeek home alias is removed", { skip: process.platform === "win32" }, async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-ambient-alias-"));
    const target = path.join(home, "target");
    const alias = path.join(home, "alias");
    await mkdir(target, { mode: 0o700 });
    await symlink(target, alias, "dir");
    await seedKeychainConfig(home, "fw_test_alias_key");
    const env = { HOME: home, FIREWORKS_API_KEY: "" };
    const on = await runFireconnect(["deepseek", "on"], { ...env, DSH_HOME: alias });
    assert.equal(on.code, 0, on.stderr);
    const settingsPath = path.join(target, "settings.yaml");
    assert.equal(await readNexusDeepseekKey(settingsPath), "fw_test_alias_key");
    await unlink(alias);
    const off = await runFireconnect(["uninstall", "--force"], { ...env, DSH_HOME: "" });
    assert.equal(off.code, 0, off.stderr);
    assert.equal(await readNexusDeepseekKey(settingsPath), "");
  });

  it("reports legacy shared credentials in an unbacked linked home during uninstall", { skip: process.platform === "win32" }, async () => {
    const home = await fs.promises.realpath(await mkdtemp(path.join(tmpRoot, "nexus-deepseek-linked-legacy-")));
    const target = path.join(home, "legacy");
    const alias = path.join(home, "alias");
    await mkdir(target);
    await symlink(target, alias, "dir");
    const settingsPath = path.join(target, "settings.yaml");
    const envPath = path.join(target, ".env");
    const settings = stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" }));
    const env = "FIREWORKS_API_KEY=fw_test_linked_legacy\n";
    await writeFile(settingsPath, settings);
    await writeFile(envPath, env);
    const off = await runFireconnect(["uninstall", "--force"], { HOME: home, DSH_HOME: alias, FIREWORKS_API_KEY: "" });
    assert.notEqual(off.code, 0);
    assert.match(off.stderr, /linked DeepSeek home may still contain legacy credentials/);
    assert.equal(await readFile(settingsPath, "utf8"), settings);
    assert.equal(await readFile(envPath, "utf8"), env);
  });

  it("leaves a retargeted alias alone during provider-key unset and uninstall", { skip: process.platform === "win32" }, async () => {
    const home = await fs.promises.realpath(await mkdtemp(path.join(tmpRoot, "nexus-deepseek-retargeted-recovery-")));
    const original = path.join(home, "original");
    const replacement = path.join(home, "replacement");
    const alias = path.join(home, "alias");
    const env = { HOME: home, FIREWORKS_API_KEY: "" };
    const originalPath = path.join(original, "settings.yaml");
    const replacementPath = path.join(replacement, "settings.yaml");
    await mkdir(original, { mode: 0o700 });
    await symlink(original, alias, "dir");
    await seedKeychainConfig(home, "fw_test_original_alias");
    const on = await runFireconnect(["deepseek", "on"], { ...env, DSH_HOME: alias });
    assert.equal(on.code, 0, on.stderr);
    const config = await readGlobalConfig(home);
    config.harnesses.deepseek.customPaths.push({ configPath: path.join(alias, "settings.yaml") });
    await writeGlobalConfig(home, config);
    await enableDeepseekFireworks({
      settingsPath: replacementPath,
      credentialsPath: deepseekCredentialsPath(home, { settingsPath: replacementPath }),
      dataDir: path.join(home, "independent-backups"),
      effectiveApiKey: "fw_test_replacement_alias",
      headers: { "x-anthropic-api-key": "test-replacement-provider-key" },
    });
    const { patchPath } = deepseekNexusProfile(replacementPath);
    const replacementPatch = await readFile(patchPath, "utf8");
    assert.match(replacementPatch, /test-replacement-provider-key/);
    await unlink(alias);
    await symlink(replacement, alias, "dir");
    const unset = await removeSavedProviderKeysFromHarnesses(home, ["x-anthropic-api-key"], { includeDisabled: true });
    assert.deepEqual(unset.failed, []);
    assert.equal(await readFile(patchPath, "utf8"), replacementPatch);
    const off = await runFireconnect(["uninstall", "--force"], env);
    assert.equal(off.code, 0, off.stderr);
    assert.equal(await readNexusDeepseekKey(originalPath), "");
    assert.equal(await readNexusDeepseekKey(replacementPath), "fw_test_replacement_alias");
    assert.equal(await readFile(patchPath, "utf8"), replacementPatch);
  });

  it("cleans a claimed unregistered ambient Nexus profile during unset and uninstall", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-unregistered-uninstall-"));
    const otherHome = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-other-install-"));
    t.after(() => Promise.all([home, otherHome].map((dir) => rm(dir, { recursive: true, force: true }))));
    const settingsPath = deepseekSettingsPath(otherHome);
    await enableDeepseekFireworks({
      installationHome: home,
      settingsPath, credentialsPath: deepseekCredentialsPath(otherHome), dataDir: deepseekDataDir(otherHome),
      effectiveApiKey: "fw_test_unregistered_uninstall",
      headers: { "x-anthropic-api-key": "test-unregistered-provider-key" },
    });
    const { patchPath } = deepseekNexusProfile(settingsPath);
    const patch = await readFile(patchPath, "utf8");
    assert.match(patch, /test-unregistered-provider-key/);
    const ambient = path.dirname(settingsPath);
    process.env.DSH_HOME = ambient;
    try {
      const unset = await removeSavedProviderKeysFromHarnesses(home, ["x-anthropic-api-key"], { includeDisabled: true });
      assert.deepEqual(unset.failed, []);
      assert.doesNotMatch(await readFile(patchPath, "utf8"), /test-unregistered-provider-key/);
    } finally {
      delete process.env.DSH_HOME;
    }
    const uninstall = await runFireconnect(["uninstall", "--force"], { HOME: home, DSH_HOME: ambient, FIREWORKS_API_KEY: "" });
    assert.equal(uninstall.code, 0, uninstall.stderr);
    assert.equal(await readNexusDeepseekKey(settingsPath), "");
    await assert.rejects(readFile(patchPath), { code: "ENOENT" });
  });

  it("does not unset or uninstall a different installation's ambient DeepSeek profile", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-uninstall-local-"));
    const otherHome = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-uninstall-foreign-"));
    t.after(() => Promise.all([home, otherHome].map((dir) => rm(dir, { recursive: true, force: true }))));
    const settingsPath = deepseekSettingsPath(otherHome);
    const key = "fw_test_other_installation";
    await seedKeychainConfig(home, key);
    await enableDeepseekFireworks({
      installationHome: otherHome,
      settingsPath, credentialsPath: deepseekCredentialsPath(otherHome), dataDir: deepseekDataDir(otherHome),
      effectiveApiKey: key,
      headers: { "x-anthropic-api-key": "test-other-installation-provider-key" },
    });
    const { patchPath } = deepseekNexusProfile(settingsPath);
    const patch = await readFile(patchPath, "utf8");
    const ambient = path.dirname(settingsPath);
    process.env.DSH_HOME = ambient;
    try {
      const unset = await removeSavedProviderKeysFromHarnesses(home, ["x-anthropic-api-key"], { includeDisabled: true });
      assert.deepEqual(unset.failed, []);
      assert.equal(await readFile(patchPath, "utf8"), patch);
    } finally {
      delete process.env.DSH_HOME;
    }
    const off = await runFireconnect(["uninstall", "--force"], { HOME: home, DSH_HOME: ambient });
    assert.equal(off.code, 0, off.stderr);
    assert.equal(await readFile(patchPath, "utf8"), patch);
    assert.equal(await readNexusDeepseekKey(settingsPath), key);
  });

  it("migrates and rotates both the default and unrecorded ambient homes", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-two-home-upgrade-"));
    const defaultPath = deepseekSettingsPath(home);
    const ambientHome = path.join(home, "ambient");
    const ambientPath = path.join(ambientHome, "settings.yaml");
    const dataDir = deepseekDataDir(home);
    const missing = { existed: false, raw: "" };
    await mkdir(dataDir, { recursive: true });
    for (const [settingsPath, key] of [[defaultPath, "fw_test_default"], [ambientPath, "fw_test_ambient"]]) {
      await mkdir(path.dirname(settingsPath), { recursive: true });
      await writeFile(settingsPath, stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" })));
      await writeFile(path.join(path.dirname(settingsPath), ".env"), `FIREWORKS_API_KEY=${key}\n`);
      await writeFile(deepseekBackupPath(dataDir, settingsPath), JSON.stringify({
        settingsSnapshot: missing, envSnapshot: missing,
      }));
    }
    process.env.DSH_HOME = ambientHome;
    try {
      assert.equal(await migrateDeepseekProfileOnUpgrade(home), true);
      for (const [settingsPath, key] of [[defaultPath, "fw_test_default"], [ambientPath, "fw_test_ambient"]]) {
        assert.equal(await readNexusDeepseekKey(settingsPath), key);
        await assert.rejects(readFile(path.join(path.dirname(settingsPath), ".env")), { code: "ENOENT" });
      }
      delete process.env.DSH_HOME;
      assert.deepEqual((await readGlobalConfig(home)).harnesses.deepseek.customPaths, [{ configPath: ambientPath }]);
      const rotation = await syncBakedKeys(home, "fw_test_rotated", { previousKey: "" });
      assert.deepEqual(rotation.unconfirmed, []);
      assert.equal(await readNexusDeepseekKey(defaultPath), "fw_test_rotated");
      assert.equal(await readNexusDeepseekKey(ambientPath), "fw_test_rotated");
      const uninstall = await runFireconnect(["uninstall", "--force"], { HOME: home, FIREWORKS_API_KEY: "" });
      assert.equal(uninstall.code, 0, uninstall.stderr);
      assert.equal(await readNexusDeepseekKey(ambientPath), "");
    } finally {
      delete process.env.DSH_HOME;
    }
  });

  it("migrates a recoverable custom profile even when the default has no stored key", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-partial-upgrade-"));
    const configPath = path.join(home, "custom", "settings.yaml");
    const defaultPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const settings = stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" }));
    const missing = { existed: false, raw: "" };
    await mkdir(dataDir, { recursive: true });
    for (const file of [defaultPath, configPath]) {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, settings);
      await writeFile(deepseekBackupPath(dataDir, file), JSON.stringify({
        settingsSnapshot: missing, envSnapshot: missing,
      }));
    }
    const key = "fw_test_recoverable_custom";
    await writeFile(path.join(path.dirname(configPath), ".env"), `FIREWORKS_API_KEY=${key}\n`);
    await writeGlobalConfig(home, { harnesses: { deepseek: {
      enabled: true, provider: "fireworks", customPaths: [{ configPath }],
    } } });
    await assert.rejects(migrateDeepseekProfileOnUpgrade(home), (error) => {
      assert.match(error.message, /No Fireworks API key found/);
      const note = deepseekProfileMigrationFailure(error);
      assert.ok(note.includes(defaultPath));
      assert.ok(note.includes(dataDir));
      assert.ok(!note.includes(configPath));
      return true;
    });
    assert.equal(await readFile(defaultPath, "utf8"), settings);
    assert.equal(await readNexusDeepseekKey(configPath), key);
    await assert.rejects(readFile(configPath), { code: "ENOENT" });
  });

  it("records an ambient destination before a partial migration writes its scoped key", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-ambient-partial-"));
    const ambient = path.join(home, "ambient");
    const settingsPath = path.join(ambient, "settings.yaml");
    const patchPath = deepseekHomePatchPath(settingsPath);
    const dataDir = deepseekDataDir(home);
    const missing = { existed: false, raw: "" };
    const key = "fw_test_partially_migrated";
    await mkdir(ambient, { mode: 0o700 });
    await mkdir(dataDir, { recursive: true });
    await writeFile(settingsPath, stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" })));
    await writeFile(path.join(ambient, ".env"), `FIREWORKS_API_KEY=${key}\n`);
    const patch = patchDeepseekProfilePatchEntries([], { modelId: "auto" });
    await writeFile(patchPath, stringify([...patch, structuredClone(patch[0])]));
    await writeFile(deepseekBackupPath(dataDir, settingsPath), JSON.stringify({
      envSnapshot: missing, settingsSnapshot: missing, profilePatchSnapshots: { [patchPath]: missing },
    }));
    process.env.DSH_HOME = ambient;
    try {
      await assert.rejects(migrateDeepseekProfileOnUpgrade(home), /duplicate legacy DeepSeek Fireworks routes/);
    } finally {
      delete process.env.DSH_HOME;
    }
    assert.equal(await readNexusDeepseekKey(settingsPath), key);
    assert.deepEqual((await readGlobalConfig(home)).harnesses.deepseek.customPaths, [{ configPath: settingsPath }]);
    await syncBakedKeys(home, "fw_test_rotate_partial");
    assert.equal(await readNexusDeepseekKey(settingsPath), "fw_test_rotate_partial");
  });

  it("preserves legacy cleanup evidence when the shared stores disagree", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-disagreeing-keys-"));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const credentialsPath = deepseekCredentialsPath(home);
    const envPath = deepseekEnvPath(credentialsPath);
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const settings = stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" }));
    const credentials = "FIREWORKS_API_KEY: fw_test_current_store\n";
    const env = "OTHER=user-value\nFIREWORKS_API_KEY=fw_test_unattributed\n";
    const missing = { existed: false, raw: "" };
    const backup = JSON.stringify({ settingsSnapshot: missing, credentialsSnapshot: missing, envSnapshot: missing });
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeGlobalConfig(home, { harnesses: { deepseek: { enabled: true, provider: "fireworks" } } });
    for (const [file, raw] of [[settingsPath, settings], [credentialsPath, credentials], [envPath, env], [backupPath, backup]]) {
      await writeFile(file, raw);
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      await assert.rejects(migrateDeepseekProfileOnUpgrade(home), /Cannot verify Nexus owns the differing Fireworks key/);
      assert.equal(await readNexusDeepseekKey(settingsPath), "");
      for (const [file, raw] of [[settingsPath, settings], [credentialsPath, credentials], [envPath, env], [backupPath, backup]]) {
        assert.equal(await readFile(file, "utf8"), raw);
      }
    }
    const remainingEnv = "OTHER=user-value\n";
    await writeFile(envPath, remainingEnv);
    assert.equal(await migrateDeepseekProfileOnUpgrade(home), true);
    for (const file of [settingsPath, credentialsPath, backupPath]) {
      await assert.rejects(readFile(file), { code: "ENOENT" });
    }
    assert.equal(await readFile(envPath, "utf8"), remainingEnv);
    assert.equal(await readNexusDeepseekKey(settingsPath), "fw_test_current_store");
  });

  it("restores original credential bytes after a same-key legacy rewrite", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-same-key-bytes-"));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const credentialsPath = deepseekCredentialsPath(home);
    const envPath = deepseekEnvPath(credentialsPath);
    const key = "fw_test_same_key";
    const originalCredentials = `# flat credentials\nFIREWORKS_API_KEY: ${key}\n`;
    const originalEnv = `# existing entry\nexport FIREWORKS_API_KEY="${key}"\n`;
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(credentialsPath, stringify({ version: 1, refs: { FIREWORKS_API_KEY: key } }, { lineWidth: 0 }));
    await writeFile(envPath, upsertEnvAssignment(originalEnv, "FIREWORKS_API_KEY", key));
    await writeFile(deepseekBackupPath(dataDir, settingsPath), JSON.stringify({
      credentialsSnapshot: { existed: true, raw: originalCredentials },
      envSnapshot: { existed: true, raw: originalEnv },
    }));
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(off.code, 0, off.stderr);
    assert.equal(await readFile(credentialsPath, "utf8"), originalCredentials);
    assert.equal(await readFile(envPath, "utf8"), originalEnv);
  });

  it("restores untouched legacy Nexus rewrites byte-for-byte", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-original-bytes-"));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const credentialsPath = deepseekCredentialsPath(home);
    const envPath = deepseekEnvPath(credentialsPath);
    const patchPath = deepseekHomePatchPath(settingsPath);
    const settings = "# settings comment\ntheme: dark\n";
    const credentials = "# credentials comment\nOTHER: user-key\n";
    const env = "# environment comment\n\nOTHER=user-key\n";
    const patch = "# patch comment\n- id: agent-default-model\n  config: { provider: original, model: example-model }\n- id: theme\n  config: { mode: dark }\n";
    const options = { modelId: "auto" };
    const key = "fw_test_original_bytes";
    const snapshot = (raw) => ({ existed: true, raw });
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(settingsPath, stringify(patchDeepseekFireworksSettings({ theme: "dark" }, options), { lineWidth: 0 }));
    await writeFile(credentialsPath, stringify({ version: 1, refs: { OTHER: "user-key", FIREWORKS_API_KEY: key } }, { lineWidth: 0 }));
    await writeFile(envPath, upsertEnvAssignment(env, "FIREWORKS_API_KEY", key));
    await writeFile(patchPath, stringify(patchDeepseekProfilePatchEntries(parse(patch), options), { lineWidth: 0 }));
    await writeFile(deepseekBackupPath(dataDir, settingsPath), JSON.stringify({
      settingsSnapshot: snapshot(settings), credentialsSnapshot: snapshot(credentials),
      envSnapshot: snapshot(env), profilePatchSnapshots: { [patchPath]: snapshot(patch) },
    }));
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(off.code, 0, off.stderr);
    for (const [file, raw] of [[settingsPath, settings], [credentialsPath, credentials], [envPath, env], [patchPath, patch]]) {
      assert.equal(await readFile(file, "utf8"), raw);
    }
  });

  it("restores an empty legacy patch provider map alongside plugin overrides", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-empty-patch-providers-"));
    const settingsPath = deepseekSettingsPath(home);
    const patchPath = deepseekHomePatchPath(settingsPath);
    const dataDir = deepseekDataDir(home);
    await mkdir(path.dirname(patchPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    for (const config of ["{ providers: {} }", "{}"]) {
      const original = `# plugin override\n- id: llm-pi-ai\n  disabled: true\n  config: ${config}\n`;
      await writeFile(patchPath, stringify(patchDeepseekProfilePatchEntries(parse(original), { modelId: "auto" }), { lineWidth: 0 }));
      await writeFile(deepseekBackupPath(dataDir, settingsPath), JSON.stringify({
        profilePatchSnapshots: { [patchPath]: { existed: true, raw: original } },
      }));
      const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
      assert.equal(off.code, 0, off.stderr);
      assert.equal(await readFile(patchPath, "utf8"), original);
    }
  });

  it("restores original legacy providers by plugin instance without dropping live settings", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-original-plugin-instances-"));
    const settingsPath = deepseekSettingsPath(home);
    const patchPath = deepseekHomePatchPath(settingsPath);
    const dataDir = deepseekDataDir(home);
    const original = ["first", "second"].map((id) => ({
      id,
      name: "@deepseek-ai/dsh-llm-pi-ai",
      config: { providers: { fireworks: { apiKeyEnv: `CUSTOM_${id.toUpperCase()}` } } },
    }));
    const live = patchDeepseekProfilePatchEntries(original, { modelId: "auto" });
    live[0].config.userSetting = "keep";
    await mkdir(path.dirname(patchPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(patchPath, stringify(live));
    const backup = deepseekBackupPath(dataDir, settingsPath);
    await writeFile(backup, JSON.stringify({
      profilePatchSnapshots: { [patchPath]: { existed: true, raw: stringify(original) } },
    }));
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(off.code, 0, off.stderr);
    assert.deepEqual(parse(await readFile(patchPath, "utf8")), [
      { ...original[0], config: { ...original[0].config, userSetting: "keep" } },
      original[1],
    ]);
    await assert.rejects(readFile(backup), { code: "ENOENT" });
  });

  it("does not delete, restore, or overwrite unrelated patch instances during legacy cleanup", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-unrelated-patch-instances-"));
    const settingsPath = deepseekSettingsPath(home);
    const patchPath = deepseekHomePatchPath(settingsPath);
    const dataDir = deepseekDataDir(home);
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const original = ["first", "edited", "removed"].map((id) => ({
      id,
      name: "@deepseek-ai/dsh-llm-pi-ai",
      config: { providers: { fireworks: { apiKeyEnv: "CUSTOM_FIREWORKS_KEY" } } },
    }));
    const live = patchDeepseekProfilePatchEntries(original.slice(0, 2), { modelId: "auto" });
    live[1].config.providers.fireworks.baseURL = "https://example.invalid/edited";
    const added = structuredClone(live[1]);
    added.id = "added";
    added.config.providers.fireworks.apiKeyEnv = "FIREWORKS_API_KEY";
    live.push(added);
    await mkdir(path.dirname(patchPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    const backup = JSON.stringify({
      profilePatchSnapshots: { [patchPath]: { existed: true, raw: stringify(original) } },
    });
    await writeFile(backupPath, backup);
    live[1].config.providers.fireworks.headers = { "x-openai-api-key": "test-retained-provider-key" };
    await writeFile(patchPath, stringify(live));
    const off = () => runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    const refused = await off();
    assert.notEqual(refused.code, 0);
    assert.match(refused.stderr, /Cannot verify ownership of legacy DeepSeek provider-key headers/);
    assert.equal(await readFile(backupPath, "utf8"), backup);
    assert.equal(await readFile(patchPath, "utf8"), stringify(live));
    delete live[1].config.providers.fireworks.headers;
    await writeFile(patchPath, stringify(live));
    const cleaned = await off();
    assert.equal(cleaned.code, 0, cleaned.stderr);
    assert.deepEqual(parse(await readFile(patchPath, "utf8")), [original[0], live[1], added]);
    await assert.rejects(readFile(backupPath), { code: "ENOENT" });
  });

  it("retains a legacy snapshot when a reordered plugin lost its original Fireworks provider", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-reordered-legacy-patch-"));
    const settingsPath = deepseekSettingsPath(home);
    const patchPath = deepseekHomePatchPath(settingsPath);
    const dataDir = deepseekDataDir(home);
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const prior = ["first", "second"].map((id) => ({
      id,
      name: "@deepseek-ai/dsh-llm-pi-ai",
      config: { providers: { fireworks: { apiKeyEnv: `CUSTOM_${id.toUpperCase()}` } } },
    }));
    const raw = stringify(patchDeepseekProfilePatchEntries([prior[1], prior[0]], { modelId: "auto" }));
    const backup = JSON.stringify({ profilePatchSnapshots: { [patchPath]: { existed: true, raw: stringify(prior) } } });
    await mkdir(path.dirname(patchPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(patchPath, raw);
    await writeFile(backupPath, backup);
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.notEqual(off.code, 0);
    assert.match(off.stderr, /legacy DeepSeek Fireworks route in a different plugin instance/);
    assert.equal(await readFile(patchPath, "utf8"), raw);
    assert.equal(await readFile(backupPath, "utf8"), backup);
  });

  it("preserves unrelated bare-CR dotenv assignments during legacy cleanup", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-cr-dotenv-"));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const envPath = path.join(path.dirname(settingsPath), ".env");
    const missing = { existed: false, raw: "" };
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(settingsPath, stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" })));
    await writeFile(envPath, "FIREWORKS_API_KEY=fw_bare_cr_fixture\rKEEP=one\rKEEP_TOO=two");
    await writeFile(deepseekBackupPath(dataDir, settingsPath), JSON.stringify({
      settingsSnapshot: missing, envSnapshot: missing,
    }));
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(off.code, 0, off.stderr);
    assert.equal(await readFile(envPath, "utf8"), "KEEP=one\rKEEP_TOO=two");
  });

  for (const variation of ["duplicate", "alias", "plain"]) {
    it(`preserves legacy patch recovery data for a ${variation} provider row`, async () => {
      const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-patch-recovery-"));
      const settingsPath = deepseekSettingsPath(home);
      const patchPath = deepseekHomePatchPath(settingsPath);
      const dataDir = deepseekDataDir(home);
      const backupPath = deepseekBackupPath(dataDir, settingsPath);
      const original = [{ id: "llm-pi-ai", config: { providers: null, keep: true } }];
      const patched = patchDeepseekProfilePatchEntries(original, { modelId: "auto" });
      const [row] = patched;
      const raw = variation === "duplicate" ? stringify([...patched, row], { aliasDuplicateObjects: false })
        : variation === "alias" ? stringify([{ id: "theme", config: { saved: row } }, ...patched])
          : stringify(patched);
      await mkdir(path.dirname(patchPath), { recursive: true });
      await mkdir(dataDir, { recursive: true });
      const backup = JSON.stringify({ profilePatchSnapshots: { [patchPath]: { existed: true, raw: stringify(original) } } });
      await writeFile(backupPath, backup);
      await writeFile(patchPath, raw);
      const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
      if (variation === "plain") {
        assert.equal(off.code, 0, off.stderr);
        assert.deepEqual(parse(await readFile(patchPath, "utf8")), original);
        await assert.rejects(readFile(backupPath), { code: "ENOENT" });
      } else {
        assert.notEqual(off.code, 0);
        assert.match(off.stderr, variation === "duplicate" ? /duplicate legacy DeepSeek Fireworks routes/ : /Expand YAML aliases/);
        assert.equal(await readFile(patchPath, "utf8"), raw);
        assert.equal(await readFile(backupPath, "utf8"), backup);
      }
    });
  }

  it("retains the legacy patch and snapshot when duplicate default-model IDs prevent recovery", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-duplicate-default-"));
    const settingsPath = deepseekSettingsPath(home);
    const patchPath = deepseekHomePatchPath(settingsPath);
    const dataDir = deepseekDataDir(home);
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const original = [{ id: "agent-default-model", config: { provider: "other", model: "user-model" } }];
    const patched = patchDeepseekProfilePatchEntries(original, { modelId: "auto" });
    const raw = stringify([...patched, original[0]]);
    const backup = JSON.stringify({ profilePatchSnapshots: { [patchPath]: { existed: true, raw: stringify(original) } } });
    await mkdir(path.dirname(patchPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(backupPath, backup);
    await writeFile(patchPath, raw);
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.notEqual(off.code, 0);
    assert.match(off.stderr, /duplicate legacy DeepSeek default-model entries/);
    assert.equal(await readFile(patchPath, "utf8"), raw);
    assert.equal(await readFile(backupPath, "utf8"), backup);
  });

  it("retains patch-only recovery snapshots when settings or the import archive has saved provider keys", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-patch-only-headers-"));
    const settingsPath = deepseekSettingsPath(home);
    const patchPath = deepseekHomePatchPath(settingsPath);
    const dataDir = deepseekDataDir(home);
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const backup = JSON.stringify({ profilePatchSnapshots: { [patchPath]: { existed: false, raw: "" } } });
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(backupPath, backup);
    const raw = stringify(patchDeepseekFireworksSettings({}, {
      modelId: "auto", headers: { "x-openai-api-key": "test-retained-shared-settings-key" },
    }));
    for (const file of [settingsPath, `${settingsPath}.imported`]) {
      await writeFile(file, raw);
      const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
      assert.notEqual(off.code, 0);
      assert.match(off.stderr, /Cannot verify ownership of legacy DeepSeek provider-key headers/);
      assert.equal(await readFile(file, "utf8"), raw);
      assert.equal(await readFile(backupPath, "utf8"), backup);
      await unlink(file);
    }
  });

  it("reports a live Fireworks default without consuming a patch-only backup", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-patch-only-settings-route-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const settingsPath = deepseekSettingsPath(home);
    const patchPath = deepseekHomePatchPath(settingsPath);
    const dataDir = deepseekDataDir(home);
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const backup = JSON.stringify({ profilePatchSnapshots: { [patchPath]: { existed: false, raw: "" } } });
    const raw = stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" }));
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(backupPath, backup);
    await writeFile(settingsPath, raw);
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.notEqual(off.code, 0);
    assert.match(off.stderr, /Cannot verify a legacy DeepSeek Fireworks default model/);
    assert.equal(await readFile(settingsPath, "utf8"), raw);
    assert.equal(await readFile(backupPath, "utf8"), backup);
  });

  it("restores an original empty legacy provider map byte-for-byte", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-empty-providers-"));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const original = "# intentional empty map\nllm-pi-ai:\n  providers: {}\n";
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(settingsPath, stringify(patchDeepseekFireworksSettings(parse(original), { modelId: "auto" }), { lineWidth: 0 }));
    await writeFile(deepseekBackupPath(dataDir, settingsPath), JSON.stringify({
      settingsSnapshot: { existed: true, raw: original },
    }));
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(off.code, 0, off.stderr);
    assert.equal(await readFile(settingsPath, "utf8"), original);
  });

  it("restores an original empty legacy plugin section byte-for-byte", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-empty-plugin-"));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const original = "# intentional empty section\nllm-pi-ai: {}\n";
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(settingsPath, stringify(patchDeepseekFireworksSettings(parse(original), { modelId: "auto" }), { lineWidth: 0 }));
    await writeFile(deepseekBackupPath(dataDir, settingsPath), JSON.stringify({
      settingsSnapshot: { existed: true, raw: original },
    }));
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(off.code, 0, off.stderr);
    assert.equal(await readFile(settingsPath, "utf8"), original);
  });

  it("retains a legacy backup when the shared profiles directory cannot be listed", {
    skip: process.platform === "win32" || process.getuid?.() === 0,
  }, async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-unreadable-profiles-"));
    const settingsPath = deepseekSettingsPath(home);
    const profilesDir = path.join(path.dirname(settingsPath), "profiles");
    const patchPath = path.join(profilesDir, "sibling", "cordis.patch.yml");
    const dataDir = deepseekDataDir(home);
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const patch = stringify(patchDeepseekProfilePatchEntries([], { modelId: "auto" }));
    const backup = JSON.stringify({ profilePatchSnapshots: { [patchPath]: { existed: false, raw: "" } } });
    await mkdir(path.dirname(patchPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(patchPath, patch);
    await writeFile(backupPath, backup);
    await chmod(profilesDir, 0o300);
    try {
      await assert.rejects(migrateDeepseekProfileOnUpgrade(home), /EACCES/);
      const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
      assert.notEqual(off.code, 0);
      assert.match(off.stderr, /EACCES/);
      assert.equal(await readFile(backupPath, "utf8"), backup);
      assert.equal(await readFile(patchPath, "utf8"), patch);
    } finally {
      await chmod(profilesDir, 0o700);
    }
    const retry = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(retry.code, 0, retry.stderr);
    await assert.rejects(readFile(patchPath), { code: "ENOENT" });
  });

  it("retains patch snapshots when a tracked patch is missing or its profile is no longer a directory", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-patch-backup-"));
    const settingsPath = deepseekSettingsPath(home);
    const dir = path.join(path.dirname(settingsPath), "profiles", "sibling");
    const patchPath = path.join(dir, "cordis.patch.yml");
    const dataDir = deepseekDataDir(home);
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const original = "# My prior settings\n[]\n";
    const backup = JSON.stringify({ profilePatchSnapshots: { [patchPath]: { existed: true, raw: original } } });
    await mkdir(dataDir, { recursive: true });
    await mkdir(dir, { recursive: true });
    await writeFile(backupPath, backup);
    const env = { HOME: home, FIREWORKS_API_KEY: "" };
    for (const change of [
      async () => {},
      () => rm(dir, { recursive: true }),
      () => writeFile(dir, "not a directory"),
    ]) {
      await change();
      const off = await runFireconnect(["deepseek", "off"], env);
      assert.notEqual(off.code, 0);
      assert.match(off.stderr, /Cannot safely (reach|restore) backed-up DeepSeek patch/);
      assert.equal(await readFile(backupPath, "utf8"), backup);
    }
    await unlink(dir);
    if (process.platform !== "win32") {
      const other = path.join(home, "other");
      await mkdir(other);
      const otherPatch = path.join(other, path.basename(patchPath));
      await writeFile(otherPatch, "[]\n");
      await symlink(other, dir);
      await assert.rejects(migrateDeepseekProfileOnUpgrade(home), /Cannot safely reach backed-up DeepSeek patch/);
      assert.equal(await readFile(otherPatch, "utf8"), "[]\n");
      assert.equal(await readFile(backupPath, "utf8"), backup);
      await unlink(dir);
    }
    await mkdir(dir);
    await writeFile(patchPath, original);
    const retry = await runFireconnect(["deepseek", "off"], env);
    assert.equal(retry.code, 0, retry.stderr);
    assert.equal(await readFile(patchPath, "utf8"), original);
    await assert.rejects(readFile(backupPath), { code: "ENOENT" });
  });

  it("refuses oversized legacy credential files without modifying them or their backup", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-large-legacy-"));
    const settingsPath = deepseekSettingsPath(home);
    const credentialsPath = deepseekCredentialsPath(home);
    const dataDir = deepseekDataDir(home);
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const backup = JSON.stringify({ credentialsSnapshot: { existed: false, raw: "" } });
    await mkdir(dataDir, { recursive: true });
    await mkdir(path.dirname(credentialsPath), { recursive: true });
    await writeFile(backupPath, backup);
    await writeFile(credentialsPath, "");
    const size = 16 * 1024 * 1024 + 1;
    await truncate(credentialsPath, size);
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.notEqual(off.code, 0);
    assert.match(off.stderr, /DeepSeek configuration exceeds the 16 MiB limit/);
    assert.equal((await stat(credentialsPath)).size, size);
    assert.equal(await readFile(backupPath, "utf8"), backup);
  });

  it("disconnects without parsing a legacy patch that on backed up but did not modify", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-invalid-patch-"));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const env = { HOME: home, FIREWORKS_API_KEY: "" };
    await seedKeychainConfig(home, "fw_test_key_12345");
    const on = await runFireconnect(["deepseek", "on"], env);
    assert.equal(on.code, 0, on.stderr);
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const patchPath = deepseekHomePatchPath(settingsPath);
    const raw = "- id: [invalid\n";
    await writeFile(patchPath, raw);
    await mkdir(dataDir, { recursive: true });
    await writeFile(backupPath, JSON.stringify({
      nexusProfile: true,
      profilePatchSnapshots: { [patchPath]: { existed: true, raw } },
    }));
    const off = await runFireconnect(["deepseek", "off"], env);
    assert.equal(off.code, 0, off.stderr);
    assert.equal(await readFile(patchPath, "utf8"), raw);
    assert.equal(await readNexusDeepseekKey(settingsPath), "");
  });

  it("moves a legacy profile's routing and key without rewriting unrelated user state", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-upgrade-"));
    const settingsPath = deepseekSettingsPath(home);
    const profile = deepseekNexusProfile(settingsPath);
    const dataDir = deepseekDataDir(home);
    const credentialsPath = deepseekCredentialsPath(home);
    const envPath = deepseekEnvPath(credentialsPath);
    const homePatch = deepseekHomePatchPath(settingsPath);
    const oldKey = "fw_test_old_key";
    const original = [{ id: "agent-default-model", config: { provider: "example", model: "example-model" } }];
    const unrelated = { id: "theme", config: { mode: "dark" } };
    const options = { modelId: "glm-fast-latest", headers: {
      "x-example": "keep", "x-anthropic-api-key": "sk-ant-test-old", "x-openai-api-key": "sk-test-old",
    } };
    const siblingPath = path.join(path.dirname(settingsPath), "profiles", "nexus", "cordis.patch.yml");
    const untracked = path.join(path.dirname(settingsPath), "profiles", "untracked");
    await mkdir(path.dirname(siblingPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await mkdir(untracked, { recursive: true });
    await writeFile(path.join(untracked, "cordis.yml"), "[]\n");
    const untrackedPatch = stringify(patchDeepseekProfilePatchEntries([], { ...options, modelId: "firerouter" }));
    await writeFile(path.join(untracked, "cordis.patch.yml"), untrackedPatch);
    await writeFile(path.join(path.dirname(siblingPath), "cordis.yml"), "[]\n");
    const customSource = "- id: theme\n  config: { mode: !!js dark }\n";
    await writeFile(homePatch, customSource + stringify(patchDeepseekProfilePatchEntries([], options)));
    const legacySibling = patchDeepseekProfilePatchEntries(original, options);
    legacySibling.find(({ id }) => id === "agent-default-model").config.otherSetting = "keep";
    await writeFile(siblingPath, stringify(legacySibling));
    await writeFile(settingsPath, stringify(patchDeepseekFireworksSettings({ theme: "dark" }, options)));
    await writeFile(credentialsPath, stringify({
      version: 1,
      refs: { FIREWORKS_API_KEY: oldKey, OTHER: "keep" },
      records: { example: { kind: "token", value: "example-value" } },
    }));
    await writeFile(envPath, `# configured by user\nOTHER=keep\nFIREWORKS_API_KEY=${oldKey}\n`);
    await writeFile(deepseekBackupPath(dataDir, settingsPath), JSON.stringify({
      settingsSnapshot: { existed: false, raw: "" },
      credentialsSnapshot: { existed: false, raw: "" },
      envSnapshot: { existed: false, raw: "" },
      profilePatchSnapshots: {
        [homePatch]: { existed: true, raw: customSource },
        [siblingPath]: { existed: true, raw: stringify(original) },
      },
    }));
    const savedAnthropic = "sk-ant-test-saved-migration";
    await writeGlobalConfig(home, {
      anthropicApiKey: savedAnthropic,
      harnesses: { deepseek: { enabled: true, provider: "fireworks" } },
    });

    assert.deepEqual(await readDeepseekProviderHeaders({ settingsPath, dataDir }), {});
    await unlink(path.join(path.dirname(siblingPath), "cordis.yml"));
    assert.equal(await migrateDeepseekProfileOnUpgrade(home), true);
    await assert.rejects(migrateDeepseekProfileOnUpgrade(home), /saved provider keys/);
    assert.equal(await readNexusDeepseekKey(settingsPath), oldKey);
    assert.equal((await readProfileConfig(home, "agent-default-model")).model, options.modelId);
    assert.deepEqual((await readProfileConfig(home, "llm-pi-ai")).providers.fireworks.headers, {
      "x-example": "keep",
      "x-anthropic-api-key": savedAnthropic,
    });
    assert.deepEqual((await readDeepseekProfilePatch(homePatch)).entries, [unrelated]);
    assert.match(await readFile(homePatch, "utf8"), /!!js dark/);
    assert.deepEqual((await readDeepseekProfilePatch(siblingPath)).entries,
      [{ ...original[0], config: { ...original[0].config, otherSetting: "keep" } }]);
    assert.equal(await readFile(path.join(untracked, "cordis.patch.yml"), "utf8"), untrackedPatch);
    assert.deepEqual((await readDeepseekSettingsIfExists(settingsPath)).settings, { theme: "dark" });
    assert.equal(await readFile(envPath, "utf8"), "# configured by user\nOTHER=keep\n");
    const shared = await readFile(credentialsPath, "utf8");
    assert.doesNotMatch(shared, /FIREWORKS_API_KEY/);
    assert.match(shared, /OTHER: keep/);
    assert.match(shared, /records:/);

    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.notEqual(off.code, 0);
    assert.match(off.stderr, /saved provider keys/);
    assert.equal(await readFile(path.join(untracked, "cordis.patch.yml"), "utf8"), untrackedPatch);
    assert.equal(await readFile(credentialsPath, "utf8"), shared);
    await assert.rejects(readFile(profile.credentialsPath), { code: "ENOENT" });
  });

  it("does not infer ownership from the enabled flag and legacy-looking entries alone", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-unowned-"));
    const settingsPath = deepseekSettingsPath(home);
    const profile = deepseekNexusProfile(settingsPath);
    const credentialsPath = deepseekCredentialsPath(home);
    const envPath = deepseekEnvPath(credentialsPath);
    const legacyOptions = { modelId: "firerouter" };
    const files = [
      [settingsPath, stringify(patchDeepseekFireworksSettings({}, legacyOptions))],
      [deepseekHomePatchPath(settingsPath), stringify(patchDeepseekProfilePatchEntries([], legacyOptions))],
      [envPath, "FIREWORKS_API_KEY=fw_test_user_owned\n"],
      [credentialsPath, "FIREWORKS_API_KEY: fw_test_user_owned\n"],
    ];
    await mkdir(path.dirname(settingsPath), { recursive: true });
    for (const [file, raw] of files) await writeFile(file, raw);
    await writeGlobalConfig(home, { harnesses: { deepseek: { enabled: true, provider: "fireworks" } } });
    await assert.rejects(migrateDeepseekProfileOnUpgrade(home), (error) => {
      assert.match(error.message, /legacy Fireworks route and shared key but no Nexus snapshot/);
      assert.match(deepseekProfileMigrationFailure(error), /remove stale keys and rotate them/);
      return true;
    });
    await unlink(globalConfigPath(home));
    for (const args of [["deepseek", "off"], ["uninstall", "--force"]]) {
      const result = await runFireconnect(args, { HOME: home, FIREWORKS_API_KEY: "" });
      assert.notEqual(result.code, 0);
      assert.match(result.stderr, /legacy Fireworks route and shared key but no Nexus snapshot/);
      for (const [file, raw] of files) assert.equal(await readFile(file, "utf8"), raw);
    }
    await assert.rejects(readFile(profile.credentialsPath), { code: "ENOENT" });
  });

  it("warns on setup when a legacy shared key remains without an ownership snapshot", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-shared-key-on-"));
    const settingsPath = deepseekSettingsPath(home);
    const envPath = deepseekEnvPath(deepseekCredentialsPath(home));
    const settings = stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" }));
    const env = "FIREWORKS_API_KEY=fw_test_shared_on\n";
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await writeFile(settingsPath, settings);
    await writeFile(envPath, env);
    await seedKeychainConfig(home, "fw_test_scoped_on");
    const on = await runFireconnect(["deepseek", "on"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(on.code, 0, on.stderr);
    assert.match(on.stderr, /legacy Fireworks route and shared key but no Nexus snapshot/);
    assert.match(on.stderr, /rotate affected keys/);
    assert.doesNotMatch(on.stderr, /fw_test_shared_on/);
    assert.equal(await readFile(settingsPath, "utf8"), settings);
    assert.equal(await readFile(envPath, "utf8"), env);
    assert.equal(await readNexusDeepseekKey(settingsPath), "fw_test_scoped_on");
  });

  it("reports a shared key referenced only by a custom endpoint without touching either file", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-custom-shared-key-"));
    const settingsPath = deepseekSettingsPath(home);
    const patchPath = deepseekHomePatchPath(settingsPath);
    const envPath = deepseekEnvPath(deepseekCredentialsPath(home));
    const entries = patchDeepseekProfilePatchEntries([], { modelId: "auto" });
    entries.find(({ id }) => id === "llm-pi-ai").config.providers.fireworks.baseURL = "https://example.com/v1";
    const patch = stringify(entries);
    const env = "FIREWORKS_API_KEY=fw_test_custom_shared\n";
    await mkdir(path.dirname(patchPath), { recursive: true });
    await writeFile(patchPath, patch);
    await writeFile(envPath, env);
    await assert.rejects(migrateDeepseekProfileOnUpgrade(home), /custom Fireworks route and shared key/);
    for (const args of [["deepseek", "off"], ["uninstall", "--force"]]) {
      const result = await runFireconnect(args, { HOME: home, FIREWORKS_API_KEY: "" });
      assert.notEqual(result.code, 0);
      assert.match(result.stderr, /custom Fireworks route and shared key/);
      assert.equal(await readFile(patchPath, "utf8"), patch);
      assert.equal(await readFile(envPath, "utf8"), env);
    }
  });

  for (const kind of ["linked profiles", "shared provider headers", "sibling provider headers"]) it(`refuses legacy disconnect without a backup for ${kind}`, {
    skip: kind === "linked profiles" && process.platform === "win32",
  }, async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-unverified-"));
    const settingsPath = deepseekSettingsPath(home);
    const sharedHome = path.dirname(settingsPath);
    await mkdir(sharedHome, { recursive: true });
    let file;
    let raw;
    if (kind === "linked profiles") {
      const profiles = path.join(home, "other-profiles");
      const sibling = path.join(profiles, "other");
      await mkdir(sibling, { recursive: true });
      await writeFile(path.join(sibling, "cordis.patch.yml"), stringify(patchDeepseekProfilePatchEntries([], { modelId: "auto" })));
      await symlink(profiles, path.join(sharedHome, "profiles"), "dir");
      file = deepseekEnvPath(deepseekCredentialsPath(home));
      raw = "FIREWORKS_API_KEY=fw_test_legacy\n";
    } else if (kind === "shared provider headers") {
      file = settingsPath;
      raw = stringify(patchDeepseekFireworksSettings({}, { modelId: "auto", headers: { "X-Openai-Api-Key": "test-key" } }));
    } else {
      file = path.join(sharedHome, "profiles", "sibling", "cordis.patch.yml");
      await mkdir(path.dirname(file), { recursive: true });
      raw = stringify(patchDeepseekProfilePatchEntries([], { modelId: "auto", headers: { "X-Openai-Api-Key": "test-key" } }));
    }
    await writeFile(file, raw);
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.notEqual(off.code, 0);
    assert.match(off.stderr, kind === "linked profiles" ? /linked profiles directory/ : /saved provider keys/);
    assert.equal(await readFile(file, "utf8"), raw);
  });

  it("does not report a successful disconnect when shared legacy credentials cannot be parsed", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-unreadable-legacy-"));
    const settings = deepseekSettingsPath(home);
    const credentials = deepseekCredentialsPath(home);
    const raw = "FIREWORKS_API_KEY: [synthetic-malformed-key\n";
    await mkdir(path.dirname(settings), { recursive: true });
    await writeFile(settings, stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" })));
    await writeFile(credentials, raw);
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.notEqual(off.code, 0);
    assert.match(off.stderr, /shared configuration or credentials Nexus cannot safely read/);
    assert.match(off.stderr, /rotate the affected keys/);
    assert.doesNotMatch(off.stderr, /synthetic-malformed-key/);
    assert.equal(await readFile(credentials, "utf8"), raw);
  });

  it("keeps the backup when the legacy default remains after its provider was removed", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-default-only-"));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const original = "agent-default-model: { provider: deepseek, model: deepseek-chat }\n";
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const patchPath = deepseekHomePatchPath(settingsPath);
    const raw = stringify({ "agent-default-model": { provider: "fireworks", model: "auto" } });
    const backup = JSON.stringify({
      settingsSnapshot: { existed: true, raw: original },
      profilePatchSnapshots: { [patchPath]: { existed: false, raw: "" } },
    });
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(settingsPath, raw);
    await writeFile(patchPath, stringify(patchDeepseekProfilePatchEntries([], { modelId: "auto" })));
    await writeFile(backupPath, backup);
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.notEqual(off.code, 0);
    assert.match(off.stderr, /Cannot verify a legacy DeepSeek Fireworks default model/);
    assert.equal(await readFile(settingsPath, "utf8"), raw);
    assert.equal(await readFile(backupPath, "utf8"), backup);
    await assert.rejects(readFile(patchPath), { code: "ENOENT" });
  });

  it("keeps the backup when a tracked patch loses its provider but retains a Fireworks default", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-patch-default-only-"));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const patchPath = deepseekHomePatchPath(settingsPath);
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const raw = stringify([{ id: "agent-default-model", config: { provider: "fireworks", model: "auto" } }]);
    const backup = JSON.stringify({
      profilePatchSnapshots: { [patchPath]: { existed: true, raw: "[]\n" } },
    });
    await mkdir(path.dirname(patchPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(patchPath, raw);
    await writeFile(backupPath, backup);
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.notEqual(off.code, 0);
    assert.match(off.stderr, /Cannot verify a legacy DeepSeek Fireworks default model/);
    assert.equal(await readFile(patchPath, "utf8"), raw);
    assert.equal(await readFile(backupPath, "utf8"), backup);
  });

  it("restores saved null plugin settings byte-for-byte", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-null-settings-"));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const original = "# explicitly unset\nllm-pi-ai: null\nagent-default-model: null\n";
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(settingsPath, stringify(patchDeepseekFireworksSettings(parse(original), { modelId: "auto" }), { lineWidth: 0 }));
    await writeFile(backupPath, JSON.stringify({ settingsSnapshot: { existed: true, raw: original } }));
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(off.code, 0, off.stderr);
    assert.equal(await readFile(settingsPath, "utf8"), original);
    await assert.rejects(readFile(backupPath), { code: "ENOENT" });
  });

  it("restores saved false plugin settings without discarding unrelated edits", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-scalar-settings-"));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const original = "llm-pi-ai: false\nagent-default-model: false\n";
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    const patched = patchDeepseekFireworksSettings(parse(original), { modelId: "auto" });
    await writeFile(settingsPath, stringify({ ...patched, theme: "dark" }));
    await writeFile(backupPath, JSON.stringify({ settingsSnapshot: { existed: true, raw: original } }));
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(off.code, 0, off.stderr);
    assert.deepEqual(parse(await readFile(settingsPath, "utf8")), { ...parse(original), theme: "dark" });
    await assert.rejects(readFile(backupPath), { code: "ENOENT" });
  });

  it("restores a null providers mapping from the legacy snapshot", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-null-providers-"));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const original = "# No configured providers\nllm-pi-ai: { providers: null }\n";
    await mkdir(path.dirname(settingsPath), { recursive: true, mode: 0o700 });
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    await writeFile(settingsPath, stringify(patchDeepseekFireworksSettings(parse(original), { modelId: "auto" }), { lineWidth: 0 }));
    await writeFile(backupPath, JSON.stringify({ settingsSnapshot: { existed: true, raw: original } }));
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(off.code, 0, off.stderr);
    assert.equal(await readFile(settingsPath, "utf8"), original);
    await assert.rejects(readFile(backupPath), { code: "ENOENT" });
  });

  for (const layer of ["settings", "patch"]) it(`restores false providers in a legacy ${layer} with other options`, async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-false-providers-"));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const file = layer === "settings" ? settingsPath : deepseekHomePatchPath(settingsPath);
    const config = { providers: false, keep: true };
    const original = layer === "settings" ? { "llm-pi-ai": config } : [{ id: "llm-pi-ai", config }];
    const patched = layer === "settings"
      ? patchDeepseekFireworksSettings(original, { modelId: "auto" })
      : patchDeepseekProfilePatchEntries(original, { modelId: "auto" });
    const snapshot = { existed: true, raw: stringify(original) };
    const backup = layer === "settings" ? { settingsSnapshot: snapshot } : { profilePatchSnapshots: { [file]: snapshot } };
    await mkdir(path.dirname(file), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(file, stringify(patched));
    await writeFile(deepseekBackupPath(dataDir, settingsPath), JSON.stringify(backup));
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(off.code, 0, off.stderr);
    assert.deepEqual(parse(await readFile(file, "utf8")), original);
    await assert.rejects(readFile(deepseekBackupPath(dataDir, settingsPath)), { code: "ENOENT" });
  });

  it("retains the original default when the legacy provider did not change", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-default-only-"));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const settings = patchDeepseekFireworksSettings({}, { modelId: "auto" });
    const provider = settings["llm-pi-ai"].providers.fireworks;
    const current = stringify(settings);
    settings["llm-pi-ai"].providers.fireworks = Object.fromEntries(Object.entries(provider).reverse());
    settings["agent-default-model"] = { provider: "example", model: "example-model" };
    const backup = JSON.stringify({ settingsSnapshot: { existed: true, raw: stringify(settings) } });
    await mkdir(path.dirname(settingsPath), { recursive: true, mode: 0o700 });
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    await writeFile(settingsPath, current);
    await writeFile(backupPath, backup);
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.notEqual(off.code, 0);
    assert.match(off.stderr, /Cannot verify a legacy DeepSeek Fireworks default model/);
    assert.equal(await readFile(settingsPath, "utf8"), current);
    assert.equal(await readFile(backupPath, "utf8"), backup);
  });

  it("retains legacy settings and the backup when removing a route would break a YAML alias", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-settings-anchor-"));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const settings = patchDeepseekFireworksSettings({}, { modelId: "auto" });
    const raw = stringify({ ...settings, other: settings["llm-pi-ai"].providers });
    const backup = JSON.stringify({ settingsSnapshot: { existed: false, raw: "" } });
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(settingsPath, raw);
    await writeFile(backupPath, backup);
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.notEqual(off.code, 0);
    assert.match(off.stderr, /malformed YAML|Expand YAML aliases/);
    assert.equal(await readFile(settingsPath, "utf8"), raw);
    assert.equal(await readFile(backupPath, "utf8"), backup);
  });

});
