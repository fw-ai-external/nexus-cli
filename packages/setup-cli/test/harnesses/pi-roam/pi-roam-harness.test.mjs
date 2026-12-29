import { chmod, link, lstat, mkdir, readFile, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  disablePiRoamFireworks,
  enablePiRoamFireworks,
  inspectPiRoamBackup,
  parsePiRoamModels,
  piRoamBackupPath,
  piRoamDataDir,
  piRoamEntryKeyCommand,
  piRoamHasBackup,
  piRoamHoldsKey,
  piRoamHoldsNoKeyCopy,
  piRoamModelsPath,
  piRoamNexusEntry,
  readPiRoamModelsIfExists,
  reapplyPiRoamKeyCommandOnUpgrade,
  refreshPiRoamGatewayKey,
  repointPiRoamKeyCommand,
  retirePiRoamBackup,
} from "../../../lib/harnesses/pi-roam/core.mjs";
import { FIREWORKS_API_KEY_ENV_REF, readGlobalConfig, writeGlobalConfig } from "../../../lib/config/global-config.mjs";
import { bakedKeyCopiesNote } from "../../../lib/cli/commands/login.mjs";
import { HARNESS } from "../../../lib/harness/id.mjs";
import { shellQuote } from "../../../lib/harness/context.mjs";
import { connectedConfigFiles, syncBakedKeys, syncBakedKeysAfterStore } from "../../../lib/keys/sync.mjs";
import { hermesDataDir } from "../../../lib/harnesses/hermes/core.mjs";
import { claudeKeyHelperCommand, claudeKeyHelperParts, claudeKeyHelperProblem } from "../../../lib/harnesses/claude/key-helper.mjs";
import { keyExportArgv } from "../../../lib/cli/path.mjs";
import { LEGACY_NODE_FINDER_STRICT_ONE_LINE_SCRIPT, NODE_FINDER_STRICT_ONE_LINE_SCRIPT, NODE_FINDER_STRICT_SCRIPT } from "../../../lib/system/node-finder.mjs";
import {
  PI_ROAM_KEY_COMMAND_FAILURE,
  PI_ROAM_KEY_COMMAND_MOVED_NOTE,
  PI_ROAM_KEY_COMMAND_NO_STORED_KEY,
  PI_ROAM_KEY_HELPER_ENV,
  isNexusPiRoamKeyCommand,
  nexusPiRoamKeyCommand,
  piRoamApiKeyFromCommand,
  piRoamKeyCommandProblem,
  piRoamKeyCommandReadsHome,
  piRoamKeyCommandTargetHome,
  planPiRoamKeyCommand,
} from "../../../lib/harnesses/pi-roam/key-helper.mjs";
import { PI_ROAM_API, PI_ROAM_PROVIDER_ID } from "../../../lib/harnesses/pi-roam/constants.mjs";
import { itIfPosix, itIfSymlinks, runFireconnect, withTempHome, withTempHomeEnv } from "../../helpers.mjs";

const KEY = "fw_test_key_12345";
const TELEMETRY = { "X-Title": "Pi Roam", "HTTP-Referer": "nexus/v0.12.11" };
const ORIGINAL = [
  "{",
  "  // my local models",
  '  "providers": {',
  '    "ollama": { "baseUrl": "http://localhost:11434/v1", "api": "openai-completions", "apiKey": "ollama", "models": [{ "id": "qwen" }], },',
  "  },",
  "}",
  "",
].join("\n");
const CATALOG = [
  "auto",
  "accounts/fireworks/models/example-model-a",
  "accounts/fireworks/models/example-model-b",
];

function pathsIn(home) {
  // The CLI child gets XDG_CONFIG_HOME=<home>/.config; never the runner's own.
  return { modelsPath: piRoamModelsPath(home, "", { env: {} }), dataDir: piRoamDataDir(home) };
}

async function seed(home, raw = ORIGINAL) {
  const paths = pathsIn(home);
  await mkdir(path.dirname(paths.modelsPath), { recursive: true });
  if (raw !== null) {
    await writeFile(paths.modelsPath, raw);
    await chmod(paths.modelsPath, 0o644);
  }
  return paths;
}

async function readModels(modelsPath) {
  return parsePiRoamModels(await readFile(modelsPath, "utf8"));
}

function on(paths, extra = {}) {
  return enablePiRoamFireworks({
    ...paths,
    effectiveApiKey: KEY,
    headers: TELEMETRY,
    catalogModelIds: CATALOG,
    catalogAvailable: true,
    ...extra,
  });
}

describe("Pi Roam models.json", () => {
  it("adds a compatible-endpoint entry beside the user's providers and restores the file byte-for-byte", async () => {
    await withTempHomeEnv("pi-roam-roundtrip", async (home) => {
      const paths = await seed(home);
      const result = await on(paths);
      assert.equal(result.model, "auto");

      const models = await readModels(paths.modelsPath);
      assert.equal(models.providers.ollama.apiKey, "ollama");
      const entry = models.providers[PI_ROAM_PROVIDER_ID];
      assert.equal(entry.api, PI_ROAM_API);
      assert.equal(entry.baseUrl, "https://api.fireworks.ai/inference/v1");
      assert.equal(entry.apiKey, KEY);
      assert.deepEqual(entry.headers, TELEMETRY);
      assert.deepEqual(entry.models.map((row) => row.id), CATALOG);
      assert.equal(entry.models[0].name, "Nexus Auto");

      assert.equal(await disablePiRoamFireworks(paths), "restored");
      assert.equal(await readFile(paths.modelsPath, "utf8"), ORIGINAL);
    });
  });

  itIfPosix("keeps models.json owner-only while it can hold the key, and restores owner bits", async () => {
    await withTempHomeEnv("pi-roam-mode", async (home) => {
      const paths = await seed(home);
      await on(paths);
      assert.equal((await stat(paths.modelsPath)).mode & 0o777, 0o600);
      await disablePiRoamFireworks(paths);
      assert.equal((await stat(paths.modelsPath)).mode & 0o777, 0o600);
    });
  });

  it("writes the key command instead of the key when one is planned", async () => {
    await withTempHomeEnv("pi-roam-command", async (home) => {
      const paths = await seed(home);
      const command = "/usr/bin/env node /opt/nexus/bin/nexus-key-export.mjs --home /h key export --stored-only";
      const result = await on(paths, { keyCommand: command });
      assert.equal(result.apiKeyMode, "helper");
      const entry = piRoamNexusEntry(await readModels(paths.modelsPath));
      assert.equal(entry.apiKey, piRoamApiKeyFromCommand(command));
      assert.ok(!JSON.stringify(entry).includes(KEY));
    });
  });

  it("deletes a models.json that `on` created", async () => {
    await withTempHomeEnv("pi-roam-fresh", async (home) => {
      const paths = await seed(home, null);
      await on(paths);
      assert.ok(existsSync(paths.modelsPath));
      assert.equal(await disablePiRoamFireworks(paths), "restored");
      assert.ok(!existsSync(paths.modelsPath));
    });
  });

  it("after a hand edit, `off` removes only the Nexus entry and keeps the edit", async () => {
    await withTempHomeEnv("pi-roam-edited", async (home) => {
      const paths = await seed(home);
      await on(paths);
      const models = await readModels(paths.modelsPath);
      models.providers.vllm = { baseUrl: "http://localhost:8000/v1", api: "openai-completions", apiKey: "x" };
      await writeFile(paths.modelsPath, JSON.stringify(models));

      assert.equal(await disablePiRoamFireworks(paths), "stripped");
      const after = await readModels(paths.modelsPath);
      assert.deepEqual(Object.keys(after.providers).sort(), ["ollama", "vllm"]);
    });
  });

  it("a re-on keeps the model listed first; --model moves the selection to the top", async () => {
    await withTempHomeEnv("pi-roam-reon", async (home) => {
      const paths = await seed(home);
      await on(paths, { modelId: "example-model-b" });
      let ids = piRoamNexusEntry(await readModels(paths.modelsPath)).models.map((row) => row.id);
      assert.equal(ids[0], "accounts/fireworks/models/example-model-b");

      const again = await on(paths);
      assert.equal(again.model, "example-model-b");
      ids = piRoamNexusEntry(await readModels(paths.modelsPath)).models.map((row) => row.id);
      assert.equal(ids[0], "accounts/fireworks/models/example-model-b");
      assert.equal(new Set(ids).size, CATALOG.length);

      assert.equal(await disablePiRoamFireworks(paths), "restored");
      assert.equal(await readFile(paths.modelsPath, "utf8"), ORIGINAL);
    });
  });

  it("keeps fields and headers a user added to the Nexus entry, and replaces Nexus's own", async () => {
    await withTempHomeEnv("pi-roam-userfields", async (home) => {
      const paths = await seed(home);
      await on(paths);
      const models = await readModels(paths.modelsPath);
      const entry = models.providers[PI_ROAM_PROVIDER_ID];
      entry.modelOverrides = { auto: { contextWindow: 500000 } };
      entry.headers = { ...entry.headers, "X-Mine": "1" };
      await writeFile(paths.modelsPath, JSON.stringify(models));

      await on(paths, { headers: { "X-Title": "Pi Roam" } });
      const next = piRoamNexusEntry(await readModels(paths.modelsPath));
      assert.deepEqual(next.modelOverrides, { auto: { contextWindow: 500000 } });
      assert.deepEqual(next.headers, { "X-Mine": "1", "X-Title": "Pi Roam" });
    });
  });

  it("leaves an unparseable models.json alone", async () => {
    await withTempHomeEnv("pi-roam-bad-json", async (home) => {
      const paths = await seed(home, "{ not json");
      await assert.rejects(on(paths), /isn't valid JSON/);
      assert.equal(await readFile(paths.modelsPath, "utf8"), "{ not json");
    });
  });

  it("finds the default Pi's models.json where Roam's server keeps its config", () => {
    assert.equal(piRoamModelsPath("/h", "", { platform: "darwin", env: { XDG_CONFIG_HOME: "/x" } }), path.join("/h", ".config/pi/server/default/models.json"));
    assert.equal(piRoamModelsPath("/h", "", { platform: "linux", env: { XDG_CONFIG_HOME: "/x" }, realHome: "/h" }), path.join("/x", "pi/server/default/models.json"));
    assert.equal(piRoamModelsPath("/tmp/h", "", { platform: "linux", env: { XDG_CONFIG_HOME: "/x" }, realHome: "/h" }), path.join("/tmp/h", ".config/pi/server/default/models.json"));
    assert.equal(piRoamModelsPath("/h", "", { platform: "linux", env: { XDG_CONFIG_HOME: "rel" }, realHome: "/h" }), path.join("/h", ".config/pi/server/default/models.json"));
    assert.equal(piRoamModelsPath("/h", "/custom/models.json"), path.resolve("/custom/models.json"));
  });

  it("reads comments and trailing commas without touching string contents", () => {
    const models = parsePiRoamModels('{ "providers": { "a": { "name": "x,}// y", }, }, }');
    assert.equal(models.providers.a.name, "x,}// y");
  });

  it("key rotation rewrites a literal key and leaves a key command alone", async () => {
    await withTempHomeEnv("pi-roam-rotate", async (home) => {
      const paths = await seed(home);
      await on(paths);
      assert.equal(await refreshPiRoamGatewayKey({ ...paths, fireworksKey: "fw_new_key" }), true);
      assert.equal(piRoamNexusEntry(await readModels(paths.modelsPath)).apiKey, "fw_new_key");
      assert.equal(await piRoamHoldsKey(paths.modelsPath, "fw_new_key", { home }), true);
      // Nexus's own rewrite is no hand edit: `off` still restores exactly.
      assert.equal(await disablePiRoamFireworks(paths), "restored");
      assert.equal(await readFile(paths.modelsPath, "utf8"), ORIGINAL);

      const command = nexusPiRoamKeyCommand(home);
      await on(paths, { keyCommand: command });
      assert.equal(await refreshPiRoamGatewayKey({ ...paths, fireworksKey: "fw_newer_key" }), false);
    });
  });

  it("key rotation leaves a Pi Roam not routed through Nexus alone", async () => {
    await withTempHomeEnv("pi-roam-rotate-off", async (home) => {
      const paths = await seed(home);
      assert.equal(await refreshPiRoamGatewayKey({ ...paths, fireworksKey: "fw_new_key" }), false);
      assert.equal(await readFile(paths.modelsPath, "utf8"), ORIGINAL);
    });
  });

  it("key rotation never follows an entry re-pointed away from Fireworks", async () => {
    await withTempHomeEnv("pi-roam-rotate-elsewhere", async (home) => {
      const paths = await seed(home);
      await on(paths);
      const models = await readModels(paths.modelsPath);
      models.providers[PI_ROAM_PROVIDER_ID].baseUrl = "https://example.invalid/v1";
      await writeFile(paths.modelsPath, JSON.stringify(models));
      assert.equal(await refreshPiRoamGatewayKey({ ...paths, fireworksKey: "fw_new_key" }), false);
      assert.equal(piRoamNexusEntry(await readModels(paths.modelsPath)).apiKey, KEY);
    });
  });

  it("rotates a literal key through key sync and leaves a key command alone", async () => {
    await withTempHomeEnv("pi-roam-key-sync", async (home) => {
      await writeGlobalConfig(home, { harnesses: { [HARNESS.PI_ROAM]: { enabled: true, provider: "fireworks" } } });
      const paths = await seed(home);
      await on(paths);
      const notes = await syncBakedKeysAfterStore(home, "fw_synced_key");
      assert.ok(notes.some((note) => note.includes("Pi Roam")), notes.join("\n"));
      assert.equal(piRoamNexusEntry(await readModels(paths.modelsPath)).apiKey, "fw_synced_key");

      const command = nexusPiRoamKeyCommand(home);
      await on(paths, { keyCommand: command });
      await syncBakedKeysAfterStore(home, "fw_synced_again");
      assert.equal(piRoamNexusEntry(await readModels(paths.modelsPath)).apiKey, piRoamApiKeyFromCommand(command));
    });
  });

  it("key rotation and key sync leave a Fireworks entry this install never connected alone", async () => {
    await withTempHomeEnv("pi-roam-rotate-copied", async (home) => {
      await writeGlobalConfig(home, { harnesses: { [HARNESS.PI_ROAM]: { enabled: true, provider: "fireworks" } } });
      const paths = await seed(home);
      await on(paths);
      const copied = await readFile(paths.modelsPath, "utf8");
      // The same entry copied in from another machine, with no backup here.
      await rm(paths.dataDir, { recursive: true, force: true });
      assert.equal(await refreshPiRoamGatewayKey({ ...paths, fireworksKey: "fw_new_key" }), false);
      const { notes, unconfirmed } = await syncBakedKeys(home, "fw_synced_key");
      assert.ok(!notes.some((note) => note.includes("Updated Pi Roam")), notes.join("\n"));
      assert.equal(await readFile(paths.modelsPath, "utf8"), copied);
      // Still sending the old key, so the rotation must not revoke it.
      assert.deepEqual(unconfirmed.filter(({ label }) => label === "Pi Roam"), [{ label: "Pi Roam", hint: "nexus pi-roam on" }]);
    });
  });

  it("key sync tells no one to restart Pi Roam, which reads the file live", async () => {
    await withTempHomeEnv("pi-roam-key-sync-live", async (home) => {
      await writeGlobalConfig(home, { harnesses: { [HARNESS.PI_ROAM]: { enabled: true, provider: "fireworks" } } });
      await on(await seed(home));
      const notes = await syncBakedKeysAfterStore(home, "fw_synced_key");
      const note = notes.find((line) => line.includes("Pi Roam"));
      assert.ok(note, notes.join("\n"));
      assert.doesNotMatch(note, /restart/);
    });
  });

  it("logout counts a literal key left on an entry re-pointed away from Fireworks", async () => {
    await withTempHomeEnv("pi-roam-logout-repointed", async (home) => {
      const paths = await seed(home);
      await on(paths);
      const models = await readModels(paths.modelsPath);
      models.providers[PI_ROAM_PROVIDER_ID].baseUrl = "https://example.invalid/v1";
      await writeFile(paths.modelsPath, JSON.stringify(models));
      assert.equal(await piRoamHoldsNoKeyCopy(paths.modelsPath), false);
      await on(paths, { keyCommand: nexusPiRoamKeyCommand(home) });
      assert.equal(await piRoamHoldsNoKeyCopy(paths.modelsPath), true);
    });
  });

  it("an unreadable default models.json blocks rotation only if Nexus connected Pi Roam", async () => {
    await withTempHomeEnv("pi-roam-rotate-unreadable", async (home) => {
      await seed(home, "{ not json");
      const unused = await syncBakedKeys(home, "fw_new_key");
      assert.deepEqual(unused.unconfirmed.filter(({ label }) => label === "Pi Roam"), []);
      await writeGlobalConfig(home, { harnesses: { [HARNESS.PI_ROAM]: { enabled: true, provider: "fireworks" } } });
      const enabled = await syncBakedKeys(home, "fw_newer_key");
      assert.equal(enabled.unconfirmed.filter(({ label }) => label === "Pi Roam").length, 1);
    });
  });

  it("logout's cleanup command for the default file needs no path flags, on Windows too", async () => {
    await withTempHomeEnv("pi-roam-logout-win", async (home) => {
      assert.equal(path.resolve(process.env.HOME), path.resolve(home));
      const harnesses = { [HARNESS.PI_ROAM]: { enabled: true, provider: "fireworks" } };
      for (const platform of ["darwin", "win32"]) {
        const { line } = await bakedKeyCopiesNote(home, harnesses, new Set(), platform, { [HARNESS.PI_ROAM]: [{}] });
        assert.match(line, /nexus pi-roam off/);
        assert.doesNotMatch(line, /--config-path|--data-dir|--home/, platform);
      }
    });
  });

  itIfPosix("a dangling link into a folder `on` creates keeps one target across runs", async () => {
    await withTempHomeEnv("pi-roam-dangling", async (home) => {
      const real = path.join(home, "real");
      await mkdir(real);
      const viaLink = path.join(home, "linked");
      await symlink(real, viaLink);
      const modelsPath = path.join(home, "models.json");
      await symlink(path.join(viaLink, "new", "models.json"), modelsPath);
      const paths = { modelsPath, dataDir: piRoamDataDir(home) };
      await on(paths);
      await on(paths);
      assert.equal(await disablePiRoamFireworks(paths), "restored");
      assert.equal(existsSync(path.join(real, "new", "models.json")), false);
    });
  });

  itIfPosix("a relative dangling link inside a linked folder resolves from the folder's real path", async () => {
    await withTempHomeEnv("pi-roam-dangling-relative", async (home) => {
      const realDefault = path.join(home, "dotfiles", "pi-roam", "default");
      await mkdir(realDefault, { recursive: true });
      const linkedDefault = path.join(home, "config", "default");
      await mkdir(path.dirname(linkedDefault), { recursive: true });
      await symlink(realDefault, linkedDefault);
      const modelsPath = path.join(linkedDefault, "models.json");
      await symlink(path.join("..", "shared", "models.json"), modelsPath);
      await on({ modelsPath, dataDir: piRoamDataDir(home) });
      assert.ok(existsSync(path.join(home, "dotfiles", "pi-roam", "shared", "models.json")));
      assert.equal(existsSync(path.join(home, "config", "shared", "models.json")), false);
      assert.ok(existsSync(modelsPath), "the link resolves once on wrote its target");
    });
  });

  it("the backup size cap is Pi Roam's alone: a large Hermes backup still names its custom config", async () => {
    await withTempHomeEnv("pi-roam-scan-cap", async (home) => {
      const custom = path.join(home, "work", "hermes.yaml");
      const dir = hermesDataDir(home);
      await mkdir(dir, { recursive: true });
      const backup = JSON.stringify({ configPath: custom, snapshot: { existed: true, raw: "x".repeat(33 * 1024 * 1024) } });
      await writeFile(path.join(dir, "config-backup.0123456789abcdef.json"), backup);
      assert.ok((await connectedConfigFiles(home, HARNESS.HERMES)).includes(custom));
    });
  });

  it("refuses a provider of the same name that Nexus didn't add, and `off` leaves it", async () => {
    await withTempHomeEnv("pi-roam-foreign", async (home) => {
      const raw = JSON.stringify({ providers: { [PI_ROAM_PROVIDER_ID]: { baseUrl: "http://localhost:9/v1", apiKey: "mine" } } });
      const paths = await seed(home, raw);
      await assert.rejects(on(paths), /Nexus didn't add/);
      assert.equal(await disablePiRoamFireworks(paths), "unchanged");
      assert.equal(await readFile(paths.modelsPath, "utf8"), raw);
    });
  });

  it("a parse error names the file but quotes none of it", async () => {
    assert.throws(() => parsePiRoamModels('{ "apiKey": "fw_secret_value" oops }', "m.json"), (error) => {
      assert.match(error.message, /m\.json isn't valid JSON/);
      assert.doesNotMatch(error.message, /fw_secret/);
      return true;
    });
  });

  it("status's lenient read reports why a file can't be read", async () => {
    await withTempHomeEnv("pi-roam-status-bad", async (home) => {
      const paths = await seed(home, "{ not json");
      const read = await readPiRoamModelsIfExists(paths.modelsPath, { lenient: true });
      assert.deepEqual(read.models, {});
      assert.match(read.error, /isn't valid JSON/);
    });
  });

  it("an original put back before the backup was cleared is no edit: the next on/off still restores exactly", async () => {
    await withTempHomeEnv("pi-roam-stale-backup", async (home) => {
      const paths = await seed(home);
      await on(paths);
      // An `off` stopped after restoring the file, before deleting the backup.
      await writeFile(paths.modelsPath, ORIGINAL);
      await on(paths);
      assert.equal(await disablePiRoamFireworks(paths), "restored");
      assert.equal(await readFile(paths.modelsPath, "utf8"), ORIGINAL);
    });
  });

  it("restores the original when models.json was deleted while connected, and uninstall still sees it", async () => {
    await withTempHomeEnv("pi-roam-deleted", async (home) => {
      const paths = await seed(home);
      await on(paths);
      await rm(paths.modelsPath);
      assert.equal(await piRoamHasBackup(paths), true);
      assert.equal(await disablePiRoamFireworks(paths), "restored");
      assert.equal(await readFile(paths.modelsPath, "utf8"), ORIGINAL);
      assert.equal(await piRoamHasBackup(paths), false);
    });
  });
});

describe("Pi Roam key command plan", () => {
  const stored = async () => KEY;

  it("uses the command when it prints the stored key the way Roam runs it", async () => {
    const plan = await planPiRoamKeyCommand({
      home: "/h",
      effectiveKey: KEY,
      env: {},
      platform: "darwin",
      exportKey: stored,
      command: () => "nexus-key-export",
      runCommand: async () => KEY,
    });
    assert.deepEqual(plan, { command: "nexus-key-export", blocker: "" });
  });

  it("keeps the key in models.json when asked, on Windows, or when the store lacks the key", async () => {
    const base = { home: "/h", effectiveKey: KEY, platform: "darwin", exportKey: stored, command: () => "c", runCommand: async () => KEY };
    assert.equal((await planPiRoamKeyCommand({ ...base, env: { [PI_ROAM_KEY_HELPER_ENV]: "0" } })).blocker, "disabled");
    assert.equal((await planPiRoamKeyCommand({ ...base, env: {}, platform: "win32" })).blocker, "platform");
    assert.equal((await planPiRoamKeyCommand({ ...base, env: {}, exportKey: async () => "fw_other" })).blocker, "unstored");
  });

  it("falls back when the command can't print the key", async () => {
    const plan = await planPiRoamKeyCommand({
      home: "/h",
      effectiveKey: KEY,
      env: {},
      platform: "darwin",
      exportKey: stored,
      command: () => "c",
      runCommand: async () => "",
      readStoredWith: async () => "",
    });
    assert.equal(plan.command, "");
    assert.equal(plan.blocker, "unverified");
  });
});

describe("nexus pi-roam CLI", () => {
  it("on, status --json, and off round-trip through the CLI", async () => {
    await withTempHome("pi-roam-cli", async (home) => {
      const paths = await seed(home);
      const env = { HOME: home, FIREWORKS_API_KEY: "", [PI_ROAM_KEY_HELPER_ENV]: "0" };
      const login = await runFireconnect(["login", "--api-key", KEY], env);
      assert.equal(login.code, 0, login.stderr);
      const onRun = await runFireconnect(["pi-roam", "on", "--skip-install-check"], env);
      assert.equal(onRun.code, 0, onRun.stderr);
      assert.match(onRun.stdout, /model picker/);

      const entry = piRoamNexusEntry(await readModels(paths.modelsPath));
      assert.equal(entry.apiKey, KEY);
      assert.equal(entry.headers["X-Title"], "Pi Roam");
      assert.equal(entry.models[0].id, "auto");

      const status = await runFireconnect(["pi-roam", "status", "--json"], env);
      assert.equal(status.code, 0, status.stderr);
      const payload = JSON.parse(status.stdout);
      assert.equal(payload.harness, "pi-roam");
      assert.equal(payload.provider, "fireworks");
      assert.equal(payload.current.main, "auto");
      assert.equal(payload.apiKeyMode, "literal");

      const off = await runFireconnect(["pi-roam", "off"], env);
      assert.equal(off.code, 0, off.stderr);
      assert.equal(await readFile(paths.modelsPath, "utf8"), ORIGINAL);
    });
  });

  it("logout names the custom config and data dir that still hold the key", async () => {
    await withTempHome("pi-roam-cli-logout", async (home) => {
      const custom = path.join(home, "roam", "models.json");
      const dataDir = path.join(home, "roam-backup");
      await mkdir(path.dirname(custom), { recursive: true });
      await writeFile(custom, ORIGINAL);
      const env = { HOME: home, FIREWORKS_API_KEY: "", [PI_ROAM_KEY_HELPER_ENV]: "0" };
      assert.equal((await runFireconnect(["login", "--api-key", KEY], env)).code, 0);
      const onRun = await runFireconnect(
        ["pi-roam", "on", "--skip-install-check", "--config-path", custom, "--data-dir", dataDir], env);
      assert.equal(onRun.code, 0, onRun.stderr);

      const logout = await runFireconnect(["logout"], env);
      assert.equal(logout.code, 0, logout.stderr);
      assert.match(logout.stdout, /Pi Roam still has a copy of the key/);
      assert.ok(logout.stdout.includes(`--config-path ${custom}`), logout.stdout);
      assert.ok(logout.stdout.includes(`--data-dir ${dataDir}`), logout.stdout);
    });
  });

  it("logout still names a custom config left connected after `off` at another cleared the harness flag", async () => {
    await withTempHome("pi-roam-cli-logout-two", async (home) => {
      const a = path.join(home, "a", "models.json");
      const b = path.join(home, "b", "models.json");
      for (const file of [a, b]) {
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, ORIGINAL);
      }
      const env = { HOME: home, FIREWORKS_API_KEY: "", [PI_ROAM_KEY_HELPER_ENV]: "0" };
      assert.equal((await runFireconnect(["login", "--api-key", KEY], env)).code, 0);
      for (const file of [a, b]) {
        const run = await runFireconnect(["pi-roam", "on", "--skip-install-check", "--config-path", file], env);
        assert.equal(run.code, 0, run.stderr);
      }
      const off = await runFireconnect(["pi-roam", "off", "--config-path", a], env);
      assert.equal(off.code, 0, off.stderr);

      const logout = await runFireconnect(["logout"], env);
      assert.equal(logout.code, 0, logout.stderr);
      assert.match(logout.stdout, /Pi Roam still has a copy of the key/);
      assert.ok(logout.stdout.includes(`--config-path ${b}`), logout.stdout);
      assert.ok(!logout.stdout.includes(`--config-path ${a}`), logout.stdout);
    });
  });

  it("logout ignores a default models.json Nexus never connected", async () => {
    await withTempHome("pi-roam-cli-logout-foreign", async (home) => {
      await seed(home, JSON.stringify({ providers: { [PI_ROAM_PROVIDER_ID]: { baseUrl: "http://localhost:9/v1", apiKey: "mine" } } }));
      const env = { HOME: home, FIREWORKS_API_KEY: "", [PI_ROAM_KEY_HELPER_ENV]: "0" };
      assert.equal((await runFireconnect(["login", "--api-key", KEY], env)).code, 0);
      const logout = await runFireconnect(["logout"], env);
      assert.equal(logout.code, 0, logout.stderr);
      assert.doesNotMatch(logout.stdout, /Pi Roam/);
    });
  });

  it("uninstall restores a models.json deleted while connected before removing Nexus's state", async () => {
    await withTempHome("pi-roam-cli-uninstall-deleted", async (home) => {
      const paths = await seed(home);
      const env = { HOME: home, FIREWORKS_API_KEY: "", [PI_ROAM_KEY_HELPER_ENV]: "0" };
      assert.equal((await runFireconnect(["login", "--api-key", KEY], env)).code, 0);
      assert.equal((await runFireconnect(["pi-roam", "on", "--skip-install-check"], env)).code, 0);
      await rm(paths.modelsPath);

      const uninstall = await runFireconnect(["uninstall"], env);
      assert.equal(uninstall.code, 0, uninstall.stderr);
      assert.equal(await readFile(paths.modelsPath, "utf8"), ORIGINAL);
      assert.equal(existsSync(paths.dataDir), false);
    });
  });

  it("uninstall takes back a custom config's entry even after it was re-pointed", async () => {
    await withTempHome("pi-roam-cli-uninstall", async (home) => {
      await seed(home);
      const custom = path.join(home, "roam", "models.json");
      await mkdir(path.dirname(custom), { recursive: true });
      await writeFile(custom, ORIGINAL);
      const env = { HOME: home, FIREWORKS_API_KEY: "", [PI_ROAM_KEY_HELPER_ENV]: "0" };
      assert.equal((await runFireconnect(["login", "--api-key", KEY], env)).code, 0);
      const onRun = await runFireconnect(["pi-roam", "on", "--skip-install-check", "--config-path", custom], env);
      assert.equal(onRun.code, 0, onRun.stderr);
      const models = await readModels(custom);
      models.providers[PI_ROAM_PROVIDER_ID].baseUrl = "https://example.invalid/v1";
      await writeFile(custom, JSON.stringify(models));

      const uninstall = await runFireconnect(["uninstall"], env);
      assert.equal(uninstall.code, 0, uninstall.stderr);
      assert.equal(piRoamNexusEntry(await readModels(custom)), null);
    });
  });

  it("disconnected status reports missing auth even when logged into Nexus", async () => {
    await withTempHome("pi-roam-cli-disconnected", async (home) => {
      await seed(home);
      const env = { HOME: home, FIREWORKS_API_KEY: "" };
      assert.equal((await runFireconnect(["login", "--api-key", KEY], env)).code, 0);

      const jsonRun = await runFireconnect(["pi-roam", "status", "--json"], env);
      assert.equal(jsonRun.code, 0, jsonRun.stderr);
      const payload = JSON.parse(jsonRun.stdout);
      assert.equal(payload.provider, null);
      assert.equal(payload.apiKeyMode, "missing");
      assert.equal(payload.hasAuthToken, false);
      assert.equal(Object.hasOwn(payload, "keyFetchProblem"), false);

      const human = await runFireconnect(["pi-roam", "status"], env);
      assert.equal(human.code, 0, human.stderr);
      assert.match(human.stdout, /Auth: missing/);
      assert.doesNotMatch(human.stdout, /shell environment variable/);
    });
  });

  it("routed status reports missing for empty or bare-prefix apiKey and env-reference for $VAR", async () => {
    await withTempHome("pi-roam-cli-modes", async (home) => {
      const paths = await seed(home);
      const env = { HOME: home, FIREWORKS_API_KEY: "" };
      assert.equal((await runFireconnect(["login", "--api-key", KEY], env)).code, 0);
      await on(paths);

      const validLiteral = JSON.parse((await runFireconnect(["pi-roam", "status", "--json"], env)).stdout);
      assert.equal(validLiteral.apiKeyMode, "literal");
      assert.equal(validLiteral.hasAuthToken, true);

      for (const nonFwKey of ["fpk_retired_firepass_key", "not-a-fireworks-key"]) {
        const models = await readModels(paths.modelsPath);
        models.providers[PI_ROAM_PROVIDER_ID].apiKey = nonFwKey;
        await writeFile(paths.modelsPath, JSON.stringify(models));

        const invalidJson = JSON.parse((await runFireconnect(["pi-roam", "status", "--json"], env)).stdout);
        assert.equal(invalidJson.apiKeyMode, "literal", nonFwKey);
        assert.equal(invalidJson.hasAuthToken, false, nonFwKey);
        const invalidHuman = await runFireconnect(["pi-roam", "status"], env);
        assert.match(invalidHuman.stdout, /Auth: missing/, nonFwKey);
      }

      for (const badKey of ["", "   ", "!", "!   ", "$", "${}", undefined]) {
        const models = await readModels(paths.modelsPath);
        if (badKey === undefined) delete models.providers[PI_ROAM_PROVIDER_ID].apiKey;
        else models.providers[PI_ROAM_PROVIDER_ID].apiKey = badKey;
        await writeFile(paths.modelsPath, JSON.stringify(models));

        const payload = JSON.parse((await runFireconnect(["pi-roam", "status", "--json"], env)).stdout);
        assert.equal(payload.apiKeyMode, "missing", JSON.stringify(badKey));
        assert.equal(payload.hasAuthToken, false, JSON.stringify(badKey));
        const human = await runFireconnect(["pi-roam", "status"], env);
        assert.match(human.stdout, /Auth: missing/, JSON.stringify(badKey));
      }

      for (const refKey of ["$FIREWORKS_API_KEY", "${FIREWORKS_API_KEY}", "FIREWORKS_API_KEY"]) {
        const models = await readModels(paths.modelsPath);
        models.providers[PI_ROAM_PROVIDER_ID].apiKey = refKey;
        await writeFile(paths.modelsPath, JSON.stringify(models));

        const unset = JSON.parse((await runFireconnect(["pi-roam", "status", "--json"], env)).stdout);
        assert.equal(unset.apiKeyMode, "env-reference", refKey);
        assert.equal(unset.hasAuthToken, false, refKey);

        const setEnv = { ...env, FIREWORKS_API_KEY: KEY };
        const set = JSON.parse((await runFireconnect(["pi-roam", "status", "--json"], setEnv)).stdout);
        assert.equal(set.apiKeyMode, "env-reference", refKey);
        assert.equal(set.hasAuthToken, true, refKey);

        const padded = JSON.parse((await runFireconnect(["pi-roam", "status", "--json"], { ...env, FIREWORKS_API_KEY: `  ${KEY}  ` })).stdout);
        assert.equal(padded.apiKeyMode, "env-reference", `${refKey} padded`);
        assert.equal(padded.hasAuthToken, true, `${refKey} padded`);

        const human = await runFireconnect(["pi-roam", "status"], setEnv);
        assert.match(human.stdout, /Auth: environment reference in config/, refKey);
      }

      // Prototype property names in `$VAR` refs never throw during env lookup.
      const protoModels = await readModels(paths.modelsPath);
      protoModels.providers[PI_ROAM_PROVIDER_ID].apiKey = "$toString";
      await writeFile(paths.modelsPath, JSON.stringify(protoModels));
      const protoRun = await runFireconnect(["pi-roam", "status", "--json"], env);
      assert.equal(protoRun.code, 0, protoRun.stderr);
      const protoPayload = JSON.parse(protoRun.stdout);
      assert.equal(protoPayload.apiKeyMode, "env-reference");
      assert.equal(protoPayload.hasAuthToken, false);
    });
  });

  it("helper-mode status shows export hook label, warns on missing script or logout, and stays quiet on unreadable config", async () => {
    await withTempHome("pi-roam-cli-helper-status", async (home) => {
      const paths = await seed(home);
      const env = { HOME: home, FIREWORKS_API_KEY: "" };
      assert.equal((await runFireconnect(["login", "--api-key", KEY], env)).code, 0);
      const command = nexusPiRoamKeyCommand(home);
      await on(paths, { keyCommand: command });

      const healthyJson = JSON.parse((await runFireconnect(["pi-roam", "status", "--json"], env)).stdout);
      assert.equal(healthyJson.apiKeyMode, "helper");
      assert.equal(healthyJson.hasAuthToken, true);
      assert.equal(healthyJson.keyFetchProblem, "");

      // Keychain-free: status relies on config.json ref, never opening the secret store.
      const noStoreJson = JSON.parse((await runFireconnect(["pi-roam", "status", "--json"], { ...env, NEXUS_KEY_STORAGE: "null" })).stdout);
      assert.equal(noStoreJson.hasAuthToken, true);
      assert.equal(noStoreJson.keyFetchProblem, "");

      // A user's own `!cmd` counts as helper mode without Nexus keyFetchProblem checks or hook labeling.
      const userModels = await readModels(paths.modelsPath);
      userModels.providers[PI_ROAM_PROVIDER_ID].apiKey = "!vault read fireworks";
      await writeFile(paths.modelsPath, JSON.stringify(userModels));
      const userCmdJson = JSON.parse((await runFireconnect(["pi-roam", "status", "--json"], env)).stdout);
      assert.equal(userCmdJson.apiKeyMode, "helper");
      assert.equal(userCmdJson.hasAuthToken, true);
      assert.equal(Object.hasOwn(userCmdJson, "keyFetchProblem"), false);
      const userCmdHuman = await runFireconnect(["pi-roam", "status"], env);
      assert.equal(userCmdHuman.code, 0, userCmdHuman.stderr);
      assert.match(userCmdHuman.stdout, /Auth: custom key helper command/);
      assert.doesNotMatch(userCmdHuman.stdout, /nexus key export hook/);
      await on(paths, { keyCommand: command });

      const healthyHuman = await runFireconnect(["pi-roam", "status"], env);
      assert.equal(healthyHuman.code, 0, healthyHuman.stderr);
      assert.match(healthyHuman.stdout, /Auth: nexus key export hook/);
      assert.doesNotMatch(healthyHuman.stdout, /can't fetch|holds no Fireworks key/);

      // Missing script surfaces in both --json and human status and reports unavailable auth.
      const scriptPath = claudeKeyHelperParts(command).entry[0];
      const brokenCmd = command.replace(scriptPath, path.join(home, "gone", "nexus-key-export.mjs"));
      await on(paths, { keyCommand: brokenCmd });
      const brokenJson = JSON.parse((await runFireconnect(["pi-roam", "status", "--json"], env)).stdout);
      assert.equal(brokenJson.hasAuthToken, false);
      assert.match(brokenJson.keyFetchProblem, /the Nexus script it runs .* is gone/);
      assert.match(brokenJson.keyFetchProblem, /Run `nexus pi-roam on` to repair it/);
      const brokenHuman = await runFireconnect(["pi-roam", "status"], env);
      assert.match(brokenHuman.stdout, /Auth: missing/);
      assert.match(brokenHuman.stdout, /the Nexus script it runs .* is gone/);

      // Terminal escape sequences in a helper script path are stripped from warnings.
      const ansiScript = path.join(home, "\u001b[2J\u001b]52;c;ZGF0YQ==\u0007", "nexus-key-export.mjs");
      const ansiCmd = `"${process.execPath}" "${ansiScript}" --home "${home}" key export --stored-only`;
      await on(paths, { keyCommand: ansiCmd });
      const ansiJson = JSON.parse((await runFireconnect(["pi-roam", "status", "--json"], env)).stdout);
      assert.match(ansiJson.keyFetchProblem, /the Nexus script it runs .* is gone/);
      assert.ok(!ansiJson.keyFetchProblem.includes("\u001b"));
      assert.ok(!ansiJson.keyFetchProblem.includes("\u0007"));
      const ansiHuman = await runFireconnect(["pi-roam", "status"], { ...env, NO_COLOR: "1", FORCE_COLOR: "0" });
      assert.match(ansiHuman.stdout, /the Nexus script it runs .* is gone/);
      assert.ok(!ansiHuman.stdout.includes("\u001b"));
      assert.ok(!ansiHuman.stdout.includes("\u0007"));

      // Healthy command after logout reports empty key store.
      await on(paths, { keyCommand: command });
      assert.equal((await runFireconnect(["logout"], env)).code, 0);
      const loggedOutJson = JSON.parse((await runFireconnect(["pi-roam", "status", "--json"], env)).stdout);
      assert.equal(loggedOutJson.hasAuthToken, false);
      assert.equal(loggedOutJson.keyFetchProblem, PI_ROAM_KEY_COMMAND_NO_STORED_KEY);
      const loggedOutHuman = await runFireconnect(["pi-roam", "status"], env);
      assert.match(loggedOutHuman.stdout, /Auth: missing/);
      assert.match(loggedOutHuman.stdout, /holds no Fireworks key/);

      // Legacy env-ref in config.json is not a stored key the exporter reads.
      const configPath = path.join(home, ".nexus", "config.json");
      const cfg = JSON.parse(await readFile(configPath, "utf8"));
      await writeFile(configPath, JSON.stringify({ ...cfg, apiKey: FIREWORKS_API_KEY_ENV_REF }));
      const envRefJson = JSON.parse((await runFireconnect(["pi-roam", "status", "--json"], env)).stdout);
      assert.equal(envRefJson.hasAuthToken, false);
      assert.match(envRefJson.keyFetchProblem, /holds no Fireworks key/);

      // Unreadable config.json omits the empty-store warning.
      await writeFile(configPath, "{ not json");
      const unreadableRun = await runFireconnect(["pi-roam", "status", "--json"], env);
      assert.equal(unreadableRun.code, 0, unreadableRun.stderr);
      const unreadableJson = JSON.parse(unreadableRun.stdout);
      assert.equal(unreadableJson.hasAuthToken, true);
      assert.doesNotMatch(unreadableJson.keyFetchProblem ?? "", /holds no Fireworks key/);
    });
  });

  it("status on invalid JSON prints 'Fix it' once without duplication", async () => {
    await withTempHome("pi-roam-cli-bad-json-note", async (home) => {
      await seed(home, "{ not json");
      const human = await runFireconnect(["pi-roam", "status"], { HOME: home, FIREWORKS_API_KEY: "" });
      assert.equal(human.code, 0, human.stderr);
      const fixItMatches = human.stdout.match(/Fix it/g) ?? [];
      assert.equal(fixItMatches.length, 1, human.stdout);
      assert.match(human.stdout, /then run `nexus pi-roam on`/);
    });
  });

  itIfPosix("status sanitizes terminal escapes in invalid-JSON read error notes", async () => {
    await withTempHome("pi-roam-cli-bad-json-ansi", async (home) => {
      const badPath = path.join(home, "bad\u001b[2J\u001b]52;c;ZGF0YQ==\u0007.json");
      await writeFile(badPath, "{ not json");
      const human = await runFireconnect(
        ["pi-roam", "status", "--config-path", badPath],
        { HOME: home, FIREWORKS_API_KEY: "", NO_COLOR: "1", FORCE_COLOR: "0" },
      );
      assert.equal(human.code, 0, human.stderr);
      assert.match(human.stdout, /isn't valid JSON/);
      assert.match(human.stdout, /then run `nexus pi-roam on` with your original `--config-path`/);
      assert.ok(!human.stdout.includes("\u001b"));
      assert.ok(!human.stdout.includes("\u0007"));
    });
  });

  it("status repair hints include custom --config-path and --data-dir for broken helpers and read errors", async () => {
    await withTempHomeEnv("pi-roam-cli-custom-repair", async (home) => {
      const customModels = path.join(home, "custom-roam", "models.json");
      const customDataDir = path.join(home, "custom-roam-data");
      await mkdir(path.dirname(customModels), { recursive: true });
      await writeFile(customModels, ORIGINAL);
      const env = { HOME: home, FIREWORKS_API_KEY: "" };
      assert.equal((await runFireconnect(["login", "--api-key", KEY], env)).code, 0);

      const command = nexusPiRoamKeyCommand(home);
      const scriptPath = claudeKeyHelperParts(command).entry[0];
      const brokenCmd = command.replace(scriptPath, path.join(home, "gone", "nexus-key-export.mjs"));
      await on({ modelsPath: customModels, dataDir: customDataDir }, { keyCommand: brokenCmd });

      const statusArgs = ["pi-roam", "status", "--config-path", customModels, "--data-dir", customDataDir];
      const expectedFlags = `--config-path ${shellQuote(customModels)} --data-dir ${shellQuote(customDataDir)}`;
      const brokenRun = await runFireconnect([...statusArgs, "--json"], env);
      assert.equal(brokenRun.code, 0, brokenRun.stderr);
      const brokenJson = JSON.parse(brokenRun.stdout);
      assert.equal(brokenJson.hasAuthToken, false);
      assert.ok(
        brokenJson.keyFetchProblem.includes(`Run \`nexus pi-roam on ${expectedFlags}\` to repair it.`),
        brokenJson.keyFetchProblem,
      );

      await writeFile(customModels, "{ not json");
      const invalidHuman = await runFireconnect(statusArgs, env);
      assert.equal(invalidHuman.code, 0, invalidHuman.stderr);
      assert.ok(
        invalidHuman.stdout.includes(`then run \`nexus pi-roam on ${expectedFlags}\`.`),
        invalidHuman.stdout,
      );
    });
  });

  itIfPosix("status broken-helper repair hint falls back to generic guidance when --config-path has control chars", async () => {
    await withTempHomeEnv("pi-roam-cli-custom-repair-ctrl", async (home) => {
      const ctrlModels = path.join(home, "ctrl\u001b[2J", "models.json");
      await mkdir(path.dirname(ctrlModels), { recursive: true });
      await writeFile(ctrlModels, ORIGINAL);
      const env = { HOME: home, FIREWORKS_API_KEY: "", NO_COLOR: "1", FORCE_COLOR: "0" };
      assert.equal((await runFireconnect(["login", "--api-key", KEY], env)).code, 0);

      const command = nexusPiRoamKeyCommand(home);
      const scriptPath = claudeKeyHelperParts(command).entry[0];
      const brokenCmd = command.replace(scriptPath, path.join(home, "gone", "nexus-key-export.mjs"));
      await on({ modelsPath: ctrlModels, dataDir: piRoamDataDir(home) }, { keyCommand: brokenCmd });

      const run = await runFireconnect(["pi-roam", "status", "--config-path", ctrlModels, "--json"], env);
      assert.equal(run.code, 0, run.stderr);
      const payload = JSON.parse(run.stdout);
      assert.equal(payload.hasAuthToken, false);
      assert.match(payload.keyFetchProblem, /Run `nexus pi-roam on` with your original `--config-path` and, if used, `--data-dir` to repair it\./);
      assert.ok(!payload.keyFetchProblem.includes("\u001b"));
    });
  });

  it("restores original Pi Roam models.json immediately on off in both data-dir orders and with an empty alternate --data-dir", async () => {
    for (const mode of ["custom-then-default", "default-then-custom", "empty-alt"]) {
      await withTempHomeEnv(`pi-roam-cli-off-${mode}`, async (home) => {
        const paths = await seed(home);
        const customDataDir = path.join(home, "custom-roam");
        const emptyDataDir = path.join(home, "empty-roam");
        const env = { HOME: home, FIREWORKS_API_KEY: "", XDG_CONFIG_HOME: "", NEXUS_PI_ROAM_KEY_HELPER: "0" };
        assert.equal((await runFireconnect(["login", "--api-key", KEY], env)).code, 0);

        if (mode === "default-then-custom") {
          assert.equal((await runFireconnect(["pi-roam", "on", "--skip-install-check"], env)).code, 0);
          assert.equal((await runFireconnect(["pi-roam", "on", "--skip-install-check", "--data-dir", customDataDir], env)).code, 0);
        } else {
          assert.equal((await runFireconnect(["pi-roam", "on", "--skip-install-check", "--data-dir", customDataDir], env)).code, 0);
        }

        const offArgs = mode === "custom-then-default"
          ? ["pi-roam", "off"]
          : mode === "default-then-custom"
            ? ["pi-roam", "off", "--data-dir", customDataDir]
            : ["pi-roam", "off", "--data-dir", emptyDataDir];
        const off = await runFireconnect(offArgs, env);
        assert.equal(off.code, 0, off.stderr);
        assert.equal(await readFile(paths.modelsPath, "utf8"), ORIGINAL);
        assert.equal(await inspectPiRoamBackup({ modelsPath: paths.modelsPath, dataDir: paths.dataDir }), "none");
        assert.equal(await inspectPiRoamBackup({ modelsPath: paths.modelsPath, dataDir: customDataDir }), "none");
        assert.equal((await readGlobalConfig(home)).harnesses["pi-roam"].customPaths, undefined);
      });
    }
  });
});

describe("Pi Roam key command validation and upgrade repointing", () => {
  it("accepts only the lean exporter form and rejects wrappers or extra tail flags", () => {
    const valid = nexusPiRoamKeyCommand("/home/example");
    assert.equal(isNexusPiRoamKeyCommand(valid), true);
    assert.equal(piRoamKeyCommandTargetHome(valid), path.resolve("/home/example"));
    assert.equal(isNexusPiRoamKeyCommand("/usr/local/bin/node /opt/nexus/bin/nexus-key-export.mjs --home /h key export --stored-only"), true);
    assert.equal(piRoamKeyCommandTargetHome("/usr/local/bin/node /opt/nexus/bin/nexus-key-export.mjs --home /h key export --stored-only"), path.resolve("/h"));

    const wrapper = "/home/u/bin/wrapper /opt/nexus/bin/nexus-key-export.mjs --home /h key export --stored-only";
    const extraTail = "/usr/local/bin/node /opt/nexus/bin/nexus-key-export.mjs --home /h key export --stored-only --extra";
    const piped = "/usr/local/bin/node /opt/nexus/bin/nexus-key-export.mjs --home /h key export --stored-only | cat";
    for (const bad of [wrapper, extraTail, piped, "", null, undefined]) {
      assert.equal(isNexusPiRoamKeyCommand(bad), false, String(bad));
      assert.equal(piRoamKeyCommandTargetHome(bad), "", String(bad));
      assert.equal(piRoamKeyCommandReadsHome(bad, "/h"), false, String(bad));
    }
    assert.equal(piRoamKeyCommandProblem(wrapper), "");
    assert.equal(piRoamKeyCommandProblem(extraTail), "");
  });

  it("recognizes nodejs and versioned Node binaries in finder and direct-node commands", () => {
    const nodejsFinder = claudeKeyHelperCommand("/home/example", {
      argv: (home) => keyExportArgv(home, { execPath: "/usr/bin/nodejs", platform: "linux" }),
      platform: "linux",
    });
    const directNodejs = "/usr/bin/nodejs /opt/nexus/bin/nexus-key-export.mjs --home /home/example key export --stored-only";
    const directVersioned = "/usr/local/bin/node-v22.14.0 /opt/nexus/bin/nexus-key-export.mjs --home /home/example key export --stored-only";
    const nonNodeFinder = claudeKeyHelperCommand("/home/example", {
      argv: (home) => keyExportArgv(home, { execPath: "/usr/local/bin/my-vault-wrapper", platform: "linux" }),
      platform: "linux",
    });

    assert.equal(isNexusPiRoamKeyCommand(nodejsFinder), true);
    assert.equal(isNexusPiRoamKeyCommand(directNodejs), true);
    assert.equal(isNexusPiRoamKeyCommand(directVersioned), true);
    assert.equal(isNexusPiRoamKeyCommand(nonNodeFinder), false);

    const ok = { isExecutable: () => true, exists: () => true, hasNode: () => true };
    assert.equal(claudeKeyHelperProblem(nodejsFinder, ok), "");
    assert.match(claudeKeyHelperProblem(nodejsFinder, { ...ok, exists: () => false }), /the Nexus script it runs .* is gone/);
    assert.match(claudeKeyHelperProblem(nodejsFinder, { ...ok, hasNode: () => false }), /no Node\.js is installed to run it/);
    assert.match(claudeKeyHelperProblem(directNodejs, { ...ok, isExecutable: () => false }), /the Node it runs \(\/usr\/bin\/nodejs\) is gone/);
    assert.equal(claudeKeyHelperProblem(nonNodeFinder, { isExecutable: () => false, exists: () => false, hasNode: () => false }), "");
  });

  it("repoints default and --config-path helpers silently on prefix move and keeps exact off restore", async () => {
    await withTempHomeEnv("pi-roam-repoint", async (home) => {
      const def = await seed(home);
      const custom = { modelsPath: path.join(home, "custom", "models.json"), dataDir: path.join(home, "custom-backup") };
      await mkdir(path.dirname(custom.modelsPath), { recursive: true });
      await writeFile(custom.modelsPath, ORIGINAL);

      const current = nexusPiRoamKeyCommand(home);
      const scriptPath = claudeKeyHelperParts(current).entry[0];
      const oldCommand = current.replace(scriptPath, path.join(home, "old", "nexus-key-export.mjs"));

      await on(def, { keyCommand: oldCommand });
      await on(custom, { keyCommand: oldCommand });
      await writeGlobalConfig(home, {
        harnesses: {
          [HARNESS.PI_ROAM]: {
            enabled: true,
            provider: "fireworks",
            customPaths: [{ configPath: custom.modelsPath, dataDir: custom.dataDir }],
          },
        },
      });

      const logged = [];
      const origLog = console.log;
      console.log = (...args) => logged.push(args.join(" "));
      let notes;
      try {
        notes = await reapplyPiRoamKeyCommandOnUpgrade(home, { env: {} });
      } finally {
        console.log = origLog;
      }

      assert.deepEqual(logged, [], "upgrade repoint must write zero stdout");
      assert.deepEqual(notes, [PI_ROAM_KEY_COMMAND_MOVED_NOTE]);
      assert.doesNotMatch(notes[0], /restart/i, "Pi Roam reloads models.json live");

      for (const target of [def, custom]) {
        const models = await readModels(target.modelsPath);
        assert.equal(piRoamEntryKeyCommand(models), current);
        assert.equal(await disablePiRoamFireworks(target), "restored");
        assert.equal(await readFile(target.modelsPath, "utf8"), ORIGINAL);
      }
    });
  });

  it("is idempotent once up-to-date and skips foreign --home, literal, and unbacked configs", async () => {
    await withTempHomeEnv("pi-roam-repoint-skips", async (home) => {
      const def = await seed(home);
      const current = nexusPiRoamKeyCommand(home);
      const scriptPath = claudeKeyHelperParts(current).entry[0];
      const otherHome = path.join(home, "other-home");
      const foreignCmd = nexusPiRoamKeyCommand(otherHome).replace(scriptPath, path.join(home, "old", "nexus-key-export.mjs"));
      assert.equal(isNexusPiRoamKeyCommand(foreignCmd), true);
      assert.equal(piRoamKeyCommandTargetHome(foreignCmd), path.resolve(otherHome));

      // Foreign --home is skipped.
      await on(def, { keyCommand: foreignCmd });
      await writeGlobalConfig(home, { harnesses: { [HARNESS.PI_ROAM]: { enabled: true, provider: "fireworks" } } });
      assert.deepEqual(await reapplyPiRoamKeyCommandOnUpgrade(home, { env: {} }), []);
      assert.equal(piRoamEntryKeyCommand(await readModels(def.modelsPath)), foreignCmd);

      // Up-to-date command is skipped.
      await on(def, { keyCommand: current });
      assert.deepEqual(await reapplyPiRoamKeyCommandOnUpgrade(home, { env: {} }), []);

      // NEXUS_TEST=1 and NEXUS_PI_ROAM_KEY_HELPER=0 skip rewriting stale commands.
      const oldCommand = current.replace(scriptPath, path.join(home, "old", "nexus-key-export.mjs"));
      await on(def, { keyCommand: oldCommand });
      assert.deepEqual(await reapplyPiRoamKeyCommandOnUpgrade(home), []);
      assert.deepEqual(await reapplyPiRoamKeyCommandOnUpgrade(home, { env: { [PI_ROAM_KEY_HELPER_ENV]: "0" } }), []);
      assert.equal(piRoamEntryKeyCommand(await readModels(def.modelsPath)), oldCommand);

      // Copied models.json with no backup is skipped.
      await rm(def.dataDir, { recursive: true, force: true });
      assert.equal(await repointPiRoamKeyCommand({ ...def, home, currentCommand: current }), false);
      assert.equal(piRoamEntryKeyCommand(await readModels(def.modelsPath)), oldCommand);

      // Literal key is skipped.
      await on(def);
      assert.deepEqual(await reapplyPiRoamKeyCommandOnUpgrade(home, { env: {} }), []);
    });
  });

  it("skips user-authored ! commands invoking nexus-key-export.mjs for the same home on upgrade", async () => {
    await withTempHomeEnv("pi-roam-repoint-custom-commands", async (home) => {
      const def = await seed(home);
      const current = nexusPiRoamKeyCommand(home);
      const parts = claudeKeyHelperParts(current);
      const oldScript = path.join(home, "old", "nexus-key-export.mjs");
      const oldCommand = current.replace(parts.entry[0], oldScript);
      await writeGlobalConfig(home, {
        harnesses: { [HARNESS.PI_ROAM]: { enabled: true, provider: "fireworks" } },
      });

      const customCommands = [
        `"${process.execPath}" "${oldScript}" --home "${home}" key export --stored-only`,
        `${oldCommand} --extra`,
        oldCommand.replace("key export --stored-only", "--verbose key export --stored-only"),
        `env FOO=1 ${oldCommand}`,
        `${oldCommand} | cat`,
      ];
      if (process.platform !== "win32") {
        const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
        const finderCmd = ({
          shell = "/bin/sh",
          script = NODE_FINDER_STRICT_ONE_LINE_SCRIPT,
          node = parts.node,
          entryScript = oldScript,
          targetHome = home,
        } = {}) => [
          shell,
          "-c",
          quote(script),
          quote(node),
          quote(entryScript),
          "--home",
          quote(targetHome),
          "key",
          "export",
          "--stored-only",
        ].join(" ");
        const customFinderScript = ': nexus: run with this Node; export MY_VAULT=1; exec "$0" "$@"';
        const customFinder = finderCmd({ script: customFinderScript });
        assert.equal(claudeKeyHelperParts(customFinder).script, customFinderScript);
        const relativeHome = finderCmd({ targetHome: "." });
        assert.equal(claudeKeyHelperParts(relativeHome).entry[2], ".");
        customCommands.push(
          customFinder,
          finderCmd({ shell: "sh" }),
          finderCmd({ shell: "/usr/local/bin/sh" }),
          finderCmd({ node: "/usr/local/bin/my-vault-wrapper" }),
          finderCmd({ node: "node" }),
          finderCmd({ entryScript: "nexus-key-export.mjs" }),
          relativeHome,
          finderCmd({ script: NODE_FINDER_STRICT_SCRIPT }),
        );
      }

      for (const customCmd of customCommands) {
        assert.notEqual(customCmd, current);
        await on(def, { keyCommand: customCmd });
        assert.equal(
          await repointPiRoamKeyCommand({ ...def, home, currentCommand: current }),
          false,
          `repointPiRoamKeyCommand must skip: ${customCmd}`,
        );
        assert.deepEqual(
          await reapplyPiRoamKeyCommandOnUpgrade(home, { env: {} }),
          [],
          `reapplyPiRoamKeyCommandOnUpgrade must skip: ${customCmd}`,
        );
        const models = await readModels(def.modelsPath);
        assert.equal(piRoamEntryKeyCommand(models), customCmd);
        assert.equal(piRoamNexusEntry(models).apiKey, piRoamApiKeyFromCommand(customCmd));
      }

      // Unbacked config with a user-authored command must also skip piRoamModelsNeedsRepoint with no failure note.
      const directNode = customCommands[0];
      await on(def, { keyCommand: directNode });
      await rm(def.dataDir, { recursive: true, force: true });
      assert.deepEqual(await reapplyPiRoamKeyCommandOnUpgrade(home, { env: {} }), []);
      assert.equal(piRoamEntryKeyCommand(await readModels(def.modelsPath)), directNode);
    });
  });

  itIfPosix("repoints legitimate older Nexus one-line finder scripts and removed Node binaries on upgrade", async () => {
    await withTempHomeEnv("pi-roam-repoint-legacy-finder", async (home) => {
      const def = await seed(home);
      const current = nexusPiRoamKeyCommand(home);
      const parts = claudeKeyHelperParts(current);
      const legacyCmd = claudeKeyHelperCommand(home, {
        argv: (target, options) => {
          const { command, args } = keyExportArgv(target, { ...options, strict: true, oneLine: true });
          return { command, args: [args[0], LEGACY_NODE_FINDER_STRICT_ONE_LINE_SCRIPT, ...args.slice(2)] };
        },
      });
      assert.notEqual(legacyCmd, current);
      assert.equal(claudeKeyHelperParts(legacyCmd).script, LEGACY_NODE_FINDER_STRICT_ONE_LINE_SCRIPT);

      await on(def, { keyCommand: legacyCmd });
      await writeGlobalConfig(home, {
        harnesses: { [HARNESS.PI_ROAM]: { enabled: true, provider: "fireworks" } },
      });
      assert.deepEqual(await reapplyPiRoamKeyCommandOnUpgrade(home, { env: {} }), [PI_ROAM_KEY_COMMAND_MOVED_NOTE]);
      assert.equal(piRoamEntryKeyCommand(await readModels(def.modelsPath)), current);
      assert.equal(await disablePiRoamFireworks(def), "restored");
      assert.equal(await readFile(def.modelsPath, "utf8"), ORIGINAL);

      const removedNodeCmd = claudeKeyHelperCommand(home, {
        argv: (target, options) => keyExportArgv(target, {
          ...options,
          execPath: "/gone/nvm/v22.0.0/bin/node",
          strict: true,
          oneLine: true,
        }),
      });
      assert.equal(claudeKeyHelperParts(removedNodeCmd).node, "/gone/nvm/v22.0.0/bin/node");
      await on(def, { keyCommand: removedNodeCmd });
      assert.deepEqual(
        await reapplyPiRoamKeyCommandOnUpgrade(home, { env: {}, nodeExists: (file) => file === parts.node }),
        [PI_ROAM_KEY_COMMAND_MOVED_NOTE],
      );
      assert.equal(piRoamEntryKeyCommand(await readModels(def.modelsPath)), current);
    });
  });

  itIfSymlinks("repoints through a symlinked models.json while keeping the symlink and exact off restore", async () => {
    await withTempHomeEnv("pi-roam-repoint-symlink", async (home) => {
      const def = pathsIn(home);
      const real = path.join(home, "dotfiles", "models.json");
      await mkdir(path.dirname(real), { recursive: true });
      await mkdir(path.dirname(def.modelsPath), { recursive: true });
      await writeFile(real, ORIGINAL);
      await symlink(real, def.modelsPath);

      const current = nexusPiRoamKeyCommand(home);
      const scriptPath = claudeKeyHelperParts(current).entry[0];
      const oldCommand = current.replace(scriptPath, path.join(home, "old", "nexus-key-export.mjs"));
      await on(def, { keyCommand: oldCommand });
      await writeGlobalConfig(home, { harnesses: { [HARNESS.PI_ROAM]: { enabled: true, provider: "fireworks" } } });

      assert.deepEqual(await reapplyPiRoamKeyCommandOnUpgrade(home, { env: {} }), [PI_ROAM_KEY_COMMAND_MOVED_NOTE]);
      assert.ok((await lstat(def.modelsPath)).isSymbolicLink());
      assert.equal(piRoamEntryKeyCommand(await readModels(real)), current);
      assert.equal(await disablePiRoamFireworks(def), "restored");
      assert.equal(await readFile(real, "utf8"), ORIGINAL);
    });
  });

  it("ignores corrupt models.json when Pi Roam was never connected, and returns failure note when connected", async () => {
    await withTempHomeEnv("pi-roam-repoint-corrupt", async (home) => {
      const def = await seed(home, "{ not json");
      assert.deepEqual(await reapplyPiRoamKeyCommandOnUpgrade(home, { env: {} }), []);

      await writeGlobalConfig(home, { harnesses: { [HARNESS.PI_ROAM]: { enabled: true, provider: "fireworks" } } });
      assert.deepEqual(await reapplyPiRoamKeyCommandOnUpgrade(home, { env: {} }), [PI_ROAM_KEY_COMMAND_FAILURE]);
      assert.equal(await readFile(def.modelsPath, "utf8"), "{ not json");
    });
  });

  it("emits an actionable --data-dir note instead of silently skipping an untracked legacy --data-dir backup", async () => {
    await withTempHomeEnv("pi-roam-repoint-legacy-datadir", async (home) => {
      const def = await seed(home);
      const unrecordedDataDir = path.join(home, "legacy-roam-backups");
      const current = nexusPiRoamKeyCommand(home);
      const scriptPath = claudeKeyHelperParts(current).entry[0];
      const oldCommand = current.replace(scriptPath, path.join(home, "old", "nexus-key-export.mjs"));

      await on({ modelsPath: def.modelsPath, dataDir: unrecordedDataDir }, { keyCommand: oldCommand });
      await writeGlobalConfig(home, {
        harnesses: { [HARNESS.PI_ROAM]: { enabled: true, provider: "fireworks" } },
      });

      const notes = await reapplyPiRoamKeyCommandOnUpgrade(home, { env: {} });
      assert.equal(notes.length, 1);
      assert.match(notes[0], /Couldn't update Pi Roam's Fireworks key lookup/);
      assert.match(notes[0], /nexus pi-roam on/);
      assert.match(notes[0], /--data-dir/);
      assert.equal(piRoamEntryKeyCommand(await readModels(def.modelsPath)), oldCommand);
      // Exact restore with the user's original --data-dir stays intact.
      assert.equal(await disablePiRoamFireworks({ modelsPath: def.modelsPath, dataDir: unrecordedDataDir }), "restored");
      assert.equal(await readFile(def.modelsPath, "utf8"), ORIGINAL);
    });
  });

  it("repoints a default Pi Roam config backed up in a recorded --data-dir without a failure note", async () => {
    await withTempHomeEnv("pi-roam-repoint-recorded-datadir", async (home) => {
      const def = await seed(home);
      const recordedDataDir = path.join(home, "recorded-roam-backups");
      const current = nexusPiRoamKeyCommand(home);
      const scriptPath = claudeKeyHelperParts(current).entry[0];
      const oldCommand = current.replace(scriptPath, path.join(home, "old", "nexus-key-export.mjs"));

      await on({ modelsPath: def.modelsPath, dataDir: recordedDataDir }, { keyCommand: oldCommand });
      await writeGlobalConfig(home, {
        harnesses: {
          [HARNESS.PI_ROAM]: {
            enabled: true,
            provider: "fireworks",
            customPaths: [{ dataDir: recordedDataDir }],
          },
        },
      });

      assert.deepEqual(await reapplyPiRoamKeyCommandOnUpgrade(home, { env: {} }), [PI_ROAM_KEY_COMMAND_MOVED_NOTE]);
      assert.equal(piRoamEntryKeyCommand(await readModels(def.modelsPath)), current);
      assert.equal(await disablePiRoamFireworks({ modelsPath: def.modelsPath, dataDir: recordedDataDir }), "restored");
      assert.equal(await readFile(def.modelsPath, "utf8"), ORIGINAL);
    });
  });

  it("preserves user JSONC comments, trailing commas, and formatting when repointing apiKey on upgrade", async () => {
    await withTempHomeEnv("pi-roam-repoint-jsonc", async (home) => {
      const def = await seed(home);
      const current = nexusPiRoamKeyCommand(home);
      const scriptPath = claudeKeyHelperParts(current).entry[0];
      const oldCommand = current.replace(scriptPath, path.join(home, "old", "nexus-key-export.mjs"));

      await on(def, { keyCommand: oldCommand });
      await writeGlobalConfig(home, { harnesses: { [HARNESS.PI_ROAM]: { enabled: true, provider: "fireworks" } } });

      const base = await readModels(def.modelsPath);
      const oldApiKey = `!${oldCommand}`;
      const currentApiKey = `!${current}`;
      const entryJson = JSON.stringify(base.providers[PI_ROAM_PROVIDER_ID], null, 4)
        .replace(
          `"apiKey": ${JSON.stringify(oldApiKey)},`,
          `"apiKey": ${JSON.stringify(oldApiKey)}, // keep inline comment`,
        )
        .split("\n")
        .map((line) => `    ${line}`)
        .join("\n");
      const commented = [
        "{",
        "  // comment mentioning \"apiKey\": \"!ignore-me\"",
        "  \"providers\": {",
        "    /* keep user provider */",
        `    "ollama": ${JSON.stringify(base.providers.ollama)},`,
        `    ${JSON.stringify(PI_ROAM_PROVIDER_ID)}: ${entryJson.trimStart()},`,
        "  },",
        "} // eof comment",
        "",
      ].join("\n");
      await writeFile(def.modelsPath, commented);

      assert.deepEqual(await reapplyPiRoamKeyCommandOnUpgrade(home, { env: {} }), [PI_ROAM_KEY_COMMAND_MOVED_NOTE]);
      const updatedRaw = await readFile(def.modelsPath, "utf8");
      const expectedRaw = commented.replace(
        `"apiKey": ${JSON.stringify(oldApiKey)}, // keep inline comment`,
        `"apiKey": ${JSON.stringify(currentApiKey)}, // keep inline comment`,
      );
      assert.equal(updatedRaw, expectedRaw);
      assert.equal(piRoamEntryKeyCommand(await readModels(def.modelsPath)), current);

      // Idempotent second pass keeps comments and bytes untouched.
      assert.deepEqual(await reapplyPiRoamKeyCommandOnUpgrade(home, { env: {} }), []);
      assert.equal(await readFile(def.modelsPath, "utf8"), expectedRaw);
    });
  });

  it("repoints through the exact snapshot backup when a fresh --data-dir also tracks the same models.json", async () => {
    await withTempHomeEnv("pi-roam-repoint-exact-owner", async (home) => {
      const def = await seed(home);
      const custom = { modelsPath: def.modelsPath, dataDir: path.join(home, "fresh-roam-backups") };
      const current = nexusPiRoamKeyCommand(home);
      const scriptPath = claudeKeyHelperParts(current).entry[0];
      const oldCommand = current.replace(scriptPath, path.join(home, "old", "nexus-key-export.mjs"));

      await on(def, { keyCommand: oldCommand });
      await on(custom, { keyCommand: oldCommand });
      await writeGlobalConfig(home, {
        harnesses: {
          [HARNESS.PI_ROAM]: {
            enabled: true,
            provider: "fireworks",
            customPaths: [{ dataDir: custom.dataDir }],
          },
        },
      });

      assert.equal(await inspectPiRoamBackup(def), "exact");
      assert.equal(await inspectPiRoamBackup(custom), "matching");

      assert.deepEqual(await reapplyPiRoamKeyCommandOnUpgrade(home, { env: {} }), [PI_ROAM_KEY_COMMAND_MOVED_NOTE]);
      assert.equal(piRoamEntryKeyCommand(await readModels(def.modelsPath)), current);
      assert.equal(await inspectPiRoamBackup(def), "exact");
      assert.equal(await inspectPiRoamBackup(custom), "matching");

      const uninstall = await runFireconnect(["uninstall", "--force"], {
        HOME: home,
        FIREWORKS_API_KEY: "",
        XDG_CONFIG_HOME: "",
      });
      assert.equal(uninstall.code, 0, uninstall.stderr);
      assert.equal(await readFile(def.modelsPath, "utf8"), ORIGINAL);
    });
  });

  itIfSymlinks("repoints both hard-linked Pi Roam models files with their own backups on upgrade", async () => {
    if (process.platform === "win32") return;
    await withTempHomeEnv("pi-roam-helper-repoint-hardlink", async (home) => {
      const def = await seed(home);
      const customModels = path.join(home, "custom-roam", "models.json");
      const customDataDir = path.join(home, "custom-roam-backups");
      await mkdir(path.dirname(customModels), { recursive: true });
      const custom = { modelsPath: customModels, dataDir: customDataDir };
      const current = nexusPiRoamKeyCommand(home);
      const oldScript = path.join(home, "old", "nexus-key-export.mjs");
      const oldCommand = current.replace(claudeKeyHelperParts(current).entry[0], oldScript);

      await on(def, { keyCommand: oldCommand });
      await writeFile(customModels, ORIGINAL);
      await on(custom, { keyCommand: oldCommand });
      await rm(customModels);
      await link(def.modelsPath, customModels);
      await writeGlobalConfig(home, {
        harnesses: {
          [HARNESS.PI_ROAM]: {
            enabled: true,
            provider: "fireworks",
            customPaths: [{ configPath: custom.modelsPath, dataDir: custom.dataDir }],
          },
        },
      });

      assert.deepEqual(await reapplyPiRoamKeyCommandOnUpgrade(home, { env: {} }), [PI_ROAM_KEY_COMMAND_MOVED_NOTE]);
      assert.equal(piRoamEntryKeyCommand(await readModels(def.modelsPath)), current);
      assert.equal(piRoamEntryKeyCommand(await readModels(custom.modelsPath)), current);
      assert.equal(await inspectPiRoamBackup(def), "exact");
      assert.equal(await inspectPiRoamBackup(custom), "exact");
      assert.equal(await disablePiRoamFireworks(def), "restored");
      assert.equal(await disablePiRoamFireworks(custom), "restored");
      assert.equal(await readFile(def.modelsPath, "utf8"), ORIGINAL);
      assert.equal(await readFile(custom.modelsPath, "utf8"), ORIGINAL);
    });
  });

  it("emits a reformat note when upgrade repoint falls back from JSONC patching to standard JSON", async () => {
    if (process.platform === "win32") return;
    await withTempHomeEnv("pi-roam-helper-repoint-jsonc-fallback", async (home) => {
      const def = await seed(home);
      const current = nexusPiRoamKeyCommand(home);
      const oldScript = path.join(home, "old", "nexus-key-export.mjs");
      const oldCommand = current.replace(claudeKeyHelperParts(current).entry[0], oldScript);

      await on(def, { keyCommand: oldCommand });
      const edited = (await readFile(def.modelsPath, "utf8")).replace(/^\{\n/, "{\n  // user note\n");
      await writeFile(def.modelsPath, edited);
      await writeGlobalConfig(home, {
        harnesses: { [HARNESS.PI_ROAM]: { enabled: true, provider: "fireworks" } },
      });

      const patchCalls = [];
      const notes = await reapplyPiRoamKeyCommandOnUpgrade(home, {
        env: {},
        patchJsonc: (raw, replacements) => {
          patchCalls.push({ raw, replacements });
          return null;
        },
      });
      assert.equal(patchCalls.length, 1);
      assert.equal(patchCalls[0].raw, edited);
      assert.deepEqual(patchCalls[0].replacements, [
        { path: ["providers", PI_ROAM_PROVIDER_ID, "apiKey"], value: piRoamApiKeyFromCommand(current) },
      ]);
      assert.equal(notes.length, 2);
      assert.equal(notes[0], PI_ROAM_KEY_COMMAND_MOVED_NOTE);
      assert.match(notes[1], /Reformatted .* as standard JSON.*JSONC comments couldn't be patched in place/);
      const written = await readFile(def.modelsPath, "utf8");
      assert.doesNotMatch(written, /\/\/ user note/);
      assert.equal(piRoamEntryKeyCommand(JSON.parse(written)), current);
    });
  });

  it("inspectPiRoamBackup distinguishes exact, snapshot after edit, and snapshot-free matching backups", async () => {
    await withTempHomeEnv("pi-roam-inspect-backup-ranks", async (home) => {
      const def = await seed(home);
      const custom = { modelsPath: def.modelsPath, dataDir: path.join(home, "fresh-roam-backups") };
      assert.equal(await inspectPiRoamBackup(def), "none");

      await on(def);
      await on(custom);
      assert.equal(await inspectPiRoamBackup(def), "exact");
      assert.equal(await inspectPiRoamBackup(custom), "matching");

      const edited = await readModels(def.modelsPath);
      edited.providers.extra = { baseUrl: "https://extra.example/v1", api: "openai-completions", models: [] };
      await writeFile(def.modelsPath, `${JSON.stringify(edited, null, 2)}\n`);

      assert.equal(await inspectPiRoamBackup(def), "snapshot");
      assert.equal(await inspectPiRoamBackup(custom), "matching");
    });
  });

  it("retirePiRoamBackup removes only a backup matching modelsPath and leaves absent or foreign backups alone", async () => {
    await withTempHomeEnv("pi-roam-retire-backup", async (home) => {
      const sharedDataDir = path.join(home, "shared-roam");
      const first = await seed(home);
      const firstPaths = { modelsPath: first.modelsPath, dataDir: sharedDataDir };
      const secondModels = path.join(home, "second-roam", "models.json");
      await mkdir(path.dirname(secondModels), { recursive: true });
      await writeFile(secondModels, ORIGINAL);
      const secondPaths = { modelsPath: secondModels, dataDir: sharedDataDir };

      await on(firstPaths);
      await on(secondPaths);

      assert.equal(await retirePiRoamBackup(firstPaths), true);
      assert.equal(await inspectPiRoamBackup(firstPaths), "none");
      assert.equal(await retirePiRoamBackup(firstPaths), false);
      assert.equal(await inspectPiRoamBackup(secondPaths), "exact");

      const firstBackup = piRoamBackupPath(sharedDataDir, firstPaths.modelsPath);
      await writeFile(firstBackup, JSON.stringify({ configPath: path.join(home, "other", "models.json") }), { mode: 0o600 });
      assert.equal(await retirePiRoamBackup(firstPaths), false);
      assert.ok((await stat(firstBackup)).isFile());

      await writeFile(firstBackup, "{not valid json", { mode: 0o600 });
      assert.equal(await retirePiRoamBackup(firstPaths), false);
      assert.ok((await stat(firstBackup)).isFile());
    });
  });

  itIfSymlinks("retirePiRoamBackup refuses to delete a backup whose target changed or lives behind symlinks", async () => {
    await withTempHomeEnv("pi-roam-retire-backup-symlink", async (home) => {
      const targetA = path.join(home, "dotfiles", "a-models.json");
      const targetB = path.join(home, "dotfiles", "b-models.json");
      const linkModels = piRoamModelsPath(home, "", { env: {} });
      const dataDir = path.join(home, "roam-data");
      await mkdir(path.dirname(targetA), { recursive: true });
      await mkdir(path.dirname(linkModels), { recursive: true });
      await writeFile(targetA, ORIGINAL);
      await writeFile(targetB, ORIGINAL);
      await symlink(targetA, linkModels);

      await on({ modelsPath: linkModels, dataDir });
      const backupFile = piRoamBackupPath(dataDir, linkModels);

      await unlink(linkModels);
      await symlink(targetB, linkModels);
      assert.equal(await retirePiRoamBackup({ modelsPath: linkModels, dataDir }), false);
      assert.ok((await stat(backupFile)).isFile());

      await unlink(linkModels);
      await symlink(targetA, linkModels);
      const linkedDataDir = path.join(home, "linked-data");
      await symlink(dataDir, linkedDataDir);
      assert.equal(await retirePiRoamBackup({ modelsPath: linkModels, dataDir: linkedDataDir }), false);
      assert.ok((await stat(backupFile)).isFile());

      assert.equal(await retirePiRoamBackup({ modelsPath: linkModels, dataDir }), true);
      assert.equal(await inspectPiRoamBackup({ modelsPath: linkModels, dataDir }), "none");
    });
  });
});
