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
import { before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { parse, stringify } from "yaml";
import {
  deepseekBackupPath,
  deepseekCredentialsPath,
  deepseekEffectiveFireworksState,
  deepseekEnvPath,
  deepseekNexusProfile,
  deepseekDataDir,
  disableDeepseekFireworks,
  enableDeepseekFireworks,
  migrateDeepseekProfile,
  deepseekSettingsPath,
  patchDeepseekFireworksSettings,
  patchDeepseekProfilePatchEntries,
  readDeepseekProviderHeaders,
  readDeepseekProfilePatch,
  readNexusDeepseekKey,
  refreshDeepseekGatewayKey,
  resolveDeepseekLaunchHome,
} from "../../../lib/harnesses/deepseek/core.mjs";
import {
  globalConfigPath,
  readGlobalConfig,
  writeGlobalConfig,
} from "../../../lib/config/global-config.mjs";
import {
  migrateDeepseekFirerouterOnUpgrade,
  migrateDeepseekProfileOnUpgrade,
} from "../../../lib/harnesses/deepseek/upgrade-migrations.mjs";
import deepseek from "../../../lib/harnesses/deepseek/index.mjs";
import { listHarnessIdsToRestore } from "../../../lib/harness/registry.mjs";
import { deepseekPathsFor } from "../../../lib/harness/context.mjs";
import { syncBakedKeys } from "../../../lib/keys/sync.mjs";
import { seedKeychainConfig } from "../../helpers.mjs";
import { isolateDeepseekTestHome, runFireconnect, tmpRoot } from "./deepseek-test-helpers.mjs";

isolateDeepseekTestHome();
describe("deepseek harness integration", () => {
  it("reports a second disconnect as unchanged when user profile files remain", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-repeat-off-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const paths = deepseekPathsFor({ home });
    await enableDeepseekFireworks({ ...paths, effectiveApiKey: "fw_test_repeat_off" });
    const root = path.join(deepseekNexusProfile(paths.settingsPath).dir, "cordis.yml");
    await writeFile(root, "[]\n", { mode: 0o600 });
    assert.equal(await disableDeepseekFireworks(paths), "restored");
    assert.equal(await disableDeepseekFireworks(paths), "unchanged");
    assert.equal(await readFile(root, "utf8"), "[]\n");
  });

  it("keeps the default DeepSeek home enabled when disconnecting an ambient home", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-ambient-off-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const env = { HOME: home };
    const ambient = { ...env, DSH_HOME: path.join(home, "ambient") };
    await seedKeychainConfig(home, "fw_test_ambient_off");
    for (const selected of [env, ambient]) {
      const on = await runFireconnect(["deepseek", "on"], selected);
      assert.equal(on.code, 0, on.stderr);
    }
    const off = await runFireconnect(["deepseek", "off"], ambient);
    assert.equal(off.code, 0, off.stderr);
    assert.equal((await readGlobalConfig(home)).harnesses.deepseek.enabled, true);
    assert.equal(await readNexusDeepseekKey(deepseekSettingsPath(home)), "fw_test_ambient_off");
  });

  it("still migrates the ambient DeepSeek profile after disconnecting the standard home", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-standard-off-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const standard = path.join(home, ".dsh", "settings.yaml");
    const ambientDir = path.join(home, "ambient");
    const ambient = path.join(ambientDir, "settings.yaml");
    const env = { HOME: home, DSH_HOME: ambientDir };
    const key = "fw_test_standard_off";
    await seedKeychainConfig(home, key);
    for (const args of [["deepseek", "on", "--config-path", standard], ["deepseek", "on"]]) {
      const on = await runFireconnect(args, env);
      assert.equal(on.code, 0, on.stderr);
    }
    const off = await runFireconnect(["deepseek", "off", "--config-path", standard], env);
    assert.equal(off.code, 0, off.stderr);
    assert.equal((await readGlobalConfig(home)).harnesses.deepseek.enabled, true);
    const { patchPath } = deepseekNexusProfile(ambient);
    const entries = parse(await readFile(patchPath, "utf8"));
    entries.find(({ id }) => id === "agent-default-model").config.model = "firerouter";
    await writeFile(patchPath, stringify(entries));
    const previous = process.env.DSH_HOME;
    process.env.DSH_HOME = ambientDir;
    try {
      assert.equal(await migrateDeepseekFirerouterOnUpgrade(home), true);
    } finally {
      if (previous === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = previous;
    }
    assert.equal(await readNexusDeepseekKey(ambient), key);
  });

  it("reconnects a claimed profile with retained credentials options", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-retained-credentials-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const paths = deepseekPathsFor({ home });
    const key = "fw_test_retained_credentials";
    await enableDeepseekFireworks({ ...paths, effectiveApiKey: key });
    const profile = deepseekNexusProfile(paths.settingsPath);
    const entries = parse(await readFile(profile.patchPath, "utf8"));
    entries.find(({ id }) => id === "credentials").disabled = false;
    await writeFile(profile.patchPath, stringify(entries));
    assert.equal(await disableDeepseekFireworks(paths), "restored");
    assert.deepEqual(parse(await readFile(profile.patchPath, "utf8")).find(({ id }) => id === "credentials"), {
      id: "credentials", disabled: false,
    });
    await enableDeepseekFireworks({ ...paths, effectiveApiKey: key });
    assert.deepEqual(parse(await readFile(profile.patchPath, "utf8")).find(({ id }) => id === "credentials"), {
      id: "credentials", disabled: false, config: { path: profile.credentialsPath },
    });
  });

  it("reconnects a claimed profile with retained credentials configuration and implicit enabled state", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-retained-config-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const paths = deepseekPathsFor({ home });
    const key = "fw_test_retained_config";
    await enableDeepseekFireworks({ ...paths, effectiveApiKey: key });
    const profile = deepseekNexusProfile(paths.settingsPath);
    const entries = parse(await readFile(profile.patchPath, "utf8"));
    const credentials = entries.find(({ id }) => id === "credentials");
    delete credentials.disabled;
    credentials.config.otherOpt = true;
    await writeFile(profile.patchPath, stringify(entries));
    await disableDeepseekFireworks(paths);
    assert.deepEqual(parse(await readFile(profile.patchPath, "utf8")).find(({ id }) => id === "credentials"), {
      id: "credentials", config: { otherOpt: true },
    });
    await enableDeepseekFireworks({ ...paths, effectiveApiKey: key });
    assert.deepEqual(parse(await readFile(profile.patchPath, "utf8")).find(({ id }) => id === "credentials").config, {
      otherOpt: true, path: profile.credentialsPath,
    });
  });

  it("does not claim an unverified profile that contains only a DeepSeek root", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-unowned-root-"));
    const settingsPath = deepseekSettingsPath(home);
    const profile = deepseekNexusProfile(settingsPath);
    const root = path.join(profile.dir, "cordis.yml");
    const original = "# user configured root\n[]\n";
    await mkdir(profile.dir, { recursive: true, mode: 0o700 });
    await writeFile(root, original);
    await assert.rejects(enableDeepseekFireworks({
      settingsPath, credentialsPath: deepseekCredentialsPath(home),
      dataDir: deepseekDataDir(home), effectiveApiKey: "fw_test_unowned_root",
    }), /already has files/);
    assert.equal(await readFile(root, "utf8"), original);
    for (const file of [profile.ownerPath, profile.manifestPath, profile.credentialsPath, profile.patchPath]) {
      await assert.rejects(readFile(file), { code: "ENOENT" });
    }
  });

  it("disconnects or retries an interrupted first profile claim", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-retry-claim-"));
    const settingsPath = deepseekSettingsPath(home);
    const profile = deepseekNexusProfile(settingsPath);
    const pending = path.join(profile.dir, "..nexus-managed.0123456789ab.tmp");
    await mkdir(profile.dir, { recursive: true, mode: 0o700 });
    await writeFile(pending, "nex", { mode: 0o600 });
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(off.code, 0, off.stderr);
    await assert.rejects(readFile(pending), { code: "ENOENT" });
    await writeFile(pending, "nexus\n", { mode: 0o600 });
    await enableDeepseekFireworks({
      settingsPath, credentialsPath: deepseekCredentialsPath(home), dataDir: deepseekDataDir(home),
      effectiveApiKey: "fw_test_retried_claim",
    });
    assert.equal(await readFile(profile.ownerPath, "utf8"), "nexus\n");
    await assert.rejects(readFile(pending), { code: "ENOENT" });
  });

  for (const nested of [false, true]) it(`retains unrecorded legacy DeepSeek backups on uninstall until explicit disconnect (${nested ? "nested" : "default"} data directory)`, async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-unrecorded-uninstall-"));
    const settingsPath = path.join(home, "old-dsh-home", "settings.yaml");
    const dataDir = nested ? path.join(deepseekDataDir(home), "old", "backups") : deepseekDataDir(home);
    const env = { HOME: home, FIREWORKS_API_KEY: "" };
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const config = stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" }));
    const legacyEnvPath = deepseekEnvPath(deepseekCredentialsPath(home, { settingsPath }));
    const rawEnv = "FIREWORKS_API_KEY=fw_test_unrecorded_uninstall\n";
    const missing = { existed: false, raw: "" };
    const backup = JSON.stringify({ settingsSnapshot: missing, envSnapshot: missing });
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(settingsPath, config);
    await writeFile(legacyEnvPath, rawEnv);
    await writeFile(backupPath, backup);
    assert.deepEqual((await readGlobalConfig(home)).harnesses, {});
    const blocked = await runFireconnect(["uninstall", "--force"], env);
    assert.notEqual(blocked.code, 0);
    assert.match(blocked.stderr, /Unrestored DeepSeek backups remain/);
    assert.match(blocked.stderr, /original --config-path/);
    assert.equal(await readFile(backupPath, "utf8"), backup);
    assert.equal(await readFile(legacyEnvPath, "utf8"), rawEnv);
    const off = await runFireconnect(["deepseek", "off", "--config-path", settingsPath,
      ...(nested ? ["--data-dir", dataDir] : [])], env);
    assert.equal(off.code, 0, off.stderr);
    await assert.rejects(readFile(legacyEnvPath), { code: "ENOENT" });
    const retry = await runFireconnect(["uninstall", "--force"], env);
    assert.equal(retry.code, 0, retry.stderr);
  });

  it("keeps unresolved DeepSeek backups when uninstall partially restores the profiles", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-uninstall-partial-"));
    const configPath = path.join(home, "custom", "settings.yaml");
    const dataDir = deepseekDataDir(home);
    const env = { HOME: home, FIREWORKS_API_KEY: "" };
    await seedKeychainConfig(home, "fw_test_key_12345");
    for (const args of [[], ["--config-path", configPath]]) {
      const on = await runFireconnect(["deepseek", "on", ...args], env);
      assert.equal(on.code, 0, on.stderr);
    }
    await mkdir(dataDir, { recursive: true });
    const backup = deepseekBackupPath(dataDir, configPath);
    await writeFile(backup, "{");
    const uninstall = await runFireconnect(["uninstall", "--force"], env);
    assert.notEqual(uninstall.code, 0);
    assert.equal(await readNexusDeepseekKey(deepseekSettingsPath(home)), "");
    assert.equal(await readFile(backup, "utf8"), "{");
    assert.equal(await readNexusDeepseekKey(configPath), "");
    const { harnesses } = await readGlobalConfig(home);
    assert.deepEqual(harnesses.deepseek.customPaths, [{ configPath }]);
    await unlink(backup);
    const retry = await runFireconnect(["uninstall", "--force"], env);
    assert.equal(retry.code, 0, retry.stderr);
    assert.equal(await readNexusDeepseekKey(configPath), "");
  });

  it("disconnects the default DeepSeek profile but retains unreadable custom path records on uninstall", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-malformed-config-"));
    const settingsPath = deepseekSettingsPath(home);
    const paths = { settingsPath, credentialsPath: deepseekCredentialsPath(home), dataDir: deepseekDataDir(home) };
    await enableDeepseekFireworks({ ...paths, effectiveApiKey: "fw_test_scoped" });
    const file = globalConfigPath(home);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, "{");
    assert.ok((await listHarnessIdsToRestore({}, home)).includes("deepseek"));
    const uninstall = await runFireconnect(["uninstall", "--force"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.notEqual(uninstall.code, 0);
    assert.equal(await readNexusDeepseekKey(settingsPath), "");
    assert.equal(await readFile(file, "utf8"), "{");
  });

  for (const unreadable of [false, true]) it(`uninstall disconnects the standard profile despite an ambient failure (${unreadable ? "unreadable" : "readable"} tracking)`, async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-uninstall-ambient-failure-"));
    const ambient = path.join(home, "ambient");
    const settingsPath = deepseekSettingsPath(home);
    await enableDeepseekFireworks({
      settingsPath, credentialsPath: deepseekCredentialsPath(home), dataDir: deepseekDataDir(home),
      effectiveApiKey: "fw_test_standard",
    });
    const file = globalConfigPath(home);
    if (unreadable) {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, "{");
    }
    await mkdir(ambient);
    await writeFile(path.join(ambient, ".credentials.yaml"), "[invalid\n");
    const uninstall = await runFireconnect(["uninstall", "--force"], { HOME: home, DSH_HOME: ambient, FIREWORKS_API_KEY: "" });
    assert.notEqual(uninstall.code, 0);
    assert.match(uninstall.stderr, /Nexus cannot safely read/);
    assert.equal(await readNexusDeepseekKey(settingsPath), "");
    assert.equal(await readFile(path.join(ambient, ".credentials.yaml"), "utf8"), "[invalid\n");
    if (unreadable) assert.equal(await readFile(file, "utf8"), "{");
  });

  it("uninstall disconnects DeepSeek when only a custom path is configured", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-uninstall-custom-"));
    const configPath = path.join(home, "custom", "settings.yaml");
    const env = { HOME: home, FIREWORKS_API_KEY: "" };
    await seedKeychainConfig(home, "fw_test_key_12345");
    const on = await runFireconnect(["deepseek", "on", "--config-path", configPath], env);
    assert.equal(on.code, 0, on.stderr);
    const uninstall = await runFireconnect(["uninstall", "--force"], env);
    assert.equal(uninstall.code, 0, uninstall.stderr);
    assert.equal((await deepseekEffectiveFireworksState(configPath)).provider, null);
    assert.equal(await readNexusDeepseekKey(configPath), "");
  });

  it("does not fill a reclaimed DeepSeek profile's missing key from a legacy backup on upgrade", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-reclaimed-migration-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const otherHome = path.join(home, "other");
    await mkdir(otherHome);
    const { settingsPath, credentialsPath, dataDir } = deepseekPathsFor({ home });
    await enableDeepseekFireworks({
      settingsPath, credentialsPath, dataDir: deepseekDataDir(otherHome), installationHome: otherHome,
      effectiveApiKey: "fw_test_foreign_upgrade_claim",
    });
    const profile = deepseekNexusProfile(settingsPath);
    const marker = await readFile(profile.ownerPath, "utf8");
    const patch = await readFile(profile.patchPath, "utf8");
    const scopedCredentials = await readFile(profile.credentialsPath, "utf8");
    await unlink(profile.credentialsPath);
    const settings = stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" }));
    const legacyKey = "FIREWORKS_API_KEY=fw_test_stale_upgrade_backup\n";
    const envPath = deepseekEnvPath(credentialsPath);
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const missing = { existed: false, raw: "" };
    const backup = JSON.stringify({ settingsSnapshot: missing, envSnapshot: missing });
    await mkdir(dataDir, { recursive: true });
    await writeFile(settingsPath, settings);
    await writeFile(envPath, legacyKey);
    await writeFile(backupPath, backup);
    await assert.rejects(migrateDeepseekProfileOnUpgrade(home), /claimed by another Nexus installation/);
    assert.equal(await readFile(profile.ownerPath, "utf8"), marker);
    assert.equal(await readFile(profile.patchPath, "utf8"), patch);
    await assert.rejects(readFile(profile.credentialsPath), { code: "ENOENT" });
    assert.equal(await readFile(settingsPath, "utf8"), settings);
    assert.equal(await readFile(envPath, "utf8"), legacyKey);
    assert.equal(await readFile(backupPath, "utf8"), backup);
    await writeFile(profile.credentialsPath, scopedCredentials, { mode: 0o600 });
    await assert.rejects(migrateDeepseekProfileOnUpgrade(home), /claimed by another Nexus installation/);
    assert.equal(await readFile(profile.ownerPath, "utf8"), marker);
    assert.equal(await readFile(profile.patchPath, "utf8"), patch);
    assert.equal(await readFile(profile.credentialsPath, "utf8"), scopedCredentials);
    assert.equal(await readFile(settingsPath, "utf8"), settings);
    assert.equal(await readFile(envPath, "utf8"), legacyKey);
    assert.equal(await readFile(backupPath, "utf8"), backup);
  });

  it("ignores a foreign profile's shared key on upgrade without a legacy backup", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-foreign-without-backup-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const otherHome = path.join(home, "other");
    await mkdir(otherHome);
    const paths = deepseekPathsFor({ home });
    const key = "fw_test_foreign_without_backup";
    await enableDeepseekFireworks({ ...paths, installationHome: otherHome, effectiveApiKey: key });
    const profile = deepseekNexusProfile(paths.settingsPath);
    const marker = await readFile(profile.ownerPath, "utf8");
    const envPath = deepseekEnvPath(paths.credentialsPath);
    const shared = `SIBLING_KEY=${key}\n`;
    await writeFile(envPath, shared);
    assert.equal(await migrateDeepseekProfileOnUpgrade(home), false);
    assert.equal(await readFile(profile.ownerPath, "utf8"), marker);
    assert.equal(await readNexusDeepseekKey(paths.settingsPath), key);
    assert.equal(await readFile(envPath, "utf8"), shared);
  });

  it("rechecks the claim before filling a missing scoped key during migration", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-migration-claim-changed-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const otherHome = path.join(home, "other");
    await mkdir(otherHome);
    const paths = deepseekPathsFor({ home });
    const { settingsPath, credentialsPath, dataDir } = paths;
    await enableDeepseekFireworks({ ...paths, installationHome: otherHome, effectiveApiKey: "fw_test_previous_claim" });
    const profile = deepseekNexusProfile(settingsPath);
    const foreignMarker = await readFile(profile.ownerPath, "utf8");
    await writeFile(profile.ownerPath, "nexus\n");
    await unlink(profile.credentialsPath);
    const envPath = deepseekEnvPath(credentialsPath);
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const settings = stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" }));
    const env = "FIREWORKS_API_KEY=fw_test_legacy_after_claim_change\n";
    const missing = { existed: false, raw: "" };
    const backup = JSON.stringify({ settingsSnapshot: missing, envSnapshot: missing });
    await mkdir(dataDir, { recursive: true });
    await writeFile(settingsPath, settings);
    await writeFile(envPath, env);
    await writeFile(backupPath, backup);
    await assert.rejects(migrateDeepseekProfile({
      ...paths, installationHome: home,
      beforeWriteProfile: () => writeFile(profile.ownerPath, foreignMarker),
    }), /no longer claimed by this Nexus installation/);
    assert.equal(await readFile(profile.ownerPath, "utf8"), foreignMarker);
    await assert.rejects(readFile(profile.credentialsPath), { code: "ENOENT" });
    assert.equal(await readFile(envPath, "utf8"), env);
    assert.equal(await readFile(backupPath, "utf8"), backup);
  });

  it("blocks legacy migration and launch when a sibling ref resolves to the scoped key", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-shared-alias-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const paths = deepseekPathsFor({ home });
    const { settingsPath, credentialsPath, dataDir } = paths;
    const key = "fw_test_shared_alias";
    await enableDeepseekFireworks({ ...paths, installationHome: home, effectiveApiKey: key });
    const shared = `version: 1\nrefs:\n  FIREWORKS_API_KEY: &key ${key}\n  SIBLING_KEY: *key\n`;
    const settings = stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" }));
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const missing = { existed: false, raw: "" };
    const backup = JSON.stringify({ settingsSnapshot: missing, credentialsSnapshot: missing });
    await mkdir(dataDir, { recursive: true });
    await writeFile(settingsPath, settings);
    await writeFile(credentialsPath, shared);
    await writeFile(backupPath, backup);
    await assert.rejects(migrateDeepseekProfileOnUpgrade(home), /still in shared DeepSeek credentials/);
    assert.equal(await readFile(credentialsPath, "utf8"), shared);
    assert.equal(await readFile(settingsPath, "utf8"), settings);
    assert.equal(await readFile(backupPath, "utf8"), backup);
    await writeFile(credentialsPath, `SIBLING_KEY: ${key}\n`);
    await assert.rejects(resolveDeepseekLaunchHome(settingsPath, home), /still in shared DeepSeek credentials/);
  });

  for (const reconnect of [false, true]) {
    it(`accepts a removed shared ref rather than replaying it from a snapshot (reconnect: ${reconnect})`, async (t) => {
      const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-removed-shared-ref-"));
      t.after(() => rm(home, { recursive: true, force: true }));
      const paths = deepseekPathsFor({ home });
      const { settingsPath, credentialsPath, dataDir } = paths;
      const key = "fw_test_removed_shared_ref";
      await mkdir(path.dirname(settingsPath), { recursive: true });
      await mkdir(dataDir, { recursive: true });
      await writeFile(settingsPath, stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" })));
      const shared = `version: 1\nrefs:\n  FIREWORKS_API_KEY: ${key}\n  USER_REF: unrelated-value\n`;
      await writeFile(credentialsPath, shared, { mode: 0o600 });
      await writeFile(deepseekBackupPath(dataDir, settingsPath), JSON.stringify({
        settingsSnapshot: { existed: false, raw: "" },
        credentialsSnapshot: { existed: true, raw: `version: 1\nrefs:\n  SIBLING_REF: ${key}\n  USER_REF: unrelated-value\n` },
      }));
      if (reconnect) await enableDeepseekFireworks({ ...paths, installationHome: home, effectiveApiKey: key });
      else assert.equal(await migrateDeepseekProfileOnUpgrade(home), true);
      assert.equal(await readNexusDeepseekKey(settingsPath), key);
      assert.deepEqual(parse(await readFile(credentialsPath, "utf8")).refs, { USER_REF: "unrelated-value" });
    });
  }

  it("blocks a scoped key present under a different shared dotenv name", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-alternate-dotenv-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const paths = deepseekPathsFor({ home });
    const { settingsPath, credentialsPath, dataDir } = paths;
    const key = "fw_test_alternate_dotenv_before";
    const next = "fw_test_alternate_dotenv_next";
    const shared = `export SIBLING_KEY='${key}' # note\nSIBLING_NEXT=${next}\n`;
    const envPath = deepseekEnvPath(credentialsPath);
    const conflict = /still in shared DeepSeek credentials/;
    const opts = { ...paths, installationHome: home, effectiveApiKey: key };
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await writeFile(envPath, shared);
    await assert.rejects(enableDeepseekFireworks(opts), conflict);
    await unlink(envPath);
    await enableDeepseekFireworks(opts);
    await writeFile(envPath, shared);
    await assert.rejects(resolveDeepseekLaunchHome(settingsPath, home), conflict);
    await assert.rejects(refreshDeepseekGatewayKey({ settingsPath, installationHome: home, fireworksKey: next }), conflict);
    const legacy = `${shared}FIREWORKS_API_KEY=${key}\n`;
    const missing = { existed: false, raw: "" };
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    await mkdir(dataDir, { recursive: true });
    await writeFile(settingsPath, stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" })));
    await writeFile(envPath, legacy);
    await writeFile(backupPath, JSON.stringify({ settingsSnapshot: missing, envSnapshot: missing }));
    await assert.rejects(migrateDeepseekProfileOnUpgrade(home), conflict);
    assert.equal(await readFile(envPath, "utf8"), legacy);
    assert.equal(await readNexusDeepseekKey(settingsPath), key);
  });

  it("checks prototype-named dotenv refs without rejecting unrelated values", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-proto-dotenv-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const paths = deepseekPathsFor({ home });
    const profile = deepseekNexusProfile(paths.settingsPath);
    const envPath = deepseekEnvPath(paths.credentialsPath);
    const key = "fw_test_proto_dotenv";
    const opts = { ...paths, installationHome: home, effectiveApiKey: key };
    await mkdir(path.dirname(envPath), { recursive: true });
    const unrelated = "export __proto__='unrelated-value' # note\n";
    await writeFile(envPath, unrelated);
    await enableDeepseekFireworks(opts);
    assert.equal(await resolveDeepseekLaunchHome(paths.settingsPath, home), profile.home);
    assert.equal(await readFile(envPath, "utf8"), unrelated);
    const shared = `export __proto__='${key}' # note\n`;
    await writeFile(envPath, shared);
    await assert.rejects(resolveDeepseekLaunchHome(paths.settingsPath, home), /still in shared DeepSeek credentials/);
    assert.equal(await readFile(envPath, "utf8"), shared);
  });

  it("does not reuse a foreign profile's credentials for launch or reconnect", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-foreign-credentials-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const owner = path.join(home, "owner");
    await mkdir(owner);
    const { settingsPath, credentialsPath } = deepseekPathsFor({ home, configPath: path.join(home, "shared", "settings.yaml") });
    const original = "fw_test_foreign_reconnect";
    await enableDeepseekFireworks({
      settingsPath, credentialsPath, dataDir: deepseekDataDir(owner), installationHome: owner,
      effectiveApiKey: original, headers: { "x-anthropic-api-key": "test-foreign-provider-credential" },
    });
    const env = { HOME: home, FIREWORKS_API_KEY: "" };
    const args = ["--config-path", settingsPath];
    assert.equal(await resolveDeepseekLaunchHome(settingsPath, owner), deepseekNexusProfile(settingsPath).home);
    const launch = await runFireconnect(["deepseek", "launch", ...args], env);
    assert.notEqual(launch.code, 0);
    assert.match(launch.stderr, /Run nexus deepseek on before launching/);
    const noKey = await runFireconnect(["deepseek", "on", ...args], env);
    assert.notEqual(noKey.code, 0);
    assert.match(noKey.stderr, /Fireworks API key/i);
    assert.ok(!(await readGlobalConfig(home)).apiKey);
    assert.equal(await readNexusDeepseekKey(settingsPath), original);
    const replacement = "fw_test_local_reconnect";
    await seedKeychainConfig(home, replacement);
    const on = await runFireconnect(["deepseek", "on", ...args], env);
    assert.equal(on.code, 0, on.stderr);
    assert.equal(await readNexusDeepseekKey(settingsPath), replacement);
    assert.equal((await readDeepseekProviderHeaders({ settingsPath }))["x-anthropic-api-key"], undefined);
  });

  it("leaves a reclaimed DeepSeek profile untouched during provider-key unset and uninstall", async (t) => {
    const root = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-reclaimed-cleanup-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const [home, otherHome] = ["original", "current"].map((name) => path.join(root, name));
    await Promise.all([mkdir(home), mkdir(otherHome)]);
    const settingsPath = path.join(root, "shared", "settings.yaml");
    const credentialsPath = deepseekCredentialsPath(home, { settingsPath });
    for (const installationHome of [home, otherHome]) {
      await enableDeepseekFireworks({
        settingsPath, credentialsPath, installationHome, dataDir: deepseekDataDir(installationHome),
        effectiveApiKey: "fw_test_reclaimed_cleanup", headers: { "x-anthropic-api-key": "test-provider-key" },
      });
      await writeGlobalConfig(installationHome, { harnesses: { deepseek: { enabled: false, customPaths: [{ configPath: settingsPath }] } } });
    }
    const { patchPath, credentialsPath: scopedPath, ownerPath } = deepseekNexusProfile(settingsPath);
    const files = [patchPath, scopedPath, ownerPath];
    const readProfile = () => Promise.all(files.map((file) => readFile(file, "utf8")));
    const before = await readProfile();
    const env = { HOME: home, FIREWORKS_API_KEY: "" };
    for (const args of [["auto", "--unset", "anthropic-api-key"], ["uninstall", "--force"]]) {
      const result = await runFireconnect(args, env);
      assert.equal(result.code, 0, result.stderr);
      assert.deepEqual(await readProfile(), before);
    }
    const off = await runFireconnect(["deepseek", "off", "--config-path", settingsPath], { ...env, HOME: otherHome });
    assert.equal(off.code, 0, off.stderr);
    await assert.rejects(readFile(scopedPath), { code: "ENOENT" });
  });

  it("uninstall restores the recorded DeepSeek home after DSH_HOME is cleared", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-env-uninstall-"));
    const dshHome = path.join(home, "external-dsh");
    const configPath = path.join(dshHome, "settings.yaml");
    const env = { HOME: home, FIREWORKS_API_KEY: "" };
    await seedKeychainConfig(home, "fw_test_dsh_home");
    const on = await runFireconnect(["deepseek", "on"], { ...env, DSH_HOME: dshHome });
    assert.equal(on.code, 0, on.stderr);
    assert.deepEqual((await readGlobalConfig(home)).harnesses.deepseek.customPaths, [{ configPath }]);
    assert.equal(await readNexusDeepseekKey(configPath), "fw_test_dsh_home");
    const uninstall = await runFireconnect(["uninstall", "--force"], env);
    assert.equal(uninstall.code, 0, uninstall.stderr);
    assert.equal(await readNexusDeepseekKey(configPath), "");
  });

  it("deduplicates a verified temp-root alias and recovers its canonical backup", { skip: process.platform === "win32" }, async (t) => {
    const root = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-tmp-alias-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const home = path.join(root, "account");
    const dshHome = path.join(root, "deepseek");
    const alias = path.join(root, "var");
    const intermediate = path.join(root, "private");
    await mkdir(home);
    await mkdir(dshHome);
    await mkdir(intermediate);
    await symlink(root, path.join(intermediate, "var"), "dir");
    await symlink(path.join(intermediate, "var"), alias, "dir");
    const settingsPath = path.join(dshHome, "settings.yaml");
    const dataDir = path.join(root, "data");
    await mkdir(dataDir);
    const key = "fw_test_tmp_alias";
    await seedKeychainConfig(home, key);
    const env = { HOME: home, FIREWORKS_API_KEY: "" };
    const aliasedEnv = { ...env, DSH_HOME: path.join(alias, "deepseek") };
    const onAlias = await runFireconnect(["deepseek", "on", "--data-dir", path.join(alias, "data")], aliasedEnv);
    assert.equal(onAlias.code, 0, onAlias.stderr);
    const onCanonical = await runFireconnect(["deepseek", "on", "--data-dir", dataDir], { ...env, DSH_HOME: dshHome });
    assert.equal(onCanonical.code, 0, onCanonical.stderr);
    assert.deepEqual((await readGlobalConfig(home)).harnesses.deepseek.customPaths, [{ configPath: settingsPath, dataDir }]);
    const envPath = path.join(dshHome, ".env");
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const missing = { existed: false, raw: "" };
    await writeFile(settingsPath, stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" })));
    await writeFile(envPath, `FIREWORKS_API_KEY=${key}\n`);
    await writeFile(backupPath, JSON.stringify({ settingsSnapshot: missing, envSnapshot: missing }));
    const unsafe = { ...aliasedEnv, DSH_HOME: path.join(alias, "deepseek") };
    await chmod(intermediate, 0o777);
    const refused = await runFireconnect(["deepseek", "off", "--data-dir", dataDir], unsafe);
    assert.notEqual(refused.code, 0);
    assert.match(refused.stderr, /Cannot verify a trusted DeepSeek home or backup directory reached through an alias/);
    assert.equal(await readNexusDeepseekKey(settingsPath), key);
    await chmod(intermediate, 0o700);
    const previous = process.env.DSH_HOME;
    process.env.DSH_HOME = aliasedEnv.DSH_HOME;
    try {
      assert.equal(await migrateDeepseekProfileOnUpgrade(home), true);
    } finally {
      if (previous === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = previous;
    }
    await assert.rejects(readFile(envPath), { code: "ENOENT" });
    const off = await runFireconnect(["deepseek", "off", "--data-dir", path.join(alias, "data")], aliasedEnv);
    assert.equal(off.code, 0, off.stderr);
    assert.deepEqual((await readGlobalConfig(home)).harnesses.deepseek.customPaths ?? [], []);
  });

  it("uninstall finds the default DeepSeek profile when DSH_HOME points elsewhere", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-default-uninstall-"));
    const settingsPath = deepseekSettingsPath(home);
    await enableDeepseekFireworks({
      settingsPath, credentialsPath: deepseekCredentialsPath(home),
      dataDir: deepseekDataDir(home), effectiveApiKey: "fw_test_default_uninstall",
    });
    const uninstall = await runFireconnect(["uninstall", "--force"], {
      HOME: home, FIREWORKS_API_KEY: "", DSH_HOME: path.join(home, "external-dsh"),
    });
    assert.equal(uninstall.code, 0, uninstall.stderr);
    assert.equal(await readNexusDeepseekKey(settingsPath), "");
  });

  it("uninstall uses the recorded backup when DSH_HOME names the same home", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-uninstall-recorded-backup-"));
    const dshHome = path.join(home, "dsh");
    const configPath = path.join(dshHome, "settings.yaml");
    const envPath = path.join(dshHome, ".env");
    const dataDir = path.join(home, "legacy-backups");
    const missing = { existed: false, raw: "" };
    await mkdir(dshHome);
    await mkdir(dataDir);
    await writeFile(configPath, stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" })));
    await writeFile(envPath, "FIREWORKS_API_KEY=fw_test_recorded\n");
    await writeFile(deepseekBackupPath(dataDir, configPath), JSON.stringify({
      settingsSnapshot: missing, envSnapshot: missing,
    }));
    await writeGlobalConfig(home, { harnesses: { deepseek: {
      enabled: true, provider: "fireworks", customPaths: [{ configPath, dataDir }],
    } } });
    const uninstall = await runFireconnect(["uninstall", "--force"], { HOME: home, DSH_HOME: dshHome, FIREWORKS_API_KEY: "" });
    assert.equal(uninstall.code, 0, uninstall.stderr);
    await assert.rejects(readFile(envPath), { code: "ENOENT" });
  });

  it("preserves a user Fireworks route added after the Nexus profile was disconnected", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-user-route-"));
    const env = { HOME: home, FIREWORKS_API_KEY: "" };
    await seedKeychainConfig(home, "fw_test_key_12345");
    const profile = deepseekNexusProfile(deepseekSettingsPath(home));
    const run = async (...args) => {
      const result = await runFireconnect(args, env);
      assert.equal(result.code, 0, result.stderr);
    };
    await run("deepseek", "on");
    const patch = await readDeepseekProfilePatch(profile.patchPath);
    const theme = { id: "theme", config: { mode: "dark" } };
    await writeFile(profile.patchPath, stringify([...patch.entries, theme]));
    await run("deepseek", "off");
    const userPatch = patchDeepseekProfilePatchEntries([theme], { modelId: "glm-fast-latest" });
    await writeFile(profile.patchPath, stringify(userPatch));
    const reconnect = await runFireconnect(["deepseek", "on"], env);
    assert.notEqual(reconnect.code, 0);
    assert.match(reconnect.stderr, /user-managed Fireworks route/);
    assert.deepEqual((await readDeepseekProfilePatch(profile.patchPath)).entries, userPatch);
    assert.equal(await readNexusDeepseekKey(deepseekSettingsPath(home)), "");
    await run("uninstall", "--force");
    assert.deepEqual((await readDeepseekProfilePatch(profile.patchPath)).entries, userPatch);
  });

  it("does not overwrite a custom model or credential path on reconnect", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-custom-routes-"));
    const env = { HOME: home, FIREWORKS_API_KEY: "" };
    await seedKeychainConfig(home, "fw_test_custom_route");
    const profile = deepseekNexusProfile(deepseekSettingsPath(home));
    const on = await runFireconnect(["deepseek", "on"], env);
    assert.equal(on.code, 0, on.stderr);
    const { entries } = await readDeepseekProfilePatch(profile.patchPath);
    for (const [id, custom, error] of [
      ["agent-default-model", { provider: "deepseek-official", model: "deepseek-flash" }, /custom default model/],
      ["credentials", { path: path.join(home, "user-credentials.yaml") }, /custom credential path/],
    ]) {
      const raw = stringify(entries.map((entry) => entry.id === id ? { ...entry, config: custom } : entry));
      await writeFile(profile.patchPath, raw);
      const reconnect = await runFireconnect(["deepseek", "on"], env);
      assert.notEqual(reconnect.code, 0);
      assert.match(reconnect.stderr, error);
      assert.equal(await readFile(profile.patchPath, "utf8"), raw);
    }
  });

  it("does not adopt a user-created credentials plugin without a path", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-user-credentials-"));
    const settingsPath = deepseekSettingsPath(home);
    const profile = deepseekNexusProfile(settingsPath);
    const opts = { settingsPath, credentialsPath: deepseekCredentialsPath(home), dataDir: deepseekDataDir(home) };
    const env = { HOME: home, FIREWORKS_API_KEY: "" };
    await enableDeepseekFireworks({ ...opts, effectiveApiKey: "fw_test_original" });
    await writeFile(path.join(profile.dir, "keep-user-file"), "keep");
    const off = () => runFireconnect(["deepseek", "off"], env);
    assert.equal((await off()).code, 0);
    const userPatch = stringify([{ id: "credentials" }]);
    await writeFile(profile.patchPath, userPatch);
    await assert.rejects(enableDeepseekFireworks({ ...opts, effectiveApiKey: "fw_test_reconnect" }), /custom credential path/);
    assert.equal(await readFile(profile.patchPath, "utf8"), userPatch);
    assert.equal(await readNexusDeepseekKey(settingsPath), "");
    assert.equal((await off()).code, 0);
    assert.equal(await readFile(profile.patchPath, "utf8"), userPatch);
  });

  it("does not report reconnect success with an explicitly disabled credentials entry", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-disabled-credential-"));
    const settingsPath = deepseekSettingsPath(home);
    const profile = deepseekNexusProfile(settingsPath);
    const opts = { settingsPath, credentialsPath: deepseekCredentialsPath(home), dataDir: deepseekDataDir(home) };
    await enableDeepseekFireworks({ ...opts, effectiveApiKey: "fw_test_original" });
    const { entries } = await readDeepseekProfilePatch(profile.patchPath);
    entries.find(({ id }) => id === "credentials").disabled = true;
    const raw = stringify(entries);
    const key = await readFile(profile.credentialsPath, "utf8");
    await writeFile(profile.patchPath, raw);
    await assert.rejects(enableDeepseekFireworks({ ...opts, effectiveApiKey: "fw_test_reconnect" }), /at most one enabled credentials entry/);
    assert.equal(await readFile(profile.patchPath, "utf8"), raw);
    assert.equal(await readFile(profile.credentialsPath, "utf8"), key);
  });

  it("does not launch or confirm rotation when the profile points to a different credential file", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-credential-drift-"));
    const settingsPath = deepseekSettingsPath(home);
    const profile = deepseekNexusProfile(settingsPath);
    await enableDeepseekFireworks({
      settingsPath, credentialsPath: deepseekCredentialsPath(home), dataDir: deepseekDataDir(home),
      effectiveApiKey: "fw_test_original",
    });
    const alternative = path.join(home, "user-credential.yaml");
    const key = await readFile(profile.credentialsPath, "utf8");
    await writeFile(alternative, key, { mode: 0o600 });
    const { entries } = await readDeepseekProfilePatch(profile.patchPath);
    entries.find(({ id }) => id === "credentials").config.path = alternative;
    await writeFile(profile.patchPath, stringify(entries));
    const launch = await runFireconnect(["deepseek", "launch"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.notEqual(launch.code, 0);
    assert.match(launch.stderr, /does not use its verified credential path/);
    const { unconfirmed } = await syncBakedKeys(home, "fw_test_rotation");
    assert.ok(unconfirmed.some(({ label }) => label === "DeepSeek Harness"));
    assert.equal(await readFile(alternative, "utf8"), key);
    assert.equal(await readFile(profile.credentialsPath, "utf8"), key);
  });

  it("refuses setup, launch and rotation when another provider references the scoped credential", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-unverified-consumer-"));
    const settingsPath = deepseekSettingsPath(home);
    const profile = deepseekNexusProfile(settingsPath);
    const opts = { settingsPath, credentialsPath: deepseekCredentialsPath(home), dataDir: deepseekDataDir(home) };
    await enableDeepseekFireworks({ ...opts, effectiveApiKey: "fw_test_original" });
    const { entries } = await readDeepseekProfilePatch(profile.patchPath);
    const route = entries.find(({ id }) => id === "llm-pi-ai").config.providers.fireworks;
    entries.push({
      id: "other-llm",
      name: "@deepseek-ai/dsh-llm-pi-ai",
      config: { providers: { custom: { ...route, baseURL: "https://example.invalid/v1" } } },
    });
    const raw = stringify(entries);
    const key = await readFile(profile.credentialsPath, "utf8");
    await writeFile(profile.patchPath, raw);
    const error = /credential is referenced by an unverified provider/;
    await assert.rejects(resolveDeepseekLaunchHome(settingsPath), error);
    await assert.rejects(refreshDeepseekGatewayKey({ settingsPath, fireworksKey: "fw_test_rotation" }), error);
    await assert.rejects(enableDeepseekFireworks({ ...opts, effectiveApiKey: "fw_test_reconnect" }), error);
    assert.equal(await readFile(profile.credentialsPath, "utf8"), key);
    assert.equal(await readFile(profile.patchPath, "utf8"), raw);
  });

  it("revalidates the POSIX profile and credential path after mkdir, before claiming the profile", { skip: process.platform === "win32" }, async (t) => {
    const cases = [
      ["directory", (profile) => chmod(profile.dir, 0o750), /profile directories must not be accessible/],
      ["credential", async (profile) => {
        await writeFile(profile.credentialsPath, "# Existing credentials\n");
        await chmod(profile.credentialsPath, 0o644);
      }, /credential file must not be accessible/],
      ["patch", (profile) => writeFile(profile.patchPath, "# Changed patch\n", { mode: 0o600 }), /profile patch changed during setup/],
    ];
    for (const [name, afterMkdir, error] of cases) {
      await t.test(name, async (subtest) => {
        const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-created-profile-"));
        subtest.after(() => rm(home, { recursive: true, force: true }));
        const settingsPath = deepseekSettingsPath(home);
        const profile = deepseekNexusProfile(settingsPath);
        const originalMkdir = mkdir;
        const mocked = subtest.mock.method(fs.promises, "mkdir", async (dir, options) => {
          const result = await originalMkdir(dir, options);
          if (dir === profile.dir) await afterMkdir(profile);
          return result;
        });
        syncBuiltinESMExports();
        try {
          await assert.rejects(enableDeepseekFireworks({
            settingsPath, credentialsPath: deepseekCredentialsPath(home),
            dataDir: deepseekDataDir(home), effectiveApiKey: "fw_test_revalidate",
          }), error);
          await assert.rejects(readFile(profile.ownerPath), { code: "ENOENT" });
          if (name === "credential") {
            assert.equal(await readFile(profile.credentialsPath, "utf8"), "# Existing credentials\n");
          } else {
            await assert.rejects(readFile(profile.credentialsPath), { code: "ENOENT" });
          }
        } finally {
          mocked.mock.restore();
          syncBuiltinESMExports();
        }
      });
    }
  });

  it("refuses to launch or rotate credentials in a group-writable Nexus profile", { skip: process.platform === "win32" }, async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-writable-profile-"));
    const settingsPath = deepseekSettingsPath(home);
    const profile = deepseekNexusProfile(settingsPath);
    const options = {
      settingsPath, credentialsPath: deepseekCredentialsPath(home), dataDir: deepseekDataDir(home),
      effectiveApiKey: "fw_test_original",
    };
    await enableDeepseekFireworks(options);
    const before = await readFile(profile.credentialsPath, "utf8");
    for (const dir of [path.dirname(profile.home), profile.home, path.dirname(profile.dir), profile.dir]) {
      const { mode } = await stat(dir);
      await chmod(dir, 0o770);
      try {
        const error = /profile directories must be owned by you/;
        const launch = await runFireconnect(["deepseek", "launch"], { HOME: home, FIREWORKS_API_KEY: "" });
        assert.notEqual(launch.code, 0);
        assert.match(launch.stderr, error);
        await assert.rejects(refreshDeepseekGatewayKey({ settingsPath, fireworksKey: "fw_test_new" }), error);
        await assert.rejects(enableDeepseekFireworks(options), error);
        assert.equal(await readFile(profile.credentialsPath, "utf8"), before);
      } finally {
        await chmod(dir, mode & 0o777);
      }
    }
  });

  it("blocks uninstall when an unregistered profile was marked but cannot be verified", { skip: process.platform === "win32" }, async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-uninstall-unsafe-"));
    const settingsPath = deepseekSettingsPath(home);
    const profile = deepseekNexusProfile(settingsPath);
    await enableDeepseekFireworks({
      settingsPath, credentialsPath: deepseekCredentialsPath(home),
      dataDir: deepseekDataDir(home), effectiveApiKey: "fw_test_uninstall_unverified",
    });
    await chmod(profile.dir, 0o770);
    try {
      const uninstall = await runFireconnect(["uninstall", "--force"], { HOME: home, FIREWORKS_API_KEY: "" });
      assert.notEqual(uninstall.code, 0);
      assert.match(uninstall.stderr, /profile directories must be owned by you/);
      assert.match(await readFile(profile.credentialsPath, "utf8"), /fw_test_uninstall_unverified/);
    } finally {
      await chmod(profile.dir, 0o700);
    }
  });

  it("does not launch or rotate with a writable routing file in a private directory", { skip: process.platform === "win32" }, async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-writable-patch-"));
    const settingsPath = deepseekSettingsPath(home);
    const profile = deepseekNexusProfile(settingsPath);
    await enableDeepseekFireworks({
      settingsPath, credentialsPath: deepseekCredentialsPath(home),
      dataDir: deepseekDataDir(home), effectiveApiKey: "fw_test_private_dir",
    });
    await chmod(profile.patchPath, 0o660);
    try {
      const launch = await runFireconnect(["deepseek", "launch"], { HOME: home, FIREWORKS_API_KEY: "" });
      assert.notEqual(launch.code, 0);
      assert.match(launch.stderr, /profile files must be owned by you/);
      await assert.rejects(refreshDeepseekGatewayKey({ settingsPath, fireworksKey: "fw_test_new" }), /profile files must be owned by you/);
      assert.match(await readFile(profile.credentialsPath, "utf8"), /fw_test_private_dir/);
    } finally {
      await chmod(profile.patchPath, 0o600);
    }
  });

});
