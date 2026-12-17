/**
 * Pure projection layer: merges `WatchStore` (epic topology + live watched PRs + backlog)
 * into a single ready-to-render `WorkspaceView` so UI components stay completely dumb.
 */

import { flowPr, passiveWatches, watchedSummary } from "./pr-status.ts";
import { priority } from "./decisions.ts";
import type { ActiveFlowView } from "./flow/controller.ts";
import {
	type BacklogItem,
	type CheckState,
	type EpicConfig,
	type EpicIssueNode,
	type EtaEstimate,
	type OnGreenTrigger,
	type PrSummary,
	type WatchStore,
} from "./types.ts";

export type { ActiveFlowView };
export type SidebarViewMode = "stacks" | "epic";

export interface PrRowView {
	number: number;
	title: string;
	url: string;
	isDraft: boolean;
	reviewDecision: string | null;
	checkState: CheckState;
	passedCount?: number;
	failedCheckNames?: string[];
	pendingCheck?: string;
	inMergeQueue: boolean;
	mergeQueuePosition?: number;
	mergeQueueState?: string;
	aheadFailingPosition?: number;
	ciEta?: EtaEstimate;
	mergeQueueEta?: EtaEstimate;
	conflicting: boolean;
	watched: boolean;
	onGreen?: OnGreenTrigger;
	hasNeedsYou: boolean;
	hasOpenBacklog: boolean;
	isWorking: boolean;
	isStacked: boolean;
	/** Set when stacked on another open PR belonging to a different issue (used in epic view). */
	crossIssueBasePr?: number;
	/** Set when targeting a non-default branch that is not another open PR (e.g. integration base). */
	externalBaseBranch?: string;
	/** Owning issue in the epic tree (used as a dim tag in stacks view). */
	ownerIssueNumber?: number;
	ownerIssueUrl?: string;
	/** Active in-process durable flow working on this PR, if any. */
	activeFlow?: ActiveFlowView;
}

export interface StackNodeView {
	pr: PrRowView;
	children: StackNodeView[];
}

export interface StackGroupView {
	baseBranch: string;
	isDefaultBase: boolean;
	totalPrs: number;
	roots: StackNodeView[];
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
	/** Pre-PR durable flows implementing a branch linked to this issue. */
	activeFlows: ActiveFlowView[];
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
	stackGroups: StackGroupView[];
	otherPrs: PrRowView[];
	/** Active durable flows that do not yet match an open PR in GitHub (e.g. during implement/simplify/review). */
	prePrFlows: ActiveFlowView[];
	/** Pre-PR flows not attached to any epic issue node (for epic view fallback). */
	unlinkedPrePrFlows: ActiveFlowView[];
	summary: {
		openIssues: number;
		openPrs: number;
		watchedPrs: number;
		activeFlows: number;
	};
}

export interface BuildWorkspaceViewInput {
	epicCfg: EpicConfig | null;
	store: WatchStore;
	armed: boolean;
	polling: boolean;
	epicLoading: boolean;
	dispatchedIds: ReadonlySet<number>;
	activeFlows?: readonly ActiveFlowView[];
}

function isDefaultBranch(branch: string | undefined): boolean {
	if (!branch) return true;
	return branch === "main" || branch === "master";
}

function countStackNodes(nodes: StackNodeView[]): number {
	let n = 0;
	for (const node of nodes) {
		n += 1 + countStackNodes(node.children);
	}
	return n;
}

function minPrNumberInSubtree(node: StackNodeView): number {
	let min = node.pr.number;
	for (const c of node.children) {
		const cm = minPrNumberInSubtree(c);
		if (cm < min) min = cm;
	}
	return min;
}

/**
 * Project the unified `WatchStore` into one clean `WorkspaceView`.
 * Live `watchedPrs` always take precedence over slow `epic.discoveredPrs` fallback metadata.
 */
export function buildWorkspaceView(input: BuildWorkspaceViewInput): WorkspaceView {
	const { epicCfg, store, armed, polling, epicLoading, dispatchedIds } = input;
	const activeFlows = input.activeFlows ?? [];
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
	for (const w of Object.values(passiveWatches(store))) {
		watchedByNum.set(w.number, w);
		prByNum.set(w.number, watchedSummary(w));
	}

	for (const flow of activeFlows) {
		const pr = flowPr(store, flow);
		if (pr && (pr.url || prByNum.has(pr.number) || pr.inMergeQueue)) prByNum.set(pr.number, pr);
	}

	// Build cross-epic stack index (headRefName -> prNumber, prNumber -> owning issue)
	const prByHeadBranch = new Map<string, number>();
	const ownerIssueByPr = new Map<number, { number: number; url: string }>();
	for (const pr of prByNum.values()) {
		if (pr.headRefName) prByHeadBranch.set(pr.headRefName, pr.number);
	}

	// Match active durable flows to existing PRs (by prNumber or head branch) vs pre-PR flows
	const flowByPrNum = new Map<number, ActiveFlowView>();
	const matchedFlowIds = new Set<string>();
	for (const flow of activeFlows) {
		const matchedPr =
			flow.prNumber !== undefined && prByNum.get(flow.prNumber)?.repo === flow.repo
				? flow.prNumber
				: flow.branch
					? prByHeadBranch.get(flow.branch)
					: undefined;
		if (matchedPr !== undefined) {
			flowByPrNum.set(matchedPr, flow);
			matchedFlowIds.add(flow.flowId);
		}
	}
	const prePrFlows = activeFlows.filter((f) => !matchedFlowIds.has(f.flowId));
	const prePrByIssue = new Map<number, ActiveFlowView[]>();
	for (const flow of prePrFlows) {
		if (flow.issueNumber !== undefined) {
			const list = prePrByIssue.get(flow.issueNumber) ?? [];
			list.push(flow);
			prePrByIssue.set(flow.issueNumber, list);
		}
	}
	const placedPrePrIds = new Set<string>();
	if (epic) {
		const indexOwners = (node: EpicIssueNode) => {
			for (const num of node.prNumbers) ownerIssueByPr.set(num, { number: node.number, url: node.url });
			for (const child of node.children) indexOwners(child);
		};
		for (const feature of epic.tree) indexOwners(feature);
	}

	// Build cycle-safe parent/children PR dependency DAG and topological depth
	const parentPrByPr = new Map<number, number>();
	const childPrsByPr = new Map<number, number[]>();
	for (const pr of prByNum.values()) {
		if (pr.baseRefName && !isDefaultBranch(pr.baseRefName)) {
			const parentNum = prByHeadBranch.get(pr.baseRefName);
			if (parentNum && parentNum !== pr.number) {
				parentPrByPr.set(pr.number, parentNum);
			}
		}
	}
	// Break any hypothetical cycles before indexing children / depth
	for (const num of Array.from(parentPrByPr.keys())) {
		const seen = new Set<number>([num]);
		let cur = parentPrByPr.get(num);
		while (cur !== undefined) {
			if (seen.has(cur)) {
				parentPrByPr.delete(num);
				break;
			}
			seen.add(cur);
			cur = parentPrByPr.get(cur);
		}
	}
	for (const [child, parent] of parentPrByPr.entries()) {
		const list = childPrsByPr.get(parent) ?? [];
		list.push(child);
		childPrsByPr.set(parent, list);
	}
	for (const list of childPrsByPr.values()) {
		list.sort((a, b) => a - b);
	}

	const depthCache = new Map<number, number>();
	const getStackDepth = (num: number): number => {
		const cached = depthCache.get(num);
		if (cached !== undefined) return cached;
		const parent = parentPrByPr.get(num);
		const d = parent === undefined ? 0 : getStackDepth(parent) + 1;
		depthCache.set(num, d);
		return d;
	};

	const toPrRow = (num: number, ownerIssueNum?: number): PrRowView | null => {
		const pr = prByNum.get(num);
		if (!pr) return null;
		const watched = watchedByNum.get(num);
		const owner = ownerIssueByPr.get(num);

		let isStacked = false;
		let crossIssueBasePr: number | undefined;
		let externalBaseBranch: string | undefined;
		if (pr.baseRefName && !isDefaultBranch(pr.baseRefName)) {
			isStacked = true;
			const parentPr = parentPrByPr.get(pr.number);
			if (parentPr !== undefined) {
				const parentOwner = ownerIssueByPr.get(parentPr);
				if (parentOwner !== undefined && parentOwner.number !== ownerIssueNum) {
					crossIssueBasePr = parentPr;
				}
			} else {
				externalBaseBranch = pr.baseRefName;
			}
		}

		return {
			number: pr.number,
			title: pr.title,
			url: pr.url,
			isDraft: pr.isDraft,
			reviewDecision: pr.reviewDecision ?? null,
			checkState: pr.checkState,
			passedCount: pr.passedCount,
			failedCheckNames: pr.failedCheckNames,
			pendingCheck: pr.pendingCheck,
			inMergeQueue: Boolean(pr.inMergeQueue),
			mergeQueuePosition: pr.mergeQueuePosition,
			mergeQueueState: pr.mergeQueueState,
			aheadFailingPosition: pr.aheadFailingPosition,
			ciEta: pr.ciEta,
			mergeQueueEta: pr.mergeQueueEta,
			conflicting: Boolean(pr.conflicting),
			watched: Boolean(watched),
			onGreen: watched?.onGreen,
			hasNeedsYou: needsYouPrs.has(pr.number),
			hasOpenBacklog: openBacklogPrs.has(pr.number),
			isWorking: workingPrs.has(pr.number) || flowByPrNum.get(pr.number)?.state === "working",
			isStacked,
			crossIssueBasePr,
			externalBaseBranch,
			ownerIssueNumber: owner?.number,
			ownerIssueUrl: owner?.url,
			activeFlow: flowByPrNum.get(pr.number),
		};
	};

	// --- Build StackGroups (pure git DAG grouped by root base branch) ---
	const buildStackSubtree = (num: number): StackNodeView | null => {
		const row = toPrRow(num, ownerIssueByPr.get(num)?.number);
		if (!row) return null;
		const children: StackNodeView[] = [];
		for (const childNum of childPrsByPr.get(num) ?? []) {
			const childNode = buildStackSubtree(childNum);
			if (childNode) children.push(childNode);
		}
		return { pr: row, children };
	};

	const groupRootsByBase = new Map<string, StackNodeView[]>();
	for (const pr of prByNum.values()) {
		if (parentPrByPr.has(pr.number)) continue; // non-root; attached beneath its parent PR
		const node = buildStackSubtree(pr.number);
		if (!node) continue;
		const base = pr.baseRefName || "main";
		const list = groupRootsByBase.get(base) ?? [];
		list.push(node);
		groupRootsByBase.set(base, list);
	}

	const stackGroups: StackGroupView[] = [];
	for (const [baseBranch, roots] of groupRootsByBase.entries()) {
		const isDefault = isDefaultBranch(baseBranch);
		// Only reorder independent roots; preserve stack dependencies.
		roots.sort((a, b) => {
			if (isDefault) {
				const rank = (p: PrRowView) => Math.min(2, priority(p.activeFlow, p, p.hasNeedsYou).tier);
				const diff = rank(a.pr) - rank(b.pr);
				if (diff) return diff;
				if (a.pr.inMergeQueue !== b.pr.inMergeQueue) return a.pr.inMergeQueue ? -1 : 1;
			}
			if (isDefault && a.pr.isDraft !== b.pr.isDraft) return a.pr.isDraft ? 1 : -1;
			return a.pr.number - b.pr.number;
		});
		stackGroups.push({
			baseBranch,
			isDefaultBase: isDefault,
			totalPrs: countStackNodes(roots),
			roots,
		});
	}
	stackGroups.sort((a, b) => {
		if (a.isDefaultBase !== b.isDefaultBase) return a.isDefaultBase ? -1 : 1;
		const minA = a.roots.length > 0 ? Math.min(...a.roots.map(minPrNumberInSubtree)) : Number.MAX_SAFE_INTEGER;
		const minB = b.roots.length > 0 ? Math.min(...b.roots.map(minPrNumberInSubtree)) : Number.MAX_SAFE_INTEGER;
		if (minA !== minB) return minA - minB;
		return a.baseBranch.localeCompare(b.baseBranch);
	});

	// --- Build Epic Issue Tree (with fixed topological PR ordering inside each issue) ---
	const placedPrs = new Set<number>();

	const buildIssueView = (node: EpicIssueNode): IssueNodeView => {
		const prs: PrRowView[] = [];
		for (const num of node.prNumbers) {
			if (placedPrs.has(num)) continue;
			const row = toPrRow(num, node.number);
			if (row) {
				placedPrs.add(num);
				prs.push(row);
			}
		}
		prs.sort((a, b) => {
			// Default-branch PRs first, then ascending global stack depth, then PR number
			if (a.isStacked !== b.isStacked) return a.isStacked ? 1 : -1;
			const da = getStackDepth(a.number);
			const db = getStackDepth(b.number);
			if (da !== db) return da - db;
			return a.number - b.number;
		});
		const nodeFlows = prePrByIssue.get(node.number) ?? [];
		for (const f of nodeFlows) placedPrePrIds.add(f.flowId);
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
			activeFlows: nodeFlows,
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
	for (const w of [...prByNum.values()].sort((a, b) => a.number - b.number)) {
		if (placedPrs.has(w.number)) continue;
		const row = toPrRow(w.number);
		if (row) {
			placedPrs.add(w.number);
			otherPrs.push(row);
		}
	}

	const unlinkedPrePrFlows = prePrFlows.filter((f) => !placedPrePrIds.has(f.flowId));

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
		stackGroups,
		otherPrs,
		prePrFlows,
		unlinkedPrePrFlows,
		summary: {
			openIssues: epic?.totalOpenIssues ?? 0,
			openPrs: prByNum.size,
			watchedPrs: watchedByNum.size,
			activeFlows: activeFlows.length,
		},
	};
}
