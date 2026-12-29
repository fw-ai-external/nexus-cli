const MAX_DEPTH = 512;

function isWhitespace(ch) {
  return ch === " " || ch === "\t" || ch === "\r" || ch === "\n";
}

function isDigit(ch) {
  return ch >= "0" && ch <= "9";
}

/**
 * Replace string values at exact JSON paths inside JSONC text without
 * disturbing surrounding comments, whitespace, trailing commas, or key order.
 * Returns null if the input cannot be scanned or any target path is not a
 * string literal.
 *
 * @param {string} raw
 * @param {Array<{ path: (string | number)[], value: string }>} replacements
 * @returns {string | null}
 */
export function patchJsoncStringValues(raw, replacements) {
  if (typeof raw !== "string" || !Array.isArray(replacements)) return null;
  if (replacements.length === 0) return raw;

  const len = raw.length;
  let pos = raw.charCodeAt(0) === 0xFEFF ? 1 : 0;
  const spans = new Array(replacements.length).fill(null);

  function skipTrivia() {
    while (pos < len) {
      const ch = raw[pos];
      if (isWhitespace(ch)) {
        pos += 1;
        continue;
      }
      if (ch === "/" && pos + 1 < len) {
        const next = raw[pos + 1];
        if (next === "/") {
          pos += 2;
          while (pos < len && raw[pos] !== "\n") pos += 1;
          continue;
        }
        if (next === "*") {
          const close = raw.indexOf("*/", pos + 2);
          if (close === -1) return false;
          pos = close + 2;
          continue;
        }
      }
      break;
    }
    return true;
  }

  function readStringSpan() {
    if (raw[pos] !== "\"") return null;
    const start = pos;
    pos += 1;
    while (pos < len) {
      const ch = raw[pos];
      if (ch === "\"") {
        pos += 1;
        return { start, end: pos };
      }
      if (ch === "\\") {
        if (pos + 1 >= len) return null;
        pos += 2;
        continue;
      }
      if (ch.charCodeAt(0) < 0x20) return null;
      pos += 1;
    }
    return null;
  }

  function readNumber() {
    if (raw[pos] === "-") pos += 1;
    if (pos >= len) return false;
    if (raw[pos] === "0") {
      pos += 1;
    } else if (raw[pos] >= "1" && raw[pos] <= "9") {
      pos += 1;
      while (pos < len && isDigit(raw[pos])) pos += 1;
    } else {
      return false;
    }
    if (pos < len && raw[pos] === ".") {
      pos += 1;
      if (pos >= len || !isDigit(raw[pos])) return false;
      while (pos < len && isDigit(raw[pos])) pos += 1;
    }
    if (pos < len && (raw[pos] === "e" || raw[pos] === "E")) {
      pos += 1;
      if (pos < len && (raw[pos] === "+" || raw[pos] === "-")) pos += 1;
      if (pos >= len || !isDigit(raw[pos])) return false;
      while (pos < len && isDigit(raw[pos])) pos += 1;
    }
    return true;
  }

  function readKeyword(word) {
    if (!raw.startsWith(word, pos)) return false;
    pos += word.length;
    return true;
  }

  function parseValue(active, depth) {
    if (depth > MAX_DEPTH || !skipTrivia() || pos >= len) return false;
    const ch = raw[pos];

    if (ch === "\"") {
      const span = readStringSpan();
      if (!span) return false;
      let decoded = false;
      for (const idx of active) {
        if (replacements[idx].path.length === depth) {
          if (!decoded) {
            try {
              if (typeof JSON.parse(raw.slice(span.start, span.end)) !== "string") return false;
            } catch {
              return false;
            }
            decoded = true;
          }
          spans[idx] = span;
        }
      }
      return true;
    }

    if (ch === "{") {
      pos += 1;
      if (!skipTrivia()) return false;
      if (pos < len && raw[pos] === "}") {
        pos += 1;
        return true;
      }
      while (pos < len) {
        if (!skipTrivia()) return false;
        const keySpan = readStringSpan();
        if (!keySpan) return false;
        let key;
        try {
          key = JSON.parse(raw.slice(keySpan.start, keySpan.end));
        } catch {
          return false;
        }
        if (!skipTrivia() || raw[pos] !== ":") return false;
        pos += 1;
        const nextActive = [];
        for (const idx of active) {
          const targetPath = replacements[idx].path;
          if (targetPath.length > depth && targetPath[depth] === key) {
            // Later duplicate keys win in JSON.parse, so clear prior spans under this key.
            spans[idx] = null;
            nextActive.push(idx);
          }
        }
        if (!parseValue(nextActive, depth + 1)) return false;
        if (!skipTrivia()) return false;
        if (raw[pos] === ",") {
          pos += 1;
          if (!skipTrivia()) return false;
          if (pos < len && raw[pos] === "}") {
            pos += 1;
            return true;
          }
          continue;
        }
        if (raw[pos] === "}") {
          pos += 1;
          return true;
        }
        return false;
      }
      return false;
    }

    if (ch === "[") {
      pos += 1;
      if (!skipTrivia()) return false;
      if (pos < len && raw[pos] === "]") {
        pos += 1;
        return true;
      }
      let index = 0;
      while (pos < len) {
        const nextActive = [];
        for (const idx of active) {
          const targetPath = replacements[idx].path;
          if (targetPath.length > depth && targetPath[depth] === index) {
            nextActive.push(idx);
          }
        }
        if (!parseValue(nextActive, depth + 1)) return false;
        index += 1;
        if (!skipTrivia()) return false;
        if (raw[pos] === ",") {
          pos += 1;
          if (!skipTrivia()) return false;
          if (pos < len && raw[pos] === "]") {
            pos += 1;
            return true;
          }
          continue;
        }
        if (raw[pos] === "]") {
          pos += 1;
          return true;
        }
        return false;
      }
      return false;
    }

    if (ch === "t") return readKeyword("true");
    if (ch === "f") return readKeyword("false");
    if (ch === "n") return readKeyword("null");
    if (ch === "-" || isDigit(ch)) return readNumber();
    return false;
  }

  const all = replacements.map((_, index) => index);
  if (!parseValue(all, 0) || !skipTrivia() || pos !== len) return null;
  if (spans.some((span) => !span)) return null;

  const edits = spans
    .map((span, index) => ({ start: span.start, end: span.end, value: replacements[index].value }))
    .sort((a, b) => b.start - a.start);
  for (let i = 1; i < edits.length; i += 1) {
    if (edits[i].end > edits[i - 1].start) return null;
  }

  let out = raw;
  for (const edit of edits) {
    out = `${out.slice(0, edit.start)}${JSON.stringify(edit.value)}${out.slice(edit.end)}`;
  }
  return out;
}
