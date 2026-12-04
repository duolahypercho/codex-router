import assert from "node:assert/strict";
import test from "node:test";

import { LISTED_MODELS, PROVIDERS } from "../src/model-registry.mjs";

test("Requesty is a credentialed catalog-only OpenAI-compatible provider", () => {
  const provider = PROVIDERS.get("requesty");
  assert.equal(provider.displayName, "Requesty");
  assert.equal(provider.baseUrl, "https://router.requesty.ai/v1");
  assert.equal(provider.baseUrlEnv, "REQUESTY_API_BASE_URL");
  assert.deepEqual(provider.credential.environment, ["REQUESTY_API_KEY"]);
  assert.equal(provider.credential.file, "requesty-api-key.secret");
  assert.deepEqual(provider.credential.keychainServices, ["codex-router-requesty"]);
  assert.equal(LISTED_MODELS.some(({ provider: id }) => id === "requesty"), false);
});
