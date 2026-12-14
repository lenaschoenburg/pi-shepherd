/**
 * Pure empirical CI & Merge Queue ETA estimator.
 *
 * Learns per-job execution time, matrix-family averages, runner queue wait
 * (both entry-wave `startedAt - runCreatedAt` and observed `QUEUED -> IN_PROGRESS`
 * transitions), end-to-end workflow wall-clock duration (for early DAG stages like
 * `detect-changes` before downstream matrix jobs fan out), and merge-queue
 * time-to-merge — all piggybacking on polls we already perform.
 */

import { classifyChecks, deduplicateChecks } from "./diff.ts";
import type {
	CheckItemSnapshot,
	CiTimingStats,
	DurationStat,
	EtaEstimate,
	IgnoreCheckRule,
	MergeQueueEntrySnapshot,
} from "./types.ts";

const MIN_JOB_MS = 1_000;
const MAX_JOB_MS = 4 * 60 * 60_000; // 4h
const MAX_QUEUE_WAIT_MS = 45 * 60_000; // 45m
const MIN_WORKFLOW_MS = 5_000;
const MAX_WORKFLOW_MS = 4 * 60 * 60_000; // 4h
const MIN_MQ_MS = 10_000;
const MAX_MQ_MS = 8 * 60 * 60_000; // 8h
const QUEUED_STALE_MS = 6 * 60 * 60_000; // 6h
const MAX_SEEN_SAMPLES = 1_500;
const DEFAULT_FALLBACK_JOB_MS = 2 * 60_000;
const DEFAULT_FALLBACK_QUEUE_WAIT_MS = 20_000;
const MERGE_FINALIZE_BUFFER_MS = 30_000;

const PENDING_STATUSES = new Set(["QUEUED", "IN_PROGRESS", "PENDING", "WAITING", "REQUESTED"]);
const QUEUED_STATUSES = new Set(["QUEUED", "PENDING", "WAITING", "REQUESTED"]);
const SKIP_CONCLUSIONS = new Set(["SKIPPED", "CANCELLED", "STALE", "NEUTRAL"]);

export function createEmptyCiTimingStats(): CiTimingStats {
	return {
		jobs: {},
		jobFamilies: {},
		workflows: {},
		queueWaits: {},
		mergeQueues: {},
		mergeQueuePerPosition: {},
		seenSamples: [],
		queuedSince: {},
	};
}

export function ensureCiTimingStats(stats: CiTimingStats | undefined): CiTimingStats {
	if (!stats || typeof stats !== "object") return createEmptyCiTimingStats();
	return {
		jobs: stats.jobs ?? {},
		jobFamilies: stats.jobFamilies ?? {},
		workflows: stats.workflows ?? {},
		queueWaits: stats.queueWaits ?? {},
		mergeQueues: stats.mergeQueues ?? {},
		mergeQueuePerPosition: stats.mergeQueuePerPosition ?? {},
		seenSamples: Array.isArray(stats.seenSamples) ? stats.seenSamples : [],
		queuedSince: stats.queuedSince ?? {},
	};
}

function parseIsoMs(iso: string | undefined | null): number | undefined {
	if (!iso) return undefined;
	const ms = Date.parse(iso);
	return Number.isFinite(ms) ? ms : undefined;
}

/**
 * Strip trailing matrix arguments like ` (1)` or ` (ccsm-test, false)` so unseen
 * matrix shards inherit the average duration of sibling shards in the same job family.
 */
export function normalizeJobBaseName(name: string): string {
	const trimmed = name.trim();
	const stripped = trimmed.replace(/\s*\([^()]*\)\s*$/, "").trim();
	return stripped.length > 0 ? stripped : trimmed;
}

export function makeJobKey(workflowName: string | undefined, jobName: string): string {
	const wf = (workflowName ?? "").trim().toLowerCase();
	return `${wf}::${jobName.trim().toLowerCase()}`;
}

export function makeJobFamilyKey(workflowName: string | undefined, jobName: string): string {
	const wf = (workflowName ?? "").trim().toLowerCase();
	return `${wf}::${normalizeJobBaseName(jobName).toLowerCase()}`;
}

function makeWorkflowKey(workflowName: string | undefined): string {
	return (workflowName ?? "").trim().toLowerCase();
}

function makeMergeQueueKey(repo: string, baseBranch: string): string {
	return `${repo.trim().toLowerCase()}::${baseBranch.trim().toLowerCase()}`;
}

function updateDurationStat(
	map: Record<string, DurationStat>,
	key: string,
	sampleMs: number,
	now: number,
	minMs: number,
	maxMs: number
): void {
	if (!key || !Number.isFinite(sampleMs) || sampleMs < minMs || sampleMs > maxMs) return;
	const prev = map[key];
	if (!prev || prev.samples <= 0) {
		map[key] = { emaMs: sampleMs, highMs: sampleMs, samples: 1, updatedAt: now };
		return;
	}
	// Exact running average for first 4 samples for fast cold-start convergence, then EMA (alpha=0.25)
	const nextSamples = prev.samples + 1;
	const emaMs =
		prev.samples < 4
			? (prev.emaMs * prev.samples + sampleMs) / nextSamples
			: prev.emaMs * 0.75 + sampleMs * 0.25;
	// Decaying high-water mark so overrun tail estimates stay grounded without locking onto one outlier
	const highMs = Math.max(prev.highMs * 0.92, sampleMs);
	map[key] = {
		emaMs: Math.round(emaMs),
		highMs: Math.round(highMs),
		samples: nextSamples,
		updatedAt: now,
	};
}

function markSampleSeen(stats: CiTimingStats, seenSet: Set<string>, sampleKey: string): boolean {
	if (seenSet.has(sampleKey)) return false;
	seenSet.add(sampleKey);
	stats.seenSamples.push(sampleKey);
	if (stats.seenSamples.length > MAX_SEEN_SAMPLES) {
		const overflow = stats.seenSamples.length - MAX_SEEN_SAMPLES;
		const removed = stats.seenSamples.splice(0, overflow);
		for (const k of removed) seenSet.delete(k);
	}
	return true;
}

function median(values: number[]): number | undefined {
	if (values.length === 0) return undefined;
	const sorted = [...values].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 1 ? sorted[mid]! : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
}

function isCheckPending(check: CheckItemSnapshot): boolean {
	if (check.kind === "status_context") {
		const state = (check.conclusion ?? "").toUpperCase();
		return state === "PENDING" || state === "EXPECTED";
	}
	const status = check.status.toUpperCase();
	return PENDING_STATUSES.has(status) || (!check.conclusion && status !== "COMPLETED");
}

function isCheckQueued(check: CheckItemSnapshot): boolean {
	if (check.kind === "status_context") return false;
	return QUEUED_STATUSES.has(check.status.toUpperCase());
}

/**
 * Ingest completed job runtimes, runner queue waits, and workflow wall-clock durations
 * from a fetched check snapshot into `stats` (idempotent across repeated polls).
 */
export function recordCheckObservations(
	stats: CiTimingStats,
	sha: string,
	rawChecks: readonly CheckItemSnapshot[],
	now: number
): void {
	// Prune stale live queue markers
	for (const [k, ts] of Object.entries(stats.queuedSince)) {
		if (!Number.isFinite(ts) || now - ts > QUEUED_STALE_MS) {
			delete stats.queuedSince[k];
		}
	}

	const checks = deduplicateChecks([...rawChecks]);
	if (checks.length === 0) return;

	const seenSet = new Set(stats.seenSamples);

	// Group check runs by workflow run (`wfKey::runCreatedAt`) to identify entry-stage jobs
	// (so downstream DAG dependency waits are never mistaken for runner queue waits)
	// and to compute completed workflow wall-clock totals.
	interface WorkflowGroup {
		wfKey: string;
		runCreatedMs: number;
		runCreatedIso: string;
		earliestCompletedMs: number;
		latestCompletedMs: number;
		allCompleted: boolean;
		hasSuccess: boolean;
		nonSkippedCount: number;
	}
	const workflowGroups = new Map<string, WorkflowGroup>();

	for (const c of checks) {
		if (c.kind !== "check_run") continue;
		const wfKey = makeWorkflowKey(c.workflowName);
		const runCreatedMs = parseIsoMs(c.runCreatedAt);
		if (!wfKey || runCreatedMs === undefined || !c.runCreatedAt) continue;

		const conclusion = (c.conclusion ?? "").toUpperCase();
		const isSkipped = c.status.toUpperCase() === "COMPLETED" && SKIP_CONCLUSIONS.has(conclusion);
		const gk = `${wfKey}@${c.runCreatedAt}`;
		let g = workflowGroups.get(gk);
		if (!g) {
			g = {
				wfKey,
				runCreatedMs,
				runCreatedIso: c.runCreatedAt,
				earliestCompletedMs: Number.POSITIVE_INFINITY,
				latestCompletedMs: 0,
				allCompleted: true,
				hasSuccess: false,
				nonSkippedCount: 0,
			};
			workflowGroups.set(gk, g);
		}
		if (isSkipped) continue;
		g.nonSkippedCount++;
		if (isCheckPending(c)) {
			g.allCompleted = false;
		} else {
			const compMs = parseIsoMs(c.completedAt);
			if (compMs !== undefined) {
				if (compMs < g.earliestCompletedMs) g.earliestCompletedMs = compMs;
				if (compMs > g.latestCompletedMs) g.latestCompletedMs = compMs;
			}
			if (conclusion === "SUCCESS") g.hasSuccess = true;
		}
	}

	for (const c of checks) {
		if (c.kind !== "check_run") continue;
		const jobKey = makeJobKey(c.workflowName, c.name);
		const familyKey = makeJobFamilyKey(c.workflowName, c.name);
		const wfKey = makeWorkflowKey(c.workflowName);
		const qTrackKey = `${sha}::${jobKey}`;

		if (isCheckQueued(c)) {
			if (stats.queuedSince[qTrackKey] === undefined) {
				stats.queuedSince[qTrackKey] = now;
			}
			continue;
		}

		const startedMs = parseIsoMs(c.startedAt);
		const completedMs = parseIsoMs(c.completedAt);
		const runCreatedMs = parseIsoMs(c.runCreatedAt);
		const status = c.status.toUpperCase();
		const conclusion = (c.conclusion ?? "").toUpperCase();

		// 1. Observed QUEUED -> IN_PROGRESS transition gives exact runner pickup wait
		const observedQueuedAt = stats.queuedSince[qTrackKey];
		if (observedQueuedAt !== undefined && startedMs !== undefined && !isCheckQueued(c)) {
			delete stats.queuedSince[qTrackKey];
			const waitMs = startedMs - observedQueuedAt;
			if (waitMs >= 0 && waitMs <= MAX_QUEUE_WAIT_MS) {
				if (markSampleSeen(stats, seenSet, `q:${jobKey}@${c.startedAt}`)) {
					if (wfKey) updateDurationStat(stats.queueWaits, wfKey, waitMs, now, 0, MAX_QUEUE_WAIT_MS);
					updateDurationStat(stats.queueWaits, "*", waitMs, now, 0, MAX_QUEUE_WAIT_MS);
				}
			}
		} else if (
			// 2. Entry-wave job (`startedAt` occurred before any non-skipped job in this workflow finished):
			//    `startedAt - runCreatedAt` directly measures runner queue wait with zero DAG inflation!
			startedMs !== undefined &&
			runCreatedMs !== undefined &&
			wfKey &&
			c.runCreatedAt &&
			!(status === "COMPLETED" && SKIP_CONCLUSIONS.has(conclusion))
		) {
			const group = workflowGroups.get(`${wfKey}@${c.runCreatedAt}`);
			const isEntryWave = !group || startedMs <= group.earliestCompletedMs + 2_000;
			if (isEntryWave) {
				const waitMs = startedMs - runCreatedMs;
				if (waitMs >= 0 && waitMs <= MAX_QUEUE_WAIT_MS) {
					if (markSampleSeen(stats, seenSet, `q:${jobKey}@${c.startedAt}`)) {
						updateDurationStat(stats.queueWaits, wfKey, waitMs, now, 0, MAX_QUEUE_WAIT_MS);
						updateDurationStat(stats.queueWaits, "*", waitMs, now, 0, MAX_QUEUE_WAIT_MS);
					}
				}
			}
		}

		// 3. Completed job execution time (exclude SKIPPED / CANCELLED / STALE / NEUTRAL)
		if (
			status === "COMPLETED" &&
			conclusion &&
			!SKIP_CONCLUSIONS.has(conclusion) &&
			startedMs !== undefined &&
			completedMs !== undefined &&
			completedMs > startedMs
		) {
			const durMs = completedMs - startedMs;
			if (markSampleSeen(stats, seenSet, `j:${jobKey}@${c.completedAt}`)) {
				updateDurationStat(stats.jobs, jobKey, durMs, now, MIN_JOB_MS, MAX_JOB_MS);
				if (familyKey !== jobKey) {
					updateDurationStat(stats.jobFamilies, familyKey, durMs, now, MIN_JOB_MS, MAX_JOB_MS);
				}
			}
		}
	}

	// 4. Record full green workflow wall-clock durations (`max(completedAt) - runCreatedAt`)
	for (const g of workflowGroups.values()) {
		if (!g.allCompleted || !g.hasSuccess || g.nonSkippedCount === 0) continue;
		const wallMs = g.latestCompletedMs - g.runCreatedMs;
		if (wallMs < MIN_WORKFLOW_MS || wallMs > MAX_WORKFLOW_MS) continue;
		if (markSampleSeen(stats, seenSet, `w:${g.wfKey}@${g.runCreatedIso}`)) {
			updateDurationStat(stats.workflows, g.wfKey, wallMs, now, MIN_WORKFLOW_MS, MAX_WORKFLOW_MS);
		}
	}
}

/**
 * Record a completed merge-queue run when a watched PR merges out of the merge queue.
 */
export function recordMergeQueueCompletion(
	stats: CiTimingStats,
	repo: string,
	baseBranch: string,
	enqueuedAtIso: string | undefined,
	position: number | undefined,
	mergedAtMs: number
): void {
	const enqueuedMs = parseIsoMs(enqueuedAtIso);
	if (enqueuedMs === undefined) return;
	const totalMs = mergedAtMs - enqueuedMs;
	if (totalMs < MIN_MQ_MS || totalMs > MAX_MQ_MS) return;
	const mqKey = makeMergeQueueKey(repo, baseBranch);
	const seenSet = new Set(stats.seenSamples);
	if (!markSampleSeen(stats, seenSet, `mq:${mqKey}@${enqueuedAtIso}`)) return;

	updateDurationStat(stats.mergeQueues, mqKey, totalMs, mergedAtMs, MIN_MQ_MS, MAX_MQ_MS);
	const pos = position && position >= 1 ? position : 1;
	updateDurationStat(stats.mergeQueuePerPosition, mqKey, totalMs / pos, mergedAtMs, MIN_MQ_MS, MAX_MQ_MS);
}

function lookupJobDuration(
	stats: CiTimingStats,
	workflowName: string | undefined,
	jobName: string
): { expectedMs: number; highMs: number; observed: boolean } {
	const exact = stats.jobs[makeJobKey(workflowName, jobName)];
	if (exact) return { expectedMs: exact.emaMs, highMs: exact.highMs, observed: true };

	const family = stats.jobFamilies[makeJobFamilyKey(workflowName, jobName)];
	if (family) return { expectedMs: family.emaMs, highMs: family.highMs, observed: true };

	// Workflow median fallback if we have seen >= 2 other jobs in the same workflow
	const wfPrefix = `${makeWorkflowKey(workflowName)}::`;
	if (wfPrefix !== "::") {
		const siblingDurations: number[] = [];
		for (const [k, v] of Object.entries(stats.jobs)) {
			if (k.startsWith(wfPrefix)) siblingDurations.push(v.emaMs);
		}
		if (siblingDurations.length >= 2) {
			const med = median(siblingDurations)!;
			return { expectedMs: med, highMs: Math.round(med * 1.35), observed: true };
		}
	}

	return {
		expectedMs: DEFAULT_FALLBACK_JOB_MS,
		highMs: Math.round(DEFAULT_FALLBACK_JOB_MS * 1.5),
		observed: false,
	};
}

function estimateOverrunTailMs(expectedMs: number, highMs: number, elapsedMs: number): number {
	const baseTail = Math.max(60_000, Math.min(Math.max(highMs - expectedMs, expectedMs * 0.2), expectedMs * 0.35));
	const overrunMs = Math.max(0, elapsedMs - expectedMs);
	// Smoothly decay tail as elapsed stretches past highMs, floored at 60s so we never falsely report 0s while running
	const decayed = baseTail / (1 + overrunMs / Math.max(expectedMs, 60_000));
	return Math.max(60_000, Math.round(decayed));
}

/**
 * Estimate remaining CI wall-clock time for a PR (or merge-queue speculative commit).
 * Returns `undefined` when no relevant checks are pending.
 */
export function estimateCiEta(
	stats: CiTimingStats,
	sha: string,
	rawChecks: readonly CheckItemSnapshot[],
	options: {
		now: number;
		baseRefName?: string;
		ignoreChecks?: readonly IgnoreCheckRule[];
	}
): EtaEstimate | undefined {
	const { now, baseRefName, ignoreChecks } = options;
	const classified = classifyChecks([...rawChecks], { baseRefName, ignoreChecks });
	if (classified.pendingCount === 0) return undefined;

	const relevant = classified.deduped;
	const pending = relevant.filter(isCheckPending);
	if (pending.length === 0) return undefined;

	// Compute live observed runner queue wait per workflow in THIS run (entry-wave starts + active queue waits)
	const liveQueueSamplesByWf = new Map<string, number[]>();
	const nonSkippedCountByWf = new Map<string, number>();
	const runCreatedByWf = new Map<string, number>();
	const earliestCompletedByWf = new Map<string, number>();

	for (const c of relevant) {
		if (c.kind !== "check_run") continue;
		const wfKey = makeWorkflowKey(c.workflowName);
		const conclusion = (c.conclusion ?? "").toUpperCase();
		if (c.status.toUpperCase() === "COMPLETED" && SKIP_CONCLUSIONS.has(conclusion)) continue;
		nonSkippedCountByWf.set(wfKey, (nonSkippedCountByWf.get(wfKey) ?? 0) + 1);
		const createdMs = parseIsoMs(c.runCreatedAt);
		if (createdMs !== undefined) {
			const prev = runCreatedByWf.get(wfKey);
			if (prev === undefined || createdMs < prev) runCreatedByWf.set(wfKey, createdMs);
		}
		const compMs = parseIsoMs(c.completedAt);
		if (compMs !== undefined) {
			const prev = earliestCompletedByWf.get(wfKey);
			if (prev === undefined || compMs < prev) earliestCompletedByWf.set(wfKey, compMs);
		}
	}

	for (const c of relevant) {
		if (c.kind !== "check_run") continue;
		const wfKey = makeWorkflowKey(c.workflowName);
		const jobKey = makeJobKey(c.workflowName, c.name);
		const list = liveQueueSamplesByWf.get(wfKey) ?? [];
		if (isCheckQueued(c)) {
			const qAt = stats.queuedSince[`${sha}::${jobKey}`] ?? parseIsoMs(c.runCreatedAt);
			if (qAt !== undefined && now > qAt) {
				list.push(Math.min(MAX_QUEUE_WAIT_MS, now - qAt));
			}
		} else {
			const startedMs = parseIsoMs(c.startedAt);
			const createdMs = parseIsoMs(c.runCreatedAt);
			const earliestComp = earliestCompletedByWf.get(wfKey) ?? Number.POSITIVE_INFINITY;
			if (startedMs !== undefined && createdMs !== undefined && startedMs <= earliestComp + 2_000) {
				const w = startedMs - createdMs;
				if (w >= 0 && w <= MAX_QUEUE_WAIT_MS) list.push(w);
			}
		}
		if (list.length > 0) liveQueueSamplesByWf.set(wfKey, list);
	}

	const effectiveQueueWaitForWf = (wfKey: string): { waitMs: number; observed: boolean } => {
		const hist = stats.queueWaits[wfKey] ?? stats.queueWaits["*"];
		const liveMed = median(liveQueueSamplesByWf.get(wfKey) ?? []);
		if (liveMed !== undefined && hist) {
			// Blend live runner pressure with historical average, never underestimating live backlog
			return { waitMs: Math.max(Math.round(hist.emaMs * 0.5 + liveMed * 0.5), liveMed), observed: true };
		}
		if (liveMed !== undefined) return { waitMs: liveMed, observed: true };
		if (hist) return { waitMs: hist.emaMs, observed: true };
		return { waitMs: DEFAULT_FALLBACK_QUEUE_WAIT_MS, observed: false };
	};

	let maxRemainingMs = 0;
	let bottleneck: string | undefined;
	let waitingForRunner = false;
	let observedAny = false;
	const pendingWorkflows = new Set<string>();

	for (const c of pending) {
		const wfKey = makeWorkflowKey(c.workflowName);
		if (wfKey) pendingWorkflows.add(wfKey);
		const jobKey = makeJobKey(c.workflowName, c.name);
		const dur = lookupJobDuration(stats, c.workflowName, c.name);
		if (dur.observed) observedAny = true;

		let remainingMs: number;
		let isQueued = false;

		if (isCheckQueued(c)) {
			isQueued = true;
			const qEst = effectiveQueueWaitForWf(wfKey);
			if (qEst.observed) observedAny = true;
			const qStart = stats.queuedSince[`${sha}::${jobKey}`] ?? parseIsoMs(c.startedAt) ?? parseIsoMs(c.runCreatedAt) ?? now;
			const waitedMs = Math.max(0, now - qStart);
			const remQueueMs =
				waitedMs < qEst.waitMs
					? qEst.waitMs - waitedMs
					: Math.min(Math.max(30_000, Math.round(qEst.waitMs * 0.35)), 3 * 60_000);
			remainingMs = remQueueMs + dur.expectedMs;
		} else {
			const startedMs = parseIsoMs(c.startedAt);
			if (startedMs !== undefined) {
				const elapsedMs = Math.max(0, now - startedMs);
				remainingMs =
					elapsedMs < dur.expectedMs
						? dur.expectedMs - elapsedMs
						: estimateOverrunTailMs(dur.expectedMs, dur.highMs, elapsedMs);
			} else {
				remainingMs = dur.expectedMs;
			}
		}

		if (remainingMs > maxRemainingMs) {
			maxRemainingMs = remainingMs;
			bottleneck = c.workflowName ? `${c.workflowName} / ${c.name}` : c.name;
			waitingForRunner = isQueued;
		}
	}

	// Early-DAG workflow floor: right after push (e.g. only `detect-changes` exists so far),
	// downstream matrix jobs haven't spawned yet — floor by the workflow's historical wall-clock total.
	for (const wfKey of pendingWorkflows) {
		const wfStat = stats.workflows[wfKey];
		const runCreatedMs = runCreatedByWf.get(wfKey);
		if (!wfStat || runCreatedMs === undefined) continue;

		const elapsedWfMs = Math.max(0, now - runCreatedMs);
		const jobCount = nonSkippedCountByWf.get(wfKey) ?? 0;
		const isEarlyStage = jobCount <= 3 || elapsedWfMs < wfStat.emaMs * 0.45;
		if (!isEarlyStage) continue;

		// Adjust workflow floor upward if live runner queue wait exceeds historical queue wait
		const histQueueMs = (stats.queueWaits[wfKey] ?? stats.queueWaits["*"])?.emaMs ?? 0;
		const liveQueueMs = median(liveQueueSamplesByWf.get(wfKey) ?? []) ?? 0;
		const extraQueueLagMs = Math.max(0, liveQueueMs - histQueueMs);

		const wfRemainingMs = Math.max(0, wfStat.emaMs + extraQueueLagMs - elapsedWfMs);
		if (wfRemainingMs > maxRemainingMs) {
			maxRemainingMs = wfRemainingMs;
			bottleneck = `${wfKey} workflow`;
			observedAny = true;
			// Preserve waitingForRunner if all currently pending checks in this workflow are queued
			const wfPending = pending.filter((p) => makeWorkflowKey(p.workflowName) === wfKey);
			waitingForRunner = wfPending.length > 0 && wfPending.every(isCheckQueued);
		}
	}

	return {
		etaAt: now + Math.max(15_000, Math.round(maxRemainingMs)),
		confidence: observedAny ? "observed" : "fallback",
		...(waitingForRunner ? { waitingForRunner: true } : {}),
		...(bottleneck ? { bottleneck } : {}),
	};
}

/**
 * Estimate remaining time until merge for a PR currently in GitHub's Merge Queue.
 * Blends:
 *   1. Speculative merge-queue commit's own live checks (via `estimateCiEta`),
 *   2. GitHub's `MergeQueueEntry.estimatedTimeToMerge` (accounts for queue ahead of us),
 *   3. Our persisted historical merge-queue duration / per-position average.
 */
export function estimateMergeQueueEta(
	stats: CiTimingStats,
	repo: string,
	baseBranch: string,
	entry: MergeQueueEntrySnapshot | undefined,
	options: {
		now: number;
		enqueuedAtFallback?: string;
		ignoreChecks?: readonly IgnoreCheckRule[];
	}
): EtaEstimate | undefined {
	const { now, ignoreChecks } = options;
	const position = entry?.position && entry.position >= 1 ? entry.position : 1;
	const state = (entry?.state ?? "").toUpperCase();

	// Ready to merge at the front of the queue -> imminent
	if (state === "MERGEABLE" && position <= 1) {
		return {
			etaAt: now + MERGE_FINALIZE_BUFFER_MS,
			confidence: "observed",
			queuePosition: position,
			bottleneck: "merging",
		};
	}

	const checksEta =
		entry && entry.checks.length > 0
			? estimateCiEta(stats, entry.headCommitOid ?? `mq-${repo}-${position}`, entry.checks, {
					now,
					baseRefName: baseBranch,
					ignoreChecks,
				})
			: undefined;
	const checksRemMs = checksEta ? Math.max(0, checksEta.etaAt - now) + MERGE_FINALIZE_BUFFER_MS : undefined;

	const ghRemMs =
		typeof entry?.estimatedTimeToMergeSec === "number" && entry.estimatedTimeToMergeSec > 0
			? entry.estimatedTimeToMergeSec * 1_000
			: undefined;

	const mqKey = makeMergeQueueKey(repo, baseBranch);
	const perPosStat = stats.mergeQueuePerPosition[mqKey];
	const totalStat = stats.mergeQueues[mqKey];
	const enqueuedMs = parseIsoMs(entry?.enqueuedAt ?? options.enqueuedAtFallback);
	const elapsedMqMs = enqueuedMs !== undefined ? Math.max(0, now - enqueuedMs) : 0;

	let histRemMs: number | undefined;
	if (perPosStat) {
		const expected = perPosStat.emaMs * position;
		histRemMs =
			elapsedMqMs < expected
				? expected - elapsedMqMs
				: estimateOverrunTailMs(expected, perPosStat.highMs * position, elapsedMqMs);
	} else if (totalStat) {
		histRemMs =
			elapsedMqMs < totalStat.emaMs
				? totalStat.emaMs - elapsedMqMs
				: estimateOverrunTailMs(totalStat.emaMs, totalStat.highMs, elapsedMqMs);
	}

	let combinedMs: number | undefined;
	let observed = false;

	if (position <= 1) {
		// Front of the queue: our own speculative commit checks are the tightest signal
		if (checksRemMs !== undefined && checksEta?.confidence === "observed") {
			combinedMs = checksRemMs;
			observed = true;
		} else if (ghRemMs !== undefined) {
			combinedMs = checksRemMs !== undefined ? Math.max(checksRemMs, ghRemMs) : ghRemMs;
			observed = true;
		} else if (checksRemMs !== undefined) {
			combinedMs = checksRemMs;
			observed = false;
		} else if (histRemMs !== undefined) {
			combinedMs = histRemMs;
			observed = true;
		}
	} else {
		// Behind (position - 1) entries ahead: must wait for BOTH our checks AND entries ahead
		const aheadMs = ghRemMs ?? histRemMs;
		if (checksRemMs !== undefined && aheadMs !== undefined) {
			combinedMs = Math.max(checksRemMs, aheadMs);
			observed = true;
		} else if (aheadMs !== undefined) {
			combinedMs = aheadMs;
			observed = true;
		} else if (checksRemMs !== undefined) {
			combinedMs = checksRemMs;
			observed = checksEta?.confidence === "observed";
		}
	}

	if (combinedMs === undefined) return undefined;

	return {
		etaAt: now + Math.max(MERGE_FINALIZE_BUFFER_MS, Math.round(combinedMs)),
		confidence: observed ? "observed" : "fallback",
		...(checksEta?.waitingForRunner ? { waitingForRunner: true } : {}),
		...(checksEta?.bottleneck ? { bottleneck: checksEta.bottleneck } : {}),
		queuePosition: position,
	};
}

/** Format an `etaAt` timestamp into a compact human countdown (`<1m`, `~4m`, `~1h12m`). */
export function formatEtaCountdown(etaAt: number, now = Date.now()): string {
	const remMs = Math.max(0, etaAt - now);
	if (remMs < 45_000) return "<1m";
	const totalMin = Math.round(remMs / 60_000);
	if (totalMin < 60) return `~${totalMin}m`;
	const hours = Math.floor(totalMin / 60);
	const mins = totalMin % 60;
	return mins > 0 ? `~${hours}h${mins}m` : `~${hours}h`;
}
