import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";

const START_TIMEOUT_MS = 20_000;
const IDLE_SHUTDOWN_MS = 10 * 60_000;
const OUTPUT_LIMIT = 20_000;

// Runs `opencode serve` and stops it when its stdin closes, which happens
// whenever Pi exits, even on SIGKILL. Without it a killed Pi would leave the
// server running. OpenCode can ignore SIGTERM for several seconds (while it
// installs a project's dependencies), so the watchdog stays until the server
// exits and sends SIGKILL after a grace period.
const WATCHDOG = `const { spawn } = require("node:child_process");
const [bin, ...args] = JSON.parse(process.env.OPENCODE_PI_SERVE_ARGV);
// OpenCode is a compiled Bun binary; BUN_BE_BUN would turn it into plain bun.
delete process.env.BUN_BE_BUN;
const child = spawn(bin, args, { stdio: ["ignore", "inherit", "inherit"] });
let stopping = false;
const stop = () => {
  if (stopping) return;
  stopping = true;
  child.kill("SIGTERM");
  setTimeout(() => child.kill("SIGKILL"), 3000);
};
process.stdin.on("end", stop);
process.stdin.on("error", stop);
process.stdin.resume();
process.on("SIGTERM", stop);
child.on("exit", (code) => process.exit(code ?? 1));
child.on("error", (error) => { console.error(String(error)); process.exit(1); });`;

/**
 * A launchable command: an executable plus the arguments that must come first.
 * A native binary needs none, while an npm/pnpm shim that launches a JavaScript
 * entrypoint needs `node <cli.js>` in front of `serve`.
 */
export type LaunchCommand = { command: string; args: string[] };

function normalizeCommand(bin: string | LaunchCommand): LaunchCommand {
  return typeof bin === "string" ? { command: bin, args: [] } : bin;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "[::1]", "localhost"]);

/**
 * Accept only an origin the bridge itself started. The banner is child output,
 * so an unexpected line must never receive the password.
 */
export function validateServerOrigin(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("opencode serve reported an unparsable URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`opencode serve reported an unsupported protocol: ${url.protocol}`);
  }
  if (url.username || url.password) {
    throw new Error("opencode serve reported a URL that carries credentials");
  }
  if (!LOOPBACK_HOSTS.has(url.hostname)) {
    throw new Error(
      `opencode serve reported a non-loopback origin: ${url.protocol}//${url.hostname}`,
    );
  }
  const port = Number(url.port);
  if (!url.port || !Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(`opencode serve reported an invalid port: ${url.port || "(none)"}`);
  }
  return url.origin;
}

/** Remove the server password from output that may reach the user. */
export function redactSecret(text: string, secret: string): string {
  if (!secret) return text;
  return text.split(secret).join("***");
}

/** `opencode serve` API generation: v1 routes, or the v2 `/api/*` routes. */
export type CliDialect = "v1" | "v2";

export type OpenCodeServer = {
  bin: string;
  /** Arguments the command needs before `serve`, e.g. the script of a Node-based shim. */
  prefixArgs: string[];
  dialect: CliDialect;
  url: string;
  authorization: string;
  child: ChildProcess;
};

/** v1 events carry `properties`, v2 events carry `data`. */
export type ServerEvent = { type: string; properties?: any; data?: any };

let server: Promise<OpenCodeServer> | undefined;
let running: OpenCodeServer | undefined;
let activeUses = 0;
let idleTimer: ReturnType<typeof setTimeout> | undefined;

export function launch(
  bin: string | LaunchCommand,
  env: NodeJS.ProcessEnv,
  spawnChild: typeof spawn = spawn,
  dialect: CliDialect = "v1",
): Promise<OpenCodeServer> {
  const { command, args } = normalizeCommand(bin);
  const password = randomBytes(24).toString("hex");
  const child = spawnChild(process.execPath, ["-e", WATCHDOG], {
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...env,
      // Lets a compiled Bun host run the watchdog script as plain bun.
      BUN_BE_BUN: "1",
      // OpenCode v2 rejects `--pure` ("Unrecognized flag").
      OPENCODE_PI_SERVE_ARGV: JSON.stringify(
        dialect === "v2"
          ? [command, ...args, "serve", "--hostname", "127.0.0.1", "--port", "0"]
          : [command, ...args, "serve", "--pure", "--hostname", "127.0.0.1", "--port", "0"],
      ),
      OPENCODE_SERVER_USERNAME: "opencode",
      OPENCODE_SERVER_PASSWORD: password,
    },
  });
  return new Promise((resolve, reject) => {
    let output = "";
    let settled = false;
    const fail = (message: string, includeOutput = true) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill("SIGTERM");
      const tail = includeOutput ? redactSecret(output.trim(), password) : "";
      reject(new Error(redactSecret(`${message}${tail ? `: ${tail}` : ""}`, password)));
    };
    const timer = setTimeout(
      () => fail(`opencode serve did not start within ${START_TIMEOUT_MS}ms`),
      START_TIMEOUT_MS,
    );
    const onOutput = (chunk: Buffer) => {
      // Once settled, the listener only keeps the pipes drained.
      if (settled) return;
      output = redactSecret(output + chunk.toString(), password).slice(-OUTPUT_LIMIT);
      const raw = output.match(/listening on (https?:\/\/\S+)\s/)?.[1];
      if (!raw) return;
      let url: string;
      try {
        url = validateServerOrigin(raw);
      } catch (error) {
        fail((error as Error).message, false);
        return;
      }
      settled = true;
      clearTimeout(timer);
      child.removeListener("exit", onExit);
      child.on("exit", () => forget(instance));
      const instance: OpenCodeServer = {
        bin: command,
        prefixArgs: args,
        dialect,
        url,
        authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`,
        child,
      };
      // The server must not keep Pi alive; the watchdog stops it on exit.
      child.unref();
      for (const stream of [child.stdin, child.stdout, child.stderr]) {
        (stream as unknown as { unref?: () => void } | null)?.unref?.();
      }
      resolve(instance);
    };
    const onExit = (code: number | null) =>
      fail(`opencode serve exited with code ${code} before it was ready`);
    child.stdout!.on("data", onOutput);
    child.stderr!.on("data", onOutput);
    child.on("exit", onExit);
    child.on("error", (error) => fail(error.message));
  });
}

function forget(instance: OpenCodeServer): void {
  if (running !== instance) return;
  running = undefined;
  server = undefined;
}

async function ensureServer(
  requested: string | LaunchCommand,
  env: NodeJS.ProcessEnv,
  dialect: CliDialect,
): Promise<OpenCodeServer> {
  const command = normalizeCommand(requested);
  const current = await server?.catch(() => undefined);
  if (
    current &&
    current.bin === command.command &&
    current.prefixArgs.join("\u0000") === command.args.join("\u0000") &&
    current.dialect === dialect &&
    current.child.exitCode === null
  ) {
    return current;
  }
  if (current) stopOpenCodeServer();
  const started = launch(command, env, spawn, dialect);
  server = started;
  try {
    running = await started;
    return running;
  } catch (error) {
    if (server === started) server = undefined;
    throw error;
  }
}

/**
 * Run `use` against the shared OpenCode server, starting it if needed. The
 * server stops after {@link IDLE_SHUTDOWN_MS} without a turn.
 */
export async function withOpenCodeServer<T>(
  bin: string | LaunchCommand,
  env: NodeJS.ProcessEnv,
  use: (server: OpenCodeServer) => Promise<T>,
  dialect: CliDialect = "v1",
): Promise<T> {
  activeUses += 1;
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = undefined;
  try {
    return await use(await ensureServer(bin, env, dialect));
  } finally {
    activeUses -= 1;
    if (activeUses === 0) {
      idleTimer = setTimeout(stopOpenCodeServer, IDLE_SHUTDOWN_MS);
      idleTimer.unref?.();
    }
  }
}

/** The running server, if any, without starting one. */
export function runningOpenCodeServer(): OpenCodeServer | undefined {
  return running?.child.exitCode === null ? running : undefined;
}

export function stopOpenCodeServer(): void {
  const instance = running;
  running = undefined;
  server = undefined;
  instance?.child.kill("SIGTERM");
}

process.on("exit", stopOpenCodeServer);

export async function serverRequest(
  server: OpenCodeServer,
  method: string,
  path: string,
  directory: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<any> {
  return send(server, method, path, `${path}?directory=${encodeURIComponent(directory)}`, body, signal);
}

/**
 * Send one request to an OpenCode v2 server. v2 routes take the project
 * directory in the body or as `location[directory]`, not `?directory=`.
 */
export async function v2Request(
  server: OpenCodeServer,
  method: string,
  path: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<any> {
  return send(server, method, path.split("?")[0]!, path, body, signal);
}

async function send(
  server: OpenCodeServer,
  method: string,
  path: string,
  target: string,
  body: unknown,
  signal: AbortSignal | undefined,
): Promise<any> {
  const response = await fetch(`${server.url}${target}`, {
    method,
    headers: {
      authorization: server.authorization,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`OpenCode ${method} ${path} failed with ${response.status}: ${text.slice(0, 500)}`);
  }
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** The `location[directory]` query a v2 route uses to address a project. */
export function v2LocationQuery(directory: string): string {
  return `location%5Bdirectory%5D=${encodeURIComponent(directory)}`;
}

/**
 * Subscribe to an OpenCode v2 server's event stream. The stream is global to
 * the server, so callers filter by `data.sessionID`. Resolves once the server
 * has confirmed the subscription.
 */
export async function subscribeV2Events(
  server: OpenCodeServer,
  signal: AbortSignal,
): Promise<AsyncGenerator<ServerEvent>> {
  return subscribe(server, "/api/event", signal);
}

/**
 * Subscribe to the directory's event stream. Resolves once the server has
 * confirmed the subscription, so no event published after that is missed.
 */
export async function subscribeEvents(
  server: OpenCodeServer,
  directory: string,
  signal: AbortSignal,
): Promise<AsyncGenerator<ServerEvent>> {
  return subscribe(server, `/event?directory=${encodeURIComponent(directory)}`, signal);
}

async function subscribe(
  server: OpenCodeServer,
  target: string,
  signal: AbortSignal,
): Promise<AsyncGenerator<ServerEvent>> {
  const response = await fetch(
    `${server.url}${target}`,
    { headers: { authorization: server.authorization, accept: "text/event-stream" }, signal },
  );
  if (!response.ok || !response.body) {
    throw new Error(`OpenCode event stream failed with ${response.status}: ${(await response.text()).slice(0, 500)}`);
  }
  const events = parseEvents(response.body);
  const first = await events.next();
  if (first.done || first.value.type !== "server.connected") {
    throw new Error("OpenCode event stream closed before it connected");
  }
  return events;
}

export async function* parseEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<ServerEvent> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
    // Normalize the whole buffer: a CRLF can be split across two chunks.
    buffer = (buffer + decoder.decode(chunk, { stream: true })).replace(/\r\n/g, "\n");
    let end: number;
    while ((end = buffer.indexOf("\n\n")) >= 0) {
      const data = buffer
        .slice(0, end)
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart())
        .join("\n");
      buffer = buffer.slice(end + 2);
      if (!data) continue;
      try {
        yield JSON.parse(data) as ServerEvent;
      } catch {
        // Ignore malformed events instead of failing the turn.
      }
    }
  }
}
