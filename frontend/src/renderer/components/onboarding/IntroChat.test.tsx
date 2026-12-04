import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const capture = vi.hoisted(() => vi.fn(async (_event: string, _props?: unknown) => true));
vi.mock("../../lib/telemetry", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../lib/telemetry")>()),
	captureRendererEvent: capture,
	captureRendererEventOnUnload: vi.fn(() => true),
}));
vi.mock("../../lib/api-client", () => ({ apiClient: { POST: vi.fn(), GET: vi.fn() }, apiErrorCode: () => undefined }));
vi.mock("../../lib/shell-context", () => ({ useShell: () => ({ cloneProject: vi.fn(), createProject: vi.fn(), initializeProjectRepository: vi.fn() }) }));
const workspaces = vi.hoisted(() => ({ data: [] as Array<{ id: string; kind: string; name: string; path: string }> }));
vi.mock("../../hooks/useWorkspaceQuery", () => ({ useWorkspaceQuery: () => ({ data: workspaces.data }), workspaceQueryKey: ["workspaces"] }));
vi.mock("../../hooks/useAgentReadinessQuery", () => ({ useAgentReadinessQuery: () => ({ data: { agents: [] } }) }));
const cloud = vi.hoisted(() => ({ configured: true, status: "unauthenticated" as string, signIn: vi.fn() }));
vi.mock("../../lib/cloud-session", () => ({ useCloudSession: () => cloud }));
const navigate = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => navigate }));
vi.mock("@tanstack/react-query", () => ({ useQueryClient: () => ({ invalidateQueries: vi.fn() }) }));
vi.mock("../../lib/project-defaults", () => ({ readProjectDefaults: () => ({ workerAgent: "claude-code" }) }));
vi.mock("../../lib/spawn-orchestrator", () => ({ spawnOrchestrator: vi.fn(async () => "app-orchestrator-1") }));
vi.mock("../chat/ChatMarkdown", () => ({ ChatMarkdown: ({ text }: { text: string }) => <div>{text}</div> }));
vi.mock("../CreateProjectFlow", () => ({
	CreateProjectFlow: ({ sourceSignal }: { sourceSignal: { source: string } | null }) => <div data-testid="flow" data-source={sourceSignal?.source ?? ""} />,
}));

import { apiClient } from "../../lib/api-client";
import { getIntroChat, openIntroChat, closeIntroChat } from "../../lib/intro-chat";
import { resetOnboardingExperimentMemory } from "../../lib/onboarding-experiment";
import { spawnOrchestrator } from "../../lib/spawn-orchestrator";
import { useUiStore } from "../../stores/ui-store";
import { startFirstTaskFunnel } from "./FirstTaskFunnel";
import { INTRO_CHAT_REPLY_TIMEOUT_MS, IntroChat } from "./IntroChat";

const sent = (name: string) => capture.mock.calls.filter(([event]) => event === name).map(([, props]) => props);

beforeEach(() => {
	vi.clearAllMocks();
	window.localStorage.clear();
	resetOnboardingExperimentMemory();
	workspaces.data = [];
	cloud.status = "unauthenticated";
	useUiStore.setState({ createProjectNonce: 0, projectCreationPending: false });
	startFirstTaskFunnel();
	openIntroChat();
});
afterEach(() => {
	closeIntroChat();
	vi.useRealTimers();
});

describe("IntroChat", () => {
	it("answers a tap at once with its fixed reply and the project offer", () => {
		render(<IntroChat />);
		expect(screen.getByText("Hi. What do you want Orchestrator to help with?")).toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Run more than one coding agent at a time" }));
		expect(screen.getByText(/That's the main thing Orchestrator does/)).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Spend less time watching agents" })).toBeNull();
		expect(screen.getByRole("button", { name: "Open a folder" })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Clone a repo" })).toBeInTheDocument();
		expect(sent("ao.onboarding.chat_problem_picked")).toEqual([{ problem: "parallel", input: "tap" }]);
		expect(apiClient.POST).not.toHaveBeenCalled();
	});

	it("asks a signed-out person to sign in for the phone app, and not a signed-in one", () => {
		const view = render(<IntroChat />);
		fireEvent.click(screen.getByRole("button", { name: "Check on my agents from my phone" }));
		expect(screen.getByText(/so sign in first/)).toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
		expect(cloud.signIn).toHaveBeenCalledOnce();
		view.unmount();

		closeIntroChat();
		openIntroChat();
		cloud.status = "authenticated";
		render(<IntroChat />);
		fireEvent.click(screen.getByRole("button", { name: "Check on my agents from my phone" }));
		expect(screen.getByText(/You're signed in/)).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Sign in" })).toBeNull();
	});

	it("opens the same folder picker and clone dialog as the Add Project tiles", () => {
		render(<IntroChat />);
		fireEvent.click(screen.getByRole("button", { name: "Not sure yet, show me what it does" }));
		fireEvent.click(screen.getByRole("button", { name: "Clone a repo" }));
		expect(screen.getByTestId("flow").dataset.source).toBe("clone");
		fireEvent.click(screen.getByRole("button", { name: "Open a folder" }));
		expect(screen.getByTestId("flow").dataset.source).toBe("local");
		expect(sent("ao.onboarding.chat_offer_clicked")).toEqual([{ action: "clone", messages_sent: 1 }, { action: "local_folder", messages_sent: 1 }]);
		expect(JSON.parse(window.localStorage.getItem("ao.guidedTour") ?? "null")).toMatchObject({ entry: "chat" });
	});

	it("skips to Home with today's Add Project dialog", () => {
		render(<IntroChat />);
		fireEvent.click(screen.getByRole("button", { name: "Skip, set up a project myself" }));
		expect(getIntroChat().open).toBe(false);
		expect(useUiStore.getState().createProjectNonce).toBe(1);
		expect(sent("ao.onboarding.chat_skipped")).toEqual([expect.objectContaining({ messages_sent: 0, answered: false })]);
	});

	it("sends typed text to an onboarding agent and shows its reply", async () => {
		vi.mocked(apiClient.POST).mockResolvedValue({ data: { session: { id: "ao-9" } }, error: undefined } as never);
		vi.mocked(apiClient.GET).mockResolvedValue({
			data: { controller: "ready", messages: [{ role: "assistant", streaming: false, sequence: 4, text: "Orchestrator runs agents in parallel." }] },
		} as never);
		render(<IntroChat />);
		fireEvent.change(screen.getByRole("textbox"), { target: { value: "what does this do with my repo?" } });
		fireEvent.click(screen.getByRole("button", { name: "Send" }));
		expect(await screen.findByText("Orchestrator runs agents in parallel.", undefined, { timeout: 4000 })).toBeInTheDocument();
		expect(vi.mocked(apiClient.POST).mock.calls[0]?.[1]).toMatchObject({
			body: { kind: "worker", mode: "chat", requestedOutput: "onboarding", prompt: "what does this do with my repo?", harness: "claude-code" },
		});
		expect(sent("ao.onboarding.chat_problem_picked")).toEqual([{ problem: "typed", input: "typed", typed_length_bucket: "21_80" }]);
		expect(getIntroChat().sessionId).toBe("ao-9");
	});

	it("falls back to the fixed reply when the agent says nothing for 15 seconds", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		vi.mocked(apiClient.POST).mockResolvedValue({ data: { session: { id: "ao-9" } }, error: undefined } as never);
		vi.mocked(apiClient.GET).mockResolvedValue({ data: { controller: "busy", messages: [] } } as never);
		render(<IntroChat />);
		fireEvent.change(screen.getByRole("textbox"), { target: { value: "hi" } });
		fireEvent.click(screen.getByRole("button", { name: "Send" }));
		await act(async () => {
			await vi.advanceTimersByTimeAsync(INTRO_CHAT_REPLY_TIMEOUT_MS + 3_000);
		});
		expect(screen.getByText(/Orchestrator runs coding agents like Claude Code and Codex/)).toBeInTheDocument();
		expect(sent("ao.onboarding.chat_reply_failed")).toEqual([expect.objectContaining({ error_code: "REPLY_TIMEOUT", harness: "claude-code" })]);
	});

	it("falls back at once when the agent cannot start", async () => {
		vi.mocked(apiClient.POST).mockResolvedValue({ data: undefined, error: { error: { code: "AGENT_NOT_READY" } } } as never);
		render(<IntroChat />);
		fireEvent.change(screen.getByRole("textbox"), { target: { value: "hi" } });
		fireEvent.click(screen.getByRole("button", { name: "Send" }));
		expect(await screen.findByText(/Orchestrator runs coding agents like Claude Code and Codex/)).toBeInTheDocument();
		expect(sent("ao.onboarding.chat_reply_failed")).toEqual([expect.objectContaining({ error_code: "SPAWN_FAILED", harness: "claude-code" })]);
		expect(apiClient.GET).not.toHaveBeenCalled();
	});

	it("falls back after 15 seconds even when the start request never answers", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		vi.mocked(apiClient.POST).mockReturnValue(new Promise(() => undefined) as never);
		render(<IntroChat />);
		fireEvent.change(screen.getByRole("textbox"), { target: { value: "hi" } });
		fireEvent.click(screen.getByRole("button", { name: "Send" }));
		await act(async () => {
			await vi.advanceTimersByTimeAsync(INTRO_CHAT_REPLY_TIMEOUT_MS + 100);
		});
		expect(screen.getByText(/Orchestrator runs coding agents like Claude Code and Codex/)).toBeInTheDocument();
		expect(screen.queryByText("Thinking")).toBeNull();
		expect(sent("ao.onboarding.chat_reply_failed")).toEqual([expect.objectContaining({ error_code: "REPLY_TIMEOUT" })]);
	});

	it("opens the orchestrator of a project the agent added", async () => {
		workspaces.data = [];
		const view = render(<IntroChat />);
		workspaces.data = [{ id: "app", kind: "single_repo", name: "app", path: "/code/app" }];
		view.rerender(<IntroChat />);
		await vi.waitFor(() => expect(navigate).toHaveBeenCalledWith({ to: "/projects/$projectId/sessions/$sessionId", params: { projectId: "app", sessionId: "app-orchestrator-1" } }));
		expect(spawnOrchestrator).toHaveBeenCalledWith("app", "project_add");
		expect(getIntroChat().open).toBe(false);
		expect(JSON.parse(window.localStorage.getItem("ao.guidedTour") ?? "null")).toMatchObject({ entry: "chat_agent" });
	});
});
