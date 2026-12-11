import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

// These assertions describe the checked-in registry, so the machine's own
// curated models (including any local Ollama models the operator has checked)
// must not leak in. Point the overlay at an empty directory before the registry
// loads, which is why the imports below are dynamic.
process.env.MODEL_ROUTER_USER_MODELS = path.join(
  mkdtempSync(path.join(os.tmpdir(), "registry-test-")),
  "user-models.json",
);

const { renderLiteLlmConfig } = await import("../src/litellm-config.mjs");
const {
  API_MODELS,
  anonymousModelAllowed,
  endpointForModel,
  LISTED_MODELS,
  MODEL_BY_SLUG,
  MODEL_SLUG_ALIASES,
  MODELS,
  PROVIDERS,
  providerNeedsNoKey,
  readRegistryDocument,
  resolveProviderBaseUrl,
} = await import("../src/model-registry.mjs");

test("provider registry exposes configured API and OAuth model families", () => {
  // Order follows the deterministic sorted walk of the config/ vendor tree;
  // picker placement comes from each model's priority field, not this list.
  assert.deepEqual(
    LISTED_MODELS.map((model) => model.slug),
    [
      "ainetcafe/kimi-k3",
      "anthropic-api/claude-fable-5.1",
      "anthropic-api/claude-haiku-5.5",
      "anthropic-api/claude-opus-4.8",
      "anthropic-api/claude-opus-5.5",
      "anthropic-api/claude-sonnet-5.5",
      "antigravity-oauth/gemini-3.1-pro",
      "antigravity-oauth/gemini-3.5-flash",
      "antigravity-oauth/gemini-3.6-flash",
      "antigravity-oauth/gemini-3.7-flash",
      "clinepass/deepseek-v4-flash",
      "clinepass/deepseek-v4-pro",
      "clinepass/glm-5.2",
      "clinepass/tencent/hy4-preview",
      "clinepass/kimi-k2.6",
      "clinepass/kimi-k2.7-code",
      "clinepass/kimi-k3",
      "clinepass/mimo-v2.5-pro",
      "clinepass/mimo-v2.5",
      "clinepass/minimax-m3",
      "clinepass/qwen3.7-max",
      "clinepass/qwen3.7-plus",
      "clinepass/qwen3.8-max",
      "commandcode/deepseek-v4-flash",
      "commandcode/deepseek-v4-pro",
      "commandcode/deepseek-v4.1-flash-fast",
      "commandcode/deepseek-v4.1-flash",
      "commandcode/fugu-ultra",
      "commandcode/gemini-3.5-flash",
      "commandcode/gemini-3.7-flash",
      "commandcode/gemini-3.8-flash",
      "commandcode/glm-5.2-fast",
      "commandcode/glm-5.2",
      "commandcode/glm-5.3-flash",
      "commandcode/glm-5.3",
      "commandcode/gpt-5.5",
      "commandcode/gpt-5.6-luna",
      "commandcode/gpt-5.6-sol",
      "commandcode/gpt-5.6-terra",
      "commandcode/grok-4.5",
      "commandcode/grok-4.6",
      "commandcode/grok-4.7",
      "commandcode/hy3-paid",
      "commandcode/hy4-preview",
      "commandcode/inkling-small",
      "commandcode/inkling",
      "commandcode/kimi-k2.7-code-highspeed",
      "commandcode/kimi-k2.7-code",
      "commandcode/kimi-k3",
      "commandcode/laguna-s-2.1",
      "commandcode-messages/claude-fable-5.1",
      "commandcode-messages/claude-fable-5",
      "commandcode-messages/claude-haiku-4.5",
      "commandcode-messages/claude-opus-4.8",
      "commandcode-messages/claude-opus-5",
      "commandcode-messages/claude-sonnet-5",
      "commandcode/mimo-v2.5-pro",
      "commandcode/mimo-v2.6-flash",
      "commandcode/mimo-v2.6-pro-ultraspeed",
      "commandcode/mimo-v2.6-pro",
      "commandcode/minimax-m2.7",
      "commandcode/minimax-m3",
      "commandcode/muse-spark-1.2",
      "commandcode/muse-spark-1.3-contributor",
      "commandcode/muse-spark-1.3",
      "commandcode/nemotron-3-ultra",
      "commandcode/qwen3.7-flash",
      "commandcode/qwen3.7-max",
      "commandcode/qwen3.7-plus",
      "commandcode/qwen3.8-flash",
      "commandcode/qwen3.8-max-0902",
      "commandcode/qwen3.8-max",
      "commandcode/step-3.7-flash",
      "custom/qwen3.8-27b",
      "deepseek/deepseek-v4-flash",
      "deepseek/deepseek-v4-flash-vision-exp",
      "deepseek/deepseek-v4-pro",
      "deepseek/deepseek-v4.1-flash",
      "free/auto",
      "grok-api/grok-4.5",
      "grok-api/grok-4.7",
      "grok-oauth/grok-4.5",
      "grok-oauth/grok-4.6",
      "grok-oauth/grok-4.7",
      "kimi-api/kimi-k3",
      "kimi-api-cn/kimi-k3",
      "kimi-oauth/k3",
      "kimi-oauth/kimi-for-coding-highspeed",
      "kimi-oauth/kimi-for-coding",
      "meta/muse-ember-1.0",
      "meta/muse-spark-1.1",
      "meta/muse-spark-1.2-contributor",
      "meta/muse-spark-1.2",
      "meta/muse-spark-1.3-contributor",
      "meta/muse-spark-1.3",
      "meta/muse-wonder-1.0",
      "minimax-token-plan/minimax-m3",
      "nano-gpt/tencent/hy4-preview",
      "nousresearch/claude-fable-5.1",
      "nousresearch/claude-fable-5",
      "nousresearch/claude-opus-5",
      "nousresearch/claude-sonnet-5",
      "nousresearch/deepseek-v4-flash",
      "nousresearch/deepseek-v4-pro",
      "nousresearch/deepseek-v4.1-flash",
      "nousresearch/gemini-3.7-flash",
      "nousresearch/gemini-3.8-flash",
      "nousresearch/glm-5.2",
      "nousresearch/glm-5.3",
      "nousresearch/gpt-5.6-terra",
      "nousresearch/grok-4.6",
      "nousresearch/grok-4.7",
      "nousresearch/hermes-4-405b",
      "nousresearch/hermes-4-70b",
      "nousresearch/hy3-free",
      "nousresearch/tencent/hy4-preview",
      "nousresearch/kat-coder-pro-v2.5",
      "nousresearch/kimi-k2.7-code",
      "nousresearch/kimi-k3",
      "nousresearch/laguna-s-2.1-free",
      "nousresearch/laguna-xs-2.1-free",
      "nousresearch/longcat-2.0-free",
      "nousresearch/mimo-v2.5-pro",
      "nousresearch/mimo-v2.6-flash",
      "nousresearch/mimo-v2.6-pro-ultraspeed",
      "nousresearch/mimo-v2.6-pro",
      "nousresearch/minimax-m3",
      "nousresearch/muse-spark-1.2-contributor",
      "nousresearch/muse-spark-1.3-contributor",
      "nousresearch/muse-spark-1.3",
      "nousresearch/nemotron-3-ultra",
      "nousresearch/qwen3.7-max",
      "nousresearch/qwen3.8-flash",
      "nousresearch/qwen3.8-max",
      "nousresearch/solar-pro4-free",
      "nousresearch/step-3.7-flash-free",
      "ollama-cloud/deepseek-v4-flash",
      "ollama-cloud/deepseek-v4-pro",
      "ollama-cloud/deepseek-v4.1-flash",
      "ollama-cloud/glm-5.2",
      "ollama-cloud/glm-5.3-flash",
      "ollama-cloud/glm-5.3",
      "ollama-cloud/kimi-k2.7-code",
      "ollama-cloud/kimi-k3",
      "ollama-cloud/minimax-m3",
      "opencode-go/beam-free",
      "opencode-go/deepseek-v4-flash-vision-exp",
      "opencode-go/deepseek-v4-flash",
      "opencode-go/deepseek-v4-pro",
      "opencode-go/deepseek-v4.1-flash",
      "opencode-go/glm-5.1",
      "opencode-go/glm-5.2",
      "opencode-go/glm-5.3-flash",
      "opencode-go/glm-5.3",
      "opencode-go/glm-5",
      "opencode-go/hy3",
      "opencode-go/hy4-preview",
      "opencode-go/kimi-k2.5",
      "opencode-go/kimi-k2.6",
      "opencode-go/kimi-k2.7-code",
      "opencode-go/kimi-k3",
      "opencode-go/longcat-2.0",
      "opencode-go/longcat-2.5-preview-free",
      "opencode-go/mimo-v2.5-pro",
      "opencode-go/mimo-v2.5",
      "opencode-go/mimo-v2.6-flash",
      "opencode-go/mimo-v2.6-pro",
      "opencode-go/minimax-m3.1-flash-free",
      "opencode-go/qwen3.5-plus",
      "opencode-go-messages/minimax-m2.5",
      "opencode-go-messages/minimax-m2.7",
      "opencode-go-messages/minimax-m3",
      "opencode-go-messages/qwen3.6-plus",
      "opencode-go-messages/qwen3.7-max",
      "opencode-go-messages/qwen3.7-plus",
      "opencode-go-messages/qwen3.8-flash",
      "opencode-go-messages/qwen3.8-max",
      "opencode-go-responses/gpt-5.6-luna",
      "opencode-go-responses/grok-4.5",
      "opencode-go-responses/grok-4.6",
      "opencode-go-responses/grok-4.7",
      "opencode-go-responses/muse-spark-1.2-contributor",
      "opencode-go-responses/muse-spark-1.3-contributor",
      "openrouter/claude-fable-5.1",
      "openrouter/deepseek-v4-pro",
      "openrouter/deepseek-v4.1-flash",
      "openrouter/gemini-3.8-flash",
      "openrouter/glm-5.3-flash",
      "openrouter/glm-5.3",
      "openrouter/grok-4.6",
      "openrouter/grok-4.7",
      "openrouter/tencent/hy4-preview",
      "openrouter/mimo-v2.6-flash",
      "openrouter/mimo-v2.6-pro-ultraspeed",
      "openrouter/mimo-v2.6-pro",
      "openrouter/muse-spark-1.2-contributor",
      "openrouter/muse-spark-1.2",
      "openrouter/muse-spark-1.3-contributor",
      "openrouter/muse-spark-1.3",
      "openrouter/qwen3.8-flash",
      "qwen-plan/deepseek-v4-flash-0731",
      "qwen-plan/deepseek-v4-pro-0813",
      "qwen-plan/deepseek-v4-pro",
      "qwen-plan/glm-5.2",
      "qwen-plan/qwen3.6-flash",
      "qwen-plan/qwen3.7-max",
      "qwen-plan/qwen3.7-plus",
      "qwen-plan/qwen3.8-flash",
      "qwen-plan/qwen3.8-max-preview",
      "qwen-plan/qwen3.8-max",
      "stepfun-api/step-3.5-flash-2603",
      "stepfun-api/step-3.7-flash",
      "stepfun-api/step-5-preview",
      "stepfun-api-cn/step-3.5-flash-2603",
      "stepfun-api-cn/step-3.7-flash",
      "stepfun-api-cn/step-5-preview",
      "venice/claude-fable-5.1",
      "venice/gemini-3.8-flash",
      "venice/glm-5.3",
      "xiaomi-mimo/mimo-v2.5-pro",
      "xiaomi-mimo/mimo-v2.5",
      "xiaomi-mimo/mimo-v2.6-flash",
      "xiaomi-mimo/mimo-v2.6-pro-ultraspeed",
      "xiaomi-mimo/mimo-v2.6-pro",
      "zai-api/glm-4.7",
      "zai-api/glm-5.2",
      "zai-api/glm-5.3-flash",
      "zai-api/glm-5.3",
      "zai-coding/glm-5-turbo",
      "zai-coding/glm-5.2",
      "zai-coding/glm-5.3-flash",
      "zai-coding/glm-5.3",
    ],
  );
  assert.equal(PROVIDERS.get("deepseek").baseUrl, "https://api.deepseek.com");
  assert.equal(
    PROVIDERS.get("qwen-plan").baseUrl,
    "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1",
  );
  assert.equal(
    PROVIDERS.get("zai-coding").baseUrl,
    "https://api.z.ai/api/coding/paas/v4",
  );
  // The pay-per-token platform is its own endpoint, its own credential, and its
  // own key file: a Coding Plan key is not billable on it.
  assert.equal(PROVIDERS.get("zai-api").baseUrl, "https://api.z.ai/api/paas/v4");
  assert.equal(PROVIDERS.get("zai-api").variantOf, undefined);
  assert.equal(PROVIDERS.get("zai-api").credential.file, "zai-api-key.secret");
  assert.notEqual(
    PROVIDERS.get("zai-api").credential.file,
    PROVIDERS.get("zai-coding").credential.file,
  );
  // Every channel the credential can arrive through has to be distinct, not
  // just the file: the same check the China Kimi route gets below. A shared
  // keychain service or base-URL variable would let one product's key satisfy
  // the other's lookup, which is the whole failure this split exists to stop.
  for (const field of ["environment", "keychainServices"]) {
    const platform = PROVIDERS.get("zai-api").credential[field] || [];
    const plan = new Set(PROVIDERS.get("zai-coding").credential[field] || []);
    assert.ok(platform.length > 0, `zai-api declares no ${field}`);
    assert.ok(
      platform.every((entry) => !plan.has(entry)),
      `zai-api ${field} must not overlap the Coding Plan`,
    );
  }
  assert.notEqual(
    PROVIDERS.get("zai-api").baseUrlEnv,
    PROVIDERS.get("zai-coding").baseUrlEnv,
  );
  assert.ok(PROVIDERS.get("zai-api").planNote);
  assert.equal(PROVIDERS.get("ollama-cloud").baseUrl, "https://ollama.com/v1");
  assert.equal(PROVIDERS.get("minimax-token-plan").baseUrl, "https://api.minimax.io/v1");
  // Go is its own endpoint, not the pay-per-use Zen one.
  assert.equal(PROVIDERS.get("opencode-go").baseUrl, "https://opencode.ai/zen/go/v1");
  assert.equal(PROVIDERS.get("opencode-go-messages").baseUrl, "https://opencode.ai/zen/go/v1");
  assert.equal(PROVIDERS.get("opencode-go-responses").baseUrl, "https://opencode.ai/zen/go/v1");
  assert.equal(PROVIDERS.get("opencode-zen").baseUrl, "https://opencode.ai/zen/v1");
  assert.equal(PROVIDERS.get("opencode-zen").baseUrlEnv, "OPENCODE_ZEN_BASE_URL");
  assert.equal(PROVIDERS.get("opencode-zen").protocol, undefined);
  assert.equal(PROVIDERS.get("opencode-go-messages").protocol, "anthropic");
  assert.equal(PROVIDERS.get("opencode-go-responses").protocol, "openai-responses");
  const goMuse = MODEL_BY_SLUG.get("opencode-go-responses/muse-spark-1.2-contributor");
  assert.equal(goMuse.provider, "opencode-go-responses");
  assert.equal(goMuse.upstreamModel, "muse-spark-1.2-contributor");
  assert.equal(goMuse.gatewayModel, "opencode-go-responses-muse-spark-1-2-contributor");
  assert.equal(PROVIDERS.get("commandcode").baseUrl, "https://api.commandcode.ai/provider/v1");
  assert.equal(PROVIDERS.get("commandcode-messages").baseUrl, "https://api.commandcode.ai/provider/v1");
  assert.equal(PROVIDERS.get("commandcode-messages").protocol, "anthropic");
  // Xiaomi's direct API is OpenAI-compatible chat, not the Responses gateway.
  assert.equal(PROVIDERS.get("xiaomi-mimo").baseUrl, "https://api.xiaomimimo.com/v1");
  assert.equal(PROVIDERS.get("xiaomi-mimo").baseUrlEnv, "XIAOMI_MIMO_API_BASE_URL");
  assert.equal(PROVIDERS.get("xiaomi-mimo").protocol, "openai");
  assert.deepEqual(PROVIDERS.get("xiaomi-mimo").credential.environment, ["MIMO_API_KEY"]);
  assert.equal(PROVIDERS.get("xiaomi-mimo").credential.file, "xiaomi-mimo-api-key.secret");
  // The protocol variants are one selectable family: they declare the parent
  // whose credential and picker selection they follow.
  assert.equal(PROVIDERS.get("opencode-go").variantOf, undefined);
  assert.equal(PROVIDERS.get("opencode-go-messages").variantOf, "opencode-go");
  assert.equal(PROVIDERS.get("opencode-go-responses").variantOf, "opencode-go");
  assert.equal(PROVIDERS.get("opencode-zen").variantOf, "opencode-go");
  assert.equal(PROVIDERS.get("opencode-zen-messages").variantOf, "opencode-go");
  assert.equal(PROVIDERS.get("opencode-zen-responses").variantOf, "opencode-go");
  assert.equal(PROVIDERS.get("opencode-zen-messages").protocol, "anthropic");
  assert.equal(PROVIDERS.get("opencode-zen-responses").protocol, "openai-responses");
  assert.equal(PROVIDERS.get("commandcode").variantOf, undefined);
  assert.equal(PROVIDERS.get("commandcode-messages").variantOf, "commandcode");
  assert.equal(
    PROVIDERS.get("opencode-go-messages").credential.file,
    PROVIDERS.get("opencode-go").credential.file,
  );
  assert.equal(
    PROVIDERS.get("commandcode-messages").credential.file,
    PROVIDERS.get("commandcode").credential.file,
  );
  assert.deepEqual(PROVIDERS.get("commandcode").credential.environment, [
    "COMMAND_CODE_API_KEY",
    "COMMANDCODE_API_KEY",
  ]);
  assert.equal(PROVIDERS.get("grok-api").baseUrl, "https://api.x.ai/v1");
  assert.equal(PROVIDERS.get("local").transport, "ollama");
  assert.equal(PROVIDERS.get("lmstudio").baseUrl, "http://127.0.0.1:1234/v1");
  assert.equal(PROVIDERS.get("lmstudio").baseUrlEnv, "MODEL_ROUTER_LMSTUDIO_BASE_URL");
  // kimi-api is the global platform. The mainland one is its own provider
  // below, not a KIMI_API_BASE_URL override of this one -- the override still
  // works for a genuinely custom deployment, but pointing it at moonshot.cn
  // would authenticate the wrong account's key against the wrong host.
  assert.equal(PROVIDERS.get("kimi-api").baseUrl, "https://api.moonshot.ai/v1");
  // Moonshot runs two platforms with separate accounts, separate billing, and
  // keys each host rejects from the other. They must never collapse into one
  // provider, and must never share a credential.
  assert.equal(PROVIDERS.get("kimi-api-cn").baseUrl, "https://api.moonshot.cn/v1");
  assert.notEqual(
    PROVIDERS.get("kimi-api-cn").credential.file,
    PROVIDERS.get("kimi-api").credential.file,
  );
  assert.notEqual(
    PROVIDERS.get("kimi-api-cn").baseUrlEnv,
    PROVIDERS.get("kimi-api").baseUrlEnv,
  );
  for (const field of ["environment", "keychainServices"]) {
    const global = new Set(PROVIDERS.get("kimi-api").credential[field]);
    const china = PROVIDERS.get("kimi-api-cn").credential[field];
    assert.ok(
      china.every((entry) => !global.has(entry)),
      `kimi-api-cn ${field} must not overlap the global platform`,
    );
  }
  // The China route has never been through the native collaboration probe
  // AGENTS.md requires, so it stays conservative v1 while the global one is v2.
  assert.equal(MODEL_BY_SLUG.get("kimi-api-cn/kimi-k3").multiAgentVersion, undefined);
  assert.equal(MODEL_BY_SLUG.get("kimi-api/kimi-k3").multiAgentVersion, "v2");
  assert.equal(MODEL_BY_SLUG.get("kimi-api-cn/kimi-k3").upstreamModel, "kimi-k3");
  assert.equal(PROVIDERS.get("github-copilot").authProfile, "github-copilot");
  assert.equal(PROVIDERS.get("github-copilot").protocol, "openai-responses");
  assert.deepEqual(PROVIDERS.get("github-copilot").credential.environment, [
    "COPILOT_GITHUB_TOKEN",
    "GH_TOKEN",
    "GITHUB_TOKEN",
  ]);
  const chutes = PROVIDERS.get("chutes");
  assert.equal(chutes.baseUrl, "https://llm.chutes.ai/v1");
  assert.equal(chutes.baseUrlEnv, "CHUTES_API_BASE_URL");
  assert.deepEqual(chutes.credential.environment, ["CHUTES_API_KEY"]);
  assert.equal(chutes.credential.file, "chutes-api-key.secret");
  assert.deepEqual(chutes.credential.keychainServices, ["codex-router-chutes"]);
  assert.equal(LISTED_MODELS.some(({ provider }) => provider === "chutes"), false);
  const nanoGpt = PROVIDERS.get("nano-gpt");
  assert.equal(nanoGpt.baseUrl, "https://nano-gpt.com/api/v1");
  assert.equal(nanoGpt.baseUrlEnv, "NANOGPT_API_BASE_URL");
  assert.deepEqual(nanoGpt.credential.environment, ["NANOGPT_API_KEY"]);
  assert.equal(nanoGpt.credential.file, "nano-gpt-api-key.secret");
  assert.deepEqual(nanoGpt.credential.keychainServices, ["codex-router-nano-gpt"]);
  assert.deepEqual(
    LISTED_MODELS.filter(({ provider }) => provider === "nano-gpt").map(({ slug }) => slug),
    ["nano-gpt/tencent/hy4-preview"],
  );
  const hy4Routes = [
    "clinepass/tencent/hy4-preview",
    "commandcode/hy4-preview",
    "nano-gpt/tencent/hy4-preview",
    "nousresearch/tencent/hy4-preview",
    "opencode-go/hy4-preview",
    "openrouter/tencent/hy4-preview",
  ].map((slug) => MODEL_BY_SLUG.get(slug));
  assert.deepEqual(hy4Routes.map(({ upstreamModel }) => upstreamModel), [
    "tencent/hy4-preview",
    "tencent/hy4-preview",
    "tencent/hy4-preview",
    "tencent/hy4-preview",
    "hy4-preview",
    "tencent/hy4-preview",
  ]);
  assert.deepEqual(hy4Routes.map(({ contextWindow }) => contextWindow), [
    1_048_576,
    1_048_576,
    1_048_576,
    1_048_576,
    1_024_000,
    1_048_576,
  ]);
  assert.deepEqual(hy4Routes.map(({ autoCompact }) => autoCompact), [
    940_000,
    940_000,
    940_000,
    940_000,
    920_000,
    940_000,
  ]);
  for (const model of hy4Routes) {
    assert.equal(model.defaultEffort, "high", model.slug);
    assert.deepEqual(model.inputModalities, ["text"], model.slug);
    assert.notEqual(model.isFree, true, model.slug);
  }
  assert.deepEqual(hy4Routes.map(({ reasoningLevels }) => reasoningLevels.map(({ effort }) => effort)), [
    ["high"],
    ["high"],
    ["minimal", "low", "high"],
    ["minimal", "low", "high"],
    ["minimal", "high"],
    ["minimal", "low", "high"],
  ]);
  assert.deepEqual(hy4Routes.map(({ requestProfile }) => requestProfile), [
    "clinepass",
    undefined,
    "hy4-reasoning",
    "hy4-reasoning",
    "hy4-reasoning",
    "hy4-reasoning",
  ]);
  const venice = PROVIDERS.get("venice");
  assert.equal(venice.baseUrl, "https://api.venice.ai/api/v1");
  assert.equal(venice.baseUrlEnv, "VENICE_API_BASE_URL");
  assert.deepEqual(venice.credential.environment, ["VENICE_API_KEY"]);
  assert.equal(venice.credential.file, "venice-api-key.secret");
  assert.deepEqual(venice.credential.keychainServices, ["codex-router-venice"]);
  // Only the directly certified full GLM-5.3 route ships checked in. Venice's
  // other catalog entries remain available for explicit operator curation.
  assert.deepEqual(
    LISTED_MODELS.filter(({ provider }) => provider === "venice").map(({ slug }) => slug),
    ["venice/claude-fable-5.1", "venice/gemini-3.8-flash", "venice/glm-5.3"],
  );
  const opencodeFree = PROVIDERS.get("opencode-free");
  const opencodeFreeResponses = PROVIDERS.get("opencode-free-responses");
  assert.equal(opencodeFree.authMode, "anonymous");
  assert.equal(opencodeFree.baseUrl, "https://opencode.ai/inference/v1");
  assert.equal(opencodeFree.credential, undefined);
  assert.equal(opencodeFreeResponses.variantOf, "opencode-free");
  assert.equal(opencodeFreeResponses.protocol, "openai-responses");
  assert.equal(opencodeFreeResponses.authMode, "anonymous");
  assert.equal(opencodeFreeResponses.baseUrl, "https://opencode.ai/inference/v1");
  assert.equal(opencodeFreeResponses.baseUrlEnv, undefined);
  assert.equal(opencodeFreeResponses.credential, undefined);
  assert.equal(opencodeFreeResponses.anonymousModelPolicy, "explicit-models");
  assert.deepEqual(opencodeFreeResponses.anonymousModels, [
    "muse-spark-1.2-contributor-free",
    "muse-spark-1.3-contributor-free",
  ]);
  assert.equal(anonymousModelAllowed(opencodeFreeResponses, "muse-spark-1.2-contributor-free"), true);
  assert.equal(anonymousModelAllowed(opencodeFreeResponses, "muse-spark-1.3-contributor-free"), true);
  assert.equal(anonymousModelAllowed(opencodeFreeResponses, "x-preview-f-free"), false);
  assert.equal(anonymousModelAllowed(opencodeFreeResponses, "big-pickle"), false);
  assert.equal(anonymousModelAllowed(opencodeFreeResponses, "arbitrary-free"), false);
  assert.equal(anonymousModelAllowed(opencodeFreeResponses, "muse-spark-1.2"), false);
  assert.equal(anonymousModelAllowed(opencodeFree, "big-pickle"), true);
  assert.equal(anonymousModelAllowed(opencodeFree, "mimo-v2.5-free"), true);
  assert.equal(anonymousModelAllowed(opencodeFree, "glm-5.1"), false);
  const kiloFree = PROVIDERS.get("kilo-free");
  assert.equal(kiloFree.authMode, "anonymous");
  assert.equal(kiloFree.baseUrl, "https://api.kilo.ai/api/gateway");
  assert.equal(anonymousModelAllowed(kiloFree, "z-ai/glm-5:free"), true);
  assert.equal(anonymousModelAllowed(kiloFree, "z-ai/glm-5"), false);
  // The `custom` provider is a container: it has no address, no credential, and
  // nothing to authenticate, because each of its models carries all three.
  const custom = PROVIDERS.get("custom");
  assert.equal(custom.perModelEndpoint, true);
  assert.equal(custom.authMode, "per-model");
  assert.equal(custom.baseUrl, undefined);
  assert.equal(custom.baseUrlEnv, undefined);
  assert.equal(custom.credential, undefined);
  assert.equal(providerNeedsNoKey(custom), true);
  // Its first model names the free community endpoint and reaches it with no
  // credential, so the address is the security boundary and lives in code.
  const customModels = LISTED_MODELS.filter(({ provider }) => provider === "custom");
  assert.deepEqual(
    customModels.map(({ slug }) => slug),
    ["custom/qwen3.8-27b"],
  );
  const [qwen38] = customModels;
  assert.equal(
    qwen38.endpoint.baseUrl,
    "https://g9hnto0u7lvbu837.us-east-2.aws.endpoints.huggingface.cloud/v1",
  );
  assert.equal(qwen38.endpoint.authMode, "anonymous");
  assert.equal(qwen38.endpoint.credential, undefined);
  assert.equal(qwen38.endpoint.baseUrlEnv, undefined);
  // Identity is derived from the model, never read from the fragment, so one
  // model's credential file can never be pointed at another model's secret.
  assert.equal(qwen38.endpoint.id, "custom/qwen3.8-27b");
  assert.equal(qwen38.endpoint.kind, "openai-compatible");
  assert.equal(endpointForModel(qwen38), qwen38.endpoint);
  // Metadata verified against the live endpoint rather than guessed.
  assert.equal(qwen38.contextWindow, 262144);
  assert.deepEqual(qwen38.inputModalities, ["text", "image"]);
  assert.equal(qwen38.requestProfile, "qwen38-community");
  // Every other provider is its own endpoint, so the two answers coincide.
  const deepseekModel = LISTED_MODELS.find(({ provider }) => provider === "deepseek");
  assert.equal(endpointForModel(deepseekModel), PROVIDERS.get("deepseek"));
  const clinepass = PROVIDERS.get("clinepass");
  assert.equal(clinepass.baseUrl, "https://api.cline.bot/api/v1");
  assert.equal(clinepass.baseUrlEnv, "CLINE_API_BASE_URL");
  assert.equal(clinepass.planNote, "Requires an active ClinePass subscription.");
  assert.deepEqual(clinepass.credential.environment, ["CLINE_API_KEY"]);
  assert.equal(clinepass.credential.file, "clinepass-api-key.secret");
  assert.deepEqual(clinepass.credential.keychainServices, ["codex-router-clinepass"]);
  const clinepassModels = LISTED_MODELS.filter(({ provider }) => provider === "clinepass");
  assert.deepEqual(
    clinepassModels.map(({ upstreamModel }) => upstreamModel),
    [
      "cline-pass/deepseek-v4-flash",
      "cline-pass/deepseek-v4-pro",
      "cline-pass/glm-5.2",
      "tencent/hy4-preview",
      "cline-pass/kimi-k2.6",
      "cline-pass/kimi-k2.7-code",
      "cline-pass/kimi-k3",
      "cline-pass/mimo-v2.5-pro",
      "cline-pass/mimo-v2.5",
      "cline-pass/minimax-m3",
      "cline-pass/qwen3.7-max",
      "cline-pass/qwen3.7-plus",
      "cline-pass/qwen3.8-max",
    ],
  );
  for (const model of clinepassModels) {
    assert.equal(model.requestProfile, "clinepass", model.slug);
    assert.equal(model.defaultEffort, "high", model.slug);
    assert.deepEqual(model.reasoningLevels, [
      { effort: "high", description: "Default model behavior" },
    ], model.slug);
    assert.equal(model.multiAgentVersion, undefined, model.slug);
    assert.deepEqual(model.inputModalities, ["text"], model.slug);
  }
  const clinepassContext = Object.fromEntries(
    clinepassModels.map(({ upstreamModel, contextWindow, autoCompact }) => [
      upstreamModel,
      [contextWindow, autoCompact],
    ]),
  );
  assert.deepEqual(clinepassContext, {
    "cline-pass/deepseek-v4-flash": [1_048_576, 900_000],
    "cline-pass/deepseek-v4-pro": [1_048_576, 900_000],
    "cline-pass/glm-5.2": [1_048_576, 900_000],
    "tencent/hy4-preview": [1_048_576, 940_000],
    "cline-pass/kimi-k2.6": [262_144, 235_000],
    "cline-pass/kimi-k2.7-code": [262_144, 235_000],
    "cline-pass/kimi-k3": [1_048_576, 900_000],
    "cline-pass/mimo-v2.5-pro": [1_050_000, 900_000],
    "cline-pass/mimo-v2.5": [1_050_000, 900_000],
    "cline-pass/minimax-m3": [1_048_576, 900_000],
    "cline-pass/qwen3.7-max": [1_000_000, 900_000],
    "cline-pass/qwen3.7-plus": [1_000_000, 900_000],
    "cline-pass/qwen3.8-max": [1_000_000, 900_000],
  });
  assert.equal(PROVIDERS.get("grok-oauth").proxyBaseEnv, "GROK_OAUTH_FORWARD_BASE_URL");
  // Qwen OAuth was discontinued upstream on 2026-04-15, so the plan key is the
  // only Qwen surface. A second key-based provider would differ only by base
  // URL, which QWEN_PLAN_BASE_URL already covers.
  assert.deepEqual(
    [...PROVIDERS.values()].filter((p) => p.ownedBy === "alibaba").map((p) => p.id),
    ["qwen-plan"],
  );
  assert.deepEqual(PROVIDERS.get("qwen-plan").credential.environment, [
    "QWEN_PLAN_API_KEY",
    "DASHSCOPE_API_KEY",
  ]);
  assert.equal(PROVIDERS.get("anthropic-api").protocol, "anthropic");
  assert.deepEqual(PROVIDERS.get("vertex").credential, {
    resolver: "google-application-default",
  });
  // Deliberate v1 holdouts. Each is unproven through the native collaboration
  // probe AGENTS.md requires, and a v2 claim is not inherited from a sibling
  // route: kimi-api-cn is the same model on a different platform, and the two
  // Grok 4.7 routes are a newer model on platforms whose 4.5 entry is
  // certified -- exactly the kind of "surely it also works" assumption the
  // probe exists for. A v2 claim here needs an accepted v2_agent/ artifact in
  // the same pull request.
  const unprovenForV2 = new Set([
    "grok-api/grok-4.7",
    "grok-oauth/grok-4.6",
    "grok-oauth/grok-4.7",
    "kimi-api-cn/kimi-k3",
  ]);
  for (const model of LISTED_MODELS.filter(({ provider, slug }) =>
    /^(?:kimi|grok)-/.test(provider) && !unprovenForV2.has(slug),
  )) {
    assert.equal(model.multiAgentVersion, "v2", model.slug);
  }
  for (const slug of unprovenForV2) {
    assert.equal(MODEL_BY_SLUG.get(slug).multiAgentVersion, undefined, slug);
  }
  assert.equal(MODEL_BY_SLUG.get("deepseek/deepseek-v4-pro").multiAgentVersion, undefined);
  for (const slug of [
    "kimi-oauth/kimi-for-coding-highspeed",
    "kimi-oauth/kimi-for-coding",
  ]) {
    const model = MODEL_BY_SLUG.get(slug);
    assert.equal(model.contextWindow, 262_144);
    assert.deepEqual(model.reasoningLevels, [
      { effort: "high", description: "Always-on coding reasoning" },
    ]);
  }
  // K3 documents low/high/max regardless of gateway; the opencode Go relay
  // forwards reasoning_effort, so it carries the same ladder and profile as
  // the direct Moonshot entry.
  for (const slug of ["opencode-go/kimi-k3", "commandcode/kimi-k3"]) {
    const k3 = MODEL_BY_SLUG.get(slug);
    assert.deepEqual(
      k3.reasoningLevels.map((level) => level.effort),
      ["low", "high", "max"],
      slug,
    );
    assert.equal(k3.defaultEffort, "max", slug);
    assert.equal(k3.requestProfile, "kimi-k3", slug);
  }
  // Kimi K3 on Ollama Cloud uses the :cloud upstream tag and the shared
  // ollama-cloud request profile; the ladder matches the other K3 providers.
  const ollamaK3 = MODEL_BY_SLUG.get("ollama-cloud/kimi-k3");
  assert.equal(ollamaK3.upstreamModel, "kimi-k3:cloud");
  assert.equal(ollamaK3.requestProfile, "ollama-cloud");
  assert.deepEqual(
    ollamaK3.reasoningLevels.map((level) => level.effort),
    ["low", "high", "max"],
  );
  assert.equal(ollamaK3.defaultEffort, "max");
  assert.equal(ollamaK3.contextWindow, 1_048_576);
  assert.equal(ollamaK3.autoCompact, 940_000);
  assert.deepEqual(ollamaK3.inputModalities, ["text", "image"]);
  // Hosted search is an xAI-backend behavior. Standalone search is limited to
  // provider/model pairs verified against Codex's client-side replay path.
  for (const slug of ["grok-oauth/grok-4.5", "grok-oauth/grok-4.6", "grok-oauth/grok-4.7"]) {
    assert.deepEqual(MODEL_BY_SLUG.get(slug).searchTool, { mode: "hosted" });
  }
  const standaloneSearchSlugs = new Set([
    "opencode-go/glm-5.3-flash",
    "deepseek/deepseek-v4-flash",
    "deepseek/deepseek-v4-flash-vision-exp",
    "opencode-go/deepseek-v4-flash",
    "xiaomi-mimo/mimo-v2.5",
    "zai-coding/glm-5.3",
    "zai-coding/glm-5.3-flash",
  ]);
  for (const model of MODELS) {
    if (["grok-oauth/grok-4.5", "grok-oauth/grok-4.6", "grok-oauth/grok-4.7"].includes(model.slug) || standaloneSearchSlugs.has(model.slug)) continue;
    assert.equal(model.searchTool, undefined, model.slug);
  }
  // Original-detail images are declared per slug on canonical vision
  // flagships only; gateway variants stay conservative until each relay is
  // probed live.
  const originalDetailSlugs = MODELS.filter(
    (model) => model.supportsImageDetailOriginal === true,
  ).map((model) => model.slug);
  assert.deepEqual(originalDetailSlugs.sort(), [
    "anthropic-api/claude-opus-4.8",
    "deepseek/deepseek-v4-flash-vision-exp",
    "grok-api/grok-4.5",
    "grok-api/grok-4.7",
    "grok-oauth/grok-4.5",
    "grok-oauth/grok-4.6",
    "grok-oauth/grok-4.7",
    "kimi-api-cn/kimi-k3",
    "kimi-api/kimi-k3",
    "kimi-oauth/k3",
    "kimi-oauth/kimi-for-coding",
    "kimi-oauth/kimi-for-coding-highspeed",
    "minimax-token-plan/minimax-m3",
    "qwen-plan/qwen3.6-flash",
    "qwen-plan/qwen3.7-max",
    "qwen-plan/qwen3.8-flash",
    "qwen-plan/qwen3.8-max",
    "qwen-plan/qwen3.8-max-preview",
    "xiaomi-mimo/mimo-v2.5",
    "xiaomi-mimo/mimo-v2.6-flash",
    "xiaomi-mimo/mimo-v2.6-pro",
    "xiaomi-mimo/mimo-v2.6-pro-ultraspeed",
  ]);
  for (const slug of originalDetailSlugs) {
    assert.ok(
      MODEL_BY_SLUG.get(slug).inputModalities.includes("image"),
      `${slug} declares original image detail without image input`,
    );
  }
  const minimax = MODEL_BY_SLUG.get("minimax-token-plan/minimax-m3");
  assert.equal(minimax.contextWindow, 1_000_000);
  assert.equal(minimax.autoCompact, 900_000);
  assert.deepEqual(minimax.inputModalities, ["text", "image"]);
  assert.equal(
    MODEL_BY_SLUG.get("opencode-go-responses/gpt-5.6-luna").contextWindow,
    272_000,
  );
  assert.equal(
    MODEL_BY_SLUG.get("commandcode/deepseek-v4-flash").contextWindow,
    1_000_000,
  );
  assert.equal(
    MODEL_BY_SLUG.get("commandcode-messages/claude-opus-4.8").contextWindow,
    1_000_000,
  );
  // Command Code serves Haiku 4.5 only under its dated id. The undated alias
  // every other Anthropic surface accepts is absent from this catalog, so the
  // route 404s the moment the registry shortens it.
  assert.equal(
    MODEL_BY_SLUG.get("commandcode-messages/claude-haiku-4.5").upstreamModel,
    "claude-haiku-4-5-20251001",
  );
  // Documented output_config.effort ladder for Opus 4.8 (default high).
  assert.deepEqual(
    MODEL_BY_SLUG.get("anthropic-api/claude-opus-4.8").reasoningLevels.map((level) => level.effort),
    ["low", "medium", "high", "xhigh", "max"],
  );
  assert.equal(MODEL_BY_SLUG.get("anthropic-api/claude-opus-4.8").defaultEffort, "high");
  const grok = MODEL_BY_SLUG.get("grok-api/grok-4.5");
  assert.equal(grok.contextWindow, 500_000);
  assert.deepEqual(grok.reasoningLevels.map((level) => level.effort), ["low", "medium", "high"]);
  assert.deepEqual(grok.inputModalities, ["text", "image"]);
  const grok46 = MODEL_BY_SLUG.get("grok-oauth/grok-4.6");
  assert.equal(grok46.contextWindow, 500_000);
  assert.deepEqual(
    grok46.reasoningLevels.map((level) => level.effort),
    ["low", "medium", "high", "xhigh"],
  );
  assert.equal(grok46.defaultEffort, "high");
  assert.deepEqual(grok46.inputModalities, ["text", "image"]);
  for (const slug of [
    "grok-oauth/grok-4.6",
    "grok-oauth/grok-4.5",
    "grok-api/grok-4.5",
    "deepseek/deepseek-v4-flash",
    "deepseek/deepseek-v4-flash-vision-exp",
    "deepseek/deepseek-v4-pro",
    "deepseek/deepseek-reasoner",
  ]) {
    assert.equal(MODEL_BY_SLUG.get(slug).supportsReasoningSummaries, true);
  }
  assert.equal(MODEL_BY_SLUG.get("deepseek/deepseek-chat").supportsReasoningSummaries, undefined);
  for (const slug of [
    "deepseek/deepseek-v4-flash",
    "deepseek/deepseek-v4-flash-vision-exp",
    "deepseek/deepseek-v4-pro",
  ]) {
    const model = MODEL_BY_SLUG.get(slug);
    assert.equal(model.contextWindow, 1_048_576);
    assert.equal(model.autoCompact, 900_000);
    assert.match(model.description, /DeepSeek V4/);
  }
  assert.deepEqual(
    MODEL_BY_SLUG.get("deepseek/deepseek-v4-flash").inputModalities,
    ["text"],
  );
  assert.deepEqual(
    MODEL_BY_SLUG.get("deepseek/deepseek-v4-pro").inputModalities,
    ["text"],
  );
  assert.deepEqual(
    MODEL_BY_SLUG.get("deepseek/deepseek-v4-flash-vision-exp").inputModalities,
    ["text", "image"],
  );
});

test("StepFun ships both regional platforms with separate credentials", () => {
  const global = PROVIDERS.get("stepfun-api");
  assert.equal(global.baseUrl, "https://api.stepfun.ai/v1");
  assert.equal(global.baseUrlEnv, "STEPFUN_API_BASE_URL");
  assert.deepEqual(global.credential.environment, ["STEPFUN_API_KEY", "STEP_API_KEY"]);
  assert.equal(global.credential.file, "stepfun-api-key.secret");
  assert.deepEqual(global.credential.keychainServices, ["codex-router-stepfun-api"]);
  const china = PROVIDERS.get("stepfun-api-cn");
  assert.equal(china.baseUrl, "https://api.stepfun.com/v1");
  assert.equal(china.baseUrlEnv, "STEPFUN_API_CN_BASE_URL");
  assert.deepEqual(china.credential.environment, ["STEPFUN_API_CN_KEY"]);
  assert.equal(china.credential.file, "stepfun-api-cn-key.secret");
  assert.deepEqual(china.credential.keychainServices, ["codex-router-stepfun-api-cn"]);
  // Each platform has its own console, so the note rides on every surface that
  // asks for the China key instead of arriving as a 401 inside Codex.
  assert.match(china.planNote, /platform\.stepfun\.com/);
  // A regional twin is the same upstream model on another host: the ids must
  // stay identical, or one region would silently route somewhere else.
  for (const model of ["step-5-preview", "step-3.7-flash", "step-3.5-flash-2603"]) {
    assert.equal(MODEL_BY_SLUG.get(`stepfun-api/${model}`).upstreamModel, model);
    assert.equal(MODEL_BY_SLUG.get(`stepfun-api-cn/${model}`).upstreamModel, model);
  }
  // Documented ladders: Step 5 Preview and 3.7 Flash take low/medium/high,
  // while the agent-tuned 3.5 Flash snapshot documents only low and high.
  assert.deepEqual(
    MODEL_BY_SLUG.get("stepfun-api/step-5-preview").reasoningLevels.map((l) => l.effort),
    ["low", "medium", "high"],
  );
  assert.deepEqual(
    MODEL_BY_SLUG.get("stepfun-api/step-3.5-flash-2603").reasoningLevels.map((l) => l.effort),
    ["low", "high"],
  );
  assert.deepEqual(
    MODEL_BY_SLUG.get("stepfun-api/step-3.7-flash").inputModalities,
    ["text", "image"],
  );
  assert.deepEqual(
    MODEL_BY_SLUG.get("stepfun-api/step-3.5-flash-2603").inputModalities,
    ["text"],
  );
  // The million-token route compacts at the same limit as every other one.
  assert.equal(MODEL_BY_SLUG.get("stepfun-api/step-5-preview").contextWindow, 1_000_000);
  assert.equal(MODEL_BY_SLUG.get("stepfun-api/step-5-preview").autoCompact, 900_000);
});

test("only checked-in Gemini reseller models opt into trailing model-turn trimming", () => {
  assert.equal(
    MODEL_BY_SLUG.get("commandcode/gemini-3.5-flash").requiresTrailingUserTurn,
    true,
  );
  assert.equal(
    MODEL_BY_SLUG.get("commandcode/gemini-3.7-flash").requiresTrailingUserTurn,
    true,
  );
  assert.equal(MODEL_BY_SLUG.get("commandcode/gpt-5.5").requiresTrailingUserTurn, undefined);
});

test("DeepSeek V4 Flash routes opt in to Codex standalone web search", () => {
  for (const slug of [
    "deepseek/deepseek-v4-flash",
    "deepseek/deepseek-v4-flash-vision-exp",
    "opencode-go/deepseek-v4-flash",
  ]) {
    assert.deepEqual(MODEL_BY_SLUG.get(slug)?.searchTool, { mode: "standalone" }, slug);
  }
});

// DeepSeek documents low/high/max for the V4 family and the forwarder already
// maps all three (`deepSeekEffort`). V4 Pro used to advertise only high/max, so
// the Codex picker could not select the lower-effort rung its Flash siblings offer
// (#887). The default stays `high`.
test("DeepSeek V4 Pro on the direct API advertises the same effort ladder as V4 Flash", () => {
  const pro = MODEL_BY_SLUG.get("deepseek/deepseek-v4-pro");
  const flash = MODEL_BY_SLUG.get("deepseek/deepseek-v4-flash");
  assert.deepEqual(
    pro.reasoningLevels.map((level) => level.effort),
    ["low", "high", "max"],
  );
  assert.deepEqual(pro.reasoningLevels, flash.reasoningLevels);
  assert.equal(pro.defaultEffort, "high");
  assert.equal(pro.requestProfile, "deepseek-thinking");
  assert.equal(pro.compHash, "deepseek-v4-pro-v2");
});

test("DeepSeek V4 Flash Vision Exp advertises only verified direct-API capabilities", () => {
  const model = MODEL_BY_SLUG.get("deepseek/deepseek-v4-flash-vision-exp");
  assert.ok(model);
  assert.equal(model.provider, "deepseek");
  assert.equal(model.gatewayModel, "deepseek-v4-flash-vision-exp");
  assert.equal(model.upstreamModel, "deepseek-v4-flash-vision-exp");
  assert.equal(model.listed, true);
  assert.equal(model.requestProfile, "deepseek-thinking");
  assert.equal(model.defaultEffort, "high");
  assert.deepEqual(
    model.reasoningLevels.map((level) => level.effort),
    ["low", "high", "max"],
  );
  assert.equal(model.contextWindow, 1_048_576);
  assert.equal(model.autoCompact, 900_000);
  assert.deepEqual(model.inputModalities, ["text", "image"]);
  assert.equal(model.supportsImageDetailOriginal, true);
  assert.deepEqual(model.searchTool, { mode: "standalone" });
  assert.equal(model.supportsReasoningSummaries, true);
  assert.equal(endpointForModel(model), PROVIDERS.get("deepseek"));
  assert.ok(API_MODELS.includes(model));
});

test("GLM-5.3 on OpenCode Go carries the 1M GLM-5.3 window, not GLM-5.1's 200K", () => {
  const model = MODEL_BY_SLUG.get("opencode-go/glm-5.3");
  assert.equal(model?.contextWindow, 1_000_000);
  assert.equal(model?.autoCompact, 900_000);
  // The sibling GLM entries on this same gateway already serve 1,048,576, so
  // the gateway does not clamp the family; 1M stays conservative against them.
  for (const sibling of ["opencode-go/glm-5.1", "opencode-go/glm-5.2"]) {
    assert.ok(
      MODEL_BY_SLUG.get(sibling)?.contextWindow >= model.contextWindow,
      `${sibling} should not serve less than glm-5.3`,
    );
  }
  // Standalone search stays off: docs/HOW-IT-WORKS.md requires per-route
  // verification that the upstream preserves tool/function-call history, and
  // no probe of the opencode Go relay has been recorded.
  assert.equal(model?.searchTool, undefined);
});

test("GLM-5.3-Flash replaces OpenCode Go's withdrawn Ox Alpha route", () => {
  const model = MODEL_BY_SLUG.get("opencode-go/glm-5.3-flash");
  assert.equal(model?.upstreamModel, "glm-5.3-flash");
  assert.equal(model?.contextWindow, 1_000_000);
  assert.equal(model?.autoCompact, 400_000);
  assert.ok(model.contextWindow - model.autoCompact >= 131_072);
  assert.deepEqual(model?.inputModalities, ["text", "image"]);
  assert.equal(MODEL_SLUG_ALIASES.get("opencode-go/ox-alpha"), model.slug);
  assert.equal(MODEL_SLUG_ALIASES.get("opencode-go/ox-alpha-free"), model.slug);
  assert.equal(MODEL_BY_SLUG.get("opencode-go/ox-alpha"), model);
});

test("OpenCode Go routes retain upstream windows instead of the generic fallback", () => {
  const expected = new Map([
    ["opencode-go/mimo-v2.5", [1_000_000, 850_000, "opencode-go-mimo-v2-5-v2"]],
    ["opencode-go/mimo-v2.5-pro", [1_048_576, 900_000, "opencode-go-mimo-v2-5-pro-v3"]],
    ["opencode-go/hy3", [262_144, 223_000, "opencode-go-hy3-v2"]],
    ["opencode-go-messages/minimax-m2.5", [204_800, 174_000, "opencode-go-messages-minimax-m2-5-v2"]],
    ["opencode-go-messages/minimax-m2.7", [204_800, 174_000, "opencode-go-messages-minimax-m2-7-v2"]],
  ]);

  for (const [slug, [contextWindow, autoCompact, compHash]] of expected) {
    const model = MODEL_BY_SLUG.get(slug);
    assert.equal(model?.contextWindow, contextWindow, slug);
    assert.equal(model?.autoCompact, autoCompact, slug);
    assert.equal(model?.compHash, compHash, slug);
    assert.ok(autoCompact < contextWindow, slug);
  }
  assert.match(
    MODEL_BY_SLUG.get("opencode-go-messages/minimax-m2.7")?.upgradeTo?.markdown,
    /from 200K to 1M tokens/,
  );
});

test("GLM-5.3-Flash on Ollama Cloud uses the :cloud tag and shared profile", () => {
  const model = MODEL_BY_SLUG.get("ollama-cloud/glm-5.3-flash");
  assert.equal(model?.upstreamModel, "glm-5.3-flash:cloud");
  assert.equal(model?.requestProfile, "ollama-cloud-glm-5-3-flash");
  assert.equal(model?.contextWindow, 1_000_000);
  assert.equal(model?.autoCompact, 400_000);
  assert.deepEqual(model?.reasoningLevels.map((level) => level.effort), ["low", "high", "max"]);
  assert.equal(model?.defaultEffort, "max");
  assert.deepEqual(model?.inputModalities, ["text", "image"]);
});

test("GLM-5.3 on Ollama Cloud uses the :cloud tag and shared profile", () => {
  const model = MODEL_BY_SLUG.get("ollama-cloud/glm-5.3");
  assert.equal(model?.upstreamModel, "glm-5.3:cloud");
  assert.equal(model?.requestProfile, "ollama-cloud-glm-5-3");
  assert.equal(model?.contextWindow, 1_000_000);
  assert.equal(model?.autoCompact, 880_000);
  assert.deepEqual(model?.reasoningLevels.map((level) => level.effort), ["low", "high", "max"]);
  assert.equal(model?.defaultEffort, "max");
  assert.deepEqual(model?.inputModalities, ["text"]);
});

test("four additional OpenCode Go Chat routes retain their documented limits and conservative controls", () => {
  const expected = {
    "opencode-go/glm-5": {
      contextWindow: 202_752,
      autoCompact: 165_000,
      outputLimit: 32_768,
      efforts: ["high"],
      modalities: ["text"],
      description: /deprecated/,
    },
    "opencode-go/kimi-k2.5": {
      contextWindow: 262_144,
      autoCompact: 190_000,
      outputLimit: 65_536,
      efforts: ["high"],
      modalities: ["text", "image"],
      description: /deprecated/,
      requestProfile: "auto-tool-choice",
    },
    "opencode-go/longcat-2.0": {
      contextWindow: 1_000_000,
      autoCompact: 850_000,
      outputLimit: 131_072,
      efforts: ["high"],
      modalities: ["text"],
      description: /toggle reasoning but no named effort ladder/,
    },
    "opencode-go/qwen3.5-plus": {
      contextWindow: 262_144,
      autoCompact: 190_000,
      outputLimit: 65_536,
      efforts: ["high"],
      modalities: ["text", "image"],
      description: /deprecated/,
    },
  };

  for (const [slug, metadata] of Object.entries(expected)) {
    const model = MODEL_BY_SLUG.get(slug);
    assert.equal(model.provider, "opencode-go", slug);
    assert.equal(model.requestProfile, metadata.requestProfile, slug);
    assert.equal(model.contextWindow, metadata.contextWindow, slug);
    assert.equal(model.autoCompact, metadata.autoCompact, slug);
    assert.ok(model.contextWindow - model.autoCompact >= metadata.outputLimit, slug);
    assert.deepEqual(model.reasoningLevels.map(({ effort }) => effort), metadata.efforts, slug);
    assert.deepEqual(model.inputModalities, metadata.modalities, slug);
    assert.match(model.description, metadata.description, slug);
    assert.equal(model.multiAgentVersion, undefined, slug);
  }
});

test("GLM-5.3 Coding Plan opts in to GPT-5.6 behavior, concise execution, and standalone search", () => {
  const model = MODEL_BY_SLUG.get("zai-coding/glm-5.3");
  assert.equal(model?.behaviorTemplate, "gpt-5.6-sol");
  assert.equal(model?.instructionOverlay, "efficient-agentic-v2");
  assert.deepEqual(model?.searchTool, { mode: "standalone" });
});

test("Meta models opt out of the apply_patch custom tool", () => {
  for (const slug of [
    "meta/muse-spark-1.2",
    "meta/muse-spark-1.2-contributor",
    "meta/muse-spark-1.1",
  ]) {
    assert.equal(MODEL_BY_SLUG.get(slug).supportsApplyPatchTool, false);
  }
  assert.equal(MODEL_BY_SLUG.get("grok-oauth/grok-4.5").supportsApplyPatchTool, undefined);
});

test("official Xiaomi MiMo routes advertise only verified capabilities", () => {
  const vlm = MODEL_BY_SLUG.get("xiaomi-mimo/mimo-v2.5");
  const pro = MODEL_BY_SLUG.get("xiaomi-mimo/mimo-v2.5-pro");
  for (const model of [pro, vlm]) {
    assert.equal(model.contextWindow, 1_048_576);
    // 900,000 is what every other million-token route in this registry
    // compacts at, including the three other MiMo routes. The 95% this
    // started at left ~52K of headroom on a window Codex is already told to
    // treat as 95% effective, so a turn could grow past the limit before
    // anything compacted it.
    assert.equal(model.autoCompact, 900_000);
    assert.equal(model.defaultEffort, "high");
    assert.deepEqual(model.reasoningLevels, [
      { effort: "high", description: "Deep reasoning" },
    ]);
    assert.equal(model.supportsReasoningSummaries, true);
    assert.equal(model.supportsParallelToolCalls, false);
    assert.deepEqual(model.experimentalSupportedTools, []);
    assert.equal(model.supportsApplyPatchTool, false);
  }
  assert.deepEqual(pro.inputModalities, ["text"]);
  assert.equal(pro.searchTool, undefined);
  assert.deepEqual(vlm.inputModalities, ["text", "image"]);
  assert.equal(vlm.supportsImageDetailOriginal, true);
  assert.deepEqual(vlm.searchTool, { mode: "standalone" });
});

test("deprecated DeepSeek aliases remain routable but stay out of the picker", () => {
  for (const slug of [
    "deepseek/deepseek-chat",
    "deepseek/deepseek-reasoner",
  ]) {
    const model = MODEL_BY_SLUG.get(slug);
    assert.ok(model);
    assert.equal(model.listed, false);
    assert.ok(API_MODELS.includes(model));
  }
});

// Providers that resell the same upstream model and expose the same effort
// ladder must agree on the default. Profiles like qwen-plan always send an
// explicit reasoning_effort, so a divergent default silently gives users a
// weaker tier on one provider than the same model offers on another.
test("resellers of one upstream model share a default effort when their ladders match", () => {
  const groups = new Map();
  for (const model of MODELS) {
    const ladder = (model.reasoningLevels || []).map((level) => level.effort).join(",");
    if (!ladder) continue;
    const key = `${model.upstreamModel || model.slug.split("/").at(-1)}|${ladder}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(model);
  }
  for (const [key, models] of groups) {
    if (models.length < 2) continue;
    const defaults = new Set(models.map((model) => model.defaultEffort));
    assert.equal(
      defaults.size,
      1,
      `${key} disagrees on defaultEffort: ${models
        .map((model) => `${model.slug}=${model.defaultEffort}`)
        .join(", ")}`,
    );
  }
});

// Ollama validates reasoning_effort against high/medium/low/max/none and
// rejects anything else outright, so a level the forwarder cannot map into that
// set would 400 the moment a user picked it. Codex does not expose none, so
// the no-thinking rung is advertised as minimal and mapped to none in
// src/api-forwarder.mjs.
test("Ollama Cloud models advertise only levels the forwarder maps to Ollama", () => {
  const accepted = new Set(["minimal", "low", "medium", "high", "max"]);
  for (const model of MODELS) {
    if (!model.requestProfile?.startsWith("ollama-cloud")) continue;
    for (const level of model.reasoningLevels || []) {
      assert.ok(
        accepted.has(level.effort),
        `${model.slug} advertises ${level.effort}, which Ollama would reject`,
      );
    }
  }
});

// Every model_name has exactly one deployment, so a cooldown can only hide a
// failure -- it turns a 401 into LiteLLM's own 429. See #179.
test("the gateway config disables deployment cooldowns", () => {
  const rendered = renderLiteLlmConfig();
  assert.match(rendered, /router_settings:\n\s+disable_cooldowns: true/);
  const names = [...rendered.matchAll(/^  - model_name: (.+)$/gm)].map((m) => m[1]);
  assert.equal(new Set(names).size, names.length, "one deployment per model_name");
});

test("only Z.ai Coding Plan model groups disable LiteLLM rate-limit retries", () => {
  const rendered = renderLiteLlmConfig();
  for (const model of MODELS.filter(({ provider }) => provider === "zai-coding")) {
    assert.match(
      rendered,
      new RegExp(`${model.gatewayModel}:\\n\\s+RateLimitErrorRetries: 0`),
      model.slug,
    );
  }
  assert.doesNotMatch(rendered, /^  retry_policy:/m);
  assert.doesNotMatch(rendered, /zai-api-glm-5-3:\n\s+RateLimitErrorRetries: 0/);
});

test("LiteLLM configuration is generated from every registry route", () => {
  const rendered = renderLiteLlmConfig();
  for (const model of MODELS) {
    assert.match(rendered, new RegExp(`model_name: "${model.gatewayModel}"`));
  }
  assert.match(rendered, /os\.environ\/CODEX_ROUTER_API_FORWARD_BASE_URL/);
  assert.match(rendered, /os\.environ\/CODEX_ROUTER_ANTHROPIC_FORWARD_BASE_URL/);
  assert.match(rendered, /os\.environ\/GROK_OAUTH_FORWARD_BASE_URL/);
  assert.match(rendered, /os\.environ\/CODEX_ROUTER_INTERNAL_KEY/);
  assert.match(rendered, /model: "anthropic\/anthropic-api-claude-opus-4-8"/);
  assert.match(
    rendered,
    /model: "openai\/responses\/opencode-go-responses-gpt-5-6-luna"/,
  );
  assert.match(
    rendered,
    /model: "openai\/responses\/opencode-go-responses-muse-spark-1-2-contributor"/,
  );
  assert.equal(
    MODELS.some((model) => model.provider === "github-copilot"),
    false,
    "Copilot stays catalog-only until account-visible models are curated",
  );
  assert.match(rendered, /model: "anthropic\/opencode-go-messages-minimax-m3"/);
  const lunaBlock = rendered.slice(
    rendered.indexOf('model_name: "opencode-go-responses-gpt-5-6-luna"'),
    rendered.indexOf('model_name:', rendered.indexOf('model_name: "opencode-go-responses-gpt-5-6-luna"') + 1),
  );
  assert.doesNotMatch(lunaBlock, /use_chat_completions_api/);
  assert.doesNotMatch(rendered, /ANTHROPIC_API_KEY|CLINE_API_KEY|DEEPSEEK_API_KEY|KIMI_API_KEY/);
});

test("curated upgrade prompts point at listed generational successors", () => {
  // The modal only renders when the target slug is in the picker, so every
  // upgradeTo must resolve to a listed model (also enforced at load time).
  for (const model of MODELS) {
    if (model.upgradeTo === undefined) continue;
    const target = MODEL_BY_SLUG.get(model.upgradeTo.model);
    assert.ok(target, `${model.slug} upgrade target exists`);
    assert.equal(target.listed, true, `${model.slug} upgrade target is listed`);
    // Accepting the modal switches the default model, so the target must ride
    // the same credential: same provider, or a variant of the same parent.
    const family = (id) => PROVIDERS.get(id).variantOf || id;
    assert.equal(
      family(target.provider),
      family(model.provider),
      `${model.slug} upgrade target stays on the same credential`,
    );
  }
  assert.equal(
    MODEL_BY_SLUG.get("opencode-go/glm-5.1").upgradeTo.model,
    "opencode-go/glm-5.2",
  );
  assert.equal(
    MODEL_BY_SLUG.get("opencode-go/kimi-k2.6").upgradeTo.model,
    "opencode-go/kimi-k3",
  );
  assert.equal(
    MODEL_BY_SLUG.get("opencode-go-messages/minimax-m2.7").upgradeTo.model,
    "opencode-go-messages/minimax-m3",
  );
});

test("instruction overlays must name a shipped overlay", async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const path = (await import("node:path")).default;
  const { spawnSync } = await import("node:child_process");
  const dir = mkdtempSync(path.join(tmpdir(), "registry-overlay-test-"));
  try {
    const registry = readRegistryDocument("config");
    registry.models = [
      { ...registry.models[0], instructionOverlay: "no-such-overlay" },
      ...registry.models.slice(1),
    ];
    const registryPath = path.join(dir, "providers.json");
    writeFileSync(registryPath, JSON.stringify(registry));
    const result = spawnSync(
      process.execPath,
      ["-e", "import('./src/model-registry.mjs').catch((e)=>{console.error(e.message);process.exit(1);})"],
      { encoding: "utf8", env: { ...process.env, MODEL_ROUTER_REGISTRY: registryPath } },
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, /invalid instructionOverlay/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("static aliases fail closed on checked-in source collisions and missing targets", async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const nodePath = (await import("node:path")).default;
  const { spawnSync } = await import("node:child_process");
  const dir = mkdtempSync(nodePath.join(tmpdir(), "registry-static-alias-test-"));
  const load = (mutate, name) => {
    const document = readRegistryDocument("config");
    mutate(document);
    const registryPath = nodePath.join(dir, name);
    writeFileSync(registryPath, JSON.stringify(document));
    return spawnSync(
      process.execPath,
      [
        "-e",
        "import('./src/model-registry.mjs')"
          + ".catch((e)=>{console.error(e.message);process.exit(1);})",
      ],
      { encoding: "utf8", env: { ...process.env, MODEL_ROUTER_REGISTRY: registryPath } },
    );
  };
  try {
    const collision = load((document) => {
      const source = document.models.find((model) => model.provider === "opencode-go");
      document.models.push({
        ...source,
        slug: "opencode-go/grok-4.5",
        gatewayModel: "opencode-go-static-alias-collision",
        upstreamModel: "static-alias-collision",
        displayName: "Static alias collision",
        description: "Negative registry fixture.",
        compHash: "static-alias-collision-v1",
      });
    }, "collision.json");
    assert.equal(collision.status, 1);
    assert.match(
      collision.stderr,
      /static model slug alias opencode-go\/grok-4\.5 collides with a checked-in model/,
    );

    const missing = load((document) => {
      document.models = document.models.filter(
        (model) => model.slug !== "opencode-go-responses/grok-4.5",
      );
    }, "missing-target.json");
    assert.equal(missing.status, 1);
    assert.match(
      missing.stderr,
      /static model slug alias .* points to unknown model opencode-go-responses\/grok-4\.5/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The router's vision bridge is what gives a text-only model images, so the
// registry may only record an opt-out. A `true` would read as a capability the
// model itself has, which is exactly the claim the bridge must never make.
test("visionBridge may only be set to false", async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const path = (await import("node:path")).default;
  const { spawnSync } = await import("node:child_process");
  const dir = mkdtempSync(path.join(tmpdir(), "registry-vision-test-"));
  try {
    const registry = readRegistryDocument("config");
    registry.models = [
      { ...registry.models[0], visionBridge: true },
      ...registry.models.slice(1),
    ];
    const registryPath = path.join(dir, "providers.json");
    writeFileSync(registryPath, JSON.stringify(registry));
    const result = spawnSync(
      process.execPath,
      ["-e", "import('./src/model-registry.mjs').catch((e)=>{console.error(e.message);process.exit(1);})"],
      { encoding: "utf8", env: { ...process.env, MODEL_ROUTER_REGISTRY: registryPath } },
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, /may only set visionBridge to false/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("requiresTrailingUserTurn must be a boolean", async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const path = (await import("node:path")).default;
  const { spawnSync } = await import("node:child_process");
  const dir = mkdtempSync(path.join(tmpdir(), "registry-trailing-turn-test-"));
  try {
    const registry = readRegistryDocument("config");
    registry.models = [
      { ...registry.models[0], requiresTrailingUserTurn: "yes" },
      ...registry.models.slice(1),
    ];
    const registryPath = path.join(dir, "providers.json");
    writeFileSync(registryPath, JSON.stringify(registry));
    const result = spawnSync(
      process.execPath,
      ["-e", "import('./src/model-registry.mjs').catch((e)=>{console.error(e.message);process.exit(1);})"],
      { encoding: "utf8", env: { ...process.env, MODEL_ROUTER_REGISTRY: registryPath } },
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, /invalid requiresTrailingUserTurn flag/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a checked-in upgrade prompt with an unresolvable target fails the registry load", async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const path = (await import("node:path")).default;
  const { spawnSync } = await import("node:child_process");
  const dir = mkdtempSync(path.join(tmpdir(), "registry-upgrade-test-"));
  try {
    // The merged document round-trips into the single-file registry format
    // that MODEL_ROUTER_REGISTRY overrides still accept.
    const registry = readRegistryDocument("config");
    registry.models = [
      { ...registry.models[0], upgradeTo: { model: "no-such/model", markdown: "Upgrade now" } },
      ...registry.models.slice(1),
    ];
    const registryPath = path.join(dir, "providers.json");
    writeFileSync(registryPath, JSON.stringify(registry));
    const result = spawnSync(
      process.execPath,
      ["-e", "import('./src/model-registry.mjs').catch((e)=>{console.error(e.message);process.exit(1);})"],
      { encoding: "utf8", env: { ...process.env, MODEL_ROUTER_REGISTRY: registryPath } },
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, /upgrades to unknown model no-such\/model/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("serviceTiers require unique non-empty ids and names", async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const nodePath = (await import("node:path")).default;
  const { spawnSync } = await import("node:child_process");
  const dir = mkdtempSync(nodePath.join(tmpdir(), "registry-service-tiers-test-"));
  const load = (serviceTiers) => {
    const registry = readRegistryDocument("config");
    registry.models = [
      { ...registry.models[0], serviceTiers },
      ...registry.models.slice(1),
    ];
    const registryPath = nodePath.join(dir, "providers.json");
    writeFileSync(registryPath, JSON.stringify(registry));
    return spawnSync(
      process.execPath,
      ["-e", "import('./src/model-registry.mjs').catch((e)=>{console.error(e.message);process.exit(1);})"],
      { encoding: "utf8", env: { ...process.env, MODEL_ROUTER_REGISTRY: registryPath } },
    );
  };
  try {
    assert.match(load([{ id: " ", name: "Priority" }]).stderr, /invalid serviceTiers/);
    assert.match(load([{ id: "priority" }]).stderr, /invalid serviceTiers/);
    assert.match(
      load([{ id: "priority", name: "Fast" }, { id: " priority ", name: "Again" }]).stderr,
      /duplicate serviceTiers/,
    );
    const valid = load([{ id: "priority", name: "Fast" }]);
    assert.equal(valid.status, 0, valid.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("isFree is a boolean model tag", async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const nodePath = (await import("node:path")).default;
  const { spawnSync } = await import("node:child_process");
  const dir = mkdtempSync(nodePath.join(tmpdir(), "registry-free-tag-test-"));
  const load = (isFree) => {
    const registry = readRegistryDocument("config");
    registry.models = [{ ...registry.models[0], isFree }, ...registry.models.slice(1)];
    const registryPath = nodePath.join(dir, "providers.json");
    writeFileSync(registryPath, JSON.stringify(registry));
    return spawnSync(
      process.execPath,
      ["-e", "import('./src/model-registry.mjs').catch((e)=>{console.error(e.message);process.exit(1);})"],
      { encoding: "utf8", env: { ...process.env, MODEL_ROUTER_REGISTRY: registryPath } },
    );
  };
  try {
    assert.match(load("yes").stderr, /invalid isFree flag/);
    assert.equal(load(true).status, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("toolSchemaRecursion accepts only \"flatten\"", async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const nodePath = (await import("node:path")).default;
  const { spawnSync } = await import("node:child_process");
  const dir = mkdtempSync(nodePath.join(tmpdir(), "registry-schema-recursion-test-"));
  const load = (toolSchemaRecursion) => {
    const registry = readRegistryDocument("config");
    registry.models = [
      { ...registry.models[0], toolSchemaRecursion },
      ...registry.models.slice(1),
    ];
    const registryPath = nodePath.join(dir, "providers.json");
    writeFileSync(registryPath, JSON.stringify(registry));
    return spawnSync(
      process.execPath,
      ["-e", "import('./src/model-registry.mjs').catch((e)=>{console.error(e.message);process.exit(1);})"],
      { encoding: "utf8", env: { ...process.env, MODEL_ROUTER_REGISTRY: registryPath } },
    );
  };
  try {
    // The field names an executable behavior, so an unrecognized verb has to
    // fail the load rather than be ignored into a silently unrepaired route.
    assert.match(load("sometimes").stderr, /may only set toolSchemaRecursion to "flatten"/);
    assert.match(load(true).stderr, /may only set toolSchemaRecursion to "flatten"/);
    assert.equal(load("flatten").status, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("every Muse Spark route on opencode flattens recursive tool schemas", () => {
  // Meta's Console upstream refuses a $ref cycle on the free and the Go route
  // alike -- both were measured returning the same 400 -- so a route added to
  // one surface without the field would lose whole turns to a bare rejection.
  const muse = MODELS.filter(
    (model) =>
      model.provider.startsWith("opencode") && /muse-spark/u.test(model.upstreamModel),
  );
  assert.ok(muse.length >= 2, "expected checked-in Muse Spark routes on opencode");
  for (const model of muse) {
    assert.equal(
      model.toolSchemaRecursion,
      "flatten",
      `${model.slug} must flatten recursive tool schemas`,
    );
  }
});

test("direct Meta Muse Spark routes flatten recursive tool schemas", () => {
  // Issue #792: Meta's direct Responses endpoint answered a Codex turn carrying
  // a self-referencing tool schema with HTTP 400
  // `Recursive JSON schemas are not currently supported` before inference.
  // 1.3-contributor was verified first; 1.1, 1.2, 1.2-contributor, and 1.3
  // proved the identical rejection on 2026-12-09 via the router
  // (400 on every model with tools, plus input[0] with zero tools),
  // and curated muse-ember-1.1 proved it the same day, so all checked-in
  // Meta Muse routes opt into the cycle-closing-edge repair.
  for (const slug of ["meta/muse-spark-1.1", "meta/muse-spark-1.2", "meta/muse-spark-1.2-contributor", "meta/muse-spark-1.3", "meta/muse-spark-1.3-contributor"]) {
    const verified = MODELS.find((model) => model.slug === slug);
    assert.ok(verified, `expected the checked-in direct Meta route ${slug}`);
    assert.equal(verified.toolSchemaRecursion, "flatten", slug);
  }
});

test("OpenRouter Muse Spark 1.3 Contributor alone opts into recursive-schema repair", () => {
  const verified = MODELS.find(model => model.slug === "openrouter/muse-spark-1.3-contributor");
  assert.ok(verified);
  assert.equal(verified.toolSchemaRecursion, "flatten");
  for (const slug of ["openrouter/muse-spark-1.3", "openrouter/muse-spark-1.2-contributor"]) {
    const control = MODELS.find(model => model.slug === slug);
    assert.ok(control);
    assert.equal(control.toolSchemaRecursion, undefined);
  }
});

test("curated OpenCode Free Muse overlay upgrades text-only image modalities", async () => {
  // An entry curated before modalities were documented keeps ["text"]. The
  // registry overlay must widen it on load the same way it applies isFree and
  // toolSchemaRecursion, or every installed machine would need a re-curate
  // before Codex accepts image paste.
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const nodePath = (await import("node:path")).default;
  const { spawnSync } = await import("node:child_process");
  const dir = mkdtempSync(nodePath.join(tmpdir(), "registry-muse-modalities-"));
  const userModelsPath = nodePath.join(dir, "user-models.json");
  const museId = "muse-spark-1.3-contributor-free";
  writeFileSync(
    userModelsPath,
    JSON.stringify({
      version: 1,
      models: [
        {
          slug: `opencode-free-responses/${museId}`,
          gatewayModel: "opencode-free-responses-muse-spark-1-3-contributor-free",
          upstreamModel: museId,
          provider: "opencode-free-responses",
          listed: true,
          displayName: "Muse Spark 1.3 Contributor (OpenCode Free)",
          description: "text-only curated before modalities were documented",
          priority: 148,
          defaultEffort: "high",
          reasoningLevels: [{ effort: "high", description: "Deep reasoning" }],
          contextWindow: 1_048_576,
          autoCompact: 900_000,
          inputModalities: ["text"],
          isFree: true,
          requestProfile: "auto-tool-choice",
          compHash: "opencode-free-responses-muse-spark-1-3-contributor-free-user-v1",
        },
      ],
    }),
  );
  try {
    const result = spawnSync(
      process.execPath,
      [
        "-e",
        `
          const { MODEL_BY_SLUG } = await import('./src/model-registry.mjs');
          const model = MODEL_BY_SLUG.get('opencode-free-responses/${museId}');
          if (!model) { console.error('missing'); process.exit(2); }
          console.log(JSON.stringify(model.inputModalities));
        `,
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          MODEL_ROUTER_USER_MODELS: userModelsPath,
        },
      },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout.trim()), ["text", "image"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Nous Research free models are tagged isFree, Hermes 4 is not", () => {
  // Six free portal routes via :free upstream ids should be tagged isFree: true
  const freeModels = [
    "nousresearch/longcat-2.0-free",
    "nousresearch/laguna-s-2.1-free",
    "nousresearch/laguna-xs-2.1-free",
    "nousresearch/step-3.7-flash-free",
    "nousresearch/hy3-free",
    "nousresearch/solar-pro4-free",
  ];
  for (const slug of freeModels) {
    const model = MODEL_BY_SLUG.get(slug);
    assert.ok(model, `${slug} should exist in registry`);
    assert.strictEqual(model.isFree, true, `${slug} should be tagged isFree: true`);
  }

  // Hermes 4 models are paid, not free
  const paidModels = [
    "nousresearch/hermes-4-405b",
    "nousresearch/hermes-4-70b",
  ];
  for (const slug of paidModels) {
    const model = MODEL_BY_SLUG.get(slug);
    assert.ok(model, `${slug} should exist in registry`);
    assert.notEqual(model.isFree, true, `${slug} should not be tagged isFree: true`);
  }
});

// A keyless provider skips the credential requirement, which is only safe
// because it cannot reach off-box. Both halves of that bargain are enforced.
test("a keyless provider must be loopback and must not carry a credential", async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const nodePath = (await import("node:path")).default;
  const { spawnSync } = await import("node:child_process");
  const dir = mkdtempSync(nodePath.join(tmpdir(), "registry-keyless-test-"));
  const load = (mutate) => {
    const registry = readRegistryDocument("config");
    mutate(registry);
    const registryPath = nodePath.join(dir, "providers.json");
    writeFileSync(registryPath, JSON.stringify(registry));
    return spawnSync(
      process.execPath,
      ["-e", "import('./src/model-registry.mjs').catch((e)=>{console.error(e.message);process.exit(1);})"],
      { encoding: "utf8", env: { ...process.env, MODEL_ROUTER_REGISTRY: registryPath } },
    );
  };
  try {
    // Off-box endpoint: unauthenticated traffic must never leave the machine.
    const remote = load((registry) => {
      registry.providers = registry.providers.map((provider) =>
        provider.id === "local" ? { ...provider, baseUrl: "https://example.com/v1" } : provider,
      );
    });
    assert.equal(remote.status, 1);
    assert.match(remote.stderr, /must use a loopback baseUrl/);

    // Declaring a credential while claiming to need none is contradictory.
    const keyed = load((registry) => {
      registry.providers = registry.providers.map((provider) =>
        provider.id === "local"
          ? { ...provider, credential: { file: "x.secret", environment: [] } }
          : provider,
      );
    });
    assert.equal(keyed.status, 1);
    assert.match(keyed.stderr, /must not declare a credential/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("credential-free endpoints are allowlisted addresses, at the provider and at the model", async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const nodePath = (await import("node:path")).default;
  const { spawnSync } = await import("node:child_process");
  const dir = mkdtempSync(nodePath.join(tmpdir(), "registry-anonymous-test-"));
  const load = (mutate) => {
    const registry = readRegistryDocument("config");
    mutate(registry);
    const registryPath = nodePath.join(dir, "providers.json");
    writeFileSync(registryPath, JSON.stringify(registry));
    return spawnSync(
      process.execPath,
      ["-e", "import('./src/model-registry.mjs').catch((e)=>{console.error(e.message);process.exit(1);})"],
      { encoding: "utf8", env: { ...process.env, MODEL_ROUTER_REGISTRY: registryPath } },
    );
  };
  try {
    const redirected = load((registry) => {
      registry.providers = registry.providers.map((provider) =>
        provider.id === "opencode-free"
          ? { ...provider, baseUrl: "https://example.com/v1" }
          : provider,
      );
    });
    assert.equal(redirected.status, 1);
    assert.match(redirected.stderr, /anonymous provider opencode-free must use its fixed official endpoint/);

    const redirectedResponses = load((registry) => {
      registry.providers = registry.providers.map((provider) =>
        provider.id === "opencode-free-responses"
          ? { ...provider, baseUrl: "https://example.com/v1" }
          : provider,
      );
    });
    assert.equal(redirectedResponses.status, 1);
    assert.match(
      redirectedResponses.stderr,
      /anonymous provider opencode-free-responses must use its fixed official endpoint/,
    );

    const invalidAllowlist = load((registry) => {
      registry.providers = registry.providers.map((provider) =>
        provider.id === "opencode-free-responses"
          ? { ...provider, anonymousModels: [] }
          : provider,
      );
    });
    assert.equal(invalidAllowlist.status, 1);
    assert.match(
      invalidAllowlist.stderr,
      /anonymous provider opencode-free-responses requires a valid anonymousModels allowlist/,
    );

    const wrongPolicy = load((registry) => {
      registry.providers = registry.providers.map((provider) =>
        provider.id === "opencode-free-responses"
          ? { ...provider, anonymousModelPolicy: "opencode-console" }
          : provider,
      );
    });
    assert.equal(wrongPolicy.status, 1);
    assert.match(
      wrongPolicy.stderr,
      /may declare anonymousModels only with explicit-models policy/,
    );

    const wrongResponseModel = load((registry) => {
      registry.models.push({
        slug: "opencode-free-responses/x-preview-f-free",
        gatewayModel: "opencode-free-responses-x-preview-f-free",
        upstreamModel: "x-preview-f-free",
        provider: "opencode-free-responses",
        listed: true,
      });
    });
    assert.equal(wrongResponseModel.status, 1);
    assert.match(
      wrongResponseModel.stderr,
      /anonymous provider opencode-free-responses only accepts its documented free-model ids/,
    );

    const keyed = load((registry) => {
      registry.providers = registry.providers.map((provider) =>
        provider.id === "kilo-free"
          ? { ...provider, credential: { file: "unexpected.secret", environment: [] } }
          : provider,
      );
    });
    assert.equal(keyed.status, 1);
    assert.match(keyed.stderr, /anonymous provider kilo-free must not declare keyless or credential metadata/);

    // Everything below is the same guarantee one level down. A per-model
    // endpoint moves the address out of the provider and into the model, so a
    // JSON fragment is the thing that must not be able to widen it.
    const customModel = (mutate) => (registry) => {
      registry.models = registry.models.map((model) =>
        model.provider === "custom" ? mutate(model) : model,
      );
    };

    // The address is the security boundary for a credential-free endpoint, so
    // it is allowlisted in code and a fragment cannot repoint it.
    const redirectedModel = load(customModel((model) => ({
      ...model,
      endpoint: { ...model.endpoint, baseUrl: "https://example.com/v1" },
    })));
    assert.equal(redirectedModel.status, 1);
    assert.match(
      redirectedModel.stderr,
      /model custom\/qwen3\.8-27b anonymous endpoint must use its allowlisted address/,
    );

    // An environment override would walk straight around that allowlist.
    const overridden = load(customModel((model) => ({
      ...model,
      endpoint: { ...model.endpoint, baseUrlEnv: "CUSTOM_BASE_URL" },
    })));
    assert.equal(overridden.status, 1);
    assert.match(
      overridden.stderr,
      /must not allow a baseUrl override without a credential/,
    );

    // Exactly one auth story per endpoint: two would leave a silent winner.
    const doubled = load(customModel((model) => ({
      ...model,
      endpoint: {
        ...model.endpoint,
        credential: { file: "custom.secret", environment: ["CUSTOM_API_KEY"] },
      },
    })));
    assert.equal(doubled.status, 1);
    assert.match(
      doubled.stderr,
      /must declare exactly one of anonymous, keyless, or credential/,
    );

    // The keyless rule is about the address, not the flag: an endpoint that
    // sends no credential may only talk to this machine.
    const offBox = load(customModel((model) => ({
      ...model,
      endpoint: { baseUrl: "https://example.com/v1", keyless: true },
    })));
    assert.equal(offBox.status, 1);
    assert.match(offBox.stderr, /keyless endpoint must use a loopback baseUrl/);

    // Identity is derived from the model. A fragment that set it could point
    // one model's credential file at another model's secret.
    const forged = load(customModel((model) => ({
      ...model,
      endpoint: { ...model.endpoint, id: "deepseek" },
    })));
    assert.equal(forged.status, 1);
    assert.match(forged.stderr, /endpoint must not declare id or kind/);

    // A container has no address of its own; two answers to "where does this
    // go" would have a silent winner.
    const addressedContainer = load((registry) => {
      registry.providers = registry.providers.map((provider) =>
        provider.id === "custom"
          ? { ...provider, baseUrl: "https://example.com/v1" }
          : provider,
      );
    });
    assert.equal(addressedContainer.status, 1);
    assert.match(
      addressedContainer.stderr,
      /per-model-endpoint provider custom must not declare baseUrl/,
    );

    // And the reverse: an endpoint on a provider that already is one would be
    // silently ignored today and quietly obeyed after any future refactor.
    const strayEndpoint = load((registry) => {
      registry.models = registry.models.map((model) =>
        model.provider === "deepseek"
          ? { ...model, endpoint: { baseUrl: "https://example.com/v1" } }
          : model,
      );
    });
    assert.equal(strayEndpoint.status, 1);
    assert.match(
      strayEndpoint.stderr,
      /declares an endpoint but deepseek is not a per-model-endpoint provider/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the Copilot auth profile cannot be attached to another provider", async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const nodePath = (await import("node:path")).default;
  const { spawnSync } = await import("node:child_process");
  const dir = mkdtempSync(nodePath.join(tmpdir(), "registry-copilot-profile-test-"));
  try {
    const registry = readRegistryDocument("config");
    registry.providers = registry.providers.map((provider) =>
      provider.id === "deepseek" ? { ...provider, authProfile: "github-copilot" } : provider,
    );
    const registryPath = nodePath.join(dir, "providers.json");
    writeFileSync(registryPath, JSON.stringify(registry));
    const result = spawnSync(
      process.execPath,
      ["-e", "import('./src/model-registry.mjs').catch((e)=>{console.error(e.message);process.exit(1);})"],
      { encoding: "utf8", env: { ...process.env, MODEL_ROUTER_REGISTRY: registryPath } },
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, /requires the github-copilot Responses provider/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the Copilot auth profile cannot be attached to an OAuth provider", async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const nodePath = (await import("node:path")).default;
  const { spawnSync } = await import("node:child_process");
  const dir = mkdtempSync(nodePath.join(tmpdir(), "registry-copilot-oauth-test-"));
  try {
    const registry = readRegistryDocument("config");
    registry.providers = registry.providers.map((provider) =>
      provider.id === "kimi-oauth" ? { ...provider, authProfile: "github-copilot" } : provider,
    );
    const registryPath = nodePath.join(dir, "providers.json");
    writeFileSync(registryPath, JSON.stringify(registry));
    const result = spawnSync(
      process.execPath,
      ["-e", "import('./src/model-registry.mjs').catch((e)=>{console.error(e.message);process.exit(1);})"],
      { encoding: "utf8", env: { ...process.env, MODEL_ROUTER_REGISTRY: registryPath } },
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, /requires the github-copilot Responses provider/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// LiteLLM retries every status of 500 and above twice. ClinePass can answer
// HTTP 200 and still declare the result unsuccessful, which the forwarder
// reports as a 500, so its deployments are single-shot: the prompt must not
// reach Cline three times for a result the origin already produced.
test("ClinePass deployments are single-shot inside LiteLLM, and only they are", () => {
  const rendered = renderLiteLlmConfig();
  const blocks = [...rendered.matchAll(/  - model_name: "([^"]+)"\n([\s\S]*?)(?=\n  - model_name:|\nlitellm_settings:)/g)];
  const clinePass = MODELS.filter((model) => model.provider === "clinepass").map((model) => model.gatewayModel);
  assert.ok(clinePass.length > 0);
  for (const gatewayModel of clinePass) {
    const block = blocks.find((entry) => entry[1] === gatewayModel);
    assert.ok(block, gatewayModel);
    assert.match(block[2], /^      num_retries: 0$/m, gatewayModel);
  }
  const deepSeek = blocks.find((entry) => entry[1] === "deepseek-v4-flash");
  assert.ok(deepSeek);
  assert.doesNotMatch(deepSeek[2], /num_retries/);
});

// The OpenAI-compatible surface silently ignores num_ctx, so a local model
// routed through it gets Ollama's maximum context -- a ~15 GB KV cache for ~2 GB
// of weights, which overflows a 16 GB machine and drops inference onto the CPU.
// Local models therefore route with Ollama's own protocol, which honours it.
test("local models route with Ollama's native protocol and a bounded context", () => {
  const rendered = renderLiteLlmConfig();
  const openAiRoutes = rendered.match(/model: "openai\/local-[^"]+"/g);
  assert.equal(openAiRoutes, null, "a local model must not use the OpenAI-compatible surface");
  for (const block of rendered.matchAll(/model: "ollama_chat\/[^"]+"([\s\S]*?)(?=\n\s*- model_name:|\nlitellm_settings:)/g)) {
    assert.match(
      block[1],
      /num_retries: 0/,
      "a deterministic local rejection must not be repeated inside LiteLLM",
    );
  }
  // Every non-local model keeps the forwarder path untouched.
  assert.match(rendered, /model: "openai\/deepseek-v4-pro"/);
});

test("a keyless provider's baseUrl override must stay on loopback", () => {
  const local = PROVIDERS.get("local");
  assert.ok(local?.keyless, "the local provider is the keyless reference case");

  // The loader only proves the checked-in URL; the override arrives at request
  // time. A non-loopback override on a keyless provider is refused in favor of
  // the registry URL, because a keyless request carries no credential.
  const refused = resolveProviderBaseUrl(local, {
    [local.baseUrlEnv]: "https://attacker.example/v1",
  });
  assert.equal(refused.baseUrl, String(local.baseUrl).replace(/\/+$/, ""));
  assert.equal(refused.refusedOverride, "https://attacker.example/v1");

  // A loopback override is the supported way to move the local port.
  const moved = resolveProviderBaseUrl(local, {
    [local.baseUrlEnv]: "http://127.0.0.1:11435/v1",
  });
  assert.equal(moved.baseUrl, "http://127.0.0.1:11435/v1");
  assert.equal(moved.refusedOverride, undefined);

  // A credentialed provider keeps its override: the request authenticates
  // itself, so pointing it elsewhere is configuration, not a leak.
  const deepseek = PROVIDERS.get("deepseek");
  assert.ok(deepseek && !deepseek.keyless);
  const overridden = resolveProviderBaseUrl(deepseek, {
    [deepseek.baseUrlEnv]: "https://proxy.example/v1/",
  });
  assert.equal(overridden.baseUrl, "https://proxy.example/v1");
  assert.equal(overridden.refusedOverride, undefined);
});

test("opencode's DeepSeek models never receive a forced tool_choice", () => {
  // Console Go serves DeepSeek V4 in thinking mode, which answers HTTP 400 to
  // tool_choice "required" ("Thinking mode does not support this tool_choice")
  // while calling tools correctly under "auto" — both halves observed live on
  // 2026-08-15. Per AGENTS.md that is exactly the per-model auto-tool-choice
  // case: the restriction belongs to the upstream behind the reseller, so the
  // router downgrades the forced choice for these two slugs and no others.
  for (const slug of [
    "opencode-go/deepseek-v4-flash",
    "opencode-go/deepseek-v4-pro",
    // Same class, observed 2026-08-15 in the full sweep: 400 on required
    // (Kimi K2.7 Code on the chat route), clean probe calls under auto.
    "opencode-go/kimi-k2.7-code",
  ]) {
    assert.equal(MODEL_BY_SLUG.get(slug).requestProfile, "auto-tool-choice", slug);
  }
  for (const slug of [
    "opencode-go-messages/qwen3.6-plus",
    "opencode-go-messages/qwen3.7-max",
    "opencode-go-messages/qwen3.7-plus",
    "opencode-go-messages/qwen3.8-flash",
    "opencode-go-messages/qwen3.8-max",
  ]) {
    assert.equal(MODEL_BY_SLUG.get(slug).requestProfile, "omit-tool-choice", slug);
  }
  // The sibling opencode routes keep their defaults: the probe proved nothing
  // about them, and a provider-wide default is what the rule forbids. (kimi-k3
  // carries its own effort profile, so it is not a clean control here.)
  for (const slug of ["opencode-go/glm-5.3", "opencode-go-responses/grok-4.5", "opencode-go/mimo-v2.5"]) {
    assert.equal(MODEL_BY_SLUG.get(slug).requestProfile, undefined, slug);
  }
  assert.equal(MODEL_BY_SLUG.get("opencode-go-messages/minimax-m3").requestProfile, undefined);
  const goGrok = MODEL_BY_SLUG.get("opencode-go-responses/grok-4.5");
  assert.equal(goGrok.provider, "opencode-go-responses");
  assert.equal(PROVIDERS.get(goGrok.provider).protocol, "openai-responses");
  assert.equal(
    MODEL_SLUG_ALIASES.get("opencode-go/grok-4.5"),
    "opencode-go-responses/grok-4.5",
  );
  assert.equal(
    MODEL_SLUG_ALIASES.get("opencode-go/ox-alpha"),
    "opencode-go/glm-5.3-flash",
  );
  assert.equal(
    MODEL_SLUG_ALIASES.get("opencode-go/ox-alpha-free"),
    "opencode-go/glm-5.3-flash",
  );
  assert.equal(MODEL_BY_SLUG.get("opencode-go/grok-4.5"), goGrok);
});

test("Muse Spark 1.2 routes normalize forced tool choices model-by-model", () => {
  // Live probes on 2026-09-01 proved that Muse Spark 1.2 calls tools under
  // `auto` but rejects `required` on both Command Code and Console Go. The
  // restriction follows the upstream model, so every checked-in route for the
  // regular or Contributor model carries the same narrow compatibility repair.
  for (const slug of [
    "commandcode/muse-spark-1.2",
    "meta/muse-spark-1.2",
    "meta/muse-spark-1.2-contributor",
    "nousresearch/muse-spark-1.2-contributor",
    "opencode-go-responses/muse-spark-1.2-contributor",
    "openrouter/muse-spark-1.2",
    "openrouter/muse-spark-1.2-contributor",
  ]) {
    assert.equal(MODEL_BY_SLUG.get(slug)?.requestProfile, "auto-tool-choice", slug);
  }

  // The repair is not a Command Code, Meta, Nous, or Console Go default.
  for (const slug of [
    "commandcode/gpt-5.6-sol",
    "meta/muse-spark-1.1",
    "nousresearch/glm-5.3",
    "opencode-go-responses/gpt-5.6-luna",
  ]) {
    assert.equal(MODEL_BY_SLUG.get(slug)?.requestProfile, undefined, slug);
  }
});

// A desktop delete control may only offer routes that curation can actually
// prune. The overlay is what decides that, and after the merge both sides are
// normalized into the same shape -- so the distinction has to be recorded while
// it is still known, or a checked-in route ends up wearing a delete button that
// could never remove it.
test("locally curated slugs are marked, and no checked-in route is", async () => {
  const { LOCAL_MODEL_SLUGS, CHECKED_IN_MODELS } = await import("../src/model-registry.mjs");
  // This file loads the registry against an empty overlay.
  assert.equal(LOCAL_MODEL_SLUGS.size, 0, "an empty overlay marks nothing as local");
  assert.ok(CHECKED_IN_MODELS.length > 0);
});

test("a populated overlay marks its own routes local and leaves the checked-in tree alone", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "registry-local-slugs-"));
  const file = path.join(dir, "user-models.json");
  // An upstream id no checked-in route claims, so the merge keeps it rather
  // than skipping it as a duplicate.
  const slug = "fireworks/router-test-local-only";
  writeFileSync(file, JSON.stringify({
    version: 1,
    models: [{
      slug,
      gatewayModel: "fireworks-router-test-local-only",
      upstreamModel: "accounts/fireworks/models/router-test-local-only",
      provider: "fireworks",
      listed: true,
      displayName: "router-test-local-only (curated)",
      description: "Fixture model for the local-slug assertion.",
      priority: 100,
      defaultEffort: "high",
      reasoningLevels: [{ effort: "high", description: "Adaptive reasoning" }],
      contextWindow: 131072,
      autoCompact: 110000,
      inputModalities: ["text"],
      compHash: "fireworks-router-test-local-only-user-v1",
    }],
  }));
  try {
    const result = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `const { LOCAL_MODEL_SLUGS, MODELS, CHECKED_IN_MODELS } = await import(${
          JSON.stringify(pathToFileURL(path.join(root, "src", "model-registry.mjs")).href)
        });
         const checkedIn = new Set(CHECKED_IN_MODELS.map((model) => model.slug));
         process.stdout.write(JSON.stringify({
           local: [...LOCAL_MODEL_SLUGS],
           routed: MODELS.some((model) => model.slug === ${JSON.stringify(slug)}),
           leaked: [...LOCAL_MODEL_SLUGS].filter((value) => checkedIn.has(value)),
         }));`,
      ],
      {
        cwd: root,
        encoding: "utf8",
        env: { ...process.env, MODEL_ROUTER_USER_MODELS: file, MODEL_ROUTER_STATE_DIR: dir },
      },
    );
    assert.equal(result.status, 0, result.stderr);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.routed, true, "the fixture model must survive the merge");
    assert.deepEqual(parsed.local, [slug]);
    // The guarantee the delete control depends on.
    assert.deepEqual(parsed.leaked, [], "a checked-in slug must never be marked local");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("registry fragments saved with a UTF-8 byte-order mark still load", () => {
  // PowerShell's Set-Content and Notepad on Windows write UTF-8 with a BOM,
  // which JSON.parse rejects as an unexpected token (#887).
  const dir = mkdtempSync(path.join(os.tmpdir(), "registry-bom-test-"));
  try {
    const registryPath = path.join(dir, "providers.json");
    writeFileSync(registryPath, `﻿${JSON.stringify(readRegistryDocument("config"), null, 2)}\n`);
    const document = readRegistryDocument(registryPath);
    assert.ok(document.models.some((model) => model.slug === "deepseek/deepseek-v4-pro"));

    const vendor = path.join(dir, "tree", "deepseek");
    mkdirSync(vendor, { recursive: true });
    for (const name of ["deepseek.json", "deepseek-v4-pro.json"]) {
      const text = readFileSync(path.join(root, "config", "deepseek", name), "utf8");
      writeFileSync(path.join(vendor, name), `﻿${text}`);
    }
    const merged = readRegistryDocument(path.join(dir, "tree"));
    assert.ok(merged.models.some((model) => model.slug === "deepseek/deepseek-v4-pro"));
    assert.ok(merged.providers.some((provider) => provider.id === "deepseek"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
