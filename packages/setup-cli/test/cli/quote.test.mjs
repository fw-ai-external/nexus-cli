import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { quoteCommand } from "../../lib/cli/quote.mjs";
import { shellQuote } from "../../lib/cli/path.mjs";

// Value lists reused by the POSIX cases: plain token, spaces, both quote
// characters, and a value that needs no quoting at all.
const POSIX_CASES = [
  ["nexus"],
  ["C:\\Users\\me\\App Files\\nexus.cmd", "key", "export", "--stored-only"],
  ['say "hi"', "plain"],
  ["it's", "a 'quoted' value"],
  ["/opt/nexus.mjs", "--home", "/home/user name", "key export"],
  ["a b", 'c"d', "e'f", "safe-token_1.2/3"],
];

describe("quote", () => {
  describe("POSIX", () => {
    for (const platform of ["linux", "darwin"]) {
      for (const [index, values] of POSIX_CASES.entries()) {
        it(`joins shellQuote output byte for byte for case ${index + 1} on ${platform}`, () => {
          const expected = values.map((value) => shellQuote(value)).join(" ");
          const actual = quoteCommand(values, { platform, shell: "sh" });
          assert.equal(actual, expected);
          // Byte-for-byte means no normalization: same length, same bytes.
          assert.equal(Buffer.byteLength(actual, "utf8"), Buffer.byteLength(expected, "utf8"));
        });
      }
    }

    it("leaves a plain token unquoted and quotes a token with spaces", () => {
      assert.equal(quoteCommand(["nexus", "a b"], { platform: "linux", shell: "sh" }), "nexus 'a b'");
    });

    it("an empty options object still means POSIX shell quoting", () => {
      assert.equal(quoteCommand(["nexus", "a b"], {}), "nexus 'a b'");
    });
  });

  describe("win32", () => {
    it("cmd double-quotes every value, including a plain token", () => {
      assert.equal(
        quoteCommand(["C:\\Users\\me\\App Files\\nexus.cmd", "plain"], { platform: "win32", shell: "cmd" }),
        '"C:\\Users\\me\\App Files\\nexus.cmd" "plain"',
      );
    });

    it("cmd doubles an embedded double quote", () => {
      assert.equal(
        quoteCommand(['say "hi"', "plain"], { platform: "win32", shell: "cmd" }),
        '"say ""hi""" "plain"',
      );
    });

    it("powershell escapes an embedded double quote with a backtick", () => {
      const backtick = "`";
      const expected = [
        `"say ${backtick}"hi${backtick}""`,
        `"plain"`,
      ].join(" ");
      assert.equal(
        quoteCommand(['say "hi"', "plain"], { platform: "win32", shell: "powershell" }),
        expected,
      );
      // The backtick sits immediately before each embedded quote.
      assert.match(expected, /`"/);
      // cmd would double the quotes instead; that must not happen here.
      assert.doesNotMatch(expected, /""hi/);
      assert.equal(expected.split('`"').length - 1, 2);
    });

    it("always quotes a plain token, for cmd and for powershell", () => {
      for (const shell of ["cmd", "powershell"]) {
        assert.equal(quoteCommand(["plain"], { platform: "win32", shell }), '"plain"');
        assert.equal(
          quoteCommand(["C:\\nexus\\bin\\nexus.cmd", "key", "export"], { platform: "win32", shell }),
          `"C:\\nexus\\bin\\nexus.cmd" "key" "export"`,
        );
      }
    });

    it("treats an unknown shell as cmd", () => {
      assert.equal(
        quoteCommand(['say "hi"'], { platform: "win32", shell: "pwsh-unknown" }),
        '"say ""hi"""',
      );
    });

    it("cmd rejects a value containing a percent sign and names it", () => {
      const value = "C:\\Users\\%TEMP%\\nexus.cmd";
      assert.throws(
        () => quoteCommand([value], { platform: "win32", shell: "cmd" }),
        (error) => {
          assert.ok(error instanceof Error);
          // The reason: cmd expands percent variables, so quoting is unsafe.
          assert.match(error.message, /percent/i);
          assert.match(error.message, /cannot be quoted safely/i);
          assert.match(error.message, /cmd/);
          // The offending value is named (JSON-stringified in the message).
          assert.ok(
            error.message.includes(JSON.stringify(value)),
            `message must name ${JSON.stringify(value)}: ${error.message}`,
          );
          return true;
        },
      );
    });

    it("cmd rejects a bare percent sign in any position", () => {
      for (const value of ["%", "a%b", "100%"]) {
        assert.throws(() => quoteCommand([value], { platform: "win32", shell: "cmd" }), /percent/i);
      }
    });

    it("powershell does not reject a percent sign", () => {
      assert.equal(
        quoteCommand(["%TEMP%"], { platform: "win32", shell: "powershell" }),
        '"%TEMP%"',
      );
    });

    it("an empty value list quotes to an empty command line", () => {
      for (const shell of ["cmd", "powershell"]) {
        assert.equal(quoteCommand([], { platform: "win32", shell }), "");
      }
    });
  });
});