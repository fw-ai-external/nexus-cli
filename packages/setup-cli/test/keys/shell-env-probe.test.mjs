import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { EventEmitter } from "node:events";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { readStoredKeyInChild, storedKeyNeedsShellEnv } from "../../lib/keys/shell-env-probe.mjs";

const KEY = "fw_example_shell_env_probe_00";
const SECRET_STORE = pathToFileURL(fileURLToPath(new URL("../../lib/keys/secret-store.mjs", import.meta.url))).href;

/**
 * An env with nothing from the developer's key store settings. NEXUS_TEST
 * keeps the read without the shell settings on the file store under the
 * temp home, never the real OS keychain.
 */
function baseEnv(home) {
  const env = { PATH: process.env.PATH ?? "", HOME: home, NEXUS_TEST: "1" };
  if (process.platform === "win32") Object.assign(env, { USERPROFILE: home, SystemRoot: process.env.SystemRoot ?? "" });
  return env;
}

describe("shell-only key store detection", () => {
  it("answers only when the shell settings open the expected key and the plain store doesn't", async () => {
    const reads = [];
    const readWith = async (_home, env) => {
      reads.push(env.NEXUS_KEY_STORAGE ?? "");
      return env.NEXUS_KEY_STORAGE ? KEY : "";
    };
    const shellEnv = { PATH: "/usr/bin", NEXUS_KEY_STORAGE: "file" };
    assert.equal(await storedKeyNeedsShellEnv({ home: "/h", expected: KEY, env: shellEnv, readWith }), true);
    assert.deepEqual(reads, ["file", ""], "with the settings, then without");
    assert.equal(await storedKeyNeedsShellEnv({ home: "/h", expected: "fw_other_key", env: shellEnv, readWith }), false, "the shell store doesn't hold this key");
    assert.equal(await storedKeyNeedsShellEnv({ home: "/h", expected: KEY, env: shellEnv, readWith: async () => KEY }), false, "opens without them too");
    reads.length = 0;
    assert.equal(await storedKeyNeedsShellEnv({ home: "/h", expected: KEY, env: { PATH: "/usr/bin" }, readWith }), false);
    assert.deepEqual(reads, [], "no shell-only setting: nothing read");
    assert.equal(await storedKeyNeedsShellEnv({ home: "/h", expected: KEY, env: shellEnv, readWith: async () => { throw new Error("x"); } }), false);
  });

  it("resolves empty, without throwing, when the child's stdout breaks", async () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.kill = () => {};
    const read = readStoredKeyInChild("/h", {}, { spawnFn: () => child });
    child.stdout.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
    assert.equal(await read, "");
    child.emit("close", 0);
  });

  it("reads through fresh processes: a file store only the shell's master key opens, and an unstored key with XDG set", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-shell-env-probe-"));
    try {
      const shellEnv = {
        ...baseEnv(home),
        NEXUS_KEY_STORAGE: "file",
        KEYRING_FILE_MASTER_KEY: "b".repeat(64),
        XDG_DATA_HOME: path.join(home, "shell-data"),
      };
      // XDG set, nothing stored: not shellenv (the caller then says unstored).
      assert.equal(await storedKeyNeedsShellEnv({ home, expected: KEY, env: shellEnv }), false);
      // Store the key in the shell's file store, in a process of its own.
      await new Promise((resolve, reject) => {
        execFile(process.execPath, ["--input-type=module", "-e",
          "const [url, key, home] = process.argv.slice(1); const { setSecret } = await import(url); await setSecret(key, home);",
          SECRET_STORE, KEY, home], { env: shellEnv, timeout: 30_000 }, (error, _out, stderr) => (error ? reject(new Error(`${error.message}\n${stderr}`)) : resolve()));
      });
      assert.equal(await readStoredKeyInChild(home, shellEnv), KEY, "the shell's settings open it");
      assert.equal(await storedKeyNeedsShellEnv({ home, expected: KEY, env: shellEnv }), true);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
