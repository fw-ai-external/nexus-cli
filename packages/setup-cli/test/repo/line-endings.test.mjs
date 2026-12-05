import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

function repoRoot() {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 10; i += 1) {
    if (existsSync(path.join(dir, "packages", "setup-cli"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error("repo root not found");
}

function gitAvailable() {
  const r = spawnSync("git", ["--version"], { encoding: "utf8" });
  return !r.error && r.status === 0;
}

const root = repoRoot();
function parseEolLine(line) {
  const tab = line.indexOf("\t");
  if (tab < 0) throw new Error("no tab in line: " + line);
  const left = line.slice(0, tab);
  const file = line.slice(tab + 1).trim();
  const w = left.match(/w\/(\S+)/);
  const attr = left.split(/attr\//).slice(1).join("").trim();
  return { worktree: w ? w[1] : "", attr, file };
}

test("working tree line endings match .gitattributes", (t) => {
  if (!gitAvailable()) { t.skip("git is absent"); return; }
  const out = execFileSync("git", ["ls-files", "--eol", "--", "install.sh", "packages/setup-cli/**/*.mjs", "packages/setup-cli/**/*.tsx"], { cwd: root, encoding: "utf8" });
  const lines = out.split(/\r?\n/).filter((l) => l.trim().length > 0);
  assert.ok(lines.length > 0, "no files listed by git ls-files --eol");
  for (const line of lines) {
    const parsed = parseEolLine(line);
    assert.ok(parsed.worktree === "lf", "expected w/lf for " + parsed.file + ", got w/" + parsed.worktree);
    assert.ok(parsed.attr.length > 0, "missing attribute field for " + parsed.file);
  }
  const files = lines.map((line) => parseEolLine(line).file);
  assert.ok(files.includes("install.sh"), "install.sh missing from ls-files --eol output");
});
test("cmd fixture reports w/crlf", (t) => {
  if (!gitAvailable()) { t.skip("git is absent"); return; }
  const fixture = "packages/setup-cli/test/fixtures/line-endings/eol-fixture.cmd";
  const out = execFileSync("git", ["ls-files", "--eol", "--", fixture], { cwd: root, encoding: "utf8" });
  const lines = out.split(/\r?\n/).filter((l) => l.trim().length > 0);
  assert.ok(lines.length >= 1, "no ls-files --eol lines for " + fixture);
  assert.equal(parseEolLine(lines[0]).worktree, "crlf");
});

test("install.sh has no diff and keeps mode 100755", (t) => {
  if (!gitAvailable()) { t.skip("git is absent"); return; }
  const stat = execFileSync("git", ["diff", "--stat", "install.sh"], { cwd: root, encoding: "utf8" });
  assert.equal(stat.trim(), "");
  const staged = execFileSync("git", ["ls-files", "--stage", "install.sh"], { cwd: root, encoding: "utf8" });
  assert.equal(staged.split(/\s+/)[0], "100755");
});
