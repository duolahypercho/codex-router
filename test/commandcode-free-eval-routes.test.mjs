import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { openPort } from "./port-pool.mjs";
import { spawnNodeFixture, waitForNodeFixture } from "./node-fixture.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const testRoot = mkdtempSync(path.join(os.tmpdir(), "commandcode-free-routes-"));
process.env.MODEL_ROUTER_USER_MODELS = path.join(testRoot, "user-models.json");
process.env.MODEL_ROUTER_STATE_DIR = path.join(testRoot, "state");

const { MODEL_BY_SLUG, LISTED_MODELS } = await import("../src/model-registry.mjs");
const { buildMergedCatalog } = await import("../src/catalog.mjs");

const INTERNAL_KEY = "test-internal-service-key-with-sufficient-length";
const ROUTES = [
  {
    slug: "commandcode/beam-contributor",
    gatewayModel: "commandcode-beam-contributor",
    upstreamModel: "reflection/beam-contributor:free",
    contextWindow: 1_048_576,
    autoCompact: 900_000,
  },
  {
    slug: "commandcode/crux-alpha",
    gatewayModel: "commandcode-crux-alpha",
    upstreamModel: "stealth/crux-alpha:free",
    contextWindow: 1_048_576,
    autoCompact: 850_000,
  },
  {
    slug: "commandcode/flint-v1.1",
    gatewayModel: "commandcode-flint-v1-1",
    upstreamModel: "recursive/flint-v1.1:free",
    contextWindow: 262_144,
    autoCompact: 230_000,
  },
  {
    slug: "commandcode/glyph-cluster",
    gatewayModel: "commandcode-glyph-cluster",
    upstreamModel: "stealth/glyph-cluster:free",
    contextWindow: 256_000,
    autoCompact: 225_000,
  },
  {
    slug: "commandcode/muse-ember-1.1",
    gatewayModel: "commandcode-muse-ember-1-1",
    upstreamModel: "meta/muse-ember-1.1:free",
    contextWindow: 1_048_576,
    autoCompact: 900_000,
  },
];

async function bodyJson(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function mockServer(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(typeof address === "object" && address);
  return { server, port: address.port };
}

test("free Command Code eval routes preserve the live upstream ids and metadata", () => {
  for (const route of ROUTES) {
    const model = MODEL_BY_SLUG.get(route.slug);
    assert.ok(model, `${route.slug} is missing from the registry`);
    assert.equal(model.provider, "commandcode");
    assert.equal(model.gatewayModel, route.gatewayModel);
    assert.equal(model.upstreamModel, route.upstreamModel);
    assert.equal(model.listed, true);
    assert.equal(model.isFree, true);
    assert.equal(model.contextWindow, route.contextWindow);
    assert.equal(model.autoCompact, route.autoCompact);
    assert.deepEqual(model.inputModalities, ["text"]);
    assert.deepEqual(model.reasoningLevels.map(({ effort }) => effort), ["high"]);
  }
});

test("free Command Code eval routes publish independently in the Codex catalog", () => {
  const native = {
    version: 1,
    models: [{
      slug: "gpt-native-fixture",
      display_name: "GPT Fixture",
      description: "Catalog template",
      priority: 1,
      visibility: "list",
      base_instructions: "You are Codex.",
      supported_reasoning_levels: [{ effort: "high", description: "High" }],
      context_window: 400_000,
      max_context_window: 400_000,
      auto_compact_token_limit: 360_000,
      input_modalities: ["text"],
      comp_hash: "native-fixture",
    }],
  };
  const catalog = buildMergedCatalog(native, LISTED_MODELS);
  for (const route of ROUTES) {
    const published = catalog.find(({ slug }) => slug === route.slug);
    assert.ok(published, `${route.slug} is missing from the published catalog`);
    assert.equal(published.context_window, route.contextWindow);
    assert.equal(published.auto_compact_token_limit, route.autoCompact);
    assert.deepEqual(published.input_modalities, ["text"]);
  }
});

test("the forwarder sends each eval request to its exact free upstream id", async () => {
  const upstreamRequests = [];
  const upstream = await mockServer(async (request, response) => {
    const body = await bodyJson(request);
    upstreamRequests.push({ url: request.url, body });
    const payload = Buffer.from(
      JSON.stringify({
        id: `chatcmpl_${body.model}`,
        object: "chat.completion",
        model: body.model,
        choices: [{
          index: 0,
          message: { role: "assistant", content: "OK" },
          finish_reason: "stop",
        }],
        usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
      }),
    );
    response.writeHead(200, {
      "Content-Type": "application/json",
      "Content-Length": String(payload.length),
    });
    response.end(payload);
  });
  const forwarderPort = await openPort();
  const forwarder = spawnNodeFixture(path.join(root, "src", "api-forwarder.mjs"), {
    cwd: root,
    env: {
      ...process.env,
      CODEX_ROUTER_API_PORT: String(forwarderPort),
      CODEX_ROUTER_INTERNAL_KEY: INTERNAL_KEY,
      CODEX_ROUTER_QUIET: "1",
      MODEL_ROUTER_STATE_DIR: testRoot,
      CODEX_ROUTER_STATE_DIR: testRoot,
      COMMANDCODE_BASE_URL: `http://127.0.0.1:${upstream.port}/provider/v1`,
      COMMAND_CODE_API_KEY: "TEST_COMMANDCODE_API_KEY",
    },
  });

  try {
    await waitForNodeFixture(`http://127.0.0.1:${forwarderPort}/health`, forwarder, {
      headers: { Authorization: `Bearer ${INTERNAL_KEY}` },
    });
    for (const route of ROUTES) {
      const response = await fetch(
        `http://127.0.0.1:${forwarderPort}/v1/chat/completions`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${INTERNAL_KEY}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            model: route.gatewayModel,
            messages: [{ role: "user", content: "test" }],
          }),
        },
      );
      assert.equal(response.status, 200, await response.text());
    }
    assert.deepEqual(
      upstreamRequests.map(({ body }) => body.model),
      ROUTES.map(({ upstreamModel }) => upstreamModel),
    );
    assert.ok(
      upstreamRequests.every(
        ({ url }) => url === "/provider/v1/chat/completions",
      ),
    );
  } finally {
    if (forwarder.exitCode === null && forwarder.signalCode === null) {
      forwarder.kill("SIGTERM");
      await new Promise((resolve) => forwarder.once("exit", resolve));
    }
    await new Promise((resolve) => upstream.server.close(resolve));
  }
});
