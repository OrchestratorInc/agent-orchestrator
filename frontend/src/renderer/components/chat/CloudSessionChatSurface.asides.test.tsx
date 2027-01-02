import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { cloudAsideKey, cloudAsidesKey, peekOpenAside, resetOpenAsides, openAside } from "../../lib/cloud-asides";
import { cloudChatEventsKey } from "../../lib/cloud-chat-history";
import type { CloudCpAsideThread, CloudCpClientEvent, CloudCpNotification } from "../../lib/cloud-cp/types";
import { clearMentionFocus, mentionMessageId, mentionOpenTarget, peekMentionFocus, requestMentionFocus } from "../../lib/cloud-mention-open";
import { cloudInboxQueryKey, resetCloudInboxSupport } from "../../lib/cloud-notifications";
import type { ConversationActivity, ConversationMessage } from "../../types/conversation";
import type { WorkspaceSession } from "../../types/workspace";
import { deleteBackwardInLexicalEditor, typeInLexicalEditor } from "../../test/lexical";
import { TooltipProvider } from "../ui/tooltip";
import type { CommentMarkers } from "./AsideMarker";
import { CloudSessionChatSurface, toSnapshot } from "./CloudSessionChatSurface";

const cloudMocks = vi.hoisted(() => ({
	listChatEvents: vi.fn(),
	sendSessionMessage: vi.fn(),
	steerTurn: vi.fn(),
	listChatModels: vi.fn(),
	listUserAgentModels: vi.fn(),
	listMentionCandidates: vi.fn(),
	listSessionAsides: vi.fn(),
	getSessionAside: vi.fn(),
	replyToSessionAside: vi.fn(),
	markSessionAsideRead: vi.fn(),
	muteSessionAside: vi.fn(),
	createSessionAside: vi.fn(),
	resolveSessionAside: vi.fn(),
	reopenSessionAside: vi.fn(),
	editSessionAsideReply: vi.fn(),
	deleteSessionAsideReply: vi.fn(),
	me: vi.fn(),
	chatProps: vi.fn(),
	markers: undefined as CommentMarkers | undefined,
}));
const BASE = "https://cp.test";
// The sign-in's own id; on a WorkOS deployment it is the identity provider's, not the control plane's.
const signIn = vi.hoisted(() => ({ userId: "u-priya" }));
vi.mock("../../hooks/useCloudCp", () => ({
	useCloudCp: () => ({ ready: true, client: cloudMocks, baseUrl: BASE, userId: signIn.userId }),
}));
/** GET /me: the control plane's own user id for the person signed in. */
const meAs = (id: string) => ({ user: { id, email: "someone@example.com", displayName: "Priya Shah", authProvider: "workos" }, organizations: [] });
// The control plane offers mentions and comment threads unless a test says it does not.
const offering = vi.hoisted(() => ({ features: ["mentions"] as string[] }));
vi.mock("../../hooks/useCloudOffering", () => ({ useCloudOffering: () => offering }));
vi.mock("../../hooks/useCloudOrg", () => ({ useCloudOrg: () => ({ org: { id: "org-1", displayName: "Northwind", slug: "northwind", role: "member" } }) }));
// The chat itself is stood in for: it shows the aside pane it is handed, and
// reports the aside icons' state the surface gives the timeline.
vi.mock("./ChatWorkspace", async () => {
	const { useContext } = await import("react");
	const { CommentMarkersContext } = await import("./AsideMarker");
	return {
		ChatWorkspace: (props: { sidePane?: ReactNode }) => {
			cloudMocks.chatProps(props);
			cloudMocks.markers = useContext(CommentMarkersContext);
			return <div data-testid="cloud-chat">{props.sidePane}</div>;
		},
	};
});

const session = {
	id: "session-1",
	workspaceId: "project-1",
	workspaceName: "checkout-service",
	title: "Fix flaky payment retry test",
	provider: "codex",
	kind: "worker",
	mode: "chat",
	status: "working",
	runtimeConnected: true,
	updatedAt: "2026-11-13T10:00:00Z",
	prs: [],
	cloud: { orgId: "org-1" },
} satisfies WorkspaceSession;

const at = "2026-11-13T10:00:00Z";
const ROOT_TEXT = "Can you check the retry backoff before we merge? @Priya Shah @Platform";
const rootMentions = [{ kind: "person", id: "u-priya", name: "Priya Shah" }, { kind: "team", id: "t-platform", name: "Platform" }];
const tagged: CloudCpClientEvent = {
	sessionId: session.id, sequence: 42, type: "chat.user_message",
	payload: { text: ROOT_TEXT, turnId: "turn-2", authorUserId: "u-chen", authorName: "Chen Li", mentions: rootMentions, asideId: "a-1" },
	createdAt: at,
};
const replyEvent = (sequence: number, replyId: string, text: string, author = { id: "u-marco", name: "Marco Rossi" }): CloudCpClientEvent => ({
	sessionId: session.id, sequence, type: "chat.aside_reply", createdAt: at,
	payload: { asideId: "a-1", replyId, text, mentions: [], authorUserId: author.id, authorName: author.name, createdAt: at },
});
const events: CloudCpClientEvent[] = [
	{ sessionId: session.id, sequence: 40, type: "chat.user_message", payload: { text: "The payment retry test fails about 1 run in 20.", turnId: "turn-1", authorUserId: "u-marco", authorName: "Marco Rossi" }, createdAt: at },
	{ sessionId: session.id, sequence: 41, type: "chat.assistant_delta", payload: { text: "The retry uses a real backoff.", turnId: "turn-1", itemId: "reply" }, createdAt: at },
	tagged,
	replyEvent(43, "r-1", "Looking now. The 2 s backoff was set when the gateway rate limited us."),
];

const thread: CloudCpAsideThread = {
	aside: { asideId: "a-1", anchor: { sequence: 42, turnId: "turn-2" }, replyCount: 1, lastReplyAt: at, unread: true, muted: false },
	message: { sequence: 42, turnId: "turn-2", text: ROOT_TEXT, mentions: rootMentions as CloudCpAsideThread["message"]["mentions"], authorUserId: "u-chen", authorName: "Chen Li", createdAt: at },
	replies: [{ replyId: "r-1", asideId: "a-1", text: "Looking now. The 2 s backoff was set when the gateway rate limited us.", mentions: [], authorUserId: "u-marco", authorName: "Marco Rossi", createdAt: at }],
	hasMore: false,
};

type ChatProps = { snapshot: { items: Array<ConversationMessage | ConversationActivity> }; onSend: (...args: unknown[]) => Promise<unknown>; sidePane?: ReactNode; canAskAgent?: boolean; focusMessage?: { messageId: string; key: string | number } };
const firstProps = () => cloudMocks.chatProps.mock.calls[0]?.[0] as ChatProps;
const lastProps = () => cloudMocks.chatProps.mock.lastCall?.[0] as ChatProps;

function renderSurface(queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } }), shown: WorkspaceSession = session) {
	const view = render(
		<QueryClientProvider client={queryClient}>
			<TooltipProvider>
				<CloudSessionChatSurface session={shown} />
			</TooltipProvider>
		</QueryClientProvider>,
	);
	return { queryClient, view };
}

beforeEach(() => {
	signIn.userId = "u-priya";
	cloudMocks.me.mockReset().mockResolvedValue(meAs("u-priya"));
	localStorage.clear();
	offering.features = ["mentions"];
	resetCloudInboxSupport();
	resetOpenAsides();
	const pending = peekMentionFocus();
	if (pending) clearMentionFocus(pending.sessionId, pending.nonce);
	cloudMocks.markers = undefined;
	cloudMocks.chatProps.mockClear();
	cloudMocks.listChatModels.mockReset().mockResolvedValue({ models: [] });
	cloudMocks.listUserAgentModels.mockReset().mockResolvedValue({ models: [] });
	cloudMocks.listChatEvents.mockReset().mockResolvedValue({ events, hasMore: false, nextAfter: 43, hasOlder: false });
	cloudMocks.sendSessionMessage.mockReset().mockResolvedValue({ event: tagged });
	cloudMocks.steerTurn.mockReset();
	cloudMocks.listMentionCandidates.mockReset().mockResolvedValue({ people: [{ userId: "u-nair", name: "Priya Nair", present: false, inSession: false }], teams: [] });
	cloudMocks.listSessionAsides.mockReset().mockResolvedValue({ items: [thread.aside] });
	cloudMocks.getSessionAside.mockReset().mockResolvedValue(thread);
	cloudMocks.replyToSessionAside.mockReset().mockImplementation(async (_org: string, _session: string, asideId: string, body: { text: string; clientMessageId: string }) => ({
		reply: { replyId: `r-${body.clientMessageId}`, asideId, text: body.text, mentions: [], authorUserId: "u-priya", authorName: "Priya Shah", createdAt: at },
	}));
	cloudMocks.markSessionAsideRead.mockReset().mockResolvedValue({ ...thread.aside, unread: false });
	cloudMocks.muteSessionAside.mockReset().mockImplementation(async (_o: string, _s: string, _a: string, muted: boolean) => ({ ...thread.aside, muted }));
	cloudMocks.createSessionAside.mockReset();
	cloudMocks.resolveSessionAside.mockReset().mockImplementation(async () => ({ ...thread.aside, unread: false, resolvedAt: at, resolvedBy: { userId: "u-priya", name: "Priya Shah" } }));
	cloudMocks.reopenSessionAside.mockReset().mockImplementation(async () => ({ ...thread.aside, unread: false }));
	cloudMocks.editSessionAsideReply.mockReset();
	cloudMocks.deleteSessionAsideReply.mockReset().mockResolvedValue(undefined);
	vi.spyOn(document, "hasFocus").mockReturnValue(true);
});

describe("the conversation", () => {
	it("draws a tagged message with its aside, and keeps every reply out of the conversation", () => {
		const snapshot = toSnapshot(session, events, "u-priya");
		const message = snapshot.items.find((item): item is ConversationMessage => item.kind === "message" && item.sequence === 42);
		expect(message).toMatchObject({ asideId: "a-1", mentions: rootMentions });
		// The reply is between people: nothing of it is in the conversation the agent's turns make up.
		expect(JSON.stringify(snapshot.items)).not.toContain("Looking now");
		expect(snapshot.items.some((item) => item.sequence === 43)).toBe(false);
	});

	it("keeps a tagged steer's aside", () => {
		const steered: CloudCpClientEvent[] = [
			{ sessionId: session.id, sequence: 1, type: "chat.user_message", payload: { text: "Go", turnId: "turn-1" }, createdAt: at },
			{ sessionId: session.id, sequence: 2, type: "chat.turn_started", payload: { turnId: "turn-1" }, createdAt: at },
			{ sessionId: session.id, sequence: 3, type: "chat.turn_steered", payload: { turnId: "turn-1", text: "@Platform check this", clientMessageId: "c-1", mentions: [rootMentions[1]], asideId: "a-2" }, createdAt: at },
		];
		const steer = toSnapshot(session, steered).items.find((item): item is ConversationActivity => item.kind === "activity" && item.detail?.event === "steer");
		expect(steer?.detail?.asideId).toBe("a-2");
	});

	it("finds a steer's aside on the event its request returned, by clientMessageId", () => {
		const steered: CloudCpClientEvent[] = [
			{ sessionId: session.id, sequence: 1, type: "chat.user_message", payload: { text: "Go", turnId: "turn-1" }, createdAt: at },
			{ sessionId: session.id, sequence: 2, type: "chat.turn_started", payload: { turnId: "turn-1" }, createdAt: at },
			{ sessionId: session.id, sequence: 3, type: "chat.turn_steer_requested", payload: { turnId: "turn-1", text: "@Platform check this", clientMessageId: "c-7", mentions: [rootMentions[1]], asideId: "a-7" }, createdAt: at },
			{ sessionId: session.id, sequence: 4, type: "chat.turn_steered", payload: { turnId: "turn-1", text: "@Platform check this", clientMessageId: "c-7", mentions: [rootMentions[1]] }, createdAt: at },
		];
		const steer = toSnapshot(session, steered).items.find((item): item is ConversationActivity => item.kind === "activity" && item.detail?.event === "steer");
		expect(steer?.detail?.asideId).toBe("a-7");
	});

	it("gives a message's comment icon its unread state from the session's threads", async () => {
		renderSurface();
		await waitFor(() => expect(cloudMocks.markers?.forMessage(42, "a-1")?.state).toBe("unread"));
		expect(cloudMocks.listSessionAsides).toHaveBeenCalledWith("org-1", session.id, expect.anything());
		expect(cloudMocks.markers?.forMessage(40)).toBeUndefined();
	});

	it("reads no threads and draws no comments, margin icons, highlights or pane while mentions are not offered", async () => {
		offering.features = [];
		openAside(session.id, "a-1");
		renderSurface();
		await waitFor(() => expect(cloudMocks.chatProps).toHaveBeenCalled());
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(cloudMocks.listSessionAsides).not.toHaveBeenCalled();
		// No markers: no comment icons, highlights, hover or selection Comment.
		expect(cloudMocks.markers).toBeUndefined();
		expect(lastProps().sidePane).toBeUndefined();
		expect(screen.queryByTestId("aside-pane")).toBeNull();
	});

	it("names a tagged steer's author from its thread, as steer events carry none", async () => {
		const steerAside = { asideId: "a-9", anchor: { sequence: 44, turnId: "turn-2", kind: "steer" as const }, replyCount: 0, unread: false, muted: false, origin: "tag" as const };
		cloudMocks.listChatEvents.mockResolvedValue({
			events: [...events, { sessionId: session.id, sequence: 44, type: "chat.turn_steer_requested", payload: { turnId: "turn-2", text: "Check this too", clientMessageId: "c-9", mentions: [rootMentions[0]], asideId: "a-9" }, createdAt: at }],
			hasMore: false, nextAfter: 44, hasOlder: false,
		});
		cloudMocks.listSessionAsides.mockResolvedValue({ items: [thread.aside, steerAside] });
		cloudMocks.getSessionAside.mockImplementation(async (_o: string, _s: string, asideId: string) => (asideId === "a-9"
			? { aside: steerAside, message: { kind: "steer", sequence: 44, turnId: "turn-2", text: "Check this too", mentions: [rootMentions[0]], authorUserId: "u-ben", authorName: "Ben Synth", createdAt: at }, replies: [], hasMore: false }
			: thread));
		cloudMocks.markSessionAsideRead.mockImplementation(async (_o: string, _s: string, asideId: string) => (asideId === "a-9" ? steerAside : { ...thread.aside, unread: false }));
		openAside(session.id, "a-9");
		renderSurface();
		const pane = await screen.findByTestId("aside-pane");
		await waitFor(() => expect(pane.querySelector("[data-aside-entry]")).toHaveTextContent("Check this too"));
		await waitFor(() => expect(pane.querySelector("[data-aside-entry]")).toHaveTextContent("Ben Synth"));
		expect(pane.querySelector("[data-aside-entry] [data-person-avatar]")).not.toHaveTextContent("?");
	});

	it("goes to a tagged message from its thread, as from a comment thread", async () => {
		const user = userEvent.setup();
		const scroll = vi.fn();
		const row = document.createElement("div");
		row.innerHTML = '<div data-chat-aside="a-1"><div data-chat-aside-box="">tagged</div></div>';
		row.querySelector<HTMLElement>("[data-chat-aside]")!.scrollIntoView = scroll;
		document.body.append(row);
		try {
			openAside(session.id, "a-1");
			renderSurface();
			const pane = await screen.findByTestId("aside-pane");
			await user.click(await within(pane).findByRole("button", { name: "Jump to message" }));
			expect(scroll).toHaveBeenCalled();
			expect(row.querySelector("[data-chat-aside-box]")).toHaveAttribute("data-chat-flash");
		} finally {
			row.remove();
		}
	});

	it("draws no comments on a control plane without them", async () => {
		const { CloudCpError } = await import("../../lib/cloud-cp/errors");
		cloudMocks.listSessionAsides.mockRejectedValue(new CloudCpError("not found", { status: 404 }));
		renderSurface();
		await waitFor(() => expect(cloudMocks.listSessionAsides).toHaveBeenCalled());
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(cloudMocks.markers).toBeUndefined();
	});

	it("keeps comment events and resolves out of the conversation", () => {
		const withState: CloudCpClientEvent[] = [
			...events,
			{ sessionId: session.id, sequence: 44, type: "chat.aside_created", payload: { asideId: "c-1", anchor: { sequence: 41, kind: "agent_message" }, quote: "real backoff", origin: "comment", startedBy: { userId: "u-marco", name: "Marco Rossi" }, createdAt: at }, createdAt: at },
			{ sessionId: session.id, sequence: 45, type: "chat.aside_reply_edited", payload: { asideId: "c-1", replyId: "r-9", text: "edited secret words", mentions: [], editedAt: at }, createdAt: at },
			{ sessionId: session.id, sequence: 46, type: "chat.aside_resolved", payload: { asideId: "c-1", resolvedBy: { userId: "u-marco", name: "Marco Rossi" }, resolvedAt: at, sentToAgent: false }, createdAt: at },
		];
		const snapshot = toSnapshot(session, withState, "u-priya");
		expect(JSON.stringify(snapshot.items)).not.toContain("edited secret words");
		expect(snapshot.items.some((item) => (item.sequence ?? 0) >= 44)).toBe(false);
	});

	it("reads an edited thread send as its new text, not the thread its card showed", () => {
		const sent: CloudCpClientEvent = {
			sessionId: session.id, sequence: 50, type: "chat.user_message", createdAt: at,
			payload: { text: "Comment thread on: real backoff", turnId: "turn-3", authorUserId: "u-priya", authorName: "Priya Shah", fromAside: { asideId: "c-1", anchorKind: "agent_message", comments: [{ authorName: "Marco Rossi", text: "Use jitter" }] } },
		};
		const edited: CloudCpClientEvent = { sessionId: session.id, sequence: 51, type: "chat.user_message_edited", payload: { turnId: "turn-3", text: "Just add jitter." }, createdAt: at };
		const message = toSnapshot(session, [...events, sent, edited], "u-priya").items.find((item): item is ConversationMessage => item.kind === "message" && item.sequence === 50);
		expect(message?.text).toBe("Just add jitter.");
		expect(message?.fromAside).toBeUndefined();
	});	it("draws a message Also send to agent sent as its thread", () => {
		const sent: CloudCpClientEvent = {
			sessionId: session.id, sequence: 50, type: "chat.user_message", createdAt: at,
			payload: {
				text: "Comment thread on: real backoff\nMarco Rossi: Use jitter\nPriya Shah: Agreed", turnId: "turn-3", authorUserId: "u-priya", authorName: "Priya Shah",
				fromAside: { asideId: "c-1", quote: "real backoff", anchorKind: "agent_message", comments: [{ authorName: "Marco Rossi", text: "Use jitter" }, { authorName: "Priya Shah", text: "Agreed" }] },
			},
		};
		const message = toSnapshot(session, [...events, sent], "u-priya").items.find((item): item is ConversationMessage => item.kind === "message" && item.sequence === 50);
		expect(message?.fromAside).toEqual({ asideId: "c-1", quote: "real backoff", comments: [{ authorName: "Marco Rossi", text: "Use jitter" }, { authorName: "Priya Shah", text: "Agreed" }] });
	});
});

describe("the caches it shares", () => {
	it("reads the inbox and the thread list without taking over their queries, so a live refresh still reads them", async () => {
		const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const inboxKey = cloudInboxQueryKey(BASE, "u-priya");
		const readInbox = vi.fn().mockResolvedValue({ items: [], unreadCount: 0, latestSequence: 1 });
		// The shell's bell keeps the inbox live: the one reader of it that fetches.
		function Bell() {
			useQuery({ queryKey: inboxKey, queryFn: readInbox });
			return null;
		}
		openAside(session.id, "a-1");
		render(
			<QueryClientProvider client={queryClient}>
				<TooltipProvider>
					<Bell />
					<CloudSessionChatSurface session={session} />
				</TooltipProvider>
			</QueryClientProvider>,
		);
		await screen.findByTestId("aside-pane");
		await waitFor(() => expect(readInbox).toHaveBeenCalledTimes(1));
		// Read once, and once more against the first history (it holds thread events).
		await waitFor(() => expect(cloudMocks.listSessionAsides).toHaveBeenCalledTimes(2));
		// A notification arrives: the bell reads the inbox again, and the thread list is read again.
		await act(() => queryClient.invalidateQueries({ queryKey: inboxKey }));
		await act(() => queryClient.invalidateQueries({ queryKey: cloudAsidesKey("org-1", session.id) }));
		expect(readInbox).toHaveBeenCalledTimes(2);
		expect(queryClient.getQueryState(inboxKey)?.status).toBe("success");
		expect(cloudMocks.listSessionAsides).toHaveBeenCalledTimes(3);
		expect(errors.mock.calls.flat().map(String).join(" ")).not.toMatch(/No queryFn|skipToken/);
		errors.mockRestore();
	});
});

describe("opening an aside", () => {
	it("opens the sender's pane on the new aside when a tagged message is sent", async () => {
		renderSurface();
		await waitFor(() => expect(cloudMocks.chatProps).toHaveBeenCalled());
		expect(screen.queryByTestId("aside-pane")).toBeNull();
		await act(async () => {
			await lastProps().onSend(ROOT_TEXT, undefined, "client-1", undefined, undefined, undefined, [
				{ kind: "person", id: "u-priya", name: "Priya Shah" },
				{ kind: "team", id: "t-platform", name: "Platform" },
			]);
		});
		// The message went to the agent like any other.
		expect(cloudMocks.sendSessionMessage).toHaveBeenCalledWith("org-1", session.id, expect.objectContaining({ text: ROOT_TEXT }), { idempotencyKey: "client-1" });
		const pane = await screen.findByTestId("aside-pane");
		// The header is the session's title alone; "Comment" names the pane for assistive tech only.
		expect(pane).toHaveAccessibleName("Comment");
		expect(pane.querySelector("[data-comment-pane-title]")).toHaveTextContent(/^Fix flaky payment retry test$/);
		expect(within(pane).queryByText("Comment")).toBeNull();
		await waitFor(() => expect(cloudMocks.markers?.forMessage(42, "a-1")?.state).toBe("active"));
		// Its reply box takes the caret.
		await waitFor(() => expect(document.activeElement).toBe(within(pane).getByRole("combobox", { name: "Reply to the comment" })));
	});

	it("opens and closes from the comment icon, and from the pane's close button", async () => {
		renderSurface();
		await waitFor(() => expect(cloudMocks.markers?.forMessage(42, "a-1")).toBeDefined());
		const toggle = () => act(() => cloudMocks.markers!.openMessage(42, cloudMocks.markers!.forMessage(42, "a-1")!));
		toggle();
		const pane = await screen.findByTestId("aside-pane");
		expect(peekOpenAside(session.id)?.asideId).toBe("a-1");
		toggle();
		expect(screen.queryByTestId("aside-pane")).toBeNull();
		toggle();
		fireEvent.click(within(await screen.findByTestId("aside-pane")).getByRole("button", { name: "Close" }));
		expect(screen.queryByTestId("aside-pane")).toBeNull();
		expect(pane).not.toBeInTheDocument();
	});

	it("shows the tagged message and the comments, with no footer note, and marks the thread read", async () => {
		openAside(session.id, "a-1");
		renderSurface();
		const pane = await screen.findByTestId("aside-pane");
		await waitFor(() => expect(pane.querySelectorAll("[data-aside-entry]")).toHaveLength(2));
		expect(pane.querySelector("[data-aside-divider]")).toBeNull();
		expect(pane).not.toHaveTextContent("The agent doesn't read");
		const entries = pane.querySelectorAll("[data-aside-entry]");
		expect(entries[0]).toHaveTextContent("Chen Li");
		expect(entries[0]).toHaveTextContent("Can you check the retry backoff before we merge?");
		expect(entries[0]?.querySelectorAll("[data-mention-chip]")).toHaveLength(2);
		expect(entries[1]).toHaveTextContent("Marco Rossi");
		expect(entries[1]).toHaveTextContent("Looking now.");
		await waitFor(() => expect(cloudMocks.markSessionAsideRead).toHaveBeenCalledWith("org-1", session.id, "a-1"));
		await waitFor(() => expect(cloudMocks.markers?.forMessage(42, "a-1")?.state).toBe("active"));
	});

	it("adds replies from the session's stream as they arrive, and reads them while watched", async () => {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		openAside(session.id, "a-1");
		renderSurface(queryClient);
		const pane = await screen.findByTestId("aside-pane");
		await waitFor(() => expect(cloudMocks.markSessionAsideRead).toHaveBeenCalledTimes(1));
		act(() => {
			queryClient.setQueryData<CloudCpClientEvent[]>(cloudChatEventsKey("org-1", session.id), (current) => [
				...(current ?? []),
				replyEvent(44, "r-2", "Platform owns that limit. I'd keep 1 s with jitter.", { id: "u-dana", name: "Dana Kim" }),
			]);
		});
		await waitFor(() => expect(within(pane).getByText("Platform owns that limit. I'd keep 1 s with jitter.")).toBeInTheDocument());
		await waitFor(() => expect(cloudMocks.markSessionAsideRead).toHaveBeenCalledTimes(2));
	});

	it("opens a notification onto its aside instantly, from what its arrival read into the cache", () => {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		queryClient.setQueryData(cloudChatEventsKey("org-1", session.id), events);
		queryClient.setQueryData(cloudAsideKey("org-1", session.id, "a-1"), thread);
		const row: CloudCpNotification = {
			id: "n-5", source: "cloud", orgId: "org-1", projectId: "project-1", sessionId: session.id, type: "aside_reply",
			title: "Marco Rossi replied in an aside", body: "Looking now.", status: "unread",
			metadata: { asideId: "a-1", replyId: "r-1", authorName: "Marco Rossi", sequence: 42 }, createdAt: at, updatedAt: at,
		};
		const target = mentionOpenTarget(row)!;
		openAside(target.sessionId, target.asideId!);
		requestMentionFocus(target);
		renderSurface(queryClient);
		// The very first frame has the pane open with the message and its reply.
		expect(firstProps().sidePane).toBeTruthy();
		const pane = screen.getByTestId("aside-pane");
		expect(within(pane).getByText("Looking now. The 2 s backoff was set when the gateway rate limited us.")).toBeInTheDocument();
	});
});

describe("replying", () => {
	it("sends a reply with its mentions to the aside, and nothing to the agent", async () => {
		const user = userEvent.setup();
		openAside(session.id, "a-1");
		renderSurface();
		const pane = await screen.findByTestId("aside-pane");
		const box = within(pane).getByRole("combobox", { name: "Reply to the comment" });
		await typeInLexicalEditor(box, "@Pri");
		await user.click(await within(pane).findByRole("option", { name: /Priya Nair/ }));
		await typeInLexicalEditor(box, "can you review?");
		await user.keyboard("{Enter}");
		await waitFor(() => expect(cloudMocks.replyToSessionAside).toHaveBeenCalledTimes(1));
		expect(cloudMocks.replyToSessionAside).toHaveBeenCalledWith("org-1", session.id, "a-1", {
			text: "@Priya Nair can you review?",
			mentions: [{ kind: "person", userId: "u-nair" }],
			clientMessageId: expect.any(String),
		});
		expect(cloudMocks.listMentionCandidates).toHaveBeenCalledWith("org-1", session.id, expect.objectContaining({ q: "Pri" }), expect.anything());
		// The agent never reads an aside.
		expect(cloudMocks.sendSessionMessage).not.toHaveBeenCalled();
		expect(cloudMocks.steerTurn).not.toHaveBeenCalled();
		await waitFor(() => expect(pane.querySelectorAll("[data-aside-entry]")).toHaveLength(3));
	});

	it("sends no mention for a chip with letters typed against it, which reads as plain text", async () => {
		const user = userEvent.setup();
		openAside(session.id, "a-1");
		renderSurface();
		const pane = await screen.findByTestId("aside-pane");
		const box = within(pane).getByRole("combobox", { name: "Reply to the comment" });
		await typeInLexicalEditor(box, "Ask @Pri");
		await user.click(await within(pane).findByRole("option", { name: /Priya Nair/ }));
		await waitFor(() => expect(box.querySelector('[data-composer-token="person"]')).not.toBeNull());
		// The space after the chip goes, and letters follow it directly.
		await deleteBackwardInLexicalEditor(box);
		await typeInLexicalEditor(box, "x please");
		await waitFor(() => expect(box.querySelector('[data-composer-token="person"]')).toBeNull());
		await user.keyboard("{Enter}");
		await waitFor(() => expect(cloudMocks.replyToSessionAside).toHaveBeenCalledTimes(1));
		expect(cloudMocks.replyToSessionAside).toHaveBeenCalledWith("org-1", session.id, "a-1", { text: "Ask @Priya Nairx please", clientMessageId: expect.any(String) });
	});

	it("lets only people who can prompt the agent ask it about a selection", async () => {
		renderSurface(undefined, { ...session, cloud: { orgId: "org-1", shared: true } });
		await waitFor(() => expect(lastProps()?.canAskAgent).toBe(false));
	});

	it("lets someone who can prompt the agent ask it about a selection", async () => {
		renderSurface();
		await waitFor(() => expect(lastProps()?.canAskAgent).toBe(true));
	});

	it("lets a viewer reply, with no composer lease", async () => {
		const user = userEvent.setup();
		openAside(session.id, "a-1");
		renderSurface(undefined, { ...session, cloud: { orgId: "org-1", shared: true } });
		const pane = await screen.findByTestId("aside-pane");
		await typeInLexicalEditor(within(pane).getByRole("combobox", { name: "Reply to the comment" }), "Good enough for now.");
		await user.keyboard("{Enter}");
		await waitFor(() => expect(cloudMocks.replyToSessionAside).toHaveBeenCalledWith("org-1", session.id, "a-1", expect.objectContaining({ text: "Good enough for now." })));
		expect(cloudMocks.replyToSessionAside.mock.lastCall?.[3]).not.toHaveProperty("composerEpoch");
	});

	it("keeps the draft and says why when a reply is refused", async () => {
		const { CloudCpError } = await import("../../lib/cloud-cp/errors");
		cloudMocks.replyToSessionAside.mockRejectedValue(new CloudCpError("ended", { status: 409, code: "SESSION_TERMINATED" }));
		const user = userEvent.setup();
		openAside(session.id, "a-1");
		renderSurface();
		const pane = await screen.findByTestId("aside-pane");
		await typeInLexicalEditor(within(pane).getByRole("combobox", { name: "Reply to the comment" }), "One more thing");
		await user.keyboard("{Enter}");
		expect(await within(pane).findByRole("alert")).toHaveTextContent("This session ended. Comments are read-only.");
		expect(within(pane).getByRole("combobox", { name: "Reply to the comment" })).toHaveTextContent("One more thing");
	});

	it("takes no replies once the session ended", async () => {
		openAside(session.id, "a-1");
		renderSurface(undefined, { ...session, isTerminated: true });
		const pane = await screen.findByTestId("aside-pane");
		// Read-only: no reply box at all, only why.
		expect(within(pane).queryByRole("button", { name: "Send comment" })).toBeNull();
		expect(within(pane).queryByRole("combobox", { name: "Reply to the comment" })).toBeNull();
		expect(pane.querySelector("[data-comment-read-only]")).toHaveTextContent("This session ended. Comments are read-only.");
		expect(within(pane).queryByRole("button", { name: "Resolve" })).toBeNull();
		expect(within(pane).queryByRole("button", { name: "Reopen" })).toBeNull();
		expect(pane.querySelector("[data-comment-send-to-agent]")).toBeNull();
		expect(within(pane).queryByRole("button", { name: "Mention someone" })).toBeNull();
	});
});

describe("muting", () => {
	it("mutes the thread from the pane's menu, and unmutes it", async () => {
		const user = userEvent.setup();
		openAside(session.id, "a-1");
		renderSurface();
		const pane = await screen.findByTestId("aside-pane");
		await waitFor(() => expect(within(pane).getByRole("button", { name: "Comment options" })).toBeInTheDocument());
		await user.click(within(pane).getByRole("button", { name: "Comment options" }));
		await user.click(await screen.findByRole("menuitem", { name: "Mute thread" }));
		await waitFor(() => expect(cloudMocks.muteSessionAside).toHaveBeenCalledWith("org-1", session.id, "a-1", true));
		await user.click(within(pane).getByRole("button", { name: "Comment options" }));
		await user.click(await screen.findByRole("menuitem", { name: "Unmute thread" }));
		await waitFor(() => expect(cloudMocks.muteSessionAside).toHaveBeenLastCalledWith("org-1", session.id, "a-1", false));
	});
});

// A comment thread (origin `comment`) on the agent's answer, quoting a passage of it.
const commentAside = {
	asideId: "c-1", anchor: { sequence: 41, kind: "agent_message" as const, turnId: "turn-1", itemId: "reply" }, replyCount: 1, lastReplyAt: at,
	unread: false, muted: false, origin: "comment" as const, quote: "real backoff", startedBy: { userId: "u-marco", name: "Marco Rossi" },
};
const commentThread: CloudCpAsideThread = {
	aside: commentAside,
	message: { kind: "agent_message", sequence: 41, turnId: "turn-1", text: "The retry uses a real backoff.", mentions: [], createdAt: at },
	replies: [{ replyId: "cr-1", asideId: "c-1", text: "Should this use jitter?", mentions: [], authorUserId: "u-marco", authorName: "Marco Rossi", createdAt: at }],
	hasMore: false,
};

function withCommentThread() {
	cloudMocks.listSessionAsides.mockResolvedValue({ items: [thread.aside, commentAside] });
	cloudMocks.getSessionAside.mockImplementation(async (_o: string, _s: string, asideId: string) => (asideId === "c-1" ? commentThread : thread));
	cloudMocks.markSessionAsideRead.mockImplementation(async (_o: string, _s: string, asideId: string) => ({ ...(asideId === "c-1" ? commentAside : thread.aside), unread: false }));
}

describe("comment threads", () => {
	it("marks the agent's answer with the thread's quote to highlight", async () => {
		withCommentThread();
		renderSurface();
		await waitFor(() => expect(cloudMocks.markers?.forMessage(41)).toBeDefined());
		expect(cloudMocks.markers!.forMessage(41)).toEqual({ state: "idle", asideIds: ["c-1"], quotes: [{ asideId: "c-1", quote: "real backoff", active: false }] });
		act(() => cloudMocks.markers!.openThread("c-1"));
		await waitFor(() => expect(cloudMocks.markers!.forMessage(41)?.quotes[0]?.active).toBe(true));
		expect(cloudMocks.markers!.forMessage(41)?.state).toBe("active");
	});

	it("draws nothing for a resolved thread", async () => {
		cloudMocks.listSessionAsides.mockResolvedValue({ items: [{ ...commentAside, resolvedAt: at }] });
		renderSurface();
		await waitFor(() => expect(cloudMocks.markers).toBeDefined());
		expect(cloudMocks.markers!.forMessage(41)).toBeUndefined();
	});

	it("shows the quote it is about and its comments, with Resolve", async () => {
		withCommentThread();
		openAside(session.id, "c-1");
		renderSurface();
		const pane = await screen.findByTestId("aside-pane");
		await waitFor(() => expect(pane.querySelector("[data-comment-anchor-block]")).toHaveTextContent("“real backoff”"));
		expect(within(pane).getByRole("button", { name: "Jump to message" })).toBeInTheDocument();
		await waitFor(() => expect(within(pane).getByText("Should this use jitter?")).toBeInTheDocument());
		// A comment thread has no tagged message at its top.
		expect(pane.querySelectorAll("[data-aside-entry]")).toHaveLength(1);
		expect(within(pane).getByRole("button", { name: "Resolve" })).toBeInTheDocument();
	});

	it("resolves without telling the agent, and reopens", async () => {
		const user = userEvent.setup();
		withCommentThread();
		openAside(session.id, "c-1");
		renderSurface();
		const pane = await screen.findByTestId("aside-pane");
		await user.click(await within(pane).findByRole("button", { name: "Resolve" }));
		await waitFor(() => expect(cloudMocks.resolveSessionAside).toHaveBeenCalledWith("org-1", session.id, "c-1"));
		expect(await within(pane).findByText(/Resolved by Priya Shah/)).toBeInTheDocument();
		expect(cloudMocks.sendSessionMessage).not.toHaveBeenCalled();
		await user.click(within(pane).getByRole("button", { name: "Reopen" }));
		await waitFor(() => expect(cloudMocks.reopenSessionAside).toHaveBeenCalledWith("org-1", session.id, "c-1"));
	});

	it("reopens a resolved thread with Reply and reopen, from the server's answer", async () => {
		const user = userEvent.setup();
		const resolvedAside = { ...commentAside, resolvedAt: at, resolvedBy: { userId: "u-marco", name: "Marco Rossi" } };
		cloudMocks.listSessionAsides.mockResolvedValue({ items: [thread.aside, resolvedAside] });
		cloudMocks.getSessionAside.mockImplementation(async (_o: string, _s: string, asideId: string) => (asideId === "c-1" ? { ...commentThread, aside: resolvedAside } : thread));
		cloudMocks.markSessionAsideRead.mockImplementation(async () => ({ ...resolvedAside, unread: false }));
		// The server answers with the whole aside, reopened: it has no resolvedAt at all.
		cloudMocks.replyToSessionAside.mockImplementation(async (_o: string, _s: string, asideId: string, body: { text: string }) => ({
			reply: { replyId: "cr-2", asideId, text: body.text, mentions: [], authorUserId: "u-priya", authorName: "Priya Shah", createdAt: at, sequence: 70 },
			aside: { ...commentAside, replyCount: 2, history: [{ kind: "reopened", actor: { userId: "u-priya", name: "Priya Shah" }, at, sequence: 71 }] },
		}));
		openAside(session.id, "c-1");
		renderSurface();
		const pane = await screen.findByTestId("aside-pane");
		await waitFor(() => expect(pane).toHaveAttribute("data-comment-state", "resolved"));
		await typeInLexicalEditor(within(pane).getByRole("combobox", { name: "Reply to the comment" }), "Still flaky on main.");
		await user.click(within(pane).getByRole("button", { name: "Reply and reopen" }));
		await waitFor(() => expect(pane).toHaveAttribute("data-comment-state", "open"));
		expect(within(pane).getByRole("button", { name: "Resolve" })).toBeInTheDocument();
		expect(pane.querySelector("[data-aside-history='reopened']")).toHaveTextContent("Priya Shah reopened this");
	});

	it("names who resolved it at once, before the server answers", async () => {
		const user = userEvent.setup();
		withCommentThread();
		// The server is slow to answer.
		cloudMocks.resolveSessionAside.mockImplementation(() => new Promise(() => undefined));
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		queryClient.setQueryData(["cloud-me", BASE, "u-priya"], { user: { id: "u-priya", email: "priya@example.com", displayName: "Priya Shah", authProvider: "workos" }, organizations: [] });
		openAside(session.id, "c-1");
		renderSurface(queryClient);
		const pane = await screen.findByTestId("aside-pane");
		await user.click(await within(pane).findByRole("button", { name: "Resolve" }));
		expect(pane.querySelector("[data-comment-resolved]")).toHaveTextContent(/^Resolved by Priya Shah · /);
		expect(pane).not.toHaveTextContent("Resolved by Someone");
	});

	it("sends a reply and the whole thread to the agent when the box is ticked", async () => {
		const user = userEvent.setup();
		withCommentThread();
		cloudMocks.replyToSessionAside.mockImplementation(async (_o: string, _s: string, asideId: string, body: { text: string; clientMessageId: string }) => ({
			reply: { replyId: "cr-2", asideId, text: body.text, mentions: [], authorUserId: "u-priya", authorName: "Priya Shah", createdAt: at },
			aside: { ...commentAside, resolvedAt: at, resolvedBy: { userId: "u-priya", name: "Priya Shah" }, sentToAgentAt: at, sentToAgentBy: { userId: "u-priya", name: "Priya Shah" } },
			sentMessage: { sequence: 60, turnId: "turn-3" },
		}));
		// The comment's event (50) is after its message's (41).
		const read: CloudCpAsideThread = { ...commentThread, replies: [{ ...commentThread.replies[0]!, sequence: 50 }] };
		cloudMocks.getSessionAside.mockImplementation(async (_o: string, _s: string, asideId: string) => (asideId === "c-1" ? read : thread));
		openAside(session.id, "c-1");
		const history = [...events.slice(0, 2), { ...tagged, sequence: 42, type: "chat.turn_completed", payload: { turnId: "turn-1" } }];
		cloudMocks.listChatEvents.mockResolvedValue({ events: history, hasMore: false, nextAfter: 42, hasOlder: false });
		const { queryClient } = renderSurface(undefined, { ...session, kind: "orchestrator" });
		const pane = await screen.findByTestId("aside-pane");
		const checkbox = await within(pane).findByRole("checkbox", { name: "Also send to agent" });
		expect(checkbox).not.toBeChecked();
		await user.click(checkbox);
		await typeInLexicalEditor(within(pane).getByRole("combobox", { name: "Reply to the comment" }), "Agreed, use jitter.");
		await user.keyboard("{Enter}");
		await waitFor(() => expect(cloudMocks.replyToSessionAside).toHaveBeenCalledWith("org-1", session.id, "c-1", {
			// Pinned to the thread as it was read: its comment at the version shown.
			text: "Agreed, use jitter.", clientMessageId: expect.any(String), sendToAgent: true, throughSequence: 50, seen: [{ replyId: "cr-1", version: 50 }],
		}));
		// The server sent it: the client sends nothing to the agent itself.
		expect(cloudMocks.sendSessionMessage).not.toHaveBeenCalled();
		expect(await within(pane).findByText(/Sent to the agent · resolved by Priya Shah/)).toBeInTheDocument();
		expect(pane.querySelector("[data-comment-send-to-agent]")).toBeNull();
		act(() => {
			queryClient.setQueryData(cloudChatEventsKey("org-1", session.id), [...history, {
				...tagged, sequence: 60, payload: { text: "Agreed, use jitter.", turnId: "turn-3", authorUserId: "u-priya", fromAside: { asideId: "c-1", anchorKind: "agent_message" } },
			}]);
		});
		await waitFor(() => expect(lastProps()).toMatchObject({
			snapshot: { turns: [{ id: "turn-1", state: "completed" }, { id: "turn-3", state: "running", unclaimed: true }] },
			canInterrupt: false,
		}));
	});

	it("sends the thread as it is with the box ticked and nothing typed", async () => {
		const user = userEvent.setup();
		withCommentThread();
		cloudMocks.replyToSessionAside.mockResolvedValue({ aside: { ...commentAside, resolvedAt: at, sentToAgentAt: at } });
		const read: CloudCpAsideThread = { ...commentThread, replies: [{ ...commentThread.replies[0]!, sequence: 50 }] };
		cloudMocks.getSessionAside.mockImplementation(async (_o: string, _s: string, asideId: string) => (asideId === "c-1" ? read : thread));
		openAside(session.id, "c-1");
		renderSurface();
		const pane = await screen.findByTestId("aside-pane");
		const send = within(pane).getByRole("button", { name: "Send comment" });
		expect(send).toBeDisabled();
		await user.click(await within(pane).findByRole("checkbox", { name: "Also send to agent" }));
		const sendAll = within(pane).getByRole("button", { name: "Send, resolve and send the thread to the agent" });
		expect(sendAll).toBeEnabled();
		await user.click(sendAll);
		await waitFor(() => expect(cloudMocks.replyToSessionAside).toHaveBeenCalledWith("org-1", session.id, "c-1", { text: "", clientMessageId: expect.any(String), sendToAgent: true, throughSequence: 50, seen: [{ replyId: "cr-1", version: 50 }] }));
	});

	it("sends a failed send again under the same clientMessageId, so a send that was in fact stored never reaches the agent twice", async () => {
		const user = userEvent.setup();
		withCommentThread();
		const read: CloudCpAsideThread = { ...commentThread, replies: [{ ...commentThread.replies[0]!, sequence: 50 }] };
		cloudMocks.getSessionAside.mockImplementation(async (_o: string, _s: string, asideId: string) => (asideId === "c-1" ? read : thread));
		// The first try's answer is lost; the second gets through.
		cloudMocks.replyToSessionAside
			.mockRejectedValueOnce(new Error("offline"))
			.mockResolvedValueOnce({ aside: { ...commentAside, resolvedAt: at, sentToAgentAt: at } });
		openAside(session.id, "c-1");
		renderSurface();
		const pane = await screen.findByTestId("aside-pane");
		await user.click(await within(pane).findByRole("checkbox", { name: "Also send to agent" }));
		const box = within(pane).getByRole("combobox", { name: "Reply to the comment" });
		await typeInLexicalEditor(box, "Go");
		await user.keyboard("{Enter}");
		await waitFor(() => expect(cloudMocks.replyToSessionAside).toHaveBeenCalledTimes(1));
		await waitFor(() => expect(box).toHaveTextContent("Go"));
		expect(within(pane).getByRole("checkbox", { name: "Also send to agent" })).toBeChecked();
		act(() => box.focus());
		await user.keyboard("{Enter}");
		await waitFor(() => expect(cloudMocks.replyToSessionAside).toHaveBeenCalledTimes(2));
		const [first, second] = cloudMocks.replyToSessionAside.mock.calls.map((call: unknown[]) => call[3] as { clientMessageId: string; sendToAgent?: boolean });
		expect(second!.clientMessageId).toBe(first!.clientMessageId);
		expect(second!.sendToAgent).toBe(true);
	});

	it("gives a changed draft a new clientMessageId after a failed send", async () => {
		const user = userEvent.setup();
		withCommentThread();
		cloudMocks.replyToSessionAside
			.mockRejectedValueOnce(new Error("offline"))
			.mockImplementationOnce(async (_o: string, _s: string, asideId: string, body: { text: string }) => ({
				reply: { replyId: "cr-2", asideId, text: body.text, mentions: [], authorUserId: "u-priya", authorName: "Priya Shah", createdAt: at, sequence: 70 },
			}));
		openAside(session.id, "c-1");
		renderSurface();
		const pane = await screen.findByTestId("aside-pane");
		const box = await within(pane).findByRole("combobox", { name: "Reply to the comment" });
		await typeInLexicalEditor(box, "First");
		await user.keyboard("{Enter}");
		await waitFor(() => expect(box).toHaveTextContent("First"));
		await typeInLexicalEditor(box, " and more");
		await user.keyboard("{Enter}");
		await waitFor(() => expect(cloudMocks.replyToSessionAside).toHaveBeenCalledTimes(2));
		const [first, second] = cloudMocks.replyToSessionAside.mock.calls.map((call: unknown[]) => call[3] as { text: string; clientMessageId: string });
		expect(second!.text).toBe("First and more");
		expect(second!.clientMessageId).not.toBe(first!.clientMessageId);
	});

	it("clears Also send to agent when the thread is resolved, so a reopened thread needs a fresh tick", async () => {
		const user = userEvent.setup();
		withCommentThread();
		const read: CloudCpAsideThread = { ...commentThread, replies: [{ ...commentThread.replies[0]!, sequence: 50 }] };
		cloudMocks.getSessionAside.mockImplementation(async (_o: string, _s: string, asideId: string) => (asideId === "c-1" ? read : thread));
		openAside(session.id, "c-1");
		renderSurface();
		const pane = await screen.findByTestId("aside-pane");
		await user.click(await within(pane).findByRole("checkbox", { name: "Also send to agent" }));
		expect(within(pane).getByRole("checkbox", { name: "Also send to agent" })).toBeChecked();
		await user.click(within(pane).getByRole("button", { name: "Resolve" }));
		await waitFor(() => expect(within(pane).queryByRole("checkbox", { name: "Also send to agent" })).toBeNull());
		await user.click(within(pane).getByRole("button", { name: "Reopen" }));
		const checkbox = await within(pane).findByRole("checkbox", { name: "Also send to agent" });
		expect(checkbox).not.toBeChecked();
		// Enter with nothing typed sends nothing: there is no opt-in left.
		act(() => within(pane).getByRole("combobox", { name: "Reply to the comment" }).focus());
		await user.keyboard("{Enter}");
		expect(cloudMocks.replyToSessionAside).not.toHaveBeenCalled();
	});

	it("pins a send to the newest comment it shows, an edit included, and says what it takes before it goes", async () => {
		const user = userEvent.setup();
		withCommentThread();
		const read: CloudCpAsideThread = { ...commentThread, replies: [
			{ ...commentThread.replies[0]!, sequence: 50, editedSequence: 55, editedAt: at, text: "Should this use jitter? With a cap." },
			{ replyId: "cr-2", asideId: "c-1", text: "Yes, 1 s.", mentions: [], authorUserId: "u-dana", authorName: "Dana Kim", createdAt: at, sequence: 52 },
		] };
		cloudMocks.getSessionAside.mockImplementation(async (_o: string, _s: string, asideId: string) => (asideId === "c-1" ? read : thread));
		cloudMocks.replyToSessionAside.mockResolvedValue({ aside: { ...commentAside, resolvedAt: at, sentToAgentAt: at } });
		openAside(session.id, "c-1");
		renderSurface();
		const pane = await screen.findByTestId("aside-pane");
		await within(pane).findByText("Yes, 1 s.");
		expect(pane.querySelector("[data-comment-send-preview]")).toBeNull();
		await user.click(await within(pane).findByRole("checkbox", { name: "Also send to agent" }));
		expect(pane.querySelector("[data-comment-send-preview]")).toHaveTextContent("Sends the agent 2 comments from this thread");
		await typeInLexicalEditor(within(pane).getByRole("combobox", { name: "Reply to the comment" }), "Go");
		await waitFor(() => expect(pane.querySelector("[data-comment-send-preview]")).toHaveTextContent("Sends the agent 3 comments from this thread"));
		await user.keyboard("{Enter}");
		await waitFor(() => expect(cloudMocks.replyToSessionAside).toHaveBeenCalledWith("org-1", session.id, "c-1", {
			text: "Go", clientMessageId: expect.any(String), sendToAgent: true, throughSequence: 55,
			// Every comment shown, at the version shown: the edit for cr-1.
			seen: [{ replyId: "cr-1", version: 55 }, { replyId: "cr-2", version: 52 }],
		}));
	});

	it("refuses a send of a thread changed after it was read: keeps the draft, marks what changed, and sends once read", async () => {
		const user = userEvent.setup();
		withCommentThread();
		const { CloudCpError } = await import("../../lib/cloud-cp/errors");
		const first: CloudCpAsideThread = { ...commentThread, replies: [{ ...commentThread.replies[0]!, sequence: 50 }] };
		const changed: CloudCpAsideThread = { ...commentThread, replies: [
			{ ...commentThread.replies[0]!, sequence: 50, editedSequence: 61, editedAt: at, text: "Should this use jitter? Or not." },
			{ replyId: "cr-3", asideId: "c-1", text: "Wait, the gateway changed.", mentions: [], authorUserId: "u-dana", authorName: "Dana Kim", createdAt: at, sequence: 62 },
		] };
		let current = first;
		cloudMocks.getSessionAside.mockImplementation(async (_o: string, _s: string, asideId: string) => (asideId === "c-1" ? current : thread));
		cloudMocks.replyToSessionAside
			.mockImplementationOnce(async () => {
				current = changed;
				throw new CloudCpError("The thread changed after you read it.", { status: 409, code: "thread_changed" });
			})
			.mockResolvedValueOnce({ aside: { ...commentAside, resolvedAt: at, sentToAgentAt: at } });
		openAside(session.id, "c-1");
		renderSurface();
		const pane = await screen.findByTestId("aside-pane");
		await within(pane).findByText("Should this use jitter?");
		await user.click(await within(pane).findByRole("checkbox", { name: "Also send to agent" }));
		const box = within(pane).getByRole("combobox", { name: "Reply to the comment" });
		await typeInLexicalEditor(box, "Agreed.");
		await user.keyboard("{Enter}");
		expect(await within(pane).findByText("The thread changed after you read it. Check the marked comments, then send it again.")).toBeInTheDocument();
		expect(cloudMocks.replyToSessionAside).toHaveBeenLastCalledWith("org-1", session.id, "c-1", expect.objectContaining({ sendToAgent: true, throughSequence: 50, seen: [{ replyId: "cr-1", version: 50 }] }));
		// Read again: the edit and the new comment are marked, and the draft and the tick stay.
		await within(pane).findByText("Wait, the gateway changed.");
		await waitFor(() => expect(pane.querySelectorAll("[data-comment-changed]")).toHaveLength(2));
		expect(within(pane).getByText("Should this use jitter? Or not.")).toBeInTheDocument();
		await waitFor(() => expect(box).toHaveTextContent("Agreed."));
		expect(within(pane).getByRole("checkbox", { name: "Also send to agent" })).toBeChecked();
		await user.click(within(pane).getByRole("button", { name: "Send, resolve and send the thread to the agent" }));
		await waitFor(() => expect(cloudMocks.replyToSessionAside).toHaveBeenLastCalledWith("org-1", session.id, "c-1", expect.objectContaining({ text: "Agreed.", sendToAgent: true, throughSequence: 62, seen: [{ replyId: "cr-1", version: 61 }, { replyId: "cr-3", version: 62 }] })));
		await waitFor(() => expect(pane.querySelector("[data-comment-changed]")).toBeNull());
	});

	it("says a mention that reaches too many people in the reader's words, and keeps the draft", async () => {
		const user = userEvent.setup();
		withCommentThread();
		const { CloudCpError } = await import("../../lib/cloud-cp/errors");
		cloudMocks.replyToSessionAside.mockRejectedValue(new CloudCpError("mentions", { status: 422, code: "validation_error", details: { field: "mentions", reason: "team_too_large" } }));
		openAside(session.id, "c-1");
		renderSurface();
		const pane = await screen.findByTestId("aside-pane");
		const box = await within(pane).findByRole("combobox", { name: "Reply to the comment" });
		await typeInLexicalEditor(box, "Everyone, look.");
		await user.keyboard("{Enter}");
		expect(await within(pane).findByText("Your mentions reach more than 100 people. Mention fewer people or a smaller team. Nothing was sent.")).toBeInTheDocument();
		await waitFor(() => expect(box).toHaveTextContent("Everyone, look."));
	});

	it("keeps a comment whose quote isn't words of its message, and posts it on the whole message in one click", async () => {
		const user = userEvent.setup();
		const { CloudCpError } = await import("../../lib/cloud-cp/errors");
		cloudMocks.createSessionAside.mockRejectedValue(new CloudCpError("quote", { status: 422, code: "validation_error", details: { field: "quote", reason: "not_in_message" } }));
		renderSurface();
		await waitFor(() => expect(cloudMocks.markers).toBeDefined());
		act(() => cloudMocks.markers!.startComment({ anchor: { sequence: 41, kind: "agent_message" }, quote: "real backoff", excerpt: "The retry uses a real backoff." }));
		const pane = await screen.findByTestId("aside-pane");
		const box = within(pane).getByRole("combobox", { name: "Write a comment" });
		await waitFor(() => expect(document.activeElement).toBe(box));
		await typeInLexicalEditor(box, "Should this use jitter?");
		await user.keyboard("{Enter}");
		expect(await within(pane).findByText("Part of that selection isn't the message's own text (a formula, a diagram or a code block's controls), so it can't be quoted. Your comment is kept.")).toBeInTheDocument();
		await waitFor(() => expect(box).toHaveTextContent("Should this use jitter?"));
		// The quote stays until the person chooses: they may select again instead.
		expect(pane.querySelector("[data-comment-anchor-block]")).toHaveTextContent("“real backoff”");
		cloudMocks.createSessionAside.mockResolvedValue({ aside: { ...commentAside, quote: undefined }, reply: commentThread.replies[0] });
		await user.click(within(pane).getByRole("button", { name: "Post it on the whole message" }));
		await waitFor(() => expect(cloudMocks.createSessionAside).toHaveBeenLastCalledWith("org-1", session.id, {
			anchor: { sequence: 41 }, text: "Should this use jitter?", clientMessageId: expect.any(String),
		}));
		await waitFor(() => expect(peekOpenAside(session.id)?.asideId).toBe("c-1"));
	});

	it("shows a server edit newer than the copy it kept of its own reply, and pins a send to that edit", async () => {
		const user = userEvent.setup();
		withCommentThread();
		const first: CloudCpAsideThread = { ...commentThread, replies: [{ ...commentThread.replies[0]!, sequence: 50 }] };
		let current = first;
		cloudMocks.getSessionAside.mockImplementation(async (_o: string, _s: string, asideId: string) => (asideId === "c-1" ? current : thread));
		const own = { replyId: "cr-own", asideId: "c-1", text: "First take", mentions: [], authorUserId: "u-priya", authorName: "Priya Shah", createdAt: at, sequence: 60 };
		cloudMocks.replyToSessionAside.mockResolvedValueOnce({ reply: own });
		openAside(session.id, "c-1");
		const { queryClient } = renderSurface();
		const pane = await screen.findByTestId("aside-pane");
		await typeInLexicalEditor(await within(pane).findByRole("combobox", { name: "Reply to the comment" }), "First take");
		await user.keyboard("{Enter}");
		await within(pane).findByText("First take");
		// Edited in another window: the thread read again has the newer copy.
		current = { ...commentThread, replies: [first.replies[0]!, { ...own, text: "Second take", editedAt: at, editedSequence: 70 }] };
		await act(() => queryClient.invalidateQueries({ queryKey: cloudAsideKey("org-1", session.id, "c-1") }));
		await within(pane).findByText("Second take");
		expect(within(pane).queryByText("First take")).toBeNull();
		cloudMocks.replyToSessionAside.mockResolvedValue({ aside: { ...commentAside, resolvedAt: at, sentToAgentAt: at } });
		await user.click(within(pane).getByRole("checkbox", { name: "Also send to agent" }));
		await user.click(within(pane).getByRole("button", { name: "Send, resolve and send the thread to the agent" }));
		await waitFor(() => expect(cloudMocks.replyToSessionAside).toHaveBeenLastCalledWith("org-1", session.id, "c-1", {
			text: "", clientMessageId: expect.any(String), sendToAgent: true, throughSequence: 70,
			seen: [{ replyId: "cr-1", version: 50 }, { replyId: "cr-own", version: 70 }],
		}));
	});

	it("offers no Also send to agent while the thread is not read whole", async () => {
		withCommentThread();
		cloudMocks.getSessionAside.mockImplementation(async (_o: string, _s: string, asideId: string) => (asideId === "c-1" ? { ...commentThread, hasMore: true, nextCursor: "more" } : thread));
		openAside(session.id, "c-1");
		renderSurface();
		const pane = await screen.findByTestId("aside-pane");
		await within(pane).findByText("Should this use jitter?");
		await waitFor(() => expect(cloudMocks.getSessionAside.mock.calls.length).toBeGreaterThan(1));
		expect(within(pane).queryByRole("checkbox", { name: "Also send to agent" })).toBeNull();
	});

	it("keeps the reply box closed to typing while a reply is sending, and gives the draft back if it fails", async () => {
		const user = userEvent.setup();
		withCommentThread();
		let fail: (error: unknown) => void = () => undefined;
		cloudMocks.replyToSessionAside.mockImplementation(() => new Promise((_resolve, reject) => { fail = reject; }));
		openAside(session.id, "c-1");
		renderSurface();
		const pane = await screen.findByTestId("aside-pane");
		const box = await within(pane).findByRole("combobox", { name: "Reply to the comment" });
		await typeInLexicalEditor(box, "First");
		await user.keyboard("{Enter}");
		await waitFor(() => expect(box).toHaveAttribute("contenteditable", "false"));
		// Nor through the @ button, which writes into the editor however it is locked.
		expect(within(pane).getByRole("button", { name: "Mention someone" })).toBeDisabled();
		await act(async () => fail(new Error("offline")));
		await waitFor(() => expect(box).toHaveTextContent("First"));
		expect(box).toHaveAttribute("contenteditable", "true");
		expect(within(pane).getByRole("button", { name: "Mention someone" })).toBeEnabled();
	});

	it("reads the caches again and asks again when marking a thread read fails", async () => {
		withCommentThread();
		let listReads = 0;
		cloudMocks.markSessionAsideRead
			.mockImplementationOnce(async () => {
				listReads = cloudMocks.listSessionAsides.mock.calls.length;
				throw new Error("offline");
			})
			.mockResolvedValue({ ...commentAside, unread: false });
		openAside(session.id, "c-1");
		renderSurface();
		await screen.findByTestId("aside-pane");
		await waitFor(() => expect(cloudMocks.markSessionAsideRead).toHaveBeenCalled());
		// The list reads the control plane's unread state again, and the read is asked again.
		await waitFor(() => expect(cloudMocks.listSessionAsides.mock.calls.length).toBeGreaterThan(listReads));
		await waitFor(() => expect(cloudMocks.markSessionAsideRead.mock.calls.length).toBeGreaterThanOrEqual(2), { timeout: 3000 });
	});

	it("keeps Jump to message for a message newer than what is loaded", async () => {
		withCommentThread();
		const later = { ...commentAside, anchor: { ...commentAside.anchor, sequence: 99 } };
		cloudMocks.listSessionAsides.mockResolvedValue({ items: [thread.aside, later] });
		cloudMocks.getSessionAside.mockImplementation(async (_o: string, _s: string, asideId: string) => (asideId === "c-1" ? { ...commentThread, aside: later } : thread));
		openAside(session.id, "c-1");
		renderSurface();
		const pane = await screen.findByTestId("aside-pane");
		await waitFor(() => expect(within(pane).getByRole("button", { name: "Jump to message" })).toBeInTheDocument());
		expect(within(pane).queryByText("Original message not shown")).toBeNull();
	});

	it("reads the thread list again for the first thread of a conversation that had none", async () => {
		const plain = events.filter((event) => event.sequence < 42);
		cloudMocks.listChatEvents.mockResolvedValue({ events: plain, hasMore: false, nextAfter: 41, hasOlder: false });
		cloudMocks.listSessionAsides.mockResolvedValue({ items: [] });
		const { queryClient } = renderSurface();
		await waitFor(() => expect(cloudMocks.listSessionAsides).toHaveBeenCalledTimes(1));
		await waitFor(() => expect(lastProps()?.snapshot.items.length).toBeGreaterThan(0));
		const created: CloudCpClientEvent = { sessionId: session.id, sequence: 44, type: "chat.aside_created", payload: { asideId: "c-1", anchor: { sequence: 41, kind: "agent_message" }, origin: "comment", createdAt: at }, createdAt: at };
		await act(async () => {
			queryClient.setQueryData<CloudCpClientEvent[]>(cloudChatEventsKey("org-1", session.id), (current) => [...(current ?? []), created]);
		});
		await waitFor(() => expect(cloudMocks.listSessionAsides).toHaveBeenCalledTimes(2));
	});

	it("reads the thread list again when the first history holds a thread event the list was read before", async () => {
		// The list answers first; the history, read after a comment was written, has its event.
		cloudMocks.listSessionAsides.mockResolvedValue({ items: [] });
		renderSurface();
		await waitFor(() => expect(lastProps()?.snapshot.items.length).toBeGreaterThan(0));
		await waitFor(() => expect(cloudMocks.listSessionAsides).toHaveBeenCalledTimes(2));
	});

	it("loads an older message a thread is on before jumping to it", async () => {
		const user = userEvent.setup();
		withCommentThread();
		const older = { ...commentAside, anchor: { ...commentAside.anchor, sequence: 7 } };
		cloudMocks.listSessionAsides.mockResolvedValue({ items: [thread.aside, older] });
		cloudMocks.getSessionAside.mockImplementation(async (_o: string, _s: string, asideId: string) => (asideId === "c-1" ? { ...commentThread, aside: older } : thread));
		openAside(session.id, "c-1");
		renderSurface();
		const pane = await screen.findByTestId("aside-pane");
		await user.click(await within(pane).findByRole("button", { name: "Jump to message" }));
		// Not drawn: the chat is asked to read back to it and land there, as a mention opens.
		await waitFor(() => expect(lastProps()?.focusMessage?.messageId).toBe(mentionMessageId(7)));
	});

	it("never offers Also send to agent to a viewer", async () => {
		withCommentThread();
		openAside(session.id, "c-1");
		renderSurface(undefined, { ...session, cloud: { orgId: "org-1", shared: true } });
		const pane = await screen.findByTestId("aside-pane");
		await waitFor(() => expect(within(pane).getByText("Should this use jitter?")).toBeInTheDocument());
		expect(within(pane).queryByRole("checkbox", { name: "Also send to agent" })).toBeNull();
		// Viewers still resolve, as in a shared document.
		expect(within(pane).getByRole("button", { name: "Resolve" })).toBeInTheDocument();
	});

	it("starts a new comment on a passage: nothing exists until it is sent, then the pane shows the thread", async () => {
		const user = userEvent.setup();
		cloudMocks.createSessionAside.mockResolvedValue({ aside: commentAside, reply: commentThread.replies[0] });
		renderSurface();
		await waitFor(() => expect(cloudMocks.markers).toBeDefined());
		act(() => cloudMocks.markers!.startComment({ anchor: { sequence: 41, kind: "agent_message" }, quote: "real backoff", excerpt: "The retry uses a real backoff." }));
		const pane = await screen.findByTestId("aside-pane");
		// The header is the session's title, as for a thread; the box says what it writes.
		expect(pane).toHaveAccessibleName("New comment");
		expect(pane.querySelector("[data-comment-pane-title]")).toHaveTextContent(/^Fix flaky payment retry test$/);
		expect(within(pane).queryByText("New comment")).toBeNull();
		expect(within(pane).getByText("Comment, @ to mention")).toBeInTheDocument();
		expect(pane.querySelector("[data-comment-anchor-block]")).toHaveTextContent("“real backoff”");
		// The first comment has no Also send to agent: there is no thread to send yet.
		expect(within(pane).queryByRole("checkbox")).toBeNull();
		expect(cloudMocks.createSessionAside).not.toHaveBeenCalled();
		await waitFor(() => expect(document.activeElement).toBe(within(pane).getByRole("combobox", { name: "Write a comment" })));
		await typeInLexicalEditor(within(pane).getByRole("combobox", { name: "Write a comment" }), "Should this use jitter?");
		await user.keyboard("{Enter}");
		await waitFor(() => expect(cloudMocks.createSessionAside).toHaveBeenCalledWith("org-1", session.id, {
			anchor: { sequence: 41 }, quote: "real backoff", text: "Should this use jitter?", clientMessageId: expect.any(String),
		}));
		await waitFor(() => expect(peekOpenAside(session.id)?.asideId).toBe("c-1"));
		expect(cloudMocks.sendSessionMessage).not.toHaveBeenCalled();
	});

	it("starts a comment typed on a selection with what was typed, and sends it only to the thread", async () => {
		const user = userEvent.setup();
		cloudMocks.createSessionAside.mockResolvedValue({ aside: commentAside, reply: commentThread.replies[0] });
		renderSurface();
		await waitFor(() => expect(cloudMocks.markers).toBeDefined());
		act(() => cloudMocks.markers!.startComment({ anchor: { sequence: 41, kind: "agent_message" }, quote: "real backoff", excerpt: "The retry uses a real backoff.", initialText: "S" }));
		const pane = await screen.findByTestId("aside-pane");
		const box = within(pane).getByRole("combobox", { name: "Write a comment" });
		await waitFor(() => expect(document.activeElement).toBe(box));
		await waitFor(() => expect(box).toHaveTextContent("S"));
		await user.keyboard("hould this use jitter?");
		await user.keyboard("{Enter}");
		await waitFor(() => expect(cloudMocks.createSessionAside).toHaveBeenCalledWith("org-1", session.id, {
			anchor: { sequence: 41 }, quote: "real backoff", text: "Should this use jitter?", clientMessageId: expect.any(String),
		}));
		expect(cloudMocks.sendSessionMessage).not.toHaveBeenCalled();
	});

	it("lets the button send a comment seeded with what was typed on a selection, with nothing more typed", async () => {
		const user = userEvent.setup();
		cloudMocks.createSessionAside.mockResolvedValue({ aside: commentAside, reply: commentThread.replies[0] });
		renderSurface();
		await waitFor(() => expect(cloudMocks.markers).toBeDefined());
		act(() => cloudMocks.markers!.startComment({ anchor: { sequence: 41, kind: "agent_message" }, quote: "real backoff", excerpt: "The retry uses a real backoff.", initialText: "S" }));
		const pane = await screen.findByTestId("aside-pane");
		const box = within(pane).getByRole("combobox", { name: "Write a comment" });
		await waitFor(() => expect(box).toHaveTextContent("S"));
		const send = within(pane).getByRole("button", { name: "Send comment" });
		await waitFor(() => expect(send).toBeEnabled());
		await user.click(send);
		await waitFor(() => expect(cloudMocks.createSessionAside).toHaveBeenCalledWith("org-1", session.id, expect.objectContaining({ text: "S" })));
	});

	it("starts a comment on a whole message, saying which", async () => {
		renderSurface();
		await waitFor(() => expect(cloudMocks.markers).toBeDefined());
		act(() => cloudMocks.markers!.startComment({ anchor: { sequence: 40, kind: "user_message" }, excerpt: "The payment retry test fails about 1 run in 20.", authorName: "Marco Rossi" }));
		const block = (await screen.findByTestId("aside-pane")).querySelector("[data-comment-anchor-block]")!;
		expect(block).toHaveTextContent("On Marco Rossi's message");
		expect(block).toHaveTextContent("The payment retry test fails about 1 run in 20.");
	});

	it("lists a message's threads when its icon has several", async () => {
		const second = { ...commentAside, asideId: "c-2", quote: "uses a", lastReplyAt: "2026-11-13T11:00:00Z" };
		cloudMocks.listSessionAsides.mockResolvedValue({ items: [commentAside, second] });
		renderSurface();
		await waitFor(() => expect(cloudMocks.markers?.forMessage(41)?.asideIds).toEqual(["c-2", "c-1"]));
		act(() => cloudMocks.markers!.openMessage(41, cloudMocks.markers!.forMessage(41)!));
		const pane = await screen.findByTestId("aside-pane");
		expect(pane.querySelectorAll("[data-comment-card]")).toHaveLength(2);
		fireEvent.click(pane.querySelector("[data-comment-card='c-1']")!);
		expect(peekOpenAside(session.id)?.asideId).toBe("c-1");
	});

	it("edits and deletes your own comment from its menu", async () => {
		const user = userEvent.setup();
		const own = { ...commentThread, replies: [{ ...commentThread.replies[0]!, authorUserId: "u-priya", authorName: "Priya Shah" }, { replyId: "cr-3", asideId: "c-1", text: "Second", mentions: [], authorUserId: "u-priya", authorName: "Priya Shah", createdAt: at }] };
		cloudMocks.listSessionAsides.mockResolvedValue({ items: [commentAside] });
		cloudMocks.getSessionAside.mockResolvedValue(own);
		cloudMocks.editSessionAsideReply.mockResolvedValue({ reply: { ...own.replies[1]!, text: "Second, edited", editedAt: at } });
		openAside(session.id, "c-1");
		renderSurface();
		const pane = await screen.findByTestId("aside-pane");
		await waitFor(() => expect(within(pane).getByText("Second")).toBeInTheDocument());
		const row = pane.querySelector<HTMLElement>("[data-aside-entry='cr-3']")!;
		await user.click(within(row).getByRole("button", { name: "Comment actions" }));
		await user.click(await screen.findByRole("menuitem", { name: "Edit" }));
		const box = within(row).getByRole("textbox", { name: "Edit" });
		await user.clear(box);
		await user.type(box, "Second, edited");
		await user.click(within(row).getByRole("button", { name: "Save" }));
		await waitFor(() => expect(cloudMocks.editSessionAsideReply).toHaveBeenCalledWith("org-1", session.id, "c-1", "cr-3", { text: "Second, edited" }));
		expect(await within(pane).findByText("Second, edited")).toBeInTheDocument();
		await user.click(within(pane.querySelector<HTMLElement>("[data-aside-entry='cr-3']")!).getByRole("button", { name: "Comment actions" }));
		await user.click(await screen.findByRole("menuitem", { name: "Delete" }));
		await waitFor(() => expect(cloudMocks.deleteSessionAsideReply).toHaveBeenCalledWith("org-1", session.id, "c-1", "cr-3"));
		await waitFor(() => expect(pane.querySelector("[data-aside-entry='cr-3']")).toBeNull());
	});

	it("knows your own comments by the control plane's id for you, not the sign-in's", async () => {
		// WorkOS: the sign-in's id is "user_01...", while comments name their authors by the control plane's ids.
		signIn.userId = "user_01SIGNIN";
		cloudMocks.me.mockResolvedValue(meAs("u-priya"));
		const own = { ...commentThread, replies: [{ ...commentThread.replies[0]!, authorUserId: "u-marco", authorName: "Marco Rossi" }, { replyId: "cr-3", asideId: "c-1", text: "Mine", mentions: [], authorUserId: "u-priya", authorName: "Priya Shah", createdAt: at }] };
		cloudMocks.listSessionAsides.mockResolvedValue({ items: [commentAside] });
		cloudMocks.getSessionAside.mockResolvedValue(own);
		openAside(session.id, "c-1");
		renderSurface();
		const pane = await screen.findByTestId("aside-pane");
		await waitFor(() => expect(within(pane).getByText("Mine")).toBeInTheDocument());
		const mine = pane.querySelector<HTMLElement>("[data-aside-entry='cr-3']")!;
		await waitFor(() => expect(within(mine).getByRole("button", { name: "Comment actions" })).toBeInTheDocument());
		expect(within(pane.querySelector<HTMLElement>("[data-aside-entry='cr-1']")!).queryByRole("button", { name: "Comment actions" })).toBeNull();
	});

	it("keeps a mention in an edit only where its whole @Name is still written", async () => {
		const user = userEvent.setup();
		const alex = { kind: "person" as const, id: "u-alex", name: "Alex" };
		const own = { ...commentThread, replies: [{ ...commentThread.replies[0]!, authorUserId: "u-priya", authorName: "Priya Shah", text: "Ask @Alex", mentions: [alex] }] };
		cloudMocks.listSessionAsides.mockResolvedValue({ items: [commentAside] });
		cloudMocks.getSessionAside.mockResolvedValue(own);
		cloudMocks.editSessionAsideReply.mockImplementation(async (_o: string, _s: string, _a: string, _r: string, body: { text: string }) => ({ reply: { ...own.replies[0]!, text: body.text, editedAt: at } }));
		openAside(session.id, "c-1");
		renderSurface();
		const pane = await screen.findByTestId("aside-pane");
		const edit = async (text: string) => {
			const row = await waitFor(() => pane.querySelector<HTMLElement>("[data-aside-entry='cr-1']")!);
			await user.click(within(row).getByRole("button", { name: "Comment actions" }));
			await user.click(await screen.findByRole("menuitem", { name: "Edit" }));
			const box = within(row).getByRole("textbox", { name: "Edit" });
			await user.clear(box);
			await user.type(box, text);
			await user.click(within(row).getByRole("button", { name: "Save" }));
		};
		await edit("Ask @Alexandra");
		await waitFor(() => expect(cloudMocks.editSessionAsideReply).toHaveBeenLastCalledWith("org-1", session.id, "c-1", "cr-1", { text: "Ask @Alexandra" }));
		cloudMocks.getSessionAside.mockResolvedValue(own);
		await edit("Ask @Alex, please");
		await waitFor(() => expect(cloudMocks.editSessionAsideReply).toHaveBeenLastCalledWith("org-1", session.id, "c-1", "cr-1", {
			text: "Ask @Alex, please", mentions: [{ kind: "person", userId: "u-alex" }],
		}));
	});

	it("offers no edit or delete on someone else's comment", async () => {
		withCommentThread();
		openAside(session.id, "c-1");
		renderSurface();
		const pane = await screen.findByTestId("aside-pane");
		await waitFor(() => expect(within(pane).getByText("Should this use jitter?")).toBeInTheDocument());
		expect(within(pane).queryByRole("button", { name: "Comment actions" })).toBeNull();
	});
});

describe("comment threads, from the Docker run", () => {
	it("puts the caret back in the reply box after ticking Also send to agent, so Enter sends", async () => {
		const user = userEvent.setup();
		withCommentThread();
		openAside(session.id, "c-1");
		renderSurface();
		const pane = await screen.findByTestId("aside-pane");
		await user.click(await within(pane).findByRole("checkbox", { name: "Also send to agent" }));
		await waitFor(() => expect(document.activeElement).toBe(within(pane).getByRole("combobox", { name: "Reply to the comment" })));
	});

	it("says the message is no longer shown when its sequence is loaded but nothing draws it", async () => {
		// Anchored to event 43, inside the loaded history, which is a comment and draws no message.
		cloudMocks.listSessionAsides.mockResolvedValue({ items: [{ ...commentAside, anchor: { sequence: 43, kind: "user_message" as const } }] });
		cloudMocks.getSessionAside.mockResolvedValue({ ...commentThread, aside: { ...commentAside, anchor: { sequence: 43, kind: "user_message" as const } } });
		openAside(session.id, "c-1");
		renderSurface();
		const pane = await screen.findByTestId("aside-pane");
		await waitFor(() => expect(pane.querySelector("[data-comment-anchor-block]")).toHaveTextContent("Original message not shown"));
		expect(pane.querySelector("[data-comment-anchor-block]")).toHaveTextContent("“real backoff”");
		expect(within(pane).queryByRole("button", { name: "Jump to message" })).toBeNull();
	});

	it("keeps Jump to message for a message older than what is loaded", async () => {
		cloudMocks.listSessionAsides.mockResolvedValue({ items: [{ ...commentAside, anchor: { sequence: 3, kind: "agent_message" as const } }] });
		cloudMocks.getSessionAside.mockResolvedValue({ ...commentThread, aside: { ...commentAside, anchor: { sequence: 3, kind: "agent_message" as const } } });
		openAside(session.id, "c-1");
		renderSurface();
		const pane = await screen.findByTestId("aside-pane");
		await waitFor(() => expect(within(pane).getByRole("button", { name: "Jump to message" })).toBeInTheDocument());
		expect(pane).not.toHaveTextContent("Original message not shown");
	});
});
