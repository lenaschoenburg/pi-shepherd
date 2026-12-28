import { isDeepStrictEqual } from "node:util";
import type { TaskId, TaskRecord, Tx } from "@earendil-works/pi-durable";
import { formatGitHubReply } from "./github.ts";
import { gateDecision, isHumanGate, validateControl } from "./policy.ts";
import {
	ControlSignal, FlowLedgerDoc, GateDecisionSignal, HelpAnswerSignal,
	type FlowSummaryRecord, type GateDecisionValue, type HumanFeedbackItem, type PRDeliveryCheckpoint, type PRDeliveryInput,
} from "./types.ts";

type Task = TaskRecord<unknown, unknown, unknown> | undefined;
type Decision = GateDecisionValue["decision"];
export type Action = Decision | "answer" | "pause" | "resume";
export type Selection = { action: "answer" | "revise" | "retry"; message?: string }
	| { action: "approve"; reviewers?: string[] } | { action: "pause" | "resume" | "reply" | "ignore" };

export interface ActionMenu {
	flowId: string;
	taskId: number;
	repo: string;
	prNumber?: number;
	headSha?: string;
	branch?: string;
	baseBranch?: string;
	phase: PRDeliveryCheckpoint["phase"];
	key: string;
	choices: Action[];
	answerTaskId?: number;
	question?: string;
	reviewers?: string[];
	trimReviewers?: boolean;
	reply?: { target: HumanFeedbackItem; body: string };
	feedback?: HumanFeedbackItem[];
	summary?: string;
	retryPhase?: string;
}

function sleepingOn(task: Task, signal: string, key: string) {
	return task && !task.abortRequested && task.state.status === "sleeping" &&
		task.state.signals?.some(s => s.signal === signal && s.key === key);
}

/** Only the task's current sleep can authorize a menu. The ledger supplies identity, not permissions. */
export async function actionMenu(flow: FlowSummaryRecord, task: Task, readTask: (id: TaskId) => Promise<Task>): Promise<ActionMenu | undefined> {
	if (flow.nativeStep) return;
	if (!task || task.abortRequested || task.id !== flow.taskId || task.kind !== "pr_flow.delivery" || task.state.status !== "sleeping" ||
		["done", "faulted", "aborted"].includes(flow.phase)) return;
	const cp = task.state.checkpoint as PRDeliveryCheckpoint;
	const input = task.input as PRDeliveryInput;
	const phase = cp.phase === "wait_agent" ? cp.waitStep : cp.phase;
	if (input.flowId !== flow.flowId || input.repo !== flow.repo || phase !== flow.phase) return;
	const base = { flowId: input.flowId, taskId: flow.taskId, repo: input.repo, prNumber: cp.prNumber, phase: cp.phase,
		headSha: cp.watermark?.lastSha ?? cp.reviewHead, branch: input.branch, baseBranch: cp.baseBranch || input.baseBranch };
	const choices: Action[] = [];
	const attention = flow.pendingAttention;
	if (attention?.kind === "ask_coordinator") {
		if (cp.phase !== "wait_agent" || !attention.targetTaskId || !cp.waitConversationId) return;
		const child = await readTask(attention.targetTaskId as TaskId);
		if (!child || child.conversationId !== cp.waitConversationId || !sleepingOn(child, HelpAnswerSignal.name, "answer")) return;
		choices.push("answer");
		return { ...base, choices, key: attention.id, answerTaskId: attention.targetTaskId, question: attention.question ?? attention.summary };
	}
	if (cp.phase === "awaiting_ready_ack" || cp.phase === "awaiting_human_decision") {
		const key = `gate-${cp.seq}`;
		if (flow.gateKey !== key || !sleepingOn(task, GateDecisionSignal.name, key) || cp.prNumber !== flow.prNumber) return;
		const ready = cp.phase === "awaiting_ready_ack";
		const candidates: Decision[] = ready ? ["approve", "revise"] : isHumanGate(cp) ? ["reply", "revise", "ignore"] : ["retry", "revise", "approve"];
		for (const decision of candidates) {
			try { gateDecision(cp, { decision }); } catch { continue; }
			if (decision === "reply") {
				const target = cp.pendingFeedback![0]!;
				if (!Number.isSafeInteger(cp.prNumber) || cp.prNumber! <= 0 ||
					(target.kind === "review_thread" && (!Number.isSafeInteger(target.commentId) || target.commentId! <= 0))) continue;
			}
			choices.push(decision);
		}
		const reviewers = ready ? (cp.reviewersOverride ?? input.prConfig.reviewers).map(r => r.replace(/^@/, "").trim()).filter(Boolean) : undefined;
		const reply = choices.includes("reply") ? { target: cp.pendingFeedback![0]!, body: formatGitHubReply(cp.pendingDraftReply!) } : undefined;
		return { ...base, key, choices, reviewers, reply, feedback: cp.pendingFeedback, summary: cp.pendingSummary,
			retryPhase: cp.pendingRetryPhase, trimReviewers: ready && input.prConfig.trimAutoReviewers };
	}
	const key = `ctl-${cp.seq}`;
	if (flow.controlKey !== key || !sleepingOn(task, ControlSignal.name, key)) return;
	const command = cp.phase === "paused" ? "resume" : "pause";
	validateControl(cp.phase, command);
	choices.push(command);
	return { ...base, choices, key };
}

/** Re-read and signal on the same durable mutation line. Never retarget an old UI selection. */
export async function deliverAction(tx: Tx, expected: ActionMenu, selection: Selection, ownsRunner: () => boolean) {
	const changed = "Flow changed or no longer waiting. Re-inspect before acting.";
	const flow = (await tx.doc(FlowLedgerDoc)).flows[expected.flowId];
	if (!flow || flow.taskId !== expected.taskId) throw new Error(changed);
	const task = await tx.task(flow.taskId as TaskId);
	const menu = await actionMenu(flow, task, id => tx.task(id));
	const { action } = selection;
	if (!task || task.state.status !== "sleeping" || !menu || !menu.choices.includes(action) || !isDeepStrictEqual(menu, expected)) throw new Error(changed);
	if (!ownsRunner()) throw new Error("Runner no longer owned by this session. Re-inspect in the owning session.");
	let result;
	if (action === "answer") {
		if (!menu.answerTaskId) throw new Error(changed);
		const answer = selection.message?.trim();
		if (!answer) throw new Error("A private answer is required");
		result = await tx.signal(menu.answerTaskId as TaskId, HelpAnswerSignal, "answer", { answer });
	} else if (action === "pause" || action === "resume") {
		result = await tx.signal(task.id, ControlSignal, menu.key, { command: action });
	} else {
		const value = {
			decision: action,
			...("message" in selection && selection.message !== undefined ? { message: selection.message } : {}),
			...("reviewers" in selection && selection.reviewers ? { reviewers: selection.reviewers } : {}),
		};
		gateDecision(task.state.checkpoint as PRDeliveryCheckpoint, value);
		result = await tx.signal(task.id, GateDecisionSignal, menu.key, value);
	}
	if (result !== "delivered") throw new Error(changed);
}
