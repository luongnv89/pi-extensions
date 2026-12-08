import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import childProcess, { type ChildProcess } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type {
  Api,
  AssistantMessage,
  AssistantMessageEvent,
  Context,
  Model,
  SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { cleanupPiSessionState, streamOpenCode } from "./index.js";
import { stopOpenCodeServer } from "./server.js";

// Keep the model cache out of the real Pi agent directory.
process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "opencode-pi-agent-"));
delete process.env.OPENCODE_PI_STREAM;

const V2_VERSION = "opencode v2.4.3";
const TOOL_CALL = '<pi_tool_call>{"name":"read","arguments":{"path":"a.txt"}}</pi_tool_call>';
// The text `opencode run` rejects a permission ask with.
const CLI_REJECTION =
  "This non-interactive run cannot ask the user for permission, so the request was rejected. Continue without this action.";
const MESSAGE_ID = "msg_2513a744a001tA4yjEm9xgsDv6";

function fakeModel(overrides: Partial<Model<Api>> = {}): Model<Api> {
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
    ...overrides,
  };
}

const reasoningModel = () =>
  fakeModel({ reasoning: true, thinkingLevelMap: { high: "high", low: "low" } });

function fakeContext(toolNames: string[] = []): Context {
  return {
    messages: [{ role: "user", content: "hi", timestamp: 1 }],
    tools: toolNames.map((name) => ({
      name,
      description: `${name} tool`,
      parameters: {},
    })) as Context["tools"],
  };
}

function imageContext(): Context {
  return {
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "look" },
          { type: "image", mimeType: "image/png", data: Buffer.from("png").toString("base64") },
        ],
        timestamp: 1,
      },
    ],
  };
}

// Event builders with the payload shapes OpenCode 2.4.3 sends; the fake
// server fills in the session ID and location.
const ev = (type: string, data: Record<string, unknown> = {}) => ({ type, data });
const textDelta = (delta: string, ordinal = 0) =>
  ev("session.text.delta", { assistantMessageID: MESSAGE_ID, ordinal, delta });
const textEnded = (text: string, ordinal = 0) =>
  ev("session.text.ended", { assistantMessageID: MESSAGE_ID, ordinal, text });
const reasoningDelta = (delta: string) =>
  ev("session.reasoning.delta", { assistantMessageID: MESSAGE_ID, ordinal: 0, delta });
const reasoningEnded = (text: string) =>
  ev("session.reasoning.ended", { assistantMessageID: MESSAGE_ID, ordinal: 0, text, native: { reasoningField: "reasoning_content" } });
const stepEnded = (finish: string, tokens = { input: 23796, output: 4, reasoning: 0, cache: { read: 2816, write: 0 } }) =>
  ev("session.step.ended", { assistantMessageID: MESSAGE_ID, finish, rawFinish: finish, tokens, cost: 0 });
const toolInput = (id: string, name: string) =>
  ev("session.tool.input.started", { assistantMessageID: MESSAGE_ID, id, name });
const toolCalled = (id: string, input: unknown) =>
  ev("session.tool.called", { assistantMessageID: MESSAGE_ID, id, input, executed: false });
const toolSuccess = (id: string) =>
  ev("session.tool.success", { assistantMessageID: MESSAGE_ID, id, content: [{ type: "text", text: "ran" }], executed: true });
const toolFailed = (id: string, error: { type: string; message: string }) =>
  ev("session.tool.failed", { assistantMessageID: MESSAGE_ID, id, error, executed: false });
const permissionAsked = (id: string, callId: string) =>
  ev("permission.asked", { id, action: "read", resources: ["hello.txt"], save: ["*"], source: { type: "tool", messageID: MESSAGE_ID, id: callId } });
const executionFailed = (message: string) =>
  ev("session.execution.failed", { error: { type: "unknown", message } });
const executionInterrupted = (reason?: string) =>
  ev("session.execution.interrupted", reason === undefined ? {} : { reason });
const otherSession = (event: { type: string; data: Record<string, unknown> }) => ({
  ...event,
  data: { ...event.data, sessionID: "ses_daec6a746ffesQpgCyK0Z9QCmF" },
});

/** Text streamed as the given deltas, then finished. */
const streamedText = (deltas: string[]) => [...deltas.map((delta) => textDelta(delta)), textEnded(deltas.join(""))];

type FakeV2Config = {
  /** Appends one JSON line per server request, serve launch and CLI call. */
  capturePath?: string;
  /** Returned by POST /api/session. */
  sessionId?: string;
  /** Return POST /api/session 200 with no data.id. */
  omitSessionId?: boolean;
  /** Events replayed after each prompt; `{ waitFor: path }` pauses until the file exists. */
  events?: unknown[];
  /** Events replayed for an in-session native-tool correction. */
  correctionEvents?: unknown[];
  /** End with session.execution.succeeded (default true). */
  succeed?: boolean;
  /** Close every event stream after the events instead of finishing. */
  closeAfter?: boolean;
  /** Send server.connected on /api/event (default true). */
  connect?: boolean;
  /** 404 answers to GET /api/agent/pi-model before it loads. */
  agentMisses?: number;
  /** Status for GET /api/agent/pi-model, POST /api/session, permission reply or the prompt. */
  agentStatus?: number;
  sessionStatus?: number;
  permissionReplyStatus?: number;
  promptStatus?: number;
  /** Status for an in-session native-tool correction prompt before acceptance. */
  correctionPromptStatus?: number;
  /** JSON events printed by `opencode run`. */
  runEvents?: unknown[];
};

/**
 * A fake OpenCode v2 binary. `serve` speaks the subset of the v2 server API
 * the bridge uses: Basic auth, the readiness and session routes, and one
 * global SSE stream that starts with server.connected and carries
 * heartbeats. `run` prints `runEvents`, and `session delete` is recorded.
 */
function fakeV2(config: FakeV2Config = {}): string {
  return `const fs = require("node:fs");
const http = require("node:http");
const config = ${JSON.stringify({ ...config, events: config.events ?? streamedText(["hello"]) })};
const MESSAGE_ID = ${JSON.stringify(MESSAGE_ID)};
const record = (entry) => { if (config.capturePath) fs.appendFileSync(config.capturePath, JSON.stringify(entry) + "\\n"); };
const argv = process.argv.slice(2);
if (argv[0] === "session") { record({ cli: argv }); process.exit(0); }
if (argv[0] === "run") {
  record({ cli: argv });
  process.stdin.resume();
  process.stdin.on("end", () => {
    for (const event of config.runEvents || [{ type: "text", part: { text: "from run" } }]) {
      process.stdout.write(JSON.stringify({ sessionID: "ses-run", ...event }) + "\\n");
    }
  });
  return;
}
if (argv[0] !== "serve") process.exit(1);
record({ serve: argv });
// OpenCode 2.4.3 rejects the v1 flag.
if (argv.includes("--pure")) { console.error("ERROR  Unrecognized flag: --pure in command opencode serve"); process.exit(1); }
const auth = "Basic " + Buffer.from("opencode:" + process.env.OPENCODE_SERVER_PASSWORD).toString("base64");
const clients = new Set();
let n = 0;
const send = (event) => { for (const res of clients) res.write("data: " + JSON.stringify({ id: "evt_" + (++n), created: Date.now(), ...event }) + "\\n\\n"); };
const wait = (file) => new Promise((resolve) => { const check = () => fs.existsSync(file) ? resolve() : setTimeout(check, 5); check(); });
const json = (res, status, body) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
const replies = new Map();
let agentPolls = 0;
let prompts = 0;
http.createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => { body += chunk; });
  req.on("end", async () => {
    if (req.headers.authorization !== auth) return json(res, 401, { _tag: "UnauthorizedError", message: "Authentication required" });
    const url = new URL(req.url, "http://fake");
    const entry = { method: req.method, path: url.pathname, query: url.search, body: body ? JSON.parse(body) : undefined };
    record(entry);
    if (url.pathname === "/api/event") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (config.connect === false) { res.end(": heartbeat\\n\\n"); return; }
      clients.add(res);
      res.on("close", () => clients.delete(res));
      res.write("data: " + JSON.stringify({ id: "evt_0", type: "server.connected", data: { stream: "93ae89b0-6415-443a-b10e-74746d231c2e" } }) + "\\n\\n: heartbeat\\n\\n");
      return;
    }
    if (url.pathname === "/api/agent/pi-model") {
      if (config.agentStatus) return json(res, config.agentStatus, { _tag: "UnknownError", message: "boom" });
      if (agentPolls++ < (config.agentMisses || 0)) return json(res, 404, { _tag: "AgentNotFoundError", agentID: "pi-model", message: "Agent not found: pi-model" });
      return json(res, 200, { location: { directory: url.searchParams.get("location[directory]") }, data: { id: "pi-model", name: "pi-model", mode: "primary" } });
    }
    if (req.method === "POST" && url.pathname === "/api/session") {
      if (config.sessionStatus) return json(res, config.sessionStatus, { _tag: "RouteNotFound" });
      const data = { agent: entry.body.agent, model: entry.body.model, location: entry.body.location };
      if (!config.omitSessionId) data.id = config.sessionId || "ses_daec58c86ffeRbfmdW5HpJXtWc";
      return json(res, 200, { data });
    }
    const reply = url.pathname.match(/^\\/api\\/session\\/[^/]+\\/permission\\/([^/]+)\\/reply$/);
    if (reply) {
      const status = config.permissionReplyStatus ?? 204;
      if (status === 204) {
        res.writeHead(204);
        res.end();
      } else {
        json(res, status, { _tag: "PermissionReplyError", message: "permission reply failed" });
      }
      replies.get(reply[1])?.(entry.body);
      return;
    }
    if (/^\\/api\\/session\\/[^/]+\\/interrupt$/.test(url.pathname)) return json(res, 200, { interrupted: true });
    if (req.method === "DELETE" && url.pathname === "/api/debug/location") { res.writeHead(204); res.end(); return; }
    const prompt = url.pathname.match(/^\\/api\\/session\\/([^/]+)\\/prompt$/);
    if (!prompt) return json(res, 404, { _tag: "RouteNotFound" });
    const isCorrection = /You invoked OpenCode's native/.test(String(entry.body?.text ?? ""));
    if (isCorrection && config.correctionPromptStatus) {
      return json(res, config.correctionPromptStatus, { _tag: "UnknownError", message: "rescue rejected" });
    }
    if (config.promptStatus) return json(res, config.promptStatus, { _tag: "UnknownError", message: "rejected" });
    if (typeof entry.body?.text !== "string") return json(res, 400, { _tag: "InvalidRequestError", message: "Missing key\\n  at [\\"text\\"]", kind: "Payload" });
    const sessionID = prompt[1];
    const turn = prompts++;
    json(res, 200, { data: { id: "msg_user" + turn, sessionID, type: "user", payload: { text: entry.body.text }, delivery: "steer" } });
    const location = { directory: "/tmp/opencode-pi-fake" };
    const emit = (event) => send({ ...event, location, data: { sessionID, ...event.data } });
    emit({ type: "session.inbox.enqueued", data: { inboxID: "msg_user" + turn, item: { type: "user", payload: { text: entry.body.text }, delivery: "steer" } } });
    emit({ type: "session.execution.started" });
    emit({ type: "session.step.started", data: { agent: "pi-model", assistantMessageID: MESSAGE_ID, started: Date.now() } });
    const events = config.correctionEvents && /You invoked OpenCode's native/.test(entry.body.text)
      ? config.correctionEvents
      : config.events;
    for (const event of events) {
      if (event.waitFor) { await wait(event.waitFor); continue; }
      if (event.type !== "permission.asked") { emit(event); continue; }
      // Like OpenCode, the tool fails with the reply's message once the ask is rejected.
      const answer = new Promise((resolve) => replies.set(event.data.id, resolve));
      emit(event);
      const decision = await answer;
      emit({ type: "permission.replied", data: { requestID: event.data.id, reply: decision.decision } });
      const error = decision.message ? { type: "permission.rejected", message: decision.message } : { type: "aborted", message: "The user declined this tool call" };
      emit({ type: "session.tool.failed", data: { assistantMessageID: MESSAGE_ID, id: event.data.source.id, error, executed: false } });
    }
    if (config.closeAfter) { for (const client of clients) client.end(); return; }
    if (config.succeed !== false) emit({ type: "session.execution.succeeded" });
  });
}).listen(0, "127.0.0.1", function () {
  console.log("server listening on http://127.0.0.1:" + this.address().port);
});
`;
}

type Captured = {
  method?: string;
  path?: string;
  query?: string;
  body?: any;
  cli?: string[];
  serve?: string[];
};

function readCaptured(capturePath: string): Captured[] {
  if (!existsSync(capturePath)) return [];
  return readFileSync(capturePath, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

const prompts = (capturePath: string) =>
  readCaptured(capturePath).filter((entry) => entry.path?.endsWith("/prompt"));
const created = (capturePath: string) =>
  readCaptured(capturePath).filter((entry) => entry.method === "POST" && entry.path === "/api/session");
const runs = (capturePath: string) => readCaptured(capturePath).filter((entry) => entry.cli?.[0] === "run");

/** Wait for a fire-and-forget side effect to show up in the capture. */
async function waitForCapture(capturePath: string, match: (entry: Captured) => boolean): Promise<Captured> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const found = readCaptured(capturePath).find(match);
    if (found) return found;
    if (Date.now() > deadline) return assert.fail("the capture never matched");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

/**
 * Record every process the code under test spawns until the returned
 * function is called, which restores spawn and waits for them to exit. The
 * stopped fake server and a fire-and-forget `session delete` can otherwise
 * still be writing into a temp dir the test is removing.
 */
function trackSpawns(): () => Promise<void> {
  const original = childProcess.spawn;
  const children: ChildProcess[] = [];
  childProcess.spawn = ((...args: Parameters<typeof original>) => {
    const child = original(...args);
    children.push(child);
    return child;
  }) as typeof original;
  // Rebinds the named `spawn` export that index.ts and server.ts import.
  syncBuiltinESMExports();
  return async () => {
    childProcess.spawn = original;
    syncBuiltinESMExports();
    await Promise.all(children.map(exited));
  };
}

/** Resolves once `child` has exited, or after a bound if it never does. */
function exited(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    // A ref'd timer: the server child is unref()'d, so the loop could drain first.
    const timer = setTimeout(done, 10_000);
    function done() {
      clearTimeout(timer);
      resolve();
    }
    child.once("exit", done);
    child.once("error", done);
  });
}

async function withFakeOpenCode<T>(script: string, run: () => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "opencode-pi-fake-bin-"));
  const binPath = join(dir, "opencode-fake.js");
  writeFileSync(binPath, `#!/usr/bin/env node\nif (process.argv[2] === "--version") { process.stdout.write(${JSON.stringify(V2_VERSION)}); process.exit(0); }\n(() => {\n${script}\n})();\n`, "utf8");
  chmodSync(binPath, 0o755);

  const previousBin = process.env.OPENCODE_PI_BIN;
  process.env.OPENCODE_PI_BIN = binPath;
  const settled = trackSpawns();
  try {
    return await run();
  } finally {
    stopOpenCodeServer();
    await settled();
    restoreEnv("OPENCODE_PI_BIN", previousBin);
    rmSync(dir, { recursive: true, force: true });
  }
}

function withCapture<T>(run: (capturePath: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "opencode-pi-capture-"));
  return run(join(dir, "requests.jsonl")).finally(() => rmSync(dir, { recursive: true, force: true }));
}

async function collect(
  script: string,
  context: Context = fakeContext(),
  options?: SimpleStreamOptions,
  model: Model<Api> = fakeModel(),
): Promise<AssistantMessageEvent[]> {
  return withFakeOpenCode(script, async () => {
    const events: AssistantMessageEvent[] = [];
    for await (const event of streamOpenCode(model, context, options)) events.push(event);
    return events;
  });
}

function textDeltas(events: AssistantMessageEvent[]): string[] {
  return events.flatMap((event) => (event.type === "text_delta" ? [event.delta] : []));
}

function final(events: AssistantMessageEvent[]): AssistantMessage {
  const last = events.at(-1);
  if (last?.type === "done") return last.message;
  if (last?.type === "error") return last.error;
  return assert.fail(`expected done or error, got ${JSON.stringify(last)}`);
}

test("streamOpenCode streams OpenCode v2 text and reasoning deltas through the v2 server routes", async () => {
  const gateDir = mkdtempSync(join(tmpdir(), "opencode-pi-gate-"));
  const gate = join(gateDir, "first-delta-seen");
  try {
    await withCapture(async (capturePath) => {
      const events = await withFakeOpenCode(
        fakeV2({
          capturePath,
          agentMisses: 2,
          events: [
            otherSession(textDelta("not ours")),
            reasoningDelta("Plan"),
            reasoningDelta("."),
            reasoningEnded("Plan."),
            textDelta("Hel"),
            // The server holds the rest of the turn until Pi has seen a delta.
            { waitFor: gate },
            textDelta("lo"),
            textEnded("Hello!"),
            stepEnded("stop", { input: 4, output: 5, reasoning: 1, cache: { read: 0, write: 0 } }),
            ev("session.usage.updated", { cost: 0, tokens: { input: 4, output: 5, reasoning: 1, cache: { read: 0, write: 0 } } }),
          ],
        }),
        async () => {
          const seen: AssistantMessageEvent[] = [];
          for await (const event of streamOpenCode(reasoningModel(), fakeContext(), { reasoning: "high" })) {
            seen.push(event);
            if (event.type === "text_delta") writeFileSync(gate, "");
          }
          return seen;
        },
      );

      assert.deepEqual(
        events.map((event) => (event.type.endsWith("_delta") ? `${event.type}:${(event as { delta: string }).delta}` : event.type)),
        [
          "start",
          "thinking_start", "thinking_delta:Plan", "thinking_delta:.", "thinking_end",
          "text_start", "text_delta:Hel", "text_delta:lo", "text_delta:!", "text_end",
          "done",
        ],
      );
      const done = final(events);
      assert.equal(done.stopReason, "stop");
      assert.deepEqual(done.content, [
        { type: "thinking", thinking: "Plan." },
        { type: "text", text: "Hello!" },
      ]);
      assert.equal(done.usage.totalTokens, 10);

      const captured = readCaptured(capturePath);
      assert.deepEqual(captured.find((entry) => entry.serve)?.serve, ["serve", "--hostname", "127.0.0.1", "--port", "0"]);
      const agentPolls = captured.filter((entry) => entry.path === "/api/agent/pi-model");
      assert.equal(agentPolls.length, 3, "polls until the agent has loaded");
      const sessionAt = captured.findIndex((entry) => entry.method === "POST" && entry.path === "/api/session");
      const session = captured[sessionAt];
      const directory = session?.body.location.directory;
      assert.match(directory, /opencode-pi-/);
      assert.equal(agentPolls[0]?.query, `?location%5Bdirectory%5D=${encodeURIComponent(directory)}`);
      assert.ok(captured.indexOf(agentPolls[2]!) < sessionAt, "waits for the agent before creating the session");
      assert.deepEqual(session?.body, {
        agent: "pi-model",
        model: { id: "fake-free", providerID: "opencode", variant: "high" },
        location: { directory },
      });
      const [prompt] = prompts(capturePath);
      assert.equal(prompt?.path, "/api/session/ses_daec58c86ffeRbfmdW5HpJXtWc/prompt");
      assert.deepEqual(Object.keys(prompt?.body ?? {}), ["text"]);
      assert.match(prompt?.body.text, /# Pi\/OpenCode bridge instructions/);
      assert.equal(runs(capturePath).length, 0, "opencode run is not used");
    });
  } finally {
    rmSync(gateDir, { recursive: true, force: true });
  }
});

test("streamOpenCode leaves OpenCode v2 reasoning out when Pi asks for no thinking, like opencode run", async () => {
  await withCapture(async (capturePath) => {
    const events = await collect(
      fakeV2({ capturePath, events: [reasoningDelta("hidden"), reasoningEnded("hidden"), ...streamedText(["answer"])] }),
      fakeContext(),
      undefined,
      reasoningModel(),
    );
    const done = final(events);
    assert.equal(done.stopReason, "stop");
    assert.deepEqual(done.content, [{ type: "text", text: "answer" }]);
    assert.ok(!events.some((event) => event.type.startsWith("thinking")));
    assert.deepEqual(created(capturePath)[0]?.body.model, { id: "fake-free", providerID: "opencode" });
  });
});

test("streamOpenCode fills in OpenCode v2 text that only arrives with text.ended", async () => {
  const events = await collect(fakeV2({ events: [textDelta("par"), textEnded("partial ending"), textEnded('ünïcode "q" <b>', 1)] }));
  assert.deepEqual(textDeltas(events), ["par", "tial ending", 'ünïcode "q" <b>']);
  assert.deepEqual(final(events).content, [
    { type: "text", text: "partial ending" },
    { type: "text", text: 'ünïcode "q" <b>' },
  ]);
});

test("streamOpenCode never streams raw OpenCode v2 tool-call markers into Pi", async () => {
  const reply = `Reading it.\n${TOOL_CALL}`;
  // Five-character deltas cut the marker in several places.
  const deltas = reply.match(/[\s\S]{1,5}/g)!;
  const events = await collect(fakeV2({ events: streamedText(deltas) }), fakeContext(["read"]));

  assert.ok(textDeltas(events).every((delta) => !delta.includes("<")), JSON.stringify(textDeltas(events)));
  const done = final(events);
  assert.equal(done.stopReason, "toolUse");
  assert.deepEqual(
    done.content.map((block) => (block.type === "toolCall" ? { name: block.name, arguments: block.arguments } : block)),
    [
      { type: "text", text: "Reading it.\n" },
      { name: "read", arguments: { path: "a.txt" } },
    ],
  );
});

test("streamOpenCode rejects an OpenCode v2 permission ask with the opencode run refusal, which is no tool use", async () => {
  await withCapture(async (capturePath) => {
    const events = await collect(
      fakeV2({
        capturePath,
        events: [
          toolInput("call_6f890b91bd0d473a9e7ffe07", "read"),
          toolCalled("call_6f890b91bd0d473a9e7ffe07", { path: "hello.txt" }),
          permissionAsked("per_2513a7a5b001y88QKqd7Bt1DxX", "call_6f890b91bd0d473a9e7ffe07"),
          stepEnded("tool-calls"),
          ...streamedText([TOOL_CALL]),
          stepEnded("stop"),
        ],
      }),
      fakeContext(["read"]),
    );
    const done = final(events);
    assert.equal(done.stopReason, "toolUse", done.errorMessage);
    assert.deepEqual(
      done.content.flatMap((block) => (block.type === "toolCall" ? [block.name] : [])),
      ["read"],
    );
    const replies = readCaptured(capturePath).filter((entry) => entry.path?.endsWith("/reply"));
    assert.deepEqual(replies.map((entry) => [entry.path, entry.body]), [
      [
        "/api/session/ses_daec58c86ffeRbfmdW5HpJXtWc/permission/per_2513a7a5b001y88QKqd7Bt1DxX/reply",
        { decision: "reject", message: CLI_REJECTION },
      ],
    ]);
    assert.equal(prompts(capturePath).length, 1, "a refused tool needs no correction");
  });
});

test("streamOpenCode fails an OpenCode v2 turn whose native tool executed", async () => {
  await withCapture(async (capturePath) => {
    const events = await collect(
      fakeV2({ capturePath, events: [toolInput("call_1", "read"), toolCalled("call_1", { path: "a.txt" }), toolSuccess("call_1"), ...streamedText(["done"])] }),
    );
    const error = final(events);
    assert.equal(error.stopReason, "error");
    assert.match(error.errorMessage ?? "", /disabled native tool \("read"\)/);
    assert.equal(prompts(capturePath).length, 1, "an executed tool is never rescued");
  });
});

test("streamOpenCode rescues an unexecuted OpenCode v2 native tool in the same server session", async () => {
  await withCapture(async (capturePath) => {
    const events = await collect(
      fakeV2({
        capturePath,
        events: [toolInput("call_1", "bash"), toolFailed("call_1", { type: "unknown", message: "Tool bash is disabled" })],
        correctionEvents: streamedText(["rescued ", "plain text answer"]),
      }),
    );
    const done = final(events);
    assert.equal(done.stopReason, "stop", done.errorMessage);
    assert.deepEqual(done.content, [{ type: "text", text: "rescued plain text answer" }]);
    const [first, second] = prompts(capturePath);
    assert.equal(prompts(capturePath).length, 2, "initial turn plus one correction");
    assert.equal(second?.path, first?.path, "the correction continues the same session");
    assert.match(second?.body.text, /native "bash" tool/);
    assert.equal(created(capturePath).length, 1);
    assert.equal(runs(capturePath).length, 0);
    assert.equal(readCaptured(capturePath).filter((entry) => entry.serve).length, 1, "the correction reuses the v2 server");
  });
});

test("streamOpenCode reports a failed OpenCode v2 execution", async () => {
  const events = await collect(fakeV2({ events: [executionFailed("rate limited")], succeed: false }));
  const error = final(events);
  assert.equal(error.stopReason, "error");
  assert.equal(error.errorMessage, "rate limited");
});

test("streamOpenCode interrupts the OpenCode v2 session when Pi aborts mid-turn", async () => {
  await withCapture(async (capturePath) => {
    const controller = new AbortController();
    const events = await withFakeOpenCode(
      fakeV2({ capturePath, sessionId: "ses_abort", events: [textDelta("partial")], succeed: false }),
      async () => {
        const seen: AssistantMessageEvent[] = [];
        for await (const event of streamOpenCode(fakeModel(), fakeContext(), { signal: controller.signal })) {
          seen.push(event);
          if (event.type === "text_delta") controller.abort();
        }
        return seen;
      },
    );
    const error = final(events);
    assert.equal(error.stopReason, "aborted");
    assert.equal(error.errorMessage, "Request was aborted");
    assert.deepEqual(error.content, [{ type: "text", text: "partial" }]);
    assert.ok(readCaptured(capturePath).some((entry) => entry.path === "/api/session/ses_abort/interrupt"));
    assert.equal(runs(capturePath).length, 0, "an aborted turn never falls back");
  });
});

test("streamOpenCode rethrows an OpenCode v2 failure after the prompt was accepted", async () => {
  await withCapture(async (capturePath) => {
    const events = await collect(fakeV2({ capturePath, events: [textDelta("half")], closeAfter: true }));
    const error = final(events);
    assert.equal(error.stopReason, "error");
    assert.equal(error.errorMessage, "OpenCode event stream ended before the turn finished");
    assert.equal(runs(capturePath).length, 0);
  });
});

test("streamOpenCode bounds an OpenCode v2 turn that is still waiting for the agent and never falls back", async () => {
  await withCapture(async (capturePath) => {
    const message = await withFakeOpenCode(fakeV2({ capturePath, agentMisses: 1_000_000 }), () =>
      streamOpenCode(fakeModel(), fakeContext(), { timeoutMs: 300 }).result(),
    );
    assert.equal(message.stopReason, "error");
    assert.equal(message.errorMessage, "opencode timed out after 300ms");
    assert.equal(created(capturePath).length, 0);
    assert.equal(runs(capturePath).length, 0);
  });
});

// Each case fails before the server accepts the prompt, so the turn runs
// through `opencode run --standalone`, and so does every later turn.
const fallbackCases: [string, FakeV2Config][] = [
  ["the event stream never connects", { connect: false }],
  ["the agent check fails", { agentStatus: 500 }],
  ["session creation is not found", { sessionStatus: 404 }],
  ["the prompt is rejected", { promptStatus: 400 }],
  ["the agent is not found yet", { events: [executionFailed('Agent not found: "pi-model"')], succeed: false }],
];

for (const [name, config] of fallbackCases) {
  test(`streamOpenCode falls back to opencode run when ${name}`, async () => {
    await withCapture(async (capturePath) => {
      await withFakeOpenCode(fakeV2({ capturePath, ...config }), async () => {
        for (const turn of [1, 2]) {
          const message = await streamOpenCode(fakeModel(), fakeContext()).result();
          assert.equal(message.stopReason, "stop", message.errorMessage);
          assert.deepEqual(message.content, [{ type: "text", text: "from run" }], `turn ${turn}`);
        }
      });
      const [first, second] = runs(capturePath);
      assert.equal(runs(capturePath).length, 2);
      assert.ok(first?.cli?.includes("--standalone"));
      assert.ok(!first?.cli?.includes("--session"), "the fallback starts a fresh session");
      assert.ok(second?.cli?.includes("--standalone"));
      assert.equal(
        readCaptured(capturePath).filter((entry) => entry.path === "/api/event").length,
        1,
        "later turns skip the server",
      );
    });
  });
}

test("streamOpenCode deletes the OpenCode v2 session it created before falling back", async () => {
  await withCapture(async (capturePath) => {
    await withFakeOpenCode(fakeV2({ capturePath, sessionId: "ses_orphan", promptStatus: 400 }), async () => {
      const message = await streamOpenCode(fakeModel(), fakeContext()).result();
      assert.equal(message.stopReason, "stop", message.errorMessage);
    });
    const deleted = await waitForCapture(capturePath, (entry) => entry.cli?.[0] === "session");
    assert.deepEqual(deleted.cli, ["session", "delete", "ses_orphan"]);
  });
});

test("streamOpenCode continues an OpenCode v2 server session with the same variant on the server", async () => {
  await withCapture(async (capturePath) => {
    const sessionId = "pi-session-v2-server";
    const first: Context = { messages: [{ role: "user", content: "first question", timestamp: 1 }] };
    await withFakeOpenCode(fakeV2({ capturePath, sessionId: "ses_reused" }), async () => {
      try {
        const one = await streamOpenCode(reasoningModel(), first, { sessionId, reasoning: "high" }).result();
        assert.equal(one.stopReason, "stop", one.errorMessage);
        const second: Context = { messages: [...first.messages, one, { role: "user", content: "second question", timestamp: 3 }] };
        const two = await streamOpenCode(reasoningModel(), second, { sessionId, reasoning: "high" }).result();
        assert.equal(two.stopReason, "stop", two.errorMessage);
      } finally {
        await cleanupPiSessionState(sessionId);
      }
    });
    assert.equal(created(capturePath).length, 1);
    const [one, two] = prompts(capturePath);
    assert.equal(two?.path, "/api/session/ses_reused/prompt");
    assert.equal(one?.path, two?.path);
    assert.match(two?.body.text, /# Continued Pi\/OpenCode bridge turn/);
    assert.doesNotMatch(two?.body.text, /first question/);
    assert.equal(runs(capturePath).length, 0);
    assert.equal(readCaptured(capturePath).filter((entry) => entry.serve).length, 1, "both turns use one v2 server");
    // Teardown evicts the directory from the server.
    const directory = created(capturePath)[0]?.body.location.directory;
    assert.ok(
      readCaptured(capturePath).some(
        (entry) =>
          entry.method === "DELETE" &&
          entry.path === "/api/debug/location" &&
          entry.query === `?location%5Bdirectory%5D=${encodeURIComponent(directory)}`,
      ),
    );
  });
});

test("streamOpenCode keeps an OpenCode v2 session on opencode run once the variant changes", async () => {
  await withCapture(async (capturePath) => {
    const sessionId = "pi-session-v2-variant";
    const first: Context = { messages: [{ role: "user", content: "first question", timestamp: 1 }] };
    await withFakeOpenCode(fakeV2({ capturePath, sessionId: "ses_variant" }), async () => {
      try {
        const one = await streamOpenCode(reasoningModel(), first, { sessionId, reasoning: "high" }).result();
        assert.equal(one.stopReason, "stop", one.errorMessage);
        const second: Context = { messages: [...first.messages, one, { role: "user", content: "second question", timestamp: 3 }] };
        const two = await streamOpenCode(reasoningModel(), second, { sessionId, reasoning: "low" }).result();
        assert.equal(two.stopReason, "stop", two.errorMessage);
      } finally {
        await cleanupPiSessionState(sessionId);
      }
    });
    assert.equal(prompts(capturePath).length, 1, "the second turn does not use the server");
    const [run] = runs(capturePath);
    assert.equal(runs(capturePath).length, 1);
    const cli = run?.cli ?? [];
    assert.equal(cli[cli.indexOf("-m") + 1], "opencode/fake-free#low");
    assert.equal(cli[cli.indexOf("--session") + 1], "ses_variant");
  });
});

test("streamOpenCode keeps an OpenCode v2 session on opencode run after an image turn", async () => {
  await withCapture(async (capturePath) => {
    const sessionId = "pi-session-v2-image";
    const model = fakeModel({ input: ["text", "image"] });
    const first = imageContext();
    await withFakeOpenCode(fakeV2({ capturePath }), async () => {
      try {
        const one = await streamOpenCode(model, first, { sessionId }).result();
        assert.equal(one.stopReason, "stop", one.errorMessage);
        const second: Context = { messages: [...first.messages, one, { role: "user", content: "and now?", timestamp: 3 }] };
        const two = await streamOpenCode(model, second, { sessionId }).result();
        assert.equal(two.stopReason, "stop", two.errorMessage);
      } finally {
        await cleanupPiSessionState(sessionId);
      }
    });
    assert.equal(created(capturePath).length, 0, "no turn ran on the server");
    const [one, two] = runs(capturePath);
    assert.equal(runs(capturePath).length, 2);
    assert.ok(one?.cli?.includes("--file"), "the image turn attaches its image");
    const cli = two?.cli ?? [];
    assert.ok(!cli.includes("--file"));
    assert.equal(cli[cli.indexOf("--session") + 1], "ses-run");
  });
});

// The same scripted outcome through `opencode run` and through the v2
// server must reach Pi as the same tool calls and errors; only the transport
// (streamed deltas against one block) may differ.
type Outcome = { stopReason: string; errorMessage?: string; toolCalls: unknown[] };

function outcome(message: AssistantMessage): Outcome {
  return {
    stopReason: message.stopReason,
    ...(message.errorMessage ? { errorMessage: message.errorMessage } : {}),
    toolCalls: message.content.flatMap((block) =>
      block.type === "toolCall" ? [{ name: block.name, arguments: block.arguments }] : [],
    ),
  };
}

async function viaCli(runEvents: unknown[]): Promise<Outcome> {
  const previous = process.env.OPENCODE_PI_STREAM;
  process.env.OPENCODE_PI_STREAM = "0";
  try {
    return outcome(final(await collect(fakeV2({ runEvents }), fakeContext(["read"]))));
  } finally {
    restoreEnv("OPENCODE_PI_STREAM", previous);
  }
}

async function viaServer(events: unknown[]): Promise<Outcome> {
  return outcome(final(await collect(fakeV2({ events }), fakeContext(["read"]))));
}

test("OpenCode v2 server turns match opencode run on marker replies and native tools", async () => {
  const scenarios: [string, unknown[], unknown[]][] = [
    [
      "marker reply",
      [{ type: "text", part: { text: `Reading it.\n${TOOL_CALL}` } }],
      streamedText(["Reading it.\n", TOOL_CALL]),
    ],
    [
      "executed native tool",
      [{ type: "tool_use", part: { tool: "read", state: { status: "completed", output: "ran" } } }, { type: "text", part: { text: "done" } }],
      [toolInput("call_1", "read"), toolSuccess("call_1"), ...streamedText(["done"])],
    ],
    [
      "refused native tool, then a marker",
      [{ type: "tool_use", part: { tool: "read", state: { status: "error", error: CLI_REJECTION } } }, { type: "text", part: { text: TOOL_CALL } }],
      [toolInput("call_1", "read"), permissionAsked("per_1", "call_1"), ...streamedText([TOOL_CALL])],
    ],
  ];
  for (const [name, runEvents, serverEvents] of scenarios) {
    const cli = await viaCli(runEvents);
    const server = await viaServer(serverEvents);
    assert.deepEqual(server, cli, name);
  }
});

test("streamOpenCode fails an OpenCode v2 turn on an unexpected execution.interrupted event", async () => {
  const cases: [string | undefined, string][] = [
    ["server shutdown", "OpenCode interrupted the turn (server shutdown)"],
    [undefined, "OpenCode interrupted the turn (unknown reason)"],
  ];
  for (const [reason, expectedMessage] of cases) {
    await withCapture(async (capturePath) => {
      const events = await collect(
        fakeV2({ capturePath, events: [textDelta("partial"), executionInterrupted(reason)], succeed: false }),
      );
      const error = final(events);
      assert.equal(error.stopReason, "error");
      assert.equal(error.errorMessage, expectedMessage);
      assert.equal(runs(capturePath).length, 0, "an interrupted turn never falls back");
    });
  }
});

test("streamOpenCode maps OpenCode v2 length and max_tokens step finishes to stopReason length", async () => {
  for (const finish of ["length", "max_tokens"]) {
    const events = await collect(fakeV2({ events: [...streamedText(["cut off"]), stepEnded(finish)] }));
    const last = events.at(-1);
    assert.equal(last?.type, "done", finish);
    assert.equal(last.reason, "length", finish);
    assert.equal(last.message.stopReason, "length", finish);
    assert.deepEqual(last.message.content, [{ type: "text", text: "cut off" }], finish);
  }
});

test("streamOpenCode falls back to opencode run when an OpenCode v2 in-session rescue fails before acceptance", async () => {
  await withCapture(async (capturePath) => {
    await withFakeOpenCode(
      fakeV2({
        capturePath,
        sessionId: "ses_rescue_fallback",
        events: [toolInput("call_1", "bash"), toolFailed("call_1", { type: "unknown", message: "Tool bash is disabled" })],
        correctionPromptStatus: 500,
        runEvents: [{ type: "text", part: { text: "rescued via run" } }],
      }),
      async () => {
        const first = await streamOpenCode(fakeModel(), fakeContext()).result();
        assert.equal(first.stopReason, "stop", first.errorMessage);
        assert.deepEqual(first.content, [{ type: "text", text: "rescued via run" }]);

        // A later turn skips the v2 server because serverUnavailableFor was set.
        const second = await streamOpenCode(fakeModel(), fakeContext()).result();
        assert.equal(second.stopReason, "stop", second.errorMessage);
        assert.deepEqual(second.content, [{ type: "text", text: "rescued via run" }]);
      },
    );

    assert.equal(prompts(capturePath).length, 2, "initial prompt plus rejected correction prompt");
    const [rescueRun, nextRun] = runs(capturePath);
    assert.equal(runs(capturePath).length, 2);
    const rescueCli = rescueRun?.cli ?? [];
    assert.equal(rescueCli[rescueCli.indexOf("--session") + 1], "ses_rescue_fallback");
    assert.ok(nextRun?.cli?.includes("--standalone"));
    assert.ok(!nextRun?.cli?.includes("--session"));
    assert.equal(
      readCaptured(capturePath).filter((entry) => entry.path === "/api/event").length,
      2,
      "initial turn plus rescue attempt only; later turns skip the server",
    );
  });
});

test("streamOpenCode tolerates a 404 OpenCode v2 permission reply for an already-settled ask", async () => {
  await withCapture(async (capturePath) => {
    const events = await collect(
      fakeV2({
        capturePath,
        permissionReplyStatus: 404,
        events: [
          toolInput("call_1", "read"),
          toolCalled("call_1", { path: "hello.txt" }),
          permissionAsked("per_settled", "call_1"),
          stepEnded("tool-calls"),
          ...streamedText(["continued after 404"]),
          stepEnded("stop"),
        ],
      }),
    );
    const done = final(events);
    assert.equal(done.stopReason, "stop", done.errorMessage);
    assert.deepEqual(done.content, [{ type: "text", text: "continued after 404" }]);
    const replies = readCaptured(capturePath).filter((entry) => entry.path?.endsWith("/reply"));
    assert.equal(replies.length, 1);
    assert.equal(
      replies[0]?.path,
      "/api/session/ses_daec58c86ffeRbfmdW5HpJXtWc/permission/per_settled/reply",
    );
    assert.equal(runs(capturePath).length, 0);
  });
});

test("streamOpenCode rethrows a non-404 OpenCode v2 permission reply error without falling back", async () => {
  await withCapture(async (capturePath) => {
    const events = await collect(
      fakeV2({
        capturePath,
        permissionReplyStatus: 500,
        events: [
          toolInput("call_1", "read"),
          toolCalled("call_1", { path: "hello.txt" }),
          permissionAsked("per_err", "call_1"),
          ...streamedText(["never"]),
        ],
      }),
    );
    const error = final(events);
    assert.equal(error.stopReason, "error");
    assert.match(error.errorMessage ?? "", /failed with 500:/);
    const replies = readCaptured(capturePath).filter((entry) => entry.path?.endsWith("/reply"));
    assert.equal(replies.length, 1);
    assert.equal(runs(capturePath).length, 0, "a post-acceptance reply failure never falls back");
  });
});

test("streamOpenCode falls back to opencode run when waitForV2Agent exceeds its deadline", async () => {
  await withCapture(async (capturePath) => {
    const started = Date.now();
    await withFakeOpenCode(fakeV2({ capturePath, agentMisses: 1_000_000 }), async () => {
      for (const turn of [1, 2]) {
        const message = await streamOpenCode(fakeModel(), fakeContext(), {
          timeoutMs: 2_000,
          agentReadyTimeoutMs: 50,
          agentReadyPollMs: 10,
        }).result();
        assert.equal(message.stopReason, "stop", `turn ${turn}: ${message.errorMessage ?? ""}`);
        assert.deepEqual(message.content, [{ type: "text", text: "from run" }], `turn ${turn}`);
      }
    });
    assert.ok(Date.now() - started < 5_000, "deadline path completed well under 15s");
    const agentPolls = readCaptured(capturePath).filter((entry) => entry.path === "/api/agent/pi-model");
    assert.ok(agentPolls.length >= 2, `expected multiple agent polls before deadline, got ${agentPolls.length}`);
    assert.equal(created(capturePath).length, 0, "session is never created after agent deadline");
    const [first, second] = runs(capturePath);
    assert.equal(runs(capturePath).length, 2);
    assert.ok(first?.cli?.includes("--standalone"));
    assert.ok(second?.cli?.includes("--standalone"));
    assert.equal(
      readCaptured(capturePath).filter((entry) => entry.path === "/api/event").length,
      1,
      "later turns skip the server",
    );
  });
});

test("streamOpenCode falls back to opencode run when OpenCode v2 session creation returns no id", async () => {
  await withCapture(async (capturePath) => {
    await withFakeOpenCode(fakeV2({ capturePath, omitSessionId: true }), async () => {
      for (const turn of [1, 2]) {
        const message = await streamOpenCode(fakeModel(), fakeContext()).result();
        assert.equal(message.stopReason, "stop", `turn ${turn}: ${message.errorMessage ?? ""}`);
        assert.deepEqual(message.content, [{ type: "text", text: "from run" }], `turn ${turn}`);
      }
    });
    assert.equal(created(capturePath).length, 1, "POST /api/session ran once");
    assert.equal(prompts(capturePath).length, 0, "failed before sending a prompt");
    const sessionDeletes = readCaptured(capturePath).filter((entry) => entry.cli?.[0] === "session");
    assert.ok(
      sessionDeletes.every((entry) => entry.cli?.[2] === "ses-run"),
      "no server session delete attempted without an id",
    );
    const [first, second] = runs(capturePath);
    assert.equal(runs(capturePath).length, 2);
    assert.ok(first?.cli?.includes("--standalone"));
    assert.ok(second?.cli?.includes("--standalone"));
    assert.equal(
      readCaptured(capturePath).filter((entry) => entry.path === "/api/event").length,
      1,
      "later turns skip the server",
    );
  });
});
