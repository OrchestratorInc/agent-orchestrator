import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { router, navigate } = vi.hoisted(() => ({
	router: { state: { location: { pathname: "/" } } },
	navigate: vi.fn(),
}));

vi.mock("@tanstack/react-router", () => ({
	useNavigate: () => navigate,
	useRouter: () => router,
	useRouterState: () => false,
}));
vi.mock("../../hooks/useOrchestratorMode", () => ({ useOrchestratorMode: () => "v2" }));

import { workspaceQueryKey, remoteWorkspaceQueryKey } from "../../hooks/useWorkspaceQuery";
import { useUiStore } from "../../stores/ui-store";
import { projectOfPath, useLeaveSettingsForOrchestrator } from "./ProjectBotsSidebar";

const bot = { name: "Ops", color: "blue", objective: "", setUp: false, nameSet: false };

function leave(queryClient: QueryClient) {
	const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
	return renderHook(() => useLeaveSettingsForOrchestrator(), { wrapper }).result.current;
}

describe("projectOfPath", () => {
	it("finds the project of its page, its sessions, and a hosted one's", () => {
		expect(projectOfPath("/projects/ao")).toEqual({ projectId: "ao" });
		expect(projectOfPath("/projects/ao/sessions/ao-1")).toEqual({ projectId: "ao" });
		expect(projectOfPath("/host/h1/project/web/session/web-2")).toEqual({ hostId: "h1", projectId: "web" });
		expect(projectOfPath("/")).toBeUndefined();
		expect(projectOfPath("/bots/ao")).toBeUndefined();
	});
});

describe("useLeaveSettingsForOrchestrator", () => {
	let queryClient: QueryClient;
	beforeEach(() => {
		vi.clearAllMocks();
		queryClient = new QueryClient();
		queryClient.setQueryData(workspaceQueryKey, [
			{ id: "ao", name: "ao", path: "/code/ao", sessions: [], identity: bot },
			// A cloud project from a control plane without orchestrators: no identity, so V2 leaves it as it is.
			{ id: "cloudy", name: "cloudy", path: "", sessions: [], kind: "cloud" },
		]);
		queryClient.setQueryData(remoteWorkspaceQueryKey("h1"), [{ id: "web", name: "web", path: "/code/web", hostId: "h1", sessions: [], identity: bot }]);
		router.state.location.pathname = "/";
	});

	it("closes Settings and opens the orchestrator of the project it was over", () => {
		router.state.location.pathname = "/projects/ao/sessions/ao-1";
		useUiStore.getState().openGlobalSettings("general");
		leave(queryClient)();
		expect(useUiStore.getState().settingsModal).toBeNull();
		expect(navigate).toHaveBeenCalledWith({ to: "/orchestrators/$orchestratorId", params: { orchestratorId: "ao" }, search: {} });
	});

	it("takes the project from project settings under it, on its host", () => {
		useUiStore.getState().openProjectSettings("web", "h1");
		useUiStore.getState().openGlobalSettings("general", { preserveProject: true });
		leave(queryClient)();
		expect(useUiStore.getState().settingsModal).toBeNull();
		expect(navigate).toHaveBeenCalledWith({ to: "/orchestrators/$orchestratorId", params: { orchestratorId: "web" }, search: { host: "h1" } });
	});

	it("only closes Settings away from a project, or on a project V2 leaves as it is", () => {
		useUiStore.getState().openGlobalSettings("general");
		leave(queryClient)();
		router.state.location.pathname = "/projects/cloudy";
		useUiStore.getState().openGlobalSettings("general");
		leave(queryClient)();
		expect(useUiStore.getState().settingsModal).toBeNull();
		expect(navigate).not.toHaveBeenCalled();
	});
});
