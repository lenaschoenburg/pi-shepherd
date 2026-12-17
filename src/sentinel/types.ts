/**
 * Shared types and duration/wake-time parser for `pi-shepherd`'s remote build VM sentinel.
 */

import type { FlowObservation, IgnoreCheckRule, WatchedPr } from "../types.ts";

export type WakeOnMode = "any" | "ci_settled" | "timer_only";
export type SleepMode = "suspend" | "stop";
export type SentinelStatus = "idle" | "suspending" | "sleeping" | "waking";
export type GcpVmStatus =
	| "RUNNING"
	| "SUSPENDING"
	| "SUSPENDED"
	| "STOPPING"
	| "TERMINATED"
	| "STAGING"
	| "PROVISIONING"
	| "UNKNOWN";

export interface FlowPrRef extends Partial<Omit<FlowObservation, "headSha">> {
	repo: string;
	number: number;
	headSha?: string | null;
	/** True when this flow is waiting on pending CI checks to settle. */
	pendingCi?: boolean;
}

export interface RepoSentinelSettings {
	ignoreChecks?: IgnoreCheckRule[];
	botLogins?: string[];
}

export interface NapRequest {
	repo: string | null;
	viewerLogin: string | null;
	watchedPrs: Record<string, WatchedPr>;
	ignoreChecks?: IgnoreCheckRule[];
	botLogins?: string[];
	/** Per-repository check/bot settings when multiple Pi sessions contribute PRs from different repos. */
	repoSettings?: Record<string, RepoSentinelSettings>;
	/** Active durable-flow PRs (included in GitHub event polling even if not in watchedPrs). */
	flowPrs?: FlowPrRef[];
	/** Epoch ms when the sentinel MUST wake the build VM even if no GitHub event occurred. */
	wakeAtMs: number;
	/** Event trigger policy while sleeping (default: "any"). */
	wakeOn?: WakeOnMode;
	/** Human-readable reason for the nap (shown in status / logs). */
	reason?: string;
	/** GCP sleep mode. Only explicit "stop" may discard running processes. */
	sleepMode?: SleepMode;
}

export interface SentinelHostConfig {
	/** Base URL of the sentinel daemon over Tailscale, e.g. "http://pi-sentinel:8090". */
	url: string;
	/** Optional bearer token matching SENTINEL_TOKEN on the sentinel host. */
	token?: string;
	/** Sleep mode (default: "suspend"). */
	sleepMode?: SleepMode;
	/** Auto-nap after this many consecutive idle minutes with 0 builds, 0 working flows and no recent PTY input (0 = disabled). */
	autoNapIdleMin?: number;
	/** Default duration for explicit `nap` calls and daytime auto-naps (default: "3h"). */
	defaultNapDuration?: string;
	/** Local hour (0–23) to wake when auto-napping overnight (default: 8 → 08:00). */
	overnightWakeHour?: number;
	/** Compact idle Pi sessions at or above this context % right before hibernating (default: 30; 0 = disabled). */
	compactBeforeNapPercent?: number;
}

export interface SentinelState {
	version: 1;
	status: SentinelStatus;
	vmStatus: GcpVmStatus;
	nap: NapRequest | null;
	usedSleepMode: SleepMode | null;
	sleptAtMs: number | null;
	lastPollAtMs: number | null;
	lastPollError: string | null;
	lastWakeAtMs: number | null;
	lastWakeReason: string | null;
	pendingWakeReason: string | null;
	wakeRetryCount: number;
	nextWakeAtMs: number | null;
}

/**
 * Parse a nap duration or target wake time into an epoch timestamp (ms).
 * Supports:
 * - Relative durations: "30m", "3h", "1h30m", "45s", "2.5h"
 * - Local wall-clock HH:MM (24h): "08:30", "22:00" (rolls over to tomorrow if already passed)
 * - ISO-8601 timestamp: "2026-12-16T08:00:00Z"
 */
export function parseWakeAtMs(spec: string | undefined, nowMs = Date.now(), fallback = "3h"): number {
	const raw = (spec ?? "").trim() || fallback;

	// Relative duration: e.g. "3h", "45m", "1h30m", "90s", "2.5h"
	const relRe = /^(?:(\d+(?:\.\d+)?)h)?(?:(\d+(?:\.\d+)?)m)?(?:(\d+(?:\.\d+)?)s)?$/i;
	const rel = relRe.exec(raw);
	if (rel && (rel[1] || rel[2] || rel[3])) {
		const hours = rel[1] ? Number(rel[1]) : 0;
		const mins = rel[2] ? Number(rel[2]) : 0;
		const secs = rel[3] ? Number(rel[3]) : 0;
		const ms = Math.round((hours * 3600 + mins * 60 + secs) * 1000);
		if (ms >= 10_000) return nowMs + ms;
		throw new Error(`Nap duration "${raw}" is too short (minimum 10s).`);
	}

	// Local 24h HH:MM
	const hm = /^(\d{1,2}):(\d{2})$/.exec(raw);
	if (hm) {
		const hour = Number(hm[1]);
		const minute = Number(hm[2]);
		if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) {
			const target = new Date(nowMs);
			target.setHours(hour, minute, 0, 0);
			if (target.getTime() <= nowMs) {
				target.setDate(target.getDate() + 1);
			}
			return target.getTime();
		}
	}

	// ISO-8601 timestamp
	const iso = Date.parse(raw);
	if (Number.isFinite(iso) && iso > nowMs + 10_000) {
		return iso;
	}

	throw new Error(
		`Invalid nap duration/wake time "${raw}". Use relative duration ("3h", "45m", "1h30m"), 24h time ("08:30"), or future ISO timestamp.`
	);
}

export function formatRelativeDuration(ms: number): string {
	if (ms <= 0) return "now";
	const totalMin = Math.round(ms / 60_000);
	if (totalMin < 1) return "<1m";
	if (totalMin < 60) return `${totalMin}m`;
	const h = Math.floor(totalMin / 60);
	const m = totalMin % 60;
	return m > 0 ? `${h}h${m}m` : `${h}h`;
}
