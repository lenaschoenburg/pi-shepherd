import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { AssistantMessage, Models } from "@earendil-works/pi-ai";
import {
	AssistantEntry,
	Harness,
	LiveDoc,
	SubmissionSettled,
	UsageDoc,
	configure,
	createRegistry,
	defineExtension,
	defineTask,
	defineTool,
	section,
	type ConversationId,
	type Extension,
	type LiveState,
	type Storage,
	type TaskId,
	type TaskRuntime,
	type Tx,
} from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import {
	createBashTool,
	createEditTool,
	createReadTool,
	createWriteTool,
} from "@earendil-works/pi-durable/tools";
import { obj, opt, str } from "@earendil-works/pi-schema";
import {
	estimateCiEta,
	estimateMergeQueueEta,
	formatEtaCountdown,
	recordCheckObservations,
} from "../ci-eta.ts";
import { scalePollDelayForRateLimit } from "../github.ts";
import type { CheckItemSnapshot, CiTimingStats } from "../types.ts";
import { hasShepherdConfig } from "../store.ts";
import { acquirePidLock, loadProjectFlowConfig, releasePidLock } from "./config.ts";
import {
	classifyPrChecks,
	composePrBody,
	countActiveSiblingsInFailedWorkflows,
	createGitHubGateway,
	detectNoIssueOptOutLine,
	extractWorkflowRunId,
	isCopilotLogin,
	type GitHubGateway,
	type PrCheckItem,
	type PrSnapshot,
} from "./github.ts";
import {
	buildBotFixPrompt,
	buildCiTriagePrompt,
	buildDescribePrPrompt,
	buildHumanFixPrompt,
	buildHumanTriagePrompt,
	buildImplementPrompt,
	buildRefreshPrDescriptionPrompt,
	buildReviewPrompt,
	buildSimplifyPrompt,
	parseBotFixVerdict,
	parseCiTriageVerdict,
	parseRefreshDescriptionVerdict,
	parseReviewVerdict,
	parseSimplifyVerdict,
	parseTriageVerdict,
	sanitizePrDescription,
} from "./prompts.ts";
import {
	ControlSignal,
	FlowLedgerDoc,
	GateDecisionSignal,
	HelpAnswerSignal,
	createEmptyWatermark,
	isValidJumpPhase,
	parseModelSpec,
	toModelRef,
	type BotWatermark,
	type ControlSignalValue,
	type FlowLedgerState,
	type FlowStepCost,
	type FlowSummaryRecord,
	type GateDecisionValue,
	type HumanFeedbackItem,
	type JumpablePhase,
	type PRDeliveryCheckpoint,
	type PRDeliveryInput,
	type PRDeliveryResult,
	type PendingAttention,
} from "./types.ts";

export interface EngineCallbacks {
	onLedgerUpdated?: (ledger: FlowLedgerState) => void;
	onReportError?: (message: string) => void;
	getCiStats?: () => CiTimingStats;
	onCiStatsUpdated?: () => void;
}

export interface PrFlowEngineOptions {
	storage: Storage;
	models: Models | (() => Models);
	gateway?: GitHubGateway;
	callbacks?: EngineCallbacks;
	/** Optional shell environment merged for sub-agent bash tools (e.g. JAVA_HOME from .pr-flow.json). */
	shellEnv?: NodeJS.ProcessEnv;
	/** Env variable names pre-exported from project config (surfaced to sub-agents so they skip wrapper scripts). */
	configuredEnvKeys?: readonly string[];
	/** Max concurrent heavy local build steps across flows in this engine (0 = unlimited). */
	maxConcurrentLocalSteps?: number;
	/** Poll interval while waiting for a local build slot (defaults to 5000ms; overridable in tests). */
	localSlotPollMs?: number;
	/** Default bash timeout in seconds injected when a sub-agent omits `timeout` (default 900s; 0 disables). */
	defaultBashTimeoutSec?: number;
	/** Optional clock override for deterministic tests. */
	now?: () => number;
}

/** Heavy write/build steps serialized by `maxConcurrentLocalSteps`. Read-only steps (`review`, `describe_*`, `ci_triage`, `human_triage`) run freely in parallel. */
const LOCAL_BUILD_STEPS = new Set<string>([
	"implement",
	"simplify",
	"bot_fix",
	"revise",
	"human_fix",
]);

function isFlowHoldingLocalSlot(f: FlowSummaryRecord): boolean {
	return (
		f.activeConversationId !== undefined &&
		LOCAL_BUILD_STEPS.has(f.phase) &&
		!f.pendingAttention &&
		!f.waitingForLocalSlot
	);
}

const INFRA_FLAKE_CONCLUSIONS = new Set<string>(["TIMED_OUT", "STARTUP_FAILURE"]);
const MAX_FLAKE_RERUNS_PER_SHA = 2;
const MAX_CONSECUTIVE_POLL_ERRORS = 12;
const MAX_POLL_BACKOFF_MS = 5 * 60_000;
const TERMINAL_FLOW_PHASES = new Set<string>(["done", "aborted", "faulted"]);

export function formatErrorMessage(err: unknown): string {
	if (err instanceof Error) return err.message;
	if (typeof err === "string") return err;
	if (err && typeof err === "object") {
		const rec = err as Record<string, unknown>;
		if (typeof rec.message === "string" && rec.message.trim()) return rec.message;
		if (typeof rec.error === "string" && rec.error.trim()) return rec.error;
		try {
			return JSON.stringify(err);
		} catch {
			// fall through
		}
	}
	return String(err);
}

const BLOCKING_WAIT_CMD_RE =
	/\bgh\s+(?:event\s+listen|run\s+watch|pr\s+checks\b[^\n;|&]*--watch)\b/i;

export function assertNoBlockingWaitCommand(command: string): void {
	if (BLOCKING_WAIT_CMD_RE.test(command)) {
		throw new Error(
			"Blocking CI/GitHub wait commands (gh event listen / gh run watch / gh pr checks --watch) are disallowed in shepherd sub-agents. Finish the step (use BOT_FIX_VERDICT: WAIT_CI if a workflow is still running) so bot_review_loop polls CI without holding the local build slot.",
		);
	}
}

export const DEFAULT_BASH_TIMEOUT_SEC = 900;

const READ_TOOL = createReadTool();
const WRITE_TOOL = createWriteTool();
const EDIT_TOOL = createEditTool();

export function createGuardedBashTool(defaultTimeoutSec = DEFAULT_BASH_TIMEOUT_SEC) {
	const base = createBashTool({
		prepare(execution) {
			assertNoBlockingWaitCommand(execution.command);
		},
	});
	const safeDefault =
		typeof defaultTimeoutSec === "number" && Number.isFinite(defaultTimeoutSec) && defaultTimeoutSec > 0
			? Math.floor(defaultTimeoutSec)
			: 0;
	if (safeDefault <= 0) return base;
	return {
		...base,
		execute(
			args: { command: string; timeout?: number },
			api: Parameters<typeof base.execute>[1],
			context: Parameters<typeof base.execute>[2],
		) {
			const effective = args.timeout === undefined ? { ...args, timeout: safeDefault } : args;
			return base.execute(effective, api, context);
		},
	};
}

function createFlowToolExtensions(defaultBashTimeoutSec = DEFAULT_BASH_TIMEOUT_SEC): {
	writerToolsExt: Extension;
	readOnlyToolsExt: Extension;
} {
	const bashTool = createGuardedBashTool(defaultBashTimeoutSec);
	return {
		writerToolsExt: defineExtension({
			name: "pr-flow-writer-tools",
			tools: [READ_TOOL, WRITE_TOOL, EDIT_TOOL, bashTool],
		}),
		readOnlyToolsExt: defineExtension({
			name: "pr-flow-readonly-tools",
			tools: [READ_TOOL, bashTool],
		}),
	};
}

/** Conversation metadata remembered in-doc via instructions tag so `ask_coordinator` knows its flowId. */
const FLOW_MARKER_RE = /\[pr-flow:([^\]:]+):([^\]]+)\]/;

function makeFlowTag(flowId: string, phase: string): string {
	return `[pr-flow:${flowId}:${phase}]`;
}

function readOptionalFile(filePath: string, maxChars = 14_000): string | undefined {
	try {
		if (!fs.existsSync(filePath)) return undefined;
		const content = fs.readFileSync(filePath, "utf8").trim();
		if (!content) return undefined;
		return content.length > maxChars ? `${content.slice(0, maxChars)}\n... [truncated]` : content;
	} catch {
		return undefined;
	}
}

function buildContextSections(projectRoot: string, configuredEnvKeys?: readonly string[]): Extension {
	const contextSection = section("project_instructions", (input) => {
		const parts: string[] = [];
		const globalAgents = readOptionalFile(path.join(os.homedir(), ".pi", "agent", "AGENTS.md"), 8_000);
		if (globalAgents) parts.push(`## Global AGENTS.md\n${globalAgents}`);

		const projectAgents = readOptionalFile(path.join(projectRoot, "AGENTS.md"), 12_000);
		if (projectAgents) parts.push(`## Project AGENTS.md (${projectRoot})\n${projectAgents}`);

		if (configuredEnvKeys && configuredEnvKeys.length > 0) {
			parts.push(
				`## Pre-configured Shell Environment\nAlready exported in \`bash\` for this project: ${configuredEnvKeys.map((k) => `\`${k}\``).join(", ")} (no need to re-export or write \`/tmp\` wrapper scripts).`,
			);
		}

		const cwd = input.agent.cwd;
		if (cwd && path.resolve(cwd) !== path.resolve(projectRoot)) {
			const wtAgents = readOptionalFile(path.join(cwd, "AGENTS.md"), 6_000);
			if (wtAgents) {
				parts.push(
					`## Worktree AGENTS.md (${cwd})\n> Note: Project AGENTS.md above overrides this Worktree AGENTS.md on any conflict; do not fetch external/remote AGENTS.md URLs via curl.\n\n${wtAgents}`,
				);
			}
		}

		const ponytail = readOptionalFile(
			path.join(os.homedir(), ".pi", "agent", "skills", "ponytail", "SKILL.md"),
			6_000,
		);
		if (ponytail) parts.push(`## Review & Simplicity Standard (ponytail)\n${ponytail}`);

		return parts.length > 0 ? parts.join("\n\n") : undefined;
	});

	return defineExtension({
		name: "pr-flow-context",
		sections: [contextSection],
	});
}

type AskCoordinatorCheckpoint = {
	flowId: string;
	phase: string;
	answer?: string;
};

function createAskCoordinatorExtension(
	notify: () => void,
	maxConcurrentLocalSteps = 0,
	localSlotPollMs = 5_000,
): Extension {
	const AskParams = obj({
		question: str({ description: "Crisp blocking question for the Coordinator." }),
		context: opt(str({ description: "Short summary of what you tried and the options." })),
	});
	const limit = Math.max(0, maxConcurrentLocalSteps);
	const pollMs = Math.max(20, localSlotPollMs);

	const askCoordinator = defineTool<
		typeof AskParams,
		Record<string, never>,
		AskCoordinatorCheckpoint
	>({
		name: "ask_coordinator",
		description:
			"Park this step durably and ask the Coordinator for guidance on a blocking design decision, ambiguity, or unresolvable issue. Execution resumes seamlessly when the Coordinator replies.",
		parameters: AskParams,
		replay: "safe",
		async execute(args, api, context) {
			const sig = await api.readSignal(HelpAnswerSignal, "answer", context);
			const savedCp = api.checkpoint;
			const answer = sig?.kind === "value" ? sig.value.answer : savedCp?.answer;

			if (answer !== undefined) {
				let flowId = savedCp?.flowId ?? "unknown";
				let phase = savedCp?.phase ?? "agent";
				let slotBlocked = false;

				// Atomically clear pendingAttention and re-acquire a local build slot before returning
				await api.commit(async (tx) => {
					const ledger = await tx.doc(FlowLedgerDoc);
					const myFlow =
						Object.values(ledger.flows).find(
							(f) => f.pendingAttention?.targetTaskId === Number(api.taskId),
						) ?? ledger.flows[flowId];

					if (myFlow) {
						flowId = myFlow.flowId;
						phase = myFlow.phase;
						delete myFlow.pendingAttention;

						if (limit > 0 && LOCAL_BUILD_STEPS.has(myFlow.phase)) {
							const holders = Object.values(ledger.flows).filter(
								(other) => other.flowId !== myFlow.flowId && isFlowHoldingLocalSlot(other),
							);
							if (holders.length >= limit) {
								slotBlocked = true;
								const holderTags = holders
									.map((h) => (h.prNumber ? `#${h.prNumber}` : h.flowId))
									.slice(0, 2)
									.join(", ");
								myFlow.waitingForLocalSlot = true;
								myFlow.statusLine = `reply received — queued for local build slot (busy: ${holderTags}) → ${myFlow.phase}`;
								myFlow.updatedAt = api.now();
								return;
							}
						}

						delete myFlow.waitingForLocalSlot;
						myFlow.statusLine = `${myFlow.phase}: resumed after coordinator reply`;
						myFlow.updatedAt = api.now();
					}
				}, context);
				notify();

				if (slotBlocked) {
					return {
						kind: "sleep",
						until: api.now() + pollMs,
						checkpoint: { flowId, phase, answer },
					};
				}

				return {
					output: [{ type: "text", text: `Coordinator reply:\n${answer}` }],
				};
			}

			// Determine flowId & phase from the conversation's instructions tag
			const agent = await api.agent(context);
			const marker = agent.instructions?.match(FLOW_MARKER_RE);
			const flowId = marker?.[1] ?? "unknown";
			const phase = marker?.[2] ?? "agent";

			await api.commit(async (tx) => {
				const ledger = await tx.doc(FlowLedgerDoc);
				const flow = ledger.flows[flowId];
				const attentionId = `help-${api.taskId}-${api.now()}`;
				const attention: PendingAttention = {
					id: attentionId,
					kind: "ask_coordinator",
					flowId,
					phase,
					summary: args.question,
					question: args.context ? `${args.question}\n\nContext:\n${args.context}` : args.question,
					targetTaskId: Number(api.taskId),
					askedAt: api.now(),
				};
				if (flow) {
					flow.pendingAttention = attention;
					delete flow.waitingForLocalSlot;
					flow.statusLine = `parked (${phase}): awaiting coordinator reply`;
					flow.updatedAt = api.now();
				}
				ledger.pendingNotifications.push({
					id: attentionId,
					flowId,
					kind: "attention",
					message: [
						`[shepherd:${flowId}] Sub-agent in phase \`${phase}\` needs Coordinator help:`,
						"",
						`Question: ${args.question}`,
						args.context ? `Context: ${args.context}` : "",
						"",
						`Reply with: shepherd({ action: "reply", flowId: "${flowId}", message: "..." })`,
					]
						.filter(Boolean)
						.join("\n"),
					createdAt: api.now(),
				});
			}, context);
			notify();

			return {
				kind: "sleep",
				signals: [HelpAnswerSignal.key("answer")],
				checkpoint: { flowId, phase },
			};
		},
	});

	return defineExtension({
		name: "pr-flow-coordinator-bridge",
		tools: [askCoordinator],
	});
}

function extractAssistantText(entry: { readonly model?: readonly unknown[] } | undefined): string {
	const msg = entry?.model?.[0] as AssistantMessage | undefined;
	if (!msg || !Array.isArray(msg.content)) return "";
	return msg.content
		.filter((b): b is { type: "text"; text: string } => b.type === "text" && typeof b.text === "string")
		.map((b) => b.text)
		.join("\n")
		.trim();
}

interface UsageTotals {
	costUsd: number;
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
}

function summarizeUsage(
	usage:
		| {
				models?: Record<
					string,
					{
						input?: number;
						output?: number;
						cacheRead?: number;
						cacheWrite?: number;
						cost?: { total?: number };
					}
				>;
		  }
		| undefined,
): UsageTotals {
	const totals: UsageTotals = {
		costUsd: 0,
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
	};
	if (!usage?.models) return totals;
	for (const u of Object.values(usage.models)) {
		if (!u) continue;
		if (typeof u.cost?.total === "number" && Number.isFinite(u.cost.total)) totals.costUsd += u.cost.total;
		if (typeof u.input === "number" && Number.isFinite(u.input)) totals.inputTokens += u.input;
		if (typeof u.output === "number" && Number.isFinite(u.output)) totals.outputTokens += u.output;
		if (typeof u.cacheRead === "number" && Number.isFinite(u.cacheRead)) totals.cacheReadTokens += u.cacheRead;
		if (typeof u.cacheWrite === "number" && Number.isFinite(u.cacheWrite)) totals.cacheWriteTokens += u.cacheWrite;
	}
	totals.costUsd = Number(totals.costUsd.toFixed(6));
	return totals;
}

function sumUsageCost(usage: { models?: Record<string, { cost?: { total?: number } }> } | undefined): number {
	return summarizeUsage(usage).costUsd;
}

export function formatStepCostBreakdown(stepCosts: readonly FlowStepCost[] | undefined): string {
	if (!stepCosts || stepCosts.length === 0) return "";
	const byStep = new Map<string, number>();
	for (const s of stepCosts) {
		byStep.set(s.step, (byStep.get(s.step) ?? 0) + s.costUsd);
	}
	return [...byStep.entries()]
		.map(([step, usd]) => `${step} $${usd.toFixed(2)}`)
		.join(" · ");
}

function widgetFlowTier(f: FlowSummaryRecord): number | null {
	if (TERMINAL_FLOW_PHASES.has(f.phase)) return null;
	// Tier 0: actively running a sub-agent step right now
	if (f.activeConversationId !== undefined && !f.waitingForLocalSlot) return 0;
	// Tier 1: parked waiting for Coordinator/human decision or Ready gate
	if (f.pendingAttention || f.phase === "awaiting_ready_ack" || f.phase === "awaiting_human_decision") return 1;
	// Hide quiet PRs sitting passively in human review (already visible in the right-hand sidebar)
	if (f.phase === "human_review_loop") return null;
	// Tier 2: queued for local build slot or actively transitioning PR state
	if (f.phase === "wait_local_slot" || f.waitingForLocalSlot || f.phase === "open_draft" || f.phase === "ready_for_human") {
		return 2;
	}
	// Tier 3: Draft CI/bot polling or paused
	return 3;
}

/**
 * Select up to `maxVisible` flows for the above-editor status widget, prioritizing
 * actively working and needs-attention agents while omitting quiet `human_review_loop` PRs.
 */
export function selectWidgetFlows(
	flows: readonly FlowSummaryRecord[],
	maxVisible = 4,
): { visible: FlowSummaryRecord[]; overflowCount: number } {
	const ranked: Array<{ flow: FlowSummaryRecord; tier: number }> = [];
	for (const f of flows) {
		const tier = widgetFlowTier(f);
		if (tier !== null) ranked.push({ flow: f, tier });
	}
	ranked.sort((a, b) => a.tier - b.tier || b.flow.updatedAt - a.flow.updatedAt);
	const visible = ranked.slice(0, maxVisible).map((r) => r.flow);
	return { visible, overflowCount: Math.max(0, ranked.length - visible.length) };
}

function stripUndefined<T>(value: T): T {
	return JSON.parse(JSON.stringify(value)) as T;
}

function upsertFlowInLedger(
	ledger: FlowLedgerState,
	input: PRDeliveryInput,
	taskId: TaskId<PRDeliveryResult>,
	now: number,
	patch: Partial<FlowSummaryRecord>,
): FlowSummaryRecord {
	const existing = ledger.flows[input.flowId];
	const base: FlowSummaryRecord = existing ?? {
		flowId: input.flowId,
		taskId: Number(taskId),
		title: input.title,
		repo: input.repo,
		worktree: input.worktree,
		branch: input.branch,
		baseBranch: input.baseBranch,
		...(input.issueNumber !== undefined ? { issueNumber: input.issueNumber } : {}),
		...(input.prNumber !== undefined ? { prNumber: input.prNumber } : {}),
		...(input.prUrl !== undefined ? { prUrl: input.prUrl } : {}),
		phase: input.startPhase,
		statusLine: input.startPhase,
		reviewRound: 0,
		botFixRound: 0,
		createdAt: now,
		updatedAt: now,
		totalCostUsd: 0,
	};
	const clearSlotWait =
		"activeConversationId" in patch && patch.activeConversationId === undefined
			? { waitingForLocalSlot: undefined }
			: {};
	const merged = stripUndefined({ ...base, ...clearSlotWait, ...patch, updatedAt: now });
	ledger.flows[input.flowId] = merged;
	return merged;
}

function collectNewBotFeedback(snapshot: PrSnapshot, watermark: BotWatermark): HumanFeedbackItem[] {
	const seenComments = new Set(watermark.seenCommentIds);
	const seenIssue = new Set(watermark.seenIssueCommentIds);
	const items: HumanFeedbackItem[] = [];

	for (const thread of snapshot.threads) {
		if (thread.isResolved || thread.isOutdated) continue;
		const last = thread.comments.at(-1);
		if (!last || last.actorKind !== "bot") continue;
		if (seenComments.has(last.id)) continue;
		items.push({
			id: last.id,
			kind: "review_thread",
			author: last.author,
			body: last.body,
			path: thread.path,
			line: thread.line,
			commentId: last.databaseId,
			threadId: thread.id,
		});
	}

	for (const c of snapshot.issueComments) {
		if (c.actorKind !== "bot" || seenIssue.has(c.id)) continue;
		// Skip purely empty or badge-only noise without actionable text
		if (c.body.trim().length < 12) continue;
		items.push({
			id: c.id,
			kind: "issue_comment",
			author: c.author,
			body: c.body,
			commentId: c.databaseId,
		});
	}

	return items;
}

function collectNewHumanAndSelfFeedback(
	snapshot: PrSnapshot,
	watermark: BotWatermark,
): { human: HumanFeedbackItem[]; self: HumanFeedbackItem[]; bot: HumanFeedbackItem[] } {
	const seenComments = new Set(watermark.seenCommentIds);
	const seenIssue = new Set(watermark.seenIssueCommentIds);
	const seenReviews = new Set(watermark.seenReviewIds);

	const human: HumanFeedbackItem[] = [];
	const self: HumanFeedbackItem[] = [];
	const bot: HumanFeedbackItem[] = [];

	for (const thread of snapshot.threads) {
		if (thread.isResolved || thread.isOutdated) continue;
		const last = thread.comments.at(-1);
		if (!last || seenComments.has(last.id)) continue;
		const item: HumanFeedbackItem = {
			id: last.id,
			kind: "review_thread",
			author: last.author,
			body: last.body,
			path: thread.path,
			line: thread.line,
			commentId: last.databaseId,
			threadId: thread.id,
		};
		if (last.actorKind === "human") {
			human.push(item);
		} else if (last.actorKind === "self") {
			// Skip self replies inside unresolved bot-authored threads (e.g. REST reply before resolve)
			// so Pi's own bot replies never self-echo as author instructions.
			if (thread.comments[0]?.actorKind === "bot") bot.push(item);
			else self.push(item);
		} else {
			bot.push(item);
		}
	}

	for (const review of snapshot.reviews) {
		if (seenReviews.has(review.id)) continue;
		if (!review.body.trim()) continue;
		const item: HumanFeedbackItem = {
			id: review.id,
			kind: "review_body",
			author: review.author,
			body: review.body,
			reviewId: review.id,
			reviewState: review.state,
		};
		if (review.actorKind === "human") human.push(item);
		else if (review.actorKind === "self") self.push(item);
		else bot.push(item);
	}

	for (const c of snapshot.issueComments) {
		if (seenIssue.has(c.id) || !c.body.trim()) continue;
		const item: HumanFeedbackItem = {
			id: c.id,
			kind: "issue_comment",
			author: c.author,
			body: c.body,
			commentId: c.databaseId,
		};
		if (c.actorKind === "human") human.push(item);
		else if (c.actorKind === "self") self.push(item);
		else bot.push(item);
	}

	return { human, self, bot };
}

function markItemsSeen(watermark: BotWatermark, items: readonly HumanFeedbackItem[]): BotWatermark {
	const next: BotWatermark = {
		...watermark,
		seenReviewIds: [...watermark.seenReviewIds],
		seenCommentIds: [...watermark.seenCommentIds],
		seenIssueCommentIds: [...watermark.seenIssueCommentIds],
	};
	for (const item of items) {
		if (item.kind === "review_thread" && !next.seenCommentIds.includes(item.id)) {
			next.seenCommentIds.push(item.id);
		} else if (item.kind === "issue_comment" && !next.seenIssueCommentIds.includes(item.id)) {
			next.seenIssueCommentIds.push(item.id);
		} else if (item.kind === "review_body" && !next.seenReviewIds.includes(item.id)) {
			next.seenReviewIds.push(item.id);
		}
	}
	return next;
}

function markAllSnapshotNoiseSeen(snapshot: PrSnapshot, watermark: BotWatermark): BotWatermark {
	const next: BotWatermark = {
		...watermark,
		lastSha: snapshot.headRefOid,
		seenReviewIds: [...watermark.seenReviewIds],
		seenCommentIds: [...watermark.seenCommentIds],
		seenIssueCommentIds: [...watermark.seenIssueCommentIds],
	};
	for (const r of snapshot.reviews) {
		if (isCopilotLogin(r.author)) {
			if (r.commitOid === snapshot.headRefOid) {
				next.copilotReviewedForSha = snapshot.headRefOid;
			}
			if (
				next.copilotRequestedForSha &&
				(r.commitOid === next.copilotRequestedForSha || r.commitOid === snapshot.headRefOid)
			) {
				next.copilotCompleted = true;
			}
		}
		if (r.actorKind === "bot" && !next.seenReviewIds.includes(r.id)) {
			next.seenReviewIds.push(r.id);
		}
	}
	return next;
}

/**
 * Build the `PRDeliveryTask` durable state machine.
 *
 * State transitions:
 *   implement -> simplify <-> review (max N rounds) -> open_draft
 *     -> bot_review_loop <-> bot_fix -> awaiting_ready_ack (YOUR GATE)
 *     -> ready_for_human -> human_review_loop <-> (triage | human_fix | awaiting_human_decision)
 *     -> done
 *
 * Any LLM step runs in a fresh owned conversation and parks via `SubmissionSettled`;
 * any phase can be interrupted cleanly via `ControlSignal` (`pause` | `resume` | `jump`).
 */
export function createPRDeliveryTask(params: {
	gateway: GitHubGateway;
	writerToolsExt: Extension;
	readOnlyToolsExt: Extension;
	contextExt: Extension;
	coordExt: Extension;
	notify: () => void;
	getCiStats?: () => CiTimingStats;
	onCiStatsUpdated?: () => void;
	maxConcurrentLocalSteps?: number;
	localSlotPollMs?: number;
}) {
	const { gateway, writerToolsExt, readOnlyToolsExt, contextExt, coordExt, notify, getCiStats, onCiStatsUpdated } = params;
	const maxConcurrentLocalSteps = Math.max(0, params.maxConcurrentLocalSteps ?? 0);
	const localSlotPollMs = Math.max(20, params.localSlotPollMs ?? 5_000);

	/**
	 * Dynamically reload `ignoreChecks` from `.pr-flow.json` / `.shepherd.json` on each poll so
	 * temporarily ignoring (or un-ignoring) a broken upstream check takes effect immediately on
	 * already-running flows without restarting them. Falls back to `input.ignoreChecks` if no
	 * project config file exists on disk.
	 */
	function resolveLiveIgnoreChecks(input: PRDeliveryInput) {
		try {
			if (hasShepherdConfig(input.projectRoot)) {
				return loadProjectFlowConfig(input.projectRoot).ignoreChecks;
			}
		} catch {
			// Fall back to snapshot rules on transient read error
		}
		return input.ignoreChecks;
	}

	function toCheckSnapshots(items: readonly PrCheckItem[]): CheckItemSnapshot[] {
		return items.map((c) => ({
			kind: "check_run",
			name: c.name,
			workflowName: c.workflow,
			status: c.status || "COMPLETED",
			conclusion: c.conclusion || null,
			detailsUrl: c.url,
			startedAt: c.startedAt,
			completedAt: c.completedAt,
			runCreatedAt: c.runCreatedAt,
		}));
	}

	function computeSnapshotEtas(
		snapshot: PrSnapshot,
		repo: string,
		ignoreChecks: readonly { workflow?: string; name?: string; whenStacked?: boolean }[],
		now: number,
	): { ciEtaTag: string; mqTag: string } {
		if (!getCiStats) return { ciEtaTag: "", mqTag: "" };
		const stats = getCiStats();
		const checkSnaps = toCheckSnapshots(snapshot.checks);
		recordCheckObservations(stats, snapshot.headRefOid, checkSnaps, now, { scope: "pr" });
		if (snapshot.mergeQueueEntry) {
			if (snapshot.mergeQueueEntry.checks.length > 0) {
				recordCheckObservations(
					stats,
					snapshot.mergeQueueEntry.headCommitOid ?? `mq-${repo}-${snapshot.number}`,
					snapshot.mergeQueueEntry.checks,
					now,
					{ scope: "mq" },
				);
			}
			for (const peer of snapshot.mergeQueueEntry.peers ?? []) {
				if (peer.checks.length > 0 && peer.headCommitOid && peer.headCommitOid !== snapshot.mergeQueueEntry.headCommitOid) {
					recordCheckObservations(stats, peer.headCommitOid, peer.checks, now, { scope: "mq" });
				}
			}
		}
		onCiStatsUpdated?.();
		const ciEta = estimateCiEta(stats, snapshot.headRefOid, checkSnaps, {
			now,
			baseRefName: snapshot.baseRefName,
			ignoreChecks,
		});
		const ciEtaTag = ciEta
			? ` · ${formatEtaCountdown(ciEta.etaAt, now)}${ciEta.waitingForRunner ? " queued" : ""}`
			: "";
		const mqEta = snapshot.inMergeQueue
			? estimateMergeQueueEta(stats, repo, snapshot.baseRefName, snapshot.mergeQueueEntry, {
					now,
					ignoreChecks,
				})
			: undefined;
		const mqPos =
			snapshot.mergeQueueEntry?.position && snapshot.mergeQueueEntry.position > 1
				? ` #${snapshot.mergeQueueEntry.position}`
				: "";
		const mqAheadWarn =
			mqEta?.aheadFailingPosition !== undefined ? ` (⚠ #${mqEta.aheadFailingPosition} failing)` : "";
		const mqTag = snapshot.inMergeQueue
			? `${mqPos}${mqEta ? ` · ${formatEtaCountdown(mqEta.etaAt, now)}` : ""}${mqAheadWarn}`
			: "";
		return { ciEtaTag, mqTag };
	}

	async function startAgentStep(
		taskId: TaskId<PRDeliveryResult>,
		input: PRDeliveryInput,
		cp: PRDeliveryCheckpoint,
		runtime: TaskRuntime<PRDeliveryInput, PRDeliveryCheckpoint, PRDeliveryResult, object>,
		context: Context,
		opts: {
			step: NonNullable<PRDeliveryCheckpoint["waitStep"]>;
			modelSpec: string;
			readOnly: boolean;
			prompt: string;
			statusLine: string;
			returnPhase?: "bot_review_loop" | "human_review_loop";
		},
	): Promise<void> {
		const seq = cp.seq + 1;
		const signalKey = `sub-${seq}`;
		const controlKey = `ctl-${seq}`;
		const requestId = `pr-flow-${input.flowId}-step-${seq}`;
		const parsed = parseModelSpec(opts.modelSpec);
		const toolsExt = opts.readOnly ? readOnlyToolsExt : writerToolsExt;
		const extensions: Extension[] = [toolsExt, contextExt, coordExt];

		const needsLocalSlot = maxConcurrentLocalSteps > 0 && LOCAL_BUILD_STEPS.has(opts.step);

		// Memoize child conversation ID so crash-replay reuses the exact conversation & requestId
		let convId = await runtime.memo<number>(`conv.${seq}`, context);
		if (convId === undefined) {
			let createdId: number | undefined;
			let slotBlocked = false;
			await runtime.commit(async (tx) => {
				const ledger = await tx.doc(FlowLedgerDoc);
				if (needsLocalSlot) {
					const holders = Object.values(ledger.flows).filter(
						(f) => f.flowId !== input.flowId && isFlowHoldingLocalSlot(f),
					);
					if (holders.length >= maxConcurrentLocalSteps) {
						slotBlocked = true;
						const holderTags = holders
							.map((h) => (h.prNumber ? `#${h.prNumber}` : h.flowId))
							.slice(0, 2)
							.join(", ");
						const waitCp = stripUndefined<PRDeliveryCheckpoint>({
							...cp,
							phase: "wait_local_slot",
							seq,
							queuedStep: opts,
							waitStep: undefined,
							waitConversationId: undefined,
							waitSignalKey: undefined,
						});
						upsertFlowInLedger(ledger, input, taskId, runtime.now(), {
							phase: "wait_local_slot",
							statusLine: `queued for local build slot (busy: ${holderTags}) → ${opts.step}`,
							reviewRound: waitCp.reviewRound,
							botFixRound: waitCp.botFixRound,
							prNumber: waitCp.prNumber,
							prUrl: waitCp.prUrl,
							activeConversationId: undefined,
							controlKey,
							gateKey: undefined,
							pendingAttention: undefined,
						});
						return {
							status: "sleeping",
							until: runtime.now() + localSlotPollMs,
							signals: [ControlSignal.key(controlKey)],
							checkpoint: waitCp,
						};
					}
				}

				const created = await tx.createConversation({
					ownership: { kind: "task", taskId },
				});
				await configure(tx, created.id, {
					model: toModelRef(parsed),
					thinkingLevel: parsed.thinkingLevel,
					cwd: input.worktree,
					maxTurns: Math.max(input.maxTurnsPerStep, 160),
					extensions,
					instructions: makeFlowTag(input.flowId, opts.step),
				});
				createdId = Number(created.id);
				// Atomically reserve the local build slot in the same SQLite transaction to eliminate TOCTOU races
				if (needsLocalSlot) {
					upsertFlowInLedger(ledger, input, taskId, runtime.now(), {
						phase: opts.step,
						statusLine: opts.statusLine,
						reviewRound: cp.reviewRound,
						botFixRound: cp.botFixRound,
						prNumber: cp.prNumber,
						prUrl: cp.prUrl,
						activeConversationId: createdId,
						lastConversationId: createdId,
						stepStartedAt: runtime.now(),
						controlKey,
						gateKey: undefined,
						pendingAttention: undefined,
					});
				}
				return undefined;
			}, context);
			if (slotBlocked) {
				notify();
				return;
			}
			convId = await runtime.memo(`conv.${seq}`, createdId!, context);
		}

		const conv = await runtime.conversation(convId as ConversationId, context);
		if (!conv) {
			throw new Error(`Owned conversation ${convId} vanished for flow ${input.flowId}`);
		}

		const botFixHead = opts.step === "bot_fix"
			? await gateway.getHeadSha(input.worktree).catch(() => undefined)
			: undefined;
		await conv.submit(
			{
				type: "input",
				content: opts.prompt,
				requestId,
				notify: { taskId, key: signalKey },
			},
			context,
		);

		const startedAt = runtime.now();
		const nextCp = stripUndefined<PRDeliveryCheckpoint>({
			...cp,
			phase: "wait_agent",
			seq,
			waitStep: opts.step,
			botFixHead,
			waitModel: opts.modelSpec,
			waitStartedAt: startedAt,
			waitConversationId: convId as ConversationId,
			waitSignalKey: signalKey,
			...(opts.returnPhase ? { waitReturnPhase: opts.returnPhase } : {}),
		});

		await runtime.commit(async (tx) => {
			const ledger = await tx.doc(FlowLedgerDoc);
			upsertFlowInLedger(ledger, input, taskId, runtime.now(), {
				phase: opts.step,
				statusLine: opts.statusLine,
				reviewRound: nextCp.reviewRound,
				botFixRound: nextCp.botFixRound,
				prNumber: nextCp.prNumber,
				prUrl: nextCp.prUrl,
				activeConversationId: convId,
				lastConversationId: convId,
				stepStartedAt: runtime.now(),
				controlKey,
				gateKey: undefined,
				pendingAttention: undefined,
			});
			return {
				status: "sleeping",
				signals: [SubmissionSettled.key(signalKey), ControlSignal.key(controlKey)],
				checkpoint: nextCp,
			};
		}, context);
		notify();
	}

	async function handleControlIfPresent(
		taskId: TaskId<PRDeliveryResult>,
		input: PRDeliveryInput,
		cp: PRDeliveryCheckpoint,
		controlKey: string,
		resumeFallback: JumpablePhase,
		runtime: TaskRuntime<PRDeliveryInput, PRDeliveryCheckpoint, PRDeliveryResult, object>,
		context: Context,
		activeConvId?: ConversationId,
	): Promise<boolean> {
		const sig = await runtime.readSignal(ControlSignal, controlKey, context);
		if (sig?.kind !== "value") return false;
		const cmd: ControlSignalValue = sig.value;

		if (activeConvId !== undefined) {
			const conv = await runtime.conversation(activeConvId, context);
			if (conv) await conv.abort(context);
		}

		const nextSeq = cp.seq + 1;
		const nextCtlKey = `ctl-${nextSeq}`;

		if (cmd.command === "pause") {
			const pausedCp = stripUndefined<PRDeliveryCheckpoint>({
				...cp,
				phase: "paused",
				seq: nextSeq,
				resumePhase: resumeFallback,
				waitStep: undefined,
				waitConversationId: undefined,
				waitSignalKey: undefined,
			});
			await runtime.commit(async (tx) => {
				const ledger = await tx.doc(FlowLedgerDoc);
				upsertFlowInLedger(ledger, input, taskId, runtime.now(), {
					phase: "paused",
					statusLine: `paused (resume -> ${resumeFallback})`,
					activeConversationId: undefined,
					controlKey: nextCtlKey,
					gateKey: undefined,
					pendingAttention: undefined,
				});
				return {
					status: "sleeping",
					signals: [ControlSignal.key(nextCtlKey)],
					checkpoint: pausedCp,
				};
			}, context);
			notify();
			return true;
		}

		if (cmd.command === "jump" && cmd.phase && isValidJumpPhase(cmd.phase)) {
			const target = cmd.phase;
			const resetReviewLoop = target === "implement" || target === "simplify";
			const resetBotFixLoop =
				target === "implement" ||
				target === "simplify" ||
				target === "open_draft" ||
				target === "bot_review_loop";
			const jumpedCp = stripUndefined<PRDeliveryCheckpoint>({
				...cp,
				phase: target,
				seq: nextSeq,
				...(resetReviewLoop ? { reviewRound: 0, lastReviewFeedback: cmd.note } : {}),
				...(resetBotFixLoop ? { botFixRound: 0, botReviewRound: undefined } : {}),
				humanAutoFixRounds: undefined,
				...(target === "open_draft" ? { prDescription: undefined } : {}),
				...(cmd.prNumber !== undefined ? { prNumber: cmd.prNumber } : {}),
				...(cmd.prUrl !== undefined ? { prUrl: cmd.prUrl } : {}),
				...(cmd.note !== undefined ? { revisionNote: cmd.note } : {}),
				queuedStep: undefined,
				waitStep: undefined,
				waitConversationId: undefined,
				waitSignalKey: undefined,
			});
			await runtime.commit(async (tx) => {
				const ledger = await tx.doc(FlowLedgerDoc);
				upsertFlowInLedger(ledger, input, taskId, runtime.now(), {
					phase: target,
					statusLine: `jumped to ${target}`,
					...(resetReviewLoop ? { reviewRound: 0 } : {}),
					...(resetBotFixLoop ? { botFixRound: 0 } : {}),
					prNumber: jumpedCp.prNumber,
					prUrl: jumpedCp.prUrl,
					activeConversationId: undefined,
					controlKey: undefined,
					gateKey: undefined,
					pendingAttention: undefined,
				});
				return { status: "running", checkpoint: jumpedCp };
			}, context);
			notify();
			return true;
		}

		return false;
	}

	async function parkForAttention(
		taskId: TaskId<PRDeliveryResult>,
		input: PRDeliveryInput,
		cp: PRDeliveryCheckpoint,
		runtime: TaskRuntime<PRDeliveryInput, PRDeliveryCheckpoint, PRDeliveryResult, object>,
		context: Context,
		opts: {
			targetPhase: "awaiting_ready_ack" | "awaiting_human_decision";
			kind: PendingAttention["kind"];
			statusLine: string;
			summary: string;
			draftReply?: string;
			notificationText: string;
			retryPhase?: JumpablePhase;
			pendingFeedback?: HumanFeedbackItem[];
			error?: string;
		},
	): Promise<void> {
		const seq = cp.seq + 1;
		const gateKey = `gate-${seq}`;
		const controlKey = `ctl-${seq}`;
		const attentionId = `${opts.kind}-${input.flowId}-${seq}`;

		const nextCp = stripUndefined<PRDeliveryCheckpoint>({
			...cp,
			phase: opts.targetPhase,
			seq,
			pendingSummary: opts.summary,
			pendingDraftReply: opts.draftReply,
			pendingFeedback: opts.pendingFeedback,
			pendingError: opts.error,
			pendingRetryPhase: opts.retryPhase,
			waitStep: undefined,
			waitConversationId: undefined,
			waitSignalKey: undefined,
		});

		await runtime.commit(async (tx) => {
			const ledger = await tx.doc(FlowLedgerDoc);
			const primary = opts.pendingFeedback?.[0];
			upsertFlowInLedger(ledger, input, taskId, runtime.now(), {
				phase: opts.targetPhase,
				statusLine: opts.statusLine,
				prNumber: nextCp.prNumber,
				prUrl: nextCp.prUrl,
				lastSummary: nextCp.lastSummary,
				lastDiffStat: nextCp.lastDiffStat,
				activeConversationId: undefined,
				controlKey,
				gateKey,
				pendingAttention: {
					id: attentionId,
					kind: opts.kind,
					flowId: input.flowId,
					phase: opts.targetPhase,
					summary: opts.summary,
					draftReply: opts.draftReply,
					commentId: primary?.commentId,
					threadId: primary?.threadId,
					isIssueComment: primary?.kind === "issue_comment",
					askedAt: runtime.now(),
				},
			});
			ledger.pendingNotifications.push({
				id: attentionId,
				flowId: input.flowId,
				kind: opts.kind === "ready_for_human_gate" ? "milestone" : "attention",
				message: opts.notificationText,
				createdAt: runtime.now(),
			});
			return {
				status: "sleeping",
				signals: [GateDecisionSignal.key(gateKey), ControlSignal.key(controlKey)],
				checkpoint: nextCp,
			};
		}, context);
		notify();
	}

	async function pollPrSnapshotOrBackoff(
		taskId: TaskId<PRDeliveryResult>,
		input: PRDeliveryInput,
		cp: PRDeliveryCheckpoint,
		loopPhase: "bot_review_loop" | "human_review_loop",
		runtime: TaskRuntime<PRDeliveryInput, PRDeliveryCheckpoint, PRDeliveryResult, object>,
		context: Context,
	): Promise<{ ok: true; snapshot: PrSnapshot; cp: PRDeliveryCheckpoint } | { ok: false }> {
		try {
			const knownGreenSha =
				loopPhase === "human_review_loop" && cp.watermark.lastSha && cp.watermark.seenFailedSha !== cp.watermark.lastSha
					? cp.watermark.lastSha
					: undefined;
			const snapshot = await gateway.pollPrSnapshot(
				input.repo,
				cp.prNumber!,
				knownGreenSha ? { knownGreenSha } : undefined,
			);
			const cleanCp =
				cp.consecutivePollErrors !== undefined
					? stripUndefined<PRDeliveryCheckpoint>({ ...cp, consecutivePollErrors: undefined })
					: cp;
			return { ok: true, snapshot, cp: cleanCp };
		} catch (err) {
			const msg = formatErrorMessage(err);
			const shortMsg = msg.replace(/\s+/g, " ").trim().slice(0, 140);
			const nextErrs = (cp.consecutivePollErrors ?? 0) + 1;

			if (nextErrs >= MAX_CONSECUTIVE_POLL_ERRORS) {
				await parkForAttention(
					taskId,
					input,
					{ ...cp, consecutivePollErrors: nextErrs },
					runtime,
					context,
					{
						targetPhase: "awaiting_human_decision",
						kind: "stuck_or_failed",
						statusLine: `GitHub poll failed ${nextErrs}x in a row — needs attention`,
						summary: `Failed to poll PR #${cp.prNumber} (${input.repo}) ${nextErrs} consecutive times. Last error: ${shortMsg}`,
						error: msg,
						retryPhase: loopPhase,
						notificationText: [
							`[shepherd:${input.flowId}] Failed to poll PR #${cp.prNumber} (${input.repo}) ${nextErrs} times in a row:`,
							shortMsg,
							`Reply with \`shepherd({ action: "reply", flowId: "${input.flowId}", decision: "retry" })\` once connectivity/GitHub recovers.`,
						].join("\n"),
					},
				);
				return { ok: false };
			}

			const nextSeq = cp.seq + 1;
			const nextCtl = `ctl-${nextSeq}`;
			const backoffMs = Math.min(
				MAX_POLL_BACKOFF_MS,
				Math.max(20, input.pollActiveMs) * Math.pow(2, Math.min(nextErrs - 1, 3)),
			);
			const secs = Math.max(1, Math.round(backoffMs / 1000));
			const nextCp = stripUndefined<PRDeliveryCheckpoint>({
				...cp,
				seq: nextSeq,
				consecutivePollErrors: nextErrs,
			});

			await runtime.commit(async (tx) => {
				const ledger = await tx.doc(FlowLedgerDoc);
				upsertFlowInLedger(ledger, input, taskId, runtime.now(), {
					phase: loopPhase,
					prNumber: cp.prNumber,
					prUrl: cp.prUrl,
					statusLine: `transient GitHub poll error (#${nextErrs}, retry in ${secs}s): ${shortMsg}`,
					controlKey: nextCtl,
				});
				return {
					status: "sleeping",
					until: runtime.now() + backoffMs,
					signals: [ControlSignal.key(nextCtl)],
					checkpoint: nextCp,
				};
			}, context);
			notify();
			return { ok: false };
		}
	}

	type PhaseFn = (
		task: { readonly id: TaskId<PRDeliveryResult>; readonly input: PRDeliveryInput; readonly state: { readonly checkpoint: PRDeliveryCheckpoint } },
		runtime: TaskRuntime<PRDeliveryInput, PRDeliveryCheckpoint, PRDeliveryResult, object>,
		context: Context,
	) => Promise<void>;

	/**
	 * Safety-net phase wrapper: no unexpected runtime/network/gh error may escape a phase
	 * and permanently brick the durable task into `terminal / faulted` with a silent zombie ledger.
	 * Instead, park cleanly in `awaiting_human_decision` with an attention wake and `decision: "retry"`.
	 */
	function guardPhase(phaseName: string, fallbackRetryPhase: JumpablePhase, fn: PhaseFn): PhaseFn {
		return async (task, runtime, context) => {
			try {
				await fn(task, runtime, context);
			} catch (err) {
				const msg = formatErrorMessage(err);
				const shortMsg = msg.replace(/\s+/g, " ").trim().slice(0, 160);
				const cp = task.state.checkpoint;
				const retryPhase: JumpablePhase =
					phaseName === "wait_agent" && cp.waitReturnPhase
						? cp.waitReturnPhase
						: phaseName === "awaiting_human_decision" && cp.pendingRetryPhase
							? cp.pendingRetryPhase
							: fallbackRetryPhase;
				await parkForAttention(task.id, task.input, cp, runtime, context, {
					targetPhase: "awaiting_human_decision",
					kind: "stuck_or_failed",
					statusLine: `error in ${phaseName}: ${shortMsg}`,
					summary: `Unexpected error in phase \`${phaseName}\`: ${shortMsg}`,
					error: msg,
					retryPhase,
					notificationText: [
						`[shepherd:${task.input.flowId}] Unexpected error in phase \`${phaseName}\`: ${shortMsg}`,
						`The flow is safely parked (not faulted). Reply with \`shepherd({ action: "reply", flowId: "${task.input.flowId}", decision: "retry" })\` or jump phases via \`shepherd({ action: "control", flowId: "${task.input.flowId}", ... })\`.`,
					].join("\n"),
				});
			}
		};
	}

	const rawPhases: Record<PRDeliveryCheckpoint["phase"], PhaseFn> = {
		implement: async (task, runtime, context) => {
				const cp = task.state.checkpoint;
				await startAgentStep(task.id, task.input, cp, runtime, context, {
					step: "implement",
					modelSpec: task.input.models.implement,
					readOnly: false,
					prompt: buildImplementPrompt(task.input, cp.revisionNote),
					statusLine: "implementing task",
				});
			},

			wait_local_slot: async (task, runtime, context) => {
				const cp = task.state.checkpoint;
				const ctlKey = `ctl-${cp.seq}`;
				const queued = cp.queuedStep;
				const fallbackPhase: JumpablePhase = queued
					? queued.step === "bot_fix" ||
						queued.step === "revise" ||
						queued.step === "describe_ready" ||
						queued.step === "ci_triage"
						? (queued.returnPhase ?? "bot_review_loop")
						: queued.step === "human_triage" || queued.step === "human_fix"
							? "human_review_loop"
							: queued.step === "describe_draft"
								? "open_draft"
								: queued.step
					: "implement";

				if (
					await handleControlIfPresent(task.id, task.input, cp, ctlKey, fallbackPhase, runtime, context)
				) {
					return;
				}
				if (!queued) {
					await runtime.commit(
						() => ({ status: "running", checkpoint: { ...cp, phase: fallbackPhase } }),
						context,
					);
					return;
				}
				const cleanCp = stripUndefined<PRDeliveryCheckpoint>({ ...cp, queuedStep: undefined });
				await startAgentStep(task.id, task.input, cleanCp, runtime, context, queued);
			},

			simplify: async (task, runtime, context) => {
				const cp = task.state.checkpoint;
				const nextRound = cp.reviewRound + 1;
				const updatedCp: PRDeliveryCheckpoint = { ...cp, reviewRound: nextRound };
				await startAgentStep(task.id, task.input, updatedCp, runtime, context, {
					step: "simplify",
					modelSpec: task.input.models.simplify,
					readOnly: false,
					prompt: buildSimplifyPrompt(task.input, nextRound, cp.lastReviewFeedback),
					statusLine: `simplifying (round ${nextRound}/${task.input.maxReviewRounds})`,
				});
			},

			review: async (task, runtime, context) => {
				const cp = task.state.checkpoint;
				const round = Math.max(1, cp.reviewRound);
				await startAgentStep(task.id, task.input, cp, runtime, context, {
					step: "review",
					modelSpec: task.input.models.review,
					readOnly: true,
					prompt: buildReviewPrompt(task.input, round, cp.lastSummary),
					statusLine: `reviewing diff (round ${round}/${task.input.maxReviewRounds})`,
				});
			},

			describe_draft: async (task, runtime, context) => {
				const cp = task.state.checkpoint;
				const [diffStat, commitLog] = await Promise.all([
					gateway.getDiffStat(task.input.worktree, task.input.baseBranch),
					gateway.getCommitLog(task.input.worktree, task.input.baseBranch),
				]);
				await startAgentStep(
					task.id,
					task.input,
					{ ...cp, lastDiffStat: diffStat },
					runtime,
					context,
					{
						step: "describe_draft",
						modelSpec: task.input.models.describe || "github-copilot/gemini-4-neon:high",
						readOnly: true,
						prompt: buildDescribePrPrompt({ input: task.input, commitLog, diffStat }),
						statusLine: "writing PR description",
					},
				);
			},

			wait_agent: async (task, runtime, context) => {
				const cp = task.state.checkpoint;
				const step = cp.waitStep ?? "implement";
				const ctlKey = `ctl-${cp.seq}`;
				const fallbackPhase: JumpablePhase =
					step === "bot_fix" || step === "revise" || step === "describe_ready" || step === "ci_triage"
						? (cp.waitReturnPhase ?? "bot_review_loop")
						: step === "human_triage" || step === "human_fix"
							? "human_review_loop"
							: step === "describe_draft"
								? "open_draft"
								: step;

				if (
					await handleControlIfPresent(
						task.id,
						task.input,
						cp,
						ctlKey,
						fallbackPhase,
						runtime,
						context,
						cp.waitConversationId,
					)
				) {
					return;
				}

				const settledSig = cp.waitSignalKey
					? await runtime.readSignal(SubmissionSettled, cp.waitSignalKey, context)
					: undefined;

				if (settledSig?.kind !== "value") {
					// Defensive re-sleep if woken unexpectedly
					await runtime.commit(
						() => ({
							status: "sleeping",
							signals: [
								...(cp.waitSignalKey ? [SubmissionSettled.key(cp.waitSignalKey)] : []),
								ControlSignal.key(ctlKey),
							],
							checkpoint: cp,
						}),
						context,
					);
					return;
				}

				// Accumulate step cost & token totals from child conversation usage doc
				let usageTotals: UsageTotals = {
					costUsd: 0,
					inputTokens: 0,
					outputTokens: 0,
					cacheReadTokens: 0,
					cacheWriteTokens: 0,
				};
				if (cp.waitConversationId !== undefined) {
					const usage = await runtime.snapshot(UsageDoc, cp.waitConversationId, context);
					usageTotals = summarizeUsage(usage);
				}

				const settled = settledSig.value;
				if (settled.status !== "done" || settled.type !== "input") {
					const reason =
						settled.status === "unanswered"
							? `${settled.reason}${settled.detail ? ` (${JSON.stringify(settled.detail)})` : ""}`
							: "submission did not complete";
					await parkForAttention(task.id, task.input, cp, runtime, context, {
						targetPhase: "awaiting_human_decision",
						kind: "stuck_or_failed",
						statusLine: `failed in ${step}: ${reason}`,
						summary: `Step \`${step}\` ended without an answer: ${reason}`,
						error: reason,
						retryPhase: fallbackPhase,
						notificationText: [
							`[shepherd:${task.input.flowId}] Step \`${step}\` did not finish cleanly: ${reason}`,
							`Reply with \`shepherd({ action: "reply", flowId: "${task.input.flowId}", decision: "retry", message: "optional guidance" })\` or jump phases via \`shepherd({ action: "control", flowId: "${task.input.flowId}", ... })\`.`,
						].join("\n"),
					});
					return;
				}

				const completedAt = runtime.now();
				const stepCostRecord: FlowStepCost = {
					seq: cp.seq,
					step,
					model: cp.waitModel ?? "unknown",
					costUsd: Number(usageTotals.costUsd.toFixed(4)),
					inputTokens: usageTotals.inputTokens,
					outputTokens: usageTotals.outputTokens,
					cacheReadTokens: usageTotals.cacheReadTokens,
					cacheWriteTokens: usageTotals.cacheWriteTokens,
					durationMs: cp.waitStartedAt ? Math.max(0, completedAt - cp.waitStartedAt) : 0,
					completedAt,
				};

				let answerEntry: { readonly model?: readonly unknown[] } | undefined;
				await runtime.commit(
					async (tx) => {
						const ledger = await tx.doc(FlowLedgerDoc);
						const existing = ledger.flows[task.input.flowId];
						if (existing) {
							const recorded = existing.stepCosts ?? [];
							if (!recorded.some((r) => r.seq === stepCostRecord.seq)) {
								existing.totalCostUsd = Number((existing.totalCostUsd + stepCostRecord.costUsd).toFixed(4));
								existing.stepCosts = [...recorded, stepCostRecord];
							}
							delete existing.activeConversationId;
							delete existing.waitingForLocalSlot;
							existing.updatedAt = completedAt;
						}
						answerEntry = await tx.entry(AssistantEntry, settled.answer);
						return undefined;
					},
					context,
				);
				const answerText = extractAssistantText(answerEntry);

				const baseNext = stripUndefined<PRDeliveryCheckpoint>({
					...cp,
					waitStep: undefined,
					waitModel: undefined,
					waitStartedAt: undefined,
					waitConversationId: undefined,
					waitSignalKey: undefined,
					revisionNote: undefined,
				});

				if (step === "implement") {
					const nextPhase = task.input.simplify ? "simplify" : "describe_draft";
					await runtime.commit(
						() => ({
							status: "running",
							checkpoint: { ...baseNext, phase: nextPhase, lastSummary: answerText.slice(0, 16_000) },
						}),
						context,
					);
					return;
				}

				if (step === "simplify") {
					const parsed = parseSimplifyVerdict(answerText);
					// Always run reviewer on round 1 or whenever simplifier made changes
					const nextPhase = cp.reviewRound <= 1 || parsed.verdict === "UPDATED" ? "review" : "describe_draft";
					await runtime.commit(
						() => ({
							status: "running",
							checkpoint: {
								...baseNext,
								phase: nextPhase,
								lastSummary: parsed.summary,
								lastReviewFeedback: undefined,
							},
						}),
						context,
					);
					return;
				}

				if (step === "review") {
					const parsed = parseReviewVerdict(answerText);
					if (parsed.verdict === "HAPPY") {
						await runtime.commit(
							() => ({
								status: "running",
								checkpoint: { ...baseNext, phase: "describe_draft", lastReviewFeedback: undefined },
							}),
							context,
						);
						return;
					}
					if (cp.reviewRound < task.input.maxReviewRounds) {
						await runtime.commit(
							() => ({
								status: "running",
								checkpoint: { ...baseNext, phase: "simplify", lastReviewFeedback: parsed.summary },
							}),
							context,
						);
						return;
					}
					// Exhausted review rounds with unresolved findings — escalate instead of silently opening Draft PR!
					await parkForAttention(task.id, task.input, baseNext, runtime, context, {
						targetPhase: "awaiting_human_decision",
						kind: "stuck_or_failed",
						statusLine: `review still flagged issues after ${cp.reviewRound} rounds`,
						summary: `Reviewer still requested changes after ${cp.reviewRound}/${task.input.maxReviewRounds} rounds:\n\n${parsed.summary}`,
						retryPhase: "open_draft",
						notificationText: [
							`[shepherd:${task.input.flowId}] Pre-PR review still has findings after ${cp.reviewRound} rounds:`,
							"",
							parsed.summary.slice(0, 4_000),
							"",
							`Options: \`decision: "approve"\` (proceed to open Draft PR as-is) or \`decision: "revise"\` (with guidance to fix).`,
						].join("\n"),
					});
					return;
				}

				if (step === "describe_draft") {
					const cleanDesc = sanitizePrDescription(answerText);
					const headSha = await gateway.getHeadSha(task.input.worktree).catch(() => "");
					await runtime.commit(
						() => ({
							status: "running",
							checkpoint: {
								...baseNext,
								phase: "open_draft",
								prDescription: cleanDesc || task.input.title,
								...(headSha ? { describedSha: headSha } : {}),
							},
						}),
						context,
					);
					return;
				}

				if (step === "describe_ready") {
					const refreshed = parseRefreshDescriptionVerdict(answerText);
					const headSha = await gateway.getHeadSha(task.input.worktree).catch(() => cp.watermark.lastSha ?? "");
					let updatedDesc = cp.prDescription;
					let descNote = "";
					if (refreshed.status === "UPDATED" && cp.prNumber !== undefined) {
						const noIssueLine = task.input.issueNumber ? undefined : detectNoIssueOptOutLine(task.input.worktree);
						const fullBody = composePrBody(
							refreshed.description,
							task.input.title,
							task.input.issueNumber,
							task.input.closesIssue,
							noIssueLine,
						);
						await gateway.updatePrBody(task.input.repo, cp.prNumber, fullBody);
						updatedDesc = refreshed.description;
						descNote = " (PR description refreshed)";
					}
					const diffStat = cp.lastDiffStat ?? (await gateway.getDiffStat(task.input.worktree, task.input.baseBranch));
					await parkForAttention(
						task.id,
						task.input,
						{
							...baseNext,
							prDescription: updatedDesc,
							...(headSha ? { describedSha: headSha } : {}),
							lastDiffStat: diffStat,
						},
						runtime,
						context,
						{
							targetPhase: "awaiting_ready_ack",
							kind: "ready_for_human_gate",
							statusLine: `Draft PR #${cp.prNumber ?? "?"} clean${descNote} — awaiting your Ready-for-Review gate`,
							summary: `Draft PR #${cp.prNumber ?? "?"} (${cp.prUrl ?? ""}) is green${descNote}.`,
							notificationText: [
								`[shepherd:${task.input.flowId}] Draft PR #${cp.prNumber ?? "?"} is ready for your Ready-for-Human-Review gate${descNote}!`,
								`URL: ${cp.prUrl ?? ""}`,
								`Branch: ${task.input.branch} -> ${task.input.baseBranch}`,
								`Diff stat:\n${diffStat}`,
								"",
								`Approve to mark Ready & assign reviewers: shepherd({ action: "reply", flowId: "${task.input.flowId}", decision: "approve", reviewers: ["..."] })`,
								`Or request tweaks first: shepherd({ action: "reply", flowId: "${task.input.flowId}", decision: "revise", message: "..." })`,
							].join("\n"),
						},
					);
					return;
				}

				if (step === "ci_triage") {
					const target = cp.waitReturnPhase ?? "bot_review_loop";
					const triaged = parseCiTriageVerdict(answerText);
					const sha = cp.watermark.lastSha ?? "";
					const failedChecks = cp.pendingCiChecks ?? [];
					const cleanBase = stripUndefined<PRDeliveryCheckpoint>({
						...baseNext,
						pendingCiChecks: undefined,
					});

					if (triaged.verdict === "WAIT_CI") {
						const nextSeq = cleanBase.seq + 1;
						const nextCtl = `ctl-${nextSeq}`;
						const nextWm = stripUndefined<BotWatermark>({
							...cleanBase.watermark,
							seenFailedSha: undefined,
						});
						await runtime.commit(async (tx) => {
							const ledger = await tx.doc(FlowLedgerDoc);
							upsertFlowInLedger(ledger, task.input, task.id, runtime.now(), {
								phase: target,
								statusLine: `waiting for in-progress CI workflow run to finish → ci_triage`,
								controlKey: nextCtl,
							});
							return {
								status: "sleeping",
								until: runtime.now() + task.input.pollActiveMs,
								signals: [ControlSignal.key(nextCtl)],
								checkpoint: {
									...cleanBase,
									phase: target,
									seq: nextSeq,
									watermark: nextWm,
									lastSummary: triaged.summary,
								},
							};
						}, context);
						notify();
						return;
					}

					if (triaged.verdict === "RERAN_FLAKE") {
						const prevCount =
							cleanBase.watermark.flakeRerunSha === sha ? (cleanBase.watermark.flakeRerunCount ?? 0) : 0;
						const nextCount = prevCount + 1;
						if (nextCount <= MAX_FLAKE_RERUNS_PER_SHA) {
							const nextWm = stripUndefined<BotWatermark>({
								...cleanBase.watermark,
								seenFailedSha: undefined,
								flakeRerunSha: sha || undefined,
								flakeRerunCount: nextCount,
							});
							await runtime.commit(async (tx) => {
								const ledger = await tx.doc(FlowLedgerDoc);
								upsertFlowInLedger(ledger, task.input, task.id, runtime.now(), {
									phase: target,
									statusLine: `re-ran flaky CI job (${nextCount}/${MAX_FLAKE_RERUNS_PER_SHA}) → CI`,
								});
								return {
									status: "running",
									checkpoint: {
										...cleanBase,
										phase: target,
										watermark: nextWm,
										lastSummary: triaged.summary,
									},
								};
							}, context);
							notify();
							return;
						}
					}

					if (triaged.verdict === "UNRELATED_FLAKE" || triaged.verdict === "RERAN_FLAKE") {
						await parkForAttention(
							task.id,
							task.input,
							{ ...cleanBase, lastSummary: triaged.summary },
							runtime,
							context,
							{
								targetPhase: "awaiting_human_decision",
								kind: "stuck_or_failed",
								statusLine: `unrelated CI flake on #${cleanBase.prNumber ?? "?"} — needs decision`,
								summary: `ci_triage diagnosed an unrelated upstream CI flake on Draft PR #${cleanBase.prNumber ?? "?"} (${sha.slice(0, 7) || "?"}): ${triaged.summary.slice(0, 500)}`,
								retryPhase: "bot_review_loop",
								notificationText: [
									`[shepherd:${task.input.flowId}] Draft PR #${cleanBase.prNumber ?? "?"} (${cleanBase.prUrl ?? ""}) hit an unrelated CI flake (triaged read-only without holding build slot):`,
									"",
									triaged.summary.slice(0, 4_000),
									"",
									`Reply with \`decision: "retry"\` (after rerun/main fix), \`decision: "approve"\` (proceed to Ready gate anyway), or \`decision: "revise"\` (custom guidance).`,
								].join("\n"),
							},
						);
						return;
					}

					// CODE_FIX_NEEDED -> check botFixRound cap and launch write-capable bot_fix with pre-fetched diagnosis
					const nextFixRound = cleanBase.botFixRound + 1;
					if (nextFixRound > task.input.maxBotFixRounds) {
						await parkForAttention(task.id, task.input, cleanBase, runtime, context, {
							targetPhase: "awaiting_human_decision",
							kind: "stuck_or_failed",
							statusLine: `bot/CI fix cap (${task.input.maxBotFixRounds}) reached on PR #${cleanBase.prNumber ?? "?"}`,
							summary: `Reached maxBotFixRounds (${task.input.maxBotFixRounds}) on Draft PR #${cleanBase.prNumber ?? "?"}. Diagnosis: ${triaged.summary.slice(0, 400)}`,
							retryPhase: "bot_review_loop",
							notificationText: [
								`[shepherd:${task.input.flowId}] Draft PR #${cleanBase.prNumber ?? "?"} (${cleanBase.prUrl ?? ""}) hit the automated bot/CI fix limit (${task.input.maxBotFixRounds} rounds).`,
								"",
								triaged.summary.slice(0, 3_000),
								"",
								`Reply with \`decision: "revise"\` (guidance), \`decision: "retry"\` (fresh rounds), or \`decision: "approve"\` (move to Ready gate anyway).`,
							].join("\n"),
						});
						return;
					}

					const nextWm = stripUndefined<BotWatermark>({
						...cleanBase.watermark,
						seenFailedSha: sha || cleanBase.watermark.seenFailedSha,
					});
					await startAgentStep(
						task.id,
						task.input,
						{ ...cleanBase, botFixRound: nextFixRound, watermark: nextWm },
						runtime,
						context,
						{
							step: "bot_fix",
							modelSpec: task.input.models.fix,
							readOnly: false,
							prompt: buildBotFixPrompt({
								input: task.input,
								prNumber: cleanBase.prNumber ?? 0,
								failedChecks,
								botFeedback: [],
								round: nextFixRound,
								triageDiagnosis: triaged.summary,
							}),
							statusLine: `fixing CI on Draft PR #${cleanBase.prNumber ?? "?"} (round ${nextFixRound})`,
							returnPhase: "bot_review_loop",
						},
					);
					return;
				}

				if (step === "bot_fix") {
					const target = cp.waitReturnPhase ?? "bot_review_loop";
					const outcome = parseBotFixVerdict(answerText);
					const sha = cp.watermark.lastSha ?? "";

					if (outcome === "WAIT_CI") {
						const refundedRound = Math.max(0, cp.botFixRound - 1);
						const nextSeq = cp.seq + 1;
						const nextCtl = `ctl-${nextSeq}`;
						const nextWm = stripUndefined<BotWatermark>({
							...cp.watermark,
							seenFailedSha: undefined,
						});
						await runtime.commit(async (tx) => {
							const ledger = await tx.doc(FlowLedgerDoc);
							upsertFlowInLedger(ledger, task.input, task.id, runtime.now(), {
								phase: target,
								botFixRound: refundedRound,
								statusLine: `waiting for in-progress CI workflow run to finish → bot_fix`,
								controlKey: nextCtl,
							});
							return {
								status: "sleeping",
								until: runtime.now() + task.input.pollActiveMs,
								signals: [ControlSignal.key(nextCtl)],
								checkpoint: {
									...baseNext,
									phase: target,
									seq: nextSeq,
									botFixRound: refundedRound,
									watermark: nextWm,
									lastSummary: answerText.slice(0, 16_000),
								},
							};
						}, context);
						notify();
						return;
					}

					if (outcome === "RERAN_FLAKE") {
						const prevCount = cp.watermark.flakeRerunSha === sha ? (cp.watermark.flakeRerunCount ?? 0) : 0;
						const nextCount = prevCount + 1;
						if (nextCount <= MAX_FLAKE_RERUNS_PER_SHA) {
							const refundedRound = Math.max(0, cp.botFixRound - 1);
							const nextWm = stripUndefined<BotWatermark>({
								...cp.watermark,
								seenFailedSha: undefined,
								flakeRerunSha: sha || undefined,
								flakeRerunCount: nextCount,
							});
							await runtime.commit(async (tx) => {
								const ledger = await tx.doc(FlowLedgerDoc);
								upsertFlowInLedger(ledger, task.input, task.id, runtime.now(), {
									phase: target,
									botFixRound: refundedRound,
									statusLine: `re-ran flaky CI job (${nextCount}/${MAX_FLAKE_RERUNS_PER_SHA}) → CI`,
								});
								return {
									status: "running",
									checkpoint: {
										...baseNext,
										phase: target,
										botFixRound: refundedRound,
										watermark: nextWm,
										lastSummary: answerText.slice(0, 16_000),
									},
								};
							}, context);
							notify();
							return;
						}
						// Exceeded per-SHA flake rerun cap -> escalate immediately instead of burning code-fix rounds
					}

					if (outcome === "UNRELATED_FLAKE" || outcome === "RERAN_FLAKE") {
						await parkForAttention(
							task.id,
							task.input,
							{ ...baseNext, lastSummary: answerText.slice(0, 16_000) },
							runtime,
							context,
							{
								targetPhase: "awaiting_human_decision",
								kind: "stuck_or_failed",
								statusLine: `unrelated CI flake on #${cp.prNumber ?? "?"} — needs decision`,
								summary: `bot_fix diagnosed an unrelated upstream CI flake on Draft PR #${cp.prNumber ?? "?"} (${sha.slice(0, 7) || "?"}): ${answerText.slice(0, 500)}`,
								retryPhase: "bot_review_loop",
								notificationText: [
									`[shepherd:${task.input.flowId}] Draft PR #${cp.prNumber ?? "?"} (${cp.prUrl ?? ""}) hit an unrelated CI flake:`,
									"",
									answerText.slice(0, 4_000),
									"",
									`Reply with \`decision: "retry"\` (after rerun/main fix), \`decision: "approve"\` (proceed to Ready gate anyway), or \`decision: "revise"\` (custom guidance).`,
								].join("\n"),
							},
						);
						return;
					}

					// If bot_fix returned FIXED without changing HEAD SHA (e.g. `gh pr edit` fixed PR body/metadata
					// or triggered a workflow rerun), give GitHub Actions a short grace window (~20s in prod)
					// to spawn the `edited`/rerun CheckRun before polling and concluding "still red".
					const headAfter = await gateway.getHeadSha(task.input.worktree).catch(() => undefined);
					if (headAfter && headAfter === cp.botFixHead) {
						const graceMs = Math.min(20_000, task.input.pollActiveMs);
						const nextSeq = cp.seq + 1;
						const nextCtl = `ctl-${nextSeq}`;
						await runtime.commit(async (tx) => {
							const ledger = await tx.doc(FlowLedgerDoc);
							upsertFlowInLedger(ledger, task.input, task.id, runtime.now(), {
								phase: target,
								statusLine: `waiting for GitHub checks to reflect PR update…`,
								controlKey: nextCtl,
							});
							return {
								status: "sleeping",
								until: runtime.now() + graceMs,
								signals: [ControlSignal.key(nextCtl)],
								checkpoint: {
									...baseNext,
									phase: target,
									seq: nextSeq,
									lastSummary: answerText.slice(0, 16_000),
								},
							};
						}, context);
						notify();
						return;
					}

					await runtime.commit(
						() => ({
							status: "running",
							checkpoint: { ...baseNext, phase: target, lastSummary: answerText.slice(0, 16_000) },
						}),
						context,
					);
					return;
				}

				if (step === "revise") {
					const target = cp.waitReturnPhase ?? "bot_review_loop";
					await runtime.commit(
						() => ({
							status: "running",
							checkpoint: { ...baseNext, phase: target, lastSummary: answerText.slice(0, 16_000) },
						}),
						context,
					);
					return;
				}

				if (step === "human_fix") {
					await runtime.commit(
						() => ({
							status: "running",
							checkpoint: { ...baseNext, phase: "human_review_loop", lastSummary: answerText.slice(0, 16_000) },
						}),
						context,
					);
					return;
				}

				if (step === "human_triage") {
					const triaged = parseTriageVerdict(answerText);
					const feedback = cp.pendingFeedback ?? [];
					if (triaged.classification === "NO_ACTION") {
						const markedWatermark = markItemsSeen(cp.watermark, feedback);
						await runtime.commit(
							() => ({
								status: "running",
								checkpoint: {
									...baseNext,
									phase: "human_review_loop",
									watermark: markedWatermark,
									pendingFeedback: undefined,
									lastSummary: triaged.summary,
								},
							}),
							context,
						);
						notify();
						return;
					}
					if (triaged.classification === "SIMPLE_NIT" && cp.prNumber !== undefined) {
						const markedWatermark = markItemsSeen(cp.watermark, feedback);
						const fixCp: PRDeliveryCheckpoint = {
							...baseNext,
							watermark: markedWatermark,
							pendingFeedback: undefined,
						};
						await startAgentStep(task.id, task.input, fixCp, runtime, context, {
							step: "human_fix",
							modelSpec: task.input.models.fix,
							readOnly: false,
							prompt: buildHumanFixPrompt({
								input: task.input,
								prNumber: cp.prNumber,
								reason: "Simple human review nit",
								feedback,
							}),
							statusLine: `auto-fixing simple nit on PR #${cp.prNumber}`,
							returnPhase: "human_review_loop",
						});
						return;
					}

					// Substantial human feedback — PARK WITHOUT POSTING ANYTHING TO GITHUB!
					await parkForAttention(task.id, task.input, baseNext, runtime, context, {
						targetPhase: "awaiting_human_decision",
						kind: "human_feedback",
						statusLine: `parked: human review feedback on PR #${cp.prNumber ?? "?"}`,
						summary: triaged.summary,
						draftReply: triaged.draftReply,
						pendingFeedback: feedback,
						retryPhase: "human_review_loop",
						notificationText: [
							`[shepherd:${task.input.flowId}] Substantial human feedback on PR #${cp.prNumber ?? "?"} (${cp.prUrl ?? ""}) — parked (nothing posted to GitHub):`,
							"",
							"Summary:",
							triaged.summary,
							"",
							"Proposed draft reply:",
							triaged.draftReply || "(none drafted)",
							"",
							`Reply with \`shepherd({ action: "reply", flowId: "${task.input.flowId}", decision: "reply" | "revise" | "ignore", message: "..." })\`.`,
						].join("\n"),
					});
				}
			},

			open_draft: async (task, runtime, context) => {
				const cp = task.state.checkpoint;
				// If entered directly (e.g. jump/startPhase='open_draft' or review-cap override) without a clean PR description, generate one first
				if (!cp.prDescription) {
					await runtime.commit(
						() => ({ status: "running", checkpoint: { ...cp, phase: "describe_draft" } }),
						context,
					);
					return;
				}
				const diffStat = await gateway.getDiffStat(task.input.worktree, task.input.baseBranch);
				const headSha = await gateway.getHeadSha(task.input.worktree).catch(() => cp.describedSha ?? "");
				const opened = await gateway.openDraftPr({
					repo: task.input.repo,
					worktree: task.input.worktree,
					branch: task.input.branch,
					baseBranch: task.input.baseBranch,
					defaultBranch: task.input.defaultBranch,
					title: task.input.title,
					summary: sanitizePrDescription(cp.prDescription),
					issueNumber: task.input.issueNumber,
					closesIssue: task.input.closesIssue,
					prConfig: task.input.prConfig,
				});

				if (task.input.hooks.afterOpenDraft) {
					await gateway.runHook(task.input.hooks.afterOpenDraft, task.input.worktree, {
						PR_FLOW_ID: task.input.flowId,
						PR_FLOW_PR_NUMBER: String(opened.number),
						PR_FLOW_PR_URL: opened.url,
						PR_FLOW_BRANCH: task.input.branch,
					});
				}

				const nextCp: PRDeliveryCheckpoint = {
					...cp,
					phase: "bot_review_loop",
					prNumber: opened.number,
					prUrl: opened.url,
					prNodeId: opened.nodeId,
					lastDiffStat: diffStat,
					...(headSha ? { describedSha: cp.describedSha ?? headSha } : {}),
				};

				await runtime.commit(async (tx) => {
					const ledger = await tx.doc(FlowLedgerDoc);
					upsertFlowInLedger(ledger, task.input, task.id, runtime.now(), {
						phase: "bot_review_loop",
						prNumber: opened.number,
						prUrl: opened.url,
						lastDiffStat: diffStat,
						statusLine: `Draft PR #${opened.number} opened — watching CI & bots`,
					});
					return { status: "running", checkpoint: nextCp };
				}, context);
				notify();
			},

			bot_review_loop: async (task, runtime, context) => {
				const cp = task.state.checkpoint;
				const ctlKey = `ctl-${cp.seq}`;
				if (
					await handleControlIfPresent(task.id, task.input, cp, ctlKey, "bot_review_loop", runtime, context)
				) {
					return;
				}

				if (cp.prNumber === undefined) {
					await runtime.commit(
						() => ({ status: "running", checkpoint: { ...cp, phase: "open_draft" } }),
						context,
					);
					return;
				}

				const polled = await pollPrSnapshotOrBackoff(
					task.id,
					task.input,
					cp,
					"bot_review_loop",
					runtime,
					context,
				);
				if (!polled.ok) return;
				const { snapshot } = polled;
				const activeCp = polled.cp;
				if (snapshot.state === "MERGED") {
					await runtime.commit(() => ({ status: "running", checkpoint: { ...activeCp, phase: "done" } }), context);
					return;
				}

				let wm = markAllSnapshotNoiseSeen(snapshot, activeCp.watermark);
				const isStacked = snapshot.baseRefName !== task.input.defaultBranch;
				const liveIgnoreChecks = resolveLiveIgnoreChecks(task.input);
				const checks = classifyPrChecks(snapshot.checks, isStacked, liveIgnoreChecks, {
					rollupState: snapshot.rollupState,
					checksTruncated: snapshot.checksTruncated,
				});
				// If a rerun put CI back into pending on the same SHA, clear seenFailedSha so a second failure is caught
				if (checks.state === "pending" && wm.seenFailedSha === snapshot.headRefOid) {
					wm = { ...wm, seenFailedSha: undefined };
				}
				const maxBotReviewRounds = task.input.maxBotReviewRounds ?? 2;
				const currentBotReviewRound = activeCp.botReviewRound ?? 0;
				const botReviewCapReached = currentBotReviewRound >= maxBotReviewRounds;
				const rawBotFeedback = collectNewBotFeedback(snapshot, wm);
				if (botReviewCapReached && rawBotFeedback.length > 0) {
					wm = markItemsSeen(wm, rawBotFeedback);
				}
				const botFeedback = botReviewCapReached ? [] : rawBotFeedback;

				// 0. Request Copilot review once per draft milestone as soon as CI is pending or green
				//    (in parallel with initial CI, rather than waiting 45m for CI to finish — while skipping known-failing SHAs).
				const copilotEffort = task.input.prConfig.copilotReview;
				const copilotAlreadyReviewed = Boolean(
					wm.copilotCompleted || wm.copilotReviewedForSha === snapshot.headRefOid,
				);
				if (
					(checks.state === "pending" || checks.state === "success") &&
					copilotEffort !== false &&
					!botReviewCapReached &&
					!copilotAlreadyReviewed &&
					!wm.copilotRequestedForSha
				) {
					try {
						await gateway.requestCopilotReview(snapshot.id, copilotEffort);
						wm = { ...wm, copilotRequestedForSha: snapshot.headRefOid };
					} catch {
						// Non-fatal (e.g. PR just opened / transient GraphQL hiccup); next poll will retry
					}
				}

				// 1. Real CI failure OR new actionable bot feedback -> fresh fixer conversation
				// Wait until the failed check's parent GHA workflow run has NO active sibling jobs
				// (otherwise `gh run rerun --failed` fails with "This workflow is already running" and
				// concurrent failures in the same run trigger duplicate bot_fix rounds).
				const activeFailedWfSiblings =
					checks.state === "failure"
						? countActiveSiblingsInFailedWorkflows(snapshot.checks, checks.failedChecks, {
								rollupState: snapshot.rollupState,
								checksTruncated: snapshot.checksTruncated,
							})
						: 0;
				const hasNewCiFailure =
					checks.state === "failure" &&
					checks.pendingCount === 0 &&
					activeFailedWfSiblings === 0 &&
					wm.seenFailedSha !== snapshot.headRefOid;

				// Cheap zero-LLM auto-rerun once per SHA when ALL failed checks are explicit GitHub infra/timeout failures
				if (
					hasNewCiFailure &&
					botFeedback.length === 0 &&
					checks.failedChecks.length > 0 &&
					checks.failedChecks.every((c) => INFRA_FLAKE_CONCLUSIONS.has(c.conclusion.toUpperCase())) &&
					gateway.rerunFailedJobs
				) {
					const prevInfraCount = wm.flakeRerunSha === snapshot.headRefOid ? (wm.flakeRerunCount ?? 0) : 0;
					const runIds = Array.from(
						new Set(checks.failedChecks.map((c) => extractWorkflowRunId(c.url)).filter((id): id is string => Boolean(id))),
					);
					if (prevInfraCount < 1 && runIds.length > 0) {
						let triggered = 0;
						for (const runId of runIds.slice(0, 2)) {
							if (await gateway.rerunFailedJobs(task.input.repo, runId)) triggered++;
						}
						if (triggered > 0) {
							const nextSeq = cp.seq + 1;
							const nextCtl = `ctl-${nextSeq}`;
							const nextWm = stripUndefined<BotWatermark>({
								...wm,
								flakeRerunSha: snapshot.headRefOid,
								flakeRerunCount: prevInfraCount + 1,
							});
							await runtime.commit(async (tx) => {
								const ledger = await tx.doc(FlowLedgerDoc);
								upsertFlowInLedger(ledger, task.input, task.id, runtime.now(), {
									phase: "bot_review_loop",
									prNumber: snapshot.number,
									prUrl: snapshot.url,
									statusLine: `auto-restarted timed-out CI run (${triggered}) → CI`,
									controlKey: nextCtl,
								});
								return {
									status: "sleeping",
									until: runtime.now() + task.input.pollActiveMs,
									signals: [ControlSignal.key(nextCtl)],
									checkpoint: { ...activeCp, seq: nextSeq, prNodeId: snapshot.id, prUrl: snapshot.url, watermark: nextWm },
								};
							}, context);
							notify();
							return;
						}
					}
				}

				if (hasNewCiFailure || botFeedback.length > 0) {
					// Cheap read-only CI triage first when ONLY CI failed (0 bot review threads) and ciTriage model is configured:
					// runs outside LOCAL_BUILD_STEPS so upstream flakes never block another PR's Gradle build or burn botFixRound!
					const ciTriageModel = task.input.models.ciTriage?.trim();
					if (hasNewCiFailure && botFeedback.length === 0 && ciTriageModel) {
						const priorFlakeReruns =
							wm.flakeRerunSha === snapshot.headRefOid ? (wm.flakeRerunCount ?? 0) : 0;
						const triageCp = stripUndefined<PRDeliveryCheckpoint>({
							...activeCp,
							prNodeId: snapshot.id,
							prUrl: snapshot.url,
							watermark: { ...wm, seenFailedSha: snapshot.headRefOid },
							pendingCiChecks: checks.failedChecks.map((c) => ({
								name: c.name,
								...(c.workflow ? { workflow: c.workflow } : {}),
								status: c.status,
								conclusion: c.conclusion,
								...(c.url ? { url: c.url } : {}),
							})),
						});
						await startAgentStep(task.id, task.input, triageCp, runtime, context, {
							step: "ci_triage",
							modelSpec: ciTriageModel,
							readOnly: true,
							prompt: buildCiTriagePrompt({
								input: task.input,
								prNumber: snapshot.number,
								failedChecks: checks.failedChecks,
								priorFlakeReruns,
							}),
							statusLine: `triaging CI failure on Draft PR #${snapshot.number}`,
							returnPhase: "bot_review_loop",
						});
						return;
					}

					const nextFixRound = cp.botFixRound + 1;
					if (nextFixRound > task.input.maxBotFixRounds) {
						await parkForAttention(task.id, task.input, { ...cp, watermark: wm }, runtime, context, {
							targetPhase: "awaiting_human_decision",
							kind: "stuck_or_failed",
							statusLine: `bot/CI fix cap (${task.input.maxBotFixRounds}) reached on PR #${snapshot.number}`,
							summary: `Reached maxBotFixRounds (${task.input.maxBotFixRounds}) on Draft PR #${snapshot.number}. Failing checks: ${checks.failedChecks.map((c) => c.name).join(", ") || "none"}. Open bot items: ${botFeedback.length}.`,
							retryPhase: "bot_review_loop",
							notificationText: [
								`[shepherd:${task.input.flowId}] Draft PR #${snapshot.number} (${snapshot.url}) hit the automated bot/CI fix limit (${task.input.maxBotFixRounds} rounds).`,
								checks.failedChecks.length
									? `Failing checks: ${checks.failedChecks.map((c) => c.name).join(", ")}`
									: "",
								botFeedback.length ? `Unresolved bot comments: ${botFeedback.length}` : "",
								`Reply with \`decision: "revise"\` (guidance), \`decision: "approve"\` (move to Ready gate anyway), or pause/inspect.`,
							]
								.filter(Boolean)
								.join("\n"),
						});
						return;
					}

					wm = markItemsSeen(wm, botFeedback);
					if (hasNewCiFailure) wm.seenFailedSha = snapshot.headRefOid;

					const fixCp: PRDeliveryCheckpoint = {
						...activeCp,
						prNodeId: snapshot.id,
						prUrl: snapshot.url,
						botFixRound: nextFixRound,
						botReviewRound: botFeedback.length > 0 ? currentBotReviewRound + 1 : currentBotReviewRound,
						watermark: wm,
					};

					await startAgentStep(task.id, task.input, fixCp, runtime, context, {
						step: "bot_fix",
						modelSpec: task.input.models.fix,
						readOnly: false,
						prompt: buildBotFixPrompt({
							input: task.input,
							prNumber: snapshot.number,
							failedChecks: hasNewCiFailure ? checks.failedChecks : [],
							botFeedback,
							round: nextFixRound,
						}),
						statusLine: `fixing CI/bots on Draft PR #${snapshot.number} (round ${nextFixRound})`,
						returnPhase: "bot_review_loop",
					});
					return;
				}

				// 2. Ready for Lena's Ready-for-Human gate when CI is green + Copilot completed (or disabled / cap reached) + no unresolved bot threads (unless bot-review cap reached)
				const unresolvedBotThreads = snapshot.threads.filter(
					(t) => !t.isResolved && !t.isOutdated && t.comments.at(-1)?.actorKind === "bot",
				);
				const copilotSatisfied = copilotEffort === false || copilotAlreadyReviewed || botReviewCapReached;
				const botThreadsSatisfied = botReviewCapReached || unresolvedBotThreads.length === 0;

				if (checks.state === "success" && copilotSatisfied && botThreadsSatisfied) {
					const diffStat = await gateway.getDiffStat(task.input.worktree, task.input.baseBranch);
					const localSha = await gateway.getHeadSha(task.input.worktree).catch(() => snapshot.headRefOid);
					const currentSha = localSha || snapshot.headRefOid;
					const shaChanged =
						Boolean(cp.describedSha) &&
						Boolean(currentSha) &&
						!currentSha.startsWith(cp.describedSha!) &&
						!cp.describedSha!.startsWith(currentSha);

					// If bot_review_loop pushed new commits since the PR description was written, let describe refresh it first
					if (shaChanged && cp.describedSha) {
						const newCommitLog = await gateway.getCommitLog(task.input.worktree, cp.describedSha);
						await startAgentStep(
							task.id,
							task.input,
							{ ...activeCp, prNodeId: snapshot.id, prUrl: snapshot.url, lastDiffStat: diffStat, watermark: wm },
							runtime,
							context,
							{
								step: "describe_ready",
								modelSpec: task.input.models.describe || "github-copilot/gemini-4-neon:high",
								readOnly: true,
								prompt: buildRefreshPrDescriptionPrompt({
									input: task.input,
									prNumber: snapshot.number,
									existingDescription: cp.prDescription ?? "",
									newCommitLog,
									diffStat,
								}),
								statusLine: `refreshing PR #${snapshot.number} description`,
								returnPhase: "bot_review_loop",
							},
						);
						return;
					}

					const botCapNote =
						botReviewCapReached && unresolvedBotThreads.length > 0
							? `Bot review cap (${maxBotReviewRounds}/${maxBotReviewRounds}) reached — ${unresolvedBotThreads.length} late bot thread(s) left open on GitHub for your eye.`
							: "";
					const copilotStatus =
						copilotEffort === false
							? "Copilot disabled"
							: botCapNote
								? `Copilot ${copilotEffort} capped at ${maxBotReviewRounds} rounds (${unresolvedBotThreads.length} late thread(s) open)`
								: `Copilot ${copilotEffort} clean`;

					await parkForAttention(
						task.id,
						task.input,
						{ ...activeCp, prNodeId: snapshot.id, prUrl: snapshot.url, lastDiffStat: diffStat, watermark: wm },
						runtime,
						context,
						{
							targetPhase: "awaiting_ready_ack",
							kind: "ready_for_human_gate",
							statusLine: `Draft PR #${snapshot.number} clean — awaiting your Ready-for-Review gate`,
							summary: `Draft PR #${snapshot.number} (${snapshot.url}) is green: local simplify/review passed, CI green (${checks.totalChecks} checks), ${copilotStatus}.`,
							notificationText: [
								`[shepherd:${task.input.flowId}] Draft PR #${snapshot.number} is ready for your Ready-for-Human-Review gate!`,
								`URL: ${snapshot.url}`,
								`Branch: ${task.input.branch} -> ${task.input.baseBranch}`,
								botCapNote,
								`Diff stat:\n${diffStat}`,
								"",
								`Approve to mark Ready & assign reviewers: shepherd({ action: "reply", flowId: "${task.input.flowId}", decision: "approve", reviewers: ["..."] })`,
								`Or request tweaks first: shepherd({ action: "reply", flowId: "${task.input.flowId}", decision: "revise", message: "..." })`,
							]
								.filter(Boolean)
								.join("\n"),
						},
					);
					return;
				}

				// 3.5 Guard against silent deadlock: CI is still failing with 0 pending jobs after bot_fix already ran on this SHA
				// (e.g. bot_fix diagnosed a flake without pushing a commit or triggering `gh run rerun --failed`).
				if (
					checks.state === "failure" &&
					checks.pendingCount === 0 &&
					activeFailedWfSiblings === 0 &&
					wm.seenFailedSha === snapshot.headRefOid
				) {
					const failedNames = checks.failedChecks
						.map((c) => (c.workflow ? `${c.workflow} / ${c.name}` : c.name))
						.slice(0, 5)
						.join(", ");
					await parkForAttention(
						task.id,
						task.input,
						{ ...cp, prNodeId: snapshot.id, prUrl: snapshot.url, watermark: wm },
						runtime,
						context,
						{
							targetPhase: "awaiting_human_decision",
							kind: "stuck_or_failed",
							statusLine: `CI still failing (${failedNames || `${checks.failedChecks.length} check(s)`}) — needs decision`,
							summary: `CI is still failing on Draft PR #${snapshot.number} (${snapshot.headRefOid.slice(0, 7)}) after bot_fix ran with no new commit or rerun in flight: ${failedNames || "unknown"}.`,
							retryPhase: "bot_review_loop",
							notificationText: [
								`[shepherd:${task.input.flowId}] Draft PR #${snapshot.number} (${snapshot.url}) is still red after bot_fix ran on ${snapshot.headRefOid.slice(0, 7)} (no new commit or rerun in flight).`,
								`Failing checks: ${failedNames || "unknown"}`,
								cp.lastSummary ? `Last bot_fix note: ${cp.lastSummary.slice(0, 400)}` : "",
								`Reply with \`decision: "revise"\` (e.g. rerun failed jobs or apply fix), \`decision: "retry"\` (re-check after manual rerun), or \`decision: "approve"\` (proceed to Ready gate anyway).`,
							]
								.filter(Boolean)
								.join("\n"),
						},
					);
					return;
				}

				// 4. Otherwise sleep durably and poll again
				const nextSeq = cp.seq + 1;
				const nextCtl = `ctl-${nextSeq}`;
				const pendingCi = checks.state === "pending" || checks.pendingCount > 0 || activeFailedWfSiblings > 0;
				const baseDelayMs = pendingCi ? task.input.pollActiveMs : task.input.pollQuietMs;
				const delayMs = scalePollDelayForRateLimit(baseDelayMs, snapshot.rateLimit, runtime.now());
				const { ciEtaTag } = computeSnapshotEtas(snapshot, task.input.repo, liveIgnoreChecks, runtime.now());
				const statusMsg =
					checks.state === "pending"
						? !copilotSatisfied && wm.copilotRequestedForSha
							? `waiting on CI (${checks.pendingCount} pending${ciEtaTag}) & Copilot review → Ready gate`
							: `waiting on CI (${checks.pendingCount} pending${ciEtaTag}) → ${copilotSatisfied ? "Ready gate" : "Copilot review"}`
						: checks.state === "failure" && (checks.pendingCount > 0 || activeFailedWfSiblings > 0)
							? `CI failed (${checks.failedChecks.length}) — waiting for ${Math.max(checks.pendingCount, activeFailedWfSiblings)} pending check(s)${ciEtaTag} → triage`
							: checks.state === "failure"
								? `CI failing (${checks.failedChecks.length} check(s))`
								: !copilotSatisfied
									? `CI green — waiting on Copilot review → Ready gate`
									: unresolvedBotThreads.length > 0
										? `waiting on ${unresolvedBotThreads.length} unresolved bot thread(s) → Ready gate`
										: `CI & bots green → Ready gate`;

				await runtime.commit(async (tx) => {
					const ledger = await tx.doc(FlowLedgerDoc);
					upsertFlowInLedger(ledger, task.input, task.id, runtime.now(), {
						phase: "bot_review_loop",
						pendingCi,
						prNumber: snapshot.number,
						prUrl: snapshot.url,
						statusLine: statusMsg,
						controlKey: nextCtl,
					});
					return {
						status: "sleeping",
						until: runtime.now() + delayMs,
						signals: [ControlSignal.key(nextCtl)],
						checkpoint: { ...activeCp, seq: nextSeq, prNodeId: snapshot.id, prUrl: snapshot.url, watermark: wm },
					};
				}, context);
				notify();
			},

			awaiting_ready_ack: async (task, runtime, context) => {
				const cp = task.state.checkpoint;
				const ctlKey = `ctl-${cp.seq}`;
				if (
					await handleControlIfPresent(task.id, task.input, cp, ctlKey, "awaiting_ready_ack", runtime, context)
				) {
					return;
				}

				const gateKey = `gate-${cp.seq}`;
				const sig = await runtime.readSignal(GateDecisionSignal, gateKey, context);
				if (sig?.kind !== "value") {
					// If entered directly (e.g. startPhase/jump), register fresh gateKey & attention in ledger
					const ledgerSnap = await runtime.snapshot(FlowLedgerDoc, context);
					const flowSnap = ledgerSnap?.flows[task.input.flowId];
					if (flowSnap?.gateKey !== gateKey) {
						await parkForAttention(task.id, task.input, cp, runtime, context, {
							targetPhase: "awaiting_ready_ack",
							kind: "ready_for_human_gate",
							statusLine: `PR #${cp.prNumber ?? "?"} awaiting your Ready-for-Review gate`,
							summary: cp.pendingSummary ?? `PR #${cp.prNumber ?? "?"} is waiting for your Ready-for-Review approval.`,
							notificationText: `[shepherd:${task.input.flowId}] PR #${cp.prNumber ?? "?"} (${cp.prUrl ?? ""}) is waiting at the Ready-for-Review gate. Approve via \`shepherd({ action: "reply", flowId: "${task.input.flowId}", decision: "approve" })\`.`,
						});
						return;
					}
					await runtime.commit(
						() => ({
							status: "sleeping",
							signals: [GateDecisionSignal.key(gateKey), ControlSignal.key(ctlKey)],
							checkpoint: cp,
						}),
						context,
					);
					return;
				}

				const decision: GateDecisionValue = sig.value;
				if (decision.decision === "approve") {
					const nextCp = stripUndefined<PRDeliveryCheckpoint>({
						...cp,
						phase: "ready_for_human",
						...(decision.reviewers ? { reviewersOverride: decision.reviewers } : {}),
					});
					await runtime.commit(() => ({ status: "running", checkpoint: nextCp }), context);
					return;
				}

				if (decision.decision === "revise" && cp.prNumber !== undefined) {
					const resetWm: BotWatermark = {
						...cp.watermark,
						seenFailedSha: undefined,
						flakeRerunSha: undefined,
						flakeRerunCount: undefined,
						copilotRequestedForSha: undefined,
						copilotCompleted: false,
					};
					await startAgentStep(
						task.id,
						task.input,
						{ ...cp, botFixRound: 0, watermark: resetWm },
						runtime,
						context,
						{
							step: "revise",
							modelSpec: task.input.models.fix,
							readOnly: false,
							prompt: buildHumanFixPrompt({
								input: task.input,
								prNumber: cp.prNumber,
								reason: "Author requested changes before marking PR ready for human review",
								extraGuidance: decision.message ?? "Address the requested tweaks.",
								isDraft: true,
							}),
							statusLine: `applying your tweaks on Draft PR #${cp.prNumber}`,
							returnPhase: "bot_review_loop",
						},
					);
					return;
				}

				// Fallback: re-enter bot_review_loop
				await runtime.commit(
					() => ({ status: "running", checkpoint: { ...cp, phase: "bot_review_loop" } }),
					context,
				);
			},

			ready_for_human: async (task, runtime, context) => {
				const cp = task.state.checkpoint;
				if (cp.prNumber === undefined) {
					await runtime.commit(
						() => ({ status: "running", checkpoint: { ...cp, phase: "open_draft" } }),
						context,
					);
					return;
				}

				if (task.input.hooks.beforeReady) {
					await gateway.runHook(task.input.hooks.beforeReady, task.input.worktree, {
						PR_FLOW_ID: task.input.flowId,
						PR_FLOW_PR_NUMBER: String(cp.prNumber),
						PR_FLOW_PR_URL: cp.prUrl ?? "",
						PR_FLOW_BRANCH: task.input.branch,
					});
				}

				const effectivePrConfig = cp.reviewersOverride
					? { ...task.input.prConfig, reviewers: cp.reviewersOverride }
					: task.input.prConfig;
				const readyRes = await gateway.markPrReady({
					repo: task.input.repo,
					prNumber: cp.prNumber,
					issueNumber: task.input.issueNumber,
					prConfig: effectivePrConfig,
				});

				await runtime.commit(async (tx) => {
					const ledger = await tx.doc(FlowLedgerDoc);
					upsertFlowInLedger(ledger, task.input, task.id, runtime.now(), {
						phase: "human_review_loop",
						statusLine: `PR #${cp.prNumber} in human review${readyRes.notes.length ? ` (${readyRes.notes[0]})` : ""}`,
						pendingAttention: undefined,
						gateKey: undefined,
					});
					return { status: "running", checkpoint: { ...cp, phase: "human_review_loop" } };
				}, context);
				notify();
			},

			human_review_loop: async (task, runtime, context) => {
				const cp = task.state.checkpoint;
				const ctlKey = `ctl-${cp.seq}`;
				if (
					await handleControlIfPresent(task.id, task.input, cp, ctlKey, "human_review_loop", runtime, context)
				) {
					return;
				}

				if (cp.prNumber === undefined) {
					await runtime.commit(
						() => ({ status: "running", checkpoint: { ...cp, phase: "open_draft" } }),
						context,
					);
					return;
				}

				const polled = await pollPrSnapshotOrBackoff(
					task.id,
					task.input,
					cp,
					"human_review_loop",
					runtime,
					context,
				);
				if (!polled.ok) return;
				const { snapshot } = polled;
				const activeCp = polled.cp;
				if (snapshot.state === "MERGED") {
					await runtime.commit(
						() => ({ status: "running", checkpoint: { ...activeCp, phase: "done", prUrl: snapshot.url } }),
						context,
					);
					return;
				}
				if (snapshot.state === "CLOSED") {
					await runtime.commit(async (tx) => {
						const ledger = await tx.doc(FlowLedgerDoc);
						upsertFlowInLedger(ledger, task.input, task.id, runtime.now(), {
							phase: "aborted",
							statusLine: `PR #${snapshot.number} was closed without merge`,
							completedAt: runtime.now(),
						});
						return {
							status: "terminal",
							outcome: {
								status: "aborted",
								reason: "pr_closed",
								result: { flowId: task.input.flowId, status: "aborted", prNumber: snapshot.number, prUrl: snapshot.url },
							},
						};
					}, context);
					notify();
					return;
				}

				const isStacked = snapshot.baseRefName !== task.input.defaultBranch;
				const liveIgnoreChecks = resolveLiveIgnoreChecks(task.input);
				const checks = classifyPrChecks(snapshot.checks, isStacked, liveIgnoreChecks, {
					rollupState: snapshot.rollupState,
					checksTruncated: snapshot.checksTruncated,
				});
				const mqEjected = Boolean(cp.watermark.wasInMergeQueue && !snapshot.inMergeQueue);
				// Second-pass trim for late CODEOWNERS auto-reviewers added asynchronously after `gh pr ready`
				let trimmedLateReviewers = cp.watermark.reviewersTrimmedInHumanLoop;
				if (!trimmedLateReviewers) {
					const effectiveReviewers = cp.reviewersOverride ?? task.input.prConfig.reviewers;
					if (
						task.input.prConfig.trimAutoReviewers &&
						effectiveReviewers.length > 0 &&
						snapshot.requestedReviewers.length > 0 &&
						gateway.trimRequestedReviewers
					) {
						try {
							await gateway.trimRequestedReviewers(
								task.input.repo,
								snapshot.number,
								snapshot.requestedReviewers,
								effectiveReviewers,
							);
						} catch {
							// Best-effort second-pass trim
						}
					}
					trimmedLateReviewers = true;
				}
				let wm: BotWatermark = {
					...cp.watermark,
					lastSha: snapshot.headRefOid,
					wasInMergeQueue: snapshot.inMergeQueue,
					reviewersTrimmedInHumanLoop: trimmedLateReviewers,
					...(checks.state === "pending" && cp.watermark.seenFailedSha === snapshot.headRefOid
						? { seenFailedSha: undefined }
						: {}),
				};

				const { human, self, bot } = collectNewHumanAndSelfFeedback(snapshot, wm);
				// Once a PR is Ready for Review (`human_review_loop`), bot reviews/comments (late Copilot
				// re-reviews, PIT/coverage/preview bots, etc.) are marked seen and NEVER auto-dispatch
				// `human_fix` or push commits onto a human-reviewed PR.
				if (bot.length > 0) {
					wm = markItemsSeen(wm, bot);
				}
				const activeFailedWfSiblings =
					checks.state === "failure"
						? countActiveSiblingsInFailedWorkflows(snapshot.checks, checks.failedChecks, {
								rollupState: snapshot.rollupState,
								checksTruncated: snapshot.checksTruncated,
							})
						: 0;
				const hasNewCiFailure =
					checks.state === "failure" &&
					checks.pendingCount === 0 &&
					activeFailedWfSiblings === 0 &&
					wm.seenFailedSha !== snapshot.headRefOid;
				const hasConflict =
					snapshot.mergeable === "CONFLICTING" && wm.conflictNotifiedForSha !== snapshot.headRefOid;

				// 1. Auto-handle CI failure, merge conflict, merge-queue ejection, or author (`self`) comment
				//    (bounded by a circuit-breaker so an unattended loop cannot churn commits on a Ready PR).
				if (hasNewCiFailure || hasConflict || mqEjected || self.length > 0) {
					wm = markItemsSeen(wm, self);
					if (hasNewCiFailure) wm.seenFailedSha = snapshot.headRefOid;
					if (hasConflict) wm.conflictNotifiedForSha = snapshot.headRefOid;

					const reasons = [
						hasNewCiFailure ? "CI failure" : "",
						hasConflict ? "merge conflict" : "",
						mqEjected ? "merge-queue ejection" : "",
						self.length ? `${self.length} author comment(s)` : "",
					]
						.filter(Boolean)
						.join(" + ");

					const maxHumanAutoFixRounds = Math.max(1, Math.min(task.input.maxBotFixRounds, 3));
					const nextAutoFixRound = (activeCp.humanAutoFixRounds ?? 0) + 1;
					if (nextAutoFixRound > maxHumanAutoFixRounds) {
						await parkForAttention(
							task.id,
							task.input,
							{ ...activeCp, prUrl: snapshot.url, watermark: wm },
							runtime,
							context,
							{
								targetPhase: "awaiting_human_decision",
								kind: "stuck_or_failed",
								statusLine: `auto-fix cap (${maxHumanAutoFixRounds}) reached on PR #${snapshot.number} — awaiting decision`,
								summary: `Reached ${maxHumanAutoFixRounds} consecutive unattended auto-fix round(s) on Ready PR #${snapshot.number} (${reasons}). Paused to avoid churning commits during human review.`,
								retryPhase: "human_review_loop",
								pendingFeedback: self.length > 0 ? self : undefined,
								notificationText: [
									`[shepherd:${task.input.flowId}] Ready PR #${snapshot.number} (${snapshot.url}) hit the consecutive auto-fix limit (${maxHumanAutoFixRounds}) on: ${reasons}.`,
									`Paused rather than pushing more unattended commits during human review.`,
									`Inspect the branch and reply with \`decision: "retry"\` (resets counter), \`decision: "revise"\`, or \`decision: "ignore"\`.`,
								].join("\n"),
							},
						);
						return;
					}

					await startAgentStep(
						task.id,
						task.input,
						{ ...activeCp, prUrl: snapshot.url, watermark: wm, humanAutoFixRounds: nextAutoFixRound },
						runtime,
						context,
						{
							step: "human_fix",
							modelSpec: task.input.models.fix,
							readOnly: false,
							prompt: buildHumanFixPrompt({
								input: task.input,
								prNumber: snapshot.number,
								reason: reasons,
								failedChecks: hasNewCiFailure ? checks.failedChecks : [],
								feedback: self,
								hasConflict,
							}),
							statusLine: `auto-handling ${reasons} on PR #${snapshot.number}`,
							returnPhase: "human_review_loop",
						},
					);
					return;
				}

				// 2. New human feedback -> read-only triage (SIMPLE_NIT vs SUBSTANTIAL)
				if (human.length > 0) {
					await startAgentStep(
						task.id,
						task.input,
						{ ...activeCp, prUrl: snapshot.url, watermark: wm, pendingFeedback: human },
						runtime,
						context,
						{
							step: "human_triage",
							modelSpec: task.input.models.triage,
							readOnly: true,
							prompt: buildHumanTriagePrompt({
								input: task.input,
								prNumber: snapshot.number,
								feedback: human,
							}),
							statusLine: `triaging ${human.length} human comment(s) on PR #${snapshot.number}`,
						},
					);
					return;
				}

				// 3. Quiet — check for clean approval wake, then sleep durably and poll again
				const nextSeq = cp.seq + 1;
				const nextCtl = `ctl-${nextSeq}`;
				const baseDelayMs =
					checks.state === "pending" || snapshot.inMergeQueue
						? task.input.pollActiveMs
						: task.input.pollQuietMs;
				const delayMs = scalePollDelayForRateLimit(baseDelayMs, snapshot.rateLimit, runtime.now());
				const latestDecisionByHuman = new Map<string, string>();
				for (const r of snapshot.reviews) {
					if (r.actorKind !== "human") continue;
					if (r.state === "APPROVED" || r.state === "CHANGES_REQUESTED" || r.state === "DISMISSED") {
						latestDecisionByHuman.set(r.author, r.state);
					}
				}
				const humanApprovers = [...latestDecisionByHuman.entries()]
					.filter(([, state]) => state === "APPROVED")
					.map(([author]) => author);
				const hasChangesRequested = [...latestDecisionByHuman.values()].some((state) => state === "CHANGES_REQUESTED");
				const approved = snapshot.reviewDecision
					? snapshot.reviewDecision === "APPROVED"
					: humanApprovers.length > 0 && !hasChangesRequested;
				const readyToMerge =
					!snapshot.inMergeQueue &&
					approved &&
					checks.state === "success" &&
					snapshot.mergeable !== "CONFLICTING";
				const shouldNotifyReadyToMerge =
					readyToMerge && wm.approvedNotifiedForSha !== snapshot.headRefOid;
				if (shouldNotifyReadyToMerge) {
					wm = { ...wm, approvedNotifiedForSha: snapshot.headRefOid };
				}
				const unresolvedHumanThreads = snapshot.threads.filter(
					(t) => !t.isResolved && t.comments.some((c) => c.actorKind === "human"),
				).length;
				const { ciEtaTag, mqTag } = computeSnapshotEtas(
					snapshot,
					task.input.repo,
					liveIgnoreChecks,
					runtime.now(),
				);
				const statusMsg = snapshot.inMergeQueue
					? `in merge queue${mqTag} → merge`
					: readyToMerge
						? `approved & CI green — ready to merge`
						: checks.state === "pending"
							? `waiting on CI (${checks.pendingCount} pending${ciEtaTag}) & human review`
							: checks.state === "failure"
								? `CI failing (${checks.failedChecks.length} check(s)${checks.pendingCount > 0 ? `, ${checks.pendingCount} pending${ciEtaTag}` : ""})`
								: `CI green — waiting on human review`;

				await runtime.commit(async (tx) => {
					const ledger = await tx.doc(FlowLedgerDoc);
					upsertFlowInLedger(ledger, task.input, task.id, runtime.now(), {
						phase: "human_review_loop",
						pendingCi: checks.state === "pending" || checks.pendingCount > 0,
						prNumber: snapshot.number,
						prUrl: snapshot.url,
						statusLine: statusMsg,
						controlKey: nextCtl,
					});
					if (shouldNotifyReadyToMerge) {
						const byNote = humanApprovers.length > 0 ? ` by ${humanApprovers.map((a) => `@${a}`).join(", ")}` : "";
						const threadNote =
							unresolvedHumanThreads > 0
								? ` (note: ${unresolvedHumanThreads} unresolved human thread(s))`
								: "";
						ledger.pendingNotifications.push({
							id: `approved-${task.input.flowId}-${snapshot.headRefOid.slice(0, 7)}-${runtime.now()}`,
							flowId: task.input.flowId,
							kind: "milestone",
							message: [
								`[shepherd:${task.input.flowId}] PR #${snapshot.number} (${snapshot.url}) is approved${byNote} & CI green — ready to merge (base: ${snapshot.baseRefName})${threadNote}.`,
								`Enqueue it into the merge queue (e.g. \`gh pr merge ${snapshot.number} --repo ${task.input.repo} --auto --merge\`) if authorized, or let Lena know.`,
							].join("\n"),
							createdAt: runtime.now(),
						});
					}
					const resetAutoFixStreak = checks.state === "success" && snapshot.mergeable !== "CONFLICTING";
					return {
						status: "sleeping",
						until: runtime.now() + delayMs,
						signals: [ControlSignal.key(nextCtl)],
						checkpoint: stripUndefined<PRDeliveryCheckpoint>({
							...activeCp,
							seq: nextSeq,
							prUrl: snapshot.url,
							watermark: wm,
							...(resetAutoFixStreak ? { humanAutoFixRounds: undefined } : {}),
						}),
					};
				}, context);
				notify();
			},

			awaiting_human_decision: async (task, runtime, context) => {
				const cp = task.state.checkpoint;
				const ctlKey = `ctl-${cp.seq}`;
				if (
					await handleControlIfPresent(
						task.id,
						task.input,
						cp,
						ctlKey,
						cp.pendingRetryPhase ?? "human_review_loop",
						runtime,
						context,
					)
				) {
					return;
				}

				const gateKey = `gate-${cp.seq}`;
				const sig = await runtime.readSignal(GateDecisionSignal, gateKey, context);
				if (sig?.kind !== "value") {
					await runtime.commit(
						() => ({
							status: "sleeping",
							signals: [GateDecisionSignal.key(gateKey), ControlSignal.key(ctlKey)],
							checkpoint: cp,
						}),
						context,
					);
					return;
				}

				const decision = sig.value;
				const feedback = cp.pendingFeedback ?? [];
				const markedWm = markItemsSeen(cp.watermark, feedback);
				const retryPhase = cp.pendingRetryPhase ?? "human_review_loop";

				// Clear attention before acting
				const clearAttention = async (statusLine: string, nextPhase: PRDeliveryCheckpoint["phase"]) => {
					await runtime.commit(async (tx) => {
						const ledger = await tx.doc(FlowLedgerDoc);
						upsertFlowInLedger(ledger, task.input, task.id, runtime.now(), {
							phase: nextPhase,
							statusLine,
							pendingAttention: undefined,
							gateKey: undefined,
						});
						return undefined;
					}, context);
				};

				if (decision.decision === "reply" && cp.prNumber !== undefined) {
					const replyBody = (decision.message?.trim() || cp.pendingDraftReply || "").trim();
					if (replyBody) {
						const primary = feedback[0];
						if (primary?.kind === "review_thread" && primary.commentId) {
							await gateway.replyToReviewComment(task.input.repo, cp.prNumber, primary.commentId, replyBody);
						} else {
							await gateway.replyToIssueComment(task.input.repo, cp.prNumber, replyBody);
						}
					}
					await clearAttention(`posted reply on PR #${cp.prNumber}`, retryPhase);
					await runtime.commit(
						() => ({
							status: "running",
							checkpoint: {
								...cp,
								phase: retryPhase,
								watermark: markedWm,
								pendingFeedback: undefined,
								pendingDraftReply: undefined,
								pendingSummary: undefined,
								pendingError: undefined,
							},
						}),
						context,
					);
					notify();
					return;
				}

				if (decision.decision === "revise") {
					if (cp.prNumber !== undefined) {
						const isDraft = retryPhase !== "human_review_loop";
						const nextWm = isDraft
							? stripUndefined<BotWatermark>({
									...markedWm,
									seenFailedSha: undefined,
									flakeRerunSha: undefined,
									flakeRerunCount: undefined,
								})
							: markedWm;
						await startAgentStep(
							task.id,
							task.input,
							{
								...cp,
								...(isDraft ? { botFixRound: 0 } : { humanAutoFixRounds: undefined }),
								watermark: nextWm,
								pendingFeedback: undefined,
								pendingDraftReply: undefined,
							},
							runtime,
							context,
							{
								step: isDraft ? "revise" : "human_fix",
								modelSpec: task.input.models.fix,
								readOnly: false,
								prompt: buildHumanFixPrompt({
									input: task.input,
									prNumber: cp.prNumber,
									reason: "Addressing escalated feedback per Coordinator/Author decision",
									feedback,
									extraGuidance: decision.message,
									isDraft,
								}),
								statusLine: `applying decision on ${isDraft ? "Draft " : ""}PR #${cp.prNumber}`,
								returnPhase: isDraft ? "bot_review_loop" : "human_review_loop",
							},
						);
						return;
					}
					// Pre-PR revision (e.g. review exhausted) -> run implement/simplify with guidance
					await runtime.commit(
						() => ({
							status: "running",
							checkpoint: {
								...cp,
								phase: "simplify",
								reviewRound: Math.max(0, cp.reviewRound - 1),
								lastReviewFeedback: decision.message ?? cp.pendingSummary,
								pendingError: undefined,
							},
						}),
						context,
					);
					return;
				}

				if (decision.decision === "approve") {
					if (retryPhase === "bot_review_loop") {
						await parkForAttention(
							task.id,
							task.input,
							{ ...cp, watermark: markedWm, pendingFeedback: undefined, pendingDraftReply: undefined, pendingError: undefined },
							runtime,
							context,
							{
								targetPhase: "awaiting_ready_ack",
								kind: "ready_for_human_gate",
								statusLine: `PR #${cp.prNumber ?? "?"} awaiting your Ready-for-Review gate`,
								summary: `Override approved on PR #${cp.prNumber ?? "?"} (${cp.prUrl ?? ""}) — ready for your Ready-for-Human-Review gate.`,
								notificationText: `[shepherd:${task.input.flowId}] PR #${cp.prNumber ?? "?"} moved to Ready-for-Review gate. Approve with \`decision: "approve"\` or request tweaks with \`decision: "revise"\`.`,
							},
						);
						return;
					}
					await clearAttention(`approved to continue -> ${retryPhase}`, retryPhase);
					await runtime.commit(
						() => ({
							status: "running",
							checkpoint: stripUndefined<PRDeliveryCheckpoint>({
								...cp,
								phase: retryPhase,
								humanAutoFixRounds: undefined,
								watermark: markedWm,
								pendingFeedback: undefined,
								pendingDraftReply: undefined,
								pendingError: undefined,
							}),
						}),
						context,
					);
					notify();
					return;
				}

				if (decision.decision === "retry") {
					const resetBotFix = retryPhase === "bot_review_loop";
					await runtime.commit(async (tx) => {
						const ledger = await tx.doc(FlowLedgerDoc);
						upsertFlowInLedger(ledger, task.input, task.id, runtime.now(), {
							phase: retryPhase,
							statusLine: `retrying ${retryPhase}`,
							...(resetBotFix ? { botFixRound: 0 } : {}),
							pendingAttention: undefined,
							gateKey: undefined,
						});
						return {
							status: "running",
							checkpoint: stripUndefined<PRDeliveryCheckpoint>({
								...cp,
								phase: retryPhase,
								...(resetBotFix ? { botFixRound: 0 } : { humanAutoFixRounds: undefined }),
								consecutivePollErrors: undefined,
								watermark: {
									...cp.watermark,
									seenFailedSha: undefined,
									...(resetBotFix ? { flakeRerunSha: undefined, flakeRerunCount: undefined } : {}),
								},
								revisionNote: decision.message,
								pendingError: undefined,
							}),
						};
					}, context);
					notify();
					return;
				}

				// "ignore" -> mark feedback seen & resume watching
				await clearAttention(`dismissed feedback, resuming ${retryPhase}`, retryPhase);
				await runtime.commit(
					() => ({
						status: "running",
						checkpoint: stripUndefined<PRDeliveryCheckpoint>({
							...cp,
							phase: retryPhase,
							humanAutoFixRounds: undefined,
							watermark: markedWm,
							pendingFeedback: undefined,
							pendingDraftReply: undefined,
							pendingError: undefined,
						}),
					}),
					context,
				);
				notify();
			},

			paused: async (task, runtime, context) => {
				const cp = task.state.checkpoint;
				const ctlKey = `ctl-${cp.seq}`;
				const sig = await runtime.readSignal(ControlSignal, ctlKey, context);
				if (sig?.kind !== "value") {
					await runtime.commit(
						() => ({
							status: "sleeping",
							signals: [ControlSignal.key(ctlKey)],
							checkpoint: cp,
						}),
						context,
					);
					return;
				}

				const cmd = sig.value;
				const target: JumpablePhase =
					cmd.command === "jump" && cmd.phase && isValidJumpPhase(cmd.phase)
						? cmd.phase
						: (cp.resumePhase ?? "implement");
				const resetReviewLoop =
					cmd.command === "jump" && (target === "implement" || target === "simplify");
				const resetBotFixLoop =
					cmd.command === "jump" &&
					(target === "implement" ||
						target === "simplify" ||
						target === "open_draft" ||
						target === "bot_review_loop");
				await runtime.commit(async (tx) => {
					const ledger = await tx.doc(FlowLedgerDoc);
					upsertFlowInLedger(ledger, task.input, task.id, runtime.now(), {
						phase: target,
						statusLine: `resumed -> ${target}`,
						...(resetReviewLoop ? { reviewRound: 0 } : {}),
						...(resetBotFixLoop ? { botFixRound: 0 } : {}),
						prNumber: cmd.prNumber ?? cp.prNumber,
						prUrl: cmd.prUrl ?? cp.prUrl,
						controlKey: undefined,
					});
					return {
						status: "running",
						checkpoint: stripUndefined<PRDeliveryCheckpoint>({
							...cp,
							phase: target,
							...(resetReviewLoop ? { reviewRound: 0, lastReviewFeedback: cmd.note } : {}),
							...(resetBotFixLoop ? { botFixRound: 0 } : {}),
							...(cmd.command === "jump" && target === "open_draft" ? { prDescription: undefined } : {}),
							...(cmd.prNumber !== undefined ? { prNumber: cmd.prNumber } : {}),
							...(cmd.prUrl !== undefined ? { prUrl: cmd.prUrl } : {}),
							...(cmd.note !== undefined ? { revisionNote: cmd.note } : {}),
							queuedStep: undefined,
						}),
					};
				}, context);
				notify();
			},

			done: async (task, runtime, context) => {
				const cp = task.state.checkpoint;
				if (task.input.issueNumber && task.input.prConfig.issueStatus.done) {
					try {
						await gateway.setIssueStatus(
							task.input.repo,
							task.input.issueNumber,
							task.input.prConfig.issueStatus.done,
						);
					} catch {
						// non-fatal
					}
				}

				await runtime.commit(async (tx) => {
					const ledger = await tx.doc(FlowLedgerDoc);
					const flow = upsertFlowInLedger(ledger, task.input, task.id, runtime.now(), {
						phase: "done",
						statusLine: `PR #${cp.prNumber ?? "?"} merged`,
						completedAt: runtime.now(),
						activeConversationId: undefined,
						controlKey: undefined,
						gateKey: undefined,
						pendingAttention: undefined,
					});
					const breakdown = formatStepCostBreakdown(flow.stepCosts);
					ledger.pendingNotifications.push({
						id: `done-${task.input.flowId}-${runtime.now()}`,
						flowId: task.input.flowId,
						kind: "done",
						message: `[shepherd:${task.input.flowId}] PR #${cp.prNumber ?? "?"} (${cp.prUrl ?? ""}) is MERGED! Total LLM cost: $${flow.totalCostUsd.toFixed(2)}${breakdown ? ` (${breakdown})` : ""}.`,
						createdAt: runtime.now(),
					});
					return {
						status: "terminal",
						outcome: {
							status: "completed",
							result: {
								flowId: task.input.flowId,
								status: "merged",
								prNumber: cp.prNumber,
								prUrl: cp.prUrl,
							},
						},
					};
				}, context);
				notify();
			},
		};

	const guardedPhases: Record<PRDeliveryCheckpoint["phase"], PhaseFn> = {
		implement: guardPhase("implement", "implement", rawPhases.implement),
		wait_local_slot: guardPhase("wait_local_slot", "implement", rawPhases.wait_local_slot),
		wait_agent: guardPhase("wait_agent", "implement", rawPhases.wait_agent),
		simplify: guardPhase("simplify", "simplify", rawPhases.simplify),
		review: guardPhase("review", "review", rawPhases.review),
		describe_draft: guardPhase("describe_draft", "open_draft", rawPhases.describe_draft),
		open_draft: guardPhase("open_draft", "open_draft", rawPhases.open_draft),
		bot_review_loop: guardPhase("bot_review_loop", "bot_review_loop", rawPhases.bot_review_loop),
		awaiting_ready_ack: guardPhase("awaiting_ready_ack", "awaiting_ready_ack", rawPhases.awaiting_ready_ack),
		ready_for_human: guardPhase("ready_for_human", "ready_for_human", rawPhases.ready_for_human),
		human_review_loop: guardPhase("human_review_loop", "human_review_loop", rawPhases.human_review_loop),
		awaiting_human_decision: guardPhase(
			"awaiting_human_decision",
			"human_review_loop",
			rawPhases.awaiting_human_decision,
		),
		paused: guardPhase("paused", "implement", rawPhases.paused),
		done: guardPhase("done", "human_review_loop", rawPhases.done),
	};

	return defineTask<PRDeliveryInput, PRDeliveryCheckpoint, PRDeliveryResult>({
		name: "pr_flow.delivery",
		version: 1,
		initial: (input) => ({
			phase: input.startPhase,
			seq: 0,
			...(input.prNumber !== undefined ? { prNumber: input.prNumber } : {}),
			...(input.prUrl !== undefined ? { prUrl: input.prUrl } : {}),
			...(input.prNodeId !== undefined ? { prNodeId: input.prNodeId } : {}),
			reviewRound: 0,
			botFixRound: 0,
			watermark: createEmptyWatermark(),
		}),

		phases: guardedPhases,

		abort: async (task, runtime, context) => {
			await runtime.commit(async (tx) => {
				const ledger = await tx.doc(FlowLedgerDoc);
				upsertFlowInLedger(ledger, task.input, task.id, runtime.now(), {
					phase: "aborted",
					statusLine: "aborted",
					completedAt: runtime.now(),
					activeConversationId: undefined,
					controlKey: undefined,
					gateKey: undefined,
					pendingAttention: undefined,
				});
				return {
					status: "terminal",
					outcome: {
						status: "aborted",
						result: {
							flowId: task.input.flowId,
							status: "aborted",
							prNumber: task.state.checkpoint.prNumber,
							prUrl: task.state.checkpoint.prUrl,
						},
					},
				};
			}, context);
			notify();
		},
	});
}

export interface HungToolThresholds {
	/** Minimum tool open duration before a silent hang triggers (default 8m). */
	silentOpenAfterMs?: number;
	/** Minimum output-idle silence duration for a silent hang trigger (default 4m). */
	silentIdleAfterMs?: number;
	/** Minimum tool open duration before alerting even when output is still streaming (default 12m). */
	longOpenAfterMs?: number;
	/** Interval between repeated alerts for the same open tool call (default 5m). */
	repeatEveryMs?: number;
}

export interface HungToolAlert {
	flowId: string;
	callId: string;
	toolName: string;
	argHint?: string;
	elapsedMs: number;
	idleMs: number;
	outputTail?: string;
	reason: "silent_hang" | "long_running";
	alertCount: number;
}

export interface LiveToolTiming {
	elapsedMs: number;
	idleMs: number;
}

const DEFAULT_SILENT_OPEN_AFTER_MS = 8 * 60_000;
const DEFAULT_SILENT_IDLE_AFTER_MS = 4 * 60_000;
const DEFAULT_LONG_OPEN_AFTER_MS = 12 * 60_000;
const DEFAULT_HUNG_REPEAT_MS = 5 * 60_000;

interface TrackedToolSlot {
	startedAt: number;
	lastOutputAt: number;
	outputSig: string;
	lastAlertAt?: number;
	alertCount: number;
}

function toolSlotOutputSignature(slot: { output?: string; droppedBytes?: number; droppedLines?: number }): string {
	const out = slot.output ?? "";
	return `${slot.droppedBytes ?? 0}:${slot.droppedLines ?? 0}:${out.length}:${out.slice(-120)}`;
}

function formatCompactDur(ms: number): string {
	const secs = Math.max(0, Math.floor(ms / 1_000));
	if (secs < 60) return `${secs}s`;
	const mins = Math.floor(secs / 60);
	if (mins < 60) return `${mins}m`;
	const hrs = Math.floor(mins / 60);
	const remM = mins % 60;
	return remM > 0 ? `${hrs}h${remM}m` : `${hrs}h`;
}

/**
 * Tracks live open tool durations and output-idle time (`lastOutputAt`) per running tool call,
 * and emits repeating hung-tool alerts so deadlocked build/test JVMs never go silent.
 */
export class ToolProgressTracker {
	readonly #slots = new Map<string, TrackedToolSlot>();

	observe(
		flowId: string,
		tools: ReadonlyArray<{
			callId: string;
			name: string;
			status: string;
			output?: string;
			droppedBytes?: number;
			droppedLines?: number;
		}>,
		now: number,
	): Map<string, LiveToolTiming> {
		const activeKeys = new Set<string>();
		const timings = new Map<string, LiveToolTiming>();

		for (const slot of tools) {
			if (slot.status === "done") continue;
			const key = `${flowId}:${slot.callId}`;
			activeKeys.add(key);
			const sig = toolSlotOutputSignature(slot);
			let rec = this.#slots.get(key);
			if (!rec) {
				rec = { startedAt: now, lastOutputAt: now, outputSig: sig, alertCount: 0 };
				this.#slots.set(key, rec);
			} else if (rec.outputSig !== sig) {
				rec.outputSig = sig;
				rec.lastOutputAt = now;
			}
			timings.set(slot.callId, {
				elapsedMs: Math.max(0, now - rec.startedAt),
				idleMs: Math.max(0, now - rec.lastOutputAt),
			});
		}

		const prefix = `${flowId}:`;
		for (const key of this.#slots.keys()) {
			if (key.startsWith(prefix) && !activeKeys.has(key)) {
				this.#slots.delete(key);
			}
		}
		return timings;
	}

	collectHungAlerts(
		flowId: string,
		tools: ReadonlyArray<{
			callId: string;
			name: string;
			status: string;
			output?: string;
		}>,
		callArgs: ReadonlyMap<string, string>,
		now: number,
		thresholds: HungToolThresholds = {},
	): HungToolAlert[] {
		const silentOpenAfterMs = thresholds.silentOpenAfterMs ?? DEFAULT_SILENT_OPEN_AFTER_MS;
		const silentIdleAfterMs = thresholds.silentIdleAfterMs ?? DEFAULT_SILENT_IDLE_AFTER_MS;
		const longOpenAfterMs = thresholds.longOpenAfterMs ?? DEFAULT_LONG_OPEN_AFTER_MS;
		const repeatEveryMs = thresholds.repeatEveryMs ?? DEFAULT_HUNG_REPEAT_MS;

		const alerts: HungToolAlert[] = [];
		for (const slot of tools) {
			// Ignore parked tools (e.g. ask_coordinator sleeping for Coordinator reply)
			if (slot.status !== "running") continue;
			const rec = this.#slots.get(`${flowId}:${slot.callId}`);
			if (!rec) continue;
			const elapsedMs = Math.max(0, now - rec.startedAt);
			const idleMs = Math.max(0, now - rec.lastOutputAt);

			let reason: "silent_hang" | "long_running" | undefined;
			if (elapsedMs >= silentOpenAfterMs && idleMs >= silentIdleAfterMs) {
				reason = "silent_hang";
			} else if (elapsedMs >= longOpenAfterMs) {
				reason = "long_running";
			}
			if (!reason) continue;

			if (rec.lastAlertAt !== undefined && now - rec.lastAlertAt < repeatEveryMs) {
				continue;
			}
			rec.lastAlertAt = now;
			rec.alertCount += 1;
			const argHint = callArgs.get(slot.callId);
			const outputTail = extractLastNonEmptyLine(slot.output);
			alerts.push({
				flowId,
				callId: slot.callId,
				toolName: slot.name,
				...(argHint ? { argHint } : {}),
				elapsedMs,
				idleMs,
				...(outputTail ? { outputTail } : {}),
				reason,
				alertCount: rec.alertCount,
			});
		}
		return alerts;
	}

	pruneFlow(flowId: string): void {
		const prefix = `${flowId}:`;
		for (const key of this.#slots.keys()) {
			if (key.startsWith(prefix)) this.#slots.delete(key);
		}
	}
}

export interface LiveFlowActivity {
	flowId: string;
	conversationId: number;
	turns: number;
	liveCostUsd: number;
	state: "thinking" | "generating" | "tools" | "retrying" | "compacting" | "idle";
	summary: string;
	toolOutputTail?: string;
	streamingSnippet?: string;
	hungAlerts?: HungToolAlert[];
	activeTools: Array<{
		callId?: string;
		name: string;
		status: string;
		argHint?: string;
		outputTail?: string;
		elapsedMs?: number;
		idleMs?: number;
	}>;
}

function summarizeToolArgs(name: string, args: unknown): string | undefined {
	if (!args || typeof args !== "object") return undefined;
	const rec = args as Record<string, unknown>;
	if (name === "bash" && typeof rec.command === "string") {
		return rec.command.replace(/\s+/g, " ").trim().slice(0, 80);
	}
	if ((name === "read" || name === "edit" || name === "write") && typeof rec.path === "string") {
		const p = rec.path.trim();
		const parts = p.split("/");
		return parts.length > 2 ? parts.slice(-2).join("/") : p;
	}
	if (name === "ask_coordinator" && typeof rec.question === "string") {
		return rec.question.replace(/\s+/g, " ").trim().slice(0, 70);
	}
	for (const v of Object.values(rec)) {
		if (typeof v === "string" && v.trim()) {
			return v.replace(/\s+/g, " ").trim().slice(0, 60);
		}
	}
	return undefined;
}

function extractLastNonEmptyLine(text: string | undefined, maxLen = 110): string | undefined {
	if (!text) return undefined;
	const lines = text
		.split(/\r?\n/)
		.map((l) => l.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "").trim())
		.filter(Boolean);
	const last = lines.at(-1);
	return last ? last.slice(0, maxLen) : undefined;
}

function extractCallArgMap(entries: readonly { model?: readonly unknown[] }[]): Map<string, string> {
	const map = new Map<string, string>();
	for (const entry of entries) {
		const msg = entry.model?.[0] as { role?: string; content?: unknown } | undefined;
		if (msg?.role !== "assistant" || !Array.isArray(msg.content)) continue;
		for (const block of msg.content as Array<{ type?: string; id?: string; name?: string; arguments?: unknown }>) {
			if (block.type === "toolCall" && block.id && block.name) {
				const hint = summarizeToolArgs(block.name, block.arguments);
				if (hint) map.set(block.id, hint);
			}
		}
	}
	return map;
}

export function deriveLiveActivity(params: {
	flowId: string;
	conversationId: number;
	live: Readonly<LiveState> | undefined;
	usageCostUsd: number;
	callArgs: ReadonlyMap<string, string>;
	toolTimings?: ReadonlyMap<string, LiveToolTiming>;
	hungAlerts?: HungToolAlert[];
}): LiveFlowActivity {
	const { flowId, conversationId, live, usageCostUsd, callArgs, toolTimings, hungAlerts } = params;
	const turns = live?.run?.turns ?? 0;

	if (live?.compactions && live.compactions.length > 0) {
		return {
			flowId,
			conversationId,
			turns,
			liveCostUsd: usageCostUsd,
			state: "compacting",
			summary: "compacting context…",
			activeTools: [],
		};
	}

	if (live?.tools && live.tools.length > 0) {
		const activeTools = live.tools.map((slot) => {
			const argHint = callArgs.get(slot.callId);
			const outputTail = extractLastNonEmptyLine(slot.output);
			const timing = toolTimings?.get(slot.callId);
			return {
				callId: slot.callId,
				name: slot.name,
				status: slot.status,
				...(argHint ? { argHint } : {}),
				...(outputTail ? { outputTail } : {}),
				...(timing ? { elapsedMs: timing.elapsedMs, idleMs: timing.idleMs } : {}),
			};
		});
		const running = activeTools.filter((t) => t.status === "running" || t.status === "sleeping" || t.status === "pending");
		const focus = running.length > 0 ? running : activeTools;
		const summary = focus
			.slice(0, 3)
			.map((t) => {
				const arg = t.argHint ? `(${t.argHint})` : "";
				if (t.status === "sleeping") return `${t.name}${arg} [parked]`;
				if (t.status === "running" && t.elapsedMs !== undefined && t.elapsedMs >= 30_000) {
					const idleMs = t.idleMs ?? 0;
					const idleTag =
						idleMs >= 60_000
							? `quiet ${formatCompactDur(idleMs)}`
							: idleMs >= 5_000
								? `out ${formatCompactDur(idleMs)} ago`
								: "active";
					return `${t.name}${arg} [${formatCompactDur(t.elapsedMs)} · ${idleTag}]`;
				}
				return `${t.name}${arg}`;
			})
			.join(", ");
		const tail = focus.find((t) => t.outputTail)?.outputTail;
		return {
			flowId,
			conversationId,
			turns,
			liveCostUsd: usageCostUsd,
			state: "tools",
			summary: summary || "running tools…",
			...(tail ? { toolOutputTail: tail } : {}),
			...(hungAlerts && hungAlerts.length > 0 ? { hungAlerts } : {}),
			activeTools,
		};
	}

	if (live?.generation?.retry) {
		return {
			flowId,
			conversationId,
			turns,
			liveCostUsd: usageCostUsd,
			state: "retrying",
			summary: `retrying (attempt ${live.generation.attempt}): ${live.generation.retry.error.slice(0, 60)}`,
			activeTools: [],
		};
	}

	if (live?.generation) {
		const content = (live.generation.message as AssistantMessage | undefined)?.content;
		let textSnippet = "";
		let hasThinking = false;
		if (Array.isArray(content)) {
			for (const b of content as Array<{ type?: string; text?: string; thinking?: string }>) {
				if (b.type === "text" && b.text) textSnippet += b.text;
				if (b.type === "thinking" && b.thinking) hasThinking = true;
			}
		}
		const clean = textSnippet.replace(/\s+/g, " ").trim();
		if (clean) {
			const tail = clean.length > 72 ? `…${clean.slice(-72)}` : clean;
			return {
				flowId,
				conversationId,
				turns,
				liveCostUsd: usageCostUsd,
				state: "generating",
				summary: `generating: "${tail}"`,
				streamingSnippet: clean.slice(-400),
				activeTools: [],
			};
		}
		return {
			flowId,
			conversationId,
			turns,
			liveCostUsd: usageCostUsd,
			state: "thinking",
			summary: hasThinking ? "thinking…" : "calling model…",
			activeTools: [],
		};
	}

	return {
		flowId,
		conversationId,
		turns,
		liveCostUsd: usageCostUsd,
		state: "idle",
		summary: "working…",
		activeTools: [],
	};
}

/**
 * In-process durable engine wrapping one `@earendil-works/pi-durable` Harness.
 * Cleanly opens/resumes from SQLite, enforces single-writer PID locking when
 * backed by a file, and exposes typed control methods for the Pi extension.
 */
export class PrFlowEngine {
	readonly harness: Harness;
	readonly #deliveryTask: ReturnType<typeof createPRDeliveryTask>;
	readonly #callbacks: EngineCallbacks;
	readonly #lockPath?: string;
	readonly #toolTracker = new ToolProgressTracker();
	readonly #now: () => number;
	#closed = false;

	private constructor(
		harness: Harness,
		deliveryTask: ReturnType<typeof createPRDeliveryTask>,
		callbacks: EngineCallbacks,
		lockPath?: string,
		now?: () => number,
	) {
		this.harness = harness;
		this.#deliveryTask = deliveryTask;
		this.#callbacks = callbacks;
		this.#lockPath = lockPath;
		this.#now = now ?? (() => Date.now());
	}

	static async open(
		options: PrFlowEngineOptions & { projectRoot: string; lockPath?: string; startScheduling?: boolean },
	): Promise<PrFlowEngine> {
		const callbacks = options.callbacks ?? {};
		const gateway = options.gateway ?? createGitHubGateway();

		let engineRef: PrFlowEngine | undefined;
		const notify = () => {
			if (!engineRef || engineRef.#closed) return;
			void engineRef.snapshotLedger().then((ledger) => {
				callbacks.onLedgerUpdated?.(ledger);
			});
		};

		const { writerToolsExt, readOnlyToolsExt } = createFlowToolExtensions(
			options.defaultBashTimeoutSec ?? DEFAULT_BASH_TIMEOUT_SEC,
		);
		const contextExt = buildContextSections(options.projectRoot, options.configuredEnvKeys);
		const coordExt = createAskCoordinatorExtension(
			notify,
			options.maxConcurrentLocalSteps,
			options.localSlotPollMs,
		);
		const deliveryTask = createPRDeliveryTask({
			gateway,
			writerToolsExt,
			readOnlyToolsExt,
			contextExt,
			coordExt,
			notify,
			getCiStats: callbacks.getCiStats,
			onCiStatsUpdated: callbacks.onCiStatsUpdated,
			maxConcurrentLocalSteps: options.maxConcurrentLocalSteps,
			localSlotPollMs: options.localSlotPollMs,
		});
		const workflowExt = defineExtension({
			name: "pr-flow-workflow",
			tasks: [deliveryTask],
		});

		const registry = createRegistry();
		registry.install(writerToolsExt);
		registry.install(readOnlyToolsExt);
		registry.install(contextExt);
		registry.install(coordExt);
		registry.install(workflowExt);

		const harness = await Harness.open(
			options.storage,
			{
				models: options.models,
				registry,
				...(options.now ? { now: options.now } : {}),
				env: ({ cwd }) =>
					new NodeExecutionEnv({
						cwd: cwd ?? options.projectRoot,
						...(options.shellEnv ? { shellEnv: options.shellEnv } : {}),
					}),
				settings: {
					compaction: {
						enabled: true,
						reserveTokens: 32_768,
						keepRecentTokens: 20_000,
						backgroundTokens: 65_536,
						modelOverrides: {
							"github-copilot/gpt-6.3-astra": {
								reserveTokens: 525_000,
								backgroundTokens: 100_000,
							},
						},
					},
					retry: {
						enabled: true,
						maxRetries: 3,
						baseDelayMs: 2_000,
					},
				},
				onReport: (info) => {
					const errMsg = formatErrorMessage(info.error);
					callbacks.onReportError?.(`${info.kind}: ${errMsg}`);
					if (info.kind === "task_faulted" && engineRef && !engineRef.#closed) {
						void engineRef.reconcileFaultedFlows(errMsg);
					}
				},
			},
			BACKGROUND_CONTEXT,
		);

		await harness.root(BACKGROUND_CONTEXT);
		const engine = new PrFlowEngine(harness, deliveryTask, callbacks, options.lockPath, options.now);
		engineRef = engine;
		await engine.reconcileFaultedFlows();

		if (options.startScheduling) {
			harness.resume();
		}
		return engine;
	}

	static async openSqlite(params: {
		dbPath: string;
		lockPath: string;
		projectRoot: string;
		models: Models | (() => Models);
		gateway?: GitHubGateway;
		callbacks?: EngineCallbacks;
		shellEnv?: NodeJS.ProcessEnv;
		configuredEnvKeys?: readonly string[];
		maxConcurrentLocalSteps?: number;
		localSlotPollMs?: number;
		defaultBashTimeoutSec?: number;
		startScheduling?: boolean;
	}): Promise<PrFlowEngine> {
		fs.mkdirSync(path.dirname(params.dbPath), { recursive: true });
		acquirePidLock(params.lockPath);
		try {
			const storage = await openNodeSqliteStorage(params.dbPath);
			return await PrFlowEngine.open({
				storage,
				projectRoot: params.projectRoot,
				lockPath: params.lockPath,
				models: params.models,
				gateway: params.gateway,
				callbacks: params.callbacks,
				...(params.shellEnv ? { shellEnv: params.shellEnv } : {}),
				...(params.configuredEnvKeys ? { configuredEnvKeys: params.configuredEnvKeys } : {}),
				...(params.maxConcurrentLocalSteps !== undefined
					? { maxConcurrentLocalSteps: params.maxConcurrentLocalSteps }
					: {}),
				...(params.localSlotPollMs !== undefined ? { localSlotPollMs: params.localSlotPollMs } : {}),
				...(params.defaultBashTimeoutSec !== undefined
					? { defaultBashTimeoutSec: params.defaultBashTimeoutSec }
					: {}),
				startScheduling: params.startScheduling,
			});
		} catch (err) {
			releasePidLock(params.lockPath);
			throw err;
		}
	}

	resumeScheduling(): void {
		if (!this.#closed) this.harness.resume();
	}

	/**
	 * Reconcile `FlowLedgerDoc` against actual `pi-durable` task states so any task that
	 * already terminated/faulted (e.g. from an earlier crash or pre-fix transient error)
	 * never lingers as a silent zombie in `pr_flow status`.
	 */
	async reconcileFaultedFlows(reportReason?: string): Promise<number> {
		if (this.#closed) return 0;
		const ledger = await this.snapshotLedger();
		const activeFlows = Object.values(ledger.flows).filter((f) => !TERMINAL_FLOW_PHASES.has(f.phase));
		if (activeFlows.length === 0) return 0;

		const dead: Array<{ flow: FlowSummaryRecord; nextPhase: "faulted" | "aborted" | "done"; reason: string }> = [];
		for (const flow of activeFlows) {
			const rec = await this.harness.getTask(flow.taskId as TaskId, BACKGROUND_CONTEXT);
			if (!rec) {
				dead.push({ flow, nextPhase: "faulted", reason: "underlying durable task missing" });
				continue;
			}
			if (rec.state.status === "terminal") {
				const outcome = rec.state.outcome as { status?: string; reason?: string; error?: unknown } | undefined;
				const outcomeStatus = outcome?.status ?? "faulted";
				if (outcomeStatus === "completed") {
					dead.push({ flow, nextPhase: "done", reason: "task completed" });
				} else if (outcomeStatus === "aborted") {
					dead.push({ flow, nextPhase: "aborted", reason: outcome?.reason ?? "task aborted" });
				} else {
					const errDetail =
						outcome?.error !== undefined
							? formatErrorMessage(outcome.error)
							: outcome?.reason || reportReason || "unexpected task fault";
					dead.push({ flow, nextPhase: "faulted", reason: errDetail });
				}
			}
		}

		if (dead.length === 0) return 0;
		const root = await this.harness.root(BACKGROUND_CONTEXT);
		const now = Date.now();
		await root.commit(async (tx) => {
			const doc = await tx.doc(FlowLedgerDoc);
			for (const item of dead) {
				const f = doc.flows[item.flow.flowId];
				if (!f || TERMINAL_FLOW_PHASES.has(f.phase)) continue;
				const prevPhase = f.phase;
				const shortReason = item.reason.replace(/\s+/g, " ").trim().slice(0, 180);
				f.phase = item.nextPhase;
				f.statusLine =
					item.nextPhase === "faulted"
						? `faulted in ${prevPhase}: ${shortReason}`
						: item.nextPhase === "aborted"
							? `aborted (${shortReason})`
							: `PR #${f.prNumber ?? "?"} merged`;
				delete f.activeConversationId;
				delete f.waitingForLocalSlot;
				delete f.controlKey;
				delete f.gateKey;
				f.completedAt = now;
				f.updatedAt = now;

				if (item.nextPhase === "faulted") {
					const notifId = `faulted-${f.flowId}-${f.taskId}`;
					f.pendingAttention = {
						id: notifId,
						kind: "stuck_or_failed",
						flowId: f.flowId,
						phase: "faulted",
						summary: `Task #${f.taskId} faulted during \`${prevPhase}\`: ${shortReason}`,
						askedAt: now,
					};
					if (!doc.pendingNotifications.some((n) => n.id === notifId)) {
						doc.pendingNotifications.push({
							id: notifId,
							flowId: f.flowId,
							kind: "error",
							message: [
								`[shepherd:${f.flowId}] Durable task #${f.taskId}${f.prNumber ? ` (PR #${f.prNumber})` : ""} faulted during \`${prevPhase}\`: ${shortReason}`,
								`You can re-attach cleanly with \`shepherd({ action: "start", worktree: "${f.worktree}", branch: "${f.branch}", baseBranch: "${f.baseBranch}", title: "${f.title.replace(/"/g, '\\"')}", task: "...", startPhase: "${f.prNumber ? "bot_review_loop" : "implement"}"${f.prNumber ? `, prNumber: ${f.prNumber}` : ""} })\`.`,
							].join("\n"),
							createdAt: now,
						});
					}
				} else {
					delete f.pendingAttention;
				}
			}
		}, BACKGROUND_CONTEXT);

		this.#callbacks.onLedgerUpdated?.(await this.snapshotLedger());
		return dead.length;
	}

	async startFlow(input: PRDeliveryInput): Promise<FlowSummaryRecord> {
		const root = await this.harness.root(BACKGROUND_CONTEXT);
		await this.reconcileFaultedFlows();
		const existing = await this.snapshotLedger();
		if (existing.flows[input.flowId] && !TERMINAL_FLOW_PHASES.has(existing.flows[input.flowId]!.phase)) {
			throw new Error(`Flow "${input.flowId}" is already active in phase ${existing.flows[input.flowId]!.phase}`);
		}

		// Guard against two concurrent active flows targeting the same worktree
		const canonicalWt = path.resolve(input.worktree);
		for (const f of Object.values(existing.flows)) {
			if (
				!TERMINAL_FLOW_PHASES.has(f.phase) &&
				path.resolve(f.worktree) === canonicalWt
			) {
				throw new Error(
					`Worktree "${input.worktree}" is already owned by active flow "${f.flowId}" (${f.phase}). Pause or abort it first.`,
				);
			}
		}

		const safeInput = stripUndefined(input);
		const record = await root.commit(async (tx) => {
			const taskId = await tx.createTask(this.#deliveryTask, safeInput, {
				ownership: { kind: "conversation" },
			});
			const ledger = await tx.doc(FlowLedgerDoc);
			return upsertFlowInLedger(ledger, safeInput, taskId, Date.now(), {
				taskId: Number(taskId),
				phase: safeInput.startPhase,
				statusLine: `starting (${safeInput.startPhase})`,
				...(safeInput.prNumber !== undefined ? { prNumber: safeInput.prNumber } : {}),
				...(safeInput.prUrl !== undefined ? { prUrl: safeInput.prUrl } : {}),
				activeConversationId: undefined,
				waitingForLocalSlot: undefined,
				controlKey: undefined,
				gateKey: undefined,
				pendingAttention: undefined,
				completedAt: undefined,
			});
		}, BACKGROUND_CONTEXT);

		this.harness.resume();
		this.#callbacks.onLedgerUpdated?.(await this.snapshotLedger());
		return record;
	}

	async replyFlow(params: {
		flowId: string;
		message?: string;
		decision?: GateDecisionValue["decision"];
		reviewers?: string[];
	}): Promise<string> {
		const ledger = await this.snapshotLedger();
		const flow = ledger.flows[params.flowId];
		if (!flow) throw new Error(`Unknown flow "${params.flowId}"`);

		// Case 1: parked sub-agent `ask_coordinator` tool call
		if (flow.pendingAttention?.kind === "ask_coordinator" && flow.pendingAttention.targetTaskId !== undefined) {
			const answer = params.message?.trim();
			if (!answer) throw new Error("A reply message is required to answer ask_coordinator");
			const res = await this.harness.signal(
				flow.pendingAttention.targetTaskId as TaskId,
				HelpAnswerSignal,
				"answer",
				{ answer },
				BACKGROUND_CONTEXT,
			);
			return `Delivered answer to sub-agent (${res})`;
		}

		// Case 2: parked gate (`awaiting_ready_ack` or `awaiting_human_decision`)
		if (flow.gateKey) {
			const decision: GateDecisionValue["decision"] =
				params.decision ??
				(flow.phase === "awaiting_ready_ack" ? "approve" : params.message ? "reply" : "approve");
			const res = await this.harness.signal(
				flow.taskId as TaskId,
				GateDecisionSignal,
				flow.gateKey,
				{
					decision,
					...(params.message ? { message: params.message } : {}),
					...(params.reviewers ? { reviewers: params.reviewers } : {}),
				},
				BACKGROUND_CONTEXT,
			);
			return `Delivered gate decision "${decision}" (${res})`;
		}

		throw new Error(`Flow "${params.flowId}" is not waiting for a reply (phase: ${flow.phase})`);
	}

	async controlFlow(params: {
		flowId: string;
		command: "pause" | "resume" | "jump" | "abort";
		phase?: string;
		prNumber?: number;
		prUrl?: string;
		note?: string;
	}): Promise<string> {
		const ledger = await this.snapshotLedger();
		const flow = ledger.flows[params.flowId];
		if (!flow) throw new Error(`Unknown flow "${params.flowId}"`);

		if (params.command === "abort") {
			const res = await this.harness.abortTask(flow.taskId as TaskId, BACKGROUND_CONTEXT);
			return `Abort requested (${res})`;
		}

		if (params.command === "jump") {
			if (!params.phase || !isValidJumpPhase(params.phase)) {
				throw new Error(`Invalid jump phase "${params.phase ?? ""}"`);
			}
		}

		if (!flow.controlKey) {
			throw new Error(
				`Flow "${params.flowId}" is currently in a short deterministic transition (${flow.phase}); try again in a moment.`,
			);
		}

		const res = await this.harness.signal(
			flow.taskId as TaskId,
			ControlSignal,
			flow.controlKey,
			{
				command: params.command,
				...(params.phase ? { phase: params.phase } : {}),
				...(params.prNumber !== undefined ? { prNumber: params.prNumber } : {}),
				...(params.prUrl ? { prUrl: params.prUrl } : {}),
				...(params.note ? { note: params.note } : {}),
			},
			BACKGROUND_CONTEXT,
		);
		return `Control "${params.command}" delivered (${res})`;
	}

	async snapshotLedger(): Promise<FlowLedgerState> {
		const snap = await this.harness.snapshot(FlowLedgerDoc, BACKGROUND_CONTEXT);
		return snap ? (JSON.parse(JSON.stringify(snap)) as FlowLedgerState) : { flows: {}, pendingNotifications: [] };
	}

	async takeNextUndeliveredNotification(): Promise<{ id: string; flowId: string; kind: string; message: string } | undefined> {
		const ledger = await this.snapshotLedger();
		const next = ledger.pendingNotifications.find((n) => n.deliveredAt === undefined);
		if (!next) return undefined;
		await this.harness.commit(async (tx) => {
			const doc = await tx.doc(FlowLedgerDoc);
			const target = doc.pendingNotifications.find((n) => n.id === next.id);
			if (target && target.deliveredAt === undefined) {
				target.deliveredAt = Date.now();
			}
			// Keep ledger tidy: drop delivered notifications older than 25 entries
			if (doc.pendingNotifications.length > 40) {
				const delivered = doc.pendingNotifications.filter((n) => n.deliveredAt !== undefined);
				if (delivered.length > 20) {
					const dropIds = new Set(delivered.slice(0, delivered.length - 20).map((n) => n.id));
					doc.pendingNotifications = doc.pendingNotifications.filter((n) => !dropIds.has(n.id));
				}
			}
		}, BACKGROUND_CONTEXT);
		return next;
	}

	async getLiveFlowActivity(
		flowId: string,
		options?: { collectAlerts?: boolean; hungThresholds?: HungToolThresholds },
	): Promise<LiveFlowActivity | undefined> {
		if (this.#closed) return undefined;
		const ledger = await this.snapshotLedger();
		const flow = ledger.flows[flowId];
		const convId = flow?.activeConversationId;
		if (!flow || convId === undefined) {
			this.#toolTracker.pruneFlow(flowId);
			return undefined;
		}

		const [live, usage, conv] = await Promise.all([
			this.harness.snapshot(LiveDoc, convId as ConversationId, BACKGROUND_CONTEXT),
			this.harness.snapshot(UsageDoc, convId as ConversationId, BACKGROUND_CONTEXT),
			this.harness.conversation(convId as ConversationId, BACKGROUND_CONTEXT),
		]);
		let callArgs = new Map<string, string>();
		if (conv && live?.tools && live.tools.length > 0) {
			const recent = await conv.entries({}, 6, undefined, BACKGROUND_CONTEXT);
			callArgs = extractCallArgMap(recent.items);
		}
		const now = this.#now();
		const tools = live?.tools ?? [];
		const toolTimings = this.#toolTracker.observe(flowId, tools, now);
		const hungAlerts = options?.collectAlerts
			? this.#toolTracker.collectHungAlerts(flowId, tools, callArgs, now, options.hungThresholds)
			: undefined;
		return deriveLiveActivity({
			flowId,
			conversationId: convId,
			live,
			usageCostUsd: sumUsageCost(usage),
			callArgs,
			toolTimings,
			hungAlerts,
		});
	}

	async inspectRecentConversation(flowId: string, limit = 16): Promise<string[]> {
		const ledger = await this.snapshotLedger();
		const flow = ledger.flows[flowId];
		const convId = flow?.activeConversationId ?? flow?.lastConversationId;
		if (!flow || convId === undefined) return [];
		const conv = await this.harness.conversation(convId as ConversationId, BACKGROUND_CONTEXT);
		if (!conv) return [];
		const page = await conv.entries({}, limit, undefined, BACKGROUND_CONTEXT);
		const lines: string[] = [];
		for (const entry of [...page.items].reverse()) {
			const msg = entry.model?.[0] as { role?: string; content?: unknown; toolName?: string; isError?: boolean } | undefined;
			if (!msg) continue;
			const role = msg.role ?? entry.kind;
			if (role === "toolResult") {
				const raw = Array.isArray(msg.content)
					? (msg.content as Array<{ type?: string; text?: string }>)
							.filter((b) => b.type === "text" && b.text)
							.map((b) => b.text!)
							.join(" ")
					: typeof msg.content === "string"
						? msg.content
						: "";
				const preview = raw.replace(/\s+/g, " ").trim().slice(0, 140);
				const tag = msg.isError ? "ERR" : "ok";
				lines.push(`  <- ${msg.toolName ?? "tool"} [${tag}] ${preview}`);
				continue;
			}
			let text = "";
			if (typeof msg.content === "string") {
				text = msg.content;
			} else if (Array.isArray(msg.content)) {
				text = (msg.content as Array<{ type?: string; text?: string; name?: string; arguments?: unknown }>)
					.map((b) => {
						if (b.type === "text") return b.text ?? "";
						if (b.type === "toolCall" && b.name) {
							const hint = summarizeToolArgs(b.name, b.arguments);
							return `[${b.name}${hint ? `(${hint})` : ""}]`;
						}
						return "";
					})
					.filter(Boolean)
					.join(" ");
			}
			if (text.trim()) {
				lines.push(`[${role}] ${text.replace(/\s+/g, " ").trim().slice(0, 240)}`);
			}
		}
		return lines;
	}

	async close(): Promise<void> {
		if (this.#closed) return;
		this.#closed = true;
		try {
			await this.harness.close(BACKGROUND_CONTEXT);
		} finally {
			if (this.#lockPath) releasePidLock(this.#lockPath);
		}
	}
}

export { acquirePidLock, releasePidLock };
