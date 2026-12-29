import { chmod, mkdir, readFile, rename, stat, symlink, truncate, unlink, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DROID_MAX_BACKUP_BYTES,
  DROID_NEXUS_ID_PREFIX,
  disableDroidFireworks,
  droidBackupPath,
  droidDataDir,
  droidHoldsKey,
  droidKeyHelperCommand,
  droidModelId,
  droidRowId,
  droidRowIds,
  droidSettingsPath,
  enableDroidFireworks,
  inspectDroidBackup,
  parseDroidSettings,
  reapplyDroidKeyHelperOnUpgrade,
  refreshDroidGatewayKey,
  removeDroidSavedProviderKeys,
  retireDroidBackup,
} from "../../../lib/harnesses/droid/core.mjs";
import {
  DROID_KEY_HELPER_FAILURE,
  DROID_KEY_HELPER_MOVED_NOTE,
  nexusDroidKeyHelperCommand,
} from "../../../lib/harnesses/droid/key-helper.mjs";
import { claudeKeyHelperParts } from "../../../lib/harnesses/claude/key-helper.mjs";
import { readGlobalConfig, setHarnessEnabled, writeGlobalConfig } from "../../../lib/config/global-config.mjs";
import { HARNESS } from "../../../lib/harness/id.mjs";
import { removeSavedProviderKeysFromHarnesses, syncBakedKeys } from "../../../lib/keys/sync.mjs";
import { isHarnessRouted } from "../../../lib/harness/engine.mjs";
import droidAdapter from "../../../lib/harnesses/droid/index.mjs";
import { IS_WINDOWS, itIfPosix, itIfSymlinks, runFireconnect, withTempHome, withTempHomeEnv } from "../../helpers.mjs";

const KEY = "fw_test_key_12345";
const TELEMETRY = { "X-Title": "Factory Droid", "HTTP-Referer": "nexus/v0.12.7" };
const USER_ROW = {
  model: "example-openai-model",
  displayName: "My OpenAI",
  baseUrl: "https://api.example.com/v1",
  apiKey: "example-user-key",
  provider: "openai",
};
const ORIGINAL = [
  "{",
  "  // my Factory setup",
  '  "model": "example-builtin-model",',
  `  "customModels": [${JSON.stringify(USER_ROW)}],`,
  '  "autonomyLevel": "medium"',
  "}",
  "",
].join("\n");
const CATALOG = [
  "auto",
  "accounts/fireworks/routers/example-router",
  "accounts/fireworks/models/example-model-a",
];

function pathsIn(home) {
  return { settingsPath: droidSettingsPath(home), dataDir: droidDataDir(home) };
}

async function seed(home, raw = ORIGINAL) {
  const paths = pathsIn(home);
  await mkdir(path.dirname(paths.settingsPath), { recursive: true });
  if (raw !== null) {
    await writeFile(paths.settingsPath, raw);
    await chmod(paths.settingsPath, 0o644);
  }
  return paths;
}

async function readSettings(settingsPath) {
  return parseDroidSettings(await readFile(settingsPath, "utf8"));
}

function nexusRows(settings) {
  return settings.customModels.filter((row) => row.id?.startsWith(DROID_NEXUS_ID_PREFIX));
}

async function on(paths, extra = {}) {
  return enableDroidFireworks({
    ...paths,
    effectiveApiKey: KEY,
    headers: TELEMETRY,
    catalogModelIds: CATALOG,
    catalogAvailable: true,
    ...extra,
  });
}

describe("Factory Droid core", () => {
  it("uses the bare Neon ID in the pinned model row", async () => {
    await withTempHomeEnv("droid-neon", async (home) => {
      const paths = await seed(home);
      const modelId = "gemini-4-neon";
      const first = await on(paths, { modelId, catalogModelIds: [], catalogAvailable: false });
      assert.equal(first.model, modelId);
      const config = await readSettings(paths.settingsPath);
      const row = nexusRows(config).find((row) => row.id === config.model);
      assert.equal(row.model, modelId);
      assert.equal(row.noImageSupport, false);

      row.model = `accounts/fireworks/models/${modelId}`;
      await writeFile(paths.settingsPath, JSON.stringify(config));
      await on(paths, { catalogModelIds: [], catalogAvailable: false });
      const migrated = await readSettings(paths.settingsPath);
      assert.deepEqual(nexusRows(migrated).map((entry) => entry.model), [modelId]);
    });
  });

  it("keeps the Neon picker row when re-enabling with a catalog that omits it", async () => {
    await withTempHomeEnv("droid-neon-picker", async (home) => {
      const paths = await seed(home);
      const modelId = "gemini-4-neon";
      await on(paths, { modelId });
      const selected = CATALOG[2];
      await on(paths, { modelId: selected });
      const config = await readSettings(paths.settingsPath);
      assert.equal(config.model, droidRowId(selected));
      assert.ok(nexusRows(config).some((row) => row.model === modelId));
    });
  });

  it("does not move foreign headers to a rebuilt Neon picker row", async () => {
    await withTempHomeEnv("droid-neon-foreign", async (home) => {
      const paths = await seed(home);
      const modelId = "gemini-4-neon";
      await on(paths, { modelId });
      const config = await readSettings(paths.settingsPath);
      const row = nexusRows(config).find((entry) => entry.model === modelId);
      const nexusBaseUrl = row.baseUrl;
      row.baseUrl = "https://foreign.example/v1";
      row.extraHeaders = { Authorization: "Bearer example-foreign-key" };
      config.model = droidRowId(CATALOG[2]);
      await writeFile(paths.settingsPath, JSON.stringify(config));

      await on(paths);

      const next = await readSettings(paths.settingsPath);
      assert.equal(next.model, config.model);
      const rebuilt = nexusRows(next).find((entry) => entry.model === modelId);
      assert.equal(rebuilt.baseUrl, nexusBaseUrl);
      assert.deepEqual(rebuilt.extraHeaders, TELEMETRY);
    });
  });

  it("on adds a row per served model and selects Nexus Auto, keeping user rows and keys; off restores bytes", async () => {
    await withTempHomeEnv("droid-core", async (home) => {
      const paths = await seed(home);
      const result = await on(paths);
      assert.equal(result.model, "auto");
      assert.deepEqual(result.modelsAdded, CATALOG);

      const settings = await readSettings(paths.settingsPath);
      assert.equal(settings.model, `${DROID_NEXUS_ID_PREFIX}auto`);
      assert.equal(settings.autonomyLevel, "medium");
      assert.deepEqual(settings.customModels[0], USER_ROW);
      const rows = nexusRows(settings);
      assert.deepEqual(rows.map((row) => row.id), [
        "custom:nexus/auto",
        "custom:nexus/example-router",
        "custom:nexus/example-model-a",
      ]);
      for (const row of rows) {
        assert.equal(row.apiKey, KEY);
        assert.equal(row.provider, "generic-chat-completion-api");
        assert.equal(row.baseUrl, "https://api.fireworks.ai/inference/v1");
        assert.deepEqual(row.extraHeaders, TELEMETRY);
        assert.equal(typeof row.maxOutputTokens, "number");
        assert.equal(typeof row.noImageSupport, "boolean");
        assert.doesNotMatch(row.displayName, /\(Nexus\)$/);
      }
      assert.equal(rows[0].displayName, "Nexus Auto");
      // Not a bare `auto`: Factory would match it to its own built-in Auto.
      assert.equal(rows[0].model, "nexus/auto");
      assert.equal(rows[1].model, "accounts/fireworks/routers/example-router");
      // Droid rejects trailing commas; `on` writes strict JSON.
      JSON.parse(await readFile(paths.settingsPath, "utf8"));
      // The file now holds API keys: owner-only, whatever it was before.
      if (!IS_WINDOWS) {
        assert.equal((await stat(paths.settingsPath)).mode & 0o777, 0o600);
      }

      assert.equal(await disableDroidFireworks(paths), "restored");
      assert.equal(await readFile(paths.settingsPath, "utf8"), ORIGINAL);
      if (!IS_WINDOWS) {
        assert.equal((await stat(paths.settingsPath)).mode & 0o777, 0o600);
      }
      await assert.rejects(stat(droidBackupPath(paths.dataDir, paths.settingsPath)), { code: "ENOENT" });
    });
  });

  itIfPosix("off clears group and world bits on exact restore while keeping owner read-only mode", async () => {
    await withTempHomeEnv("droid-restore-owner-only", async (home) => {
      const paths = await seed(home);
      await chmod(paths.settingsPath, 0o440);
      await on(paths);

      assert.equal(await disableDroidFireworks(paths), "restored");
      assert.equal(await readFile(paths.settingsPath, "utf8"), ORIGINAL);
      assert.equal((await stat(paths.settingsPath)).mode & 0o777, 0o400);
      // Restore write permission so temp-home cleanup succeeds on every platform.
      await chmod(paths.settingsPath, 0o600);
    });
  });

  it("off recreates deleted settings with owner-only permissions on POSIX and saved mode on Windows", async () => {
    await withTempHomeEnv("droid-restore-deleted-mode", async (home) => {
      const paths = await seed(home);
      await on(paths);
      const backupPath = droidBackupPath(paths.dataDir, paths.settingsPath);
      const backup = JSON.parse(await readFile(backupPath, "utf8"));
      backup.snapshot.mode = 0o444;
      await writeFile(backupPath, JSON.stringify(backup, null, 2));
      await unlink(paths.settingsPath);

      assert.equal(await disableDroidFireworks(paths), "restored");
      assert.equal(await readFile(paths.settingsPath, "utf8"), ORIGINAL);
      const restoredMode = (await stat(paths.settingsPath)).mode & 0o777;
      if (IS_WINDOWS) {
        assert.equal(restoredMode & 0o200, 0);
      } else {
        assert.equal(restoredMode, 0o400);
      }
      await chmod(paths.settingsPath, 0o600);
    });
  });

  itIfPosix("off clears group and world bits when stripping edited settings", async () => {
    await withTempHomeEnv("droid-strip-owner-only", async (home) => {
      const paths = await seed(home);
      await on(paths);

      const edited = await readSettings(paths.settingsPath);
      edited.autonomyLevel = "high";
      await writeFile(paths.settingsPath, JSON.stringify(edited, null, 2));
      await chmod(paths.settingsPath, 0o640);

      assert.equal(await disableDroidFireworks(paths), "stripped");
      assert.equal((await stat(paths.settingsPath)).mode & 0o777, 0o600);
      assert.equal((await readSettings(paths.settingsPath)).autonomyLevel, "high");
    });
  });

  itIfPosix("off falls back to 0o600 when a backup records an invalid mode", async () => {
    await withTempHomeEnv("droid-invalid-saved-mode", async (home) => {
      const paths = await seed(home);
      await on(paths);

      const backupPath = droidBackupPath(paths.dataDir, paths.settingsPath);
      const backup = JSON.parse(await readFile(backupPath, "utf8"));
      backup.snapshot.mode = "444";
      await writeFile(backupPath, JSON.stringify(backup, null, 2));

      assert.equal(await disableDroidFireworks(paths), "restored");
      assert.equal(await readFile(paths.settingsPath, "utf8"), ORIGINAL);
      assert.equal((await stat(paths.settingsPath)).mode & 0o777, 0o600);
    });
  });

  it("maps model ids to the wire ids and custom:nexus ids Droid uses", () => {
    assert.equal(droidModelId("auto"), "auto");
    assert.equal(droidModelId("example-model-a"), "accounts/fireworks/models/example-model-a");
    // A router the catalog lists keeps its `routers/` path on the wire.
    assert.equal(droidModelId("accounts/fireworks/routers/example-router"), "accounts/fireworks/routers/example-router");
    assert.equal(droidModelId("accounts/fireworks/models/example-model-a"), "accounts/fireworks/models/example-model-a");
    assert.equal(droidRowId("accounts/fireworks/models/example-model-a"), "custom:nexus/example-model-a");
    assert.equal(droidRowId("auto"), "custom:nexus/auto");
  });

  it("--model selects that row; a re-on keeps it, keeps the first snapshot, and tracks the catalog", async () => {
    await withTempHomeEnv("droid-reon", async (home) => {
      const paths = await seed(home);
      await on(paths, { modelId: "accounts/fireworks/models/example-model-a" });
      assert.equal((await readSettings(paths.settingsPath)).model, "custom:nexus/example-model-a");

      const result = await on(paths, { catalogModelIds: ["auto", "accounts/fireworks/models/example-model-a", "accounts/fireworks/models/example-model-b"] });
      assert.equal(result.model, "accounts/fireworks/models/example-model-a");
      const settings = await readSettings(paths.settingsPath);
      assert.equal(settings.model, "custom:nexus/example-model-a");
      // Kept rows in their order, example-router pruned (delisted), example-model-b added.
      assert.deepEqual(nexusRows(settings).map((row) => row.id), [
        "custom:nexus/example-model-a",
        "custom:nexus/auto",
        "custom:nexus/example-model-b",
      ]);

      assert.equal(await disableDroidFireworks(paths), "restored");
      assert.equal(await readFile(paths.settingsPath, "utf8"), ORIGINAL);
    });
  });

  it("an offline re-on keeps the current rows", async () => {
    await withTempHomeEnv("droid-offline", async (home) => {
      const paths = await seed(home);
      await on(paths);
      await on(paths, { catalogModelIds: [], catalogAvailable: false });
      assert.equal(nexusRows(await readSettings(paths.settingsPath)).length, CATALOG.length);
    });
  });

  it("a re-on keeps fields and headers the user added to a Nexus row, and drops stale Nexus headers", async () => {
    await withTempHomeEnv("droid-userfields", async (home) => {
      const paths = await seed(home);
      await on(paths, { headers: { ...TELEMETRY, "x-anthropic-api-key": "example-anthropic-key" } });
      const settings = await readSettings(paths.settingsPath);
      const row = settings.customModels.find((entry) => entry.id === "custom:nexus/example-model-a");
      row.reasoningEffort = "high";
      row.extraHeaders = { ...row.extraHeaders, "X-Team": "blue" };
      await writeFile(paths.settingsPath, JSON.stringify(settings, null, 2));

      await on(paths);
      const after = (await readSettings(paths.settingsPath)).customModels.find((entry) => entry.id === "custom:nexus/example-model-a");
      assert.equal(after.reasoningEffort, "high");
      assert.deepEqual(after.extraHeaders, { "X-Team": "blue", ...TELEMETRY });
    });
  });

  it("off keeps changes Droid made while connected and takes back only Nexus's rows and default", async () => {
    await withTempHomeEnv("droid-strip", async (home) => {
      const paths = await seed(home);
      await on(paths);
      const settings = await readSettings(paths.settingsPath);
      settings.autonomyLevel = "high";
      settings.customModels.push({ ...USER_ROW, model: "example-openai-model-2", displayName: "Added later" });
      await writeFile(paths.settingsPath, JSON.stringify(settings, null, 2));

      assert.equal(await disableDroidFireworks(paths), "stripped");
      const after = await readSettings(paths.settingsPath);
      assert.equal(after.model, "example-builtin-model");
      assert.equal(after.autonomyLevel, "high");
      assert.deepEqual(after.customModels.map((row) => row.displayName), ["My OpenAI", "Added later"]);
    });
  });

  it("off leaves a default the user picked in Droid", async () => {
    await withTempHomeEnv("droid-picked", async (home) => {
      const paths = await seed(home);
      await on(paths);
      const settings = await readSettings(paths.settingsPath);
      settings.model = "example-other-builtin";
      await writeFile(paths.settingsPath, JSON.stringify(settings));
      assert.equal(await disableDroidFireworks(paths), "stripped");
      const after = await readSettings(paths.settingsPath);
      assert.equal(after.model, "example-other-builtin");
      assert.equal(nexusRows(after).length, 0);
    });
  });

  it("on and off on a home with no settings.json create and then remove it", async () => {
    await withTempHomeEnv("droid-fresh", async (home) => {
      const paths = await seed(home, null);
      await on(paths);
      assert.equal((await readSettings(paths.settingsPath)).model, "custom:nexus/auto");
      assert.equal(await disableDroidFireworks(paths), "restored");
      await assert.rejects(stat(paths.settingsPath), { code: "ENOENT" });
    });
  });

  it("off leaves settings Nexus never touched alone", async () => {
    await withTempHomeEnv("droid-untouched", async (home) => {
      const paths = await seed(home);
      assert.equal(await disableDroidFireworks(paths), "unchanged");
      assert.equal(await readFile(paths.settingsPath, "utf8"), ORIGINAL);
    });
  });

  it("off still removes Nexus rows when the backup is gone", async () => {
    await withTempHomeEnv("droid-nobackup", async (home) => {
      const paths = await seed(home);
      await on(paths);
      await rename(droidBackupPath(paths.dataDir, paths.settingsPath), path.join(home, "moved-aside.json"));
      assert.equal(await disableDroidFireworks(paths), "stripped");
      const after = await readSettings(paths.settingsPath);
      assert.equal(nexusRows(after).length, 0);
      assert.equal(after.model, undefined);
      assert.deepEqual(after.customModels, [USER_ROW]);
    });
  });

  it("a damaged backup stops on and off and is left for recovery", async () => {
    await withTempHomeEnv("droid-badbackup", async (home) => {
      const paths = await seed(home);
      await on(paths);
      const backupPath = droidBackupPath(paths.dataDir, paths.settingsPath);
      await writeFile(backupPath, "not json", { mode: 0o600 });
      const before = await readFile(paths.settingsPath, "utf8");
      await assert.rejects(disableDroidFireworks(paths), /can't be used/);
      await assert.rejects(on(paths), /can't be used/);
      assert.equal(await readFile(paths.settingsPath, "utf8"), before);
      assert.equal(await readFile(backupPath, "utf8"), "not json");
    });
  });

  itIfPosix("a backup other users can write is refused", async () => {
    await withTempHomeEnv("droid-openbackup", async (home) => {
      const paths = await seed(home);
      await on(paths);
      await chmod(droidBackupPath(paths.dataDir, paths.settingsPath), 0o666);
      await assert.rejects(disableDroidFireworks(paths), /can't be used/);
    });
  });

  it("on refuses a settings.json that doesn't parse, and writes nothing", async () => {
    await withTempHomeEnv("droid-bad", async (home) => {
      const bad = '{"customModels": [],}';
      const paths = await seed(home, bad);
      await assert.rejects(on(paths), /isn't valid JSON/);
      assert.equal(await readFile(paths.settingsPath, "utf8"), bad);
      await assert.rejects(stat(droidBackupPath(paths.dataDir, paths.settingsPath)), { code: "ENOENT" });
    });
  });

  it("key rotation and provider-key removal update every Nexus row and keep off byte-for-byte", async () => {
    await withTempHomeEnv("droid-rotate", async (home) => {
      const paths = await seed(home);
      await on(paths, { headers: { ...TELEMETRY, "x-openai-api-key": "example-openai-key" } });
      assert.equal(await refreshDroidGatewayKey({ ...paths, fireworksKey: "fw_new_key" }), true);
      assert.equal(await refreshDroidGatewayKey({ ...paths, fireworksKey: "fw_new_key" }), false);
      assert.equal(await removeDroidSavedProviderKeys({ ...paths, headerNames: ["x-openai-api-key"] }), true);

      const settings = await readSettings(paths.settingsPath);
      assert.ok(nexusRows(settings).every((row) => row.apiKey === "fw_new_key"));
      assert.ok(nexusRows(settings).every((row) => !("x-openai-api-key" in row.extraHeaders)));
      assert.equal(settings.customModels[0].apiKey, "example-user-key");

      assert.equal(await disableDroidFireworks(paths), "restored");
      assert.equal(await readFile(paths.settingsPath, "utf8"), ORIGINAL);
    });
  });

  it("an edit made while connected survives a re-on, key rotation, or key removal, then off", async () => {
    for (const between of [
      (paths) => on(paths),
      (paths) => refreshDroidGatewayKey({ ...paths, fireworksKey: "fw_rotated_key" }),
      (paths) => removeDroidSavedProviderKeys({ ...paths, headerNames: ["X-Title"] }),
    ]) {
      await withTempHomeEnv("droid-edit-keep", async (home) => {
        const paths = await seed(home);
        await on(paths);
        const settings = await readSettings(paths.settingsPath);
        settings.autonomyLevel = "high";
        await writeFile(paths.settingsPath, JSON.stringify(settings, null, 2));
        await between(paths);
        assert.equal((await readSettings(paths.settingsPath)).autonomyLevel, "high");
        assert.equal(await disableDroidFireworks(paths), "stripped");
        const after = await readSettings(paths.settingsPath);
        assert.equal(after.autonomyLevel, "high");
        assert.equal(after.model, "example-builtin-model");
        assert.equal(nexusRows(after).length, 0);
      });
    }
  });

  it("off still restores bytes when an on stopped between the backup and settings writes", async () => {
    await withTempHomeEnv("droid-interrupted", async (home) => {
      const paths = await seed(home);
      await on(paths);
      const backupPath = droidBackupPath(paths.dataDir, paths.settingsPath);
      const backup = JSON.parse(await readFile(backupPath, "utf8"));
      // The checksum of the write that never landed is recorded first.
      await writeFile(backupPath, JSON.stringify({ ...backup, written: [...backup.written, "0".repeat(64)] }), { mode: 0o600 });
      assert.equal(await disableDroidFireworks(paths), "restored");
      assert.equal(await readFile(paths.settingsPath, "utf8"), ORIGINAL);
    });
  });

  itIfSymlinks("a symlinked settings.json stays a link through on and off", async () => {
    await withTempHomeEnv("droid-symlink", async (home) => {
      const paths = pathsIn(home);
      const real = path.join(home, "dotfiles", "settings.json");
      await mkdir(path.dirname(real), { recursive: true });
      await mkdir(path.dirname(paths.settingsPath), { recursive: true });
      await writeFile(real, ORIGINAL);
      await symlink(real, paths.settingsPath);
      await on(paths);
      assert.equal(nexusRows(await readSettings(real)).length, CATALOG.length);
      assert.equal(await disableDroidFireworks(paths), "restored");
      assert.equal(await readFile(real, "utf8"), ORIGINAL);
      const { lstat } = await import("node:fs/promises");
      assert.ok((await lstat(paths.settingsPath)).isSymbolicLink());
    });
  });

  itIfPosix("a named pipe at the settings path is refused, never opened", async () => {
    await withTempHomeEnv("droid-fifo", async (home) => {
      const paths = pathsIn(home);
      await mkdir(path.dirname(paths.settingsPath), { recursive: true });
      assert.equal(spawnSync("mkfifo", [paths.settingsPath]).status, 0);
      await assert.rejects(on(paths), /isn't a regular file/);
      const { readDroidSettingsIfExists } = await import("../../../lib/harnesses/droid/core.mjs");
      assert.deepEqual((await readDroidSettingsIfExists(paths.settingsPath, { lenient: true })).settings, {});
    });
  });

  it("a model and a router with the same slug both get rows", async () => {
    const ids = droidRowIds(["accounts/fireworks/models/example-shared", "accounts/fireworks/routers/example-shared"]);
    assert.equal(ids.get("accounts/fireworks/routers/example-shared"), "custom:nexus/example-shared");
    assert.equal(ids.get("accounts/fireworks/models/example-shared"), "custom:nexus/models/example-shared");
    await withTempHomeEnv("droid-collide", async (home) => {
      const paths = await seed(home);
      await on(paths, { catalogModelIds: ["auto", "accounts/fireworks/models/example-shared", "accounts/fireworks/routers/example-shared"] });
      const rows = nexusRows(await readSettings(paths.settingsPath));
      assert.deepEqual(rows.map((row) => [row.id, row.model]), [
        ["custom:nexus/auto", "nexus/auto"],
        ["custom:nexus/models/example-shared", "accounts/fireworks/models/example-shared"],
        ["custom:nexus/example-shared", "accounts/fireworks/routers/example-shared"],
      ]);
    });
  });

  it("moves a Nexus Auto row stored as a bare auto to nexus/auto, keeping its id and the user's fields", async () => {
    await withTempHomeEnv("droid-auto-legacy", async (home) => {
      const paths = await seed(home);
      await on(paths);
      const settings = await readSettings(paths.settingsPath);
      const auto = nexusRows(settings).find((row) => row.id === "custom:nexus/auto");
      auto.model = "auto";
      auto.reasoningEffort = "high";
      await writeFile(paths.settingsPath, JSON.stringify(settings, null, 2) + "\n");

      const result = await on(paths);
      assert.equal(result.model, "auto");
      const after = await readSettings(paths.settingsPath);
      const rows = nexusRows(after).filter((row) => row.id === "custom:nexus/auto");
      assert.equal(rows.length, 1);
      assert.equal(rows[0].model, "nexus/auto");
      assert.equal(rows[0].reasoningEffort, "high");
      assert.equal(after.model, "custom:nexus/auto");
    });
  });

  it("--model with a router's slug selects the router the catalog lists", async () => {
    await withTempHomeEnv("droid-router-slug", async (home) => {
      const paths = await seed(home);
      const result = await on(paths, { modelId: "example-router" });
      assert.equal(result.model, "accounts/fireworks/routers/example-router");
      const settings = await readSettings(paths.settingsPath);
      assert.equal(settings.model, "custom:nexus/example-router");
      assert.ok(!nexusRows(settings).some((row) => row.model === "accounts/fireworks/models/example-router"));
    });
  });

  it("a plain re-on keeps the selected model when only a same-slug router is listed", async () => {
    await withTempHomeEnv("droid-keep-model", async (home) => {
      const paths = await seed(home);
      const model = "accounts/fireworks/models/example-shared";
      await on(paths, { modelId: model, catalogModelIds: ["auto", model] });
      const result = await on(paths, { catalogModelIds: ["auto", "accounts/fireworks/routers/example-shared"] });
      assert.equal(result.model, model);
      const settings = await readSettings(paths.settingsPath);
      assert.equal(nexusRows(settings).find((row) => row.id === settings.model)?.model, model);
    });
  });

  it("a row's own fields stay with its resource when a same-slug router joins", async () => {
    await withTempHomeEnv("droid-router-joins", async (home) => {
      const paths = await seed(home);
      const model = "accounts/fireworks/models/example-shared";
      const router = "accounts/fireworks/routers/example-shared";
      await on(paths, { catalogModelIds: ["auto", model] });
      const settings = await readSettings(paths.settingsPath);
      const row = settings.customModels.find((entry) => entry.model === model);
      assert.equal(row.id, "custom:nexus/example-shared");
      row.myNote = "keep me";
      row.extraHeaders = { ...row.extraHeaders, "X-My-Header": "mine" };
      await writeFile(paths.settingsPath, JSON.stringify(settings, null, 2));

      await on(paths, { catalogModelIds: ["auto", model, router] });
      const rows = nexusRows(await readSettings(paths.settingsPath));
      const modelRow = rows.find((entry) => entry.model === model);
      const routerRow = rows.find((entry) => entry.model === router);
      assert.equal(modelRow.myNote, "keep me");
      assert.equal(modelRow.extraHeaders["X-My-Header"], "mine");
      assert.equal(routerRow.myNote, undefined);
      assert.equal(routerRow.extraHeaders["X-My-Header"], undefined);
      assert.notEqual(modelRow.id, routerRow.id);

      // Once the router leaves again, the model keeps the id it has now.
      await on(paths, { catalogModelIds: ["auto", model] });
      const after = nexusRows(await readSettings(paths.settingsPath)).find((entry) => entry.model === model);
      assert.equal(after.id, modelRow.id);
    });
  });

  itIfSymlinks("off refuses a settings link re-pointed at another file and keeps the backup", async () => {
    await withTempHomeEnv("droid-relinked", async (home) => {
      const paths = pathsIn(home);
      const work = path.join(home, "profiles", "work.json");
      const personal = path.join(home, "profiles", "personal.json");
      await mkdir(path.dirname(work), { recursive: true });
      await mkdir(path.dirname(paths.settingsPath), { recursive: true });
      await writeFile(work, ORIGINAL);
      await writeFile(personal, ORIGINAL);
      await symlink(work, paths.settingsPath);
      await on(paths);

      const { unlink } = await import("node:fs/promises");
      await unlink(paths.settingsPath);
      await symlink(personal, paths.settingsPath);
      await assert.rejects(disableDroidFireworks(paths), /Point it back/);
      // The file it points at now has no Nexus rows, so a key rotation leaves it be.
      assert.equal(await refreshDroidGatewayKey({ ...paths, fireworksKey: "fw_rotated_key" }), false);
      await stat(droidBackupPath(paths.dataDir, paths.settingsPath));
      assert.equal(await readFile(personal, "utf8"), ORIGINAL);

      await unlink(paths.settingsPath);
      await symlink(work, paths.settingsPath);
      assert.equal(await disableDroidFireworks(paths), "restored");
      assert.equal(await readFile(work, "utf8"), ORIGINAL);
    });
  });

  itIfSymlinks("a dangling settings link stays a link: on creates its target, off removes it", async () => {
    await withTempHomeEnv("droid-dangling", async (home) => {
      const paths = pathsIn(home);
      const real = path.join(home, "dotfiles", "settings.json");
      await mkdir(path.dirname(real), { recursive: true });
      await mkdir(path.dirname(paths.settingsPath), { recursive: true });
      await symlink(real, paths.settingsPath);
      await on(paths);
      const { lstat } = await import("node:fs/promises");
      assert.ok((await lstat(paths.settingsPath)).isSymbolicLink());
      assert.equal(nexusRows(await readSettings(real)).length, CATALOG.length);
      assert.equal(await disableDroidFireworks(paths), "restored");
      assert.ok((await lstat(paths.settingsPath)).isSymbolicLink());
      await assert.rejects(stat(real), { code: "ENOENT" });
    });
  });

  it("an oversized settings file is refused, never read whole", async () => {
    await withTempHomeEnv("droid-oversized", async (home) => {
      const paths = await seed(home, `{"pad": "${"x".repeat(9 * 1024 * 1024)}"}`);
      await assert.rejects(on(paths), /too large/);
      const { readDroidSettingsIfExists } = await import("../../../lib/harnesses/droid/core.mjs");
      assert.deepEqual((await readDroidSettingsIfExists(paths.settingsPath, { lenient: true })).settings, {});
    });
  });

  it("an unreadable settings.json after on still counts as routed, so uninstall restores it", async () => {
    await withTempHomeEnv("droid-unreadable-routed", async (home) => {
      const paths = await seed(home);
      await on(paths);
      await setHarnessEnabled(home, "factory", true);
      await writeFile(paths.settingsPath, "{ not json");
      const ctx = { home, configPath: "", dataDir: "" };
      await assert.rejects(droidAdapter.providerStatus(ctx), /isn't valid JSON/);
      assert.equal(await isHarnessRouted(droidAdapter, ctx), true);
    });
  });

  it("key rotation skips a Nexus row re-pointed away from Fireworks", async () => {
    await withTempHomeEnv("droid-repointed", async (home) => {
      const paths = await seed(home);
      await on(paths);
      const settings = await readSettings(paths.settingsPath);
      const moved = settings.customModels.find((row) => row.id === "custom:nexus/example-model-a");
      moved.baseUrl = "https://api.example.com/v1";
      moved.apiKey = "example-other-key";
      await writeFile(paths.settingsPath, JSON.stringify(settings, null, 2));

      assert.equal(await refreshDroidGatewayKey({ ...paths, fireworksKey: "fw_rotated_key" }), true);
      const after = (await readSettings(paths.settingsPath)).customModels;
      assert.equal(after.find((row) => row.id === "custom:nexus/example-model-a").apiKey, "example-other-key");
      assert.equal(after.find((row) => row.id === "custom:nexus/auto").apiKey, "fw_rotated_key");
      assert.equal(await droidHoldsKey(paths.settingsPath, "fw_rotated_key"), true);
      assert.equal(await droidHoldsKey(paths.settingsPath, KEY), false);
    });
  });

  it("provider-key removal reaches a Droid settings file at a custom path", async () => {
    await withTempHomeEnv("droid-unset-custom", async (home) => {
      const custom = { settingsPath: path.join(home, "elsewhere", "settings.json"), dataDir: droidDataDir(home) };
      await mkdir(path.dirname(custom.settingsPath), { recursive: true });
      await writeFile(custom.settingsPath, ORIGINAL);
      await on(custom, { headers: { ...TELEMETRY, "x-openai-api-key": "example-openai-key" } });
      await setHarnessEnabled(home, "factory", true, "fireworks");

      const { updated, failed } = await removeSavedProviderKeysFromHarnesses(home, ["x-openai-api-key"]);
      assert.deepEqual(failed, []);
      assert.ok(updated.includes("Factory Droid"));
      const rows = nexusRows(await readSettings(custom.settingsPath));
      assert.ok(rows.every((row) => !("x-openai-api-key" in row.extraHeaders)));
      assert.equal(await disableDroidFireworks(custom), "restored");
      assert.equal(await readFile(custom.settingsPath, "utf8"), ORIGINAL);
    });
  });

  it("key rotation leaves a Droid not routed through Nexus alone", async () => {
    await withTempHomeEnv("droid-rotate-off", async (home) => {
      const paths = await seed(home);
      assert.equal(await refreshDroidGatewayKey({ ...paths, fireworksKey: "fw_new_key" }), false);
      assert.equal(await readFile(paths.settingsPath, "utf8"), ORIGINAL);
    });
  });
});

describe("nexus factory CLI", () => {
  it("on, status --json, and off round-trip through the CLI", async () => {
    await withTempHome("droid-cli", async (home) => {
      const paths = await seed(home);
      const env = { HOME: home, FIREWORKS_API_KEY: "" };
      const login = await runFireconnect(["login", "--api-key", KEY], env);
      assert.equal(login.code, 0, login.stderr);
      const onRun = await runFireconnect(["factory", "on", "--skip-install-check"], env);
      assert.equal(onRun.code, 0, onRun.stderr);
      assert.match(onRun.stdout, /\/model/);

      const settings = await readSettings(paths.settingsPath);
      assert.equal(settings.model, "custom:nexus/auto");
      const row = nexusRows(settings)[0];
      assert.equal(row.apiKey, KEY);
      assert.equal(row.extraHeaders["X-Title"], "Factory Droid");
      assert.match(row.extraHeaders["HTTP-Referer"], /^nexus\//);

      const status = await runFireconnect(["factory", "status", "--json"], env);
      assert.equal(status.code, 0, status.stderr);
      const payload = JSON.parse(status.stdout);
      assert.equal(payload.harness, "factory");
      assert.equal(payload.provider, "fireworks");
      assert.equal(payload.current.main, "auto");
      assert.equal(payload.apiKeyMode, "literal");

      // `droid` is Factory's CLI name, kept as an alias of `nexus factory`.
      const viaAlias = await runFireconnect(["droid", "status", "--json"], env);
      assert.equal(viaAlias.code, 0, viaAlias.stderr);
      assert.equal(JSON.parse(viaAlias.stdout).harness, "factory");

      const off = await runFireconnect(["droid", "off"], env);
      assert.equal(off.code, 0, off.stderr);
      assert.equal(await readFile(paths.settingsPath, "utf8"), ORIGINAL);
    });
  });

  it("status reports the short id of a model stored under its full id", async () => {
    await withTempHome("droid-cli-short-id", async (home) => {
      const paths = await seed(home);
      const env = { HOME: home, FIREWORKS_API_KEY: "" };
      const login = await runFireconnect(["login", "--api-key", KEY], env);
      assert.equal(login.code, 0, login.stderr);
      const full = "accounts/fireworks/models/example-model-a";
      const onRun = await runFireconnect(["factory", "on", "--skip-install-check", "--model", full], env);
      assert.equal(onRun.code, 0, onRun.stderr);
      const settings = await readSettings(paths.settingsPath);
      assert.equal(nexusRows(settings).find((row) => row.id === settings.model)?.model, full);

      const status = await runFireconnect(["factory", "status", "--json"], env);
      assert.equal(status.code, 0, status.stderr);
      const payload = JSON.parse(status.stdout);
      assert.equal(payload.current.main, "example-model-a");
      assert.ok(payload.models.includes("example-model-a"));
    });
  });

  it("on, login rotation, and off at a custom --config-path", async () => {
    await withTempHome("droid-cli-custom", async (home) => {
      const settingsPath = path.join(home, "elsewhere", "settings.json");
      await mkdir(path.dirname(settingsPath), { recursive: true });
      await writeFile(settingsPath, ORIGINAL);
      const env = { HOME: home, FIREWORKS_API_KEY: "" };
      assert.equal((await runFireconnect(["login", "--api-key", KEY], env)).code, 0);
      const onRun = await runFireconnect(["factory", "on", "--skip-install-check", "--config-path", settingsPath], env);
      assert.equal(onRun.code, 0, onRun.stderr);
      assert.equal(nexusRows(await readSettings(settingsPath))[0].apiKey, KEY);

      const rotate = await runFireconnect(["login", "--api-key", "fw_test_rotated_key"], env);
      assert.equal(rotate.code, 0, rotate.stderr);
      assert.ok(nexusRows(await readSettings(settingsPath)).every((row) => row.apiKey === "fw_test_rotated_key"));

      const off = await runFireconnect(["factory", "off", "--config-path", settingsPath], env);
      assert.equal(off.code, 0, off.stderr);
      assert.match(off.stdout, /Nexus models are gone/);
      assert.equal(await readFile(settingsPath, "utf8"), ORIGINAL);
    });
  });

  it("disconnected status reports missing auth even when logged into Nexus", async () => {
    await withTempHome("droid-cli-disconnected", async (home) => {
      await seed(home);
      const env = { HOME: home, FIREWORKS_API_KEY: "" };
      assert.equal((await runFireconnect(["login", "--api-key", KEY], env)).code, 0);

      const jsonRun = await runFireconnect(["factory", "status", "--json"], env);
      assert.equal(jsonRun.code, 0, jsonRun.stderr);
      const payload = JSON.parse(jsonRun.stdout);
      assert.equal(payload.provider, null);
      assert.equal(payload.apiKeyMode, "missing");
      assert.equal(payload.hasAuthToken, false);
      assert.equal(Object.hasOwn(payload, "keyFetchProblem"), false);

      const human = await runFireconnect(["factory", "status"], env);
      assert.equal(human.code, 0, human.stderr);
      assert.match(human.stdout, /Auth: missing/);
      assert.doesNotMatch(human.stdout, /shell environment variable/);
    });
  });

  it("routed status reports missing for empty or bare-prefix apiKey and env-reference for $VAR refs", async () => {
    await withTempHome("droid-cli-modes", async (home) => {
      const paths = await seed(home);
      const env = { HOME: home, FIREWORKS_API_KEY: "", NEXUS_TEST_CUSTOM_KEY: "" };
      assert.equal((await runFireconnect(["login", "--api-key", KEY], env)).code, 0);
      await on(paths);

      const validLiteral = JSON.parse((await runFireconnect(["factory", "status", "--json"], env)).stdout);
      assert.equal(validLiteral.apiKeyMode, "literal");
      assert.equal(validLiteral.hasAuthToken, true);

      for (const nonFwKey of ["fpk_retired_firepass_key", "not-a-fireworks-key"]) {
        const settings = await readSettings(paths.settingsPath);
        for (const row of nexusRows(settings)) row.apiKey = nonFwKey;
        await writeFile(paths.settingsPath, JSON.stringify(settings));

        const invalidJson = JSON.parse((await runFireconnect(["factory", "status", "--json"], env)).stdout);
        assert.equal(invalidJson.apiKeyMode, "literal", nonFwKey);
        assert.equal(invalidJson.hasAuthToken, false, nonFwKey);
        const invalidHuman = await runFireconnect(["factory", "status"], env);
        assert.match(invalidHuman.stdout, /Auth: missing/, nonFwKey);
      }

      for (const badKey of ["", "   ", "$", "  $  ", "${}", "${  }", undefined]) {
        const settings = await readSettings(paths.settingsPath);
        for (const row of nexusRows(settings)) {
          if (badKey === undefined) delete row.apiKey;
          else row.apiKey = badKey;
        }
        await writeFile(paths.settingsPath, JSON.stringify(settings));

        const payload = JSON.parse((await runFireconnect(["factory", "status", "--json"], env)).stdout);
        assert.equal(payload.apiKeyMode, "missing", JSON.stringify(badKey));
        assert.equal(payload.hasAuthToken, false, JSON.stringify(badKey));
        const human = await runFireconnect(["factory", "status"], env);
        assert.match(human.stdout, /Auth: missing/, JSON.stringify(badKey));
      }

      for (const [refKey, envName] of [
        ["FIREWORKS_API_KEY", "FIREWORKS_API_KEY"],
        ["$FIREWORKS_API_KEY", "FIREWORKS_API_KEY"],
        ["${FIREWORKS_API_KEY}", "FIREWORKS_API_KEY"],
        ["$NEXUS_TEST_CUSTOM_KEY", "NEXUS_TEST_CUSTOM_KEY"],
        ["${NEXUS_TEST_CUSTOM_KEY}", "NEXUS_TEST_CUSTOM_KEY"],
      ]) {
        const settings = await readSettings(paths.settingsPath);
        for (const row of nexusRows(settings)) row.apiKey = refKey;
        await writeFile(paths.settingsPath, JSON.stringify(settings));

        const unset = JSON.parse((await runFireconnect(["factory", "status", "--json"], env)).stdout);
        assert.equal(unset.apiKeyMode, "env-reference", refKey);
        assert.equal(unset.hasAuthToken, false, refKey);

        const setEnv = { ...env, [envName]: KEY };
        const set = JSON.parse((await runFireconnect(["factory", "status", "--json"], setEnv)).stdout);
        assert.equal(set.apiKeyMode, "env-reference", refKey);
        assert.equal(set.hasAuthToken, true, refKey);

        const padded = JSON.parse((await runFireconnect(["factory", "status", "--json"], { ...env, [envName]: `  ${KEY}  ` })).stdout);
        assert.equal(padded.apiKeyMode, "env-reference", `${refKey} padded`);
        assert.equal(padded.hasAuthToken, true, `${refKey} padded`);

        const human = await runFireconnect(["factory", "status"], setEnv);
        assert.match(human.stdout, /Auth: environment reference in config/, refKey);
      }

      // Prototype property names in `$VAR` refs never throw during env lookup.
      const protoSettings = await readSettings(paths.settingsPath);
      for (const row of nexusRows(protoSettings)) row.apiKey = "$toString";
      await writeFile(paths.settingsPath, JSON.stringify(protoSettings));
      const protoRun = await runFireconnect(["factory", "status", "--json"], env);
      assert.equal(protoRun.code, 0, protoRun.stderr);
      const protoPayload = JSON.parse(protoRun.stdout);
      assert.equal(protoPayload.apiKeyMode, "env-reference");
      assert.equal(protoPayload.hasAuthToken, false);

      // Explicit custom:nexus/... selection must never borrow credentials from another row.
      const baseSettings = await readSettings(paths.settingsPath);
      const otherRow = nexusRows(baseSettings).find((row) => row.id !== "custom:nexus/auto");
      const autoRow = nexusRows(baseSettings).find((row) => row.id === "custom:nexus/auto");
      assert.ok(autoRow && otherRow);
      for (const variant of ["fireworks-no-auth", "other-base-url", "missing-base-url", "missing-row"]) {
        const candidate = structuredClone(baseSettings);
        candidate.model = "custom:nexus/auto";
        const rows = nexusRows(candidate);
        for (const row of rows) {
          delete row.apiKey;
          delete row.apiKeyHelper;
        }
        rows.find((row) => row.id === otherRow.id).apiKey = KEY;
        const selected = rows.find((row) => row.id === "custom:nexus/auto");
        if (variant === "other-base-url") {
          selected.baseUrl = "https://other.example/v1";
        } else if (variant === "missing-base-url") {
          delete selected.baseUrl;
        } else if (variant === "missing-row") {
          candidate.customModels = candidate.customModels.filter((row) => row.id !== "custom:nexus/auto");
        }
        await writeFile(paths.settingsPath, JSON.stringify(candidate));
        const res = await runFireconnect(["factory", "status", "--json"], env);
        assert.equal(res.code, 0, res.stderr);
        const status = JSON.parse(res.stdout);
        assert.equal(status.apiKeyMode, "missing", variant);
        assert.equal(status.hasAuthToken, false, variant);
      }

      // Non-Nexus selection still falls back to the first Fireworks-bound Nexus row.
      const nonNexus = structuredClone(baseSettings);
      nonNexus.model = "example-builtin-model";
      for (const row of nexusRows(nonNexus)) {
        delete row.apiKey;
        delete row.apiKeyHelper;
      }
      nexusRows(nonNexus)[0].apiKey = KEY;
      await writeFile(paths.settingsPath, JSON.stringify(nonNexus));
      const fallbackRes = await runFireconnect(["factory", "status", "--json"], env);
      assert.equal(fallbackRes.code, 0, fallbackRes.stderr);
      const fallbackStatus = JSON.parse(fallbackRes.stdout);
      assert.equal(fallbackStatus.apiKeyMode, "literal");
      assert.equal(fallbackStatus.hasAuthToken, true);
    });
  });

  it("factory on --data-dir persists the backup dir, repoints on upgrade, and restores JSONC byte-for-byte on off --data-dir", async () => {
    await withTempHomeEnv("droid-cli-data-dir-repoint", async (home) => {
      const paths = await seed(home);
      const customDataDir = path.join(home, "droid-backups");
      const env = { HOME: home, FIREWORKS_API_KEY: "" };
      assert.equal((await runFireconnect(["login", "--api-key", KEY], env)).code, 0);

      const onRun = await runFireconnect(["factory", "on", "--skip-install-check", "--data-dir", customDataDir], env);
      assert.equal(onRun.code, 0, onRun.stderr);
      assert.deepEqual((await readGlobalConfig(home)).harnesses.factory.customPaths, [{ dataDir: customDataDir }]);

      // Simulate a stale helper written by an earlier Nexus prefix while keeping the snapshot in customDataDir.
      const current = nexusDroidKeyHelperCommand(home);
      const scriptPath = claudeKeyHelperParts(current).entry[0];
      const oldHelper = current.replace(scriptPath, path.join(home, "old", "nexus-key-export.mjs"));
      await enableDroidFireworks({
        settingsPath: paths.settingsPath,
        dataDir: customDataDir,
        effectiveApiKey: KEY,
        apiKeyHelper: oldHelper,
        catalogModelIds: CATALOG,
        catalogAvailable: true,
      });

      const notes = await reapplyDroidKeyHelperOnUpgrade(home, { env: {} });
      assert.deepEqual(notes, [DROID_KEY_HELPER_MOVED_NOTE]);
      const rawAfterUpgrade = await readFile(paths.settingsPath, "utf8");
      assert.ok(!rawAfterUpgrade.includes(KEY));
      assert.equal(droidKeyHelperCommand(parseDroidSettings(rawAfterUpgrade)), current);

      const offRun = await runFireconnect(["factory", "off", "--data-dir", customDataDir], env);
      assert.equal(offRun.code, 0, offRun.stderr);
      assert.equal(await readFile(paths.settingsPath, "utf8"), ORIGINAL);
      assert.equal((await readGlobalConfig(home)).harnesses.factory.customPaths, undefined);
    });
  });

  it("refuses to rewrite a custom --config-path without a matching backup and returns an actionable note", async () => {
    await withTempHomeEnv("droid-custom-unbacked-repoint", async (home) => {
      const customSettings = path.join(home, "custom-droid", "settings.json");
      const customDataDir = path.join(home, "custom-droid-backups");
      await mkdir(path.dirname(customSettings), { recursive: true });
      await writeFile(customSettings, ORIGINAL);

      const current = nexusDroidKeyHelperCommand(home);
      const scriptPath = claudeKeyHelperParts(current).entry[0];
      const oldHelper = current.replace(scriptPath, path.join(home, "old", "nexus-key-export.mjs"));
      await enableDroidFireworks({
        settingsPath: customSettings,
        dataDir: customDataDir,
        effectiveApiKey: KEY,
        apiKeyHelper: oldHelper,
        catalogModelIds: CATALOG,
        catalogAvailable: true,
      });
      await unlink(droidBackupPath(customDataDir, customSettings));
      await writeGlobalConfig(home, {
        harnesses: {
          [HARNESS.FACTORY]: {
            enabled: false,
            provider: "fireworks",
            customPaths: [{ configPath: customSettings, dataDir: customDataDir }],
          },
        },
      });

      const notes = await reapplyDroidKeyHelperOnUpgrade(home, { env: {} });
      assert.equal(notes.length, 1);
      assert.match(notes[0], /Couldn't update Factory Droid's Fireworks key lookup/);
      assert.match(notes[0], /--config-path/);
      assert.match(notes[0], /--data-dir/);
      assert.equal(droidKeyHelperCommand(parseDroidSettings(await readFile(customSettings, "utf8"))), oldHelper);

      // Once up to date, a missing backup emits no spurious note.
      await enableDroidFireworks({
        settingsPath: customSettings,
        dataDir: customDataDir,
        effectiveApiKey: KEY,
        apiKeyHelper: current,
        catalogModelIds: CATALOG,
        catalogAvailable: true,
      });
      await unlink(droidBackupPath(customDataDir, customSettings));
      assert.deepEqual(await reapplyDroidKeyHelperOnUpgrade(home, { env: {} }), []);
    });
  });

  it("refuses to rewrite an unbacked default settings file even when harness is enabled", async () => {
    await withTempHomeEnv("droid-default-unbacked-repoint", async (home) => {
      const paths = await seed(home);
      const unrecordedDataDir = path.join(home, "unrecorded-backups");
      const current = nexusDroidKeyHelperCommand(home);
      const scriptPath = claudeKeyHelperParts(current).entry[0];
      const oldHelper = current.replace(scriptPath, path.join(home, "old", "nexus-key-export.mjs"));
      await enableDroidFireworks({
        settingsPath: paths.settingsPath,
        dataDir: unrecordedDataDir,
        effectiveApiKey: KEY,
        apiKeyHelper: oldHelper,
        catalogModelIds: CATALOG,
        catalogAvailable: true,
      });
      await writeGlobalConfig(home, {
        harnesses: {
          [HARNESS.FACTORY]: { enabled: true, provider: "fireworks" },
        },
      });

      const notes = await reapplyDroidKeyHelperOnUpgrade(home, { env: {} });
      assert.equal(notes.length, 1);
      assert.match(notes[0], /Couldn't update Factory Droid's Fireworks key lookup/);
      assert.match(notes[0], /nexus factory on/);
      assert.match(notes[0], /--data-dir/);
      assert.equal(droidKeyHelperCommand(parseDroidSettings(await readFile(paths.settingsPath, "utf8"))), oldHelper);
      // Exact restore with the user's original --data-dir stays intact.
      assert.equal(await disableDroidFireworks({ settingsPath: paths.settingsPath, dataDir: unrecordedDataDir }), "restored");
      assert.equal(await readFile(paths.settingsPath, "utf8"), ORIGINAL);
    });
  });

  it("rejects an oversized Droid backup during upgrade without reading it unboundedly", async () => {
    await withTempHomeEnv("droid-oversized-backup-repoint", async (home) => {
      const paths = await seed(home);
      const current = nexusDroidKeyHelperCommand(home);
      const scriptPath = claudeKeyHelperParts(current).entry[0];
      const oldHelper = current.replace(scriptPath, path.join(home, "old", "nexus-key-export.mjs"));
      await on(paths, { apiKeyHelper: oldHelper });
      const backupFile = droidBackupPath(paths.dataDir, paths.settingsPath);
      await truncate(backupFile, DROID_MAX_BACKUP_BYTES + 1);
      await writeGlobalConfig(home, {
        harnesses: { [HARNESS.FACTORY]: { enabled: true, provider: "fireworks" } },
      });

      const notes = await reapplyDroidKeyHelperOnUpgrade(home, { env: {} });
      assert.deepEqual(notes, [DROID_KEY_HELPER_FAILURE]);
      assert.equal(droidKeyHelperCommand(parseDroidSettings(await readFile(paths.settingsPath, "utf8"))), oldHelper);
    });
  });

  itIfSymlinks("prefers a tracked backup target over an untracked path alias for the same settings file", async () => {
    await withTempHomeEnv("droid-alias-tracked-repoint", async (home) => {
      const paths = await seed(home);
      const aliasDir = path.join(home, "factory-alias");
      await symlink(path.dirname(paths.settingsPath), aliasDir);
      const aliasSettings = path.join(aliasDir, "settings.json");
      const customDataDir = path.join(home, "alias-backups");

      const current = nexusDroidKeyHelperCommand(home);
      const scriptPath = claudeKeyHelperParts(current).entry[0];
      const oldHelper = current.replace(scriptPath, path.join(home, "old", "nexus-key-export.mjs"));
      await enableDroidFireworks({
        settingsPath: aliasSettings,
        dataDir: customDataDir,
        effectiveApiKey: KEY,
        apiKeyHelper: oldHelper,
        catalogModelIds: CATALOG,
        catalogAvailable: true,
      });
      await writeGlobalConfig(home, {
        harnesses: {
          [HARNESS.FACTORY]: {
            enabled: true,
            provider: "fireworks",
            customPaths: [{ configPath: aliasSettings, dataDir: customDataDir }],
          },
        },
      });

      const notes = await reapplyDroidKeyHelperOnUpgrade(home, { env: {} });
      assert.deepEqual(notes, [DROID_KEY_HELPER_MOVED_NOTE]);
      assert.equal(droidKeyHelperCommand(parseDroidSettings(await readFile(paths.settingsPath, "utf8"))), current);
      assert.equal(await disableDroidFireworks({ settingsPath: aliasSettings, dataDir: customDataDir }), "restored");
      assert.equal(await readFile(paths.settingsPath, "utf8"), ORIGINAL);
    });
  });

  it("key sync and upgrade repoint leave wrapped nexus-key-export.mjs helpers untouched without writing plaintext keys", async () => {
    await withTempHomeEnv("droid-wrapped-helper-sync", async (home) => {
      const paths = await seed(home);
      const wrappers = [
        `/home/u/bin/wrapper /opt/nexus/bin/nexus-key-export.mjs --home "${home}" key export --stored-only`,
        `/usr/local/bin/node /opt/nexus/bin/nexus-key-export.mjs --home "${home}" key export --stored-only | cat`,
      ];
      await writeGlobalConfig(home, {
        harnesses: { [HARNESS.FACTORY]: { enabled: true, provider: "fireworks" } },
      });

      for (const wrappedHelper of wrappers) {
        await enableDroidFireworks({
          ...paths,
          effectiveApiKey: KEY,
          apiKeyHelper: wrappedHelper,
          catalogModelIds: CATALOG,
          catalogAvailable: true,
        });

        assert.equal(await refreshDroidGatewayKey({ ...paths, fireworksKey: "fw_rotated_key_999" }), false, wrappedHelper);
        const synced = await syncBakedKeys(home, "fw_rotated_key_999");
        assert.ok(synced.unconfirmed.some((entry) => entry.label === "Factory Droid"), wrappedHelper);
        assert.deepEqual(await reapplyDroidKeyHelperOnUpgrade(home, { env: {} }), [], wrappedHelper);

        const raw = await readFile(paths.settingsPath, "utf8");
        assert.ok(!raw.includes("fw_rotated_key_999"), wrappedHelper);
        assert.ok(!raw.includes(KEY), wrappedHelper);
        for (const row of nexusRows(parseDroidSettings(raw))) {
          assert.equal(row.apiKeyHelper, wrappedHelper);
          assert.equal(Object.hasOwn(row, "apiKey"), false);
        }
      }
    });
  });

  it("keeps recorded --data-dir association when plain factory off fails and recovers deleted settings.json from it", async () => {
    await withTempHomeEnv("droid-off-keeps-datadir-on-fail-and-recovers-deleted", async (home) => {
      const paths = await seed(home);
      const customDataDir = path.join(home, "droid-custom");
      const env = { HOME: home, FIREWORKS_API_KEY: "" };
      assert.equal((await runFireconnect(["login", "--api-key", KEY], env)).code, 0);

      const onRun = await runFireconnect(["factory", "on", "--skip-install-check", "--data-dir", customDataDir], env);
      assert.equal(onRun.code, 0, onRun.stderr);
      assert.deepEqual((await readGlobalConfig(home)).harnesses.factory.customPaths, [{ dataDir: customDataDir }]);

      // Unparseable settings.json makes plain off fail: the recorded backup association must remain.
      await writeFile(paths.settingsPath, "{not valid json");
      const failedOff = await runFireconnect(["factory", "off"], env);
      assert.notEqual(failedOff.code, 0);
      assert.deepEqual((await readGlobalConfig(home)).harnesses.factory.customPaths, [{ dataDir: customDataDir }]);
      assert.equal(await inspectDroidBackup({ settingsPath: paths.settingsPath, dataDir: customDataDir }), "snapshot");

      // Deleted settings.json is immediately recovered by plain off from the recorded customDataDir snapshot.
      await unlink(paths.settingsPath);
      const recoveredOff = await runFireconnect(["factory", "off"], env);
      assert.equal(recoveredOff.code, 0, recoveredOff.stderr);
      assert.equal(await readFile(paths.settingsPath, "utf8"), ORIGINAL);
      assert.equal((await readGlobalConfig(home)).harnesses.factory.customPaths, undefined);
      assert.equal(await inspectDroidBackup({ settingsPath: paths.settingsPath, dataDir: customDataDir }), "none");
    });
  });

  it("restores original Droid settings and model immediately on off in both data-dir orders and after edits", async () => {
    for (const order of ["custom-first", "default-first"]) {
      for (const editAfterOn of [false, true]) {
        await withTempHomeEnv(`droid-off-${order}-${editAfterOn ? "edited" : "exact"}`, async (home) => {
          const paths = await seed(home);
          const customDataDir = path.join(home, "droid-custom");
          const env = { HOME: home, FIREWORKS_API_KEY: "" };
          assert.equal((await runFireconnect(["login", "--api-key", KEY], env)).code, 0);

          if (order === "custom-first") {
            assert.equal((await runFireconnect(["factory", "on", "--skip-install-check", "--data-dir", customDataDir], env)).code, 0);
          } else {
            assert.equal((await runFireconnect(["factory", "on", "--skip-install-check"], env)).code, 0);
            assert.equal((await runFireconnect(["factory", "on", "--skip-install-check", "--data-dir", customDataDir], env)).code, 0);
          }

          if (editAfterOn) {
            const settings = await readSettings(paths.settingsPath);
            settings.autonomyLevel = "high";
            await writeFile(paths.settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
          }

          const offArgs = order === "custom-first"
            ? ["factory", "off"]
            : ["factory", "off", "--data-dir", customDataDir];
          const off = await runFireconnect(offArgs, env);
          assert.equal(off.code, 0, off.stderr);
          if (editAfterOn) {
            const restored = await readSettings(paths.settingsPath);
            assert.equal(restored.autonomyLevel, "high");
            assert.equal(restored.model, "example-builtin-model");
            assert.deepEqual(restored.customModels, [USER_ROW]);
          } else {
            assert.equal(await readFile(paths.settingsPath, "utf8"), ORIGINAL);
          }
          assert.equal(await inspectDroidBackup({ settingsPath: paths.settingsPath, dataDir: paths.dataDir }), "none");
          assert.equal(await inspectDroidBackup({ settingsPath: paths.settingsPath, dataDir: customDataDir }), "none");
          assert.equal((await readGlobalConfig(home)).harnesses.factory.customPaths, undefined);
        });
      }
    }
  });

  it("retires default --data-dir on plain factory off while keeping another --config-path --data-dir record", async () => {
    await withTempHomeEnv("droid-off-retires-default-keeps-other", async (home) => {
      const paths = await seed(home);
      const customDataDir = path.join(home, "droid-custom");
      const otherSettings = path.join(home, "other-droid", "settings.json");
      const otherDataDir = path.join(home, "other-droid-backups");
      const otherOriginal = '{\n  // second profile\n  "model": "other-builtin-model",\n  "autonomyLevel": "low"\n}\n';
      await mkdir(path.dirname(otherSettings), { recursive: true });
      await writeFile(otherSettings, otherOriginal);

      const env = { HOME: home, FIREWORKS_API_KEY: "" };
      assert.equal((await runFireconnect(["login", "--api-key", KEY], env)).code, 0);

      const defaultOn = await runFireconnect(["factory", "on", "--skip-install-check", "--data-dir", customDataDir], env);
      assert.equal(defaultOn.code, 0, defaultOn.stderr);
      const otherOn = await runFireconnect(
        ["factory", "on", "--skip-install-check", "--config-path", otherSettings, "--data-dir", otherDataDir],
        env,
      );
      assert.equal(otherOn.code, 0, otherOn.stderr);
      assert.deepEqual((await readGlobalConfig(home)).harnesses.factory.customPaths, [
        { dataDir: customDataDir },
        { configPath: otherSettings, dataDir: otherDataDir },
      ]);

      const plainOff = await runFireconnect(["factory", "off"], env);
      assert.equal(plainOff.code, 0, plainOff.stderr);
      assert.equal(await isHarnessRouted(droidAdapter, { home }), false);
      assert.equal(await readFile(paths.settingsPath, "utf8"), ORIGINAL);
      assert.equal(await isHarnessRouted(droidAdapter, { home, configPath: otherSettings }), true);
      assert.deepEqual((await readGlobalConfig(home)).harnesses.factory.customPaths, [
        { configPath: otherSettings, dataDir: otherDataDir },
      ]);
      assert.equal(await inspectDroidBackup({ settingsPath: paths.settingsPath, dataDir: customDataDir }), "none");
      assert.equal(await inspectDroidBackup({ settingsPath: otherSettings, dataDir: otherDataDir }), "exact");

      const uninstall = await runFireconnect(["uninstall", "--force"], env);
      assert.equal(uninstall.code, 0, uninstall.stderr);
      assert.equal(await readFile(otherSettings, "utf8"), otherOriginal);
    });
  });

  it("retireDroidBackup removes only a backup matching settingsPath and leaves absent or foreign backups alone", async () => {
    await withTempHomeEnv("droid-retire-backup", async (home) => {
      const sharedDataDir = path.join(home, "shared-droid");
      const first = await seed(home);
      const firstPaths = { settingsPath: first.settingsPath, dataDir: sharedDataDir };
      const secondSettings = path.join(home, "second-droid", "settings.json");
      await mkdir(path.dirname(secondSettings), { recursive: true });
      await writeFile(secondSettings, ORIGINAL);
      const secondPaths = { settingsPath: secondSettings, dataDir: sharedDataDir };

      await on(firstPaths);
      await on(secondPaths);

      assert.equal(await retireDroidBackup(firstPaths), true);
      assert.equal(await inspectDroidBackup(firstPaths), "none");
      assert.equal(await retireDroidBackup(firstPaths), false);
      assert.equal(await inspectDroidBackup(secondPaths), "exact");

      const firstBackup = droidBackupPath(sharedDataDir, firstPaths.settingsPath);
      await writeFile(firstBackup, JSON.stringify({ configPath: path.join(home, "other", "settings.json") }), { mode: 0o600 });
      assert.equal(await retireDroidBackup(firstPaths), false);
      assert.ok((await stat(firstBackup)).isFile());

      await writeFile(firstBackup, "{not valid json", { mode: 0o600 });
      assert.equal(await retireDroidBackup(firstPaths), false);
      assert.ok((await stat(firstBackup)).isFile());
    });
  });

  itIfSymlinks("retireDroidBackup refuses to delete a backup whose target changed or lives behind symlinks", async () => {
    await withTempHomeEnv("droid-retire-backup-symlink", async (home) => {
      const targetA = path.join(home, "dotfiles", "a-settings.json");
      const targetB = path.join(home, "dotfiles", "b-settings.json");
      const linkSettings = droidSettingsPath(home);
      const dataDir = path.join(home, "droid-data");
      await mkdir(path.dirname(targetA), { recursive: true });
      await mkdir(path.dirname(linkSettings), { recursive: true });
      await writeFile(targetA, ORIGINAL);
      await writeFile(targetB, ORIGINAL);
      await symlink(targetA, linkSettings);

      await on({ settingsPath: linkSettings, dataDir });
      const backupFile = droidBackupPath(dataDir, linkSettings);

      await unlink(linkSettings);
      await symlink(targetB, linkSettings);
      assert.equal(await retireDroidBackup({ settingsPath: linkSettings, dataDir }), false);
      assert.ok((await stat(backupFile)).isFile());

      await unlink(linkSettings);
      await symlink(targetA, linkSettings);
      const linkedDataDir = path.join(home, "linked-data");
      await symlink(dataDir, linkedDataDir);
      assert.equal(await retireDroidBackup({ settingsPath: linkSettings, dataDir: linkedDataDir }), false);
      assert.ok((await stat(backupFile)).isFile());

      assert.equal(await retireDroidBackup({ settingsPath: linkSettings, dataDir }), true);
      assert.equal(await inspectDroidBackup({ settingsPath: linkSettings, dataDir }), "none");
    });
  });
});
