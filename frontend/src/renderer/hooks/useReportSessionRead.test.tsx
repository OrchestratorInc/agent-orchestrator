import { act, render, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InspectorPanelVisibleContext } from "../components/InspectorPanelVisibleContext";
import { SessionTabChat } from "../components/SessionTabChat";
import { MainViewVisibleContext } from "../lib/main-view-visibility";
import type { WorkspaceSession } from "../types/workspace";
import { useReportSessionRead, useReportSessionViewed } from "./useReportSessionRead";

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
vi.mock("../components/chat/SessionChatSurface", () => ({ SessionChatSurface: () => null }));
vi.mock("../components/chat/CloudSessionChatSurface", () => ({ CloudSessionChatSurface: () => null }));
vi.mock("./useHostConnection", () => ({ useHostConnection: () => ({}) }));
vi.mock("./useCloudSessionPresence", () => ({ useCloudSessionPresence: () => undefined }));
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
		act(() => bridge.set(false));
		act(() => bridge.set(true));
		await settle();
		expect(localPost).toHaveBeenCalledTimes(2);
		act(() => bridge.set(false));
		act(() => bridge.set(true));
		await settle();
		expect(localPost).toHaveBeenCalledTimes(3);
		act(() => bridge.set(false));
		act(() => bridge.set(true));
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

describe("useReportSessionViewed", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		localPost.mockClear();
		bridge.attended = false;
	});
	afterEach(() => {
		vi.useRealTimers();
		Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
	});

	it("reports a session with nothing unread while it is on screen, even with no recent input, and stops once the window is hidden", async () => {
		renderHook(() => useReportSessionViewed(unread({ unread: false, replyAt: undefined })));
		await settle();
		expect(localPost).toHaveBeenCalledExactlyOnceWith(readPath, { params: { path: { sessionId: "w1" } }, body: { viewed: true } });
		act(() => vi.advanceTimersByTime(5 * 60_000));
		expect(localPost).toHaveBeenCalledTimes(2);
		Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
		act(() => { document.dispatchEvent(new Event("visibilitychange")); });
		act(() => vi.advanceTimersByTime(30 * 60_000));
		expect(localPost).toHaveBeenCalledTimes(2);
	});

	it("reports a worker opened in a panel tab only while that tab is on screen", async () => {
		const tab = (visible: boolean) => (
			<InspectorPanelVisibleContext.Provider value={visible}>
				<SessionTabChat session={unread()} />
			</InspectorPanelVisibleContext.Provider>
		);
		const { rerender } = render(tab(false));
		await settle();
		expect(localPost).not.toHaveBeenCalled();
		rerender(tab(true));
		expect(localPost).toHaveBeenCalledExactlyOnceWith(readPath, { params: { path: { sessionId: "w1" } }, body: { viewed: true } });
		rerender(tab(false));
		act(() => vi.advanceTimersByTime(30 * 60_000));
		expect(localPost).toHaveBeenCalledTimes(1);
	});
});
