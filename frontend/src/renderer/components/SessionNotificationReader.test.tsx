import { act, render, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NotificationDTO, NotificationsCache, NotificationsPage } from "../lib/notifications";
import { unreadNotificationsQueryKey } from "../lib/notifications";
import { remoteNotificationsQueryKey } from "../hooks/useRemoteNotifications";
import { useUiStore } from "../stores/ui-store";
import { SessionNotificationReader } from "./SessionNotificationReader";

const mocks = vi.hoisted(() => ({
	attentive: true,
	markAllNotificationsRead: vi.fn(),
	markRemoteNotificationsRead: vi.fn(),
}));
vi.mock("../hooks/useWindowAttention", () => ({ useWindowAttention: () => mocks.attentive }));
vi.mock("../lib/notifications", async (importOriginal) => ({
	...(await importOriginal<typeof import("../lib/notifications")>()),
	markAllNotificationsRead: mocks.markAllNotificationsRead,
	reconcileNotifications: async () => undefined,
}));
vi.mock("../hooks/useRemoteNotifications", async (importOriginal) => ({
	...(await importOriginal<typeof import("../hooks/useRemoteNotifications")>()),
	markRemoteNotificationsRead: mocks.markRemoteNotificationsRead,
}));

const row = (id: string, sessionId: string, status: "unread" | "read" = "unread") => ({
	id, sessionId, status, type: "needs_input", title: "Needs input", body: "",
	createdAt: "2026-12-14T10:00:00Z", projectId: "proj",
}) as unknown as NotificationDTO;
const page = (notifications: NotificationDTO[]): NotificationsPage => ({
	notifications,
	unreadCount: notifications.filter((item) => item.status === "unread").length,
	unresolvedCount: 0,
}) as NotificationsPage;
const cache = (notifications: NotificationDTO[]): NotificationsCache => ({ pageParams: [""], pages: [page(notifications)] });

function mount(queryClient: QueryClient, props: Parameters<typeof SessionNotificationReader>[0]) {
	return render(
		<QueryClientProvider client={queryClient}>
			<SessionNotificationReader {...props} />
		</QueryClientProvider>,
	);
}

beforeEach(() => {
	mocks.attentive = true;
	mocks.markAllNotificationsRead.mockReset().mockImplementation(async (ids: string[]) => ids.length);
	mocks.markRemoteNotificationsRead.mockReset().mockResolvedValue(undefined);
	useUiStore.setState({ settingsModal: null });
});

describe("SessionNotificationReader", () => {
	it("reads the open session's unread notifications and drops them from the badge count", async () => {
		const queryClient = new QueryClient();
		queryClient.setQueryData(unreadNotificationsQueryKey, cache([row("a", "s-1"), row("b", "s-2"), row("c", "s-1")]));
		mount(queryClient, { sessionId: "s-1" });
		await waitFor(() => expect(mocks.markAllNotificationsRead).toHaveBeenCalledTimes(1));
		expect([...mocks.markAllNotificationsRead.mock.calls[0][0]].sort()).toEqual(["a", "c"]);
		await waitFor(() => expect(queryClient.getQueryData<NotificationsCache>(unreadNotificationsQueryKey)?.pages[0].unreadCount).toBe(1));
	});

	it("reads one that arrives while the session is on screen", async () => {
		const queryClient = new QueryClient();
		queryClient.setQueryData(unreadNotificationsQueryKey, cache([]));
		mount(queryClient, { sessionId: "s-1" });
		await act(async () => undefined);
		expect(mocks.markAllNotificationsRead).not.toHaveBeenCalled();
		act(() => queryClient.setQueryData(unreadNotificationsQueryKey, cache([row("new", "s-1")])));
		await waitFor(() => expect(mocks.markAllNotificationsRead).toHaveBeenCalledWith(["new"]));
	});

	it("waits while the window is not in front or the conversation is covered", async () => {
		const queryClient = new QueryClient();
		queryClient.setQueryData(unreadNotificationsQueryKey, cache([row("a", "s-1")]));
		mocks.attentive = false;
		const view = mount(queryClient, { sessionId: "s-1" });
		await act(async () => undefined);
		mocks.attentive = true;
		view.rerender(
			<QueryClientProvider client={queryClient}>
				<SessionNotificationReader conversationShown={false} sessionId="s-1" />
			</QueryClientProvider>,
		);
		await act(async () => undefined);
		expect(mocks.markAllNotificationsRead).not.toHaveBeenCalled();
		view.rerender(
			<QueryClientProvider client={queryClient}>
				<SessionNotificationReader sessionId="s-1" />
			</QueryClientProvider>,
		);
		await waitFor(() => expect(mocks.markAllNotificationsRead).toHaveBeenCalledWith(["a"]));
	});

	it("waits while project Settings covers the session", async () => {
		const queryClient = new QueryClient();
		queryClient.setQueryData(unreadNotificationsQueryKey, cache([row("a", "s-1")]));
		act(() => useUiStore.getState().openProjectSettings("proj"));
		mount(queryClient, { sessionId: "s-1" });
		await act(async () => undefined);
		expect(mocks.markAllNotificationsRead).not.toHaveBeenCalled();
		act(() => useUiStore.setState({ settingsModal: null }));
		await waitFor(() => expect(mocks.markAllNotificationsRead).toHaveBeenCalledWith(["a"]));
	});

	it("reads a remote session's notifications on its host", async () => {
		const queryClient = new QueryClient();
		queryClient.setQueryData(remoteNotificationsQueryKey("host-1", "unread"), page([row("r", "s-9"), row("x", "s-8")]));
		queryClient.setQueryData(unreadNotificationsQueryKey, cache([row("local", "s-9")]));
		mount(queryClient, { sessionId: "s-9", hostId: "host-1" });
		await waitFor(() => expect(mocks.markRemoteNotificationsRead).toHaveBeenCalledWith("host-1", ["r"], queryClient));
		expect(mocks.markAllNotificationsRead).not.toHaveBeenCalled();
	});
});
