import assert from "node:assert/strict";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import type { TaskId, Tx } from "@earendil-works/pi-durable";
import type { ExtensionContext, ExtensionUIContext, Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth, type TUI } from "@earendil-works/pi-tui";
import { compactWidget, decisionRows, priority } from "../src/decisions.ts";
import { formatDecisionReport, formatNapState } from "../src/format.ts";
import { inbox } from "../src/inbox.ts";
import { buildActiveFlowViews, FlowWatchOverlay } from "../src/flow/controller.ts";
import { actionMenu, deliverAction, type ActionMenu } from "../src/flow/actions.ts";
import { chooseAction, confirmation, replyPreview } from "../src/flow/action-ui.ts";
import { formatGitHubReply } from "../src/flow/github.ts";
import { ControlSignal, GateDecisionSignal, type FlowSummaryRecord, type HumanFeedbackItem, type PRDeliveryCheckpoint } from "../src/flow/types.ts";
import { SidebarController, WorkSidebarPanel } from "../src/sidebar.ts";
import { createEmptyStore } from "../src/store.ts";
import { prKey, type PrSummary } from "../src/types.ts";
import { flowPr, passiveWatches, recordFlowPr } from "../src/pr-status.ts";
import { buildWorkspaceView } from "../src/view.ts";

const theme = {
	fg: (_: string, text: string) => `\x1b[33m${text}\x1b[0m`,
	bold: (text: string) => `\x1b[1m${text}\x1b[22m`,
} as Theme;
const tui = { terminal: { columns: 105, rows: 36 }, requestRender() {} } as TUI;
const title = "🔎 長い見出し e\u0301 ".repeat(30);
const plain = (lines: readonly string[]) => stripVTControlCharacters(lines.join("\n"));
const widths = [80, 105, 110, 150, 160];

test("inbox collapses quiet rows and restores by identity rather than position", () => {
	const rows = decisionRows(createEmptyStore("/tmp"), flows);
	let selected: string | undefined;
	const pick = (id?: string, expanded = false) => inbox(tui, theme, "Shepherd", rows, { id, expanded }, value => { selected = value; });
	const menu = pick();
	const text = plain(menu.render(80));
	assert.match(text, /Needs you \(2\).*Merge candidates \(1\).*Working \/ waiting \(2\).*Waiting for human review \(5\)/s);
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
	}, id => { if (typeof id === "string") closed = id; });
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

const target: HumanFeedbackItem = { kind: "review_thread", id: "node", commentId: 72, author: "sam", path: "src/main.ts", line: 90, body: "Why?" };
const draft = "Fixed in `abc1234`.\n\n  See `example()` for details.  \n";
function feedbackGate(patch: Partial<PRDeliveryCheckpoint> = {}) {
	const flow = { ...record(4), phase: "awaiting_human_decision", gateKey: "gate-8" };
	const checkpoint = { phase: flow.phase, seq: 8, prNumber: flow.prNumber, gateKind: "human_feedback",
		pendingFeedback: [target], pendingDraftReply: draft, ...patch };
	const task = { id: flow.taskId, kind: "pr_flow.delivery", input: { flowId: flow.flowId, repo: flow.repo },
		state: { status: "sleeping", checkpoint, signals: [GateDecisionSignal.key(flow.gateKey)] } };
	const sent: unknown[] = [];
	const tx = {
		doc: async () => ({ flows: { [flow.flowId]: flow } }), task: async () => task,
		signal: async (...args: unknown[]) => { sent.push(args); return "delivered"; },
	} as unknown as Tx;
	return { tx, sent, flow, task, menu: async () => actionMenu(flow, await tx.task(task.id as TaskId), tx.task) };
}

test("only single eligible drafts get a reply action; stuck overrides follow policy", async () => {
	for (const pendingFeedback of [[target, target], [{ ...target, commentId: undefined }], [{ ...target, commentId: -1 }], [{ ...target, kind: "review_body" as const }]]) {
		const gate = feedbackGate({ pendingFeedback });
		const menu = (await gate.menu())!;
		assert.deepEqual(menu.choices, ["revise", "ignore"]);
		await assert.rejects(deliverAction(gate.tx, menu, { action: "reply" }, () => true), /Re-inspect/);
		assert.deepEqual(gate.sent, []);
	}
	assert.equal((await feedbackGate({ pendingDraftReply: "  " }).menu())?.reply, undefined);
	for (const pendingRetryPhase of ["open_draft", "bot_review_loop", "human_review_loop", "simplify"] as const) {
		const menu = await feedbackGate({ gateKind: "stuck_or_failed", pendingRetryPhase }).menu();
		assert.deepEqual(menu?.choices, ["open_draft", "bot_review_loop"].includes(pendingRetryPhase) ? ["retry", "revise", "approve"] : ["retry", "revise"]);
	}
	const gate = feedbackGate();
	gate.task.state.signals = [];
	assert.equal(await gate.menu(), undefined);
});

test("running control requires a matching live control sleep, not just a summary key", async () => {
	const gate = feedbackGate();
	Object.assign(gate.flow, { phase: "implement", controlKey: "ctl-8", gateKey: undefined });
	Object.assign(gate.task.state.checkpoint, { phase: "wait_agent", waitStep: "implement" });
	assert.equal(await gate.menu(), undefined);
	Object.assign(gate.task.state, { signals: [ControlSignal.key("ctl-8")] });
	assert.deepEqual((await gate.menu())?.choices, ["pause"]);
	gate.flow.controlKey = "ctl-9";
	assert.equal(await gate.menu(), undefined);
	gate.flow.controlKey = "ctl-8";
	gate.task.state.status = "running";
	assert.equal(await gate.menu(), undefined);
});

test("Ready confirms the effective reviewer list; cancel, retry and dismiss stay distinct", async () => {
	const menu: ActionMenu = { flowId: "sample", taskId: 1, repo: "org/repo", prNumber: 18, phase: "awaiting_ready_ack",
		key: "gate-3", reviewers: ["sam"], choices: ["approve", "revise"] };
	let edit = "", preview = "", approve = false;
	const ui = {
		select: async (_: string, options: string[]) => options[1], input: async () => edit,
		custom: async (make: (host: TUI, th: Theme, kb: undefined, done: (ok: boolean) => void) => ReturnType<typeof confirmation>) => {
			let answer: boolean | undefined;
			const screen = make(tui, theme, undefined, ok => { answer = ok; });
			preview = plain(screen.render(80));
			if (approve) { screen.handleInput("\x1b[C"); screen.render(80); }
			screen.handleInput("\r");
			return answer;
		},
	} as unknown as ExtensionUIContext;
	assert.equal(await chooseAction(ui, menu), undefined);
	assert.match(preview, /org\/repo#18.*Reviewers: sam/s);
	approve = true;
	edit = "@alex, bob";
	assert.deepEqual(await chooseAction(ui, menu), { action: "approve", reviewers: ["alex", "bob"] });
	assert.match(preview, /Reviewers: alex, bob/);
	const failure = (await feedbackGate({ gateKind: "stuck_or_failed" }).menu())!;
	ui.editor = async () => "";
	assert.deepEqual(await chooseAction(ui, failure), { action: "retry" });
	ui.editor = async () => "Check CI again";
	assert.deepEqual(await chooseAction(ui, failure), { action: "retry", message: "Check CI again" });
	ui.select = async () => "Dismiss feedback (mark seen)…";
	ui.confirm = async (_title, detail) => { assert.match(detail, /without posting/); return false; };
	assert.equal(await chooseAction(ui, (await feedbackGate().menu())!), undefined);
});

test("public confirmation shows final GitHub text, defaults to cancel and sends only the reply decision", async () => {
	const gate = feedbackGate();
	const menu = (await gate.menu())!;
	const preview = replyPreview(menu);
	assert.equal(preview, `org/repo · PR #4\nReview comment #72 by @sam at src/main.ts:90\n\nExact public text:\n${formatGitHubReply(draft)}`);
	assert.doesNotMatch(preview, /`abc1234`/);
	const issue = (await feedbackGate({ pendingFeedback: [{ ...target, kind: "issue_comment" }] }).menu())!;
	assert.match(replyPreview(issue), /PR conversation comment/);
	assert.doesNotMatch(replyPreview(issue), /Review comment #72/);
	let post = false;
	const ui = {
		select: async () => "Review staged reply…",
		editor: () => assert.fail("There is no public reply editor"),
		custom: async (make: (host: TUI, th: Theme, kb: undefined, done: (ok: boolean) => void) => ReturnType<typeof confirmation>) => {
			let answer: boolean | undefined;
			const screen = make(tui, theme, undefined, ok => { answer = ok; });
			const initial = plain(screen.render(80));
			assert.ok(initial.includes(preview));
			assert.match(initial, /› Cancel/);
			if (post) { screen.handleInput("\x1b[C"); assert.match(plain(screen.render(80)), /› Post to GitHub/); }
			screen.handleInput("\r");
			assert.equal(answer, post);
			return answer;
		},
	} as unknown as ExtensionUIContext;
	assert.equal(await chooseAction(ui, menu), undefined);
	post = true;
	const selection = (await chooseAction(ui, menu))!;
	assert.deepEqual(selection, { action: "reply" });
	await deliverAction(gate.tx, menu, selection, () => true);
	assert.deepEqual(gate.sent, [[4, GateDecisionSignal, "gate-8", { decision: "reply" }]]);
	gate.task.state.checkpoint.pendingDraftReply = "Unexpected update";
	await assert.rejects(deliverAction(gate.tx, menu, selection, () => true), /Re-inspect/);
	assert.equal(gate.sent.length, 1);
});

test("public confirmation requires scrolling before opt-in; resize cancels selection", () => {
	for (const width of widths) {
		let result: boolean | undefined;
		const screen = confirmation(tui, theme, "PUBLIC", `${title}\n${"another line\n".repeat(45)}last line`, "Post to GitHub", ok => { result = ok; });
		const first = screen.render(width);
		assert.ok(first.every(line => visibleWidth(line) <= width));
		screen.handleInput("\x1b[C");
		assert.doesNotMatch(plain(screen.render(width)), /Post to GitHub/);
		for (let n = 0; n < 3; n++) { screen.handleInput("\x1b[6~"); screen.render(width); }
		assert.match(plain(screen.render(width)), /last line.*› Cancel/s);
		screen.handleInput("\x1b[C");
		assert.match(plain(screen.render(width)), /› Post to GitHub/);
		screen.render(width - 1);
		screen.handleInput("\r");
		assert.equal(result, false);
	}
	assert.throws(() => confirmation(tui, theme, "PUBLIC", "hello\x1b[2J", "Post", () => {}), /control characters/);
});

test("Enter opens only an available menu and private guidance never becomes a reply", async () => {
	const gate = feedbackGate();
	const menu = (await gate.menu())!;
	let opened: string | ActionMenu | undefined;
	const overlay = new FlowWatchOverlay(tui, theme, gate.flow.flowId, [], async () => ({ flow: gate.flow, progress: [], transcript: [], menu }), value => { opened = value; });
	try {
		overlay.handleInput("\r");
		assert.equal(opened, undefined);
		await Promise.resolve();
		assert.match(plain(overlay.render(80)), /Enter actions/);
		overlay.handleInput("\r");
		assert.equal(opened, menu);
	} finally { overlay.dispose(); }
	const ui = { select: async () => "Revise with private guidance…", editor: async (title: string) => {
		assert.equal(title, "Private guidance to agent — not posted to GitHub");
		return "Check the null case";
	} } as unknown as ExtensionUIContext;
	const selection = (await chooseAction(ui, menu))!;
	await deliverAction(gate.tx, menu, selection, () => true);
	assert.deepEqual(gate.sent, [[4, GateDecisionSignal, "gate-8", { decision: "revise", message: "Check the null case" }]]);
	ui.select = async () => "Answer privately…";
	ui.editor = async title => { assert.equal(title, "Private answer to sub-agent — not posted to GitHub"); return undefined; };
	assert.equal(await chooseAction(ui, { ...menu, choices: ["answer"] }), undefined);
});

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
	assert.match(status, /^Needs you: 2 · Merge candidates: 1.*#1 · Ready.*#3 · Approved/s);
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

test("one PR card for flow and watch, live queue countdown and safe legacy fallback", async () => {
	const store = createEmptyStore("/tmp");
	const flow = { ...record(6), reviewState: "queued" as const, statusLine: "in merge queue · ~13m → merge",
		lastSummary: "Fixed tests\nBOT_FIX_VERDICT: FIXED", lastDiffStat: "test.ts | 1 +\n".repeat(40) + "40 files changed" };
	const activeFlows = buildActiveFlowViews({ flows: { [flow.flowId]: flow }, pendingNotifications: [] }, new Map());
	const rows = () => decisionRows(store, activeFlows);
	assert.match(plain(compactWidget(rows(), 80, true, theme)), /In queue · ~13m/);
	const pr: PrSummary = { repo: flow.repo, number: 6, title, url: "https://example.org/6", headRefName: "feature",
		baseRefName: "main", headRefOid: "abcdef0123456", isDraft: false, reviewDecision: "APPROVED",
		inMergeQueue: true, mergeQueuePosition: 4, mergeQueueState: "AWAITING_CHECKS",
		mergeQueueEta: { etaAt: Date.now() + 24 * 60_000, confidence: "observed", aheadFailingPosition: 2 },
		checkState: "green", passedCount: 12, pendingCount: 0, approvers: ["reviewer"], requestedReviewers: ["other"],
		unresolvedHumanThreads: 1, mergeable: "MERGEABLE" };
	recordFlowPr(store, pr, Date.now());
	assert.deepEqual(passiveWatches(store), {});
	assert.equal(rows().length, 1);
	assert.match(formatDecisionReport(rows()), /Queue #4 · ~24m · ⚠ #2 failing/);
	const view = () => buildWorkspaceView({ epicCfg: null, store, armed: true, polling: false, epicLoading: false,
		dispatchedIds: new Set(), activeFlows });
	const panel = new WorkSidebarPanel(tui, theme, view, () => "stacks", () => {});
	const menu = inbox(tui, theme, "Shepherd", rows(), { expanded: false }, () => {});
	for (const width of widths) {
		const sidebarLines = panel.render(Math.max(42, Math.floor(width * .36)));
		assert.match(sidebarLines.join("\n"), /\x1b\]8;;https:\/\/example\.org\/6\x1b\\/);
		for (const lines of [menu.render(width), compactWidget(rows(), width, true, theme), sidebarLines]) {
			assert.ok(lines.every(line => visibleWidth(line) <= width));
			assert.match(plain(lines), /#4.*~24m.*⚠ #2 failing/);
		}
	}
	for (const attached of [true, false]) {
		const overlay = new FlowWatchOverlay(tui, theme, "test", ["test"], async () => ({
			flow: attached ? flow : undefined, pr: flowPr(store, flow), transcript: [], progress: [],
		}), () => assert.fail("no actions"));
		try {
			await Promise.resolve();
			overlay.handleInput("\r");
			for (const width of widths) {
				const lines = overlay.render(width);
				assert.ok(lines.every(line => visibleWidth(line) <= width));
				const text = plain(lines);
				assert.match(text, /Merge queue & PR status.*Queue #4.*Awaiting checks.*12 passed.*Approved by @reviewer.*Requested: @other.*1 unresolved human thread.*feature → main · abcdef0123.*https:\/\/example.org\/6/s);
				assert.doesNotMatch(text, /VERDICT|Enter actions|~13m/);
				assert.match(text, attached ? /Fixed tests.*40 files changed/s : /read only/);
			}
		} finally { overlay.dispose(); }
	}
	const tracked = store.watchedPrs[prKey(flow.repo, 6)]!;
	tracked.mergeQueueEta!.etaAt = 0;
	assert.match(plain(menu.render(105)), /overdue/);
	delete tracked.flowOnly;
	tracked.onGreen = "one-shot";
	recordFlowPr(store, { ...pr, inMergeQueue: false, mergeQueueEta: undefined, mergeQueuePosition: undefined }, Date.now());
	assert.equal(passiveWatches(store)[prKey(flow.repo, 6)]!.onGreen, "one-shot");
	assert.equal(rows().length, 1);
	assert.equal(rows()[0]!.label, "Approved");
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

function stackRows(edges: [number, number | undefined][], base = "main") {
	const store = createEmptyStore("/tmp");
	for (const [number, parent] of edges) {
		store.watchedPrs[prKey("org/repo", number)] = { repo: "org/repo", number, title, url: "https://example.org", isDraft: false,
			headRefName: `b${number}`, baseRefName: parent ? `b${parent}` : base, checkState: "pending", addedAt: 0 };
	}
	const view = () => buildWorkspaceView({ epicCfg: null, store, armed: true, polling: false, epicLoading: false,
		dispatchedIds: new Set(), activeFlows: [] });
	const panel = new WorkSidebarPanel(tui, theme, view, () => "stacks", () => {});
	return [44, 50, 56].map(width => {
		const lines = panel.render(width);
		assert.ok(lines.every(line => visibleWidth(line) === width));
		return plain(lines).split("\n").filter(line => line.includes("◔ #")).map(line => line.split(" 🔎")[0]);
	});
}

test("ten PRs on main or an integration base keep the same number column", () => {
	const ids = [73855, 73856, 73857, 73858, 73863, 73889, 73890, 73891, 73928, 73954];
	for (const base of ["main", "integration"]) {
		for (const rows of stackRows(ids.map((id, i) => [id, ids[i - 1]]), base)) {
			assert.deepEqual(rows, ids.map((id, i) => `│ ${i ? "   " : "└─ "}${String(i + 1).padEnd(2)} ◔ #${id}`));
		}
	}
});

test("mixed main roots separate standalone PRs, numbered chains and explicit fork parents", () => {
	for (const rows of stackRows([0, 0, 0, 3, 4, 5, 6, 0, 8, 8].map((parent, i) => [i + 1, parent]))) {
		assert.deepEqual(rows, ["│ ├─ PR ◔ #1", "│ ├─ PR ◔ #2", "│ ├─ 1  ◔ #3", "│ │  2  ◔ #4", "│ │  3  ◔ #5",
			"│ │  4  ◔ #6", "│ │  5  ◔ #7", "│ └─ PR ◔ #8", "│    ↳#8 ◔ #9", "│    ↳#8 ◔ #10"]);
	}
});

test("nested forks keep parent links without growing indentation", () => {
	const parents = [0, 1, 2, 3, 4, 5, 6, 7, 7, 3, 1];
	for (const rows of stackRows(parents.map((p, i) => [70001 + i, p && 70000 + p]))) {
		assert.deepEqual(rows.slice(1), parents.slice(1).map((p, i) => `│    ↳#${70000 + p} ◔ #${70002 + i}`));
	}
});

test("sidebar fits ANSI, emoji, CJK and combining titles; keeps identifiers and state, including flow-only workspaces", () => {
	const store = createEmptyStore("/tmp");
	const view = () => buildWorkspaceView({ epicCfg: null, store, armed: true, polling: false, epicLoading: false,
		dispatchedIds: new Set(), activeFlows: flows });
	const panel = new WorkSidebarPanel(tui, theme, view, () => "stacks", () => {});
	assert.match(plain(panel.render(42)), /#1 Ready/);
	for (const f of records) {
		const n = f.prNumber!;
		store.watchedPrs[prKey(f.repo, n)] = { repo: f.repo, number: n, title, url: "https://example.org", isDraft: n < 3,
			headRefName: f.branch, baseRefName: "main", checkState: f.pendingCi ? "pending" : "green", conflicting: n === 10, addedAt: 0 };
	}
	for (const columns of widths) {
		const width = Math.max(42, Math.floor(columns * 0.36));
		const lines = panel.render(width);
		assert.ok(lines.every(l => visibleWidth(l) === width));
		assert.ok(lines.join("").includes("\x1b]8;;https://example.org\x1b\\"));
		assert.match(plain(lines), /#1 .*Ready/);
		assert.match(plain(lines), /#3 .*Approved/);
		assert.match(plain(lines), /#10 .*Conflict/);
		assert.equal(lines.filter(l => l.includes("#6")).length, 1);
	}
	const pr = store.watchedPrs[prKey("org/repo", 3)]!;
	for (const patch of [{ conflicting: true }, { isDraft: true }, { inMergeQueue: true }, { checkState: "pending" as const }]) {
		assert.notEqual(priority(flows.find(f => f.prNumber === 3), { ...pr, ...patch }).tier, 1);
	}
});
