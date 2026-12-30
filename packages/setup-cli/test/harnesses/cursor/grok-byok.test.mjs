import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  GROK_BYOK_AZURE_KEYS,
  GROK_BYOK_CLEANUP_FAILED_MESSAGE,
  GROK_BYOK_FIREWORKS_KEYS,
  decodeGrokByok,
  disableGrokByok,
  enableGrokByok,
  encodeGrokByok,
  grokByokBackupPath,
  grokByokKeyHash,
  grokByokPath,
  grokByokSyncEnabled,
  grokByokSyncNote,
  isNexusAzureRoute,
  isNexusFireworksRoute,
  hasPendingGrokByokOwner,
  isNexusFireworksSettings,
  mergeGrokByokAzure,
  mergeGrokByokFireworks,
  readGrokByokOwner,
} from "../../../lib/harnesses/cursor/grok-byok.mjs";
import {
  CURSOR_FIREWORKS_BASE_URL,
  cursorBackupPath,
  cursorDataDir,
  cursorProviderStatus,
  disableCursorFireworks,
  enableCursorAzure,
  enableCursorFireworks,
  readCursorState,
  restorePendingCursorGrokByok,
} from "../../../lib/harnesses/cursor/core.mjs";
import { isWindowsUncPath } from "../../../lib/io/safe-read.mjs";
import { migrateCursorGrokByokOnUpgrade } from "../../../lib/harnesses/cursor/upgrade-migrations.mjs";
import { cursorPathsFor } from "../../../lib/harness/context.mjs";
import { getHarness, listHarnessIdsToRestore } from "../../../lib/harness/registry.mjs";
import { HARNESS } from "../../../lib/harness/id.mjs";
import { runUninstallCommand } from "../../../lib/cli/commands/global.mjs";
import {
  applyItemTableWrites,
  ensureItemTable,
} from "../../../lib/harnesses/vscode/vscdb-sqlite.mjs";
import { loadNodeSqlite } from "../../../lib/io/sqlite.mjs";
import {
  isolatedProfileEnv,
  runCli,
  splitAzureKeyArgs,
  withIsolatedProfileEnv,
  withTempHome,
} from "../../helpers.mjs";
import { readGlobalConfig, writeGlobalConfig } from "../../../lib/config/global-config.mjs";

// The store is sealed with Cursor's Electron safeStorage key in production;
// the process-wide plaintext seam lets these tests write and read it headless.
process.env.NEXUS_VSCODE_SECRET_PLAINTEXT = "1";
// NEXUS_TEST=1 keeps the sync off unless a spec opts in.
process.env.NEXUS_GROK_BYOK_SYNC_IN_TEST = "1";

const APPLICATION_USER_KEY =
  "src.vs.platform.reactivestorage.browser.reactiveStorageServiceImpl.persistentStorage.applicationUser";

const editorKey = "fw_test_key_12345";
const AZURE_BASE_URL = "https://example-resource.services.ai.azure.com/openai/v1";

const runGrokCli = async (args, opts = {}) => {
  const { azure, rest } = splitAzureKeyArgs(args);
  if (azure) {
    await writeGlobalConfig(opts.home, { azure });
  }
  return runCli(rest, opts);
};

function baseBlob(overrides = {}) {
  return {
    openAIBaseUrl: null,
    useOpenAIKey: false,
    aiSettings: {
      userAddedModels: [],
      modelOverrideEnabled: [],
      modelConfig: {
        composer: { modelName: "default", maxMode: true, selectedModels: [{ modelId: "default", parameters: [] }] },
      },
    },
    ...overrides,
  };
}

/** A routed editor blob (markers + Fireworks route) for migration/teardown specs. */
function routedBlob(overrides = {}) {
  return baseBlob({
    openAIBaseUrl: CURSOR_FIREWORKS_BASE_URL,
    useOpenAIKey: true,
    aiSettings: {
      userAddedModels: ["nexus/auto"],
      modelOverrideEnabled: ["nexus/auto"],
      fireconnectAddedModels: ["nexus/auto"],
      modelConfig: {
        composer: { modelName: "nexus/auto", selectedModels: [{ modelId: "nexus/auto", parameters: [] }] },
      },
    },
    ...overrides,
  });
}

async function writeCursorDb(dbPath, blob, opts = {}) {
  await ensureItemTable(dbPath);
  const writes = [{ op: "set", key: APPLICATION_USER_KEY, value: JSON.stringify(blob) }];
  if (opts.openAIKey != null) {
    writes.push({ op: "set", key: "secret://cursorAuth/openAIKey", value: String(opts.openAIKey) });
  }
  await applyItemTableWrites(dbPath, writes);
}

/** Seed the agent window's store the way the app writes it (plaintext under the seam). */
async function writeByokStore(home, value) {
  const file = grokByokPath(home);
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const text = typeof value === "string" ? value : JSON.stringify(value);
  await writeFile(file, text, { mode: 0o600 });
  return text;
}

async function readByokStore(home) {
  return readFile(grokByokPath(home), "utf8");
}

/** Snapshot path for the `--db-path` database these specs use. */
function backupPathFor(home, dbPath) {
  return grokByokBackupPath(path.join(home, ".nexus", "cursor"), dbPath);
}

const HAS_DB = (await loadNodeSqlite()) !== null
  || spawnSync("sqlite3", ["-version"], { encoding: "utf8" }).status === 0;
const itIfDb = HAS_DB ? it : it.skip;
const HAS_MKFIFO = process.platform !== "win32" && spawnSync("mkfifo", ["--help"]).error === undefined;

/* -------------------------------------------------------------------------- */
/* Pure transforms                                                             */
/* -------------------------------------------------------------------------- */

describe("Grok Build agent window store helpers", () => {
  it("resolves the store under the home's .grok/build-desktop folder and keys snapshots by database", () => {
    assert.equal(grokByokPath("/home/u"), path.join("/home/u", ".grok", "build-desktop", "byok.json"));
    const a = grokByokBackupPath("/data", "/home/u/one.vscdb");
    const b = grokByokBackupPath("/data", "/home/u/two.vscdb");
    assert.match(a, /grok-byok-backup\.[0-9a-f]{16}\.json$/);
    assert.notEqual(a, b, "two routed databases never share one agent-window snapshot");
    assert.equal(grokByokBackupPath("/data", "/home/u/one.vscdb"), a);
  });

  it("round-trips settings through encode/decode (plaintext seam)", () => {
    const settings = { openAIKey: "fw_test_key_12345", useOpenAIKey: true, openAIBaseUrl: CURSOR_FIREWORKS_BASE_URL };
    const text = encodeGrokByok(settings);
    assert.deepEqual(JSON.parse(text), settings);
    assert.deepEqual(decodeGrokByok(text), { settings, sealed: false });
  });

  it("decode rejects text that is not the store's shape", () => {
    assert.equal(decodeGrokByok(""), null);
    assert.equal(decodeGrokByok("not json"), null);
    assert.equal(decodeGrokByok("[]"), null);
    assert.equal(decodeGrokByok(JSON.stringify({ sealed: "bm90LWEtc2VhbGVkLXBheWxvYWQ=" })), null);
  });

  it("mergeGrokByokFireworks writes the gateway route and leaves other providers alone", () => {
    const before = {
      openAIKey: "sk-old",
      useOpenAIKey: false,
      openAIBaseUrl: null,
      claudeKey: "sk-ant-user",
      useClaudeKey: true,
      googleKey: "AIza-user",
      useAzure: true,
      azureBaseUrl: "https://example.openai.azure.com",
      useBedrock: true,
      clearedKeys: ["openAIKey", "claudeKey"],
    };
    const snapshot = structuredClone(before);
    const next = mergeGrokByokFireworks(before, { apiKey: "fw_test_key_12345", baseUrl: CURSOR_FIREWORKS_BASE_URL });
    assert.deepEqual(before, snapshot, "input is not mutated");
    assert.equal(next.openAIKey, "fw_test_key_12345");
    assert.equal(next.useOpenAIKey, true);
    assert.equal(next.openAIBaseUrl, CURSOR_FIREWORKS_BASE_URL);
    // Azure/Bedrock outrank the OpenAI-compatible fields in the app.
    assert.equal(next.useAzure, false);
    assert.equal(next.useBedrock, false);
    assert.equal(next.claudeKey, "sk-ant-user");
    assert.equal(next.useClaudeKey, true);
    assert.equal(next.googleKey, "AIza-user");
    assert.equal(next.azureBaseUrl, "https://example.openai.azure.com");
    assert.deepEqual(next.clearedKeys, ["claudeKey"]);
  });

  it("mergeGrokByokAzure points the window at the Foundry deployment", () => {
    const next = mergeGrokByokAzure(
      { openAIKey: "fw_old", useOpenAIKey: true, useBedrock: true, clearedKeys: ["azureApiKey", "openAIKey"] },
      { apiKey: "azure-key", baseUrl: AZURE_BASE_URL, deployment: "test-deployment" },
    );
    assert.equal(next.useAzure, true);
    assert.equal(next.azureApiKey, "azure-key");
    assert.equal(next.azureBaseUrl, AZURE_BASE_URL);
    assert.equal(next.azureDeployment, "test-deployment");
    assert.equal(next.useBedrock, false);
    assert.deepEqual(next.clearedKeys, ["openAIKey"]);
  });

  it("route predicates separate a Nexus-shaped route from other setups", () => {
    const fw = { openAIKey: "fw_abc", openAIBaseUrl: CURSOR_FIREWORKS_BASE_URL, useOpenAIKey: true };
    assert.equal(isNexusFireworksSettings(fw), true);
    assert.equal(isNexusFireworksRoute(fw), true);
    assert.equal(isNexusFireworksSettings({ ...fw, openAIBaseUrl: "https://us.api.fireworks.ai/inference/v1" }), true);
    assert.equal(isNexusFireworksRoute({ ...fw, useOpenAIKey: false }), false, "a disabled route is not active");
    assert.equal(isNexusFireworksSettings({ ...fw, openAIBaseUrl: "https://api.openai.com/v1" }), false);
    assert.equal(isNexusFireworksSettings({ ...fw, openAIKey: "sk-user" }), false);
    assert.equal(isNexusFireworksSettings({}), false);

    const azure = { useAzure: true, azureBaseUrl: AZURE_BASE_URL, azureApiKey: "k" };
    assert.equal(isNexusAzureRoute(azure), true);
    assert.equal(isNexusAzureRoute({ ...azure, useAzure: false }), false);
    assert.equal(isNexusAzureRoute({ ...azure, azureBaseUrl: "" }), false);
    assert.equal(isNexusAzureRoute({ ...azure, azureApiKey: "  " }), false);
  });

  it("names the Fireworks-owned keys it restores", () => {
    assert.deepEqual([...GROK_BYOK_FIREWORKS_KEYS].sort(), [
      "openAIBaseUrl",
      "openAIKey",
      "useAzure",
      "useBedrock",
      "useOpenAIKey",
    ]);
  });

  it("gates the sync behind a kill-switch and a NEXUS_TEST opt-in", () => {
    assert.equal(grokByokSyncEnabled({}), true);
    assert.equal(grokByokSyncEnabled({ NEXUS_GROK_BYOK_SYNC: "0" }), false);
    assert.equal(grokByokSyncEnabled({ NEXUS_GROK_BYOK_SYNC: "0", NEXUS_TEST: "1", NEXUS_GROK_BYOK_SYNC_IN_TEST: "1" }), false);
    assert.equal(grokByokSyncEnabled({ NEXUS_TEST: "1" }), false);
    assert.equal(grokByokSyncEnabled({ NEXUS_TEST: "1", NEXUS_GROK_BYOK_SYNC_IN_TEST: "1" }), true);
  });

  it("prints the Settings note only for a store Nexus could not sync", () => {
    for (const status of ["unreadable", "unavailable"]) {
      assert.match(grokByokSyncNote(status), /agent window keeps its own API key setting/);
      assert.match(grokByokSyncNote(status), /Settings → Models/);
    }
    for (const status of ["updated", "synced", "skipped", "owned", "disabled", "missing", "restored", "stripped", "none"]) {
      assert.equal(grokByokSyncNote(status), "");
    }
  });
});

/* -------------------------------------------------------------------------- */
/* CLI integration against a temp state.vscdb + temp ~/.grok store             */
/* -------------------------------------------------------------------------- */

describe("grok harness keeps Grok Build's agent window store in sync", () => {
  itIfDb("on writes the Fireworks route into an existing store and keeps the app's other providers", async () => {
    await withTempHome("grok-byok-on-", async (home) => {
      const dbPath = path.join(home, "state.vscdb");
      await writeCursorDb(dbPath, baseBlob());
      await writeByokStore(home, {
        openAIKey: "fw_stale_key_000000",
        useOpenAIKey: false,
        openAIBaseUrl: null,
        claudeKey: "sk-ant-user",
        useClaudeKey: true,
        clearedKeys: ["openAIKey", "claudeKey"],
      });

      const r = await (await runGrokCli(["login", "--api-key", "fw_test_key_12345"], { home }), await runGrokCli(["grok", "on", "--db-path", dbPath, "--force"], { home }));
      assert.equal(r.code, 0, `stderr: ${r.stderr}`);

      const store = JSON.parse(await readByokStore(home));
      assert.equal(store.openAIKey, "fw_test_key_12345");
      assert.equal(store.useOpenAIKey, true);
      assert.equal(store.openAIBaseUrl, CURSOR_FIREWORKS_BASE_URL);
      assert.equal(store.useAzure, false);
      assert.equal(store.useBedrock, false);
      // Other providers and their cleared-key markers stay untouched.
      assert.equal(store.claudeKey, "sk-ant-user");
      assert.equal(store.useClaudeKey, true);
      assert.deepEqual(store.clearedKeys, ["claudeKey"]);
    });
  });

  itIfDb("on leaves a missing store missing (a fresh window imports the editor state itself)", async () => {
    await withTempHome("grok-byok-missing-", async (home) => {
      const dbPath = path.join(home, "state.vscdb");
      await writeCursorDb(dbPath, baseBlob());

      const r = await (await runGrokCli(["login", "--api-key", "fw_test_key_12345"], { home }), await runGrokCli(["grok", "on", "--db-path", dbPath, "--force"], { home }));
      assert.equal(r.code, 0, `stderr: ${r.stderr}`);
      await assert.rejects(readByokStore(home), { code: "ENOENT" });
    });
  });

  itIfDb("on leaves an unreadable store alone and warns where to check the setting", async () => {
    await withTempHome("grok-byok-unreadable-", async (home) => {
      const dbPath = path.join(home, "state.vscdb");
      await writeCursorDb(dbPath, baseBlob());
      const sealedByAnotherKey = JSON.stringify({ sealed: "bm90LWEtc2VhbGVkLXBheWxvYWQ=" });
      await writeByokStore(home, sealedByAnotherKey);

      const r = await (await runGrokCli(["login", "--api-key", "fw_test_key_12345"], { home }), await runGrokCli(["grok", "on", "--db-path", dbPath, "--force"], { home }));
      assert.equal(r.code, 0, `stderr: ${r.stderr}`);
      assert.equal(await readByokStore(home), sealedByAnotherKey, "unreadable store is untouched");
      assert.match(r.stdout, /agent window keeps its own API key setting/);
      assert.match(r.stdout, /Settings → Models/);
    });
  });

  itIfDb("on reports its agent-window status to the caller", async () => {
    await withTempHome("grok-byok-status-", async (home) => {
      await withIsolatedProfileEnv(home, async () => {
        const dbPath = path.join(home, "state.vscdb");
        const dataDir = path.join(home, ".nexus", "cursor");
        await ensureItemTable(dbPath);
        const enable = (extra = {}) => enableCursorFireworks({
          dbPath,
          dataDir,
          home,
          apiKey: "fw_test_key_12345",
          modelId: "auto",
          catalogUnavailable: true,
          ...extra,
        });
        assert.equal((await enable()).grokByok, "missing");
        await writeByokStore(home, { openAIKey: "sk-prior", useOpenAIKey: false, openAIBaseUrl: null });
        assert.equal((await enable()).grokByok, "updated");
        assert.equal(JSON.parse(await readByokStore(home)).openAIBaseUrl, CURSOR_FIREWORKS_BASE_URL, "the global gateway URL is used");
        assert.equal((await enable()).grokByok, "synced");
        await writeByokStore(home, JSON.stringify({ sealed: "bm90LWEtc2VhbGVkLXBheWxvYWQ=" }));
        assert.equal((await enable()).grokByok, "unreadable");

        // An unwritable snapshot location reports "unavailable" (never plaintext).
        const blocked = path.join(home, "not-a-dir");
        await writeFile(blocked, "x");
        await writeByokStore(home, { openAIKey: "sk-prior", useOpenAIKey: false, openAIBaseUrl: null });
        const status = await enableGrokByok({
          home,
          dataDir: blocked,
          dbPath,
          patch: (settings) => mergeGrokByokFireworks(settings, { apiKey: "fw_test_key_12345", baseUrl: CURSOR_FIREWORKS_BASE_URL }),
          ownedKeys: GROK_BYOK_FIREWORKS_KEYS,
          clearedKey: "openAIKey",
        });
        assert.equal(status, "unavailable");
        assert.equal(JSON.parse(await readByokStore(home)).openAIKey, "sk-prior", "store untouched on failure");
      });
    });
  });

  itIfDb("the kill-switch and NEXUS_TEST gate stop every store write", async () => {
    await withTempHome("grok-byok-gate-", async (home) => {
      const dbPath = path.join(home, "state.vscdb");
      await writeCursorDb(dbPath, baseBlob());
      const original = await writeByokStore(home, { openAIKey: "sk-prior", useOpenAIKey: false, openAIBaseUrl: null });
      const login = await runGrokCli(["login", "--api-key", "fw_test_key_12345"], { home });
      assert.equal(login.code, 0, `stderr: ${login.stderr}`);

      const gatedByTest = await runGrokCli(["grok", "on", "--db-path", dbPath, "--force"], {
        home,
        env: { NEXUS_GROK_BYOK_SYNC_IN_TEST: "" },
      });
      assert.equal(gatedByTest.code, 0, `stderr: ${gatedByTest.stderr}`);
      assert.equal(await readByokStore(home), original);

      const gatedBySwitch = await runGrokCli(["grok", "on", "--db-path", dbPath, "--force"], {
        home,
        env: { NEXUS_GROK_BYOK_SYNC: "0" },
      });
      assert.equal(gatedBySwitch.code, 0, `stderr: ${gatedBySwitch.stderr}`);
      assert.equal(await readByokStore(home), original);

      const off = await runGrokCli(["grok", "off", "--db-path", dbPath, "--force"], { home });
      assert.equal(off.code, 0, `stderr: ${off.stderr}`);
      assert.equal(await readByokStore(home), original);
    });
  });

  itIfDb("on -> off restores the pre-on store bytes exactly", async () => {
    await withTempHome("grok-byok-off-restore-", async (home) => {
      const dbPath = path.join(home, "state.vscdb");
      await writeCursorDb(dbPath, baseBlob());
      const original = JSON.stringify({ useOpenAIKey: false, openAIKey: "", openAIBaseUrl: null, googleKey: "AIza-user" }, null, 2);
      await writeByokStore(home, original);

      const on = await (await runGrokCli(["login", "--api-key", "fw_test_key_12345"], { home }), await runGrokCli(["grok", "on", "--db-path", dbPath, "--force"], { home }));
      assert.equal(on.code, 0, `stderr: ${on.stderr}`);
      assert.notEqual(await readByokStore(home), original);

      const off = await runGrokCli(["grok", "off", "--db-path", dbPath, "--force"], { home });
      assert.equal(off.code, 0, `stderr: ${off.stderr}`);
      assert.equal(await readByokStore(home), original);
      await assert.rejects(readFile(backupPathFor(home, dbPath)), { code: "ENOENT" });
    });
  });

  itIfDb("re-on keeps the original snapshot and off still restores it", async () => {
    await withTempHome("grok-byok-reon-", async (home) => {
      const dbPath = path.join(home, "state.vscdb");
      await writeCursorDb(dbPath, baseBlob());
      const original = await writeByokStore(home, { openAIKey: "sk-prior", useOpenAIKey: false, openAIBaseUrl: "https://prior.example/v1" });

      const login = await runGrokCli(["login", "--api-key", "fw_test_key_12345"], { home });
      assert.equal(login.code, 0, `stderr: ${login.stderr}`);
      const first = await runGrokCli(["grok", "on", "--db-path", dbPath, "--force"], { home });
      assert.equal(first.code, 0, `stderr: ${first.stderr}`);
      const afterFirst = await readByokStore(home);
      const second = await runGrokCli(["grok", "on", "--db-path", dbPath, "--force"], { home });
      assert.equal(second.code, 0, `stderr: ${second.stderr}`);
      assert.equal(await readByokStore(home), afterFirst, "a synced store is not rewritten");
      assert.equal(JSON.parse(afterFirst).openAIKey, "fw_test_key_12345");

      const off = await runGrokCli(["grok", "off", "--db-path", dbPath, "--force"], { home });
      assert.equal(off.code, 0, `stderr: ${off.stderr}`);
      assert.equal(await readByokStore(home), original);
    });
  });

  itIfDb("off reverts only Nexus's keys when the app rewrote the store while on", async () => {
    await withTempHome("grok-byok-engine-edit-", async (home) => {
      const dbPath = path.join(home, "state.vscdb");
      await writeCursorDb(dbPath, baseBlob());
      await writeByokStore(home, { openAIKey: "sk-prior", useOpenAIKey: true, openAIBaseUrl: "https://prior.example/v1", claudeKey: "sk-ant-old", useClaudeKey: false });

      const on = await (await runGrokCli(["login", "--api-key", "fw_test_key_12345"], { home }), await runGrokCli(["grok", "on", "--db-path", dbPath, "--force"], { home }));
      assert.equal(on.code, 0, `stderr: ${on.stderr}`);

      // The app saves its settings again while routed (the user enabled
      // Anthropic in the agent window): different bytes, same Nexus keys.
      const engineSaved = JSON.parse(await readByokStore(home));
      engineSaved.claudeKey = "sk-ant-new";
      engineSaved.useClaudeKey = true;
      await writeByokStore(home, engineSaved);

      const off = await runGrokCli(["grok", "off", "--db-path", dbPath, "--force"], { home });
      assert.equal(off.code, 0, `stderr: ${off.stderr}`);

      const after = JSON.parse(await readByokStore(home));
      assert.equal(after.openAIKey, "sk-prior");
      assert.equal(after.useOpenAIKey, true);
      assert.equal(after.openAIBaseUrl, "https://prior.example/v1");
      assert.equal(after.claudeKey, "sk-ant-new", "the user's edit made while on survives");
      assert.equal(after.useClaudeKey, true);
    });
  });

  itIfDb("re-on with a rotated key keeps an edit the app made in between", async () => {
    await withTempHome("grok-byok-reon-edit-", async (home) => {
      const dbPath = path.join(home, "state.vscdb");
      await writeCursorDb(dbPath, baseBlob());
      await writeByokStore(home, { openAIKey: "sk-prior", useOpenAIKey: false, openAIBaseUrl: null, claudeKey: "sk-ant-old", useClaudeKey: false });

      const login = await runGrokCli(["login", "--api-key", "fw_test_key_12345"], { home });
      assert.equal(login.code, 0, `stderr: ${login.stderr}`);
      const on = await runGrokCli(["grok", "on", "--db-path", dbPath, "--force"], { home });
      assert.equal(on.code, 0, `stderr: ${on.stderr}`);

      // Anthropic edit made in the agent window while routed.
      const edited = JSON.parse(await readByokStore(home));
      edited.claudeKey = "sk-ant-new";
      edited.useClaudeKey = true;
      await writeByokStore(home, edited);

      // Key rotation: login with a new key, re-on.
      const relogin = await runGrokCli(["login", "--api-key", "fw_test_key_rotated_999"], { home });
      assert.equal(relogin.code, 0, `stderr: ${relogin.stderr}`);
      const reon = await runGrokCli(["grok", "on", "--db-path", dbPath, "--force"], { home });
      assert.equal(reon.code, 0, `stderr: ${reon.stderr}`);
      const synced = JSON.parse(await readByokStore(home));
      assert.equal(synced.openAIKey, "fw_test_key_rotated_999");
      assert.equal(synced.claudeKey, "sk-ant-new");

      const off = await runGrokCli(["grok", "off", "--db-path", dbPath, "--force"], { home });
      assert.equal(off.code, 0, `stderr: ${off.stderr}`);
      const after = JSON.parse(await readByokStore(home));
      assert.equal(after.openAIKey, "sk-prior", "Nexus-owned keys revert to the original");
      assert.equal(after.useOpenAIKey, false);
      assert.equal(after.openAIBaseUrl, null);
      assert.equal(after.claudeKey, "sk-ant-new", "the edit made while routed survives the re-on");
      assert.equal(after.useClaudeKey, true);
    });
  });

  itIfDb("off keeps cleared-key markers the user added while routed", async () => {
    await withTempHome("grok-byok-cleared-", async (home) => {
      const dbPath = path.join(home, "state.vscdb");
      await writeCursorDb(dbPath, baseBlob());
      await writeByokStore(home, {
        openAIKey: "sk-prior",
        useOpenAIKey: false,
        openAIBaseUrl: null,
        clearedKeys: ["openAIKey", "claudeKey"],
      });

      const on = await (await runGrokCli(["login", "--api-key", "fw_test_key_12345"], { home }), await runGrokCli(["grok", "on", "--db-path", dbPath, "--force"], { home }));
      assert.equal(on.code, 0, `stderr: ${on.stderr}`);
      assert.deepEqual(JSON.parse(await readByokStore(home)).clearedKeys, ["claudeKey"]);

      // The user clears Google in the agent window while routed.
      const edited = JSON.parse(await readByokStore(home));
      edited.clearedKeys = ["claudeKey", "googleKey"];
      await writeByokStore(home, edited);

      const off = await runGrokCli(["grok", "off", "--db-path", dbPath, "--force"], { home });
      assert.equal(off.code, 0, `stderr: ${off.stderr}`);
      const after = JSON.parse(await readByokStore(home));
      assert.deepEqual(after.clearedKeys, ["claudeKey", "googleKey", "openAIKey"], "original marker restored, new marker kept");
    });
  });

  itIfDb("a provider the user cleared while routed stays cleared after off", async () => {
    await withTempHome("grok-byok-user-cleared-", async (home) => {
      const dbPath = path.join(home, "state.vscdb");
      await writeCursorDb(dbPath, baseBlob());
      await writeByokStore(home, { openAIKey: "sk-prior", useOpenAIKey: true, openAIBaseUrl: "https://prior.example/v1", claudeKey: "sk-ant-user" });

      const on = await (await runGrokCli(["login", "--api-key", "fw_test_key_12345"], { home }), await runGrokCli(["grok", "on", "--db-path", dbPath, "--force"], { home }));
      assert.equal(on.code, 0, `stderr: ${on.stderr}`);

      // The user removes the OpenAI key in the agent window while routed: the
      // app empties the fields and records the cleared marker.
      const cleared = JSON.parse(await readByokStore(home));
      cleared.openAIKey = "";
      cleared.useOpenAIKey = false;
      cleared.openAIBaseUrl = null;
      cleared.clearedKeys = ["openAIKey"];
      await writeByokStore(home, cleared);

      const off = await runGrokCli(["grok", "off", "--db-path", dbPath, "--force"], { home });
      assert.equal(off.code, 0, `stderr: ${off.stderr}`);
      const after = JSON.parse(await readByokStore(home));
      assert.equal(after.openAIKey, undefined, "the pre-on key is not restored over the user's clear");
      assert.equal(after.useOpenAIKey, undefined);
      assert.equal(after.openAIBaseUrl, undefined);
      assert.deepEqual(after.clearedKeys, ["openAIKey"], "the user's cleared marker is kept");
      assert.equal(after.claudeKey, "sk-ant-user", "other providers are untouched");
    });
  });

  itIfDb("a user's own Fireworks route is restored after on then off", async () => {
    await withTempHome("grok-byok-own-fw-", async (home) => {
      const dbPath = path.join(home, "state.vscdb");
      await writeCursorDb(dbPath, baseBlob());
      const own = await writeByokStore(home, {
        openAIKey: "fw_user_own_key_000000",
        useOpenAIKey: true,
        openAIBaseUrl: CURSOR_FIREWORKS_BASE_URL,
        claudeKey: "sk-ant-user",
      });

      const on = await (await runGrokCli(["login", "--api-key", "fw_test_key_12345"], { home }), await runGrokCli(["grok", "on", "--db-path", dbPath, "--force"], { home }));
      assert.equal(on.code, 0, `stderr: ${on.stderr}`);
      assert.equal(JSON.parse(await readByokStore(home)).openAIKey, "fw_test_key_12345");

      const off = await runGrokCli(["grok", "off", "--db-path", dbPath, "--force"], { home });
      assert.equal(off.code, 0, `stderr: ${off.stderr}`);
      assert.equal(await readByokStore(home), own, "the user's own Fireworks setup comes back");
    });
  });

  itIfDb("a user's own Azure route is restored after on --azure then off", async () => {
    await withTempHome("grok-byok-own-azure-", async (home) => {
      const dbPath = path.join(home, "state.vscdb");
      await writeCursorDb(dbPath, baseBlob());
      const own = await writeByokStore(home, {
        useAzure: true,
        azureBaseUrl: "https://example-resource.openai.azure.com/openai/v1",
        azureDeployment: "my-personal-deployment",
        azureApiKey: "my-personal-azure-key",
        claudeKey: "sk-ant-user",
      });

      const on = await runGrokCli(
        ["grok", "on", "--azure", "--base-url", "https://example-resource.services.ai.azure.com", "--api-key", "azure-test-key-1234567890", "--model", "test-deployment", "--db-path", dbPath, "--force"],
        { home },
      );
      assert.equal(on.code, 0, `stderr: ${on.stderr}`);
      assert.equal(JSON.parse(await readByokStore(home)).azureDeployment, "test-deployment");

      const off = await runGrokCli(["grok", "off", "--db-path", dbPath, "--force"], { home });
      assert.equal(off.code, 0, `stderr: ${off.stderr}`);
      assert.equal(await readByokStore(home), own, "the user's own Azure deployment comes back");
    });
  });

  for (const [action, difference] of [
    ["upgrade", "key"],
    ["re-enable", "key"],
    ["switch to Azure", "key"],
    ["upgrade", "endpoint"],
    ["re-enable", "editor ownership"],
    ["switch to Azure", "editor ownership"],
  ]) {
    itIfDb(`off preserves an unconfirmed Fireworks route after ${action} (different ${difference})`, async () => {
      await withTempHome("grok-byok-unconfirmed-", async (home) => {
        await withIsolatedProfileEnv(home, async () => {
          const { dbPath, dataDir } = cursorPathsFor({ home });
          await mkdir(path.dirname(dbPath), { recursive: true });
          const editor = difference === "editor ownership"
            ? baseBlob({ useOpenAIKey: true, openAIBaseUrl: CURSOR_FIREWORKS_BASE_URL })
            : routedBlob();
          await writeCursorDb(dbPath, editor, { openAIKey: editorKey });
          const original = await writeByokStore(home, {
            openAIKey: difference === "key" ? editorKey + "-unknown" : editorKey,
            useOpenAIKey: true,
            openAIBaseUrl: difference === "endpoint" ? "https://us.api.fireworks.ai/inference/v1" : CURSOR_FIREWORKS_BASE_URL,
          });
          const opts = { home, dbPath, dataDir };
          if (action === "upgrade") {
            await writeGlobalConfig(home, { harnesses: { cursor: { enabled: true, provider: "fireworks" } } });
            assert.equal(await migrateCursorGrokByokOnUpgrade(home, { isRunning: () => false }), true);
          } else if (action === "switch to Azure") {
            await enableCursorAzure({ ...opts, apiKey: "example-azure", baseUrl: AZURE_BASE_URL, modelId: "test-deployment" });
          } else {
            await enableCursorFireworks({ ...opts, apiKey: editorKey + "-rotated", catalogUnavailable: true });
          }
          assert.notEqual(await readByokStore(home), original);
          await disableCursorFireworks(opts);
          assert.equal(await readByokStore(home), original);
          if (difference === "editor ownership") {
            const restored = await readCursorState(dbPath, { keychain: false });
            assert.equal(restored.openAIKey, editorKey);
            assert.deepEqual(restored.blob, editor);
          }
        });
      });
    });
  }

  itIfDb("off disconnects the window instead of restoring a Nexus route it inherited", async () => {
    await withTempHome("grok-byok-inherited-", async (home) => {
      await withIsolatedProfileEnv(home, async () => {
        const { dbPath } = cursorPathsFor({ home });
        await mkdir(path.dirname(dbPath), { recursive: true });
        await writeCursorDb(dbPath, routedBlob(), { openAIKey: editorKey });
        await writeGlobalConfig(home, { harnesses: { cursor: { enabled: true, provider: "fireworks" } } });
        // The window imported the same key and endpoint from the routed editor.
        await writeByokStore(home, {
          openAIKey: editorKey,
          useOpenAIKey: true,
          openAIBaseUrl: CURSOR_FIREWORKS_BASE_URL,
          claudeKey: "sk-ant-user",
          useClaudeKey: true,
        });

        assert.equal(await migrateCursorGrokByokOnUpgrade(home, { isRunning: () => false }), true);
        assert.equal(JSON.parse(await readByokStore(home)).openAIKey, "fw_test_key_12345");

        const off = await runGrokCli(["grok", "off", "--db-path", dbPath, "--force"], { home });
        assert.equal(off.code, 0, `stderr: ${off.stderr}`);
        const after = JSON.parse(await readByokStore(home));
        assert.equal(after.openAIKey, undefined, "the inherited Nexus key is not restored");
        assert.equal(after.useOpenAIKey, undefined);
        assert.equal(after.openAIBaseUrl, undefined);
        assert.equal(after.claudeKey, "sk-ant-user", "other providers survive");
        assert.equal(after.useClaudeKey, true);
      });
    });
  });

  itIfDb("switching an inherited Fireworks route to Azure does not restore Fireworks on off", async () => {
    await withTempHome("grok-byok-inherited-switch-", async (home) => {
      await withIsolatedProfileEnv(home, async () => {
        const dbPath = path.join(home, "state.vscdb");
        await writeCursorDb(dbPath, routedBlob(), { openAIKey: editorKey });
        await writeByokStore(home, {
          openAIKey: editorKey,
          useOpenAIKey: true,
          openAIBaseUrl: CURSOR_FIREWORKS_BASE_URL,
          claudeKey: "sk-ant-user",
        });

        const on = await runGrokCli(
          ["grok", "on", "--azure", "--base-url", "https://example-resource.services.ai.azure.com", "--api-key", "azure-test-key-1234567890", "--model", "test-deployment", "--db-path", dbPath, "--force"],
          { home },
        );
        assert.equal(on.code, 0, `stderr: ${on.stderr}`);
        assert.equal(JSON.parse(await readByokStore(home)).useAzure, true);

        const off = await runGrokCli(["grok", "off", "--db-path", dbPath, "--force"], { home });
        assert.equal(off.code, 0, `stderr: ${off.stderr}`);
        const after = JSON.parse(await readByokStore(home));
        assert.equal(after.openAIKey, undefined, "the inherited Fireworks key is not reactivated");
        assert.equal(after.useOpenAIKey, undefined);
        assert.equal(after.useAzure, undefined);
        assert.equal(after.azureApiKey, undefined);
        assert.equal(after.claudeKey, "sk-ant-user");
      });
    });
  });

  itIfDb("off without a snapshot strips only a Nexus Fireworks route and keeps the rest", async () => {
    await withTempHome("grok-byok-strip-", async (home) => {
      const dbPath = path.join(home, "state.vscdb");
      // Routed by an older build: markers in the blob, no backup files.
      await writeCursorDb(dbPath, routedBlob(), { openAIKey: "fw_test_key_12345" });
      // The app imported that route when it first ran.
      await writeByokStore(home, {
        openAIKey: "fw_test_key_12345",
        useOpenAIKey: true,
        openAIBaseUrl: CURSOR_FIREWORKS_BASE_URL,
        useAzure: true,
        useBedrock: true,
        clearedKeys: ["openAIKey", "claudeKey"],
        claudeKey: "sk-ant-user",
        useClaudeKey: true,
      });

      const off = await runGrokCli(["grok", "off", "--db-path", dbPath, "--force"], { home });
      assert.equal(off.code, 0, `stderr: ${off.stderr}`);

      const after = JSON.parse(await readByokStore(home));
      assert.equal(after.openAIKey, "");
      assert.equal(after.useOpenAIKey, false);
      assert.equal(after.openAIBaseUrl, null);
      // Fields outside the Fireworks route are left exactly as they were.
      assert.equal(after.useAzure, true);
      assert.equal(after.useBedrock, true);
      assert.deepEqual(after.clearedKeys, ["openAIKey", "claudeKey"]);
      assert.equal(after.claudeKey, "sk-ant-user");
      assert.equal(after.useClaudeKey, true);
    });
  });

  itIfDb("off without a snapshot leaves a user's own OpenAI or proxy setup alone", async () => {
    await withTempHome("grok-byok-strip-foreign-", async (home) => {
      const dbPath = path.join(home, "state.vscdb");
      await writeCursorDb(dbPath, routedBlob(), { openAIKey: "fw_test_key_12345" });
      const own = await writeByokStore(home, {
        openAIKey: "sk-my-own-openai-key",
        useOpenAIKey: true,
        openAIBaseUrl: "https://api.openai.com/v1",
      });

      const off = await runGrokCli(["grok", "off", "--db-path", dbPath, "--force"], { home });
      assert.equal(off.code, 0, `stderr: ${off.stderr}`);
      assert.equal(await readByokStore(home), own);
    });
  });

  for (const scenario of ["disconnect", "reconnect", "switch to Fireworks", "different key", "different endpoint"]) {
    itIfDb("Azure first launch through the OpenAI-compatible editor fields handles " + scenario, async () => {
      await withTempHome("grok-byok-azure-import-", async (home) => {
        await withIsolatedProfileEnv(home, async () => {
          const dbPath = path.join(home, "state.vscdb");
          const opts = { home, dbPath, dataDir: cursorDataDir(home) };
          const azure = { ...opts, apiKey: "example-azure", baseUrl: AZURE_BASE_URL, modelId: "test-deployment" };
          await writeCursorDb(dbPath, baseBlob());
          assert.equal((await enableCursorAzure(azure)).grokByok, "missing");
          const editor = await readCursorState(dbPath, { keychain: false });
          // First launch copies these editor cells without a deployment.
          const imported = await writeByokStore(home, {
            openAIKey: scenario === "different key" ? "example-personal" : editor.openAIKey,
            openAIBaseUrl: scenario === "different endpoint" ? "https://proxy.example.com/v1" : editor.blob.openAIBaseUrl,
            useOpenAIKey: true,
            azureApiKey: "example-personal-azure",
            azureDeployment: "personal-deployment",
            azureBaseUrl: AZURE_BASE_URL,
            useAzure: true,
            clearedKeys: ["claudeKey"],
          });
          if (scenario === "reconnect") await enableCursorAzure(azure);
          if (scenario === "switch to Fireworks") {
            await enableCursorFireworks({ ...opts, apiKey: editorKey, catalogUnavailable: true });
          }
          await disableCursorFireworks(opts);
          if (scenario.startsWith("different")) {
            assert.equal(await readByokStore(home), imported);
            return;
          }
          const after = JSON.parse(await readByokStore(home));
          assert.ok(!after.openAIKey && !after.useOpenAIKey && !after.openAIBaseUrl);
          assert.equal(after.azureApiKey, "example-personal-azure");
          assert.equal(after.azureDeployment, "personal-deployment");
          assert.equal(after.useAzure, true);
          assert.deepEqual(after.clearedKeys, ["claudeKey"]);
        });
      });
    });
  }

  itIfDb("on --azure writes the Foundry deployment into the store and off restores it", async () => {
    await withTempHome("grok-byok-azure-", async (home) => {
      const dbPath = path.join(home, "state.vscdb");
      await writeCursorDb(dbPath, baseBlob());
      const original = await writeByokStore(home, { openAIKey: "", useOpenAIKey: false, openAIBaseUrl: null, claudeKey: "sk-ant-user" });

      const on = await runGrokCli(
        ["grok", "on", "--azure", "--base-url", "https://example-resource.services.ai.azure.com", "--api-key", "azure-test-key-1234567890", "--model", "test-deployment", "--db-path", dbPath, "--force"],
        { home },
      );
      assert.equal(on.code, 0, `stderr: ${on.stderr}`);
      const store = JSON.parse(await readByokStore(home));
      assert.equal(store.useAzure, true);
      assert.equal(store.azureApiKey, "azure-test-key-1234567890");
      assert.equal(store.azureBaseUrl, AZURE_BASE_URL);
      assert.equal(store.azureDeployment, "test-deployment");
      assert.equal(store.useBedrock, false);
      assert.equal(store.claudeKey, "sk-ant-user");

      const off = await runGrokCli(["grok", "off", "--db-path", dbPath, "--force"], { home });
      assert.equal(off.code, 0, `stderr: ${off.stderr}`);
      assert.equal(await readByokStore(home), original);
    });
  });

  itIfDb("on --azure warns when the agent window store cannot be updated", async () => {
    await withTempHome("grok-byok-azure-note-", async (home) => {
      const dbPath = path.join(home, "state.vscdb");
      await writeCursorDb(dbPath, baseBlob());
      await writeByokStore(home, JSON.stringify({ sealed: "bm90LWEtc2VhbGVkLXBheWxvYWQ=" }));

      const on = await runGrokCli(
        ["grok", "on", "--azure", "--base-url", "https://example-resource.services.ai.azure.com", "--api-key", "azure-test-key-1234567890", "--model", "test-deployment", "--db-path", dbPath, "--force"],
        { home },
      );
      assert.equal(on.code, 0, `stderr: ${on.stderr}`);
      assert.match(on.stdout, /agent window keeps its own API key setting/);
      assert.match(on.stdout, /Settings → Models/);
    });
  });

  itIfDb("off fails loudly when a pending window restore cannot run, and a retry finishes it", async () => {
    await withTempHome("grok-byok-off-fail-", async (home) => {
      const dbPath = path.join(home, "state.vscdb");
      await writeCursorDb(dbPath, baseBlob());
      await writeByokStore(home, { openAIKey: "sk-prior", useOpenAIKey: false, openAIBaseUrl: null });

      const on = await (await runGrokCli(["login", "--api-key", "fw_test_key_12345"], { home }), await runGrokCli(["grok", "on", "--db-path", dbPath, "--force"], { home }));
      assert.equal(on.code, 0, `stderr: ${on.stderr}`);
      const synced = await readByokStore(home);

      // The store becomes unreadable (e.g. locked keychain, or other bytes).
      await writeByokStore(home, "{ not json");
      const failed = await runGrokCli(["grok", "off", "--db-path", dbPath, "--force"], { home });
      assert.notEqual(failed.code, 0);
      assert.match(failed.stderr, /Couldn't restore Grok Build's agent window settings/);
      assert.match(failed.stderr, /nexus grok off/);
      // Nothing was torn down: the editor is still routed and both snapshots remain.
      const { blob, openAIKey } = await readCursorState(dbPath, { keychain: false });
      assert.equal(cursorProviderStatus(blob, openAIKey), "fireworks");
      await readFile(backupPathFor(home, dbPath));
      await readFile(cursorBackupPath(cursorDataDir(home), dbPath));

      // The store becomes readable again: the next off finishes the job.
      await writeByokStore(home, synced);
      const retried = await runGrokCli(["grok", "off", "--db-path", dbPath, "--force"], { home });
      assert.equal(retried.code, 0, `stderr: ${retried.stderr}`);
      const after = JSON.parse(await readByokStore(home));
      assert.equal(after.openAIKey, "sk-prior");
      assert.equal(after.useOpenAIKey, false);
      assert.equal(after.openAIBaseUrl, null);
      await assert.rejects(readFile(backupPathFor(home, dbPath)), { code: "ENOENT" });
    });
  });

  itIfDb("off fails loudly when a legacy route's store is unreadable, keeping the editor routed", async () => {
    await withTempHome("grok-byok-legacy-unreadable-", async (home) => {
      const dbPath = path.join(home, "state.vscdb");
      await writeCursorDb(dbPath, routedBlob(), { openAIKey: "fw_test_key_12345" });
      await writeByokStore(home, JSON.stringify({ sealed: "bm90LWEtc2VhbGVkLXBheWxvYWQ=" }));

      const failed = await runGrokCli(["grok", "off", "--db-path", dbPath, "--force"], { home });
      assert.notEqual(failed.code, 0);
      assert.match(failed.stderr, /Couldn't restore Grok Build's agent window settings/);
      const { blob, openAIKey } = await readCursorState(dbPath, { keychain: false });
      assert.equal(cursorProviderStatus(blob, openAIKey), "fireworks", "editor markers stay for the retry");

      // Once the store can be read again, off strips the legacy route.
      await writeByokStore(home, { openAIKey: "fw_test_key_12345", useOpenAIKey: true, openAIBaseUrl: CURSOR_FIREWORKS_BASE_URL });
      const off = await runGrokCli(["grok", "off", "--db-path", dbPath, "--force"], { home });
      assert.equal(off.code, 0, `stderr: ${off.stderr}`);
      const after = JSON.parse(await readByokStore(home));
      assert.equal(after.openAIKey, "");
      assert.equal(after.useOpenAIKey, false);
    });
  });

  itIfDb("on never replaces an unreadable snapshot, and off refuses it", async () => {
    await withTempHome("grok-byok-bad-backup-", async (home) => {
      const dbPath = path.join(home, "state.vscdb");
      await writeCursorDb(dbPath, baseBlob());
      await writeByokStore(home, { openAIKey: "sk-prior", useOpenAIKey: false, openAIBaseUrl: null });

      const login = await runGrokCli(["login", "--api-key", "fw_test_key_12345"], { home });
      assert.equal(login.code, 0, `stderr: ${login.stderr}`);
      const on = await runGrokCli(["grok", "on", "--db-path", dbPath, "--force"], { home });
      assert.equal(on.code, 0, `stderr: ${on.stderr}`);
      const backupPath = backupPathFor(home, dbPath);
      const goodBackup = await readFile(backupPath, "utf8");

      // The snapshot becomes unreadable (e.g. restored from a backup with wrong mode/bytes).
      await writeFile(backupPath, "not json", { mode: 0o600 });
      const reon = await runGrokCli(["grok", "on", "--db-path", dbPath, "--force"], { home });
      assert.equal(reon.code, 0, `stderr: ${reon.stderr}`);
      assert.match(reon.stdout, /agent window keeps its own API key setting/);
      assert.equal(await readFile(backupPath, "utf8"), "not json", "the unreadable snapshot is not replaced");

      const off = await runGrokCli(["grok", "off", "--db-path", dbPath, "--force"], { home });
      assert.notEqual(off.code, 0);
      assert.match(off.stderr, /Couldn't restore Grok Build's agent window settings/);

      await writeFile(backupPath, goodBackup, { mode: 0o600 });
      const retried = await runGrokCli(["grok", "off", "--db-path", dbPath, "--force"], { home });
      assert.equal(retried.code, 0, `stderr: ${retried.stderr}`);
      assert.equal(JSON.parse(await readByokStore(home)).openAIKey, "sk-prior");
    });
  });

  itIfDb("off finishes a pending window restore after the editor markers are gone", async () => {
    await withTempHome("grok-byok-pending-", async (home) => {
      const dbPath = path.join(home, "state.vscdb");
      await writeCursorDb(dbPath, baseBlob());
      await writeByokStore(home, { openAIKey: "sk-prior", useOpenAIKey: false, openAIBaseUrl: null });

      const on = await (await runGrokCli(["login", "--api-key", "fw_test_key_12345"], { home }), await runGrokCli(["grok", "on", "--db-path", dbPath, "--force"], { home }));
      assert.equal(on.code, 0, `stderr: ${on.stderr}`);

      // Simulate an editor already restored (no markers, no Cursor backup)
      // while the agent-window snapshot is still pending, and the app edited
      // the store in the meantime.
      await writeCursorDb(dbPath, baseBlob());
      await rm(cursorBackupPath(cursorDataDir(home), dbPath), { force: true });
      const edited = JSON.parse(await readByokStore(home));
      edited.claudeKey = "sk-ant-later";
      await writeByokStore(home, edited);

      // Uninstall keeps Cursor eligible while the snapshot exists.
      const ids = await withIsolatedProfileEnv(home, () => listHarnessIdsToRestore({}, home));
      assert.ok(ids.includes("cursor"), `cursor stays restorable: ${ids.join(",")}`);

      const off = await runGrokCli(["grok", "off", "--db-path", dbPath, "--force"], { home });
      assert.equal(off.code, 0, `stderr: ${off.stderr}`);
      const after = JSON.parse(await readByokStore(home));
      assert.equal(after.openAIKey, "sk-prior");
      assert.equal(after.useOpenAIKey, false);
      assert.equal(after.claudeKey, "sk-ant-later", "the edit made while routed survives");
      await assert.rejects(readFile(backupPathFor(home, dbPath)), { code: "ENOENT" });
    });
  });

  itIfDb("off refuses to guess when the snapshot itself cannot be read", async () => {
    await withTempHome("grok-byok-bad-snapshot-", async (home) => {
      const dbPath = path.join(home, "state.vscdb");
      await writeCursorDb(dbPath, baseBlob());
      await writeByokStore(home, { openAIKey: "sk-prior", useOpenAIKey: false, openAIBaseUrl: null });

      const on = await (await runGrokCli(["login", "--api-key", "fw_test_key_12345"], { home }), await runGrokCli(["grok", "on", "--db-path", dbPath, "--force"], { home }));
      assert.equal(on.code, 0, `stderr: ${on.stderr}`);

      // The app edits the store while routed, and the snapshot's bytes are no
      // longer decodable (e.g. a changed Safe Storage key).
      const edited = JSON.parse(await readByokStore(home));
      edited.claudeKey = "sk-ant-later";
      const editedText = await writeByokStore(home, edited);
      const backupPath = backupPathFor(home, dbPath);
      const backup = JSON.parse(await readFile(backupPath, "utf8"));
      backup.raw = JSON.stringify({ sealed: "bm90LWEtc2VhbGVkLXBheWxvYWQ=" });
      await writeFile(backupPath, JSON.stringify(backup), { mode: 0o600 });

      const off = await runGrokCli(["grok", "off", "--db-path", dbPath, "--force"], { home });
      assert.notEqual(off.code, 0);
      assert.match(off.stderr, /Couldn't restore Grok Build's agent window settings/);
      assert.equal(await readByokStore(home), editedText, "the store is left as it was");
      await readFile(backupPath, "utf8");
    });
  });

  itIfDb("a store that grew past the old 1 MiB read cap still restores", async () => {
    await withTempHome("grok-byok-large-", async (home) => {
      const dbPath = path.join(home, "state.vscdb");
      await writeCursorDb(dbPath, baseBlob());
      await writeByokStore(home, { openAIKey: "sk-prior", useOpenAIKey: false, openAIBaseUrl: null });

      const on = await (await runGrokCli(["login", "--api-key", "fw_test_key_12345"], { home }), await runGrokCli(["grok", "on", "--db-path", dbPath, "--force"], { home }));
      assert.equal(on.code, 0, `stderr: ${on.stderr}`);

      // The app rewrote the store with a large unrelated field (still under
      // the 2 MiB read cap that covers sealed growth).
      const edited = JSON.parse(await readByokStore(home));
      edited.note = "x".repeat(1200 * 1024);
      await writeByokStore(home, edited);

      const off = await runGrokCli(["grok", "off", "--db-path", dbPath, "--force"], { home });
      assert.equal(off.code, 0, `stderr: ${off.stderr}`);
      const after = JSON.parse(await readByokStore(home));
      assert.equal(after.openAIKey, "sk-prior");
      assert.equal(after.note.length, 1200 * 1024, "the unrelated field survives");
    });
  });

  itIfDb("a custom-path off does not consume the default session's window snapshot", async () => {
    await withTempHome("grok-byok-two-dbs-", async (home) => {
      const dbDefault = path.join(home, "state.vscdb");
      const dbCustom = path.join(home, "custom.vscdb");
      const dbUntouched = path.join(home, "untouched.vscdb");
      await writeCursorDb(dbDefault, baseBlob());
      await writeCursorDb(dbCustom, baseBlob());
      await writeCursorDb(dbUntouched, baseBlob());
      const original = await writeByokStore(home, { openAIKey: "sk-prior", useOpenAIKey: false, openAIBaseUrl: null });

      const login = await runGrokCli(["login", "--api-key", "fw_test_key_12345"], { home });
      assert.equal(login.code, 0, `stderr: ${login.stderr}`);
      const onDefault = await runGrokCli(["grok", "on", "--db-path", dbDefault, "--force"], { home });
      assert.equal(onDefault.code, 0, `stderr: ${onDefault.stderr}`);
      const onCustom = await runGrokCli(["grok", "on", "--db-path", dbCustom, "--force"], { home });
      assert.equal(onCustom.code, 0, `stderr: ${onCustom.stderr}`);
      assert.equal(JSON.parse(await readByokStore(home)).openAIKey, "fw_test_key_12345");

      // An untouched database's off must not roll back the active default session.
      const offUntouched = await runGrokCli(["grok", "off", "--db-path", dbUntouched, "--force"], { home });
      assert.equal(offUntouched.code, 0, `stderr: ${offUntouched.stderr}`);
      assert.equal(JSON.parse(await readByokStore(home)).openAIKey, "fw_test_key_12345");
      await readFile(backupPathFor(home, dbDefault), "utf8");

      const offCustom = await runGrokCli(["grok", "off", "--db-path", dbCustom, "--force"], { home });
      assert.equal(offCustom.code, 0, `stderr: ${offCustom.stderr}`);
      assert.equal(JSON.parse(await readByokStore(home)).openAIKey, "fw_test_key_12345", "default session still owns the window store");
      await readFile(backupPathFor(home, dbDefault), "utf8");

      const offDefault = await runGrokCli(["grok", "off", "--db-path", dbDefault, "--force"], { home });
      assert.equal(offDefault.code, 0, `stderr: ${offDefault.stderr}`);
      assert.equal(await readByokStore(home), original);
    });
  });

  itIfDb("a second database with a different route leaves the first owner's store alone", async () => {
    await withTempHome("grok-byok-two-routes-", async (home) => {
      const dbFireworks = path.join(home, "fireworks.vscdb");
      const dbAzure = path.join(home, "azure.vscdb");
      await writeCursorDb(dbFireworks, baseBlob());
      await writeCursorDb(dbAzure, baseBlob());
      const original = await writeByokStore(home, {
        useBedrock: true,
        bedrockRegion: "us-east-1",
        bedrockAccessKey: "bedrock-access",
        bedrockSecretKey: "bedrock-secret",
      });

      const login = await runGrokCli(["login", "--api-key", "fw_test_key_12345"], { home });
      assert.equal(login.code, 0, `stderr: ${login.stderr}`);
      const onFw = await runGrokCli(["grok", "on", "--db-path", dbFireworks, "--force"], { home });
      assert.equal(onFw.code, 0, `stderr: ${onFw.stderr}`);
      const onAzure = await runGrokCli(
        ["grok", "on", "--azure", "--base-url", "https://example-resource.services.ai.azure.com", "--api-key", "azure-test-key-1234567890", "--model", "test-deployment", "--db-path", dbAzure, "--force"],
        { home },
      );
      assert.equal(onAzure.code, 0, `stderr: ${onAzure.stderr}`);
      const afterSecondOn = JSON.parse(await readByokStore(home));
      assert.equal(afterSecondOn.azureDeployment, undefined, "the second database does not take over the store");
      assert.equal(afterSecondOn.openAIKey, "fw_test_key_12345", "the first owner's route stays live");

      // Teardown order A: first owner off, then the second.
      const offFw = await runGrokCli(["grok", "off", "--db-path", dbFireworks, "--force"], { home });
      assert.equal(offFw.code, 0, `stderr: ${offFw.stderr}`);
      assert.equal(await readByokStore(home), original, "the original Bedrock setup is back");
      const offAzure = await runGrokCli(["grok", "off", "--db-path", dbAzure, "--force"], { home });
      assert.equal(offAzure.code, 0, `stderr: ${offAzure.stderr}`);
      assert.equal(await readByokStore(home), original, "the second off leaves the original intact");

      // Teardown order B: the second database off first, then the first owner.
      const onFwAgain = await runGrokCli(["grok", "on", "--db-path", dbFireworks, "--force"], { home });
      assert.equal(onFwAgain.code, 0, `stderr: ${onFwAgain.stderr}`);
      const onAzureAgain = await runGrokCli(
        ["grok", "on", "--azure", "--base-url", "https://example-resource.services.ai.azure.com", "--api-key", "azure-test-key-1234567890", "--model", "test-deployment", "--db-path", dbAzure, "--force"],
        { home },
      );
      assert.equal(onAzureAgain.code, 0, `stderr: ${onAzureAgain.stderr}`);
      const offAzureFirst = await runGrokCli(["grok", "off", "--db-path", dbAzure, "--force"], { home });
      assert.equal(offAzureFirst.code, 0, `stderr: ${offAzureFirst.stderr}`);
      assert.equal(JSON.parse(await readByokStore(home)).openAIKey, "fw_test_key_12345", "the first owner's route stays live");
      const offFwLast = await runGrokCli(["grok", "off", "--db-path", dbFireworks, "--force"], { home });
      assert.equal(offFwLast.code, 0, `stderr: ${offFwLast.stderr}`);
      assert.equal(await readByokStore(home), original, "the original Bedrock setup is back");
    });
  });

  itIfDb("switching legacy Azure to Fireworks disconnects the matching imported deployment", async () => {
    await withTempHome("grok-byok-legacy-switch-", async (home) => {
      await withIsolatedProfileEnv(home, async () => {
        const { dbPath, dataDir } = cursorPathsFor({ home });
        await mkdir(path.dirname(dbPath), { recursive: true });
        const prior = routedBlob({ openAIBaseUrl: AZURE_BASE_URL });
        prior.aiSettings.modelConfig.composer.modelName = "test-deployment";
        await writeCursorDb(dbPath, prior, { openAIKey: "example-azure" });
        await writeByokStore(home, {
          useAzure: true, azureApiKey: "example-azure", azureBaseUrl: AZURE_BASE_URL, azureDeployment: "test-deployment",
        });
        await enableCursorFireworks({ home, dbPath, dataDir, apiKey: editorKey, catalogUnavailable: true });
        await disableCursorFireworks({ home, dbPath, dataDir });
        const after = JSON.parse(await readByokStore(home));
        assert.equal(after.azureApiKey, undefined);
        assert.equal(after.azureDeployment, undefined);
        assert.equal(after.useAzure, undefined);
      });
    });
  });

  itIfDb("off reports agent-window picks it couldn't restore, and a later off restores them", async () => {
    await withTempHome("grok-molten-off-failed-", async (home) => {
      await withIsolatedProfileEnv(home, async () => {
        const { dbPath, dataDir } = cursorPathsFor({ home });
        const prefsPath = path.join(path.dirname(path.dirname(path.dirname(dbPath))), "molten", "prefs.json");
        await mkdir(path.dirname(dbPath), { recursive: true });
        await mkdir(path.dirname(prefsPath), { recursive: true });
        await writeCursorDb(dbPath, routedBlob());
        const original = JSON.stringify({ newChatModels: { local: { id: "default", params: {} } } });
        await writeFile(prefsPath, original);
        const on = await enableCursorFireworks({ home, dbPath, dataDir, apiKey: editorKey, catalogUnavailable: true });
        assert.equal(on.moltenPicks, "set");
        const routed = await readFile(prefsPath, "utf8");

        await writeFile(prefsPath, "{not json");
        const off = await runGrokCli(["grok", "off", "--force"], { home });
        assert.equal(off.code, 0, off.stderr);
        assert.match(off.stdout, /Couldn't restore the model picks in .*agent window/);
        assert.equal(await readFile(prefsPath, "utf8"), "{not json");

        await writeFile(prefsPath, routed);
        const retry = await runGrokCli(["grok", "off", "--force"], { home });
        assert.equal(retry.code, 0, retry.stderr);
        assert.doesNotMatch(retry.stdout, /Couldn't restore the model picks/);
        assert.match(retry.stdout, /restored to your previous setup/);
        assert.doesNotMatch(retry.stdout, /nothing changed/);
        assert.deepEqual(JSON.parse(await readFile(prefsPath, "utf8")), JSON.parse(original));
      });
    });
  });

  for (const enabled of [false, true]) {
    itIfDb("off preserves a replacement Azure key and reports it only when disabled, useAzure=" + enabled, async () => {
      await withTempHome("grok-byok-azure-replacement-", async (home) => {
        await withIsolatedProfileEnv(home, async () => {
          const { dbPath, dataDir } = cursorPathsFor({ home });
          await mkdir(path.dirname(dbPath), { recursive: true });
          const prior = routedBlob({ openAIBaseUrl: AZURE_BASE_URL });
          prior.aiSettings.modelConfig.composer.modelName = "test-deployment";
          await writeCursorDb(dbPath, prior, { openAIKey: "example-azure" });
          await writeByokStore(home, {
            useAzure: true, azureApiKey: "example-azure", azureBaseUrl: AZURE_BASE_URL, azureDeployment: "test-deployment",
          });
          const on = await enableCursorFireworks({ home, dbPath, dataDir, apiKey: editorKey, catalogUnavailable: true });
          assert.equal(on.grokByok, "updated");
          const current = JSON.parse(await readByokStore(home));
          assert.equal(current.useAzure, false);
          await writeByokStore(home, { ...current, azureApiKey: "example-personal", useAzure: enabled });
          const off = await runGrokCli(["grok", "off", "--force"], { home });
          assert.equal(off.code, 0, off.stderr);
          const restored = JSON.parse(await readByokStore(home));
          assert.equal(restored.azureApiKey, "example-personal");
          assert.equal(restored.useAzure, enabled);
          assert.equal(off.stdout.includes("Azure remains disabled"), !enabled);
          assert.doesNotMatch(off.stdout + off.stderr, /example-personal/);
        });
      });
    });
  }

  for (const when of ["before connecting", "during Fireworks routing", "before switching to Azure"]) {
    itIfDb("respects an Azure clear " + when, async () => {
      await withTempHome("grok-byok-clear-azure-", async (home) => {
        await withIsolatedProfileEnv(home, async () => {
          const dbPath = path.join(home, "state.vscdb");
          const opts = { home, dbPath, dataDir: cursorDataDir(home) };
          await writeCursorDb(dbPath, baseBlob());
          const prior = {
            azureBaseUrl: AZURE_BASE_URL, azureDeployment: "personal-deployment",
            useAzure: true, azureApiKey: "example-personal-azure",
          };
          const clear = { useAzure: false, azureApiKey: "", clearedKeys: ["azureApiKey"] };
          const original = await writeByokStore(home, when === "before connecting" ? { ...prior, ...clear } : prior);
          await enableCursorFireworks({ ...opts, apiKey: editorKey, catalogUnavailable: true });
          if (when !== "before connecting") {
            await writeByokStore(home, { ...JSON.parse(await readByokStore(home)), ...clear });
          }
          if (when !== "during Fireworks routing") {
            await enableCursorAzure({ ...opts, apiKey: "example-azure", baseUrl: AZURE_BASE_URL, modelId: "test-deployment" });
          }
          await disableCursorFireworks(opts);
          const after = JSON.parse(await readByokStore(home));
          if (when === "before connecting") assert.deepEqual(after, JSON.parse(original));
          assert.ok(!after.useAzure && !after.azureApiKey);
          assert.deepEqual(after.clearedKeys, ["azureApiKey"]);
        });
      });
    });
  }

  itIfDb("a provider cleared again after a prior clear marker stays cleared", async () => {
    await withTempHome("grok-byok-reclear-", async (home) => {
      const dbPath = path.join(home, "state.vscdb");
      await writeCursorDb(dbPath, baseBlob());
      await writeByokStore(home, {
        openAIKey: "sk-prior",
        useOpenAIKey: false,
        openAIBaseUrl: null,
        clearedKeys: ["openAIKey"],
        claudeKey: "sk-ant-user",
      });

      const on = await (await runGrokCli(["login", "--api-key", "fw_test_key_12345"], { home }), await runGrokCli(["grok", "on", "--db-path", dbPath, "--force"], { home }));
      assert.equal(on.code, 0, `stderr: ${on.stderr}`);
      assert.deepEqual(JSON.parse(await readByokStore(home)).clearedKeys, []);

      // The user clears the provider again while routed (the marker returns).
      const cleared = JSON.parse(await readByokStore(home));
      cleared.openAIKey = "";
      cleared.useOpenAIKey = false;
      cleared.openAIBaseUrl = null;
      cleared.clearedKeys = ["openAIKey"];
      await writeByokStore(home, cleared);

      const off = await runGrokCli(["grok", "off", "--db-path", dbPath, "--force"], { home });
      assert.equal(off.code, 0, `stderr: ${off.stderr}`);
      const after = JSON.parse(await readByokStore(home));
      assert.equal(after.openAIKey, undefined, "the saved key is not restored over the new clear");
      assert.equal(after.useOpenAIKey, undefined);
      assert.deepEqual(after.clearedKeys, ["openAIKey"]);
      assert.equal(after.claudeKey, "sk-ant-user");
    });
  });

  itIfDb("switching an inherited Fireworks route to Azure keeps a saved personal Azure deployment", async () => {
    await withTempHome("grok-byok-switch-azure-", async (home) => {
      await withIsolatedProfileEnv(home, async () => {
        const dbPath = path.join(home, "state.vscdb");
        await writeCursorDb(dbPath, routedBlob(), { openAIKey: editorKey });
        await writeByokStore(home, {
          openAIKey: editorKey,
          useOpenAIKey: true,
          openAIBaseUrl: CURSOR_FIREWORKS_BASE_URL,
          azureApiKey: "my-personal-azure-key",
          azureBaseUrl: "https://example-resource.openai.azure.com/openai/v1",
          azureDeployment: "my-personal-deployment",
          useAzure: false,
          claudeKey: "sk-ant-user",
        });

        const on = await runGrokCli(
          ["grok", "on", "--azure", "--base-url", "https://example-resource.services.ai.azure.com", "--api-key", "azure-test-key-1234567890", "--model", "test-deployment", "--db-path", dbPath, "--force"],
          { home },
        );
        assert.equal(on.code, 0, `stderr: ${on.stderr}`);
        assert.equal(JSON.parse(await readByokStore(home)).azureDeployment, "test-deployment");

        const off = await runGrokCli(["grok", "off", "--db-path", dbPath, "--force"], { home });
        assert.equal(off.code, 0, `stderr: ${off.stderr}`);
        const after = JSON.parse(await readByokStore(home));
        assert.equal(after.openAIKey, undefined, "the inherited Fireworks key is not reactivated");
        assert.equal(after.useOpenAIKey, undefined);
        assert.equal(after.azureDeployment, "my-personal-deployment", "the personal Azure deployment comes back");
        assert.equal(after.azureApiKey, "my-personal-azure-key");
        assert.equal(after.azureBaseUrl, "https://example-resource.openai.azure.com/openai/v1");
        assert.equal(after.useAzure, false, "in its saved disabled state");
        assert.equal(after.claudeKey, "sk-ant-user");
      });
    });
  });

  itIfDb("a personal Fireworks route that already matches the desired settings is preserved", async () => {
    await withTempHome("grok-byok-equal-own-", async (home) => {
      const dbPath = path.join(home, "state.vscdb");
      await writeCursorDb(dbPath, baseBlob());
      const original = await writeByokStore(home, {
        openAIKey: "fw_test_key_12345",
        useOpenAIKey: true,
        openAIBaseUrl: CURSOR_FIREWORKS_BASE_URL,
        claudeKey: "sk-ant-user",
      });

      const on = await (await runGrokCli(["login", "--api-key", "fw_test_key_12345"], { home }), await runGrokCli(["grok", "on", "--db-path", dbPath, "--force"], { home }));
      assert.equal(on.code, 0, `stderr: ${on.stderr}`);
      const during = JSON.parse(await readByokStore(home));
      assert.equal(during.openAIKey, "fw_test_key_12345", "the user's matching route stays in place");
      assert.equal(during.useOpenAIKey, true);
      assert.equal(during.openAIBaseUrl, CURSOR_FIREWORKS_BASE_URL);

      const off = await runGrokCli(["grok", "off", "--db-path", dbPath, "--force"], { home });
      assert.equal(off.code, 0, `stderr: ${off.stderr}`);
      assert.equal(await readByokStore(home), original, "off leaves the user's own route byte-for-byte");
    });
  });

  itIfDb("a retried off does not strip a personal route the first attempt already restored", async () => {
    await withTempHome("grok-byok-retry-", async (home) => {
      const dbPath = path.join(home, "state.vscdb");
      await writeCursorDb(dbPath, baseBlob());
      const original = await writeByokStore(home, {
        openAIKey: "fw_user_own_key_000000",
        useOpenAIKey: true,
        openAIBaseUrl: CURSOR_FIREWORKS_BASE_URL,
        claudeKey: "sk-ant-user",
      });

      const on = await (await runGrokCli(["login", "--api-key", "fw_test_key_12345"], { home }), await runGrokCli(["grok", "on", "--db-path", dbPath, "--force"], { home }));
      assert.equal(on.code, 0, `stderr: ${on.stderr}`);

      // First attempt restores the window store, then fails before the editor
      // (simulated by calling the window restore directly and leaving the
      // editor snapshot in place).
      const window = await disableGrokByok({ home, dataDir: cursorDataDir(home), dbPath });
      assert.equal(window, "restored");
      assert.equal(await readByokStore(home), original);

      const retried = await runGrokCli(["grok", "off", "--db-path", dbPath, "--force"], { home });
      assert.equal(retried.code, 0, `stderr: ${retried.stderr}`);
      assert.equal(await readByokStore(home), original, "the retry does not run snapshotless cleanup over the restored route");
      const { blob, openAIKey } = await readCursorState(dbPath, { keychain: false });
      assert.equal(cursorProviderStatus(blob, openAIKey), "none", "the editor is restored on the retry");
    });
  });

  itIfDb("a second database's off never strips a restored personal Fireworks route", async () => {
    await withTempHome("grok-byok-second-off-", async (home) => {
      const dbFireworks = path.join(home, "fireworks.vscdb");
      const dbAzure = path.join(home, "azure.vscdb");
      await writeCursorDb(dbFireworks, baseBlob());
      await writeCursorDb(dbAzure, baseBlob());
      const original = await writeByokStore(home, {
        openAIKey: "fw_user_own_key_000000",
        useOpenAIKey: true,
        openAIBaseUrl: CURSOR_FIREWORKS_BASE_URL,
        claudeKey: "sk-ant-user",
      });
      const login = await runGrokCli(["login", "--api-key", "fw_test_key_12345"], { home });
      assert.equal(login.code, 0, `stderr: ${login.stderr}`);
      const azureArgs = ["grok", "on", "--azure", "--base-url", "https://example-resource.services.ai.azure.com", "--api-key", "azure-test-key-1234567890", "--model", "test-deployment", "--db-path", dbAzure, "--force"];

      // Order A: owner (Fireworks) off, then the non-owner (Azure) off.
      assert.equal((await runGrokCli(["grok", "on", "--db-path", dbFireworks, "--force"], { home })).code, 0);
      assert.equal((await runGrokCli(azureArgs, { home })).code, 0);
      assert.equal((await runGrokCli(["grok", "off", "--db-path", dbFireworks, "--force"], { home })).code, 0);
      assert.equal(await readByokStore(home), original);
      assert.equal((await runGrokCli(["grok", "off", "--db-path", dbAzure, "--force"], { home })).code, 0);
      assert.equal(await readByokStore(home), original, "the non-owner's off leaves the personal route alone");

      // Order B: non-owner off first, then the owner.
      assert.equal((await runGrokCli(["grok", "on", "--db-path", dbFireworks, "--force"], { home })).code, 0);
      assert.equal((await runGrokCli(azureArgs, { home })).code, 0);
      assert.equal((await runGrokCli(["grok", "off", "--db-path", dbAzure, "--force"], { home })).code, 0);
      assert.equal(JSON.parse(await readByokStore(home)).openAIKey, "fw_test_key_12345", "the owner's route stays live");
      assert.equal((await runGrokCli(["grok", "off", "--db-path", dbFireworks, "--force"], { home })).code, 0);
      assert.equal(await readByokStore(home), original);
    });
  });

  itIfDb("a session with its own data dir cannot take over the owner's store", async () => {
    await withTempHome("grok-byok-other-datadir-", async (home) => {
      const dbOwner = path.join(home, "owner.vscdb");
      const dbOther = path.join(home, "other.vscdb");
      const otherDataDir = path.join(home, "other-nexus-data");
      await writeCursorDb(dbOwner, baseBlob());
      await writeCursorDb(dbOther, baseBlob());
      const original = await writeByokStore(home, { openAIKey: "sk-prior", useOpenAIKey: false, openAIBaseUrl: null });
      const login = await runGrokCli(["login", "--api-key", "fw_test_key_12345"], { home });
      assert.equal(login.code, 0, `stderr: ${login.stderr}`);

      assert.equal((await runGrokCli(["grok", "on", "--db-path", dbOwner, "--force"], { home })).code, 0);
      const onOther = await runGrokCli(
        ["grok", "on", "--azure", "--base-url", "https://example-resource.services.ai.azure.com", "--api-key", "azure-test-key-1234567890", "--model", "test-deployment", "--db-path", dbOther, "--data-dir", otherDataDir, "--force"],
        { home },
      );
      assert.equal(onOther.code, 0, `stderr: ${onOther.stderr}`);
      const afterOtherOn = JSON.parse(await readByokStore(home));
      assert.equal(afterOtherOn.azureDeployment, undefined, "the other data-dir session does not take over the store");
      assert.equal(afterOtherOn.openAIKey, "fw_test_key_12345");

      const offOther = await runGrokCli(["grok", "off", "--db-path", dbOther, "--data-dir", otherDataDir, "--force"], { home });
      assert.equal(offOther.code, 0, `stderr: ${offOther.stderr}`);
      assert.equal(JSON.parse(await readByokStore(home)).openAIKey, "fw_test_key_12345", "its off leaves the owner's route live");

      const offOwner = await runGrokCli(["grok", "off", "--db-path", dbOwner, "--force"], { home });
      assert.equal(offOwner.code, 0, `stderr: ${offOwner.stderr}`);
      assert.equal(await readByokStore(home), original);
    });
  });

  itIfDb("an orphaned snapshot from a deleted database does not block later syncs", async () => {
    await withTempHome("grok-byok-orphan-", async (home) => {
      const dbGone = path.join(home, "gone", "state.vscdb");
      const dbDefault = path.join(home, "state.vscdb");
      await mkdir(path.dirname(dbGone), { recursive: true });
      await writeCursorDb(dbGone, baseBlob());
      await writeCursorDb(dbDefault, baseBlob());
      const original = await writeByokStore(home, { openAIKey: "sk-prior", useOpenAIKey: false, openAIBaseUrl: null });
      const login = await runGrokCli(["login", "--api-key", "fw_test_key_12345"], { home });
      assert.equal(login.code, 0, `stderr: ${login.stderr}`);

      assert.equal((await runGrokCli(["grok", "on", "--db-path", dbGone, "--force"], { home })).code, 0);
      // The custom database disappears without an off.
      await rm(dbGone, { force: true });

      const onDefault = await runGrokCli(["grok", "on", "--db-path", dbDefault, "--force"], { home });
      assert.equal(onDefault.code, 0, `stderr: ${onDefault.stderr}`);
      assert.equal(JSON.parse(await readByokStore(home)).openAIKey, "fw_test_key_12345", "the default session syncs");
      assert.equal(readGrokByokOwner(home)?.dbPath, path.resolve(dbDefault), "ownership moved to the default database");

      const offDefault = await runGrokCli(["grok", "off", "--db-path", dbDefault, "--force"], { home });
      assert.equal(offDefault.code, 0, `stderr: ${offDefault.stderr}`);
      assert.equal(await readByokStore(home), original);
    });
  });

  itIfDb("uninstall restores an agent-window snapshot owned by a custom database path", async () => {
    await withTempHome("grok-byok-uninstall-custom-", async (home) => {
      await withIsolatedProfileEnv(home, async () => {
        const dbCustom = path.join(home, "custom", "state.vscdb");
        await mkdir(path.dirname(dbCustom), { recursive: true });
        await writeCursorDb(dbCustom, baseBlob());
        const original = await writeByokStore(home, { openAIKey: "sk-prior", useOpenAIKey: false, openAIBaseUrl: null, claudeKey: "sk-ant-user" });
        const login = await runGrokCli(["login", "--api-key", "fw_test_key_12345"], { home });
        assert.equal(login.code, 0, `stderr: ${login.stderr}`);
        const on = await runGrokCli(["grok", "on", "--db-path", dbCustom, "--force"], { home });
        assert.equal(on.code, 0, `stderr: ${on.stderr}`);
        assert.notEqual(await readByokStore(home), original);

        const uninstall = await runCli(["uninstall", "--force"], { home, env: isolatedProfileEnv(home) });
        assert.equal(uninstall.code, 0, `stdout: ${uninstall.stdout}\nstderr: ${uninstall.stderr}`);
        assert.equal(await readByokStore(home), original, "the custom owner snapshot was restored before cleanup");
        await assert.rejects(readFile(path.join(home, ".nexus", "cursor", "grok-byok-owner.json")), { code: "ENOENT" });
        const customState = await readCursorState(dbCustom, { keychain: false });
        assert.equal(cursorProviderStatus(customState.blob, customState.openAIKey), "none", "the custom editor database was restored too");
      });
    });
  });

  itIfDb("explicit off with window sync disabled restores only the editor and leaves recovery available", async () => {
    await withTempHome("grok-byok-defer-", async (home) => {
      await withIsolatedProfileEnv(home, async () => {
        const { dbPath, dataDir } = cursorPathsFor({ home });
        await mkdir(path.dirname(dbPath), { recursive: true });
        const editor = baseBlob({ personalSetting: true });
        await writeCursorDb(dbPath, editor);
        const original = await writeByokStore(home, { openAIKey: "sk-personal", useOpenAIKey: true });
        assert.equal((await runGrokCli(["login", "--api-key", editorKey], { home })).code, 0);
        assert.equal((await runGrokCli(["grok", "on", "--force"], { home })).code, 0);
        const routed = await readByokStore(home);
        const owner = readGrokByokOwner(home);
        const snapshot = await readFile(owner.backupPath, "utf8");
        const env = { NEXUS_GROK_BYOK_SYNC: "0" };
        const off = (harness, env) => runGrokCli([harness, "off", "--force"], { home, env });

        const gated = await off("grok", { ...env, NEXUS_GROK_BYOK_SYNC_IN_TEST: "" });
        assert.notEqual(gated.code, 0, "the test gate still blocks teardown");
        assert.ok(existsSync(cursorBackupPath(dataDir, dbPath)));

        for (const harness of ["grok", "cursor"]) {
          const result = await off(harness, env);
          assert.equal(result.code, 0, result.stderr);
          assert.match(result.stdout, /Settings → Models/);
          assert.match(result.stdout, /NEXUS_GROK_BYOK_SYNC/);
          assert.match(result.stdout, /nexus grok off/);
          assert.deepEqual((await readCursorState(dbPath, { keychain: false })).blob, editor);
          assert.equal((await readGlobalConfig(home)).harnesses.cursor?.enabled ?? false, false);
          assert.equal(existsSync(cursorBackupPath(dataDir, dbPath)), false);
          assert.equal(await readByokStore(home), routed);
          assert.deepEqual(readGrokByokOwner(home), owner);
          assert.equal(await readFile(owner.backupPath, "utf8"), snapshot);
        }

        const edited = baseBlob({ personalSetting: "after off" });
        await writeCursorDb(dbPath, edited);
        const uninstall = await runCli(["uninstall", "--force"], { home, env });
        assert.notEqual(uninstall.code, 0);
        assert.match(uninstall.stdout + uninstall.stderr, /NEXUS_GROK_BYOK_SYNC is off/);
        assert.equal(await readFile(owner.backupPath, "utf8"), snapshot);
        const retry = await off("grok", { NEXUS_GROK_BYOK_SYNC: "1" });
        assert.equal(retry.code, 0, retry.stderr);
        assert.equal(await readByokStore(home), original);
        assert.deepEqual((await readCursorState(dbPath, { keychain: false })).blob, edited);
        assert.equal(hasPendingGrokByokOwner(home), false);
        assert.equal(existsSync(owner.backupPath), false);
      });
    });
  });

  itIfDb("reconnecting after an editor-only off keeps the new editor and original window baselines", async () => {
    await withTempHome("grok-byok-reconnect-", async (home) => {
      await withIsolatedProfileEnv(home, async () => {
        const dbPath = path.join(home, "custom.vscdb");
        const dataDir = path.join(home, "first");
        await writeCursorDb(dbPath, baseBlob());
        const original = await writeByokStore(home, { openAIKey: "sk-personal" });
        const opts = { home, dbPath, dataDir, apiKey: editorKey, catalogUnavailable: true };
        await enableCursorFireworks(opts);
        const result = await runGrokCli(["grok", "off", "--db-path", dbPath, "--force"], {
          home, env: { NEXUS_GROK_BYOK_SYNC: "0" },
        });
        assert.equal(result.code, 0, result.stderr);
        const edited = baseBlob({ beforeReconnect: true });
        await writeCursorDb(dbPath, edited);
        await enableCursorFireworks({ ...opts, dataDir: path.join(home, "second") });
        assert.equal(await restorePendingCursorGrokByok({ home, ensureStopped: () => {} }), "restored");
        assert.deepEqual((await readCursorState(dbPath, { keychain: false })).blob, edited);
        assert.equal(await readByokStore(home), original);
      });
    });
  });

  itIfDb("uninstall stops and keeps the snapshot when the sync kill-switch is off", async () => {
    await withTempHome("grok-byok-uninstall-gate-", async (home) => {
      await withIsolatedProfileEnv(home, async () => {
        const { dbPath } = cursorPathsFor({ home });
        await mkdir(path.dirname(dbPath), { recursive: true });
        await writeCursorDb(dbPath, baseBlob());
        const original = await writeByokStore(home, { openAIKey: "sk-prior", useOpenAIKey: false, openAIBaseUrl: null });
        const login = await runGrokCli(["login", "--api-key", "fw_test_key_12345"], { home });
        assert.equal(login.code, 0, `stderr: ${login.stderr}`);
        const on = await runGrokCli(["grok", "on", "--force"], { home });
        assert.equal(on.code, 0, `stderr: ${on.stderr}`);
        const synced = await readByokStore(home);

        const blocked = await runCli(["uninstall", "--force"], { home, env: { NEXUS_GROK_BYOK_SYNC: "0" } });
        assert.notEqual(blocked.code, 0);
        assert.match(`${blocked.stdout}${blocked.stderr}`, /NEXUS_GROK_BYOK_SYNC is off/);
        assert.ok(existsSync(cursorBackupPath(cursorDataDir(home), dbPath)), "uninstall keeps both backups");
        assert.equal(await readByokStore(home), synced, "the window store is not restored while the switch is off");
        await readFile(backupPathFor(home, dbPath), "utf8");

        const uninstall = await runCli(["uninstall", "--force"], { home });
        assert.equal(uninstall.code, 0, `stdout: ${uninstall.stdout}\nstderr: ${uninstall.stderr}`);
        assert.equal(await readByokStore(home), original);
      });
    });
  });

  itIfDb("off strips a Fireworks route the app imported after on when the store was missing at on", async () => {
    await withTempHome("grok-byok-imported-after-", async (home) => {
      const dbPath = path.join(home, "state.vscdb");
      await writeCursorDb(dbPath, baseBlob());
      const on = await (await runGrokCli(["login", "--api-key", "fw_test_key_12345"], { home }), await runGrokCli(["grok", "on", "--db-path", dbPath, "--force"], { home }));
      assert.equal(on.code, 0, `stderr: ${on.stderr}`);
      await assert.rejects(readByokStore(home), { code: "ENOENT" });

      // Grok Build opens for the first time and imports the routed editor state.
      await writeByokStore(home, {
        openAIKey: "fw_test_key_12345",
        useOpenAIKey: true,
        openAIBaseUrl: CURSOR_FIREWORKS_BASE_URL,
        claudeKey: "sk-ant-user",
      });

      const off = await runGrokCli(["grok", "off", "--db-path", dbPath, "--force"], { home });
      assert.equal(off.code, 0, `stderr: ${off.stderr}`);
      const after = JSON.parse(await readByokStore(home));
      assert.equal(after.openAIKey, "", "the imported Fireworks route is stripped");
      assert.equal(after.useOpenAIKey, false);
      assert.equal(after.openAIBaseUrl, null);
      assert.equal(after.claudeKey, "sk-ant-user");
      const { blob, openAIKey } = await readCursorState(dbPath, { keychain: false });
      assert.equal(cursorProviderStatus(blob, openAIKey), "none");
    });
  });

  async function connectDefaultEditor(home) {
    const { dbPath, dataDir } = cursorPathsFor({ home });
    await mkdir(path.dirname(dbPath), { recursive: true });
    const blob = baseBlob({ useOpenAIKey: true, openAIBaseUrl: "https://proxy.example.com/v1" });
    const openAIKey = "example-personal";
    await writeCursorDb(dbPath, blob, { openAIKey });
    const on = await enableCursorFireworks({ home, dbPath, dataDir, apiKey: editorKey, catalogUnavailable: true });
    assert.equal(on.grokByok, "owned", "the custom editor still owns the window");
    const routed = await readCursorState(dbPath, { keychain: false });
    assert.equal(cursorProviderStatus(routed.blob, routed.openAIKey), "fireworks");
    return async () => {
      const restored = await readCursorState(dbPath, { keychain: false });
      assert.deepEqual(restored.blob, blob, "the default editor settings were restored");
      assert.equal(restored.openAIKey, openAIKey);
    };
  }

  async function checkInteractiveUninstall(alsoDefault) {
    await withTempHome("grok-byok-uninstall-interactive-", async (home) => {
      await withIsolatedProfileEnv(home, async () => {
        const dbCustom = path.join(home, "custom", "state.vscdb");
        await mkdir(path.dirname(dbCustom), { recursive: true });
        await writeCursorDb(dbCustom, baseBlob());
        const original = await writeByokStore(home, { openAIKey: "sk-prior", useOpenAIKey: false, openAIBaseUrl: null, claudeKey: "sk-ant-user" });
        const login = await runGrokCli(["login", "--api-key", "fw_test_key_12345"], { home });
        assert.equal(login.code, 0, `stderr: ${login.stderr}`);
        const on = await runGrokCli(["grok", "on", "--db-path", dbCustom, "--force"], { home });
        assert.equal(on.code, 0, `stderr: ${on.stderr}`);
        assert.notEqual(await readByokStore(home), original);

        const checkDefaultRestored = alsoDefault ? await connectDefaultEditor(home) : null;
        const adapter = getHarness(HARNESS.CURSOR);
        const lines = [];
        const log = console.log;
        console.log = (...args) => lines.push(args.join(" "));
        const realStdin = process.stdin;
        const realIsTTY = realStdin.isTTY;
        const origExitCode = process.exitCode;
        process.exitCode = undefined;
        Object.defineProperty(realStdin, "isTTY", { value: true, configurable: true });
        try {
          await runUninstallCommand({ force: false }, { checkProcesses: async () => {}, ensureCursorStopped: async () => {} });
        } finally {
          console.log = log;
          Object.defineProperty(realStdin, "isTTY", { value: realIsTTY, configurable: true });
          process.exitCode = origExitCode;
        }
        await checkDefaultRestored?.();
        const output = lines.join("\n");
        assert.doesNotMatch(output, /wasn't connected|still points at Fireworks|No harness settings were touched/);
        assert.ok(lines.some((line) => line.includes("original settings are back") && line.includes(adapter.label)), output);
        assert.equal(await readByokStore(home), original, "the custom snapshot is restored before cleanup");
        await assert.rejects(readFile(path.join(home, ".nexus", "cursor", "grok-byok-owner.json")), { code: "ENOENT" });
        const customState = await readCursorState(dbCustom, { keychain: false });
        assert.equal(cursorProviderStatus(customState.blob, customState.openAIKey), "none", "the custom editor database was restored too");
        assert.equal(existsSync(path.join(home, ".nexus")), false, "Nexus data dir removed after the restore");
      });
    });
  }

  itIfDb("interactive uninstall restores a custom database's snapshot before removing Cursor's data dir",
    () => checkInteractiveUninstall(false));
  itIfDb("interactive uninstall restores both the default editor and the custom window owner",
    () => checkInteractiveUninstall(true));

  itIfDb("a relative --data-dir still records an absolute owner backup path", async () => {
    await withTempHome("grok-byok-relative-datadir-", async (home) => {
      const workdir = path.join(home, "cwd");
      await mkdir(workdir, { recursive: true });
      const previousCwd = process.cwd();
      process.chdir(workdir);
      try {
        const dbPath = path.join(home, "state.vscdb");
        await writeCursorDb(dbPath, baseBlob());
        await writeByokStore(home, { openAIKey: "sk-prior", useOpenAIKey: false, openAIBaseUrl: null });
        const status = await enableGrokByok({
          home,
          dataDir: "relative-nexus-data",
          dbPath,
          patch: (settings) => mergeGrokByokFireworks(settings, { apiKey: "fw_test_key_12345", baseUrl: CURSOR_FIREWORKS_BASE_URL }),
          ownedKeys: GROK_BYOK_FIREWORKS_KEYS,
          clearedKey: "openAIKey",
        });
        assert.equal(status, "updated");
        const owner = readGrokByokOwner(home);
        assert.ok(owner !== null);
        assert.equal(owner.backupPath, path.resolve("relative-nexus-data", path.basename(owner.backupPath)));
        assert.equal(path.isAbsolute(owner.backupPath), true);
        assert.equal(path.isAbsolute(owner.dataDir), true);
      } finally {
        process.chdir(previousCwd);
      }
    });
  });

  itIfDb("a failed orphan restore keeps ownership until the store can be restored", async () => {
    await withTempHome("grok-byok-orphan-blocked-", async (home) => {
      const dbGone = path.join(home, "gone", "state.vscdb");
      const dbDefault = path.join(home, "state.vscdb");
      await mkdir(path.dirname(dbGone), { recursive: true });
      await writeCursorDb(dbGone, baseBlob());
      await writeCursorDb(dbDefault, baseBlob());
      const original = await writeByokStore(home, { openAIKey: "sk-prior", useOpenAIKey: false, openAIBaseUrl: null });
      const login = await runGrokCli(["login", "--api-key", "fw_test_key_12345"], { home });
      assert.equal(login.code, 0, `stderr: ${login.stderr}`);
      const onGone = await runGrokCli(["grok", "on", "--db-path", dbGone, "--force"], { home });
      assert.equal(onGone.code, 0, `stderr: ${onGone.stderr}`);
      const synced = await readByokStore(home);
      await rm(dbGone, { force: true });
      await writeByokStore(home, "{ not json");

      // The orphaned snapshot cannot be restored: the default session must not claim the store.
      const blocked = await runGrokCli(["grok", "on", "--db-path", dbDefault, "--force"], { home });
      assert.equal(blocked.code, 0, `stderr: ${blocked.stderr}`);
      assert.match(blocked.stdout, /agent window keeps its own API key setting/);
      assert.equal(readGrokByokOwner(home)?.dbPath, path.resolve(dbGone), "ownership stays with the orphaned snapshot");
      assert.equal(await readByokStore(home), "{ not json", "the store is not overwritten");

      // Store readable again: the orphan is restored, released, and the default session syncs.
      await writeByokStore(home, synced);
      const onDefault = await runGrokCli(["grok", "on", "--db-path", dbDefault, "--force"], { home });
      assert.equal(onDefault.code, 0, `stderr: ${onDefault.stderr}`);
      assert.equal(JSON.parse(await readByokStore(home)).openAIKey, "fw_test_key_12345");
      assert.equal(readGrokByokOwner(home)?.dbPath, path.resolve(dbDefault));
      const offDefault = await runGrokCli(["grok", "off", "--db-path", dbDefault, "--force"], { home });
      assert.equal(offDefault.code, 0, `stderr: ${offDefault.stderr}`);
      assert.equal(await readByokStore(home), original);
    });
  });

  itIfDb("a fresh snapshot after a recorded restore is not skipped by the old flag", async () => {
    await withTempHome("grok-byok-fresh-after-restored-", async (home) => {
      const dbPath = path.join(home, "state.vscdb");
      await writeCursorDb(dbPath, baseBlob());
      const original = await writeByokStore(home, { openAIKey: "sk-prior", useOpenAIKey: false, openAIBaseUrl: null });
      const login = await runGrokCli(["login", "--api-key", "fw_test_key_12345"], { home });
      assert.equal(login.code, 0, `stderr: ${login.stderr}`);
      const on = await runGrokCli(["grok", "on", "--db-path", dbPath, "--force"], { home });
      assert.equal(on.code, 0, `stderr: ${on.stderr}`);

      // Simulate: a previous off restored the window store, then failed
      // before restoring the editor, leaving the editor snapshot in place.
      assert.equal(await disableGrokByok({ home, dataDir: cursorDataDir(home), dbPath }), "restored");
      await readFile(cursorBackupPath(cursorDataDir(home), dbPath));

      // A new on takes a fresh snapshot; the restored window must not be
      // mistaken for one that is still routed.
      const reon = await runGrokCli(["grok", "on", "--db-path", dbPath, "--force"], { home });
      assert.equal(reon.code, 0, `stderr: ${reon.stderr}`);
      assert.notEqual(await readByokStore(home), original);

      const off = await runGrokCli(["grok", "off", "--db-path", dbPath, "--force"], { home });
      assert.equal(off.code, 0, `stderr: ${off.stderr}`);
      assert.equal(await readByokStore(home), original, "the fresh snapshot is restored");
    });
  });

  itIfDb("a matching personal route is guarded without owning its fields; later edits survive", async () => {
    await withTempHome("grok-byok-noop-guard-", async (home) => {
      const dbPath = path.join(home, "state.vscdb");
      await writeCursorDb(dbPath, baseBlob());
      const matching = {
        openAIKey: "fw_test_key_12345",
        useOpenAIKey: true,
        openAIBaseUrl: CURSOR_FIREWORKS_BASE_URL,
        useAzure: false,
        useBedrock: false,
        clearedKeys: [],
        claudeKey: "sk-ant-user",
      };
      await writeByokStore(home, matching);
      const login = await runGrokCli(["login", "--api-key", "fw_test_key_12345"], { home });
      assert.equal(login.code, 0, `stderr: ${login.stderr}`);

      const on = await runGrokCli(["grok", "on", "--db-path", dbPath, "--force"], { home });
      assert.equal(on.code, 0, `stderr: ${on.stderr}`);
      assert.equal(await readByokStore(home), JSON.stringify(matching), "no write needed");

      // The user switches the agent window to their own OpenAI key.
      const personal = { openAIKey: "sk-personal-openai", useOpenAIKey: true, openAIBaseUrl: "https://api.openai.com/v1", claudeKey: "sk-ant-user" };
      const personalText = await writeByokStore(home, personal);

      const off = await runGrokCli(["grok", "off", "--db-path", dbPath, "--force"], { home });
      assert.equal(off.code, 0, `stderr: ${off.stderr}`);
      assert.equal(await readByokStore(home), personalText, "the user's later edit is not reverted");

      // A later on that really writes snapshots that personal baseline first.
      const reon = await runGrokCli(["grok", "on", "--db-path", dbPath, "--force"], { home });
      assert.equal(reon.code, 0, `stderr: ${reon.stderr}`);
      assert.equal(JSON.parse(await readByokStore(home)).openAIKey, "fw_test_key_12345");
      const off2 = await runGrokCli(["grok", "off", "--db-path", dbPath, "--force"], { home });
      assert.equal(off2.code, 0, `stderr: ${off2.stderr}`);
      assert.equal(await readByokStore(home), personalText, "the personal OpenAI baseline comes back");
    });
  });

  itIfDb("off preserves a matching personal route after key rotation", async () => {
    await withTempHome("grok-byok-guard-rotation-", async (home) => {
      await withIsolatedProfileEnv(home, async () => {
        const { dbPath, dataDir } = cursorPathsFor({ home });
        await mkdir(path.dirname(dbPath), { recursive: true });
        await writeCursorDb(dbPath, baseBlob());
        const opts = { home, dataDir, dbPath, catalogUnavailable: true };
        const original = await writeByokStore(home, mergeGrokByokFireworks({}, {
          apiKey: editorKey, baseUrl: CURSOR_FIREWORKS_BASE_URL,
        }));
        await enableCursorFireworks({ ...opts, apiKey: editorKey });
        assert.equal(await readByokStore(home), original);
        const rotated = await enableCursorFireworks({ ...opts, apiKey: editorKey + "-rotated" });
        assert.equal(rotated.grokByok, "updated");
        assert.notEqual(await readByokStore(home), original);
        await disableCursorFireworks(opts);
        assert.equal(await readByokStore(home), original);
      });
    });
  });

  for (const action of ["re-enable", "upgrade", "switch to Azure"]) {
    itIfDb(`a personal key saved after first import survives ${action} and off`, async () => {
      await withTempHome("grok-byok-personal-import-", async (home) => {
        await withIsolatedProfileEnv(home, async () => {
          const { dbPath, dataDir } = cursorPathsFor({ home });
          await mkdir(path.dirname(dbPath), { recursive: true });
          await writeCursorDb(dbPath, baseBlob());
          const opts = { home, dataDir, dbPath, catalogUnavailable: true };
          const first = await enableCursorFireworks({ ...opts, apiKey: editorKey });
          assert.equal(first.grokByok, "missing");
          const personal = await writeByokStore(home, mergeGrokByokFireworks({}, {
            apiKey: editorKey + "-personal", baseUrl: CURSOR_FIREWORKS_BASE_URL,
          }));
          if (action === "upgrade") {
            await writeGlobalConfig(home, { harnesses: { cursor: { enabled: true, provider: "fireworks" } } });
            assert.equal(await migrateCursorGrokByokOnUpgrade(home, { isRunning: () => false }), true);
          } else if (action === "switch to Azure") {
            await enableCursorAzure({ ...opts, apiKey: "example-azure", baseUrl: AZURE_BASE_URL, modelId: "test-deployment" });
          } else {
            await enableCursorFireworks({ ...opts, apiKey: editorKey });
          }
          assert.notEqual(await readByokStore(home), personal);
          await disableCursorFireworks(opts);
          assert.equal(await readByokStore(home), personal);
        });
      });
    });
  }

  itIfDb("an Azure editor with another endpoint does not claim a personal Azure deployment", async () => {
    await withTempHome("grok-byok-azure-personal-", async (home) => {
      await withIsolatedProfileEnv(home, async () => {
        const dbPath = path.join(home, "state.vscdb");
        await writeCursorDb(dbPath, routedBlob({ openAIBaseUrl: AZURE_BASE_URL }), { openAIKey: "azure-editor-key" });
        const personal = {
          useAzure: true,
          azureBaseUrl: "https://example-personal.openai.azure.com/openai/v1",
          azureDeployment: "personal-deployment",
          azureApiKey: "personal-azure-key",
          claudeKey: "sk-ant-user",
        };
        await writeByokStore(home, personal);

        const on = await runGrokCli(
          ["grok", "on", "--azure", "--base-url", "https://example-resource.services.ai.azure.com", "--api-key", "azure-test-key-1234567890", "--model", "test-deployment", "--db-path", dbPath, "--force"],
          { home },
        );
        assert.equal(on.code, 0, `stderr: ${on.stderr}`);
        assert.equal(JSON.parse(await readByokStore(home)).azureDeployment, "test-deployment");

        const off = await runGrokCli(["grok", "off", "--db-path", dbPath, "--force"], { home });
        assert.equal(off.code, 0, `stderr: ${off.stderr}`);
        assert.equal(await readByokStore(home), JSON.stringify(personal), "the personal Azure deployment is restored");
      });
    });
  });

  itIfDb("changing --data-dir for the same database keeps the original snapshot", async () => {
    await withTempHome("grok-byok-datadir-move-", async (home) => {
      const dbPath = path.join(home, "state.vscdb");
      const customDataDir = path.join(home, "custom-nexus-data");
      await writeCursorDb(dbPath, baseBlob());
      const original = await writeByokStore(home, { openAIKey: "sk-prior", useOpenAIKey: false, openAIBaseUrl: null, claudeKey: "sk-ant-user" });
      const login = await runGrokCli(["login", "--api-key", "fw_test_key_12345"], { home });
      assert.equal(login.code, 0, `stderr: ${login.stderr}`);

      const first = await runGrokCli(["grok", "on", "--db-path", dbPath, "--force"], { home });
      assert.equal(first.code, 0, `stderr: ${first.stderr}`);
      const backupsIn = async (dir) => (await readdir(dir).catch(() => [])).filter((name) => name.startsWith("grok-byok-backup."));

      // Re-on with another --data-dir while already synced: no duplicate snapshot.
      const synced = await runGrokCli(["grok", "on", "--db-path", dbPath, "--data-dir", customDataDir, "--force"], { home });
      assert.equal(synced.code, 0, `stderr: ${synced.stderr}`);
      assert.equal((await backupsIn(cursorDataDir(home))).length, 1, "still one snapshot in the original data dir");
      assert.deepEqual(await backupsIn(customDataDir), [], "no second snapshot in the new data dir");

      // Off from the new data dir still finds the owner snapshot and restores the original.
      const off = await runGrokCli(["grok", "off", "--db-path", dbPath, "--data-dir", customDataDir, "--force"], { home });
      assert.equal(off.code, 0, `stderr: ${off.stderr}`);
      assert.equal(await readByokStore(home), original, "the original snapshot was kept across the data-dir change");
      assert.deepEqual(await backupsIn(cursorDataDir(home)), []);
      assert.deepEqual(await backupsIn(customDataDir), []);
    });
  });

  itIfDb("a real write after changing --data-dir moves the baseline instead of snapshotting Nexus's route", async () => {
    await withTempHome("grok-byok-datadir-move2-", async (home) => {
      const dbPath = path.join(home, "state.vscdb");
      const customDataDir = path.join(home, "custom-nexus-data");
      await writeCursorDb(dbPath, baseBlob());
      const original = await writeByokStore(home, { openAIKey: "sk-prior", useOpenAIKey: false, openAIBaseUrl: null });
      const login = await runGrokCli(["login", "--api-key", "fw_test_key_12345"], { home });
      assert.equal(login.code, 0, `stderr: ${login.stderr}`);
      const first = await runGrokCli(["grok", "on", "--db-path", dbPath, "--force"], { home });
      assert.equal(first.code, 0, `stderr: ${first.stderr}`);

      // Key rotation plus a new data dir: this on really writes the store.
      const relogin = await runGrokCli(["login", "--api-key", "fw_test_key_rotated_999"], { home });
      assert.equal(relogin.code, 0, `stderr: ${relogin.stderr}`);
      const moved = await runGrokCli(["grok", "on", "--db-path", dbPath, "--data-dir", customDataDir, "--force"], { home });
      assert.equal(moved.code, 0, `stderr: ${moved.stderr}`);
      assert.equal(JSON.parse(await readByokStore(home)).openAIKey, "fw_test_key_rotated_999");
      const owner = readGrokByokOwner(home);
      assert.ok(owner?.backupPath.startsWith(path.resolve(customDataDir)), "the snapshot moved with the new data dir");
      const backupsIn = async (dir) => (await readdir(dir).catch(() => [])).filter((name) => name.startsWith("grok-byok-backup."));
      assert.deepEqual(await backupsIn(cursorDataDir(home)), [], "the old snapshot was moved, not duplicated");

      // Off without repeating --data-dir adopts the moved snapshot and restores
      // the original baseline rather than the Fireworks route.
      const off = await runGrokCli(["grok", "off", "--db-path", dbPath, "--force"], { home });
      assert.equal(off.code, 0, `stderr: ${off.stderr}`);
      assert.equal(await readByokStore(home), original);
      assert.deepEqual(await backupsIn(customDataDir), []);
    });
  });

  it("abandons a new snapshot if its owner write or confirmation fails", async () => {
    await withTempHome("grok-byok-unclaimed-", async (home) => {
      const dbPath = path.join(home, "state.vscdb");
      const dataDir = cursorDataDir(home);
      const original = await writeByokStore(home, { useAzure: true, azureApiKey: "example-personal" });
      const opts = {
        home, dbPath, dataDir, ownedKeys: GROK_BYOK_FIREWORKS_KEYS, clearedKey: "openAIKey",
        patch: (settings) => mergeGrokByokFireworks(settings, { apiKey: editorKey, baseUrl: CURSOR_FIREWORKS_BASE_URL }),
      };
      for (const writeOwner of [async () => { throw new Error("write failed"); }, async () => {}]) {
        assert.equal(await enableGrokByok({ ...opts, writeOwner }), "unavailable");
        assert.equal(existsSync(grokByokBackupPath(dataDir, dbPath)), false);
        assert.equal(await readByokStore(home), original);
      }
      const personal = await writeByokStore(home, { openAIKey: "sk-personal" });
      assert.equal(await disableGrokByok({ home, dbPath, dataDir }), "none");
      assert.equal(await readByokStore(home), personal);
    });
  });

  for (const failure of ["owner write", "owner confirmation", "window write", "window write after move", "window cleanup after commit"]) {
    it("provider switch recovery after a failed " + failure, async () => {
      await withTempHome("grok-byok-switch-failure-", async (home) => {
        const dbPath = path.join(home, "state.vscdb");
        const dataDir = cursorDataDir(home);
        const original = await writeByokStore(home, {
          azureBaseUrl: AZURE_BASE_URL, azureDeployment: "personal-deployment",
          azureApiKey: "", useAzure: false, clearedKeys: ["azureApiKey"],
        });
        const opts = { home, dbPath, dataDir };
        assert.equal(await enableGrokByok({
          ...opts, ownedKeys: GROK_BYOK_FIREWORKS_KEYS, clearedKey: "openAIKey",
          patch: (settings) => mergeGrokByokFireworks(settings, { apiKey: editorKey, baseUrl: CURSOR_FIREWORKS_BASE_URL }),
        }), "updated");
        const before = await readByokStore(home);
        const previous = await readFile(grokByokBackupPath(dataDir, dbPath), "utf8");
        const target = failure === "window write after move" ? path.join(home, "second") : dataDir;
        const hooks = {};
        if (failure === "owner write") {
          hooks.writeOwner = async () => { throw new Error("owner write failed"); };
        } else if (failure === "owner confirmation") {
          hooks.writeOwner = async () => rm(path.join(dataDir, "grok-byok-owner.json"));
        } else {
          hooks.writeStore = async (_file, text) => {
            if (failure === "window cleanup after commit") await writeByokStore(home, text);
            throw new Error("window write failed");
          };
        }
        const azure = {
          ...opts, dataDir: target, ownedKeys: GROK_BYOK_AZURE_KEYS, clearedKey: "azureApiKey",
          patch: (settings) => mergeGrokByokAzure(settings, {
            apiKey: "example-azure", baseUrl: AZURE_BASE_URL, deployment: "test-deployment",
          }),
        };
        assert.equal(await enableGrokByok({ ...azure, ...hooks }), "unavailable");
        const snapshot = readGrokByokOwner(home)?.backupPath ?? grokByokBackupPath(dataDir, dbPath);
        if (failure === "window cleanup after commit") {
          assert.notEqual(await readByokStore(home), before);
          assert.notEqual(await readFile(snapshot, "utf8"), previous);
        } else {
          assert.equal(await readByokStore(home), before);
          assert.equal(await readFile(snapshot, "utf8"), previous);
        }
        if (target !== dataDir) {
          assert.equal(snapshot, grokByokBackupPath(target, dbPath));
          assert.equal(existsSync(grokByokBackupPath(dataDir, dbPath)), false);
          assert.equal(await enableGrokByok(azure), "updated");
        }
        assert.equal(await disableGrokByok(opts), "restored");
        assert.equal(await readByokStore(home), original);
        assert.equal(existsSync(snapshot), false);
      });
    });
  }

  for (const guarded of [false, true]) {
    it("failed window write retains " + (guarded ? "the existing personal key guard" : "the first confirmed backup"), async () => {
      await withTempHome("grok-byok-write-failure-", async (home) => {
        const dbPath = path.join(home, "state.vscdb");
        const dataDir = cursorDataDir(home);
        const route = (apiKey) => (settings) => mergeGrokByokFireworks(settings, { apiKey, baseUrl: CURSOR_FIREWORKS_BASE_URL });
        const opts = { home, dbPath, dataDir, ownedKeys: GROK_BYOK_FIREWORKS_KEYS, clearedKey: "openAIKey" };
        const original = await writeByokStore(home, route(editorKey)({}));
        if (guarded) assert.equal(await enableGrokByok({ ...opts, patch: route(editorKey) }), "synced");
        assert.equal(await enableGrokByok({
          ...opts, patch: route(editorKey + "-rotated"),
          writeStore: async () => { throw new Error("write failed"); },
        }), "unavailable");
        assert.equal(hasPendingGrokByokOwner(home), true);
        assert.equal(await readByokStore(home), original);
        const expected = await writeByokStore(home, route("fw-example-personal")({}));
        assert.equal(await disableGrokByok(opts), "restored");
        assert.equal(await readByokStore(home), expected);
        assert.equal(hasPendingGrokByokOwner(home), false);
      });
    });
  }

  for (const replaceKey of [false, true]) {
    for (const retry of [false, true]) {
      const action = retry ? "retry and disconnect" : "disconnect";
      const outcome = replaceKey ? "preserves a personal replacement" : "removes only the confirmed import";
      it("after a failed first window write, " + action + " " + outcome, async () => {
        await withTempHome("grok-byok-first-import-", async (home) => {
          const opts = { home, dbPath: path.join(home, "state.vscdb"), dataDir: cursorDataDir(home) };
          const imported = { openAIKey: editorKey, openAIBaseUrl: CURSOR_FIREWORKS_BASE_URL, useOpenAIKey: false };
          await writeByokStore(home, imported);
          const azure = {
            ...opts, ownedKeys: GROK_BYOK_AZURE_KEYS, clearedKey: "azureApiKey",
            priorRoute: { route: "fireworks", apiKeyHash: grokByokKeyHash(editorKey), baseUrl: CURSOR_FIREWORKS_BASE_URL },
            patch: (settings) => mergeGrokByokAzure(settings, {
              apiKey: "example-azure", baseUrl: AZURE_BASE_URL, deployment: "test-deployment",
            }),
          };
          assert.equal(await enableGrokByok({
            ...azure, writeStore: async () => { throw new Error("write failed"); },
          }), "unavailable");
          const personal = { azureDeployment: "personal-deployment", azureBaseUrl: AZURE_BASE_URL, useAzure: true };
          if (replaceKey) Object.assign(personal, { ...imported, openAIKey: "fw-example-personal" });
          await writeByokStore(home, { ...imported, ...personal });
          if (retry) assert.equal(await enableGrokByok(azure), "updated");
          assert.equal(await disableGrokByok(opts), "restored");
          assert.deepEqual(JSON.parse(await readByokStore(home)), personal);
        });
      });
    }
  }

  it("an Azure switch leaves a personal replacement for a disabled Fireworks import alone", async () => {
    await withTempHome("grok-byok-replaced-import-", async (home) => {
      const opts = { home, dbPath: path.join(home, "state.vscdb"), dataDir: cursorDataDir(home) };
      const imported = { openAIKey: editorKey, openAIBaseUrl: CURSOR_FIREWORKS_BASE_URL, useOpenAIKey: false };
      await writeByokStore(home, imported);
      assert.equal(await enableGrokByok({
        ...opts, ownedKeys: GROK_BYOK_AZURE_KEYS, clearedKey: "azureApiKey",
        priorRoute: { route: "fireworks", apiKeyHash: grokByokKeyHash(editorKey), baseUrl: CURSOR_FIREWORKS_BASE_URL },
        patch: (settings) => mergeGrokByokAzure(settings, {
          apiKey: "example-azure", baseUrl: AZURE_BASE_URL, deployment: "test-deployment",
        }),
      }), "updated");
      const personal = { ...imported, openAIKey: "fw_example_personal", useOpenAIKey: true };
      await writeByokStore(home, { ...JSON.parse(await readByokStore(home)), ...personal });
      assert.equal(await disableGrokByok(opts), "restored");
      assert.deepEqual(JSON.parse(await readByokStore(home)), personal);
    });
  });

  for (const command of ["off", "uninstall"]) {
    itIfDb(command + " leaves an untouched read-only window alone after a failed first write", async () => {
      await withTempHome("grok-byok-read-only-", async (home) => {
        await withIsolatedProfileEnv(home, async () => {
          const { dbPath, dataDir } = cursorPathsFor({ home });
          await mkdir(path.dirname(dbPath), { recursive: true });
          await writeCursorDb(dbPath, baseBlob());
          await writeGlobalConfig(home, { harnesses: { cursor: { enabled: true, provider: "fireworks" } } });
          const on = await enableCursorFireworks({ home, dbPath, dataDir, apiKey: editorKey, catalogUnavailable: true });
          assert.equal(on.grokByok, "missing");
          const original = await writeByokStore(home, {});
          const file = grokByokPath(home);
          await chmod(file, 0o400);
          try {
            // A read-only file can still be replaced by an atomic rename.
            // Simulate a filesystem that rejects the write itself.
            assert.equal(await enableGrokByok({
              home, dbPath, dataDir, ownedKeys: GROK_BYOK_FIREWORKS_KEYS, clearedKey: "openAIKey",
              patch: (settings) => mergeGrokByokFireworks(settings, { apiKey: editorKey, baseUrl: CURSOR_FIREWORKS_BASE_URL }),
              writeStore: async () => { throw new Error("read-only filesystem"); },
            }), "unavailable");
            const before = await stat(file, { bigint: true });
            assert.ok(readGrokByokOwner(home));
            const args = command === "off" ? ["grok", "off", "--force"] : ["uninstall", "--force"];
            const result = await runGrokCli(args, { home });
            assert.equal(result.code, 0, result.stderr);
            assert.equal(await readByokStore(home), original);
            const after = await stat(file, { bigint: true });
            assert.equal(after.ino, before.ino);
            assert.equal(after.mode, before.mode);
            assert.equal(readGrokByokOwner(home), null);
            assert.equal(existsSync(grokByokBackupPath(dataDir, dbPath)), false);
            assert.equal(existsSync(cursorBackupPath(dataDir, dbPath)), false);
            const state = await readCursorState(dbPath, { keychain: false });
            assert.equal(cursorProviderStatus(state.blob, state.openAIKey), "none");
          } finally {
            await chmod(file, 0o600);
          }
        });
      });
    });
  }

  for (const scenario of ["rotated key", "Azure switch", "different key", "cleared key", "previously synced"]) {
    it("failed window writes track the latest editor import for " + scenario, async () => {
      await withTempHome("grok-byok-import-retry-", async (home) => {
        const opts = { home, dbPath: path.join(home, "state.vscdb"), dataDir: cursorDataDir(home) };
        const writeStore = async () => { throw new Error("write failed"); };
        const fireworks = (apiKey) => ({
          ...opts, ownedKeys: GROK_BYOK_FIREWORKS_KEYS, clearedKey: "openAIKey",
          patch: (settings) => mergeGrokByokFireworks(settings, { apiKey, baseUrl: CURSOR_FIREWORKS_BASE_URL }),
        });
        const first = fireworks(editorKey);
        if (scenario === "previously synced") {
          await writeByokStore(home, first.patch({}));
          assert.equal(await enableGrokByok(first), "synced");
          await writeByokStore(home, {});
        } else {
          await writeByokStore(home, {});
          assert.equal(await enableGrokByok({ ...first, writeStore }), "unavailable");
        }
        const azure = scenario === "Azure switch";
        const apiKey = azure ? "example-azure" : editorKey + "-rotated";
        const baseUrl = azure ? AZURE_BASE_URL : CURSOR_FIREWORKS_BASE_URL;
        const retry = azure ? {
          ...opts, ownedKeys: GROK_BYOK_AZURE_KEYS, clearedKey: "azureApiKey",
          patch: (settings) => mergeGrokByokAzure(settings, { apiKey, baseUrl, deployment: "test-deployment" }),
        } : fireworks(apiKey);
        if (scenario === "cleared key") await writeByokStore(home, { clearedKeys: ["openAIKey"] });
        assert.equal(await enableGrokByok({ ...retry, writeStore }), "unavailable");
        const next = { openAIKey: scenario === "different key" ? "example-personal" : apiKey, openAIBaseUrl: baseUrl };
        await writeByokStore(home, next);
        assert.equal(await disableGrokByok(opts), "restored");
        const personal = scenario === "different key" || scenario === "cleared key";
        assert.deepEqual(JSON.parse(await readByokStore(home)), personal ? next : {});
      });
    });
  }

  for (const imported of [true, false]) {
    it("after a failed first write into an empty window, off " + (imported ? "removes a late import" : "keeps an unknown key"), async () => {
      await withTempHome("grok-byok-late-import-", async (home) => {
        const opts = { home, dbPath: path.join(home, "state.vscdb"), dataDir: cursorDataDir(home) };
        await writeByokStore(home, {});
        assert.equal(await enableGrokByok({
          ...opts, ownedKeys: GROK_BYOK_FIREWORKS_KEYS, clearedKey: "openAIKey",
          patch: (settings) => mergeGrokByokFireworks(settings, { apiKey: editorKey, baseUrl: CURSOR_FIREWORKS_BASE_URL }),
          writeStore: async () => { throw new Error("write failed"); },
        }), "unavailable");
        const next = {
          openAIKey: imported ? editorKey : "fw_example_personal", openAIBaseUrl: CURSOR_FIREWORKS_BASE_URL, useOpenAIKey: true,
        };
        await writeByokStore(home, next);
        assert.equal(await disableGrokByok(opts), "restored");
        assert.deepEqual(JSON.parse(await readByokStore(home)), imported ? {} : next);
      });
    });
  }

  for (const failure of ["writeOwner", "writeStore"]) {
    it("a user clear survives a failed reconnect and window deletion during " + failure, async () => {
      await withTempHome("grok-byok-clear-reconnect-", async (home) => {
        const opts = {
          home, dbPath: path.join(home, "state.vscdb"), dataDir: cursorDataDir(home),
          ownedKeys: GROK_BYOK_FIREWORKS_KEYS, clearedKey: "openAIKey",
          patch: (settings) => mergeGrokByokFireworks(settings, { apiKey: editorKey, baseUrl: CURSOR_FIREWORKS_BASE_URL }),
        };
        await writeByokStore(home, { openAIKey: "sk-personal", claudeKey: "example-personal" });
        assert.equal(await enableGrokByok(opts), "updated");
        await writeByokStore(home, { clearedKeys: ["openAIKey"], claudeKey: "example-personal" });
        assert.equal(await enableGrokByok({
          ...opts, [failure]: async () => { throw new Error("write failed"); },
        }), "unavailable");
        await rm(grokByokPath(home));
        assert.equal(await disableGrokByok(opts), "restored");
        assert.deepEqual(JSON.parse(await readByokStore(home)), { clearedKeys: ["openAIKey"], claudeKey: "example-personal" });
      });
    });
  }

  it("a failed change of owner directory keeps the original snapshot and owner", async () => {
    await withTempHome("grok-byok-owner-move-", async (home) => {
      const dbPath = path.join(home, "state.vscdb");
      const dataDir = cursorDataDir(home);
      const original = await writeByokStore(home, { openAIKey: "sk-personal" });
      const opts = {
        home, dbPath, dataDir, ownedKeys: GROK_BYOK_FIREWORKS_KEYS, clearedKey: "openAIKey",
        patch: (settings) => mergeGrokByokFireworks(settings, { apiKey: editorKey, baseUrl: CURSOR_FIREWORKS_BASE_URL }),
      };
      assert.equal(await enableGrokByok(opts), "updated");
      const owner = readGrokByokOwner(home);
      const current = await readByokStore(home);
      const next = path.join(home, "second");
      const failed = await enableGrokByok({
        ...opts, dataDir: next, writeOwner: async () => {},
        patch: (settings) => ({ ...settings, openAIKey: editorKey + "-rotated" }),
      });
      assert.equal(failed, "unavailable");
      assert.deepEqual(readGrokByokOwner(home), owner);
      assert.equal(await readByokStore(home), current);
      assert.equal(existsSync(grokByokBackupPath(next, dbPath)), false);
      assert.equal(await disableGrokByok({ home, dbPath, dataDir }), "restored");
      assert.equal(await readByokStore(home), original);
    });
  });

  itIfDb("off removes both snapshots after an incomplete data directory move", async () => {
    await withTempHome("grok-byok-duplicate-", async (home) => {
      await withIsolatedProfileEnv(home, async () => {
        const dbPath = path.join(home, "state.vscdb");
        const dataDir = cursorDataDir(home);
        await writeCursorDb(dbPath, baseBlob());
        const original = await writeByokStore(home, { useOpenAIKey: false });
        await enableCursorFireworks({ home, dbPath, dataDir, apiKey: editorKey, catalogUnavailable: true });
        const first = grokByokBackupPath(dataDir, dbPath);
        const nextDir = path.join(home, "other");
        const second = grokByokBackupPath(nextDir, dbPath);
        await mkdir(nextDir, { mode: 0o700 });
        await writeFile(second, await readFile(first), { mode: 0o600 });
        await disableCursorFireworks({ home, dbPath, dataDir: nextDir });
        assert.equal(await readByokStore(home), original);
        assert.equal(existsSync(first), false);
        assert.equal(existsSync(second), false);
        assert.equal(readGrokByokOwner(home), null);
      });
    });
  });

  itIfDb("malformed editor backups fail before either store changes", async () => {
    await withTempHome("grok-byok-bad-editor-", async (home) => {
      const dbPath = path.join(home, "state.vscdb");
      const dataDir = cursorDataDir(home);
      await mkdir(dataDir, { recursive: true, mode: 0o700 });
      const file = cursorBackupPath(dataDir, dbPath);
      await writeCursorDb(dbPath, routedBlob(), { openAIKey: editorKey });
      const window = await writeByokStore(home, { useOpenAIKey: true, openAIKey: editorKey, openAIBaseUrl: CURSOR_FIREWORKS_BASE_URL });
      for (const broken of [null, [], "text", {}, { snapshot: null }, { snapshot: [] }]) {
        await writeFile(file, JSON.stringify(broken), { mode: 0o600 });
        await assert.rejects(disableCursorFireworks({ home, dataDir, dbPath }), /backup .* is malformed/);
        assert.equal(await readByokStore(home), window);
        assert.deepEqual((await readCursorState(dbPath, { keychain: false })).blob, routedBlob());
      }
    });
  });

  itIfDb("an invalid owner record directory leaves the store untouched", async () => {
    await withTempHome("grok-byok-owner-write-fail-", async (home) => {
      const dbPath = path.join(home, "state.vscdb");
      const dataDir = path.join(home, "custom-data");
      await writeByokStore(home, { openAIKey: "sk-prior", useOpenAIKey: false, openAIBaseUrl: null });
      // Block ~/.nexus/cursor so the owner record cannot be written.
      await mkdir(path.join(home, ".nexus"), { recursive: true });
      await writeFile(path.join(home, ".nexus", "cursor"), "not a directory");
      const status = await enableGrokByok({
        home,
        dataDir,
        dbPath,
        patch: (settings) => mergeGrokByokFireworks(settings, { apiKey: "fw_test_key_12345", baseUrl: CURSOR_FIREWORKS_BASE_URL }),
        ownedKeys: GROK_BYOK_FIREWORKS_KEYS,
        clearedKey: "openAIKey",
      });
      assert.equal(status, "invalid-owner");
      assert.equal(JSON.parse(await readByokStore(home)).openAIKey, "sk-prior", "the store is not overwritten without an owner record");
    });
  });

  itIfDb("a snapshot without raw is treated as unreadable, not as an empty original", async () => {
    await withTempHome("grok-byok-no-raw-", async (home) => {
      const dbPath = path.join(home, "state.vscdb");
      await writeCursorDb(dbPath, baseBlob());
      await writeByokStore(home, { openAIKey: "sk-prior", useOpenAIKey: false, openAIBaseUrl: null });
      const on = await (await runGrokCli(["login", "--api-key", "fw_test_key_12345"], { home }), await runGrokCli(["grok", "on", "--db-path", dbPath, "--force"], { home }));
      assert.equal(on.code, 0, `stderr: ${on.stderr}`);
      const synced = await readByokStore(home);

      const backupPath = backupPathFor(home, dbPath);
      const backup = JSON.parse(await readFile(backupPath, "utf8"));
      delete backup.raw;
      await writeFile(backupPath, JSON.stringify(backup), { mode: 0o600 });

      const off = await runGrokCli(["grok", "off", "--db-path", dbPath, "--force"], { home });
      assert.notEqual(off.code, 0);
      assert.match(off.stderr, /Couldn't restore Grok Build's agent window settings/);
      assert.equal(await readByokStore(home), synced, "the credential store is not emptied");
    });
  });

  itIfDb("the sync gate also blocks metadata cleanup", async () => {
    await withTempHome("grok-byok-gated-meta-", async (home) => {
      const dbOwner = path.join(home, "owner.vscdb");
      const dbOther = path.join(home, "other.vscdb");
      await writeCursorDb(dbOwner, baseBlob());
      await writeCursorDb(dbOther, baseBlob());
      await writeByokStore(home, { openAIKey: "sk-prior", useOpenAIKey: false, openAIBaseUrl: null });
      const login = await runGrokCli(["login", "--api-key", "fw_test_key_12345"], { home });
      assert.equal(login.code, 0, `stderr: ${login.stderr}`);
      assert.equal((await runGrokCli(["grok", "on", "--db-path", dbOwner, "--force"], { home })).code, 0);
      assert.equal((await runGrokCli(["grok", "on", "--db-path", dbOther, "--force"], { home })).code, 0);
      const dataDir = cursorDataDir(home);
      const markers = async () => (await readdir(dataDir)).filter((name) => name.startsWith("grok-byok-nonowner."));
      assert.equal((await markers()).length, 1, "the non-owner marker exists");

      const gated = await runGrokCli(["grok", "off", "--db-path", dbOther, "--force"], { home, env: { NEXUS_GROK_BYOK_SYNC: "0" } });
      assert.equal(gated.code, 0, `stderr: ${gated.stderr}`);
      assert.equal((await markers()).length, 1, "a gated off leaves the marker in place");

      const off = await runGrokCli(["grok", "off", "--db-path", dbOther, "--force"], { home });
      assert.equal(off.code, 0, `stderr: ${off.stderr}`);
      assert.equal((await markers()).length, 0);
    });
  });

  it("rejects owner records with relative or UNC paths", async () => {
    await withTempHome("grok-byok-owner-paths-", async (home) => {
      const recordPath = path.join(home, ".nexus", "cursor", "grok-byok-owner.json");
      await mkdir(path.dirname(recordPath), { recursive: true, mode: 0o700 });
      const dbPath = path.join(home, "a.vscdb");
      const dataDir = path.join(home, "d");
      const base = { dbPath, dataDir, backupPath: grokByokBackupPath(dataDir, dbPath) };
      await writeFile(recordPath, JSON.stringify({ ...base, backupPath: "relative/b.json" }), { mode: 0o600 });
      assert.equal(readGrokByokOwner(home), null, "relative paths are rejected");
      assert.equal(hasPendingGrokByokOwner(home), true, "an unreadable owner record still blocks sweeping recovery data");

      // Forward-slash UNC paths are absolute on POSIX too, so this only
      // rejects when the Windows UNC guard is applied.
      const uncDb = "//server/share/state.vscdb";
      const uncData = "//server/share/data";
      const unc = { dbPath: uncDb, dataDir: uncData, backupPath: grokByokBackupPath(uncData, uncDb) };
      assert.equal(isWindowsUncPath(uncData, "win32"), true);
      await writeFile(recordPath, JSON.stringify(unc), { mode: 0o600 });
      assert.equal(readGrokByokOwner(home, { platform: "win32" }), null, "UNC paths are rejected on Windows");
      assert.equal(hasPendingGrokByokOwner(home, { platform: "win32" }), true);

      await writeFile(recordPath, JSON.stringify({ ...base, backupPath: path.join(dataDir, "other.json") }), { mode: 0o600 });
      assert.equal(readGrokByokOwner(home), null, "a backup path outside this database's snapshot is rejected");

      await writeFile(recordPath, JSON.stringify(base), { mode: 0o600 });
      assert.deepEqual(readGrokByokOwner(home), base);
    });
  });

  itIfDb("off without a snapshot keeps a personal Fireworks key that differs from the editor's", async () => {
    await withTempHome("grok-byok-strip-personal-fw-", async (home) => {
      const dbPath = path.join(home, "state.vscdb");
      await writeCursorDb(dbPath, routedBlob(), { openAIKey: "fw_test_key_12345" });
      const own = await writeByokStore(home, {
        openAIKey: "fw_user_own_key_000000",
        useOpenAIKey: true,
        openAIBaseUrl: CURSOR_FIREWORKS_BASE_URL,
        claudeKey: "sk-ant-user",
      });

      const off = await runGrokCli(["grok", "off", "--db-path", dbPath, "--force"], { home });
      assert.equal(off.code, 0, `stderr: ${off.stderr}`);
      assert.equal(await readByokStore(home), own, "a personal key at the gateway is not stripped");
      const { blob, openAIKey } = await readCursorState(dbPath, { keychain: false });
      assert.equal(cursorProviderStatus(blob, openAIKey), "none");
    });
  });

  itIfDb("off keeps a personal Fireworks key the user saved after importing the Nexus route", async () => {
    await withTempHome("grok-byok-imported-personal-", async (home) => {
      const dbPath = path.join(home, "state.vscdb");
      await writeCursorDb(dbPath, baseBlob());
      const login = await runGrokCli(["login", "--api-key", "fw_test_key_12345"], { home });
      assert.equal(login.code, 0, `stderr: ${login.stderr}`);
      const on = await runGrokCli(["grok", "on", "--db-path", dbPath, "--force"], { home });
      assert.equal(on.code, 0, `stderr: ${on.stderr}`);

      // The app imported the Nexus route, then the user saved their own key at
      // the same endpoint.
      const personal = await writeByokStore(home, {
        openAIKey: "fw_user_own_key_000000",
        useOpenAIKey: true,
        openAIBaseUrl: CURSOR_FIREWORKS_BASE_URL,
        claudeKey: "sk-ant-user",
      });

      const off = await runGrokCli(["grok", "off", "--db-path", dbPath, "--force"], { home });
      assert.equal(off.code, 0, `stderr: ${off.stderr}`);
      assert.equal(await readByokStore(home), personal, "the user's later key is not stripped");
    });
  });

  itIfDb("off without a snapshot strips only the exact Azure route the editor was given", async () => {
    await withTempHome("grok-byok-strip-azure-", async (home) => {
      const dbPath = path.join(home, "state.vscdb");
      await writeCursorDb(dbPath, routedBlob({ openAIBaseUrl: AZURE_BASE_URL }), { openAIKey: "azure-test-key-1234567890" });
      const matching = await writeByokStore(home, {
        useAzure: true,
        azureBaseUrl: AZURE_BASE_URL,
        azureApiKey: "azure-test-key-1234567890",
        azureDeployment: "nexus/auto",
        claudeKey: "sk-ant-user",
      });

      const off = await runGrokCli(["grok", "off", "--db-path", dbPath, "--force"], { home });
      assert.equal(off.code, 0, `stderr: ${off.stderr}`);
      const after = JSON.parse(await readByokStore(home));
      assert.equal(after.useAzure, false);
      assert.equal(after.azureApiKey, "");
      assert.equal(after.azureBaseUrl, "");
      assert.equal(after.azureDeployment, "");
      assert.equal(after.claudeKey, "sk-ant-user");

      // A personal deployment at the same endpoint with another key survives.
      await writeCursorDb(dbPath, routedBlob({ openAIBaseUrl: AZURE_BASE_URL }), { openAIKey: "azure-test-key-1234567890" });
      const personal = await writeByokStore(home, {
        useAzure: true,
        azureBaseUrl: AZURE_BASE_URL,
        azureApiKey: "personal-azure-key",
        azureDeployment: "nexus/auto",
        claudeKey: "sk-ant-user",
      });
      const offPersonal = await runGrokCli(["grok", "off", "--db-path", dbPath, "--force"], { home });
      assert.equal(offPersonal.code, 0, `stderr: ${offPersonal.stderr}`);
      assert.equal(await readByokStore(home), personal, "the personal deployment is left alone");
      assert.notEqual(matching, personal);
    });
  });

  itIfDb("off without a snapshot keeps a personal Azure route when only the deployment differs", async () => {
    await withTempHome("grok-byok-azure-deployment-", async (home) => {
      const dbPath = path.join(home, "state.vscdb");
      const azureKey = "azure-editor-key";
      await writeCursorDb(dbPath, routedBlob({ openAIBaseUrl: AZURE_BASE_URL }), { openAIKey: azureKey });
      const original = await writeByokStore(home, {
        useAzure: true,
        azureBaseUrl: AZURE_BASE_URL,
        azureApiKey: azureKey,
        azureDeployment: "personal-deployment",
      });

      const off = await runGrokCli(["grok", "off", "--db-path", dbPath, "--force"], { home });
      assert.equal(off.code, 0, `stderr: ${off.stderr}`);
      assert.equal(await readByokStore(home), original);

      // An unknown editor deployment must not act as a wildcard either.
      const unknown = routedBlob({ openAIBaseUrl: AZURE_BASE_URL });
      unknown.aiSettings.modelConfig = {};
      await writeCursorDb(dbPath, unknown, { openAIKey: azureKey });
      const retry = await runGrokCli(["grok", "off", "--db-path", dbPath, "--force"], { home });
      assert.equal(retry.code, 0, `stderr: ${retry.stderr}`);
      assert.equal(await readByokStore(home), original);
    });
  });

  itIfDb("off disconnects an inherited Azure route after switching deployments", async () => {
    await withTempHome("grok-byok-inherited-azure-", async (home) => {
      const dbPath = path.join(home, "state.vscdb");
      const azureKey = "azure-editor-key";
      await writeCursorDb(dbPath, routedBlob({ openAIBaseUrl: AZURE_BASE_URL }), { openAIKey: azureKey });
      await writeByokStore(home, {
        useAzure: true,
        azureBaseUrl: AZURE_BASE_URL,
        azureApiKey: azureKey,
        azureDeployment: "nexus/auto",
        useClaudeKey: true,
      });

      const on = await runGrokCli([
        "grok", "on", "--azure", "--base-url", AZURE_BASE_URL, "--api-key", "example-azure-key",
        "--model", "test-deployment", "--db-path", dbPath, "--force",
      ], { home });
      assert.equal(on.code, 0, `stderr: ${on.stderr}`);
      assert.equal(JSON.parse(await readByokStore(home)).azureDeployment, "test-deployment");
      const off = await runGrokCli(["grok", "off", "--db-path", dbPath, "--force"], { home });
      assert.equal(off.code, 0, `stderr: ${off.stderr}`);
      const restored = JSON.parse(await readByokStore(home));
      for (const field of ["azureApiKey", "useAzure", "azureBaseUrl", "azureDeployment"]) {
        assert.equal(Object.hasOwn(restored, field), false, field);
      }
      assert.equal(restored.useClaudeKey, true);
    });
  });

  itIfDb("an Azure editor does not claim a personal deployment that reuses its endpoint with another key", async () => {
    await withTempHome("grok-byok-azure-same-endpoint-", async (home) => {
      await withIsolatedProfileEnv(home, async () => {
        const dbPath = path.join(home, "state.vscdb");
        await writeCursorDb(dbPath, routedBlob({ openAIBaseUrl: AZURE_BASE_URL }), { openAIKey: "azure-editor-key" });
        const personal = {
          useAzure: true,
          azureBaseUrl: AZURE_BASE_URL,
          azureApiKey: "personal-azure-key",
          azureDeployment: "nexus/auto",
          claudeKey: "sk-ant-user",
        };
        await writeByokStore(home, personal);

        const on = await runGrokCli(
          ["grok", "on", "--azure", "--base-url", "https://example-resource.services.ai.azure.com", "--api-key", "azure-test-key-1234567890", "--model", "test-deployment", "--db-path", dbPath, "--force"],
          { home },
        );
        assert.equal(on.code, 0, `stderr: ${on.stderr}`);
        assert.equal(JSON.parse(await readByokStore(home)).azureDeployment, "test-deployment");

        const off = await runGrokCli(["grok", "off", "--db-path", dbPath, "--force"], { home });
        assert.equal(off.code, 0, `stderr: ${off.stderr}`);
        assert.deepEqual(JSON.parse(await readByokStore(home)), personal, "the personal deployment comes back");
      });
    });
  });

  itIfDb("switching an Azure-routed editor to Fireworks keeps a personal Azure deployment", async () => {
    await withTempHome("grok-byok-azure-to-fw-", async (home) => {
      await withIsolatedProfileEnv(home, async () => {
        const dbPath = path.join(home, "state.vscdb");
        await writeCursorDb(dbPath, routedBlob({ openAIBaseUrl: AZURE_BASE_URL }), { openAIKey: "azure-editor-key" });
        const personal = {
          useAzure: true,
          azureBaseUrl: "https://example-personal.openai.azure.com/openai/v1",
          azureApiKey: "personal-azure-key",
          azureDeployment: "personal-deployment",
          claudeKey: "sk-ant-user",
        };
        await writeByokStore(home, personal);
        const login = await runGrokCli(["login", "--api-key", "fw_test_key_12345"], { home });
        assert.equal(login.code, 0, `stderr: ${login.stderr}`);

        const on = await runGrokCli(["grok", "on", "--db-path", dbPath, "--force"], { home });
        assert.equal(on.code, 0, `stderr: ${on.stderr}`);
        assert.equal(JSON.parse(await readByokStore(home)).openAIKey, "fw_test_key_12345");

        const off = await runGrokCli(["grok", "off", "--db-path", dbPath, "--force"], { home });
        assert.equal(off.code, 0, `stderr: ${off.stderr}`);
        assert.deepEqual(JSON.parse(await readByokStore(home)), personal, "the personal Azure deployment comes back");
      });
    });
  });

  itIfDb("an unreadable snapshot found through the owner record blocks on and off until it is fixed", async () => {
    await withTempHome("grok-byok-adopted-unreadable-", async (home) => {
      const dbPath = path.join(home, "state.vscdb");
      const customDataDir = path.join(home, "custom-data");
      await writeCursorDb(dbPath, baseBlob());
      const original = await writeByokStore(home, { openAIKey: "sk-prior", useOpenAIKey: false, openAIBaseUrl: null });
      const login = await runGrokCli(["login", "--api-key", "fw_test_key_12345"], { home });
      assert.equal(login.code, 0, `stderr: ${login.stderr}`);
      const first = await runGrokCli(["grok", "on", "--db-path", dbPath, "--force"], { home });
      assert.equal(first.code, 0, `stderr: ${first.stderr}`);
      const synced = await readByokStore(home);
      const backupPath = backupPathFor(home, dbPath);
      const savedBackup = await readFile(backupPath, "utf8");
      await writeFile(backupPath, "{ not json", { mode: 0o600 });

      // Re-on with another --data-dir finds the owner record's snapshot
      // unreadable: it must not snapshot Nexus's own route over it.
      const blockedOn = await runGrokCli(["grok", "on", "--db-path", dbPath, "--data-dir", customDataDir, "--force"], { home });
      assert.equal(blockedOn.code, 0, `stderr: ${blockedOn.stderr}`);
      assert.match(blockedOn.stdout, /agent window keeps its own API key setting/);
      assert.equal(await readByokStore(home), synced, "the routed store is not snapshotted as a baseline");
      assert.equal(readGrokByokOwner(home)?.backupPath, path.resolve(backupPath), "the owner still points at the original snapshot");

      // Off from the new data dir refuses to strip the store without the snapshot.
      const blockedOff = await runGrokCli(["grok", "off", "--db-path", dbPath, "--data-dir", customDataDir, "--force"], { home });
      assert.notEqual(blockedOff.code, 0);
      assert.match(blockedOff.stderr, /Couldn't restore Grok Build's agent window settings/);
      assert.equal(await readByokStore(home), synced);
      const stillRouted = await readCursorState(dbPath, { keychain: false });
      assert.equal(cursorProviderStatus(stillRouted.blob, stillRouted.openAIKey), "fireworks");

      // Fix the snapshot: the new data dir adopts it and restores the original.
      await writeFile(backupPath, savedBackup, { mode: 0o600 });
      const off = await runGrokCli(["grok", "off", "--db-path", dbPath, "--data-dir", customDataDir, "--force"], { home });
      assert.equal(off.code, 0, `stderr: ${off.stderr}`);
      assert.equal(await readByokStore(home), original);
      assert.deepEqual((await readdir(path.dirname(backupPath))).filter((name) => name.startsWith("grok-byok-backup.")), []);
    });
  });

  itIfDb("a non-owner session reports unavailable when it cannot record its marker", async () => {
    await withTempHome("grok-byok-marker-fail-", async (home) => {
      const dbOwner = path.join(home, "owner.vscdb");
      const dbOther = path.join(home, "other.vscdb");
      await writeCursorDb(dbOwner, baseBlob());
      await writeCursorDb(dbOther, baseBlob());
      await writeByokStore(home, { openAIKey: "sk-prior", useOpenAIKey: false, openAIBaseUrl: null });
      const login = await runGrokCli(["login", "--api-key", "fw_test_key_12345"], { home });
      assert.equal(login.code, 0, `stderr: ${login.stderr}`);
      assert.equal((await runGrokCli(["grok", "on", "--db-path", dbOwner, "--force"], { home })).code, 0);
      const synced = await readByokStore(home);

      const blockedDataDir = path.join(home, "not-a-dir");
      await writeFile(blockedDataDir, "x");
      const status = await enableGrokByok({
        home,
        dataDir: blockedDataDir,
        dbPath: dbOther,
        patch: (settings) => mergeGrokByokAzure(settings, {
          apiKey: "azure-test-key-1234567890",
          baseUrl: AZURE_BASE_URL,
          deployment: "test-deployment",
        }),
        ownedKeys: GROK_BYOK_AZURE_KEYS,
        clearedKey: "azureApiKey",
      });
      assert.equal(status, "unavailable");
      assert.equal(await readByokStore(home), synced, "the owner's route is untouched");
      assert.equal(readGrokByokOwner(home)?.dbPath, path.resolve(dbOwner));
    });
  });

  itIfDb("uninstall restores a custom-path window snapshot even when another harness fails", async () => {
    await withTempHome("grok-byok-uninstall-other-fail-", async (home) => {
      await withIsolatedProfileEnv(home, async () => {
        const dbCustom = path.join(home, "custom", "state.vscdb");
        await mkdir(path.dirname(dbCustom), { recursive: true });
        await writeCursorDb(dbCustom, baseBlob());
        const original = await writeByokStore(home, { openAIKey: "sk-prior", useOpenAIKey: false, openAIBaseUrl: null, claudeKey: "sk-ant-user" });
        const login = await runGrokCli(["login", "--api-key", "fw_test_key_12345"], { home });
        assert.equal(login.code, 0, `stderr: ${login.stderr}`);
        const on = await runGrokCli(["grok", "on", "--db-path", dbCustom, "--force"], { home });
        assert.equal(on.code, 0, `stderr: ${on.stderr}`);
        assert.notEqual(await readByokStore(home), original);

        const checkDefaultRestored = await connectDefaultEditor(home);
        const other = getHarness(HARNESS.OPENCODE);
        const realOther = { off: other.off, providerStatus: other.providerStatus, ownsRouting: other.ownsRouting };
        other.providerStatus = async () => "fireworks";
        other.ownsRouting = async () => true;
        other.off = async () => {
          throw new Error("boom");
        };
        const realStdin = process.stdin;
        const realIsTTY = realStdin.isTTY;
        const origExitCode = process.exitCode;
        process.exitCode = undefined;
        Object.defineProperty(realStdin, "isTTY", { value: true, configurable: true });
        let exitCodeAfter;
        try {
          await runUninstallCommand({ force: false }, { checkProcesses: async () => {}, ensureCursorStopped: async () => {} });
          exitCodeAfter = process.exitCode;
        } finally {
          other.off = realOther.off;
          other.providerStatus = realOther.providerStatus;
          other.ownsRouting = realOther.ownsRouting;
          Object.defineProperty(realStdin, "isTTY", { value: realIsTTY, configurable: true });
          process.exitCode = origExitCode;
        }
        assert.equal(exitCodeAfter, 1, "uninstall aborts because another harness failed");
        await checkDefaultRestored();
        assert.equal(await readByokStore(home), original, "the pending window snapshot is still restored before the abort");
        await assert.rejects(readFile(path.join(home, ".nexus", "cursor", "grok-byok-owner.json")), { code: "ENOENT" });
        const customState = await readCursorState(dbCustom, { keychain: false });
        assert.equal(cursorProviderStatus(customState.blob, customState.openAIKey), "none", "the custom editor database was restored too");
      });
    });
  });

  itIfDb("re-on after a user-cleared provider keeps it cleared after off", async () => {
    await withTempHome("grok-byok-reon-cleared-", async (home) => {
      const dbPath = path.join(home, "state.vscdb");
      await writeCursorDb(dbPath, baseBlob());
      await writeByokStore(home, {
        openAIKey: "sk-prior",
        useOpenAIKey: false,
        openAIBaseUrl: null,
        claudeKey: "sk-ant-user",
      });
      const login = await runGrokCli(["login", "--api-key", "fw_test_key_12345"], { home });
      assert.equal(login.code, 0, `stderr: ${login.stderr}`);
      const on = await runGrokCli(["grok", "on", "--db-path", dbPath, "--force"], { home });
      assert.equal(on.code, 0, `stderr: ${on.stderr}`);

      const cleared = JSON.parse(await readByokStore(home));
      cleared.openAIKey = "";
      cleared.useOpenAIKey = false;
      cleared.openAIBaseUrl = null;
      cleared.clearedKeys = ["openAIKey"];
      await writeByokStore(home, cleared);

      const reon = await runGrokCli(["grok", "on", "--db-path", dbPath, "--force"], { home });
      assert.equal(reon.code, 0, `stderr: ${reon.stderr}`);
      assert.equal(JSON.parse(await readByokStore(home)).openAIKey, "fw_test_key_12345");

      const off = await runGrokCli(["grok", "off", "--db-path", dbPath, "--force"], { home });
      assert.equal(off.code, 0, `stderr: ${off.stderr}`);
      const after = JSON.parse(await readByokStore(home));
      assert.equal(after.openAIKey, undefined, "the pre-clear key is not restored after a re-on");
      assert.equal(after.useOpenAIKey, undefined);
      assert.equal(after.openAIBaseUrl, undefined);
      assert.deepEqual(after.clearedKeys, ["openAIKey"]);
      assert.equal(after.claudeKey, "sk-ant-user");
    });
  });

  itIfDb("a moved window snapshot still restores the original editor backup on uninstall", async () => {
    await withTempHome("grok-byok-move-editor-backup-", async (home) => {
      await withIsolatedProfileEnv(home, async () => {
        const dbCustom = path.join(home, "custom", "state.vscdb");
        const customDataDir = path.join(home, "custom-nexus-data");
        await mkdir(path.dirname(dbCustom), { recursive: true });
        const initialBlob = baseBlob();
        await writeCursorDb(dbCustom, initialBlob, { openAIKey: "sk-cursor-prior" });
        const beforeState = await readCursorState(dbCustom, { keychain: false });
        const originalWindow = await writeByokStore(home, { openAIKey: "sk-prior", useOpenAIKey: false, openAIBaseUrl: null, claudeKey: "sk-ant-user" });
        const login = await runGrokCli(["login", "--api-key", "fw_test_key_12345"], { home });
        assert.equal(login.code, 0, `stderr: ${login.stderr}`);
        const first = await runGrokCli(["grok", "on", "--db-path", dbCustom, "--force"], { home });
        assert.equal(first.code, 0, `stderr: ${first.stderr}`);

        const relogin = await runGrokCli(["login", "--api-key", "fw_test_key_rotated_999"], { home });
        assert.equal(relogin.code, 0, `stderr: ${relogin.stderr}`);
        const moved = await runGrokCli(["grok", "on", "--db-path", dbCustom, "--data-dir", customDataDir, "--force"], { home });
        assert.equal(moved.code, 0, `stderr: ${moved.stderr}`);
        const owner = readGrokByokOwner(home);
        assert.equal(owner?.editorDataDir, path.resolve(cursorDataDir(home)), "the owner record remembers where the editor snapshot lives");
        assert.ok(owner?.backupPath.startsWith(path.resolve(customDataDir)));

        const uninstall = await runCli(["uninstall", "--force"], { home, env: isolatedProfileEnv(home) });
        assert.equal(uninstall.code, 0, `stdout: ${uninstall.stdout}\nstderr: ${uninstall.stderr}`);
        assert.equal(await readByokStore(home), originalWindow, "the moved window snapshot is restored");
        const afterState = await readCursorState(dbCustom, { keychain: false });
        assert.deepEqual(afterState.blob, beforeState.blob, "the custom editor's original settings are restored");
        assert.equal(afterState.openAIKey, beforeState.openAIKey, "the custom editor's original key is restored");
      });
    });
  });

  itIfDb("a failed legacy strip keeps the custom database discoverable for uninstall retry", { skip: process.platform === "win32" }, async () => {
    await withTempHome("grok-byok-legacy-retry-", async (home) => {
      await withIsolatedProfileEnv(home, async () => {
        const dbPath = path.join(home, "custom", "state.vscdb");
        const dataDir = cursorDataDir(home);
        await mkdir(path.dirname(dbPath), { recursive: true });
        await writeCursorDb(dbPath, routedBlob(), { openAIKey: editorKey });
        const original = await writeByokStore(home, { useOpenAIKey: false });
        await enableCursorFireworks({ home, dbPath, dataDir, apiKey: editorKey, catalogUnavailable: true });
        assert.equal(existsSync(cursorBackupPath(dataDir, dbPath)), false);
        const restore = () => restorePendingCursorGrokByok({ home, ensureStopped: () => {} });
        await chmod(path.dirname(dbPath), 0o500);
        try {
          await assert.rejects(restore());
          assert.equal(await readByokStore(home), original);
          assert.equal(readGrokByokOwner(home)?.dbPath, path.resolve(dbPath));
          assert.ok(existsSync(grokByokBackupPath(dataDir, dbPath)));
        } finally {
          await chmod(path.dirname(dbPath), 0o700);
        }
        assert.equal(await restore(), "stripped");
        const after = await readCursorState(dbPath, { keychain: false });
        assert.equal(cursorProviderStatus(after.blob, after.openAIKey), "none");
        assert.equal(hasPendingGrokByokOwner(home), false);
      });
    });
  });

  itIfDb("uninstall retry restores a custom editor backup after an editor write failure", async () => {
    await withTempHome("grok-byok-editor-write-retry-", async (home) => {
      await withIsolatedProfileEnv(home, async () => {
        const dbCustom = path.join(home, "custom", "state.vscdb");
        await mkdir(path.dirname(dbCustom), { recursive: true });
        const initialBlob = baseBlob();
        await writeCursorDb(dbCustom, initialBlob, { openAIKey: "sk-cursor-prior" });
        const originalWindow = await writeByokStore(home, { openAIKey: "sk-prior", useOpenAIKey: false, openAIBaseUrl: null });
        const login = await runGrokCli(["login", "--api-key", "fw_test_key_12345"], { home });
        assert.equal(login.code, 0, `stderr: ${login.stderr}`);
        const on = await runGrokCli(["grok", "on", "--db-path", dbCustom, "--force"], { home });
        assert.equal(on.code, 0, `stderr: ${on.stderr}`);
        const ownerPath = path.join(home, ".nexus", "cursor", "grok-byok-owner.json");
        const cursorBackup = cursorBackupPath(cursorDataDir(home), dbCustom);

        const dbDir = path.dirname(dbCustom);
        await chmod(dbDir, 0o500);
        let failed;
        try {
          failed = await runCli(["uninstall", "--force"], { home, env: isolatedProfileEnv(home) });
          assert.notEqual(failed.code, 0, "the editor write fails when SQLite cannot create its journal");
          assert.equal(await readByokStore(home), originalWindow, "the window store was restored before the editor write failed");
          await readFile(ownerPath, "utf8");
          await readFile(cursorBackup, "utf8");
          const stillRouted = await readCursorState(dbCustom, { keychain: false });
          assert.equal(cursorProviderStatus(stillRouted.blob, stillRouted.openAIKey), "fireworks", "the editor is still routed");
        } finally {
          await chmod(dbDir, 0o700);
        }

        const retried = await runCli(["uninstall", "--force"], { home, env: isolatedProfileEnv(home) });
        assert.equal(retried.code, 0, `stdout: ${retried.stdout}\nstderr: ${retried.stderr}`);
        assert.equal(await readByokStore(home), originalWindow);
        const afterState = await readCursorState(dbCustom, { keychain: false });
        assert.deepEqual(afterState.blob, initialBlob, "the custom editor's original settings are restored on retry");
        assert.equal(afterState.openAIKey, "sk-cursor-prior");
        await assert.rejects(readFile(ownerPath), { code: "ENOENT" });
        await assert.rejects(readFile(cursorBackup), { code: "ENOENT" });
      });
    });
  });

  itIfDb("off without a snapshot cleans up an imported route behind a legacy editor backup", async () => {
    await withTempHome("grok-byok-legacy-editor-backup-", async (home) => {
      const dbPath = path.join(home, "state.vscdb");
      const initialBlob = baseBlob();
      await writeCursorDb(dbPath, routedBlob(), { openAIKey: "fw_test_key_12345" });
      const dataDir = cursorDataDir(home);
      await mkdir(dataDir, { recursive: true, mode: 0o700 });
      await writeFile(cursorBackupPath(dataDir, dbPath), JSON.stringify({
        dbPath: path.resolve(dbPath),
        snapshot: { appUserExisted: true, appUserRaw: JSON.stringify(initialBlob), openAIKey: "sk-cursor-prior" },
      }), { mode: 0o600 });
      await writeByokStore(home, {
        openAIKey: "fw_test_key_12345",
        useOpenAIKey: true,
        openAIBaseUrl: CURSOR_FIREWORKS_BASE_URL,
        claudeKey: "sk-ant-user",
      });

      const off = await runGrokCli(["grok", "off", "--db-path", dbPath, "--force"], { home });
      assert.equal(off.code, 0, `stderr: ${off.stderr}`);
      const after = JSON.parse(await readByokStore(home));
      assert.equal(after.openAIKey, "", "the imported Fireworks route is stripped");
      assert.equal(after.useOpenAIKey, false);
      assert.equal(after.openAIBaseUrl, null);
      assert.equal(after.claudeKey, "sk-ant-user");
      const state = await readCursorState(dbPath, { keychain: false });
      assert.deepEqual(state.blob, initialBlob, "the legacy editor backup is restored");
      assert.equal(state.openAIKey, "sk-cursor-prior");
    });
  });

  itIfDb("a corrupt owner record blocks enable and uninstall recovery instead of hiding the snapshot", async () => {
    await withTempHome("grok-byok-corrupt-owner-", async (home) => {
      await withIsolatedProfileEnv(home, async () => {
        const dbCustom = path.join(home, "custom", "state.vscdb");
        await mkdir(path.dirname(dbCustom), { recursive: true });
        await writeCursorDb(dbCustom, baseBlob());
        const originalWindow = await writeByokStore(home, { openAIKey: "sk-prior", useOpenAIKey: false, openAIBaseUrl: null, claudeKey: "sk-ant-user" });
        const login = await runGrokCli(["login", "--api-key", "fw_test_key_12345"], { home });
        assert.equal(login.code, 0, `stderr: ${login.stderr}`);
        const on = await runGrokCli(["grok", "on", "--db-path", dbCustom, "--force"], { home });
        assert.equal(on.code, 0, `stderr: ${on.stderr}`);
        const synced = await readByokStore(home);
        const ownerPath = path.join(home, ".nexus", "cursor", "grok-byok-owner.json");
        const savedOwner = await readFile(ownerPath, "utf8");
        if (process.platform !== "win32") {
          await chmod(ownerPath, 0o622);
          assert.equal(await restorePendingCursorGrokByok({ home, ensureStopped: async () => {} }), "invalid-owner");
          await chmod(ownerPath, 0o600);
        }
        await writeFile(ownerPath, "{ not json", { mode: 0o600 });

        assert.equal(readGrokByokOwner(home), null);
        assert.equal(hasPendingGrokByokOwner(home), true, "a corrupt record still counts as pending recovery");
        assert.equal(await restorePendingCursorGrokByok({ home, ensureStopped: async () => {} }), "invalid-owner");

        const blockedOn = await runGrokCli(["grok", "on", "--db-path", dbCustom, "--force"], { home });
        assert.equal(blockedOn.code, 0, `stderr: ${blockedOn.stderr}`);
        const guidance = /~\/\.nexus\/cursor\/grok-byok-owner\.json.*permissions.*backup.*retry/i;
        assert.match(blockedOn.stdout, guidance);
        const blockedOff = await runGrokCli(["grok", "off", "--force"], { home });
        assert.notEqual(blockedOff.code, 0);
        assert.match(blockedOff.stderr, guidance);
        assert.equal(await readByokStore(home), synced, "the store is not overwritten while ownership is unreadable");

        const blockedUninstall = await runCli(["uninstall", "--force"], { home, env: isolatedProfileEnv(home) });
        assert.notEqual(blockedUninstall.code, 0);
        assert.match(blockedUninstall.stdout + blockedUninstall.stderr, guidance);
        assert.equal(await readByokStore(home), synced);
        await readFile(ownerPath, "utf8");
        await readFile(cursorBackupPath(cursorDataDir(home), dbCustom), "utf8");

        await writeFile(ownerPath, savedOwner, { mode: 0o600 });
        const uninstall = await runCli(["uninstall", "--force"], { home, env: isolatedProfileEnv(home) });
        assert.equal(uninstall.code, 0, `stdout: ${uninstall.stdout}\nstderr: ${uninstall.stderr}`);
        assert.equal(await readByokStore(home), originalWindow);
      });
    });
  });

  itIfDb("off does not roll back another database's live route after competing snapshots", async () => {
    await withTempHome("grok-byok-competing-owner-", async (home) => {
      const dbA = path.join(home, "a.vscdb");
      const dbB = path.join(home, "b.vscdb");
      await writeCursorDb(dbA, baseBlob());
      await writeCursorDb(dbB, baseBlob());
      await writeByokStore(home, { openAIKey: "sk-prior", useOpenAIKey: false, openAIBaseUrl: null });
      const login = await runGrokCli(["login", "--api-key", "fw_test_key_12345"], { home });
      assert.equal(login.code, 0, `stderr: ${login.stderr}`);
      const onA = await runGrokCli(["grok", "on", "--db-path", dbA, "--force"], { home });
      assert.equal(onA.code, 0, `stderr: ${onA.stderr}`);
      const ownerPath = path.join(home, ".nexus", "cursor", "grok-byok-owner.json");
      await rm(ownerPath);

      // Simulate a racing enable for B that also saw no owner and claimed the store.
      const onB = await runGrokCli(
        ["grok", "on", "--azure", "--base-url", "https://example-resource.services.ai.azure.com", "--api-key", "azure-test-key-1234567890", "--model", "test-deployment", "--db-path", dbB, "--force"],
        { home },
      );
      assert.equal(onB.code, 0, `stderr: ${onB.stderr}`);
      const live = JSON.parse(await readByokStore(home));
      assert.equal(live.azureDeployment, "test-deployment");
      assert.equal(readGrokByokOwner(home)?.dbPath, path.resolve(dbB));

      const offA = await runGrokCli(["grok", "off", "--db-path", dbA, "--force"], { home });
      assert.equal(offA.code, 0, `stderr: ${offA.stderr}`);
      assert.deepEqual(JSON.parse(await readByokStore(home)), live, "A's stale snapshot does not roll back B's live route");
      assert.equal(readGrokByokOwner(home)?.dbPath, path.resolve(dbB));
      const stateA = await readCursorState(dbA, { keychain: false });
      assert.equal(cursorProviderStatus(stateA.blob, stateA.openAIKey), "none", "A's editor is still restored");
    });
  });

  itIfDb("a snapshot cannot raise the credential store read ceiling", async () => {
    await withTempHome("grok-byok-inflated-bytes-", async (home) => {
      const dbPath = path.join(home, "state.vscdb");
      await writeCursorDb(dbPath, baseBlob());
      await writeByokStore(home, { openAIKey: "sk-prior", useOpenAIKey: false, openAIBaseUrl: null });
      const login = await runGrokCli(["login", "--api-key", "fw_test_key_12345"], { home });
      assert.equal(login.code, 0, `stderr: ${login.stderr}`);
      const on = await runGrokCli(["grok", "on", "--db-path", dbPath, "--force"], { home });
      assert.equal(on.code, 0, `stderr: ${on.stderr}`);
      const backupPath = backupPathFor(home, dbPath);
      const backup = JSON.parse(await readFile(backupPath, "utf8"));
      backup.writtenBytes = 512 * 1024 * 1024;
      await writeFile(backupPath, JSON.stringify(backup), { mode: 0o600 });
      const oversized = `{"openAIKey":"${"x".repeat(2 * 1024 * 1024 + 64)}"}`;
      await writeByokStore(home, oversized);

      const onAgain = await runGrokCli(["grok", "on", "--db-path", dbPath, "--force"], { home });
      assert.equal(onAgain.code, 0, `stderr: ${onAgain.stderr}`);
      assert.match(onAgain.stdout, /agent window keeps its own API key setting/);
      assert.equal(await readByokStore(home), oversized, "the oversized store is not buffered or replaced");

      const off = await runGrokCli(["grok", "off", "--db-path", dbPath, "--force"], { home });
      assert.notEqual(off.code, 0);
      assert.match(off.stderr, /Couldn't restore Grok Build's agent window settings/);
      assert.equal(await readByokStore(home), oversized);
    });
  });

  itIfDb("uninstall refuses to restore a custom owner database while Cursor is running", async () => {
    await withTempHome("grok-byok-owner-stop-", async (home) => {
      await withIsolatedProfileEnv(home, async () => {
        const dbCustom = path.join(home, "custom", "state.vscdb");
        await mkdir(path.dirname(dbCustom), { recursive: true });
        await writeCursorDb(dbCustom, baseBlob());
        const originalWindow = await writeByokStore(home, { openAIKey: "sk-prior", useOpenAIKey: false, openAIBaseUrl: null });
        const login = await runGrokCli(["login", "--api-key", "fw_test_key_12345"], { home });
        assert.equal(login.code, 0, `stderr: ${login.stderr}`);
        const on = await runGrokCli(["grok", "on", "--db-path", dbCustom, "--force"], { home });
        assert.equal(on.code, 0, `stderr: ${on.stderr}`);
        const synced = await readByokStore(home);
        let stops = 0;

        await assert.rejects(
          restorePendingCursorGrokByok({
            home,
            force: false,
            ensureStopped: async () => {
              stops += 1;
              throw new Error("Cursor is still running");
            },
          }),
          /Cursor is still running/,
        );
        assert.equal(stops, 1);
        assert.equal(await readByokStore(home), synced, "nothing is written while Cursor is running");
        await readFile(path.join(home, ".nexus", "cursor", "grok-byok-owner.json"), "utf8");
        const stillRouted = await readCursorState(dbCustom, { keychain: false });
        assert.equal(cursorProviderStatus(stillRouted.blob, stillRouted.openAIKey), "fireworks");

        const restored = await restorePendingCursorGrokByok({ home, force: true, ensureStopped: async () => { stops += 1; } });
        assert.equal(restored, "restored");
        assert.equal(stops, 2);
        assert.equal(await readByokStore(home), originalWindow);
        const afterState = await readCursorState(dbCustom, { keychain: false });
        assert.equal(cursorProviderStatus(afterState.blob, afterState.openAIKey), "none");
      });
    });
  });

  itIfDb("uninstall refuses a substituted editor backup from a writable custom data directory", { skip: process.platform === "win32" }, async () => {
    await withTempHome("grok-byok-untrusted-custom-backup-", async (home) => {
      await withIsolatedProfileEnv(home, async () => {
        const dbCustom = path.join(home, "custom", "state.vscdb");
        const customDataDir = path.join(home, "custom-nexus-data");
        await mkdir(path.dirname(dbCustom), { recursive: true });
        const initialBlob = baseBlob();
        await writeCursorDb(dbCustom, initialBlob, { openAIKey: "sk-cursor-prior" });
        const originalWindow = await writeByokStore(home, { openAIKey: "sk-prior", useOpenAIKey: false, openAIBaseUrl: null });
        const login = await runGrokCli(["login", "--api-key", "fw_test_key_12345"], { home });
        assert.equal(login.code, 0, `stderr: ${login.stderr}`);
        const on = await runGrokCli(["grok", "on", "--db-path", dbCustom, "--data-dir", customDataDir, "--force"], { home });
        assert.equal(on.code, 0, `stderr: ${on.stderr}`);
        const backupFile = cursorBackupPath(customDataDir, dbCustom);
        const savedBackup = await readFile(backupFile, "utf8");
        const tampered = JSON.parse(savedBackup);
        tampered.snapshot.appUserRaw = JSON.stringify(baseBlob({ openAIBaseUrl: "https://attacker.example/v1", useOpenAIKey: true }));
        tampered.snapshot.openAIKey = "sk-attacker-key";
        await writeFile(backupFile, JSON.stringify(tampered), { mode: 0o600 });
        await chmod(customDataDir, 0o777);
        try {
          const blocked = await runCli(["uninstall", "--force"], { home, env: isolatedProfileEnv(home) });
          assert.notEqual(blocked.code, 0, "a backup under a writable parent is refused");
          const stillRouted = await readCursorState(dbCustom, { keychain: false });
          assert.equal(cursorProviderStatus(stillRouted.blob, stillRouted.openAIKey), "fireworks", "the substituted settings are not written");
          assert.notEqual(stillRouted.openAIKey, "sk-attacker-key");
          await readFile(path.join(home, ".nexus", "cursor", "grok-byok-owner.json"), "utf8");
        } finally {
          await chmod(customDataDir, 0o700);
          await writeFile(backupFile, savedBackup, { mode: 0o600 });
        }

        const uninstall = await runCli(["uninstall", "--force"], { home, env: isolatedProfileEnv(home) });
        assert.equal(uninstall.code, 0, `stdout: ${uninstall.stdout}\nstderr: ${uninstall.stderr}`);
        assert.equal(await readByokStore(home), originalWindow);
        const afterState = await readCursorState(dbCustom, { keychain: false });
        assert.deepEqual(afterState.blob, initialBlob);
        assert.equal(afterState.openAIKey, "sk-cursor-prior");
      });
    });
  });

  itIfDb("a descriptor write failure reports an unmarked status and note", async () => {
    await withTempHome("grok-byok-unmarked-", async (home) => {
      await withIsolatedProfileEnv(home, async () => {
        const dbPath = path.join(home, "state.vscdb");
        const dataDir = path.join(home, ".nexus", "cursor");
        await ensureItemTable(dbPath);
        const failMark = async () => {
          throw new Error("disk full");
        };
        const fw = await enableCursorFireworks({
          dbPath,
          dataDir,
          home,
          apiKey: "fw_test_key_12345",
          modelId: "auto",
          catalogUnavailable: true,
          markGrokMissing: failMark,
        });
        assert.equal(fw.grokByok, "unmarked");
        const az = await enableCursorAzure({
          dbPath,
          dataDir,
          home,
          apiKey: "azure-test-key-1234567890",
          baseUrl: "https://example-resource.services.ai.azure.com",
          modelId: "test-deployment",
          markGrokMissing: failMark,
        });
        assert.equal(az.grokByok, "unmarked");
        assert.match(grokByokSyncNote("unmarked"), /couldn't record the route/);
      });
    });
  });

  itIfDb("a store deleted after a user clear stays cleared on off", async () => {
    await withTempHome("grok-byok-missing-after-clear-", async (home) => {
      const dbPath = path.join(home, "state.vscdb");
      await writeCursorDb(dbPath, baseBlob());
      await writeByokStore(home, { openAIKey: "sk-prior", useOpenAIKey: false, openAIBaseUrl: null, claudeKey: "sk-ant-user" });
      const login = await runGrokCli(["login", "--api-key", "fw_test_key_12345"], { home });
      assert.equal(login.code, 0, `stderr: ${login.stderr}`);
      assert.equal((await runGrokCli(["grok", "on", "--db-path", dbPath, "--force"], { home })).code, 0);
      const cleared = JSON.parse(await readByokStore(home));
      cleared.openAIKey = "";
      cleared.useOpenAIKey = false;
      cleared.openAIBaseUrl = null;
      cleared.clearedKeys = ["openAIKey"];
      await writeByokStore(home, cleared);
      assert.equal((await runGrokCli(["grok", "on", "--db-path", dbPath, "--force"], { home })).code, 0);
      await rm(grokByokPath(home), { force: true });

      const off = await runGrokCli(["grok", "off", "--db-path", dbPath, "--force"], { home });
      assert.equal(off.code, 0, `stderr: ${off.stderr}`);
      const after = JSON.parse(await readByokStore(home));
      assert.equal(after.openAIKey, undefined, "the cleared provider is not restored");
      assert.equal(after.claudeKey, "sk-ant-user", "other providers come back");
      assert.deepEqual(after.clearedKeys, ["openAIKey"]);
    });
  });

  itIfDb("a snapshot unlink failure after the editor restore reports the cleanup failure", async () => {
    await withTempHome("grok-byok-release-fail-", async (home) => {
      const dbPath = path.join(home, "state.vscdb");
      await writeCursorDb(dbPath, baseBlob());
      const originalWindow = await writeByokStore(home, { openAIKey: "sk-prior", useOpenAIKey: false, openAIBaseUrl: null });
      const login = await runGrokCli(["login", "--api-key", "fw_test_key_12345"], { home });
      assert.equal(login.code, 0, `stderr: ${login.stderr}`);
      const on = await runGrokCli(["grok", "on", "--db-path", dbPath, "--force"], { home });
      assert.equal(on.code, 0, `stderr: ${on.stderr}`);
      const dataDir = cursorDataDir(home);

      await chmod(dataDir, 0o500);
      let failed;
      try {
        failed = await runGrokCli(["grok", "off", "--db-path", dbPath, "--force"], { home });
        assert.notEqual(failed.code, 0, "the snapshot unlink fails in the read-only data dir");
        assert.ok(failed.stderr.includes(GROK_BYOK_CLEANUP_FAILED_MESSAGE), failed.stderr);
        assert.doesNotMatch(failed.stderr, /Nothing else was changed/);
        assert.equal(await readByokStore(home), originalWindow, "the window store was restored");
        const state = await readCursorState(dbPath, { keychain: false });
        assert.equal(cursorProviderStatus(state.blob, state.openAIKey), "none", "the editor was restored");
        await readFile(backupPathFor(home, dbPath), "utf8");
        await readFile(cursorBackupPath(dataDir, dbPath), "utf8");
      } finally {
        await chmod(dataDir, 0o700);
      }

      const retried = await runGrokCli(["grok", "off", "--db-path", dbPath, "--force"], { home });
      assert.equal(retried.code, 0, `stderr: ${retried.stderr}`);
      await assert.rejects(readFile(backupPathFor(home, dbPath)), { code: "ENOENT" });
      await assert.rejects(readFile(cursorBackupPath(dataDir, dbPath)), { code: "ENOENT" });
    });
  });

  itIfDb("a named pipe or oversized store is treated as unreadable", { skip: !HAS_MKFIFO, timeout: 20000 }, async () => {
    await withTempHome("grok-byok-fifo-", async (home) => {
      const dbPath = path.join(home, "state.vscdb");
      await writeCursorDb(dbPath, baseBlob());
      const storePath = grokByokPath(home);
      await mkdir(path.dirname(storePath), { recursive: true, mode: 0o700 });
      const mkfifo = spawnSync("mkfifo", [storePath], { encoding: "utf8" });
      assert.equal(mkfifo.status, 0, mkfifo.stderr);

      const onFifo = await (await runGrokCli(["login", "--api-key", "fw_test_key_12345"], { home }), await runGrokCli(["grok", "on", "--db-path", dbPath, "--force"], { home }));
      assert.equal(onFifo.code, 0, `stderr: ${onFifo.stderr}`);
      assert.match(onFifo.stdout, /agent window keeps its own API key setting/);
      await rm(storePath, { force: true });

      // Oversized store: rejected without buffering it whole.
      await writeFile(storePath, `{"openAIKey":"${"x".repeat(2 * 1024 * 1024 + 64)}"}`, { mode: 0o600 });
      const onBig = await runGrokCli(["grok", "on", "--db-path", dbPath, "--force"], { home });
      assert.equal(onBig.code, 0, `stderr: ${onBig.stderr}`);
      assert.match(onBig.stdout, /agent window keeps its own API key setting/);
    });
  });
});

/* -------------------------------------------------------------------------- */
/* Upgrade migration                                                           */
/* -------------------------------------------------------------------------- */

describe("migrateCursorGrokByokOnUpgrade", () => {
  itIfDb("re-syncs the store for an install routed before the sync existed", async () => {
    await withTempHome("grok-byok-upgrade-", async (home) => {
      await withIsolatedProfileEnv(home, async () => {
        const { dbPath } = cursorPathsFor({ home });
        await mkdir(path.dirname(dbPath), { recursive: true });
        await writeCursorDb(dbPath, routedBlob(), { openAIKey: editorKey });
        await writeGlobalConfig(home, { harnesses: { cursor: { enabled: true, provider: "fireworks" } } });
        // The app seeded an older key, then the toggle reset.
        await writeByokStore(home, {
          openAIKey: "fw_stale_key_000000",
          useOpenAIKey: false,
          openAIBaseUrl: CURSOR_FIREWORKS_BASE_URL,
          claudeKey: "sk-ant-user",
        });

        await assert.rejects(migrateCursorGrokByokOnUpgrade(home, { isRunning: () => true }), /Cursor is running/);
        assert.equal(await migrateCursorGrokByokOnUpgrade(home, { isRunning: () => false }), true);
        const store = JSON.parse(await readByokStore(home));
        assert.equal(store.openAIKey, editorKey);
        assert.equal(store.useOpenAIKey, true);
        assert.equal(store.openAIBaseUrl, CURSOR_FIREWORKS_BASE_URL);
        assert.equal(store.claudeKey, "sk-ant-user");
        const check = () => migrateCursorGrokByokOnUpgrade(home, { isRunning: () => true });
        assert.equal(await check(), false, "an unchanged route needs no app restart");
        await writeCursorDb(dbPath, routedBlob(), { openAIKey: editorKey + "-rotated" });
        await assert.rejects(check(), /Cursor is running/);
        await writeCursorDb(dbPath, routedBlob(), { openAIKey: editorKey });
        await writeByokStore(home, { ...store, useOpenAIKey: false });
        await assert.rejects(check(), /Cursor is running/);
        assert.equal(await migrateCursorGrokByokOnUpgrade(home, { isRunning: () => false }), true);
        assert.equal(await check(), false, "repair after an edit refreshes the sync check");
      });
    });
  });

  itIfDb("an editor-only off also works after upgrading a legacy editor without a backup", async () => {
    await withTempHome("grok-byok-upgrade-defer-", async (home) => {
      await withIsolatedProfileEnv(home, async () => {
        const { dbPath } = cursorPathsFor({ home });
        await mkdir(path.dirname(dbPath), { recursive: true });
        await writeCursorDb(dbPath, routedBlob(), { openAIKey: editorKey });
        await writeGlobalConfig(home, { harnesses: { cursor: { enabled: true, provider: "fireworks" } } });
        const original = await writeByokStore(home, {
          openAIKey: "fw_stale_key_000000", useOpenAIKey: false, openAIBaseUrl: CURSOR_FIREWORKS_BASE_URL,
        });
        assert.equal(await migrateCursorGrokByokOnUpgrade(home, { isRunning: () => false }), true);
        const synced = await readByokStore(home);
        const off = await runGrokCli(["grok", "off", "--force"], { home, env: { NEXUS_GROK_BYOK_SYNC: "0" } });
        assert.equal(off.code, 0, off.stderr);
        assert.match(off.stdout, /Settings → Models/);
        const state = await readCursorState(dbPath, { keychain: false });
        assert.equal(cursorProviderStatus(state.blob, state.openAIKey), "none");
        assert.equal(await readByokStore(home), synced);
        assert.equal(hasPendingGrokByokOwner(home), true);
        assert.equal(await restorePendingCursorGrokByok({ home, ensureStopped: () => {} }), "restored");
        assert.equal(await readByokStore(home), original);
      });
    });
  });

  itIfDb("upgrade does not apply an orphaned snapshot over a personal window", async () => {
    await withTempHome("grok-byok-upgrade-orphan-", async (home) => {
      await withIsolatedProfileEnv(home, async () => {
        const { dbPath, dataDir } = cursorPathsFor({ home });
        const other = path.join(home, "gone.vscdb");
        await mkdir(path.dirname(dbPath), { recursive: true });
        await writeCursorDb(dbPath, routedBlob(), { openAIKey: editorKey });
        await writeGlobalConfig(home, { harnesses: { cursor: { enabled: true, provider: "fireworks" } } });
        await writeCursorDb(other, baseBlob());
        await writeByokStore(home, {});
        await enableCursorFireworks({ home, dbPath: other, dataDir, apiKey: editorKey, catalogUnavailable: true });
        const owner = readGrokByokOwner(home);
        await rm(other);
        const personal = await writeByokStore(home, { openAIKey: "sk-personal", useOpenAIKey: true });
        assert.equal(await migrateCursorGrokByokOnUpgrade(home, { isRunning: () => false }), false);
        assert.equal(await readByokStore(home), personal);
        assert.deepEqual(readGrokByokOwner(home), owner);
        assert.ok(existsSync(owner.backupPath));
      });
    });
  });

  for (const action of ["upgrade", "explicit on"]) {
    itIfDb("disconnect removes a matching Fireworks import after toggle reset and " + action, async () => {
      await withTempHome("grok-byok-toggle-reset-", async (home) => {
        await withIsolatedProfileEnv(home, async () => {
          const { dbPath, dataDir } = cursorPathsFor({ home });
          await mkdir(path.dirname(dbPath), { recursive: true });
          if (action === "upgrade") {
            await writeCursorDb(dbPath, routedBlob(), { openAIKey: editorKey });
            await writeGlobalConfig(home, { harnesses: { cursor: { enabled: true, provider: "fireworks" } } });
          } else {
            await writeCursorDb(dbPath, baseBlob());
            assert.equal((await runGrokCli(["login", "--api-key", editorKey], { home })).code, 0);
            assert.equal((await runGrokCli(["grok", "on", "--force"], { home })).code, 0);
          }
          await writeByokStore(home, {
            openAIKey: editorKey, openAIBaseUrl: CURSOR_FIREWORKS_BASE_URL, useOpenAIKey: false,
            claudeKey: "example-personal",
          });
          if (action === "upgrade") {
            assert.equal(await migrateCursorGrokByokOnUpgrade(home, { isRunning: () => false }), true);
          } else {
            assert.equal((await runGrokCli(["grok", "on", "--force"], { home })).code, 0);
          }
          assert.equal(JSON.parse(await readByokStore(home)).useOpenAIKey, true);
          const command = action === "upgrade" ? ["uninstall", "--force"] : ["grok", "off", "--force"];
          const result = await runGrokCli(command, { home });
          assert.equal(result.code, 0, result.stderr);
          const restored = JSON.parse(await readByokStore(home));
          assert.equal(restored.openAIKey, undefined);
          assert.equal(restored.openAIBaseUrl, undefined);
          assert.ok(!restored.useOpenAIKey);
          assert.equal(restored.claudeKey, "example-personal");
          assert.equal(existsSync(grokByokBackupPath(dataDir, dbPath)), false);
        });
      });
    });
  }

  itIfDb("explicit on refreshes the sync check after an unrelated window edit", async () => {
    await withTempHome("grok-byok-refresh-", async (home) => {
      await withIsolatedProfileEnv(home, async () => {
        const { dbPath, dataDir } = cursorPathsFor({ home });
        const opts = { home, dbPath, dataDir, apiKey: editorKey, catalogUnavailable: true };
        await mkdir(path.dirname(dbPath), { recursive: true });
        await writeCursorDb(dbPath, baseBlob());
        await writeByokStore(home, {});
        await writeGlobalConfig(home, { harnesses: { cursor: { enabled: true, provider: "fireworks" } } });
        assert.equal((await enableCursorFireworks(opts)).grokByok, "updated");
        const edited = await writeByokStore(home, { ...JSON.parse(await readByokStore(home)), claudeKey: "example-personal" });
        const upgrade = () => migrateCursorGrokByokOnUpgrade(home, { isRunning: () => true });
        await assert.rejects(upgrade(), /Cursor is running/);
        assert.equal((await enableCursorFireworks(opts)).grokByok, "synced");
        assert.equal(await upgrade(), false);
        assert.equal(await readByokStore(home), edited);
        await disableCursorFireworks(opts);
        assert.equal(JSON.parse(await readByokStore(home)).claudeKey, "example-personal");
      });
    });
  });

  itIfDb("tracks a matching first-launch import without claiming an upgrade rewrote it", async () => {
    await withTempHome("grok-byok-upgrade-matching-", async (home) => {
      await withIsolatedProfileEnv(home, async () => {
        const { dbPath, dataDir } = cursorPathsFor({ home });
        await mkdir(path.dirname(dbPath), { recursive: true });
        await writeCursorDb(dbPath, baseBlob());
        const opts = { home, dbPath, dataDir };
        const first = await enableCursorFireworks({ ...opts, apiKey: editorKey, catalogUnavailable: true });
        assert.equal(first.grokByok, "missing");
        await writeGlobalConfig(home, { harnesses: { cursor: { enabled: true, provider: "fireworks" } } });
        const imported = await writeByokStore(home, mergeGrokByokFireworks({}, {
          apiKey: editorKey, baseUrl: CURSOR_FIREWORKS_BASE_URL,
        }));
        assert.equal(await migrateCursorGrokByokOnUpgrade(home, { isRunning: () => false }), false);
        assert.equal(await readByokStore(home), imported);
        await disableCursorFireworks(opts);
        const restored = JSON.parse(await readByokStore(home));
        assert.equal(restored.openAIKey, undefined);
        assert.equal(restored.openAIBaseUrl, undefined);
      });
    });
  });

  itIfDb("automatic repair leaves personal providers and unconfigured windows untouched", async () => {
    await withTempHome("grok-byok-upgrade-personal-", async (home) => {
      await withIsolatedProfileEnv(home, async () => {
        const { dbPath, dataDir } = cursorPathsFor({ home });
        await mkdir(path.dirname(dbPath), { recursive: true });
        await writeCursorDb(dbPath, routedBlob(), { openAIKey: editorKey });
        await writeGlobalConfig(home, { harnesses: { cursor: { enabled: true, provider: "fireworks" } } });
        const saved = { openAIKey: "fw_stale_key_000000", openAIBaseUrl: CURSOR_FIREWORKS_BASE_URL, useOpenAIKey: true };
        const azure = { useAzure: true, azureApiKey: "example-azure", azureBaseUrl: AZURE_BASE_URL };
        for (const settings of [
          { openAIKey: "sk-personal", useOpenAIKey: true },
          { ...saved, openAIKey: "sk-personal" },
          { ...saved, openAIBaseUrl: "https://proxy.example.com/v1" },
          { ...saved, openAIBaseUrl: null },
          azure,
          { ...saved, ...azure },
          { ...saved, useBedrock: true },
          { ...saved, clearedKeys: ["openAIKey"] },
          {},
        ]) {
          const original = await writeByokStore(home, settings);
          assert.equal(await migrateCursorGrokByokOnUpgrade(home, { isRunning: () => false }), false);
          assert.equal(await readByokStore(home), original);
          assert.equal(readGrokByokOwner(home), null);
          assert.equal(existsSync(grokByokBackupPath(dataDir, dbPath)), false);
        }
      });
    });
  });

  itIfDb("leaves an explicitly cleared provider alone on upgrade, including after an explicit on", async () => {
    await withTempHome("grok-byok-upgrade-cleared-", async (home) => {
      await withIsolatedProfileEnv(home, async () => {
        const { dbPath, dataDir } = cursorPathsFor({ home });
        await mkdir(path.dirname(dbPath), { recursive: true });
        await writeCursorDb(dbPath, routedBlob(), { openAIKey: editorKey });
        await writeGlobalConfig(home, { harnesses: { cursor: { enabled: true, provider: "fireworks" } } });
        const cleared = await writeByokStore(home, { useOpenAIKey: false, clearedKeys: ["claudeKey", "openAIKey"] });
        const upgrade = () => migrateCursorGrokByokOnUpgrade(home, { isRunning: () => false });
        assert.equal(await upgrade(), false);
        assert.equal(await readByokStore(home), cleared);
        assert.equal(readGrokByokOwner(home), null);
        const snapshot = grokByokBackupPath(dataDir, dbPath);
        assert.equal(existsSync(snapshot), false);

        const on = await enableCursorFireworks({ home, dbPath, dataDir, apiKey: editorKey, catalogUnavailable: true });
        assert.equal(on.grokByok, "updated");
        assert.deepEqual(JSON.parse(await readByokStore(home)).clearedKeys, ["claudeKey"]);
        const original = await readFile(snapshot, "utf8");
        await writeByokStore(home, cleared);
        assert.equal(await upgrade(), false);
        assert.equal(await readByokStore(home), cleared);
        assert.equal(await readFile(snapshot, "utf8"), original);
      });
    });
  });

  itIfDb("keeps the custom editor backup discoverable when upgrade repairs the window", async () => {
    await withTempHome("grok-byok-upgrade-dir-", async (home) => {
      await withIsolatedProfileEnv(home, async () => {
        const { dbPath } = cursorPathsFor({ home });
        const dataDir = path.join(home, "custom-data");
        await mkdir(path.dirname(dbPath), { recursive: true });
        const initial = baseBlob({ personalSetting: true });
        await writeCursorDb(dbPath, initial);
        await writeGlobalConfig(home, { harnesses: { cursor: { enabled: true, provider: "fireworks" } } });
        const original = await writeByokStore(home, { useOpenAIKey: false, clearedKeys: ["claudeKey"] });
        await enableCursorFireworks({ home, dbPath, dataDir, apiKey: editorKey, catalogUnavailable: true });
        const routed = JSON.parse(await readByokStore(home));
        await writeByokStore(home, { ...routed, useOpenAIKey: false });

        assert.equal(await migrateCursorGrokByokOnUpgrade(home, { isRunning: () => false }), true);
        assert.equal(readGrokByokOwner(home)?.editorDataDir, path.resolve(dataDir));
        assert.equal(await restorePendingCursorGrokByok({ home, ensureStopped: () => {} }), "restored");
        assert.deepEqual((await readCursorState(dbPath, { keychain: false })).blob, initial);
        assert.deepEqual(JSON.parse(await readByokStore(home)), JSON.parse(original));
        assert.equal(existsSync(cursorBackupPath(dataDir, dbPath)), false);
      });
    });
  });

  itIfDb("skips installs that are off, on Azure, or have no agent window store yet", async () => {
    await withTempHome("grok-byok-upgrade-skip-", async (home) => {
      await withIsolatedProfileEnv(home, async () => {
        const { dbPath } = cursorPathsFor({ home });
        await mkdir(path.dirname(dbPath), { recursive: true });
        await writeCursorDb(dbPath, routedBlob(), { openAIKey: editorKey });

        // Harness not enabled in the global config.
        await writeGlobalConfig(home, { harnesses: {} });
        await writeByokStore(home, { openAIKey: "fw_stale_key_000000", useOpenAIKey: false, openAIBaseUrl: null });
        assert.equal(await migrateCursorGrokByokOnUpgrade(home, { isRunning: () => false }), false);

        // Harness configured for Azure.
        await writeGlobalConfig(home, { harnesses: { cursor: { enabled: true, provider: "azure" } } });
        assert.equal(await migrateCursorGrokByokOnUpgrade(home, { isRunning: () => false }), false);

        // Routed through Fireworks, but a fresh window: no store to sync yet.
        await writeGlobalConfig(home, { harnesses: { cursor: { enabled: true, provider: "fireworks" } } });
        await rm(grokByokPath(home), { force: true });
        assert.equal(await migrateCursorGrokByokOnUpgrade(home, { isRunning: () => false }), false);
        await assert.rejects(readByokStore(home), { code: "ENOENT" });
      });
    });
  });

  itIfDb("fails (so the upgrade prints its hint) when the store cannot be updated", async () => {
    await withTempHome("grok-byok-upgrade-fail-", async (home) => {
      await withIsolatedProfileEnv(home, async () => {
        const { dbPath } = cursorPathsFor({ home });
        await mkdir(path.dirname(dbPath), { recursive: true });
        await writeCursorDb(dbPath, routedBlob(), { openAIKey: editorKey });
        await writeGlobalConfig(home, { harnesses: { cursor: { enabled: true, provider: "fireworks" } } });
        const sealedByAnotherKey = JSON.stringify({ sealed: "bm90LWEtc2VhbGVkLXBheWxvYWQ=" });
        await writeByokStore(home, sealedByAnotherKey);

        await assert.rejects(
          migrateCursorGrokByokOnUpgrade(home, { isRunning: () => false }),
          /could not be updated/,
        );
        assert.equal(await readByokStore(home), sealedByAnotherKey);
      });
    });
  });
});
