/**
 * Process identity verification immune to PID reuse across crashes and reboots,
 * without relying on wall-clock heartbeats that would falsely expire suspended VMs.
 *
 * On Linux, combines `/proc/sys/kernel/random/boot_id` with field 22 (`starttime`
 * ticks) from `/proc/<pid>/stat`. Falls back gracefully to `process.kill(pid, 0)`
 * on non-Linux hosts or when `/proc` is unavailable.
 */

import fs from "node:fs";

export interface ProcessIdentity {
	pid: number;
	bootId?: string;
	startTicks?: string;
}

let cachedBootId: string | null | undefined;

export function getBootId(): string | undefined {
	if (cachedBootId !== undefined) return cachedBootId ?? undefined;
	try {
		const raw = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
		cachedBootId = raw || null;
	} catch {
		cachedBootId = null;
	}
	return cachedBootId ?? undefined;
}

export function getProcessStartTicks(pid: number): string | undefined {
	if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
	try {
		const raw = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
		// comm is wrapped in (...) and may contain spaces or parentheses — always anchor on last ") "
		const endComm = raw.lastIndexOf(") ");
		if (endComm === -1) return undefined;
		const fields = raw.slice(endComm + 2).trim().split(/\s+/);
		// fields[0] is field 3 (state); field 22 (starttime) is index 19
		const ticks = fields[19];
		return ticks && /^\d+$/.test(ticks) ? ticks : undefined;
	} catch {
		return undefined;
	}
}

export function captureProcessIdentity(pid = process.pid): ProcessIdentity {
	const bootId = getBootId();
	const startTicks = getProcessStartTicks(pid);
	return {
		pid,
		...(bootId ? { bootId } : {}),
		...(startTicks ? { startTicks } : {}),
	};
}

export function isPidAliveRaw(pid: number): boolean {
	if (!Number.isSafeInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		// ESRCH = dead; EPERM = PID reused by another user (never our Pi session)
		return code !== "ESRCH" && code !== "EPERM";
	}
}

/**
 * Verify that `id` still refers to the SAME live process (not a recycled PID after
 * crash or VM reboot). Never expires healthy processes suspended across ACPI S3 sleep.
 */
export function isProcessIdentityAlive(id: ProcessIdentity): boolean {
	if (!isPidAliveRaw(id.pid)) return false;
	const currentBoot = getBootId();
	if (id.bootId && currentBoot && id.bootId !== currentBoot) return false;
	if (id.startTicks) {
		const currentTicks = getProcessStartTicks(id.pid);
		if (currentTicks && currentTicks !== id.startTicks) return false;
	}
	return true;
}
