import assert from "node:assert/strict";
import test from "node:test";

import { LISTED_MODELS, PROVIDERS } from "../src/model-registry.mjs";

test("Atlara is a credentialed catalog-only OpenAI-compatible provider", () => {
  const provider = PROVIDERS.get("atlara");
  assert.equal(provider.displayName, "Atlara");
  assert.equal(provider.baseUrl, "https://api.atlara.ai/v1");
  assert.equal(provider.baseUrlEnv, "ATLARA_API_BASE_URL");
  assert.deepEqual(provider.credential.environment, ["ATLARA_API_KEY"]);
  assert.equal(provider.credential.file, "atlara-api-key.secret");
  assert.deepEqual(provider.credential.keychainServices, ["codex-router-atlara"]);
  assert.equal(LISTED_MODELS.some(({ provider: id }) => id === "atlara"), false);
});
