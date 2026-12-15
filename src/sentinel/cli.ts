#!/usr/bin/env node
/**
 * Entry point for the `shepherd-sentinel` systemd service on the always-on e2-micro sentinel VM.
 *
 * Environment variables:
 *   SENTINEL_GCP_PROJECT   (default: zeebe-io)
 *   SENTINEL_GCP_ZONE      (default: europe-west4-a)
 *   SENTINEL_GCP_INSTANCE  (default: lena-pi-build-1)
 *   SENTINEL_BIND          (default: Tailscale IPv4 from `tailscale ip -4`, fallback 127.0.0.1)
 *   SENTINEL_PORT          (default: 8090)
 *   SENTINEL_POLL_MS       (default: 180000)
 *   SENTINEL_STATE_PATH    (default: ~/.pi/agent/shepherd/sentinel-state.json)
 *   SENTINEL_TOKEN         (optional bearer token)
 */

import { execFile, execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import type { ExecFn } from "../github.ts";
import { MetadataGcpClient } from "./gcp.ts";
import { SentinelDaemon } from "./server.ts";

const exec: ExecFn = (command, args, options) =>
	new Promise((resolve) => {
		execFile(
			command,
			args,
			{
				cwd: options?.cwd,
				timeout: options?.timeout ?? 30_000,
				maxBuffer: 16 * 1024 * 1024,
				signal: options?.signal,
			},
			(err, stdout, stderr) => {
				if (!err) {
					resolve({ stdout: String(stdout), stderr: String(stderr), code: 0 });
					return;
				}
				const e = err as NodeJS.ErrnoException & { code?: number | string; killed?: boolean };
				resolve({
					stdout: String(stdout ?? ""),
					stderr: String(stderr ?? e.message ?? ""),
					code: typeof e.code === "number" ? e.code : 1,
					killed: Boolean(e.killed),
				});
			}
		);
	});

function detectBindAddress(): string {
	const explicit = process.env.SENTINEL_BIND?.trim();
	if (explicit) return explicit;
	try {
		const tsIp = execFileSync("tailscale", ["ip", "-4"], { encoding: "utf8", timeout: 3_000 })
			.trim()
			.split(/\s+/)[0];
		if (tsIp && /^100\./.test(tsIp)) return tsIp;
	} catch {
		// fall back to loopback
	}
	return "127.0.0.1";
}

function requireEnv(name: string): string {
	const value = process.env[name]?.trim();
	if (!value) {
		console.error(`[sentinel] missing required environment variable: ${name}`);
		process.exit(1);
	}
	return value;
}

const project = requireEnv("SENTINEL_GCP_PROJECT");
const zone = requireEnv("SENTINEL_GCP_ZONE");
const instance = requireEnv("SENTINEL_GCP_INSTANCE");
const bind = detectBindAddress();
const port = Number(process.env.SENTINEL_PORT ?? 8090);
const pollIntervalMs = Number(process.env.SENTINEL_POLL_MS ?? 180_000);
const statePath =
	process.env.SENTINEL_STATE_PATH?.trim() ||
	path.join(os.homedir(), ".pi", "agent", "shepherd", "sentinel-state.json");
const token = process.env.SENTINEL_TOKEN?.trim() || undefined;

const gcp = new MetadataGcpClient({ project, zone, instance });
const daemon = new SentinelDaemon({
	gcp,
	exec,
	statePath,
	pollIntervalMs: Number.isFinite(pollIntervalMs) && pollIntervalMs >= 15_000 ? pollIntervalMs : 180_000,
	token,
});

await daemon.start();
const server = daemon.createHttpServer();

server.listen(port, bind, () => {
	console.log(
		`[sentinel] listening on http://${bind}:${port} watching ${project}/${zone}/${instance} (poll=${Math.round(pollIntervalMs / 1000)}s)`
	);
});

const shutdown = () => {
	daemon.dispose();
	server.close(() => process.exit(0));
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
