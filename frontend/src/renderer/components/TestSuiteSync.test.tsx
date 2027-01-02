import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	daemon: { testSuite: false },
	here: vi.fn(),
	there: vi.fn(),
	cloud: vi.fn(),
	hosts: [] as string[],
	ready: true,
	client: {} as { putTestSuite: (body: { enabled: boolean }) => Promise<unknown> },
}));
mocks.client.putTestSuite = mocks.cloud;
vi.mock("../lib/api-client", async (original) => ({
	...(await original<typeof import("../lib/api-client")>()),
	apiClient: { GET: async () => ({ data: { ...mocks.daemon } }), PATCH: mocks.here },
}));
vi.mock("../lib/host-clients", async (original) => ({
	...(await original<typeof import("../lib/host-clients")>()),
	clientForHost: (hostId: string) => ({ PATCH: (path: string, options: { body: unknown }) => mocks.there(hostId, path, options.body) }),
}));
vi.mock("../hooks/useHostConnection", () => ({ useConnectedHosts: () => mocks.hosts }));
vi.mock("../hooks/useCloudCp", () => ({ useCloudCp: () => ({ client: mocks.client, ready: mocks.ready, baseUrl: "https://cp.test", userId: "u1" }) }));

import { settingsQueryKey } from "../hooks/useSettings";
import { useUiStore } from "../stores/ui-store";
import { TestSuiteSync } from "./TestSuiteSync";

async function open() {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const app = () => <QueryClientProvider client={client}><TestSuiteSync /></QueryClientProvider>;
	const view = render(app());
	await waitFor(() => expect(client.getQueryData(settingsQueryKey)).toBeDefined());
	return {
		unmount: view.unmount,
		refresh: () => view.rerender(app()),
		switchTo: async (testSuite: boolean) => {
			mocks.daemon.testSuite = testSuite;
			await act(() => client.invalidateQueries());
		},
	};
}
const route = "/api/v1/settings/test-suite";

beforeEach(() => {
	window.localStorage.clear();
	mocks.daemon.testSuite = false;
	mocks.hosts = ["local", "box", "cloud:org"];
	mocks.ready = true;
	mocks.here.mockReset().mockImplementation(async (_path, { body }: { body: { enabled: boolean } }) => {
		mocks.daemon.testSuite = body.enabled;
		return { data: {} };
	});
	mocks.there.mockReset().mockResolvedValue({ data: {} });
	mocks.cloud.mockReset().mockResolvedValue({});
	useUiStore.setState({ developerMode: true });
});

describe("TestSuiteSync", () => {
	it("tells connected hosts and Cloud of each change, and nothing while it was never on", async () => {
		const app = await open();
		expect(mocks.there).not.toHaveBeenCalled();
		expect(mocks.cloud).not.toHaveBeenCalled();
		await app.switchTo(true);
		await waitFor(() => expect(mocks.there.mock.calls).toEqual([["box", route, { enabled: true }]]));
		await waitFor(() => expect(mocks.cloud.mock.calls).toEqual([[{ enabled: true }]]));
		await app.switchTo(false);
		await waitFor(() => expect(mocks.there).toHaveBeenLastCalledWith("box", route, { enabled: false }));
		await waitFor(() => expect(mocks.cloud).toHaveBeenLastCalledWith({ enabled: false }));
		expect(mocks.here).not.toHaveBeenCalled();
	});

	it("switches it off everywhere with Developer mode, and leaves it off when that comes back", async () => {
		mocks.daemon.testSuite = true;
		await open();
		await waitFor(() => expect(mocks.cloud).toHaveBeenCalledWith({ enabled: true }));
		act(() => useUiStore.setState({ developerMode: false }));
		await waitFor(() => expect(mocks.here).toHaveBeenCalledWith(route, { body: { enabled: false } }));
		await waitFor(() => expect(mocks.there).toHaveBeenLastCalledWith("box", route, { enabled: false }));
		await waitFor(() => expect(mocks.cloud).toHaveBeenLastCalledWith({ enabled: false }));
		act(() => useUiStore.setState({ developerMode: true }));
		expect(mocks.daemon.testSuite).toBe(false);
		expect(mocks.cloud).toHaveBeenCalledTimes(2);
	});

	it("tells a host and Cloud when they connect, also that it was switched off meanwhile", async () => {
		mocks.daemon.testSuite = true;
		const app = await open();
		await waitFor(() => expect(mocks.there).toHaveBeenCalledTimes(1));
		mocks.hosts = ["local"];
		mocks.ready = false;
		app.refresh();
		await app.switchTo(false);
		expect(mocks.there).toHaveBeenCalledTimes(1);
		app.unmount();

		mocks.hosts = ["local", "box", "never-told"];
		mocks.ready = true;
		await open();
		await waitFor(() => expect(mocks.there.mock.calls.slice(1)).toEqual([["box", route, { enabled: false }]]));
		await waitFor(() => expect(mocks.cloud).toHaveBeenLastCalledWith({ enabled: false }));
	});

	it("goes on when a host or a control plane predates the switch", async () => {
		mocks.there.mockResolvedValue({ error: { code: "NOT_FOUND" } });
		mocks.cloud.mockRejectedValue(new Error("404"));
		mocks.daemon.testSuite = true;
		await open();
		await waitFor(() => expect(mocks.cloud).toHaveBeenCalled());
		expect(mocks.here).not.toHaveBeenCalled();
	});
});
