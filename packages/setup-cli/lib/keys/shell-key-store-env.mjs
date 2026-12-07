/**
 * Key store settings only a shell sets. A harness started from the Dock, a
 * launcher or a desktop app runs Nexus's key export without them, so the
 * checks that `on` runs before relying on that export drop them too. That
 * includes where the encrypted file store lives (XDG_*) and the keyring
 * library's own backend selector.
 *
 * Pure leaf: no imports.
 */
export const SHELL_ONLY_KEY_STORE_ENV = Object.freeze([
  "KEYRING_FILE_MASTER_KEY",
  "NEXUS_KEY_STORAGE",
  "FIRECONNECT_KEY_STORAGE",
  "FIRECONNECT_SECRET_BACKEND",
  "TS_KEYRING_BACKEND",
  "XDG_DATA_HOME",
  "XDG_CONFIG_HOME",
]);

/** `env` without the shell-only key store settings. @param {NodeJS.ProcessEnv} env */
export function withoutShellKeyStoreEnv(env) {
  const out = { ...env };
  for (const name of SHELL_ONLY_KEY_STORE_ENV) delete out[name];
  return out;
}
