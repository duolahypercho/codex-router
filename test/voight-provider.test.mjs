import assert from "node:assert/strict";
import test from "node:test";

import { LISTED_MODELS, PROVIDERS } from "../src/model-registry.mjs";

test("Voight is a credentialed catalog-only OpenAI-compatible provider", () => {
  const provider = PROVIDERS.get("voight");
  assert.equal(provider.displayName, "Voight");
  assert.equal(provider.baseUrl, "https://gateway.voight.xyz/v1");
  assert.equal(provider.baseUrlEnv, "VOIGHT_API_BASE_URL");
  assert.deepEqual(provider.credential.environment, ["VOIGHT_API_KEY"]);
  assert.equal(provider.credential.file, "voight-api-key.secret");
  assert.deepEqual(provider.credential.keychainServices, ["codex-router-voight"]);
  assert.equal(LISTED_MODELS.some(({ provider: id }) => id === "voight"), false);
});
