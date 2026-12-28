// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
	APP_STATE_FILE_NAME,
	writeAppStateMarker,
	readMigrationState,
	readFirstRunProjectPrompt,
	readFirstRunLaunchSync,
	markFirstRunProjectPromptSeen,
	claimFirstRunExperimentExposure,
	cliLinkFirstLaunchPending,
	spendCliLinkFirstLaunch,
	updateMigration,
	type AppStateMarker,
} from "./app-state";

// The exact key set the Go reader (start.go `appState`) unmarshals.
const GO_READER_KEYS = ["schemaVersion", "appPath", "version", "installedAt", "lastReconciledAt", "installSource"];

async function readMarker(dir: string): Promise<AppStateMarker> {
	const raw = await readFile(path.join(dir, APP_STATE_FILE_NAME), "utf8");
	return JSON.parse(raw) as AppStateMarker;
}

describe("writeAppStateMarker", () => {
	let dir: string;

	beforeEach(async () => {
		dir = await mkdtemp(path.join(os.tmpdir(), "ao-app-state-"));
	});

	afterEach(async () => {
		await rm(dir, { recursive: true, force: true });
	});

	it("first write sets installedAt + installSource from installedVia", async () => {
		const t = new Date("2026-06-26T10:00:00.000Z");
		await writeAppStateMarker({
			stateDir: dir,
			appPath: "/Applications/Agent Orchestrator.app",
			version: "0.0.0",
			installedVia: "npm-bootstrap",
			now: () => t,
		});

		const m = await readMarker(dir);
		expect(m.schemaVersion).toBe(2);
		expect(m.appPath).toBe("/Applications/Agent Orchestrator.app");
		expect(m.version).toBe("0.0.0");
		expect(m.installedAt).toBe("2026-06-26T10:00:00.000Z");
		expect(m.lastReconciledAt).toBe("2026-06-26T10:00:00.000Z");
		expect(m.installSource).toBe("npm-bootstrap");
		expect(m.firstRunProjectPrompt).toBe("pending");
	});

	it("offers the first launch ao link once, and only to a new install", async () => {
		const options = { stateDir: dir, appPath: "/AO.app", version: "1", now: () => new Date() };
		await writeAppStateMarker(options);
		await writeAppStateMarker(options);
		expect(await cliLinkFirstLaunchPending(dir)).toBe(true);
		await spendCliLinkFirstLaunch(dir);
		await spendCliLinkFirstLaunch(dir);
		await writeAppStateMarker(options);
		expect(await cliLinkFirstLaunchPending(dir)).toBe(false);
		expect((await readMarker(dir)).cliLinkFirstLaunch).toBe("eligible");
	});

	it("leaves an install from an earlier build, or one with a damaged marker, out of the first launch ao link", async () => {
		const options = { stateDir: dir, appPath: "/AO.app", version: "1", now: () => new Date() };
		await writeAppStateMarker(options);
		const { cliLinkFirstLaunch: _dropped, ...older } = await readMarker(dir);
		await writeFile(path.join(dir, APP_STATE_FILE_NAME), JSON.stringify(older));
		await writeAppStateMarker(options);
		expect((await readMarker(dir)).cliLinkFirstLaunch).toBe("skip");
		expect(await cliLinkFirstLaunchPending(dir)).toBe(false);

		await writeFile(path.join(dir, APP_STATE_FILE_NAME), "{");
		await writeAppStateMarker(options);
		expect((await readMarker(dir)).cliLinkFirstLaunch).toBe("skip");
		expect(await cliLinkFirstLaunchPending(dir)).toBe(false);
	});

	it("keeps the first run prompt seen across later launch writes", async () => {
		const options = { stateDir: dir, appPath: "/AO.app", version: "1", now: () => new Date() };
		await writeAppStateMarker(options);
		expect(await readFirstRunProjectPrompt(dir)).toBe("pending");
		await markFirstRunProjectPromptSeen(dir);
		await markFirstRunProjectPromptSeen(dir);
		await writeAppStateMarker(options);
		expect(await readFirstRunProjectPrompt(dir)).toBe("seen");
	});

	it("reserves exposure once across concurrent requests and later launches", async () => {
		const options = { stateDir: dir, appPath: "/AO.app", version: "1", now: () => new Date() };
		await writeAppStateMarker(options);
		const claims = await Promise.all([claimFirstRunExperimentExposure(dir), claimFirstRunExperimentExposure(dir)]);
		expect(claims.filter(Boolean)).toHaveLength(1);
		await writeAppStateMarker(options);
		expect(await claimFirstRunExperimentExposure(dir)).toBe(false);
		expect(await readFirstRunProjectPrompt(dir)).toBe("pending");
	});

	it("treats a marker from an older build as an existing user", async () => {
		await writeFile(path.join(dir, APP_STATE_FILE_NAME), JSON.stringify({ schemaVersion: 2, installedAt: "2025-01-01T00:00:00Z" }));
		await writeAppStateMarker({ stateDir: dir, appPath: "/AO.app", version: "1", now: () => new Date() });
		expect(await readFirstRunProjectPrompt(dir)).toBe("seen");
	});

	it("records the current build's restart protocol without preserving a newer build's capability", async () => {
		const options = { stateDir: dir, appPath: "/Applications/AO.app", version: "1.2.3", now: () => new Date() };
		await writeAppStateMarker({ ...options, updateRestartProtocol: 1 });
		expect((await readMarker(dir)).updateRestartProtocol).toBe(1);
		// An older marker writer reconstructs the object and drops unknown fields.
		await writeAppStateMarker(options);
		expect((await readMarker(dir)).updateRestartProtocol).toBeUndefined();
	});

	it("second write PRESERVES installedAt/installSource and updates appPath/version/lastReconciledAt", async () => {
		await writeAppStateMarker({
			stateDir: dir,
			appPath: "/tmp/staging/Agent Orchestrator.app",
			version: "0.0.0",
			installedVia: "npm-bootstrap",
			now: () => new Date("2026-06-26T10:00:00.000Z"),
		});

		// Second launch: app relocated, version bumped, different install arg.
		await writeAppStateMarker({
			stateDir: dir,
			appPath: "/Applications/Agent Orchestrator.app",
			version: "1.2.3",
			installedVia: "github",
			now: () => new Date("2026-06-26T11:30:00.000Z"),
		});

		const m = await readMarker(dir);
		// Preserved from first creation.
		expect(m.installedAt).toBe("2026-06-26T10:00:00.000Z");
		expect(m.installSource).toBe("npm-bootstrap");
		// Refreshed.
		expect(m.appPath).toBe("/Applications/Agent Orchestrator.app");
		expect(m.version).toBe("1.2.3");
		expect(m.lastReconciledAt).toBe("2026-06-26T11:30:00.000Z");
	});

	it("written JSON keys exactly match the Go reader struct", async () => {
		await writeAppStateMarker({
			stateDir: dir,
			appPath: "/Applications/Agent Orchestrator.app",
			version: "0.0.0",
			installedVia: "npm-bootstrap",
			now: () => new Date("2026-06-26T10:00:00.000Z"),
		});

		const raw = await readFile(path.join(dir, APP_STATE_FILE_NAME), "utf8");
		const keys = Object.keys(JSON.parse(raw) as Record<string, unknown>);
		expect(keys.sort()).toEqual([...GO_READER_KEYS, "firstRunProjectPrompt", "cliLinkFirstLaunch"].sort());
		// Trailing newline, mirroring runfile.Write.
		expect(raw.endsWith("}\n")).toBe(true);
	});

	it("installedVia undefined => installSource 'unknown'", async () => {
		await writeAppStateMarker({
			stateDir: dir,
			appPath: "/Applications/Agent Orchestrator.app",
			version: "0.0.0",
			now: () => new Date("2026-06-26T10:00:00.000Z"),
		});

		const m = await readMarker(dir);
		expect(m.installSource).toBe("unknown");
	});

	it("carries keys owned by other writers through a launch write", async () => {
		const options = { stateDir: dir, appPath: "/Applications/AO.app", version: "1.2.3", now: () => new Date() };
		await writeAppStateMarker(options);
		const file = path.join(dir, APP_STATE_FILE_NAME);
		await writeFile(file, JSON.stringify({ ...(await readMarker(dir)), acq_channel_self_reported: "x" }));
		await writeAppStateMarker({ ...options, version: "1.2.4" });
		const m = await readMarker(dir);
		expect(m.acq_channel_self_reported).toBe("x");
		expect(m.version).toBe("1.2.4");
	});

	it("records a detected installer on first creation, and installedVia wins over it", async () => {
		const options = { appPath: "/Applications/AO.app", version: "1.2.3", now: () => new Date() };
		await writeAppStateMarker({ ...options, stateDir: dir, detectedInstallSource: "dmg" });
		expect((await readMarker(dir)).installSource).toBe("dmg");

		const viaDir = await mkdtemp(path.join(os.tmpdir(), "ao-app-state-via-"));
		try {
			await writeAppStateMarker({ ...options, stateDir: viaDir, installedVia: "npm-bootstrap", detectedInstallSource: "dmg" });
			expect((await readMarker(viaDir)).installSource).toBe("npm-bootstrap");
			// Sticky: a later launch with a detected format keeps the recorded source.
			await writeAppStateMarker({ ...options, stateDir: viaDir, detectedInstallSource: "dmg" });
			expect((await readMarker(viaDir)).installSource).toBe("npm-bootstrap");
		} finally {
			await rm(viaDir, { recursive: true, force: true });
		}
	});

	it("records a Homebrew cask install as brew-cask even when opened with --installed-via=npm-bootstrap", async () => {
		const options = { appPath: "/Applications/AO.app", version: "1.2.3", now: () => new Date() };
		// First launch through `ao start` (or the frozen npm ao) on a cask install.
		await writeAppStateMarker({ ...options, stateDir: dir, installedVia: "npm-bootstrap", detectedInstallSource: "brew-cask" });
		expect((await readMarker(dir)).installSource).toBe("brew-cask");

		// A marker an older build already wrote as npm-bootstrap is corrected.
		const oldDir = await mkdtemp(path.join(os.tmpdir(), "ao-app-state-cask-"));
		try {
			await writeAppStateMarker({ ...options, stateDir: oldDir, installedVia: "npm-bootstrap", detectedInstallSource: "dmg" });
			expect((await readMarker(oldDir)).installSource).toBe("npm-bootstrap");
			await writeAppStateMarker({ ...options, stateDir: oldDir, detectedInstallSource: "brew-cask" });
			expect((await readMarker(oldDir)).installSource).toBe("brew-cask");
		} finally {
			await rm(oldDir, { recursive: true, force: true });
		}
	});

	it("refines a recorded 'unknown' with a detected installer", async () => {
		const options = { stateDir: dir, appPath: "/Applications/AO.app", version: "1.2.3", now: () => new Date() };
		await writeAppStateMarker(options);
		expect((await readMarker(dir)).installSource).toBe("unknown");
		await writeAppStateMarker({ ...options, detectedInstallSource: null });
		expect((await readMarker(dir)).installSource).toBe("unknown");
		await writeAppStateMarker({ ...options, detectedInstallSource: "appimage" });
		expect((await readMarker(dir)).installSource).toBe("appimage");
	});

	it("atomic write leaves no temp file behind", async () => {
		await writeAppStateMarker({
			stateDir: dir,
			appPath: "/Applications/Agent Orchestrator.app",
			version: "0.0.0",
			installedVia: "npm-bootstrap",
			now: () => new Date("2026-06-26T10:00:00.000Z"),
		});

		const entries = await readdir(dir);
		expect(entries).toEqual([APP_STATE_FILE_NAME]);
		expect(entries.some((e) => e.startsWith(".app-state-"))).toBe(false);
	});

	it("creates the state dir when it does not exist", async () => {
		const nested = path.join(dir, "does", "not", "exist");
		await writeAppStateMarker({
			stateDir: nested,
			appPath: "/Applications/Agent Orchestrator.app",
			version: "0.0.0",
			now: () => new Date("2026-06-26T10:00:00.000Z"),
		});

		const m = await readMarker(nested);
		expect(m.appPath).toBe("/Applications/Agent Orchestrator.app");
	});
});

// ---- migration marker tests (B1) ----

const fixedNow = () => new Date("2026-06-26T10:00:00.000Z");

describe("migration marker", () => {
	const dirs: string[] = [];
	async function tmp() {
		const dir = await mkdtemp(path.join(os.tmpdir(), "ao-appstate-"));
		dirs.push(dir);
		return dir;
	}

	afterEach(async () => {
		await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
	});

	it("readMigrationState defaults to pending when the file is absent", async () => {
		expect(await readMigrationState(await tmp())).toEqual({ status: "pending" });
	});

	it("readMigrationState defaults to pending when the file is corrupt", async () => {
		const dir = await tmp();
		await writeFile(path.join(dir, APP_STATE_FILE_NAME), "{ not valid json", "utf8");
		expect(await readMigrationState(dir)).toEqual({ status: "pending" });
	});

	it("updateMigration persists status without an existing marker", async () => {
		const dir = await tmp();
		await updateMigration({ stateDir: dir, migration: { status: "declined" }, now: fixedNow });
		expect((await readMigrationState(dir)).status).toBe("declined");
	});

	it("a launch write preserves an existing migration block", async () => {
		const dir = await tmp();
		await updateMigration({ stateDir: dir, migration: { status: "completed" }, now: fixedNow });
		await writeAppStateMarker({ stateDir: dir, appPath: "/A.app", version: "1.2.3", now: fixedNow });
		const raw = JSON.parse(await readFile(path.join(dir, APP_STATE_FILE_NAME), "utf8"));
		expect(raw.schemaVersion).toBe(2);
		expect(raw.appPath).toBe("/A.app");
		expect(raw.migration.status).toBe("completed");
	});

	it("updateMigration does not clobber launch fields", async () => {
		const dir = await tmp();
		await writeAppStateMarker({ stateDir: dir, appPath: "/A.app", version: "1.2.3", now: fixedNow });
		await updateMigration({ stateDir: dir, migration: { status: "failed", error: "x" }, now: fixedNow });
		const raw = JSON.parse(await readFile(path.join(dir, APP_STATE_FILE_NAME), "utf8"));
		expect(raw.appPath).toBe("/A.app");
		expect(raw.migration).toEqual({ status: "failed", error: "x" });
	});
});

describe("readFirstRunLaunchSync", () => {
	let dir: string;
	let dataDir: string;

	beforeEach(async () => {
		dir = await mkdtemp(path.join(os.tmpdir(), "ao-first-run-launch-"));
		dataDir = path.join(dir, "data");
		await mkdir(dataDir);
	});

	afterEach(async () => {
		await rm(dir, { recursive: true, force: true });
	});

	it("is a first run with no marker and no daemon data", () => {
		expect(readFirstRunLaunchSync(dir, dataDir)).toBe(true);
	});

	it("is not a first run with no marker when the daemon already has data", async () => {
		await writeFile(path.join(dataDir, "ao.db"), "");
		expect(readFirstRunLaunchSync(dir, dataDir)).toBe(false);
	});

	it("follows a marker's first-run flag", async () => {
		await writeFile(path.join(dir, APP_STATE_FILE_NAME), JSON.stringify({ firstRunProjectPrompt: "pending" }));
		await writeFile(path.join(dataDir, "ao.db"), "");
		expect(readFirstRunLaunchSync(dir, dataDir)).toBe(true);
		await writeFile(path.join(dir, APP_STATE_FILE_NAME), JSON.stringify({ firstRunProjectPrompt: "seen" }));
		expect(readFirstRunLaunchSync(dir, dataDir)).toBe(false);
		await writeFile(path.join(dir, APP_STATE_FILE_NAME), JSON.stringify({ version: "1.0.0" }));
		expect(readFirstRunLaunchSync(dir, dataDir)).toBe(false);
	});

	it("is not a first run when the marker cannot be read", async () => {
		await writeFile(path.join(dir, APP_STATE_FILE_NAME), "{not json");
		expect(readFirstRunLaunchSync(dir, dataDir)).toBe(false);
	});
});
