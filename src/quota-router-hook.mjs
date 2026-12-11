import { readFileSync } from "node:fs";
import path from "node:path";

import { threadIdFromHeaders } from "./codex-session-names.mjs";
import { STATE_DIR } from "./paths.mjs";

// Public per-dispatch decision hook.
//
// An operator points the router at a quota controller that owns route
// selection. Before every managed outbound inference request the router asks
// that controller for one decision and carries the decision identity on the
// outbound request. The router never selects a route, never keeps a decision
// of its own and never dispatches a managed request without a decision.
//
// The configuration file is the public API of this hook. It is versioned, it
// is documented in docs/QUOTA-ROUTER-HOOK.md, and an unknown version is
// refused instead of guessed.

export const QUOTA_ROUTER_HOOK_VERSION = 1;

export const QUOTA_ROUTER_HOOK_PATH = path.join(STATE_DIR, "quota-router-hook.json");

// The decision identity travels in two headers. The names are part of the
// contract with the downstream gateway, so they are constants and not
// per-installation settings.
export const DECISION_HEADER = "x-quota-decision-id";
// The router refuses to forward outbound headers whose names look like a
// credential, and "session" is one of those words. The conversation id is the
// session identity of the request, so the identity travels under the name the
// router accepts.
export const SESSION_HEADER = "x-quota-conversation-id";

const DEFAULT_TOKEN_ENV = "QUOTA_ROUTER_TOKEN";
const DEFAULT_TIMEOUT_MS = 5000;
const MAX_TIMEOUT_MS = 60000;

export class QuotaRouterHookError extends Error {
  constructor(message, { status = 503, code = "quota_router_hook_failed" } = {}) {
    super(message);
    this.name = "QuotaRouterHookError";
    this.status = status;
    this.code = code;
  }
}

function fail(message, options) {
  throw new QuotaRouterHookError(message, options);
}

function stringList(value, field) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string" || !entry.trim())) {
    fail("quota-router hook config field " + field + " must be a list of non-empty strings", {
      status: 500,
      code: "quota_router_hook_config_invalid",
    });
  }
  return value.map((entry) => entry.trim());
}

function validateConfig(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    fail("quota-router hook config must be a JSON object", {
      status: 500,
      code: "quota_router_hook_config_invalid",
    });
  }
  if (raw.version !== QUOTA_ROUTER_HOOK_VERSION) {
    fail("quota-router hook config version " + JSON.stringify(raw.version) + " is not supported", {
      status: 500,
      code: "quota_router_hook_config_invalid",
    });
  }
  const controllerUrl = typeof raw.controllerUrl === "string" ? raw.controllerUrl.trim() : "";
  if (!/^https?:\/\//.test(controllerUrl)) {
    fail("quota-router hook config field controllerUrl must be an http(s) URL", {
      status: 500,
      code: "quota_router_hook_config_invalid",
    });
  }
  const alias = typeof raw.alias === "string" ? raw.alias.trim() : "";
  if (!alias) {
    fail("quota-router hook config field alias must name the managed routing alias", {
      status: 500,
      code: "quota_router_hook_config_invalid",
    });
  }
  const managedProviders = stringList(raw.managedProviders, "managedProviders");
  if (!managedProviders.length) {
    fail("quota-router hook config field managedProviders must name at least one provider", {
      status: 500,
      code: "quota_router_hook_config_invalid",
    });
  }
  const timeoutMs = raw.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : raw.timeoutMs;
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) {
    fail("quota-router hook config field timeoutMs must be an integer between 1 and " + MAX_TIMEOUT_MS, {
      status: 500,
      code: "quota_router_hook_config_invalid",
    });
  }
  const tokenEnv =
    typeof raw.tokenEnv === "string" && raw.tokenEnv.trim() ? raw.tokenEnv.trim() : DEFAULT_TOKEN_ENV;
  return {
    version: QUOTA_ROUTER_HOOK_VERSION,
    controllerUrl: controllerUrl.replace(/\/+$/, ""),
    alias,
    managedProviders,
    unmanagedProviders: stringList(raw.unmanagedProviders, "unmanagedProviders"),
    tokenEnv,
    timeoutMs,
  };
}

// readQuotaRouterHookConfig returns the validated hook configuration, or null
// when the operator did not configure the hook at all. A configured but broken
// file is an error: the router must not fall back to an ordinary dispatch for
// a provider whose route the controller owns.
export function readQuotaRouterHookConfig({ configPath = QUOTA_ROUTER_HOOK_PATH } = {}) {
  let raw;
  try {
    raw = JSON.parse(readFileSync(configPath, "utf8"));
  } catch (error) {
    if (error && error.code === "ENOENT") return null;
    fail("quota-router hook config " + configPath + " is not readable JSON", {
      status: 500,
      code: "quota_router_hook_config_invalid",
    });
  }
  return validateConfig(raw);
}

// sessionId reads the identity of the request itself. There is no configured
// fallback: a static session id would collapse every request into one
// controller session and break session-scoped routing.
export function quotaRouterSessionId(headers = {}, payload = {}) {
  const threadId = threadIdFromHeaders(headers);
  if (threadId) return threadId;
  for (const name of ["x-codex-session-id", "x-codex-thread-id", "session-id", "session_id", "thread-id", "thread_id"]) {
    const value = headers[name];
    const text = Array.isArray(value) ? value[0] : value;
    if (typeof text === "string" && text.trim()) return text.trim();
  }
  const metadata = payload ? payload.client_metadata : undefined;
  const fromBody = metadata ? metadata.session_id || metadata.sessionId : undefined;
  return typeof fromBody === "string" && fromBody.trim() ? fromBody.trim() : "";
}

// quotaRouterCapabilities declares what the outbound request needs from the
// selected route. Only request facts are declared: no prompt, transcript,
// tool argument or provider output ever reaches the controller.
export function quotaRouterCapabilities(payload = {}) {
  const format = (payload.text && payload.text.format && payload.text.format.type) || (payload.response_format && payload.response_format.type) || "";
  return {
    streaming: payload.stream === true,
    tool_calling: Array.isArray(payload.tools) && payload.tools.length > 0,
    structured_output: format === "json_schema" || format === "json_object",
  };
}

async function controllerJson(fetchImpl, url, init, timeoutMs, signal) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  // The caller cancels the whole request; the decision call follows it so a
  // cancelled turn never waits for a controller answer.
  const onAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  try {
    const response = await fetchImpl(url, { ...init, signal: controller.signal, redirect: "manual" });
    const body = await response.json().catch(() => ({}));
    return { ok: response.ok, status: response.status, body };
  } catch (error) {
    fail("quota-router hook could not reach the controller: " + (error && error.message ? error.message : error), {
      code: "quota_router_hook_unreachable",
    });
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", onAbort);
  }
}

// acquireQuotaRouterDecision asks the controller for exactly one decision for
// one outbound request and returns the decision identity to carry on it. It
// returns null when the hook is not configured or the provider is explicitly
// unmanaged. Every other outcome is an error, and the caller must refuse the
// dispatch instead of calling the upstream.
export async function acquireQuotaRouterDecision({
  provider,
  headers = {},
  payload = {},
  signal,
  fetchImpl = fetch,
  config = readQuotaRouterHookConfig(),
} = {}) {
  if (!config) return null;
  const providerId = typeof (provider && provider.id) === "string" ? provider.id.trim() : "";
  if (!providerId) {
    fail("quota-router hook could not determine the outbound provider id", {
      code: "quota_router_hook_provider_unknown",
    });
  }
  if (!config.managedProviders.includes(providerId)) {
    if (config.unmanagedProviders.includes(providerId)) return null;
    fail("generic provider " + providerId + " is neither managed nor explicitly unmanaged for the quota-router hook", {
      code: "quota_router_hook_provider_unclassified",
    });
  }
  const token = process.env[config.tokenEnv];
  if (!token) {
    fail("quota-router hook is missing the controller token in " + config.tokenEnv, {
      code: "quota_router_hook_token_missing",
    });
  }
  const sessionId = quotaRouterSessionId(headers, payload);
  if (!sessionId) {
    fail("quota-router hook could not determine the session of the outbound request", {
      status: 400,
      code: "quota_router_hook_session_unknown",
    });
  }
  const authorization = { authorization: "Bearer " + token };
  const selected = await controllerJson(
    fetchImpl,
    config.controllerUrl + "/v1/routing/select",
    {
      method: "POST",
      headers: { "content-type": "application/json", ...authorization },
      body: JSON.stringify({
        version: 1,
        session_id: sessionId,
        capabilities: quotaRouterCapabilities(payload),
        override: { model_alias: config.alias },
      }),
    },
    config.timeoutMs,
    signal,
  );
  const decision = selected.body && selected.body.decision ? selected.body.decision : selected.body;
  const decisionId = decision && typeof decision.decision_id === "string" ? decision.decision_id.trim() : "";
  if (!selected.ok || !decisionId) {
    fail("quota-router controller refused the route decision with status " + selected.status, {
      code: "quota_router_hook_decision_missing",
    });
  }
  if (decision.session_id && decision.session_id !== sessionId) {
    fail("quota-router controller answered the route decision for another session", {
      code: "quota_router_hook_decision_mismatched",
    });
  }
  const lookup = await controllerJson(
    fetchImpl,
    config.controllerUrl +
      "/v1/alias/decisions/" +
      encodeURIComponent(decisionId) +
      "?session_id=" +
      encodeURIComponent(sessionId),
    { method: "GET", headers: authorization },
    config.timeoutMs,
    signal,
  );
  const document = lookup.body;
  if (!lookup.ok) {
    fail("quota-router controller could not confirm the route decision with status " + lookup.status, {
      code: "quota_router_hook_decision_missing",
    });
  }
  if (document.decision_id && document.decision_id !== decisionId) {
    fail("quota-router controller answered the route decision document for another decision", {
      code: "quota_router_hook_decision_mismatched",
    });
  }
  if (document.session_id && document.session_id !== sessionId) {
    fail("quota-router controller answered the route decision document for another session", {
      code: "quota_router_hook_decision_mismatched",
    });
  }
  const deployment = typeof document.chosen_deployment === "string" ? document.chosen_deployment.trim() : "";
  if (!deployment || deployment === "__no_route__") {
    fail("quota-router controller did not choose a deployment for the route decision", {
      code: "quota_router_hook_no_deployment",
    });
  }
  const maxAgeSeconds = Number(document.max_age_seconds);
  const observedAt = Date.parse(document.observed_at);
  if (!Number.isFinite(maxAgeSeconds) || maxAgeSeconds <= 0 || !Number.isFinite(observedAt)) {
    fail("quota-router controller did not date the route decision", {
      code: "quota_router_hook_decision_stale",
    });
  }
  if (Date.now() - observedAt > maxAgeSeconds * 1000) {
    fail("quota-router controller answered with an expired route decision", {
      code: "quota_router_hook_decision_stale",
    });
  }
  return {
    decisionId,
    sessionId,
    deployment,
    headers: {
      [DECISION_HEADER]: decisionId,
      [SESSION_HEADER]: sessionId,
    },
    // A gateway that enforces the decision reads its identity from the
    // request metadata, so the identity travels there as well.
    metadata: {
      decision_id: decisionId,
      session_id: sessionId,
    },
  };
}

// applyQuotaRouterMetadata carries the decision identity in the body of the
// outbound request, where a gateway that enforces the decision reads it. The
// headers name the decision for transports that keep it there; the metadata
// names it for the request body itself. A body that is not a JSON object is
// returned unchanged: the router never rewrites a body it cannot read.
export function applyQuotaRouterMetadata(body, metadata) {
  const buffer = Buffer.isBuffer(body);
  const raw = buffer ? body.toString("utf8") : typeof body === "string" ? body : "";
  if (!raw.trim()) return body;
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    return body;
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return body;
  const existing = payload.metadata && typeof payload.metadata === "object" && !Array.isArray(payload.metadata)
    ? payload.metadata
    : {};
  payload.metadata = { ...existing, ...metadata };
  const text = JSON.stringify(payload);
  return buffer ? Buffer.from(text, "utf8") : text;
}
