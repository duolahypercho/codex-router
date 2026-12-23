import assert from "node:assert/strict";
import test from "node:test";

import {
  chatProviderToolSurface,
  GROQ_MAX_TOOLS,
  GROQ_TOOL_LIMIT_CODE,
} from "../src/chat-tool-surface.mjs";
import { CODEX_APP_TOOLS, mergeCodexAppTools } from "../src/codex-app-tools.mjs";
import { grokLiteralDomain } from "../src/grok-tool-schema.mjs";
import { moonshotSchemaRoute } from "../src/moonshot-schema-routes.mjs";
import {
  buildNamespaceLookups,
  flattenNamespacedHistory,
  flattenNamespaceTools,
  flattenToolSearchHistory,
  flattenToolChoice,
  rewriteNamespaceResponsePayload,
  repairToolSchemaRoots,
  toolSearchRelayAvailable,
} from "../src/namespace-relay.mjs";

function clientToolSearch() {
  return {
    type: "tool_search",
    execution: "client",
    description: "Search deferred tools.",
    parameters: {
      type: "object",
      properties: { query: { type: "string" } },
      required: ["query"],
      additionalProperties: false,
    },
  };
}

function largeClientSurface({
  plainTools = 111,
  toolSearch = false,
  appTools = [
    { type: "function", name: "load_workspace_dependencies" },
    { type: "function", name: "navigate_to_codex_page" },
    { type: "function", name: "read_thread_terminal" },
  ],
} = {}) {
  return [
    ...(toolSearch ? [clientToolSearch()] : []),
    ...Array.from({ length: plainTools }, (_, index) => ({
      type: "function",
      name: `core_tool_${index}`,
      parameters: { type: "object" },
    })),
    {
      type: "namespace",
      name: "codex_app",
      tools: appTools,
    },
  ];
}

test("Groq defers only injected app definitions without requiring tool_search", () => {
  const client = largeClientSurface();
  const normallyExpanded = flattenNamespaceTools(mergeCodexAppTools(client).tools);
  assert.equal(normallyExpanded.tools.length, 129, "regression fixture reproduces issue #449");

  const routed = chatProviderToolSurface(client, "groq");
  const clientFlattened = flattenNamespaceTools(client);
  assert.equal(routed.tools.length, 114);
  assert.deepEqual(routed.tools, clientFlattened.tools);
  assert.equal(toolSearchRelayAvailable(routed.namespaces), false);

  const routedNames = new Set(routed.tools.map((tool) => tool.name));
  for (const tool of clientFlattened.tools) {
    assert.ok(routedNames.has(tool.name), `client tool ${tool.name} must survive`);
  }
  assert.equal(routedNames.has("codex_app__create_thread"), false);
  assert.equal(routedNames.has("plugin_management__uninstall_plugin"), false);
});

test("Groq refuses an over-limit surface instead of dropping client tools", () => {
  assert.throws(
    () => chatProviderToolSurface(largeClientSurface({ plainTools: 126 }), "groq"),
    (error) => {
      assert.equal(error.code, GROQ_TOOL_LIMIT_CODE);
      assert.equal(error.status, 400);
      assert.equal(error.limit, GROQ_MAX_TOOLS);
      assert.equal(error.clientToolCount, 129);
      return true;
    },
  );
});

test("Groq restores injected app definitions referenced by native and flattened history", () => {
  const input = [
    {
      type: "function_call",
      name: "create_thread",
      namespace: "codex_app",
      call_id: "thread-1",
      arguments: "{}",
    },
    {
      type: "function_call",
      name: "codex_app__read_thread",
      call_id: "thread-2",
      arguments: "{}",
    },
  ];
  const routed = chatProviderToolSurface(largeClientSurface(), "groq", { input });
  assert.equal(routed.tools.length, 116);
  assert.ok(routed.tools.some((tool) => tool.name === "codex_app__create_thread"));
  assert.ok(routed.tools.some((tool) => tool.name === "codex_app__read_thread"));
  const history = flattenNamespacedHistory(input, routed.namespaces);
  assert.deepEqual(history[0], {
    type: "function_call",
    name: "codex_app__create_thread",
    call_id: "thread-1",
    arguments: "{}",
  });
  assert.equal(history[1], input[1], "already-flattened history stays byte-identical");
});

test("Groq restores an injected app definition referenced by a forced choice", () => {
  const toolChoice = {
    type: "function",
    name: "send_message_to_thread",
    namespace: "codex_app",
  };
  const routed = chatProviderToolSurface(largeClientSurface(), "groq", { toolChoice });
  assert.ok(
    routed.tools.some((tool) => tool.name === "codex_app__send_message_to_thread"),
  );
  assert.deepEqual(flattenToolChoice(toolChoice, routed.namespaces), {
    type: "function",
    name: "codex_app__send_message_to_thread",
  });
});

test("Groq admits nested and allowed-tools app choices without rewriting other choice types", () => {
  const nestedChoice = {
    type: "function",
    namespace: "codex_app",
    function: { name: "create_thread" },
  };
  const nested = chatProviderToolSurface(largeClientSurface(), "groq", {
    toolChoice: nestedChoice,
  });
  assert.ok(nested.tools.some((tool) => tool.name === "codex_app__create_thread"));
  assert.deepEqual(flattenToolChoice(nestedChoice, nested.namespaces), {
    type: "function",
    function: { name: "codex_app__create_thread" },
  });

  const allowedChoice = {
    type: "allowed_tools",
    mode: "auto",
    tools: [
      { type: "function", namespace: "codex_app", name: "send_message_to_thread" },
      { type: "function", function: { name: "codex_app__read_thread" } },
      { type: "custom", name: "apply_patch" },
      { type: "tool_search", execution: "client" },
    ],
  };
  const allowed = chatProviderToolSurface(largeClientSurface(), "groq", {
    toolChoice: allowedChoice,
  });
  assert.ok(
    allowed.tools.some((tool) => tool.name === "codex_app__send_message_to_thread"),
  );
  assert.ok(allowed.tools.some((tool) => tool.name === "codex_app__read_thread"));
  assert.deepEqual(flattenToolChoice(allowedChoice, allowed.namespaces), {
    ...allowedChoice,
    tools: [
      { type: "function", name: "codex_app__send_message_to_thread" },
      allowedChoice.tools[1],
      allowedChoice.tools[2],
      allowedChoice.tools[3],
    ],
  });
});

test("Groq infers a unique bare deferred app name from stored history", () => {
  const input = [{ type: "function_call", name: "create_thread", call_id: "bare-1" }];
  const routed = chatProviderToolSurface(largeClientSurface(), "groq", { input });
  assert.ok(routed.tools.some((tool) => tool.name === "codex_app__create_thread"));
  assert.deepEqual(flattenNamespacedHistory(input, routed.namespaces), [{
    type: "function_call",
    name: "codex_app__create_thread",
    call_id: "bare-1",
  }]);
});

test("Groq refuses an absent forced app when the client already occupies 128 slots", () => {
  assert.throws(
    () => chatProviderToolSurface(largeClientSurface({ plainTools: 125 }), "groq", {
      toolChoice: { type: "function", function: { name: "codex_app__create_thread" } },
    }),
    (error) => {
      assert.equal(error.code, GROQ_TOOL_LIMIT_CODE);
      assert.equal(error.clientToolCount, 128);
      assert.equal(error.referencedToolCapacity, 0);
      assert.equal(error.referencedToolCount, 1);
      return true;
    },
  );
});

test("Groq aliases a plain flattened spelling away from its injected app identity", () => {
  const client = [
    ...largeClientSurface({ plainTools: 110 }),
    { type: "function", name: "codex_app__create_thread", parameters: { type: "object" } },
  ];
  const input = [
    { type: "function_call", name: "codex_app__create_thread", call_id: "plain" },
    {
      type: "function_call",
      namespace: "codex_app",
      name: "create_thread",
      call_id: "app",
    },
  ];
  const routed = chatProviderToolSurface(client, "groq", { input });
  const history = flattenNamespacedHistory(input, routed.namespaces);
  assert.notEqual(history[0].name, history[1].name);
  assert.match(history[0].name, /^codex_app__create_thread_/);
  assert.match(history[1].name, /^codex_app__create_thread_/);
  assert.equal(history[0].name.length, "codex_app__create_thread".length + 13);
  assert.equal(history[1].name.length, "codex_app__create_thread".length + 13);

  const restored = rewriteNamespaceResponsePayload({
    output: [
      { type: "function_call", name: history[0].name, call_id: "plain", arguments: "{}" },
      { type: "function_call", name: history[1].name, call_id: "app", arguments: "{}" },
    ],
  }, buildNamespaceLookups(routed.namespaces));
  assert.deepEqual(restored.output[0], {
    type: "function_call",
    name: "codex_app__create_thread",
    call_id: "plain",
    arguments: "{}",
  });
  assert.deepEqual(restored.output[1], {
    type: "function_call",
    name: "create_thread",
    namespace: "codex_app",
    call_id: "app",
    arguments: "{}",
  });
});

test("an exact plain create_thread wins while an explicit app identity remains available", () => {
  const client = [
    ...largeClientSurface({ plainTools: 110 }),
    { type: "function", name: "create_thread", parameters: { type: "object" } },
  ];
  const plainOnly = chatProviderToolSurface(client, "groq", {
    input: [{ type: "function_call", name: "create_thread" }],
  });
  assert.equal(
    plainOnly.tools.some((tool) => tool.name === "codex_app__create_thread"),
    false,
  );

  const routed = chatProviderToolSurface(client, "groq", {
    input: [{ type: "function_call", namespace: "codex_app", name: "create_thread" }],
  });
  const restored = rewriteNamespaceResponsePayload({
    output: [
      { type: "function_call", name: "create_thread", arguments: "{}" },
      { type: "function_call", name: "codex_app__create_thread", arguments: "{}" },
    ],
  }, buildNamespaceLookups(routed.namespaces));
  assert.deepEqual(restored.output, [
    { type: "function_call", name: "create_thread", arguments: "{}" },
    {
      type: "function_call",
      name: "create_thread",
      namespace: "codex_app",
      arguments: "{}",
    },
  ]);
});

test("a client app definition wins over the injected snapshot on Groq", () => {
  const clientDefinition = {
    type: "function",
    name: "create_thread",
    description: "Current client schema wins.",
    inputSchema: {
      type: "object",
      properties: { current: { type: "boolean" } },
    },
  };
  const client = largeClientSurface({
    appTools: [
      { type: "function", name: "load_workspace_dependencies" },
      { type: "function", name: "navigate_to_codex_page" },
      { type: "function", name: "read_thread_terminal" },
      clientDefinition,
    ],
  });
  const routed = chatProviderToolSurface(client, "groq", {
    input: [{
      type: "function_call",
      name: "create_thread",
      namespace: "codex_app",
    }],
  });
  const selected = routed.tools.filter((tool) => tool.name === "codex_app__create_thread");
  assert.equal(selected.length, 1);
  assert.equal(selected[0].description, clientDefinition.description);
  assert.deepEqual(selected[0].inputSchema, clientDefinition.inputSchema);
});

test("Groq refuses when client plus referenced app definitions exceed the cap", () => {
  assert.throws(
    () => chatProviderToolSurface(
      largeClientSurface({ plainTools: 125 }),
      "groq",
      {
        input: [
          { type: "function_call", name: "codex_app__create_thread" },
          { type: "function_call", name: "codex_app__send_message_to_thread" },
        ],
      },
    ),
    (error) => {
      assert.equal(error.code, GROQ_TOOL_LIMIT_CODE);
      assert.equal(error.clientToolCount, 128);
      assert.equal(error.referencedToolCapacity, 0);
      assert.equal(error.referencedToolCount, 2);
      return true;
    },
  );
});

test("tool-search capable chat providers keep the client-deferred app surface", () => {
  const client = largeClientSurface({ plainTools: 2, toolSearch: true });
  const clientFlattened = flattenNamespaceTools(client);
  const routed = chatProviderToolSurface(client, "zai-coding");

  assert.equal(toolSearchRelayAvailable(routed.namespaces), true);
  assert.deepEqual(routed.tools, clientFlattened.tools);
  assert.equal(
    routed.tools.some((tool) => tool.name === "codex_app__create_thread"),
    false,
  );
  assert.equal(
    routed.tools.some((tool) => tool.name === "plugin_management__uninstall_plugin"),
    false,
  );
});

test("tool-search capable chat providers add back only referenced deferred app tools", () => {
  const client = largeClientSurface({ plainTools: 2, toolSearch: true });
  const routed = chatProviderToolSurface(client, "zai-coding", {
    input: [{
      type: "function_call",
      namespace: "codex_app",
      name: "create_thread",
      call_id: "history-thread",
      arguments: "{}",
    }],
    toolChoice: {
      type: "function",
      namespace: "codex_app",
      name: "send_message_to_thread",
    },
  });
  const names = new Set(routed.tools.map((tool) => tool.name));

  assert.equal(toolSearchRelayAvailable(routed.namespaces), true);
  assert.equal(names.has("codex_app__create_thread"), true);
  assert.equal(names.has("codex_app__send_message_to_thread"), true);
  assert.equal(names.has("codex_app__automation_update"), false);
  assert.equal(names.has("plugin_management__uninstall_plugin"), false);
});

test("non-Groq providers without tool search preserve the normally expanded tool surface", () => {
  const client = largeClientSurface();
  const expected = flattenNamespaceTools(mergeCodexAppTools(client).tools);
  const routed = chatProviderToolSurface(client, "openrouter");
  assert.equal(routed.tools.length, 129);
  assert.equal(
    JSON.stringify(routed.tools),
    JSON.stringify(expected.tools),
    "the non-Groq provider-facing tool bytes stay unchanged",
  );
  assert.deepEqual(routed.tools, expected.tools);
  assert.deepEqual([...routed.namespaces], [...expected.namespaces]);
});

// Issue #626: Command Code answers `HTTP 400: \`name\` must be at most 64
// characters, got 80` before generation, so the exact reported tool has to
// reach the provider under a bounded alias and come back as its client
// identity. The tool below is the 80-character name from that report.
const COMMAND_CODE_LONG_TOOL =
  "mcp__openai_api_key_local_confirmation__confirm_openai_api_key_local_destination";

function commandCodeSurface() {
  return [
    {
      type: "function",
      name: COMMAND_CODE_LONG_TOOL,
      parameters: { type: "object" },
    },
    { type: "namespace", name: "codex_app", tools: [{ type: "function", name: "create_thread" }] },
  ];
}

for (const [providerId, upstreamModel] of [
  ["commandcode"],
  ["commandcode-messages"],
  ["commandcode-kimi"],
  ["openrouter", "meta/muse-spark-1.3-contributor"],
]) {
  test(`${providerId} bounds provider-facing tool names to 64 characters`, () => {
    assert.equal(COMMAND_CODE_LONG_TOOL.length, 80, "regression fixture reproduces issue #626");
    const routed = chatProviderToolSurface(commandCodeSurface(), providerId, { upstreamModel });
    const names = routed.tools.map((tool) => tool.name);
    for (const name of names) {
      assert.ok(
        name.length <= 64,
        `${name} is ${name.length} characters, which the upstream rejects`,
      );
    }
    const alias = names.find((name) => name !== "codex_app__create_thread");
    assert.ok(alias, "the long client tool must still be offered");
    assert.notEqual(alias, COMMAND_CODE_LONG_TOOL, "the alias must differ from the client name");

    // The alias is only safe because it is reversible: a call the model makes
    // under the bounded spelling has to come back as the client's own tool.
    const restored = rewriteNamespaceResponsePayload(
      {
        output: [
          { type: "function_call", name: alias, arguments: "{}" },
        ],
      },
      buildNamespaceLookups(routed.namespaces),
    );
    assert.equal(restored.output[0].name, COMMAND_CODE_LONG_TOOL);
  });

  test(`${providerId} keeps the bounded alias deterministic across identical surfaces`, () => {
    const first = chatProviderToolSurface(commandCodeSurface(), providerId, { upstreamModel });
    const second = chatProviderToolSurface(commandCodeSurface(), providerId, { upstreamModel });
    assert.deepEqual(
      first.tools.map((tool) => tool.name),
      second.tools.map((tool) => tool.name),
    );
  });
}

test("every chat provider aliases a plain flattened spelling away from its app identity", () => {
  // The same shape the Groq case above covers, on the providers that reach the
  // other branch. Codex injects its app tools as a `codex_app` namespace and
  // also sends the flattened spelling, so the two identities collide on the
  // wire. Without deterministic aliases the tool list carries one name twice,
  // the client's own `codex_app__create_thread` is unreachable for the turn,
  // and the past call it made is restored under the namespaced identity Codex
  // dispatches somewhere else.
  const client = [
    { type: "function", name: "shell", parameters: { type: "object" } },
    { type: "function", name: "codex_app__create_thread", parameters: { type: "object" } },
  ];
  const input = [
    { type: "function_call", name: "codex_app__create_thread", call_id: "plain" },
    { type: "function_call", namespace: "codex_app", name: "create_thread", call_id: "app" },
  ];
  for (const providerId of ["deepseek", "openrouter", "zai", "moonshot"]) {
    const routed = chatProviderToolSurface(client, providerId, { input });
    const names = routed.tools
      .filter((tool) => tool?.type === "function")
      .map((tool) => tool.name);
    assert.equal(
      new Set(names).size,
      names.length,
      `${providerId} sent one tool name twice: ${names.join(", ")}`,
    );

    const history = flattenNamespacedHistory(input, routed.namespaces);
    assert.notEqual(history[0].name, history[1].name, providerId);

    const restored = rewriteNamespaceResponsePayload({
      output: [
        { type: "function_call", name: history[0].name, call_id: "plain", arguments: "{}" },
        { type: "function_call", name: history[1].name, call_id: "app", arguments: "{}" },
      ],
    }, buildNamespaceLookups(routed.namespaces));
    assert.deepEqual(restored.output[0], {
      type: "function_call",
      name: "codex_app__create_thread",
      call_id: "plain",
      arguments: "{}",
    }, providerId);
    assert.deepEqual(restored.output[1], {
      type: "function_call",
      name: "create_thread",
      namespace: "codex_app",
      call_id: "app",
      arguments: "{}",
    }, providerId);
  }
});

test("a live top-level schema wins over a discovered one on every chat route", () => {
  // `flattenToolSearchHistory` states the rule: live top-level schemas win on
  // a name collision. It compared provider-facing names, so on a route that
  // aliases collisions the discovered tool was handed a different name, stopped
  // colliding, and the stale schema was declared beside the live one -- two
  // definitions of one tool, the wrong one first.
  const tools = [
    clientToolSearch(),
    { type: "function", name: "shell", parameters: { type: "object", properties: {} } },
    {
      type: "function",
      name: "mcp__calendar__create_event",
      description: "Current live schema.",
      parameters: { type: "object", properties: { live: { type: "boolean" } } },
    },
  ];
  const input = [
    { type: "tool_search_call", call_id: "s1", execution: "client", arguments: { query: "calendar" } },
    {
      type: "tool_search_output",
      call_id: "s1",
      status: "completed",
      execution: "client",
      tools: [{
        type: "namespace",
        name: "mcp__calendar",
        description: "Calendar tools.",
        tools: [
          { type: "function", name: "create_event", parameters: { type: "object", properties: { stale: { type: "string" } } } },
          { type: "function", name: "delete_event", parameters: { type: "object", properties: { id: { type: "string" } } } },
        ],
      }],
    },
  ];
  for (const providerId of ["groq", "commandcode", "deepseek", "openrouter"]) {
    const routed = chatProviderToolSurface(tools, providerId, { input });
    const flattened = flattenToolSearchHistory(input, routed.tools, routed.namespaces, {
      maxTools: 128,
    });
    const calendarTools = flattened.tools
      .filter((tool) => tool?.type === "function" && tool.name.startsWith("mcp__calendar"))
      .map((tool) => tool.name);
    assert.deepEqual(
      calendarTools,
      ["mcp__calendar__create_event", "mcp__calendar__delete_event"],
      `${providerId} redeclared the discovered schema beside the live one`,
    );
    const searchOutput = flattened.input.find(
      (item) => item?.type === "function_call_output" && item.call_id === "s1",
    );
    assert.deepEqual(
      JSON.parse(searchOutput.output).tools.map((tool) => tool.name),
      ["mcp__calendar__delete_event"],
      providerId,
    );
  }
});

test("collision aliases are the same on a bounded and an unbounded provider", () => {
  // The alias is derived from the native identity, not the route, so an
  // operator comparing two providers sees one answer.
  const client = [
    { type: "function", name: "codex_app__create_thread", parameters: { type: "object" } },
  ];
  const bounded = chatProviderToolSurface(client, "commandcode").tools.map((tool) => tool.name);
  const unbounded = chatProviderToolSurface(client, "deepseek").tools.map((tool) => tool.name);
  assert.deepEqual(unbounded, bounded);
});

for (const [providerId, upstreamModel] of [
  ["openrouter"],
  ["openrouter", "meta/muse-spark-1.3"],
  ["openrouter", "meta/muse-spark-1.2-contributor"],
  ["nousresearch", "meta/muse-spark-1.3-contributor"],
]) {
  test(`${providerId}/${upstreamModel} keeps the unbounded 80-character name`, () => {
    const routed = chatProviderToolSurface(commandCodeSurface(), providerId, { upstreamModel });
    assert.ok(
      routed.tools.some((tool) => tool.name === COMMAND_CODE_LONG_TOOL),
      "unaffected routes retain their original names",
    );
  });
}

// A fresh routed turn ships the whole deferred connector registry. The unit
// behaviour lives in test/namespace-relay.test.mjs; this guards the request
// path, where `mergeCodexAppTools` could otherwise hand the deferred surface
// back to the provider after the relay dropped it.
function deferredConnectorSurface() {
  const connector = (namespace, name) => ({
    type: "function",
    name,
    defer_loading: true,
    description: `Call the ${namespace} connector.`,
    parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
  });
  return [
    { type: "function", name: "shell", parameters: { type: "object", properties: {} } },
    clientToolSearch(),
    {
      // When the router supplies its own app snapshot, known definitions are
      // eager. A client search relay instead owns discovery of these deferred
      // client registrations.
      type: "namespace",
      name: "codex_app",
      defer_loading: true,
      tools: [
        { type: "function", name: "navigate_to_codex_page", defer_loading: true },
        connector("codex_app", "read_connector_page"),
      ],
    },
    {
      type: "namespace",
      name: "mcp__codex_apps__notion",
      tools: [connector("notion", "search"), connector("notion", "fetch")],
    },
    {
      type: "namespace",
      name: "mcp__codex_apps__slack",
      defer_loading: true,
      tools: [{ type: "function", name: "post_message" }],
    },
  ];
}

test("a chat route omits deferred connector tools behind the bridged search relay", () => {
  const routed = chatProviderToolSurface(deferredConnectorSurface(), "deepseek");
  const names = routed.tools.map((tool) => tool.name);
  assert.ok(names.includes("shell"));
  assert.ok(names.includes("tool_search"));
  // A client search relay owns discovery on current routes. Unreferenced app
  // snapshot definitions are not injected, and the client's deferred app
  // registration remains hidden until a search or explicit reference needs it.
  assert.ok(!names.includes("codex_app__navigate_to_codex_page"));
  assert.ok(!names.includes("codex_app__automation_update"));
  assert.ok(!names.includes("plugin_management__uninstall_plugin"));
  // Everything else Codex registered with deferLoading stays out of the prompt.
  assert.ok(!names.includes("codex_app__read_connector_page"));
  assert.ok(!names.some((name) => name.startsWith("mcp__codex_apps__")));
  assert.ok(
    routed.tools.every((tool) => !("defer_loading" in tool)),
    "the registration flag never reaches a provider",
  );
});

test("a chat route sends non-connector deferred tools when no search relay is bridged", () => {
  withConnectorAllowList("none", () => {
    const withoutSearch = deferredConnectorSurface().filter((tool) => tool.type !== "tool_search");
    const routed = chatProviderToolSurface(withoutSearch, "deepseek");
    const names = routed.tools.map((tool) => tool.name);
    // Without a client search relay, the router supplies its eager snapshot.
    // Client registrations for known app tools retain their schemas while
    // their deferral flags are removed by the snapshot merge.
    assert.ok(names.includes("codex_app__navigate_to_codex_page"));
    assert.ok(names.includes("codex_app__automation_update"));
    assert.ok(names.includes("plugin_management__uninstall_plugin"));
    // A deferral marker outside the connector namespaces means nothing without
    // a relay to serve the search, so that definition is still sent.
    assert.ok(names.includes("codex_app__read_connector_page"));
    // Connector withholding applies independently of a client search relay.
    assert.ok(!names.includes("mcp__codex_apps__notion__search"));
    assert.ok(!names.includes("mcp__codex_apps__slack__post_message"));
    assert.ok(
      routed.tools.every((tool) => !("defer_loading" in tool)),
      "a sent definition never carries the registration flag either",
    );
  });
});

test("a chat route re-declares a deferred connector the transcript already called", () => {
  const routed = chatProviderToolSurface(deferredConnectorSurface(), "deepseek", {
    input: [
      {
        type: "function_call",
        call_id: "call-1",
        namespace: "mcp__codex_apps__notion",
        name: "search",
        arguments: '{"query":"roadmap"}',
      },
    ],
  });
  const withHistory = flattenToolSearchHistory(
    [
      {
        type: "function_call",
        call_id: "call-1",
        namespace: "mcp__codex_apps__notion",
        name: "search",
        arguments: '{"query":"roadmap"}',
      },
    ],
    routed.tools,
    routed.namespaces,
  );
  const names = withHistory.tools.map((tool) => tool.name);
  assert.ok(names.includes("mcp__codex_apps__notion__search"));
  assert.ok(!names.includes("mcp__codex_apps__notion__fetch"));
  assert.ok(withHistory.tools.every((tool) => !("defer_loading" in tool)));
});

// A synthetic scale fixture using namespace counts and approximate sizes
// reported with the incoming PR. Child names and schemas are generated below;
// it proves selection and serialized-size reduction for this fixture, not a
// live Codex capture, token accounting or provider billing. It deliberately has
// no deferral markers or search control, and children use `inputSchema`.
const REAL_TURN_NAMESPACES = [
  ["collaboration", 6, 9],
  ["mcp__codex_app", 31, 31],
  ["mcp__cua_repl", 2, 3],
  ["mcp__node_repl", 3, 4],
  ["mcp__openai_artifact_template_picker", 2, 3],
  ["image_gen", 1, 2],
  ["mcp__codex_apps__airtable", 47, 105],
  ["mcp__codex_apps__apify", 22, 39],
  ["mcp__codex_apps__canva", 33, 82],
  ["mcp__codex_apps__codex_document_control", 3, 4],
  ["mcp__codex_apps__figma", 38, 77],
  ["mcp__codex_apps__github", 89, 75],
  ["mcp__codex_apps__gmail", 21, 32],
  ["mcp__codex_apps__google_calendar", 15, 18],
  ["mcp__codex_apps__google_drive", 45, 69],
  ["mcp__codex_apps__granola", 6, 8],
  ["mcp__codex_apps__hotline", 1, 1],
  ["mcp__codex_apps__linkedin", 1, 1],
  ["mcp__codex_apps__notion", 36, 84],
  ["mcp__codex_apps__plugin_management", 6, 10],
  ["mcp__codex_apps__safety_settings", 5, 4],
  ["mcp__codex_apps__sites", 23, 36],
  ["mcp__codex_apps__slack", 38, 71],
  ["mcp__codex_apps__todoist__to_do_list___calendar", 47, 58],
  ["mcp__codex_apps__vercel", 24, 26],
];

const CONNECTOR_PREFIX = "mcp__codex_apps__";

function realTurnChildName(namespace, index) {
  return `${namespace.replace(/^mcp__(codex_apps__)?/, "")}_op_${index}`;
}

function realTurnChild(namespace, index, padding) {
  return {
    type: "function",
    name: realTurnChildName(namespace, index),
    description: `Operation ${index} on ${namespace}. ${"d".repeat(padding)}`,
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search text." },
        limit: { type: "integer", description: "Maximum rows." },
        cursor: { type: "string", description: "Opaque pagination cursor." },
      },
      required: ["query"],
      additionalProperties: false,
    },
  };
}

function realTurnSurface() {
  return [
    ...Array.from({ length: 11 }, (_, index) => ({
      type: "function",
      name: `core_op_${index}`,
      parameters: { type: "object", properties: {}, additionalProperties: false },
    })),
    { type: "custom", name: "apply_patch", description: "Apply a patch." },
    { type: "web_search" },
    ...REAL_TURN_NAMESPACES.map(realTurnNamespace),
  ];
}

// Pad generated schemas to the fixture's target size. These bytes are an
// illustrative workload; they are not measurements from a live provider turn.
function realTurnNamespace([name, children, kilobytes]) {
  const build = (padding) => ({
    type: "namespace",
    name,
    tools: Array.from({ length: children }, (_, index) => realTurnChild(name, index, padding)),
  });
  const bare = JSON.stringify(build(0)).length;
  return build(Math.max(0, Math.round((kilobytes * 1024 - bare) / children)));
}

function withConnectorAllowList(value, run) {
  const previous = process.env.CODEX_ROUTER_APP_CONNECTORS;
  if (value === undefined) delete process.env.CODEX_ROUTER_APP_CONNECTORS;
  else process.env.CODEX_ROUTER_APP_CONNECTORS = value;
  try {
    return run();
  } finally {
    if (previous === undefined) delete process.env.CODEX_ROUTER_APP_CONNECTORS;
    else process.env.CODEX_ROUTER_APP_CONNECTORS = previous;
  }
}

function eagerConnectorNamespaces(tools) {
  return REAL_TURN_NAMESPACES.map(([name]) => name)
    .filter((name) => name.startsWith(CONNECTOR_PREFIX))
    .filter((name) => tools.some((tool) => tool.name?.startsWith(`${name}__`)));
}

test("a fresh routed turn keeps every app connector eager by default", () => {
  const routed = withConnectorAllowList(undefined, () =>
    chatProviderToolSurface(realTurnSurface(), "opencode-go"),
  );
  const optedOut = withConnectorAllowList("all", () =>
    chatProviderToolSurface(realTurnSurface(), "opencode-go"),
  );
  // Withholding is opt-in: an unset variable must reach the provider with the
  // same surface the router sent before the feature existed, which is the one
  // `all` asks for explicitly.
  assert.equal(routed.tools.length, optedOut.tools.length);
  assert.deepEqual(
    JSON.stringify(routed.tools).length,
    JSON.stringify(optedOut.tools).length,
  );
  assert.equal(routed.tools.length, 558);
  assert.deepEqual(
    eagerConnectorNamespaces(routed.tools),
    REAL_TURN_NAMESPACES.map(([name]) => name).filter((name) =>
      name.startsWith(CONNECTOR_PREFIX),
    ),
  );
});

test("the connector allow-list value none withholds every connector", () => {
  const eager = withConnectorAllowList("all", () =>
    chatProviderToolSurface(realTurnSurface(), "opencode-go"),
  );
  const routed = withConnectorAllowList("none", () =>
    chatProviderToolSurface(realTurnSurface(), "opencode-go"),
  );
  const eagerBytes = JSON.stringify(eager.tools).length;
  const routedBytes = JSON.stringify(routed.tools).length;
  // This deterministic fixture expands to 558 tools and over 900 KiB.
  assert.equal(eager.tools.length, 558);
  assert.ok(eagerBytes > 900 * 1024, `${eagerBytes} bytes eager`);
  // The remaining surface is exactly the client's non-connector tools;
  // modern MCP app registration must not acquire a second legacy snapshot.
  assert.ok(routedBytes < 128 * 1024, `${routedBytes} bytes routed`);
  assert.ok(routedBytes * 8 < eagerBytes, `${routedBytes} of ${eagerBytes} bytes`);
  const names = routed.tools.map((tool) => tool.name);
  assert.deepEqual(eagerConnectorNamespaces(routed.tools), []);
  // The app's own toolset, the collaboration runtime, the repls, the template
  // picker, image_gen and every plain tool are still declared in full.
  assert.equal(
    names.filter((name) => name?.startsWith("mcp__codex_app__")).length,
    31,
  );
  assert.equal(names.filter((name) => name?.startsWith("collaboration__")).length, 6);
  assert.ok(names.includes("mcp__node_repl__node_repl_op_0"));
  assert.ok(names.includes("image_gen__image_gen_op_0"));
  assert.ok(names.includes("mcp__openai_artifact_template_picker__openai_artifact_template_picker_op_0"));
  assert.ok(!names.some(name => name?.startsWith("codex_app__")));
  assert.ok(names.includes("core_op_0"));
  assert.ok(routed.tools.some((tool) => tool?.type === "custom"));
  assert.ok(routed.tools.some((tool) => tool?.type === "web_search"));
});

test("the connector allow-list keeps exactly the named connectors eager", () => {
  const routed = withConnectorAllowList(" Airtable , gmail ", () =>
    chatProviderToolSurface(realTurnSurface(), "opencode-go"),
  );
  assert.deepEqual(eagerConnectorNamespaces(routed.tools), [
    "mcp__codex_apps__airtable",
    "mcp__codex_apps__gmail",
  ]);
  const names = routed.tools.map((tool) => tool.name);
  assert.equal(
    names.filter((name) => name?.startsWith("mcp__codex_apps__airtable__")).length,
    47,
  );
  assert.equal(names.filter((name) => name?.startsWith("mcp__codex_apps__gmail__")).length, 21);
});

test("the connector allow-list value all restores the whole eager surface", () => {
  const eager = withConnectorAllowList("all", () =>
    chatProviderToolSurface(realTurnSurface(), "opencode-go"),
  );
  const declared = REAL_TURN_NAMESPACES.reduce((total, [, children]) => total + children, 0);
  // 11 functions + custom + web_search + every caller-owned namespace child.
  assert.equal(eager.tools.length, declared + 13);
  for (const [namespace, children] of REAL_TURN_NAMESPACES) {
    assert.equal(
      eager.tools.filter((tool) => tool.name?.startsWith(`${namespace}__`)).length,
      children,
      `${namespace} is declared in full`,
    );
  }
});

for (const [label, storedCall] of [
  [
    "the flattened wire name",
    {
      type: "function_call",
      call_id: "call-airtable",
      name: "mcp__codex_apps__airtable__airtable_op_3",
      arguments: '{"query":"roadmap"}',
    },
  ],
  [
    "the namespaced form Codex dispatches by",
    {
      type: "function_call",
      call_id: "call-airtable",
      namespace: "mcp__codex_apps__airtable",
      name: "airtable_op_3",
      arguments: '{"query":"roadmap"}',
    },
  ],
]) {
  test(`a stored connector call under ${label} restores only that definition`, () => {
    withConnectorAllowList("none", () => {
      const input = [storedCall];
      const routed = chatProviderToolSurface(realTurnSurface(), "opencode-go", { input });
      // This turn carries no tool_search control, so the restore may not
      // depend on a live relay.
      assert.equal(toolSearchRelayAvailable(routed.namespaces), false);
      const withHistory = flattenToolSearchHistory(input, routed.tools, routed.namespaces);
      const names = withHistory.tools.map((tool) => tool.name);
      assert.ok(names.includes("mcp__codex_apps__airtable__airtable_op_3"));
      assert.equal(
        names.filter((name) => name?.startsWith(CONNECTOR_PREFIX)).length,
        1,
        "every other connector tool stays withheld",
      );
      const renamed = flattenNamespacedHistory(withHistory.input, routed.namespaces);
      assert.equal(renamed[0].name, "mcp__codex_apps__airtable__airtable_op_3");
      assert.equal(renamed[0].namespace, undefined);
      // Withholding a definition never unregisters its identity: the model's
      // next call under the flat wire name still comes back as the namespaced
      // one Codex dispatches.
      const restored = rewriteNamespaceResponsePayload(
        {
          output: [
            {
              type: "function_call",
              name: "mcp__codex_apps__airtable__airtable_op_3",
              call_id: "call-airtable",
              arguments: "{}",
            },
          ],
        },
        buildNamespaceLookups(routed.namespaces),
      );
      assert.deepEqual(restored.output[0], {
        type: "function_call",
        name: "airtable_op_3",
        call_id: "call-airtable",
        arguments: "{}",
        namespace: "mcp__codex_apps__airtable",
      });
    });
  });
}

test("a forced choice on a withheld connector tool restores its definition", () => {
  withConnectorAllowList("none", () => {
    const toolChoice = { type: "function", name: "mcp__codex_apps__slack__slack_op_1" };
    const routed = chatProviderToolSurface(realTurnSurface(), "opencode-go", { toolChoice });
    const withHistory = flattenToolSearchHistory([], routed.tools, routed.namespaces, {
      toolChoice,
    });
    const names = withHistory.tools.map((tool) => tool.name);
    assert.ok(names.includes("mcp__codex_apps__slack__slack_op_1"));
    assert.equal(names.filter((name) => name?.startsWith(CONNECTOR_PREFIX)).length, 1);
  });
});

test("Grok OAuth preserves exclusive schema alternatives through eager and discovered tool surfaces", () => {
  const leaf = (mode) => ({ type: "object", properties: { mode: { const: mode }, id: { type: "string" } }, required: ["mode", "id"], additionalProperties: false });
  const schema = { oneOf: [leaf("view"), { oneOf: [leaf("update"), leaf("delete")] }] };
  for (const discovered of [false, true]) {
    const namespace = { type: "namespace", name: "mcp__fixture", tools: [{ type: "function", name: "operation", inputSchema: schema }] };
    const input = discovered ? [
      { type: "tool_search_call", call_id: "search", execution: "client", arguments: { query: "fixture" } },
      { type: "tool_search_output", call_id: "search", status: "completed", execution: "client", tools: [namespace] },
    ] : [];
    const tools = [clientToolSearch(), ...(!discovered ? [namespace] : [])];
    for (const provider of ["grok-oauth", "grok-api", "deepseek"]) {
      const surface = chatProviderToolSurface(tools, provider, { input, upstreamModel: "grok-4.7" });
      const routed = flattenToolSearchHistory(input, surface.tools, surface.namespaces);
      const tool = routed.tools.find((item) => item.name === "mcp__fixture__operation");
      assert.ok(tool);
      if (provider === "grok-oauth") {
        assert.deepEqual(tool.parameters.oneOf, [schema.oneOf[0], ...schema.oneOf[1].oneOf]);
        assert.equal(tool.inputSchema, schema);
      } else {
        assert.equal(tool.parameters.oneOf, undefined, "these routes still use a plain object root");
        assert.deepEqual(tool.parameters.properties.mode, {
          type: "string", enum: ["view", "update", "delete"],
        });
      }
    }
  }
});

test("Grok schema adapter survives deferred plain and namespace registrations referenced by history", () => {
  const leaf = (mode) => ({ type: "object", properties: { mode: { const: mode } }, required: ["mode"], additionalProperties: false });
  const schema = { oneOf: [leaf("a"), { oneOf: [leaf("b"), leaf("c")] }] };
  for (const namespaced of [false, true]) {
    const declaration = namespaced
      ? { type: "namespace", name: "fixture", defer_loading: true, tools: [{ type: "function", name: "operation", inputSchema: schema }] }
      : { type: "function", name: "operation", defer_loading: true, parameters: schema };
    const input = [{ type: "function_call", name: "operation", ...(namespaced ? { namespace: "fixture" } : {}), call_id: "old", arguments: '{"mode":"b"}' }];
    const surface = chatProviderToolSurface([clientToolSearch(), declaration], "grok-oauth", { input, upstreamModel: "grok-4.7" });
    assert.equal(surface.tools.some((tool) => tool.name?.endsWith("operation")), false);
    const restored = flattenToolSearchHistory(input, surface.tools, surface.namespaces);
    const tool = restored.tools.find((item) => item.name?.endsWith("operation"));
    assert.ok(tool);
    assert.deepEqual(tool.parameters.oneOf, [schema.oneOf[0], ...schema.oneOf[1].oneOf]);
  }
});

test("Grok normalizes malformed literals in eager, discovered and deferred union tools", () => {
  const schema = { $anchor: "preserve", oneOf: [{ type: "object", properties: {
    id: { type: "string", enum: [true] },
  }, required: ["id"] }] };
  for (const mode of ["eager", "discovered", "deferred"]) {
    const declaration = { type: "function", name: "fixture", parameters: schema,
      ...(mode === "deferred" ? { defer_loading: true } : {}) };
    const input = mode === "discovered" ? [
      { type: "tool_search_call", call_id: "search", execution: "client", arguments: { query: "fixture" } },
      { type: "tool_search_output", call_id: "search", status: "completed", execution: "client", tools: [declaration] },
    ] : mode === "deferred" ? [{ type: "function_call", name: "fixture", call_id: "old", arguments: '{"id":"x"}' }] : [];
    const surface = chatProviderToolSurface([clientToolSearch(), ...(mode === "discovered" ? [] : [declaration])],
      "grok-oauth", { input, upstreamModel: "grok-4.7" });
    const routed = flattenToolSearchHistory(input, surface.tools, surface.namespaces);
    const tool = routed.tools.find(item => item.name === "fixture");
    assert.equal(tool.parameters.$anchor, "preserve");
    assert.deepEqual(tool.parameters.oneOf[0].properties.id, { type: "string" }, mode);
  }
  assert.deepEqual(schema.oneOf[0].properties.id.enum, [true]);
});


test("current MCP app tools stay caller-owned without a native search control", () => {
  const tools = [{ type: "namespace", name: "mcp__codex_app", defer_loading: true, tools: [
    { type: "function", name: "list_projects", parameters: { type: "object", properties: {} } },
    { type: "function", name: "create_thread", parameters: {
      type: "object", properties: { prompt: { type: "string" } }, required: ["prompt"],
    } },
  ] }];
  for (const provider of ["grok-oauth", "groq", "deepseek"]) {
    const surface = chatProviderToolSurface(tools, provider);
    assert.deepEqual(surface.tools.map(tool => tool.name),
      ["mcp__codex_app__list_projects", "mcp__codex_app__create_thread"]);
    assert.deepEqual(surface.tools[1].parameters.required, ["prompt"]);
    const restored = rewriteNamespaceResponsePayload({ output: [{ type: "function_call",
      call_id: "call_app", name: "mcp__codex_app__create_thread", arguments: '{"prompt":"fixture"}',
    }] }, buildNamespaceLookups(surface.namespaces));
    assert.equal(restored.output[0].name, "create_thread");
    assert.equal(restored.output[0].namespace, "mcp__codex_app");
  }
});

test("every automation operation survives eager, discovered and deferred strict-provider surfaces", () => {
  const automation = CODEX_APP_TOOLS.flatMap((namespace) => namespace.tools || [])
    .find((tool) => tool.name === "automation_update");
  const original = structuredClone(automation.inputSchema);
  for (const mode of ["eager", "discovered", "deferred"]) {
    const declaration = { type: "namespace", name: "mcp__codex_app", tools: [
      { ...automation, ...(mode === "deferred" ? { defer_loading: true } : {}) },
    ] };
    const input = mode === "discovered" ? [
      { type: "tool_search_call", call_id: "search", execution: "client", arguments: { query: "automation" } },
      { type: "tool_search_output", call_id: "search", status: "completed", execution: "client", tools: [declaration] },
    ] : mode === "deferred" ? [
      { type: "function_call", namespace: "mcp__codex_app", name: "automation_update", call_id: "old", arguments: '{"mode":"delete","id":"fixture"}' },
    ] : [];
    for (const provider of ["kimi-oauth", "kimi-api", "kimi-api-cn", "opencode-go", "deepseek", "grok-api"]) {
      const surface = chatProviderToolSurface([clientToolSearch(), ...(mode === "discovered" ? [] : [declaration])],
        provider, { input, upstreamModel: "kimi-k2.7-code" });
      const options = moonshotSchemaRoute(provider, "kimi-k2.7-code")
        ? { inlineForeignRefs: true, declareTypes: true } : {};
      const initial = repairToolSchemaRoots(surface.tools, options);
      const searched = flattenToolSearchHistory(input, initial, surface.namespaces);
      const repaired = repairToolSchemaRoots(searched.tools, options);
      const tool = repaired.find((item) => item.name === "mcp__codex_app__automation_update");
      assert.ok(tool, `${provider}/${mode}`);
      const modeSchema = tool.parameters.properties.mode;
      assert.equal(modeSchema.type, "string", "Moonshot receives a typed finite domain, not a new untyped ref union");
      const domains = (modeSchema.anyOf || [modeSchema]).flatMap((branch) => grokLiteralDomain(branch, tool.parameters) || []);
      assert.deepEqual([...new Set(domains)].sort(), ["create", "delete", "suggested_create", "suggested_update", "update", "view"], `${provider}/${mode}`);
      assert.equal(tool.parameters.additionalProperties, false);
      assert.deepEqual(tool.inputSchema, original, "execution retains the complete original branch constraints");
    }
  }
  assert.deepEqual(automation.inputSchema, original);
});

test("client search restores a deferred connector with its current schema", () => {
  withConnectorAllowList(undefined, () => {
    const app = { type: "namespace", defer_loading: true, name: "mcp__codex_apps__github",
      tools: [{ type: "function", name: "lookup", inputSchema: { type: "object" } }] };
    const stale = {
      type: "namespace", name: app.name,
      tools: [{ ...app.tools[0], inputSchema: { type: "object", properties: { old: { type: "string" } } } }],
    };
    const input = [
      { type: "tool_search_call", call_id: "s", execution: "client", arguments: { query: "github" } },
      { type: "tool_search_output", call_id: "s", execution: "client", status: "completed", tools: [stale] },
    ];
    const surface = chatProviderToolSurface([clientToolSearch(), app], "opencode-go",
      { upstreamModel: "deepseek-v4.1-flash", input });
    assert.equal(toolSearchRelayAvailable(surface.namespaces), true);
    assert.equal(surface.tools.length, 1);
    const history = flattenToolSearchHistory(input, surface.tools, surface.namespaces);
    assert.equal(history.tools.length, 2);
    assert.deepEqual(history.tools.at(-1).parameters, { type: "object" });
    assert.match(history.input[1].output, /mcp__codex_apps__github__lookup/);
    const call = { type: "function_call", name: "mcp__codex_apps__github__lookup", call_id: "g", arguments: "{}" };
    const native = rewriteNamespaceResponsePayload({ output: [call] },
      buildNamespaceLookups(surface.namespaces)).output[0];
    assert.equal(native.namespace, app.name);
    assert.equal(native.name, "lookup");
    const result = { type: "function_call_output", call_id: "g", output: "ok" };
    assert.deepEqual(flattenNamespacedHistory([native, result], surface.namespaces), [call, result]);
  });
});
