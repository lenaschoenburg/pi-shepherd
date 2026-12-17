/**
 * Client helpers used by `pi-shepherd` on `pi-build-1` to read `host.json`'s `sentinel`
 * settings, measure PTY keyboard idle time, schedule exact remainder auto-nap timers,
 * enforce local build safety rails, and call `POST /nap` / `GET /status`.
 */

import { execFile } from "node:child_process";
import fs from "node:fs";
import { getHostFlowConfigPath } from "../flow/config.ts";
import type { ActiveFlowView } from "../flow/controller.ts";
import type { ExecFn } from "../github.ts";
import { parseWakeAtMs, type NapRequest, type SentinelHostConfig, type SentinelState, type SleepMode } from "./types.ts";

export function loadSentinelHostConfig(hostConfigPath = getHostFlowConfigPath()): SentinelHostConfig | null {
	try {
		if (!fs.existsSync(hostConfigPath)) return null;
		const raw = JSON.parse(fs.readFileSync(hostConfigPath, "utf8")) as {
			sentinel?: Partial<SentinelHostConfig>;
		};
		const s = raw?.sentinel;
		if (!s || typeof s.url !== "string" || !s.url.trim()) return null;
		const sleepMode: SleepMode = s.sleepMode === "stop" ? "stop" : "suspend";
		return {
			url: s.url.trim().replace(/\/+$/, ""),
			...(typeof s.token === "string" && s.token.trim() ? { token: s.token.trim() } : {}),
			sleepMode,
			autoNapIdleMin:
				typeof s.autoNapIdleMin === "number" && Number.isFinite(s.autoNapIdleMin) && s.autoNapIdleMin > 0
					? Math.floor(s.autoNapIdleMin)
					: 0,
			defaultNapDuration:
				typeof s.defaultNapDuration === "string" && s.defaultNapDuration.trim()
					? s.defaultNapDuration.trim()
					: "3h",
			overnightWakeHour:
				typeof s.overnightWakeHour === "number" && s.overnightWakeHour >= 0 && s.overnightWakeHour <= 23
					? Math.floor(s.overnightWakeHour)
					: 8,
			compactBeforeNapPercent:
				typeof s.compactBeforeNapPercent === "number" &&
				Number.isFinite(s.compactBeforeNapPercent) &&
				s.compactBeforeNapPercent >= 0 &&
				s.compactBeforeNapPercent <= 100
					? Math.floor(s.compactBeforeNapPercent)
					: 30,
		};
	} catch {
		return null;
	}
}

const runQuiet: ExecFn = (cmd, args, options) => new Promise((resolve) => {
	execFile(cmd, args, options ?? {}, (err, stdout, stderr) => {
		resolve({ code: err ? 1 : 0, stdout, stderr });
	});
});

async function inspectProcesses(args: string[], exec = runQuiet): Promise<string> {
	const result = await exec("ps", args, { timeout: 4_000 });
	if (result.code !== 0 || result.killed || !result.stdout.trim()) throw new Error("Process inspection failed");
	return result.stdout;
}

export interface NapSafetyCheck {
	safe: boolean;
	hasActiveFlowWork: boolean;
	hasExternalBuild: boolean;
	blockers: string[];
}

export function isActiveFlowWorking(f: ActiveFlowView): boolean {
	return (
		f.state === "working" ||
		f.phase === "wait_local_slot" ||
		f.phase === "open_draft" ||
		f.phase === "ready_for_human"
	);
}

/**
 * Verify it is safe to put the build VM to sleep:
 * - No active LLM or local build steps in any durable flow
 * - No running `gradlew` / `GradleWorkerMain` / `mvn` / `podman run|build` processes
 */
export async function checkLocalSafetyForNap(options: {
	activeFlows: ActiveFlowView[];
	exec?: ExecFn;
}): Promise<NapSafetyCheck> {
	const blockers: string[] = [];

	const working = options.activeFlows.filter(isActiveFlowWorking);
	const hasActiveFlowWork = working.length > 0;
	if (hasActiveFlowWork) {
		blockers.push(
			`${working.length} active flow step(s): ${working.map((f) => (f.prNumber ? `#${f.prNumber}` : f.flowId)).join(", ")}`
		);
	}

	// Detect active Gradle/Maven/Podman builds (ignore idle GradleDaemon/KotlinCompileDaemon!)
	let hasExternalBuild = false;
	const processes = await inspectProcesses(["-eo", "comm,args"], options.exec);
	const activeBuild = processes.split("\n").find((line) =>
		/\b(?:gradlew|gradle-wrapper\.jar|GradleWrapperMain|GradleWorkerMain)\b/.test(line) ||
		/\bmvn\b.*\b(test|verify|package|compile)\b/.test(line) ||
		/\bpodman\s+(run|build)\b/.test(line)
	);
	if (activeBuild) {
		hasExternalBuild = true;
		blockers.push(`active local build process (${activeBuild.trim().slice(0, 80)})`);
	}

	return { safe: blockers.length === 0, hasActiveFlowWork, hasExternalBuild, blockers };
}

const ZELLIJ_TRANSPORT_COMMS = new Set(["zellij", "tailscaled", "sshd", "sshd-session", "mosh-server"]);

export function isZellijTransportPty(comms: ReadonlySet<string>): boolean {
	if (!comms.has("zellij")) return false;
	for (const comm of comms) {
		if (!ZELLIJ_TRANSPORT_COMMS.has(comm)) return false;
	}
	return true;
}

/**
 * Return the most recent keyboard-input timestamp (`atimeMs`) across all interactive
 * user PTYs (`/dev/pts/*`) on Linux.
 *
 * Uses `atime` (updated by terminal INPUT, not screen output redraws like `btm`) and
 * excludes `zellij` client transport PTYs (whose `atime` ticks every ~30s on nested-session
 * Ping/Pong frames even when nobody is typing, including when wrapped by `tailscaled`/`sshd`),
 * while including every Zellij pane PTY (`pi`, `bash`, `fish`, `btm`, etc.) and any plain
 * interactive SSH shell.
 */
export async function getLatestUserPtyInputAtMs(exec?: ExecFn): Promise<number | null> {
	const uid = typeof process.getuid === "function" ? process.getuid() : null;
	if (uid === null) throw new Error("PTY inspection unavailable");

	const processes = await inspectProcesses(["-u", String(uid), "-o", "tty=,comm="], exec);

	// Group running commands per pts/N so we exclude `zellij attach` transport PTYs
	const commsByPty = new Map<string, Set<string>>();
	for (const rawLine of processes.split("\n")) {
		const trimmed = rawLine.trim();
		if (!trimmed) continue;
		const match = /^(pts\/\d+)\s+(\S+)$/.exec(trimmed);
		if (!match) continue;
		const [, tty, comm] = match;
		let set = commsByPty.get(tty!);
		if (!set) {
			set = new Set();
			commsByPty.set(tty!, set);
		}
		set.add(comm!);
	}

	let latestMs: number | null = null;
	for (const [tty, comms] of commsByPty) {
		if (isZellijTransportPty(comms)) continue;
		try {
			const st = fs.statSync(`/dev/${tty}`);
			if (Number.isFinite(st.atimeMs) && (latestMs === null || st.atimeMs > latestMs)) {
				latestMs = st.atimeMs;
			}
		} catch (err) {
			// PTY closed between ps and stat
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
		}
	}
	return latestMs;
}

export interface IdleNapEvalInput {
	nowMs: number;
	idleWindowMs: number;
	lastShepherdActivityMs: number;
	lastPtyInputMs: number | null;
	cooldownUntilMs: number;
	hasActiveWork: boolean;
	hasExternalBuild: boolean;
}

export interface IdleNapDecision {
	action: "nap" | "arm" | "disarm";
	limitingClock?: "post-wake cooldown" | "PTY keyboard activity" | "shepherd activity";
	delayMs?: number;
	reason: string;
}

const EXTERNAL_BUILD_RECHECK_MS = 60_000;

/**
 * Pure dual-clock idle-nap evaluator:
 * - Disarms immediately whenever Pi or any durable flow is active.
 * - Re-checks in 60s when an external shell build (`gradlew`/`podman`) is running outside Pi.
 * - Otherwise compares BOTH clocks (`lastShepherdActivityMs` and `lastPtyInputMs`); if less
 *   than `idleWindowMs` has elapsed on either clock (or cooldown is active), arms a single
 *   timer for the exact remainder. Once both clocks exceed `idleWindowMs`, triggers `nap`.
 */
export function evaluateIdleNap(input: IdleNapEvalInput): IdleNapDecision {
	if (input.hasActiveWork) {
		return { action: "disarm", reason: "active Pi/flow work" };
	}
	if (input.hasExternalBuild) {
		return {
			action: "arm",
			delayMs: EXTERNAL_BUILD_RECHECK_MS,
			reason: "external local build running",
		};
	}

	const ptyMs = input.lastPtyInputMs ?? 0;
	const latestActivityMs = Math.max(input.lastShepherdActivityMs, ptyMs);
	const earliestByIdle = latestActivityMs + input.idleWindowMs;
	const earliestNapMs = Math.max(earliestByIdle, input.cooldownUntilMs);
	const remainingMs = earliestNapMs - input.nowMs;

	if (remainingMs > 0) {
		const limitingClock =
			input.cooldownUntilMs > earliestByIdle
				? "post-wake cooldown"
				: ptyMs > input.lastShepherdActivityMs
					? "PTY keyboard activity"
					: "shepherd activity";
		return {
			action: "arm",
			delayMs: remainingMs,
			limitingClock,
			reason: `waiting for ${limitingClock} idle window`,
		};
	}

	return { action: "nap", reason: "both shepherd and PTY clocks exceeded idle window" };
}

function authHeaders(cfg: SentinelHostConfig): Record<string, string> {
	return {
		"Content-Type": "application/json",
		...(cfg.token ? { Authorization: `Bearer ${cfg.token}` } : {}),
	};
}

export async function requestSentinelNap(
	cfg: SentinelHostConfig,
	req: NapRequest
): Promise<{ ok: boolean; message: string; state?: SentinelState }> {
	const res = await fetch(`${cfg.url}/nap`, {
		method: "POST",
		headers: authHeaders(cfg),
		body: JSON.stringify(req),
		signal: AbortSignal.timeout(10_000),
	});
	const body = (await res.json().catch(() => ({}))) as {
		ok?: boolean;
		message?: string;
		error?: string;
		state?: SentinelState;
	};
	if (!res.ok || !body.ok) {
		throw new Error(`Sentinel /nap failed (${res.status}): ${body.error ?? body.message ?? res.statusText}`);
	}
	return { ok: true, message: body.message ?? "Nap scheduled.", state: body.state };
}

export async function cancelSentinelNap(cfg: SentinelHostConfig): Promise<void> {
	try {
		await fetch(`${cfg.url}/cancel`, {
			method: "POST",
			headers: authHeaders(cfg),
			signal: AbortSignal.timeout(8_000),
		});
	} catch {
		// best-effort cancel
	}
}

export async function fetchSentinelStatus(
	cfg: SentinelHostConfig
): Promise<(SentinelState & { wakeIn?: string | null }) | null> {
	try {
		const res = await fetch(`${cfg.url}/status`, {
			headers: authHeaders(cfg),
			signal: AbortSignal.timeout(4_000),
		});
		if (!res.ok) return null;
		return (await res.json()) as SentinelState & { wakeIn?: string | null };
	} catch {
		return null;
	}
}

/**
 * Compute smart default wakeAtMs for automatic idle naps:
 * - Between 19:00 and overnightWakeHour-1 local time → wake at `overnightWakeHour:00` next morning.
 * - During daytime work hours → wake after `defaultNapDuration` (default 3h).
 */
export function computeAutoNapWakeAtMs(cfg: SentinelHostConfig, nowMs = Date.now()): { wakeAtMs: number; label: string } | null {
	const hour = new Date(nowMs).getHours();
	const wakeHour = cfg.overnightWakeHour ?? 8;
	const label = hour >= 19 || hour < wakeHour
		? `${String(wakeHour).padStart(2, "0")}:00`
		: cfg.defaultNapDuration ?? "3h";
	const wakeAtMs = parseWakeAtMs(label, nowMs);
	return wakeAtMs - nowMs < 15 * 60_000 ? null : { wakeAtMs, label };
}
