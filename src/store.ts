/**
 * Single durable per-project store (`~/.pi/agent/shepherd/<slug>-<hash>.json`)
 * and project config discovery (`.shepherd.json`, with `.pr-watch.json` / `.epic-queue.json` fallback).
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadHostDreamCommand, parseDreamConfig, type DreamConfig } from "./dream.ts";
import type { CheckState, EpicConfig, IgnoreCheckRule, WatchedPr, WatchStore } from "./types.ts";

const SHEPHERD_CONFIG_FILE = ".shepherd.json";
const LEGACY_WATCH_CONFIG_FILE = ".pr-watch.json";
const LEGACY_EPIC_CONFIG_FILE = ".epic-queue.json";
const LEGACY_FLOW_CONFIG_FILE = ".pr-flow.json";
const DIR_CONFIG_PRIORITY = [LEGACY_EPIC_CONFIG_FILE, LEGACY_WATCH_CONFIG_FILE, SHEPHERD_CONFIG_FILE] as const;

export interface MergedShepherdConfig {
	/** Nearest directory at or above `cwd` (before $HOME) containing a shepherd config file, if any. */
	nearestDir: string | null;
	/** Merged raw JSON object across ancestor config directories (outermost → innermost). */
	raw: Record<string, unknown>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function readJsonObject(filePath: string): Record<string, unknown> | null {
	if (!fs.existsSync(filePath)) return null;
	try {
		const parsed: unknown = JSON.parse(fs.readFileSync(filePath, "utf8"));
		return isPlainObject(parsed) ? parsed : null;
	} catch {
		return null;
	}
}

function deepMergeConfig(
	target: Record<string, unknown>,
	patch: Record<string, unknown>,
	options?: { preserveNulls?: boolean },
): Record<string, unknown> {
	const out: Record<string, unknown> = { ...target };
	for (const [key, value] of Object.entries(patch)) {
		if (value === undefined) continue;
		if (value === null) {
			if (options?.preserveNulls) {
				out[key] = null;
			} else {
				delete out[key];
			}
			continue;
		}
		if (isPlainObject(value) && isPlainObject(out[key])) {
			out[key] = deepMergeConfig(out[key], value, options);
		} else if (isPlainObject(value)) {
			out[key] = deepMergeConfig({}, value, options);
		} else if (Array.isArray(value)) {
			out[key] = [...value];
		} else {
			out[key] = value;
		}
	}
	return out;
}

function extractRawRepo(raw: Record<string, unknown>): string {
	const flowRepo = isPlainObject(raw.flow) && typeof raw.flow.repo === "string" ? raw.flow.repo.trim() : "";
	if (flowRepo) return flowRepo;
	return typeof raw.repo === "string" ? raw.repo.trim() : "";
}

function readDirConfigLayer(dir: string): Record<string, unknown> | null {
	let merged: Record<string, unknown> | null = null;

	// Legacy standalone `.pr-flow.json` acts as a `flow` fallback beneath `.shepherd.json` in the same dir.
	const legacyFlow = readJsonObject(path.join(dir, LEGACY_FLOW_CONFIG_FILE));
	if (legacyFlow) {
		merged = { flow: deepMergeConfig({}, legacyFlow, { preserveNulls: true }) };
	}

	for (const fileName of DIR_CONFIG_PRIORITY) {
		const obj = readJsonObject(path.join(dir, fileName));
		if (!obj) continue;
		merged = merged
			? mergeShepherdLayer(merged, obj, { preserveNulls: true })
			: deepMergeConfig({}, obj, { preserveNulls: true });
	}

	return merged;
}

function mergeShepherdLayer(
	base: Record<string, unknown>,
	layer: Record<string, unknown>,
	options?: { preserveNulls?: boolean },
): Record<string, unknown> {
	const nextBase: Record<string, unknown> = { ...base };
	if (isPlainObject(nextBase.flow)) {
		nextBase.flow = { ...nextBase.flow };
	}

	// If a nested config switches to a different repository, clear parent repo-scoped fields
	// so epics, PR labels/projects, and check-ignore rules do not leak across repositories.
	const prevRepo = extractRawRepo(nextBase);
	const nextRepo = extractRawRepo(layer);
	if (prevRepo && nextRepo && prevRepo.toLowerCase() !== nextRepo.toLowerCase()) {
		delete nextBase.epic;
		delete nextBase.trackedPrs;
		delete nextBase.ignoreChecks;
		delete nextBase.botLogins;
		if (isPlainObject(nextBase.flow)) {
			delete nextBase.flow.ignoreChecks;
			delete nextBase.flow.pr;
			delete nextBase.flow.repo;
		}
	}

	const layerFlow = isPlainObject(layer.flow) ? layer.flow : undefined;
	// A nested top-level `ignoreChecks` (even `[]` or `null`) overwrites an inherited `flow.ignoreChecks`.
	if (
		"ignoreChecks" in layer &&
		layer.ignoreChecks !== undefined &&
		!(layerFlow && "ignoreChecks" in layerFlow && layerFlow.ignoreChecks !== undefined) &&
		isPlainObject(nextBase.flow)
	) {
		delete nextBase.flow.ignoreChecks;
	}
	// Likewise, a nested top-level `repo` overwrites an inherited `flow.repo`.
	if (
		"repo" in layer &&
		layer.repo !== undefined &&
		!(layerFlow && "repo" in layerFlow && layerFlow.repo !== undefined) &&
		isPlainObject(nextBase.flow)
	) {
		delete nextBase.flow.repo;
	}

	return deepMergeConfig(nextBase, layer, options);
}

/**
 * Walk upward from `cwd` (stopping before $HOME) and layer all `.shepherd.json`
 * (and legacy) configs outermost → innermost so nested configs inherit shared
 * defaults and can overwrite or clear (`null` / `[]`) any field.
 */
export function loadMergedShepherdConfig(cwd: string): MergedShepherdConfig {
	const home = path.resolve(os.homedir());
	const layers: Array<{ dir: string; data: Record<string, unknown> }> = [];
	let cur = path.resolve(cwd);

	while (true) {
		if (cur === home) break;
		const layer = readDirConfigLayer(cur);
		if (layer) {
			layers.push({ dir: cur, data: layer });
		}
		const parent = path.dirname(cur);
		if (parent === cur) break;
		cur = parent;
	}

	if (layers.length === 0) {
		return { nearestDir: null, raw: {} };
	}

	const nearestDir = layers[0]!.dir;
	let merged: Record<string, unknown> = {};
	for (let i = layers.length - 1; i >= 0; i--) {
		merged = mergeShepherdLayer(merged, layers[i]!.data);
	}
	return { nearestDir, raw: merged };
}

export function loadBotLogins(projectRoot: string): string[] {
	const { botLogins } = loadMergedShepherdConfig(projectRoot).raw;
	return Array.isArray(botLogins) ? botLogins.filter((login): login is string => typeof login === "string" && !!login.trim()).map(login => login.trim()) : [];
}

/**
 * Load effective optional `dream` configuration from layered `.shepherd.json` configs
 * at or above `projectRoot` (stopping before $HOME). Custom harvester commands are loaded
 * strictly from host-local `~/.pi/agent/shepherd/host.json`, never from repo `.shepherd.json`.
 */
export function loadProjectDreamConfig(
	projectRoot: string,
	hostConfigPath = path.join(getStoreDir(), "host.json"),
): DreamConfig | null {
	const { raw } = loadMergedShepherdConfig(projectRoot);
	const hostCommand = loadHostDreamCommand(hostConfigPath);
	return parseDreamConfig(raw.dream, hostCommand);
}

export function hasShepherdConfig(cwd: string): boolean {
	return loadMergedShepherdConfig(cwd).nearestDir !== null;
}

export function parseIgnoreCheckRules(raw: unknown): IgnoreCheckRule[] {
	if (!Array.isArray(raw)) return [];
	const out: IgnoreCheckRule[] = [];
	for (const entry of raw) {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
		const r = entry as Record<string, unknown>;
		const workflow = typeof r.workflow === "string" && r.workflow.trim() ? r.workflow.trim() : undefined;
		const name = typeof r.name === "string" && r.name.trim() ? r.name.trim() : undefined;
		const namePrefix = typeof r.namePrefix === "string" && r.namePrefix.trim() ? r.namePrefix.trim() : undefined;
		if (!workflow && !name && !namePrefix) continue;
		out.push({
			...(workflow ? { workflow } : {}),
			...(name ? { name } : {}),
			...(namePrefix ? { namePrefix } : {}),
			...(r.whenStacked === true ? { whenStacked: true } : {}),
		});
	}
	return out;
}

/**
 * Load effective `ignoreChecks` rules from layered `.shepherd.json` (and legacy) configs
 * at or above `projectRoot` (stopping before $HOME).
 */
export function loadProjectIgnoreChecks(projectRoot: string): IgnoreCheckRule[] {
	const { raw } = loadMergedShepherdConfig(projectRoot);
	const flow = isPlainObject(raw.flow) ? raw.flow : undefined;
	if (flow && Array.isArray(flow.ignoreChecks)) {
		return parseIgnoreCheckRules(flow.ignoreChecks);
	}
	return parseIgnoreCheckRules(raw.ignoreChecks);
}

export function getStoreDir(): string {
	return path.join(os.homedir(), ".pi", "agent", "shepherd");
}

function getLegacyStoreDir(): string {
	return path.join(os.homedir(), ".pi", "agent", "pr-watch");
}

function buildEpicConfig(root: string, raw: Record<string, unknown>): EpicConfig | null {
	const repo = extractRawRepo(raw);
	const [owner, name] = repo.split("/");
	const epic = typeof raw.epic === "number" ? raw.epic : typeof raw.epic === "string" ? Number(raw.epic) : Number.NaN;
	if (!owner || !name || !Number.isInteger(epic) || epic <= 0) return null;

	const trackedPrs = Array.isArray(raw.trackedPrs)
		? raw.trackedPrs.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0)
		: [];
	const flow = isPlainObject(raw.flow) ? raw.flow : undefined;
	const ignoreChecks =
		flow && Array.isArray(flow.ignoreChecks)
			? parseIgnoreCheckRules(flow.ignoreChecks)
			: parseIgnoreCheckRules(raw.ignoreChecks);

	return {
		root,
		label: typeof raw.label === "string" && raw.label.trim() ? raw.label.trim() : path.basename(root),
		repo,
		owner,
		name,
		epic,
		trackedPrs,
		ignoreChecks,
	};
}

/**
 * Load the effective epic configuration for `cwd` across layered `.shepherd.json`
 * (and legacy) configs stopping before $HOME. A nested config can override any field
 * or set `"epic": null` to opt out of a parent epic.
 */
export function findEpicConfig(cwd: string): EpicConfig | null {
	const { nearestDir, raw } = loadMergedShepherdConfig(cwd);
	if (!nearestDir) return null;
	return buildEpicConfig(nearestDir, raw);
}

/**
 * Resolve the canonical project root so a project directory and its worktrees share
 * one durable watch store, while a nested `.shepherd.json` scopes its own store and
 * overrides parent config.
 */
export function resolveProjectRoot(cwd: string): {
	root: string;
	epicConfig: EpicConfig | null;
	defaultRepo: string | null;
} {
	const { nearestDir, raw } = loadMergedShepherdConfig(cwd);
	const root = nearestDir ?? path.resolve(cwd);
	const epicConfig = nearestDir ? buildEpicConfig(nearestDir, raw) : null;
	const repo = extractRawRepo(raw);
	return { root, epicConfig, defaultRepo: repo || null };
}

export function storePathForRoot(projectRoot: string, baseDir = getStoreDir()): string {
	const normalized = path.resolve(projectRoot);
	const hash = crypto.createHash("sha256").update(normalized).digest("hex").slice(0, 16);
	const slug = path
		.basename(normalized)
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-|-$/g, "")
		.slice(0, 28);
	const filename = slug ? `${slug}-${hash}.json` : `${hash}.json`;
	return path.join(baseDir, filename);
}

export function createEmptyStore(projectRoot: string, defaultRepo: string | null = null): WatchStore {
	return {
		version: 1,
		projectRoot: path.resolve(projectRoot),
		defaultRepo,
		viewerLogin: null,
		nextItemId: 1,
		watchedPrs: {},
		items: [],
		epic: null,
	};
}

function normalizeWatchedPrs(raw: Record<string, unknown>): Record<string, WatchedPr> {
	const out: Record<string, WatchedPr> = {};
	for (const [key, val] of Object.entries(raw)) {
		if (!val || typeof val !== "object") continue;
		const entry = val as WatchedPr & { lastCheckState?: CheckState };
		const checkState: CheckState = entry.checkState ?? entry.lastCheckState ?? "unknown";
		const { lastCheckState: _legacy, ...rest } = entry;
		out[key] = { ...rest, checkState };
	}
	return out;
}

export function loadStore(projectRoot: string, defaultRepo: string | null = null, baseDir = getStoreDir()): WatchStore {
	let target = storePathForRoot(projectRoot, baseDir);
	if (!fs.existsSync(target) && baseDir === getStoreDir()) {
		const legacy = storePathForRoot(projectRoot, getLegacyStoreDir());
		if (fs.existsSync(legacy)) target = legacy;
	}
	try {
		if (!fs.existsSync(target)) {
			return createEmptyStore(projectRoot, defaultRepo);
		}
		const raw = JSON.parse(fs.readFileSync(target, "utf8")) as Partial<WatchStore>;
		if (raw?.version !== 1 || typeof raw.watchedPrs !== "object" || !Array.isArray(raw.items)) {
			return createEmptyStore(projectRoot, defaultRepo);
		}
		return {
			version: 1,
			projectRoot: path.resolve(projectRoot),
			defaultRepo: typeof raw.defaultRepo === "string" ? raw.defaultRepo : defaultRepo,
			viewerLogin: typeof raw.viewerLogin === "string" ? raw.viewerLogin : null,
			nextItemId: typeof raw.nextItemId === "number" && raw.nextItemId >= 1 ? Math.floor(raw.nextItemId) : 1,
			watchedPrs: normalizeWatchedPrs(raw.watchedPrs as Record<string, unknown>),
			items: raw.items,
			lastSharedPollAt: typeof raw.lastSharedPollAt === "number" ? raw.lastSharedPollAt : undefined,
			epic: raw.epic && Array.isArray(raw.epic.tree) ? raw.epic : null,
			...(raw.ciStats && typeof raw.ciStats === "object" ? { ciStats: raw.ciStats } : {}),
		};
	} catch {
		return createEmptyStore(projectRoot, defaultRepo);
	}
}

export function saveStore(store: WatchStore, baseDir = getStoreDir()): void {
	const target = storePathForRoot(store.projectRoot, baseDir);
	const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
	try {
		fs.mkdirSync(path.dirname(target), { recursive: true });
		fs.writeFileSync(tmp, JSON.stringify(store, null, 2), "utf8");
		fs.renameSync(tmp, target);
	} catch {
		try {
			fs.unlinkSync(tmp);
		} catch {
			// ignore cleanup failure
		}
	}
}

/**
 * Re-read the latest on-disk store before mutating/saving so sibling Pi sessions
 * sharing the same project folder never clobber each other's writes.
 */
export function reloadStoreFromDisk(current: WatchStore, baseDir = getStoreDir()): WatchStore {
	const target = storePathForRoot(current.projectRoot, baseDir);
	if (!fs.existsSync(target)) return current;
	const fresh = loadStore(current.projectRoot, current.defaultRepo, baseDir);
	if (!fresh.defaultRepo && current.defaultRepo) fresh.defaultRepo = current.defaultRepo;
	if (!fresh.viewerLogin && current.viewerLogin) fresh.viewerLogin = current.viewerLogin;
	if (!fresh.epic && current.epic) fresh.epic = current.epic;
	if (!fresh.ciStats && current.ciStats) fresh.ciStats = current.ciStats;
	return fresh;
}
