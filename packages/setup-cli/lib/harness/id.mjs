/** @typedef {"" | "claude" | "claude-desktop" | "opencode" | "codex" | "pi" | "omp" | "cursor" | "vscode" | "copilot-app" | "copilot-cli" | "deepseek" | "hermes" | "factory"} HarnessArg */

export const HARNESS = Object.freeze({
  CLAUDE: "claude",
  // The Claude Desktop app: routes its native api.anthropic.com inference
  // through a local Fireworks proxy while leaving claude.ai connectors native.
  CLAUDE_DESKTOP: "claude-desktop",
  OPENCODE: "opencode",
  CODEX: "codex",
  PI: "pi",
  OMP: "omp",
  CURSOR: "cursor",
  VSCODE: "vscode",
  // GitHub ships two products both branded "GitHub Copilot", with no shared
  // config: the desktop app keeps BYOK providers in ~/.copilot/data.db, the
  // CLI in ~/.copilot/providers.json. Neither reads the other's. They are
  // named explicitly because a bare `copilot` is genuinely ambiguous — it is
  // also the CLI's own binary name.
  COPILOT_APP: "copilot-app",
  COPILOT_CLI: "copilot-cli",
  DEEPSEEK: "deepseek",
  HERMES: "hermes",
  // Factory Droid (the `droid` CLI and the Factory desktop app).
  FACTORY: "factory",
});

export const HARNESSES = Object.freeze(Object.values(HARNESS));

/**
 * Harness name aliases → canonical harness id. The ChatGPT app shares
 * ~/.codex/config.toml + the fireworks-model-catalog.json with the Codex CLI, so
 * `chatgpt` is not a separate harness — it routes to `codex`. Likewise Grok
 * Build is Cursor's new name and keeps Cursor's state.vscdb, so `grok` routes
 * to `cursor`. Kept here, next to the canonical harness names, so the parser
 * and help text share one source of truth.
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
  { command: "omp", name: "Oh My Pi (omp)" },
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
 * Resolve a harness alias to its canonical harness id (or return the input
 * unchanged if it is not an alias).
 * @param {string} token
 * @returns {string}
 */
export function resolveHarnessAlias(token) {
  return HARNESS_ALIASES[token] ?? token;
}

/** Codex, OpenCode, Pi, omp, DeepSeek Harness, Hermes Agent, and Factory Droid — file-based configs (literal or legacy env ref). */
export const FILE_CONFIG_HARNESS_IDS = Object.freeze([
  HARNESS.CODEX,
  HARNESS.OPENCODE,
  HARNESS.PI,
  HARNESS.OMP,
  HARNESS.DEEPSEEK,
  HARNESS.HERMES,
  HARNESS.FACTORY,
]);

export const FILE_CONFIG_HARNESS_SET = new Set(FILE_CONFIG_HARNESS_IDS);

/**
 * Harnesses whose `on` can route through Microsoft Foundry (`--azure` or a
 * configured azure provider) — the adapters declaring an `azure` profile
 * (OpenCode, Pi, Cursor, VS Code). Codex is excluded: it rejects Azure mode
 * itself. Lives beside the ids so parse-time checks stay free of adapter
 * imports; a test asserts parity with each profile's `azure`.
 */
const AZURE_ON_HARNESS_IDS = Object.freeze([
  HARNESS.CURSOR,
  HARNESS.OPENCODE,
  HARNESS.PI,
  HARNESS.VSCODE,
]);

export const AZURE_ON_HARNESS_SET = new Set(AZURE_ON_HARNESS_IDS);

/**
 * `copilot` names two different products, so it is never guessed at — the
 * error says which is which instead of silently picking one.
 */
export const AMBIGUOUS_COPILOT_MESSAGE =
  "`copilot` is ambiguous — GitHub ships two products:\n"
  + "  nexus copilot-app    GitHub Copilot desktop app\n"
  + "  nexus copilot-cli    GitHub Copilot CLI (the `copilot` command)";
