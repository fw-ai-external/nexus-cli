import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { describe, it } from "node:test";

import { resolveStoredRateKeyOutcome } from "../../lib/ratings/hook-auth.mjs";
import { isolatedProfileEnv, withTempHomeEnv } from "../helpers.mjs";

const HOOK_AUTH_URL = new URL("../../lib/ratings/hook-auth.mjs", import.meta.url).href;
const BUILTIN_FILE_STORE_URL = new URL("../../lib/keys/builtin-file-secret-store.mjs", import.meta.url).href;

function isolatedFileBackendEnv(home, masterKey = "e".repeat(64)) {
  const env = {
    ...process.env,
    ...isolatedProfileEnv(home),
    HOME: home,
    USERPROFILE: home,
    NEXUS_TEST: "1",
    NEXUS_KEY_STORAGE: "file",
    KEYRING_FILE_MASTER_KEY: masterKey,
  };
  delete env.NEXUS_SECRET_STORE;
  delete env.FIREWORKS_API_KEY;
  delete env.NEXUS_REPROBE_KEY_STORAGE;
  delete env.FIRECONNECT_REPROBE_SECRET_BACKEND;
  return env;
}

function readStatusesInChild(home, env) {
  return JSON.parse(execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `const { readStoredRateKeyStatusReadOnly, resolveStoredRateKeyOutcome } = await import(${JSON.stringify(HOOK_AUTH_URL)});
       const allowMissing = await readStoredRateKeyStatusReadOnly({ home: ${JSON.stringify(home)}, allowMissingConfigRef: true });
       const strict = await readStoredRateKeyStatusReadOnly({ home: ${JSON.stringify(home)}, allowMissingConfigRef: false });
       const outcomeAllowMissing = await resolveStoredRateKeyOutcome(${JSON.stringify(home)}, { timeoutMs: 2000, allowMissingConfigRef: true });
       const outcomeStrict = await resolveStoredRateKeyOutcome(${JSON.stringify(home)}, { timeoutMs: 2000, allowMissingConfigRef: false });
       process.stdout.write(JSON.stringify({ allowMissing, strict, outcomeAllowMissing, outcomeStrict }));`,
    ],
    { env, encoding: "utf8" },
  ));
}

describe("hook-auth plaintext store status discrimination", () => {
  it("distinguishes unsafe, unreadable, and missing plaintext stores without weakening fail-closed guarantees", async () => {
    await withTempHomeEnv("hook-auth-plaintext-status", async (home) => {
      const nexusDir = path.join(home, ".nexus");
      const configPath = path.join(nexusDir, "config.json");
      const cachePath = path.join(nexusDir, "key-storage.json");
      const plaintextFile = path.join(nexusDir, ".api-key");
      const childEnv = isolatedFileBackendEnv(home);

      await mkdir(nexusDir, { recursive: true, mode: 0o700 });
      if (process.platform !== "win32") {
        await chmod(nexusDir, 0o700);
      }
      await writeFile(
        configPath,
        `${JSON.stringify({ apiKey: "{keychain:fireworks-api-key}" }, null, 2)}\n`,
        { mode: 0o600 },
      );

      // Seed an encrypted store so any unexpected fallthrough from unsafe/unreadable plaintext is observable.
      execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `const { builtinSetPassword } = await import(${JSON.stringify(BUILTIN_FILE_STORE_URL)});
           await builtinSetPassword("FireworksAI", "fireworks-api-key", "fw_encrypted_store_key_1234");`,
        ],
        { env: childEnv, encoding: "utf8" },
      );

      // 1. Oversized plaintext file (> 4096 bytes) fails closed with reason "unsafe" for both modes.
      await writeFile(cachePath, `${JSON.stringify({ storage: "plaintext" }, null, 2)}\n`, { mode: 0o600 });
      await writeFile(plaintextFile, `fw_${"x".repeat(5000)}\n`, { mode: 0o600 });
      const oversizedRes = readStatusesInChild(home, childEnv);
      assert.deepEqual(oversizedRes.allowMissing, { ok: false, reason: "unsafe", apiKey: "" });
      assert.deepEqual(oversizedRes.strict, { ok: false, reason: "unsafe", apiKey: "" });
      assert.deepEqual(oversizedRes.outcomeAllowMissing, { ok: false, reason: "unsafe", apiKey: "" });
      assert.deepEqual(oversizedRes.outcomeStrict, { ok: false, reason: "unsafe", apiKey: "" });

      // 2. POSIX-specific mode checks: exposed 0644 file, unreadable 0000 file, and exposed 0755 parent dir.
      if (process.platform !== "win32") {
        await writeFile(plaintextFile, "fw_plaintext_key_1234\n", { mode: 0o644 });
        await chmod(plaintextFile, 0o644);
        const badModeRes = readStatusesInChild(home, childEnv);
        assert.deepEqual(badModeRes.allowMissing, { ok: false, reason: "unsafe", apiKey: "" });
        assert.deepEqual(badModeRes.strict, { ok: false, reason: "unsafe", apiKey: "" });
        assert.deepEqual(badModeRes.outcomeStrict, { ok: false, reason: "unsafe", apiKey: "" });
        assert.equal((await stat(plaintextFile)).mode & 0o777, 0o644);

        if (typeof process.getuid === "function" && process.getuid() !== 0) {
          await chmod(plaintextFile, 0o000);
          try {
            // Also seed legacy literal config.json to verify unreadable plaintext never falls back.
            await writeFile(
              configPath,
              `${JSON.stringify({ apiKey: "fw_stale_legacy_config_key_0000" }, null, 2)}\n`,
              { mode: 0o600 },
            );
            for (const cacheDoc of [{ storage: "plaintext" }, { storage: "plaintext", reason: "fallback" }]) {
              await writeFile(cachePath, `${JSON.stringify(cacheDoc, null, 2)}\n`, { mode: 0o600 });
              const unreadableAllowMissing = readStatusesInChild(home, childEnv);
              assert.deepEqual(unreadableAllowMissing.allowMissing, { ok: false, reason: "unreadable", apiKey: "" });
              assert.deepEqual(unreadableAllowMissing.outcomeAllowMissing, { ok: false, reason: "unreadable", apiKey: "" });
            }
            await writeFile(
              configPath,
              `${JSON.stringify({ apiKey: "{keychain:fireworks-api-key}" }, null, 2)}\n`,
              { mode: 0o600 },
            );
            const unreadableStrict = readStatusesInChild(home, childEnv);
            assert.deepEqual(unreadableStrict.strict, { ok: false, reason: "unreadable", apiKey: "" });
            assert.deepEqual(unreadableStrict.outcomeStrict, { ok: false, reason: "unreadable", apiKey: "" });
            assert.equal((await stat(plaintextFile)).mode & 0o777, 0o000, "must not mutate unreadable .api-key mode");
          } finally {
            await chmod(plaintextFile, 0o600);
          }
        }

        await chmod(plaintextFile, 0o600);
        await chmod(nexusDir, 0o755);
        try {
          const unsafeParentRes = readStatusesInChild(home, childEnv);
          assert.deepEqual(unsafeParentRes.allowMissing, { ok: false, reason: "unsafe", apiKey: "" });
          assert.deepEqual(unsafeParentRes.strict, { ok: false, reason: "unsafe", apiKey: "" });
        } finally {
          await chmod(nexusDir, 0o700);
        }
      }

      // 3. Merely missing .api-key reports reason "missing" (with cache reason) and allows fallback when safe.
      await unlink(plaintextFile);
      await writeFile(
        configPath,
        `${JSON.stringify({ apiKey: "{keychain:fireworks-api-key}" }, null, 2)}\n`,
        { mode: 0o600 },
      );
      await writeFile(
        cachePath,
        `${JSON.stringify({ storage: "plaintext", reason: "fallback" }, null, 2)}\n`,
        { mode: 0o600 },
      );
      const missingFallbackRes = readStatusesInChild(home, childEnv);
      assert.deepEqual(missingFallbackRes.allowMissing, { ok: false, reason: "missing", apiKey: "" });
      assert.deepEqual(missingFallbackRes.strict, { ok: false, reason: "missing", apiKey: "" });

      // Missing plaintext with cache reason still allows legacy literal config.json fallback under allowMissingConfigRef.
      await writeFile(
        configPath,
        `${JSON.stringify({ apiKey: "fw_legacy_fallback_key_5678" }, null, 2)}\n`,
        { mode: 0o600 },
      );
      const legacyFallbackRes = readStatusesInChild(home, childEnv);
      assert.deepEqual(legacyFallbackRes.allowMissing, { ok: true, apiKey: "fw_legacy_fallback_key_5678" });

      // Missing plaintext with reasonless cache falls through to the encrypted store.
      await writeFile(
        configPath,
        `${JSON.stringify({ apiKey: "{keychain:fireworks-api-key}" }, null, 2)}\n`,
        { mode: 0o600 },
      );
      await writeFile(cachePath, `${JSON.stringify({ storage: "plaintext" }, null, 2)}\n`, { mode: 0o600 });
      const encryptedFallthroughRes = readStatusesInChild(home, childEnv);
      assert.deepEqual(encryptedFallthroughRes.allowMissing, { ok: true, apiKey: "fw_encrypted_store_key_1234" });
      assert.deepEqual(encryptedFallthroughRes.strict, { ok: true, apiKey: "fw_encrypted_store_key_1234" });
    });
  });

  it("preserves explicit unsafe and unreadable reasons in resolveStoredRateKeyOutcome", async () => {
    const unsafeOutcome = await resolveStoredRateKeyOutcome("/tmp/unused", {
      timeoutMs: 1000,
      resolveStoredKey: async () => ({ ok: false, reason: "unsafe", apiKey: "" }),
    });
    assert.deepEqual(unsafeOutcome, { ok: false, reason: "unsafe", apiKey: "" });

    const unreadableOutcome = await resolveStoredRateKeyOutcome("/tmp/unused", {
      timeoutMs: 1000,
      resolveStoredKey: async () => ({ ok: false, reason: "unreadable", apiKey: "" }),
    });
    assert.deepEqual(unreadableOutcome, { ok: false, reason: "unreadable", apiKey: "" });

    const unknownOutcome = await resolveStoredRateKeyOutcome("/tmp/unused", {
      timeoutMs: 1000,
      resolveStoredKey: async () => ({ ok: false, reason: "other", apiKey: "" }),
    });
    assert.deepEqual(unknownOutcome, { ok: false, reason: "missing", apiKey: "" });
  });
});
