import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const extRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const {
	default: agyPiExtension,
	agyArgs,
	agyBin,
	agySlugForLevel,
	BUNDLED_MODELS,
	checkAgyStatus,
	DEFAULT_TURN_TIMEOUT_MS,
	discoverModels,
	parseAgyModelsOutput,
	refreshCatalogCache,
	resolveTurnTimeoutMs,
	setupGuidance,
	showAgyPanelList,
	streamAgy,
	toBaseModels,
} = await import(`file://${join(extRoot, "src/index.ts")}`);

test("detail pagination preserves order, action collisions, boundaries, and exits", async () => {
	const records = ["Back", "Next", "Close", "Previous", "Back"];
	const actions = ["detail", ...Array.from({ length: 4 }, () => ["Next", "detail"]).flat(), "Next", ...Array(4).fill("Previous"), "Previous", "Back"];
	const pages = [];
	assert.equal(await showAgyPanelList({ ui: { async select(title, options) {
		assert.ok(pages.length < actions.length);
		const previous = pages.at(-1) ?? 1;
		const action = actions[pages.length - 1];
		const page = pages.length === 0 ? 1 : action === "Next" ? Math.min(5, previous + 1) : action === "Previous" ? Math.max(1, previous - 1) : previous;
		pages.push(page);
		assert.equal(title, `Details (${page}/5)`);
		assert.deepEqual(options, [`• ${records[page - 1]}`, ...(page > 1 ? ["Previous"] : []), ...(page < 5 ? ["Next"] : []), "Back", "Close"]);
		assert.ok(options.length <= 5);
		return actions[pages.length - 1] === "detail" ? options[0] : actions[pages.length - 1];
	} } }, "Details", records), "Back");
	assert.deepEqual(pages, [1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 5, 4, 3, 2, 1, 1]);
	for (const [lines, answer, expected] of [[[], "Back", "No details available."], [["Close"], "Close", "Close"], [["Next"], undefined, "Next"]]) {
		let calls = 0;
		assert.equal(await showAgyPanelList({ ui: { async select(title, options) {
			calls++;
			assert.equal(title, "Details (1/1)");
			assert.deepEqual(options, [`• ${expected}`, "Back", "Close"]);
			return answer;
		} } }, "Details", lines), answer);
		assert.equal(calls, 1);
	}
});

test("0.75.5 selector fits actual agy configuration title and credentials detail at 40x15", async () => {
	const { ExtensionSelectorComponent } = await import("../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/components/extension-selector.js");
	const { initTheme } = await import("../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js");
	initTheme("dark");
	const lines = ["AGY_PI_MODELS: default", "Credentials: managed externally by agy CLI (contents not read)", "Registered model source: bundled catalog"];
	const segments = [];
	await showAgyPanelList({ ui: { async select(title, options) {
		assert.ok(options[0].startsWith("• "));
		segments.push(options[0].slice(2));
		assert.ok(options[0].slice(2).length <= 40);
		assert.ok(title.length <= 38);
		const component = new ExtensionSelectorComponent(title, options, () => {}, () => {});
		const rows = component.render(40).map((row) => row.replace(/\x1b\[[0-9;]*m/gu, ""));
		assert.ok(rows.length <= 15, `${title}: ${rows.length} rows`);
		assert.ok(rows.some((row) => row.includes(title)));
		assert.ok(rows.some((row) => row.includes("→ • ")));
		if (title === "agy-pi configuration (2/4)") {
			assert.ok(rows.some((row) => row.includes("→ • Credentials:")));
		}
		component.dispose();
		return options.includes("Next") ? "Next" : "Close";
	} } }, "agy-pi configuration (source presence)", lines);
	assert.equal(segments.join(""), lines.join(""));
	await showAgyPanelList({ ui: { async select(title) {
		assert.equal(title, `${"X".repeat(30)} (1/1)`);
		return "Back";
	} } }, "X".repeat(80), ["ok"]);
});

// process.env values are coerced to strings, so `process.env.X = undefined`
// sets it to the literal string "undefined" instead of clearing it. Restore
// via delete when the original value was unset.
function restoreEnv(key, value) {
	if (value === undefined) delete process.env[key];
	else process.env[key] = value;
}

function withFakeAgy(script, run) {
	const dir = mkdtempSync(join(tmpdir(), "agy-pi-fake-bin-"));
	const binPath = join(dir, "agy-fake.js");
	writeFileSync(binPath, `#!/usr/bin/env node\n${script}`, "utf8");
	chmodSync(binPath, 0o755);

	const previousBin = process.env.AGY_PI_BIN;
	const previousCache = process.env.AGY_PI_CACHE;
	process.env.AGY_PI_BIN = binPath;
	process.env.AGY_PI_CACHE = join(dir, "models.json");
	return Promise.resolve()
		.then(run)
		.finally(() => {
			restoreEnv("AGY_PI_BIN", previousBin);
			restoreEnv("AGY_PI_CACHE", previousCache);
			rmSync(dir, { recursive: true, force: true });
		});
}

function missingBin() {
	return join(tmpdir(), `agy-pi-missing-${Date.now()}-${Math.random().toString(36).slice(2)}`);
}

function fakeModel() {
	return {
		id: "gemini-3.6-flash-high",
		name: "Gemini 3.6 Flash",
		api: "agy-runner",
		provider: "agy",
		baseUrl: "",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_048_576,
		maxTokens: 8_192,
	};
}

async function collectEvents(stream) {
	const events = [];
	for await (const event of stream) events.push(event);
	return events;
}

test("agyBin resolves the default binary and honors AGY_PI_BIN", () => {
	const previousBin = process.env.AGY_PI_BIN;
	try {
		delete process.env.AGY_PI_BIN;
		assert.equal(agyBin(), "agy");
		process.env.AGY_PI_BIN = "/usr/local/bin/agy-custom";
		assert.equal(agyBin(), "/usr/local/bin/agy-custom");
	} finally {
		restoreEnv("AGY_PI_BIN", previousBin);
	}
});

test("setupGuidance names agy, the install command, and reload step", () => {
	const guidance = setupGuidance("spawn agy ENOENT");
	assert.match(guidance, /agy-pi could not use the local agy CLI/);
	assert.match(guidance, /Reason: spawn agy ENOENT/);
	assert.match(guidance, /pip install agy-cli/);
	assert.match(guidance, /agy --version/);
	assert.match(guidance, /reload Pi/);
});

test("checkAgyStatus reports ok for a working binary", async () => {
	await withFakeAgy(`process.stdout.write("agy 1.2.3\\n");`, async () => {
		const status = await checkAgyStatus();
		assert.equal(status.ok, true);
		assert.equal(status.summary, "agy 1.2.3");
	});
});

test("checkAgyStatus reports unavailable when the binary is missing", async () => {
	const previousBin = process.env.AGY_PI_BIN;
	process.env.AGY_PI_BIN = missingBin();
	try {
		const status = await checkAgyStatus();
		assert.equal(status.ok, false);
		assert.equal(status.summary, "agy CLI is unavailable");
		assert.ok(status.detail);
	} finally {
		restoreEnv("AGY_PI_BIN", previousBin);
	}
});

test("checkAgyStatus reports unusable when --version exits nonzero", async () => {
	await withFakeAgy(`process.stderr.write("boom\\n"); process.exit(3);`, async () => {
		const status = await checkAgyStatus();
		assert.equal(status.ok, false);
		assert.equal(status.summary, "agy CLI is unusable");
		assert.equal(status.detail, "boom");
	});
});

function withClearedModels(run) {
	// Loading the extension reads the catalog cache and fires a background
	// probe, so isolate both from the developer's real cache and agy binary.
	const dir = mkdtempSync(join(tmpdir(), "agy-pi-cleared-"));
	const previousModels = process.env.AGY_PI_MODELS;
	const previousCache = process.env.AGY_PI_CACHE;
	const previousBin = process.env.AGY_PI_BIN;
	delete process.env.AGY_PI_MODELS;
	process.env.AGY_PI_CACHE = join(dir, "models.json");
	process.env.AGY_PI_BIN = missingBin();
	return Promise.resolve()
		.then(run)
		.finally(() => {
			restoreEnv("AGY_PI_MODELS", previousModels);
			restoreEnv("AGY_PI_CACHE", previousCache);
			restoreEnv("AGY_PI_BIN", previousBin);
			rmSync(dir, { recursive: true, force: true });
		});
}

const TAB_MODELS_SCRIPT = `
if (process.argv[2] === "models") {
  process.stdout.write([
    "gemini-3.8-flash-high\\tGemini 3.8 Flash (High)",
    "gemini-3.8-flash-medium\\tGemini 3.8 Flash (Medium)",
    "gemini-3.8-flash-low\\tGemini 3.8 Flash (Low)",
    "gemini-3.7-flash-high\\tGemini 3.7 Flash (High)",
    "claude-sonnet-4-6\\tClaude Sonnet 4.6 (Thinking)",
    "gpt-oss-120b-medium\\tGPT-OSS 120B (Medium)",
    "",
    "extra-id\\tExtra Name\\textra-column",
  ].join("\\n") + "\\n");
} else {
  process.stdout.write("agy 1.1.25\\n");
}
`;

test("parseAgyModelsOutput splits id and display name on the first tab", () => {
	const parsed = parseAgyModelsOutput(
		[
			"gemini-3.8-flash-high\tGemini 3.8 Flash (High)",
			"",
			"  gemini-3.8-flash-low\tGemini 3.8 Flash (Low)\tignored-column  ",
			"bare-id-only",
			"\tmissing-id",
		].join("\n"),
	);
	assert.deepEqual(parsed, [
		{ id: "gemini-3.8-flash-high", name: "Gemini 3.8 Flash (High)" },
		{ id: "gemini-3.8-flash-low", name: "Gemini 3.8 Flash (Low)" },
		{ id: "bare-id-only" },
	]);
});

test("toBaseModels collapses effort variants and uses the CLI display name", () => {
	const models = toBaseModels([
		{ id: "gemini-3.8-flash-high", name: "Gemini 3.8 Flash (High)" },
		{ id: "gemini-3.8-flash-medium", name: "Gemini 3.8 Flash (Medium)" },
		{ id: "gemini-3.8-flash-low", name: "Gemini 3.8 Flash (Low)" },
		{ id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6 (Thinking)" },
	]);
	assert.equal(models.length, 2);
	assert.equal(models[0].id, "gemini-3.8-flash");
	assert.equal(models[0].name, "Gemini 3.8 Flash");
	assert.deepEqual(new Set(models[0].effortLevels), new Set(["high", "medium", "low"]));
	assert.equal(models[1].id, "claude-sonnet-4-6");
	assert.equal(models[1].name, "Claude Sonnet 4.6 (Thinking)");
	assert.equal(models[1].effortLevels, undefined);
});

test("toBaseModels collapses -xhigh effort variants and keeps non-effort models intact", () => {
	const models = toBaseModels([
		{ id: "gemini-4-hydrogen-high", name: "Gemini 4 Hydrogen (High)" },
		{ id: "gemini-4-hydrogen-xhigh", name: "Gemini 4 Hydrogen (XHigh)" },
		{ id: "gemini-4-hydrogen-medium", name: "Gemini 4 Hydrogen (Medium)" },
		{ id: "gemini-4-hydrogen-low", name: "Gemini 4 Hydrogen (Low)" },
		{ id: "gemini-pro-orchestrator-g1-pro", name: "Orchestrator (Argon)" },
	]);
	assert.equal(models.length, 2);
	assert.equal(models[0].id, "gemini-4-hydrogen");
	assert.equal(models[0].name, "Gemini 4 Hydrogen");
	assert.deepEqual(new Set(models[0].effortLevels), new Set(["xhigh", "high", "medium", "low"]));
	assert.equal(models[1].id, "gemini-pro-orchestrator-g1-pro");
	assert.equal(models[1].name, "Orchestrator (Argon)");
	assert.equal(models[1].effortLevels, undefined);

	const [singleXHigh] = toBaseModels(["gemini-4-hydrogen-xhigh"]);
	assert.equal(singleXHigh.id, "gemini-4-hydrogen");
	assert.equal(singleXHigh.name, "Gemini 4 Hydrogen");
	assert.equal(singleXHigh.contextWindow, 1_048_576);
	assert.deepEqual(singleXHigh.effortLevels, ["xhigh"]);
});

test("bundled fallback names only models the CLI currently offers", () => {
	const ids = BUNDLED_MODELS.map((model) => model.id);
	assert.equal(
		ids.some((id) => id.startsWith("gemini-3.5-flash")),
		false,
		"stale gemini-3.5-flash variants must not remain in the fallback",
	);
	assert.ok(
		ids.includes("gemini-4-hydrogen-high") &&
			ids.includes("gemini-4-hydrogen-xhigh") &&
			ids.includes("gemini-4-hydrogen-medium") &&
			ids.includes("gemini-4-hydrogen-low"),
		"current gemini-4-hydrogen family must be in the fallback",
	);
	assert.ok(
		ids.includes("gemini-pro-orchestrator-g1-pro"),
		"current gemini-pro-orchestrator-g1-pro must be in the fallback",
	);
	assert.ok(
		ids.includes("gemini-3.8-flash-high") &&
			ids.includes("gemini-3.8-flash-medium") &&
			ids.includes("gemini-3.8-flash-low"),
		"current gemini-3.8-flash family must be in the fallback",
	);
	assert.ok(
		ids.includes("claude-opus-5-5-high") &&
			ids.includes("claude-opus-5-5-medium") &&
			ids.includes("claude-opus-5-5-low"),
		"current claude-opus-5-5 family must be in the fallback",
	);
	assert.ok(
		ids.includes("claude-sonnet-5-5-high") &&
			ids.includes("claude-sonnet-5-5-medium") &&
			ids.includes("claude-sonnet-5-5-low"),
		"current claude-sonnet-5-5 family must be in the fallback",
	);
	assert.equal(
		ids.some((id) => id.includes("4-6")),
		false,
		"stale claude 4.6 variants must not remain in the fallback",
	);
	const collapsed = toBaseModels(ids);
	const families = collapsed.map((model) => model.id);
	assert.ok(families.includes("gemini-4-argon"));
	assert.ok(families.includes("gemini-4-hydrogen"));
	assert.ok(families.includes("gemini-pro-orchestrator-g1-pro"));
	assert.ok(families.includes("gemini-3.8-flash"));
	assert.ok(families.includes("claude-sonnet-5-5"));
	assert.ok(families.includes("claude-opus-5-5"));
	assert.ok(families.includes("gpt-oss-120b"));
	assert.equal(families.some((id) => id.includes("gemini-3.5")), false);
	assert.equal(
		families.some((id) => id.includes("gemini-3.7-flash") || id.includes("gemini-3.6-flash") || id.includes("gemini-3.1-pro")),
		false,
		"gemini families the CLI no longer offers must not remain in the fallback",
	);
	const flash = collapsed.find((model) => model.id === "gemini-3.8-flash");
	assert.equal(flash?.name, "Gemini 3.8 Flash");
	assert.deepEqual(new Set(flash?.effortLevels), new Set(["high", "medium", "low"]));
	const hydrogen = collapsed.find((model) => model.id === "gemini-4-hydrogen");
	assert.equal(hydrogen?.name, "Gemini 4 Hydrogen");
	assert.equal(hydrogen?.contextWindow, 1_048_576);
	assert.deepEqual(new Set(hydrogen?.effortLevels), new Set(["xhigh", "high", "medium", "low"]));
	const orchestrator = collapsed.find((model) => model.id === "gemini-pro-orchestrator-g1-pro");
	assert.equal(orchestrator?.name, "Orchestrator (Argon)");
	assert.equal(orchestrator?.contextWindow, 1_048_576);
	assert.equal(orchestrator?.effortLevels, undefined);
});

test("bundled Claude 5.5 entries carry the 1M context window", () => {
	const families = toBaseModels(BUNDLED_MODELS.map((model) => model.id));
	for (const id of ["claude-opus-5-5", "claude-sonnet-5-5"]) {
		const model = families.find((family) => family.id === id);
		assert.ok(model, `expected the ${id} family`);
		assert.equal(
			model.contextWindow,
			1_048_576,
			`${id} must keep the 1M window instead of the retired 200k one`,
		);
		assert.deepEqual(new Set(model.effortLevels), new Set(["high", "medium", "low"]));
	}
	const gptOss = families.find((family) => family.id === "gpt-oss-120b");
	assert.equal(gptOss?.contextWindow, 128_000, "gpt-oss-120b keeps its own window");
});

test("discoverModels splits tab-separated agy models lines into clean ids", async () => {
	await withClearedModels(() =>
		withFakeAgy(TAB_MODELS_SCRIPT, async () => {
			const { models, error } = await discoverModels({ forceDiscovery: true });
			assert.equal(error, undefined);
			assert.ok(models.length > 0);
			for (const model of models) {
				assert.equal(model.id.includes("\t"), false, `id still contains a tab: ${JSON.stringify(model.id)}`);
				assert.doesNotMatch(model.id, /\s/, `id still contains whitespace: ${JSON.stringify(model.id)}`);
				assert.doesNotMatch(model.id, /Gemini|Claude|GPT-OSS|Flash|Thinking/);
			}
			const flash = models.find((model) => model.id === "gemini-3.8-flash");
			assert.ok(flash, `expected collapsed gemini-3.8-flash, got ${models.map((m) => m.id).join(",")}`);
			assert.deepEqual(new Set(flash.effortLevels), new Set(["high", "medium", "low"]));
			assert.equal(agySlugForLevel("gemini-3.8-flash", "high"), "gemini-3.8-flash-high");
			assert.equal(agySlugForLevel("gemini-3.8-flash", "low"), "gemini-3.8-flash-low");
			const extra = models.find((model) => model.id === "extra-id");
			assert.ok(extra, "extra columns must not leak into the model id");
			assert.equal(extra.id.includes("extra-column"), false);
		}),
	);
});

const CURRENT_MODELS_SCRIPT = `
if (process.argv[2] === "models") {
  process.stdout.write([
    "gemini-4-argon-medium\\tGemini 4 Argon (Medium)",
    "gemini-4-argon-high\\tGemini 4 Argon (High)",
    "gemini-4-argon-low\\tGemini 4 Argon (Low)",
    "gemini-4-hydrogen-high\\tGemini 4 Hydrogen (High)",
    "gemini-4-hydrogen-xhigh\\tGemini 4 Hydrogen (XHigh)",
    "gemini-4-hydrogen-medium\\tGemini 4 Hydrogen (Medium)",
    "gemini-4-hydrogen-low\\tGemini 4 Hydrogen (Low)",
    "gemini-pro-orchestrator-g1-pro\\tOrchestrator (Argon)",
    "gemini-3.8-flash-high\\tGemini 3.8 Flash (High)",
    "gemini-3.8-flash-medium\\tGemini 3.8 Flash (Medium)",
    "gemini-3.8-flash-low\\tGemini 3.8 Flash (Low)",
  ].join("\\n") + "\\n");
} else {
  process.stdout.write("agy 1.5.9\\n");
}
`;

test("discoverModels parses xhigh and non-effort models from agy models output", async () => {
	await withClearedModels(() =>
		withFakeAgy(CURRENT_MODELS_SCRIPT, async () => {
			const { models, error } = await discoverModels({ forceDiscovery: true });
			assert.equal(error, undefined);
			const hydrogen = models.find((model) => model.id === "gemini-4-hydrogen");
			assert.ok(hydrogen, "expected collapsed gemini-4-hydrogen");
			assert.equal(hydrogen.name, "Gemini 4 Hydrogen");
			assert.deepEqual(new Set(hydrogen.effortLevels), new Set(["xhigh", "high", "medium", "low"]));
			const orchestrator = models.find((model) => model.id === "gemini-pro-orchestrator-g1-pro");
			assert.ok(orchestrator, "expected gemini-pro-orchestrator-g1-pro");
			assert.equal(orchestrator.name, "Orchestrator (Argon)");
			assert.equal(orchestrator.effortLevels, undefined);
			assert.equal(agySlugForLevel("gemini-4-hydrogen", "xhigh"), "gemini-4-hydrogen-xhigh");
			assert.equal(agySlugForLevel("gemini-4-argon", "xhigh"), "gemini-4-argon-high");
			assert.equal(agySlugForLevel("gemini-pro-orchestrator-g1-pro", "xhigh"), "gemini-pro-orchestrator-g1-pro");
		}),
	);
});

test("agyPiExtension registers thinkingLevelMap with xhigh only where supported and resolves slugs", async () => {
	const { getSupportedThinkingLevels } = await import("@earendil-works/pi-ai");
	await withClearedModels(() => {
		let providerConfig;
		agyPiExtension({
			registerProvider(_id, config) {
				providerConfig = config;
			},
			registerCommand() {},
			on() {},
		});
		assert.ok(providerConfig, "extension must register provider");

		const hydrogen = providerConfig.models.find((m) => m.id === "gemini-4-hydrogen");
		assert.ok(hydrogen, "expected gemini-4-hydrogen in registered provider models");
		assert.equal(hydrogen.name, "Gemini 4 Hydrogen (Agy)");
		assert.equal(hydrogen.reasoning, true);
		assert.deepEqual(hydrogen.thinkingLevelMap, {
			minimal: null,
			low: "low",
			medium: "medium",
			high: "high",
			xhigh: "xhigh",
		});
		assert.deepEqual(getSupportedThinkingLevels(hydrogen), ["off", "low", "medium", "high", "xhigh"]);

		const argon = providerConfig.models.find((m) => m.id === "gemini-4-argon");
		assert.ok(argon, "expected gemini-4-argon in registered provider models");
		assert.equal(argon.reasoning, true);
		assert.deepEqual(argon.thinkingLevelMap, {
			minimal: null,
			low: "low",
			medium: "medium",
			high: "high",
			xhigh: null,
		});
		assert.deepEqual(getSupportedThinkingLevels(argon), ["off", "low", "medium", "high"]);

		const gptOss = providerConfig.models.find((m) => m.id === "gpt-oss-120b");
		assert.ok(gptOss, "expected gpt-oss-120b in registered provider models");
		assert.deepEqual(gptOss.thinkingLevelMap, {
			minimal: null,
			low: null,
			medium: "medium",
			high: null,
			xhigh: null,
		});
		assert.deepEqual(getSupportedThinkingLevels(gptOss), ["off", "medium"]);

		const orchestrator = providerConfig.models.find((m) => m.id === "gemini-pro-orchestrator-g1-pro");
		assert.ok(orchestrator, "expected gemini-pro-orchestrator-g1-pro in registered provider models");
		assert.equal(orchestrator.name, "Orchestrator (Argon) (Agy)");
		assert.equal(orchestrator.reasoning, false);
		assert.equal(orchestrator.thinkingLevelMap, undefined);
		assert.deepEqual(getSupportedThinkingLevels(orchestrator), ["off"]);

		assert.equal(agySlugForLevel("gemini-4-hydrogen", "xhigh"), "gemini-4-hydrogen-xhigh");
		assert.equal(agySlugForLevel("gemini-4-hydrogen", "max"), "gemini-4-hydrogen-xhigh");
		assert.equal(agySlugForLevel("gemini-4-hydrogen", "high"), "gemini-4-hydrogen-high");
		assert.equal(agySlugForLevel("gemini-4-hydrogen", "medium"), "gemini-4-hydrogen-medium");
		assert.equal(agySlugForLevel("gemini-4-hydrogen", "low"), "gemini-4-hydrogen-low");
		assert.equal(agySlugForLevel("gemini-4-hydrogen", "minimal"), "gemini-4-hydrogen-low");
		assert.equal(agySlugForLevel("gemini-4-hydrogen", "off"), "gemini-4-hydrogen-low");
		assert.equal(agySlugForLevel("gemini-4-hydrogen", undefined), "gemini-4-hydrogen-low");
		assert.equal(agySlugForLevel("gemini-4-argon", "xhigh"), "gemini-4-argon-high");
		assert.equal(agySlugForLevel("gpt-oss-120b", "xhigh"), "gpt-oss-120b-medium");
		assert.equal(agySlugForLevel("gemini-pro-orchestrator-g1-pro", "xhigh"), "gemini-pro-orchestrator-g1-pro");
	});
});

test("streamAgy forwards resolved -xhigh and non-effort model slugs to the CLI", async () => {
	const recordedFile = join(tmpdir(), `agy-pi-slug-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
	try {
		await withClearedModels(async () => {
			agyPiExtension({
				registerProvider() {},
				registerCommand() {},
				on() {},
			});

			for (const [modelId, reasoning, expectedSlug] of [
				["gemini-4-hydrogen", "xhigh", "gemini-4-hydrogen-xhigh"],
				["gemini-4-argon", "xhigh", "gemini-4-argon-high"],
				["gemini-pro-orchestrator-g1-pro", "high", "gemini-pro-orchestrator-g1-pro"],
			]) {
				const events = await withFakeAgy(
					`require("fs").writeFileSync(${JSON.stringify(recordedFile)}, JSON.stringify(process.argv.slice(2))); process.stdout.write("ok");`,
					() =>
						collectEvents(
							streamAgy(
								{ ...fakeModel(), id: modelId },
								{ messages: [{ role: "user", content: "hi", timestamp: 1 }] },
								{ reasoning },
							),
						),
				);
				assert.equal(events.at(-1)?.type, "done");
				const argv = JSON.parse(readFileSync(recordedFile, "utf8"));
				assert.deepEqual(argv, ["--model", expectedSlug, "-p", "USER:\nhi"]);
			}
		});
	} finally {
		try {
			rmSync(recordedFile, { force: true });
		} catch { /* best-effort cleanup */ }
	}
});

test("agyArgs pins --model on the argv path with -p", () => {
	const args = agyArgs("gemini-3.6-flash-high", "hello");
	assert.deepEqual(args, ["--model", "gemini-3.6-flash-high", "-p", "hello"]);
});

test("agyArgs keeps --model on oversized prompts via the stdin --print path", () => {
	const oversized = "x".repeat(100_001);
	assert.ok(Buffer.byteLength(oversized) > 100_000, "oversized prompt must exceed the argv limit");
	const args = agyArgs("gemini-3.6-flash-high", oversized);
	assert.equal(args[0], "--model", "--model must stay first on the fallback path (#92)");
	assert.equal(args[1], "gemini-3.6-flash-high", "the selected model must be pinned (#92)");
	assert.ok(args.includes("--print"), "oversized prompt must use the legacy stdin path");
	assert.ok(!args.includes("-p"), "fallback must not pass the prompt as an argv value");
	assert.ok(!args.some((a) => a.length > 100_000), "fallback must not put the raw prompt in argv");
});

test("agyArgs at the exact byte limit still uses the argv path", () => {
	const atLimit = "x".repeat(100_000);
	assert.equal(Buffer.byteLength(atLimit), 100_000);
	assert.equal(agyArgs("gpt-oss-120b-medium", atLimit)[2], "-p");
});

test("streamAgy passes --model to the legacy stdin path for oversized prompts", async () => {
	const recordedFile = join(tmpdir(), `agy-pi-argv-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
	const events = await withFakeAgy(
		`require("fs").writeFileSync(${JSON.stringify(recordedFile)}, JSON.stringify(process.argv.slice(1))); process.stdin.resume(); process.stdin.on("data", () => {}); process.stdin.on("end", () => { process.stdout.write("ok"); });`,
		() =>
			collectEvents(
				streamAgy(fakeModel(), {
					messages: [{ role: "user", content: "x".repeat(100_001), timestamp: 1 }],
				}),
			),
	);
	try {
		const done = events.at(-1);
		assert.equal(done?.type, "done");
		const argv = JSON.parse(readFileSync(recordedFile, "utf8"));
		assert.ok(argv.includes("--model"), "the model flag must not be dropped on oversized prompts");
		assert.ok(argv.includes("gemini-3.6-flash-high"), "the selected model must reach the CLI");
		assert.ok(argv.includes("--print"), "the oversized prompt must go through stdin");
		assert.ok(!argv.includes("-p"), "the oversized prompt must not be passed as an argv value");
	} finally {
		try {
			rmSync(recordedFile, { force: true });
		} catch { /* best-effort cleanup */ }
	}
});

test("resolveTurnTimeoutMs honors a positive finite timeout and falls back to the internal default", () => {
	assert.equal(DEFAULT_TURN_TIMEOUT_MS, 180_000);
	assert.equal(resolveTurnTimeoutMs(5_000), 5_000);
	assert.equal(resolveTurnTimeoutMs(0), DEFAULT_TURN_TIMEOUT_MS);
	assert.equal(resolveTurnTimeoutMs(-1), DEFAULT_TURN_TIMEOUT_MS);
	assert.equal(resolveTurnTimeoutMs(NaN), DEFAULT_TURN_TIMEOUT_MS);
	assert.equal(resolveTurnTimeoutMs(Infinity), DEFAULT_TURN_TIMEOUT_MS);
	assert.equal(resolveTurnTimeoutMs(undefined), DEFAULT_TURN_TIMEOUT_MS);
	assert.equal(resolveTurnTimeoutMs("100"), DEFAULT_TURN_TIMEOUT_MS);
});

function fakeSignal() {
	return {
		aborted: false,
		_adds: 0,
		_removes: 0,
		addEventListener() {
			this._adds += 1;
		},
		removeEventListener() {
			this._removes += 1;
		},
	};
}

function streamFromFakeAgy(script, options) {
	return withFakeAgy(script, () =>
		collectEvents(
			streamAgy(fakeModel(), { messages: [{ role: "user", content: "hi", timestamp: 1 }] }, options),
		),
	);
}

test("streamAgy emits each chunk once on a stable content index (two-chunk response)", async () => {
	const events = await streamFromFakeAgy(
		`process.stdout.write("Hello "); setTimeout(() => { process.stdout.write("world"); }, 40);`,
	);

	assert.deepEqual(
		events.map((event) => event.type),
		["start", "text_start", "text_delta", "text_delta", "text_end", "done"],
	);
	for (const event of events) {
		if (event.type.startsWith("text_")) {
			assert.equal(event.contentIndex, 0, "content index must stay stable");
		}
	}
	const deltas = events
		.filter((event) => event.type === "text_delta")
		.map((event) => event.delta);
	assert.equal(deltas.join(""), "Hello world");
	const done = events.at(-1);
	assert.equal(done.type, "done");
	assert.equal(done.message.stopReason, "stop");
	const blocks = done.message.content.filter((block) => block.type === "text");
	assert.equal(blocks.length, 1, "text must appear exactly once in the final message");
	assert.equal(blocks[0].text, "Hello world");
	const fullText = blocks[0].text;
	assert.equal(
		(fullText.match(/Hello world/g) ?? []).length,
		1,
		"the response text must not be re-emitted",
	);
});

test("streamAgy surfaces a nonzero exit as an error carrying captured stderr", async () => {
	const events = await streamFromFakeAgy(
		`process.stderr.write("something broke\\n"); process.exit(1);`,
	);

	assert.deepEqual(
		events.map((event) => event.type),
		["start", "error"],
	);
	const error = events.at(-1);
	if (error?.type !== "error") return;
	assert.equal(error.reason, "error");
	assert.equal(error.error.stopReason, "error");
	assert.match(error.error.errorMessage ?? "", /something broke/);
	const text = error.error.content.find((block) => block.type === "text")?.text ?? "";
	assert.ok(text.includes("something broke"));
	assert.ok(!text.includes("No response from agy."));
});

test("streamAgy reports a timeout as an error and clears the timer", async () => {
	const signal = fakeSignal();
	const events = await streamFromFakeAgy(
		`setInterval(() => {}, 1000);`,
		{ timeoutMs: 300, signal },
	);

	assert.equal(signal._adds, 1, "abort listener must be attached");
	assert.equal(signal._removes, 1, "abort listener must be detached after the turn");
	assert.deepEqual(events.map((event) => event.type), ["start", "error"]);
	const error = events.at(-1);
	if (error?.type !== "error") return;
	assert.equal(error.error.stopReason, "error");
	assert.match(error.error.errorMessage ?? "", /agy timed out after 300ms/);
	const text = error.error.content.find((block) => block.type === "text")?.text ?? "";
	assert.ok(text.includes("timed out after 300ms"));
	assert.ok(!text.includes("No response from agy."));
});

test("streamAgy reports a mid-flight abort as the aborted stop reason", async () => {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), 100);
	let events;
	try {
		events = await streamFromFakeAgy(
			`process.stdout.write("partial"); setInterval(() => {}, 1000);`,
			{ signal: controller.signal },
		);
	} finally {
		clearTimeout(timer);
	}

	const error = events.at(-1);
	if (error?.type !== "error") return;
	assert.equal(error.reason, "aborted");
	assert.equal(error.error.stopReason, "aborted");
	assert.equal(error.error.errorMessage, "Request was aborted");
});

test("streamAgy keeps a genuinely empty successful run distinct from failures", async () => {
	const events = await streamFromFakeAgy(`process.exit(0);`);

	assert.deepEqual(
		events.map((event) => event.type),
		["start", "text_start", "text_delta", "text_end", "done"],
	);
	const done = events.at(-1);
	if (done?.type !== "done") return;
	assert.equal(done.reason, "stop");
	assert.equal(done.message.stopReason, "stop");
	const text = done.message.content.find((block) => block.type === "text")?.text ?? "";
	assert.equal(text, "No response from agy.");
});

test("streamAgy detaches the abort listener on a successful turn without a signal", async () => {
	const signal = fakeSignal();
	const events = await streamFromFakeAgy(`process.exit(0);`, { signal });
	assert.equal(signal._adds, 1);
	assert.equal(signal._removes, 1, "abort listener must be detached on success");
	assert.deepEqual(events.map((event) => event.type), ["start", "text_start", "text_delta", "text_end", "done"]);
});

test("streamAgy emits actionable setup guidance and leaves no stranded timer when the binary is missing", async () => {
	const previousBin = process.env.AGY_PI_BIN;
	process.env.AGY_PI_BIN = missingBin();
	try {
		const events = await collectEvents(
			streamAgy(fakeModel(), { messages: [{ role: "user", content: "hi", timestamp: 1 }] }),
		);
		assert.deepEqual(events.map((event) => event.type), ["start", "error"]);
		const error = events.at(-1);
		if (error?.type !== "error") return;
		const text = error.error.content.find((block) => block.type === "text")?.text ?? "";
		assert.match(text, /agy-pi could not use the local agy CLI/);
		assert.match(text, /failed to launch/);
		assert.ok(!text.includes("No response from agy."));
	} finally {
		restoreEnv("AGY_PI_BIN", previousBin);
	}
});

test("panel distinguishes registered models from a new catalog pending reload", async () => {
	await withClearedModels(() => withFakeAgy(
		'if (process.argv[2] === "models") process.stdout.write("new-model\\tNew Model\\n");',
		async () => {
			let command;
			let registeredCount;
			agyPiExtension({
				registerProvider(_id, config) { registeredCount = config.models.length; },
				registerCommand(_name, config) { command = config; },
				on() {},
			});
			assert.ok(registeredCount > 1);
			// Settle the load-time background probe before this fixture is torn down.
			await refreshCatalogCache();
			await command.handler("update", { ui: { notify() {} } });
			const choices = ["Models (registered)", "Back", "Configuration (source presence)", "Close"];
			const menus = [];
			await command.handler("", {
				mode: "tui",
				hasUI: true,
				ui: { async select(title, options) { menus.push(options); return title !== "agy-pi (read-only)" && options.includes("Next") ? "Next" : choices.shift(); } },
			});
			const text = menus.map((options) => options[0]?.startsWith("• ") ? options[0].slice(2) : "").join("");
			assert.match(text, new RegExp(`Registered models: ${registeredCount}`));
			assert.match(text, /Latest discovered models: 1 \(requires \/reload\)/);
			assert.match(text, /Latest catalog source: CLI discovery \(requires \/reload\)/);
			assert.doesNotMatch(text, /new-model/);
		},
	));
});

test("bare /agy-pi shows only read-only counts/status and keeps explicit commands unchanged", async () => {
	const previousBin = process.env.AGY_PI_BIN;
	const previousModels = process.env.AGY_PI_MODELS;
	const adversarialSecret = "sk-ABC123";
	const ordinarySecret = "ordinary-looking-model-secret";
	const adversarialUrl = "https://user:password@example.invalid/private?token=raw-secret";
	const adversarialEmail = "person@example.invalid";
	const userPathModelId = "opencode/alice.smith";
	const adversarialJwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJzZWNyZXQifQ.signature";
	const adversarialAnsi = "\u001b[31mansi-secret\u001b[0m";
	process.env.AGY_PI_BIN = "/tmp/agy-panel-user@example.invalid/bin";
	process.env.AGY_PI_MODELS = [
		"safe-panel-model",
		adversarialSecret,
		ordinarySecret,
		adversarialUrl,
		adversarialEmail,
		userPathModelId,
		adversarialJwt,
		adversarialAnsi,
		"credential-token-value",
	].join(",");

	try {
		let command;
		let providerRegistrations = 0;
		const sessionHandlers = [];
		const pi = {
			registerProvider() {
				providerRegistrations += 1;
			},
			registerCommand(_name, config) {
				command = config;
			},
			on(event, handler) {
				if (event === "session_start") sessionHandlers.push(handler);
			},
		};
		agyPiExtension(pi);
		assert.ok(command, "extension should register /agy-pi");
		assert.equal(providerRegistrations, 1);
		assert.equal(sessionHandlers.length, 1);

		const selections = [];
		const panelChoices = [
			"Provider status",
			"Back",
			"Configuration (source presence)",
			"Back",
			"Models (registered)",
			"Back",
			"Help / navigation",
			"Back",
			"Close",
		];
		const panelContext = {
			mode: "tui",
			hasUI: true,
			ui: {
				async select(title, options) {
					selections.push({ title, options });
					return title !== "agy-pi (read-only)" && options.includes("Next") ? "Next" : panelChoices.shift();
				},
				notify() {
					throw new Error("the read-only panel must not notify");
				},
			},
		};

		await command.handler("", panelContext);
		assert.ok(selections.length > 21);
		assert.equal(panelChoices.length, 0);
		assert.deepEqual(selections[0].options, [
			"Provider status",
			"Configuration (source presence)",
			"Models (registered)",
			"Help / navigation",
			"Close",
		]);
		const panelText = JSON.stringify(selections);
		const detailText = selections.map(({ options }) => options[0]?.startsWith("• ") ? options[0].slice(2) : "").join("");
		assert.equal(panelText.includes(adversarialSecret), false);
		assert.equal(panelText.includes(ordinarySecret), false);
		assert.equal(panelText.includes(adversarialUrl), false);
		assert.equal(panelText.includes(adversarialEmail), false);
		assert.equal(panelText.includes(userPathModelId), false);
		assert.equal(panelText.includes(adversarialJwt), false);
		assert.equal(panelText.includes(adversarialAnsi), false);
		assert.equal(panelText.includes("safe-panel-model"), false);
		assert.equal(panelText.includes("/tmp/agy-panel-user@example.invalid/bin"), false);
		assert.match(panelText, /Registered models: \d+/);
		assert.match(detailText, /CLI model availability not checked/);
		assert.equal(providerRegistrations, 1, "panel selection must not update provider registration");

		let detailCancelledSelects = 0;
		const detailCancellationChoices = ["Provider status", undefined];
		await command.handler("", {
			mode: "tui",
			hasUI: true,
			ui: {
				async select() {
					detailCancelledSelects += 1;
					return detailCancellationChoices.shift();
				},
				notify() {
					throw new Error("cancelling the detail must not notify");
				},
			},
		});
		assert.equal(detailCancelledSelects, 2);

		let cancelledSelects = 0;
		await command.handler("", {
			mode: "tui",
			hasUI: true,
			ui: {
				async select() {
					cancelledSelects += 1;
					return undefined;
				},
				notify() {
					throw new Error("cancelling the panel must not notify");
				},
			},
		});
		assert.equal(cancelledSelects, 1);

		let nonTuiSelects = 0;
		const nonTuiNotifications = [];
		await command.handler("", {
			mode: "print",
			hasUI: false,
			ui: {
				async select() {
					nonTuiSelects += 1;
					throw new Error("non-TUI bare command must not open the panel");
				},
				notify(message) {
					nonTuiNotifications.push(message);
				},
			},
		});
		assert.equal(nonTuiSelects, 0);
		assert.ok(nonTuiNotifications.length > 0);

		let explicitSelects = 0;
		const explicitNotifications = [];
		await command.handler("help", {
			mode: "tui",
			hasUI: true,
			ui: {
				async select() {
					explicitSelects += 1;
					throw new Error("explicit subcommands must not open the panel");
				},
				notify(message) {
					explicitNotifications.push(message);
				},
			},
		});
		assert.equal(explicitSelects, 0);
		assert.deepEqual(explicitNotifications, [
			"Usage: /agy-pi [status|models|test|update|help]",
			"Set AGY_PI_BIN to override the agy executable.",
			"Set AGY_PI_MODELS to register a custom comma-separated model list.",
		]);
	} finally {
		restoreEnv("AGY_PI_BIN", previousBin);
		restoreEnv("AGY_PI_MODELS", previousModels);
	}
});
