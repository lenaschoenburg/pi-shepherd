/**
 * Pure empirical CI & Merge Queue ETA estimator + closed-loop calibration tracker.
 *
 * Learns per-job execution time, matrix-family averages, runner queue wait
 * (both entry-wave `startedAt - runCreatedAt` and observed `QUEUED -> IN_PROGRESS`
 * transitions), separate PR vs. `merge_group` workflow wall-clock durations,
 * and merge-queue speculative-batch timing — all piggybacking on existing polls.
 *
 * Calibration feedback loop: snapshots initial observed predictions (`activePredictions`),
 * scores actual vs. predicted durations on completion (`calibration`), gently self-corrects
 * systematic bias via a clamped EMA `scaleFactor`, and surfaces bad misses in `shepherd status`.
 */

import { createHash } from "node:crypto";
import { classifyChecks, isCheckPending, type ClassifyChecksOptions } from "./checks.ts";
import type {
	ActiveEtaPrediction,
	CheckItemSnapshot,
	CiTimingStats,
	DurationStat,
	EtaCalibrationBucket,
	EtaEstimate,
	EtaFeedbackSample,
	IgnoreCheckRule,
	MergeQueueEntrySnapshot,
	MergeQueuePeerSnapshot,
} from "./types.ts";

export type TimingScope = "pr" | "mq";

const MIN_JOB_MS = 1_000;
const MAX_JOB_MS = 4 * 60 * 60_000; // 4h
const MAX_QUEUE_WAIT_MS = 45 * 60_000; // 45m
const MIN_WORKFLOW_MS = 5_000;
const MAX_WORKFLOW_MS = 4 * 60 * 60_000; // 4h
const MIN_MQ_MS = 10_000;
const MAX_MQ_MS = 8 * 60 * 60_000; // 8h
const QUEUED_STALE_MS = 6 * 60 * 60_000; // 6h
export const PREDICTION_STALE_MS = 8 * 60 * 60_000; // 8h
// A single poll of a large stack plus speculative builds can exceed 1,500 events.
const MAX_SEEN_SAMPLES = 8_192;
const MAX_RECENT_FEEDBACK = 25;
const MIN_SCORED_PREDICTION_MS = 2 * 60_000; // Ignore trivial <2m runs when scoring accuracy
const BAD_MISS_MIN_ABS_MS = 5 * 60_000;
const BAD_MISS_REL_THRESHOLD = 0.35;
const CALIBRATION_MIN_SAMPLES = 3;
const CALIBRATION_MIN_SCALE = 0.75;
const CALIBRATION_MAX_SCALE = 1.5;
const DEFAULT_FALLBACK_JOB_MS = 2 * 60_000;
const DEFAULT_FALLBACK_QUEUE_WAIT_MS = 20_000;
const MERGE_FINALIZE_BUFFER_MS = 30_000;

const SKIP_CONCLUSIONS = new Set(["SKIPPED", "CANCELLED", "STALE", "NEUTRAL"]);
const ACTIVE_MQ_STATES = new Set(["AWAITING_CHECKS", "MERGEABLE", "LOCKED"]);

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
		activePredictions: {},
		calibration: { recent: [] },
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
		activePredictions: stats.activePredictions ?? {},
		calibration: {
			...(stats.calibration?.ci ? { ci: stats.calibration.ci } : {}),
			...(stats.calibration?.mq ? { mq: stats.calibration.mq } : {}),
			recent: Array.isArray(stats.calibration?.recent) ? stats.calibration.recent : [],
		},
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

function makeScopedWorkflowKey(workflowName: string | undefined, scope: TimingScope): string {
	const base = makeWorkflowKey(workflowName);
	if (!base) return "";
	return scope === "mq" ? `mq::${base}` : base;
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
	const recentMs = [...(prev?.recentMs ?? []).slice(-7), sampleMs];
	if (!prev || prev.samples <= 0) {
		map[key] = { recentMs, emaMs: sampleMs, highMs: sampleMs, samples: 1, updatedAt: now };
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
		recentMs,
		emaMs: Math.round(emaMs),
		highMs: Math.round(highMs),
		samples: nextSamples,
		updatedAt: now,
	};
}

function markSampleSeen(stats: CiTimingStats, seenSet: Set<string>, sampleKey: string, source: string): boolean {
	// Keep the larger FIFO compact and still recognize pre-upgrade plaintext keys.
	const id = createHash("sha256").update(`${source}:${sampleKey}`).digest("base64url").slice(0, 16);
	if (seenSet.has(id) || seenSet.has(sampleKey)) return false;
	seenSet.add(id);
	stats.seenSamples.push(id);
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

function clamp(val: number, min: number, max: number): number {
	return Math.max(min, Math.min(max, val));
}

function isCheckQueued(check: CheckItemSnapshot): boolean {
	// A pending external check, suite placeholder or approval gate isn't a runner request.
	return check.kind === "check_run" && Boolean(check.workflowName) && check.name !== "(workflow queued)" && check.status === "QUEUED";
}

interface TimingOptions {
	baseRefName?: string;
	ignoreChecks?: readonly IgnoreCheckRule[];
	isStacked?: boolean;
	scope?: TimingScope;
}

export function recordSnapshotObservations(
	stats: CiTimingStats,
	snapshot: { headRefOid: string; checks: CheckItemSnapshot[]; baseRefName: string; mergeQueueEntry?: MergeQueueEntrySnapshot },
	now: number,
	ignoreChecks?: readonly IgnoreCheckRule[],
	isStacked?: boolean,
): void {
	const options = { baseRefName: snapshot.baseRefName, ignoreChecks, isStacked };
	recordCheckObservations(stats, snapshot.headRefOid, snapshot.checks, now, options);
	const entry = snapshot.mergeQueueEntry;
	if (!entry) return;
	for (const peer of [entry, ...(entry.peers ?? [])]) {
		if (peer !== entry && peer.headCommitOid === entry.headCommitOid) continue;
		if (peer.headCommitOid && peer.checks.length) {
			recordCheckObservations(stats, peer.headCommitOid, peer.checks, now, { ...options, scope: "mq" });
		}
	}
}

function calibrationScale(stats: CiTimingStats, kind: "ci" | "mq"): number {
	const bucket = stats.calibration?.[kind];
	if (!bucket || bucket.samples < CALIBRATION_MIN_SAMPLES) return 1;
	return clamp(bucket.scaleFactor, CALIBRATION_MIN_SCALE, CALIBRATION_MAX_SCALE);
}

/**
 * Ingest completed job runtimes, runner queue waits, and scoped workflow wall-clock durations
 * from a fetched check snapshot into `stats` (idempotent across repeated polls).
 */
export function recordCheckObservations(
	stats: CiTimingStats,
	sha: string,
	rawChecks: readonly CheckItemSnapshot[],
	now: number,
	options: TimingOptions = {}
): void {
	const scope: TimingScope = options.scope ?? "pr";

	const checks = classifyChecks([...rawChecks], options).deduped;
	// Consume previous markers once; only jobs still queued below renew them.
	const previous = new Map<string, number>();
	for (const [k, ts] of Object.entries(stats.queuedSince)) {
		if (!Number.isFinite(ts) || now - ts > QUEUED_STALE_MS || k.split("::")[1] === "") {
			delete stats.queuedSince[k];
		} else if (k.startsWith(`${sha}::`)) {
			previous.set(k, ts);
			delete stats.queuedSince[k];
		}
	}
	if (checks.length === 0) return;

	const seenSet = new Set(stats.seenSamples);

	interface WorkflowGroup {
		scopedWfKey: string;
		runCreatedMs: number;
		runCreatedIso: string;
		earliestCompletedMs: number;
		latestCompletedMs: number;
		allGreen: boolean;
	}
	const workflowGroups = new Map<string, WorkflowGroup>();

	for (const c of checks) {
		if (c.kind !== "check_run") continue;
		const wfKey = makeWorkflowKey(c.workflowName);
		const scopedWfKey = makeScopedWorkflowKey(c.workflowName, scope);
		const runCreatedMs = parseIsoMs(c.runCreatedAt);
		if (!wfKey || !scopedWfKey || runCreatedMs === undefined || !c.runCreatedAt) continue;

		const conclusion = (c.conclusion ?? "").toUpperCase();
		const isSkipped = c.status.toUpperCase() === "COMPLETED" && SKIP_CONCLUSIONS.has(conclusion);
		const gk = `${scopedWfKey}@${c.runCreatedAt}`;
		let g = workflowGroups.get(gk);
		if (!g) {
			g = {
				scopedWfKey,
				runCreatedMs,
				runCreatedIso: c.runCreatedAt,
				earliestCompletedMs: Number.POSITIVE_INFINITY,
				latestCompletedMs: 0,
				allGreen: true,
			};
			workflowGroups.set(gk, g);
		}
		if (isSkipped && (conclusion === "SKIPPED" || conclusion === "NEUTRAL")) continue;
		const compMs = parseIsoMs(c.completedAt);
		if (isCheckPending(c) || conclusion !== "SUCCESS" || compMs === undefined) g.allGreen = false;
		if (compMs !== undefined && !isSkipped) {
			g.earliestCompletedMs = Math.min(g.earliestCompletedMs, compMs);
			g.latestCompletedMs = Math.max(g.latestCompletedMs, compMs);
		}
	}

	for (const c of checks) {
		if (c.kind !== "check_run" || c.name === "(workflow queued)") continue;
		const jobKey = makeJobKey(c.workflowName, c.name);
		const familyKey = makeJobFamilyKey(c.workflowName, c.name);
		const wfKey = makeWorkflowKey(c.workflowName);
		const scopedWfKey = makeScopedWorkflowKey(c.workflowName, scope);
		const qTrackKey = `${sha}::${jobKey}`;

		const runCreatedMs = parseIsoMs(c.runCreatedAt);
		const prior = previous.get(qTrackKey);
		const observedQueuedAt = prior !== undefined && prior >= (runCreatedMs ?? 0) ? prior : undefined;
		if (isCheckQueued(c)) {
			stats.queuedSince[qTrackKey] = observedQueuedAt ?? now;
			continue;
		}

		const startedMs = parseIsoMs(c.startedAt);
		const completedMs = parseIsoMs(c.completedAt);
		const status = c.status.toUpperCase();
		const conclusion = (c.conclusion ?? "").toUpperCase();
		if (SKIP_CONCLUSIONS.has(conclusion)) continue;

		// Only entry-wave jobs can use workflow creation as a proxy for queue entry.
		if (wfKey && startedMs !== undefined && (status === "IN_PROGRESS" || status === "COMPLETED")) {
			const group = workflowGroups.get(`${scopedWfKey}@${c.runCreatedAt}`);
			const entryWave = group && startedMs <= group.earliestCompletedMs + 2_000;
			const queuedAt = observedQueuedAt ?? (entryWave ? runCreatedMs : undefined);
			if (queuedAt !== undefined && startedMs >= queuedAt && startedMs - queuedAt <= MAX_QUEUE_WAIT_MS &&
				markSampleSeen(stats, seenSet, `q:${jobKey}@${c.startedAt}`, sha)) {
				updateDurationStat(stats.queueWaits, wfKey, startedMs - queuedAt, now, 0, MAX_QUEUE_WAIT_MS);
				updateDurationStat(stats.queueWaits, "*", startedMs - queuedAt, now, 0, MAX_QUEUE_WAIT_MS);
			}
		}

		// Completed job execution time (exclude SKIPPED / CANCELLED / STALE / NEUTRAL)
		if (
			status === "COMPLETED" &&
			conclusion &&
			startedMs !== undefined &&
			completedMs !== undefined &&
			completedMs > startedMs
		) {
			const durMs = completedMs - startedMs;
			if (markSampleSeen(stats, seenSet, `j:${jobKey}@${c.completedAt}`, sha)) {
				updateDurationStat(stats.jobs, jobKey, durMs, now, MIN_JOB_MS, MAX_JOB_MS);
				if (familyKey !== jobKey) {
					updateDurationStat(stats.jobFamilies, familyKey, durMs, now, MIN_JOB_MS, MAX_JOB_MS);
				}
			}
		}
	}

	// Record full green workflow wall-clock durations (`max(completedAt) - runCreatedAt`),
	//    keeping `mq::` merge-queue workflows separate from PR workflows!
	for (const g of workflowGroups.values()) {
		if (!g.allGreen || !g.latestCompletedMs) continue;
		const wallMs = g.latestCompletedMs - g.runCreatedMs;
		if (wallMs < MIN_WORKFLOW_MS || wallMs > MAX_WORKFLOW_MS) continue;
		if (markSampleSeen(stats, seenSet, `w:${g.scopedWfKey}@${g.runCreatedIso}`, sha)) {
			updateDurationStat(stats.workflows, g.scopedWfKey, wallMs, now, MIN_WORKFLOW_MS, MAX_WORKFLOW_MS);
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
	mergedAtMs: number,
	prNumber?: number
): void {
	const enqueuedMs = parseIsoMs(enqueuedAtIso);
	if (enqueuedMs === undefined) return;
	const totalMs = mergedAtMs - enqueuedMs;
	if (totalMs < MIN_MQ_MS || totalMs > MAX_MQ_MS) return;
	const mqKey = makeMergeQueueKey(repo, baseBranch);
	const seenSet = new Set(stats.seenSamples);
	if (!markSampleSeen(stats, seenSet, `mq:${mqKey}@${enqueuedAtIso}`, String(prNumber ?? ""))) return;

	updateDurationStat(stats.mergeQueues, mqKey, totalMs, mergedAtMs, MIN_MQ_MS, MAX_MQ_MS);
	const pos = position && position >= 1 ? position : 1;
	updateDurationStat(stats.mergeQueuePerPosition, mqKey, totalMs / pos, mergedAtMs, MIN_MQ_MS, MAX_MQ_MS);
}

/**
 * Snapshot an initial ETA prediction for a running CI or Merge Queue cycle so we can
 * score prediction accuracy once the run finishes (idempotent per key).
 */
export function trackEtaPrediction(
	stats: CiTimingStats,
	key: string,
	params: {
		kind: "ci" | "mq";
		prNumber: number;
		eta: EtaEstimate | undefined;
		now: number;
	}
): void {
	const active = (stats.activePredictions ??= {});
	// Prune stale predictions (> 8h)
	for (const [k, pred] of Object.entries(active)) {
		if (!pred || params.now - pred.predictedAt > PREDICTION_STALE_MS) {
			delete active[k];
		}
	}
	if (!params.eta || params.eta.confidence === "fallback") return;
	// Keep the first recorded prediction for this cycle so we measure real end-to-end accuracy,
	// not trivially accurate "1m before finish" snapshots.
	if (active[key]) return;
	const predictedRemMs = Math.max(0, params.eta.etaAt - params.now);
	if (predictedRemMs < MIN_SCORED_PREDICTION_MS) return;

	active[key] = {
		kind: params.kind,
		prNumber: params.prNumber,
		predictedAt: params.now,
		predictedEtaAt: params.eta.etaAt,
		predictedRemMs,
		...(params.eta.bottleneck ? { bottleneck: params.eta.bottleneck } : {}),
		...(params.eta.queuePosition ? { position: params.eta.queuePosition } : {}),
	};
}

/**
 * Score a tracked prediction once its CI or Merge Queue cycle completes, updating
 * rolling MAE, signed bias, bounded `scaleFactor`, and recent bad-miss log.
 */
export function settleEtaPrediction(
	stats: CiTimingStats,
	key: string,
	completedAtMs: number
): EtaFeedbackSample | undefined {
	const active = stats.activePredictions;
	if (!active || !active[key]) return undefined;
	const pred: ActiveEtaPrediction = active[key]!;
	delete active[key];

	const actualMs = Math.max(0, completedAtMs - pred.predictedAt);
	if (actualMs < 30_000 || actualMs > MAX_MQ_MS) return undefined;

	const errorMs = pred.predictedRemMs - actualMs;
	const absErrMs = Math.abs(errorMs);
	const relErr = absErrMs / Math.max(actualMs, 60_000);
	const bad = absErrMs > BAD_MISS_MIN_ABS_MS && relErr > BAD_MISS_REL_THRESHOLD;

	const sample: EtaFeedbackSample = {
		kind: pred.kind,
		prNumber: pred.prNumber,
		predictedMs: Math.round(pred.predictedRemMs),
		actualMs: Math.round(actualMs),
		errorMs: Math.round(errorMs),
		at: completedAtMs,
		...(pred.bottleneck ? { bottleneck: pred.bottleneck } : {}),
		...(pred.position ? { position: pred.position } : {}),
		bad,
	};

	const cal = (stats.calibration ??= { recent: [] });
	const prev: EtaCalibrationBucket | undefined = cal[pred.kind];
	const ratio = clamp(actualMs / Math.max(pred.predictedRemMs, 60_000), 0.5, 2.0);
	if (!prev || prev.samples <= 0) {
		cal[pred.kind] = {
			samples: 1,
			maeMs: Math.round(absErrMs),
			biasMs: Math.round(errorMs),
			scaleFactor: Number(ratio.toFixed(3)),
			badCount: bad ? 1 : 0,
		};
	} else {
		const n = prev.samples + 1;
		const maeMs = prev.samples < 4 ? (prev.maeMs * prev.samples + absErrMs) / n : prev.maeMs * 0.75 + absErrMs * 0.25;
		const biasMs =
			prev.samples < 4 ? (prev.biasMs * prev.samples + errorMs) / n : prev.biasMs * 0.75 + errorMs * 0.25;
		const scaleFactor =
			prev.samples < 4
				? (prev.scaleFactor * prev.samples + ratio) / n
				: prev.scaleFactor * 0.75 + ratio * 0.25;
		cal[pred.kind] = {
			samples: n,
			maeMs: Math.round(maeMs),
			biasMs: Math.round(biasMs),
			scaleFactor: Number(clamp(scaleFactor, CALIBRATION_MIN_SCALE, CALIBRATION_MAX_SCALE).toFixed(3)),
			badCount: prev.badCount + (bad ? 1 : 0),
		};
	}

	cal.recent.push(sample);
	if (cal.recent.length > MAX_RECENT_FEEDBACK) {
		cal.recent.splice(0, cal.recent.length - MAX_RECENT_FEEDBACK);
	}
	return sample;
}

/** Remove an abandoned prediction (e.g. PR force-pushed or ejected from merge queue). */
export function dropEtaPrediction(stats: CiTimingStats, key: string): void {
	if (stats.activePredictions) delete stats.activePredictions[key];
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

	const wfPrefix = `${makeWorkflowKey(workflowName)}::`;
	if (wfPrefix !== "::") {
		const siblingDurations: number[] = [];
		for (const [k, v] of Object.entries(stats.jobs)) {
			if (k.startsWith(wfPrefix)) siblingDurations.push(v.emaMs);
		}
		if (siblingDurations.length >= 2) {
			const med = median(siblingDurations)!;
			return { expectedMs: med, highMs: Math.round(med * 1.35), observed: false };
		}
	}

	return {
		expectedMs: DEFAULT_FALLBACK_JOB_MS,
		highMs: Math.round(DEFAULT_FALLBACK_JOB_MS * 1.5),
		observed: false,
	};
}

function lookupWorkflowDuration(stats: CiTimingStats, workflowName: string, scope: TimingScope): DurationStat | undefined {
	if (scope === "mq") {
		return stats.workflows[`mq::${workflowName}`] ?? stats.workflows[workflowName];
	}
	return stats.workflows[workflowName];
}

function recentDurations(stat?: DurationStat): string {
	const samples = stat?.recentMs;
	if (!samples || samples.length < 3) return "";
	const minutes = (ms: number) => ms < 60_000 ? "<1m" : `${Math.round(ms / 60_000)}m`;
	const low = minutes(Math.min(...samples));
	const high = minutes(Math.max(...samples));
	return low === high ? "" : ` (last ${samples.length} durations: ${low}–${high})`;
}

function estimateOverrunTailMs(expectedMs: number, highMs: number, elapsedMs: number): number {
	const baseTail = Math.max(60_000, Math.min(Math.max(highMs - expectedMs, expectedMs * 0.2), expectedMs * 0.35));
	const overrunMs = Math.max(0, elapsedMs - expectedMs);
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
	options: TimingOptions & { now: number; applyCalibration?: boolean }
): EtaEstimate | undefined {
	const { now } = options;
	const scope: TimingScope = options.scope ?? "pr";
	const classified = classifyChecks([...rawChecks], options);
	if (classified.pendingCount === 0) return undefined;

	const relevant = classified.deduped;
	const pending = relevant.filter(isCheckPending);
	if (pending.length === 0) return undefined;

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
		if (!wfKey || SKIP_CONCLUSIONS.has(c.conclusion ?? "")) continue;
		const jobKey = makeJobKey(c.workflowName, c.name);
		const list = liveQueueSamplesByWf.get(wfKey) ?? [];
		if (isCheckQueued(c)) {
			const qAt = stats.queuedSince[`${sha}::${jobKey}`] ?? (earliestCompletedByWf.has(wfKey) ? undefined : parseIsoMs(c.runCreatedAt));
			if (qAt !== undefined && now > qAt) {
				list.push(Math.min(MAX_QUEUE_WAIT_MS, now - qAt));
			}
		} else if (c.status === "IN_PROGRESS" || c.status === "COMPLETED") {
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

	const effectiveQueueWaitForWf = (wfKey: string): number => {
		const hist = stats.queueWaits[wfKey] ?? stats.queueWaits["*"];
		const liveMed = median(liveQueueSamplesByWf.get(wfKey) ?? []);
		if (liveMed !== undefined && hist) {
			return Math.max(Math.round(hist.emaMs * 0.5 + liveMed * 0.5), liveMed);
		}
		return liveMed ?? hist?.emaMs ?? DEFAULT_FALLBACK_QUEUE_WAIT_MS;
	};

	let maxRemainingMs = 0;
	let bottleneck: string | undefined;
	let waitingForRunner = false;
	let observed = false;
	let unknownSuite = false;
	let bottleneckStat: DurationStat | undefined;
	const pendingWorkflows = new Set<string>();

	for (const c of pending) {
		const wfKey = makeWorkflowKey(c.workflowName);
		if (wfKey) pendingWorkflows.add(wfKey);
		// Suite-only snapshots have no job duration. A short, unrelated job cannot
		// establish an end-to-end ETA while an unseen workflow is still starting.
		if (c.name === "(workflow queued)") {
			if (lookupWorkflowDuration(stats, wfKey, scope) && runCreatedByWf.has(wfKey)) continue;
			unknownSuite = true;
		}
		const jobKey = makeJobKey(c.workflowName, c.name);
		const dur = lookupJobDuration(stats, c.workflowName, c.name);

		let remainingMs: number;
		let isQueued = false;

		if (isCheckQueued(c)) {
			isQueued = true;
			const qEst = effectiveQueueWaitForWf(wfKey);
			const qStart = stats.queuedSince[`${sha}::${jobKey}`] ?? (earliestCompletedByWf.has(wfKey) ? now : parseIsoMs(c.runCreatedAt) ?? now);
			const waitedMs = Math.max(0, now - qStart);
			const remQueueMs =
				waitedMs < qEst
					? qEst - waitedMs
					: Math.min(Math.max(30_000, Math.round(qEst * 0.35)), 3 * 60_000);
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
			observed = dur.observed;
			bottleneckStat = stats.jobs[jobKey];
		}
	}

	// Early-DAG workflow floor using scope-aware workflow duration (`mq::ci` vs `ci`)
	for (const wfKey of pendingWorkflows) {
		const wfStat = lookupWorkflowDuration(stats, wfKey, scope);
		const runCreatedMs = runCreatedByWf.get(wfKey);
		if (!wfStat || runCreatedMs === undefined) continue;

		const elapsedWfMs = Math.max(0, now - runCreatedMs);
		const jobCount = nonSkippedCountByWf.get(wfKey) ?? 0;
		const wfPending = pending.filter((p) => makeWorkflowKey(p.workflowName) === wfKey);
		const isEarlyStage = jobCount <= 3 || wfPending.length * 2 >= jobCount || elapsedWfMs < wfStat.emaMs * 0.45;
		if (!isEarlyStage) continue;

		const histQueueMs = (stats.queueWaits[wfKey] ?? stats.queueWaits["*"])?.emaMs ?? 0;
		const liveQueueMs = median(liveQueueSamplesByWf.get(wfKey) ?? []) ?? 0;
		const extraQueueLagMs = Math.max(0, liveQueueMs - histQueueMs);

		const wfRemainingMs = elapsedWfMs < wfStat.emaMs + extraQueueLagMs
			? wfStat.emaMs + extraQueueLagMs - elapsedWfMs
			: wfPending.every(c => c.name === "(workflow queued)") ? estimateOverrunTailMs(wfStat.emaMs, wfStat.highMs, elapsedWfMs) : 0;
		if (wfRemainingMs > maxRemainingMs) {
			maxRemainingMs = wfRemainingMs;
			bottleneck = scope === "mq" ? `${wfKey} merge_group` : `${wfKey} workflow`;
			observed = true;
			bottleneckStat = wfStat;
			waitingForRunner = wfPending.length > 0 && wfPending.every(isCheckQueued);
		}
	}

	if (bottleneck && scope === "pr" && !unknownSuite) bottleneck += recentDurations(bottleneckStat);
	const scale = options.applyCalibration !== false && scope === "pr" ? calibrationScale(stats, "ci") : 1;
	return {
		etaAt: now + Math.max(15_000, Math.round(maxRemainingMs * scale)),
		confidence: observed && !unknownSuite ? "observed" : "fallback",
		...(waitingForRunner ? { waitingForRunner: true } : {}),
		...(bottleneck ? { bottleneck } : {}),
	};
}

function lookupTypicalMqBuildMs(stats: CiTimingStats): number | undefined {
	// 1. Prefer observed `mq::` workflow wall-clock max across recorded MQ workflows
	let maxMqWf = 0;
	for (const [k, v] of Object.entries(stats.workflows)) {
		if (k.startsWith("mq::") && v.emaMs > maxMqWf) maxMqWf = v.emaMs;
	}
	if (maxMqWf > 0) return maxMqWf;

	// Queue residence per position is throughput, not a speculative build duration.
	let maxPrWf = 0;
	for (const [k, v] of Object.entries(stats.workflows)) {
		if (!k.startsWith("mq::") && v.emaMs > maxPrWf) maxPrWf = v.emaMs;
	}
	return maxPrWf > 0 ? maxPrWf : undefined;
}

/** A failing entry matters even on a cold queue with no ETA yet. */
export function firstFailingPeer(entry: MergeQueueEntrySnapshot | undefined, options: ClassifyChecksOptions): number | undefined {
	if (!entry?.peers) return;
	let first: number | undefined;
	for (const peer of entry.peers) {
		if (peer.position < 1 || peer.position >= (first ?? entry.position)) continue;
		if (peer.state?.toUpperCase() === "UNMERGEABLE" || classifyChecks(peer.checks, options).failures.length) first = peer.position;
	}
	return first;
}

/**
 * Estimate remaining time until merge for a PR currently in GitHub's Merge Queue
 * using a real speculative-group model (NO blind trust of GitHub's linear `+4.6m/slot` estimate!):
 *
 * - If our entry is `AWAITING_CHECKS` / `MERGEABLE` alongside peers `#1..#pos-1`:
 *   models parallel speculative builds (`max` over entries `1..pos` + finalize buffer),
 *   and flags `aheadFailingPosition` if an earlier entry already failed (queue reset likely).
 * - If our entry is `QUEUED` (0 checks yet, behind `K` active parallel speculative slots):
 *   models batch-slot wait (`finish(pos - K)`) + full `merge_group` CI run duration!
 * - Uses GitHub's `estimatedTimeToMerge` ONLY as a cold-start fallback when zero check/history signals exist.
 */
export function estimateMergeQueueEta(
	stats: CiTimingStats,
	repo: string,
	baseBranch: string,
	entry: MergeQueueEntrySnapshot | undefined,
	options: {
		now: number;
		enqueuedAtFallback?: string;
		initialPosition?: number;
		isStacked?: boolean;
		ignoreChecks?: readonly IgnoreCheckRule[];
	}
): EtaEstimate | undefined {
	const { now, ignoreChecks } = options;
	const position = entry?.position && entry.position >= 1 ? entry.position : 1;
	const state = (entry?.state ?? "").toUpperCase();

	if (state === "MERGEABLE" && position <= 1) {
		return {
			etaAt: now + MERGE_FINALIZE_BUFFER_MS,
			confidence: "observed",
			queuePosition: position,
			bottleneck: "merging",
		};
	}

	// Build normalized peer list covering positions 1..position (including our own entry)
	const peersByPos = new Map<number, MergeQueuePeerSnapshot>();
	for (const p of entry?.peers ?? []) {
		if (p.position >= 1 && p.position <= position) {
			peersByPos.set(p.position, p);
		}
	}
	if (entry) {
		peersByPos.set(position, {
			position,
			state: entry.state,
			headCommitOid: entry.headCommitOid,
			checks: entry.checks,
		});
	}

	// Detect live speculative concurrency K across all reported peers (including peers past `position` if any)
	const allReportedPeers = entry?.peers && entry.peers.length > 0 ? entry.peers : [...peersByPos.values()];
	const activeSpeculativeCount = allReportedPeers.filter((p) =>
		ACTIVE_MQ_STATES.has((p.state ?? "").toUpperCase())
	).length;
	const concurrency = Math.max(1, activeSpeculativeCount);

	const aheadFailingPosition = firstFailingPeer(entry, { baseRefName: baseBranch, ignoreChecks, isStacked: options.isStacked });

	// Estimate each entry's own speculative checks remaining time
	const ownEtaByPos = new Map<number, EtaEstimate>();
	for (const [p, peer] of peersByPos.entries()) {
		if (peer.checks.length === 0) continue;
		const eta = estimateCiEta(stats, peer.headCommitOid ?? `mq-${repo}-${p}`, peer.checks, {
			now,
			baseRefName: baseBranch,
			isStacked: options.isStacked,
			ignoreChecks,
			scope: "mq",
			applyCalibration: false,
		});
		if (eta) ownEtaByPos.set(p, eta);
	}

	const mqBuildMs = lookupTypicalMqBuildMs(stats);

	// Self alone with no checks tells us nothing about concurrency or remaining build time.
	if (ownEtaByPos.size > 0 || peersByPos.size > 1) {
		const finishByPos = new Map<number, number>();
		let bottleneck: string | undefined;
		let waitingForRunner = false;
		let observed = true;

		for (let p = 1; p <= position; p++) {
			const peer = peersByPos.get(p);
			const pState = (peer?.state ?? "").toUpperCase();
			const prevFinish = p > 1 ? (finishByPos.get(p - 1) ?? 0) : 0;
			const ownEta = ownEtaByPos.get(p);

			let readyAt = 0;
			if (pState !== "MERGEABLE") {
				if (ownEta) {
					readyAt = ownEta.etaAt - now;
				} else {
					// Don't substitute a 30s finalize buffer for an unknown build.
					if (mqBuildMs === undefined) break;
					const slotWait = ACTIVE_MQ_STATES.has(pState) ? 0 : (finishByPos.get(p - concurrency) ?? 0);
					readyAt = slotWait + mqBuildMs;
				}
			}
			if (readyAt > prevFinish) {
				observed = ownEta?.confidence !== "fallback";
				waitingForRunner = Boolean(ownEta?.waitingForRunner);
				const label = ownEta?.bottleneck ?? `queued (slot #${p}, ${concurrency} parallel)`;
				bottleneck = p === position ? label : `#${p} ${label}`;
			}
			finishByPos.set(p, Math.max(prevFinish, readyAt) + MERGE_FINALIZE_BUFFER_MS);
		}

		const rawMs = finishByPos.get(position);
		if (rawMs !== undefined) {
			const scale = calibrationScale(stats, "mq");
			return {
				etaAt: now + Math.max(MERGE_FINALIZE_BUFFER_MS, Math.round(rawMs * scale)),
				confidence: observed ? "observed" : "fallback",
				...(waitingForRunner ? { waitingForRunner: true } : {}),
				...(bottleneck ? { bottleneck } : {}),
				...(aheadFailingPosition !== undefined ? { aheadFailingPosition } : {}),
				queuePosition: position,
			};
		}
	}

	// Case 2: No active checks/peers yet — prefer our own historical MQ stats over GitHub's coarse estimate
	const mqKey = makeMergeQueueKey(repo, baseBranch);
	const perPosStat = stats.mergeQueuePerPosition[mqKey];
	const totalStat = stats.mergeQueues[mqKey];
	const enqueuedMs = parseIsoMs(entry?.enqueuedAt ?? options.enqueuedAtFallback);
	const elapsedMqMs = enqueuedMs !== undefined ? Math.max(0, now - enqueuedMs) : 0;

	let histRemMs: number | undefined;
	if (perPosStat) {
		const initialPosition = Math.max(position, options.initialPosition ?? position);
		const expected = perPosStat.emaMs * initialPosition;
		histRemMs =
			elapsedMqMs < expected
				? expected - elapsedMqMs
				: estimateOverrunTailMs(expected, perPosStat.highMs * initialPosition, elapsedMqMs);
	} else if (totalStat) {
		histRemMs =
			elapsedMqMs < totalStat.emaMs
				? totalStat.emaMs - elapsedMqMs
				: estimateOverrunTailMs(totalStat.emaMs, totalStat.highMs, elapsedMqMs);
	}

	if (histRemMs !== undefined) {
		const scale = calibrationScale(stats, "mq");
		return {
			etaAt: now + Math.max(MERGE_FINALIZE_BUFFER_MS, Math.round(histRemMs * scale)),
			confidence: "observed",
			...(aheadFailingPosition !== undefined ? { aheadFailingPosition } : {}),
			queuePosition: position,
		};
	}

	// Case 3: Absolute cold-start fallback ONLY — GitHub's coarse estimate
	const ghRemMs =
		typeof entry?.estimatedTimeToMergeSec === "number" && entry.estimatedTimeToMergeSec > 0
			? entry.estimatedTimeToMergeSec * 1_000
			: undefined;
	if (ghRemMs !== undefined) {
		return {
			etaAt: now + Math.max(MERGE_FINALIZE_BUFFER_MS, Math.round(ghRemMs)),
			confidence: "fallback",
			...(aheadFailingPosition !== undefined ? { aheadFailingPosition } : {}),
			queuePosition: position,
		};
	}

	return undefined;
}

/** Format an `etaAt` timestamp into a compact human countdown (`<1m`, `~4m`, `~1h12m`). */
export function formatEtaCountdown(etaAt: number, now = Date.now()): string {
	if (etaAt <= now) return "overdue";
	const remMs = etaAt - now;
	if (remMs < 45_000) return "<1m";
	const totalMin = Math.round(remMs / 60_000);
	if (totalMin < 60) return `~${totalMin}m`;
	const hours = Math.floor(totalMin / 60);
	const mins = totalMin % 60;
	return mins > 0 ? `~${hours}h${mins}m` : `~${hours}h`;
}

export function formatEta(eta: EtaEstimate, now = Date.now()): string {
	if (eta.waitingForRunner) return "queued";
	return eta.confidence === "fallback" ? "pending" : formatEtaCountdown(eta.etaAt, now);
}

function formatMinSigned(ms: number): string {
	const sign = ms >= 0 ? "+" : "-";
	const min = Math.abs(ms) / 60_000;
	return `${sign}${min.toFixed(1)}m`;
}

/**
 * Format a compact calibration feedback summary for `shepherd status`,
 * explicitly surfacing recent bad misses so poor estimates are never silent.
 */
export function formatEtaCalibrationSummary(stats: CiTimingStats | undefined): string[] {
	const cal = stats?.calibration;
	if (!cal) return [];
	const parts: string[] = [];
	if (cal.ci && cal.ci.samples > 0) {
		parts.push(
			`CI ±${(cal.ci.maeMs / 60_000).toFixed(1)}m MAE (bias ${formatMinSigned(cal.ci.biasMs)}, ×${cal.ci.scaleFactor.toFixed(2)}, ${cal.ci.samples} runs${cal.ci.badCount > 0 ? `, ${cal.ci.badCount} bad` : ""})`
		);
	}
	if (cal.mq && cal.mq.samples > 0) {
		parts.push(
			`MQ ±${(cal.mq.maeMs / 60_000).toFixed(1)}m MAE (bias ${formatMinSigned(cal.mq.biasMs)}, ×${cal.mq.scaleFactor.toFixed(2)}, ${cal.mq.samples} runs${cal.mq.badCount > 0 ? `, ${cal.mq.badCount} bad` : ""})`
		);
	}
	if (parts.length === 0) return [];

	const lines = [`ETA calibration: ${parts.join(" · ")}`];
	const badRecent = cal.recent.filter((r) => r.bad).slice(-3);
	for (const m of badRecent) {
		const posTag = m.position ? ` #${m.position}` : "";
		const bnTag = m.bottleneck ? ` (${m.bottleneck})` : "";
		lines.push(
			`  ⚠ miss: PR #${m.prNumber} [${m.kind}${posTag}] predicted ~${Math.round(m.predictedMs / 60_000)}m, actual ~${Math.round(m.actualMs / 60_000)}m${bnTag}`
		);
	}
	return lines;
}
