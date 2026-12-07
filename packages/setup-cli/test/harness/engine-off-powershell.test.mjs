// The win32 teardown branch in `engineOff` is gated on `process.platform`, and CI
// runners are not Windows, so the tests below fake the platform value.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { HARNESS } from "../../lib/harness/id.mjs";
import { engineOff } from "../../lib/harness/engine.mjs";
import {
  POWERSHELL_HOOK_BEGIN,
  POWERSHELL_HOOK_END,
  removePowerShellHook,
  resolvePowerShellProfilePath,
} from "../../lib/io/powershell-profile.mjs";

const profile = {
  id: HARNESS.CLAUDE,
  envHookOff: false,
  paths: () => ({}),
  disable: async () => "stripped",
};

const BLOCKED = "# user line\r\n" + POWERSHELL_HOOK_BEGIN + "\r\n$env:X = 1\r\n"
  + POWERSHELL_HOOK_END + "\r\n# other line\r\n";

/**
 * Run `body` with a hermetic temp home and a faked platform.
 * @param {string} platform value for process.platform
 * @param {(home: string) => Promise<void>} body
 */
async function withFakeHome(platform, body) {
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
  const saved = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    SHELL: process.env.SHELL,
    ZSH_VERSION: process.env.ZSH_VERSION,
    BASH_VERSION: process.env.BASH_VERSION,
  };
  const home = await mkdtemp(path.join(os.tmpdir(), "fc-engine-off-ps-"));
  Object.defineProperty(process, "platform", {
    value: platform,
    configurable: true,
    enumerable: descriptor ? descriptor.enumerable : true,
  });
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  delete process.env.SHELL;
  delete process.env.ZSH_VERSION;
  delete process.env.BASH_VERSION;
  try {
    await body(home);
  } finally {
    if (descriptor) Object.defineProperty(process, "platform", descriptor);
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(home, { recursive: true, force: true });
  }
}

describe("engineOff win32 PowerShell teardown", () => {
  it("removes the managed block on win32", async () => {
    await withFakeHome("win32", async (home) => {
      const { profilePath } = await resolvePowerShellProfilePath();
      // Loud failure if resolution ever escapes the temp home again.
      assert.ok(profilePath.startsWith(home), `resolved outside temp home: ${profilePath}`);
      await mkdir(path.dirname(profilePath), { recursive: true });
      await writeFile(profilePath, BLOCKED);

      await engineOff(profile, { home, quiet: true });

      const raw = await readFile(profilePath, "utf8");
      assert.ok(!raw.includes(POWERSHELL_HOOK_BEGIN));
      assert.ok(!raw.includes(POWERSHELL_HOOK_END));
      assert.ok(raw.includes("# user line"));
      assert.ok(raw.includes("# other line"));
      assert.equal(await removePowerShellHook(home), false);
    });
  });

  // Faking `linux` on a Windows host also fakes it for the private-file writer,
  // which then opens a Windows path with POSIX `O_NOFOLLOW | O_DIRECTORY` and
  // throws. The assertion still runs, for real, on POSIX CI.
  it("never reaches it on POSIX", { skip: process.platform === "win32" && "faking linux on a Windows host breaks the private-file writer" }, async () => {
    await withFakeHome("linux", async (home) => {
      const { profilePath } = await resolvePowerShellProfilePath();
      assert.ok(profilePath.startsWith(home), `resolved outside temp home: ${profilePath}`);
      await mkdir(path.dirname(profilePath), { recursive: true });
      await writeFile(profilePath, BLOCKED);

      await engineOff(profile, { home, quiet: true });

      assert.equal(await readFile(profilePath, "utf8"), BLOCKED);
    });
  });
});