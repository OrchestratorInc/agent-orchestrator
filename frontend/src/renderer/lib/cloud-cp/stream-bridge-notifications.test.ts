import { describe, expect, it, vi } from "vitest";
import { COMPUTER_REQUESTS_STREAM_SILENT_MS } from "../../../../../packages/shared/cloud/computer-requests";
import type { CloudCpStreamEvent } from "../../../main/cloud-cp-proxy";
import { subscribeMyNotificationEventsBridged, subscribeNotificationEventsBridged, type CloudCpStreamBridge } from "./stream-bridge";
import type { CloudCpNotificationEvent } from "./types";

function fakeBridge() {
	let listener: ((event: CloudCpStreamEvent) => void) | undefined;
	const bridge: CloudCpStreamBridge & { emit: (event: CloudCpStreamEvent) => void } = {
		openStream: vi.fn(async () => ({ streamId: "stream-1" })),
		closeStream: vi.fn(),
		onStreamEvent: vi.fn((_id, next) => {
			listener = next;
			return () => { listener = undefined; };
		}),
		emit: (event) => listener?.(event),
	};
	return bridge;
}

const at = "2026-11-13T10:00:00Z";
// A frame the server replays after the requested cursor (41).
const event: CloudCpNotificationEvent = {
	sequence: 42,
	orgId: "org-guest",
	recipientUserId: "u-1",
	kind: "notification_created",
	notification: { id: "n-1", source: "cloud", orgId: "org-guest", sessionId: "s-1", type: "mentioned", title: "Chen Li mentioned you", body: "Can you look?", status: "unread", createdAt: at, updatedAt: at },
	createdAt: at,
};

describe("the caller's notification stream", () => {
	it("streams /me events from every organization after a sequence", async () => {
		const bridge = fakeBridge();
		const received: CloudCpNotificationEvent[] = [];
		const done = subscribeMyNotificationEventsBridged({ baseUrl: "https://cp.test/", after: 41, bridge, onEvent: (next) => received.push(next) });
		await vi.waitFor(() => expect(bridge.onStreamEvent).toHaveBeenCalled());
		expect(bridge.openStream).toHaveBeenCalledWith({
			baseUrl: "https://cp.test",
			path: "/api/cloud/v1/me/notification-events?after=41",
			method: "GET",
			headers: { Accept: "text/event-stream" },
		});
		bridge.emit({ type: "chunk", data: `data: ${JSON.stringify(event)}\n\n` });
		bridge.emit({ type: "end" });
		await done;
		expect(received).toEqual([event]);
	});

	it("asks for the waiting computer tasks only when they're wanted, and keeps them out of the events", async () => {
		const bridge = fakeBridge();
		const received: CloudCpNotificationEvent[] = [];
		const onComputerRequests = vi.fn();
		const done = subscribeMyNotificationEventsBridged({ baseUrl: "https://cp.test", after: 41, bridge, onComputerRequests, onEvent: (next) => received.push(next) });
		await vi.waitFor(() => expect(bridge.onStreamEvent).toHaveBeenCalled());
		expect(bridge.openStream).toHaveBeenCalledWith(expect.objectContaining({ path: "/api/cloud/v1/me/notification-events?after=41&computerRequests=1" }));
		bridge.emit({ type: "chunk", data: `event: computer_requests.changed\ndata: {"type":"computer_requests.changed"}\n\ndata: ${JSON.stringify(event)}\n\n` });
		bridge.emit({ type: "end" });
		await done;
		expect(onComputerRequests).toHaveBeenCalledTimes(1);
		expect(received).toEqual([event]);
	});

	it("gives up a stream that has gone silent, so its owner connects again", async () => {
		vi.useFakeTimers();
		try {
			const bridge = fakeBridge();
			let ended = false;
			void subscribeMyNotificationEventsBridged({ baseUrl: "https://cp.test", bridge, onComputerRequests: vi.fn(), onEvent: vi.fn() }).then(() => { ended = true; });
			await vi.advanceTimersByTimeAsync(COMPUTER_REQUESTS_STREAM_SILENT_MS - 1);
			bridge.emit({ type: "chunk", data: ": keepalive\n\n" });
			await vi.advanceTimersByTimeAsync(COMPUTER_REQUESTS_STREAM_SILENT_MS - 1);
			expect(ended).toBe(false);
			await vi.advanceTimersByTimeAsync(1);
			expect(ended).toBe(true);
			expect(bridge.closeStream).toHaveBeenCalledWith("stream-1");
		} finally { vi.useRealTimers(); }
	});

	it("delivers nothing after an event aborts the subscription, even later in the same chunk", async () => {
		const bridge = fakeBridge();
		const controller = new AbortController();
		const received: CloudCpNotificationEvent[] = [];
		const done = subscribeMyNotificationEventsBridged({ baseUrl: "https://cp.test", after: 41, bridge, signal: controller.signal, onEvent: (next) => {
			received.push(next);
			controller.abort();
		} });
		await vi.waitFor(() => expect(bridge.onStreamEvent).toHaveBeenCalled());
		const second = { ...event, sequence: 43 };
		bridge.emit({ type: "chunk", data: `data: ${JSON.stringify(event)}\n\ndata: ${JSON.stringify(second)}\n\n` });
		await done;
		expect(received).toEqual([event]);
	});

	it("delivers every event of a chunk when nothing aborts", async () => {
		const bridge = fakeBridge();
		const received: CloudCpNotificationEvent[] = [];
		const done = subscribeMyNotificationEventsBridged({ baseUrl: "https://cp.test", after: 41, bridge, onEvent: (next) => received.push(next) });
		await vi.waitFor(() => expect(bridge.onStreamEvent).toHaveBeenCalled());
		const second = { ...event, sequence: 43 };
		bridge.emit({ type: "chunk", data: `data: ${JSON.stringify(event)}\n\ndata: ${JSON.stringify(second)}\n\n` });
		bridge.emit({ type: "end" });
		await done;
		expect(received).toEqual([event, second]);
	});

	it("keeps the organization's stream where it was", async () => {
		const bridge = fakeBridge();
		const done = subscribeNotificationEventsBridged({ baseUrl: "https://cp.test", orgId: "org 1", bridge, onEvent: vi.fn() });
		await vi.waitFor(() => expect(bridge.onStreamEvent).toHaveBeenCalled());
		expect(bridge.openStream).toHaveBeenCalledWith(expect.objectContaining({ path: "/api/cloud/v1/orgs/org%201/notification-events" }));
		bridge.emit({ type: "end" });
		await done;
	});
});
