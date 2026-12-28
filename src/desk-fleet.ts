import { randomUUID } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Fleet } from "../roam/model.ts";

/** Read only the current session's public display projection. No child IDs, task text or transcripts. */
export function deskFleet(events: ExtensionAPI["events"]) {
	let dirty = true;
	let fleet: Fleet | undefined;
	let cancel: (() => void) | undefined;
	const invalidate = () => { dirty = true; };
	const subscriptions = ["subagents:rpc:v1:ready", "subagent:jobs-changed", "subagent:async-started", "subagent:async-complete",
		"subagent:process-terminal", "subagent:child-status"].map(name => events.on(name, invalidate));
	return {
		invalidate,
		// Coalesce bursts until a page actually requests another snapshot. Never block the desk on an optional extension.
		read() {
			if (!dirty || cancel) return fleet;
			dirty = false;
			const requestId = randomUUID();
			const off = events.on(`subagents:rpc:v1:reply:${requestId}`, payload => {
				cancel?.();
				const reply = payload as { success?: boolean; data?: { fleet?: Fleet & { version: number } } };
				const dto = reply?.success && reply.data?.fleet;
				if (!dto || dto.version !== 1 || !Array.isArray(dto.entries)) return;
				fleet = { omitted: dto.omitted, entries: dto.entries.map(({key, agent, role, model, startedAt}) => ({key, agent, role, model, startedAt})) };
			});
			const timer = setTimeout(() => cancel?.(), 3000).unref();
			cancel = () => { off(); clearTimeout(timer); cancel = undefined; fleet = undefined; };
			events.emit("subagents:rpc:v1:request", { version: 1, requestId, method: "status", params: {} });
			return fleet;
		},
		stop() {
			cancel?.();
			for (const off of subscriptions) off();
		},
	};
}
