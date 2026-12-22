import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { $getRoot, CONTROLLED_TEXT_INSERTION_COMMAND, type LexicalEditor } from "lexical";
import { SideComposer, appendReference } from "./IndependentSideChats";
import { emptySideChatDraft } from "./sideChatDraft";
import { lexicalEditorText, placeLexicalCaretAtEnd, typeAndPressInLexicalEditor, typeInLexicalEditor } from "../../test/lexical";
import type { DictationEvent } from "../../../shared/dictation";
import { useUiStore } from "../../stores/ui-store";
import { setDictationStreaming } from "../../lib/dictation-preferences";

const dictation = vi.hoisted(() => ({
	listeners: new Set<(event: DictationEvent) => void>(),
	start: vi.fn(async () => {}),
	stop: vi.fn(async () => {}),
}));
vi.mock("../../lib/dictation-client", () => ({
	dictationClient: {
		onEvent: (listener: (event: DictationEvent) => void) => {
			dictation.listeners.add(listener);
			return () => dictation.listeners.delete(listener);
		},
		start: dictation.start,
		stop: dictation.stop,
		cancel: vi.fn(async () => {}),
	},
}));
vi.mock("../../lib/dictation-sound", () => ({ playDictationSound: () => {} }));
vi.mock("./DictationUpgradeDialog", () => ({
	useDictationUpgrade: () => ({ requestStart: async (start: () => void) => start(), dialog: null }),
}));

const side = {
	id: "side-1",
	sessionId: "session-1",
	mainConversationId: "main-1",
	contextMode: "native",
	createdAt: "2026-01-01T00:00:00Z",
	updatedAt: "2026-01-01T00:00:00Z",
	label: "Side",
	state: "ready",
	hasWork: false,
};

function renderSideComposer(
	draft = emptySideChatDraft(),
	flags: { sending?: boolean; ready?: boolean; deliveryPending?: boolean; filePaths?: readonly string[] } = {},
	canCreate = true,
	skills = [{ name: "review", displayName: "review", source: "repo" }],
) {
	const onSend = vi.fn();
	const onAttach = vi.fn();
	const onFocusSide = vi.fn();
	const onCompact = vi.fn();
	const onNavigate = vi.fn();
	const onRemoveAllReferences = vi.fn();
	const onChange = vi.fn();
	const composer = (shown: typeof draft) => (
		<SideComposer
			draft={shown}
			onChange={onChange}
			onSend={onSend}
			onInterrupt={vi.fn()}
			onAttach={onAttach}
			files={[]}
			onRemoveFile={vi.fn()}
			ready
			running={false}
			sending={false}
			{...flags}
			models={[]}
			skills={skills}
			side={side}
			onSettings={vi.fn()}
			onRemoveReference={vi.fn()}
			onRemoveAllReferences={onRemoveAllReferences}
			onFocusSide={canCreate ? onFocusSide : undefined}
			onCompact={onCompact}
			onNavigate={onNavigate}
			focusKey={0}
		/>
	);
	const view = render(composer(draft));
	return {
		onChange,
		showDraft: (text: string) => view.rerender(composer({ ...draft, text })),
		onSend,
		onAttach,
		onFocusSide,
		onCompact,
		onNavigate,
		onRemoveAllReferences,
		field: screen.getByLabelText("Side chat question") as HTMLElement,
	};
}

describe("side composer dictation", () => {
	it("streams dictated words into the side chat composer", async () => {
		useUiStore.setState({ developerMode: false, dictation: true });
		const { field } = renderSideComposer();
		await userEvent.click(screen.getByRole("button", { name: "Dictate" }));
		act(() => {
			for (const listener of dictation.listeners) listener({ type: "listening" });
		});
		act(() => {
			for (const listener of dictation.listeners) listener({ type: "text", text: "hello" });
		});
		expect(field).toHaveTextContent("hello");
		act(() => {
			for (const listener of dictation.listeners) listener({ type: "text", text: "hello there" });
		});
		expect(field).toHaveTextContent("hello there");
		act(() => {
			for (const listener of dictation.listeners) listener({ type: "end", text: "Hello there." });
		});
		expect(field).toHaveTextContent("Hello there.");
	});

	it("restores the destination side's draft when switching sides mid-dictation", async () => {
		setDictationStreaming(false);
		const previous = useUiStore.getState();
		useUiStore.setState({ developerMode: true, dictation: true });
		try {
			const composer = (id: string) => (
				<SideComposer
					draft={emptySideChatDraft()}
					onChange={vi.fn()}
					onSend={vi.fn()}
					onInterrupt={vi.fn()}
					onAttach={vi.fn()}
					files={[]}
					onRemoveFile={vi.fn()}
					ready
					running={false}
					sending={false}
					models={[]}
					skills={[]}
					side={{ ...side, id }}
					onSettings={vi.fn()}
					onRemoveReference={vi.fn()}
					onRemoveAllReferences={vi.fn()}
					focusKey={0}
				/>
			);
			const view = render(composer("side-a"));
			const field = screen.getByLabelText("Side chat question") as HTMLElement;
			await userEvent.click(screen.getByRole("button", { name: "Dictate" }));
			act(() => {
				for (const listener of dictation.listeners) listener({ type: "listening" });
			});
			act(() => {
				for (const listener of dictation.listeners) listener({ type: "text", text: "from side a" });
			});
			// With streaming off the words are buffered, then flushed by the side switch's cleanup.
			expect(field).not.toHaveTextContent("from side a");
			view.rerender(composer("side-b"));
			await waitFor(() => expect(field).not.toHaveTextContent("from side a"));
		} finally {
			setDictationStreaming(true);
			useUiStore.setState({ developerMode: previous.developerMode, dictation: previous.dictation });
		}
	});
});

describe("side composer slash menu", () => {
	it("attaches a clipboard-history image item while leaving its text in the composer", async () => {
		const { field, onAttach } = renderSideComposer();
		await placeLexicalCaretAtEnd(field);
		const image = new File([new Uint8Array([137, 80, 78, 71])], "history.png", { type: "image/png" });
		fireEvent.paste(field, {
			clipboardData: {
				files: [],
				items: [{ kind: "file", type: "image/png", getAsFile: () => image }],
				getData: (type: string) => type === "text/plain" ? "inspect this" : "",
			},
		});
		await waitFor(() => expect(onAttach).toHaveBeenCalledWith([image]));
		await waitFor(() => expect(field).toHaveTextContent("inspect this"));
	});

	it("preserves provider commands when a new side cannot open", async () => {
		const { onSend, onFocusSide, field } = renderSideComposer(emptySideChatDraft(), {}, false);
		await typeInLexicalEditor(field, "/btw");
		expect(screen.queryByRole("option", { name: /^BTW/ })).not.toBeInTheDocument();
		fireEvent.keyDown(field, { key: "Enter" });
		await waitFor(() => expect(onSend).toHaveBeenCalledWith("/btw"));
		expect(onFocusSide).not.toHaveBeenCalled();
	});
	it("keeps a provider's side command alongside description-matched /btw", async () => {
		const {field} = renderSideComposer(emptySideChatDraft(), {}, true, [{name:"side",displayName:"side",source:"provider"}]);
		await typeInLexicalEditor(field, "/side");
		expect(screen.getByRole("option", {name: /^Side/})).toBeInTheDocument();
		expect(screen.getByRole("option", {name: /^BTW/})).toBeInTheDocument();
	});
	it("shows provider skills and inserts /btw without creating or sending", async () => {
		const { onSend, onFocusSide, field } = renderSideComposer();
		await typeInLexicalEditor(field, "/");
		expect(screen.getByRole("option", { name: /^Review/ })).toBeInTheDocument();
		expect(screen.getByRole("option", { name: /^Compact/ })).toBeInTheDocument();
		await userEvent.click(screen.getByRole("option", { name: /^BTW/ }));
		await waitFor(() => expect(field).toHaveTextContent("/btw"));
		expect(onFocusSide).not.toHaveBeenCalled();
		expect(onSend).not.toHaveBeenCalled();
	});
	it("discovers /btw through /side and inserts it on Enter before writing a prompt", async () => {
		const { onSend, onFocusSide, field } = renderSideComposer();
		await typeInLexicalEditor(field, "/side");
		expect(screen.getByRole("option", { name: /^BTW/ })).toBeInTheDocument();
		expect(screen.queryByRole("option", { name: /^Side/ })).not.toBeInTheDocument();
		fireEvent.keyDown(field, { key:"Enter" });
		await waitFor(() => expect(field).toHaveTextContent("/btw"));
		expect(onSend).not.toHaveBeenCalled(); expect(onFocusSide).not.toHaveBeenCalled();
	});

	it("resets the highlighted row when typing filters the open slash menu before Tab", async () => {
		const { field } = renderSideComposer(emptySideChatDraft(), {}, true, [
			{ name: "build", displayName: "build", source: "repo" },
			{ name: "review", displayName: "review", source: "repo" },
		]);
		await typeInLexicalEditor(field, "/");
		fireEvent.keyDown(field, { key: "ArrowDown" });
		expect(screen.getAllByRole("option")[1]).toHaveAttribute("aria-selected", "true");

		await typeAndPressInLexicalEditor(field, "b", "Tab");
		expect(lexicalEditorText(field)).toBe("/btw ");
	});

	it("replaces the live trigger range on pointer pick before the deferred snapshot runs", async () => {
		const { field } = renderSideComposer(emptySideChatDraft(), { filePaths: ["src/alpha.ts", "src/bob.ts"] });
		await typeInLexicalEditor(field, "@");
		const bobOption = screen.getByRole("option", { name: /bob\.ts/ });
		const editor = (field as HTMLElement & { __lexicalEditor?: LexicalEditor }).__lexicalEditor!;
		await act(async () => {
			field.focus();
			editor.update(() => $getRoot().selectEnd(), { discrete: true });
			editor.dispatchCommand(CONTROLLED_TEXT_INSERTION_COMMAND, "b");
		});
		fireEvent.mouseDown(bobOption);
		fireEvent.click(bobOption);
		expect(field.querySelector('[data-composer-token="file"]')).toHaveTextContent("bob.ts");
		expect(lexicalEditorText(field)).toBe("src/bob.ts ");
	});

	it("rejects a stale pointer pick when the live trigger moved to a different key", async () => {
		const { field } = renderSideComposer(emptySideChatDraft(), { filePaths: ["src/alpha.ts", "src/beta.ts"] });
		await typeInLexicalEditor(field, "@al");
		const alphaOption = screen.getByRole("option", { name: /alpha\.ts/ });
		const editor = (field as HTMLElement & { __lexicalEditor?: LexicalEditor }).__lexicalEditor!;
		await act(async () => {
			field.focus();
			editor.update(() => $getRoot().selectEnd(), { discrete: true });
			editor.dispatchCommand(CONTROLLED_TEXT_INSERTION_COMMAND, " @be");
		});
		fireEvent.mouseDown(alphaOption);
		fireEvent.click(alphaOption);
		expect(field.querySelector("[data-composer-token]")).toBeNull();
		expect(lexicalEditorText(field)).toBe("@al @be");
	});

	it("shows ordered references in a removable compact summary", async () => {
		const draft = {
			...emptySideChatDraft(),
			attachments: [{ id: "image", path: ".ao/attachments/shot.png", name: "shot.png", mimeType: "image/png", bytes: 4 }],
			references: [
				{
					id: "one",
					conversationId: "main",
					messageId: "m1",
					revision: 1,
					text: "sun",
					role: "assistant" as const,
				},
				{
					id: "two",
					conversationId: "side",
					messageId: "m2",
					revision: 1,
					text: "moon",
					role: "user" as const,
				},
			],
		};
		const { onRemoveAllReferences, onNavigate } = renderSideComposer(draft);
		const row = screen.getByTestId("side-chat-attachments-and-annotations");
		expect(row).toHaveClass("flex", "flex-wrap", "items-center");
		expect(row).toContainElement(screen.getByRole("button", { name: "2 annotations" }));
		expect(row).toContainElement(screen.getByRole("button", { name: "Remove shot.png" }));
		await userEvent.click(screen.getByRole("button", { name: "2 annotations" }));
		expect(screen.getByRole("button", { name: "sun" })).toBeInTheDocument();
		expect(screen.getAllByRole("button", { name: /Remove annotation/ })).toHaveLength(2);
		await userEvent.click(screen.getByRole("button", { name: "Remove all annotations" }));
		expect(onRemoveAllReferences).toHaveBeenCalledOnce();
		expect(onNavigate).not.toHaveBeenCalled();
	});

	it("keeps what was typed while its earlier drafts come back late, and still takes a new draft", async () => {
		const { field, onChange, showDraft } = renderSideComposer();
		for (const text of ["one", " two", " three"]) {
			const reports = onChange.mock.calls.length;
			await typeInLexicalEditor(field, text);
			await waitFor(() => expect(onChange.mock.calls.length).toBeGreaterThan(reports));
		}
		const typed = lexicalEditorText(field);
		for (const [text] of [...onChange.mock.calls]) {
			showDraft(text);
			expect(lexicalEditorText(field)).toBe(typed);
		}
		showDraft("");
		expect(lexicalEditorText(field)).toBe("");
	});

	it("keeps a typed bare /btw in this side without sending", async () => {
		const { onSend, onFocusSide, field } = renderSideComposer();
		await typeInLexicalEditor(field, "/btw");
		fireEvent.keyDown(field, { key: "Enter" });
		await waitFor(() => expect(field).toHaveTextContent("/btw"));
		expect(onFocusSide).not.toHaveBeenCalled();
		expect(onSend).not.toHaveBeenCalled();
	});

	it("routes /compact to this side instead of sending it as a question", async () => {
		const { onSend, onCompact, field } = renderSideComposer();
		await typeInLexicalEditor(field, "/compact");
		fireEvent.keyDown(field, { key: "Enter" });
		await waitFor(() => expect(onCompact).toHaveBeenCalledTimes(1));
		expect(onSend).not.toHaveBeenCalled();
	});
	it("keeps editing enabled during delivery and blocks uncertain sends", async () => {
		const { field, onSend } = renderSideComposer(emptySideChatDraft(), {
			sending: true,
			deliveryPending: true,
		});
		expect(field).toHaveAttribute("contenteditable", "true");
		await typeInLexicalEditor(field, "next question");
		fireEvent.keyDown(field, { key: "Enter" });
		expect(onSend).not.toHaveBeenCalled();
	});
	it("navigates to the original main selection from its compact popover", async () => {
		const reference = {
			id: "ref",
			conversationId: "main",
			messageId: "source",
			revision: 3,
			text: "selected text",
			role: "assistant" as const,
		};
		const { onNavigate } = renderSideComposer({
			...emptySideChatDraft(),
			references: [reference],
		});
		await userEvent.click(screen.getByRole("button", { name: "1 annotation" }));
		await userEvent.click(screen.getByRole("button", { name: "selected text" }));
		expect(onNavigate).toHaveBeenCalledWith(reference);
	});
	it("allows an excerpt-only send with no typed wording", async () => {
		const reference = {
			id: "ref",
			conversationId: "main",
			messageId: "source",
			revision: 3,
			text: "selected text",
			role: "user" as const,
		};
		const { onSend } = renderSideComposer({
			...emptySideChatDraft(),
			references: [reference],
		});
		await userEvent.click(screen.getByRole("button", { name: "Send message" }));
		expect(onSend).toHaveBeenCalledWith("");
	});
	it("insets its draft and send button the same from both sides as the main composer", () => {
		const { field } = renderSideComposer();
		expect(field).toHaveClass("px-[7px]", "[scrollbar-gutter:stable]");
		expect(screen.getByRole("button", { name: "Send message" }).className).not.toMatch(/(^|\s)(me|mr|pe|pr)-/);
	});
});

describe("side chat references", () => {
	it("keeps a new comment when the same selection is added again", () => {
		const selection = { id: "a", conversationId: "c", messageId: "m", revision: 1, role: "assistant" as const, text: "quoted", order: 1 };
		const first = appendReference(emptySideChatDraft(), { ...selection, comment: "first" }).draft;
		const again = appendReference(first, { ...selection, id: "b", comment: "second" }).draft;
		expect(again.references).toEqual([{ ...selection, comment: "second" }]);
		expect(appendReference(again, { ...selection, id: "c" }).draft).toBe(again);
	});
});

it("keeps what is being typed when a render brings back an earlier keystroke's text", async () => {
	const onChange = vi.fn();
	const composer = (text: string) => (
		<SideComposer
			draft={{ ...emptySideChatDraft(), text }}
			onChange={onChange}
			onSend={vi.fn()}
			onInterrupt={vi.fn()}
			onAttach={vi.fn()}
			files={[]}
			onRemoveFile={vi.fn()}
			ready
			running
			sending={false}
			models={[]}
			skills={[]}
			side={side}
			onSettings={vi.fn()}
			onRemoveReference={vi.fn()}
			onRemoveAllReferences={vi.fn()}
			focusKey={0}
		/>
	);
	const { rerender } = render(composer(""));
	const field = screen.getByLabelText("Side chat question") as HTMLElement;
	await typeInLexicalEditor(field, "Now");
	await waitFor(() => expect(onChange).toHaveBeenLastCalledWith("Now"));
	await typeInLexicalEditor(field, " add");
	await waitFor(() => expect(onChange).toHaveBeenLastCalledWith("Now add"));

	rerender(composer("Now"));
	expect(lexicalEditorText(field)).toBe("Now add");
	rerender(composer("Now add"));
	expect(lexicalEditorText(field)).toBe("Now add");
	rerender(composer(""));
	expect(lexicalEditorText(field)).toBe("");
	rerender(composer("Now add"));
	expect(lexicalEditorText(field)).toBe("Now add");
});
