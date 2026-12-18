import { createHash, randomUUID } from "node:crypto";

import { threadIdFromHeaders } from "./codex-session-names.mjs";

// Command Code routes its cache and session accounting by this header on the
// Provider API. The CLI's own /alpha/generate route still uses x-session-id,
// so the same resolved value is carried to both surfaces.
export const COMMANDCODE_SESSION_HEADER = "CommandCode-Session-Id";

export const COMMANDCODE_SESSION_FALLBACKS = Object.freeze({
  discovery: "codex-router-commandcode-discovery",
});

const COMMANDCODE_SESSION_HEADER_LOWER = COMMANDCODE_SESSION_HEADER.toLowerCase();
const MAX_SESSION_ID_LENGTH = 256;
const SAFE_SESSION_ID = /^[\x21-\x7e]+$/;
const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const COMMANDCODE_PROVIDER_IDS = new Set([
  "commandcode",
  "commandcode-messages",
  "commandcode-kimi",
]);

// These are Codex/OpenAI conversation identifiers. Command Code receives the
// provider-scoped value below instead, never the caller's raw metadata.
const RAW_SESSION_HEADERS = new Set([
  "session-id",
  "session_id",
  "thread-id",
  "x-thread-id",
  "x-codex-thread-id",
  "x-codex-parent-thread-id",
  "x-codex-turn-metadata",
  "x-session-id",
]);

export function isCommandCodeProvider(provider) {
  return Boolean(provider) && (
    provider.ownedBy === "commandcode" ||
    COMMANDCODE_PROVIDER_IDS.has(provider.id)
  );
}

function headerValue(headers, wanted) {
  const name = wanted.toLowerCase();
  for (const [key, value] of Object.entries(headers || {})) {
    if (key.toLowerCase() !== name) continue;
    return Array.isArray(value) ? value[0] : value;
  }
  return undefined;
}

function safeSessionId(value) {
  if (typeof value !== "string") return undefined;
  if (/[\x00-\x1f\x7f]/.test(value)) return undefined;
  const text = value.trim();
  if (
    !text ||
    text.length > MAX_SESSION_ID_LENGTH ||
    !SAFE_SESSION_ID.test(text)
  ) return undefined;
  return text;
}

function parseBody(body) {
  if (body == null) return undefined;
  if (Buffer.isBuffer(body) || body instanceof Uint8Array) {
    try {
      return JSON.parse(Buffer.from(body).toString("utf8"));
    } catch {
      return undefined;
    }
  }
  if (typeof body === "string") {
    try {
      return JSON.parse(body);
    } catch {
      return undefined;
    }
  }
  if (typeof body === "object") return body;
  return undefined;
}

function conversationItems(payload) {
  if (!payload || typeof payload !== "object") return [];
  if (Array.isArray(payload.messages)) return payload.messages;
  if (Array.isArray(payload.input)) return payload.input;
  return [];
}

function itemAnchor(item) {
  if (typeof item === "string") return `text:${item}`;
  if (!item || typeof item !== "object") return `value:${JSON.stringify(item)}`;
  const role = item.role || item.type || "item";
  const content =
    typeof item.content === "string" ? item.content : JSON.stringify(item.content ?? item);
  return `${role}:${content}`;
}

// Codex appends to the opening turns rather than rewriting them, so the first
// two conversation items are a deterministic fallback when a client supplies
// no thread identifier. The header-derived ID is preferred because it remains
// stable through compaction, truncation, or other history rewrites.
function conversationAnchor(body) {
  const anchor = [];
  for (const item of conversationItems(parseBody(body))) {
    anchor.push(itemAnchor(item));
    if (anchor.length === 2) break;
  }
  return anchor.length ? anchor.join("\n") : undefined;
}

function stableSessionId(seed) {
  const bytes = Buffer.from(
    createHash("sha256")
      .update("codex-router/commandcode/session/v1\0")
      .update(seed)
      .digest()
      .subarray(0, 16),
  );
  // Shape the digest as an RFC 4122 UUID. Command Code's own CLI generates
  // UUIDs, so this stays within the format its endpoint already accepts.
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20, 32),
  ].join("-");
}

function namedSessionSeed(headers) {
  for (const name of ["x-codex-thread-id", "x-thread-id"]) {
    const value = safeSessionId(headerValue(headers, name));
    if (value) return CANONICAL_UUID.test(value) ? value.toLowerCase() : value;
  }
  const threadId = threadIdFromHeaders(headers);
  if (threadId) return threadId.toLowerCase();
  for (const name of ["thread-id", "session-id", "session_id"]) {
    const value = safeSessionId(headerValue(headers, name));
    if (value) return CANONICAL_UUID.test(value) ? value.toLowerCase() : value;
  }
  return undefined;
}

/**
 * Resolve one stable provider-scoped session ID for a Command Code request.
 *
 * A caller or preceding router layer that already supplied a valid
 * CommandCode-Session-Id wins. Otherwise the Codex thread identifier is
 * hashed so the raw conversation identity never leaves the router. Requests
 * without a thread identifier fall back to the opening conversation turns,
 * then a caller-provided fallback seed, then a one-shot UUID.
 */
export function resolveCommandCodeSessionId({
  headers = {},
  body,
  sessionId,
  fallback,
} = {}) {
  const supplied =
    safeSessionId(sessionId) ||
    safeSessionId(headerValue(headers, COMMANDCODE_SESSION_HEADER));
  if (supplied) return supplied;

  const threadSeed = namedSessionSeed(headers);
  if (threadSeed) return stableSessionId(`thread:${threadSeed}`);

  const anchor = conversationAnchor(body);
  if (anchor) return stableSessionId(`conversation:${anchor}`);

  const fallbackSeed = typeof fallback === "string" ? fallback.trim() : "";
  if (fallbackSeed) return stableSessionId(`fallback:${fallbackSeed}`);

  return randomUUID();
}

export function applyCommandCodeSessionHeaders(
  target,
  { provider, requestHeaders, body, sessionId, fallback } = {},
) {
  if (!isCommandCodeProvider(provider)) return false;
  const value = resolveCommandCodeSessionId({
    headers: requestHeaders,
    body,
    sessionId,
    fallback,
  });
  for (const name of Object.keys(target)) {
    const lower = name.toLowerCase();
    if (lower === COMMANDCODE_SESSION_HEADER_LOWER || RAW_SESSION_HEADERS.has(lower)) {
      delete target[name];
    }
  }
  target[COMMANDCODE_SESSION_HEADER] = value;
  return true;
}
