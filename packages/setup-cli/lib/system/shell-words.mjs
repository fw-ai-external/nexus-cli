/**
 * Split an apiKeyHelper command string into the words a POSIX shell reads,
 * for the quoting Nexus writes (see claude/key-helper.mjs): bare words,
 * '…' (with the '\'' escape) and "…" without escapes inside.
 *
 * Pure leaf: no imports.
 */

/** Characters a shell (or cmd.exe) acts on outside quotes. */
const UNQUOTED_SPECIAL = /[|&;<>()$`*?[\]{}~#!%^\r\n]/u;

/**
 * The words of `text`, or null when a quote isn't closed or the shell would
 * do more than split words: an unquoted operator or expansion (`|`, `;`,
 * `&`, `>`, `$`, a glob…) or `$`/backtick inside "…". Nexus never writes
 * those, so a helper that has one is the user's (a pipeline or wrapper).
 * @param {string} text
 * @returns {string[] | null}
 */
export function shellWords(text) {
  const words = [];
  let word = null;
  for (let i = 0; i < text.length;) {
    const c = text[i];
    if (c === " " || c === "\t") {
      if (word !== null) words.push(word);
      word = null;
      i += 1;
      continue;
    }
    word ??= "";
    if (c === "'" || c === "\"") {
      const close = text.indexOf(c, i + 1);
      if (close === -1) return null;
      const inside = text.slice(i + 1, close);
      if (c === "\"" && /[$`]/u.test(inside)) return null;
      word += inside;
      i = close + 1;
    } else if (c === "\\" && i + 1 < text.length) {
      word += text[i + 1];
      i += 2;
    } else {
      if (UNQUOTED_SPECIAL.test(c)) return null;
      word += c;
      i += 1;
    }
  }
  if (word !== null) words.push(word);
  return words;
}

/**
 * A bare word cmd.exe passes through untouched: no operator, and none of
 * the characters it splits a command name at (`=`, `,`, `;`) or reads as a
 * switch (`/`), nor a leading `@`.
 */
export const WINDOWS_BARE_WORD = /^[A-Za-z0-9_.:-]+$/u;

/**
 * The words of a Windows apiKeyHelper's command, as cmd.exe reads it, or
 * null unless every word is one Nexus writes: a bare safe word, or a "…"
 * string with no quote, no % or ! (cmd.exe expands those) and no doubled or
 * trailing backslash. cmd.exe treats ' and \ as ordinary characters and ^
 * as an escape, so a word holding any of them unquoted is not Nexus's; a
 * single quote inside "…" is. A quoted word must end at a space or the
 * end: cmd.exe joins it with whatever follows.
 * @param {string} text
 * @returns {string[] | null}
 */
export function windowsHelperWords(text) {
  const words = [];
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === " " || c === "\t") {
      i += 1;
      continue;
    }
    if (c === '"') {
      const close = text.indexOf('"', i + 1);
      if (close === -1) return null;
      const inside = text.slice(i + 1, close);
      if (/[%!\r\n]/u.test(inside) || inside.includes("\\\\") || inside.endsWith("\\")) return null;
      words.push(inside);
      i = close + 1;
      // cmd.exe and the C runtime join a quoted part with what follows.
      if (i < text.length && text[i] !== " " && text[i] !== "\t") return null;
      continue;
    }
    let end = i;
    while (end < text.length && text[end] !== " " && text[end] !== "\t") end += 1;
    const word = text.slice(i, end);
    if (!WINDOWS_BARE_WORD.test(word)) return null;
    words.push(word);
    i = end;
  }
  return words;
}
