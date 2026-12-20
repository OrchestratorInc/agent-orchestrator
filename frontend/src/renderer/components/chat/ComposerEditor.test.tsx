import { createRef } from "react";
import { act, render, screen } from "@testing-library/react";
import { $createRangeSelection, $getRoot, $isElementNode, $isTextNode, $setSelection, type LexicalEditor } from "lexical";
import { describe, expect, it } from "vitest";
import { TooltipProvider } from "../ui/tooltip";
import { ComposerEditor, type ComposerEditorHandle } from "./ComposerEditor";
import { lexicalEditorText, placeLexicalCaret, placeLexicalCaretAtEnd, typeInLexicalEditor } from "../../test/lexical";

function renderEditor() {
	const ref = createRef<ComposerEditorHandle>();
	const view = render(
		<TooltipProvider>
			<ComposerEditor
				ref={ref}
				enterSends
				label="Message"
				placeholder="Message"
				menuOpen={false}
				menuId="composer-menu"
				activeIndex={0}
				onChange={() => {}}
				onComplete={() => undefined}
				onEnter={() => false}
				onCompositionChange={() => {}}
				onKeyDown={() => {}}
				onPaste={() => {}}
			/>
		</TooltipProvider>,
	);
	return { ref, field: screen.getByLabelText("Message") as HTMLElement, view };
}

function selectBackward(field: HTMLElement, from: number, to: number) {
	const editor = (field as HTMLElement & { __lexicalEditor?: LexicalEditor }).__lexicalEditor;
	if (!editor) throw new Error("Expected a Lexical editor");
	act(() => {
		editor.update(
			() => {
				const node = $getRoot().getFirstDescendant();
				if (!$isTextNode(node)) throw new Error("Expected composer text");
				node.select(from, to);
			},
			{ discrete: true },
		);
	});
}

function selectRange(field: HTMLElement, from: number, to: number) {
	const editor = (field as HTMLElement & { __lexicalEditor?: LexicalEditor }).__lexicalEditor;
	if (!editor) throw new Error("Expected a Lexical editor");
	act(() => {
		editor.update(
			() => {
				const nodes = $getRoot().getAllTextNodes();
				const point = (offset: number) => {
					let remaining = offset;
					for (const node of nodes) {
						const size = node.getTextContentSize();
						if (remaining <= size) return { node, offset: remaining };
						remaining -= size;
					}
					throw new Error("Offset past the end of the composer");
				};
				const start = point(from);
				const end = point(to);
				const selection = $createRangeSelection();
				selection.anchor.set(start.node.getKey(), start.offset, "text");
				selection.focus.set(end.node.getKey(), end.offset, "text");
				$setSelection(selection);
			},
			{ discrete: true },
		);
	});
}

function selectParagraphStart(field: HTMLElement) {
	const editor = (field as HTMLElement & { __lexicalEditor?: LexicalEditor }).__lexicalEditor;
	if (!editor) throw new Error("Expected a Lexical editor");
	act(() => {
		editor.update(
			() => {
				const paragraph = $getRoot().getFirstChild();
				if (!$isElementNode(paragraph)) throw new Error("Expected a composer paragraph");
				const selection = $createRangeSelection();
				selection.anchor.set(paragraph.getKey(), 0, "element");
				selection.focus.set(paragraph.getKey(), 0, "element");
				$setSelection(selection);
			},
			{ discrete: true },
		);
	});
}

describe("dictation insertion", () => {
	it("lands the finished transcript at the caret as it is when dictation ends", async () => {
		const { ref, field } = renderEditor();
		await typeInLexicalEditor(field, "Hello world");
		await placeLexicalCaret(field, 5);
		act(() => ref.current?.dictate("spoken"));
		await placeLexicalCaretAtEnd(field);
		act(() => ref.current?.dictate("spoken"));
		act(() => ref.current?.endDictation(true));
		expect(lexicalEditorText(field)).toBe("Hello world spoken");
	});

	it("spaces the final words from the start of a backward selection they replace", async () => {
		const { ref, field } = renderEditor();
		await typeInLexicalEditor(field, "Hello world");
		await placeLexicalCaretAtEnd(field);
		act(() => ref.current?.dictate("spoken"));
		selectBackward(field, 11, 6);
		act(() => ref.current?.dictate("spoken"));
		act(() => ref.current?.endDictation(true));
		expect(lexicalEditorText(field)).toBe("Hello spoken");
	});

	it("spaces the final words from the text left before a selection that starts in the run", async () => {
		const { ref, field } = renderEditor();
		await typeInLexicalEditor(field, "Hello world");
		await placeLexicalCaret(field, 5);
		act(() => ref.current?.dictate("spoken"));
		selectRange(field, 6, 18);
		act(() => ref.current?.dictate("spoken"));
		act(() => ref.current?.endDictation(true));
		expect(lexicalEditorText(field)).toBe("Hello spoken");
	});

	it("replaces the same range whichever direction it is selected", async () => {
		for (const [from, to] of [[2, 6], [6, 2]] as const) {
			const { ref, field, view } = renderEditor();
			await typeInLexicalEditor(field, "Hello world");
			await placeLexicalCaret(field, 5);
			act(() => ref.current?.dictate("spoken"));
			selectRange(field, from, to);
			act(() => ref.current?.dictate("spoken"));
			act(() => ref.current?.endDictation(true));
			expect(lexicalEditorText(field)).toBe("He spoken world");
			view.unmount();
		}
	});

	it("reads an element point at a paragraph start as outside the run", async () => {
		const { ref, field } = renderEditor();
		act(() => ref.current?.insertReference("a.ts", "a.ts", "@x"));
		act(() => ref.current?.dictate("spoken"));
		selectParagraphStart(field);
		act(() => ref.current?.dictate("spoken"));
		act(() => ref.current?.endDictation(true));
		expect(lexicalEditorText(field)).toBe("spoken@x ");
	});
});
