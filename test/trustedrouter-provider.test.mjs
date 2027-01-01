import assert from "node:assert/strict";
import test from "node:test";

import { discoverProviderModels, modelCatalogUrl } from "../src/model-discovery.mjs";
import { LISTED_MODELS, PROVIDERS } from "../src/model-registry.mjs";
import { fetchUntrustedModelCatalog } from "../src/untrusted-model-discovery.mjs";

test("TrustedRouter is a credentialed catalog-only OpenAI-compatible provider", () => {
  const provider = PROVIDERS.get("trustedrouter");
  assert.equal(provider.displayName, "TrustedRouter");
  assert.equal(provider.baseUrl, "https://api.trustedrouter.com/v1");
  assert.equal(provider.baseUrlEnv, "TRUSTEDROUTER_API_BASE_URL");
  assert.deepEqual(provider.credential.environment, ["TRUSTEDROUTER_API_KEY"]);
  assert.equal(provider.credential.file, "trustedrouter-api-key.secret");
  assert.deepEqual(provider.credential.keychainServices, ["codex-router-trustedrouter"]);
  assert.equal(LISTED_MODELS.some(({ provider: id }) => id === "trustedrouter"), false);
});

test("TrustedRouter discovery asks for text models and reads their metadata", async () => {
  const provider = PROVIDERS.get("trustedrouter");
  const together = PROVIDERS.get("together");
  assert.equal(modelCatalogUrl(together, together.baseUrl), `${together.baseUrl}/models`);

  let requested;
  const result = await discoverProviderModels("trustedrouter", {
    cache: false,
    fixture: true,
    loadPayload: () => fetchUntrustedModelCatalog(modelCatalogUrl(provider, provider.baseUrl), {
      allowQuery: true,
      resolveHost: async () => ["93.184.216.34"],
      proxyResolvesDestination: false,
      fetchImpl: async (url) => {
        requested = url;
        return new Response(JSON.stringify({
          data: [{
            id: "deepseek/deepseek-v4-flash",
            name: "DeepSeek: DeepSeek V4 Flash 0423",
            context_length: 1_048_576,
            architecture: { input_modalities: ["text"], output_modalities: ["text"] },
            pricing: { prompt: "0.00000009495", completion: "0.0000001899" },
          }],
        }), { status: 200, headers: { "content-type": "application/json" } });
      },
    }),
  });

  assert.equal(requested, "https://api.trustedrouter.com/v1/models?output_modalities=text");
  assert.deepEqual(result.discovered, ["deepseek/deepseek-v4-flash"]);
  assert.equal(result.contextLengths["deepseek/deepseek-v4-flash"], 1_048_576);
});
