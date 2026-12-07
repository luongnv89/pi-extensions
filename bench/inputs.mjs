// Frozen benchmark inputs: everything is generated from fixed seeds, so every run sees the same bytes.
// Do not edit after the baseline is recorded; RUN_DIR/bench-inputs.sha256 pins this file.

export function rng(seed) {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const WORDS = ("the session model tool call reads file src index render parse output error retry cache token " +
	"prompt agent branch commit diff patch build test stream marker reply status context window cost usage " +
	"naïve café 日本語 emoji 🚀 path/to/module.ts --flag=value {json} [list] <tag> \"quoted\" back\\slash").split(" ");

export function words(next, count) {
	const out = [];
	for (let i = 0; i < count; i++) out.push(WORDS[Math.floor(next() * WORDS.length)]);
	return out.join(" ");
}

export function paragraph(next, lines, wordsPerLine = 14) {
	const out = [];
	for (let i = 0; i < lines; i++) out.push(words(next, 4 + Math.floor(next() * wordsPerLine)));
	return out.join("\n");
}

const TOOL_NAMES = ["read", "write", "edit", "bash", "grep", "glob", "ls", "webfetch", "todo", "delegate", "advisor", "mcp_search"];

export function tools() {
	return TOOL_NAMES.map((name, index) => ({
		name,
		description: name + " tool: " + words(rng(100 + index), 18),
		parameters: {
			type: "object",
			properties: {
				path: { type: "string", description: "Target path" },
				pattern: { type: "string" },
				limit: { type: "number", minimum: 1 },
				options: { type: "object", properties: { recursive: { type: "boolean" }, depth: { type: "number" } } },
			},
			required: ["path"],
		},
	}));
}

/** A Pi 0.x style context: prompt and tools on the context, mixed user/assistant/toolResult transcript. */
export function conversation(seed, turns) {
	const next = rng(seed);
	const messages = [];
	for (let turn = 0; turn < turns; turn++) {
		const base = turn * 10;
		messages.push({ role: "user", content: turn % 3 === 0 ? paragraph(next, 3) : [{ type: "text", text: paragraph(next, 2) }], timestamp: base + 1 });
		const toolName = TOOL_NAMES[turn % TOOL_NAMES.length];
		const callId = "call_" + seed + "_" + turn;
		messages.push({
			role: "assistant",
			content: [
				{ type: "thinking", thinking: words(next, 20) },
				{ type: "text", text: paragraph(next, 2) },
				{ type: "toolCall", id: callId, name: toolName, arguments: { path: "src/" + words(next, 1) + ".ts", pattern: words(next, 3), limit: 1 + (turn % 50) } },
			],
			provider: turn % 4 === 0 ? "anthropic" : "openai",
			model: turn % 4 === 0 ? "claude-sonnet" : "gpt-main",
			usage: usage(next),
			stopReason: "toolUse",
			timestamp: base + 2,
		});
		messages.push({ role: "toolResult", toolCallId: callId, toolName, content: [{ type: "text", text: paragraph(next, 6) }], isError: turn % 17 === 0, timestamp: base + 3 });
		messages.push({ role: "assistant", content: [{ type: "text", text: paragraph(next, 4) }], provider: "openai", model: "gpt-main", usage: usage(next), stopReason: "stop", timestamp: base + 4 });
	}
	return { systemPrompt: "You are Pi, a coding agent.\n\n" + paragraph(rng(seed + 1), 30), messages, tools: tools() };
}

/** The same conversation in the Pi 1.x shape: prompt and tools live in leading system messages. */
export function transcriptConversation(seed, turns) {
	const base = conversation(seed, turns);
	const declared = tools();
	return {
		messages: [
			{ role: "system", content: base.systemPrompt, toolsAdded: declared.slice(0, 9), sections: { env: "cwd: /repo", date: "2026-01-01" }, timestamp: 0 },
			...base.messages.slice(0, base.messages.length >> 1),
			{ role: "system", content: "", toolsAdded: declared.slice(9), toolsRemoved: [{ name: "webfetch" }], sections: { date: null, mode: "plan" }, timestamp: 1 },
			...base.messages.slice(base.messages.length >> 1),
		],
	};
}

export function usage(next) {
	const input = Math.floor(next() * 40000);
	const output = Math.floor(next() * 4000);
	const cacheRead = Math.floor(next() * 90000);
	const cacheWrite = Math.floor(next() * 9000);
	const cost = { input: input * 3e-6, output: output * 15e-6, cacheRead: cacheRead * 3e-7, cacheWrite: cacheWrite * 3.75e-6 };
	return { input, output, cacheRead, cacheWrite, totalTokens: input + output + cacheRead + cacheWrite, cost: { ...cost, total: cost.input + cost.output + cost.cacheRead + cacheWrite * 0 + cost.cacheWrite } };
}

/** A model reply made of prose with tool-call markers in it; some markers are malformed on purpose. */
export function markerReply(seed, calls) {
	const next = rng(seed);
	const parts = [];
	for (let i = 0; i < calls; i++) {
		parts.push(paragraph(next, 2));
		const payload = JSON.stringify({ name: TOOL_NAMES[i % TOOL_NAMES.length], arguments: { path: "src/" + i + ".ts", content: paragraph(next, 12) + " </pi_tool_call> inside a string", limit: i } });
		if (i % 11 === 5) parts.push("<pi_tool_call>" + payload.slice(0, -1) + "</pi_tool_call>");
		else if (i % 13 === 7) parts.push("<pi_tool_call>" + payload + "\\n</pi_tool-call>");
		else parts.push("<pi_tool_call>" + payload + "</pi_tool_call>");
	}
	parts.push(paragraph(next, 2));
	return parts.join("\n");
}

export function chunks(text, seed) {
	const next = rng(seed);
	const out = [];
	for (let i = 0; i < text.length; ) {
		const size = 1 + Math.floor(next() * 48);
		out.push(text.slice(i, i + size));
		i += size;
	}
	return out;
}

export function openCodeApiModels(count) {
	const next = rng(7);
	const data = [];
	for (let i = 0; i < count; i++) {
		const free = i % 3 === 0;
		data.push({
			providerID: i % 5 === 4 ? "other" : "opencode",
			modelID: (i % 7 === 0 ? "opencode/" : "") + "model-" + i + (free ? "-free" : ""),
			name: "Model " + i + " " + words(next, 2),
			status: i % 9 === 8 ? "deprecated" : "active",
			cost: [{ input: free ? 0 : 3, output: free ? 0 : 15, cache: { read: free ? 0 : 0.3, write: free ? 0 : 3.75 } }],
			limit: { context: 200000 + i * 1000, output: 8000 + i },
			capabilities: { reasoning: i % 2 === 0, attachment: i % 4 === 0, toolcall: true, input: { text: true, image: i % 4 === 0 } },
			variants: i % 2 === 0 ? { low: {}, medium: {}, high: {} } : {},
		});
	}
	return JSON.stringify({ data });
}

export function claudeStreamJson(seed, events) {
	const next = rng(seed);
	const lines = [JSON.stringify({ type: "system", subtype: "init", model: "claude-sonnet-5", tools: [] })];
	for (let i = 0; i < events; i++) {
		lines.push(JSON.stringify({ type: "assistant", message: { role: "assistant", model: "claude-sonnet-5", content: [{ type: "text", text: paragraph(next, 3) }], usage: { input_tokens: 10 + i, output_tokens: 20 + i } } }));
		if (i % 10 === 3) lines.push("plain text line that is not JSON " + words(next, 5));
		if (i % 10 === 6) lines.push("42");
	}
	lines.push(JSON.stringify({
		type: "result", subtype: "success", is_error: false, result: paragraph(next, 20), stop_reason: "end_turn", total_cost_usd: 0.1234,
		usage: { input_tokens: 1200, output_tokens: 800, cache_read_input_tokens: 50000, cache_creation_input_tokens: 3000 },
		modelUsage: { "claude-sonnet-5": { inputTokens: 1200, outputTokens: 800 }, "claude-haiku-5": { inputTokens: 300, outputTokens: 20 } },
	}));
	return lines.join("\n") + "\n";
}

export function sessionBranch(seed, entries) {
	const next = rng(seed);
	const out = [];
	for (let i = 0; i < entries; i++) {
		const kind = i % 6;
		if (kind === 0) out.push({ type: "message", message: { role: "user", content: words(next, 12), timestamp: 1_800_000_000_000 + i * 7000 } });
		else if (kind === 5) out.push({ type: "custom", customType: i % 12 === 5 ? "timestamp-pi" : "other-ext", data: { role: i % 24 === 5 ? "user" : "assistant", kind: "reply", timestamp: 1_800_000_000_000 + i * 7000 } });
		else if (i % 97 === 96) out.push({ type: "compaction", usage: usage(next) });
		else {
			const priced = i % 5 !== 3;
			const u = usage(next);
			out.push({
				type: "message",
				message: {
					role: kind === 4 ? "toolResult" : "assistant",
					provider: ["anthropic", "openai", "opencode-cli", undefined][i % 4],
					model: ["claude-sonnet", "models/gpt-main", "opencode/free-model", undefined][i % 4],
					usage: i % 41 === 40 ? undefined : priced ? u : { ...u, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
					content: [{ type: "text", text: words(next, 20) }],
					timestamp: 1_800_000_000_000 + i * 7000,
				},
			});
		}
	}
	return out;
}

export function fleetRows(count) {
	const next = rng(11);
	const statuses = ["running", "queued", "completed", "error", "running", "aborted", "running"];
	const rows = [];
	for (let i = 0; i < count; i++) {
		rows.push({
			id: "agent-" + i,
			type: ["explore", "general-purpose", "reviewer", "implementer-with-a-long-type-name"][i % 4],
			description: words(next, 3 + (i % 9)),
			status: statuses[i % statuses.length],
			model: ["claude-sonnet-5", "gpt-main", "opencode/big-pickle", "—"][i % 4],
			thinking: ["", "low", "high", "xhigh"][i % 4],
			context: i % 5 === 0 ? "—" : (10 + (i % 80)) + "% of 200k",
			tps: i % 6 === 0 ? "—" : (20 + (i % 70)) + ".5",
			duration: (i % 60) + "m" + (i % 59) + "s",
			toolUses: i % 37,
		});
	}
	return rows;
}
