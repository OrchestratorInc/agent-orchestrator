// @vitest-environment node
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	BROWSER_PROFILE_MAX_BINDINGS,
	BROWSER_PROFILE_MAX_COUNT,
	BROWSER_PROFILE_REGISTRY_VERSION,
	browserProfilePartition,
	type BrowserProfileRegistry,
} from "../shared/browser-profiles";
import { BrowserProfileStore } from "./browser-profile-store";

const tempDirectories: string[] = [];

async function makeStateDir(): Promise<string> {
	const directory = await mkdtemp(path.join(os.tmpdir(), "ao-browser-profiles-"));
	tempDirectories.push(directory);
	return directory;
}

function profileId(index: number): string {
	return `00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`;
}

function registryWithProfiles(count: number): BrowserProfileRegistry {
	const now = "2026-01-01T00:00:00.000Z";
	return {
		version: BROWSER_PROFILE_REGISTRY_VERSION,
		profiles: Array.from({ length: count }, (_, index) => ({
			id: profileId(index + 1),
			name: `Profile ${index + 1}`,
			createdAt: now,
			updatedAt: now,
		})),
		bindings: {},
		defaultProfileId: null,
		defaultProfileSeeded: true,
	};
}

afterEach(async () => {
	await Promise.all(tempDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("BrowserProfileStore", () => {
	it("treats a missing registry as empty and persists named profiles atomically", async () => {
		const stateDir = await makeStateDir();
		const store = new BrowserProfileStore({ stateDir });

		expect(await store.load()).toEqual({ profiles: [], defaultProfileId: null });
		const work = await store.createProfile(" Work ");
		const personal = await store.createProfile("Personal");

		expect(work.name).toBe("Work");
		expect(store.profiles.map((profile) => profile.name)).toEqual(["Work", "Personal"]);
		const persisted = JSON.parse(await readFile(path.join(stateDir, "browser-profiles.json"), "utf8")) as BrowserProfileRegistry;
		expect(persisted.version).toBe(BROWSER_PROFILE_REGISTRY_VERSION);
		expect(persisted.profiles).toHaveLength(2);
		expect(await readdir(stateDir)).not.toContain(expect.stringContaining(".browser-profiles.json."));

		const reconstructed = new BrowserProfileStore({ stateDir });
		await reconstructed.load();
		expect(reconstructed.getProfile(work.id)?.name).toBe("Work");
		await reconstructed.bindSession("worker-1", personal.id);
		expect(reconstructed.getSessionProfileId("worker-1")).toBe(personal.id);

		const reloaded = new BrowserProfileStore({ stateDir });
		await reloaded.load();
		expect(reloaded.getSessionProfileId("worker-1")).toBe(personal.id);
	});

	it("serializes concurrent mutations without losing profiles", async () => {
		const store = new BrowserProfileStore({ stateDir: await makeStateDir() });

		await Promise.all([store.createProfile("Work"), store.createProfile("Personal"), store.createProfile("Research")]);

		expect(new Set(store.profiles.map((profile) => profile.name))).toEqual(new Set(["Work", "Personal", "Research"]));
	});

	it("validates names, rejects duplicate names, and keeps partitions ID-derived", async () => {
		const store = new BrowserProfileStore({ stateDir: await makeStateDir() });
		const profile = await store.createProfile("Work");

		await expect(store.createProfile(" work ")).rejects.toMatchObject({ code: "BROWSER_PROFILE_NAME_TAKEN" });
		await expect(store.createProfile("\u0000bad")).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
		await expect(store.renameProfile("not-a-uuid", "Other")).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
		await expect(store.bindSession("__proto__", profile.id)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
		await expect(store.bindSession("toString", profile.id)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });

		const partition = browserProfilePartition(profile.id);
		await store.renameProfile(profile.id, "Personal");
		expect(browserProfilePartition(profile.id)).toBe(partition);
		expect(partition).toBe(`persist:ao-browser-profile-${profile.id}`);
	});

	it("preserves corrupt registries and surfaces a recoverable error", async () => {
		const stateDir = await makeStateDir();
		const registryPath = path.join(stateDir, "browser-profiles.json");
		const corrupt = JSON.stringify({ version: 99, profiles: [], bindings: {} });
		await writeFile(registryPath, corrupt, "utf8");
		const store = new BrowserProfileStore({ stateDir });

		expect((await store.load()).error).toMatchObject({ code: "BROWSER_PROFILE_STORE_CORRUPT" });
		await expect(store.createProfile("Work")).rejects.toMatchObject({ code: "BROWSER_PROFILE_STORE_CORRUPT" });
		expect(await readFile(registryPath, "utf8")).toBe(corrupt);
	});

	it("rejects duplicate or over-capacity registry records", async () => {
		const stateDir = await makeStateDir();
		const registryPath = path.join(stateDir, "browser-profiles.json");
		const duplicate = registryWithProfiles(2);
		duplicate.profiles[1]!.name = duplicate.profiles[0]!.name;
		await writeFile(registryPath, JSON.stringify(duplicate), "utf8");
		const duplicateStore = new BrowserProfileStore({ stateDir });
		expect((await duplicateStore.load()).error?.code).toBe("BROWSER_PROFILE_STORE_CORRUPT");

		const cappedStateDir = await makeStateDir();
		await writeFile(path.join(cappedStateDir, "browser-profiles.json"), JSON.stringify(registryWithProfiles(BROWSER_PROFILE_MAX_COUNT + 1)), "utf8");
		const cappedStore = new BrowserProfileStore({ stateDir: cappedStateDir });
		expect((await cappedStore.load()).error?.code).toBe("BROWSER_PROFILE_STORE_CORRUPT");
	});

	it("refuses destructive operations while a profile is live and persists Temporary when it is deleted", async () => {
		const stateDir = await makeStateDir();
		const store = new BrowserProfileStore({ stateDir });
		const defaultProfile = await store.createProfile("Personal");
		const profile = await store.createProfile("Work");
		await store.bindSession("worker-1", profile.id);
		await store.bindSession("worker-2", defaultProfile.id);
		const operation = async () => "cleared";

		await expect(store.runProfileOperation(profile.id, () => true, operation)).rejects.toMatchObject({
			code: "BROWSER_PROFILE_ACTIVE",
		});
		expect(store.isProfileOperationInProgress(profile.id)).toBe(false);

		await store.runProfileOperation(profile.id, () => false, async () => {
			await store.deleteProfile(profile.id);
		});
		const reloaded = new BrowserProfileStore({ stateDir });
		await reloaded.load();
		expect(reloaded.getProfile(profile.id)).toBeUndefined();
		expect(reloaded.getDefaultProfileId()).toBe(defaultProfile.id);
		expect(reloaded.getSessionProfileId("worker-1")).toBeNull();
		expect(reloaded.getSessionProfileId("worker-2")).toBe(defaultProfile.id);
		expect(reloaded.getSessionProfileId("unbound")).toBeUndefined();
	});

	it("keeps sessions of a deleted default profile on Temporary instead of the promoted default", async () => {
		const stateDir = await makeStateDir();
		const store = new BrowserProfileStore({ stateDir });
		const deletedDefault = await store.createProfile("Personal");
		const promoted = await store.createProfile("Work");
		await store.bindSession("worker-1", deletedDefault.id);
		expect(store.getDefaultProfileId()).toBe(deletedDefault.id);

		await store.deleteProfile(deletedDefault.id);

		const reloaded = new BrowserProfileStore({ stateDir });
		await reloaded.load();
		expect(reloaded.getDefaultProfileId()).toBe(promoted.id);
		expect(reloaded.getSessionProfileId("worker-1")).toBeNull();
		expect(reloaded.getSessionProfileId("unbound")).toBeUndefined();
	});

	it("deletes a profile at the binding limit and reloads the retained Temporary bindings", async () => {
		const stateDir = await makeStateDir();
		const created = new BrowserProfileStore({ stateDir });
		const kept = await created.createProfile("Personal");
		const deleted = await created.createProfile("Work");
		const registryPath = path.join(stateDir, "browser-profiles.json");
		const registry = JSON.parse(await readFile(registryPath, "utf8")) as { bindings: Record<string, { profileId: string; updatedAt: string }> };
		for (let index = 0; index < BROWSER_PROFILE_MAX_BINDINGS; index += 1) {
			registry.bindings[`worker-${index}`] = { profileId: index % 2 === 0 ? deleted.id : kept.id, updatedAt: new Date(index).toISOString() };
		}
		await writeFile(registryPath, JSON.stringify(registry), "utf8");
		const store = new BrowserProfileStore({ stateDir });
		expect((await store.load()).error).toBeUndefined();

		await store.deleteProfile(deleted.id);

		const reloaded = new BrowserProfileStore({ stateDir });
		expect((await reloaded.load()).error).toBeUndefined();
		expect(reloaded.getSessionProfileId("worker-0")).toBeNull();
		expect(reloaded.getSessionProfileId("worker-1")).toBe(kept.id);
		expect(reloaded.getSessionProfileId(`worker-${BROWSER_PROFILE_MAX_BINDINGS - 2}`)).toBeNull();
		await expect(reloaded.bindSession("worker-new", kept.id)).rejects.toMatchObject({
			code: "BROWSER_PROFILE_BINDING_LIMIT",
		});
		await reloaded.bindSession("worker-0", kept.id);
		expect(reloaded.getSessionProfileId("worker-0")).toBe(kept.id);
	});

	it.each([
		{ label: "before defaultProfileId existed", extra: {} },
		{ label: "with no default and no seeded marker", extra: { defaultProfileId: null } },
	])("makes the oldest profile the default once for a registry written $label", async ({ extra }) => {
		const stateDir = await makeStateDir();
		const registryPath = path.join(stateDir, "browser-profiles.json");
		const legacy = registryWithProfiles(2);
		await writeFile(registryPath, JSON.stringify({ version: legacy.version, profiles: legacy.profiles, bindings: legacy.bindings, ...extra }), "utf8");

		const store = new BrowserProfileStore({ stateDir });
		expect((await store.load()).error).toBeUndefined();
		expect(store.getDefaultProfileId()).toBe(legacy.profiles[0]!.id);

		// Unsetting afterwards is a durable choice: the upgrade must not run again.
		await store.setDefaultProfileId(null);
		const reloaded = new BrowserProfileStore({ stateDir });
		await reloaded.load();
		expect(reloaded.getDefaultProfileId()).toBeNull();
	});

	it("keeps a cleared default cleared for a registry that already has the seeded marker", async () => {
		const stateDir = await makeStateDir();
		await writeFile(path.join(stateDir, "browser-profiles.json"), JSON.stringify(registryWithProfiles(2)), "utf8");

		const store = new BrowserProfileStore({ stateDir });
		await store.load();
		expect(store.getDefaultProfileId()).toBeNull();
	});

	it("makes the first profile the default and clears it when the last profile is deleted", async () => {
		const stateDir = await makeStateDir();
		const store = new BrowserProfileStore({ stateDir });
		const profile = await store.createProfile("Work");

		expect(store.getDefaultProfileId()).toBe(profile.id);
		const reloaded = new BrowserProfileStore({ stateDir });
		await reloaded.load();
		expect(reloaded.getDefaultProfileId()).toBe(profile.id);

		await expect(store.setDefaultProfileId("not-a-uuid")).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });

		await store.deleteProfile(profile.id);
		expect(store.getDefaultProfileId()).toBeNull();
	});

	it("keeps the default when later profiles are added, and respects a cleared default", async () => {
		const store = new BrowserProfileStore({ stateDir: await makeStateDir() });
		const work = await store.createProfile("Work");
		await store.createProfile("Personal");
		expect(store.getDefaultProfileId()).toBe(work.id);

		await store.setDefaultProfileId(null);
		await store.createProfile("Research");
		expect(store.getDefaultProfileId()).toBeNull();
	});

	it("makes a completed import the default even when other profiles exist (#8190)", async () => {
		const store = new BrowserProfileStore({ stateDir: await makeStateDir() });
		const first = await store.createProfile("Personal");
		expect(store.getDefaultProfileId()).toBe(first.id);
		const imported = await store.createProfile("Chrome", { claimDefault: false });
		expect(store.getDefaultProfileId()).toBe(first.id);

		await store.claimDefaultForImport(imported.id);
		expect(store.getDefaultProfileId()).toBe(imported.id);
	});

	it("replaces an import that became the default when the user re-imports (#8190)", async () => {
		const stateDir = await makeStateDir();
		const store = new BrowserProfileStore({ stateDir });
		const firstImport = await store.createProfile("Chrome", { claimDefault: false });
		await store.claimDefaultForImport(firstImport.id);
		const reimport = await store.createProfile("Chrome 2", { claimDefault: false });
		await store.claimDefaultForImport(reimport.id);
		expect(store.getDefaultProfileId()).toBe(reimport.id);
	});

	it("keeps a default the user chose when a later import completes", async () => {
		const stateDir = await makeStateDir();
		const store = new BrowserProfileStore({ stateDir });
		await store.createProfile("Personal");
		const work = await store.createProfile("Work");
		await store.setDefaultProfileId(work.id);
		const imported = await store.createProfile("Firefox", { claimDefault: false });

		await store.claimDefaultForImport(imported.id);
		expect(store.getDefaultProfileId()).toBe(work.id);
		// The choice survives a restart.
		const reloaded = new BrowserProfileStore({ stateDir });
		await reloaded.load();
		const again = await reloaded.createProfile("Firefox 2", { claimDefault: false });
		await reloaded.claimDefaultForImport(again.id);
		expect(reloaded.getDefaultProfileId()).toBe(work.id);
	});

	it("keeps a default the user turned off (Temporary) when a later import completes", async () => {
		const store = new BrowserProfileStore({ stateDir: await makeStateDir() });
		await store.createProfile("Personal");
		await store.setDefaultProfileId(null);
		const imported = await store.createProfile("Firefox", { claimDefault: false });

		await store.claimDefaultForImport(imported.id);
		expect(store.getDefaultProfileId()).toBeNull();
	});

	it("lets an import take the default again after the user's chosen default is deleted", async () => {
		const store = new BrowserProfileStore({ stateDir: await makeStateDir() });
		await store.createProfile("Personal");
		const work = await store.createProfile("Work");
		await store.setDefaultProfileId(work.id);
		await store.deleteProfile(work.id);
		const imported = await store.createProfile("Firefox", { claimDefault: false });

		await store.claimDefaultForImport(imported.id);
		expect(store.getDefaultProfileId()).toBe(imported.id);
	});

	describe("a registry saved before this version", () => {
		const legacyStore = async (defaultIndex: number | null) => {
			const stateDir = await makeStateDir();
			const registry = registryWithProfiles(2);
			registry.defaultProfileId = defaultIndex === null ? null : profileId(defaultIndex);
			await writeFile(path.join(stateDir, "browser-profiles.json"), JSON.stringify(registry));
			const store = new BrowserProfileStore({ stateDir });
			await store.load();
			await store.ensureDefaultProfile("Personal");
			const imported = await store.createProfile("Firefox", { claimDefault: false });
			await store.claimDefaultForImport(imported.id);
			return { store, imported };
		};

		it("keeps a default the user picked (not the oldest profile) through an import", async () => {
			const { store } = await legacyStore(2);
			expect(store.getDefaultProfileId()).toBe(profileId(2));
		});

		it("keeps a default the user turned off through an import", async () => {
			const { store } = await legacyStore(null);
			expect(store.getDefaultProfileId()).toBeNull();
		});

		it("lets an import replace a default the app set (the oldest profile)", async () => {
			const { store, imported } = await legacyStore(1);
			expect(store.getDefaultProfileId()).toBe(imported.id);
		});
	});

	it("creates one persistent default profile on first run so sessions start signed in", async () => {
		const stateDir = await makeStateDir();
		const store = new BrowserProfileStore({ stateDir });
		const created = await store.ensureDefaultProfile("Personal");
		expect(created).not.toBeNull();
		expect(store.profiles.map((profile) => profile.name)).toEqual(["Personal"]);
		expect(store.getDefaultProfileId()).toBe(created);

		// Idempotent, and survives a restart.
		expect(await store.ensureDefaultProfile("Personal")).toBe(created);
		const reloaded = new BrowserProfileStore({ stateDir });
		await reloaded.load();
		expect(await reloaded.ensureDefaultProfile("Personal")).toBe(created);
		expect(reloaded.profiles).toHaveLength(1);
	});

	it("does not recreate the default profile after the user deletes every profile", async () => {
		const stateDir = await makeStateDir();
		const store = new BrowserProfileStore({ stateDir });
		const created = await store.ensureDefaultProfile("Personal");
		await store.deleteProfile(created!);

		expect(await store.ensureDefaultProfile("Personal")).toBeNull();
		const reloaded = new BrowserProfileStore({ stateDir });
		await reloaded.load();
		expect(await reloaded.ensureDefaultProfile("Personal")).toBeNull();
		expect(reloaded.profiles).toEqual([]);
	});

	it("does not create a default after deleting every pre-existing profile from an older registry", async () => {
		const stateDir = await makeStateDir();
		await writeFile(path.join(stateDir, "browser-profiles.json"), JSON.stringify(registryWithProfiles(1)));
		const store = new BrowserProfileStore({ stateDir });
		await store.load();
		await store.ensureDefaultProfile("Personal");
		await store.deleteProfile(profileId(1));

		const reloaded = new BrowserProfileStore({ stateDir });
		await reloaded.load();
		expect(await reloaded.ensureDefaultProfile("Personal")).toBeNull();
		expect(reloaded.profiles).toEqual([]);
	});

	it("does not create a default for an existing registry with no profiles from before the marker", async () => {
		const stateDir = await makeStateDir();
		// Saved by an older version after the user deleted every profile.
		await writeFile(path.join(stateDir, "browser-profiles.json"), JSON.stringify(registryWithProfiles(0)));
		const store = new BrowserProfileStore({ stateDir });
		await store.load();

		expect(await store.ensureDefaultProfile("Personal")).toBeNull();
		expect(store.profiles).toEqual([]);
		const reloaded = new BrowserProfileStore({ stateDir });
		await reloaded.load();
		expect(await reloaded.ensureDefaultProfile("Personal")).toBeNull();
		expect(reloaded.profiles).toEqual([]);
	});

	it("keeps a registry whose default was deliberately unset without a default", async () => {
		const stateDir = await makeStateDir();
		await writeFile(
			path.join(stateDir, "browser-profiles.json"),
			JSON.stringify(registryWithProfiles(1)),
		);
		const store = new BrowserProfileStore({ stateDir });
		await store.load();
		expect(await store.ensureDefaultProfile("Personal")).toBeNull();
		expect(store.profiles).toHaveLength(1);
	});

	it("promotes the oldest remaining profile when the default is deleted", async () => {
		const store = new BrowserProfileStore({ stateDir: await makeStateDir() });
		const work = await store.createProfile("Work");
		const personal = await store.createProfile("Personal");
		const research = await store.createProfile("Research");
		await store.setDefaultProfileId(research.id);

		await store.deleteProfile(personal.id);
		expect(store.getDefaultProfileId()).toBe(research.id);

		await store.deleteProfile(research.id);
		expect(store.getDefaultProfileId()).toBe(work.id);
	});

	it("keeps an explicit Temporary binding distinct from having no binding at all", async () => {
		const stateDir = await makeStateDir();
		const store = new BrowserProfileStore({ stateDir });
		const profile = await store.createProfile("Work");
		await store.setDefaultProfileId(profile.id);

		expect(store.getSessionProfileId("never-touched")).toBeUndefined();

		await store.bindSession("explicit-temporary", null);
		expect(store.getSessionProfileId("explicit-temporary")).toBeNull();

		const reloaded = new BrowserProfileStore({ stateDir });
		await reloaded.load();
		expect(reloaded.getSessionProfileId("never-touched")).toBeUndefined();
		expect(reloaded.getSessionProfileId("explicit-temporary")).toBeNull();
	});

	it("serializes profile data operations and keeps the live-operation marker until the full queue drains", async () => {
		const store = new BrowserProfileStore({ stateDir: await makeStateDir() });
		const profile = await store.createProfile("Work");
		let releaseFirst!: () => void;
		let releaseSecond!: () => void;
		const firstHeld = new Promise<void>((resolve) => {
			releaseFirst = resolve;
		});
		const secondHeld = new Promise<void>((resolve) => {
			releaseSecond = resolve;
		});
		const first = store.runProfileOperation(profile.id, () => false, async () => {
			await firstHeld;
			return "first";
		});
		const second = store.runProfileOperation(profile.id, () => false, async () => {
			await secondHeld;
			return "second";
		});
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(store.isProfileOperationInProgress(profile.id)).toBe(true);
		releaseFirst();
		expect(await first).toBe("first");
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(store.isProfileOperationInProgress(profile.id)).toBe(true);
		let queueDrained = false;
		const drain = store.waitForProfileOperation(profile.id).then(() => {
			queueDrained = true;
		});
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(queueDrained).toBe(false);
		releaseSecond();
		expect(await second).toBe("second");
		await drain;
		expect(store.isProfileOperationInProgress(profile.id)).toBe(false);
	});
});
