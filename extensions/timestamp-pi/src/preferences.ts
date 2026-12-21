import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

export const PREFERENCES_FILE_NAME = "timestamp-pi.json";
export const PREFERENCES_VERSION = 1;

export type TimestampPreferences = {
	version: typeof PREFERENCES_VERSION;
	enabled: boolean;
	cacheCountdownEnabled: boolean;
};

export type TimestampPreferencesPatch = {
	enabled?: boolean;
	cacheCountdownEnabled?: boolean;
};

export function preferencesPath(agentDir: string = getAgentDir()): string {
	return join(agentDir, PREFERENCES_FILE_NAME);
}

/** Read the validated durable timestamp toggle, if one has been saved. */
export function loadPreferences(agentDir: string = getAgentDir()): TimestampPreferencesPatch {
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(preferencesPath(agentDir), "utf8"));
	} catch {
		return {};
	}
	if (!isRecord(parsed)) return {};
	if (parsed.version !== undefined && parsed.version !== PREFERENCES_VERSION) return {};
	const patch: TimestampPreferencesPatch = {};
	if (typeof parsed.enabled === "boolean") patch.enabled = parsed.enabled;
	if (typeof parsed.cacheCountdownEnabled === "boolean") patch.cacheCountdownEnabled = parsed.cacheCountdownEnabled;
	return patch;
}

/**
 * Atomically replace the private preferences file with mode-0600 contents.
 * An omitted cacheCountdownEnabled preserves the saved value and defaults on.
 */
export function savePreferences(enabled: boolean, agentDir?: string): boolean;
export function savePreferences(preferences: TimestampPreferencesPatch, agentDir?: string): boolean;
export function savePreferences(
	input: boolean | TimestampPreferencesPatch,
	agentDir: string = getAgentDir(),
): boolean {
	const patch = typeof input === "boolean" ? { enabled: input } : input;
	if (!isRecord(patch)) return false;
	if (typeof patch.enabled !== "boolean") return false;
	if (patch.cacheCountdownEnabled !== undefined && typeof patch.cacheCountdownEnabled !== "boolean") return false;

	const existing = loadPreferences(agentDir);
	const targetPath = preferencesPath(agentDir);
	const temporaryPath = join(agentDir, `.${PREFERENCES_FILE_NAME}.${process.pid}.${randomUUID()}.tmp`);
	let fileDescriptor: number | undefined;
	try {
		mkdirSync(agentDir, { recursive: true, mode: 0o700 });
		fileDescriptor = openSync(temporaryPath, "wx", 0o600);
		const preferences: TimestampPreferences = {
			version: PREFERENCES_VERSION,
			enabled: patch.enabled,
			cacheCountdownEnabled: patch.cacheCountdownEnabled ?? existing.cacheCountdownEnabled ?? true,
		};
		writeFileSync(fileDescriptor, `${JSON.stringify(preferences, null, 2)}\n`, "utf8");
		fsyncSync(fileDescriptor);
		closeSync(fileDescriptor);
		fileDescriptor = undefined;
		renameSync(temporaryPath, targetPath);
		return true;
	} catch {
		return false;
	} finally {
		if (fileDescriptor !== undefined) {
			try {
				closeSync(fileDescriptor);
			} catch {
				// Best-effort cleanup after a failed write.
			}
		}
		try {
			unlinkSync(temporaryPath);
		} catch {
			// The rename succeeded, or the temporary file was never created.
		}
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
