import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readBotSetup, resetBotSetupCache } from "../../lib/bot-setup";
import { useUiStore } from "../../stores/ui-store";

const { state, navigate, create, createCloud } = vi.hoisted(() => ({
	state: { cloud: true, features: [] as string[], session: "authenticated" as string, signIn: vi.fn() },
	navigate: vi.fn(),
	create: vi.fn(),
	createCloud: vi.fn(),
}));

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => navigate }));
vi.mock("../../hooks/useCloudGate", () => ({ useCloudGate: () => ({ cloudEnabled: state.cloud, loading: false }) }));
vi.mock("../../hooks/useWorkspaceQuery", () => ({
	useWorkspaceQuery: () => ({ data: [{ id: "web", name: "web-app", sessions: [], identity: { name: "Orchestrator 2", color: "blue" } }] }),
}));
vi.mock("../../hooks/useProjectBot", () => ({
	useCreateOrchestratorProject: () => ({ mutateAsync: create, isPending: false, error: null, reset: () => undefined }),
	useCreateCloudOrchestrator: () => ({ mutateAsync: createCloud, isPending: false, error: null, reset: () => undefined }),
}));
vi.mock("../../hooks/useCloudOffering", () => ({
	useCloudOffering: () => ({ ready: true, org: { id: "org-1", displayName: "Acme" }, features: state.features }),
}));
vi.mock("../../lib/cloud-session", () => ({ useCloudSession: () => ({ status: state.session, signIn: state.signIn }) }));
vi.mock("../PageTopbar", () => ({ PageTopbar: ({ lead }: { lead: ReactNode }) => <header>{lead}</header> }));
vi.mock("../bots/BotCharacterPicker", () => ({ BotCharacterPicker: () => <span>characters</span> }));
vi.mock("../bots/BotColorPicker", () => ({ BotColorPicker: () => <span>colours</span> }));

import { NewOrchestratorDialog, NewOrchestratorOnboarding, nextOrchestratorName } from "./NewOrchestratorOnboarding";

describe("NewOrchestratorOnboarding", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		window.localStorage.clear();
		resetBotSetupCache();
		state.cloud = true;
		state.features = [];
		state.session = "authenticated";
	});

	it("meets the orchestrator, asks where its agents work, then makes it and opens it on its repos page", async () => {
		create.mockResolvedValue("orchestrator-3");
		render(<NewOrchestratorOnboarding back={{}} />);
		expect(screen.getByRole("heading", { name: "Meet your orchestrator" })).toBeInTheDocument();
		expect(screen.getByText("Hi, I'm Orchestrator 3.")).toBeInTheDocument();
		const name = screen.getByRole("textbox", { name: "Name" });
		await userEvent.clear(name);
		await userEvent.type(name, "Kiki");
		expect(screen.getByText("Hi, I'm Kiki.")).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Continue" }));

		expect(screen.getByRole("heading", { name: "Where should its agents work?" })).toBeInTheDocument();
		// Nothing is picked, and there is no separate Create: picking a place makes it.
		expect(screen.getByRole("radio", { name: "On this computer" })).toHaveAttribute("aria-checked", "false");
		expect(screen.getByRole("radio", { name: "Cloud" })).toHaveAttribute("aria-checked", "false");
		expect(screen.queryByRole("button", { name: "Create orchestrator" })).toBeNull();
		await userEvent.click(screen.getByRole("radio", { name: "On this computer" }));
		expect(create).toHaveBeenCalledWith({ name: "Kiki", color: "green" });
		// Its repos are asked on the onboarding's own page, not in the chat.
		expect(readBotSetup("orchestrator-3")).toEqual({ page: true });
		expect(navigate).toHaveBeenCalledWith({ to: "/orchestrators/$orchestratorId", params: { orchestratorId: "orchestrator-3" } });
	});

	it("opens over the page from the store, and ✕ closes it without making one", async () => {
		useUiStore.getState().openNewOrchestrator();
		render(<NewOrchestratorDialog />);
		expect(screen.getByRole("dialog", { name: "New orchestrator" })).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Close" }));
		expect(useUiStore.getState().newOrchestratorStart).toBeNull();
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(create).not.toHaveBeenCalled();
	});

	it("comes back from a repos page's Back on the placement step, with that orchestrator's name and look", () => {
		render(<NewOrchestratorOnboarding back={{ step: "where", name: "Kiki", look: "violet.drummer" }} />);
		expect(screen.getByRole("heading", { name: "Where should its agents work?" })).toBeInTheDocument();
		expect(screen.getByRole("radio", { name: "On this computer" })).toHaveAttribute("aria-checked", "false");
	});

	it("goes back from where its agents work to the look and name, as they were", async () => {
		render(<NewOrchestratorOnboarding back={{}} />);
		expect(screen.queryByRole("button", { name: "Back" })).toBeNull();
		await userEvent.clear(screen.getByRole("textbox", { name: "Name" }));
		await userEvent.type(screen.getByRole("textbox", { name: "Name" }), "Atlas");
		await userEvent.click(screen.getByRole("button", { name: "Continue" }));
		expect(screen.getByRole("heading", { name: "Where should its agents work?" })).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Back" }));
		expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("Atlas");
	});

	it("makes a cloud orchestrator where the control plane offers orchestrators", async () => {
		state.features = ["orchestrators"];
		createCloud.mockResolvedValue("cloud-orchestrator");
		render(<NewOrchestratorOnboarding back={{}} />);
		await userEvent.click(screen.getByRole("button", { name: "Continue" }));
		await userEvent.click(screen.getByRole("radio", { name: "Cloud" }));
		expect(createCloud).toHaveBeenCalledWith({ name: "Orchestrator 3", color: "green" });
		expect(create).not.toHaveBeenCalled();
		expect(readBotSetup("cloud-orchestrator")).toEqual({ page: true });
	});

	it("hands Cloud to Add Project's cloud step where the control plane has no orchestrators", async () => {
		const before = useUiStore.getState().createCloudProjectNonce;
		render(<NewOrchestratorOnboarding back={{}} />);
		await userEvent.click(screen.getByRole("button", { name: "Continue" }));
		await userEvent.click(screen.getByRole("radio", { name: "Cloud" }));
		expect(useUiStore.getState().createCloudProjectNonce).toBe(before + 1);
		expect(create).not.toHaveBeenCalled();
	});

	it("asks a signed-out user to sign in on the page, not in a pop-up, and makes it in Cloud once signed in", async () => {
		state.session = "unauthenticated";
		const before = useUiStore.getState().createCloudProjectNonce;
		createCloud.mockResolvedValue("cloud-orchestrator");
		const { rerender } = render(<NewOrchestratorOnboarding back={{}} />);
		await userEvent.click(screen.getByRole("button", { name: "Continue" }));
		await userEvent.click(screen.getByRole("radio", { name: "Cloud" }));
		expect(useUiStore.getState().createCloudProjectNonce).toBe(before);
		await userEvent.click(screen.getByRole("button", { name: "Sign in to Orchestrator Cloud" }));
		expect(state.signIn).toHaveBeenCalled();

		state.session = "authenticated";
		state.features = ["orchestrators"];
		rerender(<NewOrchestratorOnboarding back={{}} />);
		await vi.waitFor(() => expect(createCloud).toHaveBeenCalledWith(expect.objectContaining({ name: "Orchestrator 3" })));
	});

	it("goes back from the sign-in step to where its agents work", async () => {
		state.session = "unauthenticated";
		render(<NewOrchestratorOnboarding back={{}} />);
		await userEvent.click(screen.getByRole("button", { name: "Continue" }));
		await userEvent.click(screen.getByRole("radio", { name: "Cloud" }));
		await userEvent.click(screen.getByRole("button", { name: "Back" }));
		expect(screen.getByRole("heading", { name: "Where should its agents work?" })).toBeInTheDocument();
	});

	it("creates from the first step when Cloud is off: there is nowhere else to choose", async () => {
		state.cloud = false;
		create.mockResolvedValue("orchestrator-3");
		render(<NewOrchestratorOnboarding back={{}} />);
		await userEvent.click(screen.getByRole("button", { name: "Create orchestrator" }));
		expect(create).toHaveBeenCalledWith({ name: "Orchestrator 3", color: "green" });
		expect(screen.queryByRole("heading", { name: "Where should its agents work?" })).toBeNull();
	});

	it("names it after the first free number", () => {
		expect(nextOrchestratorName(["web-app", "Orchestrator 2"], (n) => `Orchestrator ${n}`)).toBe("Orchestrator 3");
		expect(nextOrchestratorName(["Orchestrator 3", "a"], (n) => `Orchestrator ${n}`)).toBe("Orchestrator 4");
	});
});
