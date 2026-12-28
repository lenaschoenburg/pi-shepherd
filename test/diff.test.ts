import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
	applyPollSnapshots,
	classifyChecks,
	createInitialWatermark,
	pickNextDispatchableItem,
	resolveWorktreeForBranch,
	syncWatermarkOnDone,
} from "../src/diff.ts";
import { classifyPrChecks, markReplacements, parseCheckContextNodes, parseContextNodes } from "../src/checks.ts";
import { fetchPrSnapshots, parseWorktreePorcelain, type ExecFn } from "../src/github.ts";
import { parseEpicTopology, selectEpicWatchPrNumbers, sortPrsInStackOrder } from "../src/epic.ts";
import {
	createEmptyStore,
	findEpicConfig,
	loadProjectIgnoreChecks,
	loadBotLogins,
	loadStore,
	resolveProjectRoot,
	saveStore,
} from "../src/store.ts";
import { passiveWatches, prDetails, recordFlowPr } from "../src/pr-status.ts";
import { buildWorkspaceView } from "../src/view.ts";
import { prKey, type PrSnapshot, type WatchedPr, type WatchStore, type WorktreeInfo } from "../src/types.ts";

function baseSnapshot(overrides: Partial<PrSnapshot> = {}): PrSnapshot {
	return {
		repo: "acme/app",
		number: 101,
		title: "feat: upload progress",
		url: "https://github.com/acme/app/pull/101",
		state: "OPEN",
		isDraft: false,
		headRefName: "feat/upload-progress",
		baseRefName: "feat/base-setting",
		headRefOid: "aaaa1111bbbb2222",
		mergeStateStatus: "BLOCKED",
		reviews: [],
		reviewThreads: [],
		issueComments: [],
		checks: [],
		...overrides,
	};
}

function addWatched(store: WatchStore, snap: PrSnapshot, extra: Partial<WatchedPr> = {}): WatchedPr {
	const key = prKey(snap.repo, snap.number);
	const w: WatchedPr = {
		repo: snap.repo,
		number: snap.number,
		title: snap.title,
		url: snap.url,
		headRefName: snap.headRefName,
		baseRefName: snap.baseRefName,
		isDraft: snap.isDraft,
		checkState: "green",
		addedAt: 1000,
		watermark: createInitialWatermark(snap),
		...extra,
	};
	store.watchedPrs[key] = w;
	return w;
}

describe("classifyChecks", () => {
	it("treats CANCELLED-only checks as non-failures", () => {
		const res = classifyChecks([
			{ kind: "check_run", name: "detect-changes", status: "COMPLETED", conclusion: "CANCELLED" },
			{ kind: "check_run", name: "Lint / Actionlint", status: "COMPLETED", conclusion: "CANCELLED" },
			{ kind: "check_run", name: "PR-issue link", status: "COMPLETED", conclusion: "CANCELLED" },
		]);
		assert.equal(res.failures.length, 0);
		assert.equal(res.cancelledOnly, true);
		assert.equal(res.allGreen, false);
	});

	it("deduplicates re-runs by latest timestamp so a passing rerun clears an earlier failure", () => {
		const res = classifyChecks([
			{
				kind: "check_run",
				name: "Unit Tests",
				workflowName: "CI",
				status: "COMPLETED",
				conclusion: "FAILURE",
				startedAt: "2026-12-08T10:00:00Z",
				completedAt: "2026-12-08T10:05:00Z",
			},
			{
				kind: "check_run",
				name: "Unit Tests",
				workflowName: "CI",
				status: "COMPLETED",
				conclusion: "SUCCESS",
				startedAt: "2026-12-08T10:10:00Z",
				completedAt: "2026-12-08T10:15:00Z",
			},
		]);
		assert.equal(res.failures.length, 0);
		assert.equal(res.passedCount, 1);
		assert.equal(res.allGreen, true);
	});

	it("keeps an in-progress rerun as pending rather than failing", () => {
		const res = classifyChecks([
			{
				kind: "check_run",
				name: "Unit Tests",
				workflowName: "CI",
				status: "COMPLETED",
				conclusion: "FAILURE",
				startedAt: "2026-12-08T10:00:00Z",
				completedAt: "2026-12-08T10:05:00Z",
			},
			{
				kind: "check_run",
				name: "Unit Tests",
				workflowName: "CI",
				status: "IN_PROGRESS",
				conclusion: null,
				startedAt: "2026-12-08T10:10:00Z",
			},
		]);
		assert.equal(res.failures.length, 0);
		assert.equal(res.pendingCount, 1);
		assert.equal(res.allGreen, false);
	});

	it("ignores configured checks on stacked PRs (and lets allGreen pass) while still catching them on main-targeting PRs", () => {
		const rules = [{ workflow: "License Check", whenStacked: true }];
		const checks = [
			{ kind: "check_run" as const, name: "Unit Tests", workflowName: "Gradle", status: "COMPLETED", conclusion: "SUCCESS" },
			{ kind: "check_run" as const, name: "Analyze runtime dependencies", workflowName: "License Check", status: "COMPLETED", conclusion: "FAILURE" },
			{ kind: "check_run" as const, name: "Analyze analytics dependencies", workflowName: "License Check", status: "COMPLETED", conclusion: "FAILURE" },
		];

		const onStacked = classifyChecks(checks, { baseRefName: "feat/object-store-gcs", ignoreChecks: rules });
		assert.equal(onStacked.failures.length, 0);
		assert.equal(onStacked.allGreen, true);

		const onMain = classifyChecks(checks, { baseRefName: "main", ignoreChecks: rules });
		assert.equal(onMain.failures.length, 2);
		assert.equal(onMain.allGreen, false);
	});
});

describe("applyPollSnapshots — reviews & comments", () => {
	it("shares check, review and cold queue facts without converting a delivery into a passive watch", () => {
		const store = createEmptyStore("/tmp");
		const snap = baseSnapshot({ isInMergeQueue: true, requestedReviewers: ["pat"],
			mergeQueueEntry: { position: 3, state: "QUEUED", checks: [], peers: [
				{ position: 2, state: "UNMERGEABLE", checks: [] },
			] },
			checks: [{ kind: "check_run", workflowName: "Build", name: "Tests", status: "COMPLETED", conclusion: "FAILURE" }],
			reviews: [{ id: "review", authorType: "User", authorLogin: "sam", body: "", state: "APPROVED", submittedAt: "" }],
		});
		const key = prKey(snap.repo, snap.number);
		const watched = addWatched(store, snap);
		applyPollSnapshots(store, [snap], { now: 10, viewerLogin: "me" });
		assert.match(prDetails(watched).join("\n"), /Queue #3 · ⚠ #2 failing · Queued.*Failing: Build \/ Tests.*Approved by @sam · Requested: @pat/s);
		const watermark = watched.watermark;
		watched.onGreen = "follow up";
		recordFlowPr(store, { repo: snap.repo, number: snap.number, title: "fresh", headRefName: "work", baseRefName: "main",
			url: snap.url, isDraft: false, checkState: "green" }, 20);
		assert.equal(passiveWatches(store)[key]?.watermark, watermark);
		assert.equal(store.watchedPrs[key]?.onGreen, "follow up");
		const other = createEmptyStore("/tmp");
		recordFlowPr(other, { repo: snap.repo, number: snap.number, title: "fresh", headRefName: "work", baseRefName: "main",
			url: snap.url, isDraft: false, checkState: "green" }, 30);
		assert.deepEqual(passiveWatches(other), {});
		assert.deepEqual(applyPollSnapshots(other, [snap], { now: 40, viewerLogin: "me" }).newItems, []);
		assert.equal(other.watchedPrs[key]?.watermark, undefined);
	});

	it("#73941: retires only owned passive items, advances watermarks and preserves onGreen", () => {
		const store = createEmptyStore("/tmp");
		const a = baseSnapshot();
		const b = baseSnapshot({ repo: "other/app" });
		const watched = addWatched(store, a);
		addWatched(store, b);
		const comment = { id: "old", body: "Automated report", createdAt: "", updatedAt: "", authorLogin: "Reports", authorType: "User" };
		const options = { now: 1, viewerLogin: "me", botLogins: ["reports"] };
		applyPollSnapshots(store, [{ ...a, issueComments: [comment] }], options);
		watched.onGreen = true;
		const event = { issueComments: [{ ...comment, id: "new" }], checks: [{ kind: "check_run" as const, name: "CI", status: "COMPLETED", conclusion: "SUCCESS" }] };
		const result = applyPollSnapshots(store, [{ ...a, ...event }, { ...b, ...event }], { ...options, ownedPrs: new Set([prKey(a.repo, a.number)]) });
		assert.equal(store.items[0]?.status, "done");
		assert.deepEqual(result.newItems.map(i => [i.repo, i.kind, i.actorKind]), [[a.repo, "ci_passed", "ci"], [b.repo, "pr_comment", "bot"]]);
		assert.ok(watched.watermark?.seenIssueCommentIds.includes("new"));
		assert.deepEqual(applyPollSnapshots(store, [{ ...a, ...event }], options).newItems, []);
	});

	it("layers botLogins and clears them across repositories", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bot-config-"));
		const sub = path.join(dir, "sub");
		try {
			fs.mkdirSync(sub);
			fs.writeFileSync(path.join(dir, ".shepherd.json"), JSON.stringify({ repo: "a/b", botLogins: ["reports"] }));
			assert.deepEqual(loadBotLogins(sub), ["reports"]);
			fs.writeFileSync(path.join(sub, ".shepherd.json"), JSON.stringify({ repo: "other/app" }));
			assert.deepEqual(loadBotLogins(sub), []);
		} finally { fs.rmSync(dir, { recursive: true, force: true }); }
	});
	it("coalesces bot reviews into one item per review and surfaces new bot issue comments once with HTML comments stripped", () => {
		const store = createEmptyStore("/tmp/proj", "acme/app");
		store.viewerLogin = "alice";

		const baseline = baseSnapshot();
		addWatched(store, baseline);

		const updated = baseSnapshot({
			reviews: [
				{
					id: "PRR_bot1",
					state: "COMMENTED",
					body: "Automated review across 4 files.",
					submittedAt: "2026-12-08T11:00:00Z",
					authorLogin: "review-bot",
					authorType: "Bot",
				},
				{
					id: "PRR_bot2",
					state: "COMMENTED",
					body: "Mutation report: 45 mutants, 39 killed.",
					submittedAt: "2026-12-08T11:10:00Z",
					authorLogin: "github-actions",
					authorType: "Bot",
				},
			],
			reviewThreads: [
				{
					id: "T1",
					isResolved: false,
					isOutdated: false,
					path: "Foo.java",
					line: 10,
					comments: [
						{
							id: "C1",
							body: "Possible NPE",
							createdAt: "2026-12-08T11:00:00Z",
							authorLogin: "review-bot",
							authorType: "Bot",
							reviewId: "PRR_bot1",
						},
					],
				},
				{
					id: "T2",
					isResolved: false,
					isOutdated: false,
					path: "Bar.java",
					line: 22,
					comments: [
						{
							id: "C2",
							body: "Close resource",
							createdAt: "2026-12-08T11:00:00Z",
							authorLogin: "review-bot",
							authorType: "Bot",
							reviewId: "PRR_bot1",
						},
					],
				},
				{
					id: "T3",
					isResolved: false,
					isOutdated: false,
					path: "Baz.java",
					line: 55,
					comments: [
						{
							id: "C3",
							body: "`term < 0L` boundary survives mutating to `term <= 0L`",
							createdAt: "2026-12-08T11:10:00Z",
							authorLogin: "github-actions",
							authorType: "Bot",
							reviewId: "PRR_bot2",
						},
					],
				},
			],
			issueComments: [
				{
					id: "IC_bot_alert",
					body: "<!-- state-blob: eyJmb28iOiJiYXIifQ== -->\n# ⚠️ New Flaky Tests Detected\n- BackupRestoreIT.shouldRestore",
					createdAt: "2026-12-08T11:05:00Z",
					updatedAt: "2026-12-08T11:05:00Z",
					authorLogin: "github-actions",
					authorType: "Bot",
				},
				{
					id: "IC_html_only",
					body: "<!-- empty-marker-only -->",
					createdAt: "2026-12-08T11:06:00Z",
					updatedAt: "2026-12-08T11:06:00Z",
					authorLogin: "github-actions",
					authorType: "Bot",
				},
			],
		});

		const diff = applyPollSnapshots(store, [updated], { now: 2000, viewerLogin: "alice" });
		assert.equal(diff.newItems.length, 3);

		const rev1 = diff.newItems[0]!;
		assert.equal(rev1.kind, "review_submitted");
		assert.equal(rev1.actorKind, "bot");
		assert.equal(rev1.details.threads?.length, 2);
		assert.match(rev1.summary, /bot @review-bot reviewed \(2 inline threads\)/);

		const rev2 = diff.newItems[1]!;
		assert.equal(rev2.kind, "review_submitted");
		assert.equal(rev2.actorKind, "bot");
		assert.equal(rev2.details.threads?.length, 1);
		assert.match(rev2.summary, /bot @github-actions reviewed \(1 inline thread\)/);

		const botComment = diff.newItems[2]!;
		assert.equal(botComment.kind, "pr_comment");
		assert.equal(botComment.actorKind, "bot");
		assert.match(botComment.summary, /New Flaky Tests Detected/);
		assert.doesNotMatch(botComment.details.issueCommentBody ?? "", /state-blob/);

		// Subsequent sticky edit of the same comment.id does NOT re-trigger
		const edited = baseSnapshot({
			...updated,
			issueComments: [
				{
					...updated.issueComments[0]!,
					body: "<!-- state-blob: updated -->\n# ⚠️ New Flaky Tests Detected (1/3 clean runs)",
					updatedAt: "2026-12-08T12:00:00Z",
				},
				updated.issueComments[1]!,
			],
		});
		const d2 = applyPollSnapshots(store, [edited], { now: 3000, viewerLogin: "alice" });
		assert.equal(d2.newItems.length, 0);
	});

	it("enqueues pr_approved on bare APPROVED reviews (auto-closing on merge queue entry) and review_submitted when APPROVED has comments", () => {
		const store = createEmptyStore("/tmp/proj", "acme/app");
		const baseline = baseSnapshot();
		addWatched(store, baseline);

		const bareApproved = baseSnapshot({
			reviews: [
				{
					id: "PRR_ok",
					state: "APPROVED",
					body: "",
					submittedAt: "2026-12-08T12:00:00Z",
					authorLogin: "bob",
					authorType: "User",
				},
			],
		});

		const d1 = applyPollSnapshots(store, [bareApproved], { now: 2000, viewerLogin: "alice" });
		assert.equal(d1.newItems.length, 1);
		assert.equal(d1.newItems[0]!.kind, "pr_approved");
		assert.equal(d1.newItems[0]!.actorKind, "human");
		assert.match(d1.newItems[0]!.summary, /@bob approved PR/);

		const enteredQueue = baseSnapshot({
			reviews: bareApproved.reviews,
			isInMergeQueue: true,
		});
		const dQueue = applyPollSnapshots(store, [enteredQueue], { now: 2500, viewerLogin: "alice" });
		assert.deepEqual(dQueue.autoClosedItemIds, [d1.newItems[0]!.id]);
		assert.equal(d1.newItems[0]!.status, "done");

		const approvedWithNote = baseSnapshot({
			reviews: [
				...bareApproved.reviews,
				{
					id: "PRR_note",
					state: "APPROVED",
					body: "LGTM, please rename foo before merge.",
					submittedAt: "2026-12-08T12:05:00Z",
					authorLogin: "carol",
					authorType: "User",
				},
			],
			isInMergeQueue: true,
		});
		const d2 = applyPollSnapshots(store, [approvedWithNote], { now: 3000, viewerLogin: "alice" });
		assert.equal(d2.newItems.length, 1);
		assert.equal(d2.newItems[0]!.kind, "review_submitted");
		assert.equal(d2.newItems[0]!.actorKind, "human");
		assert.match(d2.newItems[0]!.summary, /approved with comment/);
	});
});

describe("self-authorship vs. Pi reply self-echo", () => {
	it("captures author's own unresolved PR review comments as actorKind='self'", () => {
		const store = createEmptyStore("/tmp/proj", "acme/app");
		store.viewerLogin = "alice";
		const watched = addWatched(store, baseSnapshot());

		const selfReview = baseSnapshot({
			reviews: [
				{
					id: "PRR_self",
					state: "COMMENTED",
					body: "",
					submittedAt: "2026-12-08T13:00:00Z",
					authorLogin: "alice",
					authorType: "User",
				},
			],
			reviewThreads: [
				{
					id: "T_self",
					isResolved: false,
					isOutdated: false,
					path: "UploadProgress.java",
					line: 42,
					comments: [
						{
							id: "C_self",
							body: "Actually let's rename this helper to `readLatest`.",
							createdAt: "2026-12-08T13:00:00Z",
							authorLogin: "alice",
							authorType: "User",
							reviewId: "PRR_self",
						},
					],
				},
			],
			issueComments: [
				{
					id: "IC_self",
					body: "Please also add a javadoc note on durability.",
					createdAt: "2026-12-08T13:01:00Z",
					updatedAt: "2026-12-08T13:01:00Z",
					authorLogin: "alice",
					authorType: "User",
				},
			],
		});

		const diff = applyPollSnapshots(store, [selfReview], { now: 2000, viewerLogin: "alice" });
		assert.equal(diff.newItems.length, 1);
		assert.equal(diff.newItems[0]!.kind, "review_submitted");
		assert.equal(diff.newItems[0]!.actorKind, "self");
		assert.ok(watched.watermark?.seenIssueCommentIds.includes("IC_self"));
	});

	it("does NOT self-echo Pi's replies on touched or resolved threads, while preserving concurrent new self threads", () => {
		const store = createEmptyStore("/tmp/proj", "acme/app");
		store.viewerLogin = "alice";
		const watched = addWatched(store, baseSnapshot());

		// Human leaves a simple nit on thread T_human
		const afterHuman = baseSnapshot({
			reviews: [
				{
					id: "PRR_human",
					state: "COMMENTED",
					body: "",
					submittedAt: "2026-12-08T13:00:00Z",
					authorLogin: "carol",
					authorType: "User",
				},
			],
			reviewThreads: [
				{
					id: "T_human",
					isResolved: false,
					isOutdated: false,
					path: "Foo.java",
					line: 12,
					comments: [
						{
							id: "C_human",
							body: "Typo: reciever -> receiver",
							createdAt: "2026-12-08T13:00:00Z",
							authorLogin: "carol",
							authorType: "User",
							reviewId: "PRR_human",
						},
					],
				},
			],
		});

		const d1 = applyPollSnapshots(store, [afterHuman], { now: 2000, viewerLogin: "alice" });
		assert.equal(d1.newItems.length, 1);
		const humanItem = d1.newItems[0]!;
		const dispatched = new Set([humanItem.id]);

		// Pi replies to T_human (left unresolved for human to resolve!) AND meanwhile author opens T_author_new!
		const afterPiAndAuthor = baseSnapshot({
			headRefOid: "cccc3333dddd4444",
			reviews: [
				...afterHuman.reviews,
				{
					id: "PRR_pi_reply_shell",
					state: "COMMENTED",
					body: "",
					submittedAt: "2026-12-08T13:05:00Z",
					authorLogin: "alice",
					authorType: "User",
				},
				{
					id: "PRR_author_new",
					state: "COMMENTED",
					body: "",
					submittedAt: "2026-12-08T13:05:30Z",
					authorLogin: "alice",
					authorType: "User",
				},
			],
			reviewThreads: [
				{
					...afterHuman.reviewThreads[0]!,
					comments: [
						...afterHuman.reviewThreads[0]!.comments,
						{
							id: "C_pi_reply",
							body: "Fixed in cccc333.",
							createdAt: "2026-12-08T13:05:00Z",
							authorLogin: "alice",
							authorType: "User",
							reviewId: "PRR_pi_reply_shell",
						},
					],
				},
				{
					id: "T_author_new",
					isResolved: false,
					isOutdated: false,
					path: "Bar.java",
					line: 88,
					comments: [
						{
							id: "C_author_new",
							body: "Also please extract a constant here.",
							createdAt: "2026-12-08T13:05:30Z",
							authorLogin: "alice",
							authorType: "User",
							reviewId: "PRR_author_new",
						},
					],
				},
			],
		});

		// Even if a poll fires right before `done`, Pi's reply on in-flight T_human doesn't echo!
		// Now Pi calls `done` -> syncWatermarkOnDone absorbs C_pi_reply & PRR_pi_reply_shell, NOT T_author_new.
		humanItem.status = "done";
		dispatched.delete(humanItem.id);
		syncWatermarkOnDone(watched, humanItem, afterPiAndAuthor, "alice");

		// Next poll fires -> C_pi_reply must NOT echo, while T_author_new MUST be captured!
		const d2 = applyPollSnapshots(store, [afterPiAndAuthor], { now: 4000, viewerLogin: "alice" });
		assert.equal(d2.newItems.length, 1);
		assert.equal(d2.newItems[0]!.actorKind, "self");
		assert.equal(d2.newItems[0]!.details.threads?.[0]?.threadId, "T_author_new");
	});

	it("ignores PENDING draft/reply reviews and DISMISSED reviews, firing cleanly only once a draft review is submitted", () => {
		const store = createEmptyStore("/tmp/proj", "acme/app");
		store.viewerLogin = "alice";
		const baseline = baseSnapshot({
			reviewThreads: [
				{
					id: "T_bot",
					isResolved: false,
					isOutdated: false,
					path: "Foo.java",
					line: 10,
					comments: [
						{
							id: "C_bot",
							body: "Surviving mutant",
							createdAt: "2026-12-08T10:00:00Z",
							authorLogin: "github-actions",
							authorType: "Bot",
						},
					],
				},
			],
		});
		addWatched(store, baseline);

		// 1. Synthetic PENDING review created by GraphQL addPullRequestReviewThreadReply + resolveReviewThread
		//    AND a draft PENDING self-review started in GitHub UI on a new thread T_draft
		const withPending = baseSnapshot({
			reviews: [
				{
					id: "PRR_pending_reply",
					state: "PENDING",
					body: "",
					submittedAt: "",
					authorLogin: "alice",
					authorType: "User",
				},
				{
					id: "PRR_draft_self",
					state: "PENDING",
					body: "",
					submittedAt: "",
					authorLogin: "alice",
					authorType: "User",
				},
				{
					id: "PRR_dismissed",
					state: "DISMISSED",
					body: "",
					submittedAt: "2026-12-08T11:00:00Z",
					authorLogin: "carol",
					authorType: "User",
				},
			],
			reviewThreads: [
				{
					...baseline.reviewThreads[0]!,
					isResolved: true,
					comments: [
						...baseline.reviewThreads[0]!.comments,
						{
							id: "C_pending_reply",
							body: "Fixed in abc123",
							createdAt: "2026-12-08T11:01:00Z",
							authorLogin: "alice",
							authorType: "User",
							reviewId: "PRR_pending_reply",
						},
					],
				},
				{
					id: "T_draft",
					isResolved: false,
					isOutdated: false,
					path: "Bar.java",
					line: 30,
					comments: [
						{
							id: "C_draft",
							body: "Please simplify this loop",
							createdAt: "2026-12-08T11:02:00Z",
							authorLogin: "alice",
							authorType: "User",
							reviewId: "PRR_draft_self",
						},
					],
				},
			],
		});

		const d1 = applyPollSnapshots(store, [withPending], { now: 2000, viewerLogin: "alice" });
		assert.equal(d1.newItems.length, 0);

		// 2. author clicks "Submit review" on PRR_draft_self (state becomes COMMENTED) -> fires now!
		const afterSubmit = baseSnapshot({
			...withPending,
			reviews: withPending.reviews.map((r) =>
				r.id === "PRR_draft_self"
					? { ...r, state: "COMMENTED", submittedAt: "2026-12-08T11:05:00Z" }
					: r
			),
		});

		const d2 = applyPollSnapshots(store, [afterSubmit], { now: 3000, viewerLogin: "alice" });
		assert.equal(d2.newItems.length, 1);
		assert.equal(d2.newItems[0]!.kind, "review_submitted");
		assert.equal(d2.newItems[0]!.actorKind, "self");
		assert.equal(d2.newItems[0]!.details.threads?.[0]?.threadId, "T_draft");
	});

	it("suppresses self reply echoes on unresolved bot and human threads", () => {
		const store = createEmptyStore("/tmp/proj", "acme/app");
		store.viewerLogin = "alice";
		const baseline = baseSnapshot({
			reviewThreads: [
				{
					id: "T_copilot",
					isResolved: false,
					isOutdated: false,
					path: "A.java",
					line: 5,
					comments: [
						{
							id: "C_cop",
							body: "Possible leak",
							createdAt: "2026-12-08T10:00:00Z",
							authorLogin: "copilot-pull-request-reviewer",
							authorType: "Bot",
						},
					],
				},
				{
					id: "T_human",
					isResolved: false,
					isOutdated: false,
					path: "B.java",
					line: 15,
					comments: [
						{
							id: "C_hum",
							body: "Thoughts on naming?",
							createdAt: "2026-12-08T10:00:00Z",
							authorLogin: "carol",
							authorType: "User",
						},
					],
				},
			],
		});
		addWatched(store, baseline);

		// Both replies may have been posted by Pi.
		const next = baseSnapshot({
			reviews: [
				{
					id: "PRR_cop_reply",
					state: "COMMENTED",
					body: "",
					submittedAt: "2026-12-08T10:05:00Z",
					authorLogin: "alice",
					authorType: "User",
				},
				{
					id: "PRR_hum_reply",
					state: "COMMENTED",
					body: "",
					submittedAt: "2026-12-08T10:06:00Z",
					authorLogin: "alice",
					authorType: "User",
				},
			],
			reviewThreads: [
				{
					...baseline.reviewThreads[0]!,
					comments: [
						...baseline.reviewThreads[0]!.comments,
						{
							id: "C_self_on_bot",
							body: "Fixed in abc123",
							createdAt: "2026-12-08T10:05:00Z",
							authorLogin: "alice",
							authorType: "User",
							reviewId: "PRR_cop_reply",
						},
					],
				},
				{
					...baseline.reviewThreads[1]!,
					comments: [
						...baseline.reviewThreads[1]!.comments,
						{
							id: "C_self_on_human",
							body: "@pi please rename as suggested",
							createdAt: "2026-12-08T10:06:00Z",
							authorLogin: "alice",
							authorType: "User",
							reviewId: "PRR_hum_reply",
						},
					],
				},
			],
		});

		const diff = applyPollSnapshots(store, [next], { now: 2000, viewerLogin: "alice" });
		assert.deepEqual(diff.newItems, []);
	});
});

describe("CI failure coalescing, SHA superseding, rerun recovery, and onGreen", () => {
	it("reports bounded flaky-test warnings only for green subscriptions, without gating green", async () => {
		const headRefOid = "a".repeat(40);
		let retryRequests = 0;
		let status = "IN_PROGRESS";
		let unavailable = false;
		const exec: ExecFn = async (_cmd, args) => {
			const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" });
			if (args[1]?.includes("/check-runs?")) {
				retryRequests++;
				assert.ok(args[1].startsWith(`repos/acme/app/commits/${headRefOid}/check-runs?filter=all&per_page=100&page=`));
				if (unavailable) throw new Error("annotation access unavailable");
				return ok(JSON.stringify([1_000, retryRequests === 4 ? ["run-id"] : []]));
			}
			if (args.includes("--jq")) {
				assert.ok(args.some(a => a.includes('nodes(ids: ["run-id"])')));
				return ok("Found flaky tests!\\n  pkg.BackupTest.retried[case]\npkg.BackupTest.retried\nnot an instruction\nother.IT.works()");
			}
			const nodes = [{ name: "Tests", status, conclusion: status === "COMPLETED" ? "SUCCESS" : null }];
			const commit = { statusCheckRollup: { contexts: { nodes } } };
			const pr = { number: 101, headRefOid, state: "OPEN", commits: { nodes: [{ commit }] } };
			return ok(JSON.stringify({ data: { repository: { pr_101: pr } } }));
		};
		const fetch = async (notify: boolean) => (await fetchPrSnapshots(exec, "acme/app", [101], undefined,
			{ onGreen: new Set(notify ? [101] : []) })).snapshots[0]!;
		await fetch(true);
		status = "COMPLETED";
		await fetch(false);
		assert.equal(retryRequests, 0);
		const store = createEmptyStore("/tmp/proj", "acme/app");
		addWatched(store, baseSnapshot({ headRefOid }), { onGreen: "notify me" });
		const snap = await fetch(true);
		const item = applyPollSnapshots(store, [snap], { now: 2_000, viewerLogin: null }).newItems[0]!;
		assert.equal(item.kind, "ci_passed");
		assert.equal(item.summary, "CI passed (1 checks) — notify me — Flaky tests reported on this commit: pkg.BackupTest.retried, other.IT.works");
		unavailable = true;
		const failed = await fetch(true);
		assert.equal(failed.retryNote, undefined);
		assert.ok(classifyChecks(failed.checks).allGreen);
		assert.equal(retryRequests, 5);
	});

	it("defers a cancelled workflow's failed summary only while a matching duplicate is live", () => {
		const store = createEmptyStore("/tmp/proj", "acme/app");
		const watch = addWatched(store, baseSnapshot(), { onGreen: true });
		const pr = { ...baseSnapshot(), baseRefOid: "parent" };
		const suite = (id: number, status: string, conclusion: string | null) => ({
			status, conclusion, matchingPullRequests: { nodes: [pr] },
			workflowRun: { databaseId: id, event: "pull_request", workflow: { id: "CI-id", name: "CI" } },
		});
		const cancelled = suite(22, "COMPLETED", "CANCELLED");
		const active = suite(21, "IN_PROGRESS", null);
		const nodes = [
			{ name: "summary", status: "COMPLETED", conclusion: "FAILURE", checkSuite: cancelled },
			{ name: "setup", status: "COMPLETED", conclusion: "SUCCESS", checkSuite: active },
		];
		const checks = parseContextNodes(nodes);
		const snap = baseSnapshot({ checks, rollupState: "FAILURE" });
		markReplacements(checks, [active, cancelled], pr);
		const flowChecks = parseCheckContextNodes(nodes);
		markReplacements(flowChecks, [active, cancelled], pr);
		assert.equal(classifyPrChecks(flowChecks, false, [], snap).state, "pending");
		assert.equal(classifyChecks(checks, { ...snap, checksTruncated: true }).failures.length, 1);
		for (const now of [10_000, 60_000]) {
			assert.deepEqual(applyPollSnapshots(store, [snap], { now, viewerLogin: null }).newItems, []);
			assert.equal(watch.checkState, "pending");
			assert.match(prDetails(watch).join(" "), /superseded: https:\/\/github.com\/acme\/app\/actions\/runs\/21/);
		}
		for (const other of [
			{ ...active, matchingPullRequests: { nodes: [{ ...pr, headRefOid: "other" }] } },
			{ ...active, matchingPullRequests: { nodes: [{ ...pr, baseRefOid: "other" }] } },
			{ ...active, matchingPullRequests: { nodes: [pr, pr] } },
			{ ...active, workflowRun: { ...active.workflowRun, workflow: { id: "other", name: "CI" } } },
			{ ...active, workflowRun: { ...active.workflowRun, event: "push" } },
			suite(21, "COMPLETED", "SUCCESS"),
		]) {
			const raw = parseContextNodes(nodes);
			markReplacements(raw, [cancelled, other], pr);
			assert.equal(classifyChecks(raw).failures.length, 1);
		}
		const failed = { ...checks[0]!, runId: 21, replacementRunId: undefined, detailsUrl: "real" };
		for (const both of [[...checks, failed], [failed, ...checks]]) {
			assert.equal(classifyChecks(both).failures[0]?.detailsUrl, "real");
		}
		const done = { ...snap, checks: [...parseContextNodes(nodes), { ...failed, conclusion: "SUCCESS", completedAt: "2026-12-28T10:18:00Z" }] };
		assert.equal(applyPollSnapshots(store, [done], { now: 90_000, viewerLogin: null }).newItems[0]?.kind, "ci_passed");
		assert.equal(watch.replacementRuns, undefined);
	});

	it("cannot deduplicate away the active replacement behind a success or ignored job", () => {
		const summary = { name: "summary", status: "COMPLETED", conclusion: "FAILURE" };
		const old = { ...summary, completedAt: "2026-12-28T09:40:00Z" };
		const success = { ...summary, conclusion: "SUCCESS", completedAt: "2026-12-28T09:45:00Z" };
		const cancelled = { ...summary, replacementRunId: 2, completedAt: "2026-12-28T09:50:00Z" };
		const ignored = { name: "optional", status: "IN_PROGRESS", conclusion: "" };
		const ignoreChecks = [{ name: "optional" }];
		for (const order of [[old, success, cancelled], [success, cancelled, old], [cancelled, old, success]]) {
			for (const checks of [[...order, ignored], [ignored, ...order.toReversed()]]) {
				const options = { rollupState: "FAILURE", ignoreChecks };
				assert.equal(classifyPrChecks(checks, false, ignoreChecks, options).state, "pending");
				const result = classifyChecks(checks.map(c => ({ kind: "check_run", ...c })), options);
				assert.equal(result.allGreen, false);
				assert.equal(result.pendingCount, 1);
			}
		}
	});

	it("retires only queued superseded jobs and re-arms their names for the replacement", () => {
		for (const scenario of ["alone", "mixed", "dispatched"]) {
			const store = createEmptyStore("/tmp/proj", "acme/app");
			addWatched(store, baseSnapshot());
			const summary = { kind: "check_run" as const, name: "summary", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: "run1" };
			const other = scenario === "mixed" ? [{ ...summary, name: "lint", detailsUrl: "lint" }] : [];
			const poll = (snap: PrSnapshot, dispatchedIds?: Set<number>) =>
				applyPollSnapshots(store, [snap], { now: 2_000, viewerLogin: null, dispatchedIds });
			const item = poll(baseSnapshot({ checks: [summary, ...other] })).newItems[0]!;
			const active = baseSnapshot({ checks: [{ ...summary, replacementRunId: 2 }, ...other] });
			const result = poll(active, scenario === "dispatched" ? new Set([item.id]) : undefined);
			if (scenario === "dispatched") {
				assert.equal(item.status, "open");
				assert.equal(item.details.failedChecks?.[0]?.name, "summary");
				item.status = "done";
				syncWatermarkOnDone(store.watchedPrs[prKey(active.repo, active.number)]!, item, active, null);
			} else if (scenario === "mixed") {
				assert.deepEqual(item.details.failedChecks?.map(c => c.name), ["lint"]);
				assert.equal(item.status, "open");
			} else {
				assert.deepEqual(result.autoClosedItemIds, [item.id]);
				assert.equal(item.status, "done");
			}
			const failed = baseSnapshot({ checks: [{ ...summary, detailsUrl: "run2" }, ...other] });
			poll(failed);
			const replacement = store.items.find(i => i.status === "open")!;
			assert.equal(replacement.details.failedChecks?.at(-1)?.detailsUrl, "run2");
			replacement.status = "done";
			assert.deepEqual(poll(failed).newItems, []);
		}
	});

	it("does not flush superseded failures alongside a different current failure", () => {
		const store = createEmptyStore("/tmp/proj", "acme/app");
		addWatched(store, baseSnapshot());
		const snap = baseSnapshot({ checks: [
			{ kind: "check_run", name: "summary", status: "COMPLETED", conclusion: "FAILURE" },
			{ kind: "check_run", name: "lint", status: "COMPLETED", conclusion: "FAILURE" },
			{ kind: "check_run", name: "test", status: "IN_PROGRESS", conclusion: null },
		] });
		applyPollSnapshots(store, [snap], { now: 1_000, viewerLogin: null });
		snap.checks[0]!.replacementRunId = 3;
		const diff = applyPollSnapshots(store, [snap], { now: 60_000, viewerLogin: null });
		assert.deepEqual(diff.newItems[0]?.details.failedChecks?.map(c => c.name), ["lint"]);
	});

	it("debounces failures while checks are pending, coalesces them, and auto-closes when SHA moves or rerun passes", () => {
		const store = createEmptyStore("/tmp/proj", "acme/app");
		addWatched(store, baseSnapshot(), { onGreen: "request review", onGreenArmedAt: 1000 });

		// t=10_000: Check A fails while Check B is still IN_PROGRESS -> buffered, not emitted yet
		const s1 = baseSnapshot({
			checks: [
				{ kind: "check_run", name: "Unit Tests", workflowName: "Gradle", status: "COMPLETED", conclusion: "FAILURE" },
				{ kind: "check_run", name: "ITs", workflowName: "Gradle", status: "IN_PROGRESS", conclusion: null },
			],
		});
		const d1 = applyPollSnapshots(store, [s1], { now: 10_000, viewerLogin: "alice", ciSettleMs: 25_000 });
		assert.equal(d1.newItems.length, 0);
		assert.equal(d1.hasPendingCiBuffer, true);

		// t=36_000: The debounce elapsed, but a sibling in this workflow is still running.
		const s2 = baseSnapshot({
			checks: [
				{ kind: "check_run", name: "Unit Tests", workflowName: "Gradle", status: "COMPLETED", conclusion: "FAILURE" },
				{ kind: "check_run", name: "ITs", workflowName: "Gradle", status: "COMPLETED", conclusion: "FAILURE" },
				{ kind: "check_run", name: "Checkstyle", workflowName: "Gradle", status: "IN_PROGRESS", conclusion: null },
			],
		});
		const blocked = applyPollSnapshots(store, [s2], { now: 36_000, viewerLogin: "alice", ciSettleMs: 25_000 });
		assert.deepEqual(blocked.newItems, []);
		assert.ok(blocked.hasPendingCiBuffer);

		// An unrelated workflow does not prevent flushing the settled Gradle failures.
		s2.checks[2]!.workflowName = "Lint";
		const d2 = applyPollSnapshots(store, [s2], { now: 37_000, viewerLogin: "alice", ciSettleMs: 25_000 });
		assert.equal(d2.newItems.length, 1);
		const failItem = d2.newItems[0]!;
		assert.equal(failItem.kind, "ci_failed");
		assert.equal(failItem.details.failedChecks?.length, 2);

		// t=60_000: New commit pushed & all checks pass -> old ci_failed superseded AND one-shot onGreen fires once
		const s3 = baseSnapshot({
			headRefOid: "eeee5555ffff6666",
			checks: [
				{ kind: "check_run", name: "Unit Tests", workflowName: "Gradle", status: "COMPLETED", conclusion: "SUCCESS" },
				{ kind: "check_run", name: "ITs", workflowName: "Gradle", status: "COMPLETED", conclusion: "SUCCESS" },
			],
		});
		const d3 = applyPollSnapshots(store, [s3], { now: 60_000, viewerLogin: "alice" });
		assert.equal(failItem.status, "done");
		assert.match(failItem.resolutionNote ?? "", /Superseded by commit eeee555/);
		assert.equal(d3.newItems.length, 1);
		assert.equal(d3.newItems[0]!.kind, "ci_passed");
		assert.equal(d3.newItems[0]!.details.onGreenNote, "request review");

		// Next poll on same green commit must NOT fire onGreen again
		const d4 = applyPollSnapshots(store, [s3], { now: 90_000, viewerLogin: "alice" });
		assert.equal(d4.newItems.length, 0);
	});

	it("auto-closes open ci_failed item if rerun passes on the same SHA", () => {
		const store = createEmptyStore("/tmp/proj", "acme/app");
		addWatched(store, baseSnapshot());

		const failed = baseSnapshot({
			checks: [
				{
					kind: "check_run",
					name: "Flaky IT",
					status: "COMPLETED",
					conclusion: "FAILURE",
					completedAt: "2026-12-08T10:00:00Z",
				},
			],
		});
		const d1 = applyPollSnapshots(store, [failed], { now: 1000, viewerLogin: "alice" });
		assert.equal(d1.newItems.length, 1);

		const passedRerun = baseSnapshot({
			checks: [
				...failed.checks,
				{
					kind: "check_run",
					name: "Flaky IT",
					status: "COMPLETED",
					conclusion: "SUCCESS",
					completedAt: "2026-12-08T10:15:00Z",
				},
			],
		});
		const d2 = applyPollSnapshots(store, [passedRerun], { now: 2000, viewerLogin: "alice" });
		assert.equal(d2.autoClosedItemIds.includes(d1.newItems[0]!.id), true);
		assert.equal(d1.newItems[0]!.status, "done");
	});
});

describe("stack merge cascade, backfill, and dispatch isolation", () => {
	it("emits pr_merged on merge (including merge-queue flag and stacked child PRs even after GitHub auto-retargets them to main)", () => {
		const store = createEmptyStore("/tmp/proj", "acme/app");
		const basePr = baseSnapshot({
			number: 201,
			headRefName: "feat/object-store-api",
			baseRefName: "main",
			isInMergeQueue: true,
		});
		const childPr = baseSnapshot({
			number: 202,
			headRefName: "feat/object-store-fs",
			baseRefName: "feat/object-store-api",
		});
		addWatched(store, basePr, { inMergeQueue: true });
		addWatched(store, childPr);

		// Simulate GitHub merging #201 AND immediately retargeting #202 -> main before the next poll
		const diff = applyPollSnapshots(
			store,
			[
				{ ...basePr, state: "MERGED", isInMergeQueue: false },
				{ ...childPr, baseRefName: "main" },
			],
			{ now: 5000, viewerLogin: "alice" }
		);

		assert.equal(store.watchedPrs[prKey("acme/app", 201)], undefined);
		assert.equal(diff.newItems.length, 1);
		const mergedItem = diff.newItems[0]!;
		assert.equal(mergedItem.kind, "pr_merged");
		assert.equal(mergedItem.prNumber, 201);
		assert.equal(mergedItem.details.mergedFromQueue, true);
		assert.equal(mergedItem.details.stackedChildren?.length, 1);
		assert.equal(mergedItem.details.stackedChildren?.[0]?.prNumber, 202);
		assert.equal(mergedItem.details.stackedChildren?.[0]?.retargeted, true);
		assert.equal(mergedItem.details.stackedChildren?.[0]?.baseRefName, "main");
	});

	it("emits merge_queue_ejected when a PR drops out of the merge queue while still open, and auto-closes on re-entry", () => {
		const store = createEmptyStore("/tmp/proj", "acme/app");
		const queued = baseSnapshot({ number: 201, isInMergeQueue: true, mergeStateStatus: "CLEAN" });
		addWatched(store, queued);

		const ejected = baseSnapshot({ number: 201, isInMergeQueue: false, mergeStateStatus: "CLEAN" });
		const d1 = applyPollSnapshots(store, [ejected], { now: 2000, viewerLogin: "alice" });
		assert.equal(d1.newItems.length, 1);
		assert.equal(d1.newItems[0]!.kind, "merge_queue_ejected");

		const requeued = baseSnapshot({ number: 201, isInMergeQueue: true, mergeStateStatus: "CLEAN" });
		const d2 = applyPollSnapshots(store, [requeued], { now: 3000, viewerLogin: "alice" });
		assert.equal(d2.autoClosedItemIds.includes(d1.newItems[0]!.id), true);
		assert.equal(d1.newItems[0]!.status, "done");
	});

	it("backfills only unresolved threads when backfill=true", () => {
		const store = createEmptyStore("/tmp/proj", "acme/app");
		const snap = baseSnapshot({
			reviews: [
				{
					id: "PRR_old",
					state: "COMMENTED",
					body: "Done",
					submittedAt: "2026-12-07T10:00:00Z",
					authorLogin: "copilot-pull-request-reviewer",
					authorType: "Bot",
				},
				{
					id: "PRR_open",
					state: "COMMENTED",
					body: "",
					submittedAt: "2026-12-08T10:00:00Z",
					authorLogin: "carol",
					authorType: "User",
				},
			],
			reviewThreads: [
				{
					id: "T_resolved",
					isResolved: true,
					isOutdated: true,
					path: "Old.java",
					line: 1,
					comments: [
						{
							id: "C_old",
							body: "Fixed",
							createdAt: "2026-12-07T10:00:00Z",
							authorLogin: "copilot-pull-request-reviewer",
							authorType: "Bot",
							reviewId: "PRR_old",
						},
					],
				},
				{
					id: "T_unresolved",
					isResolved: false,
					isOutdated: false,
					path: "New.java",
					line: 9,
					comments: [
						{
							id: "C_open",
							body: "Question about fsync",
							createdAt: "2026-12-08T10:00:00Z",
							authorLogin: "carol",
							authorType: "User",
							reviewId: "PRR_open",
						},
					],
				},
			],
		});

		addWatched(store, snap, { watermark: createInitialWatermark(snap, { backfill: true }) });
		const diff = applyPollSnapshots(store, [snap], { now: 5000, viewerLogin: "alice" });
		assert.equal(diff.newItems.length, 1);
		assert.equal(diff.newItems[0]!.actorLogin, "carol");
		assert.equal(diff.newItems[0]!.details.threads?.length, 1);
	});

	it("never dispatches two items for the same PR simultaneously while letting other PRs proceed", () => {
		const store = createEmptyStore("/tmp/proj", "acme/app");
		const prA = baseSnapshot({ number: 101, headRefName: "branch-a" });
		const prB = baseSnapshot({ number: 102, headRefName: "branch-b" });
		addWatched(store, prA);
		addWatched(store, prB);

		store.items.push(
			{
				id: 1,
				repo: "acme/app",
				prNumber: 101,
				prTitle: "A",
				prUrl: "",
				headRefName: "branch-a",
				baseRefName: "main",
				headSha: "aaa",
				kind: "review_submitted",
				actorKind: "bot",
				createdAt: 1,
				updatedAt: 1,
				status: "open",
				summary: "item 1",
				details: {},
			},
			{
				id: 2,
				repo: "acme/app",
				prNumber: 101,
				prTitle: "A",
				prUrl: "",
				headRefName: "branch-a",
				baseRefName: "main",
				headSha: "aaa",
				kind: "ci_failed",
				actorKind: "ci",
				createdAt: 2,
				updatedAt: 2,
				status: "open",
				summary: "item 2 (same PR)",
				details: {},
			},
			{
				id: 3,
				repo: "acme/app",
				prNumber: 102,
				prTitle: "B",
				prUrl: "",
				headRefName: "branch-b",
				baseRefName: "main",
				headSha: "bbb",
				kind: "review_submitted",
				actorKind: "bot",
				createdAt: 3,
				updatedAt: 3,
				status: "open",
				summary: "item 3 (other PR)",
				details: {},
			}
		);

		const worktrees: WorktreeInfo[] = [
			{ path: "/wt/a", branch: "branch-a", head: "aaa" },
			{ path: "/wt/b", branch: "branch-b", head: "bbb" },
		];

		const dispatched = new Set<number>();
		const first = pickNextDispatchableItem(store, dispatched, worktrees);
		assert.equal(first?.id, 1);

		dispatched.add(1);
		// Item 2 is on busy PR #101 -> must skip to item 3 on PR #102!
		const second = pickNextDispatchableItem(store, dispatched, worktrees);
		assert.equal(second?.id, 3);

		dispatched.add(3);
		// Only item 2 remains and PR #101 is still busy -> null
		assert.equal(pickNextDispatchableItem(store, dispatched, worktrees), null);

		// Mark item 1 parked -> PR #101 freed -> item 2 now dispatchable!
		store.items[0]!.status = "needs_you";
		dispatched.delete(1);
		assert.equal(pickNextDispatchableItem(store, dispatched, worktrees)?.id, 2);
	});
});

describe("worktree porcelain & store persistence", () => {
	it("parses git worktree list --porcelain with spaces in paths and resolves stack siblings", () => {
		const raw = [
			"worktree /workspace/my-project/worktrees/worker-pool",
			"HEAD c55d91d0c30efe3f6955822cef036df8c4959eb9",
			"branch refs/heads/feat/per-tenant-stores",
			"",
			"worktree /workspace/my-project/worktrees/upload-progress",
			"HEAD 36b8a67c6b258be1ee379ee85e364f14bf6ff1ba",
			"branch refs/heads/feat/upload-progress",
		].join("\n");

		const wts = parseWorktreePorcelain(raw);
		assert.equal(wts.length, 2);
		assert.equal(wts[0]!.path, "/workspace/my-project/worktrees/worker-pool");
		assert.equal(wts[0]!.branch, "feat/per-tenant-stores");

		const store = createEmptyStore("/tmp/proj", "acme/app");
		addWatched(
			store,
			baseSnapshot({
				number: 102,
				headRefName: "feat/per-tenant-stores",
				baseRefName: "feat/worker-pool",
			})
		);

		const res = resolveWorktreeForBranch("feat/worker-pool", wts, store.watchedPrs);
		assert.equal(res.worktreePath, null);
		assert.equal(
			res.siblingWorktreeHint?.path,
			"/workspace/my-project/worktrees/worker-pool"
		);

		// Prefer projectRoot worktrees over stale external `.claude/worktrees/` directories
		const projectRoot = "/workspace/my-project";
		const mixedWts: WorktreeInfo[] = [
			{
				path: "/tmp/external-repo/.claude/worktrees/agent-stale",
				branch: "feat/segment-wire",
				head: "111",
			},
			{
				path: "/workspace/my-project/worktrees/segment-codec",
				branch: "feat/segment",
				head: "222",
			},
		];
		const stackStore = createEmptyStore(projectRoot, "acme/app");
		addWatched(
			stackStore,
			baseSnapshot({ number: 301, headRefName: "feat/segment-wire", baseRefName: "main" })
		);
		addWatched(
			stackStore,
			baseSnapshot({
				number: 302,
				headRefName: "feat/segment-rw",
				baseRefName: "feat/segment-wire",
			})
		);
		addWatched(
			stackStore,
			baseSnapshot({
				number: 303,
				headRefName: "feat/segment",
				baseRefName: "feat/segment-rw",
			})
		);

		// Middle PR #302 should prefer the local projectRoot stack worktree over .claude/worktrees/
		const mid = resolveWorktreeForBranch(
			"feat/segment-rw",
			mixedWts,
			stackStore.watchedPrs,
			projectRoot
		);
		assert.equal(mid.worktreePath, null);
		assert.equal(mid.siblingWorktreeHint?.path, "/workspace/my-project/worktrees/segment-codec");

		// Base PR #301 is checked out externally -> flagged external=true + includes local sibling hint
		const base = resolveWorktreeForBranch("feat/segment-wire", mixedWts, stackStore.watchedPrs, projectRoot);
		assert.equal(base.external, true);
		assert.equal(base.siblingWorktreeHint?.path, "/workspace/my-project/worktrees/segment-codec");
	});

	it("round-trips WatchStore atomically to disk", () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "shepherd-test-"));
		try {
			const store = createEmptyStore("/tmp/example-project", "acme/app");
			store.viewerLogin = "alice";
			addWatched(store, baseSnapshot());
			saveStore(store, tmpDir);

			const loaded = loadStore("/tmp/example-project", null, tmpDir);
			assert.equal(loaded.defaultRepo, "acme/app");
			assert.equal(loaded.viewerLogin, "alice");
			assert.ok(loaded.watchedPrs["acme/app#101"]);

			// Verify loadProjectIgnoreChecks & findEpicConfig support both .pr-watch.json and legacy .epic-queue.json
			fs.writeFileSync(
				path.join(tmpDir, ".epic-queue.json"),
				JSON.stringify({
					label: "Legacy Epic",
					repo: "org/repo",
					epic: 100,
					ignoreChecks: [{ workflow: "License Check", whenStacked: true }],
				}),
				"utf8"
			);
			const rules = loadProjectIgnoreChecks(tmpDir);
			assert.equal(rules.length, 1);
			assert.equal(rules[0]!.workflow, "License Check");
			assert.equal(rules[0]!.whenStacked, true);
			assert.equal(findEpicConfig(tmpDir)?.epic, 100);

			fs.writeFileSync(
				path.join(tmpDir, ".pr-watch.json"),
				JSON.stringify({ label: "Mid Config", repo: "org/repo", epic: 200 }),
				"utf8"
			);
			assert.equal(findEpicConfig(tmpDir)?.epic, 200);

			fs.writeFileSync(
				path.join(tmpDir, ".shepherd.json"),
				JSON.stringify({ label: "Primary Config", repo: "org/repo", epic: 300 }),
				"utf8"
			);
			assert.equal(findEpicConfig(tmpDir)?.epic, 300);
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("layers nested .shepherd.json configs outermost -> innermost and allows nested configs to overwrite or clear any field", () => {
		const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "shepherd-nested-"));
		const childEpicDir = path.join(rootDir, "streaming-backups");
		const nestedWorktreeDir = path.join(childEpicDir, "worktrees", "wt-1");
		const clearChildDir = path.join(childEpicDir, "adhoc");
		const otherRepoDir = path.join(rootDir, "other-repo");
		try {
			fs.mkdirSync(nestedWorktreeDir, { recursive: true });
			fs.mkdirSync(clearChildDir, { recursive: true });
			fs.mkdirSync(otherRepoDir, { recursive: true });

			// Shared parent config (no epic, just repo + shared ignoreChecks)
			fs.writeFileSync(
				path.join(rootDir, ".shepherd.json"),
				JSON.stringify({
					repo: "camunda/camunda",
					ignoreChecks: [
						{ namePrefix: "license/snyk" },
						{ namePrefix: "utils-get-snapshot-docker-tag" },
					],
				}),
				"utf8"
			);

			// Child project inherits repo & ignoreChecks, sets epic + label + trackedPrs
			fs.writeFileSync(
				path.join(childEpicDir, ".shepherd.json"),
				JSON.stringify({
					label: "Streaming Backups",
					epic: 71705,
					trackedPrs: [69091],
				}),
				"utf8"
			);

			// Worktree under child shares child's projectRoot and inherits parent+child merged config
			const resolvedWt = resolveProjectRoot(nestedWorktreeDir);
			assert.equal(resolvedWt.root, childEpicDir);
			assert.equal(resolvedWt.defaultRepo, "camunda/camunda");
			assert.equal(resolvedWt.epicConfig?.epic, 71705);
			assert.equal(resolvedWt.epicConfig?.repo, "camunda/camunda");
			assert.deepEqual(
				loadProjectIgnoreChecks(nestedWorktreeDir).map((r) => r.namePrefix),
				["license/snyk", "utils-get-snapshot-docker-tag"]
			);

			// Nested child can explicitly opt out of parent epic (null) and clear ignoreChecks ([])
			fs.writeFileSync(
				path.join(clearChildDir, ".shepherd.json"),
				JSON.stringify({
					epic: null,
					ignoreChecks: [],
				}),
				"utf8"
			);
			const resolvedClear = resolveProjectRoot(clearChildDir);
			assert.equal(resolvedClear.root, clearChildDir);
			assert.equal(resolvedClear.defaultRepo, "camunda/camunda");
			assert.equal(resolvedClear.epicConfig, null);
			assert.equal(findEpicConfig(clearChildDir), null);
			assert.deepEqual(loadProjectIgnoreChecks(clearChildDir), []);

			// Nested child switching to a different repo must not inherit parent's repo-scoped ignoreChecks/epic
			fs.writeFileSync(
				path.join(otherRepoDir, ".shepherd.json"),
				JSON.stringify({
					repo: "lenaschoenburg/pi-shepherd",
				}),
				"utf8"
			);
			const resolvedOther = resolveProjectRoot(otherRepoDir);
			assert.equal(resolvedOther.root, otherRepoDir);
			assert.equal(resolvedOther.defaultRepo, "lenaschoenburg/pi-shepherd");
			assert.equal(resolvedOther.epicConfig, null);
			assert.deepEqual(loadProjectIgnoreChecks(otherRepoDir), []);
		} finally {
			fs.rmSync(rootDir, { recursive: true, force: true });
		}
	});
});

describe("epic topology, watch selection & unified WorkspaceView", () => {
	it("parses epic topology without duplicate PRs, selects viewer+tracked PRs, and projects live watched state over epic fallbacks", () => {
		const cfg = {
			root: "/tmp/proj",
			label: "Demo Epic",
			repo: "org/repo",
			owner: "org",
			name: "repo",
			epic: 1,
			trackedPrs: [99],
			ignoreChecks: [],
		};

		const makePr = (n: number, head: string, base: string, author = "alice", repo = "org/repo") => ({
			number: n,
			title: `PR ${n}`,
			state: "OPEN",
			isDraft: false,
			reviewDecision: "REVIEW_REQUIRED",
			mergeable: "MERGEABLE",
			headRefName: head,
			baseRefName: base,
			updatedAt: "2026-12-09T10:00:00Z",
			url: `https://github.com/${repo}/pull/${n}`,
			author: { login: author },
			repository: { nameWithOwner: repo },
		});

		const payload = {
			data: {
				viewer: { login: "alice" },
				repository: {
					issue: {
						number: 1,
						title: "Epic",
						state: "OPEN",
						url: "https://github.com/org/repo/issues/1",
						status: { name: "In progress", category: { key: "started" } },
						timelineItems: {
							nodes: [
								{ source: makePr(10, "feat/10-base", "main") },
								{ source: makePr(500, "other-repo-pr", "main", "alice", "org/other-repo") },
							],
						},
						subIssues: {
							nodes: [
								{
									number: 2,
									title: "Feature A",
									state: "OPEN",
									milestone: { title: "alpha3", dueOn: "2026-12-18T00:00:00Z" },
									status: { name: "In review", category: { key: "started" } },
									subIssues: {
										nodes: [
											{
												number: 3,
												title: "Task 3",
												state: "OPEN",
												milestone: { title: "alpha3", dueOn: "2026-12-18T00:00:00Z" },
												status: { name: "In review", category: { key: "started" } },
												timelineItems: {
													nodes: [
														{ source: makePr(12, "feat/top", "feat/mid", "bob") },
														{ source: makePr(10, "feat/10-base", "main", "alice") },
														{ source: makePr(11, "feat/mid", "feat/10-base", "alice") },
													],
												},
											},
											{
												number: 4,
												title: "Task 4",
												state: "OPEN",
												milestone: { title: "alpha3", dueOn: "2026-12-18T00:00:00Z" },
												status: { name: "In progress", category: { key: "started" } },
												timelineItems: {
													nodes: [{ source: makePr(13, "feat/cross", "feat/top", "alice") }],
												},
											},
										],
									},
								},
							],
						},
					},
					pr_99: makePr(99, "tracked-pr", "main", "bob"),
				},
			},
		};

		const topo = parseEpicTopology(cfg, payload, 1000);
		assert.ok(topo);
		assert.equal(Object.keys(topo.discoveredPrs).length, 5); // cross-repo #500 excluded
		assert.equal(topo.tree[0]!.milestoneDueOn, "2026-12-18T00:00:00Z");
		const task3 = topo.tree[0]!.children[0]!;
		assert.deepEqual(task3.prNumbers, [10, 11, 12]);
		assert.deepEqual(topo.unassignedPrNumbers, [99]);

		// selectEpicWatchPrNumbers picks alice's PRs + trackedPr #99 (excludes bob's #12)
		assert.deepEqual(selectEpicWatchPrNumbers(topo, cfg), [10, 11, 13, 99]);

		// sortPrsInStackOrder preserves order cleanly
		const orderedSummaries = task3.prNumbers.map((n) => topo.discoveredPrs[prKey("org/repo", n)]!);
		assert.deepEqual(
			sortPrsInStackOrder(orderedSummaries).map((p) => p.number),
			[10, 11, 12]
		);

		// buildWorkspaceView overlays live WatchedPr state on top of epic fallback & computes cross-issue stack edge
		const store = createEmptyStore("/tmp/proj", "org/repo");
		store.epic = topo;
		store.watchedPrs[prKey("org/repo", 10)] = {
			...topo.discoveredPrs[prKey("org/repo", 10)]!,
			checkState: "green",
			reviewDecision: "APPROVED",
			addedAt: 1000,
		};

		const view = buildWorkspaceView({
			epicCfg: cfg,
			store,
			armed: true,
			polling: false,
			epicLoading: false,
			dispatchedIds: new Set(),
		});
		assert.equal(view.milestoneGroups.length, 1);
		const pr10View = view.milestoneGroups[0]!.features[0]!.children[0]!.prs[0]!;
		assert.equal(pr10View.number, 10);
		assert.equal(pr10View.isStacked, false);
		assert.equal(pr10View.reviewDecision, "APPROVED");
		assert.equal(pr10View.checkState, "green");

		const pr11View = view.milestoneGroups[0]!.features[0]!.children[0]!.prs[1]!;
		assert.equal(pr11View.isStacked, true);
		assert.equal(pr11View.crossIssueBasePr, undefined);

		const pr13View = view.milestoneGroups[0]!.features[0]!.children[1]!.prs[0]!;
		assert.equal(pr13View.number, 13);
		assert.equal(pr13View.isStacked, true);
		assert.equal(pr13View.crossIssueBasePr, 12); // stacked on #12 from Task 3
		assert.deepEqual(
			view.otherPrs.map((p) => p.number),
			[99]
		);

		// stackGroups groups main roots (#10 with nested chain 11->12->13, and #99) cleanly
		assert.equal(view.stackGroups.length, 1);
		assert.equal(view.stackGroups[0]!.baseBranch, "main");
		assert.equal(view.stackGroups[0]!.totalPrs, 5);
		assert.deepEqual(
			view.stackGroups[0]!.roots.map((r) => r.pr.number),
			[10, 99]
		);
		assert.equal(view.stackGroups[0]!.roots[0]!.children[0]!.pr.number, 11);
		assert.equal(view.stackGroups[0]!.roots[0]!.children[0]!.children[0]!.pr.number, 12);
		assert.equal(view.stackGroups[0]!.roots[0]!.children[0]!.children[0]!.children[0]!.pr.number, 13);
	});

	it("groups cross-issue stacks by integration base branch and sorts epic PRs by global stack depth", () => {
		const cfg = { root: "/tmp/proj", label: "Demo", repo: "org/repo", owner: "org", name: "repo", epic: 1, trackedPrs: [], ignoreChecks: [] };
		const store = createEmptyStore("/tmp/proj", "org/repo");
		const pr = (num: number, head: string, base: string, isDraft = false) => ({
			repo: "org/repo",
			number: num,
			title: `PR ${num}`,
			url: `https://github.com/org/repo/pull/${num}`,
			headRefName: head,
			baseRefName: base,
			isDraft,
			checkState: "green" as const,
			reviewDecision: null,
			authorLogin: "alice",
		});

		// Cross-issue chain on `integ/wave2`: #300 (Issue 14) -> #200 (Issue 13) -> #250 (Issue 14)
		// Plus standalone `main` PR #101 (ready) and #102 (draft) + child #103 -> #101
		const discovered = [
			pr(101, "feat/standalone", "main", false),
			pr(102, "feat/draft", "main", true),
			pr(103, "feat/child-of-101", "feat/standalone", false),
			pr(300, "feat/root-wave2", "integ/wave2", false),
			pr(200, "feat/mid-wave2", "feat/root-wave2", false),
			pr(250, "feat/top-wave2", "feat/mid-wave2", false),
		];
		store.epic = {
			fetchedAt: 1000,
			repo: "org/repo",
			epicNumber: 1,
			epicTitle: "Epic",
			epicUrl: "https://github.com/org/repo/issues/1",
			epicStatus: "In progress",
			epicStatusCategory: "started",
			viewerLogin: "alice",
			totalOpenIssues: 3,
			tree: [
				{
					number: 10,
					title: "Feature",
					state: "OPEN",
					url: "https://github.com/org/repo/issues/10",
					milestone: "alpha3",
					milestoneDueOn: null,
					status: "In review",
					statusCategory: "started",
					blocked: false,
					prNumbers: [],
					children: [
						{
							number: 13,
							title: "Task 13",
							state: "OPEN",
							url: "https://github.com/org/repo/issues/13",
							milestone: "alpha3",
							milestoneDueOn: null,
							status: "In review",
							statusCategory: "started",
							blocked: false,
							prNumbers: [200, 103, 101],
							children: [],
						},
						{
							number: 14,
							title: "Task 14",
							state: "OPEN",
							url: "https://github.com/org/repo/issues/14",
							milestone: "alpha3",
							milestoneDueOn: null,
							status: "In review",
							statusCategory: "started",
							blocked: false,
							prNumbers: [250, 300, 102],
							children: [],
						},
					],
				},
			],
			unassignedPrNumbers: [],
			discoveredPrs: Object.fromEntries(discovered.map((p) => [prKey("org/repo", p.number), p])),
		};

		const view = buildWorkspaceView({
			epicCfg: cfg,
			store,
			armed: false,
			polling: false,
			epicLoading: false,
			dispatchedIds: new Set(),
		});

		// 1. stackGroups: `main` first (ready #101 with child #103, then draft #102), then `integ/wave2` (#300->#200->#250)
		assert.equal(view.stackGroups.length, 2);
		assert.equal(view.stackGroups[0]!.baseBranch, "main");
		assert.equal(view.stackGroups[0]!.totalPrs, 3);
		assert.deepEqual(
			view.stackGroups[0]!.roots.map((r) => r.pr.number),
			[101, 102]
		);
		assert.equal(view.stackGroups[0]!.roots[0]!.children[0]!.pr.number, 103);

		assert.equal(view.stackGroups[1]!.baseBranch, "integ/wave2");
		assert.equal(view.stackGroups[1]!.totalPrs, 3);
		const wave2Root = view.stackGroups[1]!.roots[0]!;
		assert.equal(wave2Root.pr.number, 300);
		assert.equal(wave2Root.pr.ownerIssueNumber, 14);
		assert.equal(wave2Root.pr.externalBaseBranch, "integ/wave2");
		assert.equal(wave2Root.children[0]!.pr.number, 200);
		assert.equal(wave2Root.children[0]!.pr.ownerIssueNumber, 13);
		assert.equal(wave2Root.children[0]!.children[0]!.pr.number, 250);

		// 2. epic view: default-branch PRs sort first, then ascending global stack depth (#300 depth 0 before #250 depth 2!)
		const task13Prs = view.milestoneGroups[0]!.features[0]!.children[0]!.prs;
		assert.deepEqual(
			task13Prs.map((p) => p.number),
			[101, 103, 200]
		);
		const task14Prs = view.milestoneGroups[0]!.features[0]!.children[1]!.prs;
		assert.deepEqual(
			task14Prs.map((p) => p.number),
			[102, 300, 250]
		);
		assert.equal(task14Prs[1]!.externalBaseBranch, "integ/wave2");
	});

	it("does not fire onGreen during a rerun transition when a QUEUED rerun lacks timestamps or rollupState is PENDING/EXPECTED", () => {
		const store = createEmptyStore("/tmp/proj", "acme/app");
		const baseline = baseSnapshot({
			number: 73233,
			checks: [
				{
					kind: "check_run",
					name: "Root Acceptance Tests ITs (1)",
					workflowName: "CI",
					status: "COMPLETED",
					conclusion: "FAILURE",
					startedAt: "2026-12-15T06:00:00Z",
					completedAt: "2026-12-15T06:20:00Z",
				},
			],
		});
		addWatched(store, baseline);
		store.watchedPrs[prKey("acme/app", 73233)]!.onGreen = "enqueue merge";

		// 1. Newly QUEUED rerun with NO startedAt/completedAt alongside an older SUCCESS check -> must NOT drop the QUEUED rerun!
		const queuedRerun = baseSnapshot({
			number: 73233,
			rollupState: "PENDING",
			checks: [
				{
					kind: "check_run",
					name: "Root Acceptance Tests ITs (1)",
					workflowName: "CI",
					status: "COMPLETED",
					conclusion: "SUCCESS",
					startedAt: "2026-12-15T06:00:00Z",
					completedAt: "2026-12-15T06:20:00Z",
				},
				{
					kind: "check_run",
					name: "Root Acceptance Tests ITs (1)",
					workflowName: "CI",
					status: "QUEUED",
					conclusion: null,
				},
			],
		});
		const d1 = applyPollSnapshots(store, [queuedRerun], { now: 2000, viewerLogin: "alice" });
		assert.equal(d1.newItems.filter((i) => i.kind === "ci_passed").length, 0);
		assert.equal(store.watchedPrs[prKey("acme/app", 73233)]!.checkState, "pending");
		assert.equal(store.watchedPrs[prKey("acme/app", 73233)]!.onGreen, "enqueue merge");

		// 2. All visible checks SUCCESS, but required `check-results` not created yet -> rollupState="EXPECTED" must block onGreen!
		const missingRequired = baseSnapshot({
			number: 73233,
			rollupState: "EXPECTED",
			checks: [
				{
					kind: "check_run",
					name: "Java Checks",
					workflowName: "CI",
					status: "COMPLETED",
					conclusion: "SUCCESS",
					completedAt: "2026-12-15T07:30:00Z",
				},
			],
		});
		const d2 = applyPollSnapshots(store, [missingRequired], { now: 3000, viewerLogin: "alice" });
		assert.equal(d2.newItems.filter((i) => i.kind === "ci_passed").length, 0);
		assert.equal(store.watchedPrs[prKey("acme/app", 73233)]!.checkState, "pending");

		// 3. Once rollupState turns SUCCESS -> onGreen fires cleanly!
		const allGreenSnap = baseSnapshot({
			number: 73233,
			rollupState: "SUCCESS",
			checks: [
				{
					kind: "check_run",
					name: "Java Checks",
					workflowName: "CI",
					status: "COMPLETED",
					conclusion: "SUCCESS",
					completedAt: "2026-12-15T07:30:00Z",
				},
				{
					kind: "check_run",
					name: "check-results",
					workflowName: "CI",
					status: "COMPLETED",
					conclusion: "SUCCESS",
					completedAt: "2026-12-15T07:39:00Z",
				},
			],
		});
		const d3 = applyPollSnapshots(store, [allGreenSnap], { now: 4000, viewerLogin: "alice" });
		assert.equal(d3.newItems.filter((i) => i.kind === "ci_passed").length, 1);
		assert.equal(store.watchedPrs[prKey("acme/app", 73233)]!.checkState, "green");
	});

	it("fails closed in classifyChecks when checksTruncated is true or rollupState is FAILURE with no ignored failure", () => {
		const onlyPassing = [
			{
				kind: "check_run" as const,
				name: "Lint",
				workflowName: "CI",
				status: "COMPLETED",
				conclusion: "SUCCESS",
			},
		];
		const truncGreen = classifyChecks(onlyPassing, { rollupState: "SUCCESS", checksTruncated: true });
		assert.equal(truncGreen.allGreen, false);
		assert.equal(truncGreen.pendingCount, 1);

		const rollupFail = classifyChecks(onlyPassing, { rollupState: "FAILURE", checksTruncated: false });
		assert.equal(rollupFail.allGreen, false);
		assert.equal(rollupFail.failures.length, 1);

		// Explicitly ignored failure still permits allGreen when rollupState is FAILURE
		const withIgnoredFail = [
			...onlyPassing,
			{
				kind: "check_run" as const,
				name: "License Check",
				workflowName: "Check Licenses",
				status: "COMPLETED",
				conclusion: "FAILURE",
			},
		];
		const ignoredOk = classifyChecks(withIgnoredFail, {
			baseRefName: "feat/parent",
			ignoreChecks: [{ workflow: "Check Licenses", whenStacked: true }],
			rollupState: "FAILURE",
		});
		assert.equal(ignoredOk.allGreen, true);

		// Superseded earlier failure replaced by newer passing rerun (not truncated) -> stays green!
		const superseded = [
			{
				kind: "check_run" as const,
				name: "check-results",
				workflowName: "CI",
				status: "COMPLETED",
				conclusion: "FAILURE",
				completedAt: "2026-12-15T11:07:48Z",
			},
			{
				kind: "check_run" as const,
				name: "check-results",
				workflowName: "CI",
				status: "COMPLETED",
				conclusion: "SUCCESS",
				completedAt: "2026-12-15T11:30:00Z",
			},
		];
		const supOk = classifyChecks(superseded, { rollupState: "FAILURE", checksTruncated: false });
		assert.equal(supOk.allGreen, true);
		assert.equal(supOk.failures.length, 0);

		// A CANCELLED check explains GitHub's aggregate rollupState="FAILURE" when checks aren't truncated
		const withCancelled = [
			...onlyPassing,
			{
				kind: "check_run" as const,
				name: "PR-issue link",
				workflowName: "PR-issue link",
				status: "COMPLETED",
				conclusion: "CANCELLED",
			},
		];
		const cancelledOk = classifyChecks(withCancelled, { rollupState: "FAILURE", checksTruncated: false });
		assert.equal(cancelledOk.failures.length, 0);
		assert.equal(cancelledOk.allGreen, true);

		// When truncated, CANCELLED on page 1 must NOT hide a potential failure on later pages
		const cancelledTrunc = classifyChecks(withCancelled, { rollupState: "FAILURE", checksTruncated: true });
		assert.equal(cancelledTrunc.failures.length, 1);
		assert.equal(cancelledTrunc.allGreen, false);

		// Superseded CANCELLED run replaced by newer SUCCESS rerun still leaves GitHub rollupState="FAILURE"
		const supersededCancelled = [
			...onlyPassing,
			{
				kind: "check_run" as const,
				name: "PR-issue link",
				workflowName: "Release-notes PR-gate",
				status: "COMPLETED",
				conclusion: "CANCELLED",
				completedAt: "2026-12-15T22:29:33Z",
			},
			{
				kind: "check_run" as const,
				name: "PR-issue link",
				workflowName: "Release-notes PR-gate",
				status: "COMPLETED",
				conclusion: "SUCCESS",
				completedAt: "2026-12-15T22:29:58Z",
			},
		];
		const supCancelOk = classifyChecks(supersededCancelled, { rollupState: "FAILURE", checksTruncated: false });
		assert.equal(supCancelOk.failures.length, 0);
		assert.equal(supCancelOk.allGreen, true);
	});

	it("createInitialWatermark baselines synthetic rollup failures so subsequent polls do not wake-loop", () => {
		const store = createEmptyStore("/tmp/proj", "acme/app");
		const snap = baseSnapshot({
			number: 73674,
			rollupState: "FAILURE",
			checks: [
				{
					kind: "check_run",
					name: "Lint",
					workflowName: "CI",
					status: "COMPLETED",
					conclusion: "SUCCESS",
				},
			],
		});
		addWatched(store, snap);

		// Baseline must already record the synthetic rollup failure so polling the same state emits nothing
		const diff = applyPollSnapshots(store, [snap], { now: 2000, viewerLogin: "alice", ciSettleMs: 0 });
		assert.equal(diff.newItems.length, 0);
	});
});
