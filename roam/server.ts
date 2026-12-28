import { type Ctx, defineFacet, type PiRoamPrincipal, sessionOf, untilAborted } from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import {
	admitOwner,
	makeWorkspace,
	OneThing,
	ServerRuntime,
	serveMarks,
	serveSelections,
	Things,
	WorkspaceKindOf,
} from "@earendil-works/pi-roam/v1/server";
import { nearestDefaults } from "@earendil-works/pi-roam/v1/server/sessions";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { call, snapshot } from "./bridge.ts";
import {
	allMainThreads,
	codingProjects,
	Desk,
	Pulse,
	primary,
	primarySessions,
	SeedConversation,
	StartConversation,
	sessions,
} from "./contract.ts";
import { coordinate, unavailableDeliveries } from "./coordinator.ts";
import { dir, library, pulse, savedProjects } from "./local.ts";

export default defineFacet((host) => {
	coordinate(host);
	serveMarks(host, [primary]);
	serveSelections(host, [codingProjects, sessions, primarySessions, allMainThreads]);
	host.serve(
		StartConversation,
		({ workspace }, principal, _admitted, self) => {
			const runtime = self.registry(ServerRuntime);
			const project = self.get(WorkspaceKindOf, { workspace });
			const device = self.get(OneThing, { kind: ThisDevice.name });
			const location = async (folder: string, ctx: Ctx<PiRoamPrincipal>) => {
				const defaults = await nearestDefaults(workspace, ctx);
				const choice = defaults.location;
				if (
					project.kind.value !== Project.name ||
					choice?.kind !== "folder" ||
					choice.location.machine !== device.thing.value ||
					choice.location.folder !== folder
				)
					throw new Error("Project location changed");
				return choice;
			};
			let making = false;
			return {
				preview: async ({ session }, ctx) => {
					const source = JSON.parse(await call(dir, session, "handoff"));
					await location(source.folder, ctx);
					return source.text;
				},
				// Old clients explicitly promised private imports.
				create: async ({ text, folder, model, shared = false }, ctx) => {
					if (principal.kind !== "person" || making) throw new Error("Cannot start a conversation now");
					making = true;
					try {
						const place = await location(folder, ctx);
						const made = await makeWorkspace(
							await ctx.get(Things, {}),
							SessionWorkspace,
							{
								workspace,
								name: "Project conversation",
								input: { shared, location: place, model },
								by: { kind: "person", person: principal.person },
							},
							ctx,
						);
						const session = sessionOf(made.workspace);
						// A client never chooses the target of a history write. Only the session just made can receive it.
						if (text) {
							try {
								await runtime.value.host.root(
									async (root) => (await root.get(SeedConversation, { session })).seed({ text }, root),
									ctx,
								);
							} catch {
								return { session, imported: false };
							}
						}
						return { session, imported: true };
					} finally {
						making = false;
					}
				},
			};
		},
		{ admit: admitOwner },
	);
	host.serve(
		Pulse,
		() => ({
			input: async () => {
				await pulse();
				return null;
			},
		}),
		{ admit: admitOwner },
	);
	host.serve(
		Desk,
		(_params, _principal, _admitted, self) => {
			const board = self.writable("");
			let catalog: Awaited<ReturnType<typeof library>> | undefined;
			self.onLive(async (ctx) => {
				let timer: ReturnType<typeof setTimeout>;
				let stopped = false;
				const refresh = async () => {
					const [next, folders] = await Promise.all([
						snapshot(dir).catch(() => ({ projects: [], unavailable: 1 })),
						savedProjects().catch(() => []),
					]);
					if (stopped) return;
					for (const p of next.projects) {
						for (const c of p.cards) {
							if (c.flow?.session && c.flow.state === "working" && unavailableDeliveries.has(c.flow.session)) {
								c.label = "PR session unavailable";
								c.hint = "Check its location, access and runner";
								c.tier = 0;
							}
						}
					}
					board.set(JSON.stringify({ ...next, folders }));
					timer = setTimeout(refresh, 5000);
				};
				void refresh();
				await untilAborted(ctx).finally(() => {
					stopped = true;
					clearTimeout(timer);
				});
			});
			return {
				board: self.derive([board], ([value]) => value),
				act: async ({ session, ...args }) => {
					try {
						const result = await call(dir, session, args);
						if (result === "ok" || result === "changed") return result;
					} catch {
						/* A timeout is not permission to retry. */
					}
					return "unknown";
				},
				library: async () => {
					catalog = await library();
					return JSON.stringify(catalog.reports);
				},
				read: async ({ path }) => {
					catalog ??= await library();
					return catalog.read(path);
				},
			};
		},
		{ admit: admitOwner },
	);
});
