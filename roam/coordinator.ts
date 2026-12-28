import { readFileSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import {
	allow,
	type Ctx,
	constant,
	contribute,
	deny,
	type FacetHost,
	type PiRoamPrincipal,
	type SessionId,
	until,
	untilAborted,
	Workspace,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import {
	callerKey,
	makeWorkspace,
	OneThing,
	ServerRuntime,
	SessionAccess,
	Things,
} from "@earendil-works/pi-roam/v1/server";
import { nearestDefaults } from "@earendil-works/pi-roam/v1/server/sessions";
import {
	AgentKind,
	type ConversationInfo,
	ROOT_MAIN,
	SessionControl,
	SessionWorkspace,
} from "@earendil-works/pi-roam/v1/sessions";
import { CoordinatorTool, DeliveryTool, DeliveryTurn, DreamHistory } from "./contract.ts";
import { assignment, type DeliveryJob } from "./delivery.ts";
import { dir, pulse } from "./local.ts";
import { deskPlugin } from "./plugin.ts";
import { forSession, pins, type Route } from "./route.ts";

function call(pin: Route, path: "/tick" | "/tool" | "/history" | "/delivery" | "/prepare", body: object) {
	return new Promise<string>((resolve, reject) => {
		const req = request(
			{
				socketPath: join(dir, `${pin.session}.runner`),
				method: "POST",
				path,
				agent: false,
				signal: AbortSignal.timeout(path === "/tick" ? 5000 : 120000),
			},
			(res) => {
				let result = "";
				res.setEncoding("utf8");
				res.on("data", (chunk) => {
					result += chunk;
				});
				res.on("error", reject);
				res.on("end", () =>
					res.statusCode === 200 ? resolve(result) : reject(new Error("Runner refused the request")),
				);
			},
		);
		req.on("error", reject);
		req.end(JSON.stringify({ pin, ...body }));
	});
}

// Use the same small display projection as the CLI. Never forward messages, tool names,
// failure details or Durable conversation IDs to the desk.
export function activeAgents(rows: readonly ConversationInfo[], main: string) {
	const active = rows.filter((row) => row.conversation !== main && row.run.kind === "busy");
	const entries = active.slice(0, 12).map((row, i) => ({
		key: String(i),
		agent: row.name || "Subagent",
		model: row.model?.model,
		startedAt: row.run.kind === "busy" ? (row.run.work?.startedAt ?? 0) : 0,
	}));
	return { entries, omitted: active.length - entries.length };
}

// Roam controls visibility and who can speak to the agent. The host pin, not
// a private flag or a personal Main mark, binds automation to an exact session.
async function target(pin: Route, root: Ctx<PiRoamPrincipal>, job?: DeliveryJob) {
	const session = (job?.session ?? pin.session) as SessionId;
	const workspace = pin.workspace as WorkspaceId;
	const project = (await root.get(Workspace, { workspace })).info.value;
	const child = (await root.get(Workspace, { workspace: session })).info.value;
	if (
		!project.present ||
		project.kind !== Project.name ||
		!child.present ||
		child.kind !== SessionWorkspace.name ||
		child.parent !== workspace
	)
		throw new Error("Not a direct project session");
	const defaults = (await nearestDefaults(workspace, root)).location;
	const machine = (await root.get(OneThing, { kind: ThisDevice.name })).thing.value;
	if (defaults?.kind !== "folder" || defaults.location.machine !== machine || defaults.location.folder !== pin.folder)
		throw new Error("Project moved");
	const access = await root.get(SessionAccess, { session, callerKey: callerKey({ kind: "server" }) });
	const answer = await until(access.answer, (v) => v !== undefined, root);
	if (!answer) throw new Error("No session access");
	const owner = await (await root.get(Things, {})).owner({}, root);
	const agent = await root.get(AgentKind.contract, { workspace: session, thing: answer.agentThing });
	const main = await until(agent.main, (v) => v !== undefined, root);
	const rows = (await until(agent.conversations, (v) => v !== undefined, root)).rows;
	const current = rows.find((row) => row.conversation === main);
	const location =
		current?.location ?? (job && !rows.length ? await until(agent.location, (v) => v !== undefined, root) : null);
	if (
		!main ||
		main !== (job?.main ?? pin.main) ||
		location?.folder !== (job?.folder ?? pin.folder) ||
		location.machine !== machine
	)
		throw new Error("Conversation moved");
	return {
		session,
		main,
		owner,
		machine: location.machine,
		model: current?.model,
		agent,
		rows,
		stopped: current?.run.kind === "stopped",
		failed: current?.run.kind === "failed",
		fleet: activeAgents(rows, main),
		busy: rows.some((row) => row.run.kind === "busy"),
	};
}

type Root = Ctx<PiRoamPrincipal>;
type Identity = Pick<DeliveryJob, "session" | "ticket"> & { flowId?: string };
function current(pin: Route) {
	if (JSON.stringify(forSession(dir, pin.session)) !== JSON.stringify(pin)) throw new Error("Project pin changed");
}
async function lookup(pin: Route, key: Identity, root: Root, workerPid?: number) {
	current(pin);
	const job: DeliveryJob = JSON.parse(await call(pin, "/delivery", { op: "lookup", ...key, workerPid }));
	if (
		job.session !== key.session ||
		job.ticket !== key.ticket ||
		job.workspace !== pin.workspace ||
		job.coordinator !== pin.session ||
		job.session === pin.session ||
		readFileSync(join(dir, `${job.session}.pr`), "utf8") !== pin.session
	)
		throw new Error("Invalid PR assignment");
	const live = await target(pin, root, job);
	current(pin);
	return { job, live };
}

// Serialize starts on this host. Every runner, including a legacy flow, owns
// its checkout until terminal. A failed create never sends an assignment.
let starting = false;
async function startDelivery(pin: Route, args: Record<string, unknown>, root: Root) {
	if (starting) throw new Error("Another delivery is starting; retry shortly");
	starting = true;
	try {
		const { folder, repo } = JSON.parse(await call(pin, "/prepare", { args }));
		const all = pins(dir);
		if (all.reserved.has(folder)) throw new Error("Use a separate Git worktree");
		const owners: { worktree: string; repo: string; number?: number; branch: string }[] = (
			await Promise.all(
				[...all.routes.values()].map(async (p) => JSON.parse(await call(p, "/delivery", { op: "owners" }))),
			)
		).flat();
		if (
			owners.some(
				(o) =>
					o.worktree === folder ||
					(o.repo.toLowerCase() === repo.toLowerCase() &&
						(o.branch === args.branch || (args.prNumber && o.number === args.prNumber))),
			)
		) {
			throw new Error("Already owned by another delivery");
		}
		const parent = await target(pin, root);
		current(pin);
		const { workspace } = await makeWorkspace(
			await root.get(Things, {}),
			SessionWorkspace,
			{
				workspace: pin.workspace as WorkspaceId,
				name: `${args.prNumber ? `#${args.prNumber} · ` : ""}${args.title || args.branch}`.slice(0, 150),
				input: {
					shared: false,
					location: { kind: "folder", location: { machine: parent.machine, folder } },
					model: parent.model,
				},
				by: { kind: "plugin", plugin: deskPlugin.name },
			},
			root,
		);
		current(pin);
		// Only a role hint for the worker's tool filter. The runner's current
		// assignment, not this file, is the authority for every write and report.
		writeFileSync(join(dir, `${workspace}.pr`), pin.session, { mode: 0o600, flag: "wx" });
		const delivery = { coordinator: pin.session, workspace: pin.workspace, session: workspace, main: ROOT_MAIN };
		return await call(pin, "/tool", { args: { ...args, repo, worktree: folder }, delivery });
	} finally {
		starting = false;
	}
}

async function reportStep(pin: Route, key: Identity, conversation: string, result: string, root: Root) {
	const { job, live } = await lookup(pin, key, root);
	if (live.main !== conversation) throw new Error("Not the assigned main");
	const data = JSON.parse(result);
	if (job.step === "review" && !data.blocked) {
		const settings = (await until(live.agent.settings, (v) => v !== undefined, root)).rows;
		const reviewer = settings.find((row) => row.name === `review-${key.ticket.split(":")[1]}`);
		const row = live.rows.find((r) => r.conversation === reviewer?.conversation);
		if (
			!reviewer ||
			reviewer.conversation === live.main ||
			reviewer.forkedAt !== undefined ||
			reviewer.tools?.length !== 1 ||
			reviewer.tools[0] !== "read" ||
			!row ||
			row.run.kind !== "idle" ||
			row.location?.folder !== job.folder ||
			row.location.machine !== live.machine
		)
			throw new Error("Expected a fresh read-only reviewer");
		const answer = await (await root.get(SessionControl, { session: live.session })).answer(
			{ conversation: reviewer.conversation, entries: 8 },
			root,
		);
		if (answer.state !== "idle" || !answer.answers.length) throw new Error("No final review");
		data.answer = answer.answers.at(-1)!.text;
	}
	current(pin);
	await call(pin, "/delivery", { op: "report", ...key, result: data });
}

// Acceptance, an explicit report and a settled turn are three different facts.
// A lost send acknowledgement reuses the ticket, even across server restarts.
async function drive(pin: Route, key: Identity, root: Root) {
	const { job, live } = await lookup(pin, key, root);
	if (live.busy) return;
	const turn = await root.get(DeliveryTurn, { session: live.session });
	if (!job.sent) await pulse();
	const status = await turn.check(
		{
			main: live.main,
			ticket: job.ticket,
			folder: job.folder,
			step: job.step,
			...(!job.sent ? { prompt: assignment(job) } : {}),
		},
		root,
	);
	if (!job.sent) await call(pin, "/delivery", { op: "sent", ...key });
	if (status !== "done" && status !== "unanswered") return;
	const verified = await lookup(pin, key, root);
	if (verified.live.busy) return;
	const ok = status === "done" && verified.job.reported;
	await call(pin, "/delivery", { op: ok ? "finish" : "block", ...key });
}

// Only non-sensitive connection status reaches the owner dashboard.
export const unavailableDeliveries = new Set<string>();
export function coordinate(host: FacetHost<PiRoamPrincipal>) {
	host.serve(
		DeliveryTool,
		(_params, principal, _admitted, self) => {
			const runtime = self.registry(ServerRuntime);
			return {
				write: async ({ coordinator, conversation }, ctx) =>
					runtime.value.host.root(async (root) => {
						const pin = forSession(dir, coordinator);
						if (!pin || principal.kind !== "worker") throw new Error("Not a delivery");
						const refs: Identity[] = JSON.parse(await call(pin, "/delivery", { op: "list" }));
						const ref = refs.find((r) => r.session === principal.session);
						if (!ref) throw new Error("No current assignment");
						const worker = (await runtime.value.runner(root))?.state()[principal.session];
						if (!worker || worker.status !== "running") throw new Error("PR worker unavailable");
						const { job, live } = await lookup(pin, ref, root, worker.pid);
						if (
							live.main !== conversation ||
							job.reported ||
							!["implement", "simplify", "bot_fix", "human_fix", "revise"].includes(job.step)
						)
							throw new Error("Only an assigned PR writer can edit or build");
						return null;
					}, ctx),
				report: async ({ conversation, ticket, result }, ctx) =>
					runtime.value.host.root(async (root) => {
						const pin = forSession(dir, ticket.split(":")[0]);
						if (!pin || principal.kind !== "worker") throw new Error("No PR assignment");
						await reportStep(pin, { session: principal.session, ticket }, conversation, result, root);
						return null;
					}, ctx),
			};
		},
		{ admit: (_params, p) => constant(p.kind === "worker" ? allow({}) : deny("Workers only")) },
	);
	host.serve(
		CoordinatorTool,
		(_params, principal, _admitted, self) => {
			const runtime = self.registry(ServerRuntime);
			return {
				invoke: async ({ args, conversation }, ctx) =>
					runtime.value.host.root(async (root) => {
						const pin = principal.kind === "worker" && forSession(dir, principal.session);
						if (!pin || (await target(pin, root)).main !== conversation)
							throw new Error("Not the project coordinator");
						const input = JSON.parse(args);
						// An archived session has no live worker to acknowledge Stop. Only
						// revoke its exact sleep after the worker has exited; never reassign it.
						if (input.action === "control" && input.command === "pause" && input.flowId) {
							const jobs: Identity[] = JSON.parse(await call(pin, "/delivery", { op: "list" }));
							const key = jobs.find((j) => j.flowId === input.flowId);
							if (key) {
								const runner = await runtime.value.runner(root);
								const state = runner?.state()[key.session as SessionId];
								if (!runner || (state && state.status !== "failed"))
									throw new Error("Stop the PR worker in Roam first");
								current(pin);
								await call(pin, "/delivery", { op: "revoke", session: key.session, ticket: key.ticket });
								return JSON.stringify({
									output: [
										{
											type: "text",
											text: "Revoked the inactive PR assignment. Inspect the paused flow before resuming.",
										},
									],
								});
							}
						}
						return input.action === "start"
							? startDelivery(pin, input, root)
							: call(pin, "/tool", { args: input });
					}, ctx),
			};
		},
		{
			admit: (_params, principal) =>
				constant(
					principal.kind === "worker" && forSession(dir, principal.session)
						? allow({})
						: deny("Only the pinned worker"),
				),
		},
	);

	// Host lifetime, not Desk.onLive (a page) or a session worker (evicted while idle).
	contribute(host, deskPlugin.id("coordinator"), (self) => {
		const runtime = self.registry(ServerRuntime);
		self.onLive(async (ctx) => {
			// Keep acknowledgements and in-flight requests separate. A blocked worker must
			// neither acknowledge another project's wake nor hold up its heartbeat.
			const states = new Map<string, { pending: boolean; ack?: string; warning?: string }>();
			const tick = async (pin: Route) => {
				const key = JSON.stringify(pin);
				const state = states.get(key) ?? { pending: false };
				if (state.pending) return;
				state.pending = true;
				states.set(key, state);
				try {
					await runtime.value.host.root(async (root) => {
						const { session, main, owner, stopped, busy, failed, fleet } = await target(pin, root);
						const next = JSON.parse(await call(pin, "/tick", { busy, ack: state.ack, stopped, failed, fleet }));
						state.ack = undefined;
						if (!next) return;
						if (next.history) {
							const { id, after } = next.history;
							const history = await root.get(DreamHistory, { session });
							const rows = JSON.parse(await history.read({ owner, main, after }, root));
							if ((await target(pin, root)).main !== main) throw new Error("Coordinator changed");
							await call(pin, "/history", { id, rows });
							return;
						}
						const control = await root.get(SessionControl, { session });
						const live = await target(pin, root);
						if (
							live.main !== main ||
							live.busy ||
							live.stopped ||
							JSON.stringify(forSession(dir, session)) !== key
						)
							return;
						await pulse();
						await control.send(
							{
								conversation: main,
								author: { kind: "plugin", plugin: deskPlugin.name, name: "Shepherd" },
								text: next.text,
								requestId: next.requestId,
								whenBusy: "followUp",
							},
							root,
						);
						state.ack = next.requestId;
					}, ctx);
					state.warning = undefined;
				} catch (err) {
					const reason = String(err).slice(0, 160);
					if (reason !== state.warning) console.warn("Shepherd coordinator:", pin.session, reason);
					state.warning = reason;
				} finally {
					state.pending = false;
				}
			};
			const busySteps = new Set<string>();
			const warned = unavailableDeliveries;
			const deliveries = async (pin: Route) => {
				const refs: Identity[] = JSON.parse(await call(pin, "/delivery", { op: "list" }));
				for (const ref of refs) {
					if (busySteps.has(ref.ticket)) continue;
					busySteps.add(ref.ticket);
					void runtime.value.host
						.root((root) => drive(pin, ref, root), ctx)
						.then(() => warned.delete(ref.session))
						.catch(() => {
							if (!warned.has(ref.session))
								console.warn("Shepherd: check PR session location, access and runner", ref.session);
							warned.add(ref.session);
						})
						.finally(() => busySteps.delete(ref.ticket));
				}
			};
			const refresh = () => {
				try {
					for (const pin of pins(dir).routes.values()) {
						void tick(pin);
						void deliveries(pin).catch(() => {});
					}
				} catch {
					// A temporarily inaccessible host directory is not permission to reuse old routes.
				}
			};
			refresh();
			const timer = setInterval(refresh, 3500);
			await untilAborted(ctx).finally(() => clearInterval(timer));
		});
	});
}
