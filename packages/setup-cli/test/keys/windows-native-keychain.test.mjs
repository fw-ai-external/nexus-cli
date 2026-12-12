import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const SETUP_DIR = fileURLToPath(new URL("../../", import.meta.url));

describe("Windows key store with an empty PATH", () => {
  // The key exporter leaves PATH empty on Windows when C:\Windows has no
  // PowerShell (bin/nexus-key-export.mjs, trustedWindowsKeyStorePath). This
  // runs cross-keychain's real backend detection and Nexus's real export as
  // on Windows (process.platform faked), with @napi-rs/keyring stubbed by a
  // loader hook, since its Windows binary can't load here.
  it("detects the native Credential Manager backend and reads the key through it, with no PowerShell", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "fc-win-native-"));
    try {
      const stub = path.join(dir, "keyring-stub.mjs");
      await writeFile(stub, [
        "export class Entry {",
        "  constructor(service, account) { this.target = `${service}/${account}`; }",
        "  getPassword() { (globalThis.__reads ??= []).push(this.target); return 'fw_example_native_read_0000'; }",
        "  setPassword() {}",
        "  deletePassword() { return true; }",
        "}",
      ].join("\n"));
      const hooks = path.join(dir, "hooks.mjs");
      await writeFile(hooks, [
        "export async function resolve(specifier, context, next) {",
        `  if (specifier === "@napi-rs/keyring") return { url: ${JSON.stringify(pathToFileURL(stub).href)}, shortCircuit: true };`,
        "  return next(specifier, context);",
        "}",
      ].join("\n"));
      const register = path.join(dir, "register.mjs");
      await writeFile(register, `import { register } from "node:module";\nregister(${JSON.stringify(pathToFileURL(hooks).href)});\n`);
      const child = path.join(dir, "child.mjs");
      await writeFile(child, [
        "Object.defineProperty(process, 'platform', { value: 'win32' });",
        "process.env.PATH = '';",
        `const ck = await import(${JSON.stringify(pathToFileURL(path.join(SETUP_DIR, "node_modules/cross-keychain/dist/index.js")).href)});`,
        "const backends = (await ck.listBackends()).map((b) => b.id);",
        "const chosen = (await ck.getKeyring()).id;",
        `const { exportFireworksApiKey } = await import(${JSON.stringify(pathToFileURL(path.join(SETUP_DIR, "lib/keys/export-key.mjs")).href)});`,
        "const key = await exportFireworksApiKey(process.env.HOME, { storedOnly: true });",
        "process.stdout.write(JSON.stringify({ backends, chosen, key, reads: globalThis.__reads }));",
      ].join("\n"));
      const home = path.join(dir, "home");
      await mkdir(home);
      const out = await new Promise((resolve, reject) => {
        execFile(process.execPath, ["--import", register, child], {
          // Only what the exporter leaves: no PATH, no key store overrides.
          env: { HOME: home, LOCALAPPDATA: path.join(home, "AppData", "Local") },
          timeout: 30_000,
        }, (error, stdout, stderr) => (error ? reject(new Error(`${error.message}\n${stderr}`)) : resolve(stdout)));
      });
      const result = JSON.parse(out);
      assert.ok(result.backends.includes("native-windows"), JSON.stringify(result.backends));
      assert.ok(!result.backends.includes("windows"), "the PowerShell backend reports unsupported without PATH, and detection goes on");
      assert.equal(result.chosen, "native-windows");
      assert.equal(result.key, "fw_example_native_read_0000");
      assert.deepEqual(result.reads, ["FireworksAI/fireworks-api-key"], "read through the native Entry");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
