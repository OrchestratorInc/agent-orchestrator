import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceSession } from "../types/workspace";
import { useReportSessionRead } from "./useReportSessionRead";

// The bridge answers attention asynchronously, as Electron's IPC does.
const settle = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });

const { localPost, remotePost, bridge } = vi.hoisted(() => {
	const listeners = new Set<(attended: boolean) => void>();
	return {
		localPost: vi.fn(async () => ({ response: new Response(null, { status: 200 }) })),
		remotePost: vi.fn(async () => ({ response: new Response(null, { status: 200 }) })),
		bridge: {
			attended: true,
			listeners,
			set(attended: boolean) {
				this.attended = attended;
				for (const listener of listeners) listener(attended);
			},
		},
	};
});

vi.mock("../lib/api-client", () => ({ apiClient: { POST: localPost } }));
vi.mock("../lib/host-clients", () => ({ clientForHost: () => ({ POST: remotePost }) }));
vi.mock("../lib/bridge", () => ({
	aoBridge: {
		attention: {
			get: async () => bridge.attended,
			onChange: (listener: (attended: boolean) => void) => {
				bridge.listeners.add(listener);
				return () => bridge.listeners.delete(listener);
			},
		},
	},
}));

const unread = (over: Partial<WorkspaceSession> = {}) =>
	({ id: "w1", unread: true, replyAt: "2026-12-15T10:00:00Z", ...over }) as WorkspaceSession;

const readPath = "/api/v1/sessions/{sessionId}/read";

describe("useReportSessionRead", () => {
	beforeEach(() => {
		localPost.mockClear();
		remotePost.mockClear();
		bridge.attended = true;
		bridge.listeners.clear();
		Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
	});
	afterEach(() => {
		Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
	});

	it("marks the open session read on its own machine up to the reply it shows", async () => {
		renderHook(() => useReportSessionRead(unread()));
		await settle();
		expect(localPost).toHaveBeenCalledWith(readPath, { params: { path: { sessionId: "w1" } }, body: { upTo: "2026-12-15T10:00:00Z" } });
		expect(remotePost).not.toHaveBeenCalled();
	});

	it("marks a remote machine's session read on that machine", async () => {
		renderHook(() => useReportSessionRead(unread(), "host-2"));
		await settle();
		expect(remotePost).toHaveBeenCalledTimes(1);
		expect(localPost).not.toHaveBeenCalled();
	});

	it("sends each reply once, and a newer reply again", async () => {
		const { rerender } = renderHook(({ session }) => useReportSessionRead(session), { initialProps: { session: unread() } });
		await settle();
		rerender({ session: unread() });
		expect(localPost).toHaveBeenCalledTimes(1);
		rerender({ session: unread({ replyAt: "2026-12-15T10:05:00Z" }) });
		expect(localPost).toHaveBeenCalledTimes(2);
	});

	it("leaves read, reply-less and Cloud sessions alone", async () => {
		renderHook(() => useReportSessionRead(unread({ unread: false })));
		renderHook(() => useReportSessionRead(unread({ replyAt: undefined })));
		renderHook(() => useReportSessionRead(unread({ cloud: { orgId: "org" } as WorkspaceSession["cloud"] })));
		renderHook(() => useReportSessionRead(undefined));
		await settle();
		expect(localPost).not.toHaveBeenCalled();
	});

	it("waits until the person is at this desktop", async () => {
		bridge.attended = false;
		renderHook(() => useReportSessionRead(unread()));
		await settle();
		expect(localPost).not.toHaveBeenCalled();
		act(() => bridge.set(true));
		expect(localPost).toHaveBeenCalledTimes(1);
	});

	it("waits until the window is visible", async () => {
		Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
		renderHook(() => useReportSessionRead(unread()));
		await settle();
		expect(localPost).not.toHaveBeenCalled();
		Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
		act(() => { document.dispatchEvent(new Event("visibilitychange")); });
		expect(localPost).toHaveBeenCalledTimes(1);
	});
});
