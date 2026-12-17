import { classifyPrChecks, extractWorkflowRunId } from "../checks.ts";
import { markItemsSeen } from "../feedback.ts";
import type { GitHubGateway, PrSnapshot } from "./github.ts";
import { lifecycle } from "./policy.ts";
import type { StagedReply } from "./tools.ts";
import type { BotWatermark, PRDeliveryCheckpoint, PRDeliveryInput } from "./types.ts";

export const MAX_FLAKE_RERUNS_PER_SHA = 2;

function verify(snapshot: PrSnapshot, cp: PRDeliveryCheckpoint, input: PRDeliveryInput, draft: boolean) {
	if (lifecycle(snapshot) !== (draft ? "bot_review_loop" : "human_review_loop") || snapshot.number !== cp.prNumber ||
		snapshot.headRefName !== input.branch || snapshot.headRefOid !== cp.watermark.lastSha) {
		throw new Error("PR lifecycle, branch or remote HEAD changed; inspect before retrying");
	}
}

export async function rerunFailures(gateway: GitHubGateway, input: PRDeliveryInput, cp: PRDeliveryCheckpoint, snapshot: PrSnapshot) {
	verify(snapshot, cp, input, true);
	const sha = snapshot.headRefOid;
	const wm = cp.watermark;
	const count = wm.flakeRerunSha === sha ? wm.flakeRerunCount ?? 0 : 0;
	if (count >= MAX_FLAKE_RERUNS_PER_SHA) throw new Error(`Flake rerun limit reached on ${sha}`);
	const current = classifyPrChecks(snapshot.checks, snapshot.baseRefName !== input.defaultBranch, input.ignoreChecks, snapshot);
	const assigned = new Set(cp.pendingCiChecks?.map(c => extractWorkflowRunId(c.url)));
	const failed = current.failedChecks.map(c => extractWorkflowRunId(c.url)).filter((id): id is string => !!id && assigned.has(id));
	const ids = [...new Set(failed)].slice(0, MAX_FLAKE_RERUNS_PER_SHA - count);
	if (!ids.length || current.pendingCount || !gateway.rerunFailedJobs) throw new Error("No settled, assigned GitHub Actions failure to rerun");
	for (const id of ids) {
		if (!await gateway.rerunFailedJobs(input.repo, id)) throw new Error(`Could not rerun workflow ${id}`);
	}
	return { ...wm, seenFailedSha: undefined, flakeRerunSha: sha, flakeRerunCount: count + ids.length };
}

/** Validate the entire batch before the first mutation. Never fall back to posting on the PR. */
export async function publishWriter(
	gateway: GitHubGateway, input: PRDeliveryInput, cp: PRDeliveryCheckpoint, replies: readonly StagedReply[],
	beforeWrite: () => Promise<void>,
	onPosted?: (id: string, issue: boolean) => Promise<void>,
): Promise<BotWatermark> {
	const { repo, branch, worktree } = input;
	const number = cp.prNumber;
	const start = cp.writerHead;
	if (!start || !number) throw new Error("Missing writer baseline; inspect legacy work before retrying");
	const head = await gateway.getHeadSha(worktree);
	if (head === start && !replies.length) return cp.watermark;
	const current = await gateway.pollPrSnapshot(repo, number);
	const draft = cp.waitStep === "bot_fix" || cp.waitStep === "revise";
	verify(current, cp, input, draft);
	if (start !== current.headRefOid) throw new Error("Writer did not start on the reviewed HEAD");
	const rebase = cp.readyPush === "conflict";
	if (rebase && (current.mergeable !== "CONFLICTING" || current.baseRefName !== input.baseBranch)) {
		throw new Error("Ready rebase no longer authorized by GitHub");
	}
	const assigned = new Set<string>();
	const batch = replies.map(reply => {
		const matches = cp.pendingFeedback?.filter(item =>
			(!reply.threadId || item.threadId === reply.threadId) && (!reply.commentId || item.commentId === reply.commentId));
		const target = matches?.[0];
		if (!target || matches?.length !== 1 || assigned.has(target.id) || !reply.body.trim()) throw new Error("Unassigned or duplicate reply target");
		assigned.add(target.id);
		if (target.kind === "review_thread") {
			const thread = current.threads.find(t => t.id === target.threadId);
			if (!target.commentId || !thread || thread.isResolved || thread.isOutdated || thread.comments.at(-1)?.id !== target.id) {
				throw new Error("Review thread changed while the writer was working");
			}
			if (reply.resolve && (!draft || thread.comments[0]?.actorKind !== "bot" || thread.comments.some(c => c.actorKind === "human"))) {
				throw new Error("Only Draft bot threads may be resolved");
			}
		} else if (target.kind !== "issue_comment" || reply.resolve || !current.issueComments.some(c => c.id === target.id)) {
			throw new Error("Invalid PR comment target");
		}
		return { target, reply };
	});
	await beforeWrite();
	if (head !== start) {
		await gateway.pushBranch(worktree, branch, { head, ...(draft || rebase ? { lease: current.headRefOid } : {}) });
	}
	let watermark = cp.watermark;
	for (const { target, reply } of batch) {
		const id = target.kind === "review_thread"
			? await gateway.replyToReviewComment(repo, number, target.commentId!, reply.body)
			: await gateway.replyToIssueComment(repo, number, reply.body);
		if (!id) throw new Error("GitHub did not confirm a reply node ID; inspect before retrying");
		watermark = markItemsSeen(watermark, [{ ...target, id }]);
		await onPosted?.(id, target.kind === "issue_comment");
		if (reply.resolve) await gateway.resolveReviewThread(target.threadId!);
	}
	return watermark;
}
