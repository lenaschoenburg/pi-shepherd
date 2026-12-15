/**
 * Unified FlowController integrating the in-process `@earendil-works/pi-durable`
 * PR delivery engine directly into `pi-shepherd`.
 *
 * Exposes:
 *   - `getActiveFlowViews()` -> projected into shepherd's `[stacks]` & `[epic]` sidebar
 *   - `getOwnedPrNumbers()`  -> suppresses duplicate passive shepherd wakes on flow-owned PRs
 *   - `pr_flow` tool + `/flows` (`/flow`) commands + `/flows watch [id]` live-tail overlay
 *   - Custom `pr-flow-event` message renderer
 */

import fs from "node:fs";
import path from "node:path";
import type { CiTimingStats } from "../types.ts";
import { StringEnum } from "@earendil-works/pi-ai";
import {
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionContext,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import {
	Box,
	type Component,
	type TUI,
	Text,
	hyperlink,
	matchesKey,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
	applyFlowOverrides,
	loadProjectFlowConfig,
	resolveProjectRoot,
	resolveStoragePaths,
} from "./config.ts";
import { bridgePiModelRegistry, type PiModelRegistryLike } from "./models-bridge.ts";
import {
	JUMPABLE_PHASES,
	isValidJumpPhase,
	type FlowLedgerState,
	type FlowSummaryRecord,
	type JumpablePhase,
	type PRDeliveryInput,
} from "./types.ts";
import {
	PrFlowEngine,
	formatStepCostBreakdown,
	selectWidgetFlows,
	type HungToolAlert,
	type LiveFlowActivity,
} from "./workflow.ts";

const WIDGET_KEY = "shepherd-flows";
const ARMED_ENTRY_TYPE = "pr-flow-armed";
const WAKE_MESSAGE_TYPE = "pr-flow-event";
const LIVE_REFRESH_MS = 1_500;

export interface ActiveFlowView {
	flowId: string;
	title: string;
	branch: string;
	baseBranch: string;
	prNumber?: number;
	prUrl?: string;
	issueNumber?: number;
	phase: string;
	state: "working" | "waiting" | "attention" | "paused";
	badgeText: string;
	detail?: string;
	turns?: number;
	costUsd: number;
	stepStartedAt?: number;
}

export interface FlowHostHooks {
	isWakeReserved: (ctx: ExtensionContext) => boolean;
	reserveWake: (ctx: ExtensionContext) => void;
	onStateChanged: () => void;
	onPrOpened: (prNumber: number) => void;
	getCiStats?: () => CiTimingStats;
	onCiStatsUpdated?: () => void;
}

function slugifyFlowId(branch: string, issue?: number): string {
	const cleaned = branch
		.toLowerCase()
		.replace(/^ls\//, "")
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-|-$/g, "")
		.slice(0, 28);
	if (issue) return `${issue}-${cleaned || "pr"}`;
	return cleaned || `flow-${Date.now().toString(36).slice(-5)}`;
}

function formatDuration(ms: number): string {
	const secs = Math.max(0, Math.floor(ms / 1000));
	if (secs < 60) return `${secs}s`;
	const mins = Math.floor(secs / 60);
	const rem = secs % 60;
	if (mins < 60) return `${mins}m${String(rem).padStart(2, "0")}s`;
	const hrs = Math.floor(mins / 60);
	return `${hrs}h${String(mins % 60).padStart(2, "0")}m`;
}

function humanPhaseLabel(phase: string): string {
	switch (phase) {
		case "implement":
			return "implementing";
		case "wait_local_slot":
			return "queued for build";
		case "simplify":
			return "simplifying";
		case "review":
			return "reviewing";
		case "describe_draft":
		case "describe_ready":
			return "writing PR description";
		case "open_draft":
			return "opening draft";
		case "ci_triage":
			return "triaging CI";
		case "bot_fix":
			return "fixing bots/CI";
		case "revise":
			return "revising";
		case "human_triage":
			return "triaging review";
		case "human_fix":
			return "fixing feedback";
		case "bot_review_loop":
			return "watching CI/bots";
		case "ready_for_human":
			return "marking ready";
		case "human_review_loop":
			return "watching review";
		case "awaiting_ready_ack":
			return "ready for review gate";
		case "awaiting_human_decision":
			return "needs your decision";
		case "paused":
			return "paused";
		default:
			return phase;
	}
}

const TERMINAL_PHASES = new Set(["done", "aborted", "faulted"]);

export function buildActiveFlowViews(
	ledger: FlowLedgerState,
	liveMap: ReadonlyMap<string, LiveFlowActivity>,
): ActiveFlowView[] {
	const views: ActiveFlowView[] = [];
	const flows = Object.values(ledger.flows).sort((a, b) => b.updatedAt - a.updatedAt);

	for (const f of flows) {
		if (TERMINAL_PHASES.has(f.phase)) continue;
		const live = liveMap.get(f.flowId);
		const costUsd = Number((f.totalCostUsd + (live?.liveCostUsd ?? 0)).toFixed(4));

		let state: ActiveFlowView["state"];
		let badgeText: string;
		let detail: string | undefined;

		if (f.pendingAttention) {
			state = "attention";
			badgeText =
				f.pendingAttention.kind === "ready_for_human_gate"
					? "ready for review gate"
					: f.pendingAttention.kind === "ask_coordinator"
						? "agent needs reply"
						: f.pendingAttention.kind === "human_feedback"
							? "human feedback"
							: "needs attention";
			detail = f.pendingAttention.summary.replace(/\s+/g, " ").trim().slice(0, 90);
		} else if (f.phase === "paused") {
			state = "paused";
			badgeText = "paused";
		} else if (f.waitingForLocalSlot) {
			state = "waiting";
			badgeText = "queued for build";
			detail = f.statusLine;
		} else if (f.activeConversationId !== undefined) {
			state = "working";
			const label = humanPhaseLabel(f.phase);
			badgeText = live ? `${label} · t${live.turns}` : label;
			detail = live?.summary;
		} else {
			state = "waiting";
			badgeText = humanPhaseLabel(f.phase);
			detail = f.statusLine;
		}

		views.push({
			flowId: f.flowId,
			title: f.title,
			branch: f.branch,
			baseBranch: f.baseBranch,
			prNumber: f.prNumber,
			prUrl: f.prUrl,
			issueNumber: f.issueNumber,
			phase: f.phase,
			state,
			badgeText,
			detail,
			turns: live?.turns,
			costUsd,
			stepStartedAt: f.stepStartedAt,
		});
	}

	return views;
}

function formatFlowLine(f: FlowSummaryRecord, live?: LiveFlowActivity): string {
	const prTag = f.prNumber ? `PR #${f.prNumber}` : f.branch;
	const attention = f.pendingAttention ? ` ⚠ ${f.pendingAttention.kind}` : "";
	const costVal = f.totalCostUsd + (live?.liveCostUsd ?? 0);
	const cost = costVal > 0 ? ` ($${costVal.toFixed(2)})` : "";
	const liveBits = live
		? ` [t${live.turns} · ${formatDuration(Date.now() - (f.stepStartedAt ?? f.updatedAt))} · ${live.summary}]`
		: "";
	return `• ${f.flowId} [${f.phase}] ${prTag} — ${f.statusLine}${liveBits}${attention}${cost}`;
}

function formatStatusReport(
	ledger: FlowLedgerState,
	armed: boolean,
	dbPath: string,
	liveMap: ReadonlyMap<string, LiveFlowActivity>,
): string {
	const flows = Object.values(ledger.flows).sort((a, b) => b.updatedAt - a.updatedAt);
	const active = flows.filter((f) => !TERMINAL_PHASES.has(f.phase));
	const finished = flows.filter((f) => TERMINAL_PHASES.has(f.phase)).slice(0, 5);

	const lines = [
		`shepherd flows: ${armed ? "ON (in-process)" : "OFF"} | active: ${active.length} | store: ${dbPath}`,
		"",
	];

	if (active.length === 0) {
		lines.push("No active PR flows.");
	} else {
		lines.push(`Active flows (${active.length}) — tip: run /shepherd watch [id] for live streaming view:`);
		for (const f of active) {
			const live = liveMap.get(f.flowId);
			lines.push(formatFlowLine(f, live));
			if (live?.toolOutputTail) lines.push(`    └─ ${live.toolOutputTail}`);
			if (f.pendingAttention) {
				lines.push(`    ⚠ ${f.pendingAttention.summary.replace(/\s+/g, " ").slice(0, 200)}`);
			}
		}
	}

	if (finished.length > 0) {
		lines.push("", `Recent finished (${finished.length}):`);
		for (const f of finished) lines.push(formatFlowLine(f));
	}

	return lines.join("\n");
}

function formatSingleFlowDetail(
	f: FlowSummaryRecord,
	transcriptLines: readonly string[],
	live?: LiveFlowActivity,
): string {
	const costVal = f.totalCostUsd + (live?.liveCostUsd ?? 0);
	const breakdown = formatStepCostBreakdown(f.stepCosts);
	const elapsed = f.stepStartedAt ? ` (${formatDuration(Date.now() - f.stepStartedAt)} in step)` : "";
	const lines = [
		`Flow: ${f.flowId} (task #${f.taskId})`,
		`Title: ${f.title}`,
		`Phase: ${f.phase}${elapsed} — ${f.statusLine}`,
		`Repo: ${f.repo} | Branch: ${f.branch} -> ${f.baseBranch}`,
		`Worktree: ${f.worktree}`,
		f.issueNumber ? `Issue: #${f.issueNumber}` : "",
		f.prNumber ? `PR: #${f.prNumber} (${f.prUrl ?? ""})` : "",
		`Rounds: simplify/review=${f.reviewRound}, bot-fix=${f.botFixRound} | Cost: $${costVal.toFixed(2)}${breakdown ? ` (${breakdown})` : ""}`,
	].filter(Boolean);

	if (live) {
		lines.push("", `Live activity (turn ${live.turns}, ${live.state}):`, `  ${live.summary}`);
		if (live.toolOutputTail) lines.push(`  └─ ${live.toolOutputTail}`);
		if (live.streamingSnippet) lines.push(`  … ${live.streamingSnippet.slice(-220)}`);
	}
	if (f.lastDiffStat) lines.push("", "Diff stat:", f.lastDiffStat);
	if (f.pendingAttention) {
		lines.push(
			"",
			`Pending attention (${f.pendingAttention.kind}):`,
			f.pendingAttention.question ?? f.pendingAttention.summary,
		);
		if (f.pendingAttention.draftReply) {
			lines.push("", "Proposed draft reply:", f.pendingAttention.draftReply);
		}
	}
	if (transcriptLines.length > 0) {
		lines.push("", "Recent sub-agent transcript:", ...transcriptLines);
	}
	return lines.join("\n");
}

function padBoxLine(text: string, innerWidth: number, borderColor: (s: string) => string): string {
	const clipped = truncateToWidth(text, innerWidth);
	const pad = Math.max(0, innerWidth - visibleWidth(clipped));
	return borderColor("│") + " " + clipped + " ".repeat(pad) + " " + borderColor("│");
}

class FlowWatchOverlay implements Component {
	readonly #tui: TUI;
	readonly #theme: Theme;
	readonly #done: () => void;
	readonly #flowId: string;
	readonly #loadSnapshot: () => Promise<{
		flow?: FlowSummaryRecord;
		live?: LiveFlowActivity;
		transcript: string[];
	}>;
	#flow?: FlowSummaryRecord;
	#live?: LiveFlowActivity;
	#transcript: string[] = [];
	#scrollOffset = 0;
	#timer?: ReturnType<typeof setInterval>;
	#disposed = false;
	#loading = false;

	constructor(
		tui: TUI,
		theme: Theme,
		flowId: string,
		loadSnapshot: () => Promise<{ flow?: FlowSummaryRecord; live?: LiveFlowActivity; transcript: string[] }>,
		done: () => void,
	) {
		this.#tui = tui;
		this.#theme = theme;
		this.#flowId = flowId;
		this.#loadSnapshot = loadSnapshot;
		this.#done = done;
		void this.#refresh();
		this.#timer = setInterval(() => void this.#refresh(), 1_000);
	}

	async #refresh(): Promise<void> {
		if (this.#disposed || this.#loading) return;
		this.#loading = true;
		try {
			const snap = await this.#loadSnapshot();
			if (this.#disposed) return;
			this.#flow = snap.flow;
			this.#live = snap.live;
			this.#transcript = snap.transcript;
			this.#tui.requestRender();
		} catch {
			// ignore transient errors during close
		} finally {
			this.#loading = false;
		}
	}

	dispose(): void {
		this.#disposed = true;
		if (this.#timer) {
			clearInterval(this.#timer);
			this.#timer = undefined;
		}
	}

	invalidate(): void {}

	handleInput(data: string): void {
		if (matchesKey(data, "escape") || data === "q" || data === "Q" || matchesKey(data, "ctrl+c")) {
			this.dispose();
			this.#done();
			return;
		}
		if (matchesKey(data, "up") || data === "k") {
			this.#scrollOffset = Math.min(this.#scrollOffset + 2, Math.max(0, this.#transcript.length - 4));
			this.#tui.requestRender();
			return;
		}
		if (matchesKey(data, "down") || data === "j") {
			this.#scrollOffset = Math.max(0, this.#scrollOffset - 2);
			this.#tui.requestRender();
			return;
		}
		if (data === "r" || data === "R") {
			void this.#refresh();
		}
	}

	render(width: number): string[] {
		const w = Math.max(32, width);
		const inner = w - 4;
		const t = this.#theme;
		const border = (s: string) => t.fg("accent", s);
		const f = this.#flow;
		const live = this.#live;

		const lines: string[] = [];
		const headerTitle = f ? ` shepherd: ${f.flowId} [${f.phase}] ` : ` shepherd: ${this.#flowId} `;
		const topRuleLen = Math.max(0, w - 2 - visibleWidth(headerTitle));
		lines.push(
			border("╭") +
				t.bold(t.fg("accent", truncateToWidth(headerTitle, w - 2))) +
				border("─".repeat(topRuleLen) + "╮"),
		);

		if (!f) {
			lines.push(padBoxLine(t.fg("dim", "Loading flow state…"), inner, border));
		} else {
			const costVal = f.totalCostUsd + (live?.liveCostUsd ?? 0);
			const elapsed = f.stepStartedAt ? formatDuration(Date.now() - f.stepStartedAt) : "–";
			const prPart = f.prNumber ? ` · PR #${f.prNumber}` : "";
			const turnPart = live ? ` · t${live.turns}` : "";
			lines.push(
				padBoxLine(`${t.bold(f.title)}${prPart}${turnPart} · ${elapsed} · $${costVal.toFixed(2)}`, inner, border),
			);
			lines.push(padBoxLine(t.fg("dim", `${f.branch} → ${f.baseBranch}  |  ${f.worktree}`), inner, border));
			lines.push(border("├" + "─".repeat(w - 2) + "┤"));

			if (live) {
				const stateTag =
					live.state === "tools"
						? t.fg("success", `● ${live.state}`)
						: live.state === "retrying"
							? t.fg("warning", `● ${live.state}`)
							: t.fg("accent", `● ${live.state}`);
				lines.push(padBoxLine(`${stateTag}  ${live.summary}`, inner, border));
				if (live.toolOutputTail) {
					lines.push(padBoxLine(t.fg("dim", `  └─ ${live.toolOutputTail}`), inner, border));
				}
				if (live.streamingSnippet && live.state === "generating") {
					lines.push(padBoxLine(t.fg("dim", `  … ${live.streamingSnippet.slice(-inner + 6)}`), inner, border));
				}
			} else {
				lines.push(padBoxLine(t.fg("dim", `Status: ${f.statusLine}`), inner, border));
			}

			if (f.pendingAttention) {
				lines.push(border("├" + "─".repeat(w - 2) + "┤"));
				lines.push(
					padBoxLine(
						t.fg("warning", `⚠ ${f.pendingAttention.kind}: `) +
							f.pendingAttention.summary.replace(/\s+/g, " "),
						inner,
						border,
					),
				);
			}

			lines.push(border("├" + "─".repeat(w - 2) + "┤"));
			lines.push(padBoxLine(t.bold("Recent sub-agent activity (newest at bottom):"), inner, border));

			const maxBodyLines = 14;
			const end = Math.max(0, this.#transcript.length - this.#scrollOffset);
			const start = Math.max(0, end - maxBodyLines);
			const slice = this.#transcript.slice(start, end);
			if (slice.length === 0) {
				lines.push(padBoxLine(t.fg("dim", "(no committed tool calls or turns yet — first turn in flight)"), inner, border));
			} else {
				for (const entryLine of slice) {
					const styled = entryLine.startsWith("  <-")
						? t.fg("dim", entryLine)
						: entryLine.startsWith("[assistant]")
							? t.fg("text", entryLine)
							: t.fg("muted", entryLine);
					lines.push(padBoxLine(styled, inner, border));
				}
			}
		}

		const footer = " Esc/q close · ↑↓ scroll · r refresh · auto-updates 1s ";
		const botRuleLen = Math.max(0, w - 2 - visibleWidth(footer));
		lines.push(border("╰") + t.fg("dim", truncateToWidth(footer, w - 2)) + border("─".repeat(botRuleLen) + "╯"));
		return lines;
	}
}

interface MouseEventLike {
	type: string;
	button?: string;
}

class ExpandableFlowEventCard implements Component {
	#expanded: boolean;
	readonly #theme: Theme;
	readonly #headerCollapsed: string;
	readonly #headerExpanded: string;
	readonly #bodyText: string;
	readonly #onToggle: (expanded: boolean) => void;
	#box: Box | undefined;

	constructor(params: {
		theme: Theme;
		expanded: boolean;
		headerCollapsed: string;
		headerExpanded: string;
		bodyText: string;
		onToggle: (expanded: boolean) => void;
	}) {
		this.#theme = params.theme;
		this.#expanded = params.expanded;
		this.#headerCollapsed = params.headerCollapsed;
		this.#headerExpanded = params.headerExpanded;
		this.#bodyText = params.bodyText;
		this.#onToggle = params.onToggle;
	}

	invalidate(): void {
		this.#box = undefined;
	}

	handleMouse(event: MouseEventLike): { handled?: boolean; render?: boolean } | undefined {
		// Only intercept left-click; leave wheel scrolling and drag text-selection untouched
		if (event.type === "click" && event.button === "left") {
			this.#expanded = !this.#expanded;
			this.#onToggle(this.#expanded);
			this.#box = undefined;
			return { handled: true, render: true };
		}
		return undefined;
	}

	#ensureBox(): Box {
		if (this.#box) return this.#box;
		const theme = this.#theme;
		const box = new Box(1, 0, (t) => theme.bg("customMessageBg", t));
		box.addChild(new Text(this.#expanded ? this.#headerExpanded : this.#headerCollapsed, 0, 0));
		if (this.#expanded && this.#bodyText) {
			box.addChild(new Text("", 0, 0));
			box.addChild(new Text(theme.fg("dim", this.#bodyText), 0, 0));
		}
		this.#box = box;
		return box;
	}

	render(width: number): string[] {
		return this.#ensureBox().render(width);
	}
}

export class FlowController {
	readonly #pi: ExtensionAPI;
	readonly #hooks: FlowHostHooks;
	#engine: PrFlowEngine | undefined;
	#armed = false;
	#ctx: ExtensionContext | undefined;
	#projectRoot = resolveProjectRoot(process.cwd());
	#ledger: FlowLedgerState = { flows: {}, pendingNotifications: [] };
	readonly #live = new Map<string, LiveFlowActivity>();
	readonly #knownPrsByFlow = new Map<string, number>();
	readonly #expandedEventIds = new Map<string, boolean>();
	#wakeTimer: ReturnType<typeof setTimeout> | undefined;
	#liveTimer: ReturnType<typeof setInterval> | undefined;
	#agentBusy = false;

	constructor(pi: ExtensionAPI, hooks: FlowHostHooks) {
		this.#pi = pi;
		this.#hooks = hooks;
	}

	register(): void {
		this.#registerMessageRenderer();
		this.#registerTool();
	}

	getFlowIds(): string[] {
		return Object.keys(this.#ledger.flows);
	}

	getActiveFlowViews(): ActiveFlowView[] {
		return buildActiveFlowViews(this.#ledger, this.#live);
	}

	getOwnedPrNumbers(): Set<number> {
		const owned = new Set<number>();
		for (const f of Object.values(this.#ledger.flows)) {
			if (!TERMINAL_PHASES.has(f.phase) && f.prNumber !== undefined) {
				owned.add(f.prNumber);
			}
		}
		return owned;
	}

	async setRunnerArmed(ctx: ExtensionContext, next: boolean): Promise<void> {
		this.#ctx = ctx;
		this.#projectRoot = resolveProjectRoot(ctx.cwd);
		this.#persistArmed(next);
		if (next) {
			await this.#ensureOpen(ctx, true);
		} else {
			await this.#closeEngine();
		}
	}

	async openWatchOverlay(ctx: ExtensionCommandContext, requestedId?: string): Promise<void> {
		this.#ctx = ctx;
		this.#projectRoot = resolveProjectRoot(ctx.cwd);
		const hadEngine = Boolean(this.#engine);
		const eng = await this.#ensureOpen(ctx, this.#armed);
		const ledger = await eng.snapshotLedger();
		this.#ledger = ledger;
		const flowId = this.#pickDefaultFlowId(ledger, requestedId);
		if (!flowId || !ledger.flows[flowId]) {
			ctx.ui.notify(requestedId ? `Unknown flow "${requestedId}"` : "No active or recent flows to watch.", "warning");
			if (!hadEngine && !this.#armed) await this.#closeEngine();
			return;
		}
		if (ctx.hasUI) {
			await ctx.ui.custom<void>(
				(tui, theme, _kb, done) =>
					new FlowWatchOverlay(
						tui,
						theme,
						flowId,
						async () => {
							const cur = await eng.snapshotLedger();
							const [live, transcript] = await Promise.all([
								eng.getLiveFlowActivity(flowId),
								eng.inspectRecentConversation(flowId, 30),
							]);
							return { flow: cur.flows[flowId], live, transcript };
						},
						done,
					),
				{
					overlay: true,
					overlayOptions: { anchor: "center", width: "88%", maxHeight: "82%" },
				},
			);
		} else {
			const [live, transcript] = await Promise.all([
				eng.getLiveFlowActivity(flowId),
				eng.inspectRecentConversation(flowId, 20),
			]);
			ctx.ui.notify(formatSingleFlowDetail(ledger.flows[flowId]!, transcript, live), "info");
		}
		if (!hadEngine && !this.#armed) await this.#closeEngine();
	}

	/** Handle human-facing flow subcommands on `/shepherd`. Returns true if handled. */
	async handleSubcommand(
		sub: string,
		tokens: readonly string[],
		ctx: ExtensionCommandContext,
	): Promise<boolean> {
		if (sub === "watch" || sub === "inspect") {
			await this.openWatchOverlay(ctx, tokens[1]);
			return true;
		}
		return false;
	}

	async onSessionStart(ctx: ExtensionContext): Promise<void> {
		this.#ctx = ctx;
		this.#projectRoot = resolveProjectRoot(ctx.cwd);
		this.#agentBusy = false;
		this.#armed = this.#restoreArmed(ctx);
		if (ctx.hasUI) {
			// Clear any stale status/widget left behind by the retired standalone `pr-flow` extension
			ctx.ui.setStatus("pr-flow", undefined);
			ctx.ui.setWidget("pr-flow", undefined);
		}

		if (this.#armed) {
			try {
				await this.#ensureOpen(ctx, true);
			} catch (err) {
				this.#armed = false;
				if (ctx.hasUI) {
					ctx.ui.notify(
						`pr-flow stayed off: ${err instanceof Error ? err.message : String(err)}`,
						"warning",
					);
				}
			}
		} else {
			this.#renderUi();
		}
	}

	onAgentStart(): void {
		this.#agentBusy = true;
	}

	onAgentEnd(ctx: ExtensionContext): void {
		this.#ctx = ctx;
		this.#agentBusy = false;
		if (this.#armed && this.#engine) this.#scheduleWake(800);
	}

	async onSessionShutdown(): Promise<void> {
		await this.#closeEngine();
	}

	#restoreArmed(ctx: ExtensionContext): boolean {
		let value = false;
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type === "custom" && entry.customType === ARMED_ENTRY_TYPE) {
				const data = entry.data as { armed?: boolean } | undefined;
				if (typeof data?.armed === "boolean") value = data.armed;
			}
		}
		return value;
	}

	#persistArmed(next: boolean): void {
		this.#armed = next;
		this.#pi.appendEntry(ARMED_ENTRY_TYPE, { armed: next });
	}

	#stopLiveTimer(): void {
		if (this.#liveTimer) {
			clearInterval(this.#liveTimer);
			this.#liveTimer = undefined;
		}
	}

	async #refreshLive(): Promise<void> {
		if (!this.#engine) {
			this.#live.clear();
			this.#stopLiveTimer();
			return;
		}
		const running = Object.values(this.#ledger.flows).filter((f) => f.activeConversationId !== undefined);
		if (running.length === 0) {
			this.#live.clear();
			this.#stopLiveTimer();
			this.#renderUi();
			this.#hooks.onStateChanged();
			return;
		}
		const activeIds = new Set(running.map((f) => f.flowId));
		for (const key of this.#live.keys()) {
			if (!activeIds.has(key)) this.#live.delete(key);
		}
		const newAlerts: Array<{ flow: FlowSummaryRecord; alert: HungToolAlert }> = [];
		await Promise.all(
			running.map(async (f) => {
				try {
					const act = await this.#engine?.getLiveFlowActivity(f.flowId, { collectAlerts: true });
					if (act) {
						this.#live.set(f.flowId, act);
						for (const alert of act.hungAlerts ?? []) {
							newAlerts.push({ flow: f, alert });
						}
					}
				} catch {
					// ignore transient errors
				}
			}),
		);
		this.#renderUi();
		this.#hooks.onStateChanged();

		for (const { flow, alert } of newAlerts) {
			this.#emitHungToolAlert(flow, alert);
		}
	}

	#emitHungToolAlert(flow: FlowSummaryRecord, alert: HungToolAlert): void {
		const ctx = this.#ctx;
		if (!ctx) return;
		const prTag = flow.prNumber ? `PR #${flow.prNumber}` : flow.branch;
		const cmdTag = alert.argHint ? `(${alert.argHint})` : "";
		const elapsed = formatDuration(alert.elapsedMs);
		const idle = formatDuration(alert.idleMs);
		const summary = `tool ${alert.toolName}${cmdTag} open ${elapsed}, quiet ${idle} (check #${alert.alertCount})`;

		if (ctx.hasUI) {
			ctx.ui.notify(`⚠ pr_flow ${flow.flowId} (${prTag}): ${summary}`, "warning");
		}

		if (
			this.#armed &&
			!this.#agentBusy &&
			ctx.isIdle() &&
			!ctx.hasPendingMessages() &&
			!this.#hooks.isWakeReserved(ctx)
		) {
			this.#hooks.reserveWake(ctx);
			this.#agentBusy = true;
			const tailLine = alert.outputTail ? `\nLast output: ${alert.outputTail}` : "";
			const body = [
				`[pr-flow:hung-tool] Flow '${flow.flowId}' (${prTag}, phase=${flow.phase}) has had tool \`${alert.toolName}${cmdTag}\` open for ${elapsed} with no new output for ${idle} (alert #${alert.alertCount}).${tailLine}`,
				`Inspect with pr_flow({ action: "inspect", id: "${flow.flowId}" }), or intervene with pr_flow({ action: "control", id: "${flow.flowId}", command: "pause" | "jump" | "abort" }) if the test JVM/build is deadlocked.`,
			].join("\n");
			this.#pi.sendMessage(
				{
					customType: WAKE_MESSAGE_TYPE,
					content: body,
					display: true,
					details: {
						eventId: `hung-${alert.flowId}-${alert.callId}-${alert.alertCount}`,
						flowId: flow.flowId,
						kind: "attention",
						phase: flow.phase,
						prNumber: flow.prNumber,
						attentionKind: alert.reason,
						summary,
					},
				},
				{ triggerTurn: true },
			);
		}
	}

	#syncLiveTimer(): void {
		const hasRunning =
			Boolean(this.#engine) &&
			Object.values(this.#ledger.flows).some((f) => f.activeConversationId !== undefined);
		if (hasRunning && !this.#liveTimer) {
			void this.#refreshLive();
			this.#liveTimer = setInterval(() => void this.#refreshLive(), LIVE_REFRESH_MS);
		} else if (!hasRunning && this.#liveTimer) {
			this.#stopLiveTimer();
			this.#live.clear();
		}
	}

	#renderUi(): void {
		const ctx = this.#ctx;
		if (!ctx?.hasUI) return;

		const { visible, overflowCount } = selectWidgetFlows(Object.values(this.#ledger.flows), 4);

		if (visible.length === 0) {
			ctx.ui.setWidget(WIDGET_KEY, undefined);
			return;
		}

		const theme = ctx.ui.theme;
		const widgetLines: string[] = [];
		for (const f of visible) {
			const tag = f.prNumber ? `#${f.prNumber}` : f.flowId;
			const tagUrl = f.prNumber
				? f.prUrl || (f.repo ? `https://github.com/${f.repo}/pull/${f.prNumber}` : undefined)
				: f.issueNumber && f.repo
					? `https://github.com/${f.repo}/issues/${f.issueNumber}`
					: undefined;
			const styledTag = tagUrl ? hyperlink(theme.fg("accent", tag), tagUrl) : theme.fg("accent", tag);
			const live = this.#live.get(f.flowId);
			const warn = f.pendingAttention ? theme.fg("warning", ` ⚠ ${f.pendingAttention.kind}`) : "";

			if (live && f.activeConversationId !== undefined && !f.waitingForLocalSlot) {
				const elapsed = formatDuration(Date.now() - (f.stepStartedAt ?? f.updatedAt));
				const cost = f.totalCostUsd + live.liveCostUsd;
				const costTag = cost > 0 ? ` · $${cost.toFixed(2)}` : "";
				widgetLines.push(
					theme.fg("dim", "shepherd ") +
						styledTag +
						` [${f.phase}] ` +
						theme.fg("dim", `t${live.turns} · ${elapsed}${costTag} · `) +
						live.summary +
						warn,
				);
				if (live.toolOutputTail) {
					widgetLines.push(theme.fg("dim", `  └─ ${live.toolOutputTail}`));
				}
			} else {
				const cleanStatus = f.statusLine
					.replace(/^(?:Draft )?PR #\d+:\s*/i, "")
					.replace(/\s*→\s*next:\s*/i, " → ");
				const arrowIdx = cleanStatus.indexOf(" → ");
				const styledStatus =
					arrowIdx >= 0
						? cleanStatus.slice(0, arrowIdx) +
							theme.fg("dim", " → ") +
							theme.fg("muted", cleanStatus.slice(arrowIdx + 3))
						: cleanStatus;
				widgetLines.push(
					theme.fg("dim", "shepherd ") + styledTag + theme.fg("dim", " · ") + styledStatus + warn,
				);
			}
		}
		if (overflowCount > 0) {
			widgetLines.push(theme.fg("dim", `shepherd +${overflowCount} more active`));
		}
		ctx.ui.setWidget(WIDGET_KEY, widgetLines, { placement: "aboveEditor" });
	}

	async #maybeDispatchWake(): Promise<void> {
		if (!this.#armed || !this.#engine || !this.#ctx || this.#agentBusy) return;
		if (!this.#ctx.isIdle() || this.#ctx.hasPendingMessages()) return;
		if (this.#hooks.isWakeReserved(this.#ctx)) {
			this.#scheduleWake(2_500);
			return;
		}

		const next = await this.#engine.takeNextUndeliveredNotification();
		if (!next) return;

		this.#hooks.reserveWake(this.#ctx);
		this.#agentBusy = true;

		const flow = this.#ledger.flows[next.flowId];
		const firstLine =
			next.message
				.split("\n")
				.map((l) => l.trim())
				.find((l) => l.length > 0 && !l.startsWith("[pr-flow:")) ??
			next.message.split("\n")[0] ??
			"";
		const summary = (flow?.pendingAttention?.summary ?? firstLine.replace(/^\[pr-flow:[^\]]+\]\s*/, ""))
			.replace(/\s+/g, " ")
			.trim()
			.slice(0, 140);

		this.#pi.sendMessage(
			{
				customType: WAKE_MESSAGE_TYPE,
				content: [
					`PR Flow Event (id=${next.id}, flow=${next.flowId}, kind=${next.kind}${flow?.prNumber ? `, pr=#${flow.prNumber}` : ""}${flow?.phase ? `, phase=${flow.phase}` : ""}):`,
					"",
					next.message,
				].join("\n"),
				display: true,
				details: {
					eventId: next.id,
					flowId: next.flowId,
					kind: next.kind,
					phase: flow?.phase,
					prNumber: flow?.prNumber,
					attentionKind: flow?.pendingAttention?.kind,
					summary,
				},
			},
			{ triggerTurn: true, deliverAs: "followUp" },
		);
	}

	#scheduleWake(delayMs = 500): void {
		if (this.#wakeTimer) clearTimeout(this.#wakeTimer);
		this.#wakeTimer = setTimeout(() => {
			this.#wakeTimer = undefined;
			void this.#maybeDispatchWake();
		}, delayMs);
	}

	#detectNewlyOpenedPrs(ledger: FlowLedgerState): void {
		for (const f of Object.values(ledger.flows)) {
			if (f.prNumber !== undefined && this.#knownPrsByFlow.get(f.flowId) !== f.prNumber) {
				const hadBefore = this.#knownPrsByFlow.has(f.flowId);
				this.#knownPrsByFlow.set(f.flowId, f.prNumber);
				if (hadBefore) {
					this.#hooks.onPrOpened(f.prNumber);
				}
			} else if (f.prNumber === undefined && !this.#knownPrsByFlow.has(f.flowId)) {
				this.#knownPrsByFlow.set(f.flowId, -1);
			}
		}
	}

	async #ensureOpen(ctx: ExtensionContext, startScheduling: boolean): Promise<PrFlowEngine> {
		this.#ctx = ctx;
		this.#projectRoot = resolveProjectRoot(ctx.cwd);
		if (this.#engine) {
			if (startScheduling) this.#engine.resumeScheduling();
			return this.#engine;
		}

		const paths = resolveStoragePaths(this.#projectRoot);
		const models = bridgePiModelRegistry(() => {
			if (!this.#ctx) throw new Error("No active Pi session context for model registry");
			return this.#ctx.modelRegistry as unknown as PiModelRegistryLike;
		});

		const cfg = loadProjectFlowConfig(this.#projectRoot);
		const envKeys = Object.keys(cfg.env);
		const shellEnv = envKeys.length > 0 ? { ...process.env, ...cfg.env } : undefined;

		this.#engine = await PrFlowEngine.openSqlite({
			dbPath: paths.dbPath,
			lockPath: paths.lockPath,
			projectRoot: this.#projectRoot,
			models,
			...(shellEnv ? { shellEnv, configuredEnvKeys: envKeys } : {}),
			maxConcurrentLocalSteps: cfg.maxConcurrentLocalSteps,
			defaultBashTimeoutSec: cfg.defaultBashTimeoutSec,
			startScheduling,
			callbacks: {
				onLedgerUpdated: (ledger) => {
					this.#ledger = ledger;
					this.#detectNewlyOpenedPrs(ledger);
					this.#syncLiveTimer();
					this.#renderUi();
					this.#hooks.onStateChanged();
					if (ledger.pendingNotifications.some((n) => n.deliveredAt === undefined)) {
						this.#scheduleWake(300);
					}
				},
				onReportError: (msg) => {
					if (this.#ctx?.hasUI) this.#ctx.ui.notify(`pr-flow: ${msg}`, "warning");
				},
				...(this.#hooks.getCiStats ? { getCiStats: this.#hooks.getCiStats } : {}),
				...(this.#hooks.onCiStatsUpdated ? { onCiStatsUpdated: this.#hooks.onCiStatsUpdated } : {}),
			},
		});

		this.#ledger = await this.#engine.snapshotLedger();
		// Seed known PR map without firing spurious refreshes on initial open
		for (const f of Object.values(this.#ledger.flows)) {
			this.#knownPrsByFlow.set(f.flowId, f.prNumber ?? -1);
		}
		this.#syncLiveTimer();
		this.#renderUi();
		this.#hooks.onStateChanged();
		if (startScheduling) this.#scheduleWake(500);
		return this.#engine;
	}

	async #closeEngine(): Promise<void> {
		this.#stopLiveTimer();
		this.#live.clear();
		if (this.#wakeTimer) {
			clearTimeout(this.#wakeTimer);
			this.#wakeTimer = undefined;
		}
		if (!this.#engine) return;
		const closing = this.#engine;
		this.#engine = undefined;
		await closing.close();
		this.#renderUi();
		this.#hooks.onStateChanged();
	}

	#pickDefaultFlowId(ledger: FlowLedgerState, requested?: string): string | undefined {
		if (requested) return requested;
		const flows = Object.values(ledger.flows).sort((a, b) => b.updatedAt - a.updatedAt);
		const active = flows.filter((f) => !TERMINAL_PHASES.has(f.phase));
		return active[0]?.flowId ?? flows[0]?.flowId;
	}

	#registerMessageRenderer(): void {
		this.#pi.registerMessageRenderer(WAKE_MESSAGE_TYPE, (message, options, theme) => {
			const details = message.details as
				| {
						eventId?: string;
						flowId?: string;
						kind?: string;
						phase?: string;
						prNumber?: number;
						attentionKind?: string;
						summary?: string;
				  }
				| undefined;

			const color =
				details?.kind === "done"
					? "success"
					: details?.kind === "error"
						? "error"
						: details?.kind === "attention"
							? "warning"
							: "accent";
			const icon =
				details?.kind === "done"
					? "✓"
					: details?.kind === "error"
						? "✗"
						: details?.kind === "attention"
							? "⚠"
							: "⚡";

			const flowTag = details?.flowId ? ` ${details.flowId}` : "";
			const prTag = details?.prNumber ? ` ${theme.fg("muted", `PR #${details.prNumber}`)}` : "";
			const phaseTag = details?.attentionKind
				? ` ${theme.fg("dim", `(${details.attentionKind})`)}`
				: details?.phase
					? ` ${theme.fg("dim", `[${details.phase}]`)}`
					: "";
			const summaryText = details?.summary ? ` — ${details.summary}` : "";
			const baseHeader = `${theme.fg(color, theme.bold(`${icon} shepherd${flowTag}`))}${prTag}${phaseTag}${summaryText}`;
			const expandHint = theme.fg("dim", " (click to expand)");

			const eventKey = details?.eventId;
			const saved = eventKey ? this.#expandedEventIds.get(eventKey) : undefined;
			const initialExpanded = options.expanded || Boolean(saved);

			return new ExpandableFlowEventCard({
				theme,
				expanded: initialExpanded,
				headerCollapsed: `${theme.fg("dim", "▸")} ${baseHeader}${expandHint}`,
				headerExpanded: `${theme.fg("dim", "▾")} ${baseHeader}`,
				bodyText: String(message.content ?? ""),
				onToggle: (next) => {
					if (eventKey) this.#expandedEventIds.set(eventKey, next);
				},
			});
		});
	}

	#registerTool(): void {
		const PrFlowParams = Type.Object({
			action: StringEnum(["start", "status", "reply", "control", "inspect"] as const, {
				description:
					"start: launch a durable PR delivery flow; status: list active/parked flows with live activity; inspect: detailed flow state, live tool/stream output & recent transcript; reply: answer ask_coordinator or approve/revise a parked gate/human feedback; control: pause, resume, jump phase, or abort.",
			}),
			id: Type.Optional(Type.String({ description: "Flow ID (optional for start/status/inspect; required for reply/control)." })),
			title: Type.Optional(Type.String({ description: "PR title (for action='start')." })),
			task: Type.Optional(Type.String({ description: "Implementation specification / task description (for action='start')." })),
			worktree: Type.Optional(Type.String({ description: "Absolute or project-relative worktree path (for action='start')." })),
			branch: Type.Optional(Type.String({ description: "Git branch name in the worktree (for action='start')." })),
			baseBranch: Type.Optional(Type.String({ description: "Base branch for PR/stack (defaults to config defaultBranch, e.g. 'main')." })),
			repo: Type.Optional(Type.String({ description: "GitHub repo 'owner/name' (defaults to .shepherd.json / .pr-flow.json)." })),
			issue: Type.Optional(Type.Number({ description: "Linked GitHub issue number (optional)." })),
			closesIssue: Type.Optional(
				Type.Boolean({
					description: "Use 'Closes #<issue>' instead of 'Relates to #<issue>' in PR body (default false; set true for single-PR fixes).",
				}),
			),
			startPhase: Type.Optional(
				StringEnum(JUMPABLE_PHASES, {
					description: "Phase to enter at (defaults to 'implement'; e.g. 'simplify' or 'bot_review_loop' for existing branches/PRs).",
				}),
			),
			prNumber: Type.Optional(Type.Number({ description: "Existing PR number when starting/jumping into a post-PR phase." })),
			simplify: Type.Optional(Type.Boolean({ description: "Run local simplify+review loop before opening Draft PR (default true)." })),
			reviewers: Type.Optional(
				Type.Array(Type.String(), {
					description: "Override GitHub reviewers for this PR (for action='start' or action='reply' when approving awaiting_ready_ack).",
				}),
			),
			labels: Type.Optional(Type.Array(Type.String(), { description: "Override GitHub labels for this PR." })),
			message: Type.Optional(Type.String({ description: "Reply text, revision instructions, or custom GitHub reply (for action='reply')." })),
			decision: Type.Optional(
				StringEnum(["approve", "revise", "reply", "ignore", "retry"] as const, {
					description: "Gate decision for action='reply'.",
				}),
			),
			command: Type.Optional(
				StringEnum(["pause", "resume", "jump", "abort"] as const, {
					description: "Control command for action='control'.",
				}),
			),
			phase: Type.Optional(StringEnum(JUMPABLE_PHASES, { description: "Target phase when command='jump'." })),
			note: Type.Optional(Type.String({ description: "Optional guidance carried into a jumped phase." })),
		});

		this.#pi.registerTool({
			name: "pr_flow",
			label: "PR Flow",
			description:
				"Hand off single-PR delivery workflows to shepherd's built-in pi-durable engine (multiple concurrent PRs supported, one per worktree; live status displays directly in the shepherd sidebar and duplicate passive shepherd wakes are automatically suppressed).",
			parameters: PrFlowParams,
			execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => {
				this.#ctx = ctx;
				this.#projectRoot = resolveProjectRoot(ctx.cwd);
				const paths = resolveStoragePaths(this.#projectRoot);

				if (params.action === "status") {
					if (!this.#engine) {
						if (!fs.existsSync(paths.dbPath)) {
							return {
								content: [
									{ type: "text", text: formatStatusReport({ flows: {}, pendingNotifications: [] }, this.#armed, paths.dbPath, this.#live) },
								],
								details: {},
							};
						}
						const tempEng = await this.#ensureOpen(ctx, false);
						try {
							const ledger = await tempEng.snapshotLedger();
							this.#ledger = ledger;
							this.#renderUi();
							if (params.id && ledger.flows[params.id]) {
								const [recent, live] = await Promise.all([
									tempEng.inspectRecentConversation(params.id, 12),
									tempEng.getLiveFlowActivity(params.id),
								]);
								return {
									content: [{ type: "text", text: formatSingleFlowDetail(ledger.flows[params.id]!, recent, live) }],
									details: ledger.flows[params.id]!,
								};
							}
							return {
								content: [{ type: "text", text: formatStatusReport(ledger, this.#armed, paths.dbPath, this.#live) }],
								details: { armed: this.#armed, count: Object.keys(ledger.flows).length },
							};
						} finally {
							if (!this.#armed) await this.#closeEngine();
						}
					}
					await this.#engine.reconcileFaultedFlows();
					const ledger = await this.#engine.snapshotLedger();
					this.#ledger = ledger;
					await this.#refreshLive();
					if (params.id && ledger.flows[params.id]) {
						const [recent, live] = await Promise.all([
							this.#engine.inspectRecentConversation(params.id, 12),
							this.#engine.getLiveFlowActivity(params.id),
						]);
						return {
							content: [{ type: "text", text: formatSingleFlowDetail(ledger.flows[params.id]!, recent, live) }],
							details: ledger.flows[params.id]!,
						};
					}
					return {
						content: [{ type: "text", text: formatStatusReport(ledger, this.#armed, paths.dbPath, this.#live) }],
						details: { armed: this.#armed, count: Object.keys(ledger.flows).length },
					};
				}

				if (params.action === "inspect") {
					const eng = await this.#ensureOpen(ctx, this.#armed);
					const ledger = await eng.snapshotLedger();
					const flowId = this.#pickDefaultFlowId(ledger, params.id);
					if (!flowId || !ledger.flows[flowId]) {
						throw new Error(params.id ? `Unknown flow "${params.id}"` : "No flows found to inspect");
					}
					const [recent, live] = await Promise.all([
						eng.inspectRecentConversation(flowId, 20),
						eng.getLiveFlowActivity(flowId),
					]);
					return {
						content: [{ type: "text", text: formatSingleFlowDetail(ledger.flows[flowId]!, recent, live) }],
						details: ledger.flows[flowId]!,
					};
				}

				if (params.action === "start") {
					if (!params.branch) throw new Error("action='start' requires 'branch'");
					if (!params.worktree) throw new Error("action='start' requires 'worktree'");
					const startPhase: JumpablePhase = params.startPhase ?? "implement";
					if (startPhase === "implement" && !params.task) {
						throw new Error("action='start' with startPhase='implement' requires 'task'");
					}

					const cfg = loadProjectFlowConfig(this.#projectRoot);
					const repo = params.repo?.trim() || cfg.repo;
					if (!repo) {
						throw new Error("Missing GitHub repo: pass 'repo' or configure .shepherd.json / .pr-flow.json");
					}

					const absWorktree = path.isAbsolute(params.worktree)
						? params.worktree
						: path.resolve(this.#projectRoot, params.worktree);
					if (!fs.existsSync(absWorktree)) {
						throw new Error(`Worktree path does not exist: ${absWorktree}`);
					}

					const merged = applyFlowOverrides(cfg, {
						reviewers: params.reviewers,
						labels: params.labels,
						simplify: params.simplify,
					});

					const flowId = params.id?.trim() || slugifyFlowId(params.branch, params.issue);
					const input: PRDeliveryInput = {
						flowId,
						title: params.title?.trim() || `${params.branch}`,
						task: params.task?.trim() || params.title?.trim() || `Deliver PR for ${params.branch}`,
						worktree: absWorktree,
						branch: params.branch.trim(),
						baseBranch: params.baseBranch?.trim() || cfg.defaultBranch,
						defaultBranch: cfg.defaultBranch,
						repo,
						projectRoot: this.#projectRoot,
						...(params.issue !== undefined ? { issueNumber: params.issue } : {}),
						...(params.closesIssue !== undefined ? { closesIssue: params.closesIssue } : {}),
						startPhase,
						...(params.prNumber !== undefined ? { prNumber: params.prNumber } : {}),
						simplify: merged.simplify,
						maxReviewRounds: merged.maxReviewRounds,
						maxBotFixRounds: cfg.maxBotFixRounds,
						maxTurnsPerStep: cfg.maxTurnsPerStep,
						pollActiveMs: cfg.pollActiveMs,
						pollQuietMs: cfg.pollQuietMs,
						models: merged.models,
						prConfig: merged.pr,
						ignoreChecks: cfg.ignoreChecks,
						hooks: cfg.hooks,
					};

					this.#persistArmed(true);
					const eng = await this.#ensureOpen(ctx, true);
					const record = await eng.startFlow(input);
					this.#syncLiveTimer();
					this.#hooks.onStateChanged();
					return {
						content: [
							{
								type: "text",
								text: [
									`Started durable PR flow "${record.flowId}" (task #${record.taskId}) at phase \`${record.phase}\`.`,
									`Worktree: ${record.worktree} | Branch: ${record.branch} -> ${record.baseBranch}`,
									`Live progress shows in the shepherd sidebar & above-editor widget (or /shepherd watch ${record.flowId}). Return control — you'll wake on escalations, the Ready-for-Review gate, substantial human feedback, or merge.`,
								].join("\n"),
							},
						],
						details: record,
					};
				}

				if (params.action === "reply") {
					if (!params.id) throw new Error("action='reply' requires 'id'");
					this.#persistArmed(true);
					const eng = await this.#ensureOpen(ctx, true);
					const msg = await eng.replyFlow({
						flowId: params.id,
						message: params.message,
						decision: params.decision,
						reviewers: params.reviewers,
					});
					return { content: [{ type: "text", text: `[shepherd:${params.id}] ${msg}` }], details: { ok: true } };
				}

				if (params.action === "control") {
					if (!params.id || !params.command) {
						throw new Error("action='control' requires 'id' and 'command'");
					}
					const eng = await this.#ensureOpen(
						ctx,
						this.#armed || params.command === "resume" || params.command === "jump",
					);
					if (params.command === "resume" || params.command === "jump") {
						this.#persistArmed(true);
					}
					const msg = await eng.controlFlow({
						flowId: params.id,
						command: params.command,
						phase: params.phase,
						prNumber: params.prNumber,
						note: params.note,
					});
					return { content: [{ type: "text", text: `[shepherd:${params.id}] ${msg}` }], details: { ok: true } };
				}

				throw new Error(`Unsupported pr_flow action: ${String(params.action)}`);
			},
		});
	}
}
