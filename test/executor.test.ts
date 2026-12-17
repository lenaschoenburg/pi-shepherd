import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { createFlowToolExtensions } from "../src/flow/engine.ts";
import { publishWriter, rerunFailures } from "../src/flow/executor.ts";
import { createGitHubGateway, type PrSnapshot } from "../src/flow/github.ts";
import { readyPlan } from "../src/flow/policy.ts";
import { inspectionTools } from "../src/flow/tools.ts";
import { createEmptyWatermark, type PRDeliveryCheckpoint, type PRDeliveryInput } from "../src/flow/types.ts";

test("read-only agents get bounded inspection tools and no shell or mutation tools", async () => {
	const { readOnlyToolsExt, writerToolsExt } = createFlowToolExtensions();
	assert.deepEqual(readOnlyToolsExt.tools?.map(t => t.name).sort(), ["fetch_ci_logs", "find", "git_diff", "git_log", "git_status", "grep", "read"]);
	assert.ok(writerToolsExt.tools?.some(t => t.name === "bash"));
	const calls: string[][] = [];
	const tools = inspectionTools(async (cmd, args) => {
		calls.push([cmd, ...args]);
		return { exitCode: 0, stderr: "", stdout: "\x1b[31m" + "x".repeat(60_000) + "\x1b[0m" };
	});
	const api = { agent: async () => ({ cwd: "/tmp" }), snapshot: async () => ({ repo: "org/project" }) } as unknown as ToolExecutionApi;
	const logs = tools.find(t => t.name === "fetch_ci_logs")!;
	const diff = tools.find(t => t.name === "git_diff")!;
	const result = await logs.execute({ jobId: 42 } as never, api, BACKGROUND_CONTEXT);
	await logs.execute({ runId: 24 } as never, api, BACKGROUND_CONTEXT);
	assert.deepEqual(calls, [
		["gh", "run", "view", "--job", "42", "--log-failed", "--repo", "org/project"],
		["gh", "run", "view", "24", "--log-failed", "--repo", "org/project"],
	]);
	assert.match(JSON.stringify(result), /truncated/);
	assert.doesNotMatch(JSON.stringify(result), /u001b/);
	await assert.rejects(logs.execute({ runId: -1 } as never, api, BACKGROUND_CONTEXT), /positive/);
	await assert.rejects(diff.execute({ base: "--output=file" } as never, api, BACKGROUND_CONTEXT), /base branch/);
	assert.equal(calls.length, 2);
});

function setup() {
	const input = { branch: "feature", baseBranch: "main", repo: "org/project", worktree: "/tmp/wt" } as PRDeliveryInput;
	const cp: PRDeliveryCheckpoint = {
		phase: "wait_agent", seq: 4, reviewRound: 0, botFixRound: 0, prNumber: 42,
		waitStep: "human_fix", readyPush: "additive", writerHead: "old",
		watermark: { ...createEmptyWatermark(), lastSha: "old" },
		pendingFeedback: [{ kind: "review_thread", threadId: "T", commentId: 12, id: "C", author: "alice", body: "typo" }],
	};
	const snapshot = {
		state: "OPEN", isDraft: false, number: 42, headRefOid: "old", headRefName: "feature", baseRefName: "main", mergeable: "MERGEABLE",
		threads: [{ id: "T", isResolved: false, isOutdated: false, path: "a", comments: [{ id: "C", databaseId: 12, actorKind: "human", author: "alice", body: "typo", createdAt: "" }] }],
	} as PrSnapshot;
	const calls: string[][] = [];
	const gateway = createGitHubGateway(async (cmd, args) => {
		calls.push([cmd, ...args]);
		return { exitCode: 0, stderr: "", stdout: JSON.stringify({ node_id: "posted" }) };
	});
	gateway.getHeadSha = async () => "new";
	gateway.pollPrSnapshot = async () => snapshot;
	const publish = (resolve = false) => publishWriter(gateway, input, cp, [{ threadId: "T", body: "Fixed", resolve }], async () => {});
	return { input, cp, snapshot, calls, gateway, publish };
}

test("Ready push is additive; conflict needs fresh authorization and explicit expected lease", async () => {
	const { snapshot, calls, cp, publish } = setup();
	const wm = await publish();
	assert.deepEqual(calls[0], ["git", "push", "origin", "new:refs/heads/feature"]);
	assert.deepEqual(wm.seenCommentIds, ["posted"]);
	calls.length = 0;
	cp.readyPush = "conflict";
	await assert.rejects(publish(), /no longer authorized/);
	assert.deepEqual(calls, []);
	snapshot.mergeable = "CONFLICTING";
	await publish();
	assert.deepEqual(calls[0], ["git", "push", "--force-with-lease=refs/heads/feature:old", "origin", "new:refs/heads/feature"]);
});

test("no fallback force or public replies after non-fast-forward, stale HEAD, closed PR or invalid resolution", async () => {
	const { snapshot, calls, gateway, publish } = setup();
	await assert.rejects(publish(true), /Only Draft bot/);
	snapshot.headRefOid = "other";
	await assert.rejects(publish(), /remote HEAD changed/);
	snapshot.headRefOid = "old";
	snapshot.state = "CLOSED";
	await assert.rejects(publish(), /lifecycle/);
	snapshot.state = "OPEN";
	snapshot.isDraft = true;
	await assert.rejects(publish(), /lifecycle/);
	snapshot.isDraft = false;
	let pushes = 0;
	gateway.pushBranch = async (_wt, _branch, update) => {
		assert.equal(update?.lease, undefined);
		pushes++;
		throw new Error("non-fast-forward");
	};
	await assert.rejects(publish(), /non-fast-forward/);
	assert.equal(pushes, 1);
	assert.deepEqual(calls, []);
});

test("records a public reply even if a later bot resolution fails", async () => {
	const { gateway, input, cp, snapshot } = setup();
	cp.waitStep = "bot_fix";
	cp.readyPush = undefined;
	snapshot.isDraft = true;
	snapshot.threads[0]!.comments[0]!.actorKind = "bot";
	gateway.resolveReviewThread = async () => { throw new Error("resolution failed"); };
	const receipts: string[] = [];
	await assert.rejects(publishWriter(gateway, input, cp, [{ threadId: "T", body: "Fixed", resolve: true }],
		async () => {}, async id => { receipts.push(id); }), /resolution failed/);
	assert.deepEqual(receipts, ["posted"]);
});

test("triage and writer share the same bounded executor rerun budget and pinned SHA", async () => {
	const { gateway, input, cp, snapshot, calls } = setup();
	cp.pendingCiChecks = [{ name: "CI", status: "COMPLETED", conclusion: "FAILURE", url: "https://github.com/org/project/actions/runs/123/job/42" }];
	snapshot.isDraft = true;
	snapshot.checks = [];
	await assert.rejects(rerunFailures(gateway, input, cp, snapshot), /No settled/);
	assert.deepEqual(calls, []);
	snapshot.checks = cp.pendingCiChecks;
	for (const step of ["ci_triage", "bot_fix"] as const) {
		cp.waitStep = step;
		cp.watermark = await rerunFailures(gateway, input, cp, snapshot);
	}
	await assert.rejects(rerunFailures(gateway, input, cp, snapshot), /limit/);
	assert.equal(calls.length, 2);
	assert.deepEqual(calls[0], ["gh", "run", "rerun", "123", "--failed", "--repo", "org/project"]);
});

test("publishWriter never posts top-level PR comments or replies to the PR author's own comments", async () => {
	const { gateway, input, cp, snapshot, calls } = setup();
	// 1. Reject top-level PR issue_comment replies unconditionally
	cp.pendingFeedback = [{ kind: "issue_comment", id: "IC_1", commentId: 7809194456, author: "alice", body: "@reviewer ready for another look!" }];
	snapshot.issueComments = [{ id: "IC_1", databaseId: 7809194456, actorKind: "human", author: "alice", body: "hi", createdAt: "" }];
	await assert.rejects(
		publishWriter(gateway, input, cp, [{ commentId: 7809194456, body: "Thanks!" }], async () => {}),
		/top-level PR comments/,
	);
	assert.deepEqual(calls, []);

	// 2. Reject inline review_thread replies targeting a self-authored comment
	cp.pendingFeedback = [{ kind: "review_thread", threadId: "T", commentId: 12, id: "C", author: "lena", body: "self note" }];
	snapshot.threads[0]!.comments[0]!.actorKind = "self";
	await assert.rejects(
		publishWriter(gateway, input, cp, [{ threadId: "T", body: "Acknowledged!" }], async () => {}),
		/PR author's own comments/,
	);
	assert.deepEqual(calls, []);
});

test("readyPlan silently absorbs self-authored top-level PR comments without triggering human_fix", () => {
	const input = { branch: "feature", baseBranch: "main", defaultBranch: "main", repo: "org/project", worktree: "/tmp/wt", ignoreChecks: [] } as unknown as PRDeliveryInput;
	const cp: PRDeliveryCheckpoint = {
		phase: "human_review_loop", seq: 1, reviewRound: 0, botFixRound: 0, prNumber: 73684,
		watermark: { ...createEmptyWatermark(), lastSha: "sha1" },
	};
	const snap: PrSnapshot = {
		id: "PR_73684", title: "feat: confirm backup timestamp", author: "lena",
		state: "OPEN", isDraft: false, number: 73684, url: "https://github.com/org/project/pull/73684",
		headRefOid: "sha1", headRefName: "feature", baseRefName: "main", mergeable: "MERGEABLE",
		inMergeQueue: false, reviewDecision: null, requestedReviewers: [],
		checks: [{ name: "CI", status: "COMPLETED", conclusion: "SUCCESS" }],
		reviews: [], threads: [],
		issueComments: [{
			id: "IC_self_reply", databaseId: 7809194456, actorKind: "self", author: "lena",
			body: "@reviewer replied and resolved both Copilot threads, ready for another look!",
			createdAt: "2026-12-17T14:29:44Z",
		}],
	};
	const plan = readyPlan(snap, cp, input, []);
	assert.equal(plan.kind, "sleep");
	assert.ok(plan.watermark.seenIssueCommentIds.includes("IC_self_reply"));
});
