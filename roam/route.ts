import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

// Host-owned pins, not editable project files, browser parameters or personal bookmarks.
export interface Route {
	folder: string;
	workspace: string;
	session: string;
	main: string;
}

function readPin(file: string): Route {
	const stat = lstatSync(file);
	if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.mode & 0o077)
		throw new Error("Coordinator pin not private");
	const { folder, workspace, session, main } = JSON.parse(readFileSync(file, "utf8"));
	const id = /^[0-9a-f-]{36}$/;
	if (
		typeof folder !== "string" ||
		resolve(folder) !== folder ||
		typeof workspace !== "string" ||
		!id.test(workspace) ||
		typeof session !== "string" ||
		!id.test(session) ||
		typeof main !== "string" ||
		!/^[1-9][0-9]{0,19}$/.test(main)
	)
		throw new Error("Invalid coordinator pin");
	return { folder, workspace, session, main };
}

// The original coordinator.json has the empty instance name. Never select a winner
// between conflicting pins; reserve both folders from CLI use until repaired.
export function pins(dir: string) {
	const all = new Map<string, Route>();
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		names = [];
	}
	for (const name of names) {
		const match = /^coordinator(?:\.([a-z0-9_-]+))?\.json$/.exec(name);
		if (!match) continue;
		try {
			all.set(match[1] ?? "", readPin(join(dir, name)));
		} catch {
			/* A broken or removed pin cannot grant access or disable other projects. */
		}
	}
	const values = [...all.values()];
	const routes = new Map(all);
	for (const [name, pin] of all) {
		if (
			values.some(
				(p) => p !== pin && (p.session === pin.session || p.folder === pin.folder || p.workspace === pin.workspace),
			)
		)
			routes.delete(name);
	}
	return { routes, reserved: new Set(values.map((p) => p.folder)) };
}

export function forSession(dir: string, session: string) {
	return [...pins(dir).routes.values()].find((p) => p.session === session);
}
