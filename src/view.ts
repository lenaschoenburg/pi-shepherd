/**
 * Pure projection layer: merges `WatchStore` (epic topology + live watched PRs + backlog)
 * into a single ready-to-render `WorkspaceView` so UI components stay completely dumb.
 */

import {
	prKey,
	type BacklogItem,
	type CheckState,
	type EpicConfig,
	type EpicIssueNode,
	type OnGreenTrigger,
	type PrSummary,
	type WatchStore,
} from "./types.ts";

export interface PrRowView {
	number: number;
	title: string;
	url: string;
	isDraft: boolean;
	reviewDecision: string | null;
	checkState: CheckState;
	inMergeQueue: boolean;
	conflicting: boolean;
	unresolvedThreads: number;
	watched: boolean;
	onGreen?: OnGreenTrigger;
	hasNeedsYou: boolean;
	hasOpenBacklog: boolean;
	isWorking: boolean;
	isStacked: boolean;
	crossIssueBasePr?: number;
}

export interface IssueNodeView {
	number: number;
	title: string;
	state: string;
	url: string;
	milestone: string | null;
	milestoneDueOn: string | null;
	status: string | null;
	statusCategory: string | null;
	blocked: boolean;
	prs: PrRowView[];
	children: IssueNodeView[];
}

export interface MilestoneGroupView {
	milestone: string | null;
	dueOn: string | null;
	features: IssueNodeView[];
}

export interface WorkspaceView {
	epic: {
		label: string;
		repo: string;
		number: number;
		url: string;
		status: string | null;
		loaded: boolean;
	} | null;
	armed: boolean;
	busy: boolean;
	needsYou: BacklogItem[];
	openBacklog: BacklogItem[];
	workingItemIds: ReadonlySet<number>;
	milestoneGroups: MilestoneGroupView[];
	otherPrs: PrRowView[];
	summary: {
		openIssues: number;
		openPrs: number;
		watchedPrs: number;
	};
}

export interface BuildWorkspaceViewInput {
	epicCfg: EpicConfig | null;
	store: WatchStore;
	armed: boolean;
	polling: boolean;
	epicLoading: boolean;
	dispatchedIds: ReadonlySet<number>;
}

function isDefaultBranch(branch: string | undefined): boolean {
	if (!branch) return true;
	return branch === "main" || branch === "master";
}

/**
 * Project the unified `WatchStore` into one clean `WorkspaceView`.
 * Live `watchedPrs` always take precedence over slow `epic.discoveredPrs` fallback metadata.
 */
export function buildWorkspaceView(input: BuildWorkspaceViewInput): WorkspaceView {
	const { epicCfg, store, armed, polling, epicLoading, dispatchedIds } = input;
	const epic = store.epic && epicCfg && store.epic.epicNumber === epicCfg.epic ? store.epic : null;

	const needsYou: BacklogItem[] = [];
	const openBacklog: BacklogItem[] = [];
	const needsYouPrs = new Set<number>();
	const openBacklogPrs = new Set<number>();
	const workingPrs = new Set<number>();

	for (const item of store.items) {
		if (item.status === "needs_you") {
			needsYou.push(item);
			needsYouPrs.add(item.prNumber);
		} else if (item.status === "open") {
			openBacklog.push(item);
			openBacklogPrs.add(item.prNumber);
			if (dispatchedIds.has(item.id)) workingPrs.add(item.prNumber);
		}
	}

	// Build one unified PR lookup map (watchedPrs override discoveredPrs)
	const watchedByNum = new Map<number, (typeof store.watchedPrs)[string]>();
	const prByNum = new Map<number, PrSummary>();

	if (epic) {
		for (const pr of Object.values(epic.discoveredPrs)) {
			prByNum.set(pr.number, pr);
		}
	}
	for (const w of Object.values(store.watchedPrs)) {
		watchedByNum.set(w.number, w);
		const fallback = epic?.discoveredPrs[prKey(w.repo, w.number)];
		prByNum.set(w.number, {
			...fallback,
			...w,
			checkState:
				w.checkState !== "unknown"
					? w.checkState
					: w.lastRollupPending
						? "pending"
						: fallback?.checkState ?? "unknown",
			reviewDecision: w.reviewDecision !== undefined ? w.reviewDecision : fallback?.reviewDecision ?? null,
			conflicting: Boolean(w.conflicting) || Boolean(fallback?.conflicting),
		});
	}

	// Build cross-epic stack index (headRefName -> prNumber, prNumber -> owningIssueNumber)
	const prByHeadBranch = new Map<string, number>();
	const ownerIssueByPr = new Map<number, number>();
	for (const pr of prByNum.values()) {
		if (pr.headRefName) prByHeadBranch.set(pr.headRefName, pr.number);
	}
	if (epic) {
		const indexOwners = (node: EpicIssueNode) => {
			for (const num of node.prNumbers) ownerIssueByPr.set(num, node.number);
			for (const child of node.children) indexOwners(child);
		};
		for (const feature of epic.tree) indexOwners(feature);
	}

	const toPrRow = (num: number, ownerIssueNum?: number): PrRowView | null => {
		const pr = prByNum.get(num);
		if (!pr) return null;
		const watched = watchedByNum.get(num);

		let isStacked = false;
		let crossIssueBasePr: number | undefined;
		if (pr.baseRefName && !isDefaultBranch(pr.baseRefName)) {
			isStacked = true;
			const parentPr = prByHeadBranch.get(pr.baseRefName);
			if (parentPr && parentPr !== pr.number) {
				const parentOwner = ownerIssueByPr.get(parentPr);
				if (parentOwner !== undefined && parentOwner !== ownerIssueNum) {
					crossIssueBasePr = parentPr;
				}
			}
		}

		return {
			number: pr.number,
			title: pr.title,
			url: pr.url,
			isDraft: pr.isDraft,
			reviewDecision: pr.reviewDecision ?? null,
			checkState: pr.checkState,
			inMergeQueue: Boolean(pr.inMergeQueue),
			conflicting: Boolean(pr.conflicting),
			unresolvedThreads: pr.unresolvedThreadCount ?? 0,
			watched: Boolean(watched),
			onGreen: watched?.onGreen,
			hasNeedsYou: needsYouPrs.has(pr.number),
			hasOpenBacklog: openBacklogPrs.has(pr.number),
			isWorking: workingPrs.has(pr.number),
			isStacked,
			crossIssueBasePr,
		};
	};

	const placedPrs = new Set<number>();

	const buildIssueView = (node: EpicIssueNode): IssueNodeView => {
		const prs: PrRowView[] = [];
		for (const num of node.prNumbers) {
			const row = toPrRow(num, node.number);
			if (row) {
				placedPrs.add(num);
				prs.push(row);
			}
		}
		return {
			number: node.number,
			title: node.title,
			state: node.state,
			url: node.url,
			milestone: node.milestone,
			milestoneDueOn: node.milestoneDueOn,
			status: node.status,
			statusCategory: node.statusCategory,
			blocked: node.blocked,
			prs,
			children: node.children.map(buildIssueView),
		};
	};

	const milestoneGroups: MilestoneGroupView[] = [];
	if (epic && epic.tree.length > 0) {
		const groupMap = new Map<string, MilestoneGroupView>();
		for (const feature of epic.tree) {
			const viewNode = buildIssueView(feature);
			const key = feature.milestone ?? "";
			const existing = groupMap.get(key);
			if (existing) {
				existing.features.push(viewNode);
				if (!existing.dueOn && feature.milestoneDueOn) existing.dueOn = feature.milestoneDueOn;
			} else {
				groupMap.set(key, {
					milestone: feature.milestone,
					dueOn: feature.milestoneDueOn ?? null,
					features: [viewNode],
				});
			}
		}
		milestoneGroups.push(
			...Array.from(groupMap.values()).sort((a, b) => {
				if (a.dueOn && b.dueOn) return a.dueOn.localeCompare(b.dueOn);
				if (a.dueOn) return -1;
				if (b.dueOn) return 1;
				const ma = a.milestone ?? "\uffff";
				const mb = b.milestone ?? "\uffff";
				return ma.localeCompare(mb, undefined, { numeric: true });
			})
		);
	}

	const otherPrs: PrRowView[] = [];
	if (epic) {
		for (const num of epic.unassignedPrNumbers) {
			if (placedPrs.has(num)) continue;
			const row = toPrRow(num);
			if (row) {
				placedPrs.add(num);
				otherPrs.push(row);
			}
		}
	}
	for (const w of Object.values(store.watchedPrs).sort((a, b) => a.number - b.number)) {
		if (placedPrs.has(w.number)) continue;
		const row = toPrRow(w.number);
		if (row) {
			placedPrs.add(w.number);
			otherPrs.push(row);
		}
	}

	return {
		epic: epicCfg
			? {
					label: epicCfg.label,
					repo: epicCfg.repo,
					number: epicCfg.epic,
					url: epic?.epicUrl ?? `https://github.com/${epicCfg.repo}/issues/${epicCfg.epic}`,
					status: epic?.epicStatus ?? null,
					loaded: Boolean(epic),
				}
			: null,
		armed,
		busy: polling || epicLoading,
		needsYou,
		openBacklog,
		workingItemIds: dispatchedIds,
		milestoneGroups,
		otherPrs,
		summary: {
			openIssues: epic?.totalOpenIssues ?? 0,
			openPrs: prByNum.size,
			watchedPrs: watchedByNum.size,
		},
	};
}
