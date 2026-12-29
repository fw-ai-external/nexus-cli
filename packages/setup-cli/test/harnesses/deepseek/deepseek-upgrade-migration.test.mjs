import fs from "node:fs";
import {
  chmod,
  mkdtemp,
  readFile,
  mkdir,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { parse, stringify } from "yaml";
import {
  deepseekBackupPath,
  deepseekCredentialsPath,
  deepseekEnvPath,
  deepseekHomePatchPath,
  deepseekNexusProfile,
  deepseekDataDir,
  enableDeepseekFireworks,
  migrateDeepseekFirerouterModel,
  deepseekSettingsPath,
  patchDeepseekFireworksSettings,
  patchDeepseekProfilePatchEntries,
  readDeepseekCredentialsIfExists,
  readDeepseekProviderHeaders,
  readDeepseekProfilePatch,
  readNexusDeepseekKey,
} from "../../../lib/harnesses/deepseek/core.mjs";
import { readGlobalConfig, writeGlobalConfig } from "../../../lib/config/global-config.mjs";
import {
  migrateDeepseekFirerouterOnUpgrade,
  migrateDeepseekProfileOnUpgrade,
} from "../../../lib/harnesses/deepseek/upgrade-migrations.mjs";
import deepseek from "../../../lib/harnesses/deepseek/index.mjs";
import { deepseekPathsFor } from "../../../lib/harness/context.mjs";
import { fireworksInferenceUrl } from "../../../lib/fireworks/residency.mjs";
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
  it("refuses a backup pipe without waiting for a writer", { skip: process.platform === "win32" }, async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-pipe-backup-"));
    const dataDir = deepseekDataDir(home);
    await mkdir(dataDir, { recursive: true });
    assert.equal(spawnSync("mkfifo", [deepseekBackupPath(dataDir, deepseekSettingsPath(home))]).status, 0);
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import { migrateDeepseekProfileOnUpgrade } from "./lib/harnesses/deepseek/upgrade-migrations.mjs";
      await migrateDeepseekProfileOnUpgrade(${JSON.stringify(home)});
    `], { cwd: new URL("../../../", import.meta.url), timeout: 5000, encoding: "utf8" });
    assert.ifError(result.error);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /must be a regular file/);
  });
  it("does not replay a canonical backup when an alias backup targets the same home", { skip: process.platform === "win32" }, async () => {
    const home = await fs.promises.realpath(await mkdtemp(path.join(tmpRoot, "nexus-deepseek-alias-overlap-")));
    const settingsPath = deepseekSettingsPath(home);
    const alias = path.join(home, "alias");
    const aliasPath = path.join(alias, "settings.yaml");
    const dataDir = deepseekDataDir(home);
    const settings = stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" }));
    const envPath = deepseekEnvPath(deepseekCredentialsPath(home, { settingsPath }));
    const env = "FIREWORKS_API_KEY=fw_test_alias_overlap\n";
    const missing = { existed: false, raw: "" };
    const backup = JSON.stringify({ settingsSnapshot: missing, envSnapshot: missing });
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await symlink(path.dirname(settingsPath), alias, "dir");
    await writeGlobalConfig(home, { harnesses: { deepseek: { enabled: true, customPaths: [{ configPath: aliasPath }] } } });
    await writeFile(settingsPath, settings);
    await writeFile(envPath, env);
    const backups = [settingsPath, aliasPath].map((file) => deepseekBackupPath(dataDir, file));
    for (const file of backups) await writeFile(file, backup);
    await assert.rejects(migrateDeepseekProfileOnUpgrade(home), /legacy DeepSeek home reached through an alias/);
    const uninstall = await runFireconnect(["uninstall", "--force"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.notEqual(uninstall.code, 0);
    assert.match(uninstall.stderr, /legacy DeepSeek home reached through an alias/);
    assert.equal(await readFile(settingsPath, "utf8"), settings);
    assert.equal(await readFile(envPath, "utf8"), env);
    for (const file of backups) assert.equal(await readFile(file, "utf8"), backup);
    assert.equal(await readNexusDeepseekKey(settingsPath), "");
  });

  it("does not replay conflicting backups for the same DeepSeek home", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-overlapping-backups-"));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = path.join(home, "alternate-backups");
    const envPath = deepseekEnvPath(deepseekCredentialsPath(home));
    const env = "FIREWORKS_API_KEY=fw_test_current\n";
    const settings = stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" }));
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await writeFile(settingsPath, settings);
    await writeFile(envPath, env);
    for (const dir of [deepseekDataDir(home), dataDir]) {
      await mkdir(dir, { recursive: true });
      await writeFile(deepseekBackupPath(dir, settingsPath), JSON.stringify({
        settingsSnapshot: { existed: false, raw: "" },
        envSnapshot: { existed: false, raw: "" },
      }));
    }
    await writeGlobalConfig(home, { harnesses: { deepseek: { enabled: true, customPaths: [{ configPath: settingsPath, dataDir }] } } });
    await assert.rejects(migrateDeepseekProfileOnUpgrade(home), /Multiple DeepSeek backups target the same shared home/);
    assert.equal(await readFile(envPath, "utf8"), env);
    assert.equal(await readFile(settingsPath, "utf8"), settings);
    assert.equal(await readNexusDeepseekKey(settingsPath), "");
    const profile = deepseekNexusProfile(settingsPath);
    const savedBackup = await readFile(deepseekBackupPath(dataDir, settingsPath), "utf8");
    await unlink(settingsPath);
    await unlink(envPath);
    await enableDeepseekFireworks({
      settingsPath, credentialsPath: deepseekCredentialsPath(home), dataDir: path.join(home, "temporary-setup"),
      effectiveApiKey: "fw_test_overlapping_backup",
    });
    const patch = await readDeepseekProfilePatch(profile.patchPath);
    patch.entries.find(({ id }) => id === "llm-pi-ai").config.providers.fireworks.headers = {
      "x-anthropic-api-key": "sk-ant-test-overlapping",
    };
    await writeFile(profile.patchPath, stringify(patch.entries));
    const result = await removeSavedProviderKeysFromHarnesses(home, ["x-anthropic-api-key"], { includeDisabled: true });
    assert.ok(result.failed.some(({ id }) => id === "deepseek"));
    assert.doesNotMatch(await readFile(profile.patchPath, "utf8"), /sk-ant-test-overlapping/);
    assert.equal(await readFile(deepseekBackupPath(dataDir, settingsPath), "utf8"), savedBackup);
  });

  it("preserves a canonical backup when another record reaches it through an unsafe alias", { skip: process.platform === "win32" }, async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-unsafe-overlap-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const envPath = deepseekEnvPath(deepseekCredentialsPath(home));
    const intermediate = path.join(home, "writable");
    const alias = path.join(intermediate, "alias");
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await mkdir(intermediate);
    await symlink(path.dirname(settingsPath), alias, "dir");
    await chmod(intermediate, 0o777);
    const settings = stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" }));
    const env = "FIREWORKS_API_KEY=fw_test_unsafe_overlap\n";
    const missing = { existed: false, raw: "" };
    const backup = JSON.stringify({ settingsSnapshot: missing, envSnapshot: missing });
    const files = [[settingsPath, settings], [envPath, env], [backupPath, backup]];
    for (const [file, raw] of files) await writeFile(file, raw);
    await writeGlobalConfig(home, { harnesses: { deepseek: { enabled: true, customPaths: [{ configPath: path.join(alias, "settings.yaml") }] } } });
    await assert.rejects(migrateDeepseekProfileOnUpgrade(home), /through an alias/);
    const uninstall = await runFireconnect(["uninstall", "--force"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.notEqual(uninstall.code, 0);
    assert.match(uninstall.stderr, /through an alias/);
    for (const [file, raw] of files) assert.equal(await readFile(file, "utf8"), raw);
    assert.equal(await readNexusDeepseekKey(settingsPath), "");
  });

  it("follows the filesystem target when an alias contains a symlink followed by dot-dot", { skip: process.platform === "win32" }, async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-alias-dot-dot-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const target = path.join(home, "target");
    const child = path.join(target, "child");
    const intermediate = path.join(home, "intermediate");
    const alias = path.join(home, "alias");
    await mkdir(child, { recursive: true });
    await symlink(child, intermediate, "dir");
    await symlink(`${intermediate}/..`, alias, "dir");
    const env = { HOME: home, DSH_HOME: alias, FIREWORKS_API_KEY: "" };
    const key = "fw_test_alias_dot_dot";
    await seedKeychainConfig(home, key);
    const on = await runFireconnect(["deepseek", "on"], env);
    assert.equal(on.code, 0, on.stderr);
    const settingsPath = path.join(target, "settings.yaml");
    assert.deepEqual((await readGlobalConfig(home)).harnesses.deepseek.customPaths, [{ configPath: settingsPath }]);
    assert.equal(await readNexusDeepseekKey(settingsPath), key);
    assert.equal(await readNexusDeepseekKey(path.join(home, "settings.yaml")), "");
  });

  it("retains the backup for ambiguous imported headers or endpoint drift without headers", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-unverified-tracked-"));
    const settingsPath = deepseekSettingsPath(home);
    const patchPath = deepseekHomePatchPath(settingsPath);
    const dataDir = deepseekDataDir(home);
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const missing = { existed: false, raw: "" };
    const backup = JSON.stringify({ settingsSnapshot: missing, profilePatchSnapshots: { [patchPath]: missing } });
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    const settings = patchDeepseekFireworksSettings({}, { modelId: "auto" });
    const imported = patchDeepseekFireworksSettings({}, { modelId: "auto", headers: { "x-openai-api-key": "synthetic-imported-key" } });
    const patch = patchDeepseekProfilePatchEntries([], { modelId: "auto" });
    patch.find(({ id }) => id === "llm-pi-ai").config.providers.fireworks.baseURL = "https://example.invalid/v1";
    for (const [file, raw, error] of [
      [`${settingsPath}.imported`, stringify(imported), /Cannot verify ownership of legacy DeepSeek provider-key headers/],
      [patchPath, stringify(patch), /legacy DeepSeek route with a changed endpoint/],
    ]) {
      await writeFile(settingsPath, stringify(settings));
      await writeFile(file, raw);
      await writeFile(backupPath, backup);
      const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
      assert.notEqual(off.code, 0);
      assert.match(off.stderr, error);
      assert.equal(await readFile(file, "utf8"), raw);
      assert.equal(await readFile(backupPath, "utf8"), backup);
      await unlink(file);
    }
    const archive = structuredClone(settings);
    archive["llm-pi-ai"].providers.fireworks.baseURL = "https://example.invalid/v1";
    const archivePath = `${settingsPath}.imported`;
    const archiveRaw = stringify(archive);
    await writeFile(archivePath, archiveRaw);
    await writeFile(settingsPath, stringify(settings));
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(off.code, 0, off.stderr);
    assert.equal(await readFile(archivePath, "utf8"), archiveRaw);
    await assert.rejects(readFile(backupPath), { code: "ENOENT" });
  });

  it("does not report an unconfirmed copy in an empty ambient or group-writable DeepSeek home", { skip: process.platform === "win32" }, async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-empty-key-sync-"));
    const settingsPath = deepseekSettingsPath(home);
    await chmod(home, 0o770);
    try {
      assert.deepEqual((await syncBakedKeys(home, "fw_test_empty")).unconfirmed, []);
    } finally {
      await chmod(home, 0o700);
    }
    await enableDeepseekFireworks({
      settingsPath, credentialsPath: deepseekCredentialsPath(home), dataDir: deepseekDataDir(home),
      effectiveApiKey: "fw_test_standard",
    });
    await writeGlobalConfig(home, { harnesses: { deepseek: { enabled: true, provider: "fireworks" } } });
    const previous = process.env.DSH_HOME;
    t.after(() => { if (previous === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previous; });
    process.env.DSH_HOME = path.join(home, "unused");
    assert.deepEqual((await syncBakedKeys(home, "fw_test_rotated", { previousKey: "fw_test_standard" })).unconfirmed, []);
    assert.equal(await readNexusDeepseekKey(settingsPath), "fw_test_rotated");
    await mkdir(process.env.DSH_HOME, { recursive: true });
    await writeFile(path.join(process.env.DSH_HOME, ".env"), "FIREWORKS_API_KEY=fw_test_unrelated\n");
    await writeFile(path.join(process.env.DSH_HOME, "settings.yaml"), stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" })));
    assert.ok((await syncBakedKeys(home, "fw_test_rotated_again", { previousKey: "fw_test_rotated" })).unconfirmed.some(({ hint }) => hint === "nexus deepseek on"));
    assert.equal(await readNexusDeepseekKey(settingsPath), "fw_test_rotated_again");
  });

  it("cleans legacy state and uninstalls the default profile after validating the ambient home", { skip: process.platform === "win32" }, async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-unused-ambient-"));
    const settingsPath = deepseekSettingsPath(home);
    const ambient = path.join(home, "ambient");
    const customSettings = path.join(ambient, "settings.yaml");
    const dataDir = deepseekDataDir(home);
    await mkdir(ambient);
    await chmod(ambient, 0o770);
    await enableDeepseekFireworks({
      settingsPath, credentialsPath: deepseekCredentialsPath(home), dataDir,
      effectiveApiKey: "fw_test_default",
    });
    await mkdir(dataDir, { recursive: true });
    await writeFile(customSettings, stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" })));
    const backupPath = deepseekBackupPath(dataDir, customSettings);
    await writeFile(backupPath, JSON.stringify({
      settingsSnapshot: { existed: false, raw: "" },
    }));
    const env = { HOME: home, DSH_HOME: ambient, FIREWORKS_API_KEY: "" };
    if (process.platform === "linux" || process.platform === "darwin") {
      const denied = await runFireconnect(["deepseek", "off"], env);
      assert.notEqual(denied.code, 0);
      assert.match(denied.stderr, /Cannot verify a trusted (?:Linux|macOS) destination/);
      assert.ok(await readFile(customSettings, "utf8"));
      assert.ok(await readFile(backupPath, "utf8"));
      await chmod(ambient, 0o700);
    }
    const off = await runFireconnect(["deepseek", "off"], env);
    assert.equal(off.code, 0, off.stderr);
    await assert.rejects(readFile(customSettings), { code: "ENOENT" });
    const uninstall = await runFireconnect(["uninstall", "--force"], env);
    assert.equal(uninstall.code, 0, uninstall.stderr);
    assert.equal(await readNexusDeepseekKey(settingsPath), "");
  });

  it("reports disconnected in a writable ambient home with no Nexus profile", { skip: process.platform === "win32" }, async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-unused-status-"));
    const ambient = path.join(home, "shared");
    await mkdir(ambient);
    await chmod(ambient, 0o770);
    const status = await runFireconnect(["deepseek", "status", "--json"], { HOME: home, DSH_HOME: ambient, FIREWORKS_API_KEY: "" });
    assert.equal(status.code, 0, status.stderr);
    assert.equal(JSON.parse(status.stdout).provider, null);
  });

  it("preserves verified regional routing during manual legacy migration", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-manual-regional-"));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const credentialsPath = deepseekCredentialsPath(home);
    const settings = patchDeepseekFireworksSettings({}, { modelId: "auto" });
    const provider = settings["llm-pi-ai"].providers.fireworks;
    provider.baseURL = fireworksInferenceUrl(provider.baseURL, "US");
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(settingsPath, stringify(settings));
    await writeFile(deepseekBackupPath(dataDir, settingsPath), JSON.stringify({
      settingsSnapshot: { existed: false, raw: "" },
    }));
    await enableDeepseekFireworks({ settingsPath, credentialsPath, dataDir, effectiveApiKey: "fw_test_regional_manual" });
    assert.equal((await readProfileConfig(home, "llm-pi-ai")).providers.fireworks.baseURL, provider.baseURL);
    await assert.rejects(readFile(settingsPath), { code: "ENOENT" });
    await enableDeepseekFireworks({ settingsPath, credentialsPath, dataDir, effectiveApiKey: "fw_test_regional_manual", residency: "" });
    assert.equal((await readProfileConfig(home, "llm-pi-ai")).providers.fireworks.baseURL, "https://api.fireworks.ai/inference/v1");
  });

  it("reports an unbacked settings file even if another file in that DeepSeek home has a snapshot", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-other-settings-"));
    const settingsPath = deepseekSettingsPath(home);
    const other = path.join(path.dirname(settingsPath), "other.yaml");
    const dataDir = deepseekDataDir(home);
    const backup = deepseekBackupPath(dataDir, settingsPath);
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(backup, JSON.stringify({ settingsSnapshot: { existed: false, raw: "" } }));
    await writeGlobalConfig(home, { harnesses: { deepseek: { enabled: true, customPaths: [{ configPath: other }] } } });
    const raw = stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" }));
    await writeFile(other, raw);
    await writeFile(path.join(path.dirname(settingsPath), ".env"), "FIREWORKS_API_KEY=fw_test_sibling\n");
    await assert.rejects(migrateDeepseekProfileOnUpgrade(home), /a legacy Fireworks route and shared key/);
    assert.equal(await readFile(other, "utf8"), raw);
  });

  it("does not privatize a writable scoped retired-model patch on Linux", { skip: process.platform !== "linux" }, async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-retired-patch-mode-"));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const credentialsPath = deepseekCredentialsPath(home);
    await enableDeepseekFireworks({ settingsPath, credentialsPath, dataDir, effectiveApiKey: "fw_test_retired_model" });
    const { patchPath } = deepseekNexusProfile(settingsPath);
    const entries = parse(await readFile(patchPath, "utf8"));
    entries.find(({ id }) => id === "agent-default-model").config.model = "firerouter";
    const raw = stringify(entries);
    await writeFile(patchPath, raw);
    await chmod(patchPath, 0o666);
    await assert.rejects(migrateDeepseekFirerouterModel({ settingsPath, profileOnly: true }), /profile files must be owned by you and not writable/);
    assert.equal(await readFile(patchPath, "utf8"), raw);
    assert.equal((await stat(patchPath)).mode & 0o777, 0o666);
  });

  it("does not upgrade an unclaimed profile's retired model even with an enabled flag", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-retired-unclaimed-"));
    const settingsPath = deepseekSettingsPath(home);
    await enableDeepseekFireworks({
      settingsPath, credentialsPath: deepseekCredentialsPath(home), dataDir: deepseekDataDir(home),
      effectiveApiKey: "fw_test_retired_unclaimed",
    });
    const { patchPath, ownerPath } = deepseekNexusProfile(settingsPath);
    const entries = parse(await readFile(patchPath, "utf8"));
    entries.find(({ id }) => id === "agent-default-model").config.model = "firerouter";
    const raw = stringify(entries);
    await writeFile(patchPath, raw);
    await unlink(ownerPath);
    await writeGlobalConfig(home, { harnesses: { deepseek: { enabled: true, provider: "fireworks" } } });
    assert.equal(await migrateDeepseekFirerouterOnUpgrade(home), false);
    assert.equal(await readFile(patchPath, "utf8"), raw);
  });

  it("does not move custom endpoint headers into a Fireworks route during retired-model migration", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-retired-custom-endpoint-"));
    const settingsPath = deepseekSettingsPath(home);
    await enableDeepseekFireworks({
      settingsPath, credentialsPath: deepseekCredentialsPath(home), dataDir: deepseekDataDir(home),
      effectiveApiKey: "fw_test_retired_custom_endpoint",
    });
    const { patchPath } = deepseekNexusProfile(settingsPath);
    const entries = parse(await readFile(patchPath, "utf8"));
    const provider = entries.find(({ id }) => id === "llm-pi-ai").config.providers.fireworks;
    provider.baseURL = "https://example.com/v1";
    provider.headers = { "x-openai-api-key": "test-custom-endpoint-key" };
    entries.find(({ id }) => id === "agent-default-model").config.model = "firerouter";
    const raw = stringify(entries);
    await writeFile(patchPath, raw);
    assert.equal(await migrateDeepseekFirerouterModel({ settingsPath, profileOnly: true }), false);
    assert.equal(await readFile(patchPath, "utf8"), raw);
  });

  it("migrates the default legacy backup even when the enabled flag is absent", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-disabled-upgrade-"));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const key = "fw_test_disabled_default";
    const saved = "sk-ant-test-unregistered-deepseek";
    await writeGlobalConfig(home, { anthropicApiKey: saved });
    const missing = { existed: false, raw: "" };
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    const settings = patchDeepseekFireworksSettings({}, { modelId: "auto" });
    const provider = settings["llm-pi-ai"].providers.fireworks;
    const usBaseURL = fireworksInferenceUrl(provider.baseURL, "US");
    assert.notEqual(usBaseURL, provider.baseURL);
    provider.baseURL = usBaseURL;
    await writeFile(settingsPath, stringify(settings));
    const envPath = deepseekEnvPath(deepseekCredentialsPath(home));
    await writeFile(envPath, `FIREWORKS_API_KEY=${key}\n`);
    await writeFile(deepseekBackupPath(dataDir, settingsPath), JSON.stringify({
      settingsSnapshot: missing, envSnapshot: missing,
    }));
    assert.equal(await migrateDeepseekProfileOnUpgrade(home), true);
    assert.equal(await readNexusDeepseekKey(settingsPath), key);
    assert.equal((await readProfileConfig(home, "llm-pi-ai")).providers.fireworks.baseURL, usBaseURL);
    const status = await runFireconnect(["deepseek", "status", "--json"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(status.code, 0, status.stderr);
    assert.equal(JSON.parse(status.stdout).baseUrl, usBaseURL);
    await assert.rejects(readFile(envPath), { code: "ENOENT" });
    assert.deepEqual((await readGlobalConfig(home)).harnesses, {});
    const rotated = "fw_test_default_rotation";
    assert.deepEqual((await syncBakedKeys(home, rotated, { previousKey: key })).unconfirmed, []);
    assert.equal(await readNexusDeepseekKey(settingsPath), rotated);
    assert.equal((await readProfileConfig(home, "llm-pi-ai")).providers.fireworks.headers["x-anthropic-api-key"], saved);
    const unset = await runFireconnect(["auto", "--unset", "anthropic-api-key"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(unset.code, 0, unset.stderr);
    assert.match(unset.stdout, /Removed the saved Anthropic key from DeepSeek Harness/);
    assert.equal((await readProfileConfig(home, "llm-pi-ai")).providers.fireworks.headers, undefined);
  });

  it("retains the legacy route when upgrade would discard a DeepSeek-only provider key", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-legacy-local-provider-key-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const { settingsPath, credentialsPath, dataDir } = deepseekPathsFor({ home });
    const envPath = deepseekEnvPath(credentialsPath);
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const missing = { existed: false, raw: "" };
    const files = [
      [settingsPath, stringify(patchDeepseekFireworksSettings({}, {
        modelId: "auto", headers: { "x-openai-api-key": "test-local-only-provider-key" },
      }))],
      [envPath, "FIREWORKS_API_KEY=fw_test_legacy\n"],
      [backupPath, JSON.stringify({ settingsSnapshot: missing, envSnapshot: missing })],
    ];
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    for (const [file, raw] of files) await writeFile(file, raw);
    await assert.rejects(migrateDeepseekProfileOnUpgrade(home), /would discard a provider key/);
    for (const [file, raw] of files) assert.equal(await readFile(file, "utf8"), raw);
    assert.equal(await readNexusDeepseekKey(settingsPath), "");
  });

  for (const copy of ["saved outside the active provider scope", "in an untracked patch with a settings-only snapshot"]) {
    it(`migrates a legacy provider key with a surviving copy ${copy}`, async (t) => {
      const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-retained-copy-"));
      t.after(() => rm(home, { recursive: true, force: true }));
      const { settingsPath, credentialsPath, dataDir } = deepseekPathsFor({ home });
      const providerKey = "sk-test-legacy-copy";
      const route = { modelId: "auto", headers: { "x-openai-api-key": providerKey } };
      const missing = { existed: false, raw: "" };
      const sibling = path.join(path.dirname(settingsPath), "profiles", "sibling", "cordis.patch.yml");
      const patch = stringify(patchDeepseekProfilePatchEntries([], route));
      await mkdir(path.dirname(sibling), { recursive: true });
      await mkdir(dataDir, { recursive: true });
      if (copy.startsWith("saved")) {
        await writeGlobalConfig(home, { openaiApiKey: providerKey, auto: { providers: ["fireworks"] } });
      } else {
        await writeFile(sibling, patch);
      }
      await writeFile(settingsPath, stringify(patchDeepseekFireworksSettings({}, route)));
      await writeFile(deepseekEnvPath(credentialsPath), "FIREWORKS_API_KEY=fw_test_legacy\n");
      await writeFile(deepseekBackupPath(dataDir, settingsPath), JSON.stringify({ settingsSnapshot: missing, envSnapshot: missing }));
      assert.equal(await migrateDeepseekProfileOnUpgrade(home), true);
      assert.equal(await readNexusDeepseekKey(settingsPath), "fw_test_legacy");
      assert.deepEqual(await readDeepseekProviderHeaders({ settingsPath }), {});
      if (copy.startsWith("saved")) assert.equal((await readGlobalConfig(home)).openaiApiKey, providerKey);
      else assert.equal(await readFile(sibling, "utf8"), patch);
    });
  }

  it("keeps a provider key in a later tracked patch on upgrade and reconnect", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-later-provider-key-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const paths = deepseekPathsFor({ home });
    const { settingsPath, credentialsPath, dataDir } = paths;
    const patchPath = deepseekHomePatchPath(settingsPath);
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const missing = { existed: false, raw: "" };
    const patch = stringify(patchDeepseekProfilePatchEntries([], {
      modelId: "auto", headers: { "x-openai-api-key": "sk-test-later-patch" },
    }));
    const files = [
      [settingsPath, stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" }))],
      [deepseekEnvPath(credentialsPath), "FIREWORKS_API_KEY=fw_test_legacy\n"],
      [patchPath, patch],
      [backupPath, JSON.stringify({
        settingsSnapshot: missing, envSnapshot: missing, profilePatchSnapshots: { [patchPath]: missing },
      })],
    ];
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    for (const [file, raw] of files) await writeFile(file, raw);
    await assert.rejects(migrateDeepseekProfileOnUpgrade(home), /would discard a provider key/);
    await assert.rejects(enableDeepseekFireworks({ ...paths, effectiveApiKey: "fw_test_new" }), /would discard a provider key/);
    for (const [file, raw] of files) assert.equal(await readFile(file, "utf8"), raw);
    assert.equal(await readNexusDeepseekKey(settingsPath), "");
  });

  it("does not open ambient DeepSeek credentials while seeding a test home", async (t) => {
    const root = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-isolated-seed-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const previous = process.env.DSH_HOME;
    const ambient = path.join(root, "ambient");
    const settingsPath = path.join(ambient, "settings.yaml");
    const credentialsPath = deepseekCredentialsPath("", { settingsPath });
    const home = path.join(root, "nexus");
    await mkdir(ambient);
    await mkdir(home);
    await writeFile(credentialsPath, "FIREWORKS_API_KEY: fw_test_ambient\n");
    const originalOpen = fs.promises.open;
    const open = t.mock.method(fs.promises, "open", (...args) => originalOpen(...args));
    syncBuiltinESMExports();
    process.env.DSH_HOME = ambient;
    try {
      await seedKeychainConfig(home, "fw_test_isolated_seed");
      assert.equal(process.env.DSH_HOME, ambient);
      assert.equal(open.mock.calls.some(({ arguments: [file] }) => file === credentialsPath), false);
    } finally {
      if (previous === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = previous;
      open.mock.restore();
      syncBuiltinESMExports();
    }
  });

  it("recovers a legacy key if an interrupted disconnect left a route without its scoped credential", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-interrupted-off-"));
    const settingsPath = deepseekSettingsPath(home);
    const credentialsPath = deepseekCredentialsPath(home);
    const dataDir = deepseekDataDir(home);
    const profile = deepseekNexusProfile(settingsPath);
    await enableDeepseekFireworks({ settingsPath, credentialsPath, dataDir, effectiveApiKey: "fw_test_scoped_before_off" });
    await seedKeychainConfig(home, "fw_test_global_signin");
    const patch = await readFile(profile.patchPath, "utf8");
    await unlink(profile.credentialsPath);
    const log = t.mock.method(console, "log", () => {});
    await deepseek.status({ home, json: true });
    const status = JSON.parse(log.mock.calls[0].arguments[0]);
    assert.equal(status.provider, "fireworks");
    assert.equal(status.hasAuthToken, false);
    assert.equal(status.apiKeyMode, "missing");

    const missing = { existed: false, raw: "" };
    await mkdir(dataDir, { recursive: true });
    await writeFile(settingsPath, stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" })));
    await writeFile(deepseekEnvPath(credentialsPath), "FIREWORKS_API_KEY=fw_test_legacy_recovery\n");
    await writeFile(deepseekBackupPath(dataDir, settingsPath), JSON.stringify({ settingsSnapshot: missing, envSnapshot: missing }));
    assert.equal(await migrateDeepseekProfileOnUpgrade(home), true);
    assert.equal(await readNexusDeepseekKey(settingsPath), "fw_test_legacy_recovery");
    assert.equal(await readFile(profile.patchPath, "utf8"), patch);
    await assert.rejects(readFile(deepseekEnvPath(credentialsPath)), { code: "ENOENT" });
  });

  it("refuses to adopt a writable legacy credential and preserves the backup", { skip: process.platform === "win32" }, async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-writable-legacy-key-"));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const envPath = deepseekEnvPath(deepseekCredentialsPath(home));
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const raw = "FIREWORKS_API_KEY=fw_test_legacy_writable\n";
    const backup = JSON.stringify({ settingsSnapshot: { existed: false, raw: "" }, envSnapshot: { existed: false, raw: "" } });
    await mkdir(path.dirname(settingsPath), { recursive: true, mode: 0o700 });
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    await writeFile(settingsPath, stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" })));
    await writeFile(envPath, raw);
    await chmod(envPath, 0o622);
    await writeFile(backupPath, backup);
    await assert.rejects(migrateDeepseekProfileOnUpgrade(home), /legacy DeepSeek credential store must be owned by you and not writable by other users/);
    assert.equal(await readNexusDeepseekKey(settingsPath), "");
    assert.equal(await readFile(envPath, "utf8"), raw);
    assert.equal(await readFile(backupPath, "utf8"), backup);
  });

  it("rejects merged legacy credentials and scoped provider headers without editing them", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-merged-keys-"));
    const settingsPath = deepseekSettingsPath(home);
    const credentialsPath = deepseekCredentialsPath(home);
    const profile = deepseekNexusProfile(settingsPath);
    const credentials = "version: 1\ndefaults: &defaults {FIREWORKS_API_KEY: fw_test_merged}\nrefs:\n  <<: *defaults\n";
    const patch = "- id: llm-pi-ai\n  config:\n    providers:\n      example: &provider\n        headers: {x-openai-api-key: sk-test-merged}\n      fireworks:\n        <<: *provider\n";
    await mkdir(profile.dir, { recursive: true, mode: 0o700 });
    await writeFile(profile.patchPath, patch, { mode: 0o600 });
    await writeFile(credentialsPath, credentials, { mode: 0o600 });
    await assert.rejects(readDeepseekCredentialsIfExists(credentialsPath), /with YAML merge keys/);
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.notEqual(off.code, 0);
    assert.match(off.stderr, /with YAML merge keys/);
    assert.doesNotMatch(off.stderr, /sk-test-merged|fw_test_merged/);
    assert.equal(await readFile(profile.patchPath, "utf8"), patch);
    assert.equal(await readFile(credentialsPath, "utf8"), credentials);
  });

  it("rejects a backup writable by other users before restoring missing settings", { skip: process.platform === "win32" }, async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-writable-backup-"));
    const settings = deepseekSettingsPath(home);
    const dataDir = path.join(home, "custom-backup");
    const backup = deepseekBackupPath(dataDir, settings);
    const raw = JSON.stringify({ settingsSnapshot: { existed: true, raw: "theme: dark\n" } });
    await mkdir(dataDir);
    await writeFile(backup, raw);
    for (const [writable, mode, message] of [
      [dataDir, 0o777, /Cannot verify a trusted DeepSeek backup directory/],
      [backup, 0o666, /backup must be owned by you and not writable/],
    ]) {
      await chmod(writable, mode);
      const off = await runFireconnect(["deepseek", "off", "--data-dir", dataDir], { HOME: home, FIREWORKS_API_KEY: "" });
      assert.notEqual(off.code, 0);
      assert.match(off.stderr, message);
      await assert.rejects(readFile(settings), { code: "ENOENT" });
      assert.equal(await readFile(backup, "utf8"), raw);
      await chmod(writable, writable === dataDir ? 0o700 : 0o600);
    }
  });

  it("does not use writable live settings or tracked patches to migrate a shared key", { skip: process.platform === "win32" }, async (t) => {
    for (const layer of ["settings", "patch"]) {
      const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-writable-route-"));
      t.after(() => rm(home, { recursive: true, force: true }));
      const { settingsPath, credentialsPath, dataDir } = deepseekPathsFor({ home });
      const envPath = deepseekEnvPath(credentialsPath);
      const file = layer === "settings" ? settingsPath : deepseekHomePatchPath(settingsPath);
      const backupPath = deepseekBackupPath(dataDir, settingsPath);
      const missing = { existed: false, raw: "" };
      const raw = stringify(layer === "settings" ? patchDeepseekFireworksSettings({}, { modelId: "auto" })
        : patchDeepseekProfilePatchEntries([], { modelId: "auto" }));
      const snapshot = JSON.stringify({ envSnapshot: missing, ...(layer === "settings" ? { settingsSnapshot: missing }
        : { profilePatchSnapshots: { [file]: missing } }) });
      const shared = "FIREWORKS_API_KEY=fw_test_shared_later\n";
      await mkdir(path.dirname(file), { recursive: true });
      await mkdir(dataDir, { recursive: true });
      await writeFile(file, raw);
      await chmod(file, 0o666);
      await writeFile(envPath, shared, { mode: 0o600 });
      await writeFile(backupPath, snapshot, { mode: 0o600 });
      await assert.rejects(migrateDeepseekProfileOnUpgrade(home), /Cannot verify a trusted legacy DeepSeek route/);
      assert.equal(await readFile(file, "utf8"), raw);
      assert.equal(await readFile(envPath, "utf8"), shared);
      assert.equal(await readFile(backupPath, "utf8"), snapshot);
      await assert.rejects(readFile(deepseekNexusProfile(settingsPath).credentialsPath), { code: "ENOENT" });
    }
  });

  it("refuses to restore settings through an untrusted Linux ancestor", { skip: process.platform !== "linux" }, async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-recovery-destination-"));
    const parent = path.join(home, "legacy");
    const settingsPath = path.join(parent, "missing", "settings.yaml");
    const dataDir = deepseekDataDir(home);
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const raw = JSON.stringify({ settingsSnapshot: { existed: true, raw: "theme: dark\n" } });
    await mkdir(path.dirname(settingsPath), { recursive: true });
    const live = stringify(patchDeepseekFireworksSettings({ theme: "dark" }, { modelId: "auto" }));
    await writeFile(settingsPath, live);
    await chmod(parent, 0o777);
    await mkdir(dataDir, { recursive: true });
    await writeFile(backupPath, raw);
    const args = ["deepseek", "off", "--config-path", settingsPath];
    const env = { HOME: home, FIREWORKS_API_KEY: "" };
    const denied = await runFireconnect(args, env);
    assert.notEqual(denied.code, 0);
    assert.match(denied.stderr, /Cannot verify a trusted Linux destination/);
    assert.equal(await readFile(settingsPath, "utf8"), live);
    assert.equal(await readFile(backupPath, "utf8"), raw);
    await chmod(parent, 0o700);
    const restored = await runFireconnect(args, env);
    assert.equal(restored.code, 0, restored.stderr);
    assert.equal(await readFile(settingsPath, "utf8"), "theme: dark\n");
    await assert.rejects(readFile(backupPath), { code: "ENOENT" });
  });

  it("refuses to replay a backup whose recorded settings or credentials target differs", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-backup-target-"));
    const settingsPath = deepseekSettingsPath(home);
    const credentialsPath = deepseekCredentialsPath(home);
    const dataDir = deepseekDataDir(home);
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const envPath = deepseekEnvPath(credentialsPath);
    const settings = stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" }));
    const env = "FIREWORKS_API_KEY=fw_test_backup_target\n";
    const missing = { existed: false, raw: "" };
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(settingsPath, settings);
    await writeFile(envPath, env);
    for (const field of ["settingsPath", "credentialsPath"]) {
      const backup = JSON.stringify({
        settingsPath, credentialsPath, [field]: path.join(home, "another-home", path.basename(field)),
        settingsSnapshot: missing, envSnapshot: missing,
      });
      await writeFile(backupPath, backup);
      const error = new RegExp(`backup target does not match its recorded ${field}`);
      await assert.rejects(migrateDeepseekProfileOnUpgrade(home), error);
      const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
      assert.notEqual(off.code, 0);
      assert.match(off.stderr, error);
      assert.equal(await readFile(backupPath, "utf8"), backup);
      assert.equal(await readFile(settingsPath, "utf8"), settings);
      assert.equal(await readFile(envPath, "utf8"), env);
    }
  });

  it("preserves duplicate Fireworks assignments and the backup on disconnect", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-duplicate-env-"));
    const settingsPath = deepseekSettingsPath(home);
    const envPath = deepseekEnvPath(deepseekCredentialsPath(home));
    const dataDir = deepseekDataDir(home);
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const raw = "FIREWORKS_API_KEY=fw_test_legacy\nexport FIREWORKS_API_KEY=fw_test_replacement\n";
    const missing = { existed: false, raw: "" };
    const backup = JSON.stringify({ settingsSnapshot: missing, envSnapshot: missing });
    await mkdir(path.dirname(envPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(settingsPath, stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" })));
    await writeFile(backupPath, backup);
    for (const dotenv of [raw, raw.replaceAll("\n", "\r")]) {
      await writeFile(envPath, dotenv);
      const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
      assert.notEqual(off.code, 0);
      assert.match(off.stderr, /multiple Fireworks assignments/);
      assert.equal(await readFile(envPath, "utf8"), dotenv);
      assert.equal(await readFile(backupPath, "utf8"), backup);
    }
  });

  it("disconnects after all live Fireworks assignments are removed even if the snapshot has duplicates", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-duplicate-snapshot-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const paths = deepseekPathsFor({ home });
    const envPath = deepseekEnvPath(paths.credentialsPath);
    const backupPath = deepseekBackupPath(paths.dataDir, paths.settingsPath);
    const raw = "OTHER=keep\n";
    await mkdir(path.dirname(envPath), { recursive: true });
    await mkdir(paths.dataDir, { recursive: true });
    await writeFile(paths.settingsPath, stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" })));
    await writeFile(envPath, raw);
    await writeFile(backupPath, JSON.stringify({
      settingsSnapshot: { existed: false, raw: "" },
      envSnapshot: { existed: true, raw: raw + "FIREWORKS_API_KEY=fw_test_first\nFIREWORKS_API_KEY=fw_test_second\n" },
    }));
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(off.code, 0, off.stderr);
    assert.equal(await readFile(envPath, "utf8"), raw);
    await assert.rejects(readFile(paths.settingsPath), { code: "ENOENT" });
  });

  it("retains a partial legacy backup if a store without a snapshot still has a key", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-incomplete-backup-"));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const credentialsPath = deepseekCredentialsPath(home);
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const key = "FIREWORKS_API_KEY: fw_test_unverified\n";
    const missing = { existed: false, raw: "" };
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(settingsPath, stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" })));
    await writeFile(credentialsPath, key);
    const backup = JSON.stringify({ settingsSnapshot: missing, envSnapshot: missing });
    await writeFile(backupPath, backup);
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.notEqual(off.code, 0);
    assert.match(off.stderr, /without a snapshot of its store/);
    assert.equal(await readFile(credentialsPath, "utf8"), key);
    assert.equal(await readFile(backupPath, "utf8"), backup);
  });

  it("leaves deleted shared stores with non-Fireworks credentials absent on disconnect and uninstall", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-missing-credential-files-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const credentialsPath = deepseekCredentialsPath(home);
    const envPath = deepseekEnvPath(credentialsPath);
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const env = "EXAMPLE_PROVIDER_TOKEN=test-provider-token\n";
    const credentials = "version: 1\nrefs:\n  EXAMPLE_PROVIDER_TOKEN: test-provider-token\n";
    await mkdir(path.dirname(settingsPath), { recursive: true, mode: 0o700 });
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    const backup = JSON.stringify({
      envSnapshot: { existed: true, raw: env },
      credentialsSnapshot: { existed: true, raw: credentials },
    });
    await writeFile(backupPath, backup);
    for (const args of [["deepseek", "off"], ["uninstall", "--force"]]) {
      const result = await runFireconnect(args, { HOME: home, FIREWORKS_API_KEY: "" });
      assert.notEqual(result.code, 0);
      assert.match(result.stderr, /Did not recreate missing shared DeepSeek credential files/);
      assert.doesNotMatch(result.stderr, /test-provider-token/);
      await assert.rejects(readFile(envPath), { code: "ENOENT" });
      await assert.rejects(readFile(credentialsPath), { code: "ENOENT" });
      assert.equal(await readFile(backupPath, "utf8"), backup);
    }
  });

  it("does not recreate deleted shared credential files during upgrade", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-upgrade-deleted-credentials-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const credentialsPath = deepseekCredentialsPath(home);
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const backup = JSON.stringify({
      envSnapshot: { existed: true, raw: "FIREWORKS_API_KEY=fw_test_deleted_env\n" },
      credentialsSnapshot: { existed: true, raw: "FIREWORKS_API_KEY: fw_test_deleted_store\n" },
    });
    await mkdir(path.dirname(settingsPath), { recursive: true, mode: 0o700 });
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    await writeFile(backupPath, backup);
    await assert.rejects(migrateDeepseekProfileOnUpgrade(home), /Did not recreate missing shared DeepSeek credential files/);
    await assert.rejects(readFile(deepseekEnvPath(credentialsPath)), { code: "ENOENT" });
    await assert.rejects(readFile(credentialsPath), { code: "ENOENT" });
    assert.equal(await readFile(backupPath, "utf8"), backup);
  });

  it("leaves a deleted dotenv file absent even when the snapshot has an empty Fireworks placeholder", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-empty-placeholder-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const { settingsPath, credentialsPath, dataDir } = deepseekPathsFor({ home });
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const raw = 'FIREWORKS_API_KEY="" # unset\nUSER_SETTING=example\n';
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    const backup = JSON.stringify({ envSnapshot: { existed: true, raw } });
    await writeFile(backupPath, backup);
    const result = await runFireconnect(["uninstall", "--force"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /Did not recreate missing shared DeepSeek credential files/);
    await assert.rejects(readFile(deepseekEnvPath(credentialsPath)), { code: "ENOENT" });
    assert.equal(await readFile(backupPath, "utf8"), backup);
  });

  it("does not resurrect deleted shared Fireworks keys on disconnect or uninstall", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-disconnect-deleted-credentials-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const credentialsPath = deepseekCredentialsPath(home);
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const backup = JSON.stringify({
      profilePatchSnapshots: {},
      envSnapshot: { existed: true, raw: "export FIREWORKS_API_KEY='fw_test_deleted_env' # stale\n" },
      credentialsSnapshot: { existed: true, raw: "FIREWORKS_API_KEY: fw_test_deleted_store\n" },
    });
    await mkdir(path.dirname(settingsPath), { recursive: true, mode: 0o700 });
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    await writeFile(backupPath, backup);
    for (const args of [["deepseek", "off"], ["uninstall", "--force"]]) {
      const result = await runFireconnect(args, { HOME: home, FIREWORKS_API_KEY: "" });
      assert.notEqual(result.code, 0);
      assert.match(result.stderr, /Did not recreate missing shared DeepSeek credential files/);
      await assert.rejects(readFile(deepseekEnvPath(credentialsPath)), { code: "ENOENT" });
      await assert.rejects(readFile(credentialsPath), { code: "ENOENT" });
      assert.equal(await readFile(backupPath, "utf8"), backup);
    }
  });

  it("does not remove a user key added after a backup-only legacy setup failed", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-backup-only-"));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const credentialsPath = deepseekCredentialsPath(home);
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const raw = "FIREWORKS_API_KEY: fw_test_user_owned\n";
    const missing = { existed: false, raw: "" };
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(credentialsPath, raw);
    const backup = JSON.stringify({ settingsSnapshot: missing, credentialsSnapshot: missing });
    await writeFile(backupPath, backup);
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.notEqual(off.code, 0);
    assert.match(off.stderr, /backup has no matching legacy route/);
    assert.equal(await readFile(credentialsPath, "utf8"), raw);
    assert.equal(await readFile(backupPath, "utf8"), backup);
  });

  it("warns about untracked sibling provider keys without editing their patch", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-imported-provider-keys-"));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const sibling = process.platform === "win32" ? "sibling" : "sibling\u001b[2J";
    const patch = path.join(path.dirname(settingsPath), "profiles", sibling, "cordis.patch.yml");
    const options = { modelId: "auto", headers: { "x-anthropic-api-key": "sk-ant-test-imported" } };
    const entries = patchDeepseekProfilePatchEntries([], options);
    const first = structuredClone(entries[0]);
    first.id = "first";
    delete first.config.providers.fireworks.headers;
    entries[0].config.providers.fireworks.apiKeyEnv = "EXAMPLE_PROVIDER_TOKEN";
    const raw = stringify([first, ...entries]);
    await mkdir(path.dirname(patch), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(patch, raw);
    await writeFile(settingsPath, stringify(patchDeepseekFireworksSettings({}, options)));
    await writeFile(deepseekBackupPath(dataDir, settingsPath), JSON.stringify({
      settingsSnapshot: { existed: false, raw: "" },
    }));
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(off.code, 0, off.stderr);
    assert.match(off.stderr, /left this unverified patch unchanged; review it and rotate any copied keys/);
    assert.doesNotMatch(off.stderr, /sk-ant-test-imported/);
    assert.doesNotMatch(off.stderr, /\u001b\[2J/);
    assert.equal(await readFile(patch, "utf8"), raw);
    await assert.rejects(readFile(settingsPath), { code: "ENOENT" });
  });

  it("warns without editing untracked sibling patches it cannot inspect for copied provider keys", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-unverifiable-patch-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const { settingsPath, dataDir } = deepseekPathsFor({ home });
    const patch = path.join(path.dirname(settingsPath), "profiles", "sibling", "cordis.patch.yml");
    const syntheticKey = "sk-ant-test-sibling-merge";
    const options = { modelId: "auto", headers: { "x-anthropic-api-key": syntheticKey } };
    const raw = `${stringify(patchDeepseekProfilePatchEntries([], options))}- id: extra\n  config:\n    <<: {}\n`;
    await mkdir(path.dirname(patch), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(patch, raw);
    await writeFile(settingsPath, stringify(patchDeepseekFireworksSettings({}, options)));
    await writeFile(deepseekBackupPath(dataDir, settingsPath), JSON.stringify({
      settingsSnapshot: { existed: false, raw: "" },
    }));

    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(off.code, 0, off.stderr);
    assert.match(off.stderr, /Cannot check .*cordis\.patch\.yml" for copied DeepSeek provider keys/);
    assert.doesNotMatch(off.stderr, new RegExp(syntheticKey));
    assert.equal(await readFile(patch, "utf8"), raw);
  });

  it("leaves replacement shared Fireworks keys untouched when their ownership cannot be verified", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-replaced-keys-"));
    const settingsPath = deepseekSettingsPath(home);
    const credentialsPath = deepseekCredentialsPath(home);
    const envPath = deepseekEnvPath(credentialsPath);
    const dataDir = deepseekDataDir(home);
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const credentials = "FIREWORKS_API_KEY: fw_test_user_replacement\n";
    const env = "FIREWORKS_API_KEY=fw_test_user_replacement\n";
    const settings = stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" }));
    const backup = JSON.stringify({
      settingsSnapshot: { existed: false, raw: "" },
      credentialsSnapshot: { existed: true, raw: "FIREWORKS_API_KEY: fw_test_prior\n" },
      envSnapshot: { existed: true, raw: "FIREWORKS_API_KEY=fw_test_prior\n" },
    });
    await enableDeepseekFireworks({ settingsPath, credentialsPath, dataDir, effectiveApiKey: "fw_test_scoped" });
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    for (const [file, raw] of [[settingsPath, settings], [credentialsPath, credentials], [envPath, env], [backupPath, backup]]) {
      await writeFile(file, raw);
    }
    await assert.rejects(migrateDeepseekProfileOnUpgrade(home), /Cannot verify Nexus owns a replacement Fireworks key/);
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.notEqual(off.code, 0);
    assert.match(off.stderr, /Cannot verify Nexus owns a replacement Fireworks key/);
    assert.equal(await readNexusDeepseekKey(settingsPath), "");
    for (const [file, raw] of [[settingsPath, settings], [credentialsPath, credentials], [envPath, env], [backupPath, backup]]) {
      assert.equal(await readFile(file, "utf8"), raw);
    }
  });

  it("restores a legacy plugin entry that originally had no provider config", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-legacy-plugin-"));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const patchPath = deepseekHomePatchPath(settingsPath);
    const original = [{ id: "llm-pi-ai", name: "@deepseek-ai/dsh-llm-pi-ai", disabled: true }];
    const patched = patchDeepseekProfilePatchEntries(original, { modelId: "auto" });
    assert.equal(patched.filter(({ id }) => id === "llm-pi-ai").length, 1);
    await mkdir(path.dirname(patchPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(patchPath, stringify(patched));
    await writeFile(deepseekBackupPath(dataDir, settingsPath), JSON.stringify({
      profilePatchSnapshots: { [patchPath]: { existed: true, raw: stringify(original) } },
    }));
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(off.code, 0, off.stderr);
    assert.deepEqual((await readDeepseekProfilePatch(patchPath)).entries, original);
  });

  it("checks the recorded backup when a custom DeepSeek home is now the default", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-aliased-upgrade-"));
    const dshHome = path.join(home, "custom");
    const configPath = path.join(dshHome, "settings.yaml");
    const dataDir = path.join(home, "legacy-backups");
    const key = "fw_test_recorded_data_dir";
    const missing = { existed: false, raw: "" };
    await mkdir(dshHome);
    await mkdir(dataDir);
    await writeFile(configPath, stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" })));
    const envPath = path.join(dshHome, ".env");
    await writeFile(envPath, `FIREWORKS_API_KEY=${key}\n`);
    await writeFile(deepseekBackupPath(dataDir, configPath), JSON.stringify({
      settingsSnapshot: missing, envSnapshot: missing,
    }));
    await writeGlobalConfig(home, { harnesses: { deepseek: {
      enabled: true, provider: "fireworks", customPaths: [{ configPath, dataDir }],
    } } });
    process.env.DSH_HOME = dshHome;
    try {
      assert.equal(await migrateDeepseekProfileOnUpgrade(home), true);
      assert.equal(await readNexusDeepseekKey(configPath), key);
      await assert.rejects(readFile(envPath), { code: "ENOENT" });
    } finally {
      delete process.env.DSH_HOME;
    }
  });

});
