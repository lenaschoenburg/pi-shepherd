import type { TaskId, Tx } from "@earendil-works/pi-durable";
import type { DeliveryJob } from "../../roam/delivery.ts";
import { ControlSignal, FlowLedgerDoc, NativeResult, type PRDeliveryCheckpoint, type PRDeliveryInput } from "./types.ts";
import type { StagedReply } from "./tools.ts";

export type StepResult = { answer: string; replies?: StagedReply[]; blocked?: boolean };
export type NativeRequest = { op: "lookup" | "sent" | "report" | "finish" | "block" | "revoke"; workerPid?: number; session: string; ticket: string; result?: StepResult };

function validate(result: StepResult | undefined, step: string): string {
	if (!result || typeof result.answer !== "string" || !result.answer.trim() || result.answer.length > 64000 ||
		(result.blocked !== undefined && typeof result.blocked !== "boolean")) throw new Error("Expected a step report");
	const replies = result.replies ?? [];
	if (!Array.isArray(replies) || replies.length > 32 ||
		(replies.length && (result.blocked || !["bot_fix", "human_fix", "revise"].includes(step)))) throw new Error("Unexpected replies");
	for (const r of replies) {
		if (typeof r?.body !== "string" || !r.body.trim() || r.body.length > 8000 ||
			!Number.isSafeInteger(r.commentId) || !r.commentId || r.commentId < 1 ||
			(r.resolve !== undefined && typeof r.resolve !== "boolean")) throw new Error("Invalid staged reply");
	}
	return JSON.stringify({ answer: result.answer, replies, blocked: result.blocked });
}

// The PR session can only report on its current sleep. It cannot choose a
// task, advance a gate, request a push, or complete a different revision.
export async function nativeRequest(tx: Tx, coordinator: string, request: NativeRequest, owns: () => boolean): Promise<DeliveryJob | null> {
	const flow = Object.values((await tx.doc(FlowLedgerDoc)).flows).find(f => f.native?.session === request.session);
	const job = flow?.nativeStep;
	const binding = flow?.native;
	if (!flow || !binding || binding.coordinator !== coordinator || !job || job.ticket !== request.ticket) throw new Error("Assignment changed");
	const task = await tx.task(flow.taskId as TaskId);
	if (!task || task.kind !== "pr_flow.delivery" || task.abortRequested || task.state.status !== "sleeping" ||
		!task.state.signals?.some(s => s.signal === NativeResult.name && s.key === job.ticket)) throw new Error("Not waiting");
	const cp = task.state.checkpoint as PRDeliveryCheckpoint;
	const input = task.input as unknown as PRDeliveryInput;
	if (cp.phase !== "wait_agent" || cp.waitStep !== flow.phase || cp.waitSignalKey !== job.ticket ||
		input.native?.session !== binding.session || input.flowId !== flow.flowId || input.worktree !== flow.worktree || !owns()) {
		throw new Error("Delivery changed");
	}
	switch (request.op) {
		case "lookup":
			return { ...binding, flowId: flow.flowId, folder: flow.worktree, ticket: job.ticket, step: cp.waitStep,
				prompt: job.sent ? "" : job.prompt, sent: !!job.sent, reported: !!job.result };
		case "revoke":
			if (await tx.signal(task.id, ControlSignal, `ctl-${cp.seq}`, {command:"pause"}) !== "delivered") throw new Error("Assignment already changed");
			break;
		case "sent":
			job.sent = true;
			break;
		case "report": {
			const result = validate(request.result, cp.waitStep);
			if (job.result && job.result !== result) throw new Error("Already reported");
			job.result = result;
			break;
		}
		case "block":
		case "finish": {
			const result = request.op === "block" ? JSON.stringify({ blocked: true, answer: "Native PR session stopped, failed or ended without a step report. Inspect the session before retrying." }) : job.result;
			if (!result || !job.sent || await tx.signal(task.id, NativeResult, job.ticket, { result }) !== "delivered") {
				throw new Error("Not waiting for this report");
			}
			break;
		}
		default: throw new Error("Unknown delivery operation");
	}
	return null;
}
