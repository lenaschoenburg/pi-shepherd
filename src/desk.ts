import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import type { Card, Project } from "../roam/model.ts";
import type { DecisionRow } from "./decisions.ts";
import type { ActionMenu } from "./flow/actions.ts";

export function privateGate(menu?: ActionMenu): Card["gate"] {
	const action = menu?.choices.find(a => a === "answer" || a === "revise");
	if (menu && action) return { flowId: menu.flowId, action, token: createHash("sha256").update(JSON.stringify(menu)).digest("hex") };
}

export function deskCard(row: DecisionRow, hint: string, menu?: ActionMenu): Card {
	const { id, tier, title, tag, label, pr, item, flow } = row;
	const detail = [menu?.question ?? menu?.summary ?? item?.summary ?? (flow?.state === "working" ? undefined : flow?.detail),
		...menu?.feedback?.map(f => `@${f.author}${f.path ? ` · ${f.path}` : ""}\n${f.body}`) ?? []]
		.filter(s => s && s !== title).join("\n\n");
	return {
		id, tier, title, tag, label, hint, detail,
		repo: pr?.repo ?? item?.repo ?? flow!.repo, number: pr?.number ?? item?.prNumber ?? flow?.prNumber,
		head: pr?.headRefName ?? item?.headRefName ?? flow?.branch, base: pr?.baseRefName ?? item?.baseRefName ?? flow?.baseBranch,
		sha: pr?.headRefOid?.slice(0, 8) ?? item?.headSha.slice(0, 8),
		checks: pr && [pr.checkState, pr.passedCount != null && `${pr.passedCount} passed`, pr.pendingCount && `${pr.pendingCount} pending`, pr.checksPartial && "partial"].filter(Boolean).join(" · "),
		failed: pr?.failedCheckNames, review: pr?.reviewDecision?.toLowerCase().replaceAll("_", " "),
		draft: menu?.reply?.body ?? item?.draftReply, gate: privateGate(menu),
	};
}

export function deskActivity(dir: string): number {
	try { return fs.statSync(path.join(dir, "activity")).mtimeMs; } catch { return 0; }
}

/** Opt in by creating a private directory. Each session incarnation gets its own endpoint. */
export function serveDesk(dir: string, owns: () => boolean, snapshot: () => Promise<Project>,
	guide: (id: string, token: string, message: string) => Promise<void>) {
	let stat;
	try { stat = fs.lstatSync(dir); } catch { return; }
	if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) return;
	const socket = path.join(dir, `${randomUUID()}.sock`);
	let closed = false;
	const server = createServer(async (req, res) => {
		res.setHeader("Connection", "close");
		try {
			if (closed || !owns()) return res.writeHead(204).end();
			if (req.method === "GET" && req.url === "/") {
				const project = await snapshot();
				if (closed || !owns()) return res.writeHead(204).end();
				return res.end(JSON.stringify(project));
			}
			if (req.method !== "POST" || req.url !== "/guide") return res.writeHead(404).end();
			let data = "";
			req.setEncoding("utf8");
			for await (const chunk of req) {
				data += chunk;
				if (data.length > 65536) return res.writeHead(413).end();
			}
			const { id, token, message } = JSON.parse(data);
			if (typeof id !== "string" || typeof token !== "string" || typeof message !== "string" ||
				!message.trim() || message.length > 8000 || closed || !owns()) return res.writeHead(400).end();
			await guide(id, token, message.trim());
			res.end("ok");
		} catch { res.writeHead(409).end(); }
	});
	server.on("error", () => server.close());
	server.listen(socket).unref();
	return () => { closed = true; server.close(); server.closeAllConnections(); };
}
