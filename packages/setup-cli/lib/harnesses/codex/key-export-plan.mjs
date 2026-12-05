/**
 * Whether `codex on` can leave the Fireworks key out of config.toml on this
 * machine (see key-export.mjs), and the command Codex should run for it.
 * Shared by `on` and the upgrade re-on check so both decide the same way.
 */
import { spawn } from "node:child_process";
import process from "node:process";
import { keyExportArgv } from "../../cli/path.mjs";
import { FIREWORKS_OPENAI_BASE_URL } from "../../fireworks/model-id.mjs";
import { isFireworksInferenceUrl } from "../../fireworks/residency.mjs";
import {
  CODEX_KEY_EXPORT_ENV,
  CODEX_KEY_EXPORT_HEADER,
  codexKeyExportBlocker,
  isNexusCodexKeyExportArgv,
} from "./key-export.mjs";
import { chatgptAppCodexCommand, codexBinaryVersion, installedCodexVersion, otherCodexDesktopApps } from "./stock-models.mjs";
import { resolveHarnessCommandAsync } from "../../harness/detect.mjs";

/**
 * @typedef {{
 *   keyExport: import("./key-export.mjs").CodexKeyExport | null,
 *   blocker: "" | "disabled" | "custom" | "unknown" | "old" | "unstored" | "shellenv" | "gateway" | "unsupported",
 * }} CodexKeyExportPlan
 */

const GATEWAY_PROBE_TIMEOUT_MS = 5_000;
// Generous for a cold Node start, well under Codex's own wait.
const KEY_EXPORT_RUN_TIMEOUT_MS = 10_000;
// A key is well under 1 KiB; anything longer is not one.
const KEY_EXPORT_MAX_OUTPUT_BYTES = 16 * 1024;
// Key store settings only a shell sets. Codex started from the Dock, a
// launcher or the ChatGPT app runs the export without them, so the check
// does too.
// That includes where the encrypted file store lives (XDG_*) and the
// keyring library's own backend selector.
const SHELL_ONLY_KEY_STORE_ENV = Object.freeze([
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

/**
 * @typedef {"accepted" | "rejected" | "unknown"} GatewayKeyExportStatus
 */

/** @param {string} baseUrl @param {Record<string, string>} headers @param {typeof fetch} fetchFn @param {number} timeoutMs */
async function probeModels(baseUrl, headers, fetchFn, timeoutMs) {
  const response = await fetchFn(`${baseUrl.replace(/\/+$/, "")}/models`, {
    headers,
    // The key rides in a custom header, which fetch would carry to a
    // redirect's target: never follow one (a 3xx reads as "unknown").
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs),
  });
  try {
    await response.body?.cancel?.();
  } catch {
    // The answer is the status; the body is never read.
  }
  return response;
}

const isAuthRejection = (status) => status === 401 || status === 403;

/**
 * How the Fireworks gateway at `baseUrl` (the provider's base_url, e.g.
 * https://api.fireworks.ai/inference/v1) treats the key sent the way Codex
 * sends an exported one: `x-fireworks-api-key: Bearer <key>`.
 * - "accepted": a 2xx.
 * - "rejected": a 401/403 for that form while the bare key is accepted, so
 *   the gateway (not the key) is what refuses it: a gateway that reads the
 *   header verbatim answers this way.
 * - "unknown": anything else (offline, timeout, 5xx, a key the gateway
 *   refuses in any form). Callers must not act on it.
 * The key is sent only to a Fireworks inference URL (global or regional):
 * any other `baseUrl`, such as one an edited config names, answers "unknown"
 * without a request.
 * Never rejects. Under NEXUS_TEST=1 it makes no request:
 * NEXUS_TEST_CODEX_GATEWAY_KEY_EXPORT "1" is accepted, "0" rejected, else unknown.
 * @param {{ baseUrl: string, key: string, env?: NodeJS.ProcessEnv, fetchFn?: typeof fetch, timeoutMs?: number }} options
 * @returns {Promise<GatewayKeyExportStatus>}
 */
export async function gatewayKeyExportStatus({
  baseUrl,
  key,
  env = process.env,
  fetchFn = fetch,
  timeoutMs = GATEWAY_PROBE_TIMEOUT_MS,
}) {
  if (env.NEXUS_TEST === "1") {
    const answer = env.NEXUS_TEST_CODEX_GATEWAY_KEY_EXPORT;
    return answer === "1" ? "accepted" : answer === "0" ? "rejected" : "unknown";
  }
  if (typeof baseUrl !== "string" || !key) return "unknown";
  if (!isFireworksInferenceUrl(baseUrl.replace(/\/+$/, ""), FIREWORKS_OPENAI_BASE_URL)) return "unknown";
  try {
    const exported = await probeModels(baseUrl, { [CODEX_KEY_EXPORT_HEADER]: `Bearer ${key}` }, fetchFn, timeoutMs);
    if (exported.ok === true) return "accepted";
    if (!isAuthRejection(exported.status)) return "unknown";
    const bare = await probeModels(baseUrl, { [CODEX_KEY_EXPORT_HEADER]: key }, fetchFn, timeoutMs);
    return bare.ok === true ? "rejected" : "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * Run the key export command exactly as Codex will: no shell, no TTY (stdin
 * ignored), bounded time and output. Resolves its trimmed stdout, or "" on any
 * failure (non-zero exit, timeout, too much output, spawn error). stdout holds
 * the key: it is returned to the caller only, never logged. Never rejects.
 * @param {import("./key-export.mjs").CodexKeyExport} keyExport
 * @param {{ env?: NodeJS.ProcessEnv, timeoutMs?: number, maxBytes?: number }} [options]
 * @returns {Promise<string>}
 */
export function runCodexKeyExport(keyExport, {
  env = process.env,
  timeoutMs = KEY_EXPORT_RUN_TIMEOUT_MS,
  maxBytes = KEY_EXPORT_MAX_OUTPUT_BYTES,
} = {}) {
  return new Promise((resolve) => {
    let settled = false;
    let timer;
    let child;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    try {
      child = spawn(keyExport.command, keyExport.args, {
        env,
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
      });
    } catch {
      finish("");
      return;
    }
    const chunks = [];
    let bytes = 0;
    const stop = () => {
      try {
        child.kill();
      } catch {
        // Already gone.
      }
      finish("");
    };
    timer = setTimeout(stop, timeoutMs);
    child.stdout.on("data", (chunk) => {
      bytes += chunk.length;
      if (bytes > maxBytes) {
        stop();
        return;
      }
      chunks.push(chunk);
    });
    child.stdout.on("error", stop);
    child.on("error", () => finish(""));
    child.on("close", (code) => {
      finish(code === 0 ? Buffer.concat(chunks).toString("utf8").trim() : "");
    });
  });
}

/**
 * The installed Codex versions that read config.toml, and which are
 * installed (an installed Codex whose version can't be read has ""). Never
 * rejects; under NEXUS_TEST=1 the command's version comes from
 * NEXUS_TEST_CODEX_VERSION and no desktop app is looked up. `otherApps` holds
 * the versions of the other desktop apps that share the config (the
 * standalone Codex app, Store and AppImage installs), "" for each whose
 * version can't be read.
 * @param {string} home
 * @param {{ env?: NodeJS.ProcessEnv, cliVersion?: typeof installedCodexVersion, cliCommand?: (home: string) => Promise<string>, appCommand?: typeof chatgptAppCodexCommand, otherApps?: typeof otherCodexDesktopApps, binaryVersion?: typeof codexBinaryVersion }} [deps]
 */
export async function installedCodexVersions(home, {
  env = process.env,
  cliVersion = installedCodexVersion,
  cliCommand = (dir) => resolveHarnessCommandAsync("codex", dir),
  appCommand = chatgptAppCodexCommand,
  otherApps = otherCodexDesktopApps,
  binaryVersion = codexBinaryVersion,
} = {}) {
  let cli = "";
  try {
    cli = await cliVersion({ env, home });
  } catch {
    cli = "";
  }
  let cliInstalled = Boolean(cli);
  if (!cliInstalled && env.NEXUS_TEST !== "1") {
    try {
      cliInstalled = Boolean(await cliCommand(home));
    } catch {
      cliInstalled = false;
    }
  }
  let appBin = "";
  try {
    appBin = env.NEXUS_TEST === "1" ? "" : appCommand(home);
  } catch {
    appBin = "";
  }
  const app = appBin ? await binaryVersion(appBin) : "";
  let otherBins = [];
  try {
    otherBins = env.NEXUS_TEST === "1" ? [] : otherApps(home);
  } catch {
    otherBins = [];
  }
  const others = await Promise.all(otherBins.map(async (bin) => (bin ? binaryVersion(bin) : "")));
  return { cli, cliInstalled, app, appInstalled: Boolean(appBin), otherApps: others };
}

/**
 * Plan keyless auth for `codex on`. The key export is used only when every
 * installed Codex supports it, the exact command Codex will run (run here the
 * same way: separate process, no TTY) prints the key `on` is configuring (so a
 * key that only came from a flag, or a key store that only answers at a
 * terminal, such as a macOS keychain item an older Nexus wrote, keeps today's
 * config), and the gateway at `baseUrl` accepts an exported key (checked last:
 * the only network call). Anything else keeps the key in config.toml, as
 * before. A config that already uses the export (`keyless`) keeps it unless
 * the gateway definitely refuses it: an offline or slow `on` must not put the
 * key back into config.toml. The export is checked without shell-only key
 * store settings, and only the default config goes keyless (`defaultConfig`):
 * an upgrade re-points the export command there only. Never rejects.
 * @param {{ home: string, effectiveKey: string, baseUrl: string, keyless?: boolean, defaultConfig?: boolean, env?: NodeJS.ProcessEnv, versions?: typeof installedCodexVersions, runExport?: typeof runCodexKeyExport, argv?: typeof keyExportArgv, gatewayStatus?: typeof gatewayKeyExportStatus }} options
 * @returns {Promise<CodexKeyExportPlan>}
 */
export async function planCodexKeyExport({
  home,
  effectiveKey,
  baseUrl,
  keyless = false,
  defaultConfig = true,
  env = process.env,
  versions = installedCodexVersions,
  runExport = runCodexKeyExport,
  argv = keyExportArgv,
  gatewayStatus = gatewayKeyExportStatus,
}) {
  if (env[CODEX_KEY_EXPORT_ENV] === "0") return { keyExport: null, blocker: "disabled" };
  if (!defaultConfig) return { keyExport: null, blocker: "custom" };
  const blocker = codexKeyExportBlocker({ ...(await versions(home, { env })), env });
  if (blocker) return { keyExport: null, blocker };
  const wanted = typeof effectiveKey === "string" ? effectiveKey.trim() : "";
  if (!home || !wanted) return { keyExport: null, blocker: "unstored" };
  let keyExport;
  try {
    keyExport = argv(home);
  } catch {
    return { keyExport: null, blocker: "unstored" };
  }
  if (!isNexusCodexKeyExportArgv(keyExport)) {
    return { keyExport: null, blocker: "unsupported" };
  }
  const exported = async (runEnv) => {
    try {
      return (await runExport(keyExport, { env: runEnv })) || "";
    } catch {
      return "";
    }
  };
  const launchEnv = withoutShellKeyStoreEnv(env);
  const stored = await exported(launchEnv);
  if (stored !== wanted) {
    const shellOnly = SHELL_ONLY_KEY_STORE_ENV.some((name) => env[name] !== undefined)
      && (await exported(env)) === wanted;
    return { keyExport: null, blocker: shellOnly ? "shellenv" : "unstored" };
  }
  let status = "unknown";
  try {
    status = await gatewayStatus({ baseUrl, key: stored, env });
  } catch {
    status = "unknown";
  }
  const accepted = status === "accepted" || (keyless && status === "unknown");
  return accepted ? { keyExport, blocker: "" } : { keyExport: null, blocker: "gateway" };
}
