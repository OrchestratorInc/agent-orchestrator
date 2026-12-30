import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { patch, state } = vi.hoisted(() => ({ patch: vi.fn(), state: { saved: undefined as string | undefined } }));
vi.mock("../lib/api-client", () => ({ apiClient: { PATCH: patch } }));
vi.mock("./useSettings", () => ({
	settingsQueryKey: ["settings"],
	useSettings: () => ({ settings: { newAgentsHost: state.saved } }),
}));
import { LOCAL_HOST } from "../lib/hosts";
import { useUiStore } from "../stores/ui-store";
import { useSyncNewAgentsHost } from "./useSyncNewAgentsHost";

function setup() {
	const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
	const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
	return renderHook(() => useSyncNewAgentsHost(), { wrapper });
}

beforeEach(() => {
	patch.mockReset();
	patch.mockResolvedValue({ data: {} });
	state.saved = undefined;
	useUiStore.setState({ defaultHost: LOCAL_HOST });
});

describe("useSyncNewAgentsHost", () => {
	it("writes nothing to a daemon that predates the setting", () => {
		useUiStore.setState({ defaultHost: "host-1" });
		setup();
		expect(patch).not.toHaveBeenCalled();
	});

	it("writes nothing when the daemon already agrees", () => {
		state.saved = "";
		setup();
		expect(patch).not.toHaveBeenCalled();
	});

	it("writes the machine that was chosen before the daemon had the setting", async () => {
		state.saved = "";
		useUiStore.setState({ defaultHost: "host-1" });
		setup();
		await waitFor(() => expect(patch).toHaveBeenCalledWith("/api/v1/settings/new-agents-host", { body: { hostId: "host-1" } }));
	});

	it("writes a change back to this computer as an empty id", async () => {
		state.saved = "host-1";
		useUiStore.setState({ defaultHost: "host-1" });
		setup();
		act(() => useUiStore.setState({ defaultHost: LOCAL_HOST }));
		await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
		expect(patch).toHaveBeenCalledWith("/api/v1/settings/new-agents-host", { body: { hostId: "" } });
	});

	it("never undoes a change another window made", () => {
		state.saved = "";
		const { rerender } = setup();
		state.saved = "host-2";
		rerender();
		expect(patch).not.toHaveBeenCalled();
	});
});
