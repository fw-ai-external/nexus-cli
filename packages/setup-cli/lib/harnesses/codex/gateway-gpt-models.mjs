/**
 * The GPT models Fireworks lists, for the Codex picker when stock Codex's own
 * list cannot be read. Kept in a disk cache so the synchronous catalog code
 * can use the last answer offline.
 */
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { writeFileAtomicSync } from "../../io/atomic-write.mjs";
import { ensureCacheParent, scopedCacheFilePath } from "../../fireworks/serverless-catalog-cache.mjs";
import { fetchThirdPartyModelRows } from "../../fireworks/third-party-models.mjs";

// `on` waits for this lookup, so it gets a short budget of its own.
const FETCH_TIMEOUT_MS = 3_000;
const MAX_IDS = 50;
// Families in picker order. An id of any other family is left out: the
// listing alone doesn't say a Codex sign-in can use it.
const FAMILIES = ["astra", "sol", "luna"];
const ID_RE = new RegExp(`^gpt-6(?:\\.(\\d{1,3}))?-(${FAMILIES.join("|")})$`);
const MAX_CACHE_BYTES = 64 * 1024;

/** @type {string[] | undefined} undefined until first read */
let snapshot;

function cachePath() {
  return scopedCacheFilePath("codex-gateway-gpt-models.json");
}

/**
 * The Codex picker's GPT ids among the gateway's `thirdPartyModels` rows,
 * newest version first, one per id however many providers serve it.
 * @param {unknown} rows
 * @returns {string[]}
 */
export function codexGatewayGptIds(rows) {
  const found = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    const id = typeof row === "string" ? row : String(row?.modelId ?? row?.model_id ?? "").trim();
    const match = ID_RE.exec(id);
    if (match) {
      found.set(id, { id, minor: Number(match[1] ?? 0), family: FAMILIES.indexOf(match[2]) });
    }
  }
  return [...found.values()]
    .toSorted((a, b) => b.minor - a.minor || a.family - b.family)
    .slice(0, MAX_IDS)
    .map((entry) => entry.id);
}

/**
 * The ids from the last gateway answer, or `[]` when there is none.
 * Synchronous: reads the disk cache once per process.
 * @returns {string[]}
 */
export function cachedCodexGatewayGptIds() {
  if (snapshot === undefined) {
    snapshot = [];
    let fd;
    try {
      const file = cachePath();
      // Windows has no O_NOFOLLOW, so a link is refused by name first.
      if (!lstatSync(file).isFile()) return snapshot;
      // Nonblocking, so a FIFO planted at the path cannot stall setup.
      fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      const buffer = Buffer.alloc(MAX_CACHE_BYTES + 1);
      const read = fstatSync(fd).isFile() ? readSync(fd, buffer, 0, buffer.length, 0) : buffer.length;
      if (read <= MAX_CACHE_BYTES) {
        snapshot = codexGatewayGptIds(JSON.parse(buffer.toString("utf8", 0, read))?.ids);
      }
    } catch {
      snapshot = [];
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }
  return snapshot;
}

/**
 * Ask the gateway for its GPT models and cache them. Best-effort and bounded:
 * no key, no answer, or an answer without a GPT model keeps the previous ids.
 * @param {string} apiKey
 * @param {{ timeoutMs?: number, gatewayUrl?: string }} [options]
 * @returns {Promise<boolean>} true when fresh ids were cached
 */
export async function refreshCodexGatewayGptModels(apiKey, { timeoutMs = FETCH_TIMEOUT_MS, gatewayUrl = "" } = {}) {
  if (typeof apiKey !== "string" || !apiKey.trim()) {
    return false;
  }
  let ids = [];
  try {
    const rows = await fetchThirdPartyModelRows(apiKey.trim(), { boundOnly: false, timeoutMs, gatewayUrl });
    ids = codexGatewayGptIds(rows);
    if (rows?.length && !ids.length && process.env.NEXUS_DEBUG === "1") {
      process.stderr.write(`[nexus] Codex GPT lookup: no GPT model among ${rows.length} listed\n`);
    }
  } catch {
    return false;
  }
  if (!ids.length) {
    return false;
  }
  try {
    const file = cachePath();
    ensureCacheParent(file);
    writeFileAtomicSync(file, `${JSON.stringify({ cachedAt: Date.now(), ids })}\n`, { mode: 0o600 });
  } catch {
    // The in-memory ids still serve this process.
  }
  snapshot = ids;
  return true;
}

/** Set (or with undefined, forget) the in-memory ids without touching disk. Tests only. */
export function setCodexGatewayGptIdsForTests(ids) {
  snapshot = ids;
}
