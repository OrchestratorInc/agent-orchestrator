import { describe, expect, it } from "vitest";
import { formatCPU, formatMemory, gpuSampleOf, type AppMemoryReading, type SystemMemoryReading } from "./useSessionMemory";
import { formatDuration, processKind } from "../components/SessionMemoryPanel";

describe("formatMemory", () => {
	it("shows whole megabytes and switches to GB at a thousand, in 1024s", () => {
		expect(formatMemory(641_728_512)).toBe("612 MB");
		expect(formatMemory(2_254_857_830)).toBe("2.1 GB");
	});
});

describe("formatCPU", () => {
	it("is a whole percent of one core", () => {
		expect(formatCPU(82.4)).toBe("82%");
		expect(formatCPU(0.34)).toBe("0%");
	});
});

describe("processKind", () => {
	it("names the kind of process, keeping AO's subcommand", () => {
		expect(processKind("/tmp/.mount_x/resources/daemon/ao chat-host s1 /home/u")).toBe("ao chat-host");
		expect(processKind("/usr/bin/git status --short")).toBe("git");
		expect(processKind("sh -c go test ./...")).toBe("sh");
		expect(processKind("")).toBe("?");
	});
});

describe("formatDuration", () => {
	it("reads as seconds, then minutes, then hours", () => {
		expect(formatDuration(38_400)).toBe("38s");
		expect(formatDuration(250_000)).toBe("4m 10s");
		expect(formatDuration(3_720_000)).toBe("1h 2m");
	});
});

describe("gpuSampleOf", () => {
	const system = (overrides: Partial<SystemMemoryReading> = {}): SystemMemoryReading =>
		({ gpuSupported: true, gpuPerProcessSupported: false, gpuPercent: 44, ...overrides }) as SystemMemoryReading;
	const app = (overrides: Partial<AppMemoryReading> = {}): AppMemoryReading =>
		({ gpuPercent: 0, gpuMeasured: false, ...overrides }) as AppMemoryReading;

	it("reports a measured zero when per-process GPU use is supported but AO has no reading", () => {
		expect(gpuSampleOf(system({ gpuPerProcessSupported: true }), app())).toEqual({ host: 44, ao: 0 });
	});

	it("keeps the Orchestrator figure unknown where per-process GPU use cannot be measured", () => {
		expect(gpuSampleOf(system({ gpuPerProcessSupported: false }), app())).toEqual({ host: 44, ao: undefined });
	});

	it("uses AO's measured share when one is present", () => {
		expect(gpuSampleOf(system(), app({ gpuPercent: 12, gpuMeasured: true }))).toEqual({ host: 44, ao: 12 });
		expect(gpuSampleOf(system({ gpuPerProcessSupported: true }), app({ gpuPercent: 12, gpuMeasured: true }))).toEqual({ host: 44, ao: 12 });
	});

	it("is absent without a machine GPU reading", () => {
		expect(gpuSampleOf(undefined, app())).toBeUndefined();
		expect(gpuSampleOf(system({ gpuSupported: false }), app())).toBeUndefined();
	});
});
