import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const state = mkdtempSync(path.join(os.tmpdir(), "xindu-catalog-"));
test.after(() => rmSync(state, { recursive: true, force: true }));
// Keep stored keys and macOS Keychain out of the missing-key cases.
process.env.MODEL_ROUTER_STATE_DIR = process.env.CODEX_ROUTER_STATE_DIR = state;
process.env.MODEL_ROUTER_TARGET = "dsh";
process.env.MODEL_ROUTER_USER_MODELS = path.join(state, "user-models.json");
process.env.OPENAI_API_KEY = "unrelated-key";
delete process.env.XINDU_API_BASE_URL;
delete process.env.XINDU_API_KEY;

const { LISTED_MODELS, PROVIDERS } = await import("../src/model-registry.mjs");
const { discoverProviderModels } = await import("../src/model-discovery.mjs");
const { curatedModelProviderId } = await import("../src/opencode-curation.mjs");
const { providerCatalogSources } = await import("../src/provider-catalogs.mjs");
const { providerModelEndpoint } = await import("../src/openai-endpoint-policy.mjs");

test("Xindu shares a single opt-in catalog across Chat and Responses", () => {
  const provider = PROVIDERS.get("xindu");
  assert.equal(provider.displayName, "Xindu");
  assert.deepEqual(provider.credential.environment, ["XINDU_API_KEY"]);
  assert.equal(provider.credential.file, "xindu-api-key.secret");
  assert.deepEqual(provider.credential.keychainServices, ["codex-router-xindu"]);
  assert.deepEqual(PROVIDERS.get("xindu-responses").credential, provider.credential);
  assert.deepEqual(providerCatalogSources("xindu").map(({ id }) => id), ["xindu"]);
  assert.equal(LISTED_MODELS.some(({ provider }) => provider.startsWith("xindu")), false);

  const endpoint = (id) => providerModelEndpoint(PROVIDERS.get(curatedModelProviderId("xindu", id)));
  assert.equal(endpoint("gpt-6.3-astra"), "/responses");
  assert.equal(endpoint("claude-opus-5-6"), "/chat/completions");
  assert.equal(endpoint("gemini-4-argon"), "/chat/completions");
  assert.equal(endpoint("gemini-4-carbon"), "/chat/completions");
  assert.equal(endpoint("gemini-4-hydrogen"), "/chat/completions");
  assert.equal(endpoint("gemini-4-neon"), "/chat/completions");
});

test("Xindu discovery withholds new IDs without a known protocol", async () => {
  const unknown = "gpt-fixture-unknown";
  const result = await discoverProviderModels("xindu", {
    fixture: true,
    loadPayload: async () => ({ data: [{ id: "gpt-6.3-astra" }, { id: unknown }] }),
  });
  assert.deepEqual(result.addable, ["gpt-6.3-astra"]);
  assert.match(result.blocked[unknown], /Chat or Responses/);
});

test("existing Xindu routes survive curation when the protocol is unknown", () => {
  for (const existingProvider of ["xindu", "xindu-responses"]) {
    assert.equal(
      curatedModelProviderId("xindu", "gpt-fixture-unknown", { existingProvider }),
      existingProvider,
    );
  }
});

test("discovery requires a nonblank Xindu key before fetching the catalog", async () => {
  let calls = 0;
  const discover = () => discoverProviderModels("xindu", {
    cache: false,
    loadPayload: async (_provider, identity) => {
      calls++;
      assert.equal(identity.baseUrl, "https://xindu.xyz/v1");
      assert.equal(identity.credential.value, "catalog-key");
      return { data: [{ id: "gpt-6.3-astra" }] };
    },
  });
  await assert.rejects(discover(), /provider-key xindu set/);
  process.env.XINDU_API_KEY = "   ";
  await assert.rejects(discover(), /provider-key xindu set/);
  assert.equal(calls, 0);
  process.env.XINDU_API_KEY = "catalog-key";
  assert.deepEqual((await discover()).discovered, ["gpt-6.3-astra"]);
  assert.equal(calls, 1);
});
