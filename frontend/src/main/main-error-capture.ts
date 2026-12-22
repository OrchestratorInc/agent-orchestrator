import type { DaemonFailureCode, DaemonStatus } from "../shared/daemon-status";
import type { IpcMain, IpcMainInvokeEvent } from "electron";

export const MAIN_ERROR_CATEGORIES = ["daemon", "update", "ipc", "window", "acp_runtime", "side_chat"] as const;
export type MainErrorCategory = (typeof MAIN_ERROR_CATEGORIES)[number];

export const MAIN_ERROR_REASONS = [
	// daemon
	"binary_missing", "spawn_failed", "exited", "port_unconfirmed", "identity_mismatch", "datadir_unwritable",
	// update
	"check", "download", "stage", "restart_prep", "install", "return",
	// ipc
	"handler",
	// window
	"unresponsive", "did_fail_load",
	// acp_runtime
	"rebuild",
	"recovery",
] as const;
export type MainErrorReason = (typeof MAIN_ERROR_REASONS)[number];

export type MainErrorCapture = {
	category: MainErrorCategory;
	reason: MainErrorReason;
	// The transport extracts the error type and a scrubbed message.
	error?: unknown;
	// A short fixed detail such as "signal:SIGKILL" or "code:1". Exit codes allow
	// ten digits for Windows NTSTATUS codes such as 3221225477 (0xC0000005).
	detail?: string;
	callSite?: string;
};

const CATEGORIES = new Set<string>(MAIN_ERROR_CATEGORIES);
const REASONS = new Set<string>(MAIN_ERROR_REASONS);
const SAFE_DETAIL = /^(?:signal:SIG[A-Z0-9]{1,10}|code:-?\d{1,10}(?::[a-z_]{1,32})?|channel:[a-z][A-Za-z0-9:_-]{0,63}|kind:[a-z-]{1,24})$/;
export class ExpectedIpcError extends Error {
	readonly code: string = "EXPECTED_IPC_ERROR";
}

export function isSafeMainErrorDetail(value: unknown): value is string {
	return typeof value === "string" && SAFE_DETAIL.test(value);
}

export function sanitizeMainErrorCapture(capture: MainErrorCapture): MainErrorCapture | null {
	if (!CATEGORIES.has(capture.category) || !REASONS.has(capture.reason)) return null;
	return {
		category: capture.category,
		reason: capture.reason,
		...(capture.error === undefined ? {} : { error: capture.error }),
		...(isSafeMainErrorDetail(capture.detail) ? { detail: capture.detail } : {}),
		...(typeof capture.callSite === "string" ? { callSite: capture.callSite } : {}),
	};
}

const logged = new WeakSet<Error>();

export function captureMainError(capture: MainErrorCapture): void {
	if (!CATEGORIES.has(capture.category) || !REASONS.has(capture.reason) || capture.error instanceof ExpectedIpcError) return;
	if (capture.error instanceof Error) {
		if (logged.has(capture.error)) return;
		logged.add(capture.error);
	}
	console.error("Local application error", capture.category, capture.reason);
}

export function installIpcGuard(ipcMain: Pick<IpcMain, "handle" | "on">, trusted: (channel: string, event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent) => boolean): void {
	const handle = ipcMain.handle.bind(ipcMain);
	ipcMain.handle = (channel, listener) => handle(channel, async (event: IpcMainInvokeEvent, ...args: unknown[]) => {
		if (!trusted(channel, event)) throw new ExpectedIpcError("Untrusted IPC sender");
		return listener(event, ...args);
	});
	const on = ipcMain.on.bind(ipcMain);
	ipcMain.on = (channel, listener) => on(channel, (event: Electron.IpcMainEvent, ...args: unknown[]) => {
		if (trusted(channel, event)) listener(event, ...args);
		else if (channel === "appState:firstRunLaunch") event.returnValue = false;
	});
}

// Daemon failures the user cannot fix by waiting. not_ready, not_configured
// and daemon_unreachable are transitional and are not reported.
const REPORTED_DAEMON_FAILURES = new Set<DaemonFailureCode>(["binary_missing", "spawn_failed", "exited", "port_unconfirmed", "identity_mismatch", "datadir_unwritable"]);

export function reportDaemonFailure(previous: DaemonStatus, next: DaemonStatus): void {
	const code = next.code;
	if (!code || !REPORTED_DAEMON_FAILURES.has(code)) return;
	// One report per transition into a failure, not one per status refresh.
	if (previous.code === code && previous.state === next.state) return;
	// An exit carries the reason read from the daemon's last output line, e.g. "code:1:already_running".
	const exit = typeof next.exitCode === "number" ? `code:${next.exitCode}${next.exitReason ? `:${next.exitReason}` : ""}` : undefined;
	const detail = next.signal ? `signal:${next.signal}` : exit;
	captureMainError({ category: "daemon", reason: code as MainErrorReason, ...(detail ? { detail } : {}) });
}
