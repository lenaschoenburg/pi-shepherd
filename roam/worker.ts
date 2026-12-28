import { contribute, defineFacet, untilAborted } from "@earendil-works/pi-roam/v1";
import { SessionHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { pulse } from "./local.ts";
import { deskPlugin } from "./plugin.ts";

// A held tab or a future wake deadline is not work. Only count a runnable harness.
export default defineFacet((host) => {
	contribute(host, deskPlugin.id("activity"), (self) => {
		const harness = self.registry(SessionHarness);
		self.onLive(async (ctx) => {
			const timer = setInterval(() => {
				if (harness.value?.active.value) void pulse().catch(() => {});
			}, 15000);
			await untilAborted(ctx).finally(() => clearInterval(timer));
		});
	});
});
