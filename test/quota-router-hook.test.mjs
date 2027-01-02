import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { userModelEntry } from "../src/user-models.mjs";
import { waitForHealth } from "../src/health-probe.mjs";
import { openPort } from "./port-pool.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const INTERNAL_KEY = "quota-router-hook-internal-key-with-sufficient-length";

function json(response, status, payload) {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  response.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": String(body.length),
  });
  response.end(body);
}

async function requestJson(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? JSON.parse(raw) : {};
}

async function listen(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return { server, port: address.port };
}

async function close(server) {
  await new Promise((resolve) => server.close(resolve));
}

function runForwarder(env) {
  const child = spawn(process.execPath, [path.join(root, "src", "api-forwarder.mjs")], {
    cwd: root,
    env: {
      ...process.env,
      MODEL_ROUTER_TARGET: "codex",
      MODEL_ROUTER_INTERNAL_KEY: INTERNAL_KEY,
      MODEL_ROUTER_QUIET: "1",
      ...env,
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  child.stderr.setEncoding("utf8");
  let errors = "";
  child.stderr.on("data", (chunk) => {
    errors += chunk;
  });
  child.testErrors = () => errors;
  return child;
}

async function waitForForwarder(port, child, timeoutMs = 30_000) {
  await waitForHealth({
    label: "Quota router hook forwarder",
    url: `http://127.0.0.1:${port}/health`,
    headers: { Authorization: `Bearer ${INTERNAL_KEY}` },
    expectedService: "codex-router-api-forwarder",
    child,
    timeoutMs,
  });
}

async function stop(child) {
  if (child.exitCode !== null && child.signalCode !== null) return;
  child.kill("SIGTERM");
  await new Promise((resolve) => child.once("exit", resolve));
}

const {
  acquireQuotaRouterDecision,
  applyQuotaRouterMetadata,
  DECISION_HEADER,
  SESSION_HEADER,
  readQuotaRouterHookConfig,
  QuotaRouterHookError,
} = await import("../src/quota-router-hook.mjs");

function controllerStub(responses) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    const entry = responses.shift();
    if (!entry) throw new Error("the controller was called more than the test expects");
    return {
      ok: entry.status >= 200 && entry.status < 300,
      status: entry.status,
      json: async () => entry.body,
    };
  };
  return { calls, fetchImpl };
}

function decisionBody(decisionId, sessionId) {
  return { decision: { decision_id: decisionId, session_id: sessionId, selected_alias: "managed" } };
}

function documentBody(decisionId, sessionId, deployment = "managed-instance-a") {
  return {
    version: 1,
    observed_at: new Date().toISOString(),
    max_age_seconds: 60,
    chosen_deployment: deployment,
    decision_id: decisionId,
    session_id: sessionId,
  };
}

test("the hook refuses an unknown config version instead of guessing", () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "quota-router-hook-config-"));
  const configPath = path.join(directory, "quota-router-hook.json");
  writeFileSync(configPath, JSON.stringify({ version: 2, controllerUrl: "http://127.0.0.1:1" }));
  try {
    assert.throws(() => readQuotaRouterHookConfig({ configPath }), QuotaRouterHookError);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("an absent hook config leaves every provider on the ordinary path", async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "quota-router-hook-absent-"));
  try {
    const config = readQuotaRouterHookConfig({
      configPath: path.join(directory, "quota-router-hook.json"),
    });
    assert.equal(config, null);
    const decision = await acquireQuotaRouterDecision({
      provider: { id: "any-provider" },
      config: null,
    });
    assert.equal(decision, null);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("one managed dispatch asks the controller for one decision and returns its identity", async () => {
  process.env.QUOTA_ROUTER_TOKEN = "controller-token";
  const controller = controllerStub([
    { status: 200, body: decisionBody("decision-1", "session-1") },
    { status: 200, body: documentBody("decision-1", "session-1") },
  ]);
  try {
    const decision = await acquireQuotaRouterDecision({
      provider: { id: "managed-gateway" },
      headers: { "thread-id": "session-1" },
      payload: { stream: true, tools: [{ type: "function" }] },
      fetchImpl: controller.fetchImpl,
      config: {
        version: 1,
        controllerUrl: "http://127.0.0.1:9",
        alias: "managed",
        managedProviders: ["managed-gateway"],
        unmanagedProviders: [],
        tokenEnv: "QUOTA_ROUTER_TOKEN",
        timeoutMs: 5000,
      },
    });
    assert.equal(controller.calls.length, 2);
    assert.equal(controller.calls[0].url, "http://127.0.0.1:9/v1/routing/select");
    assert.equal(controller.calls[1].url, "http://127.0.0.1:9/v1/alias/decisions/decision-1?session_id=session-1");
    const request = JSON.parse(controller.calls[0].init.body);
    assert.deepEqual(request, {
      version: 1,
      session_id: "session-1",
      capabilities: { streaming: true, tool_calling: true, structured_output: false },
      override: { model_alias: "managed" },
    });
    assert.equal(JSON.stringify(request).includes("prompt"), false);
    assert.deepEqual(decision.headers, {
      [DECISION_HEADER]: "decision-1",
      [SESSION_HEADER]: "session-1",
    });
    assert.equal(decision.deployment, "managed-instance-a");
  } finally {
    delete process.env.QUOTA_ROUTER_TOKEN;
  }
});

test("a provider that is neither managed nor explicitly unmanaged is refused", async () => {
  process.env.QUOTA_ROUTER_TOKEN = "controller-token";
  try {
    await assert.rejects(
      acquireQuotaRouterDecision({
        provider: { id: "typo-provider" },
        headers: { "thread-id": "session-1" },
        payload: {},
        fetchImpl: async () => {
          throw new Error("the controller must not be called");
        },
        config: {
          version: 1,
          controllerUrl: "http://127.0.0.1:9",
          alias: "managed",
          managedProviders: ["managed-gateway"],
          unmanagedProviders: [],
          tokenEnv: "QUOTA_ROUTER_TOKEN",
          timeoutMs: 5000,
        },
      }),
      (error) => error instanceof QuotaRouterHookError && error.code === "quota_router_hook_provider_unclassified",
    );
  } finally {
    delete process.env.QUOTA_ROUTER_TOKEN;
  }
});

test("an expired, mismatched or missing decision fails closed", async () => {
  process.env.QUOTA_ROUTER_TOKEN = "controller-token";
  const config = {
    version: 1,
    controllerUrl: "http://127.0.0.1:9",
    alias: "managed",
    managedProviders: ["managed-gateway"],
    unmanagedProviders: [],
    tokenEnv: "QUOTA_ROUTER_TOKEN",
    timeoutMs: 5000,
  };
  const cases = [
    {
      name: "expired",
      responses: [
        { status: 200, body: decisionBody("decision-1", "session-1") },
        {
          status: 200,
          body: {
            ...documentBody("decision-1", "session-1"),
            observed_at: new Date(Date.now() - 600_000).toISOString(),
          },
        },
      ],
      code: "quota_router_hook_decision_stale",
    },
    {
      name: "another session",
      responses: [
        { status: 200, body: decisionBody("decision-1", "session-2") },
        { status: 200, body: documentBody("decision-1", "session-1") },
      ],
      code: "quota_router_hook_decision_mismatched",
    },
    {
      name: "no deployment",
      responses: [
        { status: 200, body: decisionBody("decision-1", "session-1") },
        { status: 200, body: documentBody("decision-1", "session-1", "__no_route__") },
      ],
      code: "quota_router_hook_no_deployment",
    },
    {
      name: "controller refusal",
      responses: [{ status: 409, body: { error: "no eligible model" } }],
      code: "quota_router_hook_decision_missing",
    },
  ];
  for (const entry of cases) {
    const controller = controllerStub(entry.responses);
    await assert.rejects(
      acquireQuotaRouterDecision({
        provider: { id: "managed-gateway" },
        headers: { "thread-id": "session-1" },
        payload: {},
        fetchImpl: controller.fetchImpl,
        config,
      }),
      (error) => error instanceof QuotaRouterHookError && error.code === entry.code,
      entry.name,
    );
  }
  delete process.env.QUOTA_ROUTER_TOKEN;
});

test("the managed generic provider carries the decision identity and calls the upstream once", async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "quota-router-hook-e2e-"));
  const providersFile = path.join(directory, "generic-providers.json");
  const userModelsFile = path.join(directory, "user-models.json");
  const stateDir = path.join(directory, "state");
  const upstreamRequests = [];
  const upstream = await listen(async (request, response) => {
    upstreamRequests.push({ headers: request.headers, body: await requestJson(request) });
    json(response, 200, {
      id: "chatcmpl-managed-1",
      object: "chat.completion",
      model: upstreamRequests.at(-1).body.model,
      choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
    });
  });
  const controllerCalls = [];
  const controller = await listen(async (request, response) => {
    const body = await requestJson(request);
    controllerCalls.push({ url: request.url, body });
    if (request.url === "/v1/routing/select") {
      json(response, 200, decisionBody("decision-e2e-1", "session-e2e-1"));
      return;
    }
    json(response, 200, documentBody("decision-e2e-1", "session-e2e-1"));
  });
  const model = userModelEntry({ providerId: "managed-gateway", upstreamId: "managed-model", priority: 100 });
  writeFileSync(providersFile, JSON.stringify({
    version: 1,
    providers: [{
      id: "managed-gateway",
      displayName: "Managed Gateway",
      baseUrl: `http://127.0.0.1:${upstream.port}/v1`,
      adapter: "openai-chat",
      headers: {},
      allowPrivate: true,
      enabled: true,
    }],
  }, null, 2));
  writeFileSync(userModelsFile, JSON.stringify({
    version: 1,
    models: [model],
  }, null, 2));
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(path.join(stateDir, "quota-router-hook.json"), JSON.stringify({
    version: 1,
    controllerUrl: `http://127.0.0.1:${controller.port}`,
    alias: "managed",
    managedProviders: ["managed-gateway"],
    unmanagedProviders: [],
    tokenEnv: "QUOTA_ROUTER_TOKEN",
    timeoutMs: 5000,
  }, null, 2));
  const forwarderPort = await openPort();
  const forwarder = runForwarder({
    MODEL_ROUTER_API_PORT: String(forwarderPort),
    MODEL_ROUTER_STATE_DIR: stateDir,
    MODEL_ROUTER_GENERIC_PROVIDERS: providersFile,
    MODEL_ROUTER_USER_MODELS: userModelsFile,
    QUOTA_ROUTER_TOKEN: "controller-token",
  });
  try {
    await waitForForwarder(forwarderPort, forwarder);
    const response = await fetch(`http://127.0.0.1:${forwarderPort}/v1/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${INTERNAL_KEY}`,
        "Content-Type": "application/json",
        "thread-id": "session-e2e-1",
      },
      body: JSON.stringify({
        model: model.gatewayModel,
        messages: [{ role: "user", content: "hello" }],
      }),
    });
    assert.equal(response.status, 200, forwarder.testErrors());
    assert.equal((await response.json()).choices[0].message.content, "ok");
    assert.equal(controllerCalls.length, 2);
    assert.equal(controllerCalls[0].url, "/v1/routing/select");
    assert.equal(controllerCalls[0].body.session_id, "session-e2e-1");
    assert.equal(upstreamRequests.length, 1);
    assert.equal(upstreamRequests[0].headers[DECISION_HEADER], "decision-e2e-1");
    assert.equal(upstreamRequests[0].headers[SESSION_HEADER], "session-e2e-1");
    assert.deepEqual(upstreamRequests[0].body.metadata, {
      decision_id: "decision-e2e-1",
      session_id: "session-e2e-1",
    });
  } finally {
    await stop(forwarder);
    await close(upstream.server);
    await close(controller.server);
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a refused decision stops the dispatch before the upstream is called", async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "quota-router-hook-fail-closed-"));
  const providersFile = path.join(directory, "generic-providers.json");
  const userModelsFile = path.join(directory, "user-models.json");
  const stateDir = path.join(directory, "state");
  const upstreamRequests = [];
  const upstream = await listen(async (request, response) => {
    upstreamRequests.push(await requestJson(request));
    json(response, 200, { choices: [] });
  });
  const controller = await listen(async (request, response) => {
    await requestJson(request);
    json(response, 409, { error: "no eligible model" });
  });
  const model = userModelEntry({ providerId: "managed-gateway", upstreamId: "managed-model", priority: 100 });
  writeFileSync(providersFile, JSON.stringify({
    version: 1,
    providers: [{
      id: "managed-gateway",
      displayName: "Managed Gateway",
      baseUrl: `http://127.0.0.1:${upstream.port}/v1`,
      adapter: "openai-chat",
      headers: {},
      allowPrivate: true,
      enabled: true,
    }],
  }, null, 2));
  writeFileSync(userModelsFile, JSON.stringify({ version: 1, models: [model] }, null, 2));
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(path.join(stateDir, "quota-router-hook.json"), JSON.stringify({
    version: 1,
    controllerUrl: `http://127.0.0.1:${controller.port}`,
    alias: "managed",
    managedProviders: ["managed-gateway"],
    unmanagedProviders: [],
    tokenEnv: "QUOTA_ROUTER_TOKEN",
    timeoutMs: 5000,
  }, null, 2));
  const forwarderPort = await openPort();
  const forwarder = runForwarder({
    MODEL_ROUTER_API_PORT: String(forwarderPort),
    MODEL_ROUTER_STATE_DIR: stateDir,
    MODEL_ROUTER_GENERIC_PROVIDERS: providersFile,
    MODEL_ROUTER_USER_MODELS: userModelsFile,
    QUOTA_ROUTER_TOKEN: "controller-token",
  });
  try {
    await waitForForwarder(forwarderPort, forwarder);
    const response = await fetch(`http://127.0.0.1:${forwarderPort}/v1/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${INTERNAL_KEY}`,
        "Content-Type": "application/json",
        "thread-id": "session-e2e-2",
      },
      body: JSON.stringify({
        model: model.gatewayModel,
        messages: [{ role: "user", content: "hello" }],
      }),
    });
    assert.equal(response.status, 503);
    const body = await response.json();
    assert.equal(body.error.type, "quota_router_hook_decision_missing");
    assert.equal(upstreamRequests.length, 0);
  } finally {
    await stop(forwarder);
    await close(upstream.server);
    await close(controller.server);
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the decision identity travels in the body metadata of a chat request", () => {
  const body = applyQuotaRouterMetadata(
    Buffer.from(JSON.stringify({ model: "managed-model", messages: [] }), "utf8"),
    { decision_id: "decision-1", session_id: "session-1" },
  );
  assert.deepEqual(JSON.parse(body.toString("utf8")), {
    model: "managed-model",
    messages: [],
    metadata: { decision_id: "decision-1", session_id: "session-1" },
  });

  // An existing metadata block keeps its own fields.
  const merged = JSON.parse(
    applyQuotaRouterMetadata(
      JSON.stringify({ metadata: { tenant: "acme" } }),
      { decision_id: "decision-1", session_id: "session-1" },
    ),
  );
  assert.deepEqual(merged.metadata, {
    tenant: "acme",
    decision_id: "decision-1",
    session_id: "session-1",
  });

  // A body the router cannot read is returned unchanged.
  assert.equal(applyQuotaRouterMetadata("not json", { decision_id: "d" }), "not json");
  assert.equal(applyQuotaRouterMetadata("[1,2]", { decision_id: "d" }), "[1,2]");
});
