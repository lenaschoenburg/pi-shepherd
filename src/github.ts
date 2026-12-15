/**
 * Thin GitHub (`gh`) and local `git worktree` I/O layer.
 */

import fs from "node:fs";
import path from "node:path";
import type {
	CheckItemSnapshot,
	GraphqlRateLimit,
	IssueCommentSnapshot,
	MergeQueueEntrySnapshot,
	MergeQueuePeerSnapshot,
	PrSnapshot,
	ReviewSnapshot,
	ReviewThreadSnapshot,
	WorktreeInfo,
} from "./types.ts";

export interface ExecResult {
	stdout: string;
	stderr: string;
	code: number;
	killed?: boolean;
}

export type ExecFn = (
	command: string,
	args: string[],
	options?: { cwd?: string; timeout?: number; signal?: AbortSignal }
) => Promise<ExecResult>;

const BATCH_SIZE = 8;
const MAX_PAGINATION_PAGES = 10;
const PENDING_SUITE_STATUSES = new Set(["QUEUED", "IN_PROGRESS", "REQUESTED", "WAITING", "PENDING"]);

const PR_FIELDS_FRAGMENT = `
fragment PrFields on PullRequest {
  number
  title
  url
  state
  isDraft
  headRefName
  baseRefName
  headRefOid
  mergeStateStatus
  reviewDecision
  isInMergeQueue
  mergeQueueEntry {
    position
    state
    enqueuedAt
    estimatedTimeToMerge
  }
  reviews(last: 30) {
    nodes {
      id
      state
      body
      submittedAt
      commit { oid }
      author { __typename login }
    }
  }
  reviewThreads(first: 50) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id
      isResolved
      isOutdated
      path
      line
      originalLine
      comments(first: 15) {
        nodes {
          id
          body
          createdAt
          author { __typename login }
          pullRequestReview { id }
        }
      }
    }
  }
  comments(last: 30) {
    nodes {
      id
      body
      createdAt
      updatedAt
      author { __typename login }
    }
  }
  commits(last: 1) {
    nodes {
      commit {
        oid
        checkSuites(last: 40) {
          nodes {
            status
            conclusion
            workflowRun {
              createdAt
              workflow { name }
            }
          }
        }
        statusCheckRollup {
          state
          contexts(first: 100) {
            pageInfo { hasNextPage endCursor }
            nodes {
              __typename
              ... on CheckRun {
                name
                status
                conclusion
                detailsUrl
                startedAt
                completedAt
                checkSuite {
                  createdAt
                  workflowRun { createdAt workflow { name } }
                }
              }
              ... on StatusContext {
                context
                state
                targetUrl
                createdAt
              }
            }
          }
        }
      }
    }
  }
}`;

interface RawAuthor {
	__typename?: string;
	login?: string;
}

interface RawThreadNode {
	id?: string;
	isResolved?: boolean;
	isOutdated?: boolean;
	path?: string;
	line?: number | null;
	originalLine?: number | null;
	comments?: {
		nodes?: Array<{
			id?: string;
			body?: string;
			createdAt?: string;
			author?: RawAuthor | null;
			pullRequestReview?: { id?: string } | null;
		}>;
	};
}

interface RawContextNode {
	__typename?: string;
	name?: string;
	status?: string;
	conclusion?: string | null;
	detailsUrl?: string;
	startedAt?: string;
	completedAt?: string;
	checkSuite?: {
		createdAt?: string;
		workflowRun?: { createdAt?: string; workflow?: { name?: string } | null } | null;
	} | null;
	context?: string;
	state?: string;
	targetUrl?: string;
	createdAt?: string;
}

interface RawMergeQueuePeer {
	position?: number;
	state?: string;
	pullRequest?: { number?: number } | null;
	headCommit?: {
		oid?: string;
		statusCheckRollup?: {
			contexts?: {
				nodes?: RawContextNode[];
			};
		} | null;
	} | null;
}

interface RawMergeQueueEntry {
	position?: number;
	state?: string;
	enqueuedAt?: string;
	estimatedTimeToMerge?: number | null;
	headCommit?: {
		oid?: string;
		statusCheckRollup?: {
			contexts?: {
				nodes?: RawContextNode[];
			};
		} | null;
	} | null;
	mergeQueue?: {
		entries?: {
			nodes?: RawMergeQueuePeer[];
		} | null;
	} | null;
}

interface RawCheckSuiteNode {
	status?: string;
	conclusion?: string | null;
	workflowRun?: { createdAt?: string; workflow?: { name?: string } | null } | null;
}

interface RawPrNode {
	number?: number;
	title?: string;
	url?: string;
	state?: string;
	isDraft?: boolean;
	headRefName?: string;
	baseRefName?: string;
	headRefOid?: string;
	mergeStateStatus?: string;
	reviewDecision?: string | null;
	isInMergeQueue?: boolean;
	mergeQueueEntry?: RawMergeQueueEntry | null;
	reviews?: {
		nodes?: Array<{
			id?: string;
			state?: string;
			body?: string;
			submittedAt?: string;
			commit?: { oid?: string } | null;
			author?: RawAuthor | null;
		}>;
	};
	reviewThreads?: {
		pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
		nodes?: RawThreadNode[];
	};
	comments?: {
		nodes?: Array<{
			id?: string;
			body?: string;
			createdAt?: string;
			updatedAt?: string;
			author?: RawAuthor | null;
		}>;
	};
	commits?: {
		nodes?: Array<{
			commit?: {
				oid?: string;
				checkSuites?: {
					nodes?: RawCheckSuiteNode[];
				} | null;
				statusCheckRollup?: {
					state?: string;
					contexts?: {
						pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
						nodes?: RawContextNode[];
					};
				} | null;
			};
		}>;
	};
}

function parseThreadNodes(nodes: RawThreadNode[] | undefined): ReviewThreadSnapshot[] {
	const out: ReviewThreadSnapshot[] = [];
	for (const n of nodes ?? []) {
		if (!n?.id) continue;
		const comments = (n.comments?.nodes ?? [])
			.filter((c) => Boolean(c?.id))
			.map((c) => ({
				id: c.id!,
				body: c.body ?? "",
				createdAt: c.createdAt ?? "",
				authorLogin: c.author?.login ?? "ghost",
				authorType: c.author?.__typename ?? "User",
				reviewId: c.pullRequestReview?.id ?? undefined,
			}));
		out.push({
			id: n.id,
			isResolved: Boolean(n.isResolved),
			isOutdated: Boolean(n.isOutdated),
			path: n.path ?? "",
			line: typeof n.line === "number" ? n.line : typeof n.originalLine === "number" ? n.originalLine : null,
			comments,
		});
	}
	return out;
}

function parseContextNodes(nodes: RawContextNode[] | undefined): CheckItemSnapshot[] {
	const out: CheckItemSnapshot[] = [];
	for (const n of nodes ?? []) {
		if (!n) continue;
		if (n.__typename === "CheckRun" && n.name) {
			out.push({
				kind: "check_run",
				name: n.name,
				workflowName: n.checkSuite?.workflowRun?.workflow?.name ?? undefined,
				status: n.status ?? "COMPLETED",
				conclusion: n.conclusion ?? null,
				detailsUrl: n.detailsUrl ?? undefined,
				startedAt: n.startedAt ?? undefined,
				completedAt: n.completedAt ?? undefined,
				runCreatedAt: n.checkSuite?.workflowRun?.createdAt ?? n.checkSuite?.createdAt ?? undefined,
			});
		} else if (n.__typename === "StatusContext" && n.context) {
			out.push({
				kind: "status_context",
				name: n.context,
				status: "COMPLETED",
				conclusion: n.state ?? null,
				detailsUrl: n.targetUrl ?? undefined,
				startedAt: n.createdAt ?? undefined,
				completedAt: n.createdAt ?? undefined,
			});
		}
	}
	return out;
}

function appendPendingSuiteChecks(
	checks: CheckItemSnapshot[],
	suites: readonly RawCheckSuiteNode[] | undefined
): void {
	if (!suites || suites.length === 0) return;
	const pendingWorkflows = new Set<string>();
	for (const c of checks) {
		const isPending =
			c.kind === "status_context"
				? c.conclusion === "PENDING" || c.conclusion === "EXPECTED"
				: PENDING_SUITE_STATUSES.has(c.status.toUpperCase()) || (!c.conclusion && c.status.toUpperCase() !== "COMPLETED");
		if (isPending && c.workflowName) {
			pendingWorkflows.add(c.workflowName.trim().toLowerCase());
		}
	}
	for (const s of suites) {
		if (!s?.workflowRun) continue;
		const status = (s.status ?? "").toUpperCase();
		if (!PENDING_SUITE_STATUSES.has(status)) continue;
		const wfName = s.workflowRun.workflow?.name?.trim();
		if (!wfName) continue;
		const wfLower = wfName.toLowerCase();
		if (pendingWorkflows.has(wfLower)) continue;
		pendingWorkflows.add(wfLower);
		checks.push({
			kind: "check_run",
			name: "(workflow queued)",
			workflowName: wfName,
			status,
			conclusion: null,
			runCreatedAt: s.workflowRun.createdAt ?? undefined,
		});
	}
}

async function runGraphql(
	exec: ExecFn,
	query: string,
	signal?: AbortSignal
): Promise<Record<string, unknown>> {
	const res = await exec("gh", ["api", "graphql", "-f", `query=${query}`], {
		timeout: 25_000,
		signal,
	});
	if (res.code !== 0 && !res.stdout.trim()) {
		throw new Error((res.stderr || `gh api graphql exited with ${res.code}`).trim());
	}
	const parsed = JSON.parse(res.stdout) as Record<string, unknown>;
	if (!parsed.data && Array.isArray(parsed.errors) && parsed.errors.length > 0) {
		const msg = (parsed.errors[0] as { message?: string })?.message ?? "GraphQL error";
		throw new Error(msg);
	}
	return parsed;
}

async function fetchRemainingThreads(
	exec: ExecFn,
	owner: string,
	name: string,
	prNumber: number,
	initialCursor: string,
	signal?: AbortSignal
): Promise<ReviewThreadSnapshot[]> {
	const extra: ReviewThreadSnapshot[] = [];
	let cursor: string | null = initialCursor;

	for (let page = 0; page < MAX_PAGINATION_PAGES && cursor; page++) {
		const query = `query {
			repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) {
				pullRequest(number: ${prNumber}) {
					reviewThreads(first: 100, after: ${JSON.stringify(cursor)}) {
						pageInfo { hasNextPage endCursor }
						nodes {
							id isResolved isOutdated path line originalLine
							comments(first: 30) {
								nodes { id body createdAt author { __typename login } pullRequestReview { id } }
							}
						}
					}
				}
			}
		}`;
		const payload = await runGraphql(exec, query, signal);
		const rt = (
			payload.data as { repository?: { pullRequest?: { reviewThreads?: RawPrNode["reviewThreads"] } } }
		)?.repository?.pullRequest?.reviewThreads;
		extra.push(...parseThreadNodes(rt?.nodes));
		cursor = rt?.pageInfo?.hasNextPage ? (rt.pageInfo.endCursor ?? null) : null;
	}

	return extra;
}

async function fetchRemainingChecks(
	exec: ExecFn,
	owner: string,
	name: string,
	prNumber: number,
	initialCursor: string,
	signal?: AbortSignal
): Promise<{ checks: CheckItemSnapshot[]; truncated: boolean }> {
	const extra: CheckItemSnapshot[] = [];
	let cursor: string | null = initialCursor;

	for (let page = 0; page < MAX_PAGINATION_PAGES && cursor; page++) {
		const query = `query {
			repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) {
				pullRequest(number: ${prNumber}) {
					commits(last: 1) {
						nodes {
							commit {
								statusCheckRollup {
									contexts(first: 100, after: ${JSON.stringify(cursor)}) {
										pageInfo { hasNextPage endCursor }
										nodes {
											__typename
											... on CheckRun {
												name status conclusion detailsUrl startedAt completedAt
												checkSuite { createdAt workflowRun { createdAt workflow { name } } }
											}
											... on StatusContext { context state targetUrl createdAt }
										}
									}
								}
							}
						}
					}
				}
			}
		}`;
		const payload = await runGraphql(exec, query, signal);
		const contexts = (
			payload.data as {
				repository?: {
					pullRequest?: {
						commits?: {
							nodes?: Array<{
								commit?: {
									statusCheckRollup?: {
										contexts?: {
											pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
											nodes?: RawContextNode[];
										};
									} | null;
								};
							}>;
						};
					};
				};
			}
		)?.repository?.pullRequest?.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts;
		extra.push(...parseContextNodes(contexts?.nodes));
		cursor = contexts?.pageInfo?.hasNextPage ? (contexts.pageInfo.endCursor ?? null) : null;
	}

	return { checks: extra, truncated: Boolean(cursor) };
}

/**
 * Scale a poll interval upward when GitHub GraphQL quota runs low so multiple active PRs
 * gracefully slow down instead of exhausting the hourly 5,000-point budget.
 * Never alters short synthetic test intervals (< 1s).
 */
export function scalePollDelayForRateLimit(
	baseMs: number,
	rateLimit: GraphqlRateLimit | undefined,
	now = Date.now()
): number {
	if (!rateLimit || baseMs < 1_000) return baseMs;
	const rem = rateLimit.remaining;
	if (rem < 100) {
		const resetMs = rateLimit.resetAt ? Date.parse(rateLimit.resetAt) : Number.NaN;
		if (Number.isFinite(resetMs) && resetMs > now) {
			return Math.min(Math.max(resetMs - now + 5_000, 60_000), 10 * 60_000);
		}
		return Math.max(baseMs, 5 * 60_000);
	}
	if (rem < 400) return Math.max(Math.round(baseMs * 4), 4 * 60_000);
	if (rem < 1_000) return Math.max(Math.round(baseMs * 2.5), 2 * 60_000);
	return baseMs;
}

async function fetchMergeQueueDetails(
	exec: ExecFn,
	owner: string,
	name: string,
	prNumber: number,
	signal?: AbortSignal
): Promise<RawMergeQueueEntry | undefined> {
	const query = `query {
		repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) {
			pullRequest(number: ${prNumber}) {
				mergeQueueEntry {
					position state enqueuedAt estimatedTimeToMerge
					headCommit {
						oid
						statusCheckRollup {
							contexts(first: 100) {
								nodes {
									__typename
									... on CheckRun {
										name status conclusion detailsUrl startedAt completedAt
										checkSuite { createdAt workflowRun { createdAt workflow { name } } }
									}
									... on StatusContext { context state targetUrl createdAt }
								}
							}
						}
					}
					mergeQueue {
						entries(first: 10) {
							nodes {
								position state
								pullRequest { number }
								headCommit {
									oid
									statusCheckRollup {
										contexts(first: 100) {
											nodes {
												__typename
												... on CheckRun {
													name status conclusion detailsUrl startedAt completedAt
													checkSuite { createdAt workflowRun { createdAt workflow { name } } }
												}
												... on StatusContext { context state targetUrl createdAt }
											}
										}
									}
								}
							}
						}
					}
				}
			}
		}
	}`;
	const payload = await runGraphql(exec, query, signal);
	return (payload.data as { repository?: { pullRequest?: { mergeQueueEntry?: RawMergeQueueEntry | null } } })
		?.repository?.pullRequest?.mergeQueueEntry ?? undefined;
}

export async function fetchPrSnapshots(
	exec: ExecFn,
	repo: string,
	prNumbers: number[],
	signal?: AbortSignal,
	options?: { knownGreenShas?: ReadonlyMap<number, string> }
): Promise<{
	viewerLogin: string | null;
	snapshots: PrSnapshot[];
	missing: number[];
	rateLimit?: GraphqlRateLimit;
}> {
	const [owner, name] = repo.split("/");
	if (!owner || !name || prNumbers.length === 0) {
		return { viewerLogin: null, snapshots: [], missing: [] };
	}

	const uniquePrs = Array.from(new Set(prNumbers.filter((n) => Number.isInteger(n) && n > 0)));
	let viewerLogin: string | null = null;
	let rateLimit: GraphqlRateLimit | undefined;
	const snapshots: PrSnapshot[] = [];
	const missing: number[] = [];

	for (let i = 0; i < uniquePrs.length; i += BATCH_SIZE) {
		const batch = uniquePrs.slice(i, i + BATCH_SIZE);
		const aliases = batch.map((n) => `pr_${n}: pullRequest(number: ${n}) { ...PrFields }`).join("\n    ");
		const query = `query {
  rateLimit { remaining resetAt cost }
  viewer { login }
  repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) {
    ${aliases}
  }
}
${PR_FIELDS_FRAGMENT}`;

		const payload = await runGraphql(exec, query, signal);
		const data = payload.data as {
			rateLimit?: { remaining?: number; resetAt?: string; cost?: number };
			viewer?: { login?: string };
			repository?: Record<string, RawPrNode | null | undefined>;
		};
		if (typeof data?.rateLimit?.remaining === "number") {
			rateLimit = {
				remaining: data.rateLimit.remaining,
				resetAt: data.rateLimit.resetAt,
				cost: data.rateLimit.cost,
			};
		}
		if (data?.viewer?.login) {
			viewerLogin = data.viewer.login;
		}
		const repoData = data?.repository ?? {};

		for (const prNum of batch) {
			const raw = repoData[`pr_${prNum}`];
			if (!raw || typeof raw.number !== "number") {
				missing.push(prNum);
				continue;
			}

			const reviews: ReviewSnapshot[] = (raw.reviews?.nodes ?? [])
				.filter((r) => Boolean(r?.id))
				.map((r) => ({
					id: r.id!,
					state: r.state ?? "COMMENTED",
					body: r.body ?? "",
					submittedAt: r.submittedAt ?? "",
					authorLogin: r.author?.login ?? "ghost",
					authorType: r.author?.__typename ?? "User",
					commitOid: r.commit?.oid ?? undefined,
				}));

			const threads = parseThreadNodes(raw.reviewThreads?.nodes);
			if (raw.reviewThreads?.pageInfo?.hasNextPage && raw.reviewThreads.pageInfo.endCursor) {
				try {
					const more = await fetchRemainingThreads(
						exec,
						owner,
						name,
						prNum,
						raw.reviewThreads.pageInfo.endCursor,
						signal
					);
					threads.push(...more);
				} catch {
					// Keep first page on transient pagination error
				}
			}

			const issueComments: IssueCommentSnapshot[] = (raw.comments?.nodes ?? [])
				.filter((c) => Boolean(c?.id))
				.map((c) => ({
					id: c.id!,
					body: c.body ?? "",
					createdAt: c.createdAt ?? "",
					updatedAt: c.updatedAt ?? c.createdAt ?? "",
					authorLogin: c.author?.login ?? "ghost",
					authorType: c.author?.__typename ?? "User",
				}));

			const commitNode = raw.commits?.nodes?.[0]?.commit;
			const headOid = raw.headRefOid ?? commitNode?.oid ?? "";
			const rollup = commitNode?.statusCheckRollup;
			const rollupState = typeof rollup?.state === "string" ? rollup.state : undefined;
			const checks = parseContextNodes(rollup?.contexts?.nodes);
			appendPendingSuiteChecks(checks, commitNode?.checkSuites?.nodes);

			// Skip redundant page 2+ pagination when this PR is already known green on the exact same SHA
			// and GitHub's aggregate rollup is SUCCESS with zero pending/failing items on page 1!
			const page1CleanGreen =
				rollupState === "SUCCESS" &&
				Boolean(headOid) &&
				options?.knownGreenShas?.get(prNum) === headOid &&
				checks.every((c) => {
					const st = c.status.toUpperCase();
					const conc = (c.conclusion ?? "").toUpperCase();
					return (
						!PENDING_SUITE_STATUSES.has(st) &&
						conc !== "FAILURE" &&
						conc !== "TIMED_OUT" &&
						conc !== "ACTION_REQUIRED" &&
						conc !== "STARTUP_FAILURE" &&
						conc !== "ERROR"
					);
				});

			let checksTruncated = false;
			if (!page1CleanGreen && rollup?.contexts?.pageInfo?.hasNextPage && rollup.contexts.pageInfo.endCursor) {
				try {
					const more = await fetchRemainingChecks(
						exec,
						owner,
						name,
						prNum,
						rollup.contexts.pageInfo.endCursor,
						signal
					);
					checks.push(...more.checks);
					checksTruncated = more.truncated;
				} catch {
					checksTruncated = true;
				}
				appendPendingSuiteChecks(checks, commitNode?.checkSuites?.nodes);
			}

			const state =
				raw.state === "MERGED" ? "MERGED" : raw.state === "CLOSED" ? "CLOSED" : "OPEN";

			// Lazily fetch merge-queue check runs & peer entries ONLY when this PR is actually in the merge queue!
			let mqRaw = raw.mergeQueueEntry;
			if (mqRaw || raw.isInMergeQueue) {
				try {
					const detailed = await fetchMergeQueueDetails(exec, owner, name, prNum, signal);
					if (detailed) mqRaw = detailed;
				} catch {
					// Keep lightweight summary from batch query on transient error
				}
			}
			const mqPeers: MergeQueuePeerSnapshot[] = (mqRaw?.mergeQueue?.entries?.nodes ?? [])
				.filter((p): p is RawMergeQueuePeer => Boolean(p && typeof p.position === "number"))
				.map((p) => ({
					position: p.position!,
					prNumber: typeof p.pullRequest?.number === "number" ? p.pullRequest.number : undefined,
					state: p.state ?? "QUEUED",
					headCommitOid: p.headCommit?.oid ?? undefined,
					checks: parseContextNodes(p.headCommit?.statusCheckRollup?.contexts?.nodes),
				}));
			const mergeQueueEntry: MergeQueueEntrySnapshot | undefined = mqRaw
				? {
						position: typeof mqRaw.position === "number" ? mqRaw.position : 1,
						state: mqRaw.state ?? "QUEUED",
						enqueuedAt: mqRaw.enqueuedAt ?? undefined,
						estimatedTimeToMergeSec:
							typeof mqRaw.estimatedTimeToMerge === "number" ? mqRaw.estimatedTimeToMerge : undefined,
						headCommitOid: mqRaw.headCommit?.oid ?? undefined,
						checks: parseContextNodes(mqRaw.headCommit?.statusCheckRollup?.contexts?.nodes),
						...(mqPeers.length > 0 ? { peers: mqPeers } : {}),
					}
				: undefined;

			snapshots.push({
				repo,
				number: raw.number,
				title: raw.title ?? "",
				url: raw.url ?? `https://github.com/${repo}/pull/${raw.number}`,
				state,
				isDraft: Boolean(raw.isDraft),
				headRefName: raw.headRefName ?? "",
				baseRefName: raw.baseRefName ?? "",
				headRefOid: headOid,
				mergeStateStatus: raw.mergeStateStatus ?? "UNKNOWN",
				reviewDecision: raw.reviewDecision ?? null,
				isInMergeQueue: Boolean(raw.isInMergeQueue || mergeQueueEntry),
				...(mergeQueueEntry ? { mergeQueueEntry } : {}),
				reviews,
				reviewThreads: threads,
				issueComments,
				...(rollupState ? { rollupState } : {}),
				...(checksTruncated ? { checksTruncated: true } : {}),
				checks,
			});
		}
	}

	return { viewerLogin, snapshots, missing, ...(rateLimit ? { rateLimit } : {}) };
}

/**
 * Fallback discovery: open PRs authored by `@me` in `repo`.
 */
export async function fetchMyOpenPrNumbers(
	exec: ExecFn,
	repo: string,
	signal?: AbortSignal
): Promise<number[]> {
	const res = await exec(
		"gh",
		["pr", "list", "--repo", repo, "--author", "@me", "--state", "open", "--limit", "30", "--json", "number"],
		{ timeout: 15_000, signal }
	);
	if (res.code !== 0) {
		throw new Error((res.stderr || `gh pr list exited with ${res.code}`).trim());
	}
	const parsed = JSON.parse(res.stdout) as Array<{ number?: number }>;
	return parsed
		.map((p) => p.number)
		.filter((n): n is number => typeof n === "number" && Number.isInteger(n))
		.sort((a, b) => a - b);
}

function findGitProbeDir(projectRoot: string): string | null {
	if (fs.existsSync(path.join(projectRoot, ".git"))) {
		return projectRoot;
	}
	const wtContainer = path.join(projectRoot, "worktrees");
	if (fs.existsSync(wtContainer)) {
		try {
			const entries = fs.readdirSync(wtContainer, { withFileTypes: true });
			for (const e of entries) {
				if (!e.isDirectory()) continue;
				const candidate = path.join(wtContainer, e.name);
				if (fs.existsSync(path.join(candidate, ".git"))) {
					return candidate;
				}
			}
		} catch {
			// ignore
		}
	}
	return null;
}

export function parseGitHubRemote(remoteUrl: string): string | null {
	const trimmed = remoteUrl.trim();
	const m = trimmed.match(/github\.com[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?$/i);
	return m ? m[1]! : null;
}

export async function detectGitHubRepo(exec: ExecFn, projectRoot: string): Promise<string | null> {
	const probe = findGitProbeDir(projectRoot);
	if (!probe) return null;
	try {
		const res = await exec("git", ["remote", "get-url", "origin"], { cwd: probe, timeout: 3000 });
		if (res.code === 0) {
			return parseGitHubRemote(res.stdout);
		}
	} catch {
		// ignore
	}
	return null;
}

/**
 * Discover all local git worktrees by probing `projectRoot` or `projectRoot/worktrees/*`.
 */
export async function discoverWorktrees(exec: ExecFn, projectRoot: string): Promise<WorktreeInfo[]> {
	const probe = findGitProbeDir(projectRoot);
	if (!probe) return [];

	try {
		const res = await exec("git", ["worktree", "list", "--porcelain"], { cwd: probe, timeout: 4000 });
		if (res.code !== 0) return [];
		return parseWorktreePorcelain(res.stdout);
	} catch {
		return [];
	}
}

export function parseWorktreePorcelain(output: string): WorktreeInfo[] {
	const blocks = output.trim().split(/\r?\n\r?\n/);
	const worktrees: WorktreeInfo[] = [];

	for (const block of blocks) {
		let wtPath = "";
		let head = "";
		let branch = "";
		for (const line of block.split(/\r?\n/)) {
			if (line.startsWith("worktree ")) {
				wtPath = line.slice("worktree ".length).trim();
			} else if (line.startsWith("HEAD ")) {
				head = line.slice("HEAD ".length).trim();
			} else if (line.startsWith("branch refs/heads/")) {
				branch = line.slice("branch refs/heads/".length).trim();
			}
		}
		if (wtPath && branch) {
			worktrees.push({ path: wtPath, branch, head });
		}
	}

	return worktrees;
}
