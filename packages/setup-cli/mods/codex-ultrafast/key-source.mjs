/**
 * The Fireworks key for the Ultra-fast footer when Codex fetches it with
 * Nexus's key export (`nexus codex on` left it out of config.toml). Read in
 * this process with the same lean loader the export command runs, so no
 * second Node starts, a Node upgrade can't strand it, and an edited config
 * can't choose what runs: only `--home` comes from the config's arguments.
 */
import { parseKeyExportArgs } from "../../bin/nexus-key-export.mjs";

const READ_TIMEOUT_MS = 10_000;

/**
 * The stored key for the export whose argv is `args` (entry point first), or
 * "" on any failure, a malformed argv, or after `timeoutMs`. Reads fresh, so a
 * re-login shows on the next check. Never rejects; the key is never logged.
 * @param {string[]} args
 * @param {{ exportKey?: (home: string, options: { storedOnly: boolean, fresh: boolean }) => Promise<string>, timeoutMs?: number }} [options]
 * @returns {Promise<string>}
 */
export async function storedKeyForExport(args, { exportKey, timeoutMs = READ_TIMEOUT_MS } = {}) {
  let timer;
  try {
    const home = Array.isArray(args) ? parseKeyExportArgs(args.slice(1)) : null;
    if (!home) return "";
    const load = exportKey ?? (await import("../../lib/keys/export-key.mjs")).exportFireworksApiKey;
    const read = Promise.resolve()
      .then(() => load(home, { storedOnly: true, fresh: true }))
      .then((key) => (typeof key === "string" ? key.trim() : ""), () => "");
    // Not unref'd: the caller awaits this answer, and `finally` clears it.
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve(""), timeoutMs);
    });
    return await Promise.race([read, timeout]);
  } catch {
    return "";
  } finally {
    clearTimeout(timer);
  }
}
