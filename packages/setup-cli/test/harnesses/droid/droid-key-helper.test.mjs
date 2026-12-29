import { chmod, link, lstat, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DROID_NEXUS_ID_PREFIX,
  disableDroidFireworks,
  droidDataDir,
  droidHoldsKey,
  droidKeyHelperCommand,
  droidSettingsPath,
  enableDroidFireworks,
  inspectDroidBackup,
  parseDroidSettings,
  reapplyDroidKeyHelperOnUpgrade,
  refreshDroidGatewayKey,
  repointDroidKeyHelper,
} from "../../../lib/harnesses/droid/core.mjs";
import {
  DROID_KEY_HELPER_ENV,
  DROID_KEY_HELPER_FAILURE,
  DROID_KEY_HELPER_MIN_VERSION,
  DROID_KEY_HELPER_MOVED_NOTE,
  DROID_KEY_HELPER_NO_STORED_KEY,
  droidKeyHelperBlocker,
  droidKeyHelperNote,
  droidKeyHelperProblem,
  droidKeyHelperReadsHome,
  droidKeyHelperTargetHome,
  droidVersionCore,
  installedDroidBinaries,
  installedDroidVersions,
  isNexusDroidKeyHelper,
  nexusDroidKeyHelperCommand,
  planDroidKeyHelper,
} from "../../../lib/harnesses/droid/key-helper.mjs";
import { claudeKeyHelperCommand, claudeKeyHelperParts, claudeKeyHelperProblem, isRepointableKeyHelper } from "../../../lib/harnesses/claude/key-helper.mjs";
import { keyExportArgv } from "../../../lib/cli/path.mjs";
import { LEGACY_NODE_FINDER_STRICT_ONE_LINE_SCRIPT, NODE_FINDER_STRICT_ONE_LINE_SCRIPT, NODE_FINDER_STRICT_SCRIPT, WINDOWS_NODE_ENV_CLEAR } from "../../../lib/system/node-finder.mjs";
import { FIREWORKS_API_KEY_ENV_REF, writeGlobalConfig } from "../../../lib/config/global-config.mjs";
import { HARNESS } from "../../../lib/harness/id.mjs";
import { shellQuote } from "../../../lib/harness/context.mjs";
import droidAdapter from "../../../lib/harnesses/droid/index.mjs";
import { LIVE_KEY } from "../../../lib/keys/key-current.mjs";
import { itIfPosix, itIfSymlinks, runFireconnect, withTempHome, withTempHomeEnv } from "../../helpers.mjs";

const KEY = "fw_test_key_12345";
const CATALOG = ["auto", "accounts/fireworks/models/example-model-a"];
const ORIGINAL = '{\n  // mine\n  "model": "example-builtin-model"\n}\n';

async function seed(home) {
  const paths = { settingsPath: droidSettingsPath(home), dataDir: droidDataDir(home) };
  await mkdir(path.dirname(paths.settingsPath), { recursive: true });
  await writeFile(paths.settingsPath, ORIGINAL);
  await chmod(paths.settingsPath, 0o644);
  return paths;
}

function on(paths, extra = {}) {
  return enableDroidFireworks({
    ...paths,
    effectiveApiKey: KEY,
    catalogModelIds: CATALOG,
    catalogAvailable: true,
    ...extra,
  });
}

async function nexusRows(settingsPath) {
  const settings = parseDroidSettings(await readFile(settingsPath, "utf8"));
  return settings.customModels.filter((row) => row.id.startsWith(DROID_NEXUS_ID_PREFIX));
}

/** Stubs for planDroidKeyHelper: a new enough Droid, a stored key, a helper that prints it. */
function planDeps(overrides = {}) {
  return {
    home: "/home/example",
    effectiveKey: KEY,
    env: {},
    platform: "darwin",
    versions: async () => ["1.30.0"],
    exportKey: async () => KEY,
    command: () => "/bin/sh -c finder node /opt/nexus/bin/nexus-key-export.mjs key export --stored-only",
    runHelper: async () => KEY,
    ...overrides,
  };
}

describe("Factory Droid key helper plan", () => {
  it("reads Droid's version from its --version output", () => {
    assert.equal(droidVersionCore("1.30.0\n"), "1.30.0");
    assert.equal(droidVersionCore("droid v0.189.2 (abc)"), "0.189.2");
    assert.equal(droidVersionCore("unknown"), "");
  });

  it("uses the helper only when every Droid found is new enough", () => {
    assert.equal(droidKeyHelperBlocker({ versions: ["1.30.0"], env: {}, platform: "darwin" }), "");
    assert.equal(droidKeyHelperBlocker({ versions: [DROID_KEY_HELPER_MIN_VERSION], env: {}, platform: "linux" }), "");
    assert.equal(droidKeyHelperBlocker({ versions: [], env: {}, platform: "darwin" }), "unknown");
    assert.equal(droidKeyHelperBlocker({ versions: ["1.30.0", ""], env: {}, platform: "darwin" }), "unknown");
    // A known old one wins over an unreadable one.
    assert.equal(droidKeyHelperBlocker({ versions: ["", "0.188.9"], env: {}, platform: "darwin" }), "old");
    assert.equal(droidKeyHelperBlocker({ versions: ["1.30.0", "0.150.0"], env: {}, platform: "darwin" }), "old");
    assert.equal(droidKeyHelperBlocker({ versions: ["1.30.0"], env: { [DROID_KEY_HELPER_ENV]: "0" }, platform: "darwin" }), "disabled");
    assert.equal(droidKeyHelperBlocker({ versions: ["1.30.0"], env: {}, platform: "win32" }), "platform");
  });

  it("finds the droid command and Factory.app's bundled Droid", () => {
    const bundled = "/Applications/Factory.app/Contents/Resources/bin/droid";
    const found = installedDroidBinaries({
      home: "/home/example",
      env: {},
      platform: "darwin",
      exists: (file) => file === bundled,
      resolve: () => "/usr/local/bin/droid",
    });
    assert.deepEqual(found, ["/usr/local/bin/droid", bundled]);
    assert.deepEqual(installedDroidBinaries({ env: {}, platform: "linux", exists: () => true, resolve: () => "" }), []);
  });

  it("runs no Droid under NEXUS_TEST: the pinned version stands in", async () => {
    let ran = false;
    const binaries = () => {
      ran = true;
      return [];
    };
    assert.deepEqual(await installedDroidVersions({ env: { NEXUS_TEST: "1" }, binaries }), []);
    assert.deepEqual(await installedDroidVersions({ env: { NEXUS_TEST: "1", NEXUS_TEST_DROID_VERSION: "1.30.0" }, binaries }), ["1.30.0"]);
    assert.equal(ran, false);
  });

  it("returns the command when the helper prints the stored key", async () => {
    const plan = await planDroidKeyHelper(planDeps());
    assert.equal(plan.blocker, "");
    assert.match(plan.command, /nexus-key-export\.mjs/);
  });

  it("keeps the key in settings.json when the key store or the helper doesn't give it back", async () => {
    assert.equal((await planDroidKeyHelper(planDeps({ exportKey: async () => "" }))).blocker, "unstored");
    assert.equal((await planDroidKeyHelper(planDeps({ exportKey: async () => "fw_other_key" }))).blocker, "unstored");
    assert.equal((await planDroidKeyHelper(planDeps({ exportKey: async () => { throw new Error("locked"); } }))).blocker, "unstored");
    assert.equal((await planDroidKeyHelper(planDeps({ command: () => "" }))).blocker, "command");
    assert.equal((await planDroidKeyHelper(planDeps({ runHelper: async () => "" }))).blocker, "unverified");
    assert.equal((await planDroidKeyHelper(planDeps({ versions: async () => ["0.100.0"] }))).blocker, "old");
    assert.equal((await planDroidKeyHelper(planDeps({ versions: async () => [] }))).blocker, "unknown");
    assert.equal((await planDroidKeyHelper(planDeps({ env: { [DROID_KEY_HELPER_ENV]: "0" } }))).blocker, "disabled");
    for (const blocker of ["old", "unknown", "unstored", "shellenv", "unverified", "command", "platform"]) {
      assert.match(droidKeyHelperNote(blocker), /Kept the Fireworks key in Droid's settings\.json/);
    }
    assert.equal(droidKeyHelperNote(""), "");
    assert.match(droidKeyHelperNote("platform"), /Windows/);
    // Says why Droid wouldn't open the key store, without listing variables.
    assert.equal(droidKeyHelperNote("shellenv"), "Kept the Fireworks key in Droid's settings.json: Nexus's key store only "
      + "opens with key store settings from this shell's environment, which Droid started from Factory.app wouldn't have.");
    // Nothing ran when the command couldn't be built.
    assert.doesNotMatch(droidKeyHelperNote("command"), /couldn't print/);
  });

  it("calls a key that only reads with this shell's key store settings shellenv", async () => {
    // The export drops these settings itself, so the helper fails either way
    // and a direct read with and without them decides.
    const reads = [];
    const readStoredWith = async (_home, env) => {
      reads.push(Boolean(env.KEYRING_FILE_MASTER_KEY));
      return env.KEYRING_FILE_MASTER_KEY ? KEY : "";
    };
    const plan = await planDroidKeyHelper(planDeps({
      env: { KEYRING_FILE_MASTER_KEY: "x" },
      runHelper: async () => "",
      readStoredWith,
    }));
    assert.equal(plan.blocker, "shellenv");
    assert.deepEqual(reads, [true, false]);
    const other = await planDroidKeyHelper(planDeps({ env: { KEYRING_FILE_MASTER_KEY: "x" }, runHelper: async () => "", readStoredWith: async () => "" }));
    assert.equal(other.blocker, "unverified", "nothing opens with the shell settings either");
  });

  it("never rejects", async () => {
    const plan = await planDroidKeyHelper(planDeps({ versions: async () => { throw new Error("boom"); } }));
    assert.deepEqual(plan, { command: "", blocker: "command" });
  });
});

describe("Factory Droid rows with the key helper", () => {
  it("rows name the helper instead of the key; off restores bytes", async () => {
    await withTempHomeEnv("droid-helper", async (home) => {
      const paths = await seed(home);
      const helper = nexusDroidKeyHelperCommand(home);
      assert.ok(isNexusDroidKeyHelper(helper));
      // Droid refuses a helper command with a line break.
      assert.doesNotMatch(helper, /[\r\n]/);
      const result = await on(paths, { apiKeyHelper: helper });
      assert.equal(result.apiKeyMode, "helper");

      const raw = await readFile(paths.settingsPath, "utf8");
      assert.ok(!raw.includes(KEY), "settings.json holds no Fireworks key");
      const rows = await nexusRows(paths.settingsPath);
      assert.equal(rows.length, CATALOG.length);
      for (const row of rows) {
        assert.equal(row.apiKeyHelper, helper);
        assert.equal(Object.hasOwn(row, "apiKey"), false);
      }
      const settings = parseDroidSettings(raw);
      assert.equal(droidKeyHelperCommand(settings), helper);

      // Droid fetches the stored key itself: login has nothing to rewrite.
      assert.equal(await refreshDroidGatewayKey({ ...paths, fireworksKey: "fw_new_key_67890" }), false);
      assert.equal(await droidHoldsKey(paths.settingsPath, "fw_new_key_67890", { home }), true);
      // Without the home it reads, a helper isn't confirmed.
      assert.equal(await droidHoldsKey(paths.settingsPath, "fw_new_key_67890"), false);

      const ctx = { home, configPath: "", dataDir: "" };
      assert.equal(await droidAdapter.keyInUse(ctx), LIVE_KEY);
      assert.equal(await droidAdapter.keyFetchProblem(ctx), "");

      assert.equal(await disableDroidFireworks(paths), "restored");
      assert.equal(await readFile(paths.settingsPath, "utf8"), ORIGINAL);
    });
  });

  it("a later on without the helper puts the key back and drops the helper", async () => {
    await withTempHomeEnv("droid-helper-back", async (home) => {
      const paths = await seed(home);
      await on(paths, { apiKeyHelper: nexusDroidKeyHelperCommand(home) });
      const result = await on(paths);
      assert.equal(result.apiKeyMode, "literal");
      for (const row of await nexusRows(paths.settingsPath)) {
        assert.equal(row.apiKey, KEY);
        assert.equal(Object.hasOwn(row, "apiKeyHelper"), false);
      }
      assert.equal(await droidAdapter.keyInUse({ home, configPath: "", dataDir: "" }), KEY);
      assert.equal(await disableDroidFireworks(paths), "restored");
      assert.equal(await readFile(paths.settingsPath, "utf8"), ORIGINAL);
    });
  });

  it("a settings.json copied from another home isn't confirmed for this one's key", async () => {
    await withTempHomeEnv("droid-helper-copied", async (home) => {
      const paths = await seed(home);
      const other = path.join(home, "other-home");
      await on(paths, { apiKeyHelper: nexusDroidKeyHelperCommand(other) });
      assert.equal(await droidHoldsKey(paths.settingsPath, "fw_new_key_67890", { home }), false);
      assert.equal(await droidHoldsKey(paths.settingsPath, "fw_new_key_67890", { home: other }), true);
      assert.equal(await droidAdapter.keyInUse({ home, configPath: "", dataDir: "" }), null);
    });
  });

  it("a helper whose Node or script is gone isn't confirmed", () => {
    const helper = nexusDroidKeyHelperCommand("/home/example");
    assert.equal(droidKeyHelperReadsHome(helper, "/home/example", { problem: () => "" }), true);
    assert.equal(droidKeyHelperReadsHome(helper, "/home/example", { problem: () => "the Nexus script it runs is gone" }), false);
    assert.equal(droidKeyHelperReadsHome(helper, "", { problem: () => "" }), false);
    assert.equal(droidKeyHelperReadsHome("/usr/local/bin/mint-token.sh", "/home/example", { problem: () => "" }), false);
  });

  it("recognizes wrapped lean-exporter helpers while keeping target-home and probe checks strict", async () => {
    const valid = nexusDroidKeyHelperCommand("/home/example");
    assert.equal(isNexusDroidKeyHelper(valid), true);
    assert.equal(droidKeyHelperTargetHome(valid), path.resolve("/home/example"));
    assert.equal(isNexusDroidKeyHelper("/usr/local/bin/mint-token.sh"), false);
    assert.equal(isNexusDroidKeyHelper(""), false);

    const wrapper = "/home/u/bin/wrapper /opt/nexus/bin/nexus-key-export.mjs --home /h key export --stored-only";
    const envWrapper = "env FOO=1 /usr/local/bin/node /opt/nexus/bin/nexus-key-export.mjs --home /h key export --stored-only";
    const extraTail = "/usr/local/bin/node /opt/nexus/bin/nexus-key-export.mjs --home /h key export --stored-only --extra";
    const piped = "/usr/local/bin/node /opt/nexus/bin/nexus-key-export.mjs --home /h key export --stored-only | cat";
    for (const wrapped of [wrapper, envWrapper, extraTail, piped]) {
      assert.equal(isNexusDroidKeyHelper(wrapped), true, String(wrapped));
      assert.equal(droidKeyHelperTargetHome(wrapped), "", String(wrapped));
      assert.equal(droidKeyHelperReadsHome(wrapped, "/h"), false, String(wrapped));
    }
    for (const nonNexus of ["/usr/local/bin/mint-token.sh", "", null, undefined]) {
      assert.equal(isNexusDroidKeyHelper(nonNexus), false, String(nonNexus));
      assert.equal(droidKeyHelperTargetHome(nonNexus), "", String(nonNexus));
      assert.equal(droidKeyHelperReadsHome(nonNexus, "/h"), false, String(nonNexus));
    }
    assert.equal(droidKeyHelperProblem(wrapper), "");
    assert.equal(droidKeyHelperProblem(extraTail), "");
    assert.equal(claudeKeyHelperProblem(wrapper, { isExecutable: () => false, exists: () => false, hasNode: () => false }), "");
    assert.equal(claudeKeyHelperProblem(extraTail, { isExecutable: () => false, exists: () => false, hasNode: () => false }), "");
  });

  it("helper-mode status shows export hook label, warns on missing script or logout, and stays quiet on unreadable config", async () => {
    await withTempHome("droid-helper-cli-status", async (home) => {
      const paths = await seed(home);
      const env = { HOME: home, FIREWORKS_API_KEY: "" };
      assert.equal((await runFireconnect(["login", "--api-key", KEY], env)).code, 0);
      const helper = nexusDroidKeyHelperCommand(home);
      await on(paths, { apiKeyHelper: helper });

      const healthyJson = JSON.parse((await runFireconnect(["factory", "status", "--json"], env)).stdout);
      assert.equal(healthyJson.apiKeyMode, "helper");
      assert.equal(healthyJson.hasAuthToken, true);
      assert.equal(healthyJson.keyFetchProblem, "");

      // Keychain-free: status relies on config.json ref, never opening the secret store.
      const noStoreJson = JSON.parse((await runFireconnect(["factory", "status", "--json"], { ...env, NEXUS_KEY_STORAGE: "null" })).stdout);
      assert.equal(noStoreJson.hasAuthToken, true);
      assert.equal(noStoreJson.keyFetchProblem, "");

      // User-authored or wrapped helpers count as helper mode without Nexus keyFetchProblem checks.
      for (const customHelper of [
        "/usr/local/bin/mint-token.sh",
        "/home/u/bin/wrapper /opt/nexus/bin/nexus-key-export.mjs --home /h key export --stored-only",
      ]) {
        await on(paths, { apiKeyHelper: customHelper });
        const customJson = JSON.parse((await runFireconnect(["factory", "status", "--json"], env)).stdout);
        assert.equal(customJson.apiKeyMode, "helper", customHelper);
        assert.equal(customJson.hasAuthToken, true, customHelper);
        assert.equal(Object.hasOwn(customJson, "keyFetchProblem"), false, customHelper);
        const customHuman = await runFireconnect(["factory", "status"], env);
        assert.equal(customHuman.code, 0, customHuman.stderr);
        assert.match(customHuman.stdout, /Auth: custom key helper command/, customHelper);
        assert.doesNotMatch(customHuman.stdout, /nexus key export hook/, customHelper);
        assert.doesNotMatch(customHuman.stdout, /Auth: missing/, customHelper);
      }
      await on(paths, { apiKeyHelper: helper });

      const healthyHuman = await runFireconnect(["factory", "status"], env);
      assert.equal(healthyHuman.code, 0, healthyHuman.stderr);
      assert.match(healthyHuman.stdout, /Auth: nexus key export hook/);
      assert.doesNotMatch(healthyHuman.stdout, /can't fetch|holds no Fireworks key/);

      // Missing script surfaces in both --json and human status and reports unavailable auth.
      const scriptPath = claudeKeyHelperParts(helper).entry[0];
      const brokenHelper = helper.replace(scriptPath, path.join(home, "gone", "nexus-key-export.mjs"));
      await on(paths, { apiKeyHelper: brokenHelper });
      const brokenJson = JSON.parse((await runFireconnect(["factory", "status", "--json"], env)).stdout);
      assert.equal(brokenJson.hasAuthToken, false);
      assert.match(brokenJson.keyFetchProblem, /the Nexus script it runs .* is gone/);
      assert.match(brokenJson.keyFetchProblem, /Run `nexus factory on` to repair it/);
      const brokenHuman = await runFireconnect(["factory", "status"], env);
      assert.match(brokenHuman.stdout, /Auth: missing/);
      assert.match(brokenHuman.stdout, /the Nexus script it runs .* is gone/);

      // Terminal escape sequences in a helper script path are stripped from warnings.
      const ansiScript = path.join(home, "\u001b[2J\u001b]52;c;ZGF0YQ==\u0007", "nexus-key-export.mjs");
      const ansiHelper = `"${process.execPath}" "${ansiScript}" --home "${home}" key export --stored-only`;
      await on(paths, { apiKeyHelper: ansiHelper });
      const ansiJson = JSON.parse((await runFireconnect(["factory", "status", "--json"], env)).stdout);
      assert.match(ansiJson.keyFetchProblem, /the Nexus script it runs .* is gone/);
      assert.ok(!ansiJson.keyFetchProblem.includes("\u001b"));
      assert.ok(!ansiJson.keyFetchProblem.includes("\u0007"));
      const ansiHuman = await runFireconnect(["factory", "status"], { ...env, NO_COLOR: "1", FORCE_COLOR: "0" });
      assert.match(ansiHuman.stdout, /the Nexus script it runs .* is gone/);
      assert.ok(!ansiHuman.stdout.includes("\u001b"));
      assert.ok(!ansiHuman.stdout.includes("\u0007"));

      // Healthy helper after logout reports empty key store.
      await on(paths, { apiKeyHelper: helper });
      assert.equal((await runFireconnect(["logout"], env)).code, 0);
      const loggedOutJson = JSON.parse((await runFireconnect(["factory", "status", "--json"], env)).stdout);
      assert.equal(loggedOutJson.hasAuthToken, false);
      assert.equal(loggedOutJson.keyFetchProblem, DROID_KEY_HELPER_NO_STORED_KEY);
      const loggedOutHuman = await runFireconnect(["factory", "status"], env);
      assert.match(loggedOutHuman.stdout, /Auth: missing/);
      assert.match(loggedOutHuman.stdout, /holds no Fireworks key/);

      // Legacy env-ref in config.json is not a stored key the exporter reads.
      const configPath = path.join(home, ".nexus", "config.json");
      const cfg = JSON.parse(await readFile(configPath, "utf8"));
      await writeFile(configPath, JSON.stringify({ ...cfg, apiKey: FIREWORKS_API_KEY_ENV_REF }));
      const envRefJson = JSON.parse((await runFireconnect(["factory", "status", "--json"], env)).stdout);
      assert.equal(envRefJson.hasAuthToken, false);
      assert.match(envRefJson.keyFetchProblem, /holds no Fireworks key/);

      // Unreadable config.json omits the empty-store warning.
      await writeFile(configPath, "{ not json");
      const unreadableRun = await runFireconnect(["factory", "status", "--json"], env);
      assert.equal(unreadableRun.code, 0, unreadableRun.stderr);
      const unreadableJson = JSON.parse(unreadableRun.stdout);
      assert.equal(unreadableJson.hasAuthToken, true);
      assert.doesNotMatch(unreadableJson.keyFetchProblem ?? "", /holds no Fireworks key/);
    });
  });

  it("status and keyFetchProblem classify auth from the selected model when rows mix Nexus and custom helpers", async () => {
    await withTempHome("droid-helper-mixed-status", async (home) => {
      const paths = await seed(home);
      const env = { HOME: home, FIREWORKS_API_KEY: "" };
      assert.equal((await runFireconnect(["login", "--api-key", KEY], env)).code, 0);
      const helper = nexusDroidKeyHelperCommand(home);
      await on(paths, { apiKeyHelper: helper });

      const settings = parseDroidSettings(await readFile(paths.settingsPath, "utf8"));
      const otherRow = settings.customModels.find((row) => row.id === "custom:nexus/example-model-a");
      otherRow.apiKeyHelper = "/usr/local/bin/mint-token.sh";
      settings.model = "custom:nexus/auto";
      await writeFile(paths.settingsPath, JSON.stringify(settings, null, 2));
      assert.equal(droidKeyHelperCommand(settings), "");

      assert.equal((await runFireconnect(["logout"], env)).code, 0);
      const loggedOutRun = await runFireconnect(["factory", "status", "--json"], env);
      assert.equal(loggedOutRun.code, 0, loggedOutRun.stderr);
      const loggedOutJson = JSON.parse(loggedOutRun.stdout);
      assert.equal(loggedOutJson.apiKeyMode, "helper");
      assert.equal(loggedOutJson.hasAuthToken, false);
      assert.equal(loggedOutJson.keyFetchProblem, DROID_KEY_HELPER_NO_STORED_KEY);
      const loggedOutHuman = await runFireconnect(["factory", "status"], env);
      assert.equal(loggedOutHuman.code, 0, loggedOutHuman.stderr);
      assert.match(loggedOutHuman.stdout, /Auth: missing/);
      assert.match(loggedOutHuman.stdout, /holds no Fireworks key/);

      // Broken Nexus helper on the selected row still reports via keyFetchProblem even with another row on a custom helper.
      const scriptPath = claudeKeyHelperParts(helper).entry[0];
      const brokenHelper = helper.replace(scriptPath, path.join(home, "gone", "nexus-key-export.mjs"));
      const selectedRow = settings.customModels.find((row) => row.id === "custom:nexus/auto");
      selectedRow.apiKeyHelper = brokenHelper;
      await writeFile(paths.settingsPath, JSON.stringify(settings, null, 2));
      assert.match(await droidAdapter.keyFetchProblem({ home }), /the Nexus script it runs .* is gone/);

      // Selecting the custom-helper row uses that row's custom helper semantics instead.
      settings.model = "custom:nexus/example-model-a";
      await writeFile(paths.settingsPath, JSON.stringify(settings, null, 2));
      assert.equal(await droidAdapter.keyFetchProblem({ home }), "");
      const customSelectedRun = await runFireconnect(["factory", "status", "--json"], env);
      assert.equal(customSelectedRun.code, 0, customSelectedRun.stderr);
      const customSelectedJson = JSON.parse(customSelectedRun.stdout);
      assert.equal(customSelectedJson.apiKeyMode, "helper");
      assert.equal(customSelectedJson.hasAuthToken, true);
      assert.equal(Object.hasOwn(customSelectedJson, "keyFetchProblem"), false);
    });
  });

  it("status repair hints include custom --config-path and --data-dir for broken helpers", async () => {
    await withTempHomeEnv("droid-cli-custom-repair", async (home) => {
      const customSettings = path.join(home, "custom-droid", "settings.json");
      const customDataDir = path.join(home, "custom-droid-data");
      await mkdir(path.dirname(customSettings), { recursive: true });
      await writeFile(customSettings, ORIGINAL);
      const env = { HOME: home, FIREWORKS_API_KEY: "" };
      assert.equal((await runFireconnect(["login", "--api-key", KEY], env)).code, 0);

      const helper = nexusDroidKeyHelperCommand(home);
      const scriptPath = claudeKeyHelperParts(helper).entry[0];
      const brokenHelper = helper.replace(scriptPath, path.join(home, "gone", "nexus-key-export.mjs"));
      await on({ settingsPath: customSettings, dataDir: customDataDir }, { apiKeyHelper: brokenHelper });

      const expectedFlags = `--config-path ${shellQuote(customSettings)} --data-dir ${shellQuote(customDataDir)}`;
      const run = await runFireconnect(
        ["factory", "status", "--config-path", customSettings, "--data-dir", customDataDir, "--json"],
        env,
      );
      assert.equal(run.code, 0, run.stderr);
      const payload = JSON.parse(run.stdout);
      assert.equal(payload.hasAuthToken, false);
      assert.ok(
        payload.keyFetchProblem.includes(`Run \`nexus factory on ${expectedFlags}\` to repair it.`),
        payload.keyFetchProblem,
      );
    });
  });

  itIfPosix("status broken-helper repair hint falls back to generic guidance when --config-path has control chars", async () => {
    await withTempHomeEnv("droid-cli-custom-repair-ctrl", async (home) => {
      const ctrlSettings = path.join(home, "ctrl\u001b[2J", "settings.json");
      await mkdir(path.dirname(ctrlSettings), { recursive: true });
      await writeFile(ctrlSettings, ORIGINAL);
      const env = { HOME: home, FIREWORKS_API_KEY: "", NO_COLOR: "1", FORCE_COLOR: "0" };
      assert.equal((await runFireconnect(["login", "--api-key", KEY], env)).code, 0);

      const helper = nexusDroidKeyHelperCommand(home);
      const scriptPath = claudeKeyHelperParts(helper).entry[0];
      const brokenHelper = helper.replace(scriptPath, path.join(home, "gone", "nexus-key-export.mjs"));
      await on({ settingsPath: ctrlSettings, dataDir: droidDataDir(home) }, { apiKeyHelper: brokenHelper });

      const run = await runFireconnect(["factory", "status", "--config-path", ctrlSettings, "--json"], env);
      assert.equal(run.code, 0, run.stderr);
      const payload = JSON.parse(run.stdout);
      assert.equal(payload.hasAuthToken, false);
      assert.match(payload.keyFetchProblem, /Run `nexus factory on` with your original `--config-path` and, if used, `--data-dir` to repair it\./);
      assert.ok(!payload.keyFetchProblem.includes("\u001b"));
    });
  });

  it("repoints default and --config-path helpers silently on prefix move without downgrading to literal key", async () => {
    await withTempHomeEnv("droid-helper-repoint", async (home) => {
      const def = await seed(home);
      const custom = { settingsPath: path.join(home, "custom", "settings.json"), dataDir: path.join(home, "custom-backup") };
      await mkdir(path.dirname(custom.settingsPath), { recursive: true });
      await writeFile(custom.settingsPath, ORIGINAL);

      const current = nexusDroidKeyHelperCommand(home);
      const scriptPath = claudeKeyHelperParts(current).entry[0];
      const oldHelper = current.replace(scriptPath, path.join(home, "old", "nexus-key-export.mjs"));

      await on(def, { apiKeyHelper: oldHelper });
      await on(custom, { apiKeyHelper: oldHelper });
      await writeGlobalConfig(home, {
        harnesses: {
          [HARNESS.FACTORY]: {
            enabled: true,
            provider: "fireworks",
            customPaths: [{ configPath: custom.settingsPath, dataDir: custom.dataDir }],
          },
        },
      });

      const logged = [];
      const origLog = console.log;
      console.log = (...args) => logged.push(args.join(" "));
      let notes;
      try {
        notes = await reapplyDroidKeyHelperOnUpgrade(home, { env: {} });
      } finally {
        console.log = origLog;
      }

      assert.deepEqual(logged, [], "upgrade repoint must write zero stdout");
      assert.deepEqual(notes, [DROID_KEY_HELPER_MOVED_NOTE]);
      assert.match(notes[0], /Restart Droid to pick it up\./);

      for (const target of [def, custom]) {
        const raw = await readFile(target.settingsPath, "utf8");
        assert.ok(!raw.includes(KEY), "must never downgrade helper mode to plaintext apiKey");
        const rows = await nexusRows(target.settingsPath);
        assert.ok(rows.every((row) => row.apiKeyHelper === current && !Object.hasOwn(row, "apiKey")));
        assert.equal(await disableDroidFireworks(target), "restored");
        assert.equal(await readFile(target.settingsPath, "utf8"), ORIGINAL);
      }
    });
  });

  it("skips foreign --home, up-to-date, literal, non-Fireworks, and unbacked disabled configs", async () => {
    await withTempHomeEnv("droid-helper-repoint-skips", async (home) => {
      const def = await seed(home);
      const current = nexusDroidKeyHelperCommand(home);
      const scriptPath = claudeKeyHelperParts(current).entry[0];
      const otherHome = path.join(home, "other-home");
      const foreignHelper = nexusDroidKeyHelperCommand(otherHome).replace(scriptPath, path.join(home, "old", "nexus-key-export.mjs"));

      await on(def, { apiKeyHelper: foreignHelper });
      await writeGlobalConfig(home, { harnesses: { [HARNESS.FACTORY]: { enabled: true, provider: "fireworks" } } });
      assert.deepEqual(await reapplyDroidKeyHelperOnUpgrade(home, { env: {} }), []);
      assert.equal(droidKeyHelperCommand(parseDroidSettings(await readFile(def.settingsPath, "utf8"))), foreignHelper);

      await on(def, { apiKeyHelper: current });
      assert.deepEqual(await reapplyDroidKeyHelperOnUpgrade(home, { env: {} }), []);

      // NEXUS_TEST=1 and NEXUS_FACTORY_KEY_HELPER=0 skip rewriting stale helpers.
      const oldHelper = current.replace(scriptPath, path.join(home, "old", "nexus-key-export.mjs"));
      await on(def, { apiKeyHelper: oldHelper });
      assert.deepEqual(await reapplyDroidKeyHelperOnUpgrade(home, { env: { NEXUS_TEST: "1" } }), []);
      assert.deepEqual(await reapplyDroidKeyHelperOnUpgrade(home, { env: { [DROID_KEY_HELPER_ENV]: "0" } }), []);
      assert.equal(droidKeyHelperCommand(parseDroidSettings(await readFile(def.settingsPath, "utf8"))), oldHelper);

      // Unbacked file is never rewritten, even if a caller passes harnessEnabled.
      await rm(def.dataDir, { recursive: true, force: true });
      assert.equal(await repointDroidKeyHelper({ ...def, home, currentCommand: current }), false);
      assert.equal(await repointDroidKeyHelper({ ...def, home, currentCommand: current, harnessEnabled: true }), false);
      assert.equal(droidKeyHelperCommand(parseDroidSettings(await readFile(def.settingsPath, "utf8"))), oldHelper);

      // Non-Fireworks re-pointed row keeps its old apiKeyHelper untouched.
      await on(def, { apiKeyHelper: oldHelper });
      const repointedSettings = parseDroidSettings(await readFile(def.settingsPath, "utf8"));
      repointedSettings.customModels.find((row) => row.id === "custom:nexus/example-model-a").baseUrl = "https://other.example/v1";
      await writeFile(def.settingsPath, JSON.stringify(repointedSettings, null, 2));
      assert.equal(await repointDroidKeyHelper({ ...def, home, currentCommand: current }), true);
      const afterMixed = parseDroidSettings(await readFile(def.settingsPath, "utf8")).customModels;
      assert.equal(afterMixed.find((row) => row.id === "custom:nexus/auto").apiKeyHelper, current);
      assert.equal(afterMixed.find((row) => row.id === "custom:nexus/example-model-a").apiKeyHelper, oldHelper);

      // Literal key rows are left alone.
      await on(def);
      assert.deepEqual(await reapplyDroidKeyHelperOnUpgrade(home, { env: {} }), []);
    });
  });

  itIfSymlinks("repoints through a symlinked settings.json while keeping the symlink and exact off restore", async () => {
    await withTempHomeEnv("droid-helper-repoint-symlink", async (home) => {
      const def = { settingsPath: droidSettingsPath(home), dataDir: droidDataDir(home) };
      const real = path.join(home, "dotfiles", "settings.json");
      await mkdir(path.dirname(real), { recursive: true });
      await mkdir(path.dirname(def.settingsPath), { recursive: true });
      await writeFile(real, ORIGINAL);
      await symlink(real, def.settingsPath);

      const current = nexusDroidKeyHelperCommand(home);
      const scriptPath = claudeKeyHelperParts(current).entry[0];
      const oldHelper = current.replace(scriptPath, path.join(home, "old", "nexus-key-export.mjs"));
      await on(def, { apiKeyHelper: oldHelper });
      await writeGlobalConfig(home, { harnesses: { [HARNESS.FACTORY]: { enabled: true, provider: "fireworks" } } });

      assert.deepEqual(await reapplyDroidKeyHelperOnUpgrade(home, { env: {} }), [DROID_KEY_HELPER_MOVED_NOTE]);
      assert.ok((await lstat(def.settingsPath)).isSymbolicLink());
      assert.equal(droidKeyHelperCommand(parseDroidSettings(await readFile(real, "utf8"))), current);
      assert.equal(await disableDroidFireworks(def), "restored");
      assert.equal(await readFile(real, "utf8"), ORIGINAL);
    });
  });

  it("ignores corrupt settings.json when Droid was never connected, and returns failure note when connected", async () => {
    await withTempHomeEnv("droid-helper-repoint-corrupt", async (home) => {
      const def = { settingsPath: droidSettingsPath(home), dataDir: droidDataDir(home) };
      await mkdir(path.dirname(def.settingsPath), { recursive: true });
      await writeFile(def.settingsPath, "{ not json");
      assert.deepEqual(await reapplyDroidKeyHelperOnUpgrade(home, { env: {} }), []);

      await writeGlobalConfig(home, { harnesses: { [HARNESS.FACTORY]: { enabled: true, provider: "fireworks" } } });
      assert.deepEqual(await reapplyDroidKeyHelperOnUpgrade(home, { env: {} }), [DROID_KEY_HELPER_FAILURE]);
      assert.equal(await readFile(def.settingsPath, "utf8"), "{ not json");
    });
  });

  it("preserves user JSONC comments and formatting when repointing apiKeyHelper on upgrade", async () => {
    await withTempHomeEnv("droid-helper-repoint-jsonc", async (home) => {
      const def = await seed(home);
      const current = nexusDroidKeyHelperCommand(home);
      const scriptPath = claudeKeyHelperParts(current).entry[0];
      const oldHelper = current.replace(scriptPath, path.join(home, "old", "nexus-key-export.mjs"));

      await on(def, { apiKeyHelper: oldHelper });
      await writeGlobalConfig(home, { harnesses: { [HARNESS.FACTORY]: { enabled: true, provider: "fireworks" } } });

      const base = parseDroidSettings(await readFile(def.settingsPath, "utf8"));
      const commented = [
        "{",
        "  // user comment added after `on` mentioning \"apiKeyHelper\": \"leave-comment-alone\"",
        `  "model": ${JSON.stringify(base.model)},`,
        "  /* block comment before customModels */",
        "  \"customModels\": [",
        ...base.customModels.map((row, index) => {
          const comma = index < base.customModels.length - 1 ? "," : "";
          const serialized = JSON.stringify(row, null, 4)
            .replace(
              `"apiKeyHelper": ${JSON.stringify(oldHelper)},`,
              `"apiKeyHelper": ${JSON.stringify(oldHelper)}, // inline helper note`,
            )
            .split("\n")
            .map((line) => `    ${line}`)
            .join("\n");
          return `    // row ${index} note\n${serialized}${comma}`;
        }),
        "  ]",
        "} // eof note",
        "",
      ].join("\n");
      await writeFile(def.settingsPath, commented);

      assert.deepEqual(await reapplyDroidKeyHelperOnUpgrade(home, { env: {} }), [DROID_KEY_HELPER_MOVED_NOTE]);
      const updatedRaw = await readFile(def.settingsPath, "utf8");
      const expectedRaw = commented.replaceAll(
        `"apiKeyHelper": ${JSON.stringify(oldHelper)}, // inline helper note`,
        `"apiKeyHelper": ${JSON.stringify(current)}, // inline helper note`,
      );
      assert.equal(updatedRaw, expectedRaw);
      assert.equal(droidKeyHelperCommand(parseDroidSettings(updatedRaw)), current);

      // Idempotent second pass keeps comments and bytes untouched.
      assert.deepEqual(await reapplyDroidKeyHelperOnUpgrade(home, { env: {} }), []);
      assert.equal(await readFile(def.settingsPath, "utf8"), expectedRaw);
    });
  });

  it("repoints through the exact snapshot backup when a fresh --data-dir also tracks the same settings.json", async () => {
    await withTempHomeEnv("droid-helper-repoint-exact-owner", async (home) => {
      const def = await seed(home);
      const custom = { settingsPath: def.settingsPath, dataDir: path.join(home, "fresh-droid-backups") };
      const current = nexusDroidKeyHelperCommand(home);
      const scriptPath = claudeKeyHelperParts(current).entry[0];
      const oldHelper = current.replace(scriptPath, path.join(home, "old", "nexus-key-export.mjs"));

      await on(def, { apiKeyHelper: oldHelper });
      await on(custom, { apiKeyHelper: oldHelper });
      await writeGlobalConfig(home, {
        harnesses: {
          [HARNESS.FACTORY]: {
            enabled: true,
            provider: "fireworks",
            customPaths: [{ dataDir: custom.dataDir }],
          },
        },
      });

      assert.equal(await inspectDroidBackup(def), "exact");
      assert.equal(await inspectDroidBackup(custom), "matching");

      assert.deepEqual(await reapplyDroidKeyHelperOnUpgrade(home, { env: {} }), [DROID_KEY_HELPER_MOVED_NOTE]);
      const rows = await nexusRows(def.settingsPath);
      assert.ok(rows.every((row) => row.apiKeyHelper === current && !Object.hasOwn(row, "apiKey")));
      assert.equal(await inspectDroidBackup(def), "exact");
      assert.equal(await inspectDroidBackup(custom), "matching");

      const uninstall = await runFireconnect(["uninstall", "--force"], { HOME: home, FIREWORKS_API_KEY: "" });
      assert.equal(uninstall.code, 0, uninstall.stderr);
      assert.equal(await readFile(def.settingsPath, "utf8"), ORIGINAL);
    });
  });

  it("repoints through the snapshot backup when edited before a prefix move with a snapshot-free --data-dir", async () => {
    await withTempHomeEnv("droid-helper-repoint-snapshot-owner", async (home) => {
      const def = await seed(home);
      const custom = { settingsPath: def.settingsPath, dataDir: path.join(home, "fresh-droid-backups") };
      const current = nexusDroidKeyHelperCommand(home);
      const scriptPath = claudeKeyHelperParts(current).entry[0];
      const oldHelper = current.replace(scriptPath, path.join(home, "old", "nexus-key-export.mjs"));

      await on(def, { apiKeyHelper: oldHelper });
      await on(custom, { apiKeyHelper: oldHelper });
      await writeGlobalConfig(home, {
        harnesses: {
          [HARNESS.FACTORY]: {
            enabled: true,
            provider: "fireworks",
            customPaths: [{ dataDir: custom.dataDir }],
          },
        },
      });

      const edited = parseDroidSettings(await readFile(def.settingsPath, "utf8"));
      edited.autonomyLevel = "high";
      await writeFile(def.settingsPath, `${JSON.stringify(edited, null, 2)}\n`);

      assert.equal(await inspectDroidBackup(def), "snapshot");
      assert.equal(await inspectDroidBackup(custom), "matching");

      assert.deepEqual(await reapplyDroidKeyHelperOnUpgrade(home, { env: {} }), [DROID_KEY_HELPER_MOVED_NOTE]);
      assert.equal(droidKeyHelperCommand(parseDroidSettings(await readFile(def.settingsPath, "utf8"))), current);
      assert.equal(await inspectDroidBackup(def), "snapshot");

      const uninstall = await runFireconnect(["uninstall", "--force"], { HOME: home, FIREWORKS_API_KEY: "" });
      assert.equal(uninstall.code, 0, uninstall.stderr);
      const restored = JSON.parse(await readFile(def.settingsPath, "utf8"));
      assert.equal(restored.autonomyLevel, "high");
      assert.equal(restored.model, "example-builtin-model");
      assert.equal(restored.customModels, undefined);
    });
  });

  it("skips user-authored apiKeyHelper commands invoking nexus-key-export.mjs for the same home on upgrade", async () => {
    await withTempHomeEnv("droid-helper-repoint-custom-commands", async (home) => {
      const def = await seed(home);
      const current = nexusDroidKeyHelperCommand(home);
      const parts = claudeKeyHelperParts(current);
      const oldScript = path.join(home, "old", "nexus-key-export.mjs");
      const oldHelper = current.replace(parts.entry[0], oldScript);
      await writeGlobalConfig(home, {
        harnesses: { [HARNESS.FACTORY]: { enabled: true, provider: "fireworks" } },
      });

      const customHelpers = [
        `"${process.execPath}" "${oldScript}" --home "${home}" key export --stored-only`,
        `${oldHelper} --extra`,
        oldHelper.replace("key export --stored-only", "--verbose key export --stored-only"),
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
        customHelpers.push(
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

      for (const customHelper of customHelpers) {
        assert.notEqual(customHelper, current);
        await on(def, { apiKeyHelper: customHelper });
        assert.equal(
          await repointDroidKeyHelper({ ...def, home, currentCommand: current }),
          false,
          `repointDroidKeyHelper must skip: ${customHelper}`,
        );
        assert.deepEqual(
          await reapplyDroidKeyHelperOnUpgrade(home, { env: {} }),
          [],
          `reapplyDroidKeyHelperOnUpgrade must skip: ${customHelper}`,
        );
        const rows = await nexusRows(def.settingsPath);
        assert.ok(rows.every((row) => row.apiKeyHelper === customHelper), customHelper);
      }

      // Unbacked config with a user-authored command must also emit no missing-backup failure note.
      const directNode = customHelpers[0];
      await on(def, { apiKeyHelper: directNode });
      await rm(def.dataDir, { recursive: true, force: true });
      assert.deepEqual(await reapplyDroidKeyHelperOnUpgrade(home, { env: {} }), []);
      assert.ok((await nexusRows(def.settingsPath)).every((row) => row.apiKeyHelper === directNode));
    });
  });

  it("repoints only Nexus-shaped rows when mixed with a user-authored nexus-key-export.mjs row", async () => {
    await withTempHomeEnv("droid-helper-repoint-mixed-custom-row", async (home) => {
      const def = await seed(home);
      const current = nexusDroidKeyHelperCommand(home);
      const oldScript = path.join(home, "old", "nexus-key-export.mjs");
      const oldHelper = current.replace(claudeKeyHelperParts(current).entry[0], oldScript);
      const customDirectHelper = `"${process.execPath}" "${oldScript}" --home "${home}" key export --stored-only`;

      await on(def, { apiKeyHelper: oldHelper });
      const settings = parseDroidSettings(await readFile(def.settingsPath, "utf8"));
      settings.customModels.find((row) => row.id === "custom:nexus/example-model-a").apiKeyHelper = customDirectHelper;
      await writeFile(def.settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
      await writeGlobalConfig(home, {
        harnesses: { [HARNESS.FACTORY]: { enabled: true, provider: "fireworks" } },
      });

      assert.deepEqual(await reapplyDroidKeyHelperOnUpgrade(home, { env: {} }), [DROID_KEY_HELPER_MOVED_NOTE]);
      const rows = await nexusRows(def.settingsPath);
      assert.equal(rows.find((row) => row.id === "custom:nexus/auto").apiKeyHelper, current);
      assert.equal(rows.find((row) => row.id === "custom:nexus/example-model-a").apiKeyHelper, customDirectHelper);
    });
  });

  itIfPosix("repoints legitimate older Nexus one-line finder scripts and removed Node binaries on upgrade", async () => {
    await withTempHomeEnv("droid-helper-repoint-legacy-finder", async (home) => {
      const def = await seed(home);
      const current = nexusDroidKeyHelperCommand(home);
      const parts = claudeKeyHelperParts(current);
      const legacyHelper = claudeKeyHelperCommand(home, {
        argv: (target, options) => {
          const { command, args } = keyExportArgv(target, { ...options, strict: true, oneLine: true });
          return { command, args: [args[0], LEGACY_NODE_FINDER_STRICT_ONE_LINE_SCRIPT, ...args.slice(2)] };
        },
      });
      assert.notEqual(legacyHelper, current);
      assert.equal(claudeKeyHelperParts(legacyHelper).script, LEGACY_NODE_FINDER_STRICT_ONE_LINE_SCRIPT);

      await on(def, { apiKeyHelper: legacyHelper });
      await writeGlobalConfig(home, {
        harnesses: { [HARNESS.FACTORY]: { enabled: true, provider: "fireworks" } },
      });
      assert.deepEqual(await reapplyDroidKeyHelperOnUpgrade(home, { env: {} }), [DROID_KEY_HELPER_MOVED_NOTE]);
      assert.equal(droidKeyHelperCommand(parseDroidSettings(await readFile(def.settingsPath, "utf8"))), current);
      assert.equal(await disableDroidFireworks(def), "restored");
      assert.equal(await readFile(def.settingsPath, "utf8"), ORIGINAL);

      // A removed Node path in a valid Nexus helper is repointed when nodeExists reports it gone.
      const removedNodeHelper = claudeKeyHelperCommand(home, {
        argv: (target, options) => keyExportArgv(target, {
          ...options,
          execPath: "/gone/nvm/v22.0.0/bin/node",
          strict: true,
          oneLine: true,
        }),
      });
      assert.equal(claudeKeyHelperParts(removedNodeHelper).node, "/gone/nvm/v22.0.0/bin/node");
      await on(def, { apiKeyHelper: removedNodeHelper });
      assert.deepEqual(
        await reapplyDroidKeyHelperOnUpgrade(home, { env: {}, nodeExists: (file) => file === parts.node }),
        [DROID_KEY_HELPER_MOVED_NOTE],
      );
      assert.equal(droidKeyHelperCommand(parseDroidSettings(await readFile(def.settingsPath, "utf8"))), current);
    });
  });

  itIfPosix("repoints both hard-linked Droid settings files with their own backups on upgrade", async () => {
    await withTempHomeEnv("droid-helper-repoint-hardlink", async (home) => {
      const def = await seed(home);
      const customSettings = path.join(home, "custom-droid", "settings.json");
      const customDataDir = path.join(home, "custom-droid-backups");
      await mkdir(path.dirname(customSettings), { recursive: true });
      await link(def.settingsPath, customSettings);
      const custom = { settingsPath: customSettings, dataDir: customDataDir };
      const current = nexusDroidKeyHelperCommand(home);
      const oldScript = path.join(home, "old", "nexus-key-export.mjs");
      const oldHelper = current.replace(claudeKeyHelperParts(current).entry[0], oldScript);

      await on(def, { apiKeyHelper: oldHelper });
      await writeFile(customSettings, ORIGINAL);
      await on(custom, { apiKeyHelper: oldHelper });
      await rm(customSettings);
      await link(def.settingsPath, customSettings);
      await writeGlobalConfig(home, {
        harnesses: {
          [HARNESS.FACTORY]: {
            enabled: true,
            provider: "fireworks",
            customPaths: [{ configPath: custom.settingsPath, dataDir: custom.dataDir }],
          },
        },
      });

      assert.deepEqual(await reapplyDroidKeyHelperOnUpgrade(home, { env: {} }), [DROID_KEY_HELPER_MOVED_NOTE]);
      assert.equal(droidKeyHelperCommand(parseDroidSettings(await readFile(def.settingsPath, "utf8"))), current);
      assert.equal(droidKeyHelperCommand(parseDroidSettings(await readFile(custom.settingsPath, "utf8"))), current);
      assert.equal(await inspectDroidBackup(def), "exact");
      assert.equal(await inspectDroidBackup(custom), "exact");
      assert.equal(await disableDroidFireworks(def), "restored");
      assert.equal(await disableDroidFireworks(custom), "restored");
      assert.equal(await readFile(def.settingsPath, "utf8"), ORIGINAL);
      assert.equal(await readFile(custom.settingsPath, "utf8"), ORIGINAL);
    });
  });

  itIfPosix("emits a reformat note when upgrade repoint falls back from JSONC patching to standard JSON", async () => {
    await withTempHomeEnv("droid-helper-repoint-jsonc-fallback", async (home) => {
      const def = await seed(home);
      const current = nexusDroidKeyHelperCommand(home);
      const oldScript = path.join(home, "old", "nexus-key-export.mjs");
      const oldHelper = current.replace(claudeKeyHelperParts(current).entry[0], oldScript);

      await on(def, { apiKeyHelper: oldHelper });
      const edited = (await readFile(def.settingsPath, "utf8")).replace(/^\{\n/, "{\n  // user note\n");
      await writeFile(def.settingsPath, edited);
      await writeGlobalConfig(home, {
        harnesses: { [HARNESS.FACTORY]: { enabled: true, provider: "fireworks" } },
      });

      const patchCalls = [];
      const notes = await reapplyDroidKeyHelperOnUpgrade(home, {
        env: {},
        patchJsonc: (raw, replacements) => {
          patchCalls.push({ raw, replacements });
          return null;
        },
      });
      assert.equal(patchCalls.length, 1);
      assert.equal(patchCalls[0].raw, edited);
      assert.deepEqual(patchCalls[0].replacements, [
        { path: ["customModels", 0, "apiKeyHelper"], value: current },
        { path: ["customModels", 1, "apiKeyHelper"], value: current },
      ]);
      assert.equal(notes.length, 2);
      assert.equal(notes[0], DROID_KEY_HELPER_MOVED_NOTE);
      assert.match(notes[1], /Reformatted .* as standard JSON.*JSONC comments couldn't be patched in place/);
      const written = await readFile(def.settingsPath, "utf8");
      assert.doesNotMatch(written, /\/\/ user note/);
      assert.equal(droidKeyHelperCommand(JSON.parse(written)), current);
    });
  });

  it("isRepointableKeyHelper validates Windows env-clear helpers and rejects direct node.exe or UNC paths", () => {
    const winHome = "C:\\Users\\Example";
    const winCurrent = `${WINDOWS_NODE_ENV_CLEAR}"C:\\Program Files\\nodejs\\node.exe" "C:\\nexus\\bin\\nexus-key-export.mjs" --home "${winHome}" key export --stored-only`;
    const winOld = `${WINDOWS_NODE_ENV_CLEAR}"C:\\Program Files\\nodejs\\node.exe" "C:\\old\\nexus-key-export.mjs" --home "${winHome}" key export --stored-only`;
    const winNodejs = `${WINDOWS_NODE_ENV_CLEAR}"C:\\Program Files\\nodejs\\nodejs.exe" "C:\\old\\nexus-key-export.mjs" --home "${winHome}" key export --stored-only`;
    const winDirect = `"C:\\Program Files\\nodejs\\node.exe" "C:\\old\\nexus-key-export.mjs" --home "${winHome}" key export --stored-only`;
    const winUnc = `${WINDOWS_NODE_ENV_CLEAR}"C:\\Program Files\\nodejs\\node.exe" "\\\\server\\share\\nexus-key-export.mjs" --home "${winHome}" key export --stored-only`;
    assert.equal(isRepointableKeyHelper(winOld, winCurrent, winHome), true);
    assert.equal(isRepointableKeyHelper(winNodejs, winCurrent, winHome), true);
    assert.equal(isRepointableKeyHelper(winDirect, winCurrent, winHome), false);
    assert.equal(isRepointableKeyHelper(winUnc, winCurrent, winHome), false);
  });
});
