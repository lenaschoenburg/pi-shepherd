import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import type { Card, Choice, DeskRequest, Project } from "../roam/model.ts";
import type { DecisionRow } from "./decisions.ts";
import { replyPreview, unsafePreview } from "./flow/action-preview.ts";
import type { Action, ActionMenu, Selection } from "./flow/actions.ts";

function choice(menu: ActionMenu, action: Action): Choice | undefined {
	const tag = menu.prNumber ? `${menu.repo}#${menu.prNumber}` : menu.flowId;
	const revision = `${menu.branch} → ${menu.baseBranch} · ${menu.headSha}`;
	switch (action) {
		case "answer": return { action, label: "Answer privately", preview: "Resume the waiting agent with your answer." };
		case "revise": return { action, label: "Request revision", preview: "The agent can edit and push changes. Your instructions are not a GitHub reply." };
		case "retry": return { action, label: "Retry", preview: `Retry ${menu.retryPhase ?? "the failed step"} for ${tag}. The agent can resume work and push changes.` };
		case "pause": return { action, label: "Pause flow", preview: `Pause ${tag} and interrupt any running step?` };
		case "resume": return { action, label: "Resume flow", preview: `Resume delivery for ${tag}?` };
		case "ignore": return { action, label: "Mark seen", preview: `Mark ${menu.feedback?.length} feedback item(s) on ${tag} seen without posting or resolving threads?` };
		case "approve": {
			if (menu.phase !== "awaiting_ready_ack") return { action, label: "Approve override", preview: menu.retryPhase === "open_draft"
				? `Continue to opening a draft for ${tag}${menu.headSha ? ` at ${menu.headSha}` : ""}?` : `Skip another bot pass and move ${tag} to the Ready gate? This does not mark it ready.` };
			if (!menu.prNumber || !menu.headSha || !menu.branch || !menu.baseBranch) return;
			const reviewers = menu.reviewers ?? [];
			const trim = reviewers.length && menu.trimReviewers ? "\nOther automatic reviewers will be removed." : "";
			return { action, label: "Mark ready", preview: `Mark ${tag} ready for review on GitHub?\n${revision}\nReviewers: ${reviewers.join(", ") || "none requested"}${trim}` };
		}
		case "reply": {
			if (!menu.reply || !menu.headSha || !menu.branch || !menu.baseBranch) return;
			try { return { action, label: "Post reply to GitHub", preview: `${revision}\n${replyPreview(menu)}` }; }
			catch { return; }
		}
	}
}

export function deskGate(menu?: ActionMenu): Card["gate"] {
	if (!menu) return;
	const choices = menu.choices.flatMap(action => {
		const item = choice(menu, action);
		return item && !unsafePreview(item.preview) ? [item] : [];
	});
	if (!choices.length) return;
	const token = createHash("sha256").update(JSON.stringify([menu, choices])).digest("hex");
	return { flowId: menu.flowId, token, choices };
}

/** Reconstruct from the runner's own menu. The browser never supplies reviewers, reply text or a destination. */
export function deskSelection(menu: ActionMenu, request: DeskRequest): Selection {
	const gate = deskGate(menu);
	const action = gate?.choices.find(c => c.action === request.action)?.action;
	if (!gate || gate.flowId !== request.id || gate.token !== request.token || !action) throw new Error("Decision changed");
	if (action === "answer" || action === "revise" || action === "retry") {
		const message = request.message.trim();
		if (!message && action !== "retry") throw new Error("Private message required");
		return message ? { action, message } : { action };
	}
	if (request.message !== "") throw new Error("This decision takes no message");
	return { action };
}

export function deskCard(row: DecisionRow, hint: string, menu?: ActionMenu): Card {
	const { id, tier, title, tag, label, pr, item, flow } = row;
	const detail = [menu?.question ?? menu?.summary ?? item?.summary ?? (flow?.state === "working" ? undefined : flow?.detail),
		...menu?.feedback?.map(f => `@${f.author}${f.path ? ` · ${f.path}` : ""}\n${f.body}`) ?? []]
		.filter(s => s && s !== title).join("\n\n");
	return {
		id, tier, title, tag, label, hint, detail,
		flow: flow && { session: flow.deliverySession, folder: flow.deliveryFolder, state: flow.state, step: flow.badgeText, startedAt: flow.stepStartedAt },
		repo: pr?.repo ?? item?.repo ?? flow!.repo, number: pr?.number ?? item?.prNumber ?? flow?.prNumber,
		head: pr?.headRefName ?? item?.headRefName ?? flow?.branch, base: pr?.baseRefName ?? item?.baseRefName ?? flow?.baseBranch,
		sha: pr?.headRefOid?.slice(0, 8) ?? item?.headSha.slice(0, 8),
		checks: pr && [pr.checkState, pr.passedCount != null && `${pr.passedCount} passed`, pr.pendingCount && `${pr.pendingCount} pending`, pr.checksPartial && "partial"].filter(Boolean).join(" · "),
		failed: pr?.failedCheckNames, replacementRuns: pr?.replacementRuns, review: pr?.reviewDecision?.toLowerCase().replaceAll("_", " "),
		draft: menu?.reply?.body ?? item?.draftReply, gate: deskGate(menu),
	};
}

export function deskActivity(dir: string): number {
	try { return fs.statSync(path.join(dir, "activity")).mtimeMs; } catch { return 0; }
}

/** Opt in by creating a private directory. Each session incarnation gets its own endpoint. */
export function serveDesk(dir: string, owns: () => boolean, snapshot: () => Promise<Project>,
	act: (request: DeskRequest) => Promise<void>, handoff?: () => { folder: string; text: string }) {
	let stat;
	try { stat = fs.lstatSync(dir); } catch { return; }
	if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) return;
	const socket = path.join(dir, `${randomUUID()}.sock`);
	let closed = false;
	const server = createServer(async (req, res) => {
		res.setHeader("Connection", "close");
		try {
			if (closed || !owns()) return res.writeHead(204).end();
			if (req.method === "GET" && req.url === "/handoff" && handoff) return res.end(JSON.stringify(handoff()));
			if (req.method === "GET" && req.url === "/") {
				const project = await snapshot();
				if (closed || !owns()) return res.writeHead(204).end();
				return res.end(JSON.stringify(project));
			}
			if (req.method !== "POST" || req.url !== "/act") return res.writeHead(404).end();
			let data = "";
			req.setEncoding("utf8");
			for await (const chunk of req) {
				data += chunk;
				if (data.length > 65536) return res.writeHead(413).end();
			}
			const { id, token, action, message } = JSON.parse(data);
			if (typeof id !== "string" || typeof token !== "string" || typeof action !== "string" || typeof message !== "string" ||
				message.length > 8000 || closed || !owns()) return res.writeHead(400).end();
			await act({ id, token, action, message });
			res.end("ok");
		} catch { res.writeHead(409).end(); }
	});
	server.on("error", () => server.close());
	server.listen(socket).unref();
	return () => { closed = true; server.close(); server.closeAllConnections(); };
}
