import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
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
test("exactly one of .nvmrc or .node-version exists and trims to 22", () => {
  const nvmrc = path.join(root, ".nvmrc");
  const nodeVersion = path.join(root, ".node-version");
  const nvmrcExists = existsSync(nvmrc);
  const nodeVersionExists = existsSync(nodeVersion);
  assert.notEqual(nvmrcExists, nodeVersionExists, "exactly one of .nvmrc and .node-version must exist");
  const file = nvmrcExists ? nvmrc : nodeVersion;
  assert.equal(readFileSync(file, "utf8").trim(), "22");
});

test("windows-baseline.md records the 4.3 baseline", () => {
  const doc = readFileSync(path.join(root, "docs", "windows-baseline.md"), "utf8");
  assert.ok(doc.includes("4275"), "missing 4275");
  assert.ok(doc.includes("37"), "missing 37");
  assert.match(doc, /Windows 11 24H2/, "missing host");
  assert.match(doc, /x64/, "missing x64");
  assert.match(doc, /v24\.22\.1/, "missing node version");
  assert.match(doc, /npm test/, "missing npm test");
  const classes = [
    "CRLF line endings",
    "POSIX path and quoting assumptions",
    "Windows 8.3 short paths",
    "Symlink versus junction semantics",
    "Real Windows defects",
    "Hermes child-output noise",
    "Pi extension install",
    "Timing",
  ];
  for (const className of classes) {
    assert.ok(doc.includes(className), "missing failure class: " + className);
  }
  assert.match(doc, /\d{4}-\d{2}-\d{2}/, "missing a date");
});
