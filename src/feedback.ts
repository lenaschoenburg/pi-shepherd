import type { ActorKind } from "./types.ts";
import type { BotWatermark, HumanFeedbackItem } from "./flow/types.ts";
import type { PrSnapshot } from "./flow/github.ts";

export function threadComments<T extends { id?: string }>(root: T[] = [], tail: T[] = []): T[] {
	return root.length && !tail.some(c => c.id === root[0]?.id) ? [...root, ...tail] : tail;
}

export function isSelfReply(actor: ActorKind, id: string, rootId: string | undefined): boolean {
	return actor === "self" && id !== rootId;
}

export function classifyActor(authorType: string, login: string, viewer: string | null, botLogins?: readonly string[]): ActorKind {
	return classifyActorKind(login, authorType, viewer ?? undefined, botLogins);
}

const KNOWN_BOT_LOGINS = new Set([
	"copilot",
	"copilot-pull-request-reviewer",
	"github-actions",
	"dependabot",
	"renovate",
	"codecov",
	"sonarcloud",
]);

export function classifyActorKind(
	login: string | undefined,
	typename: string | undefined,
	viewer: string | undefined,
	botLogins: readonly string[] = [],
): ActorKind {
	const clean = (login ?? "").trim().toLowerCase();
	if (typename === "Bot" || clean.endsWith("[bot]") || KNOWN_BOT_LOGINS.has(clean) || botLogins.some(name => name.toLowerCase() === clean)) {
		return "bot";
	}
	if (viewer && clean && clean === viewer.trim().toLowerCase()) {
		return "self";
	}
	return "human";
}

export function isCopilotLogin(login: string | undefined): boolean {
	const clean = (login ?? "").trim().toLowerCase();
	return clean === "copilot" || clean === "copilot-pull-request-reviewer" || clean === "copilot-pull-request-reviewer[bot]";
}

export function collectNewBotFeedback(snapshot: PrSnapshot, watermark: BotWatermark): HumanFeedbackItem[] {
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

export function collectNewHumanAndSelfFeedback(
	snapshot: PrSnapshot,
	watermark: BotWatermark,
): { human: HumanFeedbackItem[]; self: HumanFeedbackItem[]; bot: HumanFeedbackItem[]; ignored: HumanFeedbackItem[] } {
	const seenComments = new Set(watermark.seenCommentIds);
	const seenIssue = new Set(watermark.seenIssueCommentIds);
	const seenReviews = new Set(watermark.seenReviewIds);

	const human: HumanFeedbackItem[] = [];
	const self: HumanFeedbackItem[] = [];
	const bot: HumanFeedbackItem[] = [];
	const ignored: HumanFeedbackItem[] = [];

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
			if (!isSelfReply(last.actorKind, last.id, thread.comments[0]?.id)) self.push(item);
		} else {
			bot.push(item);
		}
	}

	for (const review of snapshot.reviews) {
		if (review.state === "PENDING" || seenReviews.has(review.id)) continue;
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
		// Top-level PR conversation comments authored by the PR author (e.g. replying to reviewers)
		// must NEVER trigger automated bot work or self-replies; absorb them silently.
		else if (c.actorKind === "self") ignored.push(item);
		else bot.push(item);
	}

	return { human, self, bot, ignored };
}

export function markItemsSeen(watermark: BotWatermark, items: readonly HumanFeedbackItem[]): BotWatermark {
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

export function markAllSnapshotNoiseSeen(snapshot: PrSnapshot, watermark: BotWatermark): BotWatermark {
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
