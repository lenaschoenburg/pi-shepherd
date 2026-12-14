import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	createEmptyCiTimingStats,
	estimateCiEta,
	estimateMergeQueueEta,
	formatEtaCountdown,
	makeJobFamilyKey,
	makeJobKey,
	normalizeJobBaseName,
	recordCheckObservations,
	recordMergeQueueCompletion,
} from "../src/ci-eta.ts";
import { applyPollSnapshots } from "../src/diff.ts";
import { createEmptyStore } from "../src/store.ts";
import type { CheckItemSnapshot, PrSnapshot } from "../src/types.ts";

function iso(baseMs: number, offsetSec: number): string {
	return new Date(baseMs + offsetSec * 1_000).toISOString();
}

describe("ci-eta — empirical CI & merge queue ETA estimator", () => {
	const T0 = Date.parse("2026-12-14T21:00:00Z");

	it("learns job averages, matrix-family fallbacks, and ignores SKIPPED/CANCELLED jobs without double-counting", () => {
		const stats = createEmptyCiTimingStats();
		const run1: CheckItemSnapshot[] = [
			{
				kind: "check_run",
				name: "Optimize / Integration / Elasticsearch ITs (1)",
				workflowName: "CI",
				status: "COMPLETED",
				conclusion: "SUCCESS",
				runCreatedAt: iso(T0, 0),
				startedAt: iso(T0, 60),
				completedAt: iso(T0, 660), // 10m runtime, 1m entry-wave runner wait
			},
			{
				kind: "check_run",
				name: "Lint / Actionlint",
				workflowName: "CI",
				status: "COMPLETED",
				conclusion: "SKIPPED",
				runCreatedAt: iso(T0, 0),
				startedAt: iso(T0, 60),
				completedAt: iso(T0, 61), // must be ignored!
			},
		];

		recordCheckObservations(stats, "sha-1", run1, T0 + 700_000);
		// Re-polling the exact same snapshot must NOT double-count
		recordCheckObservations(stats, "sha-1", run1, T0 + 740_000);

		const exactKey = makeJobKey("CI", "Optimize / Integration / Elasticsearch ITs (1)");
		const famKey = makeJobFamilyKey("CI", "Optimize / Integration / Elasticsearch ITs (1)");
		assert.equal(stats.jobs[exactKey]?.samples, 1);
		assert.equal(stats.jobs[exactKey]?.emaMs, 600_000);
		assert.equal(stats.jobFamilies[famKey]?.emaMs, 600_000);
		assert.equal(stats.jobs[makeJobKey("CI", "Lint / Actionlint")], undefined);
		assert.equal(normalizeJobBaseName("RDBMS ITs (postgres, 16)"), "RDBMS ITs");

		// Unseen shard (2) currently IN_PROGRESS for 4m should estimate ~6m remaining via matrix family!
		const now = T0 + 1_200_000;
		const eta = estimateCiEta(
			stats,
			"sha-2",
			[
				{
					kind: "check_run",
					name: "Optimize / Integration / Elasticsearch ITs (2)",
					workflowName: "CI",
					status: "IN_PROGRESS",
					conclusion: null,
					runCreatedAt: iso(now, -300),
					startedAt: iso(now, -240), // 4m elapsed of 10m avg -> 6m left
				},
			],
			{ now }
		);
		assert.ok(eta);
		assert.equal(eta.confidence, "observed");
		assert.equal(eta.waitingForRunner, undefined);
		assert.equal(Math.round((eta.etaAt - now) / 60_000), 6);
	});

	it("accounts for runner queue wait (both historical and live QUEUED -> IN_PROGRESS transitions)", () => {
		const stats = createEmptyCiTimingStats();

		// Historical completed run: entry-wave job waited 5m for a runner and ran 8m
		recordCheckObservations(
			stats,
			"sha-hist",
			[
				{
					kind: "check_run",
					name: "Java Checks",
					workflowName: "CI",
					status: "COMPLETED",
					conclusion: "SUCCESS",
					runCreatedAt: iso(T0, 0),
					startedAt: iso(T0, 300), // 5m runner wait
					completedAt: iso(T0, 780), // 8m run
				},
			],
			T0 + 800_000
		);

		assert.equal(stats.queueWaits["ci"]?.emaMs, 300_000);

		// New run: Java Checks is currently QUEUED (just entered queue 1m ago)
		const qStart = T0 + 2_000_000;
		const queuedCheck: CheckItemSnapshot = {
			kind: "check_run",
			name: "Java Checks",
			workflowName: "CI",
			status: "QUEUED",
			conclusion: null,
			runCreatedAt: iso(qStart, 0),
		};
		recordCheckObservations(stats, "sha-new", [queuedCheck], qStart);

		const poll1 = qStart + 60_000; // 1m waited -> 4m queue left + 8m run = 12m!
		const eta = estimateCiEta(stats, "sha-new", [queuedCheck], { now: poll1 });
		assert.ok(eta);
		assert.equal(eta.waitingForRunner, true);
		assert.equal(Math.round((eta.etaAt - poll1) / 60_000), 12);

		// When job later starts running, QUEUED -> IN_PROGRESS transition updates queueWaits cleanly
		const pickedUpAt = qStart + 240_000; // 4m wait
		recordCheckObservations(
			stats,
			"sha-new",
			[
				{
					...queuedCheck,
					status: "IN_PROGRESS",
					startedAt: new Date(pickedUpAt).toISOString(),
				},
			],
			pickedUpAt + 10_000
		);
		assert.equal(stats.queueWaits["ci"]?.samples, 2);
		assert.equal(stats.queueWaits["ci"]?.emaMs, 270_000); // avg(5m, 4m) = 4.5m
	});

	it("does NOT mistake downstream DAG dependency wait for runner queue wait, and applies workflow floor in early DAG stages", () => {
		const stats = createEmptyCiTimingStats();
		// Full green CI workflow: detect-changes (0->30s, 30s run) then Integration ITs (starts at 10m, ends at 20m)
		recordCheckObservations(
			stats,
			"sha-dag-1",
			[
				{
					kind: "check_run",
					name: "detect-changes",
					workflowName: "CI",
					status: "COMPLETED",
					conclusion: "SUCCESS",
					runCreatedAt: iso(T0, 0),
					startedAt: iso(T0, 30), // 30s runner wait (entry wave)
					completedAt: iso(T0, 60), // 30s run
				},
				{
					kind: "check_run",
					name: "Integration ITs",
					workflowName: "CI",
					status: "COMPLETED",
					conclusion: "SUCCESS",
					runCreatedAt: iso(T0, 0),
					startedAt: iso(T0, 600), // started AFTER detect-changes completed -> NOT entry wave!
					completedAt: iso(T0, 1200), // 10m run; total workflow wall-clock = 20m
				},
			],
			T0 + 1_300_000
		);

		// Runner wait should be ~30s (NOT inflated to 10m by Integration ITs!)
		assert.equal(stats.queueWaits["ci"]?.emaMs, 30_000);
		assert.equal(stats.workflows["ci"]?.emaMs, 1_200_000); // 20m workflow wall-clock

		// Right after a fresh push when ONLY detect-changes (30s) has appeared so far:
		// workflow floor must predict ~19-20m instead of ~30s!
		const freshT0 = T0 + 3_000_000;
		const eta = estimateCiEta(
			stats,
			"sha-dag-2",
			[
				{
					kind: "check_run",
					name: "detect-changes",
					workflowName: "CI",
					status: "IN_PROGRESS",
					conclusion: null,
					runCreatedAt: iso(freshT0, 0),
					startedAt: iso(freshT0, 20),
				},
			],
			{ now: freshT0 + 30_000 }
		);
		assert.ok(eta);
		assert.ok(eta.etaAt - (freshT0 + 30_000) >= 18 * 60_000, "early DAG stage should use workflow floor");
	});

	it("smooths overrunning IN_PROGRESS jobs instead of collapsing to 0s", () => {
		const stats = createEmptyCiTimingStats();
		stats.jobs[makeJobKey("CI", "Slow Job")] = {
			emaMs: 10 * 60_000,
			highMs: 13 * 60_000,
			samples: 5,
			updatedAt: T0,
		};
		const now = T0 + 11 * 60_000;
		const eta = estimateCiEta(
			stats,
			"sha-over",
			[
				{
					kind: "check_run",
					name: "Slow Job",
					workflowName: "CI",
					status: "IN_PROGRESS",
					conclusion: null,
					startedAt: iso(T0, 0), // 11m elapsed on a 10m avg job
				},
			],
			{ now }
		);
		assert.ok(eta);
		const remMs = eta.etaAt - now;
		assert.ok(remMs >= 60_000 && remMs <= 4 * 60_000, `expected smooth tail (1-4m), got ${remMs}ms`);
	});

	it("estimates Merge Queue ETA across position #1 (live speculative checks), position #3 (ahead queue), and MERGEABLE", () => {
		const stats = createEmptyCiTimingStats();
		stats.jobs[makeJobKey("CI", "Java Checks")] = {
			emaMs: 8 * 60_000,
			highMs: 9 * 60_000,
			samples: 4,
			updatedAt: T0,
		};

		const now = T0 + 1_000_000;
		// 1. Position #1 with live speculative checks running (3m elapsed of 8m -> ~5.5m)
		const pos1 = estimateMergeQueueEta(
			stats,
			"org/repo",
			"main",
			{
				position: 1,
				state: "AWAITING_CHECKS",
				enqueuedAt: iso(now, -180),
				estimatedTimeToMergeSec: 900, // stale coarse GH 15m estimate
				headCommitOid: "mq-sha-1",
				checks: [
					{
						kind: "check_run",
						name: "Java Checks",
						workflowName: "CI",
						status: "IN_PROGRESS",
						conclusion: null,
						startedAt: iso(now, -180),
					},
				],
			},
			{ now }
		);
		assert.ok(pos1);
		assert.equal(pos1.queuePosition, 1);
		assert.equal(Math.round((pos1.etaAt - now) / 60_000), 6); // 5m + 30s finalize

		// 2. Position #3: speculative checks only need 5m, but GH estimates 18m ahead -> max(5.5m, 18m) = 18m!
		const pos3 = estimateMergeQueueEta(
			stats,
			"org/repo",
			"main",
			{
				position: 3,
				state: "AWAITING_CHECKS",
				enqueuedAt: iso(now, -180),
				estimatedTimeToMergeSec: 1_080, // 18m
				headCommitOid: "mq-sha-3",
				checks: [
					{
						kind: "check_run",
						name: "Java Checks",
						workflowName: "CI",
						status: "IN_PROGRESS",
						conclusion: null,
						startedAt: iso(now, -180),
					},
				],
			},
			{ now }
		);
		assert.ok(pos3);
		assert.equal(pos3.queuePosition, 3);
		assert.equal(Math.round((pos3.etaAt - now) / 60_000), 18);

		// 3. MERGEABLE at position #1 -> imminent (<1m)
		const merging = estimateMergeQueueEta(
			stats,
			"org/repo",
			"main",
			{ position: 1, state: "MERGEABLE", checks: [] },
			{ now }
		);
		assert.ok(merging);
		assert.equal(formatEtaCountdown(merging.etaAt, now), "<1m");

		// 4. Historical fallback after recording completed MQ merges (when GH gives no estimate or checks yet)
		recordMergeQueueCompletion(stats, "org/repo", "main", iso(T0, 0), 2, T0 + 20 * 60_000); // 10m per position
		const pos2Hist = estimateMergeQueueEta(
			stats,
			"org/repo",
			"main",
			{ position: 2, state: "QUEUED", enqueuedAt: iso(now, -120), checks: [] }, // 2m elapsed of 20m -> 18m
			{ now }
		);
		assert.ok(pos2Hist);
		assert.equal(Math.round((pos2Hist.etaAt - now) / 60_000), 18);
	});

	it("wires CI & Merge Queue ETA + completion learning end-to-end inside applyPollSnapshots", () => {
		const store = createEmptyStore("/tmp/proj", "org/repo");
		const key = "org/repo#10";
		store.watchedPrs[key] = {
			repo: "org/repo",
			number: 10,
			title: "feat: test eta",
			url: "https://github.com/org/repo/pull/10",
			headRefName: "feat/eta",
			baseRefName: "main",
			isDraft: false,
			checkState: "pending",
			addedAt: T0,
		};

		const baseSnap: PrSnapshot = {
			repo: "org/repo",
			number: 10,
			title: "feat: test eta",
			url: "https://github.com/org/repo/pull/10",
			state: "OPEN",
			isDraft: false,
			headRefName: "feat/eta",
			baseRefName: "main",
			headRefOid: "sha-1",
			mergeStateStatus: "CLEAN",
			isInMergeQueue: true,
			mergeQueueEntry: {
				position: 2,
				state: "AWAITING_CHECKS",
				enqueuedAt: iso(T0, 0),
				estimatedTimeToMergeSec: 720, // 12m
				headCommitOid: "mq-sha-10",
				checks: [],
			},
			reviews: [],
			reviewThreads: [],
			issueComments: [],
			checks: [],
		};

		applyPollSnapshots(store, [baseSnap], { now: T0 + 60_000 });
		assert.equal(store.watchedPrs[key]?.mergeQueuePosition, 2);
		assert.ok(store.watchedPrs[key]?.mergeQueueEta);
		assert.equal(formatEtaCountdown(store.watchedPrs[key]!.mergeQueueEta!.etaAt, T0 + 60_000), "~12m");

		// Merge completes 10m after enqueue -> recorded into store.ciStats.mergeQueues!
		applyPollSnapshots(store, [{ ...baseSnap, state: "MERGED" }], { now: T0 + 600_000 });
		assert.equal(store.watchedPrs[key], undefined);
		assert.equal(store.ciStats?.mergeQueues["org/repo::main"]?.emaMs, 600_000);
		assert.equal(store.ciStats?.mergeQueuePerPosition["org/repo::main"]?.emaMs, 300_000);
	});

	it("formats ETA countdown cleanly", () => {
		assert.equal(formatEtaCountdown(T0 + 20_000, T0), "<1m");
		assert.equal(formatEtaCountdown(T0 + 5 * 60_000, T0), "~5m");
		assert.equal(formatEtaCountdown(T0 + 72 * 60_000, T0), "~1h12m");
		assert.equal(formatEtaCountdown(T0 + 60 * 60_000, T0), "~1h");
	});
});
