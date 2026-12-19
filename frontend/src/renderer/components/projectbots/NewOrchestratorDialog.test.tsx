import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { publishSavedRemoteHosts } from "../../lib/saved-remote-hosts";
import { useUiStore } from "../../stores/ui-store";

const { state, navigate, create, createCloud } = vi.hoisted(() => ({
	state: { cloud: true, features: [] as string[] },
	navigate: vi.fn(),
	create: vi.fn(),
	createCloud: vi.fn(),
}));

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => navigate }));
vi.mock("../../hooks/useCloudGate", () => ({ useCloudGate: () => ({ cloudEnabled: state.cloud, loading: false }) }));
vi.mock("../../hooks/useWorkspaceQuery", () => ({
	useRemoteWorkspaces: () => ({ data: [] }),
	useWorkspaceQuery: () => ({ data: [{ id: "web", name: "web-app", sessions: [], identity: { name: "Orchestrator 2", color: "blue" } }] }),
}));
vi.mock("../../hooks/useProjectBot", () => ({
	useCreateOrchestratorProject: (hostId?: string) => ({ mutateAsync: (input: object) => create(input, hostId), isPending: false, error: null }),
	useCreateCloudOrchestrator: () => ({ mutateAsync: createCloud, isPending: false, error: null }),
}));
vi.mock("../../hooks/useCloudOffering", () => ({
	useCloudOffering: () => ({ ready: true, org: { id: "org-1", displayName: "Acme" }, features: state.features }),
}));
vi.mock("../bots/BotCharacterPicker", () => ({ BotCharacterPicker: () => <span>characters</span> }));
vi.mock("../bots/BotColorPicker", () => ({ BotColorPicker: () => <span>colours</span> }));

import { NewOrchestratorDialog, nextOrchestratorName } from "./NewOrchestratorDialog";

describe("NewOrchestratorDialog", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		state.cloud = true;
		state.features = [];
		publishSavedRemoteHosts([]);
	});

	it("asks where agents work, then makes a local orchestrator in the next free colour and opens it", async () => {
		create.mockResolvedValue("orchestrator-3");
		const onOpenChange = vi.fn();
		render(<NewOrchestratorDialog open onOpenChange={onOpenChange} />);
		expect(screen.getByRole("dialog", { name: "New orchestrator" })).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "On this computer" }));
		const name = screen.getByRole("textbox", { name: "Name" });
		expect(name).toHaveValue("Orchestrator 3");
		await userEvent.click(screen.getByRole("button", { name: "Create orchestrator" }));
		expect(create).toHaveBeenCalledWith({ name: "Orchestrator 3", color: "green" }, undefined);
		expect(onOpenChange).toHaveBeenCalledWith(false);
		expect(navigate).toHaveBeenCalledWith({ to: "/orchestrators/$orchestratorId", params: { orchestratorId: "orchestrator-3" }, search: {} });
	});

	it("makes it on the self-hosted machine picked, and opens it there", async () => {
		publishSavedRemoteHosts([
			{ hostId: "box-b", label: "Box B", status: "connected" },
			{ hostId: "box-c", label: "Box C", status: "offline" },
		]);
		create.mockResolvedValue("orchestrator-3");
		render(<NewOrchestratorDialog open onOpenChange={() => undefined} />);
		await userEvent.click(screen.getByRole("button", { name: "On your machines" }));
		await userEvent.click(screen.getByRole("combobox", { name: "Machine" }));
		expect(screen.getByRole("option", { name: "Box C" })).toHaveAttribute("aria-disabled", "true");
		await userEvent.click(screen.getByRole("option", { name: "Box B" }));
		await userEvent.click(screen.getByRole("button", { name: "Create orchestrator" }));
		expect(create).toHaveBeenCalledWith({ name: "Orchestrator 3", color: "green" }, "box-b");
		expect(navigate).toHaveBeenCalledWith({ to: "/orchestrators/$orchestratorId", params: { orchestratorId: "orchestrator-3" }, search: { host: "box-b" } });
	});

	it("makes a cloud orchestrator in the same look-and-name step where the control plane offers orchestrators", async () => {
		state.features = ["orchestrators"];
		createCloud.mockResolvedValue("cloud-orchestrator");
		const requestCloud = vi.spyOn(useUiStore.getState(), "requestCreateCloudProject");
		const before = useUiStore.getState().createCloudProjectNonce;
		const onOpenChange = vi.fn();
		render(<NewOrchestratorDialog open onOpenChange={onOpenChange} />);
		await userEvent.click(screen.getByRole("button", { name: "Cloud" }));
		expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("Orchestrator 3");
		expect(screen.getByText(/Runs in Orchestrator Cloud \(Acme\)/)).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Create orchestrator" }));
		expect(createCloud).toHaveBeenCalledWith({ name: "Orchestrator 3", color: "green" });
		expect(create).not.toHaveBeenCalled();
		expect(useUiStore.getState().createCloudProjectNonce).toBe(before);
		expect(navigate).toHaveBeenCalledWith({ to: "/orchestrators/$orchestratorId", params: { orchestratorId: "cloud-orchestrator" }, search: {} });
		requestCloud.mockRestore();
	});

	it("hands Cloud to Add Project's cloud step, as in V1, where the control plane has no orchestrators", async () => {
		const requestCloud = vi.spyOn(useUiStore.getState(), "requestCreateCloudProject");
		const before = useUiStore.getState().createCloudProjectNonce;
		const onOpenChange = vi.fn();
		render(<NewOrchestratorDialog open onOpenChange={onOpenChange} />);
		await userEvent.click(screen.getByRole("button", { name: "Cloud" }));
		expect(onOpenChange).toHaveBeenCalledWith(false);
		expect(useUiStore.getState().createCloudProjectNonce).toBe(before + 1);
		requestCloud.mockRestore();
	});

	it("opens on the look and name when Cloud is off", () => {
		state.cloud = false;
		render(<NewOrchestratorDialog open onOpenChange={() => undefined} />);
		expect(screen.getByRole("textbox", { name: "Name" })).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Cloud" })).toBeNull();
	});

	it("names it after the first free number", () => {
		expect(nextOrchestratorName(["web-app", "Orchestrator 2"], (n) => `Orchestrator ${n}`)).toBe("Orchestrator 3");
		expect(nextOrchestratorName(["Orchestrator 3", "a"], (n) => `Orchestrator ${n}`)).toBe("Orchestrator 4");
	});
});
