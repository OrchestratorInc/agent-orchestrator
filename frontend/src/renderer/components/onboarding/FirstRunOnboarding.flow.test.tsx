import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { githubAuthRequirementQueryOptions } from "../../hooks/useSystemRequirementsGate";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import * as agentAuth from "../../hooks/useAgentAuth";
import * as readiness from "../../hooks/useAgentReadinessQuery";
import { agentReadiness } from "../../test/agent-readiness-fixtures";
import { apiClient } from "../../lib/api-client";
import { aoBridge } from "../../lib/bridge";
import { useUiStore } from "../../stores/ui-store";
import { TooltipProvider } from "../ui/tooltip";
import { FirstRunOnboarding } from "./FirstRunOnboarding";

// The flow's branching: which page it opens on, Back, and closing when a
// project appears from elsewhere.

const mocks = vi.hoisted(() => ({
	workspaces: [] as Array<{ id: string; kind: string }>,
	cloudStatus: "unauthenticated" as string,
	ghReady: false,
	agentReady: false,
	agentChecking: false,
	daemonStatus: { state: "ready" } as { state: string; code?: string },
	workspacesLoaded: true,
}));

vi.mock("@tanstack/react-router", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tanstack/react-router")>()),
	useNavigate: () => vi.fn(async () => undefined),
}));

vi.mock("../../lib/shell-context", () => ({
	useShell: () => ({ daemonStatus: mocks.daemonStatus }),
}));

vi.mock("../../hooks/useWorkspaceQuery", () => ({
	useWorkspaceQuery: () => ({ data: mocks.workspacesLoaded ? mocks.workspaces : undefined, isSuccess: mocks.workspacesLoaded }),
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
	// As in the app, the requirements query waits for the daemon's URL, so it is still checking until then.
	useSystemRequirementsGate: () => ({ checking: mocks.daemonStatus.state !== "ready", requirements: [{ id: "gh", satisfied: mocks.ghReady }] }),
	useGitHubAuthRequirement: () => ({ isPending: false, refetch: vi.fn(), data: { satisfied: mocks.ghReady } }),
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

function renderOnboarding(client = queryClient()) {
	const view = render(
		<QueryClientProvider client={client}>
			<FirstRunOnboarding />
		</QueryClientProvider>,
		{ wrapper: TooltipProvider },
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
		mocks.daemonStatus = { state: "ready" };
		mocks.workspacesLoaded = true;
		useUiStore.setState({ firstRunOnboardingOpen: false, firstRunLaunch: false, settingsModal: null });
		vi.spyOn(aoBridge.appState, "getFirstRunProjectPrompt").mockResolvedValue("pending");
		markSeen = vi.spyOn(aoBridge.appState, "markFirstRunProjectPromptSeen").mockResolvedValue(undefined);
	});

	it("opens on the first frame of a first-run launch, before the daemon is ready", async () => {
		useUiStore.setState({ firstRunLaunch: true });
		mocks.daemonStatus = { state: "starting" };
		mocks.workspacesLoaded = false;
		const resetQueries = vi.spyOn(QueryClient.prototype, "resetQueries");
		const { container, rerenderOnboarding } = renderOnboarding();
		expect(screen.getByTestId("first-run-onboarding")).toBeInTheDocument();
		expect(resetQueries).not.toHaveBeenCalled();
		// The copy waits for the checks the daemon answers.
		expect(container.querySelector("h1")).toBeNull();
		expect(aoBridge.appState.getFirstRunProjectPrompt).not.toHaveBeenCalled();

		mocks.daemonStatus = { state: "ready" };
		mocks.workspacesLoaded = true;
		rerenderOnboarding();
		expect(await pageTitle()).toHaveTextContent("Your tools");
		expect(useUiStore.getState().firstRunLaunch).toBe(true);
		// Checks answered before the daemon was up are asked again.
		expect(resetQueries).toHaveBeenCalledWith({ queryKey: githubAuthRequirementQueryOptions.queryKey });
		resetQueries.mockRestore();
	});

	it("closes a first-run launch whose project list arrives with projects, even resumed", async () => {
		window.localStorage.setItem("ao.firstRun.page", "defaults");
		useUiStore.setState({ firstRunLaunch: true });
		mocks.daemonStatus = { state: "starting" };
		mocks.workspacesLoaded = false;
		const { rerenderOnboarding } = renderOnboarding();
		expect(screen.getByTestId("first-run-onboarding")).toBeInTheDocument();

		mocks.daemonStatus = { state: "ready" };
		mocks.workspacesLoaded = true;
		mocks.workspaces = [{ id: "p1", kind: "single_repo" }];
		rerenderOnboarding();
		await waitFor(() => expect(screen.queryByTestId("first-run-onboarding")).toBeNull());
		expect(markSeen).toHaveBeenCalled();
		expect(useUiStore.getState().firstRunLaunch).toBe(false);
	});

	it("steps a first-run launch aside when the daemon fails to start, still pending", async () => {
		useUiStore.setState({ firstRunLaunch: true });
		mocks.daemonStatus = { state: "starting" };
		mocks.workspacesLoaded = false;
		const { rerenderOnboarding } = renderOnboarding();
		expect(screen.getByTestId("first-run-onboarding")).toBeInTheDocument();

		mocks.daemonStatus = { state: "error", code: "spawn_failed" };
		rerenderOnboarding();
		await waitFor(() => expect(screen.queryByTestId("first-run-onboarding")).toBeNull());
		expect(markSeen).not.toHaveBeenCalled();
		expect(useUiStore.getState().firstRunLaunch).toBe(false);

		// The daemon recovers: the flow opens again.
		mocks.daemonStatus = { state: "ready" };
		mocks.workspacesLoaded = true;
		rerenderOnboarding();
		expect(await pageTitle()).toHaveTextContent("Your tools");
	});

	it("does not step aside for Settings until the shell can draw it", () => {
		useUiStore.setState({ firstRunLaunch: true });
		mocks.daemonStatus = { state: "starting" };
		mocks.workspacesLoaded = false;
		const client = queryClient();
		const view = render(
			<QueryClientProvider client={client}>
				<FirstRunOnboarding shellReady={false} />
			</QueryClientProvider>,
			{ wrapper: TooltipProvider },
		);
		act(() => useUiStore.setState({ settingsModal: { scope: "global" } as never }));
		expect(screen.getByTestId("first-run-onboarding")).not.toHaveAttribute("data-aside");

		view.rerender(
			<QueryClientProvider client={client}>
				<FirstRunOnboarding shellReady />
			</QueryClientProvider>,
		);
		expect(screen.getByTestId("first-run-onboarding")).toHaveAttribute("data-aside");
		act(() => useUiStore.setState({ settingsModal: null }));
	});

	it("opens on Tools when something is missing, without Back", async () => {
		renderOnboarding();
		expect(await pageTitle()).toHaveTextContent("Your tools");
		expect(screen.queryByRole("button", { name: "Back" })).toBeNull();
	});

	it("checks the only ready OpenCode login while Codex still needs sign-in", async ({ onTestFinished }) => {
		const client = queryClient();
		const codex = agentReadiness("codex", "Codex", { authentication: "unauthorized" });
		const openCode = agentReadiness("opencode-v2", "OpenCode 2", { freshness: "stale" });
		client.setQueryData(readiness.agentReadinessQueryKey, { agents: [codex, openCode] });
		const actual = await vi.importActual<typeof readiness>("../../hooks/useAgentReadinessQuery");
		const query = vi.spyOn(readiness, "useAgentReadinessQuery").mockImplementation(actual.useAgentReadinessQuery);
		const probe = vi.spyOn(agentAuth, "probeAgentAuth").mockRejectedValue(new Error("verification unavailable"));
		let signedIn = false;
		const ensure = vi.spyOn(readiness, "ensureAgentReadiness").mockImplementation(async (ids) => ({
			agents: (ids ?? []).map((id) => id === "codex" ? codex : agentReadiness(id, "OpenCode 2", { authentication: signedIn ? "authorized" : "unknown" })),
		}));
		onTestFinished(() => {
			query.mockRestore();
			probe.mockRestore();
			ensure.mockRestore();
		});
		renderOnboarding(client);
		const check = await screen.findByRole("button", { name: "Check again" });
		const next = screen.getByRole("button", { name: "Continue" });
		expect(next).toBeEnabled();
		fireEvent.click(check);
		await waitFor(() => expect(next).toBeDisabled());
		expect(probe).toHaveBeenCalledExactlyOnceWith("codex");
		signedIn = true;
		fireEvent.click(check);
		await waitFor(() => expect(next).toBeEnabled());
		expect(probe).toHaveBeenCalledWith("opencode-v2");
	});

	it.each([
		["unauthorized", false],
		["authorized", true],
	] as const)("lists a built-in harness on Tools only once it is set up (%s)", async (authentication, listed) => {
		const agents = [
			agentReadiness("codex", "Codex", { authentication: "unauthorized" }),
			{ ...agentReadiness("unreal-agent", "Unreal Agent", { authentication }), builtIn: true },
		];
		const query = vi.spyOn(readiness, "useAgentReadinessQuery").mockReturnValue({ data: { agents } } as never);
		onTestFinished(() => query.mockRestore());
		renderOnboarding();
		expect(await pageTitle()).toHaveTextContent("Your tools");
		const names = screen.getAllByRole("listitem").map((row) => row.textContent);
		expect(names.some((name) => name?.startsWith("Codex"))).toBe(true);
		expect(names.includes("Unreal AgentBuilt in")).toBe(listed);
		expect(names.some((name) => name?.startsWith("Unreal Agent"))).toBe(listed);
		expect(Boolean(screen.queryByText("1 more harness"))).toBe(!listed);
	});

	it("enables Continue once the only agent's running checks finish, without a click", async ({ onTestFinished }) => {
		const ready = agentReadiness("opencode", "opencode");
		const installing = agentReadiness("opencode", "opencode", { installation: "unknown", authentication: "unknown", freshness: "checking" });
		Object.assign(installing.installation, { attemptedAt: null, checkedAt: null });
		const signingIn = agentReadiness("opencode", "opencode", { authentication: "unknown", freshness: "checking" });
		Object.assign(signingIn.authentication, { attemptedAt: null, checkedAt: null });
		const snapshots = [installing, signingIn, ready];
		const actual = await vi.importActual<typeof readiness>("../../hooks/useAgentReadinessQuery");
		const query = vi.spyOn(readiness, "useAgentReadinessQuery").mockImplementation(actual.useAgentReadinessQuery);
		const get = vi.spyOn(apiClient, "GET").mockImplementation((async (path: string) => ({
			data: path === "/api/v1/agents/readiness" ? { agents: [snapshots.length > 1 ? snapshots.shift() : ready] } : {},
		})) as never);
		onTestFinished(() => {
			query.mockRestore();
			get.mockRestore();
		});
		renderOnboarding();
		await waitFor(() => expect(screen.getByRole("button", { name: "Continue" })).toBeEnabled(), { timeout: 4_000 });
		expect(snapshots).toEqual([ready]);
	});

	it("shows the default agent on Tools, refreshed on focus", async ({ onTestFinished }) => {
		window.localStorage.setItem("ao.projectDefaults", JSON.stringify({ workerAgent: "opencode-v2" }));
		const client = queryClient();
		const codex = agentReadiness("codex", "Codex");
		const openCode = (signedIn: boolean) => agentReadiness("opencode-v2", "OpenCode 2", { authentication: signedIn ? "authorized" : "unknown" });
		client.setQueryData(readiness.agentReadinessQueryKey, { agents: [codex, openCode(false)] });
		const actual = await vi.importActual<typeof readiness>("../../hooks/useAgentReadinessQuery");
		const query = vi.spyOn(readiness, "useAgentReadinessQuery").mockImplementation(actual.useAgentReadinessQuery);
		const focus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
		const ensure = vi.spyOn(apiClient, "POST")
			.mockResolvedValueOnce({ data: { agents: [openCode(true)] } } as never)
			.mockResolvedValueOnce({ data: { agents: [openCode(false)] } } as never);
		onTestFinished(() => {
			query.mockRestore();
			focus.mockRestore();
			ensure.mockRestore();
		});
		const view = renderOnboarding(client);
		expect(await pageTitle()).toHaveTextContent("Your tools");
		const picker = () => screen.getByRole("combobox", { name: "Default agent" });
		expect(picker()).toHaveTextContent("Codex");
		focus.mockReturnValue(true);
		fireEvent.focus(window);
		fireEvent.focus(window);
		await waitFor(() => expect(picker()).toHaveTextContent(/^OpenCode$/));
		expect(ensure).toHaveBeenCalledExactlyOnceWith("/api/v1/agents/readiness/ensure", {
			body: { agentIds: ["opencode-v2"], purpose: "display" },
		});
		focus.mockReturnValue(false);
		fireEvent.blur(window);
		focus.mockReturnValue(true);
		fireEvent.focus(window);
		await waitFor(() => expect(picker()).toHaveTextContent("Codex"));
		view.unmount();
		fireEvent.focus(window);
		expect(ensure).toHaveBeenCalledTimes(2);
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
		expect(await pageTitle()).toHaveTextContent("Keep your agents going");
		expect(markSeen).not.toHaveBeenCalled();
		fireEvent.click(screen.getByRole("button", { name: "Continue" }));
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

	it("passes over Sign in to the last page when it opens there already signed in", async () => {
		window.localStorage.setItem("ao.firstRun.page", "signin");
		mocks.cloudStatus = "authenticated";
		renderOnboarding();
		expect(await pageTitle()).toHaveTextContent("Keep your agents going");
		expect(markSeen).not.toHaveBeenCalled();
	});

	it("skips setup from Tools without showing the last page", async () => {
		renderOnboarding();
		expect(await pageTitle()).toHaveTextContent("Your tools");
		fireEvent.click(screen.getByRole("button", { name: "Skip setup" }));
		const dialog = await screen.findByRole("alertdialog").catch(() => screen.getByRole("dialog", { name: "Skip setup?" }));
		fireEvent.click(within(dialog).getByRole("button", { name: "Skip setup" }));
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
