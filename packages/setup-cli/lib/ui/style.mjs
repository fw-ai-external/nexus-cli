import { execFileSync } from "node:child_process";
import process from "node:process";

import { colorsEnabled } from "./color.mjs";
import { GLYPHS } from "./glyphs.mjs";
import { ANSI } from "./palette.mjs";

let enabled = colorsEnabled();

/** Whether styling is currently active (test hook + help coloring). */
export function isStyleEnabled() {
  return enabled;
}

/** Test hook: force styling on/off regardless of the ambient terminal. */
export function _setColorEnabled(value) {
  enabled = Boolean(value);
}

function wrap(open, close) {
  return (text) => (enabled ? `${open}${text}${close}` : String(text));
}

export const bold = wrap(ANSI.bold, "[22m");
export const dim = wrap(ANSI.dimFaint, "[22m");
export const muted = wrap(ANSI.muted, "[39m");
export const red = wrap(ANSI.red, "[39m");
export const yellow = wrap(ANSI.yellow, "[39m");

function styled(open, text, stream) {
  const useColor = stream === undefined
    ? enabled
    : colorsEnabled(stream);
  return useColor ? `${open}${text}[39m` : String(text);
}

/**
 * Accent: only what the user can type or open (commands, URLs, choices).
 */
export function accent(text, stream = undefined) {
  return styled(ANSI.accent, text, stream);
}

/**
 * Primary: `✓` and the one key message per output.
 */
export function primary(text, stream = undefined) {
  return styled(ANSI.primary, text, stream);
}

/**
 * Glyph capability detection. Picks the Unicode set when the terminal can
 * render it, ordered by signal strength; ASCII is the universal fallback.
 * Signals, in order: WT_SESSION (Windows Terminal), TERM_PROGRAM=vscode,
 * ConEmuANSI=ON, then a 1000 ms PowerShell probe of the console code page
 * (65001 = UTF-8). The probe runs at most once per process and is cached.
 */
const PROBE_TIMEOUT_MS = 1000;
const UTF8_CODE_PAGE = 65001;

let probeResult = null; // cached per process: null = not probed yet

/**
 * Run PowerShell once to read `[Console]::OutputEncoding.CodePage`. Any
 * failure (missing shell, timeout, odd output) counts as "not UTF-8".
 * @param {number} [timeoutMs]
 * @returns {boolean} true when the code page is 65001
 */
function probeUtf8CodePage(timeoutMs = PROBE_TIMEOUT_MS) {
  try {
    const out = execFileSync(
      process.platform === "win32" ? "powershell.exe" : "pwsh",
      ["-NoProfile", "-NonInteractive", "-Command", "[Console]::OutputEncoding.CodePage"],
      { timeout: timeoutMs, windowsHide: true, encoding: "utf8" },
    );
    const codePage = Number.parseInt(String(out).trim(), 10);
    return codePage === UTF8_CODE_PAGE;
  } catch {
    return false;
  }
}

/** Test seam: replace the probe so tests never spawn a real shell. `undefined` restores the real probe. */
let probeImpl = probeUtf8CodePage;
export function _setProbeImpl(fn) {
  probeImpl = fn ?? probeUtf8CodePage;
}

/** Test seam: clear the cached probe result. */
export function _resetProbeCache() {
  probeResult = null;
}

/**
 * Capability signals in priority order. First match wins; the probe only
 * runs when no env signal matched, and its result is cached per process.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {"unicode" | "ascii"}
 */
export function glyphCapability(env = process.env) {
  if (env.WT_SESSION) return "unicode";
  if (env.TERM_PROGRAM === "vscode") return "unicode";
  if (env.ConEmuANSI === "ON") return "unicode";
  if (probeResult === null) {
    probeResult = Boolean(probeImpl(PROBE_TIMEOUT_MS));
  }
  return probeResult ? "unicode" : "ascii";
}

/** @param {NodeJS.ProcessEnv} [env] */
export function glyphsFor(env = process.env) {
  return glyphCapability(env) === "unicode" ? GLYPHS.unicode : GLYPHS.ascii;
}

let symbols = glyphsFor();

/** Test seam: swap the active glyph set; live for every importer. */
export function _setGlyphs(set) {
  symbols = set;
}

export { symbols };

export function ok(message) {
  return `${primary(symbols.ok)} ${message}`;
}

export function fail(message) {
  return `${red(symbols.fail)} ${message}`;
}

export function warn(message) {
  return `${yellow(symbols.warn)} ${message}`;
}

export function yesNo(value) {
  return value ? "yes" : red("no");
}

/** Primary "✓" success glyph (login/status). */
export function check(stream = process.stdout) {
  return (enabled || colorsEnabled(stream)) ? `${ANSI.primary}${symbols.ok}[39m` : symbols.ok;
}

/**
 * Paint raw ANSI when color is enabled on `stream`.
 * @param {string} openSeq
 * @param {string} text
 * @param {{ isTTY?: boolean }} [stream]
 */
export function paint(openSeq, text, stream = process.stdout) {
  return colorsEnabled(stream) ? `${openSeq}${text}${ANSI.reset}` : text;
}
