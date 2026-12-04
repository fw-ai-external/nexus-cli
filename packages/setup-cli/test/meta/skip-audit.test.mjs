import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

function repoRoot() {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 10; i += 1) {
    if (existsSync(path.join(dir, "install.sh")) && existsSync(path.join(dir, "packages", "setup-cli"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error("repo root not found");
}

const root = repoRoot();
const testDir = path.join(root, "packages", "setup-cli", "test");
const workflowPath = path.join(root, ".github", "workflows", "test.yml");

async function collectTestFiles(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectTestFiles(fullPath)));
    } else if (entry.isFile() && entry.name.endsWith(".test.mjs")) {
      files.push(fullPath);
    }
  }
  return files.sort();
}

// A tracked reference is a comment citing an issue number, the word issue,
// or a URL, e.g. the `// gh #12:` convention already used in the suite.
const TRACKED_REFERENCE = /#\d|\bissues?\b|https?:\/\//i;
// Annotations recognized as skips: option-form `skip:` on a test/it/describe
// call (or a bare continuation line), runtime guard calls, and method-form
// calls. The hard form is an option whose value is a literal true or number:
// it hides the test on every platform with no runtime condition.
const HARD_SKIP_VALUE = /\bskip\s*:\s*(?:true|[1-9]\d*)\b/;
const OPTION_ANNOTATION = /\bskip\s*:/;
const TEST_CALL = /\b(?:describe|it|test)\s*\(/;
const BARE_OPTION_LINE = /^\s*skip\s*:/;
const RUNTIME_CALL = /\bt\.skip\s*\(/;
const METHOD_CALL = /\b(?:describe|it|test)\.skip\s*\(/;
const CONDITIONAL_CONTEXT = /\bif\s*\(|\belse\b/;

function isCommentLine(line) {
  return /^\s*(\/\/|\/\*|\*)/.test(line) || /\s\/\/\s|\s\/\*/.test(line);
}

function hasTrackedReference(lines, index) {
  for (let i = Math.max(0, index - 6); i <= index; i += 1) {
    if (isCommentLine(lines[i]) && TRACKED_REFERENCE.test(lines[i])) return true;
  }
  return false;
}

function annotationKinds(line) {
  const kinds = [];
  if (HARD_SKIP_VALUE.test(line)) kinds.push("hard");
  if (OPTION_ANNOTATION.test(line) && (TEST_CALL.test(line) || BARE_OPTION_LINE.test(line))) kinds.push("option");
  if (RUNTIME_CALL.test(line)) kinds.push("runtime");
  if (METHOD_CALL.test(line)) kinds.push("method");
  return kinds;
}

test("every unconditional skip cites a tracked reference (issue, URL, or #number)", async () => {
  const files = await collectTestFiles(testDir);
  assert.ok(files.length > 0, "no *.test.mjs files found under packages/setup-cli/test");

  const violations = [];
  let annotationCount = 0;
  for (const file of files) {
    const lines = (await readFile(file, "utf8")).split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      const kinds = annotationKinds(lines[i]);
      if (kinds.length > 0) annotationCount += 1;
      const tracked = hasTrackedReference(lines, i);
      if (kinds.includes("hard") && !tracked) {
        violations.push(`${path.relative(root, file)}:${i + 1}: ${lines[i].trim()}`);
      }
      if (kinds.includes("method") && !tracked) {
        // A method-form skip is allowed only inside a conditional wrapper
        // (for example an if/else gate a few lines above), which keeps the
        // skip conditional at runtime; a bare call is unconditional.
        const nearby = lines.slice(Math.max(0, i - 8), i).join("\n");
        if (!CONDITIONAL_CONTEXT.test(nearby)) {
          violations.push(`${path.relative(root, file)}:${i + 1}: ${lines[i].trim()}`);
        }
      }
    }
  }
  assert.deepEqual(
    violations,
    [],
    "skip annotations without a tracked reference (a comment with an issue number, the word issue, or a URL) within 6 lines above:\n"
      + violations.join("\n")
      + "\nAnnotate each skip with its tracking reference, or make the skip conditional.",
  );

  // The CI skip budget is the ceiling for source-level skips too, so a
  // runaway skip addition fails locally before it fails in CI.
  const workflow = await readFile(workflowPath, "utf8");
  const budgets = [...workflow.matchAll(/budget=(\d+)/g)].map((m) => Number(m[1]));
  assert.ok(budgets.length > 0, ".github/workflows/test.yml must declare skip budgets");
  assert.ok(
    annotationCount <= Math.min(...budgets),
    `${annotationCount} skip annotations exceed the strictest CI skip budget (${Math.min(...budgets)}) declared in .github/workflows/test.yml`,
  );
});

test("test.yml declares the 400 and 420 skip budgets and prints skip reasons", async () => {
  const workflow = await readFile(workflowPath, "utf8");
  assert.match(workflow, /budget=400/, "test.yml must declare the POSIX skip budget of 400");
  assert.match(workflow, /budget=420/, "test.yml must declare the Windows skip budget of 420");
  const budgetLine = workflow.split("\n").find((line) => line.includes("budget=420"));
  assert.ok(budgetLine, "test.yml must set budget=420");
  assert.match(budgetLine, /windows-2022/, "budget=420 must be tied to windows-2022");
  assert.match(workflow, /echo "Skip reasons:"/, "test.yml must print the section header for skip reasons");
  assert.match(workflow, /grep -E '# SKIP'/, "test.yml must grep the test log for # SKIP lines");
  assert.match(workflow, /\^# skipped \[0-9\]+/, "test.yml must extract the TAP skipped count");
  assert.match(workflow, /echo "skipped=\$skipped budget=\$budget"/, "test.yml must report the skip count against the budget");
});