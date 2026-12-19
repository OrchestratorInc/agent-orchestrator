import { fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const capture = vi.hoisted(() => vi.fn(async (_event: string, _props?: unknown) => true));
const captureOnUnload = vi.hoisted(() => vi.fn((_event: string, _props?: unknown) => true));
vi.mock("../../lib/telemetry", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../lib/telemetry")>()),
	captureRendererEvent: capture,
	captureRendererEventOnUnload: captureOnUnload,
}));
const errorCode = vi.hoisted(() => ({ value: undefined as string | undefined }));
vi.mock("../../lib/api-client", () => ({ apiClient: { POST: vi.fn(), GET: vi.fn() }, apiErrorCode: () => errorCode.value }));
const highlight = vi.hoisted(() => vi.fn((_target: string, _note: string, _session: string, _opts?: unknown) => "shown"));
vi.mock("../../lib/app-highlight", () => ({ showAppHighlight: highlight }));
type Project = { id: string; kind: string; name: string; path: string; sessions: Array<{ id: string }> };
const workspaces = vi.hoisted(() => ({ data: [] as Project[] }));
vi.mock("../../hooks/useWorkspaceQuery", () => ({ useWorkspaceQuery: () => ({ data: workspaces.data }), workspaceQueryKey: ["workspaces"] }));
vi.mock("../../hooks/useAgentReadinessQuery", () => ({ useAgentReadinessQuery: () => ({ data: { agents: [] } }) }));
const seedEcho = vi.hoisted(() => vi.fn());
vi.mock("../../hooks/useConversation", () => ({ seedOpeningLocalEcho: seedEcho }));
const navigate = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => navigate }));
vi.mock("@tanstack/react-query", () => ({ useQueryClient: () => ({ invalidateQueries: vi.fn(async () => undefined) }) }));
vi.mock("../../lib/project-defaults", () => ({ readProjectDefaults: () => ({ workerAgent: "claude-code" }) }));
vi.mock("../../lib/spawn-orchestrator", () => ({
	spawnOrchestrator: vi.fn(async () => "app-orchestrator-1"),
	isChatPreflightCode: (code?: string) => ["SESSION_MODE_UNSUPPORTED", "CHAT_DRIVER_UNAVAILABLE", "CHAT_DRIVER_INCOMPATIBLE", "CHAT_AUTH_REQUIRED"].includes(code ?? ""),
}));
// The app's own chat surfaces: stubs that draw what the onboarding chat hands them.
type Item = { role: string; text: string };
vi.mock("../chat/ChatWorkspace", () => ({
	ChatWorkspace: (props: { welcomeHeading?: string; welcomePrompts?: boolean; welcomeLead?: ReactNode; snapshot: { items: Item[] }; composerNotice?: ReactNode; composerTray?: ReactNode; onSend: (text: string, attachments?: unknown, id?: string) => Promise<unknown> }) => (
		<div data-testid="new-chat">
			{props.welcomeLead}
			<h1>{props.welcomeHeading}</h1>
			{props.welcomePrompts === false ? null : <p>sample prompts</p>}
			{props.snapshot.items.map((item, index) => <p key={index} data-role={item.role}>{item.text}</p>)}
			{props.composerNotice}
			<button type="button" onClick={() => void props.onSend("what does this do with my repo?", undefined, "c-1")}>Send typed</button>
			{props.composerTray}
		</div>
	),
}));
vi.mock("../chat/SessionChatSurface", () => ({
	SessionChatSurface: (props: { session: { id: string }; timelineStart?: ReactNode }) => (
		<div data-testid="session-chat" data-session={props.session.id}>{props.timelineStart}</div>
	),
}));
vi.mock("../chat/OrchestratorStartingChat", () => ({ startingConversationSnapshot: () => ({ items: [] }) }));

import { apiClient } from "../../lib/api-client";
import { setAnalyticsOptedOut } from "../../lib/analytics-opt-out";
import { readChatSessionDraft } from "../../lib/chat-drafts";
import { closeIntroChat, getIntroChat, noteIntroChatHighlightClicked, openIntroChat, reconcileIntroChatFollowUps, trackIntroChatFollowUp, updateIntroChat } from "../../lib/intro-chat";
import { resetOnboardingTelemetryForTests } from "../../lib/onboarding-telemetry";
import { spawnOrchestrator } from "../../lib/spawn-orchestrator";
import { useUiStore } from "../../stores/ui-store";
import { startFirstTaskFunnel } from "./FirstTaskFunnel";
import { IntroChat } from "./IntroChat";

const sent = (name: string) => capture.mock.calls.filter(([event]) => event === name).map(([, props]) => props);
const abandoned = () => captureOnUnload.mock.calls.filter(([event]) => event === "ao.onboarding.step_abandoned").map(([, props]) => props);
const EXPLORING = /Orchestrator runs coding agents like Claude Code and Codex/;
/** What the chat outlined, after the frame it waits for. */
const pointedAt = async () => {
	await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
	return highlight.mock.calls.map(([target, note, , opts]) => ({ target, note, opts }));
};

beforeEach(() => {
	vi.clearAllMocks();
	errorCode.value = undefined;
	window.localStorage.clear();
	resetOnboardingTelemetryForTests();
	workspaces.data = [];
	useUiStore.setState({ createProjectNonce: 0, projectCreationPending: false });
	startFirstTaskFunnel();
	openIntroChat();
});
afterEach(async () => {
	vi.useRealTimers();
	// Let a highlight the test queued for the next frame run here, not in the next test.
	await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
	closeIntroChat();
	setAnalyticsOptedOut(false);
});

describe("IntroChat", () => {
	it("opens on the New chat surface with the question, no chips, and a question ready to send", async () => {
		render(<IntroChat />);
		expect(screen.getByRole("heading", { name: "Hi. What do you want Orchestrator to help with?" })).toBeInTheDocument();
		expect(screen.queryByText("sample prompts")).toBeNull();
		expect(readChatSessionDraft({ sessionId: "intro-chat", incarnation: "intro-chat" }).composer.text).toBe("How can Orchestrator help me?");
		expect(await pointedAt()).toEqual([]);
		expect(apiClient.POST).not.toHaveBeenCalled();
		expect(screen.queryByRole("button", { name: /skip/i })).toBeNull();
	});

	it("opens Add Project from the chat's add-project pill, as a project from the chat", () => {
		render(<IntroChat />);
		fireEvent.click(screen.getByRole("button", { name: "Add a project" }));
		expect(useUiStore.getState().createProjectNonce).toBe(1);
		expect(JSON.parse(window.localStorage.getItem("ao.guidedTour") ?? "null")).toMatchObject({ entry: "chat" });
		expect(apiClient.POST).not.toHaveBeenCalled();
	});

	it("counts a click on the outlined add-project button as a project from the chat", () => {
		render(<IntroChat />);
		noteIntroChatHighlightClicked("add-project");
		expect(JSON.parse(window.localStorage.getItem("ao.guidedTour") ?? "null")).toMatchObject({ entry: "chat" });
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
		expect(sent("ao.onboarding.chat_problem_picked")).toEqual([{ typed_length_bucket: "21_80" }]);
		// Once the session is listed, the page is its real chat.
		workspaces.data = [{ id: "standalone", kind: "standalone", name: "Scratchpad", path: "", sessions: [{ id: "ao-9" }] }];
		view.rerender(<IntroChat />);
		expect(screen.getByTestId("session-chat").dataset.session).toBe("ao-9");
		// The agent points at the app itself when it suggests starting.
		expect(highlight).not.toHaveBeenCalled();
	});

	it("writes no reply of its own when the agent cannot start: the question goes back into the chat box", async () => {
		vi.mocked(apiClient.POST).mockResolvedValue({ data: undefined, error: { error: { code: "AGENT_NOT_READY" } } } as never);
		render(<IntroChat />);
		fireEvent.click(screen.getByRole("button", { name: "Send typed" }));
		await vi.waitFor(() => expect(sent("ao.onboarding.chat_reply_failed")).toEqual([expect.objectContaining({ error_code: "SPAWN_FAILED", harness: "claude-code" })]));
		expect(readChatSessionDraft({ sessionId: "intro-chat", incarnation: "intro-chat" }).composer.text).toBe("what does this do with my repo?");
		expect(screen.queryByText(EXPLORING)).toBeNull();
		expect(getIntroChat().starting).toBeUndefined();
		expect(await pointedAt()).toEqual([]);
		expect(apiClient.GET).not.toHaveBeenCalled();
	});

	it.each(["SESSION_MODE_UNSUPPORTED", "CHAT_DRIVER_UNAVAILABLE", "CHAT_DRIVER_INCOMPATIBLE"])("ends the chat and opens Add Project on %s", async (code) => {
		errorCode.value = code;
		vi.mocked(apiClient.POST).mockResolvedValue({ data: undefined, error: { error: {} } } as never);
		render(<IntroChat />);
		fireEvent.click(screen.getByRole("button", { name: "Send typed" }));
		await vi.waitFor(() => expect(getIntroChat().open).toBe(false));
		expect(useUiStore.getState().createProjectNonce).toBe(1);
		expect(abandoned()).toEqual([expect.objectContaining({ step: "intro_chat" })]);
	});

	it("keeps the chat and question when the agent needs sign-in", async () => {
		errorCode.value = "CHAT_AUTH_REQUIRED";
		vi.mocked(apiClient.POST).mockResolvedValue({ data: undefined, error: { error: {} } } as never);
		render(<IntroChat />);
		fireEvent.click(screen.getByRole("button", { name: "Send typed" }));
		await vi.waitFor(() => expect(getIntroChat().starting).toBeUndefined());
		expect(getIntroChat().open).toBe(true);
		expect(readChatSessionDraft({ sessionId: "intro-chat", incarnation: "intro-chat" }).composer.text).toBe("what does this do with my repo?");
		expect(useUiStore.getState().globalToast).toMatchObject({ tone: "error" });
		expect(useUiStore.getState().createProjectNonce).toBe(0);
		expect(abandoned()).toEqual([]);
	});

	it("reuses an unanswered start request id after Home remounts", async () => {
		vi.mocked(apiClient.POST).mockRejectedValueOnce(new Error("network")).mockResolvedValue({ data: { session: { id: "ao-9" } }, error: undefined } as never);
		const view = render(<IntroChat />);
		fireEvent.click(screen.getByRole("button", { name: "Send typed" }));
		await vi.waitFor(() => expect(getIntroChat().starting).toBeUndefined());
		view.unmount();
		render(<IntroChat />);
		fireEvent.click(screen.getByRole("button", { name: "Send typed" }));
		await vi.waitFor(() => expect(getIntroChat().sessionId).toBe("ao-9"));
		const ids = vi.mocked(apiClient.POST).mock.calls.map((call) => (call[1] as unknown as { body: { clientRequestId: string } }).body.clientRequestId);
		expect(ids[0]).toBeTruthy();
		expect(ids[1]).toBe(ids[0]);
	});

	it("counts tracked follow-ups once when a later snapshot confirms acceptance", () => {
		updateIntroChat({ sessionId: "ao-9", messagesSent: 1 });
		trackIntroChatFollowUp("ao-9", "pending");
		trackIntroChatFollowUp("ao-9", "refused");
		const accepted = new Set(["untracked", "pending"]);
		reconcileIntroChatFollowUps("other", accepted);
		expect(sent("ao.onboarding.chat_message_sent")).toEqual([]);
		reconcileIntroChatFollowUps("ao-9", accepted);
		trackIntroChatFollowUp("ao-9", "pending");
		reconcileIntroChatFollowUps("ao-9", accepted);
		expect(sent("ao.onboarding.chat_message_sent")).toEqual([{ message_index: 2 }]);
	});

	it("excludes pending and opted-out follow-ups from the next analytics index", () => {
		updateIntroChat({ sessionId: "ao-9", messagesSent: 1 });
		trackIntroChatFollowUp("ao-9", "before");
		setAnalyticsOptedOut(true);
		trackIntroChatFollowUp("ao-9", "during");
		setAnalyticsOptedOut(false);
		trackIntroChatFollowUp("ao-9", "after");
		reconcileIntroChatFollowUps("ao-9", new Set(["before", "during", "after"]));
		expect(sent("ao.onboarding.chat_message_sent")).toEqual([{ message_index: 2 }]);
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
