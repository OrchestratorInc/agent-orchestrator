import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MARKER = "// ao-patch:13849-v2";
const PREV_MARKER = "// ao-patch:13849";
const here = path.dirname(fileURLToPath(import.meta.url));
const targetPath = path.resolve(here, "../node_modules/@pierre/diffs/dist/editor/editor.js");
const viteCacheDir = path.resolve(here, "../node_modules/.vite");

const replacements = [
	[
		"\t#shouldIgnoreSelectionChange = false;\n\t#suppressNativeSelectionSync = false;",
		`\t#shouldIgnoreSelectionChange = false;\n\t#suppressNativeSelectionSync = false;\n\t#pendingFocusCaret; ${MARKER}\n\t#reconcilePrimaryClick = false;`,
	],
	[
		`\t\tconst finishMouseSelection = (event) => {\n\t\t\tif (event.pointerType !== "mouse") return;\n\t\t\tconst refocusEditor = this.#isGutterMouseDown;\n\t\t\tthis.#resetSelectionGesture();\n\t\t\tif (refocusEditor) this.#focus();\n\t\t\tif (this.#options.enabledSelectionAction === true && this.#selections !== void 0 && this.#selections.length > 0 && !isCollapsedSelection(this.#selections.at(-1))) this.#updateSelections(this.#selections);\n\t\t};`,
		`\t\tconst finishMouseSelection = (event) => {\n\t\t\tif (event.pointerType !== "mouse") return;\n\t\t\tconst refocusEditor = this.#isGutterMouseDown;\n\t\t\tconst shouldReconcile = this.#reconcilePrimaryClick && this.#contentHasFocus && !this.#suppressNativeSelectionSync;\n\t\t\tthis.#resetSelectionGesture();\n\t\t\tif (shouldReconcile) {\n\t\t\t\tconst selection = this.#readNativeSelection();\n\t\t\t\tif (selection !== void 0 && isCollapsedSelection(selection)) {\n\t\t\t\t\tconst primary = this.#selections?.at(-1);\n\t\t\t\t\tif (primary !== void 0 && !isCollapsedSelection(primary)) this.#updateSelections([selection]);\n\t\t\t\t}\n\t\t\t}\n\t\t\tif (refocusEditor) this.#focus();\n\t\t\tif (this.#options.enabledSelectionAction === true && this.#selections !== void 0 && this.#selections.length > 0 && !isCollapsedSelection(this.#selections.at(-1))) this.#updateSelections(this.#selections);\n\t\t};`,
	],
	[
		`\t\t\taddEventListener(document, "selectionchange", () => {\n\t\t\t\tconst shadowRoot = this.#fileContainer?.shadowRoot;\n\t\t\t\tif (this.#shouldIgnoreSelectionChange || this.#suppressNativeSelectionSync || shadowRoot == null || !this.#contentHasFocus) return;\n\t\t\t\tif (this.#selections !== void 0 && this.#selections.length > 1 && !this.#isContentMouseDown) return;\n\t\t\t\tconst selectionRaw = document.getSelection();\n\t\t\t\tif (selectionRaw == null) return;\n\t\t\t\tlet composedRange;\n\t\t\t\tif (typeof selectionRaw.getComposedRanges === "function") composedRange = selectionRaw.getComposedRanges({ shadowRoots: [shadowRoot] })?.[0];\n\t\t\t\telse composedRange = getShadowRootRange(shadowRoot);\n\t\t\t\tif (composedRange === void 0 || !this.#rangeBelongsToEditor(composedRange)) return;\n\t\t\t\tconst selection = convertSelection(composedRange, 0);\n\t\t\t\tif (selection === void 0) return;`,
		`\t\t\taddEventListener(document, "selectionchange", () => {\n\t\t\t\tconst shadowRoot = this.#fileContainer?.shadowRoot;\n\t\t\t\tif (this.#shouldIgnoreSelectionChange || this.#suppressNativeSelectionSync || shadowRoot == null || !this.#contentHasFocus) return;\n\t\t\t\tif (this.#selections !== void 0 && this.#selections.length > 1 && !this.#isContentMouseDown) return;\n\t\t\t\tconst selection = this.#readNativeSelection();\n\t\t\t\tif (selection === void 0) return;\n\t\t\t\tconst pendingCaret = this.#pendingFocusCaret;\n\t\t\t\tif (pendingCaret !== void 0) {\n\t\t\t\t\tthis.#pendingFocusCaret = void 0;\n\t\t\t\t\tconst primary = this.#selections?.at(-1);\n\t\t\t\t\tif (!this.#isContentMouseDown && isCollapsedSelection(selection) && comparePosition(selection.start, pendingCaret) === 0 && primary !== void 0 && !isCollapsedSelection(primary)) return;\n\t\t\t\t}`,
	],
	[
		`\t#resetSelectionGesture() {\n\t\tthis.#selectEventDisposes?.forEach((dispose) => dispose());\n\t\tthis.#selectEventDisposes = void 0;\n\t\tthis.#shouldIgnoreSelectionChange = false;\n\t\tthis.#isGutterMouseDown = false;\n\t\tthis.#isContentMouseDown = false;\n\t\tthis.#altColumnDrag = void 0;\n\t\tthis.#shiftKeyPressed = false;\n\t\tthis.#selectionStart = void 0;\n\t\tthis.#reservedSelections = void 0;\n\t}`,
		`\t#readNativeSelection() {\n\t\tconst shadowRoot = this.#fileContainer?.shadowRoot;\n\t\tif (shadowRoot == null) return;\n\t\tconst selectionRaw = document.getSelection();\n\t\tif (selectionRaw == null) return;\n\t\tlet composedRange;\n\t\tif (typeof selectionRaw.getComposedRanges === "function") composedRange = selectionRaw.getComposedRanges({ shadowRoots: [shadowRoot] })?.[0];\n\t\telse composedRange = getShadowRootRange(shadowRoot);\n\t\tif (composedRange === void 0 || !this.#rangeBelongsToEditor(composedRange)) return;\n\t\treturn convertSelection(composedRange, 0);\n\t}\n\t#resetSelectionGesture() {\n\t\tthis.#selectEventDisposes?.forEach((dispose) => dispose());\n\t\tthis.#selectEventDisposes = void 0;\n\t\tthis.#shouldIgnoreSelectionChange = false;\n\t\tthis.#isGutterMouseDown = false;\n\t\tthis.#isContentMouseDown = false;\n\t\tthis.#reconcilePrimaryClick = false;\n\t\tthis.#altColumnDrag = void 0;\n\t\tthis.#shiftKeyPressed = false;\n\t\tthis.#selectionStart = void 0;\n\t\tthis.#reservedSelections = void 0;\n\t}`,
	],
	[
		`\t\t\taddEventListener(contentEl, "blur", () => {\n\t\t\t\tif (this.#replacementFocusRequest?.target === contentEl) {\n\t\t\t\t\tthis.#replacementFocusRequest = void 0;\n\t\t\t\t\tthis.#shouldIgnoreSelectionChange = false;\n\t\t\t\t}\n\t\t\t\tthis.#contentHasFocus = false;\n\t\t\t\tonBlur?.();\n\t\t\t}, { passive: true }),`,
		`\t\t\taddEventListener(contentEl, "blur", () => {\n\t\t\t\tif (this.#replacementFocusRequest?.target === contentEl) {\n\t\t\t\t\tthis.#replacementFocusRequest = void 0;\n\t\t\t\t\tthis.#shouldIgnoreSelectionChange = false;\n\t\t\t\t}\n\t\t\t\tthis.#pendingFocusCaret = void 0;\n\t\t\t\tthis.#contentHasFocus = false;\n\t\t\t\tonBlur?.();\n\t\t\t}, { passive: true }),`,
	],
	[
		`\t\t\t\tthis.#isContentMouseDown = true;\n\t\t\t\tconst isAltColumnDrag = e.button === 0 && e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey;`,
		`\t\t\t\tthis.#isContentMouseDown = true;\n\t\t\t\tthis.#pendingFocusCaret = void 0;\n\t\t\t\tthis.#reconcilePrimaryClick = e.button === 0 && !e.shiftKey && !e.altKey && !e.ctrlKey && !isPrimaryModifier(e);\n\t\t\t\tconst isAltColumnDrag = e.button === 0 && e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey;`,
	],
	[
		`\t#focus(position, preventScroll = true, shouldFocus) {\n\t\tthis.#contentHasFocus = true;\n\t\tif (position !== void 0) {\n\t\t\tthis.#shouldIgnoreSelectionChange = true;`,
		`\t#focus(position, preventScroll = true, shouldFocus) {\n\t\tthis.#contentHasFocus = true;\n\t\tif (position !== void 0) {\n\t\t\tthis.#pendingFocusCaret = { line: position.line, character: position.character };\n\t\t\tthis.#shouldIgnoreSelectionChange = true;`,
	],
];

if (!fs.existsSync(targetPath)) {
	console.error(`patch-pierre-diffs: missing ${targetPath}`);
	process.exit(1);
}

let source = fs.readFileSync(targetPath, "utf8");
if (source.includes(MARKER)) {
	process.exit(0);
}
if (source.includes(PREV_MARKER)) {
	const oldPredicate = "this.#reconcilePrimaryClick = e.button === 0 && !e.shiftKey && !e.altKey && !isPrimaryModifier(e);";
	const newPredicate = "this.#reconcilePrimaryClick = e.button === 0 && !e.shiftKey && !e.altKey && !e.ctrlKey && !isPrimaryModifier(e);";
	if (!source.includes(oldPredicate)) {
		console.error(`patch-pierre-diffs: could not upgrade previous patch in ${targetPath}`);
		process.exit(1);
	}
	source = source.replace(oldPredicate, newPredicate).replace(PREV_MARKER, MARKER);
	fs.rmSync(viteCacheDir, { recursive: true, force: true });
	fs.writeFileSync(targetPath, source);
	process.exit(0);
}

for (const [index, [search, replace]] of replacements.entries()) {
	if (!source.includes(search)) {
		console.error(`patch-pierre-diffs: hunk ${index + 1} did not match in @pierre/diffs/dist/editor/editor.js`);
		process.exit(1);
	}
	source = source.replace(search, replace);
}

fs.rmSync(viteCacheDir, { recursive: true, force: true });
fs.writeFileSync(targetPath, source);
