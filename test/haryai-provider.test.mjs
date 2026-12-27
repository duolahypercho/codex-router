import assert from "node:assert/strict";
import test from "node:test";

import { modelIds } from "../src/model-discovery.mjs";
import { LISTED_MODELS, PROVIDERS } from "../src/model-registry.mjs";

test("HaryAI is a credentialed catalog-only OpenAI-compatible provider", () => {
  const provider = PROVIDERS.get("haryai");
  assert.equal(provider.displayName, "HaryAI");
  assert.equal(provider.baseUrl, "https://api.haryai.com/v1");
  assert.equal(provider.baseUrlEnv, "HARYAI_API_BASE_URL");
  assert.deepEqual(provider.credential.environment, ["HARYAI_API_KEY"]);
  assert.equal(provider.credential.file, "haryai-api-key.secret");
  assert.deepEqual(provider.credential.keychainServices, ["codex-router-haryai"]);
  assert.equal(LISTED_MODELS.some(({ provider: id }) => id === "haryai"), false);
});

test("HaryAI discovery keeps chat models and drops image, video, and audio entries", () => {
  const ids = modelIds({
    data: [
      { id: "deepseek-flash", model_type: "text", supported_endpoint_types: ["openai", "openai-response", "anthropic"] },
      { id: "deepseek-v4-flash", supported_endpoint_types: ["openai", "openai-response", "anthropic"] },
      { id: "gemini-nano-banana-3", model_type: "image", supported_endpoint_types: ["image-generation", "gemini", "openai"] },
      { id: "kling-4.5-preview", model_type: "video", supported_endpoint_types: ["openai-video"] },
      { id: "dola-seed-audio-1-5-261128", model_type: "audio", supported_endpoint_types: ["audio-generation"] },
    ],
  }, PROVIDERS.get("haryai"));
  assert.deepEqual(ids, ["deepseek-flash", "deepseek-v4-flash"]);
});
