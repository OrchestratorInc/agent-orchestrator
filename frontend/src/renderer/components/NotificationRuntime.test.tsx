import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudCpNotification } from "../lib/cloud-cp/types";
import type { NotificationDTO, NotificationsCache } from "../lib/notifications";
import { useNotificationPreferencesStore } from "../stores/notification-preferences-store";
import { useAccessRequestStore } from "../stores/access-request-store";
import { useUiStore } from "../stores/ui-store";
import { NotificationCenter, NotificationRuntime } from "./NotificationCenter";
import { SharedWithYouNotifier } from "./teams/SharedWithYouNotifier";
import { TooltipProvider } from "./ui/tooltip";

const notifications: NotificationDTO[] = [
	{
		id: "ntf_1",
		sessionId: "sess-1",
		projectId: "proj-1",
		prUrl: "",
		type: "needs_input",
		title: "Needs input",
		body: "",
		status: "unread",
		createdAt: "2026-06-16T10:00:00Z",
		target: { kind: "session", sessionId: "sess-1" },
	},
	{
		id: "ntf_2",
		sessionId: "sess-2",
		projectId: "proj-1",
		prUrl: "",
		type: "ready_to_merge",
		title: "Ready to merge",
		body: "",
		status: "unread",
		createdAt: "2026-06-16T11:00:00Z",
		target: { kind: "session", sessionId: "sess-2" },
	},
];

const unreadCache: NotificationsCache = {
	pages: [{ notifications, nextCursor: undefined, unreadCount: notifications.length, unresolvedCount: notifications.length }],
	pageParams: [""],
};

const { setBadge, show, clickListeners, navigateToSession, retainLinkedCloudSession, cloud } = vi.hoisted(() => ({
	setBadge: vi.fn(),
	show: vi.fn(async (_notification: { type?: string }) => undefined),
	clickListeners: new Set<(id: string) => void>(),
	navigateToSession: vi.fn(),
	retainLinkedCloudSession: vi.fn(),
	// The Cloud inbox CloudNotificationRuntime keeps live; absent until a test loads one.
	cloud: { data: undefined as { items: CloudCpNotification[]; unreadCount: number } | undefined, orgId: "org-1", teams: false, ready: false },
}));

// Reporting attention to daemons is covered by desktop-attention-reporter.test.ts.
vi.mock("../hooks/useDesktopAttentionReporter", () => ({ useDesktopAttentionReporter: () => undefined }));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn(), useParams: () => ({}), useSearch: () => ({}) }));
vi.mock("../lib/navigate-to-session", () => ({ useNavigateToSession: () => navigateToSession }));
vi.mock("../hooks/useCloudNotifications", () => ({
	useCloudNotifications: () => ({ data: cloud.data, items: cloud.data?.items, unreadCount: cloud.data?.unreadCount ?? 0, markRead: async () => undefined }),
}));
// The whole shape: the runtime also mounts CloudMentionRuntime, which reads the
// base URL and client. Not ready, so it loads no notification settings.
vi.mock("../hooks/useCloudCp", () => ({
	useCloudCp: () => ({ userId: "user-1", baseUrl: "https://cloud.test", ready: cloud.ready, client: {} }),
}));
vi.mock("../hooks/useTeamsEnabled", () => ({ useTeamsEnabled: () => cloud.teams }));
vi.mock("../hooks/useCloudOrg", () => ({ useCloudOrg: () => ({ org: { id: cloud.orgId } }) }));

vi.mock("../hooks/useWorkspaceQuery", async (importOriginal) => ({ ...((await importOriginal()) as object), retainLinkedCloudSession }));

vi.mock("../hooks/useNotificationsQuery", async (importOriginal) => ({
	...((await importOriginal()) as object),
	useNotificationsQuery: () => ({ data: unreadCache, isError: false }),
}));

vi.mock("../lib/notifications", async (importOriginal) => ({
	...((await importOriginal()) as object),
	createNotificationsTransport: () => ({ connect: () => undefined }),
}));

vi.mock("../lib/bridge", () => ({
	aoBridge: {
		notifications: {
			setBadge,
			show,
			devBounce: vi.fn(),
			onClick: (listener: (id: string) => void) => {
				clickListeners.add(listener);
				return () => clickListeners.delete(listener);
			},
		},
		remotes: { list: async () => [], onLendChanged: () => () => undefined },
		app: { onMenuAction: () => () => undefined, onScrollPhase: () => () => undefined },
	},
}));

function renderRuntimeOnly() {
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return render(
		<QueryClientProvider client={queryClient}>
			{/* NotificationCenter (the bell) is intentionally NOT mounted here. */}
			<NotificationRuntime />
		</QueryClientProvider>,
	);
}

beforeEach(() => {
	useNotificationPreferencesStore.setState({ enabled: true, filters: { mutedKinds: [], mutedSources: [] }, loaded: true });
});

describe("NotificationRuntime badge sync", () => {
	it("syncs the launcher badge without the notification bell being mounted", async () => {
		setBadge.mockClear();

		renderRuntimeOnly();

		// The badge must update purely from the always-mounted runtime, independent
		// of NotificationCenter, which Linux hides from the topbar and only mounts
		// on the sessions board.
		await waitFor(() => expect(setBadge).toHaveBeenCalledWith(notifications.length));
	});

	it("keeps the launcher badge at zero until the saved preferences load", async () => {
		setBadge.mockClear();
		useNotificationPreferencesStore.setState({ loaded: false });

		renderRuntimeOnly();

		// The defaults would count everything; a saved "off" must never flash a count.
		await waitFor(() => expect(setBadge).toHaveBeenCalledWith(0));
		expect(setBadge).not.toHaveBeenCalledWith(notifications.length);
		act(() => useNotificationPreferencesStore.setState({ loaded: true, filters: { mutedKinds: ["ready_to_merge"], mutedSources: [] } }));
		await waitFor(() => expect(setBadge).toHaveBeenLastCalledWith(1));
		expect(setBadge).not.toHaveBeenCalledWith(notifications.length);
	});
});

function cloudNotification(id: string, overrides: Partial<CloudCpNotification> = {}): CloudCpNotification {
	return {
		id,
		source: "cloud",
		orgId: "org-1",
		projectId: "cloud-proj",
		sessionId: "cloud-sess",
		type: "needs_input",
		title: `Cloud ${id}`,
		body: "Waiting on you",
		status: "unread",
		createdAt: "2026-06-16T12:00:00Z",
		updatedAt: "2026-06-16T12:00:00Z",
		...overrides,
	};
}

describe("NotificationRuntime Cloud notifications", () => {
	it("counts Cloud unread in the launcher badge, as the bell does", async () => {
		setBadge.mockClear();
		cloud.data = { items: [cloudNotification("c1")], unreadCount: 3 };
		try {
			renderRuntimeOnly();
			await waitFor(() => expect(setBadge).toHaveBeenCalledWith(notifications.length + 3));
		} finally {
			cloud.data = undefined;
		}
	});

	it("raises an OS notification for a new Cloud row without replaying the loaded inbox, and opens its session on click", () => {
		show.mockClear();
		navigateToSession.mockClear();
		cloud.orgId = "org-1";
		cloud.data = { items: [cloudNotification("old")], unreadCount: 1 };
		try {
			const view = renderRuntimeOnly();
			expect(show).not.toHaveBeenCalled();

			cloud.data = { items: [cloudNotification("new"), cloudNotification("read", { status: "read" }), cloudNotification("old")], unreadCount: 2 };
			view.rerender(
				<QueryClientProvider client={new QueryClient()}>
					<NotificationRuntime />
				</QueryClientProvider>,
			);
			expect(show).toHaveBeenCalledTimes(1);
			expect(show).toHaveBeenCalledWith({ id: "cloud-notification:new", title: "Cloud new", body: "Waiting on you", type: "needs_input", watched: false, alertWhenFocused: false });

			act(() => { for (const listener of clickListeners) listener("cloud-notification:new"); });
			expect(navigateToSession).toHaveBeenCalledWith("cloud-proj", "cloud-sess");

			// Another organization's inbox is a new inbox, not a burst of new rows.
			cloud.orgId = "org-2";
			cloud.data = { items: [cloudNotification("other-org", { orgId: "org-2" })], unreadCount: 1 };
			view.rerender(
				<QueryClientProvider client={new QueryClient()}>
					<NotificationRuntime />
				</QueryClientProvider>,
			);
			expect(show).toHaveBeenCalledTimes(1);
			view.unmount();
		} finally {
			cloud.data = undefined;
			cloud.orgId = "org-1";
		}
	});

	it("tells someone whose request window is closed how their access request ended, and opens only a session they were let into", () => {
		show.mockClear();
		navigateToSession.mockClear();
		cloud.data = { items: [], unreadCount: 0 };
		try {
			const view = renderRuntimeOnly();
			const kinds = ["session_access_granted", "session_access_declined", "session_access_closed"];
			cloud.data = { items: kinds.map((type) => cloudNotification(type, { type, body: "" })), unreadCount: 3 };
			view.rerender(
				<QueryClientProvider client={new QueryClient()}>
					<NotificationRuntime />
				</QueryClientProvider>,
			);
			expect(show.mock.calls.map(([alert]) => alert.type)).toEqual(kinds);
			for (const type of ["session_access_declined", "session_access_closed"]) act(() => { for (const listener of clickListeners) listener(`cloud-notification:${type}`); });
			expect(navigateToSession).not.toHaveBeenCalled();
			act(() => { for (const listener of clickListeners) listener("cloud-notification:session_access_granted"); });
			expect(navigateToSession).toHaveBeenCalledWith("cloud-proj", "cloud-sess");
			view.unmount();
		} finally {
			cloud.data = undefined;
		}
	});

	it("opens a session or answers a request in another organization from its row, popup or OS alert", async () => {
		useUiStore.setState({ developerMode: true, notificationsRevamp: true });
		show.mockClear();
		cloud.data = { items: [], unreadCount: 0 };
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const invalidate = vi.spyOn(queryClient, "invalidateQueries");
		const tree = () => (
			<QueryClientProvider client={queryClient}>
				<TooltipProvider><NotificationRuntime /><NotificationCenter /></TooltipProvider>
			</QueryClientProvider>
		);
		const view = render(tree());
		const opened = ({ orgId, sessionId, type }: CloudCpNotification, open: () => void) => {
			for (const mock of [navigateToSession, retainLinkedCloudSession, invalidate]) mock.mockClear();
			act(() => useAccessRequestStore.getState().clear());
			act(open);
			if (type === "session_access_requested") {
				expect(useAccessRequestStore.getState()).toMatchObject({ orgId, sessionId, requestId: "request-1" });
				return expect(navigateToSession).not.toHaveBeenCalled();
			}
			expect(navigateToSession).toHaveBeenCalledWith("cloud-proj", sessionId);
			if (orgId === "org-1") return expect(retainLinkedCloudSession).not.toHaveBeenCalled();
			expect(retainLinkedCloudSession).toHaveBeenCalledWith("https://cloud.test", "user-1", { orgId, projectId: "cloud-proj", sessionId });
			expect(retainLinkedCloudSession.mock.invocationCallOrder[0]).toBeLessThan(navigateToSession.mock.invocationCallOrder[0]!);
			expect(invalidate).toHaveBeenCalledWith({ queryKey: ["cloud-shared-workspaces"] });
		};
		try {
			const items = [
				cloudNotification("own", { sessionId: "s1", type: "session_access_granted" }),
				cloudNotification("granted", { orgId: "org-2", sessionId: "s2", type: "session_access_granted" }),
				cloudNotification("requested", { orgId: "org-2", sessionId: "s3", type: "session_access_requested", metadata: { accessRequestId: "request-1" } }),
			];
			cloud.data = { items, unreadCount: items.length };
			view.rerender(tree());
			const popup = (title: string) => useUiStore.getState().globalToasts.find((toast) => toast.title === title);
			for (const item of items) {
				opened(item, () => { for (const listener of clickListeners) listener(`cloud-notification:${item.id}`); });
				await waitFor(() => expect(popup(item.title)).toBeDefined());
				opened(item, () => popup(item.title)!.onOpen!());
				const bell = screen.getByRole("button", { name: /notifications/i });
				fireEvent.click(bell);
				const row = await screen.findByText(item.title);
				opened(item, () => { fireEvent.click(row); });
				if (item.id === "requested") expect(bell).toHaveFocus();
			}
			view.unmount();
		} finally {
			useAccessRequestStore.getState().clear();
			useUiStore.getState().clearGlobalToast();
			useUiStore.setState({ developerMode: false, notificationsRevamp: false });
			cloud.data = undefined;
		}
	});

	it("leaves a grant to the share message with Teams on, and pops it up when the shared list never says it", async () => {
		useUiStore.setState({ developerMode: true, notificationsRevamp: true });
		Object.assign(cloud, { teams: true, ready: true, data: { items: [], unreadCount: 0 } });
		const queryKey = ["cloud-shared-workspaces", "https://cloud.test", "user-1"];
		const shared = vi.fn(async (): Promise<unknown[]> => []);
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const tree = () => <QueryClientProvider client={queryClient}><SharedWithYouNotifier /><NotificationRuntime /></QueryClientProvider>;
		const view = render(tree());
		const grant = (id: string) => {
			const item = cloudNotification(id, { sessionId: id, type: "session_access_granted" });
			cloud.data = { items: [item, ...cloud.data!.items], unreadCount: 1 };
			view.rerender(tree());
		};
		const titles = () => useUiStore.getState().globalToasts.map((toast) => toast.title);
		try {
			await act(() => queryClient.prefetchQuery({ queryKey, queryFn: shared }));
			const source = { source: "direct", grantId: "g1", byName: "Alice" };
			shared.mockResolvedValue([{ id: "cloud-proj", name: "web", sessions: [{ id: "told", title: "Fix auth" }], shared: { sessions: { told: source } } }]);
			grant("told");
			await waitFor(() => expect(titles()).toEqual([expect.stringContaining("Fix auth")]));
			useUiStore.getState().clearGlobalToast();
			let answer = () => {};
			shared.mockImplementation(() => new Promise((resolve) => {
				answer = () => resolve([{ id: "cloud-proj", name: "web", sessions: [{ id: "busy", title: "Fix build" }], shared: { sessions: { told: source, busy: { ...source, grantId: "g2" } } } }]);
			}));
			grant("busy");
			for (let refresh = 0; refresh < 3; refresh++) await act(async () => { void queryClient.invalidateQueries({ queryKey, refetchType: "all" }); await new Promise((resolve) => setTimeout(resolve, 5)); });
			expect(titles()).toEqual([]);
			await act(async () => { answer(); await new Promise((resolve) => setTimeout(resolve, 150)); });
			expect(titles()).toEqual([expect.stringContaining("Fix build")]);
			shared.mockRejectedValue(new Error("offline"));
			grant("untold");
			await waitFor(() => expect(titles()).toContain("Cloud untold"));
			expect(titles()).not.toContain("Cloud told");
			view.unmount();
		} finally {
			useUiStore.getState().clearGlobalToast();
			useUiStore.setState({ developerMode: false, notificationsRevamp: false });
			Object.assign(cloud, { teams: false, ready: false, data: undefined });
			window.localStorage.clear();
		}
	});

	it("raises no OS notification for a Cloud row that arrives before the saved preferences load", () => {
		show.mockClear();
		useNotificationPreferencesStore.setState({ loaded: false });
		cloud.data = { items: [cloudNotification("old")], unreadCount: 1 };
		try {
			const view = renderRuntimeOnly();
			cloud.data = { items: [cloudNotification("early"), cloudNotification("old")], unreadCount: 2 };
			view.rerender(
				<QueryClientProvider client={new QueryClient()}>
					<NotificationRuntime />
				</QueryClientProvider>,
			);
			// The saved preferences mute Cloud; the row must not alert in the meantime or after.
			act(() => useNotificationPreferencesStore.setState({ loaded: true, filters: { mutedKinds: [], mutedSources: ["cloud"] } }));
			expect(show).not.toHaveBeenCalled();
			view.unmount();
		} finally {
			cloud.data = undefined;
		}
	});

	it("leaves a new mention or aside reply to CloudMentionRuntime, so it alerts once and as the person's settings allow", () => {
		show.mockClear();
		cloud.data = { items: [cloudNotification("old")], unreadCount: 1 };
		try {
			const view = renderRuntimeOnly();
			cloud.data = {
				items: [
					cloudNotification("mention", { type: "mentioned" }),
					cloudNotification("reply", { type: "aside_reply" }),
					cloudNotification("new"),
					cloudNotification("old"),
				],
				unreadCount: 4,
			};
			view.rerender(
				<QueryClientProvider client={new QueryClient()}>
					<NotificationRuntime />
				</QueryClientProvider>,
			);
			expect(show).toHaveBeenCalledTimes(1);
			expect(show).toHaveBeenCalledWith(expect.objectContaining({ id: "cloud-notification:new" }));
			view.unmount();
		} finally {
			cloud.data = undefined;
		}
	});
});
