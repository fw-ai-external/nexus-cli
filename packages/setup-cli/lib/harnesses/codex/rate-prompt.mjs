/**
 * Pure prompt-matching helpers shared by `bin/codex-rate-hook.mjs` and
 * `lib/harnesses/codex/rate-hook.mjs`. Zero disk or network I/O.
 */

export const PROMPT_RATE_RE = /^(\s*)([/$]rate)(?:\s([\s\S]*))?$/i;

export const DOLLAR_OPERATOR_RE =
  /^\s*(?:[=<>!+*/%&|^?]|::|[~.:]=|\.(?:\s|["'`$\w(])|(?:in|instanceof)(?![\w-])|-(?![A-Za-z_-])|--(?:(?![\w-])|(?:in|instanceof)(?![\w-])))/;

export function deriveRateCommandName(leadingWs, prefix) {
  return prefix.startsWith("$") || leadingWs.length > 0 ? "$rate" : "/rate";
}

export function matchCodexRatePrompt(prompt) {
  if (typeof prompt !== "string") return null;
  const match = PROMPT_RATE_RE.exec(prompt);
  if (!match) return null;
  const [, leadingWs, prefix, rest = ""] = match;
  if (prefix.startsWith("$") && DOLLAR_OPERATOR_RE.test(rest)) {
    return null;
  }
  return {
    commandName: deriveRateCommandName(leadingWs, prefix),
    rest,
  };
}
