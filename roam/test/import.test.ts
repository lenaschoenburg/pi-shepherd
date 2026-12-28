import assert from "node:assert/strict";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/pi-roam/v1";
import { INPUT_ENTRY } from "@earendil-works/pi-roam/v1/harness";
import type { Conversation, SubmissionDraft } from "@earendil-works/pi-roam/v1/worker";
import { historyEntry } from "../contract.ts";
import { activeAgents } from "../coordinator.ts";
import { dreamMessages, seedHistory } from "../worker.ts";

test("the native fleet only projects active children, without IDs or tool details", () => {
	const rows = ["main", "worker", "idle"].map((name, i) => ({
		name,
		conversation: String(i + 1),
		model: { model: "fixture" },
		run:
			i === 2
				? { kind: "idle" }
				: { kind: "busy", work: { startedAt: 13, step: { kind: "tools", names: ["private"] } } },
	}));
	assert.deepEqual(activeAgents(rows as unknown as Parameters<typeof activeAgents>[0], "1"), {
		entries: [{ key: "0", agent: "worker", model: "fixture", startedAt: 13 }],
		omitted: 0,
	});
});

test("native dreams use only the owner’s words and final text across pages", async () => {
	const text = (text: string) => ({ type: "text", text });
	const input = (id: number, content: string, person?: string) => ({
		id,
		kind: INPUT_ENTRY,
		data: { author: person ? { kind: "person", person } : { kind: "plugin" } },
		model: [{ role: "user", content: [text("sender"), text(content)] }],
	});
	const answer = (id: number, word: string, stopReason = "stop") => ({
		id,
		model: [{ role: "assistant", stopReason, content: [{ type: "thinking", thinking: "private" }, text(word)] }],
	});
	const pages = [
		{
			items: [
				{ id: 5, kind: historyEntry.kind, model: [{ role: "user", content: "quoted" }] },
				answer(6, "import"),
				input(7, "wake"),
				answer(8, "auto reply"),
				input(9, "guest", "other"),
				answer(10, "not ours"),
				input(11, "keep", "me"),
				answer(12, "work", "toolUse"),
			],
			next: { page: 2 },
		},
		{ items: [answer(13, "result")] },
	];
	const conversation = {
		id: 42,
		commit: (fn: (tx: unknown) => unknown) =>
			fn({
				scanEntries: async (q: { minEntryId: number }) => {
					assert.equal(q.minEntryId, 5);
					return pages.shift();
				},
			}),
	} as unknown as Conversation;
	assert.deepEqual(await dreamMessages(conversation, "me", 4, BACKGROUND_CONTEXT), [
		{ position: 11, role: "user", content: "keep" },
		{ position: 13, role: "assistant", content: "result", stopReason: "stop" },
	]);
});

test("a reviewed handoff is passive and can seed only an empty conversation", async () => {
	const written: SubmissionDraft[] = [];
	const tx = {
		scanEntries: async (query: unknown) => {
			assert.deepEqual(query, { conversationId: 42 });
			return { items: written };
		},
	};
	const conversation = {
		id: 42,
		commit: (fn: (tx: unknown) => unknown) => fn(tx),
		admit: async (inside: unknown, draft: SubmissionDraft) => {
			assert.equal(inside, tx);
			written.push(draft);
		},
	} as unknown as Conversation;
	await seedHistory(conversation, "Edited handoff", BACKGROUND_CONTEXT);
	const [draft] = written;
	assert.ok(draft.type === "write");
	assert.equal(draft.entry.kind, historyEntry.kind);
	assert.equal(draft.entry.data, "Edited handoff");
	const model = draft.entry.model!;
	assert.equal(model.length, 1);
	assert.equal(model[0].role, "user");
	assert.match(String(model[0].content), /not a current request or authorization[\s\S]+Edited handoff$/);
	await assert.rejects(seedHistory(conversation, "second", BACKGROUND_CONTEXT), /already has history/);
	assert.equal(written.length, 1);
});
