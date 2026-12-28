import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { createFlowToolExtensions } from "../src/flow/engine.ts";
import { publishWriter, rerunFailures } from "../src/flow/executor.ts";
import { HostLocalSlots } from "../src/flow/local-slots.ts";
import { captureProcessIdentity, isProcessIdentityAlive } from "../src/process-id.ts";
import { checkDeliveryCheckout, createGitHubGateway, type PrSnapshot } from "../src/flow/github.ts";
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

test("native drafts verify the checked-out branch and both origin URLs before pushing the exact reviewed commit", async () => {
	let branch = "feature";
	let pushUrl = "git@github.com:org/project.git";
	const calls: string[][] = [];
	const exec = async (command: string, args: readonly string[]) => {
		assert.equal(command, "git");
		calls.push([...args]);
		const stdout = args[0] === "rev-parse" ? `/worktree\n${branch}` :
			args.includes("--push") ? pushUrl : "https://github.com/org/project.git";
		return { exitCode: 0, stdout, stderr: "" };
	};
	const gateway = createGitHubGateway(exec);
	const push = () => gateway.pushBranch("/worktree", "feature", { repo: "org/project", head: "reviewed-sha" });
	await push();
	assert.deepEqual(calls.at(-1), ["push", "origin", "reviewed-sha:refs/heads/feature"]);
	branch = "other";
	await assert.rejects(push(), /branch/);
	branch = "feature";
	for (pushUrl of ["git@github.com:elsewhere/project.git", "https://notgithub.com/org/project", "git@github.com:org/project.git\nextra"]) {
		await assert.rejects(push(), /Origin/);
	}
	assert.equal(calls.filter(args => args[0] === "push").length, 1);
	await assert.rejects(checkDeliveryCheckout("/wrong", "feature", "org/project", exec), /worktree/);
});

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

test("native writers never push to a same-name branch for a fork PR", async () => {
	const { input, snapshot, publish, calls } = setup();
	input.native = { coordinator:"project", workspace:"parent",session:"worker",main:"1" };
	snapshot.headRepo = "other/project";
	await assert.rejects(publish(), /remote HEAD changed/);
	assert.deepEqual(calls, []);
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

test("publishWriter authorizes conflict rebase after stacked PR retargets to main, and still blocks mid-flight drift", async () => {
	const { gateway, input, cp, snapshot, calls } = setup();
	input.baseBranch = "feat/parent-stack";
	cp.baseBranch = "main";
	cp.readyPush = "conflict";
	snapshot.baseRefName = "main";
	snapshot.mergeable = "CONFLICTING";

	await publishWriter(gateway, input, cp, [], async () => {});
	assert.equal(calls.length, 1);
	assert.deepEqual(calls[0], ["git", "push", "--force-with-lease=refs/heads/feature:old", "origin", "new:refs/heads/feature"]);

	// Mid-flight base drift while writer was running must still fail closed
	snapshot.baseRefName = "release/8.9";
	await assert.rejects(publishWriter(gateway, input, cp, [], async () => {}), /Ready rebase/);
});

test("a native build keeps its slot across runner loss until settlement or worker exit", t => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "native-lease-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const live = new Set([1001, 1002, 1003, process.pid]);
	const slots = (pid: number) => new HostLocalSlots({ dir, pid, isPidAlive: p => live.has(p) });
	const first = slots(1001), other = slots(1002), recovery = slots(1003);
	const job = { flowId: "job", limit: 1, step: "implement", projectRoot: "/p" };
	assert.ok(first.tryAcquire(job).acquired);
	first.bindWorker("job", "delivery", process.pid);
	first.dispose();
	live.delete(1001);
	assert.equal(other.tryAcquire({ ...job, nativeSession: "another" }).acquired, false);
	assert.equal(other.tryAcquire({ ...job, projectRoot: "/other", nativeSession: "delivery" }).acquired, false);
	assert.ok(recovery.tryAcquire({ ...job, nativeSession: "delivery" }).acquired);
	recovery.release("job");
	assert.ok(other.tryAcquire(job).acquired);
	other.bindWorker("job", "delivery", process.pid);
	live.delete(1002);
	assert.equal(recovery.tryAcquire(job).acquired, false);
	live.delete(process.pid);
	assert.ok(recovery.tryAcquire(job).acquired);
	recovery.dispose();
	other.dispose();
});

test("HostLocalSlots enforces host-wide build cap across processes, reaps dead PIDs, and releases cleanly", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shepherd-slots-"));
	const alive = new Set<number>([1001, 1002]);
	const isPidAlive = (pid: number) => alive.has(pid);
	const procA = new HostLocalSlots({ dir, pid: 1001, isPidAlive });
	const procB = new HostLocalSlots({ dir, pid: 1002, isPidAlive });

	try {
		assert.deepEqual(
			procA.tryAcquire({ flowId: "flow-a", prNumber: 73684, projectRoot: "/p/a", step: "implement", limit: 1 }),
			{ acquired: true, slot: 0 },
		);
		// Idempotent re-acquire for same process + flow
		assert.deepEqual(
			procA.tryAcquire({ flowId: "flow-a", prNumber: 73684, projectRoot: "/p/a", step: "implement", limit: 1 }),
			{ acquired: true, slot: 0 },
		);
		// Second process on the same host is blocked while cap = 1
		const blocked = procB.tryAcquire({ flowId: "flow-b", prNumber: 73941, projectRoot: "/p/b", step: "bot_fix", limit: 1 });
		assert.equal(blocked.acquired, false);
		if (!blocked.acquired) {
			assert.equal(blocked.holders.length, 1);
			assert.equal(blocked.holders[0]!.prNumber, 73684);
		}
		// Release frees slot immediately for process B
		procA.release("flow-a");
		assert.deepEqual(
			procB.tryAcquire({ flowId: "flow-b", prNumber: 73941, projectRoot: "/p/b", step: "bot_fix", limit: 1 }),
			{ acquired: true, slot: 0 },
		);
		// Crash of process B is automatically reaped when process A tries to acquire
		alive.delete(1002);
		assert.deepEqual(
			procA.tryAcquire({ flowId: "flow-a2", prNumber: 73685, projectRoot: "/p/a", step: "simplify", limit: 1 }),
			{ acquired: true, slot: 0 },
		);
		// Stale local flow in the same process is also reaped when ledger marks it inactive
		assert.deepEqual(
			procA.tryAcquire({
				flowId: "flow-a3",
				prNumber: 73686,
				projectRoot: "/p/a",
				step: "implement",
				limit: 1,
				isLocalFlowActive: (id) => id !== "flow-a2",
			}),
			{ acquired: true, slot: 0 },
		);
	} finally {
		procA.dispose();
		procB.dispose();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("HostLocalSlots enforces cap under real simultaneous multiprocess contention and rejects recycled PID identities", async () => {
	// 1. Process identity rejects bootId / startTicks mismatch even for a live PID
	const self = captureProcessIdentity();
	assert.equal(isProcessIdentityAlive(self), true);
	if (self.bootId) {
		assert.equal(isProcessIdentityAlive({ ...self, bootId: "00000000-0000-0000-0000-000000000000" }), false);
	}
	if (self.startTicks) {
		assert.equal(isProcessIdentityAlive({ ...self, startTicks: "99999999999999" }), false);
	}

	// 2. Plant a stale dead-PID mutex (aged 10s) and spawn 6 simultaneous OS processes contending for limit=2
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shepherd-slots-mp-"));
	const mutexDir = path.join(dir, ".mutex");
	fs.mkdirSync(mutexDir, { recursive: true });
	fs.writeFileSync(path.join(mutexDir, "owner.json"), JSON.stringify({ pid: 999_999, bootId: "dead-boot", acquiredAt: 1 }));
	const oldDate = new Date(Date.now() - 10_000);
	fs.utimesSync(mutexDir, oldDate, oldDate);
	const logPath = path.join(dir, "events.log");
	const moduleUrl = new URL("../src/flow/local-slots.ts", import.meta.url).href;
	const workerCode = `
		import fs from "node:fs";
		import { HostLocalSlots } from ${JSON.stringify(moduleUrl)};
		const dir = process.argv[1];
		const logPath = process.argv[2];
		const workerId = process.argv[3];
		const slots = new HostLocalSlots({ dir });
		for (let i = 0; i < 4; i++) {
			const flowId = workerId + "-" + i;
			while (true) {
				const res = slots.tryAcquire({ flowId, projectRoot: dir, step: "implement", limit: 2 });
				if (res.acquired) break;
				await new Promise((r) => setTimeout(r, 8));
			}
			fs.appendFileSync(logPath, "+ " + flowId + "\\n");
			await new Promise((r) => setTimeout(r, 20));
			fs.appendFileSync(logPath, "- " + flowId + "\\n");
			slots.release(flowId);
		}
		slots.dispose();
	`;
	try {
		await Promise.all(
			Array.from({ length: 6 }, (_, i) => new Promise<void>((resolve, reject) => {
				const child = spawn(process.execPath, ["--input-type=module", "-e", workerCode, dir, logPath, `w${i}`], {
					stdio: ["ignore", "pipe", "pipe"],
				});
				let stderr = "";
				child.stderr.on("data", (d) => { stderr += String(d); });
				child.on("error", reject);
				child.on("exit", (code) => {
					if (code === 0) resolve();
					else reject(new Error(`worker ${i} exited ${code}: ${stderr}`));
				});
			})),
		);
		const lines = fs.readFileSync(logPath, "utf8").trim().split("\n");
		assert.equal(lines.length, 48);
		let active = 0;
		let peak = 0;
		for (const line of lines) {
			active += line.startsWith("+") ? 1 : -1;
			if (active > peak) peak = active;
			assert.ok(active >= 0 && active <= 2, `Observed illegal concurrency ${active}`);
		}
		assert.equal(peak, 2);
		assert.equal(active, 0);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
