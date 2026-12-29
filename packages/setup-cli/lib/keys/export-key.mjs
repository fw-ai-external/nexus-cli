/**
 * The stored Fireworks key, for `nexus key export` and the harnesses that run
 * it to fetch the key per session (Codex's credential export). Kept to the key
 * store's own modules: a harness waits on this before its first request, and
 * loading the whole CLI takes seconds on machines that scan every file Node
 * opens.
 */
import path from "node:path";
import process from "node:process";
import { GLOBAL_CONFIG_MAX_BYTES, globalConfigPath, readGlobalConfig } from "../config/global-config.mjs";
import { readPrivateFileIfExists } from "../io/private-files.mjs";
import { isWindowsUncPath } from "../io/safe-read.mjs";
import { isLegacyLiteralConfigRef } from "./config-ref.mjs";
import { isFirePassKey, isFireworksShapedKey } from "./key-type.mjs";
import { MAC_SECRET_UNREAD, MacKeychainAccessError } from "./macos-security.mjs";
import { getLastKeyStoreUndecryptableError, getLastSecretReadError, getSecret } from "./secret-store.mjs";

function readLegacyConfigApiKeyNoFollow(home) {
  const filePath = globalConfigPath(home);
  if (!filePath || isWindowsUncPath(filePath)) return "";
  try {
    const raw = readPrivateFileIfExists(filePath, {
      root: path.dirname(filePath),
      maxBytes: GLOBAL_CONFIG_MAX_BYTES,
    });
    if (typeof raw !== "string") return "";
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "";
    return typeof parsed.apiKey === "string" ? parsed.apiKey : "";
  } catch {
    return "";
  }
}

/**
 * Same lookup as `tryReadKeychainSecret` in api-key.mjs. `allowDepInstall`
 * false never runs `npm install` to repair a missing keychain module.
 * `readOnly` avoids mutating key-storage metadata, ACLs, or file permissions.
 * @param {string} home
 * @param {{ fresh?: boolean, allowDepInstall?: boolean, readOnly?: boolean }} [options]
 */
export async function readStoredFireworksKey(home, {
  fresh = false,
  allowDepInstall = true,
  readOnly = false,
} = {}) {
  const raw = await getSecret(home, {
    fresh,
    allowDepInstall: readOnly ? false : allowDepInstall,
    migrateMacItems: !readOnly,
    readOnly,
  });
  if (raw === MAC_SECRET_UNREAD) {
    throw new MacKeychainAccessError("Could not read your Fireworks key from the macOS Keychain — run `nexus login` to re-save it.");
  }
  const secret = typeof raw === "string" ? raw.trim() : "";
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
 * @param {{ storedOnly?: boolean, fresh?: boolean, readOnly?: boolean, readStored?: typeof readStoredFireworksKey }} [opts] `fresh` skips this process's read cache.
 */
export async function exportFireworksApiKey(home = process.env.HOME ?? "", {
  storedOnly = false,
  fresh = false,
  readOnly = false,
  readStored = readStoredFireworksKey,
} = {}) {
  const fromKeychain = await readStored(home, {
    fresh,
    allowDepInstall: !storedOnly && !readOnly,
    readOnly,
  });
  if (fromKeychain) {
    return fromKeychain;
  }

  if (home) {
    const apiKey = readOnly
      ? readLegacyConfigApiKeyNoFollow(home)
      : (await readGlobalConfig(home)).apiKey;
    if (isLegacyLiteralConfigRef(apiKey) && isFireworksShapedKey(apiKey)) {
      return apiKey.trim();
    }
  }

  throw getLastKeyStoreUndecryptableError() ?? new Error("No Fireworks API key found. Run `nexus login` to sign in.");
}
