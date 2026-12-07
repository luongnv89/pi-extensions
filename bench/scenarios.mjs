// Benchmark scenarios for the extensions' in-process hot paths.
// Each scenario builds its frozen input once (setup) and then runs the extension code (run).
// The real end-to-end turn also spawns an external CLI (opencode, claude, cursor-agent, grok, agy);
// that subprocess wait is outside this repo's code and is not measured here.
import * as inputs from "./inputs.mjs";

const ext = (path) => import(new URL("../extensions/" + path, import.meta.url).href);

const COLOR = { dim: 2, warning: 33, error: 31, success: 32, mdLink: 34, mdHeading: 35, accent: 36, muted: 90, text: 37 };
const theme = {
	fg: (color, text) => "\x1b[" + (COLOR[color] ?? 39) + "m" + text + "\x1b[39m",
	bold: (text) => "\x1b[1m" + text + "\x1b[22m",
};

export const scenarios = {
	"opencode-turn": {
		why: "opencode-pi is the largest extension; every model turn filters the streamed reply for tool-call markers, parses the final reply, and reads the transcript.",
		reps: 2,
		async setup() {
			const mod = await ext("opencode-pi/dist/index.js");
			const reply = inputs.markerReply(21, 60);
			const prose = inputs.paragraph(inputs.rng(22), 1500);
			return {
				mod,
				reply,
				replyChunks: inputs.chunks(reply, 23),
				proseChunks: inputs.chunks(prose, 24),
				allowed: new Set(["read", "write", "edit", "bash", "grep", "glob", "ls"]),
				apiModels: inputs.openCodeApiModels(600),
				transcript: inputs.transcriptConversation(25, 150),
			};
		},
		run(s) {
			const out = {};
			for (const [key, parts] of [["streamReply", s.replyChunks], ["streamProse", s.proseChunks]]) {
				const filter = s.mod.createMarkerStreamFilter();
				let shown = "";
				for (const part of parts) shown += filter.push(part);
				shown += filter.finish("");
				out[key] = shown;
			}
			out.parsed = s.mod.parseToolCallResponse(s.reply, s.allowed);
			out.parsedAny = s.mod.parseToolCalls(s.reply);
			out.isMarker = s.mod.isToolCallMarkerResponse(s.reply);
			out.models = s.mod.parseApiModels(s.apiModels);
			out.conversation = s.mod.conversationMessages(s.transcript.messages).length;
			out.tools = s.mod.resolveTurnTools(s.transcript).map((tool) => tool.name);
			out.systemPrompt = s.mod.resolveTurnSystemPrompt(s.transcript);
			return out;
		},
	},
	"bridge-prompts": {
		why: "claude-code-pi, cursor-pi, grok-pi and agy-pi serialize the whole Pi context into one prompt and parse the CLI's output on every turn.",
		reps: 40,
		async setup() {
			const [claude, cursor, grok, agy] = await Promise.all([
				ext("claude-code-pi/dist/index.js"),
				ext("cursor-pi/dist/index.js"),
				ext("grok-pi/src/cli.ts"), // grok-pi ships its TypeScript sources (noEmit)
				ext("agy-pi/dist/index.js"),
			]);
			const reply = inputs.markerReply(31, 40);
			const agyModels = [];
			for (let i = 0; i < 400; i++) agyModels.push("model-" + (i % 90) + ["", "-low", "-medium", "-high", "-xhigh"][i % 5] + (i % 3 === 0 ? "\tModel " + i : ""));
			return {
				claude, cursor, grok, agy, reply,
				context: inputs.conversation(32, 120),
				transcript: inputs.transcriptConversation(33, 120),
				claudeOut: inputs.claudeStreamJson(34, 300),
				cursorModels: Array.from({ length: 300 }, (_, i) => (i % 9 === 0 ? "  noise line" : "model-" + i + "[fast=true] - Model " + i)).join("\n"),
				grokOut: JSON.stringify({ text: reply, stopReason: "stop", usage: { input_tokens: 10, output_tokens: 20 }, total_cost_usd: 0.01 }),
				grokNoisy: "warning: noisy prefix\n" + JSON.stringify({ text: reply, stopReason: "stop" }) + "\ntrailing",
				agyModels: agyModels.join("\n"),
			};
		},
		run(s) {
			const out = {};
			out.claudePrompt = s.claude.buildPrompt(s.context);
			out.claudePromptTranscript = s.claude.buildPrompt(s.transcript);
			out.claudeParsed = s.claude.parseClaudeOutput(s.claudeOut);
			out.claudeInput = s.claude.buildStreamJsonInput([], out.claudePrompt).length;
			out.cursorPrompt = s.cursor.buildPrompt(s.context);
			out.cursorCalls = s.cursor.parseToolCalls(s.reply);
			out.cursorModels = s.cursor.parseModelsList(s.cursorModels);
			out.grokPrompt = s.grok.buildPrompt(s.context);
			out.grokSplit = s.grok.splitResponse(s.reply);
			out.grokParsed = s.grok.parseGrokCliOutput(s.grokOut);
			out.grokRecovered = s.grok.parseGrokCliOutput(s.grokNoisy);
			out.agyModels = s.agy.toBaseModels(s.agy.parseAgyModelsOutput(s.agyModels));
			return out;
		},
	},
	"statusline-render": {
		why: "statusline-pi re-renders the footer on every UI tick and re-aggregates the session cost from the branch; its render loop was a reported lag source (#160).",
		reps: 80,
		async setup() {
			const [index, cost, system] = await Promise.all([
				ext("statusline-pi/dist/index.js"),
				ext("statusline-pi/dist/cost.js"),
				ext("statusline-pi/dist/system.js"),
			]);
			const rates = {
				"anthropic/claude-sonnet": { cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } },
				"openai/gpt-main": { cost: { input: 2, output: 8, cacheRead: 0.2, cacheWrite: 0 } },
				"opencode-cli/opencode/free-model": { cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
			};
			const branch = inputs.sessionBranch(41, 3000);
			const ctx = {
				model: { id: "gpt-main", provider: "openai", contextWindow: 400000, ...rates["openai/gpt-main"] },
				models: { resolve: (spec) => rates[spec] },
				sessionManager: { getBranch: () => branch },
				getContextUsage: () => ({ tokens: 123456 }),
			};
			return { index, cost, system, ctx };
		},
		run(s) {
			const out = { lines: [] };
			const state = s.cost.aggregateSessionCostFromContext(s.ctx);
			out.state = state;
			const costText = s.cost.formatCostSection(theme, state, s.ctx);
			const usage = { contextWindow: 400000, usedTokens: 123456, usedRatio: 0.30864, remainingTokens: 276544, remainingPercent: 69.136 };
			for (let width = 20; width <= 220; width += 4) {
				const branchName = "feature/" + "long-branch-name-日本語-".repeat(1 + (width % 3)) + width;
				const segments = {
					dir: theme.fg("dim", "~/buildspace/project-" + width),
					git: s.index.formatGitSection(theme, branchName, width % 7, width % 5 === 0 ? 100 + width : undefined),
					compactGit: s.index.formatGitSection(theme, branchName, width % 7, undefined, s.index.getNarrowBranchWidth(width)),
					context: s.index.formatContextSection(theme, usage, width % 2 ? "Smart" : "Dumb"),
					speed: theme.fg("success", (30 + (width % 40)) + ".2 tps"),
					cost: costText,
					sys: s.system.formatSystemSection(theme, { cpuPercent: width % 100, memPercent: (width * 3) % 100 }),
					model: theme.fg("accent", "gpt-main · high"),
				};
				out.lines.push(s.index.formatResponsiveStatusline(segments, theme.fg("dim", " │ "), width));
			}
			return out;
		},
	},
	"panels-and-accounting": {
		why: "subagents-pi, timestamp-pi and pi-fusion redraw fleet panels and timestamp lines and re-add token usage as agents report progress.",
		reps: 5,
		async setup() {
			const [render, timestamp, delegate, router, metrics, indicator] = await Promise.all([
				ext("subagents-pi/dist/render.js"),
				ext("timestamp-pi/dist/index.js"),
				ext("pi-fusion/dist/delegate-result.js"),
				ext("pi-fusion/dist/router.js"),
				ext("pi-fusion/dist/metrics.js"),
				ext("pi-fusion/dist/indicator.js"),
			]);
			return {
				render, timestamp, delegate, router, metrics, indicator,
				rows: inputs.fleetRows(120),
				entries: inputs.sessionBranch(51, 4000),
				bigText: inputs.paragraph(inputs.rng(52), 6000),
				smallText: inputs.paragraph(inputs.rng(53), 40),
			};
		},
		run(s) {
			const out = { fleet: [], stamps: [], routes: [] };
			for (const width of [24, 40, 60, 80, 100, 120, 160, 200]) {
				out.fleet.push(s.render.renderFleetLines(theme, s.rows, { companionReady: true, enabled: true }, width));
				out.fleet.push(s.render.renderFleetLines(theme, s.rows.slice(0, 3), { companionReady: true, enabled: true }, width));
			}
			out.fleet.push(s.render.renderFleetLines(theme, [], { companionReady: false, enabled: true }, 80));
			const now = 1_800_000_000_000 + 4000 * 7000;
			for (let i = 0; i < s.entries.length; i++) {
				const entry = s.entries[i];
				if (entry.type === "custom" && entry.customType === "timestamp-pi") out.stamps.push(s.timestamp.formatTimestampLine(entry.data, now));
				if (i % 8 === 0) out.stamps.push(String(s.timestamp.hasDuplicateTimestampEntry(s.entries.slice(0, i + 1), i % 16 ? "assistant" : "user", 1_800_000_000_000 + i * 7000 + 300)));
				if (i % 50 === 0) out.stamps.push(s.timestamp.computeCacheStatus(1_800_000_000_000 + i * 7000, now, 30 * 60_000));
			}
			out.usage = s.delegate.aggregateSessionEntryUsage(s.entries);
			out.totals = out.usage ? s.delegate.tokenTotalsFromUsage(out.usage) : undefined;
			out.big = s.delegate.truncateDelegateContent(s.bigText).text;
			out.small = s.delegate.truncateDelegateContent(s.smallText).truncated;
			for (let i = 0; i < 128; i++) {
				out.routes.push(s.router.decideRoute({ delegations: i, consecutiveFailures: i % 5, cleanDelegations: i % 9, sidekickUpgraded: Boolean(i & 1), mainEscalated: Boolean(i & 2), hasUpgrade: Boolean(i & 4), hasFrontier: Boolean(i & 8) }));
				out.routes.push(s.indicator.formatIdleStatus({ sidekick: { provider: "openai", modelId: "vendor/gpt-mini-" + i }, delegations: i, maxDelegations: 200, saved: i / 7, struggling: i % 5 === 4, escalatedMain: i % 6 === 0 ? { provider: "anthropic", modelId: "claude-opus" } : undefined }));
				out.routes.push(s.metrics.formatTokens(i * 1234) + " " + s.metrics.formatUsd(i / 13));
			}
			return out;
		},
	},
};
