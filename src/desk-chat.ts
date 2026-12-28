import { randomUUID } from "node:crypto";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Coordinator, DeskRequest, Exchange } from "../roam/model.ts";

type Manager = ExtensionContext["sessionManager"];
const REQUEST = "shepherd-roam-request";
const PREFIX = "Private request from the Roam owner (not a flow approval or public reply):\n\n";

type Entries = ReturnType<Manager["buildSessionProjection"]>["entries"];

// The normal board must never include a terminal exchange. Only the explicit import preview opts into it.
function exchanges(entries: Entries, scope: "roam" | "handoff"): Exchange[] {
	const turns: Exchange[] = [];
	let pending: Exchange | undefined;
	for (const { sourceEntry, messages } of entries) {
		const msg = messages[0];
		if (sourceEntry.type === "custom_message" || (sourceEntry.type === "message" && sourceEntry.message.role === "user")) {
			pending = undefined; // Even an omitted input or unrelated wake ends the previous exchange.
			let question: string | undefined;
			if (sourceEntry.type === "custom_message" && sourceEntry.customType === REQUEST && msg?.role === "custom" &&
				typeof msg.content === "string" && msg.content.startsWith(PREFIX)) {
				question = msg.content.slice(PREFIX.length);
			} else if (scope === "handoff" && msg?.role === "user") {
				question = typeof msg.content === "string" ? msg.content : msg.content.flatMap(p => p.type === "text" ? [p.text] : []).join("\n");
			}
			if (question) {
				pending = { at: Date.parse(sourceEntry.timestamp), question };
				turns.push(pending);
			}
			continue;
		}
		if (!pending || sourceEntry.type !== "message" || msg?.role !== "assistant") continue;
		if (msg.stopReason !== "stop" || msg.endTurn === false || msg.content.some(c => c.type === "toolCall")) continue;
		const text = msg.content.flatMap(c => c.type === "text" ? [c.text] : []).join("\n");
		pending.answer = scope === "roam" && text.length > 12000 ? `${text.slice(0, 12000)}… (continued in Pi)` : text;
		pending = undefined;
	}
	return turns;
}

export function recentExchanges(entries: Entries): Exchange[] {
	return exchanges(entries, "roam").slice(-5).reverse();
}

/** Active projection only, not raw JSONL, abandoned branches or messages removed by context edits. */
export function handoffText(entries: Entries): string {
	const summary = entries.findLast(e => e.messages[0]?.role === "compactionSummary")?.messages[0];
	const sections: string[] = [];
	if (summary?.role === "compactionSummary" && summary.summary) {
		const recap = summary.summary.length > 16000 ? summary.summary.slice(0, 15900) + "\n[Summary shortened]" : summary.summary;
		sections.push(`Earlier CLI summary:\n${recap}`);
	}
	// Fit whole exchanges newest first, leaving room for the omission notice and the next user request.
	const turns = exchanges(entries, "handoff").filter(t => t.answer);
	let room = 47800 - (sections[0]?.length ?? 0);
	const selected: string[] = [];
	for (const { question, answer } of turns.reverse()) {
		const turn = `User: ${question}\n\nAssistant: ${answer}`;
		if (turn.length + 2 > room) break;
		selected.push(turn);
		room -= turn.length + 2;
	}
	if (!sections.length && !selected.length) return "";
	if (selected.length < turns.length) sections.push(`[${turns.length - selected.length} earlier exchanges omitted]`);
	return sections.concat(selected.reverse()).join("\n\n");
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
		return { token, canPreview: true, blocked: reason, recent };
	}
	return {
		view,
		handoff() {
			if (blocked()) throw new Error("Wait until Pi is idle before exporting");
			return handoffText(manager.buildSessionProjection().entries);
		},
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
