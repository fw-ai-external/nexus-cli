import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { chmod, mkdir, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { it } from "node:test";
import { stringify } from "yaml";
import {
  deepseekBackupPath,
  deepseekCredentialsPath,
  deepseekDataDir,
  deepseekHomePatchPath,
  deepseekNexusProfile,
  deepseekSettingsPath,
  disableDeepseekFireworks,
  enableDeepseekFireworks,
  patchDeepseekFireworksSettings,
  patchDeepseekProfilePatchEntries,
  removeDeepseekSavedProviderKeys,
  resolveDeepseekLaunchHome,
} from "../../../lib/harnesses/deepseek/core.mjs";
import { resolveDeepseekLaunchCommand } from "../../../lib/harnesses/deepseek/launch-command.mjs";
import { withTempHomeEnv } from "../../helpers.mjs";

function withMockedMacAcl(t, run) {
  return withTempHomeEnv("deepseek-macos-acl-", async (tmp) => {
    const home = await realpath(tmp);
    const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
    let grant;
    let rights;
    Object.defineProperty(process, "platform", { ...descriptor, value: "darwin" });
    try {
      t.mock.method(childProcess, "execFile", (executable, [flags, ...files], options, callback) => {
        assert.equal(executable, "/bin/ls");
        assert.equal(flags, "-lbde");
        const stdout = files.map((file) => {
          if (file === grant) {
            return `drwx------@ 1 owner group 0 Jan 1 12:00 entry\n 0: group:everyone allow ${rights}`;
          }
          return "drwx------+ 1 owner group 0 Jan 1 12:00 entry\n 0: group:everyone deny delete";
        }).join("\n");
        callback(null, stdout, "");
      });
      return await run(home, (file, permission = "list,search,readattr,file_inherit,directory_inherit") => {
        grant = file;
        rights = permission;
      });
    } finally {
      Object.defineProperty(process, "platform", descriptor);
    }
  });
}

it("rejects macOS ACL grants on new profile directories and existing credentials", { skip: process.platform === "win32" }, async (t) => {
  await withMockedMacAcl(t, async (home, setGrant) => {
    const settingsPath = deepseekSettingsPath(home, path.join(home, ".dsh", "settings.yaml"));
    const profile = deepseekNexusProfile(settingsPath);
    const setup = () => enableDeepseekFireworks({
      settingsPath, credentialsPath: deepseekCredentialsPath(home, { settingsPath }),
      dataDir: deepseekDataDir(home), effectiveApiKey: "fw_test_macos_acl",
    });
    setGrant(profile.dir);
    await assert.rejects(setup(), /Cannot verify private macOS ACLs/);
    await assert.rejects(readFile(profile.ownerPath), { code: "ENOENT" });
    await assert.rejects(readFile(profile.credentialsPath), { code: "ENOENT" });
    setGrant();
    await setup();
    assert.equal(await resolveDeepseekLaunchHome(settingsPath), profile.home);
    setGrant(profile.credentialsPath);
    await assert.rejects(resolveDeepseekLaunchHome(settingsPath), /Cannot verify private macOS ACLs/);
  });
});

it("rejects a DeepSeek executable with a macOS ACL write grant", { skip: process.platform === "win32" }, async (t) => {
  await withMockedMacAcl(t, async (home, setGrant) => {
    const bin = path.join(home, ".local", "bin");
    const node = path.join(bin, "node");
    const launcher = path.join(bin, "dsh");
    const entry = path.join(home, ".local", "lib", "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js");
    const dependency = path.join(home, ".local", "lib", "node_modules", "example-dependency");
    await mkdir(bin, { recursive: true });
    await mkdir(path.dirname(entry), { recursive: true });
    await writeFile(node, "", { mode: 0o700 });
    await writeFile(entry, "", { mode: 0o700 });
    await writeFile(path.resolve(entry, "../../package.json"), JSON.stringify({ dependencies: { "example-dependency": "1.0.0" } }));
    await mkdir(dependency);
    await writeFile(path.join(dependency, "package.json"), "{}\n");
    await symlink(path.relative(bin, entry), launcher);
    t.mock.method(os, "userInfo", () => ({ homedir: home }));
    const execPath = process.execPath;
    process.execPath = node;
    try {
      assert.equal((await resolveDeepseekLaunchCommand()).args.at(-1), entry);
      setGrant(entry, "write");
      assert.equal(await resolveDeepseekLaunchCommand(), null);
      setGrant(dependency, "write");
      assert.equal(await resolveDeepseekLaunchCommand(), null);
    } finally {
      process.execPath = execPath;
    }
  });
});

it("does not replace a legacy patch when macOS ACLs would expose its remaining provider key", { skip: process.platform === "win32" }, async (t) => {
  await withMockedMacAcl(t, async (home, setGrant) => {
    const settingsPath = path.join(home, ".dsh", "settings.yaml");
    const dataDir = deepseekDataDir(home);
    const patch = deepseekHomePatchPath(settingsPath);
    await mkdir(path.dirname(patch), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    const raw = stringify(patchDeepseekProfilePatchEntries([], { modelId: "auto", headers: {
      "x-anthropic-api-key": "test-anthropic-key",
      "x-openai-api-key": "test-openai-key",
    } }));
    const backup = deepseekBackupPath(dataDir, settingsPath);
    await writeFile(patch, raw, { mode: 0o600 });
    await writeFile(backup, JSON.stringify({ profilePatchSnapshots: { [patch]: { existed: false, raw: "" } } }));
    const unset = () => removeDeepseekSavedProviderKeys({ settingsPath, dataDir, headerNames: ["x-anthropic-api-key"] });
    setGrant(path.dirname(patch), "read,file_inherit");
    await assert.rejects(unset(), /Cannot verify private macOS ACLs/);
    assert.equal(await readFile(patch, "utf8"), raw);
    setGrant();
    await chmod(path.dirname(patch), 0o777);
    await assert.rejects(unset(), /Cannot verify a trusted macOS destination/);
    assert.equal(await readFile(patch, "utf8"), raw);
    await chmod(path.dirname(patch), 0o700);
    assert.equal(await unset(), true);
    assert.match(await readFile(patch, "utf8"), /x-openai-api-key/);
    assert.doesNotMatch(await readFile(patch, "utf8"), /x-anthropic-api-key/);
  });
});

it("does not trust a legacy import with a per-file macOS write ACL", { skip: process.platform === "win32" }, async (t) => {
  await withMockedMacAcl(t, async (home, setGrant) => {
    const settingsPath = path.relative(process.cwd(), path.join(home, ".dsh", "settings.yaml"));
    const credentialsPath = deepseekCredentialsPath(home, { settingsPath });
    const dataDir = deepseekDataDir(home);
    const archive = path.resolve(`${settingsPath}.imported`);
    const backup = deepseekBackupPath(dataDir, settingsPath);
    const raw = stringify(patchDeepseekFireworksSettings({ theme: "dark" }, { modelId: "auto" }));
    const snapshot = JSON.stringify({ settingsSnapshot: { existed: false, raw: "" } });
    await mkdir(path.dirname(archive), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(archive, raw, { mode: 0o600 });
    await writeFile(backup, snapshot, { mode: 0o600 });
    const off = () => disableDeepseekFireworks({ settingsPath, credentialsPath, dataDir });
    setGrant(archive, "write");
    await assert.rejects(off(), /Cannot verify the imported DeepSeek settings archive/);
    assert.equal(await readFile(archive, "utf8"), raw);
    assert.equal(await readFile(backup, "utf8"), snapshot);
    setGrant();
    assert.equal(await off(), "stripped");
    assert.equal(await readFile(archive, "utf8"), "theme: dark\n");
  });
});

it("checks the macOS file ACL of a relative live legacy route", { skip: process.platform === "win32" }, async (t) => {
  await withMockedMacAcl(t, async (home, setGrant) => {
    const absolute = path.join(home, ".dsh", "settings.yaml");
    const settingsPath = path.relative(process.cwd(), absolute);
    const credentialsPath = deepseekCredentialsPath(home, { settingsPath });
    const dataDir = deepseekDataDir(home);
    const backup = deepseekBackupPath(dataDir, settingsPath);
    const raw = stringify(patchDeepseekFireworksSettings({ theme: "dark" }, { modelId: "auto" }));
    const snapshot = JSON.stringify({ settingsSnapshot: { existed: true, raw: "theme: dark\n" } });
    await mkdir(path.dirname(absolute), { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(absolute, raw, { mode: 0o600 });
    await writeFile(backup, snapshot, { mode: 0o600 });
    const off = () => disableDeepseekFireworks({ settingsPath, credentialsPath, dataDir });
    setGrant(absolute, "write");
    await assert.rejects(off(), /Cannot verify private macOS ACLs/);
    assert.equal(await readFile(absolute, "utf8"), raw);
    assert.equal(await readFile(backup, "utf8"), snapshot);
    setGrant();
    assert.equal(await off(), "stripped");
    assert.equal(await readFile(absolute, "utf8"), "theme: dark\n");
  });
});
