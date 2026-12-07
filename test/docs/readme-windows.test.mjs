// M15: README Windows section + uninstall help assertions.
// Reads only README.md and the uninstall help block of
// packages/setup-cli/lib/cli/commands/global.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = new URL("../..", import.meta.url);
const readme = readFileSync(fileURLToPath(new URL("README.md", root)), "utf8");
const globalSource = readFileSync(
  fileURLToPath(new URL("packages/setup-cli/lib/cli/commands/global.mjs", root)),
  "utf8",
);

// Extract the "## Windows" section: from its heading to the next "## " heading.
function windowsSection(text) {
  const start = text.indexOf("\n## Windows\n");
  assert.notEqual(start, -1, "README must contain a '## Windows' section");
  const rest = text.slice(start + 1);
  const next = rest.indexOf("\n## ", 1);
  return next === -1 ? rest : rest.slice(0, next);
}

const win = windowsSection(readme);

// Troubleshooting subsection text inside the Windows section.
function troubleshootingSubsection(section) {
  const start = section.indexOf("### Troubleshooting");
  assert.notEqual(start, -1, "Windows section must contain '### Troubleshooting'");
  const rest = section.slice(start + "### Troubleshooting".length);
  const nextHeading = rest.search(/\n#{2,3} /);
  return nextHeading === -1 ? rest : rest.slice(0, nextHeading);
}

const trouble = troubleshootingSubsection(win);

// Table rows (skip the header and the |---| separator row).
const troubleRows = trouble
  .split("\n")
  .filter((line) => line.trimStart().startsWith("|"))
  .filter((line) => !/^\s*\|[-\s|:]+\|\s*$/.test(line))
  .filter((line) => !/Symptom.*Action/i.test(line));

test("README Windows section names the six subsections", () => {
  for (const name of [
    "Requirements",
    "Install",
    "Verify",
    "Update",
    "Uninstall",
    "Troubleshooting",
  ]) {
    assert.match(
      win,
      new RegExp(`^### ${name}$`, "m"),
      `Windows section must have a '### ${name}' subsection`,
    );
  }
});

test("README gives no Git Bash install path and no curl | bash for Windows", () => {
  // No line may instruct installing via Git Bash. Mentions of Git Bash are
  // allowed only as a prohibition (e.g., "Do not use Git Bash").
  // Match "Git Bash" as a shell name only; ".git bash <" in a URL is not it.
  const bashLines = readme
    .split("\n")
    .filter((line) => /(^|[^.\w-])git\s+bash\b/i.test(line));
  for (const line of bashLines) {
    assert.match(
      line,
      /do not|don't|never|not (?:use|run|install)/i,
      `Git Bash mention must be a prohibition, found: ${line.trim()}`,
    );
  }
  // No "curl ... | bash" style install line for Windows.
  const curlPipe = win
    .split("\n")
    .filter((line) => /curl\b[^\n|]*\|\s*(?:ba|z|da)?sh\b/.test(line));
  assert.deepEqual(
    curlPipe,
    [],
    "Windows section must not contain a curl | bash install line",
  );
});

test("Troubleshooting has one named action per documented limit", () => {
  const limits = [
    {
      name: "inherited ACL",
      match: (line) => /inherit/i.test(line),
      action: (line) => /Get-Acl/.test(line),
    },
    {
      name: "App-Bound Encryption v20",
      match: (line) => /App-Bound Encryption v20/.test(line),
      action: (line) => /nexus login/.test(line),
    },
    {
      name: "PowerShell 5.1 removal",
      match: (line) => /5\.1/.test(line),
      action: (line) => /Restore|Optional features/i.test(line),
    },
    {
      name: "port 18000",
      match: (line) => /18000/.test(line),
      action: (line) => /netsh/.test(line),
    },
    {
      name: "long paths",
      match: (line) => /too long|LongPathsEnabled/i.test(line),
      action: (line) => /\bSet\b/.test(line),
    },
    {
      name: "spaces or non-ASCII profile",
      match: (line) => /non-ASCII/i.test(line),
      action: (line) => /Quote|--home/i.test(line),
    },
    {
      name: "OneDrive",
      match: (line) => /OneDrive/.test(line),
      action: (line) => /Pause/i.test(line),
    },
  ];
  for (const limit of limits) {
    const rows = troubleRows.filter((line) => limit.match(line));
    assert.equal(
      rows.length,
      1,
      `Troubleshooting must have exactly one entry for "${limit.name}" (found ${rows.length})`,
    );
    assert.ok(
      limit.action(rows[0]),
      `Troubleshooting entry for "${limit.name}" must name a concrete action`,
    );
  }
});

test("README states the durable install root did not move", () => {
  assert.match(
    readme,
    /install root does not change on Windows/i,
    "README must state the install root does not change on Windows",
  );
  assert.ok(
    readme.includes("%USERPROFILE%\\.nexus\\cli"),
    "README must keep the install root as %USERPROFILE%\\.nexus\\cli",
  );
});

test("README covers SmartScreen, Mark-of-the-Web, Unblock-File, ExecutionPolicy", () => {
  for (const token of [
    "SmartScreen",
    "Mark-of-the-Web",
    "Unblock-File",
    "ExecutionPolicy",
  ]) {
    assert.ok(readme.includes(token), `README must mention ${token}`);
  }
});

test("uninstall help documents --force-cleanup and the proven-blocker refusal", () => {
  // Source assertion (allowed): the help is platform-gated on win32, and the
  // test runs from the repo source anyway.
  const start = globalSource.indexOf("uninstall: helpLines(");
  assert.notEqual(start, -1, "global.mjs must define uninstall help");
  const end = globalSource.indexOf("update: helpLines(", start);
  assert.notEqual(end, -1, "uninstall help block must be delimited");
  const block = globalSource.slice(start, end);
  assert.ok(
    block.includes("--force-cleanup"),
    "uninstall help must document --force-cleanup",
  );
  assert.match(
    block,
    /proven blocker still refuses/i,
    "uninstall help must state a proven blocker still refuses",
  );
});