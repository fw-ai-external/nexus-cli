import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import { mkdir, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import nodeModule, { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { it } from "node:test";
import { writeGlobalConfig } from "../../../lib/config/global-config.mjs";
import { canonicalDeepseekPaths, deepseekRecoveryInventory, deepseekRecoveryTargets } from "../../../lib/harness/context.mjs";
import { syncBakedKeys } from "../../../lib/keys/sync.mjs";
import {
  deepseekCredentialsPath,
  deepseekBackupPath,
  deepseekDataDir,
  deepseekLegacyFiles,
  deepseekNexusProfile,
  deepseekNeedsKeySync,
  deepseekSettingsPath,
  disableDeepseekFireworks,
  enableDeepseekFireworks,
  migrateDeepseekFirerouterModel,
  patchDeepseekFireworksSettings,
  refreshDeepseekGatewayKey,
  removeDeepseekSavedProviderKeys,
  resolveDeepseekLaunchHome,
} from "../../../lib/harnesses/deepseek/core.mjs";
import { migrateDeepseekProfileOnUpgrade } from "../../../lib/harnesses/deepseek/upgrade-migrations.mjs";
import { resolveDeepseekLaunchCommand } from "../../../lib/harnesses/deepseek/launch-command.mjs";
import { assertPrivateDeepseekWindowsAcl } from "../../../lib/harnesses/deepseek/windows-acl.mjs";
import { withTempHomeEnv } from "../../helpers.mjs";

delete process.env.DSH_HOME;

const USER = "S-1-5-21-100-200-300-1001";
const SYSTEM = "S-1-5-18";
const ADMINISTRATORS = "S-1-5-32-544";
const TRUSTED_INSTALLER = "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464";
const USERS = "S-1-5-32-545";
const AUTHENTICATED_USERS = "S-1-5-11";
const READ_EXECUTE = 0x1200a9;
const FULL_CONTROL = 0x1f01ff;
const allow = (sid, mask, flags = 0) => ({ allow: true, sid, mask, flags });

async function withMockedWindowsAcl(t, fn) {
  return withTempHomeEnv("deepseek-windows-acl-", async (tmp) => {
    const home = await realpath(tmp);
    process.env.HOME = home;
    if (process.platform === "win32") process.env.USERPROFILE = home;
    const settingsPath = deepseekSettingsPath(home);
    const profile = deepseekNexusProfile(settingsPath);
    let mutate = () => {};
    let commandError;
    let remoteVolume = false;
    const queries = [];
    const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { ...descriptor, value: "win32" });
    const originalSystemRoot = process.env.SystemRoot;
    const originalProfiler = process.env.CoR_Profiler_Path;
    process.env.SystemRoot = "C:\\untrusted";
    process.env.CoR_Profiler_Path = "C:\\untrusted\\example.dll";
    try {
      t.mock.method(process.report, "getReport", () => ({ sharedObjects: ["D:\\Windows\\System32\\ntdll.dll"] }));
      t.mock.method(childProcess, "execFile", (executable, args, options, callback) => {
        assert.equal(executable, "D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
        assert.equal(options.env.SystemRoot, "D:\\Windows");
        assert.equal(options.env.PATH, "D:\\Windows\\System32");
        assert.ok(!Object.keys(options.env).some((name) => name.toUpperCase() === "COR_PROFILER_PATH"));
        assert.ok(args.includes("-NoProfile"));
        assert.ok(args.at(-1).includes("Get-Acl -LiteralPath"));
        assert.match(args.at(-1), /\$files = ConvertFrom-Json[^\n]+\nforeach \(\$file in \$files\)/);
        const driveCheck = args.at(-1).indexOf("DriveType.ToString() -notin @('Fixed', 'Removable', 'Ram')");
        assert.ok(driveCheck >= 0 && driveCheck < args.at(-1).indexOf("Get-Acl -LiteralPath"));
        const respond = (input) => {
          const files = JSON.parse(input);
          queries.push(files);
          if (remoteVolume) return callback(new Error("DeepSeek requires a local Windows volume"), "", "");
          const acl = files.map((file) => {
            const entry = { owner: USER, aces: [allow(USER, FULL_CONTROL), allow(SYSTEM, FULL_CONTROL), allow(ADMINISTRATORS, FULL_CONTROL)] };
            if (file === home) entry.aces.push(allow(USERS, READ_EXECUTE));
            mutate(file, entry);
            return entry;
          });
          callback(commandError, JSON.stringify({ sid: USER, acl }), "");
        };
        if (options.env.NEXUS_DEEPSEEK_ACL_PATHS) return respond(options.env.NEXUS_DEEPSEEK_ACL_PATHS);
        assert.match(args.at(-1), /ReparsePoint/);
        assert.match(args.at(-1), /OpenStandardInput\(\)/);
        assert.doesNotMatch(args.at(-1), /Console\]::InputEncoding/);
        return { stdin: { on() {}, end: respond } };
      });
      return await fn({
        home, settingsPath, profile, queries,
        setMutation: (value) => { mutate = value; },
        setRemoteVolume: () => { remoteVolume = true; },
        failCommand: () => { commandError = new Error("PowerShell unavailable"); },
        setup: () => enableDeepseekFireworks({
          settingsPath, credentialsPath: deepseekCredentialsPath(home),
          dataDir: deepseekDataDir(home), effectiveApiKey: "fw_test_windows_acl",
        }),
      });
    } finally {
      if (originalSystemRoot === undefined) delete process.env.SystemRoot;
      else process.env.SystemRoot = originalSystemRoot;
      if (originalProfiler === undefined) delete process.env.CoR_Profiler_Path;
      else process.env.CoR_Profiler_Path = originalProfiler;
      Object.defineProperty(process, "platform", descriptor);
    }
  });
}

it("checks every Windows npm dependency for foreign write ACLs before resolving the launcher", { skip: process.platform === "win32" }, async (t) => {
  await withMockedWindowsAcl(t, async ({ home, queries, setMutation, failCommand }) => {
    const prefix = path.join(home, "AppData", "Roaming", "npm");
    const root = path.join(prefix, "node_modules");
    const entry = path.join(root, "@deepseek-ai", "dsh", "lib", "bin.js");
    const dependency = path.join(root, "@deepseek-ai", "dsh", "node_modules", "example-dependency");
    await mkdir(path.dirname(entry), { recursive: true });
    await mkdir(dependency, { recursive: true });
    await writeFile(entry, "");
    await writeFile(path.join(prefix, "dsh.cmd"), "");
    await writeFile(path.join(dependency, "index.js"), "");
    await writeFile(path.join(dependency, "package.json"), "{}\n");
    const additional = Array.from({ length: 20 }, (_, index) => `dependency-${index}`);
    const rootPackage = path.resolve(entry, "../../package.json");
    await writeFile(rootPackage, JSON.stringify({
      dependencies: Object.fromEntries(["example-dependency", ...additional].map((name) => [name, "1.0.0"])),
    }));
    for (const name of additional) {
      await mkdir(path.join(root, name));
      await writeFile(path.join(root, name, "package.json"), "{}\n");
    }
    t.mock.method(os, "userInfo", () => ({ homedir: home }));
    const { command, args } = await resolveDeepseekLaunchCommand();
    assert.equal(args.at(-1), await realpath(entry));
    assert.ok(args.includes("--import"));
    const launch = childProcess.spawnSync(command, args, { encoding: "utf8" });
    assert.equal(launch.status, 0, launch.stderr);
    const external = path.join(home, "outside-launch.js");
    await writeFile(external, "");
    const denied = childProcess.spawnSync(command, [...args.slice(0, -1), external], { encoding: "utf8" });
    assert.notEqual(denied.status, 0);
    assert.match(denied.stderr, /cannot load modules outside its verified npm directory/);
    assert.equal(queries.length, 3);
    for (const name of additional) assert.ok(queries.at(-1).includes(path.join(root, name, "package.json")));
    assert.ok(queries.some((paths) => paths.includes(dependency) && paths.includes(path.join(dependency, "index.js"))));
    setMutation((file, acl) => {
      if (file === prefix || file === dependency) {
        acl.owner = TRUSTED_INSTALLER;
        acl.aces.push(allow(TRUSTED_INSTALLER, FULL_CONTROL));
      }
    });
    assert.equal((await resolveDeepseekLaunchCommand()).args.at(-1), entry);
    setMutation((file, acl) => {
      if (file === path.dirname(prefix)) acl.aces.push(allow(USERS, 4));
    });
    assert.equal(await resolveDeepseekLaunchCommand(), null);
    setMutation((file, acl) => {
      if (file === dependency) acl.aces.push(allow(USERS, 4));
    });
    assert.equal(await resolveDeepseekLaunchCommand(), null);
    setMutation((file, acl) => {
      if (file === path.join(dependency, "index.js")) acl.owner = USERS;
    });
    assert.equal(await resolveDeepseekLaunchCommand(), null);
    setMutation((file) => {
      if (file === path.join(dependency, "index.js")) fs.writeFileSync(path.join(dependency, "added.js"), "");
    });
    assert.equal(await resolveDeepseekLaunchCommand(), null);
    failCommand();
    assert.equal(await resolveDeepseekLaunchCommand(), null);
  });
});

it("reports the minimum Node version when Windows module hooks are unavailable", async (t) => {
  await withMockedWindowsAcl(t, async () => {
    const hooks = t.mock.method(nodeModule, "registerHooks");
    try {
      nodeModule.registerHooks = undefined;
      syncBuiltinESMExports();
      await assert.rejects(resolveDeepseekLaunchCommand(), /Windows launch requires Node >=22\.15/);
    } finally {
      hooks.mock.restore();
      syncBuiltinESMExports();
    }
  });
});

it("allows stock volume-root creation ACEs only for a launch ancestor", async (t) => {
  await withMockedWindowsAcl(t, async ({ setMutation }) => {
    setMutation((_file, acl) => {
      acl.owner = ADMINISTRATORS;
      acl.aces.push(allow(USERS, READ_EXECUTE), allow(USERS, 4, 2), allow(AUTHENTICATED_USERS, 4));
    });
    const volume = "C:\\";
    await assertPrivateDeepseekWindowsAcl([{ path: volume, kind: "ancestor" }], { launchTree: true });
    await assert.rejects(assertPrivateDeepseekWindowsAcl([{ path: volume, kind: "shared" }], { launchTree: true }));
    await assert.rejects(assertPrivateDeepseekWindowsAcl([{ path: `${volume}Users`, kind: "ancestor" }], { launchTree: true }));
    setMutation((_file, acl) => acl.aces.push(allow(USERS, 2)));
    await assert.rejects(assertPrivateDeepseekWindowsAcl([{ path: volume, kind: "ancestor" }], { launchTree: true }));
  });
});

it("checks new Windows profile directories before writing the marker or key", async (t) => {
  await withMockedWindowsAcl(t, async ({ setup, profile, queries, setMutation }) => {
    setMutation((file, entry) => {
      if (file === profile.dir) entry.aces.push(allow(USERS, READ_EXECUTE, 0x10));
    });
    await assert.rejects(setup(), /Cannot verify private Windows ACLs/);
    assert.ok(!queries[0].includes(profile.dir));
    assert.ok(queries.at(-1).includes(profile.dir));
    await assert.rejects(readFile(profile.ownerPath), { code: "ENOENT" });
    await assert.rejects(readFile(profile.credentialsPath), { code: "ENOENT" });
  });
});

it("refuses Windows setup and rotation when the profile volume is remote", async (t) => {
  await withMockedWindowsAcl(t, async ({ setup, profile, settingsPath, setRemoteVolume }) => {
    await setup();
    const original = await readFile(profile.credentialsPath, "utf8");
    setRemoteVolume();
    await assert.rejects(setup(), /Cannot verify private Windows ACLs/);
    await assert.rejects(refreshDeepseekGatewayKey({ settingsPath, fireworksKey: "fw_test_remote_rotation" }),
      /Cannot verify private Windows ACLs/);
    assert.equal(await readFile(profile.credentialsPath, "utf8"), original);
  });
});

it("rejects UNC paths before key sync can resolve a DeepSeek home", async (t) => {
  await withMockedWindowsAcl(t, async ({ home }) => {
    const settingsPath = String.raw`\\server\share\settings.yaml`;
    const resolve = t.mock.method(fs, "realpathSync", () => assert.fail("UNC path reached realpath"));
    syncBuiltinESMExports();
    try {
      await assert.rejects(deepseekNeedsKeySync({
        settingsPath,
        credentialsPath: String.raw`\\server\share\.credentials.yaml`,
        dataDir: deepseekDataDir(home),
      }), /DeepSeek requires a local Windows path/);
      assert.equal(resolve.mock.callCount(), 0);
    } finally {
      resolve.mock.restore();
      syncBuiltinESMExports();
    }
  });
});

it("rejects UNC setup paths before inspecting the profile or its backups", async (t) => {
  await withMockedWindowsAcl(t, async ({ home, settingsPath, profile, queries }) => {
    const paths = { settingsPath, credentialsPath: deepseekCredentialsPath(home), dataDir: deepseekDataDir(home) };
    const unc = String.raw`\\server\share\deepseek`;
    const error = /DeepSeek requires a local Windows path/;
    for (const field of ["settingsPath", "credentialsPath", "dataDir"]) {
      assert.throws(() => canonicalDeepseekPaths({ ...paths, [field]: unc }), error);
    }
    await mkdir(profile.home, { recursive: true });
    const aclQueries = queries.length;
    await assert.rejects(enableDeepseekFireworks({ ...paths, dataDir: unc, effectiveApiKey: "fw_test_unc" }), error);
    assert.equal(queries.length, aclQueries);
    await assert.rejects(readFile(profile.credentialsPath), { code: "ENOENT" });
  });
});

it("accepts a differently cased Windows credential path only when it names the verified file", async (t) => {
  await withMockedWindowsAcl(t, async ({ home, settingsPath, profile, setup }) => {
    await setup();
    const original = await readFile(profile.patchPath, "utf8");
    const alternate = path.join(profile.dir, ".CREDENTIALS.YAML");
    const changeCasing = async () => {
      await writeFile(profile.patchPath, original.replace(".credentials.yaml", ".CREDENTIALS.YAML"));
    };
    const lstat = fs.promises.lstat;
    const alias = t.mock.method(fs.promises, "lstat", (file, ...options) =>
      lstat(file === alternate ? profile.credentialsPath : file, ...options));
    syncBuiltinESMExports();
    try {
      await changeCasing();
      assert.equal(await resolveDeepseekLaunchHome(settingsPath), profile.home);
      await setup();
      await changeCasing();
      assert.equal(await disableDeepseekFireworks({
        settingsPath, credentialsPath: deepseekCredentialsPath(home), dataDir: deepseekDataDir(home),
      }), "restored");
      await assert.rejects(readFile(profile.patchPath), { code: "ENOENT" });
      await assert.rejects(readFile(profile.credentialsPath), { code: "ENOENT" });
    } finally {
      alias.mock.restore();
      syncBuiltinESMExports();
    }
  });
});

it("does not merge case-distinct Windows DeepSeek homes for login or recovery", { skip: process.platform !== "linux" }, async (t) => {
  await withMockedWindowsAcl(t, async ({ home }) => {
    const lower = path.join(home, "profile", "settings.yaml");
    const upper = path.join(home, "Profile", "settings.yaml");
    for (const [settingsPath, effectiveApiKey] of [[lower, "fw_test_registered_case"], [upper, "fw_test_other_case"]]) {
      await enableDeepseekFireworks({
        settingsPath, credentialsPath: deepseekCredentialsPath(home, { settingsPath }),
        dataDir: deepseekDataDir(home), installationHome: home, effectiveApiKey,
      });
    }
    await writeGlobalConfig(home, { harnesses: { deepseek: { enabled: true, customPaths: [{ configPath: lower }] } } });
    const ambient = process.env.DSH_HOME;
    process.env.DSH_HOME = path.dirname(upper);
    try {
      const { unconfirmed } = await syncBakedKeys(home, "fw_test_new_case", { previousKey: "fw_test_registered_case" });
      assert.ok(unconfirmed.length);
      assert.match(await readFile(deepseekNexusProfile(lower).credentialsPath, "utf8"), /fw_test_new_case/);
      assert.match(await readFile(deepseekNexusProfile(upper).credentialsPath, "utf8"), /fw_test_other_case/);
      const inventory = await deepseekRecoveryInventory(home, [{ configPath: lower }, { configPath: upper }]);
      assert.equal(inventory.filter((group) => deepseekRecoveryTargets(group)
        .some(({ paths }) => paths.settingsPath === lower || paths.settingsPath === upper)).length, 2);
    } finally {
      if (ambient === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = ambient;
    }
  });
});

it("recovers the local DeepSeek profile even when an ambient UNC home is rejected", async (t) => {
  await withMockedWindowsAcl(t, async ({ home, settingsPath, profile }) => {
    const dataDir = deepseekDataDir(home);
    const envPath = path.join(path.dirname(settingsPath), ".env");
    const missing = { existed: false, raw: "" };
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(settingsPath, JSON.stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" })));
    await writeFile(envPath, "FIREWORKS_API_KEY=fw_test_local_recovery\n");
    await writeFile(deepseekBackupPath(dataDir, settingsPath), JSON.stringify({
      settingsSnapshot: missing, envSnapshot: missing,
    }));
    process.env.DSH_HOME = String.raw`\\server\share`;
    try {
      await assert.rejects(migrateDeepseekProfileOnUpgrade(home), /DeepSeek requires a local Windows path/);
    } finally {
      delete process.env.DSH_HOME;
    }
    assert.match(await readFile(profile.credentialsPath, "utf8"), /fw_test_local_recovery/);
    await assert.rejects(readFile(envPath), { code: "ENOENT" });
  });
});

it("stops Windows recovery and key sync at a linked home ancestor without resolving it", async (t) => {
  await withMockedWindowsAcl(t, async ({ home }) => {
    const target = path.join(home, "target");
    const alias = path.join(home, "alias");
    await mkdir(target);
    await symlink(target, alias, "junction");
    const settingsPath = path.join(alias, "nested", "settings.yaml");
    const paths = {
      settingsPath, credentialsPath: deepseekCredentialsPath(home, { settingsPath }), dataDir: deepseekDataDir(home),
    };
    const resolve = t.mock.method(fs, "realpathSync", () => assert.fail("Windows DeepSeek home reached realpath"));
    const probe = fs.lstatSync;
    const stat = t.mock.method(fs, "lstatSync", probe);
    syncBuiltinESMExports();
    try {
      await assert.rejects(deepseekNeedsKeySync(paths), /private Windows directory for DeepSeek through a linked/);
      await assert.rejects(disableDeepseekFireworks(paths), /private Windows directory for DeepSeek through a linked/);
      const inventory = await deepseekRecoveryInventory(home, [{ configPath: settingsPath }]);
      const failure = inventory.find(({ backupFailures }) => backupFailures.length);
      assert.throws(() => deepseekRecoveryTargets(failure), /private Windows directory for DeepSeek through a linked/);
      await symlink(target, path.dirname(deepseekSettingsPath(home)), "junction");
      await writeGlobalConfig(home, { harnesses: { deepseek: { enabled: true, customPaths: [{ configPath: settingsPath }] } } });
      process.env.DSH_HOME = path.dirname(settingsPath);
      const sync = await syncBakedKeys(home, "fw_test_link_refused");
      assert.ok(sync.unconfirmed.some(({ label }) => label === "DeepSeek Harness"));
      assert.equal(stat.mock.calls.some(({ arguments: [file] }) => typeof file === "string"
        && (file.startsWith(alias + path.sep) || file === path.dirname(deepseekSettingsPath(home)))), false,
      "identity probe traversed an unchecked junction");
      assert.equal(resolve.mock.callCount(), 0);
    } finally {
      delete process.env.DSH_HOME;
      resolve.mock.restore();
      stat.mock.restore();
      syncBuiltinESMExports();
    }
  });
});

it("migrates independent local profiles when a registered backup directory is linked", async (t) => {
  await withMockedWindowsAcl(t, async ({ home, settingsPath, profile }) => {
    const otherSettings = path.join(home, "other", "settings.yaml");
    const linkedDataDir = path.join(home, "linked-backups");
    const targetDataDir = path.join(home, "other-backups");
    const missing = { existed: false, raw: "" };
    const backup = JSON.stringify({ settingsSnapshot: missing, envSnapshot: missing });
    const dataDir = deepseekDataDir(home);
    await mkdir(targetDataDir);
    await symlink(targetDataDir, linkedDataDir, "junction");
    await writeGlobalConfig(home, { harnesses: { deepseek: { enabled: false, customPaths: [{ configPath: otherSettings, dataDir: linkedDataDir }] } } });
    for (const [file, backups] of [[settingsPath, dataDir], [otherSettings, targetDataDir]]) {
      await mkdir(path.dirname(file), { recursive: true });
      await mkdir(backups, { recursive: true });
      await writeFile(file, JSON.stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" })));
      await writeFile(path.join(path.dirname(file), ".env"), "FIREWORKS_API_KEY=fw_test_local_recovery\n");
      await writeFile(deepseekBackupPath(backups, file), backup);
    }
    await assert.rejects(migrateDeepseekProfileOnUpgrade(home), /private Windows directory for DeepSeek through a linked/);
    assert.match(await readFile(profile.credentialsPath, "utf8"), /fw_test_local_recovery/);
    await assert.rejects(readFile(path.join(path.dirname(settingsPath), ".env")), { code: "ENOENT" });
    assert.equal(await readFile(deepseekBackupPath(targetDataDir, otherSettings), "utf8"), backup);
    await assert.rejects(readFile(deepseekNexusProfile(otherSettings).credentialsPath), { code: "ENOENT" });
  });
});

it("refuses overlapping Windows backups that differ only in home casing", async (t) => {
  await withMockedWindowsAcl(t, async ({ home, settingsPath, profile }) => {
    const otherSettings = path.join(home, ".DSH", path.basename(settingsPath));
    const dataDir = deepseekDataDir(home);
    const envPath = path.join(path.dirname(settingsPath), ".env");
    const env = "FIREWORKS_API_KEY=fw_test_casing_overlap\n";
    const settings = JSON.stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" }));
    const missing = { existed: false, raw: "" };
    const backup = JSON.stringify({ settingsSnapshot: missing, envSnapshot: missing });
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(settingsPath, settings);
    await writeFile(envPath, env);
    const backups = [settingsPath, otherSettings].map((file) => deepseekBackupPath(dataDir, file));
    assert.notEqual(...backups);
    for (const file of backups) await writeFile(file, backup);
    await writeGlobalConfig(home, { harnesses: { deepseek: { enabled: true, customPaths: [{ configPath: otherSettings }] } } });
    const lstatSync = fs.lstatSync;
    const alias = t.mock.method(fs, "lstatSync", (file, ...args) =>
      lstatSync(file === path.dirname(otherSettings) ? path.dirname(settingsPath) : file, ...args));
    syncBuiltinESMExports();
    try {
      await assert.rejects(migrateDeepseekProfileOnUpgrade(home), /Multiple DeepSeek backups target the same shared home/);
    } finally {
      alias.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(await readFile(settingsPath, "utf8"), settings);
    assert.equal(await readFile(envPath, "utf8"), env);
    for (const file of backups) assert.equal(await readFile(file, "utf8"), backup);
    await assert.rejects(readFile(profile.credentialsPath), { code: "ENOENT" });
  });
});

it("retains both recovery snapshots when a recorded Windows junction may overlap a direct home", async (t) => {
  await withMockedWindowsAcl(t, async ({ home, settingsPath, profile }) => {
    const junction = path.join(home, "junction");
    const aliasSettings = path.join(junction, path.basename(settingsPath));
    const dataDir = deepseekDataDir(home);
    const envPath = path.join(path.dirname(settingsPath), ".env");
    const originalEnv = "FIREWORKS_API_KEY=fw_test_direct_home\n";
    const settings = JSON.stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" }));
    const missing = { existed: false, raw: "" };
    const directBackup = deepseekBackupPath(dataDir, settingsPath);
    const aliasBackup = deepseekBackupPath(dataDir, aliasSettings);
    const direct = JSON.stringify({ settingsSnapshot: missing, envSnapshot: missing });
    const alternate = JSON.stringify({ settingsSnapshot: { existed: true, raw: "theme: dark\n" }, envSnapshot: missing });
    await mkdir(path.dirname(settingsPath), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await symlink(path.dirname(settingsPath), junction, "junction");
    await writeFile(settingsPath, settings);
    await writeFile(envPath, originalEnv);
    await writeFile(directBackup, direct);
    await writeFile(aliasBackup, alternate);
    await writeGlobalConfig(home, { harnesses: { deepseek: { enabled: true, customPaths: [{ configPath: aliasSettings }] } } });
    await assert.rejects(migrateDeepseekProfileOnUpgrade(home), /may target the same home through an unverified Windows directory/);
    assert.equal(await readFile(settingsPath, "utf8"), settings);
    assert.equal(await readFile(envPath, "utf8"), originalEnv);
    assert.equal(await readFile(directBackup, "utf8"), direct);
    assert.equal(await readFile(aliasBackup, "utf8"), alternate);
    await assert.rejects(readFile(profile.credentialsPath), { code: "ENOENT" });
  });
});

it("allows a private Windows profile but blocks setup, launch and rotation after ACL drift", async (t) => {
  await withMockedWindowsAcl(t, async ({ home, setup, settingsPath, profile, setMutation, failCommand }) => {
    await setup();
    assert.equal(await resolveDeepseekLaunchHome(settingsPath), profile.home);
    assert.equal(await refreshDeepseekGatewayKey({ settingsPath, fireworksKey: "fw_test_first_rotation" }), true);
    const original = await readFile(profile.credentialsPath, "utf8");
    const rotate = () => refreshDeepseekGatewayKey({ settingsPath, fireworksKey: "fw_test_blocked_rotation" });
    for (const mutate of [
      (file, entry) => { if (file === profile.dir) entry.aces.push(allow(USERS, 0x02)); },
      (file, entry) => { if (file === profile.credentialsPath) entry.aces.push(allow(USERS, READ_EXECUTE)); },
      (file, entry) => { if (file === profile.dir) entry.owner = USERS; },
      (file, entry) => { if (file === home) entry.aces.push(allow(USERS, 0x40)); },
    ]) {
      setMutation(mutate);
      await assert.rejects(setup(), /Cannot verify private Windows ACLs/);
      await assert.rejects(resolveDeepseekLaunchHome(settingsPath), /Cannot verify private Windows ACLs/);
      await assert.rejects(rotate(), /Cannot verify private Windows ACLs/);
      assert.equal(await readFile(profile.credentialsPath, "utf8"), original);
    }
    failCommand();
    await assert.rejects(rotate(), /Cannot verify private Windows ACLs/);
  });
});

it("checks an absolute Windows backup path when the backup directory is relative", async (t) => {
  await withMockedWindowsAcl(t, async ({ home, settingsPath, queries }) => {
    const dataDir = path.relative(process.cwd(), deepseekDataDir(home));
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    await mkdir(dataDir, { recursive: true });
    await writeFile(backupPath, JSON.stringify({ settingsSnapshot: { existed: false, raw: "" } }));
    assert.deepEqual(await deepseekLegacyFiles({ settingsPath, credentialsPath: deepseekCredentialsPath(home), dataDir }),
      [settingsPath, `${settingsPath}.imported`]);
    assert.ok(queries.some((files) => files.includes(path.resolve(backupPath))));
    assert.ok(queries.flat().every((file) => path.isAbsolute(file)));
  });
});

it("does not replace legacy Windows files when new siblings would inherit broader access", async (t) => {
  await withMockedWindowsAcl(t, async ({ home, settingsPath, setMutation }) => {
    const dir = path.dirname(settingsPath);
    const dataDir = deepseekDataDir(home);
    const raw = JSON.stringify(patchDeepseekFireworksSettings({}, {
      modelId: "auto", headers: { "X-Openai-Api-Key": "test-key" },
    }));
    const backup = JSON.stringify({ settingsSnapshot: { existed: false, raw: "" } });
    await mkdir(dir, { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(settingsPath, raw);
    await writeFile(deepseekBackupPath(dataDir, settingsPath), backup);
    const unset = () => removeDeepseekSavedProviderKeys({
      settingsPath, dataDir, headerNames: ["x-openai-api-key"], scoped: false,
    });
    setMutation((file, entry) => {
      if (file === dir) entry.aces.push(allow(USERS, READ_EXECUTE, 0x08));
    });
    await assert.rejects(unset(), /Cannot verify private Windows ACLs/);
    assert.equal(await readFile(settingsPath, "utf8"), raw);
    assert.equal(await readFile(deepseekBackupPath(dataDir, settingsPath), "utf8"), backup);
    setMutation(() => {});
    assert.equal(await unset(), true);
    assert.doesNotMatch(await readFile(settingsPath, "utf8"), /test-key/);
  });
});

it("does not delete legacy Windows credentials through a redirected directory", async (t) => {
  await withMockedWindowsAcl(t, async ({ home, settingsPath }) => {
    const dataDir = deepseekDataDir(home);
    const redirected = path.join(home, "unrelated");
    const envPath = path.join(redirected, ".env");
    const raw = "FIREWORKS_API_KEY=fw_test_unrelated\n";
    const missing = { existed: false, raw: "" };
    const backup = JSON.stringify({ settingsSnapshot: missing, envSnapshot: missing });
    const backupPath = deepseekBackupPath(dataDir, settingsPath);
    await mkdir(redirected);
    await symlink(redirected, path.dirname(settingsPath), "junction");
    await mkdir(dataDir, { recursive: true });
    await writeFile(path.join(redirected, "settings.yaml"),
      JSON.stringify(patchDeepseekFireworksSettings({}, { modelId: "auto" })));
    await writeFile(envPath, raw);
    await writeFile(backupPath, backup);
    await assert.rejects(disableDeepseekFireworks({
      settingsPath, credentialsPath: deepseekCredentialsPath(home), dataDir,
    }), /Cannot verify a private Windows directory/);
    assert.equal(await readFile(envPath, "utf8"), raw);
    assert.equal(await readFile(backupPath, "utf8"), backup);
  });
});

it("does not migrate a scoped retired-model patch into a broader Windows ACL", async (t) => {
  await withMockedWindowsAcl(t, async ({ setup, profile, settingsPath, setMutation }) => {
    await setup();
    const source = await readFile(profile.patchPath, "utf8");
    const original = source.replace(/(  +model: ).+/u, "$1firerouter");
    assert.notEqual(original, source);
    await writeFile(profile.patchPath, original);
    setMutation((file, entry) => {
      if (file === profile.dir) entry.aces.push(allow(USERS, READ_EXECUTE, 0x08));
    });
    const migrate = () => migrateDeepseekFirerouterModel({ settingsPath, profileOnly: true });
    await assert.rejects(migrate(), /Cannot verify private Windows ACLs/);
    assert.equal(await readFile(profile.patchPath, "utf8"), original);
    setMutation((file, entry) => {
      if (file === profile.patchPath) entry.aces.push(allow(USERS, 0x02));
    });
    await assert.rejects(migrate(), /Cannot verify private Windows ACLs/);
    assert.equal(await readFile(profile.patchPath, "utf8"), original);
    setMutation(() => {});
    assert.equal(await migrate(), true);
  });
});
