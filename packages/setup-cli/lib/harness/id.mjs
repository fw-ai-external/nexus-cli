/** @typedef {"" | "claude" | "claude-desktop" | "opencode" | "codex" | "pi" | "pi-roam" | "cursor" | "vscode" | "copilot-app" | "copilot-cli" | "deepseek" | "hermes" | "factory"} HarnessArg */

export const HARNESS = Object.freeze({
  CLAUDE: "claude",
  CLAUDE_DESKTOP: "claude-desktop",
  OPENCODE: "opencode",
  CODEX: "codex",
  PI: "pi",
  // Pi Roam, Earendil's desktop app: its own server and models.json, apart from the `pi` CLI's.
  PI_ROAM: "pi-roam",
  CURSOR: "cursor",
  VSCODE: "vscode",
  // GitHub ships two products both branded "GitHub Copilot", with no shared
  // config. A bare `copilot` is ambiguous: it is also the CLI's binary name.
  COPILOT_APP: "copilot-app",
  COPILOT_CLI: "copilot-cli",
  DEEPSEEK: "deepseek",
  HERMES: "hermes",
  FACTORY: "factory",
});

export const HARNESSES = Object.freeze(Object.values(HARNESS));

/**
 * The ChatGPT app shares ~/.codex/config.toml and the
 * fireworks-model-catalog.json with the Codex CLI, so `chatgpt` routes to
 * `codex`. Grok Build keeps Cursor's state.vscdb, so `grok` routes to
 * `cursor`.
 */
export const HARNESS_ALIASES = Object.freeze({
  chatgpt: HARNESS.CODEX,
  grok: HARNESS.CURSOR,
  // Factory's CLI is `droid`, so `nexus droid` works too.
  droid: HARNESS.FACTORY,
});

/**
 * Every command that connects a harness, in help order. `featured` rows are the
 * ones `login` suggests next; `nexus status` lists them all.
 * @type {ReadonlyArray<Readonly<{ command: string, name: string, featured?: boolean }>>}
 */
export const HARNESS_COMMANDS = Object.freeze([
  { command: "claude", name: "Claude Code", featured: true },
  { command: "opencode", name: "OpenCode", featured: true },
  { command: "codex", name: "Codex CLI", featured: true },
  { command: "chatgpt", name: "ChatGPT desktop app", featured: true },
  { command: "claude-desktop", name: "Claude Desktop (Limited)", featured: true },
  { command: "pi", name: "Pi" },
  { command: "pi-roam", name: "Pi Roam" },
  // One row: `nexus grok` is an alias, but Cursor and Grok Build share one
  // install footprint, so a second row couldn't report install state apart.
  { command: "cursor", name: "Cursor IDE / Grok Build" },
  { command: "vscode", name: "VS Code Chat" },
  { command: "copilot-app", name: "GitHub Copilot desktop app" },
  { command: "copilot-cli", name: "GitHub Copilot CLI" },
  { command: "deepseek", name: "DeepSeek Harness (dsh)" },
  { command: "hermes", name: "Hermes Agent" },
  { command: "factory", name: "Factory Droid" },
].map(Object.freeze));

/**
 * @param {string} token
 * @returns {string}
 */
export function resolveHarnessAlias(token) {
  return HARNESS_ALIASES[token] ?? token;
}

/** File-based configs (literal or legacy env ref). */
export const FILE_CONFIG_HARNESS_IDS = Object.freeze([
  HARNESS.CODEX,
  HARNESS.OPENCODE,
  HARNESS.PI,
  HARNESS.PI_ROAM,
  HARNESS.DEEPSEEK,
  HARNESS.HERMES,
  HARNESS.FACTORY,
]);

export const FILE_CONFIG_HARNESS_SET = new Set(FILE_CONFIG_HARNESS_IDS);

/**
 * The adapters declaring an `azure` profile. Codex is excluded: it rejects
 * Azure mode itself. Lives beside the ids so parse-time checks stay free of adapter
 * imports; a test asserts parity with each profile's `azure`.
 */
const AZURE_ON_HARNESS_IDS = Object.freeze([
  HARNESS.CURSOR,
  HARNESS.OPENCODE,
  HARNESS.PI,
  HARNESS.VSCODE,
]);

export const AZURE_ON_HARNESS_SET = new Set(AZURE_ON_HARNESS_IDS);

export const AMBIGUOUS_COPILOT_MESSAGE =
  "`copilot` is ambiguous — GitHub ships two products:\n"
  + "  nexus copilot-app    GitHub Copilot desktop app\n"
  + "  nexus copilot-cli    GitHub Copilot CLI (the `copilot` command)";
