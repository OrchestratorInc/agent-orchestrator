import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";

const { setBadge, show, inbox, cloud } = vi.hoisted(() => ({
	setBadge: vi.fn(),
	show: vi.fn(async () => undefined),
	inbox: { rows: [] as Array<Record<string, unknown>> },
	cloud: { userId: "user-1" as string | undefined },
}));

// Reporting attention to daemons is covered by desktop-attention-reporter.test.ts.
vi.mock("../hooks/useDesktopAttentionReporter", () => ({ useDesktopAttentionReporter: () => undefined }));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn(), useParams: () => ({}), useSearch: () => ({}) }));
vi.mock("../lib/navigate-to-session", () => ({ useNavigateToSession: () => vi.fn() }));
vi.mock("../hooks/useCloudNotifications", () => ({
	useCloudNotifications: () => ({ items: [], unreadCount: 0 }),
}));
vi.mock("../hooks/useCloudCp", () => ({
	useCloudCp: () => ({ userId: cloud.userId, baseUrl: "https://cloud.test", ready: false, client: {} }),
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

const sources: Array<{ dispatch: (type: string, data: unknown) => void }> = [];

function mount() {
	sources.length = 0;
	class EventSourceStub {
		listeners = new Map<string, (event: MessageEvent<string>) => void>();
		constructor() {
			sources.push(this);
		}
		addEventListener(type: string, listener: EventListener) {
			this.listeners.set(type, listener as (event: MessageEvent<string>) => void);
		}
		dispatch(type: string, data: unknown) {
			this.listeners.get(type)?.({ data: JSON.stringify(data) } as MessageEvent<string>);
		}
		close() {}
	}
	vi.stubGlobal("EventSource", EventSourceStub);
	useUiStore.setState({ developerMode: true, notificationsRevamp: true });
	useNotificationPreferencesStore.setState({ enabled: true, filters: { mutedKinds: [], mutedSources: [] }, loaded: true });
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const tree = () => <QueryClientProvider client={queryClient}><NotificationRuntime /></QueryClientProvider>;
	const view = render(tree());
	return { queryClient, rerender: () => view.rerender(tree()), cleanup: () => { view.unmount(); queryClient.clear(); vi.unstubAllGlobals(); useUiStore.getState().clearGlobalToast(); useUiStore.setState({ developerMode: false, notificationsRevamp: false }); } };
}

const toastShown = (id: string) => useUiStore.getState().globalToasts.some((toast) => toast.dedupeKey === `notification:${id}`);

it("keeps a notification's popup up when the notification is read some other way", async () => {
	inbox.rows = [row("n1"), row("n2")];
	const { queryClient, cleanup } = mount();
	try {
		await waitFor(() => expect(setBadge).toHaveBeenLastCalledWith(2));
		act(() => {
			showNotificationToast({ id: "n1", type: "needs_input", title: "n1 needs your input" }, undefined);
			showNotificationToast({ id: "n2", type: "needs_input", title: "n2 needs your input" }, undefined);
		});
		// Opening its session (or the bell) reads it; only the person takes the popup down.
		act(() => markAllCachedNotificationsRead(queryClient, ["n1"], 1));
		await waitFor(() => expect(setBadge).toHaveBeenLastCalledWith(1));
		expect(toastShown("n1") && toastShown("n2")).toBe(true);
	} finally {
		cleanup();
	}
});

it("keeps it up when the unread list no longer has it (read in another window, resolved, or its session archived)", async () => {
	inbox.rows = [row("n3")];
	const { queryClient, cleanup } = mount();
	try {
		await waitFor(() => expect(setBadge).toHaveBeenLastCalledWith(1));
		act(() => showNotificationToast({ id: "n3", type: "needs_input", title: "n3 needs your input" }, undefined));
		inbox.rows = [];
		await act(() => queryClient.invalidateQueries({ queryKey: unreadNotificationsQueryKey }));
		await waitFor(() => expect(setBadge).toHaveBeenLastCalledWith(0));
		expect(toastShown("n3")).toBe(true);
		expect(show).not.toHaveBeenCalled();
	} finally {
		cleanup();
	}
});

it("takes a popup out when its notification is deleted, and every local one when they are all cleared", async () => {
	inbox.rows = [row("n4"), row("n5"), row("n6")];
	const { cleanup } = mount();
	try {
		await waitFor(() => expect(setBadge).toHaveBeenLastCalledWith(3));
		act(() => {
			for (const id of ["n4", "n5", "n6"]) showNotificationToast({ id, type: "needs_input", title: `${id} needs your input` }, undefined);
			useUiStore.getState().showGlobalToast("Copied", undefined, { dedupeKey: "copied" });
		});
		const source = sources.at(-1)!;
		act(() => source.dispatch("notification_deleted", row("n4")));
		await waitFor(() => expect(toastShown("n4")).toBe(false));
		expect(toastShown("n5") && toastShown("n6")).toBe(true);
		act(() => source.dispatch("notification_cleared", { clearId: "clear-1", clearEpoch: "epoch-1", clearSequence: 1 }));
		await waitFor(() => expect(toastShown("n5") || toastShown("n6")).toBe(false));
		// Other toasts are not notifications and keep their own timers.
		expect(useUiStore.getState().globalToasts.map((toast) => toast.dedupeKey)).toEqual(["copied"]);
	} finally {
		cleanup();
	}
});

it("takes Cloud popups down, unread, when the Cloud account changes or signs out", async () => {
	inbox.rows = [row("n7")];
	cloud.userId = "user-1";
	const read = vi.fn();
	const { rerender, cleanup } = mount();
	try {
		await waitFor(() => expect(setBadge).toHaveBeenLastCalledWith(1));
		act(() => {
			showNotificationToast({ id: "cloud-notification:c1", type: "needs_input", title: "Cloud needs your input" }, undefined, read);
			showNotificationToast({ id: "n7", type: "needs_input", title: "n7 needs your input" }, undefined);
		});
		expect(toastShown("cloud-notification:c1")).toBe(true);
		cloud.userId = "user-2";
		act(() => rerender());
		await waitFor(() => expect(toastShown("cloud-notification:c1")).toBe(false));
		// The next account's popups and local ones stay; nothing was read for the old account.
		expect(toastShown("n7")).toBe(true);
		expect(read).not.toHaveBeenCalled();
	} finally {
		cloud.userId = "user-1";
		cleanup();
	}
});
