import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { it } from "node:test";
import { createDeepseekPosixPermissionCheck, deepseekPosixWritableByOthers } from "../../../lib/harnesses/deepseek/posix-permissions.mjs";

it("allows 0775 and 0664 only for the user's verified private primary group", { skip: process.platform !== "linux" }, (t) => {
  const accountId = 22020;
  const groupId = 23030;
  for (const name of ["getuid", "geteuid"]) t.mock.method(process, name, () => accountId);
  for (const name of ["getgid", "getegid"]) t.mock.method(process, name, () => groupId);
  let sources = "passwd: files systemd\ngroup: files systemd\n";
  let users = "example-user:x:22020:23030::/home/example-user:/bin/bash\n";
  let groups = "example-user:x:23030:\n";
  let acl = "";
  const readFileSync = fs.readFileSync;
  const read = t.mock.method(fs, "readFileSync", (file, ...options) =>
    file === "/etc/nsswitch.conf" ? sources : readFileSync(file, ...options));
  const query = t.mock.method(childProcess, "execFileSync", (file, [database, , ...files]) => {
    if (file === "/bin/ls") return files.map(() => `drwxrwxr-x${acl} 2 user group 1 Jan 1 00:00 fixture\n`).join("");
    assert.equal(file, "/usr/bin/getent");
    return database === "passwd" ? users : groups;
  });
  syncBuiltinESMExports();
  const writable = (mode, gid = groupId) => deepseekPosixWritableByOthers({ mode, uid: accountId, gid }, "/example-fixture");
  try {
    assert.equal(writable(0o775), false);
    assert.equal(writable(0o664), false);
    assert.equal(writable(0o777), true);
    assert.equal(writable(0o775, groupId + 1), true);
    acl = ".";
    assert.equal(writable(0o775), false);
    query.mock.resetCalls();
    const check = createDeepseekPosixPermissionCheck();
    for (let index = 0; index < 130; index++) {
      assert.equal(check.writableByOthers({ mode: 0o775, uid: accountId, gid: groupId }, `/example/fixture-${index}`), false);
    }
    assert.equal(check.flush(), true);
    assert.equal(query.mock.calls.filter(({ arguments: [file] }) => file === "/usr/bin/getent").length, 2);
    assert.equal(query.mock.calls.filter(({ arguments: [file] }) => file === "/bin/ls").length, 3);
    acl = "+";
    assert.equal(writable(0o775), true);
    acl = "";
    users += "other-user:x:22222:23030::/home/other-user:/bin/bash\n";
    assert.equal(writable(0o775), true);
    users = users.split("\n")[0];
    groups = "example-user:x:23030:other-user\n";
    assert.equal(writable(0o664), true);
    groups = "example-user:x:23030:\n";
    sources += "initgroups: sss\n";
    assert.equal(writable(0o775), true);
  } finally {
    read.mock.restore();
    query.mock.restore();
    syncBuiltinESMExports();
  }
});
