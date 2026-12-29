import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { cloudChatEventsKey } from "../lib/cloud-chat-history";
import { CloudCpError } from "../lib/cloud-cp";
import { useTerminalNoticeStore } from "../stores/terminal-notice-store";
import type { WorkspaceSession } from "../types/workspace";
import { CloudTerminalNotice } from "./CloudTerminalNotice";

const mocks = vi.hoisted(() => ({ listChatEvents: vi.fn(), subscribe: vi.fn() }));

vi.mock("../lib/cloud-cp/stream-bridge", () => ({ subscribeSessionEventsBridged: mocks.subscribe }));
vi.mock("../hooks/useCloudCp", () => ({
	useCloudCp: () => ({ client: { listChatEvents: mocks.listChatEvents }, ready: true, baseUrl: "https://cloud.example.test" }),
}));

const WAITING = "A message is queued: the agent is waiting for an answer in its terminal, or does not show its input box. It gets the message after that.";
const NOT_DELIVERED = "The agent did not confirm that it took a message. Check the terminal before you send it again.";

type State = NonNullable<WorkspaceSession["activity"]>["state"];

const session = (state: State) => ({
	id: "session-1", workspaceId: "p", workspaceName: "p", title: "t", provider: "codex", kind: "worker", branch: "b", status: "working",
	updatedAt: "2026-12-29T00:00:00Z", mode: "tui", cloud: { orgId: "org-1" }, activity: { state, lastActivityAt: "" }, prs: [],
}) as unknown as WorkspaceSession;

const event = (sequence: number, type: string, payload: unknown, createdAt = new Date().toISOString()) => ({ sessionId: "session-1", sequence, type, payload, createdAt });
const notice = (sequence: number, code: string, message: string, createdAt?: string) => event(sequence, "session.notice", { code, message }, createdAt);
const waiting = (sequence: number, createdAt?: string) => notice(sequence, "terminal_message_waiting", WAITING, createdAt);
const notDelivered = (sequence: number, createdAt?: string) => notice(sequence, "terminal_message_not_delivered", NOT_DELIVERED, createdAt);
const LONG_AGO = "2026-12-01T00:00:00Z";

async function open(state: State, history: unknown[] = [], chatEvents?: unknown[]) {
	mocks.subscribe.mockReset().mockImplementation(() => new Promise<void>(() => undefined));
	mocks.listChatEvents.mockResolvedValue({ events: history, hasMore: false, nextAfter: 0, hasOlder: false });
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	if (chatEvents) queryClient.setQueryData(cloudChatEventsKey("org-1", "session-1"), chatEvents);
	const tree = (next: State) => <QueryClientProvider client={queryClient}><CloudTerminalNotice session={session(next)} shown /></QueryClientProvider>;
	const view = render(tree(state));
	await waitFor(() => expect(mocks.subscribe).toHaveBeenCalled());
	return {
		...view,
		stream: mocks.subscribe.mock.calls[0]![0] as { after?: number },
		send: (...events: unknown[]) => act(() => { for (const item of events) mocks.subscribe.mock.calls.at(-1)![0].onEvent(item); }),
		activity: (next: State) => view.rerender(tree(next)),
	};
}

const strip = () => screen.queryByTestId("cloud-terminal-notice");

beforeEach(() => {
	window.localStorage.clear();
	useTerminalNoticeStore.setState({ settled: {} });
	mocks.listChatEvents.mockReset();
});

describe("CloudTerminalNotice", () => {
	it("says a message waits until the agent works again after the approval", async () => {
		const view = await open("active");
		view.send(waiting(5));
		await waitFor(() => expect(strip()).toHaveTextContent(WAITING));
		view.activity("waiting_input");
		expect(strip()).toHaveTextContent(WAITING);
		view.activity("active");
		expect(strip()).toBeNull();
		view.activity("waiting_input");
		expect(strip()).toBeNull();
	});

	it("replaces waiting with not delivered, which stays until dismissed, also after a reload", async () => {
		const view = await open("blocked");
		view.send(waiting(5), notDelivered(6), event(7, "chat.user_message", { text: "again" }));
		await waitFor(() => expect(strip()).toHaveTextContent(NOT_DELIVERED));
		view.activity("active");
		expect(strip()).toHaveTextContent(NOT_DELIVERED);
		view.unmount();

		const reloaded = await open("active", [waiting(5, LONG_AGO), notDelivered(6, LONG_AGO), event(7, "chat.user_message", { text: "again" }, LONG_AGO)]);
		expect(reloaded.stream.after).toBe(7);
		await waitFor(() => expect(strip()).toHaveTextContent(NOT_DELIVERED));
		await userEvent.click(screen.getByRole("button", { name: "Close" }));
		expect(strip()).toBeNull();
		reloaded.unmount();

		const again = await open("active", [notDelivered(6, LONG_AGO)]);
		expect(strip()).toBeNull();
		again.send(notDelivered(9));
		await waitFor(() => expect(strip()).toHaveTextContent(NOT_DELIVERED));
	});

	it("after a reload shows an old waiting notice only while the agent still asks", async () => {
		const idle = await open("idle", [waiting(5, LONG_AGO)]);
		expect(strip()).toBeNull();
		idle.unmount();
		useTerminalNoticeStore.setState({ settled: {} });
		await open("waiting_input", [waiting(5, LONG_AGO)]);
		await waitFor(() => expect(strip()).toHaveTextContent(WAITING));
	});

	it("shows why a queued turn failed, and drops it from history once the conversation went on", async () => {
		const failed = event(5, "chat.turn_aborted", { turnId: "turn-1", attempt: 1, error: "The file could not be read." });
		const view = await open("idle");
		view.send(waiting(4), failed);
		await waitFor(() => expect(strip()).toHaveTextContent("The file could not be read."));
		await userEvent.click(screen.getByRole("button", { name: "Close" }));
		expect(strip()).toBeNull();
		view.unmount();
		useTerminalNoticeStore.setState({ settled: {} });
		await open("idle", [failed, event(6, "chat.user_message", { text: "next" })]);
		expect(strip()).toBeNull();
	});

	it("hides waiting when the agent finished between two reads of its state", async () => {
		const view = await open("blocked");
		view.send(waiting(5));
		await waitFor(() => expect(strip()).toHaveTextContent(WAITING));
		view.activity("idle");
		expect(strip()).toBeNull();
	});

	it("after a visit to Chat drops only the turn failure Chat showed", async () => {
		const lost = notDelivered(5);
		const failed = event(6, "chat.turn_aborted", { error: "Shown in Chat." });
		await open("idle", [lost, failed], [lost, failed]);
		await waitFor(() => expect(strip()).toHaveTextContent(NOT_DELIVERED));
	});

	it("keeps an unclosed not delivered notice behind a newer waiting one", async () => {
		const view = await open("waiting_input");
		view.send(notDelivered(5), waiting(6));
		await waitFor(() => expect(strip()).toHaveTextContent(WAITING));
		view.activity("active");
		expect(strip()).toHaveTextContent(NOT_DELIVERED);
	});

	it("shows nothing for a plan pause, an unknown code or a notice without text", async () => {
		const view = await open("idle");
		view.send(notice(5, "plan_limit_paused", "Paused."), notice(6, "something_new", "New."), event(7, "session.notice", null), notice(8, "terminal_message_waiting", ""));
		expect(strip()).toBeNull();
		view.send(notice(9, "conversation_not_restored", "The agent starts without the earlier conversation."));
		await waitFor(() => expect(strip()).toHaveTextContent("The agent starts without the earlier conversation."));
	});

	it("treats what the stream replays as history when the history cannot be read", async () => {
		mocks.listChatEvents.mockReset().mockRejectedValue(new Error("offline"));
		mocks.subscribe.mockReset().mockImplementation(() => new Promise<void>(() => undefined));
		render(
			<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
				<CloudTerminalNotice session={session("idle")} shown />
			</QueryClientProvider>,
		);
		await waitFor(() => expect(mocks.subscribe).toHaveBeenCalled());
		const replay = (...events: unknown[]) => act(() => { for (const item of events) mocks.subscribe.mock.calls.at(-1)![0].onEvent(item); });
		replay(event(1, "chat.turn_aborted", { error: "Old failure." }, LONG_AGO), event(2, "chat.user_message", { text: "next" }, LONG_AGO), waiting(3, LONG_AGO));
		expect(strip()).toBeNull();
		replay(notDelivered(4));
		await waitFor(() => expect(strip()).toHaveTextContent(NOT_DELIVERED));
	});

	it("reads a server that refuses the types filter", async () => {
		mocks.listChatEvents.mockRejectedValueOnce(new CloudCpError("bad types", { status: 400 } as never));
		await open("waiting_input", [event(3, "chat.assistant_delta", { text: "hi" }), waiting(5)]);
		await waitFor(() => expect(strip()).toHaveTextContent(WAITING));
	});
});
