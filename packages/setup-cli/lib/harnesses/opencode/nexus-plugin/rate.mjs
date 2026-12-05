/**
 * Stateless `/rate` submission for OpenCode's Fireworks Nexus plugin (`tui.tsx`).
 *
 * Plain JS module with zero OpenCode/SolidJS imports so unit tests can import
 * and exercise it directly from `node:test`. Reads the Fireworks API key fresh
 * from the `opencode.json` named by `nexus-config.json` (or `FIREWORKS_API_KEY`)
 * and submits directly to `signals:batch` via `./rate-core.mjs` ($0 tokens,
 * zero disk writes).
 */

import path from "node:path";

import {
  CONFIG_HINT_FILE,
  FIREWORKS_PROVIDER_ID,
  FIREWORKS_PROVIDER_IDS,
  opencodeFireworksKey,
  opencodeProviderEndpoints,
  opencodeProviderSendsToFireworks,
  opencodeProviderSettings,
  opencodeRuntimeProviderEndpoints,
  ownsOpencodeFireworksProvider,
  readConfigFile,
  remapRetiredFireworksProviderId,
} from "./ultrafast.mjs";

const OPENCODE_RETRY_COMMAND = "/rate-good or /rate-bad";
const OPENCODE_REASON_RETRY_COMMAND = "/rate-good <reason> or /rate-bad <reason>";

function fireworksKeyOrEmpty(value) {
  return typeof value === "string" && value.trim().startsWith("fw_") ? value.trim() : "";
}

function trimText(value) {
  return typeof value === "string" ? value.trim() : "";
}

export function opencodeRetryCommand({ grade = "", reason = "", args = "", sanitize = trimText } = {}) {
  const clean = typeof sanitize === "function" ? sanitize : trimText;
  if (clean(grade)) {
    return clean(reason) ? OPENCODE_REASON_RETRY_COMMAND : OPENCODE_RETRY_COMMAND;
  }
  return /^(?:good|bad)\s+\S/i.test(clean(args))
    ? OPENCODE_REASON_RETRY_COMMAND
    : OPENCODE_RETRY_COMMAND;
}

function providerFromModel(config) {
  const model = config?.model;
  if (typeof model !== "string") return "";
  const slash = model.indexOf("/");
  const id = slash > 0 ? model.slice(0, slash).trim() : "";
  return remapRetiredFireworksProviderId(config, id);
}

/**
 * Determine the active OpenCode session's provider ID from non-reverted turns,
 * falling back to the current prompt model when no active assistant turn exists.
 */
export function activeSessionProviderId({ messages = null, revertMessageId = "", currentProviderId = "" } = {}) {
  if (Array.isArray(messages)) {
    const boundary = typeof revertMessageId === "string" ? revertMessageId : "";
    const boundaryIndex = boundary ? messages.findIndex((msg) => msg?.id === boundary) : -1;
    const end = boundary && boundaryIndex === -1 ? 0
      : boundaryIndex === -1 ? messages.length : boundaryIndex;
    for (let i = end - 1; i >= 0; i -= 1) {
      const msg = messages[i];
      if (msg?.type === "assistant" || msg?.role === "assistant") {
        const pid = msg?.model?.providerID ?? msg?.providerID;
        if (typeof pid === "string" && pid.trim()) return pid.trim();
      }
    }
    for (let i = end - 1; i >= 0; i -= 1) {
      const msg = messages[i];
      if (msg?.type === "model-switched") {
        const pid = msg?.model?.providerID ?? msg?.providerID;
        if (typeof pid === "string" && pid.trim()) return pid.trim();
      }
    }
  }
  return typeof currentProviderId === "string" ? currentProviderId.trim() : "";
}

/**
 * Collect all non-empty runtime endpoint URLs exposed on the active provider
 * entry in OpenCode's TUI context (`settings.baseURL`, `options.baseURL`,
 * `api`) so validation fails closed if any endpoint is non-Fireworks or
 * multiple fields disagree.
 */
export function runtimeProviderBaseURLs(context, providerId) {
  if (!providerId) return [];
  const read = (fn) => {
    try {
      return fn();
    } catch {
      return undefined;
    }
  };
  const config = read(() => context?.data?.config?.get?.());
  const candidates = [
    read(() => context?.data?.provider?.get?.(providerId)),
    read(() => context?.data?.provider?.list?.()?.find?.((entry) => entry?.id === providerId)),
    config?.providers?.[providerId] ?? config?.provider?.[providerId],
  ];
  for (const candidate of candidates) {
    const urls = opencodeRuntimeProviderEndpoints(candidate);
    if (urls.length > 0) return urls;
  }
  return [];
}

function gatewayOriginFromEndpoint(endpoint) {
  if (typeof endpoint !== "string" || !endpoint.trim()) return "";
  try {
    return new URL(endpoint.trim()).origin;
  } catch {
    return "";
  }
}

function resolveOpencodeGatewayUrl(config, activeProvider, { runtimeBaseURL = "", runtimeBaseURLs = null } = {}) {
  const runtimeEndpoints = [];
  if (Array.isArray(runtimeBaseURLs)) {
    for (const url of runtimeBaseURLs) {
      if (typeof url === "string" && url.trim()) runtimeEndpoints.push(url.trim());
    }
  }
  if (typeof runtimeBaseURL === "string" && runtimeBaseURL.trim()) {
    runtimeEndpoints.push(runtimeBaseURL.trim());
  }
  if (runtimeEndpoints.length > 0) {
    return gatewayOriginFromEndpoint(runtimeEndpoints[0]);
  }
  const configEndpoints = opencodeProviderEndpoints(config, activeProvider);
  return configEndpoints.length > 0 ? gatewayOriginFromEndpoint(configEndpoints[0]) : "";
}

async function readParsedOpencodeConfig(pluginDir, read) {
  if (!pluginDir) return { status: "absent", config: null };
  let hintText;
  try {
    hintText = String(await read(path.join(pluginDir, CONFIG_HINT_FILE)));
  } catch (error) {
    if (error?.code === "ENOENT") return { status: "absent", config: null };
    return { status: "invalid", config: null };
  }
  let hinted;
  try {
    hinted = JSON.parse(hintText)?.configFile;
  } catch {
    return { status: "invalid", config: null };
  }
  if (typeof hinted !== "string" || !hinted || hinted !== path.basename(hinted)) {
    return { status: "absent", config: null };
  }
  const configPath = path.join(pluginDir, "..", "..", hinted);
  try {
    const parsed = JSON.parse(String(await read(configPath)));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { status: "invalid", config: null };
    }
    return { status: "ok", config: parsed };
  } catch {
    return { status: "invalid", config: null };
  }
}

export async function resolveOpencodeRateAuth({
  pluginDir = "",
  providerId = "",
  runtimeBaseURL = "",
  runtimeBaseURLs = null,
  env = process.env,
  read = readConfigFile,
} = {}) {
  const explicitProvider = typeof providerId === "string" ? providerId.trim() : "";
  const { status: configStatus, config } = await readParsedOpencodeConfig(pluginDir, read);
  if (configStatus === "invalid") {
    return { apiKey: "", providerMismatch: false, unsupportedEndpoint: false, invalidConfig: true, gatewayUrl: "" };
  }
  const activeProvider = remapRetiredFireworksProviderId(config, explicitProvider) || providerFromModel(config);

  if (config) {
    if (activeProvider) {
      if (!ownsOpencodeFireworksProvider(config, activeProvider)) {
        return { apiKey: "", providerMismatch: true, unsupportedEndpoint: false, invalidConfig: false, gatewayUrl: "" };
      }
      if (!opencodeProviderSendsToFireworks(config, activeProvider, { runtimeBaseURL, runtimeBaseURLs })) {
        return { apiKey: "", providerMismatch: false, unsupportedEndpoint: true, invalidConfig: false, gatewayUrl: "" };
      }
      const gatewayUrl = resolveOpencodeGatewayUrl(config, activeProvider, { runtimeBaseURL, runtimeBaseURLs });
      const settings = opencodeProviderSettings(config, activeProvider);
      const rawKey = typeof settings?.apiKey === "string" ? settings.apiKey.trim() : "";
      const providerKey = fireworksKeyOrEmpty(rawKey);
      if (providerKey) {
        return { apiKey: providerKey, providerMismatch: false, unsupportedEndpoint: false, invalidConfig: false, gatewayUrl };
      }
      if (!rawKey || rawKey === "{env:FIREWORKS_API_KEY}") {
        return {
          apiKey: fireworksKeyOrEmpty(env?.FIREWORKS_API_KEY),
          providerMismatch: false,
          unsupportedEndpoint: false,
          invalidConfig: false,
          gatewayUrl,
        };
      }
      return { apiKey: "", providerMismatch: false, unsupportedEndpoint: false, invalidConfig: false, gatewayUrl };
    }
    if (!opencodeProviderSendsToFireworks(null, "", { runtimeBaseURL, runtimeBaseURLs })) {
      return { apiKey: "", providerMismatch: false, unsupportedEndpoint: true, invalidConfig: false, gatewayUrl: "" };
    }
    const fallbackProvider = FIREWORKS_PROVIDER_IDS.find((id) => (
      ownsOpencodeFireworksProvider(config, id)
      && opencodeProviderSendsToFireworks(config, id)
      && fireworksKeyOrEmpty(opencodeProviderSettings(config, id)?.apiKey)
    )) ?? FIREWORKS_PROVIDER_IDS.find((id) => (
      ownsOpencodeFireworksProvider(config, id)
      && opencodeProviderSendsToFireworks(config, id)
    )) ?? "";
    const gatewayUrl = resolveOpencodeGatewayUrl(config, fallbackProvider, { runtimeBaseURL, runtimeBaseURLs });
    const configKey = fireworksKeyOrEmpty(opencodeFireworksKey(config));
    if (configKey) {
      return { apiKey: configKey, providerMismatch: false, unsupportedEndpoint: false, invalidConfig: false, gatewayUrl };
    }
    return {
      apiKey: fireworksKeyOrEmpty(env?.FIREWORKS_API_KEY),
      providerMismatch: false,
      unsupportedEndpoint: false,
      invalidConfig: false,
      gatewayUrl,
    };
  }

  if (explicitProvider && explicitProvider !== FIREWORKS_PROVIDER_ID) {
    return { apiKey: "", providerMismatch: true, unsupportedEndpoint: false, invalidConfig: false, gatewayUrl: "" };
  }
  if (!opencodeProviderSendsToFireworks(null, "", { runtimeBaseURL, runtimeBaseURLs })) {
    return { apiKey: "", providerMismatch: false, unsupportedEndpoint: true, invalidConfig: false, gatewayUrl: "" };
  }
  const gatewayUrl = resolveOpencodeGatewayUrl(null, "", { runtimeBaseURL, runtimeBaseURLs });
  return {
    apiKey: fireworksKeyOrEmpty(env?.FIREWORKS_API_KEY),
    providerMismatch: false,
    unsupportedEndpoint: false,
    invalidConfig: false,
    gatewayUrl,
  };
}

export async function resolveOpencodeRateApiKey({
  pluginDir = "",
  providerId = "",
  runtimeBaseURL = "",
  runtimeBaseURLs = null,
  env = process.env,
  read = readConfigFile,
} = {}) {
  return (await resolveOpencodeRateAuth({ pluginDir, providerId, runtimeBaseURL, runtimeBaseURLs, env, read })).apiKey;
}

/**
 * Submit a session rating from OpenCode. Never writes to disk and never throws.
 * @returns {Promise<{ ok: boolean, message: string, status?: number }>}
 */
export async function submitOpencodeRating({
  grade = "",
  reason = "",
  args = "",
  sessionId = "",
  providerId = "",
  runtimeBaseURL = "",
  runtimeBaseURLs = null,
  gatewayUrl = "",
  pluginDir = "",
  env = process.env,
  fetchFn = globalThis.fetch,
  cache = null,
  read = readConfigFile,
  loadRateCore = () => import("./rate-core.mjs"),
} = {}) {
  let retryCommand = opencodeRetryCommand({ grade, reason, args });
  try {
    if (env?.NEXUS_RATINGS === "0") {
      return { ok: false, message: "Session ratings are disabled (NEXUS_RATINGS=0)." };
    }
    const {
      apiKey,
      providerMismatch,
      unsupportedEndpoint,
      invalidConfig,
      gatewayUrl: resolvedGatewayUrl,
    } = await resolveOpencodeRateAuth({
      pluginDir,
      providerId,
      runtimeBaseURL,
      runtimeBaseURLs,
      env,
      read,
    });
    if (invalidConfig) {
      return {
        ok: false,
        message: "Could not record rating: OpenCode configuration is unreadable or invalid.",
      };
    }
    if (providerMismatch) {
      return { ok: false, message: "Could not record rating: active session is not using Fireworks Nexus." };
    }
    if (unsupportedEndpoint) {
      return { ok: false, message: "Could not record rating: active provider endpoint is not the Fireworks gateway." };
    }
    let rateSession;
    let sanitizeRateText;
    try {
      const mod = await loadRateCore();
      rateSession = mod?.rateSession;
      sanitizeRateText = mod?.sanitizeRateText;
    } catch {
      return {
        ok: false,
        message: "Could not load the rating module — re-run `nexus opencode on`.",
      };
    }
    if (typeof rateSession !== "function") {
      return {
        ok: false,
        message: "Could not load the rating module — re-run `nexus opencode on`.",
      };
    }
    if (typeof sanitizeRateText === "function") {
      retryCommand = opencodeRetryCommand({ grade, reason, args, sanitize: sanitizeRateText });
    }
    const effectiveGatewayUrl = (typeof gatewayUrl === "string" ? gatewayUrl.trim() : "")
      || env?.NEXUS_GATEWAY_URL?.trim()
      || resolvedGatewayUrl;
    return await rateSession({
      grade,
      reason,
      args,
      sessionId,
      apiKey,
      gatewayUrl: effectiveGatewayUrl,
      fetchFn,
      env,
      cache,
      retryCommand,
    });
  } catch {
    return { ok: false, message: `Could not send rating right now — please try ${retryCommand} again.` };
  }
}
