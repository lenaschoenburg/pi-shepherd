import type { CheckItemSnapshot, FailedCheckInfo, IgnoreCheckRule } from "./types.ts";

export interface PrCheckItem {
	runId?: number;
	replacementRunId?: number;
	kind?: CheckItemSnapshot["kind"];
	name: string;
	workflow?: string;
	status: string;
	conclusion: string;
	url?: string;
	timestamp?: string;
	startedAt?: string;
	completedAt?: string;
	runCreatedAt?: string;
}

export interface CheckSummary {
	state: "pending" | "success" | "failure";
	failedChecks: PrCheckItem[];
	activeSiblings: number;
	pendingCount: number;
	totalChecks: number;
}

export interface RawContextNode {
	__typename?: string;
	name?: string;
	status?: string;
	conclusion?: string | null;
	detailsUrl?: string;
	startedAt?: string;
	completedAt?: string;
	checkSuite?: {
		createdAt?: string;
		workflowRun?: RawCheckSuiteNode["workflowRun"];
	} | null;
	context?: string;
	state?: string;
	targetUrl?: string;
	createdAt?: string;
}

export interface RawCheckSuiteNode {
	status?: string;
	conclusion?: string | null;
	workflowRun?: { databaseId?: number; event?: string; createdAt?: string; workflow?: { id?: string; name?: string } | null } | null;
	matchingPullRequests?: { nodes?: Array<{ number: number; headRefOid: string; baseRefName: string; baseRefOid: string }> };
}

export const PENDING_SUITE_STATUSES = new Set(["QUEUED", "IN_PROGRESS", "REQUESTED", "WAITING", "PENDING"]);
export function parseContextNodes(nodes: readonly RawContextNode[] | undefined): CheckItemSnapshot[] {
	const out: CheckItemSnapshot[] = [];
	for (const n of nodes ?? []) {
		if (!n) continue;
		if (n.name) {
			out.push({
				kind: "check_run",
				name: n.name,
				runId: n.checkSuite?.workflowRun?.databaseId,
				workflowName: n.checkSuite?.workflowRun?.workflow?.name ?? undefined,
				status: n.status ?? "COMPLETED",
				conclusion: n.conclusion ?? null,
				detailsUrl: n.detailsUrl ?? undefined,
				startedAt: n.startedAt ?? undefined,
				completedAt: n.completedAt ?? undefined,
				runCreatedAt: n.checkSuite?.workflowRun?.createdAt ?? n.checkSuite?.createdAt ?? undefined,
			});
		} else if (n.context) {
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

// A cancelled suite can still finish with a failed summary job before its
// parallel replacement has created that job. The survivor need not be newer.
export function markReplacements(
	checks: Pick<CheckItemSnapshot, "runId" | "conclusion" | "replacementRunId">[],
	suites: readonly RawCheckSuiteNode[] | undefined,
	pr: { number?: number; headRefOid?: string; baseRefName?: string; baseRefOid?: string },
): void {
	if (!suites || !pr.number || !pr.headRefOid || !pr.baseRefName || !pr.baseRefOid) return;
	const active = new Map<string, number>();
	const cancelled = new Map<number, string>();
	for (const suite of suites) {
		const run = suite?.workflowRun;
		const workflow = run?.workflow?.id;
		const matches = suite?.matchingPullRequests?.nodes;
		const match = matches?.length === 1 && matches[0];
		if (!match || match.number !== pr.number || match.headRefOid !== pr.headRefOid ||
			match.baseRefName !== pr.baseRefName || match.baseRefOid !== pr.baseRefOid ||
			!workflow || run?.event !== "pull_request" || !run.databaseId) continue;
		if (suite.conclusion === "CANCELLED") cancelled.set(run.databaseId, workflow);
		else if (!suite.conclusion && PENDING_SUITE_STATUSES.has(suite.status ?? "")) active.set(workflow, run.databaseId);
	}
	for (const check of checks) {
		if (check.conclusion !== "FAILURE" || !check.runId) continue;
		const workflow = cancelled.get(check.runId);
		const replacement = workflow && active.get(workflow);
		if (replacement && replacement !== check.runId) check.replacementRunId = replacement;
	}
}

export function appendPendingSuiteChecks(
	checks: CheckItemSnapshot[],
	suites: readonly RawCheckSuiteNode[] | undefined
): void {
	if (!suites || suites.length === 0) return;
	const pendingWorkflows = new Set<string>();
	for (const c of checks) {
		if (isCheckPending(c) && c.workflowName) {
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

const REAL_FAILURE_CONCLUSIONS = new Set([
	"FAILURE",
	"TIMED_OUT",
	"ACTION_REQUIRED",
	"STARTUP_FAILURE",
	"ERROR",
]);

const PENDING_CHECK_STATUSES = new Set([
	"QUEUED",
	"IN_PROGRESS",
	"PENDING",
	"WAITING",
	"REQUESTED",
]);

const PASSING_CONCLUSIONS = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);

export interface ClassifiedChecks {
	deduped: CheckItemSnapshot[];
	failures: FailedCheckInfo[];
	activeSiblings: number;
	pendingCount: number;
	replacementRuns: number[];
	passedCount: number;
	cancelledOnly: boolean;
	allGreen: boolean;
}

export interface ClassifyChecksOptions {
	baseRefName?: string;
	isStacked?: boolean;
	ignoreChecks?: readonly IgnoreCheckRule[];
	rollupState?: string;
	checksTruncated?: boolean;
}

export function isStackedBase(baseRefName: string | undefined): boolean {
	if (!baseRefName) return false;
	const lower = baseRefName.trim().toLowerCase();
	return lower !== "" && lower !== "main" && lower !== "master";
}

export function matchesIgnoreCheckRule(
	check: CheckItemSnapshot,
	baseRefName: string | undefined,
	rules: readonly IgnoreCheckRule[] | undefined,
	stacked = isStackedBase(baseRefName),
): boolean {
	if (!rules || rules.length === 0) return false;
	const wfLower = (check.workflowName ?? "").toLowerCase();
	const nameLower = check.name.toLowerCase();

	for (const rule of rules) {
		if (!rule.workflow && !rule.name && !rule.namePrefix) continue;
		if (rule.whenStacked && !stacked) continue;
		if (rule.workflow && wfLower !== rule.workflow.toLowerCase()) continue;
		if (rule.name && nameLower !== rule.name.toLowerCase()) continue;
		if (rule.namePrefix && !nameLower.startsWith(rule.namePrefix.toLowerCase())) continue;
		return true;
	}
	return false;
}

function checkTimestamp(c: CheckItemSnapshot): number {
	const raw = c.completedAt ?? c.startedAt;
	if (!raw) return 0;
	const ms = Date.parse(raw);
	return Number.isFinite(ms) ? ms : 0;
}

function checkIdentity(c: CheckItemSnapshot): string {
	return `${c.kind}::${c.workflowName ?? ""}::${c.name}`;
}

export function checkDisplayName(c: { name: string; workflowName?: string }): string {
	return c.workflowName ? `${c.workflowName} / ${c.name}` : c.name;
}

export function isCheckPending(c: CheckItemSnapshot): boolean {
	if (c.kind === "status_context") {
		return c.conclusion === "PENDING" || c.conclusion === "EXPECTED" || PENDING_CHECK_STATUSES.has(c.status);
	}
	return c.status !== "COMPLETED" || PENDING_CHECK_STATUSES.has(c.status);
}

export function isCheckRealFailure(c: CheckItemSnapshot): boolean {
	if (isCheckPending(c)) return false;
	return c.conclusion !== null && REAL_FAILURE_CONCLUSIONS.has(c.conclusion);
}

/**
 * Deduplicate re-runs of the same check on a commit by keeping the most recent run.
 * Also collapses duplicate cancelled runs when a newer run of the same check name
 * is running or succeeded.
 */
export function deduplicateChecks(checks: CheckItemSnapshot[]): CheckItemSnapshot[] {
	const byKey = new Map<string, CheckItemSnapshot>();

	for (const c of checks) {
		const key = checkIdentity(c);
		const existing = byKey.get(key);
		if (!existing) {
			byKey.set(key, c);
			continue;
		}
		// An active/queued rerun ALWAYS supersedes a completed historical attempt on the same commit,
		// even when the newly queued rerun has no startedAt/completedAt timestamp yet!
		const prevPending = isCheckPending(existing);
		const nextPending = isCheckPending(c);
		if (nextPending && !prevPending) {
			byKey.set(key, c);
			continue;
		}
		if (prevPending && !nextPending) {
			continue;
		}
		// Never let a later cancelled summary mask a failure of the surviving run.
		if (isCheckRealFailure(existing) && isCheckRealFailure(c) &&
			Boolean(existing.replacementRunId) !== Boolean(c.replacementRunId)) {
			if (existing.replacementRunId) byKey.set(key, c);
			continue;
		}
		const prevTs = checkTimestamp(existing);
		const nextTs = checkTimestamp(c);
		if (nextTs > prevTs) {
			byKey.set(key, c);
		} else if (nextTs === prevTs) {
			// Tie-break: prefer active/non-cancelled over cancelled
			const prevCancelled = existing.conclusion === "CANCELLED";
			const nextCancelled = c.conclusion === "CANCELLED";
			if (prevCancelled && !nextCancelled) {
				byKey.set(key, c);
			}
		}
	}

	return Array.from(byKey.values());
}

export function classifyChecks(
	checks: CheckItemSnapshot[],
	options: ClassifyChecksOptions = {}
): ClassifiedChecks {
	const hadRawFailureOrCancelled = checks.some(
		(c) => !isCheckPending(c) && (isCheckRealFailure(c) || c.conclusion === "CANCELLED" || c.conclusion === "STALE")
	);
	const allDeduped = deduplicateChecks(checks);
	let ignoredPendingCount = 0;
	const deduped: CheckItemSnapshot[] = [];
	for (const c of allDeduped) {
		if (matchesIgnoreCheckRule(c, options.baseRefName, options.ignoreChecks, options.isStacked)) {
			if (isCheckPending(c)) ignoredPendingCount++;
			continue;
		}
		deduped.push(c);
	}
	const failures: FailedCheckInfo[] = [];
	let pendingCount = 0;
	let passedCount = 0;
	let cancelledCount = 0;
	const replacementRuns = new Set<number>();

	for (const c of deduped) {
		if (isCheckPending(c)) {
			pendingCount++;
			continue;
		}
		if (c.conclusion === "CANCELLED" || c.conclusion === "STALE") {
			cancelledCount++;
			continue;
		}
		if (c.conclusion === "FAILURE" && c.replacementRunId && !options.checksTruncated) {
			replacementRuns.add(c.replacementRunId);
			continue;
		}
		if (isCheckRealFailure(c)) {
			failures.push({
				name: c.name,
				workflowName: c.workflowName,
				conclusion: c.conclusion ?? "FAILURE",
				detailsUrl: c.detailsUrl,
			});
			continue;
		}
		if (c.conclusion && PASSING_CONCLUSIONS.has(c.conclusion)) {
			if (c.conclusion === "SUCCESS") {
				passedCount++;
			}
		}
	}

	// Fail-closed guards: never declare green if GitHub's aggregate rollup is PENDING/EXPECTED,
	// if check pagination was truncated, or if GitHub's rollup is FAILURE/ERROR that is NOT
	// explained by any raw failed/cancelled/stale check (active, ignored, or superseded by a rerun)!
	const rollupUpper = (options.rollupState ?? "").toUpperCase();
	if (
		failures.length === 0 &&
		(options.checksTruncated === true || !hadRawFailureOrCancelled) &&
		(rollupUpper === "FAILURE" || rollupUpper === "ERROR")
	) {
		failures.push({
			name: options.checksTruncated
				? "(truncated statusCheckRollup failure — check GitHub)"
				: `(GitHub statusCheckRollup ${rollupUpper})`,
			conclusion: rollupUpper,
		});
	}
	if (
		pendingCount === 0 &&
		((ignoredPendingCount === 0 && (rollupUpper === "PENDING" || rollupUpper === "EXPECTED")) ||
			options.checksTruncated === true)
	) {
		pendingCount = 1;
	}

	// Even ignored siblings can keep a failed Actions run open and prevent rerunning it.
	const activeSiblings = countSiblings(allDeduped, failures, options);
	pendingCount = Math.max(pendingCount, activeSiblings, replacementRuns.size);
	const cancelledOnly = failures.length === 0 && pendingCount === 0 && cancelledCount > 0 && passedCount === 0;
	const allGreen = failures.length === 0 && pendingCount === 0 && passedCount > 0;

	return {
		deduped,
		failures,
		activeSiblings,
		pendingCount,
		passedCount,
		cancelledOnly,
		replacementRuns: [...replacementRuns],
		allGreen,
	};
}

export function summarizeCheckState(
	classified: ClassifiedChecks
): "green" | "failing" | "pending" | "unknown" {
	if (classified.failures.length > 0) return "failing";
	if (classified.pendingCount > 0) return "pending";
	if (classified.allGreen) return "green";
	return "unknown";
}

export function extractWorkflowRunId(url: string | undefined): string | undefined {
	if (!url) return undefined;
	const match = url.match(/\/actions\/runs\/(\d+)(?:\/|$)/);
	return match?.[1];
}

export function toCheckSnapshot(c: PrCheckItem): CheckItemSnapshot {
	return {
		kind: c.kind ?? "check_run", name: c.name, workflowName: c.workflow,
		runId: c.runId, replacementRunId: c.replacementRunId,
		status: c.status.toUpperCase(), conclusion: c.conclusion.toUpperCase() || null,
		detailsUrl: c.url, startedAt: c.startedAt ?? c.timestamp, completedAt: c.completedAt, runCreatedAt: c.runCreatedAt,
	};
}

function toPrCheck(c: CheckItemSnapshot): PrCheckItem {
	const pending = isCheckPending(c);
	return {
		kind: c.kind, name: c.name, workflow: c.workflowName,
		runId: c.runId, replacementRunId: c.replacementRunId,
		status: pending && c.kind === "status_context" ? "PENDING" : c.status,
		conclusion: pending ? "" : c.conclusion ?? "", url: c.detailsUrl,
		timestamp: c.completedAt ?? c.startedAt, startedAt: c.startedAt, completedAt: c.completedAt, runCreatedAt: c.runCreatedAt,
	};
}

export function parseCheckContextNodes(nodes: readonly RawContextNode[] | undefined): PrCheckItem[] {
	return parseContextNodes(nodes).map(toPrCheck);
}

export function appendPendingWorkflowSuites(checks: PrCheckItem[], suites: readonly RawCheckSuiteNode[] | undefined): void {
	const normalized = checks.map(toCheckSnapshot);
	appendPendingSuiteChecks(normalized, suites);
	checks.push(...normalized.slice(checks.length).map(toPrCheck));
}

export function classifyPrChecks(
	checks: readonly PrCheckItem[], isStacked: boolean, ignoreChecks: readonly IgnoreCheckRule[],
	options?: { rollupState?: string; checksTruncated?: boolean },
): CheckSummary {
	const { failures, pendingCount, deduped, activeSiblings, allGreen } = classifyChecks(checks.map(toCheckSnapshot), { ...options, isStacked, ignoreChecks });
	return {
		state: failures.length ? "failure" : allGreen ? "success" : "pending",
		activeSiblings,
		failedChecks: failures.map(c => ({ name: c.name, workflow: c.workflowName, status: "COMPLETED", conclusion: c.conclusion, url: c.detailsUrl })),
		pendingCount, totalChecks: deduped.length,
	};
}

/**
 * Count how many checks belonging to the SAME workflow run (matching run ID from `url`,
 * or workflow name when run ID is absent) as any failed check are still pending/in-progress.
 *
 * Inspects ALL raw checks (including ignored checks) because even an ignored sibling job
 * inside the same GitHub Actions run keeps the run `in_progress` and causes
 * `gh run rerun <id> --failed` to fail with "This workflow is already running".
 */
export function countActiveSiblingsInFailedWorkflows(
	allChecks: readonly PrCheckItem[],
	failedChecks: readonly PrCheckItem[],
	options?: { rollupState?: string; checksTruncated?: boolean },
): number {
	return countSiblings(deduplicateChecks(allChecks.map(toCheckSnapshot)), failedChecks.map(toCheckSnapshot), options);
}

function countSiblings(
	all: CheckItemSnapshot[], failures: Pick<CheckItemSnapshot, "detailsUrl" | "workflowName">[], options?: ClassifyChecksOptions,
): number {
	if (!failures.length) return 0;
	const failed = failures.map(c => ({ run: extractWorkflowRunId(c.detailsUrl), workflow: c.workflowName?.toLowerCase() }));
	let active = 0;
	for (const check of all) {
		if (!isCheckPending(check)) continue;
		const run = extractWorkflowRunId(check.detailsUrl);
		const workflow = check.workflowName?.toLowerCase();
		if (failed.some(f => run && f.run ? run === f.run : workflow && workflow === f.workflow)) active++;
	}

	const rollupUpper = (options?.rollupState ?? "").toUpperCase();
	if (active === 0 && options?.checksTruncated && (rollupUpper === "PENDING" || rollupUpper === "EXPECTED")) {
		return 1;
	}
	return active;
}
