import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { get, patch } = vi.hoisted(() => ({ get: vi.fn(), patch: vi.fn() }));
vi.mock("../lib/api-client", async (original) => ({ ...(await original<typeof import("../lib/api-client")>()), apiClient: { GET: get, PATCH: patch } }));
import { LOCAL_HOST } from "../lib/hosts";
import { useUiStore } from "../stores/ui-store";
import { useSettings } from "./useSettings";
import { useSyncNewAgentsHost } from "./useSyncNewAgentsHost";

let testSuite = true;

/** The app beside a daemon that answers with this machine, once its settings are read. */
async function setup(saved?: string) {
	const daemonHas = (hostId?: string) => get.mockResolvedValue({ data: { newAgentsHost: hostId, testSuite } });
	daemonHas(saved);
	const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
	const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
	const view = renderHook(() => { useSyncNewAgentsHost(); return useSettings().settings; }, { wrapper });
	await waitFor(() => expect(view.result.current).toBeDefined());
	return {
		daemonHas,
		changedElsewhere: async (hostId: string) => {
			daemonHas(hostId);
			await act(() => client.invalidateQueries());
			await waitFor(() => expect(view.result.current?.newAgentsHost).toBe(hostId));
		},
	};
}

beforeEach(() => {
	patch.mockReset();
	get.mockReset();
	useUiStore.getState().clearGlobalToast();
	patch.mockResolvedValue({ data: {} });
	useUiStore.setState({ defaultHost: LOCAL_HOST, developerMode: true });
	testSuite = true;
});

describe("useSyncNewAgentsHost", () => {
	it("writes nothing to a daemon that predates the setting", async () => {
		useUiStore.setState({ defaultHost: "host-1" });
		await setup();
		expect(patch).not.toHaveBeenCalled();
	});

	it.each([
		["Test suite is off", false, true],
		["Developer mode is off", true, false],
	])("writes nothing while %s", async (_, suite, developerMode) => {
		testSuite = suite;
		useUiStore.setState({ defaultHost: "host-1", developerMode });
		await setup("");
		expect(patch).not.toHaveBeenCalled();
	});

	it("writes nothing when the daemon already agrees", async () => {
		await setup("");
		expect(patch).not.toHaveBeenCalled();
	});

	it("writes the machine that was chosen before the daemon had the setting", async () => {
		useUiStore.setState({ defaultHost: "host-1" });
		await setup("");
		await waitFor(() => expect(patch).toHaveBeenCalledWith("/api/v1/settings/new-agents-host", { body: { hostId: "host-1" } }));
	});

	it("writes a change back to this computer as an empty id", async () => {
		useUiStore.setState({ defaultHost: "host-1" });
		await setup("host-1");
		act(() => useUiStore.setState({ defaultHost: LOCAL_HOST }));
		await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
		expect(patch).toHaveBeenCalledWith("/api/v1/settings/new-agents-host", { body: { hostId: "" } });
	});

	it("goes back to the saved machine when a choice can't be saved", async () => {
		useUiStore.setState({ defaultHost: "host-1" });
		await setup("host-1");
		patch.mockResolvedValue({ error: { message: "no" } });
		act(() => useUiStore.setState({ defaultHost: LOCAL_HOST }));
		await waitFor(() => expect(useUiStore.getState().globalToast?.tone).toBe("error"));
		expect(useUiStore.getState().defaultHost).toBe("host-1");
		// And writes nothing more until the next choice.
		await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
		expect(patch).toHaveBeenCalledTimes(1);

		patch.mockResolvedValue({ data: {} });
		act(() => useUiStore.setState({ defaultHost: LOCAL_HOST }));
		await waitFor(() => expect(patch).toHaveBeenLastCalledWith("/api/v1/settings/new-agents-host", { body: { hostId: "" } }));
		expect(useUiStore.getState().defaultHost).toBe(LOCAL_HOST);
	});

	it("shows what the daemon has when only its answer was lost", async () => {
		const { daemonHas } = await setup("");
		patch.mockImplementation(async () => {
			daemonHas("host-1");
			throw new Error("connection lost");
		});
		act(() => useUiStore.setState({ defaultHost: "host-1" }));
		await waitFor(() => expect(useUiStore.getState().globalToast?.tone).toBe("error"));
		await waitFor(() => expect(useUiStore.getState().defaultHost).toBe("host-1"));
		expect(patch).toHaveBeenCalledTimes(1);
	});

	it("keeps a newer choice when an older one can't be saved", async () => {
		await setup("");
		let fail = (_: unknown) => {};
		patch.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
		act(() => useUiStore.setState({ defaultHost: "host-1" }));
		await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
		act(() => useUiStore.setState({ defaultHost: "host-2" }));
		act(() => fail(new Error("no")));
		await waitFor(() => expect(patch).toHaveBeenLastCalledWith("/api/v1/settings/new-agents-host", { body: { hostId: "host-2" } }));
		expect(useUiStore.getState().defaultHost).toBe("host-2");
		expect(useUiStore.getState().globalToast).toBeNull();
	});

	it("never undoes a change another window made", async () => {
		const { changedElsewhere } = await setup("");
		await changedElsewhere("host-2");
		expect(patch).not.toHaveBeenCalled();
	});
});
