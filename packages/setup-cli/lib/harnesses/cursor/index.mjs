import {
  stripControlChars,
  printHarnessConnected,
  printNote,
  printRestartHint,
} from "../../cli/messages.mjs";
import {
  printStructuredHarnessStatus,
  printModelAccessNote,
} from "../../harness/status-display.mjs";
import {
  loadRegisterableModels,
} from "../../fireworks/models.mjs";
import { isFireworksKey } from "../../keys/key-type.mjs";
import {
  CURSOR_DEFAULT_MODE,
  ensureCursorStopped,
  cursorCurrentModelId,
  cursorProviderStatus,
  disableCursorFireworks,
  enableCursorAzure,
  enableCursorFireworks,
  fireconnectRegisteredModels,
  isCursorOpenaiBuiltinModel,
  readCursorState,
  relocateLegacyCursorBackups,
} from "./core.mjs";
import { DEFAULT_AZURE_MODEL } from "../../fireworks/azure-core.mjs";
import { shortFireworksModelName } from "../../fireworks/model-id.mjs";
import { grokByokSyncNote } from "./grok-byok.mjs";
import { GROK_BUILD_LABEL, cursorAppLabel } from "./app-label.mjs";
import { defineHarnessProfile, harnessModelAccess } from "../../harness/engine.mjs";
import {
  cursorPathsFor,
  ensureHomeForHarness,
} from "../../harness/context.mjs";
import { HARNESS } from "../../harness/id.mjs";
import { isHarnessEnabled } from "../../config/global-config.mjs";
import { harnessStatusKeySource } from "../../keys/api-key.mjs";
import {
  linuxSafeStorageIsObfuscatedFallback,
  linuxSafeStorageObfuscatedKeyNote,
  secretEncryptionUnavailableMessage,
} from "../vscode/safestorage.mjs";

/**
 * Harness-local Fireworks key for Cursor: the OpenAI key cell in state.vscdb.
 * Returns "" when none is present.
 * @param {import("../../harness/types.mjs").HarnessContext} ctx
 */
async function cursorResolveKey(ctx) {
  const { dbPath } = cursorPathsFor(ctx);
  const { openAIKey } = await readCursorState(dbPath);
  return isFireworksKey(openAIKey) ? openAIKey.trim() : "";
}

/**
 * What the picker shows after `on`. Named for the app Nexus wrote (Grok Build
 * or Cursor) and the command that drives it.
 * @param {string} label
 * @param {{ autoScoped?: boolean, autoScope?: string, autoModel?: string }} result
 */
export function cursorPickerNote(label, result) {
  const command = label === GROK_BUILD_LABEL ? "grok" : "cursor";
  if (result.autoScoped) {
    // Name the stored scope: it may allow Vertex, not only Fireworks.
    const scope = result.autoScope ? ` (${stripControlChars(result.autoScope)})` : "";
    return `Nexus Auto carries your \`nexus auto\` scope${scope} in its model id (${stripControlChars(result.autoModel ?? "")}), `
      + "so it routes only within the scope. "
      + `Run \`nexus auto --reset\` and then \`nexus ${command}\` to let it use your Provider Keys again.`;
  }
  return `Only Fireworks models are listed while Nexus CLI is on; ${label}'s built-ins are hidden until \`nexus ${command} off\`. `
    + "Nexus Auto can still route to GPT or Claude through your Provider Keys.";
}

/** The Fireworks models Cursor selects while routed (see HarnessAdapter.configuredModels). */
async function cursorConfiguredModels(ctx) {
  const { blob, openAIKey } = await readCursorState(cursorPathsFor(ctx).dbPath, { keychain: false });
  if (cursorProviderStatus(blob, openAIKey) !== "fireworks") {
    return [];
  }
  const registered = fireconnectRegisteredModels(blob);
  // Cursor's own models share the selection: only a Nexus-registered pick is ours.
  const current = cursorCurrentModelId(blob, CURSOR_DEFAULT_MODE);
  return [
    // `nexus/auto` is matched as `auto` by the shared catalog check.
    ...(current && registered.includes(current) ? [{ slot: "main", model: current }] : []),
    ...registered.map((model) => ({ slot: "picker", model })),
  ];
}

export default defineHarnessProfile({
  id: HARNESS.CURSOR,
  label: "Cursor",
  configuredModels: cursorConfiguredModels,
  // A GPT id skips the catalog check so `on` refuses it with the reason;
  // `status` still reports a legacy GPT row as blocked.
  validatesRequestedModel: isCursorOpenaiBuiltinModel,
  resolveKey: cursorResolveKey,
  keyEnvRef: "${FIREWORKS_API_KEY}",
  getExistingHarnessKey: cursorResolveKey,
  paths: (ctx) => cursorPathsFor(ctx),
  // Cursor's override UI can't attach local BYOK headers, so only
  // pure-Fireworks firerouter paths (no Anthropic model in them) are usable.
  firerouter: {
    byok: "none",
    autoCatalog: true,
  },
  azure: {
    read: async (_ctx, { dbPath }) => {
      const { blob, openAIKey } = await readCursorState(dbPath);
      return {
        active: cursorProviderStatus(blob, openAIKey) === "azure",
        storedKey: openAIKey,
        storedBaseUrl: typeof blob.openAIBaseUrl === "string" ? blob.openAIBaseUrl : "",
        model: cursorCurrentModelId(blob, CURSOR_DEFAULT_MODE) || DEFAULT_AZURE_MODEL,
      };
    },
    enable: async ({ ctx, paths, apiKey, baseUrl }) => {
      await relocateLegacyCursorBackups({ home: ctx.home, dataDir: paths.dataDir });
      await ensureCursorStopped({ force: ctx.force, home: ctx.home });
      const result = await enableCursorAzure({
        dbPath: paths.dbPath,
        dataDir: paths.dataDir,
        home: ctx.home,
        apiKey,
        baseUrl,
        modelId: ctx.main,
      });
      // `restart` gets only the result, so carry the app name for its hint.
      return { ...result, appLabel: cursorAppLabel({ home: ctx.home }) };
    },
    restart: (result) => {
      const grokNote = grokByokSyncNote(result?.grokByok);
      if (grokNote) {
        printNote(grokNote);
      }
      printRestartHint(`Quit & reopen ${result?.appLabel || "Cursor"} for the change to take effect.`);
    },
  },
  enable: async ({ ctx, paths, effectiveKey, modelId, autoProviders = null }) => {
    // Register the preferred catalog. A
    // TTL-cached snapshot serves offline; a cold start with no network must
    // fail the `on` rather than register from an empty model list. When no
    // catalog entries are available at all, treat it as unavailable so a
    // previous online run's registered models are trusted instead of wiped.
    const { ids: extraModels, available: catalogAvailable } = await loadRegisterableModels({
      apiKey: effectiveKey,
    });
    await relocateLegacyCursorBackups({ home: ctx.home, dataDir: paths.dataDir });
    await ensureCursorStopped({ force: ctx.force, home: ctx.home });
    return enableCursorFireworks({
      dbPath: paths.dbPath,
      dataDir: paths.dataDir,
      home: ctx.home,
      apiKey: effectiveKey,
      modelId,
      extraModels,
      catalogUnavailable: !catalogAvailable,
      autoProviders,
    });
  },
  printConnected: ({ ctx, result }) => {
    printHarnessConnected(cursorAppLabel({ home: ctx.home }), { model: result.model });
    // Both ids come from the app's database: print them without control characters.
    const switchedTo = stripControlChars(result.model);
    if (result.replacedModel) {
      printNote(`Built-in "${stripControlChars(result.replacedModel)}" doesn't go through Fireworks — switched to ${switchedTo}.`);
    }
    if (result.scopeReplacedModel) {
      printNote(`"${stripControlChars(result.scopeReplacedModel)}" is hidden by your \`nexus auto\` scope — switched to ${switchedTo}.`);
    }
    printNote(cursorPickerNote(cursorAppLabel({ home: ctx.home }), result));
    if (result.moltenPicks === "set") {
      printNote(`New chats in ${cursorAppLabel({ home: ctx.home })}'s agent window start on ${switchedTo}.`);
    } else if (result.moltenPicks === "unreadable" || result.moltenPicks === "failed") {
      printNote(
        `Couldn't update the model picks in ${cursorAppLabel({ home: ctx.home })}'s agent window. `
        + `If a new chat there starts on another model, pick ${switchedTo}.`,
      );
    }
    const grokNote = grokByokSyncNote(result.grokByok);
    if (grokNote) {
      printNote(grokNote);
    }
    if (linuxSafeStorageIsObfuscatedFallback()) {
      printNote(
        "Note: no Secret Service (libsecret) was detected for Cursor's Electron safeStorage on this Linux host, "
          + "so Cursor will obfuscate (not encrypt) the stored key. Install gnome-keyring + secret-service for real encryption. "
          + "(Nexus CLI's own API key storage shown in `nexus status` is separate.)",
      );
    } else if (result.obfuscatedKey) {
      printNote(linuxSafeStorageObfuscatedKeyNote("cursor"));
    }
    if (result.encrypted === false) {
      // The encrypted `secret://` key cell couldn't be written (Cursor's Safe
      // Storage key isn't in the OS keychain yet — usually means Cursor hasn't
      // been launched). Only the legacy plaintext cell was written, which older
      // Cursor reads but modern Cursor ignores, so the key won't take effect on
      // a modern build until Cursor has created its Safe Storage key.
      printNote(`Warning: ${secretEncryptionUnavailableMessage("cursor")}`);
    }
  },
  restartHint: ({ ctx }) => printRestartHint(`Quit & reopen ${cursorAppLabel({ home: ctx.home })} for the change to take effect.`),

  // Cursor stores its key in a SQLite secret (no shell env hook), and must be
  // stopped before writing.
  envHookOff: false,
  prepareOff: (ctx) => (ctx.ensureCursorStopped ?? ensureCursorStopped)({ force: ctx.force, home: ctx.home }),
  disable: async ({ ctx, paths }) => {
    await relocateLegacyCursorBackups({ home: ctx.home, dataDir: paths.dataDir });
    let azureReplacementDisabled = false;
    const outcome = await disableCursorFireworks({
      dbPath: paths.dbPath,
      dataDir: paths.dataDir,
      home: ctx.home,
      onAzureDisabled: () => { azureReplacementDisabled = true; },
      onMoltenPicksFailed: () => printNote(
        `Couldn't restore the model picks in ${cursorAppLabel({ home: ctx.home })}'s agent window; `
        + "it may still start new chats on a Nexus model. Nexus kept their backup. "
        + "Quit the app and run `nexus grok off` again, or pick another model there.",
      ),
      onDeferred: ctx.explicitOff ? () => printNote(
        "NEXUS_GROK_BYOK_SYNC is off. Grok Build's agent window may still use Nexus. "
        + "To disconnect it manually, open Settings → Models and turn off the Nexus route. "
        + "Nexus kept the window backup. To restore it, unset NEXUS_GROK_BYOK_SYNC and run "
        + "`nexus grok off` again with the same path options.",
      ) : undefined,
    });
    if (ctx.explicitOff && azureReplacementDisabled) {
      printNote(
        "Grok Build kept your replacement Azure settings. Azure remains disabled. "
        + "To use it, open Settings → Models and enable Azure.",
      );
    }
    return outcome;
  },
  restartHintOff: (_outcome, { ctx }) => printRestartHint(`Quit & reopen ${cursorAppLabel({ home: ctx.home })} for full effect.`),
  async providerStatus(ctx) {
    ensureHomeForHarness(ctx, HARNESS.CURSOR);
    const paths = cursorPathsFor(ctx);
    await relocateLegacyCursorBackups({ home: ctx.home, dataDir: paths.dataDir });
    const { blob, openAIKey } = await readCursorState(paths.dbPath, { keychain: false });
    return cursorProviderStatus(blob, openAIKey);
  },

  // The plain cell only: decrypting the `secret://` cell would cost a
  // keychain prompt. readCursorState trusts it only while Cursor still points
  // at the gateway, so an unknown key reads as null.
  async keyInUse(ctx) {
    ensureHomeForHarness(ctx, HARNESS.CURSOR);
    const { blob, openAIKey } = await readCursorState(cursorPathsFor(ctx).dbPath, { keychain: false });
    return cursorProviderStatus(blob, openAIKey) === "fireworks" ? openAIKey || null : null;
  },

  async status(ctx) {
    ensureHomeForHarness(ctx, HARNESS.CURSOR);
    const paths = cursorPathsFor(ctx);
    await relocateLegacyCursorBackups({ home: ctx.home, dataDir: paths.dataDir });
    const { dbPath } = paths;
    const enabled = await isHarnessEnabled(ctx.home, HARNESS.CURSOR);
    const { blob, openAIKey, keyStored } = await readCursorState(dbPath, { keychain: false });
    const provider = cursorProviderStatus(blob, openAIKey);
    const baseUrl = blob.openAIBaseUrl ?? null;

    if (provider === "azure") {
      const deployment = cursorCurrentModelId(blob, CURSOR_DEFAULT_MODE)
        || (fireconnectRegisteredModels(blob)[0] ?? null);
      const payload = {
        harness: HARNESS.CURSOR,
        enabled,
        provider: "azure",
        baseUrl,
        modelProvider: "fireworks-azure",
        hasKey: keyStored,
        defaults: { main: DEFAULT_AZURE_MODEL },
        current: { main: deployment },
      };
      if (ctx.json) {
        console.log(JSON.stringify(payload, null, 2));
        return;
      }
      printStructuredHarnessStatus(HARNESS.CURSOR, {
        provider: payload.provider,
        keyConfigured: payload.hasKey,
        authMode: "literal",
        model: payload.current.main,
        endpoint: payload.baseUrl,
      });
      return;
    }

    const keyType = provider === "none" ? "none" : "fireworks";
    const registered = fireconnectRegisteredModels(blob).map(shortFireworksModelName);

    const payload = {
      harness: HARNESS.CURSOR,
      enabled,
      provider,
      baseUrl,
      useOpenAIKey: Boolean(blob.useOpenAIKey),
      hasKey: keyStored,
      keyType,
      registeredModels: registered,
      current: {
        main: shortFireworksModelName(cursorCurrentModelId(blob, CURSOR_DEFAULT_MODE)) || null,
      },
    };

    payload.modelAccess = await harnessModelAccess(HARNESS.CURSOR, ctx);

    if (ctx.json) {
      console.log(JSON.stringify(payload, null, 2));
      return;
    }

    printStructuredHarnessStatus(HARNESS.CURSOR, {
      provider: payload.provider,
      keyConfigured: payload.hasKey,
      authMode: "literal",
      model: payload.current.main === "default" ? null : payload.current.main,
      registeredModels: registered,
      keySource: harnessStatusKeySource(HARNESS.CURSOR, provider, { whenFireworks: false }),
    });
    printModelAccessNote(HARNESS.CURSOR, payload.modelAccess);
  },
});
