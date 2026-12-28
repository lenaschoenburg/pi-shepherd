import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as ctx, type SessionId } from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import { SessionControl, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	callAnswer,
	owner,
	TEST_MODEL_PROVIDER,
	testModelProvider,
	testServer,
} from "@earendil-works/pi-roam/v1/testing";
import { snapshot } from "../bridge.ts";
import { CoordinatorTool, DeliveryTool } from "../contract.ts";
import { deliveryCommand } from "../delivery.ts";

test("native sessions retain publication guards and bounded inspection", () => {
	for (const command of [
		"git push",
		"gh pr create",
		"gh pr ready",
		"gh api /repos/o/r -X POST",
		"gh run watch 2",
		"gh run rerun 2",
	])
		assert.equal(deliveryCommand(command), "blocked");
	assert.equal(deliveryCommand("git diff --no-ext-diff --no-textconv origin/main...HEAD --"), "inspect");
	assert.equal(deliveryCommand("git log -40 --oneline --no-decorate; ls"), "writer");
});

// Real server, worker, read-only native subagent, runner and SQLite. No GitHub or paid models.
test(
	"a pinned start opens one PR session and a native reviewer drives the next step",
	{ timeout: 60000 },
	async (t) => {
		const home = mkdtempSync(join(tmpdir(), "pr-"));
		const original = process.env.HOME;
		process.env.HOME = home;
		t.after(() => {
			if (original) process.env.HOME = original;
			else delete process.env.HOME;
			rmSync(home, { recursive: true, force: true });
		});
		const plugin = resolve(import.meta.dirname, "..");
		const installed = join(home, "plugin");
		mkdirSync(installed);
		for (const name of readdirSync(plugin))
			if (/\.(tsx?|css|json)$/.test(name)) cpSync(join(plugin, name), join(installed, name));
		const folder = join(home, "project"),
			worktree = join(folder, "feature"),
			dir = join(home, ".pi/agent/shepherd/desk");
		mkdirSync(worktree, { recursive: true });
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		writeFileSync(join(folder, ".shepherd.json"), JSON.stringify({ repo: "example/demo" }));
		const git = (...args: string[]) => execFileSync("git", args, { cwd: worktree });
		git("init", "-q", "-b", "feature");
		git("remote", "add", "origin", "https://github.com/example/demo.git");
		git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "fixture");
		const server = await testServer({ plugins: [installed, TEST_MODEL_PROVIDER] }, ctx);
		try {
			const by = await owner(server, ctx);
			const pi = await server.host.root(async (c) => (await c.get(Things, {})).pi({}, c), ctx);
			const reviewer = await testModelProvider(
				server,
				{ workspace: pi, by, name: "Reviewer", script: ["REVIEW_VERDICT: HAPPY"] },
				ctx,
			);
			const ticketFile = join(home, "ticket");
			const code = `const ticket=(await tools.read({path:${JSON.stringify(ticketFile)}})).trim();
			try {await tools.write({path:"forbidden",content:"not a writer"})}catch{}
			await tools.pi__subagents__tools__spawn({name:"review-"+ticket.split(":")[1],task:"Review the fixture",context:"fresh",model:{provider:"${reviewer}",model:"faux-1",thinking:"off"},tools:["read"],wait:true});
			return await tools.shepherd__delivery__report({ticket,answer:"NOT a review verdict"})`;
			const provider = await testModelProvider(
				server,
				{ workspace: pi, by, script: [callAnswer("codemode", { code }), "Done"] },
				ctx,
			);
			const model = {
				provider,
				model: "faux-1" as import("@earendil-works/pi-roam/v1/providers").ModelId,
				thinking: "off" as const,
			};
			const { workspace, session } = await server.host.root(async (c) => {
				const things = await c.get(Things, {});
				const source = { kind: "person" as const, person: by.person };
				const { workspace } = await makeWorkspace(
					things,
					Project,
					{ workspace: pi, name: "Project", input: { folder, private: true, model }, by: source },
					c,
				);
				const made = await makeWorkspace(
					things,
					SessionWorkspace,
					{ workspace, name: "Coordinator", input: { shared: false, model }, by: source },
					c,
				);
				return { workspace, session: made.workspace as SessionId };
			}, ctx);
			const pin = { folder, workspace, session, main: "1" };
			writeFileSync(join(dir, "coordinator.json"), JSON.stringify(pin), { mode: 0o600 });
			const child = spawn(process.execPath, [resolve(plugin, "../src/runner.ts")], {
				cwd: folder,
				env: { HOME: home, PATH: process.env.PATH, GIT_ALLOW_PROTOCOL: "file", GH_HOST: "127.0.0.1" },
				stdio: ["ignore", "pipe", "inherit"],
			});
			try {
				await Promise.race([
					once(child.stdout, "data"),
					once(child, "exit").then(() => assert.fail("runner exited")),
				]);
				await server.host.root(
					async (c) =>
						(await c.get(SessionControl, { session })).send(
							{ text: "Initialize", requestId: "init", author: by },
							c,
						),
					ctx,
				);
				const start = () =>
					server.host.root(
						async (c) =>
							(await c.get(CoordinatorTool, {})).invoke(
								{
									conversation: "1",
									args: JSON.stringify({
										action: "start",
										task: "Review",
										startPhase: "review",
										branch: "feature",
										worktree,
									}),
								},
								c,
							),
						ctx,
						{ principal: { kind: "worker", session } },
					);
				const list = () =>
					new Promise<{ session: SessionId; ticket: string }[]>((ok, fail) => {
						const req = request(
							{ socketPath: join(dir, `${session}.runner`), method: "POST", path: "/delivery" },
							(res) => {
								let data = "";
								res.on("data", (part) => {
									data += part;
								});
								res.on("end", () =>
									res.statusCode === 200 ? ok(JSON.parse(data)) : fail(new Error("runner refused")),
								);
							},
						);
						req.on("error", fail);
						req.end(JSON.stringify({ pin, op: "list" }));
					});
				for (let i = 0; i < 100; i++) {
					const state = await server.host.root(
						async (c) => (await c.get(SessionControl, { session })).answer({ entries: 10 }, c),
						ctx,
					);
					if (state.state === "idle" && state.answers.length) break;
					await delay(50);
				}
				assert.match(await start(), /Roam session/);
				let [job] = await list();
				for (let i = 0; !job && i < 80; i++) {
					await delay(25);
					[job] = await list();
				}
				assert.ok(job);
				writeFileSync(ticketFile, job.ticket);
				assert.notEqual(job.session, session);
				await assert.rejects(start());
				const stale = () =>
					server.host.root(
						async (c) =>
							(await c.get(DeliveryTool, {})).report(
								{ conversation: "1", ticket: job.ticket, result: '{"answer":"forged"}' },
								c,
							),
						ctx,
						{ principal: { kind: "worker", session } },
					);
				await assert.rejects(stale());
				for (let i = 0; i < 160; i++) {
					const card = (await snapshot(dir)).projects[0]?.cards.find((c) => c.flow?.session === job.session);
					if (card?.flow?.step === "writing PR description") break;
					if (card?.tier === 0 || i === 159) assert.fail(`Review did not advance: ${card?.label}`);
					await delay(150);
				}
				// The next turn only says "Done": idle is not a completion receipt.
				for (let i = 0; i < 120; i++) {
					const card = (await snapshot(dir)).projects[0]?.cards.find((c) => c.flow?.session === job.session);
					if (card?.flow?.state === "attention") {
						assert.match(card.detail || "", /without a step report/);
						break;
					}
					if (i === 119) assert.fail("A missing report must park");
					await delay(150);
				}
				assert.equal(existsSync(join(worktree, "forbidden")), false);
				assert.deepEqual(server.errors, []);
			} finally {
				if (child.exitCode === null) {
					const exit = once(child, "exit");
					child.kill();
					await exit;
				}
			}
		} finally {
			await server.close(ctx);
		}
	},
);
