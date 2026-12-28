import assert from "node:assert/strict";
import test from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/pi-roam/v1";
import type { Conversation, SubmissionDraft } from "@earendil-works/pi-roam/v1/worker";
import { historyEntry } from "../contract.ts";
import { seedHistory } from "../worker.ts";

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
