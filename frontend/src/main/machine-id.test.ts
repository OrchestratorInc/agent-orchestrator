// @vitest-environment node
import { describe, expect, it } from "vitest";
import { hashMachineId, parseIoregPlatformUuid, parseRegMachineGuid, readMachineIdHash } from "./machine-id";

describe("machine id hash", () => {
	it("matches the daemon's hash for the same machine", () => {
		// Pinned in backend/internal/adapters/telemetry/machine_test.go too.
		expect(hashMachineId("  4C4C4544-0042-3510-8048-B4C04F4E4B32\n")).toBe("e6aef40c812c9ed8");
		expect(hashMachineId("   ")).toBeUndefined();
		expect(hashMachineId(undefined)).toBeUndefined();
	});

	it("parses ioreg and reg output", () => {
		expect(parseIoregPlatformUuid('    "IOPlatformSerialNumber" = "XYZ"\n    "IOPlatformUUID" = "4C4C4544-0042-3510-8048-B4C04F4E4B32"\n')).toBe("4C4C4544-0042-3510-8048-B4C04F4E4B32");
		expect(parseIoregPlatformUuid("nothing")).toBeUndefined();
		expect(parseRegMachineGuid("\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Cryptography\r\n    MachineGuid    REG_SZ    1b2c3d4e-0000-1111-2222-333344445555\r\n")).toBe("1b2c3d4e-0000-1111-2222-333344445555");
	});

	it("reads Linux's machine-id file and never rejects", async () => {
		const read = async (file: string) => {
			if (file === "/etc/machine-id" || file === "/run/systemd/container") throw new Error("missing");
			return "abc123\n";
		};
		const run = async () => "";
		await expect(readMachineIdHash("linux", { run, read })).resolves.toBe(hashMachineId("abc123"));
		await expect(readMachineIdHash("darwin", { run: async () => { throw new Error("no ioreg"); }, read })).resolves.toBeUndefined();
	});

	it("skips the hash in a systemd container but not under WSL", async () => {
		const run = async () => "";
		const host = (kind: string) => async (file: string) => (file === "/run/systemd/container" ? kind : "abc123\n");
		await expect(readMachineIdHash("linux", { run, read: host("lxc\n") })).resolves.toBeUndefined();
		await expect(readMachineIdHash("linux", { run, read: host("systemd-nspawn\n") })).resolves.toBeUndefined();
		await expect(readMachineIdHash("linux", { run, read: host("wsl\n") })).resolves.toBe(hashMachineId("abc123"));
	});
});
