import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { CLOUD_SETTINGS_WAIT_MS } from "../../../../../packages/shared/chat/cloud-approval";
import { CloudCpError, type CloudCpClientEvent, type CloudCpSessionLive, type CloudCpSessionViewer } from "../../lib/cloud-cp";
import { cloudAttachmentReference } from "../../lib/cloud-attachments";
import type { ComposerLeaseState } from "../../hooks/useComposerLease";
import { DRAFT_KEEP_MS, DRAFT_PUBLISH_MS, useReadDraft, useSharedDraft } from "../../hooks/useSharedDraft";
import { PASTED_MARK } from "../../lib/shared-draft";
import type { ConversationActivity, ConversationItem, ConversationMessage } from "../../types/conversation";
import type { WorkspaceSession } from "../../types/workspace";
import { CLOUD_SETTINGS_SHARE_RETRY_MS, CloudSessionChatSurface, fromSessionChatSettings, toSessionChatSettings, toSnapshot } from "./CloudSessionChatSurface";
import { RemoteDraft, SharedComposerNotice } from "./SharedComposerNotice";
import { useSharedComposer } from "./useSharedComposer";
import { SharedDraftReader } from "./SharedComposerStrip";

const mocks = vi.hoisted(() => ({
	live: undefined as CloudCpSessionLive | undefined,
	listChatEvents: vi.fn(),
	sendSessionMessage: vi.fn(),
	steerTurn: vi.fn(),
	steerQueuedMessage: vi.fn(),
	features: [] as string[],
	listChatModels: vi.fn(),
	listUserAgentModels: vi.fn(),
	me: vi.fn(),
	decideChatApproval: vi.fn(),
	listUserProviderConnections: async () => ({ providerConnections: [{
		id: "login", provider: "claude-code", label: "default", validationState: "valid", updatedAt: session.updatedAt,
	}] }),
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
	canInterrupt?: boolean;
	canAnswerRequest?: (request: ConversationActivity) => boolean;
	queuedInChat: boolean;
	steerHint?: string;
	canSteerQueuedMessage?: (message: ConversationMessage) => boolean;
	snapshot: { items: ConversationItem[]; turns: { state: string }[] };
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
		mocks.me.mockResolvedValue({ user: { id: "user-me" } });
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

	it("moves a busy worker's queue back to the dock as soon as the last guest leaves or presence is lost", async () => {
		const event = (sequence: number, type: string, payload: Record<string, unknown>) => ({
			sessionId: session.id, sequence, type, payload, createdAt: new Date().toISOString(),
		});
		mocks.listChatEvents.mockResolvedValue({ events: [
			event(1, "chat.user_message", { text: "working", turnId: "run", authorUserId: me.userId }),
			event(2, "chat.turn_started", { turnId: "run", attempt: 1 }),
			event(3, "chat.user_message", { text: "unknown", turnId: "queued" }),
			event(4, "chat.user_message", { text: "later", turnId: "other", authorUserId: alice.userId, authorName: alice.name }),
		], hasMore: false, nextAfter: 4 });
		const frame = (...viewers: CloudCpSessionViewer[]): CloudCpSessionLive => ({
			...liveState({}, viewers), collaboration: { steer: "own", people: [] },
		});
		mocks.live = frame(me);
		const view = renderSurface();
		await waitFor(() => expect(lastProps().snapshot.turns).toHaveLength(3));
		const check = (live: CloudCpSessionLive | undefined, together: boolean) => {
			mocks.live = live;
			view.rerender(<QueryClientProvider client={view.queryClient}><CloudSessionChatSurface session={session} /></QueryClientProvider>);
			const props = lastProps();
			expect(props.queuedInChat).toBe(together);
			expect(Boolean(props.steerHint)).toBe(together);
			expect(props.snapshot.turns.map((turn) => turn.state)).toEqual(["running", "queued", "queued"]);
			const other = props.snapshot.items.find((item) => item.kind === "message" && item.turnId === "other");
			if (other?.kind !== "message") throw new Error("Missing queued message");
			expect(other.authorName).toBe("Alice");
			expect(props.canSteerQueuedMessage?.(other)).toBe(false);
		};
		check(frame(me), false);
		check(frame(me, me), false);
		check(frame(me, { ...alice, role: "member" }), false);
		check(frame(me, alice), true);
		check(frame(me), false);
		check(frame(me, { ...alice, role: "viewer" }), true);
		check(frame(me, { ...alice, role: "member" }), false);
		check(frame(me, alice), true);
		check(undefined, false);
		check(frame(alice), false);
	});

	it("uses the current viewer's grant on the guest side and keeps read-only access when alone", async () => {
		const guest = { ...session, cloud: { ...session.cloud, shared: true } };
		const viewer = { ...alice, role: "viewer" as const };
		mocks.live = { ...liveState({}, [me, viewer], false, alice.userId), collaboration: { steer: "none", people: [] } };
		const view = renderSurface(guest);
		await waitFor(() => expect(lastProps().queuedInChat).toBe(true));
		expect(lastProps().composerLockedPlaceholder).toBeTruthy();
		mocks.live = { ...mocks.live, viewers: [viewer, viewer] };
		view.rerender(<QueryClientProvider client={view.queryClient}><CloudSessionChatSurface session={guest} /></QueryClientProvider>);
		expect(lastProps().queuedInChat).toBe(false);
		expect(lastProps().composerLockedPlaceholder).toBeTruthy();
		expect(lastProps().onSteer).toBeUndefined();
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

	it.each(["member", "editor"] as const)("locks the chat box while another %s holds the lease", async (role) => {
		mocks.live = liveState({ holder: { userId: "user-alice", name: "Alice" }, epoch: 3 }, [me, { ...alice, role }]);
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

	const lockProps = () => mocks.chatProps.mock.lastCall?.[0] as {
		settingsLocked?: boolean; settingsLockedReason?: string; snapshot: { settings?: { model?: string } };
		onSend: (text: string, attachments: unknown[], clientMessageId: string) => Promise<unknown>;
		onChooseSettings: (next: object, picked?: string) => void;
	};
	const checking = "Checking what this session lets you do…";
	const viewOnly = "You can view this session but not write to the agent";
	const ownersOnly = "Only the person who started this session or an organization owner or admin can change this.";

	it.each([
		["a guest", { shared: true }, "member", true],
		["a member, in someone else's session", { createdByUserId: "user-alice" }, "member", true],
		["the session's creator", { createdByUserId: "user-me" }, "member", false],
		["the session's creator, now a guest", { createdByUserId: "user-me", shared: true }, "member", false],
		["an organization admin", { createdByUserId: "user-alice" }, "admin", false],
		["an organization owner", { createdByUserId: "user-alice" }, "owner", false],
	])("lets only those who manage the session pick its model before its live state arrives: %s", async (_, access, role, locked) => {
		const key = `cloud-chat-settings:org-1:${session.id}:codex`;
		localStorage.setItem(key, JSON.stringify({ model: "own-pick" }));
		mocks.me.mockResolvedValue({ user: { id: "user-me" }, organizations: [{ id: "org-1", role }], activeOrganizationId: "org-1" });
		renderSurface({ ...session, cloud: { ...session.cloud, ...access } });
		await waitFor(() => expect(lockProps()?.settingsLocked).toBe(locked));
		expect(lockProps().settingsLockedReason).toBe(locked ? checking : undefined);
		expect(lockProps().snapshot.settings?.model).toBe(locked ? undefined : "own-pick");
		act(() => lockProps().onChooseSettings({ model: "haiku" }, "model"));
		expect(JSON.parse(localStorage.getItem(key) ?? "{}")).toMatchObject({ model: locked ? "own-pick" : "haiku" });
		await act(async () => { await lockProps().onSend("go", [], "m-lock"); });
		const sent = mocks.sendSessionMessage.mock.lastCall?.[2] as { model?: string; mode?: string };
		expect([sent.model, sent.mode]).toEqual(locked ? [undefined, undefined] : ["haiku", "standard"]);
	});

	it.each([
		["viewer", viewOnly],
		["editor", ownersOnly],
		["member", ownersOnly],
	] as const)("says why a %s cannot change the model, keeps it locked on the owner's when the stream drops, and lets no viewer act on the turn", async (role, reason) => {
		const shared = { ...session, cloud: { ...session.cloud, createdByUserId: "user-alice", shared: role !== "member" } };
		mocks.live = liveState({}, [{ ...me, role }, alice], false, "user-me", { model: "opus" }, false);
		mocks.listChatEvents.mockResolvedValue({ events: [
			{ sessionId: session.id, sequence: 1, type: "chat.user_message", payload: { text: "long job", turnId: "turn-run" }, createdAt: "2026-10-22T00:00:00Z" },
			{ sessionId: session.id, sequence: 2, type: "chat.turn_started", payload: { turnId: "turn-run", attempt: 1 }, createdAt: "2026-10-22T00:00:01Z" },
		], hasMore: false, nextAfter: 2 });
		const { queryClient, rerender } = renderSurface(shared);
		await waitFor(() => expect(lockProps()).toMatchObject({ settingsLocked: true, settingsLockedReason: reason, snapshot: { turns: [{ state: "running" }] } }));
		expect(lockProps()).toMatchObject({ onDecide: role === "viewer" ? undefined : expect.any(Function), onInterrupt: role === "viewer" ? undefined : expect.any(Function) });
		mocks.live = undefined;
		rerender(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={shared} /></QueryClientProvider>);
		expect(lockProps()).toMatchObject({ settingsLocked: true, settingsLockedReason: checking, snapshot: { settings: { model: "opus" } }, onDecide: role === "viewer" ? undefined : expect.any(Function), onInterrupt: role === "viewer" ? undefined : expect.any(Function) });
		await act(async () => { await lockProps().onSend("go", [], "m-drop"); });
		expect(mocks.sendSessionMessage.mock.lastCall?.[2]).not.toHaveProperty("model");
		expect(mocks.sendSessionMessage.mock.lastCall?.[2]).not.toHaveProperty("mode");
	});

	it("keeps a creator's settings open when the stream drops, by the identity it gave, until the server says viewer", async () => {
		mocks.me.mockRejectedValue(new Error("offline"));
		const own = { ...session, cloud: { ...session.cloud, createdByUserId: "server-me", shared: true } };
		const mine = (role: "editor" | "viewer", canConfigure: boolean) => liveState({}, [{ ...me, userId: "server-me", role }, alice], false, "server-me", {}, canConfigure);
		mocks.live = mine("editor", true);
		const { queryClient, rerender } = renderSurface(own);
		const show = () => rerender(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={own} /></QueryClientProvider>);
		await waitFor(() => expect(lockProps()?.settingsLocked).toBe(false));
		mocks.live = undefined;
		show();
		expect(lockProps().settingsLocked).toBe(false);
		mocks.live = mine("viewer", false);
		show();
		expect(lockProps()).toMatchObject({ settingsLocked: true, settingsLockedReason: viewOnly });
	});

	it("runs a creator's turn in their saved Plan mode before the session knows them, until they approve the plan", async () => {
		mocks.me.mockRejectedValue(new Error("offline"));
		mocks.decideChatApproval.mockResolvedValue({ ok: true });
		mocks.setSessionChatSettings.mockResolvedValue({ chatSettings: {} });
		mocks.listChatModels.mockResolvedValue({ models: [{ id: "opus", displayName: "Opus", default: true }], modes: ["default", "plan"] });
		mocks.listChatEvents.mockResolvedValue({ events: [
			{ sessionId: session.id, sequence: 1, type: "chat.user_message", payload: { text: "outline", turnId: "turn-1", mode: "read-only" }, createdAt: "2026-10-22T00:00:00Z" },
			{ sessionId: session.id, sequence: 2, type: "chat.turn_started", payload: { turnId: "turn-1" }, createdAt: "2026-10-22T00:00:01Z" },
			{ sessionId: session.id, sequence: 3, type: "chat.approval_requested", payload: { turnId: "turn-1", requestId: "plan", summary: "Ready to code?", toolKind: "switch_mode", decisions: [{ id: "default", label: "Yes", kind: "allow_once" }] }, createdAt: "2026-10-22T00:00:02Z" },
		], hasMore: false, nextAfter: 3 });
		const key = `cloud-chat-settings:org-1:${session.id}:claude-code`;
		localStorage.setItem(key, JSON.stringify({ model: "opus", executionMode: "plan" }));
		renderSurface({ ...session, provider: "claude-code", runtimeConnected: true, cloud: { ...session.cloud, createdByUserId: "server-me" } });
		await waitFor(() => expect(lockProps()).toMatchObject({ settingsLocked: true, snapshot: { items: expect.arrayContaining([expect.objectContaining({ requestId: "plan" })]) } }));
		await act(async () => { await lockProps().onSend("outline more", [], "m-plan"); });
		expect(mocks.sendSessionMessage.mock.lastCall?.[2]).toEqual({ text: "outline more", mode: "read-only" });
		act(() => (lockProps() as unknown as { onDecide: (requestId: string, decisionId: string) => void }).onDecide("plan", "default"));
		await waitFor(() => expect(JSON.parse(localStorage.getItem(key) ?? "{}")).toMatchObject({ model: "opus", executionMode: "agent" }));
		await act(async () => { await lockProps().onSend("build it", [], "m-build"); });
		expect(mocks.sendSessionMessage.mock.lastCall?.[2]).toEqual({ text: "build it", approvalMode: "default" });
		expect(mocks.setSessionChatSettings).not.toHaveBeenCalled();
	});

	it.each([
		["trusted", "default", "default"],
		["trusted", "bypass-permissions", "bypass-permissions"],
		["standard", "auto", undefined],
	] as const)("sends a saved approval mode before the session knows the person only when it is no looser than the session's: %s, %s", async (permissionMode, pick, sent) => {
		mocks.me.mockRejectedValue(new Error("offline"));
		localStorage.setItem(`cloud-chat-settings:org-1:${session.id}:claude-code`, JSON.stringify({ model: "opus", approvalMode: pick, approvalModeChosen: true }));
		renderSurface({ ...session, provider: "claude-code", cloud: { ...session.cloud, permissionMode, createdByUserId: "server-me" } });
		await waitFor(() => expect(lockProps()?.settingsLocked).toBe(true));
		vi.useFakeTimers({ shouldAdvanceTime: true });
		onTestFinished(() => { vi.useRealTimers(); });
		await act(async () => { const sending = lockProps().onSend("go", [], "m-approval"); await vi.advanceTimersByTimeAsync(CLOUD_SETTINGS_WAIT_MS); await sending; });
		expect(mocks.sendSessionMessage.mock.lastCall?.[2]).toEqual({ text: "go", ...(sent ? { approvalMode: sent } : {}) });
	});

	it.each([
		["the creator", true, { model: "opus", approvalMode: "bypass-permissions", mode: "trusted" }],
		["a member", false, {}],
	])("judges a message that waited for the live state by who it turns out to be from: %s", async (_, canConfigure, sent) => {
		mocks.me.mockRejectedValue(new Error("offline"));
		mocks.setSessionChatSettings.mockResolvedValue({ chatSettings: {} });
		localStorage.setItem(`cloud-chat-settings:org-1:${session.id}:claude-code`, JSON.stringify({ model: "opus", approvalMode: "bypass-permissions", approvalModeChosen: true }));
		const own = { ...session, provider: "claude-code", cloud: { ...session.cloud, permissionMode: "trusted" as const, createdByUserId: "server-me" } } as WorkspaceSession;
		const { queryClient, rerender } = renderSurface(own);
		await waitFor(() => expect(lockProps()?.settingsLocked).toBe(true));
		let sending: Promise<unknown> | undefined;
		await act(async () => { sending = lockProps().onSend("go", [], "m-wait"); await new Promise((resolve) => setTimeout(resolve, 100)); });
		expect(mocks.sendSessionMessage).not.toHaveBeenCalled();
		const you = canConfigure ? "server-me" : "server-other";
		mocks.live = liveState({}, [{ ...me, userId: you }, alice], canConfigure, you, {}, canConfigure);
		rerender(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={own} /></QueryClientProvider>);
		await act(async () => { await sending; });
		const { composerEpoch: _epoch, ...body } = mocks.sendSessionMessage.mock.lastCall?.[2] as Record<string, unknown>;
		expect(body).toEqual({ text: "go", ...sent });
	});

	it("shows a locked person the model the agent reports while the owner has chosen none", async () => {
		mocks.listChatModels.mockResolvedValue({ models: [{ id: "gpt-5.4", displayName: "GPT-5.4", default: true }, { id: "gpt-5.5", displayName: "GPT-5.5" }], model: "gpt-5.5", reasoningEffort: "high" });
		mocks.live = liveState({}, [me, alice], false, "user-me", {}, false);
		renderSurface({ ...session, runtimeConnected: true });
		await waitFor(() => expect(lockProps().snapshot.settings).toMatchObject({ model: "gpt-5.5", reasoningEffort: "high" }));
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

	it.each([
		["a permission mode, keeping the model Cloud holds", [], "opus"],
		["a permission mode picked after a model, with that model", ["haiku"], "haiku"],
	] as const)("saves, once the history catches up, %s", async (_, models, model) => {
		const switched = (sequence: number, sourceHarness: string, targetHarness: string): CloudCpClientEvent => (
			{ sessionId: session.id, sequence, type: "chat.agent_switched", payload: { sourceHarness, targetHarness }, createdAt: "2026-12-24T00:00:00Z" });
		const left = switched(1, "claude-code", "agy");
		localStorage.setItem(`cloud-chat-settings:org-1:${session.id}:claude-code`, JSON.stringify({ model: "sonnet" }));
		mocks.setSessionChatSettings.mockResolvedValue({ chatSettings: {} });
		mocks.listChatEvents.mockResolvedValue({ events: [left], hasMore: false, nextAfter: 1 });
		mocks.live = liveState({}, [me], true, "user-me", { model: "opus" }, true);
		const { queryClient } = renderSurface({ ...session, provider: "claude-code", cloud: { ...session.cloud, permissionMode: "trusted" } });
		await waitFor(() => expect((mocks.chatProps.mock.lastCall?.[0] as { snapshot: { items: unknown[] } }).snapshot.items).toHaveLength(1));
		mocks.listChatEvents.mockReturnValue(new Promise(() => {}));
		const choose = (next: object, picked: string) => act(async () => (mocks.chatProps.mock.lastCall?.[0] as { onChooseSettings: (next: object, picked?: string) => void }).onChooseSettings(next, picked));
		for (const picked of models) await choose({ model: picked }, "model");
		await choose({ model: models[0] ?? "sonnet", approvalMode: "default" }, "approvalMode");
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
		expect(mocks.setSessionChatSettings).not.toHaveBeenCalled();
		act(() => { queryClient.setQueryData(["cloud-chat-events", "org-1", session.id], [left, switched(2, "agy", "claude-code")]); });
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
		expect(mocks.setSessionChatSettings.mock.calls).toEqual([["org-1", session.id, { model, approvalMode: "default" }]]);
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

	it.each([
		["permission mode picked", { model: "opus", approvalMode: "bypass-permissions" }, { approvalMode: "default" }, { model: "opus", approvalMode: "default" }],
		["choice first offered", {}, undefined, { model: "opus" }],
	] as const)("saves the %s before another session was opened, when its save failed, on coming back", async (_, held, pick, saved) => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		onTestFinished(() => { vi.useRealTimers(); });
		const first = { ...session, provider: "claude-code", cloud: { ...session.cloud, permissionMode: "trusted" as const } } as WorkspaceSession;
		localStorage.setItem(`cloud-chat-settings:org-1:${session.id}:claude-code`, JSON.stringify({ ...held, model: "opus" }));
		mocks.setSessionChatSettings.mockRejectedValue(new Error("offline"));
		mocks.live = liveState({}, [me], true, "user-me", held, true);
		const { queryClient, rerender } = renderSurface(first);
		const show = (shown: WorkspaceSession) => rerender(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={shown} /></QueryClientProvider>);
		await waitFor(() => expect(mocks.listChatEvents).toHaveBeenCalled());
		await act(async () => { await vi.advanceTimersByTimeAsync(50); });
		if (pick) act(() => (mocks.chatProps.mock.lastCall?.[0] as { onChooseSettings: (next: object, picked?: string) => void }).onChooseSettings({ model: "opus", ...pick }, "approvalMode"));
		await waitFor(() => expect(mocks.setSessionChatSettings).toHaveBeenCalledWith("org-1", session.id, saved));
		show({ ...first, id: "session-other" });
		await act(async () => { await vi.advanceTimersByTimeAsync(50); });
		mocks.setSessionChatSettings.mockReset().mockResolvedValue({ chatSettings: {} });
		show(first);
		await act(async () => { await vi.advanceTimersByTimeAsync(6_000); });
		expect(mocks.setSessionChatSettings).toHaveBeenCalledWith("org-1", session.id, saved);
	});

	it.each(["picked now", "saved again after a failed save"])("saves a permission mode %s without the old agent's model a late live state still holds", async (how) => {
		const old = { model: "gemini-4-neon-high" };
		localStorage.setItem(`cloud-chat-settings:org-1:${session.id}:claude-code`, JSON.stringify({ model: "opus", ...(how === "picked now" ? {} : { approvalMode: "default", approvalModeChosen: true, unsavedApproval: { replaces: [] } }) }));
		mocks.setSessionChatSettings.mockResolvedValue({ chatSettings: {} });
		mocks.live = liveState({}, [me], true, "user-me", old, true);
		const { queryClient, rerender } = renderSurface({ ...session, provider: "agy", cloud: { ...session.cloud, permissionMode: "trusted" } });
		await waitFor(() => expect(mocks.listChatEvents).toHaveBeenCalled());
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
		act(() => { queryClient.setQueryData(["cloud-chat-events", "org-1", session.id], [
			{ sessionId: session.id, sequence: 1, type: "chat.agent_switched", payload: { sourceHarness: "agy", targetHarness: "claude-code" }, createdAt: "2026-12-24T00:00:00Z" },
		]); });
		for (const late of [old, { ...old }]) {
			mocks.live = liveState({}, [me], true, "user-me", late, true);
			rerender(<QueryClientProvider client={queryClient}><CloudSessionChatSurface session={{ ...session, provider: "claude-code", cloud: { ...session.cloud, permissionMode: "trusted" } }} /></QueryClientProvider>);
			await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
		}
		if (how === "picked now") act(() => (mocks.chatProps.mock.lastCall?.[0] as { onChooseSettings: (next: object, picked?: string) => void }).onChooseSettings({ model: "opus", approvalMode: "default" }, "approvalMode"));
		await waitFor(() => expect(mocks.setSessionChatSettings).toHaveBeenCalled());
		expect(mocks.setSessionChatSettings.mock.calls).toEqual([["org-1", session.id, { model: "opus", approvalMode: "default" }]]);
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

	it("lets the sender of a turn stop it and answer its async question when their message is above the loaded history", async () => {
		const event = (sequence: number, type: string, payload: Record<string, unknown>): CloudCpClientEvent => ({
			sessionId: session.id, sequence, type, payload, createdAt: new Date().toISOString(),
		});
		const prompts = [event(1, "chat.user_message", { text: "mine", turnId: "turn-mine", authorUserId: "user-me", authorName: "Me" })];
		mocks.listChatEvents.mockImplementation(async (_org: string, _session: string, query: { types?: string[]; before?: number }) =>
			query.types?.includes("chat.user_message") ? (query.before ?? 0) > 1_000
				? { events: [event(1_000, "chat.user_message", { text: "later", turnId: "turn-later", authorUserId: "user-alice" })], hasMore: false, hasOlder: true, nextBefore: 1_000, nextAfter: 1_000 }
				: { events: prompts, hasMore: false, hasOlder: false, nextAfter: 1 }
				: (query.before ?? 0) > 2_000 ? { events: [
					event(2_000, "chat.turn_started", { turnId: "turn-mine", attempt: 1 }),
					event(2_001, "chat.input_requested", { turnId: "turn-mine", requestId: "ask-1", mode: "form", async: true, message: "Which?", schema: { type: "object", properties: {} } }),
				], hasMore: false, hasOlder: true, nextBefore: 2_000, nextAfter: 2_001 }
				: { events: [], hasMore: false, hasOlder: true, nextBefore: 1_999, nextAfter: 2_001 });
		mocks.live = { ...liveState(), collaboration: { steer: "own", people: [
			{ userId: "user-me", color: "violet", canWrite: true, typing: false }, { userId: "user-alice", color: "teal", canWrite: true, typing: false },
		] } };
		const guest = { ...session, cloud: { ...session.cloud, shared: true, createdByUserId: "user-alice" } };
		mocks.live.viewers = [{ ...me, role: "editor" }, alice];
		const view = renderSurface(guest);
		await waitFor(() => expect(lastProps().canInterrupt).toBe(true));
		const question = lastProps().snapshot.items.find((item): item is ConversationActivity => item.kind === "activity" && item.requestId === "ask-1")!;
		expect(question.turnId).toBeUndefined();
		expect(lastProps().canAnswerRequest!(question)).toBe(true);
		view.unmount();
		prompts[0] = event(1, "chat.user_message", { text: "theirs", turnId: "turn-mine", authorUserId: "user-alice", authorName: "Alice" });
		mocks.listChatEvents.mockClear();
		renderSurface(guest);
		await waitFor(() => expect(mocks.listChatEvents.mock.calls.filter(([, , query]) => query.types?.includes("chat.user_message"))).toHaveLength(2));
		await act(async () => { await Promise.resolve(); });
		expect(lastProps().canInterrupt).toBe(false);
		expect(lastProps().canAnswerRequest!(question)).toBe(false);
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

describe("useSharedDraft", () => {
	const publishSessionDraft = vi.fn<(orgId: string, sessionId: string, draft: { text: string }) => Promise<void>>();
	const client = { publishSessionDraft } as unknown as Parameters<typeof useSharedDraft>[0]["client"];
	const open = (sessionId: string, active = true) => renderHook((props: { sessionId: string; active?: boolean }) => useSharedDraft({ client, orgId: "org-1", active, ...props }), { initialProps: { sessionId } as { sessionId: string; active?: boolean } });
	const sent = () => publishSessionDraft.mock.calls.map(([, sessionId, draft]) => [sessionId, draft.text]);

	beforeEach(() => {
		vi.useFakeTimers();
		publishSessionDraft.mockReset().mockResolvedValue(undefined);
	});
	afterEach(() => {
		cleanup();
		vi.runOnlyPendingTimers();
		vi.useRealTimers();
	});

	it("withdraws the shared draft on revocation and keeps subsequent edits private across session switches", async () => {
		const frame = (role: CloudCpSessionViewer["role"]): CloudCpSessionLive => ({
			...liveState({}, [me, { ...alice, role }]), collaboration: { steer: "own", people: [] },
		});
		const composer = (sessionId: string, live?: CloudCpSessionLive) => ({ sessionId, live });
		const writer = { ...client, askToWrite: vi.fn(), decideWriteRequest: vi.fn() };
		const { result, rerender } = renderHook(({ sessionId, live }) => useSharedComposer({
			client: writer, orgId: "org-1", sessionId, live, canWrite: true,
		}), { initialProps: composer("busy", frame("editor")) });
		await act(async () => { result.current.draft.noteDraft("a"); await vi.advanceTimersByTimeAsync(DRAFT_PUBLISH_MS); });
		rerender(composer("busy", frame("member")));
		await act(async () => { result.current.draft.noteDraft("a private edit"); await vi.advanceTimersByTimeAsync(DRAFT_PUBLISH_MS); });
		expect(sent()).toEqual([["busy", "a"], ["busy", ""]]);
		rerender(composer("other"));
		expect(result.current.people).toEqual([]);
		rerender(composer("busy", frame("editor")));
		await act(async () => { await vi.advanceTimersByTimeAsync(DRAFT_PUBLISH_MS); });
		expect(sent().at(-1)).toEqual(["busy", PASTED_MARK]);
	});

	it("never sends one session's draft to the people of another", async () => {
		let finish = () => {};
		publishSessionDraft.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
		const { result, rerender } = open("draft-a");
		await act(async () => { result.current.noteDraft("f"); result.current.noteDraft("for a"); await vi.advanceTimersByTimeAsync(DRAFT_PUBLISH_MS); });
		await act(async () => { result.current.noteDraft("for a!"); await vi.advanceTimersByTimeAsync(DRAFT_PUBLISH_MS); });
		rerender({ sessionId: "draft-b" });
		await act(async () => { result.current.noteDraft("f"); result.current.noteDraft("for b"); await vi.advanceTimersByTimeAsync(DRAFT_PUBLISH_MS); });
		await act(async () => { finish(); await vi.advanceTimersByTimeAsync(DRAFT_PUBLISH_MS); });
		expect(sent()).toEqual([["draft-a", "for a"], ["draft-b", "for b"], ["draft-a", ""]]);
	});

	it("keeps text written while alone private when someone else arrives, and shares what is typed from then on", async () => {
		const { result, rerender } = open("draft-alone", false);
		await act(async () => { result.current.noteDraft("s"); result.current.noteDraft("salary 90k"); await vi.advanceTimersByTimeAsync(DRAFT_PUBLISH_MS); });
		expect(sent()).toEqual([]);
		await act(async () => { rerender({ sessionId: "draft-alone", active: true }); });
		await act(async () => { result.current.noteDraft("salary 90k ok"); await vi.advanceTimersByTimeAsync(DRAFT_PUBLISH_MS); });
		await act(async () => { result.current.noteDraft(""); result.current.noteDraft("salary 90k"); await vi.advanceTimersByTimeAsync(DRAFT_PUBLISH_MS); });
		expect(sent().map(([, text]) => text)).toEqual([PASTED_MARK, `${PASTED_MARK} ok`, "", PASTED_MARK]);
	});

	it("does not publish a marker when the first edit deletes a restored draft", async () => {
		const { result } = open("draft-restored-deleted");
		await act(async () => { result.current.noteDraft("", 0, true); await vi.advanceTimersByTimeAsync(DRAFT_KEEP_MS); });
		expect(sent()).toEqual([]);
	});

	it("masks a single restored character on the first caret move", async () => {
		const { result } = open("draft-restored-character");
		await act(async () => { result.current.noteDraft("x", 0, true); await vi.advanceTimersByTimeAsync(DRAFT_PUBLISH_MS); });
		expect(sent()).toEqual([["draft-restored-character", PASTED_MARK]]);
	});

	it("removes a deleted draft again until the server has it gone, also after the chat was closed", async () => {
		const { result, unmount } = open("draft-c");
		await act(async () => { result.current.noteDraft("s"); result.current.noteDraft("secret"); await vi.advanceTimersByTimeAsync(DRAFT_PUBLISH_MS); });
		publishSessionDraft.mockRejectedValueOnce(new Error("offline")).mockRejectedValueOnce(new Error("offline"));
		await act(async () => { result.current.clear(); });
		await act(async () => { await vi.advanceTimersByTimeAsync(DRAFT_KEEP_MS); });
		unmount();
		await act(async () => { open("draft-c"); });
		await act(async () => { await vi.advanceTimersByTimeAsync(DRAFT_KEEP_MS); });
		expect(sent().map(([, text]) => text)).toEqual(["secret", "", "", ""]);
	});

	it("hides a short draft restored from before this window opened, and removes it when the chat closes", async () => {
		const { result, unmount } = open("draft-restored");
		await act(async () => { result.current.noteDraft("481-905"); await vi.advanceTimersByTimeAsync(DRAFT_PUBLISH_MS); });
		await act(async () => { result.current.noteDraft("481-905 ok"); await vi.advanceTimersByTimeAsync(DRAFT_PUBLISH_MS); });
		publishSessionDraft.mockRejectedValueOnce(new Error("offline"));
		unmount();
		await act(async () => { await vi.advanceTimersByTimeAsync(DRAFT_PUBLISH_MS); });
		expect(sent().map(([, text]) => text)).toEqual([PASTED_MARK, `${PASTED_MARK} ok`, ""]);
		await act(async () => { await vi.advanceTimersByTimeAsync(DRAFT_KEEP_MS); });
		expect(sent().slice(3).map(([, text]) => text)).toEqual([""]);
	});

	it("stops showing a draft its writer withdrew, or that may no longer be read, though the last read text is still here", async () => {
		const readSessionDraft = vi.fn().mockResolvedValueOnce({ draft: { userId: "user-alice", text: "salary list", cursor: 0, revision: 1 } }).mockRejectedValueOnce(new Error("offline")).mockRejectedValue(new CloudCpError("no", { status: 403 }));
		const reader = { readSessionDraft } as unknown as Parameters<typeof useReadDraft>[0]["client"];
		const { result } = renderHook(() => useReadDraft({ client: reader, orgId: "org-1", sessionId: "s", userId: "user-alice" }));
		await act(async () => { await vi.advanceTimersByTimeAsync(0); });
		const read = result.current;
		expect(read?.text).toBe("salary list");
		const person = { userId: "user-alice", name: "Alice", color: "teal", canWrite: true, typing: true };
		const view = render(<SharedDraftReader person={{ ...person, draft: "visible" }} draft={read} onBack={() => undefined} />);
		expect(view.container.textContent).toContain("salary list");
		view.rerender(<SharedDraftReader person={{ ...person, draft: "hidden" }} draft={read} onBack={() => undefined} />);
		expect(view.container.textContent).not.toContain("salary list");
		await act(async () => { await vi.advanceTimersByTimeAsync(DRAFT_KEEP_MS); });
		expect(result.current).toBeUndefined();
	});

	it.each([["removes it", false, ""], ["leaves it to the chat opened since", true, "typed more"]])("shares nothing more of a draft closed while an update was on its way: %s", async (name, reopened, last) => {
		const session = `draft-${name}`;
		let finish = () => {};
		publishSessionDraft.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
		const { result, unmount } = open(session);
		await act(async () => { result.current.noteDraft("t"); result.current.noteDraft("typed"); await vi.advanceTimersByTimeAsync(DRAFT_PUBLISH_MS); });
		await act(async () => { result.current.noteDraft("typed more"); await vi.advanceTimersByTimeAsync(DRAFT_PUBLISH_MS); });
		unmount();
		if (reopened) open(session);
		await act(async () => { finish(); await vi.advanceTimersByTimeAsync(DRAFT_KEEP_MS - 1); });
		expect(sent()).toEqual([[session, "typed"], [session, last]]);
	});
});

function lease(overrides: Partial<ComposerLeaseState> = {}): ComposerLeaseState {
	return {
		shared: true, holding: false, locked: false, canTakeOver: false,
		noteDraft: vi.fn(), clearDraft: vi.fn(), requestTurn: vi.fn(), leaveLine: vi.fn(), takeOver: vi.fn(), sent: vi.fn(),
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
