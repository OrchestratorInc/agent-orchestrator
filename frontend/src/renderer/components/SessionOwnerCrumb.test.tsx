import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceSession } from "../types/workspace";
import { TooltipProvider } from "./ui/tooltip";

const { navigate, state } = vi.hoisted(() => ({
	navigate: vi.fn(),
	state: { mode: "v2", scope: {} as Record<string, unknown> },
}));

vi.mock("@tanstack/react-router", async (importOriginal) => ({ ...await importOriginal<typeof import("@tanstack/react-router")>(), useNavigate: () => navigate }));
vi.mock("../hooks/useOrchestratorMode", async (importOriginal) => ({
	...await importOriginal<typeof import("../hooks/useOrchestratorMode")>(),
	useOrchestratorMode: () => state.mode,
}));
vi.mock("../hooks/useHostConnection", async (importOriginal) => ({
	...await importOriginal<typeof import("../hooks/useHostConnection")>(),
	useConnectedHosts: () => ["box-a"],
}));
vi.mock("../hooks/useWorkspaceQuery", async (importOriginal) => ({
	...await importOriginal<typeof import("../hooks/useWorkspaceQuery")>(),
	useWorkspaceScope: () => ({ data: { hasWorkerSessions: true, ...state.scope } }),
}));

import { SessionOrchestratorProvider, SessionOwnerCrumb } from "./SessionOwnerCrumb";

const worker = { id: "web-2", workspaceId: "web", hostId: "box-a", kind: "worker" } as WorkspaceSession;
const identity = { name: "Nova", color: "blue", nameSet: true, setUp: true };
const home = { id: "home", hostId: "box-a", kind: "single_repo", name: "home-repo", path: "/home", identity };
const web = { ...home, id: "web", name: "web-repo", path: "/web", identity: { ...identity, name: "Juno" } };
const orchestrator = { id: "web-1", workspaceId: "web", hostId: "box-a", kind: "orchestrator", status: "working" } as WorkspaceSession;
const renderCrumb = (session: WorkspaceSession = worker) => render(
	<QueryClientProvider client={new QueryClient()}>
		<TooltipProvider>
			<SessionOrchestratorProvider route={{ hostId: session.hostId, sessionId: session.id }} session={session}><SessionOwnerCrumb session={session} /></SessionOrchestratorProvider>
		</TooltipProvider>
	</QueryClientProvider>,
);

describe("SessionOwnerCrumb", () => {
	beforeEach(() => {
		navigate.mockReset();
		state.mode = "v2";
		state.scope = { project: web, session: worker, parent: { project: home } };
	});

	it("opens the page of the orchestrator that started the worker, on its host, even while none runs", async () => {
		renderCrumb();
		await userEvent.click(screen.getByRole("button", { name: "Open Nova" }));
		expect(navigate).toHaveBeenCalledWith({ to: "/orchestrators/$orchestratorId", params: { orchestratorId: "home" }, search: { host: "box-a" } });
	});

	it("names the project's own orchestrator for a worker nobody else started", () => {
		state.scope = { project: web, session: worker };
		renderCrumb();
		expect(screen.getByRole("button", { name: "Open Juno" })).toBeInTheDocument();
	});

	it("names the project in V1 and opens its orchestrator's session, and shows nothing without one", async () => {
		state.mode = "v1";
		state.scope = { project: web, session: worker };
		const { container, unmount } = renderCrumb();
		expect(container).toBeEmptyDOMElement();
		unmount();
		state.scope = { project: web, session: worker, orchestrator };
		renderCrumb();
		await userEvent.click(screen.getByRole("button", { name: "Open web-repo orchestrator" }));
		expect(navigate).toHaveBeenCalledWith({ to: "/host/$hostId/project/$projectId/session/$sessionId", params: { hostId: "box-a", projectId: "web", sessionId: "web-1" } });
	});

	it("names a V2 Cloud project's orchestrator in V1 too, for a guest as well", () => {
		state.mode = "v1";
		state.scope = { guestProject: { ...home, hostId: undefined, kind: "cloud", cloudOrchestratorMode: "v2", shared: { wholeProject: true } } };
		renderCrumb();
		expect(screen.getByRole("button", { name: "Open Nova" })).toBeInTheDocument();
	});

	it("keeps the outside bot that owns the session beside the orchestrator", () => {
		renderCrumb({ ...worker, ownerName: "Grok Bot" });
		expect(screen.getByRole("button", { name: "Open Nova" })).toBeInTheDocument();
		expect(screen.getByText("Grok Bot")).toBeInTheDocument();
	});

	it("shows nothing for an orchestrator or a standalone session", () => {
		state.scope = { project: web, session: orchestrator, orchestrator };
		const { container, unmount } = renderCrumb(orchestrator);
		expect(container).toBeEmptyDOMElement();
		unmount();
		state.scope = { project: { ...web, standaloneAgent: true }, session: worker, orchestrator };
		expect(renderCrumb().container).toBeEmptyDOMElement();
	});
});
