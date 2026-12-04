import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

// Test assertions compare stable plain-text CLI output. Do not inherit a
// developer shell's FORCE_COLOR setting (common in IDE terminals), which would
// inject ANSI escape sequences even though spawned stdout is piped.
process.env.FORCE_COLOR = "0";
process.env.NO_COLOR = "1";
// Specs that turn color back on assert exact truecolor sequences; running the
// suite from macOS Terminal.app would otherwise downsample them to 256 colors,
// and an inherited COLORTERM would defeat the Terminal.app 256-color specs.
delete process.env.TERM_PROGRAM;
delete process.env.COLORTERM;

// Default every test process to the isolated secret store. Individual
// secret-backend specs explicitly unset these and force file/null storage.
process.env.NEXUS_TEST ??= "1";
process.env.NEXUS_SECRET_STORE ??= "memory";

// A developer shell can export a real FIREWORKS_API_KEY, and every child
// inherits process.env, so a spec that expects no key would reach the live
// account. `??=` keeps a value a spec exported for its own child.
process.env.FIREWORKS_API_KEY ??= "";

// Point the persisted catalog cache at a throwaway dir for EVERY test process,
// not just the ones that import test/helpers.mjs. Catalog lookups lazy-load this
// file, so without it a spec that never touches the cache would read (and price
// from) the developer's own ~/.nexus snapshot.
process.env.NEXUS_CACHE_DIR ??= mkdtempSync(path.join(os.tmpdir(), "fc-cache-global-"));

// On Windows, harness and key-store state lives under %APPDATA% and
// %LOCALAPPDATA% (Hermes, VS Code, the file secret store), not under HOME, and
// os.homedir() follows %USERPROFILE%. A spec that swaps HOME for a temp dir
// would still read and write the developer's real profile through these, so
// every test process gets throwaway ones of its own: the runner and each
// `node --test` file worker load this preload and make a fresh profile, so
// parallel files never share one. CLI children a spec spawns don't load the
// preload and inherit that spec's profile. Specs that need a specific layout
// set them per call (isolatedProfileEnv).
if (process.platform === "win32") {
  const profile = mkdtempSync(path.join(os.tmpdir(), "fc-profile-global-"));
  process.env.USERPROFILE = profile;
  process.env.APPDATA = path.join(profile, "AppData", "Roaming");
  process.env.LOCALAPPDATA = path.join(profile, "AppData", "Local");
  mkdirSync(process.env.APPDATA, { recursive: true });
  mkdirSync(process.env.LOCALAPPDATA, { recursive: true });
}

// Preloaded via `--import` for every test process (see package.json `test`).
//
// `login --api-key` strict-verifies the key against the
// gateway's GET /verifyApiKey before storing it. Specs that spawn the real CLI
// with placeholder fw_ keys would otherwise make a live network call, so
// stand up a permissive local double (200 + identity headers for any key) and
// point the CLI at it via NEXUS_GATEWAY_URL.
//
// The double runs in a SEPARATE process (test/mock-gateway.mjs): some specs
// drive the CLI with `spawnSync`, which blocks this process's event loop, so an
// in-process server could not answer the child and it would hang.
//
// Specs that exercise verification directly (login/status/key) start their own
// mock and pass NEXUS_GATEWAY_URL per spawn, which overrides this default;
// the `if (!…)` guard also leaves any externally-set value untouched.
if (!process.env.NEXUS_GATEWAY_URL) {
  const script = path.join(path.dirname(fileURLToPath(import.meta.url)), "mock-gateway.mjs");
  const child = spawn(process.execPath, [script], { stdio: ["ignore", "pipe", "ignore"] });
  const url = await new Promise((resolve, reject) => {
    let buf = "";
    const onData = (chunk) => {
      buf += chunk;
      const match = buf.match(/^URL=(\S+)$/m);
      if (match) {
        child.stdout.off("data", onData);
        resolve(match[1]);
      }
    };
    child.stdout.on("data", onData);
    child.once("error", reject);
    child.once("exit", (code) => reject(new Error(`mock gateway exited early (code ${code})`)));
  });
  // Release the stdio pipe + child handle so they don't keep THIS process's
  // event loop alive (which would hang the test file after its tests finish).
  child.stdout.destroy();
  child.unref();
  process.env.NEXUS_GATEWAY_URL = url;
  process.env.NEXUS_GATEWAY_GRPC_WEB_URL = `${url}/web/gateway.Gateway`;
  // Don't leave the mock process running after the test process exits.
  process.on("exit", () => {
    try {
      child.kill();
    } catch {
      // best effort
    }
  });
}
