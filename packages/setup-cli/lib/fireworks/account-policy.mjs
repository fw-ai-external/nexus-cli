import process from "node:process";
import { verifyFireworksApiKey } from "../keys/verify-api-key.mjs";
import { isFeedbackSilencedByEnv } from "../ratings/feedback-mode.mjs";
import { loadFeedbackMode } from "../ratings/feedback-store.mjs";
import { ACCOUNT_ID_RE, normalizeSignalsGatewayUrl } from "../ratings/rate-core.mjs";
import { readBoundedJson } from "./gateway-fetch.mjs";

export async function fetchAccountPolicy(apiKey, { gatewayUrl, accountId = "", timeoutMs }) {
  apiKey = apiKey.trim();
  if (!apiKey) return null;
  const deadline = Date.now() + timeoutMs;
  if (!accountId) {
    const verified = await verifyFireworksApiKey(apiKey, {
      gatewayUrl, timeoutMs, quiet: true,
      fetchFn: (url, init) => fetch(url, { ...init, redirect: "manual" }),
    });
    if (!verified.ok) return null;
    accountId = verified.accountId;
  }
  const id = String(accountId).trim().replace(/^accounts\//, "");
  const remaining = deadline - Date.now();
  if (!ACCOUNT_ID_RE.test(id) || remaining <= 0) return null;
  const response = await fetch(`${gatewayUrl}/v1/accounts/${id}/policySettings`, {
    headers: { Authorization: `Bearer ${apiKey}` },
    redirect: "manual",
    signal: AbortSignal.timeout(remaining),
  });
  // A missing row means no residency on older accounts, but isn't a successful policy read.
  if (response.status === 404) return undefined;
  return response.ok ? readBoundedJson(response, 2 * 1024 * 1024) : null;
}

export async function loadAccountFeedback(home, key, {
  env = process.env, gatewayUrl = normalizeSignalsGatewayUrl(env.NEXUS_GATEWAY_URL),
  accountId, policy, requestedAt, ttlMs,
} = {}) {
  const blocked = env.NEXUS_TEST === "1" || (policy === undefined && isFeedbackSilencedByEnv(env));
  return loadFeedbackMode(home, key, gatewayUrl, {
    fetchPolicy: blocked
      ? undefined
      : () => policy !== undefined ? policy : fetchAccountPolicy(key, { gatewayUrl, accountId, timeoutMs: 1_500 }),
    requestedAt,
    ttlMs: policy !== undefined ? 0 : ttlMs,
  });
}
