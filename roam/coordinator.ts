import { request } from "node:http";
import { join } from "node:path";
import {
	allow,
	type Ctx,
	constant,
	contribute,
	deny,
	type FacetHost,
	NO_THING,
	type PiRoamPrincipal,
	type SessionId,
	ShareList,
	until,
	untilAborted,
	Workspace,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { callerKey, OneThing, ServerRuntime, SessionAccess, Things } from "@earendil-works/pi-roam/v1/server";
import { nearestDefaults } from "@earendil-works/pi-roam/v1/server/sessions";
import { AgentKind, SessionControl, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { CoordinatorTool, DreamHistory } from "./contract.ts";
import { dir, pulse } from "./local.ts";
import { deskPlugin } from "./plugin.ts";
import { type Route, route } from "./route.ts";

function call(pin: Route, path: "/tick" | "/tool" | "/history", body: object) {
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

// Re-read Roam's live ownership and location on both paths. A personal Main mark never grants authority.
async function target(pin: Route, root: Ctx<PiRoamPrincipal>) {
	const session = pin.session as SessionId;
	const workspace = pin.workspace as WorkspaceId;
	const project = (await root.get(Workspace, { workspace })).info.value;
	const child = (await root.get(Workspace, { workspace: session })).info.value;
	if (
		!project.present ||
		project.kind !== Project.name ||
		!project.private ||
		!child.present ||
		child.kind !== SessionWorkspace.name ||
		child.parent !== workspace ||
		!child.private
	)
		throw new Error("Not a private project session");
	const defaults = (await nearestDefaults(workspace, root)).location;
	const machine = (await root.get(OneThing, { kind: ThisDevice.name })).thing.value;
	if (defaults?.kind !== "folder" || defaults.location.machine !== machine || defaults.location.folder !== pin.folder)
		throw new Error("Project moved");
	const access = await root.get(SessionAccess, { session, callerKey: callerKey({ kind: "server" }) });
	const answer = await until(access.answer, (v) => v !== undefined, root);
	if (!answer) throw new Error("No session access");
	const owner = await (await root.get(Things, {})).owner({}, root);
	for (const thing of [NO_THING, answer.agentThing] as const) {
		const share = await root.get(ShareList, { workspace: session, thing });
		const list = await until(share.list, () => true, root);
		if (
			list.rows.some(
				({ party }) =>
					!(
						(party.kind === "person" && party.person === owner) ||
						(party.kind === "agent" && party.session === session)
					),
			)
		)
			throw new Error("Shared coordinator");
	}
	const agent = await root.get(AgentKind.contract, { workspace: session, thing: answer.agentThing });
	const main = await until(agent.main, (v) => v !== undefined, root);
	const rows = (await until(agent.conversations, (v) => v !== undefined, root)).rows;
	const current = rows.find((row) => row.conversation === main);
	if (
		!main ||
		main !== pin.main ||
		!current ||
		current.location?.folder !== pin.folder ||
		current.location.machine !== machine
	)
		throw new Error("Conversation moved");
	return {
		session,
		main,
		owner,
		stopped: current.run.kind === "stopped",
		busy: rows.some((row) => row.run.kind === "busy"),
	};
}

export function coordinate(host: FacetHost<PiRoamPrincipal>) {
	host.serve(
		CoordinatorTool,
		(_params, principal, _admitted, self) => {
			const runtime = self.registry(ServerRuntime);
			return {
				invoke: async ({ args, conversation }, ctx) =>
					runtime.value.host.root(async (root) => {
						const pin = route(dir);
						if (
							!pin ||
							principal.kind !== "worker" ||
							principal.session !== pin.session ||
							(await target(pin, root)).main !== conversation
						)
							throw new Error("Not the project coordinator");
						return call(pin, "/tool", { args: JSON.parse(args) });
					}, ctx),
			};
		},
		{
			admit: (_params, principal) =>
				constant(
					principal.kind === "worker" && principal.session === route(dir)?.session
						? allow({})
						: deny("Only the pinned worker"),
				),
		},
	);

	// Host lifetime, not Desk.onLive (a page) or a session worker (evicted while idle).
	contribute(host, deskPlugin.id("coordinator"), (self) => {
		const runtime = self.registry(ServerRuntime);
		self.onLive(async (ctx) => {
			let timer: ReturnType<typeof setTimeout>;
			let ack: string | undefined;
			let warning = "";
			const tick = async () => {
				try {
					const pin = route(dir);
					if (pin)
						await runtime.value.host.root(async (root) => {
							const { session, main, owner, stopped, busy } = await target(pin, root);
							const next = JSON.parse(await call(pin, "/tick", { busy, ack, stopped }));
							ack = undefined;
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
								JSON.stringify(route(dir)) !== JSON.stringify(pin)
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
							ack = next.requestId;
						}, ctx);
					warning = "";
				} catch (err) {
					const reason = String(err).slice(0, 160);
					if (reason !== warning) console.warn("Shepherd coordinator:", reason);
					warning = reason;
				}
				if (!ctx.abortSignal?.aborted) timer = setTimeout(tick, 3500);
			};
			void tick();
			await untilAborted(ctx).finally(() => clearTimeout(timer));
		});
	});
}
