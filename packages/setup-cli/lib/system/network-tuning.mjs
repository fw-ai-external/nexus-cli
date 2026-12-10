import net from "node:net";
import process from "node:process";

/*
 * Node's family autoselection ("happy eyeballs") gives each candidate address
 * `autoSelectFamilyAttemptTimeout` milliseconds to finish its TCP handshake,
 * then abandons that attempt and tries the next address. The runtime default
 * is 250ms, which assumes a fast link.
 *
 * On a slow link (mobile, tethering, satellite, a distant VPN exit, or a
 * machine that resolves AAAA records but has no working IPv6 route) the
 * handshake routinely takes longer than 250ms. Every candidate is then
 * abandoned and fetch() rejects with an error that names neither the host nor
 * a cause the user can act on:
 *
 *   Connection error.: AggregateError (ETIMEDOUT)
 *
 * Raising the window costs nothing when connects are fast: a successful
 * attempt settles the wait immediately, and only abandoned attempts ever see
 * the full timeout. It is also the only in-process lever for this. There is no
 * per-request fetch() option, so one call here covers every request the CLI
 * makes.
 */
export const DEFAULT_CONNECT_ATTEMPT_TIMEOUT_MS = 3000;

export const CONNECT_ATTEMPT_TIMEOUT_ENV = "NEXUS_CONNECT_ATTEMPT_TIMEOUT_MS";

/**
 * @param {string | undefined} raw
 * @returns {number | undefined} a usable timeout, or undefined for "use the default"
 */
function parseTimeout(raw) {
  if (raw === undefined || raw.trim() === "") {
    return undefined;
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  return Math.floor(value);
}

/**
 * Widen Node's per-attempt connect window for this process.
 *
 * Never narrows a value that is already wider (for example the one set by
 * `--network-family-autoselection-attempt-timeout`, which Node applies before
 * any code here runs).
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {number | null} the applied timeout, or null when the runtime has no
 *   family autoselection support and nothing was changed
 */
export function tuneConnectAttemptTimeout(env = process.env) {
  if (typeof net.setDefaultAutoSelectFamilyAttemptTimeout !== "function") {
    return null;
  }
  const desired = parseTimeout(env[CONNECT_ATTEMPT_TIMEOUT_ENV]) ?? DEFAULT_CONNECT_ATTEMPT_TIMEOUT_MS;
  const current = typeof net.getDefaultAutoSelectFamilyAttemptTimeout === "function"
    ? net.getDefaultAutoSelectFamilyAttemptTimeout()
    : 0;
  const applied = Math.max(desired, current);
  if (applied !== current) {
    net.setDefaultAutoSelectFamilyAttemptTimeout(applied);
  }
  return applied;
}

tuneConnectAttemptTimeout();
