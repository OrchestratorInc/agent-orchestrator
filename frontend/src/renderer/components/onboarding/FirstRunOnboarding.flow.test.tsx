import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { aoBridge } from "../../lib/bridge";
import { useUiStore } from "../../stores/ui-store";
import { FirstRunOnboarding } from "./FirstRunOnboarding";

// The flow's branching: which page it opens on, Back, and closing when a
// project appears from elsewhere.

const mocks = vi.hoisted(() => ({
	workspaces: [] as Array<{ id: string; kind: string }>,
	cloudStatus: "unauthenticated" as string,
	ghReady: false,
	agentReady: false,
	agentChecking: false,
}));

vi.mock("@tanstack/react-router", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tanstack/react-router")>()),
	useNavigate: () => vi.fn(async () => undefined),
}));

vi.mock("../../lib/shell-context", () => ({
	useShell: () => ({ daemonStatus: { state: "ready" } }),
}));

vi.mock("../../hooks/useWorkspaceQuery", () => ({
	useWorkspaceQuery: () => ({ data: mocks.workspaces, isSuccess: true }),
	useCloudProjectsQuery: () => ({ isLoading: false }),
	useSharedCloudWorkspacesQuery: () => ({ isLoading: false }),
}));

vi.mock("../../hooks/useCloudOrg", () => ({
	useCloudOrg: () => ({ isLoading: false }),
}));

vi.mock("../../lib/cloud-session", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../lib/cloud-session")>()),
	useCloudSession: () => ({ configured: true, session: null, status: mocks.cloudStatus, signIn: vi.fn(), signOut: vi.fn() }),
}));

vi.mock("../../hooks/useSystemRequirementsGate", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../hooks/useSystemRequirementsGate")>()),
	useSystemRequirementsGate: () => ({ checking: false, requirements: [{ id: "gh", satisfied: mocks.ghReady }] }),
	useGitHubAuthRequirement: () => ({ isPending: false, data: { satisfied: mocks.ghReady } }),
}));

vi.mock("../../hooks/useAgentReadinessQuery", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../hooks/useAgentReadinessQuery")>()),
	useAgentReadinessQuery: () => {
		const freshness = mocks.agentChecking ? "checking" : "fresh";
		return {
			data: {
				agents: [{
					id: "claude-code",
					label: "Claude Code",
					effectiveReadiness: mocks.agentReady ? "ready" : "not_ready",
					installation: { state: mocks.agentReady ? "installed" : "not_installed", freshness },
					authentication: { state: mocks.agentReady ? "authorized" : "unknown", freshness },
				}],
			},
		};
	},
}));

const queryClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });

function renderOnboarding() {
	const client = queryClient();
	const view = render(
		<QueryClientProvider client={client}>
			<FirstRunOnboarding />
		</QueryClientProvider>,
	);
	return {
		...view,
		rerenderOnboarding: () => view.rerender(
			<QueryClientProvider client={client}>
				<FirstRunOnboarding />
			</QueryClientProvider>,
		),
	};
}

const pageTitle = () => screen.findByRole("heading", { level: 1 });

describe("FirstRunOnboarding flow", () => {
	let markSeen: ReturnType<typeof vi.spyOn>;

	beforeEach(() => {
		window.localStorage.clear();
		mocks.workspaces = [];
		mocks.cloudStatus = "unauthenticated";
		mocks.ghReady = false;
		mocks.agentReady = false;
		mocks.agentChecking = false;
		useUiStore.setState({ firstRunOnboardingOpen: false });
		vi.spyOn(aoBridge.appState, "getFirstRunProjectPrompt").mockResolvedValue("pending");
		markSeen = vi.spyOn(aoBridge.appState, "markFirstRunProjectPromptSeen").mockResolvedValue(undefined);
	});

	it("opens on Tools when something is missing, without Back", async () => {
		renderOnboarding();
		expect(await pageTitle()).toHaveTextContent("Your tools");
		expect(screen.queryByRole("button", { name: "Back" })).toBeNull();
	});

	it("shows Tools with the default agent even when everything is ready", async () => {
		mocks.ghReady = true;
		mocks.agentReady = true;
		renderOnboarding();
		expect(await pageTitle()).toHaveTextContent("Your tools");
		expect(screen.getByRole("combobox", { name: "Default agent" })).toHaveTextContent("Claude Code");
		fireEvent.click(screen.getByRole("button", { name: "Continue" }));
		expect(await pageTitle()).toHaveTextContent("Do more with an account");
		expect(screen.getByRole("button", { name: "Back" })).toBeInTheDocument();
	});

	it("saves review and auto-fix on for new projects when setup finishes", async () => {
		mocks.agentReady = true;
		renderOnboarding();
		expect(await pageTitle()).toHaveTextContent("Your tools");
		fireEvent.click(screen.getByRole("button", { name: "Continue" }));
		expect(await pageTitle()).toHaveTextContent("Do more with an account");
		fireEvent.click(screen.getByRole("button", { name: "Not now" }));
		await waitFor(() => expect(markSeen).toHaveBeenCalled());
		expect(JSON.parse(window.localStorage.getItem("ao.projectDefaults") ?? "null")).toMatchObject({
			review: true,
			fixChecks: true,
			fixReviewComments: true,
			workerAgent: "claude-code",
		});
	});

	it("waits for the agents' own checks before showing Tools", async () => {
		mocks.ghReady = true;
		mocks.agentReady = true;
		mocks.agentChecking = true;
		const { container, rerenderOnboarding } = renderOnboarding();
		await waitFor(() => expect(useUiStore.getState().firstRunOnboardingOpen).toBe(true));
		// Still checking: nothing shown yet, rather than rows about to change.
		expect(container.querySelector("h1")).toBeNull();
		mocks.agentChecking = false;
		rerenderOnboarding();
		expect(await pageTitle()).toHaveTextContent("Your tools");
	});

	it("finishes when it opens on Sign in already signed in", async () => {
		window.localStorage.setItem("ao.firstRun.page", "signin");
		mocks.cloudStatus = "authenticated";
		renderOnboarding();
		await waitFor(() => expect(markSeen).toHaveBeenCalled());
		expect(screen.queryByTestId("first-run-onboarding")).toBeNull();
	});

	it("resumes a run stored on Sign in by an earlier flow on Tools", async () => {
		window.localStorage.setItem("ao.firstRun.step", "signin");
		renderOnboarding();
		expect(await pageTitle()).toHaveTextContent("Your tools");
	});

	it("closes when a project appears before the person moves, and not after", async () => {
		const first = renderOnboarding();
		expect(await pageTitle()).toHaveTextContent("Your tools");
		mocks.workspaces = [{ id: "p1", kind: "single_repo" }];
		first.rerenderOnboarding();
		await waitFor(() => expect(screen.queryByTestId("first-run-onboarding")).toBeNull());
		first.unmount();

		window.localStorage.clear();
		mocks.workspaces = [];
		markSeen.mockClear();
		// An agent ready (Continue enabled), GitHub still missing (Tools shown).
		mocks.agentReady = true;
		const second = renderOnboarding();
		expect(await pageTitle()).toHaveTextContent("Your tools");
		fireEvent.click(screen.getByRole("button", { name: "Continue" }));
		await screen.findByRole("heading", { level: 1, name: "Do more with an account" });
		mocks.workspaces = [{ id: "p1", kind: "single_repo" }];
		act(() => second.rerenderOnboarding());
		await Promise.resolve();
		expect(screen.getByTestId("first-run-onboarding")).toBeInTheDocument();
		expect(markSeen).not.toHaveBeenCalled();
	});
});
