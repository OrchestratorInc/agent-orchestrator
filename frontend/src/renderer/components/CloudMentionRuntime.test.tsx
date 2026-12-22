import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudCpNotification, CloudCpNotificationEvent } from "../lib/cloud-cp/types";
import { clearMentionFocus, peekMentionFocus } from "../lib/cloud-mention-open";
import { closeThreadInView, peekOpenAside, peekThreadInView, resetOpenAsides } from "../lib/cloud-asides";
import { CloudCpError } from "../lib/cloud-cp/errors";
import { publishLiveCloudNotificationEvent } from "../lib/cloud-notifications";
import { useNotificationPreferencesStore } from "../stores/notification-preferences-store";
import { CloudMentionRuntime, useOpenThreadInSession } from "./CloudMentionRuntime";

const mocks = vi.hoisted(() => ({
	show: vi.fn(),
	clickListeners: [] as Array<(id: string) => void>,
	navigate: vi.fn(),
	params: { sessionId: undefined, hostId: undefined } as { sessionId?: string; hostId?: string; orchestratorId?: string },
	preferences: undefined as { mentions: boolean; teamMentions: boolean; asideReplies?: boolean } | undefined,
	prefetch: vi.fn(async () => undefined),
	// The threads view: absent (404) unless a test says the control plane has it.
	client: { countMyUnreadCommentThreads: vi.fn() },
}));

vi.mock("../lib/bridge", () => ({
	aoBridge: {
		notifications: {
			show: mocks.show,
			onClick: (listener: (id: string) => void) => {
				mocks.clickListeners.push(listener);
				return () => { mocks.clickListeners.splice(mocks.clickListeners.indexOf(listener), 1); };
			},
		},
	},
}));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => mocks.navigate, useParams: () => mocks.params }));
vi.mock("../hooks/useCloudCp", () => ({ useCloudCp: () => ({ ready: true, client: mocks.client, baseUrl: "https://cp.test", userId: "u-priya" }) }));
vi.mock("../hooks/useNotificationPreferences", () => ({ useNotificationPreferences: () => ({ preferences: mocks.preferences }) }));
// Mentions and comment threads are offered unless a test says they are not.
const offered = vi.hoisted(() => ({ mentions: true }));
vi.mock("../hooks/useMentionsOffered", () => ({ useMentionsOffered: () => offered.mentions }));
vi.mock("../lib/cloud-mention-open", async (original) => ({
	...await original<typeof import("../lib/cloud-mention-open")>(),
	prefetchMentionedSession: mocks.prefetch,
}));
vi.mock("../lib/telemetry", () => ({ captureRendererEvent: vi.fn() }));

const row = (overrides: Partial<CloudCpNotification> = {}): CloudCpNotification => ({
	id: "n-1",
	source: "cloud",
	orgId: "org-1",
	projectId: "project-1",
	sessionId: "session-1",
	type: "mentioned",
	title: "Chen Li mentioned you",
	body: "Can you check the retry backoff before we merge?",
	status: "unread",
	eventId: "e-1",
	metadata: { authorUserId: "u-chen", authorName: "Chen Li", sequence: 42 },
	createdAt: "2026-11-13T10:00:00Z",
	updatedAt: "2026-11-13T10:00:00Z",
	...overrides,
});
const event = (notification: CloudCpNotification): CloudCpNotificationEvent => ({
	sequence: 1, orgId: notification.orgId, recipientUserId: "u-priya", kind: "notification_created", notification, createdAt: notification.createdAt,
});

function renderRuntime() {
	const queryClient = new QueryClient();
	const ui = () => <QueryClientProvider client={queryClient}><CloudMentionRuntime /></QueryClientProvider>;
	const view = render(ui());
	return { ...view, refresh: () => view.rerender(ui()) };
}

beforeEach(() => {
	mocks.show.mockReset();
	offered.mentions = true;
	mocks.navigate.mockReset();
	mocks.prefetch.mockClear();
	mocks.params = { sessionId: undefined, hostId: undefined };
	mocks.preferences = undefined;
	useNotificationPreferencesStore.setState({ enabled: true, filters: { mutedKinds: [], mutedSources: [] }, loaded: true });
	const pending = peekMentionFocus();
	if (pending) clearMentionFocus(pending.sessionId, pending.nonce);
	resetOpenAsides();
	closeThreadInView();
	mocks.client.countMyUnreadCommentThreads.mockReset().mockRejectedValue(new CloudCpError("not found", { status: 404 }));
	vi.spyOn(document, "hasFocus").mockReturnValue(false);
});

const replyRow = (overrides: Partial<CloudCpNotification> = {}) => row({
	id: "n-5",
	type: "aside_reply",
	title: "Priya Nair replied in an aside",
	body: "1 s with jitter looks right. Approved.",
	eventId: "e-5",
	metadata: { asideId: "a-1", replyId: "r-3", authorUserId: "u-nair", authorName: "Priya Nair", sequence: 42 },
	...overrides,
});

describe("CloudMentionRuntime", () => {
	it("neither alerts nor reads anything for a mention or reply while mentions are not offered", () => {
		offered.mentions = false;
		renderRuntime();
		act(() => publishLiveCloudNotificationEvent(event(row())));
		act(() => publishLiveCloudNotificationEvent(event(replyRow())));
		expect(mocks.show).not.toHaveBeenCalled();
		expect(mocks.prefetch).not.toHaveBeenCalled();
	});

	it("alerts on the desktop for a mention, one alert per session, and reads the session into the cache", () => {
		renderRuntime();
		act(() => publishLiveCloudNotificationEvent(event(row())));
		expect(mocks.prefetch).toHaveBeenCalledWith(expect.anything(), expect.anything(), "https://cp.test", expect.objectContaining({ sessionId: "session-1", sequence: 42 }));
		expect(mocks.show).toHaveBeenCalledWith({
			id: "cloud-mention:n-1",
			title: "Chen Li mentioned you",
			body: "Can you check the retry backoff before we merge?",
			type: "mentioned",
			watched: false,
			alertWhenFocused: true,
			tag: "cloud-session:session-1",
		});
	});

	it("alerts again for a newer mention in the same session, never twice for the same one", () => {
		renderRuntime();
		act(() => publishLiveCloudNotificationEvent(event(row())));
		act(() => publishLiveCloudNotificationEvent(event(row())));
		expect(mocks.show).toHaveBeenCalledTimes(1);
		act(() => publishLiveCloudNotificationEvent(event(row({ eventId: "e-2", body: "And the cap?" }))));
		expect(mocks.show).toHaveBeenCalledTimes(2);
	});

	it("follows this device's Notifications switch and Cloud machine, and waits for them to load", () => {
		const view = renderRuntime();
		useNotificationPreferencesStore.setState({ loaded: false });
		act(() => publishLiveCloudNotificationEvent(event(row({ id: "n-early", eventId: "e-early" }))));
		useNotificationPreferencesStore.setState({ loaded: true, filters: { mutedKinds: [], mutedSources: ["cloud"] } });
		act(() => publishLiveCloudNotificationEvent(event(row({ id: "n-muted", eventId: "e-muted" }))));
		act(() => publishLiveCloudNotificationEvent(event(replyRow({ id: "n-muted-reply", eventId: "e-muted-reply" }))));
		useNotificationPreferencesStore.setState({ enabled: false, filters: { mutedKinds: [], mutedSources: [] } });
		act(() => publishLiveCloudNotificationEvent(event(row({ id: "n-off", eventId: "e-off" }))));
		expect(mocks.show).not.toHaveBeenCalled();
		// The session is still read into the cache, so opening it from the bell is instant.
		expect(mocks.prefetch).toHaveBeenCalledTimes(4);

		// "Everything else" covers no mention: their own switches decide.
		useNotificationPreferencesStore.setState({ enabled: true, filters: { mutedKinds: ["other"], mutedSources: ["local"] } });
		act(() => publishLiveCloudNotificationEvent(event(row({ id: "n-on", eventId: "e-on" }))));
		expect(mocks.show).toHaveBeenCalledTimes(1);
		expect(mocks.show).toHaveBeenCalledWith(expect.objectContaining({ id: "cloud-mention:n-on" }));
		view.unmount();
	});

	it("follows the person's two switches; the session is still read into the cache", () => {
		mocks.preferences = { mentions: false, teamMentions: true };
		const view = renderRuntime();
		act(() => publishLiveCloudNotificationEvent(event(row())));
		expect(mocks.show).not.toHaveBeenCalled();
		expect(mocks.prefetch).toHaveBeenCalledTimes(1);
		act(() => publishLiveCloudNotificationEvent(event(row({ id: "n-2", eventId: "e-3", title: "Chen Li mentioned Platform", metadata: { sequence: 43, teamId: "t-1", teamName: "Platform" } }))));
		expect(mocks.show).toHaveBeenCalledTimes(1);
		mocks.preferences = { mentions: true, teamMentions: false };
		view.refresh();
		act(() => publishLiveCloudNotificationEvent(event(row({ id: "n-3", eventId: "e-4", metadata: { sequence: 44, teamId: "t-1" } }))));
		expect(mocks.show).toHaveBeenCalledTimes(1);
	});

	it("does not alert while that session is on screen in the focused window", () => {
		mocks.params = { sessionId: "session-1", hostId: undefined };
		vi.spyOn(document, "hasFocus").mockReturnValue(true);
		renderRuntime();
		act(() => publishLiveCloudNotificationEvent(event(row())));
		expect(mocks.show).not.toHaveBeenCalled();
		// Another session on screen still alerts (the main process holds toasts while focused).
		act(() => publishLiveCloudNotificationEvent(event(row({ id: "n-9", eventId: "e-9", sessionId: "session-2" }))));
		expect(mocks.show).toHaveBeenCalledTimes(1);
	});

	it("alerts for a reply in an aside, and again for a newer one, following New replies in asides I'm in", () => {
		const view = renderRuntime();
		act(() => publishLiveCloudNotificationEvent(event(replyRow())));
		expect(mocks.prefetch).toHaveBeenCalledWith(expect.anything(), expect.anything(), "https://cp.test", expect.objectContaining({ kind: "aside_reply", asideId: "a-1", sequence: 42 }));
		expect(mocks.show).toHaveBeenCalledWith(expect.objectContaining({
			id: "cloud-mention:n-5", title: "Priya Nair replied in an aside", type: "aside_reply", alertWhenFocused: true, tag: "cloud-aside:a-1",
		}));
		// One row per aside: a newer reply replaces it and alerts again.
		act(() => publishLiveCloudNotificationEvent(event(replyRow({ eventId: "e-6", body: "Merging now." }))));
		expect(mocks.show).toHaveBeenCalledTimes(2);
		mocks.preferences = { mentions: true, teamMentions: true, asideReplies: false };
		view.refresh();
		act(() => publishLiveCloudNotificationEvent(event(replyRow({ eventId: "e-7" }))));
		expect(mocks.show).toHaveBeenCalledTimes(2);
		expect(mocks.prefetch).toHaveBeenCalledTimes(3);
	});

	it("alerts while AO is focused on another session, never for the one on screen", () => {
		mocks.params = { sessionId: "session-2", hostId: undefined };
		vi.spyOn(document, "hasFocus").mockReturnValue(true);
		const view = renderRuntime();
		act(() => publishLiveCloudNotificationEvent(event(replyRow())));
		expect(mocks.show).toHaveBeenCalledTimes(1);
		expect(mocks.show).toHaveBeenLastCalledWith(expect.objectContaining({ watched: false, alertWhenFocused: true }));
		mocks.params = { sessionId: "session-1", hostId: undefined };
		view.refresh();
		act(() => publishLiveCloudNotificationEvent(event(replyRow({ eventId: "e-8" }))));
		act(() => publishLiveCloudNotificationEvent(event(row({ eventId: "e-9" }))));
		expect(mocks.show).toHaveBeenCalledTimes(1);
	});

	it("opens the session with the aside open when a reply's alert is clicked", () => {
		renderRuntime();
		act(() => publishLiveCloudNotificationEvent(event(replyRow())));
		act(() => { for (const listener of mocks.clickListeners) listener("cloud-mention:n-5"); });
		expect(mocks.navigate).toHaveBeenCalledWith({ to: "/projects/$projectId/sessions/$sessionId", params: { projectId: "project-1", sessionId: "session-1" } });
		expect(peekOpenAside("session-1")).toMatchObject({ asideId: "a-1", focusKey: expect.any(Number) });
		expect(peekMentionFocus()).toMatchObject({ sessionId: "session-1", sequence: 42, asideId: "a-1" });
	});

	it("opens a mention on its aside, with one toast per aside", () => {
		renderRuntime();
		act(() => publishLiveCloudNotificationEvent(event(row({ metadata: { authorName: "Chen Li", sequence: 42, asideId: "a-1" } }))));
		act(() => publishLiveCloudNotificationEvent(event(row({ id: "n-6", eventId: "e-6", metadata: { authorName: "Dana Kim", sequence: 57, asideId: "a-2" } }))));
		expect(mocks.show.mock.calls.map(([alert]) => alert.tag)).toEqual(["cloud-aside:a-1", "cloud-aside:a-2"]);
		act(() => { for (const listener of mocks.clickListeners) listener("cloud-mention:n-1"); });
		expect(peekOpenAside("session-1")?.asideId).toBe("a-1");
	});

	it("alerts for a V2 orchestrator's message even without mentions and opens its page", () => {
		offered.mentions = false;
		renderRuntime();
		const told = row({ id: "n-9", type: "orchestrator_message", title: "Nova", body: "Preview is ready.", metadata: { turnId: "t-1" } });
		act(() => publishLiveCloudNotificationEvent(event(told)));
		expect(mocks.show).toHaveBeenCalledWith(expect.objectContaining({ id: "cloud-mention:n-9", title: "Nova", body: "Preview is ready." }));
		act(() => mocks.clickListeners.forEach((listener) => listener("cloud-mention:n-9")));
		expect(mocks.navigate).toHaveBeenCalledWith({ to: "/orchestrators/$orchestratorId", params: { orchestratorId: "project-1" } });
	});

	it("stays quiet about the orchestrator's message on its own page, not about a mention in a worker of the same project", () => {
		vi.spyOn(document, "hasFocus").mockReturnValue(true);
		mocks.params = { orchestratorId: "project-1" };
		renderRuntime();
		act(() => publishLiveCloudNotificationEvent(event(row({ id: "n-9", type: "orchestrator_message", metadata: { turnId: "t-1" } }))));
		expect(mocks.show).not.toHaveBeenCalled();
		act(() => publishLiveCloudNotificationEvent(event(row({ eventId: "e-9" }))));
		expect(mocks.show).toHaveBeenCalledWith(expect.objectContaining({ id: "cloud-mention:n-1" }));
	});

	it("never alerts for other kinds", () => {
		renderRuntime();
		act(() => publishLiveCloudNotificationEvent(event(row({ type: "pr_merged" }))));
		expect(mocks.show).not.toHaveBeenCalled();
		expect(mocks.prefetch).not.toHaveBeenCalled();
	});

	it("opens the session at the message when the alert is clicked", () => {
		renderRuntime();
		act(() => publishLiveCloudNotificationEvent(event(row())));
		act(() => { for (const listener of mocks.clickListeners) listener("cloud-mention:n-1"); });
		expect(mocks.navigate).toHaveBeenCalledWith({ to: "/projects/$projectId/sessions/$sessionId", params: { projectId: "project-1", sessionId: "session-1" } });
		expect(peekMentionFocus()).toMatchObject({ sessionId: "session-1", sequence: 42 });
	});
});

describe("threads", () => {
	it("open a thread's notification in the Threads view when the control plane has it", async () => {
		mocks.client.countMyUnreadCommentThreads.mockResolvedValue({ count: 1 });
		const view = renderRuntime();
		// The runtime learns the view exists from the badge's count.
		await vi.waitFor(() => expect(mocks.client.countMyUnreadCommentThreads).toHaveBeenCalled());
		await act(async () => { await Promise.resolve(); });
		view.refresh();
		act(() => publishLiveCloudNotificationEvent(event(replyRow())));
		act(() => { for (const listener of mocks.clickListeners) listener("cloud-mention:n-5"); });
		expect(mocks.navigate).toHaveBeenCalledWith({ to: "/threads" });
		expect(peekThreadInView()).toMatchObject({ orgId: "org-1", sessionId: "session-1", asideId: "a-1", projectId: "project-1", focusKey: expect.any(Number) });
		// Not the session: nothing opens beside a conversation.
		expect(peekOpenAside("session-1")).toBeUndefined();
	});

	it("open in their session at a message, with the thread beside it", () => {
		let open: ReturnType<typeof useOpenThreadInSession> | undefined;
		function Probe() {
			open = useOpenThreadInSession();
			return null;
		}
		render(<QueryClientProvider client={new QueryClient()}><Probe /></QueryClientProvider>);
		act(() => open!({ orgId: "org-1", projectId: "project-1", sessionId: "session-1", asideId: "c-1", sequence: 41 }));
		expect(mocks.navigate).toHaveBeenCalledWith({ to: "/projects/$projectId/sessions/$sessionId", params: { projectId: "project-1", sessionId: "session-1" } });
		// The pane opens without taking the caret: the person came to read.
		expect(peekOpenAside("session-1")).toEqual({ asideId: "c-1" });
		expect(peekMentionFocus()).toMatchObject({ sessionId: "session-1", sequence: 41, asideId: "c-1", body: "" });
	});
});
