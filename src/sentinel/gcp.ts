/**
 * Zero-dependency GCP Compute Engine REST client using the VM's metadata server token.
 * Scoped to a single target instance (`project`, `zone`, `instance`).
 */

import type { GcpVmStatus, SleepMode } from "./types.ts";

export interface GcpTargetConfig {
	project: string;
	zone: string;
	instance: string;
}

export interface GcpClient {
	getStatus(): Promise<GcpVmStatus>;
	sleep(preferredMode: SleepMode): Promise<{ usedMode: SleepMode; alreadyAsleep: boolean }>;
	wake(options?: { waitUntilRunning?: boolean; timeoutMs?: number }): Promise<{
		action: "resumed" | "started" | "already_running";
		status: GcpVmStatus;
	}>;
}

const METADATA_TOKEN_URL =
	"http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token";

interface CachedToken {
	accessToken: string;
	expiresAtMs: number;
}

export class MetadataGcpClient implements GcpClient {
	readonly #cfg: GcpTargetConfig;
	#cachedToken: CachedToken | null = null;

	constructor(cfg: GcpTargetConfig) {
		this.#cfg = cfg;
	}

	get #instanceUrl(): string {
		const { project, zone, instance } = this.#cfg;
		return `https://compute.googleapis.com/compute/v1/projects/${encodeURIComponent(project)}/zones/${encodeURIComponent(zone)}/instances/${encodeURIComponent(instance)}`;
	}

	async #getAccessToken(): Promise<string> {
		const now = Date.now();
		if (this.#cachedToken && this.#cachedToken.expiresAtMs - 60_000 > now) {
			return this.#cachedToken.accessToken;
		}
		const res = await fetch(METADATA_TOKEN_URL, {
			headers: { "Metadata-Flavor": "Google" },
			signal: AbortSignal.timeout(8_000),
		});
		if (!res.ok) {
			throw new Error(`GCP metadata token fetch failed (${res.status}): ${await res.text()}`);
		}
		const body = (await res.json()) as { access_token?: string; expires_in?: number };
		if (!body.access_token) {
			throw new Error("GCP metadata server returned no access_token");
		}
		this.#cachedToken = {
			accessToken: body.access_token,
			expiresAtMs: now + (body.expires_in ?? 300) * 1000,
		};
		return body.access_token;
	}

	async #request(
		method: "GET" | "POST",
		suffix = ""
	): Promise<{ ok: boolean; status: number; body: Record<string, unknown>; rawText: string }> {
		const token = await this.#getAccessToken();
		const res = await fetch(`${this.#instanceUrl}${suffix}`, {
			method,
			headers: {
				Authorization: `Bearer ${token}`,
				"Content-Type": "application/json",
			},
			signal: AbortSignal.timeout(20_000),
		});
		const rawText = await res.text();
		let body: Record<string, unknown> = {};
		try {
			body = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : {};
		} catch {
			// leave empty object
		}
		return { ok: res.ok, status: res.status, body, rawText };
	}

	async getStatus(): Promise<GcpVmStatus> {
		const res = await this.#request("GET");
		if (!res.ok) {
			throw new Error(`GCP get instance failed (${res.status}): ${res.rawText.slice(0, 300)}`);
		}
		const s = String(res.body.status ?? "UNKNOWN").toUpperCase();
		const known: ReadonlySet<string> = new Set([
			"RUNNING",
			"SUSPENDING",
			"SUSPENDED",
			"STOPPING",
			"TERMINATED",
			"STAGING",
			"PROVISIONING",
		]);
		return (known.has(s) ? s : "UNKNOWN") as GcpVmStatus;
	}

	async sleep(preferredMode: SleepMode): Promise<{ usedMode: SleepMode; alreadyAsleep: boolean }> {
		const cur = await this.getStatus();
		if (cur === "SUSPENDED" || cur === "SUSPENDING") {
			return { usedMode: "suspend", alreadyAsleep: true };
		}
		if (cur === "TERMINATED" || cur === "STOPPING") {
			return { usedMode: "stop", alreadyAsleep: true };
		}

		if (cur !== "RUNNING") throw new Error(`Cannot sleep VM in state ${cur}`);
		if (preferredMode !== "stop" && preferredMode !== "suspend") throw new Error("Invalid sleep mode");
		const res = await this.#request("POST", `/${preferredMode}`);
		if (!res.ok) throw new Error(`GCP ${preferredMode} failed (${res.status}): ${res.rawText.slice(0, 300)}`);
		// A successful POST only queues the operation. Don't let a concurrent wake see stale RUNNING.
		const deadline = Date.now() + 90_000;
		let status = await this.getStatus();
		while (status === "RUNNING") {
			if (Date.now() >= deadline) throw new Error(`GCP ${preferredMode} did not begin`);
			await new Promise((resolve) => setTimeout(resolve, 2_000));
			status = await this.getStatus();
		}
		const expected = preferredMode === "stop" ? ["STOPPING", "TERMINATED"] : ["SUSPENDING", "SUSPENDED"];
		if (!expected.includes(status)) throw new Error(`Unexpected GCP status after ${preferredMode}: ${status}`);
		return { usedMode: preferredMode, alreadyAsleep: false };
	}

	async wake(options?: { waitUntilRunning?: boolean; timeoutMs?: number }): Promise<{
		action: "resumed" | "started" | "already_running";
		status: GcpVmStatus;
	}> {
		const deadline = Date.now() + (options?.timeoutMs ?? 90_000);
		let status = await this.getStatus();

		let action: "resumed" | "started" | "already_running" = "already_running";
		while (status !== "RUNNING") {
			if (status === "UNKNOWN") throw new Error(`Unexpected GCP VM status: ${status}`);
			if (action === "already_running" && (status === "SUSPENDED" || status === "TERMINATED")) {
				const operation = status === "SUSPENDED" ? "resume" : "start";
				const res = await this.#request("POST", `/${operation}`);
				if (!res.ok) throw new Error(`GCP ${operation} failed (${res.status}): ${res.rawText.slice(0, 300)}`);
				action = operation === "resume" ? "resumed" : "started";
			}
			const remaining = deadline - Date.now();
			if (remaining <= 0) throw new Error(`Timed out waiting for RUNNING (status=${status})`);
			await new Promise((r) => setTimeout(r, Math.min(2_000, remaining)));
			status = await this.getStatus();
		}

		return { action, status };
	}
}
