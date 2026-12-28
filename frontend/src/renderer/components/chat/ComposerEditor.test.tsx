import { createRef } from "react";
import { act, render, screen } from "@testing-library/react";
import { $createRangeSelection, $getRoot, $getSelection, $isElementNode, $isRangeSelection, $isTextNode, $setSelection, type LexicalEditor } from "lexical";
import { describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "../ui/tooltip";
import { ComposerEditor, type ComposerEditorHandle } from "./ComposerEditor";
import { lexicalEditorText, placeLexicalCaret, placeLexicalCaretAtEnd, typeInLexicalEditor } from "../../test/lexical";

function renderEditor(images: Array<{ path: string; name: string }> = [], onImagesRemoved?: (paths: string[]) => void) {
	const ref = createRef<ComposerEditorHandle>();
	const view = render(
		<TooltipProvider>
			<ComposerEditor
				ref={ref}
				images={images}
				onImagesRemoved={onImagesRemoved}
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

	it("streams partial words in place, styled as pending, and commits the final wording", async () => {
		const { ref, field } = renderEditor();
		await typeInLexicalEditor(field, "Draft");
		act(() => ref.current?.dictate("change for"));
		expect(lexicalEditorText(field)).toBe("Draft change for");
		expect(field.querySelector('[data-dictation-pending="true"]')).not.toBeNull();
		act(() => ref.current?.dictate("change forty"));
		expect(lexicalEditorText(field)).toBe("Draft change forty");
		act(() => ref.current?.dictate("change forty two"));
		act(() => ref.current?.endDictation(true));
		expect(lexicalEditorText(field)).toBe("Draft change forty two");
		expect(field.querySelector('[data-dictation-pending="true"]')).toBeNull();
	});

	it("commits a dictated list as lines and undoes it in one step", async () => {
		const { ref, field } = renderEditor();
		await typeInLexicalEditor(field, "Draft");
		act(() => ref.current?.dictate("todo first fix it"));
		act(() => ref.current?.dictate("Todo:\n\n1. Fix it\n2. Test it"));
		act(() => ref.current?.endDictation(true));
		expect(lexicalEditorText(field)).toBe("Draft Todo:\n\n1. Fix it\n2. Test it");
		expect(field.querySelectorAll("br").length).toBeGreaterThanOrEqual(3);
		act(() => ref.current?.undo());
		expect(lexicalEditorText(field)).toBe("Draft");
	});

	it("keeps a space before an existing word, accented or not", async () => {
		const { ref, field } = renderEditor();
		await typeInLexicalEditor(field, "école");
		await placeLexicalCaret(field, 0);
		act(() => ref.current?.dictate("une"));
		act(() => ref.current?.endDictation(true));
		expect(lexicalEditorText(field)).toBe("une école");
	});

	it("keeps a space after an existing word and none before punctuation", async () => {
		const { ref, field } = renderEditor();
		await typeInLexicalEditor(field, "Hello.");
		await placeLexicalCaret(field, 5);
		act(() => ref.current?.dictate("world"));
		act(() => ref.current?.endDictation(true));
		expect(lexicalEditorText(field)).toBe("Hello world.");
	});

	it("never separates scripts that run words together", async () => {
		const { ref, field } = renderEditor();
		await typeInLexicalEditor(field, "こんにちは");
		await placeLexicalCaret(field, 0);
		act(() => ref.current?.dictate("世界"));
		act(() => ref.current?.endDictation(true));
		expect(lexicalEditorText(field)).toBe("世界こんにちは");
	});

	it("inserts nothing when a draft replacement removed the run", async () => {
		const { ref, field } = renderEditor();
		await typeInLexicalEditor(field, "Draft");
		act(() => ref.current?.dictate("hello"));
		act(() => ref.current?.setText(""));
		act(() => ref.current?.endDictation(true));
		expect(lexicalEditorText(field)).toBe("");
	});

	it("undoes a whole dictated run in one step", async () => {
		const { ref, field } = renderEditor();
		await typeInLexicalEditor(field, "Keep");
		act(() => ref.current?.dictate("one"));
		act(() => ref.current?.dictate("one two"));
		act(() => ref.current?.endDictation(true));
		expect(lexicalEditorText(field)).toBe("Keep one two");
		act(() => ref.current?.undo());
		expect(lexicalEditorText(field)).toBe("Keep");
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

	it("counts a name right after an image the way a restore reads it", () => {
		const path = ".ao/attachments/image-1.png";
		const { ref } = renderEditor([{ path, name: "shot.png" }]);
		act(() => ref.current?.setText(`${path}@Bo ask @Bo`, "end", [{ kind: "bot", id: "web", name: "Bo", at: 1 }]));
		expect(ref.current?.getSnapshot().mentionChips).toEqual([{ kind: "bot", id: "web", name: "Bo", at: 1 }]);
	});
});

describe("image chip removal", () => {
	const path = ".ao/attachments/attachment-0a1b.png";

	function deleteAll(field: HTMLElement) {
		const editor = (field as HTMLElement & { __lexicalEditor?: LexicalEditor }).__lexicalEditor;
		if (!editor) throw new Error("Expected a Lexical editor");
		act(() => {
			editor.update(() => {
				$getRoot().select(0, $getRoot().getChildrenSize());
				const selection = $getSelection();
				if (!$isRangeSelection(selection)) throw new Error("Expected a range selection");
				selection.removeText();
			}, { discrete: true });
		});
	}

	it("reports the image when the user deletes its chip with the text", () => {
		const onImagesRemoved = vi.fn();
		const { ref, field } = renderEditor([{ path, name: "shot.png" }], onImagesRemoved);
		act(() => ref.current?.setText(`see ${path} here`));
		expect(field.querySelector('[data-composer-token="image"]')).not.toBeNull();
		deleteAll(field);
		expect(lexicalEditorText(field)).toBe("");
		expect(onImagesRemoved).toHaveBeenCalledExactlyOnceWith([path]);
	});

	it("holds a chip that dictation replaced until the transcript is kept", () => {
		for (const keep of [false, true]) {
			const onImagesRemoved = vi.fn();
			const { ref, field, view } = renderEditor([{ path, name: "shot.png" }], onImagesRemoved);
			act(() => ref.current?.setText(`see ${path} here`));
			const editor = (field as HTMLElement & { __lexicalEditor?: LexicalEditor }).__lexicalEditor;
			act(() => {
				editor?.update(() => {
					const paragraph = $getRoot().getFirstChild();
					if (!$isElementNode(paragraph)) throw new Error("Expected a paragraph");
					paragraph.select(0, paragraph.getChildrenSize());
				}, { discrete: true });
			});
			act(() => ref.current?.dictate("spoken"));
			expect(onImagesRemoved).not.toHaveBeenCalled();
			act(() => ref.current?.endDictation(keep));
			if (keep) expect(onImagesRemoved).toHaveBeenCalledExactlyOnceWith([path]);
			else {
				expect(onImagesRemoved).not.toHaveBeenCalled();
				expect(field.querySelector('[data-composer-token="image"]')).not.toBeNull();
			}
			view.unmount();
		}
	});

	it("leaves the attachment alone when the composer itself replaces, clears or prunes the text", () => {
		const onImagesRemoved = vi.fn();
		const { ref } = renderEditor([{ path, name: "shot.png" }], onImagesRemoved);
		act(() => ref.current?.setText(`see ${path} here`));
		act(() => ref.current?.setText("another draft"));
		act(() => ref.current?.setText(`see ${path} here`));
		act(() => ref.current?.clear());
		act(() => ref.current?.setText(`see ${path} here`));
		act(() => ref.current?.removeImage(path));
		act(() => ref.current?.setText(`see ${path} here`));
		act(() => ref.current?.pruneImages([]));
		expect(onImagesRemoved).not.toHaveBeenCalled();
	});
});
