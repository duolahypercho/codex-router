import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";

const root = mkdtempSync(path.join(os.tmpdir(), "meta-muse-catalog-"));
process.env.MODEL_ROUTER_STATE_DIR = root;
process.env.MODEL_ROUTER_USER_MODELS = path.join(root, "user-models.json");
after(() => rmSync(root, { recursive: true, force: true }));
const { MODEL_BY_SLUG } = await import("../src/model-registry.mjs");
const { routedModel } = await import("../src/catalog.mjs");

for (const id of ["muse-wonder-1.0", "muse-ember-1.0"]) {
  test(`${id} publishes the documented Meta Responses capabilities`, () => {
    const model = MODEL_BY_SLUG.get(`meta/${id}`);
    assert.ok(model);
    assert.equal(model.upstreamModel, id);
    assert.equal(model.provider, "meta");
    assert.equal(model.listed, true);
    assert.equal(model.contextWindow, 1_048_576);
    assert.ok(model.autoCompact < model.contextWindow);
    assert.equal(model.defaultEffort, "max");
    assert.deepEqual(model.reasoningLevels.map(({ effort }) => effort),
      ["minimal", "low", "medium", "high", "xhigh", "max"]);
    assert.deepEqual(model.inputModalities, ["text", "image"]);
    assert.equal(model.requestProfile, "auto-tool-choice");
    const published = routedModel({}, model);
    assert.equal(published.slug, model.slug);
    assert.equal(published.context_window, 1_048_576);
    assert.equal(published.default_reasoning_level, "max");
    assert.equal(published.supports_reasoning_summaries, true);
    assert.equal(published.default_reasoning_summary, "auto");
    assert.deepEqual(published.supported_reasoning_levels, model.reasoningLevels);
  });
}

test("Spark Standard supports max without extending Contributor's effort ladder", () => {
  assert.ok(MODEL_BY_SLUG.get("meta/muse-spark-1.3").reasoningLevels.some(x => x.effort === "max"));
  assert.ok(!MODEL_BY_SLUG.get("meta/muse-spark-1.3-contributor").reasoningLevels.some(x => x.effort === "max"));
  assert.equal(MODEL_BY_SLUG.get("meta/muse-ember-1.0").maxOutputTokens, 524_288);
});

test("all seven hosted chat models remain available without fictitious specialty routes", () => {
  const ids = [...MODEL_BY_SLUG.values()].filter(m => m.provider === "meta" && m.listed).map(m => m.upstreamModel).sort();
  assert.deepEqual(ids, ["muse-ember-1.0", "muse-spark-1.1", "muse-spark-1.2", "muse-spark-1.2-contributor", "muse-spark-1.3", "muse-spark-1.3-contributor", "muse-wonder-1.0"]);
});

// Command Code serves Muse Ember 1.1 on its Chat route only: a live probe of
// /provider/v1/messages answers "not supported on this endpoint", and a forced
// tool_choice ("required" or a named function) is rejected with a 400 that
// names no field while "auto" calls the tool. It therefore carries the same
// shape as the Command Code Muse Spark 1.3 routes.
test("Command Code Muse Ember 1.1 follows the Command Code Muse Spark route shape", () => {
  const model = MODEL_BY_SLUG.get("commandcode/muse-ember-1.1");
  const sibling = MODEL_BY_SLUG.get("commandcode/muse-spark-1.3");
  assert.ok(model, "commandcode/muse-ember-1.1 is missing from the registry");
  assert.equal(model.upstreamModel, "meta/muse-ember-1.1");
  assert.equal(model.provider, "commandcode");
  assert.equal(model.listed, true);
  assert.equal(model.requestProfile, "auto-tool-choice");
  for (const field of ["contextWindow", "autoCompact", "defaultEffort"]) {
    assert.equal(model[field], sibling[field], field);
  }
  assert.deepEqual(model.reasoningLevels.map(({ effort }) => effort), ["high"]);
  assert.deepEqual(model.inputModalities, ["text", "image"]);
  assert.ok(!model.supportsReasoningSummaries);
});
