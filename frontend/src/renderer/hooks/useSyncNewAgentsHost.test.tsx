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

/** The app beside a daemon that answers with this machine, once its settings are read. */
async function setup(saved?: string) {
	const daemonHas = (hostId?: string) => get.mockResolvedValue({ data: { newAgentsHost: hostId } });
	daemonHas(saved);
	const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
	const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
	const view = renderHook(() => { useSyncNewAgentsHost(); return useSettings().settings; }, { wrapper });
	await waitFor(() => expect(view.result.current).toBeDefined());
	return {
		changedElsewhere: async (hostId: string) => {
			daemonHas(hostId);
			await act(() => client.invalidateQueries());
			await waitFor(() => expect(view.result.current?.newAgentsHost).toBe(hostId));
		},
	};
}

beforeEach(() => {
	patch.mockReset();
	patch.mockResolvedValue({ data: {} });
	useUiStore.setState({ defaultHost: LOCAL_HOST });
});

describe("useSyncNewAgentsHost", () => {
	it("writes nothing to a daemon that predates the setting", async () => {
		useUiStore.setState({ defaultHost: "host-1" });
		await setup();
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

	it("never undoes a change another window made", async () => {
		const { changedElsewhere } = await setup("");
		await changedElsewhere("host-2");
		expect(patch).not.toHaveBeenCalled();
	});
});
