import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Host-owned pin, not an editable project file, browser parameter or personal bookmark.
export interface Route {
	folder: string;
	workspace: string;
	session: string;
	main: string;
}
export function route(dir: string): Route | undefined {
	const file = join(dir, "coordinator.json");
	let raw: string;
	try {
		const stat = lstatSync(file);
		if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.mode & 0o077)
			throw new Error("Coordinator pin not private");
		raw = readFileSync(file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
	const { folder, workspace, session, main } = JSON.parse(raw);
	const id = /^[0-9a-f-]{36}$/;
	if (
		typeof folder !== "string" ||
		!folder.startsWith("/") ||
		!id.test(workspace) ||
		!id.test(session) ||
		typeof main !== "string" ||
		!/^[1-9][0-9]{0,19}$/.test(main)
	)
		throw new Error("Invalid coordinator pin");
	return { folder, workspace, session, main };
}
