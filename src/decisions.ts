import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { formatEtaCountdown } from "./ci-eta.ts";
import type { ActiveFlowView } from "./flow/controller.ts";
import { prKey, type BacklogItem, type PrSummary, type WatchStore } from "./types.ts";

export const groups = ["NEEDS YOU", "MERGE CANDIDATES", "WORKING / WAITING", "Waiting for human review"] as const;
type Facts = Pick<PrSummary, "checkState" | "isDraft" | "reviewDecision" | "inMergeQueue" | "ciEta" | "conflicting" | "mergeQueuePosition">;
export interface Decision {
	tier: 0 | 1 | 2 | 3;
	label: string;
}

export function priority(flow?: ActiveFlowView, pr?: Facts, parked = false): Decision {
	if (pr?.conflicting || flow?.reviewState === "conflict") return { tier: 0, label: "Conflict" };
	if (flow?.state === "attention") return { tier: 0, label: flow.badgeText };
	if (parked) return { tier: 0, label: "Needs review" };
	if (flow?.state === "working" || flow?.state === "paused") return { tier: 2, label: flow.badgeText };
	if (pr?.inMergeQueue || flow?.reviewState === "queued") {
		return { tier: 2, label: pr?.mergeQueuePosition ? `Queue #${pr.mergeQueuePosition}` : "In queue" };
	}
	if (flow?.ciWaitAttempt) return { tier: 2, label: `CI wait ${flow.ciWaitAttempt}/3` };
	if (pr?.checkState === "failing" || flow?.reviewState === "failed") return { tier: 2, label: "CI failing" };
	if (flow?.pendingCi || flow?.reviewState === "ci" || pr?.checkState === "pending") {
		return { tier: 2, label: pr?.ciEta?.waitingForRunner ? "CI queued" : pr?.ciEta ? `CI ${formatEtaCountdown(pr.ciEta.etaAt)}` : "CI pending" };
	}
	if (pr?.reviewDecision === "CHANGES_REQUESTED") return { tier: 0, label: "Changes requested" };
	if (!pr?.isDraft && (!flow || flow.phase === "human_review_loop") &&
		(flow?.reviewState === "approved" || (!flow?.reviewState && pr?.reviewDecision === "APPROVED" && pr.checkState === "green"))) {
		return { tier: 1, label: "Approved" };
	}
	if (flow && flow.phase !== "human_review_loop") return { tier: 2, label: flow.badgeText };
	if (pr?.isDraft) return { tier: 2, label: "Draft" };
	return { tier: 3, label: "In review" };
}

export interface DecisionRow extends Decision {
	id: string;
	tag: string;
	title: string;
	flow?: ActiveFlowView;
	item?: BacklogItem;
	pr?: PrSummary;
}

export function decisionRows(store: WatchStore, flows: ActiveFlowView[]): DecisionRow[] {
	const rows: DecisionRow[] = [];
	const owned = new Set<string>();
	for (const flow of flows) {
		const key = flow.prNumber && prKey(flow.repo, flow.prNumber);
		const pr = key ? store.watchedPrs[key] ?? store.epic?.discoveredPrs[key] : undefined;
		if (key) owned.add(key);
		rows.push({ id: `flow:${flow.flowId}`, tag: flow.prNumber ? `#${flow.prNumber}` : flow.branch,
			title: flow.title, flow, pr, ...priority(flow, pr) });
	}
	for (const item of store.items) {
		if (item.status === "done") continue;
		const parked = item.status === "needs_you";
		rows.push({ id: `item:${item.id}`, tag: `#${item.prNumber}`, title: item.parkedSummary ?? item.summary, item,
			tier: parked ? 0 : 2, label: parked ? "Feedback" : "Backlog" });
	}
	for (const [key, pr] of Object.entries(store.watchedPrs)) {
		if (owned.has(key)) continue;
		rows.push({ id: `pr:${key}`, tag: `#${pr.number}`, title: pr.title, pr, ...priority(undefined, pr) });
	}
	return rows.sort((a, b) => a.tier - b.tier || Number(b.flow?.state === "working") - Number(a.flow?.state === "working") ||
		a.tag.localeCompare(b.tag, undefined, { numeric: true }) || a.id.localeCompare(b.id));
}

export function decisionSummary(rows: DecisionRow[]): string {
	return groups.map((label, i) => `${label}: ${rows.filter(r => r.tier === i).length}`).join(" · ");
}

export function compactWidget(rows: DecisionRow[], width: number, sidebarVisible: boolean, theme: Theme): string[] {
	const parked = sidebarVisible ? 0 : rows.filter(r => r.item && r.tier === 0).length;
	const visible = rows.filter(r => !r.item && r.tier < 3 && (r.flow || r.tier < 2 || !sidebarVisible));
	const parts = visible.map(r => theme.fg(r.tier === 0 ? "warning" : r.tier === 1 ? "success" : "accent", `${r.tag} ${r.label}`));
	if (parked) parts.splice(visible.filter(r => r.tier === 0).length, 0, theme.fg("warning", `${parked} parked`));
	if (!parts.length) return [];
	const lines: string[] = [];
	let line = theme.fg("dim", "Shepherd ");
	for (let i = 0; i < parts.length; i++) {
		const part = parts[i]!;
		const remaining = parts.length - i;
		const next = line + (i && line ? " · " : "") + part;
		if (i && visibleWidth(next) > width - (lines.length && remaining > 1 ? 10 : 0)) {
			if (lines.length) {
				line = `${line} +${remaining} more`;
				break;
			}
			lines.push(line);
			line = part;
		} else line = next;
	}
	return [...lines, line].map(s => truncateToWidth(s, width));
}
