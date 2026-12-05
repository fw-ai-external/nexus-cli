import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  POWERSHELL_HOOK_BEGIN,
  POWERSHELL_HOOK_END,
  installPowerShellHook,
  powershellHookBlock,
  removePowerShellHook,
  resolvePowerShellProfilePath,
  stripPowerShellHookBlock,
} from "../../lib/io/powershell-profile.mjs";

const profileFor = (home) => path.join(home, "Documents", "PowerShell", "profile.ps1");

describe("powershell-profile", () => {
  it("writes the hook block into the current-user profile", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-ps-hook-"));
    const profilePath = profileFor(home);
    try {
      const result = await installPowerShellHook(home, { profilePath });
      assert.equal(result.profilePath, profilePath);
      assert.equal(result.source, "explicit");
      const raw = await readFile(profilePath, "utf8");
      assert.ok(raw.includes(POWERSHELL_HOOK_BEGIN));
      assert.ok(raw.includes(POWERSHELL_HOOK_END));
      assert.ok(raw.includes('$node = "C:\\Program Files\\nodejs\\node.exe"'));
      assert.ok(raw.includes("FIREWORKS_API_KEY"));
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("leaves exactly one block after a second run", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-ps-hook-twice-"));
    const profilePath = profileFor(home);
    try {
      await installPowerShellHook(home, { profilePath });
      await installPowerShellHook(home, { profilePath });
      const raw = await readFile(profilePath, "utf8");
      assert.equal((raw.match(/# >>> nexus >>>/g) ?? []).length, 1);
      assert.equal((raw.match(/# <<< nexus <<</g) ?? []).length, 1);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("removal removes only the block and keeps other lines byte-identical", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-ps-hook-remove-"));
    const profilePath = profileFor(home);
    await mkdir(path.dirname(profilePath), { recursive: true });
    try {
      await writeFile(profilePath, "alpha\r\nbeta\r\n");
      await installPowerShellHook(home, { profilePath });
      assert.equal(await removePowerShellHook(home, { profilePath }), true);
      assert.equal(await readFile(profilePath, "utf8"), "alpha\r\nbeta\r\n");
      assert.equal(await removePowerShellHook(home, { profilePath }), false);

      await writeFile(profilePath, "alpha");
      await installPowerShellHook(home, { profilePath });
      assert.equal(await removePowerShellHook(home, { profilePath }), true);
      const after = await readFile(profilePath, "utf8");
      assert.equal(after, "alpha\n");
      assert.doesNotMatch(after, /nexus/);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("emits the documented marker and command form", () => {
    const block = powershellHookBlock("/tmp/home");
    assert.ok(block.startsWith("# >>> nexus >>>\n"));
    assert.ok(block.endsWith("# <<< nexus <<<\n"));
    assert.ok(block.includes('$node = "C:\\Program Files\\nodejs\\node.exe"\n'));
    assert.ok(
      block.includes(
        "if (-not (Test-Path -LiteralPath $node)) { $node = (Get-Command node.exe -ErrorAction SilentlyContinue).Source }",
      ),
    );
    assert.match(
      block,
      /if \(\$node\) \{ \$env:FIREWORKS_API_KEY = & \$node "[^"]*" --home "[^"]*" key export --stored-only 2>\$null \}/,
    );
    assert.ok(block.includes('--home "/tmp/home"'));
    assert.equal(
      stripPowerShellHookBlock("a\r\n# >>> nexus >>>\r\nx\r\n# <<< nexus <<<\r\nb\r\n"),
      "a\r\nb\r\n",
    );
  });

  it("never stores a key literal and never uses setx", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-ps-hook-key-"));
    const profilePath = profileFor(home);
    try {
      await installPowerShellHook(home, { profilePath });
      const raw = await readFile(profilePath, "utf8");
      assert.doesNotMatch(raw, /fw_/);
      assert.doesNotMatch(raw, /setx/i);
      assert.ok(raw.includes("key export --stored-only"));
      const block = powershellHookBlock(home);
      assert.doesNotMatch(block, /fw_/);
      assert.doesNotMatch(block, /setx/i);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("resolvePowerShellProfilePath honors an explicit override", async () => {
    const resolved = await resolvePowerShellProfilePath({ profilePath: "X:\\p.ps1" });
    assert.deepEqual(resolved, { profilePath: "X:\\p.ps1", source: "explicit" });
  });
});