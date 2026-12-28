// Why a daemon process exited, read from the tail of its own output. The daemon
// prints its fatal error as the last line of stderr before exiting, and a Go
// panic prints "panic:" ahead of the stack. Telemetry gets only this fixed
// reason, never the output itself, which can hold local paths.
export const DAEMON_EXIT_REASONS = [
	"already_running",
	"data_dir_locked",
	"schema_newer",
	"update_copy_failed",
	"store_open_failed",
	"run_file_unreadable",
	"working_dir_failed",
	"port_in_use",
	"disk_full",
	"permission_denied",
	"panic",
	"crashed",
	"unknown",
] as const;

export type DaemonExitReason = (typeof DAEMON_EXIT_REASONS)[number];

// The daemon's exit code for "another AO process holds the data dir" (cli.exitDataDirLocked).
const EXIT_DATA_DIR_LOCKED = 75;

// The daemon's exit code for "a newer AO already migrated the database" (cli.exitSchemaNewer).
const EXIT_SCHEMA_NEWER = 65;

// Windows NTSTATUS codes for a process the OS ended on an unhandled native
// exception. Node reports them as unsigned 32-bit exit codes (0xC0000005 is
// 3221225477). STATUS_CONTROL_C_EXIT (0xC000013A) is a console close, not a crash.
const WINDOWS_CRASH_CODES = new Set([
	0xC0000005, // access violation
	0xC000001D, // illegal instruction
	0xC0000094, // integer divide by zero
	0xC00000FD, // stack overflow
	0xC0000374, // heap corruption
	0xC0000409, // stack buffer overrun or fail-fast
	0xC0000420, // assertion failure
]);

// Checked in order against the last line of output; the first match wins.
const LAST_LINE_REASONS: readonly [RegExp, DaemonExitReason][] = [
	[/daemon already running/i, "already_running"],
	[/data dir is in use by another/i, "data_dir_locked"],
	[/could not save a copy of the database before updating it/i, "update_copy_failed"],
	[/no space left on device|disk full|not enough space on the disk/i, "disk_full"],
	[/address already in use|only one usage of each socket address/i, "port_in_use"],
	[/open store:|database disk image is malformed|database is locked|sqlite/i, "store_open_failed"],
	[/inspect run-file/i, "run_file_unreadable"],
	[/daemon working directory/i, "working_dir_failed"],
	[/permission denied|access is denied|operation not permitted/i, "permission_denied"],
];

/** The reason a daemon exited, from its exit code and the output it left. */
export function daemonExitReason(output: string | undefined, exitCode: number | null | undefined): DaemonExitReason {
	if (exitCode === EXIT_DATA_DIR_LOCKED) return "data_dir_locked";
	if (exitCode === EXIT_SCHEMA_NEWER) return "schema_newer";
	const text = output ?? "";
	if (/(?:^|\n)(?:panic: |fatal error: )/.test(text)) return "panic";
	// Go exits 2 on a fatal error, whose goroutine dump can push the header out of the kept tail.
	if (exitCode === 2 && /(?:^|\n)goroutine \d+ \[/.test(text)) return "panic";
	// A signed reading of the same code (-1073741819) maps to the same value.
	if (typeof exitCode === "number" && Number.isSafeInteger(exitCode) && WINDOWS_CRASH_CODES.has(exitCode >>> 0)) return "crashed";
	// Only the last line: earlier lines are routine logs, and a warning that
	// mentions a path or permission is not why the process stopped.
	const lastLine = text.trimEnd().split(/\r?\n/).at(-1) ?? "";
	for (const [pattern, reason] of LAST_LINE_REASONS) {
		if (pattern.test(lastLine)) return reason;
	}
	return "unknown";
}
