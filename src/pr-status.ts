import { checkDisplayName, isCheckPending, type ClassifiedChecks } from "./checks.ts";
import { firstFailingPeer, formatEta } from "./ci-eta.ts";
import { classifyActor } from "./feedback.ts";
import type { PrSnapshot as FlowSnapshot } from "./flow/github.ts";
import type { FlowSummaryRecord } from "./flow/types.ts";
import { prKey, type IgnoreCheckRule, type PrSnapshot, type PrSummary, type WatchedPr, type WatchStore } from "./types.ts";

/** Only explicit subscriptions participate in passive polling, backlog events and Sentinel. */
export function passiveWatches(store: WatchStore) {
	return Object.fromEntries(Object.entries(store.watchedPrs).filter(([, pr]) => !pr.flowOnly));
}

export function recordFlowPr(store: WatchStore, pr: PrSummary, now: number) {
	const key = prKey(pr.repo, pr.number);
	const prior = store.watchedPrs[key];
	// Replace the whole snapshot (including fields cleared on dequeue); never advance a watch watermark here.
	store.watchedPrs[key] = {
		...pr, addedAt: prior?.addedAt ?? now, lastPolledAt: now,
		flowOnly: prior ? prior.flowOnly : true,
		watermark: prior?.watermark, lastRollupPending: prior?.lastRollupPending,
		onGreen: prior?.onGreen, onGreenArmedAt: prior?.onGreenArmedAt,
		mergeQueueInitialPosition: pr.inMergeQueue ? prior?.mergeQueueInitialPosition : undefined,
	};
}

export function reviewFacts(snapshot: PrSnapshot | FlowSnapshot, viewer?: string | null, bots?: readonly string[]) {
	const decisions = new Map<string, string>();
	for (const review of snapshot.reviews) {
		const human = "actorKind" in review ? review.actorKind === "human" :
			classifyActor(review.authorType, review.authorLogin, viewer ?? null, bots) === "human";
		if (human && ["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(review.state)) {
			decisions.set("author" in review ? review.author : review.authorLogin, review.state);
		}
	}
	const threads = "threads" in snapshot ? snapshot.threads : snapshot.reviewThreads;
	return {
		approvers: [...decisions].filter(([, state]) => state === "APPROVED").map(([author]) => author),
		hasChangesRequested: [...decisions.values()].includes("CHANGES_REQUESTED"),
		unresolvedHumanThreads: threads.filter(t => !t.isResolved && t.comments.some(c => "actorKind" in c ?
			c.actorKind === "human" : classifyActor(c.authorType, c.authorLogin, viewer ?? null, bots) === "human")).length,
	};
}

/** Keep display facts, never check logs, thread bodies or speculative check arrays. */
export function prFacts(snapshot: PrSnapshot | FlowSnapshot, checks: ClassifiedChecks, options: {
	viewerLogin?: string | null; botLogins?: readonly string[]; ignoreChecks?: readonly IgnoreCheckRule[]; isStacked?: boolean;
}) {
	const mq = snapshot.mergeQueueEntry;
	const pending = checks.deduped.find(isCheckPending);
	const { approvers, unresolvedHumanThreads } = reviewFacts(snapshot, options.viewerLogin, options.botLogins);
	return {
		headRefOid: snapshot.headRefOid, mergeable: snapshot.mergeable,
		approvers, unresolvedHumanThreads, requestedReviewers: snapshot.requestedReviewers,
		passedCount: checks.passedCount, pendingCount: checks.pendingCount,
		replacementRuns: checks.superseded.length ? [...new Set(checks.superseded.map(c => c.replacementRunId!))] : undefined,
		failedCheckNames: checks.failures.map(checkDisplayName), pendingCheck: pending && checkDisplayName(pending),
		checksPartial: snapshot.checksPartial || snapshot.checksTruncated,
		mergeQueueState: mq?.state,
		aheadFailingPosition: firstFailingPeer(mq, { baseRefName: snapshot.baseRefName, ignoreChecks: options.ignoreChecks, isStacked: options.isStacked }),
		mergeQueuePeers: mq?.peers?.filter(p => p.position !== mq.position).map(p =>
			`#${p.position}${p.prNumber ? ` PR #${p.prNumber}` : ""} ${stateLabel(p.state)}`),
	};
}

export function watchedSummary(pr: WatchedPr): PrSummary {
	const wm = pr.watermark;
	if (pr.headRefOid) return pr;
	return {
		...pr, headRefOid: wm?.headRefOid,
		checkState: pr.checkState === "unknown" && pr.lastRollupPending ? "pending" : pr.checkState,
		failedCheckNames: pr.failedCheckNames ?? (pr.checkState === "failing" && wm && wm.seenFailedChecksSha === wm.headRefOid ? wm.seenFailedCheckNames : undefined),
	};
}

type FlowRef = Pick<FlowSummaryRecord, "repo" | "prNumber" | "prUrl" | "branch" | "baseBranch" | "title" | "observed" | "reviewState" | "pendingCi">;

/** V1 ledgers may predate the first shared poll. Don't invent a queue position or a live deadline. */
export function flowPr(store: WatchStore, flow: FlowRef): PrSummary | undefined {
	if (!flow.prNumber) return;
	const key = prKey(flow.repo, flow.prNumber);
	const watched = store.watchedPrs[key];
	if (watched?.headRefOid) return watched;
	const fallback = watched ? watchedSummary(watched) : store.epic?.discoveredPrs[key];
	const state = flow.reviewState;
	return {
		repo: flow.repo, number: flow.prNumber, title: flow.title, url: flow.prUrl ?? "",
		headRefName: flow.branch, baseRefName: flow.baseBranch, isDraft: false, ...fallback,
		headRefOid: flow.observed?.headSha || fallback?.headRefOid,
		checkState: state === "failed" ? "failing" : flow.pendingCi || state === "ci" ? "pending" :
			state === "approved" ? "green" : fallback?.checkState ?? "unknown",
		inMergeQueue: state === "queued" || fallback?.inMergeQueue,
		reviewDecision: state === "approved" ? "APPROVED" : fallback?.reviewDecision,
		conflicting: state === "conflict" || fallback?.conflicting,
	};
}

function stateLabel(state?: string): string | undefined {
	return state?.replaceAll("_", " ").toLowerCase().replace(/^./, c => c.toUpperCase());
}

export function queueHint(pr: Pick<PrSummary, "mergeQueueEta" | "mergeQueueState" | "aheadFailingPosition">): string {
	const eta = pr.mergeQueueEta;
	const ahead = pr.aheadFailingPosition ?? eta?.aheadFailingPosition;
	return [eta ? formatEta(eta) : "", ahead ? `⚠ #${ahead} failing` : "", stateLabel(pr.mergeQueueState)]
		.filter(Boolean).join(" · ");
}

export function prDetails(pr: PrSummary, legacyStatus?: string): string[] {
	const lines: string[] = [];
	const lastPoll = pr.passedCount === undefined ? legacyStatus?.replace(/ pending · pending\)/, " pending)") : undefined;
	if (lastPoll && /^(in merge queue|waiting on CI)/.test(lastPoll)) lines.push(`Last poll: ${lastPoll}`);
	if (pr.inMergeQueue && (!lastPoll?.startsWith("in merge queue") || pr.mergeQueueEta || pr.mergeQueuePosition)) {
		lines.push([pr.mergeQueuePosition ? `Queue #${pr.mergeQueuePosition}` : "In merge queue", queueHint(pr),
			pr.mergeQueueEta?.bottleneck].filter(Boolean).join(" · "));
		if (pr.mergeQueuePeers?.length) {
			const peers = pr.mergeQueuePeers;
			lines.push(`Speculative peers: ${peers.slice(0, 4).join(" · ")}${peers.length > 4 ? ` +${peers.length - 4} more` : ""}`);
		}
	}
	const failed = pr.failedCheckNames ?? [];
	const counts = pr.passedCount === undefined ? "" : `${pr.passedCount} passed · ${pr.pendingCount ?? 0} pending · ${failed.length} failing${pr.checksPartial ? " (partial)" : ""}`;
	const eta = pr.ciEta && formatEta(pr.ciEta);
	const state = pr.checkState === "pending" && eta ? eta : pr.checkState;
	lines.push([`CI ${state}`, eta !== state && eta, pr.ciEta?.bottleneck, counts].filter(Boolean).join(" · "));
	for (const id of pr.replacementRuns ?? []) lines.push(`Cancelled run superseded: https://github.com/${pr.repo}/actions/runs/${id}`);
	if (failed.length) lines.push(`Failing: ${failed.join(" · ")}`);
	if (pr.pendingCheck && !pr.ciEta?.bottleneck) lines.push(`Pending: ${pr.pendingCheck}`);
	const people = (names: string[]) => names.map(n => `@${n}`).join(", ");
	const decision = stateLabel(pr.reviewDecision ?? undefined);
	const reviews = [pr.isDraft && "Draft", decision === "Approved" && pr.approvers?.length ? "" : decision,
		pr.approvers?.length && `Approved by ${people(pr.approvers)}`, pr.requestedReviewers?.length && `Requested: ${people(pr.requestedReviewers)}`,
		pr.unresolvedHumanThreads !== undefined && `${pr.unresolvedHumanThreads} unresolved human thread${pr.unresolvedHumanThreads === 1 ? "" : "s"}`,
		pr.conflicting ? "Conflict" : pr.mergeable === "UNKNOWN" ? "Mergeability unknown" : stateLabel(pr.mergeable)].filter(Boolean);
	if (reviews.length) lines.push(reviews.join(" · "));
	lines.push(`${pr.headRefName} → ${pr.baseRefName}${pr.headRefOid ? ` · ${pr.headRefOid.slice(0, 10)}` : ""}`);
	if (pr.url) lines.push(pr.url);
	return lines;
}
