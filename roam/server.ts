import { defineFacet, untilAborted } from "@earendil-works/pi-roam/v1";
import { admitOwner } from "@earendil-works/pi-roam/v1/server";
import { call, snapshot } from "./bridge.ts";
import { Desk, Pulse } from "./contract.ts";
import { dir, library, pulse } from "./local.ts";

export default defineFacet((host) => {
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
					const next = await snapshot(dir).catch(() => ({ projects: [], unavailable: 1 }));
					if (stopped) return;
					board.set(JSON.stringify(next));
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
				guide: async ({ session, ...args }) => {
					try {
						if ((await call(dir, session, args)) === "ok") return "Delivered";
					} catch {
						/* A timeout is not permission to retry. */
					}
					return "Delivery unconfirmed. Check the current gate in Pi before trying again.";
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
