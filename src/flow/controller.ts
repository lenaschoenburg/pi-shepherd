/**
 * Unified FlowController integrating the in-process `@earendil-works/pi-durable`
 * PR delivery engine directly into `pi-shepherd`.
 *
 * Exposes:
 *   - `getActiveFlowViews()` -> projected into shepherd's `[stacks]` & `[epic]` sidebar
 *   - `getOwnedPrKeys()`  -> suppresses duplicate passive shepherd wakes on flow-owned PRs
 *   - `executeFlowAction()`  -> backs the unified `shepherd` tool (`start`, `inspect`, `reply`, `control`, `status`)
 *   - `/shepherd watch [id]` live-tail overlay + custom `shepherd-flow-event` message renderer
 */

import fs from "node:fs";
import path from "node:path";
import { prDetails } from "../pr-status.ts";
import { prKey, type CiTimingStats, type PrSummary } from "../types.ts";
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
	wrapTextWithAnsi,
	matchesKey,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import {
	applyFlowOverrides,
	loadProjectFlowConfig,
	isSoleFlowRunner,
	hasExistingFlowStore,
	hasLiveRunner,
	migrateLegacyFlowStoreIfNeeded,
	resolveProjectRoot,
	resolveStoragePaths,
} from "./config.ts";
import { chooseAction } from "./action-ui.ts";
import type { ActionMenu } from "./actions.ts";
import { deskSelection } from "../desk.ts";
import type { DeskRequest } from "../../roam/model.ts";
import { formatGitHubReply } from "./github.ts";
import { bridgePiModelRegistry, type PiModelRegistryLike } from "./models-bridge.ts";
import {
	type DeliverySession,
	type FlowLedgerState,
	type FlowSummaryRecord,
	type JumpablePhase,
	type PRDeliveryInput,
} from "./types.ts";
import {
	PrFlowEngine,
	formatStepCostBreakdown,
	type HungToolAlert,
	type LiveFlowActivity,
} from "./engine.ts";

const ARMED_ENTRY_TYPE = "shepherd-flow-armed";
const LEGACY_ARMED_ENTRY_TYPE = "pr-flow-armed";
const WAKE_MESSAGE_TYPE = "shepherd-flow-event";
const LEGACY_WAKE_MESSAGE_TYPE = "pr-flow-event";
const LIVE_REFRESH_MS = 1_500;

export interface ShepherdFlowActionParams {
	action: "start" | "inspect" | "reply" | "control" | "status";
	flowId?: string;
	title?: string;
	task?: string;
	worktree?: string;
	branch?: string;
	baseBranch?: string;
	repo?: string;
	issue?: number;
	closesIssue?: boolean;
	startPhase?: JumpablePhase;
	prNumber?: number;
	simplify?: boolean;
	reviewers?: string[];
	labels?: string[];
	message?: string;
	decision?: "approve" | "revise" | "reply" | "ignore" | "retry";
	command?: "pause" | "resume" | "jump" | "abort";
	phase?: JumpablePhase;
	note?: string;
}

export interface ActiveFlowView {
	deliverySession?: string;
	deliveryFolder?: string;
	flowId: string;
	repo: string;
	pendingCi: boolean;
	observed?: FlowSummaryRecord["observed"];
	reviewState?: FlowSummaryRecord["reviewState"];
	ciWaitAttempt?: number;
	title: string;
	branch: string;
	baseBranch: string;
	prNumber?: number;
	prUrl?: string;
	issueNumber?: number;
	phase: string;
	state: "working" | "waiting" | "attention" | "paused";
	badgeText: string;
	hasDraftReply?: boolean;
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
	orderedFlowIds: () => string[];
	getCiStats?: () => CiTimingStats;
	onPrPolled?: (pr: PrSummary) => void;
	getPr?: (flow: FlowSummaryRecord) => PrSummary | undefined;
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

function attentionLabel(kind: string): string {
	switch (kind) {
		case "ready_for_human_gate": return "Ready";
		case "ask_coordinator": return "Question";
		case "human_feedback": return "Feedback";
		case "stuck_or_failed": return "Stuck";
		default: return kind.replaceAll("_", " ");
	}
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
			return phase.replaceAll("_", " ");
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
			badgeText = attentionLabel(f.pendingAttention.kind);
			detail = f.pendingAttention.summary.replace(/\s+/g, " ").trim().slice(0, 90);
		} else if (f.phase === "paused") {
			state = "paused";
			badgeText = "paused";
		} else if (f.waitingForLocalSlot) {
			state = "waiting";
			badgeText = "queued for build";
			detail = f.statusLine;
		} else if (f.nativeStep || f.activeConversationId !== undefined) {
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
			deliverySession: f.native?.session, deliveryFolder: f.native && f.worktree,
			flowId: f.flowId,
			repo: f.repo,
			observed: f.observed,
			reviewState: f.reviewState,
			ciWaitAttempt: f.ciWaitAttempt,
			pendingCi: (f.phase === "bot_review_loop" || f.phase === "human_review_loop") && f.pendingCi === true,
			title: f.title,
			branch: f.branch,
			baseBranch: f.baseBranch,
			prNumber: f.prNumber,
			prUrl: f.prUrl,
			issueNumber: f.issueNumber,
			phase: f.phase,
			state,
			badgeText,
			hasDraftReply: Boolean(f.pendingAttention?.draftReply),
			detail,
			turns: live?.turns,
			costUsd,
			stepStartedAt: f.stepStartedAt,
		});
	}

	return views;
}

function humanSummary(text: string): string {
	return text.replace(/^\s*(?:[A-Z_]+_VERDICT|TRIAGE_CLASSIFICATION|PR_DESCRIPTION_STATUS):.*$/gm, "").trim();
}

function formatFlowLine(f: FlowSummaryRecord, live?: LiveFlowActivity, pr?: PrSummary): string {
	const prTag = f.prNumber ? `PR #${f.prNumber}` : f.branch;
	const attention = f.pendingAttention ? ` ⚠ ${attentionLabel(f.pendingAttention.kind)}` : "";
	const costVal = f.totalCostUsd + (live?.liveCostUsd ?? 0);
	const cost = costVal > 0 ? ` ($${costVal.toFixed(2)})` : "";
	const liveBits = live
		? ` [t${live.turns} · ${formatDuration(Date.now() - (f.stepStartedAt ?? f.updatedAt))} · ${live.summary}]`
		: "";
	const status = pr && f.phase === "human_review_loop" ? pr.title : humanSummary(f.statusLine);
	return `• ${prTag} [${humanPhaseLabel(f.phase)}]${attention}${cost} — ${status}${liveBits} (${f.flowId})`;
}

function formatStatusReport(
	ledger: FlowLedgerState,
	armed: boolean,
	dbPath: string,
	liveMap: ReadonlyMap<string, LiveFlowActivity>,
	getPr?: FlowHostHooks["getPr"],
): string {
	const flows = Object.values(ledger.flows).sort((a, b) => b.updatedAt - a.updatedAt);
	const active = flows.filter((f) => !TERMINAL_PHASES.has(f.phase));
	const finished = flows.filter((f) => TERMINAL_PHASES.has(f.phase)).slice(0, 5);

	const lines = [
		`Shepherd flows: ${armed ? "on (in-process)" : "off"} | active: ${active.length} | store: ${dbPath}`,
		"",
	];

	if (active.length === 0) {
		lines.push("No active PR flows.");
	} else {
		lines.push(`Active flows (${active.length}) — tip: run /shepherd watch [id] for live streaming view:`);
		for (const f of active) {
			const live = liveMap.get(f.flowId);
			const pr = getPr?.(f);
			lines.push(formatFlowLine(f, live, pr));
			if (pr) lines.push(...prDetails(pr, f.phase === "human_review_loop" ? f.statusLine : undefined).map(line => `    ${line}`));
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

	const activeWorktrees = new Set(active.map((f) => path.resolve(f.worktree)));
	const staleWorktrees = Array.from(
		new Set(
			flows
				.filter((f) => f.phase === "done" && f.worktree && !activeWorktrees.has(path.resolve(f.worktree)))
				.map((f) => f.worktree)
				.filter((wt) => {
					try {
						// Linked git worktrees always have a `.git` file (main clones have a `.git` directory)
						return fs.statSync(wt).isDirectory() && fs.statSync(path.join(wt, ".git")).isFile();
					} catch {
						return false;
					}
				}),
		),
	);
	if (staleWorktrees.length > 0) {
		const sample = staleWorktrees.slice(0, 3).map((wt) => path.basename(wt)).join(", ");
		const extra = staleWorktrees.length > 3 ? ` (+${staleWorktrees.length - 3} more)` : "";
		lines.push("", `Stale merged worktrees (${staleWorktrees.length}): ${sample}${extra} — safe to \`git worktree remove\``);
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
		f.native ? `PR session: ${f.native.session} · follow work and usage in Roam` : "",
		`Title: ${f.title}`,
		`Phase: ${f.phase}${elapsed} — ${f.statusLine}`,
		`Repo: ${f.repo} | Branch: ${f.branch} -> ${f.baseBranch}`,
		`Worktree: ${f.worktree}`,
		f.issueNumber ? `Issue: #${f.issueNumber}` : "",
		f.prNumber ? `PR: #${f.prNumber} (${f.prUrl ?? ""})` : "",
		`Rounds: simplify/review=${f.reviewRound}, bot-fix=${f.botFixRound}` + (f.native ? "" : ` | Cost: $${costVal.toFixed(2)}${breakdown ? ` (${breakdown})` : ""}`),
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

interface WatchSnapshot {
	pr?: PrSummary;
	menu?: ActionMenu;
	flow?: FlowSummaryRecord;
	live?: LiveFlowActivity;
	transcript: string[];
	progress: string[];
}

export class FlowWatchOverlay implements Component {
	readonly #tui: TUI;
	readonly #theme: Theme;
	readonly #done: (result: string | ActionMenu) => void;
	readonly #ids: string[];
	readonly #loadSnapshot: (id: string) => Promise<WatchSnapshot>;
	#index: number;
	#snapshot?: WatchSnapshot;
	#scrollTop = 0;
	#maxScroll = 0;
	#follow = true;
	#error?: string;
	#timer?: ReturnType<typeof setInterval>;
	#disposed = false;
	#loading = false;

	constructor(
		tui: TUI,
		theme: Theme,
		flowId: string,
		ids: string[],
		loadSnapshot: (id: string) => Promise<WatchSnapshot>,
		done: (result: string | ActionMenu) => void,
	) {
		this.#tui = tui;
		this.#theme = theme;
		this.#ids = ids.includes(flowId) ? ids : [flowId, ...ids];
		this.#index = this.#ids.indexOf(flowId);
		this.#loadSnapshot = loadSnapshot;
		this.#done = done;
		void this.#refresh();
		this.#timer = setInterval(() => void this.#refresh(), 1_000);
	}

	async #refresh(): Promise<void> {
		if (this.#disposed || this.#loading) return;
		this.#loading = true;
		const id = this.#ids[this.#index]!;
		try {
			const snap = await this.#loadSnapshot(id);
			if (this.#disposed || id !== this.#ids[this.#index]) return;
			if (!this.#snapshot || snap.flow?.phase !== this.#snapshot?.flow?.phase || snap.live?.conversationId !== this.#snapshot?.live?.conversationId ||
				snap.flow?.pendingAttention?.id !== this.#snapshot?.flow?.pendingAttention?.id) {
				this.#scrollTop = 0;
				this.#follow = Boolean(snap.live && !snap.flow?.pendingAttention);
			}
			this.#snapshot = snap;
			this.#error = snap.flow || snap.pr ? undefined : "Flow no longer available";
		} catch {
			this.#error = "Refresh failed · r retry";
		} finally {
			this.#loading = false;
			if (!this.#disposed) {
				if (id !== this.#ids[this.#index]) void this.#refresh();
				else this.#tui.requestRender();
			}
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
		if (this.#disposed) return;
		if (matchesKey(data, "enter") && this.#snapshot?.menu && !this.#error) {
			this.dispose();
			this.#done(this.#snapshot.menu);
			return;
		}
		if (matchesKey(data, "escape") || data === "q" || data === "Q" || matchesKey(data, "ctrl+c")) {
			this.dispose();
			this.#done(this.#ids[this.#index]!);
			return;
		}
		if (this.#ids.length > 1 && (data === "[" || data === "]")) {
			this.#index = (this.#index + (data === "[" ? -1 : 1) + this.#ids.length) % this.#ids.length;
			this.#snapshot = undefined;
			this.#error = undefined;
			void this.#refresh();
		} else if (matchesKey(data, "up") || data === "k") {
			this.#follow = false;
			this.#scrollTop = Math.max(0, this.#scrollTop - 1);
		} else if (matchesKey(data, "down") || data === "j") {
			this.#follow = false;
			this.#scrollTop = Math.min(this.#maxScroll, this.#scrollTop + 1);
		} else if (matchesKey(data, "end")) this.#follow = true;
		else if (data === "r" || data === "R") void this.#refresh();
		else return;
		this.#tui.requestRender();
	}

	render(width: number): string[] {
		if (width < 6) return [];
		const w = width;
		const inner = w - 4;
		const t = this.#theme;
		const border = (s: string) => t.fg("accent", s);
		const snap = this.#snapshot;
		const f = snap?.flow;
		const live = snap?.live;
		const height = Math.floor(this.#tui.terminal.rows * 0.82);
		const lines: string[] = [];
		const pr = snap?.pr;
		const headerTitle = pr && !f ? ` ${pr.repo}#${pr.number} · Watched PR · read only ` :
			` ${this.#index + 1}/${this.#ids.length} ${f?.repo ?? ""}${f?.prNumber ? `#${f.prNumber}` : ""} ${this.#ids[this.#index]} `;
		const topRuleLen = Math.max(0, w - 2 - visibleWidth(headerTitle));
		lines.push(
			border("╭") +
				t.bold(t.fg("accent", truncateToWidth(headerTitle, w - 2))) +
				border("─".repeat(topRuleLen) + "╮"),
		);

		const pin = (text: string) => lines.push(padBoxLine(text, inner, border));
		if (this.#error) pin(t.fg("warning", this.#error));
		else if (!snap) pin(t.fg("dim", "Loading…"));
		else {
			const body: string[] = [];
			const heading = (label: string) => t.bold(t.fg("accent", label));
			const attention = f?.pendingAttention;
			pin(t.bold(pr?.title || f?.title || ""));
			if (f) {
				const cost = f.totalCostUsd + (live?.liveCostUsd ?? 0);
				const elapsed = live && f.stepStartedAt ? ` · ${formatDuration(Date.now() - f.stepStartedAt)}` : "";
				const step = attention?.kind === "ask_coordinator" ? "Agent question" : humanPhaseLabel(f.phase);
				pin(`${t.fg(attention ? "warning" : "accent", step.replace(/^./, c => c.toUpperCase()))} · $${cost.toFixed(2)}${elapsed}`);
				if (live && !attention) {
					pin(`Turn ${live.turns} · ${live.state} · ${live.summary}`);
					if (live.toolOutputTail || live.streamingSnippet) pin(t.fg("muted", live.toolOutputTail || live.streamingSnippet!));
					if (snap.progress.length) pin(snap.progress.join(" · "));
				} else if (attention || !pr || f.phase !== "human_review_loop") {
					body.push(attention?.question ?? attention?.summary ?? f.statusLine);
				}
				if (!live || attention) body.push(...snap.progress);
				if (attention?.draftReply) body.push(heading("Staged reply · not posted"), formatGitHubReply(attention.draftReply));
			}
			if (pr) {
				body.push(heading(pr.inMergeQueue ? "Merge queue & PR status" : "PR status"));
				for (const line of prDetails(pr, f?.phase === "human_review_loop" && !attention ? f.statusLine : undefined)) {
					body.push(line.includes("⚠") || line.startsWith("Failing:") ? t.fg("warning", line) : line);
				}
			}
			if (f) {
				if (!pr) body.push(`${f.branch} → ${f.baseBranch}`);
				const costs = formatStepCostBreakdown(f.stepCosts);
				if (costs) {
					body.push(heading("Step costs"));
					let row = "";
					for (const step of costs.replaceAll("_", " ").split(" · ")) {
						if (row && visibleWidth(`${row} · ${step}`) > inner) {
							body.push(row);
							row = "";
						}
						row += `${row ? " · " : ""}${step}`;
					}
					body.push(row);
				}
				if (f.lastSummary && f.lastSummary !== attention?.summary) body.push(heading("Last agent summary"), humanSummary(f.lastSummary));
				if (f.lastDiffStat) {
					const files = f.lastDiffStat.trim().split("\n");
					const total = /files? changed/.test(files.at(-1)!) ? files.pop() : undefined;
					body.push(heading(`Diff stat${total ? ` · ${total.trim()}` : ""}`), ...files.map(s => truncateToWidth(s, inner, "…")));
				}
				body.push(t.fg("muted", `Worktree: ${f.worktree}`), heading("Recent activity"));
				for (const line of snap.transcript) {
					const text = humanSummary(line);
					if (text) body.push(line.startsWith("  <-") ? t.fg("muted", text) : text);
				}
				if (!snap.transcript.length) body.push(t.fg("dim", "No recorded activity."));
			}
			const wrapped = body.flatMap(s => wrapTextWithAnsi(s, inner));
			const available = Math.max(1, height - lines.length - 1);
			this.#maxScroll = Math.max(0, wrapped.length - available);
			this.#scrollTop = this.#follow ? this.#maxScroll : Math.min(this.#scrollTop, this.#maxScroll);
			for (const line of wrapped.slice(this.#scrollTop, this.#scrollTop + available)) pin(line);
		}

		const actions = snap?.menu && !this.#error ? "Enter actions · " : "";
		const switchHint = this.#ids.length > 1 ? "[ ] switch · " : "";
		const footer = ` ${actions}Esc back · ${switchHint}↑↓ scroll${f ? ` · End ${this.#follow ? "following" : "follow"} · r refresh` : ""} `;
		const botRuleLen = Math.max(0, w - 2 - visibleWidth(footer));
		lines.push(border("╰") + t.fg("dim", truncateToWidth(footer, w - 2)) + border("─".repeat(botRuleLen) + "╯"));
		return lines.length > height ? [...lines.slice(0, Math.max(0, height - 1)), lines.at(-1)!] : lines;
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

	render(width: number): readonly string[] {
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
	}

	getFlowIds(): string[] {
		return Object.keys(this.#ledger.flows);
	}

	getActiveFlowViews(): ActiveFlowView[] {
		return buildActiveFlowViews(this.#ledger, this.#live);
	}

	// A paused project still owns its worktrees across service restarts.
	async restoreReservations(ctx: ExtensionContext) {
		await this.#openIfActiveFlows(ctx, false);
		await this.#closeEngine();
	}

	deliveryOwners() {
		return Object.values(this.#ledger.flows).filter(f => !TERMINAL_PHASES.has(f.phase)).map(f => ({
			worktree: f.worktree, repo: f.repo, number: f.prNumber, branch: f.branch, id: f.flowId,
		}));
	}

	nativeJobs(coordinator: string) {
		return this.ownsRunner ? Object.values(this.#ledger.flows).flatMap(f =>
			f.native?.coordinator === coordinator && f.nativeStep && !TERMINAL_PHASES.has(f.phase)
				? [{ session: f.native.session, ticket: f.nativeStep.ticket, flowId: f.flowId }] : []) : [];
	}

	async nativeRequest(coordinator: string, request: import("./native.ts").NativeRequest) {
		const eng = this.#engine;
		if (!eng || !this.ownsRunner) throw new Error("Delivery runner unavailable");
		return eng.nativeRequest(coordinator, request, () => this.ownsRunner && eng === this.#engine);
	}

	async deskMenu(id: string): Promise<ActionMenu | undefined> {
		const eng = this.#engine;
		if (!eng || !this.ownsRunner) return;
		const flow = this.#ledger.flows[id];
		if (flow) return eng.inspectMenu(flow);
	}

	async submitDeskAction(request: DeskRequest, current: () => boolean): Promise<void> {
		const eng = this.#engine;
		const menu = await this.deskMenu(request.id);
		if (!eng || !menu) throw new Error("Gate changed");
		await eng.submitAction(menu, deskSelection(menu, request), () => current() && this.ownsRunner && eng === this.#engine);
	}

	get managedElsewhere(): boolean {
		return !this.#engine && hasLiveRunner(this.#projectRoot, true);
	}

	get canCollect(): boolean {
		return !!this.#engine || !hasLiveRunner(this.#projectRoot);
	}

	getOwnedPrKeys(): Set<string> {
		const owned = new Set<string>();
		for (const f of Object.values(this.#ledger.flows)) {
			if (!TERMINAL_PHASES.has(f.phase) && f.prNumber !== undefined) {
				owned.add(prKey(f.repo, f.prNumber));
			}
		}
		return owned;
	}

	get ownsRunner(): boolean {
		return this.#armed && !!this.#engine;
	}

	/** True when this armed session owns passive PR dispatch and auto-nap leadership eligibility for this project. */
	get canDispatchWatch(): boolean {
		return this.#armed && !this.managedElsewhere;
	}

	/** True when this session is armed and not shadowing another session's runner for the same project. */
	get canLeadAutoNap(): boolean {
		return this.#armed && !this.managedElsewhere;
	}

	get ownsAutoNap(): boolean {
		return this.ownsRunner && isSoleFlowRunner(this.#projectRoot);
	}

	resumeScheduling(): void {
		if (this.#armed) this.#engine?.resumeScheduling();
	}

	async setRunnerArmed(ctx: ExtensionContext, next: boolean): Promise<void> {
		this.#ctx = ctx;
		this.#projectRoot = resolveProjectRoot(ctx.cwd);
		if (next) {
			await this.#openIfActiveFlows(ctx, true);
		} else if (this.#engine && Object.values((await this.#engine.snapshotLedger()).flows).some(f => f.native && !TERMINAL_PHASES.has(f.phase) && f.phase !== "paused")) {
			throw new Error("Pause active PR deliveries before disarming their runner");
		}
		this.#persistArmed(next);
		if (!next) await this.#closeEngine();
	}

	async openWatchOverlay(ctx: ExtensionCommandContext, requestedId?: string): Promise<string | undefined> {
		this.#ctx = ctx;
		this.#projectRoot = resolveProjectRoot(ctx.cwd);
		if (this.managedElsewhere) {
			ctx.ui.notify("Flows managed in another session", "info");
			return;
		}
		const hadEngine = Boolean(this.#engine);
		const eng = await this.#ensureOpen(ctx, false);
		const ledger = await eng.snapshotLedger();
		this.#ledger = ledger;
		const ids = this.#hooks.orderedFlowIds();
		const flowId = requestedId ?? ids[0] ?? this.#pickDefaultFlowId(ledger);
		if (!flowId || !ledger.flows[flowId]) {
			ctx.ui.notify(requestedId ? `Unknown flow "${requestedId}"` : "No active or recent flows to watch.", "warning");
			if (!hadEngine && (!this.#armed || this.#canCloseIdleEngine())) await this.#closeEngine();
			return;
		}
		if (ctx.hasUI) {
			try {
				const ownsRunner = () => this.ownsRunner && this.#engine === eng;
				const load = async (id: string): Promise<WatchSnapshot> => {
					const flow = (await eng.snapshotLedger()).flows[id];
					const [live, transcript, details] = await Promise.all([
						eng.getLiveFlowActivity(id), eng.inspectRecentConversation(id, 30),
						flow ? eng.inspectProgress(flow, ownsRunner()) : { progress: [] },
					]);
					return { flow, pr: flow && this.#hooks.getPr?.(flow), live, transcript, ...details };
				};
				let current = flowId;
				while (this.#engine === eng) {
					const result = await ctx.ui.custom<string | ActionMenu>(
						(tui, theme, _kb, done) => new FlowWatchOverlay(tui, theme, current, ids, load, done),
						{ overlay: true, overlayOptions: { anchor: "center", width: "88%", maxHeight: "82%" } },
					);
					if (typeof result === "string") return result;
					current = result.flowId;
					if (!ownsRunner()) continue;
					try {
						const selection = await chooseAction(ctx.ui, result);
						if (!selection) continue;
						await eng.submitAction(result, selection, ownsRunner);
						ctx.ui.notify(`${current}: ${selection.action} request delivered`, "info");
					} catch (err) {
						ctx.ui.notify(err instanceof Error ? err.message : String(err), "warning");
					}
				}
				return current;
			} finally {
				if (!hadEngine && (!this.#armed || this.#canCloseIdleEngine())) await this.#closeEngine();
			}
		} else {
			const [live, transcript] = await Promise.all([
				eng.getLiveFlowActivity(flowId),
				eng.inspectRecentConversation(flowId, 20),
			]);
			ctx.ui.notify(formatSingleFlowDetail(ledger.flows[flowId]!, transcript, live), "info");
		}
		if (!hadEngine && (!this.#armed || this.#canCloseIdleEngine())) await this.#closeEngine();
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
				await this.#openIfActiveFlows(ctx, true);
			} catch (err) {
				this.#armed = false;
				if (ctx.hasUI) {
					ctx.ui.notify(
						`shepherd flows stayed off: ${err instanceof Error ? err.message : String(err)}`,
						"warning",
					);
				}
			}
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
			if (
				entry.type === "custom" &&
				(entry.customType === ARMED_ENTRY_TYPE || entry.customType === LEGACY_ARMED_ENTRY_TYPE)
			) {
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
			ctx.ui.notify(`⚠ shepherd ${flow.flowId} (${prTag}): ${summary}`, "warning");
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
				`[shepherd:hung-tool] Flow '${flow.flowId}' (${prTag}, phase=${flow.phase}) has had tool \`${alert.toolName}${cmdTag}\` open for ${elapsed} with no new output for ${idle} (alert #${alert.alertCount}).${tailLine}`,
				`Inspect with shepherd({ action: "inspect", flowId: "${flow.flowId}" }), or intervene with shepherd({ action: "control", flowId: "${flow.flowId}", command: "pause" | "jump" | "abort" }) if the test JVM/build is deadlocked.`,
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

	async #maybeDispatchWake(): Promise<void> {
		if (!this.#armed || !this.#engine || !this.#ctx || this.#agentBusy) return;
		if (!this.#ctx.isIdle() || this.#ctx.hasPendingMessages()) return;
		if (this.#hooks.isWakeReserved(this.#ctx)) {
			this.#scheduleWake(2_500);
			return;
		}

		const next = await this.#engine.takeNextUndeliveredNotification();
		if (!next) {
			if (this.#canCloseIdleEngine()) await this.#closeEngine();
			return;
		}

		this.#hooks.reserveWake(this.#ctx);
		this.#agentBusy = true;

		const flow = this.#ledger.flows[next.flowId];
		const firstLine = next.message.replace(/^\[(?:shepherd|pr-flow):[^\]]+\]\s*/, "").trim().split("\n")[0] ?? "";
		const attention = flow?.pendingAttention?.id === next.id ? flow.pendingAttention : undefined;
		const summary = truncateToWidth((attention?.summary ?? firstLine).replace(/https?:\/\/\S+/g, "")
			.replace(/\(\)/g, "").replace(/\s+/g, " ").trim(), 140);

		this.#pi.sendMessage(
			{
				customType: WAKE_MESSAGE_TYPE,
				content: [
					`Shepherd Flow Event (id=${next.id}, flow=${next.flowId}, kind=${next.kind}${flow?.prNumber ? `, pr=#${flow.prNumber}` : ""}${flow?.phase ? `, phase=${flow.phase}` : ""}):`,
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
					attentionKind: attention?.kind,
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

	#canCloseIdleEngine(): boolean {
		const hasActive = Object.values(this.#ledger.flows).some((f) => !TERMINAL_PHASES.has(f.phase));
		const hasUndelivered = this.#ledger.pendingNotifications.some((n) => n.deliveredAt === undefined);
		return !hasActive && !hasUndelivered;
	}

	/**
	 * Lazily open the SQLite flow engine only when this project has an existing flow DB
	 * with active (non-terminal) flows or undelivered notifications. Watch-only projects
	 * release `.flows.lock` immediately while staying armed for passive PR polling and
	 * on-demand `action: "start"`.
	 */
	async #openIfActiveFlows(ctx: ExtensionContext, startScheduling: boolean): Promise<void> {
		this.#ctx = ctx;
		this.#projectRoot = resolveProjectRoot(ctx.cwd);
		if (this.#engine) {
			if (startScheduling) this.#engine.resumeScheduling();
			return;
		}
		if (!hasExistingFlowStore(this.#projectRoot)) return;
		await this.#ensureOpen(ctx, startScheduling);
		if (this.#canCloseIdleEngine()) {
			await this.#closeEngine();
		}
	}

	async #ensureOpen(ctx: ExtensionContext, startScheduling: boolean): Promise<PrFlowEngine> {
		this.#ctx = ctx;
		this.#projectRoot = resolveProjectRoot(ctx.cwd);
		if (this.#engine) {
			if (startScheduling) this.#engine.resumeScheduling();
			return this.#engine;
		}

		migrateLegacyFlowStoreIfNeeded(this.#projectRoot);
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
					this.#hooks.onStateChanged();
					if (ledger.pendingNotifications.some((n) => n.deliveredAt === undefined)) {
						this.#scheduleWake(300);
					}
				},
				onReportError: (msg) => {
					if (this.#ctx?.hasUI) this.#ctx.ui.notify(`shepherd: ${msg}`, "warning");
				},
				...(this.#hooks.getCiStats ? { getCiStats: this.#hooks.getCiStats } : {}),
				onPrPolled: this.#hooks.onPrPolled,
			},
		});

		this.#ledger = await this.#engine.snapshotLedger();
		// Seed known PR map without firing spurious refreshes on initial open
		for (const f of Object.values(this.#ledger.flows)) {
			this.#knownPrsByFlow.set(f.flowId, f.prNumber ?? -1);
		}
		this.#syncLiveTimer();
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
		this.#hooks.onStateChanged();
	}

	#pickDefaultFlowId(ledger: FlowLedgerState, requested?: string): string | undefined {
		if (requested) return requested;
		const flows = Object.values(ledger.flows).sort((a, b) => b.updatedAt - a.updatedAt);
		const active = flows.filter((f) => !TERMINAL_PHASES.has(f.phase));
		return active[0]?.flowId ?? flows[0]?.flowId;
	}

	#registerMessageRenderer(): void {
		const renderCard = (
			message: { content?: unknown; details?: unknown },
			options: { expanded: boolean; keyHint: (key: "app.tools.expand", description: string) => string },
			theme: Theme,
		) => {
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

			const tag = details?.prNumber ? `#${details.prNumber}` : details?.flowId ?? "Shepherd";
			const label = details?.attentionKind ? attentionLabel(details.attentionKind)
				: details?.phase ? humanPhaseLabel(details.phase) : "";
			const summary = details?.summary ? ` — ${truncateToWidth(details.summary, 70)}` : "";
			const baseHeader = `${theme.fg(color, theme.bold(`${icon} ${tag} ${label}`))}${summary}`;
			const hint = options.keyHint("app.tools.expand", "to expand");
			const expandHint = hint ? theme.fg("dim", ` (${hint})`) : "";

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
		};
		this.#pi.registerMessageRenderer(WAKE_MESSAGE_TYPE, renderCard);
		this.#pi.registerMessageRenderer(LEGACY_WAKE_MESSAGE_TYPE, renderCard);
	}

	/** Return a formatted flows status block for unified `shepherd status`, or null when empty & unarmed. */
	async getFlowsStatusSection(ctx: ExtensionContext): Promise<string | null> {
		try {
			const report = await this.executeFlowAction({ action: "status" }, ctx);
			if (!this.#armed && !Object.keys(this.#ledger.flows).length) return null;
			return report.content[0]!.text;
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			return message.includes("already active")
				? "Flows: flow runner active in another session"
				: `Flows unavailable: ${message}`;
		}
	}

	/** Execute durable PR delivery actions (`start`, `inspect`, `reply`, `control`, `status`) for the unified `shepherd` tool. */
	async executeFlowAction(
		params: ShepherdFlowActionParams,
		ctx: ExtensionContext,
		native?: DeliverySession,
	): Promise<{ content: Array<{ type: "text"; text: string }>; details: unknown }> {
		this.#ctx = ctx;
		this.#projectRoot = resolveProjectRoot(ctx.cwd);
		migrateLegacyFlowStoreIfNeeded(this.#projectRoot);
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
					if (params.flowId && ledger.flows[params.flowId]) {
						const [recent, live] = await Promise.all([
							tempEng.inspectRecentConversation(params.flowId, 12),
							tempEng.getLiveFlowActivity(params.flowId),
						]);
						return {
							content: [{ type: "text", text: formatSingleFlowDetail(ledger.flows[params.flowId]!, recent, live) }],
							details: ledger.flows[params.flowId]!,
						};
					}
					return {
						content: [{ type: "text", text: formatStatusReport(ledger, this.#armed, paths.dbPath, this.#live, this.#hooks.getPr) }],
						details: { armed: this.#armed, count: Object.keys(ledger.flows).length },
					};
				} finally {
					if (!this.#armed || this.#canCloseIdleEngine()) await this.#closeEngine();
				}
			}
			await this.#engine.reconcileFaultedFlows();
			const ledger = await this.#engine.snapshotLedger();
			this.#ledger = ledger;
			await this.#refreshLive();
			if (params.flowId && ledger.flows[params.flowId]) {
				const [recent, live] = await Promise.all([
					this.#engine.inspectRecentConversation(params.flowId, 12),
					this.#engine.getLiveFlowActivity(params.flowId),
				]);
				return {
					content: [{ type: "text", text: formatSingleFlowDetail(ledger.flows[params.flowId]!, recent, live) }],
					details: ledger.flows[params.flowId]!,
				};
			}
			return {
				content: [{ type: "text", text: formatStatusReport(ledger, this.#armed, paths.dbPath, this.#live, this.#hooks.getPr) }],
				details: { armed: this.#armed, count: Object.keys(ledger.flows).length },
			};
		}

		if (params.action === "inspect") {
			const eng = await this.#ensureOpen(ctx, this.#armed);
			const ledger = await eng.snapshotLedger();
			const flowId = this.#pickDefaultFlowId(ledger, params.flowId);
			if (!flowId || !ledger.flows[flowId]) {
				throw new Error(params.flowId ? `Unknown flow "${params.flowId}"` : "No flows found to inspect");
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
				throw new Error("Missing GitHub repo: pass 'repo' or configure .shepherd.json");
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

			const flowId = params.flowId?.trim() || slugifyFlowId(params.branch, params.issue);
			const input: PRDeliveryInput = {
				native,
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
				maxBotReviewRounds: cfg.maxBotReviewRounds,
				maxTurnsPerStep: cfg.maxTurnsPerStep,
				pollActiveMs: cfg.pollActiveMs,
				pollQuietMs: cfg.pollQuietMs,
				models: merged.models,
				prConfig: merged.pr,
				ignoreChecks: cfg.ignoreChecks,
				hooks: cfg.hooks,
			};

			const eng = await this.#ensureOpen(ctx, this.#armed);
			const record = await eng.startFlow(input).catch(async (err) => {
				if (!this.#armed) await this.#closeEngine();
				throw err;
			});
			this.#persistArmed(true);
			eng.resumeScheduling();
			this.#syncLiveTimer();
			this.#hooks.onStateChanged();
			return {
				content: [
					{
						type: "text",
						text: [
							`Started durable PR flow "${record.flowId}" (task #${record.taskId}) at phase \`${record.phase}\`.`,
							`Worktree: ${record.worktree} | Branch: ${record.branch} -> ${record.baseBranch}`,
							native ? `Delivery belongs to Roam session ${native.session}. Open it from the PR card. Do not write to this worktree in parallel.` :
							`Live progress shows in the shepherd sidebar & above-editor widget (or /shepherd watch ${record.flowId}). Return control — you'll wake on escalations, the Ready-for-Review gate, substantial human feedback, or merge.`,
						].join("\n"),
					},
				],
				details: record,
			};
		}

		if (params.action === "reply") {
			if (!params.flowId) throw new Error("action='reply' requires 'flowId'");
			this.#persistArmed(true);
			const eng = await this.#ensureOpen(ctx, true);
			const msg = await eng.replyFlow({
				flowId: params.flowId,
				message: params.message,
				decision: params.decision,
				reviewers: params.reviewers,
			});
			return { content: [{ type: "text", text: `[shepherd:${params.flowId}] ${msg}` }], details: { ok: true } };
		}

		if (params.action === "control") {
			if (!params.flowId || !params.command) {
				throw new Error("action='control' requires 'flowId' and 'command'");
			}
			const eng = await this.#ensureOpen(
				ctx,
				this.#armed || params.command === "resume" || params.command === "jump",
			);
			if (params.command === "resume" || params.command === "jump") {
				this.#persistArmed(true);
			}
			const msg = await eng.controlFlow({
				flowId: params.flowId,
				command: params.command,
				phase: params.phase,
				prNumber: params.prNumber,
				note: params.note,
			});
			return { content: [{ type: "text", text: `[shepherd:${params.flowId}] ${msg}` }], details: { ok: true } };
		}

		throw new Error(`Unsupported shepherd flow action: ${String(params.action)}`);
	}
}
