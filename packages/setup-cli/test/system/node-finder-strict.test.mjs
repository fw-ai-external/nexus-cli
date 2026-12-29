import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { describe, it } from "node:test";

import {
  LEGACY_NODE_FINDER_STRICT_ONE_LINE_SCRIPT,
  NODE_FINDER_SCRIPT,
  NODE_FINDER_SHELL,
  NODE_FINDER_STRICT_ONE_LINE_SCRIPT,
  NODE_FINDER_STRICT_SCRIPT,
  isKnownStrictOneLineFinderScript,
  isNodeBinary,
  isNodeBinaryName,
  nodeFinderArgv,
  nodeFinderStrictHasNode,
  parseNodeFinderArgv,
} from "../../lib/system/node-finder.mjs";

const run = (command, args, env, cwd) => new Promise((resolve) => {
  execFile(command, args, { env, cwd }, (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout: String(stdout), stderr: String(stderr) }));
});

describe("strict node finder (Claude Code's key helper)", () => {
  it("is chosen with strict, reads as Nexus's finder, and leaves Codex's script as it was", () => {
    const strict = nodeFinderArgv("/usr/bin/node", ["/x/nexus-key-export.mjs"], { platform: "linux", strict: true });
    assert.equal(strict.args[1], NODE_FINDER_STRICT_SCRIPT);
    assert.deepEqual(parseNodeFinderArgv(strict.command, strict.args), { node: "/usr/bin/node", args: ["/x/nexus-key-export.mjs"] });
    assert.equal(nodeFinderArgv("/usr/bin/node", [], { platform: "linux" }).args[1], NODE_FINDER_SCRIPT);
    assert.notEqual(NODE_FINDER_SCRIPT, NODE_FINDER_STRICT_SCRIPT);
  });

  it("runs the recorded Node, falls back only under --home and to the system's, and never to a session variable's", { skip: process.platform === "win32" }, async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "fc-node-finder-strict-"));
    const realNode = process.execPath;
    const probeFile = path.join(dir, "probe.mjs");
    await writeFile(probeFile, "process.stdout.write('ran:' + process.argv.slice(2).join(','));\n");
    const home = path.join(dir, "home");
    await mkdir(home);
    const probe = (h) => [probeFile, "--home", h, "a b", "c"];
    const expected = (h) => `ran:--home,${h},a b,c`;
    const argv = (node, args) => nodeFinderArgv(node, args, { platform: "linux", strict: true });
    const fast = await run(...Object.values(argv(realNode, probe(home))), { HOME: dir, PATH: "/usr/bin:/bin" });
    assert.equal(fast.code, 0, fast.stderr);
    assert.equal(fast.stdout, expected(home), "arguments pass through untouched");

    // The recorded Node is gone: nvm's versions under --home are searched. A
    // Node too old for Nexus (a fake that fails the version check and prints)
    // is skipped silently, and the chosen one leaves a marker.
    const removed = path.join(dir, "removed/v20.0.0/bin/node");
    await mkdir(path.join(home, ".nvm/versions/node/v20.0.0/bin"), { recursive: true });
    await writeFile(path.join(home, ".nvm/versions/node/v20.0.0/bin/node"), "#!/bin/sh\necho fake-node-output\nexit 1\n", { mode: 0o755 });
    const nvmBin = path.join(home, ".nvm/versions/node/v24.0.0/bin");
    await mkdir(nvmBin, { recursive: true });
    const marker = path.join(dir, "nvm-node-ran");
    await writeFile(path.join(nvmBin, "node"), `#!/bin/sh\nprintf x >> ${JSON.stringify(marker)}\nexec ${JSON.stringify(realNode)} "$@"\n`, { mode: 0o755 });
    const emptyBin = path.join(dir, "empty-bin");
    await mkdir(emptyBin);
    const gone = argv(removed, probe(home));
    const viaNvm = await run(gone.command, gone.args, { HOME: path.join(dir, "elsewhere"), PATH: emptyBin });
    assert.equal(viaNvm.code, 0, viaNvm.stderr);
    assert.equal(viaNvm.stdout, expected(home));
    assert.equal(await readFile(marker, "utf8"), "xx", "nvm's Node passed the version check, then ran the command");

    // The same script with its fixed install locations pointed at missing
    // paths, so the rest runs on hosts that have a system Node.
    let isolated = NODE_FINDER_STRICT_SCRIPT;
    for (const file of ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"]) {
      assert.ok(isolated.includes(` ${file}`), `${file} is a fallback`);
      isolated = isolated.replace(` ${file}`, ` ${path.join(dir, "missing", file)}`);
    }
    const empty = path.join(dir, "empty");
    await mkdir(empty);
    const none = await run(NODE_FINDER_SHELL, ["-c", isolated, removed, ...probe(empty)], { HOME: empty, PATH: emptyBin });
    assert.equal(none.code, 127);
    assert.equal(none.stdout, "", "nothing on stdout, where the key would go");
    assert.match(none.stderr, /no Node\.js 22\+ found/);

    // PATH (absolute or relative), HOME and NVM_DIR pointing into a workspace
    // are never searched, nor Volta/asdf/mise shims; without --home there is
    // no per-user place at all.
    const workspace = path.join(dir, "workspace");
    const planted = path.join(dir, "planted-node-ran");
    const plant = `#!/bin/sh\nprintf x >> ${JSON.stringify(planted)}\nexec ${JSON.stringify(realNode)} "$@"\n`;
    for (const sub of ["", "bin", ".nvm/versions/node/v24.0.0/bin", "versions/node/v24.0.0/bin", ".volta/bin", ".asdf/shims", ".local/share/mise/shims"]) {
      await mkdir(path.join(workspace, sub), { recursive: true });
      await writeFile(path.join(workspace, sub, "node"), plant, { mode: 0o755 });
    }
    const hostileEnv = { HOME: workspace, PATH: `.:${path.join(workspace, "bin")}:${emptyBin}`, NVM_DIR: workspace };
    for (const args of [probe(empty), [probeFile, "a b", "c"], [probeFile, "--home", "relative", "c"]]) {
      const hostile = await run(NODE_FINDER_SHELL, ["-c", isolated, removed, ...args], hostileEnv, workspace);
      assert.equal(hostile.code, 127, `${args.join(" ")}: ${hostile.stderr}`);
      assert.equal(hostile.stdout, "");
    }
    const shims = await run(NODE_FINDER_SHELL, ["-c", isolated, removed, ...probe(workspace)], { HOME: empty, PATH: emptyBin }, workspace);
    assert.equal(shims.stdout, expected(workspace), "nvm under --home runs");
    await writeFile(planted, "");
    await mkdir(path.join(dir, "only-shims"));
    for (const sub of [".volta/bin", ".asdf/shims", ".local/share/mise/shims"]) {
      await mkdir(path.join(dir, "only-shims", sub), { recursive: true });
      await writeFile(path.join(dir, "only-shims", sub, "node"), plant, { mode: 0o755 });
    }
    const noShims = await run(NODE_FINDER_SHELL, ["-c", isolated, removed, ...probe(path.join(dir, "only-shims"))], { HOME: empty, PATH: emptyBin });
    assert.equal(noShims.code, 127, "Volta, asdf and mise shims aren't used");
  });

  it("has a one-line form for Factory Droid that runs the same way", { skip: process.platform === "win32" }, async () => {
    assert.doesNotMatch(NODE_FINDER_STRICT_ONE_LINE_SCRIPT, /[\r\n]/);
    const oneLine = nodeFinderArgv("/usr/bin/node", ["/x/nexus-key-export.mjs"], { platform: "linux", strict: true, oneLine: true });
    assert.equal(oneLine.args[1], NODE_FINDER_STRICT_ONE_LINE_SCRIPT);
    assert.deepEqual(parseNodeFinderArgv(oneLine.command, oneLine.args), { node: "/usr/bin/node", args: ["/x/nexus-key-export.mjs"] });
    // Without oneLine, the strict script Claude Code's helpers already name.
    assert.equal(nodeFinderArgv("/usr/bin/node", [], { platform: "linux", strict: true }).args[1], NODE_FINDER_STRICT_SCRIPT);

    const dir = await mkdtemp(path.join(os.tmpdir(), "fc-node-finder-one-line-"));
    const probeFile = path.join(dir, "probe.mjs");
    await writeFile(probeFile, "process.stdout.write('ran:' + (process.env.NODE_OPTIONS ?? '-') + ':' + process.argv.slice(2).join(','));\n");
    const home = path.join(dir, "home");
    await mkdir(home);
    const args = [probeFile, "--home", home, "a b"];
    const env = { HOME: dir, PATH: "/usr/bin:/bin", NODE_OPTIONS: "--no-warnings" };
    const fast = await run(NODE_FINDER_SHELL, ["-c", NODE_FINDER_STRICT_ONE_LINE_SCRIPT, process.execPath, ...args], env);
    assert.equal(fast.code, 0, fast.stderr);
    assert.equal(fast.stdout, `ran:-:--home,${home},a b`, "NODE_OPTIONS is cleared, arguments pass through");

    const nvmBin = path.join(home, ".nvm/versions/node/v24.0.0/bin");
    await mkdir(nvmBin, { recursive: true });
    await writeFile(path.join(nvmBin, "node"), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} "$@"\n`, { mode: 0o755 });
    const viaNvm = await run(NODE_FINDER_SHELL, ["-c", NODE_FINDER_STRICT_ONE_LINE_SCRIPT, path.join(dir, "gone/node"), ...args], { HOME: dir, PATH: dir });
    assert.equal(viaNvm.code, 0, viaNvm.stderr);
    assert.equal(viaNvm.stdout, `ran:-:--home,${home},a b`);
  });

  it("nodeFinderStrictHasNode checks the recorded Node, nvm and fnm under --home, and the fixed locations by file only", () => {
    const has = (files, args, dirs = {}) => nodeFinderStrictHasNode("/gone/node", {
      args,
      isExecutable: (file) => files.includes(file),
      listDir: (dir) => {
        if (dirs[dir]) return dirs[dir];
        throw new Error("ENOENT");
      },
    });
    const withHome = ["/opt/x/script.mjs", "--home", "/h", "key", "export", "--stored-only"];
    const fnm = "/h/.local/share/fnm/aliases/default/bin/node";
    assert.equal(nodeFinderStrictHasNode("/rec/node", { isExecutable: (file) => file === "/rec/node" }), true);
    assert.equal(has([], withHome), false);
    assert.equal(has(["/h/.nvm/versions/node/v24.1.0/bin/node"], withHome, { "/h/.nvm/versions/node": ["v24.1.0"] }), true);
    assert.equal(has([fnm], withHome), true);
    assert.equal(has(["/usr/local/bin/node"], []), true);
    assert.equal(has(["/h/.volta/bin/node", "/h/.asdf/shims/node", "/h/.local/share/mise/shims/node"], withHome), false);
    assert.equal(has([fnm], ["/opt/x/script.mjs", "key", "export"]), false, "no --home");
    assert.equal(has(["h/.local/share/fnm/aliases/default/bin/node"], ["/opt/x/script.mjs", "--home", "h"]), false, "relative --home");
  });

  it("isKnownStrictOneLineFinderScript accepts the frozen historical pre-OPENSSL_* script and rejects unknown scripts", () => {
    assert.notEqual(LEGACY_NODE_FINDER_STRICT_ONE_LINE_SCRIPT, NODE_FINDER_STRICT_ONE_LINE_SCRIPT);
    assert.equal(LEGACY_NODE_FINDER_STRICT_ONE_LINE_SCRIPT.includes("OPENSSL_CONF"), false);
    assert.equal(isKnownStrictOneLineFinderScript(LEGACY_NODE_FINDER_STRICT_ONE_LINE_SCRIPT), true);
    assert.equal(isKnownStrictOneLineFinderScript(NODE_FINDER_STRICT_ONE_LINE_SCRIPT), true);
    assert.equal(isKnownStrictOneLineFinderScript(NODE_FINDER_STRICT_SCRIPT), false);
    assert.equal(isKnownStrictOneLineFinderScript(': nexus: run with this Node; export MY_VAULT=1; exec "$0" "$@"'), false);
    assert.equal(isKnownStrictOneLineFinderScript(""), false);
    assert.equal(isKnownStrictOneLineFinderScript(null), false);
  });

  it("isNodeBinary and isNodeBinaryName accept standard/versioned Node binaries and reject non-Node executables", () => {
    for (const valid of ["node", "NODE.EXE", "nodejs", "nodejs.exe", "node22", "node-v22.14.0"]) {
      assert.equal(isNodeBinaryName(valid), true, valid);
    }
    for (const validPath of ["/usr/bin/node", "/usr/bin/nodejs", "/usr/local/bin/node-v22.14.0", "C:\\Program Files\\nodejs\\NODEJS.EXE"]) {
      assert.equal(isNodeBinary(validPath), true, validPath);
    }
    for (const invalid of ["", null, "node-helper", "node.sh", "node.cmd", "my-vault-wrapper", "node22."]) {
      assert.equal(isNodeBinaryName(invalid), false, String(invalid));
      assert.equal(isNodeBinary(invalid), false, String(invalid));
    }
  });
});
