import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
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

const root = repoRoot();

function gitAvailable() {
  const r = spawnSync("git", ["--version"], { encoding: "utf8" });
  return !r.error && r.status === 0;
}
test(".gitattributes holds exactly the four rules in order", () => {
  const content = readFileSync(path.join(root, ".gitattributes"), "utf8");
  const lines = content.replace(/\r\n/g, "\n").split("\n").map((l) => l.trimEnd()).filter((l) => l.length > 0);
  assert.deepEqual(lines, [
    "* text=auto eol=lf",
    "*.sh text eol=lf",
    "*.cmd text eol=crlf",
    "*.ps1 text eol=crlf",
  ]);
});
test(".editorconfig matches snippet 2", () => {
  const content = readFileSync(path.join(root, ".editorconfig"), "utf8").replace(/\r\n/g, "\n").replace(/\n+$/, "");
  const expected = [
    "root = true",
    "",
    "[*]",
    "end_of_line = lf",
    "charset = utf-8",
    "insert_final_newline = true",
    "",
    "[*.cmd]",
    "end_of_line = crlf",
    "",
    "[*.ps1]",
    "end_of_line = crlf"
  ].join("\n");
  assert.equal(content, expected);
});
test("no duplicate .gitattributes under packages/setup-cli", () => {
  const packageDir = path.join(root, "packages", "setup-cli");
  const found = [];
  const stack = [packageDir];
  while (stack.length > 0) {
    const dir = stack.pop();
    for (const entry of readdirSync(dir)) {
      if (entry === "node_modules" || entry === ".git") continue;
      const p = path.join(dir, entry);
      if (statSync(p).isDirectory()) stack.push(p);
      else if (entry === ".gitattributes") found.push(p);
    }
  }
  assert.deepEqual(found, []);
});
test("git check-attr eol reports lf", (t) => {
  if (!gitAvailable()) { t.skip("git is absent"); return; }
  const out = execFileSync("git", ["check-attr", "eol", "--", "install.sh", "packages/setup-cli/bin/nexus.mjs"], { cwd: root, encoding: "utf8" });
  const byPath = new Map();
  for (const line of out.split(/\r?\n/)) {
    const m = line.match(/^(.*):\s+eol:\s+(\S+)$/);
    if (m) byPath.set(m[1].trim(), m[2].trim());
  }
  assert.equal(byPath.get("install.sh"), "lf");
  assert.equal(byPath.get("packages/setup-cli/bin/nexus.mjs"), "lf");
});
