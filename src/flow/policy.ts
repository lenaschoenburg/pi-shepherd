import { classifyPrChecks } from "../checks.ts";
import { collectNewBotFeedback, collectNewHumanAndSelfFeedback, markAllSnapshotNoiseSeen, markItemsSeen } from "../feedback.ts";
import { assertPrRevision, type PrSnapshot } from "./github.ts";
import type { BotWatermark, GateDecisionValue, IgnoreCheckRule, JumpablePhase, PRDeliveryCheckpoint as Checkpoint, PRDeliveryInput, QueuedAgentStep } from "./types.ts";

export function lifecycle(snapshot: PrSnapshot) {
	if (snapshot.state === "CLOSED") return "aborted";
	if (snapshot.state === "MERGED") return "done";
	if (snapshot.state !== "OPEN" || typeof snapshot.isDraft !== "boolean" || !snapshot.headRefOid) throw new Error("Incomplete PR lifecycle");
	return snapshot.isDraft ? "bot_review_loop" : "human_review_loop";
}

export function checkFacts(snapshot: PrSnapshot, input: PRDeliveryInput, rules: IgnoreCheckRule[]) {
	const checks = classifyPrChecks(snapshot.checks, snapshot.baseRefName !== input.defaultBranch, rules, snapshot);
	return { checks, siblings: checks.activeSiblings, settledRed: checks.state === "failure" && !checks.pendingCount };
}

export function draftPlan(snapshot: PrSnapshot, cp: Checkpoint, input: PRDeliveryInput, rules: IgnoreCheckRule[]) {
	const { checks, siblings, settledRed } = checkFacts(snapshot, input, rules);
	const watermark = markAllSnapshotNoiseSeen(snapshot, cp.watermark);
	if (checks.state === "success") {
		delete watermark.seenFailedSha;
		delete watermark.waitCount;
		delete watermark.waitSha;
	} else if (checks.state === "pending" && watermark.waitSha !== snapshot.headRefOid) {
		delete watermark.seenFailedSha;
	}
	const maxBotReviewRounds = input.maxBotReviewRounds ?? 2;
	const botReviewCapReached = (cp.botReviewRound ?? 0) >= maxBotReviewRounds;
	const botFeedback = botReviewCapReached ? [] : collectNewBotFeedback(snapshot, watermark);
	const unresolvedBotThreads = snapshot.threads.filter(t => !t.isResolved && !t.isOutdated && t.comments.at(-1)?.actorKind === "bot");
	const copilotEffort = input.prConfig.copilotReview;
	const copilotSatisfied = copilotEffort === false || botReviewCapReached || !!watermark.copilotCompleted || watermark.copilotReviewedForSha === snapshot.headRefOid;
	const hasNewCiFailure = settledRed && watermark.seenFailedSha !== snapshot.headRefOid;
	const ready = checks.state === "success" && copilotSatisfied && (botReviewCapReached || !unresolvedBotThreads.length);
	return { watermark, checks, siblings, settledRed, hasNewCiFailure, botFeedback, maxBotReviewRounds, botReviewCapReached,
		unresolvedBotThreads, copilotEffort, copilotSatisfied, ready };
}

/** Only these observations can produce automatic work on a Ready PR. */
export function readyPlan(snapshot: PrSnapshot, cp: Checkpoint, input: PRDeliveryInput, rules: IgnoreCheckRule[]) {
	const { checks, settledRed } = checkFacts(snapshot, input, rules);
	const { human, self, bot, ignored } = collectNewHumanAndSelfFeedback(snapshot, cp.watermark);
	const watermark = markItemsSeen(cp.watermark, [...bot, ...ignored]);
	watermark.lastSha = snapshot.headRefOid;
	watermark.wasInMergeQueue = snapshot.inMergeQueue;
	watermark.reviewersTrimmedInHumanLoop = true;
	if (checks.state === "success") delete watermark.seenFailedSha;
	if (settledRed && watermark.seenFailedSha === snapshot.headRefOid) {
		return { kind: "stalled", watermark, checks } as const;
	}
	const hasConflict = snapshot.mergeable === "CONFLICTING" && watermark.conflictNotifiedForSha !== snapshot.headRefOid;
	const mqEjected = cp.watermark.wasInMergeQueue && !snapshot.inMergeQueue;
	if (settledRed || hasConflict || mqEjected || self.length) {
		if (settledRed) watermark.seenFailedSha = snapshot.headRefOid;
		if (hasConflict) watermark.conflictNotifiedForSha = snapshot.headRefOid;
		const reason = [settledRed && "CI failure", hasConflict && "merge conflict", mqEjected && "merge-queue ejection",
			self.length && `${self.length} author comment(s)`].filter(Boolean).join(" + ");
		return { kind: "fix", watermark, checks, reason, hasConflict, feedback: self, failedChecks: settledRed ? checks.failedChecks : [] } as const;
	}
	if (human.length) return { kind: "triage", watermark, checks, feedback: human } as const;
	return { kind: "sleep", watermark, checks } as const;
}

export function recoveryPhase(cp: Checkpoint, fallback: JumpablePhase): JumpablePhase {
	if (cp.phase === "awaiting_human_decision") return cp.pendingRetryPhase ?? fallback;
	if (cp.phase !== "wait_agent" && cp.phase !== "wait_local_slot") return fallback;
	const step = cp.phase === "wait_local_slot" ? cp.queuedStep?.step : cp.waitStep;
	switch (step) {
		case "bot_fix": case "revise": case "describe_ready": case "ci_triage": return "bot_review_loop";
		case "human_triage": case "human_fix": return "human_review_loop";
		case "describe_draft": return "open_draft";
		default: return step ?? (cp.prNumber ? "bot_review_loop" : fallback);
	}
}

export function validateControl(phase: string, command: string, target?: string) {
	if (command === "resume" && phase !== "paused") throw new Error("Can only resume a paused flow");
	if (command === "pause" && phase === "paused") throw new Error("Flow is already paused");
	if (command === "jump" && target === "ready_for_human") throw new Error("Jump to awaiting_ready_ack; Ready requires approval");
}

export function isHumanGate(cp: Checkpoint): boolean {
	return cp.gateKind === "human_feedback" || (!cp.gateKind && !cp.pendingError && !!cp.pendingFeedback?.length);
}

/** The checkpoint can still be current locally while GitHub has moved on. */
export function checkPublicGate(snapshot: PrSnapshot, cp: Checkpoint, input: PRDeliveryInput) {
	if (cp.watermark.lastSha) assertPrRevision(snapshot, {
		headRefOid: cp.watermark.lastSha, headRefName: input.branch, baseRefName: cp.baseBranch || input.baseBranch,
	});
	if (cp.phase !== "awaiting_human_decision") return;
	const target = cp.pendingFeedback![0]!;
	const { human } = collectNewHumanAndSelfFeedback(snapshot, cp.watermark);
	if (!human.some(item => item.kind === target.kind && item.id === target.id && item.commentId === target.commentId &&
		item.threadId === target.threadId && item.author === target.author && item.body === target.body)) {
		throw new Error("Reply target changed or is no longer pending. Re-inspect before posting.");
	}
}

export function gateDecision(cp: Checkpoint, value: Partial<GateDecisionValue>): GateDecisionValue {
	const { decision, message, reviewers } = value;
	if (!decision) throw new Error("An explicit gate decision is required");
	if (message !== undefined && decision !== "revise" && decision !== "retry") {
		throw new Error("message is private guidance only. Use revise, or post custom replies with gh and then ignore.");
	}
	const ready = cp.phase === "awaiting_ready_ack";
	if (reviewers && (!ready || decision !== "approve")) throw new Error("reviewers requires Ready approval");
	if (ready) {
		if (decision !== "approve" && decision !== "revise") throw new Error("Ready requires approve or revise");
	} else if (cp.phase === "awaiting_human_decision") {
		const feedback = cp.pendingFeedback ?? [];
		const human = isHumanGate(cp);
		if (decision === "reply") {
			const [target] = feedback;
			if (!human || !cp.prNumber || feedback.length !== 1 || !cp.pendingDraftReply?.trim() ||
				!(target?.kind === "issue_comment" || (target?.kind === "review_thread" && target.commentId))) {
				throw new Error("Reply requires one reviewed draft and one target. For batches use gh + ignore, or revise.");
			}
		} else if (human && decision !== "ignore" && decision !== "revise") {
			throw new Error("Human feedback requires reply, ignore or revise");
		} else if (decision === "ignore" && !feedback.length) {
			throw new Error("There is no feedback to ignore");
		} else if (decision === "approve" && cp.pendingRetryPhase !== "open_draft" && cp.pendingRetryPhase !== "bot_review_loop") {
			throw new Error("This failure cannot be approved");
		}
	} else throw new Error("Flow is not at a gate");
	return { decision, message, reviewers };
}

export function acknowledge(cp: Checkpoint): Checkpoint {
	return { ...cp, watermark: markItemsSeen(cp.watermark, cp.pendingFeedback ?? []), pendingFeedback: undefined, pendingDraftReply: undefined };
}

/** Queued steps already paid for their slot in the previous checkpoint. */
export function admitStep(input: PRDeliveryInput, cp: Checkpoint, step: QueuedAgentStep["step"]): Checkpoint | string {
	if (cp.phase === "wait_local_slot") return cp;
	if (step === "bot_fix") {
		const botFixRound = cp.botFixRound + 1;
		if (botFixRound > input.maxBotFixRounds) return `Reached maxBotFixRounds (${input.maxBotFixRounds}) on Draft PR #${cp.prNumber}`;
		const botReviewRound = (cp.botReviewRound ?? 0) + (cp.pendingFeedback?.length ? 1 : 0);
		if (botReviewRound > (input.maxBotReviewRounds ?? 2)) return "Bot review cap reached";
		return { ...cp, botFixRound, botReviewRound };
	}
	if (step === "human_fix" && cp.phase !== "awaiting_human_decision") {
		const cap = Math.max(1, Math.min(input.maxBotFixRounds, 3));
		const humanAutoFixRounds = (cp.humanAutoFixRounds ?? 0) + 1;
		if (humanAutoFixRounds > cap) return `Ready auto-fix cap (${cap}) reached on PR #${cp.prNumber}`;
		return { ...cp, humanAutoFixRounds };
	}
	return cp;
}

export function ciWait(wm: BotWatermark, pollMs: number) {
	const count = (wm.waitSha === wm.lastSha ? wm.waitCount ?? 0 : 0) + 1;
	const exhausted = count >= 3;
	return {
		watermark: { ...wm, waitSha: wm.lastSha, waitCount: count, seenFailedSha: exhausted ? wm.lastSha : undefined },
		delay: exhausted ? 0 : Math.min(300_000, pollMs * 2 ** (count - 1)),
	};
}

export function copilotAction(wm: BotWatermark, now: number) {
	if (wm.copilotRequestedForSha) {
		return now - (wm.copilotRequestedAt ?? now) >= 30 * 60_000 ? "timeout" : "wait";
	}
	if ((wm.copilotAttempts ?? 0) >= 3) return "exhausted";
	return now < (wm.copilotRetryAt ?? 0) ? "wait" : "request";
}

export function retryWatermark(wm: BotWatermark): BotWatermark {
	return {
		...wm, seenFailedSha: undefined, waitCount: undefined, waitSha: undefined,
		flakeRerunSha: undefined, flakeRerunCount: undefined, conflictNotifiedForSha: undefined,
		copilotAttempts: undefined, copilotRetryAt: undefined, copilotRequestedAt: undefined, copilotRequestedForSha: undefined,
	};
}
