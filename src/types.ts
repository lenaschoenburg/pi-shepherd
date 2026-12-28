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

/** Observation, not acknowledgement: the IDs visible at the last successful flow poll. */
export type FlowObservation = {
	headSha: string;
	reviewIds: string[];
	threadCommentIds: string[];
	issueCommentIds: string[];
};

export type CheckState = "green" | "failing" | "pending" | "unknown";

export type EventKind =
	| "review_submitted"
	| "pr_approved"
	| "thread_reply"
	| "pr_comment"
	| "ci_failed"
	| "ci_passed"
	| "merge_conflict"
	| "base_merged"
	| "merge_queue_ejected"
	| "pr_merged";

export type ItemStatus = "open" | "needs_you" | "done";

/** One-shot CI-green trigger: `true` for a plain notification, or a short follow-up note. */
export type OnGreenTrigger = true | string;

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
	runId?: number;
	replacementRunId?: number;
	kind: "check_run" | "status_context";
	name: string;
	workflowName?: string;
	status: string;
	conclusion: string | null;
	detailsUrl?: string;
	startedAt?: string;
	completedAt?: string;
	/** Workflow run or check suite creation time (used to measure runner queue wait & workflow wall-clock). */
	runCreatedAt?: string;
}

export interface MergeQueuePeerSnapshot {
	position: number;
	prNumber?: number;
	state: string;
	headCommitOid?: string;
	checks: CheckItemSnapshot[];
}

export interface MergeQueueEntrySnapshot {
	position: number;
	state: string;
	enqueuedAt?: string;
	estimatedTimeToMergeSec?: number;
	headCommitOid?: string;
	checks: CheckItemSnapshot[];
	/** Live peer entries currently in the same merge queue (used to model parallel speculative batches). */
	peers?: MergeQueuePeerSnapshot[];
}

export interface EtaEstimate {
	/** Absolute epoch ms when CI or merge queue is expected to finish (supports live countdown). */
	etaAt: number;
	confidence: "observed" | "fallback";
	waitingForRunner?: boolean;
	bottleneck?: string;
	queuePosition?: number;
	/** Position of an earlier merge-queue entry that already has a failing check (likely queue reset). */
	aheadFailingPosition?: number;
}

export interface DurationStat {
	recentMs?: number[];
	emaMs: number;
	highMs: number;
	samples: number;
	updatedAt: number;
}

export interface ActiveEtaPrediction {
	kind: "ci" | "mq";
	prNumber: number;
	predictedAt: number;
	predictedEtaAt: number;
	predictedRemMs: number;
	bottleneck?: string;
	position?: number;
}

export interface EtaFeedbackSample {
	kind: "ci" | "mq";
	prNumber: number;
	predictedMs: number;
	actualMs: number;
	/** Signed error: `predictedMs - actualMs` (positive = overestimated, negative = underestimated). */
	errorMs: number;
	at: number;
	bottleneck?: string;
	position?: number;
	bad: boolean;
}

export interface EtaCalibrationBucket {
	samples: number;
	maeMs: number;
	biasMs: number;
	/** Bounded EMA of `actual / predicted` used to gently self-correct systematic bias. */
	scaleFactor: number;
	badCount: number;
}

export interface CiTimingStats {
	jobs: Record<string, DurationStat>;
	jobFamilies: Record<string, DurationStat>;
	workflows: Record<string, DurationStat>;
	queueWaits: Record<string, DurationStat>;
	mergeQueues: Record<string, DurationStat>;
	mergeQueuePerPosition: Record<string, DurationStat>;
	seenSamples: string[];
	queuedSince: Record<string, number>;
	/** Active in-flight ETA predictions awaiting completion so we can measure real accuracy. */
	activePredictions?: Record<string, ActiveEtaPrediction>;
	/** Rolling calibration accuracy buckets + recent prediction outcomes (feedback loop). */
	calibration?: {
		ci?: EtaCalibrationBucket;
		mq?: EtaCalibrationBucket;
		recent: EtaFeedbackSample[];
	};
}

export interface PrSnapshot {
	repo: string;
	number: number;
	title: string;
	url: string;
	state: "OPEN" | "MERGED" | "CLOSED";
	mergedAt?: string;
	isDraft: boolean;
	headRefName: string;
	baseRefName: string;
	headRefOid: string;
	mergeStateStatus: string;
	reviewDecision?: string | null;
	isInMergeQueue?: boolean;
	requestedReviewers?: string[];
	mergeable?: string;
	mergeQueueEntry?: MergeQueueEntrySnapshot;
	reviews: ReviewSnapshot[];
	reviewThreads: ReviewThreadSnapshot[];
	issueComments: IssueCommentSnapshot[];
	retryNote?: string;
	/** GitHub's aggregate statusCheckRollup state (SUCCESS | PENDING | EXPECTED | FAILURE | ERROR). */
	rollupState?: string;
	/** True when check pagination hit its page cap before exhausting all contexts. */
	checksTruncated?: boolean;
	checksPartial?: boolean;
	checks: CheckItemSnapshot[];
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
	headRefOid?: string;
	mergeable?: string;
	approvers?: string[];
	requestedReviewers?: string[];
	unresolvedHumanThreads?: number;
	passedCount?: number;
	pendingCount?: number;
	failedCheckNames?: string[];
	replacementRuns?: number[];
	pendingCheck?: string;
	checksPartial?: boolean;
	mergeQueueState?: string;
	aheadFailingPosition?: number;
	mergeQueuePeers?: string[];
	inMergeQueue?: boolean;
	mergeQueuePosition?: number;
	mergeQueueEnqueuedAt?: string;
	mergeQueueInitialPosition?: number;
	ciEta?: EtaEstimate;
	mergeQueueEta?: EtaEstimate;
	conflicting?: boolean;
	updatedAt?: string;
}

export interface WatchedPr extends PrSummary {
	/** Cached by a delivery runner, not subscribed to passive polling or Sentinel. */
	flowOnly?: true;
	addedAt: number;
	lastPolledAt?: number;
	lastRollupPending?: boolean;
	onGreen?: OnGreenTrigger;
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
	failedChecks?: FailedCheckInfo[];
	onGreenNote?: string;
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

export interface GraphqlRateLimit {
	remaining: number;
	resetAt?: string;
	cost?: number;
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
	ciStats?: CiTimingStats;
	/** Last poll timestamp across all sibling Pi sessions sharing this store (prevents N× duplicate polling). */
	lastSharedPollAt?: number;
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
