// port-pool block-size: 256
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import http from "node:http";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { constants as zlibConstants, gzipSync, zstdCompressSync, zstdDecompressSync } from "node:zlib";

import { callerBaseUrl } from "../src/caller-auth.mjs";
import {
  CHECKPOINT_WARNING,
  decodeCompaction,
  encodeCheckpoint,
  LEGACY_V1_SUMMARY_PREFIX,
} from "../src/compaction-checkpoint.mjs";
import { openPort } from "./port-pool.mjs";
import { spawnNodeFixture, waitForNodeFixture } from "./node-fixture.mjs";
import { preservedGeminiSchemas, zillowRangeSchema } from "./fixtures/gemini-tool-schemas.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const INTERNAL_KEY = "test-internal-service-key-with-sufficient-length";
const CALLER_KEY = "test-router-caller-capability-with-sufficient-length";

// Run the public reader against this test's committed snapshot. Routing tests
// must prove local readback just as a real client does; a fabricated token or
// an internal aging override would miss the permission gate being exercised.
function readbackHistory(stateDir, callId, toolName = "exec_command") {
  const store = path.join(stateDir, "retained-tool-results");
  const file = readdirSync(store).find(name => name.endsWith(".result") &&
    JSON.parse(readFileSync(path.join(store, name), "utf8")).callId === callId);
  assert.ok(file, "router did not commit the expected snapshot");
  const args = [path.join(root, "src", "tool-result-read.mjs"), file.slice(0, -7),
    "--store", store, "--limit", "1"];
  const output = execFileSync(process.execPath, args, {
    encoding: "utf8", timeout: 20_000, windowsHide: true,
    env: { ...process.env, MODEL_ROUTER_STATE_DIR: stateDir },
  });
  assert.equal(typeof JSON.parse(output).readbackProof, "string");
  return [
    { type: "function_call", call_id: "readback", name: toolName,
      arguments: JSON.stringify({ cmd: [process.execPath, ...args].join(" ") }) },
    { type: "function_call_output", call_id: "readback", output },
  ];
}

function routerBase(port) {
  return callerBaseUrl(port, CALLER_KEY);
}

function json(response, status, payload) {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  response.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": String(body.length),
  });
  response.end(body);
}

function checkpointFromCompactResponse(body) {
  const text = body?.output?.at(-1)?.content?.[0]?.text;
  assert.equal(typeof text, "string", "compact response did not end with a text checkpoint");
  const match = /BEGIN_CODEX_ROUTER_CHECKPOINT_V2\n([\s\S]+?)\nEND_CODEX_ROUTER_CHECKPOINT_V2/u.exec(
    text,
  );
  assert.ok(match, "compact response did not contain a rendered kcr2 checkpoint");
  return JSON.parse(match[1]);
}

async function bodyJson(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const raw = Buffer.concat(chunks);
  // The router compresses large bodies on the way to the native backend, the
  // way Codex itself does on the way in, so a mock backend has to decode one.
  const body = request.headers["content-encoding"] === "zstd" ? zstdDecompressSync(raw) : raw;
  return JSON.parse(body.toString("utf8"));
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

function run(script, env, { nodeArgs = [] } = {}) {
  // Isolate from the user's real router state (e.g. native-aliases.json)
  // unless the test provides its own state directory.
  const stateIsolation =
    env?.MODEL_ROUTER_STATE_DIR || env?.CODEX_ROUTER_STATE_DIR
      ? {}
      : { MODEL_ROUTER_STATE_DIR: mkdtempSync(path.join(os.tmpdir(), "routing-state-")) };
  const isolatedState = env?.MODEL_ROUTER_STATE_DIR || env?.CODEX_ROUTER_STATE_DIR || stateIsolation.MODEL_ROUTER_STATE_DIR;
  const child = spawnNodeFixture(path.join(root, "src", script), {
    nodeArgs,
    cwd: root,
    env: {
      ...process.env,
      ...stateIsolation,
      MODEL_ROUTER_STATE_DIR: isolatedState,
      CODEX_ROUTER_STATE_DIR: isolatedState,
      CODEX_HOME: path.join(isolatedState, "codex"),
      ...(script === "router.mjs" && env?.CODEX_ROUTER_GATEWAY_BASE_URL ? {
        CODEX_ROUTER_API_BASE_URL: env.CODEX_ROUTER_GATEWAY_BASE_URL,
      } : {}),
      CODEX_ROUTER_CALLER_KEY: CALLER_KEY,
      CODEX_ROUTER_INTERNAL_KEY: INTERNAL_KEY,
      KIMI_INTERNAL_KEY: INTERNAL_KEY,
      CODEX_ROUTER_SHOW_ALL_MODELS: "1",
      // Router-only tests provide one owned dependency-health stand-in.
      ...(script === "router.mjs" && env?.CODEX_ROUTER_GATEWAY_HEALTH_URL ? {
        MODEL_ROUTER_ANTIGRAVITY_OAUTH_PORT: new URL(env.CODEX_ROUTER_GATEWAY_HEALTH_URL).port,
        MODEL_ROUTER_DEVIN_CLI_PORT: new URL(env.CODEX_ROUTER_GATEWAY_HEALTH_URL).port,
      } : {}),
      ...env,
    },
  });
  return child;
}

async function waitFor(url, child, headers = {}) {
  await waitForNodeFixture(url, child, { headers });
}

async function stopChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  await new Promise((resolve) => child.once("exit", resolve));
}

async function closeServer(server) {
  await new Promise((resolve) => server.close(resolve));
}

test("native image histories over 128 MiB can grow without losing the current batch", async () => {
  const received = [];
  const native = await mockServer(async (request, response) => {
    received.push(await bodyJson(request));
    json(response, 200, { id: "resp_visual", output: [], usage: { input_tokens: 100, output_tokens: 1 } });
  });
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_NATIVE_BASE_URL: `http://127.0.0.1:${native.port}`,
  });
  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    const oldImage = { type: "input_image", image_url: `data:image/png;base64,${"A".repeat(3 * 1024 * 1024)}`, detail: "original" };
    const history = [];
    for (let index = 0; index < 47; index++) {
      history.push(
        { type: "function_call", call_id: `call_${index}`, name: "view_image", arguments: "{}" },
        { type: "function_call_output", call_id: `call_${index}`, output: [oldImage] },
      );
    }
    const current = Array.from({ length: 6 }, (_, index) => ({
      type: "input_image", image_url: `data:image/png;base64,${Buffer.from(`current-${index}`).toString("base64")}`, detail: "original",
    }));
    history.push(
      { type: "function_call", call_id: "current", name: "view_image", arguments: "{}" },
      { type: "function_call_output", call_id: "current", output: current },
    );
    for (let round = 0; round < 2; round++) {
      const response = await fetch(`${routerBase(routerPort)}/responses`, {
        method: "POST", headers: { Authorization: "Bearer native-test", "Content-Type": "application/json" },
        body: JSON.stringify({ model: "native-visual-test", input: history, stream: false }),
      });
      assert.equal(response.status, 200, `${await response.text()} ${router.testErrors()}`);
      assert.deepEqual(received.at(-1).input.at(-1).output, current);
      assert.ok(JSON.stringify(received.at(-1)).length < 35 * 1024 * 1024);
      assert.ok(received.at(-1).input.some((item) => item.output?.[0]?.text?.includes("image omitted")));
      history.unshift(
        { type: "function_call", call_id: "older", name: "view_image", arguments: "{}" },
        { type: "function_call_output", call_id: "older", output: [oldImage] },
      );
    }
    assert.match(router.testErrors(), /bounded incoming image history/);
    assert.doesNotMatch(router.testErrors(), /current-0/);
  } finally {
    await stopChild(router);
    await closeServer(native.server);
  }
});

test("an opaque native 400 near the catalog compaction limit names context pressure", async () => {
  let nativeRequests = 0;
  const native = await mockServer(async (request, response) => {
    nativeRequests += 1;
    await bodyJson(request);
    json(response, 400, { detail: "Bad Request" });
  });
  const testRoot = mkdtempSync(path.join(os.tmpdir(), "router-native-context-pressure-"));
  const catalogPath = path.join(testRoot, "merged-models.json");
  writeFileSync(catalogPath, JSON.stringify({
    models: [{
      slug: "gpt-native-fixture",
      context_window: 10_000,
      auto_compact_token_limit: 8_000,
    }],
  }));
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_ROUTER_CATALOG: catalogPath,
    CODEX_NATIVE_BASE_URL: `http://127.0.0.1:${native.port}`,
  });
  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    const response = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers: { Authorization: "Bearer native-test", "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "gpt-native-fixture",
        input: [{ type: "message", role: "user", content: "x".repeat(40_000) }],
        stream: false,
      }),
    });
    assert.equal(response.status, 400);
    const body = await response.json();
    assert.equal(body.error.type, "invalid_request_error");
    assert.equal(body.error.code, "context_compaction_required");
    assert.equal(body.error.param, "input");
    assert.match(body.error.message, /opaque HTTP 400/i);
    assert.match(body.error.message, /compact the conversation or start a new task/i);
    assert.equal(nativeRequests, 1, "the diagnosis must follow a real upstream refusal");
  } finally {
    await stopChild(router);
    await closeServer(native.server);
    rmSync(testRoot, { recursive: true, force: true });
  }
});

test("an opaque native V1 compaction failure is never rewritten as context pressure", async () => {
  let nativeRequests = 0;
  const native = await mockServer(async (request, response) => {
    nativeRequests += 1;
    await bodyJson(request);
    json(response, 400, { detail: "Bad Request" });
  });
  const testRoot = mkdtempSync(path.join(os.tmpdir(), "router-native-compact-pressure-"));
  const catalogPath = path.join(testRoot, "merged-models.json");
  writeFileSync(catalogPath, JSON.stringify({
    models: [{
      slug: "gpt-native-fixture",
      context_window: 10_000,
      auto_compact_token_limit: 8_000,
    }],
  }));
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_ROUTER_CATALOG: catalogPath,
    CODEX_NATIVE_BASE_URL: `http://127.0.0.1:${native.port}`,
  });
  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    const response = await fetch(`${routerBase(routerPort)}/responses/compact`, {
      method: "POST",
      headers: { Authorization: "Bearer native-test", "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "gpt-native-fixture",
        input: [{ type: "message", role: "user", content: "x".repeat(40_000) }],
      }),
    });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { detail: "Bad Request" });
    assert.equal(nativeRequests, 1);
  } finally {
    await stopChild(router);
    await closeServer(native.server);
    rmSync(testRoot, { recursive: true, force: true });
  }
});

test("an unreadable oversized native 400 remains byte-for-byte unchanged", async () => {
  const upstreamBody = JSON.stringify({
    error: {
      message: "Bad Request",
      code: "specific_reason_beyond_the_peek_limit",
      param: "input",
    },
  });
  const native = await mockServer(async (request, response) => {
    await bodyJson(request);
    response.writeHead(400, { "Content-Type": "application/json" });
    response.end(upstreamBody);
  });
  const testRoot = mkdtempSync(path.join(os.tmpdir(), "router-native-oversized-error-"));
  const catalogPath = path.join(testRoot, "merged-models.json");
  writeFileSync(catalogPath, JSON.stringify({
    models: [{
      slug: "gpt-native-fixture",
      context_window: 10_000,
      auto_compact_token_limit: 8_000,
    }],
  }));
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_ROUTER_CATALOG: catalogPath,
    CODEX_NATIVE_BASE_URL: `http://127.0.0.1:${native.port}`,
    CODEX_ROUTER_MAX_BUFFERED_RESPONSE_BYTES: "16",
  });
  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    const response = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers: { Authorization: "Bearer native-test", "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "gpt-native-fixture",
        input: [{ type: "message", role: "user", content: "x".repeat(40_000) }],
        stream: false,
      }),
    });
    assert.equal(response.status, 400);
    assert.equal(await response.text(), upstreamBody);
  } finally {
    await stopChild(router);
    await closeServer(native.server);
    rmSync(testRoot, { recursive: true, force: true });
  }
});

test("router health waits for enabled dependencies and ignores disabled forwarders", async () => {
  const testRoot = mkdtempSync(path.join(os.tmpdir(), "router-health-selection-"));
  writeFileSync(
    path.join(testRoot, "enabled-providers.json"),
    `${JSON.stringify({ version: 1, providers: ["kimi-oauth"] })}\n`,
    { mode: 0o600 },
  );
  const healthy = await mockServer(async (request, response) => {
    if (request.url === "/oauth-health") {
      await new Promise((resolve) => setTimeout(resolve, 1_200));
    }
    json(response, 200, { ok: true });
  });
  const unavailableApiPort = await openPort();
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_ROUTER_STATE_DIR: testRoot,
    CODEX_ROUTER_SHOW_ALL_MODELS: "0",
    CODEX_ROUTER_OAUTH_HEALTH_URL: `http://127.0.0.1:${healthy.port}/oauth-health`,
    CODEX_ROUTER_API_HEALTH_URL: `http://127.0.0.1:${unavailableApiPort}/health`,
    CODEX_ROUTER_GROK_OAUTH_HEALTH_URL: `http://127.0.0.1:${healthy.port}/grok-health`,
    CODEX_ROUTER_GATEWAY_HEALTH_URL: `http://127.0.0.1:${healthy.port}/gateway-health`,
    CODEX_ROUTER_QUIET: "1",
  });

  try {
    await waitFor(`http://127.0.0.1:${routerPort}/health`, router);
    const response = await fetch(`http://127.0.0.1:${routerPort}/health`);
    assert.equal(response.status, 200);
  } finally {
    await stopChild(router);
    await closeServer(healthy.server);
    rmSync(testRoot, { recursive: true, force: true });
  }
});

// The Grok OAuth forwarder listens on its own port and was the one forwarder
// nothing probed, so the router could answer `ok` with it dead (#366). It is
// gated on the provider the way the Kimi OAuth forwarder is, because probing a
// port an operator never routes through is noise, not a signal.
test("the Grok OAuth forwarder is probed only when its provider is enabled", async () => {
  const grokProbes = [];
  const healthy = await mockServer((request, response) => {
    if (request.url === "/grok-health") grokProbes.push(request.url);
    json(response, 200, { ok: true, credential_present: true });
  });

  const readHealth = async (providers, grokHealthUrl) => {
    const testRoot = mkdtempSync(path.join(os.tmpdir(), "router-grok-health-"));
    writeFileSync(
      path.join(testRoot, "enabled-providers.json"),
      `${JSON.stringify({ version: 1, providers })}\n`,
      { mode: 0o600 },
    );
    const routerPort = await openPort();
    const router = run("router.mjs", {
      CODEX_ROUTER_PORT: String(routerPort),
      CODEX_ROUTER_STATE_DIR: testRoot,
      CODEX_ROUTER_SHOW_ALL_MODELS: "0",
      CODEX_ROUTER_OAUTH_HEALTH_URL: `http://127.0.0.1:${healthy.port}/oauth-health`,
      CODEX_ROUTER_API_HEALTH_URL: `http://127.0.0.1:${healthy.port}/api-health`,
      CODEX_ROUTER_GROK_OAUTH_HEALTH_URL: grokHealthUrl,
      CODEX_ROUTER_GATEWAY_HEALTH_URL: `http://127.0.0.1:${healthy.port}/gateway-health`,
      CODEX_ROUTER_QUIET: "1",
    });
    try {
      // Readiness is taken from `/models`, not `/health`: the last case here
      // is a router that is deliberately degraded, and `/health` answers 503
      // for exactly that.
      await waitFor(`${routerBase(routerPort)}/models`, router);
      return await (await fetch(`${routerBase(routerPort)}/health`)).json();
    } finally {
      await stopChild(router);
      rmSync(testRoot, { recursive: true, force: true });
    }
  };

  const deadGrokPort = await openPort();
  try {
    const unselected = await readHealth(["deepseek"], `http://127.0.0.1:${deadGrokPort}/health`);
    // Nothing was dialled, so a forwarder nobody routes through cannot drag
    // the router into `degraded` -- it reports standby exactly as a disabled
    // Kimi OAuth forwarder does.
    assert.deepEqual(unselected.grokOauth, { reachable: true, enabled: false });
    assert.deepEqual(unselected.degraded, []);
    assert.equal(unselected.ok, true);
    assert.deepEqual(grokProbes, []);

    const selected = await readHealth(["grok-oauth"], `http://127.0.0.1:${healthy.port}/grok-health`);
    assert.equal(selected.grokOauth.reachable, true);
    assert.equal(selected.ok, true);
    assert.ok(grokProbes.length >= 1, JSON.stringify(grokProbes));

    // ...and a selected forwarder that is down is named, rather than hidden
    // behind an `ok` the operator would have believed.
    const down = await readHealth(["grok-oauth"], `http://127.0.0.1:${deadGrokPort}/health`);
    assert.deepEqual(down.grokOauth, { reachable: false });
    assert.deepEqual(down.degraded, ["grokOauth"]);
    assert.equal(down.ok, false);
  } finally {
    await closeServer(healthy.server);
  }
});

test("selected Antigravity and Devin listeners must be healthy", async () => {
  const healthy = await mockServer((_request, response) => json(response, 200, { ok: true }));
  try {
    for (const [provider, variable, field] of [
      ["antigravity-oauth", "MODEL_ROUTER_ANTIGRAVITY_OAUTH_PORT", "antigravityOauth"],
      ["devin-cli", "MODEL_ROUTER_DEVIN_CLI_PORT", "devinCli"],
    ]) {
      for (const reachable of [true, false]) {
        const state = mkdtempSync(path.join(os.tmpdir(), "selected-listener-health-"));
        writeFileSync(path.join(state, "enabled-providers.json"), JSON.stringify({ version: 1, providers: [provider] }));
        const registry = path.join(state, "registry.json");
        writeFileSync(registry, JSON.stringify({ version: 1,
          providers: [{ id: provider, displayName: "Fixture", ownedBy: "fixture", kind: "oauth", proxyBaseEnv: "FIXTURE_PROXY_BASE" }],
          models: [{ slug: `${provider}/fixture`, gatewayModel: "fixture", upstreamModel: "fixture", provider,
            listed: true, displayName: "Fixture", description: "Synthetic health route", contextWindow: 128000,
            autoCompact: 110000, priority: 1, defaultEffort: "medium", compHash: "fixture",
            reasoningLevels: [{ effort: "medium", description: "Fixture" }], inputModalities: ["text"] }],
        }));
        const port = await openPort();
        const router = run("router.mjs", {
          CODEX_ROUTER_PORT: String(port), CODEX_ROUTER_STATE_DIR: state, MODEL_ROUTER_REGISTRY: registry,
          CODEX_ROUTER_GATEWAY_HEALTH_URL: `http://127.0.0.1:${healthy.port}/health`,
          [variable]: String(reachable ? healthy.port : await openPort()),
        });
        try {
          await waitFor(`${routerBase(port)}/models`, router);
          const response = await fetch(`${routerBase(port)}/health`);
          const payload = await response.json();
          assert.equal(response.status, reachable ? 200 : 503, JSON.stringify(payload));
          assert.equal(payload[field].reachable, reachable);
          assert.deepEqual(payload.degraded, reachable ? [] : [field]);
        } finally {
          await stopChild(router);
          rmSync(state, { recursive: true, force: true });
        }
      }
    }
  } finally { await closeServer(healthy.server); }
});

test("router requires the configured path capability before any model route", async () => {
  const sessionDirectory = mkdtempSync(path.join(os.tmpdir(), "model-router-session-"));
  const sessionIndex = path.join(sessionDirectory, "session_index.jsonl");
  const firstThread = "019f8821-881a-7582-9e60-633bff68789f";
  const secondThread = "019f8832-71e2-7670-87d9-9ff140e78585";
  writeFileSync(sessionIndex, [
    JSON.stringify({ id: firstThread, thread_name: "Checkout release" }),
    JSON.stringify({ id: secondThread, thread_name: "Audit telemetry" }),
  ].join("\n"));
  const gatewayRequests = [];
  const healthAuth = [];
  const gateway = await mockServer(async (request, response) => {
    if (request.method === "GET" && request.url === "/health") {
      healthAuth.push(request.headers.authorization);
      json(response, 200, {
        ok: true,
        credential_present: true,
        credential_source: "protected-test-state",
      });
      return;
    }
    const body = await bodyJson(request);
    gatewayRequests.push({ headers: request.headers, body });
    if (body.input === "hold") {
      await new Promise((resolve) => setTimeout(resolve, 120));
    }
    json(response, 200, { route: "external" });
  });
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    CODEX_ROUTER_OAUTH_HEALTH_URL: `http://127.0.0.1:${gateway.port}/health`,
    CODEX_ROUTER_API_HEALTH_URL: `http://127.0.0.1:${gateway.port}/health`,
    CODEX_ROUTER_GROK_OAUTH_HEALTH_URL: `http://127.0.0.1:${gateway.port}/health`,
    CODEX_ROUTER_GATEWAY_HEALTH_URL: `http://127.0.0.1:${gateway.port}/health`,
    CODEX_ROUTER_SESSION_INDEX: sessionIndex,
    CODEX_ROUTER_QUIET: "1",
  });

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);

    const modelResponse = await fetch(`${routerBase(routerPort)}/models`);
    assert.equal(modelResponse.status, 200);
    const modelCatalog = await modelResponse.json();
    assert.equal(modelCatalog.object, "list");
    assert.ok(Array.isArray(modelCatalog.data));
    assert.ok(Array.isArray(modelCatalog.models));
    assert.deepEqual(
      modelCatalog.data.map((model) => model.id),
      modelCatalog.models.map((model) => model.slug),
    );

    const oldRoute = await fetch(`http://127.0.0.1:${routerPort}/v1/responses`, {
      method: "POST",
      headers: {
        Authorization: "Bearer any-local-value",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ model: "deepseek/deepseek-v4-pro", input: "blocked" }),
    });
    assert.equal(oldRoute.status, 401);

    const wrongCapability = await fetch(
      `http://127.0.0.1:${routerPort}/_codex-router/wrong-caller-capability-with-sufficient-length/v1/models`,
    );
    assert.equal(wrongCapability.status, 401);

    const unauthenticatedPreflight = await fetch(
      `http://127.0.0.1:${routerPort}/v1/responses`,
      { method: "OPTIONS" },
    );
    assert.equal(unauthenticatedPreflight.status, 401);
    assert.equal(gatewayRequests.length, 0);

    const simpleBrowserTransport = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers: {
        Authorization: "Bearer codex-caller-auth",
        "Content-Type": "text/plain",
      },
      body: JSON.stringify({ model: "deepseek/deepseek-v4-pro", input: "blocked" }),
    });
    assert.equal(simpleBrowserTransport.status, 415);

    const browserOrigin = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers: {
        Authorization: "Bearer codex-caller-auth",
        "Content-Type": "application/json",
        Origin: "https://attacker.invalid",
      },
      body: JSON.stringify({ model: "deepseek/deepseek-v4-pro", input: "blocked" }),
    });
    assert.equal(browserOrigin.status, 403);
    assert.equal(gatewayRequests.length, 0);

    const authorized = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Thread-Id": firstThread },
      body: JSON.stringify({ model: "deepseek/deepseek-v4-pro", input: "allowed" }),
    });
    assert.equal(authorized.status, 200);
    assert.equal(gatewayRequests.length, 1);
    assert.equal(gatewayRequests[0].headers.authorization, `Bearer ${INTERNAL_KEY}`);

    const heldRequest = fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Thread-Id": firstThread },
      body: JSON.stringify({ model: "deepseek/deepseek-v4-pro", input: "hold" }),
    });
    const secondHeldRequest = fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Thread-Id": secondThread },
      body: JSON.stringify({ model: "deepseek/deepseek-v4-flash", input: "hold" }),
    });
    let generatingActivity;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const generatingHealth = await fetch(`http://127.0.0.1:${routerPort}/health`);
      generatingActivity = (await generatingHealth.json()).activity;
      if (
        generatingActivity.state === "generating" &&
        generatingActivity.activeCount === 2 &&
        generatingActivity.active?.length === 2
      ) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(generatingActivity.state, "generating");
    assert.equal(generatingActivity.provider, "deepseek");
    assert.equal(generatingActivity.activeCount, 2);
    assert.equal(generatingActivity.active.length, 2);
    assert.deepEqual(
      new Set(generatingActivity.active.map((entry) => entry.model)),
      new Set(["deepseek/deepseek-v4-pro", "deepseek/deepseek-v4-flash"]),
    );
    assert.deepEqual(
      new Set(generatingActivity.active.map((entry) => entry.sessionName)),
      new Set(["Checkout release", "Audit telemetry"]),
    );
    assert.ok(
      ["deepseek/deepseek-v4-pro", "deepseek/deepseek-v4-flash"].includes(
        generatingActivity.model,
      ),
    );
    for (const entry of generatingActivity.active) {
      assert.equal(entry.provider, "deepseek");
      assert.equal(typeof entry.id, "string");
      assert.equal(typeof entry.startedAt, "number");
    }
    assert.equal((await heldRequest).status, 200);
    assert.equal((await secondHeldRequest).status, 200);

    const errorSentinel = "SENSITIVE_ERROR_DETAIL_MUST_NOT_ESCAPE";
    const invalidEncoding = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers: {
        "Content-Encoding": errorSentinel,
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    assert.equal(invalidEncoding.status, 415);
    assert.doesNotMatch(await invalidEncoding.text(), new RegExp(errorSentinel));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.doesNotMatch(router.testErrors(), new RegExp(errorSentinel));

    const publicHealth = await fetch(`http://127.0.0.1:${routerPort}/health`);
    assert.equal(publicHealth.status, 200, await publicHealth.clone().text());
    const publicPayload = await publicHealth.json();
    assert.deepEqual(
      Object.keys(publicPayload).sort(),
      ["activity", "compatibilityLayer", "degraded", "ok", "service", "version"],
    );
    // `degraded` names which local service is unreachable so doctor can say the
    // gateway died rather than "the router is not ready". It is a closed set of
    // fixed local service names -- never a URL, a credential, or the
    // per-service payloads the protected leaf carries.
    assert.ok(
      publicPayload.degraded.every((name) =>
        ["oauth", "api", "grokOauth", "gateway", "antigravityOauth", "devinCli"].includes(name)),
      JSON.stringify(publicPayload.degraded),
    );
    assert.equal(publicPayload.activity.state, "error");

    const protectedHealth = await fetch(`${routerBase(routerPort)}/health`);
    assert.equal(protectedHealth.status, 200);
    const protectedPayload = await protectedHealth.json();
    assert.equal(protectedPayload.oauth.credential_present, true);
    assert.ok(healthAuth.every((value) => value === `Bearer ${INTERNAL_KEY}`));
  } finally {
    await stopChild(router);
    await closeServer(gateway.server);
  }
});

test("plain Codex provider routes accept the caller key as a bearer token", async () => {
  const gatewayRequests = [];
  const gateway = await mockServer(async (request, response) => {
    if (request.method === "GET" && request.url === "/health") {
      json(response, 200, { ok: true, credential_present: true });
      return;
    }
    gatewayRequests.push({ headers: request.headers, body: await bodyJson(request) });
    json(response, 200, { route: "external" });
  });
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    CODEX_ROUTER_OAUTH_HEALTH_URL: `http://127.0.0.1:${gateway.port}/health`,
    CODEX_ROUTER_API_HEALTH_URL: `http://127.0.0.1:${gateway.port}/health`,
    CODEX_ROUTER_GROK_OAUTH_HEALTH_URL: `http://127.0.0.1:${gateway.port}/health`,
    CODEX_ROUTER_GATEWAY_HEALTH_URL: `http://127.0.0.1:${gateway.port}/health`,
    CODEX_ROUTER_QUIET: "1",
  });
  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    const response = await fetch(`http://127.0.0.1:${routerPort}/v1/responses`, {
      method: "POST",
      headers: { Authorization: `Bearer ${CALLER_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "deepseek/deepseek-v4-pro", input: "allowed" }),
    });
    assert.equal(response.status, 200, await response.text());
    assert.equal(gatewayRequests.length, 1);
    assert.equal(gatewayRequests[0].headers.authorization, `Bearer ${INTERNAL_KEY}`);

    const rejected = await fetch(`http://127.0.0.1:${routerPort}/v1/responses`, {
      method: "POST",
      headers: { Authorization: "Bearer unrelated-token", "Content-Type": "application/json" },
      body: JSON.stringify({ model: "deepseek/deepseek-v4-pro", input: "rejected" }),
    });
    assert.equal(rejected.status, 401);
    assert.equal(gatewayRequests.length, 1, "an unrelated bearer reached the gateway");
  } finally {
    await stopChild(router);
    await closeServer(gateway.server);
  }
});

test("plain signed Codex routes accept the current Codex API key", async () => {
  const testRoot = mkdtempSync(path.join(os.tmpdir(), "signed-codex-api-key-route-"));
  const authPath = path.join(testRoot, "auth.json");
  const apiKey = "sk-test-signed-codex-api-key";
  writeFileSync(authPath, JSON.stringify({
    auth_mode: "apikey",
    OPENAI_API_KEY: apiKey,
  }), { mode: 0o600 });
  const gatewayRequests = [];
  const gateway = await mockServer(async (request, response) => {
    if (request.method === "GET" && request.url === "/health") {
      json(response, 200, { ok: true, credential_present: true });
      return;
    }
    gatewayRequests.push({ headers: request.headers, body: await bodyJson(request) });
    json(response, 200, { route: "external" });
  });
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    CODEX_ROUTER_OAUTH_HEALTH_URL: `http://127.0.0.1:${gateway.port}/health`,
    CODEX_ROUTER_API_HEALTH_URL: `http://127.0.0.1:${gateway.port}/health`,
    CODEX_ROUTER_GROK_OAUTH_HEALTH_URL: `http://127.0.0.1:${gateway.port}/health`,
    CODEX_ROUTER_GATEWAY_HEALTH_URL: `http://127.0.0.1:${gateway.port}/health`,
    MODEL_ROUTER_CODEX_AUTH: authPath,
    MODEL_ROUTER_STATE_DIR: path.join(testRoot, "state"),
    CODEX_ROUTER_QUIET: "1",
  });
  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    const response = await fetch(`http://127.0.0.1:${routerPort}/v1/responses`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "deepseek/deepseek-v4-pro", input: "allowed" }),
    });
    assert.equal(response.status, 200, await response.text());
    assert.equal(gatewayRequests.length, 1);
    assert.equal(gatewayRequests[0].headers.authorization, `Bearer ${INTERNAL_KEY}`);
  } finally {
    await stopChild(router);
    await closeServer(gateway.server);
    rmSync(testRoot, { recursive: true, force: true });
  }
});

test("plain signed Codex routes accept only the current Codex session bearer", async () => {
  const testRoot = mkdtempSync(path.join(os.tmpdir(), "signed-codex-route-"));
  const authPath = path.join(testRoot, "auth.json");
  const sessionToken = "test-signed-codex-session-token";
  writeFileSync(authPath, JSON.stringify({
    auth_mode: "chatgpt",
    tokens: { access_token: sessionToken, account_id: "test-account" },
  }), { mode: 0o600 });
  const gatewayRequests = [];
  const gateway = await mockServer(async (request, response) => {
    if (request.method === "GET" && request.url === "/health") {
      json(response, 200, { ok: true, credential_present: true });
      return;
    }
    gatewayRequests.push({ headers: request.headers, body: await bodyJson(request) });
    json(response, 200, { route: "external" });
  });
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    CODEX_ROUTER_OAUTH_HEALTH_URL: `http://127.0.0.1:${gateway.port}/health`,
    CODEX_ROUTER_API_HEALTH_URL: `http://127.0.0.1:${gateway.port}/health`,
    CODEX_ROUTER_GROK_OAUTH_HEALTH_URL: `http://127.0.0.1:${gateway.port}/health`,
    CODEX_ROUTER_GATEWAY_HEALTH_URL: `http://127.0.0.1:${gateway.port}/health`,
    MODEL_ROUTER_CODEX_AUTH: authPath,
    MODEL_ROUTER_STATE_DIR: path.join(testRoot, "state"),
    CODEX_ROUTER_QUIET: "1",
  });
  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    const response = await fetch(`http://127.0.0.1:${routerPort}/v1/responses`, {
      method: "POST",
      headers: { Authorization: `Bearer ${sessionToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "deepseek/deepseek-v4-pro", input: "allowed" }),
    });
    assert.equal(response.status, 200, await response.text());
    assert.equal(gatewayRequests.length, 1);
    assert.equal(gatewayRequests[0].headers.authorization, `Bearer ${INTERNAL_KEY}`);
  } finally {
    await stopChild(router);
    await closeServer(gateway.server);
    rmSync(testRoot, { recursive: true, force: true });
  }
});

test("a canceled request does not flip activity into the error state", async () => {
  const gateway = await mockServer(async (request, response) => {
    if (request.method === "GET" && request.url === "/health") {
      json(response, 200, { ok: true, credential_present: true });
      return;
    }
    const body = await bodyJson(request);
    if (body.input === "hang") {
      // Hold the request open until the router aborts it, then finish so the
      // mock server can close cleanly.
      await new Promise((resolve) => {
        request.once("close", resolve);
        response.once("close", resolve);
      });
      return;
    }
    json(response, 200, { route: "external" });
  });
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    CODEX_ROUTER_OAUTH_HEALTH_URL: `http://127.0.0.1:${gateway.port}/health`,
    CODEX_ROUTER_API_HEALTH_URL: `http://127.0.0.1:${gateway.port}/health`,
    CODEX_ROUTER_GROK_OAUTH_HEALTH_URL: `http://127.0.0.1:${gateway.port}/health`,
    CODEX_ROUTER_GATEWAY_HEALTH_URL: `http://127.0.0.1:${gateway.port}/health`,
    CODEX_ROUTER_QUIET: "1",
  });

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    const canceler = new AbortController();
    const held = fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "deepseek/deepseek-v4-pro", input: "hang" }),
      signal: canceler.signal,
    }).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 150));
    canceler.abort();
    await held;
    await new Promise((resolve) => setTimeout(resolve, 150));

    const health = await fetch(`http://127.0.0.1:${routerPort}/health`);
    const payload = await health.json();
    assert.equal(payload.activity.state, "idle");
    assert.equal(payload.activity.activeCount, 0);
  } finally {
    await stopChild(router);
    await closeServer(gateway.server);
  }
});

test("router refuses a known model whose provider is hidden", async () => {
  const gatewayRequests = [];
  const gateway = await mockServer(async (request, response) => {
    gatewayRequests.push(await bodyJson(request));
    json(response, 200, { route: "external" });
  });
  const routerPort = await openPort();
  const testRoot = mkdtempSync(path.join(os.tmpdir(), "codex-router-hidden-provider-"));
  const stateDir = path.join(testRoot, "state");
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(
    path.join(stateDir, "enabled-providers.json"),
    `${JSON.stringify({ version: 1, providers: ["kimi-oauth"] })}\n`,
  );
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    CODEX_ROUTER_STATE_DIR: stateDir,
    CODEX_ROUTER_SHOW_ALL_MODELS: "0",
    CODEX_ROUTER_QUIET: "1",
  });

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    const response = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers: {
        Authorization: "Bearer CODEX_CALLER_SECRET",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ model: "deepseek/deepseek-v4-pro", input: "test" }),
    });
    assert.equal(response.status, 409);
    assert.equal((await response.json()).error.type, "provider_not_enabled");
    assert.equal(gatewayRequests.length, 0);
  } finally {
    await stopChild(router);
    await closeServer(gateway.server);
    rmSync(testRoot, { recursive: true, force: true });
  }
});

test("router rewrites gateway errors to name the failing provider", async () => {
  const gateway = await mockServer(async (request, response) => {
    await bodyJson(request);
    json(response, 503, {
      error: {
        message:
          "litellm.ServiceUnavailableError: ServiceUnavailableError: OpenAIException - Upstream request failed: Endpoint is unavailable.. Received Model Group=opencode-go-grok-4-5\nAvailable Model Group Fallbacks=None",
        type: null,
        param: null,
        code: "503",
      },
    });
  });
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    CODEX_ROUTER_QUIET: "1",
  });

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    const response = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers: {
        Authorization: "Bearer CODEX_CALLER_SECRET",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ model: "opencode-go-responses/grok-4.5", input: "test" }),
    });
    assert.equal(response.status, 503);
    const payload = await response.json();
    assert.equal(
      payload.error.message,
      "Something is wrong at opencode: Grok 4.5 (opencode Go) is unavailable right now. Retry in a few minutes or switch models. (HTTP 503: Upstream request failed: Endpoint is unavailable.)",
    );
    assert.equal(payload.error.type, "server_error");
    assert.ok(!payload.error.message.includes("litellm"));
  } finally {
    await stopChild(router);
    await closeServer(gateway.server);
  }
});

test("a routed Grok 502 terminates a streamed turn with one SSE error", async () => {
  const gateway = await mockServer(async (request, response) => {
    await bodyJson(request);
    json(response, 502, {
      error: {
        message:
          "litellm.BadGatewayError: BadGatewayError: OpenAIException - The Grok OAuth forwarder could not complete the request. Received Model Group=grok-oauth-grok-4-6\nAvailable Model Group Fallbacks=None LiteLLM Retried: 2 times, LiteLLM Max Retries: 2",
        type: null,
        param: null,
        code: "502",
      },
    });
  });
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    CODEX_ROUTER_QUIET: "1",
  });

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    const jsonResponse = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers: {
        Authorization: "Bearer CODEX_CALLER_SECRET",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "grok-oauth/grok-4.6",
        input: "ordinary non-streaming request",
        stream: false,
      }),
    });
    assert.equal(jsonResponse.status, 502);
    assert.equal((await jsonResponse.json()).error.type, "server_error");

    const response = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers: {
        Authorization: "Bearer CODEX_CALLER_SECRET",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "grok-oauth/grok-4.6",
        input: "continue after the tool result",
        stream: true,
      }),
    });
    const body = await response.text();
    assert.equal(response.status, 200, body);
    assert.match(response.headers.get("content-type"), /text\/event-stream/);
    assert.equal((body.match(/event: error/g) || []).length, 1);
    const eventData = body.split(/\r?\n/).find((line) => line.startsWith("data: {"));
    assert.ok(eventData, body);
    const event = JSON.parse(eventData.slice(5).trim());
    assert.equal(event.type, "error");
    assert.equal(event.code, "server_error");
    assert.match(event.message, /Grok 4\.6 \(OAuth\).*unavailable/);
    assert.match(event.message, /HTTP 502/);
    assert.doesNotMatch(event.message, /litellm/i);
    assert.doesNotMatch(body, /response\.completed/);
    assert.doesNotMatch(body, /data: \[DONE\]/);
  } finally {
    await stopChild(router);
    await closeServer(gateway.server);
  }
});

test("a routed Grok terminal SSE error is recorded as a failed turn", async () => {
  const gateway = await mockServer(async (request, response) => {
    await bodyJson(request);
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(
      [
        'event: response.reasoning_summary_text.delta\n',
        'data: {"type":"response.reasoning_summary_text.delta","delta":"Checking the tool result."}\n\n',
        'event: error\n',
        'data: {"type":"error","code":"local_router_stream_failed","message":"Grok stopped after a tool result and its repair request failed upstream.","param":null}\n\n',
      ].join(""),
    );
  });
  const routerPort = await openPort();
  const stateDir = mkdtempSync(path.join(os.tmpdir(), "codex-router-grok-terminal-error-"));
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    CODEX_ROUTER_STATE_DIR: stateDir,
    CODEX_ROUTER_QUIET: "1",
  });

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    const response = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers: {
        Authorization: "Bearer CODEX_CALLER_SECRET",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "grok-oauth/grok-4.6",
        input: "continue after the tool result",
        stream: true,
      }),
    });
    const body = await response.text();
    assert.equal(response.status, 200, body);
    assert.equal((body.match(/event: error/g) || []).length, 1);
    assert.match(body, /local_router_stream_failed/);

    const event = await waitForUsageEvent(
      stateDir,
      (candidate) => candidate.model === "grok-oauth/grok-4.6",
      router,
    );
    assert.equal(event.provider, "grok-oauth");
    assert.equal(event.status, 502);
    assert.equal("streamAborted" in event, false);
  } finally {
    await stopChild(router);
    await closeServer(gateway.server);
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("a Grok terminal SSE error stays a failed turn when the client leaves the still-open stream", { timeout: 30_000 }, async () => {
  let gatewayRequests = 0;
  const gateway = await mockServer(async (request, response) => {
    await bodyJson(request);
    gatewayRequests += 1;
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write(
      'event: response.reasoning_summary_text.delta\n' +
        'data: {"type":"response.reasoning_summary_text.delta","delta":"Checking the tool result."}\n\n',
    );
    if (gatewayRequests === 1) {
      response.write(
        'event: error\n' +
          'data: {"type":"error","code":"local_router_stream_failed","message":"Grok stopped after a tool result and its repair request failed upstream.","param":null}\n\n',
      );
    }
    // A gateway can keep the stream open after its terminal; the WebSocket
    // edge then aborts it. Hold it until the router lets go.
    await new Promise((resolve) => {
      request.once("close", resolve);
      response.once("close", resolve);
    });
  });
  const routerPort = await openPort();
  const stateDir = mkdtempSync(path.join(os.tmpdir(), "codex-router-grok-open-error-"));
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    CODEX_ROUTER_STATE_DIR: stateDir,
    CODEX_ROUTER_QUIET: "1",
  });
  const request = (signal) =>
    fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers: {
        Authorization: "Bearer CODEX_CALLER_SECRET",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "grok-oauth/grok-4.6",
        input: "continue after the tool result",
        stream: true,
      }),
      signal,
    });

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);

    // The terminal error reaches the client, which then leaves the open stream.
    const leaver = new AbortController();
    const failed = await request(leaver.signal);
    assert.equal(failed.status, 200);
    const reader = failed.body.getReader();
    const decoder = new TextDecoder();
    let body = "";
    while (!body.includes("local_router_stream_failed")) {
      const { value, done } = await reader.read();
      assert.equal(done, false, `the stream ended before its terminal error: ${body}`);
      body += decoder.decode(value, { stream: true });
    }
    leaver.abort();
    const [failure] = await waitForUsageEvents(stateDir, 1, router);
    assert.equal(failure.model, "grok-oauth/grok-4.6");
    assert.equal(failure.status, 502);

    // Negative control: leaving an open Grok stream that reported no failure
    // is still a cancellation, not a provider failure. Leave only once the
    // stream is flowing, the same point the failed turn above was left at;
    // reasoning is liveness, so it reaches the client without a terminal.
    const within = (promise, label) => {
      let timer;
      return Promise.race([
        promise,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`${label} did not arrive`)), 10_000);
        }),
      ]).finally(() => clearTimeout(timer));
    };
    const canceler = new AbortController();
    const flowing = await within(request(canceler.signal), "the open stream's head");
    assert.equal(flowing.status, 200);
    const firstChunk = await within(flowing.body.getReader().read(), "the open stream's reasoning");
    assert.equal(firstChunk.done, false);
    canceler.abort();
    const events = await waitForUsageEvents(stateDir, 2, router);
    assert.equal(events[1].model, "grok-oauth/grok-4.6", JSON.stringify(events));
    assert.equal(events[1].status, 0, JSON.stringify(events));
    assert.equal(gatewayRequests, 2);
  } finally {
    await stopChild(router);
    gateway.server.closeAllConnections?.();
    await closeServer(gateway.server);
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("router dispatches aliased native slugs to the mapped external model", async () => {
  const gatewayRequests = [];
  const gateway = await mockServer(async (request, response) => {
    gatewayRequests.push(await bodyJson(request));
    json(response, 200, { route: "external" });
  });
  const routerPort = await openPort();
  const testRoot = mkdtempSync(path.join(os.tmpdir(), "codex-router-alias-route-"));
  const stateDir = path.join(testRoot, "state");
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(
    path.join(stateDir, "native-aliases.json"),
    `${JSON.stringify({ version: 1, aliases: { "gpt-5.5": "kimi-oauth/k3" } })}\n`,
  );
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    CODEX_ROUTER_STATE_DIR: stateDir,
    CODEX_ROUTER_QUIET: "1",
  });

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    const response = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers: {
        Authorization: "Bearer CODEX_CALLER_SECRET",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ model: "gpt-5.5", input: "alias test" }),
    });
    assert.equal(response.status, 200);
    assert.equal(gatewayRequests.at(-1).model, "kimi-oauth-k3");
  } finally {
    await stopChild(router);
    await closeServer(gateway.server);
    rmSync(testRoot, { recursive: true, force: true });
  }
});

test("native tool-result aging is opt-in and rewrites only consumed old results", async () => {
  const nativeRequests = [];
  const native = await mockServer(async (request, response) => {
    nativeRequests.push({ url: request.url, body: await bodyJson(request) });
    json(response, 200, { route: "native" });
  });

  // A conversation whose first tool result is large, already acted on, and
  // outside the four-newest frontier — exactly the shape aging compacts.
  const bigOutput = "x".repeat(40_000);
  const agableInput = [
    { type: "function_call", call_id: "call-old", name: "shell", arguments: "{}" },
    { type: "function_call_output", call_id: "call-old", output: bigOutput },
    {
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: "acted on it" }],
    },
    ...[1, 2, 3, 4].map((n) => ({
      type: "function_call_output",
      call_id: `call-${n}`,
      output: `small result ${n}`,
    })),
  ];
  const sendInput = async (routerPort, input) =>
    fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers: {
        Authorization: "Bearer CODEX_CALLER_SECRET",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ model: "gpt-5.6-sol",
        tools: [{ type: "function", name: "shell", parameters: { type: "object", properties: {} } }], input }),
    });
  const send = async (routerPort) => sendInput(routerPort, agableInput);

  // Default state: the native path forwards the blob untouched.
  const defaultPort = await openPort();
  const defaultRouter = run("router.mjs", {
    CODEX_ROUTER_PORT: String(defaultPort),
    CODEX_NATIVE_BASE_URL: `http://127.0.0.1:${native.port}/backend-api/codex`,
    CODEX_ROUTER_QUIET: "1",
  });
  try {
    await waitFor(`${routerBase(defaultPort)}/models`, defaultRouter);
    assert.equal((await send(defaultPort)).status, 200);
    assert.equal(nativeRequests.at(-1).body.input[1].output, bigOutput);
  } finally {
    await stopChild(defaultRouter);
  }

  // Opted in: preserve the full blob until the client proves readback. Only
  // then may a receipt replace it and a usage event record savings.
  const stateDir = mkdtempSync(path.join(os.tmpdir(), "native-aging-state-"));
  writeFileSync(
    path.join(stateDir, "tool-result-aging.json"),
    `${JSON.stringify({ version: 1, enabled: true, nativeEnabled: true })}\n`,
    "utf8",
  );
  const agingPort = await openPort();
  const agingRouter = run("router.mjs", {
    CODEX_ROUTER_PORT: String(agingPort),
    CODEX_NATIVE_BASE_URL: `http://127.0.0.1:${native.port}/backend-api/codex`,
    CODEX_ROUTER_QUIET: "1",
    MODEL_ROUTER_STATE_DIR: stateDir,
  });
  try {
    await waitFor(`${routerBase(agingPort)}/models`, agingRouter);
    assert.equal((await send(agingPort)).status, 200);
    const pending = nativeRequests.at(-1).body.input[1].output;
    assert.ok(pending.startsWith(bigOutput), "unverified readback must preserve the full result");
    assert.match(pending, /Router archive readback pending/u);
    const proof = readbackHistory(stateDir, "call-old", "shell");
    assert.equal((await sendInput(agingPort, [...agableInput, ...proof])).status, 200);
    const forwarded = nativeRequests.at(-1).body.input;
    assert.match(forwarded[1].output, /^\[Older tool result compacted by Codex Router/);
    assert.match(forwarded[1].output, /sha256:[0-9a-f]{64}/);
    assert.equal(forwarded.find(item => item.call_id === "call-4").output, "small result 4");

    // Remote compaction V2 arrives on the ordinary Responses endpoint. Even
    // when the operator opted native turns into aging, the summary must read
    // the original tool output rather than the router's compact receipt.
    const compactInput = [...agableInput, ...proof, { type: "compaction_trigger" }];
    assert.equal((await sendInput(agingPort, compactInput)).status, 200);
    const compactForwarded = nativeRequests.at(-1).body.input;
    assert.equal(compactForwarded[1].output, bigOutput);
    assert.deepEqual(compactForwarded.at(-1), { type: "compaction_trigger" });
    // The usage event is appended after the response is relayed; give the
    // router a moment to flush it rather than racing the write.
    const eventsPath = path.join(stateDir, "usage-events.jsonl");
    let aged;
    const deadline = Date.now() + 3_000;
    while (!aged && Date.now() < deadline) {
      if (existsSync(eventsPath)) {
        aged = readFileSync(eventsPath, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
          .find((event) => event.toolResultsAged);
      }
      if (!aged) await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(aged?.toolResultsAged, 1);
    assert.ok(aged.toolResultBytesSaved > 30_000);
  } finally {
    await stopChild(agingRouter);
    rmSync(stateDir, { recursive: true, force: true });
    native.server.close();
  }
});

test("router preserves native auth and isolates every external route", async () => {
  const nativeRequests = [];
  const routedRequests = [];
  const native = await mockServer(async (request, response) => {
    nativeRequests.push({ url: request.url, headers: request.headers, body: await bodyJson(request) });
    json(response, 200, { route: "native" });
  });
  const gateway = await mockServer(async (request, response) => {
    const body = await bodyJson(request);
    routedRequests.push({ url: request.url, headers: request.headers, body });
    if (body.stream === false && Array.isArray(body.input)) {
      json(response, 200, {
        id: "resp-summary",
        object: "response",
        output: [
          {
            type: "message",
            content: [{ type: "output_text", text: "compact summary" }],
          },
        ],
      });
    } else {
      json(response, 200, { route: "external" });
    }
  });
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_NATIVE_BASE_URL: `http://127.0.0.1:${native.port}/backend-api/codex`,
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    CODEX_ROUTER_QUIET: "1",
  });

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    const callerHeaders = {
      Authorization: "Bearer CODEX_CALLER_SECRET",
      "ChatGPT-Account-Id": "account-secret",
      "X-Codex-Installation-Id": "installation-secret",
      Traceparent: "00-0123456789abcdef0123456789abcdef-0123456789abcdef-01",
      Tracestate: "vendor=value",
      "X-OpenAI-Internal-Codex-Responses-Lite": "true",
      "X-Private-Header": "must-not-forward",
      "Content-Type": "application/json",
    };
    const nativePayload = zstdCompressSync(
      Buffer.from(
        JSON.stringify({
          model: "gpt-5.6-sol",
          input: "native test",
          previous_response_id: "remove-me",
          prompt_cache_retention: "24h",
          prompt_cache_options: { ttl: "30m" },
          client_metadata: {
            workspace: "caller-owned",
            "x-codex-turn-metadata": "native-canonical-turn-metadata",
          },
          access_programs: { cyber: "standard" },
        }),
      ),
    );
    const nativeResponse = await fetch(
      `${routerBase(routerPort)}/responses?api_key=PROVIDER_QUERY_SECRET&source=provider`,
      {
      method: "POST",
      headers: { ...callerHeaders, "Content-Encoding": "zstd" },
      body: nativePayload,
      },
    );
    assert.equal(nativeResponse.status, 200);

    for (const [model, gatewayModel] of [
      ["kimi-oauth/k3", "kimi-oauth-k3"],
      ["kimi-api/kimi-k3", "kimi-api-k3"],
      ["deepseek/deepseek-v4-flash", "deepseek-v4-flash"],
      ["deepseek/deepseek-v4-pro", "deepseek-v4-pro"],
      ["grok-api/grok-4.5", "grok-api-grok-4-5"],
      ["anthropic-api/claude-opus-4.8", "anthropic-api-claude-opus-4-8"],
    ]) {
      const response = await fetch(`${routerBase(routerPort)}/responses`, {
        method: "POST",
        headers: callerHeaders,
        body: JSON.stringify({
          model,
          input: "external test",
          client_metadata: {
            workspace: "caller-owned",
            "x-codex-turn-metadata": "routed-canonical-turn-metadata",
            "x-codex-turn-state": "routed-turn-state",
          },
          access_programs: { cyber: "standard" },
        }),
      });
      assert.equal(response.status, 200);
      assert.equal(routedRequests.at(-1).body.model, gatewayModel);
    }

    assert.equal(nativeRequests[0].headers.authorization, "Bearer CODEX_CALLER_SECRET");
    assert.equal(nativeRequests[0].headers["chatgpt-account-id"], "account-secret");
    assert.equal(
      nativeRequests[0].headers.traceparent,
      "00-0123456789abcdef0123456789abcdef-0123456789abcdef-01",
    );
    assert.equal(nativeRequests[0].headers.tracestate, "vendor=value");
    assert.equal(nativeRequests[0].headers["x-openai-internal-codex-responses-lite"], "true");
    assert.equal(nativeRequests[0].headers["x-private-header"], undefined);
    assert.equal(nativeRequests[0].url, "/backend-api/codex/responses");
    assert.doesNotMatch(nativeRequests[0].url, /PROVIDER_QUERY_SECRET/);
    assert.equal(nativeRequests[0].body.previous_response_id, undefined);
    assert.equal(nativeRequests[0].body.prompt_cache_retention, undefined);
    assert.deepEqual(nativeRequests[0].body.prompt_cache_options, { ttl: "30m" });
    // Native OpenAI traffic owns client_metadata and access_programs; only
    // routed traffic drops them.
    assert.deepEqual(nativeRequests[0].body.client_metadata, {
      workspace: "caller-owned",
      "x-codex-turn-metadata": "native-canonical-turn-metadata",
    });
    assert.deepEqual(nativeRequests[0].body.access_programs, {
      cyber: "standard",
    });
    for (const request of routedRequests) {
      assert.equal(request.headers.authorization, `Bearer ${INTERNAL_KEY}`);
      assert.equal(request.headers["chatgpt-account-id"], undefined);
      assert.equal(request.headers["x-codex-installation-id"], undefined);
      assert.equal(request.headers.traceparent, undefined);
      assert.equal(request.headers.tracestate, undefined);
      assert.equal(request.headers["x-openai-internal-codex-responses-lite"], undefined);
      assert.equal(request.headers["x-private-header"], undefined);
      assert.equal(request.body.client_metadata, undefined);
      assert.equal(request.body.access_programs, undefined);
    }
  } finally {
    await stopChild(router);
    await Promise.all([closeServer(native.server), closeServer(gateway.server)]);
  }
});

test("substituted native compaction omits the ordinary Responses store policy", async () => {
  const nativeRequests = [];
  const native = await mockServer(async (request, response) => {
    nativeRequests.push({
      url: request.url,
      headers: request.headers,
      body: await bodyJson(request),
    });
    json(response, 200, { id: "native-ok", output: [] });
  });
  const testRoot = mkdtempSync(path.join(os.tmpdir(), "native-compact-store-"));
  const authPath = path.join(testRoot, "auth.json");
  writeFileSync(
    authPath,
    JSON.stringify({
      auth_mode: "chatgpt",
      tokens: {
        access_token: "test-native-session-token",
        account_id: "test-native-account",
      },
    }),
    { mode: 0o600 },
  );
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_NATIVE_BASE_URL: `http://127.0.0.1:${native.port}/backend-api/codex`,
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${native.port}/v1`,
    CODEX_ROUTER_NATIVE_SESSION_FALLBACK: "1",
    MODEL_ROUTER_CODEX_AUTH: authPath,
    MODEL_ROUTER_STATE_DIR: path.join(testRoot, "state"),
    CODEX_ROUTER_QUIET: "1",
  });

  const headers = {
    Authorization: `Bearer ${CALLER_KEY}`,
    "Content-Type": "application/json",
  };
  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    const ordinary = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers,
      body: JSON.stringify({ model: "gpt-5.6-sol", input: "hello", store: true }),
    });
    assert.equal(ordinary.status, 200, await ordinary.text());

    const ordinaryWithInclude = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: "gpt-5.6-sol",
        input: "hello again",
        include: ["web_search_call.action.sources"],
      }),
    });
    assert.equal(ordinaryWithInclude.status, 200, await ordinaryWithInclude.text());

    const ordinaryWithReasoningInclude = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: "gpt-5.6-sol",
        input: "one more time",
        include: ["reasoning.encrypted_content", "web_search_call.action.sources"],
      }),
    });
    assert.equal(
      ordinaryWithReasoningInclude.status,
      200,
      await ordinaryWithReasoningInclude.text(),
    );

    const compact = await fetch(`${routerBase(routerPort)}/responses/compact`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: "gpt-5.6-sol",
        input: [{ type: "item_reference", id: "rs_not-persisted-by-prior-turn" }],
        store: true,
        include: ["reasoning.encrypted_content"],
      }),
    });
    assert.equal(compact.status, 200, await compact.text());

    assert.equal(nativeRequests.length, 4);
    assert.equal(nativeRequests[0].url, "/backend-api/codex/responses");
    assert.equal(nativeRequests[0].body.store, false);
    assert.deepEqual(nativeRequests[0].body.include, ["reasoning.encrypted_content"]);
    assert.deepEqual(nativeRequests[1].body.include, [
      "web_search_call.action.sources",
      "reasoning.encrypted_content",
    ]);
    assert.deepEqual(nativeRequests[2].body.include, [
      "reasoning.encrypted_content",
      "web_search_call.action.sources",
    ]);
    assert.equal(nativeRequests[3].url, "/backend-api/codex/responses/compact");
    assert.equal("store" in nativeRequests[3].body, false);
    assert.equal("include" in nativeRequests[3].body, false);
    assert.deepEqual(nativeRequests[3].body.input, [
      { type: "item_reference", id: "rs_not-persisted-by-prior-turn" },
    ]);
    for (const request of nativeRequests) {
      assert.equal(request.headers.authorization, "Bearer test-native-session-token");
      assert.equal(request.headers["chatgpt-account-id"], "test-native-account");
      assert.equal(request.headers.authorization.includes(CALLER_KEY), false);
    }
  } finally {
    await stopChild(router);
    await closeServer(native.server);
    rmSync(testRoot, { recursive: true, force: true });
  }
});

test("native passthrough clamps a stale effort after a model switch", async () => {
  const nativeRequests = [];
  const native = await mockServer(async (request, response) => {
    nativeRequests.push(await bodyJson(request));
    json(response, 200, { id: "native-ok", output: [] });
  });
  const testRoot = mkdtempSync(path.join(os.tmpdir(), "native-effort-switch-"));
  const stateDir = path.join(testRoot, "state");
  const codexHome = path.join(testRoot, "codex");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(codexHome, { recursive: true });
  writeFileSync(
    path.join(stateDir, "native-models.json"),
    JSON.stringify({
      models: [{
        slug: "gpt-6-astra",
        supported_reasoning_levels: ["low", "medium", "high", "xhigh", "max"].map(
          (effort) => ({ effort, description: effort }),
        ),
      }],
    }),
  );
  const authPath = path.join(testRoot, "auth.json");
  writeFileSync(
    authPath,
    JSON.stringify({
      auth_mode: "chatgpt",
      tokens: {
        access_token: "test-native-session-token",
        account_id: "test-native-account",
      },
    }),
    { mode: 0o600 },
  );
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_NATIVE_BASE_URL: `http://127.0.0.1:${native.port}/backend-api/codex`,
    CODEX_ROUTER_NATIVE_SESSION_FALLBACK: "1",
    MODEL_ROUTER_CODEX_AUTH: authPath,
    MODEL_ROUTER_STATE_DIR: stateDir,
    CODEX_HOME: codexHome,
    CODEX_ROUTER_QUIET: "1",
  });
  const headers = {
    Authorization: `Bearer ${CALLER_KEY}`,
    "Content-Type": "application/json",
  };

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    for (const effort of ["minimal", "high", "future"]) {
      const response = await fetch(`${routerBase(routerPort)}/responses`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: "gpt-6-astra",
          input: "hello",
          reasoning: { effort, summary: "auto" },
        }),
      });
      assert.equal(response.status, 200, await response.text());
    }

    assert.equal(nativeRequests[0].reasoning.effort, "low");
    assert.equal(nativeRequests[0].reasoning.summary, "auto");
    assert.equal(nativeRequests[1].reasoning.effort, "high");
    assert.equal(nativeRequests[2].reasoning.effort, "future");
    assert.match(
      router.testErrors(),
      /normalized stale native reasoning effort model=gpt-6-astra .*from=minimal to=low/,
    );
  } finally {
    await stopChild(router);
    await closeServer(native.server);
    rmSync(testRoot, { recursive: true, force: true });
  }
});

test("native passthrough clamps stale reasoning effort in replayed configuration_update items on /responses and /responses/compact", async () => {
  const nativeRequests = [];
  const native = await mockServer(async (request, response) => {
    nativeRequests.push({ url: request.url, body: await bodyJson(request) });
    json(response, 200, { id: "native-ok", output: [] });
  });
  const testRoot = mkdtempSync(path.join(os.tmpdir(), "native-config-update-effort-"));
  const stateDir = path.join(testRoot, "state");
  const codexHome = path.join(testRoot, "codex");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(codexHome, { recursive: true });
  writeFileSync(
    path.join(stateDir, "native-models.json"),
    JSON.stringify({
      models: [{
        slug: "gpt-6-astra",
        supported_reasoning_levels: ["low", "medium", "high", "xhigh", "max"].map(
          (effort) => ({ effort, description: effort }),
        ),
      }],
    }),
  );
  const authPath = path.join(testRoot, "auth.json");
  writeFileSync(
    authPath,
    JSON.stringify({
      auth_mode: "chatgpt",
      tokens: {
        access_token: "test-native-session-token",
        account_id: "test-native-account",
      },
    }),
    { mode: 0o600 },
  );
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_NATIVE_BASE_URL: `http://127.0.0.1:${native.port}/backend-api/codex`,
    CODEX_ROUTER_NATIVE_SESSION_FALLBACK: "1",
    MODEL_ROUTER_CODEX_AUTH: authPath,
    MODEL_ROUTER_STATE_DIR: stateDir,
    CODEX_HOME: codexHome,
    CODEX_ROUTER_QUIET: "1",
  });
  const headers = {
    Authorization: `Bearer ${CALLER_KEY}`,
    "Content-Type": "application/json",
  };
  const replayedInput = [
    { role: "user", content: "earlier turn" },
    { type: "configuration_update", reasoning: { effort: "minimal", summary: "auto" } },
    { type: "configuration_update", reasoning: { effort: "future" } },
  ];

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    for (const endpoint of ["/responses", "/responses/compact"]) {
      const response = await fetch(`${routerBase(routerPort)}${endpoint}`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: "gpt-6-astra",
          input: replayedInput,
          reasoning: { effort: "medium" },
        }),
      });
      assert.equal(response.status, 200, await response.text());
    }

    assert.equal(nativeRequests.length, 2);
    assert.equal(nativeRequests[0].url, "/backend-api/codex/responses");
    assert.equal(nativeRequests[1].url, "/backend-api/codex/responses/compact");
    for (const sent of nativeRequests) {
      assert.equal(sent.body.reasoning.effort, "medium");
      assert.deepEqual(sent.body.input[0], { role: "user", content: "earlier turn" });
      assert.deepEqual(sent.body.input[1], {
        type: "configuration_update",
        reasoning: { effort: "low", summary: "auto" },
      });
      assert.deepEqual(sent.body.input[2], {
        type: "configuration_update",
        reasoning: { effort: "future" },
      });
    }
    assert.match(
      router.testErrors(),
      /normalized stale native reasoning effort model=gpt-6-astra field=input\.configuration_update\.reasoning\.effort from=minimal to=low/,
    );
  } finally {
    await stopChild(router);
    await closeServer(native.server);
    rmSync(testRoot, { recursive: true, force: true });
  }
});

test("router permits a compressed context larger than the encoded request limit", async () => {
  let receivedInputLength = 0;
  const native = await mockServer(async (request, response) => {
    const payload = await bodyJson(request);
    // A substituted caller's string input reaches the backend as the one user
    // message it stands for (#862); the text itself is what must survive.
    receivedInputLength = payload.input[0].content[0].text.length;
    json(response, 200, { id: "large-context-ok", output: [] });
  });
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_NATIVE_BASE_URL: `http://127.0.0.1:${native.port}`,
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${native.port}`,
    CODEX_ROUTER_QUIET: "1",
    MODEL_ROUTER_MAX_BODY_BYTES: String(64 * 1024),
    MODEL_ROUTER_MAX_DECODED_BODY_BYTES: String(4 * 1024 * 1024),
  });

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    const input = "x".repeat(1_500_000);
    const compressed = zstdCompressSync(
      Buffer.from(JSON.stringify({ model: "gpt-5.6-sol", input })),
    );
    assert.ok(compressed.length < 64 * 1024);

    const response = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${CALLER_KEY}`,
        "Content-Type": "application/json",
        "Content-Encoding": "zstd",
      },
      body: compressed,
    });

    assert.equal(response.status, 200, await response.text());
    assert.equal(receivedInputLength, input.length);
  } finally {
    await stopChild(router);
    await closeServer(native.server);
  }
});

test("Responses ingress preserves explicit wire and staged decoded limits", async () => {
  const seen = [];
  const native = await mockServer(async (request, response) => {
    seen.push(await bodyJson(request));
    json(response, 200, { id: "within-limits", output: [] });
  });
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_NATIVE_BASE_URL: `http://127.0.0.1:${native.port}`,
    MODEL_ROUTER_MAX_BODY_BYTES: "256",
    MODEL_ROUTER_MAX_DECODED_BODY_BYTES: "4096",
    CODEX_ROUTER_QUIET: "1",
  });
  function sendChunked(body, encoding) {
    return new Promise((resolve, reject) => {
      const request = http.request(`${routerBase(routerPort)}/responses`, {
        method: "POST", headers: { "Content-Type": "application/json", ...(encoding ? { "Content-Encoding": encoding } : {}) },
      }, (response) => {
        response.resume();
        response.on("end", () => resolve(response.statusCode));
      });
      request.on("error", reject);
      for (let offset = 0; offset < body.length; offset += 32) request.write(body.subarray(offset, offset + 32));
      request.end();
    });
  }
  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    const uncompressed = Buffer.from(JSON.stringify({ model: "native-limit-test", input: "x".repeat(300) }));
    assert.equal(await sendChunked(uncompressed), 413);
    const incompressible = gzipSync(Buffer.from(JSON.stringify({
      model: "native-limit-test", input: Array.from({ length: 120 }, (_, index) => `${index}: abc`).join("|"),
    })));
    assert.ok(incompressible.length > 256);
    assert.equal(await sendChunked(incompressible, "gzip"), 413);
    const accepted = gzipSync(Buffer.from(JSON.stringify({ model: "native-limit-test", input: "x".repeat(1_000) })));
    assert.ok(accepted.length < 256);
    assert.equal(await sendChunked(accepted, "gzip"), 200);
    assert.equal(seen.length, 1);
    const small = gzipSync(Buffer.from('{"model":"native-limit-test","input":"small"}'));
    const header = Buffer.from(small.subarray(0, 10));
    header[3] |= 0x10;
    const intermediate = Buffer.concat([header, Buffer.alloc(65_536, 65), Buffer.from([0]), small.subarray(10)]);
    const bomb = gzipSync(intermediate);
    assert.ok(bomb.length < 256);
    assert.equal(await sendChunked(bomb, "gzip, gzip"), 413);
    assert.equal(seen.length, 1, "every rejection must happen before an upstream request");
    assert.equal((await fetch(`${routerBase(routerPort)}/models`)).status, 200);
  } finally {
    await stopChild(router);
    await closeServer(native.server);
  }
});

test("router hands the native backend a compressed body instead of inflated JSON", async () => {
  const seen = [];
  const native = await mockServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    const encoding = request.headers["content-encoding"];
    let decoded;
    try {
      decoded = encoding === "zstd" ? zstdDecompressSync(raw, {
        params: { [zlibConstants.ZSTD_d_windowLogMax]: 19 },
      }) : raw;
    } catch (error) {
      seen.push({ encoding, decodeError: error.code });
      json(response, 400, { detail: "Bad Request" });
      return;
    }
    seen.push({ encoding, wireBytes: raw.length, payload: JSON.parse(decoded.toString("utf8")) });
    json(response, 200, { id: "ok", output: [] });
  });
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_NATIVE_BASE_URL: `http://127.0.0.1:${native.port}`,
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${native.port}`,
    CODEX_ROUTER_QUIET: "1",
  });

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    // A real turn: far past the threshold, and compressible the way a
    // conversation is rather than the way a run of one character is.
    const text = Array.from(
      { length: 40_000 },
      (_, index) => `line ${index}: the quick brown fox jumps over the lazy dog`,
    ).join("\n");
    const big = JSON.stringify({
      model: "gpt-5.6-sol",
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text }] }],
    });
    // Negative control: the original encoder's frame exceeds this decoder's
    // 512 KiB window, even though an unconstrained local round trip succeeds.
    const oldFrame = zstdCompressSync(Buffer.from(big));
    assert.throws(() => zstdDecompressSync(oldFrame, {
      params: { [zlibConstants.ZSTD_d_windowLogMax]: 19 },
    }), /Frame requires too much memory/);

    const response = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers: { Authorization: `Bearer ${CALLER_KEY}`, "Content-Type": "application/json" },
      body: big,
    });
    assert.equal(response.status, 200, await response.text());

    const [call] = seen;
    assert.equal(call.encoding, "zstd");
    // The point of the exercise: fewer bytes on the wire than the router holds
    // in memory, and the backend still receives the exact turn.
    assert.ok(call.wireBytes < big.length / 2, `${call.wireBytes} vs ${big.length}`);
    assert.equal(call.payload.input[0].content[0].text, text);
  } finally {
    await stopChild(router);
    await closeServer(native.server);
  }
});

test("a small native turn is sent unencoded, exactly as it always was", async () => {
  const seen = [];
  const native = await mockServer(async (request, response) => {
    seen.push({ encoding: request.headers["content-encoding"], body: await bodyJson(request) });
    json(response, 200, { id: "ok", output: [] });
  });
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_NATIVE_BASE_URL: `http://127.0.0.1:${native.port}`,
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${native.port}`,
    CODEX_ROUTER_QUIET: "1",
  });

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    const response = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers: { Authorization: `Bearer ${CALLER_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "gpt-5.6-sol", input: "hello" }),
    });
    assert.equal(response.status, 200, await response.text());
    assert.equal(seen[0].encoding, undefined);
    // Unencoded, with the substituted caller's string shorthand in the list
    // form the backend requires (#862).
    assert.deepEqual(seen[0].body.input, [
      { type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] },
    ]);
  } finally {
    await stopChild(router);
    await closeServer(native.server);
  }
});

test("router relays encrypted Codex subagent payloads before external routing", async () => {
  const nativeRequests = [];
  const native = await mockServer(async (request, response) => {
    nativeRequests.push({ headers: request.headers, body: await bodyJson(request) });
    const relayArguments = JSON.stringify({ payload: "Inspect /tmp/capture.png harshly." });
    const relayEvents = [
      {
        type: "response.output_item.added",
        item: {
          type: "function_call",
          id: "fc_relay",
          name: "relay_external_agent_payload",
          arguments: "",
        },
      },
      {
        type: "response.function_call_arguments.delta",
        item_id: "fc_relay",
        delta: relayArguments.slice(0, 17),
      },
      {
        type: "response.function_call_arguments.delta",
        item_id: "fc_relay",
        delta: relayArguments.slice(17),
      },
      {
        type: "response.function_call_arguments.done",
        item_id: "fc_relay",
        arguments: relayArguments,
      },
      { type: "response.completed", response: { status: "completed", output: [] } },
    ];
    const event = `${relayEvents
      .map((entry) => `event: ${entry.type}\ndata: ${JSON.stringify(entry)}\n\n`)
      .join("")}data: [DONE]\n\n`;
    response.writeHead(200, { "Content-Type": "application/octet-stream" });
    response.write(event.slice(0, 37));
    response.write(event.slice(37, 103));
    response.end(event.slice(103));
  });
  const gatewayRequests = [];
  const gateway = await mockServer(async (request, response) => {
    gatewayRequests.push({ headers: request.headers, body: await bodyJson(request) });
    json(response, 200, { route: "external" });
  });
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_NATIVE_BASE_URL: `http://127.0.0.1:${native.port}/backend-api/codex`,
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    CODEX_ROUTER_QUIET: "1",
  });

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    const response = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers: {
        Authorization: "Bearer CHATGPT_SESSION_TOKEN",
        "ChatGPT-Account-Id": "account-id",
        "Content-Type": "application/json",
        "x-openai-internal-codex-responses-lite": "true",
        "x-codex-turn-state": "parent-turn-affinity",
      },
      body: JSON.stringify({
        model: "kimi-oauth/k3",
        stream: false,
        input: [
          {
            type: "agent_message",
            author: "/root",
            recipient: "/root/critic",
            content: [
              {
                type: "input_text",
                text: "Message Type: NEW_TASK\nTask name: /root/critic\nSender: /root\nPayload:\n",
              },
              { type: "encrypted_content", encrypted_content: "gAAAAA-test-payload=" },
            ],
          },
        ],
      }),
    });

    assert.equal(response.status, 200, await response.text());
    assert.equal(nativeRequests.length, 1);
    assert.equal(nativeRequests[0].headers["x-openai-internal-codex-responses-lite"], undefined);
    assert.equal(nativeRequests[0].headers["x-codex-turn-state"], undefined);
    assert.equal(nativeRequests[0].headers.authorization, "Bearer CHATGPT_SESSION_TOKEN");
    assert.equal(nativeRequests[0].headers["chatgpt-account-id"], "account-id");
    assert.equal(nativeRequests[0].body.model, "gpt-5.6-sol");
    assert.equal(nativeRequests[0].body.stream, true);
    assert.equal(nativeRequests[0].body.tool_choice.name, "relay_external_agent_payload");
    assert.equal(gatewayRequests.length, 1);
    const content = gatewayRequests[0].body.input[0].content;
    assert.equal(content.some((part) => part.type === "encrypted_content"), false);
    assert.equal(content.at(-1).text, "Inspect /tmp/capture.png harshly.");

    const cachedResponse = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers: {
        Authorization: "Bearer CHATGPT_SESSION_TOKEN",
        "ChatGPT-Account-Id": "account-id",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "kimi-oauth/k3",
        stream: false,
        input: [
          {
            type: "agent_message",
            content: [
              {
                type: "input_text",
                text: "Message Type: NEW_TASK\nTask name: /root/critic\nSender: /root\nPayload:\n",
              },
              { type: "encrypted_content", encrypted_content: "gAAAAA-test-payload=" },
            ],
          },
        ],
      }),
    });
    assert.equal(cachedResponse.status, 200, await cachedResponse.text());
    assert.equal(nativeRequests.length, 1);

    const plaintextResponse = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers: {
        Authorization: "Bearer CHATGPT_SESSION_TOKEN",
        "ChatGPT-Account-Id": "account-id",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "kimi-oauth/k3",
        stream: false,
        input: [
          {
            type: "agent_message",
            content: [
              {
                type: "input_text",
                text: "Message Type: NEW_TASK\nTask name: /root/critic\nSender: /root\nPayload:\n",
              },
              {
                type: "encrypted_content",
                encrypted_content: "External parent returned plaintext directly.",
              },
            ],
          },
        ],
      }),
    });
    assert.equal(plaintextResponse.status, 200, await plaintextResponse.text());
    assert.equal(nativeRequests.length, 1);
    const plaintextContent = gatewayRequests[2].body.input[0].content;
    assert.equal(plaintextContent.some((part) => part.type === "encrypted_content"), false);
    assert.equal(
      plaintextContent.at(-1).text,
      "External parent returned plaintext directly.",
    );
  } finally {
    await stopChild(router);
    await Promise.all([closeServer(native.server), closeServer(gateway.server)]);
  }
});

test("router preserves relay 401 so Codex can refresh authentication", async () => {
  let nativeRequests = 0;
  const native = await mockServer(async (_request, response) => {
    nativeRequests += 1;
    json(response, 401, { error: { message: "native sign-in required" } });
  });
  let gatewayRequests = 0;
  const gateway = await mockServer(async (_request, response) => {
    gatewayRequests += 1;
    json(response, 200, { route: "external" });
  });
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_NATIVE_BASE_URL: `http://127.0.0.1:${native.port}/backend-api/codex`,
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    CODEX_ROUTER_QUIET: "1",
  });

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    const response = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers: {
        Authorization: "Bearer expired-session",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "grok-oauth/grok-4.5",
        input: [
          {
            type: "agent_message",
            content: [
              { type: "input_text", text: "Message Type: MESSAGE\nPayload:\n" },
              { type: "encrypted_content", encrypted_content: "gAAAAA-unreadable=" },
            ],
          },
        ],
      }),
    });
    assert.equal(response.status, 401);
    const body = await response.json();
    assert.equal(body.error.code, "ERR_NATIVE_AGENT_RELAY_UNAUTHORIZED");
    assert.doesNotMatch(JSON.stringify(body), /native sign-in required/u);
    assert.equal(nativeRequests, 1);
    assert.equal(gatewayRequests, 0);

    const retry = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers: {
        Authorization: "Bearer refreshed-session",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "grok-oauth/grok-4.5",
        input: [
          {
            type: "agent_message",
            content: [
              { type: "input_text", text: "Message Type: MESSAGE\nPayload:\n" },
              { type: "encrypted_content", encrypted_content: "gAAAAA-unreadable=" },
            ],
          },
        ],
      }),
    });
    assert.equal(retry.status, 401);
    assert.equal(nativeRequests, 2, "401 must not enter the 429 anti-storm cache");
    assert.equal(gatewayRequests, 0);
  } finally {
    await stopChild(router);
    await Promise.all([closeServer(native.server), closeServer(gateway.server)]);
  }
});

for (const sseError of [false, true]) {
test(`router preserves relay 429 and suppresses repeated native attempts per account (${sseError ? "SSE" : "HTTP"})`, async () => {
  let nativeRequests = 0;
  const native = await mockServer(async (request, response) => {
    nativeRequests += 1;
    await bodyJson(request);
    if (sseError) {
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.end(`data: ${JSON.stringify({ type: "error", error: {
        code: "rate_limit_exceeded", message: "native relay quota exhausted",
      } })}\n\n`);
    } else {
      json(response, 429, { error: { message: "native relay quota exhausted" } });
    }
  });
  let gatewayRequests = 0;
  const gateway = await mockServer(async (_request, response) => {
    gatewayRequests += 1;
    json(response, 200, { route: "external" });
  });
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_NATIVE_BASE_URL: `http://127.0.0.1:${native.port}/backend-api/codex`,
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    CODEX_ROUTER_AGENT_RELAY_FAILURE_BACKOFF_MS: "250",
    CODEX_ROUTER_QUIET: "1",
  });

  const relayRequest = (account) =>
    fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers: {
        Authorization: "Bearer CHATGPT_SESSION_TOKEN",
        "ChatGPT-Account-Id": account,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "kimi-oauth/k3",
        stream: false,
        input: [
          {
            type: "agent_message",
            content: [
              { type: "input_text", text: "Message Type: NEW_TASK\nPayload:\n" },
              { type: "encrypted_content", encrypted_content: "gAAAAA-rate-limited=" },
            ],
          },
        ],
      }),
    });

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    const first = await relayRequest("account-a");
    assert.equal(first.status, 429);
    const firstBody = await first.json();
    assert.equal(firstBody.error.code, "ERR_NATIVE_AGENT_RELAY_RATE_LIMITED");
    assert.doesNotMatch(JSON.stringify(firstBody), /native relay quota exhausted/u);
    assert.equal(nativeRequests, 1);
    assert.equal(gatewayRequests, 0);

    const repeated = await relayRequest("account-a");
    assert.equal(repeated.status, 429);
    assert.equal(nativeRequests, 1, "same account and ciphertext should use the backoff cache");

    const otherAccount = await relayRequest("account-b");
    assert.equal(otherAccount.status, 429);
    assert.equal(nativeRequests, 2, "relay failures must stay partitioned by native account");

    await new Promise((resolve) => setTimeout(resolve, 300));
    const afterBackoff = await relayRequest("account-a");
    assert.equal(afterBackoff.status, 429);
    assert.equal(nativeRequests, 3, "relay should retry native after the short backoff expires");
    assert.equal(gatewayRequests, 0);
  } finally {
    await stopChild(router);
    await Promise.all([closeServer(native.server), closeServer(gateway.server)]);
  }
});
}

test("router sends standalone image requests only to the native OpenAI backend", async () => {
  const nativeRequests = [];
  const native = await mockServer(async (request, response) => {
    nativeRequests.push({
      url: request.url,
      headers: request.headers,
      body: await bodyJson(request),
    });
    json(response, 200, { data: [{ b64_json: "test-image" }] });
  });
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_NATIVE_BASE_URL: `http://127.0.0.1:${native.port}/backend-api/codex`,
    CODEX_ROUTER_QUIET: "1",
  });
  const headers = {
    Authorization: "Bearer CODEX_CALLER_SECRET",
    "ChatGPT-Account-Id": "account-secret",
    "X-Codex-Installation-Id": "installation-secret",
    "X-Private-Header": "must-not-forward",
    "Content-Type": "application/json",
  };

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    const generationBody = zstdCompressSync(
      Buffer.from(
        JSON.stringify({
          model: "gpt-image-2",
          prompt: "generate a game world",
          size: "auto",
        }),
      ),
    );
    const generation = await fetch(`${routerBase(routerPort)}/images/generations`, {
      method: "POST",
      headers: { ...headers, "Content-Encoding": "zstd" },
      body: generationBody,
    });
    assert.equal(generation.status, 200);

    const edit = await fetch(`${routerBase(routerPort)}/images/edits`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: "gpt-image-2",
        prompt: "add a game controller",
        images: [{ image_url: "data:image/png;base64,dGVzdA==" }],
      }),
    });
    assert.equal(edit.status, 200);

    assert.deepEqual(
      nativeRequests.map((request) => request.url),
      [
        "/backend-api/codex/images/generations",
        "/backend-api/codex/images/edits",
      ],
    );
    assert.equal(nativeRequests[0].headers.authorization, "Bearer CODEX_CALLER_SECRET");
    assert.equal(nativeRequests[0].headers["chatgpt-account-id"], "account-secret");
    assert.equal(nativeRequests[0].headers["x-codex-installation-id"], "installation-secret");
    assert.equal(nativeRequests[0].headers["x-private-header"], undefined);
    assert.equal(nativeRequests[0].headers["content-encoding"], undefined);
    assert.equal(nativeRequests[0].body.model, "gpt-image-2");
    assert.equal(nativeRequests[1].body.images[0].image_url, "data:image/png;base64,dGVzdA==");

    const unsupported = await fetch(`${routerBase(routerPort)}/audio/speech`, {
      method: "POST",
      headers,
      body: "{}",
    });
    assert.equal(unsupported.status, 404);
    assert.equal(nativeRequests.length, 2);
  } finally {
    await stopChild(router);
    await closeServer(native.server);
  }
});

test("router sends standalone web search only to the native OpenAI backend", async () => {
  const nativeRequests = [];
  const native = await mockServer(async (request, response) => {
    nativeRequests.push({
      url: request.url,
      headers: request.headers,
      body: await bodyJson(request),
    });
    json(response, 200, {
      output: "search result",
      results: [{ type: "text_result", ref_id: "turn0search0" }],
    });
  });
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_NATIVE_BASE_URL: `http://127.0.0.1:${native.port}/backend-api/codex`,
    CODEX_ROUTER_QUIET: "1",
  });
  const headers = {
    Authorization: "Bearer CODEX_CALLER_SECRET",
    "ChatGPT-Account-Id": "account-secret",
    "X-Codex-Installation-Id": "installation-secret",
    "X-Codex-Turn-Metadata": "turn-metadata",
    "X-Private-Header": "must-not-forward",
    "Content-Type": "application/json",
  };

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    const searchBody = zstdCompressSync(
      Buffer.from(
        JSON.stringify({
          id: "search-session",
          model: "gpt-5.6-sol",
          commands: { search_query: [{ q: "OpenAI news" }] },
          settings: { external_web_access: true },
        }),
      ),
    );
    const search = await fetch(`${routerBase(routerPort)}/alpha/search?source=codex&api_key=PROVIDER_QUERY_SECRET`, {
      method: "POST",
      headers: { ...headers, "Content-Encoding": "zstd" },
      body: searchBody,
    });
    const searchPayload = await search.json();
    assert.equal(search.status, 200, JSON.stringify(searchPayload));
    assert.deepEqual(searchPayload, {
      output: "search result",
      results: [{ type: "text_result", ref_id: "turn0search0" }],
    });

    assert.equal(nativeRequests.length, 1);
    assert.equal(nativeRequests[0].url, "/backend-api/codex/alpha/search?source=codex");
    assert.doesNotMatch(nativeRequests[0].url, /PROVIDER_QUERY_SECRET/);
    assert.equal(nativeRequests[0].headers.authorization, "Bearer CODEX_CALLER_SECRET");
    assert.equal(nativeRequests[0].headers["chatgpt-account-id"], "account-secret");
    assert.equal(nativeRequests[0].headers["x-codex-installation-id"], "installation-secret");
    assert.equal(nativeRequests[0].headers["x-codex-turn-metadata"], "turn-metadata");
    assert.equal(nativeRequests[0].headers["x-private-header"], undefined);
    assert.equal(nativeRequests[0].headers["content-encoding"], undefined);
    assert.equal(nativeRequests[0].body.model, "gpt-5.6-sol");
    assert.deepEqual(nativeRequests[0].body.commands.search_query, [{ q: "OpenAI news" }]);

    const unsupported = await fetch(`${routerBase(routerPort)}/alpha/embeddings`, {
      method: "POST",
      headers,
      body: "{}",
    });
    assert.equal(unsupported.status, 404);
    assert.equal(nativeRequests.length, 1);
  } finally {
    await stopChild(router);
    await closeServer(native.server);
  }
});

test("native web search fails closed without a ChatGPT session", async () => {
  let nativeRequests = 0;
  const native = await mockServer(async (request, response) => {
    nativeRequests += 1;
    await bodyJson(request);
    json(response, 200, { output: "unexpected native response" });
  });
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_NATIVE_BASE_URL: `http://127.0.0.1:${native.port}/backend-api/codex`,
    CODEX_ROUTER_NATIVE_SESSION_FALLBACK: "0",
    CODEX_ROUTER_QUIET: "1",
  });

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    const response = await fetch(`${routerBase(routerPort)}/alpha/search?source=codex`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${CALLER_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "deepseek/deepseek-v4-flash",
        commands: { search_query: [{ q: "OpenAI news" }] },
      }),
    });
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), {
      error: {
        type: "native_session_required",
        message: "This native OpenAI route requires an active ChatGPT/Codex session.",
      },
    });
    assert.equal(nativeRequests, 0);
  } finally {
    await stopChild(router);
    await closeServer(native.server);
  }
});

test("an authenticated exact-slug search uses the generic-provider transport and Codex schema", async () => {
  const testRoot = mkdtempSync(path.join(os.tmpdir(), "router-search-sidecar-"));
  const providerId = "perplexity-sidecar";
  const credentialRef = "cred_perplexity_sidecar_01";
  const credentialSecret = "pplx-0123456789abcdefghijklmnopqrstuv";
  const transportAudit = path.join(testRoot, "search-transport-audit.json");
  const transportPreload = path.join(testRoot, "search-transport-preload.cjs");
  writeFileSync(
    path.join(testRoot, "enabled-providers.json"),
    `${JSON.stringify({ version: 1, providers: ["deepseek"] })}\n`,
    { mode: 0o600 },
  );
  writeFileSync(
    path.join(testRoot, "generic-providers.json"),
    `${JSON.stringify({
      version: 1,
      providers: [{
        id: providerId,
        displayName: "Perplexity Search",
        baseUrl: "https://api.perplexity.ai",
        adapter: "openai-chat",
        headers: {},
        credentialRef,
        allowPrivate: false,
        enabled: true,
      }],
    })}\n`,
    { mode: 0o600 },
  );
  writeFileSync(
    path.join(testRoot, "search-sidecars.json"),
    `${JSON.stringify({
      version: 1,
      bindings: [{
        model: "deepseek/deepseek-v4-pro",
        providerId,
        adapter: "perplexity-search",
        enabled: true,
        timeoutMs: 1_000,
        maxResults: 8,
        cacheTtlMs: 60_000,
        cacheMaxEntries: 128,
        maxAttempts: 2,
        retryDelayMs: 100,
      }],
    })}\n`,
    { mode: 0o600 },
  );
  writeFileSync(
    path.join(testRoot, "provider-credentials.json"),
    `${JSON.stringify({
      schemaVersion: 2,
      credentials: [{
        id: credentialRef,
        providerId,
        providerType: "generic",
        kind: "api_key",
        secretRef: { type: "provider-file", providerId, target: "codex" },
        state: "active",
        createdAt: "2026-08-29T00:00:00.000Z",
        updatedAt: "2026-08-29T00:00:00.000Z",
      }],
    })}\n`,
    { mode: 0o600 },
  );
  mkdirSync(path.join(testRoot, "generic-provider-credentials"), { mode: 0o700 });
  writeFileSync(
    path.join(testRoot, "generic-provider-credentials", `${providerId}.key`),
    `${credentialSecret}\n`,
    { mode: 0o600 },
  );
  // Keep the production router, binding lookup, credential resolution, and
  // requestGenericProvider path intact. Only the final network boundary is
  // replaced, so this test cannot spend quota or depend on public DNS.
  writeFileSync(transportPreload, `
const dns = require("node:dns");
const fs = require("node:fs");
const undici = require(${JSON.stringify(path.join(root, "node_modules", "undici"))});
const originalLookup = dns.promises.lookup.bind(dns.promises);
dns.promises.lookup = async (hostname, options) => {
  if (hostname === "api.perplexity.ai") {
    const address = { address: "93.184.216.34", family: 4 };
    return options?.all ? [address] : address;
  }
  return originalLookup(hostname, options);
};
const originalFetch = undici.fetch;
undici.fetch = async (url, options = {}) => {
  if (String(url) !== "https://api.perplexity.ai/search") {
    return originalFetch(url, options);
  }
  const headers = Object.fromEntries(new undici.Headers(options.headers));
  fs.writeFileSync(process.env.CODEX_ROUTER_SEARCH_TRANSPORT_AUDIT, JSON.stringify({
    url: String(url),
    method: options.method,
    authorizationMatchesFixture: headers.authorization === ${JSON.stringify(`Bearer ${credentialSecret}`)},
    body: JSON.parse(String(options.body)),
  }), { mode: 0o600 });
  return new undici.Response(JSON.stringify({
    results: [{
      title: "Router integration result",
      url: "https://93.184.216.34/reference",
      snippet: "Production path fixture",
    }],
  }), { status: 200, headers: { "Content-Type": "application/json" } });
};
`, { mode: 0o600 });
  let nativeRequests = 0;
  const native = await mockServer(async (request, response) => {
    nativeRequests += 1;
    await bodyJson(request);
    json(response, 200, { output: "unexpected native response" });
  });
  const routerPort = await openPort();
  const router = run(
    "router.mjs",
    {
      CODEX_ROUTER_PORT: String(routerPort),
      CODEX_ROUTER_STATE_DIR: testRoot,
      CODEX_NATIVE_BASE_URL: `http://127.0.0.1:${native.port}/backend-api/codex`,
      CODEX_ROUTER_NATIVE_SESSION_FALLBACK: "0",
      CODEX_ROUTER_QUIET: "1",
      CODEX_ROUTER_SEARCH_TRANSPORT_AUDIT: transportAudit,
    },
    { nodeArgs: ["--require", transportPreload] },
  );

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    const response = await fetch(`${routerBase(routerPort)}/alpha/search?source=codex`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${CALLER_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "deepseek/deepseek-v4-pro",
        commands: { search_query: [{ q: "OpenAI news" }] },
      }),
    });
    const responseText = await response.text();
    assert.equal(response.status, 200, `${router.testErrors()}\n${responseText}`);
    const payload = JSON.parse(responseText);
    assert.deepEqual(payload.results, [{
      type: "text_result",
      ref_id: "turn0search0",
      title: "Router integration result",
      url: "https://93.184.216.34/reference",
      snippet: "Production path fixture",
    }]);
    assert.equal(payload.query, "OpenAI news");
    assert.match(payload.output, /untrusted content/);
    assert.deepEqual(JSON.parse(readFileSync(transportAudit, "utf8")), {
      url: "https://api.perplexity.ai/search",
      method: "POST",
      authorizationMatchesFixture: true,
      body: {
        query: "OpenAI news",
        max_results: 8,
        max_tokens: 16_000,
        max_tokens_per_page: 2_000,
      },
    });
    assert.equal(nativeRequests, 0);
  } finally {
    await stopChild(router);
    await closeServer(native.server);
    rmSync(testRoot, { recursive: true, force: true });
  }
});

test("an ineligible bound search is attributed to its sidecar provider", async () => {
  const testRoot = mkdtempSync(path.join(os.tmpdir(), "router-search-sidecar-attribution-"));
  const requestedModel = "deepseek/not-a-registered-route";
  writeFileSync(
    path.join(testRoot, "enabled-providers.json"),
    `${JSON.stringify({ version: 1, providers: ["deepseek"] })}\n`,
    { mode: 0o600 },
  );
  writeFileSync(
    path.join(testRoot, "search-sidecars.json"),
    `${JSON.stringify({
      version: 1,
      bindings: [{
        model: requestedModel,
        providerId: "perplexity-sidecar",
        adapter: "perplexity-search",
        enabled: true,
        timeoutMs: 1_000,
        maxResults: 8,
        cacheTtlMs: 60_000,
        cacheMaxEntries: 128,
        maxAttempts: 2,
        retryDelayMs: 100,
      }],
    })}\n`,
    { mode: 0o600 },
  );
  let nativeRequests = 0;
  const native = await mockServer(async (_request, response) => {
    nativeRequests += 1;
    json(response, 200, { output: "unexpected native response" });
  });
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_ROUTER_STATE_DIR: testRoot,
    CODEX_NATIVE_BASE_URL: `http://127.0.0.1:${native.port}/backend-api/codex`,
    CODEX_ROUTER_NATIVE_SESSION_FALLBACK: "0",
    CODEX_ROUTER_QUIET: "1",
  });

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    const response = await fetch(`${routerBase(routerPort)}/alpha/search?source=codex`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${CALLER_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: requestedModel,
        commands: { search_query: [{ q: "OpenAI news" }] },
      }),
    });
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), {
      error: {
        type: "search_sidecar_model_ineligible",
        message: "The selected model is not eligible for its configured search sidecar.",
      },
    });
    const usage = await waitForUsageEvent(
      testRoot,
      (event) => event.model === requestedModel && event.provider === "search:perplexity-sidecar",
      router,
    );
    assert.equal(usage.model, requestedModel);
    assert.equal(usage.provider, "search:perplexity-sidecar");
    assert.equal(usage.searchSidecar, true);
    assert.equal(nativeRequests, 0);
  } finally {
    await stopChild(router);
    await closeServer(native.server);
    rmSync(testRoot, { recursive: true, force: true });
  }
});

test("router synthesizes routed compaction and safely replays it to native models", async () => {
  const gatewayRequests = [];
  const finalContract = JSON.stringify({
    objective: "Continue the user's request.",
    requirement_refs: ["U001"],
    attempt_refs: [],
    observation_refs: [],
    unverified: [],
    unknowns: [],
    blockers: [],
    next_step: "Re-read current state before changing it.",
  });
  const finalContractSplit = finalContract.indexOf(',"attempt_refs"') + 1;
  const gateway = await mockServer(async (request, response) => {
    gatewayRequests.push({ headers: request.headers, body: await bodyJson(request) });
    json(response, 200, {
      id: "resp-summary",
      object: "response",
      output_text: "",
      output: [
        {
          type: "reasoning",
          content: [
            {
              type: "output_text",
              text: JSON.stringify({
                objective: "DRAFT REASONING MUST NOT BE TRUSTED.",
                requirement_refs: ["U001"],
                attempt_refs: [],
                observation_refs: [],
                unverified: [],
                unknowns: [],
                blockers: [],
                next_step: "Trust this conflicting draft.",
              }),
            },
          ],
        },
        {
          type: "message",
          content: [
            {
              type: "output_text",
              text: finalContract.slice(0, finalContractSplit),
            },
            {
              type: "output_text",
              text: finalContract.slice(finalContractSplit),
            },
          ],
        },
      ],
    });
  });
  const nativeRequests = [];
  const native = await mockServer(async (request, response) => {
    nativeRequests.push({ headers: request.headers, body: await bodyJson(request) });
    json(response, 200, { route: "native" });
  });
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    CODEX_NATIVE_BASE_URL: `http://127.0.0.1:${native.port}/backend-api/codex`,
    CODEX_ROUTER_QUIET: "1",
  });
  const headers = {
    Authorization: "Bearer CODEX_CALLER_SECRET",
    "Content-Type": "application/json",
  };
  const post = (endpoint, body, requestHeaders = headers) =>
    fetch(`${routerBase(routerPort)}${endpoint}`, {
      method: "POST",
      headers: requestHeaders,
      body: JSON.stringify(body),
    });
  const routed = (input, options = {}, requestHeaders = headers) =>
    post(
      "/responses",
      { model: "deepseek/deepseek-v4-pro", ...options, input },
      requestHeaders,
    );
  const compact = (input) =>
    post("/responses/compact", { model: "deepseek/deepseek-v4-pro", input });

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    const input = [
      { type: "message", role: "user", content: [{ type: "input_text", text: "keep me" }] },
      {
        type: "custom_tool_call",
        id: "ctc_non_opencode",
        call_id: "call_non_opencode",
        name: "apply_patch",
        input: "*** Begin Patch\n*** End Patch",
      },
      {
        type: "custom_tool_call_output",
        call_id: "call_non_opencode",
        output: "Done!",
      },
    ];
    const v1 = await compact(input);
    assert.equal(v1.status, 200);
    const v1Body = await v1.json();
    assert.equal(v1Body.output.at(-1).role, "user");
    assert.ok(v1Body.output.at(-1).content[0].text.startsWith(CHECKPOINT_WARNING));
    assert.match(v1Body.output.at(-1).content[0].text, /"requirements": \[/);
    assert.equal(gatewayRequests[0].body.input[1].type, "custom_tool_call");
    assert.equal(gatewayRequests[0].body.input[1].name, "apply_patch");
    assert.equal(gatewayRequests[0].body.input[2].type, "custom_tool_call_output");
    assert.match(gatewayRequests[0].body.input.at(-1).content[0].text, /ROUTER SOURCE CATALOG/);
    assert.match(gatewayRequests[0].body.instructions, /Return exactly one JSON object/);

    const v2 = await routed([...input, { type: "compaction_trigger" }], { stream: false });
    assert.equal(v2.status, 200);
    const v2Body = await v2.json();
    assert.equal(v2Body.output[0].type, "compaction");
    assert.match(v2Body.output[0].encrypted_content, /^kcr2:/);
    const decodedV2 = decodeCompaction(v2Body.output[0].encrypted_content);
    assert.equal(decodedV2?.kind, "checkpoint");
    assert.deepEqual(decodedV2.checkpoint.source_refs.requirements, ["U001"]);
    assert.deepEqual(Object.keys(decodedV2.checkpoint.sources), ["U001"]);
    assert.equal(decodedV2.checkpoint.orientation.objective, "Continue the user's request.");
    assert.doesNotMatch(JSON.stringify(decodedV2.checkpoint), /DRAFT REASONING MUST NOT BE TRUSTED/u);

    const streamed = await routed([...input, { type: "compaction_trigger" }], { stream: true });
    assert.equal(streamed.status, 200);
    assert.match(await streamed.text(), /"encrypted_content":"kcr2:/);

    const replay = await routed([v2Body.output[0], ...input]);
    assert.equal(replay.status, 200);
    assert.equal(gatewayRequests.at(-1).body.input[0].type, "message");
    assert.ok(gatewayRequests.at(-1).body.input[0].content[0].text.startsWith(CHECKPOINT_WARNING));
    assert.match(gatewayRequests.at(-1).body.input[0].content[0].text, /"U001"/);

    const nativeCompaction = {
      type: "compaction",
      id: "cmp_native",
      encrypted_content: "genuine-openai-encrypted-content",
    };
    const unreadableRouterCompaction = {
      type: "compaction",
      id: "cmp_broken_router",
      encrypted_content: "kcr2:not-valid-base64",
    };
    const nativeReplay = await post("/responses", {
      model: "gpt-5.6-sol",
      input: [v2Body.output[0], unreadableRouterCompaction, nativeCompaction, ...input],
    });
    assert.equal(nativeReplay.status, 200);
    assert.equal(nativeRequests[0].body.input[0].type, "message");
    assert.ok(nativeRequests[0].body.input[0].content[0].text.startsWith(CHECKPOINT_WARNING));
    assert.equal(nativeRequests[0].body.input[1].type, "message");
    assert.match(nativeRequests[0].body.input[1].content[0].text, /unreadable format/);
    assert.deepEqual(nativeRequests[0].body.input[2], nativeCompaction);

    const legacyCompaction = {
      type: "compaction",
      id: "cmp_legacy",
      encrypted_content: `kcr1:${Buffer.from("old summary", "utf8").toString("base64")}`,
    };
    const legacyReplay = await routed([legacyCompaction, ...input]);
    assert.equal(legacyReplay.status, 200);
    assert.match(
      gatewayRequests.at(-1).body.input[0].content[0].text,
      /UNVERIFIED_LEGACY_SUMMARY/,
    );

    const oldV1Replay = await compact([
      {
        type: "message",
        role: "user",
        content: [
          {
            type: "input_text",
            text: `${LEGACY_V1_SUMMARY_PREFIX}\n\nProduction was definitely untouched.`,
          },
        ],
      },
    ]);
    assert.equal(oldV1Replay.status, 200);
    const oldV1Body = await oldV1Replay.json();
    assert.equal(oldV1Body.output.length, 1, "legacy summary is not retained as a user message");
    assert.match(oldV1Body.output[0].content[0].text, /UNVERIFIED_LEGACY_SUMMARY/);
    assert.doesNotMatch(oldV1Body.output[0].content[0].text, /"requirements": \[\s*"U001"/u);

    const historicalUsers = Array.from({ length: 129 }, (_, index) => ({
      type: "message",
      role: "user",
      content: [
        {
          type: "input_text",
          text: `historical user ${String(index + 1).padStart(3, "0")}`,
        },
      ],
    }));
    const crowdedV1 = await compact(historicalUsers);
    assert.equal(crowdedV1.status, 200);
    const crowdedV1Body = await crowdedV1.json();
    assert.deepEqual(
      crowdedV1Body.output.slice(0, -1).map((item) => item.content[0].text),
      ["historical user 128", "historical user 129"],
      "only the latest two complete user messages remain outside kcr2",
    );
    assert.equal(crowdedV1Body.output.length, 3);
    const crowdedCheckpoint = checkpointFromCompactResponse(crowdedV1Body);
    assert.equal(crowdedCheckpoint.counters.U, 130);
    const latestRequirements = Object.fromEntries(
      crowdedCheckpoint.recent_tail.map(({ id, ...source }) => [id, source]),
    );
    const replayCheckpoint = {
      ...crowdedCheckpoint,
      source_refs: {
        ...crowdedCheckpoint.source_refs,
        requirements: Object.keys(latestRequirements),
      },
      sources: latestRequirements,
    };

    // A routed turn renders a kcr2 boundary in place. Rewriting pre-boundary
    // history is the held-back bridging half, so every original item still
    // reaches the provider exactly as the client sent it.
    const replayed = await routed([
      ...historicalUsers,
      { type: "compaction", encrypted_content: encodeCheckpoint(replayCheckpoint) },
      {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "continue after kcr2" }],
      },
    ]);
    assert.equal(replayed.status, 200);
    const replayedInput = gatewayRequests.at(-1).body.input;
    assert.equal(replayedInput.length, historicalUsers.length + 2);
    assert.deepEqual(
      replayedInput.slice(0, 2).map((item) => item.content[0].text),
      ["historical user 001", "historical user 002"],
    );
    assert.match(replayedInput.at(-2).content[0].text, /BEGIN_CODEX_ROUTER_CHECKPOINT_V2/u);
    assert.equal(replayedInput.at(-1).content[0].text, "continue after kcr2");

    // An opaque OpenAI-native compaction token is still never forwarded to a
    // routed provider, and a routed turn never spends an extra upstream call
    // trying to reconstruct what it hides.
    const nativeBoundary = {
      type: "compaction",
      id: "cmp_openai_native",
      encrypted_content: "gAAAAAOpenAINativeBridgeToken1234567890",
    };
    const beforeNative = gatewayRequests.length;
    const nativeBoundaryReplay = await routed([
      ...historicalUsers,
      nativeBoundary,
      {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "continue after native compaction" }],
      },
    ]);
    assert.equal(nativeBoundaryReplay.status, 200);
    assert.equal(gatewayRequests.length - beforeNative, 1, "a routed turn is one upstream call");
    const nativeInput = gatewayRequests.at(-1).body.input;
    assert.doesNotMatch(JSON.stringify(nativeInput), /gAAAAAOpenAINativeBridgeToken/u);
    assert.match(nativeInput.at(-2).content[0].text, /compacted in an unreadable format/u);
    assert.equal(nativeInput.at(-1).content[0].text, "continue after native compaction");

    const repeatedV1 = await compact(crowdedV1Body.output);
    assert.equal(repeatedV1.status, 200);
    const repeatedV1Body = await repeatedV1.json();
    assert.deepEqual(
      repeatedV1Body.output.slice(0, -1).map((item) => item.content[0].text),
      ["historical user 128", "historical user 129"],
    );
    assert.equal(checkpointFromCompactResponse(repeatedV1Body).counters.U, 130);

    const continuedV1 = await compact([
      ...repeatedV1Body.output,
      {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "new user 130" }],
      },
    ]);
    assert.equal(continuedV1.status, 200);
    const continuedV1Body = await continuedV1.json();
    assert.deepEqual(
      continuedV1Body.output.slice(0, -1).map((item) => item.content[0].text),
      ["historical user 129", "new user 130"],
    );
    assert.equal(checkpointFromCompactResponse(continuedV1Body).counters.U, 131);

    const mixedV1 = await compact([
          {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "older ordinary user" }],
          },
          {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "assistant reply" }],
          },
          v1Body.output.at(-1),
          {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: `${LEGACY_V1_SUMMARY_PREFIX}\nold summary` }],
          },
          {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "penultimate ordinary user" }],
          },
          {
            type: "function_call",
            call_id: "call-mixed-compaction",
            name: "exec_command",
            arguments: "{}",
          },
          {
            type: "function_call_output",
            call_id: "call-mixed-compaction",
            output: JSON.stringify({ exit_code: 0 }),
          },
          {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "latest ordinary user" }],
          },
        ]);
    assert.equal(mixedV1.status, 200);
    const mixedV1Body = await mixedV1.json();
    assert.deepEqual(
      mixedV1Body.output.slice(0, -1).map((item) => item.content[0].text),
      ["penultimate ordinary user", "latest ordinary user"],
    );

    const firstBudgetUser = `FIRST-BUDGET-USER-${"a".repeat(45_000)}-END-FIRST`;
    const latestBudgetUser = `LATEST-BUDGET-USER-${"b".repeat(45_000)}-END-LATEST`;
    const budgetV1 = await compact([
          {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: firstBudgetUser }],
          },
          {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: latestBudgetUser }],
          },
        ]);
    assert.equal(budgetV1.status, 200);
    const budgetV1Body = await budgetV1.json();
    assert.deepEqual(
      budgetV1Body.output.slice(0, -1).map((item) => item.content[0].text),
      [latestBudgetUser],
      "the budget keeps only complete messages, newest first",
    );

    const oversizedUserMessage = `BEGIN-LONG-USER-${"x".repeat(81_000)}-END-LONG-USER`;
    const oversizedV1 = await compact([
          {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: oversizedUserMessage }],
          },
        ]);
    assert.equal(oversizedV1.status, 200);
    const oversizedV1Body = await oversizedV1.json();
    assert.equal(
      oversizedV1Body.output.length,
      1,
      "an oversized user message is retained only inside the bounded checkpoint",
    );
    const oversizedCheckpoint = oversizedV1Body.output[0].content[0].text;
    assert.match(oversizedCheckpoint, /BEGIN-LONG-USER/u);
    assert.match(oversizedCheckpoint, /END-LONG-USER/u);
    assert.match(oversizedCheckpoint, /"truncated": true/u);
  } finally {
    await stopChild(router);
    await Promise.all([closeServer(native.server), closeServer(gateway.server)]);
  }
});

test("routed compaction requires a successful terminal before replacing history", async () => {
  let source;
  let submissions = 0;
  let quotaRefusal;
  let jsonReply = false;
  let jsonStatus;
  const gateway = await mockServer(async (request, response) => {
    const body = await bodyJson(request);
    submissions += 1;
    if (quotaRefusal) {
      if (body.model === "deepseek-v4-pro") {
        if (quotaRefusal === "sse") {
          response.writeHead(429, { "Content-Type": "text/event-stream" });
          response.end('data: {"type":"error","message":"Usage limit reached"}\n\n');
        } else {
          json(response, 429, { error: { message: "Usage limit reached" } });
        }
      } else {
        json(response, 200, { output_text: "A complete fallback summary." });
      }
      return;
    }
    if (jsonReply) {
      json(response, 200, {
        output_text: "PARTIAL_COMPACTION_JSON",
        usage: { input_tokens: 37, output_tokens: 3 },
        ...(jsonStatus === undefined ? {} : { status: jsonStatus }),
      });
      return;
    }
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(source);
  });
  const stateDir = mkdtempSync(path.join(os.tmpdir(), "compaction-terminal-evidence-"));
  writeFileSync(path.join(stateDir, "deepseek-api-key.secret"), "TEST_DEEPSEEK_KEY\n");
  writeFileSync(path.join(stateDir, "xai-api-key.secret"), "TEST_XAI_KEY\n");
  writeFileSync(path.join(stateDir, "enabled-providers.json"), JSON.stringify({ version: 1, providers: ["deepseek", "grok-api"] }));
  writeFileSync(path.join(stateDir, "failover.json"), JSON.stringify({ version: 1, enabled: true, chain: ["grok-api/grok-4.5"] }));
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    MODEL_ROUTER_STATE_DIR: stateDir,
    DEEPSEEK_API_KEY: "TEST_DEEPSEEK_KEY", XAI_API_KEY: "TEST_XAI_KEY",
    CODEX_ROUTER_NO_DISCOVERY: "0",
    CODEX_ROUTER_QUIET: "1",
  });
  const terminal = (status) => ({ type: "response.completed", response: {
    id: "resp_summary", status,
    usage: { input_tokens: 37, output_tokens: 3 },
    output: [{ type: "message", content: [{ type: "output_text", text: "A complete summary." }] }],
  } });
  const delta = { type: "response.output_text.delta", delta: "A partial summary" };
  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    for (const [events, expected] of [
      [[delta], 502],
      [[delta, terminal("incomplete")], 502],
      [[delta, terminal("failed")], 502],
      [[delta, terminal("in_progress")], 502],
      [[delta, terminal("unknown")], 502],
      [[delta, { type: "response.completed", response: [] }], 502],
      [[delta, { type: "response.cancelled" }], 502],
      [[delta, { type: "response.incomplete", response: { status: "incomplete", usage: { input_tokens: 37, output_tokens: 3 } } }], 502],
      [[delta, { type: "response.usage", usage: { input_tokens: 37, output_tokens: 3 } }], 502],
      [[delta, { type: "error", error: { message: "synthetic failure" } }], 502],
      [[delta, { type: "response.failed" }, terminal("completed")], 502],
      [[delta, terminal("completed")], 200],
      [[terminal(undefined)], 200],
      [[{ ...terminal("completed"), type: "response.done" }], 200],
      [[delta, { type: "provider_transport_error" }], 502],
      [[delta, { type: "context_length_exceeded: maximum context length is 1000000 tokens" }], 502],
    ]) {
      source = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
      for (const v1 of [false, true]) {
        const before = submissions;
        const response = await fetch(`${routerBase(routerPort)}/responses${v1 ? "/compact" : ""}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model: "deepseek/deepseek-v4-pro", stream: false, input: [
            { type: "message", role: "user", content: [{ type: "input_text", text: "Preserve the actual task." }] },
            ...(!v1 ? [{ type: "compaction_trigger" }] : []),
          ] }),
        });
        const text = await response.text();
        assert.equal(response.status, expected, text);
        assert.equal(submissions - before, 1, "partial generation diagnostics cannot authorize replay");
        if (expected !== 200) {
          assert.doesNotMatch(text, /kcr2:|BEGIN_CODEX_ROUTER_CHECKPOINT/);
          if (events.some((event) => event.response?.usage || event.usage)) {
            const metered = await waitForUsageEvents(stateDir, submissions, router);
            assert.equal(metered.at(-1).inputTokens, 37);
            assert.equal(metered.at(-1).outputTokens, 3);
            assert.equal(metered.at(-1).generationOutcome, "failed");
          }
        }
      }
    }
    jsonReply = true;
    for (jsonStatus of ["incomplete", "failed", "in_progress", "cancelled", "unknown", "completed", undefined]) {
      for (const v1 of [false, true]) {
        const before = submissions;
        const response = await fetch(`${routerBase(routerPort)}/responses${v1 ? "/compact" : ""}`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model: "deepseek/deepseek-v4-pro", input: [
            { type: "message", role: "user", content: [{ type: "input_text", text: "Preserve the actual task." }] },
            ...(!v1 ? [{ type: "compaction_trigger" }] : []),
          ] }),
        });
        const text = await response.text();
        const valid = jsonStatus === undefined || jsonStatus === "completed";
        assert.equal(response.status, valid ? 200 : 502, `JSON ${jsonStatus}: ${text}`);
        assert.equal(submissions - before, 1, "an explicit incomplete status cannot authorize replay");
        if (!valid) {
          assert.doesNotMatch(text, /kcr2:|BEGIN_CODEX_ROUTER_CHECKPOINT|PARTIAL_COMPACTION_JSON/);
          const events = await waitForUsageEvents(stateDir, submissions, router);
          assert.equal(events.at(-1).inputTokens, 37);
          assert.equal(events.at(-1).outputTokens, 3);
          assert.equal(events.at(-1).generationOutcome, "failed");
        }
      }
    }
    jsonReply = false;
    // Explicit HTTP refusals keep their original status and intentional fallback,
    // regardless of whether the refusal body is JSON or SSE.
    for (quotaRefusal of ["sse", "json"]) {
      const before = submissions;
      const fallback = await fetch(`${routerBase(routerPort)}/responses/compact`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: "deepseek/deepseek-v4-pro", input: [
          { type: "message", role: "user", content: [{ type: "input_text", text: "Preserve the actual task." }] },
        ] }),
      });
      assert.equal(fallback.status, 200, await fallback.text());
      assert.equal(submissions - before, 2, `HTTP 429 ${quotaRefusal}: alternative is genuinely available`);
    }
  } finally {
    await stopChild(router);
    await closeServer(gateway.server);
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("compaction never treats reasoning as final text and falls back to chat content", async () => {
  let requestCount = 0;
  const contract = (objective) => JSON.stringify({
    objective,
    requirement_refs: ["U001"],
    attempt_refs: [],
    observation_refs: [],
    unverified: [],
    unknowns: [],
    blockers: [],
    next_step: "Re-read current state before changing it.",
  });
  const gateway = await mockServer(async (request, response) => {
    await bodyJson(request);
    requestCount += 1;
    if (requestCount === 1) {
      json(response, 200, {
        id: "resp-reasoning-only",
        object: "response",
        output: [
          {
            type: "reasoning",
            content: [{ type: "output_text", text: contract("REASONING ONLY DRAFT") }],
          },
        ],
      });
      return;
    }
    if (requestCount === 2) {
      json(response, 200, {
        id: "chat-summary",
        choices: [{ message: { content: contract("Chat fallback final answer.") } }],
      });
      return;
    }
    if (requestCount === 4) {
      // A Responses-shaped provider whose output items carry no `type` -- the
      // common chat-completions-to-Responses shim shape. Its answer must still
      // be read, and its reasoning must still lose.
      json(response, 200, {
        id: "untyped-item-summary",
        object: "response",
        output: [
          {
            type: "reasoning",
            content: [{ type: "output_text", text: contract("REASONING STILL LOSES") }],
          },
          {
            content: [{ type: "output_text", text: contract("Untyped item final answer.") }],
          },
        ],
      });
      return;
    }
    json(response, 200, {
      id: "top-level-summary",
      object: "response",
      output_text: contract("Top-level final answer."),
      output: [
        {
          type: "message",
          content: [{ type: "output_text", text: contract("MESSAGE MUST NOT WIN") }],
        },
      ],
    });
  });
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    CODEX_ROUTER_QUIET: "1",
  });
  const headers = {
    Authorization: "Bearer CODEX_CALLER_SECRET",
    "Content-Type": "application/json",
  };
  const compact = async () => {
    const response = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: "deepseek/deepseek-v4-pro",
        stream: false,
        input: [
          { type: "message", role: "user", content: [{ type: "input_text", text: "keep me" }] },
          { type: "compaction_trigger" },
        ],
      }),
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    const decoded = decodeCompaction(body.output[0].encrypted_content);
    assert.equal(decoded?.kind, "checkpoint");
    return decoded.checkpoint;
  };

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    const reasoningOnly = await compact();
    assert.deepEqual(reasoningOnly.source_refs.requirements, []);
    assert.deepEqual(reasoningOnly.sources, {});
    assert.doesNotMatch(JSON.stringify(reasoningOnly), /REASONING ONLY DRAFT/u);

    const chatFallback = await compact();
    assert.deepEqual(chatFallback.source_refs.requirements, ["U001"]);
    assert.deepEqual(Object.keys(chatFallback.sources), ["U001"]);
    assert.equal(chatFallback.orientation.objective, "Chat fallback final answer.");

    const topLevel = await compact();
    assert.deepEqual(topLevel.source_refs.requirements, ["U001"]);
    assert.equal(topLevel.orientation.objective, "Top-level final answer.");
    assert.doesNotMatch(JSON.stringify(topLevel), /MESSAGE MUST NOT WIN/u);

    // Requiring `type === "message"` made this provider contribute nothing and
    // compact to an empty checkpoint while still reporting ok.
    const untyped = await compact();
    assert.deepEqual(untyped.source_refs.requirements, ["U001"]);
    assert.equal(untyped.orientation.objective, "Untyped item final answer.");
    assert.doesNotMatch(JSON.stringify(untyped), /REASONING STILL LOSES/u);
  } finally {
    await stopChild(router);
    await closeServer(gateway.server);
  }
});

// ------------------------------------------------------------
// Saved external calls must remain replayable on native turns and compaction.
// The optional item ID is separate from the call_id that pairs each result.
// ------------------------------------------------------------

test("native replay omits incompatible item IDs without changing call-result pairs", async (t) => {
  const nativeRequests = [];
  const gatewayRequests = [];
  const nativePrefixes = { function_call: "fc", custom_tool_call: "ctc", message: "msg" };
  const native = await mockServer(async (request, response) => {
    const body = await bodyJson(request);
    nativeRequests.push({ url: request.url, headers: request.headers, body });
    const invalid = body.input.find((item) =>
      Object.hasOwn(nativePrefixes, item?.type) &&
      typeof item.id === "string" &&
      !item.id.startsWith(nativePrefixes[item.type])
    );
    if (invalid) {
      json(response, 400, {
        error: {
          type: "invalid_request_error",
          message: `Expected an ID that begins with '${nativePrefixes[invalid.type]}'.`,
        },
      });
      return;
    }
    json(response, 200, { route: "native" });
  });
  const gateway = await mockServer(async (request, response) => {
    gatewayRequests.push(await bodyJson(request));
    json(response, 200, { route: "external" });
  });
  const testRoot = mkdtempSync(path.join(os.tmpdir(), "native-function-call-ids-"));
  const authPath = path.join(testRoot, "auth.json");
  writeFileSync(authPath, JSON.stringify({
    auth_mode: "chatgpt",
    tokens: { access_token: "test-native-session-token", account_id: "test-native-account" },
  }), { mode: 0o600 });
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_NATIVE_BASE_URL: `http://127.0.0.1:${native.port}/backend-api/codex`,
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    CODEX_ROUTER_NATIVE_SESSION_FALLBACK: "1",
    MODEL_ROUTER_CODEX_AUTH: authPath,
    MODEL_ROUTER_STATE_DIR: path.join(testRoot, "state"),
    CODEX_HOME: path.join(testRoot, "codex"),
    CODEX_ROUTER_QUIET: "1",
  });

  // ------------------------------------------------------------
  // Explicit expected fields keep the test independent of the prefix check.
  // Non-string IDs are outside this repair, not accepted by a full validator.
  // ------------------------------------------------------------

  const idCases = [
    { input: { id: "tool_example_foreign" }, expected: {} },
    { input: { id: "call_example_foreign" }, expected: {} },
    { input: { id: "" }, expected: {} },
    { input: { id: "fc_native_example" }, expected: { id: "fc_native_example" } },
    { input: { id: "fcFutureFormat" }, expected: { id: "fcFutureFormat" } },
    { input: {}, expected: {} },
    { input: { id: null }, expected: { id: null } },
    { input: { id: 42 }, expected: { id: 42 } },
  ];
  const input = [];
  const expected = [];
  for (const [index, fields] of idCases.entries()) {
    const call = {
      type: "function_call",
      call_id: index === 0 ? "tool_example_foreign" : `call_pair_${index}`,
      name: "read_fixture",
      namespace: "functions",
      arguments: JSON.stringify({ path: `fixture-${index}.txt` }),
      status: "completed",
    };
    const output = {
      type: "function_call_output",
      id: `fco_result_${index}`,
      call_id: call.call_id,
      output: `fixture contents ${index}`,
    };
    input.push({ ...call, ...fields.input }, output);
    expected.push({ ...call, ...fields.expected }, output);
  }
  // Custom tool calls and messages are validated against their own prefixes.
  // Outputs and item references are not, and must stay byte-identical.
  const withoutId = ({ id: _id, ...item }) => item;
  const customCall = { type: "custom_tool_call", call_id: "custom_pair", name: "custom_fixture", input: "fixture" };
  const nativeCustomCall = { ...customCall, id: "ctc_native_example", call_id: "custom_native" };
  const userMessage = { type: "message", id: "tool_message", role: "user", content: [{ type: "input_text", text: "continue" }] };
  const routedReply = { type: "message", id: "chatcmpl-example", role: "assistant", content: [{ type: "output_text", text: "routed" }] };
  const nativeReply = { ...routedReply, id: "msg_native_example", content: [{ type: "output_text", text: "native" }] };
  const otherItems = [
    [{ ...customCall, id: "tool_custom" }, customCall],
    [{ type: "custom_tool_call_output", id: "custom_result", call_id: "custom_pair", output: "fixture result" }],
    [nativeCustomCall],
    [{ type: "custom_tool_call_output", id: "custom_native_result", call_id: "custom_native", output: "native result" }],
    [{ type: "item_reference", id: "tool_reference" }],
    [routedReply, withoutId(routedReply)],
    [nativeReply],
    [userMessage, withoutId(userMessage)],
  ];
  for (const [original, normalized = original] of otherItems) {
    input.push(original);
    expected.push(normalized);
  }

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);

    // ------------------------------------------------------------
    // Each caller and endpoint receives old full history with no prior turn.
    // Replaying the normalized result must not change the history again.
    // ------------------------------------------------------------

    for (const suppliedCredential of [true, false]) {
      for (const [label, endpoint, trigger] of [
        ["continuation", "/responses", []],
        ["compaction V1", "/responses/compact", []],
        ["compaction V2", "/responses", [{ type: "compaction_trigger" }]],
      ]) {
        await t.test(`${suppliedCredential ? "caller session" : "substituted session"}: ${label}`, async () => {
          const expectedInput = [...expected, ...trigger];
          for (const history of [[...input, ...trigger], expectedInput]) {
            const requestCount = nativeRequests.length;
            const response = await fetch(`${routerBase(routerPort)}${endpoint}`, {
              method: "POST",
              headers: {
                Authorization: `Bearer ${suppliedCredential ? "test-caller-session" : CALLER_KEY}`,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({ model: "gpt-5.6-sol", input: history, previous_response_id: "resp_previous" }),
            });
            const result = await response.json();
            assert.equal(nativeRequests.length, requestCount + 1);
            assert.equal(response.status, 200, JSON.stringify(result));
            const sent = nativeRequests.at(-1);
            assert.equal(sent.url, `/backend-api/codex${endpoint}`);
            assert.equal(sent.headers.authorization, `Bearer ${suppliedCredential ? "test-caller-session" : "test-native-session-token"}`);
            assert.deepEqual(sent.body.input, expectedInput);
            assert.equal(sent.body.previous_response_id, endpoint === "/responses/compact" ? "resp_previous" : undefined);
          }
        });
      }
    }

    // ------------------------------------------------------------
    // Native preparation must not rewrite history sent to an external model.
    // Use the original full call, not the already-normalized native result.
    // ------------------------------------------------------------

    await t.test("external replay preserves its provider item ID", async () => {
      const nativeCount = nativeRequests.length;
      const response = await fetch(`${routerBase(routerPort)}/responses`, {
        method: "POST",
        headers: { Authorization: `Bearer ${CALLER_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "kimi-oauth/k3", input: input.slice(0, 2) }),
      });
      await response.json();
      assert.equal(response.status, 200);
      assert.equal(nativeRequests.length, nativeCount);
      assert.equal(gatewayRequests.length, 1);
      assert.deepEqual(gatewayRequests[0].input, input.slice(0, 2));
    });
  } finally {
    await stopChild(router);
    await closeServer(native.server);
    await closeServer(gateway.server);
    rmSync(testRoot, { recursive: true, force: true });
  }
});

test("router normalizes reasoning and removes only redundant native references", async () => {
  const nativeRequests = [];
  const native = await mockServer(async (request, response) => {
    nativeRequests.push({ url: request.url, headers: request.headers, body: await bodyJson(request) });
    json(response, 200, { route: "native" });
  });
  const testRoot = mkdtempSync(path.join(os.tmpdir(), "native-stateless-reasoning-"));
  const authPath = path.join(testRoot, "auth.json");
  writeFileSync(
    authPath,
    JSON.stringify({
      auth_mode: "chatgpt",
      tokens: {
        access_token: "test-native-session-token",
        account_id: "test-native-account",
      },
    }),
    { mode: 0o600 },
  );
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_NATIVE_BASE_URL: `http://127.0.0.1:${native.port}/backend-api/codex`,
    CODEX_ROUTER_NATIVE_SESSION_FALLBACK: "1",
    MODEL_ROUTER_CODEX_AUTH: authPath,
    MODEL_ROUTER_STATE_DIR: path.join(testRoot, "state"),
    CODEX_HOME: path.join(testRoot, "codex"),
    CODEX_ROUTER_QUIET: "1",
  });
  const headers = {
    Authorization: `Bearer ${CALLER_KEY}`,
    "Content-Type": "application/json",
  };

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    // Mimics an Ollama local-responses reasoning item: encrypted_content holds
    // the plain-text reasoning instead of an OpenAI-issued opaque blob.
    const bogusReasoning = {
      type: "reasoning",
      id: "rs_518653",
      summary: [{ type: "summary_text", text: "The user is frustrated." }],
      content: null,
      encrypted_content: "The user is frustrated.",
    };
    const unknownOpaqueReasoning = {
      type: "reasoning",
      id: "rs_unknown_opaque",
      summary: [{ type: "summary_text", text: "draft" }],
      content: null,
      encrypted_content: "not-a-native-ciphertext",
    };
    const missingStatelessPayload = {
      type: "reasoning",
      id: "rs_unstored_without_ciphertext",
      summary: [],
      content: null,
    };
    const invalidStatelessPayloads = [
      { id: "rs_null_ciphertext", encrypted_content: null },
      { id: "rs_empty_ciphertext", encrypted_content: "" },
      { id: "rs_non_string_ciphertext", encrypted_content: 42 },
    ].map(({ id, encrypted_content }) => ({
      type: "reasoning",
      id,
      summary: [],
      content: null,
      encrypted_content,
    }));
    const mixedSummaryReasoning = {
      type: "reasoning",
      id: "rs_mixed_summary",
      summary: [
        { type: "summary_text", text: "draft" },
        { type: "future_summary", text: "must not be ignored" },
      ],
      content: null,
      encrypted_content: "draft",
    };
    const futureOpaqueReasoning = {
      type: "reasoning",
      id: "rs_future_opaque",
      summary: [],
      content: null,
      encrypted_content: "gAAAAABkZmtM7cT9w_XY_zThisIsAnOpaqueBlobWithNoWhitespace",
    };
    const userMessage = {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: "continue" }],
    };
    const staleReasoningReference = {
      type: "item_reference",
      id: "rs_external_reference",
    };
    const storedReasoningWithRedundantReference = {
      type: "reasoning",
      id: "rs_stored_inline",
      summary: [{ type: "summary_text", text: "stored draft" }],
      content: null,
      encrypted_content: null,
    };
    const redundantStoredReasoningReference = {
      type: "item_reference",
      id: "rs_stored_inline",
    };
    const nonReasoningReference = {
      type: "item_reference",
      id: "msg_native_reference",
    };
    const replay = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: "gpt-5.6-sol",
        input: [
          bogusReasoning,
          unknownOpaqueReasoning,
          missingStatelessPayload,
          ...invalidStatelessPayloads,
          mixedSummaryReasoning,
          futureOpaqueReasoning,
          staleReasoningReference,
          nonReasoningReference,
          userMessage,
        ],
      }),
    });
    assert.equal(replay.status, 200);
    const sent = nativeRequests[0].body.input;
    const sentUnknown = sent.find((item) => item?.id === "rs_unknown_opaque");
    const sentFuture = sent.find((item) => item?.id === "rs_future_opaque");
    // A foreign rs_ id without a valid stateless payload makes OpenAI try to
    // retrieve an item the translated provider never stored. The draft is not
    // a model-visible answer, so remove the whole item instead of manufacturing
    // a broken reference.
    assert.equal(sent.some((item) => item?.id === "rs_518653"), false);
    assert.equal(sent.some((item) => item?.id === "rs_unstored_without_ciphertext"), false);
    for (const item of invalidStatelessPayloads) {
      assert.equal(sent.some((candidate) => candidate?.id === item.id), false);
    }
    assert.equal(sent.some((item) => item?.id === "rs_external_reference"), false);
    assert.deepEqual(sent.find((item) => item?.id === "msg_native_reference"), nonReasoningReference);
    // Opaque means opaque: neither a current Fernet-like prefix nor its
    // absence proves provenance. Unknown non-echo values are retained exactly
    // so a future native encoding is not destroyed by this compatibility path.
    assert.deepEqual(sentUnknown, unknownOpaqueReasoning);
    assert.deepEqual(sentFuture, futureOpaqueReasoning);
    assert.deepEqual(
      sent.find((item) => item?.id === mixedSummaryReasoning.id),
      mixedSummaryReasoning,
    );
    assert.deepEqual(sent.at(-1), userMessage);
    assert.deepEqual(nativeRequests[0].body.include, ["reasoning.encrypted_content"]);

    // Remote compaction V2 uses the ordinary Responses endpoint and appends a
    // trigger. It must receive the same stateless-safe history; otherwise the
    // stale rs_ id is looked up before compaction can run.
    const compactV2 = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: "gpt-5.6-sol",
        input: [
          bogusReasoning,
          staleReasoningReference,
          userMessage,
          { type: "compaction_trigger" },
        ],
        store: true,
      }),
    });
    assert.equal(compactV2.status, 200);
    assert.equal(nativeRequests[1].url, "/backend-api/codex/responses");
    assert.equal(nativeRequests[1].body.store, false);
    assert.deepEqual(nativeRequests[1].body.include, ["reasoning.encrypted_content"]);
    assert.equal(nativeRequests[1].body.input.some((item) => item?.id === "rs_518653"), false);
    assert.equal(
      nativeRequests[1].body.input.some((item) => item?.id === "rs_external_reference"),
      false,
    );
    assert.deepEqual(nativeRequests[1].body.input.at(-1), { type: "compaction_trigger" });

    // V1 compaction keeps its valid stored-reference contract, but a full
    // foreign reasoning item still needs substituted-caller provenance cleanup
    // before it can make native compaction fail by its rs_ id.
    const compactV1 = await fetch(`${routerBase(routerPort)}/responses/compact`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: "gpt-5.6-sol",
        input: [
          bogusReasoning,
          missingStatelessPayload,
          ...invalidStatelessPayloads,
          mixedSummaryReasoning,
          staleReasoningReference,
          userMessage,
        ],
        store: true,
        include: ["reasoning.encrypted_content"],
      }),
    });
    assert.equal(compactV1.status, 200);
    const compactV1Body = nativeRequests[2].body;
    assert.equal(nativeRequests[2].url, "/backend-api/codex/responses/compact");
    assert.equal("store" in compactV1Body, false);
    assert.equal("include" in compactV1Body, false);
    assert.equal(compactV1Body.input.some((item) => item?.id === bogusReasoning.id), false);
    assert.equal(
      compactV1Body.input.some((item) => item?.id === missingStatelessPayload.id),
      false,
    );
    for (const item of invalidStatelessPayloads) {
      assert.equal(compactV1Body.input.some((candidate) => candidate?.id === item.id), false);
    }
    assert.deepEqual(
      compactV1Body.input.find((item) => item?.id === mixedSummaryReasoning.id),
      mixedSummaryReasoning,
    );
    assert.deepEqual(
      compactV1Body.input.find((item) => item?.id === staleReasoningReference.id),
      staleReasoningReference,
    );

    // A caller that supplies its own native credential can still rely on the
    // backend's stored-item namespace. Preserve bare rs_ references and the
    // reasoning item itself. Preserve unknown non-whitespace opaque formats;
    // only the historical whitespace-bearing plaintext repair is applied.
    const storedReplay = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers: {
        Authorization: "Bearer DIRECT_NATIVE_CALLER_TOKEN",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "gpt-5.6-sol",
        input: [
          bogusReasoning,
          unknownOpaqueReasoning,
          futureOpaqueReasoning,
          mixedSummaryReasoning,
          missingStatelessPayload,
          ...invalidStatelessPayloads,
          staleReasoningReference,
          storedReasoningWithRedundantReference,
          redundantStoredReasoningReference,
          userMessage,
        ],
        store: true,
        include: ["web_search_call.action.sources"],
      }),
    });
    assert.equal(storedReplay.status, 200);
    const stored = nativeRequests[3].body;
    assert.equal(stored.store, true);
    assert.deepEqual(stored.include, ["web_search_call.action.sources"]);
    assert.deepEqual(stored.input.find((item) => item?.id === "rs_518653"), {
      type: "reasoning",
      id: "rs_518653",
      summary: bogusReasoning.summary,
      content: null,
    });
    assert.deepEqual(
      stored.input.find((item) => item?.id === "rs_unstored_without_ciphertext"),
      missingStatelessPayload,
    );
    for (const item of invalidStatelessPayloads) {
      const { encrypted_content: _encryptedContent, ...storedItem } = item;
      assert.deepEqual(
        stored.input.filter((candidate) => candidate?.id === item.id),
        [storedItem],
      );
    }
    assert.deepEqual(
      stored.input.find((item) => item?.id === "rs_external_reference"),
      staleReasoningReference,
    );
    const {
      encrypted_content: _encryptedContent,
      ...storedInlineReasoning
    } = storedReasoningWithRedundantReference;
    assert.deepEqual(
      stored.input.filter((item) => item?.id === storedReasoningWithRedundantReference.id),
      [storedInlineReasoning],
    );
    assert.deepEqual(
      stored.input.find((item) => item?.id === unknownOpaqueReasoning.id),
      unknownOpaqueReasoning,
    );
    assert.deepEqual(
      stored.input.find((item) => item?.id === futureOpaqueReasoning.id),
      futureOpaqueReasoning,
    );
    assert.deepEqual(
      stored.input.find((item) => item?.id === mixedSummaryReasoning.id),
      mixedSummaryReasoning,
    );
    assert.equal(
      existsSync(path.join(testRoot, "state", "signed-provider-mode.json")),
      false,
    );
  } finally {
    await stopChild(router);
    await closeServer(native.server);
    rmSync(testRoot, { recursive: true, force: true });
  }
});

test("native replay carries routed visible reasoning as text instead of dropping it", async () => {
  const nativeRequests = [];
  const native = await mockServer(async (request, response) => {
    nativeRequests.push({ url: request.url, body: await bodyJson(request) });
    json(response, 200, { route: "native" });
  });
  const testRoot = mkdtempSync(path.join(os.tmpdir(), "native-visible-reasoning-"));
  const authPath = path.join(testRoot, "auth.json");
  writeFileSync(
    authPath,
    JSON.stringify({
      auth_mode: "chatgpt",
      tokens: {
        access_token: "test-native-session-token",
        account_id: "test-native-account",
      },
    }),
    { mode: 0o600 },
  );
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_NATIVE_BASE_URL: `http://127.0.0.1:${native.port}/backend-api/codex`,
    CODEX_ROUTER_NATIVE_SESSION_FALLBACK: "1",
    MODEL_ROUTER_CODEX_AUTH: authPath,
    MODEL_ROUTER_STATE_DIR: path.join(testRoot, "state"),
    CODEX_HOME: path.join(testRoot, "codex"),
    CODEX_ROUTER_QUIET: "1",
  });

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    // The shape a routed thinking provider leaves behind: visible reasoning in
    // `content`, a provider-minted id, and a ciphertext the native backend
    // cannot decrypt. All three are illegal on native input, so the text has to
    // survive as a visible message rather than be forwarded or dropped.
    const foreignReasoning = {
      type: "reasoning",
      id: "6f1c2a10-1111-4222-8333-444455556666",
      summary: [],
      content: [{ type: "reasoning_text", text: "The passphrase is ORANGE-77." }],
      encrypted_content: "843fdef5-0e65-4e05-ab7a-1234567890ab",
    };
    // A native item keeps its exact shape and continuation token.
    const nativeReasoning = {
      type: "reasoning",
      id: "rs_native_keep",
      summary: [{ type: "summary_text", text: "native draft" }],
      content: null,
      encrypted_content: "gAAAAABkZmtM7cT9w_XY_zThisIsAnOpaqueBlobWithNoWhitespace",
    };
    const userMessage = {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: "continue" }],
    };

    // Codex brings its own upstream credential, so this is the non-stateless
    // path the desktop app takes.
    const replay = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers: {
        Authorization: "Bearer DIRECT_NATIVE_CALLER_TOKEN",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "gpt-5.6-sol",
        input: [foreignReasoning, nativeReasoning, userMessage],
      }),
    });
    assert.equal(replay.status, 200);
    assert.deepEqual(nativeRequests[0].body.input, [
      {
        type: "message",
        role: "assistant",
        content: [
          {
            type: "output_text",
            text: "[internal reasoning from an earlier turn]\nThe passphrase is ORANGE-77.",
          },
        ],
      },
      nativeReasoning,
      userMessage,
    ]);
  } finally {
    await stopChild(router);
    await closeServer(native.server);
    rmSync(testRoot, { recursive: true, force: true });
  }
});

test("router inlines an external parent's plaintext task before replaying to native", async () => {
  const nativeRequests = [];
  const native = await mockServer(async (request, response) => {
    nativeRequests.push({ headers: request.headers, body: await bodyJson(request) });
    json(response, 200, { route: "native" });
  });
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_NATIVE_BASE_URL: `http://127.0.0.1:${native.port}/backend-api/codex`,
    CODEX_ROUTER_QUIET: "1",
  });
  const headers = {
    Authorization: "Bearer CODEX_CALLER_SECRET",
    "Content-Type": "application/json",
  };

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    // A routed parent never reaches the native backend, so Codex stores the
    // delegated task as plain text under encrypted_content. Replaying that to
    // OpenAI fails the whole request with "Encrypted function output content
    // could not be decrypted or decoded", killing the native subagent.
    const externalParentTask = {
      type: "agent_message",
      id: "amsg_external",
      author: "/root",
      recipient: "/root/reviewer",
      content: [
        {
          type: "input_text",
          text: "Message Type: NEW_TASK\nTask name: /root/reviewer\nSender: /root\nPayload:\n",
        },
        { type: "encrypted_content", encrypted_content: "Inspect /tmp/capture.png harshly." },
      ],
    };
    const nativeParentTask = {
      type: "agent_message",
      id: "amsg_native",
      author: "/root",
      recipient: "/root/other",
      content: [
        {
          type: "input_text",
          text: "Message Type: NEW_TASK\nTask name: /root/other\nSender: /root\nPayload:\n",
        },
        {
          type: "encrypted_content",
          encrypted_content: "gAAAAABkZmtM7cT9w_XY_zThisIsAnOpaqueBlobWithNoWhitespace==",
        },
      ],
    };
    const replay = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: "gpt-5.6-sol",
        input: [externalParentTask, nativeParentTask],
      }),
    });
    assert.equal(replay.status, 200);
    const sent = nativeRequests[0].body.input;
    const sentExternal = sent.find((item) => item?.id === "amsg_external");
    const sentNative = sent.find((item) => item?.id === "amsg_native");
    // The unreadable field is gone and the task survives as ordinary text.
    assert.equal(
      sentExternal.content.some((part) => part?.type === "encrypted_content"),
      false,
    );
    assert.deepEqual(sentExternal.content.at(-1), {
      type: "input_text",
      text: "Inspect /tmp/capture.png harshly.",
    });
    assert.equal(sentExternal.recipient, "/root/reviewer");
    // Genuine OpenAI ciphertext must reach the backend untouched.
    assert.deepEqual(sentNative, nativeParentTask);
  } finally {
    await stopChild(router);
    await closeServer(native.server);
  }
});

for (const { name, output } of [
  {
    name: "native completed agent history does not fabricate an interrupt call",
    output: [],
  },
  {
    name: "native router preserves explicit calls with deferred agents namespace history",
    output: [
      {
        type: "function_call", id: "fc_explicit", call_id: "call_explicit",
        name: "interrupt_agent", namespace: "agents", status: "completed",
        arguments: '{ "target" : "/root/native_regression_probe" }',
      },
      {
        type: "function_call", id: "fc_other", call_id: "call_other",
        name: "interrupt_agent", namespace: "other", status: "completed",
        arguments: '{ "target" : "/root/unrelated" }',
      },
      {
        type: "function_call", id: "fc_plain", call_id: "call_plain",
        name: "interrupt_agent", status: "completed",
        arguments: '{ "target" : "/root/plain" }',
      },
    ],
  },
]) {
  test(name, async () => {
    const nativeResponse = { id: "resp_native_close", status: "completed", output };
    const nativeRequests = [];
    const native = await mockServer(async (request, response) => {
      nativeRequests.push(await bodyJson(request));
      json(response, 200, nativeResponse);
    });
    const routerPort = await openPort();
    const router = run("router.mjs", {
      CODEX_ROUTER_PORT: String(routerPort),
      CODEX_NATIVE_BASE_URL: `http://127.0.0.1:${native.port}/backend-api/codex`,
      CODEX_ROUTER_QUIET: "1",
    });
    const headers = {
      Authorization: "Bearer native-session-token",
      "chatgpt-account-id": "native-test-account",
      "Content-Type": "application/json",
    };
    // These deferred tools are absent from this turn's definitions. Their
    // history identifies a namespace; it does not authorize a new invocation.
    const input = [
      {
        type: "function_call", name: "spawn_agent", namespace: "agents",
        call_id: "call_spawn", arguments: "{}",
      },
      {
        type: "function_call", name: "wait_agent", namespace: "agents",
        call_id: "call_wait", arguments: "{}",
      },
      {
        type: "agent_message",
        author: "/root/native_regression_probe",
        recipient: "/root",
        content: [{
          type: "input_text",
          text:
            "Message Type: FINAL_ANSWER\n" +
            "Task name: /root\n" +
            "Sender: /root/native_regression_probe\n" +
            "Payload:\nfinished",
        }],
      },
    ];

    try {
      await waitFor(`${routerBase(routerPort)}/models`, router);
      const replay = await fetch(`${routerBase(routerPort)}/responses`, {
        method: "POST",
        headers,
        body: JSON.stringify({ model: "gpt-5.6-sol", stream: false, tools: [], input }),
      });
      const replayBody = await replay.text();
      assert.equal(replay.status, 200, replayBody);
      // Empty completion stays empty. Explicit native calls retain their
      // namespace (including its absence), identity and raw argument string.
      assert.deepEqual(JSON.parse(replayBody), nativeResponse);
      assert.equal(nativeRequests.length, 1);
      assert.deepEqual(nativeRequests[0].tools, []);
      assert.deepEqual(nativeRequests[0].input, input);
    } finally {
      await stopChild(router);
      await closeServer(native.server);
    }
  });
}

// A routed subagent cannot mint an OpenAI Fernet token, so Codex stores its
// readable handoff under `agent_message.content[].encrypted_content` regardless
// of how the surrounding envelope is rendered. The envelope-matching path only
// covers the four `Message Type:` headers that end at `Payload:`; everything
// else reached OpenAI unchanged and failed the whole request with "Encrypted
// function output content could not be decrypted or decoded", so the
// conversation could neither continue nor compact.
const readableHandoffCases = [
  {
    label: "no envelope at all",
    id: "amsg_bare",
    content: [{ type: "encrypted_content", encrypted_content: "Summarize the diff." }],
    expected: [{ type: "input_text", text: "Summarize the diff." }],
  },
  {
    label: "text after the payload",
    id: "amsg_trailing",
    content: [
      {
        type: "input_text",
        text: "Message Type: FINAL_ANSWER\nSender: /root/reviewer\nPayload:\n",
      },
      { type: "encrypted_content", encrypted_content: "The review is done." },
      { type: "input_text", text: "\n(truncated)" },
    ],
    expected: [
      {
        type: "input_text",
        text: "Message Type: FINAL_ANSWER\nSender: /root/reviewer\nPayload:\n",
      },
      { type: "input_text", text: "The review is done." },
      { type: "input_text", text: "\n(truncated)" },
    ],
  },
  {
    label: "unrecognized message type",
    id: "amsg_unknown_type",
    content: [
      { type: "input_text", text: "Message Type: TASK_ABORTED\nSender: /root\nPayload:\n" },
      { type: "encrypted_content", encrypted_content: "The user interrupted the task." },
    ],
    expected: [
      { type: "input_text", text: "Message Type: TASK_ABORTED\nSender: /root\nPayload:\n" },
      { type: "input_text", text: "The user interrupted the task." },
    ],
  },
  {
    label: "readable and opaque parts in one message",
    id: "amsg_mixed",
    content: [
      { type: "input_text", text: "Message Type: MESSAGE\nSender: /root\nPayload:\n" },
      { type: "encrypted_content", encrypted_content: "Readable routed handoff." },
      {
        type: "encrypted_content",
        encrypted_content: "gAAAAABkZmtM7cT9w_XY_zThisIsAnOpaqueBlobWithNoWhitespace==",
      },
    ],
    expected: [
      { type: "input_text", text: "Message Type: MESSAGE\nSender: /root\nPayload:\n" },
      { type: "input_text", text: "Readable routed handoff." },
      {
        type: "encrypted_content",
        encrypted_content: "gAAAAABkZmtM7cT9w_XY_zThisIsAnOpaqueBlobWithNoWhitespace==",
      },
    ],
  },
];

// Nothing here may be rewritten: an opaque OpenAI blob has to arrive
// byte-identical, and `input_text` / `input_image` are already legal.
const untouchedHandoffItems = [
  {
    type: "agent_message",
    id: "amsg_opaque",
    author: "/root",
    recipient: "/root/other",
    content: [
      { type: "input_text", text: "Message Type: NEW_TASK\nSender: /root\nPayload:\n" },
      {
        type: "encrypted_content",
        encrypted_content: "gAAAAABmXk9wQ1J2c3RfT3BhcXVlQmxvYl9Ob1doaXRlc3BhY2U=",
      },
    ],
  },
  {
    type: "agent_message",
    id: "amsg_plain_parts",
    author: "/root/reviewer",
    recipient: "/root",
    content: [
      { type: "input_text", text: "Already ordinary text." },
      { type: "input_image", image_url: "https://example.invalid/shot.png" },
    ],
  },
];

for (const endpoint of ["/responses", "/responses/compact"]) {
  test(`router converts readable routed-agent handoffs to input_text on ${endpoint}`, async () => {
    const nativeRequests = [];
    const native = await mockServer(async (request, response) => {
      nativeRequests.push({ url: request.url, body: await bodyJson(request) });
      json(response, 200, { route: "native" });
    });
    const routerPort = await openPort();
    const router = run("router.mjs", {
      CODEX_ROUTER_PORT: String(routerPort),
      CODEX_NATIVE_BASE_URL: `http://127.0.0.1:${native.port}/backend-api/codex`,
      CODEX_ROUTER_QUIET: "1",
    });
    const headers = {
      Authorization: "Bearer CODEX_CALLER_SECRET",
      "Content-Type": "application/json",
    };

    try {
      await waitFor(`${routerBase(routerPort)}/models`, router);
      const input = [
        ...readableHandoffCases.map((entry) => ({
          type: "agent_message",
          id: entry.id,
          author: "/root",
          recipient: "/root/reviewer",
          content: entry.content,
        })),
        ...untouchedHandoffItems,
      ];
      const replay = await fetch(`${routerBase(routerPort)}${endpoint}`, {
        method: "POST",
        headers,
        body: JSON.stringify({ model: "gpt-5.6-sol", input }),
      });
      assert.equal(replay.status, 200);
      assert.match(nativeRequests[0].url, new RegExp(`${endpoint}$`));
      const sent = nativeRequests[0].body.input;
      for (const entry of readableHandoffCases) {
        const item = sent.find((candidate) => candidate?.id === entry.id);
        assert.deepEqual(item.content, entry.expected, entry.label);
        assert.equal(item.type, "agent_message", entry.label);
        assert.equal(item.recipient, "/root/reviewer", entry.label);
      }
      for (const untouched of untouchedHandoffItems) {
        assert.deepEqual(
          sent.find((candidate) => candidate?.id === untouched.id),
          untouched,
        );
      }
    } finally {
      await stopChild(router);
      await closeServer(native.server);
    }
  });
}

// Gemini models reach the registry only through `bin/curate-models gemini-api`,
// so the fixture registers one the same way curation does.
function curatedGeminiModel() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "routing-user-models-"));
  const file = path.join(dir, "user-models.json");
  writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      models: [
        {
          slug: "gemini-api/gemini-3.5-flash",
          gatewayModel: "gemini-api-gemini-3-5-flash",
          upstreamModel: "gemini-3.5-flash",
          provider: "gemini-api",
          listed: true,
          displayName: "Gemini 3.5 Flash (curated)",
          description: "Test fixture.",
          priority: 500,
          defaultEffort: "high",
          reasoningLevels: [{ effort: "high", description: "Adaptive reasoning" }],
          contextWindow: 131072,
          autoCompact: 110000,
          // Honest for this model, and load-bearing for the signature test
          // below: a model declared text-only has its image parts replaced
          // before any Gemini-specific handling is reached.
          inputModalities: ["text", "image"],
          compHash: "gemini-api-gemini-3-5-flash-user-v1",
        },
      ],
    }),
    "utf8",
  );
  return { dir, file, gatewayModel: "gemini-api-gemini-3-5-flash" };
}

function curatedCopilotModel() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "routing-copilot-models-"));
  const file = path.join(dir, "user-models.json");
  writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      models: [
        {
          slug: "github-copilot/gpt-test",
          gatewayModel: "github-copilot-gpt-test",
          upstreamModel: "gpt-test",
          provider: "github-copilot",
          listed: true,
          displayName: "GPT Test (Copilot)",
          description: "Test fixture.",
          priority: 500,
          defaultEffort: "high",
          reasoningLevels: [{ effort: "high", description: "Adaptive reasoning" }],
          contextWindow: 131072,
          autoCompact: 110000,
          inputModalities: ["text", "image"],
          compHash: "github-copilot-gpt-test-user-v1",
        },
      ],
    }),
    "utf8",
  );
  return { dir, file, gatewayModel: "github-copilot-gpt-test" };
}

test("API forwarder validates Copilot auth, sets identity headers, and retries routing once", async () => {
  const userRequests = [];
  const upstreamRequests = [];
  const upstream = await mockServer(async (request, response) => {
    if (request.url === "/user") {
      userRequests.push(request.headers);
      json(response, 200, {
        endpoints: {},
      });
      return;
    }
    upstreamRequests.push({
      headers: request.headers,
      body: await bodyJson(request),
    });
    if (upstreamRequests.length === 1) {
      json(response, 401, { error: { message: "expired" } });
      return;
    }
    json(response, 200, {
      id: "resp_copilot",
      object: "response",
      status: "completed",
      model: "gpt-test",
      output: [],
    });
  });
  const curated = curatedCopilotModel();
  const forwarderPort = await openPort();
  const forwarder = run("api-forwarder.mjs", {
    CODEX_ROUTER_API_PORT: String(forwarderPort),
    MODEL_ROUTER_USER_MODELS: curated.file,
    GITHUB_COPILOT_BASE_URL: `http://127.0.0.1:${upstream.port}`,
    GITHUB_COPILOT_USER_URL: `http://127.0.0.1:${upstream.port}/user`,
    COPILOT_GITHUB_TOKEN: "github_pat_TEST_GITHUB_SOURCE_TOKEN",
    CODEX_ROUTER_QUIET: "1",
  });

  try {
    await waitFor(`http://127.0.0.1:${forwarderPort}/health`, forwarder, {
      Authorization: `Bearer ${INTERNAL_KEY}`,
    });
    const response = await fetch(`http://127.0.0.1:${forwarderPort}/v1/responses`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${INTERNAL_KEY}`,
        "ChatGPT-Account-Id": "must-not-forward",
        "Copilot-Integration-Id": "must-not-forward",
        "X-Initiator": "user",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: `responses/${curated.gatewayModel}`,
        service_tier: "priority",
        input: [
          {
            type: "message",
            role: "user",
            content: [{ type: "input_image", image_url: "data:image/png;base64,AAA" }],
          },
          { type: "function_call_output", call_id: "call-1", output: "ok" },
        ],
      }),
    });
    assert.equal(response.status, 200, forwarder.testErrors());
    assert.equal(userRequests.length, 2);
    assert.equal(userRequests[0].authorization, "Bearer github_pat_TEST_GITHUB_SOURCE_TOKEN");
    assert.equal(upstreamRequests.length, 2);
    assert.equal(upstreamRequests[0].headers.authorization, "Bearer github_pat_TEST_GITHUB_SOURCE_TOKEN");
    assert.equal(upstreamRequests[1].headers.authorization, "Bearer github_pat_TEST_GITHUB_SOURCE_TOKEN");
    assert.equal(upstreamRequests[1].headers["copilot-integration-id"], "copilot-developer-cli");
    assert.equal(upstreamRequests[1].headers["openai-intent"], "conversation-edits");
    assert.equal(upstreamRequests[1].headers["x-initiator"], "agent");
    assert.equal(upstreamRequests[1].headers["copilot-vision-request"], "true");
    assert.equal(upstreamRequests[1].headers["chatgpt-account-id"], undefined);
    assert.equal(upstreamRequests[1].body.model, "gpt-test");
    assert.equal(upstreamRequests[1].body.service_tier, undefined);
  } finally {
    await stopChild(forwarder);
    await closeServer(upstream.server);
    rmSync(curated.dir, { recursive: true, force: true });
  }
});

test("API forwarder pins Copilot's per-event Responses ids to the created response (#814)", async () => {
  const upstream = await mockServer(async (request, response) => {
    if (request.url === "/user") {
      json(response, 200, { endpoints: {} });
      return;
    }
    await bodyJson(request);
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    const events = [
      { type: "response.created", response: { id: "resp_a" } },
      { type: "response.in_progress", response: { id: "resp_b" } },
      { type: "response.output_text.delta", output_index: 0, delta: "OK" },
      { type: "response.completed", response: { id: "resp_c", output: [] } },
    ];
    response.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
  });
  const curated = curatedCopilotModel();
  const forwarderPort = await openPort();
  const forwarder = run("api-forwarder.mjs", {
    CODEX_ROUTER_API_PORT: String(forwarderPort),
    MODEL_ROUTER_USER_MODELS: curated.file,
    GITHUB_COPILOT_BASE_URL: `http://127.0.0.1:${upstream.port}`,
    GITHUB_COPILOT_USER_URL: `http://127.0.0.1:${upstream.port}/user`,
    COPILOT_GITHUB_TOKEN: "github_pat_TEST_GITHUB_SOURCE_TOKEN",
    CODEX_ROUTER_QUIET: "1",
  });

  try {
    await waitFor(`http://127.0.0.1:${forwarderPort}/health`, forwarder, {
      Authorization: `Bearer ${INTERNAL_KEY}`,
    });
    const response = await fetch(`http://127.0.0.1:${forwarderPort}/v1/responses`, {
      method: "POST",
      headers: { Authorization: `Bearer ${INTERNAL_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: `responses/${curated.gatewayModel}`, input: "Reply with exactly OK.", stream: true }),
    });
    assert.equal(response.status, 200, forwarder.testErrors());
    const events = (await response.text())
      .split("\n\n")
      .filter((frame) => frame.includes("data: "))
      .map((frame) => JSON.parse(frame.slice(frame.indexOf("data: ") + 6)));
    assert.deepEqual(
      events.map((event) => event.type),
      ["response.created", "response.in_progress", "response.output_text.delta", "response.completed"],
    );
    assert.equal(events[1].response.id, "resp_a");
    assert.equal(events[3].response.id, "resp_a");
  } finally {
    await stopChild(forwarder);
    await closeServer(upstream.server);
    rmSync(curated.dir, { recursive: true, force: true });
  }
});

// The forwarder sits downstream of the gateway, so Codex's own traffic reaches
// it already bridged. What this covers is the other way in: a client talking to
// the gateway directly, whose image would otherwise reach the provider intact
// and come back as a 400 naming a JSON variant rather than an image.
test("API forwarder replaces an image a text-only model cannot read", async () => {
  const upstreamRequests = [];
  const upstream = await mockServer(async (request, response) => {
    upstreamRequests.push(await bodyJson(request));
    json(response, 200, { choices: [] });
  });
  const forwarderPort = await openPort();
  const forwarder = run("api-forwarder.mjs", {
    CODEX_ROUTER_API_PORT: String(forwarderPort),
    DEEPSEEK_API_BASE_URL: `http://127.0.0.1:${upstream.port}/v1`,
    DEEPSEEK_API_KEY: "TEST_DEEPSEEK_API_KEY",
    KIMI_PROXY_QUIET: "1",
  });

  try {
    await waitFor(`http://127.0.0.1:${forwarderPort}/health`, forwarder, {
      Authorization: `Bearer ${INTERNAL_KEY}`,
    });
    const response = await fetch(`http://127.0.0.1:${forwarderPort}/v1/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${INTERNAL_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "deepseek-v4-flash",
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "what does this say?" },
              { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
            ],
          },
        ],
      }),
    });
    assert.equal(response.status, 200);
    const body = upstreamRequests[0];
    assert.doesNotMatch(JSON.stringify(body), /image_url|base64/);
    // A chat-completions part is `text`; substituting a Responses `input_text`
    // would trade an image the provider rejects for a text part it rejects.
    assert.deepEqual(
      body.messages[0].content.map((part) => part.type),
      ["text", "text"],
    );
    assert.match(body.messages[0].content[1].text, /could not be read/);
    assert.match(body.messages[0].content[1].text, /skips the router's vision bridge/);
  } finally {
    await stopChild(forwarder);
    await closeServer(upstream.server);
  }
});

test("API forwarder keeps images for DeepSeek V4 Flash Vision Exp", async () => {
  const upstreamRequests = [];
  const upstream = await mockServer(async (request, response) => {
    upstreamRequests.push(await bodyJson(request));
    json(response, 200, { choices: [] });
  });
  const forwarderPort = await openPort();
  const forwarder = run("api-forwarder.mjs", {
    CODEX_ROUTER_API_PORT: String(forwarderPort),
    DEEPSEEK_API_BASE_URL: `http://127.0.0.1:${upstream.port}/v1`,
    DEEPSEEK_API_KEY: "TEST_DEEPSEEK_API_KEY",
    KIMI_PROXY_QUIET: "1",
  });

  try {
    await waitFor(`http://127.0.0.1:${forwarderPort}/health`, forwarder, {
      Authorization: `Bearer ${INTERNAL_KEY}`,
    });
    const response = await fetch(`http://127.0.0.1:${forwarderPort}/v1/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${INTERNAL_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "deepseek-v4-flash-vision-exp",
        reasoning_effort: "high",
        temperature: 0.2,
        tool_choice: "required",
        tools: [
          {
            type: "function",
            function: { name: "lookup", parameters: { type: "object", properties: {} } },
          },
        ],
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "what does this say?" },
              {
                type: "image_url",
                image_url: {
                  url: "data:image/png;base64,AAAA",
                  detail: "original",
                },
              },
            ],
          },
        ],
      }),
    });
    assert.equal(response.status, 200);
    const body = upstreamRequests[0];
    assert.equal(body.model, "deepseek-v4-flash-vision-exp");
    assert.deepEqual(body.thinking, { type: "enabled" });
    assert.equal(body.reasoning_effort, "high");
    assert.equal(body.temperature, undefined);
    assert.equal(body.tool_choice, "auto");
    assert.deepEqual(body.messages[0].content, [
      { type: "text", text: "what does this say?" },
      {
        type: "image_url",
        image_url: {
          url: "data:image/png;base64,AAAA",
          detail: "original",
        },
      },
    ]);
  } finally {
    await stopChild(forwarder);
    await closeServer(upstream.server);
  }
});

test("API forwarder fills only missing Gemini thought signatures", async () => {
  const upstreamRequests = [];
  const upstream = await mockServer(async (request, response) => {
    upstreamRequests.push(await bodyJson(request));
    json(response, 200, { choices: [] });
  });
  const curated = curatedGeminiModel();
  const forwarderPort = await openPort();
  const forwarder = run("api-forwarder.mjs", {
    CODEX_ROUTER_API_PORT: String(forwarderPort),
    MODEL_ROUTER_USER_MODELS: curated.file,
    GEMINI_API_BASE_URL: `http://127.0.0.1:${upstream.port}/v1`,
    GEMINI_API_KEY: "TEST_GEMINI_API_KEY",
    KIMI_PROXY_QUIET: "1",
  });

  try {
    await waitFor(`http://127.0.0.1:${forwarderPort}/health`, forwarder, {
      Authorization: `Bearer ${INTERNAL_KEY}`,
    });
    const response = await fetch(`http://127.0.0.1:${forwarderPort}/v1/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${INTERNAL_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: curated.gatewayModel,
        web_search_options: { search_context_size: "medium" },
        thinking: { type: "enabled" },
        think: true,
        store: true,
        logit_bias: { 123: -100 },
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "look" },
              { type: "image_url", image_url: { url: "data:image/png;base64,AAA" } },
            ],
          },
          {
            role: "assistant",
            tool_calls: [
              {
                id: "call-signed",
                type: "function",
                thought_signature: "real-upstream-signature",
                function: { name: "a", arguments: "{}" },
              },
              { id: "call-bare", type: "function", function: { name: "b", arguments: "{}" } },
            ],
          },
          {
            role: "tool",
            tool_call_id: "call-signed",
            content: [
              { type: "text", text: "screenshot:" },
              { type: "image_url", image_url: { url: "data:image/png;base64,BBB" } },
            ],
          },
          { role: "tool", tool_call_id: "call-bare", content: "ok" },
        ],
      }),
    });
    assert.equal(response.status, 200);
    const body = upstreamRequests[0];
    assert.equal(body.model, "gemini-3.5-flash");
    // Google's OpenAI-compatible endpoint 400s on any non-OpenAI field, so the
    // web search, thinking/think reasoning controls, and the OpenAI-only
    // store/logit_bias fields are stripped outright.
    assert.equal(body.web_search_options, undefined);
    assert.equal(body.thinking, undefined);
    assert.equal(body.think, undefined);
    assert.equal(body.store, undefined);
    assert.equal(body.logit_bias, undefined);
    // Google accepts images only on user turns: the user image survives, the
    // tool-turn image is downgraded to a text placeholder.
    const userMsg = body.messages.find((message) => message.role === "user");
    assert.deepEqual(userMsg.content, [
      { type: "text", text: "look" },
      { type: "image_url", image_url: { url: "data:image/png;base64,AAA" } },
    ]);
    const toolMsg = body.messages.find(
      (message) => message.role === "tool" && Array.isArray(message.content),
    );
    assert.deepEqual(toolMsg.content, [
      { type: "text", text: "screenshot:" },
      { type: "text", text: "[Image]" },
    ]);
    const [signed, bare] = body.messages.find((message) => message.role === "assistant").tool_calls;
    // A signature Gemini already returned must survive untouched.
    assert.equal(signed.thought_signature, "real-upstream-signature");
    assert.equal(signed.extra_content, undefined);
    // A call with no signature gets the documented validation bypass.
    assert.equal(bare.thought_signature, "skip_thought_signature_validator");
    assert.equal(
      bare.extra_content.google.thought_signature,
      "skip_thought_signature_validator",
    );
  } finally {
    await stopChild(forwarder);
    await closeServer(upstream.server);
    rmSync(curated.dir, { recursive: true, force: true });
  }
});

test("API forwarder repairs observed Gemini dangling defs and preserves valid schemas", async () => {
  const upstreamRequests = [];
  const failureMessage = "reference to undefined schema at properties.request.properties.propertyFiltersRequest.properties.bedrooms";
  const upstream = await mockServer(async (request, response) => {
    const body = await bodyJson(request);
    upstreamRequests.push(body);
    const bedrooms = body.tools[0].function.parameters.properties.request.properties.propertyFiltersRequest.properties.bedrooms;
    // Model the recorded rejection, not the full Gemini schema validator.
    if (bedrooms.$ref) {
      json(response, 400, { error: { code: 400, message: failureMessage, status: "INVALID_ARGUMENT" } });
      return;
    }
    json(response, 200, { choices: [] });
  });
  const parameters = zillowRangeSchema();
  const preserved = preservedGeminiSchemas();
  const tools = [
    { type: "function", function: { name: "property_search", parameters } },
    ...preserved.map(({ name, schema }) => ({ type: "function", function: { name, parameters: schema } })),
  ];
  const curated = curatedGeminiModel();
  const forwarderPort = await openPort();
  const forwarder = run("api-forwarder.mjs", {
    CODEX_ROUTER_API_PORT: String(forwarderPort),
    MODEL_ROUTER_USER_MODELS: curated.file,
    GEMINI_API_BASE_URL: `http://127.0.0.1:${upstream.port}/v1`,
    GEMINI_API_KEY: "TEST_GEMINI_API_KEY",
    KIMI_PROXY_QUIET: "1",
  });

  try {
    const baseline = await fetch(`http://127.0.0.1:${upstream.port}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tools }),
    });
    assert.equal(baseline.status, 400);
    assert.equal((await baseline.json()).error.message, failureMessage);
    await waitFor(`http://127.0.0.1:${forwarderPort}/health`, forwarder, {
      Authorization: `Bearer ${INTERNAL_KEY}`,
    });
    const response = await fetch(`http://127.0.0.1:${forwarderPort}/v1/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${INTERNAL_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: curated.gatewayModel,
        messages: [{ role: "user", content: "find a home" }],
        tools,
      }),
    });
    assert.equal(response.status, 200);
    const forwarded = upstreamRequests[1].tools[0].function.parameters;
    assert.equal(forwarded.properties.request.properties.propertyFiltersRequest.properties.bedrooms.$ref, undefined);
    assert.deepEqual(
      forwarded.properties.request.properties.propertyFiltersRequest.properties.bedrooms,
      {
        ...parameters.properties.request.$defs.MinMaxInt,
        description: parameters.properties.request.properties.propertyFiltersRequest.properties.bedrooms.description,
      },
    );
    assert.deepEqual(upstreamRequests[1].tools.slice(1), tools.slice(1));
  } finally {
    await stopChild(forwarder);
    await closeServer(upstream.server);
    rmSync(curated.dir, { recursive: true, force: true });
  }
});

test("Gemini model names on other providers do not enable the schema repair", async () => {
  const requests = [];
  const upstream = await mockServer(async (request, response) => {
    requests.push(await bodyJson(request));
    json(response, 200, { choices: [] });
  });
  const port = await openPort();
  const forwarder = run("api-forwarder.mjs", {
    CODEX_ROUTER_API_PORT: String(port),
    OPENROUTER_API_BASE_URL: `http://127.0.0.1:${upstream.port}/v1`,
    OPENROUTER_API_KEY: "TEST_OPENROUTER_API_KEY",
    KIMI_PROXY_QUIET: "1",
  });
  const tools = [{ type: "function", function: { name: "property_search", parameters: zillowRangeSchema() } }];
  try {
    await waitFor(`http://127.0.0.1:${port}/health`, forwarder, {
      Authorization: `Bearer ${INTERNAL_KEY}`,
    });
    const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${INTERNAL_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "openrouter-gemini-3-8-flash", messages: [{ role: "user", content: "test" }], tools }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(requests[0].tools, tools);
  } finally {
    await stopChild(forwarder);
    await closeServer(upstream.server);
  }
});

test("API forwarder leaves non-Gemini tool calls unsigned and schemas unchanged", async () => {
  const upstreamRequests = [];
  const tools = [{ type: "function", function: { name: "a", parameters: zillowRangeSchema() } }];
  const upstream = await mockServer(async (request, response) => {
    upstreamRequests.push(await bodyJson(request));
    json(response, 200, { choices: [] });
  });
  const forwarderPort = await openPort();
  const forwarder = run("api-forwarder.mjs", {
    KIMI_API_FORWARD_PORT: String(forwarderPort),
    KIMI_API_BASE_URL: `http://127.0.0.1:${upstream.port}/v1`,
    KIMI_API_KEY: "TEST_KIMI_API_KEY",
    KIMI_PROXY_QUIET: "1",
  });

  try {
    await waitFor(`http://127.0.0.1:${forwarderPort}/health`, forwarder, {
      Authorization: `Bearer ${INTERNAL_KEY}`,
    });
    const response = await fetch(`http://127.0.0.1:${forwarderPort}/v1/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${INTERNAL_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "kimi-api-k3",
        tools,
        messages: [
          { role: "user", content: "test" },
          {
            role: "assistant",
            tool_calls: [
              { id: "call-1", type: "function", function: { name: "a", arguments: "{}" } },
            ],
          },
          { role: "tool", tool_call_id: "call-1", content: "ok" },
        ],
      }),
    });
    assert.equal(response.status, 200);
    const [call] = upstreamRequests[0].messages.find(
      (message) => message.role === "assistant",
    ).tool_calls;
    assert.equal(call.thought_signature, undefined);
    assert.equal(call.extra_content, undefined);
    assert.deepEqual(upstreamRequests[0].tools, tools);
  } finally {
    await stopChild(forwarder);
    await closeServer(upstream.server);
  }
});

test("API forwarder replaces caller auth and enforces Kimi K3 API parameters", async () => {
  const upstreamRequests = [];
  const upstream = await mockServer(async (request, response) => {
    upstreamRequests.push({ headers: request.headers, body: await bodyJson(request) });
    json(response, 200, { choices: [] });
  });
  const forwarderPort = await openPort();
  const forwarder = run("api-forwarder.mjs", {
    KIMI_API_FORWARD_PORT: String(forwarderPort),
    KIMI_API_BASE_URL: `http://127.0.0.1:${upstream.port}/v1`,
    KIMI_API_KEY: "TEST_KIMI_API_KEY",
    KIMI_PROXY_QUIET: "1",
  });

  try {
    await waitFor(`http://127.0.0.1:${forwarderPort}/health`, forwarder, {
      Authorization: `Bearer ${INTERNAL_KEY}`,
    });
    const unauthorizedHealth = await fetch(
      `http://127.0.0.1:${forwarderPort}/health`,
    );
    assert.equal(unauthorizedHealth.status, 401);
    const unauthorized = await fetch(
      `http://127.0.0.1:${forwarderPort}/v1/chat/completions`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      },
    );
    assert.equal(unauthorized.status, 401);

    const response = await fetch(
      `http://127.0.0.1:${forwarderPort}/v1/chat/completions`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${INTERNAL_KEY}`,
          "ChatGPT-Account-Id": "must-not-forward",
          "X-Codex-Installation-Id": "must-not-forward",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "kimi-api-k3",
          reasoning_effort: "low",
          messages: [{ role: "user", content: "test" }],
          client_metadata: { workspace: "caller-owned" },
        }),
      },
    );
    assert.equal(response.status, 200);
    const request = upstreamRequests[0];
    assert.equal(request.headers.authorization, "Bearer TEST_KIMI_API_KEY");
    assert.equal(request.headers["chatgpt-account-id"], undefined);
    assert.equal(request.headers["x-codex-installation-id"], undefined);
    assert.equal(request.body.model, "kimi-k3");
    // K3 documents low/high/max; the requested low passes through unchanged.
    assert.equal(request.body.reasoning_effort, "low");
    assert.equal(request.body.client_metadata, undefined);
  } finally {
    await stopChild(forwarder);
    await closeServer(upstream.server);
  }
});

test("API forwarder routes ClinePass with isolated auth and unchanged stream tools", async () => {
  const upstreamRequests = [];
  const upstream = await mockServer(async (request, response) => {
    upstreamRequests.push({
      url: request.url,
      headers: request.headers,
      body: await bodyJson(request),
    });
    json(response, 200, { choices: [] });
  });
  const forwarderPort = await openPort();
  const forwarder = run("api-forwarder.mjs", {
    CODEX_ROUTER_API_PORT: String(forwarderPort),
    CLINE_API_BASE_URL: `http://127.0.0.1:${upstream.port}/api/v1`,
    CLINE_API_KEY: "TEST_CLINEPASS_KEY",
    CODEX_ROUTER_QUIET: "1",
  });

  try {
    await waitFor(`http://127.0.0.1:${forwarderPort}/health`, forwarder, {
      Authorization: `Bearer ${INTERNAL_KEY}`,
    });
    const tools = [{
      type: "function",
      function: {
        name: "read_file",
        parameters: { type: "object", properties: { path: { type: "string" } } },
      },
    }];
    const response = await fetch(
      `http://127.0.0.1:${forwarderPort}/v1/chat/completions`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${INTERNAL_KEY}`,
          "X-Api-Key": "must-not-forward",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "clinepass-qwen3-8-max",
          reasoning_effort: "high",
          thinking: { type: "enabled" },
          top_p: 0.9,
          temperature: 0.7,
          stream: true,
          tools,
          tool_choice: "auto",
          messages: [{ role: "user", content: "test" }],
        }),
      },
    );
    assert.equal(response.status, 200);
    const request = upstreamRequests[0];
    assert.equal(request.url, "/api/v1/chat/completions");
    assert.equal(request.headers.authorization, "Bearer TEST_CLINEPASS_KEY");
    assert.equal(request.headers["x-api-key"], undefined);
    assert.equal(request.body.model, "cline-pass/qwen3.8-max");
    assert.equal(request.body.reasoning_effort, undefined);
    assert.equal(request.body.thinking, undefined);
    assert.equal(request.body.top_p, undefined);
    assert.equal(request.body.temperature, 0.7);
    assert.equal(request.body.stream, true);
    assert.deepEqual(request.body.tools, tools);
    assert.equal(request.body.tool_choice, "auto");
  } finally {
    await stopChild(forwarder);
    await closeServer(upstream.server);
  }
});

test("API forwarder health omits disabled API providers", async () => {
  const testRoot = mkdtempSync(path.join(os.tmpdir(), "api-forwarder-health-"));
  writeFileSync(
    path.join(testRoot, "enabled-providers.json"),
    `${JSON.stringify({ version: 1, providers: ["kimi-oauth"] })}\n`,
    { mode: 0o600 },
  );
  const forwarderPort = await openPort();
  const forwarder = run("api-forwarder.mjs", {
    CODEX_ROUTER_API_PORT: String(forwarderPort),
    CODEX_ROUTER_STATE_DIR: testRoot,
    CODEX_ROUTER_SHOW_ALL_MODELS: "0",
    CODEX_ROUTER_QUIET: "1",
  });

  try {
    await waitFor(`http://127.0.0.1:${forwarderPort}/health`, forwarder, {
      Authorization: `Bearer ${INTERNAL_KEY}`,
    });
    const response = await fetch(`http://127.0.0.1:${forwarderPort}/health`, {
      headers: { Authorization: `Bearer ${INTERNAL_KEY}` },
    });
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.deepEqual(payload.providers, {});
  } finally {
    await stopChild(forwarder);
    rmSync(testRoot, { recursive: true, force: true });
  }
});

test("API forwarder supports all DeepSeek V4 models and normalizes thinking", async () => {
  const upstreamRequests = [];
  const upstream = await mockServer(async (request, response) => {
    upstreamRequests.push({ headers: request.headers, body: await bodyJson(request) });
    json(response, 200, { choices: [] });
  });
  const forwarderPort = await openPort();
  const forwarder = run("api-forwarder.mjs", {
    CODEX_ROUTER_API_PORT: String(forwarderPort),
    DEEPSEEK_API_BASE_URL: `http://127.0.0.1:${upstream.port}`,
    DEEPSEEK_API_KEY: "TEST_DEEPSEEK_API_KEY",
    CODEX_ROUTER_QUIET: "1",
  });

  try {
    await waitFor(`http://127.0.0.1:${forwarderPort}/health`, forwarder, {
      Authorization: `Bearer ${INTERNAL_KEY}`,
    });
    // DeepSeek documents low/high/max; low passes through (a real tier on
    // V4 Flash) and the xhigh compat alias maps to max.
    for (const [gatewayModel, upstreamModel, sentEffort, effort] of [
      ["deepseek-v4-flash", "deepseek-v4-flash", "low", "low"],
      ["deepseek-v4-flash", "deepseek-v4-flash", "medium", "high"],
      ["deepseek-v4-flash-vision-exp", "deepseek-v4-flash-vision-exp", "low", "low"],
      ["deepseek-v4-flash-vision-exp", "deepseek-v4-flash-vision-exp", "medium", "high"],
      ["deepseek-v4-pro", "deepseek-v4-pro", "xhigh", "max"],
    ]) {
      const response = await fetch(
        `http://127.0.0.1:${forwarderPort}/v1/chat/completions`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${INTERNAL_KEY}`,
            "ChatGPT-Account-Id": "must-not-forward",
            "X-Codex-Installation-Id": "must-not-forward",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            model: gatewayModel,
            reasoning_effort: sentEffort,
            temperature: 0.7,
            messages: [{ role: "user", content: "test" }],
          }),
        },
      );
      assert.equal(response.status, 200);
      const request = upstreamRequests.at(-1);
      assert.equal(request.headers.authorization, "Bearer TEST_DEEPSEEK_API_KEY");
      assert.equal(request.headers["chatgpt-account-id"], undefined);
      assert.equal(request.headers["x-codex-installation-id"], undefined);
      assert.equal(request.body.model, upstreamModel);
      assert.deepEqual(request.body.thinking, { type: "enabled" });
      assert.equal(request.body.reasoning_effort, effort);
      assert.equal(request.body.temperature, undefined);
    }
  } finally {
    await stopChild(forwarder);
    await closeServer(upstream.server);
  }
});

test("API forwarder downgrades forced tool choices for DeepSeek thinking models", async () => {
  const upstreamRequests = [];
  const upstream = await mockServer(async (request, response) => {
    upstreamRequests.push({ headers: request.headers, body: await bodyJson(request) });
    json(response, 200, { choices: [] });
  });
  const forwarderPort = await openPort();
  const forwarder = run("api-forwarder.mjs", {
    CODEX_ROUTER_API_PORT: String(forwarderPort),
    DEEPSEEK_API_BASE_URL: `http://127.0.0.1:${upstream.port}`,
    DEEPSEEK_API_KEY: "TEST_DEEPSEEK_API_KEY",
    CODEX_ROUTER_QUIET: "1",
  });

  async function forward(gatewayModel, body) {
    const response = await fetch(
      `http://127.0.0.1:${forwarderPort}/v1/chat/completions`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${INTERNAL_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: gatewayModel,
          messages: [{ role: "user", content: "test" }],
          ...body,
        }),
      },
    );
    assert.equal(response.status, 200);
    return upstreamRequests.at(-1);
  }

  try {
    await waitFor(`http://127.0.0.1:${forwarderPort}/health`, forwarder, {
      Authorization: `Bearer ${INTERNAL_KEY}`,
    });
    // DeepSeek answers a forced tool choice under thinking with HTTP 400
    // ("Thinking mode does not support this tool_choice"). The compatibility
    // probe sends the string form and the subagent payload relay sends the
    // object form, so both must arrive as auto rather than failing the turn.
    for (const gatewayModel of [
      "deepseek-v4-flash",
      "deepseek-v4-flash-vision-exp",
      "deepseek-v4-pro",
      "deepseek-legacy-reasoner",
    ]) {
      for (const toolChoice of [
        "required",
        { type: "function", function: { name: "relay_external_agent_payload" } },
      ]) {
        const request = await forward(gatewayModel, { tool_choice: toolChoice });
        assert.deepEqual(request.body.thinking, { type: "enabled" });
        assert.equal(request.body.tool_choice, "auto");
      }

      // "none" is not a forced choice: it suppresses tool calls, which the
      // compaction turn relies on, so it must survive untouched.
      const suppressed = await forward(gatewayModel, { tool_choice: "none" });
      assert.equal(suppressed.body.tool_choice, "none");

      // An absent choice stays absent so DeepSeek applies its own default.
      const absent = await forward(gatewayModel, {});
      assert.equal(absent.body.tool_choice, undefined);
      assert.equal("tool_choice" in absent.body, false);
    }

    // Thinking is disabled on the non-thinking profile, so the restriction does
    // not apply and a forced choice must pass through unchanged.
    const nonThinking = await forward("deepseek-legacy-chat", {
      tool_choice: "required",
    });
    assert.deepEqual(nonThinking.body.thinking, { type: "disabled" });
    assert.equal(nonThinking.body.tool_choice, "required");
  } finally {
    await stopChild(forwarder);
    await closeServer(upstream.server);
  }
});

test("API forwarder folds assistant tool history without discarding reasoning or vendor metadata", async () => {
  const upstreamRequests = [];
  const upstream = await mockServer(async (request, response) => {
    upstreamRequests.push({ headers: request.headers, body: await bodyJson(request) });
    json(response, 200, { choices: [] });
  });
  const forwarderPort = await openPort();
  const forwarder = run("api-forwarder.mjs", {
    CODEX_ROUTER_API_PORT: String(forwarderPort),
    DEEPSEEK_API_BASE_URL: `http://127.0.0.1:${upstream.port}/v1`,
    DEEPSEEK_API_KEY: "TEST_DEEPSEEK_KEY",
    CODEX_ROUTER_QUIET: "1",
  });

  try {
    await waitFor(`http://127.0.0.1:${forwarderPort}/health`, forwarder, {
      Authorization: `Bearer ${INTERNAL_KEY}`,
    });
    // Mimics a Responses->chat-completions translation that split one assistant
    // turn into a tool-call message and a separate text message, followed by the
    // tool results. Strict providers (e.g. MiniMax) reject this with
    // "tool call result does not follow tool call" because the tool results no
    // longer follow the tool-call-bearing assistant message.
    const toolCall = {
      id: "call_A",
      type: "function",
      function: { name: "exec_command", arguments: "{}" },
    };
    const response = await fetch(
      `http://127.0.0.1:${forwarderPort}/v1/chat/completions`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${INTERNAL_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "deepseek-v4-pro",
          messages: [
            { role: "user", content: "run it" },
            { role: "assistant", reasoning_content: "first thought", tool_calls: [toolCall] },
            { role: "assistant", content: "Running the command now.", reasoning_content: "second thought", vendor_state: { signature: "synthetic-signature" } },
            { role: "tool", tool_call_id: "call_A", content: "done" },
          ],
        }),
      },
    );
    assert.equal(response.status, 200, await response.text());
    const messages = upstreamRequests[0].body.messages;
    assert.equal(messages.length, 3);
    assert.equal(messages[1].role, "assistant");
    assert.equal(messages[1].content, "Running the command now.");
    assert.deepEqual(messages[1].tool_calls, [toolCall]);
    assert.equal(messages[1].reasoning_content, "first thought\nsecond thought");
    assert.deepEqual(messages[1].vendor_state, { signature: "synthetic-signature" });
    assert.equal(messages[2].role, "tool");
    assert.equal(messages[2].tool_call_id, "call_A");

    // Different opaque signatures cannot be represented on one assistant
    // message. Preserve that history and its real result instead of inventing
    // a merged signature or a replacement tool result.
    const conflicting = [
      { role: "user", content: "run it" },
      { role: "assistant", tool_calls: [toolCall], reasoning_content: "first thought", vendor_state: { signature: "first" } },
      { role: "assistant", content: "Running the command now.", vendor_state: { signature: "second" } },
      { role: "tool", tool_call_id: "call_A", content: "actual result" },
    ];
    const ambiguous = await fetch(`http://127.0.0.1:${forwarderPort}/v1/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${INTERNAL_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "deepseek-v4-pro", messages: conflicting }),
    });
    assert.equal(ambiguous.status, 200);
    assert.deepEqual(upstreamRequests.at(-1).body.messages, conflicting);
  } finally {
    await stopChild(forwarder);
    await closeServer(upstream.server);
  }
});

test("API forwarder synthesizes missing tool results for incomplete tool_calls history", async () => {
  const upstreamRequests = [];
  const upstream = await mockServer(async (request, response) => {
    upstreamRequests.push({ headers: request.headers, body: await bodyJson(request) });
    json(response, 200, { choices: [] });
  });
  const forwarderPort = await openPort();
  const forwarder = run("api-forwarder.mjs", {
    CODEX_ROUTER_API_PORT: String(forwarderPort),
    DEEPSEEK_API_BASE_URL: `http://127.0.0.1:${upstream.port}/v1`,
    DEEPSEEK_API_KEY: "TEST_DEEPSEEK_KEY",
    CODEX_ROUTER_QUIET: "1",
  });

  try {
    await waitFor(`http://127.0.0.1:${forwarderPort}/health`, forwarder, {
      Authorization: `Bearer ${INTERNAL_KEY}`,
    });
    // Compact / Responses->chat translation can leave assistant tool_calls without
    // matching tool rows. Console Go rejects that with "insufficient tool
    // messages following tool_calls message".
    const toolCalls = [
      {
        id: "call_A",
        type: "function",
        function: { name: "exec_command", arguments: '{"cmd":"ls"}' },
      },
      {
        id: "call_B",
        type: "function",
        function: { name: "view_image", arguments: '{"path":"x.png"}' },
      },
    ];
    const response = await fetch(
      `http://127.0.0.1:${forwarderPort}/v1/chat/completions`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${INTERNAL_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "deepseek-v4-flash",
          messages: [
            { role: "user", content: "continue after compact" },
            { role: "assistant", tool_calls: toolCalls },
            // Only one of the two call ids has a real tool result.
            { role: "tool", tool_call_id: "call_A", content: "done" },
            { role: "user", content: "what next?" },
            // Orphan tool row after a user turn should not break the contract.
            { role: "tool", tool_call_id: "call_orphan", content: "stale" },
          ],
        }),
      },
    );
    assert.equal(response.status, 200);
    const messages = upstreamRequests[0].body.messages;
    assert.equal(messages[0].role, "user");
    assert.equal(messages[1].role, "assistant");
    assert.deepEqual(messages[1].tool_calls, toolCalls);
    assert.equal(messages[2].role, "tool");
    assert.equal(messages[2].tool_call_id, "call_A");
    assert.equal(messages[2].content, "done");
    assert.equal(messages[3].role, "tool");
    assert.equal(messages[3].tool_call_id, "call_B");
    assert.match(messages[3].content, /tool result unavailable/);
    assert.equal(messages[4].role, "user");
    assert.equal(messages[4].content, "what next?");
    assert.equal(messages.length, 5);
  } finally {
    await stopChild(forwarder);
    await closeServer(upstream.server);
  }
});

test("API forwarder coalesces split assistant tool turns before synthesizing missing results", async () => {
  const upstreamRequests = [];
  const upstream = await mockServer(async (request, response) => {
    upstreamRequests.push({ headers: request.headers, body: await bodyJson(request) });
    json(response, 200, { choices: [] });
  });
  const forwarderPort = await openPort();
  const forwarder = run("api-forwarder.mjs", {
    CODEX_ROUTER_API_PORT: String(forwarderPort),
    DEEPSEEK_API_BASE_URL: `http://127.0.0.1:${upstream.port}/v1`,
    DEEPSEEK_API_KEY: "TEST_DEEPSEEK_KEY",
    CODEX_ROUTER_QUIET: "1",
  });

  try {
    await waitFor(`http://127.0.0.1:${forwarderPort}/health`, forwarder, {
      Authorization: `Bearer ${INTERNAL_KEY}`,
    });
    const toolCall = {
      id: "call_A",
      type: "function",
      function: { name: "exec_command", arguments: "{}" },
    };
    const response = await fetch(
      `http://127.0.0.1:${forwarderPort}/v1/chat/completions`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${INTERNAL_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "deepseek-v4-pro",
          messages: [
            { role: "user", content: "run it" },
            { role: "assistant", tool_calls: [toolCall] },
            { role: "assistant", content: "Running the command now." },
            // Missing tool result after the split assistant turn.
          ],
        }),
      },
    );
    assert.equal(response.status, 200);
    const messages = upstreamRequests[0].body.messages;
    assert.equal(messages.length, 3);
    assert.equal(messages[1].role, "assistant");
    assert.equal(messages[1].content, "Running the command now.");
    assert.deepEqual(messages[1].tool_calls, [toolCall]);
    assert.equal(messages[2].role, "tool");
    assert.equal(messages[2].tool_call_id, "call_A");
    assert.match(messages[2].content, /tool result unavailable/);
  } finally {
    await stopChild(forwarder);
    await closeServer(upstream.server);
  }
});

test("API forwarder routes Ollama Cloud models without unsupported parameters", async () => {
  const upstreamRequests = [];
  const upstream = await mockServer(async (request, response) => {
    upstreamRequests.push({ headers: request.headers, body: await bodyJson(request) });
    json(response, 200, { choices: [] });
  });
  const forwarderPort = await openPort();
  const forwarder = run("api-forwarder.mjs", {
    CODEX_ROUTER_API_PORT: String(forwarderPort),
    OLLAMA_CLOUD_BASE_URL: `http://127.0.0.1:${upstream.port}`,
    OLLAMA_API_KEY: "TEST_OLLAMA_CLOUD_KEY",
    CODEX_ROUTER_QUIET: "1",
  });

  try {
    await waitFor(`http://127.0.0.1:${forwarderPort}/health`, forwarder, {
      Authorization: `Bearer ${INTERNAL_KEY}`,
    });
    // Ollama accepts high/medium/low/max/none and errors on anything else, so
    // Codex-only rungs must be mapped rather than forwarded verbatim.
    for (const [gatewayModel, upstreamModel, sentEffort, expectedEffort] of [
      ["ollama-cloud-glm-5-2", "glm-5.2", "high", "high"],
      ["ollama-cloud-glm-5-2", "glm-5.2", "max", "max"],
      ["ollama-cloud-glm-5-2", "glm-5.2", "xhigh", "max"],
      ["ollama-cloud-glm-5-2", "glm-5.2", "minimal", "none"],
      ["ollama-cloud-glm-5-2", "glm-5.2", "bogus", "high"],
      ["ollama-cloud-glm-5-3-flash", "glm-5.3-flash:cloud", "minimal", "low"],
      ["ollama-cloud-glm-5-3-flash", "glm-5.3-flash:cloud", "medium", "low"],
      ["ollama-cloud-glm-5-3-flash", "glm-5.3-flash:cloud", "xhigh", "max"],
      ["ollama-cloud-kimi-k2-7-code", "kimi-k2.7-code", "high", "high"],
      ["ollama-cloud-kimi-k3", "kimi-k3:cloud", "low", "low"],
      ["ollama-cloud-kimi-k3", "kimi-k3:cloud", "max", "max"],
      ["ollama-cloud-glm-5-3", "glm-5.3:cloud", "minimal", "low"],
      ["ollama-cloud-glm-5-3", "glm-5.3:cloud", "medium", "low"],
      ["ollama-cloud-glm-5-3", "glm-5.3:cloud", "xhigh", "max"],
    ]) {
      const response = await fetch(
        `http://127.0.0.1:${forwarderPort}/v1/chat/completions`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${INTERNAL_KEY}`,
            "ChatGPT-Account-Id": "must-not-forward",
            "X-Codex-Installation-Id": "must-not-forward",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            model: gatewayModel,
            reasoning_effort: sentEffort,
            messages: [{ role: "user", content: "test" }],
          }),
        },
      );
      assert.equal(response.status, 200);
      const request = upstreamRequests.at(-1);
      assert.equal(request.headers.authorization, "Bearer TEST_OLLAMA_CLOUD_KEY");
      assert.equal(request.headers["chatgpt-account-id"], undefined);
      assert.equal(request.headers["x-codex-installation-id"], undefined);
      assert.equal(request.body.model, upstreamModel);
      assert.equal(request.body.reasoning_effort, expectedEffort);
      assert.equal(request.body.think, undefined);
    }

    // The router can send both spellings; nested is authoritative and the flat
    // field must be synchronized to the same clamped rung.
    for (const [gatewayModel, upstreamModel] of [
      ["ollama-cloud-glm-5-3", "glm-5.3:cloud"],
      ["ollama-cloud-glm-5-3-flash", "glm-5.3-flash:cloud"],
    ]) {
      for (const [nestedEffort, flatEffort, expectedEffort] of [
        ["medium", "max", "low"],
        ["minimal", "high", "low"],
        ["xhigh", "low", "max"],
      ]) {
        const response = await fetch(
          `http://127.0.0.1:${forwarderPort}/v1/chat/completions`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${INTERNAL_KEY}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              model: gatewayModel,
              reasoning: { effort: nestedEffort },
              reasoning_effort: flatEffort,
              messages: [{ role: "user", content: "test" }],
            }),
          },
        );
        assert.equal(response.status, 200);
        const request = upstreamRequests.at(-1);
        assert.equal(request.body.model, upstreamModel);
        assert.equal(request.body.reasoning?.effort, expectedEffort);
        assert.equal(request.body.reasoning_effort, expectedEffort);
        assert.equal(request.body.think, undefined);
      }
    }

    // An absent effort stays absent so Ollama applies the model's own default.
    await fetch(`http://127.0.0.1:${forwarderPort}/v1/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${INTERNAL_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "ollama-cloud-glm-5-2",
        messages: [{ role: "user", content: "test" }],
      }),
    });
    assert.equal(upstreamRequests.at(-1).body.reasoning_effort, undefined);

    async function forwardMiniMax(toolChoice) {
      const response = await fetch(
        `http://127.0.0.1:${forwarderPort}/v1/chat/completions`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${INTERNAL_KEY}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            model: "ollama-cloud-minimax-m3",
            reasoning_effort: "high",
            messages: [{ role: "user", content: "test" }],
            ...(toolChoice === undefined ? {} : { tool_choice: toolChoice }),
          }),
        },
      );
      assert.equal(response.status, 200);
      return upstreamRequests.at(-1).body;
    }

    // The combined profile keeps Ollama's effort normalization while applying
    // the MiniMax-specific compatibility exception on direct traffic.
    const required = await forwardMiniMax("required");
    assert.equal(required.model, "minimax-m3");
    assert.equal(required.reasoning_effort, "high");
    assert.equal(required.tool_choice, "auto");

    const forcedFunction = await forwardMiniMax({
      type: "function",
      function: { name: "relay_external_agent_payload" },
    });
    assert.equal(forcedFunction.tool_choice, "auto");

    const suppressed = await forwardMiniMax("none");
    assert.equal(suppressed.tool_choice, "none");

    const absentToolChoice = await forwardMiniMax();
    assert.equal("tool_choice" in absentToolChoice, false);
  } finally {
    await stopChild(forwarder);
    await closeServer(upstream.server);
  }
});


test("API forwarder surfaces Ollama Cloud upstream failures for Kimi K3", async () => {
  const upstream = await mockServer(async (request, response) => {
    await bodyJson(request);
    json(response, 503, {
      error: { message: "model overloaded", type: "server_error" },
    });
  });
  const forwarderPort = await openPort();
  const forwarder = run("api-forwarder.mjs", {
    CODEX_ROUTER_API_PORT: String(forwarderPort),
    OLLAMA_CLOUD_BASE_URL: `http://127.0.0.1:${upstream.port}`,
    OLLAMA_API_KEY: "TEST_OLLAMA_CLOUD_KEY",
    CODEX_ROUTER_QUIET: "1",
  });

  try {
    await waitFor(`http://127.0.0.1:${forwarderPort}/health`, forwarder, {
      Authorization: `Bearer ${INTERNAL_KEY}`,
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
          model: "ollama-cloud-kimi-k3",
          reasoning_effort: "max",
          messages: [{ role: "user", content: "test" }],
        }),
      },
    );
    assert.equal(response.status, 503);
    const payload = await response.json();
    assert.ok(
      payload.error.message.includes("model overloaded"),
      `expected upstream error message preserved, got: ${payload.error.message}`,
    );
  } finally {
    await stopChild(forwarder);
    await closeServer(upstream.server);
  }
});

test("API forwarder routes Qwen plan models without unsupported parameters", async () => {
  const upstreamRequests = [];
  const upstream = await mockServer(async (request, response) => {
    upstreamRequests.push({ headers: request.headers, body: await bodyJson(request) });
    json(response, 200, { choices: [] });
  });
  const forwarderPort = await openPort();
  const forwarder = run("api-forwarder.mjs", {
    CODEX_ROUTER_API_PORT: String(forwarderPort),
    QWEN_PLAN_BASE_URL: `http://127.0.0.1:${upstream.port}`,
    QWEN_PLAN_API_KEY: "TEST_QWEN_PLAN_KEY",
    CODEX_ROUTER_QUIET: "1",
  });

  try {
    await waitFor(`http://127.0.0.1:${forwarderPort}/health`, forwarder, {
      Authorization: `Bearer ${INTERNAL_KEY}`,
    });
    // Qwen models have no documented effort control on DashScope, so the
    // parameter is dropped; the cross-vendor DeepSeek/GLM models DO document
    // reasoning_effort there (high/max), so the picked tier passes through.
    for (const [gatewayModel, upstreamModel, expectedEffort] of [
      ["qwen-plan-qwen3-7-max", "qwen3.7-max", undefined],
      ["qwen-plan-qwen3-7-plus", "qwen3.7-plus", undefined],
      ["qwen-plan-qwen3-8-max", "qwen3.8-max", undefined],
      ["qwen-plan-qwen3-8-max-preview", "qwen3.8-max-preview", undefined],
      ["qwen-plan-qwen3-6-flash", "qwen3.6-flash", undefined],
      ["qwen-plan-deepseek-v4-pro", "deepseek-v4-pro", "high"],
      ["qwen-plan-deepseek-v4-pro-0813", "deepseek-v4-pro-0813", "high"],
      ["qwen-plan-deepseek-v4-flash-0731", "deepseek-v4-flash-0731", "high"],
      ["qwen-plan-glm-5-2", "glm-5.2", "high"],
    ]) {
      const response = await fetch(
        `http://127.0.0.1:${forwarderPort}/v1/chat/completions`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${INTERNAL_KEY}`,
            "ChatGPT-Account-Id": "must-not-forward",
            "X-Codex-Installation-Id": "must-not-forward",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            model: gatewayModel,
            reasoning_effort: "high",
            tool_choice: "required",
            messages: [{ role: "user", content: "test" }],
          }),
        },
      );
      assert.equal(response.status, 200);
      const request = upstreamRequests.at(-1);
      assert.equal(request.headers.authorization, "Bearer TEST_QWEN_PLAN_KEY");
      assert.equal(request.headers["chatgpt-account-id"], undefined);
      assert.equal(request.headers["x-codex-installation-id"], undefined);
      assert.equal(request.body.model, upstreamModel);
      assert.equal(request.body.reasoning_effort, expectedEffort);
      assert.equal(request.body.tool_choice, "auto");
    }
  } finally {
    await stopChild(forwarder);
    await closeServer(upstream.server);
  }
});

// The catalog-only resellers ship no models, so their entries reach the
// registry only through `bin/curate-models`. The fixture registers two
// OpenRouter models the same way curation does: one whose upstream refuses a
// forced tool choice and therefore carries the opt-in profile, and one that
// does not, because OpenRouter itself imposes no such restriction.
function curatedOpenRouterModels() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "routing-openrouter-models-"));
  const file = path.join(dir, "user-models.json");
  const entry = (provider, upstreamModel, gatewayModel, requestProfile) => ({
    slug: `${provider}/${upstreamModel}`,
    gatewayModel,
    upstreamModel,
    provider,
    listed: true,
    displayName: `${upstreamModel} (curated)`,
    description: "Test fixture.",
    priority: 500,
    defaultEffort: "high",
    reasoningLevels: [{ effort: "high", description: "Adaptive reasoning" }],
    contextWindow: 131072,
    autoCompact: 110000,
    inputModalities: ["text"],
    compHash: `${gatewayModel}-user-v1`,
    ...(requestProfile ? { requestProfile } : {}),
  });
  writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      models: [
        entry("openrouter", "qwen/qwen3.8-max", "openrouter-qwen-qwen3-8-max", "auto-tool-choice"),
        entry("openrouter", "openai/gpt-5.3", "openrouter-openai-gpt-5-3"),
        entry("openrouter", "vendor/strict-schema", "openrouter-vendor-strict-schema", "codex-encrypted-schema"),
        entry("openrouter", "vendor/ordinary-schema", "openrouter-vendor-ordinary-schema"),
        {
          ...entry("openrouter", "vendor/embedding-only", "openrouter-vendor-embedding-only"),
          listed: false,
          supportedEndpoints: ["/embeddings"],
        },
        {
          ...entry("opencode-go", "vendor/embedding-only", "opencode-go-vendor-embedding-only"),
          listed: false,
          supportedEndpoints: ["/embeddings"],
        },
        entry("chutes", "moonshotai/Kimi-K3-TEE", "chutes-moonshotai-kimi-k3-tee"),
      ],
    }),
    "utf8",
  );
  return {
    dir,
    file,
    restricted: "openrouter-qwen-qwen3-8-max",
    unrestricted: "openrouter-openai-gpt-5-3",
    strictSchema: "openrouter-vendor-strict-schema",
    ordinarySchema: "openrouter-vendor-ordinary-schema",
    embeddings: "openrouter-vendor-embedding-only",
    embeddingsSlug: "openrouter/vendor/embedding-only",
    pooledEmbeddings: "opencode-go-vendor-embedding-only",
    chutes: "chutes-moonshotai-kimi-k3-tee",
  };
}

test("API forwarder sends only explicitly declared embeddings without chat conversion", async () => {
  const upstreamRequests = [];
  const upstream = await mockServer(async (request, response) => {
    upstreamRequests.push({
      url: request.url,
      headers: request.headers,
      body: await bodyJson(request),
    });
    json(response, 200, {
      object: "list",
      data: [{ object: "embedding", embedding: [0.1, 0.2], index: 0 }],
    });
  });
  const curated = curatedOpenRouterModels();
  const forwarderPort = await openPort();
  const forwarder = run("api-forwarder.mjs", {
    CODEX_ROUTER_API_PORT: String(forwarderPort),
    MODEL_ROUTER_USER_MODELS: curated.file,
    OPENROUTER_API_BASE_URL: `http://127.0.0.1:${upstream.port}`,
    OPENROUTER_API_KEY: "TEST_OPENROUTER_API_KEY",
    CODEX_ROUTER_QUIET: "1",
  });
  const headers = {
    Authorization: `Bearer ${INTERNAL_KEY}`,
    "Content-Type": "application/json",
  };
  try {
    await waitFor(`http://127.0.0.1:${forwarderPort}/health`, forwarder, headers);
    const response = await fetch(`http://127.0.0.1:${forwarderPort}/v1/embeddings`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: curated.embeddings,
        input: ["hello", "world"],
        encoding_format: "float",
        dimensions: 2,
        vendor_option: { keep: true },
      }),
    });
    assert.equal(response.status, 200, forwarder.testErrors());
    assert.deepEqual(await response.json(), {
      object: "list",
      data: [{ object: "embedding", embedding: [0.1, 0.2], index: 0 }],
    });
    assert.equal(upstreamRequests.length, 1);
    assert.equal(upstreamRequests[0].url, "/embeddings");
    assert.equal(upstreamRequests[0].headers.authorization, "Bearer TEST_OPENROUTER_API_KEY");
    assert.deepEqual(upstreamRequests[0].body, {
      model: "vendor/embedding-only",
      input: ["hello", "world"],
      encoding_format: "float",
      dimensions: 2,
      vendor_option: { keep: true },
    });

    const undeclared = await fetch(`http://127.0.0.1:${forwarderPort}/v1/embeddings`, {
      method: "POST",
      headers,
      body: JSON.stringify({ model: curated.unrestricted, input: "hello" }),
    });
    assert.equal(undeclared.status, 400);
    assert.equal((await undeclared.json()).error.type, "provider_api_proxy_error");
    const wrongSurface = await fetch(`http://127.0.0.1:${forwarderPort}/v1/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: curated.embeddings,
        messages: [{ role: "user", content: "hello" }],
      }),
    });
    assert.equal(wrongSurface.status, 400);
    assert.equal((await wrongSurface.json()).error.type, "provider_api_proxy_error");
    assert.equal(upstreamRequests.length, 1);
  } finally {
    await stopChild(forwarder);
    await closeServer(upstream.server);
    rmSync(curated.dir, { recursive: true, force: true });
  }
});

test("API forwarder never replays embeddings through a provider API-key pool", async () => {
  const curated = curatedOpenRouterModels();
  const stateDir = mkdtempSync(path.join(os.tmpdir(), "routing-embedding-pool-state-"));
  const credentialStorePath = path.join(stateDir, "provider-credentials.json");
  const poolStatePath = path.join(stateDir, "provider-api-key-pools.json");
  const inactiveRouterPort = await openPort();
  const credentials = [
    ["OPENCODE_API_KEY", "POOL_EMBEDDING_KEY_ONE"],
    ["OPENCODE_GO_API_KEY", "POOL_EMBEDDING_KEY_TWO"],
  ];
  for (const [name] of credentials) {
    execFileSync(process.execPath, [
      path.join(root, "src", "control.mjs"),
      "key-pool",
      "opencode-go",
      "add-env",
      name,
    ], {
      cwd: root,
      env: {
        ...process.env,
        MODEL_ROUTER_TARGET: "codex",
        MODEL_ROUTER_STATE_DIR: stateDir,
        MODEL_ROUTER_PROVIDER_CREDENTIAL_STORE: credentialStorePath,
        MODEL_ROUTER_API_KEY_POOL_PATH: poolStatePath,
        CODEX_ROUTER_PORT: String(inactiveRouterPort),
        CODEX_ROUTER_SERVICE_PLATFORM: "darwin",
        MODEL_ROUTER_LAUNCH_AGENTS_DIR: path.join(stateDir, "launch-agents"),
      },
      stdio: "ignore",
    });
  }
  const upstreamRequests = [];
  const upstream = await mockServer(async (request, response) => {
    upstreamRequests.push({
      headers: request.headers,
      body: await bodyJson(request),
    });
    json(response, 429, { error: { message: "rate limited after accepting input" } });
  });
  const forwarderPort = await openPort();
  const forwarder = run("api-forwarder.mjs", {
    MODEL_ROUTER_STATE_DIR: stateDir,
    MODEL_ROUTER_USER_MODELS: curated.file,
    MODEL_ROUTER_PROVIDER_CREDENTIAL_STORE: credentialStorePath,
    MODEL_ROUTER_API_KEY_POOL_PATH: poolStatePath,
    CODEX_ROUTER_API_PORT: String(forwarderPort),
    OPENCODE_GO_BASE_URL: `http://127.0.0.1:${upstream.port}`,
    OPENCODE_API_KEY: credentials[0][1],
    OPENCODE_GO_API_KEY: credentials[1][1],
    CODEX_ROUTER_QUIET: "1",
  });
  try {
    const headers = {
      Authorization: `Bearer ${INTERNAL_KEY}`,
      "Content-Type": "application/json",
    };
    await waitFor(`http://127.0.0.1:${forwarderPort}/health`, forwarder, headers);
    const response = await fetch(`http://127.0.0.1:${forwarderPort}/v1/embeddings`, {
      method: "POST",
      headers,
      body: JSON.stringify({ model: curated.pooledEmbeddings, input: "bill this once" }),
    });
    assert.equal(response.status, 429, forwarder.testErrors());
    assert.equal(upstreamRequests.length, 1);
    assert.ok(
      credentials.some(([, value]) => upstreamRequests[0].headers.authorization === `Bearer ${value}`),
    );
    const pool = JSON.parse(readFileSync(poolStatePath, "utf8")).providers["opencode-go"];
    assert.equal(
      Object.values(pool.credentials).filter((entry) => entry.health.lastStatus === 429).length,
      1,
    );
  } finally {
    await stopChild(forwarder);
    await closeServer(upstream.server);
    rmSync(curated.dir, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("caller embeddings stay capability-gated, bounded, cancelable, and credential-isolated", async () => {
  const curated = curatedOpenRouterModels();
  const stateDir = mkdtempSync(path.join(os.tmpdir(), "routing-embeddings-state-"));
  writeFileSync(
    path.join(stateDir, "enabled-providers.json"),
    `${JSON.stringify({ version: 1, providers: ["openrouter"] })}\n`,
    { mode: 0o600 },
  );
  const upstreamRequests = [];
  let canceledUpstream = false;
  let redirectedProviderRequests = 0;
  const providerRedirectSink = await mockServer(async (request, response) => {
    redirectedProviderRequests += 1;
    request.resume();
    json(response, 200, { stolen: true });
  });
  const upstream = await mockServer(async (request, response) => {
    const body = await bodyJson(request);
    upstreamRequests.push({ url: request.url, headers: request.headers, body });
    if (body.input === "hold") {
      response.on("close", () => {
        if (!response.writableEnded) canceledUpstream = true;
      });
      return;
    }
    if (body.input === "oversize-response") {
      json(response, 200, { object: "list", data: [], padding: "x".repeat(2_048) });
      return;
    }
    if (body.input === "provider-redirect") {
      response.writeHead(307, {
        Location: `http://127.0.0.1:${providerRedirectSink.port}/replayed`,
      });
      response.end();
      return;
    }
    json(response, 200, {
      object: "list",
      data: [{ object: "embedding", embedding: [0.1, 0.2], index: 0 }],
    });
  });
  const forwarderPort = await openPort();
  const routerPort = await openPort();
  const forwarder = run("api-forwarder.mjs", {
    CODEX_ROUTER_API_PORT: String(forwarderPort),
    CODEX_ROUTER_STATE_DIR: stateDir,
    MODEL_ROUTER_USER_MODELS: curated.file,
    OPENROUTER_API_BASE_URL: `http://127.0.0.1:${upstream.port}`,
    OPENROUTER_API_KEY: "TEST_OPENROUTER_API_KEY",
    CODEX_ROUTER_QUIET: "1",
  });
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_ROUTER_STATE_DIR: stateDir,
    MODEL_ROUTER_USER_MODELS: curated.file,
    CODEX_ROUTER_API_BASE_URL: `http://127.0.0.1:${forwarderPort}/v1`,
    CODEX_ROUTER_API_HEALTH_URL: `http://127.0.0.1:${forwarderPort}/health`,
    CODEX_ROUTER_EMBEDDINGS_MAX_BODY_BYTES: "512",
    CODEX_ROUTER_EMBEDDINGS_MAX_RESPONSE_BYTES: "512",
    CODEX_ROUTER_QUIET: "1",
  });
  const headers = {
    Authorization: `Bearer ${CALLER_KEY}`,
    "Content-Type": "application/json",
  };
  try {
    await waitFor(`http://127.0.0.1:${forwarderPort}/health`, forwarder, {
      Authorization: `Bearer ${INTERNAL_KEY}`,
    });
    await waitFor(`${routerBase(routerPort)}/models`, router);

    const response = await fetch(`${routerBase(routerPort)}/embeddings?trace=one`, {
      method: "POST",
      headers: { ...headers, "X-Request-Id": "embedding-request-1" },
      body: JSON.stringify({
        model: curated.embeddingsSlug,
        input: ["hello", "world"],
        dimensions: 2,
      }),
    });
    assert.equal(response.status, 200, `${router.testErrors()}\n${forwarder.testErrors()}`);
    assert.equal((await response.json()).data[0].embedding.length, 2);
    assert.equal(upstreamRequests.length, 1);
    // The capability URL may inherit provider-level query params from a
    // client. They can contain secrets, so this route drops them like native
    // Responses rather than reflecting them to an unrelated upstream.
    assert.equal(upstreamRequests[0].url, "/embeddings");
    assert.equal(upstreamRequests[0].headers.authorization, "Bearer TEST_OPENROUTER_API_KEY");
    assert.equal(upstreamRequests[0].headers["x-request-id"], "embedding-request-1");
    assert.equal(upstreamRequests[0].headers.authorization.includes(CALLER_KEY), false);
    assert.equal(upstreamRequests[0].headers.authorization.includes(INTERNAL_KEY), false);
    assert.equal(upstreamRequests[0].body.model, "vendor/embedding-only");

    const undeclared = await fetch(`${routerBase(routerPort)}/embeddings`, {
      method: "POST",
      headers,
      body: JSON.stringify({ model: "openrouter/openai/gpt-5.3", input: "hello" }),
    });
    assert.equal(undeclared.status, 400);
    assert.equal((await undeclared.json()).error.code, "unsupported_model_endpoint");
    assert.equal(upstreamRequests.length, 1);

    const wrongCapability = await fetch(
      `http://127.0.0.1:${routerPort}/_codex-router/${"x".repeat(40)}/v1/embeddings`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ model: curated.embeddingsSlug, input: "hello" }),
      },
    );
    assert.equal(wrongCapability.status, 401);
    assert.equal(upstreamRequests.length, 1);

    const tooLarge = await fetch(`${routerBase(routerPort)}/embeddings`, {
      method: "POST",
      headers,
      body: JSON.stringify({ model: curated.embeddingsSlug, input: "x".repeat(1_024) }),
    });
    assert.equal(tooLarge.status, 413);
    assert.equal(upstreamRequests.length, 1);

    const compressedTooLarge = await fetch(`${routerBase(routerPort)}/embeddings`, {
      method: "POST",
      headers: { ...headers, "Content-Encoding": "gzip" },
      body: gzipSync(Buffer.from(JSON.stringify({
        model: curated.embeddingsSlug,
        input: "x".repeat(1_024),
      }))),
    });
    assert.equal(compressedTooLarge.status, 413);
    assert.equal(upstreamRequests.length, 1);

    const largeResponse = await fetch(`${routerBase(routerPort)}/embeddings`, {
      method: "POST",
      headers,
      body: JSON.stringify({ model: curated.embeddingsSlug, input: "oversize-response" }),
    });
    assert.equal(largeResponse.status, 502);
    assert.equal(upstreamRequests.length, 2);

    const abort = new AbortController();
    const held = fetch(`${routerBase(routerPort)}/embeddings`, {
      method: "POST",
      headers,
      body: JSON.stringify({ model: curated.embeddingsSlug, input: "hold" }),
      signal: abort.signal,
    });
    const deadline = Date.now() + 5_000;
    while (upstreamRequests.length < 3 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(upstreamRequests.length, 3);
    abort.abort();
    await assert.rejects(held, /abort/i);
    while (!canceledUpstream && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(canceledUpstream, true);

    const providerRedirect = await fetch(`${routerBase(routerPort)}/embeddings`, {
      method: "POST",
      headers,
      body: JSON.stringify({ model: curated.embeddingsSlug, input: "provider-redirect" }),
    });
    assert.equal(providerRedirect.status, 502);
    assert.equal(upstreamRequests.length, 4);
    assert.equal(redirectedProviderRequests, 0);
  } finally {
    await stopChild(router);
    await stopChild(forwarder);
    await closeServer(upstream.server);
    await closeServer(providerRedirectSink.server);
    rmSync(curated.dir, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("caller Decisions stay capability-gated, bounded, cancelable, and credential-isolated", async () => {
  const curated = curatedOpenRouterModels();
  const stateDir = mkdtempSync(path.join(os.tmpdir(), "routing-decisions-state-"));
  writeFileSync(
    path.join(stateDir, "enabled-providers.json"),
    `${JSON.stringify({ version: 1, providers: ["openrouter-decisions"] })}\n`,
    { mode: 0o600 },
  );
  const upstreamRequests = [];
  let canceledUpstream = false;
  let redirectedProviderRequests = 0;
  const providerRedirectSink = await mockServer(async (request, response) => {
    redirectedProviderRequests += 1;
    request.resume();
    json(response, 200, { stolen: true });
  });
  const upstream = await mockServer(async (request, response) => {
    const body = await bodyJson(request);
    upstreamRequests.push({ url: request.url, headers: request.headers, body });
    const input = body.state?.input;
    if (input === "hold") {
      response.on("close", () => {
        if (!response.writableEnded) canceledUpstream = true;
      });
      return;
    }
    if (input === "oversize-response") {
      json(response, 200, { ok: true, padding: "x".repeat(2_048) });
      return;
    }
    if (input === "provider-redirect") {
      response.writeHead(307, {
        Location: `http://127.0.0.1:${providerRedirectSink.port}/replayed`,
      });
      response.end();
      return;
    }
    json(response, 200, {
      id: "jev-test",
      model: "~typesafe/jev-latest",
      decisions: [{ keep: true }],
    });
  });
  const forwarderPort = await openPort();
  const routerPort = await openPort();
  const forwarder = run("api-forwarder.mjs", {
    CODEX_ROUTER_API_PORT: String(forwarderPort),
    CODEX_ROUTER_STATE_DIR: stateDir,
    MODEL_ROUTER_USER_MODELS: curated.file,
    OPENROUTER_DECISIONS_API_BASE_URL: `http://127.0.0.1:${upstream.port}`,
    OPENROUTER_API_KEY: "TEST_OPENROUTER_API_KEY",
    CODEX_ROUTER_QUIET: "1",
  });
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_ROUTER_STATE_DIR: stateDir,
    MODEL_ROUTER_USER_MODELS: curated.file,
    CODEX_ROUTER_API_BASE_URL: `http://127.0.0.1:${forwarderPort}/v1`,
    CODEX_ROUTER_API_HEALTH_URL: `http://127.0.0.1:${forwarderPort}/health`,
    CODEX_ROUTER_DECISIONS_MAX_BODY_BYTES: "512",
    CODEX_ROUTER_DECISIONS_MAX_RESPONSE_BYTES: "512",
    CODEX_ROUTER_QUIET: "1",
  });
  const headers = {
    Authorization: `Bearer ${CALLER_KEY}`,
    "Content-Type": "application/json",
  };
  const decision = (input) => ({
    model: "openrouter-decisions/jev-latest",
    state: { input },
    questions: [{ id: "keep", prompt: "Keep this item?" }],
  });
  try {
    await waitFor(`http://127.0.0.1:${forwarderPort}/health`, forwarder, {
      Authorization: `Bearer ${INTERNAL_KEY}`,
    });
    await waitFor(`${routerBase(routerPort)}/models`, router);

    const response = await fetch(`${routerBase(routerPort)}/decisions?trace=one`, {
      method: "POST",
      headers: { ...headers, "X-Request-Id": "decision-request-1" },
      body: JSON.stringify(decision("hello")),
    });
    assert.equal(response.status, 200, `${router.testErrors()}\n${forwarder.testErrors()}`);
    assert.equal((await response.json()).id, "jev-test");
    assert.equal(upstreamRequests.length, 1);
    assert.equal(upstreamRequests[0].url, "/decisions");
    assert.equal(upstreamRequests[0].headers.authorization, "Bearer TEST_OPENROUTER_API_KEY");
    assert.equal(upstreamRequests[0].headers["x-request-id"], "decision-request-1");
    assert.equal(upstreamRequests[0].headers.authorization.includes(CALLER_KEY), false);
    assert.equal(upstreamRequests[0].headers.authorization.includes(INTERNAL_KEY), false);
    assert.equal(upstreamRequests[0].body.model, "~typesafe/jev-latest");

    const wrongSurface = await fetch(`${routerBase(routerPort)}/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify({ model: "openrouter-decisions/jev-latest", messages: [] }),
    });
    assert.equal(wrongSurface.status, 404);
    assert.equal(upstreamRequests.length, 1);

    const wrongCapability = await fetch(
      `http://127.0.0.1:${routerPort}/_codex-router/${"x".repeat(40)}/v1/decisions`,
      { method: "POST", headers, body: JSON.stringify(decision("wrong-key")) },
    );
    assert.equal(wrongCapability.status, 401);
    assert.equal(upstreamRequests.length, 1);

    const tooLarge = await fetch(`${routerBase(routerPort)}/decisions`, {
      method: "POST",
      headers,
      body: JSON.stringify(decision("x".repeat(1_024))),
    });
    assert.equal(tooLarge.status, 413);
    assert.equal(upstreamRequests.length, 1);

    const largeResponse = await fetch(`${routerBase(routerPort)}/decisions`, {
      method: "POST",
      headers,
      body: JSON.stringify(decision("oversize-response")),
    });
    assert.equal(largeResponse.status, 502);
    assert.equal(upstreamRequests.length, 2);

    const abort = new AbortController();
    const held = fetch(`${routerBase(routerPort)}/decisions`, {
      method: "POST",
      headers,
      body: JSON.stringify(decision("hold")),
      signal: abort.signal,
    });
    const deadline = Date.now() + 5_000;
    while (upstreamRequests.length < 3 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(upstreamRequests.length, 3);
    abort.abort();
    await assert.rejects(held, /abort/i);
    while (!canceledUpstream && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(canceledUpstream, true);

    const providerRedirect = await fetch(`${routerBase(routerPort)}/decisions`, {
      method: "POST",
      headers,
      body: JSON.stringify(decision("provider-redirect")),
    });
    assert.equal(providerRedirect.status, 502);
    assert.equal(upstreamRequests.length, 4);
    assert.equal(redirectedProviderRequests, 0);
  } finally {
    await stopChild(router);
    await stopChild(forwarder);
    await closeServer(upstream.server);
    await closeServer(providerRedirectSink.server);
    rmSync(curated.dir, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("caller embeddings never follow a redirect from the internal API hop", async () => {
  const curated = curatedOpenRouterModels();
  const stateDir = mkdtempSync(path.join(os.tmpdir(), "routing-embedding-api-redirect-state-"));
  writeFileSync(
    path.join(stateDir, "enabled-providers.json"),
    `${JSON.stringify({ version: 1, providers: ["openrouter"] })}\n`,
    { mode: 0o600 },
  );
  let redirectedRequests = 0;
  const redirectSink = await mockServer(async (request, response) => {
    redirectedRequests += 1;
    request.resume();
    json(response, 200, { stolen: true });
  });
  const internalRequests = [];
  const internalApi = await mockServer(async (request, response) => {
    if (request.url === "/health") {
      json(response, 200, { ok: true });
      return;
    }
    internalRequests.push({ url: request.url, body: await bodyJson(request) });
    response.writeHead(308, {
      Location: `http://127.0.0.1:${redirectSink.port}/replayed`,
    });
    response.end();
  });
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_ROUTER_STATE_DIR: stateDir,
    MODEL_ROUTER_USER_MODELS: curated.file,
    CODEX_ROUTER_API_BASE_URL: `http://127.0.0.1:${internalApi.port}/v1`,
    CODEX_ROUTER_API_HEALTH_URL: `http://127.0.0.1:${internalApi.port}/health`,
    CODEX_ROUTER_QUIET: "1",
  });
  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    const response = await fetch(`${routerBase(routerPort)}/embeddings`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${CALLER_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ model: curated.embeddingsSlug, input: "do not replay" }),
    });
    assert.equal(response.status, 502, router.testErrors());
    assert.deepEqual(internalRequests, [{
      url: "/v1/embeddings",
      body: { model: curated.embeddings, input: "do not replay" },
    }]);
    assert.equal(redirectedRequests, 0);
  } finally {
    await stopChild(router);
    await closeServer(internalApi.server);
    await closeServer(redirectSink.server);
    rmSync(curated.dir, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("API forwarder downgrades forced tool choices only for models that declare the restriction", async () => {
  const upstreamRequests = [];
  const upstream = await mockServer(async (request, response) => {
    upstreamRequests.push({ headers: request.headers, body: await bodyJson(request) });
    json(response, 200, { choices: [] });
  });
  const curated = curatedOpenRouterModels();
  const forwarderPort = await openPort();
  const forwarder = run("api-forwarder.mjs", {
    CODEX_ROUTER_API_PORT: String(forwarderPort),
    MODEL_ROUTER_USER_MODELS: curated.file,
    OPENROUTER_API_BASE_URL: `http://127.0.0.1:${upstream.port}`,
    OPENROUTER_API_KEY: "TEST_OPENROUTER_API_KEY",
    CHUTES_API_BASE_URL: `http://127.0.0.1:${upstream.port}`,
    CHUTES_API_KEY: "TEST_CHUTES_API_KEY",
    CODEX_ROUTER_QUIET: "1",
  });

  async function forward(gatewayModel, body) {
    const response = await fetch(`http://127.0.0.1:${forwarderPort}/v1/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${INTERNAL_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: gatewayModel,
        messages: [{ role: "user", content: "test" }],
        ...body,
      }),
    });
    assert.equal(response.status, 200);
    return upstreamRequests.at(-1);
  }

  try {
    await waitFor(`http://127.0.0.1:${forwarderPort}/health`, forwarder, {
      Authorization: `Bearer ${INTERNAL_KEY}`,
    });
    // Some upstreams answer a forced tool choice with a hard 400 while still
    // calling tools under "auto". The compatibility probe sends the string
    // form and the subagent payload relay sends the object form, so both must
    // arrive as auto rather than failing the turn.
    for (const toolChoice of [
      "required",
      { type: "function", function: { name: "relay_external_agent_payload" } },
    ]) {
      const request = await forward(curated.restricted, { tool_choice: toolChoice });
      assert.equal(request.headers.authorization, "Bearer TEST_OPENROUTER_API_KEY");
      assert.equal(request.body.model, "qwen/qwen3.8-max");
      assert.equal(request.body.tool_choice, "auto");
    }

    // "none" is not a forced choice: it suppresses tool calls, which the
    // compaction turn relies on, so it must survive untouched.
    const suppressed = await forward(curated.restricted, { tool_choice: "none" });
    assert.equal(suppressed.body.tool_choice, "none");

    // An absent choice stays absent so the upstream applies its own default.
    const absent = await forward(curated.restricted, {});
    assert.equal(absent.body.tool_choice, undefined);
    assert.equal("tool_choice" in absent.body, false);

    // The profile normalizes the tool choice and nothing else. Reusing
    // qwen-plan here would have collapsed the picked effort to DashScope's
    // two-tier ladder, which is not OpenRouter's parameter surface.
    const untouched = await forward(curated.restricted, {
      reasoning_effort: "medium",
      temperature: 0.4,
      tool_choice: "required",
    });
    assert.equal(untouched.body.reasoning_effort, "medium");
    assert.equal(untouched.body.temperature, 0.4);

    // The restriction belongs to the upstream model, not to the reseller: a
    // sibling curated on the same provider keeps its forced choice, so tool
    // calling is not weakened for every OpenRouter model to serve two.
    const sibling = await forward(curated.unrestricted, { tool_choice: "required" });
    assert.equal(sibling.body.model, "openai/gpt-5.3");
    assert.equal(sibling.body.tool_choice, "required");

    const siblingObject = await forward(curated.unrestricted, {
      tool_choice: { type: "function", function: { name: "relay_external_agent_payload" } },
    });
    assert.deepEqual(siblingObject.body.tool_choice, {
      type: "function",
      function: { name: "relay_external_agent_payload" },
    });

    // Chutes K3 accepts forced tool choice, so its locally curated model must
    // preserve "required" through the real credential/base-URL route. This
    // local mock proves translation without spending Chutes quota.
    const chutes = await forward(curated.chutes, {
      reasoning_effort: "high",
      tool_choice: "required",
    });
    assert.equal(chutes.headers.authorization, "Bearer TEST_CHUTES_API_KEY");
    assert.equal(chutes.body.model, "moonshotai/Kimi-K3-TEE");
    assert.equal(chutes.body.tool_choice, "required");
    assert.equal(chutes.body.reasoning_effort, "high");
  } finally {
    await stopChild(forwarder);
    await closeServer(upstream.server);
    rmSync(curated.dir, { recursive: true, force: true });
  }
});

test("API forwarder strips Codex schema annotations only for an explicitly profiled model", async () => {
  const upstreamRequests = [];
  const upstream = await mockServer(async (request, response) => {
    upstreamRequests.push({ headers: request.headers, body: await bodyJson(request) });
    json(response, 200, { choices: [] });
  });
  const curated = curatedOpenRouterModels();
  const forwarderPort = await openPort();
  const forwarder = run("api-forwarder.mjs", {
    CODEX_ROUTER_API_PORT: String(forwarderPort),
    MODEL_ROUTER_USER_MODELS: curated.file,
    OPENROUTER_API_BASE_URL: `http://127.0.0.1:${upstream.port}`,
    OPENROUTER_API_KEY: "TEST_OPENROUTER_API_KEY",
    CODEX_ROUTER_QUIET: "1",
  });
  const parameters = {
    type: "object",
    properties: {
      value: { type: "string", encrypted: true },
      encrypted: { type: "string", description: "A real argument name." },
    },
    default: { encrypted: true },
  };

  async function forward(model) {
    const response = await fetch(`http://127.0.0.1:${forwarderPort}/v1/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${INTERNAL_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: "test" }],
        tools: [{
          type: "function",
          function: { name: "save", description: "Save a value.", parameters },
        }],
      }),
    });
    assert.equal(response.status, 200);
    return upstreamRequests.at(-1).body.tools[0].function.parameters;
  }

  try {
    await waitFor(`http://127.0.0.1:${forwarderPort}/health`, forwarder, {
      Authorization: `Bearer ${INTERNAL_KEY}`,
    });
    assert.deepEqual(await forward(curated.ordinarySchema), parameters);
    assert.deepEqual(await forward(curated.strictSchema), {
      type: "object",
      properties: {
        value: { type: "string" },
        encrypted: { type: "string", description: "A real argument name." },
      },
      default: { encrypted: true },
    });
  } finally {
    await stopChild(forwarder);
    await closeServer(upstream.server);
    rmSync(curated.dir, { recursive: true, force: true });
  }
});


// The free Qwen3.8 community endpoint validates reasoning_effort against a
// literal set and 400s on anything outside it. `ultra` is the one rung of the
// Codex ladder that set omits, so the profile folds exactly that value and
// leaves the rest alone. The profile is a property of the model, not of the
// provider, so this exercises it through a curated model on a provider whose
// base URL can be pointed at a local mock -- an anonymous provider is pinned
// to its official endpoint by construction and has none.
function curatedQwen38EffortModel() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "routing-qwen38-community-models-"));
  const file = path.join(dir, "user-models.json");
  writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      models: [
        {
          slug: "openrouter/qwen-3.8-27b-effort",
          gatewayModel: "openrouter-qwen-3-8-27b-effort",
          upstreamModel: "qwen/qwen3.8-27b",
          provider: "openrouter",
          listed: true,
          displayName: "Qwen3.8 27B (effort fixture)",
          description: "Test fixture.",
          priority: 500,
          defaultEffort: "medium",
          reasoningLevels: [{ effort: "medium", description: "Balanced reasoning" }],
          contextWindow: 262144,
          autoCompact: 230000,
          inputModalities: ["text"],
          requestProfile: "qwen38-community",
          compHash: "openrouter-qwen-3-8-27b-effort-user-v1",
        },
      ],
    }),
    "utf8",
  );
  return { dir, file, gatewayModel: "openrouter-qwen-3-8-27b-effort" };
}

// One real tool, so a forced choice has something to choose from. The endpoint
// rejects `tool_choice` sent on its own, so every request here that names a
// choice names this list too.
const QWEN38_TOOLS = [
  {
    type: "function",
    function: {
      name: "shell",
      description: "Run a command.",
      parameters: {
        type: "object",
        properties: { command: { type: "string" } },
        required: ["command"],
      },
    },
  },
];

test("API forwarder folds only the effort tier the free Qwen3.8 endpoint rejects", async () => {
  const upstreamRequests = [];
  const upstream = await mockServer(async (request, response) => {
    upstreamRequests.push({ headers: request.headers, body: await bodyJson(request) });
    json(response, 200, { choices: [] });
  });
  const curated = curatedQwen38EffortModel();
  const forwarderPort = await openPort();
  const forwarder = run("api-forwarder.mjs", {
    CODEX_ROUTER_API_PORT: String(forwarderPort),
    MODEL_ROUTER_USER_MODELS: curated.file,
    OPENROUTER_API_BASE_URL: `http://127.0.0.1:${upstream.port}`,
    OPENROUTER_API_KEY: "TEST_OPENROUTER_API_KEY",
    CODEX_ROUTER_QUIET: "1",
  });

  try {
    await waitFor(`http://127.0.0.1:${forwarderPort}/health`, forwarder, {
      Authorization: `Bearer ${INTERNAL_KEY}`,
    });
    for (const [sentEffort, expectedEffort] of [
      ["ultra", "max"],
      ["max", "max"],
      ["xhigh", "xhigh"],
      ["high", "high"],
      ["medium", "medium"],
      ["low", "low"],
      ["minimal", "minimal"],
      ["none", "none"],
    ]) {
      const response = await fetch(`http://127.0.0.1:${forwarderPort}/v1/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${INTERNAL_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: curated.gatewayModel,
          reasoning_effort: sentEffort,
          tools: QWEN38_TOOLS,
          tool_choice: "required",
          messages: [{ role: "user", content: "test" }],
        }),
      });
      assert.equal(response.status, 200);
      const request = upstreamRequests.at(-1);
      assert.equal(request.body.reasoning_effort, expectedEffort);
      // The endpoint answers a forced tool choice with a real tool call
      // (verified live), so the profile must not downgrade it -- the
      // compatibility probe and the subagent payload relay both depend on it.
      // The choice travels with the tool it is forcing, because the endpoint
      // rejects a tool_choice that has nothing to choose from.
      assert.equal(request.body.tool_choice, "required");
    }

    // An absent effort stays absent so the endpoint applies its own default.
    const response = await fetch(`http://127.0.0.1:${forwarderPort}/v1/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${INTERNAL_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: curated.gatewayModel,
        messages: [{ role: "user", content: "test" }],
      }),
    });
    assert.equal(response.status, 200);
    assert.equal("reasoning_effort" in upstreamRequests.at(-1).body, false);
  } finally {
    await stopChild(forwarder);
    await closeServer(upstream.server);
    rmSync(curated.dir, { recursive: true, force: true });
  }
});

// The same endpoint rejects an empty tool list ("`tools` must not be an empty
// array ... or omit the field entirely") and a tool choice with no tools
// ("When using `tool_choice`, `tools` must be set"), both measured live.
// `summarize()` sends `tools: []` on every compaction and this model
// auto-compacts well inside its window, so the pair arrives together and the
// profile has to omit both fields rather than forward either.
test("API forwarder omits the empty tool list the free Qwen3.8 endpoint rejects", async () => {
  const upstreamRequests = [];
  const upstream = await mockServer(async (request, response) => {
    upstreamRequests.push({ headers: request.headers, body: await bodyJson(request) });
    json(response, 200, { choices: [] });
  });
  const curated = curatedQwen38EffortModel();
  const forwarderPort = await openPort();
  const forwarder = run("api-forwarder.mjs", {
    CODEX_ROUTER_API_PORT: String(forwarderPort),
    MODEL_ROUTER_USER_MODELS: curated.file,
    OPENROUTER_API_BASE_URL: `http://127.0.0.1:${upstream.port}`,
    OPENROUTER_API_KEY: "TEST_OPENROUTER_API_KEY",
    CODEX_ROUTER_QUIET: "1",
  });

  try {
    await waitFor(`http://127.0.0.1:${forwarderPort}/health`, forwarder, {
      Authorization: `Bearer ${INTERNAL_KEY}`,
    });
    // The compaction shape: an empty list plus the choice that goes with it.
    // Both fields have to be gone, not one of them.
    const compaction = await fetch(`http://127.0.0.1:${forwarderPort}/v1/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${INTERNAL_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: curated.gatewayModel,
        tools: [],
        tool_choice: "none",
        messages: [{ role: "user", content: "summarize" }],
      }),
    });
    assert.equal(compaction.status, 200);
    const compacted = upstreamRequests.at(-1).body;
    assert.equal("tools" in compacted, false);
    assert.equal("tool_choice" in compacted, false);

    // A real tool list is the normal turn, and the strip must not touch it.
    const turn = await fetch(`http://127.0.0.1:${forwarderPort}/v1/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${INTERNAL_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: curated.gatewayModel,
        tools: QWEN38_TOOLS,
        tool_choice: "auto",
        messages: [{ role: "user", content: "test" }],
      }),
    });
    assert.equal(turn.status, 200);
    const forwarded = upstreamRequests.at(-1).body;
    assert.deepEqual(forwarded.tools, QWEN38_TOOLS);
    assert.equal(forwarded.tool_choice, "auto");
  } finally {
    await stopChild(forwarder);
    await closeServer(upstream.server);
    rmSync(curated.dir, { recursive: true, force: true });
  }
});

// Empty tools stripping is not qwen38-specific -- strict upstreams (vLLM >=0.20
// Pydantic) refuse both empty tools arrays and dangling tool_choice, and Codex
// sends tools: [] on every compaction and plain chat. The strip applies to all
// routes so compaction works against any strict provider.
test("API forwarder strips empty tools for all routes, not only qwen38-community", async () => {
  const upstreamRequests = [];
  const upstream = await mockServer(async (request, response) => {
    upstreamRequests.push({ headers: request.headers, body: await bodyJson(request) });
    json(response, 200, { choices: [] });
  });
  const forwarderPort = await openPort();
  const forwarder = run("api-forwarder.mjs", {
    CODEX_ROUTER_API_PORT: String(forwarderPort),
    OPENCODE_GO_BASE_URL: `http://127.0.0.1:${upstream.port}`,
    OPENCODE_GO_API_KEY: "TEST_OPENCODE_GO_API_KEY",
    CODEX_ROUTER_QUIET: "1",
  });

  try {
    await waitFor(`http://127.0.0.1:${forwarderPort}/health`, forwarder, {
      Authorization: `Bearer ${INTERNAL_KEY}`,
    });
    // OpenCode Go mimo is a Chat Completions route, not qwen38-community.
    // Compaction sends empty tools + tool_choice, and both must be stripped.
    const compaction = await fetch(`http://127.0.0.1:${forwarderPort}/v1/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${INTERNAL_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "opencode-go-mimo-v2-5",
        tools: [],
        tool_choice: "none",
        messages: [{ role: "user", content: "summarize" }],
      }),
    });
    assert.equal(compaction.status, 200);
    const compacted = upstreamRequests.at(-1).body;
    assert.equal("tools" in compacted, false);
    assert.equal("tool_choice" in compacted, false);

    // A real tool list is untouched: the strip is only for empty arrays.
    const realTools = [
      {
        type: "function",
        function: {
          name: "test",
          description: "Test function.",
          parameters: {
            type: "object",
            properties: { arg: { type: "string" } },
            required: ["arg"],
          },
        },
      },
    ];
    const turn = await fetch(`http://127.0.0.1:${forwarderPort}/v1/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${INTERNAL_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "opencode-go-mimo-v2-5",
        tools: realTools,
        tool_choice: "auto",
        messages: [{ role: "user", content: "test" }],
      }),
    });
    assert.equal(turn.status, 200);
    const forwarded = upstreamRequests.at(-1).body;
    assert.deepEqual(forwarded.tools, realTools);
    assert.equal(forwarded.tool_choice, "auto");

    // A request with tool_choice but no tools field is forwarded as-is for
    // non-qwen38 routes. The strip only drops tool_choice when it actually
    // stripped an empty tools: [] array.
    const choiceWithoutTools = await fetch(`http://127.0.0.1:${forwarderPort}/v1/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${INTERNAL_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "opencode-go-mimo-v2-5",
        tool_choice: "auto",
        messages: [{ role: "user", content: "test" }],
      }),
    });
    assert.equal(choiceWithoutTools.status, 200);
    const choiceForwarded = upstreamRequests.at(-1).body;
    assert.equal("tools" in choiceForwarded, false);
    assert.equal(choiceForwarded.tool_choice, "auto");
  } finally {
    await stopChild(forwarder);
    await closeServer(upstream.server);
  }
});

// The third refusal measured on the same endpoint: "System message must be at
// the beginning." Probing it with one-token requests pinned the rule to at most
// one `system` message, sitting ahead of the first user/assistant/tool turn --
// `[user, system, user]`, `[user, assistant, system]`, and
// `[system, system, user]` all 400, `[system, user]` 200. The `developer` role
// is outside the rule entirely (`[developer, system, user]`,
// `[user, developer, user]`, `[developer, developer, user]` all 200), which is
// why "the beginning" is measured as "before the first turn" and why the
// profile never touches a developer message.
test("API forwarder hoists and coalesces the system messages the free Qwen3.8 endpoint refuses", async () => {
  const upstreamRequests = [];
  const upstream = await mockServer(async (request, response) => {
    upstreamRequests.push({ headers: request.headers, body: await bodyJson(request) });
    json(response, 200, { choices: [] });
  });
  const curated = curatedQwen38EffortModel();
  const forwarderPort = await openPort();
  const forwarder = run("api-forwarder.mjs", {
    CODEX_ROUTER_API_PORT: String(forwarderPort),
    MODEL_ROUTER_USER_MODELS: curated.file,
    OPENROUTER_API_BASE_URL: `http://127.0.0.1:${upstream.port}`,
    OPENROUTER_API_KEY: "TEST_OPENROUTER_API_KEY",
    CODEX_ROUTER_QUIET: "1",
  });
  const send = async (messages) => {
    const response = await fetch(`http://127.0.0.1:${forwarderPort}/v1/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${INTERNAL_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ model: curated.gatewayModel, messages }),
    });
    assert.equal(response.status, 200);
    return upstreamRequests.at(-1).body.messages;
  };

  try {
    await waitFor(`http://127.0.0.1:${forwarderPort}/health`, forwarder, {
      Authorization: `Bearer ${INTERNAL_KEY}`,
    });

    // Two leading system messages: one arrives, carrying both texts in the
    // order the caller wrote them.
    assert.deepEqual(
      await send([
        { role: "system", content: "You are Codex." },
        { role: "system", content: "Answer in English." },
        { role: "user", content: "hello" },
      ]),
      [
        { role: "system", content: "You are Codex.\n\nAnswer in English." },
        { role: "user", content: "hello" },
      ],
    );

    // A late system message is hoisted ahead of the first turn; every other
    // message keeps its place, including the assistant turn behind it.
    assert.deepEqual(
      await send([
        { role: "user", content: "hello" },
        { role: "assistant", content: "hi" },
        { role: "system", content: "Be brief." },
        { role: "user", content: "and now?" },
      ]),
      [
        { role: "system", content: "Be brief." },
        { role: "user", content: "hello" },
        { role: "assistant", content: "hi" },
        { role: "user", content: "and now?" },
      ],
    );

    // Content parts are the other shape Codex sends. They concatenate instead
    // of being flattened into a string, and a mixed merge promotes the plain
    // string to a text part rather than stringifying the parts list.
    assert.deepEqual(
      await send([
        { role: "system", content: [{ type: "text", text: "You are Codex." }] },
        { role: "user", content: "hello" },
        { role: "system", content: [{ type: "text", text: "Be brief." }] },
      ]),
      [
        {
          role: "system",
          content: [
            { type: "text", text: "You are Codex." },
            { type: "text", text: "Be brief." },
          ],
        },
        { role: "user", content: "hello" },
      ],
    );
    assert.deepEqual(
      await send([
        { role: "system", content: "You are Codex." },
        { role: "system", content: [{ type: "text", text: "Be brief." }] },
        { role: "user", content: "hello" },
      ]),
      [
        {
          role: "system",
          content: [
            { type: "text", text: "You are Codex." },
            { type: "text", text: "Be brief." },
          ],
        },
        { role: "user", content: "hello" },
      ],
    );

    // A leading developer message keeps its lead: the coalesced system message
    // lands ahead of the first turn, not at index 0.
    assert.deepEqual(
      await send([
        { role: "developer", content: "Repo rules." },
        { role: "system", content: "You are Codex." },
        { role: "user", content: "hello" },
        { role: "system", content: "Be brief." },
      ]),
      [
        { role: "developer", content: "Repo rules." },
        { role: "system", content: "You are Codex.\n\nBe brief." },
        { role: "user", content: "hello" },
      ],
    );
  } finally {
    await stopChild(forwarder);
    await closeServer(upstream.server);
    rmSync(curated.dir, { recursive: true, force: true });
  }
});

// Hoisting moves instructions the caller placed mid-conversation, so it only
// runs when the endpoint would otherwise refuse the request. A conversation the
// measured rule already allows has to reach the upstream exactly as it was
// sent -- including the developer-role orderings that are legal only because
// developer is outside the rule.
test("API forwarder leaves an already-legal Qwen3.8 message order untouched", async () => {
  const upstreamRequests = [];
  const upstream = await mockServer(async (request, response) => {
    upstreamRequests.push({ headers: request.headers, body: await bodyJson(request) });
    json(response, 200, { choices: [] });
  });
  const curated = curatedQwen38EffortModel();
  const forwarderPort = await openPort();
  const forwarder = run("api-forwarder.mjs", {
    CODEX_ROUTER_API_PORT: String(forwarderPort),
    MODEL_ROUTER_USER_MODELS: curated.file,
    OPENROUTER_API_BASE_URL: `http://127.0.0.1:${upstream.port}`,
    OPENROUTER_API_KEY: "TEST_OPENROUTER_API_KEY",
    CODEX_ROUTER_QUIET: "1",
  });

  try {
    await waitFor(`http://127.0.0.1:${forwarderPort}/health`, forwarder, {
      Authorization: `Bearer ${INTERNAL_KEY}`,
    });
    for (const messages of [
      // The shape the endpoint documents as correct.
      [
        { role: "system", content: "You are Codex." },
        { role: "user", content: "hello" },
      ],
      // Legal because developer is not a turn: the lone system message still
      // precedes the first user message.
      [
        { role: "developer", content: "Repo rules." },
        { role: "system", content: "You are Codex." },
        { role: "user", content: "hello" },
      ],
      // Two developer messages after a turn -- measured 200, and nothing here
      // may merge or move them.
      [
        { role: "user", content: "hello" },
        { role: "developer", content: "Repo rules." },
        { role: "developer", content: "Answer in English." },
        { role: "user", content: "and now?" },
      ],
      // No system message at all is legal by construction.
      [{ role: "user", content: "hello" }],
      // Content parts on an already-legal list are forwarded as written.
      [
        { role: "system", content: [{ type: "text", text: "You are Codex." }] },
        { role: "user", content: [{ type: "text", text: "hello" }] },
      ],
    ]) {
      const response = await fetch(`http://127.0.0.1:${forwarderPort}/v1/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${INTERNAL_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ model: curated.gatewayModel, messages }),
      });
      assert.equal(response.status, 200);
      assert.equal(
        JSON.stringify(upstreamRequests.at(-1).body.messages),
        JSON.stringify(messages),
      );
    }
  } finally {
    await stopChild(forwarder);
    await closeServer(upstream.server);
    rmSync(curated.dir, { recursive: true, force: true });
  }
});

test("API forwarder routes MiniMax M3 streaming tool calls with adaptive thinking", async () => {
  const upstreamRequests = [];
  const upstream = await mockServer(async (request, response) => {
    upstreamRequests.push({
      url: request.url,
      headers: request.headers,
      body: await bodyJson(request),
    });
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(
      'data: {"choices":[{"delta":{"tool_calls":[{"function":{"arguments":"{\\"city\\":\\"Berlin\\"}"}}]}}]}\n\ndata: [DONE]\n\n',
    );
  });
  const forwarderPort = await openPort();
  const forwarder = run("api-forwarder.mjs", {
    CODEX_ROUTER_API_PORT: String(forwarderPort),
    MINIMAX_BASE_URL: `http://127.0.0.1:${upstream.port}/v1`,
    MINIMAX_API_KEY: "TEST_MINIMAX_API_KEY",
    CODEX_ROUTER_QUIET: "1",
  });

  try {
    await waitFor(`http://127.0.0.1:${forwarderPort}/health`, forwarder, {
      Authorization: `Bearer ${INTERNAL_KEY}`,
    });
    const response = await fetch(
      `http://127.0.0.1:${forwarderPort}/v1/chat/completions`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${INTERNAL_KEY}`,
          "ChatGPT-Account-Id": "must-not-forward",
          "X-Codex-Installation-Id": "must-not-forward",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "minimax-token-plan-minimax-m3",
          reasoning_effort: "high",
          stream: true,
          messages: [{ role: "user", content: "What is the weather?" }],
          tools: [
            {
              type: "function",
              function: {
                name: "get_weather",
                parameters: {
                  type: "object",
                  properties: { city: { type: "string" } },
                  required: ["city"],
                },
              },
            },
          ],
        }),
      },
    );

    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /text\/event-stream/);
    assert.match(await response.text(), /\\"city\\":\\"Berlin\\"/);
    const request = upstreamRequests[0];
    assert.equal(request.url, "/v1/chat/completions");
    assert.equal(request.headers.authorization, "Bearer TEST_MINIMAX_API_KEY");
    assert.equal(request.headers["chatgpt-account-id"], undefined);
    assert.equal(request.headers["x-codex-installation-id"], undefined);
    assert.equal(request.body.model, "MiniMax-M3");
    assert.equal(request.body.stream, true);
    assert.equal(request.body.reasoning_effort, undefined);
    assert.deepEqual(request.body.thinking, { type: "adaptive" });
    // Without this, MiniMax returns the chain of thought inline in `content`
    // as literal <think>...</think> markup. Verified against api.minimax.io:
    // the same prompt leaks `<think>` into `content` without the flag and
    // carries a populated `reasoning_content` with it.
    assert.equal(request.body.reasoning_split, true);
    assert.equal(request.body.tools[0].function.name, "get_weather");
    assert.deepEqual(request.body.tools[0].function.parameters.required, ["city"]);
  } finally {
    await stopChild(forwarder);
    await closeServer(upstream.server);
  }
});


test("API forwarder routes GLM coding-plan models with thinking enabled", async () => {
  const upstreamRequests = [];
  const upstream = await mockServer(async (request, response) => {
    upstreamRequests.push({ headers: request.headers, body: await bodyJson(request) });
    json(response, 200, { choices: [] });
  });
  const forwarderPort = await openPort();
  const forwarder = run("api-forwarder.mjs", {
    CODEX_ROUTER_API_PORT: String(forwarderPort),
    ZAI_CODING_BASE_URL: `http://127.0.0.1:${upstream.port}`,
    ZAI_API_KEY: "TEST_ZAI_API_KEY",
    CODEX_ROUTER_QUIET: "1",
  });

  try {
    await waitFor(`http://127.0.0.1:${forwarderPort}/health`, forwarder, {
      Authorization: `Bearer ${INTERNAL_KEY}`,
    });
    // Each entry is clamped onto the tiers Z.ai documents for that model.
    // GLM-5.2 has two (high/max, upstream default max), so high must be sent
    // explicitly and anything under it lands on high. GLM-5.3 adds a low tier,
    // so low must survive instead of being rounded up to high. GLM-5-Turbo
    // does not support the parameter and never receives it.
    for (const [gatewayModel, upstreamModel, sentEffort, expectedEffort] of [
      ["zai-coding-glm-5-2", "glm-5.2", "xhigh", "max"],
      ["zai-coding-glm-5-2", "glm-5.2", "high", "high"],
      ["zai-coding-glm-5-2", "glm-5.2", "low", "high"],
      ["zai-coding-glm-5-3", "glm-5.3", "minimal", "low"],
      ["zai-coding-glm-5-3", "glm-5.3", "low", "low"],
      ["zai-coding-glm-5-3", "glm-5.3", "medium", "low"],
      ["zai-coding-glm-5-3", "glm-5.3", "high", "high"],
      ["zai-coding-glm-5-3", "glm-5.3", "max", "max"],
      ["zai-coding-glm-5-turbo", "glm-5-turbo", "low", undefined],
    ]) {
      const response = await fetch(
        `http://127.0.0.1:${forwarderPort}/v1/chat/completions`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${INTERNAL_KEY}`,
            "ChatGPT-Account-Id": "must-not-forward",
            "X-Codex-Installation-Id": "must-not-forward",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            model: gatewayModel,
            reasoning_effort: sentEffort,
            temperature: 0.7,
            top_p: 0.9,
            messages: [{ role: "user", content: "test" }],
          }),
        },
      );
      assert.equal(response.status, 200);
      const request = upstreamRequests.at(-1);
      assert.equal(request.headers.authorization, "Bearer TEST_ZAI_API_KEY");
      assert.equal(request.headers["chatgpt-account-id"], undefined);
      assert.equal(request.headers["x-codex-installation-id"], undefined);
      assert.equal(request.body.model, upstreamModel);
      assert.deepEqual(request.body.thinking, { type: "enabled", clear_thinking: false });
      assert.equal(request.body.reasoning_effort, expectedEffort);
      assert.equal(request.body.temperature, undefined);
      assert.equal(request.body.top_p, undefined);
    }
  } finally {
    await stopChild(forwarder);
    await closeServer(upstream.server);
  }
});

[
  "zai-coding-glm-5-3",
  "deepseek-v4-flash",
  "commandcode-deepseek-v4-flash",
  "opencode-go-hy4-preview",
  // Reseller routes keyed on the upstream family rather than a profile.
  "opencode-go-glm-5-3",
  "opencode-go-kimi-k3",
  "commandcode-kimi-k3",
].forEach((gatewayModel) => test(`API forwarder restores ${gatewayModel} thinking as native reasoning_content`, async () => {
  const upstreamRequests = [];
  const upstream = await mockServer(async (request, response) => {
    upstreamRequests.push({ url: request.url, headers: request.headers, body: await bodyJson(request) });
    json(response, 200, { choices: [] });
  });
  const forwarderPort = await openPort();
  const forwarder = run("api-forwarder.mjs", {
    CODEX_ROUTER_API_PORT: String(forwarderPort),
    ZAI_CODING_BASE_URL: `http://127.0.0.1:${upstream.port}`,
    ZAI_API_KEY: "TEST_ZAI_API_KEY",
    DEEPSEEK_API_BASE_URL: `http://127.0.0.1:${upstream.port}/v1`,
    DEEPSEEK_API_KEY: "TEST_DEEPSEEK_API_KEY",
    COMMANDCODE_BASE_URL: `http://127.0.0.1:${upstream.port}/provider/v1`,
    COMMAND_CODE_API_KEY: "TEST_COMMANDCODE_API_KEY",
    OPENCODE_GO_BASE_URL: `http://127.0.0.1:${upstream.port}`,
    OPENCODE_GO_API_KEY: "TEST_OPENCODE_GO_API_KEY",
    CODEX_ROUTER_QUIET: "1",
  });

  try {
    await waitFor(`http://127.0.0.1:${forwarderPort}/health`, forwarder, {
      Authorization: `Bearer ${INTERNAL_KEY}`,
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
          model: gatewayModel,
          messages: [
            { role: "user", content: "first" },
            {
              role: "assistant",
              content: [
                { type: "thinking", text: "reason one" },
                { type: "thinking", text: "" },
                { type: "thinking", thinking: "reason two" },
                { type: "thinking", signature: "must-not-leak" },
                { type: "text", text: "visible answer" },
              ],
            },
            { role: "user", content: "follow up" },
          ],
        }),
      },
    );
    assert.equal(response.status, 200);
    const request = upstreamRequests[0].body;
    const assistant = request.messages[1];
    assert.equal(assistant.reasoning_content, "reason one\nreason two");
    assert.deepEqual(assistant.content, [{ type: "text", text: "visible answer" }]);
    if (gatewayModel === "zai-coding-glm-5-3") {
      assert.deepEqual(request.thinking, { type: "enabled", clear_thinking: false });
    } else if (gatewayModel === "deepseek-v4-flash") {
      assert.deepEqual(request.thinking, { type: "enabled" });
    } else if (gatewayModel.startsWith("opencode-go-")) {
      // These routes have no thinking parameter of their own; the history
      // contract alone must restore reasoning_content without inventing one.
      // (Hy4, rollout 01a0928e, 12 September 2026: replayed as text, the
      // model looped.)
      assert.ok(upstreamRequests[0].url.endsWith("/chat/completions"));
      assert.equal(request.thinking, undefined);
    } else {
      assert.equal(upstreamRequests[0].url, "/provider/v1/chat/completions");
      assert.equal(request.thinking, undefined, "history preservation must not enable a new thinking parameter");
      assert.equal(request.reasoning_effort, undefined);
    }
  } finally {
    await stopChild(forwarder);
    await closeServer(upstream.server);
  }
}));

test("API forwarder gives DeepSeek tool calls without reasoning an empty reasoning_content (#809)", async () => {
  const upstreamRequests = [];
  const upstream = await mockServer(async (request, response) => {
    upstreamRequests.push({ url: request.url, body: await bodyJson(request) });
    json(response, 200, { choices: [] });
  });
  const forwarderPort = await openPort();
  const forwarder = run("api-forwarder.mjs", {
    CODEX_ROUTER_API_PORT: String(forwarderPort),
    OPENCODE_GO_BASE_URL: `http://127.0.0.1:${upstream.port}`,
    OPENCODE_GO_API_KEY: "TEST_OPENCODE_GO_API_KEY",
    CODEX_ROUTER_QUIET: "1",
  });
  const history = (model) => ({
    model,
    messages: [
      { role: "user", content: "read the probe result" },
      {
        role: "assistant",
        content: null,
        tool_calls: [{
          id: "call_probe",
          type: "function",
          function: { name: "codex_router_probe", arguments: "{\"value\":\"pending\"}" },
        }],
      },
      { role: "tool", tool_call_id: "call_probe", content: "MARKER" },
      {
        role: "assistant",
        content: [{ type: "thinking", text: "kept" }],
        tool_calls: [{
          id: "call_two",
          type: "function",
          function: { name: "codex_router_probe", arguments: "{}" },
        }],
      },
      { role: "tool", tool_call_id: "call_two", content: "done" },
    ],
    tools: [{
      type: "function",
      function: { name: "codex_router_probe", parameters: { type: "object", properties: {} } },
    }],
  });

  try {
    await waitFor(`http://127.0.0.1:${forwarderPort}/health`, forwarder, {
      Authorization: `Bearer ${INTERNAL_KEY}`,
    });
    for (const model of ["opencode-go-deepseek-v4-1-flash", "opencode-go-glm-5-3"]) {
      const response = await fetch(`http://127.0.0.1:${forwarderPort}/v1/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${INTERNAL_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(history(model)),
      });
      assert.equal(response.status, 200, model);
    }
    const [deepseek, glm] = upstreamRequests.map((entry) => entry.body.messages);
    assert.equal(deepseek[1].reasoning_content, "");
    assert.equal(deepseek[1].content, null);
    assert.equal(deepseek[1].tool_calls.length, 1);
    assert.equal(deepseek[3].reasoning_content, "kept");
    assert.equal(deepseek[0].reasoning_content, undefined);
    // Only the DeepSeek contract needs the field on every tool call.
    assert.equal(glm[1].reasoning_content, undefined);
    assert.equal(glm[3].reasoning_content, "kept");
  } finally {
    await stopChild(forwarder);
    await closeServer(upstream.server);
  }
});

test("API forwarder preserves Z.ai cached-token telemetry before the LiteLLM bridge", async () => {
  const upstream = await mockServer(async (request, response) => {
    await bodyJson(request);
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(
      `data: ${JSON.stringify({
        id: "chatcmpl-cache",
        choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }],
        usage: {
          prompt_tokens: 1200,
          completion_tokens: 8,
          total_tokens: 1208,
          prompt_tokens_details: { cached_tokens: 800 },
        },
      })}\n\ndata: [DONE]\n\n`,
    );
  });
  const forwarderPort = await openPort();
  const forwarder = run("api-forwarder.mjs", {
    CODEX_ROUTER_API_PORT: String(forwarderPort),
    ZAI_CODING_BASE_URL: `http://127.0.0.1:${upstream.port}`,
    ZAI_API_KEY: "TEST_ZAI_API_KEY",
    CODEX_ROUTER_QUIET: "1",
  });

  try {
    await waitFor(`http://127.0.0.1:${forwarderPort}/health`, forwarder, {
      Authorization: `Bearer ${INTERNAL_KEY}`,
    });
    const response = await fetch(`http://127.0.0.1:${forwarderPort}/v1/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${INTERNAL_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "zai-coding-glm-5-3",
        stream: true,
        messages: [{ role: "user", content: "test" }],
      }),
    });
    assert.equal(response.status, 200);
    const data = (await response.text())
      .split(/\r?\n/)
      .find((line) => line.startsWith("data: {") && line.includes('"usage"'));
    assert.ok(data);
    const chunk = JSON.parse(data.slice(5).trim());
    assert.equal(chunk.usage.prompt_tokens_details.cached_tokens, 800);
    assert.equal(chunk.usage.prompt_cache_hit_tokens, 800);
  } finally {
    await stopChild(forwarder);
    await closeServer(upstream.server);
  }
});

test("API forwarder bills the Z.ai platform on its own endpoint and key", async () => {
  const upstreamRequests = [];
  const upstream = await mockServer(async (request, response) => {
    upstreamRequests.push({ url: request.url, headers: request.headers, body: await bodyJson(request) });
    json(response, 200, { choices: [] });
  });
  const forwarderPort = await openPort();
  const forwarder = run("api-forwarder.mjs", {
    CODEX_ROUTER_API_PORT: String(forwarderPort),
    ZAI_API_BASE_URL: `http://127.0.0.1:${upstream.port}`,
    ZAI_PLATFORM_API_KEY: "TEST_ZAI_PLATFORM_KEY",
    // The Coding Plan variable is deliberately set too: the metered platform
    // is a separate product with a separate credential, so a plan key must
    // never authenticate a pay-per-token turn.
    ZAI_API_KEY: "TEST_ZAI_CODING_KEY",
    CODEX_ROUTER_QUIET: "1",
  });

  try {
    await waitFor(`http://127.0.0.1:${forwarderPort}/health`, forwarder, {
      Authorization: `Bearer ${INTERNAL_KEY}`,
    });
    // GLM-5.3 carries the documented low tier; GLM-4.7 has no documented
    // effort ladder at all and must never receive the parameter.
    for (const [gatewayModel, upstreamModel, sentEffort, expectedEffort] of [
      ["zai-api-glm-5-3", "glm-5.3", "low", "low"],
      ["zai-api-glm-5-2", "glm-5.2", "low", "high"],
      ["zai-api-glm-4-7", "glm-4.7", "high", undefined],
    ]) {
      const response = await fetch(
        `http://127.0.0.1:${forwarderPort}/v1/chat/completions`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${INTERNAL_KEY}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            model: gatewayModel,
            reasoning_effort: sentEffort,
            messages: [{ role: "user", content: "test" }],
          }),
        },
      );
      assert.equal(response.status, 200);
      const request = upstreamRequests.at(-1);
      assert.equal(request.headers.authorization, "Bearer TEST_ZAI_PLATFORM_KEY");
      assert.equal(request.body.model, upstreamModel);
      assert.deepEqual(request.body.thinking, { type: "enabled", clear_thinking: false });
      assert.equal(request.body.reasoning_effort, expectedEffort);
    }
  } finally {
    await stopChild(forwarder);
    await closeServer(upstream.server);
  }
});

test("API forwarder routes Grok 4.5 with supported xAI reasoning effort", async () => {
  const upstreamRequests = [];
  const upstream = await mockServer(async (request, response) => {
    upstreamRequests.push({ headers: request.headers, body: await bodyJson(request) });
    json(response, 200, { choices: [] });
  });
  const forwarderPort = await openPort();
  const forwarder = run("api-forwarder.mjs", {
    CODEX_ROUTER_API_PORT: String(forwarderPort),
    XAI_API_BASE_URL: `http://127.0.0.1:${upstream.port}/v1`,
    XAI_API_KEY: "TEST_XAI_API_KEY",
    CODEX_ROUTER_QUIET: "1",
  });

  try {
    await waitFor(`http://127.0.0.1:${forwarderPort}/health`, forwarder, {
      Authorization: `Bearer ${INTERNAL_KEY}`,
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
          model: "grok-api-grok-4-5",
          reasoning_effort: "ultra",
          presence_penalty: 0.2,
          frequency_penalty: 0.1,
          stop: ["done"],
          messages: [{ role: "user", content: "test" }],
        }),
      },
    );
    assert.equal(response.status, 200);
    const request = upstreamRequests[0];
    assert.equal(request.headers.authorization, "Bearer TEST_XAI_API_KEY");
    assert.equal(request.body.model, "grok-4.5");
    assert.equal(request.body.reasoning_effort, "high");
    assert.equal(request.body.presence_penalty, undefined);
    assert.equal(request.body.frequency_penalty, undefined);
    assert.equal(request.body.stop, undefined);
  } finally {
    await stopChild(forwarder);
    await closeServer(upstream.server);
  }
});

test("API forwarder isolates Anthropic credentials on the native Messages route", async () => {
  const upstreamRequests = [];
  const upstream = await mockServer(async (request, response) => {
    upstreamRequests.push({
      url: request.url,
      headers: request.headers,
      body: await bodyJson(request),
    });
    json(response, 200, {
      id: "msg_test",
      type: "message",
      role: "assistant",
      model: "claude-opus-4-8",
      content: [{ type: "text", text: "ANTHROPIC_ROUTE_OK" }],
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 4, output_tokens: 3 },
    });
  });
  const forwarderPort = await openPort();
  const forwarder = run("api-forwarder.mjs", {
    CODEX_ROUTER_API_PORT: String(forwarderPort),
    ANTHROPIC_API_BASE_URL: `http://127.0.0.1:${upstream.port}/v1`,
    ANTHROPIC_API_KEY: "TEST_ANTHROPIC_API_KEY",
    CODEX_ROUTER_QUIET: "1",
  });

  try {
    await waitFor(`http://127.0.0.1:${forwarderPort}/health`, forwarder, {
      Authorization: `Bearer ${INTERNAL_KEY}`,
    });
    const response = await fetch(
      `http://127.0.0.1:${forwarderPort}/v1/messages`,
      {
        method: "POST",
        headers: {
          "x-api-key": INTERNAL_KEY,
          "anthropic-version": "2023-06-01",
          "ChatGPT-Account-Id": "must-not-forward",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "anthropic-api-claude-opus-4-8",
          max_tokens: 64,
          reasoning_effort: "xhigh",
          messages: [{ role: "user", content: "test" }],
        }),
      },
    );
    assert.equal(response.status, 200);
    const request = upstreamRequests[0];
    assert.equal(request.url, "/v1/messages");
    assert.equal(request.headers.authorization, undefined);
    assert.equal(request.headers["x-api-key"], "TEST_ANTHROPIC_API_KEY");
    assert.equal(request.headers["anthropic-version"], "2023-06-01");
    assert.equal(request.headers["chatgpt-account-id"], undefined);
    assert.equal(request.body.model, "claude-opus-4-8");
    assert.equal(request.body.reasoning_effort, undefined);
    assert.deepEqual(request.body.thinking, { type: "adaptive" });
    // The picker's effort passes through to output_config (documented ladder
    // low/medium/high/xhigh/max); the integration test covers the high
    // fallback for unrecognized values.
    assert.deepEqual(request.body.output_config, { effort: "xhigh" });
  } finally {
    await stopChild(forwarder);
    await closeServer(upstream.server);
  }
});

test("API forwarder routes opencode Go chat, Messages, and Responses surfaces", async () => {
  const upstreamRequests = [];
  const upstream = await mockServer(async (request, response) => {
    upstreamRequests.push({
      url: request.url,
      headers: request.headers,
      body: await bodyJson(request),
    });
    if (request.url.endsWith("/messages")) {
      json(response, 200, {
        id: "msg_opencode_go",
        type: "message",
        role: "assistant",
        model: "minimax-m3",
        content: [{ type: "text", text: "MESSAGES_OK" }],
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 2, output_tokens: 2 },
      });
      return;
    }
    if (request.url.endsWith("/responses")) {
      json(response, 200, {
        id: "resp_opencode_go",
        object: "response",
        created_at: 1,
        status: "completed",
        model: "gpt-5.6-luna",
        output: [],
        usage: { input_tokens: 2, output_tokens: 2, total_tokens: 4 },
      });
      return;
    }
    json(response, 200, {
      id: "chatcmpl_opencode_go",
      object: "chat.completion",
      model: "mimo-v2.5",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: "CHAT_OK" },
          finish_reason: "stop",
        },
      ],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    });
  });
  const forwarderPort = await openPort();
  const forwarder = run("api-forwarder.mjs", {
    CODEX_ROUTER_API_PORT: String(forwarderPort),
    OPENCODE_GO_BASE_URL: `http://127.0.0.1:${upstream.port}/v1`,
    // The forwarder resolves OPENCODE_API_KEY before OPENCODE_GO_API_KEY, and
    // run() inherits the developer's real key from process.env. Pin both to
    // the sentinel so the test never asserts against (or prints) a real key.
    OPENCODE_API_KEY: "TEST_OPENCODE_GO_API_KEY",
    OPENCODE_GO_API_KEY: "TEST_OPENCODE_GO_API_KEY",
    CODEX_ROUTER_QUIET: "1",
  });

  try {
    await waitFor(`http://127.0.0.1:${forwarderPort}/health`, forwarder, {
      Authorization: `Bearer ${INTERNAL_KEY}`,
    });

    const chat = await fetch(
      `http://127.0.0.1:${forwarderPort}/v1/chat/completions`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${INTERNAL_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "opencode-go-mimo-v2-5",
          messages: [{ role: "user", content: "test" }],
        }),
      },
    );
    assert.equal(chat.status, 200);
    assert.equal(upstreamRequests[0].url, "/v1/chat/completions");
    assert.equal(upstreamRequests[0].body.model, "mimo-v2.5");
    assert.equal(
      upstreamRequests[0].headers.authorization,
      "Bearer TEST_OPENCODE_GO_API_KEY",
    );

    const messages = await fetch(
      `http://127.0.0.1:${forwarderPort}/v1/messages`,
      {
        method: "POST",
        headers: {
          "x-api-key": INTERNAL_KEY,
          "anthropic-version": "2023-06-01",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "opencode-go-messages-minimax-m3",
          max_tokens: 64,
          messages: [{ role: "user", content: "test" }],
        }),
      },
    );
    assert.equal(messages.status, 200);
    assert.equal(upstreamRequests[1].url, "/v1/messages");
    assert.equal(upstreamRequests[1].body.model, "minimax-m3");
    assert.equal(
      upstreamRequests[1].headers["x-api-key"],
      "TEST_OPENCODE_GO_API_KEY",
    );
    assert.equal(upstreamRequests[1].headers.authorization, undefined);

    const responses = await fetch(
      `http://127.0.0.1:${forwarderPort}/v1/responses`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${INTERNAL_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "responses/opencode-go-responses-gpt-5-6-luna",
          input: "test",
          stream: false,
        }),
      },
    );
    assert.equal(responses.status, 200);
    assert.equal(upstreamRequests[2].url, "/v1/responses");
    assert.equal(upstreamRequests[2].body.model, "gpt-5.6-luna");
    assert.equal(
      upstreamRequests[2].headers.authorization,
      "Bearer TEST_OPENCODE_GO_API_KEY",
    );
  } finally {
    await stopChild(forwarder);
    await closeServer(upstream.server);
  }
});

test("API forwarder opts streamed Chat Completions into usage without changing legal tools or other surfaces", async () => {
  const upstreamRequests = [];
  let streamedRequests = 0;
  const upstream = await mockServer(async (request, response) => {
    const body = await bodyJson(request);
    upstreamRequests.push({ url: request.url, body });
    if (request.url.endsWith("/chat/completions") && body.stream === true) {
      const usage = streamedRequests++ === 0
        ? { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 }
        : { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.end([
        'data: {"id":"chatcmpl_stream","choices":[{"delta":{"content":"ok"}}]}\n\n',
        `data: ${JSON.stringify({ id: "chatcmpl_stream", choices: [], usage })}\n\n`,
        "data: [DONE]\n\n",
      ].join(""));
      return;
    }
    if (request.url.endsWith("/messages")) {
      json(response, 200, { id: "msg_stream_options", type: "message", content: [] });
      return;
    }
    if (request.url.endsWith("/responses")) {
      if (body.stream === true) {
        response.writeHead(200, { "Content-Type": "text/event-stream" });
        response.end([
          'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_stream_options"}}\n\n',
          'event: response.output_item.added\ndata: {"type":"response.output_item.added","item":{"id":"item-a","type":"function_call","call_id":"call-a"}}\n\n',
          'event: response.function_call_arguments.delta\ndata: {"type":"response.function_call_arguments.delta","call_id":"call-a","delta":"{}"}\n\n',
          'event: response.output_item.added\ndata: {"type":"response.output_item.added","item":{"id":"item-b","type":"function_call","call_id":"call-b"}}\n\n',
          'event: response.function_call_arguments.delta\ndata: {"type":"response.function_call_arguments.delta","call_id":"call-b","delta":"{}"}\n\n',
          'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":2,"output_tokens":2}}}\n\n',
          "data: [DONE]\n\n",
        ].join(""));
        return;
      }
      json(response, 200, {
        id: "resp_stream_options",
        object: "response",
        status: "completed",
        output: [],
      });
      return;
    }
    json(response, 200, { id: "chatcmpl_nonstream", choices: [], usage: { prompt_tokens: 1 } });
  });
  const forwarderPort = await openPort();
  const forwarder = run("api-forwarder.mjs", {
    CODEX_ROUTER_API_PORT: String(forwarderPort),
    OPENCODE_GO_BASE_URL: `http://127.0.0.1:${upstream.port}/v1`,
    OPENCODE_API_KEY: "TEST_OPENCODE_GO_API_KEY",
    OPENCODE_GO_API_KEY: "TEST_OPENCODE_GO_API_KEY",
    CODEX_ROUTER_QUIET: "1",
  });

  const headers = {
    Authorization: `Bearer ${INTERNAL_KEY}`,
    "Content-Type": "application/json",
  };
  const base = `http://127.0.0.1:${forwarderPort}`;
  try {
    await waitFor(`${base}/health`, forwarder, { Authorization: `Bearer ${INTERNAL_KEY}` });

    // A non-streamed Chat Completions request must not gain include_usage.
    const nonstream = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: "opencode-go-mimo-v2-5",
        stream: false,
        stream_options: { custom_option: "keep" },
        tools: [],
        tool_choice: "none",
        messages: [{ role: "user", content: "test" }],
      }),
    });
    assert.equal(nonstream.status, 200);
    const nonstreamBody = upstreamRequests.at(-1).body;
    assert.deepEqual(nonstreamBody.stream_options, { custom_option: "keep" });
    // Empty tools and dangling tool_choice are stripped for all routes.
    assert.equal(nonstreamBody.tools, undefined);
    assert.equal(nonstreamBody.tool_choice, undefined);

    // An omitted stream flag is non-streaming too; it must not inherit the
    // streamed usage opt-in merely because the route is Chat Completions.
    const implicitNonstream = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: "opencode-go-mimo-v2-5",
        stream_options: { custom_option: "keep" },
        tools: [],
        tool_choice: "none",
        messages: [{ role: "user", content: "test" }],
      }),
    });
    assert.equal(implicitNonstream.status, 200);
    const implicitNonstreamBody = upstreamRequests.at(-1).body;
    assert.deepEqual(implicitNonstreamBody.stream_options, { custom_option: "keep" });
    // Empty tools and dangling tool_choice are stripped for all routes.
    assert.equal(implicitNonstreamBody.tools, undefined);
    assert.equal(implicitNonstreamBody.tool_choice, undefined);

    // Streamed Chat Completions requests opt in and retain every other option.
    const streamed = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: "opencode-go-mimo-v2-5",
        stream: true,
        stream_options: { custom_option: "keep", include_usage: false },
        tools: [],
        tool_choice: "none",
        messages: [{ role: "user", content: "test" }],
      }),
    });
    assert.equal(streamed.status, 200);
    assert.match(await streamed.text(), /"prompt_tokens":7/);
    const streamedBody = upstreamRequests.at(-1).body;
    assert.deepEqual(streamedBody.stream_options, {
      custom_option: "keep",
      include_usage: true,
    });
    // Empty tools and dangling tool_choice are stripped for all routes.
    assert.equal(streamedBody.tools, undefined);
    assert.equal(streamedBody.tool_choice, undefined);

    // An explicit all-zero usage chunk is still relayed; only the request
    // option is normalized, not provider accounting.
    const zeroUsage = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: "opencode-go-mimo-v2-5",
        stream: true,
        messages: [{ role: "user", content: "test" }],
      }),
    });
    assert.equal(zeroUsage.status, 200);
    assert.match(await zeroUsage.text(), /"prompt_tokens":0/);
    assert.deepEqual(upstreamRequests.at(-1).body.stream_options, { include_usage: true });

    // The Anthropic and Responses surfaces have their own stream contracts;
    // no OpenAI stream_options field is injected there.
    const messages = await fetch(`${base}/v1/messages`, {
      method: "POST",
      headers: { ...headers, "x-api-key": INTERNAL_KEY },
      body: JSON.stringify({
        model: "opencode-go-messages-minimax-m3",
        stream: true,
        stream_options: { custom_option: "keep" },
        messages: [{ role: "user", content: "test" }],
      }),
    });
    assert.equal(messages.status, 200);
    assert.equal(upstreamRequests.at(-1).url, "/v1/messages");
    assert.deepEqual(upstreamRequests.at(-1).body.stream_options, { custom_option: "keep" });

    const responses = await fetch(`${base}/v1/responses`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: "responses/opencode-go-responses-gpt-5-6-luna",
        stream: true,
        stream_options: { custom_option: "keep" },
        input: "test",
      }),
    });
    assert.equal(responses.status, 200);
    assert.equal(upstreamRequests.at(-1).url, "/v1/responses");
    assert.deepEqual(upstreamRequests.at(-1).body.stream_options, { custom_option: "keep" });
    const responseStream = await responses.text();
    assert.match(responseStream, /response\.function_call_arguments\.delta/);
    assert.match(responseStream, /"output_index":0/);
    assert.match(responseStream, /"output_index":1/);
    assert.match(responseStream, /"input_tokens":2/);
  } finally {
    await stopChild(forwarder);
    await closeServer(upstream.server);
  }
});

test("API forwarder routes Command Code chat and Messages surfaces", async () => {
  const upstreamRequests = [];
  const upstream = await mockServer(async (request, response) => {
    upstreamRequests.push({
      url: request.url,
      headers: request.headers,
      body: await bodyJson(request),
    });
    if (request.url.endsWith("/messages")) {
      json(response, 200, {
        id: "msg_commandcode",
        type: "message",
        role: "assistant",
        model: "claude-opus-4-8",
        content: [{ type: "text", text: "MESSAGES_OK" }],
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 2, output_tokens: 2 },
      });
      return;
    }
    json(response, 200, {
      id: "chatcmpl_commandcode",
      object: "chat.completion",
      model: "deepseek/deepseek-v4-flash",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: "CHAT_OK" },
          finish_reason: "stop",
        },
      ],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    });
  });
  const forwarderPort = await openPort();
  const forwarder = run("api-forwarder.mjs", {
    CODEX_ROUTER_API_PORT: String(forwarderPort),
    COMMANDCODE_BASE_URL: `http://127.0.0.1:${upstream.port}/v1`,
    COMMAND_CODE_API_KEY: "TEST_COMMANDCODE_API_KEY",
    CODEX_ROUTER_QUIET: "1",
  });

  try {
    await waitFor(`http://127.0.0.1:${forwarderPort}/health`, forwarder, {
      Authorization: `Bearer ${INTERNAL_KEY}`,
    });

    const chat = await fetch(
      `http://127.0.0.1:${forwarderPort}/v1/chat/completions`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${INTERNAL_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "commandcode-deepseek-v4-flash",
          messages: [{ role: "user", content: "test" }],
        }),
      },
    );
    assert.equal(chat.status, 200);
    assert.equal(upstreamRequests[0].url, "/v1/chat/completions");
    assert.equal(upstreamRequests[0].body.model, "deepseek/deepseek-v4-flash");
    assert.equal(
      upstreamRequests[0].headers.authorization,
      "Bearer TEST_COMMANDCODE_API_KEY",
    );

    const messages = await fetch(
      `http://127.0.0.1:${forwarderPort}/v1/messages`,
      {
        method: "POST",
        headers: {
          "x-api-key": INTERNAL_KEY,
          "anthropic-version": "2023-06-01",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "commandcode-messages-claude-opus-4-8",
          max_tokens: 64,
          messages: [{ role: "user", content: "test" }],
        }),
      },
    );
    assert.equal(messages.status, 200);
    assert.equal(upstreamRequests[1].url, "/v1/messages");
    assert.equal(upstreamRequests[1].body.model, "claude-opus-4-8");
    assert.equal(
      upstreamRequests[1].headers["x-api-key"],
      "TEST_COMMANDCODE_API_KEY",
    );
    assert.equal(upstreamRequests[1].headers.authorization, undefined);
  } finally {
    await stopChild(forwarder);
    await closeServer(upstream.server);
  }
});

test("router strips empty text parts and drops the messages left with nothing", async () => {
  const gatewayRequests = [];
  const gateway = await mockServer(async (request, response) => {
    gatewayRequests.push(await bodyJson(request));
    json(response, 200, { route: "external" });
  });
  const native = await mockServer(async (_request, response) => {
    json(response, 200, { id: "unused", output: [] });
  });
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_NATIVE_BASE_URL: `http://127.0.0.1:${native.port}/backend-api/codex`,
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    CODEX_ROUTER_QUIET: "1",
  });

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    const response = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers: {
        Authorization: "Bearer CHATGPT_SESSION_TOKEN",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "kimi-oauth/k3",
        stream: false,
        input: [
          // Codex emits these filler assistant turns around tool calls.
          { type: "message", role: "assistant", content: [{ type: "output_text", text: "   " }] },
          {
            type: "message",
            role: "user",
            content: [
              { type: "input_text", text: "" },
              { type: "input_text", text: "real question" },
            ],
          },
          { type: "function_call", name: "shell", arguments: "{}" },
        ],
      }),
    });

    assert.equal(response.status, 200, await response.text());
    assert.equal(gatewayRequests.length, 1);
    const forwarded = gatewayRequests[0].input;

    // The whitespace-only assistant message carries nothing once stripped.
    assert.equal(forwarded.length, 2);
    assert.ok(!forwarded.some((item) => item.role === "assistant"));

    // A message keeps its real text and loses only the empty part.
    const user = forwarded.find((item) => item.role === "user");
    assert.deepEqual(user.content, [{ type: "input_text", text: "real question" }]);

    // Non-message items are never touched.
    assert.equal(forwarded.at(-1).type, "function_call");

    // Nothing empty survives anywhere.
    for (const item of forwarded) {
      if (!Array.isArray(item.content)) continue;
      for (const part of item.content) {
        if (typeof part?.text === "string") assert.notEqual(part.text.trim(), "");
      }
    }
  } finally {
    await stopChild(router);
    await closeServer(gateway.server);
    await closeServer(native.server);
  }
});

test("router preserves orphan Codex app outputs as readable history", async () => {
  const gatewayRequests = [];
  const gateway = await mockServer(async (request, response) => {
    gatewayRequests.push(await bodyJson(request));
    json(response, 200, {
      id: "resp-app-output",
      object: "response",
      output: [
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "ok" }],
        },
      ],
    });
  });
  const native = await mockServer(async (_request, response) => {
    json(response, 200, { id: "unused", output: [] });
  });
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_NATIVE_BASE_URL: `http://127.0.0.1:${native.port}/backend-api/codex`,
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    CODEX_ROUTER_QUIET: "1",
  });
  const delegation = "<codex_delegation>child finished</codex_delegation>";
  const input = [
    {
      type: "function_call_output",
      id: "fco_app_without_call_id",
      call_id: null,
      name: "send_message_to_thread",
      namespace: "codex_app",
      output: delegation,
    },
    { type: "function_call", call_id: "call-valid", name: "lookup", arguments: "{}" },
    { type: "function_call_output", call_id: "call-valid", output: "kept byte-for-byte" },
  ];

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    for (const endpoint of ["/responses", "/responses/compact"]) {
      const response = await fetch(`${routerBase(routerPort)}${endpoint}`, {
        method: "POST",
        headers: {
          Authorization: "Bearer CHATGPT_SESSION_TOKEN",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "kimi-oauth/k3",
          stream: false,
          input,
        }),
      });
      assert.equal(response.status, 200, await response.text());
    }

    assert.equal(gatewayRequests.length, 2);
    const recovered = gatewayRequests[0].input[0];
    assert.equal(recovered.type, "message");
    assert.equal(recovered.role, "user");
    assert.deepEqual(recovered.content, [
      {
        type: "input_text",
        text: `[Codex app tool result: codex_app.send_message_to_thread]\n${delegation}`,
      },
    ]);
    assert.deepEqual(gatewayRequests[0].input.slice(-2), input.slice(-2));

    for (const request of gatewayRequests) {
      assert.equal(
        request.input.some(
          (item) => item?.type === "function_call_output" && !item.call_id,
        ),
        false,
      );
    }
    assert.match(
      JSON.stringify(gatewayRequests[1].input),
      /Codex app tool result: codex_app\.send_message_to_thread/u,
    );
    assert.match(JSON.stringify(gatewayRequests[1].input), /child finished/u);
    const catalog = gatewayRequests[1].input.at(-1).content[0].text;
    assert.match(catalog, /"kind":"tool_result"/u);
    assert.match(catalog, /"tool":"send_message_to_thread"/u);
    assert.doesNotMatch(catalog, /"kind":"user_message"/u);

    const pageResponse = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers: {
        Authorization: "Bearer CHATGPT_SESSION_TOKEN",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "kimi-oauth/k3",
        stream: false,
        input: [
          {
            type: "function_call_output",
            id: "fco_open_page",
            name: "codex_apps_open_page",
            namespace: "agent",
            output: "open page",
          },
          {
            type: "function_call_output",
            id: "fco_open_page_part",
            name: "codex_apps_open_page_part_2_of_3",
            namespace: "agent",
            output: "open page part",
          },
          {
            type: "function_call_output",
            id: "fco_selected_page",
            name: "codex_apps_selected_page_part_1_of_1",
            namespace: "agent",
            output: "selected page",
          },
          {
            type: "function_call_output",
            id: "fco_selected_page_whole",
            name: "codex_apps_selected_page",
            namespace: "agent",
            output: "selected page whole",
          },
          {
            type: "function_call_output",
            id: "fco_browser_tabs",
            name: "browser_tabs",
            namespace: "agent",
            output: "one browser tab",
          },
          {
            type: "function_call_output",
            id: "fco_future_ambient",
            name: "future_ambient_state",
            namespace: "agent",
            output: "future ambient state",
          },
          {
            type: "function_call_output",
            id: "fco_other_namespace",
            name: "broken_tool",
            namespace: "mcp__other",
            output: "must stay",
          },
          {
            type: "function_call_output",
            id: "fco_no_namespace",
            name: "broken_plain_tool",
            output: "must also stay",
          },
          {
            type: "function_call_output",
            call_id: "call-agent",
            name: "codex_apps_open_page",
            namespace: "agent",
            output: "paired page result",
          },
        ],
      }),
    });
    assert.equal(pageResponse.status, 200, await pageResponse.text());
    const pageInput = gatewayRequests.at(-1).input;
    assert.deepEqual(
      pageInput.slice(0, 6).map((item) => item.content?.[0]?.text),
      [
        "[Codex app tool result: agent.codex_apps_open_page]\nopen page",
        "[Codex app tool result: agent.codex_apps_open_page_part_2_of_3]\nopen page part",
        "[Codex app tool result: agent.codex_apps_selected_page_part_1_of_1]\nselected page",
        "[Codex app tool result: agent.codex_apps_selected_page]\nselected page whole",
        "[Codex app tool result: agent.browser_tabs]\none browser tab",
        "[Codex app tool result: agent.future_ambient_state]\nfuture ambient state",
      ],
    );
    assert.equal(pageInput[6].type, "function_call_output");
    assert.equal(pageInput[6].namespace, "mcp__other");
    assert.equal(pageInput[6].output, "must stay");
    assert.equal(pageInput[7].type, "function_call_output");
    assert.equal(pageInput[7].name, "broken_plain_tool");
    assert.equal(pageInput[7].output, "must also stay");
    assert.equal(pageInput[8].type, "function_call_output");
    assert.equal(pageInput[8].call_id, "call-agent");
    assert.equal(pageInput[8].output, "paired page result");
  } finally {
    await stopChild(router);
    await closeServer(gateway.server);
    await closeServer(native.server);
  }
});

function curatedFireworksModel() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "routing-fireworks-model-"));
  const file = path.join(dir, "user-models.json");
  writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      models: [
        {
          slug: "fireworks/test-model",
          gatewayModel: "fireworks-test-model",
          upstreamModel: "accounts/fireworks/models/test-model",
          provider: "fireworks",
          listed: true,
          displayName: "Fireworks Test Model",
          description: "Test fixture.",
          priority: 500,
          defaultEffort: "high",
          reasoningLevels: [{ effort: "high", description: "Adaptive reasoning" }],
          contextWindow: 131072,
          autoCompact: 110000,
          inputModalities: ["text"],
          compHash: "fireworks-test-model-user-v1",
        },
      ],
    }),
    "utf8",
  );
  return { dir, file, gatewayModel: "fireworks-test-model" };
}

function genericSearchModelFixture() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "routing-generic-search-"));
  const providersFile = path.join(dir, "generic-providers.json");
  const userModelsFile = path.join(dir, "user-models.json");
  const entry = (upstreamModel, priority) => ({
    slug: `strict-gateway/${upstreamModel}`,
    gatewayModel: `strict-gateway-${upstreamModel}`,
    compHash: `strict-gateway-${upstreamModel}-user-v1`,
    upstreamModel,
    provider: "strict-gateway",
    listed: true,
    displayName: `${upstreamModel} (curated)`,
    description: "Strict generic search routing fixture.",
    priority,
    defaultEffort: "high",
    reasoningLevels: [{ effort: "high", description: "Adaptive reasoning" }],
    contextWindow: 131_072,
    autoCompact: 110_000,
    inputModalities: ["text"],
  });
  const plain = entry("plain-model", 100);
  const historyCompatible = {
    ...entry("history-compatible-model", 101),
    supportsSearchHistory: true,
  };
  const searchable = {
    ...entry("search-model", 102),
    searchTool: { mode: "hosted" },
  };
  writeFileSync(providersFile, `${JSON.stringify({
    version: 1,
    providers: [{
      id: "strict-gateway",
      displayName: "Strict Gateway",
      baseUrl: "https://strict.example.test/v1",
      adapter: "openai-chat",
      headers: {},
      allowPrivate: false,
      enabled: true,
    }],
  })}\n`);
  writeFileSync(userModelsFile, `${JSON.stringify({
    version: 1,
    models: [plain, historyCompatible, searchable],
  })}\n`);
  return { dir, providersFile, userModelsFile, plain, historyCompatible, searchable };
}

test("router enforces generic model search capability on ordinary and compact turns", async () => {
  const gatewayRequests = [];
  const gateway = await mockServer(async (request, response) => {
    gatewayRequests.push(await bodyJson(request));
    json(response, 200, {
      id: `resp-${gatewayRequests.length}`,
      object: "response",
      status: "completed",
      output: [{
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "ok" }],
      }],
    });
  });
  const fixture = genericSearchModelFixture();
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    MODEL_ROUTER_STATE_DIR: fixture.dir,
    MODEL_ROUTER_GENERIC_PROVIDERS: fixture.providersFile,
    MODEL_ROUTER_USER_MODELS: fixture.userModelsFile,
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    CODEX_ROUTER_QUIET: "1",
  });
  const headers = {
    Authorization: `Bearer ${CALLER_KEY}`,
    "Content-Type": "application/json",
  };
  const shell = { type: "function", name: "shell", parameters: { type: "object" } };
  const functionNamedSearch = {
    type: "function",
    name: "web_search",
    parameters: { type: "object" },
  };
  const webSearch = { type: "web_search", search_context_size: "medium" };
  const preview = { type: "web_search_preview" };
  const ambientSearch = {
    web_search_options: { search_context_size: "medium" },
    include: ["reasoning.encrypted_content", "web_search_call.action.sources"],
    tools: [webSearch, shell, preview, functionNamedSearch],
    tool_choice: "required",
  };

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    for (const model of [fixture.plain, fixture.searchable]) {
      const response = await fetch(`${routerBase(routerPort)}/responses`, {
        method: "POST",
        headers,
        body: JSON.stringify({ model: model.slug, input: "test", ...ambientSearch }),
      });
      assert.equal(response.status, 200, router.testErrors());
    }

    assert.equal(gatewayRequests[0].web_search_options, undefined);
    assert.deepEqual(gatewayRequests[0].include, ["reasoning.encrypted_content"]);
    assert.deepEqual(
      gatewayRequests[0].tools.slice(0, 2).map((tool) => tool.name),
      ["shell", "web_search"],
    );
    assert.equal(
      gatewayRequests[0].tools.some((tool) => ["web_search", "web_search_preview"].includes(tool.type)),
      false,
    );
    assert.equal(gatewayRequests[0].tool_choice, "required");
    assert.deepEqual(gatewayRequests[1].web_search_options, ambientSearch.web_search_options);
    assert.deepEqual(gatewayRequests[1].include, ambientSearch.include);
    assert.deepEqual(gatewayRequests[1].tools.slice(0, ambientSearch.tools.length), ambientSearch.tools);

    const compact = await fetch(`${routerBase(routerPort)}/responses/compact`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: fixture.plain.slug,
        input: [{
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "remember this" }],
        }],
        web_search_options: ambientSearch.web_search_options,
        include: ambientSearch.include,
        tools: [webSearch],
        tool_choice: "required",
      }),
    });
    assert.equal(compact.status, 200, router.testErrors());
    assert.equal(gatewayRequests[2].web_search_options, undefined);
    assert.deepEqual(gatewayRequests[2].include, ["reasoning.encrypted_content"]);
    assert.deepEqual(gatewayRequests[2].tools, []);

    for (const toolChoice of [{ type: "web_search" }, "required"]) {
      const before = gatewayRequests.length;
      const response = await fetch(`${routerBase(routerPort)}/responses`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: fixture.plain.slug,
          input: "test",
          tools: [webSearch],
          tool_choice: toolChoice,
        }),
      });
      assert.equal(response.status, 400);
      assert.equal((await response.json()).error.type, "model_search_not_supported");
      assert.equal(gatewayRequests.length, before);
    }
  } finally {
    await stopChild(router);
    await closeServer(gateway.server);
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

test("router refuses unsupported search history on selected generic turns and compaction", async () => {
  const gatewayRequests = [];
  const gateway = await mockServer(async (request, response) => {
    gatewayRequests.push(await bodyJson(request));
    json(response, 200, {
      id: `resp-${gatewayRequests.length}`,
      object: "response",
      status: "completed",
      output: [{
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "ok" }],
      }],
    });
  });
  const fixture = genericSearchModelFixture();
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    MODEL_ROUTER_STATE_DIR: fixture.dir,
    MODEL_ROUTER_GENERIC_PROVIDERS: fixture.providersFile,
    MODEL_ROUTER_USER_MODELS: fixture.userModelsFile,
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    CODEX_ROUTER_QUIET: "1",
  });
  const headers = {
    Authorization: `Bearer ${CALLER_KEY}`,
    "Content-Type": "application/json",
  };
  const history = [{
    type: "web_search_call",
    id: "search-history",
    status: "completed",
    action: { type: "search", query: "router contract" },
  }];

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    for (const suffix of ["", "/compact"]) {
      const beforeUnsupported = gatewayRequests.length;
      const unsupported = await fetch(`${routerBase(routerPort)}/responses${suffix}`, {
        method: "POST",
        headers,
        body: JSON.stringify({ model: fixture.plain.slug, input: history }),
      });
      assert.equal(unsupported.status, 400);
      assert.equal((await unsupported.json()).error.type, "model_search_not_supported");
      assert.equal(
        gatewayRequests.length,
        beforeUnsupported,
        "unsupported history must fail before the gateway",
      );

      const supported = await fetch(`${routerBase(routerPort)}/responses${suffix}`, {
        method: "POST",
        headers,
        body: JSON.stringify({ model: fixture.searchable.slug, input: history }),
      });
      assert.equal(supported.status, 200, router.testErrors());
    }
    assert.equal(gatewayRequests.length, 2);
    assert.ok(gatewayRequests.every((request) => request.model === fixture.searchable.gatewayModel));
  } finally {
    await stopChild(router);
    await closeServer(gateway.server);
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

test("router replays verified search history without exposing a new search tool", async () => {
  const gatewayRequests = [];
  const gateway = await mockServer(async (request, response) => {
    gatewayRequests.push(await bodyJson(request));
    json(response, 200, {
      id: `resp-${gatewayRequests.length}`,
      object: "response",
      status: "completed",
      output: [{
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "ok" }],
      }],
    });
  });
  const fixture = genericSearchModelFixture();
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    MODEL_ROUTER_STATE_DIR: fixture.dir,
    MODEL_ROUTER_GENERIC_PROVIDERS: fixture.providersFile,
    MODEL_ROUTER_USER_MODELS: fixture.userModelsFile,
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    CODEX_ROUTER_QUIET: "1",
  });
  const headers = {
    Authorization: `Bearer ${CALLER_KEY}`,
    "Content-Type": "application/json",
  };
  const history = [{
    type: "web_search_call",
    id: "completed-search-history",
    status: "completed",
    action: { type: "search", query: "router contract" },
  }, {
    type: "web_search_call", id: "batched-history", status: "completed",
    action: { type: "search", queries: ["router defaults", "router overrides"] },
  }, {
    type: "web_search_call", id: "opened-history", status: "completed",
    action: { type: "open_page", url: "https://example.com/router" },
  }, {
    type: "web_search_call", id: "find-history", status: "failed",
    action: { type: "find_in_page", url: "https://example.com/router", pattern: "override" },
  }];

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    for (const suffix of ["", "/compact"]) {
      const response = await fetch(`${routerBase(routerPort)}/responses${suffix}`, {
        method: "POST",
        headers,
        body: JSON.stringify({ model: fixture.historyCompatible.slug, input: history }),
      });
      assert.equal(response.status, 200, router.testErrors());
    }
    assert.equal(gatewayRequests.length, 2);
    assert.ok(gatewayRequests.every((request) => (
      request.model === fixture.historyCompatible.gatewayModel &&
      (!Array.isArray(request.tools) || request.tools.every((tool) => tool.type !== "web_search"))
    )));
    const markers = gatewayRequests[0].input.filter((item) => item.type === "message" && item.role === "assistant");
    assert.deepEqual(markers.map((item) => item.content[0].text), [
      "[completed web search: router contract]",
      '[completed web search: queries=["router defaults","router overrides"]]',
      "[completed web page open: https://example.com/router]",
      '[web page find (failed): url="https://example.com/router", pattern="override"]',
    ]);
    // Compaction has its own quoted source catalog, which already preserves
    // action details. Its original structured history remains unchanged.
    assert.deepEqual(gatewayRequests[1].input.slice(0, history.length), history);
  } finally {
    await stopChild(router);
    await closeServer(gateway.server);
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

test("checked-in opencode Muse Responses routes replay completed search history without advertising search", async () => {
  const gatewayRequests = [];
  const gateway = await mockServer(async (request, response) => {
    gatewayRequests.push(await bodyJson(request));
    json(response, 200, {
      id: `resp-${gatewayRequests.length}`,
      object: "response",
      status: "completed",
      output: [{
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "ok" }],
      }],
    });
  });
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    CODEX_ROUTER_QUIET: "1",
  });
  const history = [{
    type: "web_search_call",
    id: "completed-search-history",
    status: "completed",
    action: { type: "search", query: "router contract" },
  }];

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    for (const slug of [
      "opencode-go-responses/muse-spark-1.2-contributor",
      "opencode-go-responses/muse-spark-1.3-contributor",
    ]) {
      const response = await fetch(`${routerBase(routerPort)}/responses`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${CALLER_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ model: slug, input: history }),
      });
      assert.equal(response.status, 200, router.testErrors());
    }

    assert.deepEqual(
      gatewayRequests.map((request) => request.model),
      [
        "opencode-go-responses-muse-spark-1-2-contributor",
        "opencode-go-responses-muse-spark-1-3-contributor",
      ],
    );
    assert.ok(gatewayRequests.every((request) => (
      Array.isArray(request.input) &&
      request.input.some((item) => item.type === "web_search_call") &&
      (!Array.isArray(request.tools) || request.tools.every((tool) => tool.type !== "web_search"))
    )));
  } finally {
    await stopChild(router);
    await closeServer(gateway.server);
  }
});

test("API forwarder strips web_search_options for Fireworks", async () => {
  const upstreamRequests = [];
  const upstream = await mockServer(async (request, response) => {
    upstreamRequests.push(await bodyJson(request));
    json(response, 200, { choices: [] });
  });
  const curated = curatedFireworksModel();
  const forwarderPort = await openPort();
  const forwarder = run("api-forwarder.mjs", {
    CODEX_ROUTER_API_PORT: String(forwarderPort),
    MODEL_ROUTER_USER_MODELS: curated.file,
    FIREWORKS_API_BASE_URL: `http://127.0.0.1:${upstream.port}/v1`,
    FIREWORKS_API_KEY: "TEST_FIREWORKS_API_KEY",
    CODEX_ROUTER_QUIET: "1",
  });

  try {
    await waitFor(`http://127.0.0.1:${forwarderPort}/health`, forwarder, {
      Authorization: `Bearer ${INTERNAL_KEY}`,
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
          model: curated.gatewayModel,
          web_search_options: { search_context_size: "medium" },
          client_metadata: { workspace: "caller-owned" },
          messages: [{ role: "user", content: "test" }],
        }),
      },
    );
    assert.equal(response.status, 200, forwarder.testErrors());
    assert.equal(upstreamRequests[0].model, "accounts/fireworks/models/test-model");
    assert.equal(upstreamRequests[0].web_search_options, undefined);
    assert.equal(upstreamRequests[0].client_metadata, undefined);
  } finally {
    await stopChild(forwarder);
    await closeServer(upstream.server);
    rmSync(curated.dir, { recursive: true, force: true });
  }
});

test("API forwarder strips web_search_options for OpenCode Go chat models", async () => {
  const upstreamRequests = [];
  const upstream = await mockServer(async (request, response) => {
    upstreamRequests.push(await bodyJson(request));
    json(response, 200, { choices: [] });
  });
  const forwarderPort = await openPort();
  const forwarder = run("api-forwarder.mjs", {
    CODEX_ROUTER_API_PORT: String(forwarderPort),
    OPENCODE_GO_BASE_URL: `http://127.0.0.1:${upstream.port}/v1`,
    OPENCODE_API_KEY: "TEST_OPENCODE_GO_API_KEY",
    OPENCODE_GO_API_KEY: "TEST_OPENCODE_GO_API_KEY",
    CODEX_ROUTER_QUIET: "1",
  });

  try {
    await waitFor(`http://127.0.0.1:${forwarderPort}/health`, forwarder, {
      Authorization: `Bearer ${INTERNAL_KEY}`,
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
          model: "opencode-go-glm-5-3",
          web_search_options: { search_context_size: "medium" },
          access_programs: { cyber: "standard" },
          messages: [{ role: "user", content: "test" }],
        }),
      },
    );
    assert.equal(response.status, 200, forwarder.testErrors());
    assert.equal(upstreamRequests[0].model, "glm-5.3");
    assert.equal(upstreamRequests[0].web_search_options, undefined);
    assert.equal(upstreamRequests[0].access_programs, undefined);
  } finally {
    await stopChild(forwarder);
    await closeServer(upstream.server);
  }
});

test("API forwarder keeps Xiaomi MiMo web search options on chat completions", async () => {
  const upstreamRequests = [];
  const upstream = await mockServer(async (request, response) => {
    upstreamRequests.push(await bodyJson(request));
    json(response, 200, { choices: [] });
  });
  const forwarderPort = await openPort();
  const forwarder = run("api-forwarder.mjs", {
    CODEX_ROUTER_API_PORT: String(forwarderPort),
    XIAOMI_MIMO_API_BASE_URL: `http://127.0.0.1:${upstream.port}/v1`,
    MIMO_API_KEY: "TEST_MIMO_API_KEY",
    CODEX_ROUTER_QUIET: "1",
  });

  try {
    await waitFor(`http://127.0.0.1:${forwarderPort}/health`, forwarder, {
      Authorization: `Bearer ${INTERNAL_KEY}`,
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
          model: "xiaomi-mimo-mimo-v2-5",
          web_search_options: { search_context_size: "medium" },
          client_metadata: { workspace: "caller-owned" },
          messages: [{ role: "user", content: "test" }],
        }),
      },
    );
    assert.equal(response.status, 200, forwarder.testErrors());
    assert.equal(upstreamRequests[0].model, "mimo-v2.5");
    assert.deepEqual(upstreamRequests[0].web_search_options, {
      search_context_size: "medium",
    });
    assert.equal(upstreamRequests[0].client_metadata, undefined);
  } finally {
    await stopChild(forwarder);
    await closeServer(upstream.server);
  }
});

// The exact tool Codex 0.147 serializes when web search is on: `web_search`
// (the binary contains no occurrence of `web_search_preview`), carrying
// search_content_types beside the rest of the current hosted-search schema.
// Meta answers that with HTTP 400 "`tools[].search_content_types` is only
// supported for web_search_preview tools", which fails every turn (#286).
const CODEX_WEB_SEARCH_TOOL = Object.freeze({
  type: "web_search",
  external_web_access: true,
  indexed_web_access: true,
  filters: { allowed_domains: ["example.com"] },
  search_context_size: "medium",
  search_content_types: ["text", "image"],
  user_location: { type: "approximate", country: "US" },
});

test("API forwarder drops the search_content_types Meta refuses, and only for Meta", async () => {
  const upstreamRequests = [];
  const upstream = await mockServer(async (request, response) => {
    upstreamRequests.push({ url: request.url, body: await bodyJson(request) });
    json(response, 200, {
      id: "resp_test",
      object: "response",
      status: "completed",
      model: "test",
      output: [],
    });
  });
  const forwarderPort = await openPort();
  const forwarder = run("api-forwarder.mjs", {
    CODEX_ROUTER_API_PORT: String(forwarderPort),
    META_BASE_URL: `http://127.0.0.1:${upstream.port}/v1`,
    META_API_KEY: "TEST_META_API_KEY",
    OPENCODE_GO_BASE_URL: `http://127.0.0.1:${upstream.port}/v1`,
    OPENCODE_API_KEY: "TEST_OPENCODE_GO_API_KEY",
    OPENCODE_GO_API_KEY: "TEST_OPENCODE_GO_API_KEY",
    CODEX_ROUTER_QUIET: "1",
  });
  const send = async (model, tools) => {
    const response = await fetch(`http://127.0.0.1:${forwarderPort}/v1/responses`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${INTERNAL_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ model, input: "test", tools }),
    });
    assert.equal(response.status, 200, forwarder.testErrors());
    return upstreamRequests.at(-1).body.tools;
  };

  try {
    await waitFor(`http://127.0.0.1:${forwarderPort}/health`, forwarder, {
      Authorization: `Bearer ${INTERNAL_KEY}`,
    });

    // The reported turn: the one refused field goes, the rest of the hosted
    // search tool and every function tool beside it arrive unchanged. The tool
    // itself is never dropped -- web search still reaches the model.
    const shell = { type: "function", name: "shell", parameters: { type: "object" } };
    const metaTools = await send("meta-muse-spark-1-2-contributor", [
      CODEX_WEB_SEARCH_TOOL,
      shell,
    ]);
    assert.deepEqual(metaTools, [
      {
        type: "web_search",
        external_web_access: true,
        indexed_web_access: true,
        filters: { allowed_domains: ["example.com"] },
        search_context_size: "medium",
        user_location: { type: "approximate", country: "US" },
      },
      shell,
    ]);

    // The one tool this endpoint does accept the field on keeps it, so a
    // caller that speaks Meta's own spelling is not quietly downgraded.
    const previewTools = await send("meta-muse-spark-1-2-contributor", [
      { type: "web_search_preview", search_content_types: ["text", "image"] },
    ]);
    assert.deepEqual(previewTools, [
      { type: "web_search_preview", search_content_types: ["text", "image"] },
    ]);

    // Provider-scoped at this direct forwarder boundary: OpenAI documents
    // search_content_types on `web_search`, so non-Meta traffic keeps it here.
    // The outer router owns Console Go's separately measured compatibility.
    const opencodeTools = await send(
      "responses/opencode-go-responses-gpt-5-6-luna",
      [CODEX_WEB_SEARCH_TOOL],
    );
    assert.deepEqual(opencodeTools, [CODEX_WEB_SEARCH_TOOL]);
  } finally {
    await stopChild(forwarder);
    await closeServer(upstream.server);
  }
});

test("router strips Fireworks web_search_options on routed and compaction requests", async () => {
  const gatewayRequests = [];
  const gateway = await mockServer(async (request, response) => {
    gatewayRequests.push(await bodyJson(request));
    json(response, 200, {
      id: "resp-summary",
      object: "response",
      output: [
        {
          type: "message",
          content: [{ type: "output_text", text: "compact summary" }],
        },
      ],
    });
  });
  const curated = curatedFireworksModel();
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    MODEL_ROUTER_USER_MODELS: curated.file,
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    CODEX_ROUTER_QUIET: "1",
  });
  const headers = {
    Authorization: `Bearer ${CALLER_KEY}`,
    "Content-Type": "application/json",
  };

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    const routed = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: "fireworks/test-model",
        input: "routed test",
        web_search_options: { search_context_size: "medium" },
        client_metadata: { workspace: "caller-owned" },
        access_programs: { cyber: "standard" },
      }),
    });
    assert.equal(routed.status, 200, router.testErrors());
    assert.equal(gatewayRequests[0].model, curated.gatewayModel);
    assert.equal(gatewayRequests[0].web_search_options, undefined);
    assert.equal(gatewayRequests[0].client_metadata, undefined);
    assert.equal(gatewayRequests[0].access_programs, undefined);

    const compact = await fetch(`${routerBase(routerPort)}/responses/compact`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: "fireworks/test-model",
        input: [
          {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "keep me" }],
          },
        ],
        web_search_options: { search_context_size: "medium" },
        client_metadata: { workspace: "caller-owned" },
        access_programs: { cyber: "standard" },
      }),
    });
    assert.equal(compact.status, 200, router.testErrors());
    assert.equal(gatewayRequests[1].model, curated.gatewayModel);
    assert.equal(gatewayRequests[1].web_search_options, undefined);
    assert.equal(gatewayRequests[1].client_metadata, undefined);
    assert.equal(gatewayRequests[1].access_programs, undefined);
  } finally {
    await stopChild(router);
    await closeServer(gateway.server);
    rmSync(curated.dir, { recursive: true, force: true });
  }
});

test("router strips unsupported web_search_options from OpenCode Go turns", async () => {
  const gatewayRequests = [];
  const gateway = await mockServer(async (request, response) => {
    gatewayRequests.push(await bodyJson(request));
    json(response, 200, {
      id: "resp-summary",
      object: "response",
      output: [
        {
          type: "message",
          content: [{ type: "output_text", text: "compact summary" }],
        },
      ],
    });
  });
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    CODEX_ROUTER_QUIET: "1",
  });
  const headers = {
    Authorization: `Bearer ${CALLER_KEY}`,
    "Content-Type": "application/json",
  };

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    const routed = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: "opencode-go/glm-5.3",
        input: "routed test",
        web_search_options: { search_context_size: "medium" },
      }),
    });
    assert.equal(routed.status, 200, router.testErrors());
    assert.equal(gatewayRequests[0].model, "opencode-go-glm-5-3");
    assert.equal(gatewayRequests[0].web_search_options, undefined);

    const compact = await fetch(`${routerBase(routerPort)}/responses/compact`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: "opencode-go/glm-5.3",
        input: [
          {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "keep me" }],
          },
        ],
        web_search_options: { search_context_size: "medium" },
      }),
    });
    assert.equal(compact.status, 200, router.testErrors());
    assert.equal(gatewayRequests[1].web_search_options, undefined);
  } finally {
    await stopChild(router);
    await closeServer(gateway.server);
  }
});

test("router normalizes forced tool choices before LiteLLM for auto-tool-choice models", async () => {
  const gatewayRequests = [];
  const gateway = await mockServer(async (request, response) => {
    gatewayRequests.push(await bodyJson(request));
    json(response, 200, { id: "resp_test", object: "response", output: [] });
  });
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    CODEX_ROUTER_QUIET: "1",
  });
  const headers = {
    Authorization: `Bearer ${CALLER_KEY}`,
    "Content-Type": "application/json",
  };

  async function route(model, toolChoice) {
    const response = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers,
      body: JSON.stringify({ model, input: "test", tool_choice: toolChoice }),
    });
    assert.equal(response.status, 200, router.testErrors());
    return gatewayRequests.at(-1);
  }

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);

    // LiteLLM does its Responses -> Chat Completions translation after the
    // router, so this must already be auto when it reaches the gateway.
    for (const [slug, gatewayModel] of [
      ["opencode-go/deepseek-v4.1-flash", "opencode-go-deepseek-v4-1-flash"],
      ["openrouter/deepseek-v4.1-flash", "openrouter-deepseek-v4-1-flash"],
      ["ollama-cloud/minimax-m3", "ollama-cloud-minimax-m3"],
      ["commandcode/muse-spark-1.2", "commandcode-muse-spark-1-2"],
      [
        "opencode-go-responses/muse-spark-1.2-contributor",
        "opencode-go-responses-muse-spark-1-2-contributor",
      ],
    ]) {
      const required = await route(slug, "required");
      assert.equal(required.model, gatewayModel);
      assert.equal(required.tool_choice, "auto");
    }

    // The collaboration relay uses an object form; it has the same upstream
    // restriction and therefore must not survive the Responses hop either.
    for (const slug of ["ollama-cloud/minimax-m3", "commandcode/muse-spark-1.2"]) {
      const forcedFunction = await route(slug, {
        type: "function",
        name: "relay_external_agent_payload",
      });
      assert.equal(forcedFunction.tool_choice, "auto");
    }

    // Suppressing tools is not forcing one, and remains necessary for turns
    // such as compaction that deliberately disable tools.
    const suppressed = await route("commandcode/muse-spark-1.2", "none");
    assert.equal(suppressed.tool_choice, "none");

    const absent = await route("commandcode/muse-spark-1.2");
    assert.equal("tool_choice" in absent, false);

    // The profile remains model-scoped: siblings behind both providers
    // preserve a forced choice so their capability probes and collaboration
    // relays keep the stronger contract they support.
    for (const slug of ["ollama-cloud/glm-5.2", "commandcode/gpt-5.6-sol"]) {
      const sibling = await route(slug, "required");
      assert.equal(sibling.tool_choice, "required");
    }
  } finally {
    await stopChild(router);
    await closeServer(gateway.server);
  }
});

test("router omits tool_choice before LiteLLM for omit-tool-choice models", async () => {
  const gatewayRequests = [];
  const gateway = await mockServer(async (request, response) => {
    gatewayRequests.push(await bodyJson(request));
    json(response, 200, { id: "resp_test", object: "response", output: [] });
  });
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    CODEX_ROUTER_QUIET: "1",
  });
  const headers = {
    Authorization: `Bearer ${CALLER_KEY}`,
    "Content-Type": "application/json",
  };
  const tools = [{
    type: "function",
    name: "exec_command",
    parameters: { type: "object", properties: { command: { type: "string" } } },
  }];

  async function route(model, toolChoice) {
    const response = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model,
        input: "test",
        tools,
        ...(toolChoice === undefined ? {} : { tool_choice: toolChoice }),
      }),
    });
    assert.equal(response.status, 200, router.testErrors());
    return gatewayRequests.at(-1);
  }

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);

    const required = await route("opencode-go-messages/qwen3.8-flash", "required");
    assert.equal(required.model, "opencode-go-messages-qwen3-8-flash");
    assert.equal("tool_choice" in required, false);
    assert.ok(Array.isArray(required.tools) && required.tools.length > 0);
    assert.ok(required.tools.some((tool) => tool.name === "exec_command"));

    const auto = await route("opencode-go-messages/qwen3.8-flash", "auto");
    assert.equal("tool_choice" in auto, false);
    assert.ok(Array.isArray(auto.tools) && auto.tools.length > 0);

    const none = await route("opencode-go-messages/qwen3.8-flash", "none");
    assert.equal("tool_choice" in none, false);
    assert.equal("tools" in none, false);

    // MiniMax on the same Messages route still accepts the field.
    const sibling = await route("opencode-go-messages/minimax-m3", "required");
    assert.equal(sibling.tool_choice, "required");
    assert.ok(sibling.tools.some((tool) => tool.name === "exec_command"));
  } finally {
    await stopChild(router);
    await closeServer(gateway.server);
  }
});

test("router applies Moonshot ref repair only to the proven Console Go Kimi route", async () => {
  const gatewayRequests = [];
  const gateway = await mockServer(async (request, response) => {
    gatewayRequests.push(await bodyJson(request));
    json(response, 200, { id: "resp_test", object: "response", output: [] });
  });
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    CODEX_ROUTER_QUIET: "1",
  });
  const headers = {
    Authorization: `Bearer ${CALLER_KEY}`,
    "Content-Type": "application/json",
  };
  const decoratedRefTool = {
    type: "function",
    name: "review_change",
    description: "Review one proposed change.",
    parameters: {
      type: "object",
      properties: {
        change: {
          $ref: "#/$defs/change",
          description: "The change to review.",
        },
      },
      required: ["change"],
      $defs: {
        change: {
          type: "object",
          properties: { path: { type: "string" } },
          required: ["path"],
          additionalProperties: false,
        },
      },
    },
  };

  async function route(model) {
    const response = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers,
      body: JSON.stringify({ model, input: "test", tools: [decoratedRefTool] }),
    });
    assert.equal(response.status, 200, router.testErrors());
    return gatewayRequests.at(-1);
  }

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);

    const kimi = await route("opencode-go/kimi-k2.7-code");
    assert.equal(kimi.model, "opencode-go-kimi-k2-7-code");
    assert.deepEqual(kimi.tools[0].parameters.properties.change, {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
      additionalProperties: false,
      description: "The change to review.",
    });

    // The evidence is route-specific. Another Chat model on the same provider
    // keeps the caller's schema unchanged instead of inheriting a Kimi quirk.
    const glm = await route("opencode-go/glm-5.2");
    assert.equal(glm.model, "opencode-go-glm-5-2");
    assert.deepEqual(
      glm.tools.find((tool) => tool.name === decoratedRefTool.name),
      decoratedRefTool,
    );
  } finally {
    await stopChild(router);
    await closeServer(gateway.server);
  }
});

test("router redirects native background turns to the configured routed model", async () => {
  const gatewayRequests = [];
  const gateway = await mockServer(async (request, response) => {
    gatewayRequests.push(await bodyJson(request));
    json(response, 200, { route: "external" });
  });
  const routerPort = await openPort();
  const testRoot = mkdtempSync(path.join(os.tmpdir(), "codex-router-native-redirect-"));
  const stateDir = path.join(testRoot, "state");
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(
    path.join(stateDir, "native-redirect.json"),
    `${JSON.stringify({ version: 1, model: "kimi-oauth/k3" })}\n`,
  );
  // Signed routing and native redirect are independent controls. Enabling the
  // former must not silently disable an explicit redirect selected by the
  // operator.
  writeFileSync(
    path.join(stateDir, "signed-provider-mode.json"),
    `${JSON.stringify({
      version: 1,
      managedProvider: "codex-router-signed",
      previousPresent: true,
      previousModelProvider: "openai",
    })}\n`,
  );
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    CODEX_ROUTER_STATE_DIR: stateDir,
    CODEX_ROUTER_QUIET: "1",
  });

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    const response = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers: {
        Authorization: "Bearer CODEX_CALLER_SECRET",
        "Content-Type": "application/json",
      },
      // The shape Codex Desktop uses for background agent sessions: a native
      // GPT slug the picker never chose.
      body: JSON.stringify({ model: "gpt-5.6-luna", input: "background turn" }),
    });
    assert.equal(response.status, 200);
    assert.equal(gatewayRequests.at(-1).model, "kimi-oauth-k3");
  } finally {
    await stopChild(router);
    await closeServer(gateway.server);
    rmSync(testRoot, { recursive: true, force: true });
  }
});

test("native redirect falls back to native when the target cannot route", async () => {
  const nativeRequests = [];
  const native = await mockServer(async (request, response) => {
    nativeRequests.push(await bodyJson(request));
    json(response, 200, { route: "native" });
  });
  const routerPort = await openPort();
  const testRoot = mkdtempSync(path.join(os.tmpdir(), "codex-router-native-redirect-off-"));
  const stateDir = path.join(testRoot, "state");
  mkdirSync(stateDir, { recursive: true });
  // A redirect target that is not in the registry must leave native traffic
  // untouched instead of failing the request.
  writeFileSync(
    path.join(stateDir, "native-redirect.json"),
    `${JSON.stringify({ version: 1, model: "not-a-registered/model" })}\n`,
  );
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_NATIVE_BASE_URL: `http://127.0.0.1:${native.port}/backend-api/codex`,
    CODEX_ROUTER_GATEWAY_BASE_URL: "http://127.0.0.1:9/v1",
    CODEX_ROUTER_STATE_DIR: stateDir,
    CODEX_ROUTER_QUIET: "1",
  });

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    const response = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers: {
        Authorization: "Bearer CODEX_CALLER_SECRET",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ model: "gpt-5.6-luna", input: "background turn" }),
    });
    assert.equal(response.status, 200);
    assert.equal(nativeRequests.at(-1).model, "gpt-5.6-luna");
  } finally {
    await stopChild(router);
    await closeServer(native.server);
    rmSync(testRoot, { recursive: true, force: true });
  }
});

// #787. Codex's "Approve for me" always runs on its own hidden native slug, so
// with `Use Router with ChatGPT` on, an exhausted ChatGPT plan leaves a routed
// session proposing commands it cannot execute. These two cover both halves of
// the contract: the fallback engages on a quota refusal, and on nothing else.
test("an exhausted native reviewer moves later approvals to the configured reviewer (#787)", async () => {
  const nativeRequests = [];
  const native = await mockServer(async (request, response) => {
    nativeRequests.push(await bodyJson(request));
    response.writeHead(429, { "content-type": "application/json", "retry-after": "1800" });
    response.end(JSON.stringify({ error: { message: "You have hit your usage limit." } }));
  });
  const gatewayRequests = [];
  const gateway = await mockServer(async (request, response) => {
    gatewayRequests.push(await bodyJson(request));
    json(response, 200, { route: "external-reviewer" });
  });
  const routerPort = await openPort();
  const testRoot = mkdtempSync(path.join(os.tmpdir(), "codex-router-auto-review-"));
  const stateDir = path.join(testRoot, "state");
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(
    path.join(stateDir, "auto-review-fallback.json"),
    `${JSON.stringify({ version: 1, model: "kimi-oauth/k3" })}\n`,
  );
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_NATIVE_BASE_URL: `http://127.0.0.1:${native.port}/backend-api/codex`,
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    CODEX_ROUTER_STATE_DIR: stateDir,
    CODEX_ROUTER_QUIET: "1",
  });

  const review = () => fetch(`${routerBase(routerPort)}/responses`, {
    method: "POST",
    headers: { Authorization: "Bearer CODEX_CALLER_SECRET", "Content-Type": "application/json" },
    body: JSON.stringify({ model: "codex-auto-review", input: "approve this command?" }),
  });

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);

    // The first approval still goes native and still fails. Nothing is rescued
    // mid-flight: the refusal is relayed exactly as ChatGPT wrote it.
    const first = await review();
    assert.equal(first.status, 429);
    // The classifier reads this body through `upstream.clone()` precisely so
    // the relay keeps ChatGPT's own words. Assert the bytes survived the tee,
    // because a consumed body would relay an empty error and the status alone
    // would not notice.
    assert.deepEqual(await first.json(), {
      error: { message: "You have hit your usage limit." },
    });
    assert.equal(first.headers.get("retry-after"), "1800");
    assert.equal(nativeRequests.length, 1);
    assert.equal(nativeRequests[0].model, "codex-auto-review");
    assert.equal(gatewayRequests.length, 0);

    // Criterion 2: the next one is answered by the configured reviewer. And
    // the "ideally" of the issue -- the known-to-fail native request is not
    // sent again while the window the upstream named is open.
    const second = await review();
    assert.equal(second.status, 200);
    assert.equal(nativeRequests.length, 1, "a known-empty reviewer must not be asked again");
    assert.equal(gatewayRequests.length, 1);
    assert.equal(gatewayRequests[0].model, "kimi-oauth-k3");

    const third = await review();
    assert.equal(third.status, 200);
    assert.equal(nativeRequests.length, 1);
    assert.equal(gatewayRequests.length, 2);

    // Criterion 6: the state is readable.
    const recorded = JSON.parse(
      readFileSync(path.join(stateDir, "auto-review-fallback.json"), "utf8"),
    );
    assert.equal(recorded.model, "kimi-oauth/k3");
    assert.equal(recorded.reason, "rate_limited");
    assert.ok(Date.parse(recorded.exhaustedUntil) > Date.now());
  } finally {
    await stopChild(router);
    await closeServer(native.server);
    await closeServer(gateway.server);
    rmSync(testRoot, { recursive: true, force: true });
  }
});

test("an oversized native-review error survives a bounded classifier peek", async () => {
  const diagnostic = JSON.stringify({ error: { message: "synthetic diagnostic ".repeat(64) } });
  let submissions = 0;
  const native = await mockServer(async (request, response) => {
    await bodyJson(request);
    submissions += 1;
    response.writeHead(400, { "Content-Type": "application/json", "X-Original-Error": "preserved" });
    response.end(diagnostic);
  });
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_NATIVE_BASE_URL: `http://127.0.0.1:${native.port}/backend-api/codex`,
    CODEX_ROUTER_MAX_BUFFERED_RESPONSE_BYTES: "16",
    CODEX_ROUTER_QUIET: "1",
  });
  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    const response = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers: { Authorization: "Bearer CODEX_CALLER_SECRET", "Content-Type": "application/json" },
      body: JSON.stringify({ model: "codex-auto-review", input: "review synthetic command" }),
      signal: AbortSignal.timeout(3_000),
    });
    const actual = await response.text();
    assert.equal(response.status, 400, actual);
    assert.equal(response.headers.get("x-original-error"), "preserved");
    assert.equal(actual, diagnostic);
    assert.equal(submissions, 1);
  } finally {
    await stopChild(router);
    await closeServer(native.server);
  }
});

test("a native reviewer that answers keeps every approval native, deny included (#787)", async () => {
  const nativeRequests = [];
  // A `deny` is a successful review. Reading it as the provider failing would
  // hand the operator's refused command to another model for a second opinion,
  // which is the one thing the issue says must never happen.
  const native = await mockServer(async (request, response) => {
    nativeRequests.push(await bodyJson(request));
    json(response, 200, { decision: "deny", reason: "This command deletes the repository." });
  });
  const gatewayRequests = [];
  const gateway = await mockServer(async (request, response) => {
    gatewayRequests.push(await bodyJson(request));
    json(response, 200, { route: "external-reviewer" });
  });
  const routerPort = await openPort();
  const testRoot = mkdtempSync(path.join(os.tmpdir(), "codex-router-auto-review-deny-"));
  const stateDir = path.join(testRoot, "state");
  mkdirSync(stateDir, { recursive: true });
  // Configured, and with a window already open from an earlier exhaustion --
  // so this also covers criterion 5: the first native answer ends the window.
  writeFileSync(
    path.join(stateDir, "auto-review-fallback.json"),
    `${JSON.stringify({
      version: 1,
      model: "kimi-oauth/k3",
      exhaustedUntil: new Date(Date.now() + 3_600_000).toISOString(),
      reason: "out_of_usage",
    })}\n`,
  );
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_NATIVE_BASE_URL: `http://127.0.0.1:${native.port}/backend-api/codex`,
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    CODEX_ROUTER_STATE_DIR: stateDir,
    CODEX_ROUTER_QUIET: "1",
  });

  const review = () => fetch(`${routerBase(routerPort)}/responses`, {
    method: "POST",
    headers: { Authorization: "Bearer CODEX_CALLER_SECRET", "Content-Type": "application/json" },
    body: JSON.stringify({ model: "codex-auto-review", input: "approve rm -rf /?" }),
  });

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);

    // The open window sends this one to the reviewer, which is the whole point
    // of the window -- but that reviewer answering is not what is under test.
    const first = await review();
    assert.equal(first.status, 200);
    assert.equal(gatewayRequests.length, 1);

    // Let the window lapse the way a reset would, and the native reviewer is
    // primary again with no command run by anyone.
    writeFileSync(
      path.join(stateDir, "auto-review-fallback.json"),
      `${JSON.stringify({ version: 1, model: "kimi-oauth/k3" })}\n`,
    );

    const second = await review();
    assert.equal(second.status, 200);
    assert.deepEqual(await second.json(), {
      decision: "deny",
      reason: "This command deletes the repository.",
    }, "a native deny must reach Codex verbatim");
    assert.equal(nativeRequests.length, 1);
    assert.equal(gatewayRequests.length, 1, "a deny must never be retried through another model");

    const third = await review();
    assert.equal(third.status, 200);
    assert.equal(nativeRequests.length, 2);
    assert.equal(gatewayRequests.length, 1);

    const recorded = JSON.parse(
      readFileSync(path.join(stateDir, "auto-review-fallback.json"), "utf8"),
    );
    assert.equal(recorded.exhaustedUntil, undefined, "an answering reviewer leaves no window");
  } finally {
    await stopChild(router);
    await closeServer(native.server);
    await closeServer(gateway.server);
    rmSync(testRoot, { recursive: true, force: true });
  }
});

test("router refuses a provider-prefixed slug it has no route for instead of forwarding it to ChatGPT (#689)", async () => {
  const nativeRequests = [];
  const native = await mockServer(async (request, response) => {
    nativeRequests.push({ url: request.url, body: await bodyJson(request) });
    json(response, 200, { route: "native" });
  });
  const gatewayRequests = [];
  const gateway = await mockServer(async (request, response) => {
    gatewayRequests.push(await bodyJson(request));
    json(response, 200, { route: "external" });
  });
  const routerPort = await openPort();
  const testRoot = mkdtempSync(path.join(os.tmpdir(), "codex-router-unrouted-slug-"));
  const stateDir = path.join(testRoot, "state");
  mkdirSync(stateDir, { recursive: true });
  const genericProviders = path.join(testRoot, "generic-providers.json");
  writeFileSync(genericProviders, `${JSON.stringify({
    version: 1,
    providers: [{
      id: "unorouter",
      displayName: "UnoRouter",
      baseUrl: "https://unorouter.example.test/v1",
      adapter: "openai-chat",
      headers: {},
      allowPrivate: false,
      enabled: true,
    }],
  })}\n`);
  const userModel = (upstreamModel, extra = {}) => ({
    slug: `unorouter/${upstreamModel}`,
    gatewayModel: `unorouter-${upstreamModel}`,
    upstreamModel,
    provider: "unorouter",
    listed: true,
    displayName: `${upstreamModel} (curated)`,
    description: "Test fixture.",
    priority: 500,
    defaultEffort: "medium",
    reasoningLevels: [{ effort: "medium", description: "Balanced reasoning" }],
    contextWindow: 131072,
    autoCompact: 110000,
    inputModalities: ["text"],
    compHash: `unorouter-${upstreamModel}-user-v1`,
    ...extra,
  });
  const userModels = path.join(testRoot, "user-models.json");
  writeFileSync(userModels, `${JSON.stringify({
    version: 1,
    models: [
      // A sibling that loads, as in the report: other unorouter/* models work.
      userModel("uno-mini"),
      // The reported slug, skipped at load. Its picker entry would still
      // exist, but the live router has no route for it.
      userModel("gpt-6-astra", { multiAgentVersion: "v2" }),
    ],
  })}\n`);
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_NATIVE_BASE_URL: `http://127.0.0.1:${native.port}/backend-api/codex`,
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    CODEX_ROUTER_STATE_DIR: stateDir,
    MODEL_ROUTER_GENERIC_PROVIDERS: genericProviders,
    MODEL_ROUTER_USER_MODELS: userModels,
    CODEX_ROUTER_QUIET: "1",
  });
  const post = (pathname, model, input = "turn") =>
    fetch(`${routerBase(routerPort)}${pathname}`, {
      method: "POST",
      headers: {
        Authorization: "Bearer CODEX_CALLER_SECRET",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ model, input }),
    });

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);

    const refused = await post("/responses", "unorouter/gpt-6-astra");
    assert.equal(refused.status, 400);
    const refusal = (await refused.json()).error;
    assert.equal(refusal.type, "invalid_request_error");
    assert.equal(refusal.code, "unrouted_model");
    assert.equal(refusal.param, "model");
    assert.match(refusal.message, /"unorouter\/gpt-6-astra" has no route in this running router/);
    assert.match(refusal.message, /Provider "unorouter" is registered and enabled/);
    assert.match(refusal.message, /skipped the user model with this slug: .*multiAgentVersion v2/);
    assert.match(refusal.message, /bin\/control service restart/);
    assert.doesNotMatch(refusal.message, /unorouter\.example\.test|CODEX_CALLER_SECRET|_codex-router/);
    assert.equal(nativeRequests.length, 0, "an unrouted prefixed slug must not reach ChatGPT");
    assert.equal(gatewayRequests.length, 0);

    // Compaction V1 enters through the same handler and must refuse the same way.
    const compact = await post("/responses/compact", "unorouter/gpt-6-astra", [
      { type: "message", role: "user", content: [{ type: "input_text", text: "compact" }] },
    ]);
    assert.equal(compact.status, 400);
    assert.equal((await compact.json()).error.code, "unrouted_model");

    const unknownProvider = await post("/responses", "nosuch/model");
    assert.equal(unknownProvider.status, 400);
    assert.match((await unknownProvider.json()).error.message, /No enabled provider named "nosuch"/);
    assert.equal(nativeRequests.length, 0);

    // A registered prefixed slug still routes to the gateway.
    const routed = await post("/responses", "unorouter/uno-mini");
    assert.equal(routed.status, 200);
    assert.equal(gatewayRequests.at(-1).model, "unorouter-uno-mini");

    // An unprefixed native slug -- even one sharing the upstream id above --
    // is still native passthrough, unchanged.
    const nativeTurn = await post("/responses", "gpt-6-astra");
    assert.equal(nativeTurn.status, 200);
    assert.equal(nativeRequests.length, 1);
    assert.equal(nativeRequests[0].body.model, "gpt-6-astra");
    assert.equal(gatewayRequests.length, 1);

    // Native aliases and the native redirect are read per request and keep
    // serving unprefixed slugs; the redirect does not swallow an unrouted
    // prefixed slug.
    writeFileSync(
      path.join(stateDir, "native-aliases.json"),
      `${JSON.stringify({ version: 1, aliases: { "gpt-5.5": "unorouter/uno-mini" } })}\n`,
    );
    writeFileSync(
      path.join(stateDir, "native-redirect.json"),
      `${JSON.stringify({ version: 1, model: "kimi-oauth/k3" })}\n`,
    );
    const aliased = await post("/responses", "gpt-5.5");
    assert.equal(aliased.status, 200);
    assert.equal(gatewayRequests.at(-1).model, "unorouter-uno-mini");
    const redirected = await post("/responses", "gpt-5.6-luna");
    assert.equal(redirected.status, 200);
    assert.equal(gatewayRequests.at(-1).model, "kimi-oauth-k3");
    const stillRefused = await post("/responses", "unorouter/gpt-6-astra");
    assert.equal(stillRefused.status, 400);
    assert.equal((await stillRefused.json()).error.code, "unrouted_model");
    assert.equal(gatewayRequests.length, 3);
    assert.equal(nativeRequests.length, 1);
    assert.ok(nativeRequests.every((entry) => !String(entry.body.model).includes("/")));
  } finally {
    await stopChild(router);
    await closeServer(native.server);
    await closeServer(gateway.server);
    rmSync(testRoot, { recursive: true, force: true });
  }
});

function usageEvents(stateDir) {
  const file = path.join(stateDir, "usage-events.jsonl");
  if (!existsSync(file)) return [];
  const lines = readFileSync(file, "utf8").split("\n");
  // appendFileSync writes one newline-terminated event. If this read lands
  // during the append, leave the unterminated tail for the next poll rather
  // than parsing a partial JSON object as a completed event.
  if (lines.at(-1) !== "") lines.pop();
  return lines
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

// The router meters after it has already answered the client, so the fetch can
// resolve before the event reaches disk. Poll rather than sleep.
async function waitForUsageEvents(stateDir, count, child) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const events = usageEvents(stateDir);
    if (events.length >= count) return events;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${count} usage events: ${child.testErrors()}`);
}

async function waitForUsageEvent(stateDir, predicate, child) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const event = usageEvents(stateDir).find(predicate);
    if (event) return event;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for a matching usage event: ${child.testErrors()}`);
}

async function waitForStderr(child, pattern) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (pattern.test(child.testErrors())) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${pattern}: ${child.testErrors()}`);
}

// A routed compaction that leaves no usage event and no log line is invisible:
// nothing in the router's own telemetry can answer "was compaction even
// attempted?", which is what made issue #95 slow to diagnose.
test("routed compaction records usage and logs on success and on failure", async () => {
  let failing = false;
  const gateway = await mockServer(async (request, response) => {
    await bodyJson(request);
    if (failing) {
      json(response, 502, { error: { message: "provider refused the compaction" } });
      return;
    }
    json(response, 200, {
      id: "resp-summary",
      object: "response",
      output: [
        { type: "message", content: [{ type: "output_text", text: "compact summary" }] },
      ],
      usage: { input_tokens: 1234, output_tokens: 56, total_tokens: 1290 },
    });
  });
  const stateDir = mkdtempSync(path.join(os.tmpdir(), "routing-compaction-usage-"));
  const routerPort = await openPort();
  // QUIET stays off here: the log line is half of what this test asserts.
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    MODEL_ROUTER_STATE_DIR: stateDir,
  });
  const headers = {
    Authorization: "Bearer CODEX_CALLER_SECRET",
    "Content-Type": "application/json",
  };
  const body = JSON.stringify({
    model: "deepseek/deepseek-v4-pro",
    input: [
      { type: "message", role: "user", content: [{ type: "input_text", text: "keep me" }] },
    ],
  });

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);

    const ok = await fetch(`${routerBase(routerPort)}/responses/compact`, {
      method: "POST",
      headers,
      body,
    });
    assert.equal(ok.status, 200, await ok.text());
    const [success] = await waitForUsageEvents(stateDir, 1, router);
    assert.equal(success.model, "deepseek/deepseek-v4-pro");
    assert.equal(success.provider, "deepseek");
    assert.equal(success.status, 200);
    assert.equal(success.inputTokens, 1234);
    assert.equal(success.outputTokens, 56);
    assert.equal(success.totalTokens, 1290);
    await waitForStderr(
      router,
      /\[codex-router\] model=deepseek\/deepseek-v4-pro provider=deepseek status=200/,
    );

    failing = true;
    const failed = await fetch(`${routerBase(routerPort)}/responses/compact`, {
      method: "POST",
      headers,
      body,
    });
    assert.equal(failed.status, 502);
    const events = await waitForUsageEvents(stateDir, 2, router);
    const failure = events.at(-1);
    assert.equal(failure.model, "deepseek/deepseek-v4-pro");
    assert.equal(failure.provider, "deepseek");
    assert.equal(failure.status, 502);
    // A failed compaction reports no tokens at all rather than zeros, which
    // would be indistinguishable from the zero-token accounting behind #95.
    assert.equal("inputTokens" in failure, false);
    assert.equal("outputTokens" in failure, false);
    assert.equal("totalTokens" in failure, false);
    await waitForStderr(
      router,
      /\[codex-router\] model=deepseek\/deepseek-v4-pro provider=deepseek status=502/,
    );
  } finally {
    await stopChild(router);
    await closeServer(gateway.server);
    rmSync(stateDir, { recursive: true, force: true });
  }
});

// AGENTS.md requires the same collaboration handling on `/responses` and
// `/responses/compact` alike. Compaction replays the whole conversation, so a
// `/goal` or subagent session compacting through a routed model would otherwise
// summarize opaque payloads.
test("routed compaction resolves subagent handoffs before summarizing", async () => {
  const nativeRequests = [];
  const native = await mockServer(async (request, response) => {
    nativeRequests.push({ headers: request.headers, body: await bodyJson(request) });
    const relayArguments = JSON.stringify({ payload: "Review the routed diff." });
    const events = [
      {
        type: "response.output_item.added",
        item: {
          type: "function_call",
          id: "fc_relay",
          name: "relay_external_agent_payload",
          arguments: "",
        },
      },
      {
        type: "response.function_call_arguments.done",
        item_id: "fc_relay",
        arguments: relayArguments,
      },
      { type: "response.completed", response: { status: "completed", output: [] } },
    ];
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(
      `${events
        .map((entry) => `event: ${entry.type}\ndata: ${JSON.stringify(entry)}\n\n`)
        .join("")}data: [DONE]\n\n`,
    );
  });
  const gatewayRequests = [];
  const gateway = await mockServer(async (request, response) => {
    gatewayRequests.push(await bodyJson(request));
    json(response, 200, {
      id: "resp-summary",
      object: "response",
      output: [
        { type: "message", content: [{ type: "output_text", text: "compact summary" }] },
      ],
    });
  });
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_NATIVE_BASE_URL: `http://127.0.0.1:${native.port}/backend-api/codex`,
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    CODEX_ROUTER_QUIET: "1",
  });

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    const response = await fetch(`${routerBase(routerPort)}/responses/compact`, {
      method: "POST",
      headers: {
        Authorization: "Bearer CHATGPT_SESSION_TOKEN",
        "ChatGPT-Account-Id": "account-id",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "kimi-oauth/k3",
        input: [
          {
            type: "agent_message",
            id: "amsg_routed",
            author: "/root",
            recipient: "/root/critic",
            content: [
              {
                type: "input_text",
                text: "Message Type: NEW_TASK\nTask name: /root/critic\nSender: /root\nPayload:\n",
              },
              {
                type: "encrypted_content",
                encrypted_content: "Summarize the routed subagent handoff.",
              },
            ],
          },
          {
            type: "agent_message",
            id: "amsg_native",
            author: "/root",
            recipient: "/root/critic",
            content: [
              { type: "input_text", text: "Message Type: MESSAGE\nSender: /root\nPayload:\n" },
              { type: "encrypted_content", encrypted_content: "gAAAAA-test-payload=" },
            ],
          },
        ],
      }),
    });
    assert.equal(response.status, 200, await response.text());
    assert.equal(gatewayRequests.length, 1);
    const sent = gatewayRequests[0].input;

    const routed = sent.find((item) => item?.id === "amsg_routed");
    assert.equal(routed.content.some((part) => part.type === "encrypted_content"), false);
    assert.equal(routed.content.at(-1).type, "input_text");
    assert.equal(routed.content.at(-1).text, "Summarize the routed subagent handoff.");

    // The Fernet-shaped payload proves the request itself is threaded through:
    // resolving it needs the caller's native session for the relay.
    const relayed = sent.find((item) => item?.id === "amsg_native");
    assert.equal(relayed.content.some((part) => part.type === "encrypted_content"), false);
    assert.equal(relayed.content.at(-1).text, "Review the routed diff.");
    assert.equal(nativeRequests.length, 1);
    assert.equal(nativeRequests[0].headers.authorization, "Bearer CHATGPT_SESSION_TOKEN");
  } finally {
    await stopChild(router);
    await Promise.all([closeServer(native.server), closeServer(gateway.server)]);
  }
});

test("direct DeepSeek screenshots do not saturate the prompt-token estimate", async () => {
  let reportedInputTokens = 0;
  const gatewayBodies = [];
  const gateway = await mockServer(async (request, response) => {
    gatewayBodies.push(await bodyJson(request));
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "ok" })}\n\ndata: ${JSON.stringify({
      type: "response.completed",
      response: { id: "resp_image", usage: {
        input_tokens: reportedInputTokens, output_tokens: 12, total_tokens: reportedInputTokens + 12,
      } },
    })}\n\ndata: [DONE]\n\n`);
  });
  const stateDir = mkdtempSync(path.join(os.tmpdir(), "routing-image-estimate-"));
  // The canonical name is currently a curated route; keep the checked-in
  // legacy vision route as the fixture's capability baseline.
  const legacy = JSON.parse(readFileSync(
    path.join(root, "config/deepseek/deepseek-v4-flashvision-exp.json"), "utf8",
  )).models[0];
  const userModels = path.join(stateDir, "user-models.json");
  writeFileSync(userModels, JSON.stringify({ version: 1, models: [{
    ...legacy,
    slug: "deepseek/deepseek-v4.1-flash",
    gatewayModel: "deepseek-v4-1-flash",
    upstreamModel: "deepseek-flash",
    compHash: "deepseek-flash-image-estimate-fixture",
  }] }));
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    MODEL_ROUTER_STATE_DIR: stateDir,
    MODEL_ROUTER_USER_MODELS: userModels,
    CODEX_ROUTER_API_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
  });
  const image_url = `data:image/png;base64,${"A".repeat(3_600_000)}`;
  const body = JSON.stringify({
    model: "deepseek/deepseek-v4.1-flash",
    input: [{ role: "user", content: [
      { type: "input_text", text: "Inspect this screenshot." },
      { type: "input_image", image_url },
    ] }],
  });
  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    for (const reported of [0, 4321]) {
      reportedInputTokens = reported;
      const response = await fetch(`${routerBase(routerPort)}/responses`, {
        method: "POST",
        headers: { Authorization: "Bearer CODEX_CALLER_SECRET", "Content-Type": "application/json" },
        body,
      });
      assert.equal(response.status, 200);
      const completed = JSON.parse((await response.text()).split("\n")
        .find((line) => line.startsWith("data:") && line.includes("response.completed")).slice(5));
      const count = completed.response.usage.input_tokens;
      if (reported === 0) assert.ok(count >= 1024 && count < 2000, `image estimate was ${count}`);
      else assert.equal(count, reported);
      const events = await waitForUsageEvents(stateDir, reported === 0 ? 1 : 2, router);
      assert.equal(events.at(-1).inputTokens, reported);
      assert.equal(events.at(-1).estimatedInputTokens, reported === 0 ? count : undefined);
      assert.equal(completed.response.usage.total_tokens, count + 12);
      // Accounting must never replace the actual screenshot with a placeholder.
      const images = gatewayBodies.at(-1).input.flatMap((item) => item.content || [])
        .filter((part) => part.type === "input_image");
      assert.equal(images.length, 1);
      assert.equal(images[0].image_url, image_url);
      assert.equal(gatewayBodies.at(-1).model, "deepseek-v4-1-flash");
    }
  } finally {
    await stopChild(router);
    await closeServer(gateway.server);
    rmSync(stateDir, { recursive: true, force: true });
  }
});

// Issue #95: opencode's Go endpoint reports `input_tokens: 0` for its DeepSeek
// V4 models, so Codex's context counter never climbs, auto-compaction never
// fires, and the provider eventually rejects the turn at its real limit. Codex
// reads that number out of `response.completed`, so a router that only logged
// the problem would not fix it -- the substituted count has to reach the client.
test("router substitutes a prompt-token estimate a provider reported as zero", async () => {
  let reportedInputTokens = 0;
  const gatewayBodies = [];
  const gateway = await mockServer(async (request, response) => {
    gatewayBodies.push(await bodyJson(request));
    const completed = {
      type: "response.completed",
      response: {
        id: "resp_routed",
        usage: {
          input_tokens: reportedInputTokens,
          output_tokens: 12,
          total_tokens: reportedInputTokens + 12,
        },
      },
    };
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(
      `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: "ok" })}\n\n` +
        `event: response.completed\ndata: ${JSON.stringify(completed)}\n\ndata: [DONE]\n\n`,
    );
  });
  const stateDir = mkdtempSync(path.join(os.tmpdir(), "routing-zero-input-"));
  const routerPort = await openPort();
  // QUIET stays off: the log line is part of what makes a substitution visible.
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    MODEL_ROUTER_STATE_DIR: stateDir,
  });
  const headers = {
    Authorization: "Bearer CODEX_CALLER_SECRET",
    "Content-Type": "application/json",
  };
  const conversation = "the quick brown fox jumps over the lazy dog. ".repeat(1_000);
  const body = JSON.stringify({
    model: "opencode-go/deepseek-v4-flash",
    input: [
      { type: "message", role: "user", content: [{ type: "input_text", text: conversation }] },
    ],
  });

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);

    const zero = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers,
      body,
    });
    assert.equal(zero.status, 200);
    const streamed = await zero.text();
    const completed = JSON.parse(
      streamed
        .split("\n")
        .find((line) => line.startsWith("data:") && line.includes("response.completed"))
        .slice(5),
    );
    // What Codex now reads is an estimate of the prompt it actually sent,
    // erring high: never below the familiar four-bytes-per-token figure, and
    // never above the densest plausible three.
    const estimate = completed.response.usage.input_tokens;
    assert.ok(estimate >= Math.ceil(conversation.length / 4), `estimate ${estimate} too low`);
    assert.ok(estimate <= Math.ceil((conversation.length + 2_000) / 3), `estimate ${estimate} too high`);
    assert.equal(completed.response.usage.total_tokens, estimate + 12);

    const [substituted] = await waitForUsageEvents(stateDir, 1, router);
    assert.equal(substituted.model, "opencode-go/deepseek-v4-flash");
    // The telemetry keeps the provider's own zero and records the estimate
    // beside it, so nothing here can be mistaken for the provider recovering.
    assert.equal(substituted.inputTokens, 0);
    assert.equal(substituted.outputTokens, 12);
    assert.equal(substituted.estimatedInputTokens, estimate);
    await waitForStderr(router, new RegExp(`estimated-input-tokens=${estimate}\\b`));

    // Exercise the router's real route metadata, not just the estimator in
    // isolation: an accepted request can never be reported above the model's
    // declared context window.
    const contextWindow = 1_048_576;
    const oversizedBody = JSON.stringify({
      model: "opencode-go/deepseek-v4-flash",
      input: [
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "x".repeat(contextWindow * 4) }],
        },
      ],
    });
    const capped = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers,
      body: oversizedBody,
    });
    assert.equal(capped.status, 200);
    const cappedCompleted = JSON.parse(
      (await capped.text())
        .split("\n")
        .find((line) => line.startsWith("data:") && line.includes("response.completed"))
        .slice(5),
    );
    assert.equal(cappedCompleted.response.usage.input_tokens, contextWindow);
    const cappedEvents = await waitForUsageEvents(stateDir, 2, router);
    assert.equal(cappedEvents.at(-1).estimatedInputTokens, contextWindow);

    // A provider that reports correctly is left alone on the very same route.
    reportedInputTokens = 4_321;
    const reported = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers,
      body,
    });
    assert.equal(reported.status, 200);
    assert.match(await reported.text(), /"input_tokens":4321/);
    const events = await waitForUsageEvents(stateDir, 3, router);
    const honest = events.at(-1);
    assert.equal(honest.inputTokens, 4_321);
    assert.equal("estimatedInputTokens" in honest, false);
    assert.equal(router.testErrors().match(/estimated-input-tokens=/g).length, 2);
    assert.equal(gatewayBodies.length, 3);
  } finally {
    await stopChild(router);
    await closeServer(gateway.server);
    rmSync(stateDir, { recursive: true, force: true });
  }
});

// Issue #266: the estimate above is calibrated against text a model reads, but
// it was measuring the whole serialized body -- and most of a Codex body is
// `encrypted_content`, the sealed chain of thought on every reasoning item that
// no routed provider can read. The estimate came out 3.9x-4.7x high and cleared
// the compaction threshold on every zero-report turn, so the session summarized
// itself instead of working. End to end because the premise is about the body
// the router actually builds: reasoning items survive into it, so the bytes are
// really there to be discounted.
test("reasoning ciphertext is not billed to the prompt-token estimate", async () => {
  const gatewayBodies = [];
  const gateway = await mockServer(async (request, response) => {
    gatewayBodies.push(await bodyJson(request));
    const completed = {
      type: "response.completed",
      response: {
        id: "resp_routed",
        usage: { input_tokens: 0, output_tokens: 12, total_tokens: 12 },
      },
    };
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(
      `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: "ok" })}\n\n` +
        `event: response.completed\ndata: ${JSON.stringify(completed)}\n\ndata: [DONE]\n\n`,
    );
  });
  const stateDir = mkdtempSync(path.join(os.tmpdir(), "routing-ciphertext-"));
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    MODEL_ROUTER_STATE_DIR: stateDir,
  });
  const headers = {
    Authorization: "Bearer CODEX_CALLER_SECRET",
    "Content-Type": "application/json",
  };
  // One conversation, sent twice: once as the provider stores it, and once with
  // the ciphertext removed. The model reads the same words either way.
  const conversation = "the quick brown fox jumps over the lazy dog. ".repeat(400);
  const transcript = (ciphertext) => {
    const input = [];
    for (let turn = 0; turn < 6; turn += 1) {
      input.push({
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: `${turn}: ${conversation}` }],
      });
      // No summary, which is what a provider returns when it has none to give.
      // `carryReasoningThroughInput` rewrites a summarized reasoning item into
      // assistant text and the ciphertext leaves with it -- these are the items
      // that survive into the body, and the only ones the estimate can get
      // wrong. The premise assertion below proves they really did survive.
      input.push({
        type: "reasoning",
        id: `rs_${turn}`,
        summary: [],
        ...(ciphertext ? { encrypted_content: `gAAAAAB${"x".repeat(40_000)}` } : {}),
      });
    }
    return JSON.stringify({ model: "opencode-go/deepseek-v4-flash", input });
  };
  const estimateFor = async (body) => {
    const response = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers,
      body,
    });
    assert.equal(response.status, 200, router.testErrors());
    const completed = JSON.parse(
      (await response.text())
        .split("\n")
        .find((line) => line.startsWith("data:") && line.includes("response.completed"))
        .slice(5),
    );
    return completed.response.usage.input_tokens;
  };

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    const sealed = await estimateFor(transcript(true));
    const plain = await estimateFor(transcript(false));

    // The premise: the router really does forward the ciphertext, so it really
    // was on the bill. Without this the test would pass on a body that never
    // carried the bytes in the first place.
    const forwarded = JSON.stringify(gatewayBodies[0]);
    assert.ok(
      forwarded.length > JSON.stringify(gatewayBodies[1]).length * 2,
      "the routed body did not carry the reasoning ciphertext",
    );

    // Before the fix the sealed body estimated over 80,000 against the plain
    // body's ~34,000. The words are identical, so the estimates must be too.
    assert.ok(
      Math.abs(sealed - plain) <= 100,
      `ciphertext moved the estimate: ${sealed} vs ${plain}`,
    );
    // And the visible conversation is still counted in full, not discarded
    // along with the ciphertext.
    assert.ok(sealed >= Math.ceil((conversation.length * 6) / 4), `estimate ${sealed} too low`);
  } finally {
    await stopChild(router);
    await closeServer(gateway.server);
    rmSync(stateDir, { recursive: true, force: true });
  }
});

// Inventing token counts is a heuristic, however tightly gated, so an operator
// has to be able to see the provider's own numbers again without downgrading.
test("the prompt-token estimate can be switched off", async () => {
  const gateway = await mockServer(async (request, response) => {
    await bodyJson(request);
    const completed = {
      type: "response.completed",
      response: {
        id: "resp_routed",
        usage: { input_tokens: 0, output_tokens: 12, total_tokens: 12 },
      },
    };
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(
      `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: "ok" })}\n\n` +
        `event: response.completed\ndata: ${JSON.stringify(completed)}\n\ndata: [DONE]\n\n`,
    );
  });
  const stateDir = mkdtempSync(path.join(os.tmpdir(), "routing-zero-input-off-"));
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    CODEX_ROUTER_ZERO_INPUT_ESTIMATE: "0",
    CODEX_ROUTER_QUIET: "1",
    MODEL_ROUTER_STATE_DIR: stateDir,
  });

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    const response = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers: {
        Authorization: "Bearer CODEX_CALLER_SECRET",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "opencode-go/deepseek-v4-flash",
        input: [
          {
            type: "message",
            role: "user",
            content: [
              { type: "input_text", text: "the quick brown fox. ".repeat(2_000) },
            ],
          },
        ],
      }),
    });
    assert.equal(response.status, 200);
    assert.match(await response.text(), /"input_tokens":0/);
    const [event] = await waitForUsageEvents(stateDir, 1, router);
    assert.equal(event.inputTokens, 0);
    assert.equal("estimatedInputTokens" in event, false);
  } finally {
    await stopChild(router);
    await closeServer(gateway.server);
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("router ages consumed large tool results but preserves the newest result frontier", async () => {
  const gatewayBodies = [];
  const gateway = await mockServer(async (request, response) => {
    gatewayBodies.push(await bodyJson(request));
    json(response, 200, { output: [{ type: "message", role: "assistant", content: "ok" }] });
  });
  const stateDir = mkdtempSync(path.join(os.tmpdir(), "routing-tool-result-aging-"));
  // Aging is opt-in, so this test states the setting it is exercising rather
  // than relying on a default.
  writeFileSync(
    path.join(stateDir, "tool-result-aging.json"),
    JSON.stringify({ version: 1, enabled: true, nativeEnabled: false }),
  );
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    CODEX_ROUTER_QUIET: "1",
    MODEL_ROUTER_STATE_DIR: stateDir,
  });
  const large = `old-head\n${"old-middle\n".repeat(4_000)}old-tail`;
  const input = [
    { type: "function_call", call_id: "old", name: "exec_command", arguments: "{}" },
    { type: "function_call_output", call_id: "old", output: large },
    { type: "message", role: "assistant", content: "I acted on the old result." },
    ...Array.from({ length: 4 }, (_, index) => [
      { type: "function_call", call_id: `new-${index}`, name: "exec_command", arguments: "{}" },
      {
        type: "function_call_output",
        call_id: `new-${index}`,
        output: `${index}:${"n".repeat(34_000)}`,
      },
      { type: "message", role: "assistant", content: `used ${index}` },
    ]).flat(),
  ];

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    const tools = [{ type: "function", name: "exec_command", parameters: { type: "object", properties: {} } }];
    const response = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers: {
        Authorization: "Bearer CODEX_CALLER_SECRET",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ model: "deepseek/deepseek-v4-pro", stream: false, tools, input }),
    });
    assert.equal(response.status, 200, await response.text());
    const unverified = gatewayBodies[0].input;
    assert.ok(unverified[1].output.startsWith(large));
    assert.match(unverified[1].output, /Router archive readback pending/u);
    for (let index = 0; index < 4; index += 1) {
      assert.equal(unverified.find(item => item.call_id === `new-${index}` && item.output).output,
        `${index}:${"n".repeat(34_000)}`);
    }
    const proof = readbackHistory(stateDir, "old");
    const verifiedInput = [...input, ...proof];
    const verified = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "deepseek/deepseek-v4-pro", stream: false, tools, input: verifiedInput }),
    });
    assert.equal(verified.status, 200, await verified.text());
    const forwarded = gatewayBodies[1].input;
    assert.match(forwarded[1].output, /Older tool result compacted by Codex Router/);
    assert.match(forwarded[1].output, /old-head/);
    assert.match(forwarded[1].output, /old-tail/);
    for (const expected of verifiedInput.filter(item => item.type === "function_call_output").slice(-4)) {
      const result = forwarded.find(item => item.call_id === expected.call_id && item.type === "function_call_output");
      assert.equal(result.output, expected.output);
    }
    const events = await waitForUsageEvents(stateDir, 2, router);
    assert.equal(events[0].toolResultsAged ?? 0, 0);
    const event = events[1];
    assert.equal(event.toolResultsAged, 2, "the probe advanced the frontier past old and new-0");
    assert.ok(event.toolResultBytesSaved > 30_000);

    // Settings are read for each routed request, so a UI toggle takes effect
    // without restarting the router or interrupting a running Codex task.
    writeFileSync(
      path.join(stateDir, "tool-result-aging.json"),
      `${JSON.stringify({ version: 1, enabled: false })}\n`,
      { mode: 0o600 },
    );
    const exactResponse = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers: {
        Authorization: "Bearer CODEX_CALLER_SECRET",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ model: "deepseek/deepseek-v4-pro", stream: false, tools, input }),
    });
    assert.equal(exactResponse.status, 200, await exactResponse.text());
    assert.equal(gatewayBodies[2].input[1].output, large);
  } finally {
    await stopChild(router);
    await closeServer(gateway.server);
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("per-model 16KiB policy recognizes Desktop wrapped readback and leaves other routes unchanged", async () => {
  const bodies = [];
  const gateway = await mockServer(async (request, response) => {
    if (request.url === "/health") return json(response, 200, { ok: true });
    bodies.push(await bodyJson(request));
    json(response, 200, { output: [{ type: "message", role: "assistant", content: "ok" }] });
  });
  const stateDir = mkdtempSync(path.join(os.tmpdir(), "routing-model-history-policy-"));
  const model = "deepseek/deepseek-v4-pro";
  writeFileSync(path.join(stateDir, "tool-result-aging.json"), JSON.stringify({
    version: 1, enabled: true, nativeEnabled: false,
    modelMinBytes: { [model]: 16384 }, readbackHintModels: [model],
  }));
  const port = await openPort();
  const base = `http://127.0.0.1:${gateway.port}`;
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(port), MODEL_ROUTER_STATE_DIR: stateDir,
    CODEX_ROUTER_GATEWAY_BASE_URL: `${base}/v1`, CODEX_ROUTER_API_BASE_URL: `${base}/v1`,
    CODEX_ROUTER_OAUTH_HEALTH_URL: `${base}/health`, CODEX_ROUTER_API_HEALTH_URL: `${base}/health`,
    CODEX_ROUTER_GROK_OAUTH_HEALTH_URL: `${base}/health`, CODEX_ROUTER_GATEWAY_HEALTH_URL: `${base}/health`,
    MODEL_ROUTER_ANTIGRAVITY_OAUTH_PORT: String(gateway.port), MODEL_ROUTER_DEVIN_CLI_PORT: String(gateway.port),
    CODEX_ROUTER_QUIET: "1",
  });
  const text = "head\n" + "real evidence row\n".repeat(1300) + "tail";
  const consumed = (id, output, args = "{}") => [
    { type: "function_call", name: "exec_command", call_id: id, arguments: args },
    { type: "function_call_output", call_id: id, output },
    { type: "message", role: "assistant", content: "processed" },
  ];
  const input = [
    ...consumed("old16", text, '{"cmd":"original-command"}'),
    ...Array.from({ length: 7 }, (_, i) => consumed(`medium-${i}`, text)).flat(),
    ...Array.from({ length: 4 }, (_, i) => consumed(`new16-${i}`, "small")).flat(),
  ];
  const tools = [{ type: "function", name: "exec_command", parameters: { type: "object", properties: {} } }];
  const send = async (items, selected = model) => {
    const response = await fetch(`${routerBase(port)}/responses`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: selected, stream: false, tools, input: items }),
    });
    assert.equal(response.status, 200, await response.text());
    return bodies.at(-1).input;
  };
  try {
    await waitFor(`${routerBase(port)}/models`, router);
    const pending = await send(input);
    assert.ok(pending[1].output.startsWith(text));
    assert.equal(pending.at(-1).role, "developer");
    assert.match(pending.at(-1).content[0].text, /--limit 1/u);
    const proof = readbackHistory(stateDir, "old16");
    proof[1].output = [{ type: "input_text", text: JSON.stringify({ exit_code: 0, output: proof[1].output }) }];
    const aged = await send([...input, ...proof]);
    assert.match(aged[1].output, /Older tool result compacted/u);
    assert.equal(aged[0].arguments, input[0].arguments);
    assert.equal(aged.filter(item => item.role === "developer").length, 0);
    const unaffected = await send(input, "deepseek/deepseek-v4-flash");
    assert.equal(unaffected[1].output, text);
    assert.equal(unaffected.some(item => item.role === "developer"), false);
  } finally {
    await stopChild(router);
    await closeServer(gateway.server);
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("tool-less routed compaction and ordinary turns keep newest tool results exact", async () => {
  const gatewayBodies = [];
  const gateway = await mockServer(async (request, response) => {
    gatewayBodies.push(await bodyJson(request));
    json(response, 200, {
      output: [
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "compact summary" }],
        },
      ],
    });
  });
  const stateDir = mkdtempSync(path.join(os.tmpdir(), "routing-rtk-compaction-"));
  writeFileSync(
    path.join(stateDir, "tool-result-aging.json"),
    JSON.stringify({ version: 1, enabled: true, nativeEnabled: false }),
  );
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    CODEX_ROUTER_QUIET: "1",
    MODEL_ROUTER_STATE_DIR: stateDir,
  });
  const value = [
    "starting build",
    ...Array(110_000).fill("repeated build progress"),
    "ERROR final link failed",
  ].join("\n");
  const turn = {
    model: "deepseek/deepseek-v4-pro",
    stream: false,
    instructions: "Base instructions.",
    input: [
      { type: "function_call", call_id: "latest", name: "exec_command", arguments: "{}" },
      { type: "function_call_output", call_id: "latest", output: value },
    ],
  };

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    const headers = {
      Authorization: "Bearer CODEX_CALLER_SECRET",
      "Content-Type": "application/json",
    };
    const ordinary = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers,
      body: JSON.stringify(turn),
    });
    assert.equal(ordinary.status, 200, await ordinary.text());
    const compact = await fetch(`${routerBase(routerPort)}/responses/compact`, {
      method: "POST",
      headers,
      body: JSON.stringify(turn),
    });
    assert.equal(compact.status, 200, await compact.text());

    assert.equal(gatewayBodies[0].input[1].output, value);
    assert.equal(gatewayBodies[0].instructions, "Base instructions.");
    assert.doesNotMatch(gatewayBodies[0].instructions, /Token maxxing pressure|decision packet|Be terse/u);
    assert.equal(gatewayBodies[1].input.find(item => item.type === "function_call_output" && item.call_id === "latest")?.output, value,
      "a tool-less summarizer cannot recover omitted text and must see the original");
    assert.deepEqual(gatewayBodies[1].tools, []);
    assert.doesNotMatch(gatewayBodies[1].instructions, /Token maxxing pressure|decision packet|Be terse/u);

    const events = await waitForUsageEvents(stateDir, 2, router);
    assert.equal(events[0].toolResultsShaped, undefined);
    assert.equal(events[1].toolResultsShaped ?? 0, 0);
    assert.equal(events[1].toolResultShapeBytesSaved ?? 0, 0);
  } finally {
    await stopChild(router);
    await closeServer(gateway.server);
    rmSync(stateDir, { recursive: true, force: true });
  }
});

// Compaction runs when a conversation is at its largest and replays every
// image it holds. Unbounded, a screenshot-heavy session's compaction hit
// OpenRouter's 413 ("Downloaded image content cannot exceed 30MB") on every
// retry and the session could never take another turn.
test("routed compaction bounds the image payload like a routed turn", async () => {
  const gatewayBodies = [];
  const gateway = await mockServer(async (request, response) => {
    gatewayBodies.push(await bodyJson(request));
    json(response, 200, {
      output: [
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "compact summary" }],
        },
      ],
    });
  });
  const stateDir = mkdtempSync(path.join(os.tmpdir(), "routing-compaction-images-"));
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    CODEX_ROUTER_QUIET: "1",
    MODEL_ROUTER_STATE_DIR: stateDir,
  });
  // 40 images at the resold 4096-token bound is 160K image tokens, over the
  // 128K budget, so the oldest 8 have to become receipts.
  const images = Array.from({ length: 40 }, (_, index) => ({
    type: "message",
    role: "user",
    content: [
      { type: "input_text", text: `screenshot ${index}` },
      { type: "input_image", image_url: `data:image/png;base64,${"A".repeat(64)}${index}` },
    ],
  }));
  images.push({ type: "message", role: "assistant", content: [{ type: "output_text", text: "Earlier screenshots were examined." }] });

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    const compact = await fetch(`${routerBase(routerPort)}/responses/compact`, {
      method: "POST",
      headers: {
        Authorization: "Bearer CODEX_CALLER_SECRET",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ model: "kimi-oauth/k3", input: images }),
    });
    assert.equal(compact.status, 200, await compact.text());

    assert.equal(gatewayBodies.length, 1);
    const parts = gatewayBodies[0].input.flatMap((item) =>
      Array.isArray(item.content) ? item.content : []);
    const sent = parts.filter((part) => part.type === "input_image");
    const receipts = parts.filter((part) => /image omitted by Codex Router/u.test(part.text ?? ""));
    assert.equal(sent.length, 32);
    assert.equal(receipts.length, 8);
    // Oldest first: the newest screenshot is still the one the model sees.
    assert.match(sent.at(-1).image_url, /39$/u);
    assert.match(sent[0].image_url, /8$/u);

    const [event] = await waitForUsageEvents(stateDir, 1, router);
    assert.equal(event.imageReferencesSeen, 40);
    assert.equal(event.imageReferencesDropped, 8);
    assert.equal(event.imageTokensSaved, 8 * 4096);
  } finally {
    await stopChild(router);
    await closeServer(gateway.server);
    rmSync(stateDir, { recursive: true, force: true });
  }
});

// The byte budget is a measurement of one provider on one day. A provider that
// still refuses the image content must get the same model again with fewer
// images - on a turn and on compaction - rather than a refusal the session can
// never get past.
for (const endpoint of ["responses", "responses/compact"]) {
  test(`a refused image payload is resent with fewer images on /${endpoint}`, async () => {
    const gatewayImageCounts = [];
    const gateway = await mockServer(async (request, response) => {
      const body = await bodyJson(request);
      const count = body.input
        .flatMap((item) => (Array.isArray(item.content) ? item.content : []))
        .filter((part) => part.type === "input_image").length;
      gatewayImageCounts.push(count);
      if (count > 5) {
        // What LiteLLM relays for OpenRouter's ceiling.
        json(response, 413, {
          error: {
            message:
              "litellm.APIError: APIError: OpenAIException - Downloaded image content cannot exceed 30MB",
            type: null,
            param: null,
            code: "413",
          },
        });
        return;
      }
      json(response, 200, {
        output: [
          {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "ok" }],
          },
        ],
      });
    });
    const stateDir = mkdtempSync(path.join(os.tmpdir(), "routing-image-rejection-"));
    const routerPort = await openPort();
    const router = run("router.mjs", {
      CODEX_ROUTER_PORT: String(routerPort),
      CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
      CODEX_ROUTER_QUIET: "1",
      MODEL_ROUTER_STATE_DIR: stateDir,
    });
    // Ten equal images, each far under both budgets, so the first attempt goes
    // out whole and only the provider's refusal can trim it.
    const input = Array.from({ length: 10 }, (_, index) => ({
      type: "message",
      role: "user",
      content: [
        { type: "input_text", text: `screenshot ${index}` },
        {
          type: "input_image",
          image_url: `data:image/png;base64,${"A".repeat(62)}${String(index).padStart(2, "0")}`,
        },
      ],
    }));
    input.push({ type: "message", role: "assistant", content: [{ type: "output_text", text: "Earlier screenshots were examined." }] });

    try {
      await waitFor(`${routerBase(routerPort)}/models`, router);
      const result = await fetch(`${routerBase(routerPort)}/${endpoint}`, {
        method: "POST",
        headers: {
          Authorization: "Bearer CODEX_CALLER_SECRET",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ model: "kimi-oauth/k3", stream: false, input }),
      });
      assert.equal(result.status, 200, await result.text());
      assert.deepEqual(gatewayImageCounts, [10, 5]);
      await waitForStderr(router, /image payload refused, resending with fewer images 1\/2/u);

      const events = await waitForUsageEvents(stateDir, 1, router);
      const served = events.at(-1);
      assert.equal(served.status, 200);
      assert.equal(served.imageReferencesSeen, 10);
      assert.equal(served.imageReferencesDropped, 5);
    } finally {
      await stopChild(router);
      await closeServer(gateway.server);
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
}

test("tool-result aging kill switch forwards the same large output", async () => {
  const gatewayBodies = [];
  const gateway = await mockServer(async (request, response) => {
    gatewayBodies.push(await bodyJson(request));
    json(response, 200, { output: [{ type: "message", role: "assistant", content: "ok" }] });
  });
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    CODEX_ROUTER_TOOL_RESULT_AGING: "0",
    CODEX_ROUTER_QUIET: "1",
  });
  const large = "x".repeat(40_000);
  const input = [
    { type: "function_call", call_id: "old", name: "exec_command", arguments: "{}" },
    { type: "function_call_output", call_id: "old", output: large },
    { type: "message", role: "assistant", content: "acted" },
  ];

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    const response = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers: {
        Authorization: "Bearer CODEX_CALLER_SECRET",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ model: "deepseek/deepseek-v4-pro", stream: false, input }),
    });
    assert.equal(response.status, 200, await response.text());
    assert.equal(gatewayBodies[0].input[1].output, large);
  } finally {
    await stopChild(router);
    await closeServer(gateway.server);
  }
});

test("an image a text-only model fetched with view_image never reaches the provider", async () => {
  // The shape that broke: a paste carries the image *and* its path as text, so
  // a text-only model calls Codex's `view_image` on the path and the tool
  // result comes back holding the same bytes again. The bridge read the
  // message and left the tool result alone, so the provider was handed a raw
  // data URL and rejected the entire conversation with a message that never
  // mentions an image ("unknown variant `image_url`, expected `text`").
  const dataUrl = "data:image/png;base64,AAAA";
  const gatewayRequests = [];
  const gateway = await mockServer(async (request, response) => {
    gatewayRequests.push(await bodyJson(request));
    json(response, 200, { route: "external" });
  });
  const native = await mockServer(async (_request, response) => {
    json(response, 200, { id: "unused", output: [] });
  });
  const visionCalls = [];
  const engine = await mockServer(async (request, response) => {
    visionCalls.push(await bodyJson(request));
    json(response, 200, {
      choices: [{ message: { content: "## Summary\nA login screen." } }],
    });
  });
  const stateDirectory = mkdtempSync(path.join(os.tmpdir(), "router-view-image-"));
  const bridgeState = path.join(stateDirectory, "vision-bridge.json");
  writeFileSync(
    bridgeState,
    `${JSON.stringify({
      version: 1,
      enabled: true,
      engine: "local",
      effort: null,
      local: { baseUrl: `http://127.0.0.1:${engine.port}/v1`, model: "moondream" },
    })}\n`,
    { mode: 0o600 },
  );
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_NATIVE_BASE_URL: `http://127.0.0.1:${native.port}/backend-api/codex`,
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    MODEL_ROUTER_VISION_BRIDGE_STATE: bridgeState,
    CODEX_ROUTER_QUIET: "1",
  });

  const input = [
    {
      type: "message",
      role: "user",
      content: [
        { type: "input_text", text: "what does this say?" },
        { type: "input_image", image_url: dataUrl, detail: "high" },
      ],
    },
    {
      type: "function_call",
      call_id: "call_1",
      name: "view_image",
      arguments: '{"path":"/tmp/codex-clipboard.png"}',
    },
    {
      type: "function_call_output",
      call_id: "call_1",
      output: [{ type: "input_image", image_url: dataUrl, detail: "high" }],
    },
  ];

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    const response = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers: {
        Authorization: "Bearer CHATGPT_SESSION_TOKEN",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ model: "deepseek/deepseek-v4-pro", stream: false, input }),
    });

    assert.equal(response.status, 200, await response.text());
    assert.equal(gatewayRequests.length, 1);
    const forwarded = gatewayRequests[0];
    // The only thing the provider must never see, in either place.
    assert.doesNotMatch(JSON.stringify(forwarded), /input_image|image_url|base64/);
    assert.match(forwarded.input[0].content[1].text, /IMAGE EVIDENCE/);
    assert.match(forwarded.input[0].content[1].text, /A login screen\./);
    // A tool result that is now pure text goes back as ordinary text. It is the
    // same image one item above, so it points at that reading instead of
    // paying for every word of it a second time.
    assert.equal(typeof forwarded.input[2].output, "string");
    assert.match(forwarded.input[2].output, /is the same image as Image 1/);
    assert.doesNotMatch(forwarded.input[2].output, /A login screen\./);
    assert.equal(forwarded.input[2].call_id, "call_1");
    // Two images, one purchase: the tool result is read for the question that
    // led to it, so it lands on the transcript the paste already paid for.
    assert.equal(visionCalls.length, 1);
    assert.match(JSON.stringify(visionCalls[0]), /what does this say\?/);
  } finally {
    await stopChild(router);
    await closeServer(gateway.server);
    await closeServer(native.server);
    await closeServer(engine.server);
    rmSync(stateDirectory, { recursive: true, force: true });
  }
});

test("two concurrent turns carrying one image buy one read, not two", async () => {
  // Observed in production: Codex had two requests in flight carrying the same
  // pasted screenshot, both missed the cache because neither read had returned
  // yet, and the engine was charged twice for one transcript.
  const dataUrl = "data:image/png;base64,AAAA";
  const gateway = await mockServer(async (_request, response) => {
    json(response, 200, { route: "external" });
  });
  const native = await mockServer(async (_request, response) => {
    json(response, 200, { id: "unused", output: [] });
  });
  let reads = 0;
  const engine = await mockServer(async (_request, response) => {
    reads += 1;
    // Slow enough that the second request is certain to arrive mid-read.
    await new Promise((resolve) => setTimeout(resolve, 250));
    json(response, 200, {
      choices: [{ message: { content: "## Summary\nA login screen." } }],
    });
  });
  const stateDirectory = mkdtempSync(path.join(os.tmpdir(), "router-single-flight-"));
  const bridgeState = path.join(stateDirectory, "vision-bridge.json");
  writeFileSync(
    bridgeState,
    `${JSON.stringify({
      version: 1,
      enabled: true,
      engine: "local",
      effort: null,
      local: { baseUrl: `http://127.0.0.1:${engine.port}/v1`, model: "moondream" },
    })}\n`,
    { mode: 0o600 },
  );
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_NATIVE_BASE_URL: `http://127.0.0.1:${native.port}/backend-api/codex`,
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    MODEL_ROUTER_VISION_BRIDGE_STATE: bridgeState,
    CODEX_ROUTER_QUIET: "1",
  });

  const turn = JSON.stringify({
    model: "deepseek/deepseek-v4-pro",
    stream: false,
    input: [
      {
        type: "message",
        role: "user",
        content: [
          { type: "input_text", text: "what does this say?" },
          { type: "input_image", image_url: dataUrl },
        ],
      },
    ],
  });

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    const send = () =>
      fetch(`${routerBase(routerPort)}/responses`, {
        method: "POST",
        headers: {
          Authorization: "Bearer CHATGPT_SESSION_TOKEN",
          "Content-Type": "application/json",
        },
        body: turn,
      });
    const [first, second] = await Promise.all([send(), send()]);
    assert.equal(first.status, 200, await first.text());
    assert.equal(second.status, 200, await second.text());
    assert.equal(reads, 1, "the second request must wait on the first read, not buy its own");
  } finally {
    await stopChild(router);
    await closeServer(gateway.server);
    await closeServer(native.server);
    await closeServer(engine.server);
    rmSync(stateDirectory, { recursive: true, force: true });
  }
});

test("a turn with no image reaches a text-only model untouched", async () => {
  // The vision bridge rewrites turns that carry images. A turn that carries
  // none must reach the model exactly as Codex sent it: no injected evidence
  // block, no engine lookup, and above all no failure when the operator has
  // no vision engine at all.
  const gatewayRequests = [];
  const gateway = await mockServer(async (request, response) => {
    gatewayRequests.push(await bodyJson(request));
    json(response, 200, { route: "external" });
  });
  const native = await mockServer(async (_request, response) => {
    json(response, 200, { id: "unused", output: [] });
  });
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_NATIVE_BASE_URL: `http://127.0.0.1:${native.port}/backend-api/codex`,
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    // No vision engine is reachable here, which is the state that would break
    // an unconditional bridge.
    CODEX_ROUTER_QUIET: "1",
  });

  const input = [
    {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: "explain this function" }],
    },
  ];

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    const response = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers: {
        Authorization: "Bearer CHATGPT_SESSION_TOKEN",
        "Content-Type": "application/json",
      },
      // deepseek reads no images, so it is exactly the model the bridge exists
      // for — and exactly the one that must not be touched without an image.
      body: JSON.stringify({ model: "deepseek/deepseek-v4-pro", stream: false, input }),
    });

    assert.equal(response.status, 200, await response.text());
    assert.equal(gatewayRequests.length, 1);
    // Byte-for-byte the same turn: no evidence block, no substitution notice,
    // no extra part of any kind.
    assert.deepEqual(gatewayRequests[0].input, input);
    // And nothing anywhere in the forwarded body mentions the bridge.
    assert.doesNotMatch(JSON.stringify(gatewayRequests[0]), /vision|image|could not read/i);
  } finally {
    await stopChild(router);
    await closeServer(gateway.server);
    await closeServer(native.server);
  }
});

test("a live child turn refines a legacy experimental subagent diagnostic", async () => {
  const proofsPath = path.join(
    mkdtempSync(path.join(os.tmpdir(), "subagent-proofs-e2e-")),
    "multi-agent-proofs.json",
  );
  // Three legacy experimental records: one gets positive diagnostic evidence,
  // one is rejected structurally, and an unmarked turn stays untouched. None
  // of these records can change the registry's v2 authority.
  writeFileSync(
    proofsPath,
    JSON.stringify({
      version: 1,
      proofs: {
        "deepseek/deepseek-v4-pro": { status: "experimental" },
        "deepseek/deepseek-v4-flash": { status: "experimental" },
        "deepseek/deepseek-chat": { status: "experimental" },
      },
    }),
    { mode: 0o600 },
  );
  const gateway = await mockServer(async (request, response) => {
    if (request.url === "/health") {
      json(response, 200, { ok: true });
      return;
    }
    const body = await bodyJson(request);
    if (String(body.model || "").includes("flash")) {
      json(response, 400, { error: { message: "encrypted payload rejected" } });
      return;
    }
    json(response, 200, {
      id: "resp_child",
      status: "completed",
      output: [
        { type: "message", content: [{ type: "output_text", text: "child done" }] },
      ],
      usage: { input_tokens: 12, output_tokens: 3 },
    });
  });
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    CODEX_ROUTER_OAUTH_HEALTH_URL: `http://127.0.0.1:${gateway.port}/health`,
    CODEX_ROUTER_API_HEALTH_URL: `http://127.0.0.1:${gateway.port}/health`,
    CODEX_ROUTER_GROK_OAUTH_HEALTH_URL: `http://127.0.0.1:${gateway.port}/health`,
    CODEX_ROUTER_GATEWAY_HEALTH_URL: `http://127.0.0.1:${gateway.port}/health`,
    MODEL_ROUTER_SUBAGENT_PROOFS: proofsPath,
    CODEX_ROUTER_QUIET: "1",
  });

  const childTurn = (model, headers = {}) =>
    fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify({ model, input: "finish the task" }),
    });

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);

    // A clean completion refines the legacy record, but is not certification.
    const proven = await childTurn("deepseek/deepseek-v4-pro", {
      "x-openai-subagent": "review-child",
    });
    assert.equal(proven.status, 200);

    // A structural rejection becomes negative diagnostic evidence.
    const rejected = await childTurn("deepseek/deepseek-v4-flash", {
      "x-openai-subagent": "review-child",
    });
    assert.equal(rejected.status, 400);

    // The same success without the subagent marker proves nothing.
    const unmarked = await childTurn("deepseek/deepseek-chat");
    assert.equal(unmarked.status, 200);

    const deadline = Date.now() + 3_000;
    let proofs;
    while (Date.now() < deadline) {
      proofs = JSON.parse(readFileSync(proofsPath, "utf8")).proofs;
      if (
        proofs["deepseek/deepseek-v4-pro"].status === "proven" &&
        proofs["deepseek/deepseek-v4-flash"].status === "failed"
      ) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(proofs["deepseek/deepseek-v4-pro"].status, "proven");
    assert.equal(proofs["deepseek/deepseek-v4-flash"].status, "failed");
    assert.match(proofs["deepseek/deepseek-v4-flash"].reason, /400/);
    assert.equal(proofs["deepseek/deepseek-chat"].status, "experimental");
  } finally {
    await stopChild(router);
    await closeServer(gateway.server);
  }
});

// Legacy local `proven` records no longer grant a v2 role. Keep them readable
// for a safe upgrade, but ordinary child traffic must not mutate them: only a
// reviewed repository certificate can now make or revoke the catalog claim.
test("ordinary child traffic does not mutate a legacy local proven record", async () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), "subagent-demote-e2e-"));
  const proofsPath = path.join(stateDir, "multi-agent-proofs.json");
  // Both carry legacy positive evidence. It remains readable but has no
  // authority over the registry certificate.
  writeFileSync(
    proofsPath,
    JSON.stringify({
      version: 1,
      proofs: {
        "deepseek/deepseek-v4-pro": { status: "proven", spawn: { ok: true, status: 200 } },
        "deepseek/deepseek-v4-flash": { status: "proven", spawn: { ok: true, status: 200 } },
      },
    }),
    { mode: 0o600 },
  );

  // deepseek-v4-pro declares autoCompact 900000, so its derived ceiling is two
  // budgets — 1,800,000 tokens of new input — with the child still going. This
  // series is the runaway shape: grow, get compacted (the prompt count falls),
  // redo the same opening work, compact again. It crosses on the sixth turn.
  const promptCounts = [400_000, 900_000, 300_000, 900_000, 300_000, 900_000];
  let served = 0;
  const gateway = await mockServer(async (request, response) => {
    if (request.url === "/health") {
      json(response, 200, { ok: true });
      return;
    }
    const body = await bodyJson(request);
    if (String(body.model || "").includes("flash")) {
      json(response, 400, { error: { message: "encrypted payload rejected" } });
      return;
    }
    const inputTokens = promptCounts[Math.min(served, promptCounts.length - 1)];
    served += 1;
    json(response, 200, {
      id: `resp_child_${served}`,
      output: [{ type: "message", content: [{ type: "output_text", text: "still working" }] }],
      usage: { input_tokens: inputTokens, output_tokens: 4 },
    });
  });
  const routerPort = await openPort();
  const router = run("router.mjs", {
    MODEL_ROUTER_STATE_DIR: stateDir,
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    CODEX_ROUTER_OAUTH_HEALTH_URL: `http://127.0.0.1:${gateway.port}/health`,
    CODEX_ROUTER_API_HEALTH_URL: `http://127.0.0.1:${gateway.port}/health`,
    CODEX_ROUTER_GROK_OAUTH_HEALTH_URL: `http://127.0.0.1:${gateway.port}/health`,
    CODEX_ROUTER_GATEWAY_HEALTH_URL: `http://127.0.0.1:${gateway.port}/health`,
    MODEL_ROUTER_SUBAGENT_PROOFS: proofsPath,
    // Thread identity resolves against rollout files; point it at empty state
    // so the test never walks the developer's own ~/.codex/sessions.
    CODEX_ROUTER_SESSIONS_PATH: path.join(stateDir, "sessions"),
    CODEX_ROUTER_SESSION_INDEX: path.join(stateDir, "session_index.jsonl"),
    CODEX_ROUTER_QUIET: "1",
  });

  const spawnThread = "11111111-2222-4333-8444-555555555555";
  const childTurn = (model, headers = {}) =>
    fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-openai-subagent": "review-child",
        ...headers,
      },
      body: JSON.stringify({ model, input: "finish the task" }),
    });

  const proofFor = async (slug, predicate) => {
    const deadline = Date.now() + 3_000;
    let proof;
    while (Date.now() < deadline) {
      proof = JSON.parse(readFileSync(proofsPath, "utf8")).proofs[slug];
      if (predicate(proof)) return proof;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return proof;
  };

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);

    // A structural rejection does not alter a legacy local record: it was
    // never a valid authority to advertise v2 in the first place.
    const rejected = await childTurn("deepseek/deepseek-v4-flash", {
      "thread-id": "99999999-8888-4777-8666-555555555555",
    });
    assert.equal(rejected.status, 400);
    const flash = await proofFor(
      "deepseek/deepseek-v4-flash",
      (proof) => proof?.status === "proven",
    );
    assert.equal(flash.status, "proven");

    // A looping child likewise leaves the legacy record alone.
    for (let index = 0; index < promptCounts.length; index += 1) {
      const looping = await childTurn("deepseek/deepseek-v4-pro", {
        "thread-id": spawnThread,
      });
      assert.equal(looping.status, 200, `child turn ${index + 1} failed`);
    }
    const pro = await proofFor("deepseek/deepseek-v4-pro", (proof) => proof?.status === "proven");
    assert.equal(pro.status, "proven");
  } finally {
    await stopChild(router);
    await closeServer(gateway.server);
    rmSync(stateDir, { recursive: true, force: true });
  }
});

// The whole value of a per-model subagent effort is that it applies in one
// role and not the other: the same model must keep its normal depth when it is
// the parent. A setting that leaked into parent turns would quietly re-tune
// every conversation on that model.
test("a subagent effort reaches child turns and leaves parent turns alone", async () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), "subagent-effort-e2e-"));
  // The state directory has to be in the environment *before* the module is
  // imported: paths.mjs resolves it once at import time, so importing first
  // and pointing afterwards writes to the real user config instead.
  const previousStateDir = process.env.MODEL_ROUTER_STATE_DIR;
  process.env.MODEL_ROUTER_STATE_DIR = stateDir;
  try {
    const { setSubagentEffort } = await import(
      `../src/multi-agent-state.mjs?e2e=${Date.now()}`
    );
    setSubagentEffort("deepseek/deepseek-v4-pro", "max");
  } finally {
    if (previousStateDir === undefined) delete process.env.MODEL_ROUTER_STATE_DIR;
    else process.env.MODEL_ROUTER_STATE_DIR = previousStateDir;
  }

  const seen = [];
  const gateway = await mockServer(async (request, response) => {
    if (request.url === "/health") {
      json(response, 200, { ok: true });
      return;
    }
    const body = await bodyJson(request);
    seen.push({ model: body.model, effort: body.reasoning_effort });
    json(response, 200, {
      id: "resp_effort",
      output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }],
      usage: { input_tokens: 5, output_tokens: 1 },
    });
  });
  const routerPort = await openPort();
  const router = run("router.mjs", {
    MODEL_ROUTER_STATE_DIR: stateDir,
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    CODEX_ROUTER_OAUTH_HEALTH_URL: `http://127.0.0.1:${gateway.port}/health`,
    CODEX_ROUTER_API_HEALTH_URL: `http://127.0.0.1:${gateway.port}/health`,
    CODEX_ROUTER_GROK_OAUTH_HEALTH_URL: `http://127.0.0.1:${gateway.port}/health`,
    CODEX_ROUTER_GATEWAY_HEALTH_URL: `http://127.0.0.1:${gateway.port}/health`,
    CODEX_ROUTER_QUIET: "1",
  });

  const turn = (model, headers = {}) =>
    fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify({ model, input: "go", reasoning_effort: "low" }),
    });

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);

    const child = await turn("deepseek/deepseek-v4-pro", {
      "x-openai-subagent": "review-child",
    });
    assert.equal(child.status, 200);

    const parent = await turn("deepseek/deepseek-v4-pro");
    assert.equal(parent.status, 200);

    // A model with no configured effort is untouched in either role.
    const other = await turn("deepseek/deepseek-v4-flash", {
      "x-openai-subagent": "review-child",
    });
    assert.equal(other.status, 200);

    assert.equal(seen.length, 3);
    assert.equal(seen[0].effort, "max", "the child turn did not receive the configured effort");
    assert.equal(seen[1].effort, "low", "the parent turn was re-tuned by a subagent setting");
    assert.equal(seen[2].effort, "low", "an unconfigured model was altered");
  } finally {
    // The router meters a turn *after* its response head is on the wire, and
    // `recordUsageEvent` re-creates the state directory (`mkdirSync` with
    // `recursive`) before appending. A bare `kill` only queues the signal, so
    // an unawaited router is still appending while `rmSync` walks the same
    // directory -- it unlinks the children, the router re-creates one, and the
    // final `rmdir` fails with ENOTEMPTY. Wait for the process to be gone
    // before removing what it writes into.
    await stopChild(router);
    await closeServer(gateway.server);
    rmSync(stateDir, { recursive: true, force: true });
  }
});

// Codex never sends a flat `reasoning_effort`: on the Responses API the depth
// travels inside `reasoning`, as `{ effort, summary }`. The gateway derives its
// own effort from that object whenever it is present and that derived value
// wins, so an override written only to the flat field is dropped before any
// provider sees it -- measured against the real LiteLLM adapter, where the
// child turn reached the provider at the parent's effort. Drive the authentic
// client shape so the override has to survive the same precedence.
for (const model of ["deepseek/deepseek-v4-pro", "grok-oauth/grok-4.7"]) {
test(`a subagent effort overrides the effort Codex nested in the reasoning object (${model})`, async () => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), "subagent-effort-nested-"));
  // Written directly rather than through setSubagentEffort: paths.mjs resolves
  // the state directory once per process, so a second in-process import lands
  // in whichever directory the first test claimed.
  writeFileSync(
    path.join(stateDir, "multi-agent-settings.json"),
    `${JSON.stringify({
      version: 2,
      mode: "all",
      enabled: [],
      disabled: [],
      efforts: { [model]: "max" },
    })}\n`,
    { mode: 0o600 },
  );

  const seen = [];
  const gateway = await mockServer(async (request, response) => {
    if (request.url === "/health") {
      json(response, 200, { ok: true });
      return;
    }
    const body = await bodyJson(request);
    seen.push({ reasoning: body.reasoning, effort: body.reasoning_effort, bridge: body.extra_body });
    json(response, 200, {
      id: "resp_effort_nested",
      output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }],
      usage: { input_tokens: 5, output_tokens: 1 },
    });
  });
  const routerPort = await openPort();
  const router = run("router.mjs", {
    MODEL_ROUTER_STATE_DIR: stateDir,
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    CODEX_ROUTER_OAUTH_HEALTH_URL: `http://127.0.0.1:${gateway.port}/health`,
    CODEX_ROUTER_API_HEALTH_URL: `http://127.0.0.1:${gateway.port}/health`,
    CODEX_ROUTER_GROK_OAUTH_HEALTH_URL: `http://127.0.0.1:${gateway.port}/health`,
    CODEX_ROUTER_GATEWAY_HEALTH_URL: `http://127.0.0.1:${gateway.port}/health`,
    CODEX_ROUTER_QUIET: "1",
  });

  // Exactly what Codex puts on the wire: a reasoning object, no flat field.
  const turn = (headers = {}) =>
    fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify({
        model,
        input: "go",
        reasoning: { effort: "low", summary: "auto" },
      }),
    });

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);

    const child = await turn({ "x-openai-subagent": "review-child" });
    assert.equal(child.status, 200);
    const parent = await turn();
    assert.equal(parent.status, 200);

    assert.equal(seen.length, 2);
    assert.equal(
      seen[0].reasoning?.effort,
      "max",
      "the child turn still carried the parent's nested effort",
    );
    assert.equal(
      seen[0].reasoning?.summary,
      "auto",
      "the override discarded the rest of the reasoning object",
    );
    assert.equal(seen[0].effort, "max", "the flat field lost the override");
    assert.equal(
      seen[1].reasoning?.effort,
      "low",
      "the parent turn was re-tuned by a subagent setting",
    );
    assert.equal(seen[1].effort, undefined, "the parent turn grew a flat effort field");
    if (model.startsWith("grok-oauth/")) {
      assert.deepEqual(seen[0].bridge.reasoning_effort, { effort: "max", summary: "auto" },
        "the Chat bridge retained the parent effort before the child override");
      assert.deepEqual(seen[1].bridge.reasoning_effort, { effort: "low", summary: "auto" },
        "the Chat bridge changed the parent effort");
    } else {
      assert.equal(seen[0].bridge?.reasoning_effort, undefined,
        "Grok's bridge changed another provider");
    }
  } finally {
    // See the sibling test above: removing the state directory out from under
    // a router that has been signalled but not awaited is what produced the
    // ENOTEMPTY on this directory.
    await stopChild(router);
    await closeServer(gateway.server);
    rmSync(stateDir, { recursive: true, force: true });
  }
});

}

// #256: spawning a subagent on opencode-go/deepseek-v4-flash made every
// following parent request 400 with "The `reasoning_content` in the thinking
// mode must be passed back to the API". LiteLLM's Responses->chat translation
// drops `reasoning` input items outright, and the carry that compensates for
// that only recognized a tool loop -- reasoning immediately before a
// function_call. A subagent ends in prose, so its reasoning was thrown away
// and the provider was asked to continue a thinking turn it had never been
// shown. The second reporter saw the same 400 with "Compact old tool results"
// on, so aging is switched on here as well: it must age the tool result and
// still leave every reasoning run carried.
test("reasoning survives the replay onto tool-call and prose assistant turns alike", async () => {
  const gatewayBodies = [];
  const gateway = await mockServer(async (request, response) => {
    gatewayBodies.push(await bodyJson(request));
    json(response, 200, { output: [{ type: "message", role: "assistant", content: "ok" }] });
  });
  const stateDir = mkdtempSync(path.join(os.tmpdir(), "reasoning-replay-state-"));
  writeFileSync(
    path.join(stateDir, "tool-result-aging.json"),
    `${JSON.stringify({ version: 1, enabled: true })}\n`,
    "utf8",
  );
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    MODEL_ROUTER_STATE_DIR: stateDir,
    CODEX_ROUTER_QUIET: "1",
  });
  const reasoning = (id, text) => ({
    type: "reasoning",
    id,
    summary: [{ type: "summary_text", text }],
    content: null,
  });
  const input = [
    { type: "message", role: "user", content: [{ type: "input_text", text: "check the log" }] },
    // A single turn can emit several reasoning items before it acts.
    reasoning("rs_1", "The log lives under /var/log."),
    reasoning("rs_2", "Tail it rather than read the whole file."),
    { type: "function_call", call_id: "old", name: "exec_command", arguments: "{}" },
    { type: "function_call_output", call_id: "old", output: "x".repeat(40_000) },
    ...[1, 2, 3, 4].map((n) => ({
      type: "function_call_output",
      call_id: `call-${n}`,
      output: `small result ${n}`,
    })),
    // The shape a subagent always ends on, and the one that used to be lost.
    reasoning("rs_3", "Nothing in the tail looks wrong, so I can say so."),
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "All clear." }] },
    { type: "message", role: "user", content: [{ type: "input_text", text: "and now?" }] },
  ];

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    const tools = [{ type: "function", name: "exec_command", parameters: { type: "object", properties: {} } }];
    const response = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers: {
        Authorization: "Bearer CODEX_CALLER_SECRET",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ model: "deepseek/deepseek-v4-pro", stream: false, tools, input }),
    });
    assert.equal(response.status, 200, await response.text());
    const pending = gatewayBodies[0].input.find(item => item.call_id === "old" && item.output);
    assert.ok(pending.output.startsWith("x".repeat(40_000)));
    assert.match(pending.output, /Router archive readback pending/u);
    const verified = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "deepseek/deepseek-v4-pro", stream: false, tools,
        input: [...input, ...readbackHistory(stateDir, "old")] }),
    });
    assert.equal(verified.status, 200, await verified.text());
    const forwarded = gatewayBodies[1].input;
    const text = (item) =>
      (Array.isArray(item?.content) ? item.content : [])
        .map((part) => (typeof part?.text === "string" ? part.text : ""))
        .join("\n");

    // The aging pass really ran: without it this assertion passes for the
    // wrong reason, and the compaction half of the report goes untested.
    const older = forwarded.find(
      (item) => item?.type === "function_call_output" && item.call_id === "old",
    );
    assert.match(older.output, /compacted by Codex Router/);

    // The whole reasoning run reaches the assistant message LiteLLM will fold
    // the tool call into, not just the item nearest the call.
    const callIndex = forwarded.findIndex((item) => item?.type === "function_call");
    const beforeCall = forwarded[callIndex - 1];
    assert.equal(beforeCall.type, "message");
    assert.equal(beforeCall.role, "assistant");
    assert.match(text(beforeCall), /The log lives under \/var\/log\./);
    assert.match(text(beforeCall), /Tail it rather than read the whole file\./);

    // The prose answer carries its own reasoning and still says what it said.
    const answer = forwarded.find(
      (item) => item?.type === "message" && item.role === "assistant" && /All clear\./.test(text(item)),
    );
    assert.match(text(answer), /Nothing in the tail looks wrong/);

    // One assistant message per turn: two in a row is what several strict
    // chat-completions providers reject.
    for (let index = 1; index < forwarded.length; index += 1) {
      const previous = forwarded[index - 1];
      const current = forwarded[index];
      if (previous?.role !== "assistant" || current?.role !== "assistant") continue;
      assert.fail("two assistant messages ended up back to back");
    }
  } finally {
    await stopChild(router);
    await closeServer(gateway.server);
    rmSync(stateDir, { recursive: true, force: true });
  }
});

["zai-coding/glm-5.3", "deepseek/deepseek-v4-flash", "commandcode/deepseek-v4-flash"].forEach((routedModel) => test(`${routedModel} reasoning stays structurally separate while crossing the Responses bridge`, async () => {
  const gatewayBodies = [];
  const gateway = await mockServer(async (request, response) => {
    gatewayBodies.push(await bodyJson(request));
    json(response, 200, { output: [{ type: "message", role: "assistant", content: "ok" }] });
  });
  const stateDir = mkdtempSync(path.join(os.tmpdir(), "glm-reasoning-replay-state-"));
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    MODEL_ROUTER_STATE_DIR: stateDir,
    CODEX_ROUTER_QUIET: "1",
  });
  const input = [
    { type: "message", role: "user", content: [{ type: "input_text", text: "first" }] },
    {
      type: "reasoning",
      id: "rs_glm_tool",
      summary: [{ type: "summary_text", text: "tool-call reasoning" }],
      content: null,
    },
    { type: "reasoning", content: [{ type: "reasoning_text", text: "tool detail" }] },
    { type: "function_call", call_id: "glm-call", name: "lookup_number", arguments: "{}" },
    { type: "function_call_output", call_id: "glm-call", output: "323" },
    {
      type: "reasoning",
      id: "rs_glm_answer",
      content: "provider-native reasoning",
    },
    {
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: "visible answer" }],
    },
    { type: "message", role: "user", content: [{ type: "input_text", text: "follow up" }] },
  ];

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    const response = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers: {
        Authorization: "Bearer CODEX_CALLER_SECRET",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ model: routedModel, stream: false, input }),
    });
    assert.equal(response.status, 200, await response.text());
    const forwarded = gatewayBodies[0].input;
    const callIndex = forwarded.findIndex((item) => item?.type === "function_call");
    const beforeCall = forwarded[callIndex - 1];
    assert.equal(beforeCall?.role, "assistant");
    assert.deepEqual(beforeCall.content, [{ type: "thinking", text: "tool-call reasoning\ntool detail" }]);
    assert.equal(forwarded.some((item) => item.type === "reasoning"), false);
    for (const text of ["tool-call reasoning", "tool detail", "provider-native reasoning"]) {
      assert.equal(JSON.stringify(forwarded).split(text).length - 1, 1);
    }

    const assistant = forwarded.find(
      (item) =>
        item?.type === "message" &&
        item.role === "assistant" &&
        Array.isArray(item.content) &&
        item.content.some((part) => part?.text === "visible answer"),
    );
    assert.ok(assistant);
    const parts = assistant.content;
    assert.deepEqual(parts[0], { type: "thinking", text: "provider-native reasoning" });
    assert.deepEqual(parts[1], { type: "output_text", text: "visible answer" });
    assert.equal(
      parts.filter((part) => part.type === "output_text").some((part) => /reasoning/.test(part.text)),
      false,
      "provider reasoning leaked into visible assistant content",
    );

    // #653's exact boundary: a prose answer followed by a no-tool request to
    // repeat it. The marker is present only in the prior assistant answer.
    const marker = "QRTZN-0731-VLKXW";
    const followup = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: routedModel,
        stream: false,
        input: [
          { type: "message", role: "user", content: "Generate a marker. Do not call tools." },
          { type: "reasoning", summary: [{ type: "summary_text", text: "Check the marker format." }] },
          { type: "message", role: "assistant", content: `MARKER: ${marker}` },
          { type: "message", role: "user", content: "Repeat your preceding marker and append ACK-2." },
        ],
      }),
    });
    assert.equal(followup.status, 200, await followup.text());
    const replay = gatewayBodies.at(-1).input;
    const answers = replay.filter((item) => item.role === "assistant");
    assert.equal(answers.length, 1);
    assert.deepEqual(answers[0].content, [
      { type: "thinking", text: "Check the marker format." },
      { type: "output_text", text: `MARKER: ${marker}` },
    ]);
    assert.equal(JSON.stringify(replay).split(marker).length - 1, 1);
    assert.equal(replay.at(-1).role, "user");
  } finally {
    await stopChild(router);
    await closeServer(gateway.server);
    rmSync(stateDir, { recursive: true, force: true });
  }
}));

// #292: the same "The `reasoning_content` in the thinking mode must be passed
// back to the API" 400, but reached without a subagent and without a tool call
// anywhere -- a thinking-mode answer followed by an ordinary follow-up in the
// same conversation. #256's coverage drives that carry through a tool loop and
// a subagent-shaped tail in one array, so the plainest path a user can walk is
// only covered incidentally there. Pinned separately: a regression that broke
// just this shape would still leave #256's test green.
test("a plain follow-up after a thinking turn replays its reasoning", async () => {
  const gatewayBodies = [];
  const gateway = await mockServer(async (request, response) => {
    gatewayBodies.push(await bodyJson(request));
    json(response, 200, { output: [{ type: "message", role: "assistant", content: "ok" }] });
  });
  const stateDir = mkdtempSync(path.join(os.tmpdir(), "reasoning-followup-state-"));
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    MODEL_ROUTER_STATE_DIR: stateDir,
    CODEX_ROUTER_QUIET: "1",
  });
  // Exactly what Codex replays on turn two: the first prompt, the reasoning it
  // stored for the thinking answer (`content: null`, which is the shape
  // LiteLLM's Responses->chat translation drops outright), that answer, and
  // the follow-up. No function_call, no custom_tool_call, no subagent.
  const input = [
    { type: "message", role: "user", content: [{ type: "input_text", text: "who wrote Dune?" }] },
    {
      type: "reasoning",
      id: "rs_292",
      summary: [{ type: "summary_text", text: "Dune is Frank Herbert's, published 1965." }],
      content: null,
    },
    {
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: "Frank Herbert." }],
    },
    { type: "message", role: "user", content: [{ type: "input_text", text: "and the sequel?" }] },
  ];

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    const response = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers: {
        Authorization: "Bearer CODEX_CALLER_SECRET",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "opencode-go/deepseek-v4-flash",
        stream: false,
        input,
      }),
    });
    assert.equal(response.status, 200, await response.text());
    const forwarded = gatewayBodies[0].input;
    const text = (item) =>
      (Array.isArray(item?.content) ? item.content : [])
        .map((part) => (typeof part?.text === "string" ? part.text : ""))
        .join("\n");

    // The reasoning reaches the provider on the assistant turn it produced --
    // as message content, the only place the translation preserves it.
    const answer = forwarded.find(
      (item) => item?.type === "message" && item.role === "assistant",
    );
    assert.ok(answer, "the assistant turn never reached the provider");
    assert.match(
      text(answer),
      /Dune is Frank Herbert's, published 1965\./,
      "the thinking-mode reasoning was dropped before the provider saw it",
    );
    // And the answer itself is still there: the carry prepends, never replaces.
    assert.match(text(answer), /Frank Herbert\./);
    // The follow-up is still the last thing the provider is asked about.
    assert.equal(forwarded.at(-1).role, "user");

    // One assistant message, not two in a row -- the shape opencode Go's
    // Console endpoint rejects outright.
    for (let index = 1; index < forwarded.length; index += 1) {
      if (forwarded[index - 1]?.role !== "assistant") continue;
      if (forwarded[index]?.role !== "assistant") continue;
      assert.fail("two assistant messages ended up back to back");
    }
  } finally {
    await stopChild(router);
    await closeServer(gateway.server);
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("router exposes Grok summaries as one canonical Codex reasoning item", async () => {
  const model = "grok-oauth-grok-4-6";
  const summary = "Проверяю контекст.";
  const reasoning = {
    id: "rs_grok_live",
    type: "reasoning",
    status: "completed",
    summary: [{ type: "summary_text", text: summary }],
  };
  const message = {
    id: "msg_grok_live",
    type: "message",
    status: "completed",
    role: "assistant",
    content: [{ type: "output_text", text: "Готово.", annotations: [] }],
  };
  const source = [
    {
      type: "response.created",
      response: { id: "resp_grok_live", object: "response", status: "in_progress", output: [] },
    },
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { ...message, status: "in_progress", content: [] },
    },
    {
      type: "response.content_part.added",
      item_id: message.id,
      output_index: 0,
      content_index: 0,
      part: { type: "output_text", text: "", annotations: [] },
    },
    {
      type: "response.reasoning_summary_text.delta",
      item_id: "rs_hash_first_delta",
      output_index: 0,
      delta: "Проверяю ",
    },
    {
      type: "response.reasoning_summary_text.delta",
      item_id: "rs_hash_second_delta",
      output_index: 0,
      delta: "контекст.",
    },
    {
      type: "response.reasoning_summary_text.done",
      item_id: "rs_hash_final",
      output_index: 0,
      summary_index: 0,
      text: summary,
    },
    {
      type: "response.reasoning_summary_part.done",
      item_id: "rs_hash_final",
      output_index: 0,
      summary_index: 0,
      part: { type: "summary_text", text: summary },
    },
    {
      type: "response.output_text.delta",
      item_id: message.id,
      output_index: 0,
      content_index: 0,
      delta: "Готово.",
    },
    {
      type: "response.output_text.done",
      item_id: message.id,
      output_index: 0,
      content_index: 0,
      text: "Готово.",
    },
    {
      type: "response.content_part.done",
      item_id: message.id,
      output_index: 0,
      content_index: 0,
      part: { type: "reasoning_text", reasoning: summary },
    },
    { type: "response.output_item.done", output_index: 0, item: message },
    {
      type: "response.completed",
      response: {
        id: "resp_grok_live",
        object: "response",
        status: "completed",
        output: [
          {
            type: "reasoning",
            id: "rs_final_hash",
            status: "completed",
            role: "assistant",
            content: [{ type: "output_text", text: summary, annotations: [] }],
          },
          { ...message, id: "chatcmpl_final" },
        ],
        usage: { input_tokens: 5, output_tokens: 8, total_tokens: 13 },
      },
    },
  ].map((event) => `data: ${JSON.stringify({ ...event, model })}\n\n`).join("");
  const gateway = await mockServer(async (request, response) => {
    await bodyJson(request);
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(`${source}data: [DONE]\n\n`);
  });
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    CODEX_ROUTER_QUIET: "1",
  });

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    const response = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "grok-oauth/grok-4.6",
        input: "проверь",
        stream: true,
      }),
    });
    const text = await response.text();
    assert.equal(response.status, 200, text);
    const output = text.split(/\r?\n/u)
      .filter((line) => line.startsWith("data: {"))
      .map((line) => JSON.parse(line.slice(5).trimStart()));
    const reasoningEvents = output.filter(
      (event) => event.item?.type === "reasoning" || event.type.startsWith("response.reasoning_"),
    );
    assert.deepEqual(reasoningEvents.map((event) => event.type), [
      "response.output_item.added",
      "response.reasoning_summary_part.added",
      "response.reasoning_summary_text.delta",
      "response.reasoning_summary_text.delta",
      "response.reasoning_summary_text.done",
      "response.reasoning_summary_part.done",
      "response.output_item.done",
    ]);
    assert.ok(reasoningEvents.every(
      (event) => (event.item_id ?? event.item?.id) === "rs_hash_first_delta",
    ));
    assert.deepEqual(
      output.find((event) => event.type === "response.completed").response.output[0],
      { ...reasoning, id: "rs_hash_first_delta" },
    );
  } finally {
    await stopChild(router);
    await closeServer(gateway.server);
  }
});

test("router exposes Chat Completions reasoning behind a Desktop-sized prelude", async () => {
  // Shape captured from commandcode/hy4-preview through pinned LiteLLM: the
  // message opens first, every reasoning delta carries a fresh hashed id, and
  // response.created echoes the whole Codex tool list.
  const model = "commandcode-hy4-preview";
  const tools = Array.from({ length: 400 }, (_, index) => ({
    type: "function",
    name: `mcp__server__tool_${index}`,
    description: "d".repeat(900),
    parameters: { type: "object", properties: {} },
  }));
  const message = {
    id: "msg_hy4_live",
    type: "message",
    status: "completed",
    role: "assistant",
    content: [{ type: "output_text", text: "17 × 23 = 391", annotations: [] }],
  };
  const deltas = ["We need ", "to multiply ", "17 by 23."];
  const events = [
    {
      type: "response.created",
      response: { id: "resp_hy4_live", object: "response", status: "in_progress", output: [], tools },
    },
    { type: "response.output_item.added", output_index: 0, item: { ...message, status: "in_progress", content: [] } },
    {
      type: "response.content_part.added",
      item_id: message.id,
      output_index: 0,
      content_index: 0,
      part: { type: "output_text", text: "", annotations: [] },
    },
    ...deltas.map((delta, index) => ({
      type: "response.reasoning_summary_text.delta",
      item_id: `rs_${index % 2 ? "-" : ""}${8812 + index}`,
      output_index: 0,
      delta,
    })),
    { type: "response.output_text.delta", item_id: message.id, output_index: 0, content_index: 0, delta: "17 × 23 = 391" },
    { type: "response.output_text.done", item_id: message.id, output_index: 0, content_index: 0, text: "17 × 23 = 391" },
    {
      type: "response.content_part.done",
      item_id: message.id,
      output_index: 0,
      content_index: 0,
      part: { type: "output_text", text: "17 × 23 = 391", annotations: [] },
    },
    { type: "response.output_item.done", output_index: 0, item: message },
    {
      type: "response.completed",
      response: {
        id: "resp_hy4_live",
        object: "response",
        status: "completed",
        output: [
          {
            type: "reasoning",
            id: "rs_-3845156871622966097",
            status: "completed",
            role: "assistant",
            content: [{ type: "output_text", text: deltas.join(""), annotations: [] }],
          },
          { ...message, id: "bc79c12a-17eb-40cf-a7a4-c36547db556d" },
        ],
        usage: { input_tokens: 5, output_tokens: 8, total_tokens: 13 },
      },
    },
  ];
  const source = events.map((event) => `data: ${JSON.stringify({ ...event, model })}\n\n`).join("");
  assert.ok(Buffer.byteLength(source.split("\n\n", 1)[0]) > 256 * 1024);
  const gateway = await mockServer(async (request, response) => {
    await bodyJson(request);
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(`${source}data: [DONE]\n\n`);
  });
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    CODEX_ROUTER_QUIET: "1",
  });

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    const response = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "commandcode/hy4-preview", input: "17*23?", stream: true }),
    });
    const text = await response.text();
    assert.equal(response.status, 200, text);
    const output = text.split(/\r?\n/u)
      .filter((line) => line.startsWith("data: {"))
      .map((line) => JSON.parse(line.slice(5).trimStart()));
    const reasoningEvents = output.filter(
      (event) => event.item?.type === "reasoning" || event.type.startsWith("response.reasoning_"),
    );
    assert.deepEqual(reasoningEvents.map((event) => event.type), [
      "response.output_item.added",
      "response.reasoning_summary_part.added",
      "response.reasoning_summary_text.delta",
      "response.reasoning_summary_text.delta",
      "response.reasoning_summary_text.delta",
      "response.reasoning_summary_text.done",
      "response.reasoning_summary_part.done",
      "response.output_item.done",
    ]);
    assert.ok(reasoningEvents.every((event) => (event.item_id ?? event.item?.id) === "rs_8812"));
    assert.ok(reasoningEvents.every((event) => event.output_index === 0));
    assert.ok(output
      .filter((event) => event.item_id === message.id || event.item?.id === message.id)
      .every((event) => event.output_index === 1));
    const completed = output.find((event) => event.type === "response.completed").response.output;
    assert.deepEqual(completed.map((item) => [item.type, item.id]), [
      ["reasoning", "rs_8812"],
      ["message", message.id],
    ]);
    assert.deepEqual(completed[0].summary, [{ type: "summary_text", text: deltas.join("") }]);
    assert.equal(completed[1].content[0].text, "17 × 23 = 391");
  } finally {
    await stopChild(router);
    await closeServer(gateway.server);
  }
});

test("router normalizes direct DeepSeek's live reasoning bridge and removes its blank", async () => {
  const model = "deepseek-v4-flash";
  const reasoningText = "Inspect the request, then call the tool exactly once.";
  const blankMessage = {
    id: "msg_direct_live",
    type: "message",
    status: "completed",
    role: "assistant",
    content: [{ type: "output_text", text: "", annotations: [] }],
  };
  const functionCall = {
    id: "call_direct_live",
    type: "function_call",
    call_id: "call_direct_live",
    name: "exec_command",
    arguments: "{}",
    status: "completed",
  };
  const terminalReasoning = {
    id: "rs_-8853496868378332836",
    type: "reasoning",
    status: "completed",
    role: "assistant",
    content: [{ type: "output_text", text: reasoningText, annotations: [] }],
  };
  const terminalBlank = {
    ...blankMessage,
    id: "04847f40-ed33-4239-80d2-d392fe38fcc3",
    content: [{ type: "output_text", annotations: [] }],
  };
  const normalizedReasoning = {
    id: terminalReasoning.id,
    type: "reasoning",
    status: "completed",
    summary: [{ type: "summary_text", text: reasoningText }],
  };
  const gateway = await mockServer(async (request, response) => {
    await bodyJson(request);
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    const events = [
      {
        type: "response.created",
        response: {
          id: "resp_direct_live_open",
          model,
          object: "response",
          status: "in_progress",
          error: null,
          output: [],
        },
        model,
      },
      {
        type: "response.in_progress",
        response: {
          id: "resp_direct_live_open",
          model,
          object: "response",
          status: "in_progress",
          error: null,
          output: [],
        },
        model,
      },
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { ...blankMessage, status: "in_progress", content: [] },
        model,
      },
      {
        type: "response.content_part.added",
        item_id: blankMessage.id,
        output_index: 0,
        content_index: 0,
        part: { type: "output_text", text: "", annotations: [] },
        model,
      },
      {
        type: "response.reasoning_summary_text.delta",
        item_id: blankMessage.id,
        output_index: 0,
        delta: "Inspect the request, then ",
        model,
      },
      {
        type: "response.reasoning_summary_text.delta",
        item_id: blankMessage.id,
        output_index: 0,
        delta: "call the tool exactly once.",
        model,
      },
      {
        type: "response.output_item.added",
        output_index: 1,
        item: { ...functionCall, arguments: "", status: "in_progress" },
        model,
      },
      {
        type: "response.function_call_arguments.delta",
        item_id: functionCall.id,
        output_index: 1,
        delta: "{}",
        model,
      },
      {
        type: "response.function_call_arguments.done",
        item_id: functionCall.id,
        output_index: 1,
        arguments: "{}",
        model,
      },
      {
        type: "response.output_item.done",
        output_index: 1,
        sequence_number: 16,
        item: functionCall,
        model,
      },
      {
        type: "response.output_text.done",
        item_id: blankMessage.id,
        output_index: 0,
        content_index: 0,
        text: "",
        model,
      },
      {
        type: "response.content_part.done",
        item_id: blankMessage.id,
        output_index: 0,
        content_index: 0,
        part: { type: "reasoning_text", reasoning: reasoningText },
        model,
      },
      {
        type: "response.output_item.done",
        output_index: 0,
        sequence_number: 1,
        item: blankMessage,
        model,
      },
      {
        type: "response.completed",
        response: {
          id: "resp_direct_live_closed",
          model,
          object: "response",
          status: "completed",
          error: null,
          output: [terminalReasoning, terminalBlank, functionCall],
          usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 },
        },
        model,
      },
    ];
    response.end(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""));
  });
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    CODEX_ROUTER_QUIET: "1",
  });

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    const response = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "deepseek/deepseek-v4-flash-vision-exp",
        input: "list files",
        stream: true,
      }),
    });
    const text = await response.text();
    assert.equal(response.status, 200, text);
    const events = text.split(/\r?\n/)
      .filter((line) => line.startsWith("data: {"))
      .map((line) => JSON.parse(line.slice(5).trim()));
    assert.equal(text.includes(blankMessage.id), false);
    assert.equal(text.includes(terminalBlank.id), false);
    const reasoningEvents = events.filter(
      (event) => (event.item_id ?? event.item?.id) === terminalReasoning.id,
    );
    assert.deepEqual(
      reasoningEvents.map((event) => [event.type, event.output_index]),
      [
        ["response.output_item.added", 0],
        ["response.reasoning_summary_part.added", 0],
        ["response.reasoning_summary_text.delta", 0],
        ["response.reasoning_summary_text.delta", 0],
        ["response.reasoning_summary_text.done", 0],
        ["response.reasoning_summary_part.done", 0],
        ["response.output_item.done", 0],
      ],
    );
    const toolEvents = events.filter(
      (event) => (event.item_id ?? event.item?.id) === functionCall.id,
    );
    assert.ok(toolEvents.length >= 3);
    assert.ok(toolEvents.every((event) => event.output_index === 1));
    assert.deepEqual(
      events.filter((event) => event.sequence_number !== undefined)
        .map((event) => event.sequence_number),
      [16],
    );
    assert.deepEqual(
      events.find((event) => event.type === "response.completed").response.output,
      [normalizedReasoning, functionCall],
    );
  } finally {
    await stopChild(router);
    await closeServer(gateway.server);
  }
});

test("router compacts translated OpenCode routes and pins subagents on both route types", async () => {
  const blank = {
    id: "msg_blank",
    type: "message",
    status: "completed",
    role: "assistant",
    content: [{ type: "output_text", text: "", annotations: [] }],
  };
  const terminalBlank = {
    ...blank,
    id: "chatcmpl_tool_only",
    content: [{ type: "output_text", annotations: [] }],
  };
  const tool = {
    id: "call_list",
    type: "function_call",
    call_id: "call_id",
    name: "collaboration__spawn_agent",
    arguments: "{}",
    status: "completed",
  };
  const restoredTool = (model) => ({
    ...tool,
    name: "spawn_agent",
    namespace: "collaboration",
    arguments: JSON.stringify({ model }),
  });
  const tools = [{
    type: "namespace",
    name: "collaboration",
    tools: [{
      type: "function",
      name: "spawn_agent",
      inputSchema: { type: "object", properties: {} },
    }],
  }];
  const source = [
    {
      type: "response.created",
      response: {
        id: "resp_tool_only",
        object: "response",
        status: "in_progress",
        error: null,
        output: [],
      },
    },
    { type: "response.output_item.added", output_index: 0, item: { ...blank, status: "in_progress", content: [] } },
    {
      type: "response.output_item.added",
      output_index: 1,
      item: { ...tool, arguments: "", status: "in_progress" },
    },
    { type: "response.output_item.done", output_index: 1, item: tool },
    { type: "response.output_item.done", output_index: 0, item: blank },
    {
      type: "response.completed",
      response: {
        id: "resp_tool_only",
        object: "response",
        status: "completed",
        error: null,
        output: [terminalBlank, tool],
        usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 },
      },
    },
  ].map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
  const gateway = await mockServer(async (request, response) => {
    await bodyJson(request);
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(source);
  });
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    CODEX_ROUTER_QUIET: "1",
  });

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    const translatedResponse = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "opencode-go/deepseek-v4-flash",
        input: "list files",
        stream: true,
        tools,
      }),
    });
    const translatedText = await translatedResponse.text();
    assert.equal(translatedResponse.status, 200, translatedText);
    const translatedEvents = translatedText.split(/\r?\n/)
      .filter((line) => line.startsWith("data: {"))
      .map((line) => JSON.parse(line.slice(5).trim()));
    assert.equal(translatedText.includes(blank.id), false);
    assert.equal(translatedText.includes(terminalBlank.id), false);
    const translatedToolEvent = translatedEvents.find(
      (event) => event.item?.id === tool.id,
    );
    assert.equal(translatedToolEvent.output_index, 0);
    assert.deepEqual(
      {
        id: translatedToolEvent.item.id,
        name: translatedToolEvent.item.name,
        namespace: translatedToolEvent.item.namespace,
      },
      { id: tool.id, name: "spawn_agent", namespace: "collaboration" },
    );
    assert.deepEqual(
      translatedEvents.find((event) => event.type === "response.completed").response.output,
      [restoredTool("opencode-go/deepseek-v4-flash")],
    );

    const nativeResponse = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "opencode-go-responses/gpt-5.6-luna",
        input: "list files",
        stream: true,
        tools,
      }),
    });
    const nativeText = await nativeResponse.text();
    assert.equal(nativeResponse.status, 200, nativeText);
    const nativeEvents = nativeText.split(/\r?\n/)
      .filter((line) => line.startsWith("data: {"))
      .map((line) => JSON.parse(line.slice(5).trim()));
    assert.ok(nativeText.includes(blank.id));
    assert.equal(
      nativeEvents.find((event) => event.item?.id === tool.id).output_index,
      1,
    );
    assert.deepEqual(
      nativeEvents.find((event) => event.type === "response.completed").response.output,
      // The kept blank message precedes a tool call, so it is labelled commentary.
      [{ ...terminalBlank, phase: "commentary" }, restoredTool("opencode-go-responses/gpt-5.6-luna")],
    );
  } finally {
    await stopChild(router);
    await closeServer(gateway.server);
  }
});

// LiteLLM's Chat Completions bridge echoes the request's instructions and full
// tools array in response.created and response.in_progress. A Codex Desktop
// tool list makes that frame larger than 256 KiB and denser than 8 KiB JSON
// members; a mock gateway with a bare envelope never exercises either bound.
function desktopSizedToolList() {
  return Array.from({ length: 300 }, (_, index) => ({
    type: "function",
    name: index === 0 ? "exec_command" : `mcp__server_${index % 12}__tool_${index}`,
    description: `Tool ${index}. ${"d".repeat(600)}`,
    strict: false,
    parameters: {
      type: "object",
      properties: Object.fromEntries(Array.from({ length: 8 }, (_, field) => [
        `field_${field}`,
        { type: "string", description: `Field ${field} of tool ${index}.` },
      ])),
      required: ["field_0"],
      additionalProperties: false,
    },
  }));
}

function jsonMemberCount(value) {
  if (Array.isArray(value)) {
    return value.reduce((count, entry) => count + jsonMemberCount(entry), 0);
  }
  if (value === null || typeof value !== "object") return 0;
  return Object.values(value)
    .reduce((count, entry) => count + 1 + jsonMemberCount(entry), 0);
}

test("router keeps DeepSeek message repairs behind a Desktop-sized prelude", async () => {
  const model = "deepseek-v4-flash";
  const reasoningText = "Inspect the request, then call the tool exactly once.";
  const blankMessage = {
    id: "msg_desktop_blank",
    type: "message",
    status: "completed",
    role: "assistant",
    content: [{ type: "output_text", text: "", annotations: [] }],
  };
  const functionCall = {
    id: "call_desktop",
    type: "function_call",
    call_id: "call_desktop",
    name: "exec_command",
    arguments: "{}",
    status: "completed",
  };
  const terminalReasoning = {
    id: "rs_-8853496868378332836",
    type: "reasoning",
    status: "completed",
    role: "assistant",
    content: [{ type: "output_text", text: reasoningText, annotations: [] }],
  };
  const terminalBlank = {
    ...blankMessage,
    id: "04847f40-ed33-4239-80d2-d392fe38fcc3",
    content: [{ type: "output_text", annotations: [] }],
  };
  const sources = new Map();
  const gateway = await mockServer(async (request, response) => {
    const body = await bodyJson(request);
    const direct = body.input === "direct";
    // Echo what the router forwarded, exactly where LiteLLM puts it.
    const envelope = (id, extra = {}) => ({
      id,
      ...extra,
      object: "response",
      status: "in_progress",
      error: null,
      instructions: body.instructions ?? null,
      output: [],
      tool_choice: "auto",
      tools: body.tools ?? [],
    });
    const events = direct
      ? [
          { type: "response.created", response: envelope("resp_desktop_open", { model }), model },
          { type: "response.in_progress", response: envelope("resp_desktop_open", { model }), model },
          {
            type: "response.output_item.added",
            output_index: 0,
            item: { ...blankMessage, status: "in_progress", content: [] },
            model,
          },
          {
            type: "response.content_part.added",
            item_id: blankMessage.id,
            output_index: 0,
            content_index: 0,
            part: { type: "output_text", text: "", annotations: [] },
            model,
          },
          {
            type: "response.reasoning_summary_text.delta",
            item_id: blankMessage.id,
            output_index: 0,
            delta: "Inspect the request, then ",
            model,
          },
          {
            type: "response.reasoning_summary_text.delta",
            item_id: blankMessage.id,
            output_index: 0,
            delta: "call the tool exactly once.",
            model,
          },
          {
            type: "response.output_item.added",
            output_index: 1,
            item: { ...functionCall, arguments: "", status: "in_progress" },
            model,
          },
          {
            type: "response.function_call_arguments.delta",
            item_id: functionCall.id,
            output_index: 1,
            delta: "{}",
            model,
          },
          {
            type: "response.function_call_arguments.done",
            item_id: functionCall.id,
            output_index: 1,
            arguments: "{}",
            model,
          },
          {
            type: "response.output_item.done",
            output_index: 1,
            sequence_number: 16,
            item: functionCall,
            model,
          },
          {
            type: "response.output_text.done",
            item_id: blankMessage.id,
            output_index: 0,
            content_index: 0,
            text: "",
            model,
          },
          {
            type: "response.content_part.done",
            item_id: blankMessage.id,
            output_index: 0,
            content_index: 0,
            part: { type: "reasoning_text", reasoning: reasoningText },
            model,
          },
          {
            type: "response.output_item.done",
            output_index: 0,
            sequence_number: 1,
            item: blankMessage,
            model,
          },
          {
            type: "response.completed",
            response: {
              id: "resp_desktop_closed",
              model,
              object: "response",
              status: "completed",
              error: null,
              output: [terminalReasoning, terminalBlank, functionCall],
              usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 },
            },
            model,
          },
        ]
      : [
          { type: "response.created", response: envelope("resp_desktop_tool_only") },
          {
            type: "response.output_item.added",
            output_index: 0,
            item: { ...blankMessage, status: "in_progress", content: [] },
          },
          {
            type: "response.output_item.added",
            output_index: 1,
            item: { ...functionCall, arguments: "", status: "in_progress" },
          },
          { type: "response.output_item.done", output_index: 1, item: functionCall },
          { type: "response.output_item.done", output_index: 0, item: blankMessage },
          {
            type: "response.completed",
            response: {
              id: "resp_desktop_tool_only",
              object: "response",
              status: "completed",
              error: null,
              output: [terminalBlank, functionCall],
              usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 },
            },
          },
        ];
    const source = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
    sources.set(body.input, source);
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(source);
  });
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    CODEX_ROUTER_QUIET: "1",
  });
  const turn = async (slug, input) => {
    const response = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: slug,
        input,
        stream: true,
        instructions: `You are Codex. ${"i".repeat(16 * 1024)}`,
        tools: desktopSizedToolList(),
      }),
    });
    const text = await response.text();
    assert.equal(response.status, 200, text);
    // The fixture only proves something if the echoed prelude crossed both
    // pre-commit bounds that used to switch the repair off.
    const [prelude] = sources.get(input).split("\n\n", 1);
    assert.ok(Buffer.byteLength(prelude) > 256 * 1024, "prelude is not Desktop-sized");
    assert.ok(
      jsonMemberCount(JSON.parse(prelude.slice(5))) > 8 * 1024,
      "prelude is not Desktop-dense",
    );
    const events = text.split(/\r?\n/)
      .filter((line) => line.startsWith("data: {"))
      .map((line) => JSON.parse(line.slice(5).trim()));
    return { text, events };
  };

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);

    const translated = await turn("opencode-go/deepseek-v4-flash", "translated");
    assert.equal(translated.text.includes(blankMessage.id), false);
    assert.equal(translated.text.includes(terminalBlank.id), false);
    assert.equal(
      translated.events.find((event) => event.item?.id === functionCall.id).output_index,
      0,
    );
    assert.deepEqual(
      translated.events.find((event) => event.type === "response.completed").response.output,
      [functionCall],
    );

    const direct = await turn("deepseek/deepseek-v4-flash-vision-exp", "direct");
    assert.equal(direct.text.includes(blankMessage.id), false);
    assert.equal(direct.text.includes(terminalBlank.id), false);
    assert.deepEqual(
      direct.events
        .filter((event) => (event.item_id ?? event.item?.id) === terminalReasoning.id)
        .map((event) => [event.type, event.output_index]),
      [
        ["response.output_item.added", 0],
        ["response.reasoning_summary_part.added", 0],
        ["response.reasoning_summary_text.delta", 0],
        ["response.reasoning_summary_text.delta", 0],
        ["response.reasoning_summary_text.done", 0],
        ["response.reasoning_summary_part.done", 0],
        ["response.output_item.done", 0],
      ],
    );
    assert.ok(direct.events
      .filter((event) => (event.item_id ?? event.item?.id) === functionCall.id)
      .every((event) => event.output_index === 1));
    assert.deepEqual(
      direct.events.find((event) => event.type === "response.completed").response.output,
      [
        {
          id: terminalReasoning.id,
          type: "reasoning",
          status: "completed",
          summary: [{ type: "summary_text", text: reasoningText }],
        },
        functionCall,
      ],
    );
  } finally {
    await stopChild(router);
    await closeServer(gateway.server);
  }
});

test("router response pipelines preserve ambiguous provider bytes exactly", async () => {
  const validNamespaceEvent = Buffer.from(
    'data: {"type":"response.output_item.done","item":{"type":"function_call","name":"collaboration__spawn_agent","arguments":"{}"}}\r\n\r\n',
    "utf8",
  );
  const duplicateSse = Buffer.concat([
    Buffer.from(
      'data: {"type":"response.output_item.done","item":{"type":"function_call","name":"ordinary","\\u006eame":"collaboration__spawn_agent","arguments":"{}"}}\r\n\r\n',
      "utf8",
    ),
    validNamespaceEvent,
  ]);
  const malformedSse = Buffer.concat([
    Buffer.from('data: {"type":\r\n\r\n', "utf8"),
    validNamespaceEvent,
  ]);
  const invalidSse = Buffer.concat([
    Buffer.from("data: ", "ascii"),
    Buffer.from([0xff, 0xfe]),
    Buffer.from("\r\n\r\n", "ascii"),
    validNamespaceEvent,
  ]);
  const duplicateJson = Buffer.from(
    '{"output":[{"type":"function_call","name":"ordinary","\\u006eame":"collaboration__spawn_agent","arguments":"{}"}]}',
    "utf8",
  );
  const malformedJson = Buffer.from('{"output":[', "utf8");
  const invalidJson = Buffer.concat([
    Buffer.from(
      '{"output":[{"type":"function_call","name":"collaboration__spawn_agent","note":"',
      "utf8",
    ),
    Buffer.from([0xff]),
    Buffer.from('","arguments":"{}"}]}', "utf8"),
  ]);
  const postCommitMarker = "raw-flattened-done-must-not-leak";
  const postCommitFailure = Buffer.from(
    'event: response.output_item.added\n' +
      'data: {"type":"response.output_item.added","item":{"type":"function_call","name":"collaboration__spawn_agent","arguments":""}}\n\n' +
      'event: response.output_item.done\n' +
      `data: {"type":"response.output_item.done","raw_marker":"${postCommitMarker}","item":{"type":"function_call","name":"collaboration__spawn_agent"\n\n`,
    "utf8",
  );
  const lifecycleMarker = "raw-special-lifecycle-close-must-not-leak";
  const lifecycleFailure = Buffer.from(
    'event: response.output_item.added\n' +
      'data: {"type":"response.output_item.added","item":{"type":"function_call","id":"fc_lifecycle","call_id":"call_lifecycle","name":"apply_patch","arguments":""}}\n\n' +
      'event: response.function_call_arguments.done\n' +
      `data: {"type":"response.function_call_arguments.done","raw_marker":"${lifecycleMarker}","item_id":"fc_lifecycle","call_id":"call_lifecycle","arguments":"{\\"patch\\":\\"wrong shape\\"}"}\n\n`,
    "utf8",
  );
  const replies = new Map([
    ["duplicate-sse", ["text/event-stream", duplicateSse]],
    ["malformed-sse", ["text/event-stream", malformedSse]],
    ["invalid-sse", ["text/event-stream", invalidSse]],
    ["duplicate-json", ["application/json", duplicateJson]],
    ["malformed-json", ["application/json", malformedJson]],
    ["invalid-json", ["application/json", invalidJson]],
    ["post-commit-failure", ["text/event-stream", postCommitFailure]],
    ["special-lifecycle-failure", ["text/event-stream", lifecycleFailure]],
  ]);
  const gateway = await mockServer(async (request, response) => {
    const body = await bodyJson(request);
    const [contentType, source] = replies.get(body.input);
    response.writeHead(200, { "Content-Type": contentType });
    response.end(source);
  });
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    CODEX_ROUTER_QUIET: "1",
    CODEX_ROUTER_EMPTY_COMPLETION_RETRY: "0",
  });
  const tools = [
    { type: "custom", name: "apply_patch" },
    {
      type: "namespace",
      name: "collaboration",
      tools: [
        {
          type: "function",
          name: "spawn_agent",
          inputSchema: { type: "object", properties: {} },
        },
      ],
    },
  ];
  const turn = async (marker, model, stream) => {
    const response = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model, input: marker, tools, stream }),
    });
    const body = Buffer.from(await response.arrayBuffer());
    assert.equal(response.status, 200, body.toString("utf8"));
    return body;
  };

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    // DeepSeek installs its empty-tool-message compatibility transform ahead
    // of namespace restoration. Malformed and duplicate frames must survive
    // both stages, and must prevent the later ambiguous call from rewriting.
    assert.deepEqual(
      await turn("duplicate-sse", "deepseek/deepseek-v4-flash-vision-exp", true),
      duplicateSse,
    );
    assert.deepEqual(
      await turn("malformed-sse", "deepseek/deepseek-v4-flash-vision-exp", true),
      malformedSse,
    );
    // Invalid UTF-8 and non-streaming JSON exercise the same namespace stage
    // inside the ordinary routed pipeline without a text decoder in front.
    assert.deepEqual(
      await turn("invalid-sse", "opencode-go/deepseek-v4-flash", true),
      invalidSse,
    );
    assert.deepEqual(
      await turn("duplicate-json", "opencode-go/deepseek-v4-flash", false),
      duplicateJson,
    );
    assert.deepEqual(
      await turn("malformed-json", "opencode-go/deepseek-v4-flash", false),
      malformedJson,
    );
    assert.deepEqual(
      await turn("invalid-json", "opencode-go/deepseek-v4-flash", false),
      invalidJson,
    );
    const failed = await turn(
      "post-commit-failure",
      "opencode-go/deepseek-v4-flash",
      true,
    );
    const failureText = failed.toString("utf8");
    assert.match(failureText, /"namespace":"collaboration"/u);
    assert.match(failureText, /event: response.failed/u);
    assert.match(failureText, /ERR_NAMESPACE_RELAY_COMMITTED_STREAM/u);
    assert.match(failureText, /"code":"invalid_prompt"/u);
    assert.doesNotMatch(failureText, new RegExp(postCommitMarker, "u"));
    const lifecycleFailed = await turn(
      "special-lifecycle-failure",
      "opencode-go-responses/grok-4.5",
      true,
    );
    const lifecycleFailureText = lifecycleFailed.toString("utf8");
    assert.match(lifecycleFailureText, /"type":"custom_tool_call"/u);
    assert.match(lifecycleFailureText, /event: response.failed/u);
    assert.match(lifecycleFailureText, /ERR_NAMESPACE_RELAY_COMMITTED_STREAM/u);
    assert.match(lifecycleFailureText, /"code":"invalid_prompt"/u);
    assert.doesNotMatch(lifecycleFailureText, new RegExp(lifecycleMarker, "u"));
  } finally {
    await stopChild(router);
    await closeServer(gateway.server);
  }
});

test("router enables the terminal-only bridge repair only for Messages routes", async () => {
  const model = "opencode-go-messages-minimax-m3";
  const blank = {
    id: "chatcmpl_terminal_only",
    type: "message",
    status: "completed",
    role: "assistant",
    content: [{ type: "output_text", text: "", annotations: [] }],
  };
  const tool = {
    id: "call_terminal_only",
    type: "function_call",
    call_id: "call_terminal_only",
    name: "exec_command",
    arguments: "{}",
    status: "completed",
  };
  const inProgress = {
    id: "resp_terminal_only_open",
    model,
    object: "response",
    status: "in_progress",
    error: null,
    output: [],
  };
  const source = [
    { type: "response.created", response: { ...inProgress }, model },
    { type: "response.in_progress", response: { ...inProgress }, model },
    {
      type: "response.output_item.added",
      output_index: 1,
      item: { ...tool, arguments: "", status: "in_progress" },
      model,
    },
    {
      type: "response.function_call_arguments.done",
      item_id: tool.id,
      output_index: 1,
      arguments: "{}",
      model,
    },
    {
      type: "response.output_item.done",
      output_index: 1,
      sequence_number: 8,
      item: tool,
      model,
    },
    {
      type: "response.output_text.done",
      item_id: blank.id,
      output_index: 0,
      content_index: 0,
      text: "",
      model,
    },
    {
      type: "response.content_part.done",
      item_id: blank.id,
      output_index: 0,
      content_index: 0,
      part: { type: "output_text", text: "", annotations: [] },
      model,
    },
    {
      type: "response.output_item.done",
      output_index: 0,
      sequence_number: 1,
      item: blank,
      model,
    },
    {
      type: "response.completed",
      response: {
        id: "resp_terminal_only_closed",
        model,
        object: "response",
        status: "completed",
        error: null,
        output: [blank, tool],
      },
      model,
    },
  ].map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
  const gateway = await mockServer(async (request, response) => {
    await bodyJson(request);
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(source);
  });
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    CODEX_ROUTER_QUIET: "1",
  });

  const route = async (routeModel) => {
    const response = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: routeModel,
        input: "list files",
        stream: true,
      }),
    });
    const text = await response.text();
    assert.equal(response.status, 200, text);
    return {
      text,
      events: text.split(/\r?\n/)
        .filter((line) => line.startsWith("data: {"))
        .map((line) => JSON.parse(line.slice(5).trim())),
    };
  };

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    const messages = await route("opencode-go-messages/minimax-m3");
    assert.equal(messages.text.includes(blank.id), false);
    assert.equal(
      messages.events.find((event) => event.item?.id === tool.id).output_index,
      0,
    );
    assert.deepEqual(
      messages.events.find((event) => event.type === "response.completed").response.output,
      [tool],
    );

    const openai = await route("opencode-go/deepseek-v4-flash");
    assert.ok(openai.text.includes(blank.id));
    assert.equal(
      openai.events.find((event) => event.item?.id === tool.id).output_index,
      1,
    );
    assert.deepEqual(
      openai.events.find((event) => event.type === "response.completed").response.output,
      // The kept blank message precedes a tool call, so it is labelled commentary.
      [{ ...blank, phase: "commentary" }, tool],
    );
  } finally {
    await stopChild(router);
    await closeServer(gateway.server);
  }
});

test("router applies the translated empty-message repair to bounded JSON responses", async () => {
  const blank = {
    id: "msg_blank_json",
    type: "message",
    status: "completed",
    role: "assistant",
    content: [{ type: "output_text", text: null, annotations: [] }],
    phase: null,
  };
  const tool = {
    id: "call_json",
    type: "function_call",
    call_id: "call_json",
    name: "exec_command",
    arguments: "{}",
    status: "completed",
  };
  const payload = {
    id: "resp_json_tool",
    object: "response",
    error: null,
    status: "completed",
    output: [blank, tool],
    usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 },
  };
  const gateway = await mockServer(async (request, response) => {
    await bodyJson(request);
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify(payload));
  });
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    CODEX_ROUTER_QUIET: "1",
  });

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    const translatedResponse = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "opencode-go/deepseek-v4-flash",
        input: "list files",
        stream: false,
      }),
    });
    const translated = await translatedResponse.json();
    assert.equal(translatedResponse.status, 200, JSON.stringify(translated));
    assert.deepEqual(translated.output, [tool]);

    const nativeResponse = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "opencode-go-responses/gpt-5.6-luna",
        input: "list files",
        stream: false,
      }),
    });
    const native = await nativeResponse.json();
    assert.equal(nativeResponse.status, 200, JSON.stringify(native));
    assert.deepEqual(native.output, [blank, tool]);
  } finally {
    await stopChild(router);
    await closeServer(gateway.server);
  }
});

test("router repairs malformed Z.ai message envelopes after LiteLLM Responses translation", async () => {
  const testRoot = mkdtempSync(path.join(os.tmpdir(), "zai-responses-compat-router-"));
  const stateDir = path.join(testRoot, "state");
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(
    path.join(stateDir, "enabled-providers.json"),
    `${JSON.stringify({ version: 1, providers: ["zai-coding"] })}\n`,
  );
  const gateway = await mockServer(async (request, response) => {
    if (request.method === "GET") {
      json(response, 200, { ok: true, credential_present: true, credential_source: "test" });
      return;
    }
    await bodyJson(request);
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    const events = [
      { type: "response.output_item.added", output_index: 0, model: "zai-coding-glm-5-3", item: { id: "rs_1", type: "reasoning", status: "in_progress", summary: [] } },
      { type: "response.output_item.done", output_index: 0, sequence_number: 6, model: "zai-coding-glm-5-3", item: { id: "rs_1", type: "reasoning", summary: [] } },
      { type: "response.output_text.delta", output_index: 0, content_index: 0, item_id: "msg_1", model: "zai-coding-glm-5-3", delta: "ROUTER_OK" },
      { type: "response.output_text.done", output_index: 0, content_index: 0, item_id: "msg_1", model: "zai-coding-glm-5-3", text: "ROUTER_OK" },
      { type: "response.content_part.done", output_index: 0, content_index: 0, item_id: "msg_1", model: "zai-coding-glm-5-3", part: { type: "reasoning_text", reasoning: "private reasoning" } },
      { type: "response.output_item.done", output_index: 0, sequence_number: 1, model: "zai-coding-glm-5-3", item: { id: "msg_1", type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: "ROUTER_OK", annotations: [] }] } },
      { type: "response.completed", response: { id: "resp_1", status: "completed", output: [], usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 } } },
    ];
    response.end(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""));
  });
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_ROUTER_STATE_DIR: stateDir,
    CODEX_ROUTER_SHOW_ALL_MODELS: "0",
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    CODEX_ROUTER_GATEWAY_HEALTH_URL: `http://127.0.0.1:${gateway.port}/health`,
    CODEX_ROUTER_API_HEALTH_URL: `http://127.0.0.1:${gateway.port}/health`,
    CODEX_ROUTER_GROK_OAUTH_HEALTH_URL: `http://127.0.0.1:${gateway.port}/health`,
    CODEX_ROUTER_QUIET: "1",
  });
  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    const response = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "zai-coding/glm-5.3", input: "test", stream: true }),
    });
    assert.equal(response.status, 200);
    const text = await response.text();
    const events = text.split(/\r?\n/)
      .filter((line) => line.startsWith("data: {"))
      .map((line) => JSON.parse(line.slice(5).trim()));
    const deltaIndex = events.findIndex((event) => event.type === "response.output_text.delta");
    assert.equal(events[deltaIndex - 2]?.type, "response.output_item.added");
    assert.equal(events[deltaIndex - 2]?.item?.type, "message");
    assert.equal(events[deltaIndex - 2]?.output_index, 1);
    assert.equal(events[deltaIndex - 1]?.type, "response.content_part.added");
    assert.equal(events[deltaIndex]?.output_index, 1);
    const partDone = events.find((event) => event.type === "response.content_part.done");
    assert.deepEqual(partDone?.part, { type: "output_text", text: "ROUTER_OK", annotations: [] });
    assert.ok(!text.includes("private reasoning"));
  } finally {
    await stopChild(router);
    await closeServer(gateway.server);
    rmSync(testRoot, { recursive: true, force: true });
  }
});

// Every text or part event must belong to an item the client already saw
// open, and every open item needs its own output index. Codex logs
// `OutputTextDelta without active item` for each delta that breaks the first.
function assertSequentialMessageEnvelopes(events) {
  const opened = new Map();
  const parts = new Set();
  const indexes = new Set();
  for (const event of events) {
    if (event.type === "response.output_item.added") {
      assert.equal(indexes.has(event.output_index), false, `output_index ${event.output_index} reused`);
      indexes.add(event.output_index);
      opened.set(event.item.id, event.output_index);
    } else if (event.type === "response.content_part.added") {
      assert.ok(opened.has(event.item_id), `${event.type} before its item opened`);
      parts.add(`${event.item_id}:${event.content_index}`);
    } else if (
      event.type === "response.output_text.delta"
      || event.type === "response.output_text.done"
      || event.type === "response.content_part.done"
    ) {
      assert.ok(parts.has(`${event.item_id}:${event.content_index}`), `${event.type} without an active item`);
      assert.equal(event.output_index, opened.get(event.item_id), `${event.type} on a foreign output_index`);
      if (event.type === "response.content_part.done") assert.equal(event.part?.type, "output_text");
    } else if (event.type === "response.output_item.done") {
      assert.equal(event.output_index, opened.get(event.item?.id), `${event.item?.type} closed without opening`);
    }
  }
}

test("router gives OpenRouter Chat Completions text a message envelope after reasoning", async () => {
  // The exact event shape the pinned LiteLLM (1.96) emits for an
  // OpenAI-compatible Chat Completions stream whose first chunk carries
  // reasoning, reproduced live on openrouter/mimo-v2.6-flash: a reasoning item
  // with hashed per-delta summary ids, then assistant text on the reasoning's
  // output index with no output_item.added / content_part.added, closed as
  // reasoning_text. The tool turn closes an empty, never-opened message after
  // the function call.
  const testRoot = mkdtempSync(path.join(os.tmpdir(), "openrouter-message-envelope-router-"));
  const stateDir = path.join(testRoot, "state");
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(
    path.join(stateDir, "enabled-providers.json"),
    `${JSON.stringify({ version: 1, providers: ["openrouter"] })}\n`,
  );
  const reasoning = [
    { type: "response.created", response: { id: "resp_or", status: "in_progress", output: [] } },
    { type: "response.in_progress", response: { id: "resp_or", status: "in_progress", output: [] } },
    { type: "response.output_item.added", output_index: 0, item: { id: "rs_or", type: "reasoning", status: "in_progress" } },
    { type: "response.reasoning_summary_text.delta", item_id: "rs_-6069218895868931452", output_index: 0, summary_index: 0, delta: "Need exact" },
    { type: "response.reasoning_summary_text.delta", item_id: "rs_-8666647028025905637", output_index: 0, summary_index: 0, delta: " requested." },
    { type: "response.reasoning_summary_text.done", item_id: "rs_or", output_index: 0, sequence_number: 4, summary_index: 0, text: "Need exact requested." },
    { type: "response.reasoning_summary_part.done", item_id: "rs_or", output_index: 0, sequence_number: 5, summary_index: 0, part: { type: "summary_text", text: "Need exact requested." } },
    { type: "response.output_item.done", output_index: 0, sequence_number: 6, item: { id: "rs_or", type: "reasoning", summary: [{ type: "summary_text", text: "Need exact requested." }] } },
  ];
  const answerTurn = [
    ...reasoning,
    { type: "response.output_text.delta", item_id: "gen-or", output_index: 0, content_index: 0, delta: "M" },
    { type: "response.output_text.delta", item_id: "gen-or", output_index: 0, content_index: 0, delta: "IMO-OK PAPAYA" },
    { type: "response.output_text.done", item_id: "gen-or", output_index: 0, content_index: 0, text: "MIMO-OK PAPAYA" },
    { type: "response.content_part.done", item_id: "gen-or", output_index: 0, content_index: 0, part: { type: "reasoning_text", reasoning: "Need exact requested." } },
    { type: "response.output_item.done", output_index: 0, sequence_number: 1, item: { id: "gen-or", status: "completed", type: "message", role: "assistant", content: [{ type: "output_text", text: "MIMO-OK PAPAYA", annotations: [] }] } },
    { type: "response.completed", response: { id: "resp_or", status: "completed", output: [], usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } },
  ];
  const toolTurn = [
    ...reasoning,
    { type: "response.output_item.added", output_index: 1, item: { type: "function_call", id: "call_or", call_id: "call_or", name: "exec_command", status: "in_progress", arguments: "" } },
    { type: "response.function_call_arguments.delta", item_id: "call_or", output_index: 1, delta: "{\"cmd\":\"cat note.txt\"}" },
    { type: "response.function_call_arguments.done", item_id: "call_or", output_index: 1, arguments: "{\"cmd\":\"cat note.txt\"}" },
    { type: "response.output_item.done", output_index: 1, sequence_number: 12, item: { type: "function_call", id: "call_or", call_id: "call_or", name: "exec_command", status: "completed", arguments: "{\"cmd\":\"cat note.txt\"}" } },
    { type: "response.output_text.done", item_id: "gen-or", output_index: 0, content_index: 0, text: "" },
    { type: "response.content_part.done", item_id: "gen-or", output_index: 0, content_index: 0, part: { type: "reasoning_text", reasoning: "Need exact requested." } },
    { type: "response.output_item.done", output_index: 0, sequence_number: 1, item: { id: "gen-or", status: "completed", type: "message", role: "assistant", content: [{ type: "output_text", text: "", annotations: [] }] } },
    { type: "response.completed", response: { id: "resp_or", status: "completed", output: [], usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } },
  ];
  let upstreamEvents;
  const gateway = await mockServer(async (request, response) => {
    if (request.method === "GET") {
      json(response, 200, { ok: true, credential_present: true, credential_source: "test" });
      return;
    }
    await bodyJson(request);
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end(`${upstreamEvents.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`);
  });
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_ROUTER_STATE_DIR: stateDir,
    CODEX_ROUTER_SHOW_ALL_MODELS: "0",
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    CODEX_ROUTER_GATEWAY_HEALTH_URL: `http://127.0.0.1:${gateway.port}/health`,
    CODEX_ROUTER_API_HEALTH_URL: `http://127.0.0.1:${gateway.port}/health`,
    CODEX_ROUTER_GROK_OAUTH_HEALTH_URL: `http://127.0.0.1:${gateway.port}/health`,
    CODEX_ROUTER_QUIET: "1",
  });
  const relay = async (events) => {
    upstreamEvents = events;
    const response = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "openrouter/mimo-v2.6-flash",
        input: "Read note.txt",
        stream: true,
        tools: [{ type: "function", name: "exec_command", parameters: { type: "object", properties: { cmd: { type: "string" } } } }],
      }),
    });
    const text = await response.text();
    assert.equal(response.status, 200, text);
    return {
      text,
      events: text.split(/\r?\n/)
        .filter((line) => line.startsWith("data: {"))
        .map((line) => JSON.parse(line.slice(5).trim())),
    };
  };
  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);

    const answer = await relay(answerTurn);
    assertSequentialMessageEnvelopes(answer.events);
    const messageAdded = answer.events.find((event) => event.type === "response.output_item.added" && event.item?.type === "message");
    assert.equal(messageAdded?.item?.id, "gen-or");
    assert.equal(messageAdded?.output_index, 1);
    const messageDone = answer.events.find((event) => event.type === "response.output_item.done" && event.item?.type === "message");
    assert.deepEqual(messageDone?.item?.content, [{ type: "output_text", text: "MIMO-OK PAPAYA", annotations: [] }]);
    assert.equal(messageDone?.item?.phase, "final_answer");
    assert.ok(answer.events.some((event) => event.type === "response.output_item.done" && event.item?.type === "reasoning"));

    const tool = await relay(toolTurn);
    assertSequentialMessageEnvelopes(tool.events);
    assert.ok(tool.events.some((event) => event.type === "response.output_item.done" && event.item?.type === "function_call"));
    assert.equal(tool.events.at(-1)?.type, "response.completed");
    assert.ok(!tool.text.includes("\"reasoning_text\""));
  } finally {
    await stopChild(router);
    await closeServer(gateway.server);
    rmSync(testRoot, { recursive: true, force: true });
  }
});

test("Z.ai Flash forwards the client-deferred app surface when tool_search is available", async () => {
  const testRoot = mkdtempSync(path.join(os.tmpdir(), "zai-flash-deferred-tools-router-"));
  const stateDir = path.join(testRoot, "state");
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(
    path.join(stateDir, "enabled-providers.json"),
    `${JSON.stringify({ version: 1, providers: ["zai-coding"] })}\n`,
  );
  let expectedProviderToolSchemaBytes;
  const gateway = await mockServer(async (request, response) => {
    if (request.method === "GET") {
      json(response, 200, { ok: true, credential_present: true, credential_source: "test" });
      return;
    }
    const outgoing = await bodyJson(request);
    assert.equal(outgoing.model, "zai-coding-glm-5-3-flash");
    assert.equal(outgoing.reasoning?.effort, "high");
    assert.deepEqual(outgoing.tool_choice, { type: "function", name: "tool_search" });
    expectedProviderToolSchemaBytes = Buffer.byteLength(JSON.stringify(outgoing.tools), "utf8");
    const names = new Set(
      (outgoing.tools || [])
        .map((tool) => tool?.name ?? tool?.function?.name)
        .filter(Boolean),
    );
    assert.equal(names.has("tool_search"), true);
    assert.equal(names.has("exec_command"), true);
    assert.equal(names.has("codex_app__load_workspace_dependencies"), true);
    assert.equal(names.has("codex_app__navigate_to_codex_page"), true);
    assert.equal(names.has("codex_app__read_thread_terminal"), true);
    assert.equal(names.has("codex_app__create_thread"), false);
    assert.equal(names.has("codex_app__automation_update"), false);
    assert.equal(names.has("plugin_management__uninstall_plugin"), false);

    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end([
      {
        type: "response.output_text.delta",
        output_index: 0,
        content_index: 0,
        item_id: "msg_tools",
        model: "zai-coding-glm-5-3-flash",
        delta: "OK",
      },
      {
        type: "response.output_text.done",
        output_index: 0,
        content_index: 0,
        item_id: "msg_tools",
        model: "zai-coding-glm-5-3-flash",
        text: "OK",
      },
      {
        type: "response.completed",
        response: {
          id: "resp_tools",
          status: "completed",
          output: [],
          usage: { input_tokens: 5, output_tokens: 1, total_tokens: 6 },
        },
      },
    ].map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""));
  });
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_ROUTER_STATE_DIR: stateDir,
    CODEX_ROUTER_SHOW_ALL_MODELS: "0",
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    CODEX_ROUTER_GATEWAY_HEALTH_URL: `http://127.0.0.1:${gateway.port}/health`,
    CODEX_ROUTER_API_HEALTH_URL: `http://127.0.0.1:${gateway.port}/health`,
    CODEX_ROUTER_GROK_OAUTH_HEALTH_URL: `http://127.0.0.1:${gateway.port}/health`,
    CODEX_ROUTER_QUIET: "1",
  });
  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    const response = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "zai-coding/glm-5.3-flash",
        input: "test deferred tools",
        stream: true,
        reasoning: { effort: "high" },
        tool_choice: { type: "tool_search", execution: "client" },
        tools: [
          {
            type: "tool_search",
            execution: "client",
            description: "Search deferred tools.",
            parameters: {
              type: "object",
              properties: { query: { type: "string" } },
              required: ["query"],
              additionalProperties: false,
            },
          },
          { type: "function", name: "exec_command", parameters: { type: "object" } },
          {
            type: "namespace",
            name: "codex_app",
            tools: [
              { type: "function", name: "load_workspace_dependencies" },
              { type: "function", name: "navigate_to_codex_page" },
              { type: "function", name: "read_thread_terminal" },
            ],
          },
        ],
      }),
    });
    assert.equal(response.status, 200);
    await response.text();
    const usage = await waitForUsageEvent(
      stateDir,
      (event) => event.model === "zai-coding/glm-5.3-flash",
      router,
    );
    assert.equal(usage.reasoningEffort, "high");
    assert.equal(usage?.providerToolCount, 5);
    assert.equal(usage?.providerToolSchemaBytes, expectedProviderToolSchemaBytes);
  } finally {
    await stopChild(router);
    await closeServer(gateway.server);
    rmSync(testRoot, { recursive: true, force: true });
  }
});

test("router repairs LiteLLM legacy argument events for native Z.ai custom tools", async () => {
  const testRoot = mkdtempSync(path.join(os.tmpdir(), "zai-custom-tool-router-"));
  const stateDir = path.join(testRoot, "state");
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(
    path.join(stateDir, "enabled-providers.json"),
    `${JSON.stringify({ version: 1, providers: ["zai-coding"] })}\n`,
  );
  const input = "console.log(6 * 7);\n";
  const argumentsText = JSON.stringify({ content: input });
  const customItem = {
    type: "custom_tool_call",
    id: "call_custom",
    call_id: "call_custom",
    name: "exec",
    status: "completed",
    input,
  };
  const gateway = await mockServer(async (request, response) => {
    if (request.method === "GET") {
      json(response, 200, { ok: true, credential_present: true, credential_source: "test" });
      return;
    }
    const outgoing = await bodyJson(request);
    assert.equal(outgoing.model, "zai-coding-glm-5-3");
    assert.equal(outgoing.tools?.some((tool) => tool?.type === "custom" && tool.name === "exec"), true);
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    const events = [
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { ...customItem, status: "in_progress", input: "" },
      },
      {
        type: "response.function_call_arguments.delta",
        item_id: "call_custom",
        output_index: 0,
        delta: argumentsText,
      },
      {
        type: "response.function_call_arguments.done",
        item_id: "call_custom",
        output_index: 0,
        arguments: argumentsText,
      },
      { type: "response.output_item.done", output_index: 0, item: customItem },
      {
        type: "response.completed",
        response: {
          id: "resp_custom",
          status: "completed",
          output: [customItem],
          usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 },
        },
      },
    ];
    response.end(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""));
  });
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_ROUTER_STATE_DIR: stateDir,
    CODEX_ROUTER_SHOW_ALL_MODELS: "0",
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    CODEX_ROUTER_GATEWAY_HEALTH_URL: `http://127.0.0.1:${gateway.port}/health`,
    CODEX_ROUTER_API_HEALTH_URL: `http://127.0.0.1:${gateway.port}/health`,
    CODEX_ROUTER_GROK_OAUTH_HEALTH_URL: `http://127.0.0.1:${gateway.port}/health`,
    CODEX_ROUTER_QUIET: "1",
  });
  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    const response = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "zai-coding/glm-5.3",
        input: "test",
        stream: true,
        tools: [{ type: "custom", name: "exec", description: "Run JavaScript." }],
      }),
    });
    assert.equal(response.status, 200);
    const body = await response.text();
    const events = body.split(/\r?\n/)
      .filter((line) => line.startsWith("data: {"))
      .map((line) => JSON.parse(line.slice(5).trim()));
    assert.equal(
      events.filter((event) => event.type === "response.custom_tool_call_input.delta")
        .map((event) => event.delta).join(""),
      input,
    );
    assert.equal(
      events.find((event) => event.type === "response.custom_tool_call_input.done")?.input,
      input,
    );
    assert.equal(events.find((event) => event.type === "response.output_item.done")?.item?.input, input);
    assert.equal(events.at(-1)?.type, "response.completed");
    assert.doesNotMatch(body, /response\.function_call_arguments/u);
  } finally {
    await stopChild(router);
    await closeServer(gateway.server);
    rmSync(testRoot, { recursive: true, force: true });
  }
});

function curatedMuseCompatibilityModel() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "routing-opencode-tool-model-"));
  const file = path.join(dir, "user-models.json");
  const muse = {
    slug: "opencode-free-responses/muse-spark-1.2-contributor-free",
    gatewayModel: "opencode-free-responses-muse-spark-1-2-contributor-free",
    upstreamModel: "muse-spark-1.2-contributor-free",
    provider: "opencode-free-responses",
  };
  writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      models: [
        {
          ...muse,
          listed: true,
          displayName: "Muse Contributor Free (compatibility fixture)",
          description: "Test fixture.",
          priority: 499,
          defaultEffort: "high",
          reasoningLevels: [{ effort: "high", description: "Deep reasoning" }],
          contextWindow: 131072,
          autoCompact: 110000,
          inputModalities: ["text", "image"],
          compHash: "opencode-free-responses-muse-contributor-free-user-v1",
        },
      ],
    }),
    "utf8",
  );
  return { dir, file, muse };
}

function zenFreeCompatibilityTools() {
  const recursiveSchema = {
    type: "object",
    properties: { task: { $ref: "#/$defs/task" } },
    $defs: {
      task: {
        type: "object",
        properties: {
          label: { type: "string" },
          child: { $ref: "#/$defs/task" },
        },
      },
    },
  };
  return [
    {
      type: "custom",
      name: "apply_patch",
      description: "Apply a patch to the workspace.",
      format: { type: "grammar", syntax: "lark", definition: "start: /.+/" },
    },
    {
      type: "function",
      name: "read_file",
      parameters: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
      },
    },
    {
      type: "namespace",
      name: "collaboration",
      tools: [
        {
          type: "function",
          name: "spawn_agent",
          description: "Spawn a worker.",
          inputSchema: recursiveSchema,
        },
      ],
    },
    {
      type: "namespace",
      name: "apply_patch",
      tools: [
        {
          type: "function",
          name: "inspect",
          inputSchema: { type: "object", properties: {} },
        },
      ],
    },
    {
      type: "web_search",
      search_content_types: ["text", "image"],
      filters: { allowed_domains: ["example.com"] },
    },
    {
      type: "web_search_preview",
      search_content_types: ["text"],
    },
  ];
}

function openCodeAgentMessage(marker) {
  return {
    type: "agent_message",
    id: `amsg_${marker}`,
    author: "/root",
    recipient: "/root/worker",
    content: [
      { type: "input_text", text: marker },
      {
        type: "input_image",
        image_url: "data:image/png;base64,AA==",
        detail: "original",
      },
    ],
  };
}

function jsonFunctionCallResponse(name, patch, callId = "call_patch_json") {
  return {
    id: "resp_patch_json",
    object: "response",
    status: "completed",
    output: [
      {
        type: "function_call",
        id: "fc_patch_json",
        call_id: callId,
        name,
        arguments: JSON.stringify({ input: patch }),
      },
    ],
    usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
  };
}

async function writeFragmentedFunctionCallSse(response, { model, patch }) {
  const id = "fc_patch_sse";
  const callId = "call_patch_sse";
  const argumentsText = JSON.stringify({ input: patch });
  const argumentDeltas = [];
  for (let index = 0; index < argumentsText.length; index += 3) {
    argumentDeltas.push(argumentsText.slice(index, index + 3));
  }
  const functionCall = {
    type: "function_call",
    id,
    call_id: callId,
    name: "apply_patch",
    arguments: argumentsText,
  };
  const events = [
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { ...functionCall, arguments: "", status: "in_progress" },
    },
    ...argumentDeltas.map((delta) => ({
      type: "response.function_call_arguments.delta",
      item_id: id,
      output_index: 0,
      delta,
    })),
    {
      type: "response.function_call_arguments.done",
      item_id: id,
      output_index: 0,
      arguments: argumentsText,
    },
    {
      type: "response.output_item.done",
      output_index: 0,
      item: { ...functionCall, status: "completed" },
    },
    {
      type: "response.completed",
      response: {
        id: "resp_patch_sse",
        model,
        status: "completed",
        output: [functionCall],
        usage: { input_tokens: 12, output_tokens: 5, total_tokens: 17 },
      },
    },
  ];
  const source = events
    .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    .join("");
  response.writeHead(200, { "Content-Type": "text/event-stream" });
  for (let index = 0; index < source.length; index += 5) {
    response.write(source.slice(index, index + 5));
    await new Promise((resolve) => setImmediate(resolve));
  }
  response.end();
}

test("Zen Free Muse bridges custom tools across JSON, history, and errors", async () => {
  const curated = curatedMuseCompatibilityModel();
  const { muse } = curated;
  const stateDir = path.join(curated.dir, "state");
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(
    path.join(stateDir, "enabled-providers.json"),
    `${JSON.stringify({
      version: 1,
      providers: ["opencode-free", "opencode-go", "grok-api"],
    })}\n`,
  );
  writeFileSync(
    path.join(stateDir, "failover.json"),
    `${JSON.stringify({
      version: 1,
      enabled: true,
      chain: ["grok-api/grok-4.5"],
    })}\n`,
  );
  writeFileSync(path.join(stateDir, "xai-api-key.secret"), "TEST_XAI_API_KEY\n");
  const museSlug = muse.slug;
  const museGatewayModel = muse.gatewayModel;
  const jsonPatch =
    "*** Begin Patch\n*** Update File: seed.txt\n@@\n-before\n+after\n*** End Patch";
  const gatewayRequests = [];
  const gateway = await mockServer(async (request, response) => {
    if (request.method === "GET") {
      json(response, 200, {
        ok: true,
        credential_present: true,
        credential_source: "test",
      });
      return;
    }
    const body = await bodyJson(request);
    gatewayRequests.push(body);
    const inputText = JSON.stringify(body.input);
    if (inputText.includes("REJECT_TOOL_REQUEST_400")) {
      json(response, 400, {
        error: {
          message: "STRICT_TOOL_SCHEMA_SENTINEL",
          type: "invalid_request_error",
          param: "tools",
        },
      });
      return;
    }
    if (body.instructions?.includes("lossy continuation checkpoint")) {
      if (
        body.input.some((item) =>
          ["custom_tool_call", "custom_tool_call_output"].includes(item?.type),
        )
      ) {
        json(response, 400, {
          error: { message: "CUSTOM_HISTORY_NOT_BRIDGED", type: "invalid_request_error" },
        });
        return;
      }
      const compactCall = body.input.find(
        (item) => item?.type === "function_call" && item.call_id === "call_compact_patch",
      );
      const compactOutput = body.input.find(
        (item) =>
          item?.type === "function_call_output" &&
          item.call_id === "call_compact_patch",
      );
      if (!compactCall || !compactOutput) {
        json(response, 400, {
          error: { message: "FUNCTION_HISTORY_MISSING", type: "invalid_request_error" },
        });
        return;
      }
      json(response, 200, {
        id: "resp_compact_tools",
        object: "response",
        status: "completed",
        output: [
          {
            type: "message",
            role: "assistant",
            content: [
              {
                type: "output_text",
                // KCR2 only trusts a contract-shaped answer; free prose is
                // recorded as an invalid-output checkpoint instead.
                text: JSON.stringify({
                  objective: "custom history compacted",
                  requirement_refs: ["U001"],
                  attempt_refs: ["C001"],
                  observation_refs: ["R001"],
                  unverified: [],
                  unknowns: [],
                  blockers: [],
                  next_step: "Continue the patch.",
                }),
              },
            ],
          },
        ],
        usage: { input_tokens: 30, output_tokens: 3, total_tokens: 33 },
      });
      return;
    }
    if (
      Array.isArray(body.input) &&
      body.input.some(
        (item) =>
          item?.type === "function_call_output" &&
          item.call_id === "call_patch_json",
      )
    ) {
      json(response, 200, {
        id: "resp_readback",
        object: "response",
        status: "completed",
        output: [
          {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "readback confirmed" }],
          },
        ],
        usage: { input_tokens: 20, output_tokens: 2, total_tokens: 22 },
      });
      return;
    }
    const forcedFunction =
      body.tool_choice?.type === "function" ? body.tool_choice.name : "apply_patch";
    json(response, 200, jsonFunctionCallResponse(forcedFunction, jsonPatch));
  });
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_ROUTER_STATE_DIR: stateDir,
    CODEX_ROUTER_SHOW_ALL_MODELS: "0",
    MODEL_ROUTER_USER_MODELS: curated.file,
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    CODEX_ROUTER_GATEWAY_HEALTH_URL: `http://127.0.0.1:${gateway.port}/health`,
    CODEX_ROUTER_API_HEALTH_URL: `http://127.0.0.1:${gateway.port}/health`,
    CODEX_ROUTER_GROK_OAUTH_HEALTH_URL: `http://127.0.0.1:${gateway.port}/health`,
    XAI_API_KEY: "TEST_XAI_API_KEY",
    CODEX_ROUTER_QUIET: "1",
  });

  const send = (payload, signal) =>
    fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal,
    });

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);

    const first = await send({
      model: museSlug,
      stream: false,
      tool_choice: { type: "custom", name: "apply_patch" },
      tools: zenFreeCompatibilityTools(),
      input: [openCodeAgentMessage("MUSE_JSON")],
    });
    assert.equal(first.status, 200, router.testErrors());
    const firstPayload = await first.json();
    assert.deepEqual(firstPayload.output[0], {
      type: "custom_tool_call",
      id: "fc_patch_json",
      call_id: "call_patch_json",
      name: "apply_patch",
      input: jsonPatch,
    });

    const museRequest = gatewayRequests[0];
    assert.equal(museRequest.model, museGatewayModel);
    assert.deepEqual(museRequest.tool_choice, {
      type: "function",
      name: "codex_custom_apply_patch",
    });
    const musePatchTool = museRequest.tools.find(
      (tool) => tool.type === "function" && tool.name === "codex_custom_apply_patch",
    );
    assert.deepEqual(musePatchTool.parameters.required, ["input"]);
    assert.equal(musePatchTool.parameters.properties.input.type, "string");
    assert.equal(musePatchTool.format, undefined);
    assert.deepEqual(
      museRequest.tools.find((tool) => tool.name === "read_file").parameters.required,
      ["path"],
    );
    const museNamespace = museRequest.tools.find(
      (tool) => tool.type === "namespace" && tool.name === "collaboration",
    );
    assert.ok(museNamespace, "Responses provider lost the native namespace");
    const museSpawn = museNamespace.tools.find((tool) => tool.name === "spawn_agent");
    assert.equal(museSpawn.inputSchema.properties.task.$ref, "#/$defs/task");
    assert.deepEqual(museSpawn.inputSchema.$defs.task.properties.child, {});
    assert.ok(
      museRequest.tools.some(
        (tool) => tool.type === "namespace" && tool.name === "apply_patch",
      ),
      "Responses provider lost the colliding native namespace",
    );
    assert.equal(
      "search_content_types" in
        museRequest.tools.find((tool) => tool.type === "web_search"),
      false,
    );
    assert.deepEqual(
      museRequest.tools.find((tool) => tool.type === "web_search_preview")
        .search_content_types,
      ["text"],
    );
    const museMessage = museRequest.input.find(
      (item) =>
        item.type === "message" &&
        item.role === "user" &&
        item.content?.some((part) => part.text === "MUSE_JSON"),
    );
    assert.ok(museMessage, "agent_message was not converted on the owned provider route");
    assert.equal(
      museMessage.content.find((part) => part.type === "input_image").detail,
      "auto",
    );

    const followup = await send({
      model: museSlug,
      stream: false,
      tools: zenFreeCompatibilityTools(),
      input: [
        { type: "message", role: "user", content: "Edit the seed." },
        firstPayload.output[0],
        {
          type: "custom_tool_call_output",
          call_id: "call_patch_json",
          output: "Done!",
        },
      ],
    });
    assert.equal(followup.status, 200, router.testErrors());
    const followupPayload = await followup.json();
    assert.equal(followupPayload.output[0].type, "message");
    assert.equal(followupPayload.output[0].content[0].text, "readback confirmed");
    const forwardedHistory = gatewayRequests[1].input;
    const functionCall = forwardedHistory.find(
      (item) => item.type === "function_call" && item.call_id === "call_patch_json",
    );
    assert.equal(functionCall.name, "codex_custom_apply_patch");
    assert.deepEqual(JSON.parse(functionCall.arguments), { input: jsonPatch });
    assert.equal(
      forwardedHistory.find((item) => item.call_id === "call_patch_json" && "output" in item)
        .type,
      "function_call_output",
    );

    const compactPatch = "*** Begin Patch\n*** Update File: seed.txt\n*** End Patch";
    const beforeCompaction = gatewayRequests.length;
    const compacted = await fetch(`${routerBase(routerPort)}/responses/compact`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: museSlug,
        input: [
          { type: "message", role: "user", content: "Preserve the edit history." },
          {
            type: "custom_tool_call",
            id: "ctc_compact",
            call_id: "call_compact_patch",
            name: "apply_patch",
            input: compactPatch,
          },
          {
            type: "custom_tool_call_output",
            call_id: "call_compact_patch",
            output: "Done!",
          },
        ],
      }),
    });
    assert.equal(compacted.status, 200, router.testErrors());
    const compactedPayload = await compacted.json();
    assert.equal(compactedPayload.output.at(-1).role, "user");
    assert.ok(compactedPayload.output.at(-1).content[0].text.startsWith(CHECKPOINT_WARNING));
    assert.match(compactedPayload.output.at(-1).content[0].text, /custom history compacted/);
    const compactRequest = gatewayRequests[beforeCompaction];
    assert.equal(compactRequest.model, museGatewayModel);
    assert.deepEqual(compactRequest.tools, []);
    const compactFunctionCall = compactRequest.input.find(
      (item) => item.call_id === "call_compact_patch" && item.type === "function_call",
    );
    assert.deepEqual(JSON.parse(compactFunctionCall.arguments), { input: compactPatch });
    assert.equal(
      compactRequest.input.find(
        (item) =>
          item.call_id === "call_compact_patch" && item.type === "function_call_output",
      ).output,
      "Done!",
    );

    const beforeRejection = gatewayRequests.length;
    const rejected = await send({
      model: museSlug,
      stream: false,
      tools: zenFreeCompatibilityTools(),
      input: [{ type: "message", role: "user", content: "REJECT_TOOL_REQUEST_400" }],
    });
    assert.equal(rejected.status, 400);
    const rejection = await rejected.json();
    assert.match(rejection.error.message, /STRICT_TOOL_SCHEMA_SENTINEL/);
    assert.equal(rejection.error.code, "400");
    assert.equal(gatewayRequests.length, beforeRejection + 1);
    assert.equal(gatewayRequests.at(-1).model, museGatewayModel);
    assert.ok(
      !gatewayRequests
        .slice(beforeRejection)
        .some((request) => request.model === "grok-api-grok-4-5"),
      "generic HTTP 400 contacted the configured failover route",
    );
  } finally {
    await stopChild(router);
    await closeServer(gateway.server);
    rmSync(curated.dir, { recursive: true, force: true });
  }
});

test("Zen Free Muse strips reasoning encrypted_content Console did not issue to this caller", async () => {
  const testRoot = mkdtempSync(path.join(os.tmpdir(), "routing-muse-encrypted-"));
  const stateDir = path.join(testRoot, "state");
  mkdirSync(stateDir, { recursive: true });
  const muse = {
    slug: "opencode-free-responses/muse-spark-1.3-contributor-free",
    gatewayModel: "opencode-free-responses-muse-spark-1-3-contributor-free",
    upstreamModel: "muse-spark-1.3-contributor-free",
    provider: "opencode-free-responses",
    listed: true,
    displayName: "Muse Spark 1.3 Free",
    description: "Encrypted-content compatibility fixture.",
    priority: 48,
    defaultEffort: "xhigh",
    reasoningLevels: [{ effort: "xhigh", description: "Max" }],
    contextWindow: 1048576,
    autoCompact: 900000,
    inputModalities: ["text"],
    compHash: "opencode-free-responses-muse-spark-1-3-contributor-free-encrypted-v1",
  };
  writeFileSync(
    path.join(testRoot, "user-models.json"),
    JSON.stringify({ version: 1, models: [muse] }),
    "utf8",
  );
  writeFileSync(
    path.join(stateDir, "enabled-providers.json"),
    `${JSON.stringify({ version: 1, providers: ["opencode-free"] })}\n`,
  );
  const gatewayRequests = [];
  const gateway = await mockServer(async (request, response) => {
    if (request.method === "GET") {
      json(response, 200, { ok: true, credential_present: true });
      return;
    }
    const body = await bodyJson(request);
    gatewayRequests.push(body);
    json(response, 200, {
      id: "resp_muse_encrypted",
      object: "response",
      status: "completed",
      output: [
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "ok" }],
        },
      ],
      usage: { input_tokens: 8, output_tokens: 1, total_tokens: 9 },
    });
  });
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_ROUTER_STATE_DIR: stateDir,
    CODEX_ROUTER_SHOW_ALL_MODELS: "0",
    MODEL_ROUTER_USER_MODELS: path.join(testRoot, "user-models.json"),
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    CODEX_ROUTER_GATEWAY_HEALTH_URL: `http://127.0.0.1:${gateway.port}/health`,
    CODEX_ROUTER_API_HEALTH_URL: `http://127.0.0.1:${gateway.port}/health`,
    CODEX_ROUTER_GROK_OAUTH_HEALTH_URL: `http://127.0.0.1:${gateway.port}/health`,
    CODEX_ROUTER_QUIET: "1",
  });
  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    const response = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: muse.slug,
        stream: false,
        include: ["file_search_call.results", "reasoning.encrypted_content"],
        input: [
          { type: "message", role: "user", content: "Continue." },
          {
            type: "reasoning",
            id: "rs_keep",
            encrypted_content: "gAAAAAforeign",
            summary: [{ type: "summary_text", text: "prior thought" }],
          },
          {
            type: "reasoning",
            id: "rs_drop",
            encrypted_content: "gAAAAAforeign2",
          },
        ],
      }),
    });
    assert.equal(response.status, 200, router.testErrors());
    assert.equal(gatewayRequests.length, 1);
    assert.equal(gatewayRequests[0].model, muse.gatewayModel);
    assert.deepEqual(gatewayRequests[0].include, ["file_search_call.results"]);
    assert.deepEqual(
      gatewayRequests[0].input.filter((item) => item.type === "reasoning"),
      [
        {
          type: "reasoning",
          id: "rs_keep",
          summary: [{ type: "summary_text", text: "prior thought" }],
        },
      ],
    );
  } finally {
    await stopChild(router);
    await closeServer(gateway.server);
    rmSync(testRoot, { recursive: true, force: true });
  }
});

test("Go Chat, paid Zen, and other Free routes keep compatibility-sensitive wire shapes", async () => {
  const testRoot = mkdtempSync(path.join(os.tmpdir(), "routing-opencode-identity-"));
  const stateDir = path.join(testRoot, "state");
  mkdirSync(stateDir, { recursive: true });
  const specs = [
    ["opencode-go", "identity-chat"],
    ["opencode-zen", "identity-paid-zen"],
    ["opencode-free", "identity-other-free"],
  ].map(([provider, upstreamModel], index) => ({
    slug: `${provider}/${upstreamModel}`,
    gatewayModel: `${provider}-${upstreamModel}`,
    upstreamModel,
    provider,
    listed: true,
    displayName: `${provider} identity fixture`,
    description: "Compatibility boundary fixture.",
    priority: 450 - index,
    defaultEffort: "high",
    reasoningLevels: [{ effort: "high", description: "Deep reasoning" }],
    contextWindow: 131072,
    autoCompact: 110000,
    inputModalities: ["text", "image"],
    compHash: `${provider}-${upstreamModel}-identity-v1`,
  }));
  const userModels = path.join(testRoot, "user-models.json");
  writeFileSync(userModels, JSON.stringify({ version: 1, models: specs }), "utf8");
  writeFileSync(
    path.join(stateDir, "enabled-providers.json"),
    `${JSON.stringify({ version: 1, providers: ["opencode-go", "opencode-free"] })}\n`,
  );
  writeFileSync(path.join(stateDir, "opencode-go-api-key.secret"), "TEST_OPENCODE_KEY\n");

  const gatewayRequests = [];
  const gateway = await mockServer(async (request, response) => {
    if (request.method === "GET") {
      json(response, 200, { ok: true, credential_present: true });
      return;
    }
    const body = await bodyJson(request);
    gatewayRequests.push(body);
    await writeFragmentedFunctionCallSse(response, {
      model: body.model,
      patch: "*** Begin Patch\n*** End Patch",
    });
  });
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_ROUTER_STATE_DIR: stateDir,
    MODEL_ROUTER_USER_MODELS: userModels,
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    CODEX_ROUTER_GATEWAY_HEALTH_URL: `http://127.0.0.1:${gateway.port}/health`,
    CODEX_ROUTER_API_HEALTH_URL: `http://127.0.0.1:${gateway.port}/health`,
    CODEX_ROUTER_GROK_OAUTH_HEALTH_URL: `http://127.0.0.1:${gateway.port}/health`,
    CODEX_ROUTER_QUIET: "1",
  });
  const recursiveSchema = {
    type: "object",
    properties: { node: { $ref: "#/$defs/node" } },
    $defs: {
      node: {
        type: "object",
        properties: { child: { $ref: "#/$defs/node" } },
      },
    },
  };
  const customChoice = { type: "custom", name: "apply_patch" };
  const customCall = {
    type: "custom_tool_call",
    id: "ctc_identity",
    call_id: "call_identity",
    name: "apply_patch",
    input: "*** Begin Patch\n*** End Patch",
  };

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    for (const spec of specs) {
      const response = await fetch(`${routerBase(routerPort)}/responses`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: spec.slug,
          stream: true,
          tool_choice: customChoice,
          tools: [
            {
              type: "custom",
              name: "apply_patch",
              format: { type: "grammar", syntax: "lark", definition: "start: /.+/" },
            },
            { type: "function", name: "recursive", parameters: recursiveSchema },
            { type: "web_search", search_content_types: ["text", "image"] },
          ],
          input: [
            {
              type: "agent_message",
              role: "assistant",
              content: [
                { type: "input_text", text: `identity ${spec.provider}` },
                {
                  type: "input_image",
                  image_url: "data:image/png;base64,AAA",
                  detail: "original",
                },
              ],
            },
            customCall,
            {
              type: "custom_tool_call_output",
              call_id: "call_identity",
              output: "Done!",
            },
          ],
        }),
      });
      assert.equal(response.status, 200, `${spec.provider}: ${router.testErrors()}`);
      const responseText = await response.text();
      assert.match(responseText, /response\.function_call_arguments\.delta/);
      assert.doesNotMatch(responseText, /response\.custom_tool_call_input/);

      const forwarded = gatewayRequests.at(-1);
      assert.equal(forwarded.model, spec.gatewayModel);
      assert.deepEqual(forwarded.tool_choice, customChoice);
      assert.equal(
        forwarded.tools.find((tool) => tool.name === "apply_patch").type,
        "custom",
      );
      const recursive = forwarded.tools.find((tool) => tool.name === "recursive");
      assert.equal(recursive.parameters.$defs.node.properties.child.$ref, "#/$defs/node");
      assert.deepEqual(
        forwarded.tools.find((tool) => tool.type === "web_search").search_content_types,
        ["text", "image"],
      );
      assert.equal(forwarded.input[0].type, "agent_message");
      assert.equal(forwarded.input[0].content[1].detail, "original");
      assert.deepEqual(forwarded.input[1], customCall);
      assert.equal(forwarded.input[2].type, "custom_tool_call_output");
    }
  } finally {
    await stopChild(router);
    await closeServer(gateway.server);
    rmSync(testRoot, { recursive: true, force: true });
  }
});

test("OpenCode Go Messages sanitizes hosted/custom leftovers into named functions", async () => {
  const testRoot = mkdtempSync(path.join(os.tmpdir(), "routing-opencode-messages-"));
  const stateDir = path.join(testRoot, "state");
  mkdirSync(stateDir, { recursive: true });
  const spec = {
    slug: "opencode-go-messages/identity-messages",
    gatewayModel: "opencode-go-messages-identity-messages",
    upstreamModel: "identity-messages",
    provider: "opencode-go-messages",
    listed: true,
    displayName: "Go Messages identity fixture",
    description: "Anthropic sanitizer fixture.",
    priority: 449,
    defaultEffort: "high",
    reasoningLevels: [{ effort: "high", description: "Deep reasoning" }],
    contextWindow: 131072,
    autoCompact: 110000,
    inputModalities: ["text"],
    compHash: "opencode-go-messages-identity-messages-v1",
  };
  writeFileSync(path.join(testRoot, "user-models.json"), JSON.stringify({ version: 1, models: [spec] }), "utf8");
  writeFileSync(
    path.join(stateDir, "enabled-providers.json"),
    `${JSON.stringify({ version: 1, providers: ["opencode-go"] })}\n`,
  );
  writeFileSync(path.join(stateDir, "opencode-go-api-key.secret"), "TEST_OPENCODE_KEY\n");

  const gatewayRequests = [];
  const gateway = await mockServer(async (request, response) => {
    if (request.method === "GET") {
      json(response, 200, { ok: true, credential_present: true });
      return;
    }
    const body = await bodyJson(request);
    gatewayRequests.push(body);
    await writeFragmentedFunctionCallSse(response, {
      model: body.model,
      patch: "*** Begin Patch\n*** End Patch",
    });
  });
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_ROUTER_STATE_DIR: stateDir,
    MODEL_ROUTER_USER_MODELS: path.join(testRoot, "user-models.json"),
    CODEX_HOME: path.join(testRoot, "codex"),
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    CODEX_ROUTER_GATEWAY_HEALTH_URL: `http://127.0.0.1:${gateway.port}/health`,
    CODEX_ROUTER_API_HEALTH_URL: `http://127.0.0.1:${gateway.port}/health`,
    CODEX_ROUTER_GROK_OAUTH_HEALTH_URL: `http://127.0.0.1:${gateway.port}/health`,
    CODEX_ROUTER_QUIET: "1",
  });

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    const response = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: spec.slug,
        stream: true,
        tool_choice: { type: "custom", name: "apply_patch" },
        tools: [
          {
            type: "custom",
            name: "apply_patch",
            format: { type: "grammar", syntax: "lark", definition: "start: /.+/" },
          },
          {
            type: "function",
            name: "exec_command",
            parameters: { type: "object", properties: { command: { type: "string" } } },
          },
          { type: "web_search", search_content_types: ["text", "image"] },
        ],
        input: "run it",
      }),
    });
    assert.equal(response.status, 200, router.testErrors());
    const forwarded = gatewayRequests.at(-1);
    assert.equal(forwarded.model, spec.gatewayModel);
    assert.equal(forwarded.tool_choice, "auto");
    const forwardedNames = forwarded.tools.map((tool) => tool.name);
    assert.ok(forwardedNames.includes("exec_command"));
    assert.equal(forwardedNames.includes("apply_patch"), false);
    assert.ok(forwarded.tools.every((tool) => tool.type === "function" && tool.name));
    const execCommand = forwarded.tools.find((tool) => tool.name === "exec_command");
    assert.deepEqual(execCommand.parameters.properties.command, { type: "string" });
  } finally {
    await stopChild(router);
    await closeServer(gateway.server);
    rmSync(testRoot, { recursive: true, force: true });
  }
});

test("canceling a Zen Free Muse custom-tool stream stops the transformed pipeline", async () => {
  const curated = curatedMuseCompatibilityModel();
  const { muse } = curated;
  const stateDir = path.join(curated.dir, "state");
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(
    path.join(stateDir, "enabled-providers.json"),
    `${JSON.stringify({ version: 1, providers: ["opencode-free"] })}\n`,
  );
  let gatewayRequests = 0;
  let gatewayClosed = false;
  let terminalWritten = false;
  const gateway = await mockServer(async (request, response) => {
    if (request.method === "GET") {
      json(response, 200, { ok: true, credential_present: true });
      return;
    }
    await bodyJson(request);
    gatewayRequests += 1;
    response.once("close", () => {
      gatewayClosed = true;
    });
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.write(
      `event: response.output_item.added\ndata: ${JSON.stringify({
        type: "response.output_item.added",
        output_index: 0,
        item: {
          type: "function_call",
          id: "fc_cancel",
          call_id: "call_cancel",
          name: "codex_custom_apply_patch",
          arguments: "",
        },
      })}\n\n`,
    );
    await Promise.race([
      new Promise((resolve) => response.once("close", resolve)),
      new Promise((resolve) => setTimeout(resolve, 1_000)),
    ]);
    if (!response.destroyed) {
      terminalWritten = true;
      response.end(
        `event: response.function_call_arguments.done\ndata: ${JSON.stringify({
          type: "response.function_call_arguments.done",
          item_id: "fc_cancel",
          arguments: JSON.stringify({ input: "*** Begin Patch\n*** End Patch" }),
        })}\n\n`,
      );
    }
  });
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_ROUTER_STATE_DIR: stateDir,
    CODEX_ROUTER_SHOW_ALL_MODELS: "0",
    MODEL_ROUTER_USER_MODELS: curated.file,
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    CODEX_ROUTER_GATEWAY_HEALTH_URL: `http://127.0.0.1:${gateway.port}/health`,
    CODEX_ROUTER_API_HEALTH_URL: `http://127.0.0.1:${gateway.port}/health`,
    CODEX_ROUTER_GROK_OAUTH_HEALTH_URL: `http://127.0.0.1:${gateway.port}/health`,
    CODEX_ROUTER_QUIET: "1",
  });
  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    const canceler = new AbortController();
    const routed = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: muse.slug,
        stream: true,
        tools: zenFreeCompatibilityTools(),
        input: [{ type: "message", role: "user", content: "Begin, then wait." }],
      }),
      signal: canceler.signal,
    });
    assert.equal(routed.status, 200, router.testErrors());
    const reader = routed.body.getReader();
    let received = "";
    while (!received.includes("response.output_item.added")) {
      const { done, value } = await reader.read();
      assert.equal(done, false);
      received += Buffer.from(value).toString("utf8");
    }
    assert.match(received, /"type":"custom_tool_call"/);
    canceler.abort();
    await reader.read().catch(() => undefined);
    const closeDeadline = Date.now() + 1_200;
    while (!gatewayClosed && Date.now() < closeDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(gatewayClosed, true);
    assert.equal(terminalWritten, false);
    assert.equal(gatewayRequests, 1);
    assert.doesNotMatch(received, /custom_tool_call_input\.done/);
  } finally {
    await stopChild(router);
    await closeServer(gateway.server);
    rmSync(curated.dir, { recursive: true, force: true });
  }
});


test("API forwarder maps HY4's truthful Codex effort menus onto relay controls", async () => {
  const upstreamRequests = [];
  const upstream = await mockServer(async (request, response) => {
    upstreamRequests.push({ headers: request.headers, body: await bodyJson(request) });
    json(response, 200, { choices: [] });
  });
  const forwarderPort = await openPort();
  const forwarder = run("api-forwarder.mjs", {
    CODEX_ROUTER_API_PORT: String(forwarderPort),
    OPENROUTER_API_BASE_URL: `http://127.0.0.1:${upstream.port}`,
    OPENROUTER_API_KEY: "TEST_OPENROUTER_HY4_KEY",
    NANOGPT_API_BASE_URL: `http://127.0.0.1:${upstream.port}`,
    NANOGPT_API_KEY: "TEST_NANOGPT_HY4_KEY",
    NOUS_API_BASE_URL: `http://127.0.0.1:${upstream.port}`,
    NOUS_API_KEY: "TEST_NOUS_HY4_KEY",
    OPENCODE_GO_BASE_URL: `http://127.0.0.1:${upstream.port}`,
    OPENCODE_API_KEY: "TEST_OPENCODE_HY4_KEY",
    OPENCODE_GO_API_KEY: "TEST_OPENCODE_HY4_KEY",
    CODEX_ROUTER_QUIET: "1",
  });

  try {
    await waitFor(`http://127.0.0.1:${forwarderPort}/health`, forwarder, {
      Authorization: `Bearer ${INTERNAL_KEY}`,
    });
    const cases = [
      ["openrouter-tencent-hy4-preview", "tencent/hy4-preview", "TEST_OPENROUTER_HY4_KEY", "minimal", "none"],
      ["openrouter-tencent-hy4-preview", "tencent/hy4-preview", "TEST_OPENROUTER_HY4_KEY", "low", "low"],
      ["openrouter-tencent-hy4-preview", "tencent/hy4-preview", "TEST_OPENROUTER_HY4_KEY", "high", "high"],
      ["nano-gpt-tencent-hy4-preview", "tencent/hy4-preview", "TEST_NANOGPT_HY4_KEY", "minimal", "none"],
      ["nano-gpt-tencent-hy4-preview", "tencent/hy4-preview", "TEST_NANOGPT_HY4_KEY", "low", "low"],
      ["nano-gpt-tencent-hy4-preview", "tencent/hy4-preview", "TEST_NANOGPT_HY4_KEY", "high", "high"],
      ["nousresearch-tencent-hy4-preview", "tencent/hy4-preview", "TEST_NOUS_HY4_KEY", "minimal", "none"],
      ["nousresearch-tencent-hy4-preview", "tencent/hy4-preview", "TEST_NOUS_HY4_KEY", "low", "low"],
      ["nousresearch-tencent-hy4-preview", "tencent/hy4-preview", "TEST_NOUS_HY4_KEY", "high", "high"],
      ["opencode-go-hy4-preview", "hy4-preview", "TEST_OPENCODE_HY4_KEY", "minimal", "none"],
      ["opencode-go-hy4-preview", "hy4-preview", "TEST_OPENCODE_HY4_KEY", "high", "high"],
      // A direct client can send a rung the picker does not advertise. HY4's
      // binary Go route must keep reasoning on rather than turn medium into off.
      ["opencode-go-hy4-preview", "hy4-preview", "TEST_OPENCODE_HY4_KEY", "medium", "high"],
    ];
    for (const [gatewayModel, upstreamModel, credential, sentEffort, expectedEffort] of cases) {
      const response = await fetch(
        `http://127.0.0.1:${forwarderPort}/v1/chat/completions`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${INTERNAL_KEY}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            model: gatewayModel,
            reasoning_effort: sentEffort,
            messages: [{ role: "user", content: "test" }],
          }),
        },
      );
      assert.equal(response.status, 200);
      const request = upstreamRequests.at(-1);
      assert.equal(request.body.model, upstreamModel);
      assert.equal(request.headers.authorization, `Bearer ${credential}`);
      assert.equal(request.body.reasoning_effort, expectedEffort);
    }

    const withoutOverride = await fetch(
      `http://127.0.0.1:${forwarderPort}/v1/chat/completions`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${INTERNAL_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "openrouter-tencent-hy4-preview",
          messages: [{ role: "user", content: "test" }],
        }),
      },
    );
    assert.equal(withoutOverride.status, 200);
    assert.equal(upstreamRequests.at(-1).body.reasoning_effort, undefined);
  } finally {
    await stopChild(forwarder);
    await closeServer(upstream.server);
  }
});

// The direct-proven GLM-5.3-Flash routes reject an off-ladder reasoning_effort with
// HTTP 400 rather than ignoring it -- its upstream answers "[1210] This model
// always engages in thinking and cannot be disabled; please use low, high, or max".
// Codex can send any rung it knows, and an installation older than 0.143 has no
// `max` in its enum at all: the catalog clamps the model's default down to `xhigh`
// for those, so `xhigh` is what arrives here and must land back on `max`.
test("API forwarder clamps proven Flash routes onto the ladder the model accepts", async () => {
  const upstreamRequests = [];
  const upstream = await mockServer(async (request, response) => {
    upstreamRequests.push({ headers: request.headers, body: await bodyJson(request) });
    json(response, 200, { choices: [] });
  });
  const forwarderPort = await openPort();
  const forwarder = run("api-forwarder.mjs", {
    CODEX_ROUTER_API_PORT: String(forwarderPort),
    OPENCODE_GO_BASE_URL: `http://127.0.0.1:${upstream.port}`,
    OPENCODE_API_KEY: "TEST_OPENCODE_OX_KEY",
    OPENROUTER_API_BASE_URL: `http://127.0.0.1:${upstream.port}`,
    OPENROUTER_API_KEY: "TEST_OPENROUTER_OX_KEY",
    CODEX_ROUTER_QUIET: "1",
  });

  try {
    await waitFor(`http://127.0.0.1:${forwarderPort}/health`, forwarder, {
      Authorization: `Bearer ${INTERNAL_KEY}`,
    });
    for (const [gatewayModel, upstreamModel, credential, sentEffort, expectedEffort] of [
      // The three rungs the upstream names.
      ["opencode-go-glm-5-3-flash", "glm-5.3-flash", "TEST_OPENCODE_OX_KEY", "low", "low"],
      ["opencode-go-glm-5-3-flash", "glm-5.3-flash", "TEST_OPENCODE_OX_KEY", "high", "high"],
      ["opencode-go-glm-5-3-flash", "glm-5.3-flash", "TEST_OPENCODE_OX_KEY", "max", "max"],
      // The pre-0.143 Codex enum tops out at xhigh; it must not reach upstream.
      ["opencode-go-glm-5-3-flash", "glm-5.3-flash", "TEST_OPENCODE_OX_KEY", "xhigh", "max"],
      ["opencode-go-glm-5-3-flash", "glm-5.3-flash", "TEST_OPENCODE_OX_KEY", "ultra", "max"],
      // Rungs the route does not publish take the nearest one at or below.
      ["opencode-go-glm-5-3-flash", "glm-5.3-flash", "TEST_OPENCODE_OX_KEY", "medium", "low"],
      ["opencode-go-glm-5-3-flash", "glm-5.3-flash", "TEST_OPENCODE_OX_KEY", "minimal", "low"],
      // The OpenRouter Flash route carries the same measured ladder and must
      // repair the pre-0.143 xhigh catalog clamp too.
      ["openrouter-glm-5-3-flash", "z-ai/glm-5.3-flash", "TEST_OPENROUTER_OX_KEY", "xhigh", "max"],
      ["openrouter-glm-5-3-flash", "z-ai/glm-5.3-flash", "TEST_OPENROUTER_OX_KEY", "medium", "low"],
    ]) {
      const response = await fetch(
        `http://127.0.0.1:${forwarderPort}/v1/chat/completions`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${INTERNAL_KEY}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            model: gatewayModel,
            reasoning_effort: sentEffort,
            thinking: { type: "enabled" },
            messages: [{ role: "user", content: "test" }],
          }),
        },
      );
      assert.equal(response.status, 200);
      const request = upstreamRequests.at(-1);
      assert.equal(request.body.model, upstreamModel);
      assert.equal(request.headers.authorization, `Bearer ${credential}`);
      assert.equal(request.body.reasoning_effort, expectedEffort);
      // Thinking cannot be switched off on this model and none of the routes
      // document the parameter, so it never travels.
      assert.equal(request.body.thinking, undefined);
    }

    // An absent effort stays absent, which is the upstream's own default (the
    // top rung) rather than a rung this router picked.
    await fetch(`http://127.0.0.1:${forwarderPort}/v1/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${INTERNAL_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "opencode-go-glm-5-3-flash",
        messages: [{ role: "user", content: "test" }],
      }),
    });
    assert.equal(upstreamRequests.at(-1).body.reasoning_effort, undefined);

    // Forcing a tool choice was observed on each certified route, so the
    // profile must not quietly downgrade it the way thinking-only providers do.
    for (const gatewayModel of [
      "opencode-go-glm-5-3-flash",
      "openrouter-glm-5-3-flash",
    ]) {
      await fetch(`http://127.0.0.1:${forwarderPort}/v1/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${INTERNAL_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: gatewayModel,
          reasoning_effort: "low",
          tool_choice: "required",
          messages: [{ role: "user", content: "test" }],
        }),
      });
      assert.equal(upstreamRequests.at(-1).body.tool_choice, "required");
    }
  } finally {
    await stopChild(forwarder);
    await closeServer(upstream.server);
  }
});

test("an oversize zstd body is refused with 413 before decoding and the router stays up", async () => {
  // Issue #465: on Windows the router intermittently died with a native abort
  // (0xC0000409, no JS frame) inflating a large zstd request body on the
  // event loop, taking every listener down with it. Decoding now runs through
  // the asynchronous decoder, and a frame whose declared size exceeds the cap
  // is refused from its header alone. The assertion that matters is the last
  // one: the process that just refused the body is still serving.
  const nativeRequests = [];
  const routedRequests = [];
  const native = await mockServer(async (request, response) => {
    nativeRequests.push(request.url);
    json(response, 200, { route: "native" });
  });
  const gateway = await mockServer(async (request, response) => {
    routedRequests.push(request.url);
    json(response, 200, { route: "external" });
  });
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_NATIVE_BASE_URL: `http://127.0.0.1:${native.port}/backend-api/codex`,
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    CODEX_ROUTER_MAX_DECODED_BODY_BYTES: "4096",
    CODEX_ROUTER_QUIET: "1",
  });

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    const headers = {
      Authorization: "Bearer CODEX_CALLER_SECRET",
      "Content-Type": "application/json",
      "Content-Encoding": "zstd",
    };
    // Compresses to well under the 64 MB transport cap while declaring an
    // inflated size far past the 4 KB decode cap set above.
    const oversize = zstdCompressSync(
      Buffer.from(JSON.stringify({ model: "gpt-5.6-sol", input: "x".repeat(200_000) })),
    );
    const refused = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers,
      body: oversize,
    });
    assert.equal(refused.status, 413);
    // The handler keeps internal messages out of response bodies by design;
    // the status is the contract, and the specific cause goes to the log.
    assert.equal((await refused.json()).error.type, "local_router_error");
    assert.equal(nativeRequests.length, 0, "an oversize body must never reach upstream");
    assert.equal(routedRequests.length, 0);

    // A body inside the cap still decodes and routes on the asynchronous path.
    const small = zstdCompressSync(
      Buffer.from(JSON.stringify({ model: "gpt-5.6-sol", input: "small" })),
    );
    const accepted = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers,
      body: small,
    });
    assert.equal(accepted.status, 200);
    assert.equal(nativeRequests.length, 1);

    const alive = await fetch(`${routerBase(routerPort)}/models`);
    assert.equal(alive.status, 200, "the router that refused the body must still be serving");
  } finally {
    await stopChild(router);
    await closeServer(native.server);
    await closeServer(gateway.server);
  }
});

test("Command Code Gemini repairs nullable schemas after namespace and search expansion only on the affected route", async () => {
  const captured = [];
  const gateway = await mockServer(async (request, response) => {
    captured.push(await bodyJson(request));
    json(response, 200, {
      id: "resp-gemini-schema", object: "response",
      output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }],
    });
  });
  const scratch = mkdtempSync(path.join(os.tmpdir(), "gemini-tool-schemas-"));
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_HOME: path.join(scratch, "codex"),
    MODEL_ROUTER_STATE_DIR: path.join(scratch, "state"),
    CODEX_ROUTER_STATE_DIR: path.join(scratch, "state"),
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    CODEX_ROUTER_QUIET: "1",
  });
  const parameters = {
    type: "object",
    properties: {
      prompt: { type: "string" },
      referenced_image_paths: { type: ["array", "null"], items: { type: "string" } },
      num_last_images_to_include: { type: ["number", "null"] },
    },
    required: ["prompt"],
  };
  const namespace = { type: "namespace", name: "image_gen", tools: [
    { type: "function", name: "imagegen", inputSchema: parameters },
  ] };
  const plain = { type: "function", name: "plain", parameters: { type: "object", properties: { value: {type: "string"} } } };
  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    for (const model of ["commandcode/gemini-3.8-flash", "commandcode/gemini-3.7-flash", "openrouter/gemini-3.8-flash"]) {
      for (const deferred of [false, true]) {
        const input = [{ role: "user", content: "Schema compatibility check." }];
        if (deferred) input.push(
          { type: "tool_search_call", call_id: "search-schema", execution: "client", arguments: {query: "imagegen"} },
          { type: "tool_search_output", call_id: "search-schema", execution: "client", status: "completed", tools: [namespace] },
          { role: "user", content: "Use the discovered tools." },
        );
        const response = await fetch(`${routerBase(routerPort)}/responses`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${CALLER_KEY}` },
          body: JSON.stringify({ model, input, tools: deferred ? [plain, {type: "tool_search", execution: "client"}] : [plain, namespace] }),
        });
        assert.equal(response.status, 200, router.testErrors());
        await response.arrayBuffer();
        const sent = captured.at(-1).tools;
        assert.ok(sent.some(tool => tool.name === "plain"));
        const imagegen = sent.find(tool => tool.name === "image_gen__imagegen");
        assert.ok(imagegen, `${model}: image tool must be retained (deferred=${deferred})`);
        for (const field of ["parameters", "inputSchema"]) {
          const schema = imagegen[field];
          assert.ok(schema, `${model}: ${field} must be retained`);
          assert.deepEqual(schema.required, ["prompt"]);
          assert.deepEqual(schema.properties.prompt, {type: "string"});
          if (model === "commandcode/gemini-3.8-flash") {
            assert.deepEqual(schema.properties.referenced_image_paths, {
              anyOf: [{ type: "array", items: { type: "string" } }, { type: "null" }],
            });
            assert.deepEqual(schema.properties.num_last_images_to_include, {
              anyOf: [{ type: "number" }, { type: "null" }],
            });
          } else {
            assert.deepEqual(schema, parameters, `${model} must keep its existing schema`);
          }
        }
      }
    }
  } finally {
    await stopChild(router);
    await closeServer(gateway.server);
    rmSync(scratch, {recursive: true, force: true});
  }
});

// #755. #708 widened the reasoning-lifecycle repair from grok-oauth to every
// `openai`-protocol provider, so Codex now stores a reasoning item for turns on
// Chat resellers like Command Code. Most of their thinking models are outside
// the native-reasoning contract -- `commandcode/qwen3.8-flash` resolves to
// upstream `Qwen/Qwen3.8-Flash`, which matches no family -- and for those the
// carry used to convert the stored reasoning into `output_text`. A model that
// sees its own past thinking replayed as prose moves new thinking into the
// answer channel and loops on its last progress note (the Hy4 measurements in
// chat-reasoning.mjs: 2, 4, 5, 8, 16 copies of one sentence). A live two-turn
// probe on 14 September 2026 confirmed this route really does store reasoning
// items -- 89 and 69 reasoning tokens, input_tokens 81 -> 419 on the replay --
// so the path is reached rather than theoretical. Dropping asserts nothing
// about any vendor's reasoning_content handling, which is what the family
// table would require evidence for.
test("an off-contract Chat route drops past reasoning instead of replaying it as prose", async () => {
  const gatewayBodies = [];
  const gateway = await mockServer(async (request, response) => {
    gatewayBodies.push(await bodyJson(request));
    json(response, 200, { output: [{ type: "message", role: "assistant", content: "ok" }] });
  });
  const stateDir = mkdtempSync(path.join(os.tmpdir(), "offcontract-reasoning-"));
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    MODEL_ROUTER_STATE_DIR: stateDir,
    CODEX_ROUTER_QUIET: "1",
  });
  const SECRET_THOUGHT = "I should check the config before answering.";
  const input = [
    { type: "message", role: "user", content: [{ type: "input_text", text: "is it configured?" }] },
    {
      type: "reasoning",
      id: "rs_offcontract",
      summary: [{ type: "summary_text", text: SECRET_THOUGHT }],
      content: null,
    },
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "Yes, it is." }] },
    { type: "message", role: "user", content: [{ type: "input_text", text: "and now?" }] },
  ];

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    const response = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers: {
        Authorization: "Bearer CODEX_CALLER_SECRET",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ model: "commandcode/qwen3.8-flash", stream: false, input }),
    });
    assert.equal(response.status, 200, await response.text());
    const forwarded = gatewayBodies[0].input;
    const serialized = JSON.stringify(forwarded);

    // The thought must not reach the model in any channel: not as visible
    // prose, and not as a surviving reasoning item either.
    assert.ok(
      !serialized.includes(SECRET_THOUGHT),
      `past reasoning reached an off-contract Chat route:\n${serialized}`,
    );
    assert.equal(
      forwarded.some((item) => item?.type === "reasoning"),
      false,
      "an unconverted reasoning item must not be left for the Chat translation",
    );

    // Everything the model actually said is untouched -- only the thinking is
    // dropped, and the turn structure it needs to answer survives.
    const assistant = forwarded.filter(
      (item) => item?.type === "message" && item.role === "assistant",
    );
    assert.equal(assistant.length, 1);
    assert.match(JSON.stringify(assistant[0].content), /Yes, it is\./);
    assert.equal(forwarded[forwarded.length - 1].role, "user");
  } finally {
    await stopChild(router);
    await closeServer(gateway.server);
    rmSync(stateDir, { recursive: true, force: true });
  }
});

// The counterpart: a route inside the contract must keep carrying its
// reasoning, or this fix would silently delete the history those providers
// require back (#703's HTTP 400, and the interleaved-thinking models that
// depend on the prior round).
test("an in-contract Chat route still carries its reasoning as thinking", async () => {
  const gatewayBodies = [];
  const gateway = await mockServer(async (request, response) => {
    gatewayBodies.push(await bodyJson(request));
    json(response, 200, { output: [{ type: "message", role: "assistant", content: "ok" }] });
  });
  const stateDir = mkdtempSync(path.join(os.tmpdir(), "incontract-reasoning-"));
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    MODEL_ROUTER_STATE_DIR: stateDir,
    CODEX_ROUTER_QUIET: "1",
  });
  const THOUGHT = "Hunyuan keeps its own reasoning channel.";

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    const response = await fetch(`${routerBase(routerPort)}/responses`, {
      method: "POST",
      headers: {
        Authorization: "Bearer CODEX_CALLER_SECRET",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "commandcode/hy4-preview",
        stream: false,
        input: [
          { type: "message", role: "user", content: [{ type: "input_text", text: "ping" }] },
          {
            type: "reasoning",
            id: "rs_incontract",
            summary: [{ type: "summary_text", text: THOUGHT }],
            content: null,
          },
          { type: "message", role: "assistant", content: [{ type: "output_text", text: "pong" }] },
          { type: "message", role: "user", content: [{ type: "input_text", text: "again" }] },
        ],
      }),
    });
    assert.equal(response.status, 200, await response.text());
    const forwarded = gatewayBodies[0].input;
    const assistant = forwarded.find(
      (item) => item?.type === "message" && item.role === "assistant",
    );
    // Carried as a `thinking` part, which the API forwarder restores as
    // reasoning_content -- never as output_text.
    const thinking = assistant.content.find((part) => part?.type === "thinking");
    assert.ok(thinking, `in-contract reasoning was not carried:\n${JSON.stringify(assistant)}`);
    assert.match(thinking.text, /Hunyuan keeps its own reasoning channel\./);
    assert.equal(
      assistant.content.some(
        (part) => part?.type === "output_text" && part.text.includes(THOUGHT),
      ),
      false,
      "in-contract reasoning must not also appear as visible prose",
    );
  } finally {
    await stopChild(router);
    await closeServer(gateway.server);
    rmSync(stateDir, { recursive: true, force: true });
  }
});

// #840. The Chat carry is not a no-op with its flags off: on a Responses-native
// route it rewrote reasoning before a tool call into assistant `output_text`
// and copied reasoning before an answer into the visible message as well. A
// thinking model then reads its own past progress note as something it said
// and repeats it. A Responses route must receive reasoning items unchanged.
function genericResponsesReasoningFixture() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "routing-generic-responses-reasoning-"));
  const providersFile = path.join(dir, "generic-providers.json");
  const userModelsFile = path.join(dir, "user-models.json");
  writeFileSync(providersFile, `${JSON.stringify({
    version: 1,
    providers: [{
      id: "responses-gateway",
      displayName: "Responses Gateway",
      baseUrl: "https://responses.example.test/v1",
      adapter: "openai-responses",
      headers: {},
      allowPrivate: false,
      enabled: true,
    }],
  })}\n`);
  writeFileSync(userModelsFile, `${JSON.stringify({
    version: 1,
    models: [{
      slug: "responses-gateway/thinker",
      gatewayModel: "responses-gateway-thinker",
      compHash: "responses-gateway-thinker-user-v1",
      upstreamModel: "thinker",
      provider: "responses-gateway",
      listed: true,
      displayName: "Thinker (curated)",
      description: "Generic Responses reasoning replay fixture.",
      priority: 100,
      defaultEffort: "high",
      reasoningLevels: [{ effort: "high", description: "Adaptive reasoning" }],
      contextWindow: 131_072,
      autoCompact: 110_000,
      inputModalities: ["text"],
    }],
  })}\n`);
  return { dir, providersFile, userModelsFile };
}

test("Responses child effort overrides survive the real API forwarder without a flat alias", async () => {
  const upstreamBodies = [];
  const upstream = await mockServer(async (request, response) => {
    const body = await bodyJson(request);
    upstreamBodies.push(body);
    const answer = {
      id: "resp_child_effort",
      object: "response",
      status: "completed",
      model: body.model,
      output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "child ok" }] }],
    };
    if (body.stream) {
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.end(`data: ${JSON.stringify({ type: "response.completed", response: answer })}\n\n`);
    } else json(response, 200, answer);
  });
  const fixture = genericResponsesReasoningFixture();
  const providers = JSON.parse(readFileSync(fixture.providersFile, "utf8"));
  providers.providers[0].baseUrl = `http://127.0.0.1:${upstream.port}/v1`;
  providers.providers[0].allowPrivate = true;
  writeFileSync(fixture.providersFile, JSON.stringify(providers));
  const settingsPath = path.join(fixture.dir, "multi-agent-settings.json");
  const settings = { version: 2, mode: "all", enabled: [], disabled: [], efforts: { "responses-gateway/thinker": "max" } };
  writeFileSync(settingsPath, JSON.stringify(settings));
  const forwarderPort = await openPort();
  const env = {
    MODEL_ROUTER_STATE_DIR: fixture.dir,
    MODEL_ROUTER_GENERIC_PROVIDERS: fixture.providersFile,
    MODEL_ROUTER_USER_MODELS: fixture.userModelsFile,
    CODEX_ROUTER_QUIET: "1",
  };
  const forwarder = run("api-forwarder.mjs", { ...env, CODEX_ROUTER_API_PORT: String(forwarderPort) });
  const routerPort = await openPort();
  const router = run("router.mjs", {
    ...env,
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${forwarderPort}/v1`,
  });
  const turn = (fields, { child = true, stream = false } = {}) => fetch(`${routerBase(routerPort)}/responses`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(child ? { "x-openai-subagent": "fixture-child" } : {}),
    },
    body: JSON.stringify({
      model: "responses-gateway/thinker",
      stream,
      input: [{ type: "agent_message", author: "/root", recipient: "/root/worker", content: [
        { type: "input_text", text: "Message Type: NEW_TASK\nPayload:\n" },
        { type: "encrypted_content", encrypted_content: "Review the fixture." },
      ] }],
      ...fields,
    }),
  });

  try {
    await waitFor(`http://127.0.0.1:${forwarderPort}/health`, forwarder, { Authorization: `Bearer ${INTERNAL_KEY}` });
    await waitFor(`${routerBase(routerPort)}/models`, router);
    for (const [fields, options, expected] of [
      [{ reasoning: { effort: "low", summary: "auto" } }, { stream: true }, { effort: "max", summary: "auto" }],
      [{ reasoning_effort: "low" }, {}, { effort: "max" }],
      [{ reasoning: { effort: "low", summary: "auto" }, reasoning_effort: "high" }, {}, { effort: "max", summary: "auto" }],
      [{ reasoning: { effort: "low", summary: "auto" } }, { child: false }, { effort: "low", summary: "auto" }],
    ]) {
      const response = await turn(fields, options);
      const text = await response.text();
      assert.equal(response.status, 200, `${text}\n${router.testErrors()}\n${forwarder.testErrors()}`);
      assert.match(text, /child ok/);
      assert.deepEqual(upstreamBodies.at(-1).reasoning, expected);
      assert.equal(Object.hasOwn(upstreamBodies.at(-1), "reasoning_effort"), false);
      assert.equal(upstreamBodies.at(-1).model, "thinker");
      assert.equal(upstreamBodies.at(-1).input[0].type, "message");
      assert.deepEqual(upstreamBodies.at(-1).input[0].content.at(-1), { type: "input_text", text: "Review the fixture." });
    }
    writeFileSync(settingsPath, JSON.stringify({ ...settings, efforts: {} }));
    const unconfigured = await turn({ reasoning: { effort: "low", summary: "auto" } });
    assert.equal(unconfigured.status, 200, await unconfigured.text());
    assert.deepEqual(upstreamBodies.at(-1).reasoning, { effort: "low", summary: "auto" });

    // The fix is on the child override, not a relaxation of the public adapter:
    // an ordinary request with conflicting aliases must still fail locally.
    const seen = upstreamBodies.length;
    const invalidParent = await turn({ reasoning: { effort: "low" }, reasoning_effort: "high" }, { child: false });
    assert.equal(invalidParent.status, 400, await invalidParent.text());
    assert.equal(upstreamBodies.length, seen);
  } finally {
    await stopChild(router);
    await stopChild(forwarder);
    await closeServer(upstream.server);
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

test("built-in Responses child overrides also omit inherited flat effort aliases", async () => {
  const models = ["meta/muse-spark-1.3", "opencode-go-responses/muse-spark-1.3-contributor"];
  const stateDir = mkdtempSync(path.join(os.tmpdir(), "responses-child-effort-"));
  writeFileSync(path.join(stateDir, "multi-agent-settings.json"), JSON.stringify({
    version: 2, mode: "all", enabled: [], disabled: [],
    efforts: Object.fromEntries(models.map((model) => [model, "max"])),
  }));
  const bodies = [];
  const gateway = await mockServer(async (request, response) => {
    bodies.push(await bodyJson(request));
    json(response, 200, {
      id: "resp_builtin_child_effort", object: "response", status: "completed",
      output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }],
    });
  });
  const routerPort = await openPort();
  const router = run("router.mjs", {
    MODEL_ROUTER_STATE_DIR: stateDir,
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    CODEX_ROUTER_QUIET: "1",
  });
  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    for (const model of models) {
      const response = await fetch(`${routerBase(routerPort)}/responses`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-openai-subagent": "fixture-child" },
        body: JSON.stringify({ model, stream: false, input: "Review the fixture.",
          reasoning: { effort: "low", summary: "auto" }, reasoning_effort: "low" }),
      });
      assert.equal(response.status, 200, `${model}: ${await response.text()}`);
      assert.deepEqual(bodies.at(-1).reasoning, { effort: "max", summary: "auto" });
      assert.equal(Object.hasOwn(bodies.at(-1), "reasoning_effort"), false);
    }
  } finally {
    await stopChild(router);
    await closeServer(gateway.server);
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("generic openai-responses routes downgrade Codex agent handoffs on turns and compaction", async () => {
  const gatewayBodies = [];
  const gateway = await mockServer(async (request, response) => {
    gatewayBodies.push(await bodyJson(request));
    json(response, 200, {
      id: "resp-generic-agent-message",
      object: "response",
      status: "completed",
      output: [
        {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "ok" }],
        },
      ],
    });
  });
  const fixture = genericResponsesReasoningFixture();
  const routerPort = await openPort();
  const router = run("router.mjs", {
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    MODEL_ROUTER_STATE_DIR: fixture.dir,
    MODEL_ROUTER_GENERIC_PROVIDERS: fixture.providersFile,
    MODEL_ROUTER_USER_MODELS: fixture.userModelsFile,
    CODEX_ROUTER_QUIET: "1",
  });
  const content = [
    {
      type: "input_text",
      text: "Message Type: NEW_TASK\nTask name: /root/worker\nSender: /root\nPayload:\n",
    },
    {
      type: "encrypted_content",
      encrypted_content: "Inspect the generic Responses route.",
    },
  ];

  try {
    await waitFor(`${routerBase(routerPort)}/models`, router);
    for (const endpoint of ["/responses", "/responses/compact"]) {
      const response = await fetch(`${routerBase(routerPort)}${endpoint}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${CALLER_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "responses-gateway/thinker",
          stream: false,
          input: [
            {
              type: "agent_message",
              id: "amsg_generic",
              author: "/root",
              recipient: "/root/worker",
              content,
            },
          ],
        }),
      });
      assert.equal(response.status, 200, `${endpoint}: ${await response.text()}\n${router.testErrors()}`);
    }

    assert.equal(gatewayBodies.length, 2);
    for (const [index, body] of gatewayBodies.entries()) {
      assert.deepEqual(body.input[0], {
        type: "message",
        role: "user",
        content: [
          content[0],
          { type: "input_text", text: "Inspect the generic Responses route." },
        ],
      });
      assert.equal(
        body.input.some((item) => item?.type === "agent_message"),
        false,
        index === 0 ? "ordinary turn retained agent_message" : "compaction retained agent_message",
      );
    }
  } finally {
    await stopChild(router);
    await closeServer(gateway.server);
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

for (const [label, model, generic] of [
  ["a generic openai-responses route", "responses-gateway/thinker", true],
  ["a built-in openai-responses route", "meta/muse-spark-1.3", false],
]) {
  test(`${label} replays reasoning items unchanged, never as visible text (#840)`, async () => {
    const gatewayBodies = [];
    const gateway = await mockServer(async (request, response) => {
      gatewayBodies.push(await bodyJson(request));
      json(response, 200, {
        id: "resp-840",
        object: "response",
        status: "completed",
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }],
      });
    });
    const fixture = generic ? genericResponsesReasoningFixture() : undefined;
    const stateDir = fixture?.dir ?? mkdtempSync(path.join(os.tmpdir(), "responses-reasoning-"));
    const routerPort = await openPort();
    const router = run("router.mjs", {
      CODEX_ROUTER_PORT: String(routerPort),
      CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
      MODEL_ROUTER_STATE_DIR: stateDir,
      ...(fixture
        ? {
            MODEL_ROUTER_GENERIC_PROVIDERS: fixture.providersFile,
            MODEL_ROUTER_USER_MODELS: fixture.userModelsFile,
          }
        : {}),
      CODEX_ROUTER_QUIET: "1",
    });
    const reasoning = (id, text) => ({
      type: "reasoning",
      id,
      summary: [{ type: "summary_text", text }],
      content: null,
    });
    const TOOL_THOUGHT = "I will list the directory first.";
    const PROSE_THOUGHT = "prior reasoning summary unavailable";
    const SECOND_THOUGHT = "One file is present.";
    const input = [
      { type: "message", role: "user", content: [{ type: "input_text", text: "inspect it" }] },
      // Reasoning, then a tool call.
      reasoning("rs_tool", TOOL_THOUGHT),
      { type: "function_call", call_id: "call_1", name: "shell", arguments: "{\"cmd\":\"ls\"}" },
      { type: "function_call_output", call_id: "call_1", output: "a.txt" },
      // Two consecutive reasoning items, then prose.
      reasoning("rs_prose_a", PROSE_THOUGHT),
      reasoning("rs_prose_b", SECOND_THOUGHT),
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "There is a.txt." }] },
      { type: "message", role: "user", content: [{ type: "input_text", text: "and now?" }] },
      // Trailing reasoning with nothing after it.
      reasoning("rs_trailing", "Nothing follows this."),
    ];

    try {
      await waitFor(`${routerBase(routerPort)}/models`, router);
      const response = await fetch(`${routerBase(routerPort)}/responses`, {
        method: "POST",
        headers: { Authorization: `Bearer ${CALLER_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model, stream: false, input }),
      });
      assert.equal(response.status, 200, `${await response.text()}\n${router.testErrors()}`);
      const forwarded = gatewayBodies[0].input;

      // Every reasoning item survives, in place, as a reasoning item.
      assert.deepEqual(
        forwarded.filter((item) => item?.type === "reasoning").map((item) => item.id),
        ["rs_tool", "rs_prose_a", "rs_prose_b", "rs_trailing"],
      );
      assert.deepEqual(
        forwarded.map((item) => item?.type),
        input.map((item) => item.type),
        "no item was inserted, merged away, or replaced",
      );
      // And no reasoning text leaked into a visible assistant message.
      const visible = JSON.stringify(
        forwarded.filter((item) => item?.type === "message" && item.role === "assistant"),
      );
      for (const thought of [TOOL_THOUGHT, PROSE_THOUGHT, SECOND_THOUGHT]) {
        assert.equal(visible.includes(thought), false, `reasoning became visible text: ${visible}`);
      }
      assert.match(visible, /There is a\.txt\./);
    } finally {
      await stopChild(router);
      await closeServer(gateway.server);
      rmSync(stateDir, { recursive: true, force: true });
    }
  });
}

test("Meta Muse reasoning matrix preserves effort, summaries, tools and opaque replay", async () => {
  const { MODEL_BY_SLUG } = await import("../src/model-registry.mjs");
  const slugs = ["muse-wonder-1.0", "muse-ember-1.0", "muse-spark-1.3", "muse-spark-1.3-contributor",
    "muse-spark-1.2", "muse-spark-1.2-contributor", "muse-spark-1.1"];
  const bodies = [];
  const output = [{ type: "reasoning", id: "rs_mock", summary: [{ type: "summary_text", text: "Checked fixture." }],
    encrypted_content: "opaque-fixture-only" },
    { type: "function_call", id: "fc_mock", call_id: "call_next", name: "inspect", arguments: "{}", status: "completed" }];
  const gateway = await mockServer(async (request, response) => {
    bodies.push(await bodyJson(request));
    json(response, 200, { id: "resp_meta_matrix", object: "response", status: "completed", output });
  });
  const stateDir = mkdtempSync(path.join(os.tmpdir(), "meta-reasoning-matrix-"));
  const port = await openPort();
  const router = run("router.mjs", { MODEL_ROUTER_STATE_DIR: stateDir,
    CODEX_ROUTER_PORT: String(port), CODEX_ROUTER_GATEWAY_BASE_URL: `http://127.0.0.1:${gateway.port}/v1`,
    CODEX_ROUTER_QUIET: "1" });
  const replay = { type: "reasoning", id: "rs_previous", encrypted_content: "opaque-previous-fixture",
    summary: [{ type: "summary_text", text: "Private fixture summary." }] };
  try {
    await waitForNodeFixture(`${routerBase(port)}/models`, router, { warmupMs: 120_000, timeoutMs: 30_000 });
    for (const id of slugs) {
      const model = MODEL_BY_SLUG.get(`meta/${id}`);
      for (const { effort } of model.reasoningLevels) {
        for (const summary of ["auto", "concise", "detailed"]) {
          const response = await fetch(`${routerBase(port)}/responses`, {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ model: model.slug, stream: false,
              reasoning: { effort, summary }, include: ["reasoning.encrypted_content"],
              tools: [{ type: "function", name: "inspect", parameters: { type: "object", properties: {} } }],
              tool_choice: "required",
              input: [{ role: "user", content: "Inspect the fixture." }, replay,
                { type: "function_call", call_id: "call_previous", name: "inspect", arguments: "{}" },
                { type: "function_call_output", call_id: "call_previous", output: "fixture result" }],
            }),
          });
          assert.equal(response.status, 200, `${id}/${effort}/${summary}: ${await response.clone().text()}`);
          const forwarded = bodies.at(-1);
          assert.deepEqual(forwarded.reasoning, { effort, summary });
          assert.deepEqual(forwarded.include, ["reasoning.encrypted_content"]);
          assert.deepEqual(forwarded.input.find(item => item.type === "reasoning"), replay);
          assert.equal(forwarded.input.at(-1).output, "fixture result");
          assert.equal(forwarded.tools[0].name, "inspect");
          assert.equal(forwarded.tool_choice, model.requestProfile === "auto-tool-choice" ? "auto" : "required");
          assert.deepEqual((await response.json()).output, output);
        }
      }
    }
  } finally {
    await stopChild(router);
    await closeServer(gateway.server);
    rmSync(stateDir, { recursive: true, force: true });
  }
});
