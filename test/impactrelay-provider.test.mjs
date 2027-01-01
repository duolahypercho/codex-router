import assert from "node:assert/strict";
import test from "node:test";

import { LISTED_MODELS, PROVIDERS } from "../src/model-registry.mjs";

test("Impact Relay is a credentialed catalog-only OpenAI-compatible provider", () => {
  const provider = PROVIDERS.get("impactrelay");
  assert.equal(provider.displayName, "Impact Relay");
  assert.equal(provider.baseUrl, "https://api.impact-relay.com/v1");
  assert.equal(provider.baseUrlEnv, "IMPACTRELAY_API_BASE_URL");
  assert.deepEqual(provider.credential.environment, ["IMPACTRELAY_API_KEY"]);
  assert.equal(provider.credential.file, "impactrelay-api-key.secret");
  assert.deepEqual(provider.credential.keychainServices, ["codex-router-impactrelay"]);
  assert.equal(LISTED_MODELS.some(({ provider: id }) => id === "impactrelay"), false);
});
