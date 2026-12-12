/**
 * Whether the stored Fireworks key opens only with the shell-only key store
 * settings this shell has (SHELL_ONLY_KEY_STORE_ENV): a harness started from
 * a desktop launcher wouldn't have them, so the key export can't serve it,
 * and `on` says why. The export script drops those settings itself, so this
 * reads the key directly: in two short-lived processes, one with the
 * settings and one without, so neither reuses the keychain library's cached
 * backend. Only on the path where the export already failed.
 */
import { spawn } from "node:child_process";
import process from "node:process";
import { SHELL_ONLY_KEY_STORE_ENV, withoutShellKeyStoreEnv } from "./shell-key-store-env.mjs";

const EXPORT_KEY_URL = new URL("./export-key.mjs", import.meta.url).href;
// Adopts the older FIRECONNECT_* names first, as bin/nexus-key-export.mjs does.
const LEGACY_ENV_URL = new URL("../system/legacy-env.mjs", import.meta.url).href;
const READ_TIMEOUT_MS = 10_000;
const MAX_OUTPUT_BYTES = 16 * 1024;
const READ_SCRIPT = [
  "const [url, home, legacy] = process.argv.slice(1);",
  "await import(legacy);",
  "const { exportFireworksApiKey } = await import(url);",
  "try { process.stdout.write(await exportFireworksApiKey(home, { storedOnly: true })); } catch { process.exitCode = 1; }",
].join("\n");

/**
 * The stored key as a fresh process with `env` reads it, or "". Never rejects.
 * @param {string} home
 * @param {NodeJS.ProcessEnv} env
 * @param {{ spawnFn?: typeof spawn }} [deps]
 * @returns {Promise<string>}
 */
export function readStoredKeyInChild(home, env, { spawnFn = spawn } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnFn(process.execPath, ["--input-type=module", "-e", READ_SCRIPT, EXPORT_KEY_URL, home, LEGACY_ENV_URL], {
        env,
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
      });
    } catch {
      resolve("");
      return;
    }
    const chunks = [];
    let size = 0;
    const timer = setTimeout(() => child.kill(), READ_TIMEOUT_MS);
    child.stdout.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_OUTPUT_BYTES) child.kill();
      else chunks.push(chunk);
    });
    const fail = () => {
      clearTimeout(timer);
      try {
        child.kill();
      } catch {
        // Already gone.
      }
      resolve("");
    };
    child.on("error", fail);
    // A broken pipe on stdout would otherwise throw from the stream.
    child.stdout.on("error", fail);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve(code === 0 && size <= MAX_OUTPUT_BYTES ? Buffer.concat(chunks).toString("utf8").trim() : "");
    });
  });
}

/**
 * True only when `env` carries a shell-only key store setting, reading with
 * `env` gives `expected`, and reading without those settings doesn't.
 * Never rejects.
 * @param {{ home: string, expected: string, env?: NodeJS.ProcessEnv, readWith?: typeof readStoredKeyInChild }} options
 */
export async function storedKeyNeedsShellEnv({ home, expected, env = process.env, readWith = readStoredKeyInChild }) {
  const want = typeof expected === "string" ? expected.trim() : "";
  if (!home || !want) return false;
  if (!SHELL_ONLY_KEY_STORE_ENV.some((name) => env[name] !== undefined)) return false;
  try {
    if ((await readWith(home, env)) !== want) return false;
    return (await readWith(home, withoutShellKeyStoreEnv(env))) !== want;
  } catch {
    return false;
  }
}
