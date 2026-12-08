import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  clearApiProviders,
  getApiProvider,
} from "@earendil-works/pi-ai";
import type {
  Api,
  AssistantMessageEvent,
  Context,
  Message,
  Model,
} from "@earendil-works/pi-ai";
import opencodePiExtension, {
  agentDefinition,
  cleanupPiSessionState,
  conversationMessages,
  deleteOpenCodeSession,
  discoverModels,
  imageContentsForModel,
  isActiveModel,
  isFreeModel,
  isToolCallMarkerResponse,
  normalizeContent,
  parseApiModels,
  parseModelCost,
  parseModelList,
  parseToolCallResponse,
  parseToolCalls,
  parseVerboseModels,
  reasoningCliArgs,
  resolveOpencodeBinary,
  resolveOpencodeCommand,
  resolveTurnSystemPrompt,
  resolveTurnTimeoutMs,
  resolveTurnTools,
  streamOpenCode,
  showOpenCodePanelList,
  trackedPiSessionCount,
  whenStartupChecked,
} from "./index.js";

// These tests drive the `opencode run` transport; stream.test.ts covers the
// streaming `opencode serve` transport.
process.env.OPENCODE_PI_STREAM = "0";
// Keep the model cache out of the real Pi agent directory.
process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "opencode-pi-agent-"));

function fakeModel(): Model<Api> {
  return {
    id: "opencode/fake-free",
    name: "Fake",
    api: "opencode-cli-runner",
    provider: "opencode-cli",
    baseUrl: "",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 16_384,
  };
}

function fakeContext(toolNames: string[] = []): Context {
  return {
    messages: [],
    tools: toolNames.map((name) => ({
      name,
      description: `${name} tool`,
      parameters: {},
    })) as Context["tools"],
  };
}

function fakeEventScript(events: unknown[]): string {
  return `for (const event of ${JSON.stringify(events)}) process.stdout.write(JSON.stringify(event) + "\\n");`;
}

async function collectStreamEvents(
  script: string,
  context: Context,
): Promise<AssistantMessageEvent[]> {
  return withFakeOpenCode(script, async () => {
    const events: AssistantMessageEvent[] = [];
    for await (const event of streamOpenCode(fakeModel(), context)) {
      events.push(event);
    }
    return events;
  });
}

// A fake AbortSignal that reports not-aborted on its first read (mirroring the
// pre-spawn check at the top of streamOpenCode) and aborted on every read
// after that, so it deterministically simulates an abort landing in the
// async gap right after the first check without racing real timers.
function abortAfterFirstCheck(): AbortSignal {
  let calls = 0;
  return {
    get aborted() {
      calls += 1;
      return calls > 1;
    },
    addEventListener() {},
    removeEventListener() {},
  } as unknown as AbortSignal;
}

// Same idea as abortAfterFirstCheck, but reports not-aborted for the first
// two reads (the pre-spawn check and the recheck after createTempAgentDir)
// and aborted from the third read onward, so it deterministically lands the
// abort in the async gap right after writeImageFiles instead.
function abortAfterSecondCheck(): AbortSignal {
  let calls = 0;
  return {
    get aborted() {
      calls += 1;
      return calls > 2;
    },
    addEventListener() {},
    removeEventListener() {},
  } as unknown as AbortSignal;
}

// process.env values are coerced to strings, so `process.env.X = undefined`
// sets it to the literal string "undefined" instead of clearing it. Restore
// via delete when the original value was unset.
function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

async function withFakeOpenCode<T>(
  script: string,
  run: () => Promise<T>,
  version = "opencode v1.0.0",
): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "opencode-pi-fake-bin-"));
  const binPath = join(dir, "opencode-fake.js");
  writeFileSync(binPath, `#!/usr/bin/env node\nif (process.argv[2] === "--version") { process.stdout.write(${JSON.stringify(version)}); process.exit(0); }\n${script}`, "utf8");
  chmodSync(binPath, 0o755);

  const previousBin = process.env.OPENCODE_PI_BIN;
  process.env.OPENCODE_PI_BIN = binPath;
  try {
    return await run();
  } finally {
    restoreEnv("OPENCODE_PI_BIN", previousBin);
    rmSync(dir, { recursive: true, force: true });
  }
}

function imageContext(mimeType: string, data: string): Context {
  return {
    messages: [
      {
        role: "user",
        content: [{ type: "image", mimeType, data }],
        timestamp: 1,
      },
    ],
  };
}

async function invalidImageResult(
  mimeType: string,
  data: string,
): Promise<{ message: Awaited<ReturnType<ReturnType<typeof streamOpenCode>["result"]>>; spawned: boolean }> {
  const sentinelDir = mkdtempSync(join(tmpdir(), "opencode-pi-sentinel-"));
  const sentinelPath = join(sentinelDir, "ran.marker");
  try {
    const message = await withFakeOpenCode(
      `const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(sentinelPath)}, "ran");
process.stdout.write(JSON.stringify({ type: "text", part: { text: "ok" } }) + "\\n");
`,
      () =>
        streamOpenCode(
          { ...fakeModel(), input: ["text", "image"] },
          imageContext(mimeType, data),
        ).result(),
    );
    return { message, spawned: existsSync(sentinelPath) };
  } finally {
    rmSync(sentinelDir, { recursive: true, force: true });
  }
}

test("parseVerboseModels normalizes capabilities, limits, and variants", () => {
  const output = `opencode/vision-reasoner-free
{
  "id": "vision-reasoner-free",
  "name": "Vision Reasoner",
  "cost": { "input": 99, "output": 99 },
  "limit": { "context": 200000, "output": 32000 },
  "capabilities": {
    "reasoning": true,
    "input": { "text": true, "image": true }
  },
  "variants": {
    "none": { "reasoningEffort": "none" },
    "low": { "reasoningEffort": "low" },
    "high": { "reasoningEffort": "high" },
    "max": { "reasoningEffort": "max" }
  }
}
opencode/text-free
{
  "id": "text-free",
  "name": "Text {Free}",
  "limit": { "context": 64000, "output": 4096 },
  "capabilities": {
    "reasoning": false,
    "input": { "text": true, "image": false }
  },
  "variants": {}
}
`;

  assert.deepEqual(parseVerboseModels(output), [
    {
      id: "opencode/vision-reasoner-free",
      name: "Vision Reasoner",
      reasoning: true,
      image: true,
      contextWindow: 200000,
      maxTokens: 32000,
      cost: { input: 99, output: 99, cacheRead: 0, cacheWrite: 0 },
      costFromMetadata: true,
      thinkingLevelMap: {
        off: "none",
        minimal: null,
        low: "low",
        medium: null,
        high: "high",
        xhigh: "max",
      },
    },
    {
      id: "opencode/text-free",
      name: "Text {Free}",
      reasoning: false,
      image: false,
      contextWindow: 64000,
      maxTokens: 4096,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    },
  ]);
});

test("parseVerboseModels maps an OpenCode off variant to Pi off", () => {
  const output = `opencode/reasoner-free
{
  "capabilities": { "reasoning": true },
  "variants": { "off": {}, "medium": {} }
}
`;

  assert.deepEqual(parseVerboseModels(output)[0]?.thinkingLevelMap, {
    off: "off",
    minimal: null,
    low: null,
    medium: "medium",
    high: null,
    xhigh: null,
  });
});

test("reasoningCliArgs respects off, selected levels, and provider defaults", () => {
  const map = { off: "none", low: "low" } as const;

  assert.deepEqual(reasoningCliArgs("off", map), []);
  assert.deepEqual(reasoningCliArgs("low", map), [
    "--thinking",
    "--variant",
    "low",
  ]);
  assert.deepEqual(reasoningCliArgs(undefined, map), []);
  assert.deepEqual(reasoningCliArgs("high", map), ["--thinking"]);
});

test("imageContentsForModel omits historical images for text-only models", () => {
  const historicalImage = {
    type: "image" as const,
    mimeType: "image/png",
    data: "AAAA",
  };
  const messages: Message[] = [
    {
      role: "user",
      content: [historicalImage],
      timestamp: 1,
    },
    {
      role: "user",
      content: "Continue without re-sending the old image",
      timestamp: 2,
    },
  ];

  assert.deepEqual(imageContentsForModel(messages, false), []);
  assert.deepEqual(imageContentsForModel(messages, true), [historicalImage]);
});

test("parseVerboseModels skips malformed metadata and uses safe defaults", () => {
  const output = `opencode/broken-free
{not json}
opencode/custom-free
{
  "capabilities": { "reasoning": true, "input": {} },
  "variants": {}
}
`;

  assert.deepEqual(parseVerboseModels(output), [
    {
      id: "opencode/custom-free",
      name: "OpenCode custom-free",
      reasoning: true,
      image: false,
      contextWindow: 128000,
      maxTokens: 16384,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      thinkingLevelMap: {
        minimal: null,
        low: null,
        medium: null,
        high: null,
        xhigh: null,
      },
    },
  ]);
});

test("parseToolCalls accepts complete marker-only responses", () => {
  const response = `
<pi_tool_call>{"name":"read","arguments":{"path":"README.md"}}</pi_tool_call>
<pi_tool_call>{"name":"bash","arguments":{"command":"pwd"}}</pi_tool_call>
`;

  assert.deepEqual(parseToolCalls(response, new Set(["read", "bash"])), [
    { name: "read", arguments: { path: "README.md" } },
    { name: "bash", arguments: { command: "pwd" } },
  ]);
});

test("parseToolCallResponse keeps valid calls and strips malformed sibling markers", () => {
  const response =
    '<pi_tool_call>{"name":"read","arguments":{"path":"README.md"}}</pi_tool_call>' +
    "<pi_tool_call>{not json}</pi_tool_call>";

  assert.deepEqual(parseToolCallResponse(response, new Set(["read"])), {
    ok: true,
    calls: [{ name: "read", arguments: { path: "README.md" } }],
    cleanedText:
      '<pi_tool_call>{"name":"read","arguments":{"path":"README.md"}}</pi_tool_call>',
  });
});

test("parseToolCallResponse rejects when every marker payload is invalid", () => {
  const response = `<pi_tool_call>{not json}</pi_tool_call>`;

  assert.deepEqual(parseToolCallResponse(response, new Set(["read"])), {
    ok: false,
    rejection: { reason: "invalid_payload" },
  });
});

test("parseToolCallResponse rejects all calls when any candidate has invalid arguments", () => {
  const response = `<pi_tool_call>[
    {"name":"read","arguments":{"path":"README.md"}},
    {"name":"read","arguments":[]}
  ]</pi_tool_call>`;

  assert.deepEqual(parseToolCallResponse(response, new Set(["read"])), {
    ok: false,
    rejection: { reason: "invalid_payload" },
  });
});

test("parseToolCalls supports nested function calls and JSON-string arguments", () => {
  const response = `<pi_tool_call>{"tool_calls":[{"type":"function","function":{"name":"read","arguments":"{\\"path\\":\\"src/index.ts\\"}"}}]}</pi_tool_call>`;

  assert.deepEqual(parseToolCalls(response, new Set(["read"])), [
    { name: "read", arguments: { path: "src/index.ts" } },
  ]);
});

test("parseToolCalls repairs unescaped quotes emitted inside argument strings", () => {
  const response = `<pi_tool_call>{"name":"bash","arguments":{"command":"git status && echo "---" && printf "%s" done"}}</pi_tool_call>`;

  assert.deepEqual(parseToolCalls(response, new Set(["bash"])), [
    {
      name: "bash",
      arguments: {
        command: 'git status && echo "---" && printf "%s" done',
      },
    },
  ]);
});

test("parseToolCallResponse distinguishes plain text from malformed marker attempts", () => {
  // Plain text without markers returns empty calls (ok=true)
  assert.deepEqual(
    parseToolCallResponse('{"name":"bash","arguments":{"command":"pwd"}}'),
    { ok: true, calls: [] },
  );
  // Lenient parser: prose before/after valid markers is extracted
  assert.deepEqual(
    parseToolCallResponse(
      'Example: <pi_tool_call>{"name":"bash","arguments":{"command":"pwd"}}</pi_tool_call>',
    ),
    { ok: true, calls: [{ name: "bash", arguments: { command: "pwd" } }] },
  );
  // Some models JSON-encode their entire text response.
  assert.deepEqual(
    parseToolCallResponse(
      '"<pi_tool_call>{\\"name\\":\\"bash\\",\\"arguments\\":{}}</pi_tool_call>"',
    ),
    { ok: true, calls: [{ name: "bash", arguments: {} }] },
  );
});

test("parseToolCallResponse accepts bounded closing-tag variants", () => {
  const closers = [
    "</ pi_tool_call>",
    "</pi-tool-call>",
    "</pi_tool_calls>",
    "</pi_tool_call >",
    "</PI_TOOL_CALL>",
  ];

  for (const closer of closers) {
    assert.deepEqual(
      parseToolCallResponse(
        `<pi_tool_call>{"name":"bash","arguments":{}}${closer}`,
        new Set(["bash"]),
      ),
      { ok: true, calls: [{ name: "bash", arguments: {} }] },
    );
  }
});

test("parseToolCallResponse recovers a complete JSON payload without a closing tag", () => {
  assert.deepEqual(
    parseToolCallResponse(
      '<pi_tool_call>{"name":"bash","arguments":{"command":"pwd"}}',
      new Set(["bash"]),
    ),
    {
      ok: true,
      calls: [{ name: "bash", arguments: { command: "pwd" } }],
    },
  );
});

test("parseToolCallResponse runs a complete payload whose closing tag is missing or garbled", () => {
  // Seen on OpenCode v2.1.1 free models: no closer plus an invented result,
  // a mangled closer, or a stray opening tag. The text after the payload is
  // dropped, never shown.
  const responses = [
    '<pi_tool_call>{"name":"bash","arguments":{"command":"pwd"}} trailing prose',
    '<pi_tool_call>{"name":"bash","arguments":{"command":"pwd"}}\\n\\nThe command printed /tmp.',
    '<pi_tool_call>{"name":"bash","arguments":{"command":"pwd"}}\n</rfl:parameter>pi_tool_call>',
    '<pi_tool_call>{"name":"bash","arguments":{"command":"pwd"}}</tool_call>',
    '<pi_tool_call>{"name":"bash","arguments":{"command":"pwd"}}<pi_tool_call>',
    '<pi_tool_call>{"name":"bash","arguments":{"command":"pwd"}}\\n</pi_tool_call>',
  ];

  for (const response of responses) {
    const result = parseToolCallResponse(response, new Set(["bash"]));
    assert.equal(result.ok, true, response);
    if (!result.ok) continue;
    assert.deepEqual(result.calls, [{ name: "bash", arguments: { command: "pwd" } }], response);
  }
});

test("streamOpenCode runs an unclosed marker and never shows the invented result", async () => {
  const message = await withFakeOpenCode(
    fakeEventScript([
      {
        type: "text",
        part: {
          text: '<pi_tool_call>{"name":"bash","arguments":{"command":"pwd"}}\\n\\nThe command printed /tmp.',
        },
      },
    ]),
    () => streamOpenCode(fakeModel(), fakeContext(["bash"])).result(),
  );

  assert.equal(message.stopReason, "toolUse");
  assert.deepEqual(
    message.content.map((block) => block.type),
    ["toolCall"],
  );
});

test("parseToolCallResponse degrades unrecoverable markers to stripped plain text", () => {
  const responses = [
    '<pi_tool_call>{"name":"bash","arguments":{"command":"pwd"}',
    '<pi_tool_call>{"name":"bash","arguments":{"command":"pwd"} trailing prose',
  ];

  for (const response of responses) {
    // No hard failure: the marker text is stripped and the turn continues
    // as a plain-text response instead of erroring the whole stream (#39).
    assert.deepEqual(parseToolCallResponse(response, new Set(["bash"])), {
      ok: true,
      calls: [],
      cleanedText: "",
    });
  }
});

test("parseToolCallResponse keeps valid calls when a truncated marker precedes them", () => {
  const response =
    'Let me check. <pi_tool_call>{"name":"bash","argum' +
    '<pi_tool_call>{"name":"read","arguments":{"path":"README.md"}}</pi_tool_call>';

  assert.deepEqual(parseToolCallResponse(response, new Set(["read", "bash"])), {
    ok: true,
    calls: [{ name: "read", arguments: { path: "README.md" } }],
    cleanedText:
      'Let me check. <pi_tool_call>{"name":"read","arguments":{"path":"README.md"}}</pi_tool_call>',
  });
});

test("parseToolCallResponse rejects tool names absent from the current context", () => {
  const response = `<pi_tool_call>{"name":"bash","arguments":{"command":"pwd"}}</pi_tool_call>`;
  assert.deepEqual(parseToolCallResponse(response, new Set(["read"])), {
    ok: false,
    rejection: { reason: "unavailable_tool", toolName: "bash" },
  });
});

test("parseToolCalls ignores marker-like text embedded inside JSON string arguments", () => {
  const response = `<pi_tool_call>{"name":"bash","arguments":{"command":"echo '</pi_tool_call>'"}}</pi_tool_call>`;

  assert.deepEqual(parseToolCalls(response, new Set(["bash"])), [
    { name: "bash", arguments: { command: "echo '</pi_tool_call>'" } },
  ]);
});

test("isToolCallMarkerResponse detects a marker followed by trailing prose", () => {
  const response = `<pi_tool_call>{"name":"bash","arguments":{"command":"pwd"}}</pi_tool_call> thanks!`;
  assert.equal(isToolCallMarkerResponse(response), true);
});

test("isToolCallMarkerResponse detects leading prose followed by a marker", () => {
  const response = `Sure, one moment: <pi_tool_call>{"name":"bash","arguments":{"command":"pwd"}}</pi_tool_call>`;
  assert.equal(isToolCallMarkerResponse(response), true);
});

test("isToolCallMarkerResponse is false for plain text with no marker syntax", () => {
  assert.equal(isToolCallMarkerResponse("Sure, here is the answer."), false);
});

test("isToolCallMarkerResponse is false for a lone closing marker with no opening marker", () => {
  const response =
    "The bridge closes tool calls with a literal `</pi_tool_call>` tag.";
  assert.equal(isToolCallMarkerResponse(response), false);
});

test("streamOpenCode emits Pi tool-call events and a toolUse result", async () => {
  const marker =
    '<pi_tool_call>{"name":"read","arguments":{"path":"README.md"}}</pi_tool_call>';
  const events = await collectStreamEvents(
    fakeEventScript([{ type: "text", part: { text: marker } }]),
    fakeContext(["read"]),
  );

  assert.deepEqual(
    events.map((event) => event.type),
    ["start", "toolcall_start", "toolcall_delta", "toolcall_end", "done"],
  );
  const started = events.find((event) => event.type === "toolcall_start");
  const startedCall = started?.partial.content[started.contentIndex];
  assert.equal(startedCall?.type, "toolCall");

  const delta = events.find((event) => event.type === "toolcall_delta");
  assert.equal(delta?.contentIndex, started?.contentIndex);
  assert.match(delta?.delta ?? "", /"path": "README\.md"/);

  const completed = events.find((event) => event.type === "toolcall_end");
  assert.equal(completed?.contentIndex, started?.contentIndex);
  assert.equal(completed?.toolCall.name, "read");
  assert.deepEqual(completed?.toolCall.arguments, { path: "README.md" });
  assert.match(completed?.toolCall.id ?? "", /^opencode_pi_/);
  if (startedCall?.type === "toolCall") {
    assert.equal(startedCall.id, completed?.toolCall.id);
    assert.equal(startedCall.name, completed?.toolCall.name);
  }

  const done = events.at(-1);
  assert.equal(done?.type, "done");
  if (done?.type !== "done") return;
  assert.equal(done.reason, "toolUse");
  assert.equal(done.message.stopReason, "toolUse");
  assert.deepEqual(done.message.content, [completed?.toolCall]);
});

test("streamOpenCode accepts repaired tool JSON alongside thinking output", async () => {
  const marker = `<pi_tool_call>{"name":"bash","arguments":{"command":"git status && echo "---" && git log -1"}}</pi_tool_call>`;
  const events = await collectStreamEvents(
    fakeEventScript([
      { type: "reasoning", part: { text: "I should inspect the repository." } },
      { type: "text", part: { text: marker } },
    ]),
    fakeContext(["bash"]),
  );

  assert.deepEqual(
    events.map((event) => event.type),
    [
      "start",
      "thinking_start",
      "thinking_delta",
      "thinking_end",
      "toolcall_start",
      "toolcall_delta",
      "toolcall_end",
      "done",
    ],
  );
  const completed = events.find((event) => event.type === "toolcall_end");
  assert.deepEqual(completed?.toolCall.arguments, {
    command: 'git status && echo "---" && git log -1',
  });
});

test("streamOpenCode diagnoses invalid markers before emitting any tool call", async () => {
  // With the lenient parser, prose around valid markers is extracted.
  // Only truly invalid payloads (bad JSON, missing fields) produce errors.
  const cases = [
    {
      // Valid JSON but missing "arguments" field
      text: '<pi_tool_call>{"name":"read"}</pi_tool_call>',
      diagnostic:
        'OpenCode returned an invalid Pi tool-call payload. Each marker must contain valid JSON with a non-empty string "name" and object "arguments".',
    },
    {
      // Valid JSON but "arguments" is not an object
      text: '<pi_tool_call>{"name":"read","arguments":"not-an-object"}</pi_tool_call>',
      diagnostic:
        'OpenCode returned an invalid Pi tool-call payload. Each marker must contain valid JSON with a non-empty string "name" and object "arguments".',
    },
  ];

  for (const { text, diagnostic } of cases) {
    const events = await collectStreamEvents(
      fakeEventScript([{ type: "text", part: { text } }]),
      fakeContext(["read"]),
    );

    assert.deepEqual(
      events.map((event) => event.type),
      ["start", "error"],
    );
    const error = events.at(-1);
    assert.equal(error?.type, "error");
    if (error?.type !== "error") continue;
    assert.equal(error.error.errorMessage, diagnostic);
  }
});

test("streamOpenCode keeps valid tool calls alongside a truncated marker", async () => {
  const text =
    '<pi_tool_call>{"name":"bash","argum' +
    '<pi_tool_call>{"name":"read","arguments":{"path":"README.md"}}</pi_tool_call>';
  const events = await collectStreamEvents(
    fakeEventScript([{ type: "text", part: { text } }]),
    fakeContext(["read", "bash"]),
  );

  assert.deepEqual(
    events.map((event) => event.type),
    ["start", "toolcall_start", "toolcall_delta", "toolcall_end", "done"],
  );
  const done = events.at(-1);
  assert.equal(done?.type, "done");
  if (done?.type !== "done") return;
  assert.equal(done.reason, "toolUse");
  const toolCallPart = done.message.content[0];
  assert.equal(toolCallPart.type, "toolCall");
  if (toolCallPart.type !== "toolCall") return;
  assert.equal(toolCallPart.name, "read");
  assert.deepEqual(toolCallPart.arguments, { path: "README.md" });
});

test("streamOpenCode shows remaining prose when all markers are unrecoverable", async () => {
  const events = await collectStreamEvents(
    fakeEventScript([
      { type: "text", part: { text: 'Sorry, I cannot help with that. <pi_tool_call>{"name":' } },
    ]),
    fakeContext(["read"]),
  );

  assert.equal(events.at(-1)?.type, "done");
  const done = events.at(-1);
  if (done?.type !== "done") return;
  assert.notEqual(done.reason, "error");
  const textContent = done.message.content.find(
    (part) => part.type === "text",
  );
  assert.ok(textContent, "should emit remaining prose as text");
  if (textContent?.type !== "text") return;
  assert.ok(!textContent.text.includes("<pi_tool_call>"));
  assert.match(textContent.text, /Sorry, I cannot help/);
});

test("streamOpenCode diagnoses tools unavailable in the current Pi turn", async () => {
  const marker =
    '<pi_tool_call>{"name":"bash","arguments":{"command":"pwd"}}</pi_tool_call>';
  const events = await collectStreamEvents(
    fakeEventScript([{ type: "text", part: { text: marker } }]),
    fakeContext(["read"]),
  );

  assert.deepEqual(
    events.map((event) => event.type),
    ["start", "error"],
  );
  const error = events.at(-1);
  assert.equal(error?.type, "error");
  if (error?.type !== "error") return;
  assert.equal(
    error.error.errorMessage,
    'OpenCode requested unavailable Pi tool "bash". Use only tools available in the current Pi turn: "read".',
  );
});

test("streamOpenCode diagnoses XML-style tool-use as disabled native tool", async () => {
  const xmlResponse = `<tool_call>bash<arg_key>command</arg_key><arg_value>pwd</arg_value>`;
  const events = await collectStreamEvents(
    fakeEventScript([{ type: "text", part: { text: xmlResponse } }]),
    fakeContext(["read"]),
  );
  assert.deepEqual(events.map((e) => e.type), ["start", "error"]);
  const error = events.at(-1);
  assert.equal(error?.type, "error");
  if (error?.type !== "error") return;
  assert.ok(
    error.error?.errorMessage?.includes("disabled native tool"),
    "should diagnose XML-style tool-use as disabled native tool",
  );
  assert.ok(
    error.error?.errorMessage?.includes("<pi_tool_call>"),
    "should mention <pi_tool_call> markers in the diagnostic",
  );
});

test("streamOpenCode rejects native OpenCode tool use with marker remediation", async () => {
  const message = await withFakeOpenCode(
    fakeEventScript([{ type: "tool_use", part: { tool: "bash" } }]),
    () => streamOpenCode(fakeModel(), fakeContext(["read"])).result(),
  );

  assert.equal(message.stopReason, "error");
  assert.equal(
    message.errorMessage,
    'OpenCode attempted to use its disabled native tool ("bash"). Retry the request; Pi tools must be requested with <pi_tool_call>{"name":"...","arguments":{}}</pi_tool_call> markers.',
  );
});

test("streamOpenCode continues when OpenCode refused its own tool before it ran", async () => {
  const message = await withFakeOpenCode(
    fakeEventScript([
      {
        type: "tool_use",
        part: {
          tool: "read",
          state: {
            status: "error",
            error:
              "This non-interactive run cannot ask the user for permission, so the request was rejected.",
            metadata: { providerCall: { executed: false } },
          },
        },
      },
      { type: "text", part: { text: "used the Pi read tool instead" } },
    ]),
    () => streamOpenCode(fakeModel(), fakeContext(["read"])).result(),
  );

  assert.equal(message.stopReason, "stop");
  assert.equal(message.errorMessage, undefined);
  assert.equal(
    message.content.some((block) => block.type === "text"),
    true,
  );
});

test("streamOpenCode continues after OpenCode v2.1.1 refusals", async () => {
  const refusals: unknown[] = [
    "Permission denied: external_directory",
    { type: "permission.rejected", message: "Permission denied: external_directory" },
    'No tool named "bash" is currently available. Use one of the available tools instead.',
  ];
  for (const error of refusals) {
    const message = await withFakeOpenCode(
      fakeEventScript([
        { type: "tool_use", part: { tool: "read", state: { status: "error", error } } },
        { type: "text", part: { text: "used the Pi read tool instead" } },
      ]),
      () => streamOpenCode(fakeModel(), fakeContext(["read"])).result(),
    );
    assert.equal(message.stopReason, "stop", JSON.stringify(error));
    assert.equal(message.errorMessage, undefined, JSON.stringify(error));
  }
});

test("streamOpenCode fails when OpenCode completed a locally executed native tool", async () => {
  // A correction retry (--session) would answer with plain text and turn the
  // outcome into a success, so the error proves the turn failed fast instead
  // of burning the rescue budget on an already-executed tool.
  const script = `const events = process.argv.includes("--session")
    ? [{ type: "text", sessionID: "sess-1", part: { text: "rescued" } }]
    : [
      {
        type: "tool_use",
        sessionID: "sess-1",
        part: {
          tool: "read",
          state: {
            status: "completed",
            output: "file contents",
            metadata: { providerCall: { executed: false } },
          },
        },
      },
      { type: "text", sessionID: "sess-1", part: { text: "read it natively" } },
    ];
    for (const event of events) process.stdout.write(JSON.stringify(event) + "\\n");`;
  const message = await withFakeOpenCode(
    script,
    () => streamOpenCode(fakeModel(), fakeContext(["read"])).result(),
  );

  assert.equal(message.stopReason, "error");
  assert.ok(
    message.errorMessage?.includes('disabled native tool ("read")'),
    "a completed tool executed even when providerCall.executed is false",
  );
});

test("streamOpenCode fails when a native tool ran and errored with EACCES permission denied", async () => {
  // Same fail-fast proof: a rescue retry would succeed, so the error means
  // no correction was attempted for a tool that already ran on the host.
  const script = `const events = process.argv.includes("--session")
    ? [{ type: "text", sessionID: "sess-1", part: { text: "rescued" } }]
    : [
      {
        type: "tool_use",
        sessionID: "sess-1",
        part: {
          tool: "edit",
          state: {
            status: "error",
            error: "EACCES: permission denied, open '/etc/hosts'",
            metadata: { providerCall: { executed: false } },
          },
        },
      },
      { type: "text", sessionID: "sess-1", part: { text: "tried to edit natively" } },
    ];
    for (const event of events) process.stdout.write(JSON.stringify(event) + "\\n");`;
  const message = await withFakeOpenCode(
    script,
    () => streamOpenCode(fakeModel(), fakeContext(["read"])).result(),
  );

  assert.equal(message.stopReason, "error");
  assert.ok(
    message.errorMessage?.includes('disabled native tool ("edit")'),
    "a filesystem permission error is not an OpenCode permission rejection",
  );
});

test("streamOpenCode rescues a native tool call with an in-session correction", async () => {
  const script = `const events = process.argv.includes("--session")
    ? ${JSON.stringify([{ type: "text", sessionID: "sess-1", part: { text: '<pi_tool_call>{"name":"read","arguments":{"path":"README.md"}}</pi_tool_call>' } }])}
    : ${JSON.stringify([{ type: "tool_use", sessionID: "sess-1", part: { tool: "bash" } }])};
    for (const event of events) process.stdout.write(JSON.stringify(event) + "\\n");`;
  const message = await withFakeOpenCode(script, () =>
    streamOpenCode(fakeModel(), fakeContext(["read"])).result(),
  );

  assert.equal(message.stopReason, "toolUse");
  const call = message.content.find((part) => part.type === "toolCall");
  assert.equal(call?.type, "toolCall");
  if (call?.type === "toolCall") {
    assert.equal(call.name, "read");
    assert.deepEqual(call.arguments, { path: "README.md" });
  }
});

test("streamOpenCode still fails after the native-tool correction budget is spent", async () => {
  const message = await withFakeOpenCode(
    fakeEventScript([
      { type: "tool_use", sessionID: "sess-1", part: { tool: "bash" } },
    ]),
    () => streamOpenCode(fakeModel(), fakeContext(["read"])).result(),
  );

  assert.equal(message.stopReason, "error");
  assert.equal(
    message.errorMessage,
    'OpenCode attempted to use its disabled native tool ("bash"). Retry the request; Pi tools must be requested with <pi_tool_call>{"name":"...","arguments":{}}</pi_tool_call> markers.',
  );
});

test("streamOpenCode fails fast on native tool use when correction is disabled", async () => {
  const previous = process.env.OPENCODE_PI_TOOL_RESCUES;
  process.env.OPENCODE_PI_TOOL_RESCUES = "0";
  try {
    const message = await withFakeOpenCode(
      fakeEventScript([
        { type: "tool_use", sessionID: "sess-1", part: { tool: "read" } },
      ]),
      () => streamOpenCode(fakeModel(), fakeContext(["read"])).result(),
    );
    assert.equal(message.stopReason, "error");
    assert.ok(
      message.errorMessage?.includes('disabled native tool ("read")'),
      "OPENCODE_PI_TOOL_RESCUES=0 restores fail-fast behaviour",
    );
  } finally {
    restoreEnv("OPENCODE_PI_TOOL_RESCUES", previous);
  }
});

test("streamOpenCode rescue retry drops --file image arguments from the correction", async () => {
  const captureDir = mkdtempSync(join(tmpdir(), "opencode-pi-capture-"));
  const capturePath = join(captureDir, "invocations.jsonl");
  const script = `const fs = require("node:fs");
if (process.argv[2] === "session") process.exit(0);
fs.appendFileSync(${JSON.stringify(capturePath)}, JSON.stringify(process.argv.slice(2)) + "\\n");
const events = process.argv.includes("--session")
  ? ${JSON.stringify([{ type: "text", sessionID: "sess-1", part: { text: '<pi_tool_call>{"name":"read","arguments":{"path":"README.md"}}</pi_tool_call>' } }])}
  : ${JSON.stringify([{ type: "tool_use", sessionID: "sess-1", part: { tool: "bash" } }])};
for (const event of events) process.stdout.write(JSON.stringify(event) + "\\n");`;
  const model: Model<Api> = { ...fakeModel(), input: ["text", "image"] };
  const context: Context = {
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "inspect image" },
          { type: "image", mimeType: "image/png", data: Buffer.from("png").toString("base64") },
        ],
        timestamp: 1,
      },
    ],
    tools: [
      { name: "read", description: "read tool", parameters: {} },
    ],
  } as unknown as Context;

  try {
    const message = await withFakeOpenCode(script, () =>
      streamOpenCode(model, context).result(),
    );

    assert.equal(message.stopReason, "toolUse");
    const invocations = readFileSync(capturePath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[]);
    assert.equal(invocations.length, 2);
    assert.ok(invocations[0]!.includes("--file"), "initial turn carries the image");
    assert.ok(invocations[1]!.includes("--session"), "correction continues the session");
    assert.ok(
      !invocations[1]!.includes("--file"),
      "correction retry must not re-attach image files",
    );
  } finally {
    rmSync(captureDir, { recursive: true, force: true });
  }
});

test("streamOpenCode treats an empty OPENCODE_PI_TOOL_RESCUES as the default budget", async () => {
  const previous = process.env.OPENCODE_PI_TOOL_RESCUES;
  process.env.OPENCODE_PI_TOOL_RESCUES = "";
  try {
    const script = `const events = process.argv.includes("--session")
      ? ${JSON.stringify([{ type: "text", sessionID: "sess-1", part: { text: "corrected prose answer" } }])}
      : ${JSON.stringify([{ type: "tool_use", sessionID: "sess-1", part: { tool: "bash" } }])};
    for (const event of events) process.stdout.write(JSON.stringify(event) + "\\n");`;
    const message = await withFakeOpenCode(script, () =>
      streamOpenCode(fakeModel(), fakeContext(["read"])).result(),
    );

    assert.equal(
      message.stopReason,
      "stop",
      "an empty OPENCODE_PI_TOOL_RESCUES must not disable in-session rescues",
    );
  } finally {
    restoreEnv("OPENCODE_PI_TOOL_RESCUES", previous);
  }
});

test("streamOpenCode diagnoses empty provider output with detailed context", async () => {  const message = await withFakeOpenCode("", () =>
    streamOpenCode(fakeModel(), fakeContext()).result(),
  );

  assert.equal(message.stopReason, "error");
  assert.ok(
    message.errorMessage?.includes("empty assistant response"),
    "should mention empty assistant response",
  );
  assert.ok(
    message.errorMessage?.includes("no text events received"),
    "should include raw text context",
  );
  assert.ok(
    message.errorMessage?.includes("Retry the request or select another OpenCode model"),
    "should suggest retry",
  );
});

test("streamOpenCode diagnoses empty output with whitespace-only text events", async () => {
  const message = await collectStreamEvents(
    fakeEventScript([
      { type: "text", part: { text: "   \n\n   " } },
    ]),
    fakeContext(["read"]),
  );

  const error = message.find((e) => e.type === "error");
  assert.ok(error, "should emit an error event");
  assert.equal(error?.type, "error");
  if (error?.type !== "error") return;

  assert.ok(
    error.error?.errorMessage?.includes("empty assistant response"),
    "should diagnose whitespace-only text as empty response",
  );
  assert.ok(
    error.error?.errorMessage?.includes("raw text length="),
    "should include raw text length in diagnostic",
  );
});

test("streamOpenCode never spawns opencode when the signal aborts before the child is launched", async () => {
  const sentinelDir = mkdtempSync(join(tmpdir(), "opencode-pi-sentinel-"));
  const sentinelPath = join(sentinelDir, "ran.marker");

  try {
    const message = await withFakeOpenCode(
      `require("node:fs").writeFileSync(${JSON.stringify(sentinelPath)}, "ran");`,
      () =>
        streamOpenCode(fakeModel(), fakeContext(), {
          signal: abortAfterFirstCheck(),
        }).result(),
    );

    assert.equal(message.stopReason, "aborted");
    assert.equal(existsSync(sentinelPath), false);
  } finally {
    rmSync(sentinelDir, { recursive: true, force: true });
  }
});

test("streamOpenCode spawns opencode and returns its output when not aborted", async () => {
  const sentinelDir = mkdtempSync(join(tmpdir(), "opencode-pi-sentinel-"));
  const sentinelPath = join(sentinelDir, "ran.marker");

  try {
    const message = await withFakeOpenCode(
      `require("node:fs").writeFileSync(${JSON.stringify(sentinelPath)}, "ran");
process.stdout.write(JSON.stringify({ type: "text", part: { text: "ok" } }) + "\\n");`,
      () => streamOpenCode(fakeModel(), fakeContext()).result(),
    );

    assert.equal(existsSync(sentinelPath), true);
    assert.equal(message.stopReason, "stop");
  } finally {
    rmSync(sentinelDir, { recursive: true, force: true });
  }
});

test("streamOpenCode never spawns opencode when the signal aborts after image file setup", async () => {
  const sentinelDir = mkdtempSync(join(tmpdir(), "opencode-pi-sentinel-"));
  const sentinelPath = join(sentinelDir, "ran.marker");

  try {
    const message = await withFakeOpenCode(
      `require("node:fs").writeFileSync(${JSON.stringify(sentinelPath)}, "ran");`,
      () =>
        streamOpenCode(fakeModel(), fakeContext(), {
          signal: abortAfterSecondCheck(),
        }).result(),
    );

    assert.equal(message.stopReason, "aborted");
    assert.equal(existsSync(sentinelPath), false);
  } finally {
    rmSync(sentinelDir, { recursive: true, force: true });
  }
});

test("streamOpenCode succeeds when opencode emits reasoning-only output with no text or tool calls", async () => {
  const message = await withFakeOpenCode(
    `process.stdout.write(JSON.stringify({ type: "reasoning", part: { text: "thinking it through" } }) + "\\n");`,
    () => streamOpenCode(fakeModel(), fakeContext()).result(),
  );

  assert.equal(message.stopReason, "stop");
  assert.equal(message.errorMessage, undefined);
  const thinkingBlock = message.content.find(
    (block) => block.type === "thinking",
  );
  assert.equal(thinkingBlock?.thinking, "thinking it through");
  assert.equal(
    message.content.some((block) => block.type === "text"),
    false,
  );
});

test("streamOpenCode returns the expected error outcome when opencode times out", async () => {
  const message = await withFakeOpenCode(
    "setInterval(() => undefined, 1_000);",
    () =>
      streamOpenCode(fakeModel(), fakeContext(), {
        timeoutMs: 30,
      }).result(),
  );

  assert.equal(message.stopReason, "error");
  assert.equal(message.errorMessage, "opencode timed out after 30ms");
});

test("streamOpenCode forwards reasoning settings and image files to opencode", async () => {
  const captureDir = mkdtempSync(join(tmpdir(), "opencode-pi-capture-"));
  const capturePath = join(captureDir, "invocation.json");
  const model: Model<Api> = {
    ...fakeModel(),
    reasoning: true,
    input: ["text", "image"],
    thinkingLevelMap: { high: "max" },
  };

  try {
    const message = await withFakeOpenCode(
      `const fs = require("node:fs");
const args = process.argv.slice(2);
const fileIndex = args.indexOf("--file");
const imagePath = args[fileIndex + 1];
fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify({
  args,
  imagePath,
  imageHex: fs.readFileSync(imagePath).toString("hex"),
}));
process.stdout.write(JSON.stringify({ type: "text", part: { text: "ok" } }) + "\\n");`,
      () =>
        streamOpenCode(
          model,
          imageContext("image/png", Buffer.from("image bytes").toString("base64")),
          { reasoning: "high" },
        ).result(),
    );

    const invocation = JSON.parse(readFileSync(capturePath, "utf8")) as {
      args: string[];
      imagePath: string;
      imageHex: string;
    };
    assert.equal(message.stopReason, "stop");
    assert.deepEqual(invocation.args.slice(0, 8), [
      "run",
      "--pure",
      "-m",
      "opencode/fake-free",
      "--agent",
      "pi-model",
      "--format",
      "json",
    ]);
    assert.deepEqual(invocation.args.slice(-5), [
      "--thinking",
      "--variant",
      "max",
      "--file",
      invocation.imagePath,
    ]);
    assert.equal(invocation.imagePath.endsWith("pi-images/image-001.png"), true);
    assert.equal(
      invocation.imageHex,
      Buffer.from("image bytes").toString("hex"),
    );
  } finally {
    rmSync(captureDir, { recursive: true, force: true });
  }
});

test("streamOpenCode uses v2 model variants and isolated project agent without v1 flags", async () => {
  const captureDir = mkdtempSync(join(tmpdir(), "opencode-pi-v2-capture-"));
  const capturePath = join(captureDir, "invocation.json");
  const model: Model<Api> = {
    ...fakeModel(),
    reasoning: true,
    thinkingLevelMap: { low: "low" },
  };
  try {
    await withFakeOpenCode(
      `const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify({
  args: process.argv.slice(2),
  cwd: process.cwd(),
  pwd: process.env.PWD,
  agent: fs.readFileSync(".opencode/agents/pi-model.md", "utf8"),
}));
process.stdout.write(JSON.stringify({ type: "text", part: { text: "ok" } }) + "\\n");`,
      async () => {
        const message = await streamOpenCode(model, fakeContext(), { reasoning: "low" }).result();
        assert.equal(message.stopReason, "stop");
      },
      "opencode v2.0.16",
    );
    const invocation = JSON.parse(readFileSync(capturePath, "utf8")) as {
      args: string[];
      cwd: string;
      pwd: string;
      agent: string;
    };
    assert.deepEqual(invocation.args, [
      "run", "--standalone", "-m", "opencode/fake-free#low",
      "--agent", "pi-model", "--format", "json", "--thinking",
    ]);
    assert.match(invocation.agent, /mode: primary/);
    // OpenCode v2 uses the ordered `permissions` rule list.
    assert.match(invocation.agent, /permissions:/);
    assert.match(invocation.agent, /effect: deny/);
    assert.equal(invocation.agent.includes("permission:\n"), false);
    assert.match(invocation.cwd, /opencode-pi-/);
    // OpenCode resolves its project directory from PWD, so the child has to
    // see the same directory as its working directory.
    assert.equal(invocation.pwd, invocation.cwd);
  } finally {
    rmSync(captureDir, { recursive: true, force: true });
  }
});

test("agentDefinition matches the OpenCode CLI dialect", () => {
  const v1 = agentDefinition("v1");
  assert.match(v1, /^permission:\n {2}"\*": deny$/m);
  assert.match(v1, /^ {2}bash: deny$/m);
  assert.equal(v1.includes("permissions:"), false);

  const v2 = agentDefinition("v2");
  assert.match(
    v2,
    /^permissions:\n {2}- action: "\*"\n {4}resource: "\*"\n {4}effect: deny\n {2}- action: read\n {4}resource: "\*"\n {4}effect: ask$/m,
  );
  assert.equal(v2.includes("permission:\n"), false);
  assert.equal(v2.includes("bash: deny"), false);
  // The bridge instructions stay the agent's system prompt in both dialects.
  assert.match(v1, /<pi_tool_call>/);
  assert.match(v2, /<pi_tool_call>/);
});

test("streamOpenCode leaves v2 model ID unsuffixed without a selected variant", async () => {
  await withFakeOpenCode(
    `const args = process.argv.slice(2);
if (args[args.indexOf("-m") + 1] !== "opencode/fake-free") process.exit(1);
process.stdout.write(JSON.stringify({ type: "text", part: { text: "ok" } }) + "\\n");`,
    async () => {
      const message = await streamOpenCode(fakeModel(), fakeContext()).result();
      assert.equal(message.stopReason, "stop");
    },
    "v2.0.16",
  );
});

test("streamOpenCode refuses unknown CLI versions rather than guessing v1 flags", async () => {
  const message = await withFakeOpenCode(
    `process.exit(1);`,
    () => streamOpenCode(fakeModel(), fakeContext()).result(),
    "not a version",
  );
  assert.equal(message.stopReason, "error");
  assert.match(message.errorMessage ?? "", /Cannot determine OpenCode CLI version/);
});

test("streamOpenCode rejects unsupported image types before provider execution", async () => {
  const { message, spawned } = await invalidImageResult(
    "application/octet-stream",
    "aGVsbG8=",
  );

  assert.equal(message.stopReason, "error");
  assert.equal(
    message.errorMessage,
    "Unsupported image MIME type: application/octet-stream",
  );
  assert.equal(spawned, false);
});

test("streamOpenCode rejects malformed encoded images before provider execution", async () => {
  const { message, spawned } = await invalidImageResult("image/png", "%%%=");

  assert.equal(message.stopReason, "error");
  assert.equal(message.errorMessage, "Invalid base64 data for image 1");
  assert.equal(spawned, false);
});

test("streamOpenCode rejects empty decoded images before provider execution", async () => {
  const { message, spawned } = await invalidImageResult("image/png", "==");

  assert.equal(message.stopReason, "error");
  assert.equal(message.errorMessage, "Empty image data for image 1");
  assert.equal(spawned, false);
});

test("discoverModels bypasses opencode discovery when OPENCODE_PI_MODELS is set", async () => {
  const sentinelDir = mkdtempSync(join(tmpdir(), "opencode-pi-sentinel-"));
  const sentinelPath = join(sentinelDir, "ran.marker");
  const previousModels = process.env.OPENCODE_PI_MODELS;
  process.env.OPENCODE_PI_MODELS = "custom-model-a, opencode/custom-model-b";

  try {
    const { models, error } = await withFakeOpenCode(
      `require("node:fs").writeFileSync(${JSON.stringify(sentinelPath)}, "ran");`,
      () => discoverModels(),
    );

    assert.equal(existsSync(sentinelPath), false);
    assert.equal(error, undefined);
    assert.deepEqual(
      models.map((model) => model.id),
      ["opencode/custom-model-a", "opencode/custom-model-b"],
    );
  } finally {
    restoreEnv("OPENCODE_PI_MODELS", previousModels);
    rmSync(sentinelDir, { recursive: true, force: true });
  }
});

test("discoverModels runs opencode discovery and filters to free models when OPENCODE_PI_MODELS is unset", async () => {
  const previousModels = process.env.OPENCODE_PI_MODELS;
  const previousBin = process.env.OPENCODE_PI_BIN;
  delete process.env.OPENCODE_PI_MODELS;
  const dir = mkdtempSync(join(tmpdir(), "opencode-pi-fake-bin-"));
  const binPath = join(dir, "opencode-fake.js");
  writeFileSync(
    binPath,
    `#!/usr/bin/env node
process.stdout.write([
  "opencode/one-free",
  JSON.stringify({ capabilities: { reasoning: true, input: { image: true } } }),
  "opencode/two-paid",
  JSON.stringify({ capabilities: {} }),
].join("\\n"));
`,
    "utf8",
  );
  chmodSync(binPath, 0o755);
  process.env.OPENCODE_PI_BIN = binPath;

  try {
    const { models, error } = await discoverModels();

    assert.equal(error, undefined);
    assert.deepEqual(
      models.map((model) => model.id),
      ["opencode/one-free"],
    );
  } finally {
    restoreEnv("OPENCODE_PI_BIN", previousBin);
    restoreEnv("OPENCODE_PI_MODELS", previousModels);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("extension registration preserves discovered model capabilities", async () => {
  const previousModels = process.env.OPENCODE_PI_MODELS;
  delete process.env.OPENCODE_PI_MODELS;
  let providerId: string | undefined;
  let providerConfig:
    | Parameters<ExtensionAPI["registerProvider"]>[1]
    | undefined;

  try {
    await withFakeOpenCode(
      `process.stdout.write([
  "opencode/capable-free",
  JSON.stringify({
    name: "Capable Model",
    limit: { context: 196000, output: 24576 },
    capabilities: { reasoning: true, input: { text: true, image: true } },
    variants: { off: {}, low: {}, high: {}, max: {} },
  }),
].join("\\n"));`,
      () =>
        opencodePiExtension({
          registerProvider(
            id: string,
            config: Parameters<ExtensionAPI["registerProvider"]>[1],
          ) {
            providerId = id;
            providerConfig = config;
          },
          on() {},
          registerCommand() {},
        } as unknown as ExtensionAPI),
    );

    assert.equal(providerId, "opencode-cli");
    assert.deepEqual(providerConfig?.models, [
      {
        id: "opencode/capable-free",
        name: "Capable Model (OpenCode CLI)",
        reasoning: true,
        thinkingLevelMap: {
          off: "off",
          minimal: null,
          low: "low",
          medium: null,
          high: "high",
          xhigh: "max",
        },
        input: ["text", "image"],
        contextWindow: 196000,
        maxTokens: 24576,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
    ]);
  } finally {
    restoreEnv("OPENCODE_PI_MODELS", previousModels);
  }
});

test("extension registration resolves the API handler for inference", async () => {
  const previousModels = process.env.OPENCODE_PI_MODELS;
  delete process.env.OPENCODE_PI_MODELS;

  try {
    await withFakeOpenCode(
      `process.stdout.write("opencode/one-free\\n");`,
      () =>
        opencodePiExtension({
          registerProvider() {},
          on() {},
          registerCommand() {},
        } as unknown as ExtensionAPI),
    );

    const apiProvider = getApiProvider("opencode-cli-runner");
    assert.notEqual(apiProvider, undefined);
    assert.equal(typeof apiProvider?.streamSimple, "function");
    assert.equal(typeof apiProvider?.stream, "function");
  } finally {
    restoreEnv("OPENCODE_PI_MODELS", previousModels);
    clearApiProviders();
  }
});

test("discoverModels with forceDiscovery still enriches configured models from opencode metadata", async () => {
  const previousModels = process.env.OPENCODE_PI_MODELS;
  const previousBin = process.env.OPENCODE_PI_BIN;
  process.env.OPENCODE_PI_MODELS = "custom-reasoner-free";
  const dir = mkdtempSync(join(tmpdir(), "opencode-pi-fake-bin-"));
  const binPath = join(dir, "opencode-fake.js");
  writeFileSync(
    binPath,
    `#!/usr/bin/env node
process.stdout.write([
  "opencode/custom-reasoner-free",
  JSON.stringify({
    capabilities: { reasoning: true, input: { image: true } },
    variants: { off: {}, high: {} },
  }),
].join("\\n"));
`,
    "utf8",
  );
  chmodSync(binPath, 0o755);
  process.env.OPENCODE_PI_BIN = binPath;

  try {
    const { models, error } = await discoverModels({ forceDiscovery: true });

    assert.equal(error, undefined);
    assert.equal(models.length, 1);
    assert.equal(models[0]?.id, "opencode/custom-reasoner-free");
    assert.equal(models[0]?.reasoning, true);
    assert.equal(models[0]?.image, true);
  } finally {
    restoreEnv("OPENCODE_PI_BIN", previousBin);
    restoreEnv("OPENCODE_PI_MODELS", previousModels);
    rmSync(dir, { recursive: true, force: true });
  }
});

type RecordedNotification = { message: string; level?: string };

type NotifyCtx = { ui: { notify: (msg: string, level?: string) => void } };

function sessionStartRecorder() {
  let handler:
    | ((event: unknown, ctx: unknown) => Promise<void>)
    | undefined;
  const extension = {
    registerProvider() {},
    on(event: string, registered: (event: unknown, ctx: unknown) => Promise<void>) {
      if (event === "session_start") handler = registered;
    },
    registerCommand() {},
  };
  return {
    extension: extension as unknown as ExtensionAPI,
    async run(ctx: NotifyCtx) {
      if (!handler) throw new Error("session_start handler not registered");
      await handler({}, ctx);
      await whenStartupChecked();
    },
  };
}

function recordingCtx(): {
  notifications: RecordedNotification[];
  ui: { notify: (msg: string, level?: string) => void };
} {
  const notifications: RecordedNotification[] = [];
  return {
    notifications,
    ui: {
      notify(message: string, level?: string) {
        notifications.push({ message, level });
      },
    },
  };
}

test("session_start warns with setup guidance when the opencode binary is missing", async () => {
  const previousModels = process.env.OPENCODE_PI_MODELS;
  delete process.env.OPENCODE_PI_MODELS;
  const previousBin = process.env.OPENCODE_PI_BIN;
  process.env.OPENCODE_PI_BIN = join(tmpdir(), "opencode-pi-does-not-exist");

  try {
    const recorder = sessionStartRecorder();
    await opencodePiExtension(recorder.extension);

    const ctx = recordingCtx();
    await recorder.run(ctx);

    const warnings = ctx.notifications.filter((n) => n.level === "warning");
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!.message, /could not use the local OpenCode CLI/);
    assert.match(warnings[0]!.message, /Reason:/);
    assert.match(warnings[0]!.message, /Install OpenCode/);
    assert.equal(
      ctx.notifications.some((n) => n.level === "info"),
      false,
    );
  } finally {
    restoreEnv("OPENCODE_PI_BIN", previousBin);
    restoreEnv("OPENCODE_PI_MODELS", previousModels);
  }
});

test("session_start flags the OPENCODE_PI_MODELS fast path when the binary is missing", async () => {
  const previousModels = process.env.OPENCODE_PI_MODELS;
  process.env.OPENCODE_PI_MODELS = "custom-model-a";
  const previousBin = process.env.OPENCODE_PI_BIN;
  process.env.OPENCODE_PI_BIN = join(tmpdir(), "opencode-pi-does-not-exist");

  try {
    const recorder = sessionStartRecorder();
    await opencodePiExtension(recorder.extension);

    const ctx = recordingCtx();
    await recorder.run(ctx);

    const warnings = ctx.notifications.filter((n) => n.level === "warning");
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!.message, /OPENCODE_PI_MODELS skipped discovery/);
    assert.match(warnings[0]!.message, /could not use the local OpenCode CLI/);
  } finally {
    restoreEnv("OPENCODE_PI_BIN", previousBin);
    restoreEnv("OPENCODE_PI_MODELS", previousModels);
  }
});

test("session_start skips startup notices once the session has shut down", async () => {
  const previousModels = process.env.OPENCODE_PI_MODELS;
  process.env.OPENCODE_PI_MODELS = "custom-model-a";
  const previousBin = process.env.OPENCODE_PI_BIN;
  process.env.OPENCODE_PI_BIN = join(tmpdir(), "opencode-pi-does-not-exist");
  const handlers = new Map<string, (event: unknown, ctx?: unknown) => unknown>();

  try {
    await opencodePiExtension({
      registerProvider() {},
      on(event: string, handler: (event: unknown, ctx?: unknown) => unknown) {
        handlers.set(event, handler);
      },
      registerCommand() {},
    } as unknown as ExtensionAPI);

    // Pi invalidates the ctx after session_shutdown; any use then throws.
    let usedAfterShutdown = false;
    const staleCtx = {
      get ui() {
        usedAfterShutdown = true;
        throw new Error("ctx is stale");
      },
    };
    handlers.get("session_start")!({}, staleCtx);
    handlers.get("session_shutdown")!({});
    await whenStartupChecked();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(usedAfterShutdown, false);
  } finally {
    restoreEnv("OPENCODE_PI_BIN", previousBin);
    restoreEnv("OPENCODE_PI_MODELS", previousModels);
  }
});

test("session_start produces no warning when opencode answers --version", async () => {
  const previousModels = process.env.OPENCODE_PI_MODELS;
  delete process.env.OPENCODE_PI_MODELS;

  try {
    const recorder = sessionStartRecorder();
    await withFakeOpenCode(
      `if (process.argv.includes("--version")) {
  process.stdout.write("opencode 9.9.9\\n");
  process.exit(0);
}
process.stdout.write([
  "opencode/one-free",
  JSON.stringify({ capabilities: {} }),
].join("\\n"));`,
      () => opencodePiExtension(recorder.extension),
    );

    const ctx = recordingCtx();
    await recorder.run(ctx);

    assert.deepEqual(
      ctx.notifications.filter((n) => n.level === "warning"),
      [],
    );
    const info = ctx.notifications.find((n) => n.level === "info");
    assert.match(info?.message ?? "", /registered \d+ OpenCode CLI model\(s\)/);
  } finally {
    restoreEnv("OPENCODE_PI_MODELS", previousModels);
  }
});

test("parseModelCost reads real input, output, and cache figures", () => {
  assert.deepEqual(
    parseModelCost({
      cost: { input: 10, output: 50, cache: { read: 1, write: 12.5 } },
    }),
    { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 },
  );
});

test("parseModelCost defaults missing or malformed figures to zero", () => {
  assert.deepEqual(parseModelCost({}), {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
  });
  assert.deepEqual(
    parseModelCost({
      cost: { input: -5, output: "free", cache: { read: NaN, write: null } },
    }),
    { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  );
});

test("parseVerboseModels records status and cost provenance", () => {
  const output = `opencode/paid-model
{
  "cost": { "input": 3, "output": 15, "cache": { "read": 0.3, "write": 3.75 } },
  "status": "active",
  "capabilities": {}
}
opencode/retired-free
{
  "cost": { "input": 0, "output": 0, "cache": { "read": 0, "write": 0 } },
  "status": "deprecated",
  "capabilities": {}
}
`;
  assert.deepEqual(parseVerboseModels(output), [
    {
      id: "opencode/paid-model",
      name: "OpenCode paid-model",
      reasoning: false,
      image: false,
      contextWindow: 128000,
      maxTokens: 16384,
      cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
      costFromMetadata: true,
      status: "active",
    },
    {
      id: "opencode/retired-free",
      name: "OpenCode retired-free",
      reasoning: false,
      image: false,
      contextWindow: 128000,
      maxTokens: 16384,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      costFromMetadata: true,
      status: "deprecated",
    },
  ]);
});

test("isFreeModel selects by cost metadata, not the name pattern", () => {
  const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  // A free model without a -free suffix is picked up via cost metadata.
  assert.equal(
    isFreeModel({ id: "opencode/big-pickle", cost: zero, costFromMetadata: true }),
    true,
  );
  // A paid model keeps its real cost even with a -free-looking name.
  assert.equal(
    isFreeModel({
      id: "opencode/sneaky-free",
      cost: { input: 3, output: 15, cacheRead: 0, cacheWrite: 0 },
      costFromMetadata: true,
    }),
    false,
  );
  // Without cost metadata the legacy name pattern still applies.
  assert.equal(isFreeModel({ id: "opencode/old-free", cost: zero }), true);
  assert.equal(isFreeModel({ id: "opencode/old-paid", cost: zero }), false);
});

test("isActiveModel excludes non-active statuses and tolerates a missing field", () => {
  assert.equal(isActiveModel("active"), true);
  assert.equal(isActiveModel("Active"), true);
  assert.equal(isActiveModel("deprecated"), false);
  assert.equal(isActiveModel("disabled"), false);
  assert.equal(isActiveModel(undefined), true);
  assert.equal(isActiveModel(null), true);
});

test("discoverModels selects zero-cost models and skips inactive ones", async () => {
  const previousModels = process.env.OPENCODE_PI_MODELS;
  const previousBin = process.env.OPENCODE_PI_BIN;
  delete process.env.OPENCODE_PI_MODELS;
  const dir = mkdtempSync(join(tmpdir(), "opencode-pi-fake-bin-"));
  const binPath = join(dir, "opencode-fake.js");
  writeFileSync(
    binPath,
    `#!/usr/bin/env node
process.stdout.write([
  "opencode/plain-free-name",
  JSON.stringify({
    status: "active",
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    capabilities: {},
  }),
  "opencode/retired-free",
  JSON.stringify({
    status: "deprecated",
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    capabilities: {},
  }),
  "opencode/sneaky-free",
  JSON.stringify({
    status: "active",
    cost: { input: 3, output: 15, cache: { read: 0.3, write: 0 } },
    capabilities: {},
  }),
].join("\\n"));
`,
    "utf8",
  );
  chmodSync(binPath, 0o755);
  process.env.OPENCODE_PI_BIN = binPath;

  try {
    const { models, error } = await discoverModels();

    assert.equal(error, undefined);
    assert.deepEqual(
      models.map((model) => model.id),
      ["opencode/plain-free-name"],
    );
  } finally {
    restoreEnv("OPENCODE_PI_BIN", previousBin);
    restoreEnv("OPENCODE_PI_MODELS", previousModels);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("discoverModels reports real cost for a configured paid model", async () => {
  const previousModels = process.env.OPENCODE_PI_MODELS;
  const previousBin = process.env.OPENCODE_PI_BIN;
  process.env.OPENCODE_PI_MODELS = "opencode/paid-model";
  const dir = mkdtempSync(join(tmpdir(), "opencode-pi-fake-bin-"));
  const binPath = join(dir, "opencode-fake.js");
  writeFileSync(
    binPath,
    `#!/usr/bin/env node
process.stdout.write([
  "opencode/paid-model",
  JSON.stringify({
    status: "active",
    cost: { input: 3, output: 15, cache: { read: 0.3, write: 3.75 } },
    capabilities: {},
  }),
].join("\\n"));
`,
    "utf8",
  );
  chmodSync(binPath, 0o755);
  process.env.OPENCODE_PI_BIN = binPath;

  try {
    const { models, error } = await discoverModels({ forceDiscovery: true });

    assert.equal(error, undefined);
    assert.equal(models.length, 1);
    assert.deepEqual(models[0]?.cost, {
      input: 3,
      output: 15,
      cacheRead: 0.3,
      cacheWrite: 3.75,
    });
  } finally {
    restoreEnv("OPENCODE_PI_BIN", previousBin);
    restoreEnv("OPENCODE_PI_MODELS", previousModels);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("discoverModels falls back to live free model IDs when discovery fails", async () => {
  const previousModels = process.env.OPENCODE_PI_MODELS;
  const previousBin = process.env.OPENCODE_PI_BIN;
  delete process.env.OPENCODE_PI_MODELS;
  const dir = mkdtempSync(join(tmpdir(), "opencode-pi-fake-bin-"));
  const binPath = join(dir, "opencode-fake.js");
  writeFileSync(
    binPath,
    "#!/usr/bin/env node\nprocess.stderr.write('boom');\nprocess.exit(1);\n",
    "utf8",
  );
  chmodSync(binPath, 0o755);
  process.env.OPENCODE_PI_BIN = binPath;

  try {
    const { models, error } = await discoverModels();

    assert.notEqual(error, undefined);
    assert.deepEqual(
      models.map((model) => model.id),
      [
        "opencode/beam-free",
        "opencode/big-pickle",
        "opencode/deepseek-v4.1-flash-free",
        "opencode/glm-5.3-flash-free",
        "opencode/longcat-2.5-preview-free",
        "opencode/mimo-v2.6-flash-free",
        "opencode/minimax-m3.1-flash-free",
        "opencode/nemotron-3-ultra-free",
        "opencode/nemotron-3.5-lightning-free",
        "opencode/nemotron-3.5-super-vl-free",
      ],
    );
  } finally {
    restoreEnv("OPENCODE_PI_BIN", previousBin);
    restoreEnv("OPENCODE_PI_MODELS", previousModels);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("parseApiModels reads the v2 /api/model payload for the opencode provider", () => {
  const models = parseApiModels(
    JSON.stringify({
      location: { directory: "/tmp" },
      data: [
        {
          id: "space-bunny-free",
          modelID: "space-bunny-free",
          providerID: "opencode",
          name: "Space Bunny Free",
          capabilities: { input: ["text", "image"] },
          variants: [
            { id: "low", settings: { reasoningEffort: "low" } },
            { id: "max", settings: { reasoningEffort: "max" } },
          ],
          cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }],
          status: "active",
          limit: { context: 1_048_576, output: 524_288 },
        },
        {
          id: "paid",
          modelID: "paid",
          providerID: "opencode",
          capabilities: { input: ["text"] },
          cost: [{ input: 3, output: 15, cache: { read: 0.3, write: 0 } }],
          status: "active",
        },
        { modelID: "gpt-astra-latest", providerID: "openrouter", cost: [] },
        { modelID: "broken" },
      ],
    }),
  );

  assert.deepEqual(
    models.map((model) => model.id),
    ["opencode/space-bunny-free", "opencode/paid"],
  );
  const free = models[0];
  assert.equal(free?.name, "Space Bunny Free");
  assert.equal(free?.image, true);
  assert.equal(free?.reasoning, true);
  assert.equal(free?.contextWindow, 1_048_576);
  assert.equal(free?.maxTokens, 524_288);
  assert.equal(free?.costFromMetadata, true);
  assert.deepEqual(free?.thinkingLevelMap, {
    minimal: null,
    low: "low",
    medium: null,
    high: null,
    xhigh: "max",
  });
  assert.equal(isFreeModel(free!), true);
  assert.equal(isFreeModel(models[1]!), false);
  assert.deepEqual(models[1]?.cost, {
    input: 3,
    output: 15,
    cacheRead: 0.3,
    cacheWrite: 0,
  });
});

test("parseApiModels and parseModelList ignore unusable output", () => {
  assert.deepEqual(parseApiModels("Unrecognized flag: --verbose"), []);
  assert.deepEqual(parseApiModels("{}"), []);
  assert.deepEqual(
    parseModelList(
      ["opencode/big-pickle", "opencode/space-bunny-free", "opencode/space-bunny-free", "openrouter/x", "", "ERROR"].join("\n"),
    ),
    ["opencode/big-pickle", "opencode/space-bunny-free"],
  );
});

test("discoverModels prefers the v2 API and ignores the removed --verbose flag", async () => {
  const previousModels = process.env.OPENCODE_PI_MODELS;
  const previousBin = process.env.OPENCODE_PI_BIN;
  delete process.env.OPENCODE_PI_MODELS;
  const dir = mkdtempSync(join(tmpdir(), "opencode-pi-fake-bin-"));
  const binPath = join(dir, "opencode-fake.js");
  writeFileSync(
    binPath,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "api" && args[1] === "GET" && args[2] === "/api/model") {
  process.stdout.write(JSON.stringify({
    data: [
      {
        modelID: "space-bunny-free",
        providerID: "opencode",
        name: "Space Bunny Free",
        capabilities: { input: ["text"] },
        cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }],
        status: "active",
        limit: { context: 1_048_576, output: 524_288 },
      },
      {
        modelID: "paid-model",
        providerID: "opencode",
        cost: [{ input: 3, output: 15 }],
        status: "active",
      },
    ],
  }));
  process.exit(0);
}
if (args[0] === "run") {
  process.stdout.write(JSON.stringify({ type: "text", part: { text: JSON.stringify(args) } }) + "\\n");
  process.exit(0);
}
process.stderr.write("Unrecognized flag: --verbose in command opencode models\\n");
process.exit(1);
`,
    "utf8",
  );
  chmodSync(binPath, 0o755);
  process.env.OPENCODE_PI_BIN = binPath;

  try {
    const { models, error } = await discoverModels();

    assert.equal(error, undefined);
    assert.deepEqual(
      models.map((model) => model.id),
      ["opencode/space-bunny-free"],
    );
    assert.equal(models[0]?.contextWindow, 1_048_576);
    // The successful API transport identifies v2 even if --version is unavailable.
    const message = await streamOpenCode(
      { ...fakeModel(), id: models[0]!.id, thinkingLevelMap: { low: "low" } },
      fakeContext(),
      { reasoning: "low" },
    ).result();
    assert.equal(message.stopReason, "stop");
    const args = JSON.parse((message.content[0] as { text: string }).text) as string[];
    assert.deepEqual(args.slice(0, 4), ["run", "--standalone", "-m", "opencode/space-bunny-free#low"]);
    assert.equal(args.includes("--pure"), false);
  } finally {
    restoreEnv("OPENCODE_PI_BIN", previousBin);
    restoreEnv("OPENCODE_PI_MODELS", previousModels);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("discoverModels retries the v2 API when a cold service answers with no models", async () => {
  const previousModels = process.env.OPENCODE_PI_MODELS;
  const previousBin = process.env.OPENCODE_PI_BIN;
  const previousCounter = process.env.OC_TEST_COUNTER;
  delete process.env.OPENCODE_PI_MODELS;
  const dir = mkdtempSync(join(tmpdir(), "opencode-pi-fake-bin-"));
  const binPath = join(dir, "opencode-fake.js");
  writeFileSync(
    binPath,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
const counter = process.env.OC_TEST_COUNTER;
if (args[0] === "api" && args[1] === "GET" && args[2] === "/api/model") {
  const seen = require("node:fs").existsSync(counter);
  require("node:fs").writeFileSync(counter, "1");
  if (!seen) {
    process.stdout.write(JSON.stringify({ data: [] }));
    process.exit(0);
  }
  process.stdout.write(JSON.stringify({
    data: [
      {
        modelID: "space-bunny-free",
        providerID: "opencode",
        cost: [{ input: 0, output: 0 }],
        status: "active",
      },
    ],
  }));
  process.exit(0);
}
process.exit(1);
`,
    "utf8",
  );
  chmodSync(binPath, 0o755);
  process.env.OPENCODE_PI_BIN = binPath;
  process.env.OC_TEST_COUNTER = join(dir, "called");

  try {
    const { models, error } = await discoverModels();

    assert.equal(error, undefined);
    assert.deepEqual(
      models.map((model) => model.id),
      ["opencode/space-bunny-free"],
    );
  } finally {
    restoreEnv("OPENCODE_PI_BIN", previousBin);
    restoreEnv("OPENCODE_PI_MODELS", previousModels);
    restoreEnv("OC_TEST_COUNTER", previousCounter);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("discoverModels falls back to the plain model ID list when metadata is unavailable", async () => {
  const previousModels = process.env.OPENCODE_PI_MODELS;
  const previousBin = process.env.OPENCODE_PI_BIN;
  delete process.env.OPENCODE_PI_MODELS;
  const dir = mkdtempSync(join(tmpdir(), "opencode-pi-fake-bin-"));
  const binPath = join(dir, "opencode-fake.js");
  writeFileSync(
    binPath,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "api") process.exit(1);
if (args[0] === "--version") { process.stdout.write("opencode v2.0.16"); process.exit(0); }
if (args[1] === "--verbose") {
  process.stderr.write("Unrecognized flag: --verbose in command opencode models\\n");
  process.exit(1);
}
process.stdout.write(["opencode/big-pickle", "opencode/space-bunny-free", "opencode/paid-model"].join("\\n"));
`,
    "utf8",
  );
  chmodSync(binPath, 0o755);
  process.env.OPENCODE_PI_BIN = binPath;

  try {
    const { models, error } = await discoverModels();

    assert.equal(error, undefined);
    assert.deepEqual(
      models.map((model) => model.id),
      ["opencode/big-pickle", "opencode/space-bunny-free"],
    );
    assert.equal(models[0]?.costFromMetadata, undefined);
  } finally {
    restoreEnv("OPENCODE_PI_BIN", previousBin);
    restoreEnv("OPENCODE_PI_MODELS", previousModels);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("plain-list discovery selects run flags from the installed CLI version", async () => {
  const previousModels = process.env.OPENCODE_PI_MODELS;
  delete process.env.OPENCODE_PI_MODELS;
  try {
    for (const [version, expected] of [
      ["opencode v2.0.16", ["run", "--standalone", "-m", "opencode/space-bunny-free#low", "--agent", "pi-model", "--format", "json", "--thinking"]],
      ["opencode v1.2.0", ["run", "--pure", "-m", "opencode/space-bunny-free", "--agent", "pi-model", "--format", "json", "--dir"]],
    ] as const) {
      await withFakeOpenCode(
        `const args = process.argv.slice(2);
if (args[0] === "api" || args.includes("--verbose")) process.exit(1);
if (args[0] === "models") { process.stdout.write("opencode/space-bunny-free\\n"); process.exit(0); }
if (args[0] === "run") {
  process.stdout.write(JSON.stringify({ type: "text", part: { text: JSON.stringify(args) } }) + "\\n");
  process.exit(0);
}
process.exit(1);`,
        async () => {
          const { models, error } = await discoverModels();
          assert.equal(error, undefined);
          const message = await streamOpenCode(
            { ...fakeModel(), id: models[0]!.id, thinkingLevelMap: { low: "low" } },
            fakeContext(),
            { reasoning: "low" },
          ).result();
          assert.equal(message.stopReason, "stop");
          const args = JSON.parse((message.content[0] as { text: string }).text) as string[];
          assert.deepEqual(args.slice(0, expected.length), expected);
          if (version.includes("v2")) {
            assert.equal(args.includes("--dir"), false);
            assert.equal(args.includes("--variant"), false);
            assert.equal(args.includes("--pure"), false);
          } else {
            assert.deepEqual(args.slice(-3), ["--thinking", "--variant", "low"]);
          }
        },
        version,
      );
    }
  } finally {
    restoreEnv("OPENCODE_PI_MODELS", previousModels);
  }
});

test("resolveTurnTimeoutMs honors Pi timeouts and bounds unbounded turns", () => {
  assert.equal(resolveTurnTimeoutMs(30), 30);
  assert.equal(resolveTurnTimeoutMs(600_000), 600_000);
  assert.equal(resolveTurnTimeoutMs(undefined), 180_000);
  assert.equal(resolveTurnTimeoutMs(0), 180_000);
  assert.equal(resolveTurnTimeoutMs(-5), 180_000);
  assert.equal(resolveTurnTimeoutMs(Number.NaN), 180_000);
  assert.equal(resolveTurnTimeoutMs(Number.POSITIVE_INFINITY), 180_000);
});

test("streamOpenCode detaches the abort listener on the error path", async () => {
  let added = 0;
  let removed = 0;
  const signal = {
    aborted: false,
    addEventListener() {
      added += 1;
    },
    removeEventListener() {
      removed += 1;
    },
  } as unknown as AbortSignal;

  await withFakeOpenCode(
    fakeEventScript([
      { type: "text", part: { text: '<pi_tool_call>{"name":"nope"}</pi_tool_call>' } },
    ]),
    () =>
      streamOpenCode(fakeModel(), fakeContext(["read"]), { signal }).result(),
  );

  assert.equal(added, 1);
  assert.equal(removed, 1);
});

test("streamOpenCode detaches the abort listener on the timeout path", async () => {
  let added = 0;
  let removed = 0;
  const signal = {
    aborted: false,
    addEventListener() {
      added += 1;
    },
    removeEventListener() {
      removed += 1;
    },
  } as unknown as AbortSignal;

  const message = await withFakeOpenCode(
    "setInterval(() => undefined, 1_000);",
    () =>
      streamOpenCode(fakeModel(), fakeContext(), {
        signal,
        timeoutMs: 30,
      }).result(),
  );

  assert.equal(message.stopReason, "error");
  assert.equal(added, 1);
  assert.equal(removed, 1);
});

// A fake `opencode` binary that records every invocation (args + stdin) and
// answers turns with a fixed session ID, so session-reuse tests can assert
// continuation args, delta-only prompts, and directory stability. The
// fire-and-forget `session delete` helper hits the same binary and must not
// pollute the capture log.
function sessionFakeScript(capturePath: string, sessionId: string): string {
  return `const fs = require("node:fs");
if (process.argv.includes("session")) process.exit(0);
let body = "";
process.stdin.on("data", (chunk) => { body += chunk; });
process.stdin.on("end", () => {
  fs.appendFileSync(${JSON.stringify(capturePath)}, JSON.stringify({ args: process.argv.slice(2), stdin: body }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "text", part: { text: "hello" }, sessionID: ${JSON.stringify(sessionId)} }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "step_finish", part: { reason: "stop", tokens: { total: 10, input: 5, output: 5, reasoning: 0, cache: { read: 0, write: 0 } } }, sessionID: ${JSON.stringify(sessionId)} }) + "\\n");
});
`;
}

function readInvocations(capturePath: string): { args: string[]; stdin: string }[] {
  if (!existsSync(capturePath)) return [];
  return readFileSync(capturePath, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function userContext(texts: string[], toolNames: string[] = []): Context {
  return {
    messages: texts.map((text, index) => ({
      role: "user" as const,
      content: text,
      timestamp: index + 1,
    })),
    tools: toolNames.map((name) => ({
      name,
      description: `${name} tool`,
      parameters: {},
    })) as Context["tools"],
  };
}

function conversationContext(): Context {
  return {
    messages: [
      { role: "user", content: "first question", timestamp: 1 },
      {
        role: "assistant",
        content: [{ type: "text" as const, text: "hello" }],
        timestamp: 2,
      } as unknown as Context["messages"][number],
      { role: "user", content: "second question", timestamp: 3 },
    ],
  };
}

test("streamOpenCode reuses the session and sends only the transcript delta", async () => {
  const captureDir = mkdtempSync(join(tmpdir(), "opencode-pi-capture-"));
  const capturePath = join(captureDir, "invocations.jsonl");
  const piSessionId = `pi-reuse-${Date.now()}`;
  try {
    const first = await withFakeOpenCode(
      sessionFakeScript(capturePath, "ses-reuse-1"),
      () =>
        streamOpenCode(fakeModel(), userContext(["first question"]), {
          sessionId: piSessionId,
        }).result(),
    );
    assert.equal(first.stopReason, "stop");

    const second = await withFakeOpenCode(
      sessionFakeScript(capturePath, "ses-reuse-1"),
      () =>
        streamOpenCode(fakeModel(), conversationContext(), {
          sessionId: piSessionId,
        }).result(),
    );
    assert.equal(second.stopReason, "stop");

    const invocations = readInvocations(capturePath);
    assert.equal(invocations.length, 2);
    // First turn starts a fresh session with the full transcript.
    assert.equal(invocations[0]?.args.includes("--session"), false);
    assert.match(invocations[0]?.stdin ?? "", /first question/);
    // Continuation passes --session, reuses the directory, and sends the delta.
    const sessionIndex = invocations[1]?.args.indexOf("--session") ?? -1;
    assert.notEqual(sessionIndex, -1);
    assert.equal(invocations[1]?.args[sessionIndex + 1], "ses-reuse-1");
    assert.match(invocations[1]?.stdin ?? "", /second question/);
    assert.equal((invocations[1]?.stdin ?? "").includes("first question"), false);
    const dirIndex = (args: string[]) => args.indexOf("--dir");
    assert.equal(
      invocations[1]?.args[dirIndex(invocations[1]?.args ?? []) + 1],
      invocations[0]?.args[dirIndex(invocations[0]?.args ?? []) + 1],
    );
    assert.equal(trackedPiSessionCount() >= 1, true);
  } finally {
    await cleanupPiSessionState(piSessionId);
    rmSync(captureDir, { recursive: true, force: true });
  }
});

// Real OpenCode v2.1.1 `run --format json` events; v2.1.1 sometimes exits
// without the step_finish event, so `finish` toggles it.
function v2UsageFakeScript(capturePath: string, finish: boolean): string {
  const sid = "ses_ea5cd2e65ffe12nAkoYiqvThnj";
  const events = [
    { type: "step_start", sessionID: sid, part: { sessionID: sid, type: "step-start" } },
    { type: "text", sessionID: sid, part: { sessionID: sid, type: "text", text: "ut-teal-7731" } },
    ...(finish ? [{ type: "step_finish", sessionID: sid, part: { sessionID: sid, type: "step-finish", reason: "stop", cost: 0, tokens: { input: 271, output: 10, reasoning: 9, cache: { read: 7168, write: 0 } } } }] : []),
  ];
  return `if (process.argv.includes("session")) process.exit(0);
require("node:fs").appendFileSync(${JSON.stringify(capturePath)}, JSON.stringify({ args: process.argv.slice(2), stdin: "" }) + "\\n");
process.stdin.resume();
process.stdin.on("end", () => process.stdout.write(${JSON.stringify(events.map((event) => JSON.stringify(event)).join("\n") + "\n")}));
`;
}

test("streamOpenCode reports v2 continuation cache usage, or estimates the full context", async () => {
  const captureDir = mkdtempSync(join(tmpdir(), "opencode-pi-capture-"));
  const capturePath = join(captureDir, "invocations.jsonl");
  const piSessionId = `pi-v2-usage-${Date.now()}`;
  const turn = (texts: string[], finish: boolean) =>
    withFakeOpenCode(v2UsageFakeScript(capturePath, finish), () =>
      streamOpenCode(fakeModel(), conversation(texts), { sessionId: piSessionId }).result(), "opencode v2.1.1");
  const conversation = (texts: string[]) => ({
    messages: texts.map((text, index) => index % 2
      ? { role: "assistant", content: [{ type: "text", text }], timestamp: index + 1 }
      : { role: "user", content: text, timestamp: index + 1 }),
  }) as unknown as Context;
  const first = `remember ${"context ".repeat(2000)}`;
  try {
    const fresh = await turn([first], false);
    const reported = await turn([first, "ut-teal-7731", "colour?"], true);
    assert.deepEqual(
      [reported.usage.input, reported.usage.output, reported.usage.cacheRead, reported.usage.cacheWrite],
      [271, 19, 7168, 0],
    );
    const estimated = await turn([first, "ut-teal-7731", "colour?", "ut-teal-7731", "again?"], false);
    assert.equal(readInvocations(capturePath).filter((call) => call.args.includes("--session")).length, 2);
    // Without step_finish the estimate covers the whole conversation, not the delta.
    assert.ok(estimated.usage.input >= fresh.usage.input, `${estimated.usage.input} < ${fresh.usage.input}`);
  } finally {
    await cleanupPiSessionState(piSessionId);
    rmSync(captureDir, { recursive: true, force: true });
  }
});

test("streamOpenCode starts fresh after an error drops the session", async () => {
  const captureDir = mkdtempSync(join(tmpdir(), "opencode-pi-capture-"));
  const capturePath = join(captureDir, "invocations.jsonl");
  const piSessionId = `pi-drop-${Date.now()}`;
  try {
    const first = await withFakeOpenCode(
      sessionFakeScript(capturePath, "ses-drop-1"),
      () =>
        streamOpenCode(fakeModel(), userContext(["first question"]), {
          sessionId: piSessionId,
        }).result(),
    );
    assert.equal(first.stopReason, "stop");

    // A failed turn (invalid tool-call payload) drops the recorded session.
    const failed = await withFakeOpenCode(
      `const fs = require("node:fs");
if (process.argv.includes("session")) process.exit(0);
let body = "";
process.stdin.on("data", (chunk) => { body += chunk; });
process.stdin.on("end", () => {
  fs.appendFileSync(${JSON.stringify(capturePath)}, JSON.stringify({ args: process.argv.slice(2), stdin: body }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "text", part: { text: '<pi_tool_call>{"name":"nope"}</pi_tool_call>', sessionID: "ses-drop-1" } }) + "\\n");
});
`,
      () =>
        streamOpenCode(fakeModel(), userContext(["boom"]), {
          sessionId: piSessionId,
        }).result(),
    );
    assert.equal(failed.stopReason, "error");

    const recovered = await withFakeOpenCode(
      sessionFakeScript(capturePath, "ses-drop-2"),
      () =>
        streamOpenCode(fakeModel(), userContext(["third question"]), {
          sessionId: piSessionId,
        }).result(),
    );
    assert.equal(recovered.stopReason, "stop");

    const invocations = readInvocations(capturePath);
    assert.equal(invocations.length, 3);
    // The recovery turn starts a fresh full-transcript session.
    assert.equal(invocations[2]?.args.includes("--session"), false);
    assert.match(invocations[2]?.stdin ?? "", /Conversation transcript/);
  } finally {
    await cleanupPiSessionState(piSessionId);
    rmSync(captureDir, { recursive: true, force: true });
  }
});

test("streamOpenCode restarts the session when tools change", async () => {
  const captureDir = mkdtempSync(join(tmpdir(), "opencode-pi-capture-"));
  const capturePath = join(captureDir, "invocations.jsonl");
  const piSessionId = `pi-tools-${Date.now()}`;
  try {
    const first = await withFakeOpenCode(
      sessionFakeScript(capturePath, "ses-tools-1"),
      () =>
        streamOpenCode(fakeModel(), userContext(["q1"], ["read"]), {
          sessionId: piSessionId,
        }).result(),
    );
    assert.equal(first.stopReason, "stop");

    const second = await withFakeOpenCode(
      sessionFakeScript(capturePath, "ses-tools-2"),
      () =>
        streamOpenCode(fakeModel(), userContext(["q1", "q2"], ["read", "bash"]), {
          sessionId: piSessionId,
        }).result(),
    );
    assert.equal(second.stopReason, "stop");

    const invocations = readInvocations(capturePath);
    assert.equal(invocations.length, 2);
    // A changed tool list restarts with the full transcript, not a delta.
    assert.equal(invocations[1]?.args.includes("--session"), false);
    assert.match(invocations[1]?.stdin ?? "", /Available Pi tools/);
    assert.match(invocations[1]?.stdin ?? "", /q1/);
  } finally {
    await cleanupPiSessionState(piSessionId);
    rmSync(captureDir, { recursive: true, force: true });
  }
});

test("streamOpenCode runs isolated fresh sessions without a Pi session ID", async () => {
  const captureDir = mkdtempSync(join(tmpdir(), "opencode-pi-capture-"));
  const capturePath = join(captureDir, "invocations.jsonl");
  try {
    for (const question of ["q1", "q2"]) {
      const message = await withFakeOpenCode(
        sessionFakeScript(capturePath, "ses-once"),
        () => streamOpenCode(fakeModel(), userContext([question])).result(),
      );
      assert.equal(message.stopReason, "stop");
    }
    const invocations = readInvocations(capturePath);
    assert.equal(invocations.length, 2);
    for (const invocation of invocations) {
      assert.equal(invocation.args.includes("--session"), false);
      assert.match(invocation.stdin, /Conversation transcript/);
    }
    assert.notEqual(
      invocationDir(invocations[0]),
      invocationDir(invocations[1]),
    );
    function invocationDir(invocation: { args: string[] }): string {
      return invocation.args[invocation.args.indexOf("--dir") + 1] ?? "";
    }
  } finally {
    rmSync(captureDir, { recursive: true, force: true });
  }
});

test("deleteOpenCodeSession never throws without a session ID", () => {
  assert.doesNotThrow(() => deleteOpenCodeSession(undefined));
});

test("streamOpenCode retries once when OpenCode cannot resolve the bridge agent", async () => {
  const captureDir = mkdtempSync(join(tmpdir(), "opencode-pi-capture-"));
  const counterPath = join(captureDir, "calls");
  const previousCounter = process.env.OC_TEST_COUNTER;
  process.env.OC_TEST_COUNTER = counterPath;

  try {
    const message = await withFakeOpenCode(
      `const fs = require("node:fs");
const counter = process.env.OC_TEST_COUNTER;
const seen = fs.existsSync(counter);
fs.writeFileSync(counter, "1");
if (!seen) {
  process.stderr.write('Agent not found: "pi-model"\\n');
  process.exit(1);
}
process.stdout.write(JSON.stringify({ type: "text", part: { text: "ok" } }) + "\\n");
`,
      () => streamOpenCode(fakeModel(), fakeContext()).result(),
    );

    assert.equal(message.stopReason, "stop");
    assert.equal(message.errorMessage, undefined);
  } finally {
    restoreEnv("OC_TEST_COUNTER", previousCounter);
    rmSync(captureDir, { recursive: true, force: true });
  }
});

test("streamOpenCode reports a persistent agent lookup failure", async () => {
  const message = await withFakeOpenCode(
    `process.stderr.write('Agent not found: "pi-model"\\n');
process.exit(1);
`,
    () => streamOpenCode(fakeModel(), fakeContext()).result(),
  );

  assert.equal(message.stopReason, "error");
  assert.match(message.errorMessage ?? "", /Agent not found/);
});

test("cleanupPiSessionState removes the project directory at teardown", async () => {
  const captureDir = mkdtempSync(join(tmpdir(), "opencode-pi-capture-"));
  const capturePath = join(captureDir, "invocations.jsonl");
  const piSessionId = `pi-teardown-${Date.now()}`;
  let before = 0;
  try {
    await withFakeOpenCode(
      sessionFakeScript(capturePath, "ses-teardown-1"),
      () =>
        streamOpenCode(fakeModel(), userContext(["hello"]), {
          sessionId: piSessionId,
        }).result(),
    );
    before = trackedPiSessionCount();
    assert.equal(before >= 1, true);
    const invocations = readInvocations(capturePath);
    const dir = invocations[0]?.args[invocations[0]?.args.indexOf("--dir") + 1];
    assert.equal(existsSync(dir), true);

    await cleanupPiSessionState(piSessionId);

    assert.equal(existsSync(dir), false);
    assert.equal(trackedPiSessionCount(), before - 1);
  } finally {
    await cleanupPiSessionState(piSessionId);
    rmSync(captureDir, { recursive: true, force: true });
  }
});

test("detail pagination bounds options, traverses duplicates, and preserves exits", async () => {
  const records = ["Back", "Next", "Close", "Previous", "Back"];
  const actions = ["detail", ...Array.from({ length: 4 }, () => ["Next", "detail"]).flat(), "Next", ...Array(4).fill("Previous"), "Previous", "Back"];
  const pages: number[] = [];
  const result = await showOpenCodePanelList({ ui: { select: async (title: string, options: string[]) => {
    assert.ok(pages.length < actions.length);
    const previous = pages.at(-1) ?? 1;
    const action = actions[pages.length - 1];
    const page = pages.length === 0 ? 1 : action === "Next" ? Math.min(5, previous + 1) : action === "Previous" ? Math.max(1, previous - 1) : previous;
    pages.push(page);
    assert.equal(title, `Details (${page}/5)`);
    assert.deepEqual(options, [`• ${records[page - 1]}`, ...(page > 1 ? ["Previous"] : []), ...(page < 5 ? ["Next"] : []), "Back", "Close"]);
    assert.ok(options.length <= 5);
    return actions[pages.length - 1] === "detail" ? options[0] : actions[pages.length - 1];
  } } }, "Details", records);
  assert.equal(result, "back");
  assert.deepEqual(pages, [1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 5, 4, 3, 2, 1, 1]);
  for (const [lines, answer, detail, outcome] of [
    [[], "Back", "No details available.", "back"],
    [["Close"], "Close", "Close", "close"],
    [["Previous"], undefined, "Previous", "close"],
  ] as [string[], string | undefined, string, string][]) {
    let calls = 0;
    assert.equal(await showOpenCodePanelList({ ui: { select: async (title: string, options: string[]) => {
      calls++;
      assert.equal(title, "Details (1/1)");
      assert.deepEqual(options, [`• ${detail}`, "Back", "Close"]);
      return answer;
    } } }, "Details", lines), outcome);
    assert.equal(calls, 1);
  }
});

test("long ASCII details retain every character in order with short titles and bounded options", async () => {
  const records = ["Back", "Credentials: managed externally by OpenCode CLI (contents not read)", "Next", "z".repeat(91), "Close"];
  const segments: string[] = [];
  await showOpenCodePanelList({ ui: { select: async (title: string, options: string[]) => {
    assert.ok(title.length <= 38);
    assert.ok(title.startsWith("opencode-pi configuration ("));
    assert.ok(options.length <= 5);
    assert.ok(options[0]?.startsWith("• "));
    segments.push(options[0]!.slice(2));
    assert.ok(options[0]!.slice(2).length <= 40);
    return options.includes("Next") ? "Next" : "Back";
  } } }, "opencode-pi configuration (environment presence)", records);
  assert.equal(segments.join(""), records.join(""));
  assert.deepEqual(segments.slice(0, 2), ["Back", records[1]!.slice(0, 40)]);
  await showOpenCodePanelList({ ui: { select: async (title: string) => {
    assert.equal(title, `${"X".repeat(30)} (1/1)`);
    return undefined;
  } } }, "X".repeat(80), ["ok"]);
});

function panelOpenCodeCommand() {
  type PanelCommand = {
    handler: (args: string, ctx: unknown) => Promise<void>;
  };
  let command: PanelCommand | undefined;
  return {
    extension: {
      registerProvider() {},
      on() {},
      registerCommand(name: string, registered: unknown) {
        if (name === "opencode-pi") command = registered as PanelCommand;
      },
    } as unknown as ExtensionAPI,
    get command(): PanelCommand {
      if (!command) throw new Error("opencode-pi command was not registered");
      return command;
    },
  };
}

test("bare opencode-pi uses a cancellable read-only panel without discovery or CLI calls", async () => {
  const dir = mkdtempSync(join(tmpdir(), "opencode-pi-panel-"));
  const marker = join(dir, "cli-invoked");
  const binPath = join(dir, "opencode-panel.js");
  writeFileSync(
    binPath,
    `#!/usr/bin/env node\nrequire("node:fs").writeFileSync(${JSON.stringify(marker)}, "called");\nprocess.stdout.write("opencode v1.0.0");\n`,
    "utf8",
  );
  chmodSync(binPath, 0o755);
  const previousBin = process.env.OPENCODE_PI_BIN;
  const previousModels = process.env.OPENCODE_PI_MODELS;
  process.env.OPENCODE_PI_BIN = binPath;
  const modelIds = [
    "auto",
    "composer-2.5",
    "opencode/alice.smith",
    "Users/alice/project",
    "fake-model-key",
    "provider/fake-model-key/model",
    "fake-github-token",
    "my-secret-token",
    "bearer-abcdefghijklmnopqrstuvwxyz0123456789",
    "https://user:password@example.test/token",
    "user@example.test",
    "token_0123456789abcdef",
  ];
  const secretValues = [
    ...modelIds,
    binPath,
  ];
  process.env.OPENCODE_PI_MODELS = modelIds.join(",");

  try {
    const captured = panelOpenCodeCommand();
    await opencodePiExtension(captured.extension);
    const selections: { title: string; options: string[] }[] = [];
    const choices = ["Status (cached)", "Close"];
    await captured.command.handler("", {
      mode: "tui",
      hasUI: true,
      ui: {
        async select(title: string, options: string[]) {
          selections.push({ title, options });
          return title !== "opencode-pi (read-only)" && options.includes("Next") ? "Next" : choices.shift();
        },
        notify() {
          throw new Error("the read-only panel must not notify");
        },
      },
    });

    assert.ok(selections.length >= 4);
    assert.ok(selections[0]!.options.includes("Close"));
    assert.equal(existsSync(marker), false);
    const statusPanelText = JSON.stringify(selections);
    const detailText = selections.map(({ options }) => options[0]?.startsWith("• ") ? options[0].slice(2) : "").join("");
    assert.match(detailText, /Model discovery: configured\/skipped/);
    assert.match(statusPanelText, new RegExp(`Registered models: ${modelIds.length}`));
    for (const modelId of modelIds) assert.equal(statusPanelText.includes(modelId), false);
    for (const secret of secretValues) assert.equal(statusPanelText.includes(secret), false);

    const configSelections: { title: string; options: string[] }[] = [];
    const configChoices = ["Configuration (environment presence)", "Close"];
    await captured.command.handler("", {
      mode: "tui",
      hasUI: true,
      ui: {
        async select(title: string, options: string[]) {
          configSelections.push({ title, options });
          return title !== "opencode-pi (read-only)" && options.includes("Next") ? "Next" : configChoices.shift();
        },
      },
    });
    const configPanelText = JSON.stringify(configSelections);
    assert.match(configPanelText, /OPENCODE_PI_BIN: set/);
    assert.match(configPanelText, /OPENCODE_PI_MODELS: set/);
    for (const secret of secretValues) assert.equal(configPanelText.includes(secret), false);
  } finally {
    // The background startup check reads OPENCODE_PI_BIN and OPENCODE_PI_MODELS
    // when it runs; let it finish before they are restored, or its model
    // discovery lands in a later test's fake binary.
    await whenStartupChecked();
    clearApiProviders();
    restoreEnv("OPENCODE_PI_BIN", previousBin);
    restoreEnv("OPENCODE_PI_MODELS", previousModels);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("opencode-pi panel hides configured model IDs, supports cancellation, and preserves non-TUI fallback", async () => {
  const previousBin = process.env.OPENCODE_PI_BIN;
  const previousModels = process.env.OPENCODE_PI_MODELS;
  process.env.OPENCODE_PI_BIN = "/tmp/opencode-panel-secret-bin";
  const modelIds = [
    "auto",
    "composer-2.5",
    "opencode/alice.smith",
    "Users/alice/project",
    "fake-model-key",
    "provider/fake-model-key/model",
    "fake-github-token",
    "my-secret-token",
    "bearer-abcdefghijklmnopqrstuvwxyz0123456789",
    "https://user:password@example.test/token",
    "user@example.test",
    "token_0123456789abcdef",
  ];
  process.env.OPENCODE_PI_MODELS = modelIds.join(",");

  try {
    const captured = panelOpenCodeCommand();
    await opencodePiExtension(captured.extension);

    let calls = 0;
    await captured.command.handler("", {
      mode: "tui",
      hasUI: true,
      ui: {
        async select() {
          calls += 1;
          return undefined;
        },
        notify() {
          throw new Error("cancelled panel must not notify");
        },
      },
    });
    assert.equal(calls, 1);

    const selections: { title: string; options: string[] }[] = [];
    const choices = ["Models (cached)", "Close"];
    await captured.command.handler("", {
      mode: "tui",
      hasUI: true,
      ui: {
        async select(title: string, options: string[]) {
          selections.push({ title, options });
          return title !== "opencode-pi (read-only)" && options.includes("Next") ? "Next" : choices.shift();
        },
      },
    });
    const panelText = JSON.stringify(selections);
    assert.match(panelText, new RegExp(`Registered models: ${modelIds.length}`));
    assert.match(selections.map(({ options }) => options[0]?.startsWith("• ") ? options[0].slice(2) : "").join(""), /IDs hidden to avoid exposing configured values/);
    for (const modelId of modelIds) assert.equal(panelText.includes(modelId), false);

    const explicitNotifications: string[] = [];
    let explicitSelectCalls = 0;
    await captured.command.handler("help", {
      mode: "tui",
      hasUI: true,
      ui: {
        async select() {
          explicitSelectCalls += 1;
          throw new Error("explicit subcommands must not open the panel");
        },
        notify(message: string) {
          explicitNotifications.push(message);
        },
      },
    });
    assert.equal(explicitSelectCalls, 0);
    assert.ok(explicitNotifications.some((message) => message.includes("Usage: /opencode-pi")));

    const notifications: string[] = [];
    calls = 0;
    for (const mode of ["tui", "print"]) {
      await captured.command.handler("", {
        mode,
        hasUI: false,
        ui: {
          async select() {
            calls += 1;
            throw new Error("a context without UI must not select");
          },
          notify(message: string) {
            notifications.push(message);
          },
        },
      });
    }
    assert.equal(calls, 0);
    assert.ok(notifications.length > 0);
  } finally {
    clearApiProviders();
    restoreEnv("OPENCODE_PI_BIN", previousBin);
    restoreEnv("OPENCODE_PI_MODELS", previousModels);
  }
});

test("opencode-pi subcommands send all their lines as one notification", async () => {
  const previousBin = process.env.OPENCODE_PI_BIN;
  const previousModels = process.env.OPENCODE_PI_MODELS;
  process.env.OPENCODE_PI_BIN = join(tmpdir(), "opencode-pi-missing-bin");
  process.env.OPENCODE_PI_MODELS = "opencode/model-a,opencode/model-b";

  try {
    const captured = panelOpenCodeCommand();
    await opencodePiExtension(captured.extension);
    const expected: Record<string, RegExp[]> = {
      status: [/^Provider: /, /opencode\/model-a/, /opencode\/model-b/],
      models: [/opencode\/model-a/, /opencode\/model-b/, /Override with OPENCODE_PI_MODELS/],
      test: [/^Run: pi -p /, /OpenCode check: /],
      help: [/^Usage: \/opencode-pi/, /OPENCODE_PI_STREAM=0/, /OPENCODE_PI_TOOL_RESCUES=0/],
      update: [/^opencode-pi: refreshed 2 model\(s\)\. .*Discovery issue: /, /Registered models: 2/],
    };
    for (const [sub, patterns] of Object.entries(expected)) {
      const notifications: RecordedNotification[] = [];
      await captured.command.handler(sub, {
        mode: "tui",
        hasUI: true,
        ui: {
          notify(message: string, level?: string) {
            notifications.push({ message, level });
          },
        },
      });
      assert.equal(notifications.length, 1, sub);
      assert.equal(notifications[0].level, "info", sub);
      for (const pattern of patterns) assert.match(notifications[0].message, new RegExp(pattern, "m"), sub);
    }
  } finally {
    restoreEnv("OPENCODE_PI_BIN", previousBin);
    restoreEnv("OPENCODE_PI_MODELS", previousModels);
  }
});

// `OpenCode installed:` reports on the command, not on the whole identity: a
// resolved shim can end in a bare interpreter name that only PATH can resolve.
test("opencode-pi status reports a bare command as resolved through PATH", async () => {
  const previousBin = process.env.OPENCODE_PI_BIN;
  const previousModels = process.env.OPENCODE_PI_MODELS;
  const dir = mkdtempSync(join(tmpdir(), "opencode-pi-status-bare-"));
  try {
    const shim = join(dir, "opencode.cmd");
    // No `node.exe` beside the shim, so the resolution keeps the bare `node`.
    writeFileSync(shim, '"%dp0%\\node.exe" "%dp0%\\cli.js" %*\r\n');
    writeFileSync(join(dir, "cli.js"), "");
    process.env.OPENCODE_PI_BIN = shim;
    process.env.OPENCODE_PI_MODELS = "opencode/model-a";

    const captured = panelOpenCodeCommand();
    await opencodePiExtension(captured.extension);
    const notifications: string[] = [];
    await captured.command.handler("status", {
      mode: "tui",
      hasUI: true,
      ui: {
        notify(message: string) {
          notifications.push(message);
        },
      },
    });

    assert.match(
      notifications.join("\n"),
      /^OpenCode installed: check PATH with \/opencode-pi test$/m,
    );
  } finally {
    await whenStartupChecked();
    restoreEnv("OPENCODE_PI_BIN", previousBin);
    restoreEnv("OPENCODE_PI_MODELS", previousModels);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("opencode-pi keeps informational rows in detail and supports Back, another section, Close, and Escape", async () => {
  const previousModels = process.env.OPENCODE_PI_MODELS;
  process.env.OPENCODE_PI_MODELS = "custom-panel-model";

  try {
    const captured = panelOpenCodeCommand();
    await opencodePiExtension(captured.extension);
    const selections: { title: string; options: string[] }[] = [];
    const topChoices = ["Status (cached)", "Configuration (environment presence)"];
    let statusDetailVisits = 0;

    await captured.command.handler("", {
      mode: "tui",
      hasUI: true,
      ui: {
        async select(title: string, options: string[]) {
          selections.push({ title, options });
          if (title === "opencode-pi (read-only)") return topChoices.shift();
          if (title.startsWith("OpenCode CLI status (cached) (")) {
            if (statusDetailVisits++ === 0) return options[0];
            return "Back";
          }
          if (title.startsWith("opencode-pi configuration (")) return "Close";
          throw new Error(`unexpected panel ${title}`);
        },
      },
    });

    assert.deepEqual(selections.map(({ title }) => title), [
      "opencode-pi (read-only)",
      "OpenCode CLI status (cached) (1/3)",
      "OpenCode CLI status (cached) (1/3)",
      "opencode-pi (read-only)",
      "opencode-pi configuration (1/4)",
    ]);
    assert.ok(selections[1]!.options.includes("Back"));
    assert.ok(selections[1]!.options.includes("Close"));
    assert.ok(selections[2]!.options.includes("Back"));
    assert.ok(selections[4]!.options.includes("Back"));
    assert.ok(selections[4]!.options.includes("Close"));

    const escapedSelections: { title: string; options: string[] }[] = [];
    await captured.command.handler("", {
      mode: "tui",
      hasUI: true,
      ui: {
        async select(title: string, options: string[]) {
          escapedSelections.push({ title, options });
          return title === "opencode-pi (read-only)" ? "Models (cached)" : undefined;
        },
      },
    });
    assert.deepEqual(escapedSelections.map(({ title }) => title), [
      "opencode-pi (read-only)",
      "OpenCode models (cached) (1/3)",
    ]);
    assert.ok(escapedSelections[1]!.options.includes("Back"));
    assert.ok(escapedSelections[1]!.options.includes("Close"));
  } finally {
    // The background startup check reads OPENCODE_PI_BIN and OPENCODE_PI_MODELS
    // when it runs; let it finish before they are restored, or its model
    // discovery lands in a later test's fake binary.
    await whenStartupChecked();
    clearApiProviders();
    restoreEnv("OPENCODE_PI_MODELS", previousModels);
  }
});

// A Pi 1.x provider context: the prompt and the tool declarations live in the
// leading transcript system message, and `context.tools` / `context.systemPrompt`
// are absent (#140).
function transcriptContext(options: {
  systemPrompt?: string;
  tools?: string[];
  messages?: unknown[];
} = {}): Context {
  const tools = (options.tools ?? []).map((name) => ({
    name,
    description: `${name} tool`,
    parameters: {},
  }));
  return {
    messages: [
      {
        role: "system",
        content: options.systemPrompt ?? "",
        ...(tools.length > 0 ? { toolsAdded: tools } : {}),
        timestamp: 0,
      },
      ...(options.messages ?? []),
    ],
  } as unknown as Context;
}

test("normalizeContent tolerates null, string, object, and array payloads", () => {
  assert.deepEqual(normalizeContent(null), []);
  assert.deepEqual(normalizeContent(undefined), []);
  assert.deepEqual(normalizeContent(42), []);
  assert.deepEqual(normalizeContent("hello"), [
    { type: "text", text: "hello" },
  ]);
  assert.deepEqual(normalizeContent({ type: "text", text: "hi" }), [
    { type: "text", text: "hi" },
  ]);
  assert.deepEqual(normalizeContent([null, { type: "text", text: "hi" }]), [
    { type: "text", text: "hi" },
  ]);
});

test("conversationMessages drops the Pi 1.x system messages", () => {
  const messages = transcriptContext({
    systemPrompt: "prompt",
    tools: ["read"],
    messages: [{ role: "user", content: "hello", timestamp: 1 }],
  }).messages;

  assert.deepEqual(conversationMessages(messages), [
    { role: "user", content: "hello", timestamp: 1 },
  ]);
});

test("resolveTurnTools reads the declarations from the transcript", () => {
  assert.deepEqual(
    resolveTurnTools(transcriptContext({ tools: ["read", "bash"] })).map(
      (tool) => tool.name,
    ),
    ["read", "bash"],
  );

  // A later system message removes a tool by name.
  const withRemoval = transcriptContext({ tools: ["read", "bash"] });
  (withRemoval.messages as unknown[]).push({
    role: "system",
    content: "",
    toolsRemoved: [{ name: "bash" }],
    timestamp: 1,
  });
  assert.deepEqual(
    resolveTurnTools(withRemoval).map((tool) => tool.name),
    ["read"],
  );
});

test("resolveTurnTools falls back to the legacy context tools", () => {
  assert.deepEqual(
    resolveTurnTools(fakeContext(["read"])).map((tool) => tool.name),
    ["read"],
  );
  assert.deepEqual(resolveTurnTools({ messages: [] }), []);
});

test("resolveTurnSystemPrompt reads the prompt from the transcript", () => {
  assert.equal(
    resolveTurnSystemPrompt(
      transcriptContext({ systemPrompt: "You are a helpful assistant." }),
    ),
    "You are a helpful assistant.",
  );

  // Later system messages append text and patch named sections.
  const withSections = transcriptContext({ systemPrompt: "base" });
  (withSections.messages as unknown[]).push({
    role: "system",
    content: "extra",
    sections: { "output-style": "concise" },
    timestamp: 1,
  });
  assert.equal(
    resolveTurnSystemPrompt(withSections),
    "base\n\nextra\n\nconcise",
  );

  // Pi 0.x keeps the prompt on the context.
  assert.equal(
    resolveTurnSystemPrompt({
      systemPrompt: "legacy prompt",
      messages: [],
    }),
    "legacy prompt",
  );
});

test("streamOpenCode sends the Pi 1.x tool list and system prompt", async () => {
  const captureDir = mkdtempSync(join(tmpdir(), "opencode-pi-capture-"));
  const capturePath = join(captureDir, "invocations.jsonl");
  try {
    const message = await withFakeOpenCode(
      sessionFakeScript(capturePath, "ses-transcript-1"),
      () =>
        streamOpenCode(
          fakeModel(),
          transcriptContext({
            systemPrompt: "You are a helpful assistant.",
            tools: ["read"],
          }),
        ).result(),
    );

    assert.equal(message.stopReason, "stop");
    const stdin = readInvocations(capturePath)[0]?.stdin ?? "";
    assert.match(stdin, /# Pi system prompt/);
    assert.match(stdin, /You are a helpful assistant\./);
    assert.match(stdin, /"name": "read"/);
    assert.equal(stdin.includes("No Pi tools are available"), false);
    // The system prompt is rendered once, not duplicated into the transcript.
    assert.equal(
      stdin.split("You are a helpful assistant.").length - 1,
      1,
    );
  } finally {
    rmSync(captureDir, { recursive: true, force: true });
  }
});

test("streamOpenCode allows tools declared only in the Pi 1.x transcript", async () => {
  const marker =
    '<pi_tool_call>{"name":"read","arguments":{"path":"README.md"}}</pi_tool_call>';
  const events = await collectStreamEvents(
    fakeEventScript([{ type: "text", part: { text: marker } }]),
    transcriptContext({ tools: ["read"] }),
  );

  assert.deepEqual(
    events.map((event) => event.type),
    ["start", "toolcall_start", "toolcall_delta", "toolcall_end", "done"],
  );
});

test("streamOpenCode survives messages with null or non-array content", async () => {
  const message = await withFakeOpenCode(
    fakeEventScript([{ type: "text", part: { text: "ok" } }]),
    () =>
      streamOpenCode(fakeModel(), {
        messages: [
          { role: "user", content: null, timestamp: 1 },
          { role: "assistant", content: "plain string", timestamp: 2 },
          {
            role: "user",
            content: { type: "text", text: "single object" },
            timestamp: 3,
          },
        ],
      } as unknown as Context).result(),
  );

  assert.equal(message.stopReason, "stop");
});

// Binary resolution must behave like a shell. `spawn("opencode")` cannot run the
// npm `.cmd` shim on Windows, so the default resolver follows the shim to the
// executable it calls instead of handing a batch file to `spawn()`.
test("resolveOpencodeBinary prefers OPENCODE_PI_BIN and trims it", () => {
  assert.equal(
    resolveOpencodeBinary({ OPENCODE_PI_BIN: "  C:\\tools\\opencode.exe  " }, "win32", () => false),
    "C:\\tools\\opencode.exe",
  );
});

test("resolveOpencodeBinary follows a configured batch shim instead of returning it", () => {
  const prefix = mkdtempSync(join(tmpdir(), "opencode-pi-configured-shim-"));
  const shim = join(prefix, "opencode.cmd");
  const target = join(prefix, "node_modules", "@opencode", "cli", "bin", "opencode.exe");
  try {
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, "");
    writeFileSync(
      shim,
      [
        "@ECHO off",
        "GOTO start",
        ":find_dp0",
        "SET dp0=%~dp0",
        "EXIT /b",
        ":start",
        "SETLOCAL",
        "CALL :find_dp0",
        '"%dp0%\\node_modules\\@opencode\\cli\\bin\\opencode.exe"   %*',
        "",
      ].join("\r\n"),
    );

    assert.equal(resolveOpencodeBinary({ OPENCODE_PI_BIN: shim }, "win32"), target);
  } finally {
    rmSync(prefix, { recursive: true, force: true });
  }
});

test("resolveOpencodeBinary keeps a configured shim it cannot follow", () => {
  const prefix = mkdtempSync(join(tmpdir(), "opencode-pi-configured-broken-"));
  const shim = join(prefix, "opencode.cmd");
  try {
    writeFileSync(shim, "@ECHO off\r\nnode something-else.js %*\r\n");

    assert.equal(resolveOpencodeBinary({ OPENCODE_PI_BIN: shim }, "win32"), shim);
  } finally {
    rmSync(prefix, { recursive: true, force: true });
  }
});

test("resolveOpencodeBinary returns the bare command off Windows", () => {
  assert.equal(resolveOpencodeBinary({ PATH: "/usr/local/bin" }, "linux", () => true), "opencode");
});

test("resolveOpencodeBinary walks PATH in order and probes each PATHEXT extension", () => {
  const probes: string[] = [];
  const shimDir = "C:\\Users\\me\\AppData\\Roaming\\npm";
  const bin = resolveOpencodeBinary(
    { PATH: `C:\\empty;${shimDir}`, PATHEXT: ".COM;.EXE;.BAT;.CMD" },
    "win32",
    (candidate) => {
      probes.push(candidate);
      return candidate === join(shimDir, "opencode.EXE");
    },
  );
  assert.equal(bin, join(shimDir, "opencode.EXE"));
  assert.equal(probes[0], join("C:\\empty", "opencode.COM"));
  assert.deepEqual(probes.slice(-2), [
    join(shimDir, "opencode.COM"),
    join(shimDir, "opencode.EXE"),
  ]);
});

test("resolveOpencodeBinary never returns a batch file it cannot execute", () => {
  const bin = resolveOpencodeBinary(
    { PATH: "C:\\bin", PATHEXT: ".CMD" },
    "win32",
    (candidate) => candidate.toLowerCase().endsWith(".cmd"),
  );
  assert.equal(bin, "opencode");
});

test("resolveOpencodeBinary unwraps quoted PATH entries and skips empty ones", () => {
  const nodeDir = "C:\\Program Files\\nodejs";
  const bin = resolveOpencodeBinary(
    { PATH: `"";"${nodeDir}"`, PATHEXT: ".EXE" },
    "win32",
    (candidate) => candidate === join(nodeDir, "opencode.EXE"),
  );
  assert.equal(bin, join(nodeDir, "opencode.EXE"));
});

test("resolveOpencodeBinary follows an npm shim to the executable it calls", () => {
  const prefix = mkdtempSync(join(tmpdir(), "opencode-pi-shim-"));
  const shim = join(prefix, "opencode.cmd");
  const target = join(prefix, "node_modules", "@opencode", "cli", "bin", "opencode.exe");
  try {
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, "");
    writeFileSync(
      shim,
      [
        "@ECHO off",
        "GOTO start",
        ":find_dp0",
        "SET dp0=%~dp0",
        "EXIT /b",
        ":start",
        "SETLOCAL",
        "CALL :find_dp0",
        '"%dp0%\\node_modules\\@opencode\\cli\\bin\\opencode.exe"   %*',
        "",
      ].join("\r\n"),
    );

    const bin = resolveOpencodeBinary({ PATH: prefix, PATHEXT: ".cmd" }, "win32");

    assert.equal(bin, target);
    assert.equal(existsSync(bin), true);
  } finally {
    rmSync(prefix, { recursive: true, force: true });
  }
});

test("resolveOpencodeBinary falls back to the bare command when nothing exists", () => {
  assert.equal(
    resolveOpencodeBinary({ PATH: "C:\\bin", PATHEXT: ".CMD" }, "win32", () => false),
    "opencode",
  );
});

test("resolveOpencodeBinary falls back when the shim names a missing executable", () => {
  const prefix = mkdtempSync(join(tmpdir(), "opencode-pi-broken-shim-"));
  const shim = join(prefix, "opencode.cmd");
  try {
    writeFileSync(
      shim,
      '"%dp0%\\node_modules\\@opencode\\cli\\bin\\opencode.exe"   %*\r\n',
    );

    const bin = resolveOpencodeBinary({ PATH: prefix, PATHEXT: ".cmd" }, "win32");

    assert.equal(bin, "opencode");
  } finally {
    rmSync(prefix, { recursive: true, force: true });
  }
});

// A cmd-shim whose bin is a JavaScript file launches Node with the script, so a
// single executable path cannot express it: the resolver has to return the
// command plus the script argument.
test("resolveOpencodeCommand runs a shim that launches a JavaScript entrypoint", () => {
  const prefix = mkdtempSync(join(tmpdir(), "opencode-pi-js-shim-"));
  const shim = join(prefix, "opencode.cmd");
  const nodeExe = join(prefix, "node.exe");
  const script = join(prefix, "node_modules", "@opencode", "cli", "bin", "opencode.js");
  try {
    mkdirSync(dirname(script), { recursive: true });
    writeFileSync(script, "");
    writeFileSync(nodeExe, "");
    writeFileSync(
      shim,
      [
        "@ECHO OFF",
        "SETLOCAL",
        'SET "NODE_EXE=%~dp0\\node.exe"',
        'IF NOT EXIST "%NODE_EXE%" (',
        '  SET "NODE_EXE=node"',
        ")",
        'SET "CLI_JS=%~dp0\\node_modules\\@opencode\\cli\\bin\\opencode.js"',
        '"%NODE_EXE%" "%CLI_JS%" %*',
        "",
      ].join("\r\n"),
    );

    assert.deepEqual(resolveOpencodeCommand({ PATH: prefix, PATHEXT: ".cmd" }, "win32"), {
      command: nodeExe,
      args: [script],
    });
  } finally {
    rmSync(prefix, { recursive: true, force: true });
  }
});

// The legacy cmd-shim shape mentions `node.exe` in an IF EXIST guard before the
// line that actually runs the target. Reading the guard would hand Node's path to
// `spawn()` and start the wrong program.
test("resolveOpencodeCommand ignores a helper executable outside the invocation line", () => {
  const prefix = mkdtempSync(join(tmpdir(), "opencode-pi-helper-shim-"));
  const shim = join(prefix, "opencode.cmd");
  const nodeExe = join(prefix, "node.exe");
  const target = join(prefix, "node_modules", "@opencode", "cli", "bin", "opencode.exe");
  try {
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, "");
    writeFileSync(nodeExe, "");
    writeFileSync(
      shim,
      [
        "@ECHO OFF",
        'IF EXIST "%~dp0\\node.exe" (',
        '  SET "_prog=%~dp0\\node.exe"',
        ")",
        '"%dp0%\\node_modules\\@opencode\\cli\\bin\\opencode.exe" %*',
        "",
      ].join("\r\n"),
    );

    assert.deepEqual(resolveOpencodeCommand({ PATH: prefix, PATHEXT: ".cmd" }, "win32"), {
      command: target,
      args: [],
    });
  } finally {
    rmSync(prefix, { recursive: true, force: true });
  }
});

test("resolveOpencodeCommand falls back when a shim names a script that is missing", () => {
  const prefix = mkdtempSync(join(tmpdir(), "opencode-pi-missing-script-"));
  const shim = join(prefix, "opencode.cmd");
  try {
    writeFileSync(
      shim,
      '"%dp0%\\node.exe" "%dp0%\\node_modules\\@opencode\\cli\\bin\\opencode.js" %*\r\n',
    );

    assert.deepEqual(resolveOpencodeCommand({ PATH: prefix, PATHEXT: ".cmd" }, "win32"), {
      command: "opencode",
      args: [],
    });
  } finally {
    rmSync(prefix, { recursive: true, force: true });
  }
});

test("resolveOpencodeCommand reads the call past a cmd-shim endLocal prefix", () => {
  const prefix = mkdtempSync(join(tmpdir(), "opencode-pi-shim-endlocal-"));
  const shim = join(prefix, "opencode.cmd");
  try {
    // Copied byte for byte from the npm-installed Pi shim (`pi.cmd` in the npm
    // prefix), which is the cmd-shim variant that carries the PATHEXT reset on
    // the `endLocal` line only. The script path it names is the real one.
    const script = join(
      prefix,
      "node_modules",
      "@earendil-works",
      "pi-coding-agent",
      "dist",
      "bundle",
      "cli.js",
    );
    mkdirSync(dirname(script), { recursive: true });
    writeFileSync(script, "");
    writeFileSync(
      shim,
      [
        "@ECHO off",
        "GOTO start",
        ":find_dp0",
        "SET dp0=%~dp0",
        "EXIT /b",
        ":start",
        "SETLOCAL",
        "CALL :find_dp0",
        "",
        'IF EXIST "%dp0%\\node.exe" (',
        '  SET "_prog=%dp0%\\node.exe"',
        ") ELSE (",
        '  SET "_prog=node"',
        ")",
        "",
        'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & set PATHEXT=%PATHEXT:;.JS;=;% & "%_prog%"  "%dp0%\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\bundle\\cli.js" %*',
        "",
      ].join("\r\n"),
    );
    writeFileSync(join(prefix, "node.exe"), "");

    assert.deepEqual(resolveOpencodeCommand({ PATH: prefix, PATHEXT: ".cmd" }, "win32"), {
      command: join(prefix, "node.exe"),
      args: [script],
    });
  } finally {
    rmSync(prefix, { recursive: true, force: true });
  }
});

test("resolveOpencodeCommand skips a script extension instead of handing it to spawn", () => {
  const prefix = mkdtempSync(join(tmpdir(), "opencode-pi-ps1-"));
  try {
    writeFileSync(join(prefix, "opencode.PS1"), "");

    assert.deepEqual(resolveOpencodeCommand({ PATH: prefix, PATHEXT: ".PS1;.EXE" }, "win32"), {
      command: "opencode",
      args: [],
    });
  } finally {
    rmSync(prefix, { recursive: true, force: true });
  }
});

test("resolveOpencodeCommand keeps looking after a script extension", () => {
  const prefix = mkdtempSync(join(tmpdir(), "opencode-pi-ps1-then-cmd-"));
  const shim = join(prefix, "opencode.CMD");
  try {
    writeFileSync(join(prefix, "opencode.PS1"), "");
    writeFileSync(shim, '"%dp0%\\node.exe" "%dp0%\\cli.js" %*\r\n');
    writeFileSync(join(prefix, "node.exe"), "");
    writeFileSync(join(prefix, "cli.js"), "");

    assert.deepEqual(resolveOpencodeCommand({ PATH: prefix, PATHEXT: ".PS1;.CMD" }, "win32"), {
      command: join(prefix, "node.exe"),
      args: [join(prefix, "cli.js")],
    });
  } finally {
    rmSync(prefix, { recursive: true, force: true });
  }
});

test("resolveOpencodeCommand keeps a quoted path that contains an ampersand", () => {
  const root = mkdtempSync(join(tmpdir(), "opencode-pi-amp-"));
  const prefix = join(root, "A & B");
  const shim = join(prefix, "opencode.cmd");
  try {
    mkdirSync(prefix, { recursive: true });
    writeFileSync(shim, '"%dp0%\\node.exe" "%dp0%\\cli.js" %*\r\n');
    writeFileSync(join(prefix, "node.exe"), "");
    writeFileSync(join(prefix, "cli.js"), "");

    assert.deepEqual(resolveOpencodeCommand({ PATH: prefix, PATHEXT: ".cmd" }, "win32"), {
      command: join(prefix, "node.exe"),
      args: [join(prefix, "cli.js")],
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("resolveOpencodeCommand keeps a bare node when no interpreter file exists", () => {
  const prefix = mkdtempSync(join(tmpdir(), "opencode-pi-bare-node-"));
  const shim = join(prefix, "opencode.cmd");
  const script = join(prefix, "cli.js");
  try {
    writeFileSync(shim, '"%dp0%\\node.exe" "%dp0%\\cli.js" %*\r\n');
    writeFileSync(script, "");

    assert.deepEqual(resolveOpencodeCommand({ PATH: prefix, PATHEXT: ".cmd" }, "win32"), {
      command: "node",
      args: [script],
    });
  } finally {
    rmSync(prefix, { recursive: true, force: true });
  }
});

// `opencode-ai` 1.0.63 through 1.15.0 ship an extensionless `bin/opencode` with
// a node shebang, and the npm-installed shim calls `node` with that path.
test("resolveOpencodeCommand accepts an extensionless node script", () => {
  const prefix = mkdtempSync(join(tmpdir(), "opencode-pi-extensionless-"));
  const binDir = join(prefix, "node_modules", ".bin");
  const shim = join(binDir, "opencode.cmd");
  const script = join(prefix, "node_modules", "opencode-ai", "bin", "opencode");
  try {
    mkdirSync(dirname(script), { recursive: true });
    mkdirSync(binDir, { recursive: true });
    writeFileSync(script, "#!/usr/bin/env node\n");
    // Copied byte for byte from `node_modules/.bin/opencode.cmd` generated by
    // `npm install opencode-ai@1.15.0`; the target is extensionless and no
    // `node.exe` sits next to the shim, so it falls back to bare `node`.
    writeFileSync(
      shim,
      [
        "@ECHO off",
        "GOTO start",
        ":find_dp0",
        "SET dp0=%~dp0",
        "EXIT /b",
        ":start",
        "SETLOCAL",
        "CALL :find_dp0",
        "",
        'IF EXIST "%dp0%\\node.exe" (',
        '  SET "_prog=%dp0%\\node.exe"',
        ") ELSE (",
        '  SET "_prog=node"',
        ")",
        "",
        'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & set PATHEXT=%PATHEXT:;.JS;=;% & "%_prog%"  "%dp0%\\..\\opencode-ai\\bin\\opencode" %*',
        "",
      ].join("\r\n"),
    );

    assert.deepEqual(resolveOpencodeCommand({ PATH: binDir, PATHEXT: ".cmd" }, "win32"), {
      command: "node",
      args: [`${binDir}${sep}..${sep}opencode-ai${sep}bin${sep}opencode`],
    });
  } finally {
    rmSync(prefix, { recursive: true, force: true });
  }
});

// `node_modules\.bin\..\terser\bin\cli.js` would otherwise reach the status
// line, the suggested test command and the model-cache key with `..` in it.
test("resolveOpencodeBinary keeps a node shim's script in the identity", () => {
  const prefix = mkdtempSync(join(tmpdir(), "opencode-pi-identity-"));
  const shim = join(prefix, "opencode.cmd");
  try {
    writeFileSync(shim, '"%dp0%\\node.exe" "%dp0%\\cli.js" %*\r\n');
    writeFileSync(join(prefix, "node.exe"), "");
    writeFileSync(join(prefix, "cli.js"), "");

    assert.equal(
      resolveOpencodeBinary({ PATH: prefix, PATHEXT: ".cmd" }, "win32"),
      `${join(prefix, "node.exe")} ${join(prefix, "cli.js")}`,
    );
  } finally {
    rmSync(prefix, { recursive: true, force: true });
  }
});
