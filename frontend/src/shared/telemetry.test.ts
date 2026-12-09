// @vitest-environment node
import { access, mkdtemp, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import {
	attachMachineIdHash,
	boundCloudUserId,
	bootstrapDistinctId,
	buildTelemetryBootstrap,
	claimFirstOpen,
	defaultDataDir,
	EXPERIMENT_COHORT_BUCKETS,
	loadOrAssignExperimentCohort,
	loadOrCreateTelemetryInstallId,
	loadOrRecordFirstAppVersion,
	parseDisabledEvents,
	readTelemetryInstallContext,
	rendererTelemetryEnabled,
	type TelemetryBootstrap,
} from "./telemetry";

const tempDirs: string[] = [];
const enabledPolicy = { eventsEnabled: true, consentGeneration: "7f80c8a9-ec67-4a16-a067-a444ffcc5cca", updatedAt: "2026-08-28T10:15:30.000Z", acknowledged: true };

afterEach(async () => {
	await Promise.all(
		tempDirs
			.splice(0)
			.map((dir) => import("node:fs/promises").then(({ rm }) => rm(dir, { recursive: true, force: true }))),
	);
});

test("defaultDataDir prefers AO_DATA_DIR", () => {
	expect(defaultDataDir("linux", { AO_DATA_DIR: "/tmp/custom" }, "/home/test")).toBe("/tmp/custom");
});

test("loadOrCreateTelemetryInstallId persists a stable install id", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "ao-telemetry-"));
	tempDirs.push(dir);

	const first = await loadOrCreateTelemetryInstallId(dir);
	const second = await loadOrCreateTelemetryInstallId(dir);
	const stored = (await readFile(path.join(dir, "telemetry_install_id"), "utf8")).trim();

	expect(first).toMatch(/^ins_/);
	expect(second).toBe(first);
	expect(stored).toBe(first);
});

test("loadOrCreateTelemetryInstallId heals an empty file and publishes one id to concurrent callers", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "ao-telemetry-"));
	tempDirs.push(dir);
	const file = path.join(dir, "telemetry_install_id");
	await writeFile(file, " \n");
	const recovered = await loadOrCreateTelemetryInstallId(dir);
	expect(recovered).toMatch(/^ins_/);
	expect((await readFile(file, "utf8")).trim()).toBe(recovered);

	for (const legacyEmpty of [false, true]) {
		const concurrentDir = await mkdtemp(path.join(os.tmpdir(), "ao-telemetry-"));
		tempDirs.push(concurrentDir);
		if (legacyEmpty) await writeFile(path.join(concurrentDir, "telemetry_install_id"), "\n");
		const ids = await Promise.all(Array.from({ length: 16 }, () => loadOrCreateTelemetryInstallId(concurrentDir)));
		expect(new Set(ids).size).toBe(1);
		expect((await readFile(path.join(concurrentDir, "telemetry_install_id"), "utf8")).trim()).toBe(ids[0]);
	}
});

test("buildTelemetryBootstrap returns null when no home dir is available", async () => {
	await expect(buildTelemetryBootstrap({}, "1.2.3", "linux", "", true, enabledPolicy)).resolves.toBeNull();
});

test("renderer telemetry is off on unpackaged builds unless explicitly opted in", () => {
	expect(rendererTelemetryEnabled({}, false)).toBe(false);
	expect(rendererTelemetryEnabled({}, true)).toBe(true);
	expect(rendererTelemetryEnabled({ AO_TELEMETRY_RENDERER: " ON " }, false)).toBe(true);
	expect(rendererTelemetryEnabled({ AO_TELEMETRY_RENDERER: "off" }, true)).toBe(false);
});

// A null bootstrap is the switch itself: initTelemetry bails on it, so an
// unpackaged build never constructs a PostHog client at all.
test("buildTelemetryBootstrap withholds the bootstrap on an unpackaged build", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "ao-telemetry-"));
	tempDirs.push(dir);

	const disabled = await buildTelemetryBootstrap({}, "0.11.2", "linux", dir, false, enabledPolicy);
	expect(disabled).toBeNull();
	const optedIn = await buildTelemetryBootstrap({ AO_TELEMETRY_RENDERER: "on" }, "0.11.2", "linux", dir, false, enabledPolicy);
	expect(optedIn?.appVersion).toBe("0.11.2");
});

test("failure-reporting opt-out does not withhold PostHog identity", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "ao-telemetry-"));
	tempDirs.push(dir);
	const bootstrap = await buildTelemetryBootstrap({}, "0.11.2", "linux", dir, true, {
		...enabledPolicy,
		eventsEnabled: false,
	});
	expect(bootstrap?.eventsEnabled).toBe(false);
	expect(bootstrap?.distinctId).toMatch(/^ins_/);
});

test("buildTelemetryBootstrap provides the install ID file timestamp for event age", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "ao-telemetry-"));
	tempDirs.push(dir);
	await loadOrCreateTelemetryInstallId(dir);
	const installedAt = new Date(Date.now() - 60_000);
	await utimes(path.join(dir, "telemetry_install_id"), installedAt, installedAt);
	const bootstrap = await buildTelemetryBootstrap({ AO_DATA_DIR: dir }, "1.2.3", "linux", "/home/test", true, enabledPolicy);
	expect(bootstrap?.installTimestampMs).toBeGreaterThan(0);
	expect(bootstrap?.installTimestampMs).toBeCloseTo(installedAt.getTime(), -3);
	expect(bootstrap?.daysSinceInstall).toBe(0);
});

test("buildTelemetryBootstrap carries the deny list across the process boundary", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "ao-telemetry-"));
	tempDirs.push(dir);

	const bootstrap = await buildTelemetryBootstrap(
		{ AO_TELEMETRY_DISABLED_EVENTS: "ao.v2.app.active, ao.renderer.* ,, " },
		"0.11.2",
		"linux",
		dir,
		true,
		enabledPolicy,
	);
	expect(bootstrap?.disabledEvents).toEqual(["ao.v2.app.active", "ao.renderer.*"]);
});

test("parseDisabledEvents treats absent or blank policy as no policy", () => {
	expect(parseDisabledEvents(undefined)).toEqual([]);
	expect(parseDisabledEvents(" , , ")).toEqual([]);
});

test("buildTelemetryBootstrap withholds an install id linked to an AO Cloud account", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "ao-telemetry-"));
	tempDirs.push(dir);
	const env = { AO_DATA_DIR: dir };
	const installId = await loadOrCreateTelemetryInstallId(dir);

	const unlinked = await buildTelemetryBootstrap(env, "1.2.3", "linux", "/home/test", true, enabledPolicy);
	expect(unlinked?.distinctId).toBe(installId);
	expect(unlinked?.installId).toBe(installId);

	await writeFile(path.join(dir, "telemetry_bound_user"), "user_A\n");
	const linked = await buildTelemetryBootstrap(env, "1.2.3", "linux", "/home/test", true, enabledPolicy);
	const again = await buildTelemetryBootstrap(env, "1.2.3", "linux", "/home/test", true, enabledPolicy);
	expect(linked?.distinctId).toMatch(/^anon_/);
	expect(linked?.distinctId).not.toBe(installId);
	expect(again?.distinctId).not.toBe(linked?.distinctId); // throwaway, never reused across launches
	expect(linked?.installId).toBe(installId);
	expect(again?.installId).toBe(installId);
	expect(await readFile(path.join(dir, "telemetry_install_id"), "utf8")).toContain(installId);
});

test("buildTelemetryBootstrap withholds the install id when the bound-user marker cannot be inspected", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "ao-telemetry-"));
	tempDirs.push(dir);
	const installId = await loadOrCreateTelemetryInstallId(dir);
	// A self-referencing symlink fails with ELOOP, not ENOENT.
	await symlink("telemetry_bound_user", path.join(dir, "telemetry_bound_user"));

	const bootstrap = await buildTelemetryBootstrap({ AO_DATA_DIR: dir }, "1.2.3", "linux", "/home/test", true, enabledPolicy);
	expect(bootstrap?.distinctId).toMatch(/^anon_/);
	expect(bootstrap?.distinctId).not.toBe(installId);
});

// The daemon retires an ID by writing the replacement, then removing the marker.
async function rotate(dir: string, next: string): Promise<void> {
	await writeFile(path.join(dir, "telemetry_anonymous_id"), `${next}\n`);
	await rm(path.join(dir, "telemetry_bound_user"), { force: true });
}

test("bootstrapDistinctId never returns an ID retired between the marker check and the ID read", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "ao-telemetry-"));
	tempDirs.push(dir);
	const retired = await loadOrCreateTelemetryInstallId(dir);
	await writeFile(path.join(dir, "telemetry_bound_user"), "user_A\n");

	// Rotation completes before the marker check: a missing marker means the ID
	// read afterwards is already the replacement.
	const afterRotation = await bootstrapDistinctId(dir, {
		markerMissing: async (file) => {
			await rotate(dir, "anon_replacement");
			return access(file).then(() => false, () => true);
		},
		loadId: loadOrCreateTelemetryInstallId,
	});
	expect(afterRotation).toBe("anon_replacement");
	expect(afterRotation).not.toBe(retired);
	expect(await loadOrCreateTelemetryInstallId(dir)).toBe(retired);

	// Rotation after the marker check: the marker was present, so the linked ID is withheld.
	await writeFile(path.join(dir, "telemetry_bound_user"), "user_A\n");
	const beforeRotation = await bootstrapDistinctId(dir, {
		markerMissing: (file) => access(file).then(() => false, () => true),
		loadId: loadOrCreateTelemetryInstallId,
	});
	expect(beforeRotation).toMatch(/^anon_/);
	expect(beforeRotation).not.toBe(retired);
});

test("readTelemetryInstallContext reads app-state.json and sends only enum and day values", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "ao-telemetry-install-"));
	tempDirs.push(dir);
	const base = { stateDir: dir, arch: "arm64", osVersion: "15.1.2", env: {}, exists: () => false };
	expect(await readTelemetryInstallContext(base)).toEqual({ arch: "arm64", osVersion: "15.1.2", installSource: "unknown", isCi: false, isContainer: false });

	await writeFile(
		path.join(dir, "app-state.json"),
		JSON.stringify({ installSource: "npm-bootstrap", installedAt: "2026-10-20T23:59:59.000Z", appPath: "/Users/me/AO.app" }),
	);
	expect(await readTelemetryInstallContext({ ...base, env: { CI: "true" } })).toEqual({
		arch: "arm64",
		osVersion: "15.1.2",
		installSource: "npm-bootstrap",
		installedAt: "2026-10-20",
		isCi: true,
		isContainer: false,
	});

	await writeFile(path.join(dir, "app-state.json"), JSON.stringify({ installSource: "/Users/me/Downloads" }));
	expect((await readTelemetryInstallContext({ ...base, stateDir: null })).installSource).toBe("unknown");
	expect((await readTelemetryInstallContext(base)).installSource).toBe("other");
});

test("attachMachineIdHash adds the hash outside containers only", async () => {
	let reads = 0;
	const read = async () => {
		reads++;
		return "0123456789abcdef";
	};
	const base = { distinctId: "d", installId: "i", appVersion: "1.0.0", platform: "darwin", disabledEvents: [], eventsEnabled: true, consentGeneration: 1 } as unknown as TelemetryBootstrap;
	const host = { ...base, install: { arch: "arm64", installSource: "dmg", isCi: false, isContainer: false } } as TelemetryBootstrap;
	await attachMachineIdHash(host, read);
	expect(host.install?.machineIdHash).toBe("0123456789abcdef");
	// A container's machine ID usually comes baked into a shared image.
	const container = { ...base, install: { arch: "arm64", installSource: "dmg", isCi: false, isContainer: true } } as TelemetryBootstrap;
	await attachMachineIdHash(container, read);
	expect(container.install?.machineIdHash).toBeUndefined();
	expect(reads).toBe(1);
});

test("buildTelemetryBootstrap carries the install context", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "ao-telemetry-bootstrap-install-"));
	tempDirs.push(dir);
	const install = { arch: "x64", installSource: "exe", isCi: false, isContainer: false };
	const bootstrap = await buildTelemetryBootstrap({ AO_DATA_DIR: dir }, "1.2.3", "win32", "/home/test", true, enabledPolicy, install);
	expect(bootstrap?.install).toEqual(install);
});

test("loadOrAssignExperimentCohort assigns one sticky bucket shared with the daemon", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "ao-telemetry-"));
	tempDirs.push(dir);
	const first = await loadOrAssignExperimentCohort(dir);
	expect(Number.isInteger(first)).toBe(true);
	expect(first).toBeGreaterThanOrEqual(0);
	expect(first).toBeLessThan(EXPERIMENT_COHORT_BUCKETS);
	const concurrent = await Promise.all(Array.from({ length: 5 }, () => loadOrAssignExperimentCohort(dir)));
	expect(new Set(concurrent)).toEqual(new Set([first]));
	// Same file and format the daemon reads (backend/internal/adapters/telemetry/cohort.go).
	expect((await readFile(path.join(dir, "telemetry_experiment_cohort"), "utf8")).trim()).toBe(String(first));
});

test("loadOrAssignExperimentCohort keeps the daemon's bucket and omits an invalid one", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "ao-telemetry-"));
	tempDirs.push(dir);
	await writeFile(path.join(dir, "telemetry_experiment_cohort"), "42\n");
	expect(await loadOrAssignExperimentCohort(dir)).toBe(42);
	await writeFile(path.join(dir, "telemetry_experiment_cohort"), "100\n");
	expect(await loadOrAssignExperimentCohort(dir)).toBeUndefined();
	expect(await readFile(path.join(dir, "telemetry_experiment_cohort"), "utf8")).toBe("100\n");
});

test("buildTelemetryBootstrap carries the experiment cohort", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "ao-telemetry-"));
	tempDirs.push(dir);
	await writeFile(path.join(dir, "telemetry_experiment_cohort"), "13\n");
	const bootstrap = await buildTelemetryBootstrap({ AO_DATA_DIR: dir }, "1.0.0", "darwin", "/home/test", true, enabledPolicy);
	expect(bootstrap?.experimentCohort).toBe(13);
});

test("loadOrRecordFirstAppVersion records the first version once, for a new install only", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "ao-first-version-"));
	tempDirs.push(dir);
	// No install ID yet: nothing to anchor the install to.
	expect(await loadOrRecordFirstAppVersion(dir, "0.15.8")).toBeUndefined();
	await loadOrCreateTelemetryInstallId(dir);
	const concurrent = await Promise.all(["0.15.8", "0.15.8", "0.15.8"].map((v) => loadOrRecordFirstAppVersion(dir, v)));
	expect(new Set(concurrent)).toEqual(new Set(["0.15.8"]));
	// An update keeps the version the install started on.
	expect(await loadOrRecordFirstAppVersion(dir, "0.16.0")).toBe("0.15.8");
	// Same file and format the daemon reads (backend/internal/adapters/telemetry/firstversion.go).
	expect(await readFile(path.join(dir, "telemetry_first_version"), "utf8")).toBe("0.15.8\n");
});

test("loadOrRecordFirstAppVersion does not guess for an existing install or an invalid value", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "ao-first-version-"));
	tempDirs.push(dir);
	await loadOrCreateTelemetryInstallId(dir);
	const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000);
	await utimes(path.join(dir, "telemetry_install_id"), twoDaysAgo, twoDaysAgo);
	expect(await loadOrRecordFirstAppVersion(dir, "0.16.0")).toBeUndefined();
	await expect(access(path.join(dir, "telemetry_first_version"))).rejects.toThrow();
	const inAnHour = new Date(Date.now() + 3_600_000);
	await utimes(path.join(dir, "telemetry_install_id"), inAnHour, inAnHour);
	expect(await loadOrRecordFirstAppVersion(dir, "0.16.0")).toBeUndefined();

	const fresh = await mkdtemp(path.join(os.tmpdir(), "ao-first-version-"));
	tempDirs.push(fresh);
	await loadOrCreateTelemetryInstallId(fresh);
	expect(await loadOrRecordFirstAppVersion(fresh, "unknown")).toBeUndefined();
	await writeFile(path.join(fresh, "telemetry_first_version"), "not a version\n");
	expect(await loadOrRecordFirstAppVersion(fresh, "0.16.0")).toBeUndefined();
	expect(await readFile(path.join(fresh, "telemetry_first_version"), "utf8")).toBe("not a version\n");
});

test("loadOrRecordFirstAppVersion skips an install an older build already ran", async () => {
	for (const marker of ["telemetry_tenure.json", "telemetry_installed_emitted", "telemetry_first_open_emitted"]) {
		const dir = await mkdtemp(path.join(os.tmpdir(), "ao-first-version-"));
		tempDirs.push(dir);
		await loadOrCreateTelemetryInstallId(dir);
		await writeFile(path.join(dir, marker), "");
		expect(await loadOrRecordFirstAppVersion(dir, "0.16.0"), marker).toBeUndefined();
	}
});

test("loadOrRecordFirstAppVersion replaces an empty file only while the install is new", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "ao-first-version-"));
	tempDirs.push(dir);
	await loadOrCreateTelemetryInstallId(dir);
	await writeFile(path.join(dir, "telemetry_first_version"), "");
	expect(await loadOrRecordFirstAppVersion(dir, "0.16.0")).toBe("0.16.0");
	expect(await readFile(path.join(dir, "telemetry_first_version"), "utf8")).toBe("0.16.0\n");

	const old = await mkdtemp(path.join(os.tmpdir(), "ao-first-version-"));
	tempDirs.push(old);
	await loadOrCreateTelemetryInstallId(old);
	const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000);
	await utimes(path.join(old, "telemetry_install_id"), twoDaysAgo, twoDaysAgo);
	await writeFile(path.join(old, "telemetry_first_version"), "");
	expect(await loadOrRecordFirstAppVersion(old, "0.16.0")).toBeUndefined();
});

test("buildTelemetryBootstrap carries the first app version", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "ao-telemetry-"));
	tempDirs.push(dir);
	await writeFile(path.join(dir, "telemetry_first_version"), "0.15.2\n");
	const bootstrap = await buildTelemetryBootstrap({ AO_DATA_DIR: dir }, "0.16.0", "darwin", "/home/test", true, enabledPolicy);
	expect(bootstrap?.firstAppVersion).toBe("0.15.2");
	expect(bootstrap?.appVersion).toBe("0.16.0");
});

test("claimFirstOpen claims once, for a fresh install only", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "ao-first-open-"));
	tempDirs.push(dir);
	expect(await claimFirstOpen(dir, { daysSinceInstall: 1, lifetimeSessions: 0 })).toBe("ineligible");
	expect(await claimFirstOpen(dir, { daysSinceInstall: 0, lifetimeSessions: 3 })).toBe("ineligible");
	// An unreadable count is not "no sessions": the CLI may already have started one.
	expect(await claimFirstOpen(dir, { daysSinceInstall: 0 })).toBe("unknown");
	expect(await claimFirstOpen(dir, {})).toBe("ineligible");
	expect(await claimFirstOpen(dir, { daysSinceInstall: 0, lifetimeSessions: 0 })).toBe("claimed");
	expect(await claimFirstOpen(dir, { daysSinceInstall: 0, lifetimeSessions: 0 })).toBe("ineligible");
});

test("claimFirstOpen never claims on an upgrade that already recorded the old install event", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "ao-first-open-"));
	tempDirs.push(dir);
	// Builds that sent ao.install.created wrote the install ID here.
	await writeFile(path.join(dir, "telemetry_first_open_emitted"), "ins_existing\n");
	expect(await claimFirstOpen(dir, { daysSinceInstall: 0, lifetimeSessions: 0 })).toBe("ineligible");
});

test("boundCloudUserId reads only a plain, well-formed binding file", async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), "ao-bound-"));
	tempDirs.push(dir);
	const file = path.join(dir, "telemetry_bound_user");
	expect(await boundCloudUserId(dir)).toBeNull();
	await writeFile(file, "user_01H\n");
	expect(await boundCloudUserId(dir)).toBe("user_01H");
	await writeFile(file, "../../etc/passwd\n");
	expect(await boundCloudUserId(dir)).toBeNull();
	await rm(file);
	await writeFile(path.join(dir, "target"), "user_01H\n");
	await symlink(path.join(dir, "target"), file);
	expect(await boundCloudUserId(dir)).toBeNull();
});
