/**
 * Single durable per-project store (`~/.pi/agent/shepherd/<slug>-<hash>.json`)
 * and project config discovery (`.shepherd.json`, with `.pr-watch.json` / `.epic-queue.json` fallback).
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CheckState, EpicConfig, IgnoreCheckRule, WatchedPr, WatchStore } from "./types.ts";

const SHEPHERD_CONFIG_FILE = ".shepherd.json";
const LEGACY_WATCH_CONFIG_FILE = ".pr-watch.json";
const LEGACY_EPIC_CONFIG_FILE = ".epic-queue.json";
const CONFIG_FILES = [SHEPHERD_CONFIG_FILE, LEGACY_WATCH_CONFIG_FILE, LEGACY_EPIC_CONFIG_FILE] as const;

function parseIgnoreCheckRules(raw: unknown): IgnoreCheckRule[] {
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
			workflow,
			name,
			namePrefix,
			whenStacked: r.whenStacked === true ? true : undefined,
		});
	}
	return out;
}

/**
 * Load project-local `ignoreChecks` rules from `.pr-watch.json` and/or `.epic-queue.json`
 * at or above `projectRoot` (stopping before $HOME).
 */
export function loadProjectIgnoreChecks(projectRoot: string): IgnoreCheckRule[] {
	const home = path.resolve(os.homedir());
	const rules: IgnoreCheckRule[] = [];
	let cur = path.resolve(projectRoot);

	while (true) {
		if (cur === home) break;

		for (const fileName of CONFIG_FILES) {
			const cfgPath = path.join(cur, fileName);
			if (!fs.existsSync(cfgPath)) continue;
			try {
				const raw = JSON.parse(fs.readFileSync(cfgPath, "utf8")) as Record<string, unknown>;
				rules.push(...parseIgnoreCheckRules(raw.ignoreChecks));
			} catch {
				// ignore malformed config
			}
		}

		if (rules.length > 0) break;
		const parent = path.dirname(cur);
		if (parent === cur) break;
		cur = parent;
	}

	return rules;
}

export function getStoreDir(): string {
	return path.join(os.homedir(), ".pi", "agent", "shepherd");
}

function getLegacyStoreDir(): string {
	return path.join(os.homedir(), ".pi", "agent", "pr-watch");
}

/**
 * Walk upward from `cwd` (stopping before $HOME) looking for `.pr-watch.json`
 * (or legacy `.epic-queue.json`) containing an epic configuration (`repo` + `epic`).
 */
export function findEpicConfig(cwd: string): EpicConfig | null {
	const home = path.resolve(os.homedir());
	let cur = path.resolve(cwd);

	while (true) {
		if (cur === home) return null;
		for (const fileName of CONFIG_FILES) {
			const cfgPath = path.join(cur, fileName);
			if (!fs.existsSync(cfgPath)) continue;
			try {
				const raw = JSON.parse(fs.readFileSync(cfgPath, "utf8")) as Record<string, unknown>;
				const repo = typeof raw.repo === "string" ? raw.repo.trim() : "";
				const [owner, name] = repo.split("/");
				const epic = typeof raw.epic === "number" ? raw.epic : Number(raw.epic);
				if (!owner || !name || !Number.isInteger(epic) || epic <= 0) continue;

				const trackedPrs = Array.isArray(raw.trackedPrs)
					? raw.trackedPrs.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0)
					: [];

				return {
					root: cur,
					label: typeof raw.label === "string" && raw.label.trim() ? raw.label.trim() : path.basename(cur),
					repo,
					owner,
					name,
					epic,
					trackedPrs,
					ignoreChecks: parseIgnoreCheckRules(raw.ignoreChecks),
				};
			} catch {
				// ignore malformed config and try fallback
			}
		}
		const parent = path.dirname(cur);
		if (parent === cur) return null;
		cur = parent;
	}
}

/**
 * Resolve the canonical project root so the top-level epic directory and any worktrees
 * inside it share one durable watch store.
 */
export function resolveProjectRoot(cwd: string): { root: string; epicConfig: EpicConfig | null } {
	const epicConfig = findEpicConfig(cwd);
	if (epicConfig) {
		return { root: epicConfig.root, epicConfig };
	}
	return { root: path.resolve(cwd), epicConfig: null };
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
