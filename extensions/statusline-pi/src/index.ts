import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import * as path from "node:path";
import {
	addAssistantMessageCost,
	aggregateSessionCostFromContext,
	createEmptySessionCostState,
	formatCostSection,
	type SessionCostState,
} from "./cost.js";
import {
	createCpuSampler,
	formatSystemSection,
	refreshSystemUsage,
	type CpuSampler,
	type SystemUsageSnapshot,
} from "./system.js";
import { loadPreferences, savePreferences } from "./preferences.js";

export { loadPreferences, preferencesPath, savePreferences } from "./preferences.js";
export type { StatuslinePreferences, StatuslinePreferencesPatch } from "./preferences.js";

interface GitInfo {
	branch?: string;
	changedFiles: number;
	prNumber?: number;
}

interface ResponseSpeedInfo {
	tokensPerSecond?: number;
	outputTokens: number;
	durationMs: number;
	responseCount: number;
	inProgress: boolean;
}

interface ResponseSpeedAggregate {
	totalOutputTokens: number;
	totalDurationMs: number;
	responseCount: number;
}

interface CurrentResponseSpeed {
	outputTokens: number;
	durationMs: number;
	inProgress: boolean;
}

const SYSTEM_REFRESH_MS = 10_000;
const GIT_FALLBACK_REFRESH_MS = 60_000;
const GIT_DEBOUNCE_MS = 1_500;
const PR_REFRESH_NO_PR_MS = 2 * 60_000;
const PR_REFRESH_WITH_PR_MS = 10 * 60_000;
const GIT_TIMEOUT_MS = 2_000;
const GH_TIMEOUT_MS = 5_000;
const SPEED_RENDER_THROTTLE_MS = 250;

const execFileAsync = promisify(execFile);
const NARROW_BRANCH_WIDTH_RATIO = 0.55;
const MIN_NARROW_BRANCH_WIDTH = 8;

interface ModelIdentity {
	provider?: string;
	id?: string;
}

type ModeAwareContext = ExtensionContext & { mode?: string };

export const GPT_CONTEXT_PRICE_BREAKPOINT_TOKENS = 272_000;

export function isGptModel(model: ModelIdentity | undefined): boolean {
	const provider = model?.provider?.toLowerCase();
	const modelId = model?.id?.replace(/^models\//, "").toLowerCase();

	return (provider === "openai" || provider === "openai-codex") && modelId?.startsWith("gpt-") === true;
}

export function shouldNotifyGptContextBreakpoint(
	model: ModelIdentity | undefined,
	usedTokens: number,
	notified: boolean,
): boolean {
	return !notified && isGptModel(model) && Number.isFinite(usedTokens) && usedTokens >= GPT_CONTEXT_PRICE_BREAKPOINT_TOKENS;
}

export function formatGptContextBreakpointNotice(): string {
	return "GPT context reached 272,000 tokens — OpenAI pricing breakpoint: the same token costs double.";
}

export default function statuslinePiExtension(pi: ExtensionAPI) {
	let enabled = loadPreferences()?.enabled ?? true;
	let gitInfo: GitInfo = { changedFiles: 0 };
	let refreshTimer: ReturnType<typeof setInterval> | undefined;
	let gitDebounceTimer: ReturnType<typeof setTimeout> | undefined;
	let lastGitRefresh = 0;
	let lastPrRefresh = 0;
	let lastPrBranch: string | undefined;
	let renderRequested: (() => void) | undefined;
	let responseSpeed: ResponseSpeedInfo | undefined;
	let completedResponseSpeed = createEmptyResponseSpeedAggregate();
	let responseStartMs: number | undefined;
	let liveOutputTokenEstimate = 0;
	let lastSpeedRender = 0;
	let sessionCost = createEmptySessionCostState();
	let cpuSampler: CpuSampler = createCpuSampler();
	let systemUsage: SystemUsageSnapshot = refreshSystemUsage(cpuSampler);
	let notifiedGptContextBreakpoint = false;
	let mounted = false;
	let mountGeneration = 0;
	let prEpoch = 0;
	let cachedUsage: ReturnType<typeof getUsage> | undefined;
	let footerVersion = 0;
	let gitRefreshInFlight: Promise<void> | undefined;
	let gitRefreshQueued:
		| { cwd: string; forcePr: boolean; promise: Promise<void>; resolve: () => void }
		| undefined;

	pi.on("session_start", async (_event, ctx) => {
		if (!ctx.hasUI) return;
		mount(ctx);
		maybeNotifyGptContextBreakpoint(ctx);
	});

	pi.on("session_shutdown", async () => {
		mountGeneration += 1;
		prEpoch += 1;
		mounted = false;
		stopTimers();
		clearQueuedRefresh();
		cachedUsage = undefined;
		renderRequested = undefined;
		resetResponseSpeed();
		sessionCost = createEmptySessionCostState();
		cpuSampler = createCpuSampler();
		systemUsage = refreshSystemUsage(cpuSampler);
		notifiedGptContextBreakpoint = false;
	});

	pi.on("model_select", async (_event, ctx) => {
		resetResponseSpeed();
		sessionCost = aggregateSessionCostFromContext(ctx);
		notifiedGptContextBreakpoint = false;
		maybeNotifyGptContextBreakpoint(ctx);
		bumpFooterVersion();
		requestRender();
	});
	pi.on("thinking_level_select", async (_event, _ctx) => {
		resetResponseSpeed();
		bumpFooterVersion();
		requestRender();
	});
	pi.on("message_start", async (event, ctx) => {
		if (event.message.role !== "assistant") return;

		maybeNotifyGptContextBreakpoint(ctx);
		responseStartMs = Date.now();
		liveOutputTokenEstimate = 0;
		responseSpeed = getAverageResponseSpeed(completedResponseSpeed, {
			outputTokens: 0,
			durationMs: 0,
			inProgress: true,
		});
		bumpFooterVersion();
		requestRender();
	});
	pi.on("message_update", async (event, _ctx) => {
		if (event.message.role !== "assistant") return;
		if (responseStartMs === undefined) return;

		const streamEvent = event.assistantMessageEvent;
		if (
			streamEvent.type === "text_delta" ||
			streamEvent.type === "thinking_delta" ||
			streamEvent.type === "toolcall_delta"
		) {
			liveOutputTokenEstimate += estimateTokens(streamEvent.delta);
		}

		const durationMs = Date.now() - responseStartMs;
		responseSpeed = getAverageResponseSpeed(completedResponseSpeed, {
			outputTokens: Math.round(liveOutputTokenEstimate),
			durationMs,
			inProgress: true,
		});
		requestSpeedRender();
	});
	pi.on("message_end", async (event, ctx) => {
		maybeNotifyGptContextBreakpoint(ctx);
		if (event.message.role !== "assistant") {
			requestRender();
			return;
		}

		const durationMs = responseStartMs === undefined ? 0 : Date.now() - responseStartMs;
		const outputTokens = event.message.usage?.output || estimateAssistantOutputTokens(event.message) || Math.round(liveOutputTokenEstimate);
		if (responseStartMs !== undefined) {
			completedResponseSpeed = addCompletedResponseSpeed(completedResponseSpeed, outputTokens, durationMs);
		}
		responseSpeed = getAverageResponseSpeed(completedResponseSpeed);
		responseStartMs = undefined;
		liveOutputTokenEstimate = 0;
		sessionCost = addAssistantMessageCost(sessionCost, event.message.usage, ctx.model);
		bumpFooterVersion();
		requestRender();
	});
	pi.on("tool_result", async (_event, ctx) => {
		maybeNotifyGptContextBreakpoint(ctx);
		if (mounted && enabled && ctx.hasUI) scheduleGitRefresh(ctx.cwd);
		requestRender();
	});
	pi.on("agent_end", async (_event, ctx) => {
		maybeNotifyGptContextBreakpoint(ctx);
		if (mounted && enabled && ctx.hasUI) scheduleGitRefresh(ctx.cwd, 0);
		requestRender();
	});
	pi.on("input", async (_event, ctx) => {
		if (mounted && enabled && ctx.hasUI) scheduleGitRefresh(ctx.cwd, 0);
		return { action: "continue" };
	});
	pi.on("user_bash", async (_event, ctx) => {
		if (mounted && enabled && ctx.hasUI) scheduleGitRefresh(ctx.cwd);
	});
	pi.on("session_compact", async (_event, ctx) => {
		maybeNotifyGptContextBreakpoint(ctx);
		requestRender();
	});
	pi.on("session_tree", async (_event, ctx) => {
		maybeNotifyGptContextBreakpoint(ctx);
		requestRender();
	});

	pi.registerCommand("statusline-pi", {
		description: "Toggle the compact project statusline footer",
		handler: async (args, ctx) => {
			if (!ctx.hasUI) return;
			const command = typeof args === "string" ? args.trim().toLowerCase() : "";
			if (!command && isTuiContext(ctx)) {
				await openConfigPanel(ctx);
				return;
			}

			if (command === "" || command === "toggle") {
				await setEnabled(!enabled, ctx);
				return;
			}
			if (command === "on" || command === "enable") {
				await setEnabled(true, ctx);
				return;
			}
			if (command === "off" || command === "disable") {
				await setEnabled(false, ctx);
				return;
			}

			if (ctx.hasUI) ctx.ui.notify("Usage: /statusline-pi [toggle|on|off]", "error");
		},
	});

	pi.registerCommand("statusline-refresh", {
		description: "Refresh statusline-pi git and PR data",
		handler: async (_args, ctx) => {
			await refreshStatusline(ctx);
		},
	});

	async function openConfigPanel(ctx: ExtensionContext): Promise<void> {
		const nextEnabled = !enabled;
		const toggleLabel = nextEnabled
			? "Enable statusline-pi (currently disabled)"
			: "Disable statusline-pi (currently enabled)";
		const choice = await ctx.ui.select("statusline-pi", [toggleLabel, "Refresh", "Close"]);
		if (choice === undefined || choice === "Close") return;
		if (choice === "Refresh") {
			await refreshStatusline(ctx);
			return;
		}
		if (choice === toggleLabel) await setEnabled(nextEnabled, ctx);
	}

	async function setEnabled(next: boolean, ctx: ExtensionContext): Promise<void> {
		enabled = next;
		if (!savePreferences(enabled) && ctx.hasUI) {
			ctx.ui.notify("Could not save statusline-pi preference; this change applies to the current session only.", "warning");
		}

		if (enabled) {
			mount(ctx);
		} else {
			unmount(ctx);
		}
		if (ctx.hasUI) ctx.ui.notify(`statusline-pi ${enabled ? "enabled" : "disabled"}`, "info");
	}

	async function refreshStatusline(ctx: ExtensionContext): Promise<void> {
		syncContextUsage(ctx);
		await refreshGit(ctx.cwd, { forceGit: true, forcePr: true });
		requestRender();
		if (ctx.hasUI) ctx.ui.notify("statusline-pi refreshed", "info");
	}

	function mount(ctx: ExtensionContext): void {
		if (!enabled || !ctx.hasUI) return;
		mountGeneration += 1;
		mounted = true;

		syncContextUsage(ctx);
		sessionCost = aggregateSessionCostFromContext(ctx);
		cpuSampler = createCpuSampler();
		systemUsage = refreshSystemUsage(cpuSampler);
		void refreshGit(ctx.cwd, { forceGit: true, forcePr: true });

		ctx.ui.setFooter((tui, theme, footerData) => {
			const unsubscribeBranch = footerData.onBranchChange(() => {
				prEpoch += 1;
				const liveBranch = footerData.getGitBranch?.() || undefined;
				if (liveBranch !== undefined && liveBranch !== gitInfo.branch) {
					gitInfo = { ...gitInfo, branch: liveBranch, prNumber: undefined };
					lastPrBranch = undefined;
					lastPrRefresh = 0;
				}
				bumpFooterVersion();
				void refreshGit(ctx.cwd, { forceGit: true, forcePr: true });
				tui.requestRender();
			});

			renderRequested = () => tui.requestRender();

			let cachedRender:
				| {
						width: number;
						footerVersion: number;
						cwd: string;
						provider: string | undefined;
						modelId: string | undefined;
						reasoning: boolean | undefined;
						contextWindow: number | undefined;
						costInput: number | undefined;
						costOutput: number | undefined;
						costCacheRead: number | undefined;
						costCacheWrite: number | undefined;
						thinking: string | undefined;
						branch: string;
						extStatusKey: string;
						contextDisplayMode: string;
						lines: string[];
				  }
				| undefined;

			return {
				dispose() {
					unsubscribeBranch();
				},
				invalidate() {
					cachedRender = undefined;
				},
				render(width: number): string[] {
					const usage = cachedUsage ?? syncContextUsage(ctx);
					const branch = gitInfo.branch ?? footerData.getGitBranch?.() ?? "no-git";
					const changed = gitInfo.changedFiles;
					const extensionStatuses = footerData.getExtensionStatuses?.();
					const extStatusKey = extensionStatuses?.size ? Array.from(extensionStatuses.values()).join("\n") : "";
					const thinking = pi.getThinkingLevel?.();
					const contextDisplayMode = process.env.STATUSLINE_PI_CONTEXT ?? "";
					if (
						cachedRender !== undefined &&
						cachedRender.width === width &&
						cachedRender.footerVersion === footerVersion &&
						cachedRender.cwd === ctx.cwd &&
						cachedRender.provider === ctx.model?.provider &&
						cachedRender.modelId === ctx.model?.id &&
						cachedRender.reasoning === ctx.model?.reasoning &&
						cachedRender.contextWindow === ctx.model?.contextWindow &&
						cachedRender.costInput === ctx.model?.cost?.input &&
						cachedRender.costOutput === ctx.model?.cost?.output &&
						cachedRender.costCacheRead === ctx.model?.cost?.cacheRead &&
						cachedRender.costCacheWrite === ctx.model?.cost?.cacheWrite &&
						cachedRender.thinking === thinking &&
						cachedRender.branch === branch &&
						cachedRender.extStatusKey === extStatusKey &&
						cachedRender.contextDisplayMode === contextDisplayMode
					) {
						return cachedRender.lines;
					}

					const dir = path.basename(ctx.cwd) || ctx.cwd;
					const separator = theme.fg("borderMuted", " │ ");
					const zone = getZone(usage.usedRatio, usage.contextWindow);
					const cost = formatCostSection(theme, sessionCost, ctx);
					const model = formatModelName(ctx, pi);

					const statuslines = formatResponsiveStatusline(
						{
							dir: theme.fg("mdLink", dir),
							git: formatGitSection(theme, branch, changed, gitInfo.prNumber),
							get compactGit() {
								return formatGitSection(theme, branch, changed, gitInfo.prNumber, getNarrowBranchWidth(width));
							},
							context: formatContextSection(theme, usage, zone),
							speed: formatSpeedSection(theme, responseSpeed),
							cost,
							sys: formatSystemSection(theme, systemUsage),
							model: theme.fg("mdLink", model),
						},
						separator,
						width,
					);
					const extensionStatusLines = Array.from(extensionStatuses?.values() ?? []).map((status) =>
						truncateToWidth(status, width),
					);

					const lines = [...statuslines, ...extensionStatusLines];
					cachedRender = {
						width,
						footerVersion,
						cwd: ctx.cwd,
						provider: ctx.model?.provider,
						modelId: ctx.model?.id,
						reasoning: ctx.model?.reasoning,
						contextWindow: ctx.model?.contextWindow,
						costInput: ctx.model?.cost?.input,
						costOutput: ctx.model?.cost?.output,
						costCacheRead: ctx.model?.cost?.cacheRead,
						costCacheWrite: ctx.model?.cost?.cacheWrite,
						thinking,
						branch,
						extStatusKey,
						contextDisplayMode,
						lines,
					};
					return lines;
				},
			};
		});

		if (refreshTimer) clearInterval(refreshTimer);
		refreshTimer = setInterval(() => {
			const nextSystemUsage = refreshSystemUsage(cpuSampler);
			const systemChanged =
				roundOptional(nextSystemUsage.cpuPercent) !== roundOptional(systemUsage.cpuPercent) ||
				roundOptional(nextSystemUsage.memPercent) !== roundOptional(systemUsage.memPercent);
			systemUsage = nextSystemUsage;
			if (systemChanged) {
				bumpFooterVersion();
				requestRender();
			}
			void refreshGit(ctx.cwd);
		}, SYSTEM_REFRESH_MS);
		refreshTimer.unref?.();
	}

	function unmount(ctx: ExtensionContext): void {
		mountGeneration += 1;
		prEpoch += 1;
		mounted = false;
		stopTimers();
		clearQueuedRefresh();
		cachedUsage = undefined;
		renderRequested = undefined;
		notifiedGptContextBreakpoint = false;
		if (ctx.hasUI) ctx.ui.setFooter(undefined);
	}

	function stopTimers(): void {
		if (refreshTimer) clearInterval(refreshTimer);
		refreshTimer = undefined;
		if (gitDebounceTimer) clearTimeout(gitDebounceTimer);
		gitDebounceTimer = undefined;
	}

	function clearQueuedRefresh(): void {
		const queued = gitRefreshQueued;
		gitRefreshQueued = undefined;
		queued?.resolve();
	}

	function bumpFooterVersion(): void {
		footerVersion += 1;
	}

	function syncContextUsage(ctx: ExtensionContext): ReturnType<typeof getUsage> {
		const usage = getUsage(ctx);
		if (
			!cachedUsage ||
			cachedUsage.contextWindow !== usage.contextWindow ||
			cachedUsage.usedTokens !== usage.usedTokens ||
			cachedUsage.usedRatio !== usage.usedRatio ||
			cachedUsage.remainingTokens !== usage.remainingTokens ||
			cachedUsage.remainingPercent !== usage.remainingPercent
		) {
			cachedUsage = usage;
			bumpFooterVersion();
		}
		return usage;
	}

	function maybeNotifyGptContextBreakpoint(ctx: ExtensionContext): void {
		if (!enabled || !ctx.hasUI) return;

		const { usedTokens } = syncContextUsage(ctx);
		if (!isGptModel(ctx.model) || usedTokens < GPT_CONTEXT_PRICE_BREAKPOINT_TOKENS) {
			notifiedGptContextBreakpoint = false;
			return;
		}

		if (!shouldNotifyGptContextBreakpoint(ctx.model, usedTokens, notifiedGptContextBreakpoint)) return;

		notifiedGptContextBreakpoint = true;
		ctx.ui.notify(formatGptContextBreakpointNotice(), "warning");
	}

	function requestRender(): void {
		renderRequested?.();
	}

	function requestSpeedRender(): void {
		const now = Date.now();
		if (now - lastSpeedRender < SPEED_RENDER_THROTTLE_MS) return;
		lastSpeedRender = now;
		bumpFooterVersion();
		requestRender();
	}

	function resetResponseSpeed(): void {
		responseSpeed = undefined;
		completedResponseSpeed = createEmptyResponseSpeedAggregate();
		responseStartMs = undefined;
		liveOutputTokenEstimate = 0;
		lastSpeedRender = 0;
		bumpFooterVersion();
	}

	function scheduleGitRefresh(cwd: string, delayMs = GIT_DEBOUNCE_MS): void {
		if (gitDebounceTimer) clearTimeout(gitDebounceTimer);
		gitDebounceTimer = setTimeout(() => {
			gitDebounceTimer = undefined;
			void refreshGit(cwd, { forceGit: true });
		}, delayMs);
		gitDebounceTimer.unref?.();
	}

	function refreshGit(cwd: string, options: { forceGit?: boolean; forcePr?: boolean } = {}): Promise<void> {
		if (!options.forceGit && Date.now() - lastGitRefresh < GIT_FALLBACK_REFRESH_MS) return Promise.resolve();

		if (gitRefreshInFlight) {
			if (gitRefreshQueued) {
				gitRefreshQueued.cwd = cwd;
				gitRefreshQueued.forcePr = gitRefreshQueued.forcePr || options.forcePr === true;
				return gitRefreshQueued.promise;
			}
			let resolve!: () => void;
			const promise = new Promise<void>((resolver) => {
				resolve = resolver;
			});
			gitRefreshQueued = { cwd, forcePr: options.forcePr === true, promise, resolve };
			return promise;
		}

		gitRefreshInFlight = runGitRefreshLoop(cwd, options).finally(() => {
			gitRefreshInFlight = undefined;
		});
		return gitRefreshInFlight;
	}

	async function runGitRefreshLoop(
		initialCwd: string,
		initialOptions: { forceGit?: boolean; forcePr?: boolean },
	): Promise<void> {
		let job: { cwd: string; forcePr: boolean; resolve?: () => void } | undefined = {
			cwd: initialCwd,
			forcePr: initialOptions.forcePr === true,
		};

		while (job) {
			const generation = mountGeneration;
			const current = job;
			try {
				if (generation === mountGeneration) {
					await performGitRefresh(current.cwd, current.forcePr, generation);
				}
			} finally {
				current.resolve?.();
			}

			if (generation !== mountGeneration) {
				clearQueuedRefresh();
				break;
			}

			const queued = gitRefreshQueued;
			gitRefreshQueued = undefined;
			job = queued ? { cwd: queued.cwd, forcePr: queued.forcePr, resolve: queued.resolve } : undefined;
		}
	}

	async function performGitRefresh(cwd: string, forcePr: boolean, generation: number): Promise<void> {
		lastGitRefresh = Date.now();

		let branch = await runGit(cwd, ["branch", "--show-current"]);
		if (!branch) branch = await runGit(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
		// Background poll: don't take .git/index.lock, or it races the user's own git add/commit.
		const porcelain = await runGit(cwd, ["--no-optional-locks", "status", "--porcelain"]);
		if (generation !== mountGeneration) return;

		const changedFiles = porcelain ? porcelain.split("\n").filter((line) => line.trim()).length : 0;
		const previousBranch = gitInfo.branch;
		const changed = previousBranch !== (branch || undefined) || gitInfo.changedFiles !== changedFiles;

		gitInfo = {
			...gitInfo,
			branch: branch || undefined,
			changedFiles,
		};

		if (previousBranch !== gitInfo.branch) {
			prEpoch += 1;
			lastPrBranch = undefined;
			lastPrRefresh = 0;
			gitInfo.prNumber = undefined;
		}

		if (changed) {
			bumpFooterVersion();
			requestRender();
		}

		await refreshPr(cwd, forcePr, generation);
	}

	async function refreshPr(cwd: string, force = false, generation = mountGeneration): Promise<void> {
		if (!gitInfo.branch) return;

		const now = Date.now();
		const refreshInterval = gitInfo.prNumber ? PR_REFRESH_WITH_PR_MS : PR_REFRESH_NO_PR_MS;
		if (!force && lastPrBranch === gitInfo.branch && now - lastPrRefresh < refreshInterval) return;

		lastPrBranch = gitInfo.branch;
		lastPrRefresh = now;

		const branch = gitInfo.branch;
		const epoch = prEpoch;
		let prNumber: number | undefined;
		try {
			const { stdout } = await execFileAsync("gh", ["pr", "view", "--json", "number", "--jq", ".number"], {
				cwd,
				encoding: "utf8",
				timeout: GH_TIMEOUT_MS,
			});
			const number = Number(stdout.trim());
			prNumber = Number.isFinite(number) && number > 0 ? number : undefined;
		} catch {
			prNumber = undefined;
		}

		if (generation !== mountGeneration || epoch !== prEpoch || gitInfo.branch !== branch) return;

		if (gitInfo.prNumber !== prNumber) {
			gitInfo.prNumber = prNumber;
			bumpFooterVersion();
			requestRender();
		}
	}
}

async function runGit(cwd: string, args: string[]): Promise<string> {
	try {
		const { stdout } = await execFileAsync("git", args, {
			cwd,
			encoding: "utf8",
			timeout: GIT_TIMEOUT_MS,
		});
		return stdout.trim();
	} catch {
		return "";
	}
}

function roundOptional(value: number | undefined): number | undefined {
	return value === undefined ? undefined : Math.round(value);
}

function isTuiContext(ctx: ExtensionContext): boolean {
	return (ctx as ModeAwareContext).mode === "tui" && ctx.hasUI;
}

function getUsage(ctx: ExtensionContext): {
	contextWindow: number;
	usedTokens: number;
	usedRatio: number;
	remainingTokens: number;
	remainingPercent: number;
} {
	const contextWindow = ctx.model?.contextWindow ?? 0;
	const usedTokens = ctx.getContextUsage?.()?.tokens ?? 0;
	const usedRatio = contextWindow > 0 ? Math.min(1, usedTokens / contextWindow) : 0;
	const remainingTokens = Math.max(0, contextWindow - usedTokens);
	const remainingPercent = contextWindow > 0 ? (remainingTokens / contextWindow) * 100 : 0;

	return {
		contextWindow,
		usedTokens,
		usedRatio,
		remainingTokens,
		remainingPercent,
	};
}

function getZone(contextUsageRatio: number, contextWindow: number): string {
	if (contextWindow >= 500_000) {
		// 1M-class model zones
		const used = contextWindow * contextUsageRatio;
		if (used < 150_000) return "Plan";
		if (used < 250_000) return "Code";
		if (used < 400_000) return "Dump";
		if (used < 450_000) return "ExDump";
		return "Dead";
	} else {
		// Standard model zones
		if (contextUsageRatio < 0.4) return "Plan";
		if (contextUsageRatio < 0.7) return "Code";
		if (contextUsageRatio < 0.75) return "Dump";
		if (contextUsageRatio < 0.8) return "ExDump";
		return "Dead";
	}
}

export interface StatuslineSegments {
	dir: string;
	git: string;
	compactGit: string;
	context: string;
	speed: string;
	cost: string;
	sys: string;
	model: string;
}

export function formatResponsiveStatusline(segments: StatuslineSegments, separator: string, width: number): string[] {
	const safeWidth = Math.max(1, width);
	const wideLine = [segments.dir, segments.git, segments.cost, segments.sys, segments.context, segments.speed, segments.model]
		.filter(Boolean)
		.join(separator);
	if (visibleWidth(wideLine) <= safeWidth) return [wideLine];

	return [
		...formatStatuslineGroup([segments.dir, segments.compactGit, segments.cost], separator, safeWidth),
		...formatStatuslineGroup([segments.context, segments.sys, segments.speed, segments.model], separator, safeWidth),
	];
}

function formatStatuslineGroup(segments: string[], separator: string, width: number): string[] {
	const line = segments.filter(Boolean).join(separator);
	if (visibleWidth(line) <= width) return [line];
	return segments.filter(Boolean).map((segment) => truncateToWidth(segment, width));
}

export function getNarrowBranchWidth(width: number): number {
	return Math.max(MIN_NARROW_BRANCH_WIDTH, Math.floor(width * NARROW_BRANCH_WIDTH_RATIO));
}

export function truncatePlainTextToWidth(text: string, maxWidth: number, ellipsis = "…"): string {
	if (visibleWidth(text) <= maxWidth) return text;

	const targetWidth = Math.max(0, maxWidth - visibleWidth(ellipsis));
	let output = "";
	let outputWidth = 0;
	for (const character of text) {
		const characterWidth = visibleWidth(character);
		if (outputWidth + characterWidth > targetWidth) break;
		output += character;
		outputWidth += characterWidth;
	}
	return `${output}${ellipsis}`;
}

export function formatGitSection(
	theme: ExtensionContext["ui"]["theme"],
	branch: string,
	changedFiles: number,
	prNumber?: number,
	maxBranchWidth?: number,
): string {
	const branchDisplay = maxBranchWidth === undefined ? branch : truncatePlainTextToWidth(branch, maxBranchWidth);
	const branchText = theme.fg("mdLink", branchDisplay);
	const changesColor = changedFiles > 0 ? "warning" : "dim";
	const changesText = theme.fg(changesColor, `[${changedFiles}]`);
	const prText = prNumber ? ` ${theme.fg("mdHeading", `PR #${prNumber}`)}` : "";
	return `${branchText} ${changesText}${prText}`;
}

export function formatContextSection(
	theme: ExtensionContext["ui"]["theme"],
	usage: ReturnType<typeof getUsage>,
	zone: string,
): string {
	const color = getZoneColor(zone);
	const icon = getZoneIcon(zone);
	const showUsed = process.env.STATUSLINE_PI_CONTEXT === "used";
	const tokens = showUsed ? usage.usedTokens : usage.remainingTokens;
	const percent = showUsed ? usage.usedRatio * 100 : usage.remainingPercent;
	return theme.fg(color, `${icon} ${tokens.toLocaleString()} (${percent.toFixed(1)}%) ${zone}`);
}

function formatSpeedSection(theme: ExtensionContext["ui"]["theme"], speed: ResponseSpeedInfo | undefined): string {
	if (!speed) return theme.fg("dim", "-- tps");

	const speedText = speed.tokensPerSecond === undefined ? "--" : formatTokensPerSecond(speed.tokensPerSecond);
	const suffix = speed.inProgress ? "…" : "";
	return theme.fg(getSpeedColor(speed), `${speedText} tps${suffix}`);
}

const ZONE_ICONS = {
	Plan: "😄",
	Code: "🙂",
	Dump: "😐",
	ExDump: "😟",
	Dead: "😵",
} as const;

function getZoneIcon(zone: string): string {
	return ZONE_ICONS[zone as keyof typeof ZONE_ICONS] ?? "•";
}

function getZoneColor(zone: string): "success" | "warning" | "error" | "dim" {
	switch (zone) {
		case "Plan":
			return "success";
		case "Code":
			return "success";
		case "Dump":
			return "warning";
		case "ExDump":
			return "error";
		case "Dead":
			return "error";
		default:
			return "dim";
	}
}

function getSpeedColor(speed: ResponseSpeedInfo): "success" | "warning" | "error" | "dim" {
	const tokensPerSecond = speed.tokensPerSecond;
	if (tokensPerSecond === undefined || tokensPerSecond <= 0) return "dim";
	if (tokensPerSecond >= 20) return "success";
	if (tokensPerSecond >= 5) return "warning";
	return "error";
}

function formatTokensPerSecond(tokensPerSecond: number): string {
	if (tokensPerSecond < 100) return tokensPerSecond.toFixed(1);
	return Math.round(tokensPerSecond).toString();
}

function calculateTokensPerSecond(tokens: number, durationMs: number): number | undefined {
	if (tokens <= 0 || durationMs <= 0) return undefined;
	return tokens / (durationMs / 1000);
}

function createEmptyResponseSpeedAggregate(): ResponseSpeedAggregate {
	return {
		totalOutputTokens: 0,
		totalDurationMs: 0,
		responseCount: 0,
	};
}

function addCompletedResponseSpeed(
	aggregate: ResponseSpeedAggregate,
	outputTokens: number,
	durationMs: number,
): ResponseSpeedAggregate {
	if (outputTokens <= 0 || durationMs <= 0) return aggregate;

	return {
		totalOutputTokens: aggregate.totalOutputTokens + outputTokens,
		totalDurationMs: aggregate.totalDurationMs + durationMs,
		responseCount: aggregate.responseCount + 1,
	};
}

function getAverageResponseSpeed(
	completed: ResponseSpeedAggregate,
	current?: CurrentResponseSpeed,
): ResponseSpeedInfo | undefined {
	const hasCurrentData = current !== undefined && current.outputTokens > 0 && current.durationMs > 0;
	const outputTokens = completed.totalOutputTokens + (hasCurrentData ? current.outputTokens : 0);
	const durationMs = completed.totalDurationMs + (hasCurrentData ? current.durationMs : 0);
	const responseCount = completed.responseCount + (hasCurrentData ? 1 : 0);
	const inProgress = current?.inProgress ?? false;
	const tokensPerSecond = calculateTokensPerSecond(outputTokens, durationMs);

	if (tokensPerSecond === undefined && !inProgress) return undefined;

	return {
		tokensPerSecond,
		outputTokens,
		durationMs,
		responseCount,
		inProgress,
	};
}

function estimateTokens(text: string): number {
	return Math.max(1, text.length / 4);
}

function estimateAssistantOutputTokens(message: { content: Array<{ type: string; text?: string; thinking?: string; arguments?: unknown }> }): number {
	let characters = 0;
	for (const block of message.content) {
		if (block.type === "text") characters += block.text?.length ?? 0;
		else if (block.type === "thinking") characters += block.thinking?.length ?? 0;
		else if (block.type === "toolCall") characters += JSON.stringify(block.arguments ?? {}).length;
	}
	return Math.ceil(characters / 4);
}

function formatModelName(ctx: ExtensionContext, pi: ExtensionAPI): string {
	const provider = ctx.model?.provider;
	const model = ctx.model?.id ? ctx.model.id.replace(/^models\//, "") : "no-model";
	const supportsReasoning = ctx.model?.reasoning ?? false;
	const thinking = pi.getThinkingLevel?.() ?? "off";
	const thinkingDisplay = thinking !== "off" ? thinking : supportsReasoning ? "T" : "–";
	const modelPart = provider ? `${provider}/${model}` : model;
	return `${modelPart} [${thinkingDisplay}]`;
}
