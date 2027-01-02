import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { openPort } from "./port-pool.mjs";
import { spawnNodeFixture, waitForNodeFixture } from "./node-fixture.mjs";

// These assertions describe the checked-in registry, so the machine's own
// curated models must not leak in. The imports are dynamic for that reason.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const testRoot = mkdtempSync(path.join(os.tmpdir(), "crux-alpha-test-"));
process.env.MODEL_ROUTER_USER_MODELS = path.join(testRoot, "user-models.json");
process.env.MODEL_ROUTER_STATE_DIR = path.join(testRoot, "state");

const { MODEL_BY_SLUG, LISTED_MODELS } = await import("../src/model-registry.mjs");
const { buildMergedCatalog } = await import("../src/catalog.mjs");
const { curatedModelBlockReason, curatedModelProviderId } = await import("../src/opencode-curation.mjs");

const SLUG = "commandcode/crux-alpha";
const INTERNAL_KEY = "test-internal-service-key-with-sufficient-length";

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

function json(response, status, payload) {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  response.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": String(body.length),
  });
  response.end(body);
}

test("Crux Alpha records the free preview's published id, window, and inputs", () => {
  const model = MODEL_BY_SLUG.get(SLUG);
  assert.ok(model, `${SLUG} is missing from the registry`);
  assert.equal(model.provider, "commandcode");
  assert.equal(model.upstreamModel, "stealth/crux-alpha:free");
  assert.equal(model.gatewayModel, "commandcode-crux-alpha");
  assert.equal(model.listed, true);
  assert.equal(model.isFree, true);
  assert.equal(model.contextWindow, 1_048_576);
  assert.equal(model.autoCompact, 850_000);
  assert.deepEqual(model.inputModalities, ["text", "image"]);
  assert.equal(model.defaultEffort, "high");
  assert.deepEqual(
    model.reasoningLevels.map(({ effort }) => effort),
    ["high"],
  );
  // Command Code publishes no tool-choice parameter contract for this stealth
  // id, and native collaboration has not been proven, so neither is claimed.
  assert.equal(model.requestProfile, undefined);
  assert.equal(model.multiAgentVersion, undefined);
  assert.equal(curatedModelProviderId("commandcode", model.upstreamModel), "commandcode");
  assert.equal(curatedModelBlockReason("commandcode", model.upstreamModel), undefined);
});

test("Crux Alpha publishes its capabilities in the Codex catalog", () => {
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
  const model = MODEL_BY_SLUG.get(SLUG);
  const catalog = buildMergedCatalog(native, LISTED_MODELS);
  const published = catalog.find(({ slug }) => slug === SLUG);
  assert.ok(published, `${SLUG} is missing from the published catalog`);
  assert.equal(published.display_name, model.displayName);
  assert.equal(published.context_window, model.contextWindow);
  assert.equal(published.auto_compact_token_limit, model.autoCompact);
  assert.deepEqual(published.input_modalities, model.inputModalities);
  assert.equal(published.default_reasoning_level, "high");
  assert.equal(published.multi_agent_version, "v1");
});

test("Crux Alpha forwards its exact upstream id through the Command Code route", async () => {
  const upstreamRequests = [];
  let dailyLimit = false;
  let planFallbackRequests = 0;
  const upstream = await mockServer(async (request, response) => {
    if (request.url === "/alpha/generate") {
      planFallbackRequests += 1;
      request.resume();
      json(response, 500, { error: { message: "unexpected plan fallback" } });
      return;
    }
    upstreamRequests.push({
      url: request.url,
      headers: request.headers,
      body: await bodyJson(request),
    });
    if (dailyLimit) {
      json(response, 429, {
        error: {
          type: "rate_limit_error",
          message: "Daily limit reached: 400 requests per day",
        },
      });
      return;
    }
    json(response, 200, {
      id: "chatcmpl_crux_alpha",
      object: "chat.completion",
      model: "stealth/crux-alpha:free",
      choices: [{
        index: 0,
        message: { role: "assistant", content: "CRUX_OK" },
        finish_reason: "stop",
      }],
      usage: { prompt_tokens: 2, completion_tokens: 2, total_tokens: 4 },
    });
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
    const response = await fetch(
      `http://127.0.0.1:${forwarderPort}/v1/chat/completions`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${INTERNAL_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "commandcode-crux-alpha",
          messages: [{ role: "user", content: "test" }],
          tool_choice: "required",
        }),
      },
    );
    assert.equal(response.status, 200, await response.text());
    assert.equal(upstreamRequests.length, 1);
    assert.equal(upstreamRequests[0].url, "/provider/v1/chat/completions");
    assert.equal(upstreamRequests[0].body.model, "stealth/crux-alpha:free");
    assert.equal(upstreamRequests[0].headers.authorization, "Bearer TEST_COMMANDCODE_API_KEY");
    // With no observed restriction, the router must not weaken the caller's
    // forced tool choice on this stealth route.
    assert.equal(upstreamRequests[0].body.tool_choice, "required");

    dailyLimit = true;
    const limited = await fetch(
      `http://127.0.0.1:${forwarderPort}/v1/chat/completions`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${INTERNAL_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "commandcode-crux-alpha",
          messages: [{ role: "user", content: "after the daily limit" }],
        }),
      },
    );
    assert.equal(limited.status, 429);
    assert.match((await limited.json()).error.message, /daily limit|rate limit|quota|usage/i);
    // A daily free-tier refusal answers once. It is neither replayed nor
    // mistaken for the Go-plan entitlement refusal, which has its own 403 and
    // its own coding-plan transport.
    assert.equal(upstreamRequests.length, 2);
    assert.equal(planFallbackRequests, 0);
  } finally {
    if (forwarder.exitCode === null && forwarder.signalCode === null) {
      forwarder.kill("SIGTERM");
      await new Promise((resolve) => forwarder.once("exit", resolve));
    }
    await new Promise((resolve) => upstream.server.close(resolve));
  }
});
