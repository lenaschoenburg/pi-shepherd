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
import { applyPollSnapshots } from "../diff.ts";
import { createEmptyStore } from "../store.ts";
import { fetchPrSnapshots, type ExecFn } from "../github.ts";
import { prKey, type PrSnapshot } from "../types.ts";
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
		pendingWakeReason: null,
		wakeRetryCount: 0,
		nextWakeAtMs: null,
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
	#deadlineTimer: ReturnType<typeof setTimeout> | null = null;
	#pollTimer: ReturnType<typeof setTimeout> | null = null;
	#generation = 0;
	#polling: number | null = null;
	#sleeping: Promise<void> | null = null;
	#waking: Promise<{ action: Awaited<ReturnType<GcpClient["wake"]>>["action"]; state: SentinelState }> | null = null;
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
			this.#state.vmStatus = "UNKNOWN";
			this.#log(`initial GCP status check failed: ${err instanceof Error ? err.message : String(err)}`);
		}
		if (this.#state.status === "waking" || this.#state.pendingWakeReason) {
			const reason = this.#state.pendingWakeReason ?? "recover interrupted wake";
			if (this.#state.vmStatus === "RUNNING") this.#finishWake(reason);
			else if ((this.#state.nextWakeAtMs ?? 0) > this.#now()) this.#scheduleWakeRetry(reason);
			else await this.wakeNow(reason).catch(this.#log);
		} else if (this.#state.nap) {
			if (this.#state.vmStatus === "RUNNING") {
				this.#finishWake("running on startup");
			} else {
				this.#state.status = "sleeping";
				this.#scheduleDeadline();
				this.#schedulePoll(5_000);
			}
		}
		this.#saveState();
	}

	dispose(): void {
		this.#disposed = true;
		this.#clearTimers();
	}

	#clearTimers(): void {
		if (this.#deadlineTimer) clearTimeout(this.#deadlineTimer);
		this.#deadlineTimer = null;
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
		if (!fs.existsSync(this.#statePath)) return createEmptyState();
		const parsed = JSON.parse(fs.readFileSync(this.#statePath, "utf8")) as Partial<SentinelState>;
		if (parsed?.version !== 1) throw new Error("Unsupported sentinel state version");
		return { ...createEmptyState(), ...parsed };
	}

	#saveState(required = false): void {
		const tmp = `${this.#statePath}.tmp-${process.pid}-${Date.now()}`;
		try {
			fs.mkdirSync(path.dirname(this.#statePath), { recursive: true });
			fs.writeFileSync(tmp, JSON.stringify(this.#state, null, 2), { encoding: "utf8", mode: 0o600, flush: true });
			fs.renameSync(tmp, this.#statePath);
		} catch (err) {
			try { fs.unlinkSync(tmp); } catch { /* not created */ }
			this.#log(`Cannot persist sentinel state: ${err}`);
			if (required) throw err;
		}
	}

	/** Accept a nap request, persist it immediately, and suspend/stop after `sleepDelayMs`. */
	scheduleNap(req: NapRequest): SentinelState {
		if (!Number.isFinite(req.wakeAtMs) || req.wakeAtMs <= this.#now()) {
			throw new Error("wakeAtMs must be a future epoch timestamp.");
		}
		if (this.#state.status !== "idle" || this.#waking || this.#sleeping) throw new Error("Nap already in progress");
		const generation = ++this.#generation;
		const previous = this.#state;
		this.#state = { ...previous, status: "suspending", nap: structuredClone(req), sleptAtMs: null, lastPollError: null };
		try {
			this.#saveState(true);
		} catch (err) {
			this.#state = previous;
			throw err;
		}

		const wakeIn = formatRelativeDuration(req.wakeAtMs - this.#now());
		this.#log(
			`nap scheduled (mode=${req.sleepMode ?? "suspend"}, wakeOn=${req.wakeOn ?? "any"}, wakeIn=${wakeIn}${req.reason ? `, reason=${req.reason}` : ""})`
		);

		this.#sleepTimer = setTimeout(() => {
			this.#sleepTimer = null;
			this.#sleeping = this.#executeSleep(generation).finally(() => { this.#sleeping = null; });
		}, this.#sleepDelayMs);
		return this.getState();
	}

	async #executeSleep(generation: number): Promise<void> {
		if (this.#disposed || generation !== this.#generation || !this.#state.nap) return;
		const nap = structuredClone(this.#state.nap);
		let sleepRequested = false;
		try {
			if (nap.wakeOn !== "timer_only" && nap.flowPrs?.length) {
				const reason = await this.#checkGitHubEvents(nap, nap.wakeOn ?? "any", this.#now(), true);
				if (reason) throw new Error(reason);
			}
			if (this.#disposed || generation !== this.#generation) return;
			if (this.#now() >= nap.wakeAtMs) throw new Error("Wake deadline already reached");
			this.#state.nap = nap;
			this.#saveState(true);
			this.#scheduleDeadline();
			sleepRequested = true;
			const res = await this.#gcp.sleep(nap.sleepMode ?? "suspend");
			if (generation !== this.#generation) return;
			this.#state.usedSleepMode = res.usedMode;
			this.#state.status = "sleeping";
			this.#state.sleptAtMs = this.#now();
			this.#state.vmStatus = res.usedMode === "suspend" ? "SUSPENDING" : "STOPPING";
			this.#saveState();
			this.#log(`VM sleep initiated (usedMode=${res.usedMode}, alreadyAsleep=${res.alreadyAsleep}).`);
			this.#schedulePoll();
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			if (generation !== this.#generation || this.#disposed) return;
			this.#log(`VM sleep failed: ${msg}`);
			if (!sleepRequested) {
				this.#clearTimers();
				this.#state.status = "idle";
				this.#state.nap = null;
				this.#state.lastPollError = `Nap cancelled before suspend: ${msg}`;
				this.#saveState();
				return;
			}
			// A transport error/timeout doesn't mean GCP rejected the suspend; keep the nap
			// active so pollOnce watches both GitHub events and external RUNNING recovery.
			this.#state.status = "sleeping";
			this.#state.sleptAtMs = this.#now();
			this.#state.lastPollError = `sleep error: ${msg}`;
			this.#saveState();
			this.#schedulePoll();
		}
	}

	#finishWake(reason: string): void {
		this.#clearTimers();
		this.#state.status = "idle";
		this.#state.vmStatus = "RUNNING";
		this.#state.nap = null;
		this.#state.pendingWakeReason = null;
		this.#state.wakeRetryCount = 0;
		this.#state.nextWakeAtMs = null;
		this.#state.lastWakeAtMs = this.#now();
		this.#state.lastWakeReason = reason;
		this.#state.lastPollError = null;
		this.#saveState();
	}

	async wakeNow(
		reason: string,
		options?: { waitUntilRunning?: boolean; timeoutMs?: number }
	): Promise<{ action: "resumed" | "started" | "already_running"; state: SentinelState }> {
		if (this.#waking) return this.#waking;
		this.#clearTimers();
		++this.#generation;
		this.#state.status = "waking";
		this.#state.pendingWakeReason ??= reason;
		this.#waking = this.#attemptWake(this.#state.pendingWakeReason, options?.timeoutMs)
			.finally(() => { this.#waking = null; });
		return this.#waking;
	}

	async #attemptWake(reason: string, timeoutMs?: number) {
		try {
			this.#saveState();
			this.#log(`waking VM: ${reason}`);
			await this.#sleeping;
			const res = await this.#gcp.wake({ waitUntilRunning: true, timeoutMs });
			if (res.status !== "RUNNING") throw new Error(`VM not running: ${res.status}`);
			this.#log(`wake complete (action=${res.action}, status=${res.status}): ${reason}`);
			this.#finishWake(reason);
			return { action: res.action, state: this.getState() };
		} catch (err) {
			this.#state.lastPollError = `wake failed: ${err}`;
			const delay = Math.min(300_000, 30_000 * 2 ** this.#state.wakeRetryCount++);
			this.#state.nextWakeAtMs = this.#now() + delay;
			this.#saveState();
			this.#scheduleWakeRetry(reason);
			throw err;
		}
	}

	#scheduleWakeRetry(reason: string): void {
		if (this.#disposed) return;
		const delay = Math.max(0, (this.#state.nextWakeAtMs ?? 0) - this.#now());
		this.#pollTimer = setTimeout(() => void this.wakeNow(reason).catch(this.#log), delay);
	}

	// A slow GitHub request must not postpone the deadline.
	#scheduleDeadline(): void {
		const nap = this.#state.nap;
		if (!nap || this.#disposed) return;
		const delay = Math.min(2_147_483_647, Math.max(1, nap.wakeAtMs - this.#now()));
		this.#deadlineTimer = setTimeout(() => {
			if (this.#now() < nap.wakeAtMs) return this.#scheduleDeadline();
			void this.wakeNow(`scheduled wakeAt reached${nap.reason ? ` (${nap.reason})` : ""}`).catch(this.#log);
		}, delay);
	}

	#schedulePoll(delayMs?: number): void {
		if (this.#disposed || this.#state.status !== "sleeping" || !this.#state.nap) return;
		if (this.#pollTimer) clearTimeout(this.#pollTimer);
		const nextMs = delayMs ?? this.#pollIntervalMs;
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
		if (this.#disposed) return null;
		if (this.#state.pendingWakeReason) {
			if ((this.#state.nextWakeAtMs ?? 0) > this.#now()) return null;
			const reason = this.#state.pendingWakeReason;
			return this.wakeNow(reason).then(() => reason, () => null);
		}
		const generation = this.#generation;
		if (this.#polling === generation || this.#state.status !== "sleeping" || !this.#state.nap) return null;
		this.#polling = generation;
		// The diff mutates watermarks. Only publish them after a quiet poll.
		const nap = structuredClone(this.#state.nap);
		try {
			const now = this.#now();
			this.#state.lastPollAtMs = now;

			// 1. Check if VM was already woken manually (GCP Console / `mise run vm-start`)
			// Skip during the first 60s after sleep while GCP transitions RUNNING -> SUSPENDING -> SUSPENDED.
			const sleptAgeMs = this.#state.sleptAtMs ? now - this.#state.sleptAtMs : Infinity;
			if (sleptAgeMs >= 60_000) {
				try {
					const vmStatus = await this.#gcp.getStatus();
					if (generation !== this.#generation) return null;
					this.#state.vmStatus = vmStatus;
					if (vmStatus === "RUNNING") {
						this.#log("external wake detected (VM already RUNNING)");
						this.#finishWake("external wake detected");
						return "external wake detected";
					}
				} catch (err) {
					this.#log(`GCP status poll failed (continuing): ${err instanceof Error ? err.message : String(err)}`);
				}
			}

			// 2. Scheduled wakeAt deadline reached
			if (generation !== this.#generation) return null;
			if (now >= nap.wakeAtMs) {
				const reason = `scheduled wakeAt reached${nap.reason ? ` (${nap.reason})` : ""}`;
				await this.wakeNow(reason);
				return reason;
			}

			// 3. GitHub event check (reusing pi-shepherd's fetchPrSnapshots + applyPollSnapshots)
			const wakeOn: WakeOnMode = nap.wakeOn ?? "any";
			if (wakeOn !== "timer_only") {
				const wakeReason = await this.#checkGitHubEvents(nap, wakeOn, now);
				if (generation !== this.#generation) return null;
				if (wakeReason) {
					await this.wakeNow(wakeReason);
					return wakeReason;
				}
			}

			this.#state.nap = nap;
			this.#state.lastPollError = null;
			this.#saveState();
			this.#schedulePoll();
			return null;
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			if (generation !== this.#generation) return null;
			this.#state.lastPollError = msg;
			this.#saveState();
			this.#log(`poll error (will retry): ${msg}`);
			this.#schedulePoll();
			return null;
		} finally {
			if (this.#polling === generation) this.#polling = null;
		}
	}

	async #checkGitHubEvents(nap: NapRequest, wakeOn: WakeOnMode, now: number, baseline = false): Promise<string | null> {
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
		if (!baseline) for (const w of Object.values(nap.watchedPrs)) addPr(w.repo, w.number);
		for (const f of nap.flowPrs ?? []) {
			const repo = f.repo || nap.repo;
			if (repo && ((baseline && f.headSha) || !nap.watchedPrs[prKey(repo, f.number)]?.watermark)) addPr(repo, f.number);
		}
		if (byRepo.size === 0) return null;

		const snapshots: PrSnapshot[] = [];
		let viewerLogin = nap.viewerLogin;
		for (const [repo, numSet] of byRepo) {
			const fetched = await fetchPrSnapshots(this.#exec, repo, Array.from(numSet));
			if (fetched.viewerLogin && !viewerLogin) viewerLogin = fetched.viewerLogin;
			snapshots.push(...fetched.snapshots);
		}
		if (baseline) {
			for (const [repo, numbers] of byRepo) {
				for (const number of numbers) {
					if (!snapshots.some(s => s.repo === repo && s.number === number && s.state === "OPEN")) {
						throw new Error(`Cannot baseline ${repo}#${number}`);
					}
				}
			}
		}
		nap.viewerLogin = viewerLogin;

		const pendingKeys = new Set<string>();
		for (const f of nap.flowPrs ?? []) {
			const repo = f.repo || nap.repo;
			if (!repo) continue;
			const k = prKey(repo, f.number);
			if (baseline && wakeOn === "any" && f.headSha) {
				const snap = snapshots.find(s => s.repo === repo && s.number === f.number)!;
				if (snap.headRefOid !== f.headSha) return `${k}: head changed during nap handoff`;
				if (f.reviewIds && snap.reviews.some(r => r.state !== "PENDING" && !f.reviewIds!.includes(r.id))) return `${k}: new review`;
				if (f.issueCommentIds && snap.issueComments.some(c => !f.issueCommentIds!.includes(c.id))) return `${k}: new PR comment`;
				// Flow polling reads the last 50 threads, not every historical thread.
				if (f.threadCommentIds && snap.reviewThreads.slice(-50).some(t => {
					const latest = t.comments.at(-1);
					return latest && !f.threadCommentIds!.includes(latest.id);
				})) return `${k}: new thread comment`;
			}
			if (f.pendingCi) pendingKeys.add(k);
		}

		// Record which watched PRs had pending CI prior to this poll
		for (const [k, w] of Object.entries(nap.watchedPrs)) {
			if (w.lastRollupPending) pendingKeys.add(k);
		}

		for (const snap of snapshots) {
			const k = prKey(snap.repo, snap.number);
			if (!nap.watchedPrs[k]) {
				// applyPollSnapshots seeds missing watermarks and classifies aggregate CI.
				nap.watchedPrs[k] = {
					repo: snap.repo,
					number: snap.number,
					title: snap.title,
					url: snap.url,
					headRefName: snap.headRefName,
					baseRefName: snap.baseRefName,
					isDraft: snap.isDraft,
					checkState: "pending",
					addedAt: now,
				};
			}
		}

		const tempStore = createEmptyStore("/sentinel", nap.repo);
		tempStore.viewerLogin = viewerLogin;
		tempStore.watchedPrs = nap.watchedPrs;
		const snapsByRepo = new Map<string, PrSnapshot[]>();
		for (const snap of snapshots) {
			const list = snapsByRepo.get(snap.repo) ?? [];
			list.push(snap);
			snapsByRepo.set(snap.repo, list);
		}
		const allNewItems = [];
		const hasPerRepoSettings = nap.repoSettings !== undefined;
		for (const [repo, repoSnaps] of snapsByRepo) {
			const settings = nap.repoSettings?.[repo];
			const diff = applyPollSnapshots(tempStore, repoSnaps, {
				now,
				viewerLogin,
				ignoreChecks: hasPerRepoSettings ? (settings?.ignoreChecks ?? []) : nap.ignoreChecks,
				botLogins: hasPerRepoSettings ? (settings?.botLogins ?? []) : nap.botLogins,
				// On sentinel, wake immediately on settled failures without waiting an extra buffer cycle
				ciSettleMs: 0,
			});
			allNewItems.push(...diff.newItems);
		}

		for (const snap of snapshots) {
			const key = prKey(snap.repo, snap.number);
			const watched = nap.watchedPrs[key];
			if (pendingKeys.has(key) && watched && !watched.lastRollupPending) {
				return `PR #${snap.number}: CI settled (${watched.checkState})`;
			}
		}
		if (wakeOn === "ci_settled") return null;
		if (allNewItems.length > 0) {
			const first = allNewItems[0]!;
			const extra = allNewItems.length > 1 ? ` (+${allNewItems.length - 1} more)` : "";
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
					if (!body || typeof body.wakeAtMs !== "number" || !body.watchedPrs || typeof body.watchedPrs !== "object" || Array.isArray(body.watchedPrs)) {
						sendJson(400, { ok: false, error: "Invalid NapRequest (requires wakeAtMs and watchedPrs)." });
						return;
					}
					if (this.#state.status !== "idle") {
						sendJson(409, { ok: false, error: "Nap already in progress" });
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
					const body = await readJsonBody<{ reason?: string }>(req).catch(() => ({ reason: undefined }));
					const wait = url.searchParams.get("wait") === "1";
					const reason = body?.reason?.trim() || "manual wake request";
					const result = await this.wakeNow(reason, { waitUntilRunning: wait });
					sendJson(200, { ok: true, ...result });
					return;
				}

				if (method === "POST" && url.pathname === "/cancel") {
					const st = this.#state.nap ? (await this.wakeNow("nap cancelled")).state : this.getState();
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
