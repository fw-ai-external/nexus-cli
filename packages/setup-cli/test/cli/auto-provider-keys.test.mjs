import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { globalConfigPath, writeGlobalConfig } from "../../lib/config/global-config.mjs";
import { parse, stringify } from "yaml";
import {
  deepseekBackupPath, deepseekDataDir, deepseekHomePatchPath, deepseekNexusProfile,
  patchDeepseekFireworksSettings, patchDeepseekProfilePatchEntries, removeDeepseekSavedProviderKeys,
} from "../../lib/harnesses/deepseek/core.mjs";
import { piModelsPath } from "../../lib/harnesses/pi/core.mjs";
import { copilotProvidersPath } from "../../lib/harnesses/copilot-cli/config.mjs";
import { runFireconnect, seedKeychainConfig, splitLoginArgs, withTempHome, withTempHomeEnv } from "../helpers.mjs";

const FW_KEY = "fw_test_key_12345";
const ANTHROPIC_KEY = "sk-ant-example-auto-0000";
const OPENAI_KEY = "sk-proj-example-auto-0000";

const VSCODE_PLAINTEXT = { NEXUS_VSCODE_SECRET_PLAINTEXT: "1" };

function env(home, extra = {}) {
  return {
    HOME: home,
    FIREWORKS_API_KEY: "",
    ANTHROPIC_API_KEY: "",
    OPENAI_API_KEY: "",
    ...extra,
  };
}

async function ok(home, args, extra) {
  const { login, rest } = splitLoginArgs(args);
  if (login) {
    const seed = await runFireconnect(login, env(home, extra));
    assert.equal(seed.code, 0, seed.stderr);
  }
  const result = await runFireconnect(rest, env(home, extra));
  assert.equal(result.code, 0, result.stderr);
  return result;
}

describe("provider keys for Nexus Auto, saved with nexus auto", () => {
  it("saves both keys to config.json and reports where they apply", async () => {
    await withTempHome("auto-keys-save-", async (home) => {
      const result = await ok(home, ["auto", "--anthropic-api-key", ANTHROPIC_KEY, "--openai-api-key", OPENAI_KEY]);
      assert.match(result.stdout, /Saved the Anthropic key for Nexus Auto/);
      assert.match(result.stdout, /Nexus Auto sends it from Claude Desktop, OpenCode, Codex, Pi, VS Code, Copilot CLI, DeepSeek Harness/);
      assert.match(result.stdout, /Claude Code uses its own sign-in for these turns/);
      assert.match(result.stdout, /Nexus Auto sends it from Claude Code, Claude Desktop, OpenCode, Pi, VS Code, Copilot CLI, DeepSeek Harness/);
      assert.match(result.stdout, /Codex uses its own sign-in for these turns/);
      const config = JSON.parse(await readFile(globalConfigPath(home), "utf8"));
      assert.equal(config.anthropicApiKey, ANTHROPIC_KEY);
      assert.equal(config.openaiApiKey, OPENAI_KEY);

      const status = await ok(home, ["auto", "--json"]);
      assert.deepEqual(JSON.parse(status.stdout).keys, { anthropic: true, openai: true });
    });
  });

  it("a bare provider-key flag without a TTY asks for a value instead of reading argv", async () => {
    await withTempHome("auto-keys-bare-flag-", async (home) => {
      const result = await runFireconnect(["auto", "--anthropic-api-key"], env(home));
      assert.notEqual(result.code, 0);
      assert.match(result.stderr, /--anthropic-api-key requires a value/);
    });
  });

  it("shows account Provider Keys on the auto screen, next to local keys", async () => {
    await withTempHome("auto-keys-provider-keys-", async (home) => {
      await seedKeychainConfig(home, "fw_providerkeys_test");
      const result = await ok(home, ["auto"]);
      assert.match(result.stdout, /Local keys \(this machine\):/);
      assert.match(result.stdout, /Provider Keys \(your Fireworks account\):/);
      assert.match(result.stdout, /Anthropic: Connected \(sk-ant-••••2kAA\), covers every harness/);
      assert.match(result.stdout, /OpenAI: +Not connected/);
      assert.match(result.stdout, /Manage keys: https:\/\/app\.fireworks\.ai\/settings\/provider-keys/);

      const json = JSON.parse((await ok(home, ["auto", "--json"])).stdout);
      assert.equal(json.providerKeys.outcome, "ok");
      assert.equal(json.providerKeys.anthropic.state, "connected");
      assert.equal(json.providerKeys.openai.state, "not-connected");
    });
  });

  it("a connected Provider Key does not block saving a local key; the local key overrides it", async () => {
    await withTempHome("auto-keys-connected-override-", async (home) => {
      await seedKeychainConfig(home, "fw_providerkeys_test");
      const saved = await ok(
        home,
        ["auto", "--anthropic-api-key", ANTHROPIC_KEY],
      );
      assert.match(saved.stdout, /Saved the Anthropic key for Nexus Auto/);
      const config = JSON.parse(await readFile(globalConfigPath(home), "utf8"));
      assert.equal(config.anthropicApiKey, ANTHROPIC_KEY);

      const result = await ok(home, ["auto"]);
      assert.match(result.stdout, /Anthropic key: +saved/);
      assert.match(result.stdout, /Anthropic: Connected \(sk-ant-••••2kAA\), covers every harness/);
      assert.match(result.stdout, /A saved local key overrides the Provider Key for that provider\./);
    });
  });

  it("shows Provider Keys as not enabled when the account has not enabled them", async () => {
    await withTempHome("auto-keys-provider-keys-off-", async (home) => {
      await seedKeychainConfig(home, "fw_providerkeys-not-enabled_test");
      const result = await ok(home, ["auto"]);
      assert.match(result.stdout, /Anthropic: Not enabled on this account/);
      assert.match(result.stdout, /OpenAI: +Not enabled on this account/);
    });
  });

  it("signed-out auto screen still renders, with a sign-in note for Provider Keys", async () => {
    await withTempHome("auto-keys-provider-keys-signed-out-", async (home) => {
      const result = await ok(home, ["auto"]);
      assert.match(result.stdout, /Anthropic: Sign in to see status/);
      assert.match(result.stdout, /OpenAI: +Sign in to see status/);
    });
  });

  it("pi: a saved key lands on the Fireworks provider headers and survives a plain re-on", async () => {
    await withTempHome("auto-keys-pi-", async (home) => {
      await mkdir(path.join(home, ".pi/agent"), { recursive: true });
      await ok(home, ["auto", "--anthropic-api-key", ANTHROPIC_KEY, "--openai-api-key", OPENAI_KEY]);
      await ok(home, ["pi", "on", "--api-key", FW_KEY]);
      const headers = () => readFile(piModelsPath(home), "utf8")
        .then((raw) => JSON.parse(raw).providers.fireworks.headers);
      assert.equal((await headers())["x-anthropic-api-key"], ANTHROPIC_KEY);
      assert.equal((await headers())["x-openai-api-key"], OPENAI_KEY);

      await ok(home, ["pi", "on", "--api-key", FW_KEY]);
      assert.equal((await headers())["x-anthropic-api-key"], ANTHROPIC_KEY);
    });
  });

  it("deepseek: a saved key lands on the dsh provider headers, and --unset removes it", async () => {
    await withTempHome("auto-keys-deepseek-", async (home) => {
      await mkdir(path.join(home, ".dsh"), { recursive: true });
      await ok(home, ["auto", "--anthropic-api-key", ANTHROPIC_KEY]);
      await ok(home, ["deepseek", "on", "--api-key", FW_KEY]);
      const settingsPath = path.join(home, ".dsh/nexus/profiles/nexus/cordis.patch.yml");
      assert.match(await readFile(settingsPath, "utf8"), new RegExp(`x-anthropic-api-key: ${ANTHROPIC_KEY}`));

      const unset = await ok(home, ["auto", "--unset", "anthropic-api-key"]);
      assert.match(unset.stdout, /Removed the saved Anthropic key from DeepSeek Harness/);
      assert.doesNotMatch(await readFile(settingsPath, "utf8"), /x-anthropic-api-key/);
    });
  });

  it("deepseek: reconnect repairs a missing credentials entry without dropping local provider keys", async () => {
    await withTempHome("auto-keys-deepseek-repair-", async (home) => {
      await ok(home, ["deepseek", "on", "--api-key", FW_KEY]);
      const profile = deepseekNexusProfile(path.join(home, ".dsh", "settings.yaml"));
      const entries = parse(await readFile(profile.patchPath, "utf8")).filter(({ id }) => id !== "credentials");
      entries.find(({ id }) => id === "llm-pi-ai").config.providers.fireworks.headers = {
        "x-anthropic-api-key": ANTHROPIC_KEY,
      };
      await writeFile(profile.patchPath, stringify(entries));
      await ok(home, ["deepseek", "on", "--api-key", FW_KEY]);
      const repaired = parse(await readFile(profile.patchPath, "utf8"));
      assert.equal(repaired.find(({ id }) => id === "credentials").config.path, profile.credentialsPath);
      assert.equal(repaired.find(({ id }) => id === "llm-pi-ai").config.providers.fireworks.headers["x-anthropic-api-key"], ANTHROPIC_KEY);
    });
  });

  it("deepseek: --unset warns about headers in an unmarked Nexus profile", async () => {
    await withTempHome("auto-keys-deepseek-unmarked-", async (home) => {
      await ok(home, ["auto", "--anthropic-api-key", ANTHROPIC_KEY]);
      await ok(home, ["deepseek", "on", "--api-key", FW_KEY]);
      const profile = deepseekNexusProfile(path.join(home, ".dsh", "settings.yaml"));
      const raw = await readFile(profile.patchPath, "utf8");
      await unlink(profile.ownerPath);
      const unset = await ok(home, ["auto", "--unset", "anthropic-api-key"]);
      assert.match(unset.stdout, /Cannot verify ownership of provider-key headers in the Nexus DeepSeek profile/);
      assert.equal(await readFile(profile.patchPath, "utf8"), raw);
    });
  });

  it("deepseek: --unset warns when the Nexus profile's Fireworks reference has changed", async () => {
    await withTempHome("auto-keys-deepseek-reference-", async (home) => {
      await mkdir(path.join(home, ".dsh"), { recursive: true });
      await ok(home, ["auto", "--anthropic-api-key", ANTHROPIC_KEY]);
      await ok(home, ["deepseek", "on", "--api-key", FW_KEY]);
      const patch = path.join(home, ".dsh/nexus/profiles/nexus/cordis.patch.yml");
      const raw = (await readFile(patch, "utf8")).replace("NEXUS_DSH_FIREWORKS_API_KEY", "USER_FIREWORKS_API_KEY");
      await writeFile(patch, raw);
      const unset = await ok(home, ["auto", "--unset", "anthropic-api-key"]);
      assert.match(unset.stdout, /Cannot verify ownership of provider-key headers in the Nexus DeepSeek profile/);
      assert.equal(await readFile(patch, "utf8"), raw);
      for (const args of [["deepseek", "off"], ["uninstall", "--force"]]) {
        const off = await runFireconnect(args, env(home));
        assert.notEqual(off.code, 0);
        assert.match(off.stderr + off.stdout, /Cannot verify ownership of provider-key headers in the Nexus DeepSeek profile/);
        assert.equal(await readFile(patch, "utf8"), raw);
      }
    });
  });

  it("deepseek: --unset clears every verified scoped Fireworks entry", async () => {
    await withTempHome("auto-keys-deepseek-duplicate-", async (home) => {
      await ok(home, ["auto", "--anthropic-api-key", ANTHROPIC_KEY]);
      await ok(home, ["deepseek", "on", "--api-key", FW_KEY]);
      const profile = deepseekNexusProfile(path.join(home, ".dsh", "settings.yaml"));
      const entries = parse(await readFile(profile.patchPath, "utf8"));
      entries.push(structuredClone(entries.find(({ id }) => id === "llm-pi-ai")));
      await writeFile(profile.patchPath, stringify(entries));
      const unset = await ok(home, ["auto", "--unset", "anthropic-api-key"]);
      assert.match(unset.stdout, /Removed the saved Anthropic key from DeepSeek Harness/);
      assert.doesNotMatch(await readFile(profile.patchPath, "utf8"), /x-anthropic-api-key/i);
    });
  });

  it("deepseek: --unset preserves headers on a scoped entry pointing at a custom endpoint", async () => {
    await withTempHome("auto-keys-deepseek-custom-endpoint-", async (home) => {
      await ok(home, ["auto", "--anthropic-api-key", ANTHROPIC_KEY]);
      await ok(home, ["deepseek", "on", "--api-key", FW_KEY]);
      const profile = deepseekNexusProfile(path.join(home, ".dsh", "settings.yaml"));
      const entries = parse(await readFile(profile.patchPath, "utf8"));
      const custom = structuredClone(entries.find(({ id }) => id === "llm-pi-ai"));
      custom.config.providers.fireworks.baseURL = "https://example.com/inference/v1";
      await writeFile(profile.patchPath, stringify([...entries, custom]));
      const unset = await ok(home, ["auto", "--unset", "anthropic-api-key"]);
      assert.match(unset.stdout, /Cannot verify ownership of provider-key headers in the Nexus DeepSeek profile/);
      const remaining = parse(await readFile(profile.patchPath, "utf8")).filter(({ id }) => id === "llm-pi-ai");
      assert.equal(remaining[0].config.providers.fireworks.headers?.["x-anthropic-api-key"], undefined);
      assert.deepEqual(remaining[1], custom);
      const raw = await readFile(profile.patchPath, "utf8");
      for (const args of [["deepseek", "off"], ["uninstall", "--force"]]) {
        const off = await runFireconnect(args, env(home));
        assert.notEqual(off.code, 0);
        assert.match(off.stderr, /Cannot verify ownership of the edited Fireworks route/);
        assert.equal(await readFile(profile.patchPath, "utf8"), raw);
      }
    });
  });

  for (const kind of ["settings", "patch", "duplicate patch", "edited settings", "edited patch"]) it(`deepseek: --unset reports unverified legacy headers in ${kind}`, async () => {
    await withTempHomeEnv("auto-keys-deepseek-unverified-legacy-", async (home) => {
      const settingsPath = path.join(home, ".dsh", "settings.yaml");
      const dataDir = deepseekDataDir(home);
      const patchPath = deepseekHomePatchPath(settingsPath);
      const options = { modelId: "auto", headers: { "X-Anthropic-Api-Key": ANTHROPIC_KEY } };
      const patch = patchDeepseekProfilePatchEntries([], options);
      const file = kind.endsWith("settings") ? settingsPath : patchPath;
      const raw = kind === "duplicate patch"
        ? stringify([...patch, structuredClone(patch.find(({ id }) => id === "llm-pi-ai"))])
        : stringify(file === settingsPath ? patchDeepseekFireworksSettings({}, options) : patch)
          .replace("FIREWORKS_API_KEY", "USER_FIREWORKS_API_KEY")
          .replace(/https:\/\/[^\s]+/u, (url) => kind.startsWith("edited") ? "https://example.invalid/v1" : url);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, raw);
      if (kind === "duplicate patch") {
        await mkdir(dataDir, { recursive: true });
        await writeFile(deepseekBackupPath(dataDir, settingsPath), JSON.stringify({
          profilePatchSnapshots: { [patchPath]: { existed: false, raw: "" } },
        }));
      }
      await assert.rejects(removeDeepseekSavedProviderKeys({ settingsPath, dataDir, headerNames: ["x-anthropic-api-key"] }),
        /Cannot verify ownership of legacy DeepSeek provider-key headers/);
      assert.equal(await readFile(file, "utf8"), raw);
    });
  });

  for (const registered of [true, false]) it(`deepseek: --unset removes provider keys from snapshot-attributed legacy routes (${registered ? "registered" : "unregistered"})`, async () => {
    await withTempHomeEnv("auto-keys-deepseek-legacy-", async (home) => {
      const dshHome = path.join(home, "dsh");
      const settingsPath = path.join(dshHome, "settings.yaml");
      const patchPath = deepseekHomePatchPath(settingsPath);
      const deletedPatch = path.join(dshHome, "profiles", "deleted", "cordis.patch.yml");
      const dataDir = deepseekDataDir(home);
      const headers = { "X-Anthropic-Api-Key": ANTHROPIC_KEY, "X-Openai-Api-Key": OPENAI_KEY, "X-Title": "Keep" };
      const snapshot = { existed: false, raw: "" };
      await mkdir(dshHome, { recursive: true });
      await mkdir(dataDir, { recursive: true });
      await writeFile(settingsPath, stringify(patchDeepseekFireworksSettings({}, { modelId: "auto", headers })));
      await writeFile(patchPath, stringify(patchDeepseekProfilePatchEntries([], { modelId: "auto", headers })));
      await writeFile(deepseekBackupPath(dataDir, settingsPath), JSON.stringify({
        settingsSnapshot: snapshot, profilePatchSnapshots: {
          [patchPath]: snapshot,
          [deletedPatch]: { existed: true, raw: "[]\n" },
        },
      }));
      if (registered) await writeGlobalConfig(home, { harnesses: { deepseek: { enabled: true } } });
      const unset = await ok(home, ["auto", "--unset", "anthropic-api-key"], { DSH_HOME: dshHome });
      assert.match(unset.stdout, /Removed the saved Anthropic key from DeepSeek Harness/);
      const expected = { "X-Openai-Api-Key": OPENAI_KEY, "X-Title": "Keep" };
      assert.deepEqual(parse(await readFile(settingsPath, "utf8"))["llm-pi-ai"].providers.fireworks.headers, expected);
      assert.deepEqual(parse(await readFile(patchPath, "utf8")).find(({ id }) => id === "llm-pi-ai").config.providers.fireworks.headers, expected);
    });
  });

  it("deepseek: --unset reports snapshot-identical keys left in shared settings or patches", async () => {
    await withTempHomeEnv("auto-keys-deepseek-snapshot-keys-", async (home) => {
      const dshHome = path.join(home, ".dsh");
      const settingsPath = path.join(dshHome, "settings.yaml");
      const patchPath = deepseekHomePatchPath(settingsPath);
      const dataDir = deepseekDataDir(home);
      const backupPath = deepseekBackupPath(dataDir, settingsPath);
      const options = { modelId: "auto", headers: { "X-Anthropic-Api-Key": ANTHROPIC_KEY } };
      await mkdir(dshHome, { recursive: true, mode: 0o700 });
      await mkdir(dataDir, { recursive: true, mode: 0o700 });
      for (const [file, raw] of [
        [settingsPath, stringify(patchDeepseekFireworksSettings({}, options))],
        [patchPath, stringify(patchDeepseekProfilePatchEntries([], options))],
      ]) {
        const snapshot = { existed: true, raw };
        const backup = JSON.stringify(file === settingsPath
          ? { settingsSnapshot: snapshot } : { profilePatchSnapshots: { [patchPath]: snapshot } });
        await writeFile(backupPath, backup, { mode: 0o600 });
        await writeFile(file, raw, { mode: 0o600 });
        const unset = await ok(home, ["auto", "--unset", "anthropic-api-key"], { DSH_HOME: dshHome });
        assert.match(unset.stdout, /remove stale copies, and rotate the affected provider keys/);
        assert.doesNotMatch(unset.stdout, /Removed the saved Anthropic key from DeepSeek Harness/);
        assert.equal(await readFile(file, "utf8"), raw);
        const marked = { ...JSON.parse(backup), unsetProviderHeaders: ["x-anthropic-api-key"] };
        assert.deepEqual(JSON.parse(await readFile(backupPath, "utf8")), marked);
        await writeFile(file, "");
        await unlink(file);
        const snapshotOnly = await ok(home, ["auto", "--unset", "anthropic-api-key"], { DSH_HOME: dshHome });
        assert.doesNotMatch(snapshotOnly.stdout, /Removed the saved Anthropic key from DeepSeek Harness/);
        assert.deepEqual(JSON.parse(await readFile(backupPath, "utf8")), marked);
      }
    });
  });

  for (const kind of ["settings", "imported settings", "patch"]) {
    it(`deepseek: disconnect does not replay an unset provider key from ${kind}`, async () => {
      await withTempHomeEnv("auto-keys-deepseek-replay-", async (home) => {
        const dshHome = path.join(home, ".dsh");
        const settingsPath = path.join(dshHome, "settings.yaml");
        const patchPath = deepseekHomePatchPath(settingsPath);
        const dataDir = deepseekDataDir(home);
        const backupPath = deepseekBackupPath(dataDir, settingsPath);
        const patch = kind === "patch";
        const build = (options) => patch ? patchDeepseekProfilePatchEntries([], options)
          : patchDeepseekFireworksSettings({ keep: "user-setting" }, options);
        const original = build({ modelId: "auto", headers: {
          "X-Anthropic-Api-Key": ANTHROPIC_KEY, "x-openai-api-key": "sk-unrelated-provider", "x-user": "keep",
        } });
        const snapshot = { existed: true, raw: `# snapshot comment\n${stringify(original, { lineWidth: 0 })}` };
        const backup = patch ? { profilePatchSnapshots: { [patchPath]: snapshot } } : { settingsSnapshot: snapshot };
        const file = patch ? patchPath : settingsPath;
        const imported = kind === "imported settings";
        await mkdir(dshHome, { recursive: true, mode: 0o700 });
        await mkdir(dataDir, { recursive: true, mode: 0o700 });
        const legacyFile = imported ? `${settingsPath}.imported` : file;
        const legacyRaw = stringify(build({ modelId: "auto" }), { lineWidth: 0 });
        await writeFile(legacyFile, legacyRaw, { mode: 0o600 });
        await writeFile(backupPath, JSON.stringify(backup), { mode: 0o600 });
        const env = { DSH_HOME: dshHome };
        const unset = await ok(home, ["auto", "--unset", "anthropic-api-key"], env);
        assert.match(unset.stdout, /Removed the saved Anthropic key from DeepSeek Harness/);
        const marked = {
          ...backup, unsetProviderHeaders: ["x-anthropic-api-key"],
        };
        assert.deepEqual(JSON.parse(await readFile(backupPath, "utf8")), marked);
        await ok(home, ["deepseek", "off"], env);
        if (imported) await assert.rejects(readFile(file), { code: "ENOENT" });
        const raw = await readFile(legacyFile, "utf8");
        if (imported) assert.doesNotMatch(raw, /# snapshot comment/);
        else assert.match(raw, /# snapshot comment/);
        assert.doesNotMatch(raw, /anthropic-api-key/i);
        const llm = patch ? original.find(({ id }) => id === "llm-pi-ai").config : original["llm-pi-ai"];
        delete llm.providers.fireworks.headers["X-Anthropic-Api-Key"];
        assert.deepEqual(parse(raw), original);
        await assert.rejects(readFile(backupPath), { code: "ENOENT" });
      });
    });
  }

  it("deepseek: --unset continues past an unreadable snapshot of a missing patch", async () => {
    await withTempHomeEnv("auto-keys-deepseek-unreadable-snapshot-", async (home) => {
      const dshHome = path.join(home, ".dsh");
      const settingsPath = path.join(dshHome, "settings.yaml");
      const patchPath = path.join(dshHome, "profiles", "tracked", "cordis.patch.yml");
      const dataDir = deepseekDataDir(home);
      const backupPath = deepseekBackupPath(dataDir, settingsPath);
      await mkdir(path.dirname(patchPath), { recursive: true, mode: 0o700 });
      await mkdir(dataDir, { recursive: true, mode: 0o700 });
      await writeFile(patchPath, stringify(patchDeepseekProfilePatchEntries([], {
        modelId: "auto", headers: { "X-Anthropic-Api-Key": ANTHROPIC_KEY },
      })), { mode: 0o600 });
      const backup = JSON.stringify({ profilePatchSnapshots: {
        [deepseekHomePatchPath(settingsPath)]: { existed: true, raw: "[malformed" },
        [patchPath]: { existed: false, raw: "" },
      } });
      await writeFile(backupPath, backup, { mode: 0o600 });
      const unset = await ok(home, ["auto", "--unset", "anthropic-api-key"], { DSH_HOME: dshHome });
      assert.match(unset.stdout, /unreadable DeepSeek recovery snapshot/);
      assert.doesNotMatch(await readFile(patchPath, "utf8"), /anthropic-api-key/i);
      assert.deepEqual(JSON.parse(await readFile(backupPath, "utf8")), {
        ...JSON.parse(backup), unsetProviderHeaders: ["x-anthropic-api-key"],
      });
    });
  });

  it("deepseek: disconnect and provider-key unset report legacy endpoints that changed", async () => {
    await withTempHomeEnv("auto-keys-deepseek-endpoint-drift-", async (home) => {
      const dshHome = path.join(home, ".dsh");
      const settingsPath = path.join(dshHome, "settings.yaml");
      const patchPath = deepseekHomePatchPath(settingsPath);
      const dataDir = deepseekDataDir(home);
      const backupPath = deepseekBackupPath(dataDir, settingsPath);
      const headers = { "X-Anthropic-Api-Key": ANTHROPIC_KEY };
      const snapshot = { existed: false, raw: "" };
      const backup = JSON.stringify({ settingsSnapshot: snapshot, profilePatchSnapshots: { [patchPath]: snapshot } });
      const error = /Cannot verify ownership of legacy DeepSeek provider-key headers/;
      await mkdir(dshHome, { recursive: true });
      await mkdir(dataDir, { recursive: true });
      await writeFile(backupPath, backup);
      const settings = patchDeepseekFireworksSettings({}, { modelId: "auto", headers });
      settings["llm-pi-ai"].providers.fireworks.baseURL = "https://example.invalid/v1";
      const patch = patchDeepseekProfilePatchEntries([], { modelId: "auto", headers });
      patch.find(({ id }) => id === "llm-pi-ai").config.providers.fireworks.baseURL = "https://example.invalid/v1";
      const changedRef = patchDeepseekProfilePatchEntries([], { modelId: "auto", headers });
      changedRef.find(({ id }) => id === "llm-pi-ai").config.providers.fireworks.apiKeyEnv = "USER_FIREWORKS_KEY";
      for (const [file, document] of [[settingsPath, settings], [patchPath, patch], [patchPath, changedRef]]) {
        const raw = stringify(document);
        await writeFile(file, raw);
        await assert.rejects(removeDeepseekSavedProviderKeys({
          settingsPath, dataDir, headerNames: ["x-anthropic-api-key"],
        }), error);
        const unset = await ok(home, ["auto", "--unset", "anthropic-api-key"], { DSH_HOME: dshHome });
        assert.match(unset.stdout, /remove stale copies, and rotate the affected provider keys/);
        assert.doesNotMatch(unset.stdout, /nexus deepseek off/);
        const off = await runFireconnect(["deepseek", "off"], env(home, { DSH_HOME: dshHome }));
        assert.notEqual(off.code, 0);
        assert.match(off.stderr, error);
        assert.equal(await readFile(file, "utf8"), raw);
        assert.equal(await readFile(backupPath, "utf8"), backup);
        await writeFile(file, "");
      }
    });
  });

  it("deepseek: --unset checks the standard profile under a different DSH_HOME", async () => {
    await withTempHome("auto-keys-deepseek-standard-", async (home) => {
      await ok(home, ["auto", "--anthropic-api-key", ANTHROPIC_KEY]);
      await ok(home, ["deepseek", "on", "--api-key", FW_KEY]);
      const patchPath = path.join(home, ".dsh/nexus/profiles/nexus/cordis.patch.yml");
      assert.match(await readFile(patchPath, "utf8"), /x-anthropic-api-key/);
      await ok(home, ["auto", "--unset", "anthropic-api-key"], { DSH_HOME: path.join(home, "alternate-dsh") });
      assert.doesNotMatch(await readFile(patchPath, "utf8"), /x-anthropic-api-key/);
    });
  });

  it("copilot-cli: re-on keeps a provider key added by hand, and --unset removes it", async () => {
    await withTempHome("auto-keys-copilot-cli-", async (home) => {
      await ok(home, ["copilot-cli", "on", "--api-key", FW_KEY]);
      const providersPath = copilotProvidersPath({ home });
      const fireworks = async () => JSON.parse(await readFile(providersPath, "utf8"))
        .providers.find((entry) => entry.name === "fireworks");
      const written = JSON.parse(await readFile(providersPath, "utf8"));
      const provider = written.providers.find((entry) => entry.name === "fireworks");
      provider.headers = { ...(provider.headers ?? {}), "x-openai-api-key": OPENAI_KEY };
      await writeFile(providersPath, `${JSON.stringify(written, null, 2)}\n`);

      await ok(home, ["copilot-cli", "on", "--api-key", FW_KEY]);
      assert.equal((await fireworks()).headers["x-openai-api-key"], OPENAI_KEY);

      await ok(home, ["auto", "--unset", "openai-api-key"]);
      assert.equal((await fireworks()).headers?.["x-openai-api-key"], undefined);
    });
  });

  it("codex: the saved Anthropic key fills in for Claude turns, never the OpenAI key; --unset removes it", async () => {
    await withTempHome("auto-keys-codex-", async (home) => {
      await mkdir(path.join(home, ".codex"), { recursive: true });
      await ok(home, ["auto", "--anthropic-api-key", ANTHROPIC_KEY, "--openai-api-key", OPENAI_KEY]);
      await ok(home, ["codex", "on", "--api-key", FW_KEY]);
      const configPath = path.join(home, ".codex/config.toml");
      const raw = await readFile(configPath, "utf8");
      assert.match(raw, new RegExp(`"x-anthropic-api-key" = "${ANTHROPIC_KEY}"`));
      assert.doesNotMatch(raw, /x-openai-api-key/);

      const unset = await ok(home, ["auto", "--unset", "anthropic-api-key"]);
      assert.match(unset.stdout, /Removed the saved Anthropic key from Codex/);
      const after = await readFile(configPath, "utf8");
      assert.doesNotMatch(after, /x-anthropic-api-key/);
      assert.match(after, /"x-fireworks-api-key" = "fw_test_key_12345"/);
    });
  });

  it("vscode: keys ride on the auto row only, not on pinned models", async () => {
    await withTempHome("auto-keys-vscode-", async (home) => {
      const vscodePath = path.join(home, "chatLanguageModels.json");
      await writeFile(vscodePath, "[]\n");
      await ok(home, ["auto", "--anthropic-api-key", ANTHROPIC_KEY]);
      // Plaintext secret seam: on macOS the real path needs Code's Keychain entry.
      await ok(home, ["vscode", "on", "--api-key", FW_KEY, "--vscode-path", vscodePath, "--force"], VSCODE_PLAINTEXT);
      const provider = JSON.parse(await readFile(vscodePath, "utf8"))
        .find((entry) => entry.name === "Fireworks");
      const auto = provider.models.find((row) => row.id === "auto");
      assert.equal(auto.requestHeaders["x-anthropic-api-key"], ANTHROPIC_KEY);
      for (const row of provider.models.filter((entry) => entry.id !== "auto")) {
        assert.equal(row.requestHeaders?.["x-anthropic-api-key"], undefined, row.id);
      }
    });
  });

  it("exported keys, and environment references in config.json, never reach a harness", async () => {
    await withTempHome("auto-keys-env-", async (home) => {
      await mkdir(path.join(home, ".pi/agent"), { recursive: true });
      await mkdir(path.dirname(globalConfigPath(home)), { recursive: true });
      await writeFile(globalConfigPath(home), JSON.stringify({ anthropicApiKey: "{env:ANTHROPIC_API_KEY}" }));
      await ok(
        home,
        ["pi", "on", "--api-key", FW_KEY],
        { ANTHROPIC_API_KEY: ANTHROPIC_KEY, OPENAI_API_KEY: OPENAI_KEY },
      );
      const raw = await readFile(piModelsPath(home), "utf8").catch(() => "");
      assert.doesNotMatch(raw, /sk-ant-example-auto|sk-proj-example-auto/);
    });
  });

  it("rejects --unset together with the same key", async () => {
    await withTempHome("auto-keys-conflict-", async (home) => {
      const result = await runFireconnect(
        ["auto", "--openai-api-key", OPENAI_KEY, "--unset", "openai-api-key"],
        env(home),
      );
      assert.notEqual(result.code, 0);
      assert.match(result.stderr, /--openai-api-key and --unset openai-api-key cannot be used together/);
    });
  });

  it("while auto is limited to Fireworks, saved keys stay saved but no harness gets them", async () => {
    await withTempHome("auto-keys-fireworks-scope-", async (home) => {
      await mkdir(path.join(home, ".codex"), { recursive: true });
      await mkdir(path.join(home, ".pi/agent"), { recursive: true });
      await ok(home, ["auto", "--providers", "fireworks"]);
      const saved = await ok(home, ["auto", "--anthropic-api-key", ANTHROPIC_KEY, "--openai-api-key", OPENAI_KEY]);
      assert.match(saved.stdout, /Auto is limited to fireworks, so Nexus doesn't send it/);
      assert.doesNotMatch(saved.stdout, /Nexus Auto sends it from/);
      const config = JSON.parse(await readFile(globalConfigPath(home), "utf8"));
      assert.equal(config.openaiApiKey, OPENAI_KEY);

      await ok(home, ["pi", "on", "--api-key", FW_KEY]);
      await ok(home, ["codex", "on", "--api-key", FW_KEY]);
      const piHeaders = () => readFile(piModelsPath(home), "utf8")
        .then((raw) => JSON.parse(raw).providers.fireworks.headers);
      const codexToml = () => readFile(path.join(home, ".codex/config.toml"), "utf8");
      assert.equal((await piHeaders())["x-nexus-providers"], "fireworks");
      assert.equal((await piHeaders())["x-openai-api-key"], undefined);
      assert.equal((await piHeaders())["x-anthropic-api-key"], undefined);
      assert.doesNotMatch(await codexToml(), /x-anthropic-api-key/);

      const status = await ok(home, ["auto"]);
      assert.match(status.stdout, /OpenAI key: +saved, not sent while auto is limited to fireworks/);
      const json = JSON.parse((await ok(home, ["auto", "--json"])).stdout);
      assert.deepEqual(json.keys, { anthropic: true, openai: true });
      assert.deepEqual(json.keysSent, { anthropic: false, openai: false });

      const reset = await ok(home, ["auto", "--reset"]);
      assert.match(reset.stdout, /Your saved Anthropic and OpenAI keys are sent again once you re-run your harness/);
      await ok(home, ["pi", "on", "--api-key", FW_KEY]);
      await ok(home, ["codex", "on", "--api-key", FW_KEY]);
      assert.equal((await piHeaders())["x-openai-api-key"], OPENAI_KEY);
      assert.match(await codexToml(), new RegExp(`"x-anthropic-api-key" = "${ANTHROPIC_KEY}"`));

      const scoped = await ok(home, ["auto", "--providers", "fireworks"]);
      assert.match(scoped.stdout, /Your saved Anthropic and OpenAI keys stay saved but aren't sent while auto is limited to fireworks/);
      await ok(home, ["pi", "on", "--api-key", FW_KEY]);
      await ok(home, ["codex", "on", "--api-key", FW_KEY]);
      assert.equal((await piHeaders())["x-openai-api-key"], undefined);
      assert.doesNotMatch(await codexToml(), /x-anthropic-api-key/);
    });
  });

  it("an invalid --providers value fails before the key is saved", async () => {
    await withTempHome("auto-keys-bad-providers-", async (home) => {
      const result = await runFireconnect(
        ["auto", "--openai-api-key", OPENAI_KEY, "--providers", "openai,"],
        env(home),
      );
      assert.notEqual(result.code, 0);
      assert.match(result.stderr, /--providers must be a comma-separated list/);
      const raw = await readFile(globalConfigPath(home), "utf8").catch(() => "{}");
      assert.equal(JSON.parse(raw).openaiApiKey ?? "", "");
    });
  });

  it("configure: a failed Azure check fails before the key is saved", async () => {
    await withTempHome("auto-keys-configure-azure-", async (home) => {
      const result = await runFireconnect(
        ["configure", "--anthropic-api-key", ANTHROPIC_KEY, "--provider", "azure"],
        env(home),
      );
      assert.notEqual(result.code, 0);
      assert.match(result.stderr, /No Azure endpoint found/);
      const raw = await readFile(globalConfigPath(home), "utf8").catch(() => "{}");
      assert.equal(JSON.parse(raw).anthropicApiKey ?? "", "");
    });
  });

  it("--json on a key change prints only the JSON status", async () => {
    await withTempHome("auto-keys-json-", async (home) => {
      const saved = await ok(home, ["auto", "--json", "--openai-api-key", OPENAI_KEY]);
      assert.deepEqual(JSON.parse(saved.stdout).keys, { anthropic: false, openai: true });

      const unset = await ok(home, ["auto", "--json", "--unset", "openai-api-key"]);
      assert.deepEqual(JSON.parse(unset.stdout).keys, { anthropic: false, openai: false });
      assert.match(unset.stderr, /Removed the saved OpenAI key/);

      const both = await ok(home, ["auto", "--json", "--anthropic-api-key", ANTHROPIC_KEY, "--providers", "fireworks"]);
      const status = JSON.parse(both.stdout);
      assert.deepEqual(status.keys, { anthropic: true, openai: false });
      assert.deepEqual(status.providers, ["fireworks"]);
    });
  });
});
