/**
 * The one shared glyph set for CLI output. `unicode` suits terminals that
 * render Unicode marks; `ascii` is the safe fallback for everything else.
 * style.mjs picks a variant per process from capability signals; nothing
 * else may hardcode a glyph.
 */
export const GLYPHS = Object.freeze({
  unicode: Object.freeze({
    ok: "✓",
    fail: "✗",
    warn: "!",
    bullet: "•",
    pointer: "❯",
    cursor: "▏",
    arrowUp: "↑",
    arrowDown: "↓",
    ellipsis: "…",
  }),
  ascii: Object.freeze({
    ok: "ok",
    fail: "x",
    warn: "!",
    bullet: "*",
    pointer: ">",
    cursor: "|",
    arrowUp: "^",
    arrowDown: "v",
    ellipsis: "...",
  }),
});