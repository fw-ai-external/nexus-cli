import { stat } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { isDeepStrictEqual } from "node:util";
import {
  printAzureConnected,
  printNote,
  printHarnessRestored,
  printHarnessUnchanged,
  printHarnessOnFootnotes,
  printHarnessOnSuccess,
} from "../cli/messages.mjs";
import { assertNotFirerouterModelId, canonicalRequestedModelId } from "../fireworks/model-id.mjs";
import { assertRequestedModelServable } from "../fireworks/model-servability.mjs";
import { buildCodexCatalogFromSnapshot, filterPickerCatalogForCodex } from "../harnesses/codex/catalog.mjs";
import {
  blockedConfiguredModels,
  hasCachedCatalog,
  modelAccessReport,
  offerModelAccessSwitch,
  pickReplacementModel,
} from "../fireworks/model-access.mjs";
import { loadServerlessCatalog, preferLatestAliases } from "../fireworks/models.mjs";
import { getServerlessCatalogSnapshot } from "../fireworks/serverless-catalog-cache.mjs";
import { resolveAzureBaseUrl, resolveAzureOnApiKey } from "../fireworks/azure-core.mjs";
import { assertResolvedKeyNotRejected } from "../keys/api-key.mjs";
import { harnessCustomConfigs } from "../keys/sync.mjs";
import {
  resolveHarnessOnApiKey,
} from "../keys/harness-api-key.mjs";
import { resolveAutoProviderKeyHeaders } from "../firerouter/flag.mjs";
import {
  customPathKey,
  isHarnessEnabled,
  readGlobalConfig,
  hasHarnessCustomPath,
  readProviderSettings,
  recordHarnessCustomPath,
  removeHarnessCustomPaths,
  setHarnessEnabled,
} from "../config/global-config.mjs";
import { autoHarnessSupported, nexusProvidersHeaders } from "../config/auto-providers.mjs";
import { canonicalConfigPath, isWindowsUncPath } from "../io/safe-read.mjs";
import { reconcileShellEnvHook } from "../io/shell-env-hook.mjs";
import { resolveHarnessResidency } from "../fireworks/residency.mjs";
import { deepseekNexusProfile } from "../harnesses/deepseek/core.mjs";
import { CUSTOM_PATH_RESTORE_HARNESSES, backupRank, prefersBackupCandidate } from "./backup-rank.mjs";
import { HARNESS } from "./id.mjs";
import { assertNoDeepseekAliasBackup, canonicalDeepseekPaths, codexModelSwitchTarget, deepseekEnvironmentPathOverride, ensureHomeForHarness, harnessPathOverrides, withoutPathOverrides } from "./context.mjs";
import { DEEPSEEK_HOME_RELATIVE_DIR } from "../harnesses/deepseek/constants.mjs";
import { defineHarness } from "./types.mjs";
import { buildFireconnectTelemetryHeaders } from "../telemetry/request-headers.mjs";

/**
 * The mostly-declarative description of a harness. The engine owns the shared
 * `on`/`off` orchestration, so a new step in a flow is one edit here, not one
 * per harness; config-format work stays in the profile's hook functions.
 *
 * @typedef {Object} HarnessProfile
 * @property {import("./id.mjs").HarnessId} id
 * @property {string} label
 * @property {(ctx: import("./types.mjs").HarnessContext) => Promise<string>} resolveKey
 *   Harness-local key (used by the registry's resolveKey and, typically, fullKey).
 * @property {(ctx: import("./types.mjs").HarnessContext) => Promise<import("./types.mjs").HarnessContext>} [resolveOnContext]
 *   Resolve state-dependent defaults for `on`; the result is validated and dispatched.
 * @property {(ctx: import("./types.mjs").HarnessContext) => object} paths
 * @property {string} keyEnvRef
 * @property {{ byok?: "none"|"value", autoCatalog?: boolean, catalogByok?: boolean, customHeaderOpenaiKey?: boolean }|null} [firerouter]
 *   How the harness carries provider keys; null/omitted means it can't.
 * @property {boolean} [telemetryHeaders] Whether this harness can send static request headers.
 * @property {(ctx: import("./types.mjs").HarnessContext, paths: object) => Promise<Record<string,string>>} [readByokEnv]
 *   For `byok: "value"` harnesses: return a settingsEnv-shaped object (with
 *   ANTHROPIC_CUSTOM_HEADERS) built from BYOK keys already stored in the harness
 *   config, so a repeat `on` recovers them instead of dropping them.
 * @property {{
 *   read: (ctx: object, paths: object) => Promise<{ active: boolean, storedKey?: string, storedBaseUrl?: string, model?: string }>,
 *   enable: (args: { ctx: object, paths: object, apiKey: string, apiKeyFromFlag: boolean, baseUrl: string }) => Promise<{ model: string, baseUrl: string, apiKeyMode?: string }>,
 *   restart: (result: object) => void,
 * }} [azure] Complete Foundry capability; omitted means unsupported.
 * @property {(ctx: import("./types.mjs").HarnessContext, paths: object) => Promise<string>} [getExistingHarnessKey]
 * @property {(paths: object) => Promise<boolean>} [needsRestore]
 * @property {(ctx: import("./types.mjs").HarnessContext, paths: object) => Promise<{ apiKeyRef?: string, effectiveKey: string, reusedExistingKey?: boolean }>} [resolveOnKey]
 *   Custom `on` key resolution (default: resolveHarnessOnApiKey with keyEnvRef + getExistingHarnessKey).
 * @property {(ctx: import("./types.mjs").HarnessContext) => Promise<Array<{ slot: string, model: string }>>} [configuredModels]
 *   See HarnessAdapter.configuredModels.
 * @property {(modelId: string) => boolean} [servedOutsideCatalog]  `--model` ids this harness
 *   serves that the serverless catalog never lists (Codex's sign-in GPT models); they skip
 *   the catalog check.
 * @property {(modelId: string) => boolean} [validatesRequestedModel]
 *   Whether the profile's enable step owns validation for this model.
 * @property {(args: { ctx: object, paths: object, apiKeyRef: string, effectiveKey: string, modelId: string, residency?: string, alreadyRouted?: boolean, carriedBackup?: object | null, byokHeaders: Record<string,string>, telemetryHeaders: Record<string,string>, flags: object }) => Promise<{ model: string, modelsAdded?: string[], unverifiedSelection?: boolean, catalogWarning?: string }>} enable
 * @property {(ctx: import("./types.mjs").HarnessContext, effectiveKey: string) => Promise<void>} [envHookOn]
 * @property {(args: { ctx: object, paths: object, result: object, reusedExistingKey: boolean }) => void} [printConnected]
 *   Full success-output override (default: connected + restartHint).
 * @property {(modelId: string) => string} [displayModelId]  How the model list after
 *   `printConnected` names a model (Codex prints its FireRouter route as `firerouter`).
 * @property {(args: { ctx: object, paths: object, result: object }) => void} [restartHint]
 *   Paths let a hint name what is still running the old setup (Hermes's gateway).
 * @property {(args: { ctx: object, paths: object, wasEnabled: boolean, recreatedBackup?: object }) => Promise<"restored"|"stripped"|"unchanged">} [disable]
 * @property {(paths: object) => string} [backupPath]
 * @property {(paths: object) => Promise<string>} [inspectBackup]
 * @property {(paths: object) => Promise<object | null>} [readBackup]
 * @property {(paths: object) => Promise<boolean>} [retireBackup]
 * @property {(ctx: object) => Promise<void>} [prepareOff]  Stop the IDE before writing (Cursor/VS Code).
 * @property {boolean} [envHookOff]  Set false to skip the shell env-hook removal on `off` (Cursor/VS Code).
 * @property {(outcome: string, args: { ctx: object, paths: object }) => void} [restartHintOff]
 * Command overrides — when omitted, the engine's generic implementation is used
 * (except `status`, which is always harness-specific and required):
 * @property {(ctx: import("./types.mjs").HarnessContext) => Promise<void>} status
 * @property {(ctx: import("./types.mjs").HarnessContext) => Promise<void>} [on]
 * @property {(ctx: import("./types.mjs").HarnessContext) => Promise<void>} [off]
 * @property {(ctx: import("./types.mjs").HarnessContext) => Promise<void>} [usage]
 * @property {(ctx: import("./types.mjs").HarnessContext) => Promise<string | object | null>} [keyInUse]
 *   See HarnessAdapter.keyInUse.
 * @property {(ctx: import("./types.mjs").HarnessContext) => Promise<string>} [keyFetchProblem]
 *   See HarnessAdapter.keyFetchProblem.
 * @property {(ctx: import("./types.mjs").HarnessContext) => Promise<boolean>} [ownsRouting]
 *   See HarnessAdapter.ownsRouting.
 */

/**
 * Generic `<harness> on`: resolve the key, decide the model (explicit
 * `--model` or the harness default), build BYOK headers, write the provider
 * enabled flag, reconcile the shell env hook when needed, and print the
 * standard success output. Azure mode goes through {@link engineAzureOn}.
 * @param {HarnessProfile} profile
 * @param {import("./types.mjs").HarnessContext} ctx
 */
export async function engineOn(profile, ctx) {
  ensureHomeForHarness(ctx, profile.id);

  // FireRouter routes are retired as a selection, on the Azure path too:
  // reject before any provider config is written.
  assertNotFirerouterModelId(ctx.main ?? "");

  if (profile.azure) {
    const { provider, azure: azureConfig } = await readProviderSettings(ctx.home);
    if (ctx.azure || provider === "azure") {
      await engineAzureOn(profile, ctx, azureConfig);
      return;
    }
  }

  const rawPaths = profile.paths(ctx);
  const paths = profile.id === "deepseek" ? canonicalDeepseekPaths(rawPaths) : rawPaths;
  if (profile.id === "deepseek") await assertNoDeepseekAliasBackup(rawPaths, paths);
  const { apiKeyRef = "", effectiveKey, reusedExistingKey = false } = await resolveOnKey(profile, ctx, paths);
  // Inference URLs written below use the account's regional endpoint when it
  // has data residency; the gateway refuses the global one for it.
  const residencyState = await resolveHarnessResidency(effectiveKey, profile.id, ctx.home, {
    onNote: (line) => { if (!ctx.quiet) printNote(line); },
  });

  let modelId = canonicalRequestedModelId(ctx.main)
    || await offerAllowedModelForBlockedSelection(profile, ctx, effectiveKey);
  let byokHeaders = {};
  if (profile.firerouter?.byok === "value") {
    // Re-reading the harness's own headers keeps a provider key added by hand.
    const settingsEnv = profile.readByokEnv ? await profile.readByokEnv(ctx, paths) : {};
    byokHeaders = await resolveAutoProviderKeyHeaders({ home: ctx.home, settingsEnv });
  }

  if (!profile.servedOutsideCatalog?.(modelId) && !profile.validatesRequestedModel?.(modelId)) {
    modelId = await assertRequestedModelServable(modelId, { apiKey: effectiveKey });
  }

  // The `auto` router's provider scope (`nexus auto`) is a static header:
  // it rides the harness's header channel (BYOK headers for value harnesses,
  // telemetry headers for the rest). The gateway honors it only for `auto`,
  // so in-session model switching is safe. Unset = no header.
  const autoProviders = (await readGlobalConfig(ctx.home)).auto.providers;
  const autoHeaders = nexusProvidersHeaders(autoProviders);
  // A config at a custom path holds its own copy of the key: remember it
  // before writing it, so a key rotation re-points (or keeps the key for)
  // that copy too, even if this run dies mid-write.
  const overrides = customPathOverrides(profile, ctx, paths);
  const recordedBefore = await hasHarnessCustomPath(ctx.home, profile.id, overrides);
  const scopedProfile = profile.id === "deepseek" ? deepseekNexusProfile(paths.settingsPath) : null;
  const enablePaths = scopedProfile ? { ...paths, profile: scopedProfile } : paths;
  const targetOverridePath = overrides.settingsPath || overrides.configPath || "";
  const priorCustomPaths = targetOverridePath
    ? ((await readGlobalConfig(ctx.home).catch(() => null))?.harnesses?.[profile.id]?.customPaths ?? [])
    : [];
  const hadRecordedTargetPathBefore = Boolean(
    targetOverridePath
      && priorCustomPaths.some((entry) => {
        const entryPath = entry?.settingsPath || entry?.configPath;
        return typeof entryPath === "string" && path.resolve(entryPath) === path.resolve(targetOverridePath);
      }),
  );
  const trackBackupAssociations = CUSTOM_PATH_RESTORE_HARNESSES.has(profile.id);
  const priorRoute = trackBackupAssociations
    ? await inspectTargetRouteBeforeOn(profile, ctx, paths)
    : { routed: false, uncertain: true, carriedBackup: null };
  await recordHarnessCustomPath(ctx.home, profile.id, overrides, true);
  let result;
  try {
    result = await profile.enable({
      ctx,
      paths: enablePaths,
      apiKeyRef,
      effectiveKey,
      modelId,
      residency: residencyState.residency,
      recordedBefore: recordedBefore || hadRecordedTargetPathBefore,
      alreadyRouted: priorRoute.routed,
      carriedBackup: priorRoute.carriedBackup ?? null,
      byokHeaders: { ...byokHeaders, ...autoHeaders },
      // For a harness that applies the scope itself rather than as a header.
      autoProviders,
      telemetryHeaders: profile.telemetryHeaders
        ? { ...buildFireconnectTelemetryHeaders(profile.id), ...autoHeaders }
        : {},
    });
  } catch (error) {
    const needsRestore = async () => await profile.needsRestore?.(enablePaths) || await isHarnessRouted(profile, ctx);
    if (!recordedBefore && !await needsRestore().catch(() => true)) {
      await recordHarnessCustomPath(ctx.home, profile.id, overrides, false).catch(() => {});
    }
    throw error;
  }

  if (trackBackupAssociations && !priorRoute.routed && !priorRoute.uncertain) {
    await retireSameConfigCustomPaths(profile, ctx, paths, { keepOverrides: overrides, keepPaths: paths });
  }
  if (scopedProfile && !Object.keys(overrides).length) {
    await recordHarnessCustomPath(ctx.home, profile.id, { configPath: paths.settingsPath }, true);
  }
  await setHarnessEnabled(ctx.home, profile.id, true, "fireworks", {
    ...residencyState,
    ...(typeof result.rateHook === "boolean" ? { rateHook: result.rateHook } : {}),
  });
  if (profile.envHookOn) {
    await profile.envHookOn(ctx, effectiveKey);
  }
  // An upgrade's re-`on` reports through its own note.
  if (ctx.quiet) {
    const { unverifiedSelection, catalogWarning } = result;
    if (!unverifiedSelection && !catalogWarning) return;
    return {
      ...(unverifiedSelection && { unverifiedSelection }),
      ...(catalogWarning && { catalogWarning }),
    };
  }

  if (!autoHarnessSupported(profile.id)
    && (await readGlobalConfig(ctx.home)).auto.providers) {
    printNote(
      `Your \`nexus auto\` provider scope doesn't apply in ${profile.label}: it can't carry the scope, `
      + "so auto there runs at the default scope. Saved Anthropic and OpenAI keys aren't sent from it either.",
    );
  }

  const modelsAdded = result.modelsAdded ?? [result.model];
  const restartHint = () => profile.restartHint({ ctx, paths, result });
  if (profile.printConnected) {
    await profile.printConnected({ ctx, paths, result, reusedExistingKey });
    const displayModelId = profile.displayModelId ?? ((model) => model);
    printHarnessOnFootnotes(modelsAdded.map(displayModelId), [], restartHint, {
      primaryModel: displayModelId(result.model),
    });
    return;
  }
  await printHarnessOnSuccess({
    label: profile.label,
    model: result.model,
    modelsAdded,
    restartHint,
  });
}

/**
 * A plain re-`on` (no `--model`) keeps the harness's current model. When the
 * account's served catalog no longer lists that model (its organization's
 * Model Access policy blocks it, say), tell the user and, at a terminal, ask
 * whether to switch to an allowed one. Returns the model to select instead,
 * or "" to keep the current one. Settings are never switched without a yes.
 *
 * Picker lists aren't asked about: `on` already reconciles them with the
 * served catalog. With no cached catalog yet, offline, or with only a stale
 * or other account's catalog, nothing is compared. Never throws.
 * @param {HarnessProfile} profile
 * @param {import("./types.mjs").HarnessContext} ctx
 * @param {string} apiKey
 * @returns {Promise<string>}
 */
async function offerAllowedModelForBlockedSelection(profile, ctx, apiKey) {
  if (typeof profile.configuredModels !== "function") {
    return "";
  }
  try {
    const configured = (await profile.configuredModels(ctx)).filter((entry) => entry.slot !== "picker");
    if (!configured.length) {
      return "";
    }
    const { catalog, entries, snapshot, rawModels, accountModelIds } = await servedCatalogForOn(apiKey);
    const blocked = blockedConfiguredModels(configured, catalog, {
      servedOutsideCatalog: profile.servedOutsideCatalog,
      accountModelIds,
    });
    if (!blocked.length) {
      return "";
    }
    let candidates = entries;
    if (profile.id === "codex") {
      candidates = snapshot
        ? preferLatestAliases(filterPickerCatalogForCodex(entries, buildCodexCatalogFromSnapshot(snapshot, rawModels)))
        : [];
    }
    const replacement = pickReplacementModel(candidates, { exclude: blocked.map(({ model }) => model) });
    const switchTarget = profile.id === "codex" && replacement
      ? codexModelSwitchTarget(ctx, replacement)
      : undefined;
    const agreed = await offerModelAccessSwitch({ ctx, harnessCommand: profile.id, blocked, replacement, switchTarget });
    return agreed ? replacement : "";
  } catch {
    return "";
  }
}

/**
 * This account's served catalog for `on`'s Model Access checks: `catalog`
 * (with the `auto` row every served catalog gains) for membership, and
 * `entries`, the rows the API returned, to pick a replacement from. Empty
 * when it can't be had: nothing cached yet (a first `on`, or offline, where
 * the check must add no wait), a failed or stale load, or another account's
 * copy. Bounded by the cached-catalog budget; never throws. The one rule for
 * every harness's `on`.
 * @param {string} apiKey
 * @returns {Promise<{ catalog: import("../fireworks/models.mjs").CatalogEntry[], entries: import("../fireworks/models.mjs").CatalogEntry[], snapshot: import("../fireworks/serverless-catalog-cache.mjs").ServerlessCatalogSnapshot | null, rawModels: Array<object>, accountModelIds: string[] }>}
 */
export async function servedCatalogForOn(apiKey) {
  const none = { catalog: [], entries: [], snapshot: null, rawModels: [], accountModelIds: [] };
  if (!apiKey || !hasCachedCatalog()) {
    return none;
  }
  try {
    const { catalog, rawModels, source, accountModelIds = [] } = await loadServerlessCatalog({ apiKey, bounded: true });
    if (source === "stale") {
      return none;
    }
    const snapshot = getServerlessCatalogSnapshot();
    return { catalog, rawModels, snapshot, entries: snapshot?.entries ?? [], accountModelIds };
  } catch {
    return none;
  }
}

/**
 * The model-access part of a harness's status: its configured models compared
 * with the catalog cached under the harness's home, but only when that cache
 * belongs to the key the harness sends (otherwise `checked: false`). The key
 * comes from `keyInUse` (never prompts); a harness that fetches the key from
 * Nexus per request, or reads it from the environment, sends
 * `FIREWORKS_API_KEY` when it is set, else `activeKey` when the caller already
 * holds it. Cache only, never throws (see `modelAccessReport`).
 * @param {string | { id?: string, configuredModels?: HarnessProfile["configuredModels"], servedOutsideCatalog?: (modelId: string) => boolean, keyInUse?: (ctx: object) => Promise<unknown> }} target
 *   a harness id or adapter
 * @param {import("./types.mjs").HarnessContext} ctx
 * @param {{ activeKey?: string }} [options]
 * @returns {Promise<import("../fireworks/model-access.mjs").ModelAccessReport>}
 */
export async function harnessModelAccess(target, ctx, { activeKey = "" } = {}) {
  let adapter = target;
  let configured = [];
  let apiKey = "";
  try {
    if (typeof target === "string") {
      adapter = (await import("./registry.mjs")).getHarness(target);
    }
    configured = typeof adapter?.configuredModels === "function" ? await adapter.configuredModels(ctx) : [];
    // `modelAccessKeyInUse` replaces `keyInUse` where reading the key could
    // touch a secret store (status must stay prompt-free).
    const readKey = adapter?.modelAccessKeyInUse ?? adapter?.keyInUse;
    const inUse = typeof readKey === "function" ? await readKey.call(adapter, ctx) : null;
    // A string is the literal key; LIVE_KEY or null means the key is fetched
    // or read from the environment at request time.
    apiKey = typeof inUse === "string" && inUse !== ""
      ? inUse
      : process.env.FIREWORKS_API_KEY?.trim() || activeKey || "";
  } catch {
    // Unreadable config: report what could be read.
  }
  return modelAccessReport(configured, {
    harnessId: adapter?.id,
    servedOutsideCatalog: adapter?.servedOutsideCatalog,
    home: ctx?.home,
    apiKey,
  });
}

/**
 * Generic `<harness> on --azure`: the shared Foundry (Azure) orchestration —
 * resolve the key + endpoint (precedence: flag > configured > stored > env),
 * write the provider through the profile's cohesive Azure capability, flip the
 * enabled flag, and print the standard Azure success output.
 * @param {HarnessProfile} profile
 * @param {import("./types.mjs").HarnessContext} ctx
 * @param {{ baseUrl?: string, apiKey?: string }} azureConfig
 */
export async function engineAzureOn(profile, ctx, azureConfig) {
  const paths = profile.paths(ctx);
  const { active = false, storedKey = "", storedBaseUrl = "" } = await profile.azure.read(ctx, paths);

  const { apiKey, apiKeyFromFlag } = await resolveAzureOnApiKey({
    apiKey: ctx.apiKey,
    apiKeyFromFlag: ctx.apiKeyFromFlag,
    configuredApiKey: azureConfig.apiKey,
    getExistingKey: async () => (active ? storedKey : ""),
  });
  const baseUrl = resolveAzureBaseUrl(ctx, azureConfig, active ? storedBaseUrl : "");

  const result = await profile.azure.enable({ ctx, paths, apiKey, apiKeyFromFlag, baseUrl });

  await setHarnessEnabled(ctx.home, profile.id, true, "azure");
  // That config no longer holds the Fireworks key.
  await recordHarnessCustomPath(ctx.home, profile.id, customPathOverrides(profile, ctx, paths), false);
  await reconcileShellEnvHook(ctx.home);

  printAzureConnected({
    // An adapter may name the app it actually wrote (Cursor vs Grok Build).
    id: result?.appLabel || profile.label,
    result,
  });
  profile.azure.restart(result);
}

/**
 * `on` key resolution: the profile's own resolver when provided (Cursor/VS Code
 * read a SQLite secret), else the standard keychain/env-ref flow.
 * @param {HarnessProfile} profile
 * @param {import("./types.mjs").HarnessContext} ctx
 * @param {object} paths
 */
async function resolveOnKey(profile, ctx, paths) {
  let resolved;
  let keyVerified = false;
  if (profile.resolveOnKey) {
    resolved = await profile.resolveOnKey(ctx, paths);
  } else {
    const { apiKey, effectiveKey, reusedExistingKey, source } = await resolveHarnessOnApiKey({
      apiKey: ctx.apiKey,
      home: ctx.home,
      harnessId: profile.id,
      harnessEnvRef: profile.keyEnvRef,
      getExistingHarnessKey: profile.getExistingHarnessKey
        ? () => profile.getExistingHarnessKey(ctx, paths)
        : undefined,
    });
    resolved = { apiKeyRef: apiKey, effectiveKey, reusedExistingKey };
    keyVerified = source === "harness-local-literal";
  }
  // `--api-key` was already verified by runHarnessCommand; a harness-local
  // literal was verified inside resolveHarnessOnApiKey before its migration.
  if (!ctx.apiKeyFromFlag && !keyVerified) {
    await assertResolvedKeyNotRejected(resolved.effectiveKey, { harnessId: profile.id });
  }
  return resolved;
}

/**
 * Is this harness currently routed through Fireworks/Azure?
 *
 * The harness's own config (`providerStatus`) is the source of truth, since
 * Nexus's `enabled` flag (`isHarnessEnabled`) can drift (older CLI versions,
 * a lost or reinstalled `~/.nexus`). The flag is only the fallback when that
 * config can't be read.
 *
 * The single definition of "on": `off` uses it to choose restore-vs-strip and
 * `uninstall` to decide which harnesses to restore, so the two can't disagree.
 *
 * A harness whose own provider looks the same as Nexus's (OpenCode's built-in
 * Fireworks provider) also defines `ownsRouting`: routing counts only when
 * Nexus wrote it, so `off` and `uninstall` never remove the user's own setup.
 *
 * @param {{ id: string, providerStatus?: (ctx: object) => Promise<string>, ownsRouting?: (ctx: object) => Promise<boolean> }} target
 *   a harness profile or adapter; both expose `id` and optional `providerStatus` / `ownsRouting`.
 * @param {import("./types.mjs").HarnessContext} ctx
 * @returns {Promise<boolean>}
 */
export async function isHarnessRouted(target, ctx) {
  if (typeof target.providerStatus === "function") {
    try {
      const provider = await target.providerStatus(ctx);
      if (provider !== "fireworks" && provider !== "azure") {
        return false;
      }
      return typeof target.ownsRouting === "function" ? await target.ownsRouting(ctx) : true;
    } catch {
      // Config unreadable (e.g. IDE DB locked): fall back to the flag below.
    }
  }
  return isHarnessEnabled(ctx.home, target.id);
}

/**
 * The path overrides `ctx` sets for `profile`, or none when they name its
 * default files anyway (`--config-path ~/.codex/config.toml`).
 * @param {HarnessProfile} profile
 * @param {import("./types.mjs").HarnessContext} ctx
 */
function customPathOverrides(profile, ctx, paths) {
  if (profile.id === "deepseek") {
    const environmentOverride = deepseekEnvironmentPathOverride(ctx);
    const defaultPath = path.resolve(profile.paths(withoutPathOverrides(ctx, profile.id)).settingsPath);
    if (!ctx.dataDir && !environmentOverride && paths.settingsPath === defaultPath) return {};
    return { configPath: paths.settingsPath, ...(ctx.dataDir ? { dataDir: paths.dataDir } : {}) };
  }
  const overrides = harnessPathOverrides(ctx, profile.id);
  if (Object.keys(overrides).length === 0) return overrides;
  const defaultPaths = profile.paths(withoutPathOverrides(ctx, profile.id));
  const files = (resolved) => JSON.stringify(Object.entries(resolved)
    .filter(([key, value]) => key !== "dataDir" && typeof value === "string")
    .map(([key, value]) => [key, path.resolve(value)]));
  if (files(paths) !== files(defaultPaths)) return overrides;
  const hasCustomDataDir = Boolean(
    overrides.dataDir
    && typeof defaultPaths.dataDir === "string"
    && typeof paths.dataDir === "string"
    && path.resolve(paths.dataDir) !== path.resolve(defaultPaths.dataDir),
  );
  return hasCustomDataDir ? { dataDir: overrides.dataDir } : {};
}

async function canonicalConfigFilesKey(paths) {
  const entries = [];
  for (const [key, value] of Object.entries(paths ?? {})) {
    if (key === "dataDir" || typeof value !== "string" || !value) continue;
    entries.push([key, await canonicalConfigPath(value)]);
  }
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return JSON.stringify(entries);
}

async function entryMatchesConfigKey(profile, baseCtx, entry, targetKey) {
  let entryPaths;
  try {
    entryPaths = profile.paths({ ...baseCtx, ...entry });
  } catch {
    return false;
  }
  return await canonicalConfigFilesKey(entryPaths) === targetKey;
}

function primaryConfigFile(paths) {
  return paths?.settingsPath || paths?.modelsPath || paths?.configPath || "";
}

async function primaryConfigMissingState(paths) {
  const file = primaryConfigFile(paths);
  if (typeof file !== "string" || !file) return { missing: false, uncertain: false };
  return stat(file).then(
    () => ({ missing: false, uncertain: false }),
    (error) => ({ missing: error?.code === "ENOENT", uncertain: error?.code !== "ENOENT" }),
  );
}

function describeBackupLocation(profile, candidatePaths) {
  if (typeof profile.backupPath === "function") {
    return profile.backupPath(candidatePaths) || candidatePaths?.dataDir || "";
  }
  return candidatePaths?.dataDir || "";
}

function unverifiedBackupBeforeOnError(profile, paths, { missing = false, unusableBackup = "", configUnreadable = false } = {}) {
  const file = primaryConfigFile(paths) || `${profile.label}'s config`;
  if (configUnreadable) {
    return new Error(
      `Couldn't verify existing ${profile.label} backups for missing config ${file} because Nexus's global config couldn't be read, so nothing was changed. `
      + "Fix ~/.nexus/config.json and try again.",
    );
  }
  const where = unusableBackup ? ` at ${unusableBackup}` : "";
  const state = missing ? `${file} is missing` : `${file} has an existing Nexus backup`;
  return new Error(
    `Couldn't verify ${profile.label}'s existing backup${where} while ${state}, so nothing was changed. `
    + "Fix the backup permissions or move it aside, then try again.",
  );
}

async function inspectRank(profile, candidate) {
  if (typeof profile.inspectBackup !== "function") return backupRank("none");
  try {
    return backupRank(await profile.inspectBackup(candidate.paths));
  } catch {
    return backupRank("unusable");
  }
}

// A YAML symlink can span homes with separate plugins and .env files.
async function checkHermesHomes(profile, candidates, { connecting = false } = {}) {
  if (profile.id !== HARNESS.HERMES || candidates.length < 2) return;
  let owner;
  for (const candidate of candidates) {
    const home = await canonicalConfigPath(path.dirname(candidate.paths.configPath));
    if (home === owner) continue;
    if (!(connecting && candidate.requested)) {
      const rank = candidate.rank ?? await inspectRank(profile, candidate);
      if (rank === backupRank("none")) continue;
    }
    if (owner) {
      throw new Error(
        "Two Hermes homes share one config file but have separate plugins and .env files. "
        + (connecting
          ? `Run nexus hermes off --config-path ${JSON.stringify(candidate.paths.configPath)} before connecting the other home.`
          : "Nexus kept both backups. Separate the two configurations before retrying."),
      );
    }
    owner = home;
  }
}

async function inspectTargetRouteBeforeOn(profile, ctx, paths) {
  if (typeof profile.providerStatus !== "function") {
    return { routed: false, uncertain: true, carriedBackup: null };
  }
  const config = ctx.home ? await readGlobalConfig(ctx.home).catch(() => null) : null;
  const { candidates, targetKey } = await sameConfigBackupCandidates(profile, ctx, paths, { config });
  await checkHermesHomes(profile, candidates, { connecting: true });
  try {
    const provider = await profile.providerStatus(ctx);
    if (provider === "fireworks" || provider === "azure") {
      const owned = typeof profile.ownsRouting === "function" ? await profile.ownsRouting(ctx) : true;
      if (owned) return { routed: true, uncertain: false, carriedBackup: null };
    }
  } catch {
    return { routed: false, uncertain: true, carriedBackup: null };
  }
  // Hermes can recognize routing via a prior backup when HTTP-Referer was stripped,
  // and still owns its companion plugin/.env even after model.provider switches.
  let uncertain = Boolean(ctx.home && !config);
  if (!targetKey || targetKey === "[]") {
    return { routed: false, uncertain: true, carriedBackup: null };
  }
  const missingState = await primaryConfigMissingState(paths);
  // A disconnected backup directory can reappear after a missing config is recreated.
  if (missingState.uncertain || missingState.missing) uncertain = true;
  const requested = candidates.find((candidate) => candidate.requested) ?? null;
  const preserveBackupOnUnrouted = missingState.missing || profile.id === HARNESS.HERMES;

  let requestedRank = backupRank("none");
  const unusableBackups = [];
  if (preserveBackupOnUnrouted && requested) {
    requestedRank = await inspectRank(profile, requested);
    if (requestedRank === backupRank("unusable")) {
      uncertain = true;
      unusableBackups.push(describeBackupLocation(profile, requested.paths));
    }
  }

  let bestSnapshotCandidate = null;
  for (const candidate of candidates) {
    if (candidate.requested) continue;
    try {
      const provider = await profile.providerStatus(candidate.ctx);
      if (provider === "fireworks" || provider === "azure") {
        const owned = typeof profile.ownsRouting === "function"
          ? await profile.ownsRouting(candidate.ctx)
          : true;
        if (owned) return { routed: true, uncertain: false, carriedBackup: null };
      }
    } catch {
      uncertain = true;
    }
    if (preserveBackupOnUnrouted && typeof profile.inspectBackup === "function") {
      const rank = await inspectRank(profile, candidate);
      if (rank === backupRank("unusable")) {
        uncertain = true;
        unusableBackups.push(describeBackupLocation(profile, candidate.paths));
      } else if (rank >= backupRank("snapshot")) {
        const ranked = { ...candidate, rank };
        if (!bestSnapshotCandidate || prefersBackupCandidate(ranked, bestSnapshotCandidate)) {
          bestSnapshotCandidate = ranked;
        }
      }
    }
  }

  if (preserveBackupOnUnrouted) {
    const requestedHasSnapshot = requestedRank >= backupRank("snapshot");
    if (!requestedHasSnapshot && (unusableBackups.length > 0 || (missingState.missing && ctx.home && !config))) {
      throw unverifiedBackupBeforeOnError(profile, paths, {
        missing: missingState.missing,
        unusableBackup: unusableBackups[0] ?? "",
        configUnreadable: unusableBackups.length === 0 && Boolean(ctx.home && !config),
      });
    }
    if (bestSnapshotCandidate) {
      let carriedBackup = null;
      if (typeof profile.readBackup === "function" && requested && !requestedHasSnapshot) {
        try {
          carriedBackup = await profile.readBackup(bestSnapshotCandidate.paths);
        } catch {
          carriedBackup = null;
        }
        if (!carriedBackup) {
          throw unverifiedBackupBeforeOnError(profile, paths, {
            missing: missingState.missing,
            unusableBackup: describeBackupLocation(profile, bestSnapshotCandidate.paths),
          });
        }
      }
      const sameHermesConfigPath = !missingState.missing
        && profile.id === HARNESS.HERMES
        && Boolean(carriedBackup)
        && path.resolve(bestSnapshotCandidate.paths.configPath) === path.resolve(paths.configPath);
      return {
        routed: false,
        uncertain: sameHermesConfigPath ? uncertain : true,
        carriedBackup,
      };
    }
  }
  return { routed: false, uncertain, carriedBackup: null };
}

async function backupLocationKey(profile, paths) {
  if (typeof profile.backupPath === "function") {
    const file = profile.backupPath(paths);
    return file ? await canonicalConfigPath(file) : null;
  }
  if (typeof paths?.dataDir !== "string" || !paths.dataDir) return null;
  return JSON.stringify([await canonicalConfigPath(paths.dataDir), await canonicalConfigFilesKey(paths)]);
}

function candidateBackupKey(profile, paths) {
  const normalize = (file) => {
    const resolved = path.resolve(file);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  if (typeof profile.backupPath === "function") {
    const file = profile.backupPath(paths);
    return file ? normalize(file) : null;
  }
  if (typeof paths?.dataDir !== "string" || !paths.dataDir) return null;
  const files = Object.entries(paths)
    .filter(([key, value]) => key !== "dataDir" && typeof value === "string" && value)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => [key, normalize(value)]);
  return JSON.stringify([normalize(paths.dataDir), files]);
}

async function sameConfigBackupCandidates(profile, ctx, paths, { config } = {}) {
  if (Object.values(paths ?? {}).some((value) => typeof value === "string" && isWindowsUncPath(value))) {
    return { candidates: [], targetKey: "" };
  }
  const targetKey = await canonicalConfigFilesKey(paths);
  const requested = {
    ctx,
    paths,
    overrides: customPathOverrides(profile, ctx, paths),
    requested: true,
  };
  if (targetKey === "[]") {
    return { candidates: [requested], targetKey };
  }

  const candidates = [requested];
  const baseCtx = withoutPathOverrides(ctx, profile.id);
  const resolvedConfig = config !== undefined
    ? config
    : (ctx.home ? await readGlobalConfig(ctx.home).catch(() => null) : null);
  // Changing HERMES_HOME can turn a formerly default home into an unrecorded alias.
  const existing = profile.id === HARNESS.HERMES && ctx.home
    ? (await harnessCustomConfigs(ctx.home, resolvedConfig?.harnesses, { harnessId: profile.id })).map(({ overrides }) => overrides)
    : resolvedConfig?.harnesses?.[profile.id]?.customPaths ?? [];
  for (const entry of existing) {
    if (Object.values(entry).some((value) => isWindowsUncPath(value))) continue;
    const entryCtx = { ...baseCtx, ...entry };
    let entryPaths;
    try {
      entryPaths = profile.paths(entryCtx);
    } catch {
      continue;
    }
    if (Object.values(entryPaths).some((value) => typeof value === "string" && isWindowsUncPath(value))) {
      continue;
    }
    if (typeof entryPaths.dataDir !== "string" || !path.isAbsolute(entryPaths.dataDir)) {
      continue;
    }
    if (await canonicalConfigFilesKey(entryPaths) === targetKey) {
      candidates.push({ ctx: entryCtx, paths: entryPaths, overrides: entry, requested: false });
    }
  }
  if (ctx.home) {
    for (const fallbackCtx of [{ ...ctx, dataDir: "" }, baseCtx]) {
      let candidatePaths;
      try {
        candidatePaths = profile.paths(fallbackCtx);
      } catch {
        continue;
      }
      if (Object.values(candidatePaths).some((value) => typeof value === "string" && isWindowsUncPath(value))) {
        continue;
      }
      if (typeof candidatePaths.dataDir !== "string" || !path.isAbsolute(candidatePaths.dataDir)) {
        continue;
      }
      if (await canonicalConfigFilesKey(candidatePaths) === targetKey) {
        candidates.push({
          ctx: fallbackCtx,
          paths: candidatePaths,
          overrides: customPathOverrides(profile, fallbackCtx, candidatePaths),
          requested: false,
        });
      }
    }
  }

  const unique = [];
  const seen = new Set();
  for (const candidate of candidates) {
    const key = candidateBackupKey(profile, candidate.paths);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    unique.push(candidate);
  }
  return { candidates: unique, targetKey };
}

async function originalBeforeRecreation(profile, candidates) {
  const snapshots = candidates.filter((candidate) => candidate.rank >= backupRank("snapshot"));
  const unusable = candidates.find((candidate) => candidate.rank === backupRank("unusable"));
  if (!snapshots.length || (snapshots.length === 1 && !unusable)) return null;
  let original;
  let recreated;
  for (const candidate of snapshots) {
    const backup = await profile.readBackup(candidate.paths);
    if (!backup) {
      throw new Error(`Could not verify ${describeBackupLocation(profile, candidate.paths)}. Retry with all backups available.`);
    }
    const snapshot = backup.snapshot ?? backup.configSnapshot;
    const { envSnapshot, pluginSnapshot } = backup;
    // Hermes can own companion files even when config.yaml never existed.
    if (snapshot?.existed === true || envSnapshot || pluginSnapshot) {
      const originals = { snapshot, envSnapshot, pluginSnapshot };
      if (original && !isDeepStrictEqual(originals, original.originals)) {
        throw new Error(`Conflicting original configs for ${profile.label}. Nexus kept all backups. Check the backup directories before retrying.`);
      }
      if (!original || candidate.rank > original.rank) original = { ...candidate, originals };
    } else if (snapshot?.existed === false && (!recreated || candidate.rank > recreated.rank)) {
      recreated = { rank: candidate.rank, backup };
    }
  }
  if (!recreated) return null;
  if (!original && unusable) {
    throw new Error(`Could not verify ${describeBackupLocation(profile, unusable.paths)}. Restore access to the original backup and retry.`);
  }
  // Only the replacement may recognize the current write. Never use its empty snapshot.
  if (!original) return null;
  return { ctx: original.ctx, paths: original.paths, recreatedBackup: recreated.backup };
}

async function selectBestBackupForOff(profile, ctx, paths) {
  if (!CUSTOM_PATH_RESTORE_HARNESSES.has(profile.id) || typeof profile.inspectBackup !== "function") {
    return { ctx, paths };
  }
  const { candidates: unique, targetKey } = await sameConfigBackupCandidates(profile, ctx, paths);
  if (!targetKey || targetKey === "[]" || unique.length <= 1) {
    return { ctx, paths };
  }

  for (const candidate of unique) candidate.rank = await inspectRank(profile, candidate);
  await checkHermesHomes(profile, unique);
  const recovered = await originalBeforeRecreation(profile, unique);
  if (recovered) return recovered;
  let best = unique[0];
  for (const candidate of unique.slice(1)) {
    if (best.requested) {
      if (candidate.rank > best.rank) {
        best = candidate;
      }
    } else if (prefersBackupCandidate(candidate, best)) {
      best = candidate;
    }
  }
  return { ctx: best.ctx, paths: best.paths };
}

async function retireSameConfigCustomPaths(
  profile,
  ctx,
  paths,
  { keepOverrides, exactOverrides = [], keepPaths, extraPaths = [] } = {},
) {
  const targetKey = await canonicalConfigFilesKey(paths);
  const keepKey = keepOverrides && Object.keys(keepOverrides).length > 0 ? customPathKey(keepOverrides) : null;
  const exactKeys = new Set(
    exactOverrides
      .filter((item) => item && Object.keys(item).length > 0)
      .map((item) => customPathKey(item)),
  );
  if (targetKey === "[]" && exactKeys.size === 0) return;
  const baseCtx = withoutPathOverrides(ctx, profile.id);
  const removed = await removeHarnessCustomPaths(ctx.home, profile.id, async (entry) => {
    const entryKey = customPathKey(entry);
    if (keepKey && entryKey === keepKey) return false;
    if (exactKeys.has(entryKey)) return true;
    return targetKey !== "[]" && await entryMatchesConfigKey(profile, baseCtx, entry, targetKey);
  });
  if (typeof profile.retireBackup !== "function") return;

  const candidates = [...extraPaths];
  for (const entry of removed) {
    if (Object.values(entry).some((value) => isWindowsUncPath(value))) continue;
    try {
      candidates.push(profile.paths({ ...baseCtx, ...entry }));
    } catch {
      // Unresolvable entry paths cannot be retired safely.
    }
  }
  if (ctx.home && targetKey !== "[]") {
    for (const fallbackCtx of [{ ...ctx, dataDir: "" }, baseCtx]) {
      let candidatePaths;
      try {
        candidatePaths = profile.paths(fallbackCtx);
      } catch {
        continue;
      }
      if (await canonicalConfigFilesKey(candidatePaths) === targetKey) {
        candidates.push(candidatePaths);
      }
    }
  }

  const seen = new Set();
  if (keepPaths) {
    const keepBackupKey = await backupLocationKey(profile, keepPaths);
    if (keepBackupKey) seen.add(keepBackupKey);
  }
  for (const candidatePaths of candidates) {
    if (Object.values(candidatePaths).some((value) => typeof value === "string" && isWindowsUncPath(value))) {
      continue;
    }
    if (typeof candidatePaths.dataDir !== "string" || !path.isAbsolute(candidatePaths.dataDir)) {
      continue;
    }
    const key = await backupLocationKey(profile, candidatePaths);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    try {
      await profile.retireBackup(candidatePaths);
    } catch {
      // Best-effort cleanup of stale backups must not fail an already completed on/off.
    }
  }
}

/** Whether any file in `paths` exists but is neither a file nor a directory (a named pipe). */
async function hasSpecialFile(paths) {
  for (const [key, file] of Object.entries(paths)) {
    if (key === "dataDir" || typeof file !== "string" || !file) continue;
    const info = await stat(file).catch(() => null);
    if (info && !info.isFile() && !info.isDirectory()) return true;
  }
  return false;
}

/**
 * Generic `<harness> off`: back out the provider config via the profile's
 * `disable` hook (which returns an outcome), flip the enabled flag, remove the
 * shell env hook (unless the harness opts out), and print restored/unchanged.
 * `prepareOff` (stop the IDE) and `restartHintOff` are optional.
 *
 * `ctx.quiet` suppresses the restored/unchanged and restart-hint lines; the
 * outcome is returned either way.
 * @param {HarnessProfile} profile
 * @param {import("./types.mjs").HarnessContext} ctx
 * @returns {Promise<"restored" | "stripped" | "none">}
 */
export async function engineOff(profile, ctx) {
  ensureHomeForHarness(ctx, profile.id);
  const rawPaths = profile.paths(ctx);
  const paths = profile.id === "deepseek" ? canonicalDeepseekPaths(rawPaths) : rawPaths;
  if (profile.id === "deepseek") await assertNoDeepseekAliasBackup(rawPaths, paths);
  const scopedProfile = profile.id === "deepseek" ? deepseekNexusProfile(paths.settingsPath) : null;
  const selected = await selectBestBackupForOff(profile, ctx, paths);
  // `wasEnabled` drives restore-vs-strip in `profile.disable`.
  const wasEnabled = await isHarnessRouted(profile, selected.ctx);
  if (profile.prepareOff) {
    await profile.prepareOff(selected.ctx);
  }
  const outcome = await profile.disable({
    ctx: selected.ctx,
    paths: scopedProfile ? { ...selected.paths, profile: scopedProfile } : selected.paths,
    wasEnabled,
    recreatedBackup: selected.recreatedBackup,
  });
  const overrides = customPathOverrides(profile, ctx, paths);
  const recorded = scopedProfile && !Object.keys(overrides).length ? { configPath: paths.settingsPath } : overrides;
  if (
    CUSTOM_PATH_RESTORE_HARNESSES.has(profile.id)
    && typeof profile.inspectBackup === "function"
    && (outcome === "restored" || outcome === "stripped")
  ) {
    const selectedOverrides = customPathOverrides(profile, selected.ctx, selected.paths);
    await retireSameConfigCustomPaths(profile, ctx, paths, {
      exactOverrides: [recorded, selectedOverrides],
      extraPaths: [paths, selected.paths],
    });
  } else {
    await recordHarnessCustomPath(ctx.home, profile.id, recorded, false);
  }
  // `off` at a custom path leaves the default config alone: while that one
  // is still routed, the harness stays enabled so a key rotation still
  // re-points it. A default file that isn't a regular file (a named pipe)
  // isn't read; the harness stays enabled, the safe side for key sync.
  const defaultCtx = withoutPathOverrides(ctx, profile.id);
  if (profile.id === "deepseek") defaultCtx.configPath = path.join(ctx.home, DEEPSEEK_HOME_RELATIVE_DIR, "settings.yaml");
  const custom = Object.keys(overrides).some((field) => field !== "dataDir");
  const defaultUnreadable = custom && await hasSpecialFile(profile.paths(defaultCtx));
  const defaultStillRouted = custom && (defaultUnreadable || await isHarnessRouted(profile, defaultCtx));
  // A Fireworks default stays marked Fireworks (an Azure custom path turned
  // off mustn't leave it marked Azure, which key sync skips). Azure is never
  // set here: Pi, for one, keeps the Fireworks key next to Azure settings.
  const defaultOnFireworks = defaultStillRouted && !defaultUnreadable && typeof profile.providerStatus === "function"
    && await Promise.resolve().then(() => profile.providerStatus(defaultCtx)).catch(() => "") === "fireworks";
  let ambientStillRouted = false;
  if (scopedProfile) {
    const ambientCtx = withoutPathOverrides(ctx, profile.id);
    const ambientPaths = profile.paths(ambientCtx);
    try {
      const ambientProfile = deepseekNexusProfile(ambientPaths.settingsPath);
      if (ambientProfile.home !== scopedProfile.home && ambientPaths.settingsPath !== defaultCtx.configPath) {
        ambientStillRouted = await profile.providerStatus(ambientCtx) === "fireworks";
      }
    } catch {
      // An unverified ambient home does not establish an active connection.
    }
  }
  await setHarnessEnabled(ctx.home, profile.id, defaultStillRouted || ambientStillRouted,
    defaultOnFireworks || ambientStillRouted ? "fireworks" : "");
  if (profile.envHookOff !== false) {
    await reconcileShellEnvHook(ctx.home);
  }
  // `uninstall` restores every harness in one run and prints its own
  // checklist and a single restart reminder.
  if (!ctx.quiet) {
    if (outcome === "restored" || outcome === "stripped") {
      printHarnessRestored(profile.id);
    } else {
      printHarnessUnchanged(profile.id);
    }
    if (profile.restartHintOff) {
      profile.restartHintOff(outcome, { ctx: selected.ctx, paths: selected.paths });
    }
  }
  return outcome;
}

function assertProfileCapabilities(profile) {
  const capability = profile.firerouter;
  if (capability != null) {
    const validByok = typeof capability === "object"
      && (
        capability.byok === "none"
        || capability.byok === "value"
      );
    if (!validByok || typeof capability.autoCatalog !== "boolean") {
      throw new Error(
        `Harness profile ${profile.id} must define firerouter as `
          + "{ byok: \"none\"|\"value\", autoCatalog: boolean, catalogByok?: boolean } or null.",
      );
    }
    if (
      Object.hasOwn(capability, "catalogByok")
      && typeof capability.catalogByok !== "boolean"
    ) {
      throw new Error(
        `Harness profile ${profile.id} firerouter.catalogByok must be a boolean when set.`,
      );
    }
  }
  if (
    profile.azure != null
    && (
      typeof profile.azure !== "object"
      || typeof profile.azure.read !== "function"
      || typeof profile.azure.enable !== "function"
      || typeof profile.azure.restart !== "function"
    )
  ) {
    throw new Error(
      `Harness profile ${profile.id} must define azure as { read, enable, restart } or omit it.`,
    );
  }
}

/**
 * Build a HarnessAdapter from a HarnessProfile.
 * @param {HarnessProfile} profile
 * @returns {import("./types.mjs").HarnessAdapter}
 */
export function defineHarnessProfile(profile) {
  assertProfileCapabilities(profile);
  return defineHarness({
    id: profile.id,
    label: profile.label,
    resolveKey: profile.resolveKey,
    firerouter: profile.firerouter ?? null,
    azure: profile.azure ?? null,
    // Engine supplies the default flow; a profile may override when needed.
    on: profile.on ?? ((ctx) => engineOn(profile, ctx)),
    off: profile.off ?? ((ctx) => engineOff(profile, ctx)),
    status: profile.status,
    ...(profile.providerStatus ? { providerStatus: profile.providerStatus } : {}),
    ...(profile.ownsRouting ? { ownsRouting: profile.ownsRouting } : {}),
    ...(profile.keyInUse ? { keyInUse: profile.keyInUse } : {}),
    ...(profile.keyFetchProblem ? { keyFetchProblem: profile.keyFetchProblem } : {}),
    ...(profile.configuredModels ? { configuredModels: profile.configuredModels } : {}),
    ...(profile.servedOutsideCatalog ? { servedOutsideCatalog: profile.servedOutsideCatalog } : {}),
    ...(profile.usage ? { usage: profile.usage } : {}),
    ...(profile.live ? { live: profile.live } : {}),
    ...(profile.resolveOnContext ? { resolveOnContext: profile.resolveOnContext } : {}),
    // The provider-key headers this harness's config carries now, in
    // `settingsEnv` shape (see byokEnvFromHeaders).
    ...(profile.readByokEnv ? { readByokEnv: (ctx) => profile.readByokEnv(ctx, profile.paths(ctx)) } : {}),
  });
}
