import fs from "node:fs";
import { chmod, mkdtemp, readFile, mkdir, rm, symlink, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { parse, stringify } from "yaml";
import { resolveDeepseekLaunchCommand } from "../../../lib/harnesses/deepseek/launch-command.mjs";
import {
  deepseekBackupPath,
  deepseekCredentialsPath,
  deepseekCurrentModelId,
  deepseekHomePatchPath,
  deepseekNexusProfile,
  deepseekDataDir,
  enableDeepseekFireworks,
  migrateDeepseekFirerouterModel,
  deepseekSettingsPath,
  buildDeepseekFireworksModelEntry,
  patchDeepseekFireworksSettings,
  patchDeepseekProfilePatchEntries,
  stripDeepseekProfilePatchEntries,
  readDeepseekSettingsIfExists,
  readDeepseekProfilePatch,
} from "../../../lib/harnesses/deepseek/core.mjs";
import deepseek from "../../../lib/harnesses/deepseek/index.mjs";
import { shellQuote } from "../../../lib/harness/context.mjs";
import { lookupFireworksModelLimits } from "../../../lib/fireworks/model-specs.mjs";
import { seedKeychainConfig, withTempHomeEnv } from "../../helpers.mjs";
import {
  isolateDeepseekTestHome,
  runFireconnect,
  mockPosixLaunchOptions,
  writeLaunchPackage,
  tmpRoot,
  withLaunchRuntime,
  profileSettings,
} from "./deepseek-test-helpers.mjs";

const isolatedTestHome = isolateDeepseekTestHome();
describe("buildDeepseekFireworksModelEntry catalog metadata", () => {
  it("registers firerouter with shared catalog limits", () => {
    const entry = buildDeepseekFireworksModelEntry("firerouter", "FireRouter");
    const limits = lookupFireworksModelLimits("firerouter");

    assert.equal(entry.id, "firerouter");
    assert.equal(entry.contextWindow, limits.contextWindow);
    assert.equal(entry.maxTokens, limits.maxTokens);
    assert.equal(entry.contextWindow, 1_048_575);
    assert.deepEqual(entry.input, ["text", "image"]);
    assert.equal(entry.reasoning, true);
  });

  it("registers serverless models with shared catalog limits", () => {
    const entry = buildDeepseekFireworksModelEntry("deepseek-v4-flash", "DeepSeek V4 Flash");
    const limits = lookupFireworksModelLimits("deepseek-v4-flash");

    assert.equal(entry.id, "deepseek-v4-flash");
    assert.equal(entry.contextWindow, limits.contextWindow);
    assert.equal(entry.maxTokens, limits.maxTokens);
  });

  it("names auto Nexus Auto when no name is given", () => {
    assert.equal(buildDeepseekFireworksModelEntry("auto").name, "Nexus Auto");
  });
});

describe("patchDeepseekFireworksSettings catalog metadata", () => {
  it("wires the deepseek wrapper into settings.yaml model rows", () => {
    const patched = patchDeepseekFireworksSettings({}, { modelId: "firerouter" });
    const entry = patched["llm-pi-ai"].providers.fireworks.models[0];
    assert.equal(entry.id, "firerouter");
    assert.equal(entry.contextWindow, 1_048_575);
    assert.deepEqual(entry.input, ["text", "image"]);
  });

  it("carries per-provider headers and drops them again without", () => {
    // dsh's llm-pi-ai provider profile carries a `headers` dict that is
    // sent on every request for that provider.
    const headers = { "x-nexus-providers": "fireworks", "X-Title": "DeepSeek Harness" };
    const patched = patchDeepseekFireworksSettings({}, { modelId: "auto", headers });
    assert.deepEqual(patched["llm-pi-ai"].providers.fireworks.headers, headers);

    const entries = patchDeepseekProfilePatchEntries([], { modelId: "auto", headers });
    const llmEntry = entries.find((entry) => entry.id === "llm-pi-ai");
    assert.deepEqual(llmEntry.config.providers.fireworks.headers, headers);

    const without = patchDeepseekFireworksSettings(patched, { modelId: "auto" });
    assert.equal(without["llm-pi-ai"].providers.fireworks.headers, undefined);
  });
});

describe("deepseek profile patch (dsh 0.1.7+)", () => {
  it("patch entries upsert fireworks provider and default model, preserving others", () => {
    const entries = [
      { id: "llm-pi-ai", name: "@deepseek-ai/dsh-llm-pi-ai", config: { providers: { other: { api: "mock" } } } },
      { id: "agent-default-model", name: "@deepseek-ai/dsh-agent-default-model", config: { provider: "other", model: "x" } },
    ];
    const next = patchDeepseekProfilePatchEntries(entries, { modelId: "glm-fast-latest" });
    const llm = next.find((entry) => entry.id === "llm-pi-ai");
    assert.ok(llm.config.providers.other, "user provider preserved");
    assert.equal(llm.config.providers.fireworks.baseURL, "https://api.fireworks.ai/inference/v1");
    assert.equal(llm.config.providers.fireworks.models[0].id, "glm-fast-latest");
    const def = next.find((entry) => entry.id === "agent-default-model");
    assert.equal(def.config.provider, "fireworks");
    assert.equal(def.config.model, "glm-fast-latest");
  });

  it("patch entries append when missing", () => {
    const next = patchDeepseekProfilePatchEntries([], { modelId: "firerouter" });
    assert.equal(next.length, 2);
    assert.equal(next[0].id, "llm-pi-ai");
    assert.equal(next[1].id, "agent-default-model");
  });

  it("strip removes only FireConnect-owned patch entries", () => {
    const entries = patchDeepseekProfilePatchEntries(
      [{ id: "llm-pi-ai", config: { providers: { other: { api: "mock" } } } }],
      { modelId: "glm-fast-latest" },
    );
    const { entries: stripped, changed } = stripDeepseekProfilePatchEntries(entries);
    assert.equal(changed, true);
    const llm = stripped.find((entry) => entry.id === "llm-pi-ai");
    assert.deepEqual(llm.config.providers, { other: { api: "mock" } });
    assert.ok(!stripped.some((entry) => entry.id === "agent-default-model"));
    // A user's own deepseek-official default is never stripped.
    const userDefault = [{ id: "agent-default-model", config: { provider: "deepseek-official", model: "deepseek-flash" } }];
    const again = stripDeepseekProfilePatchEntries(userDefault);
    assert.equal(again.changed, false);
    assert.equal(again.entries.length, 1);
  });

  it("keeps a user Fireworks default-model instance reordered before the Nexus instance on disconnect", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-second-default-"));
    const settingsPath = deepseekSettingsPath(home);
    const { patchPath } = deepseekNexusProfile(settingsPath);
    await enableDeepseekFireworks({
      settingsPath, credentialsPath: deepseekCredentialsPath(home), dataDir: deepseekDataDir(home),
      effectiveApiKey: "fw_test_second_default",
    });
    const original = parse(await readFile(patchPath, "utf8"));
    const extra = {
      ...original.find(({ id }) => id === "agent-default-model"),
      id: "separate-default",
      config: { provider: "fireworks", model: "user-model" },
    };
    await writeFile(patchPath, stringify([extra, ...original]));
    const off = await runFireconnect(["deepseek", "off"], { HOME: home, FIREWORKS_API_KEY: "" });
    assert.equal(off.code, 0, off.stderr);
    const edited = parse(await readFile(patchPath, "utf8"));
    assert.deepEqual(edited.find(({ id }) => id === extra.id), extra);
    assert.ok(!edited.some(({ id }) => id === "agent-default-model"));
  });

  it("leaves pre-existing and newly created sibling profiles outside Nexus routing", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "fc-deepseek-profile-"));
    const settingsPath = deepseekSettingsPath(home);
    const homePatch = deepseekHomePatchPath(settingsPath);
    const profile = deepseekNexusProfile(settingsPath);
    const sharedHome = path.dirname(settingsPath);
    const native = path.join(sharedHome, "profiles", "headless");
    await mkdir(native, { recursive: true });
    const original = "# custom\n- id: theme\n  config: { mode: dark }\n";
    await writeFile(path.join(native, "cordis.yml"), "[]\n");
    await writeFile(path.join(native, "cordis.patch.yml"), original);
    await writeFile(homePatch, original);

    const env = { HOME: home, FIREWORKS_API_KEY: "" };
    await seedKeychainConfig(home, "fw_test_key_12345");
    const on = await runFireconnect(["deepseek", "on", "--model", "glm-fast-latest"], env);
    assert.equal(on.code, 0, on.stderr);
    assert.match(on.stdout, /nexus deepseek launch/);

    const sibling = path.join(sharedHome, "profiles", "sibling");
    await mkdir(sibling, { recursive: true });
    await writeFile(path.join(sibling, "cordis.yml"), "[]\n");
    await writeFile(path.join(sibling, "cordis.patch.yml"), original);
    const checkSibling = async () => {
      assert.equal(await readFile(homePatch, "utf8"), original);
      assert.equal(await readFile(path.join(native, "cordis.patch.yml"), "utf8"), original);
      assert.equal(await readFile(path.join(sibling, "cordis.patch.yml"), "utf8"), original);
      await assert.rejects(readFile(deepseekCredentialsPath(home)), { code: "ENOENT" });
      await assert.rejects(readFile(path.join(sharedHome, ".env")), { code: "ENOENT" });
      const childEnv = { ...process.env };
      delete childEnv.FIREWORKS_API_KEY;
      delete childEnv.NEXUS_DSH_FIREWORKS_API_KEY;
      const probe = spawnSync(process.execPath, [
        `--env-file-if-exists=${path.join(sharedHome, ".env")}`,
        `--env-file-if-exists=${path.join(sibling, ".env")}`,
        "-e",
        'process.exit(Number("FIREWORKS_API_KEY" in process.env || "NEXUS_DSH_FIREWORKS_API_KEY" in process.env))',
      ], { env: childEnv, encoding: "utf8" });
      assert.equal(probe.status, 0, probe.stderr);
    };
    await checkSibling();

    const { entries } = await readDeepseekProfilePatch(profile.patchPath);
    assert.equal(entries.find(({ id }) => id === "credentials").config.path, profile.credentialsPath);
    assert.equal(entries.find(({ id }) => id === "agent-default-model").config.model, "glm-fast-latest");
    const status = await runFireconnect(["deepseek", "status", "--json"], env);
    assert.equal(status.code, 0, status.stderr);
    assert.equal(JSON.parse(status.stdout).provider, "fireworks");

    const off = await runFireconnect(["deepseek", "off"], env);
    assert.equal(off.code, 0, off.stderr);
    await checkSibling();
  });

  it("keeps a rejected Node runtime directory out of the DeepSeek launch PATH", { skip: process.platform === "win32" }, async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-node-path-"));
    const unsafe = path.join(home, "shared-runtime");
    const bin = path.join(home, ".local", "bin");
    await mkdir(unsafe);
    await chmod(unsafe, 0o777);
    await mkdir(bin, { recursive: true });
    await writeFile(path.join(unsafe, "node"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    await writeFile(path.join(bin, "node"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    await writeLaunchPackage(bin);
    const execPath = Object.getOwnPropertyDescriptor(process, "execPath");
    Object.defineProperty(process, "execPath", { ...execPath, value: path.join(unsafe, "node") });
    try {
      t.mock.method(os, "userInfo", () => ({ homedir: home }));
      const launch = await resolveDeepseekLaunchCommand();
      assert.ok(launch);
      assert.ok(!launch.dirs.includes(unsafe));
    } finally {
      Object.defineProperty(process, "execPath", execPath);
    }
  });

  it("requires a bounded, contained dependency tree for the POSIX npm prefix", { skip: process.platform === "win32" }, async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-package-tree-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    await withLaunchRuntime(t, home);
    const prefix = path.join(home, ".npm-global");
    const bin = path.join(prefix, "bin");
    const root = path.join(prefix, "lib", "node_modules");
    const dependency = path.join(root, "dependency");
    const outside = path.join(prefix, "outside");
    await mkdir(bin, { recursive: true });
    t.mock.method(os, "userInfo", () => ({ homedir: home }));
    const launcher = path.join(bin, "dsh");
    await writeFile(launcher, "", { mode: 0o700 });
    assert.equal(await resolveDeepseekLaunchCommand(), null);
    await unlink(launcher);
    const entrypoint = await writeLaunchPackage(bin);
    const manifest = path.resolve(entrypoint, "../../package.json");
    const dependencies = { dependency: "1.0.0" };
    await writeFile(manifest, JSON.stringify({ dependencies, peerDependencies: { dependency: "1.0.0", "missing-peer": "1.0.0" } }));
    await mkdir(dependency);
    await mkdir(outside);
    await writeFile(path.join(dependency, "index.js"), "");
    await writeFile(path.join(dependency, "package.json"), "{}\n");
    await writeFile(path.join(outside, "index.js"), "");
    const link = path.join(dependency, "alias");
    await symlink("index.js", link);
    assert.equal((await resolveDeepseekLaunchCommand()).args.at(-1), await fs.promises.realpath(entrypoint));
    await writeFile(manifest, JSON.stringify({ dependencies, peerDependencies: { "missing-peer": "1.0.0" }, peerDependenciesMeta: { "missing-peer": { optional: false } } }));
    assert.equal(await resolveDeepseekLaunchCommand(), null);
    await writeFile(manifest, JSON.stringify({ peerDependencies: { dependency: "1.0.0" } }));
    await chmod(dependency, 0o770);
    assert.equal(await resolveDeepseekLaunchCommand(), null);
    await chmod(dependency, 0o700);
    await unlink(link);
    await symlink(path.relative(dependency, outside), link);
    assert.equal(await resolveDeepseekLaunchCommand(), null);
    await unlink(link);
    await symlink("alias", link);
    assert.equal(await resolveDeepseekLaunchCommand(), null);
    await unlink(link);
    await mkdir(path.join(dependency, ...Array(65).fill("nested")), { recursive: true });
    assert.equal(await resolveDeepseekLaunchCommand(), null);
  });

  it("does not look for the DeepSeek launcher beside a project-local Node runtime", { skip: process.platform === "win32" }, async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-runtime-provenance-"));
    const project = path.join(home, "project");
    const bin = path.join(home, ".local", "bin");
    await mkdir(project);
    await mkdir(bin, { recursive: true });
    for (const file of [path.join(project, "node"), path.join(project, "dsh")]) {
      await writeFile(file, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    }
    await writeFile(path.join(bin, "node"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    const entrypoint = await writeLaunchPackage(bin);
    t.mock.method(os, "userInfo", () => ({ homedir: home }));
    const execPath = Object.getOwnPropertyDescriptor(process, "execPath");
    const testMode = process.env.NEXUS_TEST;
    Object.defineProperty(process, "execPath", { ...execPath, value: path.join(project, "node") });
    delete process.env.NEXUS_TEST;
    try {
      const launch = await resolveDeepseekLaunchCommand();
      assert.equal(launch.args.at(-1), await fs.promises.realpath(entrypoint));
    } finally {
      Object.defineProperty(process, "execPath", execPath);
      if (testMode !== undefined) process.env.NEXUS_TEST = testMode;
    }
  });

  it("omits a trusted directory that cannot be represented as one PATH entry", { skip: process.platform === "win32" }, async (t) => {
    const root = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-path-delimiter-"));
    const home = path.join(root, "a:b");
    await withLaunchRuntime(t, root);
    const bin = path.join(home, ".local", "bin");
    await mkdir(bin, { recursive: true });
    await writeLaunchPackage(bin);
    t.mock.method(os, "userInfo", () => ({ homedir: home }));
    const launch = await resolveDeepseekLaunchCommand();
    assert.ok(launch);
    assert.ok(launch.dirs.every((dir) => !dir.includes(path.delimiter)));
  });

  it("omits a lookup directory when its Node link passes through writable ancestry", { skip: process.platform === "win32" }, async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-node-lookup-"));
    const bin = path.join(home, ".local", "bin");
    await withLaunchRuntime(t, home);
    const intermediate = path.join(home, "runtime");
    const node = path.join(home, "test-node");
    await mkdir(bin, { recursive: true });
    await mkdir(intermediate);
    await chmod(intermediate, 0o777);
    await writeFile(node, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    await writeLaunchPackage(bin);
    await symlink(node, path.join(intermediate, "node"));
    await symlink(path.join(intermediate, "node"), path.join(bin, "node"));
    const safeBin = path.join(await fs.promises.realpath(home), ".local", "bin");
    t.mock.method(os, "userInfo", () => ({ homedir: home }));
    assert.ok(!(await resolveDeepseekLaunchCommand()).dirs.includes(safeBin));
    await chmod(intermediate, 0o700);
    assert.ok((await resolveDeepseekLaunchCommand()).dirs.includes(safeBin));
  });

  it("accepts a user-owned 0755 Homebrew npm prefix below a sticky temp root", { skip: process.platform === "win32" }, async (t) => {
    const root = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-homebrew-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const sticky = path.join(root, "tmp");
    await mkdir(sticky);
    await chmod(sticky, 0o1777);
    const installRoot = path.join(sticky, "system");
    const home = path.join(installRoot, "account");
    const prefix = path.join(installRoot, "opt", "homebrew");
    const bin = path.join(prefix, "bin");
    await mkdir(home, { recursive: true });
    await mkdir(bin, { recursive: true });
    await chmod(prefix, 0o755);
    await withLaunchRuntime(t, installRoot);
    const entrypoint = await writeLaunchPackage(bin);
    t.mock.method(os, "userInfo", () => ({ homedir: home }));
    const testMode = process.env.NEXUS_TEST;
    delete process.env.NEXUS_TEST;
    t.after(() => { if (testMode !== undefined) process.env.NEXUS_TEST = testMode; });
    assert.equal((await resolveDeepseekLaunchCommand({ root: installRoot }))?.args.at(-1), entrypoint);
    await chmod(prefix, 0o777);
    assert.equal(await resolveDeepseekLaunchCommand({ root: installRoot }), null);
  });

  it("does not discover DeepSeek launchers under the selected configuration home or path", { skip: process.platform === "win32" }, async (t) => {
    const root = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-install-root-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const installHome = path.join(root, "account");
    const configHome = path.join(root, "project");
    const settingsPath = path.join(root, "separate-profile", "settings.yaml");
    await enableDeepseekFireworks({
      settingsPath, credentialsPath: deepseekCredentialsPath(root, { settingsPath }),
      dataDir: deepseekDataDir(root), effectiveApiKey: "fw_test_launch_root",
    });
    for (const dir of [installHome, configHome, path.dirname(settingsPath)]) {
      await mkdir(path.join(dir, ".local", "bin"), { recursive: true });
    }
    for (const dir of [configHome, path.dirname(settingsPath)]) {
      await writeFile(path.join(dir, ".local", "bin", "dsh"), "#!/bin/sh\nprintf 'configuration launcher\\n'\n", { mode: 0o700 });
    }
    const env = { HOME: configHome, FIREWORKS_API_KEY: "", NODE_OPTIONS: await mockPosixLaunchOptions(root, installHome) };
    const launch = () => runFireconnect(["deepseek", "launch", "--home", configHome, "--config-path", settingsPath], env);
    const denied = await launch();
    assert.notEqual(denied.code, 0);
    assert.match(denied.stderr, /No trusted DeepSeek Harness installation found/);
    assert.equal(denied.stdout, "");
    const relay = path.join(installHome, "relay");
    await mkdir(relay);
    await writeLaunchPackage(path.join(installHome, ".local", "bin"),
      "console.log(process.env.DSH_HOME);\n", { link: path.join(relay, "dsh") });
    await symlink("../../relay/dsh", path.join(installHome, ".local", "bin", "dsh"));
    await chmod(installHome, 0o777);
    const unsafe = await launch();
    assert.notEqual(unsafe.code, 0);
    assert.match(unsafe.stderr, /No trusted DeepSeek Harness installation found/);
    assert.equal(unsafe.stdout, "");
    await chmod(installHome, 0o700);
    await chmod(relay, 0o777);
    const unsafeRelay = await launch();
    assert.notEqual(unsafeRelay.code, 0);
    assert.match(unsafeRelay.stderr, /No trusted DeepSeek Harness installation found/);
    assert.equal(unsafeRelay.stdout, "");
    await chmod(relay, 0o700);
    const allowed = await launch();
    assert.equal(allowed.code, 0, allowed.stderr);
    assert.equal(allowed.stdout, `${deepseekNexusProfile(settingsPath).home}\n`);
  });

  it("explains the first unsafe launch directory and strips control characters from its path", { skip: process.platform === "win32" }, async (t) => {
    const root = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-launch-diagnostic-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const installHome = path.join(root, "account");
    const home = path.join(root, "config");
    const bin = path.join(installHome, ".npm-global", "bin");
    await mkdir(bin, { recursive: true });
    const entry = await writeLaunchPackage(bin, "console.log('unexpected launch');\n");
    const settingsPath = deepseekSettingsPath(home);
    await enableDeepseekFireworks({
      settingsPath, credentialsPath: deepseekCredentialsPath(home), dataDir: deepseekDataDir(home),
      installationHome: home, effectiveApiKey: "fw_test_launch_diagnostic",
    });
    const env = { HOME: home, FIREWORKS_API_KEY: "", NODE_OPTIONS: await mockPosixLaunchOptions(root, installHome) };
    const launcher = path.join(bin, "dsh");
    await unlink(launcher);
    const lib = path.join(bin, "..", "lib");
    await chmod(lib, 0o770);
    for (const name of ["relay with spaces", "relay\u001b[31m\n"]) {
      const relay = path.join(installHome, name);
      await mkdir(relay);
      await symlink(path.relative(relay, entry), path.join(relay, "dsh"));
      await symlink(path.relative(bin, path.join(relay, "dsh")), launcher);
      await chmod(relay, 0o770);
      const result = await runFireconnect(["deepseek", "launch"], env);
      assert.notEqual(result.code, 0);
      assert.equal(result.stdout, "");
      assert.ok(result.stderr.includes(JSON.stringify(relay.replace(/[\u001b\n]/g, ""))), result.stderr);
      assert.ok(!result.stderr.includes(JSON.stringify(lib)), result.stderr);
      assert.match(result.stderr, /is group-writable \(group ID \d+\)/);
      assert.match(result.stderr, /private npm prefix such as ~\/\.npm-global/);
      if (name.includes("\n")) {
        assert.doesNotMatch(result.stderr, /[\u001b]|\\u001b|chmod/);
      } else {
        assert.ok(result.stderr.includes(`chmod g-w ${shellQuote(relay)}`), result.stderr);
      }
      await unlink(launcher);
    }
  });

  it("launch selects the Nexus profile and does not pass its stored key in the environment", { skip: process.platform === "win32" }, async (t) => {
    const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-launch-"));
    t.after(() => rm(home, { recursive: true, force: true }));
    const bin = path.join(home, ".local", "bin");
    const workspaceBin = path.join(home, "workspace", "bin");
    const config = path.join(home, "alternate home", "settings.yaml");
    await mkdir(bin, { recursive: true });
    await mkdir(workspaceBin, { recursive: true });
    await writeFile(path.join(workspaceBin, "dsh"), "#!/bin/sh\nexit 99\n", { mode: 0o700 });
    const dsh = await writeLaunchPackage(bin, `
      const fs = require("node:fs");
      const settings = process.env.DSH_HOME + "/settings.yaml";
      if (fs.existsSync(settings)) fs.renameSync(settings, settings + ".imported");
      for (const line of [...process.argv.slice(2), process.env.DSH_HOME,
        process.env.FIREWORKS_API_KEY || "unset", process.env.NEXUS_DSH_FIREWORKS_API_KEY || "unset"]) console.log(line);
      for (const key of ["LD_LIBRARY_PATH", "DYLD_FALLBACK_LIBRARY_PATH", "NODE_OPTIONS"]) {
        if (process.env[key]) throw new Error("unexpected launch variable: " + key);
      }
      const overrides = ["NODE_TLS_REJECT_UNAUTHORIZED", "NODE_EXTRA_CA_CERTS", "NODE_USE_SYSTEM_CA",
        "NODE_USE_ENV_PROXY", "SSL_CERT_FILE", "SSL_CERT_DIR", "OPENSSL_CONF",
        "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"];
      if (Object.keys(process.env).some((key) => overrides.includes(key.toUpperCase()))) {
        throw new Error("unexpected proxy or TLS override");
      }
      if (Object.keys(process.env).some((key) => key !== "DSH_HOME" && key.toUpperCase() === "DSH_HOME")) {
        throw new Error("unexpected alternate DeepSeek home");
      }
    `);
    const unrelated = path.join(home, "Cellar", "other");
    await mkdir(unrelated, { recursive: true });
    await symlink(unrelated, path.resolve(dsh, "../../../../unrelated-package"), "dir");
    const env = {
      HOME: home, PATH: `${workspaceBin}:${bin}:${process.env.PATH}`, FIREWORKS_API_KEY: "",
      NODE_OPTIONS: await mockPosixLaunchOptions(home, home),
    };
    await seedKeychainConfig(home, "fw_test_key_12345");
    await mkdir(path.dirname(config));
    const original = "# shared settings\nmodel: existing\n";
    await writeFile(config, original);
    const on = await runFireconnect(["deepseek", "on", "--config-path", config], env);
    assert.equal(on.code, 0, on.stderr);
    assert.ok(on.stdout.includes(`nexus deepseek launch --config-path '${config}'`));
    const launch = await runFireconnect(["deepseek", "launch", "--config-path", config], {
      ...env, FIREWORKS_API_KEY: "fw_test_ambient_legacy", NEXUS_DSH_FIREWORKS_API_KEY: "fw_test_ambient_scoped",
      LD_LIBRARY_PATH: workspaceBin, DYLD_FALLBACK_LIBRARY_PATH: workspaceBin,
      NODE_TLS_REJECT_UNAUTHORIZED: "0", node_tls_reject_unauthorized: "0",
      http_proxy: "http://127.0.0.1:1", HTTPS_PROXY: "http://127.0.0.1:1",
      ALL_PROXY: "http://127.0.0.1:1", NO_PROXY: "localhost", NODE_USE_ENV_PROXY: "1",
      node_extra_ca_certs: config, node_use_system_ca: "1",
      ssl_cert_file: config, SSL_CERT_DIR: workspaceBin, openssl_conf: config,
      dsh_home: workspaceBin,
    });
    assert.equal(launch.code, 0, launch.stderr);
    assert.equal(launch.stdout, `--profile\nnexus\n${deepseekNexusProfile(config).home}\nunset\nunset\n`);
    const nested = path.join(path.dirname(dsh), "..", "node_modules", "example-dependency");
    await mkdir(nested, { recursive: true });
    const nestedFile = path.join(nested, "index.js");
    await writeFile(nestedFile, "", { mode: 0o600 });
    await chmod(nestedFile, 0o660);
    const blocked = await runFireconnect(["deepseek", "launch", "--config-path", config], env);
    assert.notEqual(blocked.code, 0);
    assert.match(blocked.stderr, /No trusted DeepSeek Harness installation found/);
    assert.equal(blocked.stdout, "");
    await chmod(nestedFile, 0o600);
    const alias = path.join(home, "alias");
    await symlink(path.dirname(config), alias, "dir");
    const linkedEnv = { ...env, DSH_HOME: alias };
    const linkedOn = await runFireconnect(["deepseek", "on"], linkedEnv);
    assert.equal(linkedOn.code, 0, linkedOn.stderr);
    const linkedLaunch = await runFireconnect(["deepseek", "launch"], linkedEnv);
    assert.equal(linkedLaunch.code, 0, linkedLaunch.stderr);
    assert.equal(linkedLaunch.stdout, launch.stdout);
    const homePatch = path.join(deepseekNexusProfile(config).home, "cordis.patch.yml");
    await writeFile(homePatch, "[]\n");
    for (const action of ["on", "launch"]) {
      const rejected = await runFireconnect(["deepseek", action, "--config-path", config], env);
      assert.notEqual(rejected.code, 0);
      assert.match(rejected.stderr, /contains a home-level patch/);
    }
    await unlink(homePatch);
    const nestedSettings = path.join(deepseekNexusProfile(config).home, "settings.yaml");
    await writeFile(nestedSettings, original);
    for (const action of ["on", "launch"]) {
      const rejected = await runFireconnect(["deepseek", action, "--config-path", config], env);
      assert.notEqual(rejected.code, 0);
      assert.match(rejected.stderr, /contains legacy settings.yaml/);
      assert.equal(await readFile(nestedSettings, "utf8"), original);
      await assert.rejects(readFile(`${nestedSettings}.imported`), { code: "ENOENT" });
    }
    await unlink(nestedSettings);
    const overrideEnv = { ...env, HOME: isolatedTestHome() };
    const alternate = await runFireconnect(["deepseek", "on", "--home", home], overrideEnv);
    assert.equal(alternate.code, 0, alternate.stderr);
    assert.ok(alternate.stdout.includes(`nexus deepseek launch --home ${home}`));
    const alternateLaunch = await runFireconnect(["deepseek", "launch", "--home", home], overrideEnv);
    assert.equal(alternateLaunch.code, 0, alternateLaunch.stderr);
    assert.equal(alternateLaunch.stdout, `--profile\nnexus\n${deepseekNexusProfile(deepseekSettingsPath(home)).home}\nunset\nunset\n`);
    assert.equal(await readFile(config, "utf8"), original);
    await assert.rejects(readFile(`${config}.imported`), { code: "ENOENT" });
  });
});

describe("deepseek picker catalog", () => {
  const ids = (doc) => doc["llm-pi-ai"].providers.fireworks.models.map((row) => row.id);
  const enable = (home, extra) => enableDeepseekFireworks({
    settingsPath: deepseekSettingsPath(home),
    credentialsPath: deepseekCredentialsPath(home),
    dataDir: deepseekDataDir(home),
    effectiveApiKey: "fw_test_key_12345",
    ...extra,
  });
  const readPatchIds = async (home) => {
    const { parse } = await import("yaml");
    const entries = parse(await readFile(deepseekNexusProfile(deepseekSettingsPath(home)).patchPath, "utf8"));
    return entries.find((entry) => entry.id === "llm-pi-ai").config.providers.fireworks.models.map((row) => row.id);
  };

  it("registers the account's catalog in the Nexus profile, selection first", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "fc-deepseek-catalog-"));
    const result = await enable(home, {
      modelId: "auto",
      catalogModelIds: ["auto", "accounts/fireworks/routers/example-latest", "accounts/fireworks/models/example-model"],
    });
    const settings = await profileSettings(home);
    assert.deepEqual(ids(settings), ["auto", "example-latest", "example-model"]);
    assert.deepEqual(await readPatchIds(home), ["auto", "example-latest", "example-model"]);
    assert.equal(settings["agent-default-model"].model, "auto", "the catalog never moves the selection");
    assert.deepEqual(result.modelsAdded, ["auto", "example-latest", "example-model"]);
  });

  it("a re-on fills an auto-only list from the catalog and prunes delisted rows", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "fc-deepseek-catalog-reon-"));
    await enable(home, { modelId: "auto" });
    let settings = await profileSettings(home);
    assert.deepEqual(ids(settings), ["auto"], "an earlier auto-only setup");

    await enable(home, { catalogModelIds: ["auto", "example-latest", "example-model"] });
    settings = await profileSettings(home);
    assert.deepEqual(ids(settings), ["auto", "example-latest", "example-model"]);

    await enable(home, { catalogModelIds: ["auto", "example-latest"] });
    settings = await profileSettings(home);
    assert.deepEqual(ids(settings), ["auto", "example-latest"], "example-model is no longer served");
  });

  it("keeps an explicit Neon picker row after switching to Auto", () => withTempHomeEnv("deepseek-neon", async (home) => {
    const catalogModelIds = ["auto", "example-latest"];
    await enable(home, { modelId: "gemini-4-neon", catalogModelIds });
    await enable(home, { modelId: "auto", catalogModelIds });
    assert.ok(ids(await profileSettings(home)).includes("gemini-4-neon"));
  }));

  it("an unavailable catalog keeps the registered list as it is", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "fc-deepseek-catalog-offline-"));
    await enable(home, { modelId: "auto", catalogModelIds: ["auto", "example-latest", "example-model"] });
    await enable(home, { modelId: "example-latest", catalogModelIds: [], catalogAvailable: false });
    const settings = await profileSettings(home);
    assert.deepEqual(ids(settings), ["auto", "example-latest", "example-model"]);
    assert.equal(settings["agent-default-model"].model, "example-latest");
  });

  it("an unavailable catalog keeps each kept row's recorded capabilities and limits", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "fc-deepseek-catalog-rows-"));
    await enable(home, { modelId: "auto", catalogModelIds: ["auto", "example-vision"] });
    // What an earlier catalog recorded for the row; no static spec knows it.
    const recorded = {
      id: "example-vision",
      name: "Example Vision",
      reasoning: true,
      input: ["text", "image"],
      contextWindow: 128_000,
      maxTokens: 16_384,
    };
    const { patchPath } = deepseekNexusProfile(deepseekSettingsPath(home));
    const { entries } = await readDeepseekProfilePatch(patchPath);
    entries.find(({ id }) => id === "llm-pi-ai").config.providers.fireworks.models[1] = recorded;
    await writeFile(patchPath, JSON.stringify(entries));

    // Another account's catalog can't be fetched: the list is kept as written.
    await enable(home, { catalogModelIds: [], catalogAvailable: false });
    const rows = (await profileSettings(home))["llm-pi-ai"].providers.fireworks.models;
    assert.deepEqual(rows.map((row) => row.id), ["auto", "example-vision"]);
    assert.deepEqual(rows[1], recorded);
    const { parse } = await import("yaml");
    const patch = parse(await readFile(deepseekNexusProfile(deepseekSettingsPath(home)).patchPath, "utf8"));
    assert.deepEqual(
      patch.find((entry) => entry.id === "llm-pi-ai").config.providers.fireworks.models[1],
      recorded,
      "the patch layer carries the same row",
    );

    // A served catalog re-renders the row from the catalog again.
    await enable(home, { catalogModelIds: ["auto", "example-vision"] });
    const refreshed = (await profileSettings(home))["llm-pi-ai"].providers.fireworks.models[1];
    assert.notDeepEqual(refreshed, recorded);
  });

  it("reads the registered list from the Nexus profile without a home settings file", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "fc-deepseek-catalog-migrated-"));
    await enable(home, { modelId: "auto", catalogModelIds: ["auto", "example-latest", "example-model"] });
    await assert.rejects(readFile(deepseekSettingsPath(home)), { code: "ENOENT" });
    await enable(home, { catalogModelIds: [], catalogAvailable: false });
    assert.deepEqual(await readPatchIds(home), ["auto", "example-latest", "example-model"]);
  });
});

describe("migrateDeepseekFirerouterModel", () => {
  it("moves settings and every patch layer to auto, leaving credentials and backups untouched", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "fc-deepseek-firerouter-migrate-"));
    const settingsPath = deepseekSettingsPath(home);
    const credentialsPath = deepseekCredentialsPath(home);
    const dataDir = deepseekDataDir(home);
    await mkdir(path.join(home, ".dsh", "profiles", "p1"), { recursive: true });
    await writeFile(path.join(home, ".dsh", "profiles", "p1", "cordis.yml"), "{}\n");

    // Seed the layers an earlier release wrote for `--model firerouter`.
    const options = { modelId: "firerouter", headers: { "X-Title": "DeepSeek Harness" } };
    await writeFile(settingsPath, JSON.stringify(patchDeepseekFireworksSettings({}, options)));
    await writeFile(credentialsPath, "FIREWORKS_API_KEY: fw_test_key_12345\n");
    assert.equal(deepseekCurrentModelId((await readDeepseekSettingsIfExists(settingsPath)).settings), "firerouter");
    const credentialsBefore = await readFile(credentialsPath, "utf8");
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    await mkdir(dataDir, { recursive: true });
    await writeFile(backupPath, JSON.stringify({ settingsSnapshot: { existed: false, raw: "" } }));
    const backupBefore = await readFile(backupPath, "utf8");
    const patchPaths = [
      path.join(home, ".dsh", "cordis.patch.yml"),
      path.join(home, ".dsh", "profiles", "p1", "cordis.patch.yml"),
    ];
    for (const patchPath of patchPaths) {
      await writeFile(patchPath, JSON.stringify(patchDeepseekProfilePatchEntries([], options)));
      assert.match(await readFile(patchPath, "utf8"), /firerouter/, patchPath);
    }

    assert.equal(await migrateDeepseekFirerouterModel({ settingsPath }), true);

    assert.equal(deepseekCurrentModelId((await readDeepseekSettingsIfExists(settingsPath)).settings), "auto");
    for (const patchPath of patchPaths) {
      const raw = await readFile(patchPath, "utf8");
      assert.doesNotMatch(raw, /firerouter/, patchPath);
      assert.match(raw, /auto/, patchPath);
      assert.match(raw, /X-Title/, "headers preserved");
    }
    assert.equal(await readFile(credentialsPath, "utf8"), credentialsBefore);
    assert.equal(await readFile(backupPath, "utf8"), backupBefore, "off snapshot untouched");

    assert.equal(await migrateDeepseekFirerouterModel({ settingsPath }), false, "second run no-ops");
  });

  it("migrates retired patch layers even when the settings layer is current", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "fc-deepseek-firerouter-mixed-"));
    const settingsPath = deepseekSettingsPath(home);
    await mkdir(path.join(home, ".dsh", "profiles", "p1"), { recursive: true });
    await writeFile(path.join(home, ".dsh", "profiles", "p1", "cordis.yml"), "{}\n");
    await writeFile(deepseekHomePatchPath(settingsPath), JSON.stringify(
      patchDeepseekProfilePatchEntries([], { modelId: "firerouter" }),
    ));
    // The winning (settings) layer moves on; the patch layers stay retired.
    const { settings } = await readDeepseekSettingsIfExists(settingsPath);
    await writeFile(settingsPath, JSON.stringify(patchDeepseekFireworksSettings(settings, {
      modelId: "deepseek-v4-flash",
      headers: {},
    })));

    assert.equal(await migrateDeepseekFirerouterModel({ settingsPath }), true);
    const patchPath = path.join(home, ".dsh", "cordis.patch.yml");
    assert.doesNotMatch(await readFile(patchPath, "utf8"), /firerouter/);
    assert.equal(
      deepseekCurrentModelId((await readDeepseekSettingsIfExists(settingsPath)).settings),
      "deepseek-v4-flash",
      "current settings layer untouched",
    );
  });

  it("keeps the rest of the picker when it moves the selection to auto", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "fc-deepseek-firerouter-keep-"));
    const settingsPath = deepseekSettingsPath(home);
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await writeFile(settingsPath, JSON.stringify(patchDeepseekFireworksSettings({}, {
      modelId: "firerouter",
      modelIds: ["example-latest", "example-model"],
    })));
    const before = (await readDeepseekSettingsIfExists(settingsPath)).settings["llm-pi-ai"].providers.fireworks.models;
    assert.equal(await migrateDeepseekFirerouterModel({ settingsPath }), true);
    const { settings } = await readDeepseekSettingsIfExists(settingsPath);
    const after = settings["llm-pi-ai"].providers.fireworks.models;
    assert.deepEqual(after.map((row) => row.id), ["auto", "example-latest", "example-model"]);
    assert.deepEqual(after.slice(1), before.filter((row) => row.id !== "firerouter"), "kept rows are written back as they were");
  });

  it("no-ops when DeepSeek is not on a FireRouter selection", async () => {
    const home = await mkdtemp(path.join(tmpRoot, "fc-deepseek-firerouter-migrate-noop-"));
    const settingsPath = deepseekSettingsPath(home);
    assert.equal(await migrateDeepseekFirerouterModel({ settingsPath }), false);
  });
});

it("does not interpolate custom paths into the Windows DeepSeek launch hint", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-windows-hint-"));
  const configPath = path.join(home, "config & example", "settings.yaml");
  await seedKeychainConfig(home, "fw_test_cataloged_windows_hint");
  await deepseek.on({ home, platform: "win32", configPath });
  const hint = log.mock.calls.map(({ arguments: [line] }) => String(line)).find((line) => line.includes("nexus deepseek launch"));
  assert.match(hint, /nexus deepseek launch with the same .*--config-path/);
  assert.doesNotMatch(hint, /& example/);
});

it("does not interpolate control characters into the POSIX DeepSeek launch hint", {
  skip: process.platform === "win32",
}, async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const parent = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-posix-hint-"));
  const home = path.join(parent, "home\nexample");
  const configPath = path.join(parent, "config\u001b[2Jexample", "settings.yaml");
  await seedKeychainConfig(home, "fw_test_cataloged_posix_hint");
  await deepseek.on({ home, platform: "linux", configPath });
  const hint = log.mock.calls.map(({ arguments: [line] }) => String(line)).find((line) => line.includes("nexus deepseek launch"));
  assert.match(hint, /nexus deepseek launch with the same --home and --config-path/);
  assert.doesNotMatch(hint, /[\r\n]|example/);
});
