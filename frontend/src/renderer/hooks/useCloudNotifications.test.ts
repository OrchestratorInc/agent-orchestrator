import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudCpNotification } from "../lib/cloud-cp/types";
import { CloudCpError } from "../lib/cloud-cp/errors";
import { activeCloudNotification, cloudInboxQueryKey, resetCloudInboxSupport, shouldAlertCloudNotification, subscribeLiveCloudNotificationEvents } from "../lib/cloud-notifications";
import { isCleared, readCloudSessionMentions, useCloudNotifications } from "./useCloudNotifications";

const { cloudCpMock, subscribeNotificationsMock, subscribeMyNotificationsMock } = vi.hoisted(() => ({
	cloudCpMock: vi.fn(),
	subscribeNotificationsMock: vi.fn(async (_options?: { onEvent: (event: { sequence: number }) => void; after?: number; signal?: AbortSignal; onError?: (error: CloudCpError) => void }): Promise<void> => undefined),
	subscribeMyNotificationsMock: vi.fn(async (_options?: { onEvent: (event: unknown) => void; after?: number; signal?: AbortSignal; onError?: (error: CloudCpError) => void }): Promise<void> => undefined),
}));

/** A control plane from before mentions: it has no /me inbox route. */
const noInbox = () => vi.fn().mockRejectedValue(new CloudCpError("Not found.", { status: 404 }));

vi.mock("./useCloudCp", () => ({ useCloudCp: () => cloudCpMock() }));
vi.mock("./useCloudOrg", () => ({ useCloudOrg: () => ({ org: { id: "org-1" } }) }));
// Mentions and comment threads are offered unless a test says they are not.
const offered = vi.hoisted(() => ({ mentions: true }));
vi.mock("./useMentionsOffered", () => ({ useMentionsOffered: () => offered.mentions }));
vi.mock("./useWorkspaceQuery", () => ({ cloudSessionsQueryKey: ["cloud-sessions"], sharedCloudWorkspacesQueryKey: ["cloud-shared-workspaces"] }));
vi.mock("./useOrchestratorChildren", () => ({ orchestratorChildrenQueryKey: ["orchestrator-children"] }));
vi.mock("../lib/cloud-cp/stream-bridge", () => ({ subscribeNotificationEventsBridged: subscribeNotificationsMock, subscribeMyNotificationEventsBridged: subscribeMyNotificationsMock }));
// The hints the terminal sockets deliver; a test publishes them through these listeners.
const hints = vi.hoisted(() => ({ listeners: new Set<(hint: { eventId: string }) => void>() }));
vi.mock("../lib/cloud-notification-hints", () => ({
	subscribeCloudNotificationHints: (listener: (hint: { eventId: string }) => void) => {
		hints.listeners.add(listener);
		return () => { hints.listeners.delete(listener); };
	},
}));

const at = (value: string) => Date.parse(value);
const row = (overrides: Partial<{ id: string; createdAt: string; updatedAt: string; status: "unread" | "read" }> = {}) => ({
	id: "cntf_1",
	createdAt: "2026-07-21T10:00:00Z",
	updatedAt: "2026-07-21T10:00:00Z",
	status: "read" as const,
	...overrides,
});

describe("isCleared", () => {
	it("keeps rows visible when nothing was cleared", () => {
		expect(isCleared(row(), { before: 0, ids: {} })).toBe(false);
	});

	it("hides rows at or before the clear-all cutoff", () => {
		expect(isCleared(row(), { before: at("2026-07-21T10:00:00Z"), ids: {} })).toBe(true);
	});

	it("shows rows created after the clear-all cutoff", () => {
		expect(isCleared(row({ createdAt: "2026-07-21T11:00:00Z" }), { before: at("2026-07-21T10:00:00Z"), ids: {} })).toBe(false);
	});

	it("keeps a cleared row hidden while its mark-read is still in flight", () => {
		const clears = { before: 0, ids: { cntf_1: at("2026-07-21T10:00:00Z") } };
		expect(isCleared(row({ status: "unread" }), clears)).toBe(true);
	});

	it("keeps a cleared row hidden after mark-read bumps its updatedAt", () => {
		const clears = { before: 0, ids: { cntf_1: at("2026-07-21T10:00:00Z") } };
		expect(isCleared(row({ updatedAt: "2026-07-21T10:05:00Z" }), clears)).toBe(true);
	});

	it("shows a cleared row again when the control plane re-raises it", () => {
		const clears = { before: at("2026-07-21T10:00:00Z"), ids: { cntf_1: at("2026-07-21T10:00:00Z") } };
		expect(isCleared(row({ status: "unread", updatedAt: "2026-07-21T12:00:00Z" }), clears)).toBe(false);
	});

	it("keeps a revived row visible after it is read, even under the clear-all cutoff", () => {
		const clears = { before: at("2026-07-21T12:00:00Z"), ids: { cntf_1: null } };
		expect(isCleared(row({ updatedAt: "2026-07-21T12:30:00Z" }), clears)).toBe(false);
	});

	it("uses the per-row marker over the clear-all cutoff", () => {
		const clears = { before: at("2026-07-21T09:00:00Z"), ids: { cntf_1: at("2026-07-21T10:00:00Z") } };
		expect(isCleared(row({ createdAt: "2026-07-21T10:00:00Z" }), clears)).toBe(true);
	});
});

function cloudRow(overrides: Partial<CloudCpNotification> = {}): CloudCpNotification {
	return {
		id: "cntf_1",
		source: "cloud",
		orgId: "org-1",
		type: "ready_to_merge",
		title: "Pull request ready to merge",
		body: "acme/cloud#8 is ready to merge.",
		status: "read",
		createdAt: "2026-07-21T10:00:00Z",
		updatedAt: "2026-07-21T10:00:00Z",
		...overrides,
	};
}

describe("useCloudNotifications clearing", () => {
	let items: CloudCpNotification[];
	const listNotifications = vi.fn();
	const markNotificationsRead = vi.fn();

	function renderCloudNotifications(
		userId = "user-1",
		queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
	) {
		cloudCpMock.mockReturnValue({
			client: { listNotifications, markNotificationsRead, listMyNotifications: noInbox() },
			ready: true,
			baseUrl: "https://cloud.test",
			userId,
		});
		const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client: queryClient }, children);
		return renderHook(() => useCloudNotifications("all", { live: false }), { wrapper });
	}

	beforeEach(() => {
		window.localStorage.clear();
		resetCloudInboxSupport();
		items = [cloudRow()];
		listNotifications.mockReset().mockImplementation(async () => ({
			items,
			unreadCount: items.filter((item) => item.status === "unread").length,
			page: { hasMore: false },
			latestSequence: 0,
		}));
		markNotificationsRead.mockReset().mockResolvedValue({ updated: 1 });
	});

	it("hides a read row without asking the control plane to mark it read again", async () => {
		const { result } = renderCloudNotifications();
		await waitFor(() => expect(result.current.items).toHaveLength(1));

		await act(() => result.current.clearOne(items[0]));

		expect(markNotificationsRead).not.toHaveBeenCalled();
		expect(result.current.items).toHaveLength(0);
	});

	it("treats a 404 for an already-read row as cleared", async () => {
		items = [cloudRow({ status: "unread" })];
		markNotificationsRead.mockRejectedValue(new CloudCpError("The notification was not found.", { status: 404 }));
		const { result } = renderCloudNotifications();
		await waitFor(() => expect(result.current.items).toHaveLength(1));

		await act(() => result.current.clearOne(items[0]));

		expect(markNotificationsRead).toHaveBeenCalledWith("org-1", ["cntf_1"]);
		expect(result.current.items).toHaveLength(0);
	});

		it("puts the row back when marking it read fails", async () => {
			items = [cloudRow({ status: "unread" })];
			markNotificationsRead.mockRejectedValue(new CloudCpError("Service unavailable.", { status: 503 }));
			const { result } = renderCloudNotifications();
			await waitFor(() => expect(result.current.items).toHaveLength(1));

		await act(() => expect(result.current.clearOne(items[0])).rejects.toThrow("Service unavailable."));

			expect(result.current.items).toHaveLength(1);
		});

		it("puts all rows back when marking all read fails", async () => {
			items = [cloudRow({ status: "unread" })];
			markNotificationsRead.mockRejectedValue(new CloudCpError("Service unavailable.", { status: 503 }));
			const { result } = renderCloudNotifications();
			await waitFor(() => expect(result.current.items).toHaveLength(1));

			await act(() => expect(result.current.clearAll()).rejects.toThrow("Service unavailable."));

			expect(markNotificationsRead).toHaveBeenCalledWith("org-1");
			expect(result.current.items).toHaveLength(1);
			expect(window.localStorage.getItem("ao.cloudNotifications.cleared:https://cloud.test:org-1:user-1")).toBeNull();
		});

		it("scopes cleared rows to the signed-in cloud user", async () => {
			const first = renderCloudNotifications("user-1");
		await waitFor(() => expect(first.result.current.items).toHaveLength(1));
		await act(() => first.result.current.clearAll());
		expect(first.result.current.items).toHaveLength(0);
		first.unmount();

		const second = renderCloudNotifications("user-2");
			await waitFor(() => expect(second.result.current.items).toHaveLength(1));
		});

		it("does not show another user's cached rows when accounts share an org", async () => {
			const firstRow = cloudRow({ id: "cntf_private_a", title: "Private for A" });
			const secondRow = cloudRow({ id: "cntf_private_b", title: "Private for B" });
			let finishSecondFetch: () => void = () => undefined;
			const secondFetchPending = new Promise<void>((resolve) => { finishSecondFetch = resolve; });
			listNotifications
				.mockResolvedValueOnce({ items: [firstRow], unreadCount: 0, page: { hasMore: false }, latestSequence: 0 })
				.mockImplementationOnce(async () => {
					await secondFetchPending;
					return { items: [secondRow], unreadCount: 0, page: { hasMore: false }, latestSequence: 0 };
				});
			const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			const first = renderCloudNotifications("user-1", queryClient);
			await waitFor(() => expect(first.result.current.items).toEqual([firstRow]));
			first.unmount();

			const second = renderCloudNotifications("user-2", queryClient);
			expect(second.result.current.items).toEqual([]);
			expect(second.result.current.data).toBeUndefined();
			await act(async () => { finishSecondFetch(); });
			await waitFor(() => expect(second.result.current.items).toEqual([secondRow]));
		});

	it("keeps a re-raised row visible after it is read again", async () => {
		const { result } = renderCloudNotifications();
		await waitFor(() => expect(result.current.items).toHaveLength(1));
		await act(() => result.current.clearAll());
		expect(result.current.items).toHaveLength(0);

		// Re-raised in place: back to unread with a newer updatedAt.
		items = [cloudRow({ status: "unread", updatedAt: "2026-07-21T12:00:00Z" })];
		await act(() => result.current.refetch());
		await waitFor(() => expect(result.current.items).toHaveLength(1));

		// Opening the panel marks it read, which must not hide it again.
		items = [cloudRow({ status: "read", updatedAt: "2026-07-21T12:05:00Z" })];
		await act(() => result.current.refetch());
		await waitFor(() => expect(result.current.items[0]?.status).toBe("read"));
		expect(result.current.items).toHaveLength(1);
	});
});

it("reconnects the notification stream after it closes and resumes after the last event", async () => {
	resetCloudInboxSupport();
	const listNotifications = vi.fn(async () => ({ items: [], unreadCount: 0, page: { hasMore: false }, latestSequence: 0 }));
	cloudCpMock.mockReturnValue({ client: { listNotifications, listMyNotifications: noInbox() }, ready: true, baseUrl: "https://cloud.test", userId: "user-1" });
	subscribeNotificationsMock.mockReset().mockImplementation(async (options?: { onEvent: (event: { sequence: number }) => void }) => {
		if (subscribeNotificationsMock.mock.calls.length === 1) options?.onEvent({ sequence: 42 });
	});
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client: queryClient }, children);
	const hook = renderHook(() => useCloudNotifications("all"), { wrapper });
	await waitFor(() => expect(subscribeNotificationsMock).toHaveBeenCalledTimes(2), { timeout: 2500 });
	expect(subscribeNotificationsMock.mock.calls[1]?.[0]).toMatchObject({ after: 42 });
	hook.unmount();
});

describe("a notification stream the control plane refuses", () => {
	const refused = (retryAfterMs: number) => new CloudCpError("Too many streams.", { status: 429, retryAfterMs });
	/** Until the signal aborts, as an open stream does. */
	const open = (signal?: AbortSignal) => new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve()));
	const noEvents = { items: [], hasMore: false };
	const listPage = (latestSequence: number) => ({ items: [], unreadCount: 0, page: { hasMore: false }, latestSequence });
	const created = (sequence: number) => ({
		sequence,
		orgId: "org-1",
		recipientUserId: "user-1",
		kind: "notification_created" as const,
		notification: cloudRow({ id: `cntf_${sequence}`, status: "unread" }),
		createdAt: "2026-07-21T10:00:00Z",
	});
	// The events read while refused: 60 s +-20% while active.
	const EARLIEST = 48_000;
	const LATEST = 72_000;

	function render(client: Record<string, unknown>) {
		cloudCpMock.mockReturnValue({ client, ready: true, baseUrl: "https://cloud.test", userId: "user-1" });
		// As the app's client: no read when the window gets the focus back.
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });
		const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client: queryClient }, children);
		return renderHook(() => useCloudNotifications("all"), { wrapper });
	}

	/** Runs timers and promises until `done`, a millisecond at a time. */
	async function until(done: () => boolean): Promise<void> {
		for (let i = 0; i < 1000 && !done(); i++) await vi.advanceTimersByTimeAsync(1);
		expect(done()).toBe(true);
	}

	/** Runs timers and promises up to `at` (Date.now() time). */
	const advanceTo = (at: number) => vi.advanceTimersByTimeAsync(at - Date.now());

	/** Hides or shows the page, as a hidden window does: nobody can see the app. */
	function setPageHidden(hidden: boolean): void {
		if (hidden) Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
		else Reflect.deleteProperty(document, "visibilityState");
		document.dispatchEvent(new Event("visibilitychange"));
	}

	/**
	 * A stream whose first open is refused with `first` and whose later opens
	 * stay open, unless `closes(call)`; `at.refused` says when it was refused.
	 */
	function refuseFirst(calls: () => number, first: CloudCpError, closes?: (call: number) => boolean) {
		const at = { refused: 0 };
		const impl = async (options?: { signal?: AbortSignal; onError?: (error: CloudCpError) => void }) => {
			const call = calls();
			if (call === 1) {
				at.refused = Date.now();
				options?.onError?.(first);
				return;
			}
			if (closes?.(call)) return;
			await open(options?.signal);
		};
		return { at, impl };
	}
	const meCalls = () => subscribeMyNotificationsMock.mock.calls.length;
	const orgCalls = () => subscribeNotificationsMock.mock.calls.length;

	let random: { mockRestore(): void } | undefined;

	beforeEach(() => {
		vi.useFakeTimers();
		// Half the 20% jitter on Retry-After; the usual backoff lands on its middle.
		random = vi.spyOn(Math, "random").mockReturnValue(0.5);
		resetCloudInboxSupport();
		subscribeNotificationsMock.mockReset();
		subscribeMyNotificationsMock.mockReset();
	});

	afterEach(() => {
		if (document.visibilityState === "hidden") setPageHidden(false);
		vi.useRealTimers();
		random?.mockRestore();
	});

	it("opens the /me stream again only after its Retry-After, plus up to 20%, reading its events meanwhile instead of the inbox", async () => {
		const listMyNotifications = vi.fn(async () => listPage(7));
		const listMyNotificationEvents = vi.fn(async (_after?: number) => noEvents);
		const { at, impl } = refuseFirst(meCalls, refused(300_000));
		subscribeMyNotificationsMock.mockImplementation(impl);
		const hook = render({ listMyNotifications, listMyNotificationEvents });
		await until(() => subscribeMyNotificationsMock.mock.calls.length === 1);
		// The inbox is read once at the refusal, as after any stream that fails.
		await until(() => listMyNotifications.mock.calls.length >= 2);
		const inboxReads = listMyNotifications.mock.calls.length;
		await advanceTo(at.refused + EARLIEST - 1);
		expect(listMyNotificationEvents).not.toHaveBeenCalled();
		await advanceTo(at.refused + LATEST);
		expect(listMyNotificationEvents).toHaveBeenCalledOnce();
		// 300 s plus 10%, not the 2 s backoff after one failure.
		await advanceTo(at.refused + 330_000 - 1);
		expect(subscribeMyNotificationsMock).toHaveBeenCalledOnce();
		const eventReads = listMyNotificationEvents.mock.calls.length;
		expect(eventReads).toBeGreaterThanOrEqual(Math.floor(330_000 / LATEST));
		expect(eventReads).toBeLessThanOrEqual(Math.floor(330_000 / EARLIEST));
		expect(listMyNotificationEvents.mock.calls.every(([after]) => after === 7)).toBe(true);
		expect(listMyNotifications).toHaveBeenCalledTimes(inboxReads);
		await vi.advanceTimersByTimeAsync(1);
		expect(subscribeMyNotificationsMock).toHaveBeenCalledTimes(2);
		// It resumes after what it read, without reading the inbox for a cursor.
		expect(subscribeMyNotificationsMock.mock.calls[1]?.[0]).toMatchObject({ after: 7 });
		expect(listMyNotifications).toHaveBeenCalledTimes(inboxReads);
		// Nothing on a timer while the stream is open.
		await vi.advanceTimersByTimeAsync(10 * 60_000);
		expect(listMyNotificationEvents).toHaveBeenCalledTimes(eventReads);
		expect(listMyNotifications).toHaveBeenCalledTimes(inboxReads);
		hook.unmount();
	});

	it("reads the inbox only when the events read returns events, publishes them for alerts, and resumes after the newest", async () => {
		const listMyNotifications = vi.fn(async () => listPage(7));
		const event = created(8);
		const listMyNotificationEvents = vi.fn(async (_after?: number) => (listMyNotificationEvents.mock.calls.length === 1 ? { items: [event], hasMore: false } : noEvents));
		const heard = vi.fn();
		const stop = subscribeLiveCloudNotificationEvents(heard);
		const { at, impl } = refuseFirst(meCalls, refused(300_000));
		subscribeMyNotificationsMock.mockImplementation(impl);
		const hook = render({ listMyNotifications, listMyNotificationEvents });
		await until(() => listMyNotifications.mock.calls.length >= 2);
		const inboxReads = listMyNotifications.mock.calls.length;
		await advanceTo(at.refused + LATEST);
		expect(listMyNotificationEvents).toHaveBeenCalledOnce();
		await until(() => listMyNotifications.mock.calls.length === inboxReads + 1);
		expect(heard).toHaveBeenCalledWith(event);
		await advanceTo(at.refused + 2 * LATEST);
		expect(listMyNotificationEvents.mock.calls[1]?.[0]).toBe(8);
		expect(listMyNotifications).toHaveBeenCalledTimes(inboxReads + 1);
		await advanceTo(at.refused + 330_000);
		expect(subscribeMyNotificationsMock.mock.calls[1]?.[0]).toMatchObject({ after: 8 });
		expect(listMyNotifications).toHaveBeenCalledTimes(inboxReads + 1);
		stop();
		hook.unmount();
	});

	it("publishes a mention resolved while the stream was refused as resolved, and one still waiting as it came", async () => {
		const mention = (sequence: number, row: Partial<CloudCpNotification> = {}) => ({ ...created(sequence), notification: cloudRow({ id: `cntf_${sequence}`, type: "mentioned", status: "unread", ...row }) });
		const events = [mention(8), mention(9), { ...mention(10, { id: "cntf_8", resolvedAt: "2026-07-21T10:01:00Z" }), kind: "notification_resolved" as const }];
		const rows = [cloudRow({ id: "cntf_8", type: "mentioned", status: "unread", resolvedAt: "2026-07-21T10:01:00Z" }), cloudRow({ id: "cntf_9", type: "mentioned", status: "unread" })];
		const listMyNotificationEvents = vi.fn(async (_after?: number) => (listMyNotificationEvents.mock.calls.length === 1 ? { items: events, hasMore: false } : noEvents));
		const listMyNotifications = vi.fn(async () => (listMyNotificationEvents.mock.calls.length === 0 ? listPage(7) : { ...listPage(10), items: rows }));
		const alerts: string[] = [];
		const stop = subscribeLiveCloudNotificationEvents((event) => { if (shouldAlertCloudNotification(event)) alerts.push(event.notification.id); });
		const { at, impl } = refuseFirst(meCalls, refused(300_000));
		subscribeMyNotificationsMock.mockImplementation(impl);
		const hook = render({ listMyNotifications, listMyNotificationEvents });
		await until(() => listMyNotifications.mock.calls.length >= 2);
		await advanceTo(at.refused + LATEST);
		expect(alerts).toEqual(["cntf_9"]);
		stop();
		hook.unmount();
	});

	it("drops a read still under way when the stream opens again, which delivers its events", async () => {
		const listMyNotifications = vi.fn(async () => listPage(7));
		const event = created(8);
		let answer: (page: object) => void = () => {};
		const listMyNotificationEvents = vi.fn((_after?: number, _options?: { signal?: AbortSignal }) => new Promise((resolve) => { answer = resolve; }));
		const heard = vi.fn();
		const stop = subscribeLiveCloudNotificationEvents(heard);
		const { at, impl } = refuseFirst(meCalls, refused(120_000));
		subscribeMyNotificationsMock.mockImplementation(impl);
		const hook = render({ listMyNotifications, listMyNotificationEvents });
		await until(() => subscribeMyNotificationsMock.mock.calls.length === 1);
		await advanceTo(at.refused + 132_000 + 1);
		expect(subscribeMyNotificationsMock).toHaveBeenCalledTimes(2);
		expect(listMyNotificationEvents).toHaveBeenCalledOnce();
		expect(listMyNotificationEvents.mock.calls[0][1]?.signal?.aborted).toBe(true);
		answer({ items: [event], hasMore: false });
		await vi.advanceTimersByTimeAsync(1);
		expect(heard).not.toHaveBeenCalled();
		stop();
		hook.unmount();
	});

	it("goes on reading the events every 2 minutes while nobody can see the app, so alerts still come, and waits out the Retry-After", async () => {
		const event = created(8);
		const listMyNotificationEvents = vi.fn(async (_after?: number) => (listMyNotificationEvents.mock.calls.length === 1 ? { items: [event], hasMore: false } : noEvents));
		const heard = vi.fn();
		const stop = subscribeLiveCloudNotificationEvents(heard);
		const { at, impl } = refuseFirst(meCalls, refused(1_800_000));
		subscribeMyNotificationsMock.mockImplementation(impl);
		const hook = render({ listMyNotifications: vi.fn(async () => listPage(7)), listMyNotificationEvents });
		await until(() => subscribeMyNotificationsMock.mock.calls.length === 1);
		setPageHidden(true);
		await advanceTo(at.refused + 120_000 - 1);
		expect(listMyNotificationEvents).not.toHaveBeenCalled();
		await advanceTo(at.refused + 145_000);
		expect(listMyNotificationEvents).toHaveBeenCalledOnce();
		expect(heard).toHaveBeenCalledWith(event);
		await advanceTo(at.refused + 20 * 60_000);
		expect(listMyNotificationEvents.mock.calls.length).toBeGreaterThanOrEqual(8);
		expect(listMyNotificationEvents.mock.calls.length).toBeLessThanOrEqual(10);
		await advanceTo(at.refused + 1_980_000 - 1);
		expect(subscribeMyNotificationsMock).toHaveBeenCalledOnce();
		await vi.advanceTimersByTimeAsync(1);
		expect(subscribeMyNotificationsMock).toHaveBeenCalledTimes(2);
		stop();
		hook.unmount();
	});

	it("reads the events at once on coming back when a read is due", async () => {
		const listMyNotificationEvents = vi.fn(async (_after?: number) => noEvents);
		const { at, impl } = refuseFirst(meCalls, refused(1_800_000));
		subscribeMyNotificationsMock.mockImplementation(impl);
		const hook = render({ listMyNotifications: vi.fn(async () => listPage(7)), listMyNotificationEvents });
		await until(() => subscribeMyNotificationsMock.mock.calls.length === 1);
		setPageHidden(true);
		await advanceTo(at.refused + 100_000);
		expect(listMyNotificationEvents).not.toHaveBeenCalled();
		setPageHidden(false);
		await vi.advanceTimersByTimeAsync(0);
		expect(listMyNotificationEvents).toHaveBeenCalledOnce();
		hook.unmount();
	});

	it("does the same on an organization's stream, from the list's sequence before its first event", async () => {
		const listNotifications = vi.fn(async () => listPage(5));
		const listNotificationEvents = vi.fn(async (_orgId: string, _after?: number) => (listNotificationEvents.mock.calls.length === 1 ? { items: [created(6)], hasMore: false } : noEvents));
		// The stream it opens after the wait closes on its own.
		const { at, impl } = refuseFirst(orgCalls, refused(120_000), (call) => call === 2);
		subscribeNotificationsMock.mockImplementation(impl);
		const hook = render({ listNotifications, listMyNotifications: noInbox(), listNotificationEvents });
		await until(() => subscribeNotificationsMock.mock.calls.length === 1);
		// The list read at the refusal joins the first one when that is still under way.
		await vi.advanceTimersByTimeAsync(100);
		const listReads = listNotifications.mock.calls.length;
		await advanceTo(at.refused + LATEST);
		expect(listNotificationEvents).toHaveBeenCalledOnce();
		expect(listNotificationEvents.mock.calls[0]).toEqual(["org-1", 5, expect.anything()]);
		await until(() => listNotifications.mock.calls.length === listReads + 1);
		// 120 s plus 10%, not the 1 s it waits after a stream that closes.
		await advanceTo(at.refused + 132_000 - 1);
		expect(subscribeNotificationsMock).toHaveBeenCalledOnce();
		// Later reads found no events, so the list was not read again.
		expect(listNotifications).toHaveBeenCalledTimes(listReads + 1);
		await vi.advanceTimersByTimeAsync(1);
		expect(subscribeNotificationsMock).toHaveBeenCalledTimes(2);
		expect(subscribeNotificationsMock.mock.calls[1]?.[0]).toMatchObject({ after: 6 });
		// The wait belonged to that refusal: a stream that closes is opened again after the usual 1 s.
		const reopenedAt = Date.now();
		await advanceTo(reopenedAt + 1_000 - 1);
		expect(subscribeNotificationsMock).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(1);
		expect(subscribeNotificationsMock).toHaveBeenCalledTimes(3);
		hook.unmount();
	});

	it("reads the organization's list on the same timer where the control plane has no JSON events read", async () => {
		const listNotifications = vi.fn(async () => listPage(5));
		const listNotificationEvents = vi.fn(async (_orgId: string, _after?: number) => {
			throw new CloudCpError("Not found.", { status: 404 });
		});
		const { at, impl } = refuseFirst(orgCalls, refused(600_000));
		subscribeNotificationsMock.mockImplementation(impl);
		const hook = render({ listNotifications, listMyNotifications: noInbox(), listNotificationEvents });
		await until(() => subscribeNotificationsMock.mock.calls.length === 1);
		await vi.advanceTimersByTimeAsync(100);
		const listReads = listNotifications.mock.calls.length;
		await advanceTo(at.refused + LATEST);
		await until(() => listNotifications.mock.calls.length === listReads + 1);
		await advanceTo(at.refused + 2 * LATEST);
		await until(() => listNotifications.mock.calls.length >= listReads + 2);
		expect(listNotificationEvents).toHaveBeenCalledOnce();
		hook.unmount();
	});

	it("waits at most 30 minutes, plus up to 20%, however long Retry-After says", async () => {
		const { at, impl } = refuseFirst(orgCalls, refused(40 * 24 * 60 * 60_000));
		subscribeNotificationsMock.mockImplementation(impl);
		const hook = render({ listNotifications: vi.fn(async () => listPage(0)), listMyNotifications: noInbox(), listNotificationEvents: vi.fn(async () => noEvents) });
		await until(() => subscribeNotificationsMock.mock.calls.length === 1);
		await advanceTo(at.refused + 1_980_000 - 1);
		expect(subscribeNotificationsMock).toHaveBeenCalledOnce();
		await vi.advanceTimersByTimeAsync(1);
		expect(subscribeNotificationsMock).toHaveBeenCalledTimes(2);
		hook.unmount();
	});

	it("stops waiting and reading once the person signs out", async () => {
		const listMyNotifications = vi.fn(async () => listPage(7));
		const listMyNotificationEvents = vi.fn(async (_after?: number) => noEvents);
		const { at, impl } = refuseFirst(meCalls, refused(300_000));
		subscribeMyNotificationsMock.mockImplementation(impl);
		const hook = render({ listMyNotifications, listMyNotificationEvents });
		await until(() => subscribeMyNotificationsMock.mock.calls.length === 1);
		await advanceTo(at.refused + LATEST);
		const eventReads = listMyNotificationEvents.mock.calls.length;
		const inboxReads = listMyNotifications.mock.calls.length;
		cloudCpMock.mockReturnValue({ client: { listMyNotifications, listMyNotificationEvents }, ready: false, baseUrl: "https://cloud.test", userId: "" });
		hook.rerender();
		await vi.advanceTimersByTimeAsync(60 * 60_000);
		expect(listMyNotificationEvents).toHaveBeenCalledTimes(eventReads);
		expect(listMyNotifications).toHaveBeenCalledTimes(inboxReads);
		expect(subscribeMyNotificationsMock).toHaveBeenCalledOnce();
		hook.unmount();
	});

	it("opens the next person's stream at once, not after the wait the last person was given", async () => {
		const reads = { "user-1": vi.fn(async (_after?: number) => noEvents), "user-2": vi.fn(async (_after?: number) => noEvents) };
		const { at, impl } = refuseFirst(meCalls, refused(300_000));
		subscribeMyNotificationsMock.mockImplementation(impl);
		const hook = render({ listMyNotifications: vi.fn(async () => listPage(7)), listMyNotificationEvents: reads["user-1"] });
		await until(() => subscribeMyNotificationsMock.mock.calls.length === 1);
		await advanceTo(at.refused + 10_000);
		cloudCpMock.mockReturnValue({ client: { listMyNotifications: vi.fn(async () => listPage(3)), listMyNotificationEvents: reads["user-2"] }, ready: true, baseUrl: "https://cloud.test", userId: "user-2" });
		hook.rerender();
		await until(() => subscribeMyNotificationsMock.mock.calls.length === 2);
		// From the next person's own list, never the last person's sequence.
		expect(subscribeMyNotificationsMock.mock.calls[1]?.[0]).toMatchObject({ after: 3 });
		await vi.advanceTimersByTimeAsync(60 * 60_000);
		expect(subscribeMyNotificationsMock).toHaveBeenCalledTimes(2);
		expect(reads["user-1"]).not.toHaveBeenCalled();
		expect(reads["user-2"]).not.toHaveBeenCalled();
		hook.unmount();
	});

	it("keeps the usual backoff, and reads no events, for a failure that names no wait", async () => {
		const listNotificationEvents = vi.fn(async () => noEvents);
		const { at, impl } = refuseFirst(orgCalls, new CloudCpError("Unavailable.", { status: 503 }));
		subscribeNotificationsMock.mockImplementation(impl);
		const hook = render({ listNotifications: vi.fn(async () => listPage(0)), listMyNotifications: noInbox(), listNotificationEvents });
		await until(() => subscribeNotificationsMock.mock.calls.length === 1);
		// 1 s doubled by the failure, as on the /me stream.
		await advanceTo(at.refused + 2_000 - 1);
		expect(subscribeNotificationsMock).toHaveBeenCalledOnce();
		await vi.advanceTimersByTimeAsync(1);
		expect(subscribeNotificationsMock).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(10 * 60_000);
		expect(listNotificationEvents).not.toHaveBeenCalled();
		hook.unmount();
	});
});

describe("the personal inbox (/me)", () => {
	const page = (rows: CloudCpNotification[], latestSequence = 7) => ({
		items: rows,
		unreadCount: rows.filter((row) => row.status === "unread").length,
		page: { hasMore: false },
		latestSequence,
	});
	const mention = (overrides: Partial<CloudCpNotification> = {}) => cloudRow({
		id: "cntf_mention",
		orgId: "org-guest",
		sessionId: "session-9",
		projectId: "project-9",
		type: "mentioned",
		title: "Chen Li mentioned you",
		body: "Can you check the retry backoff before we merge? @Priya Shah",
		status: "unread",
		metadata: { authorUserId: "u-chen", authorName: "Chen Li", sequence: 42, turnId: "turn-1" },
		...overrides,
	});

	function renderInbox(client: Record<string, unknown>, options: { live?: boolean; status?: "all" | "unread" | "read" } = {}) {
		cloudCpMock.mockReturnValue({ client, ready: true, baseUrl: "https://cloud.test", userId: "user-1" });
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client: queryClient }, children);
		return { queryClient, ...renderHook(() => useCloudNotifications(options.status ?? "all", { live: options.live ?? false }), { wrapper }) };
	}

	it("lists only the status asked for from the inbox it reads whole", async () => {
		const read = cloudRow({ id: "cntf_read", status: "read" });
		const listMyNotifications = vi.fn(async () => page([mention(), read]));
		const unread = renderInbox({ listMyNotifications }, { status: "unread" });
		await waitFor(() => expect(unread.result.current.mode).toBe("inbox"));
		await waitFor(() => expect(unread.result.current.items.map((row) => row.id)).toEqual(["cntf_mention"]));
		unread.unmount();
		const readOnly = renderInbox({ listMyNotifications }, { status: "read" });
		await waitFor(() => expect(readOnly.result.current.items.map((row) => row.id)).toEqual(["cntf_read"]));
		readOnly.unmount();
		const all = renderInbox({ listMyNotifications });
		await waitFor(() => expect(all.result.current.items.map((row) => row.id)).toEqual(["cntf_mention", "cntf_read"]));
	});

	beforeEach(() => {
		window.localStorage.clear();
		resetCloudInboxSupport();
		subscribeMyNotificationsMock.mockReset().mockResolvedValue(undefined);
		subscribeNotificationsMock.mockClear();
		offered.mentions = true;
	});

	it("hides mention and thread rows, and leaves them out of the unread count, while mentions are not offered", async () => {
		offered.mentions = false;
		const reply = mention({ id: "cntf_reply", type: "aside_reply", title: "Dana Kim replied", metadata: { asideId: "a-1", replyId: "r-1", authorName: "Dana Kim", sequence: 42 } });
		const ready = cloudRow({ id: "cntf_ready", status: "unread" });
		const listMyNotifications = vi.fn(async () => ({ ...page([mention(), reply, ready]), unreadCount: 3 }));
		const { result } = renderInbox({ listMyNotifications });
		await waitFor(() => expect(result.current.items.map((row) => row.id)).toEqual(["cntf_ready"]));
		expect(result.current.unreadCount).toBe(1);
	});

	it("shows them and counts them while mentions are offered", async () => {
		const ready = cloudRow({ id: "cntf_ready", status: "unread" });
		const listMyNotifications = vi.fn(async () => ({ ...page([mention(), ready]), unreadCount: 2 }));
		const { result } = renderInbox({ listMyNotifications });
		await waitFor(() => expect(result.current.items.map((row) => row.id)).toEqual(["cntf_mention", "cntf_ready"]));
		expect(result.current.unreadCount).toBe(2);
	});

	it("lists the caller's notifications from every organization, a guest's mention included", async () => {
		const listMyNotifications = vi.fn(async () => page([mention()]));
		const listNotifications = vi.fn();
		const { result } = renderInbox({ listMyNotifications, listNotifications });
		await waitFor(() => expect(result.current.mode).toBe("inbox"));
		expect(result.current.items.map((row) => row.id)).toEqual(["cntf_mention"]);
		expect(result.current.data?.unreadCount).toBe(1);
		expect(listNotifications).not.toHaveBeenCalled();
	});

	it.each([404, 405, 501])("falls back to the organization's list when /me answers %i", async (status) => {
		const listMyNotifications = vi.fn().mockRejectedValue(new CloudCpError("No such route.", { status }));
		const listNotifications = vi.fn(async () => page([cloudRow()]));
		const { result } = renderInbox({ listMyNotifications, listNotifications });
		await waitFor(() => expect(result.current.mode).toBe("legacy"));
		await waitFor(() => expect(result.current.items.map((row) => row.id)).toEqual(["cntf_1"]));
		expect(listNotifications).toHaveBeenCalledWith("org-1", { status: "all" });
	});

	it("does not fall back for a 404 that names what was not found, or an outage", async () => {
		const listMyNotifications = vi.fn().mockRejectedValue(new CloudCpError("Gone.", { status: 404, code: "not_found" }));
		const listNotifications = vi.fn(async () => page([cloudRow()]));
		const { result } = renderInbox({ listMyNotifications, listNotifications });
		await waitFor(() => expect(listMyNotifications).toHaveBeenCalled());
		await act(async () => undefined);
		expect(result.current.mode).toBe("pending");
		expect(listNotifications).not.toHaveBeenCalled();
	});

	it("marks rows read by id, and all of them, through /me/notifications/state", async () => {
		const listMyNotifications = vi.fn(async () => page([mention()]));
		const changeMyNotificationState = vi.fn(async () => ({ updated: 1 }));
		const { result } = renderInbox({ listMyNotifications, changeMyNotificationState });
		await waitFor(() => expect(result.current.mode).toBe("inbox"));
		await act(() => result.current.markRead(["cntf_mention"]));
		expect(changeMyNotificationState).toHaveBeenCalledWith({ ids: ["cntf_mention"], read: true });
		await act(() => result.current.markAllRead());
		expect(changeMyNotificationState).toHaveBeenLastCalledWith({ all: true, read: true });
	});

	it("reads a session's mentions at once in the cache, then on the control plane", async () => {
		const listMyNotifications = vi.fn(async () => page([mention(), cloudRow({ id: "other", sessionId: "session-9", orgId: "org-guest", status: "unread" })]));
		let finish!: () => void;
		const changeMyNotificationState = vi.fn(() => new Promise<{ updated: number }>((resolve) => { finish = () => resolve({ updated: 1 }); }));
		const { result, queryClient } = renderInbox({ listMyNotifications, changeMyNotificationState });
		await waitFor(() => expect(result.current.mode).toBe("inbox"));
		const reading = readCloudSessionMentions(queryClient, { changeMyNotificationState }, "https://cloud.test", "user-1", "org-guest", "session-9");
		// Read before the control plane answers: no badge while the person is looking.
		const cached = queryClient.getQueryData<{ items: CloudCpNotification[]; unreadCount: number }>(cloudInboxQueryKey("https://cloud.test", "user-1"));
		expect(cached?.items.find((row) => row.id === "cntf_mention")?.status).toBe("read");
		// Only mentions: other kinds in the session keep their state.
		expect(cached?.items.find((row) => row.id === "other")?.status).toBe("unread");
		expect(cached?.unreadCount).toBe(1);
		expect(changeMyNotificationState).toHaveBeenCalledWith({ orgId: "org-guest", sessionId: "session-9", read: true });
		finish();
		await reading;
	});

	it("does not take a resolved mention off the unread count twice when the session reads it", async () => {
		const resolved = mention({ resolvedAt: "2026-11-13T10:10:00Z" });
		// The server's count already leaves the resolved mention out.
		const listMyNotifications = vi.fn(async () => ({ ...page([resolved, cloudRow({ id: "other", sessionId: "session-9", orgId: "org-guest", status: "unread" })]), unreadCount: 1 }));
		const changeMyNotificationState = vi.fn(async () => ({ updated: 1 }));
		const { result, queryClient } = renderInbox({ listMyNotifications, changeMyNotificationState });
		await waitFor(() => expect(result.current.mode).toBe("inbox"));
		const reading = readCloudSessionMentions(queryClient, { changeMyNotificationState }, "https://cloud.test", "user-1", "org-guest", "session-9");
		const cached = queryClient.getQueryData<{ items: CloudCpNotification[]; unreadCount: number }>(cloudInboxQueryKey("https://cloud.test", "user-1"));
		expect(cached?.items.find((row) => row.id === "cntf_mention")?.status).toBe("read");
		expect(cached?.unreadCount).toBe(1);
		await reading;
	});

	it("does not take a resolved hidden mention off the unread count while mentions are not offered", async () => {
		offered.mentions = false;
		const ready = cloudRow({ id: "cntf_ready", status: "unread" });
		const listMyNotifications = vi.fn(async () => ({ ...page([mention({ resolvedAt: "2026-11-13T10:10:00Z" }), ready]), unreadCount: 1 }));
		const { result } = renderInbox({ listMyNotifications });
		await waitFor(() => expect(result.current.items.map((row) => row.id)).toEqual(["cntf_ready"]));
		expect(result.current.unreadCount).toBe(1);
	});	it("drops a mention or aside reply from the bell once it is resolved, at once from its event", async () => {
		const first = mention({ metadata: { authorName: "Chen Li", sequence: 42, asideId: "a-1" } });
		const reply = mention({ id: "cntf_reply", type: "aside_reply", title: "Dana Kim replied in an aside", metadata: { asideId: "a-1", replyId: "r-1", authorName: "Dana Kim", sequence: 42 } });
		const second = mention({ id: "cntf_mention_2", metadata: { authorName: "Marco Rossi", sequence: 57, asideId: "a-2" } });
		const rows = [first, second, reply, cloudRow({ id: "kept", resolvedAt: "2026-07-21T10:05:00Z" })];
		const listMyNotifications = vi.fn(async () => page(rows, 41));
		let deliver!: (event: unknown) => void;
		subscribeMyNotificationsMock.mockImplementation(async (options) => {
			deliver = (event) => options?.onEvent(event);
			await new Promise<void>((resolve) => options?.signal?.addEventListener("abort", () => resolve()));
		});
		const hook = renderInbox({ listMyNotifications }, { live: true });
		await waitFor(() => expect(hook.result.current.items.map((row) => row.id)).toEqual(["cntf_mention", "cntf_mention_2", "cntf_reply", "kept"]));
		await waitFor(() => expect(subscribeMyNotificationsMock).toHaveBeenCalled());
		// The person replied in aside a-1: that aside's mention and reply rows resolve; a-2's stays.
		const resolvedAt = "2026-07-21T10:06:00Z";
		// The list is not read again in time: the events alone take the rows out.
		listMyNotifications.mockImplementation(() => new Promise(() => undefined));
		act(() => {
			deliver({ sequence: 42, orgId: "org-guest", recipientUserId: "user-1", kind: "notification_resolved", notification: { ...first, resolvedAt }, createdAt: resolvedAt });
			deliver({ sequence: 43, orgId: "org-guest", recipientUserId: "user-1", kind: "notification_resolved", notification: { ...reply, resolvedAt }, createdAt: resolvedAt });
		});
		await waitFor(() => expect(hook.result.current.items.map((row) => row.id)).toEqual(["cntf_mention_2", "kept"]));
		// The badge loses the two unread rows that left.
		expect(hook.result.current.data?.unreadCount).toBe(1);
		hook.unmount();
	});

	it("keeps other kinds in the bell after they resolve", () => {
		expect(activeCloudNotification({ type: "needs_input", resolvedAt: "2026-07-21T10:06:00Z" })).toBe(true);
		expect(activeCloudNotification({ type: "mentioned", resolvedAt: "2026-07-21T10:06:00Z" })).toBe(false);
		expect(activeCloudNotification({ type: "aside_reply", resolvedAt: undefined })).toBe(true);
	});

	it("streams /me events after the inbox's sequence and publishes them for alerts", async () => {
		const listMyNotifications = vi.fn(async () => page([], 41));
		const event = { sequence: 42, orgId: "org-guest", recipientUserId: "user-1", kind: "notification_created", notification: mention(), createdAt: "2026-07-21T10:00:00Z" };
		subscribeMyNotificationsMock.mockImplementation(async (options) => {
			options?.onEvent(event);
			await new Promise<void>((resolve) => options?.signal?.addEventListener("abort", () => resolve()));
		});
		const heard = vi.fn();
		const stop = subscribeLiveCloudNotificationEvents(heard);
		const hook = renderInbox({ listMyNotifications }, { live: true });
		await waitFor(() => expect(heard).toHaveBeenCalledWith(event));
		expect(subscribeMyNotificationsMock.mock.calls[0]?.[0]).toMatchObject({ baseUrl: "https://cloud.test", after: 41 });
		expect(subscribeNotificationsMock).not.toHaveBeenCalled();
		stop();
		hook.unmount();
	});
});

describe("a burst of stream events or hints", () => {
	/** Until the signal aborts, as an open stream does. */
	const open = (signal?: AbortSignal) => new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve()));
	const page = (latestSequence: number) => ({ items: [], unreadCount: 0, page: { hasMore: false }, latestSequence });
	const meEvent = (sequence: number) => ({ sequence, orgId: "org-1", recipientUserId: "user-1", kind: "notification_created", notification: cloudRow({ id: `cntf_${sequence}` }), createdAt: "2026-07-21T10:00:00Z" });

	/** A list read that answers only when the test releases it, as a slow control plane does. */
	function slowList(latestSequence: number) {
		const waiting: Array<() => void> = [];
		const read = vi.fn(() => new Promise<ReturnType<typeof page>>((resolve) => { waiting.push(() => resolve(page(latestSequence))); }));
		return { read, release: () => { for (const answer of waiting.splice(0)) answer(); } };
	}

	/** Renders the live list, and a session list query that counts its reads. */
	function render(client: Record<string, unknown>) {
		cloudCpMock.mockReturnValue({ client, ready: true, baseUrl: "https://cloud.test", userId: "user-1" });
		const sessionReads = vi.fn(async () => []);
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });
		const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client: queryClient }, children);
		const hook = renderHook(() => {
			useQuery({ queryKey: ["cloud-sessions"], queryFn: sessionReads });
			return useCloudNotifications("all");
		}, { wrapper });
		return { hook, sessionReads, queryClient };
	}

	/** Runs timers and promises until `done`, a millisecond at a time. */
	async function until(done: () => boolean): Promise<void> {
		for (let i = 0; i < 2000 && !done(); i++) await vi.advanceTimersByTimeAsync(1);
		expect(done()).toBe(true);
	}

	beforeEach(() => {
		vi.useFakeTimers();
		resetCloudInboxSupport();
		subscribeNotificationsMock.mockReset();
		subscribeMyNotificationsMock.mockReset();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("reads an organization's list once for a replay of past events, and once after it, with the stream opened after the list's sequence", async () => {
		const list = slowList(5);
		let emit: (event: { sequence: number }) => void = () => undefined;
		subscribeNotificationsMock.mockImplementation(async (options) => {
			emit = options?.onEvent ?? emit;
			await open(options?.signal);
		});
		const { hook, sessionReads } = render({ listNotifications: list.read, listMyNotifications: noInbox() });
		await until(() => list.read.mock.calls.length === 1);
		list.release();
		await until(() => subscribeNotificationsMock.mock.calls.length === 1);
		// It does not replay the organization's past events: it resumes after the list it shows.
		expect(subscribeNotificationsMock.mock.calls[0]?.[0]).toMatchObject({ after: 5 });
		expect(list.read).toHaveBeenCalledOnce();
		const sessions = sessionReads.mock.calls.length;

		// A replay of 500 events, as a stream opened without a cursor gets.
		for (let sequence = 6; sequence < 506; sequence++) emit({ sequence });
		await vi.advanceTimersByTimeAsync(10);
		// One read under way for the whole burst, not one per event.
		expect(list.read).toHaveBeenCalledTimes(2);
		expect(sessionReads).toHaveBeenCalledTimes(sessions + 1);
		list.release();
		// One more after it, a second after the first began, for the events it may have missed.
		await vi.advanceTimersByTimeAsync(980);
		expect(list.read).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(20);
		expect(list.read).toHaveBeenCalledTimes(3);
		expect(sessionReads).toHaveBeenCalledTimes(sessions + 2);
		list.release();
		await vi.advanceTimersByTimeAsync(10_000);
		expect(list.read).toHaveBeenCalledTimes(3);
		expect(sessionReads).toHaveBeenCalledTimes(sessions + 2);
		hook.unmount();
	});

	it("reads the inbox once for a burst of /me events, and once after it", async () => {
		const inbox = slowList(7);
		let emit: (event: unknown) => void = () => undefined;
		subscribeMyNotificationsMock.mockImplementation(async (options) => {
			emit = options?.onEvent ?? emit;
			await open(options?.signal);
		});
		const { hook } = render({ listMyNotifications: inbox.read });
		await until(() => inbox.read.mock.calls.length === 1);
		inbox.release();
		await until(() => subscribeMyNotificationsMock.mock.calls.length === 1);
		for (let sequence = 8; sequence < 58; sequence++) emit(meEvent(sequence));
		await vi.advanceTimersByTimeAsync(10);
		expect(inbox.read).toHaveBeenCalledTimes(2);
		inbox.release();
		await vi.advanceTimersByTimeAsync(1_000);
		expect(inbox.read).toHaveBeenCalledTimes(3);
		inbox.release();
		await vi.advanceTimersByTimeAsync(10_000);
		expect(inbox.read).toHaveBeenCalledTimes(3);
		hook.unmount();
	});

	it("opens the /me stream again after the newest event it heard, without reading the inbox for a cursor", async () => {
		const inbox = slowList(7);
		subscribeMyNotificationsMock.mockImplementation(async (options) => {
			// The first stream gives one event and closes.
			if (subscribeMyNotificationsMock.mock.calls.length === 1) {
				options?.onEvent(meEvent(9));
				return;
			}
			await open(options?.signal);
		});
		const { hook } = render({ listMyNotifications: inbox.read });
		await until(() => inbox.read.mock.calls.length === 1);
		inbox.release();
		await until(() => subscribeMyNotificationsMock.mock.calls.length === 2);
		expect(subscribeMyNotificationsMock.mock.calls[0]?.[0]).toMatchObject({ after: 7 });
		expect(subscribeMyNotificationsMock.mock.calls[1]?.[0]).toMatchObject({ after: 9 });
		hook.unmount();
	});

	it("alerts for what happened between two connections only when the inbox still has it to act on, with one read for all of it", async () => {
		const mention = (sequence: number, id = `cntf_${sequence}`) => ({ ...meEvent(sequence), notification: cloudRow({ id, type: "mentioned", status: "unread" }) });
		const row = (id: string, overrides: Partial<CloudCpNotification> = {}) => cloudRow({ id, type: "mentioned", status: "unread", ...overrides });
		const reads = { afterReplay: 0 };
		let replayed = false;
		const read = vi.fn(async () => {
			if (replayed) reads.afterReplay += 1;
			return replayed ? { ...page(12), items: [row("cntf_10", { resolvedAt: "2026-07-21T10:01:00Z" }), row("cntf_11", { status: "read" }), row("cntf_12")] } : page(7);
		});
		let emit: (event: unknown) => void = () => undefined;
		subscribeMyNotificationsMock.mockImplementation(async (options) => {
			// The first stream gives one event and closes; the second begins with what happened since.
			if (subscribeMyNotificationsMock.mock.calls.length === 1) {
				options?.onEvent(meEvent(9));
				return;
			}
			emit = options?.onEvent ?? emit;
			await open(options?.signal);
		});
		const alerts: string[] = [];
		const stop = subscribeLiveCloudNotificationEvents((event) => { if (shouldAlertCloudNotification(event)) alerts.push(event.notification.id); });
		const { hook } = render({ listMyNotifications: read });
		await until(() => subscribeMyNotificationsMock.mock.calls.length === 2);
		await vi.advanceTimersByTimeAsync(5_000);
		replayed = true;
		for (const event of [mention(10), mention(11), mention(12)]) emit(event);
		await vi.advanceTimersByTimeAsync(10);
		expect(alerts).toEqual(["cntf_12"]);
		expect(reads.afterReplay).toBe(1);
		// One that happens now alerts at once, without waiting for a read.
		emit({ ...mention(13), createdAt: new Date().toISOString() });
		expect(alerts).toEqual(["cntf_12", "cntf_13"]);
		stop();
		hook.unmount();
	});

	it("opens no organization stream without a cursor, and opens it after the list's sequence once a read gives one", async () => {
		let down = true;
		const listNotifications = vi.fn(async () => {
			if (down) throw new CloudCpError("Unavailable.", { status: 503 });
			return page(12);
		});
		subscribeNotificationsMock.mockImplementation(async (options) => { await open(options?.signal); });
		const { hook } = render({ listNotifications, listMyNotifications: noInbox() });
		await vi.advanceTimersByTimeAsync(10_000);
		// The control plane would replay every past event to a connection that names no start.
		expect(subscribeNotificationsMock).not.toHaveBeenCalled();
		// It tries again after a pause that doubles (2, 4, 8 s), not every second.
		expect(listNotifications.mock.calls.length).toBeLessThanOrEqual(8);
		down = false;
		await vi.advanceTimersByTimeAsync(40_000);
		expect(subscribeNotificationsMock).toHaveBeenCalledOnce();
		expect(subscribeNotificationsMock.mock.calls[0]?.[0]).toMatchObject({ after: 12 });
		hook.unmount();
	});

	it("reads once for a hint however many terminals deliver it, and once (and once after) for a run of hints", async () => {
		const inbox = slowList(7);
		subscribeMyNotificationsMock.mockImplementation(async (options) => { await open(options?.signal); });
		const { hook, queryClient } = render({ listMyNotifications: inbox.read });
		await until(() => inbox.read.mock.calls.length === 1);
		inbox.release();
		await until(() => subscribeMyNotificationsMock.mock.calls.length === 1);
		const hint = (eventId: string) => { for (const listener of [...hints.listeners]) listener({ eventId }); };

		// The same hint on five terminal sockets.
		for (let socket = 0; socket < 5; socket++) hint("evt-1");
		await vi.advanceTimersByTimeAsync(10);
		expect(inbox.read).toHaveBeenCalledTimes(2);
		inbox.release();
		await vi.advanceTimersByTimeAsync(5_000);
		expect(inbox.read).toHaveBeenCalledTimes(2);

		// Fifty hints for 25 events, each delivered twice.
		for (let id = 2; id < 52; id++) hint(`evt-${2 + (id % 25)}`);
		await vi.advanceTimersByTimeAsync(10);
		expect(inbox.read).toHaveBeenCalledTimes(3);
		inbox.release();
		await vi.advanceTimersByTimeAsync(1_000);
		expect(inbox.read).toHaveBeenCalledTimes(4);
		inbox.release();
		await vi.advanceTimersByTimeAsync(10_000);
		expect(inbox.read).toHaveBeenCalledTimes(4);

		// A hint while the list is being read for another reason joins that read instead of starting another.
		void queryClient.refetchQueries({ queryKey: cloudInboxQueryKey("https://cloud.test", "user-1") });
		await vi.advanceTimersByTimeAsync(10);
		expect(inbox.read).toHaveBeenCalledTimes(5);
		hint("evt-99");
		await vi.advanceTimersByTimeAsync(2_000);
		expect(inbox.read).toHaveBeenCalledTimes(5);
		inbox.release();
		hook.unmount();
	});

	it("reads once more after a read that was under way when an event came, which may not have it", async () => {
		const inbox = slowList(7);
		let emit: (event: unknown) => void = () => undefined;
		subscribeMyNotificationsMock.mockImplementation(async (options) => {
			emit = options?.onEvent ?? emit;
			await open(options?.signal);
		});
		const { hook, queryClient } = render({ listMyNotifications: inbox.read });
		await until(() => inbox.read.mock.calls.length === 1);
		inbox.release();
		await until(() => subscribeMyNotificationsMock.mock.calls.length === 1);

		// The window's focus reads the inbox; the event comes before the answer.
		void queryClient.refetchQueries({ queryKey: cloudInboxQueryKey("https://cloud.test", "user-1") });
		await vi.advanceTimersByTimeAsync(10);
		emit(meEvent(8));
		await vi.advanceTimersByTimeAsync(10);
		expect(inbox.read).toHaveBeenCalledTimes(2);
		inbox.release();
		await vi.advanceTimersByTimeAsync(1_000);
		expect(inbox.read).toHaveBeenCalledTimes(3);
		inbox.release();
		await vi.advanceTimersByTimeAsync(10_000);
		expect(inbox.read).toHaveBeenCalledTimes(3);
		hook.unmount();
	});

	it("reads again after a refresh that failed, and nothing more once the list is closed", async () => {
		const inbox = slowList(7);
		let emit: (event: unknown) => void = () => undefined;
		subscribeMyNotificationsMock.mockImplementation(async (options) => {
			emit = options?.onEvent ?? emit;
			await open(options?.signal);
		});
		const { hook } = render({ listMyNotifications: inbox.read });
		await until(() => inbox.read.mock.calls.length === 1);
		inbox.release();
		await until(() => subscribeMyNotificationsMock.mock.calls.length === 1);

		// The refresh and its three retries all fail.
		for (let attempt = 0; attempt < 4; attempt++) inbox.read.mockRejectedValueOnce(new CloudCpError("Unavailable.", { status: 503 }));
		emit(meEvent(8));
		await vi.advanceTimersByTimeAsync(10_000);
		const failed = inbox.read.mock.calls.length;
		expect(failed).toBe(5);
		emit(meEvent(9));
		await until(() => inbox.read.mock.calls.length === failed + 1);

		// Closed (or signed out) with a read under way and one more owed after it.
		emit(meEvent(10));
		hook.unmount();
		inbox.release();
		emit(meEvent(11));
		await vi.advanceTimersByTimeAsync(10_000);
		expect(inbox.read).toHaveBeenCalledTimes(failed + 1);
		expect(hints.listeners.size).toBe(0);
	});
});
