import crypto from "node:crypto";
import { getStoreDir, loadMergedShepherdConfig, parseIgnoreCheckRules } from "../store.ts";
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
	maxBotReviewRounds: 2,
	maxTurnsPerStep: 160,
	maxConcurrentLocalSteps: 0,
	defaultBashTimeoutSec: 900,
	pollActiveMs: 45_000,
	pollQuietMs: 90_000,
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
	maxBotReviewRounds?: number;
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
 * Walk upward from `cwd` (stopping before $HOME) to locate the nearest directory
 * containing `.shepherd.json` (or legacy `.pr-flow.json` / `.pr-watch.json` / `.epic-queue.json`).
 */
export function resolveProjectRoot(cwd: string): string {
	return loadMergedShepherdConfig(cwd).nearestDir ?? path.resolve(cwd);
}

interface RawHostConfigFile {
	maxConcurrentLocalSteps?: unknown;
	defaultBashTimeoutSec?: unknown;
	pollActiveMs?: unknown;
	pollQuietMs?: unknown;
	env?: Record<string, unknown>;
}

export function getHostFlowConfigPath(): string {
	return path.join(getStoreDir(), "host.json");
}

function getLegacyPrFlowStateDir(): string {
	return path.join(os.homedir(), ".pi", "agent", "pr-flow");
}

/**
 * Load declarative flow config from layered `.shepherd.json` files (outermost → innermost,
 * stopping before $HOME, with legacy `.pr-flow.json` fallback) layered over per-machine
 * defaults from `~/.pi/agent/shepherd/host.json` (`maxConcurrentLocalSteps`, `env`, etc.).
 */
export function loadProjectFlowConfig(
	projectRoot: string,
	options?: { hostConfigPath?: string },
): ProjectFlowConfig {
	const hostCfg = readJsonFile<RawHostConfigFile>(options?.hostConfigPath ?? getHostFlowConfigPath());
	const shepherd = loadMergedShepherdConfig(projectRoot).raw as RawShepherdFile;
	const flow: RawPrFlowFile | undefined = shepherd?.flow;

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
		? parseIgnoreCheckRules(flow.ignoreChecks)
		: Array.isArray(shepherd?.ignoreChecks)
			? parseIgnoreCheckRules(shepherd.ignoreChecks)
			: [];

	const hooks: FlowHooksConfig = {
		...(flow?.hooks?.afterOpenDraft ? { afterOpenDraft: flow.hooks.afterOpenDraft } : {}),
		...(flow?.hooks?.beforeReady ? { beforeReady: flow.hooks.beforeReady } : {}),
	};

	const env: Record<string, string> = {};
	for (const rawEnv of [hostCfg?.env, flow?.env]) {
		if (rawEnv && typeof rawEnv === "object" && !Array.isArray(rawEnv)) {
			for (const [k, v] of Object.entries(rawEnv)) {
				if (typeof v === "string" && k.trim()) env[k.trim()] = v;
			}
		}
	}

	const hostConcurrent = nonNegativeInt(hostCfg?.maxConcurrentLocalSteps, DEFAULT_CONFIG.maxConcurrentLocalSteps);
	const hostBashTimeout = nonNegativeInt(hostCfg?.defaultBashTimeoutSec, DEFAULT_CONFIG.defaultBashTimeoutSec);
	const hostPollActive = positiveInt(hostCfg?.pollActiveMs, DEFAULT_CONFIG.pollActiveMs);
	const hostPollQuiet = positiveInt(hostCfg?.pollQuietMs, DEFAULT_CONFIG.pollQuietMs);

	return {
		repo: flow?.repo?.trim() || shepherd?.repo?.trim() || "",
		defaultBranch: flow?.defaultBranch?.trim() || DEFAULT_CONFIG.defaultBranch,
		maxReviewRounds: positiveInt(flow?.maxReviewRounds, DEFAULT_CONFIG.maxReviewRounds),
		maxBotFixRounds: positiveInt(flow?.maxBotFixRounds, DEFAULT_CONFIG.maxBotFixRounds),
		maxBotReviewRounds: nonNegativeInt(flow?.maxBotReviewRounds, DEFAULT_CONFIG.maxBotReviewRounds),
		maxTurnsPerStep: positiveInt(flow?.maxTurnsPerStep, DEFAULT_CONFIG.maxTurnsPerStep),
		maxConcurrentLocalSteps: nonNegativeInt(flow?.maxConcurrentLocalSteps, hostConcurrent),
		defaultBashTimeoutSec: nonNegativeInt(flow?.defaultBashTimeoutSec, hostBashTimeout),
		pollActiveMs: positiveInt(flow?.pollActiveMs, hostPollActive),
		pollQuietMs: positiveInt(flow?.pollQuietMs, hostPollQuiet),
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

/** Merge per-flow overrides from `shepherd({ action: "start", ... })` onto project defaults. */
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

export function resolveStoragePaths(
	projectRoot: string,
	options?: { stateDir?: string; legacyDir?: string },
): {
	dir: string;
	dbPath: string;
	lockPath: string;
	slug: string;
	legacyDbPath: string;
	legacyLockPath: string;
} {
	const canonical = path.resolve(projectRoot);
	const baseName = path.basename(canonical).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "project";
	const hash = crypto.createHash("sha256").update(canonical).digest("hex").slice(0, 12);
	const slug = `${baseName}-${hash}`;
	const dir = options?.stateDir ?? getStoreDir();
	const legacyDir = options?.legacyDir ?? getLegacyPrFlowStateDir();
	return {
		dir,
		slug,
		dbPath: path.join(dir, `${slug}.flows.sqlite`),
		lockPath: path.join(dir, `${slug}.flows.lock`),
		legacyDbPath: path.join(legacyDir, `${slug}.sqlite`),
		legacyLockPath: path.join(legacyDir, `${slug}.lock`),
	};
}

/**
 * Migrate a legacy `~/.pi/agent/pr-flow/<slug>.sqlite` store into `~/.pi/agent/shepherd/<slug>.flows.sqlite`
 * when the unified path does not exist yet and no process holds the legacy lock.
 */
export function migrateLegacyFlowStoreIfNeeded(
	projectRoot: string,
	options?: { stateDir?: string; legacyDir?: string },
): boolean {
	const paths = resolveStoragePaths(projectRoot, options);
	if (fs.existsSync(paths.dbPath) || !fs.existsSync(paths.legacyDbPath)) {
		return false;
	}
	acquirePidLock(paths.lockPath);
	try {
		if (fs.existsSync(paths.dbPath)) return false;
		acquirePidLock(paths.legacyLockPath);
		try {
			// Publish the DB last. Until then the legacy DB and WAL remain intact for retry.
			// SQLite regenerates the shared-memory index from the WAL.
			const wal = `${paths.legacyDbPath}-wal`;
			fs.rmSync(`${paths.dbPath}-shm`, { force: true });
			if (fs.existsSync(wal)) fs.copyFileSync(wal, `${paths.dbPath}-wal`);
			else fs.rmSync(`${paths.dbPath}-wal`, { force: true });
			fs.renameSync(paths.legacyDbPath, paths.dbPath);
			fs.rmSync(wal, { force: true });
			fs.rmSync(`${paths.legacyDbPath}-shm`, { force: true });
		} finally {
			releasePidLock(paths.legacyLockPath);
		}
	} catch (err) {
		throw new Error(`Cannot migrate legacy flow store ${paths.legacyDbPath}: ${err}`, { cause: err });
	} finally {
		releasePidLock(paths.lockPath);
	}
	try { fs.rmdirSync(path.dirname(paths.legacyDbPath)); } catch { /* other projects remain */ }
	return true;
}

function liveLockPid(lockPath: string): number | null {
	const { pid } = JSON.parse(fs.readFileSync(lockPath, "utf8"));
	if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error(`Invalid flow lock ${lockPath}`);
	try {
		process.kill(pid, 0);
		return pid;
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		// ESRCH = dead PID; EPERM = PID reused by another user (e.g. root after reboot), never our Pi session
		if (code !== "ESRCH" && code !== "EPERM") throw err;
		return null;
	}
}

export function hasExistingFlowStore(projectRoot: string): boolean {
	const { dbPath, legacyDbPath } = resolveStoragePaths(projectRoot);
	return fs.existsSync(dbPath) || fs.existsSync(legacyDbPath);
}

export function hasLiveRunner(projectRoot: string, includeLegacy = false): boolean {
	const { lockPath, dbPath, legacyDbPath, legacyLockPath } = resolveStoragePaths(projectRoot);
	if (fs.existsSync(lockPath) && liveLockPid(lockPath) !== null) return true;
	return includeLegacy && !fs.existsSync(dbPath) && fs.existsSync(legacyDbPath) &&
		fs.existsSync(legacyLockPath) && liveLockPid(legacyLockPath) !== null;
}

/** Power is host-wide even though the runner locks are per project. */
export function isSoleFlowRunner(projectRoot: string): boolean {
	const { dir, lockPath } = resolveStoragePaths(projectRoot);
	return liveLockPid(lockPath) === process.pid && !fs.readdirSync(dir).some(name =>
		name.endsWith(".flows.lock") && name !== path.basename(lockPath) && liveLockPid(path.join(dir, name)) !== null
	);
}

export function acquirePidLock(lockPath: string): void {
	fs.mkdirSync(path.dirname(lockPath), { recursive: true });
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, startedAt: Date.now() }), { flag: "wx" });
			return;
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
		}
		const pid = liveLockPid(lockPath);
		if (pid !== null) {
			throw new Error(`shepherd flow runner is already active in another Pi session (PID ${pid}). Run /shepherd off there first.`);
		}
		fs.unlinkSync(lockPath);
	}
	throw new Error(`Could not acquire shepherd flow lock at ${lockPath}`);
}

export function releasePidLock(lockPath: string): void {
	const { pid } = JSON.parse(fs.readFileSync(lockPath, "utf8"));
	if (pid === process.pid) fs.unlinkSync(lockPath);
}
