import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	createEmptyCiTimingStats,
	estimateCiEta,
	estimateMergeQueueEta,
	formatEta,
	formatEtaCalibrationSummary,
	formatEtaCountdown,
	makeJobFamilyKey,
	makeJobKey,
	normalizeJobBaseName,
	recordCheckObservations,
	recordMergeQueueCompletion,
	recordSnapshotObservations,
	settleEtaPrediction,
	trackEtaPrediction,
} from "../src/ci-eta.ts";
import { priority } from "../src/decisions.ts";
import { formatStatusReport } from "../src/format.ts";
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

		// 2. Position #4 in a 4-way parallel speculative batch (just like camunda/camunda):
		//    All 4 entries started together with ~5m remaining; GitHub linearly claims 38m!
		//    Our estimator ignores GitHub's bogus 38m and models parallel completion (~7m total).
		const makePeer = (pos: number, startedSecAgo: number) => ({
			position: pos,
			prNumber: 73400 + pos,
			state: "AWAITING_CHECKS",
			headCommitOid: `mq-sha-${pos}`,
			checks: [
				{
					kind: "check_run" as const,
					name: "Java Checks",
					workflowName: "CI",
					status: "IN_PROGRESS",
					conclusion: null,
					startedAt: iso(now, -startedSecAgo),
				},
			],
		});
		const parallelPeers = [makePeer(1, 180), makePeer(2, 180), makePeer(3, 180), makePeer(4, 180)];
		const pos4 = estimateMergeQueueEta(
			stats,
			"org/repo",
			"main",
			{
				position: 4,
				state: "AWAITING_CHECKS",
				enqueuedAt: iso(now, -180),
				estimatedTimeToMergeSec: 2_280, // GH bogus 38m
				headCommitOid: "mq-sha-4",
				checks: parallelPeers[3]!.checks,
				peers: parallelPeers,
			},
			{ now }
		);
		assert.ok(pos4);
		assert.equal(pos4.queuePosition, 4);
		assert.equal(Math.round((pos4.etaAt - now) / 60_000), 7); // 5m + 4*30s finalize, NOT GH's 38m!
		assert.equal(pos4.aheadFailingPosition, undefined);

		// 2b. Position #5 is QUEUED behind 4 active speculative slots:
		//     Must wait for slot #1 (~5.5m) + full mq::ci run (~30m) = ~36m (NOT GH's "+4m after #4"!)
		recordCheckObservations(
			stats,
			"mq-hist-run",
			[
				{
					kind: "check_run",
					name: "Dist Tarball",
					workflowName: "CI",
					status: "COMPLETED",
					conclusion: "SUCCESS",
					runCreatedAt: iso(T0, 0),
					startedAt: iso(T0, 60),
					completedAt: iso(T0, 1_800), // 30m full merge_group CI
				},
			],
			T0 + 1_800_000,
			{ scope: "mq" }
		);
		const pos5 = estimateMergeQueueEta(
			stats,
			"org/repo",
			"main",
			{
				position: 5,
				state: "QUEUED",
				enqueuedAt: iso(now, -60),
				estimatedTimeToMergeSec: 2_520, // GH bogus 42m
				checks: [],
				peers: [...parallelPeers, { position: 5, prNumber: 73405, state: "QUEUED", checks: [] }],
			},
			{ now }
		);
		assert.ok(pos5);
		assert.equal(pos5.queuePosition, 5);
		assert.equal(Math.round((pos5.etaAt - now) / 60_000), 36); // ~5.5m for #1 + 30m mq::ci + 30s!

		// 2c. Failing entry ahead (#1 has a failed check) -> surfaced as aheadFailingPosition: 1
		const failingPeers = [
			{
				position: 1,
				prNumber: 73401,
				state: "AWAITING_CHECKS",
				headCommitOid: "mq-sha-1",
				checks: [
					{
						kind: "check_run" as const,
						name: "Java Checks",
						workflowName: "CI",
						status: "COMPLETED",
						conclusion: "FAILURE",
					},
				],
			},
			...parallelPeers.slice(1),
		];
		const pos4Warn = estimateMergeQueueEta(
			stats,
			"org/repo",
			"main",
			{
				position: 4,
				state: "AWAITING_CHECKS",
				headCommitOid: "mq-sha-4",
				checks: parallelPeers[3]!.checks,
				peers: failingPeers,
			},
			{ now }
		);
		assert.equal(pos4Warn?.aheadFailingPosition, 1);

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

		// 4. Separate mq:: vs pr workflow buckets (PR CI 12m must NOT overwrite mq::ci 30m)
		recordCheckObservations(
			stats,
			"pr-fast-run",
			[
				{
					kind: "check_run",
					name: "Java Checks",
					workflowName: "CI",
					status: "COMPLETED",
					conclusion: "SUCCESS",
					runCreatedAt: iso(T0, 5_000),
					startedAt: iso(T0, 5_020),
					completedAt: iso(T0, 5_720), // 12m PR CI
				},
			],
			T0 + 5_720_000,
			{ scope: "pr" }
		);
		assert.equal(stats.workflows["ci"]?.emaMs, 12 * 60_000);
		assert.equal(stats.workflows["mq::ci"]?.emaMs, 30 * 60_000);
	});

	it("tracks ETA calibration feedback, flags bad misses, and gently self-corrects bias", () => {
		const stats = createEmptyCiTimingStats();
		// Record 3 consistent underestimations: predicted 10m, actual 14m (ratio 1.4)
		for (let i = 1; i <= 3; i++) {
			const start = T0 + i * 3_600_000;
			const key = `ci:org/repo#${i}@sha${i}`;
			trackEtaPrediction(stats, key, {
				kind: "ci",
				prNumber: i,
				eta: { etaAt: start + 10 * 60_000, confidence: "observed", bottleneck: "CI / Tests" },
				now: start,
			});
			const s = settleEtaPrediction(stats, key, start + 14 * 60_000);
			assert.ok(s);
			assert.equal(s.bad, false); // 4m error < 5m bad-miss floor
		}
		assert.equal(stats.calibration?.ci?.samples, 3);
		assert.equal(stats.calibration?.ci?.scaleFactor, 1.4);

		// Next bad miss: predicted 10m, actual 25m (15m off, 60% error -> flagged bad!)
		const badStart = T0 + 10 * 3_600_000;
		trackEtaPrediction(stats, "mq:org/repo#73488@t1", {
			kind: "mq",
			prNumber: 73488,
			eta: { etaAt: badStart + 10 * 60_000, confidence: "observed", bottleneck: "ci merge_group", queuePosition: 4 },
			now: badStart,
		});
		const badSample = settleEtaPrediction(stats, "mq:org/repo#73488@t1", badStart + 25 * 60_000);
		assert.ok(badSample);
		assert.equal(badSample.bad, true);
		assert.equal(stats.calibration?.mq?.badCount, 1);

		const lines = formatEtaCalibrationSummary(stats);
		assert.ok(lines[0]?.includes("ETA calibration:"));
		assert.ok(lines[0]?.includes("CI ±4.0m MAE"));
		assert.ok(lines[0]?.includes("1 bad"));
		assert.ok(lines.some((l) => l.includes("PR #73488 [mq #4]") && l.includes("predicted ~10m, actual ~25m")));

		// Verify self-calibration scaleFactor (1.4x) is applied to subsequent PR CI estimates
		recordCheckObservations(
			stats,
			"cal-job",
			[
				{
					kind: "check_run",
					name: "Unit",
					workflowName: "CI",
					status: "COMPLETED",
					conclusion: "SUCCESS",
					startedAt: iso(T0, 0),
					completedAt: iso(T0, 600), // 10m
				},
			],
			T0 + 600_000,
			{ scope: "pr" }
		);
		const calEta = estimateCiEta(
			stats,
			"cal-live",
			[
				{
					kind: "check_run",
					name: "Unit",
					workflowName: "CI",
					status: "IN_PROGRESS",
					conclusion: null,
					startedAt: iso(T0, 1_000),
				},
			],
			{ now: T0 + 1_000_000, scope: "pr" }
		);
		assert.ok(calEta);
		assert.equal(Math.round((calEta.etaAt - (T0 + 1_000_000)) / 60_000), 14); // 10m * 1.4!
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

		applyPollSnapshots(store, [baseSnap], { now: T0 + 60_000, viewerLogin: null });
		assert.equal(store.watchedPrs[key]?.mergeQueuePosition, 2);
		assert.ok(store.watchedPrs[key]?.mergeQueueEta);
		assert.equal(formatEtaCountdown(store.watchedPrs[key]!.mergeQueueEta!.etaAt, T0 + 60_000), "~12m");

		// Merge completes 10m after enqueue -> recorded into store.ciStats.mergeQueues!
		applyPollSnapshots(store, [{ ...baseSnap, state: "MERGED" }], { now: T0 + 600_000, viewerLogin: null });
		assert.equal(store.watchedPrs[key], undefined);
		assert.equal(store.ciStats?.mergeQueues["org/repo::main"]?.emaMs, 600_000);
		assert.equal(store.ciStats?.mergeQueuePerPosition["org/repo::main"]?.emaMs, 300_000);
	});

	const queued: CheckItemSnapshot = { kind: "check_run", workflowName: "Build", name: "Tests", status: "QUEUED",
		conclusion: null, runCreatedAt: iso(T0, 0) };
	const passed: CheckItemSnapshot = { ...queued, status: "COMPLETED", conclusion: "SUCCESS",
		startedAt: iso(T0, 10), completedAt: iso(T0, 610) };
	const duration = (minutes: number) => ({ emaMs: minutes * 60_000, highMs: minutes * 60_000, samples: 5, updatedAt: T0 });

	it("labels recent full durations separately from remaining time and ages out outliers", () => {
		const stats = createEmptyCiTimingStats();
		const running = { ...queued, status: "IN_PROGRESS", startedAt: iso(T0, 0), runCreatedAt: undefined };
		const eta = () => estimateCiEta(stats, "live", [running], { now: T0 + 60_000 })!;
		for (let i = 0; i < 9; i++) {
			const minutes = i === 0 ? 26 : 2;
			const check = { ...passed, startedAt: iso(T0, 0), completedAt: iso(T0, minutes * 60) };
			recordCheckObservations(stats, String(i), [check], T0);
			recordCheckObservations(stats, String(i), [check], T0);
			if (i === 1) assert.equal(eta().bottleneck, "Build / Tests");
			if (i === 2) {
				assert.equal(eta().bottleneck, "Build / Tests (last 3 durations: 2m–26m)");
				assert.equal(formatEta(eta(), T0 + 60_000), "~9m");
				const suite = { ...queued, name: "(workflow queued)" };
				assert.equal(estimateCiEta(stats, "live", [suite], { now: T0 })!.bottleneck, "build workflow (last 3 durations: 2m–26m)");
			}
		}
		assert.equal(eta().bottleneck, "Build / Tests");
	});

	it("applies stacked prefix ignores to timing, PR and speculative peer learning alike", () => {
		const stats = createEmptyCiTimingStats();
		const ignored = { ...queued, name: "Optional / scan" };
		const checks = [passed, ignored, { ...passed, name: "Optional / report", completedAt: iso(T0, 3600) }];
		const ignoreChecks = [{ namePrefix: "optional /", whenStacked: true }];
		recordSnapshotObservations(stats, { headRefOid: "head", baseRefName: "parent", checks,
			mergeQueueEntry: { headCommitOid: "mq", position: 2, state: "AWAITING_CHECKS", checks,
				peers: [{ headCommitOid: "peer", position: 1, state: "AWAITING_CHECKS", checks }] } }, T0 + 3600_000, ignoreChecks);
		assert.deepEqual(stats.queuedSince, {});
		assert.deepEqual(Object.keys(stats.jobs), ["build::tests"]);
		assert.equal(stats.queueWaits["*"]?.samples, 3);
		assert.equal(stats.workflows.build?.emaMs, 610_000);
		assert.equal(stats.workflows["mq::build"]?.samples, 2);
		assert.equal(estimateCiEta(stats, "head", checks, { now: T0, baseRefName: "parent", ignoreChecks }), undefined);
		assert.ok(estimateCiEta(stats, "head", checks, { now: T0, baseRefName: "parent", isStacked: false, ignoreChecks }));
	});

	it("drops disappeared, cancelled and re-queued markers without learning approval or external waits", () => {
		const stats = createEmptyCiTimingStats();
		stats.queuedSince["legacy::::service"] = T0;
		const others = [{ ...queued, workflowName: undefined }, { ...queued, name: "approval", status: "WAITING" },
			{ ...queued, name: "(workflow queued)" }];
		recordCheckObservations(stats, "one", [queued, ...others], T0);
		assert.deepEqual(stats.queuedSince, { "one::build::tests": T0 });
		assert.equal(estimateCiEta(stats, "one", others, { now: T0 })?.waitingForRunner, undefined);
		recordCheckObservations(stats, "one", [{ ...queued, runCreatedAt: iso(T0, 30) }], T0 + 40_000);
		assert.equal(stats.queuedSince["one::build::tests"], T0 + 40_000);
		recordCheckObservations(stats, "one", [{ ...passed, conclusion: "CANCELLED", startedAt: iso(T0, 50) }], T0 + 80_000);
		assert.deepEqual(stats.queueWaits, {});
		assert.deepEqual(stats.queuedSince, {});
		recordCheckObservations(stats, "two", [queued], T0);
		recordCheckObservations(stats, "two", [], T0 + 10_000);
		assert.deepEqual(stats.queuedSince, {});
	});

	it("does not learn a short green workflow from fail-fast or cancelled test shards", () => {
		for (const conclusion of ["FAILURE", "CANCELLED"]) {
			const stats = createEmptyCiTimingStats();
			recordCheckObservations(stats, "failed", [passed, { ...passed, name: "shard", conclusion }], T0 + 650_000);
			assert.deepEqual(stats.workflows, {});
		}
	});

	it("repeated wide-stack polls do not evict each other's observations", () => {
		const stats = createEmptyCiTimingStats();
		const checks = Array.from({ length: 90 }, (_, i) => ({ ...passed, name: `test (${i})` }));
		for (let poll = 0; poll < 3; poll++) {
			for (let i = 0; i < 10; i++) recordCheckObservations(stats, `sha-${i}`, checks, T0 + 700_000 + poll);
		}
		assert.equal(stats.jobs["build::test (0)"]?.samples, 10);
		assert.equal(stats.jobFamilies["build::test"]?.samples, 900);
		assert.equal(stats.queueWaits["*"]?.samples, 900);
		assert.equal(stats.workflows.build?.samples, 10);
	});

	it("keeps the workflow floor when parallel setup jobs cross the 45% threshold", () => {
		const stats = createEmptyCiTimingStats();
		stats.workflows.build = duration(30);
		const setup = [1, 2, 3, 4].map(i => ({ ...queued, name: `setup (${i})`, status: "IN_PROGRESS", startedAt: iso(T0, 0) }));
		for (const minute of [13, 14]) {
			const eta = estimateCiEta(stats, "head", setup, { now: T0 + minute * 60_000 });
			assert.equal(eta?.etaAt, T0 + 30 * 60_000);
			assert.equal(eta?.confidence, "observed");
		}
	});

	it("does not let a short known job or a runner wait turn an unknown suite into a confident prediction", () => {
		const stats = createEmptyCiTimingStats();
		stats.jobs["build::tests"] = duration(1);
		const placeholder = { ...queued, workflowName: "Review", name: "(workflow queued)" };
		const eta = estimateCiEta(stats, "head", [queued, placeholder], { now: T0 })!;
		assert.equal(eta.confidence, "fallback");
		assert.equal(formatEta(eta, T0), "pending");
		trackEtaPrediction(stats, "ci:org/repo#1@head", { kind: "ci", prNumber: 1, now: T0, eta });
		assert.deepEqual(stats.activePredictions, {});
		assert.equal(formatEta({ ...eta, waitingForRunner: true }, T0), "queued");
		assert.equal(formatEta({ ...eta, confidence: "observed" }, eta.etaAt), "overdue");
		stats.jobs["build::tests"] = duration(5);
		assert.equal(estimateCiEta(stats, "head", [queued, placeholder], { now: T0 })?.confidence, "fallback");
		stats.workflows.review = duration(30);
		const learned = estimateCiEta(stats, "head", [queued, placeholder], { now: T0 })!;
		assert.equal(formatEta(learned, T0), "~30m");
		assert.equal(learned.waitingForRunner, undefined);
		assert.ok(estimateCiEta(stats, "head", [placeholder], { now: learned.etaAt })!.etaAt >= learned.etaAt + 60_000);
	});

	it("counts separate queue entries enqueued in the same second exactly once each", () => {
		const stats = createEmptyCiTimingStats();
		for (const number of [1, 2, 1]) recordMergeQueueCompletion(stats, "org/repo", "main", iso(T0, 0), number, T0 + 600_000, number);
		assert.equal(stats.mergeQueues["org/repo::main"]?.samples, 2);
		assert.equal(stats.mergeQueuePerPosition["org/repo::main"]?.emaMs, 450_000);
	});

	it("uses elapsed residence and initial position without peer signals, not per-position throughput as build time", () => {
		const stats = createEmptyCiTimingStats();
		recordMergeQueueCompletion(stats, "org/repo", "release", iso(T0, 0), 12, T0 + 144 * 60_000);
		stats.workflows["mq::build"] = duration(26);
		const now = T0 + 80 * 60_000;
		const eta = estimateMergeQueueEta(stats, "org/repo", "release", {
			position: 5, enqueuedAt: iso(T0, 0), checks: [], state: "QUEUED",
		}, { now, initialPosition: 12 });
		assert.equal(eta?.etaAt, T0 + 144 * 60_000);
		assert.equal(eta?.queuePosition, 5);
	});

	it("attributes speculative wait to the critical peer, not a shorter queued job", () => {
		const stats = createEmptyCiTimingStats();
		stats.jobs["build::tests"] = duration(2);
		stats.jobs["build::slow"] = duration(10);
		const eta = estimateMergeQueueEta(stats, "org/repo", "main", {
			position: 2, state: "AWAITING_CHECKS", checks: [queued], peers: [{ position: 1, state: "AWAITING_CHECKS",
				checks: [{ ...queued, name: "Slow", status: "IN_PROGRESS", startedAt: iso(T0, 0) }] }],
		}, { now: T0 });
		assert.equal(eta?.bottleneck, "#1 Build / Slow");
		assert.equal(eta?.waitingForRunner, undefined);
	});

	it("drops obsolete heads, scores by completion time and uses the pre-merge queue base on a late poll", () => {
		const store = createEmptyStore("/tmp/proj", "org/repo");
		const stats = store.ciStats = createEmptyCiTimingStats();
		stats.jobs["build::tests"] = duration(10);
		const key = "org/repo#1";
		const snap: PrSnapshot = { repo: "org/repo", number: 1, title: "test", url: "", headRefName: "feature", headRefOid: "one",
			baseRefName: "release", state: "OPEN", isDraft: false, reviews: [], reviewThreads: [], issueComments: [],
			mergeStateStatus: "CLEAN", checks: [queued] };
		store.watchedPrs[key] = { ...snap, addedAt: T0, checkState: "pending" };
		const poll = (seconds: number) => applyPollSnapshots(store, [snap], { now: T0 + seconds * 1000, viewerLogin: null });
		poll(0);
		assert.equal(priority(undefined, store.watchedPrs[key]).label, "CI queued");
		assert.match(formatStatusReport(store, [], false, new Set()), /CI queued · Build/);
		snap.headRefOid = "two";
		poll(5);
		assert.deepEqual(Object.keys(stats.activePredictions!), [`ci:${key}@two`]);
		assert.deepEqual(Object.keys(stats.queuedSince), ["two::build::tests"]);
		snap.checks = [passed];
		snap.isInMergeQueue = true;
		snap.mergeQueueEntry = { position: 4, state: "AWAITING_CHECKS", enqueuedAt: iso(T0, 1200), headCommitOid: "spec", checks: [queued] };
		poll(1200);
		assert.equal(stats.calibration?.recent[0]?.actualMs, 605_000);
		snap.mergeQueueEntry = { ...snap.mergeQueueEntry, position: 2, enqueuedAt: iso(T0, 1300) };
		poll(1300);
		assert.deepEqual(Object.keys(stats.activePredictions!), [`mq:${key}@${iso(T0, 1300)}`]);
		snap.state = "MERGED";
		snap.baseRefName = "old-parent";
		snap.mergedAt = iso(T0, 1900);
		poll(3000);
		assert.equal(stats.mergeQueues["org/repo::release"]?.emaMs, 600_000);
		assert.equal(stats.mergeQueuePerPosition["org/repo::release"]?.emaMs, 300_000);
		assert.equal(stats.calibration?.recent[1]?.actualMs, 600_000);
		assert.deepEqual(stats.activePredictions, {});
	});

	it("formats ETA countdown cleanly", () => {
		assert.equal(formatEtaCountdown(T0 + 20_000, T0), "<1m");
		assert.equal(formatEtaCountdown(T0 + 5 * 60_000, T0), "~5m");
		assert.equal(formatEtaCountdown(T0 + 72 * 60_000, T0), "~1h12m");
		assert.equal(formatEtaCountdown(T0 + 60 * 60_000, T0), "~1h");
	});
});
