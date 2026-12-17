/**
 * Pre-nap context compaction coordinator for `pi-shepherd`.
 *
 * Right before a build VM hibernates (`auto-nap` or `/shepherd nap`), compacts idle Pi
 * sessions whose context usage is at or above the configured threshold (default 30%),
 * waiting up to 5 minutes so sessions wake up with a fresh context instead of paying a
 * cold cache-write penalty after hours of sleep.
 *
 * Multi-session coordination uses two quiet directories under `~/.pi/agent/shepherd/`:
 * - `sessions/<pid>.json` — live Pi sessions on sentinel-enabled hosts
 * - `pre-nap/req-<id>.json` & `pre-nap/ack-<id>-<pid>.json` — zero traffic except right before sleep
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
	captureProcessIdentity,
	isProcessIdentityAlive,
	type ProcessIdentity,
} from "../process-id.ts";
import { prKey, type IgnoreCheckRule, type WatchedPr } from "../types.ts";
import type { FlowPrRef, RepoSentinelSettings } from "./types.ts";

export const DEFAULT_COMPACT_BEFORE_NAP_PERCENT = 30;
export const DEFAULT_PRE_NAP_COMPACT_TIMEOUT_MS = 5 * 60_000;
export const SESSION_PROTOCOL_VERSION = 2;
const STALE_FILE_MAX_AGE_MS = 10 * 60_000;

export interface CompactableContext {
	isIdle(): boolean;
	hasPendingMessages(): boolean;
	getContextUsage(): { percent: number | null; tokens: number | null; contextWindow: number } | undefined;
	compact(options?: {
		customInstructions?: string;
		onComplete?: (result: unknown) => void;
		onError?: (error: Error) => void;
	}): void;
}

export type CompactOutcomeStatus = "compacted" | "skipped" | "busy" | "error";

export interface CompactOutcome {
	status: CompactOutcomeStatus;
	percent?: number;
	error?: string;
}

export interface SessionNapContribution {
	repo: string | null;
	viewerLogin: string | null;
	watchedPrs: Record<string, WatchedPr>;
	flowPrs: FlowPrRef[];
	ignoreChecks: IgnoreCheckRule[];
	botLogins: string[];
}

export interface HostSessionStatus {
	projectRoot?: string;
	projectLabel?: string;
	armed: boolean;
	busy: boolean;
	workingFlows: number;
	openBacklog: number;
	lastActivityMs: number;
}

export interface HostSessionRecord extends Partial<HostSessionStatus>, ProcessIdentity {
	protocolVersion?: number;
	startedAt: number;
	updatedAt?: number;
}

export type HostAutoNapEvaluation =
	| { role: "leader"; latestActivityMs: number; peerCount: number }
	| { role: "follower"; leaderPid: number; leaderLabel: string; latestActivityMs: number; peerCount: number }
	| { role: "blocked"; blocker: string; latestActivityMs: number; peerCount: number };

export interface PeerCompactSummary {
	peers: number;
	compacted: number;
	skipped: number;
	busy: number;
	errors: number;
	timedOut: number;
	incompatible: number;
	ackedPids: number[];
	contributions: SessionNapContribution[];
}

interface PreNapRequestFile {
	id: string;
	protocolVersion?: number;
	thresholdPercent: number;
	requestedByPid: number;
	createdAt: number;
}

interface PreNapAckFile {
	pid: number;
	protocolVersion?: number;
	status: CompactOutcomeStatus;
	percent?: number;
	error?: string;
	napContribution?: SessionNapContribution;
}

const EMPTY_CONTRIBUTION: SessionNapContribution = {
	repo: null,
	viewerLogin: null,
	watchedPrs: {},
	flowPrs: [],
	ignoreChecks: [],
	botLogins: [],
};

function sessionLabel(s: HostSessionRecord): string {
	return s.projectLabel?.trim() || (s.projectRoot ? path.basename(s.projectRoot) : `PID ${s.pid}`);
}

/**
 * Host-wide multi-session auto-nap evaluator:
 * - Blocks if ANY sibling session on this host is actively mid-turn, running a local flow step,
 *   or holding an open backlog item.
 * - Takes the newest activity timestamp across all live sessions on the host so no session
 *   sleeps the VM while a sibling was recently active.
 * - Elects the lowest live PID among armed sessions as the single deterministic nap leader.
 */
export function evaluateHostAutoNap(
	sessions: readonly HostSessionRecord[],
	myPid: number,
): HostAutoNapEvaluation {
	const peerCount = sessions.filter((s) => s.pid !== myPid).length;
	let latestActivityMs = 0;
	for (const s of sessions) {
		const ts = s.lastActivityMs ?? 0;
		if (Number.isFinite(ts) && ts > latestActivityMs) latestActivityMs = ts;
	}

	for (const s of sessions) {
		if (s.pid === myPid) continue;
		const label = sessionLabel(s);
		if (s.protocolVersion !== SESSION_PROTOCOL_VERSION) {
			return {
				role: "blocked",
				blocker: `${label} (legacy session — reload to coordinate)`,
				latestActivityMs,
				peerCount,
			};
		}
		if ((s.workingFlows ?? 0) > 0) {
			const n = s.workingFlows!;
			return { role: "blocked", blocker: `${label} (${n} active flow${n === 1 ? "" : "s"})`, latestActivityMs, peerCount };
		}
		if (s.busy) {
			return { role: "blocked", blocker: `${label} (active session)`, latestActivityMs, peerCount };
		}
		if ((s.openBacklog ?? 0) > 0) {
			const n = s.openBacklog!;
			return { role: "blocked", blocker: `${label} (${n} open backlog)`, latestActivityMs, peerCount };
		}
	}

	const armedSessions = sessions.filter((s) => s.armed === true).sort((a, b) => a.pid - b.pid);
	const leader = armedSessions[0];
	if (!leader || leader.pid === myPid) {
		return { role: "leader", latestActivityMs, peerCount };
	}
	return {
		role: "follower",
		leaderPid: leader.pid,
		leaderLabel: sessionLabel(leader),
		latestActivityMs,
		peerCount,
	};
}

function dedupeIgnoreChecks(rules: readonly IgnoreCheckRule[]): IgnoreCheckRule[] {
	const seen = new Set<string>();
	const out: IgnoreCheckRule[] = [];
	for (const r of rules) {
		const key = `${r.workflow ?? ""}|${r.name ?? ""}|${r.namePrefix ?? ""}|${r.whenStacked ? "1" : "0"}`;
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(r);
	}
	return out;
}

function dedupeLogins(logins: readonly string[]): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const raw of logins) {
		const trimmed = raw.trim();
		const key = trimmed.toLowerCase();
		if (!trimmed || seen.has(key)) continue;
		seen.add(key);
		out.push(trimmed);
	}
	return out;
}

function mergeWatchedPr(existing: WatchedPr, incoming: WatchedPr): WatchedPr {
	const existingFreshness = (existing.watermark ? 1 : 0) * 1e15 + (existing.lastPolledAt ?? existing.addedAt ?? 0);
	const incomingFreshness = (incoming.watermark ? 1 : 0) * 1e15 + (incoming.lastPolledAt ?? incoming.addedAt ?? 0);
	const primary = incomingFreshness > existingFreshness ? incoming : existing;
	const secondary = primary === incoming ? existing : incoming;
	return {
		...primary,
		...(primary.onGreen || secondary.onGreen ? { onGreen: primary.onGreen ?? secondary.onGreen } : {}),
		...(primary.lastRollupPending || secondary.lastRollupPending ? { lastRollupPending: true } : {}),
	};
}

function mergeFlowPr(existing: FlowPrRef, incoming: FlowPrRef): FlowPrRef {
	const primary = incoming.headSha && !existing.headSha ? incoming : existing;
	const secondary = primary === incoming ? existing : incoming;
	return {
		...secondary,
		...primary,
		pendingCi: Boolean(existing.pendingCi || incoming.pendingCi),
	};
}

/**
 * Union sentinel watch sets, flow PR refs, and per-repo check/bot settings from all
 * live Pi sessions on this host so any PR event in any session wakes the VM cleanly.
 */
export function mergeNapContributions(contributions: readonly SessionNapContribution[]): {
	repo: string | null;
	viewerLogin: string | null;
	watchedPrs: Record<string, WatchedPr>;
	flowPrs: FlowPrRef[];
	ignoreChecks: IgnoreCheckRule[];
	botLogins: string[];
	repoSettings: Record<string, RepoSentinelSettings>;
} {
	let repo: string | null = null;
	let viewerLogin: string | null = null;
	const watchedPrs: Record<string, WatchedPr> = {};
	const flowByKey = new Map<string, FlowPrRef>();
	const allIgnoreChecks: IgnoreCheckRule[] = [];
	const allBotLogins: string[] = [];
	const perRepoIgnore = new Map<string, IgnoreCheckRule[]>();
	const perRepoBots = new Map<string, string[]>();

	const addRepoRules = (r: string | null | undefined, c: SessionNapContribution) => {
		if (!r) return;
		if (c.ignoreChecks.length > 0) {
			const list = perRepoIgnore.get(r) ?? [];
			list.push(...c.ignoreChecks);
			perRepoIgnore.set(r, list);
		}
		if (c.botLogins.length > 0) {
			const list = perRepoBots.get(r) ?? [];
			list.push(...c.botLogins);
			perRepoBots.set(r, list);
		}
	};

	const allTrackedRepos = new Set<string>();
	for (const c of contributions) {
		if (!repo && c.repo) repo = c.repo;
		if (!viewerLogin && c.viewerLogin) viewerLogin = c.viewerLogin;
		allIgnoreChecks.push(...c.ignoreChecks);
		allBotLogins.push(...c.botLogins);
		const touchedRepos = new Set<string>();
		if (c.repo) {
			touchedRepos.add(c.repo);
			allTrackedRepos.add(c.repo);
		}

		for (const w of Object.values(c.watchedPrs)) {
			const k = prKey(w.repo, w.number);
			touchedRepos.add(w.repo);
			allTrackedRepos.add(w.repo);
			watchedPrs[k] = watchedPrs[k] ? mergeWatchedPr(watchedPrs[k]!, w) : w;
		}
		for (const f of c.flowPrs) {
			const fRepo = f.repo || c.repo;
			if (!fRepo) continue;
			touchedRepos.add(fRepo);
			allTrackedRepos.add(fRepo);
			const normalized: FlowPrRef = { ...f, repo: fRepo };
			const k = prKey(fRepo, f.number);
			flowByKey.set(k, flowByKey.has(k) ? mergeFlowPr(flowByKey.get(k)!, normalized) : normalized);
		}
		if (c.repo) {
			addRepoRules(c.repo, c);
		} else if (touchedRepos.size === 1) {
			addRepoRules(Array.from(touchedRepos)[0]!, c);
		}
	}

	const repoSettings: Record<string, RepoSentinelSettings> = {};
	for (const r of allTrackedRepos) {
		repoSettings[r] = {
			ignoreChecks: dedupeIgnoreChecks(perRepoIgnore.get(r) ?? []),
			botLogins: dedupeLogins(perRepoBots.get(r) ?? []),
		};
	}

	return {
		repo,
		viewerLogin,
		watchedPrs,
		flowPrs: Array.from(flowByKey.values()),
		ignoreChecks: dedupeIgnoreChecks(allIgnoreChecks),
		botLogins: dedupeLogins(allBotLogins),
		repoSettings,
	};
}

function isPidAlive(pid: number): boolean {
	if (!Number.isSafeInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		// ESRCH = dead; EPERM = PID reused by another user (never our Pi session)
		return code !== "ESRCH" && code !== "EPERM";
	}
}

function writeJsonAtomic(filePath: string, value: unknown): void {
	const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
	fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
	fs.renameSync(tmp, filePath);
}

/**
 * Compact a single Pi session context if it is idle and at or above `thresholdPercent`.
 * Fails open on error or timeout so compaction can never block VM hibernation indefinitely.
 */
export async function compactContextIfNeeded(
	ctx: Partial<CompactableContext> | null | undefined,
	thresholdPercent: number,
	options?: {
		timeoutMs?: number;
		customInstructions?: string;
		/** Shared by local and peer requests until the session receives new work. */
		epoch?: { attempted: boolean };
		onStart?: () => void;
		onFinally?: () => void;
	}
): Promise<CompactOutcome> {
	if (!ctx || thresholdPercent <= 0 || typeof ctx.compact !== "function") return { status: "skipped" };
	if (ctx.isIdle?.() === false || ctx.hasPendingMessages?.() === true) return { status: "busy" };

	// Busy always takes precedence, including after this session already compacted.
	if (options?.epoch?.attempted) return { status: "skipped" };
	const usage = ctx.getContextUsage?.();
	const percent = usage?.percent;
	if (percent == null || !Number.isFinite(percent) || percent < thresholdPercent) {
		return { status: "skipped", ...(percent != null && Number.isFinite(percent) ? { percent } : {}) };
	}

	const timeoutMs = options?.timeoutMs ?? DEFAULT_PRE_NAP_COMPACT_TIMEOUT_MS;
	if (options?.epoch) options.epoch.attempted = true;
	options?.onStart?.();
	try {
		return await new Promise<CompactOutcome>((resolve) => {
			let settled = false;
			const finish = (outcome: CompactOutcome) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				resolve(outcome);
			};
			const timer = setTimeout(() => {
				finish({ status: "error", percent, error: `compaction timed out after ${Math.round(timeoutMs / 1000)}s` });
			}, timeoutMs);

			try {
				ctx.compact!({
					...(options?.customInstructions ? { customInstructions: options.customInstructions } : {}),
					onComplete: () => finish({ status: "compacted", percent }),
					onError: (err) => finish({ status: "error", percent, error: err?.message ?? String(err) }),
				});
			} catch (err) {
				finish({ status: "error", percent, error: err instanceof Error ? err.message : String(err) });
			}
		});
	} finally {
		options?.onFinally?.();
	}
}

export class PreNapCompactPeer {
	readonly #baseDir: string;
	readonly #sessionsDir: string;
	readonly #preNapDir: string;
	readonly #identity: ProcessIdentity;
	readonly #pidFile: string;
	readonly #onCompactRequest: (thresholdPercent: number) => Promise<CompactOutcome>;
	readonly #getNapContribution?: () => SessionNapContribution;
	readonly #isBusy?: () => boolean;
	readonly #handledRequestIds = new Set<string>();
	readonly #isAlive: (id: ProcessIdentity) => boolean;
	readonly #startedAt = Date.now();
	#lastStatusJson = "";
	#watcher: fs.FSWatcher | null = null;
	#started = false;
	#exitHook: (() => void) | null = null;

	constructor(options: {
		baseDir: string;
		pid?: number;
		identity?: ProcessIdentity;
		onCompactRequest: (thresholdPercent: number) => Promise<CompactOutcome>;
		getNapContribution?: () => SessionNapContribution;
		isBusy?: () => boolean;
		isPidAlive?: (pid: number) => boolean;
		isIdentityAlive?: (id: ProcessIdentity) => boolean;
	}) {
		this.#baseDir = options.baseDir;
		this.#sessionsDir = path.join(options.baseDir, "sessions");
		this.#preNapDir = path.join(options.baseDir, "pre-nap");
		this.#identity =
			options.identity ?? (options.pid !== undefined ? { pid: options.pid } : captureProcessIdentity());
		this.#pidFile = path.join(this.#sessionsDir, `${this.#identity.pid}.json`);
		this.#onCompactRequest = options.onCompactRequest;
		this.#getNapContribution = options.getNapContribution;
		this.#isBusy = options.isBusy;
		this.#isAlive =
			options.isIdentityAlive ??
			(options.isPidAlive ? (id) => options.isPidAlive!(id.pid) : isProcessIdentityAlive);
	}

	start(initialStatus?: HostSessionStatus): void {
		if (this.#started) return;
		this.#started = true;
		try {
			fs.mkdirSync(this.#sessionsDir, { recursive: true, mode: 0o700 });
			fs.mkdirSync(this.#preNapDir, { recursive: true, mode: 0o700 });
			this.#writeSessionRecord(initialStatus);
			this.#cleanupStaleFiles();
			this.#watcher = fs.watch(this.#preNapDir, () => {
				this.#scanRequests();
			});
			this.#watcher.unref?.();
			this.#exitHook = () => {
				try {
					fs.unlinkSync(this.#pidFile);
				} catch {
					// best-effort cleanup
				}
			};
			process.once("exit", this.#exitHook);
			this.#scanRequests();
		} catch {
			// Best-effort: never fail Pi startup over optional pre-nap peer registration
		}
	}

	updateStatus(status: HostSessionStatus): void {
		if (!this.#started) return;
		try {
			this.#writeSessionRecord(status);
		} catch {
			// best-effort
		}
	}

	#writeSessionRecord(status?: HostSessionStatus): void {
		const record: HostSessionRecord = {
			...this.#identity,
			protocolVersion: SESSION_PROTOCOL_VERSION,
			startedAt: this.#startedAt,
			...(status ?? {}),
		};
		const fingerprint = JSON.stringify(record);
		if (fingerprint === this.#lastStatusJson) return;
		this.#lastStatusJson = fingerprint;
		writeJsonAtomic(this.#pidFile, { ...record, updatedAt: Date.now() });
	}

	stop(): void {
		this.#started = false;
		if (this.#watcher) {
			try {
				this.#watcher.close();
			} catch {
				// ignore
			}
			this.#watcher = null;
		}
		if (this.#exitHook) {
			process.removeListener("exit", this.#exitHook);
			this.#exitHook = null;
		}
		try {
			fs.unlinkSync(this.#pidFile);
		} catch {
			// ignore
		}
	}

	#cleanupStaleFiles(): void {
		const now = Date.now();
		try {
			for (const name of fs.readdirSync(this.#preNapDir)) {
				const full = path.join(this.#preNapDir, name);
				try {
					const st = fs.statSync(full);
					if (now - st.mtimeMs > STALE_FILE_MAX_AGE_MS) fs.unlinkSync(full);
				} catch {
					// ignore
				}
			}
		} catch {
			// ignore
		}
	}

	#scanRequests(): void {
		if (!this.#started) return;
		let names: string[];
		try {
			names = fs.readdirSync(this.#preNapDir);
		} catch {
			return;
		}
		const now = Date.now();
		for (const name of names) {
			if (!name.startsWith("req-") || !name.endsWith(".json")) continue;
			const full = path.join(this.#preNapDir, name);
			let req: PreNapRequestFile;
			try {
				req = JSON.parse(fs.readFileSync(full, "utf8")) as PreNapRequestFile;
			} catch {
				continue;
			}
			if (!req?.id || req.requestedByPid === this.#identity.pid) continue;
			if (now - req.createdAt > STALE_FILE_MAX_AGE_MS) continue;
			if (this.#handledRequestIds.has(req.id)) continue;
			this.#handledRequestIds.add(req.id);
			if (this.#handledRequestIds.size > 64) {
				const oldest = this.#handledRequestIds.values().next().value;
				if (oldest) this.#handledRequestIds.delete(oldest);
			}
			void this.#handleRequest(req);
		}
	}

	async #handleRequest(req: PreNapRequestFile): Promise<void> {
		let outcome: CompactOutcome;
		try {
			if (req.protocolVersion !== SESSION_PROTOCOL_VERSION) {
				// Reject legacy v1 coordinators that cannot collect our PR contributions
				outcome = { status: "busy", error: "legacy nap coordinator — reload to coordinate" };
			} else if (this.#isBusy?.()) {
				outcome = { status: "busy" };
			} else if (req.thresholdPercent > 0) {
				outcome = await this.#onCompactRequest(req.thresholdPercent);
			} else {
				outcome = { status: "skipped" };
			}
		} catch (err) {
			outcome = { status: "error", error: err instanceof Error ? err.message : String(err) };
		}
		let napContribution: SessionNapContribution = EMPTY_CONTRIBUTION;
		try {
			if (this.#getNapContribution) napContribution = this.#getNapContribution();
		} catch {
			// best-effort
		}
		try {
			const ackPath = path.join(this.#preNapDir, `ack-${req.id}-${this.#identity.pid}.json`);
			const ack: PreNapAckFile = {
				pid: this.#identity.pid,
				protocolVersion: SESSION_PROTOCOL_VERSION,
				status: outcome.status,
				...(outcome.percent !== undefined ? { percent: outcome.percent } : {}),
				...(outcome.error ? { error: outcome.error } : {}),
				napContribution,
			};
			writeJsonAtomic(ackPath, ack);
		} catch {
			// ignore
		}
	}

	listLiveSessions(): HostSessionRecord[] {
		const sessions: HostSessionRecord[] = [];
		let names: string[];
		try {
			names = fs.readdirSync(this.#sessionsDir);
		} catch {
			return sessions;
		}
		for (const name of names) {
			const m = /^(\d+)\.json$/.exec(name);
			if (!m) continue;
			const pid = Number(m[1]);
			const full = path.join(this.#sessionsDir, name);
			let raw: Partial<HostSessionRecord> | undefined;
			try {
				raw = JSON.parse(fs.readFileSync(full, "utf8")) as Partial<HostSessionRecord>;
			} catch {
				raw = undefined;
			}
			const identity: ProcessIdentity = {
				pid,
				...(typeof raw?.bootId === "string" ? { bootId: raw.bootId } : {}),
				...(typeof raw?.startTicks === "string" ? { startTicks: raw.startTicks } : {}),
			};
			if (!this.#isAlive(identity)) {
				try {
					fs.unlinkSync(full);
				} catch {
					// ignore
				}
				continue;
			}
			sessions.push({
				...(raw ?? {}),
				...identity,
				startedAt: typeof raw?.startedAt === "number" ? raw.startedAt : 0,
			});
		}
		// Conservatively surface any live `.flows.lock` whose PID isn't registered in `sessions/`
		// (e.g. a pre-upgrade or non-sentinel Pi session) so we never sleep out from under it.
		const knownPids = new Set(sessions.map((s) => s.pid));
		try {
			for (const name of fs.readdirSync(this.#baseDir)) {
				if (!name.endsWith(".flows.lock")) continue;
				const full = path.join(this.#baseDir, name);
				try {
					const raw = JSON.parse(fs.readFileSync(full, "utf8")) as { pid?: number; startedAt?: number };
					const pid = raw?.pid;
					if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) continue;
					if (knownPids.has(pid) || !this.#isAlive({ pid })) continue;
					knownPids.add(pid);
					sessions.push({
						pid,
						startedAt: typeof raw.startedAt === "number" ? raw.startedAt : 0,
						projectLabel: name.replace(/\.flows\.lock$/, ""),
						workingFlows: 1,
					});
				} catch {
					// ignore unreadable/transient lock file
				}
			}
		} catch {
			// ignore
		}
		return sessions.sort((a, b) => a.pid - b.pid);
	}

	listLivePeerPids(): number[] {
		return this.listLiveSessions()
			.map((s) => s.pid)
			.filter((pid) => pid !== this.#identity.pid);
	}

	/**
	 * Ask all other live Pi sessions on this host to confirm readiness, compact if idle and
	 * >= `thresholdPercent`, and return their fresh sentinel PR watch/flow contributions.
	 * Returns immediately with zero disk writes when no sibling sessions are registered.
	 */
	async requestPeerCompactions(
		thresholdPercent: number,
		options?: {
			timeoutMs?: number;
			pollMs?: number;
			isCancelled?: () => boolean;
		}
	): Promise<PeerCompactSummary> {
		const livePeers = this.listLiveSessions().filter((s) => s.pid !== this.#identity.pid);
		if (livePeers.length === 0) {
			return {
				peers: 0,
				compacted: 0,
				skipped: 0,
				busy: 0,
				errors: 0,
				timedOut: 0,
				incompatible: 0,
				ackedPids: [],
				contributions: [],
			};
		}

		fs.mkdirSync(this.#preNapDir, { recursive: true, mode: 0o700 });
		const id = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
		const reqPath = path.join(this.#preNapDir, `req-${id}.json`);
		const req: PreNapRequestFile = {
			id,
			protocolVersion: SESSION_PROTOCOL_VERSION,
			thresholdPercent,
			requestedByPid: this.#identity.pid,
			createdAt: Date.now(),
		};
		writeJsonAtomic(reqPath, req);

		const timeoutMs = options?.timeoutMs ?? DEFAULT_PRE_NAP_COMPACT_TIMEOUT_MS;
		const pollMs = options?.pollMs ?? 250;
		const peerByPid = new Map<number, HostSessionRecord>(livePeers.map((s) => [s.pid, s]));
		const pending = new Set<number>(peerByPid.keys());
		const summary: PeerCompactSummary = {
			peers: livePeers.length,
			compacted: 0,
			skipped: 0,
			busy: 0,
			errors: 0,
			timedOut: 0,
			incompatible: 0,
			ackedPids: [],
			contributions: [],
		};

		const collectAcks = () => {
			for (const pid of Array.from(pending)) {
				const ackPath = path.join(this.#preNapDir, `ack-${id}-${pid}.json`);
				if (fs.existsSync(ackPath)) {
					try {
						const ack = JSON.parse(fs.readFileSync(ackPath, "utf8")) as PreNapAckFile;
						if (ack.status === "compacted") summary.compacted++;
						else if (ack.status === "busy") summary.busy++;
						else if (ack.status === "error") summary.errors++;
						else summary.skipped++;
						if (ack.protocolVersion === SESSION_PROTOCOL_VERSION && ack.napContribution) {
							summary.ackedPids.push(pid);
							summary.contributions.push(ack.napContribution);
						} else {
							summary.incompatible++;
						}
						pending.delete(pid);
					} catch {
						// wait for atomic rename
					}
					continue;
				}
				const peerIdentity = peerByPid.get(pid) ?? { pid };
				if (!this.#isAlive(peerIdentity)) {
					summary.skipped++;
					pending.delete(pid);
				}
			}
		};

		try {
			await new Promise<void>((resolve) => {
				let done = false;
				let watcher: fs.FSWatcher | null = null;
				const finish = () => {
					if (done) return;
					done = true;
					clearTimeout(deadline);
					clearInterval(poller);
					try {
						watcher?.close();
					} catch {
						// ignore
					}
					resolve();
				};
				const check = () => {
					collectAcks();
					if (pending.size === 0 || options?.isCancelled?.()) finish();
				};
				const deadline = setTimeout(finish, timeoutMs);
				const poller = setInterval(check, pollMs);
				try {
					watcher = fs.watch(this.#preNapDir, check);
					watcher.unref?.();
				} catch {
					// interval fallback covers it
				}
				check();
			});
			summary.timedOut = pending.size;
			return summary;
		} finally {
			try {
				fs.unlinkSync(reqPath);
			} catch {
				// ignore
			}
			for (const pid of peerByPid.keys()) {
				try {
					fs.unlinkSync(path.join(this.#preNapDir, `ack-${id}-${pid}.json`));
				} catch {
					// ignore
				}
			}
		}
	}
}
