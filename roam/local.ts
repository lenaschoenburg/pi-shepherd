import { execFile } from "node:child_process";
import { lstat, readdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Report } from "./model.ts";

export const dir = join(homedir(), ".pi/agent/shepherd/desk");
export async function pulse() {
	await writeFile(join(dir, "activity"), "", { mode: 0o600 });
}

// Direct project folders only, not the shared config, linked worktrees or symlinks.
export async function savedProjects(cwd = join(homedir(), "Projects")) {
	const entries = await readdir(cwd, { withFileTypes: true });
	const folders: string[] = [];
	for (const entry of entries) {
		if (!entry.isDirectory() || entry.name.startsWith(".") || entry.name === "worktrees") continue;
		const folder = join(cwd, entry.name);
		const marker = await lstat(join(folder, ".shepherd.json")).catch(() => undefined);
		if (marker?.isFile()) folders.push(folder);
	}
	return folders.sort();
}

const git = promisify(execFile);
// Resolve only regular blobs in a single commit. Never open arbitrary browser-provided paths or working-tree symlinks.
export async function library(cwd = join(homedir(), "Projects")) {
	const options = { cwd, timeout: 5000, maxBuffer: 2 * 1024 * 1024, encoding: "buffer" as const };
	const rev = (await git("git", ["rev-parse", "--verify", "HEAD"], options)).stdout.toString().trim();
	const { stdout } = await git("git", ["ls-tree", "-rlz", rev], options);
	const blobs = new Map<string, string>();
	for (const line of stdout.toString().split("\0")) {
		const match = /^100644 blob (\w+)\s+(\d+)\t([\w. &/-]+\.(md|png))$/.exec(line);
		if (!match) continue;
		const [, sha, size, path, ext] = match;
		const parts = path.split("/");
		if (
			parts.length < 2 ||
			parts.some((p) => p.startsWith(".") || p === "worktrees" || p === "dream-proposals") ||
			parts.at(-1) === "AGENTS.md"
		)
			continue;
		// Project notes live at the root. Only include nested notes in experiment folders.
		if (
			ext === "md" &&
			parts.length > 2 &&
			parts[1] !== "benchmarks" &&
			!parts[1].endsWith("-results") &&
			!["README.md", "Validation.md"].includes(parts.at(-1)!)
		)
			continue;
		if (Number(size) <= (ext === "png" ? 1000000 : 150000)) blobs.set(path, sha);
	}
	const reports: Report[] = [];
	const headings = new Map<string, string>();
	// Use the first Markdown heading rather than presenting a wall of README filenames.
	const documents = [...blobs.keys()].filter((p) => p.endsWith(".md"));
	const { stdout: titles } = documents.length
		? await git("git", ["grep", "-z", "-I", "-m1", "^# ", rev, "--", ...documents], options).catch(() => ({
				stdout: "",
			}))
		: { stdout: "" };
	for (const line of titles.toString().split("\n")) {
		const [path, title] = line.split("\0# ");
		if (title) headings.set(path.slice(rev.length + 1), title.trim());
	}
	for (const path of documents) {
		const parts = path.split("/");
		const title = path.endsWith("/README.md") ? parts.at(-2)!.replaceAll("-", " ") : parts.at(-1)!.slice(0, -3);
		const figures = [...blobs.keys()].filter(
			(p) =>
				p.endsWith(".png") &&
				(p === `${path.slice(0, -3)}.png` ||
					(path.endsWith("/README.md") &&
						p.slice(0, p.lastIndexOf("/")) === path.slice(0, path.lastIndexOf("/")))),
		);
		reports.push({ folder: join(cwd, parts[0]), path, title: headings.get(path) || title, figures });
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
