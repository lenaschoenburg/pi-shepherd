import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { library } from "../local.ts";

test("only committed reports and adjacent charts are visible, never raw exports, symlinks or dirty files", async (t) => {
	const cwd = mkdtempSync(join(tmpdir(), "reports-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const git = (...args: string[]) => execFileSync("git", args, { cwd });
	git("init", "-q");
	const dir = join(cwd, "project", "run-1");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "README.md"), "# Result");
	writeFileSync(join(dir, "chart.png"), "chart");
	writeFileSync(join(dir, "export.json"), "private");
	symlinkSync("export.json", join(dir, "Validation.md"));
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
	assert.equal(reports.length, 1);
	assert.equal(reports[0].title, "Result");
	assert.deepEqual(reports[0].figures, ["project/run-1/chart.png"]);
	assert.equal(await read(reports[0].path), "# Result");
	assert.equal(await read(reports[0].figures[0]), Buffer.from("chart").toString("base64"));
	for (const path of ["project/run-1/export.json", "project/run-1/Validation.md", "../README.md", "HEAD:.gitignore"])
		await assert.rejects(read(path));
});
