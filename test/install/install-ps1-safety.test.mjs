import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const scriptPath = path.join(repoRoot, "install.ps1");
const bytes = readFileSync(scriptPath);
const text = new TextDecoder("utf-8").decode(bytes);

test("install.ps1 starts with a UTF-8 BOM", () => {
  assert.deepEqual(Array.from(bytes.subarray(0, 3)), [0xef, 0xbb, 0xbf]);
});

test("install.ps1 decodes as UTF-8", () => {
  const decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  assert.ok(decoded.includes("param"));
});

test("install.ps1 has no unsafe commands or targets", () => {
  for (const needle of ["Invoke-Expression", "setx", "HKLM", "Program Files"]) {
    assert.ok(!text.includes(needle), `install.ps1 must not contain ${needle}`);
  }
});

test("install.ps1 sets ErrorActionPreference and ProgressPreference", () => {
  assert.match(text, /\$ErrorActionPreference\s*=\s*'Stop'/);
  assert.match(text, /\$ProgressPreference\s*=\s*'SilentlyContinue'/);
});

let pwshAvailable = false;
try {
  execFileSync("pwsh", ["-NoProfile", "-Command", "'ok'"], { encoding: "utf8", timeout: 60_000 });
  pwshAvailable = true;
} catch {
  pwshAvailable = false;
}

test("install.ps1 -DryRun prints the plan and writes nothing", {
  skip: pwshAvailable ? false : "pwsh is not installed on this machine",
}, () => {
  const home = mkdtempSync(path.join(tmpdir(), "nexus-dry-home-"));
  const launcher = path.join(home, "launcher-bin");
  try {
    const out = execFileSync(
      "pwsh",
      ["-NoProfile", "-File", scriptPath, "-DryRun", "-Home", home, "-LauncherDir", launcher],
      { encoding: "utf8", timeout: 120_000 },
    );
    assert.match(out, /Resolved home/);
    assert.match(out, /Install root/);
    assert.match(out, /Launcher directory/);
    assert.match(out, /Node/);
    assert.match(out, /Planned commands/);
    assert.ok(out.includes(home));
    assert.ok(out.includes(launcher));
    assert.ok(!existsSync(path.join(home, ".nexus")), "DryRun must not create the install root");
    assert.ok(!existsSync(launcher), "DryRun must not create the launcher directory");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
