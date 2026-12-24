import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceSummary } from "../types/workspace";

const GET = vi.hoisted(() => vi.fn());
const hostGET = vi.hoisted(() => vi.fn());
vi.mock("../lib/api-client", () => ({ apiClient: { GET } }));
vi.mock("../lib/host-clients", () => ({ clientForHost: () => ({ GET: hostGET }) }));

import { projectAvatarKey, useProjectAvatars } from "./useProjectAvatars";

const idAvatar = "https://avatars.githubusercontent.com/u/310302959?v=4";

function cloudProject(id: string, repo?: string): WorkspaceSummary {
	return { id, name: id, kind: "cloud", cloudOrgId: "org-1", path: "", sessions: [], ...(repo ? { repo } : {}) };
}

function renderAvatars(workspaces: WorkspaceSummary[]) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
	return { client, ...renderHook(() => useProjectAvatars(workspaces), { wrapper }) };
}

describe("useProjectAvatars for Cloud projects", () => {
	beforeEach(() => {
		GET.mockReset();
		hostGET.mockReset();
		window.localStorage.clear();
	});

	it("draws a github.com owner with the id-based avatar the daemon resolves, as for a local project", async () => {
		GET.mockResolvedValue({ data: { repo: "OrchestratorInc/agent-orchestrator", ownerAvatarUrl: idAvatar } });
		const { result } = renderAvatars([cloudProject("p-1", "https://github.com/Untrivial-ai/agent-orchestrator")]);
		await waitFor(() => expect(result.current.get("p-1")).toBe("https://avatars.githubusercontent.com/u/310302959?v=4&s=64"));
		expect(GET).toHaveBeenCalledWith("/api/v1/github/repository", { params: { query: { url: "https://github.com/Untrivial-ai/agent-orchestrator" } } });
	});

	it("uses a workspace's first repository and needs no lookup off GitHub", () => {
		const workspace = { ...cloudProject("p-2"), workspaceRepos: [{ name: "app", relativePath: "app", repo: "https://gitlab.com/acme/app" }] };
		const { result } = renderAvatars([workspace]);
		expect(result.current.get("p-2")).toBe("https://gitlab.com/-/avatar?username=acme");
		expect(GET).not.toHaveBeenCalled();
	});

	it("keeps the last avatar while GitHub cannot be reached", async () => {
		window.localStorage.setItem("ao.projectAvatarUrls", JSON.stringify({ "p-3": "https://avatars.githubusercontent.com/u/1?s=64" }));
		GET.mockResolvedValue({ error: { code: "GITHUB_REPOSITORY_UNAVAILABLE", message: "offline" } });
		const { result } = renderAvatars([cloudProject("p-3", "https://github.com/acme/widgets")]);
		await waitFor(() => expect(GET).toHaveBeenCalled());
		expect(result.current.get("p-3")).toBe("https://avatars.githubusercontent.com/u/1?s=64");
	});

	it("keeps an avatar it resolved this launch when a later refetch fails", async () => {
		GET.mockResolvedValue({ data: { repo: "acme/widgets", ownerAvatarUrl: "https://avatars.githubusercontent.com/u/7?v=4" } });
		const { client, result } = renderAvatars([cloudProject("p-5", "https://github.com/acme/widgets")]);
		await waitFor(() => expect(result.current.get("p-5")).toBe("https://avatars.githubusercontent.com/u/7?v=4&s=64"));
		GET.mockResolvedValue({ error: { code: "GITHUB_REPOSITORY_UNAVAILABLE", message: "offline" } });
		await client.refetchQueries({ queryKey: ["github-repository"] });
		await waitFor(() => expect(GET).toHaveBeenCalledTimes(2));
		expect(result.current.get("p-5")).toBe("https://avatars.githubusercontent.com/u/7?v=4&s=64");
	});

	it("leaves a project without a repository to the letter tile or folder", () => {
		const { result } = renderAvatars([cloudProject("p-4")]);
		expect(result.current.has("p-4")).toBe(false);
		expect(GET).not.toHaveBeenCalled();
	});

	it("keeps a remote host's project apart from a local project with the same id", async () => {
		GET.mockResolvedValue({ data: { status: "ok", project: { id: "app", repo: "https://gitlab.com/local-team/app" } } });
		hostGET.mockResolvedValue({ data: { status: "ok", project: { id: "app", repo: "https://gitlab.com/remote-team/app" } } });
		const local: WorkspaceSummary = { id: "app", name: "app", path: "/src/app", sessions: [] };
		const remote: WorkspaceSummary = { ...local, hostId: "host-2" };
		const { result } = renderAvatars([local, remote]);
		await waitFor(() => expect(result.current.get(projectAvatarKey(remote))).toBe("https://gitlab.com/-/avatar?username=remote-team"));
		expect(result.current.get(projectAvatarKey(local))).toBe("https://gitlab.com/-/avatar?username=local-team");
	});
});
