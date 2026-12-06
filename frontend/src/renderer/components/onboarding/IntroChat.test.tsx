import { act, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const capture = vi.hoisted(() => vi.fn(async (_event: string, _props?: unknown) => true));
vi.mock("../../lib/telemetry", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../lib/telemetry")>()),
	captureRendererEvent: capture,
	captureRendererEventOnUnload: vi.fn(() => true),
}));
vi.mock("../../lib/api-client", () => ({ apiClient: { POST: vi.fn(), GET: vi.fn() }, apiErrorCode: () => undefined }));
const highlight = vi.hoisted(() => vi.fn((_target: string, _note: string, _session: string, _opts?: unknown) => "shown"));
vi.mock("../../lib/app-highlight", () => ({ showAppHighlight: highlight }));
type Project = { id: string; kind: string; name: string; path: string; sessions: Array<{ id: string }> };
const workspaces = vi.hoisted(() => ({ data: [] as Project[] }));
vi.mock("../../hooks/useWorkspaceQuery", () => ({ useWorkspaceQuery: () => ({ data: workspaces.data }), workspaceQueryKey: ["workspaces"] }));
vi.mock("../../hooks/useAgentReadinessQuery", () => ({ useAgentReadinessQuery: () => ({ data: { agents: [] } }) }));
const seedEcho = vi.hoisted(() => vi.fn());
vi.mock("../../hooks/useConversation", () => ({ seedOpeningLocalEcho: seedEcho }));
const cloud = vi.hoisted(() => ({ configured: true, status: "unauthenticated" as string, signIn: vi.fn() }));
vi.mock("../../lib/cloud-session", () => ({ useCloudSession: () => cloud }));
const navigate = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => navigate }));
vi.mock("@tanstack/react-query", () => ({ useQueryClient: () => ({ invalidateQueries: vi.fn(async () => undefined) }) }));
vi.mock("../../lib/project-defaults", () => ({ readProjectDefaults: () => ({ workerAgent: "claude-code" }) }));
vi.mock("../../lib/spawn-orchestrator", () => ({ spawnOrchestrator: vi.fn(async () => "app-orchestrator-1") }));
vi.mock("../chat/ChatMarkdown", () => ({ ChatMarkdown: ({ text }: { text: string }) => <div>{text}</div> }));
vi.mock("../chat/ChatTimelineItems", () => ({ humanBubbleClass: () => "bubble" }));
// The app's own chat surfaces: stubs that draw what the onboarding chat hands them.
type Choice = { id: string; label: string; onPick: () => void };
type Item = { role: string; text: string };
vi.mock("../chat/ChatWorkspace", () => ({
	ChatWorkspace: (props: { welcomeHeading?: string; welcomeChoices?: Choice[]; snapshot: { items: Item[] }; composerNotice?: ReactNode; composerTray?: ReactNode; onSend: (text: string, attachments?: unknown, id?: string) => Promise<unknown> }) => (
		<div data-testid="new-chat">
			<h1>{props.welcomeHeading}</h1>
			{props.welcomeChoices?.map((choice) => <button key={choice.id} type="button" onClick={choice.onPick}>{choice.label}</button>)}
			{props.snapshot.items.map((item, index) => <p key={index} data-role={item.role}>{item.text}</p>)}
			{props.composerNotice}
			<button type="button" onClick={() => void props.onSend("what does this do with my repo?", undefined, "c-1")}>Send typed</button>
			{props.composerTray}
		</div>
	),
}));
vi.mock("../chat/SessionChatSurface", () => ({
	SessionChatSurface: (props: { session: { id: string }; timelineStart?: ReactNode; extraComposerNotice?: ReactNode }) => (
		<div data-testid="session-chat" data-session={props.session.id}>{props.timelineStart}{props.extraComposerNotice}</div>
	),
}));
vi.mock("../chat/OrchestratorStartingChat", () => ({ startingConversationSnapshot: () => ({ items: [] }) }));

import { apiClient } from "../../lib/api-client";
import { closeIntroChat, getIntroChat, noteIntroChatHighlightClicked, openIntroChat } from "../../lib/intro-chat";
import { resetOnboardingExperimentMemory } from "../../lib/onboarding-experiment";
import { spawnOrchestrator } from "../../lib/spawn-orchestrator";
import { useUiStore } from "../../stores/ui-store";
import { startFirstTaskFunnel } from "./FirstTaskFunnel";
import { INTRO_CHAT_REPLY_TIMEOUT_MS, IntroChat } from "./IntroChat";

const sent = (name: string) => capture.mock.calls.filter(([event]) => event === name).map(([, props]) => props);
const EXPLORING = /Orchestrator runs coding agents like Claude Code and Codex/;
/** What the chat outlined, after the frame it waits for. */
const pointedAt = async () => {
	await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
	return highlight.mock.calls.map(([target, note, , opts]) => ({ target, note, opts }));
};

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
afterEach(async () => {
	vi.useRealTimers();
	// Let a highlight the test queued for the next frame run here, not in the next test.
	await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
	closeIntroChat();
});

describe("IntroChat", () => {
	it("opens on the New chat surface with the question and the four answers", () => {
		render(<IntroChat />);
		expect(screen.getByRole("heading", { name: "Hi. What do you want Orchestrator to help with?" })).toBeInTheDocument();
		for (const answer of ["Run more than one coding agent at a time", "Check on my agents from my phone", "Spend less time watching agents", "Not sure yet, show me what it does"]) {
			expect(screen.getByRole("button", { name: answer })).toBeInTheDocument();
		}
		expect(highlight).not.toHaveBeenCalled();
		expect(screen.getByRole("button", { name: "Skip, set up a project myself" })).toBeInTheDocument();
	});

	it("answers a tap in the timeline with its fixed reply, then points at the add-project button", async () => {
		render(<IntroChat />);
		fireEvent.click(screen.getByRole("button", { name: "Run more than one coding agent at a time" }));
		expect(screen.getByText("Run more than one coding agent at a time").dataset.role).toBe("user");
		expect(screen.getByText(/That's the main thing Orchestrator does/).dataset.role).toBe("assistant");
		expect(screen.queryByRole("button", { name: "Spend less time watching agents" })).toBeNull();
		expect(screen.queryByRole("button", { name: "Open a folder" })).toBeNull();
		expect(await pointedAt()).toEqual([{ target: "add-project", note: "Add your first project here", opts: { fromChat: true } }]);
		expect(sent("ao.onboarding.chat_problem_picked")).toEqual([{ problem: "parallel", input: "tap" }]);
		expect(apiClient.POST).not.toHaveBeenCalled();
	});

	it("points a signed-out person at Sign in for the phone app, and a signed-in one at add project", async () => {
		const view = render(<IntroChat />);
		fireEvent.click(screen.getByRole("button", { name: "Check on my agents from my phone" }));
		expect(screen.getByText(/so sign in first/)).toBeInTheDocument();
		expect((await pointedAt()).map(({ target }) => target)).toEqual(["cloud-sign-in"]);
		view.unmount();

		highlight.mockClear();
		closeIntroChat();
		openIntroChat();
		cloud.status = "authenticated";
		render(<IntroChat />);
		fireEvent.click(screen.getByRole("button", { name: "Check on my agents from my phone" }));
		expect(screen.getByText(/You're signed in/)).toBeInTheDocument();
		expect((await pointedAt()).map(({ target }) => target)).toEqual(["add-project"]);
	});

	it("counts a click on the outlined add-project button as a project from the chat", () => {
		render(<IntroChat />);
		fireEvent.click(screen.getByRole("button", { name: "Not sure yet, show me what it does" }));
		noteIntroChatHighlightClicked("add-project");
		expect(JSON.parse(window.localStorage.getItem("ao.guidedTour") ?? "null")).toMatchObject({ entry: "chat" });
	});

	it("skips to Home with today's Add Project dialog", () => {
		render(<IntroChat />);
		fireEvent.click(screen.getByRole("button", { name: "Skip, set up a project myself" }));
		expect(getIntroChat().open).toBe(false);
		expect(useUiStore.getState().createProjectNonce).toBe(1);
		expect(sent("ao.onboarding.chat_skipped")).toEqual([expect.objectContaining({ messages_sent: 0, answered: false })]);
	});

	it("starts an onboarding agent for typed text and shows that session's real chat", async () => {
		vi.mocked(apiClient.POST).mockResolvedValue({ data: { session: { id: "ao-9" } }, error: undefined } as never);
		vi.mocked(apiClient.GET).mockResolvedValue({ data: { messages: [{ role: "assistant", text: "Hi" }] } } as never);
		const view = render(<IntroChat />);
		fireEvent.click(screen.getByRole("button", { name: "Send typed" }));
		await vi.waitFor(() => expect(getIntroChat().sessionId).toBe("ao-9"));
		expect(vi.mocked(apiClient.POST).mock.calls[0]?.[1]).toMatchObject({
			body: { kind: "worker", mode: "chat", requestedOutput: "onboarding", prompt: "what does this do with my repo?", harness: "claude-code" },
		});
		expect(seedEcho).toHaveBeenCalledWith(expect.anything(), "ao-9", undefined, expect.objectContaining({ clientMessageId: "c-1", text: "what does this do with my repo?" }));
		expect(sent("ao.onboarding.chat_problem_picked")).toEqual([{ problem: "typed", input: "typed", typed_length_bucket: "21_80" }]);
		// Once the session is listed, the page is its real chat, with the actions above its chat box.
		workspaces.data = [{ id: "standalone", kind: "standalone", name: "Scratchpad", path: "", sessions: [{ id: "ao-9" }] }];
		view.rerender(<IntroChat />);
		expect(screen.getByTestId("session-chat").dataset.session).toBe("ao-9");
		expect(screen.getByRole("button", { name: "Skip, set up a project myself" })).toBeInTheDocument();
		// The agent points at the app itself when it suggests starting.
		expect(highlight).not.toHaveBeenCalled();
	});

	it("falls back at once when the agent cannot start", async () => {
		vi.mocked(apiClient.POST).mockResolvedValue({ data: undefined, error: { error: { code: "AGENT_NOT_READY" } } } as never);
		render(<IntroChat />);
		fireEvent.click(screen.getByRole("button", { name: "Send typed" }));
		expect(await screen.findByText(EXPLORING)).toBeInTheDocument();
		expect(screen.getByText("what does this do with my repo?").dataset.role).toBe("user");
		expect(sent("ao.onboarding.chat_reply_failed")).toEqual([expect.objectContaining({ error_code: "SPAWN_FAILED", harness: "claude-code" })]);
		expect(apiClient.GET).not.toHaveBeenCalled();
	});

	it("falls back after 15 seconds even when the start request never answers", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		vi.mocked(apiClient.POST).mockReturnValue(new Promise(() => undefined) as never);
		render(<IntroChat />);
		fireEvent.click(screen.getByRole("button", { name: "Send typed" }));
		await act(async () => {
			await vi.advanceTimersByTimeAsync(INTRO_CHAT_REPLY_TIMEOUT_MS + 100);
		});
		expect(screen.getByText(EXPLORING)).toBeInTheDocument();
		expect(sent("ao.onboarding.chat_reply_failed")).toEqual([expect.objectContaining({ error_code: "REPLY_TIMEOUT" })]);
	});

	it("shows the fixed reply above the actions when a started agent says nothing for 15 seconds", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		vi.mocked(apiClient.POST).mockResolvedValue({ data: { session: { id: "ao-9" } }, error: undefined } as never);
		vi.mocked(apiClient.GET).mockResolvedValue({ data: { messages: [] } } as never);
		workspaces.data = [{ id: "standalone", kind: "standalone", name: "Scratchpad", path: "", sessions: [{ id: "ao-9" }] }];
		render(<IntroChat />);
		fireEvent.click(screen.getByRole("button", { name: "Send typed" }));
		await act(async () => {
			await vi.advanceTimersByTimeAsync(INTRO_CHAT_REPLY_TIMEOUT_MS + 2_000);
		});
		expect(screen.getByTestId("session-chat")).toHaveTextContent(EXPLORING);
		expect(sent("ao.onboarding.chat_reply_failed")).toEqual([expect.objectContaining({ error_code: "REPLY_TIMEOUT" })]);
		expect((await pointedAt()).map(({ target }) => target)).toEqual(["add-project"]);
	});

	it("opens the orchestrator of a project the agent added", async () => {
		const view = render(<IntroChat />);
		workspaces.data = [{ id: "app", kind: "single_repo", name: "app", path: "/code/app", sessions: [] }];
		view.rerender(<IntroChat />);
		await vi.waitFor(() => expect(navigate).toHaveBeenCalledWith({ to: "/projects/$projectId/sessions/$sessionId", params: { projectId: "app", sessionId: "app-orchestrator-1" } }));
		expect(spawnOrchestrator).toHaveBeenCalledWith("app", "project_add");
		expect(getIntroChat().open).toBe(false);
		expect(JSON.parse(window.localStorage.getItem("ao.guidedTour") ?? "null")).toMatchObject({ entry: "chat_agent" });
	});
});
