import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { resolveHarnessCommand, resolveCommandForSpawn, cmdEscape, cmdArg } from "../../lib/harness/spawn-command.mjs";

// Helper for case-insensitive Windows path comparison
const samePath = (a, b) => a.replaceAll("\\", "/").toLowerCase() === b.replaceAll("\\", "/").toLowerCase();

describe("resolveCommandForSpawn", () => {
  it("resolves .exe directly with no shell option", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "spawn-exe-")).replace(/\//g, "\\");
    const exePath = path.win32.join(dir, "claude.exe");
    const env = { PATH: dir, PATHEXT: ".EXE;.CMD;.BAT" };
    const exists = (p) => p.toLowerCase() === exePath.toLowerCase();
    const result = resolveCommandForSpawn("claude", ["--version"], { platform: "win32", env, exists });
    assert.ok(samePath(result.command, exePath), `expected ${exePath}, got ${result.command}`);
    assert.deepEqual(result.args, ["--version"]);
    assert.deepEqual(result.options, {});
    assert.notEqual(result.options.shell, true);
  });

  it("wraps .cmd in cmd.exe when no Node shim is found", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "spawn-cmd-")).replace(/\//g, "\\");
    const cmdPath = path.win32.join(dir, "tool.cmd");
    const env = { PATH: dir, PATHEXT: ".CMD;.EXE;.BAT", SystemRoot: "C:\\Windows" };
    const exists = (p) => p.toLowerCase() === cmdPath.toLowerCase() || p.toLowerCase().includes("system32\\cmd.exe");
    // Shim text without a .js token
    const readFile = () => "@echo off\r\nrem no node script here\r\n";
    const result = resolveCommandForSpawn("tool", ["arg1", "arg2"], { platform: "win32", env, exists, readFile });
    assert.ok(!result.command.endsWith(".cmd"), "command must not end with .cmd");
    assert.ok(!result.command.includes(".cmd"), "command must not contain .cmd");
    assert.deepEqual(result.args.slice(0, 4), ["/d", "/v:off", "/s", "/c"]);
    const lastArg = result.args[result.args.length - 1];
    assert.ok(lastArg.startsWith('"'), "last arg must be quoted");
    // The command line contains the quoted .cmd path (may have different casing)
    assert.ok(lastArg.toLowerCase().includes(cmdPath.toLowerCase()), "last arg must contain the .cmd path");
    assert.equal(result.options.windowsVerbatimArguments, true);
  });

  it("wraps .bat in cmd.exe when no Node shim is found", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "spawn-bat-")).replace(/\//g, "\\");
    const batPath = path.win32.join(dir, "runner.bat");
    const env = { PATH: dir, PATHEXT: ".BAT;.CMD;.EXE", SystemRoot: "C:\\Windows" };
    const exists = (p) => p.toLowerCase() === batPath.toLowerCase() || p.toLowerCase().includes("system32\\cmd.exe");
    const readFile = () => "@echo off\r\nexit /b 0\r\n";
    const result = resolveCommandForSpawn("runner", [], { platform: "win32", env, exists, readFile });
    assert.ok(!result.command.endsWith(".bat"), "command must not end with .bat");
    assert.deepEqual(result.args.slice(0, 4), ["/d", "/v:off", "/s", "/c"]);
    assert.equal(result.options.windowsVerbatimArguments, true);
  });

  it("extracts Node shim and runs via execPath", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "spawn-node-")).replace(/\//g, "\\");
    const cmdPath = path.win32.join(dir, "claude.cmd");
    // The shim uses %~dp0 which resolves to the directory of the .cmd file
    const shimDir = path.win32.dirname(cmdPath);
    // Build the expected JS path: after stripping %~dp0, the lib resolves "..\node_modules\claude\cli.js"
    // relative to shimDir. This goes up one level from shimDir, then looks for node_modules/claude/cli.js
    const jsPath = path.win32.resolve(shimDir, "..\\node_modules\\claude\\cli.js");
    const env = { PATH: dir, PATHEXT: ".CMD;.EXE;.BAT" };
    const shimText = `@echo off\r\nnode "%~dp0\\..\\node_modules\\claude\\cli.js" %*\r\n`;
    // The injected exists must accept both the .cmd path and any resolved JS path
    // Use case-insensitive comparison and also accept paths ending with the expected suffix
    const exists = (p) => {
      const lower = p.toLowerCase();
      return lower === cmdPath.toLowerCase() || 
             lower === jsPath.toLowerCase() ||
             lower.endsWith("node_modules\\claude\\cli.js") ||
             lower.endsWith("node_modules/claude/cli.js");
    };
    const readFile = () => shimText;
    const execPath = "C:\\Program Files\\nodejs\\node.exe";
    const result = resolveCommandForSpawn("claude", ["--flag"], { platform: "win32", env, exists, readFile, execPath });
    assert.equal(result.command, execPath);
    // The resolved path should end with the expected suffix
    assert.ok(result.args[0].toLowerCase().endsWith("node_modules\\claude\\cli.js"), 
      `expected path ending with node_modules\\claude\\cli.js, got ${result.args[0]}`);
    assert.equal(result.args[1], "--flag");
    assert.deepEqual(result.options, {});
  });

  it("passes unresolved name through as bare command on win32", () => {
    const env = { PATH: "", PATHEXT: ".EXE;.CMD;.BAT" };
    const exists = () => false;
    const result = resolveCommandForSpawn("unknown-tool", ["arg"], { platform: "win32", env, exists });
    assert.equal(result.command, "unknown-tool");
    assert.deepEqual(result.args, ["arg"]);
    assert.deepEqual(result.options, {});
    assert.notEqual(result.options.shell, true);
  });

  it("escapes arguments for cmd.exe correctly", () => {
    // Test cmdArg directly
    assert.equal(cmdArg("simple"), "simple");
    assert.equal(cmdArg("with space"), '"with space"');
    assert.equal(cmdArg('has"quote'), '"has""quote"');
    assert.equal(cmdArg("caret^here"), '"caret^^here"');
    assert.equal(cmdArg("percent%sign"), '"percent^%sign"');
    assert.equal(cmdArg("^%mixed"), '"^^^%mixed"');
    // Test cmdEscape
    assert.equal(cmdEscape("a^b%c"), "a^^b^%c");
  });

  it("throws TypeError for args containing CR or LF on win32", () => {
    const env = { PATH: "" };
    assert.throws(() => resolveCommandForSpawn("test", ["line1\nline2"], { platform: "win32", env }), TypeError);
    assert.throws(() => resolveCommandForSpawn("test", ["line1\rline2"], { platform: "win32", env }), TypeError);
  });

  it("throws TypeError for args containing CR or LF on linux", () => {
    const env = { PATH: "" };
    assert.throws(() => resolveCommandForSpawn("test", ["line1\nline2"], { platform: "linux", env }), TypeError);
    assert.throws(() => resolveCommandForSpawn("test", ["line1\rline2"], { platform: "linux", env }), TypeError);
  });

  it("passes through unchanged on linux with no resolution", () => {
    const env = { PATH: "/usr/bin" };
    const result = resolveCommandForSpawn("claude", ["--version"], { platform: "linux", env });
    assert.equal(result.command, "claude");
    assert.deepEqual(result.args, ["--version"]);
    assert.deepEqual(result.options, {});
  });
});

describe("resolveHarnessCommand", () => {
  it("returns empty string for null, empty, or non-string input", () => {
    const options = { platform: "win32", env: { PATH: "" } };
    assert.equal(resolveHarnessCommand(null, options), "");
    assert.equal(resolveHarnessCommand("", options), "");
    assert.equal(resolveHarnessCommand(undefined, options), "");
    assert.equal(resolveHarnessCommand(123, options), "");
  });

  it("handles explicit paths with existence check", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "harness-path-"));
    const exePath = path.win32.join(dir, "tool.exe");
    const exists = (p) => p === exePath;
    const options = { platform: "win32", env: { PATH: "" }, exists };
    assert.equal(resolveHarnessCommand(exePath, options), exePath);
    assert.equal(resolveHarnessCommand(path.win32.join(dir, "missing.exe"), options), "");
  });

  it("follows PATHEXT order on win32", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "harness-pathext-")).replace(/\//g, "\\");
    const batPath = path.win32.join(dir, "tool.bat");
    const cmdPath = path.win32.join(dir, "tool.cmd");
    const exePath = path.win32.join(dir, "tool.exe");
    const env = { PATH: dir, PATHEXT: ".BAT;.CMD;.EXE" };
    const exists = (p) => p.toLowerCase() === batPath.toLowerCase();
    const options = { platform: "win32", env, exists };
    assert.ok(samePath(resolveHarnessCommand("tool", options), batPath));
    // Now make .CMD exist but not .BAT
    const exists2 = (p) => p.toLowerCase() === cmdPath.toLowerCase();
    assert.ok(samePath(resolveHarnessCommand("tool", { ...options, exists: exists2 }), cmdPath));
  });

  it("returns empty string when file does not exist", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "harness-missing-"));
    const env = { PATH: dir, PATHEXT: ".EXE;.CMD;.BAT" };
    const exists = () => false;
    const options = { platform: "win32", env, exists };
    assert.equal(resolveHarnessCommand("nonexistent", options), "");
  });
});

describe("module source safety checks", () => {
  it("does not contain shell:true in spawn-command.mjs source", () => {
    const modulePath = path.join(import.meta.dirname, "../../lib/harness/spawn-command.mjs");
    const source = readFileSync(modulePath, "utf8");
    // Check that there's no assignment of shell: true or shell:true (excluding comments)
    const lines = source.split("\n");
    const hasShellTrue = lines.some(line => {
      const trimmed = line.trim();
      if (trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")) return false;
      return /shell\s*:\s*true/.test(trimmed);
    });
    assert.ok(!hasShellTrue, "source must not assign 'shell: true' in code");
  });
});
