import type { Node } from "prosemirror-model";
import { history, undo } from "prosemirror-history";
import { EditorState, type Transaction } from "prosemirror-state";
import { describe, expect, it } from "vitest";
import { readDoc, writeDoc } from "./doc-file";
import { mergeDoc } from "./doc-merge";
import { docSchema } from "./doc-schema";

const page = `<!doctype html>
<html><head><title>a > b</title><style>p > b { color: red }</style></head>
<body class="x">
  <!-- Plan -->
  <H1 Class='big'>Plan &mdash; draft</H1>
  <p>We run
     two <b>stores</b> today.</p>

  <ul>
    <li   class='a'>One</li>
    <li>Two
      <ul><li>Inner &amp; more</li></ul>
    </li>
  </ul>
  <svg viewBox="0 0 9 9"><path d="M0 0"/></svg>
  <table><thead><tr><th>Store</th><th>Cost</th></tr></thead><tbody><tr><td>Redis</td><td data-n=1>$140</td></tr></tbody></table>
  <script>track("<p>Hi</p>");</script>
  <p>End</p>
</body></html>
`;

const open = (source: string) => {
	const file = readDoc(source)!;
	return { file, state: EditorState.create({ doc: docSchema.nodes.doc!.create(null, file.nodes), plugins: [history()] }) };
};

const blocks = (doc: Node) => Array.from({ length: doc.childCount }, (_, i) => doc.child(i));

function replaceText(tr: Transaction, before: string, after: string): Transaction {
	let at = -1;
	tr.doc.descendants((node, pos) => {
		const index = node.isText ? node.text!.indexOf(before) : -1;
		if (at < 0 && index >= 0) at = pos + index;
	});
	return after ? tr.insertText(after, at, at + before.length) : tr.delete(at, at + before.length);
}

const write = (file: NonNullable<ReturnType<typeof readDoc>>, state: EditorState) => writeDoc(file, blocks(state.doc))?.source;

describe("writeDoc", () => {
	it("writes a document nobody changed back to the character", () => {
		const { file, state } = open(page);
		expect(file.nodes.map((node) => node.type.name)).toEqual(["heading", "paragraph", "bullet_list", "kept", "table", "paragraph"]);
		expect(write(file, state)).toBe(page);
	});

	it("rewrites only the block, item or cell that changed", () => {
		const { file, state } = open(page);
		expect(write(file, state.apply(replaceText(state.tr, "End", "The end")))).toBe(page.replace("<p>End</p>", "<p>The end</p>"));
		const item = write(file, state.apply(replaceText(state.tr, "Inner", "Deep")))!;
		expect(item).toContain("<li   class='a'>One</li>");
		expect(item).toContain("Deep &amp; more");
		expect(item.slice(item.indexOf("  <svg"))).toBe(page.slice(page.indexOf("  <svg")));
		const cell = write(file, state.apply(replaceText(state.tr, "$140", "$90")))!;
		expect(cell).toContain("<thead>");
		expect(cell).toContain("<td>Redis</td>");
		expect(cell).toContain('<td data-n="1">$90</td>');
	});

	it("keeps comments and scripts beside a block that is deleted", () => {
		const { file, state } = open(page);
		const written = writeDoc(file, [...blocks(state.doc).slice(1, -1)])!.source;
		expect(written).toContain("<!-- Plan -->");
		expect(written).toContain('<script>track("<p>Hi</p>");</script>');
		expect(written).not.toContain("<p>End</p>");
	});

	it("escapes what is typed", () => {
		const { file, state } = open(page);
		expect(write(file, state.apply(replaceText(state.tr, "End", "<b> & \"x\"")))).toContain('<p>&lt;b&gt; &amp; "x"</p>');
	});

	it("takes no file whose blocks the browser places elsewhere", () => {
		expect(readDoc("<body><p>One<div>Two</div></p></body>")).toBeNull();
		expect(readDoc("<body>Loose<p>One</p></body>")).toBeNull();
	});
});

describe("mergeDoc", () => {
	const merge = (mine: (tr: Transaction) => Transaction, theirSource: string) => {
		const { file, state } = open(page);
		const typed = state.apply(mine(state.tr));
		const theirs = readDoc(theirSource)!;
		const merged = mergeDoc(() => typed.tr, file.nodes, theirs.nodes)!;
		const next = typed.apply(merged.tr.setMeta("addToHistory", false));
		return { both: merged.both, next, source: write(theirs, next)!, theirs };
	};

	it("keeps both sides' changes to different blocks, items and ends of a paragraph", () => {
		const other = merge((tr) => replaceText(tr, "End", "The end"), page.replace("draft", "final").replace("<svg", "<p>New</p>\n  <svg"));
		expect(other.source).toBe(page.replace("draft", "final").replace("<svg", "<p>New</p>\n  <svg").replace("<p>End</p>", "<p>The end</p>"));
		expect(other.both).toBe(false);
		const list = merge((tr) => replaceText(tr, "One", "First"), page.replace("Inner", "Deep"));
		expect(list.source).toContain("First</li>");
		expect(list.source).toContain("Deep &amp; more");
		const words = merge((tr) => replaceText(tr, "today", "now"), page.replace("We run", "They run"));
		expect(words.next.doc.child(1).textContent).toBe("They run two stores now.");
		expect(words.both).toBe(false);
	});

	it("keeps both versions of the same words, the agent's first", () => {
		const { both, next } = merge((tr) => replaceText(tr, "End", "My end"), page.replace("<p>End</p>", "<p>Their finish</p>"));
		expect(both).toBe(true);
		expect(blocks(next.doc).slice(-2).map((node) => node.textContent)).toEqual(["Their finish", "My end"]);
	});

	it("undoes the person's change and not the agent's", () => {
		const { next, theirs } = merge((tr) => replaceText(tr, "End", "My end"), page.replace("draft", "final"));
		let undone = next;
		undo(next, (tr) => { undone = next.apply(tr); });
		expect(write(theirs, undone)).toBe(page.replace("draft", "final"));
	});
});
