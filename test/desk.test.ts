import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { call, snapshot } from "../roam/bridge.ts";
import { deskActivity, deskCard, privateGate, serveDesk } from "../src/desk.ts";
import type { ActionMenu } from "../src/flow/actions.ts";

const menu: ActionMenu = {
	flowId: "x", taskId: 4, phase: "awaiting_human_decision", repo: "a/b", prNumber: 5,
	key: "gate-4", choices: ["reply", "revise", "ignore"], summary: "Review required",
};

test("Desk exposes only private actions bound to the displayed gate, never a public reply or approval", () => {
	const gate = privateGate(menu)!;
	assert.equal(gate.action, "revise");
	assert.equal(privateGate({ ...menu, choices: ["approve", "ignore", "reply"] }), undefined);
	assert.equal(privateGate({ ...menu, choices: ["answer"] })?.action, "answer");
	for (const change of [{ key: "gate-5" }, { taskId: 5 }, { summary: "different feedback" }]) {
		assert.notEqual(privateGate({ ...menu, ...change })?.token, gate.token);
	}
	const card = deskCard({ id: "flow:x", tag: "#5", label: "Decision", tier: 0, title: "A PR",
		pr: { repo: "a/b", number: 5, url: "", title: "A PR", headRefName: "x", baseRefName: "main", isDraft: false, checkState: "green" } }, "CI green", menu);
	assert.deepEqual(card.gate, gate);
	assert.equal(card.detail, menu.summary);
	assert.doesNotMatch(JSON.stringify(card), /gate-4|taskId|choices/);
});

test("Roam reads only armed owners, does not keep them awake, and cannot redirect a request after reload", async t => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	let owner = true;
	let received: string[] = [];
	const start = () => serveDesk(dir, () => owner, async () => ({ name: "Project", cards: [] }), async (...args) => { received = args; });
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
		const request = { id: "x", token: "gate", message: "Private" };
		await assert.rejects(call(dir, "../outside", request));
		await assert.rejects(call(dir, session, { ...request, message: " " }));
		owner = false;
		assert.deepEqual((await snapshot(dir)).projects, []);
		assert.equal(await call(dir, session, request), "");
		assert.equal(received.length, 0);
		owner = true;
		assert.equal(await call(dir, session, request), "ok");
		assert.deepEqual(received, ["x", "gate", "Private"]);
		stop();
		const again = start()!;
		try { await assert.rejects(call(dir, session, request)); } finally { again(); }
	} finally { stop(); }
});
