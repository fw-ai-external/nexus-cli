/**
 * Zero-dependency stateless `/rate` core shared across Claude Code, Codex,
 * OpenCode, and Pi.
 *
 * Uses only Node built-ins (`node:buffer`, `node:crypto`) and `fetch` so it
 * can be imported directly by CLI hooks and copied verbatim into self-contained
 * harness extensions/plugins (`fireworks-nexus/`) without stale absolute paths.
 */

import { Buffer } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";

export const FIREWORKS_GATEWAY_URL = "https://api.fireworks.ai";
export const MAX_REASON_BYTES = 4096;
export const DEFAULT_RATE_TIMEOUT_MS = 2_500;
export const MAX_SIGNALS_RESPONSE_BYTES = 64 * 1024;
export const ACCOUNT_ID_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function normalizeCommandName(commandName) {
  const raw = typeof commandName === "string" ? commandName.trim() : "";
  if (!raw) return "/rate";
  return raw.startsWith("/") || raw.startsWith("$") ? raw : `/${raw}`;
}

export function formatUsageMessage(commandName = "/rate") {
  const cmd = normalizeCommandName(commandName);
  return `Usage: ${cmd} good [reason] or ${cmd} bad [reason] (handled locally, $0 tokens).`;
}

export const USAGE_MESSAGE = formatUsageMessage("/rate");
export const INVALID_GATEWAY_MESSAGE =
  "Could not send rating: invalid Fireworks gateway URL (expected HTTPS api.fireworks.ai or *.api.fireworks.ai on default port 443).";

const DISALLOWED_CONTROL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const VERIFY_API_KEY_PATH = "/verifyApiKey";

function cacheFingerprint(base, apiKey) {
  return createHash("sha256").update(`${base}\n${apiKey}`).digest("hex");
}

export function sanitizeRateText(raw) {
  return typeof raw === "string" ? raw.replace(DISALLOWED_CONTROL_RE, " ").trim() : "";
}

export function normalizeRateReason(rawReason) {
  const cleaned = sanitizeRateText(rawReason);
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
 * Parse arguments after `/rate`, e.g. `good [reason]` or `bad [reason]`.
 */
export function parseRateArgs(rawArgs) {
  const rest = typeof rawArgs === "string" ? rawArgs.trim() : "";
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

/**
 * Parse a prompt for `/rate good|bad [reason]`.
 * Returns `null` immediately for all non-`/rate` prompts.
 */
export function parseRatePrompt(prompt) {
  if (typeof prompt !== "string") return null;
  const match = /^\s*\/rate(?:\s+([\s\S]*))?$/i.exec(prompt);
  if (!match) return null;
  return parseRateArgs(match[1] ?? "");
}

const FIREWORKS_GATEWAY_HOST = "api.fireworks.ai";

/**
 * Restrict rating and key-verification requests to Fireworks API gateway hosts
 * (`https://api.fireworks.ai` and regional subdomains `https://*.api.fireworks.ai`
 * on the default HTTPS port 443, matching `sendsToFireworks` in the OpenCode plugin).
 * Non-gateway `*.fireworks.ai` hosts (such as `docs.fireworks.ai`, `app.fireworks.ai`,
 * `nexus.fireworks.ai`, and `device-auth.fireworks.ai`) and non-default ports are
 * intentionally blocked so an untrusted `NEXUS_GATEWAY_URL` cannot exfiltrate API keys.
 * Pass `{ allowLoopback: true }` for local mock-server testing over HTTP loopback.
 */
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
      && !parsed.port
      && (host === FIREWORKS_GATEWAY_HOST || host.endsWith(`.${FIREWORKS_GATEWAY_HOST}`));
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

function responseRecordedReason(body) {
  const signals = body?.signals;
  if (!Array.isArray(signals)) {
    return null;
  }
  return signals.some((sig) => (sig?.signalName ?? sig?.signal_name) === "user_rating_reason");
}

async function readBoundedResponseText(response, maxBytes) {
  const rawLength = typeof response?.headers?.get === "function"
    ? response.headers.get("content-length")
    : response?.headers?.["content-length"] ?? response?.headers?.["Content-Length"];
  if (rawLength !== null && rawLength !== undefined && rawLength !== "") {
    const declared = Number(rawLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel?.().catch(() => {});
      return null;
    }
  }
  if (typeof response?.body?.getReader === "function") {
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        const buf = Buffer.isBuffer(value)
          ? value
          : typeof value === "string"
            ? Buffer.from(value, "utf8")
            : Buffer.from(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
        total += buf.length;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          return null;
        }
        chunks.push(buf);
      }
      return total > 0 ? Buffer.concat(chunks, total).toString("utf8") : "";
    } catch {
      await reader.cancel().catch(() => {});
      return null;
    } finally {
      try {
        reader.releaseLock?.();
      } catch {
        // ignore
      }
    }
  }
  if (typeof response?.text === "function") {
    const raw = await response.text().catch(() => "");
    if (!raw || Buffer.byteLength(raw, "utf8") > maxBytes) {
      return null;
    }
    return raw;
  }
  return null;
}

async function fetchWithDeadline(fetchFn, url, init, timeoutMs, { readJson = false } = {}) {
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
      if (readJson && response.ok && (typeof response.body?.getReader === "function" || typeof response.text === "function")) {
        const raw = await readBoundedResponseText(response, MAX_SIGNALS_RESPONSE_BYTES);
        if (raw) {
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

/**
 * Resolve the Fireworks account ID for `apiKey` via `GET /verifyApiKey`,
 * caching the result in `cache` (memory-only) keyed by gateway + key.
 */
export async function verifyAccountIdViaGateway(
  apiKey,
  {
    gatewayUrl = "",
    timeoutMs = 1_200,
    fetchFn = fetch,
    env = process.env,
    cache = null,
  } = {},
) {
  if (typeof apiKey !== "string" || !apiKey.trim()) {
    return { ok: false, reason: "missing", status: 0, accountId: "" };
  }
  const allowLoopback = fetchFn !== fetch;
  const base = normalizeSignalsGatewayUrl(
    gatewayUrl || env?.NEXUS_GATEWAY_URL?.trim() || FIREWORKS_GATEWAY_URL,
    { allowLoopback },
  );
  if (!base) {
    return { ok: false, reason: "invalid-gateway", status: 0, accountId: "" };
  }
  const trimmedKey = apiKey.trim();
  const fp = cacheFingerprint(base, trimmedKey);
  if (cache && cache.fingerprint === fp && ACCOUNT_ID_RE.test(cache.accountId ?? "")) {
    return { ok: true, accountId: cache.accountId, status: 200 };
  }
  if (env?.NEXUS_TEST === "1" && fetchFn === fetch) {
    return { ok: false, reason: "network", status: 0, accountId: "" };
  }
  if (!(timeoutMs > 0)) {
    return { ok: false, reason: "timeout", status: 0, accountId: "" };
  }
  try {
    const { response } = await fetchWithDeadline(
      fetchFn,
      `${base}${VERIFY_API_KEY_PATH}`,
      {
        method: "GET",
        redirect: "error",
        headers: { Authorization: `Bearer ${trimmedKey}` },
      },
      timeoutMs,
      { readJson: false },
    );
    const headerVal = typeof response?.headers?.get === "function"
      ? response.headers.get("x-fireworks-account-id")
      : response?.headers?.["x-fireworks-account-id"];
    const accountId = String(headerVal ?? "").trim().replace(/^accounts\//, "");
    if (response?.ok && ACCOUNT_ID_RE.test(accountId)) {
      if (cache) {
        cache.fingerprint = fp;
        cache.accountId = accountId;
      }
      return { ok: true, accountId, status: response.status };
    }
    if (response?.status === 401 || response?.status === 403) {
      if (cache) {
        cache.fingerprint = undefined;
        cache.accountId = undefined;
      }
      return { ok: false, reason: "rejected", status: response.status, accountId: "" };
    }
    return { ok: false, reason: "http", status: response?.status ?? 0, accountId: "" };
  } catch (error) {
    return {
      ok: false,
      reason: error?.name === "TimeoutError" ? "timeout" : "network",
      status: 0,
      accountId: "",
    };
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
      const { response, body } = await fetchWithDeadline(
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
        { readJson: true },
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

function resolveRetryCommand(commandName, retryCommand) {
  return typeof retryCommand === "string" && retryCommand.trim()
    ? normalizeCommandName(retryCommand)
    : normalizeCommandName(commandName);
}

export function formatSubmitMessage(result, { commandName = "/rate", retryCommand = "" } = {}) {
  const retryTarget = resolveRetryCommand(commandName, retryCommand);
  if (result.ok) {
    if (result.reasonUnsupported) {
      return "✓ Rating recorded ($0 tokens; feedback text is not enabled for this account).";
    }
    return result.reasonRecorded
      ? "✓ Rating and feedback recorded ($0 tokens)."
      : "✓ Rating recorded ($0 tokens).";
  }
  if (result.reason === "invalid-gateway") {
    return INVALID_GATEWAY_MESSAGE;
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
    return `Rate limited while sending rating — please try ${retryTarget} again shortly.`;
  }
  return `Could not send rating right now — please try ${retryTarget} again.`;
}

/**
 * End-to-end stateless rating submission for in-process harness extensions/plugins
 * (Pi, OpenCode). Never writes to disk and never throws.
 * @returns {Promise<{ ok: boolean, message: string, status?: number }>}
 */
export async function rateSession({
  args = "",
  grade = "",
  reason = "",
  sessionId = "",
  apiKey = "",
  accountId = "",
  gatewayUrl = "",
  timeoutMs = DEFAULT_RATE_TIMEOUT_MS,
  fetchFn = fetch,
  env = process.env,
  cache = null,
  commandName = "/rate",
  retryCommand = "",
}) {
  const cmd = normalizeCommandName(commandName);
  const retryTarget = resolveRetryCommand(cmd, retryCommand);
  try {
    if (env?.NEXUS_RATINGS === "0") {
      return { ok: false, message: "Session ratings are disabled (NEXUS_RATINGS=0)." };
    }
    let resolvedGrade = typeof grade === "string" ? grade.trim().toLowerCase() : "";
    let resolvedReason = normalizeRateReason(reason);
    if (!resolvedGrade) {
      const parsed = parseRateArgs(args);
      if (!parsed.ok) {
        return { ok: false, message: formatUsageMessage(cmd) };
      }
      resolvedGrade = parsed.grade;
      resolvedReason = parsed.reason;
    } else if (resolvedGrade !== "good" && resolvedGrade !== "bad") {
      return { ok: false, message: formatUsageMessage(cmd) };
    }
    const trimmedSessionId = typeof sessionId === "string" ? sessionId.trim() : "";
    if (!SESSION_ID_RE.test(trimmedSessionId)) {
      return { ok: false, message: "Could not record rating: missing session id." };
    }
    const trimmedKey = typeof apiKey === "string" ? apiKey.trim() : "";
    if (!trimmedKey) {
      return { ok: false, message: "Could not record rating: no Fireworks API key found — run `nexus login`." };
    }
    const base = normalizeSignalsGatewayUrl(
      gatewayUrl || env?.NEXUS_GATEWAY_URL?.trim() || FIREWORKS_GATEWAY_URL,
      { allowLoopback: fetchFn !== fetch },
    );
    if (!base) {
      return { ok: false, message: INVALID_GATEWAY_MESSAGE };
    }
    const deadline = Date.now() + Math.max(1, timeoutMs);
    let resolvedAccountId = typeof accountId === "string" ? accountId.trim() : "";
    if (!ACCOUNT_ID_RE.test(resolvedAccountId)) {
      const verifyBudget = deadline - Date.now();
      const verified = await verifyAccountIdViaGateway(trimmedKey, {
        gatewayUrl: base,
        timeoutMs: Math.min(1_200, verifyBudget),
        fetchFn,
        env,
        cache,
      });
      if (!verified.ok) {
        const message = verified.reason === "rejected"
          ? "Could not record rating: Fireworks API key was rejected — run `nexus login`."
          : `Could not verify your Fireworks account right now — please try ${retryTarget} again.`;
        return { ok: false, message, status: verified.status };
      }
      resolvedAccountId = verified.accountId;
    }
    const submitBudget = deadline - Date.now();
    if (submitBudget <= 0) {
      return { ok: false, message: `Could not send rating right now — please try ${retryTarget} again.` };
    }
    const result = await submitRatingSignal({
      apiKey: trimmedKey,
      accountId: resolvedAccountId,
      sessionId: trimmedSessionId,
      grade: resolvedGrade,
      reason: resolvedReason,
      gatewayUrl: base,
      timeoutMs: submitBudget,
      fetchFn,
      env,
    });
    if (!result.ok && (result.status === 401 || result.status === 403) && cache) {
      cache.fingerprint = undefined;
      cache.accountId = undefined;
    }
    return { ok: result.ok, message: formatSubmitMessage(result, { commandName: cmd, retryCommand: retryTarget }), status: result.status };
  } catch {
    return { ok: false, message: `Could not send rating right now — please try ${retryTarget} again.` };
  }
}
