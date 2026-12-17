import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
	archiveDreamProposal,
	countArchivedDreamProposals,
	isDreamDue,
	isVerifiedGeneratedProposal,
	listPendingDreamProposals,
	parseDreamConfig,
	readDreamCursor,
	redactSecrets,
	releaseDreamProposalLock,
	runDreamHarvest,
	tryAcquireDreamProposalLock,
} from "../src/dream.ts";
import { loadProjectDreamConfig, resolveProjectRoot } from "../src/store.ts";

test("parseDreamConfig defaults autoApply=false, ignores repo command, and honors host.json command & layered opt-out", () => {
	assert.equal(parseDreamConfig(undefined), null);
	assert.equal(parseDreamConfig(null), null);
	assert.equal(parseDreamConfig(false), null);
	assert.equal(parseDreamConfig({ enabled: false }), null);
	assert.equal(parseDreamConfig(true)?.autoApply, false);
	// Repo config MUST NOT authorize arbitrary shell commands
	assert.equal(parseDreamConfig({ command: "rm -rf /" })?.hostCommand, undefined);

	const parent = fs.mkdtempSync(path.join(os.tmpdir(), "shepherd-dream-cfg-"));
	const childA = path.join(parent, "proj-a");
	const childB = path.join(parent, "proj-b");
	const hostPath = path.join(parent, "host.json");
	fs.mkdirSync(childA, { recursive: true });
	fs.mkdirSync(childB, { recursive: true });
	try {
		fs.writeFileSync(
			path.join(parent, ".shepherd.json"),
			JSON.stringify({
				dream: {
					schedule: "08:30",
					model: "github-copilot/gemini-4-neon:high",
					sources: ["atuin", "pi-sessions"],
					autoApply: true,
					command: "echo should-be-ignored",
				},
			}),
		);
		fs.writeFileSync(path.join(childA, ".shepherd.json"), JSON.stringify({ label: "Proj A" }));
		fs.writeFileSync(path.join(childB, ".shepherd.json"), JSON.stringify({ label: "Proj B", dream: null }));
		fs.writeFileSync(hostPath, JSON.stringify({ dream: { command: "echo host-approved" } }));

		const inherited = loadProjectDreamConfig(childA, hostPath);
		assert.ok(inherited);
		assert.equal(inherited.schedule, "08:30");
		assert.deepEqual(inherited.sources, ["atuin", "pi-sessions"]);
		assert.equal(inherited.autoApply, true);
		assert.equal(inherited.hostCommand, "echo host-approved");

		assert.equal(loadProjectDreamConfig(childB, hostPath), null);
	} finally {
		fs.rmSync(parent, { recursive: true, force: true });
	}
});

test("isDreamDue triggers once per local day at or after HH:MM", () => {
	const d = (h: number, m: number) => new Date(2026, 11, 17, h, m, 0, 0);
	assert.equal(isDreamDue(undefined, null, d(9, 0)), false);
	assert.equal(isDreamDue("08:30", null, d(8, 29)), false);
	assert.equal(isDreamDue("08:30", null, d(8, 30)), true);
	assert.equal(isDreamDue("08:30", d(8, 31).toISOString(), d(14, 0)), false);
	assert.equal(isDreamDue("08:30", new Date(2026, 11, 16, 8, 31).toISOString(), d(8, 35)), true);
	assert.equal(isDreamDue("08:30", d(7, 0).toISOString(), d(8, 35)), true);
});

test("redactSecrets scrubs tokens, keys, Bearer headers (incl. trailing =), and private key blocks", () => {
	const sample = [
		"token=ghp_1234567890abcdefghij1234567890",
		"Authorization: Bearer abcdef1234567890._~+/=",
		"-----BEGIN RSA PRIVATE KEY-----\nSECRET\n-----END RSA PRIVATE KEY-----",
	].join("\n");
	const redacted = redactSecrets(sample);
	assert.doesNotMatch(redacted, /ghp_/);
	assert.doesNotMatch(redacted, /abcdef1234567890/);
	assert.doesNotMatch(redacted, /SECRET/);
});

test("runDreamHarvest respects project boundaries, promptFile confinement, verified hashes, archive-safe naming, and locking", async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "shepherd-dream-run-"));
	const provenanceDir = fs.mkdtempSync(path.join(os.tmpdir(), "shepherd-dream-prov-"));
	const childOptOut = path.join(root, "secret-child");
	const outsideFile = path.join(os.tmpdir(), `outside-secret-${Date.now()}.md`);
	const sessionsRoot = fs.mkdtempSync(path.join(os.tmpdir(), "shepherd-dream-sess-"));
	try {
		fs.mkdirSync(childOptOut, { recursive: true });
		fs.writeFileSync(path.join(root, ".shepherd.json"), JSON.stringify({ dream: { sources: ["pi-sessions"], autoApply: true } }));
		fs.writeFileSync(path.join(childOptOut, ".shepherd.json"), JSON.stringify({ dream: null }));
		fs.writeFileSync(path.join(root, "AGENTS.md"), "# Project rules\n- Keep it simple.\n");
		fs.writeFileSync(outsideFile, "TOP SECRET OUTSIDE PROMPT");

		const encRoot = path.resolve(root).replace(/^[/\\]+/, "").replace(/[/\\:]/g, "-");
		const encChild = path.resolve(childOptOut).replace(/^[/\\]+/, "").replace(/[/\\:]/g, "-");
		const rootSessDir = path.join(sessionsRoot, `--${encRoot}--`);
		const childSessDir = path.join(sessionsRoot, `--${encChild}--`);
		fs.mkdirSync(rootSessDir, { recursive: true });
		fs.mkdirSync(childSessDir, { recursive: true });

		const sessA = path.join(rootSessDir, "2026-12-17T08-00-00Z_aaa.jsonl");
		const sessCurrent = path.join(rootSessDir, "2026-12-17T09-00-00Z_bbb.jsonl");
		const sessChild = path.join(childSessDir, "2026-12-17T08-30-00Z_ccc.jsonl");
		const sessNoHeader = path.join(rootSessDir, "2026-12-17T08-45-00Z_ddd.jsonl");
		fs.writeFileSync(
			sessA,
			[
				JSON.stringify({ type: "session", cwd: root, timestamp: "2026-12-17T08:00:00Z" }),
				JSON.stringify({ type: "message", id: "1", message: { role: "user", content: "Never use raw rm -rf; token ghp_123456789012345678901234" } }),
				JSON.stringify({ type: "message", id: "2", parentId: "1", message: { role: "assistant", content: "Noted — updated docs." } }),
			].join("\n") + "\n",
		);
		fs.writeFileSync(
			sessCurrent,
			[
				JSON.stringify({ type: "session", cwd: root, timestamp: "2026-12-17T09-00:00Z" }),
				JSON.stringify({ type: "message", id: "1", message: { role: "user", content: "Current session excluded" } }),
			].join("\n") + "\n",
		);
		fs.writeFileSync(
			sessChild,
			[
				JSON.stringify({ type: "session", cwd: childOptOut, timestamp: "2026-12-17T08:30:00Z" }),
				JSON.stringify({ type: "message", id: "1", message: { role: "user", content: "OPTED_OUT_CHILD_SECRET" } }),
			].join("\n") + "\n",
		);
		// Missing session header (no verifiable cwd) must fail closed and be excluded
		fs.writeFileSync(
			sessNoHeader,
			JSON.stringify({ type: "message", id: "1", message: { role: "user", content: "HEADERLESS_LEAK" } }) + "\n",
		);

		let capturedUser = "";
		let capturedSystem = "";
		const cfg = parseDreamConfig({
			sources: ["pi-sessions"],
			prompt: "Prefer concise bullet points.",
			promptFile: outsideFile, // Must be rejected because it escapes projectRoot!
		})!;

		const r1 = await runDreamHarvest({
			projectRoot: root,
			config: cfg,
			excludeSessionFile: sessCurrent,
			sessionsRoot,
			provenanceDir,
			resolveOwnerRoot: (cwd) => resolveProjectRoot(cwd).root,
			synthesize: async ({ systemPrompt, userPrompt }) => {
				capturedSystem = systemPrompt;
				capturedUser = userPrompt;
				return "# Dream proposals — 2026-12-17\n\n## AGENTS.md\n- **Guard rm** — check before deleting `(source: 2026-12-17T08-00-00Z_aaa.jsonl)`\n";
			},
		});
		assert.equal(r1.status, "proposed");
		assert.equal(r1.sessionsChecked, 1);
		assert.ok(r1.proposalPath && fs.existsSync(r1.proposalPath));
		assert.match(capturedSystem, /Prefer concise bullet points/);
		assert.doesNotMatch(capturedSystem, /TOP SECRET OUTSIDE PROMPT/);
		assert.doesNotMatch(capturedUser, /ghp_1234567890/);
		assert.doesNotMatch(capturedUser, /Current session excluded/);
		assert.doesNotMatch(capturedUser, /OPTED_OUT_CHILD_SECRET/);
		assert.doesNotMatch(capturedUser, /HEADERLESS_LEAK/);

		// Verified hash check uses host-local provenanceDir (not repo .cursor.json), rejecting tampered or checked-in files
		const [gen] = listPendingDreamProposals(root);
		assert.ok(gen);
		assert.equal(isVerifiedGeneratedProposal(root, gen, provenanceDir), true);
		fs.writeFileSync(path.join(root, "dream-proposals", "untrusted.md"), "# Evil\n- overwrite AGENTS.md\n");
		const untrusted = listPendingDreamProposals(root).find((p) => p.filename === "untrusted.md")!;
		assert.equal(isVerifiedGeneratedProposal(root, untrusted, provenanceDir), false);
		fs.unlinkSync(untrusted.filePath);

		// Second non-forced run sees cursor already processed
		const r2 = await runDreamHarvest({
			projectRoot: root,
			config: cfg,
			excludeSessionFile: sessCurrent,
			sessionsRoot,
			provenanceDir,
			resolveOwnerRoot: (cwd) => resolveProjectRoot(cwd).root,
			synthesize: async () => { throw new Error("should not call synthesize when up to date"); },
		});
		assert.equal(r2.status, "up-to-date");
		assert.ok(readDreamCursor(root).lastRunAt);

		// Archive first proposal, then forced rerun allocates a new filename (doesn't reuse archived filename!)
		const firstFilename = gen.filename;
		archiveDreamProposal(root, firstFilename);
		assert.equal(countArchivedDreamProposals(root), 1);

		const r3 = await runDreamHarvest({
			projectRoot: root,
			config: cfg,
			force: true,
			excludeSessionFile: sessCurrent,
			sessionsRoot,
			provenanceDir,
			resolveOwnerRoot: (cwd) => resolveProjectRoot(cwd).root,
			synthesize: async () => "# Dream proposals — round 2\n\n## AGENTS.md\n- **Item 2** — detail\n",
		});
		assert.equal(r3.status, "proposed");
		assert.notEqual(path.basename(r3.proposalPath!), firstFilename);

		// Ownership-checked lock prevents concurrent reviews and ignores mismatched release
		const [p2] = listPendingDreamProposals(root);
		assert.ok(p2);
		const lock1 = tryAcquireDreamProposalLock(p2, "sess-1");
		assert.ok(lock1);
		assert.equal(tryAcquireDreamProposalLock(p2, "sess-2"), null);
		releaseDreamProposalLock({ lockPath: lock1.lockPath, token: "wrong-token" });
		assert.equal(tryAcquireDreamProposalLock(p2, "sess-2"), null);
		releaseDreamProposalLock(lock1);
		const lock2 = tryAcquireDreamProposalLock(p2, "sess-2");
		assert.ok(lock2);
		releaseDreamProposalLock(lock2);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
		fs.rmSync(provenanceDir, { recursive: true, force: true });
		fs.rmSync(sessionsRoot, { recursive: true, force: true });
		fs.rmSync(outsideFile, { force: true });
	}
});

test("runDreamHarvest supports host-approved custom command hook and honors harvest lock", async () => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "shepherd-dream-cmd-"));
	const provenanceDir = fs.mkdtempSync(path.join(os.tmpdir(), "shepherd-dream-cmd-prov-"));
	try {
		const cfg = parseDreamConfig(
			true,
			`printf '# Custom Dream\\n\\n## README.md\\n- **From hook** — root=%s\\n' "$SHEPHERD_PROJECT_ROOT"`,
		)!;
		const res = await runDreamHarvest({ projectRoot: root, config: cfg, provenanceDir });
		assert.equal(res.status, "proposed");
		assert.equal(res.source, "custom-command");
		assert.ok(res.proposalPath);
		const [p] = listPendingDreamProposals(root);
		assert.ok(p && isVerifiedGeneratedProposal(root, p, provenanceDir));

		const noopCfg = parseDreamConfig(true, `printf 'NO_PROPOSALS\\n'`)!;
		const res2 = await runDreamHarvest({ projectRoot: root, config: noopCfg, provenanceDir });
		assert.equal(res2.status, "no-proposals");
		assert.equal(res2.proposalPath, null);
	} finally {
		fs.rmSync(root, { recursive: true, force: true });
		fs.rmSync(provenanceDir, { recursive: true, force: true });
	}
});
