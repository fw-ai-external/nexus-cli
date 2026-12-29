import { chmod, mkdtemp, readFile, mkdir, rm, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { parse, stringify } from "yaml";
import {
  deepseekBackupPath,
  deepseekCredentialsPath,
  deepseekCurrentModelId,
  deepseekEffectiveFireworksState,
  deepseekEnvPath,
  deepseekNexusProfile,
  deepseekDataDir,
  enableDeepseekFireworks,
  deepseekSettingsPath,
  patchDeepseekProfilePatchEntries,
  readDeepseekSettingsIfExists,
  readClaimedDeepseekKey,
  readDeepseekProviderHeaders,
  readDeepseekProfilePatch,
  readNexusDeepseekKey,
  refreshDeepseekGatewayKey,
  resolveDeepseekLaunchHome,
} from "../../../lib/harnesses/deepseek/core.mjs";
import { writeGlobalConfig } from "../../../lib/config/global-config.mjs";
import { listHarnessIdsToRestore } from "../../../lib/harness/registry.mjs";
import { deepseekPathsFor } from "../../../lib/harness/context.mjs";
import { resetSecretStoreForTests } from "../../../lib/keys/secret-store.mjs";
import { removeSavedProviderKeysFromHarnesses, syncBakedKeys } from "../../../lib/keys/sync.mjs";
import { seedKeychainConfig } from "../../helpers.mjs";
import {
  isolateDeepseekTestHome,
  runFireconnect,
  mockAccountHomeOptions,
  tmpRoot,
  readProfileConfig,
} from "./deepseek-test-helpers.mjs";

isolateDeepseekTestHome();
describe("deepseek harness integration", () => {
  it("retains ownership across off and reconnect when DeepSeek created its runtime root", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-runtime-root-"));
    const settingsPath = deepseekSettingsPath(home);
    const profile = deepseekNexusProfile(settingsPath);
    const setup = () => enableDeepseekFireworks({
      settingsPath, credentialsPath: deepseekCredentialsPath(home),
      dataDir: deepseekDataDir(home), effectiveApiKey: "fw_test_runtime_root",
    });
    await setup();
    const root = path.join(profile.dir, "cordis.yml");
    await writeFile(root, "# Created by DeepSeek\n");
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(off.code, 0, off.stderr);
    assert.equal(await readFile(root, "utf8"), "# Created by DeepSeek\n");
    assert.equal(await readNexusDeepseekKey(settingsPath), "");
    assert.deepEqual((await syncBakedKeys(home, "fw_test_after_disconnect")).unconfirmed, []);
    const userPatch = "# My DeepSeek notes\n";
    await writeFile(profile.patchPath, userPatch, { mode: 0o600 });
    const offAgain = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(offAgain.code, 0, offAgain.stderr);
    assert.equal(await readFile(profile.patchPath, "utf8"), userPatch);
    await setup();
    assert.equal(await readNexusDeepseekKey(settingsPath), "fw_test_runtime_root");
  });

  it("refuses to use or refresh a Nexus profile whose Fireworks endpoint changed", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-custom-endpoint-"));
    const settingsPath = deepseekSettingsPath(home);
    const profile = deepseekNexusProfile(settingsPath);
    await enableDeepseekFireworks({
      settingsPath, credentialsPath: deepseekCredentialsPath(home), dataDir: deepseekDataDir(home),
      effectiveApiKey: "fw_test_original",
    });
    const patch = await readDeepseekProfilePatch(profile.patchPath);
    patch.entries.find(({ id }) => id === "llm-pi-ai").config.providers.fireworks.baseURL = "https://example.invalid/v1";
    await writeFile(profile.patchPath, stringify(patch.entries));
    assert.equal((await deepseekEffectiveFireworksState(settingsPath)).provider, null);
    assert.equal(await refreshDeepseekGatewayKey({ settingsPath, fireworksKey: "fw_test_new" }), false);
    assert.equal(await readNexusDeepseekKey(settingsPath), "fw_test_original");
  });

  it("refuses readable scoped credentials and directories even for an unchanged key", { skip: process.platform === "win32" }, async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-private-"));
    const settingsPath = deepseekSettingsPath(home);
    const profile = deepseekNexusProfile(settingsPath);
    const fireworksKey = "fw_test_private_profile";
    const setup = () => enableDeepseekFireworks({
      settingsPath, credentialsPath: deepseekCredentialsPath(home), dataDir: deepseekDataDir(home),
      effectiveApiKey: fireworksKey,
    });
    await setup();
    for (const [file, mode, original] of [[profile.dir, 0o755, 0o700], [profile.credentialsPath, 0o644, 0o600]]) {
      await chmod(file, mode);
      try {
        await assert.rejects(setup(), /must not be accessible to other users/);
        await assert.rejects(refreshDeepseekGatewayKey({ settingsPath, fireworksKey }), /must not be accessible to other users/);
        const launch = await runFireconnect(["deepseek", "launch"], { HOME: home, FIREWORKS_API_KEY: "" });
        assert.notEqual(launch.code, 0);
        assert.match(launch.stderr, /must not be accessible to other users/);
      } finally {
        await chmod(file, original);
      }
    }
  });

  it("does not print malformed scoped YAML in launch diagnostics", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-yaml-diagnostics-"));
    const settingsPath = deepseekSettingsPath(home);
    const profile = deepseekNexusProfile(settingsPath);
    await enableDeepseekFireworks({
      settingsPath, credentialsPath: deepseekCredentialsPath(home), dataDir: deepseekDataDir(home),
      effectiveApiKey: "fw_test_yaml_diagnostics",
    });
    for (const file of [profile.patchPath, profile.credentialsPath]) {
      const original = await readFile(file, "utf8");
      await writeFile(file, "invalid: [synthetic-credential-in-malformed-yaml\n");
      const launch = await runFireconnect(["deepseek", "launch"], { HOME: home, FIREWORKS_API_KEY: "" });
      assert.notEqual(launch.code, 0);
      assert.match(launch.stderr, /malformed YAML/);
      assert.doesNotMatch(launch.stderr, /synthetic-credential-in-malformed-yaml/);
      await writeFile(file, original);
    }
  });

  it("removes interrupted scoped writes on disconnect without removing unrelated temporary files", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-interrupted-write-"));
    const settingsPath = deepseekSettingsPath(home);
    const profile = deepseekNexusProfile(settingsPath);
    await enableDeepseekFireworks({
      settingsPath, credentialsPath: deepseekCredentialsPath(home), dataDir: deepseekDataDir(home),
      effectiveApiKey: "fw_test_interrupted_write",
    });
    const temp = [profile.credentialsPath, profile.patchPath]
      .map((file) => path.join(profile.dir, `.${path.basename(file)}.0123456789ab.tmp`));
    const unrelated = path.join(profile.dir, ".user-settings.0123456789ab.tmp");
    for (const file of [...temp, unrelated]) await writeFile(file, "fixture\n", { mode: 0o600 });
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(off.code, 0, off.stderr);
    for (const file of temp) await assert.rejects(readFile(file), { code: "ENOENT" });
    assert.equal(await readFile(unrelated, "utf8"), "fixture\n");
  });

  it("removes an abandoned scoped credential on reconnect before confirming key rotation", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-reconnect-write-"));
    const settingsPath = deepseekSettingsPath(home);
    const profile = deepseekNexusProfile(settingsPath);
    const paths = { settingsPath, credentialsPath: deepseekCredentialsPath(home), dataDir: deepseekDataDir(home) };
    await enableDeepseekFireworks({ ...paths, effectiveApiKey: "fw_test_before_interruption" });
    const stale = path.join(profile.dir, `.${path.basename(profile.credentialsPath)}.0123456789ab.tmp`);
    const unrelated = path.join(profile.dir, ".user-settings.0123456789ab.tmp");
    await writeFile(stale, "NEXUS_DSH_FIREWORKS_API_KEY: fw_test_before_interruption\n", { mode: 0o600 });
    await writeFile(unrelated, "fixture\n", { mode: 0o600 });
    await enableDeepseekFireworks({ ...paths, effectiveApiKey: "fw_test_reconnect" });
    await assert.rejects(readFile(stale), { code: "ENOENT" });
    assert.equal(await readFile(unrelated, "utf8"), "fixture\n");
    assert.deepEqual((await syncBakedKeys(home, "fw_test_after_reconnect", { previousKey: "fw_test_reconnect" })).unconfirmed, []);
    assert.equal(await readNexusDeepseekKey(settingsPath), "fw_test_after_reconnect");
  });

  it("removes interrupted patch copies on reconnect and during provider-key unset without a live patch", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-interrupted-patch-"));
    const settingsPath = deepseekSettingsPath(home);
    const profile = deepseekNexusProfile(settingsPath);
    const paths = { settingsPath, credentialsPath: deepseekCredentialsPath(home), dataDir: deepseekDataDir(home) };
    const enable = () => enableDeepseekFireworks({
      ...paths,
      effectiveApiKey: "fw_test_interrupted_patch",
      headers: { "x-anthropic-api-key": "test-interrupted-provider-key" },
    });
    await enable();
    const raw = await readFile(profile.patchPath, "utf8");
    assert.match(raw, /test-interrupted-provider-key/);
    const stale = path.join(profile.dir, `.${path.basename(profile.patchPath)}.0123456789ab.tmp`);
    const unrelated = path.join(profile.dir, ".user-settings.0123456789ab.tmp");
    await writeFile(unrelated, "fixture\n", { mode: 0o600 });
    await writeFile(stale, raw, { mode: 0o600 });
    await enable();
    await assert.rejects(readFile(stale), { code: "ENOENT" });
    await writeFile(stale, raw, { mode: 0o600 });
    await unlink(profile.patchPath);
    const unset = () => removeSavedProviderKeysFromHarnesses(home, ["x-anthropic-api-key"], { includeDisabled: true });
    const result = await unset();
    assert.deepEqual(result.failed, []);
    assert.deepEqual(result.updated, ["DeepSeek Harness"]);
    await assert.rejects(readFile(stale), { code: "ENOENT" });
    await unlink(profile.ownerPath);
    await writeFile(stale, raw, { mode: 0o600 });
    assert.ok((await unset()).failed.some(({ id }) => id === "deepseek"));
    assert.equal(await readFile(stale, "utf8"), raw);
    assert.equal(await readFile(unrelated, "utf8"), "fixture\n");
  });

  it("reports an interrupted unclaimed patch on disconnect and uninstall without deleting it", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-unmarked-interruption-"));
    const settingsPath = deepseekSettingsPath(home);
    const profile = deepseekNexusProfile(settingsPath);
    await enableDeepseekFireworks({
      settingsPath, credentialsPath: deepseekCredentialsPath(home), dataDir: deepseekDataDir(home),
      effectiveApiKey: "fw_test_unmarked_interruption",
      headers: { "x-anthropic-api-key": "test-abandoned-provider-key" },
    });
    const raw = await readFile(profile.patchPath, "utf8");
    assert.match(raw, /test-abandoned-provider-key/);
    const stale = path.join(profile.dir, `.${path.basename(profile.patchPath)}.0123456789ab.tmp`);
    await writeFile(stale, raw, { mode: 0o600 });
    for (const file of [profile.ownerPath, profile.patchPath, profile.credentialsPath, profile.manifestPath]) await unlink(file);
    assert.ok((await listHarnessIdsToRestore({}, home)).includes("deepseek"));
    for (const args of [["deepseek", "off"], ["uninstall", "--force"]]) {
      const result = await runFireconnect(args, { HOME: home, FIREWORKS_API_KEY: "" });
      assert.notEqual(result.code, 0);
      assert.match(result.stderr, /ownership could not be verified/);
      assert.doesNotMatch(result.stderr, /test-abandoned-provider-key/);
      assert.equal(await readFile(stale, "utf8"), raw);
    }
  });

  it("reports an unmarked scoped credential on disconnect and uninstall without deleting it", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-unmarked-key-"));
    const settingsPath = deepseekSettingsPath(home);
    const profile = deepseekNexusProfile(settingsPath);
    await enableDeepseekFireworks({
      settingsPath, credentialsPath: deepseekCredentialsPath(home), dataDir: deepseekDataDir(home),
      effectiveApiKey: "fw_test_unmarked",
    });
    await unlink(profile.ownerPath);
    await unlink(profile.patchPath);
    assert.ok((await listHarnessIdsToRestore({}, home)).includes("deepseek"));
    for (const args of [["deepseek", "off"], ["uninstall", "--force"]]) {
      const result = await runFireconnect(args, { HOME: home, FIREWORKS_API_KEY: "" });
      assert.notEqual(result.code, 0);
      assert.match(result.stderr, /ownership could not be verified/);
      assert.equal(await readNexusDeepseekKey(settingsPath), "fw_test_unmarked");
    }
  });

  it("reports retained provider keys in an unmarked scoped patch on uninstall", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-unmarked-provider-keys-"));
    const settingsPath = deepseekSettingsPath(home);
    const profile = deepseekNexusProfile(settingsPath);
    const raw = stringify(patchDeepseekProfilePatchEntries([], {
      modelId: "auto", headers: { "x-openai-api-key": "sk-test-unmarked" },
    }));
    await mkdir(profile.dir, { recursive: true, mode: 0o700 });
    await writeFile(profile.patchPath, raw, { mode: 0o600 });
    assert.ok((await listHarnessIdsToRestore({}, home)).includes("deepseek"));
    const uninstall = await runFireconnect(["uninstall", "--force"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.notEqual(uninstall.code, 0);
    assert.match(uninstall.stderr, /Cannot verify ownership of provider-key headers in the Nexus DeepSeek profile/);
    assert.doesNotMatch(uninstall.stderr, /sk-test-unmarked/);
    assert.equal(await readFile(profile.patchPath, "utf8"), raw);
  });

  it("refuses to launch or rotate a Fireworks route in an unclaimed Nexus profile", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-unclaimed-"));
    const settingsPath = deepseekSettingsPath(home);
    const profile = deepseekNexusProfile(settingsPath);
    await enableDeepseekFireworks({
      settingsPath, credentialsPath: deepseekCredentialsPath(home), dataDir: deepseekDataDir(home),
      effectiveApiKey: "fw_test_original",
    });
    await unlink(profile.ownerPath);
    assert.equal(await readClaimedDeepseekKey(settingsPath), "");
    const launch = await runFireconnect(["deepseek", "launch"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.notEqual(launch.code, 0);
    assert.match(launch.stderr, /Run nexus deepseek on before launching/);
    assert.equal(await refreshDeepseekGatewayKey({ settingsPath, fireworksKey: "fw_test_new" }), false);
    assert.equal(await readNexusDeepseekKey(settingsPath), "fw_test_original");
  });

  it("rejects relative homes before resolving DeepSeek launch", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-relative-home-"));
    const launch = await runFireconnect(["deepseek", "launch", "--home", "relative-home"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.notEqual(launch.code, 0);
    assert.match(launch.stderr, /DeepSeek launch requires an absolute home path/);
  });

  it("rejects an explicit API key on launch instead of using the configured key", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-launch-api-key-"));
    const settingsPath = deepseekSettingsPath(home);
    await enableDeepseekFireworks({
      settingsPath, credentialsPath: deepseekCredentialsPath(home),
      dataDir: deepseekDataDir(home), effectiveApiKey: "fw_test_configured",
    });
    const launch = await runFireconnect(["deepseek", "launch", "--api-key", "fw_test_explicit"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.notEqual(launch.code, 0);
    assert.match(launch.stderr, /--api-key isn't a deepseek launch option/);
    assert.doesNotMatch(launch.stderr, /fw_test_explicit/);
    assert.equal(await readNexusDeepseekKey(settingsPath), "fw_test_configured");
  });

  it("launches the Windows npm installation when its directory is not on PATH", { skip: process.platform !== "win32" }, async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-win-npm-"));
    const settingsPath = deepseekSettingsPath(home);
    await enableDeepseekFireworks({
      settingsPath, credentialsPath: deepseekCredentialsPath(home), dataDir: deepseekDataDir(home),
      effectiveApiKey: "fw_test_original",
    });
    const appData = path.join(home, "AppData", "Roaming");
    const npm = path.join(appData, "npm");
    const script = path.join(npm, "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js");
    await mkdir(path.dirname(script), { recursive: true });
    await writeFile(script, 'console.log(JSON.stringify([process.argv.slice(2), process.env.DSH_HOME]));\n');
    await writeFile(path.resolve(script, "../../package.json"), "{}\n");
    const env = { HOME: home, APPDATA: appData, PATH: "", FIREWORKS_API_KEY: "", NODE_OPTIONS: mockAccountHomeOptions(home) };
    const missingShim = await runFireconnect(["deepseek", "launch"], env);
    assert.notEqual(missingShim.code, 0);
    assert.match(missingShim.stderr, /No trusted DeepSeek Harness installation found/);
    await writeFile(path.join(npm, "dsh.cmd"), "@exit /b 99\r\n");
    const launch = await runFireconnect(["deepseek", "launch"], env);
    assert.equal(launch.code, 0, launch.stderr);
    assert.deepEqual(JSON.parse(launch.stdout), [["--profile", "nexus"], deepseekNexusProfile(settingsPath).home]);
  });

  it("preserves custom manifests on disconnect but refuses to reconnect or launch with one", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-reconnect-"));
    const env = { HOME: home, FIREWORKS_API_KEY: "" };
    await seedKeychainConfig(home, "fw_test_key_12345");
    const run = async (verb) => {
      const result = await runFireconnect(["deepseek", verb], env);
      assert.equal(result.code, 0, result.stderr);
    };
    await run("on");
    const profile = deepseekNexusProfile(deepseekSettingsPath(home));
    const manifest = JSON.parse(await readFile(profile.manifestPath, "utf8"));
    manifest.dependencies = { "example-plugin": "1.0.0" };
    const customizedManifest = JSON.stringify(manifest);
    await writeFile(profile.manifestPath, customizedManifest);
    const manifestError = /does not have its expected plugin manifest/;
    const settingsPath = deepseekSettingsPath(home);
    await assert.rejects(resolveDeepseekLaunchHome(settingsPath), manifestError);
    await assert.rejects(refreshDeepseekGatewayKey({ settingsPath, fireworksKey: "fw_test_unsafe_rotation" }), manifestError);
    const patch = await readDeepseekProfilePatch(profile.patchPath);
    const theme = { id: "theme", config: { mode: "dark" } };
    await writeFile(profile.patchPath, stringify([...patch.entries, theme]));
    await run("off");
    assert.equal(await readFile(profile.manifestPath, "utf8"), customizedManifest);
    assert.deepEqual((await readDeepseekProfilePatch(profile.patchPath)).entries, [theme]);
    await assert.rejects(readFile(profile.credentialsPath), { code: "ENOENT" });
    const refused = await runFireconnect(["deepseek", "on"], env);
    assert.notEqual(refused.code, 0);
    assert.match(refused.stderr, manifestError);
    assert.equal(await readFile(profile.manifestPath, "utf8"), customizedManifest);
    await assert.rejects(readFile(profile.credentialsPath), { code: "ENOENT" });
    await unlink(profile.manifestPath);
    await run("on");
    assert.ok((await readDeepseekProfilePatch(profile.patchPath)).entries.some(({ id }) => id === "theme"));
  });

  it("preserves profile-local provider keys when reconnect repairs a missing manifest", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-manifest-repair-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const paths = deepseekPathsFor({ home });
    const profile = deepseekNexusProfile(paths.settingsPath);
    const localKey = "sk-test-deepseek-local";
    await enableDeepseekFireworks({
      ...paths, effectiveApiKey: "fw_test_manifest_repair", headers: { "x-openai-api-key": localKey },
    });
    const expected = await readFile(profile.manifestPath, "utf8");
    await unlink(profile.manifestPath);
    await assert.rejects(resolveDeepseekLaunchHome(paths.settingsPath), /does not have its expected plugin manifest/);
    const on = await runFireconnect(["deepseek", "on"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(on.code, 0, on.stderr);
    assert.equal(await readFile(profile.manifestPath, "utf8"), expected);
    assert.equal((await readDeepseekProviderHeaders(paths))["x-openai-api-key"], localKey);
  });

  it("does not accept a forged marker as authorization for a foreign plugin manifest", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-foreign-manifest-"));
    const settingsPath = deepseekSettingsPath(home);
    const profile = deepseekNexusProfile(settingsPath);
    await mkdir(profile.dir, { recursive: true, mode: 0o700 });
    await writeFile(profile.ownerPath, "nexus\n", { mode: 0o600 });
    const manifest = JSON.stringify({ dsh: { profile: { bundles: ["foreign-plugin"] } } });
    await writeFile(profile.manifestPath, manifest, { mode: 0o600 });
    await assert.rejects(enableDeepseekFireworks({
      settingsPath, dataDir: deepseekDataDir(home), credentialsPath: deepseekCredentialsPath(home),
      effectiveApiKey: "fw_test_foreign_manifest",
    }), /does not have its expected plugin manifest/);
    assert.equal(await readFile(profile.manifestPath, "utf8"), manifest);
    await assert.rejects(readFile(profile.credentialsPath), { code: "ENOENT" });
  });

  it("reconnects an old customized Nexus profile after uninstall and reinstall", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-reinstall-"));
    const env = { HOME: home, FIREWORKS_API_KEY: "" };
    const key = "fw_test_key_12345";
    const run = async (...args) => {
      const result = await runFireconnect(args, env);
      assert.equal(result.code, 0, result.stderr);
    };
    await seedKeychainConfig(home, key);
    await run("deepseek", "on");
    const settingsPath = deepseekSettingsPath(home);
    const dataDir = deepseekDataDir(home);
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    const profile = deepseekNexusProfile(settingsPath);
    const patch = await readDeepseekProfilePatch(profile.patchPath);
    const theme = { id: "theme", config: { mode: "dark" } };
    await writeFile(profile.patchPath, stringify([...patch.entries, theme]));
    await mkdir(dataDir, { recursive: true });
    await writeFile(backupPath, JSON.stringify({ nexusProfile: true }));
    await unlink(profile.ownerPath).catch(() => {});

    await run("uninstall", "--force");
    await assert.rejects(readFile(backupPath), { code: "ENOENT" });
    await assert.rejects(readFile(profile.manifestPath), { code: "ENOENT" });
    assert.deepEqual((await readDeepseekProfilePatch(profile.patchPath)).entries, [theme]);
    await seedKeychainConfig(home, key);
    await run("deepseek", "on");
    assert.ok((await readDeepseekProfilePatch(profile.patchPath)).entries.some(({ id }) => id === "theme"));
  });

  it("reconnects when scoped credential records are the only retained profile data", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-scoped-reconnect-"));
    const env = { HOME: home, FIREWORKS_API_KEY: "" };
    await seedKeychainConfig(home, "fw_test_key_12345");
    const run = async (verb) => {
      const result = await runFireconnect(["deepseek", verb], env);
      assert.equal(result.code, 0, result.stderr);
    };
    await run("on");
    const profile = deepseekNexusProfile(deepseekSettingsPath(home));
    const records = { example: { kind: "token", value: "example-value" } };
    await writeFile(profile.credentialsPath, stringify({
      version: 1, refs: { NEXUS_DSH_FIREWORKS_API_KEY: "fw_test_key_12345" }, records,
    }));
    await run("off");
    assert.equal(await readNexusDeepseekKey(deepseekSettingsPath(home)), "");
    await assert.rejects(readFile(profile.manifestPath), { code: "ENOENT" });
    await assert.rejects(readFile(profile.patchPath), { code: "ENOENT" });
    await run("on");
    assert.deepEqual(parse(await readFile(profile.credentialsPath, "utf8")).records, records);
  });

  it("removes only the Nexus credential and preserves unrelated empty refs on disconnect", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-credential-placeholders-"));
    const { settingsPath, credentialsPath, dataDir } = deepseekPathsFor({ home });
    await enableDeepseekFireworks({ settingsPath, credentialsPath, dataDir, effectiveApiKey: "fw_test_removed" });
    const profile = deepseekNexusProfile(settingsPath);
    await writeFile(profile.credentialsPath, "version: 1\nrefs:\n  NEXUS_DSH_FIREWORKS_API_KEY: fw_test_removed\n  OTHER_KEY: '' # supplied later\n  NULL_KEY:\n");
    const off = await runFireconnect(["deepseek", "off"], { HOME: home });
    assert.equal(off.code, 0, off.stderr);
    const raw = await readFile(profile.credentialsPath, "utf8");
    assert.deepEqual(parse(raw), { version: 1, refs: { OTHER_KEY: "", NULL_KEY: null } });
    assert.match(raw, /# supplied later/);
  });

  it("preserves standalone comments when disconnect removes all scoped patch entries", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-patch-comments-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const { settingsPath, credentialsPath, dataDir } = deepseekPathsFor({ home });
    await enableDeepseekFireworks({ settingsPath, credentialsPath, dataDir, effectiveApiKey: "fw_test_patch_comments" });
    const { patchPath } = deepseekNexusProfile(settingsPath);
    const before = await readFile(patchPath, "utf8");
    await writeFile(patchPath, `# keep this note\n${before}# and this note\n`);
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(off.code, 0, off.stderr);
    assert.equal(await readFile(patchPath, "utf8"), "# keep this note\n# and this note\n");
    assert.equal(await readNexusDeepseekKey(settingsPath), "");
  });

  it("keeps the existing claim when reconnect fails to edit an aliased credential", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-failed-reclaim-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const otherHome = path.join(home, "second-installation");
    await mkdir(otherHome);
    const { settingsPath, credentialsPath, dataDir } = deepseekPathsFor({ home });
    const old = "fw_test_failed_reclaim";
    const paths = { settingsPath, credentialsPath };
    await enableDeepseekFireworks({ ...paths, dataDir, installationHome: home, effectiveApiKey: old });
    const profile = deepseekNexusProfile(settingsPath);
    const marker = await readFile(profile.ownerPath, "utf8");
    const original = await readFile(profile.credentialsPath, "utf8");
    const edited = `version: 1\nrefs:\n  USER_KEY: &user ${old}\n  NEXUS_DSH_FIREWORKS_API_KEY: *user\n`;
    await writeFile(profile.credentialsPath, edited);
    await assert.rejects(enableDeepseekFireworks({
      ...paths, dataDir: deepseekDataDir(otherHome), installationHome: otherHome, effectiveApiKey: "fw_test_failed_reclaim_next",
    }), /it aliases another credential/);
    assert.equal(await readFile(profile.ownerPath, "utf8"), marker);
    assert.equal(await readFile(profile.credentialsPath, "utf8"), edited);
    await writeFile(profile.credentialsPath, original);
    assert.equal(await refreshDeepseekGatewayKey({
      settingsPath, installationHome: home, expectedCurrentKey: old, fireworksKey: "fw_test_repaired_reclaim",
    }), true);
  });

  it("disconnects a scoped store with aliased refs and Nexus credential aliases", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-aliased-credentials-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const { settingsPath, credentialsPath, dataDir } = deepseekPathsFor({ home });
    const key = "fw_test_scoped_alias";
    await enableDeepseekFireworks({ settingsPath, credentialsPath, dataDir, effectiveApiKey: key });
    const profile = deepseekNexusProfile(settingsPath);
    await writeFile(profile.credentialsPath, [
      "version: 1", "template: &template", `  NEXUS_DSH_FIREWORKS_API_KEY: &scoped ${key}`,
      "  DEPENDENT_KEY: *scoped # kept as a placeholder", "  OTHER_KEY: &other user-value", "  OTHER_ALIAS: *other",
      "refs: *template", "",
    ].join("\n"));
    const off = await runFireconnect(["deepseek", "off"], { HOME: home });
    assert.equal(off.code, 0, off.stderr);
    const raw = await readFile(profile.credentialsPath, "utf8");
    assert.ok(!raw.includes(key));
    assert.match(raw, /# kept as a placeholder/);
    assert.deepEqual(parse(raw).refs, { DEPENDENT_KEY: null, OTHER_KEY: "user-value", OTHER_ALIAS: "user-value" });
    await assert.rejects(readFile(profile.patchPath), { code: "ENOENT" });
  });

  it("rotates aliased scoped credentials without leaving the previous key on disk", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-rotate-aliases-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const { settingsPath, credentialsPath, dataDir } = deepseekPathsFor({ home });
    const key = "fw_test_alias_before";
    const rotated = "fw_test_alias_after";
    await enableDeepseekFireworks({ settingsPath, credentialsPath, dataDir, effectiveApiKey: key });
    const profile = deepseekNexusProfile(settingsPath);
    await writeFile(profile.credentialsPath, [
      "version: 1", "template: &template", `  NEXUS_DSH_FIREWORKS_API_KEY: &scoped ${key}`,
      "  DEPENDENT_KEY: *scoped", "  OTHER_KEY: &other user-value", "  OTHER_ALIAS: *other", "  EMPTY_KEY: ''",
      "refs: *template", "records:", "  scoped: *scoped", "",
    ].join("\n"));
    assert.equal(await refreshDeepseekGatewayKey({ settingsPath, fireworksKey: rotated, expectedCurrentKey: key }), true);
    const updated = await readFile(profile.credentialsPath, "utf8");
    assert.ok(!updated.includes(key));
    assert.doesNotMatch(updated, /\*scoped/);
    assert.deepEqual(parse(updated).refs, {
      NEXUS_DSH_FIREWORKS_API_KEY: rotated, DEPENDENT_KEY: null, OTHER_KEY: "user-value", OTHER_ALIAS: "user-value", EMPTY_KEY: "",
    });
    assert.equal(parse(updated).records.scoped, null);
    const off = await runFireconnect(["deepseek", "off"], { HOME: home });
    assert.equal(off.code, 0, off.stderr);
    const cleaned = await readFile(profile.credentialsPath, "utf8");
    assert.ok(!cleaned.includes(key) && !cleaned.includes(rotated));
    assert.deepEqual(parse(cleaned).refs, { DEPENDENT_KEY: null, OTHER_KEY: "user-value", OTHER_ALIAS: "user-value", EMPTY_KEY: "" });
    assert.equal(parse(cleaned).records.scoped, null);
  });

  it("updates an aliased scoped ref name without keeping a top-level key copy", async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-rotate-alias-name-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const { settingsPath, credentialsPath, dataDir } = deepseekPathsFor({ home });
    const old = "fw_test_alias_name_before";
    const next = "fw_test_alias_name_after";
    await enableDeepseekFireworks({ settingsPath, credentialsPath, dataDir, effectiveApiKey: old });
    const profile = deepseekNexusProfile(settingsPath);
    for (const rotate of [true, false]) {
      await writeFile(profile.credentialsPath, [
        "version: 1", "refName: &refName NEXUS_DSH_FIREWORKS_API_KEY", `keyValue: &keyValue ${old}`,
        "refs:", "  *refName : *keyValue", "  OTHER_KEY: *keyValue", "  USER_KEY: user-value", "",
      ].join("\n"));
      if (rotate) {
        assert.equal(await refreshDeepseekGatewayKey({ settingsPath, fireworksKey: next, expectedCurrentKey: old }), true);
        const updated = await readFile(profile.credentialsPath, "utf8");
        assert.ok(!updated.includes(old));
        assert.match(updated, /\*refName/);
        assert.deepEqual(parse(updated).refs, { NEXUS_DSH_FIREWORKS_API_KEY: next, OTHER_KEY: null, USER_KEY: "user-value" });
      }
      const off = await runFireconnect(["deepseek", "off"], { HOME: home });
      assert.equal(off.code, 0, off.stderr);
      const cleaned = await readFile(profile.credentialsPath, "utf8");
      assert.ok(!cleaned.includes(next) && !cleaned.includes(old));
      assert.deepEqual(parse(cleaned).refs, { OTHER_KEY: null, USER_KEY: "user-value" });
      if (rotate) await enableDeepseekFireworks({ settingsPath, credentialsPath, dataDir, effectiveApiKey: old });
    }
  });

  it("rejects an explicit firerouter selection", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "fc-deepseek-firerouter-manual-"));
    await mkdir(path.join(home, ".dsh"), { recursive: true });
    const result = await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], { HOME: home, FIREWORKS_API_KEY: "", ANTHROPIC_API_KEY: "", OPENAI_API_KEY: "" }), await runFireconnect([
        "deepseek",
        "on",
        "--model",
        "accounts/fireworks/routers/firerouter"], { HOME: home, FIREWORKS_API_KEY: "", ANTHROPIC_API_KEY: "", OPENAI_API_KEY: "" }));
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /is no longer supported/);
    const { settings } = await readDeepseekSettingsIfExists(deepseekSettingsPath(home));
    assert.equal(deepseekCurrentModelId(settings), null);
  });

  it("rejects bare firerouter without a forwardable Anthropic key", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "fc-deepseek-firerouter-refused-"));
    await mkdir(path.join(home, ".dsh"), { recursive: true });
    const result = await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], { HOME: home, FIREWORKS_API_KEY: "", ANTHROPIC_API_KEY: "", OPENAI_API_KEY: "" }), await runFireconnect(["deepseek", "on", "--model", "firerouter"], { HOME: home, FIREWORKS_API_KEY: "", ANTHROPIC_API_KEY: "", OPENAI_API_KEY: "" }));
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /is no longer supported/);
    const { settings } = await readDeepseekSettingsIfExists(deepseekSettingsPath(home));
    assert.equal(deepseekCurrentModelId(settings), null);
  });

  it("key refresh writes only the Nexus profile credentials, even when missing", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "fc-deepseek-env-"));
    const settingsPath = deepseekSettingsPath(home);
    const shared = deepseekCredentialsPath(home);
    const profile = deepseekNexusProfile(settingsPath);
    const env = { HOME: home, FIREWORKS_API_KEY: "" };
    await seedKeychainConfig(home, "fw_test_key_12345");
    const on = await runFireconnect(["deepseek", "on"], env);
    assert.equal(on.code, 0, on.stderr);
    await unlink(profile.credentialsPath);
    assert.equal(await refreshDeepseekGatewayKey({ settingsPath, fireworksKey: "fw_test_key_12345" }), true);
    assert.equal(await readNexusDeepseekKey(settingsPath), "fw_test_key_12345");
    assert.equal(await refreshDeepseekGatewayKey({ settingsPath, fireworksKey: "fw_test_key_12345" }), false);
    assert.equal(await refreshDeepseekGatewayKey({ settingsPath, fireworksKey: "fw_test_rotated_key" }), true);
    assert.equal(await readNexusDeepseekKey(settingsPath), "fw_test_rotated_key");
    await assert.rejects(readFile(shared), { code: "ENOENT" });
    await assert.rejects(readFile(deepseekEnvPath(shared)), { code: "ENOENT" });
  });

  it("off retains plugin overrides after removing the last managed config fields", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-plugin-overrides-"));
    const settingsPath = deepseekSettingsPath(home);
    const profile = deepseekNexusProfile(settingsPath);
    await enableDeepseekFireworks({
      settingsPath, credentialsPath: deepseekCredentialsPath(home),
      dataDir: deepseekDataDir(home), effectiveApiKey: "fw_test_plugin_overrides",
    });
    const { entries } = await readDeepseekProfilePatch(profile.patchPath);
    for (const entry of entries) entry.disabled = true;
    await writeFile(profile.patchPath, stringify(entries));
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(off.code, 0, off.stderr);
    assert.deepEqual((await readDeepseekProfilePatch(profile.patchPath)).entries,
      entries.map(({ config: _config, ...entry }) => entry));
    assert.equal(await readNexusDeepseekKey(settingsPath), "");
  });

  it("on and off leave shared settings and credentials byte-for-byte", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "fc-deepseek-"));
    const settingsPath = deepseekSettingsPath(home);
    const shared = deepseekCredentialsPath(home);
    const profile = deepseekNexusProfile(settingsPath);
    const originalSettings = "theme:\n  mode: dark\n";
    const originalCredentials = "version: 1\nrefs: { DEEPSEEK_API_KEY: example-key }\nrecords: {}\n";
    const originalEnv = "OTHER=keep\n";
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await writeFile(settingsPath, originalSettings);
    await writeFile(shared, originalCredentials);
    await writeFile(deepseekEnvPath(shared), originalEnv);
    const env = { HOME: home, FIREWORKS_API_KEY: "" };

    await seedKeychainConfig(home, "fw_test_key_12345");
    const on = await runFireconnect(["deepseek", "on"], env);
    assert.equal(on.code, 0, on.stderr);
    const enabled = await readFile(profile.patchPath, "utf8");
    assert.match(enabled, /provider: fireworks/);
    assert.match(enabled, /apiKeyEnv: NEXUS_DSH_FIREWORKS_API_KEY/);
    assert.match(enabled, /baseURL: https:\/\/api\.fireworks\.ai\/inference\/v1/);
    assert.match(enabled, /auto/);
    assert.match(await readFile(profile.credentialsPath, "utf8"), /version: 1\nrefs:\n/);
    assert.equal(await readNexusDeepseekKey(settingsPath), "fw_test_key_12345");
    const checkShared = async () => {
      assert.equal(await readFile(settingsPath, "utf8"), originalSettings);
      assert.equal(await readFile(shared, "utf8"), originalCredentials);
      assert.equal(await readFile(deepseekEnvPath(shared), "utf8"), originalEnv);
    };
    await checkShared();
    const off = await runFireconnect(["deepseek", "off"], env);
    assert.equal(off.code, 0, off.stderr);
    await checkShared();
    await assert.rejects(readFile(profile.credentialsPath), { code: "ENOENT" });
    await assert.rejects(readFile(profile.patchPath), { code: "ENOENT" });
    await assert.rejects(readFile(profile.manifestPath), { code: "ENOENT" });
  });

  it("on bakes keychain key into credentials", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "fc-deepseek-keychain-"));
    await mkdir(path.join(home, ".dsh"), { recursive: true });
    await seedKeychainConfig(home, "fw_test_key_12345");
    const onResult = await runFireconnect(["deepseek", "on"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(onResult.code, 0, onResult.stderr);
    assert.match(onResult.stdout, /DeepSeek Harness → Fireworks · auto/);

    assert.equal(await readNexusDeepseekKey(deepseekSettingsPath(home)), "fw_test_key_12345");
  });

  it("on reuses baked credentials when global config and env are unset", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "fc-deepseek-reuse-"));
    await mkdir(path.join(home, ".dsh"), { recursive: true });
    const first = await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], { HOME: home, FIREWORKS_API_KEY: "" }), await runFireconnect(["deepseek", "on", "--model", "deepseek-v4-flash"], { HOME: home, FIREWORKS_API_KEY: "" }));
    assert.equal(first.code, 0, first.stderr);

    await writeGlobalConfig(home, { apiKey: "" });
    resetSecretStoreForTests();

    const second = await runFireconnect(
      ["deepseek", "on", "--model", "kimi-fast-latest"],
      { HOME: home, FIREWORKS_API_KEY: "" },
    );
    assert.equal(second.code, 0, second.stderr);
    assert.equal((await readProfileConfig(home, "agent-default-model")).model, "kimi-fast-latest");
    assert.equal(await readNexusDeepseekKey(deepseekSettingsPath(home)), "fw_test_key_12345");
  });

  it("status reports fireworks provider and model", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "fc-deepseek-status-"));
    await mkdir(path.join(home, ".dsh"), { recursive: true });
    const on = await (await runFireconnect(["login", "--api-key", "fw_test_key_12345"], { HOME: home, FIREWORKS_API_KEY: "" }), await runFireconnect(["deepseek", "on", "--model", "deepseek-v4-flash"], { HOME: home, FIREWORKS_API_KEY: "" }));
    assert.equal(on.code, 0, on.stderr);

    const status = await runFireconnect(
      ["deepseek", "status", "--json"],
      { HOME: home, FIREWORKS_API_KEY: "" },
    );
    assert.equal(status.code, 0, status.stderr);
    const payload = JSON.parse(status.stdout);
    assert.equal(payload.harness, "deepseek");
    assert.equal(payload.provider, "fireworks");
    assert.equal(payload.current.main, "deepseek-v4-flash");
    assert.equal(payload.hasAuthToken, true);

    const { ownerPath } = deepseekNexusProfile(deepseekSettingsPath(home));
    assert.match(await readFile(ownerPath, "utf8"), /^nexus [0-9a-f]{64}\n$/);

    const off = await runFireconnect(["deepseek", "off"], { HOME: home });
    assert.equal(off.code, 0, off.stderr);
    const after = await runFireconnect(["deepseek", "status", "--json"], {
      HOME: home,
      FIREWORKS_API_KEY: "",
    });
    assert.equal(after.code, 0, after.stderr);
    assert.equal(JSON.parse(after.stdout).provider, null);
    await assert.rejects(readFile(ownerPath), { code: "ENOENT" });
  });
});
