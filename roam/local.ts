import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Report } from "./model.ts";

export const dir = join(homedir(), ".pi/agent/shepherd/desk");
export async function pulse() {
	await writeFile(join(dir, "activity"), "", { mode: 0o600 });
}

const git = promisify(execFile);
// Resolve only regular blobs in a single commit. Never open arbitrary browser-provided paths or working-tree symlinks.
export async function library(cwd = join(homedir(), "Projects")) {
	const options = { cwd, timeout: 5000, maxBuffer: 2 * 1024 * 1024, encoding: "buffer" as const };
	const { stdout } = await git("git", ["ls-tree", "-rlz", "HEAD"], options);
	const blobs = new Map<string, string>();
	for (const line of stdout.toString().split("\0")) {
		const match =
			/^100644 blob (\w+)\s+(\d+)\t([\w. -]+\/(?:[\w. -]+\/)*(?:README\.md|Validation\.md|[\w. -]+\.png))$/.exec(
				line,
			);
		if (!match) continue;
		const [, sha, size, path] = match;
		if (Number(size) <= (path.endsWith(".png") ? 1000000 : 150000) && !path.includes("/worktrees/"))
			blobs.set(path, sha);
	}
	const reports: Report[] = [];
	const headings = new Map<string, string>();
	// Use the first Markdown heading rather than presenting a wall of README filenames.
	const { stdout: titles } = await git(
		"git",
		["grep", "-z", "-I", "-m1", "^# ", "HEAD", "--", "*/README.md", "*/Validation.md"],
		options,
	).catch(() => ({ stdout: "" }));
	for (const line of titles.toString().split("\n")) {
		const [path, title] = line.split("\0# ");
		if (title) headings.set(path.slice(5), title.trim());
	}
	for (const path of blobs.keys()) {
		if (!path.endsWith(".md")) continue;
		const parts = path.split("/");
		const title = path.endsWith("Validation.md") ? "Validation" : parts.at(-2)!.replaceAll("-", " ");
		const figures = [...blobs.keys()].filter(
			(p) => p.endsWith(".png") && p.slice(0, p.lastIndexOf("/")) === path.slice(0, path.lastIndexOf("/")),
		);
		reports.push({ path, title: headings.get(path) || title, figures });
	}
	return {
		reports,
		async read(path: string) {
			const sha = blobs.get(path);
			if (!sha) throw new Error("Unknown report");
			const { stdout } = await git("git", ["cat-file", "blob", sha], options);
			return stdout.toString(path.endsWith(".png") ? "base64" : "utf8");
		},
	};
}
