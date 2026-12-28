import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { createEmptyCiTimingStats } from "../src/ci-eta.ts";
import { recordFlowPr, passiveWatches } from "../src/pr-status.ts";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
	fauxProvider,
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { AgentDoc, type ConversationId, type TaskId } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import {
	applyFlowOverrides,
	loadProjectFlowConfig,
	migrateLegacyFlowStoreIfNeeded,
	resolveProjectRoot as resolveFlowProjectRoot,
	resolveStoragePaths,
} from "../src/flow/config.ts";
import {
	appendPendingWorkflowSuites,
	classifyActorKind,
	classifyPrChecks,
	composePrBody,
	countActiveSiblingsInFailedWorkflows,
	createGitHubGateway,
	detectNoIssueOptOutLine,
	extractWorkflowRunId,
	formatGitHubReply,
	truncateDiffStat,
	type ExecFn,
	type GitHubGateway,
	type OpenDraftResult,
	type PrSnapshot,
} from "../src/flow/github.ts";
import {
	buildBotFixPrompt,
	buildHumanFixPrompt,
	buildImplementPrompt,
	buildReviewPrompt,
	buildSimplifyPrompt,
} from "../src/flow/prompts.ts";
import {
	parseBotFixVerdict,
	parseCiTriageVerdict,
	parseRefreshDescriptionVerdict,
	parseReviewVerdict,
	parseSimplifyVerdict,
	parseTriageVerdict,
	sanitizePrDescription,
} from "../src/flow/verdicts.ts";
import { checkPublicGate, ciWait, copilotAction, draftPlan, gateDecision, readyPlan, recoveryPhase } from "../src/flow/policy.ts";
import { deskSelection, deskGate } from "../src/desk.ts";
import { createEmptyWatermark, FlowLedgerDoc, parseModelSpec, type PRDeliveryCheckpoint, type PRDeliveryInput } from "../src/flow/types.ts";
import {
	PrFlowEngine,
	ToolProgressTracker,
	assertNoBlockingWaitCommand,
	deriveLiveActivity,
	formatErrorMessage,
	formatStepCostBreakdown,
} from "../src/flow/engine.ts";
import { scalePollDelayForRateLimit } from "../src/github.ts";
import { buildActiveFlowViews } from "../src/flow/controller.ts";
import { decisionRows } from "../src/decisions.ts";
import { createEmptyStore } from "../src/store.ts";
import { buildWorkspaceView } from "../src/view.ts";

function makeModelsWithFaux() {
	const faux = fauxProvider({
		provider: "faux",
		models: [
			{ id: "writer", reasoning: true, contextWindow: 200_000, maxTokens: 16_000 },
			{ id: "reviewer", reasoning: true, contextWindow: 200_000, maxTokens: 16_000 },
		],
	});
	const models = createModels();
	models.setProvider(faux.provider);
	return { faux, models };
}

function baseSnapshot(overrides: Partial<PrSnapshot> = {}): PrSnapshot {
	return {
		number: 42,
		id: "PR_node_42",
		url: "https://github.com/org/repo/pull/42",
		title: "feat: streaming backup flow",
		state: "OPEN",
		isDraft: true,
		headRefName: "ls/test-flow",
		baseRefName: "main",
		headRepo: "org/repo",
		headRefOid: "sha-1111111",
		mergeable: "MERGEABLE",
		inMergeQueue: false,
		author: "lenaschoenburg",
		requestedReviewers: [],
		checks: [{ name: "build", workflow: "CI", status: "COMPLETED", conclusion: "SUCCESS" }],
		reviews: [],
		threads: [],
		issueComments: [],
		...overrides,
	};
}

function makeInput(worktree: string, overrides: Partial<PRDeliveryInput> = {}): PRDeliveryInput {
	return {
		flowId: "flow-42",
		title: "feat: streaming backup flow",
		task: "Implement feature X with unit tests",
		worktree,
		branch: "ls/test-flow",
		baseBranch: "main",
		defaultBranch: "main",
		repo: "org/repo",
		projectRoot: worktree,
		issueNumber: 71710,
		startPhase: "implement",
		simplify: true,
		maxReviewRounds: 2,
		maxBotFixRounds: 3,
		maxTurnsPerStep: 20,
		pollActiveMs: 30,
		pollQuietMs: 30,
		models: {
			implement: "faux/writer:high",
			simplify: "faux/writer:high",
			review: "faux/reviewer:high",
			describe: "faux/reviewer:high",
			fix: "faux/writer:high",
			triage: "faux/reviewer:high",
		},
		prConfig: {
			labels: ["component/zeebe", "component/backup"],
			projects: ["Distributed Systems"],
			removeProjects: ["Core Features"],
			reviewers: ["reviewer-a"],
			trimAutoReviewers: true,
			copilotReview: "ADAPTIVE",
			issueStatus: { inProgress: "IS_kgAE", inReview: "IS_kgAI", done: "IS_kgAF" },
		},
		ignoreChecks: [{ workflow: "Check Licenses", whenStacked: true }],
		hooks: {},
		...overrides,
	};
}

async function waitForCondition(fn: () => Promise<boolean>, timeoutMs = 8_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await fn()) return;
		await new Promise((r) => setTimeout(r, 25));
	}
	throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe("delivery safety policy", () => {
	const cp: PRDeliveryCheckpoint = { phase: "human_review_loop", seq: 0, reviewRound: 0, botFixRound: 0, watermark: createEmptyWatermark() };

	it("rejects a stale public decision when GitHub moves independently of the local gate", () => {
		const comment = { id: "n", databaseId: 12, author: "sam", actorKind: "human" as const, body: "Why?", createdAt: "now" };
		const thread = { id: "thread", path: "src/a", isResolved: false, isOutdated: false, comments: [comment] };
		const current = baseSnapshot({ threads: [thread] });
		const gate: PRDeliveryCheckpoint = { ...cp, phase: "awaiting_human_decision", watermark: { ...cp.watermark, lastSha: current.headRefOid },
			pendingFeedback: [{ kind: "review_thread", id: "n", author: "sam", body: "Why?", threadId: "thread", commentId: 12 }] };
		const input = makeInput("/tmp");
		checkPublicGate(current, gate, input);
		for (const patch of [{ headRefOid: "new" }, { baseRefName: "next" }, { headRefName: "other" }]) {
			assert.throws(() => checkPublicGate({ ...current, ...patch }, { ...gate, phase: "ready_for_human" }, input), /revision/);
		}
		for (const patch of [{ isResolved: true }, { isOutdated: true }, { comments: [{ ...comment, body: "edited" }] },
			{ comments: [comment, { ...comment, id: "n2", databaseId: 13 }] }]) {
			assert.throws(() => checkPublicGate({ ...current, threads: [{ ...thread, ...patch }] }, gate, input), /target changed/);
		}
	});
	const input = makeInput("/tmp/wt");

	it("#73684/#73926: bot traffic and self replies cannot contribute Ready work on any root", () => {
		for (const actorKind of ["bot", "human"] as const) {
			const root = { id: "root", databaseId: 9, actorKind, body: "review", author: "reviewer", createdAt: "" };
			const snapshot = baseSnapshot({ isDraft: false, issueComments: [{ ...root, actorKind: "bot" }],
				threads: [{ id: "t", isResolved: false, isOutdated: false, path: "file", comments: [root, { ...root, id: "answer", actorKind: "self" }] }] });
			assert.equal(readyPlan(snapshot, cp, input, []).kind, "sleep");
			for (const mergeable of ["MERGEABLE", "UNKNOWN", "CONFLICTING"]) {
				const plan = readyPlan({ ...snapshot, mergeable, checks: [{ name: "CI", status: "COMPLETED", conclusion: "FAILURE" }] }, cp, input, []);
				assert.equal(plan.kind, "fix");
				assert.deepEqual(plan.feedback, []);
				assert.equal(plan.hasConflict, mergeable === "CONFLICTING");
			}
		}
	});

	it("#73808: requires an explicit decision, one real target, a reviewed draft, and no message", () => {
		const item = { id: "c1", kind: "review_thread" as const, commentId: 1, author: "A", body: "why?" };
		const gate: PRDeliveryCheckpoint = { ...cp, phase: "awaiting_human_decision", gateKind: "human_feedback", prNumber: 1, pendingFeedback: [item], pendingDraftReply: "Reviewed" };
		assert.throws(() => gateDecision(gate, {}), /explicit/);
		assert.throws(() => gateDecision(gate, { decision: "reply", message: "" }), /private/);
		for (const patch of [{ pendingDraftReply: "" }, { pendingFeedback: [] }, { pendingFeedback: [item, { ...item, id: "c2" }] },
			{ pendingFeedback: [{ ...item, commentId: undefined }] }, { gateKind: "stuck_or_failed" as const }]) {
			assert.throws(() => gateDecision({ ...gate, ...patch }, { decision: "reply" }), /one target/);
		}
		assert.equal(gateDecision(gate, { decision: "reply" }).decision, "reply");
	});

	it("bounds backoffs by SHA, expires Copilot and derives recovery from the queued step", () => {
		const first = ciWait({ ...cp.watermark, lastSha: "a" }, 200_000);
		const second = ciWait(first.watermark, 200_000);
		const third = ciWait(second.watermark, 200_000);
		assert.deepEqual([first.delay, second.delay, third.delay], [200_000, 300_000, 0]);
		assert.equal(third.watermark.seenFailedSha, "a");
		assert.equal(ciWait({ ...third.watermark, lastSha: "b" }, 100).delay, 100);
		const requested = { ...cp.watermark, copilotRequestedForSha: "a", copilotRequestedAt: 0 };
		assert.equal(copilotAction(requested, 1_799_999), "wait");
		assert.equal(copilotAction(requested, 1_800_000), "timeout");
		assert.equal(recoveryPhase({ ...cp, phase: "wait_local_slot", waitReturnPhase: "bot_review_loop",
			queuedStep: { step: "human_fix", prompt: "", modelSpec: "", readOnly: false, statusLine: "" } }, "implement"), "human_review_loop");
	});

	it("accepts standalone Markdown verdicts but rejects malformed, missing and conflicting values", () => {
		assert.equal(parseCiTriageVerdict("My CI_TRIAGE_VERDICT follows:\n `CI_TRIAGE_VERDICT: CODE_FIX_NEEDED` ").verdict, "CODE_FIX_NEEDED");
		assert.equal(parseBotFixVerdict("**BOT_FIX_VERDICT: FIXED**\nBOT_FIX_VERDICT: FIXED"), "FIXED");
		assert.equal(parseBotFixVerdict("BOT_FIX_VERDICT: WAIT_CI\n`BOT_FIX_VERDICT: FIXED`"), undefined);
		for (const text of ["", "CI_TRIAGE_VERDICT: CODE_FIX_NEEDED_extra", "CI_TRIAGE_VERDICT: WAIT_CI\nCI_TRIAGE_VERDICT: CODE_FIX_NEEDED", "Maybe CI_TRIAGE_VERDICT: CODE_FIX_NEEDED"]) {
			assert.equal(parseCiTriageVerdict(text).verdict, undefined);
		}
	});

	it("rearms a manual same-head rerun but never resets WAIT_CI on pending", () => {
		const snapshot = baseSnapshot({ checks: [{ name: "CI", status: "IN_PROGRESS", conclusion: "" }] });
		const sha = snapshot.headRefOid;
		for (const waitSha of [undefined, sha]) {
			const plan = draftPlan(snapshot, { ...cp, watermark: { ...cp.watermark, seenFailedSha: sha, waitSha } }, input, []);
			assert.equal(plan.watermark.seenFailedSha, waitSha);
		}
	});

	for (const scenario of ["#73658 WAIT_CI", "mixed WAIT_CI", "malformed triage", "failed bot fix", "Copilot rejection", "closed draft", "red Ready", "SIMPLE_NIT cap"]) {
		it(`parks or finishes without runaway work: ${scenario}`, async () => {
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shepherd-safety-"));
			const { faux, models } = makeModelsWithFaux();
			const triage = scenario.includes("triage") || scenario.includes("WAIT_CI");
			const ready = scenario === "red Ready" || scenario === "SIMPLE_NIT cap";
			const copilot = scenario === "Copilot rejection";
			let requests = 0;
			let calls = 0;
			const gateway: GitHubGateway = {
				...createGitHubGateway(async () => assert.fail("Unexpected remote operation")),
				getHeadSha: async () => "sha-1111111",
				requestCopilotReview: async () => { requests++; throw new Error("Not enabled"); },
				pollPrSnapshot: async () => baseSnapshot({
					isDraft: !ready, state: scenario === "closed draft" ? "CLOSED" : "OPEN",
					checks: [{ name: "build", status: "COMPLETED", conclusion: copilot || scenario === "SIMPLE_NIT cap" ? "SUCCESS" : "FAILURE" }],
					issueComments: scenario === "failed bot fix" || scenario === "SIMPLE_NIT cap" ? [{
						id: calls >= 2 && ready ? "second" : "first", databaseId: 1, body: "Please correct this typo", author: "reviewer",
						actorKind: ready ? "human" : "bot", createdAt: "",
					}] : [],
				}),
			};
			faux.setResponses(Array.from({ length: 5 }, () => async () => {
				calls++;
				if (scenario === "mixed WAIT_CI" && calls === 2) return fauxAssistantMessage("CI_TRIAGE_VERDICT: CODE_FIX_NEEDED");
				if (scenario === "mixed WAIT_CI" && calls === 3) return fauxAssistantMessage("BOT_FIX_VERDICT: WAIT_CI");
				if (scenario.includes("WAIT_CI")) return fauxAssistantMessage("CI_TRIAGE_VERDICT: WAIT_CI");
				if (scenario === "SIMPLE_NIT cap" && calls % 2) return fauxAssistantMessage("TRIAGE_CLASSIFICATION: SIMPLE_NIT");
				return fauxAssistantMessage("No verdict");
			}));
			const eng = await PrFlowEngine.open({ storage: await openNodeSqliteStorage(path.join(dir, "flows.sqlite")), projectRoot: dir, models, gateway, startScheduling: true });
			try {
				const spec = makeInput(dir, { startPhase: "bot_review_loop", prNumber: 42, maxBotFixRounds: 1, pollQuietMs: 20, pollActiveMs: 20 });
				spec.prConfig.copilotReview = copilot ? "ADAPTIVE" : false;
				if (triage) spec.models.ciTriage = "faux/reviewer:low";
				const flow = await eng.startFlow(spec);
				const expected = scenario === "closed draft" ? "aborted" : "awaiting_human_decision";
				await waitForCondition(async () => (await eng.snapshotLedger()).flows[flow.flowId]?.phase === expected);
				const ledger = await eng.snapshotLedger();
				const parked = ledger.flows[flow.flowId]!;
				assert.equal(requests, copilot ? 3 : 0);
				const expectedCalls = copilot || expected === "aborted" ? 0
					: scenario === "mixed WAIT_CI" ? 4
					: scenario.includes("WAIT_CI") || scenario === "SIMPLE_NIT cap" ? 3 : 1;
				assert.equal(calls, expectedCalls);
				if (parked.lastConversationId) {
					const agent = await eng.harness.snapshot(AgentDoc, parked.lastConversationId as ConversationId, BACKGROUND_CONTEXT);
					assert.equal(agent?.maxTurns, 20);
				}
				if (expected === "aborted") return;
				const task = await eng.harness.getTask(flow.taskId as TaskId, BACKGROUND_CONTEXT);
				assert.equal(task?.state.status, "sleeping");
				const checkpoint = task.state.checkpoint as PRDeliveryCheckpoint;
				if (scenario.includes("WAIT_CI")) {
					assert.equal(checkpoint.watermark.seenFailedSha, "sha-1111111");
					assert.equal(checkpoint.watermark.waitCount, 3);
					assert.equal(checkpoint.botFixRound, scenario === "mixed WAIT_CI" ? 1 : 0);
				}
				if (scenario === "red Ready") assert.match(parked.statusLine, /CI still failing/);
				if (scenario === "SIMPLE_NIT cap") assert.match(parked.statusLine, /auto-fix cap/);
				if (scenario === "failed bot fix") {
					assert.equal(checkpoint.pendingFeedback?.[0]?.id, "first");
					assert.deepEqual(checkpoint.watermark.seenIssueCommentIds, []);
					assert.equal(checkpoint.botFixRound, 1);
				}
			} finally { await eng.close(); fs.rmSync(dir, { recursive: true, force: true }); }
		});
	}
});

describe("pure helpers & config", () => {
	it("parses model specs cleanly", () => {
		assert.deepEqual(parseModelSpec("github-copilot/gpt-6.3-astra:high"), {
			provider: "github-copilot",
			modelId: "gpt-6.3-astra",
			thinkingLevel: "high",
		});
		assert.deepEqual(parseModelSpec("github-copilot/claude-opus-5.5"), {
			provider: "github-copilot",
			modelId: "claude-opus-5.5",
			thinkingLevel: "high",
		});
		assert.throws(() => parseModelSpec("bare-model"));
	});

	it("classifies checks ignoring CANCELLED/whenStacked, deduplicating reruns, and honoring truncated PENDING rollup", () => {
		const rules = [{ workflow: "Check Licenses", whenStacked: true }];
		const checks = [
			{ name: "Check Licenses", workflow: "Check Licenses", status: "COMPLETED", conclusion: "FAILURE", timestamp: "2026-12-14T10:00:00Z" },
			{ name: "Unit Tests", workflow: "CI", status: "COMPLETED", conclusion: "SUCCESS", timestamp: "2026-12-14T10:00:00Z" },
			{ name: "Flaky Cancelled", workflow: "CI", status: "COMPLETED", conclusion: "CANCELLED", timestamp: "2026-12-14T10:00:00Z" },
		];
		assert.equal(classifyPrChecks(checks, true, rules).state, "success");
		assert.equal(classifyPrChecks(checks, false, rules).state, "failure");

		// Newer IN_PROGRESS rerun must keep checks pending even if older run passed
		const rerun = [
			{ name: "Java Checks", workflow: "CI", status: "COMPLETED", conclusion: "SUCCESS", timestamp: "2026-12-14T10:00:00Z" },
			{ name: "Java Checks", workflow: "CI", status: "IN_PROGRESS", conclusion: "", timestamp: "2026-12-14T10:05:00Z" },
		];
		assert.equal(classifyPrChecks(rerun, false, []).state, "pending");

		// Truncated pagination with PENDING rollup must stay pending
		assert.equal(
			classifyPrChecks(
				[{ name: "Fast Check", workflow: "CI", status: "COMPLETED", conclusion: "SUCCESS" }],
				false,
				[],
				{ rollupState: "PENDING", checksTruncated: true },
			).state,
			"pending",
		);
	});

	it("truncates huge diff stats to <=30 lines while preserving the summary line", () => {
		const manyFiles = Array.from({ length: 80 }, (_, i) => ` file-${i}.java | 10 +++++-----`);
		manyFiles.push(" 80 files changed, 400 insertions(+), 400 deletions(-)");
		const capped = truncateDiffStat(manyFiles.join("\n"), 30);
		const lines = capped.split("\n");
		assert.equal(lines.length, 30);
		assert.ok(lines[28]!.includes("52 more file(s) omitted"));
		assert.equal(lines[29], " 80 files changed, 400 insertions(+), 400 deletions(-)");
	});

	it("strips backticks around bare commit SHAs for GitHub auto-linking", () => {
		assert.equal(formatGitHubReply("Fixed in `abc1234` and `deadbeef0123` (kept `fooBar`!)."), "Fixed in abc1234 and deadbeef0123 (kept `fooBar`!).");
	});

	it("classifies bot, self, and human actors accurately", () => {
		assert.equal(classifyActorKind("copilot-pull-request-reviewer", "Bot", "lena"), "bot");
		assert.equal(classifyActorKind("github-actions[bot]", "User", "lena"), "bot");
		assert.equal(classifyActorKind("Lena", "User", "lena"), "self");
		assert.equal(classifyActorKind("colleague", "User", "lena"), "human");
	});

	it("parses verdicts conservatively (missing review marker defaults to NEEDS_CHANGES, missing triage defaults to SUBSTANTIAL)", () => {
		assert.equal(parseSimplifyVerdict("Cut 40 lines.\nSIMPLIFY_VERDICT: UPDATED").verdict, "UPDATED");
		assert.equal(parseSimplifyVerdict("Clean.\nSIMPLIFY_VERDICT: NO_CUTS").verdict, "NO_CUTS");
		assert.equal(parseReviewVerdict("Looks solid.\nREVIEW_VERDICT: HAPPY").verdict, "HAPPY");
		assert.equal(parseReviewVerdict("No marker here").verdict, "NEEDS_CHANGES");
		assert.equal(parseReviewVerdict("REVIEW_VERDICT: HAPPY\nREVIEW_VERDICT: NEEDS_CHANGES").verdict, "NEEDS_CHANGES");
		assert.equal(parseTriageVerdict("TRIAGE_CLASSIFICATION: SIMPLE_NIT\nTRIAGE_SUMMARY:\nTypo\nDRAFT_REPLY:\nFixed").classification, "SIMPLE_NIT");
		assert.equal(parseTriageVerdict("Unclear prose").classification, "SUBSTANTIAL");
		assert.equal(
			sanitizePrDescription("## Description\n\nClean summary.\nSIMPLIFY_VERDICT: UPDATED\n\n## Related issues\nRelates to #1"),
			"Clean summary.",
		);
		assert.equal(parseRefreshDescriptionVerdict("PR_DESCRIPTION_STATUS: UNCHANGED").status, "UNCHANGED");
		const updated = parseRefreshDescriptionVerdict("PR_DESCRIPTION_STATUS: UPDATED\n\nRefreshed summary for reviewers.");
		assert.equal(updated.status, "UPDATED");
		assert.equal(updated.description, "Refreshed summary for reviewers.");
		assert.ok(composePrBody("Fix bug", "title", 73303, true).includes("Closes #73303"));
		assert.ok(composePrBody("Part 1", "title", 73303, false).includes("Relates to #73303"));
	});

	it("derives live tool, output tail, generating snippet, and cost from LiveDoc state", () => {
		const toolAct = deriveLiveActivity({
			flowId: "f1",
			conversationId: 2,
			usageCostUsd: 0.42,
			callArgs: new Map([["call-1", "./gradlew :zeebe:backup:test"]]),
			live: {
				run: { taskId: 1 as never, inputs: [], turns: 7 },
				tools: [
					{
						callId: "call-1",
						name: "bash",
						status: "running",
						output: "> Task :zeebe:backup:compileJava\n> Task :zeebe:backup:test PASSED\n",
					},
				],
			},
		});
		assert.equal(toolAct.state, "tools");
		assert.equal(toolAct.turns, 7);
		assert.equal(toolAct.liveCostUsd, 0.42);
		assert.equal(toolAct.summary, "bash(./gradlew :zeebe:backup:test)");
		assert.equal(toolAct.toolOutputTail, "> Task :zeebe:backup:test PASSED");

		const genAct = deriveLiveActivity({
			flowId: "f1",
			conversationId: 2,
			usageCostUsd: 0.15,
			callArgs: new Map(),
			live: {
				run: { taskId: 1 as never, inputs: [], turns: 2 },
				generation: {
					attempt: 1,
					message: {
						role: "assistant",
						content: [{ type: "text", text: "Updating SnapshotUploader to handle concurrent retries cleanly." }],
					} as never,
				},
			},
		});
		assert.equal(genAct.state, "generating");
		assert.ok(genAct.summary.includes("Updating SnapshotUploader"));
	});

	it("inherits repo and ignoreChecks from .shepherd.json and merges .pr-flow.json + overrides", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-flow-cfg-"));
		try {
			fs.writeFileSync(
				path.join(dir, ".shepherd.json"),
				JSON.stringify({ repo: "camunda/camunda", ignoreChecks: [{ workflow: "Check Licenses", whenStacked: true }] }),
			);
			fs.writeFileSync(
				path.join(dir, ".pr-flow.json"),
				JSON.stringify({
					pr: {
						labels: ["component/backup"],
						projects: ["Distributed Systems"],
						reviewers: ["alice"],
						trimAutoReviewers: true,
					},
				}),
			);
			const cfg = loadProjectFlowConfig(dir);
			assert.equal(cfg.repo, "camunda/camunda");
			assert.equal(cfg.ignoreChecks.length, 1);
			assert.deepEqual(cfg.pr.reviewers, ["alice"]);
			const merged = applyFlowOverrides(cfg, { reviewers: ["bob"], simplify: false });
			assert.deepEqual(merged.pr.reviewers, ["bob"]);
			assert.equal(merged.simplify, false);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("layers nested .shepherd.json flow configs outermost -> innermost with full overwrite, null-clear, and repo-switch isolation", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pr-flow-nested-"));
		const hostPath = path.join(root, "host.json");
		const parentDir = path.join(root, "workspace");
		const childDir = path.join(parentDir, "feature");
		const worktreeDir = path.join(childDir, "wt");
		const otherRepoDir = path.join(parentDir, "other-repo");
		try {
			fs.mkdirSync(worktreeDir, { recursive: true });
			fs.mkdirSync(otherRepoDir, { recursive: true });
			fs.writeFileSync(hostPath, JSON.stringify({ maxConcurrentLocalSteps: 3, env: { JAVA_HOME: "/opt/java-25" } }));

			fs.writeFileSync(
				path.join(parentDir, ".shepherd.json"),
				JSON.stringify({
					repo: "camunda/camunda",
					ignoreChecks: [{ namePrefix: "license/snyk" }, { namePrefix: "utils-get-snapshot-docker-tag" }],
					flow: {
						maxReviewRounds: 4,
						ignoreChecks: [{ workflow: "Old Flow Only" }],
						models: { implement: "provider/parent-impl", review: "provider/parent-review" },
						hooks: { afterOpenDraft: "echo draft", beforeReady: "echo ready" },
						env: { PARENT_VAR: "1", OVERRIDE_ME: "old" },
						pr: {
							labels: ["component/zeebe"],
							projects: ["Distributed Systems"],
							trimAutoReviewers: true,
							copilotReview: "ADAPTIVE",
							issueStatus: { inProgress: "IS_A", inReview: "IS_B", done: "IS_C" },
						},
					},
				}),
			);

			// Child overwrites top-level ignoreChecks (must also override parent flow.ignoreChecks),
			// overrides models/pr/env/hooks, and clears selected inherited keys with null.
			fs.writeFileSync(
				path.join(childDir, ".shepherd.json"),
				JSON.stringify({
					ignoreChecks: [{ namePrefix: "custom-only" }],
					flow: {
						maxReviewRounds: 2,
						models: { review: "provider/child-review" },
						hooks: { beforeReady: null },
						env: { PARENT_VAR: null, OVERRIDE_ME: "new" },
						pr: {
							labels: ["component/backup"],
							trimAutoReviewers: false,
							copilotReview: false,
							issueStatus: { done: null },
						},
					},
				}),
			);

			assert.equal(resolveFlowProjectRoot(worktreeDir), childDir);
			const cfg = loadProjectFlowConfig(childDir, { hostConfigPath: hostPath });
			assert.equal(cfg.repo, "camunda/camunda");
			assert.equal(cfg.maxReviewRounds, 2);
			assert.equal(cfg.maxConcurrentLocalSteps, 3);
			assert.deepEqual(cfg.ignoreChecks, [{ namePrefix: "custom-only" }]);
			assert.equal(cfg.models.implement, "provider/parent-impl");
			assert.equal(cfg.models.review, "provider/child-review");
			assert.deepEqual(cfg.hooks, { afterOpenDraft: "echo draft" });
			assert.deepEqual(cfg.env, { JAVA_HOME: "/opt/java-25", OVERRIDE_ME: "new" });
			assert.deepEqual(cfg.pr.labels, ["component/backup"]);
			assert.deepEqual(cfg.pr.projects, ["Distributed Systems"]);
			assert.equal(cfg.pr.trimAutoReviewers, false);
			assert.equal(cfg.pr.copilotReview, false);
			assert.deepEqual(cfg.pr.issueStatus, { inProgress: "IS_A", inReview: "IS_B" });

			// Switching repo in nested config clears parent repo-scoped pr/ignoreChecks while keeping generic models
			fs.writeFileSync(
				path.join(otherRepoDir, ".shepherd.json"),
				JSON.stringify({ repo: "lenaschoenburg/pi-shepherd" }),
			);
			const other = loadProjectFlowConfig(otherRepoDir, { hostConfigPath: hostPath });
			assert.equal(other.repo, "lenaschoenburg/pi-shepherd");
			assert.deepEqual(other.ignoreChecks, []);
			assert.deepEqual(other.pr.labels, []);
			assert.deepEqual(other.pr.projects, []);
			assert.deepEqual(other.pr.issueStatus, {});
			assert.equal(other.models.implement, "provider/parent-impl");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("durable PRDeliveryTask end-to-end lifecycle with SQLite crash/reopen", () => {
	it("reopens 11 simultaneous 081bdd6 v1 sleepers, including a live ask_coordinator tool, without re-submission", async () => {
		const { Harness, createRegistry, configure, defineExtension, defineTask, defineTool, SubmissionSettled } = await import("@earendil-works/pi-durable");
		const { obj, str } = await import("@earendil-works/pi-schema");
		const { ControlSignal, GateDecisionSignal, HelpAnswerSignal } = await import("../src/flow/types.ts");
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shepherd-v1-"));
		const db = path.join(dir, "legacy.flows.sqlite");
		const { models, faux } = makeModelsWithFaux();
		const ctx = BACKGROUND_CONTEXT;
		const phases = ["bot_review_loop", "human_review_loop", "awaiting_ready_ack", "awaiting_human_decision", "wait_local_slot", "paused",
			"bot_review_loop:2", "human_review_loop:2", "paused:2", "awaiting_ready_ack:2", "wait_agent"];
		let turns = 0;
		faux.setResponses([
			async () => {
				turns++;
				return fauxAssistantMessage([fauxToolCall("ask_coordinator", { question: "Continue?" })], { stopReason: "toolUse" });
			},
			async conversation => {
				turns++;
				assert.match(JSON.stringify(conversation.messages), /Already handled/);
				return fauxAssistantMessage("TRIAGE_CLASSIFICATION: NO_ACTION");
			},
		]);
		const bridge = defineExtension({ name: "pr-flow-coordinator-bridge", tools: [defineTool({
			name: "ask_coordinator", description: "v1 parked question", parameters: obj({ question: str() }), replay: "safe",
			async execute(args, api, context) {
				await api.commit(async tx => {
					const flow = (await tx.doc(FlowLedgerDoc)).flows.wait_agent!;
					flow.pendingAttention = { id: "help", kind: "ask_coordinator", flowId: "wait_agent", phase: "human_triage",
						targetTaskId: Number(api.taskId), summary: args.question, askedAt: 1 };
				}, context);
				return { kind: "sleep", signals: [HelpAnswerSignal.key("answer")], checkpoint: { flowId: "wait_agent", phase: "human_triage" } };
			},
		})] });
		// Independent v1 producer: do not use the current task's initial() or checkpoint helpers.
		const legacy = defineTask<PRDeliveryInput, { phase: string }, void>({
			abort: async () => assert.fail("unexpected abort"),
			name: "pr_flow.delivery", version: 1, initial: () => ({ phase: "seed" }),
			phases: {
				...Object.fromEntries(phases.map(p => [p.split(":")[0], () => assert.fail("fixture woke before reload")])),
				seed: async (task, runtime, context) => {
					const { flowId, prNumber, worktree, repo, branch, title, baseBranch } = task.input;
					const phase = flowId.split(":")[0]!;
					const gate = phase.startsWith("awaiting");
					let conversationId: ConversationId | undefined;
					if (phase === "wait_agent") {
						await runtime.commit(async tx => {
							const child = await tx.createConversation({ ownership: { kind: "task", taskId: task.id } });
							conversationId = child.id;
							await configure(tx, child.id, { model: { provider: "faux", modelId: "reviewer" }, cwd: dir, extensions: [bridge], instructions: "[pr-flow:wait_agent:human_triage]" });
							return undefined;
						}, context);
						await runtime.memo("conv.7", Number(conversationId), context);
						const child = await runtime.conversation(conversationId!, context);
						await child!.submit({ type: "input", content: "Triage", requestId: "pr-flow-wait_agent-step-7", notify: { taskId: task.id, key: "sub-7" } }, context);
					}
					await runtime.commit(async tx => {
						const ledger = await tx.doc(FlowLedgerDoc);
						ledger.flows[flowId] = { flowId, taskId: Number(task.id), phase, prNumber, worktree, repo, branch, title, baseBranch,
							...(conversationId ? { phase: "human_triage", activeConversationId: Number(conversationId), lastConversationId: Number(conversationId) } : {}),
							controlKey: "ctl-7", reviewRound: 0, botFixRound: 0, totalCostUsd: 0, createdAt: 1, updatedAt: 1, statusLine: phase,
							...(gate ? { gateKey: "gate-7", pendingAttention: { id: "gate-7", flowId, phase, askedAt: 1, summary: "v1", kind: phase === "awaiting_ready_ack" ? "ready_for_human_gate" : "stuck_or_failed" } } : {}) };
						return { status: "sleeping", signals: [ControlSignal.key("ctl-7"), ...(gate ? [GateDecisionSignal.key("gate-7")] : []), ...(conversationId ? [SubmissionSettled.key("sub-7")] : [])],
							checkpoint: { phase, seq: 7, prNumber, reviewRound: 0, botFixRound: 0,
								...(conversationId ? { waitConversationId: conversationId, waitStep: "human_triage", waitSignalKey: "sub-7", waitStartedAt: 1, waitModel: "faux/reviewer:high" } : {}),
								watermark: { seenReviewIds: [], seenCommentIds: [], seenIssueCommentIds: [] },
								...(phase === "paused" ? { resumePhase: "human_review_loop" } : {}),
								...(phase === "awaiting_human_decision" ? { pendingRetryPhase: "human_review_loop", pendingError: "v1" } : {}),
								...(phase === "wait_local_slot" ? { queuedStep: { step: "bot_fix", readOnly: false, prompt: "v1", statusLine: "queued", modelSpec: "faux/writer:high", returnPhase: "bot_review_loop" } } : {}) } };
					}, context);
				},
			},
		});
		const registry = createRegistry();
		registry.install(bridge);
		registry.install(defineExtension({ name: "pr-flow-workflow", tasks: [legacy] }));
		const old = await Harness.open(await openNodeSqliteStorage(db), { registry, models }, ctx);
		const root = await old.root(ctx);
		for (const [i, flowId] of phases.entries()) {
			await root.commit(tx => tx.createTask(legacy, makeInput(path.join(dir, flowId), { flowId, prNumber: i + 1 }), { ownership: { kind: "conversation" } }), ctx);
		}
		old.resume();
		await waitForCondition(async () => {
			const flows = (await old.snapshot(FlowLedgerDoc, ctx))?.flows;
			return !!flows && Object.keys(flows).length === 11 && flows.wait_agent?.pendingAttention?.kind === "ask_coordinator";
		});
		const firstConversation = (await old.snapshot(FlowLedgerDoc, ctx))!.flows.wait_agent!.activeConversationId;
		await old.close(ctx);
		const gateway: GitHubGateway = {
			...createGitHubGateway(async () => assert.fail("unexpected GitHub request")),
			pollPrSnapshot: async (_repo, number) => baseSnapshot({ number, state: "MERGED" }),
			markPrReady: async () => ({ notes: [] }), setIssueStatus: async () => {},
		};
		const eng = await PrFlowEngine.open({ storage: await openNodeSqliteStorage(db), projectRoot: dir, models, gateway, startScheduling: true });
		try {
			assert.equal(Object.keys((await eng.snapshotLedger()).flows).length, 11);
			assert.equal(turns, 1);
			for (const flowId of phases) {
				const flow = (await eng.snapshotLedger()).flows[flowId]!;
				const { menu } = await eng.inspectProgress(flow, true);
				if (flowId === "paused" || flowId === "wait_local_slot") {
					const action = flowId === "paused" ? "resume" : "pause";
					assert.deepEqual(menu?.choices, [action]);
					assert.equal((await eng.inspectProgress({ ...flow, controlKey: undefined }, true)).menu, undefined);
					await eng.submitAction(menu!, { action }, () => true);
					continue;
				}
				if (flowId === "wait_agent") await eng.replyFlow({ flowId, message: "Already handled" });
				else if (flowId.startsWith("awaiting")) await eng.replyFlow({ flowId, decision: flowId.startsWith("awaiting_ready_ack") ? "approve" : "retry" });
				else await eng.controlFlow({ flowId, command: flowId.startsWith("paused") ? "resume" : "pause" });
			}
			await waitForCondition(async () => {
				const { flows } = await eng.snapshotLedger();
				return phases.every(p => flows[p].phase === (p.startsWith("awaiting") || p.startsWith("paused") || p === "wait_agent" ? "done" : "paused"));
			});
			// A merged PR must not launch the old queued writer on resume.
			await eng.controlFlow({ flowId: "wait_local_slot", command: "resume" });
			await waitForCondition(async () => (await eng.snapshotLedger()).flows.wait_local_slot?.phase === "done");
			for (const f of Object.values((await eng.snapshotLedger()).flows)) {
				assert.equal(f.lastConversationId, f.flowId === "wait_agent" ? firstConversation : undefined);
			}
			assert.equal(turns, 2);
		} finally {
			await eng.close();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
	it("runs implement (with parked ask_coordinator surviving restart) -> simplify/review loop -> open_draft -> bot loop -> Ready gate (surviving restart) -> human triage (nit + parked substantial) -> merge", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-flow-e2e-"));
		const dbPath = path.join(tmpDir, "flow.sqlite");
		const { faux, models } = makeModelsWithFaux();

		const calls = {
			openedDraft: 0,
			openedDraftSummary: "",
			updatedPrBodies: [] as string[],
			requestedCopilot: [] as string[],
			markedReady: 0,
			markedReadyReviewers: [] as string[],
			reviewReplies: [] as Array<{ commentId: number; body: string }>,
			issueStatusUpdates: [] as Array<{ issue: number; status: string }>,
		};

		const mutations: string[] = [];
		let currentHeadSha = "sha-1111111";
		let currentSnapshot = baseSnapshot({
			checks: [{ name: "CI", workflow: "CI", status: "IN_PROGRESS", conclusion: "" }],
		});
		let pollCount = 0;

		const gateway: GitHubGateway = {
			async pushBranch(_dir, _branch, update) {
				assert.deepEqual(update, { head: "sha-2222222", lease: "sha-1111111" });
				mutations.push("push");
				currentSnapshot.headRefOid = currentHeadSha;
			},
			async getHeadSha() {
				return currentHeadSha;
			},
			async getDiffStat() {
				return " 2 files changed, 80 insertions(+), 30 deletions(-)";
			},
			async getCommitLog() {
				return "- abc1234 feat: use LogId cleanly";
			},
			async openDraftPr(params): Promise<OpenDraftResult> {
				calls.openedDraft++;
				calls.openedDraftSummary = params.summary;
				return {
					number: 42,
					url: "https://github.com/org/repo/pull/42",
					nodeId: "PR_node_42",
					reused: false,
					notes: [],
				};
			},
			async updatePrBody(_repo, _pr, body) {
				calls.updatedPrBodies.push(body);
			},
			async pollPrSnapshot() {
				pollCount++;
				return currentSnapshot;
			},
			async requestCopilotReview(prNodeId, effort) {
				calls.requestedCopilot.push(`${prNodeId}:${effort}`);
				// Next poll: Copilot submitted review with one bot thread
				currentSnapshot = baseSnapshot({
					reviews: [
						{
							id: "rev-copilot-1",
							author: "copilot-pull-request-reviewer",
							actorKind: "bot",
							state: "COMMENTED",
							body: "1 suggestion",
							commitOid: "sha-1111111",
						},
					],
					threads: [
						{
							id: "thread-bot-1",
							isResolved: false,
							isOutdated: false,
							path: "src/Foo.java",
							line: 12,
							comments: [
								{
									id: "c-bot-1",
									databaseId: 9001,
									author: "copilot-pull-request-reviewer",
									actorKind: "bot",
									body: "Consider checking null here.",
									createdAt: "2026-12-14T18:00:00Z",
								},
							],
						},
					],
				});
			},
			async markPrReady(params) {
				calls.markedReady++;
				calls.markedReadyReviewers = [...params.prConfig.reviewers];
				currentSnapshot = baseSnapshot({ isDraft: false });
				return { notes: ["Marked PR #42 ready"] };
			},
			async replyToReviewComment(_repo, _pr, commentId, body) {
				if (commentId === 9001) {
					mutations.push("bot reply");
					return "bot-reply";
				}
				calls.reviewReplies.push({ commentId, body: formatGitHubReply(body) });
				return "reply-node";
			},
			async replyToIssueComment() {},
			async resolveReviewThread(id) {
				assert.equal(id, "thread-bot-1");
				mutations.push("resolve");
				currentSnapshot.threads[0]!.isResolved = true;
			},
			async setIssueStatus(_repo, issue, status) {
				calls.issueStatusUpdates.push({ issue, status });
			},
			async runHook() {},
		};

		// Script every LLM turn across the entire lifecycle:
		faux.setResponses([
			// 1. implement turn 1: calls ask_coordinator -> PARKS!
			fauxAssistantMessage(
				[
					fauxText("Checking requirement..."),
					fauxToolCall("ask_coordinator", {
						question: "Should we use LogId or clusterId?",
						context: "Both appear in older docs.",
					}),
				],
				{ stopReason: "toolUse" },
			),
			// 2. implement turn 2 (after Coordinator replies across SQLite restart!):
			fauxAssistantMessage("Implemented with LogId and added unit tests."),
			// 3. simplify round 1
			fauxAssistantMessage("Cut 30 lines of wrapper boilerplate.\nSIMPLIFY_VERDICT: UPDATED"),
			// 4. review round 1 -> requests 1 real fix
			fauxAssistantMessage("Found missing bounds check on empty list.\nREVIEW_VERDICT: NEEDS_CHANGES"),
			// 5. simplify round 2 -> addresses reviewer finding
			fauxAssistantMessage("Added bounds check and regression test.\nSIMPLIFY_VERDICT: UPDATED"),
			// 6. review round 2 -> HAPPY!
			fauxAssistantMessage("Delta looks clean and invariant holds.\nREVIEW_VERDICT: HAPPY"),
			// 6b. describe_draft (dedicated PR description agent)
			fauxAssistantMessage("Switches backup tracking to LogId so multi-cluster restores don't collide."),
			// 7. The writer commits locally and stages a reply. Only the executor touches GitHub.
			fauxAssistantMessage([fauxToolCall("stage_pr_reply", { commentId: 9001, body: "Fixed in abc1234", resolve: true })], { stopReason: "toolUse" }),
			async () => {
				assert.deepEqual(mutations, []);
				currentHeadSha = "sha-2222222";
				return fauxAssistantMessage("Fixed Copilot null check in abc1234 and resolved thread.\nBOT_FIX_VERDICT: FIXED");
			},
			// 7b. describe_ready (triggered because bot_fix pushed new SHA sha-2222222!)
			fauxAssistantMessage(
				"PR_DESCRIPTION_STATUS: UPDATED\n\nSwitches backup tracking to LogId and guards against null metadata during replay.",
			),
			// 8. human_triage (item 1: SIMPLE_NIT)
			fauxAssistantMessage("TRIAGE_CLASSIFICATION: SIMPLE_NIT\nTRIAGE_SUMMARY:\nTypo in Javadoc.\nDRAFT_REPLY:\nFixed typo in def5678."),
			// 9. human_fix (fixes nit)
			async () => {
				// Now simulate human leaving a substantial architectural comment
				currentSnapshot = baseSnapshot({
					isDraft: false,
					threads: [
						{
							id: "thread-human-2",
							isResolved: false,
							isOutdated: false,
							path: "src/Bar.java",
							line: 44,
							comments: [
								{
									id: "c-human-2",
									databaseId: 9009,
									author: "senior-reviewer",
									actorKind: "human",
									body: "Why store this outside RocksDB instead of inside ExportersState?",
									createdAt: "2026-12-14T18:10:00Z",
								},
							],
						},
					],
				});
				return fauxAssistantMessage("Fixed Javadoc typo in def5678.");
			},
			// 10. human_triage (item 2: SUBSTANTIAL -> parks without posting!)
			fauxAssistantMessage(
				"TRIAGE_CLASSIFICATION: SUBSTANTIAL\nTRIAGE_SUMMARY:\nReviewer asks why state is stored outside RocksDB.\nDRAFT_REPLY:\nStoring it outside RocksDB keeps snapshots portable across nodes (`abc1234`).",
			),
		]);

		try {
			// --- Session 1: start flow, wait for ask_coordinator park ---
			const storage1 = await openNodeSqliteStorage(dbPath);
			const eng1 = await PrFlowEngine.open({
				storage: storage1,
				projectRoot: tmpDir,
				models,
				gateway,
				startScheduling: true,
			});

			await eng1.startFlow(makeInput(tmpDir));

			// Guard: second active flow on same worktree must be rejected
			await assert.rejects(
				() => eng1.startFlow(makeInput(tmpDir, { flowId: "flow-conflict" })),
				/already owned by active flow/,
			);

			await waitForCondition(async () => {
				const l = await eng1.snapshotLedger();
				return l.flows["flow-42"]?.pendingAttention?.kind === "ask_coordinator";
			});

			const notif1 = await eng1.takeNextUndeliveredNotification();
			await assert.rejects(eng1.controlFlow({ flowId: "flow-42", command: "resume" }), /paused/);
			assert.ok(notif1?.message.includes("Should we use LogId or clusterId?"));

			// SIMULATE CRASH / /reload MID-TOOL-CALL!
			await eng1.close();

			// --- Session 2: reopen SQLite, answer ask_coordinator, run through Ready-for-Human gate ---
			const storage2 = await openNodeSqliteStorage(dbPath);
			const eng2 = await PrFlowEngine.open({
				storage: storage2,
				projectRoot: tmpDir,
				models,
				gateway,
				startScheduling: true,
			});

			const question = (await eng2.inspectProgress((await eng2.snapshotLedger()).flows["flow-42"]!, true)).menu;
			assert.deepEqual(question?.choices, ["answer"]);
			await eng2.submitAction(question!, { action: "answer", message: "Always use LogId." }, () => true);

			// Wait until Draft PR is opened and bot_review_loop polls CI pending once (requesting Copilot in parallel!), then turn CI green!
			await waitForCondition(async () => calls.openedDraft === 1 && pollCount >= 1);
			currentSnapshot = baseSnapshot({
				reviews: currentSnapshot.reviews,
				threads: currentSnapshot.threads,
			});

			await waitForCondition(async () => {
				const l = await eng2.snapshotLedger();
				return l.flows["flow-42"]?.phase === "awaiting_ready_ack";
			});

			assert.equal(calls.openedDraft, 1);
			assert.equal(
				calls.openedDraftSummary,
				"Switches backup tracking to LogId so multi-cluster restores don't collide.",
			);
			assert.ok(!calls.openedDraftSummary.includes("SIMPLIFY_VERDICT"), "must never leak verdict markers into PR body");
			assert.deepEqual(mutations, ["push", "bot reply", "resolve"]);
			assert.equal(calls.updatedPrBodies.length, 1, "must refresh PR body when bot_fix pushed new commits");
			assert.ok(calls.updatedPrBodies[0]!.includes("guards against null metadata during replay"));
			assert.deepEqual(calls.requestedCopilot, ["PR_node_42:ADAPTIVE"]);
			assert.equal(calls.markedReady, 0, "MUST NOT mark ready before explicit human gate approval");

			// SIMULATE SECOND RESTART WHILE PARKED AT READY GATE!
			await eng2.close();

			// --- Session 3: reopen SQLite, approve Ready gate, exercise human nit + substantial escalation + merge ---
			const storage3 = await openNodeSqliteStorage(dbPath);
			const eng3 = await PrFlowEngine.open({
				storage: storage3,
				projectRoot: tmpDir,
				models,
				gateway,
				startScheduling: true,
			});

			const readyDetails = await eng3.inspectProgress((await eng3.snapshotLedger()).flows["flow-42"]!, true);
			assert.match(readyDetails.progress.join("\n"), /Reviewers:/);
			assert.equal(calls.markedReady, 0, "inspecting a restored gate must not approve it");
			await assert.rejects(eng3.replyFlow({ flowId: "flow-42", message: "needs revisions" }), /explicit/);
			await assert.rejects(eng3.replyFlow({ flowId: "flow-42", decision: "reply" }), /Ready requires/);
			assert.deepEqual(readyDetails.menu?.choices, ["approve", "revise"]);
			assert.deepEqual(readyDetails.menu?.reviewers, ["reviewer-a"]);
			assert.equal((await eng3.inspectProgress((await eng3.snapshotLedger()).flows["flow-42"]!, false)).menu, undefined);
			await assert.rejects(eng3.submitAction(readyDetails.menu!, { action: "reply" }, () => true), /Re-inspect/);
			await eng3.submitAction(readyDetails.menu!, { action: "approve", reviewers: ["override-reviewer"] }, () => true);

			await waitForCondition(async () => calls.markedReady === 1);
			assert.deepEqual(calls.markedReadyReviewers, ["override-reviewer"]);

			// Inject a simple human nit first
			currentSnapshot = baseSnapshot({
				isDraft: false,
				threads: [
					{
						id: "thread-human-1",
						isResolved: false,
						isOutdated: false,
						path: "src/Foo.java",
						line: 5,
						comments: [
							{
								id: "c-human-1",
								databaseId: 9002,
								author: "senior-reviewer",
								actorKind: "human",
								body: "Tiny typo in Javadoc: 'backpup' -> 'backup'",
								createdAt: "2026-12-14T18:05:00Z",
							},
						],
					},
				],
			});

			// Wait for nit auto-fix + subsequent substantial feedback to park in awaiting_human_decision
			await waitForCondition(async () => {
				const l = await eng3.snapshotLedger();
				return l.flows["flow-42"]?.phase === "awaiting_human_decision";
			});

			const feedbackDetails = await eng3.inspectProgress((await eng3.snapshotLedger()).flows["flow-42"]!, true);
			assert.match(feedbackDetails.progress.join("\n"), /review comment #\d+/);
			assert.equal(calls.reviewReplies.length, 0, "MUST NOT auto-post reply to substantial human comment");

			// #73808: private agent instructions can never become a public reply.
			await assert.rejects(eng3.replyFlow({ flowId: "flow-42", decision: "reply", message: "Post concise replies on both threads" }), /private guidance/);
			await assert.rejects(eng3.replyFlow({ flowId: "flow-42", decision: "approve" }), /Human feedback/);
			assert.equal(calls.reviewReplies.length, 0);
			await eng3.controlFlow({ flowId: "flow-42", command: "pause" });
			await waitForCondition(async () => (await eng3.snapshotLedger()).flows["flow-42"]?.phase === "paused");
			await eng3.controlFlow({ flowId: "flow-42", command: "resume" });
			await waitForCondition(async () => (await eng3.snapshotLedger()).flows["flow-42"]?.pendingAttention?.kind === "human_feedback");
			// Pause/resume creates a new gate even if the text happens to be identical.
			assert.deepEqual(feedbackDetails.menu?.choices, ["reply", "revise", "ignore"]);
			await assert.rejects(eng3.submitAction(feedbackDetails.menu!, { action: "reply" }, () => true), /Re-inspect/);
			const current = (await eng3.inspectProgress((await eng3.snapshotLedger()).flows["flow-42"]!, true)).menu!;
			assert.ok(current.reply);
			for (const stale of [
				{ ...current, taskId: current.taskId + 1 },
				{ ...current, reply: { ...current.reply, body: "different public text" } },
				{ ...current, reply: { ...current.reply, target: { ...current.reply.target, commentId: 12345 } } },
			]) await assert.rejects(eng3.submitAction(stale, { action: "reply" }, () => true), /Re-inspect/);
			await assert.rejects(eng3.submitAction(current, { action: "reply" }, () => false), /no longer owned/);
			assert.equal(calls.reviewReplies.length, 0);
			const selection = deskSelection(current, { id: current.flowId, token: deskGate(current)!.token, action: "reply", message: "" });
			await eng3.submitAction(current, selection, () => true);
			await assert.rejects(eng3.submitAction(current, selection, () => true), /Re-inspect/);

			await waitForCondition(async () => {
				const flow = (await eng3.snapshotLedger()).flows["flow-42"]!;
				const rec = await eng3.harness.getTask(flow.taskId as TaskId, BACKGROUND_CONTEXT);
				return rec?.state.status === "sleeping" && (rec.state.checkpoint as PRDeliveryCheckpoint).watermark.seenCommentIds.includes("reply-node");
			});
			assert.equal(calls.reviewReplies.length, 1);
			assert.equal(calls.reviewReplies[0]!.commentId, 9009);
			assert.ok(
				calls.reviewReplies[0]!.body.includes("(abc1234)") && !calls.reviewReplies[0]!.body.includes("`abc1234`"),
				`Expected plain-text SHA in reply, got: ${calls.reviewReplies[0]!.body}`,
			);

			// Mark PR merged -> flow finishes cleanly and moves Issue.status -> done!
			currentSnapshot = baseSnapshot({ isDraft: false, state: "MERGED" });

			await waitForCondition(async () => {
				const l = await eng3.snapshotLedger();
				return l.flows["flow-42"]?.phase === "done";
			});

			assert.deepEqual(calls.issueStatusUpdates, [{ issue: 71710, status: "IS_kgAF" }]);
			const finalFlow = (await eng3.snapshotLedger()).flows["flow-42"]!;
			assert.equal((await eng3.inspectProgress(finalFlow, true)).menu, undefined);
			assert.ok(finalFlow.stepCosts && finalFlow.stepCosts.length >= 8, "should persist per-step cost records in SQLite");
			const stepsRecorded = finalFlow.stepCosts.map((s) => s.step);
			assert.ok(stepsRecorded.includes("implement") && stepsRecorded.includes("simplify") && stepsRecorded.includes("review") && stepsRecorded.includes("describe_draft") && stepsRecorded.includes("describe_ready"));
			assert.ok(formatStepCostBreakdown(finalFlow.stepCosts).includes("implement $"));
			await eng3.close();
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("supports pause -> resume -> jump escape hatch and clean abort", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-flow-ctl-"));
		const dbPath = path.join(tmpDir, "flow.sqlite");
		const { models } = makeModelsWithFaux();

		const gateway: GitHubGateway = {
			async pushBranch() {},
			async getHeadSha() {
				return "abc1234";
			},
			async getDiffStat() {
				return "1 file changed";
			},
			async getCommitLog() {
				return "- abc1234 feat: test";
			},
			async openDraftPr() {
				return { number: 77, url: "https://github.com/org/repo/pull/77", nodeId: "PR_77", reused: false, notes: [] };
			},
			async updatePrBody() {},
			async pollPrSnapshot() {
				return baseSnapshot({
					number: 77,
					isDraft: false,
					checks: [{ name: "CI", status: "IN_PROGRESS", conclusion: "" }],
				});
			},
			async requestCopilotReview() {},
			async markPrReady() {
				return { notes: [] };
			},
			async replyToReviewComment() {},
			async replyToIssueComment() {},
			async resolveReviewThread() {},
			async setIssueStatus() {},
			async runHook() {},
		};

		try {
			const storage = await openNodeSqliteStorage(dbPath);
			const eng = await PrFlowEngine.open({
				storage,
				projectRoot: tmpDir,
				models,
				gateway,
				startScheduling: true,
			});

			await eng.startFlow(makeInput(tmpDir, { flowId: "ctl-1", startPhase: "bot_review_loop", prNumber: 77 }));

			await waitForCondition(async () => {
				const l = await eng.snapshotLedger();
				return Boolean(l.flows["ctl-1"]?.controlKey);
			});

			// Pause
			await eng.controlFlow({ flowId: "ctl-1", command: "pause" });
			await waitForCondition(async () => (await eng.snapshotLedger()).flows["ctl-1"]?.phase === "paused");

			// Jump straight to human_review_loop
			await eng.controlFlow({ flowId: "ctl-1", command: "jump", phase: "human_review_loop", prNumber: 77 });
			await waitForCondition(async () => (await eng.snapshotLedger()).flows["ctl-1"]?.phase === "human_review_loop");

			// Abort
			await eng.controlFlow({ flowId: "ctl-1", command: "abort" });
			await waitForCondition(async () => (await eng.snapshotLedger()).flows["ctl-1"]?.phase === "aborted");
			assert.equal((await eng.inspectProgress((await eng.snapshotLedger()).flows["ctl-1"]!, true)).menu, undefined);

			await eng.close();
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("parks instead of opening Draft PR when reviewer still says NEEDS_CHANGES after maxReviewRounds, and opens after approve", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-flow-revcap-"));
		const dbPath = path.join(tmpDir, "flow.sqlite");
		const { faux, models } = makeModelsWithFaux();
		let openedDraft = 0;

		const gateway: GitHubGateway = {
			async pushBranch() {},
			async getHeadSha() {
				return "abc1234";
			},
			async getDiffStat() {
				return "1 file changed";
			},
			async getCommitLog() {
				return "- abc1234 feat: test";
			},
			async openDraftPr() {
				openedDraft++;
				return { number: 88, url: "https://github.com/org/repo/pull/88", nodeId: "PR_88", reused: false, notes: [] };
			},
			async updatePrBody() {},
			async pollPrSnapshot() {
				return baseSnapshot({ number: 88, checks: [{ name: "CI", status: "IN_PROGRESS", conclusion: "" }] });
			},
			async requestCopilotReview() {},
			async markPrReady() {
				return { notes: [] };
			},
			async replyToReviewComment() {},
			async replyToIssueComment() {},
			async resolveReviewThread() {},
			async setIssueStatus() {},
			async runHook() {},
		};

		faux.setResponses([
			fauxAssistantMessage("Simplified.\nSIMPLIFY_VERDICT: UPDATED"),
			fauxAssistantMessage("Still risky concurrency issue.\nREVIEW_VERDICT: NEEDS_CHANGES"),
			fauxAssistantMessage("Clean human-facing description after override."),
		]);

		try {
			const storage = await openNodeSqliteStorage(dbPath);
			const eng = await PrFlowEngine.open({ storage, projectRoot: tmpDir, models, gateway, startScheduling: true });
			await eng.startFlow(makeInput(tmpDir, { flowId: "revcap", startPhase: "simplify", maxReviewRounds: 1 }));

			await waitForCondition(async () => (await eng.snapshotLedger()).flows["revcap"]?.phase === "awaiting_human_decision");
			assert.equal(openedDraft, 0, "must NOT open Draft PR silently when review failed");

			await eng.replyFlow({ flowId: "revcap", decision: "approve" });
			await waitForCondition(async () => openedDraft === 1);

			// Jumping back to simplify resets reviewRound to 0 so round numbering stays 1/N (never 4/2)
			faux.appendResponses([
				fauxAssistantMessage("Clean.\nSIMPLIFY_VERDICT: UPDATED"),
				fauxAssistantMessage("Good.\nREVIEW_VERDICT: HAPPY"),
				fauxAssistantMessage("Updated desc."),
			]);
			await waitForCondition(async () => Boolean((await eng.snapshotLedger()).flows["revcap"]?.controlKey));
			await eng.controlFlow({ flowId: "revcap", command: "jump", phase: "simplify", note: "Try another cut" });
			await waitForCondition(async () => openedDraft === 2);
			assert.equal((await eng.snapshotLedger()).flows["revcap"]?.reviewRound, 1);
			await eng.close();
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	for (const verdict of ["UPDATED", "UNCHANGED"]) it(`runs one native PR session across restart and rechecks CI after description verdict ${verdict}`, async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shepherd-session-"));
		const db = path.join(dir, "flow.sqlite");
		const native = { coordinator: "project", session: "child", workspace: "workspace", main: "1" };
		const { models } = makeModelsWithFaux();
		let draft = 0, ready = 0, pushes = 0, polls = 0, refreshed = 0;
		let head = "sha-1111111";
		const gateway: GitHubGateway = {
			...createGitHubGateway(async () => assert.fail("Unexpected publication")),
			async getHeadSha() { return head; },
			async pushBranch(_dir, _branch, update) {
				assert.deepEqual(update, ready ? { head, repo: "org/repo" } : { head, repo: "org/repo", lease: "sha-1111111" });
				pushes++;
			},
			async getDiffStat() { return "1 file"; },
			async getCommitLog() { return "Feature"; },
			async openDraftPr(params) { assert.equal(params.reviewedHead, head); draft++; return { number: 42, url: "https://example.org/42", nodeId: "PR_node_42", reused: false, notes: [] }; },
			async pollPrSnapshot() {
				if (ready) return baseSnapshot({
					isDraft: false, state: pushes === 2 ? "MERGED" : "OPEN", headRefOid: "sha-2222222",
					issueComments: [{ id: "nit", databaseId: 51, author: "reviewer", actorKind: "human", body: "Fix spelling", createdAt: "" }],
				});
				if (!pushes || ++polls === 1) return baseSnapshot(); // pre-push green still visible
				// The revision initially goes green, then another job starts during description review.
				if (polls === 2 || polls === 4) return baseSnapshot({ headRefOid: head, checks: [{ name: "CI", status: "IN_PROGRESS", conclusion: "" }] });
				return baseSnapshot({ headRefOid: head });
			},
			async updatePrBody() { refreshed++; },
			async markPrReady() { ready++; return { notes: [] }; },
			async setIssueStatus() {},
		};
		const open = async () => PrFlowEngine.open({ storage: await openNodeSqliteStorage(db), projectRoot: dir, models,
			gateway, startScheduling: true, maxConcurrentLocalSteps: 1, localSlotsDir: path.join(dir, "slots") });
		let engine = await open();
		const flow = async () => (await engine.snapshotLedger()).flows["flow-42"]!;
		const wait = async (phase: string) => {
			await waitForCondition(async () => (await flow()).phase === phase && !!(await flow()).nativeStep);
			const f = await flow();
			assert.equal(f.activeConversationId, undefined);
			assert.deepEqual(f.native, native);
			return f.nativeStep!.ticket;
		};
		const request = (ticket: string, op: "sent"|"report"|"finish"|"lookup"|"block"|"revoke", answer?: string, session = native.session) =>
			engine.nativeRequest(native.coordinator, { session, ticket, op, result: answer ? { answer } : undefined }, () => true);
		const complete = async (ticket: string, text: string) => {
			await request(ticket, "sent");
			await request(ticket, "report", text);
			await request(ticket, "finish");
		};
		try {
			const input = makeInput(dir, { native, maxReviewRounds: 1, simplify: false, prConfig: { ...makeInput(dir).prConfig, copilotReview: false } });
			await engine.startFlow(input);
			const first = await wait("implement");
			await assert.rejects(request(first, "report", "alien", "different"));
			await assert.rejects(request(first, "finish"));
			await assert.rejects(engine.startFlow({ ...input, flowId: "duplicate" }), /owned/);
			await engine.close();
			engine = await open();
			assert.equal(await wait("implement"), first);
			assert.match((await request(first, "lookup"))!.prompt, /Implement feature X/);
			await request(first, "sent");
			await request(first, "report", "Implemented");
			await request(first, "report", "Implemented");
			await assert.rejects(request(first, "report", "changed"));
			assert.equal(draft, 0);
			await engine.close();
			engine = await open();
			const pending = (await request(first, "lookup"))!;
			assert.ok(pending.sent && pending.reported && !pending.prompt);
			await request(first, "finish");
			const review = await wait("review");
			await assert.rejects(request(first, "finish"));
			await request(review, "sent");
			await request(review, "block");
			await waitForCondition(async () => (await flow()).phase === "awaiting_human_decision");
			assert.equal(draft, 0);
			await engine.replyFlow({ flowId: input.flowId, decision: "retry" });
			const retried = await wait("review");
			assert.notEqual(retried, review);
			await complete(retried, "REVIEW_VERDICT: NEEDS_CHANGES");
			await complete(await wait("simplify"), "SIMPLIFY_VERDICT: NO_CUTS");
			await complete(await wait("review"), "REVIEW_VERDICT: NEEDS_CHANGES");
			await waitForCondition(async () => (await flow()).phase === "awaiting_human_decision");
			await engine.replyFlow({flowId:input.flowId, decision:"retry"});
			const afterCap = await wait("review");
			assert.equal(draft, 0, "retry must not override reviewer findings");
			await request(afterCap, "revoke");
			await waitForCondition(async () => (await flow()).phase === "paused");
			await assert.rejects(request(afterCap, "report", "REVIEW_VERDICT: HAPPY"));
			await assert.rejects(engine.controlFlow({flowId:input.flowId, command:"resume",prNumber:123}));
			await engine.controlFlow({flowId:input.flowId, command:"resume"});
			await complete(await wait("review"), "REVIEW_VERDICT: HAPPY");
			await complete(await wait("describe_draft"), "A useful description.");
			await waitForCondition(async () => (await flow()).phase === "awaiting_ready_ack");
			assert.equal(draft, 1);
			assert.equal(ready, 0);
			assert.equal((await flow()).nativeStep, undefined);
			const menu = (await engine.inspectMenu(await flow()))!;
			assert.deepEqual(menu.choices, ["approve", "revise"]);
			await engine.submitAction(menu, { action: "revise", message: "Change the title" }, () => true);
			const revise = await wait("revise");
			head = "sha-2222222";
			await complete(revise, "Committed the revision");
			const refresh = await wait("describe_ready");
			assert.equal(pushes, 1);
			assert.ok(polls >= 3, "Do not refresh from the previous green checks");
			await complete(refresh, verdict === "UPDATED" ? "PR_DESCRIPTION_STATUS: UPDATED\n\nNew title and changes." : "PR_DESCRIPTION_STATUS: UNCHANGED");
			await waitForCondition(async () => (await flow()).phase === "awaiting_ready_ack");
			assert.ok(polls >= 5, "A description verdict alone cannot authorize a Ready prompt");
			assert.equal(refreshed, verdict === "UPDATED" ? 1 : 0);
			const revised = (await engine.inspectMenu(await flow()))!;
			assert.equal(revised.headSha, head);
			assert.equal(ready, 0);
			await assert.rejects(engine.submitAction(menu, {action:"approve"}, () => true));
			await engine.submitAction(revised, {action:"approve"}, () => true);
			await complete(await wait("human_triage"), "TRIAGE_CLASSIFICATION: SIMPLE_NIT\nTRIAGE_SUMMARY:\nSpelling.");
			const fix = await wait("human_fix");
			head = "sha-3333333";
			await complete(fix, "Corrected spelling.");
			await waitForCondition(async () => (await flow()).phase === "done");
			assert.equal(pushes, 2);
			assert.equal(ready, 1);
			assert.deepEqual((await flow()).native, native);
		} finally {
			await engine.close();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("handles Ready-gate revise loop and bot-fix cap escalation cleanly", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-flow-botcap-"));
		const dbPath = path.join(tmpDir, "flow.sqlite");
		const { faux, models } = makeModelsWithFaux();
		let shaCounter = 0;
		let snapshot = baseSnapshot({
			number: 91,
			headRefOid: "sha-fail-1",
			checks: [{ name: "Unit Tests", workflow: "CI", status: "COMPLETED", conclusion: "FAILURE" }],
		});

		const gateway: GitHubGateway = {
			async pushBranch() {},
			async getHeadSha() {
				return "abc1234";
			},
			async getDiffStat() {
				return "1 file changed";
			},
			async getCommitLog() {
				return "- abc1234 fix: ci";
			},
			async openDraftPr() {
				return { number: 91, url: "https://github.com/org/repo/pull/91", nodeId: "PR_91", reused: false, notes: [] };
			},
			async updatePrBody() {},
			async pollPrSnapshot() {
				return snapshot;
			},
			async requestCopilotReview() {},
			async markPrReady() {
				return { notes: [] };
			},
			async replyToReviewComment() {},
			async replyToIssueComment() {},
			async resolveReviewThread() {},
			async setIssueStatus() {},
			async runHook() {},
		};

		faux.setResponses([
			async () => {
				shaCounter++;
				snapshot = baseSnapshot({
					number: 91,
					headRefOid: `sha-fail-${shaCounter + 1}`,
					checks: [{ name: "Unit Tests", workflow: "CI", status: "COMPLETED", conclusion: "FAILURE" }],
				});
				return fauxAssistantMessage("Attempted CI fix 1\nBOT_FIX_VERDICT: FIXED");
			},
			async () => {
				// After revise at Ready gate, turn green
				snapshot = baseSnapshot({ number: 91, headRefOid: "sha-green-final" });
				return fauxAssistantMessage("Applied author tweak");
			},
		]);

		let eng: PrFlowEngine | undefined;
		try {
			const storage = await openNodeSqliteStorage(dbPath);
			eng = await PrFlowEngine.open({ storage, projectRoot: tmpDir, models, gateway, startScheduling: true });
			await eng.startFlow(
				makeInput(tmpDir, {
					flowId: "botcap",
					startPhase: "bot_review_loop",
					prNumber: 91,
					maxBotFixRounds: 1,
					prConfig: { ...makeInput(tmpDir).prConfig, copilotReview: false },
				}),
			);

			// Round 1 fixes once; round 2 exceeds maxBotFixRounds=1 and escalates!
			await waitForCondition(async () => (await eng!.snapshotLedger()).flows["botcap"]?.phase === "awaiting_human_decision");

			// Approve override moves to Ready gate; test `revise` from Ready gate loops back cleanly!
			const cap = (await eng.inspectProgress((await eng.snapshotLedger()).flows.botcap!, true)).menu!;
			assert.deepEqual(cap.choices, ["retry", "revise", "approve"]);
			await eng.submitAction(cap, { action: "approve" }, () => true);
			await waitForCondition(async () => (await eng!.snapshotLedger()).flows["botcap"]?.phase === "awaiting_ready_ack");

			const ready = (await eng.inspectProgress((await eng.snapshotLedger()).flows.botcap!, true)).menu!;
			await eng.submitAction(ready, { action: "revise", message: "Rename helper" }, () => true);
			// After revise turns snapshot green, returns cleanly to awaiting_ready_ack
			await waitForCondition(async () => {
				const f = (await eng!.snapshotLedger()).flows["botcap"];
				return f?.phase === "awaiting_ready_ack" && !!f.lastSummary?.includes("Applied author tweak");
			});
		} finally {
			if (eng) await eng.close();
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});

describe("GitHubGateway CLI & REST argument verification", () => {
	it("attaches an existing Ready PR before any push, edit or metadata write", async () => {
		const gateway = createGitHubGateway(async (cmd, args) => {
			assert.equal(cmd, "gh");
			assert.deepEqual(args.slice(0, 2), ["pr", "list"]);
			assert.ok(args.some(a => a.includes("isDraft")));
			return { stdout: JSON.stringify([{ id: "node", number: 42, url: "pr", isDraft: false }]), stderr: "", exitCode: 0 };
		});
		const input = makeInput("/tmp/wt");
		const opened = await gateway.openDraftPr({ ...input, summary: "must not publish" });
		assert.equal(opened.alreadyReady, true);
	});

	it("keeps the true root and latest comment, configured bot identity and REST reply ID", async () => {
		const gw = createGitHubGateway(async (_cmd, args, options) => {
			if (args.includes("POST")) return { stdout: '{"node_id":"node-123"}', stderr: "", exitCode: 0 };
			const { query } = JSON.parse(options?.stdin ?? "{}");
			assert.match(query, /rootComments: comments\(first: 1\)/);
			assert.match(query, /comments\(last: 15\)/);
			const root = { id: "root", author: { login: "reports", __typename: "User" } };
			const latest = { id: "c99", author: { login: "me", __typename: "User" } };
			const pullRequest = { ...baseSnapshot(), author: { login: "other" }, reviewThreads: { nodes: [
				{ id: "thread", rootComments: { nodes: [root] }, comments: { nodes: [latest] } },
			] } };
			return { stdout: JSON.stringify({ data: { viewer: { login: "me" }, repository: { pullRequest } } }), stderr: "", exitCode: 0 };
		}, { botLogins: ["Reports"] });
		const snap = await gw.pollPrSnapshot("org/repo", 42);
		assert.deepEqual(snap.threads[0]?.comments.map(c => [c.id, c.actorKind]), [["root", "bot"], ["c99", "self"]]);
		assert.equal(await gw.replyToIssueComment("org/repo", 42, "ok"), "node-123");
		assert.equal(await gw.replyToReviewComment("org/repo", 42, 3, "ok"), "node-123");
	});
	it("reuses existing PR idempotently, links stacks with --base, trims reviewers, and replies via REST with plain-text SHAs", async () => {
		const recorded: Array<{ cmd: string; args: readonly string[]; stdin?: string }> = [];
		const fakeExec: ExecFn = async (cmd, args, opts) => {
			recorded.push({ cmd, args, stdin: opts?.stdin });
			if (cmd === "git" && args[0] === "push") return { stdout: "", stderr: "", exitCode: 0 };
			if (cmd === "gh" && args[0] === "pr" && args[1] === "list") {
				if (args.includes("ls/parent")) {
					return { stdout: JSON.stringify([{ number: 100 }]), stderr: "", exitCode: 0 };
				}
				return {
					stdout: JSON.stringify([{ number: 101, url: "https://github.com/org/repo/pull/101", id: "PR_101", isDraft: true }]),
					stderr: "",
					exitCode: 0,
				};
			}
			if (cmd === "gh" && args[0] === "stack") return { stdout: "linked", stderr: "", exitCode: 0 };
			if (cmd === "gh" && args[0] === "pr" && args[1] === "ready") return { stdout: "", stderr: "", exitCode: 0 };
			if (cmd === "gh" && args[0] === "api" && args[1] === "graphql") {
				const body = JSON.parse(opts?.stdin ?? "{}");
				if (String(body.query).includes("pullRequest(number:")) {
					return {
						stdout: JSON.stringify({
							data: {
								repository: {
									pullRequest: {
										id: "PR_101",
										number: 101,
										url: "https://github.com/org/repo/pull/101",
										title: "feat: stacked",
										state: "OPEN",
										isDraft: true,
										headRefName: "ls/child",
										baseRefName: "ls/parent",
										headRefOid: "abc1234",
										mergeable: "MERGEABLE",
										mergeQueueEntry: null,
										author: { login: "lena" },
										reviewRequests: {
											nodes: [
												{ requestedReviewer: { login: "auto-owner-1" } },
												{ requestedReviewer: { login: "wanted-rev" } },
											],
										},
										commits: { nodes: [] },
										reviews: { nodes: [] },
										reviewThreads: { nodes: [] },
										comments: { nodes: [] },
									},
								},
							},
						}),
						stderr: "",
						exitCode: 0,
					};
				}
				return { stdout: JSON.stringify({ data: { ok: true } }), stderr: "", exitCode: 0 };
			}
			return { stdout: "{}", stderr: "", exitCode: 0 };
		};

		const gw = createGitHubGateway(fakeExec);
		const opened = await gw.openDraftPr({
			repo: "org/repo",
			worktree: "/tmp",
			branch: "ls/child",
			baseBranch: "ls/parent",
			defaultBranch: "main",
			title: "feat: stacked",
			summary: "desc",
			prConfig: {
				labels: ["component/backup"],
				projects: [],
				removeProjects: [],
				reviewers: ["wanted-rev"],
				trimAutoReviewers: true,
				copilotReview: "ADAPTIVE",
				issueStatus: {},
			},
		});
		assert.equal(opened.reused, true);
		assert.equal(opened.number, 101);
		assert.ok(
			recorded.some((r) => r.cmd === "gh" && r.args[0] === "stack" && r.args.includes("--base") && r.args.includes("ls/parent")),
			"must pass --base to gh stack link",
		);

		await gw.markPrReady({
			repo: "org/repo",
			prNumber: 101,
			prConfig: {
				labels: [],
				projects: [],
				removeProjects: [],
				reviewers: ["wanted-rev"],
				trimAutoReviewers: true,
				copilotReview: "ADAPTIVE",
				issueStatus: {},
			},
		});
		const deleteReq = recorded.find(
			(r) => r.cmd === "gh" && r.args.includes("DELETE") && r.args.some((a) => a.includes("requested_reviewers")),
		);
		assert.ok(deleteReq, "must trim unwanted auto-requested reviewers");
		assert.deepEqual(JSON.parse(deleteReq.stdin ?? "{}"), { reviewers: ["auto-owner-1"] });

		await gw.replyToReviewComment("org/repo", 101, 555, "Fixed in `deadbeef`");
		const replyReq = recorded.find((r) => r.args.some((a) => a.includes("pulls/101/comments/555/replies")));
		assert.ok(replyReq, "must reply via REST endpoint");
		assert.deepEqual(JSON.parse(replyReq.stdin ?? "{}"), { body: "Fixed in deadbeef" });
	});

	it("fetches origin/<base> before diffing, prefers origin/<base>...HEAD over stale local base, and paginates multi-page CI checks", async () => {
		const recorded: Array<{ cmd: string; args: readonly string[] }> = [];
		const fakeExec: ExecFn = async (cmd, args, opts) => {
			recorded.push({ cmd, args });
			if (cmd === "git" && args[0] === "fetch") return { stdout: "", stderr: "", exitCode: 0 };
			if (cmd === "git" && args[0] === "diff") {
				assert.ok(args.includes("origin/main...HEAD"), `expected origin/main...HEAD, got ${args.join(" ")}`);
				return { stdout: " src/Foo.java | 5 ++---\n 1 file changed, 2 insertions(+), 3 deletions(-)\n", stderr: "", exitCode: 0 };
			}
			if (cmd === "gh" && args[0] === "api" && args[1] === "graphql") {
				const body = JSON.parse(opts?.stdin ?? "{}");
				if (body.variables?.cursor === "cursor-p2") {
					return {
						stdout: JSON.stringify({
							data: {
								repository: {
									pullRequest: {
										commits: {
											nodes: [
												{
													commit: {
														statusCheckRollup: {
															contexts: {
																pageInfo: { hasNextPage: false, endCursor: null },
																nodes: [
																	{
																		name: "Java Checks",
																		status: "IN_PROGRESS",
																		conclusion: "",
																		startedAt: "2026-12-14T20:10:00Z",
																		checkSuite: { workflowRun: { workflow: { name: "CI" } } },
																	},
																],
															},
														},
													},
												},
											],
										},
									},
								},
							},
						}),
						stderr: "",
						exitCode: 0,
					};
				}
				return {
					stdout: JSON.stringify({
						data: {
							repository: {
								pullRequest: {
									id: "PR_73480",
									number: 73480,
									url: "https://github.com/org/repo/pull/73480",
									title: "fix: test",
									state: "OPEN",
									isDraft: true,
									headRefName: "ls/fix",
									baseRefName: "main",
									headRefOid: "sha-1",
									mergeable: "MERGEABLE",
									mergeQueueEntry: null,
									author: { login: "lena" },
									reviewRequests: { nodes: [] },
									commits: {
										nodes: [
											{
												commit: {
													statusCheckRollup: {
														state: "PENDING",
														contexts: {
															pageInfo: { hasNextPage: true, endCursor: "cursor-p2" },
															nodes: [
																{
																	name: "Fast Check",
																	status: "COMPLETED",
																	conclusion: "SUCCESS",
																	completedAt: "2026-12-14T20:05:00Z",
																	checkSuite: { workflowRun: { workflow: { name: "CI" } } },
																},
															],
														},
													},
												},
											},
										],
									},
									reviews: { nodes: [] },
									reviewThreads: { nodes: [] },
									comments: { nodes: [] },
								},
							},
						},
					}),
					stderr: "",
					exitCode: 0,
				};
			}
			return { stdout: "{}", stderr: "", exitCode: 0 };
		};

		const gw = createGitHubGateway(fakeExec);
		const stat = await gw.getDiffStat("/tmp", "main");
		assert.ok(stat.includes("1 file changed"));
		assert.ok(
			recorded.some((r) => r.cmd === "git" && r.args[0] === "fetch" && r.args.includes("main")),
			"must fetch origin/<base> before computing diff stat",
		);

		const snap = await gw.pollPrSnapshot("org/repo", 73480);
		assert.equal(snap.checks.length, 2, "must paginate past first 100 check runs");
		assert.equal(snap.rollupState, "PENDING");
		const classified = classifyPrChecks(snap.checks, false, [], {
			rollupState: snap.rollupState,
			checksTruncated: snap.checksTruncated,
		});
		assert.equal(classified.state, "pending", "page-2 IN_PROGRESS check must keep CI pending");
		assert.equal(classified.pendingCount, 1);
	});
});

describe("shepherd sidebar integration with active flows", () => {
	it("projects active PR flows onto PR line 2 and pre-PR flows onto stacks & epic issues with zero width mismatches", () => {
		const store = {
			version: 1 as const,
			projectRoot: "/tmp/proj",
			defaultRepo: "org/repo",
			viewerLogin: null,
			watchedPrs: {
				"org/repo#10": {
					repo: "org/repo",
					number: 10,
					title: "feat: existing pr",
					url: "https://github.com/org/repo/pull/10",
					headRefName: "ls/existing",
					baseRefName: "main",
					isDraft: true,
					checkState: "pending" as const,
					reviewDecision: null,
					inMergeQueue: false,
					conflicting: false,
					addedAt: 1,
				},
			},
			items: [],
			nextItemId: 1,
			epic: {
				repo: "org/repo",
				epicNumber: 1,
				epicTitle: "Epic",
				epicUrl: "https://github.com/org/repo/issues/1",
				epicStatus: "In progress",
				epicStatusCategory: "started",
				fetchedAt: Date.now(),
				totalOpenIssues: 2,
				discoveredPrs: {
					"org/repo#10": {
						repo: "org/repo",
						number: 10,
						title: "feat: existing pr",
						url: "https://github.com/org/repo/pull/10",
						headRefName: "ls/existing",
						baseRefName: "main",
						isDraft: true,
						checkState: "pending" as const,
						reviewDecision: null,
						inMergeQueue: false,
						conflicting: false,
					},
				},
				tree: [
					{
						number: 2,
						title: "Feature A",
						state: "OPEN",
						url: "https://github.com/org/repo/issues/2",
						milestone: "Alpha 3",
						milestoneDueOn: "2026-12-18",
						status: "In progress",
						statusCategory: "started",
						blocked: false,
						prNumbers: [10],
						children: [
							{
								number: 3,
								title: "Task B (pre-PR)",
								state: "OPEN",
								url: "https://github.com/org/repo/issues/3",
								milestone: "Alpha 3",
								milestoneDueOn: "2026-12-18",
								status: "In progress",
								statusCategory: "started",
								blocked: false,
								prNumbers: [],
								children: [],
							},
						],
					},
				],
				unassignedPrNumbers: [],
			},
		};

		const activeFlows = [
			{
				flowId: "10-existing",
				repo: "org/repo",
				pendingCi: false,
				title: "feat: existing pr",
				branch: "ls/existing",
				baseBranch: "main",
				prNumber: 10,
				issueNumber: 2,
				phase: "bot_fix",
				state: "working" as const,
				badgeText: "fixing bots/CI · t4",
				detail: "bash(./gradlew test)",
				turns: 4,
				costUsd: 0.35,
			},
			{
				flowId: "3-new-task",
				repo: "org/repo",
				pendingCi: false,
				title: "feat: brand new task",
				branch: "ls/new-task",
				baseBranch: "main",
				issueNumber: 3,
				phase: "implement",
				state: "working" as const,
				badgeText: "implementing · t7",
				detail: "edit(BackupLogView.java)",
				turns: 7,
				costUsd: 0.42,
			},
		];

		const view = buildWorkspaceView({
			epicCfg: { root: store.projectRoot, label: "Streaming Backups", repo: "org/repo", owner: "org", name: "repo", epic: 1, trackedPrs: [], ignoreChecks: [] },
			store,
			armed: true,
			polling: false,
			epicLoading: false,
			dispatchedIds: new Set(),
			activeFlows,
		});

		assert.equal(view.summary.activeFlows, 2);
		assert.equal(view.stackGroups[0]!.roots[0]!.pr.activeFlow?.flowId, "10-existing");
		assert.equal(view.stackGroups[0]!.roots[0]!.pr.isWorking, true);
		assert.equal(view.prePrFlows.length, 1);
		assert.equal(view.prePrFlows[0]!.flowId, "3-new-task");
		assert.equal(view.milestoneGroups[0]!.features[0]!.children[0]!.activeFlows[0]!.flowId, "3-new-task");
		assert.equal(view.unlinkedPrePrFlows.length, 0);
	});
});

describe("prompt & config papercut guards", () => {
	it("loads custom env variables from .pr-flow.json", () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-flow-env-"));
		try {
			fs.writeFileSync(
				path.join(tmpDir, ".pr-flow.json"),
				JSON.stringify({ repo: "org/repo", env: { JAVA_HOME: "/opt/jdk-25", IGNORED_NUM: 123 } }),
			);
			const cfg = loadProjectFlowConfig(tmpDir, { hostConfigPath: path.join(tmpDir, "host.json") });
			assert.deepEqual(cfg.env, { JAVA_HOME: "/opt/jdk-25" });
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("differentiates Draft PR vs active human-review commit rules and ignores upstream warnings", () => {
		const input = makeInput("/tmp/wt");
		const impl = buildImplementPrompt(input);
		assert.match(impl, /pre-existing upstream build/i);
		assert.match(impl, /do NOT call `ask_coordinator`/i);
		assert.match(impl, /cwd.*worktree/i);

		const review = buildReviewPrompt(input, 1);
		assert.match(review, /solely over commit count/i);

		const draftFix = buildHumanFixPrompt({ input, prNumber: 42, reason: "tweak", isDraft: true });
		assert.match(draftFix, /Draft PR #42/);
		assert.doesNotMatch(draftFix, /git push|--force-with-lease/);
		assert.doesNotMatch(draftFix, /do NOT force-push/i);

		const humanFix = buildHumanFixPrompt({ input, prNumber: 42, reason: "review", isDraft: false });
		assert.match(humanFix, /do NOT force-push\/rewrite reviewed commits/i);
		assert.doesNotMatch(humanFix, /--force-with-lease|git rebase/);
	});

	for (const rerun of [false, true]) it(rerun
		? "waits for a rerun during bot_fix grace when unchanged local HEAD differs from remote"
		: "escalates when CI remains failing after bot_fix without pushing or rerunning", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-flow-stale-fail-"));
		const dbPath = path.join(tmpDir, "flow.sqlite");
		const { faux, models } = makeModelsWithFaux();
		const failingSnap = baseSnapshot({
			number: 99,
			headRefOid: "sha-flake-1",
			checks: [{ name: "Root Acceptance Tests ITs (1)", workflow: "CI", status: "COMPLETED", conclusion: "FAILURE" }],
		});

		let fixedAt = 0;
		const gateway: GitHubGateway = {
			async pushBranch() {},
			async getHeadSha() {
				return rerun ? "stale-local" : "sha-flake-1";
			},
			async getDiffStat() {
				return "1 file changed";
			},
			async getCommitLog() {
				return "- sha-flake-1 feat: test";
			},
			async openDraftPr() {
				return { number: 99, url: "https://github.com/org/repo/pull/99", nodeId: "PR_99", reused: false, notes: [] };
			},
			async updatePrBody() {},
			async pollPrSnapshot() {
				if (rerun && fixedAt && Date.now() - fixedAt >= 50) {
					return { ...failingSnap, checks: [{ name: "CI", status: "IN_PROGRESS", conclusion: "" }] };
				}
				return failingSnap;
			},
			async requestCopilotReview() {},
			async markPrReady() {
				return { notes: [] };
			},
			async replyToReviewComment() {},
			async replyToIssueComment() {},
			async resolveReviewThread() {},
			async setIssueStatus() {},
			async runHook() {},
		};

		faux.setResponses([
			async () => {
				fixedAt = Date.now();
				return fauxAssistantMessage("Diagnosed flake — no code changes warranted.\nBOT_FIX_VERDICT: FIXED");
			},
		]);

		let eng: PrFlowEngine | undefined;
		try {
			const storage = await openNodeSqliteStorage(dbPath);
			eng = await PrFlowEngine.open({ storage, projectRoot: tmpDir, models, gateway, startScheduling: true });
			await eng.startFlow(
				makeInput(tmpDir, {
					flowId: "stalefail",
					pollActiveMs: 150,
					startPhase: "bot_review_loop",
					prNumber: 99,
					maxBotFixRounds: 4,
					prConfig: { ...makeInput(tmpDir).prConfig, copilotReview: false },
				}),
			);

			await waitForCondition(async () => {
				const f = (await eng!.snapshotLedger()).flows["stalefail"];
				if (rerun) return f?.pendingCi === true;
				return f?.phase === "awaiting_human_decision" && f.pendingAttention?.kind === "stuck_or_failed";
			});
			const f = (await eng.snapshotLedger()).flows["stalefail"]!;
			if (rerun) return assert.equal(f.phase, "bot_review_loop");
			assert.match(f.statusLine, /CI still failing/i);
			assert.match(f.statusLine, /Root Acceptance Tests ITs/i);
		} finally {
			if (eng) await eng.close();
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("resets botFixRound on revise and supports namePrefix ignoreChecks, Draft commit hygiene, and flake verdicts", () => {
		const input = makeInput("/tmp/wt");
		const botPrompt = buildBotFixPrompt({
			input,
			prNumber: 77,
			failedChecks: [{ name: "CI / Root Acceptance Tests", status: "COMPLETED", conclusion: "FAILURE" }],
			botFeedback: [],
			round: 1,
		});
		assert.doesNotMatch(botPrompt, /git push|gh run rerun|--force-with-lease/);
		assert.match(botPrompt, /stage_pr_reply/);
		assert.match(botPrompt, /BOT_FIX_VERDICT:.*RERAN_FLAKE.*UNRELATED_FLAKE/);

		assert.equal(parseBotFixVerdict("Fixed bug.\nBOT_FIX_VERDICT: FIXED"), "FIXED");
		assert.equal(parseBotFixVerdict("Flake!\nBOT_FIX_VERDICT: RERAN_FLAKE"), "RERAN_FLAKE");
		assert.equal(parseBotFixVerdict("Main broken.\nBOT_FIX_VERDICT: UNRELATED_FLAKE"), "UNRELATED_FLAKE");
		assert.equal(parseBotFixVerdict("No marker"), undefined);

		assert.equal(
			extractWorkflowRunId("https://github.com/camunda/camunda/actions/runs/49397013777/job/12345"),
			"49397013777",
		);

		const classified = classifyPrChecks(
			[
				{ name: "QA / Integration / Root Acceptance Tests ITs (1)", workflow: "CI", status: "COMPLETED", conclusion: "FAILURE" },
				{ name: "Java Checks", workflow: "CI", status: "COMPLETED", conclusion: "SUCCESS" },
			],
			false,
			[{ namePrefix: "QA / Integration / Root Acceptance Tests" }],
		);
		assert.equal(classified.state, "success");
	});

	it("auto-reruns TIMED_OUT CI checks without LLM and handles RERAN_FLAKE refund + UNRELATED_FLAKE escalation", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-flow-flake-"));
		const dbPath = path.join(tmpDir, "flow.sqlite");
		const { faux, models } = makeModelsWithFaux();
		const rerunIds: string[] = [];
		let pollCount = 0;
		let localHead = "sha-timeout-1";
		let snapshot = baseSnapshot({
			number: 101,
			headRefOid: "sha-timeout-1",
			checks: [
				{
					name: "Slow IT",
					workflow: "CI",
					status: "COMPLETED",
					conclusion: "TIMED_OUT",
					url: "https://github.com/org/repo/actions/runs/5551234/job/99",
				},
			],
		});

		const gateway: GitHubGateway = {
			async pushBranch() { snapshot = baseSnapshot({ number: 101, headRefOid: localHead }); },
			async getHeadSha() {
				return localHead;
			},
			async getDiffStat() {
				return "1 file changed";
			},
			async getCommitLog() {
				return "- sha1 feat: x";
			},
			async openDraftPr() {
				return { number: 101, url: "https://github.com/org/repo/pull/101", nodeId: "PR_101", reused: false, notes: [] };
			},
			async updatePrBody() {},
			async pollPrSnapshot() {
				pollCount++;
				if (pollCount === 2) {
					// After zero-LLM auto-rerun, simulate a normal FAILURE flake that bot_fix diagnoses as UNRELATED_FLAKE
					snapshot = baseSnapshot({
						number: 101,
						headRefOid: "sha-timeout-1",
						checks: [{ name: "Main Broken IT", workflow: "CI", status: "COMPLETED", conclusion: "FAILURE" }],
					});
				}
				return snapshot;
			},
			async requestCopilotReview() {},
			async markPrReady() {
				return { notes: [] };
			},
			async replyToReviewComment() {},
			async replyToIssueComment() {},
			async resolveReviewThread() {},
			async setIssueStatus() {},
			async runHook() {},
			async rerunFailedJobs(_repo, runId) {
				rerunIds.push(runId);
				return true;
			},
		};

		faux.setResponses([
			async () => fauxAssistantMessage("Confirmed upstream main failure.\nBOT_FIX_VERDICT: UNRELATED_FLAKE"),
		]);

		let eng: PrFlowEngine | undefined;
		try {
			const storage = await openNodeSqliteStorage(dbPath);
			eng = await PrFlowEngine.open({ storage, projectRoot: tmpDir, models, gateway, startScheduling: true });
			await eng.startFlow(
				makeInput(tmpDir, {
					flowId: "flake1",
					startPhase: "bot_review_loop",
					prNumber: 101,
					pollActiveMs: 30,
					pollQuietMs: 30,
					maxBotFixRounds: 4,
					prConfig: { ...makeInput(tmpDir).prConfig, copilotReview: false },
				}),
			);

			await waitForCondition(async () => {
				const f = (await eng!.snapshotLedger()).flows["flake1"];
				return f?.phase === "awaiting_human_decision" && f.pendingAttention?.kind === "stuck_or_failed";
			});
			assert.deepEqual(rerunIds, ["5551234"]);
			const f = (await eng.snapshotLedger()).flows["flake1"]!;
			assert.match(f.statusLine, /unrelated CI flake/i);
			// Escalated after just 1 bot_fix round (NOT burning all 4 rounds)
			assert.equal(f.botFixRound, 1);

			// Verify revise from awaiting_human_decision resets botFixRound back to 0!
			faux.setResponses([async () => {
				localHead = "sha-clean-2";
				return fauxAssistantMessage("Applied revision");
			}]);
			await eng.replyFlow({ flowId: "flake1", decision: "revise", message: "Rebase onto main" });
			await waitForCondition(async () => (await eng!.snapshotLedger()).flows["flake1"]?.phase === "awaiting_ready_ack");
			assert.equal((await eng.snapshotLedger()).flows["flake1"]!.botFixRound, 0);
		} finally {
			if (eng) await eng.close();
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("serializes heavy local build steps with maxConcurrentLocalSteps=1 across concurrent flows", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-flow-slots-"));
		const wt1 = path.join(tmpDir, "wt1");
		const wt2 = path.join(tmpDir, "wt2");
		fs.mkdirSync(wt1, { recursive: true });
		fs.mkdirSync(wt2, { recursive: true });
		const dbPath = path.join(tmpDir, "flow.sqlite");
		const { faux, models } = makeModelsWithFaux();

		let activeImplement = 0;
		let peakConcurrent = 0;
		let releaseFirst: (() => void) | undefined;
		const firstStarted = new Promise<void>((resolve) => {
			// set inside response 1
			void resolve;
		});
		let notifyFirstStarted: (() => void) | undefined;
		const firstBegan = new Promise<void>((r) => {
			notifyFirstStarted = r;
		});

		const gateway: GitHubGateway = {
			async pushBranch() {},
			async getHeadSha() {
				return "sha-slot";
			},
			async getDiffStat() {
				return "1 file changed";
			},
			async getCommitLog() {
				return "- sha feat: slot";
			},
			async openDraftPr(p) {
				const num = p.branch === "b1" ? 201 : 202;
				return { number: num, url: `https://github.com/org/repo/pull/${num}`, nodeId: `PR_${num}`, reused: false, notes: [] };
			},
			async updatePrBody() {},
			async pollPrSnapshot(_repo, prNumber) {
				return baseSnapshot({ number: prNumber, headRefOid: "sha-slot" });
			},
			async requestCopilotReview() {},
			async markPrReady() {
				return { notes: [] };
			},
			async replyToReviewComment() {},
			async replyToIssueComment() {},
			async resolveReviewThread() {},
			async setIssueStatus() {},
			async runHook() {},
		};

		// Response order: flow1 implement (held open), flow1 describe_draft, flow2 implement, flow2 describe_draft
		let implCount = 0;
		faux.setResponses([
			async () => {
				implCount++;
				activeImplement++;
				peakConcurrent = Math.max(peakConcurrent, activeImplement);
				notifyFirstStarted?.();
				await new Promise<void>((r) => {
					releaseFirst = r;
				});
				activeImplement--;
				return fauxAssistantMessage("Implemented flow 1");
			},
			async () => fauxAssistantMessage("PR 1 description"),
			async () => {
				implCount++;
				activeImplement++;
				peakConcurrent = Math.max(peakConcurrent, activeImplement);
				await new Promise((r) => setTimeout(r, 25));
				activeImplement--;
				return fauxAssistantMessage("Implemented flow 2");
			},
			async () => fauxAssistantMessage("PR 2 description"),
		]);

		let eng: PrFlowEngine | undefined;
		try {
			const storage = await openNodeSqliteStorage(dbPath);
			eng = await PrFlowEngine.open({
				storage,
				projectRoot: tmpDir,
				models,
				gateway,
				maxConcurrentLocalSteps: 1,
				localSlotPollMs: 35,
				startScheduling: true,
			});

			await eng.startFlow(
				makeInput(wt1, {
					flowId: "slot1",
					branch: "b1",
					simplify: false,
					prConfig: { ...makeInput(wt1).prConfig, copilotReview: false },
				}),
			);
			await firstBegan;

			// Start second flow while flow 1 holds the sole local build slot
			await eng.startFlow(
				makeInput(wt2, {
					flowId: "slot2",
					branch: "b2",
					simplify: false,
					prConfig: { ...makeInput(wt2).prConfig, copilotReview: false },
				}),
			);

			// Flow 2 must park in wait_local_slot while flow 1 is implementing!
			await waitForCondition(async () => (await eng!.snapshotLedger()).flows["slot2"]?.phase === "wait_local_slot");
			const queued = (await eng.snapshotLedger()).flows["slot2"]!;
			assert.match(queued.statusLine, /queued for local build slot/i);
			await eng.controlFlow({ flowId: "slot2", command: "pause" });
			await waitForCondition(async () => (await eng!.snapshotLedger()).flows.slot2?.phase === "paused");
			await eng.controlFlow({ flowId: "slot2", command: "resume" });
			await waitForCondition(async () => (await eng!.snapshotLedger()).flows.slot2?.phase === "wait_local_slot");
			assert.equal(peakConcurrent, 1);

			// Release flow 1 -> both reach awaiting_ready_ack with peakConcurrent === 1!
			releaseFirst?.();
			await waitForCondition(async () => {
				const l = await eng!.snapshotLedger();
				return l.flows["slot1"]?.phase === "awaiting_ready_ack" && l.flows["slot2"]?.phase === "awaiting_ready_ack";
			});
			assert.equal(peakConcurrent, 1);
			assert.equal(implCount, 2);
			void firstStarted;
		} finally {
			if (eng) await eng.close();
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("preserves full long review findings (>4KB) into simplify and includes Task Context in simplify prompt", () => {
		const input = makeInput("/tmp/wt", { task: "Must redact SSE-C customer keys in logs." });
		const longReview =
			"Finding 1: " + "a".repeat(1800) + "\nFinding 2: " + "b".repeat(1800) + "\nFinding 3: keep redaction!\nREVIEW_VERDICT: NEEDS_CHANGES";
		const parsed = parseReviewVerdict(longReview);
		assert.equal(parsed.verdict, "NEEDS_CHANGES");
		assert.match(parsed.summary, /Finding 3: keep redaction!/);

		const simplifyPrompt = buildSimplifyPrompt(input, 2, parsed.summary);
		assert.match(simplifyPrompt, /## Task Context/);
		assert.match(simplifyPrompt, /Must redact SSE-C customer keys in logs/);
		assert.match(simplifyPrompt, /Finding 3: keep redaction!/);
	});

	it("re-acquires local build slot before resuming from ask_coordinator when another flow holds the slot", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-flow-ask-slot-"));
		const wt1 = path.join(tmpDir, "wt1");
		const wt2 = path.join(tmpDir, "wt2");
		fs.mkdirSync(wt1, { recursive: true });
		fs.mkdirSync(wt2, { recursive: true });
		const dbPath = path.join(tmpDir, "flow.sqlite");
		const { faux, models } = makeModelsWithFaux();

		let activeRunning = 0;
		let peakRunning = 0;
		let releaseFlow2: (() => void) | undefined;
		let notifyFlow2Started: (() => void) | undefined;
		const flow2Started = new Promise<void>((r) => {
			notifyFlow2Started = r;
		});

		const gateway: GitHubGateway = {
			async pushBranch() {},
			async getHeadSha() {
				return "sha-ask";
			},
			async getDiffStat() {
				return "1 file changed";
			},
			async getCommitLog() {
				return "- sha feat: ask";
			},
			async openDraftPr(p) {
				const num = p.branch === "b1" ? 301 : 302;
				return { number: num, url: `https://github.com/org/repo/pull/${num}`, nodeId: `PR_${num}`, reused: false, notes: [] };
			},
			async updatePrBody() {},
			async pollPrSnapshot(_repo, prNumber) {
				return baseSnapshot({ number: prNumber, headRefOid: "sha-ask" });
			},
			async requestCopilotReview() {},
			async markPrReady() {
				return { notes: [] };
			},
			async replyToReviewComment() {},
			async replyToIssueComment() {},
			async resolveReviewThread() {},
			async setIssueStatus() {},
			async runHook() {},
		};

		// Sequence:
		// 1. Flow 1 implement calls ask_coordinator -> releases slot!
		// 2. Flow 2 implement acquires slot and holds it open!
		// 3. Coordinator replies to Flow 1 while Flow 2 holds slot -> Flow 1 MUST wait (waitingForLocalSlot=true)!
		// 4. Flow 2 finishes implement -> Flow 1 re-acquires slot and finishes implement (peakRunning === 1)!
		faux.setResponses([
			// Flow 1 turn 1: call ask_coordinator
			async () =>
				fauxAssistantMessage(
					[fauxToolCall("ask_coordinator", { question: "Need guidance?" })],
					{ stopReason: "toolUse" },
				),
			// Flow 2 implement (runs while Flow 1 is parked on ask_coordinator)
			async () => {
				activeRunning++;
				peakRunning = Math.max(peakRunning, activeRunning);
				notifyFlow2Started?.();
				await new Promise<void>((r) => {
					releaseFlow2 = r;
				});
				activeRunning--;
				return fauxAssistantMessage("Flow 2 done");
			},
			// Flow 2 describe_draft (read-only) + Flow 1 resumed turn 2 (order may interleave with read-only describe)
			async (ctx) => {
				const lastMsg = JSON.stringify(ctx.messages.at(-1) ?? "");
				if (lastMsg.includes("Coordinator reply")) {
					activeRunning++;
					peakRunning = Math.max(peakRunning, activeRunning);
					await new Promise((r) => setTimeout(r, 20));
					activeRunning--;
					return fauxAssistantMessage("Flow 1 resumed and done");
				}
				return fauxAssistantMessage("PR description");
			},
			async (ctx) => {
				const lastMsg = JSON.stringify(ctx.messages.at(-1) ?? "");
				if (lastMsg.includes("Coordinator reply")) {
					activeRunning++;
					peakRunning = Math.max(peakRunning, activeRunning);
					await new Promise((r) => setTimeout(r, 20));
					activeRunning--;
					return fauxAssistantMessage("Flow 1 resumed and done");
				}
				return fauxAssistantMessage("PR description");
			},
			async () => fauxAssistantMessage("PR description"),
		]);

		let eng: PrFlowEngine | undefined;
		try {
			const storage = await openNodeSqliteStorage(dbPath);
			eng = await PrFlowEngine.open({
				storage,
				projectRoot: tmpDir,
				models,
				gateway,
				maxConcurrentLocalSteps: 1,
				localSlotPollMs: 30,
				startScheduling: true,
			});

			await eng.startFlow(
				makeInput(wt1, {
					flowId: "ask1",
					branch: "b1",
					simplify: false,
					prConfig: { ...makeInput(wt1).prConfig, copilotReview: false },
				}),
			);
			await waitForCondition(async () => (await eng!.snapshotLedger()).flows["ask1"]?.pendingAttention?.kind === "ask_coordinator");

			// Flow 2 starts and acquires the slot released by parked Flow 1
			await eng.startFlow(
				makeInput(wt2, {
					flowId: "ask2",
					branch: "b2",
					simplify: false,
					prConfig: { ...makeInput(wt2).prConfig, copilotReview: false },
				}),
			);
			await flow2Started;

			// Reply to Flow 1 while Flow 2 holds the slot -> Flow 1 MUST queue via waitingForLocalSlot!
			await eng.replyFlow({ flowId: "ask1", message: "Keep redaction." });
			await waitForCondition(async () => Boolean((await eng!.snapshotLedger()).flows["ask1"]?.waitingForLocalSlot));
			assert.equal(peakRunning, 1);

			// Release Flow 2 -> Flow 1 re-acquires slot and both reach awaiting_ready_ack with peakRunning === 1
			releaseFlow2?.();
			await waitForCondition(async () => {
				const l = await eng!.snapshotLedger();
				return l.flows["ask1"]?.phase === "awaiting_ready_ack" && l.flows["ask2"]?.phase === "awaiting_ready_ack";
			});
			assert.equal(peakRunning, 1);
		} finally {
			if (eng) await eng.close();
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("waits for failed GHA workflow run siblings to finish before bot_fix and blocks gh event listen / run watch", async () => {
		// 1. Guardrail against blocking bash wait commands
		assert.throws(() => assertNoBlockingWaitCommand("gh event listen --resource https://github.com/o/r/pull/1"));
		assert.throws(() => assertNoBlockingWaitCommand("gh run watch 49427342330 --repo o/r"));
		assert.throws(() => assertNoBlockingWaitCommand("gh pr checks 73490 --watch"));
		assert.doesNotThrow(() => assertNoBlockingWaitCommand("gh run rerun 49427342330 --failed --repo o/r"));
		assert.doesNotThrow(() => assertNoBlockingWaitCommand("gh run view --job 123 --log-failed"));
		assert.equal(parseBotFixVerdict("Workflow still running.\nBOT_FIX_VERDICT: WAIT_CI"), "WAIT_CI");

		// 2. Unit test sibling detection by runId (same run blocks; different workflow run does not)
		const failed = {
			name: "QA / Integration / Root Acceptance Tests ITs (1)",
			workflow: "CI",
			status: "COMPLETED",
			conclusion: "FAILURE",
			url: "https://github.com/camunda/camunda/actions/runs/49427342330/job/111",
		};
		const siblingPending = {
			name: "detect new flaky tests",
			workflow: "CI",
			status: "IN_PROGRESS",
			conclusion: "",
			url: "https://github.com/camunda/camunda/actions/runs/49427342330/job/222",
		};
		const unrelatedPending = {
			name: "E2E / Self-Managed",
			workflow: "Optimize E2E",
			status: "IN_PROGRESS",
			conclusion: "",
			url: "https://github.com/camunda/camunda/actions/runs/99999999999/job/333",
		};
		assert.equal(countActiveSiblingsInFailedWorkflows([failed, siblingPending, unrelatedPending], [failed]), 1);
		assert.equal(countActiveSiblingsInFailedWorkflows([failed, unrelatedPending], [failed]), 0);

		// 3. End-to-end bot_review_loop waits until sibling finishes before spawning bot_fix
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-flow-wf-wait-"));
		const dbPath = path.join(tmpDir, "flow.sqlite");
		const { faux, models } = makeModelsWithFaux();
		let pollCount = 0;
		let botFixRanOnPoll = 0;

		const gateway: GitHubGateway = {
			async pushBranch() {},
			async rerunFailedJobs(_repo, runId) {
				assert.equal(runId, "49427342330");
				return true;
			},
			async getHeadSha() {
				return "sha-wf";
			},
			async getDiffStat() {
				return "1 file";
			},
			async getCommitLog() {
				return "- sha-wf feat: x";
			},
			async openDraftPr() {
				return { number: 404, url: "https://github.com/org/repo/pull/404", nodeId: "PR_404", reused: false, notes: [] };
			},
			async updatePrBody() {},
			async pollPrSnapshot() {
				pollCount++;
				if (pollCount <= 2) {
					return baseSnapshot({
						number: 404,
						headRefOid: "sha-wf",
						checks: [failed, siblingPending],
					});
				}
				if (pollCount === 3 || pollCount === 4) {
					// Sibling completed -> workflow finished, NOW bot_fix should fire!
					return baseSnapshot({
						number: 404,
						headRefOid: "sha-wf",
						checks: [
							failed,
							{ ...siblingPending, status: "COMPLETED", conclusion: "SUCCESS" },
						],
					});
				}
				// After bot_fix reran flake, CI is green
				return baseSnapshot({ number: 404, headRefOid: "sha-wf" });
			},
			async requestCopilotReview() {},
			async markPrReady() {
				return { notes: [] };
			},
			async replyToReviewComment() {},
			async replyToIssueComment() {},
			async resolveReviewThread() {},
			async setIssueStatus() {},
			async runHook() {},
		};

		faux.setResponses([
			async () => {
				botFixRanOnPoll = pollCount;
				return fauxAssistantMessage("Reran flake.\nBOT_FIX_VERDICT: RERAN_FLAKE");
			},
		]);

		let eng: PrFlowEngine | undefined;
		try {
			const storage = await openNodeSqliteStorage(dbPath);
			eng = await PrFlowEngine.open({ storage, projectRoot: tmpDir, models, gateway, startScheduling: true });
			await eng.startFlow(
				makeInput(tmpDir, {
					flowId: "wfwait",
					startPhase: "bot_review_loop",
					prNumber: 404,
					pollActiveMs: 30,
					pollQuietMs: 30,
					prConfig: { ...makeInput(tmpDir).prConfig, copilotReview: false },
				}),
			);

			await waitForCondition(async () => (await eng!.snapshotLedger()).flows["wfwait"]?.phase === "awaiting_ready_ack");
			// Must NOT have run bot_fix while siblingPending was IN_PROGRESS on polls 1 & 2!
			assert.equal(botFixRanOnPoll, 3);
			// RERAN_FLAKE refunded botFixRound cleanly back to 0!
			assert.equal((await eng.snapshotLedger()).flows["wfwait"]!.botFixRound, 0);
		} finally {
			if (eng) await eng.close();
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("requests Copilot Adaptive review immediately in parallel with pending initial CI (once per draft milestone)", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-flow-copilot-par-"));
		const dbPath = path.join(tmpDir, "flow.sqlite");
		const { models } = makeModelsWithFaux();
		const copilotCalls: string[] = [];
		let pollCount = 0;

		const gateway: GitHubGateway = {
			async pushBranch() {},
			async getHeadSha() {
				return "sha-par-1";
			},
			async getDiffStat() {
				return "1 file";
			},
			async getCommitLog() {
				return "- sha-par-1 feat: par";
			},
			async openDraftPr() {
				return { number: 505, url: "https://github.com/org/repo/pull/505", nodeId: "PR_505", reused: false, notes: [] };
			},
			async updatePrBody() {},
			async pollPrSnapshot() {
				pollCount++;
				if (pollCount === 1) {
					// Initial CI still IN_PROGRESS -> Copilot MUST still be requested immediately!
					return baseSnapshot({
						number: 505,
						id: "PR_505",
						headRefOid: "sha-par-1",
						checks: [{ name: "CI", workflow: "CI", status: "IN_PROGRESS", conclusion: "" }],
					});
				}
				if (pollCount === 2) {
					// Copilot finishes while CI is still running
					return baseSnapshot({
						number: 505,
						id: "PR_505",
						headRefOid: "sha-par-1",
						checks: [{ name: "CI", workflow: "CI", status: "IN_PROGRESS", conclusion: "" }],
						reviews: [
							{
								id: "R_COP",
								author: "copilot-pull-request-reviewer",
								actorKind: "bot",
								state: "COMMENTED",
								body: "",
								commitOid: "sha-par-1",
							},
						],
					});
				}
				// Poll 3: CI finishes green -> straight to awaiting_ready_ack with only 1 Copilot request total!
				return baseSnapshot({
					number: 505,
					id: "PR_505",
					headRefOid: "sha-par-1",
					reviews: [
						{
							id: "R_COP",
							author: "copilot-pull-request-reviewer",
							actorKind: "bot",
							state: "COMMENTED",
							body: "",
							commitOid: "sha-par-1",
						},
					],
				});
			},
			async requestCopilotReview(prNodeId, effort) {
				copilotCalls.push(`${prNodeId}:${effort}@poll${pollCount}`);
			},
			async markPrReady() {
				return { notes: [] };
			},
			async replyToReviewComment() {},
			async replyToIssueComment() {},
			async resolveReviewThread() {},
			async setIssueStatus() {},
			async runHook() {},
		};

		let eng: PrFlowEngine | undefined;
		try {
			const storage = await openNodeSqliteStorage(dbPath);
			eng = await PrFlowEngine.open({ storage, projectRoot: tmpDir, models, gateway, startScheduling: true });
			await eng.startFlow(
				makeInput(tmpDir, {
					flowId: "coppar",
					startPhase: "bot_review_loop",
					prNumber: 505,
					pollActiveMs: 30,
					pollQuietMs: 30,
					prConfig: { ...makeInput(tmpDir).prConfig, copilotReview: "ADAPTIVE" },
				}),
			);

			await waitForCondition(async () => (await eng!.snapshotLedger()).flows["coppar"]?.phase === "awaiting_ready_ack");
			// Requested immediately on poll 1 while CI was IN_PROGRESS, and NEVER duplicated!
			assert.deepEqual(copilotCalls, ["PR_505:ADAPTIVE@poll1"]);
		} finally {
			if (eng) await eng.close();
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("retries transient GitHub poll errors with backoff without faulting the durable task", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-flow-poll-err-"));
		const dbPath = path.join(tmpDir, "flow.sqlite");
		const { models } = makeModelsWithFaux();
		let pollAttempts = 0;

		const gateway: GitHubGateway = {
			async pushBranch() {},
			async getHeadSha() {
				return "sha-net";
			},
			async getDiffStat() {
				return "1 file";
			},
			async getCommitLog() {
				return "- sha-net feat: net";
			},
			async openDraftPr() {
				return { number: 606, url: "https://github.com/org/repo/pull/606", nodeId: "PR_606", reused: false, notes: [] };
			},
			async updatePrBody() {},
			async pollPrSnapshot() {
				pollAttempts++;
				if (pollAttempts <= 2) {
					throw new Error('Post "https://api.github.com/graphql": dial tcp 20.250.119.72:443: connect: no route to host');
				}
				return baseSnapshot({ number: 606, headRefOid: "sha-net" });
			},
			async requestCopilotReview() {},
			async markPrReady() {
				return { notes: [] };
			},
			async replyToReviewComment() {},
			async replyToIssueComment() {},
			async resolveReviewThread() {},
			async setIssueStatus() {},
			async runHook() {},
		};

		let eng: PrFlowEngine | undefined;
		try {
			const storage = await openNodeSqliteStorage(dbPath);
			eng = await PrFlowEngine.open({ storage, projectRoot: tmpDir, models, gateway, startScheduling: true });
			await eng.startFlow(
				makeInput(tmpDir, {
					flowId: "netblip",
					startPhase: "bot_review_loop",
					prNumber: 606,
					pollActiveMs: 25,
					pollQuietMs: 25,
					prConfig: { ...makeInput(tmpDir).prConfig, copilotReview: false },
				}),
			);

			await waitForCondition(async () => (await eng!.snapshotLedger()).flows["netblip"]?.phase === "awaiting_ready_ack");
			assert.equal(pollAttempts, 3);
		} finally {
			if (eng) await eng.close();
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("catches unexpected phase errors via guardPhase (parks with retry instead of faulting) and reconciles dead tasks", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-flow-guard-"));
		const dbPath = path.join(tmpDir, "flow.sqlite");
		const { faux, models } = makeModelsWithFaux();
		let openAttempts = 0;

		const gateway: GitHubGateway = {
			async pushBranch() {},
			async getHeadSha() {
				return "sha-guard";
			},
			async getDiffStat() {
				return "1 file";
			},
			async getCommitLog() {
				return "- sha-guard feat: g";
			},
			async openDraftPr() {
				openAttempts++;
				if (openAttempts === 1) {
					throw new Error("ssh: Could not resolve hostname github.com: Temporary failure in name resolution");
				}
				return { number: 707, url: "https://github.com/org/repo/pull/707", nodeId: "PR_707", reused: false, notes: [] };
			},
			async updatePrBody() {},
			async pollPrSnapshot() {
				return baseSnapshot({ number: 707, headRefOid: "sha-guard" });
			},
			async requestCopilotReview() {},
			async markPrReady() {
				return { notes: [] };
			},
			async replyToReviewComment() {},
			async replyToIssueComment() {},
			async resolveReviewThread() {},
			async setIssueStatus() {},
			async runHook() {},
		};

		faux.setResponses([async () => fauxAssistantMessage("Clean PR description.")]);

		let eng: PrFlowEngine | undefined;
		try {
			const storage = await openNodeSqliteStorage(dbPath);
			eng = await PrFlowEngine.open({ storage, projectRoot: tmpDir, models, gateway, startScheduling: true });
			await eng.startFlow(
				makeInput(tmpDir, {
					flowId: "guard1",
					startPhase: "open_draft",
					pollActiveMs: 25,
					pollQuietMs: 25,
					prConfig: { ...makeInput(tmpDir).prConfig, copilotReview: false },
				}),
			);

			// First pushBranch throws -> guardPhase parks safely in awaiting_human_decision (NOT faulted!)
			await waitForCondition(async () => {
				const f = (await eng!.snapshotLedger()).flows["guard1"];
				return f?.phase === "awaiting_human_decision" && f.pendingAttention?.kind === "stuck_or_failed";
			});
			const parked = (await eng.snapshotLedger()).flows["guard1"]!;
			assert.match(parked.statusLine, /error in open_draft/i);

			// Retry recovers cleanly and reaches awaiting_ready_ack!
			await eng.replyFlow({ flowId: "guard1", decision: "retry" });
			await waitForCondition(async () => (await eng!.snapshotLedger()).flows["guard1"]?.phase === "awaiting_ready_ack");
			assert.equal(openAttempts, 2);

			// Verify reconcileFaultedFlows catches a zombie flow pointing to a missing/terminated task and allows restart!
			const root = await eng.harness.root(BACKGROUND_CONTEXT);
			await root.commit(async (tx) => {
				const doc = await tx.doc(FlowLedgerDoc);
				doc.flows["zombie1"] = {
					flowId: "zombie1",
					taskId: 999999,
					title: "feat: zombie",
					repo: "org/repo",
					worktree: tmpDir,
					branch: "ls/zombie",
					baseBranch: "main",
					prNumber: 808,
					phase: "bot_review_loop",
					statusLine: "waiting on CI (25 pending)",
					reviewRound: 0,
					botFixRound: 0,
					createdAt: Date.now(),
					updatedAt: Date.now(),
					totalCostUsd: 1.5,
				};
			}, BACKGROUND_CONTEXT);

			const reconciled = await eng.reconcileFaultedFlows();
			assert.equal(reconciled, 1);
			const after = await eng.snapshotLedger();
			assert.equal(after.flows["zombie1"]?.phase, "faulted");
			assert.match(after.flows["zombie1"]?.statusLine ?? "", /faulted in bot_review_loop/i);
			assert.ok(after.pendingNotifications.some((n) => n.flowId === "zombie1" && n.kind === "error"));

			// Verify formatErrorMessage handles serialized { message } objects cleanly (no "[object Object]")
			assert.equal(formatErrorMessage({ message: "connect: no route to host" }), "connect: no route to host");
			assert.equal(formatErrorMessage({ code: 502 }), '{"code":502}');
		} finally {
			if (eng) await eng.close();
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("resets botFixRound to 0 on explicit decision: retry from awaiting_human_decision", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-flow-retry-reset-"));
		const dbPath = path.join(tmpDir, "flow.sqlite");
		const { faux, models } = makeModelsWithFaux();
		let failSha = "sha-cap-1";
		let localHead = failSha;
		let failCount = 0;

		const gateway: GitHubGateway = {
			async pushBranch() { failSha = localHead; },
			async getHeadSha() {
				return localHead;
			},
			async getDiffStat() {
				return "1 file";
			},
			async getCommitLog() {
				return "- sha feat: cap";
			},
			async openDraftPr() {
				return { number: 808, url: "https://github.com/org/repo/pull/808", nodeId: "PR_808", reused: false, notes: [] };
			},
			async updatePrBody() {},
			async pollPrSnapshot() {
				if (failCount < 2) {
					return baseSnapshot({
						number: 808,
						headRefOid: failSha,
						checks: [{ name: "CI", workflow: "CI", status: "COMPLETED", conclusion: "FAILURE" }],
					});
				}
				return baseSnapshot({ number: 808, headRefOid: failSha });
			},
			async requestCopilotReview() {},
			async markPrReady() {
				return { notes: [] };
			},
			async replyToReviewComment() {},
			async replyToIssueComment() {},
			async resolveReviewThread() {},
			async setIssueStatus() {},
			async runHook() {},
		};

		faux.setResponses([
			async () => {
				failCount++;
				localHead = "sha-cap-2";
				return fauxAssistantMessage("Fix round 1.\nBOT_FIX_VERDICT: FIXED");
			},
			async () => {
				failCount++;
				localHead = "sha-cap-3";
				return fauxAssistantMessage("Fix after retry.\nBOT_FIX_VERDICT: FIXED");
			},
		]);

		let eng: PrFlowEngine | undefined;
		try {
			const storage = await openNodeSqliteStorage(dbPath);
			eng = await PrFlowEngine.open({ storage, projectRoot: tmpDir, models, gateway, startScheduling: true });
			await eng.startFlow(
				makeInput(tmpDir, {
					flowId: "retrycap",
					startPhase: "bot_review_loop",
					prNumber: 808,
					maxBotFixRounds: 1,
					pollActiveMs: 25,
					pollQuietMs: 25,
					prConfig: { ...makeInput(tmpDir).prConfig, copilotReview: false },
				}),
			);

			// Round 1 runs -> sha-cap-2 fails -> exceeds maxBotFixRounds=1 -> parks in awaiting_human_decision!
			await waitForCondition(async () => (await eng!.snapshotLedger()).flows["retrycap"]?.phase === "awaiting_human_decision");
			assert.equal((await eng.snapshotLedger()).flows["retrycap"]!.botFixRound, 1);

			// Explicit retry resets botFixRound to 0 so round 2 runs cleanly instead of re-parking immediately!
			await eng.replyFlow({ flowId: "retrycap", decision: "retry" });
			await waitForCondition(async () => (await eng!.snapshotLedger()).flows["retrycap"]?.phase === "awaiting_ready_ack");
			assert.equal(failCount, 2);
		} finally {
			if (eng) await eng.close();
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("runs read-only ci_triage outside the build slot (UNRELATED_FLAKE + CODE_FIX_NEEDED handoff), reloads ignoreChecks dynamically, and enforces sync-build hygiene", async () => {
		// 1. Prompt & config checks
		const impl = buildImplementPrompt(makeInput("/tmp/wt"));
		assert.match(impl, /synchronously/i);
		assert.match(impl, /tail/i);
		assert.equal(parseCiTriageVerdict("Flake.\nCI_TRIAGE_VERDICT: UNRELATED_FLAKE").verdict, "UNRELATED_FLAKE");
		assert.equal(parseCiTriageVerdict("Reran.\nCI_TRIAGE_VERDICT: RERAN_FLAKE").verdict, "RERAN_FLAKE");
		assert.equal(parseCiTriageVerdict("Broken test.\nCI_TRIAGE_VERDICT: CODE_FIX_NEEDED").verdict, "CODE_FIX_NEEDED");
		assert.equal(parseCiTriageVerdict("No marker").verdict, undefined);

		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-flow-citriage-"));
		const wt1 = path.join(tmpDir, "wt1");
		const wt2 = path.join(tmpDir, "wt2");
		const wt3 = path.join(tmpDir, "wt3");
		fs.mkdirSync(wt1);
		fs.mkdirSync(wt2);
		fs.mkdirSync(wt3);
		const dbPath = path.join(tmpDir, "flow.sqlite");
		const { faux, models } = makeModelsWithFaux();

		// Default config loads ciTriage model
		fs.writeFileSync(path.join(tmpDir, ".shepherd.json"), JSON.stringify({ repo: "org/repo", ignoreChecks: [] }));
		assert.equal(loadProjectFlowConfig(tmpDir, { hostConfigPath: path.join(tmpDir, "host.json") }).models.ciTriage, "github-copilot/gpt-6.3-astra:medium");

		let releaseHolder: (() => void) | undefined;
		let notifyHolderStarted: (() => void) | undefined;
		const holderStarted = new Promise<void>((r) => {
			notifyHolderStarted = r;
		});
		let botFixReceivedDiagnosis = false;
		let pr903Fixed = false;

		const gateway: GitHubGateway = {
			async pushBranch() {},
			async getHeadSha() {
				return "sha-tri";
			},
			async getDiffStat() {
				return "1 file";
			},
			async getCommitLog() {
				return "- sha feat: tri";
			},
			async openDraftPr(p) {
				const num = p.branch === "b1" ? 901 : p.branch === "b2" ? 902 : 903;
				return { number: num, url: `https://github.com/org/repo/pull/${num}`, nodeId: `PR_${num}`, reused: false, notes: [] };
			},
			async updatePrBody() {},
			async pollPrSnapshot(_repo, prNumber) {
				if (prNumber === 902) {
					return baseSnapshot({
						number: 902,
						headRefOid: "sha-flake-902",
						checks: [
							{ name: "Java Checks", workflow: "CI", status: "COMPLETED", conclusion: "SUCCESS" },
							{ name: "Root Acceptance Tests ITs (1)", workflow: "CI", status: "COMPLETED", conclusion: "FAILURE" },
						],
					});
				}
				if (prNumber === 903 && !pr903Fixed) {
					return baseSnapshot({
						number: 903,
						headRefOid: "sha-real-903",
						checks: [{ name: "Java Checks", workflow: "CI", status: "COMPLETED", conclusion: "FAILURE" }],
					});
				}
				return baseSnapshot({ number: prNumber, headRefOid: "sha-tri" });
			},
			async requestCopilotReview() {},
			async markPrReady() {
				return { notes: [] };
			},
			async replyToReviewComment() {},
			async replyToIssueComment() {},
			async resolveReviewThread() {},
			async setIssueStatus() {},
			async runHook() {},
		};

		const smartResponder = async (ctx: { messages: readonly unknown[] }) => {
			const prompt = JSON.stringify(ctx.messages);
			if (prompt.includes("READ-ONLY CI failure triage")) {
				if (prompt.includes("#902")) {
					return fauxAssistantMessage(
						"BackupRestoreIT 20m timeout (0 failures).\nCI_TRIAGE_VERDICT: UNRELATED_FLAKE",
					);
				}
				return fauxAssistantMessage(
					"NullAway error in Foo.java:42.\nCI_TRIAGE_VERDICT: CODE_FIX_NEEDED",
				);
			}
			if (prompt.includes("Pre-Fetched CI Failure Diagnosis") && prompt.includes("NullAway error in Foo.java:42")) {
				botFixReceivedDiagnosis = true;
				pr903Fixed = true;
				return fauxAssistantMessage("Fixed NullAway.\nBOT_FIX_VERDICT: FIXED");
			}
			return fauxAssistantMessage("PR description");
		};

		faux.setResponses([
			// Flow 1 (holder): holds the sole local build slot in `implement`
			async () => {
				notifyHolderStarted?.();
				await new Promise<void>((r) => {
					releaseHolder = r;
				});
				return fauxAssistantMessage("Holder implemented");
			},
			smartResponder,
			smartResponder,
			smartResponder,
			smartResponder,
			smartResponder,
		]);

		let eng: PrFlowEngine | undefined;
		try {
			const storage = await openNodeSqliteStorage(dbPath);
			eng = await PrFlowEngine.open({
				storage,
				projectRoot: tmpDir,
				models,
				gateway,
				maxConcurrentLocalSteps: 1,
				localSlotPollMs: 30,
				configuredEnvKeys: ["JAVA_HOME"],
				startScheduling: true,
			});

			// Start Flow 1 to occupy the sole local build slot
			await eng.startFlow(
				makeInput(wt1, {
					flowId: "tri-hold",
					projectRoot: tmpDir,
					branch: "b1",
					simplify: false,
					prConfig: { ...makeInput(wt1).prConfig, copilotReview: false },
				}),
			);
			await holderStarted;

			// Start Flow 2 (CI flake) WITH ciTriage enabled while Flow 1 holds the build slot!
			// Flow 2 MUST complete ci_triage -> awaiting_human_decision WITHOUT waiting for Flow 1 AND with botFixRound === 0!
			await eng.startFlow(
				makeInput(wt2, {
					flowId: "tri-flake",
					projectRoot: tmpDir,
					branch: "b2",
					startPhase: "bot_review_loop",
					prNumber: 902,
					pollActiveMs: 25,
					pollQuietMs: 25,
					models: { ...makeInput(wt2).models, ciTriage: "faux/reviewer:low" },
					prConfig: { ...makeInput(wt2).prConfig, copilotReview: false },
				}),
			);
			await waitForCondition(async () => (await eng!.snapshotLedger()).flows["tri-flake"]?.phase === "awaiting_human_decision");
			assert.equal((await eng.snapshotLedger()).flows["tri-flake"]!.botFixRound, 0);

			// Dynamic ignoreChecks reload: write ignoreChecks into .shepherd.json while running and retry Flow 2 -> immediately goes green!
			fs.writeFileSync(
				path.join(tmpDir, ".shepherd.json"),
				JSON.stringify({
					repo: "org/repo",
					ignoreChecks: [{ namePrefix: "Root Acceptance Tests" }],
				}),
			);
			await eng.replyFlow({ flowId: "tri-flake", decision: "retry" });
			await waitForCondition(async () => (await eng!.snapshotLedger()).flows["tri-flake"]?.phase === "awaiting_ready_ack");

			// Release Flow 1 and verify Flow 3 (real code failure) hands triage diagnosis straight into bot_fix!
			releaseHolder?.();
			await eng.startFlow(
				makeInput(wt3, {
					flowId: "tri-code",
					projectRoot: tmpDir,
					branch: "b3",
					startPhase: "bot_review_loop",
					prNumber: 903,
					pollActiveMs: 25,
					pollQuietMs: 25,
					models: { ...makeInput(wt3).models, ciTriage: "faux/reviewer:low" },
					prConfig: { ...makeInput(wt3).prConfig, copilotReview: false },
				}),
			);
			await waitForCondition(async () => (await eng!.snapshotLedger()).flows["tri-code"]?.phase === "awaiting_ready_ack");
			assert.equal(botFixReceivedDiagnosis, true);
		} finally {
			if (eng) await eng.close();
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("tracks tool output-idle time, emits repeating hung-tool alerts, and enforces defaultBashTimeoutSec", async () => {
		// 1. Prompt hygiene reminds sub-agents not to swallow Gradle stdout with > /tmp/log 2>&1
		const implPrompt = buildImplementPrompt(makeInput("/tmp/wt"));
		assert.match(implPrompt, /do NOT silence stdout/i);

		// 2. ToolProgressTracker distinguishes active builds (incl. droppedBytes growth) from silent hangs and repeats alerts
		const tracker = new ToolProgressTracker();
		const T0 = 1_700_000_000_000;
		const args = new Map([["c1", "./gradlew :zeebe:broker:test"], ["c2", "waiting for coordinator"]]);

		// t=0m: start running bash + sleeping ask_coordinator
		const slotAt = (output: string, droppedBytes = 0) => [
			{ callId: "c1", name: "bash", status: "running" as const, output, droppedBytes, droppedLines: 0 },
			{ callId: "c2", name: "ask_coordinator", status: "sleeping" as const },
		];
		tracker.observe("f1", slotAt("> Task :compileJava"), T0);

		// t=3m: fresh output arrives (via droppedBytes bump even if output text unchanged) -> active, NO alert
		const t3 = T0 + 3 * 60_000;
		const timings3 = tracker.observe("f1", slotAt("> Task :test", 128), t3);
		assert.equal(timings3.get("c1")?.elapsedMs, 3 * 60_000);
		assert.equal(timings3.get("c1")?.idleMs, 0);
		const actActive = deriveLiveActivity({
			flowId: "f1",
			conversationId: 1,
			live: { run: { turns: 2 }, tools: slotAt("> Task :test", 128) } as any,
			usageCostUsd: 0,
			callArgs: args,
			toolTimings: timings3,
		});
		assert.match(actActive.summary, /\[3m · active\]/);
		assert.equal(tracker.collectHungAlerts("f1", slotAt("> Task :test", 128), args, t3).length, 0);

		// t=8m: 5m of complete silence since t=3m -> shows quiet 5m AND fires silent_hang alert #1 (ignoring sleeping c2)
		const t8 = T0 + 8 * 60_000;
		const timings8 = tracker.observe("f1", slotAt("> Task :test", 128), t8);
		const actSilent = deriveLiveActivity({
			flowId: "f1",
			conversationId: 1,
			live: { run: { turns: 2 }, tools: slotAt("> Task :test", 128) } as any,
			usageCostUsd: 0,
			callArgs: args,
			toolTimings: timings8,
		});
		assert.match(actSilent.summary, /\[8m · quiet 5m\]/);
		const alerts1 = tracker.collectHungAlerts("f1", slotAt("> Task :test", 128), args, t8);
		assert.equal(alerts1.length, 1);
		assert.equal(alerts1[0]?.reason, "silent_hang");
		assert.equal(alerts1[0]?.alertCount, 1);

		// t=10m: within 5m repeat cooldown -> suppressed
		const t10 = T0 + 10 * 60_000;
		tracker.observe("f1", slotAt("> Task :test", 128), t10);
		assert.equal(tracker.collectHungAlerts("f1", slotAt("> Task :test", 128), args, t10).length, 0);

		// t=13m: 5m past alert #1 -> REPEATS as alert #2!
		const t13 = T0 + 13 * 60_000;
		tracker.observe("f1", slotAt("> Task :test", 128), t13);
		const alerts2 = tracker.collectHungAlerts("f1", slotAt("> Task :test", 128), args, t13);
		assert.equal(alerts2.length, 1);
		assert.equal(alerts2[0]?.alertCount, 2);

		// 3. Config loads defaultBashTimeoutSec (default 900) and PrFlowEngine enforces it when bash omits `timeout`!
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-flow-bash-timeout-"));
		const dbPath = path.join(tmpDir, "flow.sqlite");
		const isolated = { hostConfigPath: path.join(tmpDir, "host.json") };
		assert.equal(loadProjectFlowConfig(tmpDir, isolated).defaultBashTimeoutSec, 900);
		fs.writeFileSync(path.join(tmpDir, ".pr-flow.json"), JSON.stringify({ defaultBashTimeoutSec: 600 }));
		assert.equal(loadProjectFlowConfig(tmpDir, isolated).defaultBashTimeoutSec, 600);

		const { faux, models } = makeModelsWithFaux();
		let sawTimeoutError = false;
		faux.setResponses([
			// Turn 1: sub-agent runs `sleep 5` WITHOUT specifying `timeout`
			fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 5" })], { stopReason: "toolUse" }),
			// Turn 2: verify the tool result reported the 1s default timeout!
			async (ctx) => {
				const last = ctx.messages.at(-1) as { role?: string; isError?: boolean; content?: Array<{ text?: string }> } | undefined;
				const text = last?.content?.map((c) => c.text ?? "").join(" ") ?? "";
				if (last?.isError && /timed out after 1 seconds/i.test(text)) {
					sawTimeoutError = true;
				}
				return fauxAssistantMessage("Handled timeout cleanly.");
			},
			fauxAssistantMessage("Draft description."),
		]);

		const gateway: GitHubGateway = {
			async pushBranch() {},
			async getHeadSha() { return "sha-to"; },
			async getDiffStat() { return "0 files"; },
			async getCommitLog() { return "- sha-to test"; },
			async openDraftPr() { return { number: 999, url: "https://github.com/org/repo/pull/999", nodeId: "PR_999", reused: false, notes: [] }; },
			async updatePrBody() {},
			async pollPrSnapshot() { return baseSnapshot({ number: 999, id: "PR_999", headRefOid: "sha-to" }); },
			async requestCopilotReview() {},
			async markPrReady() { return { notes: [] }; },
			async replyToReviewComment() {},
			async replyToIssueComment() {},
			async resolveReviewThread() {},
			async setIssueStatus() {},
			async runHook() {},
		};

		let eng: PrFlowEngine | undefined;
		try {
			const storage = await openNodeSqliteStorage(dbPath);
			eng = await PrFlowEngine.open({
				storage,
				projectRoot: tmpDir,
				models,
				gateway,
				defaultBashTimeoutSec: 1,
				startScheduling: true,
			});
			await eng.startFlow(
				makeInput(tmpDir, {
					flowId: "timeout-guard",
					projectRoot: tmpDir,
					simplify: false,
					pollActiveMs: 25,
					pollQuietMs: 25,
					prConfig: { ...makeInput(tmpDir).prConfig, copilotReview: false },
				}),
			);
			await waitForCondition(async () => (await eng!.snapshotLedger()).flows["timeout-guard"]?.phase === "awaiting_ready_ack", 8_000);
			assert.equal(sawTimeoutError, true);
		} finally {
			if (eng) await eng.close();
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("prevents false CI-green when a workflow CheckSuite is QUEUED with 0 CheckRuns, or when checks are truncated / rollup is FAILURE", () => {
		// 1. Reproduce the exact camunda/camunda 3.5m post-push gap:
		//    44 fast checks all SUCCESS + rollupState SUCCESS, while CI CheckSuite is QUEUED with 0 CheckRuns yet!
		const checks = [
			{ name: "PR-issue link", workflow: "Release-notes PR-gate", status: "COMPLETED", conclusion: "SUCCESS" },
			{ name: "Gradle / Experimental Checks", workflow: "Gradle CI", status: "COMPLETED", conclusion: "SUCCESS" },
		];
		appendPendingWorkflowSuites(checks, [
			// App-only suite with workflowRun: null must be IGNORED (never blocks green!)
			{ status: "QUEUED", conclusion: null, workflowRun: null },
			// Real Actions workflow suite queued with 0 CheckRuns yet -> MUST keep CI pending!
			{ status: "QUEUED", conclusion: null, workflowRun: { createdAt: "2026-12-15T02:41:17Z", workflow: { name: "CI" } } },
			// Completed workflow suite -> ignored
			{ status: "COMPLETED", conclusion: "SUCCESS", workflowRun: { createdAt: "2026-12-15T02:41:17Z", workflow: { name: "Gradle CI" } } },
		]);
		const clsQueued = classifyPrChecks(checks, false, [], { rollupState: "SUCCESS", checksTruncated: false });
		assert.equal(clsQueued.state, "pending");
		assert.equal(clsQueued.pendingCount, 1);
		assert.equal(checks.filter((c) => c.workflow === "CI").length, 1);

		// Calling appendPendingWorkflowSuites when CI already has a pending check must not duplicate it
		appendPendingWorkflowSuites(checks, [
			{ status: "IN_PROGRESS", conclusion: null, workflowRun: { createdAt: "2026-12-15T02:41:17Z", workflow: { name: "CI" } } },
		]);
		assert.equal(checks.filter((c) => c.workflow === "CI").length, 1);

		// Ignored workflow CheckSuite on a stacked PR still stays green
		const stackedChecks = [{ name: "PR-issue link", workflow: "Release-notes PR-gate", status: "COMPLETED", conclusion: "SUCCESS" }];
		appendPendingWorkflowSuites(stackedChecks, [
			{ status: "QUEUED", conclusion: null, workflowRun: { createdAt: "2026-12-15T02:41:17Z", workflow: { name: "Check Licenses" } } },
		]);
		const clsStacked = classifyPrChecks(stackedChecks, true, [{ workflow: "Check Licenses", whenStacked: true }], {
			rollupState: "SUCCESS",
		});
		assert.equal(clsStacked.state, "success");

		// 2. Fail-closed on checksTruncated === true (never declare green!)
		const greenPage = [{ name: "Lint", workflow: "CI", status: "COMPLETED", conclusion: "SUCCESS" }];
		const clsTruncPending = classifyPrChecks(greenPage, false, [], { rollupState: "SUCCESS", checksTruncated: true });
		assert.equal(clsTruncPending.state, "pending");
		const clsTruncFail = classifyPrChecks(greenPage, false, [], { rollupState: "FAILURE", checksTruncated: true });
		assert.equal(clsTruncFail.state, "failure");

		// 3. Fail-closed on rollupState FAILURE when no failing check was ignored, while still honoring explicit ignoreChecks
		const clsRollupFail = classifyPrChecks(greenPage, false, [], { rollupState: "FAILURE", checksTruncated: false });
		assert.equal(clsRollupFail.state, "failure");

		const ignoredFailChecks = [
			{ name: "Lint", workflow: "CI", status: "COMPLETED", conclusion: "SUCCESS" },
			{ name: "License Check", workflow: "Check Licenses", status: "COMPLETED", conclusion: "FAILURE" },
		];
		const clsIgnoredFail = classifyPrChecks(
			ignoredFailChecks,
			true,
			[{ workflow: "Check Licenses", whenStacked: true }],
			{ rollupState: "FAILURE", checksTruncated: false },
		);
		assert.equal(clsIgnoredFail.state, "success");

		// 4. Superseded historical failure (older FAILURE replaced by newer SUCCESS on same SHA, not truncated) -> green!
		const supersededChecks = [
			{ name: "check-results", workflow: "CI", status: "COMPLETED", conclusion: "FAILURE", timestamp: "2026-12-15T11:07:48Z" },
			{ name: "check-results", workflow: "CI", status: "COMPLETED", conclusion: "SUCCESS", timestamp: "2026-12-15T11:30:00Z" },
		];
		const clsSuperseded = classifyPrChecks(supersededChecks, false, [], { rollupState: "FAILURE", checksTruncated: false });
		assert.equal(clsSuperseded.state, "success");
		// But if truncated, still fail closed even if a superseded failure was seen on page 1
		const clsSupersededTrunc = classifyPrChecks(supersededChecks, false, [], { rollupState: "FAILURE", checksTruncated: true });
		assert.equal(clsSupersededTrunc.state, "failure");
	});

	it("scales poll delays when GraphQL quota is low, skips page-2 on known green SHAs, and trims late CODEOWNERS reviewers on first human_review_loop poll", async () => {
		const T0 = 1_700_000_000_000;
		assert.equal(scalePollDelayForRateLimit(45_000, { remaining: 2500 }, T0), 45_000);
		assert.equal(scalePollDelayForRateLimit(45_000, { remaining: 800 }, T0), 120_000);
		assert.equal(scalePollDelayForRateLimit(45_000, { remaining: 300 }, T0), 240_000);
		assert.equal(
			scalePollDelayForRateLimit(45_000, { remaining: 20, resetAt: new Date(T0 + 180_000).toISOString() }, T0),
			185_000,
		);
		// Synthetic <1s test poll intervals stay untouched
		assert.equal(scalePollDelayForRateLimit(30, { remaining: 10 }, T0), 30);

		// Verify pollPrSnapshot skips page 2 when knownGreenSha matches & rollupState is SUCCESS
		let gqlCalls = 0;
		const mockExec: ExecFn = async (_cmd, _args, opts) => {
			gqlCalls++;
			const body = JSON.parse(opts?.stdin ?? "{}") as { query?: string };
			assert.ok(!body.query?.includes("after: $cursor"), "should not paginate page 2 on known-green unchanged SHA");
			return {
				exitCode: 0,
				stderr: "",
				stdout: JSON.stringify({
					data: {
						rateLimit: { remaining: 4200, cost: 1, resetAt: "2026-12-15T16:00:00Z" },
						repository: {
							pullRequest: {
								id: "PR_1",
								number: 73490,
								url: "https://github.com/org/repo/pull/73490",
								title: "test",
								state: "OPEN",
								isDraft: false,
								headRefName: "b",
								baseRefName: "main",
								headRefOid: "sha-green",
								mergeable: "MERGEABLE",
								author: { login: "alice" },
								reviewRequests: { nodes: [] },
								commits: {
									nodes: [
										{
											commit: {
												checkSuites: { nodes: [] },
												statusCheckRollup: {
													state: "SUCCESS",
													contexts: {
														pageInfo: { hasNextPage: true, endCursor: "MTAw" },
														nodes: [{ name: "Lint", status: "COMPLETED", conclusion: "SUCCESS" }],
													},
												},
											},
										},
									],
								},
								reviews: { nodes: [] },
								reviewThreads: { nodes: [] },
								comments: { nodes: [] },
							},
						},
					},
				}),
			};
		};
		const gwMock = createGitHubGateway(mockExec);
		const snap = await gwMock.pollPrSnapshot("org/repo", 73490, { knownGreenSha: "sha-green" });
		assert.equal(gqlCalls, 1);
		assert.equal(snap.rateLimit?.remaining, 4200);
		assert.equal(snap.checksTruncated, false);

		// Verify second-pass trimRequestedReviewers runs once on human_review_loop entry
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-flow-trim-late-"));
		const dbPath = path.join(tmpDir, "flow.sqlite");
		const { models } = makeModelsWithFaux();
		const trimmedCalls: string[][] = [];
		let polls = 0;

		const gateway: GitHubGateway = {
			async pushBranch() {},
			async getHeadSha() { return "sha-1"; },
			async getDiffStat() { return "1 file"; },
			async getCommitLog() { return "- sha-1 feat"; },
			async openDraftPr() { return { number: 700, url: "u", nodeId: "N", reused: false, notes: [] }; },
			async updatePrBody() {},
			async pollPrSnapshot() {
				polls++;
				return baseSnapshot({
					number: 700,
					id: "N",
					state: polls >= 3 ? "MERGED" : "OPEN",
					isDraft: false,
					headRefOid: "sha-1",
					requestedReviewers: ["npepinpe", "mkavanagh", "deepthidevaki"],
				});
			},
			async requestCopilotReview() {},
			async markPrReady() { return { notes: [] }; },
			async trimRequestedReviewers(_repo, _pr, current, desired) {
				const desiredSet = new Set(desired);
				const removed = current.filter((r) => !desiredSet.has(r));
				trimmedCalls.push(removed);
				return removed;
			},
			async replyToReviewComment() {},
			async replyToIssueComment() {},
			async resolveReviewThread() {},
			async setIssueStatus() {},
			async runHook() {},
		};

		let eng: PrFlowEngine | undefined;
		try {
			const storage = await openNodeSqliteStorage(dbPath);
			eng = await PrFlowEngine.open({ storage, projectRoot: tmpDir, models, gateway, startScheduling: true });
			await eng.startFlow(
				makeInput(tmpDir, {
					flowId: "late-trim",
					startPhase: "human_review_loop",
					prNumber: 700,
					pollActiveMs: 25,
					pollQuietMs: 25,
					prConfig: {
						...makeInput(tmpDir).prConfig,
						reviewers: ["npepinpe"],
						trimAutoReviewers: true,
					},
				}),
			);
			await waitForCondition(async () => (await eng!.snapshotLedger()).flows["late-trim"]?.phase === "done");
			assert.equal(trimmedCalls.length, 1);
			assert.deepEqual(trimmedCalls[0], ["mkavanagh", "deepthidevaki"]);
		} finally {
			if (eng) await eng.close();
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("prioritizes working and needs-attention flows in the above-editor widget and omits quiet human_review_loop PRs", () => {
		const mk = (id: string, phase: string, extra: Record<string, unknown> = {}) => ({
			flowId: id,
			taskId: 1,
			title: id,
			repo: "org/repo",
			worktree: "/tmp/wt",
			branch: id,
			baseBranch: "main",
			phase,
			statusLine: phase,
			reviewRound: 0,
			botFixRound: 0,
			createdAt: 1000,
			updatedAt: 1000,
			totalCostUsd: 0,
			...extra,
		});

		const flows = [
			mk("hr-quiet-1", "human_review_loop", { updatedAt: 9000 }),
			mk("hr-quiet-2", "human_review_loop", { updatedAt: 8000 }),
			mk("hr-quiet-3", "human_review_loop", { updatedAt: 7000 }),
			mk("hr-quiet-4", "human_review_loop", { updatedAt: 6000 }),
			mk("draft-poll", "bot_review_loop", { updatedAt: 5000 }),
			mk("queued-build", "wait_local_slot", { updatedAt: 4000 }),
			mk("needs-ack", "awaiting_ready_ack", { updatedAt: 3000, pendingAttention: { kind: "ready_for_human_gate", summary: "Review" } }),
			mk("working-impl", "implement", { activeConversationId: 42, updatedAt: 2000 }),
			mk("hr-working", "human_fix", { activeConversationId: 43, updatedAt: 2500 }),
		] as any;

		const views = buildActiveFlowViews({ flows, pendingNotifications: [] }, new Map());
		const rows = decisionRows(createEmptyStore("/tmp"), views);
		assert.deepEqual(rows.filter(r => r.tier < 3).map(r => r.flow?.flowId),
			["needs-ack", "hr-working", "working-impl", "draft-poll", "queued-build"]);
		assert.equal(rows.filter(r => r.tier === 3).length, 4);
	});

	it("waits for all non-ignored pending checks to finish before running ci_triage on external StatusContext failures", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-flow-snyk-wait-"));
		const dbPath = path.join(tmpDir, "flow.sqlite");
		const { faux, models } = makeModelsWithFaux();
		let pollCount = 0;
		let triagePoll = 0;

		const gateway: GitHubGateway = {
			async pushBranch() {},
			async getHeadSha() {
				return "sha-snyk-1";
			},
			async getDiffStat() {
				return "1 file changed";
			},
			async getCommitLog() {
				return "- sha-snyk-1 feat: test";
			},
			async openDraftPr() {
				return { number: 73659, url: "https://github.com/org/repo/pull/73659", nodeId: "PR_73659", reused: false, notes: [] };
			},
			async updatePrBody() {},
			async pollPrSnapshot() {
				pollCount++;
				if (pollCount <= 2) {
					// External StatusContext ERROR while real GHA checks are still IN_PROGRESS -> MUST NOT triage yet!
					return baseSnapshot({
						number: 73659,
						headRefOid: "sha-snyk-1",
						rollupState: "FAILURE",
						checks: [
							{ name: "license/snyk (team-operate)", status: "COMPLETED", conclusion: "ERROR" },
							{ name: "Java Checks", workflow: "CI", status: "IN_PROGRESS", conclusion: "" },
						],
					});
				}
				// Now all pending checks settled -> safe to triage!
				return baseSnapshot({
					number: 73659,
					headRefOid: "sha-snyk-1",
					rollupState: "FAILURE",
					checks: [
						{ name: "license/snyk (team-operate)", status: "COMPLETED", conclusion: "ERROR" },
						{ name: "Java Checks", workflow: "CI", status: "COMPLETED", conclusion: "SUCCESS" },
					],
				});
			},
			async requestCopilotReview() {},
			async markPrReady() {
				return { notes: [] };
			},
			async replyToReviewComment() {},
			async replyToIssueComment() {},
			async resolveReviewThread() {},
			async setIssueStatus() {},
			async runHook() {},
		};

		faux.setResponses([
			async () => {
				triagePoll = pollCount;
				return fauxAssistantMessage("Snyk quota error.\nCI_TRIAGE_VERDICT: UNRELATED_FLAKE");
			},
		]);

		let eng: PrFlowEngine | undefined;
		try {
			const storage = await openNodeSqliteStorage(dbPath);
			eng = await PrFlowEngine.open({ storage, projectRoot: tmpDir, models, gateway, startScheduling: true });
			await eng.startFlow(
				makeInput(tmpDir, {
					flowId: "snykwait",
					startPhase: "bot_review_loop",
					prNumber: 73659,
					pollActiveMs: 30,
					pollQuietMs: 30,
					models: { ...makeInput(tmpDir).models, ciTriage: makeInput(tmpDir).models.fix },
					prConfig: { ...makeInput(tmpDir).prConfig, copilotReview: false },
				}),
			);

			await waitForCondition(
				async () => (await eng!.snapshotLedger()).flows["snykwait"]?.phase === "awaiting_human_decision",
			);
			assert.equal(triagePoll, 3, "ci_triage must wait until all non-ignored IN_PROGRESS checks settle");
		} finally {
			if (eng) await eng.close();
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("unifies .shepherd.json flow block with host.json defaults and migrates legacy pr-flow SQLite store", () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "shepherd-unify-"));
		const projectDir = path.join(tmpDir, "proj");
		const stateDir = path.join(tmpDir, "shepherd-state");
		const legacyDir = path.join(tmpDir, "pr-flow-state");
		const hostPath = path.join(stateDir, "host.json");
		fs.mkdirSync(projectDir, { recursive: true });
		fs.mkdirSync(stateDir, { recursive: true });
		fs.mkdirSync(legacyDir, { recursive: true });

		try {
			fs.writeFileSync(
				hostPath,
				JSON.stringify({
					maxConcurrentLocalSteps: 3,
					defaultBashTimeoutSec: 720,
					env: { JAVA_HOME: "/opt/java-25", HOST_FLAG: "1" },
				}),
			);
			fs.writeFileSync(
				path.join(projectDir, ".shepherd.json"),
				JSON.stringify({
					repo: "org/repo",
					ignoreChecks: [{ namePrefix: "license/snyk" }],
					flow: {
						maxReviewRounds: 4,
						env: { PROJ_FLAG: "yes" },
						pr: { labels: ["component/zeebe"], trimAutoReviewers: true },
					},
				}),
			);

			const cfg = loadProjectFlowConfig(projectDir, { hostConfigPath: hostPath });
			assert.equal(cfg.repo, "org/repo");
			assert.equal(cfg.maxConcurrentLocalSteps, 3);
			assert.equal(cfg.defaultBashTimeoutSec, 720);
			assert.equal(cfg.maxReviewRounds, 4);
			assert.deepEqual(cfg.env, { JAVA_HOME: "/opt/java-25", HOST_FLAG: "1", PROJ_FLAG: "yes" });
			assert.deepEqual(cfg.ignoreChecks, [{ namePrefix: "license/snyk" }]);
			assert.deepEqual(cfg.pr.labels, ["component/zeebe"]);

			// Legacy SQLite migration -> ~/.pi/agent/shepherd/<slug>.flows.sqlite
			const paths = resolveStoragePaths(projectDir, { stateDir, legacyDir });
			fs.writeFileSync(paths.legacyDbPath, "sqlite-bytes");
			fs.writeFileSync(`${paths.legacyDbPath}-wal`, "wal-bytes");

			// Must refuse migration while legacy lock is present
			fs.writeFileSync(paths.legacyLockPath, JSON.stringify({ pid: process.pid }));
			assert.throws(() => migrateLegacyFlowStoreIfNeeded(projectDir, { stateDir, legacyDir }), /already active/);
			assert.equal(fs.existsSync(paths.dbPath), false);

			// A stale PID must not strand the legacy database.
			fs.writeFileSync(paths.legacyLockPath, JSON.stringify({ pid: 2147483647 }));
			fs.mkdirSync(`${paths.dbPath}-wal`);
			assert.throws(() => migrateLegacyFlowStoreIfNeeded(projectDir, { stateDir, legacyDir }), /Cannot migrate/);
			assert.equal(fs.existsSync(paths.dbPath), false);
			assert.equal(fs.existsSync(paths.legacyDbPath), true);
			fs.rmdirSync(`${paths.dbPath}-wal`);
			assert.equal(migrateLegacyFlowStoreIfNeeded(projectDir, { stateDir, legacyDir }), true);
			assert.equal(fs.readFileSync(paths.dbPath, "utf8"), "sqlite-bytes");
			assert.equal(fs.readFileSync(`${paths.dbPath}-wal`, "utf8"), "wal-bytes");
			assert.equal(fs.existsSync(legacyDir), false);
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("auto-checks repo PR template no-issue opt-out checkbox for unlinked PRs in composePrBody", () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-tpl-"));
		try {
			fs.mkdirSync(path.join(tmpDir, ".github"), { recursive: true });
			fs.writeFileSync(
				path.join(tmpDir, ".github", "pull_request_template.md"),
				"## Description\n\n## Related issues\n\n- [ ] This PR does not need a linked issue (no tracked issue)\n",
			);
			const optOut = detectNoIssueOptOutLine(tmpDir);
			fs.writeFileSync(path.join(tmpDir, ".github", "pull_request_template.md"), "- [ ] There are no issues with backward compatibility");
			assert.equal(detectNoIssueOptOutLine(tmpDir), undefined);
			assert.equal(optOut, "- [x] This PR does not need a linked issue (no tracked issue)");
			const unlinked = composePrBody("Small refactor.", "refactor: tidy", undefined, false, optOut);
			assert.ok(unlinked.includes("## Related issues\n\n- [x] This PR does not need a linked issue (no tracked issue)"));
			const linked = composePrBody("Fixes bug.", "fix: bug", 71705, false, optOut);
			assert.ok(linked.includes("Relates to #71705"));
			assert.ok(!linked.includes("does not need a linked issue"));
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("classifyPrChecks treats CANCELLED checks as explaining rollupState=FAILURE (unless truncated) and human_review_loop wakes Coordinator once on clean approval", async () => {
		// 1. CANCELLED check explains GitHub aggregate rollupState="FAILURE" when not truncated
		const passingPlusCancelled = [
			{ name: "Java Checks", workflow: "CI", status: "COMPLETED", conclusion: "SUCCESS" },
			{ name: "PR-issue link", workflow: "Release-notes PR-gate", status: "COMPLETED", conclusion: "CANCELLED" },
		];
		const ok = classifyPrChecks(passingPlusCancelled, false, [], { rollupState: "FAILURE", checksTruncated: false });
		assert.equal(ok.state, "success");
		assert.equal(ok.failedChecks.length, 0);

		const trunc = classifyPrChecks(passingPlusCancelled, false, [], { rollupState: "FAILURE", checksTruncated: true });
		assert.equal(trunc.state, "failure");
		assert.equal(trunc.failedChecks.length, 1);

		// Exact PR #73674 reproduction: superseded CANCELLED run followed by newer SUCCESS run leaves GitHub rollupState="FAILURE"
		const supersededCancelled = [
			{ name: "Java Checks", workflow: "CI", status: "COMPLETED", conclusion: "SUCCESS", timestamp: "2026-12-15T22:30:00Z" },
			{ name: "PR-issue link", workflow: "Release-notes PR-gate", status: "COMPLETED", conclusion: "CANCELLED", timestamp: "2026-12-15T22:29:33Z" },
			{ name: "PR-issue link", workflow: "Release-notes PR-gate", status: "COMPLETED", conclusion: "SUCCESS", timestamp: "2026-12-15T22:29:58Z" },
		];
		const supCancel = classifyPrChecks(supersededCancelled, false, [], { rollupState: "FAILURE", checksTruncated: false });
		assert.equal(supCancel.state, "success");
		assert.equal(supCancel.failedChecks.length, 0);

		// 2. Clean human APPROVED review + green CI wakes Coordinator once per SHA without blocking human_review_loop
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flow-approved-wake-"));
		const stats = createEmptyCiTimingStats();
		const store = createEmptyStore(tmpDir);
		const dbPath = path.join(tmpDir, "flows.sqlite");
		let pollCount = 0;
		let currentSnap = baseSnapshot({
			number: 73490,
			id: "PR_73490",
			isDraft: false,
			headRefOid: "sha-clean-1",
			reviewDecision: "REVIEW_REQUIRED",
			reviews: [],
		});

		const gateway: GitHubGateway = {
			async pushBranch() {},
			async getHeadSha() { return currentSnap.headRefOid; },
			async getDiffStat() { return "1 file"; },
			async getCommitLog() { return "- sha-clean-1"; },
			async openDraftPr() { return { number: 73490, url: currentSnap.url, nodeId: "PR_73490", reused: false, notes: [] }; },
			async updatePrBody() {},
			async pollPrSnapshot() {
				pollCount++;
				if (pollCount >= 2) {
					currentSnap = {
						...currentSnap,
						reviewDecision: "APPROVED",
						reviews: [
							{
								id: "rev-approve-1",
								author: "nicpuppa",
								actorKind: "human",
								state: "APPROVED",
								body: "",
								commitOid: currentSnap.headRefOid,
							},
						],
					};
				}
				return currentSnap;
			},
			async requestCopilotReview() {},
			async markPrReady() { return { notes: [] }; },
			async replyToReviewComment() {},
			async replyToIssueComment() {},
			async resolveReviewThread() {},
			async setIssueStatus() {},
			async runHook() {},
		};

		let eng: PrFlowEngine | undefined;
		try {
			const storage = await openNodeSqliteStorage(dbPath);
			const { models } = makeModelsWithFaux();
			eng = await PrFlowEngine.open({
				storage,
				projectRoot: tmpDir,
				models,
				gateway,
				startScheduling: true,
				callbacks: { getCiStats: () => stats, onPrPolled: pr => recordFlowPr(store, pr, Date.now()) },
			});
			await eng.startFlow(
				makeInput(tmpDir, {
					flowId: "approved-wake",
					projectRoot: tmpDir,
					startPhase: "human_review_loop",
					prNumber: 73490,
					pollActiveMs: 25,
					pollQuietMs: 25,
				}),
			);
			await waitForCondition(async () => {
				const l = await eng!.snapshotLedger();
				return l.pendingNotifications.some((n) => n.flowId === "approved-wake" && n.message.includes("@nicpuppa"));
			}, 5_000);

			// Wait a few more poll cycles on the same SHA and verify we only notified ONCE
			const pollsAtNotify = pollCount;
			await waitForCondition(async () => pollCount >= pollsAtNotify + 3, 5_000);
			const ledger = await eng.snapshotLedger();
			const approvalNotes = ledger.pendingNotifications.filter(
				(n) => n.flowId === "approved-wake" && n.message.includes("ready to merge"),
			);
			assert.equal(approvalNotes.length, 1);
			assert.equal(approvalNotes[0]!.kind, "milestone");
			assert.ok(approvalNotes[0]!.message.includes("#73490"));
			assert.ok(approvalNotes[0]!.message.includes("@nicpuppa"));
			assert.equal(ledger.flows["approved-wake"]?.phase, "human_review_loop");

			currentSnap = { ...currentSnap, inMergeQueue: true, mergeQueueEntry: {
				position: 4, state: "AWAITING_CHECKS", checks: [], estimatedTimeToMergeSec: 1200,
				peers: [{ position: 2, prNumber: 42, state: "UNMERGEABLE", checks: [] }],
			} };
			const tracked = () => Object.values(store.watchedPrs)[0];
			await waitForCondition(async () => tracked()?.inMergeQueue === true, 5_000);
			assert.deepEqual(passiveWatches(store), {});
			assert.equal(tracked()?.mergeQueuePosition, 4);
			assert.equal(tracked()?.mergeQueueEta?.aheadFailingPosition, 2);
			assert.deepEqual(tracked()?.mergeQueuePeers, ["#2 PR #42 Unmergeable"]);
			assert.equal(tracked()?.passedCount, 1);
			assert.deepEqual(tracked()?.approvers, ["nicpuppa"]);
			currentSnap = { ...currentSnap, inMergeQueue: false, mergeQueueEntry: undefined };
			await waitForCondition(async () => tracked()?.inMergeQueue === false, 5_000);
			assert.equal(tracked()?.mergeQueueState, undefined);
			assert.equal(tracked()?.mergeQueueEta, undefined);
		} finally {
			if (eng) await eng.close();
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("supports NO_ACTION in human_triage for celebratory APPROVED reviews and instructs rebase-only conflict resolution", async () => {
		// 1. parseTriageVerdict supports NO_ACTION while defaulting missing markers conservatively to SUBSTANTIAL
		assert.equal(parseTriageVerdict("TRIAGE_CLASSIFICATION: NO_ACTION\nTRIAGE_SUMMARY:\nPure approval.\nDRAFT_REPLY:\n").classification, "NO_ACTION");
		assert.equal(parseTriageVerdict("TRIAGE_CLASSIFICATION: SIMPLE_NIT\nTRIAGE_SUMMARY:\nTypo.\nDRAFT_REPLY:\nFixed.").classification, "SIMPLE_NIT");
		assert.equal(parseTriageVerdict("No marker here").classification, "SUBSTANTIAL");
		assert.equal(parseTriageVerdict("TRIAGE_CLASSIFICATION: SIMPLE_NIT\nTRIAGE_CLASSIFICATION: SUBSTANTIAL").classification, "SUBSTANTIAL");

		// 2. buildHumanFixPrompt mandates rebase --no-update-refs and forbids git merge on conflicts
		const conflictPrompt = buildHumanFixPrompt({
			input: makeInput("/tmp/wt"),
			prNumber: 73483,
			reason: "merge conflict",
			hasConflict: true,
		});
		assert.ok(conflictPrompt.includes("git rebase --no-update-refs origin/main"));
		assert.doesNotMatch(conflictPrompt, /--force-with-lease|git push/);
		assert.ok(conflictPrompt.includes("NEVER run `git merge`"));

		// 3. End-to-end: APPROVED review with celebratory body ("let's go 🚤 💸") goes through human_triage -> NO_ACTION -> skips human_fix -> wakes Coordinator as approved & CI green
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flow-triage-noaction-"));
		const dbPath = path.join(tmpDir, "flows.sqlite");
		const { models, faux } = makeModelsWithFaux();
		const promptsSeen: string[] = [];
		faux.setResponses([
			(ctx) => {
				const userText = ctx.messages
					.filter((m) => m.role === "user")
					.map((m) => (typeof m.content === "string" ? m.content : m.content.filter((b) => b.type === "text").map((b) => b.text).join("\n")))
					.join("\n");
				promptsSeen.push(userText);
				return fauxAssistantMessage(
					"TRIAGE_CLASSIFICATION: NO_ACTION\nTRIAGE_SUMMARY:\nCelebratory approval with no requested changes or remarks.\nDRAFT_REPLY:\n",
				);
			},
			...Array.from({ length: 3 }, () => async () => {
				promptsSeen.push("praise");
				return fauxAssistantMessage("TRIAGE_CLASSIFICATION: NO_ACTION");
			}),
		]);

		const approvedSnap = baseSnapshot({
			number: 73674,
			id: "PR_73674",
			isDraft: false,
			headRefOid: "sha-73674",
			reviewDecision: "APPROVED",
			reviews: [
				{
					id: "rev-cmur2",
					author: "cmur2",
					actorKind: "human",
					state: "APPROVED",
					body: "let's go 🚤 💸",
					commitOid: "sha-73674",
				},
			],
		});
		const gateway: GitHubGateway = {
			async pushBranch() {},
			async getHeadSha() { return "sha-73674"; },
			async getDiffStat() { return "1 file"; },
			async getCommitLog() { return "- sha-73674"; },
			async openDraftPr() { return { number: 73674, url: approvedSnap.url, nodeId: "PR_73674", reused: false, notes: [] }; },
			async updatePrBody() {},
			async pollPrSnapshot() {
				const review = approvedSnap.reviews[0]!;
				return { ...approvedSnap, reviews: [{ ...review, id: `praise-${Math.min(3, promptsSeen.length)}` }] };
			},
			async requestCopilotReview() {},
			async markPrReady() { return { notes: [] }; },
			async replyToReviewComment() {},
			async replyToIssueComment() {},
			async resolveReviewThread() {},
			async setIssueStatus() {},
			async runHook() {},
		};

		let eng: PrFlowEngine | undefined;
		try {
			const storage = await openNodeSqliteStorage(dbPath);
			eng = await PrFlowEngine.open({
				storage,
				projectRoot: tmpDir,
				models,
				gateway,
				startScheduling: true,
			});
			await eng.startFlow(
				makeInput(tmpDir, {
					flowId: "triage-no-action",
					projectRoot: tmpDir,
					startPhase: "human_review_loop",
					prNumber: 73674,
					pollActiveMs: 25,
					pollQuietMs: 25,
				}),
			);
			await waitForCondition(async () => {
				const l = await eng!.snapshotLedger();
				return l.pendingNotifications.some((n) => n.flowId === "triage-no-action" && n.message.includes("ready to merge"));
			}, 5_000);

			// Four consecutive praise reviews must not spend the three-round writer allowance.
			assert.equal(promptsSeen.length, 4);
			assert.ok(promptsSeen[0]!.includes("review_body · APPROVED"));
			assert.ok(promptsSeen[0]!.includes("let's go"));
			const ledger = await eng.snapshotLedger();
			assert.equal(ledger.flows["triage-no-action"]?.phase, "human_review_loop");
		} finally {
			if (eng) await eng.close();
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("ignores bot reviews/comments in human_review_loop, enforces scope guardrails, and caps consecutive unattended human_fix rounds", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-flow-human-bot-guard-"));
		const dbPath = path.join(tmpDir, "flow.sqlite");
		const promptsSeen: string[] = [];
		const { faux, models } = makeModelsWithFaux();
		faux.setResponses([
			(ctx) => {
				const text = ctx.messages.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n");
				promptsSeen.push(text);
				return fauxAssistantMessage([fauxText("Applied author comment.")]);
			},
			(ctx) => {
				const text = ctx.messages.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n");
				promptsSeen.push(text);
				return fauxAssistantMessage([fauxText("Applied second author comment.")]);
			},
		]);

		// Verify scope guardrails in both bot_fix and human_fix prompts
		const botPrompt = buildBotFixPrompt({
			input: makeInput(tmpDir, { projectRoot: tmpDir }),
			prNumber: 73684,
			failedChecks: [],
			botFeedback: [],
			round: 1,
		});
		assert.match(botPrompt, /Stay within the PR's scope/);
		assert.match(botPrompt, /ask_coordinator/);
		const humanPrompt = buildHumanFixPrompt({
			input: makeInput(tmpDir, { projectRoot: tmpDir }),
			prNumber: 73684,
			reason: "1 author comment(s)",
		});
		assert.match(humanPrompt, /Stay strictly within the PR's scope/);
		assert.match(humanPrompt, /ask_coordinator/);

		let pollNum = 0;
		const baseSnap: PrSnapshot = {
			number: 73684,
			id: "PR_73684",
			url: "https://github.com/org/repo/pull/73684",
			title: "feat: confirm backup timestamp",
			state: "OPEN",
			isDraft: false,
			headRefName: "feat/confirm-ts",
			baseRefName: "main",
			headRefOid: "754e960605900000000000000000000000000000",
			mergeable: "MERGEABLE",
			reviewDecision: "REVIEW_REQUIRED",
			inMergeQueue: false,
			author: "lenaschoenburg",
			requestedReviewers: ["nicpuppa"],
			checks: [{ name: "CI", status: "COMPLETED", conclusion: "SUCCESS" }],
			reviews: [
				{
					id: "PRR_copilot_ready",
					author: "copilot-pull-request-reviewer",
					actorKind: "bot",
					state: "COMMENTED",
					body: "Consider inventing _v2_ Elasticsearch indices and a new SBE field.",
					commitOid: "754e960605900000000000000000000000000000",
				},
			],
			threads: [
				{
					id: "PRRT_copilot_1",
					isResolved: false,
					isOutdated: false,
					path: "zeebe/protocol/cluster-management-protocol.xml",
					line: 42,
					comments: [
						{
							id: "PRRC_copilot_1",
							databaseId: 9001,
							author: "copilot-pull-request-reviewer",
							actorKind: "bot",
							body: "Add a new wire field here.",
							createdAt: "2026-12-17T10:12:00Z",
						},
					],
				},
				{
					id: "PRRT_bot_self_echo",
					isResolved: false,
					isOutdated: false,
					path: "zeebe/restore/RestorePointResolver.java",
					line: 10,
					comments: [
						{
							id: "PRRC_bot_root",
							databaseId: 9002,
							author: "copilot-pull-request-reviewer",
							actorKind: "bot",
							body: "Speculative edge case.",
							createdAt: "2026-12-17T10:12:00Z",
						},
						{
							id: "PRRC_self_reply_on_bot",
							databaseId: 9003,
							author: "lenaschoenburg",
							actorKind: "self",
							body: "Declined — out of scope.",
							createdAt: "2026-12-17T10:13:00Z",
						},
					],
				},
			],
			issueComments: [
				{
					id: "IC_pit_bot",
					databaseId: 9004,
					author: "github-actions[bot]",
					actorKind: "bot",
					body: "PIT Mutation Testing Report: 3 surviving mutations.",
					createdAt: "2026-12-17T10:15:00Z",
				},
			],
		};

		const gateway: GitHubGateway = {
			async pushBranch() {},
			async getHeadSha() { return baseSnap.headRefOid; },
			async getDiffStat() { return "1 file changed"; },
			async getCommitLog() { return "754e960 feat: confirm backup timestamp"; },
			async openDraftPr() { return { number: 73684, url: baseSnap.url, nodeId: "PR_73684", reused: false, notes: [] }; },
			async updatePrBody() {},
			async pollPrSnapshot() {
				pollNum++;
				// Polls 1-2: ONLY bot reviews/threads/comments + self reply on bot thread -> must NOT run human_fix!
				if (pollNum <= 2) return baseSnap;
				// Polls 3+: consecutive failing CI + new author self-comments (cap maxBotFixRounds=2 -> 3rd round must park!)
				return {
					...baseSnap,
					checks: [{ name: "CI", status: "COMPLETED", conclusion: "FAILURE" }],
					headRefOid: `sha${pollNum}000000000000000000000000000000000000`,
					issueComments: [
						...baseSnap.issueComments,
						{
							id: `IC_self_${pollNum}`,
							databaseId: 9100 + pollNum,
							author: "lenaschoenburg",
							actorKind: "self",
							body: `Please tweak step ${pollNum}`,
							createdAt: "2026-12-17T10:20:00Z",
						},
					],
				};
			},
			async requestCopilotReview() {},
			async markPrReady() { return { notes: [] }; },
			async replyToReviewComment() {},
			async replyToIssueComment() {},
			async resolveReviewThread() {},
			async setIssueStatus() {},
			async runHook() {},
		};

		let eng: PrFlowEngine | undefined;
		try {
			const storage = await openNodeSqliteStorage(dbPath);
			eng = await PrFlowEngine.open({
				storage,
				projectRoot: tmpDir,
				models,
				gateway,
				startScheduling: true,
			});
			await eng.startFlow(
				makeInput(tmpDir, {
					flowId: "human-bot-guard",
					projectRoot: tmpDir,
					startPhase: "human_review_loop",
					prNumber: 73684,
					maxBotFixRounds: 2,
					pollActiveMs: 25,
					pollQuietMs: 25,
				}),
			);

			// Wait until circuit-breaker parks after 2 unattended human_fix rounds (3rd consecutive trigger parks!)
			await waitForCondition(async () => {
				const l = await eng!.snapshotLedger();
				return l.flows["human-bot-guard"]?.phase === "awaiting_human_decision";
			}, 5_000);

			// Exactly 2 human_fix LLM calls ran (for the author/CI triggers), NEVER for Copilot/PIT bot comments!
			assert.equal(promptsSeen.length, 2);
			for (const p of promptsSeen) {
				assert.ok(!p.includes("copilot-pull-request-reviewer"), "Copilot feedback must never reach human_fix");
				assert.ok(!p.includes("PIT Mutation Testing"), "PIT bot comment must never reach human_fix");
				assert.ok(!p.includes("Declined — out of scope"), "Self reply on bot thread must not self-echo");
			}
			const ledger = await eng.snapshotLedger();
			assert.equal(ledger.flows["human-bot-guard"]?.pendingAttention?.kind, "stuck_or_failed");
			assert.match(ledger.flows["human-bot-guard"]?.statusLine ?? "", /auto-fix cap \(2\) reached/);
		} finally {
			if (eng) await eng.close();
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("caps Copilot/bot review fix rounds at maxBotReviewRounds (default 2) and proceeds cleanly to Ready gate", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-flow-bot-review-cap-"));
		const dbPath = path.join(tmpDir, "flow.sqlite");
		const promptsSeen: string[] = [];
		const { faux, models } = makeModelsWithFaux();
		faux.setResponses([
			(ctx) => {
				promptsSeen.push(ctx.messages.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n"));
				return fauxAssistantMessage([fauxText("Fixed round 1.\nBOT_FIX_VERDICT: FIXED")]);
			},
			(ctx) => {
				promptsSeen.push(ctx.messages.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n"));
				return fauxAssistantMessage([fauxText("Fixed round 2.\nBOT_FIX_VERDICT: FIXED")]);
			},
		]);

		let copilotRequests = 0;
		let botFixRuns = 0;
		let pollCount = 0;
		const makeSnap = (round: number): PrSnapshot => ({
			number: 73999,
			id: "PR_73999",
			url: "https://github.com/org/repo/pull/73999",
			title: "feat: bounded copilot rounds",
			state: "OPEN",
			isDraft: true,
			headRefName: "feat/bounded-copilot",
			baseRefName: "main",
			headRefOid: `sha-round-${round}`,
			mergeable: "MERGEABLE",
			reviewDecision: null,
			inMergeQueue: false,
			author: "lenaschoenburg",
			requestedReviewers: [],
			checks: [{ name: "CI", status: "COMPLETED", conclusion: "SUCCESS" }],
			reviews: [
				{
					id: `PRR_copilot_${round}`,
					author: "copilot-pull-request-reviewer",
					actorKind: "bot",
					state: "COMMENTED",
					body: `Copilot round ${round}`,
					commitOid: `sha-round-${round}`,
				},
			],
			threads: [
				{
					id: `PRRT_round_${round}`,
					isResolved: false,
					isOutdated: false,
					path: "src/Foo.java",
					line: 10 + round,
					comments: [
						{
							id: `PRRC_round_${round}`,
							databaseId: 7000 + round,
							author: "copilot-pull-request-reviewer",
							actorKind: "bot",
							body: `Copilot nit round ${round}`,
							createdAt: "2026-12-17T12:00:00Z",
						},
					],
				},
			],
			issueComments: [],
		});

		const gateway: GitHubGateway = {
			async pushBranch() {},
			async getHeadSha() { return `sha-round-${botFixRuns + 1}`; },
			async getDiffStat() { return "1 file changed"; },
			async getCommitLog() { return "abc1234 feat: bounded copilot rounds"; },
			async openDraftPr() { return { number: 73999, url: "https://github.com/org/repo/pull/73999", nodeId: "PR_73999", reused: false, notes: [] }; },
			async updatePrBody() {},
			async pollPrSnapshot() {
				pollCount++;
				// Each bot_fix completes and advances the PR to a new Copilot review round (1, 2, then 3)
				const round = Math.min(3, promptsSeen.length + 1);
				botFixRuns = promptsSeen.length;
				return makeSnap(round);
			},
			async requestCopilotReview() { copilotRequests++; },
			async markPrReady() { return { notes: [] }; },
			async replyToReviewComment() {},
			async replyToIssueComment() {},
			async resolveReviewThread() {},
			async setIssueStatus() {},
			async runHook() {},
		};

		let eng: PrFlowEngine | undefined;
		try {
			const storage = await openNodeSqliteStorage(dbPath);
			eng = await PrFlowEngine.open({
				storage,
				projectRoot: tmpDir,
				models,
				gateway,
				startScheduling: true,
			});
			await eng.startFlow(
				makeInput(tmpDir, {
					flowId: "copilot-cap-2",
					projectRoot: tmpDir,
					startPhase: "bot_review_loop",
					prNumber: 73999,
					maxBotFixRounds: 4,
					pollActiveMs: 25,
					pollQuietMs: 25,
				}),
			);

			// Round 1 & Round 2 bot_fix run; Round 3 Copilot thread is skipped and PR moves straight to Ready gate!
			await waitForCondition(async () => (await eng!.snapshotLedger()).flows["copilot-cap-2"]?.phase === "awaiting_ready_ack", 5_000);

			assert.equal(promptsSeen.length, 2, "Must run at most 2 bot-review fix rounds by default");
			assert.equal(copilotRequests, 0, "Already reviewed on initial SHA so no extra request needed");
			assert.ok(pollCount >= 3);
			const ledger = await eng.snapshotLedger();
			const readyNotif = ledger.pendingNotifications.find((n) => n.flowId === "copilot-cap-2" && n.message.includes("Ready-for-Human-Review"));
			assert.ok(readyNotif, "Should notify Coordinator for Ready gate");
			assert.match(readyNotif.message, /Bot review cap \(2\/2\) reached/);
			assert.ok((await eng.inspectProgress(ledger.flows["copilot-cap-2"]!)).progress.includes("Bot review 2/2"));
		} finally {
			if (eng) await eng.close();
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("tracks stacked PR base retargeting to main and authorizes conflict rebase onto origin/main", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-flow-retarget-"));
		const dbPath = path.join(tmpDir, "flows.sqlite");
		const promptsSeen: string[] = [];
		const pushes: Array<{ branch: string; head?: string; lease?: string }> = [];
		let headSha = "sha-old";
		let fixed = false;

		const { faux, models } = makeModelsWithFaux();
		faux.setResponses([
			(ctx) => {
				promptsSeen.push(ctx.messages.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n"));
				headSha = "sha-rebased";
				return fauxAssistantMessage([fauxText("Rebased cleanly onto origin/main and resolved conflict.")]);
			},
		]);

		const gateway: GitHubGateway = {
			async pushBranch(_wt, branch, update) {
				pushes.push({ branch, head: update?.head, lease: update?.lease });
				fixed = true;
			},
			async getHeadSha() { return headSha; },
			async getDiffStat() { return "1 file changed"; },
			async getCommitLog() { return "abc1234 feat: stacked child"; },
			async openDraftPr() { return { number: 74001, url: "https://github.com/org/repo/pull/74001", nodeId: "PR_74001", reused: false, notes: [] }; },
			async updatePrBody() {},
			async pollPrSnapshot() {
				return {
					id: "PR_74001",
					number: 74001,
					url: "https://github.com/org/repo/pull/74001",
					title: "feat: stacked child",
					state: "OPEN",
					isDraft: false,
					headRefName: "feat/child",
					baseRefName: "main", // GitHub auto-retargeted after feat/parent merged
					headRefOid: fixed ? "sha-rebased" : "sha-old",
					mergeable: fixed ? "MERGEABLE" : "CONFLICTING",
					reviewDecision: null,
					inMergeQueue: false,
					author: "lenaschoenburg",
					requestedReviewers: [],
					checks: [{ name: "CI", status: "COMPLETED", conclusion: "SUCCESS" }],
					reviews: [],
					threads: [],
					issueComments: [],
				};
			},
			async requestCopilotReview() {},
			async markPrReady() { return { notes: [] }; },
			async replyToReviewComment() {},
			async replyToIssueComment() {},
			async resolveReviewThread() {},
			async setIssueStatus() {},
			async runHook() {},
		};

		let eng: PrFlowEngine | undefined;
		try {
			const storage = await openNodeSqliteStorage(dbPath);
			eng = await PrFlowEngine.open({
				storage,
				projectRoot: tmpDir,
				models,
				gateway,
				startScheduling: true,
			});
			await eng.startFlow(
				makeInput(tmpDir, {
					flowId: "stacked-retarget",
					projectRoot: tmpDir,
					branch: "feat/child",
					baseBranch: "feat/parent",
					startPhase: "human_review_loop",
					prNumber: 74001,
					pollActiveMs: 25,
					pollQuietMs: 25,
				}),
			);

			await waitForCondition(async () => pushes.length === 1 && (await eng!.snapshotLedger()).flows["stacked-retarget"]?.phase === "human_review_loop", 5_000);
			assert.equal(promptsSeen.length, 1);
			assert.match(promptsSeen[0]!, /origin\/main/);
			assert.doesNotMatch(promptsSeen[0]!, /origin\/feat\/parent/);
			assert.deepEqual(pushes[0], { branch: "feat/child", head: "sha-rebased", lease: "sha-old" });
			const ledger = await eng.snapshotLedger();
			assert.equal(ledger.flows["stacked-retarget"]?.baseBranch, "main");
		} finally {
			if (eng) await eng.close();
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});
