import process from "node:process";
import { printModelAccessNote, printStructuredHarnessStatus } from "../../harness/status-display.mjs";
import { printNote, printPiRoamRestartHint } from "../../cli/messages.mjs";
import { readGlobalConfig } from "../../config/global-config.mjs";
import { defaultMainModel, shortFireworksModelName } from "../../fireworks/model-id.mjs";
import { loadRegisterableModels } from "../../fireworks/models.mjs";
import { envVarFromApiKeyRef, isEnvConfigRef } from "../../keys/config-ref.mjs";
import { isFireworksShapedKey } from "../../keys/key-type.mjs";
import { LIVE_KEY } from "../../keys/key-current.mjs";
import { defineHarnessProfile, harnessModelAccess } from "../../harness/engine.mjs";
import {
  customHarnessPathOverrides,
  ensureHomeForHarness,
  formatHarnessRepairCommand,
  piRoamPathsFor,
} from "../../harness/context.mjs";
import { HARNESS } from "../../harness/id.mjs";
import { warn } from "../../ui.mjs";
import { sanitize, sanitizeSingleLine } from "../../ui/sanitize.mjs";
import { harnessStatusKeySource } from "../../keys/api-key.mjs";
import { fireworksInferenceUrl, recordedHarnessResidency } from "../../fireworks/residency.mjs";
import {
  PI_ROAM_API_KEY_ENV,
  PI_ROAM_FIREWORKS_BASE_URL,
  PI_ROAM_PROVIDER_ID,
} from "./constants.mjs";
import {
  PI_ROAM_AND_TRY_AGAIN_SUFFIX,
  PI_ROAM_INVALID_JSON_FIX_HINT,
  PI_ROAM_TRY_AGAIN_SUFFIX,
  disablePiRoamFireworks,
  enablePiRoamFireworks,
  inspectPiRoamBackup,
  piRoamBackupPath,
  piRoamEntryKeyCommand,
  piRoamModelIds,
  piRoamNexusEntry,
  piRoamRoutedByNexus,
  piRoamStoredKey,
  readPiRoamBackup,
  readPiRoamModelsIfExists,
  retirePiRoamBackup,
} from "./core.mjs";
import {
  PI_ROAM_KEY_COMMAND_NO_STORED_KEY,
  isNexusPiRoamKeyCommand,
  piRoamKeyCommandNote,
  piRoamKeyCommandProblem,
  piRoamKeyCommandReadsHome,
  piRoamKeyCommandTargetHome,
  planPiRoamKeyCommand,
} from "./key-helper.mjs";

const LABEL = "Pi Roam";

/** Status reads never throw or block: an unreadable models.json reads as not routed. */
async function readRouted(ctx) {
  const { models } = await readPiRoamModelsIfExists(piRoamPathsFor(ctx).modelsPath, { lenient: true });
  return piRoamRoutedByNexus(models) ? models : null;
}

const OFFLINE_NOTE = "Couldn't load your model list, so Pi Roam gets only the selected model for now. "
  + "Run `nexus pi-roam on` again when you're online.";

const INVALID_JSON_REPAIR_SUFFIX = `${PI_ROAM_INVALID_JSON_FIX_HINT}${PI_ROAM_AND_TRY_AGAIN_SUFFIX}`;

function piRoamRepairCommand(ctx) {
  return formatHarnessRepairCommand(
    "nexus pi-roam on",
    customHarnessPathOverrides(ctx, HARNESS.PI_ROAM, piRoamPathsFor),
  );
}

function formatPiRoamReadErrorNote(message, repair = "`nexus pi-roam on`") {
  if (message.endsWith(INVALID_JSON_REPAIR_SUFFIX)) {
    return `${message.slice(0, -PI_ROAM_AND_TRY_AGAIN_SUFFIX.length)}, then run ${repair}.`;
  }
  if (message.endsWith(PI_ROAM_TRY_AGAIN_SUFFIX)) {
    return `${message.slice(0, -PI_ROAM_TRY_AGAIN_SUFFIX.length)} Run ${repair} to try again.`;
  }
  return `${message} Fix it, then run ${repair}.`;
}

/** The model listed first, which `on` selected (see HarnessAdapter.configuredModels). */
async function piRoamConfiguredModels(ctx) {
  const models = await readRouted(ctx);
  const first = models ? piRoamModelIds(models)[0] : "";
  return first ? [{ slot: "main", model: shortFireworksModelName(first) }] : [];
}

export default defineHarnessProfile({
  id: HARNESS.PI_ROAM,
  label: LABEL,
  configuredModels: piRoamConfiguredModels,
  resolveKey: async (ctx) => piRoamStoredKey(await readRouted(ctx)),
  paths: (ctx) => piRoamPathsFor(ctx),
  keyEnvRef: PI_ROAM_API_KEY_ENV,
  firerouter: null,
  telemetryHeaders: true,
  // Only from an entry `on` will take over: a foreign one is refused.
  getExistingHarnessKey: async (_ctx, paths) => {
    const { models } = await readPiRoamModelsIfExists(paths.modelsPath);
    return piRoamRoutedByNexus(models) ? piRoamStoredKey(models) : "";
  },
  enable: async ({ ctx, paths, effectiveKey, modelId, residency, carriedBackup = null, byokHeaders = {}, telemetryHeaders = {} }) => {
    // A TTL-cached snapshot serves offline; with neither, `on` still connects
    // with the models already listed plus the selected one.
    let catalogModelIds = [];
    let catalogAvailable = false;
    try {
      ({ ids: catalogModelIds, available: catalogAvailable } = await loadRegisterableModels({ apiKey: effectiveKey }));
    } catch {
      catalogModelIds = [];
      catalogAvailable = false;
    }
    if (!catalogAvailable && catalogModelIds.length === 0 && !ctx?.quiet) printNote(OFFLINE_NOTE);
    const plan = await planPiRoamKeyCommand({ home: ctx.home, effectiveKey });
    if (!ctx?.quiet) {
      const note = piRoamKeyCommandNote(plan.blocker);
      if (note) printNote(note);
    }
    return enablePiRoamFireworks({
      modelsPath: paths.modelsPath,
      dataDir: paths.dataDir,
      effectiveApiKey: effectiveKey,
      keyCommand: plan.command,
      modelId,
      residency,
      headers: { ...telemetryHeaders, ...byokHeaders },
      catalogModelIds,
      catalogAvailable,
      carriedBackup,
    });
  },
  restartHint: () => printPiRoamRestartHint(),
  disable: ({ paths, recreatedBackup }) => disablePiRoamFireworks({
    recreatedBackup,
    modelsPath: paths.modelsPath,
    dataDir: paths.dataDir,
  }),
  backupPath: (paths) => piRoamBackupPath(paths.dataDir, paths.modelsPath),
  inspectBackup: (paths) => inspectPiRoamBackup(paths),
  readBackup: (paths) => readPiRoamBackup(paths),
  retireBackup: (paths) => retirePiRoamBackup(paths),
  restartHintOff: (outcome) => {
    if (outcome !== "unchanged") {
      printPiRoamRestartHint({ off: true });
    }
  },
  // Strict read: an unreadable models.json throws, so restore decisions fall
  // back to the recorded enabled flag instead of dropping the backup.
  async providerStatus(ctx) {
    ensureHomeForHarness(ctx, HARNESS.PI_ROAM);
    const { models } = await readPiRoamModelsIfExists(piRoamPathsFor(ctx).modelsPath);
    return piRoamRoutedByNexus(models) ? "fireworks" : null;
  },

  async keyInUse(ctx) {
    ensureHomeForHarness(ctx, HARNESS.PI_ROAM);
    const models = await readRouted(ctx);
    const command = piRoamEntryKeyCommand(models);
    if (command) return piRoamKeyCommandReadsHome(command, ctx.home) ? LIVE_KEY : null;
    return piRoamStoredKey(models) || null;
  },

  async keyFetchProblem(ctx) {
    try {
      ensureHomeForHarness(ctx, HARNESS.PI_ROAM);
      const command = piRoamEntryKeyCommand(await readRouted(ctx));
      return command ? piRoamKeyCommandProblem(command, { repairText: `Run ${piRoamRepairCommand(ctx)} to repair it.` }) : "";
    } catch {
      return "";
    }
  },

  async status(ctx) {
    ensureHomeForHarness(ctx, HARNESS.PI_ROAM);
    const read = await readPiRoamModelsIfExists(piRoamPathsFor(ctx).modelsPath, { lenient: true });
    const models = piRoamRoutedByNexus(read.models) ? read.models : null;
    const routed = Boolean(models);
    const rawEntryKey = routed ? piRoamNexusEntry(models)?.apiKey : "";
    const rawApiKey = typeof rawEntryKey === "string" ? rawEntryKey.trim() : "";
    const storedKey = routed ? piRoamStoredKey(models) : "";
    const command = routed ? piRoamEntryKeyCommand(models) : "";
    const envVar = envVarFromApiKeyRef(rawApiKey, PI_ROAM_API_KEY_ENV);
    const envRef = Boolean(envVar);
    const literalKey = storedKey && !rawApiKey.startsWith("$") && !envRef ? storedKey : "";
    const apiKeyMode = !routed
      ? "missing"
      : command
        ? "helper"
        : envRef
          ? "env-reference"
          : literalKey
            ? "literal"
            : "missing";
    const usesNexusHelper = apiKeyMode === "helper" && isNexusPiRoamKeyCommand(command);
    const repairCommand = piRoamRepairCommand(ctx);
    let hasAuthToken = false;
    let keyFetchProblem = "";
    if (apiKeyMode === "literal") {
      hasAuthToken = isFireworksShapedKey(literalKey);
    } else if (apiKeyMode === "env-reference") {
      const envVal = Object.hasOwn(process.env, envVar) ? process.env[envVar] : undefined;
      hasAuthToken = isFireworksShapedKey(envVal?.trim());
    } else if (apiKeyMode === "helper") {
      if (usesNexusHelper) {
        // Keychain-free check: config.json's key reference says whether Nexus holds a key.
        const helperHome = piRoamKeyCommandTargetHome(command) || ctx.home;
        const config = helperHome ? await readGlobalConfig(helperHome).catch(() => null) : null;
        const ref = typeof config?.apiKey === "string" ? config.apiKey.trim() : "";
        const hasStoredKey = config ? Boolean(ref) && !isEnvConfigRef(ref) : null;
        keyFetchProblem = piRoamKeyCommandProblem(command, { repairText: `Run ${repairCommand} to repair it.` })
          || (hasStoredKey === false ? PI_ROAM_KEY_COMMAND_NO_STORED_KEY : "");
        hasAuthToken = !keyFetchProblem && (hasStoredKey ?? true);
      } else {
        hasAuthToken = true;
      }
    }
    const ids = routed ? piRoamModelIds(models) : [];
    const payload = {
      harness: HARNESS.PI_ROAM,
      provider: routed ? "fireworks" : null,
      // This file's own endpoint: configs connected in different regions differ.
      baseUrl: routed ? piRoamNexusEntry(models).baseUrl
        : fireworksInferenceUrl(PI_ROAM_FIREWORKS_BASE_URL, recordedHarnessResidency(HARNESS.PI_ROAM, ctx.home)),
      modelProvider: PI_ROAM_PROVIDER_ID,
      modelsPath: piRoamPathsFor(ctx).modelsPath,
      hasAuthToken,
      apiKeyMode,
      ...(usesNexusHelper ? { keyFetchProblem } : {}),
      defaults: { main: shortFireworksModelName(defaultMainModel()) },
      current: { main: ids[0] ? shortFireworksModelName(ids[0]) : null },
      models: ids.map(shortFireworksModelName),
      ...(read.error ? { readError: read.error } : {}),
    };

    payload.modelAccess = await harnessModelAccess(HARNESS.PI_ROAM, ctx);

    if (ctx.json) {
      console.log(JSON.stringify(payload, null, 2));
      return;
    }

    printStructuredHarnessStatus(HARNESS.PI_ROAM, {
      provider: payload.provider,
      keyConfigured: payload.hasAuthToken,
      authMode: payload.apiKeyMode,
      model: payload.current.main ? sanitize(payload.current.main) : payload.current.main,
      keySource: harnessStatusKeySource(HARNESS.PI_ROAM, payload.provider, {
        authMode: payload.apiKeyMode,
        usesNexusHelper,
      }),
    });
    if (payload.keyFetchProblem) {
      console.log("");
      console.log(warn(payload.keyFetchProblem));
    }
    if (read.error) printNote(sanitizeSingleLine(formatPiRoamReadErrorNote(read.error, repairCommand)));
    printModelAccessNote(HARNESS.PI_ROAM, payload.modelAccess);
  },
});
