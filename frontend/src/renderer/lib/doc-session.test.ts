import { EditorState } from "prosemirror-state";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ArtifactPageChange } from "../hooks/useArtifactPageEdits";
import { readDoc } from "./doc-file";
import { docSchema } from "./doc-schema";
import { docEngine, docOf, isUnsaved, openDocSession } from "./doc-session";

/** A file whose saves end when the test says so. */
function openFile(source: string) {
	const file = { source };
	const asked: ArtifactPageChange[] = [];
	const onAtRisk = vi.fn();
	const onLost = vi.fn();
	const onTrouble = vi.fn();
	const engine = docEngine({ change: (change) => asked.push(change), onAtRisk, onBothKept: vi.fn(), onLost, onState: vi.fn(), onTaken: vi.fn(), onTrouble, onUnsaved: vi.fn() });
	const base = readDoc(source)!;
	const view = { composing: false, state: EditorState.create({ doc: docOf(base) }), updateState: (state: EditorState) => { view.state = state; } };
	const session = openDocSession(base, view.state, view);
	const type = (text: string) => engine.dispatch(session, session.state.tr.insertText(text, session.state.doc.content.size - 1));
	const finish = (fails = false) => {
		const change = asked.shift()!;
		const next = change.apply(file.source);
		if (fails) return change.onFailed!();
		if (next === null) return change.onRefused();
		file.source = next;
		change.onSaved!();
	};
	return { asked, engine, file, finish, onAtRisk, onLost, onTrouble, session, type };
}

describe("docEngine", () => {
	beforeEach(() => { vi.useFakeTimers(); });
	afterEach(() => { vi.useRealTimers(); });

	it("tries a failed save again without another edit", () => {
		const { asked, file, finish, session, type } = openFile("One\n");
		type(" two");
		vi.advanceTimersByTime(800);
		finish(true);
		expect(asked).toHaveLength(0);
		vi.advanceTimersByTime(1000);
		finish();
		expect(file.source).toBe("One two\n");
		expect(isUnsaved(session)).toBe(false);
	});

	it("saves what was typed during a save when the document closes, also after that save fails", () => {
		for (const fails of [false, true]) {
			const { asked, engine, file, finish, onAtRisk, onLost, session, type } = openFile("One\n");
			type(" two");
			vi.advanceTimersByTime(800);
			const [change] = asked;
			const saving = change!.apply(file.source)!;
			type(" three");
			engine.close(session);
			asked.shift();
			if (fails) change!.onFailed!();
			else {
				file.source = saving;
				change!.onSaved!();
			}
			expect(onAtRisk).toHaveBeenCalledOnce();
			vi.advanceTimersByTime(1000);
			finish();
			expect(file.source).toBe("One two three\n");
			expect(onLost).not.toHaveBeenCalled();
		}
	});

	it("hands over the text and pictures of a closed document that cannot be saved", () => {
		const { asked, engine, finish, onLost, session, type } = openFile("One\n");
		type(" two");
		engine.dispatch(session, session.state.tr.insert(session.state.doc.content.size, docOf(readDoc("![a](b.png)\n")!).content));
		engine.close(session);
		while (asked.length) {
			finish(true);
			vi.advanceTimersByTime(30_000);
		}
		expect(onLost).toHaveBeenCalledExactlyOnceWith("One two\n\n![a](b.png)");
	});

	it("keeps the window asking while a closed document tries a failed save again", () => {
		const { engine, finish, onAtRisk, session, type } = openFile("One\n");
		type(" two");
		engine.close(session);
		finish(true);
		expect(onAtRisk).toHaveBeenCalledOnce();
	});

	it("keeps only what was typed when someone else empties the file", () => {
		const { engine, file, finish, session, type } = openFile("One\n\nTwo\n");
		type("!");
		file.source = "";
		expect(engine.takeIn(session, "")).toBe(true);
		vi.advanceTimersByTime(5000);
		finish();
		expect(file.source.trim()).toBe("Two!");
	});

	it("keeps the window asking for text whose save was refused", () => {
		const source = `\`\`\`\n${"x".repeat(256 * 1024 - 20)}\n\`\`\`\n\nOne\n`;
		const { asked, file, finish, onAtRisk, type } = openFile(source);
		type(" and some more words");
		vi.advanceTimersByTime(800);
		expect(onAtRisk).not.toHaveBeenCalled();
		finish();
		expect(file.source).toBe(source);
		expect(asked).toHaveLength(0);
		expect(onAtRisk).toHaveBeenCalledOnce();
	});

	it("saves later words around a block that cannot be written, and does not ask again without an edit", () => {
		const { asked, engine, file, finish, onTrouble, session, type } = openFile("One\n\nEnd\n");
		const link = docSchema.marks.link!.create({ href: "a\nb" });
		engine.dispatch(session, session.state.tr.addMark(1, 4, link));
		type(" now");
		vi.advanceTimersByTime(800);
		finish();
		expect(file.source).toBe("One\n\nEnd now\n");
		expect(onTrouble).toHaveBeenCalledExactlyOnceWith("formatting");
		vi.advanceTimersByTime(60_000);
		expect(asked).toHaveLength(0);
		type(" then");
		vi.advanceTimersByTime(800);
		finish();
		expect(file.source).toBe("One\n\nEnd now then\n");
		expect(onTrouble).toHaveBeenCalledTimes(1);
	});
});
