import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { promptCheckbox, promptSearch, promptSelect, splitKeys, createKeyParser, preflightLongPath } from "../../lib/ui/prompt.mjs";
import { promptYesNo } from "../../lib/auth/login/prompts.mjs";

const UP = "\x1b[A";
const DOWN = "\x1b[B";
const ENTER = "\r";
const ESC = "\x1b";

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
  // Feed keys on the next tick so the prompt's data listener is attached.
  setImmediate(() => {
    for (const key of keys) {
      input.emit("data", key);
    }
  });
  return result.then((value) => ({ value, output }));
}

describe("splitKeys", () => {
  it("splits CSI sequences from plain chars", () => {
    assert.deepEqual([...splitKeys(`ab${UP}c`)], ["a", "b", UP, "c"]);
    assert.deepEqual([...splitKeys(ESC)], [ESC]);
  });
});

describe("createKeyParser", () => {
  it("reassembles arrow keys split across stdin chunks", () => {
    const parser = createKeyParser();
    assert.deepEqual(parser.push("\x1b"), []);
    assert.deepEqual(parser.push("[A"), [UP]);
  });
});

describe("promptSelect", () => {
  const choices = [
    { name: "first", value: "one" },
    { name: "second", value: "two" },
    { name: "third", value: "three" },
  ];

  it("returns the highlighted value on Enter", async () => {
    const { value } = await drive(
      (streams) => promptSelect({ message: "Pick", choices, ...streams }),
      [DOWN, ENTER],
    );
    assert.equal(value, "two");
  });

  it("starts from an explicit initial index", async () => {
    const { value } = await drive(
      (streams) => promptSelect({
        message: "Pick",
        choices,
        initialIndex: 2,
        ...streams,
      }),
      [ENTER],
    );
    assert.equal(value, "three");
  });

  it("wraps around the top", async () => {
    const { value } = await drive(
      (streams) => promptSelect({ message: "Pick", choices, ...streams }),
      [UP, ENTER],
    );
    assert.equal(value, "three");
  });

  it("returns null on Esc", async () => {
    const { value } = await drive(
      (streams) => promptSelect({ message: "Pick", choices, ...streams }),
      [ESC],
    );
    assert.equal(value, null);
  });

  it("selects by number key", async () => {
    const { value } = await drive(
      (streams) => promptSelect({ message: "Pick", choices, ...streams }),
      ["2"],
    );
    assert.equal(value, "two");
  });

  it("handles arrow keys split across chunks", async () => {
    const { value } = await drive(
      (streams) => promptSelect({ message: "Pick", choices, ...streams }),
      ["\x1b", "[B", ENTER],
    );
    assert.equal(value, "two");
  });

  it("prints a summary line with the answer", async () => {
    const { output } = await drive(
      (streams) => promptSelect({ message: "Pick", choices, ...streams }),
      [ENTER],
    );
    assert.ok(output.text().includes("Pick"));
    assert.ok(output.text().includes("first"));
  });

  it("can suppress the completion summary for nested flows", async () => {
    const { output } = await drive(
      (streams) => promptSelect({
        message: "Pick",
        choices,
        summary: false,
        ...streams,
      }),
      [ENTER],
    );
    assert.ok(!output.text().includes("Pick first"));
  });
});

describe("promptCheckbox", () => {
  const choices = [
    { name: "alpha", value: "a" },
    { name: "beta", value: "b", checked: true },
    { name: "gamma", value: "c" },
  ];

  it("respects defaults and toggles with space", async () => {
    const { value } = await drive(
      (streams) => promptCheckbox({ message: "Which", choices, ...streams }),
      [" ", ENTER], // toggle alpha on (beta already checked)
    );
    assert.deepEqual(value, ["a", "b"]);
  });

  it("re-asks when validate rejects, then accepts", async () => {
    const { value } = await drive(
      (streams) => promptCheckbox({
        message: "Which",
        choices: [{ name: "alpha", value: "a" }],
        validate: (picked) => (picked.length > 0 ? true : "pick one"),
        ...streams,
      }),
      [ENTER, " ", ENTER], // first Enter rejected (empty), then toggle + Enter
    );
    assert.deepEqual(value, ["a"]);
  });

  it("returns null on Esc", async () => {
    const { value } = await drive(
      (streams) => promptCheckbox({ message: "Which", choices, ...streams }),
      [ESC],
    );
    assert.equal(value, null);
  });
});

describe("promptSearch", () => {
  const items = [
    { shortId: "glm-5p1", displayName: "GLM 5.1" },
    { shortId: "deepseek-v4", displayName: "DeepSeek v4" },
    { shortId: "kimi-k3", displayName: "Kimi K3" },
  ];
  const filter = (all, term) => all.filter((entry) => entry.shortId.includes(term));
  const toChoice = (entry) => ({ name: entry.shortId, short: entry.shortId });

  it("narrows with typed characters and picks on Enter", async () => {
    const { value } = await drive(
      (streams) => promptSearch({ message: "Model", items, filter, toChoice, ...streams }),
      ["k", "i", "m", ENTER],
    );
    assert.equal(value.shortId, "kimi-k3");
  });

  it("backspace widens the filter", async () => {
    const { value } = await drive(
      (streams) => promptSearch({ message: "Model", items, filter, toChoice, ...streams }),
      ["z", "\x7f", DOWN, ENTER], // "z" matches nothing, backspace restores, pick #2
    );
    assert.equal(value.shortId, "deepseek-v4");
  });

  it("Enter with no matches does nothing; Esc cancels", async () => {
    const { value } = await drive(
      (streams) => promptSearch({ message: "Model", items, filter, toChoice, ...streams }),
      ["z", ENTER, ESC],
    );
    assert.equal(value, null);
  });
});

describe("promptYesNo SIGINT", () => {
  it("writes ^C and exits with code 130 when Ctrl-C interrupts the prompt", async () => {
    const input = new FakeInput();
    const output = new FakeOutput();
    const realExit = process.exit;
    const EXITED = Symbol("exit");
    let exitCode = null;
    process.exit = (code) => { exitCode = code; throw EXITED; };
    try {
      promptYesNo("Proceed?", { stdin: input, stdout: output }).catch(() => {});
      // Feed Ctrl-C on a later turn so readline's data listener is attached.
      setImmediate(() => {
        try { input.emit("data", "\x03"); } catch (err) { if (err !== EXITED) throw err; }
      });
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));
      assert.equal(exitCode, 130);
      assert.ok(output.text().includes("^C\n"));
      assert.match(output.text(), /Proceed\? \[Y\/n\]: /);
    } finally {
      process.exit = realExit;
    }
  });
});

describe("preflightLongPath", () => {
  /** Two-backslash `?` backslash: the extended-length device prefix. */
  const DEVICE_PREFIX = ["\\", "\\", "?", "\\"].join("");
  const REGISTRY_KEY_HINT = "LongPathsEnabled";

  function captureStream() {
    const lines = [];
    return { lines, write(text) { lines.push(text); } };
  }

  function withPlatform(value, fn) {
    const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { value, configurable: true });
    try {
      return fn();
    } finally {
      Object.defineProperty(process, "platform", descriptor);
    }
  }

  it("stays quiet at 259 characters", () => {
    withPlatform("win32", () => {
      const stream = captureStream();
      const target = "a".repeat(259);
      assert.deepEqual(preflightLongPath(target, { stream }), { warned: false, length: 259 });
      assert.equal(stream.lines.length, 0);
    });
  });

  it("warns at 260 characters", () => {
    withPlatform("win32", () => {
      const stream = captureStream();
      const target = "a".repeat(260);
      assert.deepEqual(preflightLongPath(target, { stream }), { warned: true, length: 260 });
      assert.equal(stream.lines.length, 1);
    });
  });

  it("warns at 261 characters", () => {
    withPlatform("win32", () => {
      const stream = captureStream();
      const target = "a".repeat(261);
      assert.deepEqual(preflightLongPath(target, { stream }), { warned: true, length: 261 });
      assert.equal(stream.lines.length, 1);
    });
  });

  it("names the path, the 260 limit, and the LongPathsEnabled setting", () => {
    withPlatform("win32", () => {
      const stream = captureStream();
      const prefix = "C:\\projects\\";
      const target = prefix + "a".repeat(260 - prefix.length);
      assert.equal(target.length, 260);
      assert.deepEqual(preflightLongPath(target, { stream }), { warned: true, length: 260 });
      const line = stream.lines.join("");
      assert.ok(line.includes(target), `warning should name ${target}`);
      assert.ok(line.includes("260"), "warning should state the 260 limit");
      assert.ok(line.includes(REGISTRY_KEY_HINT), "warning should point at LongPathsEnabled");
      assert.ok(!line.includes(DEVICE_PREFIX), "warning must not suggest the device prefix");
    });
  });

  it("never warns or blocks on linux", () => {
    withPlatform("linux", () => {
      const stream = captureStream();
      const target = "/home/dev/".concat("deep/".repeat(60));
      assert.ok(target.length > 260);
      assert.deepEqual(preflightLongPath(target, { stream }), { warned: false, length: target.length });
      assert.equal(stream.lines.length, 0);
    });
  });

  it("never warns or blocks on darwin", () => {
    withPlatform("darwin", () => {
      const stream = captureStream();
      const target = "/Users/dev/".concat("deep/".repeat(60));
      assert.ok(target.length > 260);
      assert.deepEqual(preflightLongPath(target, { stream }), { warned: false, length: target.length });
      assert.equal(stream.lines.length, 0);
    });
  });

  it("restores the real platform after overriding it", () => {
    const real = process.platform;
    withPlatform("win32", () => assert.equal(process.platform, "win32"));
    assert.equal(process.platform, real);
  });

  it("still reports the warning when the stream cannot take it", () => {
    withPlatform("win32", () => {
      const result = preflightLongPath("b".repeat(300), { stream: {} });
      assert.deepEqual(result, { warned: true, length: 300 });
    });
  });

  it("does not throw on a missing or non-string path", () => {
    withPlatform("win32", () => {
      assert.deepEqual(preflightLongPath(undefined), { warned: false, length: 0 });
      assert.deepEqual(preflightLongPath(""), { warned: false, length: 0 });
    });
  });
});
