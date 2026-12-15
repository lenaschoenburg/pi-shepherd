/**
 * `shepherd-sentinel` daemon — runs on a tiny always-on e2-micro VM over Tailscale.
 *
 * When `pi-build-1` requests a nap (`POST /nap`), sentinel suspends/stops it, then polls
 * GitHub using `pi-shepherd`'s own `fetchPrSnapshots` + `applyPollSnapshots` + `classifyChecks`.
 * The instant any watched PR gets a review, comment, approval, CI completion/failure,
 * merge-queue event, or the scheduled `wakeAtMs` arrives (or `POST /wake` is called by `ssh pb1`),
 * sentinel wakes `pi-build-1` back up.
 */

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { applyPollSnapshots, classifyChecks, createInitialWatermark, summarizeCheckState } from "../diff.ts";
import { fetchPrSnapshots, type ExecFn } from "../github.ts";
import { prKey, type PrSnapshot, type WatchedPr, type WatchStore } from "../types.ts";
import type { GcpClient } from "./gcp.ts";
import { formatRelativeDuration, type NapRequest, type SentinelState, type WakeOnMode } from "./types.ts";

export interface SentinelDaemonOptions {
	gcp: GcpClient;
	exec: ExecFn;
	statePath: string;
	pollIntervalMs?: number;
	sleepDelayMs?: number;
	token?: string;
	now?: () => number;
	log?: (msg: string) => void;
}

const DEFAULT_POLL_INTERVAL_MS = 180_000; // 3 minutes (~20 GraphQL pts/hr)
const DEFAULT_SLEEP_DELAY_MS = 3_000;
const MAX_BODY_BYTES = 1_048_576; // 1 MiB

function createEmptyState(): SentinelState {
	return {
		version: 1,
		status: "idle",
		vmStatus: "UNKNOWN",
		nap: null,
		usedSleepMode: null,
		sleptAtMs: null,
		lastPollAtMs: null,
		lastPollError: null,
		lastWakeAtMs: null,
		lastWakeReason: null,
	};
}

export class SentinelDaemon {
	readonly #gcp: GcpClient;
	readonly #exec: ExecFn;
	readonly #statePath: string;
	readonly #pollIntervalMs: number;
	readonly #sleepDelayMs: number;
	readonly #token: string | undefined;
	readonly #now: () => number;
	readonly #log: (msg: string) => void;

	#state: SentinelState;
	#sleepTimer: ReturnType<typeof setTimeout> | null = null;
	#pollTimer: ReturnType<typeof setTimeout> | null = null;
	#polling = false;
	#disposed = false;

	constructor(options: SentinelDaemonOptions) {
		this.#gcp = options.gcp;
		this.#exec = options.exec;
		this.#statePath = options.statePath;
		this.#pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
		this.#sleepDelayMs = options.sleepDelayMs ?? DEFAULT_SLEEP_DELAY_MS;
		this.#token = options.token?.trim() || undefined;
		this.#now = options.now ?? (() => Date.now());
		this.#log = options.log ?? ((msg) => console.log(`[sentinel ${new Date().toISOString()}] ${msg}`));
		this.#state = this.#loadState();
	}

	getState(): SentinelState {
		return structuredClone(this.#state);
	}

	async start(): Promise<void> {
		try {
			this.#state.vmStatus = await this.#gcp.getStatus();
		} catch (err) {
			this.#log(`initial GCP status check failed: ${err instanceof Error ? err.message : String(err)}`);
		}
		if (this.#state.status === "sleeping" && this.#state.nap) {
			if (this.#state.vmStatus === "RUNNING") {
				this.#log("VM is already RUNNING on sentinel startup; clearing stale sleeping state.");
				this.#state.status = "idle";
				this.#state.nap = null;
			} else {
				this.#log("resuming active nap watch from persisted state.");
				this.#schedulePoll(5_000);
			}
		} else if (this.#state.status === "suspending") {
			// Crashed/restarted mid-countdown; do not unexpectedly suspend on reboot
			this.#state.status = "idle";
			this.#state.nap = null;
		}
		this.#saveState();
	}

	dispose(): void {
		this.#disposed = true;
		this.#clearTimers();
	}

	#clearTimers(): void {
		if (this.#sleepTimer) {
			clearTimeout(this.#sleepTimer);
			this.#sleepTimer = null;
		}
		if (this.#pollTimer) {
			clearTimeout(this.#pollTimer);
			this.#pollTimer = null;
		}
	}

	#loadState(): SentinelState {
		try {
			if (!fs.existsSync(this.#statePath)) return createEmptyState();
			const parsed = JSON.parse(fs.readFileSync(this.#statePath, "utf8")) as Partial<SentinelState>;
			if (parsed?.version !== 1) return createEmptyState();
			return { ...createEmptyState(), ...parsed };
		} catch {
			return createEmptyState();
		}
	}

	#saveState(): void {
		const tmp = `${this.#statePath}.tmp-${process.pid}-${Date.now()}`;
		try {
			fs.mkdirSync(path.dirname(this.#statePath), { recursive: true });
			fs.writeFileSync(tmp, JSON.stringify(this.#state, null, 2), { encoding: "utf8", mode: 0o600 });
			fs.renameSync(tmp, this.#statePath);
		} catch {
			try {
				fs.unlinkSync(tmp);
			} catch {
				// ignore
			}
		}
	}

	/** Accept a nap request, persist it immediately, and suspend/stop after `sleepDelayMs`. */
	scheduleNap(req: NapRequest): SentinelState {
		if (!Number.isFinite(req.wakeAtMs) || req.wakeAtMs <= this.#now()) {
			throw new Error("wakeAtMs must be a future epoch timestamp.");
		}
		this.#clearTimers();
		this.#state.status = "suspending";
		this.#state.nap = structuredClone(req);
		this.#state.lastPollError = null;
		this.#saveState();

		const wakeIn = formatRelativeDuration(req.wakeAtMs - this.#now());
		this.#log(
			`nap scheduled (mode=${req.sleepMode ?? "suspend"}, wakeOn=${req.wakeOn ?? "any"}, wakeIn=${wakeIn}${req.reason ? `, reason=${req.reason}` : ""})`
		);

		this.#sleepTimer = setTimeout(() => {
			this.#sleepTimer = null;
			void this.#executeSleep();
		}, this.#sleepDelayMs);
		return this.getState();
	}

	async #executeSleep(): Promise<void> {
		if (this.#disposed || this.#state.status !== "suspending" || !this.#state.nap) return;
		const preferred = this.#state.nap.sleepMode ?? "suspend";
		try {
			const res = await this.#gcp.sleep(preferred);
			this.#state.usedSleepMode = res.usedMode;
			this.#state.status = "sleeping";
			this.#state.sleptAtMs = this.#now();
			this.#state.vmStatus = res.usedMode === "suspend" ? "SUSPENDING" : "STOPPING";
			this.#saveState();
			this.#log(`VM sleep initiated (usedMode=${res.usedMode}, alreadyAsleep=${res.alreadyAsleep}).`);
			this.#schedulePoll();
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			this.#log(`VM sleep failed: ${msg}`);
			this.#state.status = "idle";
			this.#state.nap = null;
			this.#state.lastPollError = `sleep failed: ${msg}`;
			this.#saveState();
		}
	}

	cancelNap(): SentinelState {
		this.#clearTimers();
		if (this.#state.status === "suspending" || this.#state.status === "sleeping") {
			this.#log(`nap cancelled (was ${this.#state.status}).`);
			this.#state.status = "idle";
			this.#state.nap = null;
			this.#saveState();
		}
		return this.getState();
	}

	async wakeNow(
		reason: string,
		options?: { waitUntilRunning?: boolean; timeoutMs?: number }
	): Promise<{ action: "resumed" | "started" | "already_running"; state: SentinelState }> {
		this.#clearTimers();
		this.#state.status = "waking";
		this.#saveState();
		this.#log(`waking VM: ${reason}`);
		try {
			const res = await this.#gcp.wake(options);
			this.#state.status = "idle";
			this.#state.vmStatus = res.status;
			this.#state.nap = null;
			this.#state.lastWakeAtMs = this.#now();
			this.#state.lastWakeReason = reason;
			this.#state.lastPollError = null;
			this.#saveState();
			this.#log(`wake complete (action=${res.action}, status=${res.status}): ${reason}`);
			return { action: res.action, state: this.getState() };
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			this.#state.lastPollError = `wake failed: ${msg}`;
			// Keep sleeping state if nap still exists so next poll retries waking!
			this.#state.status = this.#state.nap ? "sleeping" : "idle";
			this.#saveState();
			if (this.#state.status === "sleeping") this.#schedulePoll(30_000);
			throw err;
		}
	}

	#schedulePoll(delayMs?: number): void {
		if (this.#disposed || this.#state.status !== "sleeping" || !this.#state.nap) return;
		if (this.#pollTimer) clearTimeout(this.#pollTimer);
		const untilWake = Math.max(1_000, this.#state.nap.wakeAtMs - this.#now());
		const nextMs = Math.min(delayMs ?? this.#pollIntervalMs, untilWake);
		this.#pollTimer = setTimeout(() => {
			this.#pollTimer = null;
			void this.pollOnce();
		}, nextMs);
	}

	/**
	 * Single deterministic poll tick while sleeping (also callable directly from unit tests).
	 * Returns the wake reason if it woke the VM, or `null` if still sleeping / idle.
	 */
	async pollOnce(): Promise<string | null> {
		if (this.#polling || this.#state.status !== "sleeping" || !this.#state.nap) return null;
		this.#polling = true;
		const nap = this.#state.nap;
		try {
			const now = this.#now();
			this.#state.lastPollAtMs = now;

			// 1. Check if VM was already woken manually (GCP Console / `mise run vm-start`)
			// Skip during the first 60s after sleep while GCP transitions RUNNING -> SUSPENDING -> SUSPENDED.
			const sleptAgeMs = this.#state.sleptAtMs ? now - this.#state.sleptAtMs : Infinity;
			if (sleptAgeMs >= 60_000) {
				try {
					const vmStatus = await this.#gcp.getStatus();
					this.#state.vmStatus = vmStatus;
					if (vmStatus === "RUNNING") {
						this.#log("VM is already RUNNING externally; ending nap watch.");
						this.#state.status = "idle";
						this.#state.nap = null;
						this.#state.lastWakeAtMs = now;
						this.#state.lastWakeReason = "external wake detected";
						this.#saveState();
						return "external wake detected";
					}
				} catch (err) {
					this.#log(`GCP status poll failed (continuing): ${err instanceof Error ? err.message : String(err)}`);
				}
			}

			// 2. Scheduled wakeAt deadline reached
			if (now >= nap.wakeAtMs) {
				const reason = `scheduled wakeAt reached${nap.reason ? ` (${nap.reason})` : ""}`;
				await this.wakeNow(reason);
				return reason;
			}

			// 3. GitHub event check (reusing pi-shepherd's fetchPrSnapshots + applyPollSnapshots)
			const wakeOn: WakeOnMode = nap.wakeOn ?? "any";
			if (wakeOn !== "timer_only") {
				const wakeReason = await this.#checkGitHubEvents(nap, wakeOn, now);
				if (wakeReason) {
					await this.wakeNow(wakeReason);
					return wakeReason;
				}
			}

			this.#state.lastPollError = null;
			this.#saveState();
			this.#schedulePoll();
			return null;
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			this.#state.lastPollError = msg;
			this.#saveState();
			this.#log(`poll error (will retry): ${msg}`);
			this.#schedulePoll();
			return null;
		} finally {
			this.#polling = false;
		}
	}

	async #checkGitHubEvents(nap: NapRequest, wakeOn: WakeOnMode, now: number): Promise<string | null> {
		// Group watched PRs + flow PRs by repo
		const byRepo = new Map<string, Set<number>>();
		const addPr = (repo: string | null | undefined, num: number) => {
			if (!repo || !Number.isInteger(num) || num <= 0) return;
			let set = byRepo.get(repo);
			if (!set) {
				set = new Set();
				byRepo.set(repo, set);
			}
			set.add(num);
		};
		for (const w of Object.values(nap.watchedPrs)) addPr(w.repo, w.number);
		for (const f of nap.flowPrs ?? []) addPr(f.repo || nap.repo, f.number);
		if (byRepo.size === 0) return null;

		const snapshots: PrSnapshot[] = [];
		let viewerLogin = nap.viewerLogin;
		for (const [repo, numSet] of byRepo) {
			const fetched = await fetchPrSnapshots(this.#exec, repo, Array.from(numSet));
			if (fetched.viewerLogin && !viewerLogin) viewerLogin = fetched.viewerLogin;
			snapshots.push(...fetched.snapshots);
		}
		if (snapshots.length === 0) return null;

		// Ensure flowPrs not in watchedPrs get baselined on first poll so subsequent events diff cleanly
		const flowPendingByKey = new Map<string, boolean>();
		for (const f of nap.flowPrs ?? []) {
			const repo = f.repo || nap.repo;
			if (!repo) continue;
			const k = prKey(repo, f.number);
			if (f.pendingCi) flowPendingByKey.set(k, true);
		}

		// Record which watched PRs had pending CI prior to this poll
		for (const [k, w] of Object.entries(nap.watchedPrs)) {
			if (w.checkState === "pending") flowPendingByKey.set(k, true);
		}

		for (const snap of snapshots) {
			const k = prKey(snap.repo, snap.number);
			if (!nap.watchedPrs[k]) {
				const classified = classifyChecks(snap.checks, {
					ignoreChecks: nap.ignoreChecks,
					baseRefName: snap.baseRefName,
					pendingCheckSuites: snap.pendingCheckSuites,
				});
				const seeded: WatchedPr = {
					repo: snap.repo,
					number: snap.number,
					title: snap.title,
					url: snap.url,
					headRefName: snap.headRefName,
					baseRefName: snap.baseRefName,
					headRefOid: snap.headRefOid,
					state: snap.state,
					isDraft: snap.isDraft,
					mergeStateStatus: snap.mergeStateStatus,
					reviewDecision: snap.reviewDecision,
					checkState: summarizeCheckState(classified),
					isInMergeQueue: snap.isInMergeQueue,
					mergeQueuePosition: snap.mergeQueueEntry?.position ?? null,
					watchedAt: now,
					lastPolledAt: now,
					watermark: createInitialWatermark(snap),
				};
				nap.watchedPrs[k] = seeded;
			}
		}

		// Check CI-settled condition on any PR that was waiting on pending checks (catches flows in bot/human review loop!)
		for (const snap of snapshots) {
			const k = prKey(snap.repo, snap.number);
			if (!flowPendingByKey.get(k)) continue;
			const classified = classifyChecks(snap.checks, {
				ignoreChecks: nap.ignoreChecks,
				baseRefName: snap.baseRefName,
				pendingCheckSuites: snap.pendingCheckSuites,
			});
			if (classified.pendingCount === 0) {
				const outcome =
					classified.failures.length > 0
						? `${classified.failures.length} failure(s)`
						: classified.allGreen
							? "all green"
							: "settled";
				return `PR #${snap.number}: CI settled (${outcome})`;
			}
		}

		if (wakeOn === "ci_settled") return null;

		// Run pi-shepherd's exact diff engine on a temporary WatchStore
		const tempStore: WatchStore = {
			version: 1,
			projectRoot: "/sentinel",
			defaultRepo: nap.repo,
			viewerLogin,
			nextItemId: 1,
			watchedPrs: nap.watchedPrs,
			items: [],
			epic: null,
		};
		const diff = applyPollSnapshots(tempStore, snapshots, {
			now,
			viewerLogin,
			ignoreChecks: nap.ignoreChecks,
			// On sentinel, wake immediately on settled failures without waiting an extra buffer cycle
			ciSettleMs: 0,
		});

		if (diff.newItems.length > 0) {
			const first = diff.newItems[0]!;
			const extra = diff.newItems.length > 1 ? ` (+${diff.newItems.length - 1} more)` : "";
			return `PR #${first.prNumber}: ${first.kind} — ${first.summary}${extra}`;
		}
		return null;
	}

	/** Create the HTTP server (bind to Tailscale IP or loopback — never public 0.0.0.0). */
	createHttpServer(): http.Server {
		return http.createServer(async (req, res) => {
			const sendJson = (status: number, body: unknown) => {
				const payload = JSON.stringify(body, null, 2);
				res.writeHead(status, {
					"Content-Type": "application/json",
					"Content-Length": Buffer.byteLength(payload),
				});
				res.end(payload);
			};

			try {
				if (this.#token) {
					const auth = req.headers.authorization ?? "";
					if (auth !== `Bearer ${this.#token}`) {
						sendJson(401, { ok: false, error: "Unauthorized" });
						return;
					}
				}

				const url = new URL(req.url ?? "/", "http://localhost");
				const method = req.method ?? "GET";

				if (method === "GET" && (url.pathname === "/health" || url.pathname === "/status")) {
					if (url.searchParams.get("refresh") === "1") {
						try {
							this.#state.vmStatus = await this.#gcp.getStatus();
						} catch {
							// keep last known
						}
					}
					const st = this.getState();
					const wakeInMs = st.nap ? Math.max(0, st.nap.wakeAtMs - this.#now()) : null;
					sendJson(200, {
						ok: true,
						...st,
						wakeInMs,
						wakeIn: wakeInMs !== null ? formatRelativeDuration(wakeInMs) : null,
					});
					return;
				}

				if (method === "POST" && url.pathname === "/nap") {
					const body = await readJsonBody<NapRequest>(req);
					if (!body || typeof body.wakeAtMs !== "number" || typeof body.watchedPrs !== "object") {
						sendJson(400, { ok: false, error: "Invalid NapRequest (requires wakeAtMs and watchedPrs)." });
						return;
					}
					const st = this.scheduleNap(body);
					sendJson(202, {
						ok: true,
						message: `Nap scheduled; sleeping VM in ${Math.round(this.#sleepDelayMs / 1000)}s.`,
						state: st,
					});
					return;
				}

				if (method === "POST" && url.pathname === "/wake") {
					const body = await readJsonBody<{ reason?: string }>(req).catch(() => ({}));
					const wait = url.searchParams.get("wait") === "1";
					const reason = body?.reason?.trim() || "manual wake request";
					const result = await this.wakeNow(reason, { waitUntilRunning: wait });
					sendJson(200, { ok: true, ...result });
					return;
				}

				if (method === "POST" && url.pathname === "/cancel") {
					const st = this.cancelNap();
					sendJson(200, { ok: true, state: st });
					return;
				}

				sendJson(404, { ok: false, error: `Unknown route ${method} ${url.pathname}` });
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				sendJson(500, { ok: false, error: msg });
			}
		});
	}
}

async function readJsonBody<T>(req: http.IncomingMessage): Promise<T> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		let total = 0;
		req.on("data", (chunk: Buffer) => {
			total += chunk.length;
			if (total > MAX_BODY_BYTES) {
				reject(new Error("Request body too large"));
				req.destroy();
				return;
			}
			chunks.push(chunk);
		});
		req.on("end", () => {
			const text = Buffer.concat(chunks).toString("utf8").trim();
			if (!text) {
				resolve({} as T);
				return;
			}
			try {
				resolve(JSON.parse(text) as T);
			} catch {
				reject(new Error("Invalid JSON body"));
			}
		});
		req.on("error", reject);
	});
}
