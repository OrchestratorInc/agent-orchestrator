import { renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ReactNode } from "react";

const { localGet, remoteConnect, remotePreviewUrls } = vi.hoisted(() => ({ localGet: vi.fn(), remoteConnect: vi.fn(), remotePreviewUrls: vi.fn() }));
vi.mock("../lib/api-client", () => ({ apiClient: { GET: localGet }, hasTrustedApiBaseUrl: () => true, reportingFetch: (input: Request) => fetch(input) }));
vi.mock("../lib/bridge", () => ({ aoBridge: { remotes: { connect: remoteConnect, previewUrls: remotePreviewUrls, disconnect: vi.fn() } } }));
vi.mock("./useCloudCp", () => ({ useCloudCp: () => ({ ready: false, baseUrl: "", client: {} }) }));
vi.mock("./useCloudOrg", () => ({ useCloudOrg: () => ({ org: undefined, ready: false }) }));

import { connectHost, connectedHosts, disconnectHost } from "../lib/host-clients";
import { useUiStore } from "../stores/ui-store";
import { clearOptimisticProjectRemoval, trackOptimisticProjectRemoval } from "./optimistic-project-removals";
import { useRemoteWorkspaces, useWorkspaceQuery } from "./useWorkspaceQuery";

function wrapper({ children }: { children: ReactNode }) {
	return <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{children}</QueryClientProvider>;
}

beforeEach(() => useUiStore.setState({ developerMode: true, remoteHosts: true }));

afterEach(async () => {
	useUiStore.setState({ developerMode: false, remoteHosts: false });
	for (const hostId of connectedHosts()) await disconnectHost(hostId);
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

it("keeps local projects accessible while refusing a saved remote, including in developer mode", async () => {
	localGet.mockImplementation(async (path: string) => path === "/api/v1/projects"
		? { data: { projects: [{ id: "project-1", name: "Local", path: "/local" }] } }
		: { data: { sessions: [{ id: "session-1", projectId: "project-1", harness: "codex", status: "working", prs: [] }] } });
	const transport = vi.fn();
	vi.stubGlobal("fetch", transport);
	await expect(connectHost("http://127.0.0.1:4921", "legacy")).rejects.toThrow(/unavailable/);
	const { result } = renderHook(() => ({ local: useWorkspaceQuery(), remote: useRemoteWorkspaces() }), { wrapper });
	await waitFor(() => expect(result.current.local.data?.map((project) => project.name)).toEqual(["Local"]));
	expect(result.current.remote.data).toEqual([]);
	expect(connectedHosts()).toEqual([]);
	expect(remoteConnect).not.toHaveBeenCalled();
	expect(remotePreviewUrls).not.toHaveBeenCalled();
	expect(transport).not.toHaveBeenCalled();
});

it("keeps a removed local project out of a list fetched while its removal is in flight", async () => {
	localGet.mockImplementation(async (path: string) => path === "/api/v1/projects"
		? { data: { projects: [{ id: "project-1", name: "Gone", path: "/gone" }, { id: "project-2", name: "Kept", path: "/kept" }] } }
		: { data: { sessions: [{ id: "session-1", projectId: "project-1", harness: "codex", status: "working", prs: [] }] } });
	trackOptimisticProjectRemoval("project-1");
	try {
		const { result } = renderHook(() => useWorkspaceQuery(), { wrapper });
		await waitFor(() => expect(result.current.data).toBeDefined());
		expect(result.current.data?.map((project) => project.id)).toEqual(["project-2"]);
	} finally {
		clearOptimisticProjectRemoval("project-1");
	}
});
