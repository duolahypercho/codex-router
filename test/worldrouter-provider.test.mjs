import assert from "node:assert/strict";
import test from "node:test";

import { LISTED_MODELS, PROVIDERS } from "../src/model-registry.mjs";

test("WorldRouter is a credentialed catalog-only OpenAI-compatible provider", () => {
  const provider = PROVIDERS.get("worldrouter");
  assert.equal(provider.displayName, "WorldRouter");
  assert.equal(provider.baseUrl, "https://inference-api.worldrouter.ai/v1");
  assert.equal(provider.baseUrlEnv, "WORLDROUTER_API_BASE_URL");
  assert.deepEqual(provider.credential.environment, ["WORLDROUTER_API_KEY"]);
  assert.equal(provider.credential.file, "worldrouter-api-key.secret");
  assert.deepEqual(provider.credential.keychainServices, ["codex-router-worldrouter"]);
  assert.equal(LISTED_MODELS.some(({ provider: id }) => id === "worldrouter"), false);
});
