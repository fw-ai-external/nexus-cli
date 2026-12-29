// Shared fixtures for the deepseek-*.test.mjs suites.
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before } from "node:test";
import {
  deepseekNexusProfile,
  deepseekSettingsPath,
  readDeepseekProfilePatch,
} from "../../../lib/harnesses/deepseek/core.mjs";
import { runFireconnect as invokeNexus } from "../../helpers.mjs";

export const tmpRoot = await realpath(os.tmpdir());

export function runFireconnect(args, env) {
  return invokeNexus(args, {
    ...env,
    HERMES_HOME: path.join(env.HOME, ".hermes"),
    COPILOT_HOME: path.join(env.HOME, ".copilot"),
    COPILOT_PROVIDERS_CONFIG: "",
  });
}

export function mockAccountHomeOptions(home) {
  const source = `import os from "node:os"; os.userInfo = () => ({ homedir: ${JSON.stringify(home)} });`;
  return `--import=data:text/javascript,${encodeURIComponent(source)}`;
}

export async function mockPosixLaunchOptions(root, home) {
  const runtime = path.join(root, "runtime", "node");
  await mkdir(path.dirname(runtime));
  const hostNode = "'" + process.execPath.replaceAll("'", "'\\''") + "'";
  await writeFile(runtime, `#!/bin/sh\nexec ${hostNode} "$@"\n`, { mode: 0o700 });
  const source = `
    import os from "node:os";
    import fs from "node:fs/promises";
    import path from "node:path";
    import childProcess from "node:child_process";
    import { syncBuiltinESMExports } from "node:module";
    os.userInfo = () => ({ homedir: ${JSON.stringify(home)} });
    process.execPath = ${JSON.stringify(runtime)};
    const ancestors = new Set();
    for (let dir = path.dirname(${JSON.stringify(root)}); ; dir = path.dirname(dir)) {
      ancestors.add(dir);
      if (dir === path.dirname(dir)) break;
    }
    const lstat = fs.lstat;
    fs.lstat = async (file, options) => {
      const info = await lstat(file, options);
      if (ancestors.has(file) && info.isDirectory()) {
        info.uid = 0;
        info.mode = (info.mode & ~0o7777) | 0o1777;
      }
      return info;
    };
    const execFile = childProcess.execFile;
    childProcess.execFile = (command, args, options, callback) => {
      if (command !== "/bin/ls" || args[0] !== "-lbde") return execFile(command, args, options, callback);
      const local = args.slice(1).filter(file => !ancestors.has(file));
      const outside = "drwxrwxrwt 1 root wheel 0 Jan 1 00:00 test-ancestor\\n".repeat(args.length - 1 - local.length);
      if (!local.length) return callback(null, outside, "");
      return execFile(command, [args[0], ...local], options, (error, stdout, stderr) =>
        callback(error, outside + stdout, stderr));
    };
    syncBuiltinESMExports();
  `;
  return `--import=data:text/javascript,${encodeURIComponent(source)}`;
}

export async function writeLaunchPackage(bin, source = "", { link = path.join(bin, "dsh") } = {}) {
  const script = path.join(bin, "..", "lib", "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js");
  await mkdir(path.dirname(script), { recursive: true });
  await writeFile(script, source, { mode: 0o700 });
  await writeFile(path.resolve(script, "../../package.json"), "{}\n");
  await symlink(path.relative(path.dirname(link), script), link);
  return script;
}

export async function withLaunchRuntime(t, root) {
  const runtime = path.join(root, "test-runtime");
  await mkdir(runtime);
  const execPath = path.join(runtime, "node");
  await writeFile(execPath, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  const original = Object.getOwnPropertyDescriptor(process, "execPath");
  Object.defineProperty(process, "execPath", { ...original, value: execPath });
  t.after(() => Object.defineProperty(process, "execPath", original));
}

const isolatedEnv = ["HOME", "HERMES_HOME", "COPILOT_HOME", "COPILOT_PROVIDERS_CONFIG", "DSH_HOME"];

// Points HOME at a throwaway directory for the whole file and restores the
// environment afterwards. Call once at the top level of each suite; returns a
// getter for that suite's directory.
export function isolateDeepseekTestHome() {
  const originalEnv = Object.fromEntries(isolatedEnv.map((name) => [name, process.env[name]]));
  let home;
  before(async () => {
    home = await mkdtemp(path.join(tmpRoot, "nexus-deepseek-test-home-"));
    for (const name of isolatedEnv) delete process.env[name];
    process.env.HOME = home;
  });
  after(async () => {
    for (const name of isolatedEnv) {
      if (originalEnv[name] === undefined) delete process.env[name];
      else process.env[name] = originalEnv[name];
    }
    if (home) await rm(home, { recursive: true, force: true });
  });
  return () => home;
}

export async function readProfileConfig(home, id) {
  const { entries } = await readDeepseekProfilePatch(deepseekNexusProfile(deepseekSettingsPath(home)).patchPath);
  return entries.find((entry) => entry.id === id).config;
}

export async function profileSettings(home) {
  const { entries } = await readDeepseekProfilePatch(deepseekNexusProfile(deepseekSettingsPath(home)).patchPath);
  return Object.fromEntries(entries.map((entry) => [entry.id, entry.config]));
}
