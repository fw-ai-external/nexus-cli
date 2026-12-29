import { existsSync } from "node:fs";

import { isEnabledFireworksHarness, readGlobalConfig } from "../../config/global-config.mjs";
import { MigrationSkippedError } from "../../system/migration-skip.mjs";
import { cursorPathsFor } from "../../harness/context.mjs";
import { HARNESS } from "../../harness/id.mjs";
import { isFireworksKey } from "../../keys/key-type.mjs";
import { activeAccountResidency, fireworksInferenceUrl, isFireworksInferenceUrl } from "../../fireworks/residency.mjs";
import {
  APPLICATION_USER_KEY,
  CURSOR_FIREWORKS_BASE_URL,
  cursorBackupDirFor,
  cursorLocalStatePath,
  cursorProviderStatus,
  dropCursorFirerouterSelection,
  grokEditorRoute,
  readCursorBackup,
  readCursorState,
} from "./core.mjs";
import {
  GROK_BYOK_FIREWORKS_KEYS,
  GROK_BYOK_INVALID_OWNER_MESSAGE,
  enableGrokByok,
  grokByokPath,
  grokByokSyncEnabled,
  grokFireworksSyncCurrent,
  mergeGrokByokFireworks,
} from "./grok-byok.mjs";
import { applyCursorWrites, isCursorRunning } from "./sqlite.mjs";

/**
 * Move a Nexus-routed Cursor install off FireRouter on upgrade: a mode
 * whose selected model is a FireRouter route becomes `nexus/auto` (the row
 * itself is registered by the upgrade's auto backfill, which runs later in
 * the same finalize), and FireRouter rows leave the picker lists. No-ops
 * when Cursor isn't Nexus-routed, when nothing names a FireRouter route,
 * or while Cursor is running (its exit rewrite would discard the edit).
 * The `off` snapshot lives outside the blob, so it is never touched.
 * @param {string} home
 * @param {{ isRunning?: () => boolean }} [options]
 * @returns {Promise<boolean>} true when the blob was rewritten
 */
export async function migrateCursorFirerouterOnUpgrade(home, { isRunning = isCursorRunning } = {}) {
  if (!home) {
    return false;
  }
  const { harnesses } = await readGlobalConfig(home);
  if (!isEnabledFireworksHarness(harnesses, HARNESS.CURSOR)) {
    return false;
  }
  const dbPath = cursorPathsFor({ home }).dbPath;
  if (!existsSync(dbPath)) {
    return false;
  }
  const { blob, openAIKey } = await readCursorState(dbPath, { keychain: false });
  if (cursorProviderStatus(blob, openAIKey) !== "fireworks") {
    return false;
  }
  const { blob: next, changed } = dropCursorFirerouterSelection(blob);
  if (!changed) {
    return false;
  }
  if (isRunning()) {
    throw new MigrationSkippedError("Cursor is running");
  }
  await applyCursorWrites(dbPath, [
    { op: "set", key: APPLICATION_USER_KEY, value: JSON.stringify(next) },
  ]);
  return true;
}

/**
 * Sync Grok Build's agent window BYOK store (`~/.grok/build-desktop/byok.json`)
 * with the Fireworks route Nexus already wrote to `state.vscdb`. Installs
 * routed before this sync keep whatever the engine seeded earlier (an older
 * key, or the toggle reset), and the engine never re-reads the editor's key or
 * toggle once its own store holds a key. No-ops when Cursor isn't routed
 * through Fireworks, when the store doesn't exist yet (a fresh engine imports
 * the editor state itself), when the window has no saved Fireworks route,
 * when the user cleared it or selected Azure or Bedrock,
 * or while Cursor or Grok Build is running.
 * @param {string} home
 * @param {{ isRunning?: () => boolean }} [options]
 * @returns {Promise<boolean>} true when the store was rewritten
 */
export async function migrateCursorGrokByokOnUpgrade(home, { isRunning = isCursorRunning } = {}) {
  if (!home || !grokByokSyncEnabled()) {
    return false;
  }
  const { harnesses } = await readGlobalConfig(home);
  if (!isEnabledFireworksHarness(harnesses, HARNESS.CURSOR)) {
    return false;
  }
  const { dbPath, dataDir } = cursorPathsFor({ home });
  if (!existsSync(dbPath) || !existsSync(grokByokPath(home))) {
    return false;
  }
  const { blob, openAIKey } = await readCursorState(dbPath, { keychain: false });
  if (cursorProviderStatus(blob, openAIKey) !== "fireworks" || !isFireworksKey(openAIKey)) {
    return false;
  }
  const baseUrl = typeof blob.openAIBaseUrl === "string"
    && isFireworksInferenceUrl(blob.openAIBaseUrl, CURSOR_FIREWORKS_BASE_URL)
    ? blob.openAIBaseUrl
    : fireworksInferenceUrl(CURSOR_FIREWORKS_BASE_URL, activeAccountResidency("cursor"));
  if (grokFireworksSyncCurrent({ home, dbPath, apiKey: openAIKey, baseUrl })) {
    return false;
  }
  if (isRunning()) {
    throw new MigrationSkippedError("Cursor is running");
  }
  const editorDataDir = cursorBackupDirFor(home, dataDir, dbPath);
  const backup = await readCursorBackup(editorDataDir, dbPath);
  const status = await enableGrokByok({
    home,
    dataDir,
    dbPath,
    localStatePath: cursorLocalStatePath(dbPath),
    editorDataDir,
    priorRoute: grokEditorRoute(blob, openAIKey, backup.snapshot),
    patch: (settings) => mergeGrokByokFireworks(settings, { apiKey: openAIKey, baseUrl }),
    ownedKeys: GROK_BYOK_FIREWORKS_KEYS,
    clearedKey: "openAIKey",
    repairFireworksOnly: true,
  });
  if (status === "invalid-owner") {
    throw new Error(GROK_BYOK_INVALID_OWNER_MESSAGE);
  }
  if (status === "unreadable" || status === "unavailable") {
    throw new Error("Grok Build's agent window settings could not be updated");
  }
  return status === "updated";
}
