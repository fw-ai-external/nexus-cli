/**
 * The header, turn rows, footer rows, the agents pane, and the footer's
 * right-align anchor all derive from `TOKEN_COLUMNS`, so a width is defined in
 * one place.
 */

import { formatUsageCost, roundCachePct, usageCacheHitRatio } from "./format.mjs";

export const money = (v, w = COST_COL) => formatUsageCost(v).padStart(w);

export function tok(n) {
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

/** Returns unpadded text; the column table owns alignment. */
export function cachePct(t) {
  const ratio = usageCacheHitRatio({
    input: t.input,
    cacheRead: t.cacheRead,
    cacheWrite: t.cacheWrite,
  });
  if (ratio == null) return "—";
  return `${roundCachePct(ratio)}%`;
}

/** Widest string `tok()` can produce, e.g. "235.8M". */
const TOK_WIDTH = 6;

/**
 * Headings are short because every column here is one the prompt text does
 * not get: `uncached` / `cached` are Fireworks' billing pair, and `write` is
 * Anthropic's cache-creation bucket.
 */
export const TOKEN_COLUMNS = [
  { head: "uncached", data: TOK_WIDTH, read: (t) => tok(t.input) },
  { head: "cached", data: TOK_WIDTH, read: (t) => tok(t.cacheRead) },
  { head: "write", data: TOK_WIDTH, read: (t) => tok(t.cacheWrite) },
  // "100%" is 4; the em-dash placeholder is 1.
  { head: "cache%", data: 4, read: (t) => cachePct(t) },
  { head: "out", data: TOK_WIDTH, read: (t) => tok(t.output) },
].map((c) => ({ ...c, width: Math.max(c.head.length, c.data) }));

export const TOKEN_COLUMNS_WIDTH = TOKEN_COLUMNS.reduce((n, c) => n + c.width, 0)
  + (TOKEN_COLUMNS.length - 1);

/**
 * 12 fits full Fireworks and OpenAI badges ("GLM5.3Fast",
 * "GPT-6.2Sol", "nexus/auto") as well as Claude's ("Opus4.6"). Keep equal to
 * `BADGE_MAX` in meter-model.mjs, which can't import from this module.
 */
export const MODEL_COL = 12;

/** Holds full priced labels ("GLM 5.3 Fast (Latest)"), so wider than `MODEL_COL`. */
export const FOOTER_MODEL_COL = 22;

/** Wide enough for "$1234.5678". */
export const COST_COL = 10;

const TURN_NO_WIDTH = 2;

/** One trailing space rather than two, to leave the prompt text a column. */
export const TURN_NO_PREFIX = `    ${"#".padStart(TURN_NO_WIDTH)} `;

export const SHARE_COL = 5;

const FOOTER_LABEL_INDENT = 4;

export const FOOTER_LABEL_BLOCK = FOOTER_LABEL_INDENT + FOOTER_MODEL_COL;

export const BAR_MAX = 22;

export const tokenHeadings = () => TOKEN_COLUMNS
  .map((c) => c.head.padStart(c.width))
  .join(" ");

export const tokenCells = (t) => TOKEN_COLUMNS
  .map((c) => c.read(t).padStart(c.width))
  .join(" ");
