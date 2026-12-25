import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import userEvent from "@testing-library/user-event";
import { ChatSelectionActions } from "./ChatSelectionActions";
import { appI18n } from "../../i18n/instance";
import { useKeybindingsStore } from "../../stores/keybindings-store";
import { isMacPlatform } from "../../lib/platform";

const mockPosition = vi.hoisted(() => ({ current: { left: 8, top: 8, visible: true } }));
vi.mock("../../hooks/useChatSelectionPosition", () => ({ useChatSelectionPosition: () => mockPosition.current }));
vi.mock("../../lib/platform", () => ({ isMacPlatform: vi.fn(() => false) }));

beforeEach(() => {
	mockPosition.current = { left: 8, top: 8, visible: true };
	useKeybindingsStore.setState({ overrides: {} });
	vi.mocked(isMacPlatform).mockReturnValue(false);
});
afterEach(() => {
	window.getSelection()?.removeAllRanges();
	document.querySelectorAll("[data-test-chat-selection]").forEach(element => element.remove());
});

function setup() {
	const range = document.createRange();
	const excerpt = { id: "selection", conversationId: "parent", messageId: "message", revision: 4, text: "exact selected text", role: "assistant" as const };
	return { selection: { range, excerpt }, viewportRef: { current: null }, onInvalid: vi.fn(), onAdd: vi.fn() };
}

describe("chat selection actions", () => {
	it.each([false, true])("uses live bindings and hints, including unassign and reset (Mac: %s)", async (isMac) => {
		vi.mocked(isMacPlatform).mockReturnValue(isMac);
		const props = setup();
		const viewport = document.createElement("div");
		viewport.dataset.testChatSelection = ""; viewport.textContent = "selected chat text";
		document.body.append(viewport);
		props.selection.range.selectNodeContents(viewport);
		window.getSelection()!.addRange(props.selection.range);
		render(<ChatSelectionActions {...props} viewportRef={{ current: viewport }} />);
		const button = screen.getByRole("button", { name: "Add to chat" });
		act(() => button.focus());
		window.getSelection()!.removeAllRanges(); window.getSelection()!.addRange(props.selection.range);
		const hint = () => screen.getByRole("tooltip").textContent;
		// The button says Add to chat; its tooltip is the keys alone, as muted glyphs
		// spelled out in hidden text for screen readers.
		expect(hint()).toBe(isMac ? "Command + L⌘L" : "Ctrl + LCtrlL");
		const primary = { ctrlKey: !isMac, metaKey: isMac };
		await act(async () => { expect(fireEvent.keyDown(viewport, { key: "l", ...primary })).toBe(false); });
		expect(props.onAdd).toHaveBeenCalledTimes(1);
		act(() => useKeybindingsStore.setState({ overrides: { "add-selection-to-chat": [{ key: "j", ctrl: !isMac, meta: isMac, shift: true, alt: true }] } }));
		expect(hint()).toBe(isMac ? "Option + Shift + Command + J⌥⇧⌘J" : "Ctrl + Alt + Shift + JCtrlAltShiftJ");
		expect(fireEvent.keyDown(viewport, { key: "l", ...primary })).toBe(true);
		expect(fireEvent.keyDown(viewport, { key: "j", ...primary, shiftKey: true, altKey: true, isComposing: true })).toBe(true);
		await act(async () => { expect(fireEvent.keyDown(viewport, { key: "j", ...primary, shiftKey: true, altKey: true })).toBe(false); });
		expect(props.onAdd).toHaveBeenCalledTimes(2);
		act(() => useKeybindingsStore.setState({ overrides: { "add-selection-to-chat": [] } }));
		expect(screen.queryByRole("tooltip")).toBeNull();
		expect(fireEvent.keyDown(viewport, { key: "l", ...primary })).toBe(true);
		expect(fireEvent.keyDown(viewport, { key: "j", ...primary, shiftKey: true, altKey: true })).toBe(true);
		act(() => useKeybindingsStore.setState({ overrides: {} }));
		await act(async () => { expect(fireEvent.keyDown(viewport, { key: "l", ...primary })).toBe(false); });
		expect(props.onAdd).toHaveBeenCalledTimes(3);
	});
	it("translates excerpt errors without dismissing the selected text", async () => {
		const props = setup();
		props.onAdd.mockRejectedValue(new Error("chat.draft.excerptTextLimit"));
		const view = render(<ChatSelectionActions {...props} />);
		try {
			await act(async () => fireEvent.click(screen.getByRole("button", { name: "Add to chat" })));
			expect(screen.getByRole("alert")).toHaveTextContent("Selected text exceeds 24 KiB");
			await act(async () => { await appI18n.changeLanguage("fr"); });
			expect(screen.getByRole("alert")).toHaveTextContent("Le texte sélectionné dépasse 24 Kio");
			expect(props.onInvalid).not.toHaveBeenCalled();
		} finally {
			view.unmount();
			await appI18n.changeLanguage("en");
		}
	});
	it.each(["{Enter}", " "])("supports native keyboard activation with %s", async (key) => {
		const props = setup(); render(<ChatSelectionActions {...props} />);
		const user = userEvent.setup();
		await user.tab(); await user.tab(); await user.keyboard(key);
		expect(props.onAdd).toHaveBeenCalledExactlyOnceWith("");
	});
	it("shows the selected text it adds as a quote above the comment", () => {
		render(<ChatSelectionActions {...setup()} />);
		expect(document.querySelector("[data-chat-selection-actions] blockquote")).toHaveTextContent("exact selected text");
	});
	it("adds the selection with the comment typed inline", async () => {
		const props = setup(); render(<ChatSelectionActions {...props} />);
		const user = userEvent.setup();
		await user.type(screen.getByRole("textbox", { name: "Comment on the selected text" }), "  make it shorter {Enter}");
		expect(props.onAdd).toHaveBeenCalledExactlyOnceWith("make it shorter");
	});
	it("edits an existing annotation's comment and removes it", async () => {
		const props = setup(); const onRemove = vi.fn();
		props.selection.excerpt = { ...props.selection.excerpt, comment: "old" } as typeof props.selection.excerpt;
		render(<ChatSelectionActions {...props} onRemove={onRemove} />);
		const box = screen.getByRole("textbox", { name: "Comment on the selected text" });
		expect(box).toHaveValue("old");
		expect(box).toHaveFocus();
		const user = userEvent.setup();
		await user.clear(box); await user.type(box, "new");
		await user.click(screen.getByRole("button", { name: "Save comment" }));
		expect(props.onAdd).toHaveBeenCalledExactlyOnceWith("new");
		await user.click(screen.getByRole("button", { name: "Remove annotation" }));
		expect(onRemove).toHaveBeenCalledTimes(1);
		expect(props.onInvalid).toHaveBeenCalledTimes(1);
		await user.type(box, "{Escape}");
		expect(props.onInvalid).toHaveBeenCalledTimes(2);
	});
	it("marks a pinned chat selection but leaves a page selection to its own frame", async () => {
		const highlights = new Map<string, unknown>();
		vi.stubGlobal("Highlight", class { constructor(readonly range: Range) {} });
		vi.stubGlobal("CSS", { highlights });
		try {
			const props = setup();
			const view = render(<ChatSelectionActions {...props} />);
			const user = userEvent.setup();
			await user.click(screen.getByRole("textbox", { name: "Comment on the selected text" }));
			expect(highlights.has("chat-annotation-draft")).toBe(true);
			view.unmount();
			const at = { left: 0, top: 0, width: 10, height: 10 };
			render(<ChatSelectionActions {...props} selection={{ ...props.selection, frame: { element: document.createElement("iframe"), first: at, extent: at } }} />);
			await user.click(screen.getByRole("textbox", { name: "Comment on the selected text" }));
			expect(highlights.has("chat-annotation-draft")).toBe(false);
		} finally {
			vi.unstubAllGlobals();
		}
	});
	it("reports a held note only while it has unsaved text, and releases it on unmount", async () => {
		const props = setup(); const onHeldChange = vi.fn();
		const view = render(<ChatSelectionActions {...props} onHeldChange={onHeldChange} />);
		expect(onHeldChange).toHaveBeenLastCalledWith(false);
		const user = userEvent.setup();
		const box = screen.getByRole("textbox", { name: "Comment on the selected text" });
		await user.type(box, "   ");
		expect(onHeldChange).toHaveBeenLastCalledWith(false);
		await user.type(box, "ask about it");
		expect(onHeldChange).toHaveBeenLastCalledWith(true);
		await user.clear(box);
		expect(onHeldChange).toHaveBeenLastCalledWith(false);
		await user.type(box, "again");
		expect(onHeldChange).toHaveBeenLastCalledWith(true);
		view.unmount();
		expect(onHeldChange).toHaveBeenLastCalledWith(false);
	});
	it("holds an existing annotation only while its note differs from the saved one", async () => {
		const props = setup(); const onHeldChange = vi.fn();
		props.selection.excerpt = { ...props.selection.excerpt, comment: "old" } as typeof props.selection.excerpt;
		render(<ChatSelectionActions {...props} onRemove={vi.fn()} onHeldChange={onHeldChange} />);
		expect(onHeldChange).toHaveBeenLastCalledWith(false);
		const user = userEvent.setup();
		const box = screen.getByRole("textbox", { name: "Comment on the selected text" });
		await user.type(box, "er");
		expect(onHeldChange).toHaveBeenLastCalledWith(true);
		await user.type(box, "{Backspace}{Backspace}");
		expect(onHeldChange).toHaveBeenLastCalledWith(false);
		await user.clear(box);
		expect(onHeldChange).toHaveBeenLastCalledWith(true);
	});
	it("takes focus back for a held note when its source returns, but never from another field", async () => {
		const props = setup();
		const view = render(<ChatSelectionActions {...props} />);
		const user = userEvent.setup();
		const box = screen.getByRole("textbox", { name: "Comment on the selected text" });
		await user.type(box, "keep me");
		mockPosition.current = { left: 8, top: 8, visible: false };
		view.rerender(<ChatSelectionActions {...props} />);
		// Hidden off screen, the box lets go of focus: typing cannot go into it.
		expect(box).not.toHaveFocus();
		mockPosition.current = { left: 8, top: 8, visible: true };
		view.rerender(<ChatSelectionActions {...props} />);
		expect(box).toHaveFocus();
		expect(box).toHaveValue("keep me");
		const composer = document.createElement("textarea");
		composer.dataset.testChatSelection = "";
		document.body.append(composer);
		mockPosition.current = { left: 8, top: 8, visible: false };
		view.rerender(<ChatSelectionActions {...props} />);
		act(() => composer.focus());
		mockPosition.current = { left: 8, top: 8, visible: true };
		view.rerender(<ChatSelectionActions {...props} />);
		expect(composer).toHaveFocus();
	});
	it("focuses a marker editor when it opens, but on return never takes focus from another field", () => {
		const props = setup();
		props.selection.excerpt = { ...props.selection.excerpt, comment: "old" } as typeof props.selection.excerpt;
		const onRemove = vi.fn();
		const edit = () => <ChatSelectionActions {...props} onRemove={onRemove} />;
		const view = render(edit());
		const box = screen.getByRole("textbox", { name: "Comment on the selected text" });
		expect(box).toHaveFocus();
		const composer = document.createElement("textarea");
		composer.dataset.testChatSelection = "";
		document.body.append(composer);
		mockPosition.current = { left: 8, top: 8, visible: false };
		view.rerender(edit());
		act(() => composer.focus());
		mockPosition.current = { left: 8, top: 8, visible: true };
		view.rerender(edit());
		expect(composer).toHaveFocus();
		// With nothing else focused, it takes focus back.
		mockPosition.current = { left: 8, top: 8, visible: false };
		view.rerender(edit());
		act(() => composer.blur());
		mockPosition.current = { left: 8, top: 8, visible: true };
		view.rerender(edit());
		expect(box).toHaveFocus();
	});
	it("does not take focus on return for a selection without a note", () => {
		const props = setup();
		const view = render(<ChatSelectionActions {...props} />);
		mockPosition.current = { left: 8, top: 8, visible: false };
		view.rerender(<ChatSelectionActions {...props} />);
		mockPosition.current = { left: 8, top: 8, visible: true };
		view.rerender(<ChatSelectionActions {...props} />);
		expect(screen.getByRole("textbox", { name: "Comment on the selected text" })).not.toHaveFocus();
	});
	it("shows the side action disabled while checking, then enables it", () => {
		const props = setup(); const onSide = vi.fn();
		const view = render(<ChatSelectionActions {...props} checkingSide />);
		expect(screen.getByRole("button", { name: "Add to side chat" })).toBeDisabled();
		expect(screen.getByRole("button", { name: "Add to chat" })).toBeEnabled();
		view.rerender(<ChatSelectionActions {...props} onSide={onSide} />);
		expect(screen.getByRole("button", { name: "Add to side chat" })).toBeEnabled();
		view.rerender(<ChatSelectionActions {...props} />);
		expect(screen.getAllByRole("button")).toHaveLength(1);
	});
	it("locks duplicate clicks and delivers the original reference once", async () => {
		const props = setup(); let finish!: () => void;
		const onSide = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
		render(<ChatSelectionActions {...props} onSide={onSide} />);
		const button = screen.getByRole("button", { name: "Add to side chat" });
		expect(fireEvent.mouseDown(button)).toBe(false);
		fireEvent.click(button); fireEvent.click(button);
		expect(onSide).toHaveBeenCalledExactlyOnceWith(props.selection.excerpt);
		expect(screen.getByRole("button", { name: "Add to chat" })).toBeDisabled();
		await act(async () => finish());
		expect(props.onInvalid).toHaveBeenCalledTimes(1);
	});
	it("does not dismiss a newer selection after an old request settles", async () => {
		const props = setup(); let finish!: () => void;
		const onSide = () => new Promise<void>((resolve) => { finish = resolve; });
		const view = render(<ChatSelectionActions {...props} onSide={onSide} />);
		fireEvent.click(screen.getByRole("button", { name: "Add to side chat" }));
		view.unmount(); await act(async () => finish());
		expect(props.onInvalid).not.toHaveBeenCalled();
	});
	it.each([new Error("Destination unavailable"), { error: { code: "SIDE_UNAVAILABLE", message: "Destination unavailable" } }])("keeps a failed action retryable and explains its error: %j", async (failure) => {
		const props = setup(); const onSide = vi.fn().mockRejectedValue(failure);
		render(<ChatSelectionActions {...props} onSide={onSide} />);
		await act(async () => fireEvent.click(screen.getByRole("button", { name: "Add to side chat" })));
		expect(screen.getByRole("alert")).toHaveTextContent("Destination unavailable");
		expect(screen.getByRole("button", { name: "Add to side chat" })).toBeEnabled();
		expect(props.onInvalid).not.toHaveBeenCalled();
	});
});

describe("commenting on a selected passage", () => {
	// A selected passage of an agent answer, in a session with comments.
	async function commentSetup(extra: Partial<Parameters<typeof ChatSelectionActions>[0]> = {}) {
		const { CommentMarkersContext } = await import("./AsideMarker");
		const props = setup();
		const message = document.createElement("div");
		message.dataset.testChatSelection = "";
		message.dataset.commentAnchor = "60";
		message.dataset.commentKind = "agent_message";
		message.innerHTML = "<div data-chat-message-body><p>The time goes to the additional repositories.</p></div>";
		document.body.append(message);
		const text = message.querySelector("p")!.firstChild!;
		props.selection.range.setStart(text, 21);
		props.selection.range.setEnd(text, 31);
		window.getSelection()!.removeAllRanges();
		window.getSelection()!.addRange(props.selection.range);
		const startComment = vi.fn();
		const markers = { canComment: true, forMessage: () => undefined, openMessage: vi.fn(), openThread: vi.fn(), startComment };
		render(
			<CommentMarkersContext.Provider value={markers}>
				<ChatSelectionActions {...props} {...extra} viewportRef={{ current: message }} />
			</CommentMarkersContext.Provider>,
		);
		const draft = { anchor: { sequence: 60, kind: "agent_message" }, quote: "additional", excerpt: "The time goes to the additional repositories." };
		return { props, message, startComment, draft };
	}

	it("asks which: Comment for people or Ask the agent, with nothing that reaches the agent until it is chosen", async () => {
		const { props, startComment, draft } = await commentSetup();
		expect(screen.getByRole("button", { name: "Comment" })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Ask the agent" })).toBeInTheDocument();
		// Neither the agent's box nor its add button is there to type into or press.
		expect(screen.queryByRole("textbox")).toBeNull();
		expect(screen.queryByRole("button", { name: "Add to chat" })).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "Comment" }));
		expect(startComment).toHaveBeenCalledWith(draft);
		expect(props.onInvalid).toHaveBeenCalled();
		expect(props.onAdd).not.toHaveBeenCalled();
	});

	it("starts a comment with what is typed on the passage, and never asks the agent", async () => {
		const { props, message, startComment, draft } = await commentSetup();
		// Typing is how people start writing about what they selected.
		expect(fireEvent.keyDown(message, { key: "W" })).toBe(false);
		expect(startComment).toHaveBeenCalledWith({ ...draft, initialText: "W" });
		expect(props.onInvalid).toHaveBeenCalled();
		expect(window.getSelection()!.rangeCount).toBe(0);
		// Enter alone never sends the passage to the agent.
		fireEvent.keyDown(message, { key: "Enter" });
		expect(props.onAdd).not.toHaveBeenCalled();
	});

	it("opens today's box on Ask the agent: Enter adds the passage and the note to the agent's next message", async () => {
		const { props, startComment } = await commentSetup();
		fireEvent.click(screen.getByRole("button", { name: "Ask the agent" }));
		const box = screen.getByRole("textbox", { name: "Ask the agent about the selected text" });
		expect(box).toHaveAttribute("placeholder", "Ask the agent");
		expect(screen.queryByRole("button", { name: "Ask the agent" })).toBeNull();
		expect(document.activeElement).toBe(box);
		fireEvent.change(box, { target: { value: "is this the slow part?" } });
		await act(async () => { fireEvent.keyDown(box, { key: "Enter" }); });
		expect(props.onAdd).toHaveBeenCalledWith("is this the slow part?");
		expect(startComment).not.toHaveBeenCalled();
	});

	it("keeps the add-to-chat shortcut asking the agent on purpose", async () => {
		const { props, message, startComment } = await commentSetup();
		await act(async () => { expect(fireEvent.keyDown(message, { key: "l", ctrlKey: true })).toBe(false); });
		expect(props.onAdd).toHaveBeenCalledTimes(1);
		expect(startComment).not.toHaveBeenCalled();
	});

	it("offers someone who can't prompt the agent only Comment: no Ask the agent, and neither typing nor the shortcut reaches the agent", async () => {
		const { props, message, startComment, draft } = await commentSetup({ canAskAgent: false });
		expect(screen.getByRole("button", { name: "Comment" })).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Ask the agent" })).toBeNull();
		expect(screen.queryByRole("textbox")).toBeNull();
		expect(screen.queryByRole("button", { name: "Add to chat" })).toBeNull();
		// The add-to-chat shortcut has no agent to add to: it is left alone.
		await act(async () => { expect(fireEvent.keyDown(message, { key: "l", ctrlKey: true })).toBe(true); });
		expect(props.onAdd).not.toHaveBeenCalled();
		expect(startComment).not.toHaveBeenCalled();
		// Typing still starts a comment for people.
		fireEvent.keyDown(message, { key: "W" });
		expect(startComment).toHaveBeenCalledWith({ ...draft, initialText: "W" });
		expect(props.onAdd).not.toHaveBeenCalled();
	});

	it("offers nothing on a selection to someone who can neither comment nor prompt the agent", async () => {
		const props = setup();
		const viewport = document.createElement("div");
		viewport.dataset.testChatSelection = ""; viewport.textContent = "selected chat text";
		document.body.append(viewport);
		props.selection.range.selectNodeContents(viewport);
		window.getSelection()!.removeAllRanges();
		window.getSelection()!.addRange(props.selection.range);
		const { container } = render(<ChatSelectionActions {...props} viewportRef={{ current: viewport }} canAskAgent={false} />);
		expect(container.querySelector("[data-chat-selection-actions]")).toBeNull();
		expect(screen.queryByRole("textbox")).toBeNull();
		expect(fireEvent.keyDown(viewport, { key: "l", ctrlKey: true })).toBe(true);
		expect(props.onAdd).not.toHaveBeenCalled();
	});

	it("keeps the toolbar as it was outside a session with comments", () => {
		const props = setup();
		const viewport = document.createElement("div");
		viewport.dataset.testChatSelection = ""; viewport.textContent = "selected chat text";
		document.body.append(viewport);
		props.selection.range.selectNodeContents(viewport);
		render(<ChatSelectionActions {...props} viewportRef={{ current: viewport }} />);
		expect(screen.queryByRole("button", { name: "Comment" })).toBeNull();
		expect(screen.queryByRole("button", { name: "Ask the agent" })).toBeNull();
		const box = screen.getByRole("textbox", { name: "Comment on the selected text" });
		expect(box).toHaveAttribute("placeholder", "Add a comment");
		// Typing on the selection still goes to the box, as before comments.
		window.getSelection()!.removeAllRanges();
		window.getSelection()!.addRange(props.selection.range);
		fireEvent.keyDown(viewport, { key: "W" });
		expect(document.activeElement).toBe(box);
	});
});
