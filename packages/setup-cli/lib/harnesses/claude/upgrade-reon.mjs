/**
 * After an upgrade, re-run `nexus claude on` when Claude Code's settings.json
 * still holds the Fireworks key and the upgrade runs with
 * NEXUS_CLAUDE_KEY_HELPER=1, when Nexus's apiKeyHelper moved (a reinstall can
 * change the Node or CLI path, and Claude Code would fail to get the key), or
 * when a helper install must go back to the header. Only the default
 * settings file: a `--settings-path` copy changes on its next `on`.
 */
import { existsSync } from "node:fs";
import { isEnabledFireworksHarness, readGlobalConfig } from "../../config/global-config.mjs";
import { fireworksKeyFromCustomHeaders } from "../../firerouter/custom-headers.mjs";
import { HARNESS } from "../../harness/id.mjs";
import { readJsonIfExists } from "../../io/json.mjs";
import { isFireworksShapedKey } from "../../keys/key-type.mjs";
import { providerStatePath, providerStatusFromEnv, resolveDataDir, userSettingsPath } from "./core.mjs";
import { isNativeClaudeCredential, isNexusApiKeyHelper } from "./env-key.mjs";
import {
  claudeAiLoginPresent,
  claudeKeyHelperBlocker,
  claudeKeyHelperCommand,
  claudeKeyHelperOptIn,
  claudeKeyHelperOverSignIn,
  claudeKeyHelperParts,
  claudeSettingsUseNexusKeyHelper,
  planClaudeKeyHelper,
} from "./key-helper.mjs";

export const CLAUDE_KEY_HELPER_NOTE =
  "Removed your Fireworks key from Claude Code's settings.json: Claude Code now gets it from Nexus's "
  + "key store through `nexus key export` when it needs it. Restart Claude Code to pick it up.";

export const CLAUDE_KEY_HELPER_MOVED_NOTE =
  "Pointed Claude Code's Fireworks key lookup at the updated Nexus. Restart Claude Code to pick it up.";

export const CLAUDE_KEY_HELPER_REVERTED_NOTE =
  "Put the Fireworks key back in Claude Code's settings.json: NEXUS_CLAUDE_KEY_HELPER=0 is set, or Nexus's "
  + "key lookup would take over from Claude Code's claude.ai sign-in or an Anthropic credential it now uses. "
  + "Restart Claude Code to pick it up.";

export const CLAUDE_KEY_HELPER_FALLBACK_NOTE =
  "Couldn't confirm Claude Code can get your Fireworks key from Nexus's key store, so the key is in "
  + "Claude Code's settings.json again. Run `nexus claude on` to try again; it says what stopped it.";

export const CLAUDE_KEY_HELPER_KEY_REMOVED_NOTE =
  "Removed the Anthropic key from Claude Code's settings.json: Claude Code sent it to Fireworks in place of "
  + "the Fireworks key Nexus's key lookup supplies. Restart Claude Code to pick it up.";

export const CLAUDE_KEY_HELPER_FAILURE =
  "Couldn't update how Claude Code gets your Fireworks key. Run nexus claude.";

/** @param {unknown} value */
function nativeCredential(value) {
  return isNativeClaudeCredential(value) ? String(value).trim() : "";
}

/**
 * Whether the configured helper runs the same export as the one `on` would
 * write now: the same form (an older Nexus wrote the Node directly; it is
 * re-pointed through the node finder), the same finder script text (a later
 * Nexus may change it), and the same entry script, home and arguments.
 * Which Node it names is left alone while it exists, so an upgrade under
 * another Node doesn't flip it back and forth; once that Node is gone it is
 * re-pointed (Claude Code's finder would cope, but the Ultra-fast mod runs
 * the recorded Node itself).
 * @param {string} configured
 * @param {string} current
 */
function sameKeyHelper(configured, current) {
  const a = claudeKeyHelperParts(configured);
  const b = claudeKeyHelperParts(current);
  if (!a || !b || a.finder !== b.finder || a.script !== b.script) return false;
  if (a.entry.length !== b.entry.length || a.entry.some((arg, i) => arg !== b.entry[i])) return false;
  return existsSync(a.node);
}

/**
 * The note a re-`on` would earn, or "" when Claude Code needs none. Mirrors
 * the checks `on` makes (planClaudeKeyHelper) from the current settings: a
 * key still in the header moves to the helper when opted in, a moved helper
 * is re-pointed, and a helper that is opted out or would now outrank an
 * Anthropic key Claude Code uses goes back to the header, and so does one
 * whose helper was removed or replaced by the user's own (or it is set up
 * again, when opted in and removed). Never rejects.
 * @param {string} home
 * @param {{ plan?: typeof planClaudeKeyHelper, command?: typeof claudeKeyHelperCommand, blocker?: typeof claudeKeyHelperBlocker }} [deps]
 */
export async function claudeKeyHelperReonReason(home, {
  plan = planClaudeKeyHelper,
  command = claudeKeyHelperCommand,
  blocker = claudeKeyHelperBlocker,
  loginPresent = claudeAiLoginPresent,
} = {}) {
  try {
    const settings = await readJsonIfExists(userSettingsPath(home));
    const env = settings.env ?? {};
    if (providerStatusFromEnv(env) !== "fireworks") return "";
    const state = await readJsonIfExists(providerStatePath(resolveDataDir({ home })));
    const optIn = claudeKeyHelperOptIn(settings, state);
    const overSignIn = claudeKeyHelperOverSignIn(state);
    // The credentials in the settings now: one added next to the helper
    // outranks it, so Claude Code would send that instead of the Fireworks key.
    const liveAuth = {
      anthropicApiKey: nativeCredential(env.ANTHROPIC_API_KEY),
      anthropicAuthToken: nativeCredential(env.ANTHROPIC_AUTH_TOKEN),
    };
    if (isNexusApiKeyHelper(settings.apiKeyHelper, state)) {
      if (blocker({ current: optIn, nativeAuth: { ...liveAuth, nativeApiKeyHelper: null }, settings, state })
        || (!overSignIn && await loginPresent(home, { settingsPath: userSettingsPath(home) }))) {
        return CLAUDE_KEY_HELPER_REVERTED_NOTE;
      }
      // A key still in the header next to the helper (a partial migration or
      // an edit): the re-`on` rewrites the header without it.
      if (isFireworksShapedKey(fireworksKeyFromCustomHeaders(env.ANTHROPIC_CUSTOM_HEADERS))) {
        return CLAUDE_KEY_HELPER_NOTE;
      }
      return sameKeyHelper(settings.apiKeyHelper, command(home)) ? "" : CLAUDE_KEY_HELPER_MOVED_NOTE;
    }
    const key = fireworksKeyFromCustomHeaders(env.ANTHROPIC_CUSTOM_HEADERS);
    // Set up with Nexus's helper, which is now gone or replaced by the user's
    // own: no Fireworks key goes anywhere, or their helper's credential goes
    // to Fireworks. The re-`on` sets the helper up again, or puts the key
    // back in the header next to their helper.
    if (state.authMode === "apiKeyHelper" && !isFireworksShapedKey(key)) {
      const ownHelper = typeof settings.apiKeyHelper === "string" && settings.apiKeyHelper.trim() !== "";
      return optIn && !ownHelper ? CLAUDE_KEY_HELPER_MOVED_NOTE : CLAUDE_KEY_HELPER_REVERTED_NOTE;
    }
    // Opted in (now, or saved by an earlier `on` a credential stopped).
    if (!optIn) return "";
    if (!isFireworksShapedKey(key)) return "";
    const { command: helper } = await plan({
      home,
      effectiveKey: key,
      nativeAuth: {
        ...liveAuth,
        nativeApiKeyHelper: typeof settings.apiKeyHelper === "string" ? settings.apiKeyHelper : null,
      },
      current: optIn,
      overSignIn,
      settings,
      state,
      settingsPath: userSettingsPath(home),
    });
    return helper ? CLAUDE_KEY_HELPER_NOTE : "";
  } catch {
    return "";
  }
}

/**
 * Re-run `nexus claude on` for {@link claudeKeyHelperReonReason}, then say
 * what the settings ended up as, since `on` decides again: the reason's note
 * when it did what that says; when a move to the helper ended on the header
 * (the helper didn't print the key this time), that the key is back in
 * settings.json; and when a return to the header kept the helper (`on`
 * removed an Anthropic key it doesn't keep), that the key was removed.
 * Never throws.
 * @param {string} home
 * @param {{ run?: (route: unknown, ctx: Record<string, unknown>) => Promise<unknown>, reason?: typeof claudeKeyHelperReonReason }} [deps]
 * @returns {Promise<string[]>}
 */
export async function reapplyClaudeKeyHelperOnUpgrade(home, { run, reason = claudeKeyHelperReonReason } = {}) {
  if (!home) return [];
  try {
    const { harnesses } = await readGlobalConfig(home);
    if (!isEnabledFireworksHarness(harnesses, HARNESS.CLAUDE)) return [];
    const note = await reason(home);
    if (!note) return [];
    // Loaded here: the command router imports every harness, this one included.
    const [{ parseCli }, { runHarnessCommand }] = await Promise.all([
      import("../../cli/parse-args.mjs"),
      import("../../cli/commands/harness.mjs"),
    ]);
    const { route, ctx } = parseCli(["--home", home, "claude", "on"]);
    await quietly(() => (run ?? runHarnessCommand)(route, { ...ctx, quiet: true }));
    const paths = { settingsPath: userSettingsPath(home), dataDir: resolveDataDir({ home }) };
    const usesHelper = await claudeSettingsUseNexusKeyHelper(paths);
    if (note === CLAUDE_KEY_HELPER_REVERTED_NOTE) {
      return [usesHelper ? CLAUDE_KEY_HELPER_KEY_REMOVED_NOTE : note];
    }
    return [usesHelper ? note : CLAUDE_KEY_HELPER_FALLBACK_NOTE];
  } catch {
    return [CLAUDE_KEY_HELPER_FAILURE];
  }
}

/**
 * Run `fn` with console output captured, so the re-`on` prints only the
 * upgrade's own note.
 * @param {() => Promise<unknown>} fn
 */
async function quietly(fn) {
  const { log, info } = console;
  console.log = () => {};
  console.info = () => {};
  try {
    return await fn();
  } finally {
    console.log = log;
    console.info = info;
  }
}
