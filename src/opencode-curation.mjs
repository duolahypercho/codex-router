import { OPENCODE_GEMINI_ARGON_MODEL, OPENCODE_GEMINI_MODEL, OPENCODE_GEMINI_MODELS } from "./opencode-gemini.mjs";

// OpenCode's anonymous catalog exposes documented free models on Chat
// Completions and one on Responses. Keep this mapping deliberately separate
// from paid Zen and the Go subscription family: those providers have different
// catalogs and billing semantics.
//
// Zen's live /models response publishes ids, `object`, `created`, and
// `owned_by` -- no context limit and no effort control for any model. Without
// documented metadata every free id falls back to the generic 131,072 window
// and a single `high` effort, which compacts every tool-bearing turn on a
// million-token route (#266) and hides an effort ladder the model really has
// (#352).
//
// Everything below comes from OpenCode's own published model metadata (the
// `opencode` provider in https://models.dev/api.json, whose record points at
// https://opencode.ai/zen/v1 and https://opencode.ai/docs/zen). That dataset
// keys `limit` and `reasoning_options` per *free id*, not per model, and
// demonstrably records a smaller window when the free route is capped below
// the paid one -- `deepseek-v4-flash` publishes 1,000,000 while
// `deepseek-v4-flash-free` publishes 200,000, and `minimax-m3` publishes
// 512,000 against `minimax-m3-free`'s 200,000. So a free id's figure describes
// the free route's own served cap.
//
// A documented window is stored only when curation's 0.85 auto-compact ratio
// still leaves at least the id's published `limit.output` in reserve, so
// compaction fires before a completion can overrun the window the entry just
// declared. Where it does not, the id keeps the conservative default and says
// so in its own description rather than declaring a window a full-length
// answer can walk off the end of. Three live free ids are therefore absent
// from this table entirely, because neither their window nor an effort ladder
// survives that test: `mimo-v2.5-free` and `mimo-v2.6-flash-free` (each a
// 200,000 window against a 32,000 output limit, so 0.85 leaves 30,000) and
// `nemotron-3.5-lightning-free` (262,144 window and a 262,144 output limit,
// which no ratio can reserve room for). All three publish an
// empty `reasoning_options`. They keep the stock "conservative default
// metadata" description, which is this repository's existing way of saying
// every value in the entry is a default rather than a documented capability.
//
// Evidence is restated in `descriptions` because that is where this
// repository records metadata that is not a conservative default (see
// config/zai/coding/glm-5.3.json). A future figure in Zen's own /models
// response is still preferred by curate-models, because that one describes the
// served route first-hand.

// OpenCode's free chat path answers FreeTierError unless the request carries
// the public CLI client fingerprint. free/auto and the anonymous opencode-free
// provider send that fingerprint on /inference/v1 (see
// src/opencode-free-lane.mjs), so the free ids below are reachable without a
// login or API key. OPENCODE_FREE_CLIENT_GATED is kept as the historical list
// of ids that needed the fingerprint; it no longer blocks curation or the
// free/auto pool.
//
// Separately, `hy3-free` and `laguna-s-2.1-free` have been withdrawn from
// Zen's /models response, which now answers `ModelError: Model hy3-free is not
// supported`. They stay listed and documented here: discovery reads the live
// catalog, so it cannot offer a withdrawn id whatever this file says, while an
// operator who curated either one before the withdrawal still has the entry
// and `normalizeCurationModels` reads these records to keep its window and
// ladder right.

const UNDOCUMENTED_EFFORTS =
  "OpenCode documents no effort control for this free id -- its `reasoning_options` in " +
  "that record is empty -- so the stored single `high` level is this repository's " +
  "conservative default, not an advertised capability.";

// The Go subscription's free ids are a different animal from Zen's. They
// answer on the same endpoint and the same credential as the paid Go models,
// they cost nothing against the plan's usage meter, and they are listed in
// the Go catalog itself -- so unlike the Zen free tier below they are not
// gated to OpenCode's own client and do not need a separate provider.
//
// Every id here was probed on 2026-10-20 against
// https://opencode.ai/zen/go/v1 with the Go credential and the
// `x-opencode-session` header this repository attaches: Chat Completions,
// streaming, an automatic tool call, a forced `tool_choice: "required"` tool
// call, and each published effort level. The window, output limit, and
// modality set come from OpenCode's own published record for these exact
// ids (the `opencode` provider in https://models.dev/api.json), which keys
// `limit`, `reasoning_options`, and `modalities` per free id.
//
// The window a free id publishes is the free route's own served cap, not the
// paid model's: `beam-free` publishes 1,048,576 against a paid Beam route's
// larger cap elsewhere in the same dataset, and `minimax-m3.1-flash-free`
// publishes 1,000,000 while `minimax-m3` publishes 512,000. So a free id's
// figure describes the free route itself.

const OPENCODE_GO_FREE_MODELS = Object.freeze({
  "beam-free": Object.freeze({
    contextWindow: 1_048_576,
    outputLimit: 131_072,
    reasoningLevels: Object.freeze(["low", "medium", "high", "xhigh", "max"]),
    // Beam refuses image input in so many words ("Beam supports text input
    // only"), so advertising image paste would only produce a 400 that names
    // no modality.
    inputModalities: Object.freeze(["text"]),
    displayName: "Beam Free",
    isFree: true,
    summary: "Beam Free through OpenCode Go's Chat Completions route.",
    contextNote:
      "The 1,048,576-token window and 131,072-token output limit are OpenCode's own " +
      "published figures for this exact free id (the `opencode` provider in " +
      "models.dev/api.json), which describes the free route rather than a paid twin.",
    reasoningNote:
      "The low/medium/high/xhigh/max ladder is that same record's `reasoning_options` " +
      "for this free id; every one of those levels was accepted on a live probe.",
  }),
  "longcat-2.5-preview-free": Object.freeze({
    contextWindow: 1_000_000,
    outputLimit: 131_072,
    inputModalities: Object.freeze(["text", "image"]),
    displayName: "LongCat 2.5 Preview Free",
    isFree: true,
    summary: "LongCat 2.5 Preview Free through OpenCode Go's Chat Completions route.",
    contextNote:
      "The 1,000,000-token window and 131,072-token output limit are OpenCode's own " +
      "published figures for this exact free id (the `opencode` provider in " +
      "models.dev/api.json), which describes the free route rather than a paid twin.",
    reasoningNote:
      "OpenCode documents toggle reasoning for this free id rather than a named " +
      "effort ladder -- its `reasoning_options` is a single toggle -- so the stored " +
      "single `high` level is this repository's conservative default, not an " +
      "advertised capability.",
  }),
  "minimax-m3.1-flash-free": Object.freeze({
    contextWindow: 1_000_000,
    outputLimit: 512_000,
    reasoningLevels: Object.freeze(["low", "medium", "high", "xhigh", "max"]),
    inputModalities: Object.freeze(["text", "image"]),
    displayName: "MiniMax M3.1 Flash Free",
    isFree: true,
    summary: "MiniMax M3.1 Flash Free through OpenCode Go's Chat Completions route.",
    contextNote:
      "The 1,000,000-token window and 512,000-token output limit are OpenCode's own " +
      "published figures for this exact free id (the `opencode` provider in " +
      "models.dev/api.json), which describes the free route rather than a paid twin. " +
      "That output limit is why this route compacts at 488,000 rather than the " +
      "0.85 ratio's 850,000: at the default the reserve left over would be 150,000 " +
      "tokens against a completion that may run to 512,000, so a full-length answer " +
      "would overrun the window the entry declares.",
    reasoningNote:
      "The low/medium/high/xhigh/max ladder is that same record's `reasoning_options` " +
      "for this free id; every one of those levels was accepted on a live probe.",
  }),
});

const OPENCODE_FREE_MODELS = Object.freeze({
  "muse-spark-1.2-contributor-free": Object.freeze({
    contextWindow: 1_048_576,
    outputLimit: 131_072,
    reasoningLevels: Object.freeze(["minimal", "low", "medium", "high", "xhigh"]),
    requestProfile: "auto-tool-choice",
    // Meta's Console upstream refuses a tool schema whose $refs cycle,
    // losing the whole turn to a 400 that names no tool.
    toolSchemaRecursion: "flatten",
    // OpenCode's models.dev record for this exact free id publishes
    // modalities.input including image (plus video/pdf/audio the picker does
    // not name) and attachment: true. Without this, scripted curation keeps
    // the generic text-only default and Codex refuses image paste.
    inputModalities: Object.freeze(["text", "image"]),
    // The `-free` suffix is the tier, not the model. Carrying it in the label
    // put this route in a family of its own, apart from the paid routes to the
    // same model. `isFree` is where the price distinction belongs; the picker
    // already renders it as a badge on the route.
    displayName: "Muse Spark 1.2 Contributor (OpenCode Free)",
    isFree: true,
    summary:
      "Muse Spark 1.2 Contributor Free through OpenCode Zen's anonymous Responses route.",
    contextNote:
      "The 1,048,576-token window is OpenCode's own published figure for this exact free id " +
      "(the `opencode` provider in models.dev/api.json), not the paid model's: that dataset " +
      "publishes a smaller window on free ids whose route is capped below their paid twin, " +
      "and this one is not. Zen's /models endpoint publishes no context limits.",
    reasoningNote:
      "The minimal/low/medium/high/xhigh ladder is that same record's `reasoning_options` " +
      "for this free id; Zen's /models endpoint advertises no effort control.",
  }),
  "muse-spark-1.3-contributor-free": Object.freeze({
    contextWindow: 1_048_576,
    outputLimit: 131_072,
    reasoningLevels: Object.freeze(["minimal", "low", "medium", "high", "xhigh"]),
    requestProfile: "auto-tool-choice",
    // Meta's Console upstream refuses a tool schema whose $refs cycle,
    // losing the whole turn to a 400 that names no tool.
    toolSchemaRecursion: "flatten",
    // OpenCode's models.dev record for this exact free id publishes
    // modalities.input including image (plus video/pdf/audio the picker does
    // not name) and attachment: true. Without this, scripted curation keeps
    // the generic text-only default and Codex refuses image paste.
    inputModalities: Object.freeze(["text", "image"]),
    displayName: "Muse Spark 1.3 Contributor (OpenCode Free)",
    isFree: true,
    summary:
      "Muse Spark 1.3 Contributor Free through OpenCode Zen's anonymous Responses route.",
    contextNote:
      "The 1,048,576-token window is OpenCode's own published figure for this exact free id " +
      "(the `opencode` provider in models.dev/api.json), not the paid model's: that dataset " +
      "publishes a smaller window on free ids whose route is capped below their paid twin, " +
      "and this one is not. Zen's /models endpoint publishes no context limits.",
    reasoningNote:
      "The minimal/low/medium/high/xhigh ladder is that same record's `reasoning_options` " +
      "for this free id; Zen's /models endpoint advertises no effort control.",
  }),
  "nemotron-3-ultra-free": Object.freeze({
    contextWindow: 1_000_000,
    outputLimit: 128_000,
    summary: "Nemotron 3 Ultra Free through OpenCode Zen's anonymous Chat Completions route.",
    contextNote:
      "The 1,000,000-token window is OpenCode's own published figure for this exact free id " +
      "(the `opencode` provider in models.dev/api.json); the catalog carries no paid Nemotron " +
      "entry for a model-level number to have been copied from, and it publishes a smaller " +
      "window on free ids whose route is capped lower. Zen's /models endpoint publishes no " +
      "context limits.",
    reasoningNote: UNDOCUMENTED_EFFORTS,
  }),
  "laguna-s-2.1-free": Object.freeze({
    contextWindow: 256_000,
    outputLimit: 32_000,
    reasoningLevels: Object.freeze(["low", "medium", "high"]),
    summary: "Laguna S 2.1 Free through OpenCode Zen's anonymous Chat Completions route.",
    contextNote:
      "The 256,000-token window is OpenCode's own published figure for this exact free id " +
      "(the `opencode` provider in models.dev/api.json); the catalog carries no paid Laguna " +
      "entry for a model-level number to have been copied from, and it publishes a smaller " +
      "window on free ids whose route is capped lower. Zen's /models endpoint publishes no " +
      "context limits.",
    reasoningNote:
      "The low/medium/high ladder is that same record's `reasoning_options` for this free id; " +
      "Zen's /models endpoint advertises no effort control.",
  }),
  // Window deliberately withheld: documented, but not safely declarable.
  "deepseek-v4-flash-free": Object.freeze({
    outputLimit: 128_000,
    reasoningLevels: Object.freeze(["low", "high", "max"]),
    summary: "DeepSeek V4 Flash Free through OpenCode Zen's anonymous Chat Completions route.",
    contextNote:
      "The context window is unknown here and stays on the conservative default. models.dev " +
      "does publish 200,000 for this free id (throttled from the paid `deepseek-v4-flash`'s " +
      "1,000,000), but curation's 0.85 auto-compact ratio would leave only 30,000 tokens " +
      "against the same record's 128,000-token output limit, so declaring 200,000 would let a " +
      "full-length completion overrun the window the entry just declared.",
    reasoningNote:
      "The low/high/max ladder is that same record's `reasoning_options` for this free id; " +
      "Zen's /models endpoint advertises no effort control.",
  }),
  "hy3-free": Object.freeze({
    outputLimit: 64_000,
    reasoningLevels: Object.freeze(["low", "medium", "high"]),
    summary: "Hy3 Free through OpenCode Zen's anonymous Chat Completions route.",
    contextNote:
      "The context window is unknown here and stays on the conservative default. models.dev " +
      "does publish 190,000 for this free id, but curation's 0.85 auto-compact ratio would " +
      "leave only 28,500 tokens against the same record's 64,000-token output limit, so " +
      "declaring 190,000 would let a full-length completion overrun the window the entry just " +
      "declared.",
    reasoningNote:
      "The low/medium/high ladder is that same record's `reasoning_options` for this free id; " +
      "Zen's /models endpoint advertises no effort control.",
  }),
});

// Historical free ids that required the public CLI fingerprint. Kept for
// docs and diagnostics. They are no longer blocked from curation or free/auto
// once opencode-free-lane.mjs is on the wire. OPENCODE_FREE_WITHDRAWN stays a
// hard refusal: those ids no longer exist upstream.
//
// Earlier probes (2026-09-23 / 2026-10-21) against https://opencode.ai/zen/v1
// without the fingerprint returned FreeTierError; the free chat path now
// uses /inference/v1 with the public CLI fingerprint instead.
const OPENCODE_FREE_CLIENT_GATED = Object.freeze([
  "beam-free",
  "big-pickle",
  "deepseek-v4.1-flash-free",
  "flint-40b-free",
  "glm-5.3-flash-free",
  "jev-1.13-free",
  "mimo-v2.6-flash-free",
  "nemotron-3.5-lightning-free",
  "nemotron-3.5-super-vl-free",
]);

// Free ids OpenCode has withdrawn from its catalog. These answer
// `ModelDeprecated` (410) or "Model is unavailable" (400) rather than the
// client gate, so they are refused with their own reason.
const OPENCODE_FREE_WITHDRAWN = Object.freeze([
  "deepseek-v4-flash-free",
  "hy3-free",
  "laguna-s-2.1-free",
  "mimo-v2.5-free",
  "muse-spark-1.2-contributor-free",
  "muse-spark-1.3-contributor-free",
  "nemotron-3-ultra-free",
]);

// Withdrawn free ids only. Client-fingerprint ids are served through
// src/opencode-free-lane.mjs, so they are no longer refused here.
export function openCodeFreeIdWithdrawn(upstreamModel) {
  return OPENCODE_FREE_WITHDRAWN.includes(upstreamModel);
}

export function openCodeFreeIdRefused(upstreamModel) {
  return openCodeFreeIdWithdrawn(upstreamModel);
}

function clientGatedReason(upstreamModel) {
  return (
    `OpenCode serves ${upstreamModel} only to its own client unless the request carries `
    + `the public CLI fingerprint this router now sends on the free lane `
    + `(src/opencode-free-lane.mjs). This message is kept for diagnostics; curation `
    + `no longer blocks these ids.`
  );
}

function withdrawnReason(upstreamModel) {
  return (
    `OpenCode has withdrawn ${upstreamModel}: the same request from this router is `
    + `answered "Model is unavailable" or "ModelDeprecated". The id is gone from the `
    + `provider's catalog, so it cannot be curated into a route that works.`
  );
}

const CURATION_ROUTES = Object.freeze({
  "xindu": Object.freeze({
    providers: Object.freeze(["xindu", "xindu-responses"]),
    protocols: Object.freeze(["Chat", "Responses"]),
    responsesProvider: "xindu-responses",
    responsesModels: Object.freeze(["gpt-6.3-astra"]),
    primaryModels: Object.freeze([
      "claude-opus-5-6",
      "gemini-4-argon",
      "gemini-4-carbon",
      "gemini-4-hydrogen",
      "gemini-4-neon",
    ]),
  }),
  "commandcode": Object.freeze({
    providers: Object.freeze(["commandcode", "commandcode-messages"]),
    protocols: Object.freeze(["Chat", "Messages"]),
    messagesProvider: "commandcode-messages",
    messagesModels: Object.freeze([
      "claude-fable-5",
      "claude-fable-5-1",
      "claude-haiku-4-5-20251001",
      "claude-opus-4-8",
      "claude-opus-5",
      "claude-sonnet-5",
    ]),
    responsesModels: Object.freeze([]),
    primaryModels: Object.freeze([
      "MiniMaxAI/MiniMax-M2.7",
      "MiniMaxAI/MiniMax-M3",
      "Qwen/Qwen3.7-Flash",
      "Qwen/Qwen3.7-Max",
      "Qwen/Qwen3.7-Plus",
      "Qwen/Qwen3.8-Flash",
      "Qwen/Qwen3.8-Max",
      "Qwen/Qwen3.8-Max-0902",
      "deepseek/deepseek-v4-flash",
      "deepseek/deepseek-v4-pro",
      "deepseek/deepseek-v4.1-flash",
      "deepseek/deepseek-v4.1-flash-fast",
      "google/gemini-3.5-flash",
      "google/gemini-3.7-flash",
      "google/gemini-3.8-flash",
      "gpt-5.5",
      "gpt-5.6-luna",
      "gpt-5.6-sol",
      "gpt-5.6-terra",
      "meta/muse-spark-1.2",
      "meta/muse-spark-1.3",
      "meta/muse-spark-1.3-contributor",
      "moonshotai/Kimi-K2.7-Code",
      "moonshotai/Kimi-K2.7-Code-Highspeed",
      "moonshotai/Kimi-K3",
      "nvidia/nemotron-3-ultra-550b-a55b",
      "poolside/laguna-s-2.1-free",
      "sakana/fugu-ultra",
      "stealth/ox-alpha",
      "stepfun/Step-3.7-Flash",
      "tencent/hy3-paid",
      "tencent/hy4-preview",
      "thinkingmachines/inkling",
      "thinkingmachines/inkling-small",
      "xai/grok-4.5",
      "xai/grok-4.6",
      "xai/grok-4.7",
      "xiaomi/mimo-v2.5-pro",
      "xiaomi/mimo-v2.6-flash",
      "xiaomi/mimo-v2.6-pro",
      "xiaomi/mimo-v2.6-pro-ultraspeed",
      "z-ai/glm-5.3-flash",
      "zai-org/GLM-5.2",
      "zai-org/GLM-5.2-Fast",
      "zai-org/GLM-5.3",
    ]),
    models: Object.freeze({}),
  }),
  "opencode-go": Object.freeze({
    providers: Object.freeze([
      "opencode-go",
      "opencode-go-messages",
      "opencode-go-responses",
    ]),
    protocols: Object.freeze(["Chat", "Messages", "Responses", "Gemini"]),
    messagesProvider: "opencode-go-messages",
    messagesModels: Object.freeze([
      "claude-haiku-5-5",
      "minimax-m2.5",
      "minimax-m2.7",
      "minimax-m3",
      "qwen3.6-plus",
      "qwen3.7-max",
      "qwen3.7-plus",
      "qwen3.8-flash",
      "qwen3.8-max",
    ]),
    responsesProvider: "opencode-go-responses",
    responsesModels: Object.freeze([
      "gpt-5.6-luna",
      "gpt-6-luna",
      "grok-4.5",
      "grok-4.6",
      "grok-4.7",
      "muse-spark-1.2-contributor",
      "muse-spark-1.3-contributor",
    ]),
    geminiModels: OPENCODE_GEMINI_MODELS,
    primaryModels: Object.freeze([
      "beam-free",
      "deepseek-v4-flash",
      "deepseek-v4-flash-vision-exp",
      "deepseek-v4-pro",
      "deepseek-v4.1-flash",
      "glm-5",
      "glm-5.1",
      "glm-5.2",
      "glm-5.3",
      "glm-5.3-flash",
      "hy3",
        "hy4",
      "hy4-preview",
        "iceman-contributor-free",
      "kimi-k2.5",
      "kimi-k2.6",
      "kimi-k2.7-code",
      "kimi-k3",
      "kimi-k3.1-pro",
      "longcat-2.0",
        "longcat-2.5-free",
      "longcat-2.5-preview-free",
      "mimo-v2.5",
      "mimo-v2.5-pro",
      "mimo-v2.6-flash",
      "mimo-v2.6-pro",
      "minimax-m3.1-flash",
      "minimax-m3.1-flash-free",
      "qwen3.5-plus",
        "step-5-preview",
      "step-5-preview-free",
      "x-preview-f",
    ]),
    models: Object.freeze({
      [OPENCODE_GEMINI_ARGON_MODEL]: Object.freeze({
        contextWindow: 1_048_576,
        outputLimit: 65_536,
        reasoningLevels: Object.freeze(["low", "medium", "high"]),
        inputModalities: Object.freeze(["text", "image"]),
        displayName: "Gemini 4 Argon (OpenCode Go)",
        summary: "Gemini 4 Argon through OpenCode Go's native Gemini endpoint.",
        contextNote: "OpenCode Go publishes a 1,048,576-token context and 65,536-token output limit for this model.",
        reasoningNote: "OpenCode Go publishes low, medium, and high reasoning efforts for this model.",
      }),
      [OPENCODE_GEMINI_MODEL]: Object.freeze({
        contextWindow: 1_048_576,
        outputLimit: 65_536,
        reasoningLevels: Object.freeze(["low", "medium", "high"]),
        inputModalities: Object.freeze(["text", "image"]),
        displayName: "Gemini 4 Argon Contributor (OpenCode Go)",
        summary:
          "Gemini 4 Argon Contributor through OpenCode Go's native Gemini endpoint.",
        contextNote:
          "The 1,048,576-token window and 65,536-token output limit are OpenCode's " +
          "published Go model metadata for this exact model.",
        reasoningNote:
          "The low/medium/high ladder is OpenCode's published thinking-level mapping " +
          "for this exact model.",
      }),
      ...OPENCODE_GO_FREE_MODELS,
    }),
  }),
  "opencode-free": Object.freeze({
    providers: Object.freeze(["opencode-free", "opencode-free-responses"]),
    protocols: Object.freeze(["Chat", "Responses"]),
    responsesProvider: "opencode-free-responses",
    responsesModels: Object.freeze([
      "muse-spark-1.2-contributor-free",
      "muse-spark-1.3-contributor-free",
    ]),
    primaryModels: Object.freeze([
      "beam-free",
      "big-pickle",
      "deepseek-v4-flash-free",
      "deepseek-v4.1-flash-free",
      "flint-40b-free",
      "glm-5.3-flash-free",
      "hy3-free",
      "laguna-s-2.1-free",
      "mimo-v2.5-free",
      "mimo-v2.6-flash-free",
      "nemotron-3-ultra-free",
      "nemotron-3.5-lightning-free",
      "nemotron-3.5-super-vl-free",
    ]),
    clientGatedModels: OPENCODE_FREE_CLIENT_GATED,
    withdrawnModels: OPENCODE_FREE_WITHDRAWN,
    models: OPENCODE_FREE_MODELS,
  }),
  "opencode-zen": Object.freeze({
    providers: Object.freeze([
      "opencode-zen",
      "opencode-zen-messages",
      "opencode-zen-responses",
    ]),
    protocols: Object.freeze(["Chat", "Messages", "Responses"]),
    messagesProvider: "opencode-zen-messages",
    messagesModels: Object.freeze([]),
    responsesProvider: "opencode-zen-responses",
    responsesModels: Object.freeze([]),
    primaryModels: Object.freeze([]),
    models: Object.freeze({}),
  }),
});

const PRIMARY_BY_PROVIDER = new Map(
  Object.entries(CURATION_ROUTES).flatMap(([primary, route]) =>
    route.providers.map((provider) => [provider, primary]),
  ),
);

export function curationPrimaryProviderId(providerId) {
  return PRIMARY_BY_PROVIDER.get(providerId) || providerId;
}

export function curationProviderIds(providerId) {
  const primary = curationPrimaryProviderId(providerId);
  return [...(CURATION_ROUTES[primary]?.providers || [primary])];
}

function zenFamilyRoute(upstreamModel) {
  const id = String(upstreamModel || "").toLowerCase();
  if (id.includes("gemini")) {
    return {
      blockedReason:
        `The provider catalog lists ${upstreamModel}. `
        + `OpenCode Zen serves Gemini over Google's native protocol, which this router has no adapter for, `
        + `so it cannot be added safely.`,
    };
  }
  if (id.includes("claude")) {
    return { providerId: "opencode-zen-messages" };
  }
  if (id.includes("gpt-") || id.includes("grok-") || id.includes("muse-")) {
    return { providerId: "opencode-zen-responses" };
  }
  return { providerId: "opencode-zen" };
}

function curatedModelRouteSelection(providerId, upstreamModel, { existingProvider } = {}) {
  const primary = curationPrimaryProviderId(providerId);
  const route = CURATION_ROUTES[primary];
  if (primary === "opencode-zen") {
    return zenFamilyRoute(upstreamModel);
  }
  // Refused before the protocol is considered: an id the provider will not
  // serve to this router has no working route whichever wire it speaks.
  //
  // Only a fresh candidate is refused. normalizeCurationModels resolves every
  // row an operator already curated through here too, and answering those with
  // a block would strand them: curation never removes a model from a user's
  // config, and a stored row still has to reach its documented provider so the
  // Muse migration below and the metadata upgrades keep working on it. So a
  // gated id keeps its entry in `responsesModels`/`primaryModels`; what the
  // gate withholds is the route's first appearance, which is the request that
  // would fail.
  // Client-fingerprint free ids are reachable via opencode-free-lane.mjs, so
  // they are not blocked here. Withdrawn ids still have no working route.
  if (!existingProvider && route?.withdrawnModels?.includes(upstreamModel)) {
    return { blockedReason: withdrawnReason(upstreamModel) };
  }
  if (route?.responsesModels.includes(upstreamModel)) {
    return { providerId: route.responsesProvider };
  }
  if (route?.messagesModels?.includes(upstreamModel)) {
    return { providerId: route.messagesProvider };
  }
  if (route?.geminiModels?.includes(upstreamModel)) return { providerId: primary };
  if (route?.primaryModels?.includes(upstreamModel)) return { providerId: primary };
  if (route?.providers.length > 1) {
    // Preserve a route the operator already chose, but never invent a protocol
    // for a newly discovered id. OpenCode's one /models catalog backs Chat,
    // Messages, and Responses; the payload does not say which wire contract a
    // new id accepts, and guessing Chat makes a picker entry that can fail on
    // its very first request.
    if (existingProvider && route.providers.includes(existingProvider)) {
      return { providerId: existingProvider };
    }
    const protocols = route.protocols || ["API"];
    const protocolList = protocols.length === 1
      ? protocols[0]
      : `${protocols.slice(0, -1).join(", ")}${
        protocols.length > 2 ? "," : ""
      } or ${protocols.at(-1)}`;
    return {
      blockedReason:
        `The provider catalog lists ${upstreamModel}. `
        + `This Codex Router version has not verified whether the model uses ${protocolList}, `
        + `so it cannot be added safely. This is a router compatibility limitation; `
        + `a future update can enable it after testing.`,
    };
  }
  return { providerId: primary };
}

// Discovery and UI surfaces need the same fail-closed protocol verdict as the
// curation write path, but a disabled candidate is ordinary control data rather
// than an exception. Undefined means the model has a settled route.
export function curatedModelBlockReason(providerId, upstreamModel, options = {}) {
  return curatedModelRouteSelection(providerId, upstreamModel, options).blockedReason;
}

export function curatedModelProviderId(providerId, upstreamModel, options = {}) {
  const selection = curatedModelRouteSelection(providerId, upstreamModel, options);
  if (selection.blockedReason) throw new Error(selection.blockedReason);
  return selection.providerId;
}

function curatedModelRecord(providerId, upstreamModel) {
  const primary = curationPrimaryProviderId(providerId);
  return CURATION_ROUTES[primary]?.models?.[upstreamModel];
}

export function curatedModelContextLength(providerId, upstreamModel) {
  return curatedModelRecord(providerId, upstreamModel)?.contextWindow;
}

// The output limit OpenCode publishes for this id. Exported so the safety
// margin behind a declared window is checkable rather than a claim in a
// comment: auto-compaction has to fire while at least this many tokens are
// still free, or a full-length completion runs past the declared window.
export function curatedModelOutputLimit(providerId, upstreamModel) {
  return curatedModelRecord(providerId, upstreamModel)?.outputLimit;
}

// The documented effort ladder for an id, or undefined when OpenCode publishes
// none. Curation turns this into `reasoningLevels`; an id without one keeps
// the single `high` default rather than inventing levels the route may reject.
export function curatedModelReasoningLevels(providerId, upstreamModel) {
  const levels = curatedModelRecord(providerId, upstreamModel)?.reasoningLevels;
  return levels ? [...levels] : undefined;
}

// A documented, model-specific wire repair for curated routes. This is kept
// beside the same exact-id metadata as context and effort because applying it
// provider-wide would weaken forced tool choices for unrelated models.
export function curatedModelRequestProfile(providerId, upstreamModel) {
  return curatedModelRecord(providerId, upstreamModel)?.requestProfile;
}

// A stable picker label for ids whose upstream name is opaque. Curation reads
// this when building user-model entries, and the registry applies it to
// existing curated rows that still carry the generic "(curated)" fallback.
export function curatedModelDisplayName(providerId, upstreamModel) {
  return curatedModelRecord(providerId, upstreamModel)?.displayName;
}

// Whether this module documents the id as a free tier. Read alongside the
// display name so an entry curated before the tag existed still shows the
// badge: the price is a fact about the route, not about when it was curated.
// Undefined rather than false for an undocumented id, so a stored flag stands.
export function curatedModelIsFree(providerId, upstreamModel) {
  return curatedModelRecord(providerId, upstreamModel)?.isFree;
}

// Applied for the same reason the name and the free tag are: an entry curated
// before this was documented carries none of them, and re-curating is not
// something an installed machine should have to do to stop losing turns.
export function curatedModelToolSchemaRecursion(providerId, upstreamModel) {
  return curatedModelRecord(providerId, upstreamModel)?.toolSchemaRecursion;
}

// Same overlay rule as the free tag: Zen's id-only /models catalog never
// advertises modalities, so scripted curation stored text-only until this
// module carried OpenCode's published image input for the free Muse ids.
export function curatedModelInputModalities(providerId, upstreamModel) {
  return curatedModelRecord(providerId, upstreamModel)?.inputModalities;
}

// The picker text that carries the sourcing for every value this module knows
// about -- and, just as importantly, names the capabilities it does not know,
// so a reader can tell a documented value from a conservative default without
// leaving the entry. Undefined for an id this module documents nothing for;
// that entry keeps the generic "conservative default metadata" description,
// which already means every value in it is a default.
// A clause is omitted when the stored value did not come from this module --
// a window the provider's live catalog advertised, or a ladder the operator
// set with --efforts. The note has to describe what the entry actually holds.
export function curatedModelDescription(
  providerId,
  upstreamModel,
  { omitContextNote = false, omitReasoningNote = false } = {},
) {
  const record = curatedModelRecord(providerId, upstreamModel);
  if (!record) return undefined;
  return [
    record.summary,
    omitContextNote ? undefined : record.contextNote,
    omitReasoningNote ? undefined : record.reasoningNote,
  ]
    .filter(Boolean)
    .join(" ");
}

// Every id this module carries metadata for. Tests enumerate it to prove each
// declared window keeps its output limit in reserve.
export function curatedModelIds(providerId) {
  const primary = curationPrimaryProviderId(providerId);
  return Object.keys(CURATION_ROUTES[primary]?.models || {});
}
