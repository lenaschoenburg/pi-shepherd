import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { request } from "node:http";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { forSession, pins } from "../roam/route.ts";
import { snapshot } from "../roam/bridge.ts";
import { coordinatorWarning } from "../roam/model.ts";
import { createEmptyStore, loadStore, saveStore } from "../src/store.ts";

test("named pins isolate sessions, reject ambiguous ownership and coexist with the original coordinator", (t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pins-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const pin = (id: string) => ({
		folder: "/project/" + id,
		session: id.repeat(36),
		workspace: (id + "0").repeat(18),
		main: "1",
	});
	const a = pin("a"),
		b = pin("b"),
		c = pin("c");
	const write = (name: string, value: object) =>
		fs.writeFileSync(path.join(dir, "coordinator" + name + ".json"), JSON.stringify(value), { mode: 0o600 });
	write("", a);
	write(".b", b);
	write(".c", c);
	assert.deepEqual([...pins(dir).routes.keys()].sort(), ["", "b", "c"]);
	assert.deepEqual(forSession(dir, b.session), b);
	for (const field of ["session", "workspace", "folder"] as const) {
		write(".b", { ...b, [field]: a[field] });
		const current = pins(dir);
		assert.deepEqual([...current.routes.keys()], ["c"]);
		assert.equal(current.reserved.has(a.folder), true);
		assert.equal(forSession(dir, a.session), undefined);
		assert.deepEqual(forSession(dir, c.session), c);
	}
	write(".b", b);
	fs.chmodSync(path.join(dir, "coordinator.b.json"), 0o644);
	assert.equal(forSession(dir, b.session), undefined);
	assert.deepEqual(forSession(dir, a.session), a);
});

async function start(t: TestContext, home: string, pin: { session: string; folder: string }, ...args: string[]) {
	const desk = path.join(home, ".pi/agent/shepherd/desk");
	const child = spawn(process.execPath, [fileURLToPath(new URL("../src/runner.ts", import.meta.url)), ...args], {
		cwd: args.length ? home : pin.folder,
		env: { HOME: home, PATH: process.env.PATH },
	});
	const exited = once(child, "exit");
	t.after(async () => {
		child.kill();
		await exited;
	});
	let log = "";
	child.stderr.on("data", (part) => {
		log += part;
	});
	await Promise.race([once(child.stdout, "data"), exited.then(() => assert.fail(log))]);
	return (endpoint: string, data: object) =>
		new Promise<any>((resolve, reject) => {
			const req = request(
				{ socketPath: path.join(desk, pin.session + ".runner"), method: "POST", path: endpoint },
				(res) => {
					let raw = "";
					res.on("data", (chunk) => {
						raw += chunk;
					});
					res.on("end", () =>
						res.statusCode === 200 ? resolve(JSON.parse(raw)) : reject(new Error(String(res.statusCode))),
					);
				},
			);
			req.on("error", reject);
			req.end(JSON.stringify({ pin, ...data }));
		});
}

test(
	"a headless SDK runner redelivers an unacknowledged event, not a second turn or a public approval",
	{ timeout: 30000 },
	async (t) => {
		const home = fs.mkdtempSync(path.join(os.tmpdir(), "runner-"));
		const storeDir = path.join(home, ".pi/agent/shepherd");
		const desk = path.join(storeDir, "desk");
		const folder = path.join(home, "project");
		fs.mkdirSync(desk, { recursive: true, mode: 0o700 });
		fs.mkdirSync(folder);
		fs.writeFileSync(path.join(folder, ".shepherd.json"), '{"repo":"fixture/repo"}');
		const pin = { folder, workspace: "a".repeat(36), session: "b".repeat(36), main: "1" };
		const file = path.join(desk, "coordinator.json");
		fs.writeFileSync(file, JSON.stringify(pin), { mode: 0o600 });
		assert.deepEqual(pins(desk).routes.get(""), pin);
		const store = createEmptyStore(folder, "fixture/repo");
		store.items.push({
			id: 1,
			repo: "fixture/repo",
			prNumber: 9,
			prUrl: "https://example.invalid",
			prTitle: "Example",
			baseRefName: "main",
			headRefName: "branch",
			headSha: "abc",
			kind: "pr_comment",
			actorKind: "human",
			status: "open",
			createdAt: Date.now(),
			updatedAt: Date.now(),
			summary: "Question",
			details: {},
		});
		saveStore(store, storeDir);
		const other = { ...pin, folder: path.join(home, "other"), workspace: "c".repeat(36), session: "d".repeat(36) };
		fs.mkdirSync(other.folder);
		fs.writeFileSync(path.join(other.folder, ".shepherd.json"), '{"repo":"other/project"}');
		fs.writeFileSync(path.join(desk, "coordinator.other.json"), JSON.stringify(other), { mode: 0o600 });
		const call = await start(t, home, pin);
		assert.deepEqual((await snapshot(desk)).missing, ["other"]);
		const sibling = await start(t, home, other, "other");
		t.after(() => fs.rmSync(home, { recursive: true, force: true }));
		await assert.rejects(sibling("/tick", { pin, busy: false }), /409/);
		assert.equal(await sibling("/tick", { busy: false }), null);
		// A whole status call may fit between two idle heartbeats, especially with no watches.
		const siblingPresence = () => {
			const sessions = path.join(storeDir, "sessions");
			return fs
				.readdirSync(sessions)
				.map((f) => JSON.parse(fs.readFileSync(path.join(sessions, f), "utf8")))
				.find((s) => s.projectRoot === other.folder);
		};
		await sibling("/tool", { args: { action: "status", poll: true } });
		assert.equal(siblingPresence().busy, true);
		await sibling("/tick", { busy: false });
		assert.equal(siblingPresence().busy, false);
		const tick = (busy = false, ack?: string) => call("/tick", { busy, ack });
		assert.equal(await tick(true), null);
		const ready = new Promise<void>((resolve) => {
			const watcher = fs.watch(desk, (_, file) => {
				if (file === pin.session + ".pending") resolve();
			});
			t.after(() => {
				watcher.close();
			});
		});
		await tick();
		await ready;
		const wake = await tick();
		assert.match(wake.text, /Event #1/);
		assert.equal(await sibling("/tick", { busy: false, ack: wake.requestId }), null);
		assert.deepEqual(await tick(false, "wrong"), wake);
		assert.deepEqual(await tick(), wake);
		assert.match(
			coordinatorWarning((await snapshot(desk)).projects.find((p) => p.folder === folder)!)!,
			/delivery is unconfirmed/,
		);
		assert.equal(await tick(true), null);
		assert.equal(await tick(false, wake.requestId), null);
		assert.equal(await tick(), null);
		await call("/tick", { busy: false, failed: true });
		const { projects, missing } = await snapshot(desk);
		assert.equal(missing, undefined);
		assert.equal(projects.length, 2);
		assert.equal(projects.find((p) => p.folder === other.folder)?.native?.session, other.session);
		const project = projects.find((p) => p.folder === folder);
		assert.equal(project!.native?.session, pin.session);
		assert.equal(project!.coordinator, undefined);
		assert.equal(project!.native?.failed, true);
		assert.deepEqual(project!.native?.unresolved, [1]);
		assert.equal(project!.native?.unconfirmed, false);
		assert.match(coordinatorWarning(project!)!, /turn failed.*event IDs 1/);
		const fleet = { entries: [{ key: "0", agent: "review", model: "fixture", startedAt: 123 }], omitted: 0 };
		await call("/tick", { busy: true, fleet });
		assert.deepEqual((await snapshot(desk)).projects.find((p) => p.folder === folder)?.fleet, fleet);
		assert.equal(await tick(), null);
		assert.match(
			(await call("/tool", { args: { action: "reply", decision: "approve" } })).output[0].text,
			/Shepherd panel/,
		);
		const park = { args: { action: "park", id: 1, summary: "Ask owner" } };
		fs.writeFileSync(file, JSON.stringify({ ...pin, main: "2" }));
		await assert.rejects(call("/tool", park), /409/);
		assert.equal(loadStore(folder, null, storeDir).items[0]!.status, "open");
		fs.writeFileSync(file, JSON.stringify(pin));
		await call("/tool", park);
		assert.equal(loadStore(folder, null, storeDir).items[0]!.status, "needs_you");
		await tick();
		assert.equal(coordinatorWarning((await snapshot(desk)).projects.find((p) => p.folder === folder)!), undefined);
	},
);
