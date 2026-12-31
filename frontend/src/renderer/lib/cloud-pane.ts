import type { CloudCpClientEvent } from "./cloud-cp";
import type { SplitSide } from "./pane-split";

const pending = new Map<string, string>();
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const requestExpiry = new Map<string, number>();

export function registerCloudPane(handle: string, requestId: string): void {
	const remaining = (requestExpiry.get(requestId) ?? 0) - Date.now();
	if (remaining <= 0) return;
	pending.set(handle, requestId);
	setTimeout(() => pending.delete(handle), remaining);
}

export function cloudPaneRequestId(handle: string): string | undefined {
	return pending.get(handle);
}

export function takeCloudPaneSplit(event: CloudCpClientEvent, sessionId: string, visible: boolean): { side: SplitSide; requestId: string } | undefined {
	if (event.type !== "pane.split" || event.sessionId !== sessionId) return;
	const age = Date.now() - Date.parse(event.createdAt);
	if (!Number.isFinite(age) || Math.abs(age) >= 30_000) return;
	const { requestId, side } = (event.payload ?? {}) as { requestId?: unknown; side?: unknown };
	if (typeof requestId !== "string" || !uuid.test(requestId) || requestExpiry.has(requestId)) return;
	if (side !== "left" && side !== "right" && side !== "top" && side !== "bottom") return;
	requestExpiry.set(requestId, visible ? Date.now() + 30_000 - Math.max(0, age) : 0);
	setTimeout(() => requestExpiry.delete(requestId), 60_000);
	return visible ? { side, requestId } : undefined;
}
