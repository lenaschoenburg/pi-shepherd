import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createInitialWatermark } from "../src/diff.ts";
import type { ExecFn } from "../src/github.ts";
import { checkLocalSafetyForNap, evaluateIdleNap, isActiveFlowWorking } from "../src/sentinel/client.ts";
import type { GcpClient } from "../src/sentinel/gcp.ts";
import { SentinelDaemon } from "../src/sentinel/server.ts";
import { parseWakeAtMs, type GcpVmStatus, type NapRequest, type SleepMode } from "../src/sentinel/types.ts";
import type { PrSnapshot, WatchedPr } from "../src/types.ts";

class FakeGcpClient implements GcpClient {
	status: GcpVmStatus = "RUNNING";
	sleepCalls: SleepMode[] = [];
	wakeCalls = 0;
	fallbackToStop = false;

	async getStatus(): Promise<GcpVmStatus> {
		return this.status;
	}

	async sleep(preferredMode: SleepMode): Promise<{ usedMode: SleepMode; alreadyAsleep: boolean }> {
		this.sleepCalls.push(preferredMode);
		const usedMode: SleepMode = preferredMode === "suspend" && this.fallbackToStop ? "stop" : preferredMode;
		this.status = usedMode === "suspend" ? "SUSPENDED" : "TERMINATED";
		return { usedMode, alreadyAsleep: false };
	}

	async wake(): Promise<{ action: "resumed" | "started" | "already_running"; status: GcpVmStatus }> {
		this.wakeCalls++;
		const action =
			this.status === "SUSPENDED" ? "resumed" : this.status === "TERMINATED" ? "started" : "already_running";
		this.status = "RUNNING";
		return { action, status: "RUNNING" };
	}
}

function makeRawGraphqlPr(overrides: {
	number: number;
	headRefOid?: string;
	checkStatus?: string;
	checkConclusion?: string | null;
	reviews?: Array<{ id: string; state: string; body: string; login: string }>;
}) {
	return {
		number: overrides.number,
		title: `PR #${overrides.number}`,
		url: `https://github.com/camunda/camunda/pull/${overrides.number}`,
		state: "OPEN",
		isDraft: false,
		headRefName: `branch-${overrides.number}`,
		baseRefName: "main",
		headRefOid: overrides.headRefOid ?? "sha1",
		mergeStateStatus: "CLEAN",
		reviewDecision: null,
		isInMergeQueue: false,
		mergeQueueEntry: null,
		reviews: {
			nodes: (overrides.reviews ?? []).map((r) => ({
				id: r.id,
				state: r.state,
				body: r.body,
				submittedAt: "2026-12-15T18:00:00Z",
				commit: { oid: overrides.headRefOid ?? "sha1" },
				author: { __typename: "User", login: r.login },
			})),
		},
		reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
		comments: { nodes: [] },
		commits: {
			nodes: [
				{
					commit: {
						oid: overrides.headRefOid ?? "sha1",
						checkSuites: { nodes: [] },
						statusCheckRollup: {
							state: overrides.checkConclusion === "SUCCESS" ? "SUCCESS" : "PENDING",
							contexts: {
								pageInfo: { hasNextPage: false, endCursor: null },
								nodes: [
									{
										__typename: "CheckRun",
										name: "CI / build",
										status: overrides.checkStatus ?? "COMPLETED",
										conclusion: overrides.checkConclusion === undefined ? "SUCCESS" : overrides.checkConclusion,
										detailsUrl: "https://github.com/camunda/camunda/runs/1",
										startedAt: "2026-12-15T18:00:00Z",
										completedAt: overrides.checkStatus === "IN_PROGRESS" ? null : "2026-12-15T18:05:00Z",
										checkSuite: { workflowRun: { workflow: { name: "CI" } } },
									},
								],
							},
						},
					},
				},
			],
		},
	};
}

function makeWatchedPr(number: number, checkState: "success" | "pending" = "success"): WatchedPr {
	const snap: PrSnapshot = {
		repo: "camunda/camunda",
		number,
		title: `PR #${number}`,
		url: `https://github.com/camunda/camunda/pull/${number}`,
		state: "OPEN",
		isDraft: false,
		headRefName: `branch-${number}`,
		baseRefName: "main",
		headRefOid: "sha1",
		mergeStateStatus: "CLEAN",
		reviewDecision: null,
		isInMergeQueue: false,
		mergeQueueEntry: null,
		reviews: [],
		reviewThreads: [],
		issueComments: [],
		checks: [],
	};
	return {
		repo: "camunda/camunda",
		number,
		title: snap.title,
		url: snap.url,
		headRefName: snap.headRefName,
		baseRefName: snap.baseRefName,
		headRefOid: snap.headRefOid,
		state: "OPEN",
		isDraft: false,
		mergeStateStatus: "CLEAN",
		reviewDecision: null,
		checkState,
		isInMergeQueue: false,
		mergeQueuePosition: null,
		watchedAt: 1000,
		lastPolledAt: 1000,
		watermark: createInitialWatermark(snap),
	};
}

function makeExecReturning(prNode: ReturnType<typeof makeRawGraphqlPr>): ExecFn {
	return async () => ({
		code: 0,
		stderr: "",
		stdout: JSON.stringify({
			data: {
				rateLimit: { remaining: 4990, resetAt: "2026-12-15T20:00:00Z", cost: 1 },
				viewer: { login: "lenaschoenburg" },
				repository: {
					[`pr_${prNode.number}`]: prNode,
				},
			},
		}),
	});
}

test("parseWakeAtMs handles relative durations, HH:MM rollover, and rejects invalid inputs", () => {
	const base = Date.parse("2026-12-15T18:00:00Z");
	assert.equal(parseWakeAtMs("3h", base), base + 3 * 3600_000);
	assert.equal(parseWakeAtMs("1h30m", base), base + 90 * 60_000);
	assert.equal(parseWakeAtMs("45m", base), base + 45 * 60_000);
	assert.throws(() => parseWakeAtMs("5s", base));
	assert.throws(() => parseWakeAtMs("nonsense", base));
});

test("SentinelDaemon sleeps, stays asleep when quiet, and wakes immediately on new GitHub review", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sentinel-test-"));
	const statePath = path.join(dir, "state.json");
	let now = 1_700_000_000_000;
	const gcp = new FakeGcpClient();
	let currentPr = makeRawGraphqlPr({ number: 73489 });

	const daemon = new SentinelDaemon({
		gcp,
		exec: async (...args) => makeExecReturning(currentPr)(...args),
		statePath,
		sleepDelayMs: 10,
		pollIntervalMs: 60_000,
		now: () => now,
		log: () => {},
	});

	try {
		const req: NapRequest = {
			repo: "camunda/camunda",
			viewerLogin: "lenaschoenburg",
			watchedPrs: { "camunda/camunda#73489": makeWatchedPr(73489) },
			wakeAtMs: now + 3 * 3600_000,
			wakeOn: "any",
			reason: "overnight wait",
		};
		daemon.scheduleNap(req);
		await new Promise((r) => setTimeout(r, 40));
		assert.equal(daemon.getState().status, "sleeping");
		assert.equal(gcp.status, "SUSPENDED");

		// Quiet poll — stays asleep
		now += 3 * 60_000;
		assert.equal(await daemon.pollOnce(), null);
		assert.equal(daemon.getState().status, "sleeping");
		assert.equal(gcp.wakeCalls, 0);

		// Reviewer posts an approval — wakes immediately!
		currentPr = makeRawGraphqlPr({
			number: 73489,
			reviews: [{ id: "rev-1", state: "APPROVED", body: "LGTM!", login: "teammate" }],
		});
		now += 3 * 60_000;
		const reason = await daemon.pollOnce();
		assert.ok(reason && reason.includes("#73489"));
		assert.equal(daemon.getState().status, "idle");
		assert.equal(gcp.status, "RUNNING");
		assert.equal(gcp.wakeCalls, 1);
	} finally {
		daemon.dispose();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("SentinelDaemon wakes when pending CI settles on an active flow PR", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sentinel-ci-"));
	const statePath = path.join(dir, "state.json");
	let now = 1_700_000_000_000;
	const gcp = new FakeGcpClient();
	let currentPr = makeRawGraphqlPr({ number: 73674, checkStatus: "IN_PROGRESS", checkConclusion: null });

	const daemon = new SentinelDaemon({
		gcp,
		exec: async (...args) => makeExecReturning(currentPr)(...args),
		statePath,
		sleepDelayMs: 10,
		pollIntervalMs: 60_000,
		now: () => now,
		log: () => {},
	});

	try {
		daemon.scheduleNap({
			repo: "camunda/camunda",
			viewerLogin: "lenaschoenburg",
			watchedPrs: {},
			flowPrs: [{ repo: "camunda/camunda", number: 73674, pendingCi: true }],
			wakeAtMs: now + 3 * 3600_000,
			wakeOn: "ci_settled",
		});
		await new Promise((r) => setTimeout(r, 40));
		assert.equal(daemon.getState().status, "sleeping");

		// Still pending — stays asleep
		now += 3 * 60_000;
		assert.equal(await daemon.pollOnce(), null);
		assert.equal(gcp.wakeCalls, 0);

		// CI completes (failure) — wakes immediately!
		currentPr = makeRawGraphqlPr({ number: 73674, checkStatus: "COMPLETED", checkConclusion: "FAILURE" });
		now += 3 * 60_000;
		const reason = await daemon.pollOnce();
		assert.ok(reason && reason.includes("CI settled"));
		assert.equal(gcp.status, "RUNNING");
	} finally {
		daemon.dispose();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("SentinelDaemon wakes at scheduled wakeAtMs even with timer_only and serves HTTP /nap + /wake", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sentinel-http-"));
	const statePath = path.join(dir, "state.json");
	let now = 1_700_000_000_000;
	const gcp = new FakeGcpClient();
	gcp.fallbackToStop = true;

	const daemon = new SentinelDaemon({
		gcp,
		exec: async () => ({ code: 0, stdout: "{}", stderr: "" }),
		statePath,
		sleepDelayMs: 10,
		pollIntervalMs: 60_000,
		token: "secret-tok",
		now: () => now,
		log: () => {},
	});

	const server = daemon.createHttpServer();
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const addr = server.address();
	const port = typeof addr === "object" && addr ? addr.port : 0;
	const baseUrl = `http://127.0.0.1:${port}`;

	try {
		// Auth enforced
		const unauth = await fetch(`${baseUrl}/status`);
		assert.equal(unauth.status, 401);

		const headers = { Authorization: "Bearer secret-tok", "Content-Type": "application/json" };
		const napRes = await fetch(`${baseUrl}/nap`, {
			method: "POST",
			headers,
			body: JSON.stringify({
				repo: "camunda/camunda",
				viewerLogin: "lenaschoenburg",
				watchedPrs: {},
				wakeAtMs: now + 600_000,
				wakeOn: "timer_only",
				sleepMode: "suspend",
			}),
		});
		assert.equal(napRes.status, 202);
		await new Promise((r) => setTimeout(r, 40));
		assert.equal(daemon.getState().usedSleepMode, "stop");
		assert.equal(gcp.status, "TERMINATED");

		// Manual wake via HTTP
		const wakeRes = await fetch(`${baseUrl}/wake`, {
			method: "POST",
			headers,
			body: JSON.stringify({ reason: "ssh pb1" }),
		});
		assert.equal(wakeRes.status, 200);
		const wakeBody = (await wakeRes.json()) as { action: string; state: { lastWakeReason: string } };
		assert.equal(wakeBody.action, "started");
		assert.equal(wakeBody.state.lastWakeReason, "ssh pb1");
		assert.equal(gcp.status, "RUNNING");
	} finally {
		daemon.dispose();
		await new Promise<void>((resolve) => server.close(() => resolve()));
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("evaluateIdleNap disarms on active work, arms for exact remainder across shepherd & PTY clocks, and naps once both exceed window", () => {
	const now = 1_700_000_000_000;
	const win = 20 * 60_000;

	// 1. Active Pi/flow work -> disarms immediately
	assert.equal(
		evaluateIdleNap({
			nowMs: now,
			idleWindowMs: win,
			lastShepherdActivityMs: now - 30 * 60_000,
			lastPtyInputMs: now - 30 * 60_000,
			cooldownUntilMs: 0,
			hasActiveWork: true,
			hasExternalBuild: false,
		}).action,
		"disarm"
	);

	// 2. Shepherd idle 25m, PTY keyboard typed 5m ago -> arm for exact 15m remainder
	const ptyLimited = evaluateIdleNap({
		nowMs: now,
		idleWindowMs: win,
		lastShepherdActivityMs: now - 25 * 60_000,
		lastPtyInputMs: now - 5 * 60_000,
		cooldownUntilMs: 0,
		hasActiveWork: false,
		hasExternalBuild: false,
	});
	assert.equal(ptyLimited.action, "arm");
	assert.equal(ptyLimited.delayMs, 15 * 60_000);

	// 3. PTY idle 30m, shepherd settled 8m ago -> arm for exact 12m remainder
	const shepherdLimited = evaluateIdleNap({
		nowMs: now,
		idleWindowMs: win,
		lastShepherdActivityMs: now - 8 * 60_000,
		lastPtyInputMs: now - 30 * 60_000,
		cooldownUntilMs: 0,
		hasActiveWork: false,
		hasExternalBuild: false,
	});
	assert.equal(shepherdLimited.action, "arm");
	assert.equal(shepherdLimited.delayMs, 12 * 60_000);

	// 4. External local build running -> re-arm for 60s recheck (never sleeps mid-build)
	const extBuild = evaluateIdleNap({
		nowMs: now,
		idleWindowMs: win,
		lastShepherdActivityMs: now - 40 * 60_000,
		lastPtyInputMs: now - 40 * 60_000,
		cooldownUntilMs: 0,
		hasActiveWork: false,
		hasExternalBuild: true,
	});
	assert.equal(extBuild.action, "arm");
	assert.equal(extBuild.delayMs, 60_000);

	// 5. Post-wake cooldown respected even if both clocks are old
	const cooling = evaluateIdleNap({
		nowMs: now,
		idleWindowMs: win,
		lastShepherdActivityMs: now - 40 * 60_000,
		lastPtyInputMs: now - 40 * 60_000,
		cooldownUntilMs: now + 4 * 60_000,
		hasActiveWork: false,
		hasExternalBuild: false,
	});
	assert.equal(cooling.action, "arm");
	assert.equal(cooling.delayMs, 4 * 60_000);

	// 6. Both clocks >= 20m idle and no builds -> nap!
	assert.equal(
		evaluateIdleNap({
			nowMs: now,
			idleWindowMs: win,
			lastShepherdActivityMs: now - 20 * 60_000,
			lastPtyInputMs: now - 25 * 60_000,
			cooldownUntilMs: 0,
			hasActiveWork: false,
			hasExternalBuild: false,
		}).action,
		"nap"
	);
});

test("isActiveFlowWorking and checkLocalSafetyForNap inspect real ActiveFlowView shape cleanly", async () => {
	const parked = {
		flowId: "f-parked",
		title: "PR #73658",
		branch: "b1",
		baseBranch: "main",
		prNumber: 73658,
		phase: "awaiting_ready_ack",
		state: "attention" as const,
		badgeText: "⚠ ready_for_human_gate",
		costUsd: 1.2,
	};
	const working = {
		...parked,
		flowId: "f-working",
		prNumber: 73301,
		phase: "implement",
		state: "working" as const,
		badgeText: "implementing",
	};
	const queued = {
		...parked,
		flowId: "f-queued",
		prNumber: 73302,
		phase: "wait_local_slot",
		state: "waiting" as const,
		badgeText: "queued",
	};

	assert.equal(isActiveFlowWorking(parked), false);
	assert.equal(isActiveFlowWorking(working), true);
	assert.equal(isActiveFlowWorking(queued), true);

	const resWorking = await checkLocalSafetyForNap({ activeFlows: [parked, working] });
	assert.equal(resWorking.hasActiveFlowWork, true);
	assert.equal(resWorking.safe, false);
	assert.ok(resWorking.blockers.some((b) => b.includes("#73301")));
});
