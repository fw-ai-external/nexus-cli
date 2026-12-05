import { shellQuote } from "./path.mjs";

/**
 * Join command values into one shell command line.
 *
 * POSIX (platform !== "win32"): each value goes through shellQuote from
 * ./path.mjs and values are joined with a single space.
 *
 * win32: every value is always wrapped in double quotes. An embedded `"`
 * becomes "" for shell "cmd" and a backtick-escaped quote for
 * "powershell". Any other shell value is treated as cmd.
 *
 * win32 + "cmd" refuses values containing "%": cmd expands percent
 * variables even inside double quotes, so such values cannot be quoted
 * safely.
 *
 * @param {string[]} values
 * @param {{ platform: string, shell: string }} options
 * @returns {string}
 */
export function quoteCommand(values, options) {
  const { platform, shell } = options ?? {};
  if (platform !== "win32") {
    return values.map((value) => shellQuote(value)).join(" ");
  }
  return values.map((value) => quoteForWin32(value, shell)).join(" ");
}

/**
 * @param {string} value
 * @param {string} shell "powershell" for PowerShell quoting; anything
 *   else (including "cmd" and unknown shells) uses cmd quoting.
 */
function quoteForWin32(value, shell) {
  if (shell === "powershell") {
    return `"${value.replace(/"/g, '`"')}"`;
  }
  if (value.includes("%")) {
    throw new Error(
      `cmd expands percent variables; value ${JSON.stringify(value)} contains "%" and cannot be quoted safely for cmd`,
    );
  }
  return `"${value.replace(/"/g, '""')}"`;
}
