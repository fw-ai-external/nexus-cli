import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { promptSelect, createKeyParser } from "../../lib/ui/prompt.mjs";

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

class FakeOutput {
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
