import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  assertRequestedModelsServable,
  assertRequestedModelServable,
} from "../../lib/fireworks/model-servability.mjs";
import { GEMINI_4_NEON_MODEL_ID, shortFireworksModelRef } from "../../lib/fireworks/model-id.mjs";
import { isModelIdValidationApplicable } from "../../lib/fireworks/model-access.mjs";
import { cacheServerlessCatalogSnapshot, setServerlessCatalogSnapshot } from "../../lib/fireworks/serverless-catalog-cache.mjs";
import { mockServerlessModel, withTempHomeEnv } from "../helpers.mjs";

// Each subtest must start cache-clean: the TTL-aware loader persists the mocked
// fetch on success, so a leftover fresh cache would serve a later subtest
// instead of exercising the fetch path.
function clearCatalogCache() {
  cacheServerlessCatalogSnapshot(null);
}

describe("model-servability isModelIdValidationApplicable", () => {
  it("is false for empty / no model", () => {
    assert.equal(isModelIdValidationApplicable(""), false);
    assert.equal(isModelIdValidationApplicable(undefined), false);
  });

  it("is false for firerouter gateway ids", () => {
    assert.equal(isModelIdValidationApplicable("firerouter"), false);
    assert.equal(isModelIdValidationApplicable("firerouter/balanced"), false);
    assert.equal(isModelIdValidationApplicable("firerouter/claude-opus-5/kimi-k3"), false);
    assert.equal(isModelIdValidationApplicable("firerouter/"), true);
    assert.equal(isModelIdValidationApplicable("firerouter//kimi"), true);
    assert.equal(isModelIdValidationApplicable("firerouter/.."), true);
    assert.equal(isModelIdValidationApplicable("claude-default"), true);
    assert.equal(isModelIdValidationApplicable("claude-opus-5"), false);
  });

  it("is true for firerouter lookalikes so the catalog rejects them", () => {
    assert.equal(isModelIdValidationApplicable("foo/firerouter-clone"), true);
    assert.equal(isModelIdValidationApplicable("firerouterx/y"), true);
  });

  it("is false for the auto mix and auto-* variants", () => {
    assert.equal(isModelIdValidationApplicable("auto"), false);
    assert.equal(isModelIdValidationApplicable("Auto"), false);
    assert.equal(isModelIdValidationApplicable("auto[1m]"), false);
    assert.equal(isModelIdValidationApplicable("auto-instant"), false);
    assert.equal(isModelIdValidationApplicable("auto-instant[1m]"), false);
    assert.equal(isModelIdValidationApplicable("auto-smart"), true, "Cursor-native id still catalog-checked");
    assert.equal(
      isModelIdValidationApplicable("accounts/auto-corp/models/private-model"),
      true,
      "an auto-shaped account is not a gateway mix",
    );
  });

  it("is false for custom deployment ids", () => {
    assert.equal(
      isModelIdValidationApplicable("accounts/example-account/deployments/test-deployment"),
      false,
    );
  });

  it("is true for ordinary slugs and full ids", () => {
    assert.equal(isModelIdValidationApplicable("glm-5p2"), true);
    assert.equal(isModelIdValidationApplicable("not-a-real-model"), true);
    assert.equal(
      isModelIdValidationApplicable("accounts/fireworks/models/glm-5p2"),
      true,
    );
  });
});

describe("model-servability assertRequestedModelsServable", () => {
  // Catalog mock containing glm-5p2; its -latest alias comes from the row's
  // `aliases` field, not from any static mapping.
  function withFetchMock(models, fn) {
    clearCatalogCache();
    const previousFetch = globalThis.fetch;
    globalThis.fetch = async () => ({
      ok: true,
      json: async () => ({ object: "list", data: models }),
    });
    return fn().finally(() => {
      globalThis.fetch = previousFetch;
    });
  }

  it("throws for an id not in the catalog", async () => {
    await withFetchMock([mockServerlessModel({
      aliases: ["accounts/fireworks/routers/glm-latest"],
    })], async () => {
      await assert.rejects(
        () => assertRequestedModelServable("not-a-real-model", {
          apiKey: "fw_test_key",
        }),
        /isn't in this account's model list/,
      );
    });
  });

  it("admits only the exact Neon pin outside the serverless catalog", () => withTempHomeEnv("neon-servability", async () => {
    await withFetchMock([mockServerlessModel()], async () => {
      const apiKey = "fw_test_key";
      await assert.doesNotReject(() => assertRequestedModelServable("gemini-4-neon", { apiKey }));
      for (const id of ["gemini-4-neon-typo", "gemini", "accounts/example-account/models/gemini-4-neon"]) {
        await assert.rejects(
          () => assertRequestedModelServable(id, { apiKey }),
          /isn't in this account's model list/,
          id,
        );
      }
    });
  }));

  it("throws for firerouter lookalikes instead of writing junk config", async () => {
    await withFetchMock([mockServerlessModel({
      aliases: ["accounts/fireworks/routers/glm-latest"],
    })], async () => {
      for (const id of ["foo/firerouter-clone", "firerouterx/y"]) {
        await assert.rejects(
          () => assertRequestedModelServable(id, {
            apiKey: "fw_test_key",
          }),
          /isn't in this account's model list/,
          id,
        );
      }
    });
  });

  it("does not treat a catalog slug as a match for a different path", async () => {
    await withFetchMock([mockServerlessModel({
      id: "accounts/fireworks/models/kimi-k3",
    })], async () => {
      for (const id of [
        "fireworks/kimi-k3",
        "fireworks-ai/kimi-k3",
        "router/kimi-k3",
        "accounts/acme/models/kimi-k3",
        "firerouter/",
        "firerouter//kimi",
      ]) {
        await assert.rejects(
          () => assertRequestedModelServable(id, {
            apiKey: "fw_test_key",
          }),
          /isn't in this account's model list/,
          id,
        );
      }
    });
  });

  it("allows a pinned version present in the catalog", async () => {
    await withFetchMock([mockServerlessModel()], async () => {
      await assert.doesNotReject(() =>
        assertRequestedModelServable("glm-5p2", {
          apiKey: "fw_test_key",
        }),
      );
    });
  });

  it("allows a -latest alias resolved in the catalog", async () => {
    await withFetchMock([mockServerlessModel({
      aliases: ["accounts/fireworks/routers/glm-latest"],
    })], async () => {
      await assert.doesNotReject(() =>
        assertRequestedModelServable("glm-latest", {
          apiKey: "fw_test_key",
        }),
      );
    });
  });

  it("matches by full accounts/fireworks resource id", async () => {
    await withFetchMock([mockServerlessModel()], async () => {
      await assert.doesNotReject(() =>
        assertRequestedModelServable("accounts/fireworks/models/glm-5p2", {
          apiKey: "fw_test_key",
        }),
      );
    });
  });

  it("always allows firerouter and custom deployments without fetching", async () => {
    clearCatalogCache();
    let fetched = false;
    const previousFetch = globalThis.fetch;
    globalThis.fetch = async () => { fetched = true; return { ok: true, json: async () => ({ object: "list", data: [] }) }; };
    try {
      await assertRequestedModelServable("firerouter", { apiKey: "fw_test_key" });
      await assertRequestedModelServable("auto", { apiKey: "fw_test_key" });
      await assertRequestedModelServable("auto-instant", { apiKey: "fw_test_key" });
      await assertRequestedModelServable("accounts/u/deployments/x", { apiKey: "fw_test_key" });
      assert.equal(fetched, false);
    } finally {
      globalThis.fetch = previousFetch;
    }
  });

  it("skips validation when no model is selected", async () => {
    await assert.doesNotReject(() =>
      assertRequestedModelsServable(["", undefined], { apiKey: "fw_test_key" }),
    );
  });

  it("skips validation when the catalog fetch fails (offline)", async () => {
    clearCatalogCache();
    const previousFetch = globalThis.fetch;
    globalThis.fetch = async () => { throw new Error("offline"); };
    try {
      await assertRequestedModelServable("not-a-real-model", { apiKey: "fw_test_key" });
    } finally {
      globalThis.fetch = previousFetch;
    }
  });

  it("accepts an explicit model enabled on the account without the coding useCase", async () => {
    const rows = [
      mockServerlessModel({
        id: "accounts/fireworks/models/example-coding-model",
        use_cases: ["coding"],
      }),
      mockServerlessModel({
        id: "accounts/fireworks/models/example-general-model",
        use_cases: ["chat"],
      }),
    ];
    await withFetchMock(rows, async () => {
      await assert.doesNotReject(() =>
        assertRequestedModelServable("example-general-model", { apiKey: "fw_test_key" }),
      );
    });
  });

  it("refetches before refusing a model a fresh cache doesn't list", () => withTempHomeEnv("servability-refetch", async () => {
    const coding = mockServerlessModel({
      id: "accounts/fireworks/models/example-coding-model",
      use_cases: ["coding"],
    });
    const general = mockServerlessModel({
      id: "accounts/fireworks/models/example-general-model",
      use_cases: ["chat"],
    });
    await withFetchMock([coding], async () => {
      await assertRequestedModelServable("example-coding-model", { apiKey: "fw_test_key" });
      let fetches = 0;
      globalThis.fetch = async () => {
        fetches += 1;
        return { ok: true, json: async () => ({ object: "list", data: [coding, general] }) };
      };
      await assert.doesNotReject(() =>
        assertRequestedModelServable("example-general-model", { apiKey: "fw_test_key" }),
      );
      assert.ok(fetches > 0, "a cached miss asks the gateway again");
      fetches = 0;
      await assertRequestedModelServable("example-coding-model", { apiKey: "fw_test_key" });
      assert.equal(fetches, 0, "a cached hit doesn't refetch");

      globalThis.fetch = async () => { throw new Error("offline"); };
      await assert.rejects(
        () => assertRequestedModelServable("example-absent-model", { apiKey: "fw_test_key" }),
        /isn't in this account's model list.*Nexus couldn't refresh the model list: /s,
        "a failed refresh keeps the cached answer and says so",
      );
    });
  }));

  it("rejects an explicit id absent from the account's model list", async () => {
    const rows = [
      mockServerlessModel({
        id: "accounts/fireworks/models/example-coding-model",
        use_cases: ["coding"],
      }),
      mockServerlessModel({
        id: "accounts/fireworks/models/example-general-model",
        use_cases: ["chat"],
      }),
    ];
    await withFetchMock(rows, async () => {
      await assert.rejects(
        () => assertRequestedModelServable("example-blocked-model", { apiKey: "fw_test_key" }),
        /isn't in this account's model list/,
      );
    });
  });

  it("fetches the catalog once per batch", async () => {
    clearCatalogCache();
    let fetchCount = 0;
    const previousFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      if (new URL(String(url)).pathname !== "/v1/serverless/models") {
        return Response.json({ error: "resource not found" }, { status: 404 });
      }
      fetchCount += 1;
      return { ok: true, json: async () => ({ object: "list", data: [mockServerlessModel({ aliases: ["accounts/fireworks/routers/glm-latest"] })] }) };
    };
    try {
      // glm-5p2 + glm-latest are in the catalog; the bogus one must surface.
      await assert.rejects(
        () => assertRequestedModelsServable(
          ["glm-5p2", "glm-latest", "firerouter", "auto", "", "not-a-real-model"],
          { apiKey: "fw_test_key" },
        ),
        /isn't in this account's model list/,
      );
      assert.equal(fetchCount, 1, "catalog fetched once for the whole batch");
    } finally {
      globalThis.fetch = previousFetch;
    }
  });

  describe("public LoRA pins outside the catalog", () => {
    const catalogRows = [
      mockServerlessModel({
        id: "accounts/fireworks/models/example-coding-model",
        use_cases: ["coding"],
        aliases: ["accounts/fireworks/routers/example-latest"],
      }),
    ];
    const loraRecord = (overrides = {}) => ({
      name: "accounts/fireworks/models/example-public-lora",
      kind: "HF_PEFT_ADDON",
      public: true,
      state: "READY",
      ...overrides,
    });

    async function withGateway(lookup, fn) {
      clearCatalogCache();
      const previousFetch = globalThis.fetch;
      const lookups = [];
      globalThis.fetch = async (url, init) => {
        const { pathname } = new URL(String(url));
        if (pathname === "/v1/serverless/models") {
          return Response.json({ object: "list", data: catalogRows });
        }
        const match = pathname.match(/^\/v1\/accounts\/fireworks\/models\/([^/]+)$/);
        const slug = match ? decodeURIComponent(match[1]) : pathname;
        lookups.push({ slug, authorization: init?.headers?.Authorization });
        return match ? lookup(slug) : Response.json({}, { status: 404 });
      };
      try {
        return await fn(lookups);
      } finally {
        globalThis.fetch = previousFetch;
        clearCatalogCache();
      }
    }

    const check = (modelId) => assertRequestedModelServable(modelId, { apiKey: "fw_test_key" });

    it("allows a public READY LoRA by full resource id and by slug", async () => {
      await withGateway(() => Response.json(loraRecord()), async (lookups) => {
        await check("accounts/fireworks/models/example-public-lora");
        await check("example-public-lora");
        await check("example-public-lora[1m]");
        assert.deepEqual(lookups.map((entry) => entry.slug), Array(3).fill("example-public-lora"));
        assert.ok(lookups.every((entry) => entry.authorization === "Bearer fw_test_key"));
      });
    });

    it("resolves a LoRA to its full name and leaves catalog models as typed", async () => {
      await withGateway(() => Response.json(loraRecord()), async () => {
        const full = "accounts/fireworks/models/example-public-lora";
        assert.equal(await check("example-public-lora"), full);
        assert.equal(await check(full), full);
        assert.equal(await check("example-public-lora[1m]"), `${full}[1m]`);
        assert.equal(await check("accounts/fireworks/MODELS/example-public-lora"), full);
        assert.equal(await check("example-coding-model"), "example-coding-model");
        assert.equal(shortFireworksModelRef(full), full);
        assert.equal(shortFireworksModelRef(`${full}[1m]`), `${full}[1m]`);
        assert.equal(shortFireworksModelRef("accounts/fireworks/models/example-coding-model"), "example-coding-model");
        assert.equal(shortFireworksModelRef("accounts/fireworks/MODELS/example-coding-model"), "example-coding-model");
        assert.equal(shortFireworksModelRef("accounts/fireworks/models/example-latest"), "example-latest");
        assert.equal(shortFireworksModelRef("accounts/fireworks/routers/example-router"), "example-router");
      });
    });

    it("shortens reserved names the model list never has", async () => {
      await withGateway(() => Response.json({}, { status: 404 }), async () => {
        await check("example-coding-model");
        for (const slug of ["auto", "auto-instant", "firerouter", "claude-example-1", "gpt-6-sol", "GPT-6-sol", "AUTO", GEMINI_4_NEON_MODEL_ID]) {
          assert.equal(shortFireworksModelRef(`accounts/fireworks/models/${slug}`), slug);
        }
      });
    });

    it("rejects a malformed public path instead of recursing", async () => {
      await withGateway(() => Response.json({}, { status: 404 }), async () => {
        await check("example-coding-model");
        for (const path of ["accounts/fireworks/models/", "accounts/fireworks/models/a/b"]) {
          assert.equal(shortFireworksModelRef(path), path);
          await assert.rejects(() => check(path), /isn't in this account's model list/);
        }
      });
    });

    it("shortens a public name nothing verified when no model list is cached", () => {
      setServerlessCatalogSnapshot(null);
      assert.equal(shortFireworksModelRef("accounts/fireworks/models/example-unverified-lora"), "example-unverified-lora");
    });

    it("keeps a verified LoRA's full name when no model list is cached", async () => {
      const full = "accounts/fireworks/models/example-verified-lora";
      await withGateway(() => Response.json({ ...loraRecord(), name: full }), async () => {
        assert.equal(await check("example-verified-lora"), full);
      });
      setServerlessCatalogSnapshot(null);
      assert.equal(shortFireworksModelRef(full), full);
      assert.equal(shortFireworksModelRef(`${full}[1m]`), `${full}[1m]`);
    });

    it("rejects a typo the gateway answers with 404", async () => {
      await withGateway(() => Response.json({ error: "resource not found" }, { status: 404 }), async (lookups) => {
        await assert.rejects(
          () => check("accounts/fireworks/models/example-public-lroa"),
          (error) => /isn't in this account's model list/.test(error.message)
            && !/couldn't check/.test(error.message),
        );
        assert.equal(lookups.length, 1);
      });
    });

    for (const [label, overrides] of [
      ["a non-public model", { public: false }],
      ["a model with no public flag", { public: undefined }],
      ["a model that is not READY", { state: "UPLOADING" }],
      ["a model that is not a LoRA", { kind: "HF_BASE_MODEL" }],
      ["a record naming another model", { name: "accounts/fireworks/models/example-other-lora" }],
    ]) {
      it(`rejects ${label}`, async () => {
        await withGateway(() => Response.json(loraRecord(overrides)), async () => {
          await assert.rejects(
            () => check("accounts/fireworks/models/example-public-lora"),
            /isn't in this account's model list/,
          );
        });
      });
    }

    it("does not look up a model the catalog already lists", async () => {
      await withGateway(() => Response.json(loraRecord()), async (lookups) => {
        await check("accounts/fireworks/models/example-coding-model");
        await check("example-coding-model");
        assert.equal(lookups.length, 0);
      });
    });

    it("refuses the pin without a lookup when the plan is limited to auto", () => withTempHomeEnv("servability-auto-only", async () => {
      await withGateway(() => Response.json(loraRecord()), async (lookups) => {
        cacheServerlessCatalogSnapshot({
          entries: [{ id: "accounts/fireworks/routers/auto", shortId: "auto", name: "Auto" }],
          pricingById: new Map(),
          inputModalitiesById: new Map(),
          routerBaseModelById: new Map(),
          contextLengthById: new Map(),
          supportsToolsById: new Map(),
          accountModelIds: ["accounts/fireworks/routers/auto"],
          limitedToAuto: true,
        }, { apiKey: "fw_test_key" });
        const gateway = globalThis.fetch;
        globalThis.fetch = async (url, init) => {
          if (new URL(String(url)).pathname.startsWith("/v1/accounts/fireworks/models/")) return gateway(url, init);
          throw new Error("offline");
        };
        await assert.rejects(() => check("example-public-lora"), /isn't in this account's model list/);
        assert.equal(lookups.length, 0);
      });
    }));

    it("does not look up a model under another account", async () => {
      await withGateway(() => Response.json(loraRecord()), async (lookups) => {
        await assert.rejects(
          () => check("accounts/example-account/models/example-public-lora"),
          /isn't in this account's model list/,
        );
        assert.equal(lookups.length, 0);
      });
    });

    for (const [label, lookup] of [
      ["the lookup fails with a server error", () => Response.json({}, { status: 503 })],
      ["the lookup can't reach the gateway", () => { throw new Error("offline"); }],
      ["the lookup returns a body that isn't JSON", () => new Response("<html>", { status: 200 })],
      ["the lookup returns an empty record", () => Response.json({})],
    ]) {
      it(`keeps rejecting and says the check was partial when ${label}`, async () => {
        await withGateway(lookup, async () => {
          await assert.rejects(
            () => check("example-public-lora"),
            /isn't in this account's model list.*couldn't check whether it is a public fine-tuned model/s,
          );
        });
      });
    }

    it("rejects the batch when one unlisted id is not a public LoRA", async () => {
      await withGateway(
        (slug) => (slug === "example-public-lora"
          ? Response.json(loraRecord())
          : Response.json({ error: "resource not found" }, { status: 404 })),
        async (lookups) => {
          await assert.rejects(
            () => assertRequestedModelsServable(
              ["example-coding-model", "example-public-lora", "example-absent-model", "example-absent-model"],
              { apiKey: "fw_test_key" },
            ),
            /Model "example-absent-model" isn't in this account's model list/,
          );
          assert.deepEqual(lookups.map((entry) => entry.slug).sort(), ["example-absent-model", "example-public-lora"]);
        },
      );
    });
  });
});
