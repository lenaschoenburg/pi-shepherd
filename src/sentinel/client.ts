/**
 * Client helpers used by `pi-shepherd` on `pi-build-1` to read `host.json`'s `sentinel`
 * settings, enforce local safety rails before sleeping, and call `POST /nap` / `GET /status`.
 */

import { execFile } from "node:child_process";
import fs from "node:fs";
import { getHostFlowConfigPath } from "../flow/config.ts";
import type { ActiveFlowView } from "../flow/types.ts";
import type { NapRequest, SentinelHostConfig, SentinelState, SleepMode } from "./types.ts";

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
		};
	} catch {
		return null;
	}
}

function runQuiet(cmd: string, args: string[], timeoutMs = 4_000): Promise<{ code: number; stdout: string }> {
	return new Promise((resolve) => {
		execFile(cmd, args, { timeout: timeoutMs }, (err, stdout) => {
			resolve({ code: err ? 1 : 0, stdout: String(stdout ?? "") });
		});
	});
}

export interface NapSafetyCheck {
	safe: boolean;
	blockers: string[];
}

/**
 * Verify it is safe to put the build VM to sleep:
 * - No active LLM or local build steps in any durable flow
 * - No running `gradlew` / `GradleWorkerMain` / `mvn` / `podman run` build processes
 * - Optionally (for automatic idle naps): no interactive SSH/Zellij clients attached
 */
export async function checkLocalSafetyForNap(options: {
	activeFlows: ActiveFlowView[];
	requireNoAttachedClients?: boolean;
}): Promise<NapSafetyCheck> {
	const blockers: string[] = [];

	const working = options.activeFlows.filter(
		(f) => f.live.isWorking || f.waitingForLocalSlot || f.phase === "open_draft" || f.phase === "ready_for_human"
	);
	if (working.length > 0) {
		blockers.push(
			`${working.length} active flow step(s): ${working.map((f) => (f.prNumber ? `#${f.prNumber}` : f.flowId)).join(", ")}`
		);
	}

	// Detect active Gradle/Maven/Podman builds (ignore idle GradleDaemon/KotlinCompileDaemon!)
	const psRes = await runQuiet("ps", ["-eo", "comm,args"]);
	if (psRes.code === 0) {
		const lines = psRes.stdout.split("\n");
		const activeBuild = lines.find(
			(l) =>
				/\bgradle-wrapper\.jar\b/.test(l) ||
				/\bGradleWorkerMain\b/.test(l) ||
				/\bmvn\b.*\b(test|verify|package|compile)\b/.test(l) ||
				/\bpodman\s+(run|build)\b/.test(l)
		);
		if (activeBuild) {
			blockers.push(`active local build process (${activeBuild.trim().slice(0, 80)})`);
		}
	}

	if (options.requireNoAttachedClients) {
		const whoRes = await runQuiet("who", []);
		if (whoRes.code === 0) {
			const ptsLines = whoRes.stdout
				.split("\n")
				.map((l) => l.trim())
				.filter((l) => /\bpts\/\d+\b/.test(l) && !/\(tmux|zellij/i.test(l));
			// Also check active `zellij attach` or sshd/tailscaled interactive PTYs
			const sshPty = psRes.code === 0
				? psRes.stdout
						.split("\n")
						.filter((l) => /tailscaled be-child ssh.*has-tty=true|sshd:.*@pts\//.test(l))
				: [];
			if (sshPty.length > 0 || ptsLines.length > 0) {
				blockers.push(`interactive SSH/terminal client attached`);
			}
		}
	}

	return { safe: blockers.length === 0, blockers };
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
export function computeAutoNapWakeAtMs(cfg: SentinelHostConfig, nowMs = Date.now()): { wakeAtMs: number; label: string } {
	const now = new Date(nowMs);
	const hour = now.getHours();
	const wakeHour = cfg.overnightWakeHour ?? 8;
	if (hour >= 19 || hour < wakeHour) {
		const target = new Date(nowMs);
		target.setHours(wakeHour, 0, 0, 0);
		if (target.getTime() <= nowMs + 15 * 60_000) {
			target.setDate(target.getDate() + 1);
		}
		return {
			wakeAtMs: target.getTime(),
			label: `${String(wakeHour).padStart(2, "0")}:00`,
		};
	}
	// Daytime: default 3h (will still wake immediately on any GitHub event!)
	return {
		wakeAtMs: nowMs + 3 * 3600_000,
		label: cfg.defaultNapDuration ?? "3h",
	};
}
