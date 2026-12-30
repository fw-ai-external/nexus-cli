import {
  printStructuredHarnessStatus,
  printModelAccessNote,
} from "../../harness/status-display.mjs";
import {
  printDeepseekRestartHint,
} from "../../cli/messages.mjs";
import { defaultMainModel, shortFireworksModelName } from "../../fireworks/model-id.mjs";
import { loadRegisterableModels } from "../../fireworks/models.mjs";
import { byokEnvFromHeaders, firerouterByokHeaders } from "../../firerouter/core.mjs";
import { savedAutoProviderKeys } from "../../config/auto-providers.mjs";
import { readGlobalConfig } from "../../config/global-config.mjs";
import {
  DEEPSEEK_API_KEY_ENV,
  DEEPSEEK_FIREWORKS_BASE_URL,
  DEEPSEEK_FIREWORKS_PROVIDER_ID,
  deepseekEffectiveFireworksState,
  deepseekNeedsRestore,
  disableDeepseekFireworks,
  enableDeepseekFireworks,
  readDeepseekProviderHeaders,
  readClaimedDeepseekKey,
  readLegacyDeepseekKey,
} from "./core.mjs";
import { finishEnvHarnessOn } from "../../harness/env-hook.mjs";
import { defineHarnessProfile, harnessModelAccess } from "../../harness/engine.mjs";
import {
  deepseekPathsFor,
  ensureHomeForHarness,
  pathOverrideFlags,
  shellQuote,
} from "../../harness/context.mjs";
import { HARNESS } from "../../harness/id.mjs";
import { harnessStatusKeySource } from "../../keys/api-key.mjs";
import { fireworksInferenceUrl, recordedHarnessResidency } from "../../fireworks/residency.mjs";

async function deepseekResolveKey(ctx) {
  const { settingsPath } = deepseekPathsFor(ctx);
  return (await deepseekEffectiveFireworksState(settingsPath, ctx.home)).provider
    ? readClaimedDeepseekKey(settingsPath, { installationHome: ctx.home }) : "";
}

async function deepseekConfiguredModels(ctx) {
  const { settingsPath } = deepseekPathsFor(ctx);
  const { model } = await deepseekEffectiveFireworksState(settingsPath, ctx.home);
  return model ? [{ slot: "main", model }] : [];
}

export default defineHarnessProfile({
  id: HARNESS.DEEPSEEK,
  label: "DeepSeek Harness",
  configuredModels: deepseekConfiguredModels,
  resolveKey: deepseekResolveKey,
  paths: (ctx) => deepseekPathsFor(ctx),
  needsRestore: deepseekNeedsRestore,
  keyEnvRef: DEEPSEEK_API_KEY_ENV,
  firerouter: {
    byok: "value",
    autoCatalog: true,
  },
  telemetryHeaders: true,
  readByokEnv: async (ctx, paths) => {
    const headers = await readDeepseekProviderHeaders({ ...paths, installationHome: ctx.home });
    return byokEnvFromHeaders(headers);
  },
  getExistingHarnessKey: async (ctx, paths) => (
    await readClaimedDeepseekKey(paths.settingsPath, { installationHome: ctx.home }) || await readLegacyDeepseekKey(paths)
  ),
  enable: async ({ ctx, paths, effectiveKey, modelId, residency, byokHeaders = {}, telemetryHeaders = {} }) => {
    const { ids: catalogModelIds, available: catalogAvailable } = await loadRegisterableModels({
      apiKey: effectiveKey,
    });
    return enableDeepseekFireworks({
      ...paths,
      installationHome: ctx.home,
      effectiveApiKey: effectiveKey,
      modelId,
      residency,
      headers: { ...telemetryHeaders, ...byokHeaders },
      savedProviderHeaders: firerouterByokHeaders(savedAutoProviderKeys(await readGlobalConfig(ctx.home))),
      catalogModelIds,
      catalogAvailable,
    });
  },
  envHookOn: (ctx, effectiveKey) => finishEnvHarnessOn(ctx.home, {
    harnessId: "deepseek",
    expectedKey: effectiveKey,
  }),
  restartHint: ({ ctx, paths }) => {
    const customHome = ctx.home && ctx.home !== process.env.HOME;
    const customConfig = ctx.configPath || ctx.settingsPath;
    const manualPathHint = (ctx.platform ?? process.platform) === "win32"
      || [customHome && ctx.home, customConfig && paths.settingsPath]
        .some((value) => value && /[\u0000-\u001f\u007f-\u009f]/.test(value));
    const manualFlags = manualPathHint
      ? [customHome && "--home", customConfig && "--config-path"].filter(Boolean) : [];
    printDeepseekRestartHint({
      launch: true,
      manualFlags,
      flags: manualFlags.length ? "" : [
        customHome ? `--home ${shellQuote(ctx.home)}` : "",
        customConfig ? pathOverrideFlags({ configPath: paths.settingsPath }) : "",
      ].filter(Boolean).join(" "),
    });
  },
  disable: ({ ctx, paths }) => disableDeepseekFireworks({ ...paths, installationHome: ctx.home }),
  restartHintOff: (outcome) => {
    if (outcome !== "unchanged") {
      printDeepseekRestartHint();
    }
  },
  async providerStatus(ctx) {
    ensureHomeForHarness(ctx, HARNESS.DEEPSEEK);
    return (await deepseekEffectiveFireworksState(deepseekPathsFor(ctx).settingsPath, ctx.home)).provider;
  },

  async keyInUse(ctx) {
    ensureHomeForHarness(ctx, HARNESS.DEEPSEEK);
    return await deepseekResolveKey(ctx) || null;
  },

  async status(ctx) {
    ensureHomeForHarness(ctx, HARNESS.DEEPSEEK);
    const { settingsPath } = deepseekPathsFor(ctx);
    const { provider, model, baseUrl } = await deepseekEffectiveFireworksState(settingsPath, ctx.home);
    const key = provider ? await readClaimedDeepseekKey(settingsPath, { installationHome: ctx.home }) : "";
    const apiKeyMode = key ? "literal" : "missing";
    const hasAuthToken = Boolean(key);
    const payload = {
      harness: HARNESS.DEEPSEEK,
      provider,
      baseUrl: baseUrl ?? fireworksInferenceUrl(DEEPSEEK_FIREWORKS_BASE_URL, recordedHarnessResidency("deepseek", ctx.home)),
      modelProvider: DEEPSEEK_FIREWORKS_PROVIDER_ID,
      hasAuthToken,
      apiKeyMode,
      defaults: { main: defaultMainModel() },
      current: { main: shortFireworksModelName(model) },
    };

    payload.modelAccess = await harnessModelAccess(HARNESS.DEEPSEEK, ctx);

    if (ctx.json) {
      console.log(JSON.stringify(payload, null, 2));
      return;
    }

    printStructuredHarnessStatus(HARNESS.DEEPSEEK, {
      provider: payload.provider,
      keyConfigured: payload.hasAuthToken,
      authMode: payload.apiKeyMode,
      model: payload.current.main,
      keySource: harnessStatusKeySource(HARNESS.DEEPSEEK, payload.provider),
    });
    printModelAccessNote(HARNESS.DEEPSEEK, payload.modelAccess);
  },
});
