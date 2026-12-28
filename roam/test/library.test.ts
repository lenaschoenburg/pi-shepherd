import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { library, savedProjects } from "../local.ts";

test("discover a saved project without a session, not its siblings or links", async (t) => {
	const cwd = mkdtempSync(join(tmpdir(), "saved-projects-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	for (const name of ["", "alpha", "worktrees", ".hidden", "alpha/nested"]) {
		mkdirSync(join(cwd, name), { recursive: true });
		writeFileSync(join(cwd, name, ".shepherd.json"), "{}");
	}
	symlinkSync("alpha", join(cwd, "alias"));
	mkdirSync(join(cwd, "other"));
	symlinkSync("../.shepherd.json", join(cwd, "other", ".shepherd.json"));
	assert.deepEqual(await savedProjects(cwd), [join(cwd, "alpha")]);
});

test("only committed reports and adjacent charts are visible, never raw exports, symlinks or dirty files", async (t) => {
	const cwd = mkdtempSync(join(tmpdir(), "reports-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const git = (...args: string[]) => execFileSync("git", args, { cwd });
	git("init", "-q");
	const dir = join(cwd, "project", "run-1");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "README.md"), "# Result");
	writeFileSync(join(dir, "chart.png"), "chart");
	writeFileSync(join(cwd, "project", "overview.png"), "unrelated");
	writeFileSync(join(dir, "export.json"), "private");
	symlinkSync("export.json", join(dir, "Validation.md"));
	writeFileSync(join(cwd, "project", "Alpha 3 action plan.md"), "# Next steps");
	writeFileSync(join(cwd, "project", "AGENTS.md"), "private");
	for (const excluded of [".pi", "dream-proposals", "worktrees"]) {
		mkdirSync(join(cwd, "project", excluded));
		writeFileSync(join(cwd, "project", excluded, "README.md"), "private");
	}
	mkdirSync(join(cwd, "other"));
	writeFileSync(join(cwd, "other", "Plan.md"), "# Other project");
	git("add", ".");
	git(
		"-c",
		"user.name=Fixture",
		"-c",
		"user.email=test@example.com",
		"-c",
		"commit.gpgsign=false",
		"commit",
		"-qm",
		"Report",
	);
	writeFileSync(join(dir, "README.md"), "dirty");
	const { reports, read } = await library(cwd);
	assert.equal(reports.length, 3);
	const project = reports.filter((r) => r.folder === join(cwd, "project"));
	assert.deepEqual(
		project.map((r) => r.title),
		["Next steps", "Result"],
	);
	assert.deepEqual(project[0].figures, []);
	assert.deepEqual(project[1].figures, ["project/run-1/chart.png"]);
	assert.equal(await read(project[1].path), "# Result");
	assert.equal(await read(project[1].figures[0]), Buffer.from("chart").toString("base64"));
	await assert.rejects(read("project/AGENTS.md"));
	for (const path of ["project/run-1/export.json", "project/run-1/Validation.md", "../README.md", "HEAD:.gitignore"])
		await assert.rejects(read(path));
});
