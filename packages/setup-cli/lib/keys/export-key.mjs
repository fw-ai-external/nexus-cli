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
 * Same lookup as `tryReadKeychainSecret` in api-key.mjs.
 * @param {string} home
 * @param {{ fresh?: boolean }} [options]
 */
export async function readStoredFireworksKey(home, { fresh = false } = {}) {
  const secret = (await getSecret(home, { fresh }))?.trim() ?? "";
  const error = getLastSecretReadError();
  if (!secret && error instanceof MacKeychainAccessError) throw error;
  return isFirePassKey(secret) ? "" : secret;
}

/**
 * For `nexus key export` and Claude apiKeyHelper / Codex credential export.
 * @param {string} [home]
 * @param {{ storedOnly?: boolean, fresh?: boolean }} [opts] `fresh` skips this process's read cache.
 */
export async function exportFireworksApiKey(home = process.env.HOME ?? "", { storedOnly: _storedOnly = false, fresh = false } = {}) {
  const fromKeychain = await readStoredFireworksKey(home, { fresh });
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
