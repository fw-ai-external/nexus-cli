import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { importSpecifier } from "../platform.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const readSecretPath = path.join(__dirname, "../../lib/ui/read-secret.mjs");

function runReadSecret(input, { allowEmpty = false } = {}) {
  const script = `
    import { readSecret } from ${JSON.stringify(importSpecifier(readSecretPath))};
    const value = await readSecret("Key: ", { allowEmpty: ${allowEmpty} });
    process.stdout.write("RESULT:" + JSON.stringify(value));
  `;
  return spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    input,
    encoding: "utf8",
  });
}

/**
 * Run readSecret against a stubbed stdin/stdout in a child process.
 *
 * `readSecret` reads the live `process.stdin` / `process.stdout` objects, so the
 * child patches those objects in place: `isTTY`, the raw-mode and stream methods,
 * `write` (captured), and `process.exit` (recorded). Key sequences are then pushed
 * onto stdin as `data` events, which is what a terminal delivers.
 *
 * The stub is platform independent, so these cases run on every OS — a non-win32
 * machine exercises the same code path a Windows TTY would.
 *
 * @param {string[]} keys  raw stdin chunks to feed, e.g. ["a", "\r"]
 * @param {{ allowEmpty?: boolean, isTTY?: boolean }} [options]
 */
function runReadSecretTTY(keys, { allowEmpty = false, isTTY = true } = {}) {
  const script = `
    import process from "node:process";

    const rawCalls = [];
    process.stdin.isTTY = ${isTTY};
    process.stdin.setRawMode = (v) => { rawCalls.push(v); return process.stdin; };
    process.stdin.resume = () => process.stdin;
    process.stdin.pause = () => process.stdin;
    process.stdin.setEncoding = () => process.stdin;

    const realWrite = process.stdout.write.bind(process.stdout);
    const writes = [];
    process.stdout.write = (chunk) => { writes.push(String(chunk)); return true; };

    let exitCode = null;
    const EXITED = Symbol("exit");
    process.exit = (code) => { exitCode = code; throw EXITED; };

    const { readSecret } = await import(${JSON.stringify(importSpecifier(readSecretPath))});

    let value = null;
    let error = null;
    const pending = readSecret("Key: ", { allowEmpty: ${allowEmpty} }).then(
      (v) => { value = v; },
      (e) => { error = e && e.message ? e.message : String(e); },
    );

    setImmediate(() => {
      try {
        for (const key of ${JSON.stringify(keys)}) {
          process.stdin.emit("data", key);
        }
      } catch (err) {
        if (err !== EXITED) error = "unexpected: " + (err && err.message ? err.message : String(err));
      }
    });

    // Two turns: the first lets the data listeners run, the second lets the
    // promise continuations (finally block, resolution) drain.
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    if (exitCode === null) await pending;

    realWrite("RESULT:" + JSON.stringify({ rawCalls, writes, value, error, exitCode }));
  `;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    input: "",
    encoding: "utf8",
    timeout: 20000,
  });
  assert.equal(result.status, 0, result.stderr);
  const marker = result.stdout.lastIndexOf("RESULT:");
  assert.notEqual(marker, -1, result.stdout + result.stderr);
  return JSON.parse(result.stdout.slice(marker + "RESULT:".length));
}

function parseResult(stdout) {
  const marker = stdout.lastIndexOf("RESULT:");
  assert.notEqual(marker, -1, stdout);
  return JSON.parse(stdout.slice(marker + "RESULT:".length));
}

/** Everything echoed to the screen, as one string. */
function echoed(run) {
  return run.writes.join("");
}

describe("readSecret", () => {
  it("reads piped input on non-TTY stdin", () => {
    const result = runReadSecret("secret-key\n", { allowEmpty: true });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(parseResult(result.stdout), "secret-key");
  });

  it("allows empty input when configured", () => {
    const result = runReadSecret("\n", { allowEmpty: true });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(parseResult(result.stdout), "");
  });

  it("rejects empty input by default", () => {
    const result = runReadSecret("\n");
    assert.notEqual(result.status, 0);
  });

  it("keeps the existing error when a non-TTY run gets no input", () => {
    const result = runReadSecret("\n");
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Input required/);
  });
});

describe("readSecret on a TTY", () => {
  const KEY = "sk-live-abc123";

  it("turns raw mode on while reading, and off again", () => {
    const run = runReadSecretTTY([KEY, "\r"]);
    assert.deepEqual(run.rawCalls, [true, false]);
    assert.equal(run.value, KEY);
  });

  it("masks every typed character instead of echoing it", () => {
    const run = runReadSecretTTY(["a", "b", "c", "\r"]);
    assert.equal(echoed(run), "Key: ***\n");
    assert.ok(!echoed(run).includes("abc"), echoed(run));
    assert.equal(run.value, "abc");
  });

  it("masks a pasted key and still accepts the whole value", () => {
    const run = runReadSecretTTY([`${KEY}\r`]);
    const text = echoed(run);
    assert.equal(text.split("*").length - 1, KEY.length, text);
    assert.ok(!text.includes(KEY), text);
    assert.ok(!text.includes("sk-"), text);
    assert.equal(run.value, KEY);
  });

  it("drops the 'API key input is visible on Windows' note", () => {
    const tty = runReadSecretTTY([KEY, "\r"]);
    assert.ok(!echoed(tty).includes("visible on Windows"), echoed(tty));
    assert.ok(!echoed(tty).includes("Note:"), echoed(tty));
    const piped = runReadSecret(`${KEY}\n`);
    assert.ok(!piped.stdout.includes("visible on Windows"), piped.stdout);
  });

  it("leaves raw mode alone when stdin is not a TTY", () => {
    const run = runReadSecretTTY([`${KEY}\n`], { isTTY: false });
    assert.deepEqual(run.rawCalls, []);
    assert.equal(run.value, KEY);
    assert.equal(echoed(run), "Key: ");
  });

  it("exits 130 on Ctrl-C in raw mode", () => {
    const run = runReadSecretTTY(["\u0003"]);
    assert.equal(run.exitCode, 130);
    assert.equal(run.error, null);
    assert.ok(echoed(run).endsWith("^C\n"), echoed(run));
    assert.ok(!echoed(run).includes("*"), echoed(run));
    assert.deepEqual(run.rawCalls, [true]);
  });
});