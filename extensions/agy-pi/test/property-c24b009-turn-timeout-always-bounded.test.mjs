// Properties for c24b009: a turn armed a timer only when Pi passed a positive finite
// timeoutMs, so a turn without one could hang forever (#88); and the exit code and stderr
// were ignored, so a failed agy run was reported as a normal reply (#87).
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const extRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const { DEFAULT_TURN_TIMEOUT_MS, resolveTurnTimeoutMs, streamAgy } = await import(`file://${join(extRoot, "src/index.ts")}`);

// Seeded generator: every run sees the same cases.
function rng(seed) {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}
const pick = (next, items) => items[Math.floor(next() * items.length)];
const int = (next, min, max) => min + Math.floor(next() * (max - min + 1));
const text = (next, alphabet, min, max) => Array.from({ length: int(next, min, max) }, () => pick(next, alphabet)).join("");
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

function anyValue(next) {
	return pick(next, [
		() => next() * 10 ** int(next, -6, 12),
		() => -next() * 10 ** int(next, -6, 12),
		() => int(next, 1, 2 ** 31),
		() => pick(next, [0, -0, NaN, Infinity, -Infinity, Number.MAX_VALUE, Number.MIN_VALUE, Number.EPSILON]),
		() => pick(next, [undefined, null, true, false, "", "100", "5e3", " 7 ", {}, [], [5000], 10n, () => 1]),
		() => String(int(next, -5, 5000)),
	])();
}

test("resolveTurnTimeoutMs returns a positive finite number for every value", () => {
	const next = rng(0xc24b009);
	for (let i = 0; i < 2000; i++) {
		const value = anyValue(next);
		const resolved = resolveTurnTimeoutMs(value);
		assert.ok(typeof resolved === "number" && Number.isFinite(resolved) && resolved > 0, "unbounded turn for " + String(typeof value === "bigint" ? value + "n" : value));
		const usable = typeof value === "number" && Number.isFinite(value) && value > 0;
		assert.equal(resolved, usable ? value : DEFAULT_TURN_TIMEOUT_MS);
	}
});

test("original report: no timeoutMs still gets the 180 s default", () => {
	assert.equal(DEFAULT_TURN_TIMEOUT_MS, 180_000);
	assert.equal(resolveTurnTimeoutMs(undefined), 180_000);
	assert.equal(resolveTurnTimeoutMs(5000), 5000);
	for (const bad of [0, -1, NaN, Infinity, "100"]) assert.equal(resolveTurnTimeoutMs(bad), 180_000);
});

test("a nonzero exit is always an error turn that reports stderr or the exit code", async () => {
	const next = rng(0xc24b00a);
	const dir = mkdtempSync(join(tmpdir(), "agy-pi-property-"));
	const bin = join(dir, "agy-fake.js");
	const previous = process.env.AGY_PI_BIN;
	process.env.AGY_PI_BIN = bin;
	try {
		for (let i = 0; i < 8; i++) {
			const code = pick(next, [1, 2, 3, 64, 127, 255]);
			const stderr = pick(next, ["", "", "boom\n", "  spaced out  \n", "line one\nline two\n", text(next, [..."abc XYZ:019-"], 1, 40)]);
			writeFileSync(bin, "#!/usr/bin/env node\n" + "process.stdin.resume(); process.stdin.on('data', () => {}); process.stderr.write(" + JSON.stringify(stderr) + ", () => process.exit(" + code + "));\n");
			chmodSync(bin, 0o755);
			const id = "fam-failing-" + i + "x";
			const events = [];
			for await (const event of streamAgy({ id, name: id, api: "agy-runner", provider: "agy", baseUrl: "", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1_048_576, maxTokens: 8_192 }, { messages: [{ role: "user", content: "hi", timestamp: 1 }] })) events.push(event);
			assert.deepEqual(events.map((event) => event.type), ["start", "error"], "exit " + code + " was not reported as a failed turn");
			const failure = events[1].error;
			assert.equal(failure.stopReason, "error");
			assert.equal(failure.errorMessage, stderr.trim() || "agy exited with code " + code);
			assert.ok(!JSON.stringify(failure.content).includes("No response from agy."), "a failed run must not read as an empty reply");
		}
	} finally {
		if (previous === undefined) delete process.env.AGY_PI_BIN;
		else process.env.AGY_PI_BIN = previous;
		rmSync(dir, { recursive: true, force: true });
	}
});
