import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";

const { setBadge, show, inbox } = vi.hoisted(() => ({
	setBadge: vi.fn(),
	show: vi.fn(),
	inbox: { rows: [] as Array<Record<string, unknown>> },
}));

// Reporting attention to daemons is covered by desktop-attention-reporter.test.ts.
vi.mock("../hooks/useDesktopAttentionReporter", () => ({ useDesktopAttentionReporter: () => undefined }));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn(), useParams: () => ({}) }));
vi.mock("../lib/navigate-to-session", () => ({ useNavigateToSession: () => vi.fn() }));
vi.mock("../hooks/useCloudNotifications", () => ({
	useCloudNotifications: () => ({ items: [], unreadCount: 0 }),
}));
vi.mock("../hooks/useCloudCp", () => ({
	useCloudCp: () => ({ userId: "user-1", baseUrl: "https://cloud.test", ready: false, client: {} }),
}));
vi.mock("../hooks/useCloudOrg", () => ({ useCloudOrg: () => ({ org: { id: "org-1" } }) }));
vi.mock("../hooks/useRemoteNotifications", () => ({
	useRemoteNotificationHosts: () => ({ hosts: [], totalUnreadCount: 0 }),
	connectRemoteNotificationStreams: () => () => {},
}));
vi.mock("../lib/api-client", async (importOriginal) => ({
	...await importOriginal<typeof import("../lib/api-client")>(),
	apiClient: { GET: vi.fn(async () => ({
		data: { notifications: inbox.rows, unreadCount: inbox.rows.length, unresolvedCount: 0 },
	})) },
	getApiBaseUrl: () => "http://127.0.0.1:3001",
	subscribeApiBaseUrl: () => () => {},
}));
vi.mock("../lib/bridge", () => ({
	aoBridge: {
		daemon: { onStatus: () => () => {} },
		notifications: { setBadge, show, onClick: () => () => {} },
		remotes: { list: async () => [], onLendChanged: () => () => undefined },
	},
}));

import { NotificationRuntime } from "./NotificationCenter";
import { markAllCachedNotificationsRead, unreadNotificationsQueryKey } from "../lib/notifications";
import { showNotificationToast } from "../lib/notification-toast";
import { useUiStore } from "../stores/ui-store";
import { useNotificationPreferencesStore } from "../stores/notification-preferences-store";

const row = (id: string) => ({
	id, sessionId: "s-1", projectId: "proj", type: "needs_input", status: "unread", title: `${id} needs your input`, body: "",
	createdAt: "2026-12-14T10:00:00Z", target: { kind: "session", sessionId: "s-1" },
});

function mount() {
	class EventSourceStub {
		addEventListener() {}
		close() {}
	}
	vi.stubGlobal("EventSource", EventSourceStub);
	useUiStore.setState({ developerMode: true, notificationsRevamp: true });
	useNotificationPreferencesStore.setState({ enabled: true, filters: { mutedKinds: [], mutedSources: [] }, loaded: true });
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const view = render(<QueryClientProvider client={queryClient}><NotificationRuntime /></QueryClientProvider>);
	return { queryClient, cleanup: () => { view.unmount(); queryClient.clear(); vi.unstubAllGlobals(); useUiStore.getState().clearGlobalToast(); useUiStore.setState({ developerMode: false, notificationsRevamp: false }); } };
}

const toastShown = (id: string) => useUiStore.getState().globalToasts.some((toast) => toast.dedupeKey === `notification:${id}`);

it("takes a notification's toast out of the deck once the notification is read some other way", async () => {
	inbox.rows = [row("n1"), row("n2")];
	const { queryClient, cleanup } = mount();
	try {
		await waitFor(() => expect(setBadge).toHaveBeenLastCalledWith(2));
		act(() => {
			showNotificationToast({ id: "n1", type: "needs_input", title: "n1 needs your input" }, undefined);
			showNotificationToast({ id: "n2", type: "needs_input", title: "n2 needs your input" }, undefined);
		});
		expect(toastShown("n1") && toastShown("n2")).toBe(true);
		// Opening its session (or the bell) reads it.
		act(() => markAllCachedNotificationsRead(queryClient, ["n1"], 1));
		await waitFor(() => expect(toastShown("n1")).toBe(false));
		expect(toastShown("n2")).toBe(true);
	} finally {
		cleanup();
	}
});

it("takes it out once the unread list it was in no longer has it (read in another window, or resolved)", async () => {
	inbox.rows = [row("n3")];
	const { queryClient, cleanup } = mount();
	try {
		await waitFor(() => expect(setBadge).toHaveBeenLastCalledWith(1));
		act(() => showNotificationToast({ id: "n3", type: "needs_input", title: "n3 needs your input" }, undefined));
		expect(toastShown("n3")).toBe(true);
		inbox.rows = [];
		await act(() => queryClient.invalidateQueries({ queryKey: unreadNotificationsQueryKey }));
		await waitFor(() => expect(toastShown("n3")).toBe(false));
		expect(show).not.toHaveBeenCalled();
	} finally {
		cleanup();
	}
});
