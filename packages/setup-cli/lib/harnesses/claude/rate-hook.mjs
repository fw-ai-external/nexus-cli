import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, mkdir, open, realpath, stat, unlink } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { quoteCommandForPlatform } from "../../cli/path.mjs";
import { readGlobalConfig } from "../../config/global-config.mjs";
import { FIREWORKS_GATEWAY_URL } from "../../fireworks/models.mjs";
import { writeFileAtomic } from "../../io/atomic-write.mjs";
import { readJsonIfExists } from "../../io/json.mjs";
import {
  isEnvConfigRef,
  isKeychainConfigRef,
  isLegacyLiteralConfigRef,
} from "../../keys/api-key.mjs";
import { isFireworksShapedKey } from "../../keys/key-type.mjs";
import {
  accountIdOfUserName,
  apiKeyFingerprint,
  readMintedKeyState,
} from "../../keys/mint-api-key.mjs";
import { getSecret } from "../../keys/secret-store.mjs";
import { plaintextSecretPath } from "../../keys/plaintext-secret-store.mjs";
import { readKeyStorageCacheEntry } from "../../keys/storage-cache.mjs";
import { verifyFireworksApiKey } from "../../keys/verify-api-key.mjs";
import { preferDataDirPath } from "../../system/data-dir.mjs";
import { stableNodeExec } from "../../system/node-exec.mjs";
import { claudeFireworksKeyFrom } from "./env-key.mjs";

export const RATE_HOOK_MARKER = "bin/claude-rate-hook.mjs";
export const RATE_COMMAND_MARKER = "<!-- nexus-managed: rate-command -->";
// Compatibility marker preserved for earlier /rate command installations.
const COMPAT_TRIAL_RATE_COMMAND_MARKER = "<!-- managed-by: nexus-claude-trial -->";
export const MAX_REASON_BYTES = 4096;
export const DEFAULT_RATE_TIMEOUT_MS = 2_500;

const RATE_COMMAND_MAX_BYTES = 16 * 1024;
const EXTERNAL_RATE_HOOK_RE = /(?:^|[/\\'"\s])(?:claude-)?rate(?:-reason)?-hook\.m?js(?=$|['"\s])/i;
const ACCOUNT_ID_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const DISALLOWED_CONTROL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const USAGE_MESSAGE = "Usage: /rate good [reason] or /rate bad [reason] (handled locally, $0 tokens).";

export const RATE_COMMAND_CONTENT = [
  "---",
  "description: Rate the current session (good or bad, optional reason; handled locally)",
  "argument-hint: good|bad [optional reason]",
  "---",
  RATE_COMMAND_MARKER,
  COMPAT_TRIAL_RATE_COMMAND_MARKER,
  "Record a session rating using `/rate good [reason]` or `/rate bad [reason]`.",
  "Do not include secrets, PII, or proprietary code in optional reasons.",
  "",
].join("\n");

function rateHookScript() {
  return preferDataDirPath(fileURLToPath(new URL("../../../bin/claude-rate-hook.mjs", import.meta.url)));
}

export function claudeRateHookCommand({ settingsPath = "" } = {}) {
  const values = [stableNodeExec(process.execPath), rateHookScript()];
  if (settingsPath) {
    values.push("--settings-path", path.resolve(settingsPath));
  }
  return quoteCommandForPlatform(values);
}

export function isNexusRateHookCommand(hook) {
  return typeof hook?.command === "string"
    && hook.command.replaceAll("\\", "/").includes(RATE_HOOK_MARKER);
}

export function isNexusRateHookEntry(entry) {
  if (!entry || typeof entry !== "object" || !Array.isArray(entry.hooks)) {
    return false;
  }
  return entry.hooks.some(isNexusRateHookCommand);
}

export function hasNexusRateHook(settings) {
  const entries = settings?.hooks?.UserPromptSubmit;
  return Array.isArray(entries) && entries.some(isNexusRateHookEntry);
}

function hasExternalRateHook(entries) {
  return entries.some((entry) => (
    Array.isArray(entry?.hooks)
    && entry.hooks.some((hook) => (
      !isNexusRateHookCommand(hook)
      && typeof hook?.command === "string"
      && EXTERNAL_RATE_HOOK_RE.test(hook.command)
    ))
  ));
}

/**
 * Add or refresh the Nexus-managed UserPromptSubmit `/rate` hook while
 * preserving sibling user hooks and skipping when another rate hook or
 * user-owned `/rate` command exists.
 * @param {Record<string, unknown>} settings
 * @param {{ command?: string, skipIfExternal?: boolean }} [opts]
 */
export function withClaudeRateHook(
  settings,
  { command = claudeRateHookCommand(), skipIfExternal = false } = {},
) {
  const rawHooks = settings?.hooks;
  if (rawHooks !== undefined && (!rawHooks || typeof rawHooks !== "object" || Array.isArray(rawHooks))) {
    return settings;
  }
  const existing = rawHooks?.UserPromptSubmit;
  if (existing !== undefined && !Array.isArray(existing)) {
    return settings;
  }
  const entries = existing ?? [];
  const hasManaged = entries.some(isNexusRateHookEntry);
  if (skipIfExternal || hasExternalRateHook(entries)) {
    return hasManaged ? stripClaudeRateHook(settings).settings : settings;
  }

  const managedHook = { type: "command", command, timeout: 5 };
  const nextEntries = [];
  let placed = false;
  let changed = false;
  for (const entry of entries) {
    if (!isNexusRateHookEntry(entry)) {
      nextEntries.push(entry);
      continue;
    }
    const nextHooks = [];
    let entryChanged = false;
    for (const hook of entry.hooks) {
      if (!isNexusRateHookCommand(hook)) {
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
        && hook.timeout === 5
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
    return settings;
  }
  return {
    ...settings,
    hooks: {
      ...(rawHooks ?? {}),
      UserPromptSubmit: nextEntries,
    },
  };
}

/**
 * Remove only Nexus-managed `/rate` hook commands, preserving sibling user
 * hooks and group metadata.
 * @param {Record<string, unknown>} settings
 * @returns {{ settings: Record<string, unknown>, changed: boolean }}
 */
export function stripClaudeRateHook(settings) {
  const rawHooks = settings?.hooks;
  if (!rawHooks || typeof rawHooks !== "object" || Array.isArray(rawHooks)) {
    return { settings, changed: false };
  }
  const entries = rawHooks.UserPromptSubmit;
  if (!Array.isArray(entries) || !entries.some(isNexusRateHookEntry)) {
    return { settings, changed: false };
  }
  const remaining = [];
  for (const entry of entries) {
    if (!isNexusRateHookEntry(entry)) {
      remaining.push(entry);
      continue;
    }
    const keptHooks = entry.hooks.filter((hook) => !isNexusRateHookCommand(hook));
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
  const next = { ...settings };
  if (Object.keys(nextHooks).length > 0) {
    next.hooks = nextHooks;
  } else {
    delete next.hooks;
  }
  return { settings: next, changed: true };
}

export function claudeRateCommandPath(settingsPath) {
  return path.join(path.dirname(path.resolve(settingsPath)), "commands", "rate.md");
}

async function readSmallRegularTextNoFollow(filePath, maxBytes, { requireOwnerUid = false } = {}) {
  let handle;
  try {
    if (!fsConstants.O_NOFOLLOW) {
      const linkInfo = await lstat(filePath);
      if (linkInfo.isSymbolicLink() || !linkInfo.isFile()) {
        return { status: "unmanaged" };
      }
    }
    handle = await open(
      filePath,
      fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0) | (fsConstants.O_NOFOLLOW ?? 0),
    );
    const info = await handle.stat();
    if (!info.isFile() || info.size > maxBytes) {
      return { status: "unmanaged" };
    }
    if (requireOwnerUid && process.platform !== "win32" && typeof process.getuid === "function" && info.uid !== process.getuid()) {
      return { status: "unmanaged" };
    }
    const buffer = Buffer.alloc(maxBytes + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > maxBytes) {
      return { status: "unmanaged" };
    }
    return { status: "ok", content: buffer.subarray(0, length).toString("utf8") };
  } catch (error) {
    if (error?.code === "ENOENT") {
      return { status: "missing" };
    }
    if (error?.code === "EACCES" || error?.code === "EPERM") {
      return { status: "unreadable", error };
    }
    return { status: "unmanaged" };
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function inspectManagedRateCommand(settingsPath) {
  const settingsDir = path.dirname(path.resolve(settingsPath));
  const commandsDir = path.join(settingsDir, "commands");
  const target = path.join(commandsDir, "rate.md");
  try {
    const dirInfo = await lstat(commandsDir);
    if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
      return { status: "unsafe-dir", settingsDir, commandsDir, target };
    }
  } catch (error) {
    if (error?.code === "ENOENT") {
      return { status: "missing-dir", settingsDir, commandsDir, target };
    }
    if (error?.code === "EACCES" || error?.code === "EPERM") {
      return { status: "unreadable", error, settingsDir, commandsDir, target };
    }
    return { status: "unsafe-dir", settingsDir, commandsDir, target };
  }
  try {
    const [realSettingsDir, realCommandsDir] = await Promise.all([
      realpath(settingsDir),
      realpath(commandsDir),
    ]);
    if (realCommandsDir !== path.join(realSettingsDir, "commands")) {
      return { status: "unsafe-dir", settingsDir, commandsDir, target };
    }
  } catch (error) {
    if (error?.code === "EACCES" || error?.code === "EPERM") {
      return { status: "unreadable", error, settingsDir, commandsDir, target };
    }
    return { status: "unsafe-dir", settingsDir, commandsDir, target };
  }

  const file = await readSmallRegularTextNoFollow(target, RATE_COMMAND_MAX_BYTES);
  if (file.status === "missing") {
    return { status: "missing-file", settingsDir, commandsDir, target };
  }
  if (file.status === "unreadable") {
    return { status: "unreadable", error: file.error, settingsDir, commandsDir, target };
  }
  if (file.status !== "ok" || !file.content.includes(RATE_COMMAND_MARKER)) {
    return { status: "unmanaged", settingsDir, commandsDir, target };
  }
  return { status: "managed", content: file.content, settingsDir, commandsDir, target };
}

/**
 * True when `commands/rate.md` already exists and is not Nexus-managed, so
 * setup avoids installing a hook that would intercept the user's slash command.
 */
export async function hasUserOwnedClaudeRateCommand(settingsPath, { treatUnreadableAsOwned = true } = {}) {
  if (!settingsPath) return false;
  const inspected = await inspectManagedRateCommand(settingsPath);
  if (inspected.status === "unmanaged") {
    return true;
  }
  if (inspected.status === "unreadable") {
    return treatUnreadableAsOwned;
  }
  if (inspected.status === "unsafe-dir") {
    // Dotfiles-linked commands/ directory: only treat as user-owned if a
    // non-managed rate.md actually exists inside it.
    const file = await readSmallRegularTextNoFollow(inspected.target, RATE_COMMAND_MAX_BYTES);
    if (file.status === "missing") return false;
    if (file.status === "unreadable") return treatUnreadableAsOwned;
    return file.status !== "ok" || !file.content.includes(RATE_COMMAND_MARKER);
  }
  return false;
}

/**
 * Write `~/.claude/commands/rate.md` for slash-command autocomplete without
 * overwriting symlinks or user-owned files.
 */
export async function installClaudeRateCommand(settingsPath) {
  if (!settingsPath) return false;
  const inspected = await inspectManagedRateCommand(settingsPath);
  if (inspected.status === "unreadable") {
    throw inspected.error;
  }
  if (inspected.status === "unsafe-dir" || inspected.status === "unmanaged") {
    return false;
  }
  if (inspected.status === "managed" && inspected.content === RATE_COMMAND_CONTENT) {
    return false;
  }
  if (inspected.status === "missing-dir") {
    await mkdir(inspected.commandsDir, { recursive: true, mode: 0o700 });
    const afterDir = await inspectManagedRateCommand(settingsPath);
    if (afterDir.status === "unreadable") {
      throw afterDir.error;
    }
    if (afterDir.status !== "missing-file") {
      return false;
    }
  }
  await writeFileAtomic(inspected.target, RATE_COMMAND_CONTENT, { mode: 0o600 });
  return true;
}

/**
 * Remove `~/.claude/commands/rate.md` only when it is a regular Nexus-managed
 * file inside a non-symlinked `commands` directory. Throws if inspecting a
 * Nexus-managed file hits a permission error (when `requireManagedRead` is set)
 * or removing a verified managed file fails (other than `ENOENT`), so `claude off`
 * never silently strands a managed `/rate` command on an unrouted profile.
 */
export async function removeClaudeRateCommand(settingsPath, { requireManagedRead = false } = {}) {
  if (!settingsPath) return false;
  const inspected = await inspectManagedRateCommand(settingsPath);
  if (inspected.status === "unreadable") {
    if (requireManagedRead) {
      throw inspected.error;
    }
    return false;
  }
  if (inspected.status !== "managed") {
    return false;
  }
  const [dirInfo, fileInfo] = await Promise.all([
    lstat(inspected.commandsDir).catch((error) => (error?.code === "ENOENT" ? null : Promise.reject(error))),
    lstat(inspected.target).catch((error) => (error?.code === "ENOENT" ? null : Promise.reject(error))),
  ]);
  if (!dirInfo || !fileInfo) {
    return false;
  }
  if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory() || fileInfo.isSymbolicLink() || !fileInfo.isFile()) {
    return false;
  }
  try {
    await unlink(inspected.target);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

export function normalizeRateReason(rawReason) {
  if (typeof rawReason !== "string") return "";
  const cleaned = rawReason.replace(DISALLOWED_CONTROL_RE, " ").trim();
  if (!cleaned) return "";
  if (Buffer.byteLength(cleaned, "utf8") <= MAX_REASON_BYTES) {
    return cleaned;
  }
  let out = "";
  let bytes = 0;
  for (const ch of cleaned) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (bytes + chBytes > MAX_REASON_BYTES) break;
    out += ch;
    bytes += chBytes;
  }
  return out.trimEnd();
}

/**
 * Parse a Claude Code prompt for `/rate good|bad [reason]`.
 * Returns `null` immediately for all non-`/rate` prompts.
 */
export function parseRatePrompt(prompt) {
  if (typeof prompt !== "string") return null;
  const match = /^\s*\/rate(?:\s+([\s\S]*))?$/i.exec(prompt);
  if (!match) return null;
  const rest = (match[1] ?? "").trim();
  if (!rest) {
    return { ok: false, usageError: true };
  }
  const argMatch = /^(good|bad)(?:\s+([\s\S]*))?$/i.exec(rest);
  if (!argMatch) {
    return { ok: false, usageError: true };
  }
  return {
    ok: true,
    grade: argMatch[1].toLowerCase(),
    reason: normalizeRateReason(argMatch[2] ?? ""),
  };
}

export function normalizeSignalsGatewayUrl(rawUrl, { allowLoopback = false } = {}) {
  const candidate = typeof rawUrl === "string" && rawUrl.trim()
    ? rawUrl.trim()
    : FIREWORKS_GATEWAY_URL;
  try {
    const parsed = new URL(candidate);
    if (parsed.username || parsed.password || parsed.search || parsed.hash) {
      return "";
    }
    const host = parsed.hostname.toLowerCase();
    const isFireworksHttps = parsed.protocol === "https:"
      && (host === "fireworks.ai" || host.endsWith(".fireworks.ai"));
    const isLoopbackHttp = allowLoopback
      && parsed.protocol === "http:"
      && (host === "127.0.0.1" || host === "localhost" || host === "::1");
    if (!isFireworksHttps && !isLoopbackHttp) {
      return "";
    }
    const cleanPath = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.origin}${cleanPath}`;
  } catch {
    return "";
  }
}

const MAX_SIGNALS_RESPONSE_BYTES = 64 * 1024;

function responseRecordedReason(body) {
  const signals = body?.signals;
  if (!Array.isArray(signals)) {
    return null;
  }
  return signals.some((sig) => (sig?.signalName ?? sig?.signal_name) === "user_rating_reason");
}

async function fetchJsonWithDeadline(fetchFn, url, init, timeoutMs) {
  const boundedMs = Math.max(1, timeoutMs);
  const controller = new AbortController();
  let timer;
  try {
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(Object.assign(new Error("Request timed out"), { name: "TimeoutError" }));
      }, boundedMs);
    });
    const work = (async () => {
      const response = await fetchFn(url, { ...init, signal: controller.signal });
      let body = null;
      if (response.ok && typeof response.text === "function") {
        const raw = await response.text().catch(() => "");
        if (raw && Buffer.byteLength(raw, "utf8") <= MAX_SIGNALS_RESPONSE_BYTES) {
          try {
            body = JSON.parse(raw);
          } catch {
            body = null;
          }
        }
      } else {
        response.body?.cancel?.().catch(() => {});
      }
      return { response, body };
    })();
    work.catch(() => {});
    return await Promise.race([work, timeoutPromise]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function submitRatingSignal({
  apiKey,
  accountId,
  sessionId,
  grade,
  reason = "",
  externalEventId = randomUUID(),
  gatewayUrl = "",
  timeoutMs = DEFAULT_RATE_TIMEOUT_MS,
  fetchFn = fetch,
  env = process.env,
}) {
  if (!apiKey || !ACCOUNT_ID_RE.test(accountId) || !SESSION_ID_RE.test(sessionId)) {
    return { ok: false, reason: "invalid-input", status: 0 };
  }
  const allowLoopback = fetchFn !== fetch;
  const base = normalizeSignalsGatewayUrl(
    gatewayUrl || env?.NEXUS_GATEWAY_URL?.trim() || FIREWORKS_GATEWAY_URL,
    { allowLoopback },
  );
  if (!base) {
    return { ok: false, reason: "invalid-gateway", status: 0 };
  }
  if (env?.NEXUS_TEST === "1" && fetchFn === fetch) {
    return { ok: false, reason: "offline-test", status: 0 };
  }

  if (!(timeoutMs > 0)) {
    return { ok: false, reason: "timeout", status: 0 };
  }
  const endpoint = `${base}/v1/accounts/${encodeURIComponent(accountId)}/signals:batch`;
  const deadline = Date.now() + timeoutMs;
  const send = async (itemReason) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return { ok: false, reason: "timeout", status: 0 };
    }
    const item = {
      session_id: sessionId,
      external_event_id: externalEventId,
      grade,
      ...(itemReason ? { reason: itemReason } : {}),
    };
    try {
      const { response, body } = await fetchJsonWithDeadline(
        fetchFn,
        endpoint,
        {
          method: "POST",
          redirect: "error",
          headers: {
            "Content-Type": "application/json",
            "X-Api-Key": apiKey,
          },
          body: JSON.stringify({ signals: [item] }),
        },
        remaining,
      );
      if (response.ok) {
        const recordedReason = itemReason ? responseRecordedReason(body) : null;
        return {
          ok: true,
          status: response.status,
          reasonRecorded: recordedReason === true,
          reasonUnsupported: recordedReason === false,
        };
      }
      if (response.status === 409) {
        return { ok: true, status: 409, reasonRecorded: false, reasonUnsupported: false };
      }
      return { ok: false, reason: "http", status: response.status };
    } catch (error) {
      return { ok: false, reason: error?.name === "TimeoutError" ? "timeout" : "network", status: 0 };
    }
  };

  const first = await send(reason);
  if (first.ok) {
    return first;
  }
  // Retry once without reason if the server rejects the optional reason field
  // (400 or 403) so the grade is still recorded.
  if (reason && (first.status === 400 || first.status === 403) && deadline - Date.now() > 250) {
    const fallback = await send("");
    if (fallback.ok) {
      return { ...fallback, reasonUnsupported: true };
    }
    return fallback;
  }
  return first;
}

const MAX_SETTINGS_READ_BYTES = 512 * 1024;

async function readActiveClaudeSettings(home, settingsPath = "") {
  const activeSettingsPath = settingsPath || (home ? path.join(home, ".claude", "settings.json") : "");
  if (!activeSettingsPath) {
    return null;
  }
  const info = await stat(activeSettingsPath).catch(() => null);
  if (!info?.isFile() || info.size > MAX_SETTINGS_READ_BYTES) {
    return null;
  }
  const parsed = await readJsonIfExists(activeSettingsPath).catch(() => null);
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
}

async function readStoredRateKeyReadOnly({ home }) {
  if (!home) return "";
  const config = await readGlobalConfig(home).catch(() => ({ apiKey: "" }));
  const stored = config?.apiKey ?? "";
  if (!stored) return "";
  if (isLegacyLiteralConfigRef(stored) && isFireworksShapedKey(stored)) {
    return stored.trim();
  }
  if (isKeychainConfigRef(stored) || isEnvConfigRef(stored)) {
    // Avoid getSecret's plaintext-cache cleanup side effect when key-storage
    // points at plaintext; read ~/.nexus/.api-key strictly read-only instead.
    const cacheEntry = await readKeyStorageCacheEntry(home).catch(() => null);
    if (cacheEntry?.storage === "plaintext") {
      const plaintextFile = plaintextSecretPath(home);
      if (!plaintextFile) return "";
      const file = await readSmallRegularTextNoFollow(plaintextFile, 4096, { requireOwnerUid: true });
      const trimmed = file.status === "ok" ? file.content.trim() : "";
      return isFireworksShapedKey(trimmed) ? trimmed : "";
    }
    const secret = await getSecret(home, { migrateMacItems: false }).catch(() => "");
    if (typeof secret !== "string") return "";
    const trimmed = secret.trim();
    return isFireworksShapedKey(trimmed) ? trimmed : "";
  }
  return "";
}

async function raceWithDeadline(promise, timeoutMs) {
  if (!(timeoutMs > 0)) {
    promise.catch(() => {});
    return { timedOut: true, value: undefined };
  }
  let timer;
  try {
    return await Promise.race([
      promise.then(
        (value) => ({ timedOut: false, value }),
        () => ({ timedOut: false, value: "" }),
      ),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve({ timedOut: true, value: undefined }), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function resolveRateApiKey(
  home,
  {
    env = process.env,
    settingsPath = "",
    activeSettings,
    resolveStoredKey = readStoredRateKeyReadOnly,
    timeoutMs = DEFAULT_RATE_TIMEOUT_MS,
  } = {},
) {
  // Active session environment wins (covers `claude --settings` overrides).
  const envKey = claudeFireworksKeyFrom({ env });
  if (envKey) {
    return { ok: true, apiKey: envKey };
  }
  const settings = activeSettings !== undefined
    ? activeSettings
    : await readActiveClaudeSettings(home, settingsPath);
  const activeKey = claudeFireworksKeyFrom({ env: settings?.env });
  if (activeKey) {
    return { ok: true, apiKey: activeKey };
  }
  const raced = await raceWithDeadline(
    Promise.resolve().then(() => resolveStoredKey({ home })),
    timeoutMs,
  );
  if (raced.timedOut) {
    return { ok: false, reason: "timeout", apiKey: "" };
  }
  const storedKey = typeof raced.value === "string" ? raced.value.trim() : "";
  return storedKey
    ? { ok: true, apiKey: storedKey }
    : { ok: false, reason: "missing", apiKey: "" };
}

async function resolveRateAccountId(home, apiKey, { gatewayUrl, timeoutMs, fetchFn, verifyKey, env }) {
  if (home) {
    const minted = await readMintedKeyState(home).catch(() => null);
    if (minted?.keyFingerprint && minted.keyFingerprint === apiKeyFingerprint(apiKey)) {
      const cachedAccount = accountIdOfUserName(minted.userName);
      if (ACCOUNT_ID_RE.test(cachedAccount)) {
        return { ok: true, accountId: cachedAccount };
      }
    }
  }
  if (env?.NEXUS_TEST === "1" && fetchFn === fetch && verifyKey === verifyFireworksApiKey) {
    return { ok: false, reason: "network", status: 0 };
  }
  if (!(timeoutMs > 0)) {
    return { ok: false, reason: "timeout", status: 0 };
  }
  const noRedirectFetch = (url, init = {}) => fetchFn(url, { ...init, redirect: "error" });
  const verified = await verifyKey(apiKey, {
    gatewayUrl,
    timeoutMs,
    quiet: true,
    fetchFn: noRedirectFetch,
  });
  if (!verified?.ok || !ACCOUNT_ID_RE.test(verified.accountId ?? "")) {
    return { ok: false, reason: verified?.reason || "network", status: verified?.status ?? 0 };
  }
  return { ok: true, accountId: verified.accountId };
}

function formatSubmitMessage(result) {
  if (result.ok) {
    if (result.reasonUnsupported) {
      return "✓ Rating recorded ($0 tokens; feedback text is not enabled for this account).";
    }
    return result.reasonRecorded
      ? "✓ Rating and feedback recorded ($0 tokens)."
      : "✓ Rating recorded ($0 tokens).";
  }
  if (result.status === 401) {
    return "Could not record rating: Fireworks API key was rejected — run `nexus login`.";
  }
  if (result.status === 403) {
    return "Session ratings are not enabled for this account.";
  }
  if (result.status === 404) {
    return "Session ratings are not available on this gateway.";
  }
  if (result.status === 429) {
    return "Rate limited while sending rating — please try /rate again shortly.";
  }
  return "Could not send rating right now — please try /rate again.";
}

/**
 * Stateless Claude Code `UserPromptSubmit` hook handler for `/rate`.
 * Returns `null` for normal prompts and `{ decision: "block", reason }` for `/rate`.
 * Never writes to disk and never throws.
 */
export async function executeClaudeRateHook(
  payload,
  {
    home = "",
    settingsPath = "",
    env = process.env,
    fetchFn = fetch,
    verifyKey = verifyFireworksApiKey,
    resolveStoredKey = readStoredRateKeyReadOnly,
    timeoutMs = DEFAULT_RATE_TIMEOUT_MS,
  } = {},
) {
  try {
    if (env?.NEXUS_RATINGS === "0") {
      return null;
    }
    const parsed = parseRatePrompt(payload?.prompt);
    if (!parsed) {
      return null;
    }
    const activeSettingsPath = settingsPath || (home ? path.join(home, ".claude", "settings.json") : "");
    const activeSettings = await readActiveClaudeSettings(home, settingsPath);
    const promptHooks = activeSettings?.hooks?.UserPromptSubmit;
    if (
      (Array.isArray(promptHooks) && hasExternalRateHook(promptHooks))
      || (activeSettingsPath && await hasUserOwnedClaudeRateCommand(activeSettingsPath, { treatUnreadableAsOwned: false }))
    ) {
      return null;
    }
    if (!parsed.ok) {
      return { decision: "block", reason: USAGE_MESSAGE };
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
      return { decision: "block", reason: "Could not send rating: invalid Fireworks gateway URL." };
    }
    const deadline = Date.now() + Math.max(1, timeoutMs);
    const keyResult = await resolveRateApiKey(home, {
      env,
      settingsPath,
      activeSettings,
      resolveStoredKey,
      timeoutMs: deadline - Date.now(),
    });
    if (!keyResult.ok) {
      return {
        decision: "block",
        reason: keyResult.reason === "timeout"
          ? "Could not send rating right now — please try /rate again."
          : "Could not record rating: no Fireworks API key found — run `nexus login`.",
      };
    }
    const verifyBudget = deadline - Date.now();
    if (verifyBudget <= 0) {
      return { decision: "block", reason: "Could not send rating right now — please try /rate again." };
    }
    const account = await resolveRateAccountId(home, keyResult.apiKey, {
      gatewayUrl,
      timeoutMs: Math.min(1_200, verifyBudget),
      fetchFn,
      verifyKey,
      env,
    });
    if (!account.ok) {
      const msg = account.reason === "rejected"
        ? "Could not record rating: Fireworks API key was rejected — run `nexus login`."
        : "Could not verify your Fireworks account right now — please try /rate again.";
      return { decision: "block", reason: msg };
    }
    const submitBudget = deadline - Date.now();
    if (submitBudget <= 0) {
      return { decision: "block", reason: "Could not send rating right now — please try /rate again." };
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
    return { decision: "block", reason: formatSubmitMessage(result) };
  } catch {
    return { decision: "block", reason: "Could not send rating right now — please try /rate again." };
  }
}
