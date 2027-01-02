import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";

const world = vi.hoisted(() => ({ status: {} as Record<string, unknown> }));
vi.mock("../lib/api-client", async (original) => ({ ...(await original<object>()), apiClient: { GET: async () => ({ data: world.status }) } }));
vi.mock("../lib/account-hosts-query", () => ({ accountHostsQuery: () => ({ queryKey: ["hosts"], queryFn: async () => [{ hostId: "h1", label: "Mac" }] }) }));
vi.mock("../lib/cloud-session", () => ({ useCloudSession: () => ({ session: { user: { id: "user-1" } } }) }));
vi.mock("./useSettings", () => ({ useSettings: () => ({ settings: { cloudControlPlaneUrl: "https://cp.test" } }) }));
vi.mock("./useCloudMeUserId", () => ({ useCloudMeUserId: () => "user-1" }));
vi.mock("./useOrchestratorMode", () => ({ useOrchestratorMode: () => "v2" }));
vi.mock("./useWorkspaceQuery", () => ({ useWorkspaceQuery: () => ({ data: [], isLoading: false }), useRemoteWorkspaces: () => ({ data: [], pendingHostIds: [] }) }));

import { useSlackOrchestrators } from "./useSlackOrchestrators";

afterEach(() => vi.useRealTimers());

const render = () => {
	const client = new QueryClient();
	const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
	return renderHook(() => useSlackOrchestrators("org-1"), { wrapper }).result;
};

it.each([
	["linked", { accountLinked: true, accountLinkRefused: false, accountOwner: "user-1" }, true],
	["from an older daemon", {}, true],
	["unlinked at sign-out", { accountLinked: false, accountLinkRefused: false }, false],
	["refused by AO Cloud", { accountLinked: true, accountLinkRefused: true, accountOwner: "user-1" }, false],
	["held by another account", { accountLinked: true, accountLinkRefused: false, accountOwner: "user-2" }, false],
])("a listed computer that is %s", async (_state, status, linked) => {
	world.status = { hostId: "h1", ...status };
	const result = render();
	await waitFor(() => expect(result.current.loading).toBe(false));
	expect(result.current.computer("h1")).toMatchObject({ here: true, linked });
});

it("sees a refused computer work again once it is linked again", async () => {
	vi.useFakeTimers({ shouldAdvanceTime: true });
	world.status = { hostId: "h1", accountLinked: true, accountLinkRefused: true, accountOwner: "user-1" };
	const result = render();
	await waitFor(() => expect(result.current.loading).toBe(false));
	expect(result.current.computer("h1").linked).toBe(false);
	world.status = { ...world.status, accountLinkRefused: false };
	await vi.advanceTimersByTimeAsync(3_000);
	await waitFor(() => expect(result.current.computer("h1").linked).toBe(true));
});
