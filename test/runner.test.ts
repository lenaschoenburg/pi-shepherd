import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { request } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { route } from "../roam/route.ts";
import { snapshot } from "../roam/bridge.ts";
import { createEmptyStore, loadStore, saveStore } from "../src/store.ts";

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
		assert.deepEqual(route(desk), pin);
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
		const child = spawn(process.execPath, [fileURLToPath(new URL("../src/runner.ts", import.meta.url))], {
			cwd: folder,
			env: { HOME: home, PATH: process.env.PATH },
		});
		const exited = once(child, "exit");
		t.after(async () => {
			child.kill();
			await exited;
			fs.rmSync(home, { recursive: true, force: true });
		});
		let log = "";
		child.stderr.on("data", (part) => {
			log += part;
		});
		await Promise.race([once(child.stdout, "data"), exited.then(() => assert.fail(log))]);
		const call = (endpoint: string, data: object) =>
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
		assert.deepEqual(await tick(false, "wrong"), wake);
		assert.equal(await tick(true), null);
		assert.equal(await tick(false, wake.requestId), null);
		assert.equal(await tick(), null);
		const [project] = (await snapshot(desk)).projects;
		assert.equal(project!.native?.session, pin.session);
		assert.equal(project!.coordinator, undefined);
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
	},
);
