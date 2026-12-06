import { execFile } from "node:child_process";
import os from "node:os";
import type { SystemLoadReading } from "../shared/system-load";

// How busy this computer is, for the renderer's cloud suggestions. Read on
// demand (the renderer polls at most every few seconds while a suggestion
// could show) and never logged or sent anywhere: the renderer turns it into
// coarse buckets before any telemetry.

type ExecFile = (file: string, args: readonly string[], options: { timeout: number }) => Promise<string>;

export interface SystemLoadDeps {
	platform: NodeJS.Platform;
	totalmem: () => number;
	freemem: () => number;
	exec: ExecFile;
	onBatteryPower: () => boolean | undefined;
	thermalState: () => string | undefined;
	now: () => number;
}

const EXEC_TIMEOUT_MS = 2_000;

/**
 * Memory used, in percent, the way Activity Monitor counts it: app memory
 * (anonymous pages less purgeable), wired and compressed. macOS keeps file
 * cache in "free" memory's place, so raw free memory reads as nearly full on
 * any Mac that has run for a while; this counts only what pressure is made of.
 */
export function macMemoryUsedPct(vmStat: string, totalBytes: number): number | undefined {
	const pageSize = Number(/page size of (\d+) bytes/.exec(vmStat)?.[1]);
	const pages = (label: string): number | undefined => {
		const match = new RegExp(`^${label}:\\s+(\\d+)\\.?$`, "m").exec(vmStat);
		return match ? Number(match[1]) : undefined;
	};
	const anonymous = pages("Anonymous pages");
	const purgeable = pages("Pages purgeable") ?? 0;
	const wired = pages("Pages wired down");
	const compressed = pages("Pages occupied by compressor") ?? 0;
	if (!Number.isFinite(pageSize) || pageSize <= 0 || anonymous === undefined || wired === undefined || totalBytes <= 0) return undefined;
	const used = (Math.max(0, anonymous - purgeable) + wired + compressed) * pageSize;
	return clampPct((used / totalBytes) * 100);
}

/** macOS kern.memorystatus_vm_pressure_level: 1 normal, 2 warn, 4 critical. */
export function macPressureLevel(raw: string): SystemLoadReading["memory"]["pressure"] {
	switch (raw.trim()) {
		case "1":
			return "normal";
		case "2":
			return "warn";
		case "4":
			return "critical";
		default:
			return undefined;
	}
}

function clampPct(value: number): number {
	if (!Number.isFinite(value)) return 0;
	return Math.min(100, Math.max(0, Math.round(value)));
}

function thermal(value: string | undefined): SystemLoadReading["thermal"] {
	return value === "nominal" || value === "fair" || value === "serious" || value === "critical" ? value : undefined;
}

export async function readSystemLoad(deps: SystemLoadDeps): Promise<SystemLoadReading> {
	const total = deps.totalmem();
	let usedPct: number | undefined;
	let pressure: SystemLoadReading["memory"]["pressure"];
	let source: SystemLoadReading["memory"]["source"] = "free";
	if (deps.platform === "darwin") {
		const [vmStat, level] = await Promise.all([
			deps.exec("/usr/bin/vm_stat", [], { timeout: EXEC_TIMEOUT_MS }).catch(() => ""),
			deps.exec("/usr/sbin/sysctl", ["-n", "kern.memorystatus_vm_pressure_level"], { timeout: EXEC_TIMEOUT_MS }).catch(() => ""),
		]);
		usedPct = macMemoryUsedPct(vmStat, total);
		pressure = macPressureLevel(level);
		if (usedPct !== undefined) source = "pressure";
	}
	// Elsewhere free memory already excludes reclaimable cache (Linux reports
	// MemAvailable, Windows available physical memory).
	usedPct ??= total > 0 ? clampPct(((total - deps.freemem()) / total) * 100) : 0;
	return {
		memory: { usedPct, pressure, source },
		onBattery: deps.onBatteryPower(),
		thermal: thermal(deps.thermalState()),
		readAt: deps.now(),
	};
}

export function nodeExecFile(): ExecFile {
	return (file, args, options) =>
		new Promise((resolve, reject) => {
			execFile(file, [...args], { timeout: options.timeout, encoding: "utf8" }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
		});
}

export function registerSystemLoadIpc(input: {
	ipcMain: { handle(channel: string, handler: (event: unknown) => unknown): void };
	powerMonitor: { isOnBatteryPower?: () => boolean; getCurrentThermalState?: () => string };
}): void {
	const deps: SystemLoadDeps = {
		platform: process.platform,
		totalmem: () => os.totalmem(),
		freemem: () => os.freemem(),
		exec: nodeExecFile(),
		onBatteryPower: () => {
			try {
				return input.powerMonitor.isOnBatteryPower?.();
			} catch {
				return undefined;
			}
		},
		thermalState: () => {
			try {
				return input.powerMonitor.getCurrentThermalState?.();
			} catch {
				return undefined;
			}
		},
		now: () => Date.now(),
	};
	input.ipcMain.handle("systemLoad:read", () => readSystemLoad(deps));
}
