// Property for 3d4cd91: agy's print mode ignores --model when the print flag comes first,
// so "agy --print --model <id>" ran every turn on the default model.
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const extRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const { agyArgs } = await import(`file://${join(extRoot, "src/index.ts")}`);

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

const ANY = [..."abcXYZ019 -_./:\n\t\"'", "é", "日", "--model", "-p", "--print"];

test("--model <slug> always comes before the print flag, whatever the prompt holds", () => {
	const next = rng(0x3d4cd91);
	for (let i = 0; i < 300; i++) {
		const slug = text(next, ANY, 1, 12);
		const prompt = i % 25 === 0 ? "x".repeat(100_000 + int(next, -2, 2)) : pick(next, ["", "-p", "--print", "--model", text(next, ANY, 0, 200)]);
		const args = agyArgs(slug, prompt);
		assert.equal(args[0], "--model");
		assert.equal(args[1], slug);
		assert.ok(args[2] === "-p" || args[2] === "--print", "the print flag is third, got " + args[2]);
		if (args[2] === "-p") assert.deepEqual(args.slice(3), [prompt], "the prompt is the value of -p");
		else assert.equal(args.length, 3, "the stdin path carries no prompt in argv");
	}
});

test("original report: the recorded argv is --model <slug> -p <prompt>", () => {
	assert.deepEqual(agyArgs("gemini-3.6-flash-high", "USER:\nhi"), ["--model", "gemini-3.6-flash-high", "-p", "USER:\nhi"]);
});
