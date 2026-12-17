import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { createInitialWatermark } from "../src/diff.ts";
import type { ExecFn } from "../src/github.ts";
import { checkLocalSafetyForNap, computeAutoNapWakeAtMs, evaluateIdleNap, getLatestUserPtyInputAtMs, isActiveFlowWorking, isZellijTransportPty, loadSentinelHostConfig } from "../src/sentinel/client.ts";
import {
	compactContextIfNeeded,
	DEFAULT_PRE_NAP_COMPACT_TIMEOUT_MS,
	evaluateHostAutoNap,
	mergeNapContributions,
	PreNapCompactPeer,
	SESSION_PROTOCOL_VERSION,
	type SessionNapContribution,
} from "../src/sentinel/pre-nap-compact.ts";
import { MetadataGcpClient, type GcpClient } from "../src/sentinel/gcp.ts";
import { SentinelDaemon } from "../src/sentinel/server.ts";
import { parseWakeAtMs, type GcpVmStatus, type NapRequest, type SleepMode } from "../src/sentinel/types.ts";
import type { PrSnapshot, WatchedPr } from "../src/types.ts";

class FakeGcpClient implements GcpClient {
	status: GcpVmStatus = "RUNNING";
	sleepCalls: SleepMode[] = [];
	wakeCalls = 0;
	failWake = false;

	async getStatus(): Promise<GcpVmStatus> {
		return this.status;
	}

	async sleep(preferredMode: SleepMode): Promise<{ usedMode: SleepMode; alreadyAsleep: boolean }> {
		this.sleepCalls.push(preferredMode);
		const usedMode = preferredMode;
		this.status = usedMode === "suspend" ? "SUSPENDED" : "TERMINATED";
		return { usedMode, alreadyAsleep: false };
	}

	async wake(): Promise<{ action: "resumed" | "started" | "already_running"; status: GcpVmStatus }> {
		this.wakeCalls++;
		if (this.failWake) throw new Error("transient GCP error");
		const action =
			this.status === "SUSPENDED" ? "resumed" : this.status === "TERMINATED" ? "started" : "already_running";
		this.status = "RUNNING";
		return { action, status: "RUNNING" };
	}
}

function makeRawGraphqlPr(overrides: {
	number: number;
	headRefOid?: string;
	rollupState?: string;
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
							state:
								overrides.rollupState ??
								(overrides.checkConclusion === null ? "PENDING" : overrides.checkConclusion ?? "SUCCESS"),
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

function makeWatchedPr(number: number, checkState: "green" | "pending" = "green"): WatchedPr {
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
		isDraft: false,
		reviewDecision: null,
		checkState,
		lastRollupPending: checkState === "pending",
		inMergeQueue: false,
		addedAt: 1000,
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

test("SentinelDaemon serves authenticated HTTP /nap + /wake with explicit stop", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sentinel-http-"));
	const statePath = path.join(dir, "state.json");
	let now = 1_700_000_000_000;
	const gcp = new FakeGcpClient();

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
				sleepMode: "stop",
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

test("auto nap respects daytime defaults and skips near-future wake times", () => {
	const cfg = { url: "http://localhost", defaultNapDuration: "45m" };
	const noon = new Date(2026, 0, 1, 12).getTime();
	assert.equal(computeAutoNapWakeAtMs(cfg, noon)?.wakeAtMs, noon + 45 * 60_000);
	const eight = new Date(2026, 0, 1, 8).getTime();
	assert.equal(parseWakeAtMs("08:00", eight - 30_000), eight);
	assert.equal(computeAutoNapWakeAtMs(cfg, eight - 600_000), null);
	assert.equal(parseWakeAtMs("08:00", eight + 1), new Date(2026, 0, 2, 8).getTime());
});

test("failed ps is unknown, gradlew and GradleWrapperMain block sleep", async () => {
	const failed: ExecFn = async () => ({ code: 1, stdout: "", stderr: "timeout" });
	await assert.rejects(checkLocalSafetyForNap({ activeFlows: [], exec: failed }));
	await assert.rejects(getLatestUserPtyInputAtMs(failed));
	for (const stdout of ["./gradlew check", "java org.gradle.wrapper.GradleWrapperMain test"]) {
		const exec: ExecFn = async () => ({ code: 0, stdout, stderr: "" });
		assert.equal((await checkLocalSafetyForNap({ activeFlows: [], exec })).safe, false);
	}
});

test("MetadataGcpClient rejects suspend errors without stopping and times out in SUSPENDING", async t => {
	const urls: string[] = [];
	t.mock.method(globalThis, "fetch", async (url: string) => {
		urls.push(url);
		if (url.endsWith("/token")) return Response.json({ access_token: "test" });
		if (url.endsWith("/suspend")) return new Response("unsupported", { status: 400 });
		return Response.json({ status: "RUNNING" });
	});
	const client = new MetadataGcpClient({ project: "p", zone: "z", instance: "i" });
	await assert.rejects(client.sleep("suspend"), /suspend failed/);
	assert.ok(!urls.some(url => url.endsWith("/stop")));
	client.getStatus = async () => "SUSPENDING";
	await assert.rejects(client.wake({ timeoutMs: 0 }), /Timed out/);
});

function setupNap(t: import("node:test").TestContext) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sentinel-recovery-"));
	const statePath = path.join(dir, "state.json");
	const gcp = new FakeGcpClient();
	let now = Date.now();
	const req: NapRequest = { repo: null, viewerLogin: null, watchedPrs: {}, wakeAtMs: now + 600_000, wakeOn: "timer_only" };
	const options = { gcp, statePath, sleepDelayMs: 1, now: () => now, log: () => {}, exec: makeExecReturning(makeRawGraphqlPr({ number: 1 })) };
	t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
	const open = () => {
		const daemon = new SentinelDaemon(options);
		t.after(() => daemon.dispose());
		return daemon;
	};
	return { open, req, options, gcp, reachDeadline: () => { now = req.wakeAtMs; } };
}

const waitForSleep = () => new Promise(resolve => setTimeout(resolve, 30));

test("ci_settled tracks green → aggregate pending → green on every poll", async t => {
	const { open, options, req, gcp } = setupNap(t);
	const pr = makeRawGraphqlPr({ number: 1 });
	options.exec = makeExecReturning(pr);
	const daemon = open();
	daemon.scheduleNap({ ...req, wakeOn: "ci_settled", watchedPrs: { "camunda/camunda#1": makeWatchedPr(1) } });
	await waitForSleep();
	const rollup = pr.commits.nodes[0]!.commit.statusCheckRollup;
	rollup.state = "PENDING";
	assert.equal(await daemon.pollOnce(), null);
	assert.equal(daemon.getState().nap?.watchedPrs["camunda/camunda#1"]?.lastRollupPending, true);
	assert.equal(gcp.wakeCalls, 0);
	rollup.state = "SUCCESS";
	assert.match(await daemon.pollOnce() ?? "", /CI settled/);
});

test("SentinelDaemon reaches timer_only deadline without a manual wake", async t => {
	const { open, req, reachDeadline, gcp } = setupNap(t);
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const daemon = open();
	daemon.scheduleNap(req);
	t.mock.timers.tick(1);
	await flush();
	assert.equal(gcp.status, "SUSPENDED");
	reachDeadline();
	t.mock.timers.tick(600_000);
	await flush();
	assert.match(daemon.getState().lastWakeReason ?? "", /scheduled wakeAt reached/);
	assert.equal(gcp.status, "RUNNING");
});

test("SentinelDaemon keeps the nap until GCP confirms RUNNING", async t => {
	const { open, req, gcp } = setupNap(t);
	const daemon = open();
	daemon.scheduleNap(req);
	await waitForSleep();
	gcp.wake = async () => ({ action: "resumed", status: "STAGING" });
	await assert.rejects(daemon.wakeNow("manual"), /STAGING/);
	assert.equal(daemon.getState().status, "waking");
	assert.ok(daemon.getState().nap);
});

test("SentinelDaemon serializes wake behind an in-flight sleep and rejects overlapping naps", async t => {
	const { open, req, gcp } = setupNap(t);
	const daemon = open();
	let release!: () => void;
	const pending = new Promise<void>(resolve => { release = resolve; });
	const sleep = gcp.sleep.bind(gcp);
	gcp.sleep = async mode => { await pending; return sleep(mode); };
	daemon.scheduleNap(req);
	await waitForSleep();
	assert.throws(() => daemon.scheduleNap(req), /already in progress/);
	const wake = daemon.wakeNow("ssh");
	assert.equal(daemon.getState().status, "waking");
	assert.equal(gcp.wakeCalls, 0);
	release();
	await wake;
	assert.equal(gcp.status, "RUNNING");
	assert.equal(daemon.getState().nap, null);
});

test("SentinelDaemon recovers suspending against actual GCP status and never sleeps after persistence failure", async t => {
	const { open, options, req, gcp } = setupNap(t);
	const daemon = open();
	daemon.scheduleNap(req);
	daemon.dispose();
	gcp.status = "SUSPENDED";
	const recovered = open();
	await recovered.start();
	assert.equal(recovered.getState().status, "sleeping");
	await recovered.wakeNow("ssh");
	fs.rmSync(options.statePath);
	fs.mkdirSync(options.statePath);
	assert.throws(() => recovered.scheduleNap(req));
	await waitForSleep();
	assert.deepEqual(gcp.sleepCalls, []);
});

for (const restart of [false, true]) test(`first flow-only review survives failed wake (restart=${restart})`, async t => {
	const { open, options, req, gcp } = setupNap(t);
	let pr = makeRawGraphqlPr({ number: 1 });
	let polls = 0;
	options.exec = (...args) => { polls++; return makeExecReturning(pr)(...args); };
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const daemon = open();
	daemon.scheduleNap({ ...req, wakeOn: "any", flowPrs: [{ repo: "camunda/camunda", number: 1, pendingCi: false }] });
	t.mock.timers.tick(1);
	await flush();
	assert.equal(gcp.status, "SUSPENDED");
	assert.equal(polls, 1);
	pr = makeRawGraphqlPr({ number: 1, reviews: [{ id: "rev", state: "APPROVED", body: "LGTM", login: "reviewer" }] });
	gcp.failWake = true;
	await daemon.pollOnce();
	assert.equal(daemon.getState().status, "waking");
	assert.match(daemon.getState().pendingWakeReason ?? "", /#1/);
	gcp.failWake = false;
	if (restart) {
		daemon.dispose();
		await open().start();
	}
	assert.equal(gcp.wakeCalls, 1);
	t.mock.timers.tick(30_000);
	await flush();
	assert.equal(gcp.status, "RUNNING");
	assert.equal(gcp.wakeCalls, 2);
	assert.equal(polls, 2);
});

test("wake retries survive restart and back off 30/60/120/240/300 seconds without losing intent", async t => {
	const { open, options, req, gcp } = setupNap(t);
	t.mock.timers.enable({ apis: ["setTimeout"] });
	let now = Date.now();
	options.now = () => now;
	let daemon = open();
	daemon.scheduleNap(req);
	t.mock.timers.tick(1);
	await flush();
	gcp.failWake = true;
	await assert.rejects(daemon.wakeNow("deadline"));
	for (const [index, seconds] of [30, 60, 120, 240, 300, 300].entries()) {
		const state = daemon.getState();
		assert.equal(state.pendingWakeReason, "deadline");
		assert.equal(state.wakeRetryCount, index + 1);
		assert.equal(state.nextWakeAtMs, now + seconds * 1000);
		daemon.dispose();
		now += 5000;
		daemon = open();
		await daemon.start();
		await daemon.pollOnce();
		assert.equal(gcp.wakeCalls, index + 1);
		if (index === 5) gcp.failWake = false;
		now = state.nextWakeAtMs!;
		t.mock.timers.tick(seconds * 1000 - 5000);
		await flush();
	}
	assert.equal(gcp.status, "RUNNING");
	assert.equal(daemon.getState().wakeRetryCount, 0);
	assert.equal(daemon.getState().nextWakeAtMs, null);
	assert.equal(daemon.getState().pendingWakeReason, null);
});

for (const watched of [false, true]) test(`flow handoff catches pre-suspend reviews (watched=${watched})`, async t => {
	const { open, options, req, gcp } = setupNap(t);
	const repo = "camunda/camunda";
	options.exec = makeExecReturning(makeRawGraphqlPr({ number: 1, reviews: [{ id: "gap", state: "APPROVED", body: "LGTM", login: "reviewer" }] }));
	const daemon = open();
	daemon.scheduleNap({ ...req, wakeOn: "any", watchedPrs: watched ? { [`${repo}#1`]: makeWatchedPr(1) } : {},
		flowPrs: [{ repo, number: 1, headSha: "sha1", reviewIds: [], threadCommentIds: [], issueCommentIds: [] }] });
	await waitForSleep();
	assert.deepEqual(gcp.sleepCalls, []);
	assert.equal(daemon.getState().status, "idle");
	assert.match(daemon.getState().lastPollError ?? "", /new review/);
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
	assert.equal(ptyLimited.limitingClock, "PTY keyboard activity");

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
	assert.equal(extBuild.limitingClock, undefined);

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
	assert.equal(cooling.limitingClock, "post-wake cooldown");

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
		repo: "org/repo",
		pendingCi: false,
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

test("sentinel does not wake-loop on flow-only PR with pre-existing rollup FAILURE or CANCELLED check", async (t) => {
	const { open, options, req, gcp } = setupNap(t);
	const pr = makeRawGraphqlPr({
		number: 73674,
		rollupState: "FAILURE",
		checkStatus: "COMPLETED",
		checkConclusion: "SUCCESS",
	});
	options.exec = makeExecReturning(pr);
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const daemon = open();
	daemon.scheduleNap({
		...req,
		wakeOn: "any",
		flowPrs: [{ repo: "camunda/camunda", number: 73674, pendingCi: false }],
	});
	t.mock.timers.tick(1);
	await flush();
	assert.equal(gcp.status, "SUSPENDED");

	// Polling the exact same pre-existing rollup FAILURE must NOT wake the VM
	const wakeReason = await daemon.pollOnce();
	assert.equal(wakeReason, null);
	assert.equal(daemon.getState().status, "sleeping");
	assert.equal(gcp.wakeCalls, 0);
});

test("isZellijTransportPty excludes zellij attach PTYs even when wrapped by tailscaled/sshd while keeping real pane & shell PTYs", () => {
	assert.equal(isZellijTransportPty(new Set(["zellij"])), true);
	assert.equal(isZellijTransportPty(new Set(["tailscaled", "zellij"])), true);
	assert.equal(isZellijTransportPty(new Set(["sshd-session", "zellij"])), true);
	assert.equal(isZellijTransportPty(new Set(["mosh-server", "zellij"])), true);
	assert.equal(isZellijTransportPty(new Set(["tailscaled", "bash"])), false);
	assert.equal(isZellijTransportPty(new Set(["bash", "pi"])), false);
	assert.equal(isZellijTransportPty(new Set(["bash", "btm"])), false);
	assert.equal(isZellijTransportPty(new Set(["atuin"])), false);
	assert.equal(isZellijTransportPty(new Set()), false);
});

test("loadSentinelHostConfig parses compactBeforeNapPercent (default 30, 0 disables)", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shepherd-hostcfg-"));
	try {
		const cfgPath = path.join(dir, "host.json");
		fs.writeFileSync(cfgPath, JSON.stringify({ sentinel: { url: "http://pi-sentinel:8090" } }));
		assert.equal(loadSentinelHostConfig(cfgPath)?.compactBeforeNapPercent, 30);

		fs.writeFileSync(cfgPath, JSON.stringify({ sentinel: { url: "http://pi-sentinel:8090", compactBeforeNapPercent: 0 } }));
		assert.equal(loadSentinelHostConfig(cfgPath)?.compactBeforeNapPercent, 0);

		fs.writeFileSync(cfgPath, JSON.stringify({ sentinel: { url: "http://pi-sentinel:8090", compactBeforeNapPercent: 42 } }));
		assert.equal(loadSentinelHostConfig(cfgPath)?.compactBeforeNapPercent, 42);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("compactContextIfNeeded respects threshold, already-compacted null, busy state, and timeout fail-open", async () => {
	assert.equal(DEFAULT_PRE_NAP_COMPACT_TIMEOUT_MS, 5 * 60_000);
	let compactCalls = 0;

	const makeCtx = (opts: {
		idle?: boolean;
		pending?: boolean;
		percent: number | null;
		behavior?: "ok" | "error" | "hang";
	}) => ({
		isIdle: () => opts.idle ?? true,
		hasPendingMessages: () => opts.pending ?? false,
		getContextUsage: () => ({ percent: opts.percent, tokens: opts.percent == null ? null : opts.percent * 10_000, contextWindow: 1_000_000 }),
		compact(c?: { onComplete?: (r: unknown) => void; onError?: (e: Error) => void }) {
			compactCalls++;
			if (opts.behavior === "hang") return;
			if (opts.behavior === "error") {
				setTimeout(() => c?.onError?.(new Error("boom")), 5);
				return;
			}
			setTimeout(() => c?.onComplete?.({ summary: "ok" }), 5);
		},
	});

	// Below threshold -> skip
	assert.equal((await compactContextIfNeeded(makeCtx({ percent: 29.9 }), 30)).status, "skipped");
	// Already compacted (percent: null) -> skip (never double-compacts)
	assert.equal((await compactContextIfNeeded(makeCtx({ percent: null }), 30)).status, "skipped");
	// Disabled (threshold 0) -> skip
	assert.equal((await compactContextIfNeeded(makeCtx({ percent: 80 }), 0)).status, "skipped");
	// Busy / queued messages -> busy without calling compact()
	assert.equal((await compactContextIfNeeded(makeCtx({ idle: false, percent: 60 }), 30)).status, "busy");
	assert.equal((await compactContextIfNeeded(makeCtx({ pending: true, percent: 60 }), 30)).status, "busy");
	assert.equal(compactCalls, 0);

	// At/above threshold while idle -> compacts and fires onStart/onFinally
	const events: string[] = [];
	const ok = await compactContextIfNeeded(makeCtx({ percent: 34 }), 30, {
		onStart: () => events.push("start"),
		onFinally: () => events.push("finally"),
	});
	assert.equal(ok.status, "compacted");
	assert.deepEqual(events, ["start", "finally"]);

	// Error & timeout both fail open without throwing
	const errRes = await compactContextIfNeeded(makeCtx({ percent: 45, behavior: "error" }), 30);
	assert.equal(errRes.status, "error");
	const timeoutRes = await compactContextIfNeeded(makeCtx({ percent: 45, behavior: "hang" }), 30, { timeoutMs: 25 });
	assert.equal(timeoutRes.status, "error");
	assert.match(timeoutRes.error ?? "", /timed out/i);
	const epoch = { attempted: false };
	assert.equal((await compactContextIfNeeded(makeCtx({ percent: 30, behavior: "error" }), 30, { epoch })).status, "error");
	assert.equal((await compactContextIfNeeded(makeCtx({ percent: 40 }), 30, { epoch })).status, "skipped");
	assert.equal((await compactContextIfNeeded(makeCtx({ percent: 40, idle: false }), 30, { epoch })).status, "busy");
	assert.equal((await compactContextIfNeeded(makeCtx({ percent: 40 }), 30, { epoch: { attempted: false } })).status, "compacted");
});

test("PreNapCompactPeer coordinates parallel compaction across sibling Pi sessions, reports busy peers, prunes dead PIDs, and cleans up files", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shepherd-prenap-"));
	const alive = new Set<number>([1001, 1002, 1003, 1004]);
	const isAlive = (pid: number) => alive.has(pid);

	// Write a stale dead-PID session file (9999) to verify pruning
	fs.mkdirSync(path.join(dir, "sessions"), { recursive: true });
	fs.writeFileSync(path.join(dir, "sessions", "9999.json"), JSON.stringify({ pid: 9999, startedAt: 1 }));

	const coordinator = new PreNapCompactPeer({
		baseDir: dir,
		pid: 1001,
		isPidAlive: isAlive,
		onCompactRequest: async () => ({ status: "skipped" }),
	});
	const epoch = { attempted: false };
	let attempts = 0;
	const peerCompact = new PreNapCompactPeer({
		baseDir: dir,
		pid: 1002,
		isPidAlive: isAlive,
		onCompactRequest: async (pct) => {
			assert.equal(pct, 30);
			return compactContextIfNeeded({
				getContextUsage: () => ({ percent: 42, tokens: 42, contextWindow: 100 }),
				compact: options => { attempts++; options?.onComplete?.({}); },
			}, pct, { epoch });
		},
	});
	const peerSkip = new PreNapCompactPeer({
		baseDir: dir,
		pid: 1003,
		isPidAlive: isAlive,
		onCompactRequest: async () => ({ status: "skipped", percent: 12 }),
	});
	const peerBusy = new PreNapCompactPeer({
		baseDir: dir,
		pid: 1004,
		isPidAlive: isAlive,
		onCompactRequest: async () => ({ status: "busy" }),
	});

	try {
		coordinator.start();
		peerCompact.start();
		peerSkip.start();
		peerBusy.start();

		const summary = await coordinator.requestPeerCompactions(30, { timeoutMs: 3_000, pollMs: 15 });
		assert.equal(summary.peers, 3);
		assert.equal(summary.compacted, 1);
		assert.equal(summary.skipped, 1);
		assert.equal(summary.busy, 1);
		assert.equal(summary.errors, 0);
		assert.equal(summary.timedOut, 0);
		assert.equal(summary.incompatible, 0);
		assert.deepEqual([...summary.ackedPids].sort((a, b) => a - b), [1002, 1003, 1004]);
		assert.equal(summary.contributions.length, 3);
		const retry = await coordinator.requestPeerCompactions(30, { timeoutMs: 3_000, pollMs: 15 });
		assert.equal(retry.busy, 1);
		assert.equal(retry.compacted, 0);
		assert.equal(attempts, 1);
		// Dead PID file pruned & pre-nap request/ack files cleaned up
		assert.equal(fs.existsSync(path.join(dir, "sessions", "9999.json")), false);
		assert.deepEqual(fs.readdirSync(path.join(dir, "pre-nap")), []);
	} finally {
		coordinator.stop();
		peerCompact.stop();
		peerSkip.stop();
		peerBusy.stop();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("evaluateHostAutoNap elects lowest armed PID, propagates newest activity, and blocks on busy or legacy siblings", () => {
	const v = SESSION_PROTOCOL_VERSION;
	const sessions = [
		{ pid: 100, protocolVersion: v, startedAt: 1, projectLabel: "Coordinator", armed: true, busy: false, workingFlows: 0, openBacklog: 0, lastActivityMs: 1_000 },
		{ pid: 200, protocolVersion: v, startedAt: 2, projectLabel: "rocksdb", armed: true, busy: false, workingFlows: 0, openBacklog: 0, lastActivityMs: 5_000 },
		{ pid: 300, protocolVersion: v, startedAt: 3, projectLabel: "scratch", armed: false, busy: false, workingFlows: 0, openBacklog: 0, lastActivityMs: 3_000 },
	];
	assert.deepEqual(evaluateHostAutoNap(sessions, 100), { role: "leader", latestActivityMs: 5_000, peerCount: 2 });
	assert.deepEqual(evaluateHostAutoNap(sessions, 200), {
		role: "follower",
		leaderPid: 100,
		leaderLabel: "Coordinator",
		latestActivityMs: 5_000,
		peerCount: 2,
	});
	// Sibling running a local flow blocks leader cleanly
	const withWorking = sessions.map((s) => (s.pid === 200 ? { ...s, workingFlows: 2 } : s));
	assert.deepEqual(evaluateHostAutoNap(withWorking, 100), {
		role: "blocked",
		blocker: "rocksdb (2 active flows)",
		latestActivityMs: 5_000,
		peerCount: 2,
	});
	// Idle unarmed sibling becoming mid-turn also blocks leader
	const withBusyScratch = sessions.map((s) => (s.pid === 300 ? { ...s, busy: true } : s));
	assert.deepEqual(evaluateHostAutoNap(withBusyScratch, 100), {
		role: "blocked",
		blocker: "scratch (active session)",
		latestActivityMs: 5_000,
		peerCount: 2,
	});
	// Pre-upgrade legacy session (missing protocolVersion) must block auto-nap (rolling upgrade safety!)
	const withLegacy = [
		sessions[0]!,
		{ pid: 250, startedAt: 2 },
	];
	assert.equal(evaluateHostAutoNap(withLegacy, 100).role, "blocked");
});

test("PreNapCompactPeer collects sibling napContributions even with threshold=0 and merges multi-repo settings", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shepherd-prenap-union-"));
	const alive = new Set<number>([1001, 1002]);
	const isPidAlive = (pid: number) => alive.has(pid);

	const selfContribution: SessionNapContribution = {
		repo: "camunda/camunda",
		viewerLogin: "lena",
		watchedPrs: {
			"camunda/camunda#73684": {
				repo: "camunda/camunda", number: 73684, title: "PR A", url: "https://github.com/camunda/camunda/pull/73684",
				headRefName: "a", baseRefName: "main", isDraft: false, checkState: "green", addedAt: 1,
			},
		},
		flowPrs: [{ repo: "camunda/camunda", number: 73684, pendingCi: false, headSha: "sha-a" }],
		ignoreChecks: [{ namePrefix: "license/snyk" }],
		botLogins: ["camunda-bot"],
	};
	const siblingContribution: SessionNapContribution = {
		repo: "org/other",
		viewerLogin: "lena",
		watchedPrs: {
			"org/other#42": {
				repo: "org/other", number: 42, title: "PR B", url: "https://github.com/org/other/pull/42",
				headRefName: "b", baseRefName: "main", isDraft: false, checkState: "pending", lastRollupPending: true, addedAt: 2,
			},
		},
		flowPrs: [{ repo: "camunda/camunda", number: 73684, pendingCi: true }],
		ignoreChecks: [{ namePrefix: "other/noisy" }],
		botLogins: ["other-bot"],
	};

	const leader = new PreNapCompactPeer({
		baseDir: dir,
		pid: 1001,
		isPidAlive,
		onCompactRequest: async () => ({ status: "skipped" }),
		getNapContribution: () => selfContribution,
	});
	const peer = new PreNapCompactPeer({
		baseDir: dir,
		pid: 1002,
		isPidAlive,
		onCompactRequest: async () => { throw new Error("should not compact when threshold=0"); },
		getNapContribution: () => siblingContribution,
		isBusy: () => false,
	});

	try {
		leader.start();
		peer.start();
		const summary = await leader.requestPeerCompactions(0, { timeoutMs: 3_000, pollMs: 15 });
		assert.equal(summary.peers, 1);
		assert.equal(summary.skipped, 1);
		assert.equal(summary.contributions.length, 1);

		// A legacy v1 request (missing protocolVersion) is rejected as "busy" by a v2 peer
		const legacyId = `legacy-${Date.now()}`;
		const legacyReq = path.join(dir, "pre-nap", `req-${legacyId}.json`);
		const legacyAck = path.join(dir, "pre-nap", `ack-${legacyId}-1002.json`);
		fs.writeFileSync(legacyReq, JSON.stringify({ id: legacyId, thresholdPercent: 30, requestedByPid: 1001, createdAt: Date.now() }));
		for (let i = 0; i < 40 && !fs.existsSync(legacyAck); i++) {
			await new Promise((r) => setTimeout(r, 15));
		}
		assert.equal(fs.existsSync(legacyAck), true);
		const ackPayload = JSON.parse(fs.readFileSync(legacyAck, "utf8")) as { status: string };
		assert.equal(ackPayload.status, "busy");

		const merged = mergeNapContributions([selfContribution, ...summary.contributions]);
		assert.deepEqual(Object.keys(merged.watchedPrs).sort(), ["camunda/camunda#73684", "org/other#42"]);
		assert.equal(merged.flowPrs.length, 1);
		assert.equal(merged.flowPrs[0]!.pendingCi, true);
		assert.equal(merged.flowPrs[0]!.headSha, "sha-a");
		assert.deepEqual(merged.repoSettings["camunda/camunda"]?.botLogins, ["camunda-bot"]);
		assert.deepEqual(merged.repoSettings["org/other"]?.ignoreChecks, [{ namePrefix: "other/noisy" }]);
	} finally {
		leader.stop();
		peer.stop();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("SentinelDaemon applies per-repo ignoreChecks from repoSettings across multi-repo NapRequests", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shepherd-sentinel-multirepo-"));
	const gcp = new FakeGcpClient();
	gcp.status = "SUSPENDED";
	let now = 1_000_000;
	let failOtherRepo = false;

	const exec: ExecFn = async (_cmd, args) => {
		const query = args.join(" ");
		const isCamunda = query.includes('owner: "camunda"');
		const repoPr = isCamunda
			? {
					number: 73855,
					title: "Camunda PR",
					url: "https://github.com/camunda/camunda/pull/73855",
					state: "OPEN",
					mergedAt: null,
					isDraft: false,
					headRefName: "feat/a",
					baseRefName: "main",
					headRefOid: "sha-a",
					mergeStateStatus: "CLEAN",
					reviewDecision: null,
					mergeable: "MERGEABLE",
					reviewRequests: { nodes: [] },
					isInMergeQueue: false,
					mergeQueueEntry: null,
					reviews: { nodes: [] },
					reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
					comments: { nodes: [] },
					commits: {
						nodes: [{
							commit: {
								oid: "sha-a",
								checkSuites: { nodes: [] },
								statusCheckRollup: {
									state: "FAILURE",
									contexts: {
										pageInfo: { hasNextPage: false, endCursor: null },
										nodes: [
											{ __typename: "CheckRun", name: "CI", status: "COMPLETED", conclusion: "SUCCESS" },
											{ __typename: "CheckRun", name: "license/snyk", status: "COMPLETED", conclusion: "FAILURE" },
										],
									},
								},
							},
						}],
					},
				}
			: {
					number: 42,
					title: "Other PR",
					url: "https://github.com/org/other/pull/42",
					state: "OPEN",
					mergedAt: null,
					isDraft: false,
					headRefName: "feat/b",
					baseRefName: "main",
					headRefOid: "sha-b",
					mergeStateStatus: "CLEAN",
					reviewDecision: null,
					mergeable: "MERGEABLE",
					reviewRequests: { nodes: [] },
					isInMergeQueue: false,
					mergeQueueEntry: null,
					reviews: { nodes: [] },
					reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
					comments: { nodes: [] },
					commits: {
						nodes: [{
							commit: {
								oid: "sha-b",
								checkSuites: { nodes: [] },
								statusCheckRollup: {
									state: failOtherRepo ? "FAILURE" : "SUCCESS",
									contexts: {
										pageInfo: { hasNextPage: false, endCursor: null },
										nodes: [
											{ __typename: "CheckRun", name: "CI", status: "COMPLETED", conclusion: "SUCCESS" },
											...(failOtherRepo ? [{ __typename: "CheckRun", name: "license/snyk", status: "COMPLETED", conclusion: "FAILURE" }] : []),
										],
									},
								},
							},
						}],
					},
				};
		const alias = isCamunda ? "pr_73855" : "pr_42";
		return {
			code: 0,
			stdout: JSON.stringify({ data: { viewer: { login: "lena" }, repository: { [alias]: repoPr } } }),
			stderr: "",
		};
	};

	const daemon = new SentinelDaemon({
		gcp,
		exec,
		statePath: path.join(dir, "state.json"),
		pollIntervalMs: 60_000,
		sleepDelayMs: 0,
		now: () => now,
	});

	try {
		// Build the actual client payload via mergeNapContributions (includes global ignoreChecks union + explicit repoSettings)
		const merged = mergeNapContributions([
			{
				repo: "camunda/camunda",
				viewerLogin: "lena",
				watchedPrs: {
					"camunda/camunda#73855": {
						repo: "camunda/camunda", number: 73855, title: "Camunda PR", url: "https://github.com/camunda/camunda/pull/73855",
						headRefName: "feat/a", baseRefName: "main", isDraft: false, checkState: "green", addedAt: 1,
						watermark: createInitialWatermark({
							repo: "camunda/camunda", number: 73855, title: "Camunda PR", url: "https://github.com/camunda/camunda/pull/73855",
							state: "OPEN", isDraft: false, headRefName: "feat/a", baseRefName: "main", headRefOid: "sha-a",
							mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", reviewDecision: null, requestedReviewers: [], isInMergeQueue: false,
							reviews: [], reviewThreads: [], issueComments: [], checks: [],
						}),
					},
				},
				flowPrs: [],
				ignoreChecks: [{ namePrefix: "license/snyk" }],
				botLogins: ["camunda-bot"],
			},
			{
				repo: "org/other",
				viewerLogin: "lena",
				watchedPrs: {
					"org/other#42": {
						repo: "org/other", number: 42, title: "Other PR", url: "https://github.com/org/other/pull/42",
						headRefName: "feat/b", baseRefName: "main", isDraft: false, checkState: "green", addedAt: 1,
						watermark: createInitialWatermark({
							repo: "org/other", number: 42, title: "Other PR", url: "https://github.com/org/other/pull/42",
							state: "OPEN", isDraft: false, headRefName: "feat/b", baseRefName: "main", headRefOid: "sha-b",
							mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", reviewDecision: null, requestedReviewers: [], isInMergeQueue: false,
							reviews: [], reviewThreads: [], issueComments: [], checks: [],
						}),
					},
				},
				flowPrs: [],
				ignoreChecks: [],
				botLogins: [],
			},
		]);
		const req: NapRequest = {
			...merged,
			wakeAtMs: now + 3_600_000,
			wakeOn: "any",
		};
		daemon.scheduleNap(req);
		for (let i = 0; i < 40 && daemon.getState().status !== "sleeping"; i++) {
			await new Promise((r) => setTimeout(r, 10));
		}
		assert.equal(daemon.getState().status, "sleeping");
		now += 10_000;

		// Poll 1: camunda/camunda#73855 has failing license/snyk (ignored by camunda/camunda repoSettings) → stays asleep!
		assert.equal(await daemon.pollOnce(), null);
		assert.equal(gcp.wakeCalls, 0);

		// Poll 2: org/other#42 gets failing license/snyk (NOT ignored for org/other) → wakes VM!
		failOtherRepo = true;
		now += 10_000;
		const reason = await daemon.pollOnce();
		assert.ok(reason && reason.includes("PR #42"));
		assert.equal(gcp.wakeCalls, 1);
	} finally {
		daemon.dispose();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
