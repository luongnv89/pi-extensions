import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { ChildProcess, spawn } from "node:child_process";
import test from "node:test";
import { launch, redactSecret, validateServerOrigin } from "./server.js";

function fakeChild() {
  const child = new EventEmitter() as unknown as ChildProcess & {
    stdout: EventEmitter;
    stderr: EventEmitter;
    stdin: { unref(): void };
    kill: () => void;
  };
  Object.assign(child, {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    stdin: { unref() {} },
    kill() {},
    unref() {},
    exitCode: null,
  });
  return child;
}

type SpawnOptions = { env?: NodeJS.ProcessEnv };

const fakeSpawn = (child: ChildProcess, onOptions?: (options: SpawnOptions) => void) =>
  ((_command: string, _args: readonly string[], options: SpawnOptions) => {
    onOptions?.(options);
    return child;
  }) as unknown as typeof spawn;

test("validateServerOrigin accepts every loopback form the server can report", () => {
  for (const url of [
    "http://127.0.0.1:4096",
    "http://[::1]:4096",
    "http://localhost:4096",
    "https://127.0.0.1:8443",
  ]) {
    assert.equal(validateServerOrigin(url), new URL(url).origin);
  }
});

test("validateServerOrigin rejects a non-loopback origin", () => {
  for (const url of [
    "https://evil.example:4096",
    "http://0.0.0.0:4096",
    "http://192.168.1.10:4096",
  ]) {
    assert.throws(() => validateServerOrigin(url), /non-loopback origin/);
  }
});

test("validateServerOrigin rejects a URL that carries credentials", () => {
  assert.throws(
    () => validateServerOrigin("http://opencode:hunter2@127.0.0.1:4096"),
    (error: Error) => {
      assert.match(error.message, /credentials/);
      assert.ok(!error.message.includes("hunter2"), "the rejected URL is never echoed");
      return true;
    },
  );
});

test("validateServerOrigin rejects a URL without an explicit port", () => {
  assert.throws(() => validateServerOrigin("http://127.0.0.1"), /port/);
});

test("validateServerOrigin rejects a protocol that is not http", () => {
  assert.throws(() => validateServerOrigin("file://127.0.0.1/x"), /protocol/);
});

test("launch rejects a non-loopback banner before resolving a server", async () => {
  const child = fakeChild();
  let killed = false;
  child.kill = () => {
    killed = true;
    return true;
  };
  const started = launch("opencode", {}, fakeSpawn(child));
  child.stdout.emit("data", Buffer.from("listening on https://evil.example:4096\n"));
  await assert.rejects(started, /non-loopback origin/);
  assert.equal(killed, true, "the rejected server is stopped");
});

test("launch rejects a banner with URL credentials without echoing it", async () => {
  const child = fakeChild();
  let killCount = 0;
  child.kill = () => {
    killCount += 1;
    return true;
  };
  const started = launch("opencode", {}, fakeSpawn(child));
  const banner = "listening on http://opencode:hunter2@127.0.0.1:4096\n";
  child.stdout.emit("data", Buffer.from(banner));
  await assert.rejects(started, (error: Error) => {
    assert.match(error.message, /credentials/);
    assert.ok(!error.message.includes("hunter2"), "the URL password is never echoed");
    assert.ok(!error.message.includes("listening on"), "the raw banner is never echoed");
    return true;
  });
  assert.equal(killCount, 1, "the rejected server is stopped once");
});

test("launch redacts the generated password from startup failure output", async () => {
  const child = fakeChild();
  let password = "";
  const started = launch(
    "opencode",
    {},
    fakeSpawn(child, (options) => {
      password = options.env?.OPENCODE_SERVER_PASSWORD ?? "";
    }),
  );
  assert.ok(password, "the server password is passed to the child");
  child.stdout.emit(
    "data",
    Buffer.from(`OPENCODE_SERVER_PASSWORD=${password}\npassword=${password}\n${password}\n`),
  );
  child.emit("exit", 1);
  await assert.rejects(started, (error: Error) => {
    assert.ok(!error.message.includes(password), "no form of the password survives");
    assert.ok(error.message.includes("***"), "redaction markers remain visible");
    return true;
  });
});

test("launch redacts the password before slicing startup output", async () => {
  const child = fakeChild();
  let password = "";
  const started = launch(
    "opencode",
    {},
    fakeSpawn(child, (options) => {
      password = options.env?.OPENCODE_SERVER_PASSWORD ?? "";
    }),
  );
  assert.equal(password.length, 48);
  const filler = "x".repeat(20_000 - 16);
  child.stdout.emit("data", Buffer.from(`${password}${filler}`));
  child.emit("exit", 1);
  await assert.rejects(started, (error: Error) => {
    assert.ok(!error.message.includes(password), "the full password does not survive");
    assert.ok(!error.message.includes(password.slice(-16)), "no password suffix survives slicing");
    return true;
  });
});

test("launch ignores trailing output and exit after rejecting a banner", async () => {
  const child = fakeChild();
  let killCount = 0;
  child.kill = () => {
    killCount += 1;
    return true;
  };
  const started = launch("opencode", {}, fakeSpawn(child));
  child.stdout.emit("data", Buffer.from("listening on http://opencode:hunter2@127.0.0.1:4096\n"));
  await assert.rejects(started, /credentials/);
  child.stdout.emit("data", Buffer.from("trailing output\nlistening on http://127.0.0.1:4096\n"));
  child.emit("exit", 1);
  assert.equal(killCount, 1, "failure cleanup does not kill the child again");
});

test("launch buffers a banner split mid-URL across stdout chunks", async () => {
  const child = fakeChild();
  const started = launch("opencode", {}, fakeSpawn(child));
  child.stdout.emit("data", Buffer.from("listening on http://127.0.0.1:40"));
  child.stdout.emit("data", Buffer.from("96\n"));
  const server = await started;
  assert.equal(server.url, "http://127.0.0.1:4096");
});

test("launch resolves a loopback banner and only then builds the authorization", async () => {
  const child = fakeChild();
  const started = launch("opencode", {}, fakeSpawn(child));
  child.stdout.emit("data", Buffer.from("listening on http://127.0.0.1:4096\n"));
  const server = await started;
  assert.equal(server.url, "http://127.0.0.1:4096");
  assert.match(server.authorization, /^Basic /);
});

test("launch keeps --pure in the OpenCode v1 serve command", async () => {
  const child = fakeChild();
  let env: NodeJS.ProcessEnv | undefined;
  const started = launch("opencode", {}, fakeSpawn(child, (options) => {
    env = options.env;
  }));
  child.stdout.emit("data", Buffer.from("listening on http://127.0.0.1:4096\n"));
  const server = await started;
  assert.deepEqual(JSON.parse(env?.OPENCODE_PI_SERVE_ARGV ?? "[]"), [
    "opencode", "serve", "--pure", "--hostname", "127.0.0.1", "--port", "0",
  ]);
  assert.equal(server.dialect, "v1");
});

test("launch starts OpenCode v2 without --pure and with the same password handling", async () => {
  const child = fakeChild();
  let env: NodeJS.ProcessEnv | undefined;
  const started = launch("opencode", {}, fakeSpawn(child, (options) => {
    env = options.env;
  }), "v2");
  // The banner OpenCode 2.4.3 prints.
  child.stdout.emit("data", Buffer.from("server listening on http://127.0.0.1:51396\n"));
  const server = await started;
  assert.deepEqual(JSON.parse(env?.OPENCODE_PI_SERVE_ARGV ?? "[]"), [
    "opencode", "serve", "--hostname", "127.0.0.1", "--port", "0",
  ]);
  assert.equal(env?.OPENCODE_SERVER_USERNAME, "opencode");
  const password = env?.OPENCODE_SERVER_PASSWORD ?? "";
  assert.equal(password.length, 48);
  assert.equal(server.dialect, "v2");
  assert.equal(server.url, "http://127.0.0.1:51396");
  assert.equal(server.authorization, `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`);
});

test("launch passes a shim's prefix arguments to the v1 serve command", async () => {
  const child = fakeChild();
  let env: NodeJS.ProcessEnv | undefined;
  const started = launch(
    { command: "node", args: ["C:\\npm\\@opencode\\cli\\cli.js"] },
    {},
    fakeSpawn(child, (options) => {
      env = options.env;
    }),
  );
  child.stdout.emit("data", Buffer.from("listening on http://127.0.0.1:4096\n"));
  const server = await started;
  assert.deepEqual(JSON.parse(env?.OPENCODE_PI_SERVE_ARGV ?? "[]"), [
    "node", "C:\\npm\\@opencode\\cli\\cli.js",
    "serve", "--pure", "--hostname", "127.0.0.1", "--port", "0",
  ]);
  assert.equal(server.bin, "node");
  assert.deepEqual(server.prefixArgs, ["C:\\npm\\@opencode\\cli\\cli.js"]);
  assert.equal(server.dialect, "v1");
});

test("launch passes a shim's prefix arguments to the v2 serve command without --pure", async () => {
  const child = fakeChild();
  let env: NodeJS.ProcessEnv | undefined;
  const started = launch(
    { command: "node", args: ["C:\\npm\\@opencode\\cli\\cli.js"] },
    {},
    fakeSpawn(child, (options) => {
      env = options.env;
    }),
    "v2",
  );
  // The banner OpenCode 2.4.3 prints.
  child.stdout.emit("data", Buffer.from("server listening on http://127.0.0.1:51396\n"));
  const server = await started;
  assert.deepEqual(JSON.parse(env?.OPENCODE_PI_SERVE_ARGV ?? "[]"), [
    "node", "C:\\npm\\@opencode\\cli\\cli.js",
    "serve", "--hostname", "127.0.0.1", "--port", "0",
  ]);
  assert.deepEqual(server.prefixArgs, ["C:\\npm\\@opencode\\cli\\cli.js"]);
  assert.equal(server.dialect, "v2");
});

test("redactSecret removes the password in every form it can appear", () => {
  const secret = "a1b2c3d4";
  const text = [
    `password=${secret}`,
    `OPENCODE_SERVER_PASSWORD=${secret}`,
    `crash dump: ${secret}`,
  ].join("\n");
  const redacted = redactSecret(text, secret);
  assert.ok(!redacted.includes(secret), "no form of the password survives");
  assert.equal(redacted.match(/\*\*\*/g)?.length, 3);
});

test("redactSecret leaves the buffer alone when there is no secret to remove", () => {
  assert.equal(redactSecret("plain output", "unused"), "plain output");
  assert.equal(redactSecret("plain output", ""), "plain output");
});

test("redactSecret keeps a 20 000 character buffer free of the password", () => {
  const secret = "9f8e7d6c";
  const fill = "x".repeat(20_000);
  const redacted = redactSecret(`${secret}${fill} password=${secret} ${secret}`, secret);
  assert.ok(!redacted.includes(secret));
  assert.ok(redacted.length <= 20_000 + 30, "the buffer does not grow");
});
