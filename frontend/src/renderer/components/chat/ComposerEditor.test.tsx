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
});
