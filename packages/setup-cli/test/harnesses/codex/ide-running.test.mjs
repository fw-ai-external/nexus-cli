/**
 * ide-running.test.mjs (Codex harness)
 *
 * Tests the Windows Codex session gate: `codex.exe` run as `app-server` is a
 * session that blocks a config write with a warning and a wait. Process
 * listing is faked through test/fixtures/stub-child-process.mjs (spawnSync
 * stub), so no real process is ever started or signalled. Windows cases skip
 * cleanly on other platforms.
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

const IS_WIN = process.platform === "win32";
const winOnly = IS_WIN ? false : "win32 only";

// --- spawnSync stub ---------------------------------------------------------

const state = { calls: [], impl: () => { throw new Error("unexpected spawnSync call"); } };

globalThis.__stubSpawnImpl = (...args) => {
  state.calls.push({ exe: String(args[0]), args: args[1] });
  return state.impl(...args);
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "node:child_process") {
      return {
        url: new URL("../../fixtures/stub-child-process.mjs", import.meta.url).href,
        shortCircuit: true,
      };
    }
    return nextResolve(specifier, context);
  },
});

const {
  isCodexSessionRunning,
  ensureCodexSessionsClosed,
  CODEX_SESSION_RUNNING_MESSAGE,
} = await import("../../../lib/harnesses/codex/ide-running.mjs");

// The win32 path must be reached: NEXUS_TEST === "1" would reroute the list
// to the ps-style env fixture and disable the safety net under test.
let savedNexusTest;
before(() => {
  savedNexusTest = process.env.NEXUS_TEST;
  process.env.NEXUS_TEST = "";
});
after(() => {
  if (savedNexusTest === undefined) delete process.env.NEXUS_TEST;
  else process.env.NEXUS_TEST = savedNexusTest;
});

// --- fakes ------------------------------------------------------------------

const SESSION_ROW = {
  ProcessId: 4242,
  ParentProcessId: 100,
  Name: "codex.exe",
  ExecutablePath: "C:\\tools\\codex.exe",
  CommandLine: "C:\\tools\\codex.exe app-server",
};

const BARE_ROW = {
  ProcessId: 500,
  ParentProcessId: 100,
  Name: "codex.exe",
  ExecutablePath: "C:\\tools\\codex.exe",
  CommandLine: "C:\\tools\\codex.exe --version",
};

function enoent() {
  return { status: -1, error: Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }) };
}

function cimOk(rows) {
  return { status: 0, stdout: Buffer.from(JSON.stringify(rows)), stderr: "" };
}

/** Serve `rows` for the first `liveCalls` pwsh inspections, then an empty list. */
function stubCim(rows, liveCalls) {
  let n = 0;
  state.impl = (exe) => {
    if (!String(exe).toLowerCase().endsWith("pwsh.exe")) return enoent();
    n += 1;
    return cimOk(n <= liveCalls ? rows : []);
  };
}

/** Serve `rows` for every inspection (session never leaves). */
function stubCimAlways(rows) {
  state.impl = (exe) => {
    if (!String(exe).toLowerCase().endsWith("pwsh.exe")) return enoent();
    return cimOk(rows);
  };
}

function assertOnlyPwshQueried() {
  assert.ok(state.calls.length > 0, "inspection happened");
  for (const call of state.calls) {
    assert.ok(
      call.exe.toLowerCase().endsWith("pwsh.exe"),
      "no other executable was spawned: " + call.exe,
    );
  }
}

function forceTtyStdin() {
  const had = Object.prototype.hasOwnProperty.call(process.stdin, "isTTY");
  const prev = process.stdin.isTTY;
  Object.defineProperty(process.stdin, "isTTY", { configurable: true, writable: true, value: true });
  return () => {
    if (had) {
      Object.defineProperty(process.stdin, "isTTY", { configurable: true, writable: true, value: prev });
    } else {
      delete process.stdin.isTTY;
    }
  };
}

function captureConsole() {
  const logs = [];
  const warns = [];
  const origLog = console.log;
  const origWarn = console.warn;
  console.log = (...parts) => { logs.push(parts.join(" ")); };
  console.warn = (...parts) => { warns.push(parts.join(" ")); };
  return {
    logs,
    warns,
    restore() {
      console.log = origLog;
      console.warn = origWarn;
    },
  };
}

// --- cases ------------------------------------------------------------------

describe("codex ide-running gate (win32)", { skip: winOnly }, () => {
  it("detects codex.exe with app-server as a session and triggers the warning/wait", async () => {
    state.calls.length = 0;
    stubCim([SESSION_ROW], 3);
    const restoreTty = forceTtyStdin();
    const cap = captureConsole();
    try {
      assert.equal(isCodexSessionRunning(), true, "codex.exe app-server is a session");
      await ensureCodexSessionsClosed();
      assert.ok(cap.logs.length > 0, "the user was told about the open session");
      assert.ok(
        cap.logs.join(" ").includes("Codex"),
        "the warning names Codex: " + JSON.stringify(cap.logs),
      );
      assertOnlyPwshQueried();
    } finally {
      cap.restore();
      restoreTty();
    }
  }, { timeout: 30000 });

  it("ends the wait when the session process disappears", async () => {
    state.calls.length = 0;
    stubCim([SESSION_ROW], 2);
    const restoreTty = forceTtyStdin();
    try {
      assert.equal(isCodexSessionRunning(), true);
      const started = Date.now();
      await ensureCodexSessionsClosed();
      const elapsed = Date.now() - started;
      assert.ok(elapsed < 20000, "wait ended on its own after " + elapsed + " ms");
      assert.ok(state.calls.length >= 3, "the gate polled the process list again");
      assert.equal(isCodexSessionRunning(), false, "no session remains");
      assertOnlyPwshQueried();
    } finally {
      restoreTty();
    }
  }, { timeout: 30000 });

  it("does not warn for codex.exe without app-server", async () => {
    state.calls.length = 0;
    stubCimAlways([BARE_ROW]);
    const cap = captureConsole();
    try {
      assert.equal(isCodexSessionRunning(), false, "bare codex.exe is not a session");
      await ensureCodexSessionsClosed();
      assert.equal(cap.warns.length, 0, "no warning");
      assert.equal(cap.logs.length, 0, "nothing was reported to the user");
      assertOnlyPwshQueried();
    } finally {
      cap.restore();
    }
  }, { timeout: 30000 });

  it("--force skips the wait but still reports the session", async () => {
    state.calls.length = 0;
    stubCimAlways([SESSION_ROW]);
    const cap = captureConsole();
    try {
      const started = Date.now();
      await ensureCodexSessionsClosed({ force: true });
      const elapsed = Date.now() - started;
      assert.ok(elapsed < 5000, "force skipped the wait after " + elapsed + " ms");
      assert.equal(cap.warns.length, 1, "exactly one warning");
      const text = cap.warns[0];
      assert.ok(text.includes("Writing anyway (--force)"), "force warning: " + text);
      assert.ok(text.includes("Codex is running."), "force warning names Codex");
      assert.ok(!text.includes("Or pass --force"), "the --force sentence is dropped");
      assert.equal(isCodexSessionRunning(), true, "the session is still reported");
      assertOnlyPwshQueried();
    } finally {
      cap.restore();
    }
  }, { timeout: 30000 });
});

describe("codex ide-running message", () => {
  it("is the exact message the gate reports", () => {
    assert.ok(CODEX_SESSION_RUNNING_MESSAGE.startsWith("Codex is running."));
    assert.ok(CODEX_SESSION_RUNNING_MESSAGE.includes("--force"));
  });
});