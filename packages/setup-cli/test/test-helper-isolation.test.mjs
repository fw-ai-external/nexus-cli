import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runFireconnect } from "./helpers.mjs";
import { GIT_BASH_DEFAULT, gitBashDir } from "./platform.mjs";

describe("runFireconnect HOME isolation", () => {
  it("never runs the CLI against the inherited HOME when the caller passes none", async () => {
    // Stand in for a developer's home with a pre-rename install: any command
    // run there migrates ~/.fireconnect to ~/.nexus and rewrites launchers.
    const devHome = await mkdtemp(path.join(os.tmpdir(), "fc-dev-home-"));
    const savedHome = process.env.HOME;
    try {
      await mkdir(path.join(devHome, ".fireconnect", "claude"), { recursive: true });
      await writeFile(path.join(devHome, ".fireconnect", "config.json"), "{}\n");
      process.env.HOME = devHome;

      const { code } = await runFireconnect(["help"], { NO_COLOR: "1" });
      assert.equal(code, 0);

      const legacy = await lstat(path.join(devHome, ".fireconnect"));
      assert.ok(legacy.isDirectory() && !legacy.isSymbolicLink(), "~/.fireconnect was migrated");
      assert.equal(await readFile(path.join(devHome, ".fireconnect", "config.json"), "utf8"), "{}\n");
      await assert.rejects(lstat(path.join(devHome, ".nexus")), /ENOENT/);
    } finally {
      process.env.HOME = savedHome;
      await rm(devHome, { recursive: true, force: true });
    }
  });
});

describe("gitBashDir", () => {
  it("finds Git Bash from PATH or from the Git install a git.exe belongs to", () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "git-bash-dir-"));
    try {
      const file = (...parts) => {
        mkdirSync(path.join(root, ...parts.slice(0, -1)), { recursive: true });
        writeFileSync(path.join(root, ...parts), "");
      };
      // Git's default install: `cmd` on PATH, bash in both `bin` and `usr\bin`.
      file("git", "cmd", "git.exe");
      file("git", "bin", "bash.exe");
      file("git", "usr", "bin", "bash.exe");
      file("git", "usr", "bin", "tar.exe");
      const cmd = path.join(root, "git", "cmd");
      assert.equal(gitBashDir({ PATH: `"${cmd}"` }), path.join(root, "git", "usr", "bin"), "usr\\bin, with the coreutils, wins");
      // git.exe under mingw64\bin resolves to the same install.
      file("other", "mingw64", "bin", "git.exe");
      file("other", "usr", "bin", "bash.exe");
      assert.equal(gitBashDir({ Path: path.join(root, "other", "mingw64", "bin") }), path.join(root, "other", "usr", "bin"));
      // `<Git>\bin` on PATH has bash but no coreutils: its sibling `usr\bin` wins.
      assert.equal(gitBashDir({ PATH: `${cmd};${path.join(root, "git", "bin")}` }), path.join(root, "git", "usr", "bin"));
      assert.equal(gitBashDir({ PATH: path.join(root, "git", "bin") }), path.join(root, "git", "usr", "bin"));
      // A complete bash on PATH is used as is, and so is a lone bash with no Git around it.
      assert.equal(gitBashDir({ PATH: `${path.join(root, "git", "bin")};${path.join(root, "git", "usr", "bin")}` }), path.join(root, "git", "usr", "bin"));
      file("lone", "bash.exe");
      assert.equal(gitBashDir({ PATH: path.join(root, "lone") }), path.join(root, "lone"));
      // Nothing on PATH: Git's default location if bash is there, else "" so
      // the installer specs skip instead of failing to spawn.
      const atDefault = existsSync(path.join(GIT_BASH_DEFAULT, "bash.exe"));
      assert.equal(gitBashDir({ PATH: "" }), atDefault ? GIT_BASH_DEFAULT : "");
      assert.equal(gitBashDir({ PATH: path.join(root, "nothing-here") }), atDefault ? GIT_BASH_DEFAULT : "");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
