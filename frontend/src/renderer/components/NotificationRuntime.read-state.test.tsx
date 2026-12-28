import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";

const { setBadge, show, inbox } = vi.hoisted(() => ({
	setBadge: vi.fn(),
	show: vi.fn(async () => undefined),
	inbox: { unreadCount: 36 },
}));

// Reporting attention to daemons is covered by desktop-attention-reporter.test.ts.
vi.mock("../hooks/useDesktopAttentionReporter", () => ({ useDesktopAttentionReporter: () => undefined }));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn(), useParams: () => ({}), useSearch: () => ({}) }));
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
		data: { notifications: [], unreadCount: inbox.unreadCount, unresolvedCount: 0 },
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
import { useNotificationPreferencesStore } from "../stores/notification-preferences-store";

it("updates the launcher badge after an API mark-read while the bell stays closed", async () => {
	const listeners = new Map<string, () => void>();
	class EventSourceStub {
		addEventListener(type: string, listener: () => void) { listeners.set(type, listener); }
		close() {}
	}
	vi.stubGlobal("EventSource", EventSourceStub);
	useNotificationPreferencesStore.setState({ enabled: true, filters: { mutedKinds: [], mutedSources: [] }, loaded: true });
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const view = render(<QueryClientProvider client={queryClient}><NotificationRuntime /></QueryClientProvider>);
	try {
		await waitFor(() => expect(setBadge).toHaveBeenLastCalledWith(36));
		inbox.unreadCount = 4;
		act(() => { listeners.get("notification_read_changed")?.(); });
		await waitFor(() => expect(setBadge).toHaveBeenLastCalledWith(4));
		expect(show).not.toHaveBeenCalled();
	} finally {
		view.unmount();
		queryClient.clear();
		vi.unstubAllGlobals();
	}
});
