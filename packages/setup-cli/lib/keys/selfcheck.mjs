import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { resolveCliPath } from "../cli/path.mjs";
import { LAUNCHER_ENTRY_SOURCE } from "../system/launchers.mjs";
import { safeCommand } from "../system/win-command.mjs";
import { warn as uiWarn } from "../ui.mjs";

/**
 * Best-effort self-check that the shell env hook will be able to load the
 * Fireworks API key at shell startup. It spawns `nexus key export` the
 * same way the hook does, but with `FIREWORKS_API_KEY` stripped from the child
 * environment so it exercises the secret-store (keychain / encrypted file) path
 * rather than a pre-existing env var.
 *
 * Non-fatal: returns a result object so callers can warn without aborting `on`.
 *
 * @param {string} home
 * @param {{ expectedKey?: string, timeoutMs?: number, platform?: string }} [options]
 *   `platform` lets specs on any OS take the Windows path.
 * @returns {Promise<{ ok: boolean, reason?: string }>}
 */
export async function verifyKeyExportWorks(home, options = {}) {
  const platform = options.platform ?? process.platform;
  const resolved = resolveCliPath(home);
  // On Windows the ~/.local/bin/nexus launcher is a bash script: the shell hook
  // runs it from Git Bash, but Node cannot spawn it (ENOENT). Run the Node
  // entry point that launcher execs instead, so a launcher left pointing at a
  // removed install still fails the check.
  let cliPath = resolved;
  if (platform === "win32" && !resolved.endsWith(".mjs")) {
    // With no ~/.local/bin/nexus there is no launcher for the hook to break;
    // check this install's own entry point.
    const launcherExists = Boolean(home) && existsSync(path.join(home, ".local", "bin", "nexus"));
    if (launcherExists) {
      const targets = windowsLauncherTargets(resolved);
      const problem = windowsLauncherProblem(resolved, targets);
      if (problem) {
        return { ok: false, reason: problem };
      }
      cliPath = targets.entry;
    } else {
      cliPath = fileURLToPath(new URL("../../bin/nexus.mjs", import.meta.url));
    }
  }
  const timeoutMs = options.timeoutMs ?? 8000;

  /** @type {Record<string, string>} */
  const childEnv = { ...process.env };
  // Strip the env var so we test the secret-store path, not a pre-set env.
  delete childEnv.FIREWORKS_API_KEY;
  if (home) {
    childEnv.HOME = home;
  }

  return new Promise((resolve) => {
    /** @type {string[]} */
    const args = cliPath.endsWith(".mjs")
      ? [cliPath, "key", "export"]
      : ["key", "export"];
    const child = cliPath.endsWith(".mjs")
      ? spawn(process.execPath, args, { env: childEnv, stdio: ["ignore", "pipe", "pipe"] })
      : spawn(cliPath, args, { env: childEnv, stdio: ["ignore", "pipe", "pipe"] });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill("SIGKILL"); } catch { /* ignore */ }
    }, timeoutMs);

    child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });

    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ ok: false, reason: `could not run \`${cliPath} key export\`: ${error.message}` });
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) {
        resolve({ ok: false, reason: `\`${cliPath} key export\` timed out after ${timeoutMs}ms` });
        return;
      }
      const key = stdout.trim();
      if (code !== 0) {
        const detail = stderr.trim() ? ` (${stderr.trim()})` : "";
        resolve({ ok: false, reason: `\`${cliPath} key export\` exited with code ${code}${detail}` });
        return;
      }
      if (!key) {
        resolve({ ok: false, reason: `\`${cliPath} key export\` returned an empty key` });
        return;
      }
      if (options.expectedKey && key !== options.expectedKey.trim()) {
        resolve({ ok: false, reason: `\`${cliPath} key export\` returned a different key than expected` });
        return;
      }
      resolve({ ok: true });
    });
  });
}

/**
 * Print a user-facing warning when the env-hook self-check fails. Never throws.
 *
 * @param {string} harnessId
 * @param {string} reason
 */
export function printKeySelfCheckWarning(harnessId, reason) {
  console.warn(uiWarn(
    `${harnessId} reads FIREWORKS_API_KEY from the environment via a shell hook, `
      + `but the key could not be loaded the way the hook loads it. ${reason}. `
      + `Run \`nexus status\` to verify your key is stored, and make sure `
      + `~/.local/bin/nexus runs in a fresh shell (it uses the Node path baked at install time).`,
  ));
}

/** A Git Bash path as a Windows one (`/c/x` → `C:\x`), or "" when it names no drive. */
function windowsPathFromBash(value) {
  const converted = value
    .replace(/^\/([a-z])\//i, (_, drive) => `${drive.toUpperCase()}:/`)
    .replaceAll("/", "\\");
  // Only a drive-letter path names the same file outside Git Bash.
  return /^[a-z]:\\/i.test(converted) ? converted : "";
}

const LAUNCHER_ENTRY = new RegExp(`"([^"\\n]*${LAUNCHER_ENTRY_SOURCE})"`, "g");
// install.sh bakes the install-time Node in as `NEXUS_NODE_BIN`'s default.
const LAUNCHER_NODE = /NODE_BIN="\$\{NEXUS_NODE_BIN:-([^}"\n]*)\}"/;

/**
 * What a bash launcher runs, as Windows paths: the Node entry point it execs
 * and the Node baked in at install time, each "" when `launcher` can't be read
 * or names none on a drive. Every launcher the installer wrote ends in
 * `exec "$NODE_BIN" … "<install>/packages/setup-cli/bin/nexus.mjs"`; under
 * Git Bash those paths may be MSYS-style (`/c/Users/…`).
 * @param {string} launcher
 * @returns {{ entry: string, node: string }}
 */
export function windowsLauncherTargets(launcher) {
  let text;
  try {
    text = readFileSync(launcher, "utf8");
  } catch {
    return { entry: "", node: "" };
  }
  const entry = [...text.matchAll(LAUNCHER_ENTRY)].at(-1)?.[1] ?? "";
  const node = LAUNCHER_NODE.exec(text)?.[1] ?? "";
  return { entry: windowsPathFromBash(entry), node: windowsPathFromBash(node) };
}

/**
 * Why the shell hook would fail to run `launcher`, an existing
 * ~/.local/bin/nexus, or "". It must name a Nexus entry point on a drive
 * (else it is unreadable or another program's), and that entry must exist.
 * The baked Node may be gone (a Node upgrade moved it) as long as the
 * launcher's fallback can still find `node` on PATH, or NEXUS_NODE_BIN
 * overrides it.
 * @param {string} launcher
 * @param {{ entry: string, node: string }} targets
 * @param {{ exists?: (file: string) => boolean, nodeOnPath?: () => boolean, env?: NodeJS.ProcessEnv }} [options]
 */
export function windowsLauncherProblem(launcher, { entry, node }, {
  env = process.env,
  exists = existsSync,
  nodeOnPath = () => Boolean(safeCommand("node", { platform: "win32", env, isFile: exists })),
} = {}) {
  if (!entry) {
    return `\`${launcher}\` can't be read or doesn't run Nexus, so the shell hook can't load the key; re-run the Nexus CLI installer`;
  }
  if (!exists(entry)) {
    return `\`${launcher}\` runs ${entry}, which does not exist; re-run the Nexus CLI installer`;
  }
  const nodeGone = node && !exists(node) && !exists(`${node}.exe`);
  if (nodeGone && !env.NEXUS_NODE_BIN && !nodeOnPath()) {
    return `\`${launcher}\` runs Node from ${node}, which does not exist, and no \`node\` is on PATH; re-run the Nexus CLI installer`;
  }
  return "";
}
