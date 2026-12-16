/**
 * Pure, deterministic diffing, check classification, coalescing, watermark sync,
 * and dispatch selection for `shepherd`.
 *
 * No I/O, no timers, no Pi runtime coupling.
 */

import {
	dropEtaPrediction,
	ensureCiTimingStats,
	estimateCiEta,
	estimateMergeQueueEta,
	recordCheckObservations,
	recordMergeQueueCompletion,
	settleEtaPrediction,
	trackEtaPrediction,
} from "./ci-eta.ts";
import {
	prKey,
	type ActorKind,
	type BacklogItem,
	type CheckItemSnapshot,
	type FailedCheckInfo,
	type IgnoreCheckRule,
	type PrSnapshot,
	type PrWatermark,
	type ReviewThreadPayload,
	type ReviewThreadSnapshot,
	type StackedChildRef,
	type WatchedPr,
	type WatchStore,
	type WorktreeInfo,
	type WorktreeResolution,
} from "./types.ts";

export const CI_FAIL_SETTLE_MS = 25_000;
const MAX_DONE_ITEMS = 80;
const MAX_COMMENT_BODY_CHARS = 3000;

const REAL_FAILURE_CONCLUSIONS = new Set([
	"FAILURE",
	"TIMED_OUT",
	"ACTION_REQUIRED",
	"STARTUP_FAILURE",
	"ERROR",
]);

const PENDING_CHECK_STATUSES = new Set([
	"QUEUED",
	"IN_PROGRESS",
	"PENDING",
	"WAITING",
	"REQUESTED",
]);

const PASSING_CONCLUSIONS = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);

export interface ClassifiedChecks {
	deduped: CheckItemSnapshot[];
	failures: FailedCheckInfo[];
	pendingCount: number;
	passedCount: number;
	cancelledOnly: boolean;
	allGreen: boolean;
}

export interface PollDiffResult {
	newItems: BacklogItem[];
	updatedItemIds: number[];
	autoClosedItemIds: number[];
	quietNotifications: string[];
	unwatchedKeys: string[];
	hasPendingCiBuffer: boolean;
}

export interface PollDiffOptions {
	now: number;
	viewerLogin: string | null;
	/** Item IDs currently dispatched (in-flight) in this session. */
	dispatchedIds?: ReadonlySet<number>;
	/** Settle debounce window for coalescing CI failures while checks are still pending. */
	ciSettleMs?: number;
	/** Optional project-configured check ignore rules (e.g. non-blocking license checks on stacked PRs). */
	ignoreChecks?: IgnoreCheckRule[];
}

export interface ClassifyChecksOptions {
	baseRefName?: string;
	ignoreChecks?: readonly IgnoreCheckRule[];
	rollupState?: string;
	checksTruncated?: boolean;
}

export function isStackedBase(baseRefName: string | undefined): boolean {
	if (!baseRefName) return false;
	const lower = baseRefName.trim().toLowerCase();
	return lower !== "" && lower !== "main" && lower !== "master";
}

export function matchesIgnoreCheckRule(
	check: CheckItemSnapshot,
	baseRefName: string | undefined,
	rules: readonly IgnoreCheckRule[] | undefined
): boolean {
	if (!rules || rules.length === 0) return false;
	const stacked = isStackedBase(baseRefName);
	const wfLower = (check.workflowName ?? "").toLowerCase();
	const nameLower = check.name.toLowerCase();

	for (const rule of rules) {
		if (!rule.workflow && !rule.name && !rule.namePrefix) continue;
		if (rule.whenStacked && !stacked) continue;
		if (rule.workflow && wfLower !== rule.workflow.toLowerCase()) continue;
		if (rule.name && nameLower !== rule.name.toLowerCase()) continue;
		if (rule.namePrefix && !nameLower.startsWith(rule.namePrefix.toLowerCase())) continue;
		return true;
	}
	return false;
}

export function classifyActor(authorType: string, authorLogin: string, viewerLogin: string | null): ActorKind {
	if (authorType === "Bot" || authorLogin.endsWith("[bot]")) {
		return "bot";
	}
	if (viewerLogin && authorLogin.toLowerCase() === viewerLogin.toLowerCase()) {
		return "self";
	}
	return "human";
}

function truncateText(text: string, maxChars: number): string {
	const trimmed = text.trim();
	if (trimmed.length <= maxChars) return trimmed;
	return `${trimmed.slice(0, maxChars - 1)}…`;
}

function checkTimestamp(c: CheckItemSnapshot): number {
	const raw = c.completedAt ?? c.startedAt;
	if (!raw) return 0;
	const ms = Date.parse(raw);
	return Number.isFinite(ms) ? ms : 0;
}

function checkIdentity(c: CheckItemSnapshot): string {
	return `${c.kind}::${c.workflowName ?? ""}::${c.name}`;
}

function checkDisplayName(c: { name: string; workflowName?: string }): string {
	return c.workflowName ? `${c.workflowName} / ${c.name}` : c.name;
}

function isCheckPending(c: CheckItemSnapshot): boolean {
	if (c.kind === "status_context") {
		return c.conclusion === "PENDING" || c.conclusion === "EXPECTED" || PENDING_CHECK_STATUSES.has(c.status);
	}
	return c.status !== "COMPLETED" || PENDING_CHECK_STATUSES.has(c.status);
}

function isCheckRealFailure(c: CheckItemSnapshot): boolean {
	if (isCheckPending(c)) return false;
	return c.conclusion !== null && REAL_FAILURE_CONCLUSIONS.has(c.conclusion);
}

/**
 * Deduplicate re-runs of the same check on a commit by keeping the most recent run.
 * Also collapses duplicate cancelled runs when a newer run of the same check name
 * is running or succeeded.
 */
export function deduplicateChecks(checks: CheckItemSnapshot[]): CheckItemSnapshot[] {
	const byKey = new Map<string, CheckItemSnapshot>();

	for (const c of checks) {
		const key = checkIdentity(c);
		const existing = byKey.get(key);
		if (!existing) {
			byKey.set(key, c);
			continue;
		}
		// An active/queued rerun ALWAYS supersedes a completed historical attempt on the same commit,
		// even when the newly queued rerun has no startedAt/completedAt timestamp yet!
		const prevPending = isCheckPending(existing);
		const nextPending = isCheckPending(c);
		if (nextPending && !prevPending) {
			byKey.set(key, c);
			continue;
		}
		if (prevPending && !nextPending) {
			continue;
		}
		const prevTs = checkTimestamp(existing);
		const nextTs = checkTimestamp(c);
		if (nextTs > prevTs) {
			byKey.set(key, c);
		} else if (nextTs === prevTs) {
			// Tie-break: prefer active/non-cancelled over cancelled
			const prevCancelled = existing.conclusion === "CANCELLED";
			const nextCancelled = c.conclusion === "CANCELLED";
			if (prevCancelled && !nextCancelled) {
				byKey.set(key, c);
			}
		}
	}

	return Array.from(byKey.values());
}

export function classifyChecks(
	checks: CheckItemSnapshot[],
	options: ClassifyChecksOptions = {}
): ClassifiedChecks {
	const hadRawFailure = checks.some((c) => !isCheckPending(c) && isCheckRealFailure(c));
	const allDeduped = deduplicateChecks(checks);
	let ignoredPendingCount = 0;
	let ignoredFailedCount = 0;
	let ignoredCancelledCount = 0;
	const deduped: CheckItemSnapshot[] = [];
	for (const c of allDeduped) {
		if (matchesIgnoreCheckRule(c, options.baseRefName, options.ignoreChecks)) {
			if (isCheckPending(c)) ignoredPendingCount++;
			else if (c.conclusion === "CANCELLED" || c.conclusion === "STALE") ignoredCancelledCount++;
			else if (isCheckRealFailure(c)) ignoredFailedCount++;
			continue;
		}
		deduped.push(c);
	}
	const failures: FailedCheckInfo[] = [];
	let pendingCount = 0;
	let passedCount = 0;
	let cancelledCount = 0;

	for (const c of deduped) {
		if (isCheckPending(c)) {
			pendingCount++;
			continue;
		}
		if (c.conclusion === "CANCELLED" || c.conclusion === "STALE") {
			cancelledCount++;
			continue;
		}
		if (isCheckRealFailure(c)) {
			failures.push({
				name: c.name,
				workflowName: c.workflowName,
				conclusion: c.conclusion ?? "FAILURE",
				detailsUrl: c.detailsUrl,
			});
			continue;
		}
		if (c.conclusion && PASSING_CONCLUSIONS.has(c.conclusion)) {
			if (c.conclusion === "SUCCESS") {
				passedCount++;
			}
		}
	}

	// Fail-closed guards: never declare green if GitHub's aggregate rollup is PENDING/EXPECTED,
	// if check pagination was truncated, or if GitHub's rollup is FAILURE/ERROR that is NOT
	// explained by an explicitly ignored check, a CANCELLED/STALE check (which GitHub maps to
	// rollup FAILURE), or a superseded earlier failed attempt!
	const rollupUpper = (options.rollupState ?? "").toUpperCase();
	const hasSupersededFailure = hadRawFailure && failures.length === 0;
	const hasExplainedRollupFailure =
		ignoredFailedCount > 0 || ignoredCancelledCount > 0 || cancelledCount > 0 || hasSupersededFailure;
	if (
		failures.length === 0 &&
		(options.checksTruncated === true || !hasExplainedRollupFailure) &&
		(rollupUpper === "FAILURE" || rollupUpper === "ERROR")
	) {
		failures.push({
			name: options.checksTruncated
				? "(truncated statusCheckRollup failure — check GitHub)"
				: `(GitHub statusCheckRollup ${rollupUpper})`,
			conclusion: rollupUpper,
		});
	}
	if (
		pendingCount === 0 &&
		((ignoredPendingCount === 0 && (rollupUpper === "PENDING" || rollupUpper === "EXPECTED")) ||
			options.checksTruncated === true)
	) {
		pendingCount = 1;
	}

	const cancelledOnly = failures.length === 0 && pendingCount === 0 && cancelledCount > 0 && passedCount === 0;
	const allGreen = failures.length === 0 && pendingCount === 0 && passedCount > 0;

	return {
		deduped,
		failures,
		pendingCount,
		passedCount,
		cancelledOnly,
		allGreen,
	};
}

export function summarizeCheckState(
	classified: ClassifiedChecks
): "green" | "failing" | "pending" | "unknown" {
	if (classified.failures.length > 0) return "failing";
	if (classified.pendingCount > 0) return "pending";
	if (classified.allGreen) return "green";
	return "unknown";
}

/**
 * Create the baseline watermark when first subscribing to a PR.
 * By default (`backfill = false`), marks all existing activity seen so only new events fire.
 * With `backfill = true`, leaves currently unresolved review threads unseen so the first diff enqueues them.
 */
export function createInitialWatermark(
	snapshot: PrSnapshot,
	options: { backfill?: boolean; ignoreChecks?: IgnoreCheckRule[] } = {}
): PrWatermark {
	const backfill = Boolean(options.backfill);
	const pendingReviewIds = new Set(
		snapshot.reviews.filter((r) => r.state === "PENDING").map((r) => r.id)
	);
	const unresolvedReviewIds = new Set<string>();
	const seenThreadCommentIds: string[] = [];

	for (const thread of snapshot.reviewThreads) {
		if (backfill && !thread.isResolved) {
			for (const c of thread.comments) {
				if (c.reviewId && !pendingReviewIds.has(c.reviewId)) {
					unresolvedReviewIds.add(c.reviewId);
				}
			}
			continue;
		}
		for (const c of thread.comments) {
			if (c.reviewId && pendingReviewIds.has(c.reviewId)) continue;
			seenThreadCommentIds.push(c.id);
		}
	}

	const seenReviewIds = snapshot.reviews
		.filter((r) => !pendingReviewIds.has(r.id) && !unresolvedReviewIds.has(r.id))
		.map((r) => r.id);

	const seenIssueCommentIds = snapshot.issueComments.map((c) => c.id);
	const classified = classifyChecks(snapshot.checks, {
		baseRefName: snapshot.baseRefName,
		ignoreChecks: options.ignoreChecks,
		rollupState: snapshot.rollupState,
		checksTruncated: snapshot.checksTruncated,
	});
	const seenFailedCheckNames = classified.failures.map(checkDisplayName);

	return {
		headRefOid: snapshot.headRefOid,
		mergeStateStatus: snapshot.mergeStateStatus,
		isInMergeQueue: Boolean(snapshot.isInMergeQueue),
		seenReviewIds,
		seenThreadCommentIds,
		seenIssueCommentIds,
		seenFailedChecksSha: snapshot.headRefOid,
		seenFailedCheckNames,
	};
}

function stripHtmlComments(body: string): string {
	return body.replace(/<!--[\s\S]*?-->/g, "").trim();
}

function addUnique(arr: string[], value: string): void {
	if (!arr.includes(value)) arr.push(value);
}

function buildThreadPayload(
	thread: ReviewThreadSnapshot,
	comments: ReviewThreadSnapshot["comments"],
	viewerLogin: string | null
): ReviewThreadPayload {
	return {
		threadId: thread.id,
		path: thread.path,
		line: thread.line,
		isOutdated: thread.isOutdated,
		comments: comments.map((c) => ({
			id: c.id,
			author: c.authorLogin,
			actorKind: classifyActor(c.authorType, c.authorLogin, viewerLogin),
			body: truncateText(c.body, MAX_COMMENT_BODY_CHARS),
			createdAt: c.createdAt,
		})),
	};
}

function combineActorKinds(kinds: ActorKind[]): ActorKind {
	if (kinds.includes("human")) return "human";
	if (kinds.includes("self")) return "self";
	return "bot";
}

function describeReviewer(authorLogin: string, actorKind: ActorKind): string {
	if (actorKind === "self") return `you (@${authorLogin})`;
	if (actorKind === "bot") return `bot @${authorLogin}`;
	return `@${authorLogin}`;
}

function allocateItem(
	store: WatchStore,
	snapshot: PrSnapshot,
	now: number,
	fields: Omit<
		BacklogItem,
		| "id"
		| "repo"
		| "prNumber"
		| "prTitle"
		| "prUrl"
		| "headRefName"
		| "baseRefName"
		| "headSha"
		| "createdAt"
		| "updatedAt"
		| "status"
	>
): BacklogItem {
	const item: BacklogItem = {
		id: store.nextItemId++,
		repo: snapshot.repo,
		prNumber: snapshot.number,
		prTitle: snapshot.title,
		prUrl: snapshot.url,
		headRefName: snapshot.headRefName,
		baseRefName: snapshot.baseRefName,
		headSha: snapshot.headRefOid,
		createdAt: now,
		updatedAt: now,
		status: "open",
		...fields,
	};
	store.items.push(item);
	return item;
}

/**
 * Collect thread IDs belonging to any currently dispatched item for a given PR.
 * Used to avoid self-echoing replies posted by Pi during the brief window before `done` runs.
 */
function activeDispatchedThreadIdsForPr(
	store: WatchStore,
	repo: string,
	prNumber: number,
	dispatchedIds?: ReadonlySet<number>
): Set<string> {
	const ids = new Set<string>();
	if (!dispatchedIds || dispatchedIds.size === 0) return ids;
	for (const item of store.items) {
		if (
			item.status === "open" &&
			item.repo === repo &&
			item.prNumber === prNumber &&
			dispatchedIds.has(item.id) &&
			item.details.threads
		) {
			for (const t of item.details.threads) {
				ids.add(t.threadId);
			}
		}
	}
	return ids;
}

/**
 * Diff a batch of fetched PR snapshots against the store, updating watermarks,
 * coalescing events into backlog items, auto-closing superseded/merged items,
 * and handling stack `base_merged` cascades.
 */
export function applyPollSnapshots(
	store: WatchStore,
	snapshots: PrSnapshot[],
	options: PollDiffOptions
): PollDiffResult {
	const result: PollDiffResult = {
		newItems: [],
		updatedItemIds: [],
		autoClosedItemIds: [],
		quietNotifications: [],
		unwatchedKeys: [],
		hasPendingCiBuffer: false,
	};

	const now = options.now;
	const viewerLogin = options.viewerLogin ?? store.viewerLogin;
	const ciSettleMs = options.ciSettleMs ?? CI_FAIL_SETTLE_MS;
	const ignoreChecks = options.ignoreChecks;

	// Capture each watched PR's prior baseRefName BEFORE updating snapshots, so we still detect
	// stacked child PRs even when GitHub automatically retargets them to `main` right after merge.
	const previousBaseByKey = new Map<string, string>();
	for (const [k, w] of Object.entries(store.watchedPrs)) {
		previousBaseByKey.set(k, w.baseRefName);
	}

	const ciStats = ensureCiTimingStats(store.ciStats);
	store.ciStats = ciStats;

	const mergedPrs: Array<{
		snapshot: PrSnapshot;
		wasInMergeQueue: boolean;
	}> = [];

	for (const snap of snapshots) {
		const key = prKey(snap.repo, snap.number);
		const watched = store.watchedPrs[key];
		if (!watched) continue;

		// Continuously learn job runtimes, runner queue waits, and scoped workflow wall-clock totals from every poll
		recordCheckObservations(ciStats, snap.headRefOid, snap.checks, now, { scope: "pr" });
		if (snap.mergeQueueEntry) {
			if (snap.mergeQueueEntry.checks.length > 0) {
				recordCheckObservations(
					ciStats,
					snap.mergeQueueEntry.headCommitOid ?? `mq-${snap.repo}-${snap.number}`,
					snap.mergeQueueEntry.checks,
					now,
					{ scope: "mq" }
				);
			}
			for (const peer of snap.mergeQueueEntry.peers ?? []) {
				if (peer.checks.length > 0 && peer.headCommitOid && peer.headCommitOid !== snap.mergeQueueEntry.headCommitOid) {
					recordCheckObservations(ciStats, peer.headCommitOid, peer.checks, now, { scope: "mq" });
				}
			}
		}

		const wasInMergeQueue = Boolean(watched.inMergeQueue || watched.watermark?.isInMergeQueue);
		const priorMqEnqueuedAt = watched.mergeQueueEnqueuedAt;
		const wasCiPending = Boolean(watched.lastRollupPending);

		// Keep PR metadata fresh
		watched.title = snap.title;
		watched.url = snap.url;
		watched.headRefName = snap.headRefName;
		watched.baseRefName = snap.baseRefName;
		watched.isDraft = snap.isDraft;
		watched.lastPolledAt = now;
		watched.reviewDecision = snap.reviewDecision ?? null;
		watched.conflicting = snap.mergeStateStatus === "DIRTY";

		// 1. Handle MERGED / CLOSED PRs: auto-close old open items and unwatch
		if (snap.state !== "OPEN") {
			if (snap.state === "MERGED" && wasInMergeQueue) {
				recordMergeQueueCompletion(
					ciStats,
					snap.repo,
					snap.baseRefName,
					priorMqEnqueuedAt,
					watched.mergeQueueInitialPosition ?? watched.mergeQueuePosition,
					now
				);
				if (priorMqEnqueuedAt) {
					const settled = settleEtaPrediction(
						ciStats,
						`mq:${snap.repo}#${snap.number}@${priorMqEnqueuedAt}`,
						now
					);
					if (settled?.bad) {
						result.quietNotifications.push(
							`⚠ ETA miss on PR #${snap.number} [mq${settled.position ? ` #${settled.position}` : ""}]: predicted ~${Math.round(settled.predictedMs / 60_000)}m, actual ~${Math.round(settled.actualMs / 60_000)}m`
						);
					}
				}
			} else if (priorMqEnqueuedAt) {
				dropEtaPrediction(ciStats, `mq:${snap.repo}#${snap.number}@${priorMqEnqueuedAt}`);
			}
			dropEtaPrediction(ciStats, `ci:${snap.repo}#${snap.number}@${snap.headRefOid}`);
			for (const item of store.items) {
				if (item.repo === snap.repo && item.prNumber === snap.number && item.status !== "done") {
					item.status = "done";
					item.updatedAt = now;
					item.resolutionNote = `PR ${snap.state.toLowerCase()}`;
					result.autoClosedItemIds.push(item.id);
				}
			}
			delete store.watchedPrs[key];
			result.unwatchedKeys.push(key);
			if (snap.state === "MERGED") {
				mergedPrs.push({ snapshot: snap, wasInMergeQueue });
			} else {
				result.quietNotifications.push(`PR #${snap.number} closed — unwatched.`);
			}
			continue;
		}

		// Initialize baseline if missing
		if (!watched.watermark) {
			watched.watermark = createInitialWatermark(snap, { backfill: false, ignoreChecks });
			const classified = classifyChecks(snap.checks, {
				baseRefName: snap.baseRefName,
				ignoreChecks,
				rollupState: snap.rollupState,
				checksTruncated: snap.checksTruncated,
			});
			watched.lastRollupPending = classified.pendingCount > 0;
			watched.checkState = summarizeCheckState(classified);
			watched.inMergeQueue = Boolean(snap.isInMergeQueue);
			watched.ciEta =
				classified.pendingCount > 0
					? estimateCiEta(ciStats, snap.headRefOid, snap.checks, {
							now,
							baseRefName: snap.baseRefName,
							ignoreChecks,
						})
					: undefined;
			if (watched.ciEta) {
				trackEtaPrediction(ciStats, `ci:${snap.repo}#${snap.number}@${snap.headRefOid}`, {
					kind: "ci",
					prNumber: snap.number,
					eta: watched.ciEta,
					now,
				});
			}
			if (watched.inMergeQueue) {
				watched.mergeQueuePosition = snap.mergeQueueEntry?.position ?? 1;
				watched.mergeQueueEnqueuedAt = snap.mergeQueueEntry?.enqueuedAt ?? new Date(now).toISOString();
				watched.mergeQueueInitialPosition = watched.mergeQueuePosition;
				watched.mergeQueueEta = estimateMergeQueueEta(
					ciStats,
					snap.repo,
					snap.baseRefName,
					snap.mergeQueueEntry,
					{ now, enqueuedAtFallback: watched.mergeQueueEnqueuedAt, ignoreChecks }
				);
				trackEtaPrediction(ciStats, `mq:${snap.repo}#${snap.number}@${watched.mergeQueueEnqueuedAt}`, {
					kind: "mq",
					prNumber: snap.number,
					eta: watched.mergeQueueEta,
					now,
				});
			} else {
				watched.mergeQueuePosition = undefined;
				watched.mergeQueueEnqueuedAt = undefined;
				watched.mergeQueueInitialPosition = undefined;
				watched.mergeQueueEta = undefined;
			}
			continue;
		}

		const wm = watched.watermark;
		const seenReviewSet = new Set(wm.seenReviewIds);
		const seenThreadCommentSet = new Set(wm.seenThreadCommentIds);
		const seenIssueCommentSet = new Set(wm.seenIssueCommentIds);
		const inFlightThreads = activeDispatchedThreadIdsForPr(
			store,
			snap.repo,
			snap.number,
			options.dispatchedIds
		);

		// 2. Head SHA changed -> supersede stale CI items and reset SHA-bound failure state
		if (wm.headRefOid !== snap.headRefOid) {
			dropEtaPrediction(ciStats, `ci:${snap.repo}#${snap.number}@${wm.headRefOid}`);
			for (const item of store.items) {
				if (
					item.repo === snap.repo &&
					item.prNumber === snap.number &&
					item.status === "open" &&
					(item.kind === "ci_failed" || item.kind === "ci_passed") &&
					item.headSha !== snap.headRefOid
				) {
					item.status = "done";
					item.updatedAt = now;
					item.resolutionNote = `Superseded by commit ${snap.headRefOid.slice(0, 7)}`;
					result.autoClosedItemIds.push(item.id);
				}
			}
			wm.headRefOid = snap.headRefOid;
			wm.seenFailedChecksSha = snap.headRefOid;
			wm.seenFailedCheckNames = [];
			wm.pendingCiFailure = undefined;
		}

		// 3. Review threads + Reviews (grouped cleanly, no empty reply-shell spam)
		const reviewById = new Map(snap.reviews.map((r) => [r.id, r]));
		const groupedByReview = new Map<string, ReviewThreadPayload[]>();
		const standaloneReplies: ReviewThreadPayload[] = [];

		for (const thread of snap.reviewThreads) {
			const rootAuthor = thread.comments[0];
			const isBotThread =
				rootAuthor !== undefined &&
				classifyActor(rootAuthor.authorType, rootAuthor.authorLogin, viewerLogin) === "bot";

			const newComments = thread.comments.filter((c, idx) => {
				if (seenThreadCommentSet.has(c.id)) return false;

				// Ignore comments belonging to an unsubmitted PENDING review (leave unseen so they
				// fire cleanly if/when the review is submitted).
				const commentReview = c.reviewId ? reviewById.get(c.reviewId) : undefined;
				if (commentReview?.state === "PENDING") {
					return false;
				}

				const actorKind = classifyActor(c.authorType, c.authorLogin, viewerLogin);

				// Avoid self-echo: self replies on already-resolved threads or inside bot-authored threads
				// (e.g. Copilot / PIT) are closing/status replies, not new review instructions.
				if (actorKind === "self" && idx > 0 && (thread.isResolved || isBotThread)) {
					addUnique(wm.seenThreadCommentIds, c.id);
					seenThreadCommentSet.add(c.id);
					return false;
				}

				// Avoid race while Pi is actively working on this exact thread before `done` runs
				if (actorKind === "self" && inFlightThreads.has(thread.id)) {
					return false;
				}

				return true;
			});

			if (newComments.length === 0) continue;

			// Mark captured comments as seen
			for (const c of newComments) {
				addUnique(wm.seenThreadCommentIds, c.id);
				seenThreadCommentSet.add(c.id);
			}

			// Decide whether these new comments belong to a newly submitted review or are standalone thread replies
			const firstReviewId = newComments[0]?.reviewId;
			const parentReview = firstReviewId ? reviewById.get(firstReviewId) : undefined;
			const isReplyOnlyShell =
				parentReview !== undefined &&
				parentReview.state === "COMMENTED" &&
				parentReview.body.trim() === "" &&
				thread.comments[0]?.id !== newComments[0]?.id;

			const payload = buildThreadPayload(thread, newComments, viewerLogin);

			if (firstReviewId && parentReview && !seenReviewSet.has(firstReviewId) && !isReplyOnlyShell) {
				const list = groupedByReview.get(firstReviewId) ?? [];
				list.push(payload);
				groupedByReview.set(firstReviewId, list);
			} else {
				standaloneReplies.push(payload);
				if (firstReviewId && isReplyOnlyShell && !seenReviewSet.has(firstReviewId)) {
					addUnique(wm.seenReviewIds, firstReviewId);
					seenReviewSet.add(firstReviewId);
				}
			}
		}

		// Emit grouped reviews
		for (const review of snap.reviews) {
			if (seenReviewSet.has(review.id)) continue;

			// Never emit or mark seen unsubmitted PENDING draft reviews (e.g. half-typed UI drafts
			// or synthetic PENDING wrappers from GraphQL addPullRequestReviewThreadReply).
			if (review.state === "PENDING") continue;

			const threads = groupedByReview.get(review.id) ?? [];
			const trimmedBody = review.body.trim();
			const actorKind = classifyActor(review.authorType, review.authorLogin, viewerLogin);

			addUnique(wm.seenReviewIds, review.id);
			seenReviewSet.add(review.id);

			// Ignore DISMISSED reviews
			if (review.state === "DISMISSED") continue;

			// Ignore empty COMMENTED (or unknown non-CHANGES_REQUESTED) shell reviews with no captured threads
			if (
				review.state !== "CHANGES_REQUESTED" &&
				review.state !== "APPROVED" &&
				trimmedBody === "" &&
				threads.length === 0
			) {
				continue;
			}

			// Bare APPROVED with no body and no inline threads -> enqueue pr_approved so Coordinator wakes up
			if (review.state === "APPROVED" && trimmedBody === "" && threads.length === 0) {
				const who = describeReviewer(review.authorLogin, actorKind);
				const item = allocateItem(store, snap, now, {
					kind: "pr_approved",
					actorKind,
					actorLogin: review.authorLogin,
					summary: `${who} approved PR`,
					details: {
						reviewId: review.id,
						reviewState: review.state,
					},
				});
				result.newItems.push(item);
				continue;
			}

			const who = describeReviewer(review.authorLogin, actorKind);
			const threadPart =
				threads.length > 0 ? ` (${threads.length} inline ${threads.length === 1 ? "thread" : "threads"})` : "";
			const stateLabel =
				review.state === "CHANGES_REQUESTED"
					? "requested changes"
					: review.state === "APPROVED"
						? "approved with comment"
						: "reviewed";

			const item = allocateItem(store, snap, now, {
				kind: "review_submitted",
				actorKind,
				actorLogin: review.authorLogin,
				summary: `${who} ${stateLabel}${threadPart}`,
				details: {
					reviewId: review.id,
					reviewState: review.state,
					reviewBody: trimmedBody ? truncateText(trimmedBody, MAX_COMMENT_BODY_CHARS) : undefined,
					threads: threads.length > 0 ? threads : undefined,
				},
			});
			result.newItems.push(item);
		}

		// Emit standalone thread replies (grouped into 1 item per poll for this PR)
		if (standaloneReplies.length > 0) {
			const allKinds: ActorKind[] = [];
			const logins = new Set<string>();
			for (const t of standaloneReplies) {
				for (const c of t.comments) {
					allKinds.push(c.actorKind);
					logins.add(c.author);
				}
			}
			const combinedKind = combineActorKinds(allKinds);
			const firstAuthor = Array.from(logins)[0] ?? "unknown";
			const who =
				logins.size === 1
					? describeReviewer(firstAuthor, combinedKind)
					: Array.from(logins)
							.map((l) => `@${l}`)
							.join(", ");

			const item = allocateItem(store, snap, now, {
				kind: "thread_reply",
				actorKind: combinedKind,
				actorLogin: firstAuthor,
				summary: `${who} replied on ${standaloneReplies.length} ${standaloneReplies.length === 1 ? "thread" : "threads"}`,
				details: {
					threads: standaloneReplies,
				},
			});
			result.newItems.push(item);
		}

		// 4. Top-level PR issue comments (all new comments — human, self, and bot — deduplicated by comment.id)
		for (const comment of snap.issueComments) {
			if (seenIssueCommentSet.has(comment.id)) continue;
			addUnique(wm.seenIssueCommentIds, comment.id);
			seenIssueCommentSet.add(comment.id);

			const cleaned = stripHtmlComments(comment.body);
			if (!cleaned) continue;

			const actorKind = classifyActor(comment.authorType, comment.authorLogin, viewerLogin);
			const who = describeReviewer(comment.authorLogin, actorKind);
			const firstLine = cleaned.split(/\r?\n/).find((l) => l.trim())?.trim().slice(0, 80) ?? "";
			const item = allocateItem(store, snap, now, {
				kind: "pr_comment",
				actorKind,
				actorLogin: comment.authorLogin,
				summary: `${who} commented: "${firstLine}"`,
				details: {
					issueCommentId: comment.id,
					issueCommentBody: truncateText(cleaned, MAX_COMMENT_BODY_CHARS),
				},
			});
			result.newItems.push(item);
		}

		// 5. Merge conflict detection (transition into DIRTY)
		if (snap.mergeStateStatus === "DIRTY" && wm.mergeStateStatus !== "DIRTY") {
			const item = allocateItem(store, snap, now, {
				kind: "merge_conflict",
				actorKind: "ci",
				summary: `Merge conflict with ${snap.baseRefName}`,
				details: {},
			});
			result.newItems.push(item);
		} else if (snap.mergeStateStatus !== "DIRTY" && wm.mergeStateStatus === "DIRTY") {
			// Conflict resolved -> auto-close open merge_conflict item
			for (const item of store.items) {
				if (
					item.repo === snap.repo &&
					item.prNumber === snap.number &&
					item.kind === "merge_conflict" &&
					item.status === "open"
				) {
					item.status = "done";
					item.updatedAt = now;
					item.resolutionNote = "Merge conflict resolved";
					result.autoClosedItemIds.push(item.id);
				}
			}
		}
		wm.mergeStateStatus = snap.mergeStateStatus;

		// 5b. Merge queue ejection detection (was in merge queue, dropped out while still OPEN)
		const nowInQueue = Boolean(snap.isInMergeQueue);
		watched.inMergeQueue = nowInQueue;
		if (wm.isInMergeQueue && !nowInQueue) {
			const item = allocateItem(store, snap, now, {
				kind: "merge_queue_ejected",
				actorKind: "ci",
				summary: "Ejected from the merge queue (PR is still open — inspect failure and re-enqueue)",
				details: {},
			});
			result.newItems.push(item);
		} else if (!wm.isInMergeQueue && nowInQueue) {
			// Entered merge queue -> auto-close any open merge_queue_ejected or pr_approved item
			for (const item of store.items) {
				if (
					item.repo === snap.repo &&
					item.prNumber === snap.number &&
					(item.kind === "merge_queue_ejected" || item.kind === "pr_approved") &&
					item.status === "open"
				) {
					item.status = "done";
					item.updatedAt = now;
					item.resolutionNote =
						item.kind === "pr_approved" ? "PR entered merge queue" : "Re-entered merge queue";
					result.autoClosedItemIds.push(item.id);
				}
			}
		}
		wm.isInMergeQueue = nowInQueue;
		if (nowInQueue) {
			const pos = snap.mergeQueueEntry?.position ?? watched.mergeQueuePosition ?? 1;
			watched.mergeQueuePosition = pos;
			if (!watched.mergeQueueEnqueuedAt) {
				watched.mergeQueueEnqueuedAt = snap.mergeQueueEntry?.enqueuedAt ?? new Date(now).toISOString();
			} else if (snap.mergeQueueEntry?.enqueuedAt) {
				watched.mergeQueueEnqueuedAt = snap.mergeQueueEntry.enqueuedAt;
			}
			if (watched.mergeQueueInitialPosition === undefined) {
				watched.mergeQueueInitialPosition = pos;
			}
			watched.mergeQueueEta = estimateMergeQueueEta(
				ciStats,
				snap.repo,
				snap.baseRefName,
				snap.mergeQueueEntry,
				{ now, enqueuedAtFallback: watched.mergeQueueEnqueuedAt, ignoreChecks }
			);
			trackEtaPrediction(ciStats, `mq:${snap.repo}#${snap.number}@${watched.mergeQueueEnqueuedAt}`, {
				kind: "mq",
				prNumber: snap.number,
				eta: watched.mergeQueueEta,
				now,
			});
		} else {
			if (priorMqEnqueuedAt) {
				dropEtaPrediction(ciStats, `mq:${snap.repo}#${snap.number}@${priorMqEnqueuedAt}`);
			}
			watched.mergeQueuePosition = undefined;
			watched.mergeQueueEnqueuedAt = undefined;
			watched.mergeQueueInitialPosition = undefined;
			watched.mergeQueueEta = undefined;
		}

		// 6. CI checks: deduplicate, ignore CANCELLED-only & configured ignoreChecks, debounce failures while pending
		const classified = classifyChecks(snap.checks, {
			baseRefName: snap.baseRefName,
			ignoreChecks,
			rollupState: snap.rollupState,
			checksTruncated: snap.checksTruncated,
		});
		watched.lastRollupPending = classified.pendingCount > 0;
		watched.checkState = summarizeCheckState(classified);
		watched.ciEta =
			classified.pendingCount > 0
				? estimateCiEta(ciStats, snap.headRefOid, snap.checks, {
						now,
						baseRefName: snap.baseRefName,
						ignoreChecks,
					})
				: undefined;
		const ciPredKey = `ci:${snap.repo}#${snap.number}@${snap.headRefOid}`;
		if (watched.ciEta) {
			trackEtaPrediction(ciStats, ciPredKey, {
				kind: "ci",
				prNumber: snap.number,
				eta: watched.ciEta,
				now,
			});
		} else if (wasCiPending && classified.pendingCount === 0) {
			if (classified.failures.length === 0 && classified.passedCount > 0) {
				const settled = settleEtaPrediction(ciStats, ciPredKey, now);
				if (settled?.bad) {
					result.quietNotifications.push(
						`⚠ ETA miss on PR #${snap.number} [ci]: predicted ~${Math.round(settled.predictedMs / 60_000)}m, actual ~${Math.round(settled.actualMs / 60_000)}m`
					);
				}
			} else {
				dropEtaPrediction(ciStats, ciPredKey);
			}
		}

		if (wm.seenFailedChecksSha !== snap.headRefOid) {
			wm.seenFailedChecksSha = snap.headRefOid;
			wm.seenFailedCheckNames = [];
			wm.pendingCiFailure = undefined;
		}

		// If all failures cleared on re-run, auto-close open `ci_failed` items for this SHA
		if (classified.failures.length === 0) {
			wm.pendingCiFailure = undefined;
			if (classified.pendingCount === 0 && classified.passedCount > 0) {
				for (const item of store.items) {
					if (
						item.repo === snap.repo &&
						item.prNumber === snap.number &&
						item.kind === "ci_failed" &&
						item.headSha === snap.headRefOid &&
						item.status === "open"
					) {
						item.status = "done";
						item.updatedAt = now;
						item.resolutionNote = "Checks passed on rerun";
						result.autoClosedItemIds.push(item.id);
					}
				}
			}
		} else {
			const seenFailSet = new Set(wm.seenFailedCheckNames);
			const unseenFailures = classified.failures.filter((f) => !seenFailSet.has(checkDisplayName(f)));

			if (unseenFailures.length > 0) {
				if (!wm.pendingCiFailure || wm.pendingCiFailure.sha !== snap.headRefOid) {
					wm.pendingCiFailure = {
						sha: snap.headRefOid,
						firstDetectedAt: now,
						checks: [...unseenFailures],
					};
				} else {
					const existingNames = new Set(wm.pendingCiFailure.checks.map(checkDisplayName));
					for (const f of unseenFailures) {
						const dn = checkDisplayName(f);
						if (!existingNames.has(dn)) {
							wm.pendingCiFailure.checks.push(f);
							existingNames.add(dn);
						}
					}
				}
			}

			// Flush buffered failures if no checks are pending OR settle window has elapsed
			if (wm.pendingCiFailure) {
				const shouldFlush =
					classified.pendingCount === 0 || now - wm.pendingCiFailure.firstDetectedAt >= ciSettleMs;

				if (shouldFlush) {
					const flushed = wm.pendingCiFailure.checks;
					wm.pendingCiFailure = undefined;
					for (const f of flushed) {
						addUnique(wm.seenFailedCheckNames, checkDisplayName(f));
					}

					// Coalesce into an existing open undispatched ci_failed item for this SHA if present
					const existingOpen = store.items.find(
						(i) =>
							i.repo === snap.repo &&
							i.prNumber === snap.number &&
							i.kind === "ci_failed" &&
							i.headSha === snap.headRefOid &&
							i.status === "open" &&
							!(options.dispatchedIds?.has(i.id))
					);

					if (existingOpen) {
						const prev = existingOpen.details.failedChecks ?? [];
						const prevNames = new Set(prev.map(checkDisplayName));
						for (const f of flushed) {
							if (!prevNames.has(checkDisplayName(f))) {
								prev.push(f);
								prevNames.add(checkDisplayName(f));
							}
						}
						existingOpen.details.failedChecks = prev;
						existingOpen.summary = formatCiFailureSummary(prev);
						existingOpen.updatedAt = now;
						result.updatedItemIds.push(existingOpen.id);
					} else {
						const item = allocateItem(store, snap, now, {
							kind: "ci_failed",
							actorKind: "ci",
							summary: formatCiFailureSummary(flushed),
							details: {
								failedChecks: flushed,
							},
						});
						result.newItems.push(item);
					}
				} else {
					result.hasPendingCiBuffer = true;
				}
			}
		}

		// 7. One-shot `onGreen` trigger
		if (watched.onGreen && classified.allGreen) {
			const note = typeof watched.onGreen === "string" && watched.onGreen.trim() ? watched.onGreen.trim() : undefined;
			watched.onGreen = undefined;
			watched.onGreenArmedAt = undefined;
			const item = allocateItem(store, snap, now, {
				kind: "ci_passed",
				actorKind: "ci",
				summary: note
					? `CI passed (${classified.passedCount} checks) — ${note}`
					: `CI passed (${classified.passedCount} checks)`,
				details: {
					onGreenNote: note,
				},
			});
			result.newItems.push(item);
		}
	}

	// 8. Emit `pr_merged` for each merged watched PR (including any stacked child PRs, even if GitHub
	//    already retargeted them to `main` right after merge) — 1 clean wake per merged PR.
	for (const merged of mergedPrs) {
		const snap = merged.snapshot;
		const stackedChildren: StackedChildRef[] = [];

		for (const [childKey, child] of Object.entries(store.watchedPrs)) {
			if (child.repo !== snap.repo) continue;
			const prevBase = previousBaseByKey.get(childKey);
			const matchesCurrent = child.baseRefName === snap.headRefName;
			const matchesPrevious = prevBase === snap.headRefName;
			if (!matchesCurrent && !matchesPrevious) continue;
			stackedChildren.push({
				prNumber: child.number,
				headRefName: child.headRefName,
				baseRefName: child.baseRefName,
				retargeted: !matchesCurrent && matchesPrevious,
			});
		}

		const queueSuffix = merged.wasInMergeQueue ? " (from merge queue)" : "";
		const childSuffix =
			stackedChildren.length > 0
				? `; stacked child PR(s): ${stackedChildren
						.map((c) => `#${c.prNumber}${c.retargeted ? ` (retargeted -> ${c.baseRefName})` : ""}`)
						.join(", ")}`
				: "";

		const item = allocateItem(store, snap, now, {
			kind: "pr_merged",
			actorKind: "ci",
			summary: `Merged into ${snap.baseRefName}${queueSuffix}${childSuffix}`,
			details: {
				mergedFromQueue: merged.wasInMergeQueue,
				mergedInto: snap.baseRefName,
				stackedChildren: stackedChildren.length > 0 ? stackedChildren : undefined,
			},
		});
		result.newItems.push(item);
	}

	pruneOldDoneItems(store);
	return result;
}

function formatCiFailureSummary(checks: FailedCheckInfo[]): string {
	if (checks.length === 1) {
		return `CI failed: ${checkDisplayName(checks[0]!)}`;
	}
	const preview = checks
		.slice(0, 2)
		.map((c) => c.name)
		.join(", ");
	const more = checks.length > 2 ? ` +${checks.length - 2} more` : "";
	return `CI failed (${checks.length} checks): ${preview}${more}`;
}

/**
 * Absorb Pi's own replies/resolutions into the PR watermark when an item is marked `done`,
 * without swallowing any brand-new unresolved review threads that the user may have opened concurrently.
 */
export function syncWatermarkOnDone(
	watched: WatchedPr,
	item: BacklogItem,
	snapshot: PrSnapshot,
	viewerLogin: string | null
): void {
	if (!watched.watermark) {
		watched.watermark = createInitialWatermark(snapshot, { backfill: false });
		return;
	}

	const wm = watched.watermark;
	const touchedThreadIds = new Set((item.details.threads ?? []).map((t) => t.threadId));

	for (const thread of snapshot.reviewThreads) {
		const absorbThread = thread.isResolved || touchedThreadIds.has(thread.id);
		if (!absorbThread) continue;
		for (const c of thread.comments) {
			const actorKind = classifyActor(c.authorType, c.authorLogin, viewerLogin);
			if (actorKind === "self" || thread.isResolved) {
				addUnique(wm.seenThreadCommentIds, c.id);
				if (c.reviewId) {
					const rev = snapshot.reviews.find((r) => r.id === c.reviewId);
					if (rev && rev.state === "COMMENTED" && rev.body.trim() === "") {
						addUnique(wm.seenReviewIds, rev.id);
					}
				}
			}
		}
	}

	// Collect reviewIds still referenced by unabsorbed unresolved threads so we don't prematurely mark them seen
	const seenCommentSet = new Set(wm.seenThreadCommentIds);
	const activeUnseenReviewIds = new Set<string>();
	for (const thread of snapshot.reviewThreads) {
		if (thread.isResolved) continue;
		for (const c of thread.comments) {
			if (!seenCommentSet.has(c.id) && c.reviewId) {
				activeUnseenReviewIds.add(c.reviewId);
			}
		}
	}

	// Also absorb any empty COMMENTED shell reviews by self created when posting thread replies
	for (const rev of snapshot.reviews) {
		const actorKind = classifyActor(rev.authorType, rev.authorLogin, viewerLogin);
		if (
			actorKind === "self" &&
			rev.state === "COMMENTED" &&
			rev.body.trim() === "" &&
			!activeUnseenReviewIds.has(rev.id)
		) {
			addUnique(wm.seenReviewIds, rev.id);
		}
	}

	// If Pi posted a reply as a top-level PR comment while handling a pr_comment item, absorb self comments only if item was pr_comment
	if (item.kind === "pr_comment") {
		for (const c of snapshot.issueComments) {
			const actorKind = classifyActor(c.authorType, c.authorLogin, viewerLogin);
			if (actorKind === "self") {
				addUnique(wm.seenIssueCommentIds, c.id);
			}
		}
	}

	// Update headRefOid if Pi pushed a new commit as part of resolving this item
	if (snapshot.headRefOid && wm.headRefOid !== snapshot.headRefOid) {
		wm.headRefOid = snapshot.headRefOid;
		wm.seenFailedChecksSha = snapshot.headRefOid;
		wm.seenFailedCheckNames = [];
		wm.pendingCiFailure = undefined;
	}

	watched.inMergeQueue = Boolean(snapshot.isInMergeQueue);
	watched.reviewDecision = snapshot.reviewDecision ?? null;
	watched.conflicting = snapshot.mergeStateStatus === "DIRTY";
}

function isInsideProjectRoot(wtPath: string, projectRoot: string | undefined): boolean {
	if (!projectRoot) return true;
	const root = projectRoot.endsWith("/") ? projectRoot.slice(0, -1) : projectRoot;
	return wtPath === root || wtPath.startsWith(`${root}/`);
}

function worktreePriority(wtPath: string, projectRoot: string | undefined): number {
	if (projectRoot && isInsideProjectRoot(wtPath, projectRoot)) return 0;
	if (wtPath.includes("/.claude/worktrees/")) return 2;
	return 1;
}

function collectStackBranches(branch: string, watchedPrs: Record<string, WatchedPr>): Set<string> {
	const related = new Set<string>([branch]);
	const allPrs = Object.values(watchedPrs);
	let grew = true;
	while (grew) {
		grew = false;
		for (const pr of allPrs) {
			if (related.has(pr.headRefName) && pr.baseRefName && pr.baseRefName !== "main" && pr.baseRefName !== "master") {
				if (!related.has(pr.baseRefName)) {
					related.add(pr.baseRefName);
					grew = true;
				}
			}
			if (related.has(pr.baseRefName) && pr.headRefName && !related.has(pr.headRefName)) {
				related.add(pr.headRefName);
				grew = true;
			}
		}
	}
	return related;
}

export function resolveWorktreeForBranch(
	branch: string,
	worktrees: WorktreeInfo[],
	watchedPrs: Record<string, WatchedPr>,
	projectRoot?: string
): WorktreeResolution {
	const ranked = [...worktrees].sort(
		(a, b) => worktreePriority(a.path, projectRoot) - worktreePriority(b.path, projectRoot)
	);

	const stackBranches = collectStackBranches(branch, watchedPrs);
	const bestSibling = ranked.find((w) => w.branch !== branch && stackBranches.has(w.branch));

	const direct = ranked.find((w) => w.branch === branch);
	if (direct) {
		const external = projectRoot ? !isInsideProjectRoot(direct.path, projectRoot) : false;
		return {
			worktreePath: direct.path,
			...(external ? { external: true } : {}),
			...(external && bestSibling && isInsideProjectRoot(bestSibling.path, projectRoot)
				? { siblingWorktreeHint: { branch: bestSibling.branch, path: bestSibling.path } }
				: {}),
		};
	}

	if (bestSibling) {
		return {
			worktreePath: null,
			siblingWorktreeHint: { branch: bestSibling.branch, path: bestSibling.path },
		};
	}

	return { worktreePath: null };
}

/**
 * Pick the next `open` backlog item eligible for auto-dispatch:
 * - Never re-dispatches an item already in `dispatchedIds`.
 * - Never dispatches a second item for a PR that already has an item in `dispatchedIds`.
 * - Never dispatches an item whose local worktree is already busy with another dispatched item.
 * - Prioritizes `self` > `bot`/`ci` > `human`? Keep FIFO order so backlog feels predictable!
 */
export function pickNextDispatchableItem(
	store: WatchStore,
	dispatchedIds: ReadonlySet<number>,
	worktrees: WorktreeInfo[]
): BacklogItem | null {
	const busyPrKeys = new Set<string>();
	const busyWorktreePaths = new Set<string>();

	for (const item of store.items) {
		if (item.status !== "open" || !dispatchedIds.has(item.id)) continue;
		busyPrKeys.add(prKey(item.repo, item.prNumber));
		const res = resolveWorktreeForBranch(item.headRefName, worktrees, store.watchedPrs);
		if (res.worktreePath) {
			busyWorktreePaths.add(res.worktreePath);
		}
	}

	for (const item of store.items) {
		if (item.status !== "open") continue;
		if (dispatchedIds.has(item.id)) continue;
		if (busyPrKeys.has(prKey(item.repo, item.prNumber))) continue;

		const res = resolveWorktreeForBranch(item.headRefName, worktrees, store.watchedPrs);
		if (res.worktreePath && busyWorktreePaths.has(res.worktreePath)) {
			continue;
		}
		return item;
	}

	return null;
}

export function pruneOldDoneItems(store: WatchStore): void {
	const doneItems = store.items.filter((i) => i.status === "done");
	if (doneItems.length <= MAX_DONE_ITEMS) return;
	const dropIds = new Set(
		doneItems
			.sort((a, b) => a.updatedAt - b.updatedAt)
			.slice(0, doneItems.length - MAX_DONE_ITEMS)
			.map((i) => i.id)
	);
	store.items = store.items.filter((i) => !dropIds.has(i.id));
}
