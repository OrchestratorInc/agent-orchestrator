import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudCpClientEvent, CloudCpSessionLive, CloudCpSessionViewer } from "../../lib/cloud-cp";
import { cloudAttachmentReference } from "../../lib/cloud-attachments";
import type { ComposerLeaseState } from "../../hooks/useComposerLease";
import type { WorkspaceSession } from "../../types/workspace";
import { CLOUD_SETTINGS_SHARE_RETRY_MS, CloudSessionChatSurface, fromSessionChatSettings, toSessionChatSettings, toSnapshot } from "./CloudSessionChatSurface";
import { RemoteDraft, SharedComposerNotice } from "./SharedComposerNotice";

const mocks = vi.hoisted(() => ({
	live: undefined as CloudCpSessionLive | undefined,
	listChatEvents: vi.fn(),
	sendSessionMessage: vi.fn(),
	steerTurn: vi.fn(),
	steerQueuedMessage: vi.fn(),
	features: [] as string[],
	listChatModels: vi.fn(),
	listUserAgentModels: vi.fn(),
	resumeSession: vi.fn(),
	acquireComposer: vi.fn(),
	renewComposer: vi.fn(),
	releaseComposer: vi.fn(),
	requestComposerTurn: vi.fn(),
	leaveComposerQueue: vi.fn(),
	takeOverComposer: vi.fn(),
	setSessionChatSettings: vi.fn(),
	chatProps: vi.fn(),
}));
vi.mock("../../hooks/useCloudCp", () => ({
	useCloudCp: () => ({ ready: true, client: mocks, userId: "user-me", baseUrl: "https://cp.test" }),
}));
vi.mock("../../hooks/useCloudOffering", async (original) => {
	const actual = await original<typeof import("../../hooks/useCloudOffering")>();
	return { ...actual, useCloudOffering: (...args: Parameters<typeof actual.useCloudOffering>) => {
		const offering = actual.useCloudOffering(...args);
		return { ...offering, features: [...offering.features, ...mocks.features] };
	} };
});
vi.mock("../../hooks/useCloudSessionLive", () => ({
	useCloudSessionLive: () => mocks.live,
}));
vi.mock("./ChatWorkspace", () => ({
	ChatWorkspace: (props: unknown) => {
		mocks.chatProps(props);
		return <div data-testid="cloud-chat" />;
	},
}));

const session = {
	id: "session-1",
	workspaceId: "project-1",
	workspaceName: "project",
	title: "Cloud session",
	provider: "codex",
	kind: "worker",
	mode: "chat",
	status: "working",
	updatedAt: "2026-10-22T00:00:00Z",
	prs: [],
	cloud: { orgId: "org-1", permissionMode: "standard" },
} satisfies WorkspaceSession;

const me = { userId: "user-me", name: "Me", role: "member" as const };
const alice = { userId: "user-alice", name: "Alice", role: "editor" as const };

function liveState(
	composer: Partial<CloudCpSessionLive["composer"]> = {}, viewers: CloudCpSessionViewer[] = [me, alice], canTakeOver = false, you = "user-me",
	chatSettings: CloudCpSessionLive["chatSettings"] = {}, canConfigure = canTakeOver,
): CloudCpSessionLive {
	return { type: "session.live", viewers, composer: { holder: null, epoch: 0, waitlist: [], ...composer }, canTakeOver, you, chatSettings, canConfigure };
}

function renderSurface(shown: WorkspaceSession = session) {
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
	return { queryClient, ...render(
		<QueryClientProvider client={queryClient}>
			<CloudSessionChatSurface session={shown} />
		</QueryClientProvider>,
	) };
}

const lastProps = () => mocks.chatProps.mock.lastCall?.[0] as {
	onSend: (text: string, attachments: unknown[], clientMessageId: string) => Promise<unknown>;
	onSteer?: (text: string, attachments: undefined, clientMessageId: string) => Promise<{ queuedTurnId?: string }>;
	onPromoteQueuedTurn?: (turnId: string) => Promise<unknown>;
	onComposerInput?: (text: string) => void;
	composerLockedPlaceholder?: string;
	composerNotice?: unknown;
};

describe("shared session chat", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		localStorage.clear();
		mocks.live = undefined;
		mocks.features = [];
		mocks.listChatEvents.mockResolvedValue({ events: [], hasMore: false, nextAfter: 0 });
		mocks.listChatModels.mockResolvedValue({ models: [] });
		mocks.resumeSession.mockResolvedValue(undefined);
		mocks.sendSessionMessage.mockResolvedValue({ event: {} });
	});

	it("names the author of another participant's prompt, never the viewer's own or an automation's", () => {
		const event = (sequence: number, payload: Record<string, unknown>): CloudCpClientEvent => ({
			sessionId: session.id, sequence, type: "chat.user_message", payload, createdAt: "2026-10-22T00:00:00Z",
		});
		const items = toSnapshot(session, [
			event(1, { text: "from alice", authorUserId: "user-alice", authorName: "Alice" }),
			event(2, { text: "from me", authorUserId: "user-me", authorName: "Me" }),
			event(3, { text: "report", origin: "automation", senderLabel: "CI", authorUserId: "user-alice", authorName: "Alice" }),
			event(4, { text: "old message" }),
		], "user-me").items;
		expect(items.map((item) => (item as { authorName?: string }).authorName)).toEqual(["Alice", undefined, undefined, undefined]);
		// Without a known viewer nothing is attributed.
		expect((toSnapshot(session, [event(1, { text: "x", authorUserId: "user-alice", authorName: "Alice" })]).items[0] as { authorName?: string }).authorName).toBeUndefined();
	});

	it("sends as before, with no grant, while nobody else is in the session", async () => {
		mocks.live = liveState({}, [me]);
		renderSurface();
		await waitFor(() => expect(lastProps()).toBeDefined());
		lastProps().onComposerInput?.("hello");
		await lastProps().onSend("hello", [], "m-1");
		expect(mocks.acquireComposer).not.toHaveBeenCalled();
		expect(mocks.sendSessionMessage).toHaveBeenLastCalledWith("org-1", session.id, expect.not.objectContaining({ composerEpoch: expect.anything() }), { idempotencyKey: "m-1" });
		expect(lastProps().composerLockedPlaceholder).toBeUndefined();
	});

	it("sends with the held grant in a shared session", async () => {
		mocks.live = liveState({ holder: { userId: "user-me", name: "Me" }, epoch: 12 });
		renderSurface();
		await waitFor(() => expect(lastProps()).toBeDefined());
		await lastProps().onSend("go", [], "m-2");
		expect(mocks.sendSessionMessage).toHaveBeenLastCalledWith("org-1", session.id, expect.objectContaining({ text: "go", composerEpoch: 12 }), { idempotencyKey: "m-2" });
	});

	it("steers files with the grant that sent them once the send handed it to the next in line", async () => {
		const event = (sequence: number, type: string, payload: Record<string, unknown>): CloudCpClientEvent => ({
			sessionId: session.id, sequence, type, payload, createdAt: new Date().toISOString(),
		});
		mocks.features = ["queued-steer", "queued-steer-attachments"];
		mocks.live = liveState({ holder: { userId: "user-me", name: "Me" }, epoch: 12, waitlist: [{ userId: "user-alice", name: "Alice" }] });
		mocks.listChatEvents.mockResolvedValue({ events: [
			event(1, "chat.user_message", { text: "long job", turnId: "turn-run" }),
			event(2, "chat.turn_started", { turnId: "turn-run", attempt: 1 }),
			event(3, "chat.turn_capabilities", { turnId: "turn-run", attempt: 1, steering: true }),
		], hasMore: false, nextAfter: 3 });
		mocks.sendSessionMessage.mockResolvedValue({ event: event(9, "chat.user_message", { turnId: "turn-files" }) });
		mocks.steerQueuedMessage.mockRejectedValue(new Error("stop here"));
		const view = renderSurface();
		await waitFor(() => expect(lastProps().onSteer).toBeDefined());
		const text = `look\n\nAttached files (read these files in the workspace):\n- ${cloudAttachmentReference({ id: "file-1", fileName: "shot.png" })}`;
		const { queuedTurnId } = await act(() => lastProps().onSteer!(text, undefined, "m-3"));
		mocks.live = liveState({ holder: { userId: "user-alice", name: "Alice" }, epoch: 13 });
		view.rerender(<QueryClientProvider client={view.queryClient}><CloudSessionChatSurface session={session} /></QueryClientProvider>);
		await act(() => lastProps().onPromoteQueuedTurn!(queuedTurnId!).catch(() => undefined));
		expect(mocks.steerQueuedMessage).toHaveBeenLastCalledWith("org-1", session.id, "turn-files", { composerEpoch: 12 }, { idempotencyKey: expect.any(String) });
		await act(() => lastProps().onPromoteQueuedTurn!("turn-files").catch(() => undefined));
		expect(mocks.steerQueuedMessage).toHaveBeenLastCalledWith("org-1", session.id, "turn-files", {}, { idempotencyKey: expect.any(String) });
	});

	it("locks the chat box while someone else is writing to the agent", async () => {
		mocks.live = liveState({ holder: { userId: "user-alice", name: "Alice" }, epoch: 3 });
		renderSurface();
		await waitFor(() => expect(lastProps()?.composerLockedPlaceholder).toBe(""));
	});

	it("trusts the server's word on who this person is over the account the app remembers", async () => {
		// The app remembers user-me, but the stream is signed in as Alice:
		// Alice's own prompt is not labelled, and her lease does not lock her out.
		mocks.listChatEvents.mockResolvedValue({
			events: [
				{ sessionId: session.id, sequence: 1, type: "chat.user_message", payload: { text: "mine", authorUserId: "user-alice", authorName: "Alice" }, createdAt: "2026-10-22T00:00:00Z" },
				{ sessionId: session.id, sequence: 2, type: "chat.user_message", payload: { text: "theirs", authorUserId: "user-me", authorName: "Me" }, createdAt: "2026-10-22T00:00:01Z" },
			],
			hasMore: false, nextAfter: 2,
		});
		mocks.live = liveState({ holder: { userId: "user-alice", name: "Alice" }, epoch: 5 }, [me, alice], false, "user-alice");
		renderSurface();
		await waitFor(() => {
			const items = (mocks.chatProps.mock.lastCall?.[0] as { snapshot: { items: Array<{ text?: string; authorName?: string }> } }).snapshot.items;
			expect(items.map((item) => item.authorName)).toEqual([undefined, "Me"]);
		});
		expect(lastProps().composerLockedPlaceholder).toBeUndefined();
	});

	it("shows a guest the owner's model and settings, read-only", async () => {
		mocks.live = liveState({}, [me, alice], false, "user-me", { model: "opus", reasoningEffort: "high", mode: "read-only" }, false);
		localStorage.setItem(`cloud-chat-settings:org-1:${session.id}:codex`, JSON.stringify({ model: "guest-pick" }));
		renderSurface();
		await waitFor(() => expect(lastProps()).toBeDefined());
		const props = mocks.chatProps.mock.lastCall?.[0] as { settingsLocked?: boolean; snapshot: { settings?: { model?: string; reasoningEffort?: string; executionMode?: string } }; onChooseSettings: (next: object, picked?: string) => void };
		expect(props.settingsLocked).toBe(true);
		expect(props.snapshot.settings).toMatchObject({ model: "opus", reasoningEffort: "high", executionMode: "plan" });
		props.onChooseSettings({ model: "haiku" }, "model");
		expect(mocks.setSessionChatSettings).not.toHaveBeenCalled();
	});

	it("sends a guest's message with the owner's settings as they are now, and a member's own while there are none", async () => {
		localStorage.setItem(`cloud-chat-settings:org-1:${session.id}:codex`, JSON.stringify({ model: "own-pick" }));
		mocks.live = liveState({}, [me, alice], false, "user-me", { model: "opus" }, false);
		const { queryClient, rerender } = renderSurface();
		await waitFor(() => expect(lastProps()).toBeDefined());
		const sentUnder = async (settings: CloudCpSessionLive["chatSettings"], id: string) => {
			mocks.live = liveState({}, [me, alice], false, "user-me", settings, false);
			rerender(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={session} /></QueryClientProvider>);
			await act(async () => { await lastProps().onSend("go", [], id); });
			const { model, mode } = mocks.sendSessionMessage.mock.lastCall?.[2] as { model?: string; mode?: string };
			return { model, mode };
		};
		expect(await sentUnder({ model: "sonnet", mode: "read-only" }, "m-plan")).toEqual({ model: "sonnet", mode: "read-only" });
		expect(await sentUnder({ model: "sonnet" }, "m-agent")).toEqual({ model: "sonnet", mode: "standard" });
		expect(await sentUnder({}, "m-none")).toEqual({ model: "own-pick", mode: "standard" });
	});

	it("makes the owner's choice the session's, on opening it and on every change", async () => {
		localStorage.setItem(`cloud-chat-settings:org-1:${session.id}:codex`, JSON.stringify({ model: "sonnet", reasoningEffort: "medium" }));
		mocks.setSessionChatSettings.mockResolvedValue({ chatSettings: {} });
		mocks.live = liveState({}, [me, alice], true, "user-me", {}, true);
		renderSurface();
		await waitFor(() => expect(mocks.setSessionChatSettings).toHaveBeenCalledWith("org-1", session.id, { model: "sonnet", reasoningEffort: "medium" }));
		const props = mocks.chatProps.mock.lastCall?.[0] as { settingsLocked?: boolean; onChooseSettings: (next: object, picked?: string) => void };
		expect(props.settingsLocked).toBe(false);
		props.onChooseSettings({ model: "opus", reasoningEffort: "high" }, "model");
		await waitFor(() => expect(mocks.setSessionChatSettings).toHaveBeenLastCalledWith("org-1", session.id, { model: "opus", reasoningEffort: "high" }));
	});

	it("leaves the settings an agent switch cleared alone while the session list still shows the old agent", async () => {
		const pick = { model: "gemini-4-neon-high", reasoningEffort: "high" };
		localStorage.setItem(`cloud-chat-settings:org-1:${session.id}:agy`, JSON.stringify(pick));
		localStorage.setItem(`cloud-chat-settings:org-1:${session.id}:claude-code`, JSON.stringify({ model: "claude-opus-5-6", reasoningEffort: "high" }));
		mocks.setSessionChatSettings.mockResolvedValue({ chatSettings: {} });
		mocks.live = liveState({}, [me], true, "user-me", pick, true);
		const { queryClient, rerender } = renderSurface({ ...session, provider: "agy" });
		const show = (provider: WorkspaceSession["provider"]) => rerender(
			<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...session, provider }} /></QueryClientProvider>,
		);
		await waitFor(() => expect(lastProps()).toBeDefined());
		mocks.live = liveState({}, [me], true, "user-me", {}, true);
		show("agy");
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
		expect(mocks.setSessionChatSettings).not.toHaveBeenCalled();
		show("claude-code");
		await waitFor(() => expect(mocks.setSessionChatSettings).toHaveBeenCalledWith("org-1", session.id, { model: "claude-opus-5-6", reasoningEffort: "high" }));
		expect(mocks.setSessionChatSettings).toHaveBeenCalledTimes(1);
	});

	it("shares and sends no model of an agent the session has already left, and stays in Plan", async () => {
		localStorage.setItem(`cloud-chat-settings:org-1:${session.id}:agy`, JSON.stringify({ model: "gemini-4-neon-high", reasoningEffort: "high", executionMode: "plan" }));
		mocks.setSessionChatSettings.mockResolvedValue({ chatSettings: {} });
		mocks.listChatEvents.mockResolvedValue({ events: [
			{ sessionId: session.id, sequence: 1, type: "chat.agent_switched", payload: { sourceHarness: "agy", targetHarness: "claude-code" }, createdAt: "2026-12-24T00:00:00Z" },
		], hasMore: false, nextAfter: 1 });
		mocks.live = liveState({}, [me], true, "user-me", { model: "claude-opus-5-6" }, true);
		renderSurface({ ...session, provider: "agy" });
		await waitFor(() => expect((mocks.chatProps.mock.lastCall?.[0] as { snapshot: { items: unknown[] } }).snapshot.items).toHaveLength(1));
		(mocks.chatProps.mock.lastCall?.[0] as { onChooseSettings: (next: object, picked?: string) => void }).onChooseSettings({ model: "gemini-4-hydrogen-high", executionMode: "plan" }, "model");
		await act(async () => { await lastProps().onSend("go", [], "m-left"); });
		expect(mocks.sendSessionMessage.mock.lastCall?.[2]).toMatchObject({ text: "go", mode: "read-only" });
		expect(mocks.sendSessionMessage.mock.lastCall?.[2]).not.toHaveProperty("model");
		expect(mocks.setSessionChatSettings).not.toHaveBeenCalled();
	});

	it("waits for the history before sharing a choice the agent may have left behind", async () => {
		localStorage.setItem(`cloud-chat-settings:org-1:${session.id}:agy`, JSON.stringify({ model: "gemini-4-neon-high" }));
		mocks.setSessionChatSettings.mockResolvedValue({ chatSettings: {} });
		let answer: (value: unknown) => void = () => {};
		mocks.listChatEvents.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
		mocks.live = liveState({}, [me], true, "user-me", {}, true);
		renderSurface({ ...session, provider: "agy" });
		await waitFor(() => expect(mocks.listChatEvents).toHaveBeenCalled());
		await act(async () => answer({ events: [
			{ sessionId: session.id, sequence: 1, type: "chat.agent_switched", payload: { sourceHarness: "agy", targetHarness: "claude-code" }, createdAt: "2026-12-24T00:00:00Z" },
		], hasMore: false, nextAfter: 1 }));
		await waitFor(() => expect((mocks.chatProps.mock.lastCall?.[0] as { snapshot: { items: unknown[] } }).snapshot.items).toHaveLength(1));
		expect(mocks.setSessionChatSettings).not.toHaveBeenCalled();
	});

	it("shares and sends the new agent's picks when the session list shows it before the history does", async () => {
		localStorage.setItem(`cloud-chat-settings:org-1:${session.id}:claude-code`, JSON.stringify({ model: "my-gateway/custom-model" }));
		mocks.setSessionChatSettings.mockResolvedValue({ chatSettings: {} });
		mocks.listChatEvents.mockResolvedValue({ events: [
			{ sessionId: session.id, sequence: 1, type: "chat.agent_switched", payload: { sourceHarness: "claude-code", targetHarness: "agy" }, createdAt: "2026-12-24T00:00:00Z" },
		], hasMore: false, nextAfter: 1 });
		mocks.live = liveState({}, [me], true, "user-me", { model: "claude-opus-5-6" }, true);
		const { queryClient, rerender } = renderSurface({ ...session, provider: "agy" });
		await waitFor(() => expect((mocks.chatProps.mock.lastCall?.[0] as { snapshot: { items: unknown[] } }).snapshot.items).toHaveLength(1));
		rerender(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...session, provider: "claude-code" }} /></QueryClientProvider>);
		await act(async () => { await lastProps().onSend("go", [], "m-ahead"); });
		expect(mocks.sendSessionMessage.mock.lastCall?.[2]).toMatchObject({ text: "go", model: "my-gateway/custom-model" });
		act(() => (mocks.chatProps.mock.lastCall?.[0] as { onChooseSettings: (next: object, picked?: string) => void }).onChooseSettings({ model: "sonnet" }, "model"));
		await waitFor(() => expect(mocks.setSessionChatSettings).toHaveBeenCalledWith("org-1", session.id, { model: "sonnet" }));
	});

	it.each([
		["history catches up with the session list", "claude-code", { model: "opus", fastMode: true }],
		["the session list shows the agent was left", "agy", undefined],
	] as const)("holds a model and Fast mode chosen while the two disagree until %s", async (_, agent, shared) => {
		const switched = (sequence: number, sourceHarness: string, targetHarness: string): CloudCpClientEvent => (
			{ sessionId: session.id, sequence, type: "chat.agent_switched", payload: { sourceHarness, targetHarness }, createdAt: "2026-12-24T00:00:00Z" });
		const left = switched(1, "claude-code", "agy");
		mocks.setSessionChatSettings.mockResolvedValue({ chatSettings: {} });
		mocks.listChatEvents.mockResolvedValue({ events: [left], hasMore: false, nextAfter: 1 });
		mocks.listUserAgentModels.mockResolvedValue({ models: [
			{ id: "sonnet", displayName: "Sonnet", default: true },
			{ id: "opus", displayName: "Opus", supportsFast: true },
		] });
		mocks.live = liveState({}, [me], true, "user-me", { model: "sonnet" }, true);
		const { queryClient, rerender } = renderSurface({ ...session, provider: "claude-code" });
		const props = () => mocks.chatProps.mock.lastCall?.[0] as {
			snapshot: { items: unknown[] }; configOptions?: { id: string }[];
			onChooseSettings: (next: object, picked?: string) => void; onChooseConfigOption: (id: string, choice: { enabled: boolean }) => void;
		};
		await waitFor(() => expect(props().snapshot.items).toHaveLength(1));
		let answer: (value: unknown) => void = () => {};
		mocks.listChatEvents.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
		act(() => props().onChooseSettings({ model: "opus" }, "model"));
		await waitFor(() => expect(props().configOptions?.some((option) => option.id === "fast")).toBe(true));
		act(() => props().onChooseConfigOption("fast", { enabled: true }));
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
		expect(mocks.setSessionChatSettings).not.toHaveBeenCalled();
		await act(async () => answer({ events: agent === "claude-code" ? [switched(2, "agy", "claude-code")] : [], hasMore: false, nextAfter: 2 }));
		if (agent !== "claude-code") rerender(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...session, provider: agent }} /></QueryClientProvider>);
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
		expect(mocks.setSessionChatSettings.mock.calls).toEqual(shared ? [["org-1", session.id, shared]] : []);
	});

	it.each([
		["leaves a newer choice from another window alone", [{ model: "sonnet", mode: "read-only" as const }], []],
		["leaves a newer choice alone that went back to the first one", [{ model: "haiku" }, { model: "gemini-4-neon-high" }], []],
		["is saved once the old agent's settings are cleared", [{ modelConnectionId: null } as object], [["org-1", session.id, { model: "opus" }]]],
	])("a held choice %s", async (_, meanwhile, shared) => {
		const switched = (sequence: number, sourceHarness: string, targetHarness: string): CloudCpClientEvent => (
			{ sessionId: session.id, sequence, type: "chat.agent_switched", payload: { sourceHarness, targetHarness }, createdAt: "2026-12-24T00:00:00Z" });
		const left = switched(1, "claude-code", "agy");
		mocks.setSessionChatSettings.mockResolvedValue({ chatSettings: {} });
		mocks.listChatEvents.mockResolvedValue({ events: [left], hasMore: false, nextAfter: 1 });
		mocks.live = liveState({}, [me], true, "user-me", { model: "gemini-4-neon-high" }, true);
		const { queryClient, rerender } = renderSurface({ ...session, provider: "claude-code" });
		await waitFor(() => expect((mocks.chatProps.mock.lastCall?.[0] as { snapshot: { items: unknown[] } }).snapshot.items).toHaveLength(1));
		mocks.listChatEvents.mockReturnValue(new Promise(() => {}));
		await act(async () => (mocks.chatProps.mock.lastCall?.[0] as { onChooseSettings: (next: object, picked?: string) => void }).onChooseSettings({ model: "opus" }, "model"));
		for (const settings of meanwhile) {
			mocks.live = liveState({}, [me], true, "user-me", settings, true);
			rerender(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...session, provider: "claude-code" }} /></QueryClientProvider>);
			await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
		}
		expect(mocks.setSessionChatSettings).not.toHaveBeenCalled();
		act(() => { queryClient.setQueryData(["cloud-chat-events", "org-1", session.id], [left, switched(2, "agy", "claude-code")]); });
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
		expect(mocks.setSessionChatSettings.mock.calls).toEqual(shared);
	});

	it("drops a choice for an agent already left, though the session comes back to it before the list showed it gone", async () => {
		const switched = (sequence: number, sourceHarness: string, targetHarness: string): CloudCpClientEvent => (
			{ sessionId: session.id, sequence, type: "chat.agent_switched", payload: { sourceHarness, targetHarness }, createdAt: "2026-12-24T00:00:00Z" });
		const left = switched(1, "claude-code", "agy");
		mocks.setSessionChatSettings.mockResolvedValue({ chatSettings: {} });
		mocks.listChatEvents.mockResolvedValue({ events: [left], hasMore: false, nextAfter: 1 });
		mocks.live = liveState({}, [me], true, "user-me", { model: "gemini-4-neon-high" }, true);
		const { queryClient } = renderSurface({ ...session, provider: "claude-code" });
		await waitFor(() => expect((mocks.chatProps.mock.lastCall?.[0] as { snapshot: { items: unknown[] } }).snapshot.items).toHaveLength(1));
		mocks.listChatEvents.mockResolvedValue({ events: [], hasMore: false, nextAfter: 1 });
		await act(async () => (mocks.chatProps.mock.lastCall?.[0] as { onChooseSettings: (next: object, picked?: string) => void }).onChooseSettings({ model: "opus" }, "model"));
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
		act(() => { queryClient.setQueryData(["cloud-chat-events", "org-1", session.id], [left, switched(2, "agy", "claude-code")]); });
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
		expect(mocks.setSessionChatSettings).not.toHaveBeenCalled();
	});

	it("shares an agent's saved choice again only once the history shows the session came back to it", async () => {
		const switched = (sequence: number, sourceHarness: string, targetHarness: string): CloudCpClientEvent => (
			{ sessionId: session.id, sequence, type: "chat.agent_switched", payload: { sourceHarness, targetHarness }, createdAt: "2026-12-24T00:00:00Z" });
		localStorage.setItem(`cloud-chat-settings:org-1:${session.id}:agy`, JSON.stringify({ model: "gemini-4-neon-high" }));
		localStorage.setItem(`cloud-chat-settings:org-1:${session.id}:claude-code`, JSON.stringify({ model: "opus" }));
		mocks.setSessionChatSettings.mockResolvedValue({ chatSettings: {} });
		mocks.live = liveState({}, [me], true, "user-me", {}, true);
		const { queryClient, rerender } = renderSurface({ ...session, provider: "agy" });
		const show = (provider: WorkspaceSession["provider"]) => rerender(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...session, provider }} /></QueryClientProvider>);
		const history = (...events: CloudCpClientEvent[]) => act(() => { queryClient.setQueryData(["cloud-chat-events", "org-1", session.id], events); });
		await waitFor(() => expect(mocks.setSessionChatSettings).toHaveBeenCalledTimes(1));
		history(switched(1, "agy", "claude-code"));
		show("claude-code");
		await waitFor(() => expect(mocks.setSessionChatSettings).toHaveBeenCalledTimes(2));
		show("agy");
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
		expect(mocks.setSessionChatSettings).toHaveBeenCalledTimes(2);
		history(switched(1, "agy", "claude-code"), switched(2, "claude-code", "agy"));
		await waitFor(() => expect(mocks.setSessionChatSettings.mock.calls.map(([, , shared]) => shared)).toEqual([
			{ model: "gemini-4-neon-high" }, { model: "opus" }, { model: "gemini-4-neon-high" },
		]));
	});

	it("does not share an agent's choice again from a stale session list after a held choice for it was saved", async () => {
		const switched = (sequence: number, sourceHarness: string, targetHarness: string): CloudCpClientEvent => (
			{ sessionId: session.id, sequence, type: "chat.agent_switched", payload: { sourceHarness, targetHarness }, createdAt: "2026-12-24T00:00:00Z" });
		const events = [switched(1, "claude-code", "agy"), switched(2, "agy", "claude-code"), switched(3, "claude-code", "agy")];
		mocks.setSessionChatSettings.mockResolvedValue({ chatSettings: {} });
		mocks.listChatEvents.mockResolvedValue({ events: events.slice(0, 1), hasMore: false, nextAfter: 1 });
		mocks.live = liveState({}, [me], true, "user-me", {}, true);
		const { queryClient, rerender } = renderSurface({ ...session, provider: "claude-code" });
		const show = (provider: WorkspaceSession["provider"]) => rerender(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...session, provider }} /></QueryClientProvider>);
		await waitFor(() => expect((mocks.chatProps.mock.lastCall?.[0] as { snapshot: { items: unknown[] } }).snapshot.items).toHaveLength(1));
		mocks.listChatEvents.mockResolvedValue({ events: events.slice(1, 2), hasMore: false, nextAfter: 2 });
		await act(async () => (mocks.chatProps.mock.lastCall?.[0] as { onChooseSettings: (next: object, picked?: string) => void }).onChooseSettings({ model: "opus" }, "model"));
		await waitFor(() => expect(mocks.setSessionChatSettings.mock.calls).toEqual([["org-1", session.id, { model: "opus" }]]));
		act(() => { queryClient.setQueryData(["cloud-chat-events", "org-1", session.id], events); });
		show("agy");
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
		show("claude-code");
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
		expect(mocks.setSessionChatSettings).toHaveBeenCalledTimes(1);
	});

	it("neither sends nor shares the old agent's model while cached history already says it was left", async () => {
		localStorage.setItem(`cloud-chat-settings:org-1:${session.id}:agy`, JSON.stringify({ model: "gemini-4-neon-high", executionMode: "plan" }));
		mocks.setSessionChatSettings.mockResolvedValue({ chatSettings: {} });
		mocks.listChatEvents.mockReturnValue(new Promise(() => {}));
		mocks.live = liveState({}, [me], true, "user-me", { model: "claude-opus-5-6" }, true);
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		queryClient.setQueryData(["cloud-chat-events", "org-1", session.id], [
			{ sessionId: session.id, sequence: 1, type: "chat.agent_switched", payload: { sourceHarness: "agy", targetHarness: "claude-code" }, createdAt: "2026-12-24T00:00:00Z" },
		]);
		render(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...session, provider: "agy" }} /></QueryClientProvider>);
		await waitFor(() => expect((mocks.chatProps.mock.lastCall?.[0] as { snapshot: { items: unknown[] } }).snapshot.items).toHaveLength(1));
		act(() => (mocks.chatProps.mock.lastCall?.[0] as { onChooseSettings: (next: object, picked?: string) => void }).onChooseSettings({ model: "gemini-4-hydrogen-high" }, "model"));
		await act(async () => { await lastProps().onSend("go", [], "m-cached"); });
		expect(mocks.sendSessionMessage.mock.lastCall?.[2]).toMatchObject({ text: "go", mode: "read-only" });
		expect(mocks.sendSessionMessage.mock.lastCall?.[2]).not.toHaveProperty("model");
		expect(mocks.setSessionChatSettings).not.toHaveBeenCalled();
	});

	it("shares the new agent's saved choice when the old agent's settings, and a late pick for it, clear only after the switch shows", async () => {
		const pick = { model: "gemini-4-neon-high" };
		localStorage.setItem(`cloud-chat-settings:org-1:${session.id}:claude-code`, JSON.stringify({ model: "claude-opus-5-6", executionMode: "plan" }));
		mocks.setSessionChatSettings.mockResolvedValue({ chatSettings: {} });
		mocks.live = liveState({}, [me], true, "user-me", pick, true);
		const { queryClient, rerender } = renderSurface({ ...session, provider: "agy" });
		const show = () => rerender(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...session, provider: "claude-code" }} /></QueryClientProvider>);
		await waitFor(() => expect(mocks.listChatEvents).toHaveBeenCalled());
		const late = { model: "gemini-4-carbon-high" };
		act(() => (mocks.chatProps.mock.lastCall?.[0] as { onChooseSettings: (next: object, picked?: string) => void }).onChooseSettings(late, "model"));
		await waitFor(() => expect(mocks.setSessionChatSettings).toHaveBeenCalledWith("org-1", session.id, late));
		mocks.setSessionChatSettings.mockClear();
		act(() => { queryClient.setQueryData(["cloud-chat-events", "org-1", session.id], [
			{ sessionId: session.id, sequence: 1, type: "chat.agent_switched", payload: { sourceHarness: "agy", targetHarness: "claude-code" }, createdAt: "2026-12-24T00:00:00Z" },
		]); });
		show();
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
		mocks.live = liveState({}, [me], true, "user-me", late, true);
		show();
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
		expect(mocks.setSessionChatSettings).not.toHaveBeenCalled();
		mocks.live = liveState({}, [me], true, "user-me", {}, true);
		show();
		await waitFor(() => expect(mocks.setSessionChatSettings.mock.calls).toEqual([["org-1", session.id, { model: "claude-opus-5-6", mode: "read-only" }]]));
	});

	it("shares a deferred Fast choice for an agent the session list shows before the history does", async () => {
		localStorage.setItem(`cloud-chat-settings:org-1:${session.id}:claude-code`, JSON.stringify({ model: "opus", fastMode: true }));
		mocks.setSessionChatSettings.mockResolvedValue({ chatSettings: {} });
		let answer: (value: unknown) => void = () => {};
		mocks.listUserAgentModels.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
		mocks.listChatEvents.mockResolvedValue({ events: [
			{ sessionId: session.id, sequence: 1, type: "chat.agent_switched", payload: { sourceHarness: "claude-code", targetHarness: "agy" }, createdAt: "2026-12-24T00:00:00Z" },
		], hasMore: false, nextAfter: 1 });
		mocks.live = liveState({}, [me], true, "user-me", {}, true);
		const { queryClient, rerender } = renderSurface({ ...session, provider: "agy" });
		await waitFor(() => expect((mocks.chatProps.mock.lastCall?.[0] as { snapshot: { items: unknown[] } }).snapshot.items).toHaveLength(1));
		rerender(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...session, provider: "claude-code" }} /></QueryClientProvider>);
		await waitFor(() => expect(mocks.setSessionChatSettings).toHaveBeenCalledWith("org-1", session.id, { model: "opus" }));
		await act(async () => answer({ models: [{ id: "sonnet", displayName: "Sonnet", default: true }, { id: "opus", displayName: "Opus", supportsFast: true }] }));
		await waitFor(() => expect(mocks.setSessionChatSettings).toHaveBeenLastCalledWith("org-1", session.id, { model: "opus", fastMode: true }));
	});

	it("shares the saved choice once history catches up with the agent the session list shows", async () => {
		const switched = (sequence: number, sourceHarness: string, targetHarness: string): CloudCpClientEvent => (
			{ sessionId: session.id, sequence, type: "chat.agent_switched", payload: { sourceHarness, targetHarness }, createdAt: "2026-12-24T00:00:00Z" });
		const left = switched(1, "claude-code", "agy");
		localStorage.setItem(`cloud-chat-settings:org-1:${session.id}:claude-code`, JSON.stringify({ model: "claude-opus-5-6" }));
		mocks.setSessionChatSettings.mockResolvedValue({ chatSettings: {} });
		mocks.listChatEvents.mockResolvedValue({ events: [left], hasMore: false, nextAfter: 1 });
		const { queryClient, rerender } = renderSurface({ ...session, provider: "claude-code" });
		await waitFor(() => expect((mocks.chatProps.mock.lastCall?.[0] as { snapshot: { items: unknown[] } }).snapshot.items).toHaveLength(1));
		mocks.live = liveState({}, [me], true, "user-me", {}, true);
		rerender(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...session, provider: "claude-code" }} /></QueryClientProvider>);
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
		expect(mocks.setSessionChatSettings).not.toHaveBeenCalled();
		act(() => { queryClient.setQueryData(["cloud-chat-events", "org-1", session.id], [left, switched(2, "agy", "claude-code")]); });
		await waitFor(() => expect(mocks.setSessionChatSettings).toHaveBeenCalledWith("org-1", session.id, { model: "claude-opus-5-6" }));
	});

	it("shares Fast mode only on a model the session lists with it, keeping the saved choice", async () => {
		const key = `cloud-chat-settings:org-1:${session.id}:codex`;
		localStorage.setItem(key, JSON.stringify({ model: "sonnet", fastMode: true }));
		mocks.setSessionChatSettings.mockResolvedValue({ chatSettings: {} });
		mocks.live = liveState({}, [me, alice], true, "user-me", {}, true);
		renderSurface();
		await waitFor(() => expect(mocks.setSessionChatSettings).toHaveBeenCalledWith("org-1", session.id, { model: "sonnet" }));
		expect(JSON.parse(localStorage.getItem(key) ?? "{}")).toMatchObject({ fastMode: true });
	});

	it("shares Fast mode on a model the session lists with it", async () => {
		mocks.setSessionChatSettings.mockResolvedValue({ chatSettings: {} });
		mocks.listChatModels.mockResolvedValue({ models: [{ id: "opus", displayName: "Opus", default: true, supportsFast: true }], model: "opus" });
		mocks.live = liveState({}, [me, alice], true, "user-me", {}, true);
		renderSurface({ ...session, runtimeConnected: true });
		await waitFor(() => expect(mocks.listChatModels).toHaveBeenCalled());
		await waitFor(() => expect(mocks.setSessionChatSettings).toHaveBeenCalled());
		const props = mocks.chatProps.mock.lastCall?.[0] as { onChooseSettings: (next: object, picked?: string) => void };
		props.onChooseSettings({ model: "opus", fastMode: true }, "model");
		await waitFor(() => expect(mocks.setSessionChatSettings).toHaveBeenLastCalledWith("org-1", session.id, { model: "opus", fastMode: true }));
	});

	it("shares Fast mode on the model a turn runs when none is picked", async () => {
		mocks.setSessionChatSettings.mockResolvedValue({ chatSettings: {} });
		mocks.listChatEvents.mockResolvedValue({ events: [
			{ sessionId: session.id, sequence: 1, type: "chat.user_message", payload: { text: "hi", model: "opus" }, createdAt: "2026-10-22T00:00:00Z" },
		], hasMore: false, nextAfter: 1 });
		mocks.listUserAgentModels.mockResolvedValue({ models: [
			{ id: "sonnet", displayName: "Sonnet", default: true },
			{ id: "opus", displayName: "Opus", supportsFast: true },
		] });
		mocks.live = liveState({}, [me, alice], true, "user-me", {}, true);
		renderSurface({ ...session, provider: "claude-code" });
		await waitFor(() => expect(mocks.listUserAgentModels).toHaveBeenCalled());
		await waitFor(() => expect((mocks.chatProps.mock.lastCall?.[0] as { configOptions?: { id: string }[] }).configOptions?.some((option) => option.id === "fast")).toBe(true));
		const props = mocks.chatProps.mock.lastCall?.[0] as { onChooseConfigOption: (id: string, choice: { enabled: boolean }) => void };
		act(() => props.onChooseConfigOption("fast", { enabled: true }));
		await waitFor(() => expect(mocks.setSessionChatSettings).toHaveBeenLastCalledWith("org-1", session.id, { fastMode: true }));
	});

	it.each([
		["its ID", "opus"],
		["the full ID of an alias", "claude-opus-5-6"],
	])("shares a saved Fast choice once the list says the model has it, by %s", async (_, model) => {
		localStorage.setItem(`cloud-chat-settings:org-1:${session.id}:claude-code`, JSON.stringify({ model, fastMode: true }));
		mocks.setSessionChatSettings.mockResolvedValue({ chatSettings: {} });
		let answer: (value: unknown) => void = () => {};
		mocks.listUserAgentModels.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
		mocks.live = liveState({}, [me, alice], true, "user-me", {}, true);
		renderSurface({ ...session, provider: "claude-code" });
		await waitFor(() => expect(mocks.setSessionChatSettings).toHaveBeenCalledWith("org-1", session.id, { model }));
		await act(async () => answer({ models: [
			{ id: "sonnet", displayName: "Sonnet", description: "Sonnet 5.6 · Everyday tasks", default: true },
			{ id: "opus", displayName: "Opus", description: "Opus 5.6 · Most capable", supportsFast: true },
		] }));
		await waitFor(() => expect(mocks.setSessionChatSettings).toHaveBeenLastCalledWith("org-1", session.id, { model, fastMode: true }));
		expect(mocks.setSessionChatSettings).toHaveBeenCalledTimes(2);
		const props = mocks.chatProps.mock.lastCall?.[0] as { onChooseConfigOption: (id: string, choice: { enabled: boolean }) => void };
		act(() => props.onChooseConfigOption("fast", { enabled: true }));
		await waitFor(() => expect(mocks.setSessionChatSettings).toHaveBeenCalledTimes(3));
		expect(mocks.setSessionChatSettings).toHaveBeenLastCalledWith("org-1", session.id, { model, fastMode: true });
	});

	it("leaves settings another device shared alone when Fast was never left out", async () => {
		localStorage.setItem(`cloud-chat-settings:org-1:${session.id}:claude-code`, JSON.stringify({ model: "opus", fastMode: true }));
		mocks.setSessionChatSettings.mockResolvedValue({ chatSettings: {} });
		mocks.listUserAgentModels.mockResolvedValue({ models: [{ id: "opus", displayName: "Opus", default: true, supportsFast: true }] });
		mocks.live = liveState({}, [me, alice], true, "user-me", { model: "sonnet", reasoningEffort: "low" }, true);
		renderSurface({ ...session, provider: "claude-code" });
		await waitFor(() => expect(mocks.listUserAgentModels).toHaveBeenCalled());
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
		expect(mocks.setSessionChatSettings).not.toHaveBeenCalled();
	});

	it("tries a late Fast share again after it fails", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		try {
			localStorage.setItem(`cloud-chat-settings:org-1:${session.id}:claude-code`, JSON.stringify({ model: "opus", fastMode: true }));
			mocks.setSessionChatSettings.mockResolvedValueOnce({ chatSettings: {} }).mockRejectedValueOnce(new Error("offline")).mockResolvedValue({ chatSettings: {} });
			let answer: (value: unknown) => void = () => {};
			mocks.listUserAgentModels.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
			mocks.live = liveState({}, [me, alice], true, "user-me", {}, true);
			renderSurface({ ...session, provider: "claude-code" });
			await waitFor(() => expect(mocks.setSessionChatSettings).toHaveBeenCalledTimes(1));
			await act(async () => answer({ models: [{ id: "opus", displayName: "Opus", default: true, supportsFast: true }] }));
			await waitFor(() => expect(mocks.setSessionChatSettings).toHaveBeenCalledTimes(2));
			await act(async () => { vi.advanceTimersByTime(CLOUD_SETTINGS_SHARE_RETRY_MS); });
			await waitFor(() => expect(mocks.setSessionChatSettings).toHaveBeenCalledTimes(3));
			expect(mocks.setSessionChatSettings).toHaveBeenLastCalledWith("org-1", session.id, { model: "opus", fastMode: true });
		} finally {
			vi.useRealTimers();
		}
	});

	it("shares the worker's model with the session when it replaces the owner's choice", async () => {
		mocks.setSessionChatSettings.mockResolvedValue({ chatSettings: {} });
		mocks.listChatModels.mockResolvedValue({ models: [{ id: "gpt-5.5", displayName: "GPT-5.5" }], model: "gpt-5.5", reasoningEffort: "high" });
		mocks.live = liveState({}, [me, alice], true, "user-me", {}, true);
		renderSurface({ ...session, runtimeConnected: true });
		await waitFor(() => expect(mocks.setSessionChatSettings).toHaveBeenLastCalledWith("org-1", session.id, { model: "gpt-5.5", reasoningEffort: "high" }));
	});

	it("never shares the worker's model from a guest's window", async () => {
		mocks.listChatModels.mockResolvedValue({ models: [{ id: "gpt-5.5", displayName: "GPT-5.5" }], model: "gpt-5.5", reasoningEffort: "high" });
		mocks.live = liveState({}, [me, alice], false, "user-me", { model: "opus" }, false);
		renderSurface({ ...session, runtimeConnected: true });
		await waitFor(() => expect(mocks.listChatModels).toHaveBeenCalled());
		await waitFor(() => expect((mocks.chatProps.mock.lastCall?.[0] as { snapshot: { settings?: { model?: string } } }).snapshot.settings?.model).toBe("opus"));
		expect(mocks.setSessionChatSettings).not.toHaveBeenCalled();
	});

	it("locks the chat box for a read-only participant", async () => {
		mocks.live = liveState({}, [{ ...me, role: "viewer" }, alice]);
		renderSurface();
		await waitFor(() => expect(lastProps()?.composerLockedPlaceholder).toBe("You can view this session but not write to the agent"));
	});

	it("keeps a guest's chat box locked until the server says what this session lets them do", async () => {
		const guestSession = { ...session, cloud: { ...session.cloud, shared: true } };
		mocks.live = undefined;
		const { rerender } = renderSurface(guestSession);
		await waitFor(() => expect(lastProps()?.composerLockedPlaceholder).toBe("Checking what this session lets you do…"));
		mocks.live = liveState({}, [{ ...me, role: "editor" }, alice]);
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		rerender(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={guestSession} /></QueryClientProvider>);
		await waitFor(() => expect(lastProps()?.composerLockedPlaceholder).toBeUndefined());
	});

	it("leaves the person's own session open before its live state arrives", async () => {
		mocks.live = undefined;
		renderSurface();
		await waitFor(() => expect(lastProps()).toBeDefined());
		expect(lastProps()?.composerLockedPlaceholder).toBeUndefined();
	});
});

function lease(overrides: Partial<ComposerLeaseState> = {}): ComposerLeaseState {
	return {
		shared: true, holding: false, locked: false, canTakeOver: false,
		noteDraft: vi.fn(), requestTurn: vi.fn(), leaveLine: vi.fn(), takeOver: vi.fn(), sent: vi.fn(),
		...overrides,
	};
}

describe("SharedComposerNotice", () => {
	it("shows nothing while nobody else has the session open", () => {
		const { container } = render(<SharedComposerNotice live={liveState({}, [me])} lease={lease({ shared: false })} userId="user-me" />);
		expect(container.innerHTML).toBe("");
	});

	it("lists who else is here while the composer is free", () => {
		render(<SharedComposerNotice live={liveState()} lease={lease()} userId="user-me" />);
		expect(screen.getByRole("status").textContent).toContain("Also here: Alice");
		expect(screen.queryByRole("button")).toBeNull();
	});

	it("offers a turn, and a take-over to those who may, while someone else writes", () => {
		const state = lease({ locked: true, holder: { userId: "user-alice", name: "Alice" }, canTakeOver: true });
		render(<SharedComposerNotice live={liveState({ holder: { userId: "user-alice", name: "Alice" }, epoch: 3 })} lease={state} userId="user-me" />);
		expect(screen.getByRole("status").textContent).toContain("Alice is writing to the agent");
		fireEvent.click(screen.getByRole("button", { name: "Request turn" }));
		fireEvent.click(screen.getByRole("button", { name: "Take over" }));
		expect(state.requestTurn).toHaveBeenCalled();
		expect(state.takeOver).toHaveBeenCalled();
	});

	it("shows the person's place in line and lets them leave it", () => {
		const state = lease({ locked: true, holder: { userId: "user-alice", name: "Alice" }, position: 2 });
		render(<SharedComposerNotice live={liveState({ holder: { userId: "user-alice", name: "Alice" }, epoch: 3, waitlist: [{ userId: "user-bob", name: "Bob" }, { userId: "user-me", name: "Me" }] })} lease={state} userId="user-me" />);
		expect(screen.getByRole("status").textContent).toContain("You're number 2 in line");
		expect(screen.queryByRole("button", { name: "Request turn" })).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "Leave line" }));
		expect(state.leaveLine).toHaveBeenCalled();
	});

	it("tells the holder it is their turn and who is waiting", () => {
		render(<SharedComposerNotice live={liveState({ holder: { userId: "user-me", name: "Me" }, epoch: 4, waitlist: [{ userId: "user-alice", name: "Alice" }] })} lease={lease({ holding: true, epoch: 4 })} userId="user-me" />);
		const status = screen.getByRole("status").textContent ?? "";
		expect(status).toContain("Your turn to write to the agent");
		expect(status).toContain("Waiting: Alice");
	});
});

describe("RemoteDraft", () => {
	it("shows the writer's text read-only with their caret and name where they type", () => {
		render(<RemoteDraft text="fix the flaky test" cursor={7} name="Bob" />);
		const draft = screen.getByRole("region", { name: "Bob's draft" });
		expect(draft.textContent).toBe("fix theBob flaky test");
		const caret = draft.querySelector("[data-remote-caret]");
		expect(caret?.previousSibling?.textContent ?? draft.firstChild?.textContent).toBe("fix the");
		expect(draft.querySelector("input, textarea, [contenteditable]")).toBeNull();
	});

	it("keeps a caret past the end at the end", () => {
		render(<RemoteDraft text="hi" cursor={99} name="Bob" />);
		expect(screen.getByRole("region").textContent).toBe("hiBob");
	});

	it("appears inside the strip while someone else holds the lease and has typed", () => {
		const state = lease({ locked: true, holder: { userId: "user-alice", name: "Alice" }, remoteDraft: { holder: { userId: "user-alice", name: "Alice" }, text: "deploy it", cursor: 9 } });
		render(<SharedComposerNotice live={liveState({ holder: { userId: "user-alice", name: "Alice" }, epoch: 3 })} lease={state} userId="user-me" />);
		expect(screen.getByRole("region", { name: "Alice's draft" }).textContent).toBe("deploy itAlice");
	});
});

describe("session chat settings mapping", () => {
	it("round-trips the composer's settings, plan mode as a read-only turn", () => {
		const settings = { model: "opus", reasoningEffort: "high", approvalMode: "auto" as const, executionMode: "plan" as const };
		expect(toSessionChatSettings(settings)).toEqual({ model: "opus", reasoningEffort: "high", approvalMode: "auto", mode: "read-only" });
		expect(fromSessionChatSettings(toSessionChatSettings(settings))).toEqual(settings);
		expect(toSessionChatSettings({ executionMode: "agent" })).toEqual({});
		expect(fromSessionChatSettings(undefined)).toEqual({});
	});
});
