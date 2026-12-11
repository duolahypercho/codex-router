import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// curate-models.mjs validates process.argv at module scope and exits when the
// provider is missing, so give it a real invocation before importing. This is
// the flow PR #76 tried to bypass by hardcoding models, and it had no test
// coverage of any kind.
const savedArgv = [...process.argv];
process.argv = [process.argv[0], "curate-models.mjs", "gemini-api"];
const {
  curatedSizing,
  mergeCurationIntoCurrent,
  normalizeCurationModels,
  parseEfforts,
  parseRequestProfile,
  planCuration,
  renderRows,
  uniformProviderFamilyRequestProfile,
  uniformProviderFamilySupportsApplyPatchTool,
  uniformProviderFamilyToolSchemaRecursion,
} =
  await import("../src/curate-models.mjs");
const {
  curatedModelBlockReason,
  curatedModelContextLength,
  curatedModelDescription,
  curatedModelIds,
  curatedModelInputModalities,
  curatedModelOutputLimit,
  curatedModelProviderId,
  curatedModelReasoningLevels,
  curatedModelRequestProfile,
  curationProviderIds,
} = await import("../src/opencode-curation.mjs");
const { CHECKED_IN_MODELS, MODEL_BY_SLUG } = await import("../src/model-registry.mjs");
const {
  DEFAULT_AUTO_COMPACT,
  DEFAULT_CONTEXT_WINDOW,
  hasDefaultUserModelReasoning,
  userModelEntry,
  userModelIdentity,
} = await import("../src/user-models.mjs");
process.argv = savedArgv;
process.exitCode = 0;

const curated = (upstreamModel, metadata = {}) => ({
  upstreamModel,
  provider: "fireworks",
  ...metadata,
});

test("curation merges current unrelated providers and rejects stale same-provider edits", () => {
  const mine = curated("accounts/fireworks/models/kimi-k3");
  const other = { ...curated("openrouter/other"), provider: "openrouter" };
  const replacement = curated("accounts/fireworks/models/deepseek-v4-flash");
  assert.deepEqual(
    mergeCurationIntoCurrent([mine, other], {
      providerId: "fireworks",
      expectedMine: [mine],
      nextMine: [replacement],
    }),
    [other, replacement],
  );
  assert.throws(
    () => mergeCurationIntoCurrent(
      [replacement, other],
      { providerId: "fireworks", expectedMine: [mine], nextMine: [replacement] },
    ),
    /changed while this command was running/,
  );
});

test("OpenCode curation keeps each endpoint family on its documented protocol", () => {
  assert.deepEqual(curationProviderIds("opencode-free"), [
    "opencode-free",
    "opencode-free-responses",
  ]);
  assert.deepEqual(curationProviderIds("opencode-free-responses"), [
    "opencode-free",
    "opencode-free-responses",
  ]);
  assert.deepEqual(curationProviderIds("opencode-zen"), [
    "opencode-zen",
    "opencode-zen-messages",
    "opencode-zen-responses",
  ]);
  assert.deepEqual(curationProviderIds("opencode-zen-messages"), [
    "opencode-zen",
    "opencode-zen-messages",
    "opencode-zen-responses",
  ]);
  assert.deepEqual(curationProviderIds("opencode-go"), [
    "opencode-go",
    "opencode-go-messages",
    "opencode-go-responses",
  ]);
  assert.deepEqual(curationProviderIds("opencode-go-messages"), [
    "opencode-go",
    "opencode-go-messages",
    "opencode-go-responses",
  ]);
  for (const model of CHECKED_IN_MODELS.filter(({ provider }) => provider.startsWith("opencode-go"))) {
    assert.equal(
      curatedModelProviderId("opencode-go", model.upstreamModel),
      model.provider,
      model.slug,
    );
  }
  // Client-gated, so its documented protocol is only resolved for an entry
  // that already exists; a fresh candidate is refused before the wire matters.
  assert.equal(
    curatedModelProviderId("opencode-free", "muse-spark-1.2-contributor-free", {
      existingProvider: "opencode-free",
    }),
    "opencode-free-responses",
  );
  assert.equal(
    curatedModelProviderId("opencode-zen", "muse-spark-1.2"),
    "opencode-zen-responses",
  );
  assert.equal(
    curatedModelProviderId("opencode-zen", "claude-sonnet-4-5"),
    "opencode-zen-messages",
  );
  assert.equal(curatedModelProviderId("opencode-zen", "glm-5.3"), "opencode-zen");
  assert.match(
    curatedModelBlockReason("opencode-zen", "gemini-3-pro") || "",
    /Google's native protocol/,
  );
  assert.equal(curatedModelBlockReason("opencode-go", "grok-4.5"), undefined);
  // #1131: each id's OpenCode Go catalog `api` object names exactly one wire.
  // minimax-m3 is Messages while minimax-m3.1-flash is Chat, so these stay
  // explicit per-id entries rather than a family prefix.
  for (const [model, provider] of [
    ["gpt-6-luna", "opencode-go-responses"],
    ["claude-haiku-5-5", "opencode-go-messages"],
    ["minimax-m3.1-flash", "opencode-go"],
    ["kimi-k3.1-pro", "opencode-go"],
    ["hy4", "opencode-go"],
    ["iceman-contributor-free", "opencode-go"],
    ["longcat-2.5-free", "opencode-go"],
    ["step-5-preview", "opencode-go"],
    ["minimax-m3", "opencode-go-messages"],
  ]) {
    assert.equal(curatedModelBlockReason("opencode-go", model), undefined, model);
    assert.equal(curatedModelProviderId("opencode-go", model), provider, model);
  }
  assert.equal(curatedModelBlockReason("opencode-go", "gemini-4-argon-contributor"), undefined);
  assert.equal(curatedModelBlockReason("opencode-go", "gemini-4-argon"), undefined);
  assert.equal(curatedModelProviderId("opencode-go", "gemini-4-argon"), "opencode-go");
  assert.equal(
    curatedModelProviderId("opencode-go", "gemini-4-argon-contributor"),
    "opencode-go",
  );
  assert.equal(
    curatedModelContextLength("opencode-go", "gemini-4-argon-contributor"),
    1_048_576,
  );
  assert.deepEqual(
    curatedModelInputModalities("opencode-go", "gemini-4-argon-contributor"),
    ["text", "image"],
  );
  assert.deepEqual(
    curatedModelReasoningLevels("opencode-go", "gemini-4-argon-contributor"),
    ["low", "medium", "high"],
  );
  assert.match(
    curatedModelBlockReason("opencode-go", "future-responses-only-model"),
    /provider catalog lists future-responses-only-model.*has not verified whether the model uses Chat, Messages, Responses, or Gemini.*router compatibility limitation.*future update/s,
  );
  assert.throws(
    () => curatedModelProviderId("opencode-go", "future-responses-only-model"),
    /cannot be added safely/,
  );
  assert.equal(
    curatedModelProviderId("opencode-go", "existing-private-model", {
      existingProvider: "opencode-go-responses",
    }),
    "opencode-go-responses",
  );
});

test("OpenCode Free Muse curation carries its model-specific tool-choice repair", () => {
  assert.equal(
    curatedModelRequestProfile("opencode-free", "muse-spark-1.2-contributor-free"),
    "auto-tool-choice",
  );
  assert.equal(
    curatedModelRequestProfile("opencode-free", "muse-spark-1.3-contributor-free"),
    "auto-tool-choice",
  );
  assert.equal(curatedModelRequestProfile("opencode-free", "nemotron-3-ultra-free"), undefined);
});

test("Command Code curation accepts only its exact certified Chat and Messages routes", () => {
  assert.deepEqual(curationProviderIds("commandcode"), [
    "commandcode",
    "commandcode-messages",
  ]);
  assert.deepEqual(curationProviderIds("commandcode-messages"), [
    "commandcode",
    "commandcode-messages",
  ]);
  for (const model of CHECKED_IN_MODELS.filter(({ provider }) => (
    provider === "commandcode" || provider === "commandcode-messages"
  ))) {
    assert.equal(
      curatedModelProviderId("commandcode", model.upstreamModel),
      model.provider,
      model.slug,
    );
  }
  assert.match(
    curatedModelBlockReason("commandcode", "claude-future-messages-only"),
    /provider catalog lists claude-future-messages-only.*has not verified whether the model uses Chat or Messages.*router compatibility limitation.*future update/s,
  );
  for (const model of ["gpt-5.3-codex", "gpt-5.4", "gpt-5.4-mini"]) {
    assert.match(
      curatedModelBlockReason("commandcode", model),
      new RegExp(`provider catalog lists ${model}.*router compatibility limitation`, "s"),
    );
  }
  assert.throws(
    () => curatedModelProviderId("commandcode", "claude-future-messages-only"),
    /cannot be added safely/,
  );
  assert.equal(
    curatedModelProviderId("commandcode", "existing-private-model", {
      existingProvider: "commandcode-messages",
    }),
    "commandcode-messages",
  );
});

test("scripted OpenCode curation refuses an uncertified discovered protocol route", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "curate-models-opencode-blocked-"));
  const fixture = path.join(dir, "models.json");
  writeFileSync(fixture, JSON.stringify({ data: [{ id: "future-responses-only-model" }] }));
  try {
    const result = spawnSync(
      process.execPath,
      [
        path.join(root, "src", "curate-models.mjs"),
        "opencode-go",
        "--models",
        "future-responses-only-model",
        "--fixture",
        fixture,
        "--no-apply",
      ],
      {
        cwd: root,
        encoding: "utf8",
        env: {
          ...process.env,
          CODEX_ROUTER_STATE_DIR: dir,
          MODEL_ROUTER_USER_MODELS: path.join(dir, "user-models.json"),
          OPENCODE_API_KEY: "",
        },
      },
    );
    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      /provider catalog lists future-responses-only-model.*cannot be added safely/s,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// OpenCode free ids that need the public CLI fingerprint are curatable now
// that the free lane sends it. Withdrawn free ids stay refused.
test("fingerprint free ids can be curated; withdrawn OpenCode Free ids stay refused", () => {
  for (const id of [
    "big-pickle",
    "beam-free",
    "flint-40b-free",
    "mimo-v2.6-flash-free",
    "deepseek-v4.1-flash-free",
    "glm-5.3-flash-free",
    "nemotron-3.5-lightning-free",
    "nemotron-3.5-super-vl-free",
  ]) {
    assert.equal(curatedModelBlockReason("opencode-free", id), undefined, id);
    assert.equal(curatedModelProviderId("opencode-free", id), "opencode-free", id);
  }
  // The ids Zen has withdrawn are refused: the id no longer exists.
  for (const id of [
    "deepseek-v4-flash-free",
    "hy3-free",
    "laguna-s-2.1-free",
    "mimo-v2.5-free",
    "muse-spark-1.2-contributor-free",
    "muse-spark-1.3-contributor-free",
    "nemotron-3-ultra-free",
  ]) {
    const reason = curatedModelBlockReason("opencode-free", id);
    assert.equal(typeof reason, "string", `${id} is not refused`);
    assert.match(reason, /has withdrawn/);
    assert.throws(() => curatedModelProviderId("opencode-free", id), /has withdrawn/);
  }
});

// Withdrawn / previously gated ids already curated must still resolve. A row the
// operator already has: curation resolves every stored entry through the same
// function, and refusing those would strand them short of their documented
// provider and metadata.
test("a gated id already curated still resolves to its documented route", () => {
  assert.equal(
    curatedModelProviderId("opencode-free", "muse-spark-1.2-contributor-free", {
      existingProvider: "opencode-free",
    }),
    "opencode-free-responses",
  );
  assert.equal(
    curatedModelProviderId("opencode-free", "mimo-v2.6-flash-free", {
      existingProvider: "opencode-free",
    }),
    "opencode-free",
  );
  const stored = userModelEntry({
    providerId: "opencode-free",
    upstreamId: "nemotron-3-ultra-free",
    priority: 154,
  });
  const [normalized] = normalizeCurationModels([stored], "opencode-free");
  assert.equal(normalized.contextWindow, 1_000_000);
  assert.equal(normalized.autoCompact, 850_000);
});

test("scripted OpenCode Free curation refuses a withdrawn id by name", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "curate-models-opencode-free-withdrawn-"));
  const fixture = path.join(dir, "models.json");
  writeFileSync(fixture, JSON.stringify({ data: [{ id: "hy3-free" }] }));
  try {
    const result = spawnSync(
      process.execPath,
      [
        path.join(root, "src", "curate-models.mjs"),
        "opencode-free",
        "--models",
        "hy3-free",
        "--fixture",
        fixture,
        "--no-apply",
      ],
      {
        cwd: root,
        encoding: "utf8",
        env: {
          ...process.env,
          CODEX_ROUTER_STATE_DIR: dir,
          MODEL_ROUTER_USER_MODELS: path.join(dir, "user-models.json"),
          OPENCODE_API_KEY: "",
        },
      },
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, /has withdrawn hy3-free/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("scripted Command Code curation refuses an uncertified discovered protocol route", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "curate-models-commandcode-blocked-"));
  const fixture = path.join(dir, "models.json");
  writeFileSync(fixture, JSON.stringify({ data: [{ id: "claude-future-messages-only" }] }));
  try {
    const result = spawnSync(
      process.execPath,
      [
        path.join(root, "src", "curate-models.mjs"),
        "commandcode",
        "--models",
        "claude-future-messages-only",
        "--fixture",
        fixture,
        "--no-apply",
      ],
      {
        cwd: root,
        encoding: "utf8",
        env: {
          ...process.env,
          CODEX_ROUTER_STATE_DIR: dir,
          MODEL_ROUTER_USER_MODELS: path.join(dir, "user-models.json"),
          COMMAND_CODE_API_KEY: "",
        },
      },
    );
    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      /provider catalog lists claude-future-messages-only.*cannot be added safely/s,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("OpenCode Free curation knows the documented windows its live catalog omits", () => {
  assert.equal(
    curatedModelContextLength("opencode-free", "muse-spark-1.2-contributor-free"),
    1_048_576,
  );
  assert.equal(curatedModelContextLength("opencode-free", "mimo-v2.5-free"), undefined);
});

test("paid Zen Muse curation lands on the Responses variant", () => {
  const paidZen = userModelEntry({
    providerId: "opencode-zen",
    upstreamId: "muse-spark-1.2",
    priority: 151,
    requestProfile: "auto-tool-choice",
    metadata: { contextWindow: 1_048_576 },
  });
  const [normalized] = normalizeCurationModels([paidZen], "opencode-zen");
  assert.equal(normalized.slug, "opencode-zen-responses/muse-spark-1.2");
  assert.equal(normalized.gatewayModel, "opencode-zen-responses-muse-spark-1-2");
  assert.equal(normalized.provider, "opencode-zen-responses");
});

test("OpenCode protocol normalization preserves metadata and deduplicates old routes", () => {
  const upstreamModel = "muse-spark-1.2-contributor-free";
  const old = userModelEntry({
    providerId: "opencode-free",
    upstreamId: upstreamModel,
    priority: 147,
    requestProfile: "auto-tool-choice",
    metadata: {
      contextWindow: 1_048_576,
      autoCompact: 900_000,
      inputModalities: ["text", "image"],
      isFree: true,
    },
  });
  old.displayName = "Preserved Muse metadata";
  const correct = userModelEntry({
    providerId: "opencode-free-responses",
    upstreamId: upstreamModel,
    priority: 148,
    metadata: { contextWindow: 262_144 },
  });

  const [migrated] = normalizeCurationModels([old], "opencode-free");
  assert.equal(migrated.provider, "opencode-free-responses");
  assert.equal(migrated.slug, `opencode-free-responses/${upstreamModel}`);
  assert.equal(migrated.gatewayModel, "opencode-free-responses-muse-spark-1-2-contributor-free");
  assert.equal(migrated.displayName, old.displayName);
  assert.equal(migrated.contextWindow, old.contextWindow);
  assert.equal(migrated.requestProfile, old.requestProfile);

  assert.deepEqual(
    normalizeCurationModels([old, correct], "opencode-free"),
    [{ ...correct, requestProfile: "auto-tool-choice" }],
  );
});

test("Both Muse Spark 1.2 and 1.3 contributor free curate to opencode-free-responses", () => {
  for (const upstreamModel of [
    "muse-spark-1.2-contributor-free",
    "muse-spark-1.3-contributor-free",
  ]) {
    const entry = userModelEntry({
      providerId: "opencode-free",
      upstreamId: upstreamModel,
      priority: 147,
      requestProfile: "auto-tool-choice",
      metadata: {
        contextWindow: 1_048_576,
        autoCompact: 900_000,
        inputModalities: ["text", "image"],
        isFree: true,
      },
    });
    const [normalized] = normalizeCurationModels([entry], "opencode-free");
    assert.equal(normalized.provider, "opencode-free-responses", `${upstreamModel} provider`);
    assert.equal(
      normalized.slug,
      `opencode-free-responses/${upstreamModel}`,
      `${upstreamModel} slug`,
    );
    assert.equal(normalized.upstreamModel, upstreamModel);
    assert.equal(normalized.multiAgentVersion, undefined, `${upstreamModel} not v2`);
  }
});

test("an additive model run keeps unrelated curated metadata", () => {
  const existing = curated("accounts/fireworks/models/kimi-k3", { contextWindow: 262144 });
  const result = planCuration({
    mine: [existing],
    chosen: ["accounts/fireworks/models/deepseek-v4-flash"],
    removals: [],
    interactive: false,
  });
  assert.deepEqual(result.surviving, [existing]);
  assert.deepEqual(result.additions, ["accounts/fireworks/models/deepseek-v4-flash"]);
});

test("an additive model run is idempotent and deduplicates input", () => {
  const existing = curated("accounts/fireworks/models/kimi-k3");
  const result = planCuration({
    mine: [existing],
    chosen: [existing.upstreamModel, existing.upstreamModel],
    removals: [],
    interactive: false,
  });
  assert.deepEqual(result.surviving, [existing]);
  assert.deepEqual(result.additions, []);
});

test("explicit removal prunes only the named curated model", () => {
  const kept = curated("accounts/fireworks/models/kimi-k3");
  const removed = curated("accounts/fireworks/models/deepseek-v4-flash");
  const result = planCuration({
    mine: [kept, removed],
    chosen: [],
    removals: [removed.upstreamModel],
    interactive: false,
  });
  assert.deepEqual(result.surviving, [kept]);
  assert.deepEqual(result.additions, []);
});

test("--remove edits local curation without provider credentials or discovery", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "curate-models-remove-"));
  const file = path.join(dir, "user-models.json");
  const kept = curated("accounts/fireworks/models/kimi-k3");
  const removed = curated("accounts/fireworks/models/deepseek-v4-flash");
  writeFileSync(file, JSON.stringify({ version: 1, models: [kept, removed] }));
  try {
    const result = spawnSync(
      process.execPath,
      [
        path.join(root, "src", "curate-models.mjs"),
        "fireworks",
        "--remove",
        removed.upstreamModel,
        "--no-apply",
      ],
      {
        cwd: root,
        encoding: "utf8",
        env: {
          ...process.env,
          FIREWORKS_API_KEY: "",
          MODEL_ROUTER_USER_MODELS: file,
          MODEL_ROUTER_STATE_DIR: dir,
        },
      },
    );
    assert.equal(result.status, 0, result.stderr);
    const stored = JSON.parse(readFileSync(file, "utf8"));
    assert.deepEqual(stored.models, [kept]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --no-apply reads like a rehearsal but only defers publication: it still
// persists the overlay, so a removal run under it really deletes. --dry-run is
// the rehearsal, and the distinction only matters if it writes nothing at all.
test("--dry-run reports the removal it would make and leaves the overlay alone", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "curate-models-dry-run-"));
  const file = path.join(dir, "user-models.json");
  const kept = curated("accounts/fireworks/models/kimi-k3");
  const doomed = curated("accounts/fireworks/models/deepseek-v4-flash");
  const before = JSON.stringify({ version: 1, models: [kept, doomed] });
  writeFileSync(file, before);
  try {
    const result = spawnSync(
      process.execPath,
      [
        path.join(root, "src", "curate-models.mjs"),
        "fireworks",
        "--remove",
        doomed.upstreamModel,
        "--dry-run",
      ],
      {
        cwd: root,
        encoding: "utf8",
        env: {
          ...process.env,
          FIREWORKS_API_KEY: "",
          MODEL_ROUTER_USER_MODELS: file,
          MODEL_ROUTER_STATE_DIR: dir,
        },
      },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Dry run/);
    assert.match(result.stdout, /Nothing was written/);
    // It has to name the model, or the rehearsal cannot be checked before the
    // real run is authorised.
    assert.ok(
      result.stdout.includes(`- ${doomed.upstreamModel}`),
      `the dry run must name ${doomed.upstreamModel}; got:\n${result.stdout}`,
    );
    assert.equal(readFileSync(file, "utf8"), before, "a dry run must not touch the overlay");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("--dry-run refuses to be combined with a flag that writes", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "curate-models-dry-run-guard-"));
  const file = path.join(dir, "user-models.json");
  const doomed = curated("accounts/fireworks/models/deepseek-v4-flash");
  writeFileSync(file, JSON.stringify({ version: 1, models: [doomed] }));
  try {
    for (const flag of ["--apply", "--no-apply"]) {
      const result = spawnSync(
        process.execPath,
        [
          path.join(root, "src", "curate-models.mjs"),
          "fireworks",
          "--remove",
          doomed.upstreamModel,
          "--dry-run",
          flag,
        ],
        {
          cwd: root,
          encoding: "utf8",
          env: {
            ...process.env,
            FIREWORKS_API_KEY: "",
            MODEL_ROUTER_USER_MODELS: file,
            MODEL_ROUTER_STATE_DIR: dir,
          },
        },
      );
      assert.notEqual(result.status, 0, `${flag} must not be accepted beside --dry-run`);
      assert.match(result.stderr, /--dry-run writes nothing/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("interactive deselection remains authoritative", () => {
  const kept = curated("accounts/fireworks/models/kimi-k3");
  const removed = curated("accounts/fireworks/models/deepseek-v4-flash");
  const result = planCuration({
    mine: [kept, removed],
    chosen: [kept.upstreamModel, "accounts/fireworks/models/glm-5.2"],
    removals: [],
    interactive: true,
  });
  assert.deepEqual(result.surviving, [kept]);
  assert.deepEqual(result.additions, ["accounts/fireworks/models/glm-5.2"]);
});

test("efforts are returned in the documented order, not the order typed", () => {
  // The stored model advertises these to the picker, where an arbitrary order
  // would present "high, low, medium" to the user.
  const parsed = parseEfforts("high,low,medium");
  assert.deepEqual(
    parsed.reasoningLevels.map((level) => level.effort),
    ["low", "medium", "high"],
  );
  for (const level of parsed.reasoningLevels) {
    assert.ok(level.description, `${level.effort} needs a description`);
  }
});

test("high is preferred as the default when offered", () => {
  assert.equal(parseEfforts("low,high,minimal").defaultEffort, "high");
});

test("without high, the strongest offered effort becomes the default", () => {
  // Falling back to the weakest would quietly downgrade every request made
  // through a curated model.
  assert.equal(parseEfforts("minimal,low").defaultEffort, "low");
  assert.equal(parseEfforts("medium,xhigh").defaultEffort, "xhigh");
});

test("an unknown effort is rejected by name", () => {
  // A typo must not be silently dropped: the model would be stored advertising
  // fewer efforts than the user asked for.
  assert.throws(() => parseEfforts("high,turbo"), /Unknown reasoning effort "turbo"/);
});

test("whitespace and casing are tolerated", () => {
  const parsed = parseEfforts(" HIGH , low ");
  assert.deepEqual(
    parsed.reasoningLevels.map((level) => level.effort),
    ["low", "high"],
  );
});

test("an empty efforts list leaves the model defaults alone", () => {
  assert.equal(parseEfforts(""), undefined);
  assert.equal(parseEfforts(" , , "), undefined);
});

test("a curated model can opt into the auto tool-choice profile", () => {
  // A reseller-hosted model whose upstream rejects tool_choice "required" is
  // otherwise unreachable: the catalog-only providers ship no registry model
  // to inherit a profile from, so the first curated model gets none.
  assert.equal(parseRequestProfile("auto-tool-choice"), "auto-tool-choice");
});

test("a curated model can opt into omit-tool-choice", () => {
  assert.equal(parseRequestProfile("omit-tool-choice"), "omit-tool-choice");
});

test("a curated model can opt into the narrow encrypted-schema profile", () => {
  assert.equal(
    parseRequestProfile("codex-encrypted-schema"),
    "codex-encrypted-schema",
  );
});

test("a curated model can opt into the DashScope reasoning profile", () => {
  assert.equal(parseRequestProfile("dashscope-reasoning"), "dashscope-reasoning");
});

test("an unknown request profile is rejected by name", () => {
  // Nothing validates requestProfile downstream — the forwarder just runs no
  // branch — so a typo would store a model that silently keeps failing.
  assert.throws(() => parseRequestProfile("qwen-plan"), /Unknown request profile "qwen-plan"/);
  assert.throws(() => parseRequestProfile("auto_tool_choice"), /Unknown request profile/);
});

test("an empty request profile leaves the model without one", () => {
  assert.equal(parseRequestProfile(""), undefined);
  assert.equal(parseRequestProfile("  "), undefined);
});

test("request profile whitespace and casing are tolerated", () => {
  assert.equal(parseRequestProfile(" Auto-Tool-Choice "), "auto-tool-choice");
});

test("mixed provider families do not lend a model-specific request profile", () => {
  for (const providerId of [
    "openrouter",
    "commandcode",
    "opencode-go",
    "ollama-cloud",
    "deepseek",
  ]) {
    assert.equal(
      uniformProviderFamilyRequestProfile(
        CHECKED_IN_MODELS,
        curationProviderIds(providerId),
      ),
      undefined,
      providerId,
    );
  }
});

test("one uniform profile can span internal protocol variants", () => {
  const routes = [
    { provider: "example", requestProfile: "provider-contract" },
    { provider: "example-messages", requestProfile: "provider-contract" },
    { provider: "example-responses", requestProfile: "provider-contract" },
  ];
  assert.equal(
    uniformProviderFamilyRequestProfile(
      routes,
      ["example", "example-messages", "example-responses"],
    ),
    "provider-contract",
  );
  assert.equal(
    uniformProviderFamilyRequestProfile(
      CHECKED_IN_MODELS,
      curationProviderIds("qwen-plan"),
    ),
    "qwen-plan",
  );
});

test("a missing or different family profile prevents automatic inheritance", () => {
  assert.equal(
    uniformProviderFamilyRequestProfile([
      { provider: "example", requestProfile: "provider-contract" },
      { provider: "example-messages" },
    ], ["example", "example-messages"]),
    undefined,
  );
  assert.equal(
    uniformProviderFamilyRequestProfile([
      { provider: "example", requestProfile: "one" },
      { provider: "example-responses", requestProfile: "two" },
    ], ["example", "example-responses"]),
    undefined,
  );
});

test("Meta's uniform tool traits lend to curation; mixed families lend nothing", () => {
  // Every checked-in Meta route rejects custom tools and recursive schemas, so
  // both repairs are provider-wide wire contracts there. A curated Meta model
  // stored without them (muse-ember-1.1) 400'd on its first Codex turn, first
  // on the recursive schema and then on the custom apply_patch tool.
  assert.equal(
    uniformProviderFamilySupportsApplyPatchTool(
      CHECKED_IN_MODELS,
      curationProviderIds("meta"),
    ),
    false,
  );
  assert.equal(
    uniformProviderFamilyToolSchemaRecursion(
      CHECKED_IN_MODELS,
      curationProviderIds("meta"),
    ),
    "flatten",
  );
  // OpenCode Go Responses mixes Muse routes carrying both traits with routes
  // carrying neither, so neither trait is a family contract there.
  for (const providerId of ["opencode-go", "opencode-go-responses", "openrouter"]) {
    assert.equal(
      uniformProviderFamilySupportsApplyPatchTool(
        CHECKED_IN_MODELS,
        curationProviderIds(providerId),
      ),
      undefined,
      providerId,
    );
    assert.equal(
      uniformProviderFamilyToolSchemaRecursion(
        CHECKED_IN_MODELS,
        curationProviderIds(providerId),
      ),
      undefined,
      providerId,
    );
  }
  // One route missing the field, or two disagreeing, withholds the trait.
  assert.equal(
    uniformProviderFamilySupportsApplyPatchTool([
      { provider: "example", supportsApplyPatchTool: false },
      { provider: "example" },
    ], ["example"]),
    undefined,
  );
  assert.equal(
    uniformProviderFamilyToolSchemaRecursion([
      { provider: "example", toolSchemaRecursion: "flatten" },
      { provider: "example", toolSchemaRecursion: "keep" },
    ], ["example"]),
    undefined,
  );
});

test("normalization repairs a curated Meta entry missing the family tool traits", () => {
  const stored = userModelEntry({
    providerId: "meta",
    upstreamId: "muse-ember-1.1",
    priority: 100,
  });
  const [normalized] = normalizeCurationModels([stored], "meta");
  assert.equal(normalized.supportsApplyPatchTool, false);
  assert.equal(normalized.toolSchemaRecursion, "flatten");
  const explicit = { ...stored, supportsApplyPatchTool: true, toolSchemaRecursion: "keep" };
  const [preserved] = normalizeCurationModels([explicit], "meta");
  assert.equal(preserved.supportsApplyPatchTool, true);
  assert.equal(preserved.toolSchemaRecursion, "keep");
});

test("scripted Meta curation stores the family tool traits on the new model", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "curate-meta-traits-"));
  const file = path.join(dir, "user-models.json");
  const fixture = path.join(dir, "models.json");
  writeFileSync(fixture, JSON.stringify({ data: [{ id: "muse-wonder-1.1" }] }));
  try {
    const result = spawnSync(
      process.execPath,
      [
        path.join(root, "src", "curate-models.mjs"),
        "meta",
        "--models",
        "muse-wonder-1.1",
        "--fixture",
        fixture,
        "--no-apply",
      ],
      {
        cwd: root,
        encoding: "utf8",
        env: {
          ...process.env,
          CODEX_HOME: path.join(dir, "codex"),
          MODEL_ROUTER_STATE_DIR: dir,
          MODEL_ROUTER_USER_MODELS: file,
          MODEL_ROUTER_MODEL_PICKER_STATE: path.join(dir, "model-picker.json"),
          META_API_KEY: "",
        },
      },
    );
    assert.equal(result.status, 0, result.stderr);
    const stored = JSON.parse(readFileSync(file, "utf8")).models.find(
      (model) => model.upstreamModel === "muse-wonder-1.1",
    );
    assert.ok(stored, "meta curation did not store muse-wonder-1.1");
    assert.equal(stored.supportsApplyPatchTool, false);
    assert.equal(stored.toolSchemaRecursion, "flatten");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("scripted curation never projects a mixed family's profile onto a new model", () => {
  for (const { providerId, upstreamModel } of [
    { providerId: "openrouter", upstreamModel: "vendor/generic" },
    { providerId: "commandcode", upstreamModel: "stealth/ox-alpha" },
    { providerId: "opencode-go", upstreamModel: "x-preview-f" },
    { providerId: "ollama-cloud", upstreamModel: "vendor/generic" },
  ]) {
    const dir = mkdtempSync(path.join(os.tmpdir(), `curate-profile-${providerId}-`));
    const file = path.join(dir, "user-models.json");
    const fixture = path.join(dir, "models.json");
    writeFileSync(fixture, JSON.stringify({ data: [{ id: upstreamModel }] }));
    try {
      const result = spawnSync(
        process.execPath,
        [
          path.join(root, "src", "curate-models.mjs"),
          providerId,
          "--models",
          upstreamModel,
          "--fixture",
          fixture,
          "--no-apply",
        ],
        {
          cwd: root,
          encoding: "utf8",
          env: {
            ...process.env,
            CODEX_HOME: path.join(dir, "codex"),
            MODEL_ROUTER_STATE_DIR: dir,
            MODEL_ROUTER_USER_MODELS: file,
            MODEL_ROUTER_MODEL_PICKER_STATE: path.join(dir, "model-picker.json"),
            OPENROUTER_API_KEY: "",
            COMMAND_CODE_API_KEY: "",
            OPENCODE_API_KEY: "",
            OPENCODE_GO_API_KEY: "",
            OLLAMA_API_KEY: "",
          },
        },
      );
      assert.equal(result.status, 0, `${providerId}: ${result.stderr}`);
      const stored = JSON.parse(readFileSync(file, "utf8")).models.find(
        (model) => model.upstreamModel === upstreamModel,
      );
      assert.ok(stored, `${providerId} did not store ${upstreamModel}`);
      assert.equal(stored.requestProfile, undefined, providerId);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("an explicit request profile still wins when family inheritance is withheld", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "curate-profile-explicit-"));
  const file = path.join(dir, "user-models.json");
  const fixture = path.join(dir, "models.json");
  const upstreamModel = "vendor/explicit";
  writeFileSync(fixture, JSON.stringify({ data: [{ id: upstreamModel }] }));
  try {
    const result = spawnSync(
      process.execPath,
      [
        path.join(root, "src", "curate-models.mjs"),
        "openrouter",
        "--models",
        upstreamModel,
        "--request-profile",
        "auto-tool-choice",
        "--fixture",
        fixture,
        "--no-apply",
      ],
      {
        cwd: root,
        encoding: "utf8",
        env: {
          ...process.env,
          CODEX_HOME: path.join(dir, "codex"),
          MODEL_ROUTER_STATE_DIR: dir,
          MODEL_ROUTER_USER_MODELS: file,
          MODEL_ROUTER_MODEL_PICKER_STATE: path.join(dir, "model-picker.json"),
          OPENROUTER_API_KEY: "",
        },
      },
    );
    assert.equal(result.status, 0, result.stderr);
    const [stored] = JSON.parse(readFileSync(file, "utf8")).models;
    assert.equal(stored.requestProfile, "auto-tool-choice");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the picker marks selection and existing curation separately", () => {
  // Two independent facts share one row: whether this run will keep the model,
  // and whether it is already curated. Conflating them would make deselecting
  // an existing model look like a no-op.
  const rows = renderRows(
    ["gemini-3.5-flash", "gemini-3.5-pro"],
    new Set(["gemini-3.5-flash"]),
    new Set([2]),
  );
  const [first, second] = rows.split("\n");
  assert.match(first, /\[ \] 1\. gemini-3\.5-flash \(currently curated\)/);
  assert.match(second, /\[x\] 2\. gemini-3\.5-pro \(new\)/);
});

test("a curated model is sized from the context length its provider advertises", () => {
  // #266: every scripted curation stored 131072 regardless of the model. Codex
  // derives its compaction threshold from that number, so a 1,050,000-token
  // model was told to summarize at 110,000 -- and did, on every turn.
  assert.deepEqual(curatedSizing(1_050_000), {
    contextWindow: 1_050_000,
    autoCompact: 892_500,
  });
});

test("a context length that is not a whole positive count sizes nothing", () => {
  // Silence has to stay distinguishable from a number, or a catalog quirk
  // becomes a stored window.
  for (const value of [undefined, null, 0, -1, 1024.5, "200000", NaN, Infinity]) {
    assert.equal(curatedSizing(value), undefined, `${String(value)} is not a size`);
  }
});

test("scripted curation stores the advertised window, not the conservative guess", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "curate-models-context-"));
  const file = path.join(dir, "user-models.json");
  const fixture = path.join(dir, "models.json");
  writeFileSync(
    fixture,
    JSON.stringify({
      data: [
        { id: "openai/gpt-5.6-luna", context_length: 1_050_000 },
        // A model the catalog sizes in silence keeps the conservative default.
        { id: "vendor/unsized" },
      ],
    }),
  );
  try {
    const result = spawnSync(
      process.execPath,
      [
        path.join(root, "src", "curate-models.mjs"),
        "openrouter",
        "--models",
        "openai/gpt-5.6-luna,vendor/unsized",
        "--fixture",
        fixture,
        "--no-apply",
      ],
      {
        cwd: root,
        encoding: "utf8",
        env: {
          ...process.env,
          OPENROUTER_API_KEY: "",
          MODEL_ROUTER_USER_MODELS: file,
          MODEL_ROUTER_STATE_DIR: dir,
        },
      },
    );
    assert.equal(result.status, 0, result.stderr);
    const stored = JSON.parse(readFileSync(file, "utf8"));
    const luna = stored.models.find((model) => model.upstreamModel === "openai/gpt-5.6-luna");
    assert.equal(luna.contextWindow, 1_050_000);
    assert.equal(luna.autoCompact, 892_500);
    const unsized = stored.models.find((model) => model.upstreamModel === "vendor/unsized");
    assert.equal(unsized.contextWindow, 131072);
    assert.ok(unsized.autoCompact <= unsized.contextWindow);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("OpenCode Free curation migrates Muse to Responses", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "curate-opencode-free-protocol-"));
  const file = path.join(dir, "user-models.json");
  const pickerFile = path.join(dir, "model-picker.json");
  const fixture = path.join(dir, "models.json");
  const museId = "muse-spark-1.2-contributor-free";
  const oxId = "x-preview-f-free";
  const oldMuse = userModelEntry({
    providerId: "opencode-free",
    upstreamId: museId,
    priority: 147,
    requestProfile: "auto-tool-choice",
    metadata: {
      contextWindow: 1_048_576,
      autoCompact: 900_000,
      inputModalities: ["text", "image"],
      isFree: true,
    },
  });
  oldMuse.displayName = "Muse metadata from the existing curation";
  writeFileSync(file, JSON.stringify({ version: 1, models: [oldMuse] }));
  writeFileSync(pickerFile, JSON.stringify({
    version: 1,
    hidden: [],
    visible: [oldMuse.slug],
    seeded: [oldMuse.slug],
  }));
  writeFileSync(fixture, JSON.stringify({
    data: [
      { id: museId, context_length: 1_048_576 },
      // Zen currently serves this exact id-only record. The documented
      // fallback must keep a fresh scripted curation from storing 131K.
      { id: oxId },
    ],
  }));
  const env = {
    ...process.env,
    CODEX_HOME: path.join(dir, "codex"),
    MODEL_ROUTER_STATE_DIR: dir,
    MODEL_ROUTER_USER_MODELS: file,
    MODEL_ROUTER_MODEL_PICKER_STATE: pickerFile,
    OPENCODE_API_KEY: "",
    OPENCODE_GO_API_KEY: "",
  };
  const run = () => spawnSync(
    process.execPath,
    [
      path.join(root, "src", "curate-models.mjs"),
      "opencode-free",
      "--models",
      museId,
      "--fixture",
      fixture,
      "--no-apply",
    ],
    { cwd: root, encoding: "utf8", env },
  );
  try {
    const modelsBeforeDiscovery = readFileSync(file, "utf8");
    const pickerBeforeDiscovery = readFileSync(pickerFile, "utf8");
    const discovery = spawnSync(
      process.execPath,
      [
        path.join(root, "src", "model-discovery.mjs"),
        "opencode-free",
        "--fixture",
        fixture,
        "--json",
      ],
      { cwd: root, encoding: "utf8", env },
    );
    assert.equal(discovery.status, 0, discovery.stderr);
    assert.equal(readFileSync(file, "utf8"), modelsBeforeDiscovery);
    assert.equal(readFileSync(pickerFile, "utf8"), pickerBeforeDiscovery);

    const first = run();
    assert.equal(first.status, 0, first.stderr);
    const stored = JSON.parse(readFileSync(file, "utf8"));
    // The request is explicitly scoped to Muse. A withdrawn Ox id that remains
    // in a stale fixture must not be persisted as an accidental side effect.
    assert.equal(stored.models.length, 1);
    const muse = stored.models.find((model) => model.upstreamModel === museId);
    assert.equal(stored.models.some((model) => model.upstreamModel === oxId), false);
    assert.equal(muse.provider, "opencode-free-responses");
    assert.equal(muse.slug, `opencode-free-responses/${museId}`);
    assert.equal(muse.displayName, oldMuse.displayName);
    assert.equal(muse.contextWindow, oldMuse.contextWindow);
    assert.deepEqual(muse.inputModalities, oldMuse.inputModalities);
    assert.equal(muse.requestProfile, oldMuse.requestProfile);

    const picker = JSON.parse(readFileSync(pickerFile, "utf8"));
    assert.deepEqual(picker.visible, [muse.slug]);
    assert.equal(picker.visible.includes(oldMuse.slug), false);

    const configResult = spawnSync(
      process.execPath,
      [
        "-e",
        "const { renderLiteLlmConfig } = await import('./src/litellm-config.mjs');" +
          "process.stdout.write(renderLiteLlmConfig());",
      ],
      { cwd: root, encoding: "utf8", env },
    );
    assert.equal(configResult.status, 0, configResult.stderr);
    const blockFor = (gatewayModel) => {
      const start = configResult.stdout.indexOf(`model_name: "${gatewayModel}"`);
      assert.ok(start >= 0, `missing LiteLLM route for ${gatewayModel}`);
      const next = configResult.stdout.indexOf("model_name:", start + 1);
      return configResult.stdout.slice(start, next === -1 ? undefined : next);
    };
    const museBlock = blockFor(muse.gatewayModel);
    assert.match(
      museBlock,
      /model: "openai\/responses\/opencode-free-responses-muse-spark-1-2-contributor-free"/,
    );
    assert.doesNotMatch(museBlock, /use_chat_completions_api/);

    const beforeRepeat = readFileSync(file, "utf8");
    const pickerBeforeRepeat = readFileSync(pickerFile, "utf8");
    const second = run();
    assert.equal(second.status, 0, second.stderr);
    assert.equal(readFileSync(file, "utf8"), beforeRepeat);
    assert.equal(readFileSync(pickerFile, "utf8"), pickerBeforeRepeat);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("removing an old Chat-routed Muse forgets its stale picker decision", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "curate-opencode-free-remove-"));
  const file = path.join(dir, "user-models.json");
  const pickerFile = path.join(dir, "model-picker.json");
  const museId = "muse-spark-1.2-contributor-free";
  const oldMuse = userModelEntry({
    providerId: "opencode-free",
    upstreamId: museId,
    priority: 147,
  });
  writeFileSync(file, JSON.stringify({ version: 1, models: [oldMuse] }));
  writeFileSync(pickerFile, JSON.stringify({
    version: 1,
    hidden: [],
    visible: [oldMuse.slug],
    seeded: [oldMuse.slug],
  }));
  try {
    const result = spawnSync(
      process.execPath,
      [
        path.join(root, "src", "curate-models.mjs"),
        "opencode-free",
        "--remove",
        museId,
        "--no-apply",
      ],
      {
        cwd: root,
        encoding: "utf8",
        env: {
          ...process.env,
          CODEX_HOME: path.join(dir, "codex"),
          MODEL_ROUTER_STATE_DIR: dir,
          MODEL_ROUTER_USER_MODELS: file,
          MODEL_ROUTER_MODEL_PICKER_STATE: pickerFile,
          OPENCODE_API_KEY: "",
          OPENCODE_GO_API_KEY: "",
        },
      },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).models, []);
    const picker = JSON.parse(readFileSync(pickerFile, "utf8"));
    assert.deepEqual(picker.visible, []);
    assert.deepEqual(picker.hidden, []);
    assert.deepEqual(picker.seeded, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Committing a curated model used to shell out to bin/install, which
// reinstalls the background service and waits on its health. That installer's
// own EXIT trap disables the client config when the wait fails, so adding a
// single model could leave the router unrouted -- and on a GUI-launched app it
// failed outright, because bin/install resolves `node` by name off a PATH a
// desktop process does not inherit. Curation publishes through the shared
// overlay finalizer instead; nothing here may reach for the installer again.
test("curation publishes through the overlay finalizer, never the installer", () => {
  const source = readFileSync(path.join(root, "src", "curate-models.mjs"), "utf8");
  assert.equal(
    /bin["'\s,)\]]*\s*,\s*["']install|install\.ps1/.test(source),
    false,
    "curate-models.mjs must not invoke the installer to publish curated models",
  );
  assert.equal(
    source.includes('from "node:child_process"'),
    false,
    "curate-models.mjs must not spawn processes to publish curated models",
  );
  assert.match(source, /applyModelOverlayPublication/);
});

// A documented window is the one place this repository departs from
// "conservative default", so it has to say where the number came from. The
// checked-in precedent is config/zai/coding/glm-5.3.json, whose description
// records the probe that justified 1M. Curated entries have the same field.
test("a documented OpenCode Free window ships with the sourcing that justifies it", () => {
  for (const id of [
    "muse-spark-1.2-contributor-free",
    "muse-spark-1.3-contributor-free",
  ]) {
    const description = curatedModelDescription("opencode-free", id);
    assert.equal(typeof description, "string", `${id} has no sourcing note`);
    // Naming the figure, and naming what published it, is the whole point.
    const window = curatedModelContextLength("opencode-free", id);
    assert.ok(
      description.includes(window.toLocaleString("en-US")),
      `${id} note omits its own window`,
    );
    assert.match(description, /models\.dev/);
    assert.match(description, /free id/);
  }
  // Every other free id keeps the conservative default and earns no note.
  assert.equal(curatedModelDescription("opencode-free", "mimo-v2.5-free"), undefined);
  assert.equal(curatedModelDescription("fireworks", "x-preview-f-free"), undefined);
});

test("the Responses variant resolves the same sourcing as its base provider", () => {
  assert.equal(
    curatedModelDescription("opencode-free-responses", "muse-spark-1.2-contributor-free"),
    curatedModelDescription("opencode-free", "muse-spark-1.2-contributor-free"),
  );
  assert.equal(
    curatedModelDescription("opencode-free-responses", "muse-spark-1.3-contributor-free"),
    curatedModelDescription("opencode-free", "muse-spark-1.3-contributor-free"),
  );
});

// The label names the route, not the tier. A "Free" in the name put this route
// in a family of its own, away from the paid routes to the same model, because
// the picker builds its grouping key from the display name.
test("OpenCode Free Muse Spark routes publish stable picker labels", async () => {
  const { curatedModelDisplayName, curatedModelIsFree } =
    await import("../src/opencode-curation.mjs");
  const { officialModelDisplayName } = await import("../src/user-models.mjs");
  for (const [providerId, upstreamId, label, family] of [
    [
      "opencode-free",
      "muse-spark-1.2-contributor-free",
      "Muse Spark 1.2 Contributor (OpenCode Free)",
      "Muse Spark 1.2 Contributor",
    ],
    [
      "opencode-free",
      "muse-spark-1.3-contributor-free",
      "Muse Spark 1.3 Contributor (OpenCode Free)",
      "Muse Spark 1.3 Contributor",
    ],
  ]) {
    assert.equal(curatedModelDisplayName(providerId, upstreamId), label);
    assert.equal(officialModelDisplayName(providerId, upstreamId), label);
    assert.equal(curatedModelDisplayName("opencode-free-responses", upstreamId), label);
    assert.equal(officialModelDisplayName("opencode-free-responses", upstreamId), label);
    // The grouping key the Control Center derives: strip the trailing provider
    // qualifier and what is left must equal the paid routes' family name.
    assert.equal(label.replace(/\s+\([^()]+\)\s*$/u, "").trim(), family);
    assert.equal(curatedModelIsFree(providerId, upstreamId), true);
    assert.equal(curatedModelIsFree("opencode-free-responses", upstreamId), true);
  }
});

// An id this module documents nothing about must not be tagged: `undefined`
// leaves a stored flag standing, where `false` would erase one.
test("curated free tagging is undefined for an undocumented id", async () => {
  const { curatedModelIsFree } = await import("../src/opencode-curation.mjs");
  assert.equal(curatedModelIsFree("opencode-free", "not-a-documented-id"), undefined);
});

// Zen's catalog never advertises modalities, so free Muse image input has to
// live in the same documented table as the window and effort ladder. Both
// free ids publish attachment/image on models.dev; every other free id stays
// on the conservative text-only default until measured the same way.
test("OpenCode Free Muse Spark routes document text and image input", () => {
  for (const id of [
    "muse-spark-1.2-contributor-free",
    "muse-spark-1.3-contributor-free",
  ]) {
    assert.deepEqual(
      curatedModelInputModalities("opencode-free", id),
      ["text", "image"],
      id,
    );
    assert.deepEqual(
      curatedModelInputModalities("opencode-free-responses", id),
      ["text", "image"],
      `${id} responses variant`,
    );
  }
  assert.equal(
    curatedModelInputModalities("opencode-free", "nemotron-3-ultra-free"),
    undefined,
  );
  assert.equal(
    curatedModelInputModalities("opencode-free", "not-a-documented-id"),
    undefined,
  );
});

test("scripted OpenCode Free curation stores the documented window and its sourcing", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "curate-opencode-free-sourcing-"));
  const file = path.join(dir, "user-models.json");
  const fixture = path.join(dir, "models.json");
  // This case has moved providers twice already: Ox Alpha stood in for the
  // documented-window case, then Nemotron 3 Ultra Free, then Laguna. Every
  // one of them is unreachable now -- Ox Alpha was withdrawn, Nemotron is
  // client-gated, and Laguna has been withdrawn from Zen's catalog too. The
  // whole Zen free tier refuses to answer as of 2026-10-21, so the case rests
  // on the Go free tier, where the same shape (a published window with a
  // declared output limit) is live.
  //
  // The Go free ids are checked in rather than curated, so the fixture has to
  // name one the registry does not already carry; the point of the case is
  // the documented window and its sourcing, and a checked-in route is the
  // one place that window is actually stored.
  const oxId = "beam-free";
  writeFileSync(fixture, JSON.stringify({ data: [{ id: oxId }] }));
  // A curation run works on the operator's own set, so the id has to be in it
  // already: the run's job is to upgrade a stored entry to the documented
  // window and sourcing, not to discover a checked-in route.
  writeFileSync(file, JSON.stringify({
    version: 1,
    models: [{
      slug: "opencode-go/beam-free",
      gatewayModel: "opencode-go-beam-free",
      upstreamModel: oxId,
      provider: "opencode-go",
      listed: true,
      displayName: "Beam Free",
      description:
        "User-curated opencode-go model; conservative default metadata that can be edited in the user model file.",
      priority: 50,
      defaultEffort: "high",
      reasoningLevels: [{ effort: "high", description: "Adaptive reasoning" }],
      contextWindow: 131072,
      autoCompact: 110000,
      inputModalities: ["text"],
      compHash: "opencode-go-beam-free-user-v1",
    }],
  }));
  try {
    const result = spawnSync(
      process.execPath,
      [
        path.join(root, "src", "curate-models.mjs"),
        "opencode-go",
        "--models",
        oxId,
        "--fixture",
        fixture,
        "--no-apply",
      ],
      {
        cwd: root,
        encoding: "utf8",
        env: {
          ...process.env,
          CODEX_HOME: path.join(dir, "codex"),
          MODEL_ROUTER_STATE_DIR: dir,
          MODEL_ROUTER_USER_MODELS: file,
          MODEL_ROUTER_MODEL_PICKER_STATE: path.join(dir, "model-picker.json"),
          OPENCODE_API_KEY: "",
          OPENCODE_GO_API_KEY: "",
        },
      },
    );
    assert.equal(result.status, 0, result.stderr);
    const stored = JSON.parse(readFileSync(file, "utf8"));
    const ox = stored.models.find((model) => model.upstreamModel === oxId);
    assert.equal(ox.contextWindow, 1_048_576);
    assert.equal(ox.autoCompact, 891_289);
    assert.equal(ox.description, curatedModelDescription("opencode-go", oxId));
    // autoCompact has to leave room for the id's published output limit, or
    // compaction never fires early enough to keep a completion inside the window.
    assert.ok(ox.contextWindow - ox.autoCompact >= curatedModelOutputLimit("opencode-go", oxId));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


// The context window is this repository's one departure from "conservative
// default", so a declared one has to be safe as well as sourced: Codex
// compacts at `curatedSizing`'s ratio, and whatever is left has to still hold
// a full-length completion or the turn runs past the window the entry itself
// declared. An id whose published output limit does not fit in that reserve
// keeps the default rather than declaring a number it cannot honour.
test("every documented OpenCode Free window reserves room for its output limit", () => {
  const ids = curatedModelIds("opencode-free");
  assert.ok(ids.length > 0);
  let declared = 0;
  for (const id of ids) {
    const output = curatedModelOutputLimit("opencode-free", id);
    assert.equal(typeof output, "number", `${id} records no published output limit`);
    const window = curatedModelContextLength("opencode-free", id);
    if (window === undefined) {
      // A withheld window has to say so in the entry, not only in a comment.
      assert.match(curatedModelDescription("opencode-free", id), /unknown/);
      continue;
    }
    declared += 1;
    const sizing = curatedSizing(window);
    assert.ok(
      sizing.contextWindow - sizing.autoCompact >= output,
      `${id} compacts at ${sizing.autoCompact} of ${sizing.contextWindow}, ` +
        `which leaves less than its ${output}-token output limit`,
    );
  }
  assert.ok(declared >= 1, "the documented windows regressed");
});

test("documented OpenCode Free effort ladders are real Codex efforts", () => {
  let ladders = 0;
  for (const id of curatedModelIds("opencode-free")) {
    const efforts = curatedModelReasoningLevels("opencode-free", id);
    if (!efforts) {
      // No published ladder means the entry keeps the single `high` default,
      // and its description has to admit that rather than imply a capability.
      assert.match(curatedModelDescription("opencode-free", id), /conservative default/);
      continue;
    }
    ladders += 1;
    const parsed = parseEfforts(efforts.join(","));
    assert.deepEqual(parsed.reasoningLevels.map((level) => level.effort), efforts);
    assert.equal(parsed.defaultEffort, "high");
  }
  assert.ok(ladders >= 1, "the documented effort ladders regressed");
});

test("an untuned entry gains the documented ladder while a tuned one is untouched", () => {
  const stock = userModelEntry({
    providerId: "opencode-free",
    upstreamId: "laguna-s-2.1-free",
    priority: 152,
  });
  assert.ok(hasDefaultUserModelReasoning(stock));
  const [upgraded] = normalizeCurationModels([stock], "opencode-free");
  assert.deepEqual(
    upgraded.reasoningLevels.map((level) => level.effort),
    ["low", "medium", "high"],
  );
  assert.equal(upgraded.contextWindow, 256_000);
  assert.equal(upgraded.autoCompact, 217_600);

  const muse = userModelEntry({
    providerId: "opencode-free-responses",
    upstreamId: "muse-spark-1.2-contributor-free",
    priority: 151,
    metadata: { contextWindow: 200_000, autoCompact: 170_000 },
  });
  const [upgradedMuse] = normalizeCurationModels([muse], "opencode-free");
  assert.equal(upgradedMuse.requestProfile, "auto-tool-choice");
  assert.equal(upgradedMuse.contextWindow, 200_000);
  assert.equal(upgradedMuse.autoCompact, 170_000);

  // A ladder-only id keeps the conservative window and still gains the ladder.
  const flash = userModelEntry({
    providerId: "opencode-free",
    upstreamId: "deepseek-v4-flash-free",
    priority: 153,
  });
  const [ladderOnly] = normalizeCurationModels([flash], "opencode-free");
  assert.deepEqual(
    ladderOnly.reasoningLevels.map((level) => level.effort),
    ["low", "high", "max"],
  );
  assert.equal(ladderOnly.contextWindow, DEFAULT_CONTEXT_WINDOW);
  assert.equal(ladderOnly.autoCompact, DEFAULT_AUTO_COMPACT);

  // Hand-tuned metadata survives byte for byte, ladder included.
  const tuned = {
    ...stock,
    autoCompact: 100_000,
    reasoningLevels: [{ effort: "medium", description: "Mine" }],
    defaultEffort: "medium",
  };
  assert.strictEqual(normalizeCurationModels([tuned], "opencode-free")[0], tuned);
  const tunedSizingOnly = { ...stock, contextWindow: 200_000, autoCompact: 170_000 };
  assert.strictEqual(
    normalizeCurationModels([tunedSizingOnly], "opencode-free")[0],
    tunedSizingOnly,
  );

  // An id this module documents nothing for keeps every default it started with.
  const undocumented = userModelEntry({
    providerId: "opencode-free",
    upstreamId: "mimo-v2.5-free",
    priority: 154,
  });
  assert.strictEqual(normalizeCurationModels([undocumented], "opencode-free")[0], undocumented);
});

test("a non-interactive OpenCode Go free curation stores documented metadata and profiles", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "curate-opencode-go-free-ladders-"));
  const file = path.join(dir, "user-models.json");
  const fixture = path.join(dir, "models.json");
  // The Go free tier is where the live free ids are: Zen's whole free tier
  // refused every id on 2026-10-21, so a curation that stored documented
  // metadata had nothing left to store there. These two cover both halves of
  // the case -- a published window with a published ladder, and a published
  // window whose own output limit does not fit the default compaction ratio.
  const beamId = "beam-free";
  const minimaxId = "minimax-m3.1-flash-free";
  writeFileSync(fixture, JSON.stringify({
    data: [{ id: beamId }, { id: minimaxId }],
  }));
  writeFileSync(file, JSON.stringify({
    version: 1,
    models: [
      {
        slug: "opencode-go/beam-free",
        gatewayModel: "opencode-go-beam-free",
        upstreamModel: beamId,
        provider: "opencode-go",
        listed: true,
        displayName: "Beam Free",
        description:
          "User-curated opencode-go model; conservative default metadata that can be edited in the user model file.",
        priority: 50,
        defaultEffort: "high",
        reasoningLevels: [{ effort: "high", description: "Adaptive reasoning" }],
        contextWindow: 131072,
        autoCompact: 110000,
        inputModalities: ["text"],
        compHash: "opencode-go-beam-free-user-v1",
      },
      {
        slug: "opencode-go/minimax-m3.1-flash-free",
        gatewayModel: "opencode-go-minimax-m3-1-flash-free",
        upstreamModel: minimaxId,
        provider: "opencode-go",
        listed: true,
        displayName: "MiniMax M3.1 Flash Free",
        description:
          "User-curated opencode-go model; conservative default metadata that can be edited in the user model file.",
        priority: 50,
        defaultEffort: "high",
        reasoningLevels: [{ effort: "high", description: "Adaptive reasoning" }],
        contextWindow: 131072,
        autoCompact: 110000,
        inputModalities: ["text"],
        compHash: "opencode-go-minimax-m3-1-flash-free-user-v1",
      },
    ],
  }));
  const env = {
    ...process.env,
    CODEX_HOME: path.join(dir, "codex"),
    MODEL_ROUTER_STATE_DIR: dir,
    MODEL_ROUTER_USER_MODELS: file,
    MODEL_ROUTER_MODEL_PICKER_STATE: path.join(dir, "model-picker.json"),
    OPENCODE_API_KEY: "",
    OPENCODE_GO_API_KEY: "",
  };
  const curate = (extra = []) => spawnSync(
    process.execPath,
    [
      path.join(root, "src", "curate-models.mjs"),
      "opencode-go",
      "--models",
      `${beamId},${minimaxId}`,
      "--fixture",
      fixture,
      "--no-apply",
      ...extra,
    ],
    { cwd: root, encoding: "utf8", env },
  );
  try {
    const result = curate();
    assert.equal(result.status, 0, result.stderr);
    const stored = JSON.parse(readFileSync(file, "utf8"));
    const find = (id) => stored.models.find((model) => model.upstreamModel === id);

    // Documented window and documented ladder.
    const beam = find(beamId);
    assert.equal(beam.contextWindow, 1_048_576);
    assert.equal(beam.autoCompact, 891_289);
    assert.ok(
      beam.contextWindow - beam.autoCompact >=
        curatedModelOutputLimit("opencode-go", beamId),
    );
    assert.deepEqual(
      beam.reasoningLevels.map((level) => level.effort),
      ["low", "medium", "high", "xhigh", "max"],
    );
    assert.equal(beam.defaultEffort, "high");
    assert.equal(beam.description, curatedModelDescription("opencode-go", beamId));
    assert.match(beam.description, /1,048,576/);
    assert.match(beam.description, /models\.dev/);

    // A documented output limit that does not fit the default ratio lowers the
    // compaction threshold instead of overruling the window the id published.
    const minimax = find(minimaxId);
    assert.deepEqual(
      minimax.reasoningLevels.map((level) => level.effort),
      ["low", "medium", "high", "xhigh", "max"],
    );
    assert.equal(minimax.contextWindow, 1_000_000);
    assert.ok(
      minimax.contextWindow - minimax.autoCompact >=
        curatedModelOutputLimit("opencode-go", minimaxId),
      `${minimaxId} reserves ${minimax.contextWindow - minimax.autoCompact} against ` +
        `a ${curatedModelOutputLimit("opencode-go", minimaxId)}-token output limit`,
    );
    assert.match(minimax.description, /1,000,000/);

    // Muse's exact-model profile is never spread across the Chat routes beside
    // it, so a free id that documents no profile still stores none.
    assert.equal(beam.requestProfile, undefined);
    assert.deepEqual(beam.inputModalities, ["text"]);
    // A stored entry keeps the modalities it was curated with; the
    // documented image input is widened onto it when the registry publishes
    // the route, not when curation rewrites the document.
    assert.deepEqual(minimax.inputModalities, ["text"]);

    // A rerun is additive and must not rewrite what it already stored.
    const before = readFileSync(file, "utf8");
    const second = curate();
    assert.equal(second.status, 0, second.stderr);
    assert.equal(readFileSync(file, "utf8"), before);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("--efforts still overrides a documented ladder", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "curate-opencode-go-free-efforts-"));
  const file = path.join(dir, "user-models.json");
  const fixture = path.join(dir, "models.json");
  const beamId = "beam-free";
  const stepId = "step-5-preview-free";
  writeFileSync(fixture, JSON.stringify({ data: [{ id: beamId }, { id: stepId }] }));
  writeFileSync(file, JSON.stringify({
    version: 1,
    models: [{
      slug: "opencode-go/beam-free",
      gatewayModel: "opencode-go-beam-free",
      upstreamModel: beamId,
      provider: "opencode-go",
      listed: true,
      displayName: "Beam Free",
      description:
        "User-curated opencode-go model; conservative default metadata that can be edited in the user model file.",
      priority: 50,
      defaultEffort: "high",
      reasoningLevels: [{ effort: "high", description: "Adaptive reasoning" }],
      contextWindow: 131072,
      autoCompact: 110000,
      inputModalities: ["text"],
      compHash: "opencode-go-beam-free-user-v1",
    }],
  }));
  try {
    const result = spawnSync(
      process.execPath,
      [
        path.join(root, "src", "curate-models.mjs"),
        "opencode-go",
        "--models",
        stepId,
        "--efforts",
        "medium,high",
        "--fixture",
        fixture,
        "--no-apply",
      ],
      {
        cwd: root,
        encoding: "utf8",
        env: {
          ...process.env,
          CODEX_HOME: path.join(dir, "codex"),
          MODEL_ROUTER_STATE_DIR: dir,
          MODEL_ROUTER_USER_MODELS: file,
          MODEL_ROUTER_MODEL_PICKER_STATE: path.join(dir, "model-picker.json"),
          OPENCODE_API_KEY: "",
          OPENCODE_GO_API_KEY: "",
        },
      },
    );
    assert.equal(result.status, 0, result.stderr);
    const storedModels = JSON.parse(readFileSync(file, "utf8")).models;
    const find = (id) => storedModels.find((model) => model.upstreamModel === id);
    // The flag is the operator speaking, so it is the ladder that is stored.
    const stored = find(stepId);
    assert.deepEqual(
      stored.reasoningLevels.map((level) => level.effort),
      ["medium", "high"],
    );
    // An id with no published ladder keeps no claim of one.
    assert.doesNotMatch(stored.description || "", /ladder/);
    // The checked-in route keeps its own published ladder: a curated copy of
    // a route the registry already carries is skipped, so the flag never
    // reaches it.
    assert.deepEqual(
      find(beamId).reasoningLevels.map((level) => level.effort),
      ["low", "medium", "high", "xhigh", "max"],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("scripted curation records that a served window and modalities came from the provider's catalog", () => {
  const providerId = "openrouter";
  const upstreamModel = "vendor/sized";
  const dir = mkdtempSync(path.join(os.tmpdir(), "curate-advertised-"));
  const file = path.join(dir, "user-models.json");
  const fixture = path.join(dir, "models.json");
  writeFileSync(fixture, JSON.stringify({ data: [
    { id: upstreamModel, context_length: 1048576, architecture: { input_modalities: ["text", "image", "file"] } },
    { id: "vendor/silent" },
    { id: "vendor/audio-only", architecture: { input_modalities: ["audio"] } },
  ] }));
  try {
    const result = spawnSync(
      process.execPath,
      [
        path.join(root, "src", "curate-models.mjs"),
        providerId,
        "--models",
        `${upstreamModel},vendor/silent,vendor/audio-only`,
        "--fixture",
        fixture,
        "--no-apply",
      ],
      {
        cwd: root,
        encoding: "utf8",
        env: {
          ...process.env,
          CODEX_HOME: path.join(dir, "codex"),
          MODEL_ROUTER_STATE_DIR: dir,
          MODEL_ROUTER_USER_MODELS: file,
          MODEL_ROUTER_MODEL_PICKER_STATE: path.join(dir, "model-picker.json"),
          OPENROUTER_API_KEY: "",
        },
      },
    );
    assert.equal(result.status, 0, result.stderr);
    const models = JSON.parse(readFileSync(file, "utf8")).models;
    const sized = models.find((model) => model.upstreamModel === upstreamModel);
    assert.equal(sized.contextWindow, 1048576);
    assert.deepEqual(sized.inputModalities, ["text", "image"], "file is advertised but not publishable; text and image survive");
    assert.match(sized.description, /context window and input modalities as advertised by the provider's catalog/);
    const audioOnly = models.find((model) => model.upstreamModel === "vendor/audio-only");
    assert.deepEqual(audioOnly.inputModalities, ["text"], "an unpublishable modality set falls back to the default, never an empty list");
    assert.match(audioOnly.description, /conservative default metadata/);
    const silent = models.find((model) => model.upstreamModel === "vendor/silent");
    assert.equal(silent.contextWindow, 131072);
    assert.match(silent.description, /conservative default metadata/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("interactive image choice overrides advertised modalities in the saved model", () => {
  for (const contextLength of [undefined, 131072]) for (const acceptImage of [false, true]) {
    const dir = mkdtempSync(path.join(os.tmpdir(), "curate-image-choice-"));
    const fixture = path.join(dir, "models.json");
    const file = path.join(dir, "user-models.json");
    writeFileSync(fixture, JSON.stringify({ data: [{ id: "vendor/vision", ...(contextLength ? { context_length: contextLength } : {}), input_modalities: ["text", "image"] }] }));
    const source = `
      import { registerHooks } from 'node:module';
      import { pathToFileURL } from 'node:url';
      registerHooks({ load(url, context, nextLoad) {
        if (url.endsWith('/src/setup-shared.mjs')) return { format: 'module', shortCircuit: true,
          source: 'let toggles=0; export function promptLine(label){return label.startsWith("Toggle numbers") && toggles++===0 ? "1" : "";} export function confirm(label){return label.includes("image input") ? ${acceptImage} : true;}' };
        return nextLoad(url, context);
      }});
      Object.defineProperty(process.stdin, 'isTTY', { value: true });
      process.argv = [process.execPath, ${JSON.stringify(path.join(root, "src", "curate-models.mjs"))}, 'openrouter', '--fixture', ${JSON.stringify(fixture)}, '--no-apply'];
      await import(pathToFileURL(process.argv[1]).href);
    `;
    try {
      const result = spawnSync(process.execPath, ["--input-type=module", "--eval", source], {
        cwd: root, encoding: "utf8", env: { ...process.env,
          HOME: path.join(dir, "home"), USERPROFILE: path.join(dir, "home"), CODEX_HOME: path.join(dir, "codex"),
          MODEL_ROUTER_STATE_DIR: dir, CODEX_ROUTER_STATE_DIR: dir, MODEL_ROUTER_USER_MODELS: file,
          MODEL_ROUTER_MODEL_PICKER_STATE: path.join(dir, "picker.json"), CODEX_ROUTER_NO_DISCOVERY: "1" },
      });
      assert.equal(result.status, 0, result.stderr);
      const model = JSON.parse(readFileSync(file, "utf8")).models.find((entry) => entry.upstreamModel === "vendor/vision");
      assert.ok(model);
      assert.deepEqual(model.inputModalities, acceptImage ? ["text", "image"] : ["text"]);
      if (!acceptImage) assert.doesNotMatch(model.description, /input modalities as advertised/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});
