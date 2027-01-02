import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { CloudCpError } from "../lib/cloud-cp/errors";
import { MainViewVisibleContext } from "../lib/main-view-visibility";
import type { Attention } from "../../shared/attention";
import type { WorkspaceSession } from "../types/workspace";
import { useReportCloudSessionRead, useReportSessionRead } from "./useReportSessionRead";

const settle = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });

const { localPost, remotePost, bridge, cloud } = vi.hoisted(() => {
	const listeners = new Set<(attention: Attention) => void>();
	return {
		cloud: { client: { markSessionRead: vi.fn(async (_org: string, _id: string, readAt: string) => ({ readAt })) }, ready: true, userId: "user-1" },
		localPost: vi.fn(async () => ({ response: new Response(null, { status: 200 }) })),
		remotePost: vi.fn(async () => ({ response: new Response(null, { status: 200 }) })),
		bridge: {
			attention: "app" as Attention,
			listeners,
			set(attention: Attention) {
				this.attention = attention;
				for (const listener of listeners) listener(attention);
			},
		},
	};
});

vi.mock("./useCloudCp", () => ({ useCloudCp: () => cloud }));
vi.mock("../lib/api-client", () => ({ apiClient: { POST: localPost } }));
vi.mock("../lib/host-clients", () => ({ clientForHost: () => ({ POST: remotePost }) }));
vi.mock("../lib/bridge", () => ({
	aoBridge: {
		attention: {
			get: async () => bridge.attention,
			onChange: (listener: (attention: Attention) => void) => {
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
		bridge.attention = "app";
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

	it("waits until the person is in Orchestrator, not just at the computer", async () => {
		bridge.attention = "computer";
		renderHook(() => useReportSessionRead(unread()));
		await settle();
		expect(localPost).not.toHaveBeenCalled();
		act(() => bridge.set("app"));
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

	it("waits while Settings or a starting chat covers the session", async () => {
		let shown = false;
		const wrapper = ({ children }: { children: ReactNode }) => <MainViewVisibleContext.Provider value={shown}>{children}</MainViewVisibleContext.Provider>;
		const { rerender } = renderHook(() => useReportSessionRead(unread()), { wrapper });
		await settle();
		expect(localPost).not.toHaveBeenCalled();
		shown = true;
		rerender();
		expect(localPost).toHaveBeenCalledTimes(1);
	});

	it("tries a failed report again when the person comes back", async () => {
		localPost
			.mockResolvedValueOnce({ error: { message: "busy" }, response: new Response(null, { status: 503 }) } as never)
			.mockRejectedValueOnce(new Error("offline"));
		renderHook(() => useReportSessionRead(unread()));
		await settle();
		expect(localPost).toHaveBeenCalledTimes(1);
		act(() => bridge.set("away"));
		act(() => bridge.set("app"));
		await settle();
		expect(localPost).toHaveBeenCalledTimes(2);
		act(() => bridge.set("away"));
		act(() => bridge.set("app"));
		await settle();
		expect(localPost).toHaveBeenCalledTimes(3);
		act(() => bridge.set("away"));
		act(() => bridge.set("app"));
		await settle();
		expect(localPost).toHaveBeenCalledTimes(3);
	});

	it("tries a failed report again while the person keeps looking, until it is taken", async () => {
		vi.useFakeTimers();
		try {
			remotePost
				.mockImplementationOnce(() => { throw new Error("not connected"); })
				.mockRejectedValueOnce(new Error("offline"));
			renderHook(() => useReportSessionRead(unread(), "host-2"));
			await settle();
			expect(remotePost).toHaveBeenCalledTimes(1);
			await act(() => vi.advanceTimersByTimeAsync(10_000));
			expect(remotePost).toHaveBeenCalledTimes(2);
			await act(() => vi.advanceTimersByTimeAsync(10_000));
			expect(remotePost).toHaveBeenCalledTimes(3);
			await act(() => vi.advanceTimersByTimeAsync(60_000));
			expect(remotePost).toHaveBeenCalledTimes(3);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("useReportCloudSessionRead", () => {
	const session = (over: Partial<WorkspaceSession> = {}) => ({ id: "c1", cloud: { orgId: "org" }, ...over }) as WorkspaceSession;
	const reply = Date.parse("2026-12-15T10:00:00Z");
	beforeEach(() => {
		cloud.client.markSessionRead.mockClear();
		bridge.attention = "app";
	});

	it("tells Cloud each newer reply once, and nothing already read on another device", async () => {
		const { rerender } = renderHook(({ home, newest }) => useReportCloudSessionRead(home, newest), { initialProps: { home: session({ readAt: "2026-12-15T10:00:00Z" }), newest: reply } });
		await settle();
		expect(cloud.client.markSessionRead).not.toHaveBeenCalled();
		rerender({ home: session({ readAt: "2026-12-15T10:00:00Z" }), newest: reply + 1000 });
		rerender({ home: session({ readAt: "2026-12-15T10:00:00Z" }), newest: reply + 1000 });
		expect(cloud.client.markSessionRead).toHaveBeenCalledTimes(1);
		expect(cloud.client.markSessionRead).toHaveBeenCalledWith("org", "c1", "2026-12-15T10:00:01.000Z");
	});

	it("marks nothing while the window is not in front, or for a chat shared by another organization", async () => {
		bridge.attention = "computer";
		renderHook(() => useReportCloudSessionRead(session(), reply));
		await settle();
		bridge.attention = "app";
		renderHook(() => useReportCloudSessionRead(session({ cloud: { orgId: "org", shared: true } } as Partial<WorkspaceSession>), reply));
		await settle();
		expect(cloud.client.markSessionRead).not.toHaveBeenCalled();
	});

	it("tells Cloud again for another person who signs in with the chat open", async () => {
		onTestFinished(() => { cloud.userId = "user-1"; });
		const { rerender } = renderHook(() => useReportCloudSessionRead(session(), reply));
		await settle();
		expect(cloud.client.markSessionRead).toHaveBeenCalledTimes(1);
		cloud.userId = "user-2";
		rerender();
		expect(cloud.client.markSessionRead).toHaveBeenCalledTimes(2);
	});

	it("drops the waiting retry when a return finds a Cloud without the route", async () => {
		vi.useFakeTimers();
		try {
			cloud.client.markSessionRead
				.mockRejectedValueOnce(new CloudCpError("busy", { status: 503 }))
				.mockRejectedValueOnce(new CloudCpError("not found", { status: 404 }));
			renderHook(() => useReportCloudSessionRead(session(), reply));
			await settle();
			act(() => bridge.set("away"));
			act(() => bridge.set("app"));
			await settle();
			expect(cloud.client.markSessionRead).toHaveBeenCalledTimes(2);
			await act(() => vi.advanceTimersByTimeAsync(60_000));
			expect(cloud.client.markSessionRead).toHaveBeenCalledTimes(2);
		} finally {
			vi.useRealTimers();
		}
	});

	it("tries a failed read again, but on a Cloud without the route only when the person comes back", async () => {
		vi.useFakeTimers();
		try {
			cloud.client.markSessionRead
				.mockRejectedValueOnce(new CloudCpError("busy", { status: 503 }))
				.mockRejectedValueOnce(new CloudCpError("not found", { status: 404 }));
			renderHook(() => useReportCloudSessionRead(session(), reply));
			await settle();
			await act(() => vi.advanceTimersByTimeAsync(10_000));
			expect(cloud.client.markSessionRead).toHaveBeenCalledTimes(2);
			await act(() => vi.advanceTimersByTimeAsync(60_000));
			expect(cloud.client.markSessionRead).toHaveBeenCalledTimes(2);
			act(() => bridge.set("away"));
			act(() => bridge.set("app"));
			await settle();
			expect(cloud.client.markSessionRead).toHaveBeenCalledTimes(3);
		} finally {
			vi.useRealTimers();
		}
	});
});
