import { createRef } from "react";
import { act, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { TooltipProvider } from "../ui/tooltip";
import { ComposerEditor, type ComposerEditorHandle } from "./ComposerEditor";
import { lexicalEditorText, placeLexicalCaret, placeLexicalCaretAtEnd, typeInLexicalEditor } from "../../test/lexical";

function renderEditor() {
	const ref = createRef<ComposerEditorHandle>();
	render(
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
	return { ref, field: screen.getByLabelText("Message") as HTMLElement };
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
});
