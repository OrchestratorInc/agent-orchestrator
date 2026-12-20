import type { CloudCpClientEvent } from "./cloud-cp";
import type { SplitSide } from "./pane-split";

const pending = new Map<string, string>();
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const opened = new Set<string>();

export function registerCloudPane(handle: string, requestId: string): void {
	pending.set(handle, requestId);
	setTimeout(() => pending.delete(handle), 30_000);
}

export function cloudPaneRequestId(handle: string): string | undefined {
	return pending.get(handle);
}

export function takeCloudPaneSplit(event: CloudCpClientEvent, sessionId: string): { side: SplitSide; requestId: string } | undefined {
	if (event.type !== "pane.split" || event.sessionId !== sessionId) return;
	const age = Date.now() - Date.parse(event.createdAt);
	if (!Number.isFinite(age) || Math.abs(age) >= 30_000) return;
	const { requestId, side } = (event.payload ?? {}) as { requestId?: unknown; side?: unknown };
	if (typeof requestId !== "string" || !uuid.test(requestId) || opened.has(requestId)) return;
	if (side !== "left" && side !== "right" && side !== "top" && side !== "bottom") return;
	opened.add(requestId);
	setTimeout(() => opened.delete(requestId), 60_000);
	return { side, requestId };
}
