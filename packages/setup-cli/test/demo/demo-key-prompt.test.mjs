import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";

import {
  confirmYesNo,
  pressAnyKeyToExit,
} from "../../lib/demo/key-prompt.mjs";

// ── fake stdin/stdout ────────────────────────────────────────────────────────

function fakeStdin() {
  const s = new PassThrough();
  s.isTTY = true;
  s.isRaw = false;
  s.setRawMode = () => {};
  return s;
}

function fakeStdout() {
  const buf = { out: "" };
  return { isTTY: true, write: (str) => { buf.out += str; }, _buf: buf };
}

// ── confirmYesNo ─────────────────────────────────────────────────────────────

test("confirmYesNo: non-TTY defaults to false", async () => {
  const stdin = new PassThrough();
  const stdout = fakeStdout();
  const r = await confirmYesNo("save?", { stdin, stdout });
  assert.equal(r, false);
});

test("confirmYesNo: 'y' resolves true, Enter defaults false", async () => {
  const stdinA = fakeStdin();
  const a = confirmYesNo("save?", { stdin: stdinA, stdout: fakeStdout() });
  stdinA.write("y");
  assert.equal(await a, true);

  const stdinB = fakeStdin();
  const b = confirmYesNo("save?", { stdin: stdinB, stdout: fakeStdout() });
  stdinB.write("\r");
  assert.equal(await b, false);
});

// ── pressAnyKeyToExit ────────────────────────────────────────────────────────

test("pressAnyKeyToExit: non-TTY resolves immediately without prompting", async () => {
  const stdin = new PassThrough(); // isTTY undefined → falsy
  const stdout = fakeStdout();
  await pressAnyKeyToExit({ stdin, stdout }); // resolves; test would hang if it blocked
  assert.equal(stdout._buf.out, "");
});

test("pressAnyKeyToExit: resolves on timeout even with no keypress (unattended backstop)", async () => {
  const stdin = fakeStdin();
  let paused = false;
  const origPause = stdin.pause.bind(stdin);
  stdin.pause = () => { paused = true; return origPause(); };
  // No key is ever written; the test would hang if the timeout didn't resolve.
  await pressAnyKeyToExit({ stdin, stdout: fakeStdout(), timeoutMs: 20 });
  assert.equal(paused, true); // terminal restored via the same cleanup path
  assert.equal(stdin.listenerCount("data"), 0);
});

test("pressAnyKeyToExit: any key resolves and pauses stdin so the loop can exit", async () => {
  const stdin = fakeStdin();
  let paused = false;
  const origPause = stdin.pause.bind(stdin);
  stdin.pause = () => { paused = true; return origPause(); };
  const stdout = fakeStdout();
  const p = pressAnyKeyToExit({ stdin, stdout });
  stdin.write("x");
  await p;
  assert.match(stdout._buf.out, /stays open in your browser/);
  assert.equal(paused, true);
  assert.equal(stdin.listenerCount("data"), 0); // listener removed
});

test("pressAnyKeyToExit: ignores early buffered input until the minimum hold elapses", async () => {
  const stdin = fakeStdin();
  const stdout = fakeStdout();
  const p = pressAnyKeyToExit({ stdin, stdout, minHoldMs: 20, timeoutMs: 200 });
  stdin.write("x");
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(stdin.listenerCount("data"), 1);
  stdin.write("y");
  await new Promise((resolve) => setTimeout(resolve, 25));
  stdin.write("z");
  await p;
  assert.equal(stdin.listenerCount("data"), 0);
});
