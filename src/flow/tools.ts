import { stripVTControlCharacters } from "node:util";
import { defineDoc, defineTool } from "@earendil-works/pi-durable";
import { bool, num, obj, opt, str } from "@earendil-works/pi-schema";
import { defaultExec, type ExecFn } from "./github.ts";

export type StagedReply = { threadId?: string; commentId?: number; body: string; resolve?: boolean };

// Conversation ownership prevents a paused, aborted or retried step leaking replies to its successor.
export const StepDoc = defineDoc<{ repo: string; replies: StagedReply[]; posted: { id: string; issue: boolean }[] }>({
	kind: "pr_flow.step", version: 1, scope: "conversation", history: "latest", fork: "initial",
	initial: () => ({ repo: "", replies: [], posted: [] }), checkpointWhen: () => true,
});

function result(text: string, isError = false) {
	return { output: [{ type: "text" as const, text }], isError };
}

export const stageReply = defineTool({
	name: "stage_pr_reply",
	description: "Stage one public reply to an assigned non-self inline review thread (never top-level PR comments or the PR author's own comments). Only Draft bot threads may be resolved. Nothing posts until the step succeeds.",
	parameters: obj({ threadId: opt(str()), commentId: opt(num()), body: str(), resolve: opt(bool()) }),
	replay: "safe",
	async execute(args, api, context) {
		if (!args.body.trim() || args.body.length > 8000) throw new Error("Expected a nonempty reply of at most 8000 characters");
		if (!args.threadId && !args.commentId) throw new Error("Specify a threadId or commentId from assigned feedback");
		await api.commit(async tx => {
			const { replies } = await tx.doc(StepDoc, api.conversationId);
			const index = replies.findIndex(r => args.threadId ? r.threadId === args.threadId : r.commentId === args.commentId);
			if (index < 0) replies.push(args);
			else replies[index] = args;
		}, context);
		return result("Staged; not posted.");
	},
});

async function inspect(exec: ExecFn, cwd: string | undefined, cmd: string, args: string[]) {
	if (!cwd) throw new Error("Missing worktree");
	const { exitCode, stderr, stdout } = await exec(cmd, args, { cwd, timeoutMs: 30_000 });
	if (exitCode && !(args[0] === "grep" && exitCode === 1)) return result(stderr.slice(0, 1500) || `${cmd} failed`, true);
	const text = stripVTControlCharacters(stdout).replace(/\r/g, "");
	return result(text.length > 48_000 ? `${text.slice(0, 16_000)}\n… truncated …\n${text.slice(-32_000)}` : text || "(empty)");
}

export function inspectionTools(exec: ExecFn = defaultExec) {
	return [
		defineTool({
			name: "git_diff", description: "Inspect base...HEAD. Pass a branch such as origin/main and optionally one file.",
			parameters: obj({ base: str(), path: opt(str()), stat: opt(bool()) }), replay: "safe",
			async execute({ base, path, stat }, api, context) {
				if (!/^[\w][\w./-]*$/.test(base) || base.includes("..")) throw new Error("Expected a base branch");
				return inspect(exec, (await api.agent(context)).cwd, "git", ["--literal-pathspecs", "diff", "--no-ext-diff", "--no-textconv", ...(stat ? ["--stat"] : []), `${base}...HEAD`, "--", ...(path ? [path] : [])]);
			},
		}),
		...(["git_log", "git_status"] as const).map(name => defineTool({
			name, description: name === "git_log" ? "Recent commit summaries" : "Worktree status",
			parameters: obj({}), replay: "safe",
			async execute(_args, api, context) {
				return inspect(exec, (await api.agent(context)).cwd, "git", name === "git_log" ? ["log", "-40", "--oneline", "--no-decorate"] : ["--no-optional-locks", "status", "--short"]);
			},
		})),
		...(["grep", "find"] as const).map(name => defineTool({
			name, description: name === "grep" ? "Search tracked files for literal text" : "Find tracked files by glob",
			parameters: obj({ pattern: str() }), replay: "safe",
			async execute({ pattern }, api, context) {
				return inspect(exec, (await api.agent(context)).cwd, "git", name === "grep" ? ["grep", "-n", "-I", "-F", "-e", pattern, "--"] : ["ls-files", "--", `:(glob)${pattern}`]);
			},
		})),
		defineTool({
			name: "fetch_ci_logs", description: "Read failed GitHub Actions logs by runId or jobId (decimal ID).",
			parameters: obj({ runId: opt(num()), jobId: opt(num()) }), replay: "safe",
			async execute({ runId, jobId }, api, context) {
				const id = jobId ?? runId;
				if (!id || !Number.isSafeInteger(id) || id < 1) throw new Error("Expected a positive runId or jobId");
				const step = await api.snapshot(StepDoc, api.conversationId, context);
				if (!step?.repo) throw new Error("Missing step repository");
				return inspect(exec, (await api.agent(context)).cwd, "gh", ["run", "view", ...(jobId ? ["--job"] : []), String(id), "--log-failed", "--repo", step.repo]);
			},
		}),
	];
}
