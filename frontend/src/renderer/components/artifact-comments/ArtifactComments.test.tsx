import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode, Ref } from "react";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { useUiStore } from "../../stores/ui-store";
import type { CloudCpClient } from "../../lib/cloud-cp";
import type { WorkspaceSession } from "../../types/workspace";
import { TooltipProvider } from "../ui/tooltip";
import { ArtifactCommentsWorkspace } from "./ArtifactComments";
import {
	ARTIFACT_COMMENTS_CONNECT,
	ARTIFACT_COMMENTS_PROTOCOL_VERSION,
	type ArtifactCommentsSnapshot,
	type ArtifactCommentThread,
} from "../../../shared/artifact-comments";
import { unsentArtifactCommentThreads, useArtifactCommentSendStore } from "./send-to-agent";
import { useArtifactComments } from "./useArtifactComments";
import { useCommentBridge } from "./useCommentBridge";

const mocks = vi.hoisted(() => ({ send: vi.fn(), navigate: vi.fn(), client: {} as Record<string, unknown> }));
vi.mock("../../hooks/useCloudCp", () => ({ useCloudCp: () => ({ client: mocks.client, ready: true, baseUrl: "https://cp.test", userId: "owner-1" }) }));
vi.mock("../../hooks/useSendToSessionWorker", () => ({ sessionWorkerMessageMaxBytes: () => undefined, useSendToSessionWorker: () => mocks.send }));
vi.mock("../../lib/navigate-to-session", () => ({ useNavigateToSession: () => mocks.navigate }));
// The published page, framed from the share host: a plain frame here.
vi.mock("../SharedArtifactFrame", () => ({
	SharedArtifactFrame: ({ frameRef, linkId, title }: { frameRef?: Ref<HTMLIFrameElement>; linkId: string; title: string }) => (
		<iframe data-link-id={linkId} data-testid="published-frame" ref={frameRef} title={title} />
	),
}));

const sam = { id: "sam-1", name: "Sam" };
const aditi = { id: "owner-1", name: "Aditi" };

function thread(over: Partial<ArtifactCommentThread> = {}): ArtifactCommentThread {
	return {
		id: "t1",
		version: 3,
		status: "open",
		anchor: { path: "body>main:1>h1:1", tag: "h1", textHash: "9f2c00000000abcd", excerpt: "Cloudflare staging setup for shared video streaming" },
		createdAt: "2026-11-23T08:00:00Z",
		updatedAt: "2026-11-23T09:00:00Z",
		resolvedBy: null,
		resolvedAt: null,
		sentToAgentAt: null,
		sentToAgentCount: 0,
		comments: [
			{ id: "c1", threadId: "t1", clientId: "k1", author: sam, body: "Can we say \"staging only\" in the title? People will skim this and assume it's production.", createdAt: "2026-11-23T08:00:00Z", editedAt: null, deleted: false },
			{ id: "c2", threadId: "t1", clientId: "k2", author: aditi, body: "Yes, will add.", createdAt: "2026-11-23T09:00:00Z", editedAt: null, deleted: false },
		],
		...over,
	};
}

function snapshot(over: Partial<ArtifactCommentsSnapshot> = {}): ArtifactCommentsSnapshot {
	return { version: 3, currentVersion: 3, revision: 41, you: { userId: "owner-1", isOwner: true }, threads: [thread()], ...over };
}

type CommentMethods = Pick<CloudCpClient, "listArtifactShareComments" | "createArtifactShareThread" | "replyArtifactShareThread" | "setArtifactShareThreadStatus" | "editArtifactShareComment" | "deleteArtifactShareComment" | "markArtifactShareThreadSent">;
type FakeClient = { [K in keyof CommentMethods]: Mock<CommentMethods[K]> };

function fakeClient(snap: ArtifactCommentsSnapshot = snapshot()): FakeClient {
	const client: FakeClient = {
		listArtifactShareComments: vi.fn().mockResolvedValue({ notModified: false, snapshot: snap, etag: "\"r41-v3\"" }),
		createArtifactShareThread: vi.fn(),
		replyArtifactShareThread: vi.fn(),
		setArtifactShareThreadStatus: vi.fn(),
		editArtifactShareComment: vi.fn(),
		deleteArtifactShareComment: vi.fn(),
		markArtifactShareThreadSent: vi.fn().mockResolvedValue({ ...snap.threads[0], sentToAgentAt: "2026-11-23T10:42:00Z", sentToAgentCount: 1 }),
	};
	mocks.client = client;
	return client;
}

const localSession = { id: "sess-1", title: "cloudflare-video-setup", workspaceId: "proj-1", mode: "chat" } as WorkspaceSession;

function wrap(_client: FakeClient) {
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return ({ children }: { children: ReactNode }) => (
		<QueryClientProvider client={queryClient}>
			<TooltipProvider>{children}</TooltipProvider>
		</QueryClientProvider>
	);
}

function renderWorkspace(client: FakeClient, { outdated = false, withSession = true } = {}) {
	const onClose = vi.fn();
	const Wrapper = wrap(client);
	render(
		<Wrapper>
			<ArtifactCommentsWorkspace
				kind="html"
				onClose={onClose}
				outdated={outdated}
				sendTarget={withSession ? { session: localSession, path: "docs/cloudflare-staging-setup.html", name: "cloudflare-staging-setup.html" } : undefined}
				slug="cf-staging-x7"
				title="cloudflare-staging-setup.html"
			/>
		</Wrapper>,
	);
	return { onClose };
}

/** Connects the frame's bridge, as the share host's script would, and returns its end of the port. */
async function connectBridge({ ready = true }: { ready?: boolean } = {}): Promise<MessagePort> {
	const frame = screen.getByTestId("published-frame") as HTMLIFrameElement;
	const post = vi.spyOn(frame.contentWindow!, "postMessage").mockImplementation(() => undefined);
	act(() => { frame.dispatchEvent(new Event("load")); });
	const port = (post.mock.calls[0] as unknown as [unknown, string, MessagePort[]])[2][0];
	port.onmessage = (event: MessageEvent) => { bridgeReceived.push(event.data); };
	if (ready) port.postMessage({ type: "ready", protocol: ARTIFACT_COMMENTS_PROTOCOL_VERSION });
	return port;
}

/** What the app has sent the bridge since the test began. */
const bridgeReceived: unknown[] = [];

const newAnchor = { path: "body>main:1>p:2", tag: "p", textHash: "0123456789abcdef", excerpt: "Staging first." };

/** Opens an element's comments as clicking its count would; returns the popover. */
async function openElement(port: MessagePort, path = thread().anchor.path): Promise<HTMLElement> {
	port.postMessage({ type: "marker", path });
	return screen.findByRole("complementary", { name: "Comments" });
}

/** Renders the workspace, waits for its comments and connects the bridge. */
async function ready(client: FakeClient, options?: Parameters<typeof renderWorkspace>[1]) {
	const rendered = renderWorkspace(client, options);
	await waitFor(() => expect(client.listArtifactShareComments).toHaveBeenCalled());
	const port = await connectBridge();
	await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
	return { ...rendered, port };
}

const twoThreads = () => [
	thread(),
	thread({ id: "t2", createdAt: "2026-11-23T09:30:00Z", comments: [{ id: "c3", threadId: "t2", clientId: "k3", author: sam, body: "Title is too long for the sidebar.", createdAt: "2026-11-23T09:30:00Z", editedAt: null, deleted: false }] }),
];

beforeEach(() => {
	mocks.send.mockReset();
	mocks.navigate.mockReset();
	useUiStore.getState().clearGlobalToast();
	bridgeReceived.length = 0;
	useArtifactCommentSendStore.setState({ delivered: {}, inFlight: new Set() });
});

afterEach(() => vi.useRealTimers());

describe("ArtifactCommentsWorkspace", () => {
	it("frames the published link in comment mode: counts on the elements and no popover", async () => {
		const client = fakeClient(snapshot({ threads: twoThreads() }));
		const { port } = await ready(client);
		expect(screen.getByTestId("published-frame")).toHaveAttribute("data-link-id", "cf-staging-x7");
		expect(client.listArtifactShareComments).toHaveBeenCalledWith("cf-staging-x7", expect.not.objectContaining({ etag: expect.anything() }));
		await waitFor(() => expect(bridgeReceived).toContainEqual({ type: "anchors", anchors: [{ path: thread().anchor.path, textHash: thread().anchor.textHash, count: 2 }] }));
		expect(bridgeReceived).toContainEqual({ type: "mode", on: true, kind: "html" });
		expect(screen.queryByRole("complementary", { name: "Comments" })).not.toBeInTheDocument();
		port.close();
	});

	it("says it shows the published version when the local file changed", async () => {
		renderWorkspace(fakeClient(), { outdated: true });
		expect(await screen.findByText("Showing the published version (v3)")).toBeInTheDocument();
	});

	it("opens only the clicked element's comments, beside it, and selects it on the page", async () => {
		const other = thread({ id: "t5", anchor: newAnchor, comments: [{ id: "c5", threadId: "t5", clientId: "k5", author: sam, body: "Which account?", createdAt: "2026-11-23T08:30:00Z", editedAt: null, deleted: false }] });
		const { port } = await ready(fakeClient(snapshot({ threads: [thread(), other] })));
		const popover = await openElement(port);
		expect(await within(popover).findByText(/staging only/)).toBeInTheDocument();
		expect(within(popover).getByText(/1 open/)).toBeInTheDocument();
		expect(within(popover).queryByText("Which account?")).not.toBeInTheDocument();
		await waitFor(() => expect(bridgeReceived).toContainEqual({ type: "select", path: thread().anchor.path }));
		port.close();
	});

	it("closes the popover with ✕ or Esc and stays in comment mode; a second Esc leaves it", async () => {
		const { onClose, port } = await ready(fakeClient());
		const popover = await openElement(port);
		await userEvent.click(within(popover).getByRole("button", { name: "Close comments" }));
		await waitFor(() => expect(screen.queryByRole("complementary", { name: "Comments" })).not.toBeInTheDocument());
		await waitFor(() => expect(bridgeReceived).toContainEqual({ type: "clear" }));
		expect(onClose).not.toHaveBeenCalled();
		await openElement(port);
		port.postMessage({ type: "escape" });
		await waitFor(() => expect(screen.queryByRole("complementary", { name: "Comments" })).not.toBeInTheDocument());
		expect(onClose).not.toHaveBeenCalled();
		port.postMessage({ type: "escape" });
		await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
		port.close();
	});

	it("offers Send to agent to the owner when the file's session is present", async () => {
		const { port } = await ready(fakeClient());
		const popover = await openElement(port);
		expect(await within(popover).findByRole("button", { name: "Send to agent" })).toBeInTheDocument();
		expect(within(popover).getByRole("button", { name: "Resolve" })).toBeInTheDocument();
		port.close();
	});

	it("shows no Send to agent without the file's session, not even disabled", async () => {
		const { port } = await ready(fakeClient(), { withSession: false });
		const popover = await openElement(port);
		expect(await within(popover).findByRole("button", { name: "Resolve" })).toBeInTheDocument();
		expect(within(popover).queryByRole("button", { name: /Send to agent|Send again/ })).not.toBeInTheDocument();
		port.close();
	});

	it("shows no Send to agent to someone who isn't the owner", async () => {
		const { port } = await ready(fakeClient(snapshot({ you: { userId: "sam-1", isOwner: false } })));
		const popover = await openElement(port);
		expect(await within(popover).findByRole("button", { name: "Resolve" })).toBeInTheDocument();
		expect(within(popover).queryByRole("button", { name: /Send to agent/ })).not.toBeInTheDocument();
		port.close();
	});

	it("sends the thread straight away, with no dialog, then marks it sent and confirms", async () => {
		const client = fakeClient();
		mocks.send.mockResolvedValue(undefined);
		const { port } = await ready(client);
		const popover = await openElement(port);
		await userEvent.click(await within(popover).findByRole("button", { name: "Send to agent" }));
		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

		await waitFor(() => expect(client.markArtifactShareThreadSent).toHaveBeenCalledWith("cf-staging-x7", "t1"));
		const [message] = mocks.send.mock.calls[0];
		expect(message).toContain("File: docs/cloudflare-staging-setup.html  (shared link version 3)");
		expect(message).toContain("- Aditi: Yes, will add.");
		expect(mocks.send.mock.invocationCallOrder[0]).toBeLessThan(client.markArtifactShareThreadSent.mock.invocationCallOrder[0]);
		const toast = useUiStore.getState().globalToast;
		expect(toast).toMatchObject({ title: "Sent to cloudflare-video-setup", action: { label: "Open chat" } });
		toast?.action?.run();
		expect(mocks.navigate).toHaveBeenCalledWith("proj-1", "sess-1", undefined);
		port.close();
	});

	it("shows the error under the thread and does not mark it when sending fails", async () => {
		const client = fakeClient();
		mocks.send.mockRejectedValue(new Error("The session isn't running."));
		const { port } = await ready(client);
		const popover = await openElement(port);
		await userEvent.click(await within(popover).findByRole("button", { name: "Send to agent" }));
		expect(await within(popover).findByRole("alert")).toHaveTextContent("The session isn't running.");
		expect(client.markArtifactShareThreadSent).not.toHaveBeenCalled();
		port.close();
	});

	it("bulk sends the unsent threads, anyone's, less those left out, in one message and marks each sent", async () => {
		const second = thread({ id: "t2", anchor: { path: "body>main:1>p:2", tag: "p", textHash: "0123456789abcdef", excerpt: "Staging first." }, comments: [
			{ id: "c3", threadId: "t2", clientId: "k3", author: sam, body: "Mention the bucket name.", createdAt: "2026-11-23T08:30:00Z", editedAt: null, deleted: false },
		] });
		const third = thread({ id: "t3", anchor: { path: "body>main:1>p:3", tag: "p", textHash: "fedcba9876543210", excerpt: "Costs." }, comments: [
			{ id: "c4", threadId: "t3", clientId: "k4", author: aditi, body: "Drop the cost table.", createdAt: "2026-11-23T08:40:00Z", editedAt: null, deleted: false },
		] });
		const sent = thread({ id: "t4", sentToAgentAt: "2026-11-23T10:00:00Z" });
		const client = fakeClient(snapshot({ threads: [thread(), second, third, sent] }));
		mocks.send.mockResolvedValue(undefined);
		const { port } = await ready(client);
		const bar = await screen.findByTestId("published-artifact-comments-bar");
		expect(within(bar).getByRole("status")).toHaveTextContent("3 comments on this file");
		await userEvent.click(within(bar).getByRole("button", { name: /Review/ }));
		const list = await screen.findByRole("list", { name: "Comments not sent yet" });
		const rows = within(list).getAllByRole("listitem");
		expect(rows).toHaveLength(3);
		expect(rows[2]).toHaveTextContent(/^3Aditi/);
		await userEvent.click(within(rows[2]!).getByRole("button", { name: "Don't send" }));
		expect(within(list).getAllByRole("listitem")).toHaveLength(2);
		expect(within(bar).getByRole("status")).toHaveTextContent("2 comments on this file");
		await userEvent.click(within(bar).getByRole("button", { name: "Send to agent" }));

		await waitFor(() => expect(client.markArtifactShareThreadSent).toHaveBeenCalledTimes(2));
		expect(client.markArtifactShareThreadSent.mock.calls.map(([, id]) => id).sort()).toEqual(["t1", "t2"]);
		expect(mocks.send).toHaveBeenCalledTimes(1);
		const [message] = mocks.send.mock.calls[0];
		expect(message).toContain("Yes, will add.");
		expect(message).toContain("Mention the bucket name.");
		expect(message).not.toContain("Drop the cost table.");
		expect(useUiStore.getState().globalToast).toMatchObject({ title: "Sent to cloudflare-video-setup" });
		port.close();
	});

	it("shows no bulk send bar to someone who isn't the owner", async () => {
		const { port } = await ready(fakeClient(snapshot({ you: { userId: "sam-1", isOwner: false } })));
		await screen.findByTestId("published-frame");
		expect(screen.queryByTestId("published-artifact-comments-bar")).not.toBeInTheDocument();
		port.close();
	});

	it("opens the thread chosen in Review, even beside another on the same element", async () => {
		const { port } = await ready(fakeClient(snapshot({ threads: twoThreads() })));
		const bar = await screen.findByTestId("published-artifact-comments-bar");
		for (const [id, text] of [["t2", "Title is too long"], ["t1", "Can we say"]] as const) {
			await userEvent.click(within(bar).getByRole("button", { name: /Review/ }));
			const list = await screen.findByRole("list", { name: "Comments not sent yet" });
			const row = within(list).getAllByRole("listitem").find((item) => item.textContent?.includes(text))!;
			await userEvent.click(within(row).getByText(new RegExp(text)));
			const popover = await screen.findByRole("complementary", { name: "Comments" });
			await waitFor(() => expect(popover.querySelector(`[data-thread-id="${id}"]:not([data-thread-folded])`)).not.toBeNull());
		}
		port.close();
	});

	it("keeps a reply the agent did not get unsent, whatever the sent mark's time", () => {
		const reply = { id: "c9", threadId: "t1", clientId: "k9", author: sam, body: "One more thing.", createdAt: "2026-11-23T09:30:00Z", editedAt: null, deleted: false };
		const marked = thread({ sentToAgentAt: "2026-11-23T10:00:00Z", comments: [...thread().comments, reply] });
		expect(unsentArtifactCommentThreads([marked], {})).toEqual([]);
		expect(unsentArtifactCommentThreads([marked], { t1: ["c1", "c2"] })).toEqual([marked]);
		expect(unsentArtifactCommentThreads([marked], { t1: ["c1", "c2", "c9"] })).toEqual([]);
	});

	it("never sends a thread twice at once from the bar and its own Send", async () => {
		const client = fakeClient();
		let deliver: () => void = () => undefined;
		mocks.send.mockImplementation(() => new Promise<void>((resolve) => { deliver = resolve; }));
		const { port } = await ready(client);
		const bar = await screen.findByTestId("published-artifact-comments-bar");
		await userEvent.click(within(bar).getByRole("button", { name: "Send to agent" }));
		const popover = await openElement(port);
		expect(await within(popover).findByRole("button", { name: "Send to agent" })).toBeDisabled();
		expect(mocks.send).toHaveBeenCalledTimes(1);
		await act(async () => deliver());
		await waitFor(() => expect(client.markArtifactShareThreadSent).toHaveBeenCalledTimes(1));
		expect(useArtifactCommentSendStore.getState().delivered).toEqual({ t1: ["c1", "c2"] });
		port.close();
	});

	it("adds a new comment, or adds it and sends it to the agent at once, from the same box as an unpublished file's", async () => {
		const client = fakeClient(snapshot({ threads: [] }));
		const saved = thread({ id: "t9", anchor: newAnchor, comments: [{ id: "c9", threadId: "t9", clientId: "k9", author: aditi, body: "Say which bucket.", createdAt: "2026-11-23T10:00:00Z", editedAt: null, deleted: false }] });
		client.createArtifactShareThread.mockResolvedValue(saved);
		mocks.send.mockResolvedValue(undefined);
		const { port } = await ready(client);
		port.postMessage({ type: "pick", anchor: newAnchor });
		const popover = await screen.findByRole("complementary", { name: "Comments" });
		expect(within(popover).getByText("Comment")).toBeInTheDocument();
		expect(within(popover).getByText(/send to agent$/)).toBeInTheDocument();
		await userEvent.type(within(popover).getByRole("textbox", { name: "Comment" }), "Say which bucket.");
		await userEvent.keyboard("{Control>}{Enter}{/Control}");
		await waitFor(() => expect(client.markArtifactShareThreadSent).toHaveBeenCalledWith("cf-staging-x7", "t9"));
		expect(client.createArtifactShareThread.mock.invocationCallOrder[0]).toBeLessThan(mocks.send.mock.invocationCallOrder[0]);
		expect(mocks.send.mock.calls[0]![0]).toContain("- Aditi: Say which bucket.");
		port.close();
	});

	it("offers only Add comment on a new comment to someone who isn't the owner", async () => {
		const { port } = await ready(fakeClient(snapshot({ threads: [], you: { userId: "sam-1", isOwner: false } })));
		port.postMessage({ type: "pick", anchor: newAnchor });
		const popover = await screen.findByRole("complementary", { name: "Comments" });
		expect(within(popover).getByRole("button", { name: "Add comment" })).toBeInTheDocument();
		expect(within(popover).queryByRole("button", { name: "Send to agent" })).not.toBeInTheDocument();
		port.close();
	});

	it("labels a thread already sent and offers Send again", async () => {
		const { port } = await ready(fakeClient(snapshot({ threads: [thread({ sentToAgentAt: "2026-11-23T10:42:00Z" })] })));
		const popover = await openElement(port);
		expect(await within(popover).findByText(/^Sent to agent · /)).toBeInTheDocument();
		expect(within(popover).getByRole("button", { name: "Send again" })).toBeInTheDocument();
		port.close();
	});

	it("names a deleted account Former user and a nameless one Orchestrator user", async () => {
		const base = thread();
		const { port } = await ready(fakeClient(snapshot({ threads: [thread({
			status: "resolved",
			resolvedBy: null,
			resolvedAt: "2026-11-23T10:00:00Z",
			comments: [{ ...base.comments[0], author: { id: null, name: "" } }, { ...base.comments[1], author: { id: "u-9", name: "" } }],
		})] })));
		const popover = await openElement(port);
		await userEvent.click(await within(popover).findByRole("button", { name: "Resolved (1)" }));
		expect(within(popover).getByText("Resolved by Former user")).toBeInTheDocument();
		expect(within(popover).getByText("Former user")).toBeInTheDocument();
		expect(within(popover).getByText("Orchestrator user")).toBeInTheDocument();
		port.close();
	});

	it("hides the frame and comments when access is lost", async () => {
		const { CloudCpError } = await import("../../lib/cloud-cp");
		const client = fakeClient();
		client.listArtifactShareComments.mockRejectedValue(new CloudCpError("not found", { status: 404, code: "not_found" }));
		renderWorkspace(client);
		expect(await screen.findByText("You no longer have access to this link")).toBeInTheDocument();
		expect(screen.queryByTestId("published-frame")).not.toBeInTheDocument();
	});

	it("marks an Esc it handles, so full screen doesn't also leave", async () => {
		const { port } = await ready(fakeClient());
		const popover = await openElement(port);
		const notPrevented = fireEvent.keyDown(within(popover).getByRole("button", { name: "Close comments" }), { key: "Escape" });
		expect(notPrevented).toBe(false);
		await waitFor(() => expect(screen.queryByRole("complementary", { name: "Comments" })).not.toBeInTheDocument());
		port.close();
	});

	it("lists every thread read-only, with a notice, on a page whose bridge never answers", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const resolved = thread({ id: "t3", status: "resolved", resolvedBy: aditi, resolvedAt: "2026-11-23T10:00:00Z", anchor: newAnchor, comments: [{ id: "c7", threadId: "t3", clientId: "k7", author: sam, body: "Fixed the wording.", createdAt: "2026-11-23T08:30:00Z", editedAt: null, deleted: false }] });
		const client = fakeClient(snapshot({ threads: [...twoThreads(), resolved] }));
		const { onClose } = renderWorkspace(client);
		await waitFor(() => expect(client.listArtifactShareComments).toHaveBeenCalled());
		const port = await connectBridge({ ready: false });
		expect(screen.queryByRole("complementary", { name: "Comments" })).not.toBeInTheDocument();
		await act(async () => { await vi.advanceTimersByTimeAsync(3_100); });

		const list = await screen.findByRole("complementary", { name: "Comments" });
		expect(within(list).getByRole("status")).toHaveTextContent("This page doesn't support pointing at parts of it.");
		// Under the text each was left on; every open thread shows in full.
		expect(within(list).getByText("Cloudflare staging setup for shared video streaming")).toBeInTheDocument();
		expect(within(list).getByText(/staging only/)).toBeInTheDocument();
		expect(within(list).getByText("Title is too long for the sidebar.")).toBeInTheDocument();
		// Read-only: no reply, resolve, send or ⋯ menu.
		for (const name of ["Resolve", "Reopen", "Send to agent", "Comment actions"]) {
			expect(within(list).queryByRole("button", { name })).not.toBeInTheDocument();
		}
		expect(within(list).queryByRole("textbox", { name: "Reply…" })).not.toBeInTheDocument();
		expect(within(list).queryByTestId("artifact-comments-add")).not.toBeInTheDocument();
		expect(within(list).queryByText("Fixed the wording.")).not.toBeInTheDocument();
		await userEvent.click(within(list).getByRole("button", { name: "Resolved (1)" }));
		expect(within(list).getByText("Fixed the wording.")).toBeInTheDocument();

		// ✕ leaves comment mode: there is nothing else to do on this page.
		await userEvent.click(within(list).getByRole("button", { name: "Close comments" }));
		expect(onClose).toHaveBeenCalledTimes(1);
		port.close();
	});

	it("opens a reply box from the Reply icon: Enter posts and closes it, Esc while empty closes only the box", async () => {
		const client = fakeClient();
		client.replyArtifactShareThread.mockResolvedValue({ id: "c9", threadId: "t1", clientId: "k9", author: aditi, body: "Done", createdAt: "2026-11-23T11:00:00Z", editedAt: null, deleted: false });
		const { port } = await ready(client);
		const popover = await openElement(port);
		await within(popover).findByText("Yes, will add.");
		expect(within(popover).queryByRole("textbox", { name: "Reply…" })).not.toBeInTheDocument();

		await userEvent.click(within(popover).getByRole("button", { name: "Reply" }));
		const box = within(popover).getByRole("textbox", { name: "Reply…" });
		expect(box).toHaveFocus();
		expect(within(popover).queryByRole("button", { name: "Send reply" })).not.toBeInTheDocument();
		await userEvent.keyboard("{Escape}");
		expect(within(popover).queryByRole("textbox", { name: "Reply…" })).not.toBeInTheDocument();
		expect(screen.getByRole("complementary", { name: "Comments" })).toBeInTheDocument();

		await userEvent.click(within(popover).getByRole("button", { name: "Reply" }));
		await userEvent.type(within(popover).getByRole("textbox", { name: "Reply…" }), "Done");
		expect(within(popover).getByRole("button", { name: "Send reply" })).toBeInTheDocument();
		// Esc with text keeps the box and the popover.
		await userEvent.keyboard("{Escape}");
		expect(within(popover).getByRole("textbox", { name: "Reply…" })).toBeInTheDocument();
		await userEvent.keyboard("{Enter}");
		await waitFor(() => expect(client.replyArtifactShareThread).toHaveBeenCalledWith("cf-staging-x7", "t1", { body: "Done", clientId: expect.any(String) }));
		await waitFor(() => expect(within(popover).queryByRole("textbox", { name: "Reply…" })).not.toBeInTheDocument());
		port.close();
	});


	it("shows a reply at once and keeps the text with Retry when it fails", async () => {
		const client = fakeClient();
		client.replyArtifactShareThread.mockRejectedValue(new Error("offline"));
		const { port } = await ready(client);
		const popover = await openElement(port);
		await userEvent.click(await within(popover).findByRole("button", { name: "Reply" }));
		const box = await within(popover).findByRole("textbox", { name: "Reply…" });
		await userEvent.type(box, "On it{Enter}");
		expect(await within(popover).findByText("Couldn't post.")).toBeInTheDocument();
		expect(box).toHaveValue("On it");
		expect(client.replyArtifactShareThread).toHaveBeenCalledWith("cf-staging-x7", "t1", { body: "On it", clientId: expect.any(String) });
		port.close();
	});
});

describe("ArtifactCommentsPanel: a retry after an edit", () => {
	it("posts an edited reply under a new client id, so a lost first answer can't swallow the edit", async () => {
		const client = fakeClient();
		client.replyArtifactShareThread.mockRejectedValueOnce(new Error("offline")).mockResolvedValue({ id: "c9", threadId: "t1", clientId: "k9", author: aditi, body: "On it, today", createdAt: "2026-11-23T11:00:00Z", editedAt: null, deleted: false });
		const { port } = await ready(client);
		const popover = await openElement(port);
		await userEvent.click(await within(popover).findByRole("button", { name: "Reply" }));
		const box = await within(popover).findByRole("textbox", { name: "Reply…" });
		await userEvent.type(box, "On it{Enter}");
		expect(await within(popover).findByText("Couldn't post.")).toBeInTheDocument();
		await userEvent.type(box, ", today");
		await userEvent.click(within(popover).getByRole("button", { name: "Retry" }));
		await waitFor(() => expect(client.replyArtifactShareThread).toHaveBeenCalledTimes(2));
		const [first, second] = client.replyArtifactShareThread.mock.calls.map(([, , input]) => input);
		expect(second.body).toBe("On it, today");
		expect(second.clientId).not.toBe(first.clientId);
		port.close();
	});

	it("posts an edited new comment under a new client id", async () => {
		const client = fakeClient();
		client.createArtifactShareThread.mockRejectedValue(new Error("offline"));
		const { port } = await ready(client);
		port.postMessage({ type: "pick", anchor: newAnchor });
		const popover = await screen.findByRole("complementary", { name: "Comments" });
		const box = within(popover).getByRole("textbox", { name: "Comment" });
		await userEvent.type(box, "Which account?");
		await userEvent.click(within(popover).getByRole("button", { name: "Add comment" }));
		expect(await within(popover).findByText("Couldn't post.")).toBeInTheDocument();
		await userEvent.type(box, " Staging?");
		await userEvent.click(within(popover).getByRole("button", { name: "Retry" }));
		await waitFor(() => expect(client.createArtifactShareThread).toHaveBeenCalledTimes(2));
		const [first, second] = client.createArtifactShareThread.mock.calls.map(([, input]) => input);
		expect(second.body).toBe("Which account? Staging?");
		expect(second.clientId).not.toBe(first.clientId);
		port.close();
	});
});

describe("ArtifactCommentsPanel: one element's comments", () => {
	it("pops up nothing on an artifact with no comments until an element is picked; Esc closes it", async () => {
		const { port } = await ready(fakeClient(snapshot({ threads: [] })));
		expect(screen.queryByRole("complementary", { name: "Comments" })).not.toBeInTheDocument();
		port.postMessage({ type: "pick", anchor: newAnchor });
		const popover = await screen.findByRole("complementary", { name: "Comments" });
		expect(within(popover).getByRole("textbox", { name: "Comment" })).toHaveFocus();
		await userEvent.keyboard("{Escape}");
		await waitFor(() => expect(screen.queryByRole("complementary", { name: "Comments" })).not.toBeInTheDocument());
		port.close();
	});

	it("keeps a failed post's text with Retry under the same client id, then shows the new thread", async () => {
		const posted = thread({ id: "t9", anchor: newAnchor, createdAt: "2026-11-23T11:00:00Z", comments: [{ id: "c9", threadId: "t9", clientId: "k9", author: aditi, body: "Which account?", createdAt: "2026-11-23T11:00:00Z", editedAt: null, deleted: false }] });
		const client = fakeClient();
		client.createArtifactShareThread
			.mockRejectedValueOnce(new Error("offline"))
			.mockImplementationOnce(async () => {
				client.listArtifactShareComments.mockResolvedValue({ notModified: false, snapshot: snapshot({ threads: [thread(), posted] }), etag: "\"r42-v3\"" });
				return posted;
			});
		const { port } = await ready(client);
		port.postMessage({ type: "pick", anchor: newAnchor });
		const popover = await screen.findByRole("complementary", { name: "Comments" });
		const box = within(popover).getByRole("textbox", { name: "Comment" });
		// Never a copy of the element's text.
		expect(within(popover).queryByText("Staging first.")).not.toBeInTheDocument();
		await userEvent.type(box, "Which account?");
		await userEvent.click(within(popover).getByRole("button", { name: "Add comment" }));
		expect(await within(popover).findByText("Couldn't post.")).toBeInTheDocument();
		expect(within(popover).getByRole("textbox", { name: "Comment" })).toHaveValue("Which account?");
		await userEvent.click(within(popover).getByRole("button", { name: "Retry" }));
		await waitFor(() => expect(client.createArtifactShareThread).toHaveBeenCalledTimes(2));
		const [first, second] = client.createArtifactShareThread.mock.calls.map(([, input]) => input);
		expect(second).toEqual(first);
		expect(first).toMatchObject({ version: 3, anchor: newAnchor, body: "Which account?" });
		// Posted: the box gives way to the element's threads, the new one open.
		await waitFor(() => expect(within(popover).getByText("Which account?")).toBeInTheDocument());
		expect(within(popover).queryByRole("textbox", { name: "Comment" })).not.toBeInTheDocument();
		port.close();
	});

	it("offers only a new comment on an element clicked, and only its threads from its count", async () => {
		const { port } = await ready(fakeClient());
		port.postMessage({ type: "pick", anchor: thread().anchor });
		const popover = await screen.findByRole("complementary", { name: "Comments" });
		expect(within(popover).getByRole("textbox", { name: "Comment" })).toHaveFocus();
		expect(within(popover).queryByText("Yes, will add.")).not.toBeInTheDocument();
		expect(within(popover).queryByText(/1 open/)).not.toBeInTheDocument();

		port.postMessage({ type: "marker", path: thread().anchor.path });
		expect(await within(popover).findByText("Yes, will add.")).toBeInTheDocument();
		expect(within(popover).queryByRole("textbox", { name: "Comment" })).not.toBeInTheDocument();
		port.close();
	});

	it("keeps one thread open: the newest, until another is clicked", async () => {
		const { port } = await ready(fakeClient(snapshot({ threads: twoThreads() })));
		const popover = await openElement(port);
		const threadIds = () => [...popover.querySelectorAll("[data-thread-id]")].map((node) => [node.getAttribute("data-thread-id"), node.hasAttribute("data-thread-folded")]);
		await waitFor(() => expect(threadIds()).toEqual([["t2", false], ["t1", true]]));
		expect(within(popover).getAllByRole("button", { name: "Reply" })).toHaveLength(1);
		const folded = within(popover).getByRole("button", { expanded: false, name: /staging only/ });
		expect(within(folded).getByText("1 reply")).toBeInTheDocument();
		await userEvent.click(folded);
		expect(threadIds()).toEqual([["t2", true], ["t1", false]]);
		// No replies: no reply count at all.
		expect(within(popover).getByRole("button", { expanded: false, name: /too long/ }).textContent).not.toMatch(/repl/i);
		port.close();
	});

	it("opens a thread you just posted on an element, as its newest", async () => {
		const posted = thread({ id: "t9", createdAt: "2026-11-23T11:00:00Z", comments: [{ id: "c9", threadId: "t9", clientId: "k9", author: aditi, body: "Which account?", createdAt: "2026-11-23T11:00:00Z", editedAt: null, deleted: false }] });
		const client = fakeClient();
		client.createArtifactShareThread.mockImplementationOnce(async () => {
			client.listArtifactShareComments.mockResolvedValue({ notModified: false, snapshot: snapshot({ threads: [thread(), posted] }), etag: "\"r42-v3\"" });
			return posted;
		});
		const { port } = await ready(client);
		port.postMessage({ type: "pick", anchor: thread().anchor });
		const popover = await screen.findByRole("complementary", { name: "Comments" });
		await userEvent.type(within(popover).getByRole("textbox", { name: "Comment" }), "Which account?");
		await userEvent.click(within(popover).getByRole("button", { name: "Add comment" }));
		await waitFor(() => expect(popover.querySelector('[data-thread-id="t9"]')).not.toBeNull());
		expect(popover.querySelector('[data-thread-id="t9"]')).not.toHaveAttribute("data-thread-folded");
		expect(popover.querySelector('[data-thread-id="t1"]')).toHaveAttribute("data-thread-folded", "true");
		port.close();
	});

	it("keeps resolved threads behind Resolved (N), with who resolved them and Reopen, never Send to agent or a reply box", async () => {
		const client = fakeClient(snapshot({ threads: [thread({ status: "resolved", resolvedBy: aditi, resolvedAt: "2026-11-23T10:00:00Z" })] }));
		const { port } = await ready(client);
		const popover = await openElement(port);
		const toggle = await within(popover).findByRole("button", { name: "Resolved (1)" });
		expect(toggle).toHaveAttribute("aria-expanded", "false");
		expect(within(popover).queryByText("Resolved by Aditi")).not.toBeInTheDocument();
		await userEvent.click(toggle);
		expect(within(popover).getByText("Resolved by Aditi")).toBeInTheDocument();
		expect(within(popover).queryByRole("button", { name: /Send to agent|Send again/ })).not.toBeInTheDocument();
		expect(within(popover).queryByRole("textbox", { name: "Reply…" })).not.toBeInTheDocument();
		await userEvent.click(within(popover).getByRole("button", { name: "Reopen" }));
		await waitFor(() => expect(client.setArtifactShareThreadStatus).toHaveBeenCalledWith("cf-staging-x7", "t1", "open"));
		port.close();
	});

	it("shows the other threads as grey rows to open, and Resolve as an icon on the open one", async () => {
		const client = fakeClient(snapshot({ threads: twoThreads() }));
		const { port } = await ready(client);
		const popover = await openElement(port);
		const row = await within(popover).findByRole("button", { expanded: false, name: /staging only/ });
		expect(row).toHaveAttribute("data-thread-folded", "true");
		expect(row.className).toMatch(/bg-interactive-hover/);
		await userEvent.click(within(popover).getByRole("button", { name: "Resolve" }));
		await waitFor(() => expect(client.setArtifactShareThreadStatus).toHaveBeenCalledWith("cf-staging-x7", "t2", "resolved"));
		port.close();
	});

	it("shows who's in a folded thread as stacked initials, the latest commenter first, in posted order", async () => {
		const ronish = { id: "ronish-1", name: "Ronish Rohan" };
		const dam = { id: "dam-1", name: "Dam Mehta" };
		const c = (id: string, author: typeof sam, at: string, body = "…") => ({ id, threadId: "t1", clientId: `k-${id}`, author, body, createdAt: at, editedAt: null, deleted: false });
		const busy = thread({ comments: [
			c("c1", aditi, "2026-11-23T08:00:00Z", "Too bright on mobile"),
			c("c2", sam, "2026-11-23T08:10:00Z"),
			c("c3", aditi, "2026-11-23T08:20:00Z"),
			c("c4", ronish, "2026-11-23T08:30:00Z"),
			c("c5", dam, "2026-11-23T08:40:00Z"),
		] });
		const { port } = await ready(fakeClient(snapshot({ threads: [busy, twoThreads()[1]!] })));
		const popover = await openElement(port);
		const row = await within(popover).findByRole("button", { expanded: false, name: /Too bright on mobile/ });
		// The latest commenter in front, each person once, three at most and then +N.
		const people = within(row).getByTestId("artifact-comments-people");
		expect([...people.querySelectorAll("[data-testid=artifact-comment-avatar]")].map((node) => node.textContent)).toEqual(["DM", "RR", "AD"]);
		expect(people).toHaveTextContent("+1");
		expect(row).toHaveAccessibleName(/^Dam Mehta, Ronish Rohan, Aditi, Sam:\s*Too bright on mobile/);
		// Order is by when each thread was started; t1's newer replies (08:40) don't lift it above t2 (09:30).
		expect([...popover.querySelectorAll("[data-thread-id]")].map((node) => node.getAttribute("data-thread-id"))).toEqual(["t2", "t1"]);
		port.close();
	});

	it("starts a new comment on the same element from the footer's Add a comment…", async () => {
		const client = fakeClient();
		const { port } = await ready(client);
		const popover = await openElement(port);
		await userEvent.click(await within(popover).findByTestId("artifact-comments-add"));
		await userEvent.type(within(popover).getByRole("textbox", { name: "Comment" }), "One more");
		await userEvent.click(within(popover).getByRole("button", { name: "Add comment" }));
		await waitFor(() => expect(client.createArtifactShareThread).toHaveBeenCalled());
		expect(client.createArtifactShareThread.mock.calls[0]![1]).toMatchObject({ anchor: thread().anchor, body: "One more" });
		port.close();
	});

	it("drops deleted replies, leaves Comment deleted for a deleted first comment, and marks edits", async () => {
		const base = thread();
		const { port } = await ready(fakeClient(snapshot({ threads: [thread({
			comments: [
				{ ...base.comments[0], body: "", deleted: true },
				{ ...base.comments[1], editedAt: "2026-11-23T09:30:00Z" },
				{ id: "c3", threadId: "t1", clientId: "k3", author: sam, body: "", createdAt: "2026-11-23T09:40:00Z", editedAt: null, deleted: true },
			],
		})] })));
		const popover = await openElement(port);
		expect(await within(popover).findAllByText("Comment deleted")).toHaveLength(1);
		expect(popover.querySelector('[data-comment-id="c3"]')).toBeNull();
		expect(within(popover).getByText("edited")).toBeInTheDocument();
		port.close();
	});

	it("offers the owner Delete, in red, on someone else's comment and Edit only on their own", async () => {
		const { port } = await ready(fakeClient());
		const popover = await openElement(port);
		await within(popover).findByText("Yes, will add.");
		const [samMenu, ownMenu] = within(popover).getAllByRole("button", { name: "Comment actions" });
		await userEvent.click(samMenu);
		expect(screen.queryByRole("menuitem", { name: "Edit" })).not.toBeInTheDocument();
		expect(screen.getByRole("menuitem", { name: "Delete" })).toHaveClass("text-destructive");
		await userEvent.keyboard("{Escape}");
		await userEvent.click(ownMenu);
		expect(await screen.findByRole("menuitem", { name: "Edit" })).toBeInTheDocument();
		port.close();
	});

	it("floats over the artifact instead of beside it", async () => {
		const { port } = await ready(fakeClient());
		const popover = await openElement(port);
		expect(popover).toHaveClass("absolute");
		expect(popover.parentElement).toContainElement(screen.getByTestId("published-frame"));
		port.close();
	});

	describe("placement", () => {
		const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");
		beforeEach(() => {
			// A 700px tall frame area; the popover itself measures 0 tall in jsdom, so it always fits.
			Object.defineProperty(HTMLElement.prototype, "clientHeight", {
				configurable: true,
				get(this: HTMLElement) { return this.dataset.testid === "artifact-comments-stage" ? 700 : 0; },
			});
			vi.stubGlobal("ResizeObserver", class { constructor(private readonly callback: () => void) {} observe() { this.callback(); } disconnect() {} });
		});
		afterEach(() => {
			if (original) Object.defineProperty(HTMLElement.prototype, "clientHeight", original);
			vi.unstubAllGlobals();
		});

		it("sits under the selected element and follows it as the page scrolls", async () => {
			const { port } = await ready(fakeClient());
			const popover = await openElement(port);
			expect(popover.style.top).toBe("8px");
			port.postMessage({ type: "selection", path: thread().anchor.path, top: 100, bottom: 180 });
			await waitFor(() => expect(popover.style.top).toBe("188px"));
			expect(popover.style.maxHeight).toBe("504px");
			port.postMessage({ type: "selection", path: thread().anchor.path, top: 40, bottom: 120 });
			await waitFor(() => expect(popover.style.top).toBe("128px"));
			port.postMessage({ type: "selection", path: null, top: 0, bottom: 0 });
			await waitFor(() => expect(popover.style.top).toBe("8px"));
			port.close();
		});

		it("ignores where an element is when it isn't the selected one", async () => {
			const { port } = await ready(fakeClient());
			const popover = await openElement(port);
			port.postMessage({ type: "selection", path: "body>p:9", top: 100, bottom: 180 });
			await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
			expect(popover.style.top).toBe("8px");
			port.close();
		});
	});
});

describe("useArtifactComments", () => {
	it("keeps the same snapshot when the control plane answers no change", async () => {
		const client = fakeClient();
		const { result } = renderHook(() => useArtifactComments("cf-staging-x7"), { wrapper: wrap(client) });
		await waitFor(() => expect(result.current.snapshot).toBeDefined());
		const first = result.current.snapshot;
		client.listArtifactShareComments.mockResolvedValue({ notModified: true, etag: "\"r41-v3\"" });
		await act(async () => { await result.current.refetch(); });
		expect(client.listArtifactShareComments).toHaveBeenLastCalledWith("cf-staging-x7", expect.objectContaining({ etag: "\"r41-v3\"" }));
		expect(result.current.snapshot).toBe(first);
		expect(result.current.openCount).toBe(1);
	});

	it("reads once when the panel opens, then every 30 seconds only while it is open", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const client = fakeClient();
		// The header's count reads always; opening comments adds the panel's own reader.
		function Viewer({ open }: { open: boolean }) {
			useArtifactComments("cf-staging-x7");
			return open ? <Panel /> : null;
		}
		function Panel() {
			useArtifactComments("cf-staging-x7", { panelOpen: true });
			return null;
		}
		const Wrapper = wrap(client);
		const { rerender } = render(<Wrapper><Viewer open={false} /></Wrapper>);
		await waitFor(() => expect(client.listArtifactShareComments).toHaveBeenCalledTimes(1));
		await act(async () => { await vi.advanceTimersByTimeAsync(61_000); });
		expect(client.listArtifactShareComments).toHaveBeenCalledTimes(1);
		rerender(<Wrapper><Viewer open /></Wrapper>);
		await waitFor(() => expect(client.listArtifactShareComments).toHaveBeenCalledTimes(2));
		await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
		// One read for opening, not a second that cancels the first.
		expect(client.listArtifactShareComments).toHaveBeenCalledTimes(2);
		expect(client.listArtifactShareComments.mock.calls.every(([, options]) => !options?.signal?.aborted)).toBe(true);
		await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
		await waitFor(() => expect(client.listArtifactShareComments).toHaveBeenCalledTimes(3));
	});

	it("shows your new comment once when a read lands before the write's answer", async () => {
		const client = fakeClient();
		let answer: (value: ArtifactCommentThread) => void = () => undefined;
		client.createArtifactShareThread.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
		const { result } = renderHook(() => useArtifactComments("cf-staging-x7"), { wrapper: wrap(client) });
		await waitFor(() => expect(result.current.snapshot).toBeDefined());
		const copies = () => result.current.snapshot!.threads.flatMap((one) => one.comments).filter((comment) => comment.body === "Which account?").length;
		let posting: Promise<unknown> = Promise.resolve();
		act(() => { posting = result.current.createThread(newAnchor, "Which account?", "k-dup"); });
		await waitFor(() => expect(copies()).toBe(1));
		const saved = thread({ id: "t9", anchor: newAnchor, comments: [{ id: "c9", threadId: "t9", clientId: "k-dup", author: aditi, body: "Which account?", createdAt: "2026-11-23T11:00:00Z", editedAt: null, deleted: false }] });
		client.listArtifactShareComments.mockResolvedValue({ notModified: false, snapshot: snapshot({ threads: [thread(), saved] }), etag: "\"r42-v3\"" });
		await act(async () => { await result.current.refetch(); });
		expect(copies()).toBe(1);
		answer(saved);
		await act(async () => { await posting; });
		expect(copies()).toBe(1);
	});
});

describe("useCommentBridge", () => {
	it("hands the frame a private port on load and listens only on it", async () => {
		const frame = document.createElement("iframe");
		document.body.append(frame);
		const post = vi.spyOn(frame.contentWindow!, "postMessage").mockImplementation(() => undefined);
		const onPick = vi.fn();
		renderHook(() => useCommentBridge(frame, { onPick }));
		act(() => { frame.dispatchEvent(new Event("load")); });
		expect(post).toHaveBeenCalledWith({ type: ARTIFACT_COMMENTS_CONNECT, protocol: ARTIFACT_COMMENTS_PROTOCOL_VERSION }, "*", [expect.any(MessagePort)]);
		const port = (post.mock.calls[0] as unknown as [unknown, string, MessagePort[]])[2][0];
		const bridgeSide = vi.fn();
		port.onmessage = bridgeSide;
		// A window message never counts, even one shaped like the bridge's.
		act(() => { window.dispatchEvent(new MessageEvent("message", { data: { type: "pick", anchor: { path: "body>p:1", tag: "p", textHash: "0123456789abcdef", excerpt: "Intro" } } })); });
		expect(onPick).not.toHaveBeenCalled();
		port.postMessage({ type: "ready", protocol: ARTIFACT_COMMENTS_PROTOCOL_VERSION });
		port.postMessage({ type: "pick", anchor: { path: "body>p:1", tag: "p", textHash: "0123456789abcdef", excerpt: "Intro" } });
		await waitFor(() => expect(onPick).toHaveBeenCalledWith({ path: "body>p:1", tag: "p", textHash: "0123456789abcdef", excerpt: "Intro" }));
		// Theme goes over right after ready.
		await waitFor(() => expect(bridgeSide.mock.calls.some(([event]) => (event as MessageEvent).data.type === "theme")).toBe(true));
		port.close();
		frame.remove();
	});

	it("says the page is unsupported when no ready comes within 3 seconds of a load, and not once one does", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		const frame = document.createElement("iframe");
		document.body.append(frame);
		const post = vi.spyOn(frame.contentWindow!, "postMessage").mockImplementation(() => undefined);
		const { result } = renderHook(() => useCommentBridge(frame, {}));
		act(() => { frame.dispatchEvent(new Event("load")); });
		await act(async () => { await vi.advanceTimersByTimeAsync(2_900); });
		expect(result.current.unsupported).toBe(false);
		await act(async () => { await vi.advanceTimersByTimeAsync(200); });
		expect(result.current.unsupported).toBe(true);
		// A reload whose bridge answers clears it.
		act(() => { frame.dispatchEvent(new Event("load")); });
		expect(result.current.unsupported).toBe(false);
		const port = (post.mock.calls[1] as unknown as [unknown, string, MessagePort[]])[2][0];
		port.postMessage({ type: "ready", protocol: ARTIFACT_COMMENTS_PROTOCOL_VERSION });
		await act(async () => { await vi.advanceTimersByTimeAsync(3_500); });
		expect(result.current.unsupported).toBe(false);
		port.close();
		frame.remove();
	});

	it("ignores a ready for another protocol version: nothing from the page counts", async () => {
		const frame = document.createElement("iframe");
		document.body.append(frame);
		const post = vi.spyOn(frame.contentWindow!, "postMessage").mockImplementation(() => undefined);
		const onPick = vi.fn();
		renderHook(() => useCommentBridge(frame, { onPick }));
		act(() => { frame.dispatchEvent(new Event("load")); });
		const port = (post.mock.calls[0] as unknown as [unknown, string, MessagePort[]])[2][0];
		port.postMessage({ type: "ready", protocol: ARTIFACT_COMMENTS_PROTOCOL_VERSION + 1 });
		port.postMessage({ type: "pick", anchor: { path: "body>p:1", tag: "p", textHash: "0123456789abcdef", excerpt: "Intro" } });
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(onPick).not.toHaveBeenCalled();
		port.close();
		frame.remove();
	});
});
