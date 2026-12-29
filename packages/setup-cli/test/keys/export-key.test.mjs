import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { parseKeyExportArgs, parseKeyExportCommand, runKeyExport } from "../../bin/nexus-key-export.mjs";
import { exportFireworksApiKey } from "../../lib/keys/export-key.mjs";
import { plaintextSecretPath } from "../../lib/keys/plaintext-secret-store.mjs";
import { writeKeyStorageCache } from "../../lib/keys/storage-cache.mjs";
import { isolatedProfileEnv, withTempHome } from "../helpers.mjs";

const execFileAsync = promisify(execFile);
const KEY_EXPORT_BIN = fileURLToPath(new URL("../../bin/nexus-key-export.mjs", import.meta.url));
const TEST_KEY = "fw_readonly_export_test_key_0001";

async function runKeyExportSubprocess(args, home) {
  const env = {
    ...isolatedProfileEnv(home),
    PATH: process.env.PATH ?? "",
  };
  delete env.NEXUS_TEST;
  delete env.NEXUS_SECRET_STORE;
  delete env.NEXUS_KEY_STORAGE;
  delete env.KEYRING_FILE_MASTER_KEY;
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [KEY_EXPORT_BIN, ...args], {
      env,
      timeout: 10_000,
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return {
      code: typeof error?.code === "number" ? error.code : 1,
      stdout: String(error?.stdout ?? ""),
      stderr: String(error?.stderr ?? ""),
    };
  }
}

describe("export-key read-only mode", () => {
  it("parses --read-only in parseKeyExportCommand while keeping parseKeyExportArgs strict", async () => {
    assert.deepEqual(
      parseKeyExportCommand(["--home", "/h", "key", "export", "--stored-only"]),
      { home: "/h", readOnly: false },
    );
    assert.deepEqual(
      parseKeyExportCommand(["--home", "/h", "key", "export", "--stored-only", "--read-only"]),
      { home: "/h", readOnly: true },
    );
    assert.equal(parseKeyExportCommand(["--home", "/h", "key", "export", "--read-only"]), null);
    assert.equal(parseKeyExportCommand(["--home", "/h", "key", "export", "--read-only", "--stored-only"]), null);
    assert.equal(parseKeyExportCommand(["--home", "/h", "key", "export", "--stored-only", "--extra"]), null);
    assert.equal(parseKeyExportArgs(["--home", "/h", "key", "export", "--stored-only"]), "/h");
    assert.equal(parseKeyExportArgs(["--home", "/h", "key", "export", "--stored-only", "--read-only"]), null);

    const err = [];
    const code = await runKeyExport(["--home", "/h", "key", "export", "--read-only", "--stored-only"], {
      chdir: () => assert.fail("should not chdir on usage error"),
      exportKey: async () => assert.fail("should not export on usage error"),
      stdout: { write: () => assert.fail("should not write stdout on usage error") },
      stderr: { write: (text) => err.push(text) },
    });
    assert.equal(code, 1);
    assert.match(err.join(""), /usage: nexus-key-export .*--stored-only \[--read-only\].*--read-only must follow --stored-only/);
  });

  it("forwards readOnly: true through runKeyExport when --read-only is passed", async () => {
    const seen = [];
    const out = [];
    const code = await runKeyExport(["--home", "/home/example", "key", "export", "--stored-only", "--read-only"], {
      chdir: () => {},
      exportKey: async (home, options) => {
        seen.push({ home, options });
        return TEST_KEY;
      },
      stdout: { write: (text) => out.push(text) },
      stderr: { write: () => {} },
    });
    assert.equal(code, 0);
    assert.deepEqual(seen, [{ home: path.resolve("/home/example"), options: { storedOnly: true, readOnly: true } }]);
    assert.deepEqual(out, [TEST_KEY]);
  });

  it("leaves ~/.nexus/key-storage.json intact when plaintext key file is missing under readOnly mode", async () => {
    await withTempHome("export-key-readonly-missing-", async (home) => {
      await writeKeyStorageCache(home, "plaintext", "keychain-unavailable");
      const cacheFile = path.join(home, ".nexus", "key-storage.json");
      const before = await readFile(cacheFile, "utf8");

      await assert.rejects(
        () => exportFireworksApiKey(home, { storedOnly: true, fresh: true, readOnly: true }),
        /No Fireworks API key found/,
      );
      assert.equal(await readFile(cacheFile, "utf8"), before);

      const res = await runKeyExportSubprocess(["--home", home, "key", "export", "--stored-only", "--read-only"], home);
      assert.equal(res.code, 1);
      assert.equal(res.stdout, "");
      assert.equal(await readFile(cacheFile, "utf8"), before);
    });
  });

  it("reads a private plaintext key file in read-only mode and refuses exposed permissions without mutating files or cache", async () => {
    await withTempHome("export-key-readonly-present-", async (home) => {
      await writeKeyStorageCache(home, "plaintext", "keychain-unavailable");
      const cacheFile = path.join(home, ".nexus", "key-storage.json");
      const keyFile = plaintextSecretPath(home);
      await mkdir(path.dirname(keyFile), { recursive: true, mode: 0o700 });
      await writeFile(keyFile, `${TEST_KEY}\n`, { mode: 0o600 });
      const beforeCache = await readFile(cacheFile, "utf8");

      const okRes = await runKeyExportSubprocess(["--home", home, "key", "export", "--stored-only", "--read-only"], home);
      assert.equal(okRes.code, 0, okRes.stderr);
      assert.equal(okRes.stdout, TEST_KEY);
      assert.equal(await readFile(cacheFile, "utf8"), beforeCache);

      if (process.platform !== "win32") {
        await chmod(keyFile, 0o644);
        const unsafeRes = await runKeyExportSubprocess(
          ["--home", home, "key", "export", "--stored-only", "--read-only"],
          home,
        );
        assert.equal(unsafeRes.code, 1);
        assert.equal(unsafeRes.stdout, "");
        assert.equal((await stat(keyFile)).mode & 0o777, 0o644);
        assert.equal(await readFile(cacheFile, "utf8"), beforeCache);
      }
    });
  });

  it("rejects symlinked legacy config files and parent directories in read-only mode", async () => {
    await withTempHome("export-key-readonly-symlink-", async (home) => {
      await writeKeyStorageCache(home, "plaintext", "keychain-unavailable");
      const nexusDir = path.join(home, ".nexus");
      const configPath = path.join(nexusDir, "config.json");
      const legacyKey = "fw_legacy_regular_config_key_0001";
      await writeFile(configPath, JSON.stringify({ apiKey: legacyKey }), { mode: 0o600 });

      assert.equal(
        await exportFireworksApiKey(home, { storedOnly: true, fresh: true, readOnly: true, readStored: async () => "" }),
        legacyKey,
      );

      if (process.platform !== "win32") {
        const outsideDir = path.join(home, "outside");
        await mkdir(outsideDir, { recursive: true, mode: 0o700 });
        const outsideConfig = path.join(outsideDir, "config.json");
        await writeFile(outsideConfig, JSON.stringify({ apiKey: "fw_symlink_config_key_0002" }), { mode: 0o600 });

        await rm(configPath);
        await symlink(outsideConfig, configPath);
        await assert.rejects(
          () => exportFireworksApiKey(home, { storedOnly: true, fresh: true, readOnly: true, readStored: async () => "" }),
          /No Fireworks API key found/,
        );
        const subRes = await runKeyExportSubprocess(["--home", home, "key", "export", "--stored-only", "--read-only"], home);
        assert.equal(subRes.code, 1);
        assert.equal(subRes.stdout, "");

        await rm(nexusDir, { recursive: true, force: true });
        await symlink(outsideDir, nexusDir, "dir");
        await assert.rejects(
          () => exportFireworksApiKey(home, { storedOnly: true, fresh: true, readOnly: true, readStored: async () => "" }),
          /No Fireworks API key found/,
        );
      }
    });
  });
});
