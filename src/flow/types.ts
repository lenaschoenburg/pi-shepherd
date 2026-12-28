import { defineDoc, defineSignal, type ConversationId, type ModelRef, type TaskId } from "@earendil-works/pi-durable";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { arr, bool, num, obj, oneOf, opt, str } from "@earendil-works/pi-schema";

export const FLOW_PHASES = [
	"implement",
	"simplify",
	"review",
	"open_draft",
	"bot_review_loop",
	"awaiting_ready_ack",
	"ready_for_human",
	"human_review_loop",
	"awaiting_human_decision",
	"paused",
	"done",
	"aborted",
	"faulted",
] as const;

export type FlowPhase = (typeof FLOW_PHASES)[number];

export const JUMPABLE_PHASES = [
	"implement",
	"simplify",
	"review",
	"open_draft",
	"bot_review_loop",
	"awaiting_ready_ack",
	"ready_for_human",
	"human_review_loop",
] as const;

export type JumpablePhase = (typeof JUMPABLE_PHASES)[number];

export type CopilotEffort = "ADAPTIVE" | "STANDARD" | false;

import type { FlowObservation, IgnoreCheckRule } from "../types.ts";
export type { IgnoreCheckRule } from "../types.ts";

export interface ModelSpec {
	provider: string;
	modelId: string;
	thinkingLevel: ModelThinkingLevel;
}

export interface PrMetadataConfig {
	labels: string[];
	projects: string[];
	removeProjects: string[];
	reviewers: string[];
	trimAutoReviewers: boolean;
	copilotReview: CopilotEffort;
	issueStatus: {
		inProgress?: string;
		inReview?: string;
		done?: string;
	};
}

export interface FlowModelsConfig {
	implement: string;
	simplify: string;
	review: string;
	describe: string;
	fix: string;
	triage: string;
	/** Optional cheap read-only model for CI-only failure triage (outside the local build slot); "" disables. */
	ciTriage?: string;
}

export interface FlowHooksConfig {
	afterOpenDraft?: string;
	beforeReady?: string;
}

export interface ProjectFlowConfig {
	repo: string;
	defaultBranch: string;
	maxReviewRounds: number;
	maxBotFixRounds: number;
	maxBotReviewRounds: number;
	maxTurnsPerStep: number;
	/** Max heavy local build steps allowed across concurrent flows (0 = unlimited). */
	maxConcurrentLocalSteps: number;
	/** Default bash timeout (seconds) injected when a sub-agent omits `timeout` (0 = unlimited). */
	defaultBashTimeoutSec: number;
	pollActiveMs: number;
	pollQuietMs: number;
	models: FlowModelsConfig;
	pr: PrMetadataConfig;
	ignoreChecks: IgnoreCheckRule[];
	hooks: FlowHooksConfig;
	env: Record<string, string>;
}

export interface FlowStartOverrides {
	reviewers?: string[];
	labels?: string[];
	simplify?: boolean;
	copilotReview?: CopilotEffort;
	maxReviewRounds?: number;
	models?: Partial<FlowModelsConfig>;
}

/** Only the pinned runner can supply a server-created PR session. */
export type DeliverySession = { coordinator: string; workspace: string; session: string; main: string };
export type NativeStep = { ticket: string; prompt: string; sent?: boolean; result?: string };

/** Input persisted on the durable PRDeliveryTask. Plain JSON-safe values only. */
export type PRDeliveryInput = {
	native?: DeliverySession;
	flowId: string;
	title: string;
	task: string;
	worktree: string;
	branch: string;
	baseBranch: string;
	defaultBranch: string;
	repo: string;
	projectRoot: string;
	issueNumber?: number;
	closesIssue?: boolean;
	startPhase: JumpablePhase;
	prNumber?: number;
	prUrl?: string;
	prNodeId?: string;
	simplify: boolean;
	maxReviewRounds: number;
	maxBotFixRounds: number;
	maxBotReviewRounds?: number;
	maxTurnsPerStep: number;
	pollActiveMs: number;
	pollQuietMs: number;
	models: FlowModelsConfig;
	prConfig: PrMetadataConfig;
	ignoreChecks: IgnoreCheckRule[];
	hooks: FlowHooksConfig;
};

export type PendingAttentionKind =
	| "ask_coordinator"
	| "ready_for_human_gate"
	| "human_feedback"
	| "stuck_or_failed";

export type PendingAttention = {
	id: string;
	kind: PendingAttentionKind;
	flowId: string;
	phase: string;
	summary: string;
	question?: string;
	draftReply?: string;
	targetTaskId?: number;
	commentId?: number;
	threadId?: string;
	isIssueComment?: boolean;
	askedAt: number;
	notifiedAt?: number;
};

export type FlowStepCost = {
	seq: number;
	step: string;
	model: string;
	costUsd: number;
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	durationMs: number;
	completedAt: number;
};

export type FlowSummaryRecord = {
	native?: DeliverySession;
	nativeStep?: NativeStep;
	flowId: string;
	taskId: number;
	title: string;
	repo: string;
	worktree: string;
	branch: string;
	baseBranch: string;
	issueNumber?: number;
	prNumber?: number;
	prUrl?: string;
	phase: string;
	statusLine: string;
	pendingCi?: boolean;
	observed?: FlowObservation;
	/** Display-only hints from the current step. Older ledgers omit these. */
	ciWaitAttempt?: number;
	reviewState?: "approved" | "conflict" | "queued" | "failed" | "ci" | "review";
	reviewRound: number;
	botFixRound: number;
	activeConversationId?: number;
	lastConversationId?: number;
	/** True while an `ask_coordinator` reply has been received and the step is waiting to re-acquire a local build slot. */
	waitingForLocalSlot?: boolean;
	stepStartedAt?: number;
	controlKey?: string;
	gateKey?: string;
	lastSummary?: string;
	lastDiffStat?: string;
	pendingAttention?: PendingAttention;
	createdAt: number;
	updatedAt: number;
	completedAt?: number;
	totalCostUsd: number;
	stepCosts?: FlowStepCost[];
};

export type FlowLedgerState = {
	flows: Record<string, FlowSummaryRecord>;
	/** Durable notification events awaiting delivery to Coordinator. */
	pendingNotifications: Array<{
		id: string;
		flowId: string;
		kind: "attention" | "milestone" | "done" | "error";
		message: string;
		createdAt: number;
		deliveredAt?: number;
	}>;
};

/** Session-scoped durable document holding all PR flows and wake notifications. */
export const FlowLedgerDoc = defineDoc<FlowLedgerState>({
	kind: "pr_flow.ledger",
	version: 1,
	scope: "session",
	initial: () => ({ flows: {}, pendingNotifications: [] }),
	checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 24,
});

export const NativeResult = defineSignal({
	name: "pr_flow.native_result", version: 1, schema: obj({ result: str() }),
});

/** Signal delivered to a parked `ask_coordinator` tool task when Coordinator replies. */
export const HelpAnswerSignal = defineSignal({
	name: "pr_flow.help_answer",
	version: 1,
	schema: obj({
		answer: str(),
	}),
});

/** Signal delivered to PRDeliveryTask when Coordinator approves/revises a gate or human feedback. */
export const GateDecisionSignal = defineSignal({
	name: "pr_flow.gate_decision",
	version: 1,
	schema: obj({
		decision: oneOf(["approve", "revise", "reply", "ignore", "retry"]),
		message: opt(str()),
		reviewers: opt(arr(str())),
	}),
});

/** Signal delivered to PRDeliveryTask for pause / resume / jump escape-hatch commands. */
export const ControlSignal = defineSignal({
	name: "pr_flow.control",
	version: 1,
	schema: obj({
		command: oneOf(["pause", "resume", "jump"]),
		phase: opt(str()),
		prNumber: opt(num()),
		prUrl: opt(str()),
		note: opt(str()),
		skipSimplify: opt(bool()),
	}),
});

export type GateDecisionValue = {
	decision: "approve" | "revise" | "reply" | "ignore" | "retry";
	message?: string;
	reviewers?: string[];
};

export type ControlSignalValue = {
	command: "pause" | "resume" | "jump";
	phase?: string;
	prNumber?: number;
	prUrl?: string;
	note?: string;
	skipSimplify?: boolean;
};

export type BotWatermark = {
	lastSha?: string;
	/** Exact draft revision pushed by Shepherd, awaiting GitHub visibility. */
	pendingPushSha?: string;
	seenReviewIds: string[];
	seenCommentIds: string[];
	seenIssueCommentIds: string[];
	seenFailedSha?: string;
	waitSha?: string;
	waitCount?: number;
	copilotRequestedAt?: number;
	copilotRetryAt?: number;
	copilotAttempts?: number;
	flakeRerunSha?: string;
	flakeRerunCount?: number;
	copilotRequestedForSha?: string;
	copilotReviewedForSha?: string;
	copilotCompleted?: boolean;
	wasInMergeQueue?: boolean;
	conflictNotifiedForSha?: string;
	approvedNotifiedForSha?: string;
	reviewersTrimmedInHumanLoop?: boolean;
};

export type HumanFeedbackItem = {
	id: string;
	kind: "review_thread" | "issue_comment" | "review_body";
	author: string;
	body: string;
	path?: string;
	line?: number;
	commentId?: number;
	threadId?: string;
	reviewId?: string;
	reviewState?: string;
};

export type QueuedAgentStep = {
	step: NonNullable<PRDeliveryCheckpoint["waitStep"]>;
	modelSpec: string;
	readOnly: boolean;
	readyPush?: "additive" | "conflict";
	prompt: string;
	statusLine: string;
	returnPhase?: "bot_review_loop" | "human_review_loop";
};

export type PRDeliveryCheckpoint = {
	phase:
		| "implement"
		| "wait_local_slot"
		| "wait_agent"
		| "simplify"
		| "review"
		| "describe_draft"
		| "open_draft"
		| "bot_review_loop"
		| "awaiting_ready_ack"
		| "ready_for_human"
		| "human_review_loop"
		| "awaiting_human_decision"
		| "paused"
		| "done";
	/** Monotonic counter for unique signal keys across loops/retries. */
	seq: number;
	prNumber?: number;
	prUrl?: string;
	prNodeId?: string;
	/** Live base branch observed from GitHub (updates when a stacked PR is retargeted after its parent merges). */
	baseBranch?: string;
	reviewRound: number;
	botFixRound: number;
	/** Number of bot-review fix rounds completed in `bot_review_loop` (capped by `maxBotReviewRounds`, default 2). */
	botReviewRound?: number;
	/** Consecutive unattended auto-fix rounds in `human_review_loop` before parking (reset on quiet green poll or explicit Coordinator action). */
	humanAutoFixRounds?: number;
	lastSummary?: string;
	lastReviewFeedback?: string;
	lastDiffStat?: string;
	/** Clean human-facing PR description written by the dedicated describe agent. */
	prDescription?: string;
	/** Git HEAD SHA when `prDescription` was last written/refreshed. */
	describedSha?: string;
	/** Native review revision. Never open a draft from another local commit. */
	reviewHead?: string;
	watermark: BotWatermark;
	/** Queued heavy local step waiting for a build slot when `phase === "wait_local_slot"`. */
	queuedStep?: QueuedAgentStep;
	/** Active wait_agent fields */
	waitStep?:
		| "implement"
		| "simplify"
		| "review"
		| "describe_draft"
		| "describe_ready"
		| "ci_triage"
		| "bot_fix"
		| "revise"
		| "human_triage"
		| "human_fix";
	/** Failed CI checks carried from read-only `ci_triage` into `bot_fix` if a code fix is needed. */
	pendingCiChecks?: Array<{
		name: string;
		workflow?: string;
		status: string;
		conclusion: string;
		url?: string;
	}>;
	botFixHead?: string;
	writerHead?: string;
	readyPush?: QueuedAgentStep["readyPush"];
	waitModel?: string;
	waitStartedAt?: number;
	waitConversationId?: ConversationId;
	waitSignalKey?: string;
	waitReturnPhase?: "bot_review_loop" | "human_review_loop";
	/** Pending human feedback / stuck context when parked */
	pendingFeedback?: HumanFeedbackItem[];
	pendingDraftReply?: string;
	pendingSummary?: string;
	pendingError?: string;
	pendingRetryPhase?: JumpablePhase;
	/** Phase to resume to when paused */
	resumePhase?: JumpablePhase | "awaiting_human_decision" | "wait_local_slot";
	gateKind?: PendingAttentionKind;
	/** Optional one-shot instruction note carried across a jump/revise */
	revisionNote?: string;
	/** Optional reviewers override supplied when approving `awaiting_ready_ack` */
	reviewersOverride?: string[];
	/** Consecutive transient GitHub poll errors in bot_review_loop / human_review_loop (reset to 0 on success). */
	consecutivePollErrors?: number;
};

export type PRDeliveryResult = {
	flowId: string;
	status: "merged" | "aborted";
	prNumber?: number;
	prUrl?: string;
};

/** Parse `"provider/modelId:thinking"` (or `"provider/modelId"`) into structured ref + thinking level. */
export function parseModelSpec(spec: string, fallbackThinking: ModelThinkingLevel = "high"): ModelSpec {
	const trimmed = spec.trim();
	const slashIdx = trimmed.indexOf("/");
	if (slashIdx <= 0 || slashIdx === trimmed.length - 1) {
		throw new Error(`Invalid model spec "${spec}": expected "provider/modelId[:thinking]"`);
	}
	const provider = trimmed.slice(0, slashIdx);
	const rest = trimmed.slice(slashIdx + 1);
	const colonIdx = rest.lastIndexOf(":");
	const validThinking = new Set<ModelThinkingLevel>(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
	if (colonIdx > 0) {
		const candidate = rest.slice(colonIdx + 1) as ModelThinkingLevel;
		if (validThinking.has(candidate)) {
			return { provider, modelId: rest.slice(0, colonIdx), thinkingLevel: candidate };
		}
	}
	return { provider, modelId: rest, thinkingLevel: fallbackThinking };
}

export function toModelRef(spec: ModelSpec): ModelRef {
	return { provider: spec.provider, modelId: spec.modelId };
}

export function createEmptyWatermark(): BotWatermark {
	return {
		seenReviewIds: [],
		seenCommentIds: [],
		seenIssueCommentIds: [],
	};
}

export function isValidJumpPhase(value: string): value is JumpablePhase {
	return (JUMPABLE_PHASES as readonly string[]).includes(value);
}

export type FlowTaskId = TaskId<PRDeliveryResult>;
