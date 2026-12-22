import { renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import type { ReactNode } from "react";

const remotes = vi.hoisted(() => ({ connect: vi.fn(), disconnect: vi.fn(async () => undefined) }));
vi.mock("../lib/bridge", () => ({ aoBridge: { remotes } }));

import { connectHost, connectedHosts } from "../lib/host-clients";
import { useUiStore } from "../stores/ui-store";
import { connectRemoteNotificationStreams, useRemoteNotificationHosts } from "./useRemoteNotifications";

function wrapper({ children }: { children: ReactNode }) {
	return <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{children}</QueryClientProvider>;
}

afterEach(() => vi.unstubAllGlobals());

it("does not resume old hosts or poll them, even with legacy developer settings", async () => {
	useUiStore.setState({ developerMode: true, remoteHosts: true });
	const stream = vi.fn();
	const fetch = vi.fn();
	vi.stubGlobal("EventSource", stream);
	vi.stubGlobal("fetch", fetch);
	const stop = connectRemoteNotificationStreams(new QueryClient());
	const { result, unmount } = renderHook(() => useRemoteNotificationHosts("unread"), { wrapper });
	try {
		await expect(connectHost("http://box.invalid:3001", "box")).rejects.toThrow("Remote hosts are unavailable");
		expect(connectedHosts()).toEqual([]);
		expect(result.current.hosts).toEqual([]);
		expect(stream).not.toHaveBeenCalled();
		expect(fetch).not.toHaveBeenCalled();
		expect(remotes.connect).not.toHaveBeenCalled();
	} finally {
		stop();
		unmount();
	}
});
