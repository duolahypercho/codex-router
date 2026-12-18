import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { callerBaseUrl } from "../src/caller-auth.mjs";
import {
  COMMANDCODE_SESSION_FALLBACKS,
  COMMANDCODE_SESSION_HEADER,
  applyCommandCodeSessionHeaders,
  isCommandCodeProvider,
  resolveCommandCodeSessionId,
} from "../src/commandcode-session.mjs";
import { openPort } from "./port-pool.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const INTERNAL_KEY = "test-internal-commandcode-session-key";
const CALLER_KEY = "test-router-caller-commandcode-session-key";
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const THREAD_A = "11111111-1111-4111-8111-111111111111";
const THREAD_B = "22222222-2222-4222-8222-222222222222";

const OPENING = [
  { type: "message", role: "user", content: [{ type: "input_text", text: "same opening prompt" }] },
];
const EXPANDED = [
  ...OPENING,
  { type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] },
  { type: "message", role: "user", content: [{ type: "input_text", text: "next prompt" }] },
];

const CHAT_BASE = [
  { role: "system", content: "You are Codex." },
  { role: "user", content: "same opening prompt" },
];
const CHAT_EXPANDED = [
  ...CHAT_BASE,
  { role: "assistant", content: "ok" },
  { role: "user", content: "next prompt" },
];

function json(response, status, payload) {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  response.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": String(body.length),
  });
  response.end(body);
}

async function bodyJson(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? JSON.parse(raw) : undefined;
}

async function mockServer(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return { server, port: server.address().port };
}

async function closeServer(server) {
  await new Promise((resolve) => server.close(resolve));
}

function startNode(script, env, args = []) {
  const child = spawn(process.execPath, [path.join(root, "src", script), ...args], {
    cwd: root,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  child.output = () => stdout;
  child.errors = () => stderr;
  return child;
}

async function waitForHttp(url, headers, child) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`${child.spawnfile} exited before readiness:\n${child.errors()}`);
    }
    try {
      const response = await fetch(url, {
        headers,
        signal: AbortSignal.timeout(1000),
      });
      await response.arrayBuffer();
      if (response.ok) return;
    } catch {
      // Keep waiting until the child binds and answers.
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(`${url} never became ready:\n${child.errors()}`);
}

async function stopChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  await new Promise((resolve) => child.once("exit", resolve));
}

function hasHeader(headers, name) {
  const wanted = name.toLowerCase();
  return Object.keys(headers || {}).some((key) => key.toLowerCase() === wanted);
}

function responseEnvelope() {
  return {
    id: "resp_session_fixture",
    object: "response",
    status: "completed",
    output: [
      {
        type: "message",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: "ok", annotations: [] }],
      },
    ],
    usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 },
  };
}

test("Command Code session IDs are provider-scoped, stable, and sanitized", () => {
  assert.equal(isCommandCodeProvider({ ownedBy: "commandcode" }), true);
  assert.equal(isCommandCodeProvider({ id: "commandcode-messages" }), true);
  assert.equal(isCommandCodeProvider({ id: "commandcode-kimi" }), true);
  assert.equal(isCommandCodeProvider({ id: "grok-oauth", ownedBy: "xai" }), false);
  assert.equal(isCommandCodeProvider(null), false);

  const first = resolveCommandCodeSessionId({
    headers: { "session-id": THREAD_A },
    body: { input: OPENING },
  });
  const sameThread = resolveCommandCodeSessionId({
    headers: { session_id: THREAD_A.toUpperCase() },
    body: { input: EXPANDED },
  });
  assert.match(first, UUID_RE);
  assert.equal(first, sameThread, "thread identity survives a history change");
  assert.notEqual(first, THREAD_A, "the raw Codex identifier is not forwarded");

  const otherThread = resolveCommandCodeSessionId({
    headers: { "thread-id": THREAD_B },
    body: { input: OPENING },
  });
  assert.match(otherThread, UUID_RE);
  assert.notEqual(first, otherThread, "identical prompts in different threads stay separate");

  const explicit = resolveCommandCodeSessionId({
    headers: { [COMMANDCODE_SESSION_HEADER]: "router-session-1" },
    body: { input: OPENING },
  });
  assert.equal(explicit, "router-session-1");
  const invalid = resolveCommandCodeSessionId({
    headers: { [COMMANDCODE_SESSION_HEADER]: "bad\nvalue" },
    body: { input: OPENING },
  });
  assert.match(invalid, UUID_RE);
  assert.notEqual(invalid, "bad\nvalue");
  for (const controlValue of ["\tunsafe", "unsafe\r", "unsafe\u0000id"]) {
    const rejected = resolveCommandCodeSessionId({
      headers: { [COMMANDCODE_SESSION_HEADER]: controlValue },
      body: { messages: CHAT_BASE },
    });
    assert.match(rejected, UUID_RE, `control characters reject ${JSON.stringify(controlValue)}`);
    assert.notEqual(rejected, controlValue.trim());
  }
  assert.equal(
    resolveCommandCodeSessionId({
      headers: { [COMMANDCODE_SESSION_HEADER]: " router-session-spaces " },
    }),
    "router-session-spaces",
    "ordinary surrounding spaces retain the existing trim behavior",
  );

  const opaqueThread = resolveCommandCodeSessionId({
    headers: { "x-codex-thread-id": "ThreadA" },
    body: { messages: CHAT_BASE },
  });
  assert.equal(
    opaqueThread,
    resolveCommandCodeSessionId({ headers: { "x-thread-id": "ThreadA" } }),
    "recognized thread aliases produce the same stable identity",
  );
  assert.notEqual(
    opaqueThread,
    resolveCommandCodeSessionId({ headers: { "x-thread-id": "threada" } }),
    "opaque thread identity remains case-sensitive",
  );

  const bodyAnchor = resolveCommandCodeSessionId({
    body: { messages: CHAT_BASE },
  });
  const bodyAnchorExpanded = resolveCommandCodeSessionId({
    body: { messages: CHAT_EXPANDED },
  });
  assert.match(bodyAnchor, UUID_RE);
  assert.equal(bodyAnchor, bodyAnchorExpanded);
  assert.notEqual(
    bodyAnchor,
    resolveCommandCodeSessionId({
      body: {
        messages: [
          CHAT_BASE[0],
          { role: "user", content: "different opening prompt" },
        ],
      },
    }),
  );

  const discovery = resolveCommandCodeSessionId({
    fallback: COMMANDCODE_SESSION_FALLBACKS.discovery,
  });
  assert.match(discovery, UUID_RE);
  assert.equal(discovery, resolveCommandCodeSessionId({
    fallback: COMMANDCODE_SESSION_FALLBACKS.discovery,
  }));
  const empty = resolveCommandCodeSessionId({ body: { messages: [] } });
  assert.match(empty, UUID_RE);
});

test("Command Code header injection wins, strips raw aliases, and is provider-scoped", () => {
  const provider = { id: "commandcode-messages", ownedBy: "commandcode" };
  const headers = {
    "Session-Id": THREAD_A,
    "commandcode-session-id": "stale",
    "x-session-id": "raw-alias",
    "x-thread-id": "opaque-thread",
    "x-codex-thread-id": "another-raw-alias",
  };
  assert.equal(
    applyCommandCodeSessionHeaders(headers, {
      provider,
      requestHeaders: { [COMMANDCODE_SESSION_HEADER]: "router-session-2" },
      body: { messages: CHAT_BASE },
    }),
    true,
  );
  assert.deepEqual(headers, { [COMMANDCODE_SESSION_HEADER]: "router-session-2" });

  const unrelated = { "session-id": "keep-me" };
  assert.equal(
    applyCommandCodeSessionHeaders(unrelated, {
      provider: { id: "openrouter", ownedBy: "openrouter" },
      requestHeaders: { "session-id": THREAD_A },
      body: { messages: CHAT_BASE },
    }),
    false,
  );
  assert.deepEqual(unrelated, { "session-id": "keep-me" });
});

test("router sends a stable Command Code session across turns and compaction", async () => {
  const requests = [];
  const gateway = await mockServer(async (request, response) => {
    if (request.method === "GET" && request.url === "/health") {
      json(response, 200, { ok: true, credential_present: true });
      return;
    }
    const body = await bodyJson(request);
    requests.push({ headers: request.headers, body });
    json(response, 200, responseEnvelope());
  });
  const stateDir = mkdtempSync(path.join(os.tmpdir(), "commandcode-session-router-"));
  const routerPort = await openPort();
  const gatewayBase = `http://127.0.0.1:${gateway.port}`;
  const router = startNode("router.mjs", {
    CODEX_HOME: path.join(stateDir, "codex-home"),
    MODEL_ROUTER_STATE_DIR: stateDir,
    MODEL_ROUTER_USER_MODELS: path.join(stateDir, "user-models.json"),
    CODEX_ROUTER_CALLER_KEY: CALLER_KEY,
    CODEX_ROUTER_INTERNAL_KEY: INTERNAL_KEY,
    KIMI_INTERNAL_KEY: INTERNAL_KEY,
    CODEX_ROUTER_SHOW_ALL_MODELS: "1",
    CODEX_ROUTER_NO_DISCOVERY: "1",
    CODEX_ROUTER_QUIET: "1",
    CODEX_ROUTER_PORT: String(routerPort),
    CODEX_ROUTER_GATEWAY_BASE_URL: `${gatewayBase}/v1`,
    CODEX_ROUTER_API_BASE_URL: `${gatewayBase}/v1`,
    CODEX_ROUTER_GATEWAY_HEALTH_URL: `${gatewayBase}/health`,
    CODEX_ROUTER_API_HEALTH_URL: `${gatewayBase}/health`,
    CODEX_ROUTER_GROK_OAUTH_HEALTH_URL: `${gatewayBase}/health`,
  });
  const base = callerBaseUrl(routerPort, CALLER_KEY);
  async function send(model, headers, input, suffix = "/responses") {
    const response = await fetch(`${base}${suffix}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify({ model, input, stream: false }),
      signal: AbortSignal.timeout(10_000),
    });
    const text = await response.text();
    assert.equal(response.status, 200, text);
  }
  try {
    await waitForHttp(`${base}/models`, {}, router);
    await send("commandcode/deepseek-v4.1-flash", { "session-id": THREAD_A }, OPENING);
    await send("commandcode/deepseek-v4.1-flash", { session_id: THREAD_A }, EXPANDED);
    await send("commandcode/deepseek-v4.1-flash", { "session-id": THREAD_B }, OPENING);
    await send(
      "commandcode-messages/claude-opus-4.8",
      { "x-codex-turn-metadata": JSON.stringify({ threadId: THREAD_A }) },
      OPENING,
    );
    await send("commandcode/deepseek-v4.1-flash", { "thread-id": THREAD_A }, EXPANDED, "/responses/compact");
    await send("ainetcafe/kimi-k3", { "session-id": THREAD_A }, OPENING);

    assert.equal(requests.length, 6, "no extra upstream attempts");
    const sessionIds = requests.slice(0, 5).map(
      (request) => request.body.extra_headers?.[COMMANDCODE_SESSION_HEADER],
    );
    for (const id of sessionIds) assert.match(id, UUID_RE);
    assert.equal(sessionIds[0], sessionIds[1]);
    assert.equal(sessionIds[0], sessionIds[3]);
    assert.equal(sessionIds[0], sessionIds[4]);
    assert.notEqual(sessionIds[0], sessionIds[2]);
    assert.notEqual(sessionIds[0], THREAD_A);
    assert.notEqual(sessionIds[2], THREAD_B);

    for (const request of requests.slice(0, 5)) {
      for (const header of [
        "session-id",
        "session_id",
        "thread-id",
        "x-codex-turn-metadata",
        COMMANDCODE_SESSION_HEADER,
      ]) {
        assert.equal(hasHeader(request.headers, header), false, header);
      }
    }
    const control = requests[5].body;
    assert.equal(
      Object.keys(control.extra_headers || {}).some(
        (name) => name.toLowerCase() === COMMANDCODE_SESSION_HEADER.toLowerCase(),
      ),
      false,
    );
  } finally {
    await stopChild(router);
    await closeServer(gateway.server);
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("Command Code Provider API and Go-plan fallback keep the same session ID", async () => {
  const TURN = [
    { type: "start" },
    { type: "text-start", id: "t" },
    { type: "text-delta", id: "t", text: "OK" },
    { type: "text-end", id: "t" },
    { type: "finish-step", finishReason: "stop", usage: { inputTokens: 5, outputTokens: 1, totalTokens: 6 } },
  ];
  const providerCalls = [];
  const generateCalls = [];
  const upstream = await mockServer(async (request, response) => {
    const body = await bodyJson(request);
    if (request.url === "/provider/v1/chat/completions") {
      providerCalls.push({ headers: request.headers, body });
      json(response, 403, {
        error: {
          message:
            "Your Go plan doesn't include API access. Upgrade to Provider or higher at https://commandcode.ai/billing to use these endpoints.",
          type: "permission_error",
          code: "upgrade_required",
        },
      });
      return;
    }
    if (request.url === "/alpha/generate") {
      generateCalls.push({ headers: request.headers, body });
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      for (const event of TURN) response.write(`${JSON.stringify(event)}\n`);
      response.end();
      return;
    }
    json(response, 404, { error: { message: "unexpected route" } });
  });
  const stateDir = mkdtempSync(path.join(os.tmpdir(), "commandcode-session-forwarder-"));
  const cliHome = mkdtempSync(path.join(os.tmpdir(), "commandcode-session-cli-"));
  const forwarderPort = await openPort();
  const forwarder = startNode("api-forwarder.mjs", {
    CODEX_HOME: path.join(stateDir, "codex-home"),
    MODEL_ROUTER_TARGET: "codex",
    MODEL_ROUTER_INTERNAL_KEY: INTERNAL_KEY,
    MODEL_ROUTER_API_PORT: String(forwarderPort),
    MODEL_ROUTER_STATE_DIR: stateDir,
    MODEL_ROUTER_QUIET: "1",
    COMMANDCODE_BASE_URL: `http://127.0.0.1:${upstream.port}/provider/v1`,
    COMMAND_CODE_API_KEY: "user_test_key",
    COMMANDCODE_CLI_HOME: cliHome,
  });
  const base = `http://127.0.0.1:${forwarderPort}`;
  const serviceHeaders = {
    Authorization: `Bearer ${INTERNAL_KEY}`,
    "Content-Type": "application/json",
  };
  const planPath = path.join(stateDir, "commandcode-plan.json");
  async function clearEntitlementMemory() {
    if (existsSync(planPath)) rmSync(planPath);
  }
  async function turn(headers, messages) {
    await clearEntitlementMemory();
    const response = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { ...serviceHeaders, ...headers },
      body: JSON.stringify({
        model: "commandcode-deepseek-v4-flash",
        stream: false,
        messages,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    const text = await response.text();
    assert.equal(response.status, 200, text);
  }
  try {
    await waitForHttp(`${base}/health`, serviceHeaders, forwarder);

    await turn(
      { [COMMANDCODE_SESSION_HEADER]: "router-session-1", "session-id": THREAD_A },
      CHAT_BASE,
    );
    assert.equal(providerCalls.length, 1);
    assert.equal(providerCalls[0].headers["commandcode-session-id"], "router-session-1");
    assert.equal(generateCalls.length, 1);
    assert.equal(generateCalls[0].headers["x-session-id"], "router-session-1");
    assert.equal(hasHeader(providerCalls[0].headers, "session-id"), false);
    assert.equal(hasHeader(providerCalls[0].headers, "thread-id"), false);
    assert.equal(hasHeader(generateCalls[0].headers, COMMANDCODE_SESSION_HEADER), false);

    await turn({ "session-id": THREAD_A }, CHAT_BASE);
    const fromThread = providerCalls[1].headers["commandcode-session-id"];
    assert.match(fromThread, UUID_RE);
    assert.notEqual(fromThread, THREAD_A);
    assert.equal(generateCalls[1].headers["x-session-id"], fromThread);

    await turn({ "thread-id": THREAD_A }, CHAT_EXPANDED);
    assert.equal(providerCalls[2].headers["commandcode-session-id"], fromThread);
    assert.equal(generateCalls[2].headers["x-session-id"], fromThread);

    await turn({ "session-id": THREAD_B }, CHAT_BASE);
    const fromOtherThread = providerCalls[3].headers["commandcode-session-id"];
    assert.match(fromOtherThread, UUID_RE);
    assert.notEqual(fromOtherThread, fromThread);
    assert.equal(generateCalls[3].headers["x-session-id"], fromOtherThread);

    await turn({}, CHAT_BASE);
    const fromBody = providerCalls[4].headers["commandcode-session-id"];
    assert.match(fromBody, UUID_RE);
    assert.equal(generateCalls[4].headers["x-session-id"], fromBody);

    await turn({}, CHAT_EXPANDED);
    assert.equal(providerCalls[5].headers["commandcode-session-id"], fromBody);
    assert.equal(generateCalls[5].headers["x-session-id"], fromBody);
  } finally {
    await stopChild(forwarder);
    await closeServer(upstream.server);
    rmSync(stateDir, { recursive: true, force: true });
    rmSync(cliHome, { recursive: true, force: true });
  }
});

test("Command Code model discovery sends the required session header", async () => {
  const seen = [];
  const upstream = await mockServer(async (request, response) => {
    seen.push({ url: request.url, headers: request.headers });
    await bodyJson(request);
    json(response, 200, {
      object: "list",
      data: [{ id: "deepseek/deepseek-v4-flash" }],
    });
  });
  const stateDir = mkdtempSync(path.join(os.tmpdir(), "commandcode-session-discovery-"));
  const registryPath = path.join(stateDir, "registry.json");
  writeFileSync(registryPath, JSON.stringify({
    version: 1,
    providers: [{
      id: "commandcode",
      displayName: "Command Code",
      kind: "openai-compatible",
      ownedBy: "commandcode",
      keyless: true,
      baseUrl: `http://127.0.0.1:${upstream.port}/provider/v1`,
    }],
    models: [],
  }));
  try {
    const child = startNode(
      "model-discovery.mjs",
      {
        CODEX_HOME: path.join(stateDir, "codex-home"),
        MODEL_ROUTER_STATE_DIR: stateDir,
        CODEX_ROUTER_STATE_DIR: stateDir,
        MODEL_ROUTER_USER_MODELS: path.join(stateDir, "user-models.json"),
        MODEL_ROUTER_REGISTRY: registryPath,
        CODEX_ROUTER_SHOW_ALL_MODELS: "1",
      },
      ["commandcode", "--refresh", "--json"],
    );
    const exit = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error("model discovery timed out"));
      }, 20_000);
      child.once("error", reject);
      child.once("exit", (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal });
      });
    });
    assert.equal(exit.code, 0, `${child.output()}\n${child.errors()}`);
    const call = seen.find((item) => item.url === "/provider/v1/models");
    assert.ok(call, `model discovery did not reach Command Code: ${JSON.stringify(seen)}`);
    assert.match(call.headers["commandcode-session-id"], UUID_RE);
  } finally {
    await closeServer(upstream.server);
    rmSync(stateDir, { recursive: true, force: true });
  }
});
