import fs from "node:fs";
import { blockingWait, remoteWrite } from "../../roam/delivery.ts";
import os from "node:os";
import path from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage, Models } from "@earendil-works/pi-ai";
import {
	Harness,
	LiveDoc,
	UsageDoc,
	createRegistry,
	defineExtension,
	defineTool,
	section,
	type ConversationId,
	type Extension,
	type LiveState,
	type Storage,
	type TaskId,
} from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import {
	createBashTool,
	createEditTool,
	createReadTool,
	createWriteTool,
} from "@earendil-works/pi-durable/tools";
import { obj, opt, str } from "@earendil-works/pi-schema";
import type { CiTimingStats, PrSummary } from "../types.ts";
import { getStoreDir, loadBotLogins } from "../store.ts";
import { acquirePidLock, releasePidLock } from "./config.ts";
import { createGitHubGateway, type GitHubGateway } from "./github.ts";
import { admitLocalSlot, HostLocalSlots } from "./local-slots.ts";
import { nativeRequest, type NativeRequest } from "./native.ts";
import { inspectionTools, stageReply, StepDoc } from "./tools.ts";
import { actionMenu, deliverAction, type ActionMenu, type Selection } from "./actions.ts";
import { gateDecision, validateControl } from "./policy.ts";
import { LOCAL_BUILD_STEPS, sumUsageCost, createPRDeliveryTask, formatErrorMessage, isFlowHoldingLocalSlot, stripUndefined, upsertFlowInLedger } from "./workflow.ts";
export { formatErrorMessage, formatStepCostBreakdown } from "./workflow.ts";
import {
	ControlSignal,
	FlowLedgerDoc,
	GateDecisionSignal,
	HelpAnswerSignal,
	isValidJumpPhase,
	type FlowLedgerState,
	type FlowSummaryRecord,
	type GateDecisionValue,
	type PRDeliveryCheckpoint,
	type PRDeliveryInput,
	type PendingAttention,
} from "./types.ts";

export interface EngineCallbacks {
	onLedgerUpdated?: (ledger: FlowLedgerState) => void;
	onReportError?: (message: string) => void;
	getCiStats?: () => CiTimingStats;
	onPrPolled?: (pr: PrSummary) => void;
}

export interface PrFlowEngineOptions {
	storage: Storage;
	models: Models | (() => Models);
	gateway?: GitHubGateway;
	callbacks?: EngineCallbacks;
	/** Optional shell environment merged for sub-agent bash tools (e.g. JAVA_HOME from .pr-flow.json). */
	shellEnv?: NodeJS.ProcessEnv;
	/** Env variable names pre-exported from project config (surfaced to sub-agents so they skip wrapper scripts). */
	configuredEnvKeys?: readonly string[];
	/** Max concurrent heavy local build steps across flows (host-wide when `localSlotsDir` is set; 0 = unlimited). */
	maxConcurrentLocalSteps?: number;
	/** Directory for host-wide PID-validated local slot locks (defaulted by `openSqlite`). */
	localSlotsDir?: string;
	/** Poll interval while waiting for a local build slot (defaults to 5000ms; overridable in tests). */
	localSlotPollMs?: number;
	/** Default bash timeout in seconds injected when a sub-agent omits `timeout` (default 900s; 0 disables). */
	defaultBashTimeoutSec?: number;
	/** Optional clock override for deterministic tests. */
	now?: () => number;
}

const TERMINAL_FLOW_PHASES = new Set<string>(["done", "aborted", "faulted"]);

export function assertNoBlockingWaitCommand(command: string): void {
	if (blockingWait.test(command)) {
		throw new Error(
			"Blocking CI/GitHub wait commands (gh event listen / gh run watch / gh pr checks --watch) are disallowed in shepherd sub-agents. Finish the step (use BOT_FIX_VERDICT: WAIT_CI if a workflow is still running) so bot_review_loop polls CI without holding the local build slot.",
		);
	}
}

export const DEFAULT_BASH_TIMEOUT_SEC = 900;

const READ_TOOL = createReadTool();
const WRITE_TOOL = createWriteTool();
const EDIT_TOOL = createEditTool();

export function createGuardedBashTool(defaultTimeoutSec = DEFAULT_BASH_TIMEOUT_SEC) {
	const base = createBashTool({
		prepare(execution) {
			assertNoBlockingWaitCommand(execution.command);
			// Catch direct mistakes, not a sandbox: builds still need a general local shell.
			if (remoteWrite.test(execution.command)) {
				throw new Error("Remote writes belong to Shepherd. Commit locally and use stage_pr_reply or a flake verdict.");
			}
		},
	});
	const safeDefault =
		typeof defaultTimeoutSec === "number" && Number.isFinite(defaultTimeoutSec) && defaultTimeoutSec > 0
			? Math.floor(defaultTimeoutSec)
			: 0;
	if (safeDefault <= 0) return base;
	return {
		...base,
		execute(
			args: { command: string; timeout?: number },
			api: Parameters<typeof base.execute>[1],
			context: Parameters<typeof base.execute>[2],
		) {
			const effective = args.timeout === undefined ? { ...args, timeout: safeDefault } : args;
			return base.execute(effective, api, context);
		},
	};
}

export function createFlowToolExtensions(defaultBashTimeoutSec = DEFAULT_BASH_TIMEOUT_SEC): {
	writerToolsExt: Extension;
	readOnlyToolsExt: Extension;
} {
	const bashTool = createGuardedBashTool(defaultBashTimeoutSec);
	return {
		writerToolsExt: defineExtension({
			name: "pr-flow-writer-tools",
			tools: [READ_TOOL, WRITE_TOOL, EDIT_TOOL, bashTool, stageReply],
		}),
		readOnlyToolsExt: defineExtension({
			name: "pr-flow-readonly-tools",
			tools: [READ_TOOL, ...inspectionTools()],
		}),
	};
}

/** Conversation metadata remembered in-doc via instructions tag so `ask_coordinator` knows its flowId. */
const FLOW_MARKER_RE = /\[pr-flow:([^\]:]+):([^\]]+)\]/;

function readOptionalFile(filePath: string, maxChars = 14_000): string | undefined {
	try {
		if (!fs.existsSync(filePath)) return undefined;
		const content = fs.readFileSync(filePath, "utf8").trim();
		if (!content) return undefined;
		return content.length > maxChars ? `${content.slice(0, maxChars)}\n... [truncated]` : content;
	} catch {
		return undefined;
	}
}

function buildContextSections(projectRoot: string, configuredEnvKeys?: readonly string[]): Extension {
	const contextSection = section("project_instructions", (input) => {
		const parts: string[] = [];
		const globalAgents = readOptionalFile(path.join(os.homedir(), ".pi", "agent", "AGENTS.md"), 8_000);
		if (globalAgents) parts.push(`## Global AGENTS.md\n${globalAgents}`);

		const projectAgents = readOptionalFile(path.join(projectRoot, "AGENTS.md"), 12_000);
		if (projectAgents) parts.push(`## Project AGENTS.md (${projectRoot})\n${projectAgents}`);

		if (configuredEnvKeys && configuredEnvKeys.length > 0) {
			parts.push(
				`## Pre-configured Shell Environment\nAlready exported in \`bash\` for this project: ${configuredEnvKeys.map((k) => `\`${k}\``).join(", ")} (no need to re-export or write \`/tmp\` wrapper scripts).`,
			);
		}

		const cwd = input.agent.cwd;
		if (cwd && path.resolve(cwd) !== path.resolve(projectRoot)) {
			const wtAgents = readOptionalFile(path.join(cwd, "AGENTS.md"), 6_000);
			if (wtAgents) {
				parts.push(
					`## Worktree AGENTS.md (${cwd})\n> Note: Project AGENTS.md above overrides this Worktree AGENTS.md on any conflict; do not fetch external/remote AGENTS.md URLs via curl.\n\n${wtAgents}`,
				);
			}
		}

		const ponytail = readOptionalFile(
			path.join(os.homedir(), ".pi", "agent", "skills", "ponytail", "SKILL.md"),
			6_000,
		);
		if (ponytail) parts.push(`## Review & Simplicity Standard (ponytail)\n${ponytail}`);

		return parts.length > 0 ? parts.join("\n\n") : undefined;
	});

	return defineExtension({
		name: "pr-flow-context",
		sections: [contextSection],
	});
}

type AskCoordinatorCheckpoint = {
	flowId: string;
	phase: string;
	answer?: string;
};

function createAskCoordinatorExtension(
	notify: () => void,
	maxConcurrentLocalSteps = 0,
	localSlotPollMs = 5_000,
	localSlots?: HostLocalSlots,
): Extension {
	const AskParams = obj({
		question: str({ description: "Crisp blocking question for the Coordinator." }),
		context: opt(str({ description: "Short summary of what you tried and the options." })),
	});
	const limit = Math.max(0, maxConcurrentLocalSteps);
	const pollMs = Math.max(20, localSlotPollMs);

	const askCoordinator = defineTool<
		typeof AskParams,
		Record<string, never>,
		AskCoordinatorCheckpoint
	>({
		name: "ask_coordinator",
		description:
			"Park this step durably and ask the Coordinator for guidance on a blocking design decision, ambiguity, or unresolvable issue. Execution resumes seamlessly when the Coordinator replies.",
		parameters: AskParams,
		replay: "safe",
		async execute(args, api, context) {
			const sig = await api.readSignal(HelpAnswerSignal, "answer", context);
			const savedCp = api.checkpoint;
			const answer = sig?.kind === "value" ? sig.value.answer : savedCp?.answer;

			if (answer !== undefined) {
				let flowId = savedCp?.flowId ?? "unknown";
				let phase = savedCp?.phase ?? "agent";
				let slotBlocked = false;

				// Atomically clear pendingAttention and re-acquire a local build slot before returning
				await api.commit(async (tx) => {
					const ledger = await tx.doc(FlowLedgerDoc);
					const myFlow =
						Object.values(ledger.flows).find(
							(f) => f.pendingAttention?.targetTaskId === Number(api.taskId),
						) ?? ledger.flows[flowId];

					if (myFlow) {
						flowId = myFlow.flowId;
						phase = myFlow.phase;
						delete myFlow.pendingAttention;

						if (limit > 0 && LOCAL_BUILD_STEPS.has(myFlow.phase)) {
							const slotRes = admitLocalSlot({
								localSlots,
								limit,
								flowId: myFlow.flowId,
								prNumber: myFlow.prNumber,
								projectRoot: myFlow.worktree,
								step: myFlow.phase,
								ledgerFlows: ledger.flows,
								isLedgerHolder: (f) => isFlowHoldingLocalSlot(f as FlowSummaryRecord),
							});
							if (!slotRes.acquired) {
								slotBlocked = true;
								myFlow.waitingForLocalSlot = true;
								myFlow.statusLine = `reply received — queued for local build slot (busy: ${slotRes.holderTags}) → ${myFlow.phase}`;
								myFlow.updatedAt = api.now();
								return;
							}
						}

						delete myFlow.waitingForLocalSlot;
						myFlow.statusLine = `${myFlow.phase}: resumed after coordinator reply`;
						myFlow.updatedAt = api.now();
					}
				}, context);
				notify();

				if (slotBlocked) {
					return {
						kind: "sleep",
						until: api.now() + pollMs,
						checkpoint: { flowId, phase, answer },
					};
				}

				return {
					output: [{ type: "text", text: `Coordinator reply:\n${answer}` }],
				};
			}

			// Determine flowId & phase from the conversation's instructions tag
			const agent = await api.agent(context);
			const marker = agent.instructions?.match(FLOW_MARKER_RE);
			const flowId = marker?.[1] ?? "unknown";
			const phase = marker?.[2] ?? "agent";

			await api.commit(async (tx) => {
				const ledger = await tx.doc(FlowLedgerDoc);
				const flow = ledger.flows[flowId];
				const attentionId = `help-${api.taskId}-${api.now()}`;
				const attention: PendingAttention = {
					id: attentionId,
					kind: "ask_coordinator",
					flowId,
					phase,
					summary: args.question,
					question: args.context ? `${args.question}\n\nContext:\n${args.context}` : args.question,
					targetTaskId: Number(api.taskId),
					askedAt: api.now(),
				};
				if (flow) {
					flow.pendingAttention = attention;
					delete flow.waitingForLocalSlot;
					flow.statusLine = `parked (${phase}): awaiting coordinator reply`;
					flow.updatedAt = api.now();
				}
				ledger.pendingNotifications.push({
					id: attentionId,
					flowId,
					kind: "attention",
					message: [
						`[shepherd:${flowId}] Sub-agent in phase \`${phase}\` needs Coordinator help:`,
						"",
						`Question: ${args.question}`,
						args.context ? `Context: ${args.context}` : "",
						"",
						`Reply with: shepherd({ action: "reply", flowId: "${flowId}", message: "..." })`,
					]
						.filter(Boolean)
						.join("\n"),
					createdAt: api.now(),
				});
			}, context);
			localSlots?.release(flowId);
			notify();

			return {
				kind: "sleep",
				signals: [HelpAnswerSignal.key("answer")],
				checkpoint: { flowId, phase },
			};
		},
	});

	return defineExtension({
		name: "pr-flow-coordinator-bridge",
		tools: [askCoordinator],
	});
}

export interface HungToolThresholds {
	/** Minimum tool open duration before a silent hang triggers (default 8m). */
	silentOpenAfterMs?: number;
	/** Minimum output-idle silence duration for a silent hang trigger (default 4m). */
	silentIdleAfterMs?: number;
	/** Minimum tool open duration before alerting even when output is still streaming (default 12m). */
	longOpenAfterMs?: number;
	/** Interval between repeated alerts for the same open tool call (default 5m). */
	repeatEveryMs?: number;
}

export interface HungToolAlert {
	flowId: string;
	callId: string;
	toolName: string;
	argHint?: string;
	elapsedMs: number;
	idleMs: number;
	outputTail?: string;
	reason: "silent_hang" | "long_running";
	alertCount: number;
}

export interface LiveToolTiming {
	elapsedMs: number;
	idleMs: number;
}

const DEFAULT_SILENT_OPEN_AFTER_MS = 8 * 60_000;
const DEFAULT_SILENT_IDLE_AFTER_MS = 4 * 60_000;
const DEFAULT_LONG_OPEN_AFTER_MS = 12 * 60_000;
const DEFAULT_HUNG_REPEAT_MS = 5 * 60_000;

interface TrackedToolSlot {
	startedAt: number;
	lastOutputAt: number;
	outputSig: string;
	lastAlertAt?: number;
	alertCount: number;
}

function toolSlotOutputSignature(slot: { output?: string; droppedBytes?: number; droppedLines?: number }): string {
	const out = slot.output ?? "";
	return `${slot.droppedBytes ?? 0}:${slot.droppedLines ?? 0}:${out.length}:${out.slice(-120)}`;
}

function formatCompactDur(ms: number): string {
	const secs = Math.max(0, Math.floor(ms / 1_000));
	if (secs < 60) return `${secs}s`;
	const mins = Math.floor(secs / 60);
	if (mins < 60) return `${mins}m`;
	const hrs = Math.floor(mins / 60);
	const remM = mins % 60;
	return remM > 0 ? `${hrs}h${remM}m` : `${hrs}h`;
}

/**
 * Tracks live open tool durations and output-idle time (`lastOutputAt`) per running tool call,
 * and emits repeating hung-tool alerts so deadlocked build/test JVMs never go silent.
 */
export class ToolProgressTracker {
	readonly #slots = new Map<string, TrackedToolSlot>();

	observe(
		flowId: string,
		tools: ReadonlyArray<{
			callId: string;
			name: string;
			status: string;
			output?: string;
			droppedBytes?: number;
			droppedLines?: number;
		}>,
		now: number,
	): Map<string, LiveToolTiming> {
		const activeKeys = new Set<string>();
		const timings = new Map<string, LiveToolTiming>();

		for (const slot of tools) {
			if (slot.status === "done") continue;
			const key = `${flowId}:${slot.callId}`;
			activeKeys.add(key);
			const sig = toolSlotOutputSignature(slot);
			let rec = this.#slots.get(key);
			if (!rec) {
				rec = { startedAt: now, lastOutputAt: now, outputSig: sig, alertCount: 0 };
				this.#slots.set(key, rec);
			} else if (rec.outputSig !== sig) {
				rec.outputSig = sig;
				rec.lastOutputAt = now;
			}
			timings.set(slot.callId, {
				elapsedMs: Math.max(0, now - rec.startedAt),
				idleMs: Math.max(0, now - rec.lastOutputAt),
			});
		}

		const prefix = `${flowId}:`;
		for (const key of this.#slots.keys()) {
			if (key.startsWith(prefix) && !activeKeys.has(key)) {
				this.#slots.delete(key);
			}
		}
		return timings;
	}

	collectHungAlerts(
		flowId: string,
		tools: ReadonlyArray<{
			callId: string;
			name: string;
			status: string;
			output?: string;
		}>,
		callArgs: ReadonlyMap<string, string>,
		now: number,
		thresholds: HungToolThresholds = {},
	): HungToolAlert[] {
		const silentOpenAfterMs = thresholds.silentOpenAfterMs ?? DEFAULT_SILENT_OPEN_AFTER_MS;
		const silentIdleAfterMs = thresholds.silentIdleAfterMs ?? DEFAULT_SILENT_IDLE_AFTER_MS;
		const longOpenAfterMs = thresholds.longOpenAfterMs ?? DEFAULT_LONG_OPEN_AFTER_MS;
		const repeatEveryMs = thresholds.repeatEveryMs ?? DEFAULT_HUNG_REPEAT_MS;

		const alerts: HungToolAlert[] = [];
		for (const slot of tools) {
			// Ignore parked tools (e.g. ask_coordinator sleeping for Coordinator reply)
			if (slot.status !== "running") continue;
			const rec = this.#slots.get(`${flowId}:${slot.callId}`);
			if (!rec) continue;
			const elapsedMs = Math.max(0, now - rec.startedAt);
			const idleMs = Math.max(0, now - rec.lastOutputAt);

			let reason: "silent_hang" | "long_running" | undefined;
			if (elapsedMs >= silentOpenAfterMs && idleMs >= silentIdleAfterMs) {
				reason = "silent_hang";
			} else if (elapsedMs >= longOpenAfterMs) {
				reason = "long_running";
			}
			if (!reason) continue;

			if (rec.lastAlertAt !== undefined && now - rec.lastAlertAt < repeatEveryMs) {
				continue;
			}
			rec.lastAlertAt = now;
			rec.alertCount += 1;
			const argHint = callArgs.get(slot.callId);
			const outputTail = extractLastNonEmptyLine(slot.output);
			alerts.push({
				flowId,
				callId: slot.callId,
				toolName: slot.name,
				...(argHint ? { argHint } : {}),
				elapsedMs,
				idleMs,
				...(outputTail ? { outputTail } : {}),
				reason,
				alertCount: rec.alertCount,
			});
		}
		return alerts;
	}

	pruneFlow(flowId: string): void {
		const prefix = `${flowId}:`;
		for (const key of this.#slots.keys()) {
			if (key.startsWith(prefix)) this.#slots.delete(key);
		}
	}
}

export interface LiveFlowActivity {
	flowId: string;
	conversationId: number;
	turns: number;
	liveCostUsd: number;
	state: "thinking" | "generating" | "tools" | "retrying" | "compacting" | "idle";
	summary: string;
	toolOutputTail?: string;
	streamingSnippet?: string;
	hungAlerts?: HungToolAlert[];
	activeTools: Array<{
		callId?: string;
		name: string;
		status: string;
		argHint?: string;
		outputTail?: string;
		elapsedMs?: number;
		idleMs?: number;
	}>;
}

function summarizeToolArgs(name: string, args: unknown): string | undefined {
	if (!args || typeof args !== "object") return undefined;
	const rec = args as Record<string, unknown>;
	if (name === "bash" && typeof rec.command === "string") {
		return rec.command.replace(/\s+/g, " ").trim().slice(0, 80);
	}
	if ((name === "read" || name === "edit" || name === "write") && typeof rec.path === "string") {
		const p = rec.path.trim();
		const parts = p.split("/");
		return parts.length > 2 ? parts.slice(-2).join("/") : p;
	}
	if (name === "ask_coordinator" && typeof rec.question === "string") {
		return rec.question.replace(/\s+/g, " ").trim().slice(0, 70);
	}
	for (const v of Object.values(rec)) {
		if (typeof v === "string" && v.trim()) {
			return v.replace(/\s+/g, " ").trim().slice(0, 60);
		}
	}
	return undefined;
}

function extractLastNonEmptyLine(text: string | undefined, maxLen = 110): string | undefined {
	if (!text) return undefined;
	const lines = text
		.split(/\r?\n/)
		.map((l) => l.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "").trim())
		.filter(Boolean);
	const last = lines.at(-1);
	return last ? last.slice(0, maxLen) : undefined;
}

function extractCallArgMap(entries: readonly { model?: readonly unknown[] }[]): Map<string, string> {
	const map = new Map<string, string>();
	for (const entry of entries) {
		const msg = entry.model?.[0] as { role?: string; content?: unknown } | undefined;
		if (msg?.role !== "assistant" || !Array.isArray(msg.content)) continue;
		for (const block of msg.content as Array<{ type?: string; id?: string; name?: string; arguments?: unknown }>) {
			if (block.type === "toolCall" && block.id && block.name) {
				const hint = summarizeToolArgs(block.name, block.arguments);
				if (hint) map.set(block.id, hint);
			}
		}
	}
	return map;
}

export function deriveLiveActivity(params: {
	flowId: string;
	conversationId: number;
	live: Readonly<LiveState> | undefined;
	usageCostUsd: number;
	callArgs: ReadonlyMap<string, string>;
	toolTimings?: ReadonlyMap<string, LiveToolTiming>;
	hungAlerts?: HungToolAlert[];
}): LiveFlowActivity {
	const { flowId, conversationId, live, usageCostUsd, callArgs, toolTimings, hungAlerts } = params;
	const turns = live?.run?.turns ?? 0;

	if (live?.compactions && live.compactions.length > 0) {
		return {
			flowId,
			conversationId,
			turns,
			liveCostUsd: usageCostUsd,
			state: "compacting",
			summary: "compacting context…",
			activeTools: [],
		};
	}

	if (live?.tools && live.tools.length > 0) {
		const activeTools = live.tools.map((slot) => {
			const argHint = callArgs.get(slot.callId);
			const outputTail = extractLastNonEmptyLine(slot.output);
			const timing = toolTimings?.get(slot.callId);
			return {
				callId: slot.callId,
				name: slot.name,
				status: slot.status,
				...(argHint ? { argHint } : {}),
				...(outputTail ? { outputTail } : {}),
				...(timing ? { elapsedMs: timing.elapsedMs, idleMs: timing.idleMs } : {}),
			};
		});
		const running = activeTools.filter((t) => t.status === "running" || t.status === "sleeping" || t.status === "pending");
		const focus = running.length > 0 ? running : activeTools;
		const summary = focus
			.slice(0, 3)
			.map((t) => {
				const arg = t.argHint ? `(${t.argHint})` : "";
				if (t.status === "sleeping") return `${t.name}${arg} [parked]`;
				if (t.status === "running" && t.elapsedMs !== undefined && t.elapsedMs >= 30_000) {
					const idleMs = t.idleMs ?? 0;
					const idleTag =
						idleMs >= 60_000
							? `quiet ${formatCompactDur(idleMs)}`
							: idleMs >= 5_000
								? `out ${formatCompactDur(idleMs)} ago`
								: "active";
					return `${t.name}${arg} [${formatCompactDur(t.elapsedMs)} · ${idleTag}]`;
				}
				return `${t.name}${arg}`;
			})
			.join(", ");
		const tail = focus.find((t) => t.outputTail)?.outputTail;
		return {
			flowId,
			conversationId,
			turns,
			liveCostUsd: usageCostUsd,
			state: "tools",
			summary: summary || "running tools…",
			...(tail ? { toolOutputTail: tail } : {}),
			...(hungAlerts && hungAlerts.length > 0 ? { hungAlerts } : {}),
			activeTools,
		};
	}

	if (live?.generation?.retry) {
		return {
			flowId,
			conversationId,
			turns,
			liveCostUsd: usageCostUsd,
			state: "retrying",
			summary: `retrying (attempt ${live.generation.attempt}): ${live.generation.retry.error.slice(0, 60)}`,
			activeTools: [],
		};
	}

	if (live?.generation) {
		const content = (live.generation.message as AssistantMessage | undefined)?.content;
		let textSnippet = "";
		let hasThinking = false;
		if (Array.isArray(content)) {
			for (const b of content as Array<{ type?: string; text?: string; thinking?: string }>) {
				if (b.type === "text" && b.text) textSnippet += b.text;
				if (b.type === "thinking" && b.thinking) hasThinking = true;
			}
		}
		const clean = textSnippet.replace(/\s+/g, " ").trim();
		if (clean) {
			const tail = clean.length > 72 ? `…${clean.slice(-72)}` : clean;
			return {
				flowId,
				conversationId,
				turns,
				liveCostUsd: usageCostUsd,
				state: "generating",
				summary: `generating: "${tail}"`,
				streamingSnippet: clean.slice(-400),
				activeTools: [],
			};
		}
		return {
			flowId,
			conversationId,
			turns,
			liveCostUsd: usageCostUsd,
			state: "thinking",
			summary: hasThinking ? "thinking…" : "calling model…",
			activeTools: [],
		};
	}

	return {
		flowId,
		conversationId,
		turns,
		liveCostUsd: usageCostUsd,
		state: "idle",
		summary: "working…",
		activeTools: [],
	};
}

/**
 * In-process durable engine wrapping one `@earendil-works/pi-durable` Harness.
 * Cleanly opens/resumes from SQLite, enforces single-writer PID locking when
 * backed by a file, and exposes typed control methods for the Pi extension.
 */
export class PrFlowEngine {
	readonly harness: Harness;
	readonly #deliveryTask: ReturnType<typeof createPRDeliveryTask>;
	readonly #callbacks: EngineCallbacks;
	readonly #lockPath?: string;
	readonly #localSlots?: HostLocalSlots;
	readonly #projectRoot: string;
	readonly #maxConcurrentLocalSteps: number;
	readonly #localSlotPollMs: number;
	readonly #toolTracker = new ToolProgressTracker();
	readonly #now: () => number;
	#resumeTimer?: ReturnType<typeof setTimeout>;
	#closed = false;
	#slotsReady = false;

	private constructor(
		harness: Harness,
		deliveryTask: ReturnType<typeof createPRDeliveryTask>,
		callbacks: EngineCallbacks,
		projectRoot: string,
		lockPath?: string,
		now?: () => number,
		localSlots?: HostLocalSlots,
		maxConcurrentLocalSteps = 0,
		localSlotPollMs = 5_000,
	) {
		this.harness = harness;
		this.#deliveryTask = deliveryTask;
		this.#callbacks = callbacks;
		this.#projectRoot = projectRoot;
		this.#lockPath = lockPath;
		this.#now = now ?? (() => Date.now());
		this.#localSlots = localSlots;
		this.#maxConcurrentLocalSteps = Math.max(0, maxConcurrentLocalSteps);
		this.#localSlotPollMs = Math.max(20, localSlotPollMs);
	}

	static async open(
		options: PrFlowEngineOptions & { projectRoot: string; lockPath?: string; startScheduling?: boolean },
	): Promise<PrFlowEngine> {
		const callbacks = options.callbacks ?? {};
		const gateway = options.gateway ?? createGitHubGateway(undefined, { botLogins: loadBotLogins(options.projectRoot) });

		let engineRef: PrFlowEngine | undefined;
		const notify = () => {
			if (!engineRef || engineRef.#closed) return;
			void engineRef.snapshotLedger().then((ledger) => {
				callbacks.onLedgerUpdated?.(ledger);
			});
		};

		const { writerToolsExt, readOnlyToolsExt } = createFlowToolExtensions(
			options.defaultBashTimeoutSec ?? DEFAULT_BASH_TIMEOUT_SEC,
		);
		const contextExt = buildContextSections(options.projectRoot, options.configuredEnvKeys);
		const localSlots = options.localSlotsDir ? new HostLocalSlots({ dir: options.localSlotsDir }) : undefined;
		const coordExt = createAskCoordinatorExtension(
			notify,
			options.maxConcurrentLocalSteps,
			options.localSlotPollMs,
			localSlots,
		);
		const deliveryTask = createPRDeliveryTask({
			gateway,
			writerToolsExt,
			readOnlyToolsExt,
			contextExt,
			coordExt,
			notify,
			getCiStats: callbacks.getCiStats,
			onPrPolled: callbacks.onPrPolled,
			maxConcurrentLocalSteps: options.maxConcurrentLocalSteps,
			localSlotPollMs: options.localSlotPollMs,
			localSlots,
		});
		const workflowExt = defineExtension({
			name: "pr-flow-workflow",
			tasks: [deliveryTask],
		});

		const registry = createRegistry();
		registry.install(writerToolsExt);
		registry.install(readOnlyToolsExt);
		registry.install(contextExt);
		registry.install(coordExt);
		registry.install(workflowExt);

		const harness = await Harness.open(
			options.storage,
			{
				models: options.models,
				registry,
				...(options.now ? { now: options.now } : {}),
				env: ({ cwd }) =>
					new NodeExecutionEnv({
						cwd: cwd ?? options.projectRoot,
						...(options.shellEnv ? { shellEnv: options.shellEnv } : {}),
					}),
				settings: {
					compaction: {
						enabled: true,
						reserveTokens: 32_768,
						keepRecentTokens: 20_000,
						backgroundTokens: 65_536,
						modelOverrides: {
							"github-copilot/gpt-6.3-astra": {
								reserveTokens: 525_000,
								backgroundTokens: 100_000,
							},
						},
					},
					retry: {
						enabled: true,
						maxRetries: 3,
						baseDelayMs: 2_000,
					},
				},
				onReport: (info) => {
					const errMsg = formatErrorMessage(info.error);
					callbacks.onReportError?.(`${info.kind}: ${errMsg}`);
					if (info.kind === "task_faulted" && engineRef && !engineRef.#closed) {
						void engineRef.reconcileFaultedFlows(errMsg);
					}
				},
			},
			BACKGROUND_CONTEXT,
		);

		await harness.root(BACKGROUND_CONTEXT);
		const engine = new PrFlowEngine(
			harness,
			deliveryTask,
			callbacks,
			options.projectRoot,
			options.lockPath,
			options.now,
			localSlots,
			options.maxConcurrentLocalSteps ?? 0,
			options.localSlotPollMs ?? 5_000,
		);
		engineRef = engine;
		await engine.reconcileFaultedFlows();

		if (options.startScheduling) {
			await engine.#resumeRespectingHostSlots();
		}
		return engine;
	}

	static async openSqlite(params: {
		dbPath: string;
		lockPath: string;
		projectRoot: string;
		models: Models | (() => Models);
		gateway?: GitHubGateway;
		callbacks?: EngineCallbacks;
		shellEnv?: NodeJS.ProcessEnv;
		configuredEnvKeys?: readonly string[];
		maxConcurrentLocalSteps?: number;
		localSlotsDir?: string;
		localSlotPollMs?: number;
		defaultBashTimeoutSec?: number;
		startScheduling?: boolean;
	}): Promise<PrFlowEngine> {
		fs.mkdirSync(path.dirname(params.dbPath), { recursive: true });
		acquirePidLock(params.lockPath);
		try {
			const storage = await openNodeSqliteStorage(params.dbPath);
			return await PrFlowEngine.open({
				storage,
				projectRoot: params.projectRoot,
				lockPath: params.lockPath,
				models: params.models,
				gateway: params.gateway,
				callbacks: params.callbacks,
				...(params.shellEnv ? { shellEnv: params.shellEnv } : {}),
				...(params.configuredEnvKeys ? { configuredEnvKeys: params.configuredEnvKeys } : {}),
				...(params.maxConcurrentLocalSteps !== undefined
					? { maxConcurrentLocalSteps: params.maxConcurrentLocalSteps }
					: {}),
				localSlotsDir: params.localSlotsDir ?? path.join(getStoreDir(), "local-slots"),
				...(params.localSlotPollMs !== undefined ? { localSlotPollMs: params.localSlotPollMs } : {}),
				...(params.defaultBashTimeoutSec !== undefined
					? { defaultBashTimeoutSec: params.defaultBashTimeoutSec }
					: {}),
				startScheduling: params.startScheduling,
			});
		} catch (err) {
			releasePidLock(params.lockPath);
			throw err;
		}
	}

	/**
	 * Gate SQLite harness resume on host-wide build slot capacity whenever the reopened ledger
	 * contains already-running heavy conversations, so reopening cannot exceed `maxConcurrentLocalSteps`.
	 */
	async #resumeRespectingHostSlots(): Promise<void> {
		if (this.#closed) return;
		if (this.#resumeTimer) {
			clearTimeout(this.#resumeTimer);
			this.#resumeTimer = undefined;
		}
		if (this.#localSlots && this.#maxConcurrentLocalSteps > 0) {
			const ledger = await this.snapshotLedger();
			const heavy = Object.values(ledger.flows).filter(isFlowHoldingLocalSlot);
			if (heavy.length > 0) {
				const acquiredIds: string[] = [];
				for (const flow of heavy) {
					const res = this.#localSlots.tryAcquire({
						flowId: flow.flowId,
						nativeSession: flow.native?.session,
						prNumber: flow.prNumber,
						projectRoot: this.#projectRoot,
						step: flow.phase,
						limit: this.#maxConcurrentLocalSteps,
						isLocalFlowActive: (id) => Boolean(ledger.flows[id] && isFlowHoldingLocalSlot(ledger.flows[id]!)),
					});
					if (!res.acquired) {
						for (const id of acquiredIds) this.#localSlots.release(id);
						this.#resumeTimer = setTimeout(() => {
							this.#resumeTimer = undefined;
							void this.#resumeRespectingHostSlots();
						}, this.#localSlotPollMs);
						this.#resumeTimer.unref?.();
						return;
					}
					if (!flow.native) acquiredIds.push(flow.flowId);
				}
			}
		}
		if (!this.#closed) {
			this.#slotsReady = true;
			this.harness.resume();
		}
	}

	resumeScheduling(): void {
		if (!this.#closed) void this.#resumeRespectingHostSlots();
	}

	/**
	 * Reconcile `FlowLedgerDoc` against actual `pi-durable` task states so any task that
	 * already terminated/faulted (e.g. from an earlier crash or pre-fix transient error)
	 * never lingers as a silent zombie in `pr_flow status`.
	 */
	async reconcileFaultedFlows(reportReason?: string): Promise<number> {
		if (this.#closed) return 0;
		const ledger = await this.snapshotLedger();
		const activeFlows = Object.values(ledger.flows).filter((f) => !TERMINAL_FLOW_PHASES.has(f.phase));
		if (activeFlows.length === 0) return 0;

		const dead: Array<{ flow: FlowSummaryRecord; nextPhase: "faulted" | "aborted" | "done"; reason: string }> = [];
		for (const flow of activeFlows) {
			const rec = await this.harness.getTask(flow.taskId as TaskId, BACKGROUND_CONTEXT);
			if (!rec) {
				dead.push({ flow, nextPhase: "faulted", reason: "underlying durable task missing" });
				continue;
			}
			if (rec.state.status === "terminal") {
				const outcome = rec.state.outcome as { status?: string; reason?: string; error?: unknown } | undefined;
				const outcomeStatus = outcome?.status ?? "faulted";
				if (outcomeStatus === "completed") {
					dead.push({ flow, nextPhase: "done", reason: "task completed" });
				} else if (outcomeStatus === "aborted") {
					dead.push({ flow, nextPhase: "aborted", reason: outcome?.reason ?? "task aborted" });
				} else {
					const errDetail =
						outcome?.error !== undefined
							? formatErrorMessage(outcome.error)
							: outcome?.reason || reportReason || "unexpected task fault";
					dead.push({ flow, nextPhase: "faulted", reason: errDetail });
				}
			}
		}

		if (dead.length === 0) return 0;
		const root = await this.harness.root(BACKGROUND_CONTEXT);
		const now = Date.now();
		await root.commit(async (tx) => {
			const doc = await tx.doc(FlowLedgerDoc);
			for (const item of dead) {
				const f = doc.flows[item.flow.flowId];
				if (!f || TERMINAL_FLOW_PHASES.has(f.phase)) continue;
				const prevPhase = f.phase;
				const shortReason = item.reason.replace(/\s+/g, " ").trim().slice(0, 180);
				f.phase = item.nextPhase;
				f.statusLine =
					item.nextPhase === "faulted"
						? `faulted in ${prevPhase}: ${shortReason}`
						: item.nextPhase === "aborted"
							? `aborted (${shortReason})`
							: `PR #${f.prNumber ?? "?"} merged`;
				delete f.activeConversationId;
				delete f.nativeStep;
				delete f.waitingForLocalSlot;
				delete f.controlKey;
				delete f.gateKey;
				f.completedAt = now;
				f.updatedAt = now;

				if (item.nextPhase === "faulted") {
					const notifId = `faulted-${f.flowId}-${f.taskId}`;
					f.pendingAttention = {
						id: notifId,
						kind: "stuck_or_failed",
						flowId: f.flowId,
						phase: "faulted",
						summary: `Task #${f.taskId} faulted during \`${prevPhase}\`: ${shortReason}`,
						askedAt: now,
					};
					if (!doc.pendingNotifications.some((n) => n.id === notifId)) {
						doc.pendingNotifications.push({
							id: notifId,
							flowId: f.flowId,
							kind: "error",
							message: [
								`[shepherd:${f.flowId}] Durable task #${f.taskId}${f.prNumber ? ` (PR #${f.prNumber})` : ""} faulted during \`${prevPhase}\`: ${shortReason}`,
								`You can re-attach cleanly with \`shepherd({ action: "start", worktree: "${f.worktree}", branch: "${f.branch}", baseBranch: "${f.baseBranch}", title: "${f.title.replace(/"/g, '\\"')}", task: "...", startPhase: "${f.prNumber ? "bot_review_loop" : "implement"}"${f.prNumber ? `, prNumber: ${f.prNumber}` : ""} })\`.`,
							].join("\n"),
							createdAt: now,
						});
					}
				} else {
					delete f.pendingAttention;
				}
			}
		}, BACKGROUND_CONTEXT);

		for (const item of dead) {
			this.#localSlots?.release(item.flow.flowId);
		}
		this.#callbacks.onLedgerUpdated?.(await this.snapshotLedger());
		return dead.length;
	}

	async nativeRequest(coordinator: string, req: NativeRequest, owns: () => boolean) {
		const job = await this.harness.commit(tx => nativeRequest(tx, coordinator, req, () => !this.#closed && this.#slotsReady && owns()), BACKGROUND_CONTEXT);
		if (job && req.workerPid && this.#maxConcurrentLocalSteps > 0) {
			this.#localSlots?.bindWorker(job.flowId, job.session, req.workerPid);
		}
		return job;
	}

	async startFlow(input: PRDeliveryInput): Promise<FlowSummaryRecord> {
		const root = await this.harness.root(BACKGROUND_CONTEXT);
		await this.reconcileFaultedFlows();
		const existing = await this.snapshotLedger();
		if (existing.flows[input.flowId] && !TERMINAL_FLOW_PHASES.has(existing.flows[input.flowId]!.phase)) {
			throw new Error(`Flow "${input.flowId}" is already active in phase ${existing.flows[input.flowId]!.phase}`);
		}

		// Guard against two concurrent active flows targeting the same worktree
		const canonicalWt = path.resolve(input.worktree);
		for (const f of Object.values(existing.flows)) {
			if (
				!TERMINAL_FLOW_PHASES.has(f.phase) &&
				(path.resolve(f.worktree) === canonicalWt || (f.repo.toLowerCase() === input.repo.toLowerCase() &&
					((input.prNumber && f.prNumber === input.prNumber) || (input.native && f.branch === input.branch))))
			) {
				throw new Error(
					`Worktree "${input.worktree}" is already owned by active flow "${f.flowId}" (${f.phase}). Pause or abort it first.`,
				);
			}
		}

		if (input.startPhase === "ready_for_human") throw new Error("Start at awaiting_ready_ack; Ready requires approval");
		if (input.native && !this.#slotsReady && this.#resumeTimer) throw new Error("Waiting for host build slots before starting new work");
		const safeInput = stripUndefined(input);
		const record = await root.commit(async (tx) => {
			const taskId = await tx.createTask(this.#deliveryTask, safeInput, {
				ownership: { kind: "conversation" },
			});
			const ledger = await tx.doc(FlowLedgerDoc);
			return upsertFlowInLedger(ledger, safeInput, taskId, Date.now(), {
				taskId: Number(taskId),
				native: safeInput.native, nativeStep: undefined,
				phase: safeInput.startPhase,
				statusLine: `starting (${safeInput.startPhase})`,
				...(safeInput.prNumber !== undefined ? { prNumber: safeInput.prNumber } : {}),
				...(safeInput.prUrl !== undefined ? { prUrl: safeInput.prUrl } : {}),
				activeConversationId: undefined,
				waitingForLocalSlot: undefined,
				controlKey: undefined,
				gateKey: undefined,
				pendingAttention: undefined,
				completedAt: undefined,
			});
		}, BACKGROUND_CONTEXT);

		await this.#resumeRespectingHostSlots();
		this.#callbacks.onLedgerUpdated?.(await this.snapshotLedger());
		return record;
	}

	async replyFlow(params: {
		flowId: string;
		message?: string;
		decision?: GateDecisionValue["decision"];
		reviewers?: string[];
	}): Promise<string> {
		const ledger = await this.snapshotLedger();
		const flow = ledger.flows[params.flowId];
		if (!flow) throw new Error(`Unknown flow "${params.flowId}"`);

		// Case 1: parked sub-agent `ask_coordinator` tool call
		if (flow.pendingAttention?.kind === "ask_coordinator" && flow.pendingAttention.targetTaskId !== undefined) {
			if (params.decision !== undefined || params.reviewers) throw new Error("ask_coordinator takes only a private message");
			const answer = params.message?.trim();
			if (!answer) throw new Error("A reply message is required to answer ask_coordinator");
			const res = await this.harness.signal(
				flow.pendingAttention.targetTaskId as TaskId,
				HelpAnswerSignal,
				"answer",
				{ answer },
				BACKGROUND_CONTEXT,
			);
			return `Delivered answer to sub-agent (${res})`;
		}

		// Case 2: parked gate (`awaiting_ready_ack` or `awaiting_human_decision`)
		if (flow.gateKey) {
			const rec = await this.harness.getTask(flow.taskId as TaskId, BACKGROUND_CONTEXT);
			if (!rec || rec.state.status !== "sleeping") throw new Error("Gate is no longer waiting");
			const cp = rec.state.checkpoint as PRDeliveryCheckpoint;
			if (flow.gateKey !== `gate-${cp.seq}`) throw new Error("Gate changed; inspect before replying");
			const { decision } = gateDecision(cp, params);
			const res = await this.harness.signal(
				flow.taskId as TaskId,
				GateDecisionSignal,
				flow.gateKey,
				{
					decision,
					...(params.message ? { message: params.message } : {}),
					...(params.reviewers ? { reviewers: params.reviewers } : {}),
				},
				BACKGROUND_CONTEXT,
			);
			return `Delivered gate decision "${decision}" (${res})`;
		}

		throw new Error(`Flow "${params.flowId}" is not waiting for a reply (phase: ${flow.phase})`);
	}

	async controlFlow(params: {
		flowId: string;
		command: "pause" | "resume" | "jump" | "abort";
		phase?: string;
		prNumber?: number;
		prUrl?: string;
		note?: string;
	}): Promise<string> {
		const ledger = await this.snapshotLedger();
		const flow = ledger.flows[params.flowId];
		if (!flow) throw new Error(`Unknown flow "${params.flowId}"`);

		if (flow.nativeStep) throw new Error("Stop the active PR session in Roam first; Shepherd will park the step.");
		if (flow.native && (params.command === "jump" || params.prNumber !== undefined || params.prUrl !== undefined)) throw new Error("Native delivery cannot skip review or approval. Retry the current gate.");
		if (params.command === "abort") {
			const res = await this.harness.abortTask(flow.taskId as TaskId, BACKGROUND_CONTEXT);
			await this.reconcileFaultedFlows("aborted by user");
			this.#localSlots?.release(flow.flowId);
			return `Abort requested (${res})`;
		}

		validateControl(flow.phase, params.command, params.phase);
		if (params.command === "jump") {
			if (!params.phase || !isValidJumpPhase(params.phase)) {
				throw new Error(`Invalid jump phase "${params.phase ?? ""}"`);
			}
		}

		if (!flow.controlKey) {
			throw new Error(
				`Flow "${params.flowId}" is currently in a short deterministic transition (${flow.phase}); try again in a moment.`,
			);
		}

		const res = await this.harness.signal(
			flow.taskId as TaskId,
			ControlSignal,
			flow.controlKey,
			{
				command: params.command,
				...(params.phase ? { phase: params.phase } : {}),
				...(params.prNumber !== undefined ? { prNumber: params.prNumber } : {}),
				...(params.prUrl ? { prUrl: params.prUrl } : {}),
				...(params.note ? { note: params.note } : {}),
			},
			BACKGROUND_CONTEXT,
		);
		return `Control "${params.command}" delivered (${res})`;
	}

	async snapshotLedger(): Promise<FlowLedgerState> {
		const snap = await this.harness.snapshot(FlowLedgerDoc, BACKGROUND_CONTEXT);
		return snap ? (JSON.parse(JSON.stringify(snap)) as FlowLedgerState) : { flows: {}, pendingNotifications: [] };
	}

	async takeNextUndeliveredNotification(): Promise<{ id: string; flowId: string; kind: string; message: string } | undefined> {
		const ledger = await this.snapshotLedger();
		const next = ledger.pendingNotifications.find((n) => n.deliveredAt === undefined);
		if (!next) return undefined;
		await this.harness.commit(async (tx) => {
			const doc = await tx.doc(FlowLedgerDoc);
			const target = doc.pendingNotifications.find((n) => n.id === next.id);
			if (target && target.deliveredAt === undefined) {
				target.deliveredAt = Date.now();
			}
			// Keep ledger tidy: drop delivered notifications older than 25 entries
			if (doc.pendingNotifications.length > 40) {
				const delivered = doc.pendingNotifications.filter((n) => n.deliveredAt !== undefined);
				if (delivered.length > 20) {
					const dropIds = new Set(delivered.slice(0, delivered.length - 20).map((n) => n.id));
					doc.pendingNotifications = doc.pendingNotifications.filter((n) => !dropIds.has(n.id));
				}
			}
		}, BACKGROUND_CONTEXT);
		return next;
	}

	async getLiveFlowActivity(
		flowId: string,
		options?: { collectAlerts?: boolean; hungThresholds?: HungToolThresholds },
	): Promise<LiveFlowActivity | undefined> {
		if (this.#closed) return undefined;
		const ledger = await this.snapshotLedger();
		const flow = ledger.flows[flowId];
		const convId = flow?.activeConversationId;
		if (!flow || convId === undefined) {
			this.#toolTracker.pruneFlow(flowId);
			return undefined;
		}

		const [live, usage, conv] = await Promise.all([
			this.harness.snapshot(LiveDoc, convId as ConversationId, BACKGROUND_CONTEXT),
			this.harness.snapshot(UsageDoc, convId as ConversationId, BACKGROUND_CONTEXT),
			this.harness.conversation(convId as ConversationId, BACKGROUND_CONTEXT),
		]);
		let callArgs = new Map<string, string>();
		if (conv && live?.tools && live.tools.length > 0) {
			const recent = await conv.entries({}, 6, undefined, BACKGROUND_CONTEXT);
			callArgs = extractCallArgMap(recent.items);
		}
		const now = this.#now();
		const tools = live?.tools ?? [];
		const toolTimings = this.#toolTracker.observe(flowId, tools, now);
		const hungAlerts = options?.collectAlerts
			? this.#toolTracker.collectHungAlerts(flowId, tools, callArgs, now, options.hungThresholds)
			: undefined;
		return deriveLiveActivity({
			flowId,
			conversationId: convId,
			live,
			usageCostUsd: sumUsageCost(usage),
			callArgs,
			toolTimings,
			hungAlerts,
		});
	}

	async submitAction(menu: ActionMenu, selection: Selection, ownsRunner: () => boolean): Promise<void> {
		await this.harness.commit(tx => deliverAction(tx, menu, selection, () => !this.#closed && ownsRunner()), BACKGROUND_CONTEXT);
	}

	async inspectMenu(flow: FlowSummaryRecord): Promise<ActionMenu | undefined> {
		const read = (id: TaskId) => this.harness.getTask(id, BACKGROUND_CONTEXT);
		return actionMenu(flow, await read(flow.taskId as TaskId), read);
	}

	async inspectProgress(flow: FlowSummaryRecord, ownsRunner = false): Promise<{ progress: string[]; menu?: ActionMenu }> {
		const task = await this.harness.getTask(flow.taskId as TaskId, BACKGROUND_CONTEXT);
		if (!task || task.state.status === "terminal" || task.state.status === "completing") return { progress: [] };
		const cp = task.state.checkpoint as PRDeliveryCheckpoint;
		const input = task.input as unknown as PRDeliveryInput;
		if (flow.gateKey && flow.gateKey !== `gate-${cp.seq}`) return { progress: ["Gate changed · refreshing…"] };
		const lines: string[] = [];
		if (flow.activeConversationId !== undefined) {
			const staged = await this.harness.snapshot(StepDoc, flow.activeConversationId as ConversationId, BACKGROUND_CONTEXT);
			if (staged?.replies.length) lines.push(`Staged replies: ${staged.replies.length} · pending step completion`);
		}
		if (cp.phase === "awaiting_ready_ack") {
			const reviewers = cp.reviewersOverride ?? input.prConfig.reviewers;
			lines.push(`Reviewers: ${reviewers.join(", ") || "none configured"}`);
		}
		if (cp.botReviewRound) lines.push(`Bot review ${cp.botReviewRound}/${input.maxBotReviewRounds ?? 2}`);
		if (cp.humanAutoFixRounds) lines.push(`Auto-fix ${cp.humanAutoFixRounds}/${Math.max(1, Math.min(input.maxBotFixRounds, 3))}`);
		if (cp.watermark.waitCount && !flow.ciWaitAttempt) lines.push(`CI wait attempt ${cp.watermark.waitCount}/3`);
		if (cp.pendingFeedback?.length && cp.phase === "awaiting_human_decision") {
			for (const target of cp.pendingFeedback) {
				const location = target.kind === "review_thread" ? `review comment #${target.commentId ?? "?"} ${target.path ?? ""}`
					: target.kind === "issue_comment" ? "PR conversation" : "review body";
				lines.push(`@${target.author} · ${location}: ${target.body}`);
			}
			if (cp.pendingFeedback.length > 1) lines.push(`${cp.pendingFeedback.length} targets · manual review required`);
		}
		const menu = ownsRunner ? await actionMenu(flow, task, id => this.harness.getTask(id, BACKGROUND_CONTEXT)) : undefined;
		return { progress: lines, menu };
	}

	async inspectRecentConversation(flowId: string, limit = 16): Promise<string[]> {
		const ledger = await this.snapshotLedger();
		const flow = ledger.flows[flowId];
		const convId = flow?.activeConversationId ?? flow?.lastConversationId;
		if (!flow || convId === undefined) return [];
		const conv = await this.harness.conversation(convId as ConversationId, BACKGROUND_CONTEXT);
		if (!conv) return [];
		const page = await conv.entries({}, limit, undefined, BACKGROUND_CONTEXT);
		const lines: string[] = [];
		for (const entry of [...page.items].reverse()) {
			const msg = entry.model?.[0] as { role?: string; content?: unknown; toolName?: string; isError?: boolean } | undefined;
			if (!msg) continue;
			const role = msg.role ?? entry.kind;
			if (role === "toolResult") {
				const raw = Array.isArray(msg.content)
					? (msg.content as Array<{ type?: string; text?: string }>)
							.filter((b) => b.type === "text" && b.text)
							.map((b) => b.text!)
							.join(" ")
					: typeof msg.content === "string"
						? msg.content
						: "";
				const preview = raw.replace(/\s+/g, " ").trim().slice(0, 140);
				const tag = msg.isError ? "ERR" : "ok";
				lines.push(`  <- ${msg.toolName ?? "tool"} [${tag}] ${preview}`);
				continue;
			}
			let text = "";
			if (typeof msg.content === "string") {
				text = msg.content;
			} else if (Array.isArray(msg.content)) {
				text = (msg.content as Array<{ type?: string; text?: string; name?: string; arguments?: unknown }>)
					.map((b) => {
						if (b.type === "text") return b.text ?? "";
						if (b.type === "toolCall" && b.name) {
							const hint = summarizeToolArgs(b.name, b.arguments);
							return `[${b.name}${hint ? `(${hint})` : ""}]`;
						}
						return "";
					})
					.filter(Boolean)
					.join(" ");
			}
			if (text.trim()) {
				lines.push(`[${role}] ${text.replace(/\s+/g, " ").trim().slice(0, 240)}`);
			}
		}
		return lines;
	}

	async close(): Promise<void> {
		if (this.#closed) return;
		this.#closed = true;
		if (this.#resumeTimer) {
			clearTimeout(this.#resumeTimer);
			this.#resumeTimer = undefined;
		}
		try {
			await this.harness.close(BACKGROUND_CONTEXT);
		} finally {
			this.#localSlots?.dispose();
			if (this.#lockPath) releasePidLock(this.#lockPath);
		}
	}
}

export { acquirePidLock, releasePidLock };
