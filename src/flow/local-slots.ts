/**
 * Host-wide PID-validated semaphore for heavy local build steps (`maxConcurrentLocalSteps`).
 *
 * `maxConcurrentLocalSteps` lives in `~/.pi/agent/shepherd/host.json` to prevent OOM kills
 * from concurrent Gradle/Maven/Podman builds on the VM. All slot inspections, stale-holder
 * reaping, and slot writes are serialized through an atomic cross-process directory mutex
 * (`local-slots/.mutex`) and written atomically via temp-file + `renameSync`, so two
 * processes can never read half-written slots, reap a replacement, or admit > `limit` builds.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
	captureProcessIdentity,
	isProcessIdentityAlive,
	type ProcessIdentity,
} from "../process-id.ts";

export interface LocalSlotHolder extends ProcessIdentity {
	/** Roam can keep executing after its Shepherd process exits. */
	worker?: ProcessIdentity & { session: string };
	slot: number;
	flowId: string;
	prNumber?: number;
	projectRoot: string;
	step: string;
	acquiredAt: number;
}

export interface AcquireLocalSlotParams {
	nativeSession?: string;
	flowId: string;
	prNumber?: number;
	projectRoot: string;
	step: string;
	limit: number;
	isLocalFlowActive?: (flowId: string) => boolean;
}

export type AcquireLocalSlotResult =
	| { acquired: true; slot: number }
	| { acquired: false; holders: LocalSlotHolder[] };

const MUTEX_RETRY_SLEEP_MS = 5;
const MUTEX_MAX_WAIT_MS = 10_000;
const MUTEX_STALE_GRACE_MS = 5_000;

function sleepSync(ms: number): void {
	const arr = new Int32Array(new SharedArrayBuffer(4));
	Atomics.wait(arr, 0, 0, ms);
}

function writeJsonAtomic(filePath: string, value: unknown): void {
	const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
	fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
	fs.renameSync(tmp, filePath);
}

export class HostLocalSlots {
	readonly #dir: string;
	readonly #mutexDir: string;
	readonly #reaperDir: string;
	readonly #mutexOwnerFile: string;
	readonly #identity: ProcessIdentity;
	readonly #isAlive: (id: ProcessIdentity) => boolean;
	#exitHook: (() => void) | null = null;

	constructor(options: {
		dir: string;
		pid?: number;
		identity?: ProcessIdentity;
		isPidAlive?: (pid: number) => boolean;
		isIdentityAlive?: (id: ProcessIdentity) => boolean;
	}) {
		this.#dir = options.dir;
		this.#mutexDir = path.join(options.dir, ".mutex");
		this.#reaperDir = path.join(options.dir, ".mutex.reap");
		this.#mutexOwnerFile = path.join(this.#mutexDir, "owner.json");
		this.#identity = options.identity ?? (options.pid !== undefined ? { pid: options.pid } : captureProcessIdentity());
		this.#isAlive =
			options.isIdentityAlive ??
			(options.isPidAlive ? (id) => options.isPidAlive!(id.pid) : isProcessIdentityAlive);
	}

	#slotPath(slot: number): string {
		return path.join(this.#dir, `slot-${slot}.lock`);
	}

	#ensureExitHook(): void {
		if (this.#exitHook) return;
		this.#exitHook = () => this.releaseProcess();
		process.once("exit", this.#exitHook);
	}

	#tryUnlink(filePath: string): void {
		try {
			fs.unlinkSync(filePath);
		} catch {
			// already removed
		}
	}

	#isMutexStale(): boolean {
		let st: fs.Stats;
		try {
			st = fs.statSync(this.#mutexDir);
		} catch {
			return false;
		}
		if (Date.now() - st.mtimeMs < MUTEX_STALE_GRACE_MS) return false;
		try {
			const owner = JSON.parse(fs.readFileSync(this.#mutexOwnerFile, "utf8")) as Partial<ProcessIdentity>;
			if (typeof owner?.pid === "number" && this.#isAlive(owner as ProcessIdentity)) {
				return false;
			}
		} catch {
			// missing/unreadable owner file after grace period → crashed mid-mkdir
		}
		return true;
	}

	/** Serialize stale-mutex cleanup via a dedicated atomic `.mutex.reap` gate so two reapers can never remove a newly-acquired live mutex. */
	#tryReapStaleMutex(): boolean {
		if (!this.#isMutexStale()) return false;
		try {
			fs.mkdirSync(this.#reaperDir, { mode: 0o700 });
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "EEXIST") {
				// Reap an abandoned reaper dir if it is older than the grace window
				try {
					if (Date.now() - fs.statSync(this.#reaperDir).mtimeMs >= MUTEX_STALE_GRACE_MS) {
						fs.rmSync(this.#reaperDir, { recursive: true, force: true });
					}
				} catch {
					// vanished
				}
				return false;
			}
			return false;
		}
		try {
			// Re-verify inside the serialized reaper gate before removing
			if (!this.#isMutexStale()) return false;
			fs.rmSync(this.#mutexDir, { recursive: true, force: true });
			return true;
		} finally {
			try {
				fs.rmSync(this.#reaperDir, { recursive: true, force: true });
			} catch {
				// best-effort
			}
		}
	}

	/** Serialize all slot-directory mutations across processes using POSIX-atomic `mkdir`. */
	#withMutex<T>(fn: () => T): T {
		fs.mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
		const deadline = Date.now() + MUTEX_MAX_WAIT_MS;
		let locked = false;

		while (true) {
			try {
				fs.mkdirSync(this.#mutexDir, { mode: 0o700 });
				locked = true;
				try {
					writeJsonAtomic(this.#mutexOwnerFile, { ...this.#identity, acquiredAt: Date.now() });
				} catch {
					// owner file is advisory for crash recovery
				}
				break;
			} catch (err) {
				if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
				if (this.#tryReapStaleMutex()) continue;
				if (Date.now() >= deadline) {
					throw new Error(`Timed out acquiring host local-slot mutex at ${this.#mutexDir}`);
				}
				sleepSync(MUTEX_RETRY_SLEEP_MS);
			}
		}

		try {
			return fn();
		} finally {
			if (locked) {
				try {
					// Ownership-safe unlock: verify owner file matches self before removing `.mutex`
					let ownedBySelf = true;
					try {
						const owner = JSON.parse(fs.readFileSync(this.#mutexOwnerFile, "utf8")) as Partial<ProcessIdentity>;
						if (
							typeof owner?.pid === "number" &&
							(owner.pid !== this.#identity.pid ||
								(owner.startTicks && this.#identity.startTicks && owner.startTicks !== this.#identity.startTicks))
						) {
							ownedBySelf = false;
						}
					} catch {
						// if owner file was never written, we still created the dir
					}
					if (ownedBySelf) {
						this.#tryUnlink(this.#mutexOwnerFile);
						fs.rmdirSync(this.#mutexDir);
					}
				} catch {
					// best-effort unlock (rmdir fails safely with ENOTEMPTY if replaced)
				}
			}
		}
	}

	#readSlot(filePath: string): LocalSlotHolder | null {
		try {
			const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as Partial<LocalSlotHolder>;
			if (
				typeof raw?.slot !== "number" ||
				!Number.isSafeInteger(raw.slot) ||
				typeof raw.pid !== "number" ||
				!Number.isSafeInteger(raw.pid) ||
				typeof raw.flowId !== "string" ||
				!raw.flowId
			) {
				return null;
			}
			return {
				slot: raw.slot,
				...(raw.worker?.session && Number.isSafeInteger(raw.worker.pid) ? {worker:raw.worker} : {}),
				pid: raw.pid,
				...(typeof raw.bootId === "string" ? { bootId: raw.bootId } : {}),
				...(typeof raw.startTicks === "string" ? { startTicks: raw.startTicks } : {}),
				flowId: raw.flowId,
				...(typeof raw.prNumber === "number" ? { prNumber: raw.prNumber } : {}),
				projectRoot: typeof raw.projectRoot === "string" ? raw.projectRoot : "",
				step: typeof raw.step === "string" ? raw.step : "",
				acquiredAt: typeof raw.acquiredAt === "number" ? raw.acquiredAt : 0,
			};
		} catch {
			return null;
		}
	}

	#isOwnRecord(holder: LocalSlotHolder): boolean {
		if (holder.pid !== this.#identity.pid) return false;
		if (holder.bootId && this.#identity.bootId && holder.bootId !== this.#identity.bootId) return false;
		if (holder.startTicks && this.#identity.startTicks && holder.startTicks !== this.#identity.startTicks) return false;
		return true;
	}

	/** Must only be called while holding `#withMutex`. */
	#scanAndReapLocked(options?: {
		isLocalFlowActive?: (flowId: string) => boolean;
		excludeFlowId?: string;
	}): LocalSlotHolder[] {
		let names: string[];
		try {
			names = fs.readdirSync(this.#dir);
		} catch {
			return [];
		}
		const live: LocalSlotHolder[] = [];
		for (const name of names) {
			if (!/^slot-\d+\.lock$/.test(name)) continue;
			const full = path.join(this.#dir, name);
			const holder = this.#readSlot(full);
			if (!holder) {
				this.#tryUnlink(full);
				continue;
			}
			const dead = !this.#isAlive(holder) && !(holder.worker && this.#isAlive(holder.worker));
			const staleLocal =
				this.#isOwnRecord(holder) &&
				options?.isLocalFlowActive !== undefined &&
				!options.isLocalFlowActive(holder.flowId);
			if (dead || staleLocal) {
				this.#tryUnlink(full);
				continue;
			}
			if (options?.excludeFlowId && this.#isOwnRecord(holder) && holder.flowId === options.excludeFlowId) {
				continue;
			}
			live.push(holder);
		}
		return live.sort((a, b) => a.slot - b.slot);
	}

	listHolders(options?: { isLocalFlowActive?: (flowId: string) => boolean; excludeFlowId?: string }): LocalSlotHolder[] {
		if (!fs.existsSync(this.#dir)) return [];
		return this.#withMutex(() => this.#scanAndReapLocked(options));
	}

	tryAcquire(params: AcquireLocalSlotParams): AcquireLocalSlotResult {
		const limit = Math.max(0, Math.floor(params.limit));
		if (limit <= 0) return { acquired: true, slot: 0 };

		this.#ensureExitHook();
		return this.#withMutex(() => {
			const allLive = this.#scanAndReapLocked({ isLocalFlowActive: params.isLocalFlowActive });
			const prior = params.nativeSession && allLive.find(h => h.worker?.session === params.nativeSession &&
				h.projectRoot === params.projectRoot && h.flowId === params.flowId && !this.#isAlive(h));
			if (prior) {
				writeJsonAtomic(this.#slotPath(prior.slot), { ...prior, ...this.#identity });
				return { acquired: true, slot: prior.slot };
			}
			const owned = allLive.find((h) => this.#isOwnRecord(h) && h.flowId === params.flowId);
			if (owned) return { acquired: true, slot: owned.slot };

			if (allLive.length >= limit) {
				return { acquired: false, holders: allLive };
			}

			const usedSlots = new Set(allLive.map((h) => h.slot));
			let targetSlot = 0;
			while (usedSlots.has(targetSlot)) targetSlot++;

			const record: LocalSlotHolder = {
				slot: targetSlot,
				...this.#identity,
				flowId: params.flowId,
				...(params.prNumber !== undefined ? { prNumber: params.prNumber } : {}),
				projectRoot: params.projectRoot,
				step: params.step,
				acquiredAt: Date.now(),
			};
			writeJsonAtomic(this.#slotPath(targetSlot), record);
			return { acquired: true, slot: targetSlot };
		});
	}

	/** Bind before authorizing a native edit/build, not on an eventual heartbeat. */
	bindWorker(flowId: string, session: string, pid: number): void {
		this.#withMutex(() => {
			const held = this.#scanAndReapLocked().find(h => this.#isOwnRecord(h) && h.flowId === flowId);
			const worker = { ...captureProcessIdentity(pid), session };
			if (!held || !this.#isAlive(worker)) throw new Error("No active build lease");
			if (held.worker?.pid === pid && held.worker.session === session && this.#isAlive(held.worker)) return;
			if (held.worker && this.#isAlive(held.worker)) throw new Error("Another PR worker is still running");
			writeJsonAtomic(this.#slotPath(held.slot), { ...held, worker });
		});
	}

	release(flowId: string): void {
		if (!fs.existsSync(this.#dir)) return;
		this.#withMutex(() => {
			let names: string[];
			try {
				names = fs.readdirSync(this.#dir);
			} catch {
				return;
			}
			for (const name of names) {
				if (!/^slot-\d+\.lock$/.test(name)) continue;
				const full = path.join(this.#dir, name);
				const holder = this.#readSlot(full);
				if (holder && this.#isOwnRecord(holder) && holder.flowId === flowId) {
					this.#tryUnlink(full);
				}
			}
		});
	}

	releaseProcess(): void {
		if (!fs.existsSync(this.#dir)) return;
		try {
			this.#withMutex(() => {
				let names: string[];
				try {
					names = fs.readdirSync(this.#dir);
				} catch {
					return;
				}
				for (const name of names) {
					if (!/^slot-\d+\.lock$/.test(name)) continue;
					const full = path.join(this.#dir, name);
					const holder = this.#readSlot(full);
					if (holder && this.#isOwnRecord(holder) && !(holder.worker && this.#isAlive(holder.worker))) {
						this.#tryUnlink(full);
					}
				}
			});
		} catch {
			// best-effort during process exit
		}
	}

	dispose(): void {
		this.releaseProcess();
		if (this.#exitHook) {
			process.removeListener("exit", this.#exitHook);
			this.#exitHook = null;
		}
	}
}

/** Shared slot-admission helper used by both `workflow.ts` and `engine.ts` (`ask_coordinator`). */
export function admitLocalSlot(params: {
	localSlots?: HostLocalSlots;
	limit: number;
	flowId: string;
	prNumber?: number;
	projectRoot: string;
	step: string;
	ledgerFlows: Readonly<Record<string, { flowId: string; prNumber?: number }>>;
	isLedgerHolder: (flow: { flowId: string; prNumber?: number }) => boolean;
}): { acquired: true } | { acquired: false; holderTags: string } {
	if (params.limit <= 0) return { acquired: true };
	if (params.localSlots) {
		const res = params.localSlots.tryAcquire({
			flowId: params.flowId,
			prNumber: params.prNumber,
			projectRoot: params.projectRoot,
			step: params.step,
			limit: params.limit,
			isLocalFlowActive: (id) => {
				const f = params.ledgerFlows[id];
				return Boolean(f && params.isLedgerHolder(f));
			},
		});
		if (res.acquired) return { acquired: true };
		return {
			acquired: false,
			holderTags: res.holders.map((h) => (h.prNumber ? `#${h.prNumber}` : h.flowId)).slice(0, 2).join(", "),
		};
	}
	const holders = Object.values(params.ledgerFlows).filter(
		(f) => f.flowId !== params.flowId && params.isLedgerHolder(f),
	);
	if (holders.length >= params.limit) {
		return {
			acquired: false,
			holderTags: holders.map((h) => (h.prNumber ? `#${h.prNumber}` : h.flowId)).slice(0, 2).join(", "),
		};
	}
	return { acquired: true };
}
