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
