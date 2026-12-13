import assert from "node:assert/strict";
import test from "node:test";

import {
  clampNativeReasoningEffort,
  nativeReasoningModels,
  normalizeNativeReasoningEffort,
} from "../src/native-reasoning-effort.mjs";

const astra = {
  slug: "gpt-6-astra",
  supported_reasoning_levels: ["low", "medium", "high", "xhigh", "max"].map(
    (effort) => ({ effort, description: effort }),
  ),
};

test("native effort clamps a stale picker rung onto the target model ladder", () => {
  assert.equal(clampNativeReasoningEffort("minimal", ["low", "medium", "high"]), "low");
  assert.equal(clampNativeReasoningEffort("ultra", ["low", "high", "max"]), "max");
  assert.equal(clampNativeReasoningEffort("medium", ["low", "high"]), "low");
  assert.equal(clampNativeReasoningEffort("none", ["low", "medium"]), "low");
});

test("native effort preserves supported and unknown values", () => {
  assert.equal(clampNativeReasoningEffort("high", ["low", "high"]), "high");
  assert.equal(clampNativeReasoningEffort("future", ["low", "high"]), "future");
  assert.equal(clampNativeReasoningEffort(undefined, ["low", "high"]), undefined);
});

test("native request normalization covers nested and flat effort spellings", () => {
  const payload = {
    model: "gpt-6-astra",
    reasoning: { effort: "minimal", summary: "auto" },
    reasoning_effort: "ultra",
  };
  const changes = normalizeNativeReasoningEffort(payload, { models: [astra] });
  assert.deepEqual(payload.reasoning, { effort: "low", summary: "auto" });
  assert.equal(payload.reasoning_effort, "max");
  assert.deepEqual(changes, [
    { field: "reasoning.effort", from: "minimal", to: "low" },
    { field: "reasoning_effort", from: "ultra", to: "max" },
  ]);
});

test("native request normalization is fail-open without authoritative metadata", () => {
  const payload = { model: "gpt-future", reasoning: { effort: "minimal" } };
  assert.deepEqual(normalizeNativeReasoningEffort(payload, { models: [astra] }), []);
  assert.equal(payload.reasoning.effort, "minimal");
});

test("fresh account reasoning metadata narrows the captured fallback", () => {
  const models = nativeReasoningModels({
    capturedCatalogModels: [{
      slug: "gpt-6-astra",
      supported_reasoning_levels: [{ effort: "minimal" }, { effort: "low" }],
    }],
    accountCatalog: {
      models: [{
        slug: "gpt-6-astra",
        supported_reasoning_levels: [{ effort: "low" }, { effort: "medium" }],
      }],
    },
  });
  const payload = { model: "gpt-6-astra", reasoning: { effort: "minimal" } };
  normalizeNativeReasoningEffort(payload, { models });
  assert.equal(payload.reasoning.effort, "low");
});

test("replayed configuration_update items in input clamp stale efforts without mutating originals", () => {
  const staleMinimal = {
    type: "configuration_update",
    reasoning: { effort: "minimal", summary: "auto" },
  };
  const staleUltraFlat = {
    type: "configuration_update",
    reasoning_effort: "ultra",
  };
  const supportedUpdate = {
    type: "configuration_update",
    reasoning: { effort: "medium" },
  };
  const unknownUpdate = {
    type: "configuration_update",
    reasoning: { effort: "future" },
  };
  const unrelatedItem = {
    type: "message",
    role: "user",
    reasoning: { effort: "minimal" },
  };
  const originalInput = [
    unrelatedItem,
    staleMinimal,
    supportedUpdate,
    unknownUpdate,
    staleUltraFlat,
  ];
  const payload = {
    model: "gpt-6-astra",
    reasoning: { effort: "medium" },
    input: originalInput,
  };

  const changes = normalizeNativeReasoningEffort(payload, { models: [astra] });

  assert.deepEqual(changes, [
    { field: "input.configuration_update.reasoning.effort", from: "minimal", to: "low" },
    { field: "input.configuration_update.reasoning_effort", from: "ultra", to: "max" },
  ]);
  assert.notEqual(payload.input, originalInput);
  assert.deepEqual(payload.input[0], unrelatedItem);
  assert.equal(payload.input[0], unrelatedItem);
  assert.deepEqual(payload.input[1], {
    type: "configuration_update",
    reasoning: { effort: "low", summary: "auto" },
  });
  assert.equal(staleMinimal.reasoning.effort, "minimal");
  assert.equal(payload.input[2], supportedUpdate);
  assert.equal(payload.input[3], unknownUpdate);
  assert.deepEqual(payload.input[4], {
    type: "configuration_update",
    reasoning_effort: "max",
  });
  assert.equal(staleUltraFlat.reasoning_effort, "ultra");
});

test("input array reference is preserved when no configuration_update item changes", () => {
  const originalInput = [
    { type: "configuration_update", reasoning: { effort: "high" } },
    { type: "message", role: "user", content: [] },
  ];
  const payload = {
    model: "gpt-6-astra",
    reasoning: { effort: "medium" },
    input: originalInput,
  };
  assert.deepEqual(normalizeNativeReasoningEffort(payload, { models: [astra] }), []);
  assert.equal(payload.input, originalInput);
});
