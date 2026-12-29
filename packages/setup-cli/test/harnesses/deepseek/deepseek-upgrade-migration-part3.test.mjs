import fs from "node:fs";
import {
  chmod,
  mkdtemp,
  readFile,
  mkdir,
  rm,
  stat,
  truncate,
  unlink,
  writeFile,
} from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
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
  disableDeepseekFireworks,
  enableDeepseekFireworks,
  deepseekSettingsPath,
  patchDeepseekFireworksSettings,
  patchDeepseekProfilePatchEntries,
  readNexusDeepseekKey,
  refreshDeepseekGatewayKey,
  resolveDeepseekLaunchHome,
} from "../../../lib/harnesses/deepseek/core.mjs";
import { readGlobalConfig, writeGlobalConfig } from "../../../lib/config/global-config.mjs";
import { runLogoutCommand } from "../../../lib/cli/commands/login.mjs";
import {
  migrateDeepseekProfileOnUpgrade,
} from "../../../lib/harnesses/deepseek/upgrade-migrations.mjs";
import deepseek from "../../../lib/harnesses/deepseek/index.mjs";
import { listHarnessIdsToRestore } from "../../../lib/harness/registry.mjs";
import { engineOn } from "../../../lib/harness/engine.mjs";
import { deepseekPathsFor, pathOverrideFlags, shellQuote } from "../../../lib/harness/context.mjs";
import { persistApiKeyToKeychain } from "../../../lib/keys/api-key.mjs";
import { writeMintedKeyState } from "../../../lib/keys/mint-api-key.mjs";
import { syncBakedKeys } from "../../../lib/keys/sync.mjs";
import { seedKeychainConfig } from "../../helpers.mjs";
import { isolateDeepseekTestHome, runFireconnect, tmpRoot } from "./deepseek-test-helpers.mjs";

isolateDeepseekTestHome();
describe("migrateDeepseekProfileOnUpgrade", () => {
  it("restores an explicit null Fireworks provider from legacy settings", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-null-fireworks-"));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const backup = deepseekBackupPath(dataDir, settingsPath);
    const original = "# explicit provider override\nllm-pi-ai: { providers: { fireworks: null } }\n";
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(settingsPath, stringify(patchDeepseekFireworksSettings(parse(original), { modelId: "auto" }), { lineWidth: 0 }));
    await writeFile(backup, JSON.stringify({ settingsSnapshot: { existed: true, raw: original } }));
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(off.code, 0, off.stderr);
    assert.equal(await readFile(settingsPath, "utf8"), original);
    await assert.rejects(readFile(backup), { code: "ENOENT" });
  });

  it("restores an explicitly disabled Fireworks provider without discarding unrelated settings", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-false-fireworks-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const backup = deepseekBackupPath(dataDir, settingsPath);
    const original = { "llm-pi-ai": { providers: { fireworks: false } } };
    const live = patchDeepseekFireworksSettings(original, { modelId: "auto" });
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(settingsPath, stringify({ ...live, theme: "dark" }));
    await writeFile(backup, JSON.stringify({ settingsSnapshot: { existed: true, raw: stringify(original) } }));
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(off.code, 0, off.stderr);
    assert.deepEqual(parse(await readFile(settingsPath, "utf8")), { ...original, theme: "dark" });
    await assert.rejects(readFile(backup), { code: "ENOENT" });
  });

  it("retains the recovery snapshot even when an archive resembles Nexus's imported settings", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-imported-"));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const original = "# original choice\ntheme: dark\nagent-default-model: { provider: example, model: example-model }\n";
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    const archive = stringify(patchDeepseekFireworksSettings({}, {
      modelId: "auto", headers: { "x-openai-api-key": "sk-test-imported", "x-example": "keep" },
    }));
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const backup = JSON.stringify({ settingsSnapshot: { existed: true, raw: original } });
    await writeFile(backupPath, backup);
    const archivePath = `${settingsPath}.imported`;
    await writeFile(archivePath, archive);
    if (process.platform !== "win32") await chmod(archivePath, 0o666);
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.notEqual(off.code, 0);
    assert.match(off.stderr, /Did not recreate missing shared DeepSeek settings/);
    assert.doesNotMatch(off.stderr, /sk-test-imported/);
    assert.rejects(readFile(settingsPath), { code: "ENOENT" });
    assert.equal(await readFile(archivePath, "utf8"), archive);
    assert.equal(await readFile(backupPath, "utf8"), backup);
    await unlink(archivePath);
    const offWithoutArchive = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.notEqual(offWithoutArchive.code, 0);
    assert.match(offWithoutArchive.stderr, /Did not recreate missing shared DeepSeek settings/);
    await assert.rejects(readFile(settingsPath), { code: "ENOENT" });
    assert.equal(await readFile(backupPath, "utf8"), backup);
  });

  it("accepts a byte-identical pre-Nexus import without recreating shared settings", async (t) => {
    for (const action of ["off", "uninstall", "upgrade"]) {
      const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-verified-import-"));
      t.after(() => rm(home, { recursive: true, force: true }));
      const { settingsPath, dataDir } = deepseekPathsFor({ home });
      const original = "# pre-Nexus setting\ntheme: dark\n";
      const archive = `${settingsPath}.imported`;
      const backup = deepseekBackupPath(dataDir, settingsPath);
      await mkdir(path.dirname(archive), { recursive: true });
      await mkdir(dataDir, { recursive: true });
      await writeFile(archive, original);
      await writeFile(backup, JSON.stringify({ settingsSnapshot: { existed: true, raw: original } }));
      if (action === "upgrade") await migrateDeepseekProfileOnUpgrade(home);
      else {
        const result = await runFireconnect(action === "off" ? ["deepseek", "off"] : ["uninstall", "--force"], { HOME: home });
        assert.equal(result.code, 0, result.stderr);
      }
      await assert.rejects(readFile(settingsPath), { code: "ENOENT" });
      await assert.rejects(readFile(backup), { code: "ENOENT" });
      assert.equal(await readFile(archive, "utf8"), original);
    }
  });

  it("retains a default-only snapshot and an archive with no unchanged settings tying it to Nexus", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-ambiguous-import-"));
    const { settingsPath, dataDir } = deepseekPathsFor({ home });
    const archive = `${settingsPath}.imported`;
    const backup = deepseekBackupPath(dataDir, settingsPath);
    const raw = stringify(patchDeepseekFireworksSettings({ theme: "archive" }, { modelId: "auto" }));
    const snapshot = JSON.stringify({ settingsSnapshot: {
      existed: true, raw: "agent-default-model: { provider: example, model: example-model }\n",
    } });
    await mkdir(path.dirname(archive), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(archive, raw, { mode: 0o600 });
    await writeFile(backup, snapshot);
    const off = await runFireconnect(["deepseek", "off"], { HOME: home });
    assert.notEqual(off.code, 0);
    assert.match(off.stderr, /Did not recreate missing shared DeepSeek settings/);
    assert.equal(await readFile(archive, "utf8"), raw);
    assert.equal(await readFile(backup, "utf8"), snapshot);
  });

  it("keeps the patched import recoverable if a tracked patch fails cleanup", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-retry-import-"));
    const { settingsPath, dataDir } = deepseekPathsFor({ home });
    const archive = `${settingsPath}.imported`;
    const backup = deepseekBackupPath(dataDir, settingsPath);
    const patch = deepseekHomePatchPath(settingsPath);
    const original = { theme: "dark" };
    const raw = `# live archive comment\n${stringify(patchDeepseekFireworksSettings(original, { modelId: "auto" }))}`;
    await mkdir(path.dirname(archive), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(archive, raw, { mode: 0o600 });
    await writeFile(patch, "- id: [invalid\n", { mode: 0o600 });
    await writeFile(backup, JSON.stringify({
      settingsSnapshot: { existed: true, raw: stringify(original) },
      profilePatchSnapshots: { [patch]: { existed: true, raw: "[]\n" } },
    }));
    const off = () => runFireconnect(["deepseek", "off"], { HOME: home });
    const failed = await off();
    assert.notEqual(failed.code, 0);
    assert.match(failed.stderr, /DeepSeek profile patch/);
    assert.equal(await readFile(archive, "utf8"), raw);
    await writeFile(patch, "[]\n", { mode: 0o600 });
    const retried = await off();
    assert.equal(retried.code, 0, retried.stderr);
    assert.deepEqual(parse(await readFile(archive, "utf8")), original);
    await assert.rejects(readFile(settingsPath), { code: "ENOENT" });
    await assert.rejects(readFile(backup), { code: "ENOENT" });
  });

  it("migrates the current tracked patch model rather than the archived settings model", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-archived-model-"));
    const { settingsPath, credentialsPath, dataDir } = deepseekPathsFor({ home });
    const backup = deepseekBackupPath(dataDir, settingsPath);
    const patch = deepseekHomePatchPath(settingsPath);
    const original = { theme: "dark" };
    const missing = { existed: false, raw: "" };
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(`${settingsPath}.imported`, stringify(patchDeepseekFireworksSettings(original, { modelId: "auto" })), { mode: 0o600 });
    await writeFile(patch, stringify(patchDeepseekProfilePatchEntries([], { modelId: "glm-fast-latest" })), { mode: 0o600 });
    await writeFile(deepseekEnvPath(credentialsPath), "FIREWORKS_API_KEY=fw_test_archived_model\n", { mode: 0o600 });
    await writeFile(backup, JSON.stringify({
      settingsSnapshot: { existed: true, raw: stringify(original) },
      profilePatchSnapshots: { [patch]: missing },
      envSnapshot: missing,
    }));
    assert.equal(await migrateDeepseekProfileOnUpgrade(home), true);
    const entries = parse(await readFile(deepseekNexusProfile(settingsPath).patchPath, "utf8"));
    assert.equal(entries.find(({ id }) => id === "agent-default-model").config.model, "glm-fast-latest");
  });

  it("strips the owned imported route before forgetting an absent original settings file", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-imported-route-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const { settingsPath, credentialsPath, dataDir } = deepseekPathsFor({ home });
    const archive = `${settingsPath}.imported`;
    await mkdir(path.dirname(archive), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    const settings = patchDeepseekFireworksSettings({ theme: "dark" }, { modelId: "auto" });
    await writeFile(archive, stringify(settings));
    await writeFile(deepseekBackupPath(dataDir, settingsPath), JSON.stringify({ settingsSnapshot: { existed: false, raw: "" } }));
    const off = () => runFireconnect(["deepseek", "off"], { HOME: home });
    const first = await off();
    assert.equal(first.code, 0, first.stderr);
    assert.equal(await readFile(archive, "utf8"), "theme: dark\n");
    await writeFile(credentialsPath, "FIREWORKS_API_KEY: fw_test_other_profile\n", { mode: 0o600 });
    const second = await off();
    assert.equal(second.code, 0, second.stderr);
    assert.equal(await readFile(credentialsPath, "utf8"), "FIREWORKS_API_KEY: fw_test_other_profile\n");
  });

  it("does not let a writable import authorize deletion of a shared key", { skip: process.platform === "win32" }, async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-writable-import-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const { settingsPath, credentialsPath, dataDir } = deepseekPathsFor({ home });
    const archive = `${settingsPath}.imported`;
    const env = deepseekEnvPath(credentialsPath);
    const backup = deepseekBackupPath(dataDir, settingsPath);
    const missing = { existed: false, raw: "" };
    const snapshot = JSON.stringify({ settingsSnapshot: missing, envSnapshot: missing });
    const imported = stringify(patchDeepseekFireworksSettings({ theme: "dark" }, { modelId: "auto" }));
    const shared = "FIREWORKS_API_KEY=fw_test_other_profile\n";
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(archive, imported);
    await chmod(archive, 0o666);
    await writeFile(env, shared, { mode: 0o600 });
    await writeFile(backup, snapshot, { mode: 0o600 });
    const off = await runFireconnect(["deepseek", "off"], { HOME: home });
    assert.notEqual(off.code, 0);
    assert.match(off.stderr, /the backup has no matching legacy route/);
    assert.equal(await readFile(env, "utf8"), shared);
    assert.equal(await readFile(archive, "utf8"), imported);
    assert.equal(await readFile(backup, "utf8"), snapshot);

    await unlink(env);
    const withoutKey = await runFireconnect(["deepseek", "off"], { HOME: home });
    assert.notEqual(withoutKey.code, 0);
    assert.match(withoutKey.stderr, /Cannot verify the imported DeepSeek settings archive/);
    assert.equal(await readFile(archive, "utf8"), imported);
    assert.equal(await readFile(backup, "utf8"), snapshot);

    await chmod(archive, 0o600);
    const retried = await runFireconnect(["deepseek", "off"], { HOME: home });
    assert.equal(retried.code, 0, retried.stderr);
    assert.equal(await readFile(archive, "utf8"), "theme: dark\n");
    await assert.rejects(readFile(backup), { code: "ENOENT" });
  });

  it("recovers a renamed Nexus-patched preexisting settings file in place", async (t) => {
    for (const action of ["off", "uninstall", "upgrade"]) {
      const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-patched-import-"));
      t.after(() => rm(home, { recursive: true, force: true }));
      const { settingsPath, credentialsPath, dataDir } = deepseekPathsFor({ home });
      const original = { theme: "dark", "agent-default-model": { provider: "example", model: "example-model" } };
      const archive = `${settingsPath}.imported`;
      const backup = deepseekBackupPath(dataDir, settingsPath);
      const missing = { existed: false, raw: "" };
      const key = "fw_test_imported_archive";
      const header = "sk-test-owned-import";
      const patched = patchDeepseekFireworksSettings(original, {
        modelId: "auto", headers: { "x-openai-api-key": header },
      });
      await mkdir(path.dirname(archive), { recursive: true });
      await mkdir(dataDir, { recursive: true });
      await writeFile(archive, `# keep the archive comment\n${stringify(patched)}`, { mode: 0o600 });
      await writeFile(deepseekEnvPath(credentialsPath), `FIREWORKS_API_KEY=${key}\n`, { mode: 0o600 });
      const providerConfig = { openaiApiKey: header };
      await writeGlobalConfig(home, providerConfig);
      await writeFile(backup, JSON.stringify({ settingsSnapshot: { existed: true, raw: stringify(original) }, envSnapshot: missing }));
      if (action === "upgrade") {
        assert.equal(await migrateDeepseekProfileOnUpgrade(home), true);
        assert.equal(await readNexusDeepseekKey(settingsPath), key);
      } else {
        const result = await runFireconnect(action === "off" ? ["deepseek", "off"] : ["uninstall", "--force"], { HOME: home });
        assert.equal(result.code, 0, result.stderr);
      }
      await assert.rejects(readFile(settingsPath), { code: "ENOENT" });
      await assert.rejects(readFile(deepseekEnvPath(credentialsPath)), { code: "ENOENT" });
      const result = await readFile(archive, "utf8");
      assert.match(result, /^# keep the archive comment/m);
      assert.deepEqual(parse(result), original);
    }
  });

  it("does not recreate deleted settings containing another provider key on upgrade or reconnect", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-deleted-config-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const paths = deepseekPathsFor({ home });
    const { settingsPath, dataDir } = paths;
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const raw = stringify(patchDeepseekFireworksSettings({}, {
      modelId: "auto", headers: { "x-openai-api-key": "sk-test-deleted-settings" },
    }));
    const backup = JSON.stringify({ settingsSnapshot: { existed: true, raw } });
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(backupPath, backup);
    const message = /Did not recreate missing shared DeepSeek settings/;
    for (const recover of [
      () => migrateDeepseekProfileOnUpgrade(home),
      () => enableDeepseekFireworks({ ...paths, effectiveApiKey: "fw_test_reconnect_deleted_settings" }),
    ]) {
      await assert.rejects(recover, message);
      await assert.rejects(readFile(settingsPath), { code: "ENOENT" });
      await assert.rejects(readFile(`${settingsPath}.imported`), { code: "ENOENT" });
      assert.equal(await readFile(backupPath, "utf8"), backup);
    }
  });

  it("disconnects independently tracked patches and keys without replaying missing settings", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-tracked-import-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const { settingsPath, dataDir, credentialsPath } = deepseekPathsFor({ home });
    const envPath = deepseekEnvPath(credentialsPath);
    const patchPath = deepseekHomePatchPath(settingsPath);
    const archivePath = `${settingsPath}.imported`;
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const archive = stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" }));
    const missing = { existed: false, raw: "" };
    const backup = JSON.stringify({
      settingsSnapshot: { existed: true, raw: "theme: dark\n" },
      envSnapshot: missing,
      profilePatchSnapshots: { [patchPath]: missing },
    });
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(archivePath, archive);
    await writeFile(patchPath, stringify(patchDeepseekProfilePatchEntries([], { modelId: "auto" })));
    await writeFile(envPath, "FIREWORKS_API_KEY=fw_test_tracked_import\n");
    await writeFile(backupPath, backup);

    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.notEqual(off.code, 0);
    assert.match(off.stderr, /Did not recreate missing shared DeepSeek settings/);
    for (const file of [settingsPath, patchPath, envPath]) {
      await assert.rejects(readFile(file), { code: "ENOENT" });
    }
    assert.equal(await readFile(archivePath, "utf8"), archive);
    assert.equal(await readFile(backupPath, "utf8"), backup);
  });

  it("preserves original and newly added standalone comments when removing the only settings route", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-legacy-comments-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const { settingsPath, dataDir } = deepseekPathsFor({ home });
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    const liveComments = "# Original note\n# New note\n";
    const backupComments = "# Original note\n  # A note retained only in the backup\n# api_key: fw_test_deleted_comment\n";
    await writeFile(settingsPath, liveComments + stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" })));
    await writeFile(backupPath, JSON.stringify({ settingsSnapshot: { existed: true, raw: backupComments } }));

    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.notEqual(off.code, 0, off.stderr);
    assert.match(off.stderr, /Did not replay missing comments/);
    assert.equal(await readFile(settingsPath, "utf8"), "# Original note\n# New note\n");
    const retry = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.match(retry.stderr, /Did not replay missing comments/);
    assert.equal(JSON.parse(await readFile(backupPath, "utf8")).settingsSnapshot.raw, backupComments);

    await writeFile(settingsPath, stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" })));
    await writeFile(backupPath, JSON.stringify({ settingsSnapshot: { existed: true, raw: backupComments } }));
    const offWithoutLiveComments = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.notEqual(offWithoutLiveComments.code, 0, offWithoutLiveComments.stderr);
    assert.match(offWithoutLiveComments.stderr, /Did not replay missing comments/);
    await assert.rejects(readFile(settingsPath), { code: "ENOENT" });
    assert.equal(JSON.parse(await readFile(backupPath, "utf8")).settingsSnapshot.raw, backupComments);
  });

  it("warns about provider keys in a shared route even after the endpoint and credential reference change", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-unverified-headers-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const { settingsPath } = deepseekPathsFor({ home });
    const key = "sk-test-edited-shared-route";
    const settings = patchDeepseekFireworksSettings({}, { modelId: "auto", headers: { "x-openai-api-key": key } });
    const provider = settings["llm-pi-ai"].providers.fireworks;
    provider.apiKeyEnv = "EXAMPLE_PROVIDER_TOKEN";
    provider.baseURL = "https://example.test/v1";
    const raw = stringify(settings);
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await writeFile(settingsPath, raw);

    await assert.rejects(() => migrateDeepseekProfileOnUpgrade(home), /saved provider keys but no Nexus snapshot/);
    assert.equal(await readFile(settingsPath, "utf8"), raw);
  });

  it("preserves the legacy settings snapshot when the import archive is unrelated", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-unrelated-import-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const { settingsPath, dataDir } = deepseekPathsFor({ home });
    const importedPath = `${settingsPath}.imported`;
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const imported = "theme: light\n";
    const backup = JSON.stringify({ settingsSnapshot: { existed: true, raw: "theme: dark\n" } });
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(importedPath, imported);
    await writeFile(backupPath, backup);

    await assert.rejects(() => migrateDeepseekProfileOnUpgrade(home),
      /Did not recreate missing shared DeepSeek settings/);
    await assert.rejects(readFile(settingsPath), { code: "ENOENT" });
    assert.equal(await readFile(importedPath, "utf8"), imported);
    assert.equal(await readFile(backupPath, "utf8"), backup);
  });

  it("includes an unmigrated DeepSeek connection in uninstall cleanup", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-unmigrated-"));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    await mkdir(dataDir, { recursive: true });
    await writeFile(deepseekBackupPath(dataDir, settingsPath), JSON.stringify({
      settingsSnapshot: { existed: false, raw: "" },
    }));
    assert.ok((await listHarnessIdsToRestore({}, home)).includes("deepseek"));
  });

  it("queues a corrupt DeepSeek backup for per-harness uninstall error handling", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-corrupt-backup-"));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    await mkdir(dataDir, { recursive: true });
    await writeFile(deepseekBackupPath(dataDir, settingsPath), "{invalid");
    assert.ok((await listHarnessIdsToRestore({}, home)).includes("deepseek"));
  });

  it("migrates a recorded custom DeepSeek home after the default is turned off", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-custom-upgrade-"));
    const settingsPath = path.join(home, "custom", "settings.yaml");
    const dataDir = deepseekDataDir(home);
    const credentialsPath = deepseekCredentialsPath(home, { settingsPath });
    const envPath = deepseekEnvPath(credentialsPath);
    const key = "fw_test_custom";
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(settingsPath, stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" })));
    await writeFile(envPath, `FIREWORKS_API_KEY=${key}\n`);
    await writeFile(deepseekBackupPath(dataDir, settingsPath), JSON.stringify({
      settingsSnapshot: { existed: false, raw: "" },
      envSnapshot: { existed: false, raw: "" },
    }));
    await writeGlobalConfig(home, {
      harnesses: { deepseek: { enabled: true, provider: "fireworks", customPaths: [{ configPath: settingsPath }] } },
    });
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(off.code, 0, off.stderr);
    assert.equal(await migrateDeepseekProfileOnUpgrade(home), true);
    await assert.rejects(readFile(envPath), { code: "ENOENT" });
    assert.equal(await readNexusDeepseekKey(settingsPath), key);
  });

  it("migrates a legacy DeepSeek backup when its unrecorded data dir is supplied again", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-data-dir-"));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = path.join(home, "legacy-state");
    const envPath = deepseekEnvPath(deepseekCredentialsPath(home));
    const key = "fw_test_legacy_data_dir";
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir);
    await writeFile(settingsPath, stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" })));
    await writeFile(envPath, `FIREWORKS_API_KEY=${key}\n`);
    await writeFile(deepseekBackupPath(dataDir, settingsPath), JSON.stringify({
      settingsSnapshot: { existed: false, raw: "" },
      envSnapshot: { existed: false, raw: "" },
    }));
    await seedKeychainConfig(home, key);
    await writeGlobalConfig(home, { harnesses: { deepseek: { enabled: true, provider: "fireworks" } } });
    await assert.rejects(migrateDeepseekProfileOnUpgrade(home), /legacy Fireworks route and shared key but no Nexus snapshot/);
    assert.equal(await readFile(envPath, "utf8"), `FIREWORKS_API_KEY=${key}\n`);

    const refused = await runFireconnect(["deepseek", "on"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.notEqual(refused.code, 0);
    assert.match(refused.stderr, /still in shared DeepSeek credentials/);
    assert.equal(await readNexusDeepseekKey(settingsPath), "");
    assert.equal(await readFile(envPath, "utf8"), `FIREWORKS_API_KEY=${key}\n`);

    const on = await runFireconnect(["deepseek", "on", "--data-dir", dataDir], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(on.code, 0, on.stderr);
    await assert.rejects(readFile(envPath), { code: "ENOENT" });
    assert.equal(await readNexusDeepseekKey(settingsPath), key);
    assert.deepEqual((await readGlobalConfig(home)).harnesses.deepseek.customPaths, [{ configPath: settingsPath, dataDir }]);
  });

  it("finds a recorded data-dir-only backup on upgrade without the original flag", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-recorded-data-dir-"));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = path.join(home, "legacy-state");
    const envPath = deepseekEnvPath(deepseekCredentialsPath(home));
    const key = "fw_test_recorded_data_dir";
    const env = { HOME: home, FIREWORKS_API_KEY: "" };
    await seedKeychainConfig(home, key);
    const on = await runFireconnect(["deepseek", "on", "--data-dir", dataDir], env);
    assert.equal(on.code, 0, on.stderr);
    await mkdir(dataDir, { recursive: true });
    await writeFile(settingsPath, stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" })));
    await writeFile(envPath, `FIREWORKS_API_KEY=${key}\n`);
    await writeFile(deepseekBackupPath(dataDir, settingsPath), JSON.stringify({
      settingsSnapshot: { existed: false, raw: "" },
      envSnapshot: { existed: false, raw: "" },
    }));
    assert.equal(await migrateDeepseekProfileOnUpgrade(home), true);
    await assert.rejects(readFile(envPath), { code: "ENOENT" });
    assert.equal(await resolveDeepseekLaunchHome(settingsPath), deepseekNexusProfile(settingsPath).home);
    const off = await runFireconnect(["deepseek", "off", "--data-dir", dataDir], env);
    assert.equal(off.code, 0, off.stderr);
    assert.deepEqual((await readGlobalConfig(home)).harnesses.deepseek.customPaths ?? [], []);
  });

  it("blocks an already scoped key copied back to shared credentials even with no legacy route", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-shared-copy-"));
    const paths = deepseekPathsFor({ home });
    const key = "fw_test_scoped_shared_copy";
    await enableDeepseekFireworks({ ...paths, effectiveApiKey: key });
    const raw = `FIREWORKS_API_KEY: ${key}\n`;
    await writeFile(paths.credentialsPath, raw);
    await assert.rejects(migrateDeepseekProfileOnUpgrade(home), /still in shared DeepSeek credentials/);
    await assert.rejects(resolveDeepseekLaunchHome(paths.settingsPath), /still in shared DeepSeek credentials/);
    assert.equal(await readFile(paths.credentialsPath, "utf8"), raw);
    assert.equal(await readNexusDeepseekKey(paths.settingsPath), key);
  });

  it("keeps the current scoped key when its proposed replacement is already shared", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-rotation-shared-key-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const paths = deepseekPathsFor({ home });
    const oldKey = "fw_test_old_scoped";
    const newKey = "fw_test_new_shared";
    await enableDeepseekFireworks({ ...paths, effectiveApiKey: oldKey });
    const envPath = deepseekEnvPath(paths.credentialsPath);
    const raw = `FIREWORKS_API_KEY=${newKey} # already shared\n`;
    await writeFile(envPath, raw);
    await assert.rejects(refreshDeepseekGatewayKey({ settingsPath: paths.settingsPath, fireworksKey: newKey }),
      /still in shared DeepSeek credentials/);
    assert.equal(await readNexusDeepseekKey(paths.settingsPath), oldKey);
    assert.equal(await resolveDeepseekLaunchHome(paths.settingsPath), deepseekNexusProfile(paths.settingsPath).home);
    assert.equal(await readFile(envPath, "utf8"), raw);
  });

  it("does not rotate a scoped key while the same key still has an unresolved legacy copy", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-rotation-unresolved-copy-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const paths = deepseekPathsFor({ home });
    const { settingsPath, credentialsPath } = paths;
    const oldKey = "fw_test_legacy_and_scoped";
    await enableDeepseekFireworks({ ...paths, effectiveApiKey: oldKey });
    const envPath = deepseekEnvPath(credentialsPath);
    const raw = `FIREWORKS_API_KEY=${oldKey}\n`;
    await writeFile(settingsPath, stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" })));
    await writeFile(envPath, raw);
    const { unconfirmed } = await syncBakedKeys(home, "fw_test_pending_rotation");
    assert.ok(unconfirmed.some(({ label }) => label === "DeepSeek Harness"));
    assert.equal(await readNexusDeepseekKey(settingsPath), oldKey);
    assert.equal(await readFile(envPath, "utf8"), raw);
  });

  it("refuses to scope a key the legacy snapshot would keep shared", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-retained-key-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const paths = deepseekPathsFor({ home });
    const { settingsPath, credentialsPath, dataDir } = paths;
    const profile = deepseekNexusProfile(settingsPath);
    const key = "fw_test_retained_shared_key";
    const settings = stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" }));
    const credentials = `FIREWORKS_API_KEY: ${key}\n`;
    const envPath = deepseekEnvPath(credentialsPath);
    const env = `FIREWORKS_API_KEY=${key}\n`;
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const missing = { existed: false, raw: "" };
    const backup = JSON.stringify({
      settingsSnapshot: missing, envSnapshot: missing,
      credentialsSnapshot: { existed: true, raw: credentials },
    });
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    for (const [file, raw] of [[settingsPath, settings], [credentialsPath, credentials], [envPath, env], [backupPath, backup]]) {
      await writeFile(file, raw);
    }
    const shared = /still in shared DeepSeek credentials/;
    await assert.rejects(enableDeepseekFireworks({ ...paths, effectiveApiKey: key }), shared);
    await assert.rejects(migrateDeepseekProfileOnUpgrade(home), shared);
    await assert.rejects(readFile(profile.patchPath), { code: "ENOENT" });
    assert.equal(await readNexusDeepseekKey(settingsPath), "");
    for (const [file, raw] of [[settingsPath, settings], [credentialsPath, credentials], [envPath, env], [backupPath, backup]]) {
      assert.equal(await readFile(file, "utf8"), raw);
    }

    const newKey = "fw_test_distinct_scoped_key";
    await enableDeepseekFireworks({ ...paths, effectiveApiKey: newKey });
    assert.equal(await readNexusDeepseekKey(settingsPath), newKey);
    assert.equal(await resolveDeepseekLaunchHome(settingsPath), profile.home);
    assert.equal(await readFile(credentialsPath, "utf8"), credentials);
    await assert.rejects(readFile(envPath), { code: "ENOENT" });
  });

  it("blocks shared dotenv keys followed by inline comments without modifying the file", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-dotenv-comment-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const paths = deepseekPathsFor({ home });
    const envPath = deepseekEnvPath(paths.credentialsPath);
    const profile = deepseekNexusProfile(paths.settingsPath);
    const backupPath = deepseekBackupPath(paths.dataDir, paths.settingsPath);
    const key = "fw_test_dotenv_comment";
    const shared = /still in shared DeepSeek credentials/;
    const quotedHash = `FIREWORKS_API_KEY="${key}#different" # note\n`;
    await mkdir(path.dirname(envPath), { recursive: true });
    await writeFile(envPath, quotedHash);
    await enableDeepseekFireworks({ ...paths, effectiveApiKey: key });
    assert.equal(await resolveDeepseekLaunchHome(paths.settingsPath), profile.home);

    for (const raw of [`FIREWORKS_API_KEY=${key} # note\n`, `export\tFIREWORKS_API_KEY='${key}' # note\r\n`]) {
      await writeFile(envPath, raw);
      await assert.rejects(enableDeepseekFireworks({ ...paths, effectiveApiKey: key }), shared);
      await assert.rejects(resolveDeepseekLaunchHome(paths.settingsPath), shared);
      await assert.rejects(migrateDeepseekProfileOnUpgrade(home), shared);
      assert.equal(await readFile(envPath, "utf8"), raw);
    }

    const raw = await readFile(envPath, "utf8");
    await mkdir(paths.dataDir, { recursive: true });
    const backup = JSON.stringify({ envSnapshot: { existed: true, raw } });
    await writeFile(backupPath, backup);
    await assert.rejects(enableDeepseekFireworks({ ...paths, effectiveApiKey: key }), shared);
    await assert.rejects(migrateDeepseekProfileOnUpgrade(home), shared);
    assert.equal(await readFile(envPath, "utf8"), raw);
    assert.equal(await readFile(backupPath, "utf8"), backup);
  });

  for (const withCredentials of [false, true]) {
    it(`migrates a legacy dotenv key with an inline comment ${withCredentials ? "and a matching credential" : "alone"}`, async (t) => {
      const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-legacy-dotenv-"));
      t.after(() => rm(home, { recursive: true, force: true }));
      const paths = deepseekPathsFor({ home });
      const envPath = deepseekEnvPath(paths.credentialsPath);
      const key = "fw_test_legacy_dotenv";
      const missing = { existed: false, raw: "" };
      await mkdir(path.dirname(envPath), { recursive: true });
      await mkdir(paths.dataDir, { recursive: true });
      await writeFile(paths.settingsPath, stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" })));
      await writeFile(envPath, `OTHER=keep\r\nexport\tFIREWORKS_API_KEY='${key}' # note\r\n`, { mode: 0o600 });
      if (withCredentials) {
        await writeFile(paths.credentialsPath, `FIREWORKS_API_KEY: ${key}\n`, { mode: 0o600 });
      }
      await writeFile(deepseekBackupPath(paths.dataDir, paths.settingsPath), JSON.stringify({
        settingsSnapshot: missing, envSnapshot: missing, credentialsSnapshot: missing,
      }));

      assert.equal(await migrateDeepseekProfileOnUpgrade(home), true);
      assert.equal(await readNexusDeepseekKey(paths.settingsPath), key);
      assert.equal(await readFile(envPath, "utf8"), "OTHER=keep\r\n");
      await assert.rejects(readFile(paths.credentialsPath), { code: "ENOENT" });
    });
  }

  it("migrates a BOM-prefixed dotenv export and preserves the remaining text", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-bom-env-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const paths = deepseekPathsFor({ home });
    const envPath = deepseekEnvPath(paths.credentialsPath);
    const missing = { existed: false, raw: "" };
    await mkdir(path.dirname(envPath), { recursive: true });
    await mkdir(paths.dataDir, { recursive: true });
    await writeFile(paths.settingsPath, stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" })));
    await writeFile(envPath, "\uFEFFexport FIREWORKS_API_KEY=fw_test_bom_env\r\nOTHER=keep\r\n", { mode: 0o600 });
    await writeFile(deepseekBackupPath(paths.dataDir, paths.settingsPath), JSON.stringify({
      settingsSnapshot: missing, envSnapshot: missing,
    }));
    assert.equal(await migrateDeepseekProfileOnUpgrade(home), true);
    assert.equal(await readNexusDeepseekKey(paths.settingsPath), "fw_test_bom_env");
    assert.equal(await readFile(envPath, "utf8"), "\uFEFFOTHER=keep\r\n");
  });

  for (const withKey of [false, true]) {
    it(`does not migrate a dotenv assignment inside an unrelated multiline value (real key: ${withKey})`, async (t) => {
      const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-multiline-env-"));
      t.after(() => rm(home, { recursive: true, force: true }));
      const paths = deepseekPathsFor({ home });
      const envPath = deepseekEnvPath(paths.credentialsPath);
      const raw = 'OTHER="value\r\nFIREWORKS_API_KEY=fw_test_unrelated_token\r\nend"\r\n';
      const missing = { existed: false, raw: "" };
      await mkdir(path.dirname(envPath), { recursive: true });
      await mkdir(paths.dataDir, { recursive: true });
      await writeFile(paths.settingsPath, stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" })));
      await writeFile(envPath, raw + (withKey ? "FIREWORKS_API_KEY=fw_test_actual_key\r\n" : ""), { mode: 0o600 });
      await writeFile(deepseekBackupPath(paths.dataDir, paths.settingsPath), JSON.stringify({
        settingsSnapshot: missing, envSnapshot: missing,
      }));
      if (withKey) {
        assert.equal(await migrateDeepseekProfileOnUpgrade(home), true);
        assert.equal(await readNexusDeepseekKey(paths.settingsPath), "fw_test_actual_key");
      } else {
        await assert.rejects(migrateDeepseekProfileOnUpgrade(home), /No Fireworks API key found/);
        await assert.rejects(readFile(deepseekNexusProfile(paths.settingsPath).credentialsPath), { code: "ENOENT" });
      }
      assert.equal(await readFile(envPath, "utf8"), raw);
    });
  }

  it("preserves a reformatted preexisting empty credential store when removing the legacy key", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-reformatted-credentials-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const paths = deepseekPathsFor({ home });
    await mkdir(path.dirname(paths.settingsPath), { recursive: true });
    await mkdir(paths.dataDir, { recursive: true });
    await writeFile(paths.settingsPath, stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" })));
    await writeFile(paths.credentialsPath, "FIREWORKS_API_KEY: fw_test_legacy\n\n# keep this note\n", { mode: 0o600 });
    await writeFile(deepseekBackupPath(paths.dataDir, paths.settingsPath), JSON.stringify({
      settingsSnapshot: { existed: false, raw: "" }, credentialsSnapshot: { existed: true, raw: "{}\n" },
    }));
    await disableDeepseekFireworks(paths);
    const remaining = await readFile(paths.credentialsPath, "utf8");
    assert.deepEqual(parse(remaining), {});
    assert.match(remaining, /# keep this note/);
  });

  it("requires explicit recovery when a legacy dotenv migration would retain a different shared Fireworks key", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-mixed-ownership-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const paths = deepseekPathsFor({ home });
    const envPath = deepseekEnvPath(paths.credentialsPath);
    const backupPath = deepseekBackupPath(paths.dataDir, paths.settingsPath);
    const missing = { existed: false, raw: "" };
    const credential = "FIREWORKS_API_KEY: fw_test_prior_store\n";
    const env = "FIREWORKS_API_KEY=fw_test_owned_env # legacy\n";
    const settings = stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" }));
    const backup = JSON.stringify({
      settingsSnapshot: missing, envSnapshot: missing,
      credentialsSnapshot: { existed: true, raw: credential },
    });
    await mkdir(path.dirname(envPath), { recursive: true });
    await mkdir(paths.dataDir, { recursive: true });
    await writeFile(paths.settingsPath, settings);
    await writeFile(envPath, env, { mode: 0o600 });
    await writeFile(paths.credentialsPath, credential, { mode: 0o600 });
    await writeFile(backupPath, backup);

    await assert.rejects(migrateDeepseekProfileOnUpgrade(home), /A Fireworks key from before Nexus setup is still in shared DeepSeek credentials/);
    assert.equal(await readNexusDeepseekKey(paths.settingsPath), "");
    assert.equal(await readFile(envPath, "utf8"), env);
    assert.equal(await readFile(paths.credentialsPath, "utf8"), credential);
    assert.equal(await readFile(paths.settingsPath, "utf8"), settings);
    assert.equal(await readFile(backupPath, "utf8"), backup);
  });

  it("does not migrate a route to the signed-in account when the legacy keys are unattributed", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-unchanged-key-"));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const credentialsPath = deepseekCredentialsPath(home);
    const envPath = deepseekEnvPath(credentialsPath);
    const credentials = "FIREWORKS_API_KEY: fw_test_existing\n";
    const env = "FIREWORKS_API_KEY=fw_test_existing\n";
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(settingsPath, stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" })));
    await writeFile(credentialsPath, credentials);
    await writeFile(envPath, env);
    await writeFile(deepseekBackupPath(dataDir, settingsPath), JSON.stringify({
      settingsSnapshot: { existed: false, raw: "" },
      credentialsSnapshot: { existed: true, raw: credentials },
      envSnapshot: { existed: true, raw: env },
    }));
    await writeGlobalConfig(home, { harnesses: { deepseek: { enabled: true, provider: "fireworks" } } });
    const settingsBefore = await readFile(settingsPath, "utf8");
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const backupBefore = await readFile(backupPath, "utf8");
    await assert.rejects(migrateDeepseekProfileOnUpgrade(home), /Cannot verify the legacy DeepSeek route uses the signed-in Nexus account/);
    assert.equal(await readFile(settingsPath, "utf8"), settingsBefore);
    assert.equal(await readFile(backupPath, "utf8"), backupBefore);
    await seedKeychainConfig(home, "fw_test_stored");
    await assert.rejects(migrateDeepseekProfileOnUpgrade(home), /Cannot verify the legacy DeepSeek route uses the signed-in Nexus account/);
    assert.equal(await readNexusDeepseekKey(settingsPath), "");
    assert.equal(await readFile(settingsPath, "utf8"), settingsBefore);
    assert.equal(await readFile(backupPath, "utf8"), backupBefore);
    assert.equal(await readFile(credentialsPath, "utf8"), credentials);
    assert.equal(await readFile(envPath, "utf8"), env);
  });

  it("does not reconnect a keyless legacy route using the signed-in account key during upgrade", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-keyless-migration-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const credentialsPath = deepseekCredentialsPath(home);
    const envPath = deepseekEnvPath(credentialsPath);
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const missing = { existed: false, raw: "" };
    const settings = stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" }));
    const backup = JSON.stringify({ settingsSnapshot: missing, envSnapshot: missing, credentialsSnapshot: missing });
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(settingsPath, settings);
    await writeFile(envPath, "FIREWORKS_API_KEY=fw_test_deleted_legacy\n");
    await writeFile(credentialsPath, "FIREWORKS_API_KEY: fw_test_deleted_legacy\n");
    await writeFile(backupPath, backup);
    await unlink(envPath);
    await unlink(credentialsPath);
    await seedKeychainConfig(home, "fw_test_other_account");

    await assert.rejects(migrateDeepseekProfileOnUpgrade(home), /No Fireworks API key found/);
    assert.equal(await readNexusDeepseekKey(settingsPath), "");
    await assert.rejects(readFile(deepseekNexusProfile(settingsPath).patchPath), { code: "ENOENT" });
    assert.equal(await readFile(settingsPath, "utf8"), settings);
    await assert.rejects(readFile(envPath), { code: "ENOENT" });
    await assert.rejects(readFile(credentialsPath), { code: "ENOENT" });
    assert.equal(await readFile(backupPath, "utf8"), backup);
  });

  it("warns about a migrated scoped key at logout even without an enabled flag", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-stored-key-"));
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const missing = { existed: false, raw: "" };
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(settingsPath, stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" })));
    await writeFile(deepseekEnvPath(deepseekCredentialsPath(home)), "FIREWORKS_API_KEY=fw_test_stored\n");
    await writeFile(deepseekBackupPath(dataDir, settingsPath), JSON.stringify({ settingsSnapshot: missing, envSnapshot: missing }));
    await seedKeychainConfig(home, "fw_test_stored");
    assert.equal(await migrateDeepseekProfileOnUpgrade(home), true);
    assert.equal(await readNexusDeepseekKey(settingsPath), "fw_test_stored");
    assert.equal((await readGlobalConfig(home)).harnesses.deepseek?.enabled, undefined);

    const env = { HOME: home, DSH_HOME: path.join(home, "other-deepseek-home"), FIREWORKS_API_KEY: "" };
    const logout = await runFireconnect(["logout"], env);
    assert.equal(logout.code, 0, logout.stderr);
    assert.match(logout.stdout, /DeepSeek Harness \(dsh\) still has a copy of the key/);
    assert.match(logout.stdout, /nexus deepseek off/);
    if (process.platform === "win32") {
      assert.ok(logout.stdout.includes(`Settings path: ${JSON.stringify(settingsPath)}`));
      assert.doesNotMatch(logout.stdout, /nexus deepseek off --config-path/);
    } else {
      assert.ok(logout.stdout.includes(`nexus deepseek off ${pathOverrideFlags({ configPath: settingsPath })}`));
    }
    assert.doesNotMatch(logout.stdout, /fw_test_stored/);
    assert.equal(await readNexusDeepseekKey(settingsPath), "fw_test_stored");
    const off = await runFireconnect(["deepseek", "off", "--config-path", settingsPath], env);
    assert.equal(off.code, 0, off.stderr);
    assert.equal(await readNexusDeepseekKey(settingsPath), "");
  });

  it("shows Windows logout settings paths separately from the disconnect command", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-windows-logout-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const configPath = path.join(home, "workspace & notes", "settings.yaml");
    const dataDir = path.join(home, "data & archives");
    await enableDeepseekFireworks({ ...deepseekPathsFor({ home, configPath, dataDir }), effectiveApiKey: "fw_test_windows_logout" });
    await writeGlobalConfig(home, { harnesses: { deepseek: { enabled: false, customPaths: [{ configPath, dataDir }] } } });
    const log = t.mock.method(console, "log", () => {});
    await runLogoutCommand({ home, platform: "win32" }, { tty: false });
    const lines = log.mock.calls.map(({ arguments: [line] }) => String(line));
    const message = lines.find((line) => line.includes("Settings path:"));
    assert.ok(message, lines.join("\n"));
    assert.match(message, /nexus deepseek off.*specify the original --config-path/);
    assert.ok(message.includes(`Settings path: ${JSON.stringify(configPath)}; data directory: ${JSON.stringify(dataDir)}`));
    assert.doesNotMatch(message, /nexus deepseek off --config-path/);
  });

  it("reports an unreadable DeepSeek claim on off, logout, and uninstall without changing the profile", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-unreadable-claim-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const ambient = path.join(home, "ambient");
    const configPath = path.join(ambient, "settings.yaml");
    const paths = deepseekPathsFor({ home, configPath });
    const profile = deepseekNexusProfile(configPath);
    await enableDeepseekFireworks({ ...paths, installationHome: home, effectiveApiKey: "fw_test_unreadable_claim" });
    const credentials = await readFile(profile.credentialsPath, "utf8");
    const patch = await readFile(profile.patchPath, "utf8");
    const oversized = 16 * 1024 * 1024 + 1;
    await truncate(profile.ownerPath, oversized);
    const env = { HOME: home, DSH_HOME: ambient, FIREWORKS_API_KEY: "" };
    const note = /Nexus left the DeepSeek profile at .* in place because it could not read its owner marker\./g;
    const off = await runFireconnect(["deepseek", "off", "--config-path", configPath], env);
    assert.notEqual(off.code, 0);
    assert.equal((off.stderr.match(note) ?? []).length, 1, off.stderr);

    await writeGlobalConfig(home, { harnesses: { deepseek: { enabled: true, provider: "fireworks", customPaths: [{ configPath }] } } });
    const logout = await runFireconnect(["logout"], env);
    assert.equal(logout.code, 0, logout.stderr);
    assert.equal((logout.stderr.match(note) ?? []).length, 1, logout.stderr);

    await writeGlobalConfig(home, { harnesses: { deepseek: { enabled: false, customPaths: [] } } });
    const uninstall = await runFireconnect(["uninstall", "--force"], env);
    assert.equal(uninstall.code, 0, uninstall.stderr);
    assert.equal((uninstall.stderr.match(note) ?? []).length, 1, uninstall.stderr);
    assert.equal(await readFile(profile.credentialsPath, "utf8"), credentials);
    assert.equal(await readFile(profile.patchPath, "utf8"), patch);
    assert.equal((await stat(profile.ownerPath)).size, oversized);
  });

  it("reports the real refusal when off, logout, or uninstall leaves an unsafe DeepSeek profile in place", { skip: process.platform === "win32" }, async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-unsafe-claim-"));
    const ambient = path.join(home, "ambient");
    const configPath = path.join(ambient, "settings.yaml");
    const profile = deepseekNexusProfile(configPath);
    t.after(async () => {
      await chmod(profile.dir, 0o700).catch(() => {});
      await rm(home, { recursive: true, force: true });
    });
    await enableDeepseekFireworks({ ...deepseekPathsFor({ home, configPath }), installationHome: home, effectiveApiKey: "fw_test_unsafe_claim" });
    const credentials = await readFile(profile.credentialsPath, "utf8");
    const patch = await readFile(profile.patchPath, "utf8");
    const marker = await readFile(profile.ownerPath, "utf8");
    await chmod(profile.dir, 0o770);
    const env = { HOME: home, DSH_HOME: ambient, FIREWORKS_API_KEY: "" };
    const note = /Nexus left the DeepSeek profile at .* in place .*: The Nexus DeepSeek profile directories must be owned by you and not writable by other users\./g;

    const off = await runFireconnect(["deepseek", "off", "--config-path", configPath], env);
    assert.notEqual(off.code, 0);
    assert.equal((off.stderr.match(note) ?? []).length, 1, off.stderr);

    await writeGlobalConfig(home, { harnesses: { deepseek: { enabled: false, customPaths: [{ configPath }] } } });
    const events = [];
    t.mock.method(console, "log", (line) => events.push(String(line)));
    t.mock.method(console, "warn", (line) => events.push(String(line)));
    await runLogoutCommand({ home }, { tty: false });
    const output = events.join("\n");
    assert.equal((output.match(note) ?? []).length, 1, output);
    const completed = events.findIndex((line) => line.startsWith("Not signed in"));
    const warning = events.findIndex((line) => line.includes("Nexus left the DeepSeek profile"));
    assert.ok(completed >= 0 && warning > completed, output);

    await writeGlobalConfig(home, { harnesses: { deepseek: { enabled: false, customPaths: [] } } });
    const uninstall = await runFireconnect(["uninstall", "--force"], env);
    assert.equal(uninstall.code, 0, uninstall.stderr);
    assert.equal((uninstall.stderr.match(note) ?? []).length, 1, uninstall.stderr);
    assert.equal(await readFile(profile.credentialsPath, "utf8"), credentials);
    assert.equal(await readFile(profile.patchPath, "utf8"), patch);
    assert.equal(await readFile(profile.ownerPath, "utf8"), marker);
  });

  it("prints unreadable DeepSeek claim notes only after logout completes", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-logout-notes-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const paths = deepseekPathsFor({ home });
    const key = "fw_test_logout_claim_note";
    await enableDeepseekFireworks({ ...paths, installationHome: home, effectiveApiKey: key });
    await truncate(deepseekNexusProfile(paths.settingsPath).ownerPath, 16 * 1024 * 1024 + 1);
    await persistApiKeyToKeychain(home, key);
    await writeMintedKeyState(home, {
      keyId: "example-key",
      userName: "accounts/example-account/users/example-user",
      displayName: "example-key",
    });
    const events = [];
    t.mock.method(console, "log", (line) => events.push(String(line)));
    t.mock.method(console, "warn", (line) => events.push(String(line)));
    const matches = (line) => line.includes("because it could not read its owner marker.");
    const attempt = (logOutAnyway) => runLogoutCommand({ home }, {
      tty: true,
      confirm: async (question) => {
        assert.ok(!events.some(matches), "the claim note must not precede a logout prompt");
        return question.startsWith("Revoke it too?") || logOutAnyway;
      },
      revokeKey: async () => ({ ok: false, failure: "revocation failed" }),
    });

    await assert.rejects(attempt(false), /Your stored key and revoke record were kept/);
    assert.ok(!events.some(matches), "an aborted logout must not print the claim note");
    events.length = 0;
    await attempt(true);
    assert.equal(events.filter(matches).length, 1);
    const loggedOut = events.findIndex((line) => line.startsWith("Logged out"));
    assert.ok(loggedOut >= 0 && loggedOut < events.findIndex(matches), events.join("\n"));
  });

  it("warns after logout when a claimed DeepSeek credential store cannot be read", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-logout-store-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const paths = deepseekPathsFor({ home });
    const profile = deepseekNexusProfile(paths.settingsPath);
    const key = "fw_test_logout_store_note";
    await enableDeepseekFireworks({ ...paths, installationHome: home, effectiveApiKey: key });
    const unreadable = "NEXUS_DSH_FIREWORKS_API_KEY: [synthetic-malformed-data\n";
    await writeFile(profile.credentialsPath, unreadable);
    await persistApiKeyToKeychain(home, key);
    const events = [];
    t.mock.method(console, "log", (line) => events.push(String(line)));
    t.mock.method(console, "warn", (line) => events.push(String(line)));

    await runLogoutCommand({ home }, { tty: false });

    const loggedOut = events.findIndex((line) => line.startsWith("Logged out"));
    const notes = events.filter((line) => line.includes("because it could not read its credential store."));
    assert.equal(notes.length, 1, events.join("\n"));
    assert.ok(loggedOut >= 0 && loggedOut < events.indexOf(notes[0]), events.join("\n"));
    assert.ok(!events.some((line) => line.includes("synthetic-malformed-data")));
    assert.equal(await readFile(profile.credentialsPath, "utf8"), unreadable);
  });

  it("stops reconnect on a transient provider-header read failure without replacing manual keys", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-reconnect-headers-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const paths = deepseekPathsFor({ home });
    const profile = deepseekNexusProfile(paths.settingsPath);
    const key = "fw_test_reconnect_existing";
    await enableDeepseekFireworks({
      ...paths, installationHome: home, effectiveApiKey: key, headers: { "x-anthropic-api-key": "synthetic-manual-key" },
    });
    const previous = await readFile(profile.patchPath, "utf8");
    assert.match(previous, /synthetic-manual-key/);
    const realOpen = fs.promises.open;
    let failed = false;
    const open = t.mock.method(fs.promises, "open", async (file, ...args) => {
      if (file === profile.patchPath && !failed) {
        failed = true;
        throw new Error("synthetic provider-header read failure");
      }
      return realOpen(file, ...args);
    });
    syncBuiltinESMExports();
    try {
      const enable = t.mock.fn();
      await assert.rejects(engineOn({
        id: "deepseek",
        paths: deepseekPathsFor,
        firerouter: deepseek.firerouter,
        readByokEnv: (ctx) => deepseek.readByokEnv(ctx),
        resolveOnKey: async () => ({ effectiveKey: key }),
        enable,
      }, { home, apiKeyFromFlag: true, main: "auto", quiet: true }), /synthetic provider-header read failure/);
      assert.equal(failed, true);
      assert.equal(enable.mock.callCount(), 0);
      assert.equal(await readFile(profile.patchPath, "utf8"), previous);
    } finally {
      open.mock.restore();
      syncBuiltinESMExports();
    }
  });

  it("normalizes equivalent logout homes and keeps an explicit home when HOME is unset", { skip: process.platform === "win32" }, async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-logout-home-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const paths = deepseekPathsFor({ home });
    await enableDeepseekFireworks({ ...paths, installationHome: home, effectiveApiKey: "fw_test_logout_normalized_home" });
    const log = t.mock.method(console, "log", () => {});
    const previousHome = process.env.HOME;
    try {
      process.env.HOME = home + path.sep;
      await runLogoutCommand({ home }, { tty: false });
      delete process.env.HOME;
      await runLogoutCommand({ home }, { tty: false });
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
    }
    const hints = log.mock.calls.map(({ arguments: [line] }) => String(line)).filter((line) => line.includes("To remove the copy:"));
    const flags = pathOverrideFlags({ configPath: paths.settingsPath });
    assert.equal(hints.length, 2);
    assert.ok(hints[0].includes(`nexus deepseek off ${flags}`), hints[0]);
    assert.ok(hints[1].includes(`nexus deepseek off --home ${shellQuote(home)} ${flags}`), hints[1]);
  });

  it("prints a working logout cleanup command for a separately selected Nexus home", { skip: process.platform === "win32" }, async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-logout-override-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const owner = path.join(home, "owner home");
    await mkdir(owner);
    const configPath = path.join(home, "shared", "settings.yaml");
    const env = { HOME: home, FIREWORKS_API_KEY: "" };
    await seedKeychainConfig(owner, "fw_test_logout_with_home");
    const on = await runFireconnect(["deepseek", "on", "--home", owner, "--config-path", configPath], env);
    assert.equal(on.code, 0, on.stderr);
    const logout = await runFireconnect(["logout", "--home", owner], env);
    assert.equal(logout.code, 0, logout.stderr);
    assert.ok(logout.stdout.includes(`nexus deepseek off --home '${owner}' ${pathOverrideFlags({ configPath })}`));
    const off = await runFireconnect(["deepseek", "off", "--home", owner, "--config-path", configPath], env);
    assert.equal(off.code, 0, off.stderr);
    assert.equal(await readNexusDeepseekKey(configPath), "");
  });
});
