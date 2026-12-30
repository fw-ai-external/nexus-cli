import {
  printStructuredHarnessStatus,
  printModelAccessNote,
} from "../../harness/status-display.mjs";
import {
  printNote,
  printPiRestartHint,
} from "../../cli/messages.mjs";
import { assertNotFirerouterModelId, defaultMainModel, shortFireworksModelName } from "../../fireworks/model-id.mjs";
import {
  PI_API_KEY_ENV_REF,
  PI_AZURE_PROVIDER,
  assertPiProjectTrustForPaths,
  disablePiFireworks,
  enablePiAzure,
  enablePiFireworks,
  inferPiProviderWhenSettingsUnreadable,
  piAuthKeyMode,
  piAzureAuthKeyMode,
  piAzureCurrentModelId,
  piNexusProviderStatus,
  piProjectTrustIssueForPaths,
  piProviderStatus,
  piStoredByokHeaders,
  readJsonFile,
  readRegularPiSettings,
  resolvePiApiKeyValue,
  resolvePiAzureApiKeyValue,
} from "./core.mjs";
import {
  byokEnvFromHeaders,
} from "../../firerouter/core.mjs";
import {
  loadRegisterableModels,
} from "../../fireworks/models.mjs";
import { isFireworksKey } from "../../keys/key-type.mjs";
import { DEFAULT_AZURE_MODEL } from "../../fireworks/azure-core.mjs";
import { defineHarnessProfile, engineOn, harnessModelAccess } from "../../harness/engine.mjs";
import { readProviderSettings } from "../../config/global-config.mjs";
import {
  ensureHomeForHarness,
  piPathsFor,
} from "../../harness/context.mjs";
import { finishEnvHarnessOn } from "../../harness/env-hook.mjs";
import { HARNESS } from "../../harness/id.mjs";
import { harnessStatusKeySource } from "../../keys/api-key.mjs";

function piStoredApiKeyRef(auth) {
  return auth.fireworks?.key ?? "";
}

function piStoredAzureApiKeyRef(modelsConfig) {
  return modelsConfig.providers?.[PI_AZURE_PROVIDER]?.apiKey ?? "";
}

function piAzureBaseUrl(modelsConfig) {
  return modelsConfig.providers?.[PI_AZURE_PROVIDER]?.baseUrl ?? null;
}

/**
 * Harness-local Fireworks key for Pi: the key stored in auth.json
 * (resolving the $FIREWORKS_API_KEY reference). Returns "" when none.
 * @param {import("../../harness/types.mjs").HarnessContext} ctx
 */
async function piResolveKey(ctx) {
  const { authPath } = piPathsFor(ctx);
  const auth = await readJsonFile(authPath);
  const key = resolvePiApiKeyValue(piStoredApiKeyRef(auth));
  return isFireworksKey(key) ? key.trim() : "";
}

/** The Fireworks models Pi selects while routed (see HarnessAdapter.configuredModels). */
async function piConfiguredModels(ctx) {
  const { settingsPath, authPath } = piPathsFor(ctx);
  const settings = await readRegularPiSettings(settingsPath);
  const provider = await piNexusProviderStatus({ settingsPath, authPath, home: ctx.home });
  if (provider !== "fireworks") {
    return [];
  }
  const model = typeof settings.defaultModel === "string" ? shortFireworksModelName(settings.defaultModel) : "";
  return model ? [{ slot: "main", model }] : [];
}

const piProfile = {
  id: HARNESS.PI,
  label: "Pi",
  on: async (ctx) => {
    ensureHomeForHarness(ctx, HARNESS.PI);
    assertNotFirerouterModelId(ctx.main ?? "");
    const { provider } = await readProviderSettings(ctx.home);
    const isAzure = Boolean(ctx.azure || provider === "azure");
    const paths = piPathsFor(ctx);
    await assertPiProjectTrustForPaths({
      settingsPath: paths.settingsPath,
      authPath: paths.authPath,
      modelsPath: paths.modelsPath,
      dataDir: paths.dataDir,
      home: ctx.home,
      retryCommand: isAzure ? "nexus pi on --azure" : "nexus pi on",
    });
    return engineOn(piProfile, ctx);
  },
  configuredModels: piConfiguredModels,
  resolveKey: piResolveKey,
  paths: (ctx) => piPathsFor(ctx),
  keyEnvRef: PI_API_KEY_ENV_REF,
  firerouter: {
    byok: "value",
    autoCatalog: true,
  },
  telemetryHeaders: true,
  readByokEnv: async (_ctx, paths) => byokEnvFromHeaders(
    piStoredByokHeaders(await readJsonFile(paths.modelsPath)),
  ),
  azure: {
    read: async (ctx, paths) => {
      let settings = {};
      let settingsReadFailed = false;
      try {
        settings = await readRegularPiSettings(paths.settingsPath);
      } catch {
        settingsReadFailed = true;
      }
      await assertPiProjectTrustForPaths({
        ...(settingsReadFailed ? {} : { settings }),
        settingsPath: paths.settingsPath,
        authPath: paths.authPath,
        modelsPath: paths.modelsPath,
        dataDir: paths.dataDir,
        home: ctx.home,
        retryCommand: "nexus pi on --azure",
      });
      const modelsConfig = await readJsonFile(paths.modelsPath);
      return {
        active: piProviderStatus(settings) === "azure",
        storedKey: piStoredAzureApiKeyRef(modelsConfig),
        storedBaseUrl: piAzureBaseUrl(modelsConfig) ?? "",
      };
    },
    enable: ({ ctx, paths, apiKey, apiKeyFromFlag, baseUrl }) => enablePiAzure({
      settingsPath: paths.settingsPath,
      authPath: paths.authPath,
      modelsPath: paths.modelsPath,
      dataDir: paths.dataDir,
      home: ctx.home,
      apiKey,
      apiKeyFromFlag,
      baseUrl,
      modelId: ctx.main,
    }),
    restart: () => printPiRestartHint(),
  },
  getExistingHarnessKey: async (_ctx, paths) => {
    const auth = await readJsonFile(paths.authPath);
    return piStoredApiKeyRef(auth);
  },
  enable: async ({
    ctx,
    paths,
    apiKeyRef,
    effectiveKey,
    modelId,
    recordedBefore,
    byokHeaders,
    telemetryHeaders,
  }) => {
    await assertPiProjectTrustForPaths({
      settingsPath: paths.settingsPath,
      authPath: paths.authPath,
      modelsPath: paths.modelsPath,
      dataDir: paths.dataDir,
      home: ctx.home,
      ignoreSpeculativeCustomPath: recordedBefore === false,
    });
    // Register the preferred catalog; firerouter registers only when explicitly requested.
    // A TTL-cached snapshot serves offline fine; only a cold start with no
    // network throws here, and that must fail the `on` rather than register a
    // model list that was never fetched.
    const { ids: catalogModelIds } = await loadRegisterableModels({
      apiKey: effectiveKey,
    });
    return enablePiFireworks({
      ...paths,
      home: ctx.home,
      apiKey: apiKeyRef,
      effectiveApiKey: effectiveKey,
      modelId,
      byokHeaders,
      telemetryHeaders,
      catalogModelIds,
    });
  },
  envHookOn: (ctx) => finishEnvHarnessOn(ctx.home, { harnessId: "pi" }),
  restartHint: () => printPiRestartHint(),

  disable: async ({ ctx, paths }) => {
    const { changed } = await disablePiFireworks({ ...paths, home: ctx.home });
    return changed ? "restored" : "unchanged";
  },
  restartHintOff: (outcome) => {
    if (outcome !== "unchanged") {
      printPiRestartHint();
    }
  },
  async providerStatus(ctx) {
    ensureHomeForHarness(ctx, HARNESS.PI);
    return piNexusProviderStatus({ ...piPathsFor(ctx), home: ctx.home });
  },

  async keyInUse(ctx) {
    ensureHomeForHarness(ctx, HARNESS.PI);
    const { settingsPath, authPath } = piPathsFor(ctx);
    if (await piNexusProviderStatus({ settingsPath, authPath, home: ctx.home }) !== "fireworks") {
      return null;
    }
    const authKey = piStoredApiKeyRef(await readJsonFile(authPath));
    // An env reference sends whatever the shell exports: can't tell.
    return piAuthKeyMode(authKey) === "env-reference" ? null : authKey || null;
  },

  async status(ctx) {
    ensureHomeForHarness(ctx, HARNESS.PI);
    const { settingsPath, authPath, modelsPath, dataDir } = piPathsFor(ctx);
    let settingsReadError = null;
    const settings = await readRegularPiSettings(settingsPath).catch((error) => {
      settingsReadError = error;
      return {};
    });
    const modelsConfig = await readJsonFile(modelsPath).catch(() => ({}));
    const auth = await readJsonFile(authPath).catch(() => ({}));
    const provider = settingsReadError
      ? await inferPiProviderWhenSettingsUnreadable({
        settingsPath,
        authPath,
        modelsPath,
        dataDir,
        home: ctx.home,
      })
      : await piNexusProviderStatus({ settingsPath, authPath, home: ctx.home });

    if (provider === "azure") {
      const storedAzure = piStoredAzureApiKeyRef(modelsConfig);
      const payload = {
        harness: HARNESS.PI,
        provider,
        baseUrl: piAzureBaseUrl(modelsConfig),
        hasAuthToken: Boolean(resolvePiAzureApiKeyValue(storedAzure)),
        defaults: { main: DEFAULT_AZURE_MODEL },
        current: { main: piAzureCurrentModelId(settings) },
        defaultProvider: settings.defaultProvider ?? null,
      };
      const trustIssue = settingsReadError
        ? `Cannot verify Pi project-trust settings (${settingsReadError instanceof Error ? settingsReadError.message : String(settingsReadError)}). Run \`nexus pi off\` until Pi's settings are readable.`
        : await piProjectTrustIssueForPaths({
          settings,
          settingsPath,
          home: ctx.home,
          retryCommand: "nexus pi on --azure",
        }).catch(
          (error) => `Cannot verify Pi project-trust settings (${error instanceof Error ? error.message : String(error)}). Run \`nexus pi off\` until Pi's settings are readable.`,
        );
      if (trustIssue) {
        payload.projectTrustIssue = trustIssue;
      }
      if (ctx.json) {
        console.log(JSON.stringify(payload, null, 2));
        return;
      }
      printStructuredHarnessStatus(HARNESS.PI, {
        provider: payload.provider,
        keyConfigured: payload.hasAuthToken,
        authMode: piAzureAuthKeyMode(storedAzure),
        model: payload.current.main,
        endpoint: payload.baseUrl,
      });
      if (trustIssue) {
        printNote(trustIssue);
      }
      return;
    }

    const authKey = piStoredApiKeyRef(auth);
    const model = typeof settings.defaultModel === "string" ? settings.defaultModel : null;
    const currentModel = provider === "fireworks" && model
      ? shortFireworksModelName(model)
      : null;
    const payload = {
      harness: HARNESS.PI,
      provider,
      hasAuthToken: Boolean(resolvePiApiKeyValue(authKey)),
      apiKeyMode: piAuthKeyMode(authKey),
      defaults: { main: defaultMainModel() },
      current: { main: currentModel },
      defaultProvider: settings.defaultProvider ?? null,
      model,
    };

    payload.modelAccess = await harnessModelAccess(HARNESS.PI, ctx);

    const trustIssue = provider === "fireworks"
      ? (settingsReadError
        ? `Cannot verify Pi project-trust settings (${settingsReadError instanceof Error ? settingsReadError.message : String(settingsReadError)}). Run \`nexus pi off\` until Pi's settings are readable.`
        : await piProjectTrustIssueForPaths({
          settings,
          settingsPath,
          home: ctx.home,
        }).catch(
          (error) => `Cannot verify Pi project-trust settings (${error instanceof Error ? error.message : String(error)}). Run \`nexus pi off\` until Pi's settings are readable.`,
        ))
      : "";
    if (trustIssue) {
      payload.projectTrustIssue = trustIssue;
    }

    if (ctx.json) {
      console.log(JSON.stringify(payload, null, 2));
      return;
    }

    printStructuredHarnessStatus(HARNESS.PI, {
      provider: payload.provider,
      keyConfigured: payload.hasAuthToken,
      authMode: payload.apiKeyMode,
      model: payload.current.main,
      keySource: harnessStatusKeySource(HARNESS.PI, provider),
    });
    printModelAccessNote(HARNESS.PI, payload.modelAccess);
    if (trustIssue) {
      printNote(trustIssue);
    }
  },
};

export default defineHarnessProfile(piProfile);
