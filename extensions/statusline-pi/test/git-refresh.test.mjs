import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import statuslinePiExtension from "../dist/index.js";

const SLOW_MS = 250;

const FAKE_GIT = `#!/usr/bin/env node
const fs = require("fs");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_BIN_LOG, "git " + args.join(" ") + "\\n");
const slow = Number(process.env.FAKE_SLOW_MS || ${SLOW_MS});
let branch = "feature/x";
try { branch = fs.readFileSync(process.env.FAKE_BRANCH_FILE, "utf8").trim(); } catch {}
setTimeout(() => {
	if (args.includes("--porcelain")) process.stdout.write(" M file1\\n M file2\\n");
	else if (args.includes("--show-current")) process.stdout.write(branch + "\\n");
	else if (args.includes("rev-parse")) process.stdout.write(branch + "\\n");
	process.exit(0);
}, slow);
`;

const FAKE_GH = `#!/usr/bin/env node
const fs = require("fs");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_BIN_LOG, "gh " + args.join(" ") + "\\n");
const slow = Number(process.env.FAKE_SLOW_MS || ${SLOW_MS});
let pr = "";
try { pr = fs.readFileSync(process.env.FAKE_PR_FILE, "utf8").trim(); } catch {}
setTimeout(() => {
	if (pr) { process.stdout.write(pr + "\\n"); process.exit(0); }
	process.exit(1);
}, slow);
`;

function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(condition, timeoutMs = 6_000, label = "condition") {
	const start = Date.now();
	while (Date.now() - start < timeoutMs) {
		if (condition()) return;
		await sleep(20);
	}
	throw new Error(`Timed out waiting for ${label}`);
}

function createRuntime({ hasUI = true } = {}) {
	const handlers = new Map();
	const commands = new Map();
	const footerValues = [];
	const notifications = [];
	const usageCalls = { count: 0 };
	const context = {
		mode: "tui",
		hasUI,
		cwd: "/tmp",
		model: {
			provider: "openai",
			id: "gpt-test",
			contextWindow: 128_000,
			reasoning: false,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		},
		getContextUsage() {
			usageCalls.count += 1;
			return { tokens: 0 };
		},
		sessionManager: {
			getBranch() {
				return [];
			},
		},
		ui: {
			setFooter(value) {
				footerValues.push(value);
			},
			notify(message, level) {
				notifications.push({ message, level });
			},
			async select() {
				return undefined;
			},
		},
	};
	const pi = {
		on(name, handler) {
			handlers.set(name, handler);
		},
		registerCommand(name, definition) {
			commands.set(name, definition.handler);
		},
		getThinkingLevel() {
			return "off";
		},
	};

	statuslinePiExtension(pi);
	return {
		context,
		footerValues,
		notifications,
		usageCalls,
		handlers,
		async start() {
			await handlers.get("session_start")?.({}, context);
		},
		async fire(name, event = {}) {
			return handlers.get(name)?.(event, context);
		},
		async refresh() {
			await commands.get("statusline-refresh")(undefined, context);
		},
		async shutdown() {
			await handlers.get("session_shutdown")?.({}, context);
		},
		mountFooter() {
			const factory = footerValues.at(-1);
			assert.equal(typeof factory, "function", "footer factory should be registered");
			const renderRequests = { count: 0 };
			const tui = {
				requestRender() {
					renderRequests.count += 1;
				},
			};
			const theme = { fg: (_color, text) => text };
			let branchChangeCallback;
			const footerData = {
				getGitBranch: () => {
					try {
						return readFileSync(process.env.FAKE_BRANCH_FILE, "utf8").trim();
					} catch {
						return "fallback-branch";
					}
				},
				onBranchChange(callback) {
					branchChangeCallback = callback;
					return () => {};
				},
				getExtensionStatuses: () => new Map(),
			};
			const component = factory(tui, theme, footerData);
			return {
				component,
				renderRequests,
				fireBranchChange() {
					branchChangeCallback?.();
				},
			};
		},
	};
}

describe("statusline-pi git/gh refresh behavior", { concurrency: false }, () => {
	let root;
	let binDir;
	let logFile;
	let branchFile;
	let prFile;
	let agentDir;
	let previousPath;
	let previousAgentDir;
	let previousLog;
	let previousBranchFile;
	let previousPrFile;
	let previousSlow;

	function writeBranch(branch) {
		writeFileSync(branchFile, branch);
	}

	function writePr(pr) {
		writeFileSync(prFile, pr);
	}

	function resetLog() {
		writeFileSync(logFile, "");
	}

	function logLines() {
		try {
			return readFileSync(logFile, "utf8").split("\n").filter(Boolean);
		} catch {
			return [];
		}
	}

	function countLog(pattern) {
		return logLines().filter((line) => pattern.test(line)).length;
	}

	before(() => {
		root = mkdtempSync(join(tmpdir(), "statusline-pi-git-refresh-"));
		binDir = join(root, "bin");
		mkdirSync(binDir, { recursive: true });
		agentDir = join(root, "agent");
		mkdirSync(agentDir, { recursive: true });
		logFile = join(root, "invocations.log");
		branchFile = join(root, "branch");
		prFile = join(root, "pr");
		writeFileSync(join(binDir, "git"), FAKE_GIT);
		writeFileSync(join(binDir, "gh"), FAKE_GH);
		chmodSync(join(binDir, "git"), 0o755);
		chmodSync(join(binDir, "gh"), 0o755);
		writeBranch("feature/x");
		writePr("42");
		resetLog();

		previousPath = process.env.PATH;
		previousAgentDir = process.env.PI_CODING_AGENT_DIR;
		previousLog = process.env.FAKE_BIN_LOG;
		previousBranchFile = process.env.FAKE_BRANCH_FILE;
		previousPrFile = process.env.FAKE_PR_FILE;
		previousSlow = process.env.FAKE_SLOW_MS;
		process.env.PATH = `${binDir}:${previousPath}`;
		process.env.PI_CODING_AGENT_DIR = agentDir;
		process.env.FAKE_BIN_LOG = logFile;
		process.env.FAKE_BRANCH_FILE = branchFile;
		process.env.FAKE_PR_FILE = prFile;
		process.env.FAKE_SLOW_MS = String(SLOW_MS);
	});

	after(() => {
		if (previousPath === undefined) delete process.env.PATH;
		else process.env.PATH = previousPath;
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		if (previousLog === undefined) delete process.env.FAKE_BIN_LOG;
		else process.env.FAKE_BIN_LOG = previousLog;
		if (previousBranchFile === undefined) delete process.env.FAKE_BRANCH_FILE;
		else process.env.FAKE_BRANCH_FILE = previousBranchFile;
		if (previousPrFile === undefined) delete process.env.FAKE_PR_FILE;
		else process.env.FAKE_PR_FILE = previousPrFile;
		if (previousSlow === undefined) delete process.env.FAKE_SLOW_MS;
		else process.env.FAKE_SLOW_MS = previousSlow;
		rmSync(root, { recursive: true, force: true });
	});

	it("session_start returns immediately, the event loop stays responsive, and the footer renders branch, changes, and PR", async () => {
		writeBranch("feature/x");
		writePr("42");
		resetLog();
		const runtime = createRuntime();
		let maxStall = 0;
		let lastTick = performance.now();
		const monitor = setInterval(() => {
			const now = performance.now();
			maxStall = Math.max(maxStall, now - lastTick - 25);
			lastTick = now;
		}, 25);
		try {
			const start = performance.now();
			await runtime.start();
			const elapsed = performance.now() - start;
			assert.ok(elapsed < SLOW_MS, `session_start blocked the event loop for ${elapsed.toFixed(1)}ms`);

			const footer = runtime.mountFooter();
			await waitFor(
				() => footer.component.render(120).join("\n").includes("PR #42"),
				6_000,
				"footer to render PR #42",
			);
			const line = footer.component.render(120).join("\n");
			assert.ok(line.includes("feature/x [2] PR #42"), `footer should show branch, change count and PR, got: ${line}`);
			assert.ok(
				maxStall < SLOW_MS / 2,
				`event loop stalled for ${maxStall.toFixed(1)}ms while slow git/gh refreshes ran`,
			);
		} finally {
			clearInterval(monitor);
			await runtime.shutdown();
		}
	});

	it("coalesces a burst of 20 tool_result events into exactly one git --no-optional-locks status --porcelain call", async () => {
		writeBranch("feature/x");
		writePr("42");
		const runtime = createRuntime();
		await runtime.start();
		const footer = runtime.mountFooter();
		await waitFor(
			() => footer.component.render(120).join("\n").includes("PR #42"),
			6_000,
			"initial refresh to complete",
		);
		resetLog();
		for (let index = 0; index < 20; index += 1) {
			void runtime.fire("tool_result", { toolName: "bash" });
		}
		await waitFor(() => countLog(/porcelain/) >= 1, 6_000, "coalesced git status call");
		await sleep(SLOW_MS * 3);
		const porcelainLines = logLines().filter((line) => line.includes("porcelain"));
		assert.equal(
			porcelainLines.length,
			1,
			`expected exactly 1 porcelain call for a 20-event burst, got ${porcelainLines.length}: ${porcelainLines.join(" | ")}`,
		);
		assert.ok(
			porcelainLines[0].includes("--no-optional-locks"),
			`git status must pass --no-optional-locks, got: ${porcelainLines[0]}`,
		);
		await runtime.shutdown();
	});

	it("does not re-poll gh pr view on every git refresh while the branch has no PR", async () => {
		writeBranch("feature/x");
		writePr("");
		const runtime = createRuntime();
		await runtime.start();
		await waitFor(() => countLog(/^gh pr view/) >= 1, 6_000, "initial gh pr view poll");
		const baseline = countLog(/^gh pr view/);

		const realNow = Date.now;
		const porcelainBaseline = countLog(/porcelain/);
		// Shift time 61s forward: beyond a short interval but inside the 2 minute no-PR backoff.
		// Keep the shift active until the debounced git refresh has actually run.
		Date.now = () => realNow() + 61_000;
		try {
			await runtime.fire("tool_result", { toolName: "bash" });
			await waitFor(() => countLog(/porcelain/) > porcelainBaseline, 6_000, "debounced git refresh");
			await sleep(SLOW_MS * 2);
		} finally {
			Date.now = realNow;
		}
		const ghCalls = countLog(/^gh pr view/) - baseline;
		assert.equal(
			ghCalls,
			0,
			`gh pr view was re-polled ${ghCalls} time(s) within the 2 minute no-PR backoff window`,
		);
		await runtime.shutdown();
	});

	it("ignores a stale PR lookup after the branch switches while gh is in flight", async () => {
		writeBranch("feature/x");
		writePr("");
		resetLog();
		const runtime = createRuntime();
		await runtime.start();
		const footer = runtime.mountFooter();
		// Wait for the initial no-PR refresh to finish before re-arming the PR file.
		await waitFor(() => countLog(/^gh pr view/) >= 1, 6_000, "initial gh pr view poll");
		await sleep(SLOW_MS * 2);
		resetLog();

		// Arm a PR for feature/x, then start a forced refresh whose slow gh lookup stays in flight.
		writePr("42");
		const pending = runtime.refresh();
		await waitFor(() => countLog(/^gh pr view/) >= 1, 6_000, "gh pr view for feature/x to start");

		// The branch switches to feature/y (no PR) while that gh call is still running.
		writeBranch("feature/y");
		writePr("");
		footer.fireBranchChange();

		assert.ok(
			!footer.component.render(120).join("\n").includes("PR #42"),
			"PR #42 must not appear immediately after the branch switch",
		);

		// Let the in-flight gh for feature/x finish, then keep sampling while the queued refresh runs.
		for (let sample = 0; sample < 40; sample += 1) {
			await sleep(100);
			assert.ok(
				!footer.component.render(120).join("\n").includes("PR #42"),
				`stale PR #42 from feature/x flashed on feature/y at sample ${sample}`,
			);
		}
		await pending;
		assert.ok(
			!footer.component.render(120).join("\n").includes("PR #42"),
			"stale PR #42 from feature/x must never appear on feature/y",
		);
		const line = footer.component.render(120).join("\n");
		assert.ok(line.includes("feature/y"), `footer should show feature/y, got: ${line}`);
		await runtime.shutdown();
	});

	it("manual /statusline-refresh waits for the forced refresh (queued behind an in-flight one) before notifying", async () => {
		writeBranch("feature/x");
		writePr("42");
		const runtime = createRuntime();
		await runtime.start();
		// Fire the manual refresh immediately, while the initial mount refresh is still in flight.
		const pending = runtime.refresh();
		await sleep(100);
		const early = runtime.notifications.filter((entry) => entry.message.includes("refreshed"));
		assert.equal(
			early.length,
			0,
			'notification "statusline-pi refreshed" fired before the forced refresh completed',
		);
		await pending;
		const footer = runtime.mountFooter();
		const line = footer.component.render(120).join("\n");
		assert.ok(line.includes("feature/x [2] PR #42"), `footer should show refreshed data, got: ${line}`);
		const notified = runtime.notifications.filter((entry) => entry.message.includes("refreshed"));
		assert.equal(notified.length, 1, "exactly one refreshed notification should fire after the refresh completes");
		await runtime.shutdown();
	});

	it("never spawns git or gh in headless print mode", async () => {
		writeBranch("feature/x");
		writePr("42");
		resetLog();
		const runtime = createRuntime({ hasUI: false });
		await runtime.start();
		await runtime.fire("tool_result", { toolName: "bash" });
		await runtime.fire("agent_end", {});
		await runtime.fire("input", { text: "hello" });
		await runtime.fire("user_bash", { command: "ls" });
		await sleep(SLOW_MS * 2 + 2_000);
		const lines = logLines();
		assert.equal(lines.length, 0, `headless mode spawned subprocesses: ${lines.join(" | ")}`);
		await runtime.shutdown();
	});

	describe("residual typing lag", () => {
		it("repeated footer renders for 50+ keystrokes do not recompute context usage", async () => {
			writeBranch("feature/x");
			writePr("42");
			const runtime = createRuntime();
			await runtime.start();
			const footer = runtime.mountFooter();
			await waitFor(
				() => footer.component.render(120).join("\n").includes("PR #42"),
				6_000,
				"initial refresh to complete",
			);
			footer.component.render(120);
			const baseline = runtime.usageCalls.count;
			const first = footer.component.render(120);
			for (let keystroke = 0; keystroke < 50; keystroke += 1) {
				const lines = footer.component.render(120);
				assert.deepEqual(lines, first, "cached render should return identical lines");
			}
			assert.equal(
				runtime.usageCalls.count - baseline,
				0,
				`ctx.getContextUsage() was called ${runtime.usageCalls.count - baseline} extra time(s) during keystroke renders`,
			);
			await runtime.shutdown();
		});

		it("streaming message_update bursts never call ctx.getContextUsage()", async () => {
			writeBranch("feature/x");
			writePr("42");
			const runtime = createRuntime();
			await runtime.start();
			const footer = runtime.mountFooter();
			await waitFor(
				() => footer.component.render(120).join("\n").includes("PR #42"),
				6_000,
				"initial refresh to complete",
			);
			await runtime.fire("message_start", { message: { role: "assistant", content: [] } });
			const afterStart = runtime.usageCalls.count;
			for (let index = 0; index < 50; index += 1) {
				await runtime.fire("message_update", {
					message: { role: "assistant", content: [] },
					assistantMessageEvent: { type: "text_delta", delta: "token " },
				});
			}
			assert.equal(
				runtime.usageCalls.count - afterStart,
				0,
				`ctx.getContextUsage() was called ${runtime.usageCalls.count - afterStart} time(s) during streaming deltas`,
			);
			await runtime.shutdown();
		});

		it("footer.invalidate() clears the render cache without calling tui.requestRender()", async () => {
			writeBranch("feature/x");
			writePr("42");
			const runtime = createRuntime();
			await runtime.start();
			const footer = runtime.mountFooter();
			await waitFor(
				() => footer.component.render(120).join("\n").includes("PR #42"),
				6_000,
				"initial refresh to complete",
			);
			footer.component.render(120);
			const rendersBefore = footer.renderRequests.count;
			footer.component.invalidate();
			assert.equal(
				footer.renderRequests.count,
				rendersBefore,
				"invalidate() must not call tui.requestRender()",
			);
			const lines = footer.component.render(120);
			assert.ok(lines.join("\n").includes("feature/x"), "render after invalidate should recompute correct lines");
			await runtime.shutdown();
		});

		it("context usage is re-synced when message_end, model_select, session_compact, or session_tree fires", async () => {
			writeBranch("feature/x");
			writePr("42");
			const runtime = createRuntime();
			await runtime.start();
			const footer = runtime.mountFooter();
			await waitFor(
				() => footer.component.render(120).join("\n").includes("PR #42"),
				6_000,
				"initial refresh to complete",
			);
			for (const [name, event] of [
				["message_end", { message: { role: "assistant", content: [], usage: { output: 1 } } }],
				["model_select", {}],
				["session_compact", {}],
				["session_tree", {}],
			]) {
				const before = runtime.usageCalls.count;
				await runtime.fire(name, event);
				assert.ok(
					runtime.usageCalls.count > before,
					`ctx.getContextUsage() should be re-synced when ${name} fires`,
				);
			}
			await runtime.shutdown();
		});
	});
});
