/**
 * The stored Fireworks key, for `nexus key export` and the harnesses that run
 * it to fetch the key per session (Codex's credential export). Kept to the key
 * store's own modules: a harness waits on this before its first request, and
 * loading the whole CLI takes seconds on machines that scan every file Node
 * opens.
 */
import process from "node:process";
import { readGlobalConfig } from "../config/global-config.mjs";
import { isLegacyLiteralConfigRef } from "./config-ref.mjs";
import { isFirePassKey, isFireworksShapedKey } from "./key-type.mjs";
import { MacKeychainAccessError } from "./macos-security.mjs";
import { getLastKeyStoreUndecryptableError, getLastSecretReadError, getSecret } from "./secret-store.mjs";

/**
 * Same lookup as `tryReadKeychainSecret` in api-key.mjs. `allowDepInstall`
 * false never runs `npm install` to repair a missing keychain module.
 * @param {string} home
 * @param {{ fresh?: boolean, allowDepInstall?: boolean }} [options]
 */
export async function readStoredFireworksKey(home, { fresh = false, allowDepInstall = true } = {}) {
  const secret = (await getSecret(home, { fresh, allowDepInstall }))?.trim() ?? "";
  const error = getLastSecretReadError();
  if (!secret && error instanceof MacKeychainAccessError) throw error;
  return isFirePassKey(secret) ? "" : secret;
}

/**
 * For `nexus key export` and Claude apiKeyHelper / Codex credential export.
 * `storedOnly` is how a harness fetches the key per session: it never runs
 * `npm install` to repair a missing keychain module, which could keep that
 * harness waiting with no bound.
 * @param {string} [home]
 * @param {{ storedOnly?: boolean, fresh?: boolean, readStored?: typeof readStoredFireworksKey }} [opts] `fresh` skips this process's read cache.
 */
export async function exportFireworksApiKey(home = process.env.HOME ?? "", {
  storedOnly = false,
  fresh = false,
  readStored = readStoredFireworksKey,
} = {}) {
  const fromKeychain = await readStored(home, { fresh, allowDepInstall: !storedOnly });
  if (fromKeychain) {
    return fromKeychain;
  }

  if (home) {
    const config = await readGlobalConfig(home);
    if (isLegacyLiteralConfigRef(config.apiKey) && isFireworksShapedKey(config.apiKey)) {
      return config.apiKey.trim();
    }
  }

  throw getLastKeyStoreUndecryptableError() ?? new Error("No Fireworks API key found. Run `nexus login` to sign in.");
}
