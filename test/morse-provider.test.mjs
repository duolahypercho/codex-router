import assert from "node:assert/strict";
import test from "node:test";

import { LISTED_MODELS, PROVIDERS } from "../src/model-registry.mjs";

test("Morse is a credentialed catalog-only OpenAI-compatible provider", () => {
  const provider = PROVIDERS.get("morse");
  assert.equal(provider.displayName, "Morse");
  assert.equal(provider.baseUrl, "https://inference.trymorse.ai/v1");
  assert.equal(provider.baseUrlEnv, "MORSE_API_BASE_URL");
  assert.deepEqual(provider.credential.environment, ["MORSE_API_KEY"]);
  assert.equal(provider.credential.file, "morse-api-key.secret");
  assert.deepEqual(provider.credential.keychainServices, ["codex-router-morse"]);
  assert.equal(LISTED_MODELS.some(({ provider: id }) => id === "morse"), false);
});
