/**
 * Shared data model for `shepherd`.
 *
 * One unified model:
 *   - `PrSummary`      Canonical PR metadata + live health (checks, review, conflict, MQ, threads)
 *   - `WatchedPr`      A `PrSummary` actively tracked with poll watermarks & one-shot triggers
 *   - `EpicTopology`   Slow-changing GitHub issue hierarchy (`Epic -> Feature -> Task`) + PR ownership
 *   - `WatchStore`     Single durable per-project JSON file storing both watched PRs and epic topology
 */

export type ActorKind = "bot" | "human" | "self";

export type CheckState = "green" | "failing" | "pending" | "unknown";

export type EventKind =
	| "review_submitted"
	| "pr_approved"
	| "thread_reply"
	| "pr_comment"
	| "flaky_test"
	| "ci_failed"
	| "ci_passed"
	| "merge_conflict"
	| "base_merged"
	| "merge_queue_ejected"
	| "pr_merged";

export type ItemStatus = "open" | "needs_you" | "done";

export type OnGreenAction = "copilot" | "notify";

export interface ThreadCommentSnapshot {
	id: string;
	body: string;
	createdAt: string;
	authorLogin: string;
	authorType: string;
	reviewId?: string;
}

export interface ReviewThreadSnapshot {
	id: string;
	isResolved: boolean;
	isOutdated: boolean;
	path: string;
	line: number | null;
	comments: ThreadCommentSnapshot[];
}

export interface ReviewSnapshot {
	id: string;
	state: string;
	body: string;
	submittedAt: string;
	authorLogin: string;
	authorType: string;
	commitOid?: string;
}

export interface IssueCommentSnapshot {
	id: string;
	body: string;
	createdAt: string;
	updatedAt: string;
	authorLogin: string;
	authorType: string;
}

export interface CheckItemSnapshot {
	kind: "check_run" | "status_context";
	name: string;
	workflowName?: string;
	status: string;
	conclusion: string | null;
	detailsUrl?: string;
	startedAt?: string;
	completedAt?: string;
}

export interface PrSnapshot {
	repo: string;
	number: number;
	title: string;
	url: string;
	state: "OPEN" | "MERGED" | "CLOSED";
	isDraft: boolean;
	headRefName: string;
	baseRefName: string;
	headRefOid: string;
	mergeStateStatus: string;
	reviewDecision?: string | null;
	isInMergeQueue?: boolean;
	reviews: ReviewSnapshot[];
	reviewThreads: ReviewThreadSnapshot[];
	issueComments: IssueCommentSnapshot[];
	checks: CheckItemSnapshot[];
	ciFailureAnalysis?: string;
}

export interface FailedCheckInfo {
	name: string;
	workflowName?: string;
	conclusion: string;
	detailsUrl?: string;
}

export interface PendingCiFailureBuffer {
	sha: string;
	firstDetectedAt: number;
	checks: FailedCheckInfo[];
}

export interface PrWatermark {
	headRefOid: string;
	mergeStateStatus: string;
	isInMergeQueue?: boolean;
	seenReviewIds: string[];
	seenThreadCommentIds: string[];
	seenIssueCommentIds: string[];
	seenFlakyTestKeys?: string[];
	seenFailedChecksSha: string;
	seenFailedCheckNames: string[];
	pendingCiFailure?: PendingCiFailureBuffer;
}

/** Canonical PR summary shared across epic discovery, live PR polling, and UI rendering. */
export interface PrSummary {
	repo: string;
	number: number;
	title: string;
	url: string;
	headRefName: string;
	baseRefName: string;
	isDraft: boolean;
	authorLogin?: string;
	reviewDecision?: string | null;
	checkState: CheckState;
	inMergeQueue?: boolean;
	conflicting?: boolean;
	unresolvedThreadCount?: number;
	updatedAt?: string;
}

export interface WatchedPr extends PrSummary {
	addedAt: number;
	lastPolledAt?: number;
	lastRollupPending?: boolean;
	onGreen?: OnGreenAction;
	onGreenArmedAt?: number;
	watermark?: PrWatermark;
}

export interface ReviewThreadPayload {
	threadId: string;
	path: string;
	line: number | null;
	isOutdated: boolean;
	comments: Array<{
		id: string;
		author: string;
		actorKind: ActorKind;
		body: string;
		createdAt: string;
	}>;
}

export interface IgnoreCheckRule {
	/** Case-insensitive exact match against GitHub Actions workflow name. */
	workflow?: string;
	/** Case-insensitive exact match against check run / status context name. */
	name?: string;
	/** Case-insensitive prefix match against check run / status context name. */
	namePrefix?: string;
	/** If true, applies only when PR targets a non-default branch (baseRefName !== "main" && !== "master"). */
	whenStacked?: boolean;
}

export interface FlakyTestInfo {
	key: string;
	className: string;
	methodName: string;
	filePath?: string;
	jobs?: string[];
	firstFlaggedSha?: string;
}

export interface StackedChildRef {
	prNumber: number;
	headRefName: string;
	baseRefName: string;
	retargeted: boolean;
}

export interface BacklogItemDetails {
	reviewId?: string;
	reviewState?: string;
	reviewBody?: string;
	threads?: ReviewThreadPayload[];
	issueCommentId?: string;
	issueCommentBody?: string;
	flakyTests?: FlakyTestInfo[];
	failedChecks?: FailedCheckInfo[];
	ciFailureAnalysis?: string;
	onGreenIntent?: OnGreenAction;
	mergedBasePr?: number;
	mergedFromQueue?: boolean;
	mergedInto?: string;
	stackedChildren?: StackedChildRef[];
}

export interface BacklogItem {
	id: number;
	repo: string;
	prNumber: number;
	prTitle: string;
	prUrl: string;
	headRefName: string;
	baseRefName: string;
	headSha: string;
	kind: EventKind;
	actorKind: ActorKind | "ci";
	actorLogin?: string;
	createdAt: number;
	updatedAt: number;
	status: ItemStatus;
	summary: string;
	details: BacklogItemDetails;
	parkedSummary?: string;
	draftReply?: string;
	resolutionNote?: string;
}

/** Issue node inside the epic hierarchy; references PRs by number rather than duplicating PR state. */
export interface EpicIssueNode {
	number: number;
	title: string;
	state: string;
	url: string;
	milestone: string | null;
	milestoneDueOn: string | null;
	status: string | null;
	statusCategory: string | null;
	blocked: boolean;
	/** Open PR numbers owned directly by this issue, ordered bottom-to-top along stack chains. */
	prNumbers: number[];
	children: EpicIssueNode[];
}

/** Slow-changing epic topology + fallback summaries for discovered open PRs. */
export interface EpicTopology {
	fetchedAt: number;
	repo: string;
	epicNumber: number;
	epicTitle: string;
	epicUrl: string;
	epicStatus: string | null;
	epicStatusCategory: string | null;
	viewerLogin?: string | null;
	totalOpenIssues: number;
	tree: EpicIssueNode[];
	unassignedPrNumbers: number[];
	/** Fallback metadata for open PRs discovered on the epic (overridden by live `watchedPrs`). */
	discoveredPrs: Record<string, PrSummary>;
}

export interface WatchStore {
	version: 1;
	projectRoot: string;
	defaultRepo: string | null;
	viewerLogin: string | null;
	nextItemId: number;
	watchedPrs: Record<string, WatchedPr>;
	items: BacklogItem[];
	epic?: EpicTopology | null;
}

export interface WorktreeInfo {
	path: string;
	branch: string;
	head: string;
}

export interface WorktreeResolution {
	worktreePath: string | null;
	/** True when `worktreePath` lives outside the current projectRoot (e.g. a stale `.claude/worktrees/` dir). */
	external?: boolean;
	siblingWorktreeHint?: {
		branch: string;
		path: string;
	};
}

export interface EpicConfig {
	root: string;
	label: string;
	repo: string;
	owner: string;
	name: string;
	epic: number;
	trackedPrs: number[];
	ignoreChecks: IgnoreCheckRule[];
}

export function prKey(repo: string, prNumber: number): string {
	return `${repo}#${prNumber}`;
}
