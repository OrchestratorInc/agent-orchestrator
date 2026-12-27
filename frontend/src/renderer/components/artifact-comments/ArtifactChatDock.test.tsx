import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseArtifactCommentMessage } from "../../../shared/artifact-comment-batch";
import { CloudCpError } from "../../lib/cloud-cp/errors";
import { artifactCommentsKey, useArtifactCommentsStore } from "../../stores/artifact-comments-store";
import { useUiStore } from "../../stores/ui-store";
import { forgetCarriedByMessage, releaseCarriedArtifactComments, setCarriedByMessage, settleCarriedArtifactComments, takeSessionArtifactComments } from "../chat/ArtifactNotesCards";
import { TooltipProvider } from "../ui/tooltip";
import { ArtifactChatDock, MaybeSentError } from "./ArtifactChatDock";

const KEY = artifactCommentsKey("sess-dock", "plan.md");

function seed() {
	useArtifactCommentsStore.setState({
		pending: {
			[KEY]: { sessionId: "sess-dock", path: "plan.md", name: "plan.md", comments: [{ id: "n1", createdAt: "2026-12-01T10:00:00Z", place: { kind: "selection", quote: "Ship on Friday." }, feedback: "Say which Friday" }] },
		},
		sending: [],
		pickingFor: null,
		shown: null,
	});
}

function Dock(props: Partial<Parameters<typeof ArtifactChatDock>[0]> & { send: Parameters<typeof ArtifactChatDock>[0]["send"] }) {
	return <TooltipProvider><ArtifactChatDock sessionId="sess-dock" {...props} /></TooltipProvider>;
}

describe("ArtifactChatDock", () => {
	beforeEach(seed);
	afterEach(() => useArtifactCommentsStore.setState({ pending: {}, sending: [] }));

	it.each(["Retry", "Send message"])("refreshes %s when chat discards and restores a retained message", async (action) => {
		const send = vi.fn<(message: string) => Promise<void>>().mockResolvedValue(undefined);
		const first = within(render(<Dock send={send} />).container);
		const peer = within(render(<Dock send={send} />).container);
		const retry = action === "Retry";
		if (retry) {
			send.mockRejectedValueOnce(new MaybeSentError("No answer"));
			await userEvent.type(first.getByRole("textbox"), "Review this{Enter}");
			await userEvent.clear(peer.getByRole("textbox"));
			await userEvent.type(peer.getByRole("textbox"), "Next draft");
		}
		let carried: ReturnType<typeof takeSessionArtifactComments> = null;
		act(() => {
			carried = takeSessionArtifactComments("sess-dock", undefined, "Chat")!;
			setCarriedByMessage("held", { carried, typed: "Chat", sessionId: "sess-dock" });
			releaseCarriedArtifactComments(carried);
		});
		const button = (dock: typeof first) => dock.getByRole("button", { name: action });
		expect(button(first)).toBeDisabled();
		act(() => forgetCarriedByMessage(["held"]));
		for (const dock of [first, peer]) expect(button(dock)).toBeEnabled();
		act(() => setCarriedByMessage("held", { carried: carried!, typed: "Chat", sessionId: "sess-dock" }));
		for (const dock of [first, peer]) expect(button(dock)).toBeDisabled();
		await userEvent.type(peer.getByRole("textbox"), "{Enter}");
		expect(send).toHaveBeenCalledTimes(retry ? 1 : 0);
		act(() => forgetCarriedByMessage(["held"]));
		await userEvent.click(button(peer));
		expect(send).toHaveBeenCalledTimes(retry ? 2 : 1);
		if (retry) expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
		expect(first.getByRole("textbox")).toHaveValue(retry ? "Next draft" : "");
		expect(useArtifactCommentsStore.getState().pending[KEY]).toBeUndefined();
		await userEvent.clear(first.getByRole("textbox"));
	});

	it.each(["release", "settle"])("keeps recovery while regular chat carries the note, then handles %s", async (outcome) => {
		const send = vi.fn<(message: string) => Promise<void>>().mockRejectedValueOnce(new MaybeSentError("No answer")).mockResolvedValue(undefined);
		const first = within(render(<Dock send={send} />).container);
		const peer = within(render(<Dock send={send} />).container);
		await userEvent.type(first.getByRole("textbox"), "Review this{Enter}");
		let carried: ReturnType<typeof takeSessionArtifactComments> = null;
		act(() => { carried = takeSessionArtifactComments("sess-dock", undefined, "Chat"); });
		const input = peer.getByRole("textbox");
		await userEvent.clear(input);
		await userEvent.type(input, "Next draft{Enter}");
		for (const dock of [first, peer]) {
			expect(dock.getByRole("alert")).toHaveTextContent("They may have reached the agent already");
			expect(dock.getByRole("button", { name: "Retry" })).toBeDisabled();
		}
		expect(send).toHaveBeenCalledOnce();
		if (outcome === "release") {
			act(() => releaseCarriedArtifactComments(carried!));
			await userEvent.click(peer.getByRole("button", { name: "Retry" }));
			expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
		} else {
			act(() => settleCarriedArtifactComments(carried!));
			expect(send).toHaveBeenCalledOnce();
		}
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		expect(input).toHaveValue("Next draft");
		expect(peer.getByRole("button", { name: "Send message" })).toBeEnabled();
		await userEvent.clear(input);
	});

	it("guards an uncertain text-only send in both docks and retries without later notes or edits", async () => {
		useArtifactCommentsStore.setState({ pending: {} });
		const send = vi.fn<(message: string) => Promise<void>>().mockRejectedValueOnce(new MaybeSentError("No answer")).mockResolvedValue(undefined);
		const first = within(render(<Dock send={send} />).container);
		const peer = within(render(<Dock send={send} />).container);
		await userEvent.type(first.getByRole("textbox"), "Review the plan{Enter}");
		for (const dock of [peer, first]) {
			expect(dock.getByRole("textbox")).toHaveValue("Review the plan");
			await userEvent.type(dock.getByRole("textbox"), "{Enter}");
			expect(send).toHaveBeenCalledOnce();
			expect(dock.getByRole("button", { name: "Send message" })).toBeDisabled();
		}
		await userEvent.clear(peer.getByRole("textbox"));
		await userEvent.type(peer.getByRole("textbox"), "New draft");
		act(seed);
		await userEvent.click(peer.getByRole("button", { name: "Retry" }));
		expect(send.mock.calls).toEqual([["Review the plan"], ["Review the plan"]]);
		expect(first.getByRole("textbox")).toHaveValue("New draft");
		expect(first.getByTestId("artifact-notes-card")).toHaveTextContent("plan.md");
		await userEvent.clear(first.getByRole("textbox"));
	});

	it("dismisses uncertain Cloud text without resending and leaves a definite refusal editable", async () => {
		const send = vi.fn<(message: string) => Promise<void>>()
			.mockRejectedValueOnce(new CloudCpError("Network down", { status: 0 }))
			.mockRejectedValueOnce(new CloudCpError("Stopped", { status: 409 }))
			.mockResolvedValue(undefined);
		render(<Dock send={send} sessionId="text-only" />);
		const input = screen.getByRole("textbox");
		await userEvent.type(input, "Review this{Enter}{Enter}");
		expect(send).toHaveBeenCalledOnce();
		await userEvent.click(screen.getByRole("button", { name: "Discard" }));
		expect(input).toHaveValue("");
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		await userEvent.type(input, "Another{Enter}");
		expect(input).toHaveValue("Another");
		await userEvent.type(input, " message{Enter}");
		expect(send.mock.calls).toEqual([["Review this"], ["Another"], ["Another message"]]);
	});

	it("blocks ordinary sends of uncertain comments until retry or removal", async () => {
		const send = vi.fn(async (_message: string) => { throw new MaybeSentError("failed"); });
		render(<Dock send={send} />);
		const input = screen.getByRole("textbox");
		await userEvent.type(input, "Review this{Enter}");
		expect(await screen.findByRole("alert")).toHaveTextContent("They may have reached the agent already");
		expect(input).toHaveValue("Review this");
		await userEvent.keyboard("{Enter}");
		expect(send).toHaveBeenCalledOnce();
		expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
		await userEvent.click(screen.getByRole("button", { name: "Remove all annotations" }));
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled();
		await userEvent.clear(input);
	});

	it("distinguishes a Cloud refusal from an uncertain send and requires explicit retries", async () => {
		const send = vi.fn<(message: string) => Promise<void>>()
			.mockRejectedValueOnce(new CloudCpError("Session is archived", { status: 409 }))
			.mockRejectedValueOnce(new CloudCpError("Network down", { status: 0 }))
			.mockRejectedValueOnce(new CloudCpError("Bad gateway", { status: 502 }))
			.mockResolvedValue(undefined);
		render(<Dock send={send} />);
		const submit = screen.getByRole("button", { name: "Send message" });
		await userEvent.click(submit);
		expect(await screen.findByRole("alert")).toHaveTextContent("Session is archived");
		await userEvent.click(submit);
		for (let attempt = 0; attempt < 2; attempt++) {
			expect(screen.getByRole("alert")).toHaveTextContent("They may have reached the agent already");
			expect(submit).toBeDisabled();
			await userEvent.click(screen.getByRole("button", { name: "Retry" }));
		}
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
	});

	it("keeps the remaining uncertain note through a partial retry and one that makes no progress", async () => {
		const first = Promise.withResolvers<void>();
		const send = vi.fn<(message: string) => Promise<void>>().mockReturnValueOnce(first.promise).mockResolvedValue(undefined);
		const store = useArtifactCommentsStore.getState();
		store.add(KEY, { sessionId: "sess-dock", name: "plan.md", path: "plan.md" }, { place: { kind: "file" }, feedback: "Check title" });
		const view = render(<Dock maxBytes={4096} send={send} />);
		await userEvent.type(screen.getByRole("textbox"), "Review this{Enter}Follow up");
		await act(async () => first.reject(new MaybeSentError("No answer")));
		act(() => store.update(KEY, "n1", "x".repeat(5000)));
		await userEvent.click(screen.getByRole("button", { name: "Retry" }));
		expect(useArtifactCommentsStore.getState().pending[KEY]?.comments.map((note) => note.id)).toEqual(["n1"]);
		expect(screen.getByRole("alert")).toHaveTextContent("They may have reached the agent already");
		view.rerender(<Dock maxBytes={10} send={send} />);
		await userEvent.click(screen.getByRole("button", { name: "Retry" }));
		expect(send).toHaveBeenCalledTimes(2);
		expect(screen.getByRole("alert")).toHaveTextContent("They may have reached the agent already");
		expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
		view.rerender(<Dock maxBytes={4096} send={send} />);
		await userEvent.click(screen.getByRole("button", { name: "Retry" }));
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		expect(screen.queryByTestId("artifact-notes-card")).not.toBeInTheDocument();
		expect(send.mock.calls.slice(2).every(([message]) => !/Review this|Check title|Follow up/.test(message))).toBe(true);
		expect(screen.getByRole("textbox")).toHaveValue("Follow up");
		await userEvent.clear(screen.getByRole("textbox"));
	});

	it("sends a note too long for one message as several", async () => {
		const store = useArtifactCommentsStore.getState();
		store.update(KEY, "n1", "a".repeat(5000));
		const send = vi.fn(async (_message: string) => {});
		render(<Dock maxBytes={4096} send={send} />);
		await userEvent.click(screen.getByRole("button", { name: "Send message" }));
		await waitFor(() => expect(screen.queryByTestId("artifact-notes-card")).not.toBeInTheDocument());
		expect(send.mock.calls.length).toBeGreaterThan(1);
		expect(send.mock.calls.every(([message]) => message.length > 0 && message.length <= 4096)).toBe(true);
	});

	it("sends the session's notes with what was typed, then offers the session", async () => {
		const send = vi.fn(async (_message: string) => {});
		const onOpenSession = vi.fn();
		render(<Dock onOpenSession={onOpenSession} send={send} />);
		expect(screen.getByTestId("artifact-notes-card")).toHaveTextContent("plan.md");
		await userEvent.type(screen.getByRole("textbox", { name: "Message the agent…" }), "Please fix these");
		const other = render(<Dock send={send} />);
		const otherInput = within(other.container).getByRole("textbox", { name: "Message the agent…" });
		expect(otherInput).toHaveValue("Please fix these");
		await userEvent.keyboard("{Enter}");

		await waitFor(() => expect(send).toHaveBeenCalledOnce());
		const parsed = parseArtifactCommentMessage(send.mock.calls[0]![0])!;
		expect(parsed.message).toBe("Please fix these");
		expect(parsed.batch.comments.map((comment) => comment.feedback)).toEqual(["Say which Friday"]);
		expect(useArtifactCommentsStore.getState().pending[KEY]).toBeUndefined();
		expect(screen.queryByTestId("artifact-notes-card")).not.toBeInTheDocument();
		expect(otherInput).toHaveValue("");
		expect(within(other.container).getByRole("status")).toBeEmptyDOMElement();
		await userEvent.type(otherInput, "Follow up");
		expect(screen.getByText("Please fix these")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Open in session" })).toBeInTheDocument();
		expect(within(other.container).getByRole("status")).toBeEmptyDOMElement();
		await userEvent.clear(otherInput);
		other.unmount();
		expect(screen.getByRole("textbox", { name: "Message the agent…" })).toHaveValue("");
		await userEvent.click(screen.getByRole("button", { name: "Open in session" }));
		expect(onOpenSession).toHaveBeenCalledOnce();
	});

	it("clears the submitted draft with its notes and keeps the next draft through failure and retry", async () => {
		const first = Promise.withResolvers<void>();
		const retry = Promise.withResolvers<void>();
		const send = vi.fn<(message: string) => Promise<void>>().mockReturnValueOnce(first.promise).mockReturnValueOnce(retry.promise);
		render(<Dock send={send} onOpenSession={vi.fn()} />);
		const input = screen.getByRole("textbox", { name: "Message the agent…" });
		await userEvent.type(input, "Update the plan{Enter}");
		expect(input).toHaveValue("");
		expect(screen.queryByTestId("artifact-notes-card")).not.toBeInTheDocument();
		await userEvent.type(input, "Next draft{Enter}");
		expect(send).toHaveBeenCalledOnce();
		await act(async () => first.reject(new MaybeSentError("No answer")));
		await userEvent.type(input, "!{Enter}");
		expect(input).toHaveValue("Next draft!");
		expect(send).toHaveBeenCalledOnce();
		expect(screen.getByRole("alert")).toHaveTextContent("They may have reached the agent already");
		expect(screen.getByRole("alert")).toHaveTextContent("Update the plan");
		expect(screen.getByTestId("artifact-notes-card")).toHaveTextContent("plan.md");
		await userEvent.click(screen.getByRole("button", { name: "Retry" }));
		const parsed = parseArtifactCommentMessage(send.mock.calls[1]![0])!;
		expect(parsed.message).toBe("Update the plan");
		expect(parsed.batch.comments.map((comment) => comment.feedback)).toEqual(["Say which Friday"]);
		await userEvent.type(input, " follow up{Enter}");
		expect(screen.getByRole("alert")).toHaveTextContent("They may have reached the agent already");
		expect(screen.getByRole("button", { name: "Retry" })).toBeDisabled();
		expect(screen.getByRole("button", { name: "Discard" })).toBeDisabled();
		expect(send).toHaveBeenCalledTimes(2);
		await act(async () => retry.resolve());
		expect(input).toHaveValue("Next draft! follow up");
		expect(screen.getByRole("button", { name: "Open in session" })).toBeInTheDocument();
		expect(useArtifactCommentsStore.getState().pending[KEY]).toBeUndefined();
		await userEvent.clear(input);
	});

	it("keeps a separate retry scoped after the newer draft is cleared and retry fails", async () => {
		const first = Promise.withResolvers<void>();
		const retry = Promise.withResolvers<void>();
		const send = vi.fn<(message: string) => Promise<void>>().mockReturnValueOnce(first.promise).mockReturnValueOnce(retry.promise).mockResolvedValue(undefined);
		render(<Dock send={send} />);
		const input = screen.getByRole("textbox");
		await userEvent.type(input, "Review this{Enter}Next draft");
		await act(async () => first.reject(new Error("Stopped")));
		await userEvent.click(screen.getByRole("button", { name: "Retry" }));
		await userEvent.clear(input);
		act(() => {
			useArtifactCommentsStore.getState().add(KEY, { sessionId: "sess-dock", name: "plan.md", path: "plan.md" }, { place: { kind: "file" }, feedback: "Keep the title" });
		});
		await act(async () => retry.reject(new Error("Stopped")));
		expect(input).toHaveValue("");
		await userEvent.click(screen.getByRole("button", { name: "Retry" }));
		expect(send.mock.calls[2]![0]).toBe(send.mock.calls[0]![0]);
		expect(useArtifactCommentsStore.getState().pending[KEY]?.comments.map((note) => note.feedback)).toEqual(["Keep the title"]);
	});

	it("keeps uncertain notes separate in both docks after discarding failed text", async () => {
		const first = Promise.withResolvers<void>();
		const send = vi.fn<(message: string) => Promise<void>>().mockReturnValueOnce(first.promise).mockResolvedValue(undefined);
		const one = within(render(<Dock send={send} />).container);
		const two = within(render(<Dock send={send} />).container);
		await userEvent.type(one.getByRole("textbox"), "Review this{Enter}");
		await userEvent.type(two.getByRole("textbox"), "Next draft");
		await act(async () => first.reject(new CloudCpError("No answer", { status: 0 })));
		await userEvent.click(one.getByRole("button", { name: "Discard" }));
		await userEvent.type(two.getByRole("textbox"), "!{Enter}");
		for (const dock of [one, two]) {
			expect(dock.getByRole("alert")).toHaveTextContent("They may have reached the agent already");
			expect(dock.getByRole("alert")).not.toHaveTextContent("Review this");
			expect(dock.getByRole("button", { name: "Send message" })).toBeDisabled();
		}
		expect(send).toHaveBeenCalledOnce();
		await userEvent.click(two.getByRole("button", { name: "Retry" }));
		const parsed = parseArtifactCommentMessage(send.mock.calls[1]![0])!;
		expect(parsed.message).toBe("");
		expect(parsed.batch.comments.map((comment) => comment.feedback)).toEqual(["Say which Friday"]);
		expect(one.getByRole("textbox")).toHaveValue("Next draft!");
		await userEvent.clear(one.getByRole("textbox"));
	});

	it("sends notes alone, and typed text alone", async () => {
		const send = vi.fn(async (_message: string) => {});
		render(<Dock send={send} />);
		await userEvent.click(screen.getByRole("button", { name: "Send message" }));
		await waitFor(() => expect(send).toHaveBeenCalledOnce());
		expect(parseArtifactCommentMessage(send.mock.calls[0]![0])?.message).toBe("");

		expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
		await userEvent.type(screen.getByRole("textbox", { name: "Message the agent…" }), "Just a question{Enter}");
		await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
		expect(send.mock.calls[1]![0]).toBe("Just a question");
	});

	it("keeps the notes and the text when the send fails", async () => {
		const send = vi.fn(async (_message: string) => { throw new Error("Session is stopped"); });
		render(<Dock send={send} />);
		// (The text typed here stays in memory for the session: later tests use their own.)
		await userEvent.type(screen.getByRole("textbox", { name: "Message the agent…" }), "Fix it{Enter}");
		expect(await screen.findByRole("alert")).toHaveTextContent("Session is stopped");
		expect(useArtifactCommentsStore.getState().pending[KEY]?.comments).toHaveLength(1);
		expect(useArtifactCommentsStore.getState().sending).toEqual([]);
		expect(screen.getByRole("textbox", { name: "Message the agent…" })).toHaveValue("Fix it");
	});

	it("keeps what was typed when the dock closes and opens again", async () => {
		const send = vi.fn(async (_message: string) => {});
		const { unmount } = render(<Dock send={send} sessionId="sess-kept" />);
		await userEvent.type(screen.getByRole("textbox", { name: "Message the agent…" }), "Half a thought");
		unmount();
		render(<Dock send={send} sessionId="sess-kept" />);
		expect(screen.getByRole("textbox", { name: "Message the agent…" })).toHaveValue("Half a thought");
	});

	it("does not offer text again in a dock opened while it is sending, and brings it back if the send fails", async () => {
		useArtifactCommentsStore.setState({ pending: {} });
		let fail: (error: Error) => void = () => {};
		const send = vi.fn((_message: string) => new Promise<void>((_resolve, reject) => { fail = reject; }));
		const first = render(<Dock send={send} sessionId="sess-inflight" />);
		await userEvent.type(screen.getByRole("textbox", { name: "Message the agent…" }), "Fix the header{Enter}");
		expect(send).toHaveBeenCalledOnce();
		first.unmount();
		const second = render(<Dock send={send} sessionId="sess-inflight" />);
		expect(screen.getByRole("textbox", { name: "Message the agent…" })).toHaveValue("");
		second.unmount();
		await act(async () => fail(new Error("Session is stopped")));
		render(<Dock send={send} sessionId="sess-inflight" />);
		expect(screen.getByRole("textbox", { name: "Message the agent…" })).toHaveValue("Fix the header");
		expect(send).toHaveBeenCalledOnce();
	});

	it("adds a new line with Shift+Enter", async () => {
		const send = vi.fn(async (_message: string) => {});
		render(<Dock send={send} sessionId="sess-lines" />);
		await userEvent.type(screen.getByRole("textbox", { name: "Message the agent…" }), "One{Shift>}{Enter}{/Shift}Two");
		expect(send).not.toHaveBeenCalled();
		expect(screen.getByRole("textbox", { name: "Message the agent…" })).toHaveValue("One\nTwo");
	});

	it("leaves out notes a chat message awaiting its outcome holds", async () => {
		const held = artifactCommentsKey("sess-held", "plan.md");
		useArtifactCommentsStore.setState({ pending: { [held]: { sessionId: "sess-held", path: "plan.md", name: "plan.md", comments: [{ id: "h1", createdAt: "2026-12-01T10:00:00Z", place: { kind: "file" }, feedback: "Shorter" }] } } });
		window.localStorage.setItem("ao.artifactComments.carried", JSON.stringify({ "msg-1": { sessionId: "sess-held", typed: "", carried: { ids: ["h1"], text: "x" } } }));
		try {
			const send = vi.fn(async (_message: string) => {});
			render(<Dock send={send} sessionId="sess-held" />);
			expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
			await userEvent.type(screen.getByRole("textbox", { name: "Message the agent…" }), "Only this{Enter}");
			await waitFor(() => expect(send).toHaveBeenCalledOnce());
			expect(send.mock.calls[0]![0]).toBe("Only this");
			expect(useArtifactCommentsStore.getState().pending[held]?.comments).toHaveLength(1);
		} finally {
			window.localStorage.removeItem("ao.artifactComments.carried");
		}
	});

	it("sends as many notes as fit the sender's limit, leaving the rest", async () => {
		const many = Array.from({ length: 40 }, (_, index) => ({ id: `m${index}`, createdAt: `2026-12-01T10:00:${String(index).padStart(2, "0")}Z`, place: { kind: "selection" as const, quote: `Passage number ${index} of the plan, quoted at some length` }, feedback: "Rewrite this passage more plainly" }));
		useArtifactCommentsStore.setState({ pending: { [KEY]: { sessionId: "sess-dock", path: "plan.md", name: "plan.md", comments: many } } });
		const send = vi.fn(async (_message: string) => {});
		render(<Dock maxBytes={4096} send={send} />);
		await userEvent.click(screen.getByRole("button", { name: "Send message" }));
		await waitFor(() => expect(send).toHaveBeenCalledOnce());
		expect(new TextEncoder().encode(send.mock.calls[0]![0]).length).toBeLessThanOrEqual(4096);
		const left = useArtifactCommentsStore.getState().pending[KEY]?.comments.length ?? 0;
		expect(left).toBeGreaterThan(0);
		expect(left).toBeLessThan(40);
	});

	it("says when a note's file and place leave no room in a message from here, sending nothing", async () => {
		const path = "長".repeat(500);
		const tooLong = artifactCommentsKey("sess-long", path);
		useArtifactCommentsStore.setState({ pending: { [tooLong]: { sessionId: "sess-long", path, name: "長".repeat(200), comments: [{ id: "l1", createdAt: "2026-12-01T10:00:00Z", place: { kind: "selection", quote: "長".repeat(600) }, feedback: "書".repeat(1000) }] } } });
		const send = vi.fn(async (_message: string) => {});
		render(<Dock maxBytes={4096} send={send} sessionId="sess-long" />);
		await userEvent.click(screen.getByRole("button", { name: "Send message" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("These notes are too long to send from here.");
		expect(send).not.toHaveBeenCalled();
		expect(useArtifactCommentsStore.getState().pending[tooLong]?.comments).toHaveLength(1);
		expect(useArtifactCommentsStore.getState().sending).toEqual([]);
	});

	it("sends a slash command, or text no note fits beside, alone, and keeps the notes", async () => {
		const key = artifactCommentsKey("sess-alone", "plan.md");
		useArtifactCommentsStore.setState({ pending: { [key]: { sessionId: "sess-alone", path: "plan.md", name: "plan.md", comments: [{ id: "a1", createdAt: "2026-12-01T10:00:00Z", place: { kind: "file" }, feedback: "Shorter." }] } } });
		const send = vi.fn(async (_message: string) => {});
		render(<Dock maxBytes={4096} send={send} sessionId="sess-alone" />);
		await userEvent.type(screen.getByRole("textbox", { name: "Message the agent…" }), "/compact{Enter}");
		await waitFor(() => expect(send).toHaveBeenCalledWith("/compact"));
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		expect(useArtifactCommentsStore.getState().pending[key]?.comments).toHaveLength(1);
		expect(useArtifactCommentsStore.getState().sending).toEqual([]);
	});

	it("keeps what a dock opened during a send has typed when that send succeeds", async () => {
		useArtifactCommentsStore.setState({ pending: {} });
		let done: () => void = () => {};
		const send = vi.fn((_message: string) => new Promise<void>((resolve) => { done = resolve; }));
		const first = render(<Dock send={send} sessionId="sess-newer" />);
		await userEvent.type(within(first.container).getByRole("textbox", { name: "Message the agent…" }), "First{Enter}");
		const second = render(<Dock send={send} sessionId="sess-newer" />);
		await userEvent.type(within(second.container).getByRole("textbox", { name: "Message the agent…" }), "Second thought");
		await act(async () => done());
		second.unmount();
		first.unmount();
		render(<Dock send={send} sessionId="sess-newer" />);
		expect(screen.getByRole("textbox", { name: "Message the agent…" })).toHaveValue("Second thought");
	});

	it("shows a failed send's text and error in the dock open now, keeping its own text", async () => {
		useArtifactCommentsStore.setState({ pending: {} });
		let fail: (error: Error) => void = () => {};
		const send = vi.fn((_message: string) => new Promise<void>((_resolve, reject) => { fail = reject; }));
		const first = render(<Dock send={send} sessionId="sess-open" />);
		await userEvent.type(screen.getByRole("textbox", { name: "Message the agent…" }), "Fix the header{Enter}");
		first.unmount();
		render(<Dock send={send} sessionId="sess-open" />);
		await act(async () => fail(new Error("Session is stopped")));
		expect(screen.getByRole("textbox", { name: "Message the agent…" })).toHaveValue("Fix the header");
		expect(screen.getByRole("alert")).toHaveTextContent("Session is stopped");
	});

	it("keeps a failed send's text above what a dock opened meanwhile has typed, now and when opened again", async () => {
		useArtifactCommentsStore.setState({ pending: {} });
		let fail: (error: Error) => void = () => {};
		const send = vi.fn((_message: string) => new Promise<void>((_resolve, reject) => { fail = reject; }));
		const first = render(<Dock send={send} sessionId="sess-failed-newer" />);
		await userEvent.type(screen.getByRole("textbox", { name: "Message the agent…" }), "Fix the header{Enter}");
		first.unmount();
		const second = render(<Dock send={send} sessionId="sess-failed-newer" />);
		await userEvent.type(screen.getByRole("textbox", { name: "Message the agent…" }), "And the footer");
		await act(async () => fail(new Error("Session is stopped")));
		expect(screen.getByRole("textbox", { name: "Message the agent…" })).toHaveValue("And the footer");
		expect(screen.getByRole("alert")).toHaveTextContent("Fix the header");
		second.unmount();
		render(<Dock send={send} sessionId="sess-failed-newer" />);
		expect(screen.getByRole("textbox", { name: "Message the agent…" })).toHaveValue("And the footer");
		expect(screen.getByRole("alert")).toHaveTextContent("Fix the header");
	});

	it("holds submission across views while still accepting a new draft", async () => {
		const pending = Promise.withResolvers<void>();
		const send = vi.fn((_message: string) => pending.promise);
		const first = render(<Dock send={send} sessionId="sess-both" />);
		await userEvent.type(within(first.container).getByRole("textbox"), "One{Enter}");
		const second = render(<Dock send={send} sessionId="sess-both" />);
		const box = within(second.container).getByRole("textbox");
		await userEvent.type(box, "Two{Enter}");
		expect(within(second.container).getByRole("button", { name: "Send message" })).toBeDisabled();
		expect(send).toHaveBeenCalledOnce();
		await act(async () => pending.resolve());
		expect(box).toHaveValue("Two");
		expect(within(second.container).getByRole("button", { name: "Send message" })).toBeEnabled();
		await userEvent.clear(box);
	});

	it("does not send text past the sender's limit, keeping it to shorten", async () => {
		useArtifactCommentsStore.setState({ pending: {} });
		const send = vi.fn(async (_message: string) => {});
		render(<Dock maxBytes={10} send={send} sessionId="sess-limit" />);
		await userEvent.type(screen.getByRole("textbox", { name: "Message the agent…" }), "Eleven char{Enter}");
		expect(send).not.toHaveBeenCalled();
		expect(screen.getByRole("alert")).toHaveTextContent("too long to send from here");
		expect(screen.getByRole("textbox", { name: "Message the agent…" })).toHaveValue("Eleven char");
	});

	it("sends with Cmd/Ctrl+Enter, Enter making a new line, when the chat is set so", async () => {
		useUiStore.setState({ chatSendKeyMode: "mod-enter" });
		try {
			useArtifactCommentsStore.setState({ pending: {} });
			const send = vi.fn(async (_message: string) => {});
			render(<Dock send={send} sessionId="sess-mod-enter" />);
			const textbox = screen.getByRole("textbox", { name: "Message the agent…" });
			await userEvent.type(textbox, "Two{Enter}lines");
			expect(send).not.toHaveBeenCalled();
			expect(textbox).toHaveValue("Two\nlines");
			await userEvent.keyboard("{Control>}{Enter}{/Control}");
			await waitFor(() => expect(send).toHaveBeenCalledWith("Two\nlines"));
		} finally {
			useUiStore.setState({ chatSendKeyMode: "enter" });
		}
	});
});
