import assert from "node:assert/strict";
import test from "node:test";

import { LISTED_MODELS, PROVIDERS } from "../src/model-registry.mjs";

test("IteraCompute is a credentialed catalog-only OpenAI-compatible provider", () => {
  const provider = PROVIDERS.get("iteracompute");
  assert.equal(provider.displayName, "IteraCompute");
  assert.equal(provider.baseUrl, "https://api.iteracompute.com/v1");
  assert.equal(provider.baseUrlEnv, "ITERACOMPUTE_API_BASE_URL");
  assert.deepEqual(provider.credential.environment, ["ITERACOMPUTE_API_KEY"]);
  assert.equal(provider.credential.file, "iteracompute-api-key.secret");
  assert.deepEqual(provider.credential.keychainServices, ["codex-router-iteracompute"]);
  assert.equal(LISTED_MODELS.some(({ provider: id }) => id === "iteracompute"), false);
});
