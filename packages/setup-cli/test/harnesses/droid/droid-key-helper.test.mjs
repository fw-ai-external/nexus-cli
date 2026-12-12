import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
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
  parseDroidSettings,
  refreshDroidGatewayKey,
} from "../../../lib/harnesses/droid/core.mjs";
import {
  DROID_KEY_HELPER_ENV,
  DROID_KEY_HELPER_MIN_VERSION,
  droidKeyHelperBlocker,
  droidKeyHelperNote,
  droidKeyHelperReadsHome,
  droidVersionCore,
  installedDroidBinaries,
  installedDroidVersions,
  isNexusDroidKeyHelper,
  nexusDroidKeyHelperCommand,
  planDroidKeyHelper,
} from "../../../lib/harnesses/droid/key-helper.mjs";
import droidAdapter from "../../../lib/harnesses/droid/index.mjs";
import { LIVE_KEY } from "../../../lib/keys/key-current.mjs";
import { withTempHomeEnv } from "../../helpers.mjs";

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

  it("only the lean key export counts as Nexus's helper", async () => {
    assert.equal(isNexusDroidKeyHelper("/usr/local/bin/mint-token.sh"), false);
    assert.equal(isNexusDroidKeyHelper(""), false);
  });
});
