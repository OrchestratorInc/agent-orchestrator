import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { type InstallSource, resolveInstallSource } from "../shared/install-environment";

/**
 * The marker the desktop app writes under ~/.ao on every launch (spec §5).
 * It is the fast-path hint `ao start` reads to locate the installed bundle.
 * The Go reader is backend/internal/cli/start.go `appState`; the JSON keys
 * below MUST match its struct tags exactly (camelCase).
 */

export type MigrationStatus = "pending" | "completed" | "declined" | "failed";

export interface MigrationState {
	status: MigrationStatus;
	lastAttemptAt?: string;
	completedAt?: string;
	report?: { projectsImported: number; projectsSkipped: number };
	error?: string;
}

export interface AppStateMarker {
	/** Newer builds acknowledge their mounted shell to the restart helper. */
	updateRestartProtocol?: 1;
	schemaVersion: number;
	appPath: string;
	version: string;
	installedAt: string;
	lastReconciledAt: string;
	/** See INSTALL_SOURCES in shared/install-environment.ts. */
	installSource: string;
	migration?: MigrationState;
	firstRunProjectPrompt?: "pending" | "seen";
	cliLinkFirstLaunch?: "eligible" | "skip";
	/**
	 * Keys this writer does not own (for example the onboarding answer
	 * acq_channel_self_reported) are carried through every launch write.
	 */
	[key: string]: unknown;
}

/** Current marker format version (spec §5, schemaVersion field). */
const SCHEMA_VERSION = 2;

/** File name of the marker under the ~/.ao state dir. */
export const APP_STATE_FILE_NAME = "app-state.json";

const CLI_LINK_FIRST_LAUNCH_FILE = "cli-link-first-launch";

export interface WriteAppStateOptions {
	updateRestartProtocol?: 1;
	/** Directory the marker lives in (dirname of running.json, i.e. ~/.ao). */
	stateDir: string;
	/** Bundle path as of this launch (the macOS .app, or the platform exe). */
	appPath: string;
	/** app.getVersion(). */
	version: string;
	/**
	 * How the app was installed, captured ONLY on first marker creation from
	 * `ao start`'s --installed-via arg. Subsequent launches preserve the value
	 * already on disk. Defaults to "unknown" when absent on first creation.
	 */
	installedVia?: string;
	/**
	 * Installer format detected from the running bundle. Recorded on first
	 * creation when --installed-via is absent, and refines an "unknown" left by
	 * a build that could not detect it.
	 */
	detectedInstallSource?: InstallSource | null;
	/** Injectable clock so tests can assert deterministic timestamps. */
	now: () => Date;
}

/**
 * Read a marker already on disk, tolerating a missing/garbage file. Returns
 * null when the file is absent or unparseable so the caller treats this as a
 * first creation (self-healing, spec §5 "self-healing a stale/missing marker").
 */
async function readExisting(file: string): Promise<AppStateMarker | null> {
	let raw: string;
	try {
		raw = await readFile(file, "utf8");
	} catch {
		return null;
	}
	try {
		return JSON.parse(raw) as AppStateMarker;
	} catch {
		return null;
	}
}

/**
 * Atomic write: temp file in the same dir, then rename. Mirrors the daemon's
 * proven atomic write (backend/internal/runfile/runfile.go Write) so a
 * concurrent `ao start` reader never observes a partial file.
 */
async function atomicWriteMarker(stateDir: string, marker: AppStateMarker): Promise<void> {
	await mkdir(stateDir, { recursive: true, mode: 0o750 });
	const file = path.join(stateDir, APP_STATE_FILE_NAME);
	const data = `${JSON.stringify(marker, null, 2)}\n`;
	const tmp = path.join(stateDir, `.app-state-${process.pid}-${Date.now()}.json`);
	await writeFile(tmp, data, { mode: 0o600 });
	await rename(tmp, file);
}

/**
 * Write ~/.ao/app-state.json. The app is the SOLE writer (invariant 3) and
 * writes on every launch. Mirrors the daemon's proven atomic write
 * (backend/internal/runfile/runfile.go Write): a temp file in the same dir
 * then an atomic rename, so a concurrent `ao start` reader never observes a
 * partial file.
 *
 * On first creation, installedAt and installSource are captured and then
 * preserved across all later launches; appPath, version, and lastReconciledAt
 * are refreshed every launch (spec §5 field table).
 *
 * An existing `migration` block is preserved unchanged so a launch write does
 * not erase a prior decision recorded by updateMigration.
 */
export async function writeAppStateMarker(opts: WriteAppStateOptions): Promise<void> {
	const file = path.join(opts.stateDir, APP_STATE_FILE_NAME);
	const existing = await readExisting(file);
	const nowIso = opts.now().toISOString();
	// Keys owned by other writers (and future fields) survive the launch write.
	// updateRestartProtocol is this build's own capability, so a downgrade
	// must not inherit a newer build's claim.
	const { updateRestartProtocol: _previousProtocol, ...carried } =
		existing && typeof existing === "object" && !Array.isArray(existing) ? existing : ({} as Partial<AppStateMarker>);

	const marker: AppStateMarker = {
		...carried,
		schemaVersion: SCHEMA_VERSION,
		...(opts.updateRestartProtocol ? { updateRestartProtocol: opts.updateRestartProtocol } : {}),
		appPath: opts.appPath,
		version: opts.version,
		// Set once on first creation; preserve thereafter.
		installedAt: existing?.installedAt ?? nowIso,
		// Refreshed on every launch that touches the marker.
		lastReconciledAt: nowIso,
		installSource: resolveInstallSource(existing?.installSource, opts.installedVia, opts.detectedInstallSource ?? null),
		// Preserve a migration block written before this launch write.
		...(existing?.migration !== undefined ? { migration: existing.migration } : {}),
		firstRunProjectPrompt: existing?.firstRunProjectPrompt ?? (existing ? "seen" : "pending"),
		cliLinkFirstLaunch: existing?.cliLinkFirstLaunch ?? (existing || existsSync(file) ? "skip" : "eligible"),
	};

	await atomicWriteMarker(opts.stateDir, marker);
}

export interface UpdateMigrationOptions {
	stateDir: string;
	migration: MigrationState;
	now: () => Date;
}

// updateMigration sets ONLY the migration block, preserving every launch-written
// field already on disk. Used by the app's IPC setter. Atomic like the launch write.
export async function updateMigration(opts: UpdateMigrationOptions): Promise<void> {
	const file = path.join(opts.stateDir, APP_STATE_FILE_NAME);
	const existing = await readExisting(file);
	const nowIso = opts.now().toISOString();
	const marker: AppStateMarker = existing
		? { ...existing, migration: opts.migration }
		: {
				schemaVersion: SCHEMA_VERSION,
				appPath: "",
				version: "",
				installedAt: nowIso,
				lastReconciledAt: nowIso,
				installSource: "unknown",
				migration: opts.migration,
			};
	await atomicWriteMarker(opts.stateDir, marker);
}

// readMigrationState returns the marker's migration block, defaulting to pending
// when the file is absent or unparseable (self-healing, like the rest of the reader).
export async function readMigrationState(stateDir: string): Promise<MigrationState> {
	const existing = await readExisting(path.join(stateDir, APP_STATE_FILE_NAME));
	return existing?.migration ?? { status: "pending" };
}

export async function readFirstRunProjectPrompt(stateDir: string): Promise<"pending" | "seen"> {
	const existing = await readExisting(path.join(stateDir, APP_STATE_FILE_NAME));
	return existing?.firstRunProjectPrompt === "pending" ? "pending" : "seen";
}

/**
 * Whether this launch opens straight onto first-run onboarding, read before
 * the launch rewrites the marker or the daemon creates its database. With no
 * marker the app has never run, and only a machine with no daemon data (no
 * ao.db, which `ao` used from a terminal would have made) counts. A pending
 * marker means an earlier launch saw no projects, or it would have been
 * marked seen. Anything unreadable is not a first run: the startup screen
 * shows and onboarding opens once the project list is known, as before.
 */
export function readFirstRunLaunchSync(stateDir: string, dataDir: string): boolean {
	let raw: string;
	try {
		raw = readFileSync(path.join(stateDir, APP_STATE_FILE_NAME), "utf8");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") return false;
		return !existsSync(path.join(dataDir, "ao.db"));
	}
	try {
		return (JSON.parse(raw) as Partial<AppStateMarker> | null)?.firstRunProjectPrompt === "pending";
	} catch {
		return false;
	}
}

/** Atomic install reservation, independent of renderer remounts and telemetry consent. */
export async function claimFirstRunExperimentExposure(stateDir: string): Promise<boolean> {
	return claimOnce(path.join(stateDir, "first-run-project-experiment-exposed"));
}

export async function cliLinkFirstLaunchPending(stateDir: string): Promise<boolean> {
	const existing = await readExisting(path.join(stateDir, APP_STATE_FILE_NAME));
	return existing?.cliLinkFirstLaunch === "eligible" && !existsSync(path.join(stateDir, CLI_LINK_FIRST_LAUNCH_FILE));
}

export async function spendCliLinkFirstLaunch(stateDir: string): Promise<void> {
	await claimOnce(path.join(stateDir, CLI_LINK_FIRST_LAUNCH_FILE));
}

async function claimOnce(file: string): Promise<boolean> {
	try {
		await writeFile(file, "1\n", { mode: 0o600, flag: "wx" });
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
		throw error;
	}
}

export async function markFirstRunProjectPromptSeen(stateDir: string): Promise<void> {
	const existing = await readExisting(path.join(stateDir, APP_STATE_FILE_NAME));
	if (!existing) throw new Error("App state marker is unavailable");
	if (existing.firstRunProjectPrompt === "seen") return;
	await atomicWriteMarker(stateDir, { ...existing, firstRunProjectPrompt: "seen" });
}
