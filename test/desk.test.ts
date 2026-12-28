import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { call, snapshot } from "../roam/bridge.ts";
import { HISTORY_LIMIT, type DeskRequest } from "../roam/model.ts";
import { deskActivity, deskCard, deskGate, deskSelection, serveDesk } from "../src/desk.ts";
import { deskChat, handoffText, recentExchanges } from "../src/desk-chat.ts";
import { deskFleet } from "../src/desk-fleet.ts";
import type { ActionMenu } from "../src/flow/actions.ts";

const target = { kind: "review_thread" as const, id: "abc", author: "reviewer", commentId: 321, body: "Why?" };
const menu: ActionMenu = {
	flowId: "x", taskId: 4, phase: "awaiting_human_decision", repo: "a/b", prNumber: 5,
	key: "gate-4", choices: ["reply", "revise", "ignore"], summary: "Review required",
	headSha: "abc1234", branch: "feature", baseBranch: "main", feedback: [target], reply: { target, body: "  Yes!\n\n  Two spaces.\n" },
};

const request = (m: ActionMenu, action: string, message = ""): DeskRequest => ({ id: m.flowId, token: deskGate(m)!.token, action, message });

test("Desk binds exact public previews to the task, revision and destination; private text cannot leak", () => {
	const gate = deskGate(menu)!;
	const preview = gate.choices[0]!.preview;
	assert.match(preview, /abc1234[\s\S]*a\/b · PR #5\nReview comment #321 by @reviewer/);
	assert.ok(preview.endsWith(`Exact public text:\n${menu.reply!.body}`));
	const reply = request(menu, "reply");
	assert.deepEqual(deskSelection(menu, reply), { action: "reply" });
	assert.deepEqual(deskSelection(menu, request(menu, "ignore")), { action: "ignore" });
	for (const change of [{ key: "gate-5" }, { taskId: 5 }, { headSha: "b" }, { baseBranch: "next" },
		{ reply: { target, body: "Edited" } }, { reply: { ...menu.reply!, target: { ...target, commentId: 123 } } }]) {
		assert.throws(() => deskSelection({ ...menu, ...change }, reply));
	}
	for (const change of [{ action: "approve" }, { id: "elsewhere" }, { message: "private" }, { action: "revise" }]) {
		assert.throws(() => deskSelection(menu, { ...reply, ...change }));
	}
	for (const patch of [{ headSha: undefined }, { reply: undefined }, { reply: { target, body: "misleading\u202e" } }]) {
		assert.ok(!deskGate({ ...menu, ...patch })?.choices.some(c => c.action === "reply"));
	}
	assert.deepEqual(deskSelection(menu, request(menu, "revise", " private ")), { action: "revise", message: "private" });
	const card = deskCard({ id: "flow:x", tag: "#5", label: "Decision", tier: 0, title: "A PR",
		pr: { repo: "a/b", number: 5, url: "", title: "A PR", headRefName: "x", baseRefName: "main", isDraft: false, checkState: "green" } }, "CI green", menu);
	assert.deepEqual(card.gate, gate);
	assert.match(card.detail!, /Review required.*@reviewer/s);
	assert.doesNotMatch(JSON.stringify(card), /gate-4|taskId/);
});

test("Ready presents the configured reviewers and never takes a client override", () => {
	const ready: ActionMenu = { ...menu, phase: "awaiting_ready_ack", choices: ["approve", "revise"], reviewers: ["sam"], trimReviewers: true };
	const approve = request(ready, "approve");
	assert.match(deskGate(ready)!.choices[0]!.preview, /Reviewers: sam\nOther automatic reviewers/);
	assert.deepEqual(deskSelection(ready, { ...approve, ...{ reviewers: ["another"] } }), { action: "approve" });
	assert.throws(() => deskSelection({ ...ready, reviewers: ["changed"] }, approve));
	for (const action of ["answer", "pause", "resume", "retry"] as const) {
		const m = { ...menu, choices: [action] };
		assert.equal(deskSelection(m, request(m, action, action === "answer" ? "yes" : "")).action, action);
	}
});

test("the project composer consumes an idle turn once and only shows replies to Roam requests", () => {
	let blocked: string | undefined;
	let leaf = "first";
	const chat = deskChat({getLeafId: () => leaf, buildSessionProjection: () => ({entries:[]})} as unknown as Parameters<typeof deskChat>[0], () => blocked);
	const ask = { id: "", token: chat.view().token, message: "Question", action: "send" };
	blocked = "Unsent input";
	assert.throws(() => chat.take(ask));
	blocked = undefined;
	leaf = "new";
	assert.throws(() => chat.take(ask));
	const fresh = { ...ask, token: chat.view().token };
	const msg = chat.take(fresh);
	assert.equal(chat.view().recent[0]?.question, "Question");
	assert.throws(() => chat.take(fresh));
	const prompt = { sourceEntry: {type:"custom_message", ...msg, timestamp:"2026-01-01T00:00:00Z"}, messages:[{role:"custom",content: msg.content}] };
	const entry = (role:string, text:string, stopReason="stop") => ({sourceEntry:{type:"message",message:{role}},messages:[{role,stopReason,content:[{type:"thinking", thinking:"hidden"},{type:"text",text}]}]});
	const recent = recentExchanges([entry("user","terminal"), prompt, entry("assistant","partial","toolUse"), entry("toolResult","logs"),
		entry("assistant","Answer"),prompt,entry("user","next"),entry("assistant","unrelated"),prompt,
		{sourceEntry:{type:"custom_message",customType:"wake"},messages:[]},entry("assistant","wake answer")] as unknown as Parameters<typeof recentExchanges>[0]);
	assert.deepEqual(recent.map(e => [e.question,e.answer]), [["Question",undefined],["Question",undefined],["Question","Answer"]]);
});

test("manual import keeps projected questions, final answers and the recap separate from ordinary desk snapshots", () => {
	const turn = (role: string, content: unknown, stopReason = "stop") => ({
		sourceEntry: { type: "message", message: { role, content: "original before edit" } },
		messages: [{ role, content, stopReason }],
	});
	const answer = (text: string) => turn("assistant", [{ type: "thinking", thinking: "secret" }, { type: "text", text }]);
	const entries = [
		{ sourceEntry: { type: "compaction" }, messages: [{role: "compactionSummary", summary: "Earlier decisions"}] },
		turn("user", [{type: "image", data: "image data"}, {type: "text", text: "Edited question"}]),
		turn("assistant", [{type: "text", text: "Running"}, {type: "toolCall"}], "toolUse"),
		turn("toolResult", "tool log"), answer("Answer one"),
		{sourceEntry: { type: "custom_message", customType: "wake" }, messages: []}, answer("wake response"),
		turn("user", "Question two"), answer("Answer two"), turn("user", "Unfinished"),
	] as unknown as Parameters<typeof handoffText>[0];
	assert.deepEqual(recentExchanges(entries), []);
	assert.equal(handoffText(entries), "Earlier CLI summary:\nEarlier decisions\n\nUser: Edited question\n\nAssistant: Answer one\n\nUser: Question two\n\nAssistant: Answer two");
	const large = [turn("user", "older"), answer("a".repeat(HISTORY_LIMIT)), ...entries.slice(7)] as unknown as typeof entries;
	assert.equal(handoffText(large), "[Omitted exchanges or updates: 1]\n\nUser: Question two\n\nAssistant: Answer two");
	const oversized = handoffText([{sourceEntry:{type:"compaction"}, messages:[{role:"compactionSummary", summary:`Goals${"a".repeat(HISTORY_LIMIT)}Key decisions`}]}, ...entries.slice(7)] as unknown as typeof entries);
	assert.ok(oversized.length <= HISTORY_LIMIT);
	assert.match(oversized, /Goals.*Middle of CLI summary omitted.*Key decisions.*Question two.*Answer two/s);

	const wake = { sourceEntry: {type:"custom_message", customType:"shepherd", display:true, details:{prNumber:12}},
		messages: [{role:"custom", content:"private wake payload"}] };
	const activity = [wake,turn("toolResult", "raw output"),answer("Fixed CI"),
		{...wake,sourceEntry:{...wake.sourceEntry,display:false}},answer("hidden"),
		{...wake,sourceEntry:{...wake.sourceEntry,customType:"intercom_message"}},answer("unrelated"),wake] as unknown as typeof entries;
	assert.equal(handoffText(activity), "Shepherd update · PR #12:\nFixed CI");
	assert.deepEqual(recentExchanges(activity), []);
});

test("the desk fetches only display metadata on fleet changes, coalesces events and unsubscribes on reload", () => {
	const handlers = new Map<string, (value: unknown) => void>();
	const requests: { requestId: string; method: string }[] = [];
	const fleet = deskFleet({
		on(name, handler) { handlers.set(name, handler); return () => handlers.delete(name); },
		emit(name, data) {
			assert.equal(name, "subagents:rpc:v1:request");
			requests.push(data as typeof requests[number]);
		},
	});
	assert.equal(requests.length, 0);
	fleet.read();
	assert.equal(requests[0]?.method, "status");
	handlers.get("subagent:jobs-changed")!({});
	fleet.invalidate();
	fleet.read();
	assert.equal(requests.length, 1);
	const reply = (index: number) => handlers.get(`subagents:rpc:v1:reply:${requests[index]!.requestId}`)!({
		success: true, data: { fleet: { version: 1, omitted: 0, entries: [{ key: "1", agent: "reviewer", startedAt: 4, goal: "private" }] } },
	});
	reply(0);
	const visible = fleet.read();
	assert.equal(visible?.entries[0]?.agent, "reviewer");
	assert.doesNotMatch(JSON.stringify(visible), /private/);
	reply(1);
	fleet.read();
	assert.equal(requests.length, 2);
	fleet.stop();
	assert.equal(handlers.size, 0);
});

test("only armed owners accept actions, reads do not keep them awake and reload invalidates the endpoint", async t => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	let owner = true;
	const received: DeskRequest[] = [];
	const start = () => serveDesk(dir, () => owner, async () => ({ name: "Project", cards: [] }), async args => { deskSelection(menu,args); received.push(args); });
	fs.chmodSync(dir, 0o755);
	assert.equal(start(), undefined);
	fs.chmodSync(dir, 0o700);
	const stop = start()!;
	try {
		const { projects } = await snapshot(dir);
		assert.equal(projects[0]?.name, "Project");
		const session = projects[0]!.session;
		assert.equal(deskActivity(dir), 0);
		fs.writeFileSync(path.join(dir, "activity"), "");
		assert.ok(deskActivity(dir) > 0);
		const req = request(menu, "revise", "Private");
		await assert.rejects(call(dir, "../outside", req));
		assert.equal(await call(dir, session, { ...req, message: " " }), "changed");
		owner = false;
		assert.deepEqual((await snapshot(dir)).projects, []);
		assert.equal(await call(dir, session, req), "changed");
		assert.equal(received.length, 0);
		owner = true;
		assert.equal(await call(dir, session, req), "ok");
		assert.deepEqual(received, [req]);
		stop();
		const again = start()!;
		try { await assert.rejects(call(dir, session, req)); } finally { again(); }
	} finally { stop(); }
});
