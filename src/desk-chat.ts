import { randomUUID } from "node:crypto";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Coordinator, DeskRequest, Exchange } from "../roam/model.ts";

type Manager = ExtensionContext["sessionManager"];
const REQUEST = "shepherd-roam-request";
const PREFIX = "Private request from the Roam owner (not a flow approval or public reply):\n\n";

/** Only show Roam-initiated exchanges, never a nearby terminal, wake, tool or thinking message. */
export function recentExchanges(entries: ReturnType<Manager["buildSessionProjection"]>["entries"]): Exchange[] {
	const recent: Exchange[] = [];
	let pending: Exchange | undefined;
	for (const { sourceEntry, messages } of entries) {
		if (sourceEntry.type === "custom_message" || (sourceEntry.type === "message" && sourceEntry.message.role === "user")) {
			pending = undefined;
			if (sourceEntry.type !== "custom_message" || sourceEntry.customType !== REQUEST) continue;
			const prompt = messages[0]?.role === "custom" ? messages[0].content : undefined;
			if (typeof prompt !== "string" || !prompt.startsWith(PREFIX)) continue;
			pending = { at: Date.parse(sourceEntry.timestamp), question: prompt.slice(PREFIX.length) };
			recent.push(pending);
			continue;
		}
		if (!pending || sourceEntry.type !== "message") continue;
		const message = messages[0];
		if (message?.role !== "assistant" || message.stopReason !== "stop" || message.endTurn === false ||
			message.content.some(c => c.type === "toolCall")) continue;
		const text = message.content.flatMap(c => c.type === "text" ? [c.text] : []).join("\n");
		pending.answer = text.length > 12000 ? `${text.slice(0, 12000)}… (continued in Pi)` : text;
		pending = undefined;
	}
	return recent.slice(-5).reverse();
}

/** A send is for this session and this idle turn only. No deferred delivery or automatic retries. */
export function deskChat(manager: Manager, blocked: () => string | undefined) {
	let token = randomUUID();
	let leaf: string | null | undefined;
	let recent: Exchange[] = [];
	function view(): Coordinator {
		const reason = blocked();
		const current = manager.getLeafId();
		if (leaf !== current && (!reason || leaf === undefined)) {
			token = randomUUID();
			recent = recentExchanges(manager.buildSessionProjection().entries);
			leaf = current;
		}
		return { token, blocked: reason, recent };
	}
	return {
		view,
		take(request: DeskRequest) {
			const now = view();
			if (now.blocked || now.token !== request.token || request.id || !request.message.trim()) throw new Error("Session changed");
			token = randomUUID();
			// Show the in-flight request until the next idle projection replaces it with Pi's persisted turn.
			const question = request.message.trim();
			recent = [{ question, at: Date.now() }, ...recent.slice(0, 4)];
			return { customType: REQUEST, content: PREFIX + question, display: true };
		},
	};
}
