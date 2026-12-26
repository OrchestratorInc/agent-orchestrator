import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { aoBridge } from "../lib/bridge";
import type { CloudCpNotification } from "../lib/cloud-cp/types";
import {
	applyNotificationsCleared,
	type NotificationDTO,
	type NotificationListStatus,
} from "../lib/notifications";
import { useUiStore } from "../stores/ui-store";
import { useNotificationPreferencesStore } from "../stores/notification-preferences-store";
import { SidebarToastProvider, SidebarToastSlot } from "./SidebarToastSlot";
import { useSidebarViewStore } from "../stores/sidebar-view-store";
import { NotificationCenter, NotificationRuntime } from "./NotificationCenter";
import { clearMentionFocus, peekMentionFocus } from "../lib/cloud-mention-open";
import { peekOpenAside, resetOpenAsides } from "../lib/cloud-asides";
import { TooltipProvider } from "./ui/tooltip";

const {
	clearAllMock,
	clearOneMock,
	cloudNotificationsMock,
	connectMock,
	fetchNextPageMock,
	markAllMock,
	navigateMock,
	notificationQueryMock,
	paramsMock,
	restoreSessionMock,
	workspaceQueryMock,
} = vi.hoisted(() => ({
	clearAllMock: vi.fn(),
	clearOneMock: vi.fn(),
	cloudNotificationsMock: vi.fn(),
	connectMock: vi.fn(),
	fetchNextPageMock: vi.fn(),
	markAllMock: vi.fn(),
	navigateMock: vi.fn(),
	notificationQueryMock: vi.fn(),
	paramsMock: vi.fn(),
	restoreSessionMock: vi.fn(),
	workspaceQueryMock: vi.fn(),
}));

const allNotifications: NotificationDTO[] = [
	{
		id: "ntf_2",
		sessionId: "sess-2",
		projectId: "proj-1",
		prUrl: "https://github.com/acme/app/pull/67",
		type: "ready_to_merge",
		title: "Fix checkout totals · PR #67",
		body: "PR from session Checkout flow is ready to merge. CI passed with no blocking review feedback.",
		status: "unread",
		createdAt: "2026-07-21T11:00:00Z",
		target: { kind: "pr", sessionId: "sess-2", prUrl: "https://github.com/acme/app/pull/67" },
	},
	{
		id: "ntf_1",
		sessionId: "sess-1",
		projectId: "proj-1",
		prUrl: "",
		type: "needs_input",
		title: "Checkout flow needs input",
		body: "The agent is waiting for your response.",
		status: "unread",
		createdAt: "2026-07-21T10:00:00Z",
		target: { kind: "session", sessionId: "sess-1" },
	},
	{
		id: "ntf_4",
		sessionId: "sess-4",
		projectId: "proj-1",
		prUrl: "",
		type: "needs_input",
		title: "Docs sweep needs input",
		body: "The agent is still waiting for your response.",
		status: "read",
		createdAt: "2026-07-20T09:00:00Z",
		target: { kind: "session", sessionId: "sess-4" },
	},
	{
		id: "ntf_dead",
		sessionId: "sess-dead",
		projectId: "proj-1",
		prUrl: "",
		// needs_input: an agent is genuinely paused waiting on this session, so a
		// terminated backing session should still require restore before opening.
		type: "needs_input",
		title: "PR #9 merged",
		body: "The agent session has ended.",
		status: "read",
		createdAt: "2026-07-19T09:00:00Z",
		target: { kind: "session", sessionId: "sess-dead" },
	},
];

const unreadNotifications = allNotifications.filter((item) => item.status === "unread");

const cloudNotifications: CloudCpNotification[] = [
	{
		id: "cntf_ready",
		source: "cloud",
		orgId: "org-1",
		projectId: "cproj-1",
		sessionId: "csess-1",
		type: "ready_to_merge",
		title: "Pull request ready to merge",
		body: "acme/cloud#8 is ready to merge.",
		status: "unread",
		createdAt: "2026-07-21T10:30:00Z",
		updatedAt: "2026-07-21T10:30:00Z",
	},
	{
		id: "cntf_gone",
		source: "cloud",
		orgId: "org-1",
		projectId: "cproj-1",
		sessionId: "csess-gone",
		type: "review_feedback",
		title: "Review changes requested",
		body: "acme/cloud#2 has unresolved review feedback.",
		status: "read",
		createdAt: "2026-07-20T12:00:00Z",
		updatedAt: "2026-07-20T12:00:00Z",
	},
];

const cloudMarkAllReadMock = vi.fn();
const cloudMarkReadMock = vi.fn();
const cloudClearAllMock = vi.fn();
const cloudClearOneMock = vi.fn();

function cloudNotificationsResult(items: CloudCpNotification[]) {
	return {
		data: { items, unreadCount: items.filter((item) => item.status === "unread").length },
		items,
		unreadCount: items.filter((item) => item.status === "unread").length,
		isLoading: false,
		markAllRead: cloudMarkAllReadMock,
		markRead: cloudMarkReadMock,
		clearAll: cloudClearAllMock,
		clearOne: cloudClearOneMock,
	};
}

const emptyCloudResult = cloudNotificationsResult([]);

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => navigateMock, useParams: () => paramsMock() }));

vi.mock("../hooks/useNotificationsQuery", () => ({
	useClearAllNotificationsMutation: () => ({ isPending: false, mutateAsync: clearAllMock }),
	useClearNotificationMutation: () => ({ isPending: false, mutateAsync: clearOneMock, variables: undefined }),
	useMarkAllNotificationsReadMutation: () => ({ isPending: false, mutateAsync: markAllMock }),
	useNotificationsQuery: (status: NotificationListStatus, enabled?: boolean) => notificationQueryMock(status, enabled),
}));

vi.mock("../hooks/useCloudNotifications", () => ({
	useCloudNotifications: (status: "all" | "unread" | "read") => cloudNotificationsMock(status),
}));

vi.mock("../hooks/useRestoreSession", () => ({
	useRestoreSession: () => restoreSessionMock,
}));

vi.mock("../hooks/useWorkspaceQuery", () => ({
	useWorkspaceQuery: () => workspaceQueryMock(),
	useRemoteWorkspaces: () => ({ data: [], failedHostIds: [], loadedProjectHostIds: [], loadedSessionHostIds: [], refetch: vi.fn() }),
	workspaceQueryKey: ["workspaces"],
	workspaceQueryKeyForHost: (hostId?: string) => (hostId ? ["remote-workspaces", hostId] : ["workspaces"]),
	cloudSessionsQueryKey: ["cloud-sessions"],
	cachedRemoteWorkspaces: () => undefined,
}));

vi.mock("../lib/notifications", async (importOriginal) => ({
	...((await importOriginal()) as object),
	createNotificationsTransport: (...args: unknown[]) => {
		connectMock(...args);
		return { connect: () => undefined };
	},
}));

function renderNotificationCenter(
	queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
	placement?: "topbar" | "footer" | "rail",
) {
	return render(
		<QueryClientProvider client={queryClient}>
			<TooltipProvider>
				<NotificationCenter placement={placement} />
			</TooltipProvider>
		</QueryClientProvider>,
	);
}

function rowOf(title: string) {
	return screen.getByText(title).closest<HTMLElement>("[role=listitem]")!;
}

function swipeRight(element: HTMLElement) {
	for (const deltaX of [-20, -40, -60]) element.dispatchEvent(new WheelEvent("wheel", { deltaX, deltaMode: WheelEvent.DOM_DELTA_PIXEL }));
}

async function clickOpen() {
	const trigger = screen.getByRole("button", { name: /unread notifications/ });
	await userEvent.click(trigger);
	await screen.findByRole("dialog", { name: "Notifications" });
	return trigger;
}

function notificationQueryResult(
	status: NotificationListStatus,
	overrides: Partial<{
		hasNextPage: boolean;
		isError: boolean;
		isFetchNextPageError: boolean;
		isFetchingNextPage: boolean;
		isLoading: boolean;
	}> = {},
) {
	const hasNextPage = overrides.hasNextPage ?? false;
	const notifications = status === "unread" ? unreadNotifications : status === "all" ? allNotifications : [];
	return {
		data: {
			pageParams: [""],
			pages: [
				{
					notifications,
					nextCursor: hasNextPage ? "older" : undefined,
					unreadCount: unreadNotifications.length,
					unresolvedCount: 2,
				},
			],
		},
		fetchNextPage: fetchNextPageMock,
		hasNextPage,
		isError: false,
		isFetchNextPageError: false,
		isFetchingNextPage: false,
		isLoading: false,
		...overrides,
	};
}

const stableUnreadQuery = notificationQueryResult("unread");
const stableAllQuery = notificationQueryResult("all");

beforeEach(() => {
	clearAllMock
		.mockReset()
		.mockResolvedValue({ clearId: "clear-1", clearEpoch: "epoch-1", clearSequence: 1, clearedCount: 4 });
	clearOneMock.mockReset().mockResolvedValue(allNotifications[0]);
	cloudMarkAllReadMock.mockReset().mockResolvedValue(undefined);
	cloudMarkReadMock.mockReset().mockResolvedValue(undefined);
	cloudClearAllMock.mockReset().mockResolvedValue(undefined);
	cloudClearOneMock.mockReset().mockResolvedValue(undefined);
	cloudNotificationsMock.mockReset().mockReturnValue(emptyCloudResult);
	connectMock.mockReset();
	paramsMock.mockReset().mockReturnValue({});
	useUiStore.setState({ visibleTerminalKindBySession: {}, developerMode: false, notificationsRevamp: false });
	useNotificationPreferencesStore.setState({ enabled: true, filters: { mutedKinds: [], mutedSources: [] }, loaded: true });
	fetchNextPageMock.mockReset().mockResolvedValue(undefined);
	markAllMock.mockReset().mockResolvedValue(0);
	navigateMock.mockReset();
	restoreSessionMock.mockReset().mockResolvedValue({ status: "success" });
	workspaceQueryMock.mockReset().mockReturnValue({
		data: [
			{
				id: "proj-1",
				name: "acme/app",
				sessions: [
					{ id: "sess-1", isTerminated: false, status: "needs_input", title: "Checkout flow" },
					{ id: "sess-2", isTerminated: false, status: "ready_to_merge", title: "Checkout flow" },
					{ id: "sess-4", isTerminated: false, status: "needs_input", title: "Docs sweep" },
					{ id: "sess-dead", isTerminated: true, status: "terminated", title: "Old PR" },
				],
			},
		],
		isError: false,
		isPending: false,
		isSuccess: true,
		refetch: vi.fn(),
	});
	notificationQueryMock.mockReset().mockImplementation((status: NotificationListStatus) =>
		status === "unread" ? stableUnreadQuery : status === "all" ? stableAllQuery : notificationQueryResult(status),
	);
	vi.spyOn(window, "open").mockImplementation(() => null);
});

// The runtime tells the transport which session the user is actually watching.
// Being on the session route is not enough: the pane shows one terminal at a
// time, so a shell or reviewer tab hides the agent while the URL is unchanged.
describe("NotificationRuntime", () => {
	function renderRuntime() {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(
			<QueryClientProvider client={queryClient}>
				<NotificationRuntime />
			</QueryClientProvider>,
		);
		return connectMock.mock.calls[0][1] as () => string | undefined;
	}

	it("reports the session while its agent terminal is the one on screen", () => {
		paramsMock.mockReturnValue({ sessionId: "sess-1" });
		useUiStore.setState({ visibleTerminalKindBySession: { "sess-1": "worker" } });

		expect(renderRuntime()()).toBe("sess-1");
	});

	it.each(["shell", "reviewer"] as const)("reports nothing while a %s terminal covers the agent", (kind) => {
		paramsMock.mockReturnValue({ sessionId: "sess-1" });
		useUiStore.setState({ visibleTerminalKindBySession: { "sess-1": kind } });

		expect(renderRuntime()()).toBeUndefined();
	});

	it("reports nothing while Settings covers the session", () => {
		paramsMock.mockReturnValue({ sessionId: "sess-1" });
		useUiStore.setState({ visibleTerminalKindBySession: { "sess-1": "worker" }, settingsModal: { scope: "global" } as never });

		expect(renderRuntime()()).toBeUndefined();
		useUiStore.setState({ settingsModal: null });
	});

	it("reports nothing off a session route", () => {
		paramsMock.mockReturnValue({});
		useUiStore.setState({ visibleTerminalKindBySession: { "sess-1": "worker" } });

		expect(renderRuntime()()).toBeUndefined();
	});

	// The transport connects once and outlives navigation, so the getter has to
	// read live state rather than close over the value it was created with.
	it("tracks tab switches without reconnecting the stream", () => {
		paramsMock.mockReturnValue({ sessionId: "sess-1" });
		useUiStore.setState({ visibleTerminalKindBySession: { "sess-1": "worker" } });
		const getVisibleAgentSessionId = renderRuntime();

		useUiStore.setState({ visibleTerminalKindBySession: { "sess-1": "shell" } });
		expect(getVisibleAgentSessionId()).toBeUndefined();

		useUiStore.setState({ visibleTerminalKindBySession: { "sess-1": "worker" } });
		expect(getVisibleAgentSessionId()).toBe("sess-1");
		expect(connectMock).toHaveBeenCalledTimes(1);
	});
});

describe("NotificationCenter", () => {
	it("subscribes to workspace metadata only while the panel is open", async () => {
		renderNotificationCenter();

		expect(workspaceQueryMock).not.toHaveBeenCalled();
		await clickOpen();
		expect(workspaceQueryMock).toHaveBeenCalledTimes(1);
	});

	it("uses the compact topbar bell and unread badge sizing", () => {
		renderNotificationCenter();
		const trigger = screen.getByRole("button", { name: /unread notifications/ });
		const bell = trigger.querySelector("svg");
		const badge = trigger.querySelector("span:not([data-nav-row-highlight]):not([data-bell-ring])");

		expect(bell?.classList.contains("size-icon-md")).toBe(true);
		expect(badge?.classList.contains("h-3")).toBe(true);
		expect(badge?.classList.contains("min-w-3")).toBe(true);
		expect(badge?.classList.contains("text-glyph-xs")).toBe(true);
	});

	it("opens once on click without a hover/focus remount and dismisses outside", async () => {
		renderNotificationCenter();
		const trigger = screen.getByRole("button", { name: /unread notifications/ });
		fireEvent.mouseEnter(trigger);
		fireEvent.focus(trigger);
		expect(screen.queryByRole("dialog", { name: "Notifications" })).not.toBeInTheDocument();

		await clickOpen();

		expect(screen.queryByText(/last 7 days/i)).not.toBeInTheDocument();
		fireEvent.pointerDown(document.body);
		await waitFor(() => expect(screen.queryByRole("dialog", { name: "Notifications" })).not.toBeInTheDocument());
	});

	it("supports tab navigation inside the panel and restores focus to the bell", async () => {
		renderNotificationCenter();
		const trigger = screen.getByRole("button", { name: /unread notifications/ });
		trigger.focus();
		await userEvent.keyboard("{Enter}");

		const panel = await screen.findByRole("dialog", { name: "Notifications" });
		expect(panel).toContainElement(document.activeElement as HTMLElement | null);
		await userEvent.keyboard("{Escape}");
		await waitFor(() => expect(trigger).toHaveFocus());
	});

	it("shows one paginated list of all notifications without Unread/All tabs", async () => {
		renderNotificationCenter();
		await clickOpen();

		const panel = within(screen.getByRole("dialog", { name: "Notifications" }));
		expect(panel.getByRole("list")).toHaveClass("board-scrollbar", "overflow-y-auto");
		expect(panel.queryByRole("tab", { name: "Unread" })).not.toBeInTheDocument();
		expect(panel.queryByRole("tab", { name: "All" })).not.toBeInTheDocument();
		expect(panel.queryByText("Unseen")).not.toBeInTheDocument();
		expect(panel.queryByText("Unresolved")).not.toBeInTheDocument();

		const rows = panel.getAllByRole("listitem");
		expect(rows.map((row) => row.textContent)).toEqual([
			expect.stringContaining("Fix checkout totals · PR #67"),
			expect.stringContaining("Checkout flow needs input"),
			expect.stringContaining("Docs sweep needs input"),
			expect.stringContaining("PR #9 merged"),
		]);
	});

	it("clears notification history from the panel header", async () => {
		renderNotificationCenter();
		await clickOpen();

		await userEvent.click(screen.getByRole("button", { name: "Clear all" }));

		expect(clearAllMock).toHaveBeenCalledTimes(1);
	});

	it("shows an automation run's notification with the automations icon, colored by how it ended", async () => {
		const automationRun = (id: string, type: string, title: string): CloudCpNotification => ({
			id, source: "cloud", orgId: "org-1", projectId: "cproj-1", sessionId: "csess-1", type, title,
			body: "Open it to see.", status: "unread", createdAt: "2026-07-21T10:30:00Z", updatedAt: "2026-07-21T10:30:00Z",
		});
		cloudNotificationsMock.mockReturnValue(cloudNotificationsResult([
			automationRun("cntf_done", "automation_run_completed", "Nightly debt finished"),
			automationRun("cntf_failed", "automation_run_failed", "Nightly debt failed"),
			automationRun("cntf_skipped", "automation_run_skipped", "Nightly debt skipped"),
		]));
		renderNotificationCenter();
		await clickOpen();

		for (const [title, tone] of [["Nightly debt finished", "text-success"], ["Nightly debt failed", "text-error"], ["Nightly debt skipped", "text-warning"]]) {
			const row = screen.getByLabelText(title).closest("[role='listitem']") as HTMLElement;
			const icon = row.querySelector(".icon-calendar-clock");
			expect(icon, title).not.toBeNull();
			expect(icon!.parentElement).toHaveClass(tone);
		}
	});

	it("keeps the row's Open session tooltip off its action buttons", async () => {
		cloudNotificationsMock.mockReturnValue(cloudNotificationsResult(cloudNotifications));
		renderNotificationCenter();
		await clickOpen();

		const localClear = screen.getByRole("button", { name: "Clear notification: Checkout flow needs input" });
		expect(localClear.closest("[title='Open session']")).not.toBeNull();
		expect(localClear).toHaveAttribute("title", "");
		expect(screen.getByRole("button", { name: "Clear notification: Pull request ready to merge" })).toHaveAttribute("title", "");
		expect(screen.getByRole("button", { name: "This session was archived. Restore it?" })).toHaveAttribute("title", "");
	});

	it("clears one notification without opening its session", async () => {
		renderNotificationCenter();
		await clickOpen();

		await userEvent.click(screen.getByRole("button", { name: "Clear notification: Checkout flow needs input" }));

		expect(clearOneMock).toHaveBeenCalledWith(expect.objectContaining({ id: "ntf_1" }));
		expect(navigateMock).not.toHaveBeenCalled();
	});

	it("allows other notifications to clear while one delete is pending", async () => {
		let resolveFirst: (notification: NotificationDTO) => void = () => undefined;
		let resolveSecond: (notification: NotificationDTO) => void = () => undefined;
		const firstDelete = new Promise<NotificationDTO>((resolve) => {
			resolveFirst = resolve;
		});
		const secondDelete = new Promise<NotificationDTO>((resolve) => {
			resolveSecond = resolve;
		});
		clearOneMock.mockReturnValueOnce(firstDelete).mockReturnValueOnce(secondDelete);
		renderNotificationCenter();
		await clickOpen();

		const first = screen.getByRole("button", { name: "Clear notification: Checkout flow needs input" });
		const second = screen.getByRole("button", { name: "Clear notification: Docs sweep needs input" });
		await userEvent.click(first);

		expect(first).toBeDisabled();
		expect(second).toBeEnabled();
		await userEvent.click(second);
		expect(clearOneMock).toHaveBeenCalledTimes(2);
		expect(first).toBeDisabled();
		expect(second).toBeDisabled();

		resolveSecond(allNotifications[2]);
		await waitFor(() => expect(second).toBeEnabled());
		expect(first).toBeDisabled();

		resolveFirst(allNotifications[1]);
		await waitFor(() => expect(first).toBeEnabled());
	});

	it("keeps the row visible and reports a failed single clear", async () => {
		clearOneMock.mockRejectedValueOnce(new Error("single clear failed"));
		renderNotificationCenter();
		await clickOpen();

		await userEvent.click(screen.getByRole("button", { name: "Clear notification: Checkout flow needs input" }));

		expect(await screen.findByText("single clear failed")).toBeInTheDocument();
		expect(screen.getByText("Checkout flow needs input")).toBeInTheDocument();
	});

	it("clears a notification swiped right without opening its session", async () => {
		renderNotificationCenter();
		await clickOpen();

		swipeRight(rowOf("Checkout flow needs input"));

		await waitFor(() => expect(clearOneMock).toHaveBeenCalledWith(expect.objectContaining({ id: "ntf_1" })));
		expect(navigateMock).not.toHaveBeenCalled();
	});

	it("brings a swiped row back when its clear fails", async () => {
		clearOneMock.mockRejectedValueOnce(new Error("single clear failed"));
		renderNotificationCenter();
		await clickOpen();
		const row = rowOf("Checkout flow needs input");

		swipeRight(row);

		expect(await screen.findByText("single clear failed")).toBeInTheDocument();
		await waitFor(() => expect(row.style.height).toBe(""));
		expect(row.style.opacity).toBe("");
		expect(row.style.transform).toBe("");
	});

	it("does not open the session when a row drag ends", async () => {
		renderNotificationCenter();
		await clickOpen();
		const body = screen.getByText("The agent is waiting for your response.");

		fireEvent.pointerDown(body, { pointerId: 1, clientX: 10, clientY: 10 });
		fireEvent.pointerMove(window, { pointerId: 1, clientX: 40, clientY: 10 });
		fireEvent.pointerUp(window, { pointerId: 1, clientX: 40, clientY: 10 });
		fireEvent.click(body);

		expect(navigateMock).not.toHaveBeenCalled();
	});

	it("keeps the panel contents when clear-all fails", async () => {
		clearAllMock.mockRejectedValueOnce(new Error("clear failed"));
		renderNotificationCenter();
		await clickOpen();

		await userEvent.click(screen.getByRole("button", { name: "Clear all" }));

		expect(await screen.findByText("clear failed")).toBeInTheDocument();
		expect(screen.getByText("Checkout flow needs input")).toBeInTheDocument();
	});

	// Opening acknowledges loaded unread ids only, so later unread pages stay
	// fetchable and highlighted when they appear in the all-list.
	it("acknowledges loaded unread ids on open and keeps showing them highlighted", async () => {
		renderNotificationCenter();
		await clickOpen();

		expect(markAllMock.mock.calls[0][0]).toEqual(expect.arrayContaining(["ntf_1", "ntf_2"]));
		expect(markAllMock.mock.calls[0][0]).toHaveLength(2);
		expect(screen.queryByRole("button", { name: "Mark all notifications read" })).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Mark notification read" })).not.toBeInTheDocument();
		expect(screen.getByText("Checkout flow needs input")).toBeInTheDocument();
		expect(screen.getByText("Checkout flow needs input").className).toContain("font-medium");
		expect(screen.getByLabelText("Fix checkout totals · PR #67").className).toContain("font-medium");
		expect(screen.getByText("Docs sweep needs input").className).not.toContain("font-medium");
	});

	it("retries mark-read after a transient failure without closing the panel", async () => {
		markAllMock.mockRejectedValueOnce(new Error("network down")).mockResolvedValueOnce(2);
		renderNotificationCenter();
		await clickOpen();

		expect(await screen.findByText("network down")).toBeInTheDocument();
		expect(markAllMock).toHaveBeenCalledTimes(1);

		await userEvent.click(screen.getByRole("button", { name: "Retry" }));

		await waitFor(() => expect(markAllMock).toHaveBeenCalledTimes(2));
		expect(markAllMock.mock.calls[1][0]).toEqual(expect.arrayContaining(["ntf_1", "ntf_2"]));
		expect(markAllMock.mock.calls[1][0]).toHaveLength(2);
		await waitFor(() => expect(screen.queryByText("network down")).not.toBeInTheDocument());
		expect(screen.getByText("Checkout flow needs input").className).toContain("font-medium");
	});

	it("does not acknowledge later unread pages exposed by a read-state refresh", async () => {
		const rows = Array.from({ length: 250 }, (_, index) => ({
			...allNotifications[1], id: `page-row-${index}`, title: `Page row ${index}`,
		}));
		const acknowledged = new Set<string>();
		markAllMock.mockImplementation(async (ids: string[]) => {
			for (const id of ids) acknowledged.add(id);
			return ids.length;
		});
		notificationQueryMock.mockImplementation((status: NotificationListStatus) => {
			const updated = rows.map((row) => acknowledged.has(row.id) ? { ...row, status: "read" as const } : row);
			const matching = status === "unread" ? updated.filter((row) => row.status === "unread") : updated;
			return {
				...notificationQueryResult(status, { hasNextPage: true }),
				data: { pageParams: [""], pages: [{
					notifications: matching.slice(0, 100), nextCursor: "older",
					unreadCount: 250 - acknowledged.size, unresolvedCount: 250,
				}] },
			};
		});
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const panel = () => <QueryClientProvider client={queryClient}><TooltipProvider><NotificationCenter /></TooltipProvider></QueryClientProvider>;
		const view = render(panel());
		await clickOpen();
		// An HTTP/SSE read refresh replaces unread page one with older unread
		// rows, while the displayed all-history page still contains rows 0-99.
		await act(async () => { view.rerender(panel()); });
		expect(screen.getByText("Page row 99")).toBeInTheDocument();
		expect(screen.queryByText("Page row 100")).not.toBeInTheDocument();
		expect(acknowledged.size).toBe(100);
		expect(markAllMock).toHaveBeenCalledTimes(1);
		expect(screen.getByRole("button", { name: "150 unread notifications" })).toBeInTheDocument();
	});

	it("keeps later unread pages highlighted when they load after open", async () => {
		const laterUnread: NotificationDTO = {
			id: "ntf_later",
			sessionId: "sess-1",
			projectId: "proj-1",
			prUrl: "",
			type: "needs_input",
			title: "Later unread needs input",
			body: "Still waiting after the first page.",
			status: "unread",
			createdAt: "2026-07-18T09:00:00Z",
			target: { kind: "session", sessionId: "sess-1" },
		};
		const allState = {
			pages: [
				{
					notifications: allNotifications,
					nextCursor: "older" as string | undefined,
					unreadCount: 3,
					unresolvedCount: 2,
				},
			],
		};
		fetchNextPageMock.mockImplementation(async () => {
			allState.pages = [
				{
					notifications: allNotifications,
					nextCursor: "older",
					unreadCount: 3,
					unresolvedCount: 2,
				},
				{
					notifications: [laterUnread],
					nextCursor: undefined,
					unreadCount: 3,
					unresolvedCount: 2,
				},
			];
		});
		// Unread cache only has the first page; unreadCount still includes the
		// later row that will arrive through the all list.
		const unreadPage = {
			notifications: unreadNotifications,
			nextCursor: "older-unread",
			unreadCount: 3,
			unresolvedCount: 2,
		};
		const unreadQuery = {
			...notificationQueryResult("unread", { hasNextPage: true }),
			data: {
				pageParams: [""],
				pages: [unreadPage],
			},
		};
		// Mirror mutation onSuccess: decrement the badge from updatedCount even
		// when the acknowledged id is absent from the unread cache.
		markAllMock.mockImplementation(async (ids: string[]) => {
			unreadPage.unreadCount = Math.max(0, unreadPage.unreadCount - ids.length);
			unreadPage.notifications = unreadPage.notifications.map((item) =>
				ids.includes(item.id) && item.status === "unread" ? { ...item, status: "read" as const } : item,
			);
			return ids.length;
		});
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

		notificationQueryMock.mockImplementation((status: NotificationListStatus) => {
			if (status === "unread") return unreadQuery;
			return {
				data: {
					pageParams: allState.pages.map((_, index) => (index === 0 ? "" : "older")),
					pages: allState.pages,
				},
				fetchNextPage: fetchNextPageMock,
				hasNextPage: allState.pages.length < 2,
				isError: false,
				isFetchNextPageError: false,
				isFetchingNextPage: false,
				isLoading: false,
			};
		});

		const view = render(
			<QueryClientProvider client={queryClient}>
				<TooltipProvider>
					<NotificationCenter />
				</TooltipProvider>
			</QueryClientProvider>,
		);
		await clickOpen();
		expect(markAllMock.mock.calls[0][0]).toEqual(expect.arrayContaining(["ntf_1", "ntf_2"]));
		expect(markAllMock.mock.calls[0][0]).toHaveLength(2);
		await waitFor(() => expect(screen.getByRole("button", { name: "1 unread notifications" })).toBeInTheDocument());
		markAllMock.mockClear();

		const list = screen.getByRole("list");
		Object.defineProperties(list, {
			clientHeight: { configurable: true, value: 420 },
			scrollHeight: { configurable: true, value: 600 },
			scrollTop: { configurable: true, value: 130 },
		});
		fireEvent.scroll(list);
		await waitFor(() => expect(fetchNextPageMock).toHaveBeenCalled());

		view.rerender(
			<QueryClientProvider client={queryClient}>
				<TooltipProvider>
					<NotificationCenter />
				</TooltipProvider>
			</QueryClientProvider>,
		);

		expect(await screen.findByText("Later unread needs input")).toHaveClass("font-medium");
		await waitFor(() => expect(markAllMock).toHaveBeenCalledWith(["ntf_later"]));
		await waitFor(() => expect(screen.getByRole("button", { name: "Notifications" })).toBeInTheDocument());
		expect(screen.queryByRole("button", { name: /unread notifications/ })).not.toBeInTheDocument();
	});

	it("surfaces a failed all-list load instead of claiming success", async () => {
		notificationQueryMock.mockImplementation((status: NotificationListStatus) =>
			status === "all"
				? { ...notificationQueryResult(status, { isError: true }), data: undefined }
				: notificationQueryResult(status),
		);
		renderNotificationCenter();
		await userEvent.click(screen.getByRole("button", { name: /notifications/i }));

		expect(await screen.findByText("Could not load notifications.")).toBeInTheDocument();
		expect(screen.queryByText("No notifications yet")).not.toBeInTheDocument();
	});

	it("shows the empty state when the all list loaded with nothing", async () => {
		notificationQueryMock.mockImplementation((status: NotificationListStatus) => ({
			...notificationQueryResult(status),
			data: { pageParams: [""], pages: [{ notifications: [], unreadCount: 0, unresolvedCount: 0 }] },
		}));
		renderNotificationCenter();
		await userEvent.click(screen.getByRole("button", { name: /notifications/i }));

		expect(await screen.findByText("No notifications yet")).toBeInTheDocument();
		expect(document.querySelector('[data-ruto-scene="notifications"]')).not.toBeNull();
		expect(screen.getByRole("button", { name: "Clear all" })).toBeDisabled();
	});

	it("surfaces a failed refresh over an unrelated cached empty page", async () => {
		notificationQueryMock.mockImplementation((status: NotificationListStatus) => ({
			...notificationQueryResult(status, { isError: status === "all" }),
			data: { pageParams: [""], pages: [{ notifications: [], unreadCount: 0, unresolvedCount: 0 }] },
		}));
		renderNotificationCenter();
		await userEvent.click(screen.getByRole("button", { name: /notifications/i }));

		expect(await screen.findByText("Could not load notifications.")).toBeInTheDocument();
		expect(screen.queryByText("No notifications yet")).not.toBeInTheDocument();
	});

	it("keeps the confirmed empty state when a background refresh fails after clear", async () => {
		notificationQueryMock.mockImplementation((status: NotificationListStatus) => ({
			...notificationQueryResult(status, { isError: status === "all" }),
			data: { pageParams: [""], pages: [{ notifications: [], unreadCount: 0, unresolvedCount: 0 }] },
		}));
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		applyNotificationsCleared(queryClient, {
			clearId: "clear-1",
			clearEpoch: "epoch-1",
			clearSequence: 1,
		});
		renderNotificationCenter(queryClient);
		await userEvent.click(screen.getByRole("button", { name: /notifications/i }));

		expect(await screen.findByText("No notifications yet")).toBeInTheDocument();
		expect(screen.queryByText("Could not load notifications.")).not.toBeInTheDocument();
	});

	it("navigates to the session from anywhere on the row, including the body text", async () => {
		renderNotificationCenter();
		await clickOpen();

		await userEvent.click(screen.getByText("The agent is waiting for your response."));
		expect(navigateMock).toHaveBeenCalledWith({
			to: "/projects/$projectId/sessions/$sessionId",
			params: { projectId: "proj-1", sessionId: "sess-1" },
			state: { inputNotification: { sessionId: "sess-1", nonce: expect.any(Number) } },
		});
	});

	it("opens the session from the non-link portion of a PR row title", async () => {
		renderNotificationCenter();
		await clickOpen();

		await userEvent.click(screen.getByLabelText("Fix checkout totals · PR #67"));
		expect(window.open).not.toHaveBeenCalled();
		expect(navigateMock).toHaveBeenCalledWith({
			to: "/projects/$projectId/sessions/$sessionId",
			params: { projectId: "proj-1", sessionId: "sess-2" },
		});
	});

	it("opens the linked PR number in the system browser without opening the session", async () => {
		const openExternal = vi.spyOn(aoBridge.app, "openExternal").mockResolvedValue(undefined);
		renderNotificationCenter();
		await clickOpen();

		await userEvent.click(screen.getByRole("link", { name: "Open PR #67" }));

		expect(openExternal).toHaveBeenCalledWith("https://github.com/acme/app/pull/67");
		expect(navigateMock).not.toHaveBeenCalled();
		openExternal.mockRestore();
	});

	it("lets Enter on the nested PR link act on the link without opening the session", async () => {
		const openExternal = vi.spyOn(aoBridge.app, "openExternal").mockResolvedValue(undefined);
		renderNotificationCenter();
		await clickOpen();

		screen.getByRole("link", { name: "Open PR #67" }).focus();
		await userEvent.keyboard("{Enter}");

		expect(openExternal).toHaveBeenCalledWith("https://github.com/acme/app/pull/67");
		expect(navigateMock).not.toHaveBeenCalled();
		openExternal.mockRestore();
	});

	it("shows the PR title prominently and does not repeat the session name in metadata", async () => {
		renderNotificationCenter();
		await clickOpen();

		const title = screen.getByLabelText("Fix checkout totals · PR #67");
		const row = title.closest('[role="listitem"]');
		expect(row).not.toBeNull();
		expect(row).toHaveTextContent("acme/app");
		expect(row?.textContent?.match(/Checkout flow/g)).toHaveLength(1);
	});

	it("normalizes legacy ready notifications without rewriting stored history", async () => {
		const legacyReady = {
			...allNotifications[0],
			title: "Checkout flow is ready to merge",
			body: "CI passed with no blocking review feedback.",
		};
		notificationQueryMock.mockImplementation((status: NotificationListStatus) => ({
			...notificationQueryResult(status),
			data: {
				pageParams: [""],
				pages: [
					{
						notifications: [legacyReady],
						unreadCount: 1,
						unresolvedCount: 1,
					},
				],
			},
		}));
		renderNotificationCenter();
		await clickOpen();

		expect(screen.getByLabelText("PR #67 is ready to merge")).toBeInTheDocument();
		expect(
			screen.getByText(
				"PR from session Checkout flow is ready to merge. CI passed with no blocking review feedback.",
			),
		).toBeInTheDocument();
		expect(screen.queryByText("Checkout flow is ready to merge")).not.toBeInTheDocument();
	});

	it("opens the session with the keyboard from a focused row", async () => {
		renderNotificationCenter();
		await clickOpen();

		const row = within(screen.getByRole("dialog", { name: "Notifications" })).getAllByRole("button", {
			name: /Checkout flow needs input/,
		})[0];
		row.focus();
		await userEvent.keyboard("{Enter}");

		expect(navigateMock).toHaveBeenCalledWith({
			to: "/projects/$projectId/sessions/$sessionId",
			params: { projectId: "proj-1", sessionId: "sess-1" },
			state: { inputNotification: { sessionId: "sess-1", nonce: expect.any(Number) } },
		});
	});

	it("does not open terminated sessions from the row and restores them instead", async () => {
		renderNotificationCenter();
		await clickOpen();

		await userEvent.click(screen.getByText("The agent session has ended."));
		expect(navigateMock).not.toHaveBeenCalled();
		expect(restoreSessionMock).not.toHaveBeenCalled();

		await userEvent.click(screen.getByRole("button", { name: "This session was archived. Restore it?" }));
		await waitFor(() => expect(restoreSessionMock).toHaveBeenCalledWith("sess-dead"));
		expect(navigateMock).toHaveBeenCalledWith({
			to: "/projects/$projectId/sessions/$sessionId",
			params: { projectId: "proj-1", sessionId: "sess-dead" },
			state: { inputNotification: { sessionId: "sess-dead", nonce: expect.any(Number) } },
		});
	});

	// A PR outcome describes work that already finished — there's no paused
	// agent to resume, so a terminated session behind one should stay directly
	// viewable instead of gated behind restore.
	it("opens a terminated session directly for a PR-outcome notification, with no restore option", async () => {
		notificationQueryMock.mockImplementation((status: NotificationListStatus) =>
			status === "all"
				? {
						...notificationQueryResult(status),
						data: {
							pageParams: [""],
							pages: [
								{
									notifications: [
										{
											id: "ntf_dead_pr",
											sessionId: "sess-dead",
											projectId: "proj-1",
											prUrl: "https://github.com/acme/app/pull/9",
											type: "pr_merged",
											title: "PR #9 merged",
											body: "The agent session has ended.",
											status: "read",
											createdAt: "2026-07-19T09:00:00Z",
											target: { kind: "session", sessionId: "sess-dead" },
										},
									],
									unreadCount: 0,
									unresolvedCount: 0,
								},
							],
						},
					}
				: notificationQueryResult(status),
		);
		renderNotificationCenter();
		await clickOpen();

		expect(screen.queryByRole("button", { name: "This session was archived. Restore it?" })).not.toBeInTheDocument();

		await userEvent.click(screen.getByText("The agent session has ended."));
		expect(restoreSessionMock).not.toHaveBeenCalled();
		expect(navigateMock).toHaveBeenCalledWith({
			to: "/projects/$projectId/sessions/$sessionId",
			params: { projectId: "proj-1", sessionId: "sess-dead" },
		});
	});

	it("does not open sessions while workspace facts are still loading", async () => {
		workspaceQueryMock.mockReturnValue({
			data: undefined,
			isError: false,
			isPending: true,
			isSuccess: false,
			refetch: vi.fn(),
		});
		renderNotificationCenter();
		await clickOpen();

		await userEvent.click(screen.getByText("The agent is waiting for your response."));
		expect(navigateMock).not.toHaveBeenCalled();
		expect(screen.queryByRole("button", { name: "This session was archived. Restore it?" })).not.toBeInTheDocument();
	});

	it("does not treat terminated sessions as live when the workspace query fails", async () => {
		const refetch = vi.fn();
		workspaceQueryMock.mockReturnValue({
			data: undefined,
			isError: true,
			isPending: false,
			isSuccess: false,
			refetch,
		});
		renderNotificationCenter();
		await clickOpen();

		expect(screen.getByText("Could not load sessions. Restore and open may be unavailable.")).toBeInTheDocument();

		await userEvent.click(screen.getByText("The agent is waiting for your response."));
		expect(navigateMock).not.toHaveBeenCalled();
		await userEvent.click(screen.getByText("The agent session has ended."));
		expect(navigateMock).not.toHaveBeenCalled();
		expect(screen.queryByRole("button", { name: "This session was archived. Restore it?" })).not.toBeInTheDocument();

		await userEvent.click(screen.getByRole("button", { name: "Retry" }));
		expect(refetch).toHaveBeenCalledTimes(1);
	});

	it("loads earlier history near the end of the scroll viewport", async () => {
		notificationQueryMock.mockImplementation((status: NotificationListStatus) =>
			notificationQueryResult(status, { hasNextPage: true }),
		);
		renderNotificationCenter();
		await clickOpen();

		const list = screen.getByRole("list");
		Object.defineProperties(list, {
			clientHeight: { configurable: true, value: 420 },
			scrollHeight: { configurable: true, value: 600 },
			scrollTop: { configurable: true, value: 130 },
		});
		fireEvent.scroll(list);

		expect(fetchNextPageMock).toHaveBeenCalledTimes(1);
	});

	it("offers a retry when loading earlier notifications fails", async () => {
		notificationQueryMock.mockImplementation((status: NotificationListStatus) =>
			notificationQueryResult(status, {
				hasNextPage: true,
				isError: true,
				isFetchNextPageError: true,
			}),
		);
		renderNotificationCenter();
		await clickOpen();

		expect(screen.getByText("Couldn’t load earlier notifications.")).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Retry" }));
		expect(fetchNextPageMock).toHaveBeenCalledTimes(1);
	});

	it("shows the full notification body instead of clamping it", async () => {
		renderNotificationCenter();
		await clickOpen();

		expect(screen.getByText("The agent is waiting for your response.")).not.toHaveClass("line-clamp-2");
	});
});

describe("NotificationCenter cloud rows", () => {
	const cloudResult = cloudNotificationsResult(cloudNotifications);

	beforeEach(() => {
		cloudNotificationsMock.mockReturnValue(cloudResult);
		workspaceQueryMock.mockReturnValue({
			data: [
				{
					id: "proj-1",
					name: "acme/app",
					sessions: [
						{ id: "sess-1", isTerminated: false, status: "needs_input", title: "Checkout flow" },
						{ id: "sess-2", isTerminated: false, status: "ready_to_merge", title: "Checkout flow" },
						{ id: "sess-4", isTerminated: false, status: "needs_input", title: "Docs sweep" },
						{ id: "sess-dead", isTerminated: true, status: "terminated", title: "Old PR" },
					],
				},
				{
					id: "cproj-1",
					name: "acme/cloud",
					kind: "cloud",
					sessions: [{ id: "csess-1", isTerminated: false, status: "working", title: "Cloud checkout" }],
				},
			],
			isError: false,
			isPending: false,
			isSuccess: true,
			refetch: vi.fn(),
		});
	});

	it("interleaves cloud rows by time with a Cloud tag, meta line, and clear action", async () => {
		renderNotificationCenter();
		await clickOpen();

		const rows = within(screen.getByRole("list")).getAllByRole("listitem");
		expect(rows.map((row) => row.getAttribute("data-notification-source") ?? "local")).toEqual([
			"local",
			"cloud",
			"local",
			"cloud",
			"local",
			"local",
		]);
		const cloudRow = rows[1];
		expect(within(cloudRow).getByRole("img", { name: "Cloud" })).toBeInTheDocument();
		expect(within(cloudRow).getByText("acme/cloud")).toBeInTheDocument();
		expect(within(cloudRow).getByText("Cloud checkout")).toBeInTheDocument();
		expect(within(cloudRow).getByRole("button", { name: "Clear notification: Pull request ready to merge" })).toBeInTheDocument();
	});

	it("opens the cloud session through its project route", async () => {
		renderNotificationCenter();
		await clickOpen();

		await userEvent.click(screen.getByText("acme/cloud#8 is ready to merge."));
		expect(navigateMock).toHaveBeenCalledWith({
			to: "/projects/$projectId/sessions/$sessionId",
			params: { projectId: "cproj-1", sessionId: "csess-1" },
		});
	});

	it("does not open a cloud row whose session is not in the workspace", async () => {
		renderNotificationCenter();
		await clickOpen();

		await userEvent.click(screen.getByText("acme/cloud#2 has unresolved review feedback."));
		expect(navigateMock).not.toHaveBeenCalled();
	});

	it("clears one cloud row without opening its session", async () => {
		renderNotificationCenter();
		await clickOpen();

		const cloudRow = screen.getByText("acme/cloud#8 is ready to merge.").closest("[role='listitem']") as HTMLElement;
		await userEvent.click(within(cloudRow).getByRole("button", { name: /^Clear notification/ }));
		expect(cloudClearOneMock).toHaveBeenCalledWith(cloudNotifications[0]);
		expect(navigateMock).not.toHaveBeenCalled();
	});

	it("clears local and cloud notifications together", async () => {
		renderNotificationCenter();
		await clickOpen();

		await userEvent.click(screen.getByRole("button", { name: "Clear all" }));
		expect(clearAllMock).toHaveBeenCalledTimes(1);
		expect(cloudClearAllMock).toHaveBeenCalledTimes(1);
	});

	it("acknowledges exactly the loaded unread cloud rows when the panel opens", async () => {
		renderNotificationCenter();
		await clickOpen();

		await waitFor(() => expect(cloudMarkReadMock).toHaveBeenCalledWith(["cntf_ready"]));
		expect(cloudMarkReadMock).toHaveBeenCalledTimes(1);
		expect(cloudMarkAllReadMock).not.toHaveBeenCalled();
	});

	it("counts cloud unread notifications in the bell badge", () => {
		renderNotificationCenter();

		expect(screen.getByRole("button", { name: `${unreadNotifications.length + 1} unread notifications` })).toBeInTheDocument();
	});

	it("still clears local history when it failed to load", async () => {
		notificationQueryMock.mockImplementation((status: NotificationListStatus) =>
			status === "all"
				? { ...notificationQueryResult(status, { isError: true }), data: undefined, isSuccess: false, refetch: vi.fn() }
				: notificationQueryResult(status),
		);
		renderNotificationCenter();
		await clickOpen();

		await userEvent.click(screen.getByRole("button", { name: "Clear all" }));
		expect(clearAllMock).toHaveBeenCalledTimes(1);
		expect(cloudClearAllMock).toHaveBeenCalledTimes(1);
	});

	describe("with a cloud row older than all loaded local history", () => {
		const olderCloud: CloudCpNotification = {
			...cloudNotifications[1],
			id: "cntf_old",
			body: "acme/cloud#1 was merged.",
			type: "pr_merged",
			createdAt: "2026-07-18T09:00:00Z",
			updatedAt: "2026-07-18T09:00:00Z",
		};
		const withOlder = cloudNotificationsResult([...cloudNotifications, olderCloud]);

		it("holds it back while older local pages remain", async () => {
			cloudNotificationsMock.mockReturnValue(withOlder);
			notificationQueryMock.mockImplementation((status: NotificationListStatus) =>
				status === "all" ? notificationQueryResult(status, { hasNextPage: true }) : notificationQueryResult(status),
			);
			renderNotificationCenter();
			await clickOpen();

			expect(screen.getByText("acme/cloud#2 has unresolved review feedback.")).toBeInTheDocument();
			expect(screen.queryByText("acme/cloud#1 was merged.")).not.toBeInTheDocument();
		});

		it("shows it, and pages no local history, while This computer is muted", async () => {
			useNotificationPreferencesStore.setState({ filters: { mutedKinds: [], mutedSources: ["local"] } });
			cloudNotificationsMock.mockReturnValue(withOlder);
			notificationQueryMock.mockImplementation((status: NotificationListStatus) =>
				status === "all" ? notificationQueryResult(status, { hasNextPage: true }) : notificationQueryResult(status),
			);
			const clientHeight = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
				return this.getAttribute("role") === "list" ? 420 : 0;
			});
			const scrollHeight = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) {
				return this.getAttribute("role") === "list" ? 80 : 0;
			});
			try {
				renderNotificationCenter();
				await clickOpen();

				expect(screen.getByText("acme/cloud#1 was merged.")).toBeInTheDocument();
				await act(async () => undefined);
				expect(fetchNextPageMock).not.toHaveBeenCalled();
				expect(screen.queryByRole("button", { name: "Load earlier" })).not.toBeInTheDocument();
			} finally {
				clientHeight.mockRestore();
				scrollHeight.mockRestore();
			}
		});

		it("shows it once local history is exhausted", async () => {
			cloudNotificationsMock.mockReturnValue(withOlder);
			renderNotificationCenter();
			await clickOpen();

			const rows = within(screen.getByRole("list")).getAllByRole("listitem");
			expect(within(rows[rows.length - 1]).getByText("acme/cloud#1 was merged.")).toBeInTheDocument();
		});
	});

	it("waits for local history before showing cloud rows", async () => {
		notificationQueryMock.mockImplementation((status: NotificationListStatus) =>
			status === "all"
				? { ...notificationQueryResult(status, { isLoading: true }), data: undefined }
				: notificationQueryResult(status),
		);
		renderNotificationCenter();
		await clickOpen();

		expect(screen.getByText("Loading notifications…")).toBeInTheDocument();
		expect(screen.queryByText("acme/cloud#8 is ready to merge.")).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Clear all" })).toBeDisabled();
	});

	it("keeps a local load failure visible next to cloud rows", async () => {
		const refetch = vi.fn();
		notificationQueryMock.mockImplementation((status: NotificationListStatus) =>
			status === "all"
				? { ...notificationQueryResult(status, { isError: true }), data: undefined, refetch }
				: notificationQueryResult(status),
		);
		renderNotificationCenter();
		await clickOpen();

		expect(screen.getByText("Could not load notifications.")).toBeInTheDocument();
		expect(screen.getByText("acme/cloud#8 is ready to merge.")).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Retry" }));
		expect(refetch).toHaveBeenCalledTimes(1);
	});
});

describe("NotificationCenter with notification preferences", () => {
	beforeEach(() => {
		cloudNotificationsMock.mockReturnValue(cloudNotificationsResult(cloudNotifications));
	});

	function mute(filters: { mutedKinds?: string[]; mutedSources?: string[] }) {
		useNotificationPreferencesStore.setState({ filters: { mutedKinds: [], mutedSources: [], ...filters } });
	}

	it("leaves a muted kind out of the panel, the badge, and the acknowledgement", async () => {
		mute({ mutedKinds: ["ready_to_merge"] });
		renderNotificationCenter();

		// ntf_2 and cntf_ready are ready_to_merge; only ntf_1 is left unread.
		expect(screen.getByRole("button", { name: "1 unread notifications" })).toBeInTheDocument();
		await clickOpen();
		expect(screen.queryByLabelText("Fix checkout totals · PR #67")).not.toBeInTheDocument();
		expect(screen.queryByText("acme/cloud#8 is ready to merge.")).not.toBeInTheDocument();
		expect(screen.getByText("Checkout flow needs input")).toBeInTheDocument();
		await waitFor(() => expect(markAllMock).toHaveBeenCalledWith(["ntf_1"]));
		expect(cloudMarkReadMock).not.toHaveBeenCalled();
	});

	it("groups review feedback from Cloud with changes requested", async () => {
		mute({ mutedKinds: ["review_changes"] });
		renderNotificationCenter();
		await clickOpen();

		expect(screen.queryByText("acme/cloud#2 has unresolved review feedback.")).not.toBeInTheDocument();
		expect(screen.getByText("acme/cloud#8 is ready to merge.")).toBeInTheDocument();
	});

	it("leaves a muted machine out of the panel and the badge", async () => {
		mute({ mutedSources: ["cloud"] });
		renderNotificationCenter();

		expect(screen.getByRole("button", { name: `${unreadNotifications.length} unread notifications` })).toBeInTheDocument();
		await clickOpen();
		expect(within(screen.getByRole("list")).getAllByRole("listitem").map((row) => row.getAttribute("data-notification-source") ?? "local"))
			.toEqual(["local", "local", "local", "local"]);
	});

	it("shows notifications as off, with no badge, while they are turned off", async () => {
		useNotificationPreferencesStore.setState({ enabled: false });
		renderNotificationCenter();

		const bell = screen.getByRole("button", { name: "Notifications" });
		await userEvent.click(bell);
		await screen.findByRole("dialog", { name: "Notifications" });
		expect(screen.getByText("Notifications are off. Turn them on in Settings › Notifications.")).toBeInTheDocument();
		expect(screen.queryByRole("list")).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Clear all" })).toBeDisabled();
		expect(markAllMock).not.toHaveBeenCalled();
		expect(cloudMarkReadMock).not.toHaveBeenCalled();
	});

	it("shows notifications as off ahead of a failed or pending history load", async () => {
		useNotificationPreferencesStore.setState({ enabled: false });
		notificationQueryMock.mockImplementation((status: NotificationListStatus) =>
			status === "all" ? { ...notificationQueryResult(status, { isError: true }), data: undefined } : notificationQueryResult(status),
		);
		renderNotificationCenter();
		await userEvent.click(screen.getByRole("button", { name: "Notifications" }));
		await screen.findByRole("dialog", { name: "Notifications" });

		expect(screen.getByText("Notifications are off. Turn them on in Settings › Notifications.")).toBeInTheDocument();
		expect(screen.queryByText("Could not load notifications.")).not.toBeInTheDocument();
	});

	it("keeps Clear all for rows the preferences hide", async () => {
		mute({ mutedSources: ["local", "cloud"] });
		renderNotificationCenter();
		await userEvent.click(screen.getByRole("button", { name: "Notifications" }));
		await screen.findByText("No notifications yet");

		await userEvent.click(screen.getByRole("button", { name: "Clear all" }));
		expect(clearAllMock).toHaveBeenCalledTimes(1);
		expect(cloudClearAllMock).toHaveBeenCalledTimes(1);
	});

	it("keeps loading earlier history while every loaded row is hidden", async () => {
		cloudNotificationsMock.mockReturnValue(emptyCloudResult);
		mute({ mutedKinds: ["ready_to_merge", "needs_input"] });
		notificationQueryMock.mockImplementation((status: NotificationListStatus) =>
			notificationQueryResult(status, { hasNextPage: status === "all" }),
		);
		renderNotificationCenter();
		await userEvent.click(screen.getByRole("button", { name: "Notifications" }));
		await screen.findByRole("dialog", { name: "Notifications" });

		await waitFor(() => expect(fetchNextPageMock).toHaveBeenCalledTimes(1));
		expect(screen.queryByText("No notifications yet")).not.toBeInTheDocument();
		expect(screen.getByRole("list")).toBeInTheDocument();
	});

	it("keeps loading earlier history while the rows the preferences leave cannot fill the list", async () => {
		cloudNotificationsMock.mockReturnValue(emptyCloudResult);
		// Three of the page's four rows are hidden: the one left shows, but cannot fill the list.
		mute({ mutedKinds: ["needs_input"] });
		notificationQueryMock.mockImplementation((status: NotificationListStatus) =>
			notificationQueryResult(status, { hasNextPage: status === "all" }),
		);
		// The list is laid out 420px high around a row 80px tall, so it cannot scroll.
		const clientHeight = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
			return this.getAttribute("role") === "list" ? 420 : 0;
		});
		const scrollHeight = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) {
			return this.getAttribute("role") === "list" ? 80 : 0;
		});
		try {
			renderNotificationCenter();
			await userEvent.click(screen.getByRole("button", { name: /unread notifications|Notifications/ }));
			await screen.findByRole("dialog", { name: "Notifications" });

			expect(within(screen.getByRole("list")).getAllByRole("listitem")).toHaveLength(1);
			await waitFor(() => expect(fetchNextPageMock).toHaveBeenCalledTimes(1));
		} finally {
			clientHeight.mockRestore();
			scrollHeight.mockRestore();
		}
	});

	it("loads a few pages on its own, then offers Load earlier instead of walking the whole history", async () => {
		cloudNotificationsMock.mockReturnValue(emptyCloudResult);
		mute({ mutedKinds: ["ready_to_merge", "needs_input"] });
		const paging = { fetching: false };
		notificationQueryMock.mockImplementation((status: NotificationListStatus) =>
			notificationQueryResult(status, { hasNextPage: status === "all", isFetchingNextPage: status === "all" && paging.fetching }),
		);
		const view = renderNotificationCenter();
		await userEvent.click(screen.getByRole("button", { name: "Notifications" }));
		await screen.findByRole("dialog", { name: "Notifications" });
		const rerender = () => view.rerender(
			<QueryClientProvider client={new QueryClient()}>
				<TooltipProvider>
					<NotificationCenter />
				</TooltipProvider>
			</QueryClientProvider>,
		);
		for (let page = 0; page < 8; page += 1) {
			paging.fetching = true;
			rerender();
			paging.fetching = false;
			rerender();
			await act(async () => undefined);
		}
		expect(fetchNextPageMock).toHaveBeenCalledTimes(5);
		await userEvent.click(screen.getByRole("button", { name: "Load earlier" }));
		expect(fetchNextPageMock).toHaveBeenCalledTimes(6);
	});

	it("waits for a scroll once the rows fill the list", async () => {
		cloudNotificationsMock.mockReturnValue(emptyCloudResult);
		mute({ mutedKinds: ["needs_input"] });
		notificationQueryMock.mockImplementation((status: NotificationListStatus) =>
			notificationQueryResult(status, { hasNextPage: status === "all" }),
		);
		const clientHeight = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
			return this.getAttribute("role") === "list" ? 420 : 0;
		});
		const scrollHeight = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) {
			return this.getAttribute("role") === "list" ? 900 : 0;
		});
		try {
			renderNotificationCenter();
			await userEvent.click(screen.getByRole("button", { name: /unread notifications|Notifications/ }));
			await screen.findByRole("dialog", { name: "Notifications" });

			await act(async () => undefined);
			expect(fetchNextPageMock).not.toHaveBeenCalled();
		} finally {
			clientHeight.mockRestore();
			scrollHeight.mockRestore();
		}
	});

	it("shows and acknowledges nothing until the saved preferences have loaded", async () => {
		useNotificationPreferencesStore.setState({ loaded: false });
		renderNotificationCenter();
		// No count shows before the preferences load either.
		await userEvent.click(screen.getByRole("button", { name: "Notifications" }));
		await screen.findByRole("dialog", { name: "Notifications" });

		// Opening the bell early must not mark read a row a saved mute hides.
		expect(screen.getByText("Loading notifications…")).toBeInTheDocument();
		expect(screen.queryByRole("list")).not.toBeInTheDocument();
		expect(markAllMock).not.toHaveBeenCalled();
		expect(cloudMarkReadMock).not.toHaveBeenCalled();
		expect(fetchNextPageMock).not.toHaveBeenCalled();

		act(() => useNotificationPreferencesStore.setState({ loaded: true, filters: { mutedKinds: ["ready_to_merge"], mutedSources: [] } }));
		await waitFor(() => expect(markAllMock).toHaveBeenCalledWith(["ntf_1"]));
		expect(screen.getByText("Checkout flow needs input")).toBeInTheDocument();
		expect(cloudMarkReadMock).not.toHaveBeenCalledWith(expect.arrayContaining(["cntf_ready"]));
	});

	it("shows no unread count on the bell until the saved preferences have loaded", () => {
		// Until the load, the store holds the defaults (everything on), which would
		// count rows a saved "off" or mute hides.
		useNotificationPreferencesStore.setState({ loaded: false });
		renderNotificationCenter();

		expect(screen.getByRole("button", { name: "Notifications" })).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: /unread notifications/ })).not.toBeInTheDocument();
		act(() => useNotificationPreferencesStore.setState({ loaded: true }));
		expect(screen.getByRole("button", { name: /unread notifications/ })).toBeInTheDocument();
	});

	it("raises no OS alert before the saved preferences have loaded", () => {
		useNotificationPreferencesStore.setState({ loaded: false });
		render(
			<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
				<NotificationRuntime />
			</QueryClientProvider>,
		);
		const shouldAlert = connectMock.mock.calls[0][2] as (notification: NotificationDTO) => boolean;

		expect(shouldAlert(allNotifications[1])).toBe(false);
		act(() => useNotificationPreferencesStore.setState({ loaded: true }));
		expect(shouldAlert(allNotifications[1])).toBe(true);
	});

	it("only lets allowed local notifications raise an OS alert, as preferences change", () => {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(
			<QueryClientProvider client={queryClient}>
				<NotificationRuntime />
			</QueryClientProvider>,
		);
		const shouldAlert = connectMock.mock.calls[0][2] as (notification: NotificationDTO) => boolean;
		const [ready, needsInput] = allNotifications;

		expect(shouldAlert(ready)).toBe(true);
		act(() => mute({ mutedKinds: ["ready_to_merge"] }));
		expect(shouldAlert(ready)).toBe(false);
		expect(shouldAlert(needsInput)).toBe(true);
		act(() => mute({ mutedSources: ["local"] }));
		expect(shouldAlert(needsInput)).toBe(false);
		expect(connectMock).toHaveBeenCalledTimes(1);
	});
});

describe("NotificationCenter mention rows", () => {
	const mention: CloudCpNotification = {
		id: "n-mention",
		source: "cloud",
		orgId: "org-guest",
		projectId: "cproj-guest",
		sessionId: "csess-guest",
		type: "mentioned",
		title: "Chen Li mentioned you",
		body: "Can you check the retry backoff before we merge? @Priya Shah",
		status: "unread",
		metadata: { authorUserId: "u-chen", authorName: "Chen Li", sequence: 42, turnId: "turn-2", sessionTitle: "Fix flaky payment retry test", projectName: "checkout-service" },
		createdAt: "2026-07-21T12:30:00Z",
		updatedAt: "2026-07-21T12:30:00Z",
	};

	beforeEach(() => {
		const pending = peekMentionFocus();
		if (pending) clearMentionFocus(pending.sessionId, pending.nonce);
		cloudNotificationsMock.mockReturnValue(cloudNotificationsResult([mention]));
	});

	it("lists a mention beside the other kinds, with who, the line, and its session and project", async () => {
		renderNotificationCenter();
		await clickOpen();
		const row = screen.getByText("Chen Li mentioned you").closest<HTMLElement>("[data-notification-source=cloud]")!;
		expect(within(row).getByText("Can you check the retry backoff before we merge? @Priya Shah")).toBeInTheDocument();
		// A guest's session in another workspace: the row names it from its own metadata.
		expect(within(row).getByText("checkout-service")).toBeInTheDocument();
		expect(within(row).getByText("Fix flaky payment retry test")).toBeInTheDocument();
		const icon = row.querySelector(".icon-at-sign");
		expect(icon).not.toBeNull();
		expect(icon?.parentElement).toHaveClass("text-status-needs-you");
	});

	it("keeps a mention in the bell with Everything else off, and leaves it out with Cloud off", async () => {
		useNotificationPreferencesStore.setState({ filters: { mutedKinds: ["other"], mutedSources: [] } });
		const view = renderNotificationCenter();
		expect(screen.getByRole("button", { name: /unread notifications/ })).toBeInTheDocument();
		await clickOpen();
		expect(screen.getByText("Chen Li mentioned you")).toBeInTheDocument();
		await waitFor(() => expect(cloudMarkReadMock).toHaveBeenCalledWith(["n-mention"]));
		view.unmount();

		cloudMarkReadMock.mockClear();
		useNotificationPreferencesStore.setState({ filters: { mutedKinds: [], mutedSources: ["cloud"] } });
		renderNotificationCenter();
		await clickOpen();
		expect(screen.queryByText("Chen Li mentioned you")).not.toBeInTheDocument();
		expect(cloudMarkReadMock).not.toHaveBeenCalled();
	});

	it("opens the session at the message, before the session lists have it", async () => {
		renderNotificationCenter();
		await clickOpen();
		await userEvent.click(screen.getByText("Chen Li mentioned you"));
		expect(navigateMock).toHaveBeenCalledWith({
			to: "/projects/$projectId/sessions/$sessionId",
			params: { projectId: "cproj-guest", sessionId: "csess-guest" },
		});
		expect(peekMentionFocus()).toMatchObject({ sessionId: "csess-guest", sequence: 42, body: mention.body, authorName: "Chen Li" });
	});
});

describe("NotificationCenter aside reply rows", () => {
	const reply: CloudCpNotification = {
		id: "n-reply",
		source: "cloud",
		orgId: "org-guest",
		projectId: "cproj-guest",
		sessionId: "csess-guest",
		type: "aside_reply",
		title: "Priya Nair replied in an aside",
		body: "1 s with jitter looks right. Approved.",
		status: "unread",
		metadata: { asideId: "aside-1", replyId: "r-3", authorUserId: "u-nair", authorName: "Priya Nair", sequence: 42, turnId: "turn-2", sessionTitle: "Fix flaky payment retry test", projectName: "checkout-service" },
		createdAt: "2026-07-21T12:30:00Z",
		updatedAt: "2026-07-21T12:30:00Z",
	};
	const mention: CloudCpNotification = {
		...reply,
		id: "n-mention-aside",
		type: "mentioned",
		title: "Chen Li mentioned you",
		body: "Can you check the retry backoff before we merge? @Priya Shah",
		status: "read",
		metadata: { authorUserId: "u-chen", authorName: "Chen Li", sequence: 42, asideId: "aside-1", sessionTitle: "Fix flaky payment retry test", projectName: "checkout-service" },
	};

	beforeEach(() => {
		const pending = peekMentionFocus();
		if (pending) clearMentionFocus(pending.sessionId, pending.nonce);
		resetOpenAsides();
		cloudNotificationsMock.mockReturnValue(cloudNotificationsResult([reply, mention]));
	});

	it("lists a reply to a comment with the comment icon in blue, the line, and its session and project", async () => {
		renderNotificationCenter();
		await clickOpen();
		const row = screen.getByText("Priya Nair replied in an aside").closest<HTMLElement>("[data-notification-source=cloud]")!;
		expect(within(row).getByText("1 s with jitter looks right. Approved.")).toBeInTheDocument();
		expect(within(row).getByText("checkout-service")).toBeInTheDocument();
		expect(within(row).getByText("Fix flaky payment retry test")).toBeInTheDocument();
		const icon = row.querySelector(".icon-message-square");
		expect(icon).not.toBeNull();
		expect(icon?.parentElement).toHaveClass("text-status-working");
		// Both kinds of row sit side by side.
		expect(screen.getByText("Chen Li mentioned you").closest("[data-notification-source=cloud]")?.querySelector(".icon-at-sign")).not.toBeNull();
	});

	it("opens the session with the aside open, at the message", async () => {
		renderNotificationCenter();
		await clickOpen();
		await userEvent.click(screen.getByText("Priya Nair replied in an aside"));
		expect(navigateMock).toHaveBeenCalledWith({
			to: "/projects/$projectId/sessions/$sessionId",
			params: { projectId: "cproj-guest", sessionId: "csess-guest" },
		});
		expect(peekOpenAside("csess-guest")).toMatchObject({ asideId: "aside-1", focusKey: expect.any(Number) });
		expect(peekMentionFocus()).toMatchObject({ sessionId: "csess-guest", sequence: 42, kind: "aside_reply" });
	});

	it("keeps one mention row per aside, each opening onto its own aside", async () => {
		const second: CloudCpNotification = {
			...mention, id: "n-mention-aside-2", status: "unread", title: "Dana Kim mentioned you", body: "Who owns the gateway limit now?",
			metadata: { authorUserId: "u-dana", authorName: "Dana Kim", sequence: 57, asideId: "aside-2", sessionTitle: "Fix flaky payment retry test", projectName: "checkout-service" },
		};
		cloudNotificationsMock.mockReturnValue(cloudNotificationsResult([second, reply, mention]));
		renderNotificationCenter();
		await clickOpen();
		await userEvent.click(screen.getByText("Dana Kim mentioned you"));
		expect(peekOpenAside("csess-guest")?.asideId).toBe("aside-2");
		expect(peekMentionFocus()).toMatchObject({ sequence: 57, asideId: "aside-2" });
		await clickOpen();
		await userEvent.click(screen.getByText("Chen Li mentioned you"));
		expect(peekOpenAside("csess-guest")?.asideId).toBe("aside-1");
		expect(peekMentionFocus()).toMatchObject({ sequence: 42, asideId: "aside-1" });
	});

	it("opens a mention row on its aside too", async () => {
		renderNotificationCenter();
		await clickOpen();
		await userEvent.click(screen.getByText("Chen Li mentioned you"));
		expect(peekOpenAside("csess-guest")?.asideId).toBe("aside-1");
		expect(peekMentionFocus()).toMatchObject({ kind: "mention", asideId: "aside-1" });
	});
});

it.each([false, true])("shows a cloud on the row of a Cloud-started session only (revamp: %s)", async (revamp) => {
	useUiStore.setState({ developerMode: revamp, notificationsRevamp: revamp });
	const message = (id: string, sessionId: string, title: string) => ({ ...allNotifications[0], id, sessionId, target: { kind: "session", sessionId }, title, type: "orchestrator_message" }) as NotificationDTO;
	const page = notificationQueryResult("all");
	page.data.pages[0]!.notifications = [message("cloud", "sess-1", "Nightly triage started Checkout from Cloud"), message("told", "sess-2", "Acme needs your input")];
	notificationQueryMock.mockReturnValue(page);
	workspaceQueryMock.mockReturnValue({ ...workspaceQueryMock(), data: [{ id: "proj-1", name: "acme/app", sessions: [
		{ id: "sess-1", isTerminated: true, status: "terminated", title: "Checkout", cloudOrigin: { sessionId: "c1", name: "n", projectName: "acme", walled: true } },
		{ id: "sess-2", isTerminated: false, status: "working", title: "Orchestrator" },
	] }] });
	renderNotificationCenter();
	await clickOpen();

	const cloud = rowOf("Nightly triage started Checkout from Cloud").querySelector(".icon-cloud-filled");
	expect(cloud).toHaveAttribute("aria-hidden", "true");
	expect(cloud?.parentElement).toHaveClass("text-muted-foreground");
	expect(rowOf("Acme needs your input").querySelector(".icon-cloud-filled")).toBeNull();
	expect(rowOf("Acme needs your input").querySelector(".icon-message-square")).not.toBeNull();
});

describe("NotificationCenter with the Notifications revamp", () => {
	beforeEach(() => useUiStore.setState({ developerMode: true, notificationsRevamp: true }));

	it("toggles a resizable sidebar section and keeps its height independent of Orchestrators", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const originalHeight = useSidebarViewStore.getState().orchestratorsHeight;
		render(
			<QueryClientProvider client={client}>
				<TooltipProvider>
					<SidebarToastProvider>
						<aside><SidebarToastSlot /></aside>
						<NotificationCenter placement="footer" />
					</SidebarToastProvider>
				</TooltipProvider>
			</QueryClientProvider>,
		);
		const trigger = screen.getByRole("button", { name: /unread notifications/ });
		const region = () => screen.queryByRole("region", { name: "Notifications" });
		expect(region()).toBeNull();
		await userEvent.click(trigger);
		const panel = screen.getByRole("region", { name: "Notifications" });
		expect(screen.getByRole("complementary")).toContainElement(panel);
		expect(screen.queryByRole("dialog", { name: "Notifications" })).toBeNull();
		expect(within(panel).getByText("Checkout flow needs input")).toBeInTheDocument();
		vi.spyOn(panel, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 400, 240, 180));
		const divider = within(panel).getByRole("separator");
		fireEvent.pointerDown(divider, { button: 0, clientY: 400, pointerId: 1 });
		fireEvent.pointerMove(divider, { clientY: 350, pointerId: 1 });
		fireEvent.pointerUp(divider, { pointerId: 1 });
		expect(panel.style.height).toBe("230px");
		expect(useSidebarViewStore.getState().orchestratorsHeight).toBe(originalHeight);
		await userEvent.click(trigger);
		expect(region()).toBeNull();
		await userEvent.click(trigger);
		expect(region()?.style.height).toBe("230px");
		const resetDivider = screen.getByRole("separator", { name: "Notifications" });
		vi.spyOn(region()!, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 400, 240, 180));
		fireEvent.doubleClick(resetDivider);
		expect(resetDivider).toHaveAttribute("aria-valuenow", "180");
		expect(region()?.style.height).toBe("");
	});

	it.each(["footer", "rail"] as const)("opens the panel from the sidebar %s", async (placement) => {
		renderNotificationCenter(undefined, placement);
		expect(screen.getByRole("button", { name: /unread notifications/ })).toHaveAttribute("data-telemetry-id", "sidebar.notifications");

		await clickOpen();

		expect(screen.getByRole("dialog", { name: "Notifications" })).toBeInTheDocument();
	});

	it("keeps the footer bell highlighted while its panel is open", async () => {
		renderNotificationCenter(undefined, "footer");
		const trigger = screen.getByRole("button", { name: /unread notifications/ });
		expect(trigger).not.toHaveAttribute("data-active");

		await clickOpen();

		expect(trigger).toHaveAttribute("data-active", "true");
	});

	it("marks an unread row with a dot after its time", async () => {
		renderNotificationCenter();
		await clickOpen();

		expect(rowOf("Checkout flow needs input").querySelector("[data-unread-dot]")).not.toBeNull();
		expect(rowOf("Docs sweep needs input").querySelector("[data-unread-dot]")).toBeNull();
	});

	it("shows the PR title over one line with its state and project", async () => {
		renderNotificationCenter();
		await clickOpen();

		const title = screen.getByLabelText("Fix checkout totals · PR #67");
		const row = title.closest('[role="listitem"]');
		expect(row).not.toBeNull();
		expect(row).toHaveTextContent("Ready to merge · acme/app");
		expect(row).not.toHaveTextContent("Checkout flow");
	});

	it("drops the stock body of a legacy ready notification", async () => {
		const legacyReady = {
			...allNotifications[0],
			title: "Checkout flow is ready to merge",
			body: "CI passed with no blocking review feedback.",
		};
		notificationQueryMock.mockImplementation((status: NotificationListStatus) => ({
			...notificationQueryResult(status),
			data: {
				pageParams: [""],
				pages: [
					{
						notifications: [legacyReady],
						unreadCount: 1,
						unresolvedCount: 1,
					},
				],
			},
		}));
		renderNotificationCenter();
		await clickOpen();

		expect(screen.getByLabelText("PR #67 is ready to merge")).toBeInTheDocument();
		expect(screen.queryByText(/CI passed/)).not.toBeInTheDocument();
		expect(screen.queryByText("Checkout flow is ready to merge")).not.toBeInTheDocument();
	});

	it.each([
		["needs_input", "api-retries needs your input", "Your agent is waiting on you to continue.", null],
		["pr_merged", "PR #12 merged", "Retry failed webhooks is now on main.", "Retry failed webhooks"],
		["pr_closed_unmerged", "PR #12 closed", "Retry failed webhooks was closed without merging. Reopen it if this wasn't intended.", "Retry failed webhooks"],
		["review_completed", "Review complete for PR #12", "Orchestrator finished reviewing this pull request and approved it.", "Approved"],
		["ready_to_merge", "Retry failed webhooks · PR #12", "CI passed with no blocking review feedback.", "Ready to merge"],
	] as const)("keeps only what the %s body adds to its title", async (type, title, body, detail) => {
		notificationQueryMock.mockImplementation((status: NotificationListStatus) => ({
			...notificationQueryResult(status),
			data: {
				pageParams: [""],
				pages: [{ notifications: [{ ...allNotifications[0], type, title, body }], unreadCount: 1, unresolvedCount: 1 }],
			},
		}));
		renderNotificationCenter();
		await clickOpen();

		expect(screen.queryByText(body)).not.toBeInTheDocument();
		if (detail) expect(screen.getByText(detail)).toBeInTheDocument();
	});

	it("draws the earlier panel and rows with the switch off", async () => {
		useUiStore.setState({ notificationsRevamp: false });
		renderNotificationCenter();
		await clickOpen();

		expect(screen.getByRole("dialog", { name: "Notifications" })).not.toHaveAttribute("data-notifications-panel");
		expect(rowOf("Checkout flow needs input").querySelector("[data-unread-dot]")).toBeNull();
	});
});
