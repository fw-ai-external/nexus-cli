// M7.A7/M7.A8: on win32, `nexus claude on` writes exactly one marker block to
// the current-user PowerShell profile and never creates an rc file; `off`
// removes only that block and leaves every other profile line byte-identical.
// The profile path is injected through NEXUS_POWERSHELL_PROFILE_PATH so the
// tests never touch the real profile, and no pwsh/powershell resolution runs.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { FW_CLAUDE_KEY, runCli } from "../../helpers.mjs";
import { buildServerlessCatalogSnapshot } from "../../../lib/fireworks/models.mjs";
import {
  cacheServerlessCatalogSnapshot,
  setServerlessCatalogSnapshot,
} from "../../../lib/fireworks/serverless-catalog-cache.mjs";

const PROFILE_CONTENT = "alpha\r\nbeta\r\n";
const NO_KEY_ENV = { ANTHROPIC_API_KEY: "", ANTHROPIC_AUTH_TOKEN: "" };

// Alias-bearing rows the spawned `on` resolves labels/pricing from; a fresh
// snapshot keeps `on` off the network (same seed cli-commands uses).
const ON_CATALOG_ROWS = [
  {
    id: "accounts/fireworks/models/glm-5p3",
    display_name: "GLM 5.3",
    serverless_mode: "standard",
    aliases: ["accounts/fireworks/routers/glm-latest"],
  },
  {
    id: "accounts/fireworks/models/glm-5p3-flash",
    display_name: "GLM 5.3 Flash",
    serverless_mode: "standard",
    aliases: ["accounts/fireworks/routers/glm-flash-latest"],
    input_modalities: ["text", "image"],
  },
];

/** Persist the catalog snapshot to `home`'s scoped cache for the CLI child. */
function seedOnCatalog(home) {
  const prevHome = process.env.HOME;
  process.env.HOME = home;
  try {
    cacheServerlessCatalogSnapshot(buildServerlessCatalogSnapshot(ON_CATALOG_ROWS));
  } finally {
    process.env.HOME = prevHome;
    setServerlessCatalogSnapshot(null);
  }
}

function countBlocks(raw) {
  const begin = (raw.match(/# >>> nexus >>>/g) ?? []).length;
  const end = (raw.match(/# <<< nexus <<</g) ?? []).length;
  assert.equal(begin, end, "unbalanced markers in profile");
  return begin;
}

describe("claude on/off PowerShell profile", {
  skip: process.platform !== "win32" && "M7.A7/A8 covers the win32 PowerShell profile",
}, () => {
  it("on writes one block, a second on stays at one, off removes only the block", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "fc-claude-ps-"));
    const profilePath = path.join(home, "Documents", "PowerShell", "profile.ps1");
    try {
      seedOnCatalog(home);
      await mkdir(path.dirname(profilePath), { recursive: true });
      await writeFile(profilePath, PROFILE_CONTENT, "utf8");
      const env = { ...NO_KEY_ENV, NEXUS_POWERSHELL_PROFILE_PATH: profilePath };

      const login = await runCli(["login", "--api-key", FW_CLAUDE_KEY], { home, env });
      assert.equal(login.code, 0, login.stderr);

      const on1 = await runCli(["claude", "on"], { home, env });
      assert.equal(on1.code, 0, on1.stderr);
      const afterOn1 = await readFile(profilePath, "utf8");
      assert.equal(countBlocks(afterOn1), 1, "first on writes one block");
      assert.ok(afterOn1.startsWith(PROFILE_CONTENT), "existing lines stay ahead of the block");
      assert.ok(afterOn1.includes("key export --stored-only"));
      assert.ok(!afterOn1.includes(FW_CLAUDE_KEY), "the profile stores no key literal");

      // M7.A7: win32 never writes an rc file.
      for (const name of [".zshrc", ".bashrc", ".bash_profile"]) {
        assert.equal(existsSync(path.join(home, name)), false, `on created ${name}`);
      }

      const on2 = await runCli(["claude", "on"], { home, env });
      assert.equal(on2.code, 0, on2.stderr);
      assert.equal(countBlocks(await readFile(profilePath, "utf8")), 1, "second on still leaves one block");

      const off = await runCli(["claude", "off"], { home, env });
      assert.equal(off.code, 0, off.stderr);

      // M7.A8: off removes only the block; the other lines are byte-identical.
      assert.equal(await readFile(profilePath, "utf8"), PROFILE_CONTENT);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});