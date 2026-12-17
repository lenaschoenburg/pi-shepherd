import type { HumanFeedbackItem, PRDeliveryInput } from "./types.ts";
import type { PrCheckItem } from "./github.ts";

export interface SimplifyVerdict {
	verdict: "UPDATED" | "NO_CUTS";
	summary: string;
}

export interface ReviewVerdict {
	verdict: "HAPPY" | "NEEDS_CHANGES";
	summary: string;
}

export interface TriageVerdict {
	classification: "NO_ACTION" | "SIMPLE_NIT" | "SUBSTANTIAL";
	summary: string;
	draftReply: string;
}

export type BotFixOutcome = "FIXED" | "RERAN_FLAKE" | "UNRELATED_FLAKE" | "WAIT_CI";

export type CiTriageOutcome = "CODE_FIX_NEEDED" | "RERAN_FLAKE" | "UNRELATED_FLAKE" | "WAIT_CI";

const BUILD_WARNINGS_RULE =
	"- Ignore pre-existing upstream build, annotation-processor, JVM, or dependency warnings outside your changed files — only fix warnings introduced by your diff, and do NOT call `ask_coordinator` to ask permission over unchanged upstream warnings.";

function toolHygieneRule(baseBranch: string, readOnly: boolean): string {
	const diffBase = baseBranch.startsWith("origin/") ? baseBranch : `origin/${baseBranch}`;
	const fileTools = readOnly ? "`read`" : "`read`/`edit`/`write`";
	const syncBuild = readOnly
		? ""
		: " Run build/test commands (e.g. `./gradlew`) synchronously with an explicit `timeout` (e.g. `600`–`900`s) instead of backgrounding with `&` and polling `tail`/`sleep`, and do NOT silence stdout with `> /tmp/log 2>&1` (stream progress directly via e.g. `--console=plain` or `| tee /tmp/log` so hung test JVMs stay distinguishable from active builds).";
	return `- Tool hygiene: \`bash\` already runs with \`cwd\` set to the worktree (no need to run \`cd\`/\`pwd\` on every call). Prefer ${fileTools} over \`cat\`/\`sed\`/\`python3\` loops in \`bash\`, and diff against \`${diffBase}...HEAD\` (never local \`${baseBranch}\`).${syncBuild}`;
}

export function buildImplementPrompt(input: PRDeliveryInput, extraNote?: string): string {
	return [
		`You are implementing a PR in worktree: ${input.worktree}`,
		`Branch: ${input.branch} (base: ${input.baseBranch})`,
		input.issueNumber ? `Issue: #${input.issueNumber}` : "",
		"",
		"## Task",
		input.task,
		extraNote ? `\n## Additional Guidance from Coordinator\n${extraNote}` : "",
		"",
		"## Instructions",
		"- Treat `Task` above as a **problem statement and initial direction**, not an infallible spec. Once you read the actual code, if any requested detail turns out to be over-defensive, awkward, or contradicted by the codebase or threat model, challenge it via `ask_coordinator` instead of blindly implementing it.",
		"- Implement the smallest complete, clean change that satisfies the problem.",
		"- Run the relevant build, test, and style/static checks yourself before finishing.",
		BUILD_WARNINGS_RULE,
		toolHygieneRule(input.baseBranch, false),
		"- Commit your changes on this branch in clean, logical Conventional Commits (`<type>: <description>` <= 72 chars with body explaining what/why). Do NOT push or open a PR — the workflow handles that next.",
		"- If you hit a genuine design ambiguity, missing requirement, or blocking trade-off that you cannot resolve safely from the repo/docs, call `ask_coordinator` with a crisp question and wait for the answer.",
		"- End with a concise summary (what changed, key tests verified).",
	]
		.filter(Boolean)
		.join("\n");
}

export function buildSimplifyPrompt(
	input: PRDeliveryInput,
	round: number,
	reviewerFeedback?: string,
): string {
	const diffBase = input.baseBranch.startsWith("origin/") ? input.baseBranch : `origin/${input.baseBranch}`;
	const lines = [
		`You are the SIMPLIFIER in round ${round}/${input.maxReviewRounds} of a local pre-PR simplification & review pass.`,
		`Worktree: ${input.worktree} | Branch: ${input.branch} | Base: ${input.baseBranch}`,
		"",
		"## Task Context",
		input.task,
		"",
		"## Goal",
		"Treat `Task Context` above as the **problem statement and invariants** (challenge any over-defensive or codebase-contradicted detail via `ask_coordinator` rather than blindly preserving it). Apply `ponytail` discipline to the branch diff (`git diff " + `${diffBase}...HEAD` + "` — fall back to `" + `${input.baseBranch}...HEAD` + "` only if remote ref is absent):",
		"- Cut unnecessary abstractions, wrappers, speculative flexibility, duplicated code, and dead branches.",
		"- **Threat-Model & Asymmetry Check:** Every extra validation pass, defensive guard, or behavioral asymmetry between sibling paths (e.g. path A accepting trailing bytes while path B double-parses to reject them) must be justified by a **concrete, realistic production failure scenario** under the project's threat model — never just 'defensive' or 'mentioned in task'. Cut unjustified double-work or challenge questionable task assumptions via `ask_coordinator`.",
		"- Never weaken genuine trust-boundary validation, concurrency/durability invariants, error handling, or high-value tests.",
		"- Keep changes verified with tests/checks.",
	];

	if (reviewerFeedback) {
		lines.push(
			"",
			"## Reviewer Findings from Previous Round (address these first!)",
			reviewerFeedback,
		);
	}

	lines.push(
		"",
		"## Commit & Output Contract",
		BUILD_WARNINGS_RULE,
		toolHygieneRule(input.baseBranch, false),
		"- If you made changes, run relevant tests/checks and commit them cleanly on this branch (do NOT push). Because this is still pre-human-review, prefer folding small fixes/simplifications into the relevant logical feature commit(s) (or a single clean follow-up commit when structurally distinct) rather than accumulating a tail of tiny fixup commits.",
		"- If you hit a genuine ambiguity, call `ask_coordinator`.",
		"- End your final message with an explicit verdict line on its own line:",
		"  `SIMPLIFY_VERDICT: UPDATED`  (if you committed improvements)",
		"  or",
		"  `SIMPLIFY_VERDICT: NO_CUTS`  (if nothing material should change)",
	);
	return lines.join("\n");
}

export function buildReviewPrompt(
	input: PRDeliveryInput,
	round: number,
	simplifierSummary?: string,
): string {
	const diffBase = input.baseBranch.startsWith("origin/") ? input.baseBranch : `origin/${input.baseBranch}`;
	return [
		`You are the READ-ONLY REVIEWER in round ${round}/${input.maxReviewRounds} of a pre-PR review pass.`,
		`Worktree: ${input.worktree} | Branch: ${input.branch} | Base: ${input.baseBranch}`,
		"You do NOT edit files. Inspect the branch diff (`git diff " + `${diffBase}...HEAD` + "` — fall back to `" + `${input.baseBranch}...HEAD` + "` only if remote ref is absent) and the actual source/test files.",
		"",
		"## Task Context",
		input.task,
		simplifierSummary ? `\n## Simplifier Report\n${simplifierSummary}` : "",
		"",
		"## What to Check",
		"1. Correctness, concurrency, durability, silent failure modes, and downstream caller compatibility.",
		"2. Did simplification accidentally remove a subtle guard or weaken a test?",
		"3. **Threat-Model & Asymmetry Check:** Treat `Task Context` as a problem statement, not a rigid spec. Flag any extra validation pass, double-work, defensive guard, or unexplained behavioral asymmetry between sibling paths that lacks a concrete, realistic production failure scenario (even if it looked requested in the task).",
		"4. Are there still major structural simplifications worth taking (ponytail)?",
		"5. Cap findings at **at most 5 concrete, high-signal items** — do NOT request cosmetic nits or style churn, and do NOT return `REVIEW_VERDICT: NEEDS_CHANGES` solely over commit count or commit-history squashing if the code and tests are clean (you may mention commit tidying as a non-blocking note under `REVIEW_VERDICT: HAPPY`).",
		toolHygieneRule(input.baseBranch, true),
		"",
		"## Verdict Contract",
		"End your final message with an explicit verdict line on its own line:",
		"- `REVIEW_VERDICT: HAPPY`  (no blocking bugs or major simplifications remaining)",
		"- `REVIEW_VERDICT: NEEDS_CHANGES`  (concrete bugs or substantial cuts listed above)",
	]
		.filter(Boolean)
		.join("\n");
}

export function buildCiTriagePrompt(params: {
	input: PRDeliveryInput;
	prNumber: number;
	failedChecks: readonly PrCheckItem[];
	priorFlakeReruns: number;
}): string {
	const diffBase = params.input.baseBranch.startsWith("origin/")
		? params.input.baseBranch
		: `origin/${params.input.baseBranch}`;
	return [
		`You are performing a fast READ-ONLY CI failure triage on Draft PR #${params.prNumber} (${params.input.repo}).`,
		`Worktree: ${params.input.worktree} | Branch: ${params.input.branch} | Prior flake reruns on this SHA: ${params.priorFlakeReruns}`,
		"Do NOT edit files, do NOT run local Gradle/Maven builds, and do NOT wait/poll CI (`gh event listen` / `gh run watch` / `sleep` are forbidden).",
		"",
		"## Failing CI Checks",
		...params.failedChecks.map(
			(c) => `- ${c.name}${c.workflow ? ` (${c.workflow})` : ""}: ${c.conclusion}${c.url ? ` — ${c.url}` : ""}`,
		),
		"",
		"## Instructions",
		`1. Inspect the failed job logs via \`gh run view --job <id> --log-failed --repo ${params.input.repo}\` (or \`gh api repos/${params.input.repo}/actions/jobs/<id>/logs\`) and compare against this PR's changed modules (\`git diff --stat ${diffBase}...HEAD\`).`,
		"2. Classify cleanly:",
		"   - **Real PR failure** (compile/Spotless/Checkstyle/ArchUnit/NullAway/test failure caused by or touching this PR's changes): output a crisp diagnosis (exact failing test/check, file, error snippet) so the code-fixer can jump straight to fixing without re-downloading logs, and end with `CI_TRIAGE_VERDICT: CODE_FIX_NEEDED`.",
		`   - **Unrelated infra/timeout/main-branch flake (first time):** if the failure is clearly unrelated (e.g. 0 test failures in Failsafe fork timeout, runner/network error, unrelated module timeout) and \`Prior flake reruns\` is 0, trigger \`gh run rerun <run-id> --failed --repo ${params.input.repo}\` once and end with \`CI_TRIAGE_VERDICT: RERAN_FLAKE\`. If \`gh run rerun\` says the workflow is still running, exit immediately with \`CI_TRIAGE_VERDICT: WAIT_CI\`.`,
		"   - **Persistent upstream/main flake:** if already rerun or clearly a broken `main`-branch test unrelated to this PR, summarize the evidence concisely and end with `CI_TRIAGE_VERDICT: UNRELATED_FLAKE`.",
		"",
		"## Verdict Contract (exact marker on its own line)",
		"`CI_TRIAGE_VERDICT: CODE_FIX_NEEDED` | `CI_TRIAGE_VERDICT: RERAN_FLAKE` | `CI_TRIAGE_VERDICT: WAIT_CI` | `CI_TRIAGE_VERDICT: UNRELATED_FLAKE`",
	].join("\n");
}

export function buildBotFixPrompt(params: {
	input: PRDeliveryInput;
	prNumber: number;
	failedChecks: readonly PrCheckItem[];
	botFeedback: readonly HumanFeedbackItem[];
	round: number;
	triageDiagnosis?: string;
}): string {
	const sections: string[] = [
		`You are fixing automated CI / bot review feedback on Draft PR #${params.prNumber} (${params.input.repo}).`,
		`Worktree: ${params.input.worktree} | Branch: ${params.input.branch} | Round: ${params.round}/${params.input.maxBotFixRounds}`,
	];

	if (params.failedChecks.length > 0) {
		sections.push(
			"",
			"## Failing CI Checks",
			...params.failedChecks.map(
				(c) => `- ${c.name}${c.workflow ? ` (${c.workflow})` : ""}: ${c.conclusion}${c.url ? ` — ${c.url}` : ""}`,
			),
		);
	}

	if (params.triageDiagnosis) {
		sections.push("", "## Pre-Fetched CI Failure Diagnosis (from read-only triage)", params.triageDiagnosis);
	}

	if (params.botFeedback.length > 0) {
		sections.push("", "## Automated Review Comments / Threads");
		for (const item of params.botFeedback) {
			const loc = item.path ? ` (${item.path}${item.line ? `:${item.line}` : ""})` : "";
			const ids = [
				item.commentId ? `commentId=${item.commentId}` : "",
				item.threadId ? `threadId=${item.threadId}` : "",
			]
				.filter(Boolean)
				.join(" ");
			sections.push(`- [${item.kind}] @${item.author}${loc}${ids ? ` [${ids}]` : ""}:\n  ${item.body.slice(0, 6_000)}`);
		}
	}

	const cleanBase = params.input.baseBranch.replace(/^origin\//, "");
	sections.push(
		"",
		"## Instructions",
		"- Inspect CI logs (`gh run view --job <id> --log-failed` if needed) and evaluate each bot finding critically (apply `ponytail`: fix real bugs/valid points; politely explain & decline false positives or over-engineering).",
		`- **Stay within the PR's scope:** Inspect \`git diff --stat origin/${cleanBase}...HEAD\` before editing. Never expand scope to new modules, wire/protocol schemas, index templates, or broad architectural refactors to satisfy a speculative bot suggestion — politely decline out-of-scope bot suggestions, or call \`ask_coordinator\` if you find a genuine correctness bug that requires widening scope.`,
		"- If a failing check is clearly an unrelated infrastructure/timeout/main-branch flake with no code change needed:",
		"  - Re-run the failed workflow jobs once (`gh run rerun <run-id> --failed --repo " +
			params.input.repo +
			"`) so CI can turn green, and end with `BOT_FIX_VERDICT: RERAN_FLAKE`.",
		"  - If `gh run rerun` says the workflow is still running, do NOT wait — exit immediately with `BOT_FIX_VERDICT: WAIT_CI` so the workflow poller waits for it cleanly.",
		"  - If it is a persistent upstream flake that cannot be resolved from this branch (e.g. already failed on rerun or broken on `main`), do NOT push workaround commits — summarize the evidence and end with `BOT_FIX_VERDICT: UNRELATED_FLAKE` so the workflow escalates cleanly.",
		"- **NEVER block waiting on CI or GitHub events inside this step** (do NOT run `gh event listen`, `gh run watch`, `gh pr checks --watch`, or `sleep` polling loops — `bot_review_loop` polls CI automatically after you return, and holding this step blocks the local build slot for all other PRs!).",
		"- Verify your fixes locally with relevant tests/checks.",
		BUILD_WARNINGS_RULE,
		toolHygieneRule(params.input.baseBranch, false),
		"- **Draft PR commit hygiene:** Because this PR is still a **Draft** with no human reviews yet, prefer folding small bot/CI/Spotless/review fixes into the relevant logical feature commit(s) (amend or rebase + `git push --force-with-lease origin " +
			params.input.branch +
			"`) rather than piling up trailing `style:`/`fix:`/`refactor:` fixup commits — only add a new commit when the fix is a genuinely distinct logical change.",
		"- For each inline bot review thread (`commentId`), reply via REST (`gh api -X POST repos/" +
			params.input.repo +
			"/pulls/" +
			params.prNumber +
			"/comments/<commentId>/replies -f body='...'`) using plain-text commit SHAs WITHOUT backticks (e.g. `Fixed in abc1234`), and resolve the bot thread (`gh api graphql` `resolveReviewThread`).",
		"- If you are genuinely stuck or a failure needs architectural guidance, call `ask_coordinator`.",
		"- End your final message with an explicit verdict line on its own line: `BOT_FIX_VERDICT: FIXED` | `BOT_FIX_VERDICT: RERAN_FLAKE` | `BOT_FIX_VERDICT: WAIT_CI` | `BOT_FIX_VERDICT: UNRELATED_FLAKE`.",
	);

	return sections.join("\n");
}

export function buildHumanTriagePrompt(params: {
	input: PRDeliveryInput;
	prNumber: number;
	feedback: readonly HumanFeedbackItem[];
}): string {
	const items = params.feedback.map((item, idx) => {
		const loc = item.path ? ` (${item.path}${item.line ? `:${item.line}` : ""})` : "";
		const kindTag = item.reviewState ? `${item.kind} · ${item.reviewState}` : item.kind;
		return `### Item ${idx + 1}: @${item.author} [${kindTag}]${loc}\n${item.body}`;
	});

	return [
		`You are triaging human reviewer feedback on PR #${params.prNumber} (${params.input.repo}).`,
		`Worktree: ${params.input.worktree} (READ-ONLY: do NOT edit files, push, or post to GitHub!).`,
		"",
		"## Feedback",
		...items,
		"",
		"## Classification Rules",
		"- `NO_ACTION`: pure approval, praise, or acknowledgment with zero requested changes, nits, remarks, caveats, or open questions (e.g., \"LGTM!\", \"let's go\", \"Thanks!\"). NEVER choose `NO_ACTION` if there is ANY remark, nit, follow-up suggestion, caveat, or question — even inside an `APPROVED` review body.",
		"- `SIMPLE_NIT`: unambiguous typo, tiny formatting/doc nit, trivial test rename, or obvious 1-line fix with zero design/scope trade-off.",
		"- `SUBSTANTIAL`: any design discussion, architectural trade-off, scope question, pushback, request for non-trivial behavior change, or real question where Lena should decide before replying.",
		"When in doubt, classify as `SUBSTANTIAL`.",
		"",
		"## Output Contract (exact markers)",
		"Output these three sections cleanly:",
		"TRIAGE_CLASSIFICATION: NO_ACTION | SIMPLE_NIT | SUBSTANTIAL",
		"TRIAGE_SUMMARY:",
		"<2-4 bullet summary of what the reviewer is asking and the trade-off>",
		"DRAFT_REPLY:",
		"<concise proposed GitHub reply (plain-text commit SHAs, no backticks around SHAs)>",
	].join("\n");
}

export function buildHumanFixPrompt(params: {
	input: PRDeliveryInput;
	prNumber: number;
	reason: string;
	feedback?: readonly HumanFeedbackItem[];
	failedChecks?: readonly PrCheckItem[];
	extraGuidance?: string;
	isDraft?: boolean;
	hasConflict?: boolean;
}): string {
	const prLabel = params.isDraft ? `Draft PR #${params.prNumber}` : `PR #${params.prNumber}`;
	const sections = [
		`You are addressing an update on ${prLabel} (${params.input.repo}).`,
		`Worktree: ${params.input.worktree} | Branch: ${params.input.branch}`,
		`Trigger: ${params.reason}`,
	];

	if (params.failedChecks?.length) {
		sections.push(
			"",
			"## Failing Checks",
			...params.failedChecks.map((c) => `- ${c.name}: ${c.conclusion}${c.url ? ` — ${c.url}` : ""}`),
		);
	}

	if (params.feedback?.length) {
		sections.push("", "## Comments to Address");
		for (const item of params.feedback) {
			const loc = item.path ? ` (${item.path}${item.line ? `:${item.line}` : ""})` : "";
			sections.push(
				`- @${item.author}${loc}${item.commentId ? ` [commentId=${item.commentId}]` : ""}:\n  ${item.body.slice(0, 6_000)}`,
			);
		}
	}

	if (params.extraGuidance) {
		sections.push("", "## Coordinator / Author Guidance", params.extraGuidance);
	}

	const cleanBase = params.input.baseBranch.replace(/^origin\//, "");
	const rebaseRule = `- **Merge conflicts — ALWAYS rebase, NEVER merge:** Resolve conflicts against \`origin/${cleanBase}\` with \`git fetch origin ${cleanBase} && git rebase --no-update-refs origin/${cleanBase}\` and push with \`git push --force-with-lease origin ${params.input.branch}\`. **NEVER run \`git merge\` or create merge commits** (linear-history / \`check-merge-commits\` checks reject PRs containing merge commits).`;
	const commitRule = params.isDraft
		? `- Make the fix cleanly, verify with relevant tests/checks, and push. Because this PR is still a **Draft** with no human reviews yet, amending/squashing into clean logical commits and pushing with \`git push --force-with-lease origin ${params.input.branch}\` is authorized whenever helpful or requested. If resolving a conflict against \`origin/${cleanBase}\`, always \`git rebase --no-update-refs origin/${cleanBase}\` (never \`git merge\`).`
		: params.hasConflict
			? `${rebaseRule}\n- For any additional review-comment or CI fixes unrelated to the conflict, commit them cleanly on top before pushing.`
			: `- For review-comment or CI fixes with no merge conflict, commit as a new additive follow-up Conventional Commit and \`git push\` (do NOT force-push/rewrite reviewed commits).\n${rebaseRule}`;

	sections.push(
		"",
		"## Instructions",
		commitRule,
		`- **Stay strictly within the PR's scope:** Inspect \`git diff --stat origin/${cleanBase}...HEAD\` before editing. Never invent new schemas/protocol fields, index templates, new modules, or broad refactors on a PR under review — if addressing a failure or comment appears to require expanding scope beyond the PR's existing design, stop and call \`ask_coordinator\` instead of implementing it.`,
		...(params.failedChecks?.length
			? [
					"- If a failing CI check is clearly an unrelated infrastructure/test flake with no code change needed, re-run the failed jobs (`gh run rerun <run-id> --failed --repo " +
						params.input.repo +
						"`) so CI can turn green.",
				]
			: []),
		"- **NEVER block waiting on CI or GitHub events inside this step** (do NOT run `gh event listen`, `gh run watch`, `gh pr checks --watch`, or `sleep` polling loops — the workflow poller watches CI after you finish).",
		BUILD_WARNINGS_RULE,
		toolHygieneRule(params.input.baseBranch, false),
		...(!params.isDraft || params.feedback?.length
			? [
					"- Reply to any inline review comment via REST (`pulls/" +
						params.prNumber +
						"/comments/<commentId>/replies`) with plain-text commit SHAs (no backticks). Leave human review threads UNRESOLVED so the reviewer can resolve them.",
				]
			: []),
		"- Call `ask_coordinator` if anything is unclear.",
	);

	return sections.join("\n");
}

export interface DescribeRefreshVerdict {
	status: "UPDATED" | "UNCHANGED";
	description: string;
}

export function buildDescribePrPrompt(params: {
	input: PRDeliveryInput;
	commitLog: string;
	diffStat: string;
}): string {
	return [
		`Write a GitHub PR description as a senior engineer writing to a teammate reviewing the PR.`,
		`Worktree: ${params.input.worktree} (READ-ONLY: do NOT edit files or run git mutations).`,
		`PR title: ${params.input.title}`,
		`Branch: ${params.input.branch} -> ${params.input.baseBranch}`,
		params.input.issueNumber ? `Linked issue: #${params.input.issueNumber}` : "",
		"",
		"## Task / Goal",
		params.input.task,
		"",
		"## Branch Commit Log",
		params.commitLog,
		"",
		"## Diff Stat",
		params.diffStat,
		"",
		"## Writing Style ('written by humans, for humans')",
		"- Lead with the concrete problem or motivation in 1-2 plain sentences — no throat-clearing ('This PR introduces...').",
		"- Do NOT narrate the diff file-by-file; the reviewer already has the diff. Focus on the shape of the change, non-obvious trade-offs ('why this way instead of X'), and any tricky spot worth looking closely at.",
		"- **Plain technical facts over opaque helper names:** When referencing an existing internal helper, say plainly what library or mechanism it uses (e.g. 'reuses Zeebe's existing Jackson-based `MsgPackConverter` internally so Jackson stays out of the public API', NOT 'backed internally by `MsgPackConverter.convertToMap`, keeping the public API free of Jackson').",
		"- **Active, conversational 'before -> after' (no abstract headings):** Ban abstract `'X vs. Y:'` noun-phrase headings and passive policy prose. Write each 'Worth checking' bullet as 1-2 short active sentences ('Previously X; now Y, because Z').",
		"- **Plain verbs over nominalized AI-ese:** Say 'reading `rawValue` after the reader closes', NOT 'cursor-closed isolation of `rawValue`'. Avoid bold-prefix bullet spam (`- **Improved X:** ...`), emoji headers, and buzzwords ('comprehensive', 'robust', 'streamlined', 'cleanly', 'ensures', 'leverages').",
		"- **No test laundry lists:** Omit generic `'Tests cover A, B, C, D...'` comma-soup summaries — the test diff is right below. Mention testing ONLY if there is a notable gap, manual check, or non-obvious harness.",
		"- Keep length proportional to the change: a small fix is a short paragraph (plus 2-3 tight bullets if helpful), NOT a 5-section template.",
		"- **Smell Check before finalizing:** As you explain each 'Worth checking' choice in plain English, check whether you are having to justify an awkward asymmetry, double-work, or extra defensive pass with no concrete production failure scenario. If explaining it exposes a real design smell, call `ask_coordinator` to flag it BEFORE returning the PR description.",
		"- Inspect the actual diff (`git diff origin/" +
			params.input.baseBranch.replace(/^origin\//, "") +
			"...HEAD`) if commit messages leave anything unclear.",
		"- Output ONLY the PR description body markdown (no outer `## Description` header and NO `## Related issues` section — the workflow adds both automatically).",
		"- NEVER include internal workflow chatter (no `*_VERDICT:` markers, no 'Nothing pushed', no internal agent rounds/squashing notes, no commit SHAs wrapped in backticks).",
	]
		.filter(Boolean)
		.join("\n");
}

export function buildRefreshPrDescriptionPrompt(params: {
	input: PRDeliveryInput;
	prNumber: number;
	existingDescription: string;
	newCommitLog: string;
	diffStat: string;
}): string {
	return [
		`Check whether the description of PR #${params.prNumber} is still accurate after automated CI/bot fixes before moving to human review.`,
		`Worktree: ${params.input.worktree} (READ-ONLY: do NOT edit files or post to GitHub).`,
		"",
		"## Current PR Description",
		params.existingDescription || "(empty)",
		"",
		"## Commits Added Since Description Was Written",
		params.newCommitLog,
		"",
		"## Current Diff Stat",
		params.diffStat,
		"",
		"## Output Contract",
		"- If the added commits were minor polish/nits/test tweaks that do NOT change the PR's summary, behavior, or scope, respond with ONLY:",
		"  `PR_DESCRIPTION_STATUS: UNCHANGED`",
		"- Otherwise, respond with:",
		"  `PR_DESCRIPTION_STATUS: UPDATED`",
		"  followed by the refreshed PR description body in the same direct, human-to-human tone (plain active sentences, plain verbs over stacked nouns, state the library/mechanism behind internal helpers, no `'X vs. Y:'` headings, no test laundry lists, no AI filler, no outer `## Description` or `## Related issues` headers, plain-text SHAs if any).",
	].join("\n");
}

/** Deterministically strip internal workflow verdict markers or outer headers from a PR description. */
export function sanitizePrDescription(raw: string): string {
	return raw
		.split(/\r?\n/)
		.filter(
			(line) =>
				!/^\s*(?:SIMPLIFY_VERDICT|REVIEW_VERDICT|TRIAGE_CLASSIFICATION|PR_DESCRIPTION_STATUS)\s*:/i.test(line),
		)
		.join("\n")
		.replace(/^##\s*Description\s*\r?\n+/i, "")
		.replace(/\r?\n+##\s*Related issues[\s\S]*$/i, "")
		.trim();
}

export function parseRefreshDescriptionVerdict(raw: string): DescribeRefreshVerdict {
	const match = raw.match(/PR_DESCRIPTION_STATUS:\s*(UPDATED|UNCHANGED)/i);
	if (!match || match[1]!.toUpperCase() === "UNCHANGED") {
		return { status: "UNCHANGED", description: "" };
	}
	const after = raw.slice(match.index! + match[0].length);
	const description = sanitizePrDescription(after);
	if (!description) return { status: "UNCHANGED", description: "" };
	return { status: "UPDATED", description };
}

export function parseSimplifyVerdict(text: string): SimplifyVerdict {
	const match = text.match(/SIMPLIFY_VERDICT:\s*(UPDATED|NO_CUTS)/i);
	const verdict = match && match[1]!.toUpperCase() === "NO_CUTS" ? "NO_CUTS" : "UPDATED";
	return { verdict, summary: text.trim().slice(0, 24_000) };
}

export function parseReviewVerdict(text: string): ReviewVerdict {
	const match = text.match(/REVIEW_VERDICT:\s*(HAPPY|NEEDS_CHANGES)/i);
	// Default conservatively to NEEDS_CHANGES if marker is missing so silent failures can't slip through
	const verdict = match && match[1]!.toUpperCase() === "HAPPY" ? "HAPPY" : "NEEDS_CHANGES";
	return { verdict, summary: text.trim().slice(0, 32_000) };
}

export function parseCiTriageVerdict(text: string): { verdict: CiTriageOutcome; summary: string } {
	const match = text.match(/CI_TRIAGE_VERDICT:\s*(CODE_FIX_NEEDED|RERAN_FLAKE|UNRELATED_FLAKE|WAIT_CI)/i);
	// Default conservatively to CODE_FIX_NEEDED if marker is missing so real failures are never dropped
	const raw = match?.[1]?.toUpperCase();
	const verdict: CiTriageOutcome =
		raw === "RERAN_FLAKE" || raw === "UNRELATED_FLAKE" || raw === "WAIT_CI" ? raw : "CODE_FIX_NEEDED";
	return { verdict, summary: text.trim().slice(0, 16_000) };
}

export function parseBotFixVerdict(text: string): BotFixOutcome {
	const match = text.match(/BOT_FIX_VERDICT:\s*(FIXED|RERAN_FLAKE|UNRELATED_FLAKE|WAIT_CI)/i);
	if (!match) return "FIXED";
	const raw = match[1]!.toUpperCase();
	if (raw === "RERAN_FLAKE" || raw === "UNRELATED_FLAKE" || raw === "WAIT_CI") return raw;
	return "FIXED";
}

export function parseTriageVerdict(text: string): TriageVerdict {
	const clsMatch = text.match(/TRIAGE_CLASSIFICATION:\s*(NO_ACTION|SIMPLE_NIT|SUBSTANTIAL)/i);
	const raw = clsMatch?.[1]?.toUpperCase();
	const classification: TriageVerdict["classification"] =
		raw === "NO_ACTION" ? "NO_ACTION" : raw === "SIMPLE_NIT" ? "SIMPLE_NIT" : "SUBSTANTIAL";

	const summaryMatch = text.match(/TRIAGE_SUMMARY:\s*([\s\S]*?)(?:DRAFT_REPLY:|$)/i);
	const draftMatch = text.match(/DRAFT_REPLY:\s*([\s\S]*)$/i);

	return {
		classification,
		summary: (summaryMatch?.[1] ?? text).trim().slice(0, 8_000),
		draftReply: (draftMatch?.[1] ?? "").trim().slice(0, 8_000),
	};
}
