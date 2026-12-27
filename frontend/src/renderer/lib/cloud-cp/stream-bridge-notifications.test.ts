import { describe, expect, it, vi } from "vitest";
import type { CloudCpStreamEvent } from "../../../main/cloud-cp-proxy";
import { subscribeMyNotificationEventsBridged, subscribeNotificationEventsBridged, subscribeOrgSessionEventsBridged, type CloudCpStreamBridge } from "./stream-bridge";
import type { CloudCpNotificationEvent, CloudCpOrgSessionsEvent } from "./types";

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

describe("the organization's session list stream", () => {
	it("delivers each sessions event's version and ignores other events", async () => {
		const bridge = fakeBridge();
		const received: CloudCpOrgSessionsEvent[] = [];
		const onOpen = vi.fn();
		const done = subscribeOrgSessionEventsBridged({ baseUrl: "https://cp.test/", orgId: "org 1", bridge, onOpen, onEvent: (next) => received.push(next) });
		await vi.waitFor(() => expect(onOpen).toHaveBeenCalled());
		expect(bridge.openStream).toHaveBeenCalledWith({ baseUrl: "https://cp.test", path: "/api/cloud/v1/orgs/org%201/session-events", method: "GET", headers: { Accept: "text/event-stream" } });
		bridge.emit({ type: "chunk", data: 'retry: 5000\n\n: keepalive\n\nid: v1\nevent: sessions\ndata: {"version":"v1"}\n\nevent: other\ndata: {"version":"x"}\n\n' });
		bridge.emit({ type: "chunk", data: 'id: v2\nevent: sessions\ndata: {"version":"v2","sessionIds":["s-1"]}\n\n' });
		bridge.emit({ type: "end" });
		await done;
		expect(received).toEqual([{ version: "v1" }, { version: "v2", sessionIds: ["s-1"] }]);
	});

	it("goes on, and ends, after a subscriber throws on an event", async () => {
		const bridge = fakeBridge();
		const received: string[] = [];
		const onError = vi.fn();
		const done = subscribeOrgSessionEventsBridged({ baseUrl: "https://cp.test", orgId: "o", bridge, onError, onEvent: (next) => {
			received.push(next.version);
			throw new Error("boom");
		} });
		await vi.waitFor(() => expect(bridge.onStreamEvent).toHaveBeenCalled());
		const frame = (version: string) => `event: sessions\ndata: {"version":"${version}"}\n\n`;
		bridge.emit({ type: "chunk", data: frame("v1") + frame("v2") });
		// The last frame has no blank line after it: the end delivers it.
		bridge.emit({ type: "chunk", data: frame("v3").trimEnd() });
		bridge.emit({ type: "end" });
		await done;
		expect(received).toEqual(["v1", "v2", "v3"]);
		expect(onError).toHaveBeenCalledTimes(3);
		expect(onError).toHaveBeenLastCalledWith(expect.objectContaining({ message: "boom" }));
	});

	it("closes the stream when the subscriber aborts as it opens", async () => {
		const bridge = fakeBridge();
		const controller = new AbortController();
		const onEvent = vi.fn();
		const done = subscribeOrgSessionEventsBridged({ baseUrl: "https://cp.test", orgId: "o", bridge, signal: controller.signal, onOpen: () => controller.abort(), onEvent });
		await done;
		expect(bridge.closeStream).toHaveBeenCalledWith("stream-1");
		bridge.emit({ type: "chunk", data: 'event: sessions\ndata: {"version":"v1"}\n\n' });
		expect(onEvent).not.toHaveBeenCalled();
	});

	it("says when bytes arrive, a keepalive included", async () => {
		const bridge = fakeBridge();
		const onActivity = vi.fn();
		const onEvent = vi.fn();
		const done = subscribeOrgSessionEventsBridged({ baseUrl: "https://cp.test", orgId: "o", bridge, onActivity, onEvent });
		await vi.waitFor(() => expect(bridge.onStreamEvent).toHaveBeenCalled());
		bridge.emit({ type: "chunk", data: ": keepalive\n\n" });
		expect([onActivity.mock.calls.length, onEvent.mock.calls.length]).toEqual([1, 0]);
		bridge.emit({ type: "end" });
		await done;
	});

	it("reports a control plane without the route through onError", async () => {
		const bridge = fakeBridge();
		bridge.openStream = vi.fn(async () => { throw new Error("CLOUD_CP_STREAM_ERROR 404 not found"); });
		const onError = vi.fn();
		const onOpen = vi.fn();
		await subscribeOrgSessionEventsBridged({ baseUrl: "https://cp.test", orgId: "o", bridge, onOpen, onError, onEvent: vi.fn() });
		expect(onError).toHaveBeenCalledWith(expect.objectContaining({ status: 404 }));
		expect(onOpen).not.toHaveBeenCalled();
	});

	it("reports a refusal with how long the control plane asked to wait, and its message", async () => {
		const refused = async (message: string) => {
			const bridge = fakeBridge();
			bridge.openStream = vi.fn(async () => { throw new Error(message); });
			const onError = vi.fn();
			await subscribeOrgSessionEventsBridged({ baseUrl: "https://cp.test", orgId: "o", bridge, onError, onEvent: vi.fn() });
			expect(onError).toHaveBeenCalledTimes(1);
			const error = onError.mock.calls[0]?.[0] as { status: number; retryAfterMs?: number; message: string };
			return { status: error.status, retryAfterMs: error.retryAfterMs, message: error.message };
		};
		expect(await refused("Error invoking remote method 'cloudCp:openStream': Error: CLOUD_CP_STREAM_ERROR 429 retry-after=60 Too many streams."))
			.toEqual({ status: 429, retryAfterMs: 60_000, message: "Too many streams." });
		expect(await refused("CLOUD_CP_STREAM_ERROR 429 This window already has 8 open cloud streams."))
			.toEqual({ status: 429, retryAfterMs: undefined, message: "This window already has 8 open cloud streams." });
		expect(await refused("CLOUD_CP_STREAM_ERROR 503 retry-after=0 "))
			.toEqual({ status: 503, retryAfterMs: 0, message: "Cloud control plane stream failed with status 503." });
	});
});
