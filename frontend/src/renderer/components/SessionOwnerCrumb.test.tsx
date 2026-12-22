import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceSession } from "../types/workspace";

const { navigate, state } = vi.hoisted(() => ({
	navigate: vi.fn(),
	state: { mode: "v2", workspaces: [] as unknown[] },
}));

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => navigate }));
vi.mock("../hooks/useSettings", () => ({ useSettings: () => ({ settings: { orchestratorMode: state.mode } }) }));
vi.mock("../hooks/useWorkspaceQuery", () => ({
	useWorkspaceQuery: () => ({ data: state.workspaces }),
	useRemoteHostWorkspacesQuery: () => ({ data: undefined }),
}));

import { SessionOwnerCrumb } from "./SessionOwnerCrumb";

const worker = { id: "web-2", workspaceId: "web", parentSessionId: "web-1" } as WorkspaceSession;

describe("SessionOwnerCrumb", () => {
	beforeEach(() => {
		navigate.mockReset();
		state.mode = "v2";
		state.workspaces = [{ id: "web", identity: { name: "Shipper", color: "teal" }, sessions: [{ id: "web-1", kind: "orchestrator" }, worker] }];
	});

	it("shows the orchestrator that started the worker and goes back to it", async () => {
		render(<SessionOwnerCrumb session={worker} />);
		expect(screen.getByRole("navigation", { name: "Breadcrumb" })).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Open Shipper" }));
		expect(navigate).toHaveBeenCalledWith({ to: "/orchestrators/$orchestratorId", params: { orchestratorId: "web" }, search: {} });
	});

	it("shows nothing in V1, or for a session no orchestrator started", () => {
		const { container, rerender } = render(<SessionOwnerCrumb session={{ ...worker, parentSessionId: undefined }} />);
		expect(container).toBeEmptyDOMElement();
		state.mode = "v1";
		rerender(<SessionOwnerCrumb session={{ ...worker }} />);
		expect(container).toBeEmptyDOMElement();
	});

	it("shows the outside bot that owns the session beside the orchestrator", () => {
		render(<SessionOwnerCrumb ownerName="Grok Bot" session={worker} />);
		expect(screen.getByRole("button", { name: "Open Shipper" })).toBeInTheDocument();
		expect(screen.getByText("Grok Bot")).toBeInTheDocument();
	});
});
