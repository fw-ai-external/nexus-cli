import claude from "../harnesses/claude/index.mjs";
import claudeDesktop from "../harnesses/claude-desktop/index.mjs";
import codex from "../harnesses/codex/index.mjs";
import copilotApp from "../harnesses/copilot-app/index.mjs";
import copilotCli from "../harnesses/copilot-cli/index.mjs";
import cursor from "../harnesses/cursor/index.mjs";
import deepseek from "../harnesses/deepseek/index.mjs";
import { deepseekNeedsRestore, hasDeepseekSettingsBackups } from "../harnesses/deepseek/core.mjs";
import hermes from "../harnesses/hermes/index.mjs";
import { hermesHasBackup } from "../harnesses/hermes/core.mjs";
import droid from "../harnesses/droid/index.mjs";
import { droidHasBackup } from "../harnesses/droid/core.mjs";
import piRoam from "../harnesses/pi-roam/index.mjs";
import { piRoamHasBackup } from "../harnesses/pi-roam/core.mjs";
import opencode from "../harnesses/opencode/index.mjs";
import pi from "../harnesses/pi/index.mjs";
import vscode, { vscodeNeedsRestore } from "../harnesses/vscode/index.mjs";
import { hasPendingGrokByokOwner } from "../harnesses/cursor/grok-byok.mjs";
import { isHarnessRouted } from "./engine.mjs";
import { deepseekPathsFor, deepseekRestoreOverrides, droidPathsFor, hermesPathsFor, piRoamPathsFor } from "./context.mjs";
import { HARNESSES } from "./id.mjs";
import { readGlobalConfig } from "../config/global-config.mjs";

/** @typedef {import("./types.mjs").HarnessAdapter} HarnessAdapter */

const REGISTRY = new Map(
  [claude, claudeDesktop, opencode, codex, pi, piRoam, cursor, vscode, copilotApp, copilotCli, deepseek, hermes, droid].map((adapter) => [adapter.id, adapter]),
);

/**
 * @param {string} id
 * @returns {HarnessAdapter}
 */
export function getHarness(id) {
  const adapter = REGISTRY.get(id);
  if (!adapter) {
    throw new Error(`Unknown harness: ${id}. Choose one of: ${HARNESSES.join(", ")}`);
  }
  return adapter;
}

/**
 * @returns {HarnessAdapter[]}
 */
export function listHarnesses() {
  return [...REGISTRY.values()];
}

/**
 * Ids of the harnesses whose own config routes through Fireworks, in registry
 * order. Local reads only; path overrides are cleared so every harness resolves
 * its default location under `home`.
 *
 * Reads each harness's config (`isHarnessRouted`) rather than Nexus's
 * `enabled` flag, which can drift.
 * @param {import("./types.mjs").HarnessContext} ctx
 * @param {string} home
 * @returns {Promise<string[]>}
 */
export async function listRoutedHarnessIds(ctx, home) {
  return listMatchingHarnessIds(ctx, home, isHarnessRouted);
}

export async function listHarnessIdsToRestore(ctx, home, { onUnverified } = {}) {
  const config = await readGlobalConfig(home).catch(() => null);
  return listMatchingHarnessIds(ctx, home, async (adapter, harnessCtx) => {
    if (adapter === deepseek) {
      if (!config || config.harnesses.deepseek?.customPaths?.length) return true;
      for (const overrides of deepseekRestoreOverrides(home)) {
        const paths = deepseekPathsFor({ ...harnessCtx, ...overrides });
        if (await deepseekNeedsRestore(paths).catch(() => true) || await hasDeepseekSettingsBackups(paths.dataDir).catch(() => true)) return true;
      }
    }
    if (adapter === vscode && (ctx.platform ?? process.platform) === "win32") return vscodeNeedsRestore(harnessCtx);
    if (adapter === droid && await droidHasBackup(droidPathsFor(harnessCtx))) return true;
    if (adapter === hermes && await hermesHasBackup(hermesPathsFor(harnessCtx))) return true;
    if (adapter === piRoam && await piRoamHasBackup(piRoamPathsFor(harnessCtx))) return true;
    // A pending agent-window restore outlives the editor's routing markers
    // (and may belong to a custom --db-path or --data-dir session): keep
    // Cursor eligible for uninstall recovery until the owner snapshot is restored.
    if (adapter === cursor && hasPendingGrokByokOwner(harnessCtx.home)) return true;
    return isHarnessRouted(adapter, harnessCtx).catch(() => {
      onUnverified?.(adapter);
      return false;
    });
  });
}

async function listMatchingHarnessIds(ctx, home, matches) {
  const ids = [];
  for (const adapter of listHarnesses()) {
    if (await matches(adapter, { ...ctx, home, settingsPath: "", configPath: "", dataDir: "" })) {
      ids.push(adapter.id);
    }
  }
  return ids;
}
