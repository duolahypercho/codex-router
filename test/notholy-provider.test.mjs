import assert from "node:assert/strict";
import test from "node:test";

import { LISTED_MODELS, PROVIDERS } from "../src/model-registry.mjs";

test("NotHoly is a credentialed catalog-only OpenAI-compatible provider", () => {
  const provider = PROVIDERS.get("notholy");
  assert.equal(provider.displayName, "NotHoly");
  assert.equal(provider.baseUrl, "https://api.notholy.com/v1");
  assert.equal(provider.baseUrlEnv, "NOTHOLY_API_BASE_URL");
  assert.deepEqual(provider.credential.environment, ["NOTHOLY_API_KEY"]);
  assert.equal(provider.credential.file, "notholy-api-key.secret");
  assert.deepEqual(provider.credential.keychainServices, ["codex-router-notholy"]);
  assert.equal(LISTED_MODELS.some(({ provider: id }) => id === "notholy"), false);
});
