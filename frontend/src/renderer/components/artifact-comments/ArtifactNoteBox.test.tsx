import { act, createEvent, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isMacPlatform } from "../../lib/platform";
import { useKeybindingsStore } from "../../stores/keybindings-store";
import { artifactCommentsKey, useArtifactCommentsStore } from "../../stores/artifact-comments-store";
import { ArtifactNoteBox, closeOneNoteLayer } from "./ArtifactNoteBox";

/** The platform's primary modifier, as the Add to chat shortcut (Ctrl+L, Cmd+L on a Mac) uses it. */
const primary = () => (isMacPlatform() ? { metaKey: true } : { ctrlKey: true });

function setup(props: Partial<Parameters<typeof ArtifactNoteBox>[0]> = {}) {
	const handlers = { onAdd: vi.fn(), onClose: vi.fn(), onDraft: vi.fn() };
	const view = render(<ArtifactNoteBox label="Comment on the selected text in notes.md" {...handlers} {...props} />);
	return { ...handlers, view, textbox: screen.getByRole("textbox", { name: "Comment on the selected text in notes.md" }) };
}

afterEach(() => {
	useKeybindingsStore.setState({ overrides: {} });
});

describe("ArtifactNoteBox", () => {
	it("shows the text the note is on as a quote, and none for a whole-file note", () => {
		const { view } = setup({ quote: "the selected passage" });
		expect(screen.getByTestId("artifact-note-box").querySelector("blockquote")).toHaveTextContent("the selected passage");
		view.unmount();
		setup({ requireText: true });
		expect(screen.getByTestId("artifact-note-box").querySelector("blockquote")).toBeNull();
	});

	it("is one comment of at most 1000 characters with an Add comment icon, and a Send to the agent icon where the comment can go to chat", () => {
		const { textbox, view } = setup();
		expect(screen.getByTestId("artifact-note-box")).toBeInTheDocument();
		expect(textbox).toHaveAttribute("placeholder", "Add a comment");
		expect(textbox).toHaveAttribute("maxLength", "1000");
		expect(textbox).toHaveClass("scrollbar-none", "edge-fade");
		expect(screen.getAllByRole("button").map((button) => button.getAttribute("aria-label"))).toEqual(["Add comment to the file"]);
		expect(screen.getByRole("button", { name: "Add comment to the file" }).textContent).toBe("");
		view.unmount();
		setup({ onSendInChat: vi.fn() });
		expect(screen.getAllByRole("button").map((button) => button.getAttribute("aria-label"))).toEqual(["Send to the agent", "Add comment to the file"]);
	});

	it("says on hover which button adds the comment and which sends it to the agent", async () => {
		setup({ onSendInChat: vi.fn() });
		await userEvent.hover(screen.getByRole("button", { name: "Add comment to the file" }));
		expect(await screen.findByRole("tooltip")).toHaveTextContent("Add comment to the file");
		await userEvent.unhover(screen.getByRole("button", { name: "Add comment to the file" }));
		await userEvent.hover(screen.getByRole("button", { name: "Send to the agent" }));
		expect(await screen.findByRole("tooltip", { name: /Send to the agent/ })).not.toHaveTextContent(/Shift|⇧/);
	});

	it("adds the trimmed comment on Enter", async () => {
		const { onAdd, onClose, textbox } = setup();
		await userEvent.type(textbox, "  Use a TTL  {Enter}");
		expect(onAdd).toHaveBeenCalledExactlyOnceWith("Use a TTL");
		expect(onClose).not.toHaveBeenCalled();
	});

	it("adds the trimmed comment from Add comment, or sends it in chat as well from the Send in chat icon", async () => {
		const onSendInChat = vi.fn();
		const { onAdd, textbox } = setup({ onSendInChat });
		await userEvent.type(textbox, " Use a TTL ");
		await userEvent.click(screen.getByRole("button", { name: "Send to the agent" }));
		expect(onSendInChat).toHaveBeenCalledExactlyOnceWith("Use a TTL");
		expect(onAdd).not.toHaveBeenCalled();
		await userEvent.click(screen.getByRole("button", { name: "Add comment to the file" }));
		expect(onAdd).toHaveBeenCalledExactlyOnceWith("Use a TTL");
	});

	it("puts the comment in the chat box on the Add to chat shortcut, and sends it on Ctrl/Cmd+Enter", async () => {
		const onAddToChat = vi.fn();
		const onSendInChat = vi.fn();
		const { onAdd, textbox, view } = setup({ onAddToChat, onSendInChat });
		await userEvent.type(textbox, "Use a TTL");
		fireEvent.keyDown(textbox, { key: "l", ...primary() });
		expect(onAddToChat).toHaveBeenCalledExactlyOnceWith("Use a TTL");
		expect(onSendInChat).not.toHaveBeenCalled();
		view.unmount();

		const again = setup({ onAddToChat, onSendInChat });
		await userEvent.type(again.textbox, "Cache it");
		expect(fireEvent.keyDown(again.textbox, { key: "Enter", ...primary() })).toBe(false);
		expect(onSendInChat).toHaveBeenCalledExactlyOnceWith("Cache it");
		expect(onAddToChat).toHaveBeenCalledTimes(1);
		expect(again.onAdd).not.toHaveBeenCalled();
		expect(onAdd).not.toHaveBeenCalled();
	});

	it("adds on the Add to chat shortcut, as rebound", async () => {
		const { onAdd, textbox } = setup();
		await userEvent.type(textbox, "Use a TTL");
		expect(fireEvent.keyDown(textbox, { key: "l", ...primary() })).toBe(false);
		expect(onAdd).toHaveBeenCalledExactlyOnceWith("Use a TTL");

		const isMac = isMacPlatform();
		act(() => useKeybindingsStore.setState({ overrides: { "add-selection-to-chat": [{ key: "j", ctrl: !isMac, meta: isMac, shift: true, alt: true }] } }));
		// The default keys no longer add; the new ones do.
		fireEvent.keyDown(textbox, { key: "l", ...primary() });
		expect(onAdd).toHaveBeenCalledTimes(1);
		fireEvent.keyDown(textbox, { key: "j", ...primary(), shiftKey: true, altKey: true });
		expect(onAdd).toHaveBeenCalledTimes(2);
	});

	it("takes Shift+Enter as a new line, not an add", async () => {
		const { onAdd, textbox } = setup();
		await userEvent.type(textbox, "First{Shift>}{Enter}{/Shift}Second");
		expect(onAdd).not.toHaveBeenCalled();
		expect(textbox).toHaveValue("First\nSecond");
	});

	it.each([
		{ isComposing: true, keyCode: 0 },
		{ isComposing: false, keyCode: 229 },
	])("leaves composition keys to the IME (%j)", async (composition) => {
		const onSendInChat = vi.fn();
		const { onAdd, onClose, textbox } = setup({ onSendInChat });
		await waitFor(() => expect(textbox).toHaveFocus());
		fireEvent.change(textbox, { target: { value: "Keep this draft" } });
		expect(fireEvent.keyDown(textbox, { ...composition, key: "Escape" })).toBe(true);
		expect(fireEvent.keyDown(textbox, { ...composition, key: "Enter" })).toBe(true);
		expect(fireEvent.keyDown(textbox, { ...composition, key: "Enter", ...primary() })).toBe(true);
		expect(onClose).not.toHaveBeenCalled();
		expect(onAdd).not.toHaveBeenCalled();
		expect(onSendInChat).not.toHaveBeenCalled();
		expect(textbox).toHaveFocus();
		expect(textbox).toHaveValue("Keep this draft");
	});

	it("ignores the Escape an input method hands on after composition ends", () => {
		const { onClose, textbox } = setup();
		const ended = createEvent.compositionEnd(textbox);
		fireEvent(textbox, ended);
		const escapeAt = (timeStamp: number) => {
			const event = createEvent.keyDown(textbox, { key: "Escape", keyCode: 27 });
			Object.defineProperty(event, "timeStamp", { value: timeStamp });
			return fireEvent(textbox, event);
		};

		expect(escapeAt(ended.timeStamp - 1)).toBe(false);
		expect(onClose).not.toHaveBeenCalled();
		fireEvent.keyDown(textbox, { key: "Escape", repeat: true });
		expect(onClose).not.toHaveBeenCalled();
		escapeAt(ended.timeStamp + 1);
		expect(onClose).toHaveBeenCalledOnce();
	});

	it("closes on Escape from its own buttons too, adding nothing", () => {
		const { onAdd, onClose } = setup({ onRemove: vi.fn() });
		fireEvent.keyDown(screen.getByRole("button", { name: "Remove annotation" }), { key: "Escape" });
		expect(onClose).toHaveBeenCalledOnce();
		expect(onAdd).not.toHaveBeenCalled();
	});

	it("closes on Escape from its buttons when a dialog around it has already marked the Escape as the box's", () => {
		const claim = (event: KeyboardEvent) => { if (event.key === "Escape") event.preventDefault(); };
		document.addEventListener("keydown", claim, true);
		try {
			const { onClose } = setup({ onSendInChat: vi.fn() });
			fireEvent.keyDown(screen.getByRole("button", { name: "Send to the agent" }), { key: "Escape" });
			expect(onClose).toHaveBeenCalledOnce();
		} finally {
			document.removeEventListener("keydown", claim, true);
		}
	});

	it("closes on Escape, adding nothing and keeping no draft", async () => {
		const { onAdd, onClose, onDraft, textbox, view } = setup();
		await userEvent.type(textbox, "Half a thought");
		onDraft.mockClear();
		fireEvent.keyDown(textbox, { key: "Escape" });
		expect(onClose).toHaveBeenCalledOnce();
		expect(onAdd).not.toHaveBeenCalled();
		view.unmount();
		expect(onDraft).not.toHaveBeenCalled();
	});

	it("adds an empty comment, as a note on part of the file can be that part alone", async () => {
		const { onAdd, textbox } = setup();
		fireEvent.keyDown(textbox, { key: "Enter" });
		expect(onAdd).toHaveBeenCalledExactlyOnceWith("");
	});

	it("needs a comment when it requires text, as a whole-file note does", async () => {
		const { onAdd, textbox } = setup({ requireText: true });
		const add = screen.getByRole("button", { name: "Add comment to the file" });
		expect(add).toBeDisabled();
		await userEvent.type(textbox, "   {Enter}");
		expect(onAdd).not.toHaveBeenCalled();
		await userEvent.type(textbox, "Tighten it");
		expect(add).toBeEnabled();
		fireEvent.keyDown(textbox, { key: "Enter" });
		expect(onAdd).toHaveBeenCalledExactlyOnceWith("Tighten it");
	});

	it("edits a note already added: Save its changed comment, or remove it with the bin", async () => {
		const onRemove = vi.fn();
		const first = setup({ initialText: "Rename to Impact.", onRemove });
		expect(first.textbox).toHaveValue("Rename to Impact.");
		expect(screen.queryByRole("button", { name: "Send to the agent" })).not.toBeInTheDocument();
		await userEvent.clear(first.textbox);
		await userEvent.type(first.textbox, "Call it Impact.");
		await userEvent.click(screen.getByRole("button", { name: "Save comment" }));
		expect(first.onAdd).toHaveBeenCalledExactlyOnceWith("Call it Impact.");
		first.view.unmount();

		const second = setup({ initialText: "Rename to Impact.", onRemove });
		await userEvent.click(screen.getByRole("button", { name: "Remove annotation" }));
		expect(onRemove).toHaveBeenCalledOnce();
		expect(second.onAdd).not.toHaveBeenCalled();
		second.view.unmount();
		// Removed, the note keeps no draft.
		expect(second.onDraft).not.toHaveBeenCalled();
	});

	it("keeps what it holds as a draft when it goes away unadded, and not once added", async () => {
		const unadded = setup();
		await userEvent.type(unadded.textbox, "Half a thought");
		unadded.view.unmount();
		expect(unadded.onDraft).toHaveBeenLastCalledWith("Half a thought");

		const added = setup();
		await userEvent.type(added.textbox, "Whole thought{Enter}");
		expect(added.onAdd).toHaveBeenCalledOnce();
		// Told once, when it first held a comment; nothing once added.
		expect(added.onDraft.mock.calls).toEqual([["W"]]);
		added.view.unmount();
		expect(added.onDraft.mock.calls).toEqual([["W"]]);
	});

	it("tells as it is typed whether it holds a comment, so a press outside keeps a written one", async () => {
		const { onDraft, textbox } = setup();
		await userEvent.type(textbox, "Ok");
		expect(onDraft.mock.calls).toEqual([["O"]]);
		await userEvent.clear(textbox);
		expect(onDraft.mock.calls).toEqual([["O"], [""]]);
	});

	it("copies the quote it is on when its own text has nothing selected", () => {
		const { textbox } = setup({ quote: "Cache the session list." });
		const setData = vi.fn();
		fireEvent.copy(textbox, { clipboardData: { setData } });
		expect(setData).toHaveBeenCalledWith("text/plain", "Cache the session list.");
	});

	it("closes notes one layer at a time from anywhere: a box open in the container, then the shown note, then comment mode", () => {
		const key = artifactCommentsKey("sess-1", "notes.md");
		const { onClose, view } = setup();
		const outside = document.createElement("div");
		document.body.append(outside);
		try {
			act(() => {
				useArtifactCommentsStore.getState().setPicking(key);
				useArtifactCommentsStore.getState().setShown({ key, id: "c1" });
			});
			// A box elsewhere is not this container's.
			expect(closeOneNoteLayer(outside, undefined)).toBe(false);
			expect(onClose).not.toHaveBeenCalled();
			expect(closeOneNoteLayer(view.container, key)).toBe(true);
			expect(onClose).toHaveBeenCalledOnce();
			view.unmount();
			expect(closeOneNoteLayer(view.container, key)).toBe(true);
			expect(useArtifactCommentsStore.getState().shown).toBeNull();
			expect(useArtifactCommentsStore.getState().pickingFor).toBe(key);
			expect(closeOneNoteLayer(view.container, key)).toBe(true);
			expect(useArtifactCommentsStore.getState().pickingFor).toBeNull();
			expect(closeOneNoteLayer(view.container, key)).toBe(false);
		} finally {
			outside.remove();
			useArtifactCommentsStore.setState({ pickingFor: null, shown: null });
		}
	});

	it("gives focus back to what opened it, a note's pin, once it goes", async () => {
		const view = render(<button type="button">1</button>);
		const pin = screen.getByRole("button", { name: "1" });
		pin.focus();
		view.rerender(<><button type="button">1</button><ArtifactNoteBox onAdd={vi.fn()} onClose={vi.fn()} /></>);
		await waitFor(() => expect(screen.getByRole("textbox")).toHaveFocus());
		view.rerender(<button type="button">1</button>);
		await waitFor(() => expect(pin).toHaveFocus());
	});
});
