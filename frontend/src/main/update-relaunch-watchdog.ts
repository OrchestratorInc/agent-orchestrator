import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

// Linux AppImage relaunch safety net.
//
// electron-updater's AppImage install is not atomic: it unlinks the running
// AppImage, moves the new one into place, and then spawns the replacement
// detached. If that spawn fails (missing FUSE, a corrupt download, a bad mount)
// the old process still quits and nothing restarts: the app is simply gone. On
// macOS the native ShipIt helper owns this handoff and its own watchdog; Linux
// has no equivalent, so AO has to watch its own relaunch.
//
// This module arms a tiny detached /bin/sh watchdog before quitAndInstall. The
// watchdog waits for the old Electron process to exit, then waits for the new
// process to write an acknowledgement at boot. If none appears it re-executes
// the installed AppImage once (the app's single-instance lock prevents a
// duplicate window), and if that also fails it records a one-shot failure for
// the next manual launch to surface.
//
// All state lives under <stateDir>/update-restart beside the existing relaunch
// marker. Files are small and boot/quit-critical, so read/write synchronously:
// there is no turn to interleave with a process that is about to exit.

const WATCHDOG_DIR = "update-restart";
const PENDING_FILE = "relaunch-watchdog.json";
const ACK_FILE = "relaunch-ack.json";
const FAILURE_FILE = "relaunch-failure.json";
const IMAGE_FILE = "relaunch-image";
const ATTEMPTED_FILE = "relaunch-attempted";
const CANCEL_FILE = "relaunch-cancel";
const RELAUNCH_FLAG_FILE = "relaunch-flag.json";
const STAGED_UPDATE_FILE = "staged-update.json";

const DEFAULT_OLD_EXIT_POLLS = 240;
const DEFAULT_ACK_POLLS = 60;
const DEFAULT_RELAUNCH_POLLS = 240;

export type RelaunchWatchdogRecord = {
	version: string;
	appImage: string;
	oldPid: number;
	startedAt: number;
};

export type UpdateRelaunchFailure = {
	version: string;
};

type WatchdogSpawn = (
	command: string,
	args: readonly string[],
	options: SpawnOptions,
) => ChildProcess;

type ArmOptions = {
	stateDir: string;
	version: string;
	appImage: string;
	oldPid?: number;
	now?: number;
	spawnProcess?: WatchdogSpawn;
	oldExitPolls?: number;
	ackPolls?: number;
	relaunchPolls?: number;
};

function updateRestartDir(stateDir: string): string {
	return path.join(stateDir, WATCHDOG_DIR);
}

export function watchdogImageFilePath(stateDir: string): string {
	return path.join(updateRestartDir(stateDir), IMAGE_FILE);
}

function fileInUpdateRestart(stateDir: string, name: string): string {
	return path.join(updateRestartDir(stateDir), name);
}

function atomicWrite(file: string, contents: string): void {
	const temporary = `${file}.${randomUUID()}.tmp`;
	writeFileSync(temporary, contents, { mode: 0o600 });
	renameSync(temporary, file);
}

function removeWatchdogArtifacts(stateDir: string): void {
	for (const name of [
		PENDING_FILE,
		ACK_FILE,
		FAILURE_FILE,
		IMAGE_FILE,
		ATTEMPTED_FILE,
		CANCEL_FILE,
	]) {
		rmSync(fileInUpdateRestart(stateDir, name), { force: true });
	}
}

function readWatchdogRecord(stateDir: string): RelaunchWatchdogRecord | undefined {
	let raw: unknown;
	try {
		raw = JSON.parse(readFileSync(fileInUpdateRestart(stateDir, PENDING_FILE), "utf8"));
	} catch {
		return undefined;
	}
	if (typeof raw !== "object" || raw === null) return undefined;
	const record = raw as Partial<RelaunchWatchdogRecord>;
	if (
		typeof record.version !== "string" ||
		typeof record.appImage !== "string" ||
		typeof record.oldPid !== "number" ||
		!Number.isInteger(record.oldPid) ||
		record.oldPid <= 0 ||
		typeof record.startedAt !== "number" ||
		!Number.isFinite(record.startedAt)
	) {
		return undefined;
	}
	return record as RelaunchWatchdogRecord;
}

/**
 * Record the destination electron-updater actually installed to. The installer
 * renames the AppImage when the running basename carries a version, so the
 * post-install path is not always process.env.APPIMAGE. Must be synchronous:
 * electron-updater emits this during the same tick as quitAndInstall.
 */
export function recordLinuxRelaunchDestination(
	imageFile: string,
	destination: string,
): void {
	try {
		atomicWrite(imageFile, destination);
	} catch {
		// Best effort. The watchdog falls back to the original APPIMAGE path.
	}
}

/**
 * POSIX sh watchdog. Avoids shell `${...}` expansions so it can live in a
 * TypeScript template literal unchanged. Positional args:
 *   1 old pid, 2 ack, 3 failure, 4 pending, 5 image file, 6 fallback image,
 *   7 attempted marker, 8 cancel marker, 9 version.
 */
export const LINUX_RELAUNCH_WATCHDOG_SCRIPT = `
old_pid="$1"
ack="$2"
failure="$3"
pending="$4"
image_file="$5"
fallback_image="$6"
attempted="$7"
cancel="$8"
version="$9"

old_polls="$AO_WATCHDOG_OLD_POLLS"
[ -n "$old_polls" ] || old_polls=${DEFAULT_OLD_EXIT_POLLS}
ack_polls="$AO_WATCHDOG_ACK_POLLS"
[ -n "$ack_polls" ] || ack_polls=${DEFAULT_ACK_POLLS}
relaunch_polls="$AO_WATCHDOG_RELAUNCH_POLLS"
[ -n "$relaunch_polls" ] || relaunch_polls="$ack_polls"

wait_for_exit() {
	i=0
	while kill -0 "$old_pid" 2>/dev/null; do
		[ -f "$cancel" ] && exit 0
		i=$((i+1))
		[ "$i" -ge "$old_polls" ] && return 0
		sleep 0.5
	done
}

wait_for_ack() {
	limit="$1"
	i=0
	while [ "$i" -lt "$limit" ]; do
		[ -f "$cancel" ] && exit 0
		[ -f "$ack" ] && return 0
		i=$((i+1))
		sleep 0.5
	done
	return 1
}

wait_for_exit

# The old process never exited, so no install happened. Stay out of the way.
kill -0 "$old_pid" 2>/dev/null && exit 0

target="$fallback_image"
[ -s "$image_file" ] && target="$(cat "$image_file")"

if wait_for_ack "$ack_polls"; then
	rm -f "$ack" "$pending" "$failure" "$attempted"
	exit 0
fi

# One bounded retry. The app's single-instance lock turns a duplicate launch
# into an immediate exit rather than a second window.
if [ ! -f "$attempted" ]; then
	: > "$attempted"
	APPIMAGE_SILENT_INSTALL=true "$target" >/dev/null 2>&1 &
	if wait_for_ack "$relaunch_polls"; then
		rm -f "$ack" "$pending" "$failure" "$attempted"
		exit 0
	fi
fi

printf '%s\\n' "$version" > "$failure"
rm -f "$pending" "$attempted"
exit 1
`;

/** Arm the detached watchdog. Returns true when it was started. */
export function armLinuxRelaunchWatchdog(options: ArmOptions): boolean {
	if (process.platform !== "linux") return false;
	const dir = updateRestartDir(options.stateDir);
	try {
		mkdirSync(dir, { recursive: true, mode: 0o700 });
	} catch {
		return false;
	}
	// A stale acknowledgement from an earlier attempt must never make this one
	// look successful.
	try {
		removeWatchdogArtifacts(options.stateDir);
	} catch {
		// A stale, non-removable marker must not block the install. Report a
		// failed arm so the caller falls back to the writable preflight only.
		return false;
	}
	const record: RelaunchWatchdogRecord = {
		version: options.version,
		appImage: options.appImage,
		oldPid: options.oldPid ?? process.pid,
		startedAt: options.now ?? Date.now(),
	};
	try {
		atomicWrite(
			fileInUpdateRestart(options.stateDir, PENDING_FILE),
			`${JSON.stringify(record)}\n`,
		);
	} catch {
		return false;
	}
	try {
		const child = (options.spawnProcess ?? spawn)(
			"/bin/sh",
			[
				"-c",
				LINUX_RELAUNCH_WATCHDOG_SCRIPT,
				"ao-update-watchdog",
				String(record.oldPid),
				fileInUpdateRestart(options.stateDir, ACK_FILE),
				fileInUpdateRestart(options.stateDir, FAILURE_FILE),
				fileInUpdateRestart(options.stateDir, PENDING_FILE),
				fileInUpdateRestart(options.stateDir, IMAGE_FILE),
				options.appImage,
				fileInUpdateRestart(options.stateDir, ATTEMPTED_FILE),
				fileInUpdateRestart(options.stateDir, CANCEL_FILE),
				options.version,
			],
			{
				detached: true,
				stdio: "ignore",
				env: {
					...process.env,
					AO_WATCHDOG_OLD_POLLS: String(options.oldExitPolls ?? DEFAULT_OLD_EXIT_POLLS),
					AO_WATCHDOG_ACK_POLLS: String(options.ackPolls ?? DEFAULT_ACK_POLLS),
					AO_WATCHDOG_RELAUNCH_POLLS: String(options.relaunchPolls ?? DEFAULT_RELAUNCH_POLLS),
				},
			},
		);
		child.on("error", () => {
			rmSync(fileInUpdateRestart(options.stateDir, PENDING_FILE), { force: true });
		});
		child.unref();
		return true;
	} catch {
		rmSync(fileInUpdateRestart(options.stateDir, PENDING_FILE), { force: true });
		return false;
	}
}

/**
 * Cancel a watchdog that was armed but whose install did not actually quit.
 * Writing the cancel marker lets the script exit even while it is polling.
 */
export function cancelLinuxRelaunchWatchdog(stateDir: string): void {
	try {
		mkdirSync(updateRestartDir(stateDir), { recursive: true, mode: 0o700 });
		writeFileSync(fileInUpdateRestart(stateDir, CANCEL_FILE), "cancel\n", {
			mode: 0o600,
		});
	} catch {
		// Best effort: the install did not start, so a leftover script only idles.
	}
	for (const name of [
		PENDING_FILE,
		ACK_FILE,
		FAILURE_FILE,
		IMAGE_FILE,
		ATTEMPTED_FILE,
	]) {
		rmSync(fileInUpdateRestart(stateDir, name), { force: true });
	}
}

/**
 * Acknowledge that this boot is the updated build the watchdog is waiting for.
 * Only true when a pending record for the same version exists, so an ordinary
 * launch never clears another run's watchdog.
 */
export function acknowledgeUpdateRelaunch(options: {
	stateDir: string;
	version: string;
}): boolean {
	const record = readWatchdogRecord(options.stateDir);
	if (!record || record.version !== options.version) return false;
	removeWatchdogArtifacts(options.stateDir);
	try {
		atomicWrite(
			fileInUpdateRestart(options.stateDir, ACK_FILE),
			`${options.version}\n`,
		);
	} catch {
		return false;
	}
	return true;
}

/**
 * Read and clear the one-shot failure left by a watchdog whose replacement
 * never started. Also drops the stale relaunch marker and staged provenance so
 * the failed attempt cannot make the next launch look like a pending update.
 */
export function consumeUpdateRelaunchFailure(
	stateDir: string,
): UpdateRelaunchFailure | undefined {
	let raw: string;
	try {
		raw = readFileSync(
			fileInUpdateRestart(stateDir, FAILURE_FILE),
			"utf8",
		);
	} catch {
		return undefined;
	}
	removeWatchdogArtifacts(stateDir);
	rmSync(fileInUpdateRestart(stateDir, RELAUNCH_FLAG_FILE), { force: true });
	rmSync(path.join(stateDir, STAGED_UPDATE_FILE), { force: true });
	return { version: raw.trim() };
}
