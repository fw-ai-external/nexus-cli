/**
 * Stored once in the global config and harness-agnostic: every harness
 * `on` writes it into that harness's own settings, in whatever form the
 * harness carries per-request values. `null` (unset) is the default:
 * nothing extra is written, and `auto` chooses based on the user's setup.
 */

export const NEXUS_PROVIDERS_HEADER = "x-nexus-providers";

export const AUTO_PROVIDER_KEY_HEADERS = Object.freeze({
  anthropic: "x-anthropic-api-key",
  openai: "x-openai-api-key",
});

/**
 * Harnesses whose provider config has no per-request settings channel for
 * Nexus to write into. (Claude Desktop is *not* here: its requests pass
 * through the Nexus shim, which applies the current scope live.) Displayed
 * to users wherever the steps are shown, so nobody is told to re-run a
 * harness this can't affect. (Cursor and Grok Build have no header channel
 * either: they carry the scope in Auto's model id, autoProvidersModelSuffix.)
 */
export const AUTO_UNSUPPORTED_HARNESSES = Object.freeze([]);

const AUTO_UNSUPPORTED_IDS = new Set(AUTO_UNSUPPORTED_HARNESSES.map(({ id }) => id));

/** @param {string} harnessId */
export function autoHarnessSupported(harnessId) {
  return !AUTO_UNSUPPORTED_IDS.has(harnessId);
}

/** In canonical order for storage, display, and the header value. */
export const AUTO_PROVIDER_IDS = Object.freeze([
  "fireworks",
  "vertex",
]);

/**
 * Strict: unknown ids and empty segments are errors rather than being
 * dropped, so a typo can't silently widen scope.
 * @param {string} raw
 * @param {string} [flag]
 * @returns {string[]} providers in canonical order
 */
export function parseAutoProviders(raw, flag = "--providers") {
  const parts = String(raw ?? "").split(",").map((part) => part.trim().toLowerCase());
  if (parts.some((part) => !part)) {
    throw new Error(
      `${flag} must be a comma-separated list from: ${AUTO_PROVIDER_IDS.join(", ")}.`,
    );
  }
  const unknown = parts.filter((part) => !AUTO_PROVIDER_IDS.includes(part));
  if (unknown.length) {
    throw new Error(
      `${flag} got unknown provider${unknown.length > 1 ? "s" : ""}: ${unknown.join(", ")}. `
        + `Use one or more of: ${AUTO_PROVIDER_IDS.join(", ")}.`,
    );
  }
  return AUTO_PROVIDER_IDS.filter((id) => parts.includes(id));
}

/**
 * A stored list with nothing recognized reads as an empty scope (`[]`),
 * not unset: no `x-nexus-providers` header is sent and no saved provider
 * key is sent, so an unknown value (future version, hand-edit) can never
 * widen scope back to the default.
 * @param {unknown} raw
 * @returns {string[] | null}
 */
export function normalizeAutoProviders(raw) {
  if (!Array.isArray(raw)) {
    return null;
  }
  const valid = raw
    .filter((value) => typeof value === "string")
    .map((value) => value.trim().toLowerCase());
  return AUTO_PROVIDER_IDS.filter((id) => valid.includes(id));
}

/**
 * @param {unknown} raw
 * @returns {{ providers: string[] | null }}
 */
export function normalizeAutoSettings(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { providers: null };
  }
  return { providers: normalizeAutoProviders(raw.providers) };
}

/** @param {string[] | null} providers */
export function formatAutoProviders(providers) {
  return providers?.length ? providers.join(",") : "";
}

/**
 * FireRouter's header-free form of the scope, for a harness that can't send
 * headers: `auto/providers:fireworks+vertex` limits that `auto` request as the
 * header does. `+`, not `,`, because some model fields split on commas.
 * Empty for an unset or empty scope, which leaves `auto` unscoped.
 * @param {string[] | null} providers
 */
export function autoProvidersModelSuffix(providers) {
  return providers?.length ? `/providers:${providers.join("+")}` : "";
}

const AUTO_PROVIDERS_SUFFIX_RE = /\/providers:[^/]*$/i;

/**
 * The model id without a {@link autoProvidersModelSuffix}, so a scoped `auto`
 * row reads as `auto` in catalog checks.
 * @param {string} model
 */
export function stripAutoProvidersSuffix(model) {
  return String(model ?? "").replace(AUTO_PROVIDERS_SUFFIX_RE, "");
}

/**
 * How output names a scoped Auto row: `auto (fireworks,vertex only)`, with
 * `shorten` applied to the id without the suffix. Null for any other id.
 * @param {string} model
 * @param {(id: string) => string} shorten
 * @returns {string | null}
 */
export function scopedAutoDisplay(model, shorten) {
  const unscoped = stripAutoProvidersSuffix(model);
  if (unscoped === String(model ?? "")) {
    return null;
  }
  const providers = String(model).slice(unscoped.length + "/providers:".length).replace(/\+/g, ",");
  return `${shorten(unscoped)} (${providers} only)`;
}

/**
 * @param {string[] | null} providers
 * @returns {Record<string, string>}
 */
export function nexusProvidersHeaders(providers) {
  const value = formatAutoProviders(providers);
  return value ? { [NEXUS_PROVIDERS_HEADER]: value } : {};
}

/**
 * Literal keys only: an environment reference (`{env:...}`) or a value of the
 * wrong shape reads as unset. Nexus never sends a key from the environment;
 * a harness may still read one on its own (Claude Code reads
 * ANTHROPIC_API_KEY, Codex signs in with an OpenAI key).
 * @param {{ anthropicApiKey?: string, openaiApiKey?: string } | null | undefined} config
 * @returns {{ anthropicKey: string, openaiKey: string }}
 */
export function savedAutoProviderKeys(config) {
  const literal = (value) => (typeof value === "string" && !value.trim().startsWith("{env:") ? value.trim() : "");
  const anthropic = literal(config?.anthropicApiKey);
  const openai = literal(config?.openaiApiKey);
  return {
    anthropicKey: anthropic.startsWith("sk-ant-") ? anthropic : "",
    openaiKey: openai.startsWith("sk-") && !openai.startsWith("sk-ant-") ? openai : "",
  };
}

/**
 * A set scope allows only the providers it names, so
 * `--providers fireworks` leaves out Anthropic and OpenAI.
 * @param {{ auto?: unknown } | null | undefined} config
 * @param {"anthropic" | "openai"} provider
 */
export function autoScopeAllows(config, provider) {
  const { providers } = normalizeAutoSettings(config?.auto);
  return !providers || providers.includes(provider);
}

/**
 * A scoped-out key stays saved and is sent again once
 * the scope allows it (`nexus auto --reset`).
 * @param {{ auto?: unknown, anthropicApiKey?: string, openaiApiKey?: string } | null | undefined} config
 * @returns {{ anthropicKey: string, openaiKey: string }}
 */
export function autoProviderKeysInScope(config) {
  const saved = savedAutoProviderKeys(config);
  return {
    anthropicKey: autoScopeAllows(config, "anthropic") ? saved.anthropicKey : "",
    openaiKey: autoScopeAllows(config, "openai") ? saved.openaiKey : "",
  };
}
