/**
 * Shepherd Extension (`shepherd`)
 *
 * One self-contained Pi extension combining:
 *   - Floating right-hand sidebar overlay (`Alt+W` / `/sidebar`) showing your GitHub
 *     epic as a nested tree (`Epic -> Feature -> Task -> Open PRs`) with milestone
 *     code-freeze timetable bars, stack-root/child cues, and clickable OSC 8 links.
 *   - Idle-waking PR backlog (`shepherd` tool + `/shepherd`) polling GitHub via batched
 *     GraphQL while Pi is idle (no background daemon) and waking the agent one event
 *     at a time when `auto` is armed.
 *
 * Surface area:
 *   Tool:      shepherd ({ action: "status" | "watch" | "done" | "park" | "start" | "inspect" | "reply" | "control", ... })
 *   Commands:  /shepherd [on | off | status | watch | epic | refresh | show | hide | #pr ...]
 *              /sidebar [show | hide | toggle | refresh]
 *   Shortcut:  Alt+W (toggle sidebar)
 */

import path from "node:path";
import { pins } from "../roam/route.ts";
import type { Fleet } from "../roam/model.ts";
import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	type ExtensionAPI,
	type ExtensionContext,
	truncateHead,
} from "@earendil-works/pi-coding-agent";
import { type AutocompleteItem, Box, Text, truncateToWidth } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
	ensureCiTimingStats,
	estimateCiEta,
	estimateMergeQueueEta,
	recordSnapshotObservations,
} from "./ci-eta.ts";
import {
	applyPollSnapshots,
	retireOwnedItems,
	classifyChecks,
	createInitialWatermark,
	pickNextDispatchableItem,
	resolveWorktreeForBranch,
	summarizeCheckState,
	syncWatermarkOnDone,
} from "./diff.ts";
import { fetchEpicTopology, selectEpicWatchPrNumbers } from "./epic.ts";
import { passiveWatches, prDetails, prFacts, recordFlowPr, flowPr, watchedSummary } from "./pr-status.ts";
import { FlowController, FlowWatchOverlay } from "./flow/controller.ts";
import { JUMPABLE_PHASES } from "./flow/types.ts";
import {
	buildFooterBadge,
	buildWidgetLines,
	formatItemDetail,
	formatDecisionReport,
	formatNapState,
	type NapTimer,
	formatStatusReport,
	formatWakeMessage,
} from "./format.ts";
import {
	detectGitHubRepo,
	discoverWorktrees,
	fetchMyOpenPrNumbers,
	fetchPrSnapshots,
	scalePollDelayForRateLimit,
	type ExecFn,
} from "./github.ts";
import {
	cancelSentinelNap,
	checkLocalSafetyForNap,
	computeAutoNapWakeAtMs,
	evaluateIdleNap,
	fetchSentinelStatus,
	getLatestUserPtyInputAtMs,
	isActiveFlowWorking,
	loadSentinelHostConfig,
	requestSentinelNap,
} from "./sentinel/client.ts";
import {
	compactContextIfNeeded,
	DEFAULT_COMPACT_BEFORE_NAP_PERCENT,
	DEFAULT_PRE_NAP_COMPACT_TIMEOUT_MS,
	evaluateHostAutoNap,
	mergeNapContributions,
	PreNapCompactPeer,
	type SessionNapContribution,
} from "./sentinel/pre-nap-compact.ts";
import {
	formatRelativeDuration,
	parseWakeAtMs,
	type FlowPrRef,
	type NapRequest,
	type WakeOnMode,
} from "./sentinel/types.ts";
import { SidebarController } from "./sidebar.ts";
import {
	archiveDreamProposal,
	buildDreamReviewPrompt,
	countArchivedDreamProposals,
	dreamSchedule,
	isVerifiedGeneratedProposal,
	listPendingDreamProposals,
	parseDreamConfig,
	readDreamCursor,
	releaseDreamProposalLock,
	runDreamHarvest,
	tryAcquireDreamProposalLock,
	type DreamConfig,
	type IndexedMessage,
	type DreamLockHandle,
	type DreamProposalSummary,
} from "./dream.ts";
import {
	createEmptyStore,
	getStoreDir,
	loadProjectDreamConfig,
	loadProjectIgnoreChecks,
	loadBotLogins,
	loadStore,
	reloadStoreFromDisk,
	resolveProjectRoot,
	saveStore,
} from "./store.ts";
import {
	prKey,
	type EpicConfig,
	type EpicTopology,
	type GraphqlRateLimit,
	type OnGreenTrigger,
	type WatchStore,
	type WorktreeInfo,
} from "./types.ts";
import { pickDecision, type InboxSelection } from "./inbox.ts";
import { compactWidget, decisionHint, decisionRows } from "./decisions.ts";
import { deskActivity, deskCard, serveDesk } from "./desk.ts";
import { deskChat } from "./desk-chat.ts";
import { deskFleet } from "./desk-fleet.ts";
import { buildWorkspaceView, type SidebarViewMode } from "./view.ts";

const STATUS_KEY = "shepherd";
const WIDGET_KEY = "shepherd";
const MODE_ENTRY_TYPE = "shepherd-mode";
const LEGACY_MODE_ENTRY_TYPE = "pr-watch-mode";
const SIDEBAR_VIEW_ENTRY_TYPE = "shepherd-sidebar-view";
const WAKE_MESSAGE_TYPE = "shepherd";
const STATUS_MESSAGE_TYPE = "shepherd-status";
const DREAM_MESSAGE_TYPE = "shepherd-dream";

const POLL_FAST_MS = 15_000;
const POLL_PENDING_MS = 45_000;
const POLL_QUIET_MS = 120_000;
const EPIC_CACHE_TTL_MS = 5 * 60 * 1000;
const EPIC_AUTO_REFRESH_MS = 3 * 60 * 1000;
const DREAM_POLL_MS = 60_000;

const IDLE_WAKE_SYMBOL = Symbol.for("pi.idle-wake.v1");
const WAKE_PENDING_MS = 10_000;

const WATCH_SUBCOMMANDS = ["on", "off", "status", "watch", "dream", "nap", "epic", "refresh", "show", "hide"] as const;
const DREAM_SUBCOMMANDS = ["status", "run", "review", "archive"] as const;
const SIDEBAR_SUBCOMMANDS = ["stacks", "epic", "show", "hide", "toggle", "refresh"] as const;

interface IdleWakeReservation {
	sessionId: string;
	sentAt?: number;
}

function getIdleWakeMap(): WeakMap<object, IdleWakeReservation> {
	const g = globalThis as Record<symbol, WeakMap<object, IdleWakeReservation> | undefined>;
	let map = g[IDLE_WAKE_SYMBOL];
	if (!map) {
		map = new WeakMap<object, IdleWakeReservation>();
		g[IDLE_WAKE_SYMBOL] = map;
	}
	return map;
}

function getReservation(ctx: ExtensionContext): IdleWakeReservation {
	const map = getIdleWakeMap();
	const manager = ctx.sessionManager as unknown as object;
	const sessionId = ctx.sessionManager.getSessionId();
	const current = map.get(manager);
	if (current && current.sessionId === sessionId) return current;
	const next: IdleWakeReservation = { sessionId };
	map.set(manager, next);
	return next;
}

function hasPendingWake(ctx: ExtensionContext, now = Date.now()): boolean {
	const res = getReservation(ctx);
	return res.sentAt !== undefined && now - res.sentAt < WAKE_PENDING_MS;
}

function parsePrNumbersFromArgs(tokens: string[]): number[] {
	const nums: number[] = [];
	for (const tok of tokens) {
		const cleaned = tok.trim().replace(/^#/, "");
		if (/^\d{1,7}$/.test(cleaned)) {
			const n = Number(cleaned);
			if (n > 0 && !nums.includes(n)) nums.push(n);
		}
	}
	return nums;
}

function truncateToolText(text: string): string {
	const t = truncateHead(text, { maxLines: DEFAULT_MAX_LINES, maxBytes: DEFAULT_MAX_BYTES });
	if (!t.truncated) return t.content;
	return `${t.content}\n\n[Output truncated: showing ${t.outputLines} of ${t.totalLines} lines]`;
}

function StringEnum<const T extends string[]>(values: readonly [...T], options: { description: string }) {
	return Type.Enum(values, { type: "string", ...options });
}

const shepherdToolSchema = Type.Object({
	action: StringEnum(["status", "watch", "done", "park", "start", "inspect", "reply", "control", "nap"] as const, {
		description:
			"Monitoring/backlog: status (watched PRs, backlog, active flows & sentinel), watch (add/remove PRs or toggle auto-wake), done (mark backlog item handled), park (park backlog item in needs_you). Durable PR delivery flows: start (launch single-PR flow), inspect (detailed flow state & transcript), reply (answer ask_coordinator or approve/revise parked gate), control (pause/resume/jump/abort). Remote build VM power: nap (ask pi-sentinel to suspend/stop this build VM until a GitHub PR event or wake time).",
	}),
	// --- Monitoring / backlog ---
	prs: Type.Optional(
		Type.Array(Type.Integer({ minimum: 1 }), {
			description: "PR numbers to watch (or unwatch when remove=true)",
		})
	),
	repo: Type.Optional(Type.String({ description: "GitHub repo as 'owner/name' (defaults to .shepherd.json / project repo)" })),
	epic: Type.Optional(
		Type.Boolean({
			description: "With action='watch': subscribe to all open PRs in the current epic (.shepherd.json) or your open PRs",
		})
	),
	remove: Type.Optional(Type.Boolean({ description: "With action='watch': unsubscribe the specified `prs`" })),
	armed: Type.Optional(Type.Boolean({ description: "With action='watch': enable (true) or pause (false) idle auto-wake & in-process flow runner" })),
	onGreen: Type.Optional(
		Type.Union([Type.Boolean(), Type.String()], {
			description:
				"With action='watch': one-shot trigger to wake once CI turns green (pass true to notify, or a short follow-up note like 'request review')",
		})
	),
	backfill: Type.Optional(
		Type.Boolean({
			description: "With action='watch': also enqueue already-unresolved review threads when first subscribing",
		})
	),
	id: Type.Optional(
		Type.Integer({
			minimum: 1,
			description: "Backlog item ID for action='done', 'park', or inspecting full details (incl. draftReply) with action='status'",
		})
	),
	note: Type.Optional(Type.String({ description: "Short resolution note for action='done', or optional guidance carried into a jumped phase for action='control'" })),
	summary: Type.Optional(Type.String({ description: "Concise summary of the question/tradeoff for action='park'" })),
	draftReply: Type.Optional(Type.String({ description: "Proposed GitHub reply or action plan for action='park'" })),
	poll: Type.Optional(Type.Boolean({ description: "With action='status': poll GitHub live before returning status" })),
	includeDone: Type.Optional(Type.Boolean({ description: "With action='status': include recently completed items" })),
	// --- Durable PR delivery flows ---
	flowId: Type.Optional(Type.String({ description: "Durable flow ID (optional for start/status/inspect; required for reply/control)" })),
	title: Type.Optional(Type.String({ description: "PR title (for action='start')" })),
	task: Type.Optional(Type.String({ description: "Implementation problem statement / invariants (for action='start')" })),
	worktree: Type.Optional(Type.String({ description: "Absolute or project-relative worktree path (for action='start')" })),
	branch: Type.Optional(Type.String({ description: "Git branch name in the worktree (for action='start')" })),
	baseBranch: Type.Optional(Type.String({ description: "Base branch for PR/stack (defaults to config defaultBranch, e.g. 'main')" })),
	issue: Type.Optional(Type.Number({ description: "Linked GitHub issue number (optional, for action='start')" })),
	closesIssue: Type.Optional(
		Type.Boolean({
			description: "Use 'Closes #<issue>' instead of 'Relates to #<issue>' in PR body (default false; set true for single-PR fixes)",
		})
	),
	startPhase: Type.Optional(
		StringEnum(JUMPABLE_PHASES, {
			description: "Phase to enter at (defaults to 'implement'; e.g. 'simplify' or 'bot_review_loop' for existing branches/PRs)",
		})
	),
	prNumber: Type.Optional(Type.Number({ description: "Existing PR number when starting/jumping into a post-PR phase" })),
	simplify: Type.Optional(Type.Boolean({ description: "Run local simplify+review loop before opening Draft PR (default true)" })),
	reviewers: Type.Optional(
		Type.Array(Type.String(), {
			description: "Override GitHub reviewers for this PR (for action='start' or action='reply' when approving awaiting_ready_ack)",
		})
	),
	labels: Type.Optional(Type.Array(Type.String(), { description: "Override GitHub labels for this PR (for action='start')" })),
	message: Type.Optional(Type.String({ description: "Private answer to ask_coordinator or private revise/retry guidance. Never public. Omit for decision='reply'." })),
	decision: Type.Optional(
		StringEnum(["approve", "revise", "reply", "ignore", "retry"] as const, {
			description: "Required except for ask_coordinator. reply confirms exactly one displayed draftReply without message. For custom or multiple replies use gh then ignore, or delegate with revise.",
		})
	),
	command: Type.Optional(
		StringEnum(["pause", "resume", "jump", "abort"] as const, {
			description: "Control command for action='control'",
		})
	),
	phase: Type.Optional(StringEnum(JUMPABLE_PHASES, { description: "Target phase when command='jump'" })),
	// --- Remote build VM power (`action: "nap"`) ---
	duration: Type.Optional(
		Type.String({
			description:
				"Max nap duration or local wake time for action='nap' (e.g. '3h', '45m', '08:30', or ISO timestamp). Wakes earlier if a GitHub event occurs.",
		})
	),
	wakeOn: Type.Optional(
		StringEnum(["any", "ci_settled", "timer_only"] as const, {
			description: "GitHub event wake trigger while napping (default: 'any')",
		})
	),
	reason: Type.Optional(Type.String({ description: "Short human-readable reason for action='nap'" })),
	force: Type.Optional(
		Type.Boolean({
			description: "Override local safety blockers when calling action='nap' (default false; never set while builds run)",
		})
	),
});

export default function shepherdExtension(pi: ExtensionAPI, native?: {
	session: string;
	delivery?: () => import("./flow/types.ts").DeliverySession | undefined;
	connect?: (controller: FlowController) => void;
	name?: string;
	activity?: { fleet?: Fleet; failed?: boolean; unconfirmed?: boolean; release?: string };
	busy: () => boolean;
	connected: () => boolean;
	paused: () => boolean;
	setPaused: (paused: boolean) => void;
	messages: (after: number) => Promise<IndexedMessage[]>;
}) {
	// The service owns this project even when Roam is restarting or the operator paused wakes.
	if (!native && pins(path.join(getStoreDir(), "desk")).reserved.has(resolveProjectRoot(process.cwd()).root)) return;
	const isReservedByAnotherWake = (ctx: ExtensionContext) => native?.busy() || hasPendingWake(ctx);
	const exec: ExecFn = (cmd, args, opts) => pi.exec(cmd, args, opts);

	let projectRoot = process.cwd();
	let epicConfig: EpicConfig | null = null;
	let epicLoading = false;

	let store: WatchStore = createEmptyStore(projectRoot, null);
	let cachedWorktrees: WorktreeInfo[] = [];

	let armed = false;
	let sidebarViewMode: SidebarViewMode = "stacks";
	let compacting = false;
	let preNapCompacting = false;
	let compactEpoch = { attempted: false };
	let preNapPeer: PreNapCompactPeer | null = null;
	let polling = false;
	let hasPendingCiBuffer = false;
	let lastRateLimit: GraphqlRateLimit | undefined;
	let widgetMode: "auto" | "pinned" | "hidden" = "auto";
	let generation = 0;

	let activeCtx: ExtensionContext | null = null;
	let pollTimer: ReturnType<typeof setTimeout> | undefined;
	let epicRefreshTimer: ReturnType<typeof setTimeout> | undefined;
	let idleNapTimer: ReturnType<typeof setTimeout> | undefined;
	let napTimer: NapTimer | undefined;
	let lastShepherdActivityMs = Date.now();
	const deskDir = path.join(getStoreDir(), "desk");
	let stopDesk: (() => void) | undefined;
	let fleet: ReturnType<typeof deskFleet> | undefined;
	let napCooldownUntilMs = 0;
	let idleSequence = 0;
	let napInFlight = false;
	let resumeTimer: ReturnType<typeof setInterval> | undefined;
	let lastWall = Date.now();
	let lastMono = performance.now();
	let catchingUp = false;
	let hadWorkingFlows = false;
	let activePollAbort: AbortController | null = null;
	let activeEpicAbort: AbortController | null = null;
	let inFlightPoll: Promise<void> | null = null;
	let dreamRunning = false;
	let activeDreamAbort: AbortController | null = null;
	let dreamTimer: ReturnType<typeof setInterval> | undefined;
	let dreamBackoffUntilMs = 0;
	let dreamConsecutiveErrors = 0;
	let activeDreamClaim: { filePath: string; lock: DreamLockHandle } | null = null;
	const dispatchedDreamFiles = new Set<string>();

	/** Items already auto-dispatched in this session (prevents loops & double-dispatch). */
	const dispatchedIds = new Set<number>();

	const flowController: FlowController = new FlowController(pi, {
		getPr: flow => flowPr(store, flow),
		orderedFlowIds: () => decisionRows(store, flowController.getActiveFlowViews()).flatMap(row => row.flow ? [row.flow.flowId] : []),
		isWakeReserved: (ctx) => isReservedByAnotherWake(ctx),
		reserveWake: (ctx) => {
			disarmIdleNapTimer();
			getReservation(ctx).sentAt = Date.now();
		},
		onStateChanged: () => {
			const owned = flowController.getOwnedPrKeys();
			const stale = Object.entries(store.watchedPrs).filter(([key, pr]) => pr.flowOnly && !owned.has(key));
			if (flowController.ownsRunner && (stale.length || store.items.some(i => i.status === "open" && i.kind !== "ci_passed" && owned.has(prKey(i.repo, i.prNumber))))) {
				store = reloadStoreFromDisk(store);
				const retired = retireOwnedItems(store, owned, Date.now());
				for (const id of retired) dispatchedIds.delete(id);
				for (const [key] of stale) if (store.watchedPrs[key]?.flowOnly) delete store.watchedPrs[key];
				if (retired.length || stale.length) saveStore(store);
			}
			renderUI(activeCtx);
			const workingNow = flowController.getActiveFlowViews().some(isActiveFlowWorking);
			if (workingNow) {
				hadWorkingFlows = true;
				lastShepherdActivityMs = Date.now();
				disarmIdleNapTimer();
			} else if (hadWorkingFlows) {
				hadWorkingFlows = false;
				lastShepherdActivityMs = Date.now();
				void scheduleIdleNapCheck(generation);
			}
		},
		onPrOpened: () => {
			if (activeCtx && epicConfig) {
				void refreshEpic(activeCtx, false);
			}
		},
		getCiStats: () => {
			// Observation and save are synchronous; never start from the stale UI snapshot.
			store = reloadStoreFromDisk(store);
			store.ciStats = ensureCiTimingStats(store.ciStats);
			return store.ciStats;
		},
		onPrPolled: pr => {
			recordFlowPr(store, pr, Date.now());
			saveStore(store);
		},
	});
	flowController.register();

	const sidebar = new SidebarController({
		renderWidget: (width, visible, theme) => compactWidget(decisionRows(store, flowController.getActiveFlowViews()), width, visible, theme),
		getView: () =>
			buildWorkspaceView({
				epicCfg: epicConfig,
				store,
				armed,
				polling,
				epicLoading,
				dispatchedIds,
				activeFlows: flowController.getActiveFlowViews(),
			}),
		getViewMode: () => sidebarViewMode,
		onToggleViewMode: () => {
			sidebarViewMode = sidebarViewMode === "stacks" ? "epic" : "stacks";
			persistSidebarViewMode();
			renderUI(activeCtx);
		},
		onToggleArmed: async () => {
			if (!activeCtx || !(await toggleRunner(activeCtx))) return;
			persistArmedMode();
			renderUI(activeCtx);
			scheduleNextPoll(generation);
			if (activeCtx?.hasUI) {
				activeCtx.ui.notify(
					armed ? "Shepherd auto-wake on." : "Shepherd auto-wake off (collect only).",
					"info"
				);
			}
			if (armed && activeCtx?.isIdle()) {
				const myGen = generation;
				setTimeout(() => {
					if (myGen === generation) tryDispatchNext(activeCtx);
				}, 0);
			}
		},
		onRefresh: () => {
			if (!activeCtx) return;
			void pollNow(activeCtx, { silent: true });
			if (epicConfig) void refreshEpic(activeCtx, false);
		},
	});

	function clearPollTimer() {
		if (pollTimer !== undefined) {
			clearTimeout(pollTimer);
			pollTimer = undefined;
		}
	}

	function clearEpicRefreshTimer() {
		if (epicRefreshTimer !== undefined) {
			clearTimeout(epicRefreshTimer);
			epicRefreshTimer = undefined;
		}
	}

	function disarmIdleNapTimer() {
		idleSequence++;
		if (idleNapTimer !== undefined) {
			clearTimeout(idleNapTimer);
			idleNapTimer = undefined;
		}
		napTimer = undefined;
	}

	function buildFlowPrRefs(): FlowPrRef[] {
		const refs: FlowPrRef[] = [];
		for (const f of flowController.getActiveFlowViews()) {
			if (!f.prNumber) continue;
			refs.push({ repo: f.repo, number: f.prNumber, pendingCi: f.pendingCi, ...f.observed });
		}
		return refs;
	}

	function buildNapContribution(): SessionNapContribution {
		store = reloadStoreFromDisk(store);
		return {
			repo: epicConfig?.repo ?? store.defaultRepo ?? null,
			viewerLogin: store.viewerLogin,
			watchedPrs: passiveWatches(store),
			flowPrs: buildFlowPrRefs(),
			ignoreChecks: loadProjectIgnoreChecks(projectRoot),
			botLogins: loadBotLogins(projectRoot),
		};
	}

	function isSessionBusyForNap(): boolean {
		return (
			compacting ||
			preNapCompacting ||
			catchingUp ||
			polling ||
			dreamRunning ||
			(activeCtx ? !activeCtx.isIdle() || isReservedByAnotherWake(activeCtx) : false) ||
			store.items.some((i) => i.status === "open") ||
			flowController.getActiveFlowViews().some(isActiveFlowWorking)
		);
	}

	function syncSessionPresence(): void {
		if (!preNapPeer) return;
		const workingFlows = flowController.getActiveFlowViews().filter(isActiveFlowWorking).length;
		const openBacklog = store.items.filter((i) => i.status === "open").length;
		const busy =
			compacting ||
			preNapCompacting ||
			catchingUp ||
			polling ||
			dreamRunning ||
			(activeCtx ? !activeCtx.isIdle() || isReservedByAnotherWake(activeCtx) : false);
		preNapPeer.updateStatus({
			projectRoot,
			projectLabel: epicConfig?.label ?? path.basename(projectRoot),
			armed: armed && flowController.canLeadAutoNap,
			busy,
			workingFlows,
			openBacklog,
			lastActivityMs: lastShepherdActivityMs,
		});
	}

	async function compactSelfBeforeNap(thresholdPercent: number) {
		if (compacting || preNapCompacting) return { status: "busy" as const };
		return compactContextIfNeeded(activeCtx, thresholdPercent, {
			epoch: compactEpoch,
			timeoutMs: DEFAULT_PRE_NAP_COMPACT_TIMEOUT_MS,
			onStart: () => {
				preNapCompacting = true;
			},
			onFinally: () => {
				preNapCompacting = false;
			},
		});
	}

	async function executeNap(options: {
		duration?: string;
		wakeOn?: WakeOnMode;
		reason?: string;
		force?: boolean;
		auto?: { wakeAtMs: number; sequence: number };
	}): Promise<{ text: string; wakeAtMs: number }> {
		const sentinelCfg = loadSentinelHostConfig();
		if (!sentinelCfg) {
			throw new Error(
				"No `sentinel` configured in ~/.pi/agent/shepherd/host.json. Add `{ \"sentinel\": { \"url\": \"http://pi-sentinel:8090\" } }` to enable VM naps."
			);
		}
		if (!options.auto && !options.force) {
			const safety = await checkLocalSafetyForNap({ activeFlows: flowController.getActiveFlowViews(), exec });
			if (!safety.safe) {
				throw new Error(`Refusing to nap — active work detected: ${safety.blockers.join("; ")}`);
			}
		}

		if (napInFlight) throw new Error("Nap request already in progress");
		syncSessionPresence();
		const peerRunner =
			preNapPeer ??
			new PreNapCompactPeer({
				baseDir: getStoreDir(),
				onCompactRequest: (t) => compactSelfBeforeNap(t),
				getNapContribution: () => buildNapContribution(),
				isBusy: () => isSessionBusyForNap(),
			});
		const preHostEval = evaluateHostAutoNap(peerRunner.listLiveSessions(), process.pid);
		if (!options.auto && !options.force && preHostEval.role === "blocked") {
			throw new Error(`Refusing to nap — sibling session active: ${preHostEval.blocker} (pass --force to override)`);
		}
		if (options.auto && (!canAutoNap(options.auto.sequence) || preHostEval.role !== "leader")) {
			throw new Error(
				preHostEval.role === "blocked"
					? `Sibling session active (${preHostEval.blocker}); deferring auto-nap`
					: "Idle check superseded or another session leads auto-nap",
			);
		}
		const baselineLatestActivityMs = Math.max(lastShepherdActivityMs, preHostEval.latestActivityMs, deskActivity(deskDir));

		napInFlight = true;
		try {
			const compactThreshold = sentinelCfg.compactBeforeNapPercent ?? DEFAULT_COMPACT_BEFORE_NAP_PERCENT;
			let compactedCount = 0;
			const [selfCompact, peerCompact] = await Promise.all([
				compactThreshold > 0 ? compactSelfBeforeNap(compactThreshold) : Promise.resolve({ status: "skipped" as const }),
				peerRunner.requestPeerCompactions(compactThreshold, {
					timeoutMs: DEFAULT_PRE_NAP_COMPACT_TIMEOUT_MS,
					isCancelled: options.auto ? () => options.auto!.sequence !== idleSequence : undefined,
				}),
			]);
			if (selfCompact.status === "compacted") compactedCount++;
			compactedCount += peerCompact.compacted;

			if (!options.auto && !options.force) {
				if (peerCompact.busy > 0) {
					throw new Error(
						`Refusing to nap — ${peerCompact.busy} sibling Pi session(s) active (pass --force to override)`,
					);
				}
				if (peerCompact.timedOut > 0 || peerCompact.incompatible > 0) {
					throw new Error(
						`Refusing to nap — ${peerCompact.timedOut + peerCompact.incompatible} sibling Pi session(s) did not confirm readiness (pass --force to override)`,
					);
				}
			}

			if (options.auto) {
				if (peerCompact.busy > 0) {
					throw new Error(`${peerCompact.busy} sibling Pi session(s) active; deferring auto-nap`);
				}
				if (peerCompact.timedOut > 0 || peerCompact.incompatible > 0) {
					throw new Error(`${peerCompact.timedOut + peerCompact.incompatible} sibling Pi session(s) did not confirm readiness; deferring auto-nap`);
				}
				const didWaitForCompaction =
					selfCompact.status === "compacted" || selfCompact.status === "error" || peerCompact.peers > 0;
				if (didWaitForCompaction) {
					syncSessionPresence();
					const postHostEval = evaluateHostAutoNap(peerRunner.listLiveSessions(), process.pid);
					if (!canAutoNap(options.auto.sequence, { ignoreNapInFlight: true }) || postHostEval.role !== "leader") {
						throw new Error("Idle check superseded during pre-nap handshake");
					}
					const [safety, lastPtyInputMs] = await Promise.all([
						checkLocalSafetyForNap({ activeFlows: flowController.getActiveFlowViews(), exec }),
						getLatestUserPtyInputAtMs(exec),
					]);
					const postDecision = evaluateIdleNap({
						nowMs: Date.now(),
						idleWindowMs: (sentinelCfg.autoNapIdleMin ?? 0) * 60_000,
						lastShepherdActivityMs: Math.max(lastShepherdActivityMs, postHostEval.latestActivityMs, deskActivity(deskDir)),
						lastPtyInputMs,
						cooldownUntilMs: napCooldownUntilMs,
						hasActiveWork: safety.hasActiveFlowWork,
						hasExternalBuild: safety.hasExternalBuild,
					});
					if (postDecision.action !== "nap") {
						throw new Error("New activity detected during pre-nap compaction; deferring auto-nap");
					}
				}
			}

			const merged = mergeNapContributions([buildNapContribution(), ...peerCompact.contributions]);
			const wakeAtMs = options.auto
				? (computeAutoNapWakeAtMs(sentinelCfg, Date.now())?.wakeAtMs ?? options.auto.wakeAtMs)
				: parseWakeAtMs(options.duration, Date.now(), sentinelCfg.defaultNapDuration ?? "3h");
			const wakeOn: WakeOnMode = options.wakeOn ?? "any";
			const req: NapRequest = {
				repo: merged.repo,
				viewerLogin: merged.viewerLogin,
				watchedPrs: merged.watchedPrs,
				ignoreChecks: merged.ignoreChecks,
				...(merged.botLogins.length > 0 ? { botLogins: merged.botLogins } : {}),
				repoSettings: merged.repoSettings,
				flowPrs: merged.flowPrs,
				wakeAtMs,
				wakeOn,
				reason: options.reason?.trim() || "Coordinator idle",
				sleepMode: sentinelCfg.sleepMode ?? "suspend",
			};

			if (options.auto || !options.force) {
				syncSessionPresence();
				const finalSessions = peerRunner.listLiveSessions();
				const finalHostEval = evaluateHostAutoNap(finalSessions, process.pid);
				const ackedSet = new Set(peerCompact.ackedPids);
				const hasUnackedPeer = finalSessions.some((s) => s.pid !== process.pid && !ackedSet.has(s.pid));
				if (options.auto) {
					if (
						!canAutoNap(options.auto.sequence, { ignoreNapInFlight: true }) ||
						finalHostEval.role !== "leader" ||
						hasUnackedPeer ||
						Math.max(finalHostEval.latestActivityMs, deskActivity(deskDir)) > baselineLatestActivityMs
					) {
						throw new Error("Host session state changed during pre-nap handshake; deferring auto-nap");
					}
				} else {
					const finalSafety = await checkLocalSafetyForNap({ activeFlows: flowController.getActiveFlowViews(), exec });
					if (!finalSafety.safe) {
						throw new Error(`Refusing to nap — active work started during pre-nap handshake: ${finalSafety.blockers.join("; ")}`);
					}
					if (finalHostEval.role === "blocked" || hasUnackedPeer) {
						const reason = finalHostEval.role === "blocked" ? finalHostEval.blocker : "new sibling Pi session joined";
						throw new Error(`Refusing to nap — sibling state changed during pre-nap handshake: ${reason} (pass --force to override)`);
					}
				}
			}
			const res = await requestSentinelNap(sentinelCfg, req);
			if (options.auto && options.auto.sequence !== idleSequence) {
				void cancelSentinelNap(sentinelCfg);
				throw new Error("Activity started while auto-nap was in flight; sent /cancel to sentinel");
			}
			disarmIdleNapTimer();

			const wakeIn = formatRelativeDuration(wakeAtMs - Date.now());
			const wakeClock = new Date(wakeAtMs).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
			const prCount = new Set([
				...Object.values(req.watchedPrs).map((w) => prKey(w.repo, w.number)),
				...(req.flowPrs ?? []).map((f) => prKey(f.repo, f.number)),
			]).size;
			const compactNote = compactedCount > 0 ? ` (compacted ${compactedCount} session(s))` : "";
			const peerNote = peerCompact.contributions.length > 0 ? ` across ${peerCompact.contributions.length + 1} sessions` : "";
			const triggerNote =
				wakeOn === "timer_only"
					? `timer only until ${wakeClock} (${wakeIn})`
					: `waking on ${wakeOn === "ci_settled" ? "CI settle" : "any GitHub event"} across ${prCount} PR(s)${peerNote} or at ${wakeClock} (${wakeIn})`;
			return {
				wakeAtMs,
				text: `Nap scheduled via ${sentinelCfg.url} (${req.sleepMode})${compactNote}: ${res.message} — ${triggerNote}.`,
			};
		} finally {
			napInFlight = false;
		}
	}

	function napStatus(): string {
		if (flowController.managedElsewhere) return "another session owns runner";
		if (!armed) return "auto-wake off";
		if (napInFlight) return "nap request in progress";
		const count = flowController.getActiveFlowViews().filter(isActiveFlowWorking).length;
		const blocker = count ? `${count} active flow${count === 1 ? "" : "s"}` : catchingUp ? "post-wake sync" :
			dreamRunning ? "dream synthesis" : compacting ? "compaction" : store.items.some(i => i.status === "open") ? "open backlog" :
			!activeCtx?.isIdle() ? "active session" : isReservedByAnotherWake(activeCtx) ? "pending wake" : undefined;
		return formatNapState(napTimer, blocker);
	}

	function decisionReport() {
		return formatDecisionReport(decisionRows(store, flowController.managedElsewhere ? [] : flowController.getActiveFlowViews()));
	}

	async function formatSentinelStatusSection(): Promise<string | null> {
		const cfg = loadSentinelHostConfig();
		if (!cfg) return null;
		const st = await fetchSentinelStatus(cfg);
		const autoNapNote = cfg.autoNapIdleMin ? `Auto-nap (${cfg.autoNapIdleMin}m idle): ${napStatus()}` : "Auto-nap: off";
		if (!st) return `**Sentinel:** unreachable (${cfg.url}) | ${autoNapNote}`;
		const compactPct = cfg.compactBeforeNapPercent ?? DEFAULT_COMPACT_BEFORE_NAP_PERCENT;
		const compactNote = compactPct > 0 ? `compact>=${compactPct}%` : "compact=off";
		const parts = [`**Sentinel:** ${st.status} (${cfg.url})`, `VM=${st.vmStatus}`, autoNapNote, compactNote];
		if (st.lastWakeReason) {
			const ago = st.lastWakeAtMs ? ` (${formatRelativeDuration(Date.now() - st.lastWakeAtMs)} ago)` : "";
			parts.push(`last wake: ${st.lastWakeReason}${ago}`);
		}
		if (st.lastPollError) parts.push(`error: ${st.lastPollError}`);
		return parts.join(" | ");
	}

	/**
	 * Event-driven dual-clock auto-nap scheduler:
	 * Evaluates both `lastShepherdActivityMs` and live user PTY keyboard input (`atimeMs` on /dev/pts/*).
	 * Arms a single exact `setTimeout` for the remaining time on whichever clock is newer, and is
	 * disarmed immediately whenever new Pi/flow activity occurs.
	 */
	function canAutoNap(sequence: number, opts?: { ignoreNapInFlight?: boolean }): boolean {
		checkResume();
		return sequence === idleSequence && armed && flowController.canLeadAutoNap && !catchingUp && !dreamRunning &&
			(!napInFlight || Boolean(opts?.ignoreNapInFlight)) &&
			!!activeCtx?.isIdle() && !compacting && !isReservedByAnotherWake(activeCtx) &&
			!store.items.some(i => i.status === "open") && !flowController.getActiveFlowViews().some(isActiveFlowWorking);
	}

	async function scheduleIdleNapCheck(myGen: number): Promise<void> {
		if (myGen !== generation) return;
		disarmIdleNapTimer();
		syncSessionPresence();
		const sequence = idleSequence;
		function retry(reason: string, delayMs = 60_000, kind: NapTimer["kind"] = "retry") {
			if (sequence !== idleSequence || myGen !== generation) return;
			napTimer = { kind, reason, at: Date.now() + delayMs };
			idleNapTimer = setTimeout(() => {
				if (sequence === idleSequence) void scheduleIdleNapCheck(myGen);
			}, delayMs);
		}
		try {
			const cfg = loadSentinelHostConfig();
			if (!cfg?.autoNapIdleMin || !canAutoNap(sequence)) return;
			const hostEval = evaluateHostAutoNap(preNapPeer?.listLiveSessions() ?? [], process.pid);
			if (hostEval.role === "follower") return retry(`coordinated by ${hostEval.leaderLabel}`);
			if (hostEval.role === "blocked") return retry(`blocked by ${hostEval.blocker}`);
			const [safety, lastPtyInputMs] = await Promise.all([
				checkLocalSafetyForNap({ activeFlows: flowController.getActiveFlowViews(), exec }),
				getLatestUserPtyInputAtMs(exec),
			]);
			if (!canAutoNap(sequence)) return;
			const now = Date.now();
			const decision = evaluateIdleNap({
				nowMs: now, idleWindowMs: cfg.autoNapIdleMin * 60_000,
				lastShepherdActivityMs: Math.max(lastShepherdActivityMs, hostEval.latestActivityMs, deskActivity(deskDir)),
				lastPtyInputMs, cooldownUntilMs: napCooldownUntilMs,
				hasActiveWork: safety.hasActiveFlowWork, hasExternalBuild: safety.hasExternalBuild,
			});
			if (decision.action === "disarm") return;
			if (decision.action === "arm") {
				return decision.limitingClock ? retry(decision.limitingClock, decision.delayMs, "idle")
					: retry("blocked by external build", decision.delayMs);
			}
			const target = computeAutoNapWakeAtMs(cfg, now);
			if (!target || polling) return retry(polling ? "GitHub poll in progress" : "no wake target");
			await executeNap({
				auto: { sequence, wakeAtMs: target.wakeAtMs },
				reason: `auto-nap after ${cfg.autoNapIdleMin}m idle (wake by ${target.label})`,
			});
		} catch {
			retry("nap check deferred");
		}
	}

	// Native timers may still have their pre-suspend delay when the VM resumes.
	function checkResume() {
		const now = Date.now(), mono = performance.now();
		const gap = now - lastWall - (mono - lastMono);
		lastWall = now;
		lastMono = mono;
		if (gap <= 30_000 || !activeCtx) return;
		lastShepherdActivityMs = now;
		napCooldownUntilMs = now + 10 * 60_000;
		catchingUp = true;
		disarmIdleNapTimer();
		clearPollTimer();
		activePollAbort?.abort();
		activePollAbort = null;
		inFlightPoll = null;
		polling = false;
		flowController.resumeScheduling();
		void pollNow(activeCtx, { silent: true }).catch(err => console.warn("Shepherd resume poll failed", err));
	}

	function finishCatchUp(myGen: number) {
		if (!catchingUp || myGen !== generation) return;
		catchingUp = false;
		void scheduleIdleNapCheck(myGen);
	}

	function abortInFlightRequests() {
		if (activePollAbort) {
			activePollAbort.abort();
			activePollAbort = null;
		}
		if (activeEpicAbort) {
			activeEpicAbort.abort();
			activeEpicAbort = null;
		}
	}

	function persistArmedMode() {
		disarmIdleNapTimer();
		if (armed) void scheduleIdleNapCheck(generation);
		try {
			native?.setPaused(!armed);
			pi.appendEntry(MODE_ENTRY_TYPE, { armed });
		} catch {
			// Ignore if called before session is bound
		}
	}

	function persistSidebarViewMode() {
		try {
			pi.appendEntry(SIDEBAR_VIEW_ENTRY_TYPE, { mode: sidebarViewMode });
		} catch {
			// Ignore if called before session is bound
		}
	}

	function restoreSidebarViewMode(ctx: ExtensionContext): SidebarViewMode {
		let lastMode: SidebarViewMode = "stacks";
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type === "custom" && entry.customType === SIDEBAR_VIEW_ENTRY_TYPE) {
				const data = entry.data as { mode?: unknown } | undefined;
				if (data?.mode === "stacks" || data?.mode === "epic") {
					lastMode = data.mode;
				}
			}
		}
		return lastMode;
	}

	function restoreArmedModeOnReload(ctx: ExtensionContext): boolean {
		let lastArmed = false;
		for (const entry of ctx.sessionManager.getBranch()) {
			if (
				entry.type === "custom" &&
				(entry.customType === MODE_ENTRY_TYPE || entry.customType === LEGACY_MODE_ENTRY_TYPE)
			) {
				const data = entry.data as { armed?: unknown } | undefined;
				if (typeof data?.armed === "boolean") {
					lastArmed = data.armed;
				}
			}
		}
		return lastArmed;
	}

	function renderUI(ctx: ExtensionContext | null = activeCtx) {
		syncSessionPresence();
		sidebar.sync();
		if (!ctx || !ctx.hasUI) return;

		const theme = ctx.ui.theme;
		const flowViews = flowController.getActiveFlowViews();
		const parkedFlowCount = flowViews.filter((f) => f.state === "attention").length;
		ctx.ui.setStatus(
			STATUS_KEY,
			buildFooterBadge(store, armed, polling, theme, flowViews.length, parkedFlowCount)
		);

		// In TUI mode, the right-hand sidebar overlay owns display — avoid drawing a second above-editor widget
		if (ctx.mode === "tui") {
			ctx.ui.setWidget(WIDGET_KEY, undefined);
			return;
		}

		const openCount = store.items.filter((i) => i.status === "open").length;
		const needsYouCount = store.items.filter((i) => i.status === "needs_you").length;
		const shouldShowWidget =
			widgetMode === "pinned" || (widgetMode === "auto" && (openCount > 0 || needsYouCount > 0));

		if (!shouldShowWidget) {
			ctx.ui.setWidget(WIDGET_KEY, undefined);
			return;
		}

		ctx.ui.setWidget(WIDGET_KEY, buildWidgetLines(store, armed, polling, new Set(dispatchedIds), theme));
	}

	function nextPollIntervalMs(): number | null {
		const watched = Object.values(passiveWatches(store));
		if (watched.length === 0) return null;
		let base: number;
		if (hasPendingCiBuffer) base = POLL_FAST_MS;
		else if (watched.some((p) => p.lastRollupPending || p.inMergeQueue)) base = POLL_PENDING_MS;
		else base = POLL_QUIET_MS;
		return scalePollDelayForRateLimit(base, lastRateLimit);
	}

	function scheduleNextPoll(myGen: number) {
		clearPollTimer();
		if (myGen !== generation) return;
		const delay = nextPollIntervalMs();
		if (delay === null) return;
		pollTimer = setTimeout(() => {
			pollTimer = undefined;
			if (myGen !== generation || !activeCtx) return;
			void pollNow(activeCtx, { silent: true });
		}, delay);
	}

	function scheduleEpicAutoRefresh(myGen: number) {
		clearEpicRefreshTimer();
		if (myGen !== generation || !epicConfig) return;
		const delay = scalePollDelayForRateLimit(EPIC_AUTO_REFRESH_MS, lastRateLimit);
		epicRefreshTimer = setTimeout(() => {
			epicRefreshTimer = undefined;
			if (myGen !== generation || !activeCtx || !epicConfig) return;
			void refreshEpic(activeCtx, false, undefined, false);
		}, delay);
	}

	async function refreshEpic(
		ctx: ExtensionContext,
		notifyOnError: boolean,
		signal?: AbortSignal,
		force = true
	): Promise<EpicTopology | null> {
		const cfg = epicConfig;
		if (!cfg) return null;
		const myGen = generation;

		// Cross-session deduplication for background epic timer refreshes: if a sibling session
		// already refreshed the shared disk cache recently, reuse it with 0 GitHub RPCs!
		if (!force) {
			store = reloadStoreFromDisk(store);
			const ageMs = store.epic?.fetchedAt ? Date.now() - store.epic.fetchedAt : Number.POSITIVE_INFINITY;
			if (ageMs < EPIC_AUTO_REFRESH_MS * 0.85) {
				renderUI(ctx);
				scheduleEpicAutoRefresh(myGen);
				return store.epic ?? null;
			}
		}

		if (activeEpicAbort) activeEpicAbort.abort();
		const controller = new AbortController();
		activeEpicAbort = controller;
		const onExternalAbort = () => controller.abort();
		signal?.addEventListener("abort", onExternalAbort, { once: true });

		epicLoading = true;
		renderUI(ctx);

		try {
			const next = await fetchEpicTopology(exec, cfg, controller.signal);
			if (myGen !== generation) return null;
			epicLoading = false;
			if (next) {
				store = reloadStoreFromDisk(store);
				store.epic = next;
				if (next.viewerLogin) store.viewerLogin = next.viewerLogin;
				saveStore(store);
			}
			renderUI(ctx);
			return next;
		} catch (err) {
			if (myGen !== generation) return null;
			epicLoading = false;
			if (notifyOnError && ctx.hasUI) {
				const msg = err instanceof Error ? err.message : String(err);
				ctx.ui.notify(`Epic refresh failed: ${msg.slice(0, 160)}`, "warning");
			}
			renderUI(ctx);
			return null;
		} finally {
			signal?.removeEventListener("abort", onExternalAbort);
			if (activeEpicAbort === controller) activeEpicAbort = null;
			if (myGen === generation) {
				scheduleEpicAutoRefresh(myGen);
			}
		}
	}

	async function ensureDefaultRepo(): Promise<string | null> {
		if (store.defaultRepo) return store.defaultRepo;
		if (epicConfig?.repo) {
			store.defaultRepo = epicConfig.repo;
			return store.defaultRepo;
		}
		const detected = await detectGitHubRepo(exec, projectRoot);
		if (detected) {
			store.defaultRepo = detected;
		}
		return store.defaultRepo;
	}

	async function toggleRunner(ctx: ExtensionContext): Promise<boolean> {
		const next = !armed;
		try {
			await flowController.setRunnerArmed(ctx, next);
			armed = next;
			return true;
		} catch (error) {
			ctx.ui.notify(String(error), "warning");
			return false;
		}
	}

	function ownsProjectDispatch(): boolean {
		if (!armed || !flowController.canDispatchWatch) return false;
		if (
			preNapPeer &&
			preNapPeer.listLiveSessions().some(
				(s) => s.pid < process.pid && s.armed === true && s.projectRoot === projectRoot,
			)
		) {
			return false;
		}
		return true;
	}

	function releaseDreamClaim(): void {
		if (!activeDreamClaim) return;
		releaseDreamProposalLock(activeDreamClaim.lock);
		activeDreamClaim = null;
	}

	function formatDreamStatusLine(): string | null {
		const cfg = loadProjectDreamConfig(projectRoot);
		if (!cfg) return null;
		const cursor = readDreamCursor(projectRoot);
		const pending = listPendingDreamProposals(projectRoot);
		const archived = countArchivedDreamProposals(projectRoot);
		const parts = [
			dreamSchedule(cfg.schedule, cursor.lastRunAt, new Date(), cfg.timeZone).label,
			...(!armed ? ["paused (not armed)"] : []),
			cfg.hostCommand ? "host command" : `sources: ${cfg.sources.join(", ")}`,
			cfg.autoApply ? "auto-apply on" : "propose-only",
			dreamRunning ? "running now" : `${pending.length} pending (${archived} archived)`,
		];
		if (cursor.lastRunAt) {
			const ago = formatRelativeDuration(Date.now() - Date.parse(cursor.lastRunAt));
			const r = cursor.lastResult;
			parts.push(`last run ${ago} ago` + (r ? `: ${r.status} · sessions checked: ${r.sessionsChecked} · messages: ${r.messagesConsidered}` : ""));
		} else {
			parts.push("no completed runs yet");
		}
		if (cursor.lastFailure) parts.push(`last failure ${cursor.lastFailure.at}: ${cursor.lastFailure.reason}`);
		if (dreamBackoffUntilMs > Date.now()) {
			parts.push(`retry in ${formatRelativeDuration(dreamBackoffUntilMs - Date.now())}`);
		}
		return `**Dream:** ${parts.join(" | ")}`;
	}

	function dispatchDreamProposal(
		ctx: ExtensionContext,
		proposal: DreamProposalSummary,
		cfg: DreamConfig,
		auto: boolean,
	): boolean {
		if (activeDreamClaim) {
			if (!auto && ctx.hasUI) ctx.ui.notify("A dream proposal review is already in progress in this session.", "info");
			return false;
		}
		const lock = tryAcquireDreamProposalLock(proposal, ctx.sessionManager.getSessionId());
		if (!lock) {
			if (!auto && ctx.hasUI) ctx.ui.notify(`Dream proposal ${proposal.filename} is already locked by another session.`, "info");
			return false;
		}
		activeDreamClaim = { filePath: proposal.filePath, lock };
		if (auto) getReservation(ctx).sentAt = Date.now();
		dispatchedDreamFiles.add(proposal.filePath);
		disarmIdleNapTimer();
		lastShepherdActivityMs = Date.now();
		pi.sendMessage(
			{
				customType: DREAM_MESSAGE_TYPE,
				content: buildDreamReviewPrompt(proposal, cfg.sources.includes("atuin")),
				display: true,
				details: {
					filename: proposal.filename,
					filePath: proposal.filePath,
					itemCount: proposal.itemCount,
					auto,
				},
			},
			{ triggerTurn: true, deliverAs: "followUp" },
		);
		syncSessionPresence();
		return true;
	}

	function launchDreamHarvest(ctx: ExtensionContext, cfg: DreamConfig, options: { force?: boolean; manual?: boolean } = {}): void {
		if (dreamRunning) {
			if (options.manual && ctx.hasUI) ctx.ui.notify("Dream synthesis is already running.", "info");
			return;
		}
		if (options.manual) {
			dreamBackoffUntilMs = 0;
			dreamConsecutiveErrors = 0;
		}
		const myGen = generation;
		dreamRunning = true;
		disarmIdleNapTimer();
		if (options.manual) lastShepherdActivityMs = Date.now();
		const controller = new AbortController();
		activeDreamAbort = controller;
		syncSessionPresence();
		if (options.manual && ctx.hasUI) {
			ctx.ui.notify("Running dream synthesis in background…", "info");
		}
		const activeSessionFile = ctx.sessionManager.getSessionFile?.() ?? null;
		let proposedNow = false;
		void runDreamHarvest({
			projectRoot,
			config: cfg,
			force: options.force,
			activeSessionFile,
			coordinator: native,
			resolveOwnerRoot: (cwd) => resolveProjectRoot(cwd).root,
			signal: controller.signal,
		})
			.then((res) => {
				if (myGen !== generation || activeDreamAbort !== controller) return;
				dreamBackoffUntilMs = 0;
				dreamConsecutiveErrors = 0;
				if (res.status === "proposed") proposedNow = true;
				if (options.manual && activeCtx?.hasUI) {
					const msg =
						res.status === "proposed"
							? `Dream proposal created (${res.sessionsChecked} session(s)): ${path.basename(res.proposalPath!)}`
							: `Dream complete (${res.status}, ${res.sessionsChecked} session(s) checked, ${res.messagesConsidered} messages).`;
					activeCtx.ui.notify(msg, "info");
				}
			})
			.catch((err) => {
				if (myGen !== generation || activeDreamAbort !== controller || controller.signal.aborted) return;
				dreamConsecutiveErrors++;
				const backoffMs = Math.min(4 * 60 * 60_000, 15 * 60_000 * 2 ** (dreamConsecutiveErrors - 1));
				dreamBackoffUntilMs = Date.now() + backoffMs;
				if (options.manual && activeCtx?.hasUI) {
					activeCtx.ui.notify(`Dream failed: ${err instanceof Error ? err.message : String(err)}`, "warning");
				}
			})
			.finally(() => {
				if (activeDreamAbort !== controller) return;
				activeDreamAbort = null;
				dreamRunning = false;
				if (myGen === generation) {
					if (proposedNow) lastShepherdActivityMs = Date.now();
					syncSessionPresence();
					if (proposedNow && activeCtx) maybeTickDream(activeCtx);
					void scheduleIdleNapCheck(myGen);
				}
			});
	}

	function maybeTickDream(ctx: ExtensionContext | null = activeCtx): boolean {
		if (!ctx || !ownsProjectDispatch() || compacting) return false;
		const cfg = loadProjectDreamConfig(projectRoot);
		if (!cfg) return false;

		if (
			cfg.schedule &&
			!dreamRunning &&
			Date.now() >= dreamBackoffUntilMs &&
			dreamSchedule(cfg.schedule, readDreamCursor(projectRoot).lastRunAt, new Date(), cfg.timeZone).due
		) {
			launchDreamHarvest(ctx, cfg, { force: false, manual: false });
			return true;
		}

		if (
			!cfg.autoApply ||
			dreamRunning ||
			activeDreamClaim ||
			!ctx.isIdle() ||
			isReservedByAnotherWake(ctx) ||
			store.items.some((i) => i.status === "open")
		) {
			return false;
		}

		// Oldest verified Shepherd-generated proposal first so chronology is preserved and untrusted files never auto-apply
		const pending = listPendingDreamProposals(projectRoot).reverse();
		for (const proposal of pending) {
			if (dispatchedDreamFiles.has(proposal.filePath)) continue;
			if (!isVerifiedGeneratedProposal(projectRoot, proposal)) continue;
			if (dispatchDreamProposal(ctx, proposal, cfg, true)) return true;
		}
		return false;
	}

	function tryDispatchNext(ctx: ExtensionContext | null = activeCtx): boolean {
		if (!ownsProjectDispatch() || !ctx || compacting) return false;
		if (!ctx.isIdle()) return false;
		if (isReservedByAnotherWake(ctx)) return false;

		store = reloadStoreFromDisk(store);
		// Automatically skip passive wake events for PRs owned by an active durable flow
		const ownedPrs = flowController.getOwnedPrKeys();
		const skipIds = new Set<number>(dispatchedIds);
		if (ownedPrs.size > 0) {
			for (const item of store.items) {
				if (item.kind !== "ci_passed" && ownedPrs.has(prKey(item.repo, item.prNumber))) skipIds.add(item.id);
			}
		}
		const next = pickNextDispatchableItem(store, skipIds, cachedWorktrees);
		if (!next) return false;

		dispatchedIds.add(next.id);
		const reservation = getReservation(ctx);
		disarmIdleNapTimer();
		reservation.sentAt = Date.now();

		const wtRes = resolveWorktreeForBranch(next.headRefName, cachedWorktrees, store.watchedPrs, store.projectRoot);
		const wakeText = formatWakeMessage(next, wtRes);

		pi.sendMessage(
			{
				customType: WAKE_MESSAGE_TYPE,
				content: wakeText,
				display: true,
				details: {
					itemId: next.id,
					repo: next.repo,
					prNumber: next.prNumber,
					kind: next.kind,
					actorKind: next.actorKind,
					summary: next.summary,
				},
			},
			{ triggerTurn: true, deliverAs: "followUp" }
		);

		renderUI(ctx);
		return true;
	}

	async function pollNow(
		ctx: ExtensionContext,
		options: { silent?: boolean; signal?: AbortSignal } = {}
	): Promise<{ newCount: number; autoClosedCount: number; error?: string }> {
		if (inFlightPoll) {
			await inFlightPoll;
			return { newCount: 0, autoClosedCount: 0 };
		}

		const myGen = generation;
		store = reloadStoreFromDisk(store);
		const watchedList = Object.values(passiveWatches(store));
		if (watchedList.length === 0) {
			cachedWorktrees = await discoverWorktrees(exec, projectRoot);
			renderUI(ctx);
			finishCatchUp(myGen);
			return { newCount: 0, autoClosedCount: 0 };
		}

		// Cross-session poll deduplication: when multiple Pi sessions are open in the same project
		// (e.g. armed Coordinator + unarmed sibling sessions), reuse a fresh poll written by a sibling
		// instead of hitting GitHub N× per interval! Explicit `/shepherd refresh` (silent=false) always polls.
		if (!catchingUp && options.silent && store.lastSharedPollAt) {
			const intervalMs = nextPollIntervalMs() ?? POLL_PENDING_MS;
			const freshWindowMs = Math.round(intervalMs * (armed ? 0.5 : 0.85));
			if (Date.now() - store.lastSharedPollAt < freshWindowMs) {
				renderUI(ctx);
				scheduleNextPoll(myGen);
				if (armed && ctx.isIdle()) {
					setTimeout(() => {
						if (myGen === generation) tryDispatchNext(activeCtx);
					}, 0);
				}
				return { newCount: 0, autoClosedCount: 0 };
			}
		}

		let outcome: { newCount: number; autoClosedCount: number; error?: string } = {
			newCount: 0,
			autoClosedCount: 0,
		};

		const run = async () => {
			polling = true;
			renderUI(ctx);

			const controller = new AbortController();
			activePollAbort = controller;
			const onExternalAbort = () => controller.abort();
			options.signal?.addEventListener("abort", onExternalAbort, { once: true });

			try {
				const byRepo = new Map<string, number[]>();
				const knownGreenByRepo = new Map<string, Map<number, string>>();
				for (const pr of watchedList) {
					const list = byRepo.get(pr.repo) ?? [];
					list.push(pr.number);
					byRepo.set(pr.repo, list);
					if (!catchingUp && pr.checkState === "green" && !pr.lastRollupPending && pr.watermark?.headRefOid) {
						let gm = knownGreenByRepo.get(pr.repo);
						if (!gm) {
							gm = new Map();
							knownGreenByRepo.set(pr.repo, gm);
						}
						gm.set(pr.number, pr.watermark.headRefOid);
					}
				}

				const ignoreChecks = loadProjectIgnoreChecks(projectRoot);
				const [worktrees, ...repoResults] = await Promise.all([
					discoverWorktrees(exec, projectRoot),
					...Array.from(byRepo.entries()).map(([repo, nums]) =>
						fetchPrSnapshots(exec, repo, nums, controller.signal, {
							knownGreenShas: knownGreenByRepo.get(repo), ignoreChecks,
							onGreen: new Set(nums.filter(n => store.watchedPrs[prKey(repo, n)]?.onGreen)),
						})
					),
				]);

				checkResume();
				if (myGen !== generation || controller.signal.aborted) return;
				cachedWorktrees = worktrees;

				// Reload right before mutating+saving so sibling sessions' done/park/watch
				// writes during our network call are never overwritten by stale memory.
				store = reloadStoreFromDisk(store);

				if (!flowController.canCollect) return;
				const allSnapshots = [];
				for (const res of repoResults) {
					if (res.viewerLogin) store.viewerLogin = res.viewerLogin;
					if (res.rateLimit) lastRateLimit = res.rateLimit;
					allSnapshots.push(...res.snapshots);
				}

				const pollNowMs = Date.now();
				const diff = applyPollSnapshots(store, allSnapshots, {
					ownedPrs: flowController.getOwnedPrKeys(),
					botLogins: loadBotLogins(projectRoot),
					now: pollNowMs,
					viewerLogin: store.viewerLogin,
					dispatchedIds,
					ignoreChecks,
				});

				hasPendingCiBuffer = diff.hasPendingCiBuffer;
				for (const closedId of diff.autoClosedItemIds) {
					dispatchedIds.delete(closedId);
				}

				store.lastSharedPollAt = pollNowMs;
				saveStore(store);

				if (diff.unwatchedKeys.length > 0 && epicConfig) {
					void refreshEpic(ctx, false);
				}

				outcome = {
					newCount: diff.newItems.length,
					autoClosedCount: diff.autoClosedItemIds.length,
				};

				if (ctx.hasUI) {
					for (const note of diff.quietNotifications) {
						ctx.ui.notify(note, "info");
					}
					if (diff.newItems.length > 0 && !armed) {
						const first = diff.newItems[0]!;
						const msg =
							diff.newItems.length === 1
								? `PR #${first.prNumber}: ${first.summary}`
								: `${diff.newItems.length} new PR events queued (run /shepherd or /shepherd on)`;
						ctx.ui.notify(msg, "info");
					}
				}
			} catch (err) {
				if (myGen !== generation) return;
				const message = err instanceof Error ? err.message : String(err);
				outcome = { newCount: 0, autoClosedCount: 0, error: message };
				if (!options.silent && ctx.hasUI) {
					ctx.ui.notify(`Shepherd poll failed: ${message.slice(0, 160)}`, "warning");
				}
			} finally {
				options.signal?.removeEventListener("abort", onExternalAbort);
				if (activePollAbort === controller && myGen === generation) {
					activePollAbort = null;
					polling = false;
					if (!controller.signal.aborted && !outcome.error) finishCatchUp(myGen);
					renderUI(ctx);
					scheduleNextPoll(myGen);
					if (armed && ctx.isIdle()) {
						setTimeout(() => {
							if (myGen === generation) tryDispatchNext(activeCtx);
						}, 0);
					}
				}
			}
		};

		const current = run().finally(() => {
			if (inFlightPoll === current) inFlightPoll = null;
		});
		inFlightPoll = current;
		await current;
		return outcome;
	}

	async function subscribePrs(
		ctx: ExtensionContext,
		repo: string,
		prNumbers: number[],
		options: { backfill?: boolean; onGreen?: OnGreenTrigger; signal?: AbortSignal } = {}
	): Promise<{
		added: number[];
		updated: number[];
		alreadyGreen: Map<number, string | undefined>;
		missing: number[];
		backfilledCount: number;
	}> {
		const unique = Array.from(new Set(prNumbers.filter((n) => Number.isInteger(n) && n > 0)));
		const added: number[] = [];
		const updated: number[] = [];
		const alreadyGreen = new Map<number, string | undefined>();
		let backfilledCount = 0;

		if (unique.length === 0) {
			return { added, updated, alreadyGreen, missing: [], backfilledCount };
		}

		const ignoreChecks = loadProjectIgnoreChecks(projectRoot);
		const [worktrees, fetched] = await Promise.all([
			discoverWorktrees(exec, projectRoot),
			fetchPrSnapshots(exec, repo, unique, options.signal, { ignoreChecks, onGreen: options.onGreen ? new Set(unique) : undefined }),
		]);
		cachedWorktrees = worktrees;
		store = reloadStoreFromDisk(store);
		if (fetched.viewerLogin) store.viewerLogin = fetched.viewerLogin;
		if (!store.defaultRepo) store.defaultRepo = repo;

		const now = Date.now();
		const botLogins = loadBotLogins(projectRoot);
		const backfillSnapshots = [];
		const ciStats = ensureCiTimingStats(store.ciStats);
		store.ciStats = ciStats;

		for (const snap of fetched.snapshots) {
			if (snap.state !== "OPEN") continue;
			recordSnapshotObservations(ciStats, snap, now, ignoreChecks);
			const key = prKey(snap.repo, snap.number);
			const existing = store.watchedPrs[key];
			const classified = classifyChecks(snap.checks, {
				baseRefName: snap.baseRefName,
				ignoreChecks,
				rollupState: snap.rollupState,
				checksTruncated: snap.checksTruncated,
			});
			const conflicting = snap.mergeStateStatus === "DIRTY";
			const inMergeQueue = Boolean(snap.isInMergeQueue);
			const ciEta =
				classified.pendingCount > 0
					? estimateCiEta(ciStats, snap.headRefOid, snap.checks, {
							now,
							baseRefName: snap.baseRefName,
							ignoreChecks,
						})
					: undefined;
			const mqPos = inMergeQueue ? snap.mergeQueueEntry?.position : undefined;
			const mqEnqueuedAt = inMergeQueue
				? (snap.mergeQueueEntry?.enqueuedAt ?? existing?.mergeQueueEnqueuedAt ?? new Date(now).toISOString())
				: undefined;
			const mqInitialPos = mqEnqueuedAt && mqEnqueuedAt === existing?.mergeQueueEnqueuedAt
				? existing.mergeQueueInitialPosition ?? mqPos : mqPos;
			const mergeQueueEta = inMergeQueue
				? estimateMergeQueueEta(ciStats, snap.repo, snap.baseRefName, snap.mergeQueueEntry, {
						now,
						enqueuedAtFallback: mqEnqueuedAt,
						initialPosition: mqInitialPos,
						ignoreChecks,
					})
				: undefined;

			if (!existing || existing.flowOnly) {
				store.watchedPrs[key] = {
					repo: snap.repo,
					number: snap.number,
					title: snap.title,
					url: snap.url,
					headRefName: snap.headRefName,
					baseRefName: snap.baseRefName,
					isDraft: snap.isDraft,
					addedAt: now,
					lastPolledAt: now,
					lastRollupPending: classified.pendingCount > 0,
					checkState: summarizeCheckState(classified),
					inMergeQueue,
					mergeQueuePosition: mqPos,
					mergeQueueEnqueuedAt: mqEnqueuedAt,
					mergeQueueInitialPosition: mqInitialPos,
					ciEta,
					mergeQueueEta,
					reviewDecision: snap.reviewDecision ?? null,
					conflicting,
					watermark: createInitialWatermark(snap, { backfill: options.backfill, ignoreChecks }),
				};
				added.push(snap.number);
				if (options.backfill) {
					backfillSnapshots.push(snap);
				}
			} else {
				existing.title = snap.title;
				existing.url = snap.url;
				existing.headRefName = snap.headRefName;
				existing.baseRefName = snap.baseRefName;
				existing.isDraft = snap.isDraft;
				existing.lastPolledAt = now;
				existing.lastRollupPending = classified.pendingCount > 0;
				existing.checkState = summarizeCheckState(classified);
				existing.inMergeQueue = inMergeQueue;
				existing.mergeQueuePosition = mqPos;
				existing.mergeQueueEnqueuedAt = mqEnqueuedAt;
				existing.mergeQueueInitialPosition = mqInitialPos;
				existing.ciEta = ciEta;
				existing.mergeQueueEta = mergeQueueEta;
				existing.reviewDecision = snap.reviewDecision ?? null;
				existing.conflicting = conflicting;
				updated.push(snap.number);
			}

			Object.assign(store.watchedPrs[key]!, prFacts(snap, classified, { viewerLogin: store.viewerLogin, botLogins, ignoreChecks }));
			if (options.onGreen) {
				if (classified.allGreen) {
					alreadyGreen.set(snap.number, snap.retryNote);
				} else {
					const entry = store.watchedPrs[key]!;
					entry.onGreen = options.onGreen;
					entry.onGreenArmedAt = now;
				}
			}
		}

		if (backfillSnapshots.length > 0 && flowController.canCollect) {
			const diff = applyPollSnapshots(store, backfillSnapshots, {
				ownedPrs: flowController.getOwnedPrKeys(),
				botLogins: loadBotLogins(projectRoot),
				now,
				viewerLogin: store.viewerLogin,
				dispatchedIds,
				ignoreChecks,
			});
			backfilledCount = diff.newItems.length;
		}

		saveStore(store);
		renderUI(ctx);
		scheduleNextPoll(generation);

		return { added, updated, alreadyGreen, missing: fetched.missing, backfilledCount };
	}

	function unsubscribePrs(ctx: ExtensionContext, repo: string, prNumbers: number[]): number[] {
		store = reloadStoreFromDisk(store);
		const removed: number[] = [];
		const now = Date.now();
		for (const n of prNumbers) {
			const key = prKey(repo, n);
			const watched = store.watchedPrs[key];
			if (!watched || watched.flowOnly) continue;
			delete store.watchedPrs[key];
			if (flowController.getOwnedPrKeys().has(key)) recordFlowPr(store, watched, watched.lastPolledAt ?? now);
			removed.push(n);
			for (const item of store.items) {
				if (item.repo === repo && item.prNumber === n && item.status !== "done") {
					item.status = "done";
					item.updatedAt = now;
					item.resolutionNote = "Unwatched";
					dispatchedIds.delete(item.id);
				}
			}
		}
		if (removed.length > 0) {
			saveStore(store);
			renderUI(ctx);
			scheduleNextPoll(generation);
		}
		return removed;
	}

	// --- Lifecycle Events ---

	pi.on("session_start", (event, ctx) => {
		generation++;
		const myGen = generation;
		clearPollTimer();
		clearEpicRefreshTimer();
		abortInFlightRequests();
		sidebar.unmount();

		activeCtx = ctx;
		disarmIdleNapTimer();
		clearInterval(resumeTimer);
		clearInterval(dreamTimer);
		lastWall = Date.now();
		lastMono = performance.now();
		resumeTimer = setInterval(checkResume, 10_000);
		resumeTimer.unref();
		dreamTimer = setInterval(() => {
			if (myGen !== generation) return;
			try {
				maybeTickDream(activeCtx);
			} catch {
				// Never crash Pi on transient filesystem errors during background dream tick
			}
		}, DREAM_POLL_MS);
		dreamTimer.unref();
		dispatchedDreamFiles.clear();
		releaseDreamClaim();
		activeDreamAbort?.abort();
		activeDreamAbort = null;
		dreamRunning = false;
		dreamBackoffUntilMs = 0;
		dreamConsecutiveErrors = 0;
		catchingUp = false;
		inFlightPoll = null;
		compacting = false;
		preNapCompacting = false;
		preNapPeer?.stop();
		compactEpoch = { attempted: false };
		preNapPeer = new PreNapCompactPeer({
			baseDir: getStoreDir(),
			onCompactRequest: (threshold) => compactSelfBeforeNap(threshold),
			getNapContribution: () => buildNapContribution(),
			isBusy: () => isSessionBusyForNap(),
		});
		preNapPeer.start();
		polling = false;
		epicLoading = false;
		hasPendingCiBuffer = false;
		dispatchedIds.clear();

		const resolved = resolveProjectRoot(ctx.cwd);
		projectRoot = resolved.root;
		epicConfig = resolved.epicConfig;
		store = loadStore(projectRoot, epicConfig?.repo ?? resolved.defaultRepo ?? null);

		// Preserve armed state only on /reload; fresh sessions start calmly in collect mode
		armed = event.reason === "reload" ? restoreArmedModeOnReload(ctx) : false;
		sidebarViewMode = restoreSidebarViewMode(ctx);
		widgetMode = "auto";

		stopDesk?.();
		fleet?.stop();
		fleet = undefined;
		if (native || ctx.mode === "tui") {
			const owns = () => generation === myGen && ownsProjectDispatch();
			const chat = native ? undefined : deskChat(ctx.sessionManager, () => {
				if (napInFlight || compacting || preNapCompacting || catchingUp || dreamRunning || !ctx.isIdle() ||
					ctx.hasPendingMessages() || isReservedByAnotherWake(ctx)) return "Agent busy";
				if (ctx.ui.getEditorText().trim()) return "Unsent input in Pi";
			});
			stopDesk = serveDesk(deskDir, () => owns() || (!!native && generation === myGen && !armed), async () => ({
				name: epicConfig?.label ?? native?.name ?? pi.getSessionName() ?? path.basename(projectRoot),
				folder: projectRoot,
				fleet: native?.connected() ? native.activity?.fleet : fleet?.read(),
				coordinator: chat?.view(),
				native: native ? {
					session: native.session,
					release: native.activity?.release,
					state: !armed ? "paused" : native.connected() ? "connected" : "waiting",
					failed: native.activity?.failed,
					unconfirmed: native.activity?.unconfirmed,
					// Acknowledgement is not resolution. Never silently replay a possibly completed public action.
					unresolved: native.busy() ? [] : store.items.filter(i => i.status === "open" && dispatchedIds.has(i.id)).map(i => i.id),
				} : undefined,
				armedProjects: new Set(preNapPeer?.listLiveSessions().filter(s => s.armed).map(s => s.projectRoot)).size,
				cards: await Promise.all(decisionRows(store, flowController.getActiveFlowViews()).map(async row =>
					deskCard(row, decisionHint(row), row.flow ? await flowController.deskMenu(row.flow.flowId) : undefined))),
			}), async request => {
				if (!owns() || napInFlight || preNapCompacting) throw new Error("Runner not available");
				lastShepherdActivityMs = Date.now();
				if (request.action === "send") {
					if (!chat) throw new Error("Use the native conversation");
					const message = chat.take(request);
					disarmIdleNapTimer();
					getReservation(ctx).sentAt = Date.now();
					syncSessionPresence();
					pi.sendMessage(message, { triggerTurn: true, deliverAs: "followUp" });
					return;
				}
				syncSessionPresence();
				await flowController.submitDeskAction(request, () => owns() && !napInFlight && !preNapCompacting);
			}, chat ? () => ({ folder: projectRoot, text: chat.handoff() }) : undefined);
			if (!native) {
				if (stopDesk && pi.events) fleet = deskFleet(pi.events);
				sidebar.mount(ctx);
			}
		}
		const ready = flowController.onSessionStart(ctx).then(async () => {
			if (native?.paused()) await flowController.restoreReservations(ctx);
			else if (native) {
				await flowController.setRunnerArmed(ctx, true);
				armed = true;
				renderUI(ctx);
			}
			syncSessionPresence();
			maybeTickDream(activeCtx);
			void scheduleIdleNapCheck(myGen);
		});
		renderUI(ctx);
		syncSessionPresence();

		if (epicConfig && (ctx.hasUI || native)) {
			const cachedEpic = store.epic && store.epic.epicNumber === epicConfig.epic ? store.epic : null;
			const stale = !cachedEpic || Date.now() - cachedEpic.fetchedAt > EPIC_CACHE_TTL_MS;
			if (stale) {
				void refreshEpic(ctx, false);
			} else {
				scheduleEpicAutoRefresh(myGen);
			}
		}

		// Catch up immediately on startup/new/resume/reload so backlog reflects everything since last session
		if (Object.keys(passiveWatches(store)).length > 0) {
			void pollNow(ctx, { silent: true });
		} else {
			void discoverWorktrees(exec, projectRoot).then((wts) => {
				if (myGen === generation) cachedWorktrees = wts;
			});
		}
		lastShepherdActivityMs = Date.now();
		// Do not publish the native tool socket while the runner is still acquiring the flow store.
		if (native) return ready;
	});

	// Foreground subagents report progress as tool updates, not background job events.
	const refreshFleet = ({ toolName }: { toolName: string }) => { if (toolName === "subagent") fleet?.invalidate(); };
	pi.on("tool_execution_start", refreshFleet);
	pi.on("tool_execution_update", refreshFleet);
	pi.on("tool_execution_end", refreshFleet);

	pi.on("agent_start", (_event, ctx) => {
		compactEpoch = { attempted: false };
		lastShepherdActivityMs = Date.now();
		disarmIdleNapTimer();
		const res = getReservation(ctx);
		res.sentAt = undefined;
		flowController.onAgentStart();
		syncSessionPresence();
	});

	pi.on("session_before_compact", () => {
		compacting = true;
		if (!preNapCompacting) disarmIdleNapTimer();
	});

	pi.on("session_compact", (_event, ctx) => {
		compacting = false;
		if (preNapCompacting) return;
		lastShepherdActivityMs = Date.now();
		const myGen = generation;
		if (armed && ctx.isIdle()) {
			setTimeout(() => {
				if (myGen === generation) tryDispatchNext(activeCtx);
			}, 0);
		}
		void scheduleIdleNapCheck(myGen);
	});

	pi.on("session_compact_failed", (_event, ctx) => {
		compacting = false;
		if (preNapCompacting) return;
		lastShepherdActivityMs = Date.now();
		const myGen = generation;
		if (armed && ctx.isIdle()) {
			setTimeout(() => {
				if (myGen === generation) tryDispatchNext(activeCtx);
			}, 0);
		}
		void scheduleIdleNapCheck(myGen);
	});

	pi.on("agent_settled", (event, ctx) => {
		activeCtx = ctx;
		lastShepherdActivityMs = Date.now();
		releaseDreamClaim();
		flowController.onAgentEnd(ctx);

		if (event.aborted) {
			if (armed) {
				armed = false;
				persistArmedMode();
				renderUI(ctx);
				if (ctx.hasUI) {
					ctx.ui.notify("Shepherd auto-wake paused (aborted). Run /shepherd on to resume.", "info");
				}
			}
			void scheduleIdleNapCheck(generation);
			return;
		}

		const myGen = generation;
		if (armed) {
			setTimeout(() => {
				if (myGen === generation && !tryDispatchNext(activeCtx)) {
					maybeTickDream(activeCtx);
				}
			}, 0);
		}
		void scheduleIdleNapCheck(myGen);
	});

	pi.on("session_shutdown", async (event) => {
		generation++;
		stopDesk?.();
		fleet?.stop();
		fleet = undefined;
		clearInterval(resumeTimer);
		clearInterval(dreamTimer);
		clearPollTimer();
		clearEpicRefreshTimer();
		disarmIdleNapTimer();
		abortInFlightRequests();
		activeDreamAbort?.abort();
		activeDreamAbort = null;
		dreamRunning = false;
		dreamBackoffUntilMs = 0;
		dreamConsecutiveErrors = 0;
		releaseDreamClaim();
		dispatchedDreamFiles.clear();
		sidebar.unmount();
		await flowController.onSessionShutdown();
		if (event.reason !== "reload" && activeCtx) {
			try {
				const res = getReservation(activeCtx);
				res.sentAt = undefined;
			} catch {
				// ctx may already be stale
			}
		}
		dispatchedIds.clear();
		polling = false;
		epicLoading = false;
		compacting = false;
		preNapCompacting = false;
		preNapPeer?.stop();
		preNapPeer = null;
		activeCtx = null;
	});

	// --- Custom Message Renderer for Wake Notices ---

	pi.registerMessageRenderer(WAKE_MESSAGE_TYPE, (message, options, theme) => {
		const details = message.details as
			| { itemId?: number; repo?: string; prNumber?: number; kind?: string; actorKind?: string; summary?: string }
			| undefined;
		const header = details?.itemId
			? `${theme.fg("accent", theme.bold(`👁 shepherd #${details.itemId}`))} ${theme.fg("muted", `PR #${details.prNumber}`)} ${theme.fg("dim", `(${details.kind?.replaceAll("_", " ") ?? "event"})`)} — ${details.summary ?? ""}`
			: `${theme.fg("accent", theme.bold("👁 shepherd"))} event`;

		if (options.expanded) {
			const box = new Box(1, 0, (t) => theme.bg("customMessageBg", t));
			box.addChild(new Text(header, 0, 0));
			box.addChild(new Text(theme.fg("dim", String(message.content)), 0, 0));
			return box;
		}

		const hint = options.keyHint("app.tools.expand", "to expand");
		const suffix = hint ? ` ${theme.fg("dim", `(${hint})`)}` : "";
		return new Text(`${header}${suffix}`, options.outputPad, 0);
	});

	pi.registerMessageRenderer(STATUS_MESSAGE_TYPE, (message, _options, theme) => {
		const box = new Box(1, 0, (t) => theme.bg("customMessageBg", t));
		box.addChild(new Text(theme.fg("accent", theme.bold("👁 shepherd status")), 0, 0));
		box.addChild(new Text(String(message.content), 0, 0));
		return box;
	});

	pi.registerMessageRenderer(DREAM_MESSAGE_TYPE, (message, { expanded }, theme) => {
		const details = message.details as { filename?: string; auto?: boolean; itemCount?: number } | undefined;
		const label = details?.auto ? "Dream auto-review" : "Dream review";
		const countStr = details?.itemCount ? ` (${details.itemCount} items)` : "";
		const header = theme.fg("accent", theme.bold(`✦ ${label}: ${details?.filename ?? "proposal"}${countStr}`));
		if (!expanded) return new Text(header, 0, 0);
		return new Text(`${header}\n${theme.fg("muted", String(message.content))}`, 0, 0);
	});

	pi.on("context", (event) => {
		if (!event.messages.some((m) => m.role === "custom" && m.customType === STATUS_MESSAGE_TYPE)) return;
		return {
			messages: event.messages.filter((m) => !(m.role === "custom" && m.customType === STATUS_MESSAGE_TYPE)),
		};
	});

	native?.connect?.(flowController);

	// --- Tool: `shepherd` ---

	pi.registerTool({
		name: "shepherd",
		label: "Shepherd",
		description:
			"Unified GitHub PR shepherd: monitor reviews, CI, merge-queue ETAs, and idle auto-wake backlog (status, watch, done, park) AND run durable single-PR delivery workflows in-process (start, inspect, reply, control). Arm with watch(armed:true) or launch a flow with start, then return control — never write bash sleep/poll loops.",
		promptSnippet: "Monitor GitHub epic PRs/reviews/CI/merge-queue events and run durable single-PR delivery flows",
		promptGuidelines: [
			"Use shepherd({ action: 'watch', prs: [...], armed: true }) (or epic: true) whenever asked to monitor PRs, wait for CI/reviews/merge queue, or run a follow-up once green (onGreen: true or a short follow-up note) — then return control; the extension polls in the background while Pi is idle and wakes this session automatically. Never write bash sleep/for polling loops.",
			"Use shepherd({ action: 'start', worktree, branch, title, task, ... }) to hand off repeatable single-PR delivery (implement -> simplify/review -> Draft PR -> CI/Copilot loop -> Ready gate -> human review loop -> merge), and inspect/reply/control with flowId.",
			"When all PRs/flows are parked waiting on external CI or human reviews and a remote build VM sentinel is configured, you can call shepherd({ action: 'nap', duration: '3h', reason: '...' }) to hibernate the VM until a GitHub PR event occurs or the duration elapses.",
			"When woken by a shepherd event: auto-handle bot reviews/comments (or mark done if purely informational), clear CI failures, merge-queue ejections, simple human nits, and the PR author's own review comments, then call shepherd({ action: 'done', id, note }); park substantial human design/scope discussions via shepherd({ action: 'park', id, summary, draftReply }) without posting a reply to GitHub.",
		],
		executionMode: "sequential",
		parameters: shepherdToolSchema,

		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			activeCtx = ctx;

			if (
				params.action === "start" ||
				params.action === "inspect" ||
				params.action === "reply" ||
				params.action === "control"
			) {
				const delivery = params.action === "start" ? native?.delivery?.() : undefined;
				if (native && params.action === "start" && !delivery) throw new Error("Expected a dedicated PR session");
				const res = await flowController.executeFlowAction({ ...params, action: params.action }, ctx, delivery);
				if (params.action === "start") {
					armed = true;
					persistArmedMode();
					scheduleNextPoll(generation);
				}
				renderUI(ctx);
				return res;
			}

			if (params.action === "status") {
				if (params.flowId) {
					return flowController.executeFlowAction({ action: "status", flowId: params.flowId }, ctx);
				}
				if (params.poll) {
					await pollNow(ctx, { silent: true, signal });
				} else {
					store = reloadStoreFromDisk(store);
					cachedWorktrees = await discoverWorktrees(exec, projectRoot);
				}
				if (typeof params.id === "number") {
					const item = store.items.find((i) => i.id === params.id);
					if (!item) {
						throw new Error(`Backlog item #${params.id} not found.`);
					}
					const wtRes = resolveWorktreeForBranch(
						item.headRefName,
						cachedWorktrees,
						store.watchedPrs,
						store.projectRoot
					);
					return {
						content: [{ type: "text", text: truncateToolText(formatItemDetail(item, wtRes)) }],
						details: { action: "status", id: item.id, prNumber: item.prNumber, status: item.status },
					};
				}
				const backlogReport = formatStatusReport(store, cachedWorktrees, armed, dispatchedIds, {
					includeDone: params.includeDone,
				});
				const [flowSection, sentinelSection] = await Promise.all([
					flowController.getFlowsStatusSection(ctx),
					formatSentinelStatusSection(),
				]);
				const sections = [decisionReport(), sentinelSection, backlogReport, flowSection].filter(Boolean);
				const text = truncateToolText(sections.join("\n\n---\n\n"));
				return {
					content: [{ type: "text", text }],
					details: {
						action: "status",
						armed,
						watched: Object.keys(passiveWatches(store)).length,
						open: store.items.filter((i) => i.status === "open").length,
						needsYou: store.items.filter((i) => i.status === "needs_you").length,
						activeFlows: flowController.getActiveFlowViews().length,
					},
				};
			}

			if (params.action === "watch") {
				const repo = params.repo?.trim() || (await ensureDefaultRepo());
				const messages: string[] = [];

				if (params.remove) {
					if (!repo) throw new Error("Cannot determine GitHub repository; pass `repo: 'owner/name'`.");
					const toRemove = params.prs ?? [];
					if (toRemove.length === 0) throw new Error("Pass `prs: [...]` with `remove: true`.");
					const removed = unsubscribePrs(ctx, repo, toRemove);
					messages.push(
						removed.length > 0
							? `Unwatched ${removed.map((n) => `#${n}`).join(", ")}.`
							: "None of those PRs were currently watched."
					);
				} else {
					let targetPrs: number[] = Array.isArray(params.prs) ? [...params.prs] : [];
					let resolvedRepo = repo;

					if (params.epic) {
						if (epicConfig) {
							resolvedRepo = epicConfig.repo;
							const topology = (await refreshEpic(ctx, false, signal)) ?? store.epic;
							if (topology) {
								targetPrs.push(...selectEpicWatchPrNumbers(topology, epicConfig, store.viewerLogin));
							}
						} else {
							if (!resolvedRepo) {
								throw new Error("No .shepherd.json or GitHub remote found; pass `repo: 'owner/name'`.");
							}
							const mine = await fetchMyOpenPrNumbers(exec, resolvedRepo, signal);
							targetPrs.push(...mine);
						}
					}

					targetPrs = Array.from(new Set(targetPrs));

					if (targetPrs.length > 0) {
						if (!resolvedRepo) {
							throw new Error("Cannot determine GitHub repository; pass `repo: 'owner/name'`.");
						}
						const onGreen: OnGreenTrigger | undefined =
							params.onGreen === true
								? true
								: typeof params.onGreen === "string" && params.onGreen.trim()
									? params.onGreen.trim()
									: undefined;
						const sub = await subscribePrs(ctx, resolvedRepo, targetPrs, {
							backfill: params.backfill,
							onGreen,
							signal,
						});
						if (sub.added.length > 0) {
							messages.push(`Watching ${sub.added.length} new PR(s): ${sub.added.map((n) => `#${n}`).join(", ")}.`);
						}
						if (sub.updated.length > 0) {
							messages.push(`Already watching: ${sub.updated.map((n) => `#${n}`).join(", ")}.`);
						}
						if (onGreen) {
							const armedFor = [...sub.added, ...sub.updated].filter((n) => !sub.alreadyGreen.has(n));
							if (armedFor.length > 0) {
								const label = typeof onGreen === "string" ? ` (${onGreen})` : "";
								messages.push(`Armed one-shot onGreen${label} for ${armedFor.map((n) => `#${n}`).join(", ")}.`);
							}
							if (sub.alreadyGreen.size > 0) {
								messages.push(
									`Already green right now (no need to wait): ${[...sub.alreadyGreen].map(([n, note]) => note ? `#${n} (${note})` : `#${n}`).join(", ")}.`
								);
							}
						}
						if (sub.backfilledCount > 0) {
							messages.push(`Backfilled ${sub.backfilledCount} event(s) from unresolved threads.`);
						}
						if (sub.missing.length > 0) {
							messages.push(`Not found: ${sub.missing.map((n) => `#${n}`).join(", ")}.`);
						}
					} else if (params.epic) {
						messages.push("No open PRs found for this epic.");
					}
				}

				if (typeof params.armed === "boolean") {
					try {
						await flowController.setRunnerArmed(ctx, params.armed);
						armed = params.armed;
						persistArmedMode();
						void scheduleIdleNapCheck(generation);
					} catch (err) {
						messages.push(
							`Flow runner warning: ${err instanceof Error ? err.message : String(err)}`
						);
					}
					const flowCount = flowController.getActiveFlowViews().length;
					const flowNote = flowCount > 0 ? ` (${flowCount} active agent flow(s))` : "";
					messages.push(
						armed
							? `Auto-wake is now on${flowNote} (will process open backlog items and active PR flows in-process).`
							: "Auto-wake is now off (events will collect quietly in the backlog; agent flows checkpointed in SQLite)."
					);
				}

				if (messages.length === 0) {
					messages.push("No changes requested. Pass `prs`, `epic: true`, or `armed: true|false`.");
				}

				renderUI(ctx);
				scheduleNextPoll(generation);

				return {
					content: [{ type: "text", text: messages.join("\n") }],
					details: {
						action: "watch",
						armed,
						watched: Object.keys(passiveWatches(store)).length,
						open: store.items.filter((i) => i.status === "open").length,
						needsYou: store.items.filter((i) => i.status === "needs_you").length,
					},
				};
			}

			if (params.action === "done") {
				if (typeof params.id !== "number") {
					throw new Error("`id` is required for action='done'.");
				}
				store = reloadStoreFromDisk(store);
				const item = store.items.find((i) => i.id === params.id);
				if (!item) {
					throw new Error(`Backlog item #${params.id} not found.`);
				}

				item.status = "done";
				item.updatedAt = Date.now();
				item.resolutionNote = params.note?.trim() || "Handled";
				dispatchedIds.delete(item.id);

				// Persist done status immediately before async network watermark sync
				saveStore(store);

				// Sync watermark for this PR so any replies Pi just posted via `gh` never self-echo
				const watchedBefore = store.watchedPrs[prKey(item.repo, item.prNumber)];
				let synced = false;
				if (watchedBefore && !watchedBefore.flowOnly) {
					try {
						const fetched = await fetchPrSnapshots(exec, item.repo, [item.prNumber], signal);
						store = reloadStoreFromDisk(store);
						if (fetched.viewerLogin) store.viewerLogin = fetched.viewerLogin;
						const snap = fetched.snapshots[0];
						const watchedFresh = store.watchedPrs[prKey(item.repo, item.prNumber)];
						const itemFresh = store.items.find((i) => i.id === params.id) ?? item;
						if (snap && watchedFresh && !watchedFresh.flowOnly) {
							syncWatermarkOnDone(watchedFresh, itemFresh, snap, store.viewerLogin);
							synced = true;
							saveStore(store);
						}
					} catch {
						// Best-effort watermark sync; never fail marking done on transient network error
					}
				}

				renderUI(ctx);

				const openLeft = store.items.filter((i) => i.status === "open").length;
				const needsYouLeft = store.items.filter((i) => i.status === "needs_you").length;
				return {
					content: [
						{
							type: "text",
							text: `Marked #${item.id} (PR #${item.prNumber}) done${synced ? " (watermark synced)" : ""}. Remaining: ${openLeft} open, ${needsYouLeft} needs you.`,
						},
					],
					details: {
						action: "done",
						id: item.id,
						prNumber: item.prNumber,
						openLeft,
						needsYouLeft,
					},
				};
			}

			if (params.action === "park") {
				if (typeof params.id !== "number") {
					throw new Error("`id` is required for action='park'.");
				}
				store = reloadStoreFromDisk(store);
				const item = store.items.find((i) => i.id === params.id);
				if (!item) {
					throw new Error(`Backlog item #${params.id} not found.`);
				}

				item.status = "needs_you";
				item.updatedAt = Date.now();
				item.parkedSummary = params.summary?.trim() || item.summary;
				if (params.draftReply?.trim()) {
					item.draftReply = params.draftReply.trim();
				}
				dispatchedIds.delete(item.id);

				saveStore(store);
				renderUI(ctx);

				const openLeft = store.items.filter((i) => i.status === "open").length;
				const needsYouLeft = store.items.filter((i) => i.status === "needs_you").length;
				return {
					content: [
						{
							type: "text",
							text: `Parked #${item.id} (PR #${item.prNumber}) in 'needs_you' for user ack. Remaining: ${openLeft} open, ${needsYouLeft} needs you.`,
						},
					],
					details: {
						action: "park",
						id: item.id,
						prNumber: item.prNumber,
						openLeft,
						needsYouLeft,
					},
				};
			}

			if (params.action === "nap") {
				const res = await executeNap({
					duration: params.duration,
					wakeOn: params.wakeOn,
					reason: params.reason,
					force: params.force,
				});
				return {
					content: [{ type: "text", text: res.text }],
					details: { action: "nap", wakeAtMs: res.wakeAtMs },
				};
			}

			throw new Error(`Unsupported action: ${String(params.action)}`);
		},

		renderCall(args, theme, context) {
			const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
			const parts = [theme.fg("toolTitle", theme.bold("shepherd")), theme.fg("muted", args.action)];
			if (args.flowId) parts.push(theme.fg("accent", args.flowId));
			if (args.decision || args.command) parts.push(theme.fg("muted", args.decision ?? args.command!));
			if (typeof args.id === "number") parts.push(theme.fg("accent", `#${args.id}`));
			if (Array.isArray(args.prs) && args.prs.length > 0) {
				parts.push(theme.fg("dim", args.prs.map((n: number) => `#${n}`).join(",")));
			}
			if (args.epic) parts.push(theme.fg("dim", "epic"));
			if (typeof args.armed === "boolean") parts.push(theme.fg("dim", args.armed ? "auto=on" : "auto=off"));
			text.setText(parts.join(" "));
			return text;
		},

		renderResult(result, { expanded, isPartial }, theme, context) {
			if (isPartial) {
				return new Text(theme.fg("muted", "Shepherd working…"), 0, 0);
			}
			const raw = result.content[0]?.type === "text" ? result.content[0].text : "";
			const firstLine = raw.split(/\r?\n/)[0] ?? "OK";
			if (expanded) {
				return new Text(raw, 0, 0);
			}
			const hasMore = raw.includes("\n");
			const hint = hasMore ? ` (${context.keyHint("app.tools.expand", "to expand")})` : "";
			const icon = context.isError ? theme.fg("error", "✗") : theme.fg("success", "✓");
			return new Text(`${icon} ${firstLine}${theme.fg("dim", hint)}`, 0, 0);
		},
	});

	// --- Shortcut & Command: Sidebar (`Alt+W` / `/sidebar`) ---

	pi.registerShortcut("alt+w", {
		description: "Toggle the right-hand Shepherd sidebar",
		handler: async (ctx) => {
			if (ctx.mode !== "tui") return;
			activeCtx = ctx;
			if (!sidebar.hasContent()) {
				ctx.ui.notify(
					"Sidebar has nothing to show here (no .shepherd.json or watched PRs).",
					"info"
				);
				return;
			}
			sidebar.toggle(ctx);
		},
	});

	pi.registerCommand("sidebar", {
		description: "Show, hide, toggle, or refresh the right-hand Shepherd sidebar",
		getArgumentCompletions: (prefix: string): AutocompleteItem[] | null => {
			const trimmed = prefix.trimStart();
			if (!trimmed.includes(" ")) {
				const matches = SIDEBAR_SUBCOMMANDS.filter((s) => s.startsWith(trimmed));
				return matches.length > 0 ? matches.map((s) => ({ value: s, label: s })) : null;
			}
			return null;
		},
		handler: async (args, ctx) => {
			activeCtx = ctx;
			const sub = args.trim().split(/\s+/)[0]?.toLowerCase() || "toggle";

			if (ctx.mode !== "tui") {
				ctx.ui.notify("Sidebar is only available in interactive TUI mode.", "info");
				return;
			}

			if (sub === "stacks" || sub === "epic") {
				sidebarViewMode = sub;
				persistSidebarViewMode();
				sidebar.resetScroll();
				sidebar.setVisible(true, ctx);
				renderUI(ctx);
				return;
			}

			if (sub === "refresh") {
				sidebar.setVisible(true, ctx);
				void pollNow(ctx, { silent: true });
				if (epicConfig) void refreshEpic(ctx, true);
				ctx.ui.notify("Refreshing Shepherd epic tree and watched PRs…", "info");
				return;
			}

			if (sub === "show") {
				sidebar.setVisible(true, ctx);
				if (!sidebar.hasContent()) {
					ctx.ui.notify("No .shepherd.json or watched PRs yet. Try /shepherd epic.", "info");
				}
				return;
			}

			if (sub === "hide") {
				sidebar.setVisible(false, ctx);
				return;
			}

			if (sub === "toggle") {
				if (!sidebar.hasContent()) {
					ctx.ui.notify("No .shepherd.json or watched PRs yet. Try /shepherd epic.", "info");
					return;
				}
				sidebar.toggle(ctx);
				return;
			}

			ctx.ui.notify(`Unknown /sidebar subcommand '${sub}'. Try: ${SIDEBAR_SUBCOMMANDS.join(", ")}`, "warning");
		},
	});

	// --- Command: `/shepherd` ---

	pi.registerCommand("shepherd", {
		description: "Shepherd GitHub epics, PRs, dream memory & active agent flows (/shepherd [on|off|status|watch|dream|nap|epic|refresh|show|hide|#pr])",
		getArgumentCompletions: (prefix: string): AutocompleteItem[] | null => {
			const trimmed = prefix.trimStart();
			const parts = trimmed.split(/\s+/);
			if (parts.length <= 1) {
				const matches = WATCH_SUBCOMMANDS.filter((s) => s.startsWith(parts[0] ?? ""));
				return matches.length > 0 ? matches.map((s) => ({ value: s, label: s })) : null;
			}
			const sub = parts[0]?.toLowerCase() ?? "";
			if (sub === "watch" || sub === "inspect") {
				const ids = flowController.getFlowIds().filter((id) => id.startsWith(parts[1] ?? ""));
				return ids.length > 0 ? ids.map((id) => ({ value: `${sub} ${id}`, label: id })) : null;
			}
			if (sub === "dream") {
				const matches = DREAM_SUBCOMMANDS.filter((s) => s.startsWith(parts[1] ?? ""));
				return matches.length > 0 ? matches.map((s) => ({ value: `dream ${s}`, label: s })) : null;
			}
			return null;
		},
		handler: async (args, ctx) => {
			activeCtx = ctx;
			const tokens = args.trim().split(/\s+/).filter(Boolean);
			const sub = tokens[0]?.toLowerCase() ?? "";

			if (sub === "on") {
				try {
					await flowController.setRunnerArmed(ctx, true);
					armed = true;
					persistArmedMode();
					void scheduleIdleNapCheck(generation);
				} catch (err) {
					if (ctx.hasUI) {
						ctx.ui.notify(
							`Shepherd flow runner warning: ${err instanceof Error ? err.message : String(err)}`,
							"warning"
						);
					}
					return;
				}
				renderUI(ctx);
				scheduleNextPoll(generation);
				if (ctx.hasUI) {
					const openCount = store.items.filter((i) => i.status === "open").length;
					const flowCount = flowController.getActiveFlowViews().length;
					const flowNote = flowCount > 0 ? `, ${flowCount} active agent flow(s)` : "";
					ctx.ui.notify(
						openCount > 0
							? `Shepherd on (${openCount} open item(s)${flowNote} — draining now).`
							: `Shepherd on${flowNote ? ` (${flowCount} active agent flow(s))` : " (will wake when new events arrive)"}.`,
						"info"
					);
				}
				if (ctx.isIdle()) {
					setTimeout(() => {
						if (!tryDispatchNext(activeCtx)) maybeTickDream(activeCtx);
					}, 0);
				}
				return;
			}

			if (sub === "off" || (sub === "pause" && tokens.length === 1)) {
				armed = false;
				persistArmedMode();
				await flowController.setRunnerArmed(ctx, false);
				renderUI(ctx);
				if (ctx.hasUI) {
					ctx.ui.notify("Shepherd off (backlog collect-only; agent flows checkpointed in SQLite).", "info");
				}
				return;
			}

			try {
				if (await flowController.handleSubcommand(sub, tokens, ctx)) {
					renderUI(ctx);
					return;
				}
			} catch (err) {
				ctx.ui.notify(`Shepherd flow error: ${err instanceof Error ? err.message : String(err)}`, "error");
				return;
			}

			if (sub === "status") {
				const includeDone = tokens.includes("--done");
				if (tokens.includes("--poll")) {
					await pollNow(ctx, { silent: true });
				} else {
					store = reloadStoreFromDisk(store);
					cachedWorktrees = await discoverWorktrees(exec, projectRoot);
				}
				const backlogText = formatStatusReport(store, cachedWorktrees, armed, dispatchedIds, { includeDone });
				const [flowSection, sentinelSection] = await Promise.all([
					flowController.getFlowsStatusSection(ctx),
					formatSentinelStatusSection(),
				]);
				const dreamLine = formatDreamStatusLine();
				const text = [decisionReport(), sentinelSection, dreamLine, backlogText, flowSection].filter(Boolean).join("\n\n---\n\n");
				pi.sendMessage(
					{
						customType: STATUS_MESSAGE_TYPE,
						content: text,
						display: true,
					},
					{ triggerTurn: false }
				);
				return;
			}

			if (sub === "dream") {
				const action = (tokens[1] ?? "status").toLowerCase();
				const cfg = loadProjectDreamConfig(projectRoot);
				if (action === "run") {
					const effectiveCfg = cfg ?? parseDreamConfig(true)!;
					launchDreamHarvest(ctx, effectiveCfg, { force: tokens.includes("--force"), manual: true });
					return;
				}
				if (action === "review") {
					const pending = listPendingDreamProposals(projectRoot).reverse();
					const target = tokens[2]
						? pending.find((p) => p.filename === tokens[2] || p.filename === `${tokens[2]}.md`)
						: pending[0];
					if (!target) {
						if (ctx.hasUI) ctx.ui.notify("No pending dream proposals to review.", "info");
						return;
					}
					dispatchDreamProposal(ctx, target, cfg ?? parseDreamConfig(true)!, false);
					return;
				}
				if (action === "archive") {
					const pending = listPendingDreamProposals(projectRoot);
					const arg = tokens[2];
					if (pending.length === 0) {
						if (ctx.hasUI) ctx.ui.notify("No pending dream proposals to archive.", "info");
						return;
					}
					const toArchive =
						!arg || arg === "all"
							? pending
							: pending.filter((p) => p.filename === arg || p.filename === `${arg}.md`);
					let archivedCount = 0;
					let skippedLocked = 0;
					for (const p of toArchive) {
						const lock = tryAcquireDreamProposalLock(p, ctx.sessionManager.getSessionId());
						if (!lock) {
							skippedLocked++;
							continue;
						}
						try {
							archiveDreamProposal(projectRoot, p.filename);
							archivedCount++;
						} finally {
							releaseDreamProposalLock(lock);
						}
					}
					if (ctx.hasUI) {
						const skipNote = skippedLocked > 0 ? ` (${skippedLocked} skipped — currently locked)` : "";
						ctx.ui.notify(`Archived ${archivedCount} dream proposal(s)${skipNote}.`, "info");
					}
					return;
				}
				const statusLine = formatDreamStatusLine() ?? "**Dream:** off (add `\"dream\": { ... }` to `.shepherd.json` to enable, or run `/shepherd dream run`)";
				const pending = listPendingDreamProposals(projectRoot);
				const list = pending.length > 0
					? "\n" + pending.map((p) => `- ${p.filename} (${p.itemCount} item(s)${p.targets.length ? ` · ${p.targets.join(", ")}` : ""})`).join("\n")
					: "";
				pi.sendMessage(
					{ customType: STATUS_MESSAGE_TYPE, content: `${statusLine}${list}`, display: true },
					{ triggerTurn: false },
				);
				return;
			}

			if (sub === "nap") {
				const force = tokens.includes("--force");
				const duration = tokens.slice(1).find((t) => !t.startsWith("--"));
				try {
					const res = await executeNap({
						duration,
						reason: "manual /shepherd nap",
						force,
					});
					if (ctx.hasUI) ctx.ui.notify(res.text, "info");
				} catch (err) {
					if (ctx.hasUI) {
						ctx.ui.notify(err instanceof Error ? err.message : String(err), "warning");
					}
				}
				return;
			}

			if (sub === "show") {
				if (ctx.mode === "tui") {
					sidebar.setVisible(true, ctx);
					return;
				}
				widgetMode = "pinned";
				renderUI(ctx);
				return;
			}

			if (sub === "hide") {
				if (ctx.mode === "tui") {
					sidebar.setVisible(false, ctx);
					return;
				}
				widgetMode = "hidden";
				renderUI(ctx);
				return;
			}

			if (sub === "refresh") {
				const [res] = await Promise.all([
					pollNow(ctx, { silent: false }),
					epicConfig ? refreshEpic(ctx, false) : Promise.resolve(),
				]);
				if (!res.error && ctx.hasUI) {
					const open = store.items.filter((i) => i.status === "open").length;
					const ack = store.items.filter((i) => i.status === "needs_you").length;
					ctx.ui.notify(
						`Shepherd refreshed: ${res.newCount} new, ${open} open, ${ack} needs you.`,
						"info"
					);
				}
				return;
			}

			if (sub === "epic") {
				const backfill = tokens.includes("--backfill");
				try {
					let repo: string | null = null;
					let prs: number[] = [];
					if (epicConfig) {
						repo = epicConfig.repo;
						const topology = (await refreshEpic(ctx, false)) ?? store.epic;
						prs = topology ? selectEpicWatchPrNumbers(topology, epicConfig, store.viewerLogin) : [];
					} else {
						repo = await ensureDefaultRepo();
						if (!repo) {
							ctx.ui.notify("No .shepherd.json or GitHub remote found.", "warning");
							return;
						}
						prs = await fetchMyOpenPrNumbers(exec, repo);
					}
					if (prs.length === 0) {
						ctx.ui.notify("No open PRs found to watch.", "info");
						return;
					}
					const res = await subscribePrs(ctx, repo, prs, { backfill });
					ctx.ui.notify(
						`Watching ${Object.keys(passiveWatches(store)).length} PR(s) (${res.added.length} newly added${res.backfilledCount ? `, ${res.backfilledCount} backfilled` : ""}).`,
						"info"
					);
				} catch (err) {
					ctx.ui.notify(
						`Failed to load epic PRs: ${err instanceof Error ? err.message : String(err)}`,
						"warning"
					);
				}
				return;
			}

			const prNums = parsePrNumbersFromArgs(tokens);
			if (prNums.length > 0) {
				const repo = await ensureDefaultRepo();
				if (!repo) {
					ctx.ui.notify("Could not detect GitHub repository for this directory.", "warning");
					return;
				}
				const backfill = tokens.includes("--backfill");
				try {
					const res = await subscribePrs(ctx, repo, prNums, { backfill });
					const parts: string[] = [];
					if (res.added.length > 0) parts.push(`added ${res.added.map((n) => `#${n}`).join(", ")}`);
					if (res.updated.length > 0) parts.push(`already watching ${res.updated.map((n) => `#${n}`).join(", ")}`);
					if (res.backfilledCount > 0) parts.push(`backfilled ${res.backfilledCount} event(s)`);
					if (res.missing.length > 0) parts.push(`not found: ${res.missing.map((n) => `#${n}`).join(", ")}`);
					ctx.ui.notify(`Shepherd: ${parts.join(" · ") || "no open PRs matched"}.`, "info");
				} catch (err) {
					ctx.ui.notify(
						`Failed to watch PR(s): ${err instanceof Error ? err.message : String(err)}`,
						"warning"
					);
				}
				return;
			}

			if (sub) {
				ctx.ui.notify(`Unknown /shepherd argument '${sub}'. Try: ${WATCH_SUBCOMMANDS.join(", ")}, or #pr`, "warning");
				return;
			}

			if (!ctx.hasUI) return;

			const selection: InboxSelection = { expanded: false };
			while (true) {
				store = reloadStoreFromDisk(store);
				const local = !flowController.managedElsewhere;
				const rows = decisionRows(store, local ? flowController.getActiveFlowViews() : []);
				const mode = local ? armed ? "auto-wake on" : "collect only" : "Flows managed in another session";
				const nap = ` · Nap: ${loadSentinelHostConfig()?.autoNapIdleMin ? napStatus() : "off"}`;
				const id = await pickDecision(ctx, `Shepherd · ${mode}${nap}`, rows, selection);
				if (!id) return;
				selection.id = id;
				if (id === "manage") break;
				if (id === "quiet") {
					selection.expanded = !selection.expanded;
					continue;
				}
				const row = rows.find(r => r.id === id);
				if (row?.flow) {
					const last = await flowController.openWatchOverlay(ctx, row.flow.flowId);
					if (last) {
						selection.id = `flow:${last}`;
						if (rows.some(r => r.id === selection.id && r.tier === 3)) selection.expanded = true;
					}
				} else if (row?.item) {
					const item = row.item;
					const draft = item.draftReply ? `\n\nProposed reply (not posted):\n${item.draftReply}` : "";
					ctx.ui.setEditorText(item.status === "needs_you"
						? `Let's review parked Shepherd item #${item.id} on ${item.repo}#${item.prNumber}: ${row.title}${draft}`
						: `Handle Shepherd item #${item.id} on ${item.repo}#${item.prNumber} (${item.summary}). Use shepherd(status) if you need full details, then mark it done or park it.`);
					return;
				} else if (row?.pr) {
					const pr = row.pr;
					if (ctx.mode !== "tui") {
						await ctx.ui.select([`${pr.repo}#${pr.number} · ${pr.title}`, ...prDetails(pr)].join("\n"), ["Back"]);
					} else {
						const key = prKey(pr.repo, pr.number);
						await ctx.ui.custom((tui, theme, _kb, done) => new FlowWatchOverlay(tui, theme, id, [id],
							async () => {
								const current = store.watchedPrs[key];
								return { pr: current && watchedSummary(current), progress: [], transcript: [] };
							}, done),
							{ overlay: true, overlayOptions: { width: "88%", maxHeight: "82%" } });
					}
				}
			}

			const watched = Object.values(passiveWatches(store)).sort((a, b) => a.number - b.number);
			const choices: Array<{ label: string; run: () => Promise<void> | void }> = [];

			choices.push({
				label: armed ? "Pause auto-wake (switch to collect only)" : "Turn auto-wake on (drain backlog & sleep)",
				run: async () => {
					if (!(await toggleRunner(ctx))) return;
					persistArmedMode();
					renderUI(ctx);
					scheduleNextPoll(generation);
					ctx.ui.notify(
						armed ? "Shepherd auto-wake on." : "Shepherd auto-wake off (collect only).",
						"info"
					);
					if (armed && ctx.isIdle()) {
						setTimeout(() => tryDispatchNext(activeCtx), 0);
					}
				},
			});

			choices.push({
				label: epicConfig
					? `Watch all open PRs from epic #${epicConfig.epic}`
					: "Watch all my open PRs in this repo",
				run: async () => {
					const repo = epicConfig?.repo ?? (await ensureDefaultRepo());
					if (!repo) {
						ctx.ui.notify("Could not detect GitHub repository.", "warning");
						return;
					}
					let prs: number[] = [];
					if (epicConfig) {
						const topology = (await refreshEpic(ctx, false)) ?? store.epic;
						prs = topology ? selectEpicWatchPrNumbers(topology, epicConfig, store.viewerLogin) : [];
					} else {
						prs = await fetchMyOpenPrNumbers(exec, repo);
					}
					const res = await subscribePrs(ctx, repo, prs);
					ctx.ui.notify(
						`Watching ${Object.keys(passiveWatches(store)).length} PR(s) (${res.added.length} newly added).`,
						"info"
					);
				},
			});

			choices.push({
				label: "Add PR number(s)…",
				run: async () => {
					const entered = await ctx.ui.input(
						"PR number(s) to watch (space-separated, optional --backfill):",
						"#123"
					);
					if (!entered?.trim()) return;
					const toks = entered.trim().split(/\s+/);
					const nums = parsePrNumbersFromArgs(toks);
					const repo = await ensureDefaultRepo();
					if (!repo || nums.length === 0) {
						ctx.ui.notify("Could not parse PR number(s) or detect repo.", "warning");
						return;
					}
					const res = await subscribePrs(ctx, repo, nums, { backfill: toks.includes("--backfill") });
					ctx.ui.notify(
						`Watching ${res.added.length} new PR(s)${res.backfilledCount ? `, ${res.backfilledCount} backfilled` : ""}.`,
						"info"
					);
				},
			});

			if (watched.length > 0) {
				choices.push({
					label: `Unwatch a PR (${watched.length} watched)…`,
					run: async () => {
						const labels = watched.map((p) => `#${p.number} — ${p.title}`);
						const pickedPr = await ctx.ui.select("Unwatch which PR?", labels);
						if (!pickedPr) return;
						const idx = labels.indexOf(pickedPr);
						const target = watched[idx];
						if (!target) return;
						unsubscribePrs(ctx, target.repo, [target.number]);
						ctx.ui.notify(`Unwatched PR #${target.number}.`, "info");
					},
				});

				choices.push({
					label: "Refresh from GitHub now",
					run: async () => {
						const [res] = await Promise.all([
							pollNow(ctx, { silent: false }),
							epicConfig ? refreshEpic(ctx, false) : Promise.resolve(),
						]);
						if (!res.error) {
							ctx.ui.notify(`Refreshed: ${res.newCount} new event(s).`, "info");
						}
					},
				});
			}

			if (ctx.mode === "tui") {
				choices.push({
					label: "Toggle right-hand sidebar (Alt+W)",
					run: () => {
						sidebar.toggle(ctx);
					},
				});
			}

			const title = `Shepherd (${watched.length} PRs · ${armed ? "auto-wake on" : "collect only"})`;
			const picked = await ctx.ui.select(
				title,
				choices.map((c) => c.label)
			);
			if (!picked) return;
			const match = choices.find((c) => c.label === picked);
			if (match) await match.run();
		},
	});
}
