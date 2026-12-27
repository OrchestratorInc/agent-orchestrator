// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { macMemoryUsedPct, macPressureLevel, readSystemLoad, registerSystemLoadIpc, type SystemLoadDeps } from "./system-load";

const GB = 1024 ** 3;
const VM_STAT = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                               12000.
Pages active:                            400000.
Pages inactive:                          390000.
Pages speculative:                         1000.
Pages throttled:                              0.
Pages wired down:                        150000.
Pages purgeable:                          20000.
"Translation faults":                 900000000.
Pages copy-on-write:                   10000000.
Pages zero filled:                    300000000.
Pages reactivated:                      5000000.
Pages purged:                           1000000.
File-backed pages:                       300000.
Anonymous pages:                         520000.
Pages stored in compressor:              200000.
Pages occupied by compressor:             80000.
Decompressions:                         2000000.
Compressions:                           3000000.
`;

function deps(overrides: Partial<SystemLoadDeps> = {}): SystemLoadDeps {
	return {
		platform: "darwin",
		totalmem: () => 16 * GB,
		freemem: () => 0.2 * GB,
		exec: vi.fn(async (file: string) => (file.endsWith("vm_stat") ? VM_STAT : "2\n")),
		onBatteryPower: () => true,
		thermalState: () => "fair",
		now: () => 1234,
		...overrides,
	};
}

describe("system load", () => {
	it("counts macOS memory like Activity Monitor: app memory, wired and compressed", () => {
		// (520000 - 20000 + 150000 + 80000) pages * 16 KiB = 11.14 GiB of 16 GiB.
		expect(macMemoryUsedPct(VM_STAT, 16 * GB)).toBe(70);
		expect(macMemoryUsedPct("garbage", 16 * GB)).toBeUndefined();
		expect(macMemoryUsedPct(VM_STAT, 0)).toBeUndefined();
	});

	it("reads the macOS memory pressure level", () => {
		expect(["1", "2", "4\n", "3", ""].map(macPressureLevel)).toEqual(["normal", "warn", "critical", undefined, undefined]);
	});

	it("reports memory, power and heat on macOS", async () => {
		await expect(readSystemLoad(deps())).resolves.toEqual({ memory: { usedPct: 70, pressure: "warn", source: "pressure" }, onBattery: true, thermal: "fair", readAt: 1234 });
	});

	it("falls back to free memory when vm_stat fails", async () => {
		const exec = vi.fn(async () => {
			throw new Error("no vm_stat");
		});
		await expect(readSystemLoad(deps({ exec }))).resolves.toMatchObject({ memory: { usedPct: 99, source: "free" } });
	});

	it("uses free memory elsewhere and never shells out", async () => {
		const exec = vi.fn(async () => "");
		const out = await readSystemLoad(deps({ platform: "linux", exec, freemem: () => 4 * GB, thermalState: () => "unknown", onBatteryPower: () => undefined }));
		expect(out).toEqual({ memory: { usedPct: 75, pressure: undefined, source: "free" }, onBattery: undefined, thermal: undefined, readAt: 1234 });
		expect(exec).not.toHaveBeenCalled();
	});

	it("registers one IPC handler that survives powerMonitor errors", async () => {
		const handlers = new Map<string, (event: unknown) => unknown>();
		registerSystemLoadIpc({
			ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
			powerMonitor: {
				isOnBatteryPower: () => {
					throw new Error("unsupported");
				},
			},
		});
		expect([...handlers.keys()]).toEqual(["systemLoad:read"]);
		const out = (await handlers.get("systemLoad:read")?.({})) as { onBattery?: boolean; memory: { usedPct: number } };
		expect(out.onBattery).toBeUndefined();
		expect(out.memory.usedPct).toBeGreaterThanOrEqual(0);
	});
});
