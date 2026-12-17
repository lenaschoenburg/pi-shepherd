import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth, type TUI } from "@earendil-works/pi-tui";
import { compactWidget, decisionRows, priority } from "../src/decisions.ts";
import { formatDecisionReport, formatNapState } from "../src/format.ts";
import { inbox } from "../src/inbox.ts";
import { buildActiveFlowViews, FlowWatchOverlay } from "../src/flow/controller.ts";
import type { FlowSummaryRecord } from "../src/flow/types.ts";
import { SidebarController, WorkSidebarPanel } from "../src/sidebar.ts";
import { createEmptyStore } from "../src/store.ts";
import { prKey } from "../src/types.ts";
import { buildWorkspaceView } from "../src/view.ts";

const theme = {
	fg: (_: string, text: string) => `\x1b[33m${text}\x1b[0m`,
	bold: (text: string) => `\x1b[1m${text}\x1b[22m`,
} as Theme;
const tui = { terminal: { columns: 105, rows: 36 }, requestRender() {} } as TUI;
const title = "🔎 長い見出し e\u0301 ".repeat(30);
const plain = (lines: readonly string[]) => lines.join("\n").replace(/\x1b\[[0-9;]*m/g, "");
const widths = [80, 105, 160];

test("inbox collapses quiet rows and restores by identity rather than position", () => {
	const rows = decisionRows(createEmptyStore("/tmp"), flows);
	let selected: string | undefined;
	const pick = (id?: string, expanded = false) => inbox(tui, theme, "Shepherd", rows, { id, expanded }, value => { selected = value; });
	const menu = pick();
	const text = plain(menu.render(80));
	assert.match(text, /NEEDS YOU \(2\).*MERGE CANDIDATES \(1\).*WORKING \/ WAITING \(2\).*Waiting for human review \(5\)/s);
	assert.doesNotMatch(text, /#6/);
	menu.handleInput("j");
	menu.handleInput("\r");
	assert.equal(selected, "flow:flow-2");
	rows.shift();
	pick(selected).handleInput("\r");
	assert.equal(selected, "flow:flow-2");
	const expanded = pick("quiet", true);
	expanded.handleInput("j");
	expanded.handleInput("\r");
	assert.equal(selected, "flow:flow-6");
	for (const width of widths) assert.ok(expanded.render(width).every(line => visibleWidth(line) <= width));
});

test("watch switches flows, scrolls, follows End and renders parked and completed details", async () => {
	const activity = Array.from({ length: 60 }, (_, i) => `tool ${i}`);
	let closed: string | undefined;
	const running = { ...record(4), phase: "implement", stepStartedAt: Date.now(), activeConversationId: 1 };
	const parked = { ...record(1), lastDiffStat: "1 file changed", lastSummary: "Changes verified" };
	parked.pendingAttention!.draftReply = "Thanks for the review";
	const overlay = new FlowWatchOverlay(tui, theme, "live", ["gate", "live", "finished"], async id => {
		if (id === "live") return { flow: running, progress: [], transcript: [...activity], live: {
			flowId: id, conversationId: 1, state: "tools", summary: "bash(test)", toolOutputTail: "passing", turns: 3,
			liveCostUsd: 0.8, activeTools: [],
		} };
		if (id === "gate") return { flow: parked, progress: ["Reviewers: @sam", "Bot review 2/2"], transcript: [] };
		return { flow: { ...record(5), phase: "done", statusLine: "merged", lastSummary: "Delivered" }, progress: [], transcript: [] };
	}, id => { closed = id; });
	const render = () => plain(overlay.render(80));
	try {
		await Promise.resolve();
		for (const width of widths) {
			const lines = overlay.render(width);
			assert.equal(lines.length, Math.floor(tui.terminal.rows * 0.82));
			assert.ok(lines.every(l => visibleWidth(l) <= width));
		}
		assert.match(render(), /bash\(test\).*passing.*tool 59/s);
		overlay.handleInput("k");
		assert.doesNotMatch(render(), /tool 59/);
		activity.push("tool 60");
		overlay.handleInput("r");
		await Promise.resolve();
		assert.doesNotMatch(render(), /tool 60/);
		overlay.handleInput("\x1b[F");
		assert.match(render(), /tool 60/);
		overlay.handleInput("[");
		await Promise.resolve();
		assert.match(render(), /Ready for review.*Reviewers: @sam.*Bot review 2\/2.*not posted.*Thanks.*Changes verified.*1 file changed/s);
		overlay.handleInput("[");
		await Promise.resolve();
		assert.match(render(), /merged.*Delivered.*No recorded activity/s);
		assert.doesNotMatch(render(), /first turn/);
		overlay.handleInput("]");
		await Promise.resolve();
		overlay.handleInput("q");
		assert.equal(closed, "gate");
	} finally { overlay.dispose(); }
});
function record(n: number): FlowSummaryRecord {
	const ready = n <= 2;
	return {
		flowId: `flow-${n}`, taskId: n, title, repo: "org/repo", worktree: "/tmp", branch: `branch-${n}`,
		baseBranch: "main", prNumber: n, phase: ready ? "awaiting_ready_ack" : "human_review_loop",
		statusLine: "status", reviewRound: 0, botFixRound: 0, totalCostUsd: 0, createdAt: n, updatedAt: n,
		pendingCi: n === 4 || n === 5, reviewState: n === 3 ? "approved" : undefined,
		pendingAttention: ready ? { id: `${n}`, kind: "ready_for_human_gate", flowId: `flow-${n}`,
			phase: "awaiting_ready_ack", summary: "Ready for review", askedAt: 1 } : undefined,
	};
}
const records = Array.from({ length: 10 }, (_, i) => record(i + 1));
const flows = buildActiveFlowViews({ flows: Object.fromEntries(records.map(f => [f.flowId, f])), pendingNotifications: [] }, new Map());

test("nap status distinguishes genuine eligibility from blocked and retry deadlines", () => {
	const idle = { kind: "idle" as const, reason: "post-wake cooldown", at: 480_000 };
	assert.equal(formatNapState(idle, undefined, 0), "eligible in ~8m (post-wake cooldown)");
	assert.equal(formatNapState(idle, "2 active flows", 0), "blocked by 2 active flows");
	assert.equal(formatNapState(idle, undefined, idle.at), "checking eligibility");
	assert.equal(formatNapState({ kind: "retry", reason: "blocked by external build", at: 60_000 }, undefined, 15_000),
		"blocked by external build · recheck in 45s");
});

test("ten decisions: gates before approval and CI; widget hides quiet work and respects sidebar visibility", () => {
	const store = createEmptyStore("/tmp");
	const rows = decisionRows(store, flows);
	assert.deepEqual(priority({ ...flows[0]!, ciWaitAttempt: 2 }), { tier: 2, label: "CI wait 2/3" });
	assert.deepEqual(rows.map(r => r.tier), [0, 0, 1, 2, 2, 3, 3, 3, 3, 3]);
	const status = formatDecisionReport(rows);
	assert.match(status, /^NEEDS YOU: 2 · MERGE CANDIDATES: 1.*#1 · Ready.*#3 · Approved/s);
	assert.doesNotMatch(status, /#6/);
	for (const width of widths) {
		const lines = compactWidget(rows, width, false, theme);
		assert.ok(lines.length <= 2 && lines.every(l => visibleWidth(l) <= width));
		assert.match(plain(lines), /#1 Ready.*#2 Ready.*#3 Approved/s);
		assert.doesNotMatch(plain(lines), /#6|human_review_loop/);
		assert.deepEqual(compactWidget(rows.slice(5), width, false, theme), []);
	}
	store.items.push({ status: "needs_you", prNumber: 1, id: 42 } as typeof store.items[number]);
	assert.match(plain(compactWidget(decisionRows(store, []), 80, false, theme)), /1 parked/);
	assert.deepEqual(compactWidget(decisionRows(store, []), 80, true, theme), []);
});

test("a flow-only sidebar follows terminal resizes; a narrow toggle explains the fallback", async () => {
	const store = createEmptyStore("/tmp");
	const sidebar = new SidebarController({
		getView: () => buildWorkspaceView({ epicCfg: null, store, armed: true, polling: false, epicLoading: false,
			dispatchedIds: new Set(), activeFlows: flows }),
		getViewMode: () => "stacks", onToggleViewMode() {}, onToggleArmed() {}, onRefresh() {},
		renderWidget: (_width, visible) => [visible ? "sidebar" : "compact"],
	});
	const terminal = { columns: 80, rows: 20 };
	const host = { terminal, requestRender() {}, showOverlay: () => ({ hide() {} }) } as unknown as TUI;
	let message = "";
	let widget!: { render(width: number): string[] };
	const ctx = { mode: "tui", hasUI: true, ui: { theme,
		setWidget(_name: string, factory: (tui: TUI, theme: Theme) => typeof widget) { widget = factory(host, theme); },
		notify(text: string) { message = text; },
	} } as unknown as ExtensionContext;
	sidebar.mount(ctx);
	await Promise.resolve();
	assert.equal(sidebar.hasContent(), true);
	sidebar.toggle(ctx);
	assert.match(message, /105 columns/);
	assert.deepEqual(widget.render(80), ["compact"]);
	terminal.columns = 105;
	assert.deepEqual(widget.render(105), ["sidebar"]);
	sidebar.toggle(ctx);
	assert.deepEqual(widget.render(105), ["compact"]);
	sidebar.unmount();
});

test("sidebar fits ANSI, emoji, CJK and combining titles; keeps identifiers and state, including flow-only workspaces", () => {
	const store = createEmptyStore("/tmp");
	const view = () => buildWorkspaceView({ epicCfg: null, store, armed: true, polling: false, epicLoading: false,
		dispatchedIds: new Set(), activeFlows: flows });
	const panel = new WorkSidebarPanel(tui, theme, view, () => "stacks", () => {});
	assert.match(plain(panel.render(42)), /#1 READY/);
	for (const f of records) {
		const n = f.prNumber!;
		store.watchedPrs[prKey(f.repo, n)] = { repo: f.repo, number: n, title, url: "https://example.org", isDraft: n < 3,
			headRefName: f.branch, baseRefName: "main", checkState: f.pendingCi ? "pending" : "green", conflicting: n === 10, addedAt: 0 };
	}
	for (const columns of widths) {
		const width = Math.max(42, Math.floor(columns * 0.36));
		const lines = panel.render(width);
		assert.ok(lines.every(l => visibleWidth(l) === width));
		assert.ok(!lines.join("").includes("\x1b]8"));
		assert.match(plain(lines), /#1 .*READY/);
		assert.match(plain(lines), /#3 .*APPROVED/);
		assert.match(plain(lines), /#10 .*CONFLICT/);
		assert.equal(lines.filter(l => l.includes("#6")).length, 1);
	}
	const pr = store.watchedPrs[prKey("org/repo", 3)]!;
	for (const patch of [{ conflicting: true }, { isDraft: true }, { inMergeQueue: true }, { checkState: "pending" as const }]) {
		assert.notEqual(priority(flows.find(f => f.prNumber === 3), { ...pr, ...patch }).tier, 1);
	}
});
