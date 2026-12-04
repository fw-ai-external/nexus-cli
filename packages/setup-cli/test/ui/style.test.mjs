import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, it } from "node:test";

import { GLYPHS } from "../../lib/ui/glyphs.mjs";
import {
  _resetProbeCache,
  _setGlyphs,
  _setProbeImpl,
  glyphCapability,
  glyphsFor,
  symbols,
} from "../../lib/ui/style.mjs";
import { promptCheckbox, promptSearch, promptSelect } from "../../lib/ui/prompt.mjs";
import { withSpinner } from "../../lib/ui/spinner.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STATUSLINE_SCRIPT = path.join(__dirname, "../../bin/claude-statusline.mjs");
const STATUSLINE_MODULE = path.join(__dirname, "../../lib/harnesses/claude/statusline.mjs");

const GLYPH_KEYS = [
  "ok", "fail", "warn", "bullet", "pointer", "cursor", "arrowUp", "arrowDown", "ellipsis",
];

/** Strip every CSI sequence (SGR, clear-line, cursor moves) for text snapshots. */
function plain(text) {
  return text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
}

const INITIAL_SYMBOLS = symbols;

afterEach(() => {
  _setProbeImpl(undefined);
  _resetProbeCache();
  _setGlyphs(INITIAL_SYMBOLS);
});

describe("glyph sets", () => {
  it("exports one frozen object with unicode and ascii variants", () => {
    assert.ok(Object.isFrozen(GLYPHS));
    for (const variant of [GLYPHS.unicode, GLYPHS.ascii]) {
      assert.ok(Object.isFrozen(variant));
      for (const key of GLYPH_KEYS) {
        assert.equal(typeof variant[key], "string", `${key} missing`);
        assert.ok(variant[key].length > 0, `${key} empty`);
      }
    }
    assert.notDeepStrictEqual(GLYPHS.unicode, GLYPHS.ascii);
  });

  it("pins the unicode glyphs", () => {
    assert.deepEqual(GLYPHS.unicode, {
      ok: "✓",
      fail: "✗",
      warn: "!",
      bullet: "•",
      pointer: "❯",
      cursor: "▏",
      arrowUp: "↑",
      arrowDown: "↓",
      ellipsis: "…",
    });
  });

  it("pins the ascii fallback glyphs", () => {
    assert.deepEqual(GLYPHS.ascii, {
      ok: "ok",
      fail: "x",
      warn: "!",
      bullet: "*",
      pointer: ">",
      cursor: "|",
      arrowUp: "^",
      arrowDown: "v",
      ellipsis: "...",
    });
  });
});

describe("capability signals, in order", () => {
  function stubProbe(result) {
    const calls = [];
    _setProbeImpl((timeoutMs) => {
      calls.push(timeoutMs);
      if (result instanceof Error) throw result;
      return result;
    });
    _resetProbeCache();
    return calls;
  }

  it("WT_SESSION wins over TERM_PROGRAM, ConEmuANSI, and the probe", () => {
    const calls = stubProbe(true);
    assert.equal(glyphCapability({
      WT_SESSION: "session-id",
      TERM_PROGRAM: "vscode",
      ConEmuANSI: "ON",
    }), "unicode");
    assert.deepEqual(calls, [], "probe must not run when WT_SESSION matches");
  });

  it("TERM_PROGRAM=vscode wins over ConEmuANSI and the probe", () => {
    const calls = stubProbe(true);
    assert.equal(glyphCapability({ TERM_PROGRAM: "vscode", ConEmuANSI: "ON" }), "unicode");
    assert.deepEqual(calls, [], "probe must not run when TERM_PROGRAM matches");
    assert.equal(glyphCapability({ TERM_PROGRAM: "iTerm.app" }), "unicode");
    assert.equal(calls.length, 1, "other TERM_PROGRAM values fall through to the probe");
  });

  it("ConEmuANSI=ON wins over the probe", () => {
    const calls = stubProbe(true);
    assert.equal(glyphCapability({ ConEmuANSI: "ON" }), "unicode");
    assert.deepEqual(calls, [], "probe must not run when ConEmuANSI matches");
    assert.equal(glyphCapability({ ConEmuANSI: "OFF" }), "unicode");
    assert.equal(calls.length, 1, "other ConEmuANSI values fall through to the probe");
  });

  it("the code-page probe decides when no env signal matches", () => {
    const calls = stubProbe(true);
    assert.equal(glyphCapability({}), "unicode");
    assert.deepEqual(calls, [1000]);
  });

  it("no signal and a negative probe fall back to ASCII", () => {
    const calls = stubProbe(false);
    assert.equal(glyphCapability({}), "ascii");
    assert.equal(glyphCapability({ TERM_PROGRAM: "iTerm.app", ConEmuANSI: "OFF", WT_SESSION: undefined }), "ascii");
    assert.equal(calls.length, 1);
  });

  it("glyphsFor maps the capability onto the frozen variants", () => {
    stubProbe(true);
    assert.equal(glyphsFor({}), GLYPHS.unicode);
    _resetProbeCache();
    _setProbeImpl(() => false);
    assert.equal(glyphsFor({}), GLYPHS.ascii);
  });
});

describe("PowerShell probe", () => {
  it("probes once per process with a 1000 ms timeout", () => {
    const calls = [];
    _setProbeImpl((timeoutMs) => {
      calls.push(timeoutMs);
      return true;
    });
    _resetProbeCache();
    assert.equal(glyphCapability({}), "unicode");
    assert.equal(glyphCapability({}), "unicode");
    assert.deepEqual(calls, [1000], "one probe call, 1000 ms timeout");
  });

  it("caches a negative result too", () => {
    const calls = [];
    _setProbeImpl((timeoutMs) => {
      calls.push(timeoutMs);
      return false;
    });
    _resetProbeCache();
    assert.equal(glyphCapability({}), "ascii");
    assert.equal(glyphCapability({}), "ascii");
    assert.equal(calls.length, 1, "the probe runs at most once per process");
  });
});

class FakeInput extends EventEmitter {
  isTTY = true;
  setRawMode() { return this; }
  resume() { return this; }
  pause() { return this; }
  setEncoding() { return this; }
}

class FakeOutput extends EventEmitter {
  isTTY = true;
  columns = 100;
  chunks = [];
  write(chunk) {
    this.chunks.push(chunk);
    return true;
  }
  text() {
    return this.chunks.join("");
  }
}

/** Run a prompt and feed it key sequences once it has rendered. */
function drive(promptPromiseFactory, keys) {
  const input = new FakeInput();
  const output = new FakeOutput();
  const result = promptPromiseFactory({ input, output });
  setImmediate(() => {
    for (const key of keys) {
      input.emit("data", key);
    }
  });
  return result.then((value) => ({ value, output }));
}

const ENTER = "\r";
const ESC = "\x1b";
const choices = [
  { name: "first", value: "one" },
  { name: "second", value: "two" },
  { name: "third", value: "three" },
];

describe("prompt glyphs come from the shared set", () => {
  it("select prompt uses the active set's pointer, arrows, and summary mark", async () => {
    _setGlyphs(GLYPHS.unicode);
    const { value, output } = await drive(
      (streams) => promptSelect({ message: "Pick", choices, ...streams }),
      ["\x1b[B", ENTER],
    );
    assert.equal(value, "two");
    const text = plain(output.text());
    assert.ok(text.includes(`${GLYPHS.unicode.pointer} first`), "pointer marks the row");
    assert.ok(
      text.includes(`${GLYPHS.unicode.arrowUp}/${GLYPHS.unicode.arrowDown} move · 1-9 select · Enter confirm · Esc cancel`),
      "hint uses the shared arrows",
    );
    assert.ok(text.includes(`${GLYPHS.unicode.ok} Pick second`), "summary uses the shared ok mark");
  });

  it("swapping the set swaps every prompt glyph (ASCII has no Unicode marks)", async () => {
    _setGlyphs(GLYPHS.ascii);
    const { output } = await drive(
      (streams) => promptSelect({ message: "Pick", choices, ...streams }),
      [ENTER],
    );
    const text = plain(output.text());
    assert.ok(text.includes("> first"), "ascii pointer");
    assert.ok(
      text.includes(`${GLYPHS.ascii.arrowUp}/${GLYPHS.ascii.arrowDown} move · 1-9 select · Enter confirm · Esc cancel`),
      "ascii arrows in the hint",
    );
    assert.ok(text.includes("ok Pick first"), "ascii ok mark in the summary");
    assert.ok(!text.includes("❯") && !text.includes("↑") && !text.includes("✓"), "no hardcoded Unicode marks");
  });

  it("select prompt shows the shared arrows on overflow rows", async () => {
    _setGlyphs(GLYPHS.unicode);
    const bottom = await drive(
      (streams) => promptSelect({ message: "Pick", choices, pageSize: 2, ...streams }),
      ["\x1b[B", ENTER],
    );
    assert.ok(plain(bottom.output.text()).includes(`  ${GLYPHS.unicode.arrowDown} 1 more`));
    const top = await drive(
      (streams) => promptSelect({ message: "Pick", choices, pageSize: 2, ...streams }),
      ["\x1b[B", "\x1b[B", ENTER],
    );
    assert.ok(plain(top.output.text()).includes(`  ${GLYPHS.unicode.arrowUp} 1 more`));
  });

  it("checkbox prompt uses the shared ok mark and pointer", async () => {
    _setGlyphs(GLYPHS.unicode);
    const { output } = await drive(
      (streams) => promptCheckbox({
        message: "Which",
        choices: [
          { name: "alpha", value: "a" },
          { name: "beta", value: "b", checked: true },
        ],
        ...streams,
      }),
      [ESC],
    );
    const text = plain(output.text());
    assert.ok(text.includes("[✓] beta"), "checked box uses the shared ok mark");
    assert.ok(text.includes(`${GLYPHS.unicode.pointer} [ ] alpha`), "active row uses the shared pointer");
  });

  it("search prompt renders the shared cursor and filter hint", async () => {
    _setGlyphs(GLYPHS.unicode);
    const items = [{ shortId: "glm-5p1", displayName: "GLM 5.1" }];
    const { output } = await drive(
      (streams) => promptSearch({
        message: "Model",
        items,
        filter: (all, term) => all.filter((entry) => entry.shortId.includes(term)),
        toChoice: (entry) => ({ name: entry.shortId, short: entry.shortId }),
        ...streams,
      }),
      [ESC],
    );
    const text = plain(output.text());
    assert.ok(text.includes(GLYPHS.unicode.cursor), "cursor glyph is shared");
    assert.ok(
      text.includes(`Type to filter · ${GLYPHS.unicode.arrowUp}/${GLYPHS.unicode.arrowDown} move · Enter select · Esc cancel`),
      "filter hint uses the shared arrows",
    );
  });

  it("still refuses a non-TTY input stream", async () => {
    await assert.rejects(
      promptSelect({
        message: "Pick",
        choices,
        input: { isTTY: false },
        output: new FakeOutput(),
      }),
      /Interactive prompt requires a TTY/,
    );
  });
});

describe("statusline, spinner, and prompt snapshots unchanged", () => {
  it("statusline renders the same line with color off, and never consumes the glyph slice", () => {
    for (const file of [STATUSLINE_SCRIPT, STATUSLINE_MODULE]) {
      const source = readFileSync(file, "utf8");
      assert.ok(
        !/from "[^"]*(?:glyphs|style|ui)\.mjs"/.test(source),
        `${path.basename(file)} must not import the glyph slice`,
      );
    }
    const result = spawnSync(process.execPath, [STATUSLINE_SCRIPT], {
      input: "{}",
      encoding: "utf8",
      env: { ...process.env, NO_COLOR: "1" },
      timeout: 30_000,
    });
    assert.equal(result.status, 0);
    assert.equal(result.stdout, "unknown model\n");
  });

  it("spinner keeps its platform frames and single-frame fast path", async () => {
    const stream = new EventEmitter();
    stream.isTTY = true;
    stream.chunks = [];
    stream.write = (chunk) => {
      stream.chunks.push(String(chunk));
      return true;
    };
    const saved = {
      FORCE_COLOR: process.env.FORCE_COLOR,
      NO_COLOR: process.env.NO_COLOR,
      TERM: process.env.TERM,
    };
    delete process.env.FORCE_COLOR;
    delete process.env.NO_COLOR;
    delete process.env.TERM;
    try {
      const value = await withSpinner("loading", async () => 42, { stream });
      assert.equal(value, 42);
    } finally {
      for (const [key, val] of Object.entries(saved)) {
        if (val !== undefined) process.env[key] = val;
      }
    }
    const frames = process.platform === "win32"
      ? ["-", "\\", "|", "/"]
      : ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
    assert.equal(plain(stream.chunks.join("")), `\r${frames[0]} loading\r`);
  });
});