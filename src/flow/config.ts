import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
	CopilotEffort,
	FlowHooksConfig,
	FlowModelsConfig,
	FlowStartOverrides,
	IgnoreCheckRule,
	PrMetadataConfig,
	ProjectFlowConfig,
} from "./types.ts";

export const DEFAULT_MODELS: FlowModelsConfig = {
	implement: "github-copilot/gpt-6.3-astra:high",
	simplify: "github-copilot/gpt-6.3-astra:high",
	review: "github-copilot/claude-opus-5.5:high",
	describe: "github-copilot/gemini-4-neon:high",
	fix: "github-copilot/gpt-6.3-astra:high",
	triage: "github-copilot/claude-opus-5.5:high",
	ciTriage: "github-copilot/claude-sonnet-5.5:medium",
};

export const DEFAULT_PR_CONFIG: PrMetadataConfig = {
	labels: [],
	projects: [],
	removeProjects: [],
	reviewers: [],
	trimAutoReviewers: false,
	copilotReview: "ADAPTIVE",
	issueStatus: {},
};

export const DEFAULT_CONFIG: ProjectFlowConfig = {
	repo: "",
	defaultBranch: "main",
	maxReviewRounds: 4,
	maxBotFixRounds: 4,
	maxTurnsPerStep: 160,
	maxConcurrentLocalSteps: 0,
	defaultBashTimeoutSec: 900,
	pollActiveMs: 35_000,
	pollQuietMs: 75_000,
	models: { ...DEFAULT_MODELS },
	pr: { ...DEFAULT_PR_CONFIG, issueStatus: {} },
	ignoreChecks: [],
	hooks: {},
	env: {},
};

interface RawPrFlowFile {
	repo?: string;
	defaultBranch?: string;
	maxReviewRounds?: number;
	maxBotFixRounds?: number;
	maxTurnsPerStep?: number;
	maxConcurrentLocalSteps?: number;
	defaultBashTimeoutSec?: number;
	pollActiveMs?: number;
	pollQuietMs?: number;
	models?: Partial<FlowModelsConfig>;
	pr?: Partial<PrMetadataConfig>;
	ignoreChecks?: IgnoreCheckRule[];
	hooks?: Partial<FlowHooksConfig>;
	env?: Record<string, unknown>;
}

interface RawShepherdFile {
	repo?: string;
	ignoreChecks?: IgnoreCheckRule[];
	flow?: RawPrFlowFile;
}

function readJsonFile<T>(filePath: string): T | undefined {
	try {
		if (!fs.existsSync(filePath)) return undefined;
		return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
	} catch {
		return undefined;
	}
}

function asStringArray(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return value.filter((v): v is string => typeof v === "string" && v.trim().length > 0).map((v) => v.trim());
}

function parseCopilotEffort(value: unknown, fallback: CopilotEffort): CopilotEffort {
	if (value === false || value === "off" || value === "none") return false;
	if (value === "ADAPTIVE" || value === "STANDARD") return value;
	return fallback;
}

/**
 * Walk upward from `cwd` to locate the project root containing `.pr-flow.json`,
 * `.shepherd.json`, or `.git`.
 */
export function resolveProjectRoot(cwd: string): string {
	let current = path.resolve(cwd);
	while (true) {
		if (
			fs.existsSync(path.join(current, ".pr-flow.json")) ||
			fs.existsSync(path.join(current, ".shepherd.json"))
		) {
			return current;
		}
		const parent = path.dirname(current);
		if (parent === current) break;
		current = parent;
	}
	return path.resolve(cwd);
}

/**
 * Load declarative flow config from `.pr-flow.json` or `.shepherd.json` (`"flow"` section),
 * inheriting top-level `repo` and `ignoreChecks` from `.shepherd.json` so nothing is duplicated.
 */
export function loadProjectFlowConfig(projectRoot: string): ProjectFlowConfig {
	const shepherd = readJsonFile<RawShepherdFile>(path.join(projectRoot, ".shepherd.json"));
	const standalone = readJsonFile<RawPrFlowFile>(path.join(projectRoot, ".pr-flow.json"));
	const flow: RawPrFlowFile | undefined = standalone ?? shepherd?.flow;

	const rawPr = flow?.pr;
	const pr: PrMetadataConfig = {
		labels: rawPr?.labels ? asStringArray(rawPr.labels) : [],
		projects: rawPr?.projects ? asStringArray(rawPr.projects) : [],
		removeProjects: rawPr?.removeProjects ? asStringArray(rawPr.removeProjects) : [],
		reviewers: rawPr?.reviewers ? asStringArray(rawPr.reviewers) : [],
		trimAutoReviewers: Boolean(rawPr?.trimAutoReviewers),
		copilotReview: parseCopilotEffort(rawPr?.copilotReview, DEFAULT_PR_CONFIG.copilotReview),
		issueStatus: {
			...(rawPr?.issueStatus?.inProgress ? { inProgress: rawPr.issueStatus.inProgress } : {}),
			...(rawPr?.issueStatus?.inReview ? { inReview: rawPr.issueStatus.inReview } : {}),
			...(rawPr?.issueStatus?.done ? { done: rawPr.issueStatus.done } : {}),
		},
	};

	const models: FlowModelsConfig = {
		implement: flow?.models?.implement?.trim() || DEFAULT_MODELS.implement,
		simplify: flow?.models?.simplify?.trim() || DEFAULT_MODELS.simplify,
		review: flow?.models?.review?.trim() || DEFAULT_MODELS.review,
		describe: flow?.models?.describe?.trim() || DEFAULT_MODELS.describe,
		fix: flow?.models?.fix?.trim() || DEFAULT_MODELS.fix,
		triage: flow?.models?.triage?.trim() || DEFAULT_MODELS.triage,
		ciTriage:
			flow?.models?.ciTriage !== undefined ? flow.models.ciTriage.trim() : DEFAULT_MODELS.ciTriage,
	};

	const ignoreChecks = Array.isArray(flow?.ignoreChecks)
		? flow.ignoreChecks
		: Array.isArray(shepherd?.ignoreChecks)
			? shepherd.ignoreChecks
			: [];

	const hooks: FlowHooksConfig = {
		...(flow?.hooks?.afterOpenDraft ? { afterOpenDraft: flow.hooks.afterOpenDraft } : {}),
		...(flow?.hooks?.beforeReady ? { beforeReady: flow.hooks.beforeReady } : {}),
	};

	const env: Record<string, string> = {};
	if (flow?.env && typeof flow.env === "object" && !Array.isArray(flow.env)) {
		for (const [k, v] of Object.entries(flow.env)) {
			if (typeof v === "string" && k.trim()) env[k.trim()] = v;
		}
	}

	return {
		repo: flow?.repo?.trim() || shepherd?.repo?.trim() || "",
		defaultBranch: flow?.defaultBranch?.trim() || DEFAULT_CONFIG.defaultBranch,
		maxReviewRounds: positiveInt(flow?.maxReviewRounds, DEFAULT_CONFIG.maxReviewRounds),
		maxBotFixRounds: positiveInt(flow?.maxBotFixRounds, DEFAULT_CONFIG.maxBotFixRounds),
		maxTurnsPerStep: positiveInt(flow?.maxTurnsPerStep, DEFAULT_CONFIG.maxTurnsPerStep),
		maxConcurrentLocalSteps: nonNegativeInt(
			flow?.maxConcurrentLocalSteps,
			DEFAULT_CONFIG.maxConcurrentLocalSteps,
		),
		defaultBashTimeoutSec: nonNegativeInt(
			flow?.defaultBashTimeoutSec,
			DEFAULT_CONFIG.defaultBashTimeoutSec,
		),
		pollActiveMs: positiveInt(flow?.pollActiveMs, DEFAULT_CONFIG.pollActiveMs),
		pollQuietMs: positiveInt(flow?.pollQuietMs, DEFAULT_CONFIG.pollQuietMs),
		models,
		pr,
		ignoreChecks,
		hooks,
		env,
	};
}

function positiveInt(value: unknown, fallback: number): number {
	return typeof value === "number" && Number.isInteger(value) && value >= 1 ? value : fallback;
}

function nonNegativeInt(value: unknown, fallback: number): number {
	return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : fallback;
}

/** Merge per-flow overrides from `pr_flow({ action: "start", ... })` onto project defaults. */
export function applyFlowOverrides(
	base: ProjectFlowConfig,
	overrides?: FlowStartOverrides,
): {
	models: FlowModelsConfig;
	pr: PrMetadataConfig;
	maxReviewRounds: number;
	simplify: boolean;
} {
	const models: FlowModelsConfig = {
		implement: overrides?.models?.implement?.trim() || base.models.implement,
		simplify: overrides?.models?.simplify?.trim() || base.models.simplify,
		review: overrides?.models?.review?.trim() || base.models.review,
		describe: overrides?.models?.describe?.trim() || base.models.describe,
		fix: overrides?.models?.fix?.trim() || base.models.fix,
		triage: overrides?.models?.triage?.trim() || base.models.triage,
		ciTriage:
			overrides?.models?.ciTriage !== undefined ? overrides.models.ciTriage.trim() : base.models.ciTriage,
	};

	const pr: PrMetadataConfig = {
		...base.pr,
		labels: overrides?.labels ? [...overrides.labels] : [...base.pr.labels],
		reviewers: overrides?.reviewers ? [...overrides.reviewers] : [...base.pr.reviewers],
		copilotReview:
			overrides?.copilotReview !== undefined ? overrides.copilotReview : base.pr.copilotReview,
		issueStatus: { ...base.pr.issueStatus },
	};

	return {
		models,
		pr,
		maxReviewRounds: positiveInt(overrides?.maxReviewRounds, base.maxReviewRounds),
		simplify: overrides?.simplify !== false,
	};
}

export function getPrFlowStateDir(): string {
	return path.join(os.homedir(), ".pi", "agent", "pr-flow");
}

export function resolveStoragePaths(projectRoot: string): {
	dir: string;
	dbPath: string;
	lockPath: string;
	slug: string;
} {
	const canonical = path.resolve(projectRoot);
	const baseName = path.basename(canonical).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "project";
	const hash = crypto.createHash("sha256").update(canonical).digest("hex").slice(0, 12);
	const slug = `${baseName}-${hash}`;
	const dir = getPrFlowStateDir();
	return {
		dir,
		slug,
		dbPath: path.join(dir, `${slug}.sqlite`),
		lockPath: path.join(dir, `${slug}.lock`),
	};
}
