import { classifyChecks, markReplacements, appendPendingSuiteChecks, isCheckPending, isCheckRealFailure, parseContextNodes, type RawContextNode, type RawCheckSuiteNode } from "./checks.ts";
import { threadComments } from "./feedback.ts";
/**
 * Thin GitHub (`gh`) and local `git worktree` I/O layer.
 */

import fs from "node:fs";
import path from "node:path";
import type {
	CheckItemSnapshot,
	GraphqlRateLimit,
	IgnoreCheckRule,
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

export const PR_CHECK_SUITES = `
        checkSuites(last: 40) {
          nodes {
            status
            conclusion
            workflowRun { databaseId event createdAt workflow { id name } }
            matchingPullRequests(first: 2) { nodes { number headRefOid baseRefName baseRefOid } }
          }
        }`;

export const CHECK_CONTEXT_NODES_FRAGMENT = `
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
                    workflowRun { databaseId createdAt workflow { name } }
                  }
                }
                ... on StatusContext {
                  context
                  state
                  targetUrl
                  createdAt
                }`;

export const MERGE_QUEUE_ENTRY_DETAIL_FIELDS = `
        id
        position
        state
        enqueuedAt
        estimatedTimeToMerge
        headCommit {
          oid
          statusCheckRollup {
            contexts(first: 100) {
              nodes {${CHECK_CONTEXT_NODES_FRAGMENT}
              }
            }
          }
        }
        mergeQueue {
          entries(first: 10) {
            nodes {
              position
              state
              pullRequest { number }
              headCommit {
                oid
                statusCheckRollup {
                  contexts(first: 100) {
                    nodes {${CHECK_CONTEXT_NODES_FRAGMENT}
                    }
                  }
                }
              }
            }
          }
        }`;

const PR_FIELDS_FRAGMENT = `
fragment PrFields on PullRequest {
  number
  title
  url
  state
  mergedAt
  isDraft
  headRefName
  baseRefName
  baseRefOid
  headRefOid
  mergeStateStatus
  reviewDecision
  mergeable
  reviewRequests(first: 25) { nodes { requestedReviewer { ... on User { login } } } }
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
      rootComments: comments(first: 1) { nodes { id body createdAt author { __typename login } pullRequestReview { id } } }
      comments(last: 15) {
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
        ${PR_CHECK_SUITES}
        statusCheckRollup {
          state
          contexts(first: 100) {
            pageInfo { hasNextPage endCursor }
            nodes {${CHECK_CONTEXT_NODES_FRAGMENT}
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
	rootComments?: RawThreadNode["comments"];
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

export interface RawMergeQueuePeer {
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

export interface RawMergeQueueEntry {
	id?: string;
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

export function parseMergeQueueEntry(mqRaw: RawMergeQueueEntry | null | undefined): MergeQueueEntrySnapshot | undefined {
	if (!mqRaw) return undefined;
	const mqPeers: MergeQueuePeerSnapshot[] = (mqRaw.mergeQueue?.entries?.nodes ?? [])
		.filter((p): p is RawMergeQueuePeer => Boolean(p && typeof p.position === "number"))
		.map((p) => ({
			position: p.position!,
			prNumber: typeof p.pullRequest?.number === "number" ? p.pullRequest.number : undefined,
			state: p.state ?? "QUEUED",
			headCommitOid: p.headCommit?.oid ?? undefined,
			checks: parseContextNodes(p.headCommit?.statusCheckRollup?.contexts?.nodes),
		}));
	return {
		position: typeof mqRaw.position === "number" ? mqRaw.position : 1,
		state: mqRaw.state ?? "QUEUED",
		enqueuedAt: mqRaw.enqueuedAt ?? undefined,
		estimatedTimeToMergeSec:
			typeof mqRaw.estimatedTimeToMerge === "number" ? mqRaw.estimatedTimeToMerge : undefined,
		headCommitOid: mqRaw.headCommit?.oid ?? undefined,
		checks: parseContextNodes(mqRaw.headCommit?.statusCheckRollup?.contexts?.nodes),
		...(mqPeers.length > 0 ? { peers: mqPeers } : {}),
	};
}

/** True when page 1 already proves an unchanged known-green SHA has zero pending/failing checks. */
export function isPage1CleanGreen(
	rollupState: string | undefined,
	headOid: string,
	knownGreenSha: string | undefined,
	checks: readonly CheckItemSnapshot[],
): boolean {
	return (
		rollupState === "SUCCESS" &&
		Boolean(headOid) &&
		knownGreenSha === headOid &&
		checks.every((c) => !isCheckPending(c) && !isCheckRealFailure(c))
	);
}

interface RawPrNode {
	number?: number;
	title?: string;
	url?: string;
	state?: string;
	mergedAt?: string | null;
	isDraft?: boolean;
	headRefName?: string;
	baseRefName?: string;
	baseRefOid?: string;
	headRefOid?: string;
	mergeStateStatus?: string;
	reviewDecision?: string | null;
	mergeable?: string;
	reviewRequests?: { nodes?: Array<{ requestedReviewer?: { login?: string } | null }> };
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
		const comments = threadComments(n.rootComments?.nodes, n.comments?.nodes)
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
							rootComments: comments(first: 1) { nodes { id body createdAt author { __typename login } pullRequestReview { id } } }
							comments(last: 30) {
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
										nodes {${CHECK_CONTEXT_NODES_FRAGMENT}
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
				mergeQueueEntry {${MERGE_QUEUE_ENTRY_DETAIL_FIELDS}
				}
			}
		}
	}`;
	const payload = await runGraphql(exec, query, signal);
	return (payload.data as { repository?: { pullRequest?: { mergeQueueEntry?: RawMergeQueueEntry | null } } })
		?.repository?.pullRequest?.mergeQueueEntry ?? undefined;
}

// The rollup only shows the latest attempt. Look at annotated successes on
// this exact commit, including earlier attempts, only for one-shot green reports.
async function greenRetryNote(exec: ExecFn, repo: string, sha: string, signal?: AbortSignal): Promise<string | undefined> {
	if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !/^[a-f\d]{40}$/i.test(sha)) return;
	const deadline = AbortSignal.timeout(12_000);
	const options = { signal: signal ? AbortSignal.any([signal, deadline]) : deadline };
	try {
		const ids: string[] = [];
		for (let page = 1; page <= 4 && ids.length < 100; page++) {
			const runs = await exec("gh", ["api", `repos/${repo}/commits/${sha}/check-runs?filter=all&per_page=100&page=${page}`,
				"--jq", '[.total_count, [.check_runs[] | select(.conclusion == "success" and .output.annotations_count > 0) | .node_id]]'], options);
			if (runs.code || options.signal.aborted) return;
			const [total, annotated] = JSON.parse(runs.stdout) as [number, string[]];
			ids.push(...annotated.slice(0, 100 - ids.length));
			if (page * 100 >= total) break;
		}
		if (!ids.length) return;
		const query = `query { nodes(ids: ${JSON.stringify(ids)}) {
			... on CheckRun { annotations(first: 8) { nodes { annotationLevel message } } }
		} }`;
		const warnings = await exec("gh", ["api", "graphql", "-f", `query=${query}`, "--jq",
			'.data.nodes[]?.annotations.nodes[]? | select(.annotationLevel == "WARNING" and (.message | startswith("Found flaky tests!"))) | .message'], options);
		if (warnings.code) return;
		const tests = new Set<string>();
		for (const line of warnings.stdout.replaceAll("\\n", "\n").split(/\r?\n/)) {
			const name = line.trim().split(/[\s[(]/, 1)[0]!;
			if (name.length <= 200 && /^(?:[\w$]+\.)+[\w$]+$/.test(name)) tests.add(name);
			if (tests.size === 5) break;
		}
		if (tests.size) return `Flaky tests reported on this commit: ${[...tests].join(", ")}`;
	} catch {
		// Optional annotation access must never block a green notification.
	}
}

export async function fetchPrSnapshots(
	exec: ExecFn,
	repo: string,
	prNumbers: number[],
	signal?: AbortSignal,
	options?: { knownGreenShas?: ReadonlyMap<number, string>; onGreen?: ReadonlySet<number>; ignoreChecks?: readonly IgnoreCheckRule[] }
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
			const page1CleanGreen = isPage1CleanGreen(rollupState, headOid, options?.knownGreenShas?.get(prNum), checks);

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

			markReplacements(checks, commitNode?.checkSuites?.nodes, raw);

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
			const mergeQueueEntry = parseMergeQueueEntry(mqRaw);
			const retryNote = state === "OPEN" && options?.onGreen?.has(prNum) && classifyChecks(checks, {
				baseRefName: raw.baseRefName, ignoreChecks: options.ignoreChecks, rollupState, checksTruncated,
			}).allGreen ? await greenRetryNote(exec, repo, headOid, signal) : undefined;

			snapshots.push({
				repo,
				number: raw.number,
				title: raw.title ?? "",
				url: raw.url ?? `https://github.com/${repo}/pull/${raw.number}`,
				state,
				mergedAt: raw.mergedAt ?? undefined,
				isDraft: Boolean(raw.isDraft),
				headRefName: raw.headRefName ?? "",
				baseRefName: raw.baseRefName ?? "",
				headRefOid: headOid,
				mergeStateStatus: raw.mergeStateStatus ?? "UNKNOWN",
				reviewDecision: raw.reviewDecision ?? null,
				mergeable: raw.mergeable,
				requestedReviewers: raw.reviewRequests?.nodes?.flatMap(n => n.requestedReviewer?.login ?? []),
				checksPartial: page1CleanGreen && Boolean(rollup?.contexts?.pageInfo?.hasNextPage),
				isInMergeQueue: Boolean(raw.isInMergeQueue || mergeQueueEntry),
				...(mergeQueueEntry ? { mergeQueueEntry } : {}),
				reviews,
				reviewThreads: threads,
				issueComments,
				...(retryNote ? { retryNote } : {}),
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
