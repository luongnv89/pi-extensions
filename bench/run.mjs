#!/usr/bin/env node
// usage:
//   node bench/run.mjs golden <scenario>            print a digest of the scenario's full output (stdout, one JSON line)
//   node bench/run.mjs dump <scenario>              print the scenario's full output as JSON
//   node bench/run.mjs time <scenario> [runs] [warmup]   print per-run wall times in ms (default 10 runs after 2 warm-ups)
//   node bench/run.mjs list
// Build the extensions first (npm run build in each extension): the scenarios import dist/.
process.env.TZ = "UTC";
import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";

const { scenarios } = await import("./scenarios.mjs");
const [mode, name, runsArg, warmupArg] = process.argv.slice(2);

if (mode === "list") {
	for (const [key, scenario] of Object.entries(scenarios)) console.log(key + "\t" + scenario.reps + " reps\t" + scenario.why);
	process.exit(0);
}
const scenario = scenarios[name];
if (!scenario || !["golden", "dump", "time"].includes(mode)) {
	console.error("usage: node bench/run.mjs <golden|dump|time|list> <" + Object.keys(scenarios).join("|") + "> [runs] [warmup]");
	process.exit(2);
}

const state = await scenario.setup();
const runOnce = () => {
	let last;
	for (let i = 0; i < scenario.reps; i++) last = scenario.run(state);
	return last;
};

if (mode === "golden" || mode === "dump") {
	const text = JSON.stringify(scenario.run(state));
	if (mode === "dump") console.log(text);
	else console.log(JSON.stringify({ scenario: name, bytes: text.length, sha256: createHash("sha256").update(text).digest("hex") }));
} else {
	const runs = Number(runsArg ?? 10);
	const warmup = Number(warmupArg ?? 2);
	for (let i = 0; i < warmup; i++) runOnce();
	const times = [];
	for (let i = 0; i < runs; i++) {
		const start = performance.now();
		runOnce();
		times.push(Number((performance.now() - start).toFixed(3)));
	}
	const sorted = [...times].sort((a, b) => a - b);
	const median = sorted.length % 2 ? sorted[(sorted.length - 1) / 2] : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
	console.log(JSON.stringify({ scenario: name, reps: scenario.reps, runs, medianMs: Number(median.toFixed(3)), minMs: sorted[0], maxMs: sorted[sorted.length - 1], timesMs: times }));
}
