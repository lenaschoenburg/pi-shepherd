import { randomUUID } from "node:crypto";
import { MAX_FLAKE_RERUNS_PER_SHA, publishWriter, rerunFailures } from "./executor.ts";
import { admitLocalSlot, type HostLocalSlots } from "./local-slots.ts";
import { StepDoc } from "./tools.ts";
import { markItemsSeen } from "../feedback.ts";
import { prFacts, reviewFacts } from "../pr-status.ts";
import { classifyChecks, summarizeCheckState, toCheckSnapshot } from "../checks.ts";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { Context } from "@earendil-works/chord/context";
import { AssistantEntry, SubmissionSettled, UsageDoc, configure, defineTask, type ConversationId, type Extension, type TaskId, type TaskRuntime } from "@earendil-works/pi-durable";
import { acknowledge, admitStep, checkPublicGate, draftPlan, readyPlan, ciWait, copilotAction, gateDecision, lifecycle, recoveryPhase, retryWatermark, validateControl } from "./policy.ts";
import {
	createEmptyCiTimingStats,
	estimateCiEta,
	estimateMergeQueueEta,
	formatEta,
	recordSnapshotObservations,
} from "../ci-eta.ts";
import { scalePollDelayForRateLimit } from "../github.ts";
import type { CiTimingStats, IgnoreCheckRule, PrSummary } from "../types.ts";
import { hasShepherdConfig } from "../store.ts";
import { loadProjectFlowConfig } from "./config.ts";
import {
	composePrBody,
	detectNoIssueOptOutLine,
	extractWorkflowRunId,
	type GitHubGateway,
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
} from "./prompts.ts";
import {
	parseBotFixVerdict,
	parseCiTriageVerdict,
	parseRefreshDescriptionVerdict,
	parseReviewVerdict,
	parseSimplifyVerdict,
	parseTriageVerdict,
	sanitizePrDescription,
} from "./verdicts.ts";
import {
	ControlSignal,
	NativeResult,
	FlowLedgerDoc,
	GateDecisionSignal,
	createEmptyWatermark,
	isValidJumpPhase,
	parseModelSpec,
	toModelRef,
	type BotWatermark,
	type ControlSignalValue,
	type FlowLedgerState,
	type FlowStepCost,
	type FlowSummaryRecord,
	type QueuedAgentStep,
	type HumanFeedbackItem,
	type JumpablePhase,
	type PRDeliveryCheckpoint,
	type PRDeliveryInput,
	type PRDeliveryResult,
	type PendingAttention,
} from "./types.ts";

/** Heavy write/build steps serialized by `maxConcurrentLocalSteps`. Read-only steps (`review`, `describe_*`, `ci_triage`, `human_triage`) run freely in parallel. */
export const LOCAL_BUILD_STEPS = new Set<string>([
	"implement",
	"simplify",
	"bot_fix",
	"revise",
	"human_fix",
]);

export function isFlowHoldingLocalSlot(f: FlowSummaryRecord): boolean {
	return (
		(f.activeConversationId !== undefined || !!f.nativeStep) &&
		LOCAL_BUILD_STEPS.has(f.phase) &&
		!f.pendingAttention &&
		!f.waitingForLocalSlot
	);
}

const INFRA_FLAKE_CONCLUSIONS = new Set<string>(["TIMED_OUT", "STARTUP_FAILURE"]);
const MAX_CONSECUTIVE_POLL_ERRORS = 12;
const MAX_POLL_BACKOFF_MS = 5 * 60_000;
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

function makeFlowTag(flowId: string, phase: string): string {
	return `[pr-flow:${flowId}:${phase}]`;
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

export function sumUsageCost(usage: { models?: Record<string, { cost?: { total?: number } }> } | undefined): number {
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

export function stripUndefined<T>(value: T): T {
	return JSON.parse(JSON.stringify(value)) as T;
}

export function upsertFlowInLedger(
	ledger: FlowLedgerState,
	input: PRDeliveryInput,
	taskId: TaskId<PRDeliveryResult>,
	now: number,
	patch: Partial<FlowSummaryRecord>,
): FlowSummaryRecord {
	const existing = ledger.flows[input.flowId];
	const base: FlowSummaryRecord = existing?.taskId === Number(taskId) ? existing : {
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
	const merged = stripUndefined({ ...base, ...clearSlotWait, ...(patch.phase ? { reviewState: undefined, ciWaitAttempt: undefined, nativeStep: undefined } : {}), ...patch, updatedAt: now });
	ledger.flows[input.flowId] = merged;
	return merged;
}


function effectiveInput(input: PRDeliveryInput, cp: PRDeliveryCheckpoint): PRDeliveryInput {
	return cp.baseBranch && cp.baseBranch !== input.baseBranch
		? { ...input, baseBranch: cp.baseBranch }
		: input;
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
 * Legacy steps park on SubmissionSettled; native steps wait on a session-bound NativeResult.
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
	onPrPolled?: (pr: PrSummary) => void;
	maxConcurrentLocalSteps?: number;
	localSlotPollMs?: number;
	localSlots?: HostLocalSlots;
}) {
	const { gateway, writerToolsExt, readOnlyToolsExt, contextExt, coordExt, notify, getCiStats, onPrPolled, localSlots } = params;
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


	function publishPrStatus(
		snapshot: PrSnapshot,
		input: PRDeliveryInput,
		ignoreChecks: readonly IgnoreCheckRule[],
		now: number,
	): { ciEtaTag: string; mqTag: string } {
		if (!getCiStats && !onPrPolled) return { ciEtaTag: "", mqTag: "" };
		const stats = getCiStats?.() ?? createEmptyCiTimingStats();
		const checkSnaps = snapshot.checks.map(toCheckSnapshot);
		const isStacked = snapshot.baseRefName !== input.defaultBranch;
		recordSnapshotObservations(stats, { ...snapshot, checks: checkSnaps }, now, ignoreChecks, isStacked);
		const checks = classifyChecks(checkSnaps, { ...snapshot, isStacked, ignoreChecks });
		const ciEta = estimateCiEta(stats, snapshot.headRefOid, checkSnaps, {
			now,
			baseRefName: snapshot.baseRefName,
			isStacked,
			ignoreChecks,
		});
		const ciEtaTag = ciEta ? ` · ${formatEta(ciEta, now)}` : "";
		const mqEta = snapshot.inMergeQueue
			? estimateMergeQueueEta(stats, input.repo, snapshot.baseRefName, snapshot.mergeQueueEntry, {
					now,
					isStacked,
					ignoreChecks,
				})
			: undefined;
		onPrPolled?.({
			repo: input.repo, number: snapshot.number, title: snapshot.title, url: snapshot.url,
			headRefName: snapshot.headRefName, baseRefName: snapshot.baseRefName, isDraft: snapshot.isDraft,
			checkState: summarizeCheckState(checks), ciEta: checks.pendingCount ? ciEta : undefined,
			reviewDecision: snapshot.reviewDecision ?? null, conflicting: snapshot.mergeable === "CONFLICTING",
			inMergeQueue: snapshot.inMergeQueue, mergeQueuePosition: snapshot.mergeQueueEntry?.position,
			mergeQueueEnqueuedAt: snapshot.mergeQueueEntry?.enqueuedAt, mergeQueueEta: mqEta,
			...prFacts(snapshot, checks, { ignoreChecks, isStacked }),
		});
		const mqPos =
			snapshot.mergeQueueEntry?.position && snapshot.mergeQueueEntry.position > 1
				? ` #${snapshot.mergeQueueEntry.position}`
				: "";
		const mqAheadWarn =
			mqEta?.aheadFailingPosition !== undefined ? ` (⚠ #${mqEta.aheadFailingPosition} failing)` : "";
		const mqTag = snapshot.inMergeQueue
			? `${mqPos}${mqEta ? ` · ${formatEta(mqEta, now)}` : ""}${mqAheadWarn}`
			: "";
		return { ciEtaTag, mqTag };
	}

	async function startAgentStep(
		taskId: TaskId<PRDeliveryResult>,
		input: PRDeliveryInput,
		cp: PRDeliveryCheckpoint,
		runtime: TaskRuntime<PRDeliveryInput, PRDeliveryCheckpoint, PRDeliveryResult, object>,
		context: Context,
		opts: QueuedAgentStep,
		observed?: PrSnapshot,
	): Promise<void> {
		const seq = cp.seq + 1;
		// Persisted readOnly flags are compatibility data, not authority.
		const readOnly = !LOCAL_BUILD_STEPS.has(opts.step);
		const admission = admitStep(input, cp, opts.step);
		if (typeof admission === "string") {
			return parkForAttention(taskId, input, cp, runtime, context, {
				targetPhase: "awaiting_human_decision", kind: "stuck_or_failed", retryPhase: opts.returnPhase,
				statusLine: admission, summary: admission, notificationText: `[shepherd:${input.flowId}] ${admission}. Inspect, retry or revise.`,
			});
		}
		// A slot wait, diagnostic agent or coordinator gate can outlive the observed permissions.
		if (cp.prNumber && !readOnly && cp.phase !== "bot_review_loop" && cp.phase !== "human_review_loop") {
			const current = observed ?? await gateway.pollPrSnapshot(input.repo, cp.prNumber);
			const expected = opts.step === "human_fix" ? "human_review_loop" : "bot_review_loop";
			if (await routeLifecycle(taskId, input, cp, runtime, context, current, expected)) return;
			if (cp.watermark.lastSha && cp.watermark.lastSha !== current.headRefOid) throw new Error("PR head changed before writer launch; inspect and retry");
			if (opts.readyPush === "conflict") {
				if (current.mergeable !== "CONFLICTING") {
					throw new Error("Conflict permission expired; retry with current PR state");
				}
				const expectedBase = cp.baseBranch || input.baseBranch;
				if (current.baseRefName && current.baseRefName !== expectedBase) {
					// Base retargeted while waiting for a build slot — reset the unexecuted conflict watermark
					// and return cleanly to human_review_loop (using pre-admission `cp`) to replan against the new base.
					const retargetedCp = stripUndefined<PRDeliveryCheckpoint>({
						...cp,
						phase: "human_review_loop",
						baseBranch: current.baseRefName,
						watermark: stripUndefined({ ...cp.watermark, conflictNotifiedForSha: undefined }),
						queuedStep: undefined,
						waitStep: undefined,
						waitConversationId: undefined,
						waitSignalKey: undefined,
					});
					await runtime.commit(async (tx) => {
						upsertFlowInLedger(await tx.doc(FlowLedgerDoc), input, taskId, runtime.now(), {
							phase: "human_review_loop",
							baseBranch: current.baseRefName,
							statusLine: `PR base retargeted to ${current.baseRefName} while queued — replanning`,
							activeConversationId: undefined,
							controlKey: undefined,
						});
						return { status: "running", checkpoint: retargetedCp };
					}, context);
					notify();
					return;
				}
			}
			if (!admission.watermark.lastSha) admission.watermark = { ...admission.watermark, lastSha: current.headRefOid };
			if (cp.phase === "wait_local_slot" && opts.readyPush !== "conflict") {
				// v1 queued prompts instructed agents to publish directly (and never carried readyPush: "conflict").
				opts = { ...opts, prompt: opts.prompt.replace(/^- \*\*Merge conflicts .*$/m, "- Stop on conflicts.") };
			}
		}
		cp = admission;
		const signalKey = `sub-${seq}`;
		const controlKey = `ctl-${seq}`;
		const requestId = `pr-flow-${input.flowId}-step-${seq}`;
		const writer = opts.step === "bot_fix" || opts.step === "human_fix" || opts.step === "revise";
		const nativeHead = input.native && (writer || opts.step === "review") ? await gateway.getHeadSha(input.worktree) : undefined;
		const parsed = parseModelSpec(opts.modelSpec);
		const toolsExt = readOnly ? readOnlyToolsExt : writerToolsExt;
		const extensions: Extension[] = [toolsExt, contextExt, coordExt];

		const needsLocalSlot = maxConcurrentLocalSteps > 0 && LOCAL_BUILD_STEPS.has(opts.step);

		// Memoize child conversation ID so crash-replay reuses the exact conversation & requestId
		let convId = await runtime.memo<number>(`conv.${seq}`, context);
		if (convId === undefined) {
			let createdId: number | undefined;
			let slotBlocked = false;
			let acquiredHostSlot = false;
			try {
				await runtime.commit(async (tx) => {
					const ledger = await tx.doc(FlowLedgerDoc);
					if (needsLocalSlot) {
						const slotRes = admitLocalSlot({
							localSlots,
							limit: maxConcurrentLocalSteps,
							flowId: input.flowId,
							prNumber: cp.prNumber,
							projectRoot: input.projectRoot,
							step: opts.step,
							ledgerFlows: ledger.flows,
							isLedgerHolder: (f) => isFlowHoldingLocalSlot(f as FlowSummaryRecord),
						});
						if (!slotRes.acquired) {
							slotBlocked = true;
							const waitCp = stripUndefined<PRDeliveryCheckpoint>({
								...cp,
								phase: "wait_local_slot",
								seq,
								queuedStep: opts,
								waitStep: undefined,
								waitReturnPhase: undefined,
								waitConversationId: undefined,
								waitSignalKey: undefined,
							});
							upsertFlowInLedger(ledger, input, taskId, runtime.now(), {
								phase: "wait_local_slot",
								statusLine: `queued for local build slot (busy: ${slotRes.holderTags}) → ${opts.step}`,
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
						acquiredHostSlot = Boolean(localSlots);
					}

					// The assignment and the sleep are one commit. Never start a second
					// (private) worker for a session-bound task, including on replay.
					if (input.native) {
						const ticket = `${input.native.coordinator}:${randomUUID()}`;
						const checkpoint = stripUndefined<PRDeliveryCheckpoint>({
							...cp, phase: "wait_agent", seq, waitStep: opts.step, waitSignalKey: ticket,
							waitReturnPhase: opts.returnPhase, waitStartedAt: runtime.now(), writerHead: writer ? nativeHead : undefined,
							reviewHead: opts.step === "review" ? nativeHead : cp.reviewHead,
							readyPush: opts.readyPush, botFixHead: opts.step === "bot_fix" ? nativeHead : undefined,
						});
						upsertFlowInLedger(ledger, input, taskId, runtime.now(), {
							phase: opts.step, statusLine: opts.statusLine, stepStartedAt: runtime.now(),
							prNumber: cp.prNumber, prUrl: cp.prUrl, controlKey, gateKey: undefined,
							activeConversationId: undefined, pendingAttention: undefined,
							nativeStep: { ticket, prompt: opts.prompt },
						});
						return { status: "sleeping", signals: [NativeResult.key(ticket), ControlSignal.key(controlKey)], checkpoint };
					}
					const created = await tx.createConversation({
						ownership: { kind: "task", taskId },
					});
					(await tx.doc(StepDoc, created.id)).repo = input.repo;
					await configure(tx, created.id, {
						model: toModelRef(parsed),
						thinkingLevel: parsed.thinkingLevel,
						cwd: input.worktree,
						maxTurns: input.maxTurnsPerStep,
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
			} catch (err) {
				if (acquiredHostSlot) localSlots?.release(input.flowId);
				throw err;
			}
			if (slotBlocked || input.native) {
				notify();
				return;
			}
			convId = await runtime.memo(`conv.${seq}`, createdId!, context);
		} else if (needsLocalSlot && localSlots) {
			// Durable replay of a memoized launch after restart/close: re-acquire host slot before submitting
			let slotBlocked = false;
			await runtime.commit(async (tx) => {
				const ledger = await tx.doc(FlowLedgerDoc);
				const slotRes = admitLocalSlot({
					localSlots,
					limit: maxConcurrentLocalSteps,
					flowId: input.flowId,
					prNumber: cp.prNumber,
					projectRoot: input.projectRoot,
					step: opts.step,
					ledgerFlows: ledger.flows,
					isLedgerHolder: (f) => isFlowHoldingLocalSlot(f as FlowSummaryRecord),
				});
				if (!slotRes.acquired) {
					slotBlocked = true;
					const waitCp = stripUndefined<PRDeliveryCheckpoint>({
						...cp,
						phase: "wait_local_slot",
						seq,
						queuedStep: opts,
						waitStep: undefined,
						waitReturnPhase: undefined,
						waitConversationId: undefined,
						waitSignalKey: undefined,
					});
					upsertFlowInLedger(ledger, input, taskId, runtime.now(), {
						phase: "wait_local_slot",
						statusLine: `queued for local build slot (busy: ${slotRes.holderTags}) → ${opts.step}`,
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
				return undefined;
			}, context);
			if (slotBlocked) {
				notify();
				return;
			}
		}

		const conv = await runtime.conversation(convId as ConversationId, context);
		if (!conv) {
			throw new Error(`Owned conversation ${convId} vanished for flow ${input.flowId}`);
		}

		const writerHead = writer ? await runtime.memo<string>(`head.${seq}`, context)
			?? await runtime.memo(`head.${seq}`, await gateway.getHeadSha(input.worktree), context) : undefined;
		const legacyGuard = writer && cp.phase === "wait_local_slot"
			? "\nOverride legacy instructions: commit locally only. Never push, rerun jobs or write to GitHub. Use stage_pr_reply for assigned feedback."
			: "";
		await conv.submit(
			{
				type: "input",
				content: opts.prompt + legacyGuard,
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
			writerHead,
			readyPush: opts.readyPush,
			botFixHead: opts.step === "bot_fix" ? writerHead : undefined,
			waitModel: opts.modelSpec,
			waitStartedAt: startedAt,
			waitConversationId: convId as ConversationId,
			waitSignalKey: signalKey,
			waitReturnPhase: opts.returnPhase,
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
		validateControl(cp.phase, cmd.command, cmd.phase);

		if (activeConvId !== undefined) {
			const conv = await runtime.conversation(activeConvId, context);
			if (conv) await conv.abort(context);
		}
		localSlots?.release(input.flowId);

		const nextSeq = cp.seq + 1;
		const nextCtlKey = `ctl-${nextSeq}`;

		if (cmd.command === "pause") {
			const pausedCp = stripUndefined<PRDeliveryCheckpoint>({
				...cp,
				phase: "paused",
				seq: nextSeq,
				resumePhase: cp.phase === "wait_local_slot" || cp.phase === "awaiting_human_decision" ? cp.phase : resumeFallback,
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
		localSlots?.release(input.flowId);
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
			gateKind: opts.kind,
			pendingFeedback: opts.pendingFeedback ?? cp.pendingFeedback,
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
			// GitHub can still return the previous green head immediately after our push.
			if (input.native && snapshot.state === "OPEN" &&
				(snapshot.number !== cp.prNumber || snapshot.headRefName !== input.branch || snapshot.headRepo?.toLowerCase() !== input.repo.toLowerCase())) {
				throw new Error("PR no longer matches its assigned branch");
			}
			const expected = cp.watermark.pendingPushSha;
			if (expected && snapshot.state === "OPEN" && snapshot.headRefOid !== expected) {
				throw new Error(`Waiting for pushed head ${expected}; GitHub reports ${snapshot.headRefOid}`);
			}
			const cleanCp =
				expected || cp.consecutivePollErrors !== undefined
					? stripUndefined<PRDeliveryCheckpoint>({ ...cp, watermark: { ...cp.watermark, pendingPushSha: undefined }, consecutivePollErrors: undefined })
					: cp;
			const liveBase = snapshot.baseRefName?.trim();
			const syncedCp =
				liveBase && liveBase !== (cleanCp.baseBranch || input.baseBranch)
					? { ...cleanCp, baseBranch: liveBase }
					: cleanCp;
			const observed = {
				headSha: snapshot.headRefOid,
				reviewIds: snapshot.reviews.filter(r => r.state !== "PENDING").map(r => r.id),
				threadCommentIds: snapshot.threads.flatMap(t => t.comments.map(c => c.id)),
				issueCommentIds: snapshot.issueComments.map(c => c.id),
			};
			await runtime.commit(async tx => {
				const flow = (await tx.doc(FlowLedgerDoc)).flows[input.flowId];
				if (flow) {
					if (JSON.stringify(flow.observed) !== JSON.stringify(observed)) flow.observed = observed;
					if (liveBase && flow.baseBranch !== liveBase) flow.baseBranch = liveBase;
				}
				return undefined;
			}, context);
			return { ok: true, snapshot, cp: syncedCp };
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


	// A crash after a POST may have published it. Prefer inspection to sending it twice.
	async function reserveMutation(runtime: Parameters<PhaseFn>[1], context: Context, seq: number) {
		const key = `mutation.${seq}`;
		if (await runtime.memo(key, context)) throw new Error("Interrupted remote update; inspect GitHub before retrying");
		await runtime.memo(key, true, context);
	}

	async function routeLifecycle(
		taskId: TaskId<PRDeliveryResult>, input: PRDeliveryInput, cp: PRDeliveryCheckpoint,
		runtime: Parameters<PhaseFn>[1], context: Context, snapshot: PrSnapshot,
		expected: "bot_review_loop" | "human_review_loop",
	): Promise<boolean> {
		const phase = lifecycle(snapshot);
		if (phase === expected) return false;
		if (phase === "aborted") {
			await runtime.commit(async (tx) => {
				const ledger = await tx.doc(FlowLedgerDoc);
				upsertFlowInLedger(ledger, input, taskId, runtime.now(), {
					phase: "aborted", pendingAttention: undefined, gateKey: undefined, controlKey: undefined,
					statusLine: `PR #${snapshot.number} was closed without merge`,
					completedAt: runtime.now(),
				});
				return {
					status: "terminal",
					outcome: {
						status: "aborted",
						reason: "pr_closed",
						result: { flowId: input.flowId, status: "aborted", prNumber: snapshot.number, prUrl: snapshot.url },
					},
				};
			}, context);
			notify();
		} else {
			// Never promote privileges when a reviewer converts the PR back to Draft.
			if (phase === "bot_review_loop") throw new Error("Ready PR returned to Draft; inspect before restarting automation");
			await runtime.commit(async tx => {
				upsertFlowInLedger(await tx.doc(FlowLedgerDoc), input, taskId, runtime.now(), {
					phase, statusLine: `PR #${snapshot.number} → ${phase}`, prUrl: snapshot.url,
					activeConversationId: undefined, pendingAttention: undefined, gateKey: undefined, controlKey: undefined,
				});
				return { status: "running", checkpoint: stripUndefined({
					...cp, phase, seq: cp.seq + 1, prUrl: snapshot.url, queuedStep: undefined, pendingFeedback: undefined,
					pendingDraftReply: undefined, pendingRetryPhase: undefined, gateKind: undefined,
				}) };
			}, context);
			notify();
		}
		return true;
	}

	async function parkFailure(task: Parameters<PhaseFn>[0], cp: PRDeliveryCheckpoint, runtime: Parameters<PhaseFn>[1], context: Context,
		retryPhase: JumpablePhase, summary: string) {
		await parkForAttention(task.id, task.input, cp, runtime, context, {
			targetPhase: "awaiting_human_decision", kind: "stuck_or_failed", retryPhase,
			statusLine: summary.slice(0, 160), summary, error: summary,
			notificationText: `[shepherd:${task.input.flowId}] ${summary}. Inspect, retry or revise.`,
		});
	}

	async function sleepAfterStep(task: Parameters<PhaseFn>[0], cp: PRDeliveryCheckpoint, runtime: Parameters<PhaseFn>[1], context: Context, delay: number, statusLine: string, ciWaitAttempt?: number) {
		const seq = cp.seq + 1;
		const controlKey = `ctl-${seq}`;
		await runtime.commit(async tx => {
			upsertFlowInLedger(await tx.doc(FlowLedgerDoc), task.input, task.id, runtime.now(), {
				phase: cp.phase, botFixRound: cp.botFixRound, statusLine, controlKey, ciWaitAttempt,
			});
			return { status: "sleeping", until: runtime.now() + delay, signals: [ControlSignal.key(controlKey)], checkpoint: stripUndefined({ ...cp, seq }) };
		}, context);
		notify();
	}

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
				let cp = task.state.checkpoint;
				// A later POST or resolution may fail after GitHub accepted earlier replies.
				if (task.input.native && cp.phase === "wait_agent") {
					const watermark = markItemsSeen(cp.watermark, []);
					for (let i = 0; i < 32; i++) {
						const id = await runtime.memo<string>(`posted.${cp.seq}.${i}`, context);
						if (!id) break;
						watermark.seenCommentIds.push(id);
					}
					cp = { ...cp, watermark };
				} else if (cp.waitConversationId) {
					const step = await runtime.snapshot(StepDoc, cp.waitConversationId, context);
					if (step?.posted?.length) {
						const watermark = markItemsSeen(cp.watermark, []);
						for (const { id, issue } of step.posted) (issue ? watermark.seenIssueCommentIds : watermark.seenCommentIds).push(id);
						cp = { ...cp, watermark };
					}
				}
				const retryPhase = recoveryPhase(cp, fallbackRetryPhase);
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
				const fallbackPhase = recoveryPhase(cp, "implement");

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
				// Avoid polling GitHub every slot tick. Reservation itself remains transactional.
				if (cp.prNumber && maxConcurrentLocalSteps > 0) {
					const ledger = await runtime.snapshot(FlowLedgerDoc, context);
					const blocked = localSlots
						? localSlots.listHolders({
								excludeFlowId: task.input.flowId,
								isLocalFlowActive: (id) => Boolean(ledger?.flows?.[id] && isFlowHoldingLocalSlot(ledger.flows[id]!)),
							}).length >= maxConcurrentLocalSteps
						: Object.values(ledger?.flows ?? {}).filter(f => f.flowId !== task.input.flowId && isFlowHoldingLocalSlot(f)).length >= maxConcurrentLocalSteps;
					if (blocked) {
						return sleepAfterStep(task, cp, runtime, context, localSlotPollMs, `queued for local build slot → ${queued.step}`);
					}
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
				const fallbackPhase = recoveryPhase(cp, "implement");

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

				const nativeSig = task.input.native && cp.waitSignalKey
					? await runtime.readSignal(NativeResult, cp.waitSignalKey, context) : undefined;
				const settledSig = !task.input.native && cp.waitSignalKey
					? await runtime.readSignal(SubmissionSettled, cp.waitSignalKey, context) : undefined;

				if (settledSig?.kind !== "value" && nativeSig?.kind !== "value") {
					// Defensive re-sleep if woken unexpectedly
					await runtime.commit(
						() => ({
							status: "sleeping",
							signals: [
								...(cp.waitSignalKey ? [(task.input.native ? NativeResult : SubmissionSettled).key(cp.waitSignalKey)] : []),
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

				const native = nativeSig?.kind === "value" ? JSON.parse(nativeSig.value.result) as import("./native.ts").StepResult : undefined;
				const settled = settledSig?.kind === "value" ? settledSig.value : undefined;
				localSlots?.release(task.input.flowId);
				if (native?.blocked) return parkFailure(task, cp, runtime, context, fallbackPhase, native.answer);
				if (settled && (settled.status !== "done" || settled.type !== "input")) {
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
							if (native) {
								delete existing.nativeStep;
								return undefined;
							}
							const recorded = existing.stepCosts ?? [];
							if (!recorded.some((r) => r.seq === stepCostRecord.seq)) {
								existing.totalCostUsd = Number((existing.totalCostUsd + stepCostRecord.costUsd).toFixed(4));
								existing.stepCosts = [...recorded, stepCostRecord];
							}
							delete existing.activeConversationId;
							delete existing.waitingForLocalSlot;
							existing.updatedAt = completedAt;
						}
						if (settled) answerEntry = await tx.entry(AssistantEntry, settled.answer);
						return undefined;
					},
					context,
				);
				const answerText = native?.answer ?? extractAssistantText(answerEntry);

				const baseNext = stripUndefined<PRDeliveryCheckpoint>({
					...cp,
					waitStep: undefined,
					waitModel: undefined,
					waitStartedAt: undefined,
					waitConversationId: undefined,
					waitSignalKey: undefined,
					waitReturnPhase: undefined,
					revisionNote: undefined,
				});

				if (step === "implement") {
					const nextPhase = task.input.simplify ? "simplify" : task.input.native ? "review" : "describe_draft";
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
					const nextPhase = task.input.native || cp.reviewRound <= 1 || parsed.verdict === "UPDATED" ? "review" : "describe_draft";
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
						const current = await gateway.pollPrSnapshot(task.input.repo, cp.prNumber);
						if (await routeLifecycle(task.id, task.input, cp, runtime, context, current, "bot_review_loop")) return;
						if (current.headRefOid !== cp.watermark.lastSha || headSha !== current.headRefOid) throw new Error("PR head changed during description refresh");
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
					const effInput = effectiveInput(task.input, cp);
					const diffStat = cp.lastDiffStat ?? (await gateway.getDiffStat(task.input.worktree, effInput.baseBranch));
					await parkForAttention(
						task.id,
						effInput,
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
								`Branch: ${task.input.branch} -> ${effInput.baseBranch}`,
								`Diff stat:\n${diffStat}`,
								"",
								`Approve to mark Ready & assign reviewers: shepherd({ action: "reply", flowId: "${task.input.flowId}", decision: "approve", reviewers: ["..."] })`,
								`Or request tweaks first: shepherd({ action: "reply", flowId: "${task.input.flowId}", decision: "revise", message: "..." })`,
							].join("\n"),
						},
					);
					return;
				}

				const publish = async () => {
					let posted = 0;
					const staged = native ?? await runtime.snapshot(StepDoc, cp.waitConversationId!, context);
					return publishWriter(gateway, task.input, cp, staged?.replies ?? [],
						() => reserveMutation(runtime, context, cp.seq),
						async (id, issue) => {
							if (native) {
								await runtime.memo(`posted.${cp.seq}.${posted++}`, id, context);
								return;
							}
							await runtime.commit(async tx => {
								if (cp.waitConversationId) (await tx.doc(StepDoc, cp.waitConversationId)).posted.push({ id, issue });
								return undefined;
							}, context);
						});
				};

				if (step === "ci_triage" || step === "bot_fix") {
					const target = "bot_review_loop";
					const verdict = step === "ci_triage" ? parseCiTriageVerdict(answerText).verdict : parseBotFixVerdict(answerText);
					const sha = cp.watermark.lastSha;
					const summary = answerText.trim().slice(0, 16_000);
					const next = stripUndefined<PRDeliveryCheckpoint>({ ...baseNext, phase: target, lastSummary: summary, pendingCiChecks: undefined });
					if (!verdict) return parkFailure(task, next, runtime, context, target, `Invalid ${step} verdict: ${summary}`);
					if (verdict === "WAIT_CI") {
						const { watermark, delay } = ciWait(cp.watermark, task.input.pollActiveMs);
						next.watermark = watermark;
						if (!delay) return parkFailure(task, next, runtime, context, target, `CI wait limit reached (3/3) on ${sha}`);
						return sleepAfterStep(task, next, runtime, context, delay,
							`Waiting for CI · attempt ${watermark.waitCount}/3 · backoff ${Math.ceil(delay / 1000)}s`, watermark.waitCount);
					}
					if (verdict === "UNRELATED_FLAKE") {
						return parkFailure(task, next, runtime, context, target, `Unrelated CI flake on #${cp.prNumber}: ${summary}`);
					}
					if (verdict === "RERAN_FLAKE") {
						const current = await gateway.pollPrSnapshot(task.input.repo, cp.prNumber!);
						if (await routeLifecycle(task.id, task.input, cp, runtime, context, current, target)) return;
						await reserveMutation(runtime, context, cp.seq);
						next.watermark = await rerunFailures(gateway, task.input, cp, current);
						if (step === "bot_fix") next.botFixRound = Math.max(0, cp.botFixRound - 1);
						return sleepAfterStep(task, next, runtime, context, task.input.pollActiveMs, `re-ran flaky CI job (${next.watermark.flakeRerunCount}/${MAX_FLAKE_RERUNS_PER_SHA})`);
					}
					if (verdict === "CODE_FIX_NEEDED") {
						const round = cp.botFixRound + 1;
						const effInput = effectiveInput(task.input, cp);
						return startAgentStep(task.id, effInput, { ...next, pendingCiChecks: cp.pendingCiChecks, phase: "wait_agent" }, runtime, context, {
							step: "bot_fix", modelSpec: task.input.models.fix, readOnly: false, returnPhase: target,
							prompt: buildBotFixPrompt({ input: effInput, prNumber: cp.prNumber!, failedChecks: cp.pendingCiChecks ?? [], botFeedback: [], round, triageDiagnosis: summary }),
							statusLine: `fixing CI on Draft PR #${cp.prNumber} (round ${round})`,
						});
					}
					next.watermark = await publish();
					const headAfter = await gateway.getHeadSha(task.input.worktree).catch(() => undefined);
					if (headAfter && headAfter === cp.botFixHead) {
						return sleepAfterStep(task, acknowledge(next), runtime, context, Math.min(20_000, task.input.pollActiveMs), "waiting for GitHub checks to reflect PR update");
					}
					await runtime.commit(() => ({ status: "running", checkpoint: stripUndefined(acknowledge(next)) }), context);
					return;
				}

				if (step === "revise" || step === "human_fix") {
					baseNext.watermark = await publish();
					const next = stripUndefined<PRDeliveryCheckpoint>({ ...acknowledge(baseNext), phase: fallbackPhase, lastSummary: answerText.slice(0, 16_000) });
					if (step === "human_fix" && cp.watermark.seenFailedSha === cp.watermark.lastSha && cp.watermark.lastSha) {
						return sleepAfterStep(task, next, runtime, context, Math.min(20_000, task.input.pollActiveMs), "waiting for Ready PR checks");
					}
					await runtime.commit(() => ({ status: "running", checkpoint: next }), context);
					return;
				}

				if (step === "human_triage") {
					const triaged = parseTriageVerdict(answerText);
					const feedback = cp.pendingFeedback ?? [];
					if (triaged.classification === "NO_ACTION") {
						await runtime.commit(() => ({
							status: "running",
							checkpoint: stripUndefined({ ...acknowledge(baseNext), phase: "human_review_loop", lastSummary: triaged.summary }),
						}), context);
						notify();
						return;
					}
					if (triaged.classification === "SIMPLE_NIT" && cp.prNumber !== undefined) {
						const effInput = effectiveInput(task.input, cp);
						await startAgentStep(task.id, effInput, baseNext, runtime, context, {
							step: "human_fix",
							readyPush: "additive",
							modelSpec: task.input.models.fix,
							readOnly: false,
							prompt: buildHumanFixPrompt({
								input: effInput,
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
							"Use revise with private instructions, ignore after handling via gh, or reply without message to confirm one displayed draft for one target.",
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
				const headSha = await gateway.getHeadSha(task.input.worktree).catch(() => task.input.native ? "" : cp.describedSha ?? "");
				if (task.input.native && (!cp.reviewHead || cp.reviewHead !== headSha || headSha !== cp.describedSha)) {
					return parkFailure(task, cp, runtime, context, "review", "Local HEAD changed after review; review the new commit before opening a draft");
				}
				const opened = await gateway.openDraftPr({
					...(task.input.native ? { reviewedHead: headSha } : {}),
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

				if (!opened.alreadyReady && task.input.hooks.afterOpenDraft) {
					await gateway.runHook(task.input.hooks.afterOpenDraft, task.input.worktree, {
						PR_FLOW_ID: task.input.flowId,
						PR_FLOW_PR_NUMBER: String(opened.number),
						PR_FLOW_PR_URL: opened.url,
						PR_FLOW_BRANCH: task.input.branch,
					});
				}

				const nextCp: PRDeliveryCheckpoint = {
					...cp,
					phase: opened.alreadyReady ? "human_review_loop" : "bot_review_loop",
					prNumber: opened.number,
					prUrl: opened.url,
					prNodeId: opened.nodeId,
					lastDiffStat: diffStat,
					...(headSha ? { describedSha: cp.describedSha ?? headSha } : {}),
				};

				await runtime.commit(async (tx) => {
					const ledger = await tx.doc(FlowLedgerDoc);
					upsertFlowInLedger(ledger, task.input, task.id, runtime.now(), {
						phase: opened.alreadyReady ? "human_review_loop" : "bot_review_loop",
						prNumber: opened.number,
						prUrl: opened.url,
						lastDiffStat: diffStat,
						statusLine: opened.alreadyReady ? "attached to Ready PR" : `Draft PR #${opened.number} opened — watching CI & bots`,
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
				if (await routeLifecycle(task.id, task.input, activeCp, runtime, context, snapshot, "bot_review_loop")) return;
				const liveIgnoreChecks = resolveLiveIgnoreChecks(task.input);
				const { ciEtaTag } = publishPrStatus(snapshot, task.input, liveIgnoreChecks, runtime.now());
				const plan = draftPlan(snapshot, activeCp, task.input, liveIgnoreChecks);
				const { checks, siblings: activeFailedWfSiblings, settledRed, hasNewCiFailure, maxBotReviewRounds,
					botReviewCapReached, botFeedback, unresolvedBotThreads, copilotSatisfied, copilotEffort } = plan;
				let wm = plan.watermark;
				if (copilotEffort !== false && !copilotSatisfied) {
					const now = runtime.now();
					// A v1 checkpoint has no timestamp. Give it one deadline, not a fresh one per poll.
					if (wm.copilotRequestedForSha) wm.copilotRequestedAt ??= now;
					const action = copilotAction(wm, now);
					if (action === "timeout" || action === "exhausted") {
						return parkFailure(task, { ...activeCp, watermark: wm }, runtime, context, "bot_review_loop", `Copilot review ${action}`);
					}
					if (action === "request" && checks.state !== "failure") {
						const attempts = (wm.copilotAttempts ?? 0) + 1;
						try {
							await gateway.requestCopilotReview(snapshot.id, copilotEffort);
							wm = { ...wm, copilotRequestedForSha: snapshot.headRefOid, copilotRequestedAt: now };
						} catch (error) {
							wm = { ...wm, copilotAttempts: attempts, copilotRetryAt: now + Math.min(300_000, task.input.pollActiveMs * 2 ** (attempts - 1)) };
							if (attempts >= 3) return parkFailure(task, { ...activeCp, watermark: wm }, runtime, context, "bot_review_loop", `Copilot request failed: ${formatErrorMessage(error)}`);
						}
					}
				}

				// Cheap zero-LLM auto-rerun once per SHA when ALL failed checks are explicit GitHub infra/timeout failures
				if (
					hasNewCiFailure &&
					botFeedback.length === 0 &&
					checks.failedChecks.length > 0 &&
					checks.failedChecks.every((c) => INFRA_FLAKE_CONCLUSIONS.has(c.conclusion.toUpperCase())) &&
					gateway.rerunFailedJobs
				) {
					const prevInfraCount = wm.flakeRerunSha === snapshot.headRefOid ? (wm.flakeRerunCount ?? 0) : 0;
					if (!prevInfraCount && checks.failedChecks.some(c => extractWorkflowRunId(c.url))) {
						await reserveMutation(runtime, context, cp.seq);
						const watermark = await rerunFailures(gateway, task.input, { ...activeCp, watermark: wm, pendingCiChecks: checks.failedChecks }, snapshot);
						return sleepAfterStep(task, { ...activeCp, watermark, prNodeId: snapshot.id, prUrl: snapshot.url }, runtime, context,
							task.input.pollActiveMs, "auto-restarted timed-out CI run → CI");
					}
				}

				const effInput = effectiveInput(task.input, activeCp);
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
						await startAgentStep(task.id, effInput, triageCp, runtime, context, {
							step: "ci_triage",
							modelSpec: ciTriageModel,
							readOnly: true,
							prompt: buildCiTriagePrompt({
								input: effInput,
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
					if (hasNewCiFailure) wm.seenFailedSha = snapshot.headRefOid;

					const fixCp: PRDeliveryCheckpoint = {
						...activeCp,
						prNodeId: snapshot.id,
						prUrl: snapshot.url,
						pendingFeedback: botFeedback,
						pendingCiChecks: hasNewCiFailure ? checks.failedChecks : undefined,
						watermark: wm,
					};

					await startAgentStep(task.id, effInput, fixCp, runtime, context, {
						step: "bot_fix",
						modelSpec: task.input.models.fix,
						readOnly: false,
						prompt: buildBotFixPrompt({
							input: effInput,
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

				if (plan.ready) {
					const diffStat = await gateway.getDiffStat(task.input.worktree, effInput.baseBranch);
					const localSha = await gateway.getHeadSha(task.input.worktree).catch(() => snapshot.headRefOid);
					const currentSha = localSha || snapshot.headRefOid;
					if (task.input.native && currentSha !== snapshot.headRefOid) {
						return parkFailure(task, { ...activeCp, watermark: wm }, runtime, context, "bot_review_loop",
							"Local HEAD differs from the checked PR revision; inspect before retrying");
					}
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
							effInput,
							{ ...activeCp, prNodeId: snapshot.id, prUrl: snapshot.url, lastDiffStat: diffStat, watermark: wm },
							runtime,
							context,
							{
								step: "describe_ready",
								modelSpec: task.input.models.describe || "github-copilot/gemini-4-neon:high",
								readOnly: true,
								prompt: buildRefreshPrDescriptionPrompt({
									input: effInput,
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
						effInput,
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
								`Branch: ${task.input.branch} -> ${effInput.baseBranch}`,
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

				if (settledRed && wm.seenFailedSha === snapshot.headRefOid) {
					const failedNames = checks.failedChecks
						.map((c) => (c.workflow ? `${c.workflow} / ${c.name}` : c.name))
						.slice(0, 5)
						.join(", ");
					return parkFailure(task, { ...activeCp, watermark: wm }, runtime, context, "bot_review_loop",
						`CI still failing (${failedNames}) on Draft PR #${snapshot.number} at ${snapshot.headRefOid}`);
				}

				// 4. Otherwise sleep durably and poll again
				const nextSeq = cp.seq + 1;
				const nextCtl = `ctl-${nextSeq}`;
				const pendingCi = checks.state === "pending" || checks.pendingCount > 0 || activeFailedWfSiblings > 0;
				const baseDelayMs = pendingCi ? task.input.pollActiveMs : task.input.pollQuietMs;
				const delayMs = scalePollDelayForRateLimit(baseDelayMs, snapshot.rateLimit, runtime.now());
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

				const decision = gateDecision(cp, sig.value);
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
					const effInput = effectiveInput(task.input, cp);
					const resetWm = { ...retryWatermark(cp.watermark), copilotCompleted: false };
					await startAgentStep(
						task.id,
						effInput,
						{ ...cp, botFixRound: 0, watermark: resetWm },
						runtime,
						context,
						{
							step: "revise",
							modelSpec: task.input.models.fix,
							readOnly: false,
							prompt: buildHumanFixPrompt({
								input: effInput,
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

				const current = await gateway.pollPrSnapshot(task.input.repo, cp.prNumber);
				if (await routeLifecycle(task.id, task.input, cp, runtime, context, current, "bot_review_loop")) return;
				checkPublicGate(current, cp, task.input);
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
					expected: current,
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
				if (await routeLifecycle(task.id, task.input, activeCp, runtime, context, snapshot, "human_review_loop")) return;
				const liveIgnoreChecks = resolveLiveIgnoreChecks(task.input);
				const { ciEtaTag, mqTag } = publishPrStatus(snapshot, task.input, liveIgnoreChecks, runtime.now());
				const plan = readyPlan(snapshot, activeCp, task.input, liveIgnoreChecks);
				const { checks } = plan;
				let wm = plan.watermark;
				// Second-pass trim for late CODEOWNERS auto-reviewers added asynchronously after `gh pr ready`
				if (!cp.watermark.reviewersTrimmedInHumanLoop) {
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
				}
				if (plan.kind === "stalled") {
					return parkFailure(task, { ...activeCp, watermark: wm }, runtime, context, "human_review_loop",
						`CI still failing on Ready PR #${snapshot.number} at ${snapshot.headRefOid}`);
				}
				if (plan.kind === "fix" || plan.kind === "triage") {
					const effInput = effectiveInput(task.input, activeCp);
					const next = { ...activeCp, prUrl: snapshot.url, watermark: wm, pendingFeedback: plan.feedback };
					const args = { input: effInput, prNumber: snapshot.number, feedback: plan.feedback };
					return startAgentStep(task.id, effInput, next, runtime, context, plan.kind === "fix" ? {
						step: "human_fix", modelSpec: task.input.models.fix, readOnly: false, returnPhase: "human_review_loop",
						readyPush: plan.hasConflict ? "conflict" : "additive",
						prompt: buildHumanFixPrompt({ ...args, reason: plan.reason, failedChecks: plan.failedChecks, hasConflict: plan.hasConflict, allowStageReply: false }),
						statusLine: `auto-handling ${plan.reason} on PR #${snapshot.number}`,
					} : {
						step: "human_triage", modelSpec: task.input.models.triage, readOnly: true,
						prompt: buildHumanTriagePrompt(args),
						statusLine: `triaging ${plan.feedback.length} human comment(s) on PR #${snapshot.number}`,
					});
				}

				// 3. Quiet — check for clean approval wake, then sleep durably and poll again
				const nextSeq = cp.seq + 1;
				const nextCtl = `ctl-${nextSeq}`;
				const baseDelayMs =
					checks.state === "pending" || snapshot.inMergeQueue
						? task.input.pollActiveMs
						: task.input.pollQuietMs;
				const delayMs = scalePollDelayForRateLimit(baseDelayMs, snapshot.rateLimit, runtime.now());
				const { approvers: humanApprovers, hasChangesRequested, unresolvedHumanThreads } = reviewFacts(snapshot);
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
						reviewState: snapshot.mergeable === "CONFLICTING" ? "conflict" : snapshot.inMergeQueue ? "queued" :
							readyToMerge ? "approved" : checks.state === "failure" ? "failed" : checks.state === "pending" ? "ci" : "review",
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

				const decision = gateDecision(cp, sig.value);
				const feedback = cp.pendingFeedback ?? [];
				const markedWm = markItemsSeen(cp.watermark, feedback);
				const retryPhase = cp.pendingRetryPhase ?? "human_review_loop";

				const finishGate = async (statusLine: string, next: PRDeliveryCheckpoint) => {
					await runtime.commit(async tx => {
						upsertFlowInLedger(await tx.doc(FlowLedgerDoc), task.input, task.id, runtime.now(), {
							phase: next.phase, statusLine, botFixRound: next.botFixRound,
							pendingAttention: undefined, gateKey: undefined, controlKey: undefined,
						});
						return { status: "running", checkpoint: stripUndefined({
							...next, seq: next.seq + 1, gateKind: undefined, pendingRetryPhase: undefined, pendingSummary: undefined,
							pendingDraftReply: undefined, pendingError: undefined, humanAutoFixRounds: undefined,
						}) };
					}, context);
					notify();
				};

				if (decision.decision === "reply" && cp.prNumber !== undefined) {
					const current = await gateway.pollPrSnapshot(task.input.repo, cp.prNumber);
					if (await routeLifecycle(task.id, task.input, cp, runtime, context, current, "human_review_loop")) return;
					checkPublicGate(current, cp, task.input);
					const primary = feedback[0]!;
					const body = cp.pendingDraftReply!;
					await reserveMutation(runtime, context, cp.seq);
					const nodeId = primary.kind === "review_thread"
						? await gateway.replyToReviewComment(task.input.repo, cp.prNumber, primary.commentId!, body)
						: await gateway.replyToIssueComment(task.input.repo, cp.prNumber, body);
					if (nodeId) (primary.kind === "review_thread" ? markedWm.seenCommentIds : markedWm.seenIssueCommentIds).push(nodeId);
					return finishGate(`posted reply on PR #${cp.prNumber}`, {
						...cp, phase: retryPhase, watermark: markedWm, pendingFeedback: undefined,
					});
				}

				if (decision.decision === "revise") {
					if (cp.prNumber !== undefined) {
						const current = await gateway.pollPrSnapshot(task.input.repo, cp.prNumber);
						const expected = retryPhase === "human_review_loop" ? "human_review_loop" : "bot_review_loop";
						if (await routeLifecycle(task.id, task.input, cp, runtime, context, current, expected)) return;
						const isDraft = current.isDraft;
						const liveBase = current.baseRefName?.trim();
						const syncedCp = liveBase && liveBase !== (cp.baseBranch || task.input.baseBranch)
							? { ...cp, baseBranch: liveBase }
							: cp;
						const effInput = effectiveInput(task.input, syncedCp);
						const nextWm = retryWatermark(cp.watermark);
						await startAgentStep(
							task.id,
							effInput,
							{
								...syncedCp,
								...(isDraft ? { botFixRound: 0 } : { humanAutoFixRounds: undefined }),
								watermark: nextWm,
								pendingDraftReply: undefined,
							},
							runtime,
							context,
							{
								step: isDraft ? "revise" : "human_fix",
								readyPush: isDraft ? undefined : "additive",
								modelSpec: task.input.models.fix,
								readOnly: false,
								prompt: buildHumanFixPrompt({
									input: effInput,
									prNumber: cp.prNumber,
									reason: "Addressing escalated feedback per Coordinator/Author decision",
									feedback,
									extraGuidance: decision.message,
									isDraft,
								}),
								statusLine: `applying decision on ${isDraft ? "Draft " : ""}PR #${cp.prNumber}`,
								returnPhase: isDraft ? "bot_review_loop" : "human_review_loop",
							},
							current,
						);
						return;
					}
					return finishGate("revising before opening draft", {
						...cp, phase: "simplify", reviewRound: Math.max(0, cp.reviewRound - 1),
						lastReviewFeedback: decision.message ?? cp.pendingSummary,
					});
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
					return finishGate(`approved to continue → ${retryPhase}`, { ...acknowledge(cp), phase: retryPhase });
				}
				if (decision.decision === "retry") {
					if (retryPhase === "open_draft" && !cp.pendingError) {
						return finishGate("retrying independent review", { ...cp, phase: "review" });
					}
					const watermark = retryWatermark(cp.watermark);
					if (watermark.pendingPushSha && cp.prNumber) {
						const current = await gateway.pollPrSnapshot(task.input.repo, cp.prNumber);
						if (current.headRefName === task.input.branch && current.headRefOid !== cp.watermark.lastSha &&
							current.headRefOid === await gateway.getHeadSha(task.input.worktree)) delete watermark.pendingPushSha;
					}
					return finishGate(`retrying ${retryPhase}`, {
						...cp, phase: retryPhase, consecutivePollErrors: undefined, revisionNote: decision.message,
						...(retryPhase === "bot_review_loop" ? { botFixRound: 0, botReviewRound: 0 } : {}),
						watermark,
					});
				}
				return finishGate(`dismissed feedback → ${retryPhase}`, { ...acknowledge(cp), phase: retryPhase });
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
				validateControl(cp.phase, cmd.command, cmd.phase);
				const target =
					cmd.command === "jump" && cmd.phase && isValidJumpPhase(cmd.phase)
						? cmd.phase
						: (cp.resumePhase ?? "implement");
				if (target === "awaiting_human_decision" || target === "awaiting_ready_ack") {
					const summary = cp.pendingSummary ?? "Resumed gate";
					return parkForAttention(task.id, task.input, cp, runtime, context, {
						targetPhase: target, kind: cp.gateKind ?? (target === "awaiting_ready_ack" ? "ready_for_human_gate" : "stuck_or_failed"),
						statusLine: summary.slice(0, 160), summary, draftReply: cp.pendingDraftReply, pendingFeedback: cp.pendingFeedback,
						retryPhase: cp.pendingRetryPhase, error: cp.pendingError, notificationText: `[shepherd:${task.input.flowId}] ${summary}`,
					});
				}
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
							seq: cp.seq + 1,
							...(resetReviewLoop ? { reviewRound: 0, lastReviewFeedback: cmd.note } : {}),
							...(resetBotFixLoop ? { botFixRound: 0 } : {}),
							...(cmd.command === "jump" && target === "open_draft" ? { prDescription: undefined } : {}),
							...(cmd.prNumber !== undefined ? { prNumber: cmd.prNumber } : {}),
							...(cmd.prUrl !== undefined ? { prUrl: cmd.prUrl } : {}),
							...(cmd.note !== undefined ? { revisionNote: cmd.note } : {}),
							queuedStep: target === "wait_local_slot" ? cp.queuedStep : undefined,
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
						lastSummary: cp.lastSummary,
						lastDiffStat: cp.lastDiffStat,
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
