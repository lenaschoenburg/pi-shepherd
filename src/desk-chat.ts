import { randomUUID } from "node:crypto";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { HISTORY_LIMIT, type Coordinator, type DeskRequest, type Exchange } from "../roam/model.ts";

type Manager = ExtensionContext["sessionManager"];
const REQUEST = "shepherd-roam-request";
const PREFIX = "Private request from the Roam owner (not a flow approval or public reply):\n\n";

type Entries = ReturnType<Manager["buildSessionProjection"]>["entries"];

type Turn = Exchange & { updatePr?: number };

// Only the explicit import preview may include terminal exchanges and visible Shepherd outcomes.
function exchanges(entries: Entries, scope: "roam" | "handoff"): Turn[] {
	const turns: Turn[] = [];
	let pending: Turn | undefined;
	for (const { sourceEntry, messages } of entries) {
		const msg = messages[0];
		if (sourceEntry.type === "custom_message" || (sourceEntry.type === "message" && sourceEntry.message.role === "user")) {
			pending = undefined; // Even an omitted input or unrelated wake ends the previous exchange.
			const at = Date.parse(sourceEntry.timestamp);
			if (scope === "handoff" && sourceEntry.type === "custom_message" && sourceEntry.customType === "shepherd" &&
				sourceEntry.display && msg?.role === "custom") {
				// Carry the final outcome, never the triggering GitHub payload or a fabricated user request.
				const pr = (sourceEntry.details as { prNumber?: number } | undefined)?.prNumber;
				if (pr && Number.isSafeInteger(pr) && pr > 0) {
					pending = { at, question: "", updatePr: pr };
					turns.push(pending);
				}
				continue;
			}
			let question: string | undefined;
			if (sourceEntry.type === "custom_message" && sourceEntry.customType === REQUEST && msg?.role === "custom" &&
				typeof msg.content === "string" && msg.content.startsWith(PREFIX)) {
				question = msg.content.slice(PREFIX.length);
			} else if (scope === "handoff" && msg?.role === "user") {
				question = typeof msg.content === "string" ? msg.content : msg.content.flatMap(p => p.type === "text" ? [p.text] : []).join("\n");
			}
			if (question) {
				pending = { at, question };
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
	// Pi projects a compaction as [system, compactionSummary] when a system prompt was active.
	const summary = entries.flatMap(e => e.messages).findLast(m => m.role === "compactionSummary");
	let recap = summary?.role === "compactionSummary" ? summary.summary : "";
	// Pi appends cumulative file inventories. Keep paths mentioned in the narrative, not hundreds of bookkeeping lines.
	for (const tag of ["modified-files", "read-files"]) {
		const start = recap.lastIndexOf(`\n\n<${tag}>\n`);
		if (start >= 0 && recap.endsWith(`\n</${tag}>`)) recap = recap.slice(0, start);
	}
	const turns = exchanges(entries, "handoff").filter(t => t.answer).map(t => t.updatePr
		? `Shepherd update · PR #${t.updatePr}:\n${t.answer}`
		: `User: ${t.question}\n\nAssistant: ${t.answer}`);
	// Preserve the whole recap whenever it fits. If it alone dominates the budget, keep both goals and next steps.
	let room = HISTORY_LIMIT - 200; // section labels, separators and omission notices
	const reserve = Math.min(HISTORY_LIMIT / 4, turns.reduce((n, turn) => n + turn.length + 2, 0));
	if (recap.length > room - reserve) {
		const half = Math.floor((room - reserve - 80) / 2);
		recap = `${recap.slice(0, half)}\n\n[Middle of CLI summary omitted]\n\n${recap.slice(-half)}`;
	}
	room -= recap.length;
	const selected: string[] = [];
	for (const turn of turns.reverse()) {
		if (turn.length + 2 > room) continue;
		selected.push(turn);
		room -= turn.length + 2;
	}
	if (!recap && !selected.length) return "";
	const omitted = turns.length - selected.length;
	return [
		recap && `Earlier CLI summary:\n${recap}`,
		omitted && `[Omitted exchanges or updates: ${omitted}]`,
		...selected.reverse(),
	].filter(Boolean).join("\n\n");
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
