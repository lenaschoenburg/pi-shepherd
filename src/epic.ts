/**
 * Slow-changing GitHub Epic topology fetcher & parser.
 *
 * One single GraphQL query discovers:
 *   - Issue hierarchy (`Epic -> Feature -> Task`), native `Issue.status`, and milestone `dueOn`
 *   - Open PRs linked to the epic (attaching each PR to its single most-specific owning issue
 *     and sorting stacked PRs bottom-to-top along `baseRefName -> headRefName`)
 *   - PR numbers to subscribe to via `/shepherd epic` (no second GraphQL query needed)
 */

import type { ExecFn } from "./github.ts";
import {
	prKey,
	type CheckState,
	type EpicConfig,
	type EpicIssueNode,
	type EpicTopology,
	type PrSummary,
} from "./types.ts";

interface RawPrNode {
	number?: number;
	title?: string;
	state?: string;
	isDraft?: boolean;
	reviewDecision?: string | null;
	mergeable?: string | null;
	headRefName?: string;
	baseRefName?: string;
	updatedAt?: string;
	url?: string;
	author?: { login?: string } | null;
	repository?: { nameWithOwner?: string };
	commits?: { nodes?: Array<{ commit?: { statusCheckRollup?: { state?: string | null } | null } }> };
}

interface RawIssueNode {
	number: number;
	title: string;
	state: string;
	url?: string;
	status?: { name?: string; category?: { key?: string } | null } | null;
	milestone?: { title?: string; dueOn?: string | null } | null;
	blockedBy?: { nodes?: Array<{ number: number; state: string }> };
	timelineItems?: { nodes?: Array<{ source?: RawPrNode; subject?: RawPrNode }> };
	subIssues?: { nodes?: RawIssueNode[] };
}

export function buildEpicGraphqlQuery(cfg: EpicConfig): string {
	const prFields = [
		"number",
		"title",
		"state",
		"isDraft",
		"reviewDecision",
		"mergeable",
		"headRefName",
		"baseRefName",
		"updatedAt",
		"url",
		"author { login }",
		"repository { nameWithOwner }",
		"commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }",
	].join(" ");

	const timelineFragment = `timelineItems(first: 25, itemTypes: [CROSS_REFERENCED_EVENT, CONNECTED_EVENT]) {
		nodes {
			... on CrossReferencedEvent { source { ... on PullRequest { ${prFields} } } }
			... on ConnectedEvent { subject { ... on PullRequest { ${prFields} } } }
		}
	}`;

	const trackedPrAliases = cfg.trackedPrs
		.map((n) => `pr_${n}: pullRequest(number: ${n}) { ${prFields} }`)
		.join("\n\t\t");

	return `query {
	viewer { login }
	repository(owner: ${JSON.stringify(cfg.owner)}, name: ${JSON.stringify(cfg.name)}) {
		issue(number: ${cfg.epic}) {
			number
			title
			url
			status { name category { key } }
			${timelineFragment}
			subIssues(first: 30) {
				nodes {
					number
					title
					state
					url
					status { name category { key } }
					milestone { title dueOn }
					blockedBy(first: 10) { nodes { number state } }
					${timelineFragment}
					subIssues(first: 30) {
						nodes {
							number
							title
							state
							url
							status { name category { key } }
							milestone { title dueOn }
							blockedBy(first: 10) { nodes { number state } }
							${timelineFragment}
						}
					}
				}
			}
		}
		${trackedPrAliases}
	}
}`;
}

function normalizeRollupCheckState(raw: string | null | undefined): CheckState {
	if (raw === "SUCCESS") return "green";
	if (raw === "FAILURE" || raw === "ERROR") return "failing";
	if (raw === "PENDING" || raw === "EXPECTED") return "pending";
	return "unknown";
}

function toPrSummary(pr: RawPrNode | null | undefined, expectedRepo: string): PrSummary | null {
	if (!pr || typeof pr.number !== "number" || pr.state !== "OPEN") return null;
	if (
		pr.repository?.nameWithOwner &&
		pr.repository.nameWithOwner.toLowerCase() !== expectedRepo.toLowerCase()
	) {
		return null;
	}
	const rollupState = pr.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state ?? null;
	return {
		repo: expectedRepo,
		number: pr.number,
		title: pr.title ?? "",
		url: pr.url ?? `https://github.com/${expectedRepo}/pull/${pr.number}`,
		headRefName: pr.headRefName ?? "",
		baseRefName: pr.baseRefName ?? "",
		isDraft: Boolean(pr.isDraft),
		authorLogin: pr.author?.login ?? undefined,
		reviewDecision: pr.reviewDecision ?? null,
		checkState: normalizeRollupCheckState(rollupState),
		conflicting: pr.mergeable === "CONFLICTING",
		updatedAt: pr.updatedAt ?? "",
	};
}

function branchMentionsIssue(branch: string, issueNum: number): boolean {
	if (!branch) return false;
	const needle = String(issueNum);
	let idx = branch.indexOf(needle);
	while (idx !== -1) {
		const before = idx === 0 ? "" : branch[idx - 1]!;
		const after = idx + needle.length >= branch.length ? "" : branch[idx + needle.length]!;
		const beforeOk = !before || before < "0" || before > "9";
		const afterOk = !after || after < "0" || after > "9";
		if (beforeOk && afterOk) return true;
		idx = branch.indexOf(needle, idx + 1);
	}
	return false;
}

export function sortPrsInStackOrder(prs: PrSummary[]): PrSummary[] {
	if (prs.length <= 1) return prs;
	const byHead = new Map<string, PrSummary>();
	const childrenByBase = new Map<string, PrSummary[]>();
	for (const pr of prs) {
		if (pr.headRefName) byHead.set(pr.headRefName, pr);
		if (pr.baseRefName) {
			const arr = childrenByBase.get(pr.baseRefName) ?? [];
			arr.push(pr);
			childrenByBase.set(pr.baseRefName, arr);
		}
	}
	for (const arr of childrenByBase.values()) {
		arr.sort((a, b) => a.number - b.number);
	}

	const roots = prs
		.filter((pr) => !pr.baseRefName || !byHead.has(pr.baseRefName))
		.sort((a, b) => a.number - b.number);

	const ordered: PrSummary[] = [];
	const visited = new Set<number>();

	const visit = (pr: PrSummary) => {
		if (visited.has(pr.number)) return;
		visited.add(pr.number);
		ordered.push(pr);
		if (pr.headRefName) {
			for (const child of childrenByBase.get(pr.headRefName) ?? []) {
				visit(child);
			}
		}
	};

	for (const root of roots) visit(root);
	for (const pr of [...prs].sort((a, b) => a.number - b.number)) visit(pr);
	return ordered;
}

export function parseEpicTopology(
	cfg: EpicConfig,
	payload: Record<string, unknown>,
	now = Date.now()
): EpicTopology | null {
	const data = payload.data as {
		viewer?: { login?: string };
		repository?: Record<string, unknown>;
	} | undefined;
	const repo = data?.repository;
	if (!repo) return null;
	const epic = repo.issue as RawIssueNode | undefined;
	if (!epic) return null;

	const viewerLogin = data?.viewer?.login ?? null;
	const prMap = new Map<number, PrSummary>();
	// Single winning owning issue per PR (branch match > CONNECTED_EVENT > deeper issue)
	const bestOwnerByPr = new Map<number, { issueNum: number; score: number }>();

	function recordTimeline(
		timeline: { nodes?: Array<{ source?: RawPrNode; subject?: RawPrNode }> } | undefined,
		ownerIssueNum: number,
		depth: number
	) {
		for (const item of timeline?.nodes ?? []) {
			const isConnected = Boolean(item?.subject);
			const rawPr = item?.subject ?? item?.source;
			const pr = toPrSummary(rawPr, cfg.repo);
			if (!pr) continue;
			prMap.set(pr.number, pr);

			const branchMatch = depth > 0 && branchMentionsIssue(pr.headRefName, ownerIssueNum);
			const score = (branchMatch ? 100 : 0) + (isConnected ? 20 : 0) + depth * 5;
			const prev = bestOwnerByPr.get(pr.number);
			if (!prev || score > prev.score || (score === prev.score && ownerIssueNum < prev.issueNum)) {
				bestOwnerByPr.set(pr.number, { issueNum: ownerIssueNum, score });
			}
		}
	}

	recordTimeline(epic.timelineItems, epic.number, 0);

	for (const n of cfg.trackedPrs) {
		const pr = toPrSummary(repo[`pr_${n}`] as RawPrNode | undefined, cfg.repo);
		if (pr) {
			prMap.set(pr.number, pr);
			if (!bestOwnerByPr.has(pr.number)) {
				bestOwnerByPr.set(pr.number, { issueNum: epic.number, score: 0 });
			}
		}
	}

	const openLeafNumbers = new Set<number>();

	function collectIssues(node: RawIssueNode, depth: number) {
		recordTimeline(node.timelineItems, node.number, depth);
		const children = node.subIssues?.nodes ?? [];
		for (const child of children) {
			collectIssues(child, depth + 1);
		}
		if (node.state !== "OPEN") return;
		const hasOpenChild = children.some((c) => c.state === "OPEN");
		if (!hasOpenChild) {
			openLeafNumbers.add(node.number);
		}
	}

	for (const feature of epic.subIssues?.nodes ?? []) {
		collectIssues(feature, 1);
	}

	const prNumbersByIssue = new Map<number, number[]>();
	const prsByIssue = new Map<number, PrSummary[]>();
	for (const pr of prMap.values()) {
		const ownerNum = bestOwnerByPr.get(pr.number)?.issueNum ?? epic.number;
		const list = prsByIssue.get(ownerNum) ?? [];
		list.push(pr);
		prsByIssue.set(ownerNum, list);
	}
	for (const [issueNum, list] of prsByIssue.entries()) {
		prNumbersByIssue.set(
			issueNum,
			sortPrsInStackOrder(list).map((p) => p.number)
		);
	}

	function buildNode(node: RawIssueNode): EpicIssueNode | null {
		const childTrees: EpicIssueNode[] = [];
		for (const child of node.subIssues?.nodes ?? []) {
			const built = buildNode(child);
			if (built) childTrees.push(built);
		}
		const ownPrs = prNumbersByIssue.get(node.number) ?? [];
		if (node.state !== "OPEN" && childTrees.length === 0 && ownPrs.length === 0) {
			return null;
		}
		const blocked = (node.blockedBy?.nodes ?? []).some((b) => b.state === "OPEN");
		return {
			number: node.number,
			title: node.title,
			state: node.state,
			url: node.url ?? `https://github.com/${cfg.repo}/issues/${node.number}`,
			milestone: node.milestone?.title ?? null,
			milestoneDueOn: node.milestone?.dueOn ?? null,
			status: node.status?.name ?? null,
			statusCategory: node.status?.category?.key ?? null,
			blocked,
			prNumbers: ownPrs,
			children: childTrees,
		};
	}

	const tree: EpicIssueNode[] = [];
	for (const feature of epic.subIssues?.nodes ?? []) {
		const built = buildNode(feature);
		if (built) tree.push(built);
	}

	const discoveredPrs: Record<string, PrSummary> = {};
	for (const pr of prMap.values()) {
		discoveredPrs[prKey(cfg.repo, pr.number)] = pr;
	}

	return {
		fetchedAt: now,
		repo: cfg.repo,
		epicNumber: epic.number,
		epicTitle: epic.title,
		epicUrl: epic.url ?? `https://github.com/${cfg.repo}/issues/${epic.number}`,
		epicStatus: epic.status?.name ?? null,
		epicStatusCategory: epic.status?.category?.key ?? null,
		viewerLogin,
		totalOpenIssues: openLeafNumbers.size,
		tree,
		unassignedPrNumbers: prNumbersByIssue.get(epic.number) ?? [],
		discoveredPrs,
	};
}

/**
 * Select open PR numbers from an `EpicTopology` to watch (authored by the current viewer,
 * plus any explicitly listed `cfg.trackedPrs`).
 */
export function selectEpicWatchPrNumbers(
	topology: EpicTopology,
	cfg: EpicConfig,
	viewerLogin?: string | null
): number[] {
	const viewer = (viewerLogin ?? topology.viewerLogin)?.toLowerCase() ?? null;
	const trackedSet = new Set(cfg.trackedPrs);
	const nums = new Set<number>();

	for (const pr of Object.values(topology.discoveredPrs)) {
		if (trackedSet.has(pr.number)) {
			nums.add(pr.number);
			continue;
		}
		if (!viewer || !pr.authorLogin || pr.authorLogin.toLowerCase() === viewer) {
			nums.add(pr.number);
		}
	}

	return Array.from(nums).sort((a, b) => a - b);
}

export async function fetchEpicTopology(
	exec: ExecFn,
	cfg: EpicConfig,
	signal?: AbortSignal
): Promise<EpicTopology | null> {
	const query = buildEpicGraphqlQuery(cfg);
	const res = await exec("gh", ["api", "graphql", "-f", `query=${query}`], { timeout: 15000, signal });
	if (res.code !== 0) {
		throw new Error((res.stderr || res.stdout || "gh api graphql failed").trim().slice(0, 200));
	}
	const parsed = JSON.parse(res.stdout) as Record<string, unknown>;
	return parseEpicTopology(cfg, parsed);
}
