import { readdir } from "node:fs/promises";
import { request } from "node:http";
import { basename, join } from "node:path";
import type { Board, DeskRequest, Project } from "./model.ts";
import { pins } from "./route.ts";

const sessionId = /^[0-9a-f-]{36}$/;
export function call(dir: string, session: string, command?: DeskRequest | "handoff"): Promise<string> {
	return new Promise((resolve, reject) => {
		if (!sessionId.test(session)) throw new Error("Invalid session");
		const req = request(
			{
				socketPath: join(dir, `${session}.sock`),
				agent: false,
				method: typeof command === "object" ? "POST" : "GET",
				path: command === "handoff" ? "/handoff" : command ? "/act" : "/",
				signal: AbortSignal.timeout(4000),
			},
			(res) => {
				res.setEncoding("utf8");
				let result = "";
				res.on("data", (chunk) => {
					result += chunk;
				});
				res.on("error", reject);
				res.on("end", () => {
					if (typeof command === "object" && (res.statusCode === 204 || res.statusCode === 409))
						resolve("changed");
					else if (res.statusCode === 200 || res.statusCode === 204) resolve(result);
					else reject(new Error("Session unavailable"));
				});
			},
		);
		req.on("error", reject);
		req.end(typeof command === "object" ? JSON.stringify(command) : undefined);
	});
}

export async function snapshot(dir: string): Promise<Board> {
	const sessions = (await readdir(dir)).filter((f) => f.endsWith(".sock") && sessionId.test(f.slice(0, -5))).sort();
	const results = await Promise.allSettled(
		sessions.map(async (name) => {
			const session = name.slice(0, -5);
			const data = await call(dir, session);
			return data ? { ...(JSON.parse(data) as Project), session } : undefined;
		}),
	);
	const board: Board = { projects: [], unavailable: 0 };
	for (const result of results) {
		if (result.status === "fulfilled") {
			if (result.value) board.projects.push(result.value);
		} else if (!["ECONNREFUSED", "ENOENT"].includes(result.reason?.code)) board.unavailable++;
	}
	board.projects.sort((a, b) => a.name.localeCompare(b.name));
	const missing = [...pins(dir).routes].filter(
		([, pin]) => !board.projects.some((p) => p.folder === pin.folder && p.native?.session === pin.session),
	);
	if (missing.length) board.missing = missing.map(([name, pin]) => name || basename(pin.folder));
	return board;
}
