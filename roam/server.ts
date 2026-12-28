import { defineFacet, untilAborted } from "@earendil-works/pi-roam/v1";
import { admitOwner, serveSelections } from "@earendil-works/pi-roam/v1/server";
import { call, snapshot } from "./bridge.ts";
import { codingProjects, Desk, Pulse, sessions } from "./contract.ts";
import { dir, library, pulse, savedProjects } from "./local.ts";

export default defineFacet((host) => {
	serveSelections(host, [codingProjects, sessions]);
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
