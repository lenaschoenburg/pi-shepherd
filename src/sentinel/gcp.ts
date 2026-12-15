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

		if (preferredMode === "suspend") {
			const res = await this.#request("POST", "/suspend");
			if (res.ok) {
				return { usedMode: "suspend", alreadyAsleep: false };
			}
			// Automatic fallback to `stop` if machine series/OS rejects suspend (e.g. UNSUPPORTED_OPERATION)
			const msg = res.rawText;
			if (res.status === 400 || res.status === 501 || /UNSUPPORTED|not support|suspend/i.test(msg)) {
				const stopRes = await this.#request("POST", "/stop");
				if (!stopRes.ok) {
					throw new Error(
						`GCP suspend rejected (${res.status}) and fallback stop failed (${stopRes.status}): ${stopRes.rawText.slice(0, 300)}`
					);
				}
				return { usedMode: "stop", alreadyAsleep: false };
			}
			throw new Error(`GCP suspend failed (${res.status}): ${msg.slice(0, 300)}`);
		}

		const stopRes = await this.#request("POST", "/stop");
		if (!stopRes.ok) {
			throw new Error(`GCP stop failed (${stopRes.status}): ${stopRes.rawText.slice(0, 300)}`);
		}
		return { usedMode: "stop", alreadyAsleep: false };
	}

	async wake(options?: { waitUntilRunning?: boolean; timeoutMs?: number }): Promise<{
		action: "resumed" | "started" | "already_running";
		status: GcpVmStatus;
	}> {
		const deadline = Date.now() + (options?.timeoutMs ?? 90_000);
		let status = await this.getStatus();

		// Wait briefly if the VM is mid-transition into SUSPENDED or TERMINATED
		while ((status === "SUSPENDING" || status === "STOPPING") && Date.now() < deadline) {
			await new Promise((r) => setTimeout(r, 2_000));
			status = await this.getStatus();
		}

		let action: "resumed" | "started" | "already_running" = "already_running";
		if (status === "SUSPENDED") {
			const res = await this.#request("POST", "/resume");
			if (!res.ok) {
				throw new Error(`GCP resume failed (${res.status}): ${res.rawText.slice(0, 300)}`);
			}
			action = "resumed";
		} else if (status === "TERMINATED") {
			const res = await this.#request("POST", "/start");
			if (!res.ok) {
				throw new Error(`GCP start failed (${res.status}): ${res.rawText.slice(0, 300)}`);
			}
			action = "started";
		} else if (status === "RUNNING") {
			return { action: "already_running", status };
		}

		if (options?.waitUntilRunning) {
			while (Date.now() < deadline) {
				await new Promise((r) => setTimeout(r, 2_000));
				status = await this.getStatus();
				if (status === "RUNNING") break;
			}
		}

		return { action, status };
	}
}
