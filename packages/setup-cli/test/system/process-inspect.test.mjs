/**
 * process-inspect.test.mjs
 *
 * Unit tests for the Windows process-inspection fallback chain:
 * pwsh -> Windows PowerShell 5.1 -> tasklist. spawnSync is stubbed through
 * test/fixtures/stub-child-process.mjs, so no real process is ever started.
 * Windows cases skip cleanly on other platforms.
 */
import { afterEach, describe, it } from "node:test";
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
        url: new URL("../fixtures/stub-child-process.mjs", import.meta.url).href,
        shortCircuit: true,
      };
    }
    return nextResolve(specifier, context);
  },
});

const { listProcesses, findProcesses } = await import(
  "../../lib/system/process-inspect.mjs"
);

// --- result builders --------------------------------------------------------

function enoent() {
  return { status: -1, error: Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }) };
}

function failed(stderr) {
  return { status: 1, stdout: Buffer.alloc(0), stderr: Buffer.from(stderr || "tool failed") };
}

function psOk(rows) {
  return { status: 0, stdout: Buffer.from(JSON.stringify(rows)), stderr: "" };
}

const TASKLIST_CSV =
  '"codex.exe","4242","Console","1","10,000 K","Running"\r\n'
  + '"pwsh.exe","1234","Console","1","50,000 K","Running"\r\n';

function tasklistOk() {
  return { status: 0, stdout: Buffer.from(TASKLIST_CSV), stderr: "" };
}

function resetCalls() {
  state.calls.length = 0;
}

/** Map exe suffix -> result; first match wins. */
function planByExe(plan) {
  state.impl = (exe) => {
    const low = String(exe).toLowerCase();
    for (const [suffix, result] of plan) {
      if (low.endsWith(suffix)) return result;
    }
    return failed("no stub for " + exe);
  };
}

afterEach(() => {
  resetCalls();
  state.impl = () => { throw new Error("unexpected spawnSync call"); };
});

// --- chain order ------------------------------------------------------------

describe("process-inspect fallback chain", { skip: winOnly }, () => {
  it("falls back pwsh -> PowerShell 5.1 -> tasklist when earlier tools are missing or fail", () => {
    planByExe([
      ["pwsh.exe", enoent()],
      ["powershell.exe", failed("Access is denied")],
      ["tasklist.exe", tasklistOk()],
    ]);
    const procs = listProcesses();
    assert.equal(procs.length, 2);
    assert.equal(procs[0].name, "codex.exe");
    const exes = state.calls.map((c) => c.exe.toLowerCase());
    assert.equal(exes.length, 3);
    assert.equal(exes[0], "pwsh.exe");
    assert.ok(exes[1].includes("windowspowershell"), "PowerShell 5.1 path: " + exes[1]);
    assert.ok(exes[1].endsWith("powershell.exe"));
    assert.ok(exes[2].endsWith("tasklist.exe"));
  });

  it("treats a failing pwsh run as missing and uses PowerShell 5.1 when it works", () => {
    planByExe([
      ["pwsh.exe", failed("boom")],
      ["powershell.exe", psOk([
        { ProcessId: 700, ParentProcessId: 1, Name: "pwsh.exe", ExecutablePath: "C:\\pwsh.exe", CommandLine: "pwsh" },
      ])],
    ]);
    const procs = listProcesses();
    assert.equal(state.calls.length, 2);
    assert.equal(procs.length, 1);
    assert.equal(procs[0].pid, 700);
    assert.equal(procs[0].name, "pwsh.exe");
  });

  it("tasklist fallback sets moduleInspection:false and parses CSV image names", () => {
    planByExe([
      ["pwsh.exe", enoent()],
      ["powershell.exe", enoent()],
      ["tasklist.exe", tasklistOk()],
    ]);
    const procs = listProcesses();
    assert.equal(procs.length, 2);
    assert.deepEqual(
      procs.map((p) => p.name),
      ["codex.exe", "pwsh.exe"],
    );
    assert.deepEqual(procs.map((p) => p.pid), [4242, 1234]);
    assert.ok(procs.every((p) => p.moduleInspection === false));
    assert.equal(procs[0].status, "Running");
  });

  it("findProcesses filters the inspected list", () => {
    planByExe([["pwsh.exe", psOk([
      { ProcessId: 1, Name: "codex.exe", CommandLine: "codex" },
      { ProcessId: 2, Name: "pwsh.exe", CommandLine: "pwsh" },
    ])]]);
    const found = findProcesses((p) => p.name === "codex.exe");
    assert.deepEqual(found.map((p) => p.pid), [1]);
  });
});

// --- failure modes ----------------------------------------------------------

describe("process-inspect failure modes", { skip: winOnly }, () => {
  it("timeout produces {code:INSPECT_TIMEOUT, tool, command, timeoutMs}", () => {
    state.impl = () => ({ status: null, signal: null, stdout: Buffer.alloc(0) });
    assert.throws(() => listProcesses({ timeoutMs: 123 }), (err) => {
      assert.equal(err.code, "INSPECT_TIMEOUT");
      assert.equal(err.tool, "pwsh");
      assert.ok(err.command.includes("pwsh.exe"), "command names the tool: " + err.command);
      assert.equal(err.timeoutMs, 123);
      return true;
    });
  });

  it("all tools failing produces {code:INSPECT_UNAVAILABLE, failures:[...]}", () => {
    state.impl = () => failed("denied");
    assert.throws(() => listProcesses(), (err) => {
      assert.equal(err.code, "INSPECT_UNAVAILABLE");
      assert.deepEqual(err.failures.map((f) => f.tool), ["pwsh", "powershell", "tasklist"]);
      assert.ok(err.failures.every((f) => f.reason === "denied"));
      return true;
    });
    assert.equal(state.calls.length, 3, "every tool in the chain was tried");
  });

  it("per-user filter sets filtered:false when the filter cannot run", () => {
    let tasklistCalls = 0;
    state.impl = (exe) => {
      if (!String(exe).toLowerCase().endsWith("tasklist.exe")) return enoent();
      tasklistCalls += 1;
      if (tasklistCalls === 1) return failed("filter not supported");
      return tasklistOk();
    };
    const procs = listProcesses({ user: "someuser" });
    assert.equal(procs.length, 2);
    assert.ok(procs.every((p) => p.filtered === false));
    const tl = state.calls.filter((c) => c.exe.toLowerCase().endsWith("tasklist.exe"));
    assert.equal(tl.length, 2, "filter attempt plus unfiltered retry");
    assert.ok(tl[0].args.includes("/FI"));
    assert.ok(tl[0].args.includes("USERNAME eq someuser"));
    assert.ok(!tl[1].args.includes("/FI"));
  });
});

// --- tool safety on win32 ---------------------------------------------------

describe("process-inspect tool safety", { skip: winOnly }, () => {
  it("never calls wmic, Get-WmiObject, pgrep, ps, pidof, or lsof", () => {
    state.impl = () => failed("denied");
    assert.throws(() => listProcesses(), (err) => err.code === "INSPECT_UNAVAILABLE");
    assert.equal(state.calls.length, 3);
    const bannedBases = ["wmic", "wmic.exe", "pgrep", "ps", "pidof", "lsof", "lsof.exe"];
    const allowed = ["pwsh.exe", "powershell.exe", "tasklist.exe"];
    for (const call of state.calls) {
      const base = call.exe.split(/[\\/]/).pop().toLowerCase();
      assert.ok(!bannedBases.includes(base), "banned exe: " + call.exe);
      assert.ok(allowed.includes(base), "unexpected exe: " + call.exe);
      for (const arg of call.args) {
        const low = String(arg).toLowerCase();
        for (const banned of ["wmic", "get-wmiobject", "pgrep", "pidof", "lsof"]) {
          assert.ok(!low.includes(banned), "banned arg: " + arg);
        }
        if (call.args[2] === "-EncodedCommand" && arg === call.args[3]) {
          const script = Buffer.from(String(arg), "base64").toString("utf16le");
          assert.ok(script.includes("Get-CimInstance"), "CIM query expected");
          assert.ok(!/get-wmiobject|wmic/i.test(script), "legacy WMI must not appear");
        }
      }
    }
  });
});

// --- non-win32 --------------------------------------------------------------

describe("process-inspect on non-win32", { skip: IS_WIN ? "win32 host" : false }, () => {
  it("returns an empty list without spawning anything", () => {
    state.impl = () => { throw new Error("must not spawn on non-win32"); };
    assert.deepEqual(listProcesses(), []);
    assert.deepEqual(findProcesses(() => true), []);
    assert.equal(state.calls.length, 0);
  });
});