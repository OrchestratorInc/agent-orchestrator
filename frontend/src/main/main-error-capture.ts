import type { DaemonFailureCode, DaemonStatus } from "../shared/daemon-status";
import type { IpcMain, IpcMainInvokeEvent } from "electron";

// Electron main's handled failures (daemon start and exit, auto-update, IPC
// handlers, hung windows) used to reach only the console and PostHog. This
// module is the single path from those sites to the consented Sentry
// transport. Error messages are scrubbed by the transport before sending.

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
	route?: string;
	openRequests?: number;
	callSite?: string;
};

const CATEGORIES = new Set<string>(MAIN_ERROR_CATEGORIES);
const REASONS = new Set<string>(MAIN_ERROR_REASONS);
const SAFE_DETAIL = /^(?:signal:SIG[A-Z0-9]{1,10}|code:-?\d{1,10}(?::[a-z_]{1,32})?|channel:[a-z][A-Za-z0-9:_-]{0,63}|kind:[a-z-]{1,24})$/;
const SAFE_ROUTE = /^(?:GET|HEAD|POST|PUT|PATCH|DELETE) \/[A-Za-z0-9_\-\/{}:.]{1,110}$/;
const MAX_OPEN_REQUESTS = 1_000_000;
const PENDING_LIMIT = 20;

type Sink = (capture: MainErrorCapture) => void;

// User validation, connectivity and authentication states still reject over
// IPC, but are not application faults. Unexpected throws remain reportable.
export class ExpectedIpcError extends Error {
	readonly code: string = "EXPECTED_IPC_ERROR";
}

let sink: Sink | null = null;
let pending: MainErrorCapture[] = [];
let reported = new WeakSet<object>();
const MAX_BUDGET_KEYS = 1024;
let budgetDay = -1;
const budgets = new Map<string, { minute: number; minuteCount: number; dayCount: number }>();

export function isSafeMainErrorDetail(value: unknown): value is string {
	return typeof value === "string" && SAFE_DETAIL.test(value);
}

export function isSafeMainErrorRoute(value: unknown): value is string {
	return typeof value === "string" && SAFE_ROUTE.test(value);
}

export function isSafeOpenRequests(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= MAX_OPEN_REQUESTS;
}

export function sanitizeMainErrorCapture(capture: MainErrorCapture): MainErrorCapture | null {
	if (!CATEGORIES.has(capture.category) || !REASONS.has(capture.reason)) return null;
	return {
		category: capture.category,
		reason: capture.reason,
		...(capture.error === undefined ? {} : { error: capture.error }),
		...(isSafeMainErrorDetail(capture.detail) ? { detail: capture.detail } : {}),
		...(isSafeMainErrorRoute(capture.route) ? { route: capture.route } : {}),
		...(isSafeOpenRequests(capture.openRequests) ? { openRequests: capture.openRequests } : {}),
		...(typeof capture.callSite === "string" ? { callSite: capture.callSite } : {}),
	};
}

// Failures before the telemetry policy loads are held (bounded) and handed to
// the sink once it is set. The sink applies consent, so a held capture is
// dropped then if the user opted out.
export function setMainErrorSink(next: Sink | null): void {
	sink = next;
	if (!next) return;
	const held = pending;
	pending = [];
	for (const capture of held) {
		try { next(capture); } catch { /* reporting must never break startup */ }
	}
}

export function captureMainError(capture: MainErrorCapture): void {
	const site: { stack?: string } = {};
	if (!(capture.error instanceof Error && capture.error.stack)) Error.captureStackTrace(site);
	const safe = sanitizeMainErrorCapture(site.stack ? { ...capture, callSite: site.stack } : capture);
	if (!safe) return;
	if (safe.error instanceof ExpectedIpcError) return;
	if (safe.error && typeof safe.error === "object") {
		if (reported.has(safe.error)) return;
		reported.add(safe.error);
	}
	const now = Date.now();
	const minute = Math.floor(now / 60_000), day = Math.floor(now / 86_400_000);
	if (budgetDay !== day) { budgets.clear(); budgetDay = day; }
	const key = `${safe.category}|${safe.reason}|${safe.detail ?? ""}`;
	let budget = budgets.get(key);
	if (!budget) {
		if (budgets.size >= MAX_BUDGET_KEYS) return;
		budget = { minute, minuteCount: 0, dayCount: 0 };
		budgets.set(key, budget);
	}
	if (budget.minute !== minute) { budget.minute = minute; budget.minuteCount = 0; }
	if (budget.minuteCount >= 5 || budget.dayCount >= 200) return;
	budget.minuteCount++; budget.dayCount++;
	if (sink) {
		try { sink(safe); } catch { /* reporting must never break the caller */ }
		return;
	}
	if (pending.length < PENDING_LIMIT) pending.push(safe);
}




let ipcCaptureInstalled = false;

// Wraps ipcMain.handle once so every handler's unexpected throw is reported
// under its fixed channel name. The error still rejects back to the renderer
// exactly as before. Telemetry channels are skipped so a failing capture can
// never report itself.
export function installIpcErrorCapture(ipcMain: Pick<IpcMain, "handle">): void {
	if (ipcCaptureInstalled) return;
	ipcCaptureInstalled = true;
	const original = ipcMain.handle.bind(ipcMain);
	ipcMain.handle = (channel, listener) => {
		if (channel.startsWith("telemetry:")) return original(channel, listener);
		const wrapped = async (event: IpcMainInvokeEvent, ...args: unknown[]) => {
			try {
				return await listener(event, ...args);
			} catch (error) {
				if (!(error instanceof ExpectedIpcError)) captureMainError({ category: "ipc", reason: "handler", error, detail: `channel:${channel}` });
				throw error;
			}
		};
		return original(channel, wrapped);
	};
}

export function resetMainErrorCaptureForTests(): void {
	sink = null;
	pending = [];
	reported = new WeakSet<object>();
	budgets.clear();
	budgetDay = -1;
	ipcCaptureInstalled = false;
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
