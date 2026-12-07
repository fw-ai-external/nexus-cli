import assert from "node:assert/strict";
import { readFile } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, afterEach, beforeEach, describe, it } from "node:test";

import { DATA_DIRNAME } from "../../lib/system/data-dir.mjs";
import {
  addUserPathEntry,
  readTestUserPath,
  readWindowsInstallRecord,
  removeUserPathEntry,
  writeWindowsInstallRecord,
} from "../../lib/system/windows-path-env.mjs";

// NEXUS_TEST=1 makes windows-path-env.mjs use its in-memory store on every
// platform, so no test can touch the real registry. Restored in after().
const SAVED_ENV = { NEXUS_TEST: process.env.NEXUS_TEST };
process.env.NEXUS_TEST = "1";
after(() => {
  if (SAVED_ENV.NEXUS_TEST === undefined) {
    delete process.env.NEXUS_TEST;
  } else {
    process.env.NEXUS_TEST = SAVED_ENV.NEXUS_TEST;
  }
});

/** Environment keys a test must leave exactly as it found them. */
const ENV_KEYS = ["NEXUS_TEST", "LOCALAPPDATA", "HOME", "USERPROFILE", "PATH", "Path"];

/**
 * The Path entries the in-memory store holds, blank ones dropped.
 * @returns {string[]}
 */
function pathEntries() {
  return readTestUserPath()
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part !== "");
}

/**
 * Empty the in-memory Path store. The store outlives one test, so each test
 * clears it and starts from a known state.
 * @returns {Promise<void>}
 */
async function clearTestPath() {
  for (const entry of pathEntries()) {
    await removeUserPathEntry(entry);
  }
  assert.deepEqual(pathEntries(), []);
}

describe("windows-path-env", () => {
  let savedEnv;

  beforeEach(async () => {
    savedEnv = {};
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
    }
    process.env.NEXUS_TEST = "1";
    await clearTestPath();
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
  });

  it("addUserPathEntry appends once when absent", async () => {
    const dir = "C:\\Tools\\nexus\\bin";
    const first = await addUserPathEntry(dir);
    assert.equal(first.changed, true);
    assert.equal(first.value, dir);
    assert.equal(readTestUserPath(), dir);

    const second = await addUserPathEntry(dir);
    assert.equal(second.changed, false);
    assert.equal(second.value, dir);
    assert.equal(readTestUserPath(), dir);
  });

  it("case-insensitive exact match appends nothing", async () => {
    const added = await addUserPathEntry("C:\\Nexus\\bin");
    assert.equal(added.changed, true);
    const again = await addUserPathEntry("c:\\NEXUS\\Bin");
    assert.equal(again.changed, false);
    assert.equal(again.value, "C:\\Nexus\\bin", "the original spelling must survive");
    assert.deepEqual(pathEntries(), ["C:\\Nexus\\bin"]);
  });

  it("other entries keep order and value", async () => {
    const seed = ["C:\\Foo Tools\\one", "C:\\bar", "C:\\Program Files\\nodejs"];
    for (const entry of seed) {
      await addUserPathEntry(entry);
    }
    const result = await addUserPathEntry("C:\\baz");
    assert.equal(result.changed, true);
    assert.deepEqual(result.value.split(";"), [...seed, "C:\\baz"]);
    assert.deepEqual(readTestUserPath().split(";"), [...seed, "C:\\baz"]);
  });

  it("removeUserPathEntry removes only the exact entry", async () => {
    const seed = ["C:\\Foo Tools\\one", "C:\\bar", "C:\\Program Files\\nodejs", "C:\\baz"];
    for (const entry of seed) {
      await addUserPathEntry(entry);
    }
    const removed = await removeUserPathEntry("c:\\BAR");
    assert.equal(removed.changed, true);
    assert.deepEqual(removed.value.split(";"), ["C:\\Foo Tools\\one", "C:\\Program Files\\nodejs", "C:\\baz"]);

    const missing = await removeUserPathEntry("C:\\Nope");
    assert.equal(missing.changed, false);
    assert.equal(missing.value, removed.value);
    assert.deepEqual(readTestUserPath().split(";"), ["C:\\Foo Tools\\one", "C:\\Program Files\\nodejs", "C:\\baz"]);
  });

  it("record round-trips under a temp home", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "nexus-win-path-env-"));
    try {
      const home = path.join(root, "home");
      const installRoot = path.join(root, "install");
      const launcherDir = path.join(root, "bin");
      const record = {
        schemaVersion: 1,
        version: "0.12.5",
        platform: "win32",
        installRoot,
        launcherDir,
        launchers: ["nexus.cmd", "nexus.ps1"],
        pathEntry: launcherDir,
        pathEntryScope: "user",
        pathEntryAdded: true,
      };
      await writeWindowsInstallRecord(home, record);

      const file = path.join(home, DATA_DIRNAME, "windows-install.json");
      const raw = await new Promise((resolve, reject) => {
        readFile(file, "utf8", (error, text) => (error ? reject(error) : resolve(text)));
      });
      assert.ok(raw.endsWith("\n"), "the record file must end with a newline");

      assert.deepEqual(await readWindowsInstallRecord(home), record);
      assert.equal(await readWindowsInstallRecord(path.join(root, "empty")), null);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("never constructs a setx command", async () => {
    const source = await new Promise((resolve, reject) => {
      readFile(path.resolve(import.meta.dirname, "../../lib/system/windows-path-env.mjs"), "utf8", (error, text) => {
        if (error) {
          reject(error);
        } else {
          resolve(text);
        }
      });
    });
    assert.doesNotMatch(source, /["'`]setx/, "no quoted setx token may appear");
    assert.doesNotMatch(source, /spawnSync\(\s*["'`]setx/, "spawnSync must never run setx");
  });

  it("leaves the real environment unchanged", async () => {
    const before = {};
    for (const key of ENV_KEYS) {
      before[key] = process.env[key];
    }
    const added = await addUserPathEntry("C:\\Temp\\nexus\\bin");
    assert.equal(added.changed, true);
    const removed = await removeUserPathEntry("C:\\Temp\\nexus\\bin");
    assert.equal(removed.changed, true);
    assert.equal(readTestUserPath(), "", "the operations ran against the memory store");

    for (const key of ENV_KEYS) {
      assert.equal(process.env[key], before[key], `${key} changed`);
    }
  });

  it("guards every PowerShell call behind usesMemoryPathStore", async () => {
    const source = await new Promise((resolve, reject) => {
      readFile(path.resolve(import.meta.dirname, "../../lib/system/windows-path-env.mjs"), "utf8", (error, text) => {
        if (error) {
          reject(error);
        } else {
          resolve(text);
        }
      });
    });
    assert.match(source, /if \(usesMemoryPathStore\(\)\)/);
  });
});
