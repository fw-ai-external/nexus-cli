/**
 * Stateless Codex `UserPromptSubmit` `/rate` hook management and execution.
 *
 * Installs a Nexus-managed entry into `~/.codex/hooks.json` (beside `config.toml`)
 * on `nexus codex on`, preserves all sibling user hooks, skips when an external
 * rate hook is configured, and cleanly strips (unlinking if empty) on `off`.
 * Covers both Codex CLI and Codex Desktop (shared `~/.codex/hooks.json`).
 */

import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, realpath, unlink } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { shellQuote } from "../../cli/path.mjs";
import { readGlobalConfig } from "../../config/global-config.mjs";
import { FIREWORKS_OPENAI_BASE_URL } from "../../fireworks/model-id.mjs";
import { FIREWORKS_GATEWAY_URL } from "../../fireworks/models.mjs";
import { isFireworksInferenceUrl } from "../../fireworks/residency.mjs";
import { HARNESS } from "../../harness/id.mjs";
import { writeFileAtomic } from "../../io/atomic-write.mjs";
import { writeJson } from "../../io/json.mjs";
import { ensurePrivateParent } from "../../io/private-files.mjs";
import { isFireworksShapedKey } from "../../keys/key-type.mjs";
import { verifyFireworksApiKey } from "../../keys/verify-api-key.mjs";
import {
  raceWithDeadline,
  readSmallRegularTextNoFollow,
  readStoredRateKeyReadOnly,
  resolveRateAccountId,
  resolveStoredRateKeyOutcome,
  UNREAD_KEY_MESSAGE,
} from "../../ratings/hook-auth.mjs";
import {
  DEFAULT_RATE_TIMEOUT_MS,
  formatSubmitMessage,
  formatUsageMessage,
  INVALID_GATEWAY_MESSAGE,
  normalizeSignalsGatewayUrl,
  parseRateArgs,
  SESSION_ID_RE,
  submitRatingSignal,
} from "../../ratings/rate-core.mjs";
import { preferDataDirPath } from "../../system/data-dir.mjs";
import { stableNodeExec } from "../../system/node-exec.mjs";
import { NODE_FINDER_SHELL, parseNodeFinderArgv } from "../../system/node-finder.mjs";
import { codexKeyExportHome, codexNexusKeyExport, codexUsesKeyExport } from "./key-export.mjs";
import { matchCodexRatePrompt } from "./rate-prompt.mjs";
import { parseToml } from "./toml.mjs";

export const CODEX_RATE_HOOK_MARKER = "bin/codex-rate-hook.mjs";
export const CODEX_RATE_HOOK_TIMEOUT_SECONDS = 5;

const NEXUS_KEY_EXPORT_SCRIPT = fileURLToPath(new URL("../../../bin/nexus-key-export.mjs", import.meta.url));
const WINDOWS_LOCAL_DEVICE_DRIVE_RE = /^[\\/]{2}[.?][\\/][A-Za-z]:(?:[\\/]|$)/;

const CODEX_HOOKS_MAX_BYTES = 512 * 1024;
const CODEX_HOOKS_REMOVE_MAX_BYTES = 4 * 1024 * 1024;
const CODEX_HOOKS_BACKUP_MAX_BYTES = 2 * 1024 * 1024;
const CODEX_CONFIG_MAX_BYTES = 512 * 1024;
const EXTERNAL_CODEX_RATE_HOOK_RE = /(?:^|[/\\'"\s])(?:codex-)?rate(?:-reason)?-hook\.m?js(?=$|['"\s])/i;
const NEXUS_CODEX_RATE_HOOK_PATH_RE = /(?:^|[/'"\s])(?:(?:\.nexus|\.fireconnect)(?:\/[^\s'"]*)?|(?:node_modules\/)?@(?:nexus|fireconnect)\/cli)\/bin\/codex-rate-hook\.mjs(?=$|['"\s])/i;

function codexRateHookScript() {
  return preferDataDirPath(fileURLToPath(new URL("../../../bin/codex-rate-hook.mjs", import.meta.url)));
}

export function codexHooksPathFor(configPath) {
  if (!configPath) return "";
  return path.join(path.dirname(path.resolve(configPath)), "hooks.json");
}

export function codexHooksBackupPath(dataDir, configPath) {
  if (!dataDir || !configPath) return "";
  const tag = createHash("sha256").update(path.resolve(configPath)).digest("hex").slice(0, 16);
  return path.join(dataDir, `hooks-backup.${tag}.json`);
}

export function codexRateHookCommand({ configPath = "" } = {}) {
  const base = `${shellQuote(stableNodeExec(process.execPath))} ${shellQuote(codexRateHookScript())}`;
  return configPath ? `${base} --config-path ${shellQuote(path.resolve(configPath))}` : base;
}

function containsBoundedPath(command, scriptPath) {
  if (!scriptPath) return false;
  const hay = process.platform === "win32" ? command.toLowerCase() : command;
  const needle = process.platform === "win32" ? scriptPath.toLowerCase() : scriptPath;
  let idx = hay.indexOf(needle);
  while (idx !== -1) {
    const before = idx === 0 ? "" : hay[idx - 1];
    const after = idx + needle.length === hay.length ? "" : hay[idx + needle.length];
    const validBefore = before === "" || before === "'" || before === '"' || /\s/.test(before);
    const validAfter = after === "" || after === "'" || after === '"' || /\s/.test(after);
    if (validBefore && validAfter) return true;
    idx = hay.indexOf(needle, idx + 1);
  }
  return false;
}

export function isNexusCodexRateHookCommand(hook) {
  if (typeof hook?.command !== "string") return false;
  const normalized = hook.command.replaceAll("\\", "/");
  const currentScript = codexRateHookScript().replaceAll("\\", "/");
  return containsBoundedPath(normalized, currentScript)
    || NEXUS_CODEX_RATE_HOOK_PATH_RE.test(normalized);
}

export function isNexusCodexRateHookEntry(entry) {
  if (!entry || typeof entry !== "object" || !Array.isArray(entry.hooks)) {
    return false;
  }
  return entry.hooks.some(isNexusCodexRateHookCommand);
}

export function hasNexusCodexRateHook(hooksDoc) {
  const entries = hooksDoc?.hooks?.UserPromptSubmit;
  return Array.isArray(entries) && entries.some(isNexusCodexRateHookEntry);
}

function hasExternalCodexRateHook(entries) {
  return entries.some((entry) => (
    Array.isArray(entry?.hooks)
    && entry.hooks.some((hook) => (
      !isNexusCodexRateHookCommand(hook)
      && typeof hook?.command === "string"
      && EXTERNAL_CODEX_RATE_HOOK_RE.test(hook.command)
    ))
  ));
}

/**
 * Add or refresh the Nexus-managed Codex `UserPromptSubmit` `/rate` hook while
 * preserving sibling user hooks and skipping when another rate hook exists.
 */
export function withCodexRateHook(
  hooksDoc,
  { command = codexRateHookCommand(), skipIfExternal = false } = {},
) {
  const base = hooksDoc && typeof hooksDoc === "object" && !Array.isArray(hooksDoc) ? hooksDoc : {};
  const rawHooks = base.hooks;
  if (rawHooks !== undefined && (!rawHooks || typeof rawHooks !== "object" || Array.isArray(rawHooks))) {
    return base;
  }
  const existing = rawHooks?.UserPromptSubmit;
  if (existing !== undefined && !Array.isArray(existing)) {
    return base;
  }
  const entries = existing ?? [];
  const hasManaged = entries.some(isNexusCodexRateHookEntry);
  if (skipIfExternal || hasExternalCodexRateHook(entries)) {
    return hasManaged ? stripCodexRateHook(base).hooksDoc : base;
  }

  const managedHook = { type: "command", command, timeout: CODEX_RATE_HOOK_TIMEOUT_SECONDS };
  const nextEntries = [];
  let placed = false;
  let changed = false;
  for (const entry of entries) {
    if (!isNexusCodexRateHookEntry(entry)) {
      nextEntries.push(entry);
      continue;
    }
    const nextHooks = [];
    let entryChanged = false;
    for (const hook of entry.hooks) {
      if (!isNexusCodexRateHookCommand(hook)) {
        nextHooks.push(hook);
        continue;
      }
      if (placed) {
        entryChanged = true;
        continue;
      }
      placed = true;
      const same = hook.type === "command"
        && hook.command === command
        && hook.timeout === CODEX_RATE_HOOK_TIMEOUT_SECONDS
        && Object.keys(hook).length === 3;
      if (same) {
        nextHooks.push(hook);
      } else {
        nextHooks.push(managedHook);
        entryChanged = true;
      }
    }
    if (entryChanged) {
      changed = true;
      if (nextHooks.length > 0) {
        nextEntries.push({ ...entry, hooks: nextHooks });
      }
    } else {
      nextEntries.push(entry);
    }
  }
  if (!placed) {
    nextEntries.push({ hooks: [managedHook] });
    changed = true;
  }
  if (!changed) {
    return base;
  }
  return {
    ...base,
    hooks: {
      ...(rawHooks ?? {}),
      UserPromptSubmit: nextEntries,
    },
  };
}

/**
 * Remove only Nexus-managed Codex `/rate` hook commands, preserving sibling
 * user hooks and top-level metadata.
 * @returns {{ hooksDoc: Record<string, unknown>, changed: boolean, isEmpty: boolean }}
 */
export function stripCodexRateHook(hooksDoc) {
  if (!hooksDoc || typeof hooksDoc !== "object" || Array.isArray(hooksDoc)) {
    return { hooksDoc: hooksDoc ?? {}, changed: false, isEmpty: false };
  }
  const rawHooks = hooksDoc.hooks;
  if (!rawHooks || typeof rawHooks !== "object" || Array.isArray(rawHooks)) {
    return { hooksDoc, changed: false, isEmpty: false };
  }
  const entries = rawHooks.UserPromptSubmit;
  if (!Array.isArray(entries) || !entries.some(isNexusCodexRateHookEntry)) {
    return { hooksDoc, changed: false, isEmpty: false };
  }
  const remaining = [];
  for (const entry of entries) {
    if (!isNexusCodexRateHookEntry(entry)) {
      remaining.push(entry);
      continue;
    }
    const keptHooks = entry.hooks.filter((hook) => !isNexusCodexRateHookCommand(hook));
    if (keptHooks.length > 0) {
      remaining.push({ ...entry, hooks: keptHooks });
    }
  }
  const nextHooks = { ...rawHooks };
  if (remaining.length > 0) {
    nextHooks.UserPromptSubmit = remaining;
  } else {
    delete nextHooks.UserPromptSubmit;
  }
  const next = { ...hooksDoc };
  if (Object.keys(nextHooks).length > 0) {
    next.hooks = nextHooks;
  } else {
    delete next.hooks;
  }
  return { hooksDoc: next, changed: true, isEmpty: Object.keys(next).length === 0 };
}

function canonicalizeJson(value) {
  if (Array.isArray(value)) {
    return value.map(canonicalizeJson);
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value).sort().map((key) => [key, canonicalizeJson(value[key])]),
    );
  }
  return value;
}

function normalizeEmptyHooksDoc(doc) {
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    return doc;
  }
  const rawHooks = doc.hooks;
  if (!rawHooks || typeof rawHooks !== "object" || Array.isArray(rawHooks)) {
    return doc;
  }
  const nextHooks = { ...rawHooks };
  if (Array.isArray(nextHooks.UserPromptSubmit) && nextHooks.UserPromptSubmit.length === 0) {
    delete nextHooks.UserPromptSubmit;
  }
  const next = { ...doc };
  if (Object.keys(nextHooks).length > 0) {
    next.hooks = nextHooks;
  } else {
    delete next.hooks;
  }
  return next;
}

function hooksDocsEquivalentForRestore(strippedDoc, originalRaw) {
  try {
    const originalDoc = JSON.parse(originalRaw);
    if (!originalDoc || typeof originalDoc !== "object" || Array.isArray(originalDoc)) {
      return false;
    }
    if (hasNexusCodexRateHook(originalDoc)) {
      return false;
    }
    const normalizedStripped = normalizeEmptyHooksDoc(strippedDoc);
    const normalizedOriginal = normalizeEmptyHooksDoc(originalDoc);
    return JSON.stringify(canonicalizeJson(normalizedStripped))
      === JSON.stringify(canonicalizeJson(normalizedOriginal));
  } catch {
    return false;
  }
}

function resolveRestoreMode(backupMode, liveMode) {
  const hasBackup = typeof backupMode === "number";
  const hasLive = typeof liveMode === "number";
  if (hasBackup && hasLive) {
    return (backupMode & liveMode) & 0o777;
  }
  return hasLive ? (liveMode & 0o777) : hasBackup ? (backupMode & 0o777) : undefined;
}

export async function readHooksBackup(backupPath, expectedHooksPath) {
  if (!backupPath) return { status: "missing" };
  const file = await readSmallRegularTextNoFollow(
    backupPath,
    CODEX_HOOKS_BACKUP_MAX_BYTES,
    { requireOwnerUid: true },
  );
  if (file.status === "missing") {
    return { status: "missing" };
  }
  if (file.status === "unreadable") {
    return { status: "unreadable", error: file.error };
  }
  if (file.status !== "ok") {
    return { status: "unsafe", reason: file.reason ?? "unsafe-file" };
  }
  try {
    const backup = JSON.parse(file.content);
    if (
      !backup
      || typeof backup !== "object"
      || Array.isArray(backup)
      || (backup.snapshot === undefined && backup.managed !== true)
    ) {
      return { status: "corrupt" };
    }
    if (backup.hooksPath && expectedHooksPath && path.resolve(backup.hooksPath) !== path.resolve(expectedHooksPath)) {
      return { status: "corrupt" };
    }
    return { status: "ok", backup };
  } catch {
    return { status: "corrupt" };
  }
}

export async function hasManagedCodexRateHookEvidence(
  configPath,
  { dataDir = "", fallbackDataDir = "", inspected = null } = {},
) {
  if (!configPath) return false;
  const hooksPath = inspected?.target || codexHooksPathFor(configPath);
  const dirs = new Set([dataDir, fallbackDataDir].filter((dir) => typeof dir === "string" && dir.trim()).map((dir) => path.resolve(dir)));
  for (const dir of dirs) {
    const backupState = await readHooksBackup(codexHooksBackupPath(dir, configPath), hooksPath);
    if (backupState.status !== "missing") {
      return true;
    }
  }
  if (inspected?.status === "too-large") {
    const larger = await inspectCodexHooksFile(configPath, { maxBytes: CODEX_HOOKS_REMOVE_MAX_BYTES });
    if (larger.status === "ok" && hasNexusCodexRateHook(larger.doc)) {
      return true;
    }
    if (
      larger.status === "invalid-json"
      && typeof larger.raw === "string"
      && isNexusCodexRateHookCommand({ command: larger.raw })
    ) {
      return true;
    }
  }
  return false;
}

async function removeHooksBackupQuietly(backupPath) {
  if (!backupPath) return;
  await unlink(backupPath).catch(() => {});
}

export function codexRateHookInstallWarning(hooksPath, reasonOrError) {
  const target = hooksPath || "hooks.json";
  const detail = reasonOrError instanceof Error
    ? reasonOrError.message
    : reasonOrError === "invalid-json"
      ? "malformed JSON"
      : reasonOrError === "unreadable"
        ? "file is unreadable"
        : reasonOrError === "corrupt"
          ? "backup file is corrupt"
          : reasonOrError === "unsafe"
            ? "backup path is a symlink or non-regular file"
            : reasonOrError === "too-large"
              ? `exceeds ${CODEX_HOOKS_MAX_BYTES} bytes`
              : reasonOrError === "unsafe-file" || reasonOrError === "unsafe-dir"
                ? "path is a symlink or non-regular file"
                : String(reasonOrError || "could not update hooks.json");
  return `Warning: could not install Codex /rate hook in ${target} (${detail}). Fix hooks.json and re-run \`nexus codex on\`.`;
}

export async function inspectCodexHooksFile(configPath, { maxBytes = CODEX_HOOKS_MAX_BYTES } = {}) {
  const dir = path.dirname(path.resolve(configPath));
  const target = path.join(dir, "hooks.json");
  try {
    const dirInfo = await lstat(dir);
    if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
      return { status: "unsafe-dir", dir, target };
    }
  } catch (error) {
    if (error?.code === "ENOENT") {
      return { status: "missing-dir", dir, target };
    }
    if (error?.code === "EACCES" || error?.code === "EPERM") {
      return { status: "unreadable", error, dir, target };
    }
    return { status: "unsafe-dir", dir, target };
  }
  try {
    await realpath(dir);
  } catch (error) {
    if (error?.code === "EACCES" || error?.code === "EPERM") {
      return { status: "unreadable", error, dir, target };
    }
  }
  const file = await readSmallRegularTextNoFollow(target, maxBytes);
  if (file.status === "missing") {
    return { status: "missing-file", dir, target, doc: {} };
  }
  if (file.status === "unreadable") {
    return { status: "unreadable", error: file.error, dir, target };
  }
  if (file.status !== "ok") {
    return { status: file.reason === "too-large" ? "too-large" : "unsafe-file", dir, target };
  }
  try {
    const parsed = JSON.parse(file.content);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { status: "invalid-json", dir, target, raw: file.content };
    }
    return { status: "ok", dir, target, doc: parsed, raw: file.content, mode: file.mode };
  } catch {
    return { status: "invalid-json", dir, target, raw: file.content };
  }
}

/**
 * Install or refresh the Nexus `/rate` hook inside `<codexDir>/hooks.json`,
 * returning a structured status so callers can warn on skipped files or
 * distinguish repointing from stripping beside an external rate hook.
 */
export async function installCodexRateHookWithStatus(
  configPath,
  { passConfigPathArg = false, dataDir = "" } = {},
) {
  if (!configPath) return { changed: false, status: "unchanged", hooksPath: "" };
  const inspected = await inspectCodexHooksFile(configPath);
  if (inspected.status !== "missing-dir" && inspected.status !== "missing-file" && inspected.status !== "ok") {
    return { changed: false, status: "skipped", reason: inspected.status, hooksPath: inspected.target };
  }
  const currentDoc = inspected.doc ?? {};
  const command = codexRateHookCommand({ configPath: passConfigPathArg ? configPath : "" });
  const nextDoc = withCodexRateHook(currentDoc, { command });
  const backupPath = codexHooksBackupPath(dataDir, configPath);
  if (nextDoc === currentDoc && inspected.status === "ok") {
    if (backupPath && hasNexusCodexRateHook(currentDoc)) {
      const backupState = await readHooksBackup(backupPath, inspected.target);
      if (backupState.status === "missing") {
        ensurePrivateParent(backupPath);
        await writeJson(backupPath, {
          configPath: path.resolve(configPath),
          hooksPath: inspected.target,
          snapshot: null,
          managed: true,
        }, { mode: 0o600 }).catch(() => {});
      }
    }
    return { changed: false, status: "unchanged", hooksPath: inspected.target };
  }
  if (!hasNexusCodexRateHook(nextDoc)) {
    if (nextDoc === currentDoc || inspected.status !== "ok") {
      return { changed: false, status: "unchanged", hooksPath: inspected.target };
    }
    const fileInfo = await lstat(inspected.target).catch((error) => (error?.code === "ENOENT" ? null : Promise.reject(error)));
    if (!fileInfo || fileInfo.isSymbolicLink() || !fileInfo.isFile()) {
      return { changed: false, status: "skipped", reason: "unsafe-file", hooksPath: inspected.target };
    }
    const backupState = await readHooksBackup(backupPath, inspected.target);
    if (Object.keys(nextDoc).length === 0) {
      if (backupState.status === "ok" && backupState.backup.snapshot?.existed === true) {
        if (hooksDocsEquivalentForRestore(nextDoc, backupState.backup.snapshot.raw)) {
          const mode = resolveRestoreMode(backupState.backup.snapshot.mode, inspected.mode);
          await writeFileAtomic(inspected.target, backupState.backup.snapshot.raw, mode !== undefined ? { mode } : {});
        } else {
          await writeFileAtomic(
            inspected.target,
            `${JSON.stringify(nextDoc, null, 2)}\n`,
            inspected.mode !== undefined ? { mode: inspected.mode } : {},
          );
        }
      } else if (backupState.status === "missing" || backupState.status === "ok") {
        try {
          await unlink(inspected.target);
        } catch (error) {
          if (error?.code !== "ENOENT") throw error;
        }
      } else {
        return { changed: false, status: "skipped", reason: backupState.status, hooksPath: inspected.target };
      }
      if (backupState.status === "ok") {
        await removeHooksBackupQuietly(backupPath);
      }
      return { changed: true, status: "stripped", hooksPath: inspected.target };
    }
    await writeFileAtomic(
      inspected.target,
      `${JSON.stringify(nextDoc, null, 2)}\n`,
      inspected.mode !== undefined ? { mode: inspected.mode } : {},
    );
    if (backupState.status === "ok") {
      await removeHooksBackupQuietly(backupPath);
    }
    return { changed: true, status: "stripped", hooksPath: inspected.target };
  }
  const serialized = `${JSON.stringify(nextDoc, null, 2)}\n`;
  if (Buffer.byteLength(serialized, "utf8") > CODEX_HOOKS_MAX_BYTES) {
    return { changed: false, status: "skipped", reason: "too-large", hooksPath: inspected.target };
  }
  if (backupPath) {
    const backupState = await readHooksBackup(backupPath, inspected.target);
    if (
      backupState.status === "unreadable"
      || backupState.status === "corrupt"
      || backupState.status === "unsafe"
    ) {
      return { changed: false, status: "skipped", reason: backupState.status, hooksPath: inspected.target };
    }
    if (
      backupState.status === "missing"
      || (
        backupState.status === "ok"
        && backupState.backup?.snapshot?.existed === false
        && inspected.status === "ok"
        && !hasNexusCodexRateHook(currentDoc)
      )
    ) {
      ensurePrivateParent(backupPath);
      await writeJson(backupPath, !hasNexusCodexRateHook(currentDoc)
        ? {
            configPath: path.resolve(configPath),
            hooksPath: inspected.target,
            snapshot: inspected.status === "ok"
              ? { existed: true, raw: inspected.raw, mode: inspected.mode ?? null }
              : { existed: false, raw: "", mode: null },
          }
        : {
            configPath: path.resolve(configPath),
            hooksPath: inspected.target,
            snapshot: null,
            managed: true,
          }, { mode: 0o600 });
    }
  }
  if (inspected.status === "missing-dir") {
    await mkdir(inspected.dir, { recursive: true, mode: 0o700 });
  }
  const writeMode = inspected.status === "ok" && inspected.mode !== undefined ? inspected.mode : 0o600;
  await writeFileAtomic(inspected.target, serialized, { mode: writeMode });
  return { changed: true, status: "installed", hooksPath: inspected.target };
}

/**
 * Install or refresh the Nexus `/rate` hook inside `<codexDir>/hooks.json`.
 * Skips symlinks, unreadable, oversized, or malformed files without overwriting user data.
 */
export async function installCodexRateHook(
  configPath,
  { passConfigPathArg = false, dataDir = "" } = {},
) {
  const result = await installCodexRateHookWithStatus(configPath, { passConfigPathArg, dataDir });
  return result.changed;
}

/**
 * Remove the Nexus `/rate` hook from `<codexDir>/hooks.json`, restoring the
 * pre-Nexus bytes/permissions when `hooks.json` existed before install and
 * unlinking only when Nexus created it and no user hooks remain. Propagates
 * read/size/corrupt/unsafe/write/unlink failures when managed-hook evidence
 * exists so `codex off` stays retryable, while letting unmanaged files pass.
 */
export async function removeCodexRateHook(
  configPath,
  { dataDir = "", maxBytes = CODEX_HOOKS_REMOVE_MAX_BYTES } = {},
) {
  if (!configPath) return false;
  const inspected = await inspectCodexHooksFile(configPath, { maxBytes });
  const backupPath = codexHooksBackupPath(dataDir, configPath);
  const backupState = await readHooksBackup(backupPath, inspected.target);
  const hasManagedRawEvidence = inspected.status === "invalid-json"
    && typeof inspected.raw === "string"
    && isNexusCodexRateHookCommand({ command: inspected.raw });
  const hasManagedEvidence = backupState.status !== "missing" || hasManagedRawEvidence;

  if (inspected.status === "missing-dir" || inspected.status === "missing-file") {
    if (backupState.status === "ok") {
      await removeHooksBackupQuietly(backupPath);
    }
    return false;
  }
  if (inspected.status === "unreadable") {
    if (!hasManagedEvidence) return false;
    throw new Error(
      `Could not read ${inspected.target} to remove Nexus /rate hook (${inspected.error?.message ?? "unreadable"}). `
      + "Fix its permissions and re-run nexus codex off.",
    );
  }
  if (inspected.status === "too-large") {
    if (!hasManagedEvidence) return false;
    throw new Error(
      `${inspected.target} exceeds ${maxBytes} bytes; could not safely inspect or remove Nexus /rate hook. `
      + "Remove the Nexus entry manually and re-run nexus codex off.",
    );
  }
  if (inspected.status === "invalid-json") {
    if (!hasManagedEvidence) return false;
    throw new Error(
      `Could not parse ${inspected.target} to remove Nexus /rate hook (malformed JSON). `
      + "Repair hooks.json or remove the Nexus entry manually and re-run nexus codex off.",
    );
  }
  if (inspected.status === "unsafe-file" || inspected.status === "unsafe-dir") {
    if (!hasManagedEvidence) return false;
    throw new Error(
      `Refusing to modify unsafe Codex hooks path ${inspected.target} (${inspected.status}) while removing Nexus /rate hook. `
      + "Replace it with a regular file or remove the Nexus entry manually and re-run nexus codex off.",
    );
  }
  if (inspected.status !== "ok") {
    return false;
  }
  const { hooksDoc, changed, isEmpty } = stripCodexRateHook(inspected.doc);
  if (!changed) {
    if (backupState.status === "ok") {
      await removeHooksBackupQuietly(backupPath);
    }
    return false;
  }
  const fileInfo = await lstat(inspected.target).catch((error) => (error?.code === "ENOENT" ? null : Promise.reject(error)));
  if (!fileInfo || fileInfo.isSymbolicLink() || !fileInfo.isFile()) {
    throw new Error(
      `Refusing to modify unsafe Codex hooks path ${inspected.target} while removing Nexus /rate hook. `
      + "Replace it with a regular file and re-run nexus codex off.",
    );
  }
  if (backupState.status === "unreadable") {
    throw new Error(
      `Could not read Codex hooks backup at ${backupPath} (${backupState.error?.message ?? "unreadable"}). `
      + "Fix its permissions and re-run nexus codex off.",
    );
  }
  if (backupState.status === "corrupt") {
    throw new Error(
      `Codex hooks backup at ${backupPath} is corrupt; refusing to overwrite or delete ${inspected.target}. `
      + "Repair or remove the backup file and re-run nexus codex off.",
    );
  }
  if (backupState.status === "unsafe") {
    throw new Error(
      `Refusing to read unsafe Codex hooks backup at ${backupPath} (${backupState.reason}). `
      + "Remove the unsafe backup file and re-run nexus codex off.",
    );
  }
  const backup = backupState.status === "ok" ? backupState.backup : null;
  if (backup?.snapshot?.existed === true) {
    if (hooksDocsEquivalentForRestore(hooksDoc, backup.snapshot.raw)) {
      const mode = resolveRestoreMode(backup.snapshot.mode, inspected.mode);
      await writeFileAtomic(inspected.target, backup.snapshot.raw, mode !== undefined ? { mode } : {});
    } else {
      const mode = inspected.mode ?? (typeof backup.snapshot.mode === "number" ? backup.snapshot.mode : undefined);
      await writeFileAtomic(
        inspected.target,
        `${JSON.stringify(hooksDoc, null, 2)}\n`,
        mode !== undefined ? { mode } : {},
      );
    }
    await removeHooksBackupQuietly(backupPath);
    return true;
  }
  if (isEmpty) {
    try {
      await unlink(inspected.target);
      if (backup) {
        await removeHooksBackupQuietly(backupPath);
      }
      return true;
    } catch (error) {
      if (error?.code === "ENOENT") {
        if (backup) {
          await removeHooksBackupQuietly(backupPath);
        }
        return false;
      }
      throw error;
    }
  }
  await writeFileAtomic(
    inspected.target,
    `${JSON.stringify(hooksDoc, null, 2)}\n`,
    inspected.mode !== undefined ? { mode: inspected.mode } : {},
  );
  if (backup) {
    await removeHooksBackupQuietly(backupPath);
  }
  return true;
}

async function selectBestCodexHooksBackupDir(configPath, candidateDirs, fallbackDir) {
  const expectedHooksPath = codexHooksPathFor(configPath);
  let snapshotDir = "";
  let errorDir = "";
  let managedDir = "";
  const extraOkBackupPaths = [];
  const inspectedDirs = [];
  for (const dir of candidateDirs) {
    if (!dir) continue;
    const backupPath = codexHooksBackupPath(dir, configPath);
    const state = await readHooksBackup(backupPath, expectedHooksPath);
    inspectedDirs.push({ dir, backupPath, state });
    if (state.status === "ok") {
      if (typeof state.backup?.snapshot?.existed === "boolean") {
        if (!snapshotDir) snapshotDir = dir;
      } else if (!managedDir) {
        managedDir = dir;
      }
    } else if (state.status !== "missing" && !errorDir) {
      errorDir = dir;
    }
  }
  const chosenDir = snapshotDir || errorDir || managedDir || [...candidateDirs][0] || fallbackDir;
  for (const item of inspectedDirs) {
    if (item.dir !== chosenDir && item.state.status === "ok") {
      extraOkBackupPaths.push(item.backupPath);
    }
  }
  return { chosenDir, extraOkBackupPaths };
}

/**
 * Remove Nexus `/rate` hooks recorded beside custom Codex `--config-path`
 * locations (and any regular `hooks-backup.*.json` under `dataDir` or recorded
 * custom `--data-dir` overrides) so `nexus uninstall` never leaves custom
 * hooks pointing at a deleted helper and restores preexisting files properly.
 */
export async function removeCustomCodexRateHooks(
  home,
  { defaultConfigPath = "", dataDir = "" } = {},
) {
  if (!home) return false;
  const resolvedDefault = defaultConfigPath
    ? path.resolve(defaultConfigPath)
    : path.resolve(path.join(home, ".codex", "config.toml"));
  const resolvedDataDir = path.resolve(dataDir || path.join(home, ".nexus", "codex"));
  const entry = (await readGlobalConfig(home).catch(() => null))?.harnesses?.[HARNESS.CODEX];
  /** @type {Map<string, Set<string>>} */
  const customTargets = new Map();
  const addTarget = (configPath, candidateDir) => {
    let dirs = customTargets.get(configPath);
    if (!dirs) {
      dirs = new Set();
      customTargets.set(configPath, dirs);
    }
    if (candidateDir) dirs.add(candidateDir);
    dirs.add(resolvedDataDir);
  };
  const scanDataDirs = new Set([resolvedDataDir]);
  for (const overrides of entry?.customPaths ?? []) {
    const recordedDataDir = typeof overrides?.dataDir === "string" && overrides.dataDir.trim()
      ? path.resolve(overrides.dataDir)
      : "";
    if (recordedDataDir) {
      scanDataDirs.add(recordedDataDir);
    }
    if (typeof overrides?.configPath === "string" && overrides.configPath.trim()) {
      const resolved = path.resolve(overrides.configPath);
      if (resolved !== resolvedDefault) {
        addTarget(resolved, recordedDataDir || resolvedDataDir);
      }
    }
  }
  for (const scanDir of scanDataDirs) {
    const names = await readdir(scanDir).catch(() => []);
    for (const name of names) {
      if (!/^hooks-backup\.[0-9a-f]{16}\.json$/.test(name)) continue;
      const backupState = await readHooksBackup(path.join(scanDir, name), "");
      const cfg = backupState.status === "ok" ? backupState.backup?.configPath : "";
      if (typeof cfg === "string" && path.isAbsolute(cfg)) {
        const resolved = path.resolve(cfg);
        if (resolved !== resolvedDefault) {
          addTarget(resolved, scanDir);
        }
      }
    }
  }
  let removedAny = false;
  for (const [customConfigPath, candidateDirs] of customTargets) {
    const { chosenDir, extraOkBackupPaths } = await selectBestCodexHooksBackupDir(
      customConfigPath,
      candidateDirs,
      resolvedDataDir,
    );
    if (await removeCodexRateHook(customConfigPath, { dataDir: chosenDir })) {
      removedAny = true;
    }
    for (const extraPath of extraOkBackupPaths) {
      await removeHooksBackupQuietly(extraPath);
    }
  }
  return removedAny;
}

function codexFireworksKeyFromConfigDoc(doc) {
  const provider = doc?.tables?.["model_providers.fireworks-ai"];
  if (!provider || typeof provider !== "object") return "";
  if (typeof provider.experimental_bearer_token === "string" && isFireworksShapedKey(provider.experimental_bearer_token.trim())) {
    return provider.experimental_bearer_token.trim();
  }
  const headers = provider.http_headers;
  if (headers && typeof headers === "object") {
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === "x-fireworks-api-key" && typeof v === "string" && isFireworksShapedKey(v.trim())) {
        return v.trim();
      }
      if (k.toLowerCase() === "authorization" && typeof v === "string") {
        const bearer = v.replace(/^Bearer\s+/i, "").trim();
        if (isFireworksShapedKey(bearer)) return bearer;
      }
    }
  }
  return "";
}

async function isCodexConfigFireworksRouted(
  doc,
  { timeoutMs = DEFAULT_RATE_TIMEOUT_MS, realpathFn = realpath } = {},
) {
  if (
    doc?.root?.model_provider !== "fireworks-ai"
    || typeof doc?.root?.model !== "string"
    || doc.root.model.trim().length === 0
  ) {
    return { routed: false, timedOut: false, verifiedKeyExport: false };
  }
  const provider = doc?.tables?.["model_providers.fireworks-ai"];
  if (!provider || typeof provider !== "object") {
    return { routed: false, timedOut: false, verifiedKeyExport: false };
  }
  if (!isFireworksInferenceUrl(provider.base_url, FIREWORKS_OPENAI_BASE_URL)) {
    return { routed: false, timedOut: false, verifiedKeyExport: false };
  }
  if (
    provider.env_key === "FIREWORKS_API_KEY"
    || typeof provider.experimental_bearer_token === "string"
    || Boolean(codexFireworksKeyFromConfigDoc(doc))
  ) {
    return { routed: true, timedOut: false, verifiedKeyExport: null };
  }
  const keyExport = await isVerifiedCodexKeyExport(provider, { timeoutMs, realpathFn });
  return {
    routed: keyExport.verified,
    timedOut: keyExport.timedOut,
    verifiedKeyExport: keyExport.verified,
  };
}

async function readCodexConfigFile(home, configPath = "") {
  const target = configPath || (home ? path.join(home, ".codex", "config.toml") : "");
  if (!target) return { ok: false, doc: null };
  const file = await readSmallRegularTextNoFollow(target, CODEX_CONFIG_MAX_BYTES);
  if (file.status !== "ok") return { ok: false, doc: null };
  try {
    return { ok: true, doc: parseToml(file.content) };
  } catch {
    return { ok: false, doc: null };
  }
}

function isWindowsUncPath(value, platform = process.platform) {
  if (platform !== "win32" || typeof value !== "string") return false;
  const trimmed = value.trimStart();
  if (!/^[\\/]{2}/.test(trimmed)) return false;
  return !WINDOWS_LOCAL_DEVICE_DRIVE_RE.test(trimmed);
}

function normalizeComparablePath(filePath, platform = process.platform) {
  if (platform === "win32") {
    const stripped = WINDOWS_LOCAL_DEVICE_DRIVE_RE.test(filePath)
      ? filePath.replace(/^[\\/]{2}[.?][\\/]/, "")
      : filePath;
    return stripped.replaceAll("\\", "/").toLowerCase();
  }
  return filePath;
}

async function isVerifiedCodexKeyExport(
  provider,
  { timeoutMs = DEFAULT_RATE_TIMEOUT_MS, realpathFn = realpath } = {},
) {
  if (!codexUsesKeyExport(provider)) return { verified: false, timedOut: false };
  const keyExport = codexNexusKeyExport(provider);
  if (!keyExport) return { verified: false, timedOut: false };
  const finder = parseNodeFinderArgv(keyExport.command, keyExport.args);
  if (finder && keyExport.command !== NODE_FINDER_SHELL) return { verified: false, timedOut: false };
  const entryScript = (finder ? finder.args : keyExport.args)[0] ?? "";
  if (!entryScript || isWindowsUncPath(entryScript) || !path.isAbsolute(entryScript)) {
    return { verified: false, timedOut: false };
  }
  if (!(timeoutMs > 0)) {
    return { verified: false, timedOut: true };
  }
  const raced = await raceWithDeadline(
    Promise.all([
      Promise.resolve()
        .then(() => realpathFn(NEXUS_KEY_EXPORT_SCRIPT))
        .catch(() => path.resolve(NEXUS_KEY_EXPORT_SCRIPT)),
      Promise.resolve()
        .then(() => realpathFn(entryScript))
        .catch(() => ""),
    ]),
    timeoutMs,
  );
  if (raced.timedOut) {
    return { verified: false, timedOut: true };
  }
  const [expectedReal, configuredReal] = Array.isArray(raced.value) ? raced.value : ["", ""];
  if (typeof expectedReal !== "string" || !expectedReal || typeof configuredReal !== "string" || !configuredReal) {
    return { verified: false, timedOut: false };
  }
  return {
    verified: normalizeComparablePath(configuredReal) === normalizeComparablePath(expectedReal),
    timedOut: false,
  };
}

async function resolveCodexRateApiKey(
  home,
  {
    env = process.env,
    configPath = "",
    configDoc = null,
    routedState = null,
    resolveStoredKey = readStoredRateKeyReadOnly,
    timeoutMs = DEFAULT_RATE_TIMEOUT_MS,
    realpathFn = realpath,
  } = {},
) {
  const deadline = Date.now() + timeoutMs;
  const activeDoc = configDoc ?? (await readCodexConfigFile(home, configPath)).doc;
  const routing = routedState ?? (
    activeDoc
      ? await isCodexConfigFireworksRouted(activeDoc, {
        timeoutMs: deadline - Date.now(),
        realpathFn,
      })
      : { routed: false, timedOut: false, verifiedKeyExport: false }
  );
  if (routing.timedOut) {
    return { ok: false, reason: "timeout", apiKey: "" };
  }
  const provider = routing.routed ? activeDoc?.tables?.["model_providers.fireworks-ai"] : null;
  const configKey = routing.routed ? codexFireworksKeyFromConfigDoc(activeDoc) : "";
  if (configKey) {
    return { ok: true, apiKey: configKey };
  }
  let verifiedKeyExport = routing.verifiedKeyExport;
  if (provider && verifiedKeyExport === null) {
    const keyExportCheck = await isVerifiedCodexKeyExport(provider, {
      timeoutMs: deadline - Date.now(),
      realpathFn,
    });
    if (keyExportCheck.timedOut) {
      return { ok: false, reason: "timeout", apiKey: "" };
    }
    verifiedKeyExport = keyExportCheck.verified;
  }
  if (verifiedKeyExport) {
    const exportHome = codexKeyExportHome(provider);
    if (isWindowsUncPath(exportHome)) {
      return { ok: false, reason: "missing", apiKey: "" };
    }
    const lookupHome = exportHome || home;
    const outcome = await resolveStoredRateKeyOutcome(lookupHome, {
      resolveStoredKey,
      timeoutMs: deadline - Date.now(),
      allowMissingConfigRef: true,
    });
    return { ...outcome, home: lookupHome };
  }
  const envKey = typeof env?.FIREWORKS_API_KEY === "string" && isFireworksShapedKey(env.FIREWORKS_API_KEY)
    ? env.FIREWORKS_API_KEY.trim()
    : "";
  if (envKey) {
    return { ok: true, apiKey: envKey };
  }
  return resolveStoredRateKeyOutcome(home, { resolveStoredKey, timeoutMs: deadline - Date.now() });
}

export function parseCodexRatePrompt(prompt) {
  const match = matchCodexRatePrompt(prompt);
  if (!match) return null;
  return {
    commandName: match.commandName,
    ...parseRateArgs(match.rest),
  };
}

/**
 * Stateless Codex `UserPromptSubmit` hook handler for `/rate` and `$rate`.
 * Returns `null` for ordinary prompts and `{ decision: "block", reason }` for rate commands.
 * Never writes to disk and never throws.
 */
export async function executeCodexRateHook(
  payload,
  {
    home = "",
    configPath = "",
    env = process.env,
    fetchFn = fetch,
    verifyKey = verifyFireworksApiKey,
    resolveStoredKey = readStoredRateKeyReadOnly,
    timeoutMs = DEFAULT_RATE_TIMEOUT_MS,
    realpathFn = realpath,
  } = {},
) {
  let commandName = "/rate";
  try {
    if (env?.NEXUS_RATINGS === "0") {
      return null;
    }
    const parsed = parseCodexRatePrompt(payload?.prompt);
    if (!parsed) {
      return null;
    }
    commandName = parsed.commandName;
    const retryHint = `please try ${commandName} again.`;
    const deadline = Date.now() + Math.max(1, timeoutMs);
    const activeConfigPath = configPath || (home ? path.join(home, ".codex", "config.toml") : "");
    let configDoc = null;
    let routedState = null;
    if (activeConfigPath) {
      const hooksState = await inspectCodexHooksFile(activeConfigPath);
      const entries = hooksState.status === "ok" ? hooksState.doc?.hooks?.UserPromptSubmit : null;
      if (Array.isArray(entries) && hasExternalCodexRateHook(entries)) {
        return null;
      }
      if (
        hooksState.status === "unsafe-file"
        || hooksState.status === "unsafe-dir"
        || hooksState.status === "too-large"
        || hooksState.status === "unreadable"
      ) {
        return {
          decision: "block",
          reason: "Could not send rating: Codex hooks.json could not be safely read.",
        };
      }
      const configState = await readCodexConfigFile(home, activeConfigPath);
      if (!configState.ok) {
        return {
          decision: "block",
          reason: "This Codex session isn't routed through Nexus.",
        };
      }
      routedState = await isCodexConfigFireworksRouted(configState.doc, {
        timeoutMs: deadline - Date.now(),
        realpathFn,
      });
      if (routedState.timedOut) {
        return {
          decision: "block",
          reason: `Could not send rating right now — ${retryHint}`,
        };
      }
      if (!routedState.routed) {
        return {
          decision: "block",
          reason: "This Codex session isn't routed through Nexus.",
        };
      }
      configDoc = configState.doc;
    }
    if (!parsed.ok) {
      return { decision: "block", reason: formatUsageMessage(commandName) };
    }
    const sessionId = typeof payload?.session_id === "string" ? payload.session_id.trim() : "";
    if (!SESSION_ID_RE.test(sessionId)) {
      return { decision: "block", reason: "Could not record rating: missing session id." };
    }
    const gatewayUrl = normalizeSignalsGatewayUrl(
      env?.NEXUS_GATEWAY_URL?.trim() || FIREWORKS_GATEWAY_URL,
      { allowLoopback: fetchFn !== fetch },
    );
    if (!gatewayUrl) {
      return { decision: "block", reason: INVALID_GATEWAY_MESSAGE };
    }
    const keyResult = await resolveCodexRateApiKey(home, {
      env,
      configPath: activeConfigPath,
      configDoc,
      routedState,
      resolveStoredKey,
      timeoutMs: deadline - Date.now(),
      realpathFn,
    });
    if (!keyResult.ok) {
      return {
        decision: "block",
        reason: keyResult.reason === "timeout"
          ? `Could not send rating right now — ${retryHint}`
          : keyResult.reason === "unread"
            ? UNREAD_KEY_MESSAGE
            : "Could not record rating: no Fireworks API key found — run `nexus login`.",
      };
    }
    const verifyBudget = deadline - Date.now();
    if (verifyBudget <= 0) {
      return { decision: "block", reason: `Could not send rating right now — ${retryHint}` };
    }
    const account = await resolveRateAccountId(keyResult.home || home, keyResult.apiKey, {
      gatewayUrl,
      timeoutMs: Math.min(1_200, verifyBudget),
      fetchFn,
      verifyKey,
      env,
    });
    if (!account.ok) {
      const msg = account.reason === "rejected"
        ? "Could not record rating: Fireworks API key was rejected — run `nexus login`."
        : `Could not verify your Fireworks account right now — ${retryHint}`;
      return { decision: "block", reason: msg };
    }
    const submitBudget = deadline - Date.now();
    if (submitBudget <= 0) {
      return { decision: "block", reason: `Could not send rating right now — ${retryHint}` };
    }
    const result = await submitRatingSignal({
      apiKey: keyResult.apiKey,
      accountId: account.accountId,
      sessionId,
      grade: parsed.grade,
      reason: parsed.reason,
      gatewayUrl,
      timeoutMs: submitBudget,
      fetchFn,
      env,
    });
    return { decision: "block", reason: formatSubmitMessage(result, { commandName }) };
  } catch {
    return { decision: "block", reason: `Could not send rating right now — please try ${commandName} again.` };
  }
}
