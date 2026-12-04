import assert from "node:assert/strict";
import test from "node:test";

import { LISTED_MODELS, PROVIDERS } from "../src/model-registry.mjs";
import { providerCatalogKind } from "../src/provider-catalogs.mjs";

test("Rapid-MLX is an opt-in keyless provider with a live local catalog", () => {
  const provider = PROVIDERS.get("rapidmlx");
  assert.equal(provider.displayName, "Rapid-MLX (Local)");
  assert.equal(provider.kind, "openai-compatible");
  assert.equal(provider.protocol, "openai");
  assert.equal(provider.baseUrl, "http://127.0.0.1:8000/v1");
  assert.equal(provider.baseUrlEnv, "MODEL_ROUTER_RAPIDMLX_BASE_URL");
  assert.equal(provider.keyless, true);
  assert.equal(provider.credential, undefined);
  assert.equal(provider.explicitSelection, true);
  assert.equal(providerCatalogKind(provider), "models-endpoint");
  assert.equal(LISTED_MODELS.some(({ provider: id }) => id === "rapidmlx"), false);
});
