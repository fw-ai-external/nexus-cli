import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  deleteSecret,
  detectSecretBackend,
  getSecret,
  hasSecret,
  resetSecretStoreForTests,
  SECRET_ACCOUNT,
  SECRET_SERVICE,
  setSecret,
  withHomeScopedEnv,
} from "../../lib/keys/secret-store.mjs";
import { builtinDeletePassword, builtinSetPassword } from "../../lib/keys/builtin-file-secret-store.mjs";
import { readKeyStorageCacheEntry } from "../../lib/keys/storage-cache.mjs";
import { resolveHomeDir, resolveHomeDirOrEmpty } from "../../lib/system/home-dir.mjs";
import { isolatedProfileEnv, seedKeychainConfig, withTempHome } from "../helpers.mjs";

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "bin", "nexus.mjs");

describe("secret-store", () => {
  it("never auto-selects the OS keychain in test context", async () => {
    await withTempHome("secret-test-auto-", async (home) => {
      const savedEnv = {
        NEXUS_SECRET_STORE: process.env.NEXUS_SECRET_STORE,
        NEXUS_TEST: process.env.NEXUS_TEST,
        NEXUS_KEY_STORAGE: process.env.NEXUS_KEY_STORAGE,
        XDG_DATA_HOME: process.env.XDG_DATA_HOME,
        XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
      };
      process.env.NEXUS_TEST = "1";
      process.env.XDG_DATA_HOME = path.join(home, "data");
      process.env.XDG_CONFIG_HOME = path.join(home, "config");
      delete process.env.NEXUS_SECRET_STORE;
      delete process.env.NEXUS_KEY_STORAGE;
      resetSecretStoreForTests();
      try {
        const backend = await detectSecretBackend(home);
        assert.equal(backend.backend, "file");
      } finally {
        for (const [key, value] of Object.entries(savedEnv)) {
          if (value === undefined) {
            delete process.env[key];
          } else {
            process.env[key] = value;
          }
        }
        resetSecretStoreForTests();
      }
    });
  });

  it("stores and retrieves secrets in memory mode", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-secret-mem-"));
    const prevHome = process.env.HOME;
    process.env.HOME = home;
    process.env.NEXUS_SECRET_STORE = "memory";
    process.env.NEXUS_TEST = "1";
    resetSecretStoreForTests();
    try {
      await setSecret("fw_test_secret_12345");
      assert.equal(await getSecret(), "fw_test_secret_12345");
      assert.equal(await hasSecret(), true);
      await deleteSecret();
      assert.equal(await hasSecret(), false);
    } finally {
      if (prevHome === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = prevHome;
      }
      await rm(home, { recursive: true, force: true });
    }
  });

  it("persists memory secrets under HOME for subprocess reads", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-secret-store-"));
    const prevHome = process.env.HOME;
    process.env.HOME = home;
    process.env.NEXUS_SECRET_STORE = "memory";
    process.env.NEXUS_TEST = "1";
    resetSecretStoreForTests();
    try {
      await setSecret("fw_cross_process_key_123");
      const secretPath = path.join(home, ".nexus", ".secret-memory");
      assert.equal(await readFile(secretPath, "utf8"), "fw_cross_process_key_123");

      resetSecretStoreForTests();
      assert.equal(await getSecret(), "fw_cross_process_key_123");
    } finally {
      if (prevHome === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = prevHome;
      }
      await rm(home, { recursive: true, force: true });
    }
  });

  it("seedKeychainConfig writes keychain ref and secret file", async () => {
    await withTempHome("seed-keychain", async (home) => {
      await seedKeychainConfig(home, "fw_seed_key_12345");
      const { readGlobalConfig } = await import("../../lib/config/global-config.mjs");
      const config = await readGlobalConfig(home);
      assert.equal(config.apiKey, "{keychain:fireworks-api-key}");
      assert.equal(
        await readFile(path.join(home, ".nexus", ".secret-memory"), "utf8"),
        "fw_seed_key_12345",
      );
    });
  });

  it("ignores NEXUS_SECRET_STORE=memory outside test context", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-secret-prod-gate-"));
    const secretPath = path.join(home, ".nexus", ".secret-memory");
    const prev = {
      home: process.env.HOME,
      store: process.env.NEXUS_SECRET_STORE,
      test: process.env.NEXUS_TEST,
      nodeEnv: process.env.NODE_ENV,
      keyStorage: process.env.NEXUS_KEY_STORAGE,
      masterKey: process.env.KEYRING_FILE_MASTER_KEY,
      xdgData: process.env.XDG_DATA_HOME,
      xdgConfig: process.env.XDG_CONFIG_HOME,
      fireworksKey: process.env.FIREWORKS_API_KEY,
    };

    process.env.HOME = home;
    process.env.XDG_DATA_HOME = path.join(home, "data");
    process.env.XDG_CONFIG_HOME = path.join(home, "config");
    process.env.NEXUS_SECRET_STORE = "memory";
    // Isolate from the host OS keychain; the prod gate is about the memory seam,
    // not whether libsecret happens to hold a key on the dev machine.
    process.env.NEXUS_KEY_STORAGE = "file";
    process.env.KEYRING_FILE_MASTER_KEY = "a".repeat(64);
    delete process.env.NEXUS_TEST;
    delete process.env.NODE_ENV;
    delete process.env.FIREWORKS_API_KEY;
    resetSecretStoreForTests();

    try {
      await mkdir(path.dirname(secretPath), { recursive: true });
      await writeFile(secretPath, "fw_should_not_load_123", { mode: 0o600 });

      assert.equal(await getSecret(), null);

      await setSecret("fw_test_key_12345");
      assert.equal(await readFile(secretPath, "utf8"), "fw_should_not_load_123");
      assert.equal(await getSecret(), "fw_test_key_12345");
    } finally {
      if (prev.home === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = prev.home;
      }
      if (prev.store === undefined) {
        delete process.env.NEXUS_SECRET_STORE;
      } else {
        process.env.NEXUS_SECRET_STORE = prev.store;
      }
      if (prev.test === undefined) {
        delete process.env.NEXUS_TEST;
      } else {
        process.env.NEXUS_TEST = prev.test;
      }
      if (prev.nodeEnv === undefined) {
        delete process.env.NODE_ENV;
      } else {
        process.env.NODE_ENV = prev.nodeEnv;
      }
      if (prev.keyStorage === undefined) {
        delete process.env.NEXUS_KEY_STORAGE;
      } else {
        process.env.NEXUS_KEY_STORAGE = prev.keyStorage;
      }
      if (prev.masterKey === undefined) {
        delete process.env.KEYRING_FILE_MASTER_KEY;
      } else {
        process.env.KEYRING_FILE_MASTER_KEY = prev.masterKey;
      }
      if (prev.xdgData === undefined) {
        delete process.env.XDG_DATA_HOME;
      } else {
        process.env.XDG_DATA_HOME = prev.xdgData;
      }
      if (prev.xdgConfig === undefined) {
        delete process.env.XDG_CONFIG_HOME;
      } else {
        process.env.XDG_CONFIG_HOME = prev.xdgConfig;
      }
      if (prev.fireworksKey === undefined) {
        delete process.env.FIREWORKS_API_KEY;
      } else {
        process.env.FIREWORKS_API_KEY = prev.fireworksKey;
      }
      resetSecretStoreForTests();
      await rm(home, { recursive: true, force: true });
    }
  });

  it("caches secure reads in-process but stays fresh across write and delete", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-secret-cache-"));
    const prev = {
      home: process.env.HOME,
      store: process.env.NEXUS_SECRET_STORE,
      test: process.env.NEXUS_TEST,
      nodeEnv: process.env.NODE_ENV,
      keyStorage: process.env.NEXUS_KEY_STORAGE,
      masterKey: process.env.KEYRING_FILE_MASTER_KEY,
      xdgData: process.env.XDG_DATA_HOME,
      xdgConfig: process.env.XDG_CONFIG_HOME,
      fireworksKey: process.env.FIREWORKS_API_KEY,
    };

    process.env.HOME = home;
    process.env.XDG_DATA_HOME = path.join(home, "data");
    process.env.XDG_CONFIG_HOME = path.join(home, "config");
    process.env.NEXUS_KEY_STORAGE = "file";
    process.env.KEYRING_FILE_MASTER_KEY = "b".repeat(64);
    delete process.env.NEXUS_SECRET_STORE;
    delete process.env.NEXUS_TEST;
    delete process.env.NODE_ENV;
    delete process.env.FIREWORKS_API_KEY;
    resetSecretStoreForTests();

    try {
      await setSecret("fw_cache_key_aaaa");
      // Repeated reads in the same process return the value without going stale
      // (served from the in-process cache that collapses OS-keychain prompts).
      for (let i = 0; i < 5; i += 1) {
        assert.equal(await getSecret(), "fw_cache_key_aaaa");
      }
      assert.equal(await hasSecret(), true);

      await builtinSetPassword(SECRET_SERVICE, SECRET_ACCOUNT, "fw_cache_key_external");
      assert.equal(await getSecret(), "fw_cache_key_aaaa");
      assert.equal(await getSecret(undefined, { fresh: true }), "fw_cache_key_external");
      await builtinDeletePassword(SECRET_SERVICE, SECRET_ACCOUNT);
      assert.equal(await getSecret(), "fw_cache_key_external");
      assert.equal(await getSecret(undefined, { fresh: true }), null);
      await builtinSetPassword(SECRET_SERVICE, SECRET_ACCOUNT, "fw_cache_key_restored");
      assert.equal(await getSecret(), null);
      assert.equal(await getSecret(undefined, { fresh: true }), "fw_cache_key_restored");

      const priorStorage = await readKeyStorageCacheEntry(home);
      await writeFile(path.join(home, ".nexus/key-storage.json"), JSON.stringify({ storage: "file", reason: "updated" }));
      assert.deepEqual(await readKeyStorageCacheEntry(home), priorStorage);
      assert.equal(await getSecret(undefined, { fresh: true }), "fw_cache_key_restored");
      assert.equal((await readKeyStorageCacheEntry(home)).reason, "updated");

      // A write updates the cache — the next read must not return the old value.
      await setSecret("fw_cache_key_bbbb");
      assert.equal(await getSecret(), "fw_cache_key_bbbb");

      // A delete invalidates the cache — the next read must be null.
      await deleteSecret();
      assert.equal(await getSecret(), null);
      assert.equal(await hasSecret(), false);
    } finally {
      const restore = (key, value) => {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      };
      restore("HOME", prev.home);
      restore("NEXUS_SECRET_STORE", prev.store);
      restore("NEXUS_TEST", prev.test);
      restore("NODE_ENV", prev.nodeEnv);
      restore("NEXUS_KEY_STORAGE", prev.keyStorage);
      restore("KEYRING_FILE_MASTER_KEY", prev.masterKey);
      restore("XDG_DATA_HOME", prev.xdgData);
      restore("XDG_CONFIG_HOME", prev.xdgConfig);
      restore("FIREWORKS_API_KEY", prev.fireworksKey);
      resetSecretStoreForTests();
      await rm(home, { recursive: true, force: true });
    }
  });
});

/** File-backend env for specs that must not touch the OS keychain or the memory store. */
const FILE_BACKEND_ENV = {
  NEXUS_KEY_STORAGE: "file",
  KEYRING_FILE_MASTER_KEY: "c".repeat(64),
};

/**
 * Run the real CLI with an exact child env (no helper defaults). `env.HOME === undefined`
 * deletes HOME from the child, so win32 resolution must fall through to USERPROFILE.
 * @param {string[]} args
 * @param {Record<string, string | undefined>} env
 */
function runCliRaw(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

/**
 * Gateway double for `login --api-key` verification. The suite runner preloads
 * test/global-setup.mjs, which sets NEXUS_GATEWAY_URL; a bare `node --test`
 * run does not, so start the repo's standalone mock when the variable is
 * missing. Placeholder fw_ keys must never reach the live gateway.
 * @returns {Promise<string>} the gateway URL for spawned CLI children
 */
let mockGatewayPromise;
function ensureMockGateway() {
  mockGatewayPromise ??= (async () => {
    if (process.env.NEXUS_GATEWAY_URL) {
      return process.env.NEXUS_GATEWAY_URL;
    }
    const script = path.join(
      path.dirname(fileURLToPath(import.meta.url)), "..", "mock-gateway.mjs",
    );
    const child = spawn(process.execPath, [script], { stdio: ["ignore", "pipe", "ignore"] });
    const url = await new Promise((resolve, reject) => {
      let buf = "";
      const onData = (chunk) => {
        buf += chunk;
        const match = buf.match(/^URL=(\S+)$/m);
        if (match) {
          child.stdout.off("data", onData);
          resolve(match[1]);
        }
      };
      child.stdout.on("data", onData);
      child.once("error", reject);
      child.once("exit", (code) => reject(new Error(`mock gateway exited early (code ${code})`)));
    });
    // Release the stdio pipe so the mock never keeps this process alive.
    child.stdout.destroy();
    child.unref();
    process.on("exit", () => {
      try {
        child.kill();
      } catch {
        // best effort
      }
    });
    return url;
  })();
  return mockGatewayPromise;
}

/** Temp dirs for a win32-shaped child: HOME dropped, profile roots under `home`. */
function win32ProfileEnv(home) {
  const env = isolatedProfileEnv(home);
  // Set (not delete) HOME to undefined: spawn drops undefined-valued keys, so
  // the child sees no HOME and resolution must fall through to USERPROFILE.
  env.HOME = undefined;
  return { ...env, ...FILE_BACKEND_ENV };
}

/**
 * Depth-first search for a file named `name` under `dir`. The encrypted-file
 * backend may root under XDG_DATA_HOME, %LOCALAPPDATA%, or the isolated home
 * depending on what is installed, so specs locate the artifact rather than
 * hardcode one root. Returns the first match, or null.
 * @param {string} dir
 * @param {string} name
 */
async function findFileByName(dir, name) {
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    /** @type {import("node:fs").Dirent[]} */
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.name === name) {
        return full;
      }
    }
  }
  return null;
}

describe("secret-store home resolution (M4 remaining)", () => {
  it("resolves win32 home through USERPROFILE when HOME is unset", () => {
    // Synthetic env only: nothing here touches the filesystem or the real profile.
    const env = { USERPROFILE: "C:\\Users\\tester" };
    if (process.platform === "win32") {
      assert.equal(resolveHomeDir(env, {}, "win32"), path.win32.resolve("C:\\Users\\tester"));
      assert.equal(resolveHomeDirOrEmpty(env, "win32"), path.win32.resolve("C:\\Users\\tester"));
      // Neither HOME nor USERPROFILE: win32 keeps os.homedir() as its last
      // source, so resolution falls through to the system home instead.
      assert.equal(resolveHomeDir({}, {}, "win32"), path.win32.resolve(os.homedir()));
    } else {
      // POSIX keeps its behavior: USERPROFILE is not a home source.
      assert.throws(() => resolveHomeDir(env, {}, "posix"), /HOME is not set/);
      assert.equal(resolveHomeDirOrEmpty(env, "posix"), "");
    }
  });

  it("win32 home-scoped operation never sets or deletes XDG_DATA_HOME/XDG_CONFIG_HOME", async () => {
    if (process.platform !== "win32") {
      // POSIX sets XDG inside the scope on purpose; that behavior is unchanged.
      return;
    }
    await withTempHome("m4-xdg-", async (home) => {
      const prev = {
        home: process.env.HOME,
        store: process.env.NEXUS_SECRET_STORE,
        test: process.env.NEXUS_TEST,
        keyStorage: process.env.NEXUS_KEY_STORAGE,
        masterKey: process.env.KEYRING_FILE_MASTER_KEY,
        xdgData: process.env.XDG_DATA_HOME,
        xdgConfig: process.env.XDG_CONFIG_HOME,
      };
      const restore = (key, value) => {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      };
      process.env.HOME = home;
      process.env.NEXUS_KEY_STORAGE = FILE_BACKEND_ENV.NEXUS_KEY_STORAGE;
      process.env.KEYRING_FILE_MASTER_KEY = FILE_BACKEND_ENV.KEYRING_FILE_MASTER_KEY;
      delete process.env.NEXUS_SECRET_STORE;
      process.env.NEXUS_TEST = "1";
      resetSecretStoreForTests();
      try {
        // Sentinels: the scope must leave both untouched, not set and not delete.
        process.env.XDG_DATA_HOME = "sentinel-data";
        process.env.XDG_CONFIG_HOME = "sentinel-config";
        const before = {
          data: process.env.XDG_DATA_HOME,
          config: process.env.XDG_CONFIG_HOME,
        };
        const other = await mkdtemp(path.join(os.tmpdir(), "m4-xdg-other-"));
        try {
          // A home override (other home != process home) engages the scoped path.
          await withHomeScopedEnv(other, async () => {
            assert.equal(process.env.XDG_DATA_HOME, before.data);
            assert.equal(process.env.XDG_CONFIG_HOME, before.config);
          });
          await setSecret("fw_m4_xdg_probe", other);
          assert.equal(await getSecret(other), "fw_m4_xdg_probe");
          await deleteSecret(other);
        } finally {
          await rm(other, { recursive: true, force: true });
        }
        assert.equal(process.env.XDG_DATA_HOME, before.data, "scope must not change XDG_DATA_HOME");
        assert.equal(process.env.XDG_CONFIG_HOME, before.config, "scope must not change XDG_CONFIG_HOME");
      } finally {
        restore("HOME", prev.home);
        restore("NEXUS_SECRET_STORE", prev.store);
        restore("NEXUS_TEST", prev.test);
        restore("NEXUS_KEY_STORAGE", prev.keyStorage);
        restore("KEYRING_FILE_MASTER_KEY", prev.masterKey);
        restore("XDG_DATA_HOME", prev.xdgData);
        restore("XDG_CONFIG_HOME", prev.xdgConfig);
        resetSecretStoreForTests();
      }
    });
  });

  it("isHomeOverride is true for a different home and false for the same normalized home", async () => {
    // The seam is behavior: withHomeScopedEnv scopes env only when the resolved
    // home differs from the process home; when false the queue is skipped and
    // the callback runs with env untouched.
    await withTempHome("m4-override-", async (home) => {
      const prev = {
        home: process.env.HOME,
        keyringRoot: process.env.NEXUS_KEYRING_ROOT,
        xdgData: process.env.XDG_DATA_HOME,
        xdgConfig: process.env.XDG_CONFIG_HOME,
      };
      const restore = (key, value) => {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      };
      process.env.HOME = home;
      delete process.env.NEXUS_KEYRING_ROOT;
      resetSecretStoreForTests();
      try {
        const other = await mkdtemp(path.join(os.tmpdir(), "m4-override-other-"));
        try {
          // Different home: the scope runs, so HOME inside the callback is the
          // override (and win32 also isolates the keyring root).
          await withHomeScopedEnv(other, async () => {
            assert.equal(process.env.HOME, other);
            if (process.platform === "win32") {
              assert.equal(
                process.env.NEXUS_KEYRING_ROOT,
                path.win32.join(other, ".nexus", "keyring"),
              );
            }
          });
          assert.equal(process.env.HOME, home, "scope must restore HOME");
          assert.equal(process.env.NEXUS_KEYRING_ROOT, undefined, "scope must clear NEXUS_KEYRING_ROOT");

          // Same home (exact): isHomeOverride is false, so the queue is
          // skipped - the callback sees env untouched, not the scope.
          await withHomeScopedEnv(home, async () => {
            assert.equal(process.env.HOME, home, "no scope when the home is the process home");
            if (process.platform === "win32") {
              assert.equal(process.env.NEXUS_KEYRING_ROOT, undefined);
            }
          });

          // win32: a slash-separated variant normalizes to the same home, so it
          // is still not an override (normalizeHomePath maps / to \ on win32).
          if (process.platform === "win32") {
            const slashVariant = home.replaceAll("\\", "/");
            await withHomeScopedEnv(slashVariant, async () => {
              assert.equal(process.env.HOME, home, "normalized-equal home must not engage the scope");
              assert.equal(process.env.NEXUS_KEYRING_ROOT, undefined);
            });
          }
        } finally {
          await rm(other, { recursive: true, force: true });
        }
      } finally {
        restore("HOME", prev.home);
        restore("NEXUS_KEYRING_ROOT", prev.keyringRoot);
        restore("XDG_DATA_HOME", prev.xdgData);
        restore("XDG_CONFIG_HOME", prev.xdgConfig);
        resetSecretStoreForTests();
      }
    });
  });
});

describe("secret-store CLI home resolution (M4 remaining)", () => {
  it("win32: login + key export --stored-only round-trip with HOME unset (file backend)", async () => {
    if (process.platform !== "win32") {
      // POSIX has no USERPROFILE fallback; HOME-unset behavior there is unchanged.
      return;
    }
    await withTempHome("m4-roundtrip-", async (home) => {
      const env = {
        ...win32ProfileEnv(home),
        // HOME is undefined via win32ProfileEnv: resolution must fall through
        // to USERPROFILE. File backend, temp home: nothing touches the profile.
        NEXUS_GATEWAY_URL: await ensureMockGateway(),
        NEXUS_SECRET_STORE: undefined,
        FIREWORKS_API_KEY: "",
      };
      try {
        const login = await runCliRaw(["login", "--api-key", "fw_m4_roundtrip_key"], env);
        assert.equal(login.code, 0, `login failed: ${login.stderr || login.stdout}`);
        const exportRun = await runCliRaw(["key", "export", "--stored-only"], env);
        assert.equal(exportRun.code, 0, `export failed: ${exportRun.stderr || exportRun.stdout}`);
        assert.equal(exportRun.stdout.trim(), "fw_m4_roundtrip_key");
        // The encrypted store landed under the temp profile (file backend),
        // wherever that root resolves (XDG, %LOCALAPPDATA%, or the home tree).
        const secrets = await findFileByName(home, "secrets.json");
        assert.ok(secrets, "the file backend must write secrets.json under the temp home");
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    });
  });

  it("win32: status with HOME unset names a backend and never says HOME is not set", async () => {
    if (process.platform !== "win32") {
      return;
    }
    await withTempHome("m4-status-", async (home) => {
      const env = {
        ...win32ProfileEnv(home),
        NEXUS_SECRET_STORE: undefined,
        FIREWORKS_API_KEY: "",
      };
      try {
        const result = await runCliRaw(["status", "--json"], env);
        // Not signed in (no key), but home resolution succeeded: the report
        // names a probed backend instead of refusing with the HOME error.
        assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, /HOME is not set/);
        const summary = JSON.parse(result.stdout);
        // `...summary` is spread at top level: backendId is the probed id.
        assert.ok(summary.backendId, "status must name a probed secret backend");
        assert.ok(summary.environment?.secretStorage?.backend, "status must report the backend");
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    });
  });

  it("--home <temp> writes no key under the real profile and reads the sandbox key back", async () => {
    await withTempHome("m4-sandbox-process-", async (processHome) => {
      await withTempHome("m4-sandbox-home-", async (sandboxHome) => {
        const env = {
          ...isolatedProfileEnv(processHome),
          ...FILE_BACKEND_ENV,
          NEXUS_GATEWAY_URL: await ensureMockGateway(),
          NEXUS_SECRET_STORE: undefined,
          FIREWORKS_API_KEY: "",
        };
        // The real profile's keyring roots, captured before the run.
        const realKeyring = process.platform === "win32"
          ? path.join(processHome, "AppData", "Local", "Keyring")
          : path.join(processHome, ".local", "share", "keyring");
        try {
          const login = await runCliRaw(
            ["--home", sandboxHome, "login", "--api-key", "fw_m4_sandbox_key"],
            env,
          );
          assert.equal(login.code, 0, `login failed: ${login.stderr || login.stdout}`);
          const exported = await runCliRaw(
            ["--home", sandboxHome, "key", "export", "--stored-only"],
            env,
          );
          assert.equal(exported.code, 0, `export failed: ${exported.stderr || exported.stdout}`);
          assert.equal(exported.stdout.trim(), "fw_m4_sandbox_key");
          // The sandbox holds the key; the process home's default roots stay clean.
          const sandboxSecrets = await findFileByName(sandboxHome, "secrets.json");
          assert.ok(sandboxSecrets, "the sandbox home must hold the encrypted store");
          let leaked = true;
          try {
            const entries = await readdir(realKeyring);
            leaked = entries.length > 0;
          } catch (error) {
            if (error?.code !== "ENOENT") throw error;
            leaked = false;
          }
          assert.equal(leaked, false, "no key may be written under the default (real) profile root");
        } finally {
          await rm(processHome, { recursive: true, force: true });
          await rm(sandboxHome, { recursive: true, force: true });
        }
      });
    });
  });
});
