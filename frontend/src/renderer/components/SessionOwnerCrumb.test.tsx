import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceSession } from "../types/workspace";
import { TooltipProvider } from "./ui/tooltip";

const { navigate, state } = vi.hoisted(() => ({
	navigate: vi.fn(),
	state: { mode: "v2", parent: undefined as unknown },
}));

vi.mock("@tanstack/react-router", async (importOriginal) => ({ ...await importOriginal<typeof import("@tanstack/react-router")>(), useNavigate: () => navigate }));
vi.mock("../hooks/useOrchestratorMode", async (importOriginal) => ({
	...await importOriginal<typeof import("../hooks/useOrchestratorMode")>(),
	useOrchestratorMode: () => state.mode,
}));
vi.mock("../hooks/useWorkspaceQuery", async (importOriginal) => ({
	...await importOriginal<typeof import("../hooks/useWorkspaceQuery")>(),
	useWorkspaceScope: () => ({ data: { hasWorkerSessions: true, parent: state.parent } }),
}));

import { SessionOwnerCrumb } from "./SessionOwnerCrumb";

const worker = { id: "web-2", workspaceId: "web", hostId: "box-a", parentSessionId: "home-1" } as WorkspaceSession;
const project = { id: "home", hostId: "box-a", identity: { name: "Nova", color: "blue", nameSet: true, setUp: true } };
const renderCrumb = (props: { ownerName?: string; session?: WorkspaceSession }) =>
	render(<SessionOwnerCrumb {...props} />, { wrapper: TooltipProvider });

describe("SessionOwnerCrumb", () => {
	beforeEach(() => {
		navigate.mockReset();
		state.mode = "v2";
		state.parent = { project };
	});

	it("opens the page of the orchestrator that started the worker, on its host, even while none runs", async () => {
		renderCrumb({ session: worker });
		await userEvent.click(screen.getByRole("button", { name: "Open Nova" }));
		expect(navigate).toHaveBeenCalledWith({ to: "/orchestrators/$orchestratorId", params: { orchestratorId: "home" }, search: { host: "box-a" } });
	});

	it("shows no orchestrator in V1, except for a Cloud project that is V2 for everyone", () => {
		state.mode = "v1";
		const { container, unmount } = renderCrumb({ session: worker });
		expect(container).toBeEmptyDOMElement();
		unmount();
		state.parent = { project: { ...project, cloudOrchestratorMode: "v2" } };
		renderCrumb({ session: worker });
		expect(screen.getByRole("button", { name: "Open Nova" })).toBeInTheDocument();
	});

	it("keeps the outside bot that owns the session beside the orchestrator", () => {
		renderCrumb({ ownerName: "Grok Bot", session: worker });
		expect(screen.getByRole("button", { name: "Open Nova" })).toBeInTheDocument();
		expect(screen.getByText("Grok Bot")).toBeInTheDocument();
	});

	it("shows nothing for a session nobody else started", () => {
		const { container } = renderCrumb({ session: { ...worker, parentSessionId: undefined } });
		expect(container).toBeEmptyDOMElement();
	});
});
