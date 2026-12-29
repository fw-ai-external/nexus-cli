import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { patchJsoncStringValues } from "../../lib/io/jsonc-patch.mjs";

describe("patchJsoncStringValues", () => {
  it("patches only targeted string paths while preserving comments, formatting, BOM, and trailing commas", () => {
    const raw = [
      "\uFEFF{",
      "  // header comment with fake \"apiKey\": \"old\"",
      "  \"providers\": {",
      "    /* block comment before nexus */",
      "    \"fireworks-nexus\": {",
      "      \"baseUrl\": \"https://api.fireworks.ai/inference/v1\", // url with // inside string",
      "      \"apiKey\" /* inline */ : \"!old-cmd\", // keep trailing comment",
      "    },",
      "    \"other\": {",
      "      \"apiKey\": \"!old-cmd\",",
      "    },",
      "  },",
      "} // eof comment",
    ].join("\r\n");

    const patched = patchJsoncStringValues(raw, [
      { path: ["providers", "fireworks-nexus", "apiKey"], value: "!\"C:\\new\\node.exe\" --home \"C:\\u\"" },
    ]);

    assert.equal(
      patched,
      raw.replace(
        "\"apiKey\" /* inline */ : \"!old-cmd\", // keep trailing comment",
        `"apiKey" /* inline */ : ${JSON.stringify('!"C:\\new\\node.exe" --home "C:\\u"')}, // keep trailing comment`,
      ),
    );
  });

  it("patches multiple array paths and leaves sibling rows with identical values untouched", () => {
    const raw = '{\n  "customModels": [\n    // row 0\n    { "id": "a", "apiKeyHelper": "old" },\n    // row 1\n    { "id": "b", "apiKeyHelper": "old" },\n    // row 2\n    { "id": "c", "apiKeyHelper": "old" }\n  ]\n}\n';
    const patched = patchJsoncStringValues(raw, [
      { path: ["customModels", 0, "apiKeyHelper"], value: "new-0" },
      { path: ["customModels", 2, "apiKeyHelper"], value: "new-2" },
    ]);
    assert.equal(
      patched,
      '{\n  "customModels": [\n    // row 0\n    { "id": "a", "apiKeyHelper": "new-0" },\n    // row 1\n    { "id": "b", "apiKeyHelper": "old" },\n    // row 2\n    { "id": "c", "apiKeyHelper": "new-2" }\n  ]\n}\n',
    );
  });

  it("updates the winning last occurrence on duplicate object keys and handles unicode-escaped keys", () => {
    const raw = '{"a":{"apiKey":"first","api\\u004bey":"second"}}';
    const patched = patchJsoncStringValues(raw, [{ path: ["a", "apiKey"], value: "updated" }]);
    assert.equal(patched, '{"a":{"apiKey":"first","api\\u004bey":"updated"}}');
  });

  it("returns null when a target path is missing, non-string, or input is invalid", () => {
    assert.equal(patchJsoncStringValues('{"a": 123}', [{ path: ["a"], value: "x" }]), null);
    assert.equal(patchJsoncStringValues('{"a": "ok"}', [{ path: ["b"], value: "x" }]), null);
    assert.equal(patchJsoncStringValues('{"a": "ok"} /* unterminated', [{ path: ["a"], value: "x" }]), null);
    assert.equal(patchJsoncStringValues('{"a": "ok"} trailing', [{ path: ["a"], value: "x" }]), null);
    assert.equal(
      patchJsoncStringValues('{"a": "ok"}', [
        { path: ["a"], value: "x" },
        { path: ["a"], value: "y" },
      ]),
      null,
    );
  });
});
