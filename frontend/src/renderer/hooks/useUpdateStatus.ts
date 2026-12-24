import { useEffect, useRef, useState } from "react";
import type { UpdateStatus } from "../../main/update-settings";
import { displayableUpdateError } from "../../shared/update-error-message";
import { aoBridge } from "../lib/bridge";

let current: UpdateStatus = { state: "idle" };
const listeners = new Set<(status: UpdateStatus) => void>();
let reconcileUsers = 0;
let revision = 0;
let stop: (() => void) | undefined;
let syncPoll: (() => void) | undefined;
let downloadPending = false;

// Fast reconciliation only while progress is moving or a surface asked for it.
// The waiting states can last all day (an update sitting downloaded), and main
// already pushes every change, so they only need an occasional safety read.
const ACTIVE_STATES = ["downloading", "preparing"];
const WAITING_STATES = ["available", "downloaded", "error"];
const POLL_MS = 3_000;
const WAITING_POLL_MS = 30_000;

function desiredPollMs(): number | null {
	if (reconcileUsers > 0 || ACTIVE_STATES.includes(current.state)) return POLL_MS;
	if (WAITING_STATES.includes(current.state)) return WAITING_POLL_MS;
	return null;
}

/** Labels add their own "v"; a tag-shaped "v1.2.3" would render "vv1.2.3". */
function withBareVersion(status: UpdateStatus): UpdateStatus {
	return /^v\d/i.test(status.version ?? "") ? { ...status, version: status.version!.slice(1) } : status;
}

function receive(raw: UpdateStatus) {
	const status = withBareVersion(raw);
	current = status;
	revision += 1;
	syncPoll?.();
	for (const listener of listeners) listener(status);
}

/** Small plain IPC object built by one producer; JSON equality is exact enough. */
function sameUpdateStatus(a: UpdateStatus, b: UpdateStatus): boolean {
	return a === b || JSON.stringify(a) === JSON.stringify(b);
}

function connect() {
	let live = true;
	let pending = false;
	let timer: ReturnType<typeof setInterval> | undefined;
	let timerMs: number | null = null;
	// Subscribe before reading. A late local snapshot must never replace a push.
	const off = aoBridge.updates.onStatus(receive);
	const refresh = async () => {
		if (pending) return;
		pending = true;
		const requestedRevision = revision;
		try {
			const next = withBareVersion(await aoBridge.updates.getStatus());
			// An unchanged poll result would re-render every subscriber (the Sidebar).
			if (live && requestedRevision === revision && !sameUpdateStatus(next, current)) receive(next);
		} catch {
			// Retain the last known status and retry the local read next time.
		} finally {
			pending = false;
		}
	};
	const sync = () => {
		if (!live) return;
		const want = desiredPollMs();
		if (want === timerMs) return;
		if (timer) {
			clearInterval(timer);
			timer = undefined;
		}
		timerMs = want;
		if (want !== null) {
			timer = setInterval(() => {
				void refresh();
			}, want);
		}
	};
	syncPoll = sync;
	sync();
	void refresh();
	return () => {
		live = false;
		if (timer) clearInterval(timer);
		syncPoll = undefined;
		off?.();
	};
}

/** One local status stream shared by the sidebar, Settings and confirmation. */
export function useUpdateStatus(onStatusEvent?: (status: UpdateStatus) => void, reconcile = false): UpdateStatus {
	const [status, setStatus] = useState(current);
	const callback = useRef(onStatusEvent);
	callback.current = onStatusEvent;
	useEffect(() => {
		const listener = (next: UpdateStatus) => {
			callback.current?.(next);
			setStatus(next);
		};
		listeners.add(listener);
		if (reconcile) {
			reconcileUsers += 1;
			syncPoll?.();
		}
		listener(current);
		if (!stop) stop = connect();
		return () => {
			listeners.delete(listener);
			if (reconcile) {
				reconcileUsers -= 1;
				syncPoll?.();
			}
			if (listeners.size === 0) {
				stop?.();
				stop = undefined;
				current = { state: "idle" };
			}
		};
	}, [reconcile]);
	return status;
}

/** Show acknowledgment in every surface before the main process receives IPC. */
export async function requestUpdateDownload(requestId?: string): Promise<void> {
	if (downloadPending || current.state === "downloading" || current.state === "preparing") return;
	downloadPending = true;
	receive({ ...current, state: "downloading", percent: undefined, transferred: undefined, total: undefined, requestId });
	try {
		await aoBridge.updates.download(requestId);
	} catch (error) {
		if (["downloading"].includes(current.state)) {
			receive({ ...current, state: "error", message: displayableUpdateError(error instanceof Error ? error.message : undefined, "Download failed. Try again.") });
		}
	} finally {
		downloadPending = false;
	}
}
