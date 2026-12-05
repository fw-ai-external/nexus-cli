/**
 * A command a harness runs without a shell (Codex's credential export) that
 * keeps working after the Node it was set up with goes away. Version managers
 * (nvm, fnm, Volta, asdf, mise) install each Node under a versioned path, and
 * removing that version would otherwise break every session until `on` runs
 * again. The command is `/bin/sh -c <NODE_FINDER_SCRIPT> <node> <args…>`: it
 * execs the recorded Node when it is still there (one extra `sh` exec), and
 * only otherwise looks for another Node new enough to run Nexus. The script
 * is fixed text; every path and argument arrives as a positional parameter,
 * and nothing but the chosen Node writes to stdout (the caller reads a secret
 * from it).
 *
 * Pure leaf: Node built-ins only.
 */
import { accessSync, constants, readdirSync } from "node:fs";
import path from "node:path";
import process from "node:process";

/** Oldest Node major Nexus runs on (package.json engines). */
export const NODE_FINDER_MIN_MAJOR = 22;

/** First line of the script; what marks a `sh -c` command as Nexus's. */
export const NODE_FINDER_MARKER = "# nexus: run with this Node";

export const NODE_FINDER_SHELL = "/bin/sh";

/**
 * Fallbacks after the recorded Node, in order: each PATH entry, then where
 * version managers and package managers put it. `$HOME` is the harness's own.
 */
const FALLBACKS = [
  "\"${NVM_DIR:-$HOME/.nvm}\"/versions/node/*/bin/node",
  "\"$HOME/.volta/bin/node\"",
  "\"$HOME/.local/share/fnm/aliases/default/bin/node\"",
  "\"$HOME/Library/Application Support/fnm/aliases/default/bin/node\"",
  "\"$HOME/.local/share/mise/shims/node\"",
  "\"$HOME/.asdf/shims/node\"",
  "/opt/homebrew/bin/node",
  "/usr/local/bin/node",
  "/usr/bin/node",
];

export const NODE_FINDER_SCRIPT = [
  `${NODE_FINDER_MARKER}, or the first Node ${NODE_FINDER_MIN_MAJOR}+ found below when it is gone.`,
  "[ -x \"$0\" ] && exec \"$0\" \"$@\"",
  `ok() { [ -x "$1" ] && "$1" -e 'process.exit(+process.versions.node.split(".")[0] < ${NODE_FINDER_MIN_MAJOR} ? 1 : 0)' >/dev/null 2>&1; }`,
  "IFS=:; set -f",
  "for d in $PATH; do [ -n \"$d\" ] && ok \"$d/node\" && exec \"$d/node\" \"$@\"; done",
  "unset IFS; set +f",
  `for n in ${FALLBACKS.join(" ")}; do ok "$n" && exec "$n" "$@"; done`,
  `echo "nexus: no Node.js ${NODE_FINDER_MIN_MAJOR}+ found; install Node, then rerun the nexus on command" >&2`,
  "exit 127",
].join("\n");

/**
 * `{ command, args }` that runs `node args…` through the finder; on Windows,
 * where there is no `/bin/sh` and Node installs keep a fixed path, `node`
 * itself.
 * @param {string} node absolute Node binary
 * @param {string[]} args
 * @param {{ platform?: NodeJS.Platform }} [options]
 */
export function nodeFinderArgv(node, args, { platform = process.platform } = {}) {
  if (platform === "win32") return { command: node, args: [...args] };
  return { command: NODE_FINDER_SHELL, args: ["-c", NODE_FINDER_SCRIPT, node, ...args] };
}

/** The last segment of a path written on any platform. */
const baseName = (file) => String(file).split(/[\\/]/).pop() ?? "";

/**
 * The Node and its arguments when `{ command, args }` is a finder command
 * Nexus wrote (any version of the script), else null.
 * @param {string} command
 * @param {string[]} args
 * @returns {{ node: string, args: string[] } | null}
 */
export function parseNodeFinderArgv(command, args) {
  if (baseName(command) !== "sh" || !Array.isArray(args) || args.length < 3) return null;
  if (args[0] !== "-c" || typeof args[1] !== "string" || !args[1].startsWith(NODE_FINDER_MARKER)) return null;
  if (typeof args[2] !== "string" || !args[2]) return null;
  return { node: args[2], args: args.slice(3) };
}

/** @param {string} file */
function executable(file) {
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether the finder would find any Node to run, judged by file checks only
 * (no Node is started, so the version gate isn't applied). For status lines.
 * @param {string} node the recorded Node
 * @param {{ env?: NodeJS.ProcessEnv, isExecutable?: (file: string) => boolean, listDir?: (dir: string) => string[] }} [options]
 */
export function nodeFinderHasNode(node, {
  env = process.env,
  isExecutable = executable,
  listDir = (dir) => readdirSync(dir),
} = {}) {
  if (node && isExecutable(node)) return true;
  const home = env.HOME ?? "";
  const candidates = [];
  for (const dir of String(env.PATH ?? "").split(path.delimiter)) {
    if (dir) candidates.push(path.join(dir, "node"));
  }
  const nvmDir = env.NVM_DIR || (home ? path.join(home, ".nvm") : "");
  if (nvmDir) {
    try {
      for (const version of listDir(path.join(nvmDir, "versions/node"))) {
        candidates.push(path.join(nvmDir, "versions/node", version, "bin/node"));
      }
    } catch {
      /* no nvm */
    }
  }
  if (home) {
    candidates.push(
      path.join(home, ".volta/bin/node"),
      path.join(home, ".local/share/fnm/aliases/default/bin/node"),
      path.join(home, "Library/Application Support/fnm/aliases/default/bin/node"),
      path.join(home, ".local/share/mise/shims/node"),
      path.join(home, ".asdf/shims/node"),
    );
  }
  candidates.push("/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node");
  return candidates.some((file) => isExecutable(file));
}
