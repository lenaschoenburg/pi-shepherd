import { appendPendingWorkflowSuites, parseCheckContextNodes, parseContextNodes, isCheckPending, isCheckRealFailure, toCheckSnapshot, type PrCheckItem } from "../checks.ts";
export { appendPendingWorkflowSuites, classifyPrChecks, countActiveSiblingsInFailedWorkflows, extractWorkflowRunId, type PrCheckItem, type CheckSummary } from "../checks.ts";
import { classifyActorKind, threadComments } from "../feedback.ts";
export { classifyActorKind, isCopilotLogin } from "../feedback.ts";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { GraphqlRateLimit, MergeQueueEntrySnapshot, MergeQueuePeerSnapshot } from "../types.ts";
import type { CopilotEffort, PrMetadataConfig } from "./types.ts";

export interface ExecResult {
	stdout: string;
	stderr: string;
	exitCode: number;
}

export type ExecFn = (
	cmd: string,
	args: readonly string[],
	options?: { cwd?: string; stdin?: string; timeoutMs?: number },
) => Promise<ExecResult>;

export const defaultExec: ExecFn = (cmd, args, options) =>
	new Promise((resolve) => {
		const child = execFile(
			cmd,
			[...args],
			{
				cwd: options?.cwd,
				timeout: options?.timeoutMs ?? 120_000,
				maxBuffer: 16 * 1024 * 1024,
			},
			(err, stdout, stderr) => {
				const exitCode =
					err && typeof (err as { code?: unknown }).code === "number"
						? ((err as { code: number }).code ?? 1)
						: err
							? 1
							: 0;
				resolve({ stdout: stdout ?? "", stderr: stderr ?? "", exitCode });
			},
		);
		if (options?.stdin !== undefined && child.stdin) {
			child.stdin.write(options.stdin);
			child.stdin.end();
		}
	});

import type { ActorKind } from "../types.ts";
export type { ActorKind } from "../types.ts";

export interface PrReviewItem {
	id: string;
	author: string;
	actorKind: ActorKind;
	state: string;
	body: string;
	commitOid?: string;
	submittedAt?: string;
}

export interface PrThreadComment {
	id: string;
	databaseId: number;
	author: string;
	actorKind: ActorKind;
	body: string;
	createdAt: string;
}

export interface PrReviewThread {
	id: string;
	isResolved: boolean;
	isOutdated: boolean;
	path: string;
	line?: number;
	comments: PrThreadComment[];
}

export interface PrIssueComment {
	id: string;
	databaseId: number;
	author: string;
	actorKind: ActorKind;
	body: string;
	createdAt: string;
}

export interface PrSnapshot {
	number: number;
	id: string;
	url: string;
	title: string;
	state: "OPEN" | "CLOSED" | "MERGED";
	isDraft: boolean;
	headRefName: string;
	baseRefName: string;
	headRefOid: string;
	mergeable: string;
	reviewDecision?: string | null;
	inMergeQueue: boolean;
	mergeQueueEntry?: MergeQueueEntrySnapshot;
	author: string;
	requestedReviewers: string[];
	/** GitHub's aggregate rollup state across ALL check contexts (even beyond pagination). */
	rollupState?: string;
	/** True if check pagination hit its safety page cap before exhausting all contexts. */
	checksTruncated?: boolean;
	checksPartial?: boolean;
	/** GitHub GraphQL rate limit telemetry returned with this poll. */
	rateLimit?: GraphqlRateLimit;
	checks: PrCheckItem[];
	reviews: PrReviewItem[];
	threads: PrReviewThread[];
	issueComments: PrIssueComment[];
}

export interface OpenDraftParams {
	repo: string;
	worktree: string;
	branch: string;
	baseBranch: string;
	defaultBranch: string;
	title: string;
	summary: string;
	issueNumber?: number;
	closesIssue?: boolean;
	prConfig: PrMetadataConfig;
}

export interface OpenDraftResult {
	number: number;
	url: string;
	nodeId: string;
	reused: boolean;
	alreadyReady?: boolean;
	notes: string[];
}

export interface GitHubGateway {
	pushBranch(worktree: string, branch: string, update?: { head: string; lease?: string }): Promise<void>;
	getHeadSha(worktree: string): Promise<string>;
	getDiffStat(worktree: string, baseBranch: string): Promise<string>;
	getCommitLog(worktree: string, baseRef: string): Promise<string>;
	openDraftPr(params: OpenDraftParams): Promise<OpenDraftResult>;
	updatePrBody(repo: string, prNumber: number, body: string): Promise<void>;
	pollPrSnapshot(repo: string, prNumber: number, options?: { knownGreenSha?: string }): Promise<PrSnapshot>;
	requestCopilotReview(prNodeId: string, effort: Exclude<CopilotEffort, false>): Promise<void>;
	markPrReady(params: {
		repo: string;
		prNumber: number;
		issueNumber?: number;
		prConfig: PrMetadataConfig;
	}): Promise<{ notes: string[] }>;
	trimRequestedReviewers?(
		repo: string,
		prNumber: number,
		currentRequested: readonly string[],
		desiredReviewers: readonly string[],
	): Promise<string[]>;
	replyToReviewComment(repo: string, prNumber: number, commentId: number, body: string): Promise<string | void>;
	replyToIssueComment(repo: string, prNumber: number, body: string): Promise<string | void>;
	resolveReviewThread(threadId: string): Promise<void>;
	setIssueStatus(repo: string, issueNumber: number, statusId: string): Promise<void>;
	runHook(command: string, cwd: string, env: Record<string, string>): Promise<void>;
	rerunFailedJobs?(repo: string, runId: string): Promise<boolean>;
}

/**
 * Strip backticks around bare git commit SHAs (7–40 hex chars) so GitHub
 * auto-links commits cleanly (e.g. `Fixed in abc1234`).
 */
export function formatGitHubReply(body: string): string {
	return body.replace(/`([0-9a-f]{7,40})`/g, "$1");
}

/** Extract the GitHub Actions workflow run ID from a CheckRun `detailsUrl`. */
const PR_TEMPLATE_CANDIDATES = [
	".github/pull_request_template.md",
	".github/PULL_REQUEST_TEMPLATE.md",
	"pull_request_template.md",
	"PULL_REQUEST_TEMPLATE.md",
];

/**
 * Inspect the repo's PR template for a "no linked issue" opt-out checkbox
 * (e.g. `- [ ] This PR does not need a linked issue (...)`) and return it checked (`- [x] ...`).
 */
export function detectNoIssueOptOutLine(worktree?: string): string | undefined {
	if (!worktree) return undefined;
	for (const rel of PR_TEMPLATE_CANDIDATES) {
		const full = path.join(worktree, rel);
		if (!fs.existsSync(full)) continue;
		try {
			const raw = fs.readFileSync(full, "utf8");
			for (const line of raw.split(/\r?\n/)) {
				const trimmed = line.trim();
				if (/^-\s*\[\s*\]\s+(?:this (?:pr|pull request) does not (?:need|require) (?:a |an )?(?:linked )?issue|no (?:linked )?issue(?: (?:is )?(?:needed|required))?)(?:[.!:]|\s*\(|$)/i.test(trimmed)) {
					return trimmed.replace(/^-\s*\[\s*\]/, "- [x]");
				}
			}
		} catch {
			// ignore unreadable template
		}
	}
	return undefined;
}

/** Compose a clean GitHub PR body with `## Description` and `## Related issues` (or template opt-out when unlinked). */
export function composePrBody(
	description: string,
	fallbackTitle: string,
	issueNumber?: number,
	closesIssue = false,
	noIssueLine?: string,
): string {
	const cleaned = description
		.replace(/^##\s*Description\s*\r?\n+/i, "")
		.replace(/\r?\n+##\s*Related issues[\s\S]*$/i, "")
		.trim();
	const lines = ["## Description", "", cleaned || fallbackTitle];
	if (issueNumber) {
		const keyword = closesIssue ? "Closes" : "Relates to";
		lines.push("", "## Related issues", "", `${keyword} #${issueNumber}`);
	} else if (noIssueLine) {
		lines.push("", "## Related issues", "", noIssueLine);
	}
	return lines.join("\n");
}

/** Cap a `git diff --stat` output to `maxLines` while preserving the final totals summary line. */
export function truncateDiffStat(raw: string, maxLines = 30): string {
	const lines = raw
		.trim()
		.split(/\r?\n/)
		.filter((l) => l.length > 0);
	if (lines.length === 0) return "(diff stat unavailable)";
	if (lines.length <= maxLines) return lines.join("\n");
	const summary = lines.at(-1)!;
	const shown = lines.slice(0, maxLines - 2);
	const omitted = lines.length - 1 - shown.length;
	return [...shown, ` ... (${omitted} more file(s) omitted)`, summary].join("\n");
}

function splitRepo(repo: string): { owner: string; name: string } {
	const [owner, name] = repo.split("/");
	if (!owner || !name) throw new Error(`Invalid GitHub repo "${repo}" (expected "owner/name")`);
	return { owner, name };
}

async function runOrThrow(
	exec: ExecFn,
	cmd: string,
	args: readonly string[],
	options?: { cwd?: string; stdin?: string; timeoutMs?: number },
): Promise<string> {
	const res = await exec(cmd, args, options);
	if (res.exitCode !== 0) {
		throw new Error(
			`${cmd} ${args.slice(0, 4).join(" ")} failed (exit ${res.exitCode}): ${(res.stderr || res.stdout).trim().slice(0, 600)}`,
		);
	}
	return res.stdout;
}

const POLL_PR_QUERY = `
query($owner: String!, $name: String!, $number: Int!) {
  viewer { login }
  rateLimit { remaining resetAt cost }
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      id
      number
      url
      title
      state
      isDraft
      headRefName
      baseRefName
      headRefOid
      mergeable
      reviewDecision
      mergeQueueEntry {
        id
        position
        state
        enqueuedAt
        estimatedTimeToMerge
      }
      author { login }
      reviewRequests(first: 25) {
        nodes {
          requestedReviewer {
            ... on User { login }
          }
        }
      }
      commits(last: 1) {
        nodes {
          commit {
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
      reviewThreads(last: 50) {
        nodes {
          id
          isResolved
          isOutdated
          path
          line
          rootComments: comments(first: 1) { nodes { id databaseId body createdAt author { __typename login } } }
          comments(last: 15) {
            nodes {
              id
              databaseId
              body
              createdAt
              author { __typename login }
            }
          }
        }
      }
      comments(last: 30) {
        nodes {
          id
          databaseId
          body
          createdAt
          author { __typename login }
        }
      }
    }
  }
}
`;

const POLL_MERGE_QUEUE_QUERY = `
query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      mergeQueueEntry {
        id
        position
        state
        enqueuedAt
        estimatedTimeToMerge
        headCommit {
          oid
          statusCheckRollup {
            contexts(first: 100) {
              nodes {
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
                    nodes {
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
        }
      }
    }
  }
}
`;

const POLL_CHECKS_PAGE_QUERY = `
query($owner: String!, $name: String!, $number: Int!, $cursor: String!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      commits(last: 1) {
        nodes {
          commit {
            statusCheckRollup {
              contexts(first: 100, after: $cursor) {
                pageInfo { hasNextPage endCursor }
                nodes {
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
    }
  }
}
`;

const MAX_CHECK_PAGES = 10;
export function createGitHubGateway(
	exec: ExecFn = defaultExec,
	options?: { codeownersSettleMs?: number; botLogins?: readonly string[] },
): GitHubGateway {
	const codeownersSettleMs = options?.codeownersSettleMs ?? (exec === defaultExec ? 6_000 : 0);
	async function graphql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
		const payload = JSON.stringify({ query, variables });
		const out = await runOrThrow(exec, "gh", ["api", "graphql", "--input", "-"], { stdin: payload });
		const parsed = JSON.parse(out) as { data?: T; errors?: Array<{ message: string }> };
		if (parsed.errors?.length) {
			throw new Error(`GitHub GraphQL error: ${parsed.errors.map((e) => e.message).join("; ")}`);
		}
		if (!parsed.data) throw new Error("GitHub GraphQL returned empty data");
		return parsed.data;
	}

	async function setIssueStatus(repo: string, issueNumber: number, statusId: string): Promise<void> {
		const { owner, name } = splitRepo(repo);
		const data = await graphql<{ repository?: { issue?: { id: string } } }>(
			`query($owner: String!, $name: String!, $number: Int!) {
        repository(owner: $owner, name: $name) { issue(number: $number) { id } }
      }`,
			{ owner, name, number: issueNumber },
		);
		const issueId = data.repository?.issue?.id;
		if (!issueId) return;
		await graphql(
			`mutation($issueId: ID!, $statusId: ID!) {
        setIssueStatus(input: { issueId: $issueId, statusId: $statusId }) { issue { id } }
      }`,
			{ issueId, statusId },
		);
	}

	async function removeUnwantedProjects(prNodeId: string, removeProjects: readonly string[]): Promise<void> {
		if (removeProjects.length === 0) return;
		const wanted = new Set(removeProjects.map((p) => p.trim().toLowerCase()));
		const data = await graphql<{
			node?: {
				projectItems?: {
					nodes?: Array<{ id: string; project?: { id: string; title: string } }>;
				};
			};
		}>(
			`query($id: ID!) {
        node(id: $id) {
          ... on PullRequest {
            projectItems(first: 20) {
              nodes { id project { id title } }
            }
          }
        }
      }`,
			{ id: prNodeId },
		);
		for (const item of data.node?.projectItems?.nodes ?? []) {
			const title = item.project?.title?.trim().toLowerCase() ?? "";
			if (title && wanted.has(title) && item.project?.id) {
				await graphql(
					`mutation($projectId: ID!, $itemId: ID!) {
            deleteProjectV2Item(input: { projectId: $projectId, itemId: $itemId }) { deletedItemId }
          }`,
					{ projectId: item.project.id, itemId: item.id },
				);
			}
		}
	}

	return {
		async pushBranch(worktree, branch, update): Promise<void> {
			if (update) {
				const ref = `refs/heads/${branch}`;
				const lease = update.lease ? [`--force-with-lease=${ref}:${update.lease}`] : [];
				await runOrThrow(exec, "git", ["push", ...lease, "origin", `${update.head}:${ref}`], { cwd: worktree });
				return;
			}
			await runOrThrow(exec, "git", ["push", "-u", "origin", branch], { cwd: worktree });
		},

		async getHeadSha(worktree: string): Promise<string> {
			const out = await runOrThrow(exec, "git", ["rev-parse", "HEAD"], { cwd: worktree });
			return out.trim();
		},

		async getCommitLog(worktree: string, baseRef: string): Promise<string> {
			const isSha = /^[0-9a-f]{7,40}$/i.test(baseRef);
			const candidates = isSha
				? [baseRef]
				: [baseRef.startsWith("origin/") ? baseRef : `origin/${baseRef}`, baseRef.replace(/^origin\//, "")];
			for (const ref of candidates) {
				const res = await exec("git", ["log", "--format=- %h %s%n%w(0,2,2)%b", `${ref}..HEAD`], { cwd: worktree });
				if (res.exitCode === 0) {
					const trimmed = res.stdout.trim();
					return trimmed.length > 4_000 ? `${trimmed.slice(0, 4_000)}\n... [truncated]` : trimmed || "(no commits)";
				}
			}
			return "(commit log unavailable)";
		},

		async updatePrBody(repo: string, prNumber: number, body: string): Promise<void> {
			await runOrThrow(exec, "gh", ["pr", "edit", String(prNumber), "--repo", repo, "--body-file", "-"], {
				stdin: body,
			});
		},

		async getDiffStat(worktree: string, baseBranch: string): Promise<string> {
			// Best-effort single-ref fetch so origin/<base> stays fresh without fetching every repo branch
			const bareBase = baseBranch.replace(/^origin\//, "");
			await exec("git", ["fetch", "--quiet", "origin", bareBase], { cwd: worktree, timeoutMs: 15_000 }).catch(
				() => undefined,
			);
			const remoteRef = `origin/${bareBase}`;
			const remoteRes = await exec("git", ["diff", "--stat=100,80", `${remoteRef}...HEAD`], { cwd: worktree });
			if (remoteRes.exitCode === 0 && remoteRes.stdout.trim()) {
				return truncateDiffStat(remoteRes.stdout);
			}
			const localRes = await exec("git", ["diff", "--stat=100,80", `${bareBase}...HEAD`], { cwd: worktree });
			if (localRes.exitCode === 0 && localRes.stdout.trim()) {
				return truncateDiffStat(localRes.stdout);
			}
			return "(diff stat unavailable)";
		},

		async openDraftPr(params: OpenDraftParams): Promise<OpenDraftResult> {
			const notes: string[] = [];
			// Never publish local commits or rewrite the body of an already reviewed PR.
			const listOut = await runOrThrow(exec, "gh", [
				"pr",
				"list",
				"--repo",
				params.repo,
				"--head",
				params.branch,
				"--state",
				"open",
				"--json",
				"number,url,id,isDraft",
			]);
			const existing = JSON.parse(listOut) as Array<{ number: number; url: string; id: string; isDraft: boolean }>;
			if (existing.length > 1) throw new Error("Ambiguous open PR for branch");
			const current = existing[0];
			if (current && current.isDraft !== true) {
				return { number: current.number, url: current.url, nodeId: current.id, reused: true, alreadyReady: true, notes };
			}
			await this.pushBranch(params.worktree, params.branch);
			let number: number;
			let url: string;
			let nodeId: string;
			let reused = false;
			const noIssueLine = params.issueNumber ? undefined : detectNoIssueOptOutLine(params.worktree);

			if (existing.length > 0) {
				number = existing[0]!.number;
				url = existing[0]!.url;
				nodeId = existing[0]!.id;
				reused = true;
				if (params.summary.trim()) {
					await this.updatePrBody(
						params.repo,
						number,
						composePrBody(params.summary, params.title, params.issueNumber, params.closesIssue, noIssueLine),
					);
					notes.push(`Reused existing open PR #${number} and updated description`);
				} else {
					notes.push(`Reused existing open PR #${number}`);
				}
			} else {
				const body = composePrBody(params.summary, params.title, params.issueNumber, params.closesIssue, noIssueLine);
				const createArgs = [
					"pr",
					"create",
					"--draft",
					"--repo",
					params.repo,
					"--base",
					params.baseBranch,
					"--head",
					params.branch,
					"--title",
					params.title,
					"--body",
					body,
				];
				for (const label of params.prConfig.labels) {
					createArgs.push("--label", label);
				}
				for (const project of params.prConfig.projects) {
					createArgs.push("--project", project);
				}
				const createOut = await runOrThrow(exec, "gh", createArgs, { cwd: params.worktree });
				url = createOut.trim().split("\n").pop()?.trim() ?? "";
				const viewOut = await runOrThrow(exec, "gh", [
					"pr",
					"view",
					url || params.branch,
					"--repo",
					params.repo,
					"--json",
					"number,url,id",
				]);
				const viewed = JSON.parse(viewOut) as { number: number; url: string; id: string };
				number = viewed.number;
				url = viewed.url;
				nodeId = viewed.id;
			}

			// Register stacked PR if baseBranch differs from defaultBranch
			if (params.baseBranch && params.baseBranch !== params.defaultBranch) {
				const parentOut = await exec("gh", [
					"pr",
					"list",
					"--repo",
					params.repo,
					"--head",
					params.baseBranch,
					"--state",
					"open",
					"--json",
					"number",
				]);
				const parents = parentOut.exitCode === 0 ? (JSON.parse(parentOut.stdout) as Array<{ number: number }>) : [];
				if (parents.length > 0) {
					const linkRes = await exec(
						"gh",
						["stack", "link", "--remote", "origin", "--base", params.baseBranch, String(parents[0]!.number), String(number)],
						{ cwd: params.worktree },
					);
					if (linkRes.exitCode === 0) {
						notes.push(`Linked stack #${parents[0]!.number} -> #${number}`);
					} else {
						notes.push(`gh stack link skipped: ${(linkRes.stderr || linkRes.stdout).trim().slice(0, 140)}`);
					}
				}
			}

			// Best-effort metadata cleanup & issue status update
			if (params.prConfig.removeProjects.length > 0) {
				try {
					await removeUnwantedProjects(nodeId, params.prConfig.removeProjects);
				} catch (err) {
					notes.push(`removeProjects warning: ${String(err)}`);
				}
			}

			if (params.issueNumber && params.prConfig.issueStatus.inProgress) {
				try {
					await setIssueStatus(params.repo, params.issueNumber, params.prConfig.issueStatus.inProgress);
				} catch (err) {
					notes.push(`setIssueStatus(inProgress) warning: ${String(err)}`);
				}
			}

			return { number, url, nodeId, reused, notes };
		},

		async pollPrSnapshot(
			repo: string,
			prNumber: number,
			pollOpts?: { knownGreenSha?: string },
		): Promise<PrSnapshot> {
			const { owner, name } = splitRepo(repo);
			// biome-ignore lint/suspicious/noExplicitAny: GraphQL raw response
			const data = await graphql<any>(POLL_PR_QUERY, { owner, name, number: prNumber });
			const pr = data?.repository?.pullRequest;
			if (!pr) throw new Error(`PR #${prNumber} not found in ${repo}`);
			const rateLimit: GraphqlRateLimit | undefined =
				typeof data?.rateLimit?.remaining === "number"
					? {
							remaining: Number(data.rateLimit.remaining),
							resetAt: typeof data.rateLimit.resetAt === "string" ? data.rateLimit.resetAt : undefined,
							cost: typeof data.rateLimit.cost === "number" ? Number(data.rateLimit.cost) : undefined,
						}
					: undefined;
			const prAuthor: string = pr.author?.login ?? "";

			const requestedReviewers: string[] = [];
			for (const n of pr.reviewRequests?.nodes ?? []) {
				const login = n?.requestedReviewer?.login;
				if (typeof login === "string" && login) requestedReviewers.push(login);
			}

			const headOid = String(pr.headRefOid ?? "");
			const commitNode = pr.commits?.nodes?.[0]?.commit;
			const rollup = commitNode?.statusCheckRollup;
			const rollupState: string | undefined = typeof rollup?.state === "string" ? rollup.state : undefined;
			const checks: PrCheckItem[] = parseCheckContextNodes(rollup?.contexts?.nodes);
			appendPendingWorkflowSuites(checks, commitNode?.checkSuites?.nodes);

			const page1CleanGreen =
				rollupState === "SUCCESS" &&
				Boolean(headOid) &&
				pollOpts?.knownGreenSha === headOid &&
				checks.every((c) => !isCheckPending(toCheckSnapshot(c)) && !isCheckRealFailure(toCheckSnapshot(c)));

			let cursor: string | null =
				!page1CleanGreen && rollup?.contexts?.pageInfo?.hasNextPage && rollup.contexts.pageInfo.endCursor
					? String(rollup.contexts.pageInfo.endCursor)
					: null;
			let checksTruncated = false;
			for (let page = 0; page < MAX_CHECK_PAGES && cursor; page++) {
				// biome-ignore lint/suspicious/noExplicitAny: GraphQL raw response
				const nextData = await graphql<any>(POLL_CHECKS_PAGE_QUERY, {
					owner,
					name,
					number: prNumber,
					cursor,
				});
				const nextContexts = nextData?.repository?.pullRequest?.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts;
				checks.push(...parseCheckContextNodes(nextContexts?.nodes));
				cursor =
					nextContexts?.pageInfo?.hasNextPage && nextContexts.pageInfo.endCursor
						? String(nextContexts.pageInfo.endCursor)
						: null;
			}
			if (cursor) checksTruncated = true;
			if (!page1CleanGreen) {
				appendPendingWorkflowSuites(checks, commitNode?.checkSuites?.nodes);
			}

			const reviews: PrReviewItem[] = (pr.reviews?.nodes ?? []).map((r: any) => ({
				id: String(r.id),
				author: String(r.author?.login ?? "unknown"),
				actorKind: classifyActorKind(r.author?.login, r.author?.__typename, data.viewer?.login ?? prAuthor, options?.botLogins),
				state: String(r.state ?? ""),
				body: String(r.body ?? ""),
				commitOid: r.commit?.oid,
				submittedAt: r.submittedAt,
			}));

			const threads: PrReviewThread[] = (pr.reviewThreads?.nodes ?? []).map((t: any) => ({
				id: String(t.id),
				isResolved: Boolean(t.isResolved),
				isOutdated: Boolean(t.isOutdated),
				path: String(t.path ?? ""),
				line: typeof t.line === "number" ? t.line : undefined,
				comments: threadComments(t.rootComments?.nodes, t.comments?.nodes).map((c: any) => ({
					id: String(c.id),
					databaseId: Number(c.databaseId ?? 0),
					author: String(c.author?.login ?? "unknown"),
					actorKind: classifyActorKind(c.author?.login, c.author?.__typename, data.viewer?.login ?? prAuthor, options?.botLogins),
					body: String(c.body ?? ""),
					createdAt: String(c.createdAt ?? ""),
				})),
			}));

			const issueComments: PrIssueComment[] = (pr.comments?.nodes ?? []).map((c: any) => ({
				id: String(c.id),
				databaseId: Number(c.databaseId ?? 0),
				author: String(c.author?.login ?? "unknown"),
				actorKind: classifyActorKind(c.author?.login, c.author?.__typename, data.viewer?.login ?? prAuthor, options?.botLogins),
				body: String(c.body ?? ""),
				createdAt: String(c.createdAt ?? ""),
			}));

			// Lazily fetch merge-queue check runs & peer entries ONLY when this PR is actually in the merge queue!
			let mqRaw = pr.mergeQueueEntry;
			if (mqRaw?.id) {
				try {
					// biome-ignore lint/suspicious/noExplicitAny: GraphQL raw response
					const mqData = await graphql<any>(POLL_MERGE_QUEUE_QUERY, { owner, name, number: prNumber });
					if (mqData?.repository?.pullRequest?.mergeQueueEntry?.id) {
						mqRaw = mqData.repository.pullRequest.mergeQueueEntry;
					}
				} catch {
					// Fall back to lightweight summary from main query
				}
			}
			const mqPeers: MergeQueuePeerSnapshot[] = (mqRaw?.mergeQueue?.entries?.nodes ?? [])
				.filter((p: any) => Boolean(p && typeof p.position === "number"))
				.map((p: any) => ({
					position: Number(p.position),
					prNumber: typeof p.pullRequest?.number === "number" ? Number(p.pullRequest.number) : undefined,
					state: String(p.state ?? "QUEUED"),
					headCommitOid: typeof p.headCommit?.oid === "string" ? p.headCommit.oid : undefined,
					checks: parseContextNodes(p.headCommit?.statusCheckRollup?.contexts?.nodes),
				}));
			const mergeQueueEntry: MergeQueueEntrySnapshot | undefined = mqRaw?.id
				? {
						position: typeof mqRaw.position === "number" ? mqRaw.position : 1,
						state: String(mqRaw.state ?? "QUEUED"),
						enqueuedAt: typeof mqRaw.enqueuedAt === "string" ? mqRaw.enqueuedAt : undefined,
						estimatedTimeToMergeSec:
							typeof mqRaw.estimatedTimeToMerge === "number" ? mqRaw.estimatedTimeToMerge : undefined,
						headCommitOid: typeof mqRaw.headCommit?.oid === "string" ? mqRaw.headCommit.oid : undefined,
						checks: parseContextNodes(mqRaw.headCommit?.statusCheckRollup?.contexts?.nodes),
						...(mqPeers.length > 0 ? { peers: mqPeers } : {}),
					}
				: undefined;

			return {
				number: Number(pr.number),
				id: String(pr.id),
				url: String(pr.url),
				title: String(pr.title ?? ""),
				state: pr.state,
				isDraft: pr.isDraft,
				headRefName: String(pr.headRefName ?? ""),
				baseRefName: String(pr.baseRefName ?? ""),
				headRefOid: headOid,
				mergeable: String(pr.mergeable ?? "UNKNOWN"),
				reviewDecision: typeof pr.reviewDecision === "string" ? pr.reviewDecision : null,
				inMergeQueue: Boolean(pr.mergeQueueEntry?.id),
				...(mergeQueueEntry ? { mergeQueueEntry } : {}),
				author: prAuthor,
				requestedReviewers,
				rollupState,
				checksTruncated,
				checksPartial: page1CleanGreen && Boolean(rollup?.contexts?.pageInfo?.hasNextPage),
				...(rateLimit ? { rateLimit } : {}),
				checks,
				reviews,
				threads,
				issueComments,
			};
		},

		async requestCopilotReview(prNodeId: string, effort: Exclude<CopilotEffort, false>): Promise<void> {
			await graphql(
				`mutation($prId: ID!, $effort: CopilotCodeReviewEffort!) {
          requestCopilotCodeReview(input: { pullRequestId: $prId, reviewEffort: $effort }) {
            pullRequest { id }
          }
        }`,
				{ prId: prNodeId, effort },
			);
		},

		async markPrReady(params): Promise<{ notes: string[] }> {
			const notes: string[] = [];
			const snap = await this.pollPrSnapshot(params.repo, params.prNumber);
			if (snap.state !== "OPEN" || !snap.isDraft) return { notes };
			await runOrThrow(exec, "gh", ["pr", "ready", String(params.prNumber), "--repo", params.repo]);
			notes.push(`Marked PR #${params.prNumber} ready for review`);

			const { owner, name } = splitRepo(params.repo);
			const desired = params.prConfig.reviewers.map((r) => r.replace(/^@/, "").trim()).filter(Boolean);
			const desiredLower = new Set(desired.map((r) => r.toLowerCase()));

			if (params.prConfig.trimAutoReviewers && desired.length > 0) {
				// GitHub's async CODEOWNERS bot typically adds auto-reviewers 2-5s AFTER `gh pr ready`.
				if (snap.isDraft && codeownersSettleMs > 0) {
					await new Promise((r) => setTimeout(r, codeownersSettleMs));
				}
				const refreshed = await this.pollPrSnapshot(params.repo, params.prNumber);
				const toRemove = refreshed.requestedReviewers.filter((r) => !desiredLower.has(r.toLowerCase()));
				if (toRemove.length > 0) {
					const payload = JSON.stringify({ reviewers: toRemove });
					await exec("gh", ["api", "-X", "DELETE", `repos/${owner}/${name}/pulls/${params.prNumber}/requested_reviewers`, "--input", "-"], {
						stdin: payload,
					});
					notes.push(`Trimmed auto-reviewers: ${toRemove.join(", ")}`);
				}
				const existingLower = new Set(refreshed.requestedReviewers.map((r) => r.toLowerCase()));
				const toAdd = desired.filter((r) => !existingLower.has(r.toLowerCase()));
				if (toAdd.length > 0) {
					const payload = JSON.stringify({ reviewers: toAdd });
					await exec("gh", ["api", "-X", "POST", `repos/${owner}/${name}/pulls/${params.prNumber}/requested_reviewers`, "--input", "-"], {
						stdin: payload,
					});
					notes.push(`Requested reviewers: ${toAdd.join(", ")}`);
				}
			} else if (desired.length > 0) {
				const existingLower = new Set(snap.requestedReviewers.map((r) => r.toLowerCase()));
				const toAdd = desired.filter((r) => !existingLower.has(r.toLowerCase()));
				if (toAdd.length > 0) {
					const payload = JSON.stringify({ reviewers: toAdd });
					await exec("gh", ["api", "-X", "POST", `repos/${owner}/${name}/pulls/${params.prNumber}/requested_reviewers`, "--input", "-"], {
						stdin: payload,
					});
					notes.push(`Requested reviewers: ${toAdd.join(", ")}`);
				}
			}

			if (params.issueNumber && params.prConfig.issueStatus.inReview) {
				try {
					await setIssueStatus(params.repo, params.issueNumber, params.prConfig.issueStatus.inReview);
				} catch (err) {
					notes.push(`setIssueStatus(inReview) warning: ${String(err)}`);
				}
			}

			return { notes };
		},

		async trimRequestedReviewers(
			repo: string,
			prNumber: number,
			currentRequested: readonly string[],
			desiredReviewers: readonly string[],
		): Promise<string[]> {
			const desiredLower = new Set(
				desiredReviewers.map((r) => r.replace(/^@/, "").trim().toLowerCase()).filter(Boolean),
			);
			if (desiredLower.size === 0) return [];
			const toRemove = currentRequested.filter((r) => !desiredLower.has(r.toLowerCase()));
			if (toRemove.length === 0) return [];
			const { owner, name } = splitRepo(repo);
			await exec(
				"gh",
				["api", "-X", "DELETE", `repos/${owner}/${name}/pulls/${prNumber}/requested_reviewers`, "--input", "-"],
				{ stdin: JSON.stringify({ reviewers: toRemove }) },
			);
			return toRemove;
		},

		async replyToReviewComment(repo: string, prNumber: number, commentId: number, body: string): Promise<string | void> {
			const { owner, name } = splitRepo(repo);
			const payload = JSON.stringify({ body: formatGitHubReply(body) });
			const response = await runOrThrow(
				exec,
				"gh",
				["api", "-X", "POST", `repos/${owner}/${name}/pulls/${prNumber}/comments/${commentId}/replies`, "--input", "-"],
				{ stdin: payload },
			);
			return JSON.parse(response || "{}").node_id;
		},

		async replyToIssueComment(repo: string, prNumber: number, body: string): Promise<string | void> {
			const { owner, name } = splitRepo(repo);
			const payload = JSON.stringify({ body: formatGitHubReply(body) });
			const response = await runOrThrow(
				exec,
				"gh",
				["api", "-X", "POST", `repos/${owner}/${name}/issues/${prNumber}/comments`, "--input", "-"],
				{ stdin: payload },
			);
			return JSON.parse(response || "{}").node_id;
		},

		async resolveReviewThread(threadId: string): Promise<void> {
			await graphql(
				`mutation($threadId: ID!) {
          resolveReviewThread(input: { threadId: $threadId }) { thread { isResolved } }
        }`,
				{ threadId },
			);
		},

		setIssueStatus,

		async runHook(command: string, cwd: string, env: Record<string, string>): Promise<void> {
			const mergedEnv = { ...process.env, ...env };
			const res = await new Promise<ExecResult>((resolve) => {
				execFile(
					"bash",
					["-lc", command],
					{ cwd, env: mergedEnv, timeout: 120_000, maxBuffer: 4 * 1024 * 1024 },
					(err, stdout, stderr) => {
						const exitCode =
							err && typeof (err as { code?: unknown }).code === "number"
								? ((err as { code: number }).code ?? 1)
								: err
									? 1
									: 0;
						resolve({ stdout: stdout ?? "", stderr: stderr ?? "", exitCode });
					},
				);
			});
			if (res.exitCode !== 0) {
				throw new Error(`Hook "${command}" failed (exit ${res.exitCode}): ${(res.stderr || res.stdout).trim().slice(0, 400)}`);
			}
		},

		async rerunFailedJobs(repo: string, runId: string): Promise<boolean> {
			const res = await exec("gh", ["run", "rerun", runId, "--failed", "--repo", repo]);
			return res.exitCode === 0;
		},
	};
}
