import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { chmod, lstat, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TelemetryPolicyAuthority, nodeTelemetryPolicyFileSystem, resolveDesktopDataDir } from "./telemetry-policy-file";

const dirs: string[] = [];
const makeDir = async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "ao-policy-"));
	dirs.push(dir);
	return dir;
};

// These tests run the POSIX code path (platform: "linux") on the real file
// system. Windows cannot sync a directory handle and has no POSIX permission
// bits, so they run only on Linux and macOS.
const itPosixFs = it.skipIf(process.platform === "win32");

// Windows lets a user make a symbolic link only with Developer Mode or an admin
// shell. Every other system can.
const canSymlink = (() => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "ao-policy-link-"));
	try {
		writeFileSync(path.join(dir, "target"), "");
		symlinkSync(path.join(dir, "target"), path.join(dir, "link"));
		return true;
	} catch {
		return false;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
})();

afterEach(async () => {
	const { rm } = await import("node:fs/promises");
	await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("TelemetryPolicyAuthority", () => {
	itPosixFs("materializes the packaged default as an owner-only durable record", async () => {
		const dataDir = await makeDir();
		const authority = new TelemetryPolicyAuthority({ dataDir, packagedDefault: true, platform: "linux" });
		const snapshot = await authority.load();
		const policyPath = path.join(dataDir, "telemetry_policy.json");
		const mode = (await lstat(policyPath)).mode & 0o777;
		expect(snapshot.eventsEnabled).toBe(true);
		expect(snapshot.acknowledged).toBe(true);
		expect(mode).toBe(0o600);
		expect(JSON.parse(await readFile(policyPath, "utf8"))).toEqual({
			schema_version: 1,
			events_enabled: true,
			consent_generation: snapshot.consentGeneration,
			updated_at: snapshot.updatedAt,
		});
	});

	itPosixFs("keeps a version 1 opt-in enabled without rewriting it", async () => {
		const dataDir = await makeDir();
		const policyPath = path.join(dataDir, "telemetry_policy.json");
		const raw = JSON.stringify({
			schema_version: 1,
			events_enabled: true,
			consent_generation: "7f80c8a9-ec67-4a16-a067-a444ffcc5cca",
			updated_at: "2026-08-28T10:15:30.000Z",
		});
		await writeFile(policyPath, raw, { mode: 0o600 });
		const snapshot = await new TelemetryPolicyAuthority({ dataDir, packagedDefault: true, platform: "linux" }).load();
		expect(snapshot).toMatchObject({ eventsEnabled: true, acknowledged: true });
		expect(await readFile(policyPath, "utf8")).toBe(raw);
	});

	itPosixFs("keeps a legacy version 2 opt-out despite its obsolete production flag", async () => {
		const dataDir = await makeDir();
		await writeFile(path.join(dataDir, "telemetry_policy.json"), JSON.stringify({
			schema_version: 2,
			events_enabled: false,
			consent_generation: "7f80c8a9-ec67-4a16-a067-a444ffcc5cca",
			consent_production_enabled: true,
			updated_at: "2026-08-28T10:15:30.000Z",
		}), { mode: 0o600 });
		const snapshot = await new TelemetryPolicyAuthority({ dataDir, packagedDefault: true, platform: "linux" }).load();
		expect(snapshot).toMatchObject({ eventsEnabled: false, acknowledged: true });
	});

	const failsClosed = async (kind: string) => {
		const dataDir = await makeDir();
		const policyPath = path.join(dataDir, "telemetry_policy.json");
		if (kind === "symlink") {
			const target = path.join(dataDir, "target.json");
			await writeFile(target, "{}", { mode: 0o600 });
			await symlink(target, policyPath);
		} else {
			await writeFile(policyPath, kind === "malformed" ? "not-json" : JSON.stringify({
				schema_version: 1,
				events_enabled: true,
				consent_generation: "7f80c8a9-ec67-4a16-a067-a444ffcc5cca",
				updated_at: "2026-08-28T10:15:30.000Z",
			}), { mode: 0o600 });
			if (kind === "group-readable") await chmod(policyPath, 0o640);
		}
		const before = await readFile(policyPath, "utf8");
		const authority = new TelemetryPolicyAuthority({ dataDir, packagedDefault: true, platform: "linux" });
		const snapshot = await authority.load();
		expect(snapshot.eventsEnabled).toBe(false);
		expect(snapshot.acknowledged).toBe(false);
		expect(await readFile(policyPath, "utf8")).toBe(before);
	};
	(canSymlink ? it : it.skip).each(["symlink"])("fails closed without replacing an unsafe %s authority", failsClosed);
	it.each(["group-readable", "malformed"])("fails closed without replacing an unsafe %s authority", failsClosed);

	it("does not acknowledge a replace until the containing directory is synced", async () => {
		const dataDir = await makeDir();
		const base = nodeTelemetryPolicyFileSystem;
		const authority = new TelemetryPolicyAuthority({
			dataDir,
			packagedDefault: false,
			platform: "linux",
			fs: { ...base, syncDirectory: async () => { throw new Error("directory fsync failed"); } },
		});
		await expect(authority.load()).rejects.toThrow("directory fsync failed");
		expect(authority.snapshot().eventsEnabled).toBe(false);
		expect(authority.snapshot().acknowledged).toBe(false);
	});

	itPosixFs("retries an unacknowledged replacement without changing its generation", async () => {
		const dataDir = await makeDir();
		const base = nodeTelemetryPolicyFileSystem;
		let syncAttempts = 0;
		const authority = new TelemetryPolicyAuthority({
			dataDir,
			packagedDefault: false,
			platform: "linux",
			fs: {
				...base,
				syncDirectory: async (target) => {
					syncAttempts++;
					if (syncAttempts === 1) throw new Error("directory fsync failed");
					await base.syncDirectory(target);
				},
			},
		});
		await expect(authority.load()).rejects.toThrow("directory fsync failed");
		const pending = authority.snapshot();
		expect(pending.acknowledged).toBe(false);

		const retried = await authority.retryPendingReplacement();

		expect(retried).toMatchObject({
			eventsEnabled: pending.eventsEnabled,
			consentGeneration: pending.consentGeneration,
			updatedAt: pending.updatedAt,
			acknowledged: true,
		});
		expect(syncAttempts).toBe(2);
	});

	it("supports Windows defaults and durable opt-out replacements", async () => {
		const dataDir = await makeDir();
		const authority = new TelemetryPolicyAuthority({ dataDir, packagedDefault: true, platform: "win32" });
		expect(authority.durabilitySupported).toBe(true);
		expect(await authority.load()).toMatchObject({ eventsEnabled: true, acknowledged: true });
		expect(await authority.setEventsEnabled(false)).toMatchObject({ eventsEnabled: false, acknowledged: true });
		expect(await new TelemetryPolicyAuthority({ dataDir, packagedDefault: true, platform: "win32" }).load()).toMatchObject({ eventsEnabled: false, acknowledged: true });
	});

	it.each(["EPERM", "EBUSY"])("retries a Windows %s replacement without changing the policy generation", async (code) => {
		const dataDir = await makeDir();
		const base = nodeTelemetryPolicyFileSystem;
		let attempts = 0;
		const authority = new TelemetryPolicyAuthority({
			dataDir, packagedDefault: true, platform: "win32",
			fs: { ...base, rename: async (from, to) => {
				attempts++;
				if (attempts === 2) throw Object.assign(new Error("locked"), { code });
				await base.rename(from, to);
			} },
		});
		await authority.load();
		const disabled = await authority.setEventsEnabled(false);
		expect(disabled).toMatchObject({ eventsEnabled: false, acknowledged: true });
		expect(attempts).toBe(3);
		expect((await new TelemetryPolicyAuthority({ dataDir, packagedDefault: true, platform: "win32" }).load()).consentGeneration).toBe(disabled.consentGeneration);
	});

});

it("resolves one absolute data directory against the daemon launch cwd", () => {
	expect(resolveDesktopDataDir({ AO_DATA_DIR: "relative-data" }, "/home/ao", "/work/checkout", false)).toBe(path.resolve("/work/checkout", "relative-data"));
	expect(resolveDesktopDataDir({}, "/home/ao", "/work/checkout", true)).toBe(path.resolve("/home/ao", ".ao", "data"));
	expect(resolveDesktopDataDir({}, "/home/ao", "/work/checkout", false)).toBe(path.resolve("/home/ao", ".ao", "dev", "data"));
});
