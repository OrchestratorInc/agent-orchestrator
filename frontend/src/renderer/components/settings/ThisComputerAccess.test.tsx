import { render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { listAccountRemoteHosts, saveAccountRemoteHost, setAccountHostCloudSessions, deleteAccountRemoteHost } from "../../lib/account-remote-hosts";
import { ThisComputerAccess } from "./ThisComputerAccess";

const mocks = vi.hoisted(() => ({ GET: vi.fn(), POST: vi.fn(), settings: { cloudControlPlaneUrl: "" } }));
vi.mock("../../lib/api-client", () => ({ apiClient: { GET: mocks.GET, POST: mocks.POST } }));
vi.mock("../../hooks/useSettings", () => ({ useSettings: () => ({ settings: mocks.settings }) }));

const staleUrl = "https://example.invalid";

afterEach(() => {
	vi.unstubAllGlobals();
	vi.clearAllMocks();
});

it.each(["", staleUrl])("keeps sharing unavailable without polling mobile or activating a tunnel for %j", async (url) => {
	mocks.settings.cloudControlPlaneUrl = url;
	const fetch = vi.fn();
	vi.stubGlobal("fetch", fetch);
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	client.setQueryData(["account-remote-hosts", url], [{ hostId: "old", label: "Old machine", cloudSessions: true }]);
	const view = render(<QueryClientProvider client={client}><ThisComputerAccess /></QueryClientProvider>);
	await client.invalidateQueries();
	expect(view.container).toBeEmptyDOMElement();
	expect(screen.queryByRole("switch")).toBeNull();
	expect(client.isFetching()).toBe(0);
	expect(mocks.GET).not.toHaveBeenCalled();
	expect(mocks.POST).not.toHaveBeenCalled();
	expect(fetch).not.toHaveBeenCalled();
});

it("rejects stale account host operations before sending any requests", async () => {
	const fetch = vi.fn();
	vi.stubGlobal("fetch", fetch);
	await expect(listAccountRemoteHosts(staleUrl)).rejects.toThrow(/unavailable/);
	await expect(saveAccountRemoteHost(staleUrl, { hostId: "old", label: "Old machine", token: "fixture" })).rejects.toThrow(/unavailable/);
	await expect(setAccountHostCloudSessions(staleUrl, "old", true)).rejects.toThrow(/unavailable/);
	await expect(deleteAccountRemoteHost(staleUrl, "old")).rejects.toThrow(/unavailable/);
	expect(fetch).not.toHaveBeenCalled();
});
