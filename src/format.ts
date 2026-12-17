/**
 * Formatting for wake messages, tool status reports, footer badges, and TUI widgets.
 */

import type { Theme } from "@earendil-works/pi-coding-agent";
import { formatEtaCalibrationSummary, formatEtaCountdown } from "./ci-eta.ts";
import { decisionSummary, type DecisionRow } from "./decisions.ts";
import { formatRelativeDuration } from "./sentinel/types.ts";
import { resolveWorktreeForBranch } from "./diff.ts";
import type { BacklogItem, WatchStore, WorktreeInfo, WorktreeResolution } from "./types.ts";

export interface NapTimer {
	kind: "idle" | "retry";
	reason: string;
	at: number;
}

export function formatNapState(timer: NapTimer | undefined, blocked?: string, now = Date.now()): string {
	if (blocked) return `blocked by ${blocked}`;
	if (!timer || timer.at <= now) return "checking eligibility";
	const left = timer.at - now;
	if (timer.kind === "retry") return `${timer.reason} · recheck in ${Math.ceil(left / 1000)}s`;
	const duration = formatRelativeDuration(left);
	return `eligible in ${duration.startsWith("<") ? "" : "~"}${duration} (${timer.reason})`;
}

export function formatDecisionReport(rows: DecisionRow[]): string {
	const lines = [decisionSummary(rows)];
	for (const row of rows) {
		if (row.tier >= 2) break;
		const tag = row.flow?.repo ?? row.item?.repo ?? row.pr?.repo ?? "";
		const staged = row.item?.draftReply || row.flow?.hasDraftReply ? " · draft not posted" : "";
		lines.push(`- ${tag}${row.tag} · ${row.label}${staged} · ${row.title.replace(/\s+/g, " ")}`);
	}
	return lines.join("\n");
}

function formatWorktreeLine(res: WorktreeResolution): string {
	if (res.worktreePath) {
		if (res.external) {
			const localHint = res.siblingWorktreeHint
				? `; local stack worktree: \`${res.siblingWorktreeHint.path}\` (\`${res.siblingWorktreeHint.branch}\`)`
				: "";
			return `Worktree: \`${res.worktreePath}\` [external — outside project root, branch is checked out there${localHint}]`;
		}
		return `Worktree: \`${res.worktreePath}\``;
	}
	if (res.siblingWorktreeHint) {
		return `Worktree: (branch not directly checked out; stacked sibling \`${res.siblingWorktreeHint.branch}\` is at \`${res.siblingWorktreeHint.path}\`)`;
	}
	return "Worktree: (not checked out locally)";
}

/**
 * Build the self-contained wake message injected when auto-wake dispatches an event.
 */
export function formatWakeMessage(item: BacklogItem, worktreeRes: WorktreeResolution): string {
	const lines: string[] = [
		`[shepherd] Event #${item.id} on ${item.repo}#${item.prNumber} (${item.prTitle})`,
		`URL: ${item.prUrl}`,
		`Branch: \`${item.headRefName}\` -> \`${item.baseRefName}\` (head \`${item.headSha.slice(0, 7) || "?"}\`)`,
		formatWorktreeLine(worktreeRes),
		`Event: ${item.kind} (${item.actorKind}${item.actorLogin ? `: @${item.actorLogin}` : ""}) — ${item.summary}`,
	];

	if (item.details.reviewBody) {
		lines.push("", "Review summary:", item.details.reviewBody);
	}

	if (item.details.threads && item.details.threads.length > 0) {
		lines.push("", `Review threads (${item.details.threads.length}):`);
		for (const t of item.details.threads) {
			const loc = t.line !== null ? `${t.path}:${t.line}` : t.path || "(file)";
			const outdatedTag = t.isOutdated ? " [outdated]" : "";
			lines.push(`- \`${loc}\`${outdatedTag} (thread \`${t.threadId}\`):`);
			for (const c of t.comments) {
				const indented = c.body
					.split(/\r?\n/)
					.map((l) => `    ${l}`)
					.join("\n");
				lines.push(`  @${c.author} (${c.actorKind}):\n${indented}`);
			}
		}
	}

	if (item.details.issueCommentBody) {
		lines.push("", `Comment by @${item.actorLogin ?? "unknown"}:`, item.details.issueCommentBody);
	}

	if (item.details.failedChecks && item.details.failedChecks.length > 0) {
		lines.push("", `Failed checks (${item.details.failedChecks.length}):`);
		for (const c of item.details.failedChecks) {
			const label = c.workflowName ? `${c.workflowName} / ${c.name}` : c.name;
			const urlPart = c.detailsUrl ? ` — ${c.detailsUrl}` : "";
			lines.push(`- ${label} (${c.conclusion})${urlPart}`);
		}
	}

	if (item.kind === "ci_passed") {
		if (item.details.onGreenNote) {
			lines.push("", `Armed one-shot CI-green action: ${item.details.onGreenNote}`);
		} else {
			lines.push("", "Armed one-shot notification: CI is now green on this PR.");
		}
	}

	if (item.kind === "pr_approved") {
		lines.push(
			"",
			`PR #${item.prNumber} was approved${item.actorLogin ? ` by @${item.actorLogin}` : ""}. Check whether CI is green, any remaining unresolved review threads are handled, and whether it targets \`main\` (ready to merge/enqueue or park for user ack) vs. being stacked on an unmerged parent PR.`
		);
	}

	if (item.kind === "pr_merged") {
		const queueNote = item.details.mergedFromQueue ? " from the merge queue" : "";
		lines.push("", `PR #${item.prNumber} was merged into \`${item.details.mergedInto ?? item.baseRefName}\`${queueNote} and automatically unwatched.`);
		if (item.details.stackedChildren && item.details.stackedChildren.length > 0) {
			lines.push("Affected stacked child PR(s):");
			for (const c of item.details.stackedChildren) {
				const note = c.retargeted ? `retargeted to \`${c.baseRefName}\`` : `still based on \`${c.baseRefName}\` (needs retarget/rebase)`;
				lines.push(`- #${c.prNumber} (\`${c.headRefName}\`) — ${note}`);
			}
		}
	}

	lines.push("", "Routing & exit doors:");
	if (item.kind === "pr_approved") {
		lines.push(
			"- Check readiness (CI green, unresolved threads, base branch / stack order); enqueue/act or park for user merge ack as appropriate, then call `done` or `park`."
		);
	} else if (item.kind === "pr_merged") {
		lines.push(
			"- Confirm the merge to the user and handle any stacked child PR rebase/retarget if needed, then call `done`."
		);
	} else if (item.actorKind === "bot" || item.actorKind === "ci") {
		lines.push(
			"- Automated feedback / CI: handle actionable findings directly (fix & verify in the PR's worktree/checkout, push, and reply/resolve bot threads via `gh` if needed), or call `done` immediately if purely informational / passing."
		);
	} else if (item.actorKind === "self") {
		lines.push(
			"- This is the PR author's own review comment: treat as a direct instruction to act on (or park if genuinely ambiguous)."
		);
	} else {
		lines.push(
			"- Human review feedback: handle simple/obvious fixes (typos, nits, clear bugs) directly — fix, verify, push, and post a brief factual reply."
		);
		lines.push(
			"- Anything substantial (design trade-offs, scope, pushback, real questions needing human judgment): inspect read-only and **park** it — do NOT post a reply to the reviewer or push contentious changes."
		);
	}
	lines.push(
		`- When finished, call \`shepherd({ action: "done", id: ${item.id}, note: "..." })\`.`,
		`- If it needs user ack/decision, call \`shepherd({ action: "park", id: ${item.id}, summary: "...", draftReply: "..." })\` so the loop can move on to other PRs.`
	);

	return lines.join("\n");
}

export function formatItemDetail(item: BacklogItem, worktreeRes: WorktreeResolution): string {
	const lines: string[] = [
		`Item #${item.id} [${item.status}] — ${item.repo}#${item.prNumber} (${item.prTitle})`,
		`URL: ${item.prUrl}`,
		`Branch: ${item.headRefName} -> ${item.baseRefName} (head ${item.headSha.slice(0, 7) || "?"})`,
		formatWorktreeLine(worktreeRes),
		`Event: ${item.kind} (${item.actorKind}${item.actorLogin ? `: @${item.actorLogin}` : ""}) — ${item.summary}`,
	];

	if (item.parkedSummary) lines.push("", `Parked summary: ${item.parkedSummary}`);
	if (item.draftReply) lines.push("", "Draft reply:", item.draftReply);
	if (item.resolutionNote) lines.push("", `Resolution: ${item.resolutionNote}`);
	if (item.details.reviewBody) lines.push("", "Review body:", item.details.reviewBody);
	if (item.details.issueCommentBody) lines.push("", "Comment:", item.details.issueCommentBody);

	if (item.details.threads && item.details.threads.length > 0) {
		lines.push("", `Review threads (${item.details.threads.length}):`);
		for (const t of item.details.threads) {
			const loc = t.line !== null ? `${t.path}:${t.line}` : t.path;
			lines.push(`- ${loc} (${t.threadId}):`);
			for (const c of t.comments) {
				lines.push(`    @${c.author}: ${c.body}`);
			}
		}
	}

	if (item.details.failedChecks && item.details.failedChecks.length > 0) {
		lines.push("", `Failed checks (${item.details.failedChecks.length}):`);
		for (const c of item.details.failedChecks) {
			const label = c.workflowName ? `${c.workflowName} / ${c.name}` : c.name;
			lines.push(`- ${label} (${c.conclusion})${c.detailsUrl ? ` — ${c.detailsUrl}` : ""}`);
		}
	}

	return lines.join("\n");
}

export function formatStatusReport(
	store: WatchStore,
	worktrees: WorktreeInfo[],
	armed: boolean,
	dispatchedIds: ReadonlySet<number>,
	options: { includeDone?: boolean } = {}
): string {
	const watchedList = Object.values(store.watchedPrs).sort((a, b) => a.number - b.number);
	const needsYou = store.items.filter((i) => i.status === "needs_you");
	const open = store.items.filter((i) => i.status === "open");
	const done = store.items.filter((i) => i.status === "done").slice(-10);

	const lines: string[] = [
		`Shepherd: ${armed ? "AUTO-WAKE ON" : "AUTO-WAKE OFF (collect only)"} · ${watchedList.length} PR(s) watched · ${open.length} open · ${needsYou.length} needs you`,
	];

	if (watchedList.length > 0) {
		lines.push("", "Watched PRs:");
		for (const pr of watchedList) {
			const wt = resolveWorktreeForBranch(pr.headRefName, worktrees, store.watchedPrs, store.projectRoot);
			let wtTag = "";
			if (wt.worktreePath) {
				wtTag = wt.external
					? ` · wt(ext): ${wt.worktreePath}${wt.siblingWorktreeHint ? ` (local stack: ${wt.siblingWorktreeHint.path})` : ""}`
					: ` · wt: ${wt.worktreePath}`;
			} else if (wt.siblingWorktreeHint) {
				wtTag = ` · stack wt: ${wt.siblingWorktreeHint.path}`;
			}
			const greenTag = pr.onGreen
				? ` [onGreen${typeof pr.onGreen === "string" ? `: ${pr.onGreen}` : ""}]`
				: "";
			const draftTag = pr.isDraft ? " [draft]" : "";
			const mqPos = pr.mergeQueuePosition && pr.mergeQueuePosition > 1 ? ` #${pr.mergeQueuePosition}` : "";
			const mqEta = pr.mergeQueueEta ? ` ${formatEtaCountdown(pr.mergeQueueEta.etaAt)}` : "";
			const mqAheadWarn =
				pr.mergeQueueEta?.aheadFailingPosition !== undefined
					? ` ⚠ #${pr.mergeQueueEta.aheadFailingPosition} failing`
					: "";
			const queueTag = pr.inMergeQueue ? ` [merge queue${mqPos}${mqEta}${mqAheadWarn}]` : "";
			const ciEtaPart = pr.ciEta
				? ` ${formatEtaCountdown(pr.ciEta.etaAt)}${pr.ciEta.waitingForRunner ? " queued" : ""}${pr.ciEta.bottleneck ? ` · ${pr.ciEta.bottleneck}` : ""}`
				: "";
			const pendingTag = pr.lastRollupPending && !pr.inMergeQueue ? ` [CI running${ciEtaPart}]` : "";
			lines.push(
				`- ${pr.repo}#${pr.number}${draftTag}${queueTag}${pendingTag}${greenTag} (${pr.headRefName} -> ${pr.baseRefName})${wtTag} — ${pr.title}`
			);
		}
	} else {
		lines.push("", "No PRs watched yet. Use `shepherd({ action: \"watch\", epic: true })` or `/shepherd`.");
	}

	if (needsYou.length > 0) {
		lines.push("", `Needs your ack (${needsYou.length}):`);
		for (const item of needsYou) {
			const draftTag = item.draftReply ? ` [draft saved — status(id:${item.id}) to view]` : "";
			lines.push(`- #${item.id} [PR #${item.prNumber}] ${item.summary}${draftTag}`);
			if (item.parkedSummary) lines.push(`    Summary: ${item.parkedSummary}`);
		}
	}

	if (open.length > 0) {
		lines.push("", `Open backlog (${open.length}):`);
		for (const item of open) {
			const wt = resolveWorktreeForBranch(item.headRefName, worktrees, store.watchedPrs, store.projectRoot);
			const inFlightTag = dispatchedIds.has(item.id) ? " [in-flight]" : "";
			const wtTag = wt.worktreePath ? ` · wt: ${wt.worktreePath}` : "";
			lines.push(
				`- #${item.id}${inFlightTag} [PR #${item.prNumber} · ${item.kind} · ${item.actorKind}] ${item.summary}${wtTag}`
			);
			if (item.details.threads && item.details.threads.length > 0) {
				for (const t of item.details.threads.slice(0, 5)) {
					const loc = t.line !== null ? `${t.path}:${t.line}` : t.path;
					const preview = (t.comments[0]?.body ?? "").replace(/\s+/g, " ").slice(0, 140);
					lines.push(`    • ${loc} (${t.threadId}): ${preview}`);
				}
				if (item.details.threads.length > 5) {
					lines.push(`    • … and ${item.details.threads.length - 5} more thread(s)`);
				}
			}
			if (item.details.failedChecks && item.details.failedChecks.length > 0) {
				const names = item.details.failedChecks
					.slice(0, 6)
					.map((c) => (c.workflowName ? `${c.workflowName}/${c.name}` : c.name))
					.join(", ");
				lines.push(`    • Checks: ${names}`);
			}
			if (item.details.issueCommentBody) {
				lines.push(`    • Comment: ${item.details.issueCommentBody.replace(/\s+/g, " ").slice(0, 180)}`);
			}
		}
	}

	if (options.includeDone && done.length > 0) {
		lines.push("", `Recently done (${done.length}):`);
		for (const item of done.reverse()) {
			const note = item.resolutionNote ? ` — ${item.resolutionNote}` : "";
			lines.push(`- #${item.id} [PR #${item.prNumber}] ${item.summary}${note}`);
		}
	}

	const calLines = formatEtaCalibrationSummary(store.ciStats);
	if (calLines.length > 0) {
		lines.push("", ...calLines);
	}

	return lines.join("\n");
}

export function buildFooterBadge(
	store: WatchStore,
	armed: boolean,
	polling: boolean,
	theme: Theme,
	activeFlowCount = 0,
	parkedFlowCount = 0
): string | undefined {
	const watchedCount = Object.keys(store.watchedPrs).length;
	const openCount = store.items.filter((i) => i.status === "open").length;
	const needsYouCount = store.items.filter((i) => i.status === "needs_you").length;

	if (watchedCount === 0 && openCount === 0 && needsYouCount === 0 && activeFlowCount === 0) {
		if (store.epic) {
			const prCount = Object.keys(store.epic.discoveredPrs).length;
			const prText = `${prCount} PR${prCount === 1 ? "" : "s"}`;
			const issueText = `${store.epic.totalOpenIssues} issue${store.epic.totalOpenIssues === 1 ? "" : "s"}`;
			return theme.fg("dim", `▸ ${prText} · ${issueText}`);
		}
		return undefined;
	}

	const parts: string[] = [];
	const prLabel = `${watchedCount} PR${watchedCount === 1 ? "" : "s"}`;
	parts.push(armed ? theme.fg("accent", `👁 ${prLabel}·auto`) : theme.fg("dim", `👁 ${prLabel}`));

	if (activeFlowCount > 0) {
		const agentLabel = `${activeFlowCount} ${activeFlowCount === 1 ? "agent" : "agents"}`;
		parts.push(
			parkedFlowCount > 0
				? theme.fg("warning", `✦ ${agentLabel} (⚠${parkedFlowCount})`)
				: theme.fg("accent", `✦ ${agentLabel}`)
		);
	}

	if (openCount > 0) {
		parts.push(theme.fg("accent", `${openCount} open`));
	}
	if (needsYouCount > 0) {
		parts.push(theme.fg("warning", `⚠ ${needsYouCount} ack`));
	}
	if (polling) {
		parts.push(theme.fg("dim", "…"));
	}

	return parts.join(theme.fg("dim", " · "));
}

export function buildWidgetLines(
	store: WatchStore,
	armed: boolean,
	polling: boolean,
	dispatchedIds: ReadonlySet<number>,
	theme: Theme
): string[] {
	const watchedCount = Object.keys(store.watchedPrs).length;
	const needsYou = store.items.filter((i) => i.status === "needs_you");
	const open = store.items.filter((i) => i.status === "open");

	const modeTag = armed ? theme.fg("success", "auto-wake on") : theme.fg("dim", "collect only");
	const pollTag = polling ? theme.fg("dim", " · polling…") : "";
	const lines: string[] = [
		`${theme.fg("accent", theme.bold("👁 Shepherd"))} ${theme.fg("dim", `(${watchedCount} PR${watchedCount === 1 ? "" : "s"} · `)}${modeTag}${theme.fg("dim", ")")}${pollTag}`,
	];

	if (needsYou.length > 0) {
		lines.push(`  ${theme.fg("warning", theme.bold(`Needs your ack (${needsYou.length}):`))}`);
		for (const item of needsYou.slice(0, 4)) {
			const detail = item.parkedSummary ? ` — ${item.parkedSummary}` : ` — ${item.summary}`;
			lines.push(
				`    ${theme.fg("warning", "⚠")} ${theme.fg("accent", `#${item.id}`)} ${theme.fg("muted", `PR #${item.prNumber}`)}${detail}`
			);
		}
		if (needsYou.length > 4) {
			lines.push(theme.fg("dim", `    … and ${needsYou.length - 4} more`));
		}
	}

	if (open.length > 0) {
		lines.push(`  ${theme.fg("muted", theme.bold(`Open backlog (${open.length}):`))}`);
		for (const item of open.slice(0, 4)) {
			const inFlight = dispatchedIds.has(item.id) ? ` ${theme.fg("accent", "[working]")}` : "";
			lines.push(
				`    ${theme.fg("muted", "•")} ${theme.fg("accent", `#${item.id}`)} ${theme.fg("muted", `PR #${item.prNumber}`)}${inFlight} ${item.summary}`
			);
		}
		if (open.length > 4) {
			lines.push(theme.fg("dim", `    … and ${open.length - 4} more`));
		}
	}

	if (needsYou.length === 0 && open.length === 0) {
		lines.push(theme.fg("dim", "  Backlog empty — waiting for new reviews or CI events."));
	}

	lines.push(theme.fg("dim", "  /shepherd · /shepherd on|off · /shepherd refresh · /shepherd hide"));
	return lines;
}
