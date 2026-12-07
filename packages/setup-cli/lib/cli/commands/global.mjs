import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync } from "node:fs";
import { readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { randomUUID } from "node:crypto";
import { resolveHomeDirOrEmpty } from "../../system/home-dir.mjs";
import { npmCommand, safeCommand } from "../../system/win-command.mjs";
import { removeUninstallPaths, removeWindowsUninstallEntry } from "../../system/windows-uninstall.mjs";
import { readWindowsInstallRecord, removeUserPathEntry } from "../../system/windows-path-env.mjs";
import { removePowerShellHook } from "../../io/powershell-profile.mjs";
import { assertWindowsUninstallSafe } from "../../system/windows-uninstall-processes.mjs";
import {
  DEFAULT_DATA_DIR,
} from "../../harnesses/claude/core.mjs";
import {
  OPENCODE_DATA_RELATIVE_DIR,
} from "../../harnesses/opencode/core.mjs";
import {
  CODEX_CATALOG_RELATIVE_PATH,
  CODEX_DATA_RELATIVE_DIR,
  codexConfigPath,
  codexDataDir,
  snapshotReferencesFireworksCatalog,
} from "../../harnesses/codex/core.mjs";
import { removeCodexRateHookWithBestBackup, removeCustomCodexRateHooks } from "../../harnesses/codex/rate-hook.mjs";
import {
  DEEPSEEK_DATA_RELATIVE_DIR,
} from "../../harnesses/deepseek/constants.mjs";
import { HERMES_DATA_RELATIVE_DIR } from "../../harnesses/hermes/constants.mjs";
import {
  PI_DATA_RELATIVE_DIR,
} from "../../harnesses/pi/core.mjs";
import {
  CURSOR_DATA_RELATIVE_DIR,
  CURSOR_FIREWORKS_ONLY_NOTE,
  cursorFireworksOnlyNote,
} from "../../harnesses/cursor/core.mjs";
import {
  VSCODE_DATA_RELATIVE_DIR,
} from "../../harnesses/vscode/core.mjs";
import {
  LIMITED_NOTE as CLAUDE_DESKTOP_LIMITED_NOTE,
  WORKSPACE_NOTES as CLAUDE_DESKTOP_WORKSPACE_NOTES,
} from "../../harnesses/claude-desktop/core.mjs";
import { COPILOT_DATA_RELATIVE_DIR as COPILOT_APP_DATA_RELATIVE_DIR } from "../../harnesses/copilot-app/core.mjs";
import { COPILOT_CLI_DATA_RELATIVE_DIR } from "../../harnesses/copilot-cli/config.mjs";
import { globalConfigPath } from "../../config/global-config.mjs";
import { getHarness, listHarnessIdsToRestore } from "../../harness/registry.mjs";
import { HARNESS, HARNESS_COMMANDS } from "../../harness/id.mjs";
import { runConfigureCommand } from "./configure.mjs";
import { runAutoCommand } from "./auto.mjs";
import { runHarnessesCommand } from "./harnesses.mjs";
import { runGlobalModelListCommand } from "./model.mjs";
import { compareVersions, printReleaseNotesAfterUpgrade } from "../../system/release-notes.mjs";
import { cliVersionInfo, readLocalVersion } from "../../system/version.mjs";
import { removeShellEnvHook } from "../../io/shell-env-hook.mjs";
import { runClaudeUpgradePreflight } from "../../system/upgrade.mjs";
import { finalizeInstallOrUpgrade } from "../../system/finalize-install.mjs";
import { runUpgradeFinalize } from "../../system/upgrade-finalize.mjs";
import { downloadCliTarball, fetchLatestVersion, fetchPinnedRelease, isReleaseVersion } from "../../system/tarball-update.mjs";
import { runtimeDepsInstalled } from "../../system/ensure-cli-deps.mjs";
import { COMMAND, ensureLauncher, ownedLaunchers } from "../../system/launchers.mjs";
import {
  DATA_DIRNAME,
  hasForeignDataDir,
  LEGACY_ASIDE_DIRNAME,
  NEXUS_STRONG_FILENAMES,
  setAsideDirs,
  LEGACY_DATA_DIRNAME,
} from "../../system/data-dir.mjs";
import { deleteSecret } from "../../keys/secret-store.mjs";
import { demoHelpText } from "../../demo/help.mjs";
import { info, printBanner, success } from "../../ui/index.mjs";
import { colorizeHelp } from "../../ui.mjs";
import { accent, check as checkGlyph, red, symbols } from "../../ui/style.mjs";

/**
 * Per-harness Nexus data dir (`~/.nexus/<id>`), holding the
 * snapshot/backup `off` needs to restore. Deleting a harness's dir only after
 * its `off` succeeds keeps restore recoverable if a later step fails.
 * @type {Record<string, string>}
 */
const HARNESS_DATA_DIR = {
  [HARNESS.CLAUDE]: DEFAULT_DATA_DIR,
  [HARNESS.OPENCODE]: OPENCODE_DATA_RELATIVE_DIR,
  [HARNESS.CODEX]: CODEX_DATA_RELATIVE_DIR,
  [HARNESS.PI]: PI_DATA_RELATIVE_DIR,
  [HARNESS.DEEPSEEK]: DEEPSEEK_DATA_RELATIVE_DIR,
  [HARNESS.HERMES]: HERMES_DATA_RELATIVE_DIR,
  [HARNESS.CURSOR]: CURSOR_DATA_RELATIVE_DIR,
  [HARNESS.VSCODE]: VSCODE_DATA_RELATIVE_DIR,
  [HARNESS.COPILOT_APP]: COPILOT_APP_DATA_RELATIVE_DIR,
  [HARNESS.COPILOT_CLI]: COPILOT_CLI_DATA_RELATIVE_DIR,
};

const CLI_NAME = COMMAND;

function helpLines(...lines) {
  return lines.join("\n").replace(/\n{3,}/g, "\n\n");
}

function cmdBlock(title, entries) {
  const width = Math.max(14, ...entries.map(([name]) => name.length + 2));
  const body = entries.map(([name, desc]) => `  ${name.padEnd(width)}${desc}`).join("\n");
  return `${title}:\n${body}`;
}

function optBlock(title, entries) {
  const body = entries.map(([flag, desc]) => `  ${flag.padEnd(26)}${desc}`).join("\n");
  return `${title}:\n${body}`;
}

const HARNESS_NAME = Object.fromEntries(HARNESS_COMMANDS.map(({ command, name }) => [command, name]));
const HARNESS_ROWS = Object.entries(HARNESS_NAME);

const OPT_HOME = ["--home <path>", "Override HOME for config resolution."];
const OPT_DATA_DIR = ["--data-dir <path>", "Override backup/state directory."];

const OPT_SKIP_INSTALL_CHECK = ["--skip-install-check", "Turn on even when the harness doesn't look installed."];

/**
 * Options for `<harness> on`. Provider keys for Nexus Auto are not harness
 * options: `nexus auto --anthropic-api-key` / `--openai-api-key` saves them
 * once for every harness that can send them.
 */
function standardOnOpts({ azure = true, modelNote = "" } = {}) {
  const opts = [];
  if (azure) {
    opts.push(
      ["--azure", "Route through Microsoft Foundry endpoint."],
      ["--base-url <url>", "Microsoft Foundry endpoint (with --azure)."],
    );
  }
  opts.push(["--model <id>", `Model to use${modelNote ? ` (${modelNote})` : ""}.`]);
  opts.push(OPT_SKIP_INSTALL_CHECK);
  return opts;
}

function claudeHelp() {
  return helpLines(
    `Usage: ${CLI_NAME} claude [command] [options]`,
    "",
    "Route Claude Code through Fireworks. Bare `nexus claude` runs on.",
    "",
    cmdBlock("Commands", [
      ["on", "Enable Fireworks routing (default)."],
      ["off", "Restore your previous Claude Code settings."],
      ["status", "Show provider, auth, and model mapping."],
      ["usage", "Pick session → live meter (Tab for the agents pane); snapshot with --json / --last-n."],
      ["demo", "Race two models on a prompt (requires claude on)."],
      ["help", "Show this help."],
    ]),
    "",
    optBlock("Options for on", [
      ["--base-url <url>", "Anthropic-compatible gateway URL override."],
      ["--model <id>", "Add a Fireworks model to Claude Code's /model picker (default)."],
      ["--opus <id>", "Pin the Opus tier slot (`native` = Claude default)."],
      ["--sonnet <id>", "Pin the Sonnet tier slot (`native` = Claude default)."],
      ["--haiku <id>", "Pin the Haiku tier slot (`native` = Claude default)."],
      ["--fable <id>", "Pin the Fable tier slot (`native` = Claude default)."],
      ["--subagent <id>", "Pin the subagent model (`native` = Claude default)."],
      ["--non-interactive", "Non-interactive connect (default)."],
      OPT_SKIP_INSTALL_CHECK,
    ]),
    "",
    optBlock("Options for usage", [
      ["--session <id|path>", "Start on one session; Esc still opens the session list."],
      ["--days <N>", "Lookback for the session list, 1-365 (default 3)."],
      ["--last-n <N>", "Snapshot of the latest N parent sessions."],
      ["--plain", "Plain text summary (no interactive TUI styling)."],
      ["-v, --verbose", "Request-level usage rows and rate details."],
    ]),
    "",
    optBlock("Options for status, usage", [
      ["--json", "Machine-readable JSON output."],
    ]),
    "",
    `Run \`${CLI_NAME} help demo\` for demo-specific options.`,
    "",
    optBlock("Options for all commands", [
      OPT_HOME,
      ["--settings-path <path>", "Explicit Claude Code settings file."],
      OPT_DATA_DIR,
    ]),
    "",
    // Padded to the longest name: these are wider than the option column.
    cmdBlock("Environment for on", [
      ["NEXUS_CLAUDE_KEY_HELPER=1", "Keep the Fireworks key out of settings.json: Claude Code gets it from Nexus's key store. Later runs keep it; =0 puts the key back. While Claude Code is signed in to claude.ai the key stays in settings.json."],
      ["NEXUS_CLAUDE_KEY_HELPER=always", "The same, even while signed in to claude.ai: Claude Code then uses API-key auth and turns off claude.ai connectors."],
    ]),
  );
}

function configHarnessHelp(id, label, {
  configPath,
  configPathNote = "",
  codexNote = "",
  displayId = id,
  force = false,
  usage = false,
  extraOnOpts = [],
  envForOn = [],
} = {}) {
  const onOpts = standardOnOpts({
    azure: Boolean(getHarness(id).azure),
    modelNote: id === "deepseek" ? "default: auto" : id === "hermes" ? "default: Nexus Auto" : id === "codex" ? "default: auto; a re-on keeps the current model" : "",
  });
  onOpts.push(...extraOnOpts);
  if (force) {
    onOpts.push(["--force", "Write while the ChatGPT app is running (not recommended)."]);
  }
  const allOpts = [
    OPT_HOME,
    [configPath, configPathNote || "Explicit config file path."],
    OPT_DATA_DIR,
  ].filter((row) => row[0]);

  return helpLines(
    `Usage: ${CLI_NAME} ${displayId} [command] [options]`,
    "",
    `Route ${label} through Fireworks. Bare \`${CLI_NAME} ${displayId}\` runs on.`,
    "",
    codexNote,
    "",
    cmdBlock("Commands", [
      ["on", "Enable Fireworks routing (default)."],
      ["off", "Restore your previous config."],
      ["status", "Show provider, auth, and model."],
      ...(usage ? [["usage", "Pick session → live meter (Tab for the agents pane); snapshot with --json / --last-n."]] : []),
      ["help", "Show this help."],
    ]),
    "",
    optBlock("Options for on", onOpts),
    "",
    ...(usage ? [optBlock("Options for usage", [
      ["--session <id|path>", "One session: thread id prefix or rollout path."],
      ["--days <N>", "Lookback for the session list, 1-365 (default 3)."],
      ["--last-n <N>", "Snapshot of the latest N parent sessions."],
      ["--plain", "Plain text summary (no interactive TUI styling)."],
      ["-v, --verbose", "Request-level usage rows and rate details."],
    ]), ""] : []),
    optBlock(usage ? "Options for status, usage" : "Options for status", [
      ["--json", "Machine-readable JSON output."],
    ]),
    "",
    optBlock("Options for all commands", allOpts),
    ...(envForOn.length > 0 ? ["", cmdBlock("Environment for on", envForOn)] : []),
  );
}

function ideHarnessHelp(id, label, { pathFlag, pathDesc, note, displayId = id }) {
  const onOpts = standardOnOpts({ azure: Boolean(getHarness(id).azure) });
  onOpts.push(["--force", `Write while ${label} is running (not recommended).`]);

  return helpLines(
    `Usage: ${CLI_NAME} ${displayId} [command] [options]`,
    "",
    `Route ${label} through Fireworks. Bare \`${CLI_NAME} ${displayId}\` runs on.`,
    "",
    note,
    "",
    cmdBlock("Commands", [
      ["on", "Enable Fireworks routing (default)."],
      ["off", "Restore your previous settings."],
      ["status", "Show provider, auth, and models."],
      ["help", "Show this help."],
    ]),
    "",
    optBlock("Options for on", onOpts),
    "",
    optBlock("Options for status", [
      ["--json", "Machine-readable JSON output."],
    ]),
    "",
    optBlock("Options for all commands", [
      OPT_HOME,
      [pathFlag, pathDesc],
    ]),
  );
}

export function mainCommandsHelp() {
  return helpLines(
    "Nexus CLI: use Fireworks models in AI coding tools.",
    "",
    cmdBlock("Get started", [
      ["login", "Sign in to Fireworks."],
      ["claude", "Route Claude Code through Fireworks."],
    ]),
    "",
    cmdBlock("Harnesses", HARNESS_ROWS),
    "",
    cmdBlock("Per harness", [
      ["<harness> on", "Enable Fireworks routing (default)."],
      ["<harness> off", "Restore previous settings."],
      ["<harness> status", "Show provider, auth, and models."],
    ]),
    "",
    cmdBlock("Other", [
      ["status", "Sign-in state, key storage, and each harness (on/off, installed)."],
      ["configure", "Provider (Fireworks or Microsoft Foundry)."],
      ["auto", "Customize the auto router: providers, and Anthropic and OpenAI keys."],
      ["update", "Update Nexus CLI."],
      ["help", "Full command reference."],
      ["help <harness>", "All options for one harness."],
    ]),
  );
}

export function printHelp(topic = "") {
  if (topic === "quick") {
    console.log(colorizeHelp(mainCommandsHelp()));
    return;
  }

  const codexHelpOpts = {
    configPath: "--config-path <path>",
    configPathNote: "Explicit ~/.codex/config.toml path.",
    codexNote: "The Codex CLI and the ChatGPT desktop app share ~/.codex/config.toml, so "
      + "`nexus codex` and `nexus chatgpt` switch both.\n"
      + "GPT turns are paid by Codex's own sign-in (your ChatGPT plan, or an OpenAI key from "
      + "`codex login --with-api-key`), else by an OpenAI Provider Key on your Fireworks account.",
    force: true,
    usage: true,
    extraOnOpts: [
      ["--experimental-rate", "Install the experimental Codex rating hook (~/.codex/hooks.json; Codex prompts once to trust it)."],
      ["--no-experimental-rate", "Remove the experimental Codex rating hook on `on`."],
    ],
    envForOn: [
      ["NEXUS_CODEX_RATE_HOOK=1", "Same as --experimental-rate (persisted across plain runs; =0 turns it off)."],
    ],
  };
  const harnessHelp = {
    claude: claudeHelp(),
    opencode: configHarnessHelp("opencode", "OpenCode", {
      configPath: "--config-path <path>",
      configPathNote: "Explicit opencode.json path.",
    }),
    codex: configHarnessHelp("codex", HARNESS_NAME.codex, codexHelpOpts),
    // `chatgpt` is an alias for the codex harness; same help, typed name in the usage line.
    chatgpt: configHarnessHelp("codex", HARNESS_NAME.chatgpt, { ...codexHelpOpts, displayId: "chatgpt" }),
    pi: helpLines(
      configHarnessHelp("pi", "Pi", {
        configPath: "--settings-path <path>",
        configPathNote: "Explicit Pi settings.json path.",
      }),
      "",
      "  --config-path <path>      Alias for --settings-path.",
    ),
    cursor: ideHarnessHelp("cursor", "Cursor", {
      pathFlag: "--db-path <path>",
      pathDesc: "Explicit Cursor state.vscdb path.",
      note: "Also routes Grok Build (Cursor's new name; `nexus grok` is the same command). "
        + "Quit Cursor or Grok Build before on/off (Cmd-Q). status is read-only. "
        + `${CURSOR_FIREWORKS_ONLY_NOTE}`,
    }),
    // `grok` is an alias for the cursor harness: Grok Build is Cursor renamed.
    grok: ideHarnessHelp("cursor", "Grok Build", {
      displayId: "grok",
      pathFlag: "--db-path <path>",
      pathDesc: "Explicit state.vscdb path (Grok Build keeps Cursor's).",
      note: "Grok Build is Cursor's new name and shares its settings, so this is the same as `nexus cursor`. "
        + "Quit Grok Build (and Cursor, if it's open) before on/off (Cmd-Q). status is read-only. "
        + cursorFireworksOnlyNote({ command: "grok", label: "Grok Build" }),
    }),
    vscode: ideHarnessHelp("vscode", "VS Code Chat", {
      pathFlag: "--vscode-path <path>",
      pathDesc: "Explicit chatLanguageModels.json path.",
      note: "If VS Code is running, on/off wait for you to quit (press Enter or auto-detect). Restart after. status is read-only.",
    }),
    "copilot-app": ideHarnessHelp("copilot-app", "Copilot app", {
      pathFlag: "--db-path <path>",
      pathDesc: "Explicit Copilot data.db path (default: ~/.copilot/data.db).",
      note: "Adds a Fireworks BYOK provider to the GitHub Copilot desktop app; its built-in "
        + "models keep working. Quit the app before on/off (Cmd-Q). status is read-only. "
        + "For the `copilot` command-line tool, use `nexus copilot-cli`.",
    }),
    "copilot-cli": helpLines(
      configHarnessHelp("copilot-cli", "Copilot CLI", {
        configPath: "--providers-path <path>",
        configPathNote: "Explicit providers.json path (default: ~/.copilot/providers.json).",
      }),
      "",
      "Writes the Fireworks BYOK provider to providers.json and selects it in settings.json.",
      "The CLI addresses BYOK models by a provider-qualified id (fireworks/<model>); a bare",
      "id is rejected. Switch with `copilot --model fireworks/<id>` or `/model`.",
      "For the desktop app, use `nexus copilot-app`.",
    ),
    deepseek: configHarnessHelp("deepseek", "DeepSeek Harness (dsh)", {
      configPath: "--config-path <path>",
      configPathNote: "Explicit ~/.dsh/settings.yaml path.",
    }),
    hermes: helpLines(
      configHarnessHelp("hermes", "Hermes Agent", {
        configPath: "--config-path <path>",
        configPathNote: "Explicit Hermes config.yaml path (default: $HERMES_HOME/config.yaml or ~/.hermes/config.yaml).",
      }),
      "",
      "Selects Hermes's Fireworks provider with Nexus Auto as the default model, writes the plugin",
      "that lists it, and saves your key as FIREWORKS_API_KEY in the .env next to config.yaml.",
      "Switch models in Hermes with `/model`.",
    ),
    "claude-desktop": helpLines(
      `Usage: ${CLI_NAME} claude-desktop <on|off|status|restart> | mcp <list|add|remove|sync>`,
      "",
      CLAUDE_DESKTOP_LIMITED_NOTE,
      "",
      "Routes Claude Desktop's Chat, Cowork and Code surfaces through Fireworks",
      "via Desktop's third-party inference profile and a loopback gateway",
      "shim (a launchd agent on macOS, a systemd user unit on Linux; both",
      "auto-restart). Connectors are imported from your existing",
      "setup; each needs a one-time re-auth, and some providers (Google, Figma",
      "hosted) need your own OAuth app or a companion local server.",
      "",
      "  on                 enable (idempotent; pre-existing profiles backed up).",
      "  off                restore the previous configuration.",
      "  status             lane health: shim, applied profile, connectors.",
      "  restart            restart the shim when status says it's down.",
      "",
      "  mcp list|add|remove|sync",
      "                     Manage connectors in the 3p profile. sync re-detects",
      "                     from Desktop sessions, the pre-Nexus CLI config, and",
      "                     the org's claude.ai connector registry (via the Claude",
      "                     Code CLI when installed).",
      "",
      "`off` restores only what Nexus CLI changed (profiles, device config,",
      "services) and removes only Nexus CLI-owned artifacts.",
      "Quit and reopen Claude Desktop after on/off.",
      "",
      "What stays with your claude.ai subscription:",
      ...CLAUDE_DESKTOP_WORKSPACE_NOTES.map((note) => `  - ${note}`),
      "",
      "Requirements: macOS or Linux, a stored Fireworks credential",
      "(`nexus login`). Linux support is unofficial: Anthropic documents",
      "third-party mode for macOS and Windows only.",
    ),
    login: helpLines(
      `Usage: ${CLI_NAME} login [options]`,
      "",
      "Sign in to Fireworks through your browser and store this machine's API key in the OS keychain. Without a terminal (CI, scripts), sign in with an API key instead.",
      "",
      optBlock("Options", [
        ["--account <id>", "Enterprise SSO account id."],
        ["--with-token", "Without a terminal only (CI, scripts): read an API key from stdin. Refresh and revoke of that key happen on the API keys page."],
        ["--account-type <kind>", "With --with-token: nexus, platform, or unknown (default)."],
        ["--api-key <key>", "Without a terminal only: sign in with this key."],
        ["--browser", "Skip chooser and sign in through the browser; keeps this machine's key if it still works (--force replaces it)."],
        ["--force", "Skip the replace-key confirmation when already signed in (key rotation)."],
        ["--json", "With --browser: print NDJSON events and one result on stdout (never the key). With no browser and no terminal, fails at once (no_browser); over SSH it prints the URL and waits for the forwarded sign-in port."],
        ["--no-open", "With --browser: don't open a browser; print the sign-in URL."],
        ["--signup", "With --browser: ask the sign-in page to start on sign-up (the page may show log-in, with a create-account link)."],
        ["--select-account <id>", "With --browser: preselect this account on the sign-in page (you can still pick another)."],
        ["--paste-code", "Fallback when you can't forward the sign-in port: the browser shows a code to paste here. Only paste a code from a browser you are using right now."],
        OPT_HOME,
      ]),
    ),
    logout: helpLines(
      `Usage: ${CLI_NAME} logout [options]`,
      "",
      "Clear stored Fireworks credentials (does not unset FIREWORKS_API_KEY in your shell).",
      "",
      optBlock("Options", [
        ["--revoke", "Revoke this machine's key without prompting; you approve it in the browser."],
        ["--paste-code", "With a revoke, when you can't forward the sign-in port: the browser shows a code to paste here. Only paste a code from a browser you are using right now."],
        ["--json", "Print NDJSON on stdout, ending in one result line; never prompts here, and revokes the key browser sign-in created (approve it in the browser that opens; the URL comes as an authorize_url line; if no browser can open, logs out without waiting and warns; over SSH it prints the URL and waits for the forwarded sign-in port)."],
        ["--no-open", "With --json: don't open a browser for the revoke; print its URL (authorize_url) and wait."],
      ]),
    ),
    status: helpLines(
      `Usage: ${CLI_NAME} status [options]`,
      "",
      "Show sign-in state (validated live), machine environment, key storage, per-harness key sources, and whether each harness is on and installed. Exits non-zero when signed out.",
      "",
      optBlock("Options", [
        ["--json", "Machine-readable JSON output."],
        ["-v, --verbose", "Show last credit-standing refresh diagnostic when unavailable."],
        OPT_HOME,
      ]),
    ),
    harnesses: helpLines(
      `Usage: ${CLI_NAME} harnesses [options]`,
      "",
      `Deprecated: \`${CLI_NAME} status\` lists every harness with whether it's on and installed.`,
      "",
      "List every supported harness and whether Nexus CLI has connected it on this machine.",
      "",
      optBlock("Options", [
        ["--json", "Machine-readable JSON output."],
        OPT_HOME,
      ]),
    ),
    configure: helpLines(
      `Usage: ${CLI_NAME} configure [options]`,
      "",
      "Set the default provider. Use `nexus login` for your Fireworks key, and `nexus auto` for Anthropic and OpenAI keys.",
      "",
      optBlock("Options", [
        ["--provider <name>", "fireworks (default) or azure."],
        ["--base-url <url>", "Foundry URL (with --provider azure)."],
        ["--api-key <key>", "Foundry endpoint key (azure only)."],
        ["--anthropic-api-key <key>", "Deprecated: use `nexus auto --anthropic-api-key`."],
        ["--openai-api-key <key>", "Deprecated: use `nexus auto --openai-api-key`."],
        ["--unset <key>", "Deprecated: use `nexus auto --unset <key>`."],
        OPT_HOME,
      ]),
    ),
    auto: helpLines(
      `Usage: ${CLI_NAME} auto [options]`,
      "",
      "Customize the auto router and save the Anthropic and OpenAI keys it may use.",
      "Bare `nexus auto` shows the current settings.",
      "",
      "In the default, Auto-selects the best model for each turn,",
      "based on your setup. Use this command to narrow that down:",
      "for example, to Fireworks-hosted models only. The change is global",
      "(not per harness): run it once, then run `nexus <harness>` again",
      "for each harness you use, so it takes effect there.",
      "",
      "Your account's model restrictions always apply first.",
      "",
      optBlock("Options", [
        ["--providers <list>", "Providers auto may route to, comma-separated (fireworks means models hosted on Fireworks; the only one supported today)."],
        ["--reset", "Remove the extra filter and go back to the default."],
        ["--anthropic-api-key <key>", "Save an Anthropic key so auto can use Anthropic models. Sent from every harness that can carry it; run `nexus <harness>` again to apply."],
        ["--openai-api-key <key>", "Save an OpenAI key so auto can use OpenAI models. Same reach as above."],
        ["--unset <key>", "Clear a saved key (anthropic-api-key or openai-api-key), here and in every harness."],
        ["--json", "Machine-readable output."],
        OPT_HOME,
      ]),
    ),
    demo: demoHelpText(CLI_NAME, { deprecatedTopLevel: true }),
    uninstall: helpLines(
      `Usage: ${CLI_NAME} uninstall [options]`,
      "",
      "Disable all harnesses and remove Nexus CLI (~/.nexus/, CLI launcher).",
      "",
      optBlock("Options", [
        ["--force", "Without a terminal (CI, scripts): force-restore every harness without waiting, then remove files unless a restore failed. Does not skip process checks."],
        // Loaded-module inspection is a Windows concern: tasklist and the
        // process snapshot only exist there, so the escape hatch is hidden
        // elsewhere to keep help short.
        ...(process.platform === "win32"
          ? [["--force-cleanup", "Continue when loaded-module inspection is unavailable (e.g., only tasklist succeeded). A proven blocker still refuses the uninstall. Also enabled by NEXUS_FORCE_UNINSTALL=1."]]
          : []),
      ]),
    ),
    update: helpLines(
      `Usage: ${CLI_NAME} update`,
      "",
      "Update Nexus CLI (curl/git install only). `upgrade` is an alias.",
    ),
  };
  harnessHelp.upgrade = harnessHelp.update;

  if (topic && harnessHelp[topic]) {
    console.log(colorizeHelp(harnessHelp[topic]));
    return;
  }

  console.log(colorizeHelp(helpLines(
    "Nexus CLI: use Fireworks models in AI coding tools.",
    "",
    `Usage: ${CLI_NAME} [<harness> [command]] [options]`,
    "",
    cmdBlock("Harnesses", HARNESS_ROWS),
    "",
    cmdBlock("Harness commands", [
      ["on", "Route the harness through Fireworks (default when omitted)."],
      ["off", "Restore previous provider settings."],
      ["status", "Show provider, auth, and models."],
      ["usage", "Claude Code and Codex: session usage report."],
      ["demo", "Claude-only: race two models on a prompt."],
      ["help", "Show harness-specific options."],
    ]),
    "",
    cmdBlock("Global commands", [
      ["login", "Sign in to Fireworks."],
      ["logout", "Clear stored credentials."],
      ["status", "Show sign-in state, environment, key storage, and each harness (on/off, installed)."],
      ["model list", "Browse serverless models."],
      ["models", "Alias for model list."],
      ["configure", "Set the provider (Fireworks or Microsoft Foundry)."],
      ["auto", "Customize the auto router: providers, and Anthropic and OpenAI keys."],
      ["update", "Update Nexus CLI."],
      ["upgrade", "Alias for update."],
      ["uninstall", "Remove Nexus CLI."],
      ["help", "Show help (`help <topic>` or `<harness> help`)."],
    ]),
    "",
    optBlock("Global options", [
      ["--version, -V", "Print CLI version (--json for machine-readable)."],
      ["--search <q>", "Filter model list."],
      ["--refresh", "Bypass the 1-hour cache and refetch (keeps cached data if offline)."],
      ["--json", "Machine-readable model list output."],
    ]),
    "",
    `Run \`${CLI_NAME} <harness> help\` for every option on that harness.`,
  )));
}

async function readInstalledVersion(installDir) {
  try {
    const raw = await readFile(path.join(installDir, "packages/setup-cli/package.json"), "utf8");
    return JSON.parse(raw).version ?? "";
  } catch {
    return "";
  }
}

/**
 * @param {import("../../harness/types.mjs").HarnessContext} ctx
 */
export function runVersionCommand(ctx) {
  const version = readLocalVersion();
  if (!version) {
    throw new Error("Unable to determine Nexus CLI version.");
  }

  if (ctx.json) {
    console.log(JSON.stringify(cliVersionInfo(), null, 2));
    return;
  }

  console.log(`v${version}`);
}

/**
 * Hidden easter-egg entry point — not listed in help. Use for local preview;
 * install.sh uses bin/nexus-banner.mjs directly.
 */
export function runBannerCommand() {
  printBanner({ version: readLocalVersion() || undefined });
}

/**
 * Hidden install.sh entry point — not listed in help. Same body as upgrade
 * finalize (deps, key-storage probe, harness migrations, key rebake).
 *
 * @param {{ home?: string }} [ctx]
 */
export async function runFinalizeInstallCommand(ctx = {}) {
  const home = ctx.home || resolveHomeDirOrEmpty(process.env, process.platform);
  const installDir = home ? path.join(home, DATA_DIRNAME, "cli") : "";
  const result = await finalizeInstallOrUpgrade({ home, installDir });
  if (result.renameBlocked) {
    throw new Error("Finalize stopped: rename or remove ~/.nexus, then run the update again.");
  }
}

/**
 * `npm install` for the runtime dependencies of the install at `setupDir`,
 * matching install.sh: no lifecycle scripts (Nexus's own postinstall is
 * skipped anyway, and a dependency's install script would run code the
 * update did not vet), and npm's own output stays out of the update's `→`
 * steps — its "added N packages" summary is discarded and only errors
 * reach stderr — unless NEXUS_INSTALL_VERBOSE=1.
 *
 * @param {typeof execFileSync} execFile
 * @param {string} setupDir
 */
function installRuntimeDepsWithNpm(execFile, setupDir) {
  const verbose = process.env.NEXUS_INSTALL_VERBOSE === "1";
  const [npmBin, npmArgs, npmOptions] = npmCommand([
    "install", "--omit=dev", "--no-fund", "--no-audit", "--ignore-scripts",
    `--loglevel=${verbose ? "notice" : "error"}`,
  ]);
  execFile(npmBin, npmArgs, {
    cwd: setupDir,
    env: { ...process.env, NEXUS_SKIP_POSTINSTALL_FINALIZE: "1" },
    stdio: verbose ? "inherit" : ["ignore", "ignore", "inherit"],
    ...npmOptions,
  });
}

/**
 * Windows keeps a file locked for a moment after the process that used it
 * exits, so the old install directory (`cli.previous`) can outlive the delete
 * that follows a successful swap. When that happens the directory is renamed
 * aside and its path recorded here; the next update deletes the recorded
 * directories before it changes anything.
 *
 * The record sits next to the install root (`<install root>.deferred-cleanup.json`)
 * rather than in the state directory: cleanup then needs no extra directory to
 * exist, and the leftover paths stay visible for manual removal.
 */
const DEFERRED_CLEANUP_SUFFIX = "deferred-cleanup.json";

function deferredCleanupPath(installDir) {
  return `${installDir}.${DEFERRED_CLEANUP_SUFFIX}`;
}

/** Recorded leftover directories, or [] when there is no record to read. */
async function readDeferredCleanup(installDir) {
  try {
    const parsed = JSON.parse(await readFile(deferredCleanupPath(installDir), "utf8"));
    const directories = Array.isArray(parsed?.directories) ? parsed.directories : [];
    return directories.filter((dir) => typeof dir === "string" && dir.length > 0);
  } catch {
    return [];
  }
}

/** Writes the record, or removes it when nothing is left to clean up. */
async function writeDeferredCleanup(installDir, directories) {
  if (directories.length === 0) {
    await rm(deferredCleanupPath(installDir), { force: true });
    return;
  }
  await writeFile(deferredCleanupPath(installDir), `${JSON.stringify({ directories }, null, 2)}\n`, "utf8");
}

/** Adds a leftover directory to the record, keeping what is already there. */
async function recordDeferredCleanup(installDir, directory) {
  const directories = await readDeferredCleanup(installDir);
  if (!directories.includes(directory)) {
    directories.push(directory);
  }
  await writeDeferredCleanup(installDir, directories);
}

/**
 * Deletes directories an earlier update could not delete. A second failure is
 * tolerated: the record stays and the next update tries again, because a
 * leftover directory must never fail an update.
 *
 * @returns {Promise<string[]>} directories still left behind
 */
async function runDeferredCleanup(installDir) {
  const directories = await readDeferredCleanup(installDir);
  if (directories.length === 0) {
    return [];
  }
  const remaining = [];
  for (const directory of directories) {
    try {
      await rm(directory, { recursive: true, force: true });
    } catch {
      remaining.push(directory);
    }
  }
  try {
    await writeDeferredCleanup(installDir, remaining);
  } catch {
    return directories;
  }
  return remaining;
}

// Install commands, per platform: Windows uses the PowerShell installer,
// POSIX keeps the curl one. Never print the curl pipe bash command on win32.
const WINDOWS_INSTALL_COMMAND = 'powershell -ExecutionPolicy ByPass -c "irm https://nexus.fireworks.ai/install.ps1 | iex"';
const POSIX_INSTALL_COMMAND = "curl -fsSL https://nexus.fireworks.ai/install.sh | bash";

// npm-global installs live under a node_modules directory; the curl installer
// (~/.nexus/cli) and a dev checkout do not. Returns the package name found in
// the entry path (e.g. "@nexus/cli"), or null when it is not an npm-global
// layout.
function npmGlobalPackageFromEntry(entryPath) {
  if (typeof entryPath !== "string" || entryPath === "") return null;
  const parts = path.resolve(entryPath).split(path.sep);
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    if (parts[i] !== "node_modules") continue;
    const rest = parts.slice(i + 1);
    if (rest.length === 0) return null;
    if (rest[0].startsWith("@")) {
      return rest.length >= 2 ? `${rest[0]}/${rest[1]}` : null;
    }
    return rest[0];
  }
  return null;
}

// The npm-global package name this CLI publishes under. Only this package's
// shims are ever removed by uninstall.
const NPM_GLOBAL_PACKAGE = "@nexus/cli";

/**
 * npm-global shims owned by the running package. A candidate is only returned
 * when it exists and its text points at this package's node_modules directory,
 * so another package's shim is never touched.
 * @param {string} [entryPath] running entry (default process.argv[1])
 * @returns {Promise<string[]>}
 */
async function ownedNpmShims(entryPath = process.argv[1]) {
  const pkg = npmGlobalPackageFromEntry(entryPath);
  if (pkg !== NPM_GLOBAL_PACKAGE) return [];
  const parts = path.resolve(entryPath).split(path.sep);
  const nodeModulesIndex = parts.lastIndexOf("node_modules");
  if (nodeModulesIndex < 0) return [];
  const prefix = parts.slice(0, nodeModulesIndex).join(path.sep);
  const packageDir = path.join(prefix, "node_modules", pkg);
  const candidates = process.platform === "win32"
    ? [`${COMMAND}.cmd`, `${COMMAND}.ps1`]
    : [`..${path.sep}bin${path.sep}${COMMAND}`];
  const shims = [];
  for (const candidate of candidates) {
    const file = path.join(prefix, candidate);
    try {
      const content = await readFile(file, "utf8");
      const haystack = process.platform === "win32" ? content.toLowerCase() : content;
      const needle = process.platform === "win32" ? packageDir.toLowerCase() : packageDir;
      if (haystack.includes(needle)) shims.push(file);
    } catch {
      // Missing or unreadable: not ours to remove.
    }
  }
  return shims;
}

// Windows reports a directory or file another program holds open as EPERM,
// EBUSY, or EACCES on rename. Map those to one exact, actionable message.
const WINDOWS_LOCK_ERROR_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

function isWindowsLockError(error) {
  return process.platform === "win32" && WINDOWS_LOCK_ERROR_CODES.has(error?.code);
}

function windowsLockError(target) {
  return new Error(
    `Nexus could not replace ${target} because another program holds it open. `
    + "Close Nexus CLI and any harness that uses it, then retry.",
  );
}

/**
 * Update path for tarball installs (no .git): check the published version over
 * HTTPS, and when it differs, download the tarball into a staging directory
 * and swap it in — the same staging/swap pattern install.sh uses, so a failed
 * download leaves the existing install untouched. Dependencies are passed
 * through from runUpgradeCommand so tests can fake the network.
 *
 * @param {object} deps Injected by runUpgradeCommand.
 */
async function runTarballUpdate({
  home,
  installDir,
  execFile,
  exists,
  readVersion,
  finalize,
  printNotes,
  preflight,
  getClaudeAdapter,
  input,
  infoFn,
  successFn,
  log,
  runtimeDepsPresent,
  readRemoteVersion,
  downloadTarball,
  renameDir,
  fetchImpl,
  checkProcesses,
  getCwd,
}) {
  // Clear out anything an earlier update could not delete, before this update
  // changes the install. A leftover directory never fails the update.
  const stillLeft = await runDeferredCleanup(installDir);
  if (stillLeft.length > 0) {
    infoFn(`Old install directory could not be removed yet: ${stillLeft.join(", ")}`);
  }

  const before = await readVersion(installDir);
  if (before) {
    infoFn(`Current version: v${before}`);
  }

  infoFn("Checking for updates...");
  const bypassPinning = process.env.NEXUS_TARBALL_URL !== undefined
    || readRemoteVersion !== fetchLatestVersion || downloadTarball !== downloadCliTarball;
  const release = bypassPinning ? null : await fetchPinnedRelease({ fetchImpl });
  const latest = bypassPinning ? await readRemoteVersion({ fetchImpl }) : release?.version;
  if (!isReleaseVersion(latest)) {
    throw new Error(
      "Update failed: could not check the latest Nexus CLI version. "
      + "Check your network, then run the update again.",
    );
  }
  assertNotDowngrade(before, latest);

  const setupDir = path.join(installDir, "packages/setup-cli");
  const installRuntimeDeps = (lockfileChanged) => {
    // Same rule as the git path: reinstall after a lockfile change, and also
    // when package.json deps are missing from an otherwise-current install.
    const missing = exists(setupDir) && !runtimeDepsPresent(setupDir);
    if ((!lockfileChanged && !missing) || !exists(setupDir)) {
      return;
    }
    infoFn("Installing dependencies...");
    try {
      installRuntimeDepsWithNpm(execFile, setupDir);
    } catch (error) {
      throw new Error(`could not install dependencies (${error.message})`);
    }
  };
  const DEPS_FAILED_HINT = "Your previous install was put back; run the update again.";

  if (before && before === latest) {
    infoFn(`Already up to date (v${before}).`);
    try {
      installRuntimeDeps(false);
    } catch (error) {
      throw new Error(`Update failed: ${error.message}. ${DEPS_FAILED_HINT}`);
    }
    await finalize(home, installDir);
    await printNotes({
      home,
      fromVersion: "",
      toVersion: before,
      installDir,
    });
    return;
  }

  // Same preflight as the git path: only pre-0.9.0 installs need Claude-off.
  const claudePreflight = await preflight({
    home,
    adapter: getClaudeAdapter(),
    input,
    installedVersion: before,
  });
  if (!claudePreflight.proceed) {
    infoFn("Update cancelled.");
    return;
  }

  // Stop before the swap when a shell sits inside the install root: the
  // rename would fail on Windows (the directory is in use) and could leave a
  // half-swapped tree. Nothing has changed yet at this point.
  const cwd = path.resolve(getCwd());
  const installRoot = path.resolve(installDir);
  const fold = process.platform === "win32" ? (value) => value.toLowerCase() : (value) => value;
  if (fold(cwd) === fold(installRoot)
    || fold(cwd).startsWith(`${fold(installRoot)}${path.sep}`)) {
    throw new Error(
      `Update stopped: your current directory is inside the Nexus CLI install (${installDir}). `
      + "Change to another directory, such as your home directory, then run the update again.",
    );
  }

  // M8 process check against the install root: a process that holds files
  // under ~/.nexus/cli open blocks the rename on Windows. A proven blocker
  // stops the update before anything changes; no flag bypasses this check.
  let processCheck;
  try {
    processCheck = await checkProcesses(home);
  } catch (error) {
    if (Array.isArray(error?.failures) || error?.tool) {
      const failed = (Array.isArray(error?.failures) ? error.failures : [{ tool: error.tool, reason: error.message }])
        .map((failure) => `${failure.tool}: ${failure.reason}`)
        .join("; ");
      throw new Error(
        `Update stopped before changing anything: Windows process inspection is unavailable. Failed tools: ${failed}. `
        + "Quit Nexus Desktop and any other Nexus CLI processes, then run the update again.",
      );
    }
    if (error?.code === "MODULE_INSPECTION_UNAVAILABLE") {
      throw new Error(
        "Update stopped before changing anything: Windows could not inspect a candidate process's loaded modules. "
        + "Quit Nexus Desktop and other Nexus CLI processes, then run the update again.",
      );
    }
    // Proven blocker: keep the refusal as-is.
    throw error;
  }
  // Only tasklist worked: fail closed like the uninstall path does, with no
  // bypass flag in update.
  if (processCheck && processCheck.moduleInspection === false) {
    throw new Error(
      "Update stopped before changing anything: loaded-module inspection is unavailable (only tasklist succeeded). "
      + "Quit Nexus Desktop and any other Nexus CLI processes, then run the update again.",
    );
  }

  const staging = `${installDir}.download-${randomUUID()}`;
  const lockfileRel = "packages/setup-cli/package-lock.json";
  const readLockfile = async (dir) => {
    try {
      return await readFile(path.join(dir, lockfileRel), "utf8");
    } catch {
      return "";
    }
  };
  const oldLockfile = await readLockfile(installDir);

  infoFn(`Downloading v${latest}...`);
  try {
    await downloadTarball(staging, {
      fetchImpl,
      ...(release ? { url: release.tarballUrl, expectedSha: release.sha }
        : process.env.NEXUS_TARBALL_URL !== undefined ? { url: process.env.NEXUS_TARBALL_URL } : {}),
    });
    if (!exists(path.join(staging, "packages/setup-cli/bin/nexus.mjs"))) {
      throw new Error("download incomplete");
    }
  } catch (error) {
    if (error?.code !== "EEXIST") await rm(staging, { recursive: true, force: true });
    throw new Error(
      `Update failed: could not download the Nexus CLI tarball (${error.message}). `
      + "Your existing install was left in place.",
    );
  }

  let stagedVersion = "";
  try {
    const pkg = JSON.parse(await readFile(path.join(staging, "packages/setup-cli/package.json"), "utf8"));
    if (!isReleaseVersion(pkg?.version)) {
      throw new Error("missing version");
    }
    stagedVersion = pkg.version;
  } catch {
    await rm(staging, { recursive: true, force: true });
    throw new Error(
      "Update stopped: could not read the version of the downloaded release. "
      + "Your existing install was left in place.",
    );
  }
  if (release && stagedVersion !== latest) {
    await rm(staging, { recursive: true, force: true });
    throw new Error("Update stopped: downloaded version does not match the checked metadata. Your existing install was left in place.");
  }
  try {
    assertNotDowngrade(before, stagedVersion);
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }

  const newLockfile = await readLockfile(staging);
  const depsChanged = !oldLockfile || oldLockfile !== newLockfile;

  // The current install steps aside rather than being deleted, so the
  // launcher always has a working target: if the downloaded release can't
  // take its place, or its dependencies won't install, the previous one
  // moves back. It is removed only once the new install is usable.
  const previous = `${installDir}.previous`;
  // Puts cli.previous back and returns the error to throw. When that fails
  // too, nothing usable is left at ~/.nexus/cli, so say so and how to recover.
  const restorePrevious = async (reason, hint) => {
    try {
      await rm(installDir, { recursive: true, force: true });
      await renameDir(previous, installDir);
    } catch (error) {
      return new Error(
        `Update failed: ${reason}, and the previous install could not be put back (${error.message}). `
        + `Reinstall Nexus CLI to repair it:\n  ${process.platform === "win32" ? WINDOWS_INSTALL_COMMAND : POSIX_INSTALL_COMMAND}`,
      );
    }
    return new Error(`Update failed: ${reason}. ${hint}`);
  };
  try {
    await rm(previous, { recursive: true, force: true });
    await renameDir(installDir, previous);
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    if (isWindowsLockError(error)) throw windowsLockError(installDir);
    throw new Error(
      `Update failed: could not move the current install aside (${error.message}). `
      + "Your existing install was left in place.",
    );
  }
  try {
    await renameDir(staging, installDir);
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    if (isWindowsLockError(error)) {
      // Put the previous install back before refusing, so the tree is not
      // left without a usable CLI.
      try {
        await renameDir(previous, installDir);
      } catch {
        // The exact error below tells the user what to do next.
      }
      throw windowsLockError(installDir);
    }
    throw await restorePrevious(
      `could not move the downloaded release into place (${error.message})`,
      "Your existing install was left in place.",
    );
  }

  const after = await readVersion(installDir);
  try {
    installRuntimeDeps(depsChanged);
  } catch (error) {
    throw await restorePrevious(error.message, DEPS_FAILED_HINT);
  }
  // The new install is in place and usable from here, so a directory Windows
  // will not let go of must not fail the update: on win32 the old directory is
  // renamed aside, recorded, and deleted at the next update. Elsewhere the
  // delete stays as it was, so a failure there still fails the update.
  let deferredPrevious = "";
  if (process.platform === "win32") {
    try {
      await rm(previous, { recursive: true, force: true });
    } catch {
      deferredPrevious = `${previous}-${Date.now()}`;
      try {
        await renameDir(previous, deferredPrevious);
      } catch {
        // Even the rename failed: record the original path so the next update
        // still retries it.
        deferredPrevious = previous;
      }
      try {
        await recordDeferredCleanup(installDir, deferredPrevious);
      } catch {
        // Recording is best-effort; the update itself already succeeded.
      }
    }
  } else {
    await rm(previous, { recursive: true, force: true });
  }

  // Rebake the Windows launchers against the release that just took its place:
  // both the CLI entry the launchers point at and the recorded version moved
  // with the swap. ensureLauncher is a no-op off win32 and rewrites nothing
  // when the launchers already match.
  if (home) {
    try {
      await ensureLauncher(home);
    } catch {
      // Best-effort: the new install is already in place and usable, so a
      // launcher rebake failure must not fail the update.
    }
  }

  // Finalize first: it runs the rename and the harness migrations the new
  // version needs. Only once it completes is the update done, so success
  // and the release notes print after it, not before.
  await finalize(home, installDir);

  if (!claudePreflight.restored) {
    if (before && after && before !== after) {
      successFn(`Updated v${before} → v${after}.`);
    } else {
      successFn(`Nexus CLI updated successfully${after ? ` (v${after})` : ""}.`);
    }
  }

  // The update succeeded: report the old directory that Windows would not
  // release, so the user knows what to delete if the next update cannot.
  if (deferredPrevious) {
    infoFn(
      `The old install could not be deleted and is kept at ${deferredPrevious}. `
      + "It is removed automatically at the next update, or delete it now.",
    );
  }

  await printNotes({
    home,
    fromVersion: before,
    toVersion: after,
    installDir,
  });

  if (claudePreflight.restored) {
    log("Update complete. Your original Claude Code settings were restored.");
    log(`To reconnect with Nexus CLI v${after || before || "unknown"}:\n  nexus claude`);
  }
}

/**
 * Dependencies are injectable so the fetch/compare/preflight/reset ordering can
 * be tested without a network or a real installation.
 *
 * @param {{
 *   home?: string,
 *   execFile?: typeof execFileSync,
 *   exists?: typeof existsSync,
 *   readVersion?: typeof readInstalledVersion,
 *   finalize?: typeof runUpgradeFinalize,
 *   printNotes?: typeof printReleaseNotesAfterUpgrade,
 *   preflight?: typeof runClaudeUpgradePreflight,
 *   getClaudeAdapter?: () => { off: (ctx: object) => Promise<void> },
 *   input?: NodeJS.ReadStream | { isTTY?: boolean },
 *   printBannerFn?: typeof printBanner,
 *   infoFn?: typeof info,
 *   successFn?: typeof success,
 *   log?: (...args: unknown[]) => void,
 *   runtimeDepsPresent?: (setupDir: string) => boolean,
 *   dataDirBlocked?: (home: string) => boolean,
 *   readRemoteVersion?: typeof fetchLatestVersion,
 *   downloadTarball?: typeof downloadCliTarball,
 *   renameDir?: typeof rename,
 *   fetchImpl?: typeof fetch,
 *   entryPath?: string,
 *   checkProcesses?: typeof assertWindowsUninstallSafe,
 *   getCwd?: () => string,
 * }} [dependencies]
 */
export async function runUpgradeCommand({
  home = resolveHomeDirOrEmpty(process.env, process.platform),
  execFile = execFileSync,
  exists = existsSync,
  readVersion = readInstalledVersion,
  finalize = runUpgradeFinalize,
  printNotes = printReleaseNotesAfterUpgrade,
  preflight = runClaudeUpgradePreflight,
  getClaudeAdapter = () => getHarness(HARNESS.CLAUDE),
  input = process.stdin,
  printBannerFn = printBanner,
  infoFn = info,
  successFn = success,
  log = console.log,
  runtimeDepsPresent = runtimeDepsInstalled,
  dataDirBlocked = hasForeignDataDir,
  readRemoteVersion = fetchLatestVersion,
  downloadTarball = downloadCliTarball,
  renameDir = rename,
  fetchImpl = fetch,
  entryPath = process.argv[1],
  checkProcesses = assertWindowsUninstallSafe,
  getCwd = () => process.cwd(),
} = {}) {
  if (!home) {
    throw new Error("HOME is not set; update requires HOME to be set.");
  }

  // An npm-global install updates through npm, not the tarball swap: the npm
  // shim and its node_modules tree must not be replaced here. Print the npm
  // command and stop with exit 0; do not run npm and do not delete the shim.
  const npmPackage = npmGlobalPackageFromEntry(entryPath);
  if (npmPackage) {
    infoFn("This Nexus CLI was installed with npm. Update it with:");
    infoFn(`  npm i -g ${npmPackage}@latest`);
    return;
  }

  const installDir = path.join(home, DATA_DIRNAME, "cli");

  printBannerFn();

  // The rename to ~/.nexus is part of this update, and a ~/.nexus owned by
  // another program blocks it. Discover that before fetch/reset/npm — and
  // before any "Updated" output — so a blocked update changes nothing and
  // the installed version keeps working. (install.sh checks the same thing
  // before it changes anything.)
  if (dataDirBlocked(home)) {
    throw new Error(
      `Update stopped before changing anything: ~/${DATA_DIRNAME} belongs to another program, `
      + `so your FireConnect settings stay in ~/${LEGACY_DATA_DIRNAME}. `
      + `Rename or remove ~/${DATA_DIRNAME}, then run the update again.`,
    );
  }

  if (!exists(installDir)) {
    if (process.platform === "win32") {
      infoFn("Nothing to update: Nexus CLI was not installed.");
      infoFn("Install the latest version from PowerShell:");
      infoFn(`  ${WINDOWS_INSTALL_COMMAND}`);
    } else {
      infoFn("Nothing to update: Nexus CLI was not installed via the curl installer.");
      infoFn("Re-run the installer to get the latest version:");
      infoFn(`  ${POSIX_INSTALL_COMMAND}`);
    }
    await finalize(home, installDir);
    return;
  }

  // Tarball installs (no .git — the curl installer downloads the HTTPS
  // tarball, not a git clone) update by re-downloading the tarball; git is
  // only needed for installs that still carry a .git directory.
  if (!exists(path.join(installDir, ".git"))) {
    return runTarballUpdate({
      home,
      installDir,
      execFile,
      exists,
      readVersion,
      finalize,
      printNotes,
      preflight,
      getClaudeAdapter,
      input,
      infoFn,
      successFn,
      log,
      runtimeDepsPresent,
      readRemoteVersion,
      downloadTarball,
      renameDir,
      fetchImpl,
      checkProcesses,
      getCwd,
    });
  }

  // On Windows, PATH only: never a git.exe in the current directory.
  const gitCommand = safeCommand("git");
  if (!gitCommand) {
    throw new Error("git was not found on PATH; update needs git. Install it, then run nexus update again.");
  }

  const before = await readVersion(installDir);
  if (before) {
    infoFn(`Current version: v${before}`);
  }

  let beforeHash = "";
  try {
    beforeHash = execFile(gitCommand, ["-C", installDir, "rev-parse", "HEAD"], { stdio: "pipe", encoding: "utf8" }).trim();
  } catch { /* non-fatal */ }

  infoFn("Checking for updates...");
  let targetHash = "";
  try {
    execFile(gitCommand, ["-C", installDir, "fetch", "--depth=1", "origin", "main", "--quiet"], { stdio: "pipe" });
    targetHash = execFile(gitCommand, ["-C", installDir, "rev-parse", "FETCH_HEAD"], {
      stdio: "pipe",
      encoding: "utf8",
    }).trim();
  } catch (error) {
    const detail = error.stderr?.toString().trim() ?? error.message;
    throw new Error(`Update failed: ${detail}`);
  }

  if (!targetHash) {
    throw new Error("Update failed: unable to determine the fetched revision.");
  }
  if (beforeHash !== targetHash) {
    let fetchedVersion;
    try {
      const pkg = execFile(gitCommand, ["-C", installDir, "show", `${targetHash}:packages/setup-cli/package.json`], {
        stdio: "pipe",
        encoding: "utf8",
      });
      const version = JSON.parse(pkg).version;
      if (!isReleaseVersion(version)) {
        throw new Error("missing version");
      }
      fetchedVersion = version;
    } catch {
      throw new Error("Update stopped: could not read the version of the fetched release.");
    }
    assertNotDowngrade(before, fetchedVersion);
  }

  const setupDir = path.join(installDir, "packages/setup-cli");
  const installRuntimeDeps = (lockfileChanged) => {
    // Reinstall after a lockfile change, and also when package.json deps are
    // missing (e.g. yaml added while git still reports no lockfile diff, or an
    // already-current checkout whose node_modules lagged a previous pull).
    const missing = exists(setupDir) && !runtimeDepsPresent(setupDir);
    if ((!lockfileChanged && !missing) || !exists(setupDir)) {
      return;
    }
    infoFn("Installing dependencies...");
    try {
      installRuntimeDepsWithNpm(execFile, setupDir);
    } catch (error) {
      throw new Error(`Update failed: could not install dependencies (${error.message}). Re-run the installer.`);
    }
  };

  if (beforeHash && beforeHash === targetHash) {
    infoFn(`Already up to date${before ? ` (v${before})` : ""}.`);
    installRuntimeDeps(false);
    await finalize(home, installDir);
    await printNotes({
      home,
      fromVersion: "",
      toVersion: before,
      installDir,
    });
    return;
  }

  // The registry was loaded from the currently running revision. Capture that
  // adapter before reset so restoration cannot switch to newly fetched code.
  // Claude-off preflight only applies when upgrading from FireConnect < 0.9.0.
  const oldClaudeAdapter = getClaudeAdapter();
  const claudePreflight = await preflight({
    home,
    adapter: oldClaudeAdapter,
    input,
    installedVersion: before,
  });
  if (!claudePreflight.proceed) {
    infoFn("Update cancelled.");
    return;
  }

  try {
    execFile(gitCommand, ["-C", installDir, "reset", "--hard", targetHash], { stdio: "pipe" });
  } catch (error) {
    const detail = error.stderr?.toString().trim() ?? error.message;
    throw new Error(`Update failed: ${detail}`);
  }

  const afterHash = targetHash;
  const after = await readVersion(installDir);

  // Reinstall runtime dependencies after the pull — a new release may have
  // added/changed deps (e.g. yaml). Skip npm when the lockfile is unchanged
  // *and* every package.json dependency is already on disk.
  const lockfileRel = "packages/setup-cli/package-lock.json";
  let depsChanged = true;
  if (beforeHash && afterHash) {
    try {
      execFile(gitCommand, ["-C", installDir, "diff", "--quiet", beforeHash, afterHash, "--", lockfileRel], { stdio: "ignore" });
      depsChanged = false; // exit 0 => no diff
    } catch {
      depsChanged = true; // non-zero => diff (or git error) => install
    }
  }
  installRuntimeDeps(depsChanged);

  // Finalize first: it runs the rename and the harness migrations the new
  // version needs. Only once it completes is the update done, so success
  // and the release notes print after it, not before.
  await finalize(home, installDir);

  if (!claudePreflight.restored) {
    if (before && after && before !== after) {
      successFn(`Updated v${before} → v${after}.`);
    } else {
      successFn(`Nexus CLI updated successfully${after ? ` (v${after})` : ""}.`);
    }
  }

  await printNotes({
    home,
    fromVersion: before,
    toVersion: after,
    installDir,
  });

  if (claudePreflight.restored) {
    log("Update complete. Your original Claude Code settings were restored.");
    log(`To reconnect with Nexus CLI v${after || before || "unknown"}:\n  nexus claude`);
  }
}

async function removePath(pathToRemove) {
  try {
    await rm(pathToRemove, { recursive: true, force: true });
    return null;
  } catch (error) {
    if (error.code === "ENOENT") {
      return null;
    }
    return { path: pathToRemove, message: error.message };
  }
}

/**
 * Restore one harness's pre-Nexus config. Interactive uninstall calls
 * this per harness (without `force`) so Cursor/VS Code get the interactive
 * "quit the IDE" wait via their own `prepareOff`; non-interactive uninstall
 * passes `force: true` to skip the wait (CI/scripts). Errors are collected,
 * not thrown, so one harness failing doesn't abort the rest.
 *
 * `quiet` silences the harness's own restored/unchanged + restart-hint lines
 * (see `engineOff`) so the interactive checklist is the only narration; the
 * outcome is still returned so the checklist can say what actually happened.
 *
 * @param {import("../../harness/types.mjs").HarnessContext} ctx
 * @param {string} home
 * @param {string} harnessId
 * @param {boolean} force
 * @param {{ quiet?: boolean }} [opts]
 * @returns {Promise<{
 *   ok: boolean,
 *   outcome?: "restored" | "stripped" | "none",
 *   error?: { harnessId: string, label: string, message: string },
 * }>}
 */
async function restoreHarness(ctx, home, harnessId, force, { quiet = false } = {}) {
  const adapter = getHarness(harnessId);
  const offCtx = {
    ...ctx,
    home,
    settingsPath: "",
    configPath: "",
    dataDir: "",
    force,
    quiet,
    restoreAllVscodeProfiles: harnessId === HARNESS.VSCODE,
    removeCustomCodexRateHooks: harnessId === HARNESS.CODEX,
  };
  try {
    const outcome = await adapter.off(offCtx);
    return { ok: true, outcome };
  } catch (error) {
    return {
      ok: false,
      error: { harnessId, label: adapter.label, message: error.message },
    };
  }
}

/**
 * Refuse to install an older version than the one running: a stale mirror or a
 * tampered response must not roll a machine back to a release with known bugs.
 * @param {string} installed
 * @param {string} candidate
 */
function assertNotDowngrade(installed, candidate) {
  if (installed && candidate && compareVersions(candidate, installed) < 0) {
    throw new Error(
      `Update stopped: the available version (v${candidate}) is older than the installed one (v${installed}). `
      + "To install an older version on purpose, re-run the installer.",
    );
  }
}

/**
 * Top-level paths an install owns: the CLI checkout, the launchers, and the
 * data directory, plus a pre-rename ~/.fireconnect an unfinished move left
 * behind. The whole data directory comes last so
 * nothing is left behind (update-check.json, key-storage.json, plaintext
 * .api-key fallback), and after the launchers so a failure removing it doesn't
 * skip them.
 * @param {string} home
 */
async function installFootprint(home) {
  const asideDirs = setAsideDirs(home);
  return [
    path.join(home, DATA_DIRNAME, "cli"),
    ...await ownedLaunchers(home),
    path.join(home, DATA_DIRNAME),
    path.join(home, LEGACY_DATA_DIRNAME),
    ...asideDirs,
  ];
}

function unrecordedLegacyAside(home, recordedAsideDirs = setAsideDirs(home)) {
  const filePath = path.join(home, LEGACY_ASIDE_DIRNAME);
  if (recordedAsideDirs.includes(filePath)) {
    return { looksNexus: false, keyFiles: [] };
  }
  try {
    const info = lstatSync(filePath);
    if (!info.isDirectory() || info.isSymbolicLink()) {
      return { looksNexus: false, keyFiles: [] };
    }
    const entries = readdirSync(filePath);
    const looksNexus = entries.some((entry) => NEXUS_STRONG_FILENAMES.includes(entry)
      || entry.startsWith(".secret-memory-"));
    if (!looksNexus) {
      return { looksNexus: false, keyFiles: [] };
    }
    const keyFiles = [];
    for (const entry of entries) {
      if (entry !== ".api-key" && entry !== ".secret-memory" && !entry.startsWith(".secret-memory-")) {
        continue;
      }
      const keyFile = path.join(filePath, entry);
      try {
        if (lstatSync(keyFile).isFile()) {
          keyFiles.push(keyFile);
        }
      } catch {
        // Ignore entries removed while the directory was inspected.
      }
    }
    return { looksNexus: true, keyFiles };
  } catch {
    return { looksNexus: false, keyFiles: [] };
  }
}

/**
 * Shared tail: remove the shell env hook, stored secret, and the remaining
 * top-level Nexus files (config, CLI launcher, launcher symlink, the
 * final `~/.nexus` sweep). Per-harness data dirs are deleted earlier in
 * the interactive path; in the non-interactive path they're included here.
 *
 * @param {string} home
 * @param {boolean} removeCatalog
 * @param {{
 *   skipPerHarnessDirs?: Set<string>,
 *   reportStep?: (label: string) => Promise<void> | void,
 *   cleanupPaths?: typeof removeUninstallPaths,
 *   readInstallRecord?: (home: string) => Promise<object | null>,
 *   removePathEntry?: (dir: string) => Promise<unknown>,
 *   removeProfileHook?: (home: string) => Promise<boolean>,
 *   entryPath?: string,
 * }} [opts]  `skipPerHarnessDirs`: harness dirs already removed by the
 *   interactive path (the non-interactive path removes all). Interactive runs
 *   only reach this function when every restore succeeded, so the skip set holds
 *   the harnesses that were on; the unskipped entries clean up dirs left behind
 *   by harnesses that were already off. `reportStep`: called after each
 *   cleanup step so the interactive path can tick a checklist.
 * @returns {Promise<{ path: string, message: string }[]>} removal failures
 */
async function removeFireConnectFiles(home, removeCatalog, {
  skipPerHarnessDirs, reportStep, cleanupPaths = removeUninstallPaths,
  readInstallRecord = readWindowsInstallRecord,
  removePathEntry = removeUserPathEntry,
  removeProfileHook = removePowerShellHook,
  entryPath = process.argv[1],
} = {}) {
  const aside = unrecordedLegacyAside(home);

  // The Windows install record lives under ~/.nexus, so read it BEFORE the
  // install root is deleted. The recorded PATH entry is removed here, in the
  // main process — never in the deferred worker. removeUserPathEntry drops
  // only an exact case-insensitive match, keeps every other entry and its
  // order, and broadcasts WM_SETTINGCHANGE.
  let record = null;
  try {
    record = await readInstallRecord(home);
  } catch {
    record = null;
  }
  if (record && typeof record.pathEntry === "string" && record.pathEntry !== "") {
    await removePathEntry(record.pathEntry).catch(() => {});
  }

  await removeShellEnvHook(home).catch(() => {});
  await reportStep?.("Shell environment hook");

  if (process.platform === "win32") {
    // Remove the managed marker block from $PROFILE.CurrentUserAllHosts only;
    // every other line stays byte-identical.
    await removeProfileHook(home).catch(() => {});
    await reportStep?.("PowerShell profile hook");
  }

  await deleteSecret(home);
  await reportStep?.("Stored API key");

  const perHarnessDirs = Object.values(HARNESS_DATA_DIR)
    .filter((dir) => !skipPerHarnessDirs?.has(dir));

  const pathsToRemove = [
    ...perHarnessDirs.map((dir) => path.join(home, dir)),
    ...(removeCatalog ? [path.join(home, CODEX_CATALOG_RELATIVE_PATH)] : []),
    globalConfigPath(home),
    ...await installFootprint(home),
    // npm-global shims of this package only; content-verified, so another
    // package's shim is never removed.
    ...await ownedNpmShims(entryPath),
  ];

  // Recorded Windows launchers: remove the recorded files. The launcher dir is
  // removed only when it holds nothing but recorded launchers — a dir with
  // another file stays. When the whole dir is ours it is deferred, because a
  // .cmd this process was launched from stays locked until exit; the deferred
  // worker then removes the dir (and the files inside it) after exit.
  const deferPaths = [];
  if (record && typeof record.launcherDir === "string" && record.launcherDir !== "" && Array.isArray(record.launchers)) {
    const launcherFiles = record.launchers
      .filter((name) => typeof name === "string" && name !== "" && !name.includes("/") && !name.includes("\\"))
      .map((name) => path.join(record.launcherDir, name));
    if (launcherFiles.length > 0) {
      let entries = [];
      try {
        entries = await readdir(record.launcherDir);
      } catch {
        entries = [];
      }
      const onlyRecorded = entries.every((name) => launcherFiles.includes(path.join(record.launcherDir, name)));
      if (onlyRecorded) {
        pathsToRemove.push(record.launcherDir);
        deferPaths.push(record.launcherDir);
      } else {
        pathsToRemove.push(...launcherFiles);
        deferPaths.push(...launcherFiles);
      }
    }
  }

  const { failures: removalFailures, deferred } = await cleanupPaths(home, pathsToRemove, { deferPaths });
  if (aside.looksNexus) {
    if (aside.keyFiles.length > 0) {
      const keyFileNames = aside.keyFiles.map((keyFile) => path.basename(keyFile)).join(", ");
      console.log(`Left ~/.nexus-pre: it looks like a backup from an older Nexus version and still holds stored keys (${keyFileNames}). Delete it yourself if you don't need it.`);
    } else {
      console.log("Left ~/.nexus-pre: it looks like a backup from an older Nexus version. Delete it yourself if you don't need it.");
    }
  }
  if (deferred.length > 0) {
    console.log("Nexus CLI files and the Windows launcher are scheduled for removal after this process exits.");
  }
  await reportStep?.("Nexus CLI files", deferred.length > 0 ? "after exit" : "removed");
  return removalFailures;
}

/**
 * Uninstall is mostly instant, which makes the checklist flash past in one
 * frame — the user can't tell what was restored. A short beat between steps
 * makes it legible. Interactive runs only; skipped under NEXUS_TEST so
 * suites don't pay for it.
 * @param {boolean} interactive
 * @param {number} [ms]
 */
async function pace(interactive, ms = 220) {
  if (!interactive || process.env.NEXUS_TEST === "1") {
    return;
  }
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Reported when a harness could not be restored, so uninstall stopped before
 * removing Nexus. Harnesses restored earlier in the run stay restored —
 * that is the desired end state for them — so the message says so rather than
 * claiming nothing happened.
 * @param {{ harnessId: string, label: string, message: string }[]} offErrors
 * @param {string[]} restoredLabels  harnesses already restored in this run
 */
function printUninstallAborted(offErrors, restoredLabels, { interactive = true } = {}) {
  console.log("");
  console.log("  Stopped before removing Nexus CLI.");
  console.log("");
  for (const { label, message } of offErrors) {
    console.log(`  ${label} could not be restored:`);
    console.log(`    ${message}`);
  }
  if (restoredLabels.length > 0) {
    console.log("");
    console.log(`  Already restored, and left that way: ${restoredLabels.join(", ")}.`);
  }
  console.log("");
  console.log("  Nexus CLI is still installed and your backups are intact, so it");
  console.log("  is safe to resolve the above and run the same command again:");
  console.log(`    ${accent(`${CLI_NAME} uninstall`)}`);
  console.log("");
  if (!interactive) {
    return;
  }
  console.log("  To skip waiting on an editor (a running editor may overwrite");
  console.log("  the restore):");
  console.log(`    ${accent(`${CLI_NAME} uninstall --force`)}`);
  console.log("");
}

/**
 * Parting message after a clean uninstall. Nexus edits the user's tools,
 * so the important line is "your originals are back" — the send-off is warm
 * but the actionable facts (restart, how to come back) come first.
 * @param {string[]} restoredLabels
 */
function printFarewell(restoredLabels) {
  console.log("");
  if (restoredLabels.length > 0) {
    console.log(`  Your original settings are back in ${restoredLabels.join(", ")}.`);
    console.log("  Restart anything still open to pick them up.");
  } else {
    console.log("  No harness settings were touched, so there is nothing to restore.");
  }
  console.log("");
  console.log("  Sad to see you go! If something pushed you away, we'd like to know:");
  console.log(`    ${accent("https://github.com/fw-ai-external/nexus-cli/issues")}`);
  console.log("");
  console.log("  Reinstall anytime:");
  console.log(`    ${accent("curl -fsSL https://nexus.fireworks.ai/install.sh | bash")}`);
  console.log("");
}

/**
 * Print the final uninstall summary.
 * @param {{ offErrors: { harnessId: string, label: string, message: string }[], removalFailures: { path: string, message: string }[] }} state
 */
function printUninstallSummary({ offErrors, removalFailures }) {
  const hasErrors = offErrors.length > 0 || removalFailures.length > 0;
  if (!hasErrors) {
    console.log("Nexus CLI has been uninstalled. Restart any running harnesses (Claude Code, OpenCode, Codex, Pi, Cursor, VS Code, Copilot, DeepSeek Harness, Hermes Agent) to fully apply.");
    return;
  }
  for (const { harnessId, label, message } of offErrors) {
    console.error(`Warning: failed to restore ${harnessId}: ${message}`);
    console.error(`Restart ${label} manually to clear any Fireworks settings.`);
  }
  if (removalFailures.length > 0) {
    console.error("Nexus CLI uninstall completed with file removal errors:");
    for (const { path: failedPath, message } of removalFailures) {
      console.error(`  ${failedPath}: ${message}`);
    }
  } else {
    console.log("Nexus CLI files removed. Restart any running harnesses to fully apply.");
  }
  process.exitCode = 1;
}

/**
 * Uninstall Nexus: restore each enabled harness's pre-Nexus
 * config, then remove Nexus's own files.
 *
 * Interactive (TTY, no --force): restore harnesses one by one as a checklist.
 * Cursor/VS Code get the interactive "quit the IDE" wait (their `prepareOff`
 * calls `ensureCursorStopped`/`ensureVscodeStopped`); file-based harnesses
 * restore immediately. Each harness's data dir is deleted right after its
 * `off` succeeds, so a later failure never leaves restore unrecoverable.
 *
 * Non-interactive (no TTY, or --force): force-restore every harness without
 * waiting (CI/scripts), then batch-remove all files unless a restore failed.
 *
 * --force-cleanup (or NEXUS_FORCE_UNINSTALL=1) skips only the loaded-module
 * check when it cannot run (e.g., tasklist-only inspection). It never
 * bypasses a proven blocker, and --force never skips process checks.
 *
 * @param {import("../../harness/types.mjs").HarnessContext} ctx
 */
export async function runUninstallCommand(ctx, { cleanupPaths = removeUninstallPaths, checkProcesses = assertWindowsUninstallSafe } = {}) {
  const home = ctx.home || resolveHomeDirOrEmpty(process.env, process.platform);
  if (!home) {
    throw new Error("HOME is not set; uninstall requires HOME to be set.");
  }
  if (ctx.homeFromFlag) {
    throw new Error("uninstall does not support --home");
  }
  if (ctx.settingsPath || ctx.configPath || ctx.dataDir) {
    throw new Error("uninstall does not support path overrides");
  }

  // --force-cleanup (or NEXUS_FORCE_UNINSTALL=1) allows uninstalling when the
  // loaded-module check cannot run. It never bypasses a proven blocker.
  const forceCleanup = Boolean(ctx.forceCleanup) || process.env.NEXUS_FORCE_UNINSTALL === "1";
  let cleanupWarningShown = false;
  const warnCleanupSkipped = (detail) => {
    if (cleanupWarningShown) return;
    cleanupWarningShown = true;
    console.warn(`Warning: --force-cleanup set; skipping the loaded-module check${detail}.`);
  };

  async function assertUninstallProcessesSafe() {
    let result;
    try {
      result = await checkProcesses(home);
    } catch (error) {
      // No inspection tool worked: fail closed and name the failed tools.
      if (Array.isArray(error?.failures) || error?.tool) {
        const failed = (Array.isArray(error?.failures) ? error.failures : [{ tool: error.tool, reason: error.message }])
          .map((failure) => `${failure.tool}: ${failure.reason}`)
          .join("; ");
        throw new Error(`Cannot safely uninstall Nexus CLI: Windows process inspection is unavailable. Failed tools: ${failed}. Quit Nexus Desktop and any other Nexus CLI processes, then rerun \`nexus uninstall\`. Uninstall stopped before file cleanup.`);
      }
      if (error?.code === "MODULE_INSPECTION_UNAVAILABLE") {
        if (!forceCleanup) {
          throw new Error(`${error.message} Loaded-module inspection is unavailable. Pass --force-cleanup (or set NEXUS_FORCE_UNINSTALL=1) to skip this check.`);
        }
        warnCleanupSkipped(" (module inspection failed)");
        return;
      }
      throw error;
    }
    // Only tasklist worked: managed image names were checked, but loaded
    // modules could not be. Refuse unless the user opts out explicitly.
    if (result && result.moduleInspection === false) {
      if (!forceCleanup) {
        throw new Error("Cannot safely uninstall Nexus CLI: loaded-module inspection is unavailable (only tasklist succeeded). Quit Nexus Desktop and any other Nexus CLI processes, then rerun `nexus uninstall`, or pass --force-cleanup (or set NEXUS_FORCE_UNINSTALL=1) to continue without this check.");
      }
      warnCleanupSkipped(" (tasklist-only scan)");
    }
  }

  await assertUninstallProcessesSafe();

  const harnessIds = await listHarnessIdsToRestore(ctx, home);
  // Interactive only when stdin is a TTY and the user didn't pass --force.
  // This mirrors `ensureIdeStopped`'s own TTY gate, so the two stay consistent:
  // a non-TTY (CI/pipe) keeps the historical force-restore-all behavior.
  const interactive = Boolean(process.stdin.isTTY) && !ctx.force;

  const offErrors = [];
  const removedHarnessDirs = new Set();

  const restoredLabels = [];

  if (interactive) {
    if (harnessIds.length === 0) {
      // No harness is on, but Nexus itself may still be
      // installed (CLI launcher, ~/.nexus, stored key). Don't bail —
      // fall through to file removal. Only say "not installed" when there
      // are no harnesses AND no Nexus files on disk.
      if (!(await installFootprint(home)).some((file) => existsSync(file))) {
        console.log("Nexus CLI is not installed.");
        return;
      }
    }

    console.log("");
    console.log(`  Uninstalling ${accent("Nexus CLI")}`);

    if (harnessIds.length > 0) {
      console.log("");
      console.log("  Restoring your harnesses");
      // Pad labels so the ✓ column lines up regardless of name length.
      const width = Math.max(...harnessIds.map((id) => getHarness(id).label.length));

      for (const harnessId of harnessIds) {
        const adapter = getHarness(harnessId);
        const label = adapter.label.padEnd(width);
        // No spinner here. `off` narrates on stdout itself (and Cursor/VS Code
        // may print an interactive "quit the IDE" prompt), and a spinner
        // rewriting the current line collides with both. `quiet` silences the
        // harness's own restored/restart lines so this checklist is the single
        // source of narration; the prompt, which the user must see, still prints.
        const result = await restoreHarness(ctx, home, harnessId, false, { quiet: true });

        if (result.ok) {
          const touched = result.outcome === "restored" || result.outcome === "stripped";
          console.log(`    ${checkGlyph()} ${label}  ${touched ? "restored" : "wasn't connected"}`);
          if (touched) {
            restoredLabels.push(adapter.label);
          }
          // Delete this harness's data dir now that restore is confirmed, so
          // the backup only goes away once `off` has succeeded.
          const dir = HARNESS_DATA_DIR[harnessId];
          if (dir) {
            await removePath(path.join(home, dir));
            removedHarnessDirs.add(dir);
          }
        } else {
          offErrors.push(result.error);
          // Data dir deliberately kept — see the abort below, which stops
          // before any destructive cleanup so this backup stays usable.
          console.log(`    ${red(symbols.fail)} ${label}  could not be restored — ${result.error.message}`);
        }
        await pace(interactive);
      }
    }
  } else {
    // Non-interactive: force-restore every harness without waiting.
    for (const harnessId of harnessIds) {
      const result = await restoreHarness(ctx, home, harnessId, true);
      if (!result.ok) {
        offErrors.push(result.error);
        console.error(`Warning: failed to restore ${harnessId}: ${result.error.message}`);
        console.error(`Restart ${result.error.label} manually to clear any Fireworks settings.`);
      }
    }
  }

  if (offErrors.length === 0 && !harnessIds.includes(HARNESS.CODEX)) {
    const defaultConfigPath = codexConfigPath(home);
    const dataDir = codexDataDir(home);
    try {
      await removeCodexRateHookWithBestBackup(defaultConfigPath, { home, dataDir });
      await removeCustomCodexRateHooks(home, {
        defaultConfigPath,
        dataDir,
      });
    } catch (error) {
      const adapter = getHarness(HARNESS.CODEX);
      offErrors.push({ harnessId: HARNESS.CODEX, label: adapter.label, message: error.message });
    }
  }

  // A harness that failed to restore is still routed through Fireworks, and its
  // backup under ~/.nexus/<id> is the only way back. Stop before any
  // destructive cleanup so that backup — plus the config and the CLI needed to
  // use it — survives for a retry. The most likely trigger is the user
  // declining to quit Cursor; deleting their backup in response to "no" would
  // be indefensible. Non-interactive and --force runs stop too: they already
  // force past the IDE guard, so a failure here is a real restore error, and
  // deleting the backup would leave the harness routed with no way back.
  if (offErrors.length > 0) {
    printUninstallAborted(offErrors, restoredLabels, { interactive });
    process.exitCode = 1;
    return;
  }

  // Codex catalog: keep it if codex `off` failed, or if the restored config
  // still references the Fireworks catalog (otherwise `codex off` would 404).
  const codexOffFailed = offErrors.some((error) => error.harnessId === HARNESS.CODEX);
  let removeCatalog = !codexOffFailed;
  if (removeCatalog) {
    try {
      const raw = await readFile(codexConfigPath(home), "utf8");
      if (snapshotReferencesFireworksCatalog(raw)) {
        removeCatalog = false;
      }
    } catch (error) {
      if (error.code !== "ENOENT") {
        throw error;
      }
    }
  }

  if (interactive) {
    console.log("");
    console.log("  Cleaning up");
  }

  const cleanupWidth = "Shell environment hook".length;
  await assertUninstallProcessesSafe();
  const removalFailures = await removeFireConnectFiles(home, removeCatalog, {
    cleanupPaths,
    skipPerHarnessDirs: interactive ? removedHarnessDirs : undefined,
    reportStep: interactive
      ? async (label, state = "removed") => {
        console.log(`    ${checkGlyph()} ${label.padEnd(cleanupWidth)}  ${state}`);
        await pace(interactive, 160);
      }
      : undefined,
  });

  // Optional HKCU uninstall entry: removed here in the main process, and only
  // when file cleanup fully succeeded — a failed cleanup leaves the app in
  // place, so the entry must stay. Best effort; never fails the uninstall.
  if (removalFailures.length === 0) {
    await removeWindowsUninstallEntry().catch(() => {});
  }

  if (interactive && removalFailures.length === 0 && offErrors.length === 0) {
    printFarewell(restoredLabels);
    return;
  }

  printUninstallSummary({ offErrors, removalFailures });
}

/**
 * @param {import("../parse-args.mjs").parseCli extends Function ? ReturnType<import("../parse-args.mjs").parseCli> : never} parsed
 */
export async function runGlobalCommand(parsed) {
  const { command, ctx } = parsed;

  if (command === "help") {
    printHelp(parsed.helpTopic ?? "");
    return;
  }

  if (command === "launcher") {
    const { runLauncherCommand } = await import("./launcher.mjs");
    await runLauncherCommand(ctx);
    return;
  }

  if (command === "internal") {
    const { runInternalCommand } = await import("./launcher.mjs");
    await runInternalCommand(parsed.internalSubcommand, ctx);
    return;
  }

  if (command === "login" || command === "logout") {
    const { runLoginCommand, runLogoutCommand } = await import("./login.mjs");
    await (command === "login" ? runLoginCommand(ctx) : runLogoutCommand(ctx));
    return;
  }

  if (command === "status") {
    const { runStatusCommand } = await import("./status.mjs");
    await runStatusCommand(ctx);
    return;
  }

  if (command === "usage-data") {
    const { runUsageDataCommand } = await import("./usage-data.mjs");
    await runUsageDataCommand(ctx);
    return;
  }

  if (command === "harnesses") {
    await runHarnessesCommand(ctx);
    return;
  }

  if (command === "model" && parsed.modelSubcommand === "list") {
    await runGlobalModelListCommand(ctx);
    return;
  }

  if (command === "configure") {
    await runConfigureCommand(ctx);
    return;
  }

  if (command === "auto") {
    await runAutoCommand(ctx);
    return;
  }

  if (command === "key") {
    const { runKeyCommand } = await import("./key.mjs");
    await runKeyCommand(ctx, parsed.keySubcommand);
    return;
  }

  if (command === "update") {
    await runUpgradeCommand({ home: ctx.home });
    return;
  }

  if (command === "banner") {
    runBannerCommand();
    return;
  }

  if (command === "finalize-install") {
    await runFinalizeInstallCommand(ctx);
    return;
  }

  if (command === "version") {
    runVersionCommand(ctx);
    return;
  }

  if (command === "uninstall") {
    await runUninstallCommand(ctx);
    return;
  }

  throw new Error(`Unknown global command: ${command}`);
}
