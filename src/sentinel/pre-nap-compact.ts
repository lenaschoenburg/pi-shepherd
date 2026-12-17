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

export const DEFAULT_COMPACT_BEFORE_NAP_PERCENT = 30;
export const DEFAULT_PRE_NAP_COMPACT_TIMEOUT_MS = 5 * 60_000;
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

export interface PeerCompactSummary {
	peers: number;
	compacted: number;
	skipped: number;
	busy: number;
	errors: number;
	timedOut: number;
}

interface PreNapRequestFile {
	id: string;
	thresholdPercent: number;
	requestedByPid: number;
	createdAt: number;
}

interface PreNapAckFile {
	pid: number;
	status: CompactOutcomeStatus;
	percent?: number;
	error?: string;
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
	readonly #sessionsDir: string;
	readonly #preNapDir: string;
	readonly #pid: number;
	readonly #pidFile: string;
	readonly #onCompactRequest: (thresholdPercent: number) => Promise<CompactOutcome>;
	readonly #handledRequestIds = new Set<string>();
	readonly #isPidAlive: (pid: number) => boolean;
	#watcher: fs.FSWatcher | null = null;
	#started = false;
	#exitHook: (() => void) | null = null;

	constructor(options: {
		baseDir: string;
		pid?: number;
		onCompactRequest: (thresholdPercent: number) => Promise<CompactOutcome>;
		isPidAlive?: (pid: number) => boolean;
	}) {
		this.#sessionsDir = path.join(options.baseDir, "sessions");
		this.#preNapDir = path.join(options.baseDir, "pre-nap");
		this.#pid = options.pid ?? process.pid;
		this.#pidFile = path.join(this.#sessionsDir, `${this.#pid}.json`);
		this.#onCompactRequest = options.onCompactRequest;
		this.#isPidAlive = options.isPidAlive ?? isPidAlive;
	}

	start(): void {
		if (this.#started) return;
		this.#started = true;
		try {
			fs.mkdirSync(this.#sessionsDir, { recursive: true, mode: 0o700 });
			fs.mkdirSync(this.#preNapDir, { recursive: true, mode: 0o700 });
			writeJsonAtomic(this.#pidFile, { pid: this.#pid, startedAt: Date.now() });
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
			if (!req?.id || req.requestedByPid === this.#pid) continue;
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
			outcome = await this.#onCompactRequest(req.thresholdPercent);
		} catch (err) {
			outcome = { status: "error", error: err instanceof Error ? err.message : String(err) };
		}
		try {
			const ackPath = path.join(this.#preNapDir, `ack-${req.id}-${this.#pid}.json`);
			const ack: PreNapAckFile = {
				pid: this.#pid,
				status: outcome.status,
				...(outcome.percent !== undefined ? { percent: outcome.percent } : {}),
				...(outcome.error ? { error: outcome.error } : {}),
			};
			writeJsonAtomic(ackPath, ack);
		} catch {
			// ignore
		}
	}

	listLivePeerPids(): number[] {
		const peers: number[] = [];
		let names: string[];
		try {
			names = fs.readdirSync(this.#sessionsDir);
		} catch {
			return peers;
		}
		for (const name of names) {
			const m = /^(\d+)\.json$/.exec(name);
			if (!m) continue;
			const pid = Number(m[1]);
			if (pid === this.#pid) continue;
			if (!this.#isPidAlive(pid)) {
				try {
					fs.unlinkSync(path.join(this.#sessionsDir, name));
				} catch {
					// ignore
				}
				continue;
			}
			peers.push(pid);
		}
		return peers;
	}

	/**
	 * Ask all other live Pi sessions on this host to compact if idle and >= `thresholdPercent`.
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
		const peerPids = this.listLivePeerPids();
		if (peerPids.length === 0) {
			return { peers: 0, compacted: 0, skipped: 0, busy: 0, errors: 0, timedOut: 0 };
		}

		fs.mkdirSync(this.#preNapDir, { recursive: true, mode: 0o700 });
		const id = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
		const reqPath = path.join(this.#preNapDir, `req-${id}.json`);
		const req: PreNapRequestFile = {
			id,
			thresholdPercent,
			requestedByPid: this.#pid,
			createdAt: Date.now(),
		};
		writeJsonAtomic(reqPath, req);

		const timeoutMs = options?.timeoutMs ?? DEFAULT_PRE_NAP_COMPACT_TIMEOUT_MS;
		const pollMs = options?.pollMs ?? 250;
		const pending = new Set<number>(peerPids);
		const summary: PeerCompactSummary = {
			peers: peerPids.length,
			compacted: 0,
			skipped: 0,
			busy: 0,
			errors: 0,
			timedOut: 0,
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
						pending.delete(pid);
					} catch {
						// wait for atomic rename
					}
					continue;
				}
				if (!this.#isPidAlive(pid)) {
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
			for (const pid of peerPids) {
				try {
					fs.unlinkSync(path.join(this.#preNapDir, `ack-${id}-${pid}.json`));
				} catch {
					// ignore
				}
			}
		}
	}
}
