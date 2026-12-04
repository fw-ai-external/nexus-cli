/**
 * Pure picker-lineup logic shared by the profile lane (writes the profile)
 * and the shim (answers /v1/models and maps request model names). Leaf
 * module: no config, keys, or harness imports — the KeepAlive shim must not
 * pull the CLI's full module graph (a missing runtime package would
 * crash-loop the launchd agent instead of self-healing).
 */
import { readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { AUTO_MODEL_ID, canonicalAutoModelId, AUTO_INSTANT_MODEL_ID } from "../../fireworks/model-specs.mjs";
import { autoCatalogEntryId } from "../../fireworks/models.mjs";

/**
 * Claude Desktop's per-deployment data directory (Electron `userData`):
 * - macOS: ~/Library/Application Support/<name>
 * - Linux: $XDG_CONFIG_HOME/<name>, else ~/.config/<name>
 * - win32: the MSIX build keeps both deployments under %LOCALAPPDATA%: the 3p
 *   one in %LOCALAPPDATA%\Claude-3p and the first-party one in
 *   %LOCALAPPDATA%\Claude-Data\<package family dir> (a single `claude_*`
 *   directory, e.g. `claude_pzs8sxrjxfjjc`). %APPDATA% holds no Claude data on
 *   that build, so it stays the fallback for another name and for a machine
 *   whose Claude-Data layout cannot be read.
 * On macOS and Linux the app derives the 3p directory as the first-party one
 * plus "-3p", so both deployments are siblings and share one layout; on win32
 * the two roots differ, so each name is mapped on its own.
 * XDG_CONFIG_HOME, %APPDATA% and %LOCALAPPDATA% are honored only for the real
 * home: `--home <dir>` redirects everything under that dir (tests, sandboxes),
 * and an inherited value would escape it.
 * Platforms absent from this list keep the macOS layout; `on` refuses them
 * before any write (`SUPPORTED_PLATFORMS` still excludes win32 until M10.R18).
 * @param {string} home
 * @param {string} name
 * @param {{ platform?: string, env?: Record<string, string | undefined>, realHome?: string,
 *   listPackages?: (dir: string) => string[] }} [options]
 */
export function desktopDataDir(home, name, {
  platform = process.platform, env = process.env, realHome = os.homedir(),
  listPackages = packageDirs,
} = {}) {
  if (platform === "linux") {
    const xdg = env.XDG_CONFIG_HOME;
    const base = xdg && path.isAbsolute(xdg) && path.resolve(home) === path.resolve(realHome)
      ? xdg : path.join(home, ".config");
    return path.join(base, name);
  }
  if (platform === "win32") {
    // %APPDATA% (Roaming) and %LOCALAPPDATA% (Local) are the per-user roots. As
    // on Linux, the inherited values only count for the real home, so
    // `--home <dir>` still keeps tests and sandboxes inside their own directory.
    const real = path.resolve(home) === path.resolve(realHome);
    const roaming = absoluteEnvDir(env.APPDATA);
    const local = absoluteEnvDir(env.LOCALAPPDATA);
    if (!real || !local) return path.join(home, "AppData", "Roaming", name);
    if (name === "Claude-3p") return path.join(local, "Claude-3p");
    if (name === "Claude") {
      const dataDir = path.join(local, "Claude-Data");
      const family = solePackageDir(dataDir, listPackages);
      if (family) return path.join(dataDir, family);
      // No single readable package-family directory: fall through to the old
      // %APPDATA% layout instead of guessing a directory the app will not use.
    }
    return roaming ? path.join(roaming, name) : path.join(home, "AppData", "Roaming", name);
  }
  return path.join(home, "Library", "Application Support", name);
}

/** An absolute env value, or null when it is unset, empty, or relative. */
function absoluteEnvDir(value) {
  return typeof value === "string" && value && path.isAbsolute(value) ? value : null;
}

/**
 * The directory names directly under `dir`. A missing or unreadable directory
 * lists nothing. `listPackages` stays injectable so a test never scans the real
 * profile; a junction to a directory still reports as one on Windows.
 * @param {string} dir
 * @returns {string[]}
 */
function packageDirs(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

/**
 * The single `claude_*` package-family directory under `dir`, or null when none
 * matches or more than one does. A second match means the machine holds two
 * installs and we cannot tell which one the app writes, so the caller falls back.
 * @param {string} dir
 * @param {(dir: string) => string[]} listPackages
 * @returns {string | null}
 */
function solePackageDir(dir, listPackages) {
  const matches = (listPackages(dir) ?? [])
    .filter((entry) => typeof entry === "string" && entry.startsWith("claude_"));
  return matches.length === 1 ? matches[0] : null;
}

/** The first-party (claude.ai) deployment's data directory. */
export function firstPartyDir(home, options) {
  return desktopDataDir(home, "Claude", options);
}

/** The 3p deployment's data directory. */
export function thirdPartyDir(home, options) {
  return desktopDataDir(home, "Claude-3p", options);
}

export const DEFAULT_MODEL_MAP = {
  models: {
    "claude-opus-4-8": AUTO_MODEL_ID,
    "claude-sonnet-4-8": "glm-latest",
    "claude-haiku-4-5": "glm-flash-latest",
  },
  families: { opus: AUTO_MODEL_ID, fable: AUTO_MODEL_ID, sonnet: "glm-latest", haiku: "glm-flash-latest" },
  labels: { [AUTO_MODEL_ID]: "Nexus Auto", "kimi-latest": "Kimi K3 (Fireworks)", "glm-latest": "GLM 5.3 (Fireworks)", "glm-flash-latest": "GLM 5.3 Flash (Fireworks)" },
};

/**
 * Static picker list: bare catalog ids (validate + get catalog descriptions),
 * Fireworks labelOverride, no [1m]/supports1m — any variant spelling renders
 * a second "1M context window" row, and the distinction is cosmetic anyway:
 * the shim strips [1m] and the Fireworks model serves its full native window
 * on every request.
 */
export const PICKER_MODELS = [
  // Names must be catalog-present ids (the Effort submenu and descriptions
  // render only for models with thinking options in the signed catalog).
  { name: "claude-opus-4-8", labelOverride: "Nexus Auto", anthropicFamilyTier: "opus", isFamilyDefault: true, route: AUTO_MODEL_ID },
  { name: "claude-sonnet-5-5", labelOverride: "GLM 5.3 (Fireworks)", anthropicFamilyTier: "sonnet", isFamilyDefault: true, route: "glm-latest" },
  { name: "claude-haiku-4-5-20251001", labelOverride: "GLM 5.3 Flash (Fireworks)", anthropicFamilyTier: "haiku", isFamilyDefault: true, route: "glm-flash-latest" },
];

/**
 * Build the full picker line-up: the auto mixes plus one entry per -latest
 * Fireworks router, each named with a UNIQUE signed-catalog id (tier-matched
 * where the pool allows; leftovers borrow unused ids of any tier). `auto`
 * ranks first so it takes the first opus id as that tier's default. Also
 * returns the shim model map covering every entry (bare only — the [1m]
 * spelling renders a duplicate row in static lists).
 */
/**
 * Build the full picker line-up: auto routers first, then one entry per
 * `-latest` Fireworks router. Names are synthetic family-shaped ids
 * (claude-<tier>-<route>): the app requires claude-* names and a family tier,
 * but these match NO signed-catalog id, so the picker renders OUR labels (the
 * serverless display names — what the CLI's model list shows) and NO borrowed
 * catalog blurbs. Returns the model map the shim uses to route each id.
 */

export function serverlessLineup(entries, catalog) {
  const routers = (entries ?? []).filter((e) => typeof e?.shortId === "string"
    && canonicalAutoModelId(e.shortId) !== AUTO_INSTANT_MODEL_ID
    && (/-latest$/.test(e.shortId) || autoCatalogEntryId(e)));
  const rows = (catalog?.surfaces?.chat?.model_selector_config ?? [])
    .flatMap((c) => c?.models ?? [])
    .filter((m) => typeof m?.id === "string");
  if (!routers.length || !rows.length) return null;

  const tierOf = (router) => {
    if (autoCatalogEntryId(router)) return "opus";
    const lower = `${router.displayName ?? router.shortId}`.toLowerCase();
    if (/kimi|opus|fable|max/.test(lower)) return "opus";
    if (/flash|mini|haiku/.test(lower)) return "haiku";
    return "sonnet";
  };
  const tierPriority = { opus: 0, sonnet: 1, haiku: 2 };
  const rank = (router) => {
    const autoId = autoCatalogEntryId(router);
    if (autoId) return autoId === AUTO_MODEL_ID ? -2 : -1;
    return tierPriority[tierOf(router)];
  };
  const byTier = { opus: [], sonnet: [] };
  for (const row of rows) {
    if (/haiku/.test(row.id.toLowerCase())) continue;
    const tier = /opus|fable/.test(row.id.toLowerCase()) ? "opus" : "sonnet";
    byTier[tier].push(row);
  }
  const usedIds = new Set();
  const usedLabels = new Set();
  const models = [];
  const modelMapEntries = [];
  const sorted = [...routers].sort((a, b) => rank(a) - rank(b));
  for (const router of sorted) {
    const tier = tierOf(router);
    let pool = (byTier[tier] ?? []).filter((r) => !usedIds.has(r.id));
    if (!pool.length) pool = byTier.opus.concat(byTier.sonnet).filter((r) => !usedIds.has(r.id));
    const row = pool[0];
    if (!row) break;
    const label = router.displayName ?? router.shortId;
    if (usedLabels.has(label)) continue;
    usedIds.add(row.id);
    usedLabels.add(label);
    models.push({
      name: row.id,
      labelOverride: label,
      anthropicFamilyTier: tier,
      isFamilyDefault: !models.some((m) => m.anthropicFamilyTier === tier),
      route: router.shortId,
    });
    modelMapEntries.push([row.id, router.shortId]);
  }
  return {
    models,
    modelMap: {
      models: Object.fromEntries(modelMapEntries),
      families: servedFamilies(entries),
      labels: { ...DEFAULT_MODEL_MAP.labels },
    },
  };
}

/**
 * Whether the served catalog lists `route`. The `auto` mix is always served.
 * @param {string} route
 * @param {Array<{ shortId?: string }>} entries
 */
function isServedRoute(route, entries) {
  return route === AUTO_MODEL_ID || (entries ?? []).some((e) => e?.shortId === route);
}

/**
 * Family fallbacks (any `claude-*-sonnet-*` name, say) that only route to
 * served models: a family whose curated target the account's catalog
 * doesn't list goes to `auto`.
 * @param {Array<{ shortId?: string }>} entries
 */
export function servedFamilies(entries) {
  return Object.fromEntries(Object.entries(DEFAULT_MODEL_MAP.families)
    .map(([family, route]) => [family, isServedRoute(route, entries) ? route : AUTO_MODEL_ID]));
}

/**
 * The curated line-up for when the full one can't be built (no signed
 * catalog, or no served catalog at all), cut down to what the served catalog
 * lists: a route it doesn't list is never offered, and every name still maps
 * somewhere served. With no catalog (cold cache, offline) that is `auto`
 * alone, never the whole curated list.
 * @param {Array<{ shortId?: string }>} entries
 */
export function servedStaticLineup(entries) {
  return {
    models: PICKER_MODELS.filter((m) => isServedRoute(m.route, entries)),
    modelMap: {
      models: Object.fromEntries(Object.entries(DEFAULT_MODEL_MAP.models)
        .map(([name, route]) => [name, isServedRoute(route, entries) ? route : AUTO_MODEL_ID])),
      families: servedFamilies(entries),
      labels: { ...DEFAULT_MODEL_MAP.labels },
    },
  };
}


/**
 * Whether Desktop's picker should list a model added with `on --model`: only
 * while the served catalog lists it (any catalog row with that short id).
 * With no catalog to go by, every saved model stays listed. A saved model
 * the catalog drops is kept on disk and listed again once the account can
 * use it; its route stays mapped so a turn already pointed at it gets the
 * gateway's own answer instead of quietly going to another model.
 * @param {{ shortId?: string }} custom
 * @param {Array<{ shortId?: string }>} entries
 */
export function isCustomModelOffered(custom, entries) {
  if (!entries?.length) return true;
  return entries.some((e) => e?.shortId === custom?.shortId);
}
