import assert from "node:assert/strict";
import { test } from "node:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth, type TUI } from "@earendil-works/pi-tui";
import { compactWidget, decisionRows, priority } from "../src/decisions.ts";
import { buildActiveFlowViews } from "../src/flow/controller.ts";
import type { FlowSummaryRecord } from "../src/flow/types.ts";
import { WorkSidebarPanel } from "../src/sidebar.ts";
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

test("ten decisions: gates before approval and CI; widget hides quiet work and respects sidebar visibility", () => {
	const store = createEmptyStore("/tmp");
	const rows = decisionRows(store, flows);
	assert.deepEqual(rows.map(r => r.tier), [0, 0, 1, 2, 2, 3, 3, 3, 3, 3]);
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
