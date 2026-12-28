import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { handoffText, recentExchanges } from "../src/desk-chat.ts";
import shepherdExtension from "../src/index.ts";
import { call, snapshot } from "../roam/bridge.ts";
import { resolveStoragePaths } from "../src/flow/config.ts";
import { buildActiveFlowViews, FlowController } from "../src/flow/controller.ts";
import { createEmptyStore, loadStore, saveStore } from "../src/store.ts";
import type { ExecFn } from "../src/github.ts";

function session(t: TestContext, exec: ExecFn, armed = false, native?: Parameters<typeof shepherdExtension>[1]) {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "shepherd-session-"));
	t.mock.method(os, "homedir", () => cwd);
	const paths = resolveStoragePaths(cwd);
	fs.mkdirSync(paths.dir, { recursive: true });
	fs.writeFileSync(path.join(paths.dir, "host.json"), JSON.stringify({ sentinel: { url: "http://sentinel", autoNapIdleMin: 1 } }));
	const events = new Map<string, (event: object, ctx: object) => unknown>();
	const entries: string[] = [];
	const sent: unknown[] = [];
	const ctx: Record<string, unknown> = {
		cwd, hasUI: false, isIdle: () => true, hasPendingMessages: () => false,
		sessionManager: {
			getSessionId: () => "test",
			getBranch: () => ["shepherd-mode", "shepherd-flow-armed"].map(customType => ({ type: "custom", customType, data: { armed } })),
		},
	};
	type Tool = {
		execute(id: string, params: object, signal: undefined, update: undefined, context: object): Promise<{content: {text: string}[]}>;
		renderResult(result: object, options: object, theme: object, context: object): { render(width: number): string[] };
	};
	let tool!: Tool;
	const pi = {
		exec,
		on(name: string, fn: (event: object, ctx: object) => unknown) { events.set(name, fn); },
		registerTool(value: Tool) { tool = value; },
		appendEntry(type: string) { entries.push(type); },
		sendMessage(msg: unknown) { sent.push(msg); },
		getSessionName: () => "test", registerCommand() {}, registerShortcut() {}, registerMessageRenderer() {},
	};
	shepherdExtension(pi as unknown as Parameters<typeof shepherdExtension>[0], native);
	const emit = (name: string) => events.get(name)!({ reason: "reload" }, ctx);
	t.after(async () => {
		await emit("session_shutdown");
		fs.rmSync(cwd, { recursive: true, force: true });
	});
	return { cwd, paths, entries, sent, ctx, emit, tool, execute: (params: object) => tool.execute("test", params, undefined, undefined, ctx) };
}

const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" });

test("native startup refreshes the configured epic and waits for delivery ownership without a TUI", async t => {
	let fetched = false;
	const pi = session(t, async (cmd, args) => {
		if (cmd === "gh" && args.includes("graphql")) fetched = true;
		return ok("{}");
	}, false, {
		session: "native", busy: () => false, connected: () => true,
		paused: () => false, setPaused() {}, messages: async () => [],
	});
	const project = path.join(pi.cwd,"project");
	fs.mkdirSync(project);
	fs.writeFileSync(path.join(project,".shepherd.json"), JSON.stringify({repo:"owner/repo",epic:42}));
	pi.ctx.cwd = project;
	let resumed = false;
	t.mock.method(FlowController.prototype, "setRunnerArmed", async () => { await flush(); resumed = true; });
	await pi.emit("session_start");
	assert.equal(fetched, true);
	assert.equal(resumed, true);
});

test("the Roam import preserves Pi's long recap after a system message without importing the system prompt or file inventories", () => {
	const manager = SessionManager.inMemory();
	manager.appendMessage({role: "system", content: "Private instructions", timestamp: Date.now()});
	manager.appendCompaction("Old recap", null, 5000);
	const narrative = `## Goal\nCoalesce Raft flushes\n${"benchmark results\n".repeat(3000)}## Key Decisions\nKeep the durability guarantee.\n## Next Steps\nReview #74010.`;
	manager.appendCompaction(`${narrative}\n\n<read-files>\nprivate.log\n</read-files>\n\n<modified-files>\nscratch.md\n</modified-files>`, null, 60000);
	const {entries} = manager.buildSessionProjection();
	assert.deepEqual(entries[0]!.messages.map(m => m.role), ["system", "compactionSummary"]);
	assert.equal(handoffText(entries), `Earlier CLI summary:\n${narrative}`);
	assert.deepEqual(recentExchanges(entries), []);
});

test("the Roam composer wakes only the intended idle session and respects terminal input and pending wakes", async t => {
	const pi = session(t, async () => ok(""), true);
	const dir = path.join(pi.paths.dir, "desk");
	fs.mkdirSync(dir, { mode: 0o700 });
	let editor = "";
	Object.assign(pi.ctx, { mode: "tui", ui: { setWidget() {}, getEditorText: () => editor } });
	Object.assign(pi.ctx.sessionManager!, { getLeafId: () => "one", buildSessionProjection: () => ({ entries: [] }) });
	pi.emit("session_start");
	await flush();
	const project = (await snapshot(dir)).projects[0]!;
	assert.equal(project.folder, pi.cwd);
	assert.deepEqual(JSON.parse(await call(dir, project.session, "handoff")), {folder:pi.cwd, text:""});
	const req = { action: "send", id: "", message: "Explain the tradeoff", token: project.coordinator!.token };
	editor = "unfinished";
	await assert.rejects(call(dir, project.session, "handoff"));
	assert.equal(await call(dir, project.session, req), "changed");
	assert.equal(pi.sent.length, 0);
	editor = "";
	assert.equal(await call(dir, project.session, req), "ok");
	assert.equal(await call(dir, project.session, req), "changed");
	assert.equal(pi.sent.length, 1);
	assert.match(JSON.stringify(pi.sent[0]), /Explain the tradeoff/);
});

test("collapsed tool failures never display a success check", t => {
	const pi = session(t, async () => ok(""));
	const component = pi.tool.renderResult({ content: [{ type: "text", text: "Gate changed" }] },
		{ expanded: false, isPartial: false }, { fg: (_: string, text: string) => text }, { isError: true });
	const text = component.render(80).join("");
	assert.match(text, /✗ Gate changed/);
	assert.doesNotMatch(text, /✓/);
});

test("a green flow waiting on human review keeps its own repo and does not claim pending CI", () => {
	const flow = {
		flowId: "green", taskId: 1, repo: "override/repo", worktree: "/tmp/test", branch: "feature", baseBranch: "main",
		title: "Test", prNumber: 42, phase: "human_review_loop", statusLine: "CI green — waiting on human review",
		pendingCi: false, reviewRound: 0, botFixRound: 0, createdAt: 1, updatedAt: 1, totalCostUsd: 0,
	};
	const [view] = buildActiveFlowViews({ flows: { green: flow }, pendingNotifications: [] }, new Map());
	assert.equal(view?.repo, flow.repo);
	assert.equal(view?.pendingCi, false);
});

test("unarmed session never probes for auto-nap; failed start stays unarmed and locked status stays readable", async t => {
	let probes = 0;
	const pi = session(t, async () => { probes++; return ok("? pi"); });
	t.mock.method(globalThis, "fetch", async () => Response.json({ status: "idle", vmStatus: "RUNNING" }));
	pi.emit("session_start");
	await assert.rejects(pi.execute({ action: "start", branch: "main" }), /worktree/);
	assert.deepEqual(pi.entries, []);
	fs.mkdirSync(path.dirname(pi.paths.legacyDbPath), { recursive: true });
	fs.writeFileSync(pi.paths.legacyDbPath, "legacy");
	fs.writeFileSync(pi.paths.legacyLockPath, JSON.stringify({ pid: process.pid }));
	const status = (await pi.execute({ action: "status" })).content[0]!.text;
	assert.match(status, /flow runner active in another session/);
	assert.match(status, /another session owns runner/);
	assert.match(status, /^Needs you: 0.*Sentinel/s);
	assert.match(status, /Sentinel/);
	assert.equal(fs.existsSync(pi.paths.dbPath), false);
	assert.equal(probes, 0);
});

test("resume invalidates a stale GitHub response and immediately polls again", async t => {
	let wall = Date.now();
	t.mock.method(Date, "now", () => wall);
	const resume = t.mock.method(FlowController.prototype, "resumeScheduling");
	const pending: Array<{ signal?: AbortSignal; release: () => void }> = [];
	const pi = session(t, async (cmd, _args, options) => {
		assert.equal(cmd, "gh");
		await new Promise<void>(release => pending.push({ signal: options?.signal, release }));
		return ok(JSON.stringify({ data: { repository: {} } }));
	});
	const store = createEmptyStore(pi.cwd, "org/repo");
	store.watchedPrs["org/repo#1"] = {
		repo: "org/repo", number: 1, title: "test", url: "", headRefName: "pr", baseRefName: "main",
		isDraft: true, checkState: "pending", addedAt: wall,
	};
	saveStore(store);
	pi.emit("session_start");
	assert.equal(pending.length, 1);
	wall += 3 * 3600_000;
	pending[0]!.release();
	await flush();
	assert.equal(pending[0]!.signal?.aborted, true);
	assert.equal(resume.mock.callCount(), 1);
	assert.equal(pending.length, 2);
	assert.equal(loadStore(pi.cwd).lastSharedPollAt, undefined);
	pending[1]!.release();
	await flush();
	assert.equal(loadStore(pi.cwd).lastSharedPollAt, wall);
});

for (const blocker of ["agent", "sibling", "none"]) test(`armed auto-nap rechecks ownership and activity after ps: ${blocker}`, async t => {
	let wall = Date.now(), mono = performance.now();
	t.mock.method(Date, "now", () => wall);
	t.mock.method(performance, "now", () => mono);
	const post = t.mock.method(globalThis, "fetch", async () => Response.json({ ok: true }));
	const probes: Array<() => void> = [];
	const pi = session(t, async cmd => {
		assert.equal(cmd, "ps");
		await new Promise<void>(release => probes.push(release));
		return ok("? pi");
	}, true);
	pi.emit("session_start");
	for (let i = 0; i < 100 && probes.length < 2; i++) await flush();
	assert.equal(probes.length, 2);
	wall += 120_000;
	mono += 120_000;
	if (blocker === "agent") pi.emit("agent_start");
	if (blocker === "sibling") {
		fs.mkdirSync(path.join(pi.paths.dir, "sessions"), { recursive: true });
		fs.writeFileSync(
			path.join(pi.paths.dir, "sessions", `${process.ppid}.json`),
			JSON.stringify({ pid: process.ppid, protocolVersion: 2, startedAt: 1, projectLabel: "flowcontrol", armed: true, busy: false, workingFlows: 1, openBacklog: 0, lastActivityMs: wall }),
		);
	}
	for (const release of probes) release();
	await flush();
	assert.equal(post.mock.callCount(), blocker === "none" ? 1 : 0);
});

test("multi-session auto-nap unions sibling watched PRs instead of deadlocking", async t => {
	let wall = Date.now(), mono = performance.now();
	t.mock.method(Date, "now", () => wall);
	t.mock.method(performance, "now", () => mono);
	const posted: Array<Record<string, unknown>> = [];
	t.mock.method(globalThis, "fetch", async (_url: unknown, init?: { body?: string }) => {
		posted.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
		return Response.json({ ok: true });
	});
	let firstProbes = 0;
	let releaseFirst!: () => void;
	const firstGate = new Promise<void>(r => { releaseFirst = r; });
	const pi = session(t, async cmd => {
		assert.equal(cmd, "ps");
		firstProbes++;
		if (firstProbes <= 2) await firstGate;
		return ok("? pi");
	}, true);

	// Register a live sibling session (e.g. rocksdb alongside Coordinator)
	const { PreNapCompactPeer } = await import("../src/sentinel/pre-nap-compact.ts");
	const peer = new PreNapCompactPeer({
		baseDir: pi.paths.dir,
		pid: process.ppid,
		onCompactRequest: async () => ({ status: "skipped" }),
		getNapContribution: () => ({
			repo: "camunda/camunda",
			viewerLogin: "lena",
			watchedPrs: {
				"camunda/camunda#73855": {
					repo: "camunda/camunda", number: 73855, title: "RocksDB PR", url: "https://github.com/camunda/camunda/pull/73855",
					headRefName: "rocksdb", baseRefName: "main", isDraft: false, checkState: "green", addedAt: 1,
				},
			},
			flowPrs: [],
			ignoreChecks: [{ namePrefix: "utils-get-snapshot-docker-tag" }],
			botLogins: ["camunda-bot"],
		}),
		isBusy: () => false,
	});
	// Keep sibling unarmed so `process.pid` is guaranteed leader regardless of ppid vs pid ordering
	peer.start({ projectLabel: "rocksdb", armed: false, busy: false, workingFlows: 0, openBacklog: 0, lastActivityMs: wall });
	try {
		pi.emit("session_start");
		for (let i = 0; i < 100 && firstProbes < 2; i++) await flush();
		wall += 120_000;
		mono += 120_000;
		releaseFirst();
		for (let i = 0; i < 40 && posted.length === 0; i++) {
			await new Promise(r => setTimeout(r, 10));
		}
		assert.equal(posted.length, 1);
		const body = posted[0] as { watchedPrs: Record<string, unknown>; botLogins?: string[] };
		assert.ok(body.watchedPrs["camunda/camunda#73855"]);
		assert.deepEqual(body.botLogins, ["camunda-bot"]);
	} finally {
		peer.stop();
	}
});

test("auto-nap compacts session >= 30% before POST /nap without resetting idle sequence", async t => {
	let wall = Date.now(), mono = performance.now();
	t.mock.method(Date, "now", () => wall);
	t.mock.method(performance, "now", () => mono);
	const order: string[] = [];
	const post = t.mock.method(globalThis, "fetch", async () => {
		order.push("post_nap");
		return Response.json({ ok: true });
	});
	let firstProbes = 0;
	let releaseFirst!: () => void;
	const firstGate = new Promise<void>(r => { releaseFirst = r; });
	const pi = session(t, async () => {
		firstProbes++;
		if (firstProbes <= 2) await firstGate;
		return ok("? pi");
	}, true);
	let compacted = false;
	pi.ctx.getContextUsage = () => ({ percent: compacted ? null : 38, tokens: compacted ? null : 380_000, contextWindow: 1_000_000 });
	pi.ctx.compact = (opts?: { onComplete?: (r: unknown) => void }) => {
		order.push("compact_start");
		pi.emit("session_before_compact");
		setTimeout(() => {
			compacted = true;
			order.push("compact_done");
			pi.emit("session_compact");
			opts?.onComplete?.({});
		}, 15);
	};
	pi.emit("session_start");
	for (let i = 0; i < 100 && firstProbes < 2; i++) await flush();
	wall += 120_000;
	mono += 120_000;
	releaseFirst();
	for (let i = 0; i < 40 && post.mock.callCount() === 0; i++) {
		await new Promise(r => setTimeout(r, 10));
	}
	assert.equal(post.mock.callCount(), 1);
	assert.deepEqual(order, ["compact_start", "compact_done", "post_nap"]);
});

test("armed watch-only session (0 flows, no .flows.lock) still dispatches passive PR events", async t => {
	const pi = session(t, async () => ok("? pi"), true);
	const store = createEmptyStore(pi.cwd, "org/repo");
	store.items.push({
		id: 1,
		repo: "org/repo",
		prNumber: 73855,
		prTitle: "RocksDB PR",
		prUrl: "https://github.com/org/repo/pull/73855",
		headRefName: "feat/rocksdb",
		baseRefName: "main",
		headSha: "abc1234",
		kind: "pr_comment",
		actorKind: "human",
		actorLogin: "alice",
		summary: "nit: rename variable",
		details: { issueCommentBody: "Please rename foo -> bar" },
		status: "open",
		createdAt: Date.now(),
		updatedAt: Date.now(),
	});
	saveStore(store);

	pi.emit("session_start");
	// Trigger agent_settled to invoke tryDispatchNext
	pi.emit("agent_settled");
	await new Promise((r) => setTimeout(r, 40));
	// Watch-only project should NOT hold a .flows.lock
	assert.equal(fs.existsSync(pi.paths.lockPath), false);
	// Yet passive PR event MUST still dispatch when armed
	assert.equal(pi.sent.length, 1);
});
