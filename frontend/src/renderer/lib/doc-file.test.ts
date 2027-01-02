import type { Node } from "prosemirror-model";
import { history, undo } from "prosemirror-history";
import { EditorState, type Plugin, type Transaction } from "prosemirror-state";
import type { EditorView } from "prosemirror-view";
import { describe, expect, it } from "vitest";
import { insertImage, placeOfPart, writePart } from "./doc-commands";
import { childrenOf, placeOf, readDoc, type DocFile } from "./doc-file";
import { mergeDoc } from "./doc-merge";
import { docSchema } from "./doc-schema";
import { addressLinks, enterTyped, markdownTyping } from "./doc-typing";
import { writeDoc, writeWhatFits } from "./doc-write";

const page = `---
title: Plan
---

# Plan &mdash; draft

We run __two__ stores today, one for
jobs\\_old and one for *sessions*. See [the notes][notes].

*   One
*   Two
    1. Inner & more
    2. Last

- [ ] Copy the table
- [x] Pick a host

| Store | Cost |
|:------|-----:|
| Redis | $140 |
| Disk  |      |

\`\`\`mermaid
graph TD; A-->B
\`\`\`

\`\`\`ts
const a = 1;
const b = 2;
\`\`\`

<details>raw</details>

> Quoted  text
> goes on[^1]

[notes]: https://example.com/a_b "Notes"

[^1]: A footnote.

End
`;

const open = (source: string) => {
	const file = readDoc(source)!;
	return { file, state: EditorState.create({ doc: docSchema.nodes.doc!.create(null, file.nodes), plugins: [history()] }) };
};

function replaceText(tr: Transaction, before: string, after: string): Transaction {
	let at = -1;
	tr.doc.descendants((node, pos) => {
		const index = node.isText ? node.text!.indexOf(before) : -1;
		if (at < 0 && index >= 0) at = pos + index;
	});
	return after ? tr.insertText(after, at, at + before.length) : tr.delete(at, at + before.length);
}

const known = (file: DocFile) => new Map(file.nodes.map((node, i) => [file.keys[i]!, file.source.slice(placeOf(node)!.start, placeOf(node)!.end)]));
const write = (file: DocFile, doc: Node, origin = file) => writeDoc(file, childrenOf(doc), origin, known(origin))?.source;
const edited = (before: string, after: string, source = page) => {
	const { file, state } = open(source);
	return write(file, state.apply(replaceText(state.tr, before, after)).doc);
};

describe("writeDoc", () => {
	it("writes a file nobody changed back to the character, with either line end", () => {
		for (const source of [page, page.replaceAll("\n", "\r\n")]) {
			const { file, state } = open(source);
			expect(file.nodes.map((node) => node.type.name)).toEqual(["heading", "paragraph", "bullet_list", "bullet_list", "table", "kept", "code_block", "kept", "blockquote", "paragraph"]);
			expect(write(file, state.doc)).toBe(source);
		}
	});

	it("changes only the words that changed", () => {
		expect(edited("draft", "final")).toBe(page.replace("draft", "final"));
		expect(edited("stores today", "shops now")).toBe(page.replace("stores today", "shops now"));
		expect(edited("two", "three")).toBe(page.replace("two", "three"));
		expect(edited("Inner", "Deep")).toBe(page.replace("Inner", "Deep"));
		expect(edited("goes", "went")).toBe(page.replace("goes", "went"));
		expect(edited("const b = 2;", "const c = 3;")).toBe(page.replace("const b = 2;", "const c = 3;"));
		expect(edited("Redis", "Key")).toBe(page.replace("| Redis |", "| Key   |"));
		expect(edited("End", "The end", page.replaceAll("\n", "\r\n"))).toBe(page.replace("End\n", "The end\n").replaceAll("\n", "\r\n"));
	});

	it("keeps the rest of a line as written when it is split or partly bold", () => {
		const { file, state } = open(page);
		let at = -1;
		state.doc.descendants((node, pos) => { if (at < 0 && node.isText && node.text!.includes("today")) at = pos + node.text!.indexOf("one for"); });
		expect(write(file, state.apply(state.tr.split(at)).doc)).toBe(page.replace("today, one for\n", "today,\n\none for\n"));
		const bold = state.apply(state.tr.addMark(at, at + 3, docSchema.marks.strong!.create()));
		const next = readDoc(write(file, bold.doc)!)!;
		const now = bold.apply(replaceText(bold.tr, "See", "Read"));
		expect(writeDoc(next, childrenOf(now.doc), file, known(file))!.source).toBe(page.replace("one for\n", "**one** for\n").replace("See", "Read"));
	});

	it("takes typed Markdown signs as they are", () => {
		for (const typed of ["1. not a list", "# not a heading", "a *b* <c> [d](e)", "&amp; `x`", "$5 and $6", "---"]) {
			const source = edited("End", typed)!;
			expect(readDoc(source)!.nodes.at(-1)!.textContent).toBe(typed);
			expect(source.startsWith(page.slice(0, page.indexOf("End")))).toBe(true);
		}
		expect(edited("End", "snake_case * 2")).toBe(page.replace("End", "snake_case * 2"));
		expect(edited("e n", "e n]")).toBe(page.replace("the notes", "the n\\]otes"));
	});

	it("writes bold, italic and struck words that touch a letter outside in a way that is read back", () => {
		const { code, em, strike, strong } = docSchema.marks;
		const marked = (source: string, text: string, ...types: (typeof code)[]) => {
			const { file, state } = open(`${source}\n`);
			let { tr } = state;
			const at = state.doc.textContent.indexOf(text) + 1;
			for (const type of types) tr = tr.addMark(at, at + text.length, type!.create());
			const saved = writeDoc(file, childrenOf(tr.doc), file, known(file));
			expect(readDoc(saved!.source)!.nodes[0]!.textContent).toBe(state.doc.textContent);
			expect(writeDoc(saved!, childrenOf(state.doc), file, known(file))!.source).toBe(file.source);
			return saved!.source.trimEnd();
		};
		expect(marked("file(s) are", "(s)", strong)).toBe("file(**s**) are");
		expect(marked("注意：文本", "注意：", strong)).toBe("**注意**：文本");
		expect(marked("file(s) are", "(s)", em)).toBe("file(*s*) are");
		expect(marked("file(s) are", "(s)", strike)).toBe("file(~~s~~) are");
		expect(marked("a (b) c", "(b)", strong)).toBe("a **(b)** c");
		expect(marked("runs `one two` now", "two", strong)).toBe("runs `one `**`two`** now");
		expect(marked("runs xcodey now", "code", strong, code)).toMatch(/&#\d+;/);
	});

	it("saves the rest when a block cannot be written", () => {
		const { file, state } = open(page);
		const typed = state.apply(replaceText(replaceText(state.tr, "draft", "final"), "End", "The end"));
		const link = docSchema.marks.link!.create({ href: "a\nb" });
		const broken = docSchema.nodes.paragraph!.create(null, docSchema.text("kept words", [link]));
		const written = writeWhatFits(file, [...childrenOf(typed.doc), broken], file, known(file))!;
		expect(written.file.source).toBe(page.replace("draft", "final").replace("End\n", "The end\n\nkept words\n"));
		expect(written.stands.size).toBe(1);
		expect(written.left.size).toBe(0);
	});

	const beside = (...parts: string[]) => {
		const { file } = open("a b\n");
		const line = parts.map((part) => (/^\$.+\$$|^\\\(.+\)$/.test(part) ? docSchema.nodes.kept_inline!.create({ kind: "inlineMath", markdown: part }) : docSchema.text(part)));
		return writeWhatFits(file, [docSchema.nodes.paragraph!.create(null, line)], file, known(file))!;
	};

	it.each(["5", "a", "$", "$5", "\\", "\\$", "*", "`", "[", "&"])("keeps a formula and %j right after it", (sign) => {
		const written = beside("a ", "$x$", `${sign} b`);
		const line = written.file.nodes[0]!;
		expect(line.child(1).attrs.markdown).toBe("$x$");
		expect(line.textContent).toBe(`a ${sign} b`);
		expect(written.stands.size).toBe(0);
	});

	it.each([
		[["a ", "$x$", "$y$", " b"], "a $x$$y$ b\n"],
		[["a ", "$$x$$", "$y$", " b"], "a $$x$$ $y$ b\n"],
		[["a ", "$$x$$", "$$y$$", "5"], "a $$x$$ $$y$$5\n"],
		[["a \\$", "$x$", " b"], "a \\\\$ $x$ b\n"],
		[["a \\", "\\(x\\)", " b"], "a \\ \\(x\\) b\n"],
	])("keeps the formulas in %j, with a space where they would undo each other", (parts, source) => {
		expect(beside(...parts).file.source).toBe(source);
	});

	it("adds and takes out items and blocks with the rest as it was", () => {
		const { file } = open(page);
		const item = (text: string) => docSchema.nodes.list_item!.create(null, docSchema.nodes.paragraph!.create(null, docSchema.text(text)));
		const swap = (index: number, node: Node | null) => writeDoc(file, file.nodes.flatMap((each, i) => (i === index ? node ?? [] : each)), file, known(file))!.source;
		const list = file.nodes[2]!;
		expect(swap(2, list.copy(list.content.addToStart(item("Zero"))))).toBe(page.replace("*   One", "*   Zero\n*   One"));
		const inner = list.child(1).child(1);
		expect(swap(2, list.copy(list.content.replaceChild(1, list.child(1).copy(list.child(1).content.replaceChild(1, inner.copy(inner.content.addToStart(item("First")))))))))
			.toBe(page.replace("    1. Inner & more\n    2. Last", "    1. First\n    2. Inner & more\n    3. Last"));
		expect(swap(9, null)).toBe(page.replace("\n\nEnd", ""));
		expect(swap(8, null)).toContain('[notes]: https://example.com/a_b "Notes"');
	});

	it("keeps blocks on neighbouring lines apart when one goes in, goes out or becomes text", () => {
		const file = readDoc("# Plan\nFirst\n## Next\nSecond\n")!;
		const line = docSchema.node("paragraph", null, docSchema.text("New"));
		const [plan, first, next, second] = file.nodes as [Node, Node, Node, Node];
		const written = (nodes: Node[]) => writeDoc(file, nodes, file, new Map())?.source;
		expect(written([plan, line, first, next, second])).toBe("# Plan\n\nNew\n\nFirst\n## Next\nSecond\n");
		expect(written([plan, first, second])).toBe("# Plan\nFirst\n\nSecond\n");
		expect(written([plan, first, docSchema.node("paragraph", null, next.content), second])).toBe("# Plan\nFirst\n\nNext\n\nSecond\n");
	});

	it("writes a callout's kind and words, and leaves the others as they are", () => {
		const file = readDoc("> [!note]\n> One\n\n>[!TIP]\n>Two\n")!;
		const [one, two] = file.nodes as [Node, Node];
		expect(writeDoc(file, [one.type.create({ alert: "[!WARNING]" }, one.content), two], file, new Map())?.source).toBe("> [!WARNING]\n> One\n\n>[!TIP]\n>Two\n");
	});

	it("brings the file back to the character when a saved change is undone", () => {
		const { file, state } = open(page);
		const typed = state.apply(replaceText(state.tr, "one for jobs_old", "x"));
		const saved = writeDoc(file, childrenOf(typed.doc), file, known(file))!;
		expect(saved.source).not.toBe(page);
		expect(write(saved, state.doc, file)).toBe(page);
	});
});

describe("the box for a part's source", () => {
	const change = (source: string, which: number, command: (part: Node) => ReturnType<typeof writePart>) => {
		const { file, state } = open(source);
		const parts: Node[] = [];
		state.doc.descendants((node) => { if (node.isAtom && !node.isText) parts.push(node); });
		let after = state;
		command(parts[which]!)(state, (tr) => { after = state.apply(tr); });
		return write(file, after.doc);
	};

	it("changes the copy it was opened on", () => {
		expect(change("One $x$ here\n\nTwo $x$ here\n", 1, (part) => writePart(part, "$y$"))).toBe("One $x$ here\n\nTwo $y$ here\n");
		expect(change("![a](p.png)\n\n![a](p.png)\n", 1, (part) => insertImage({ src: "q.png", alt: "a" }, part))).toBe("![a](p.png)\n\n![a](q.png)\n");
	});

	it("leaves another copy alone when its own is gone", () => {
		const { state } = open("![a](p.png)\n\n![a](p.png)\n");
		const { state: after } = open("![a](p.png)\n\n![a](q.png)\n");
		const part = state.doc.child(1).child(0);
		expect(insertImage({ src: "r.png", alt: "a" }, part)(after)).toBe(false);
		expect(placeOfPart(after.doc, part)).toBe(-1);
	});

	it("finds a block by itself before one that reads the same where it was", () => {
		const { state } = open("a\n\nq\n\nb\n\nq\n\nc\n");
		const moved = state.apply(state.tr.insert(0, docSchema.nodes.paragraph!.create(null, docSchema.text("xxxx"))));
		expect(moved.doc.nodeAt(9)!.eq(state.doc.child(3))).toBe(true);
		expect(placeOfPart(moved.doc, state.doc.child(3), 9)).toBe(15);
	});

	it("keeps the link or bold text a part stands in", () => {
		expect(change("[![CI](badge.svg)](https://ci.example)\n", 0, (part) => insertImage({ src: "badge.svg", alt: "New" }, part))).toBe("[![New](badge.svg)](https://ci.example)\n");
		expect(change("An **area $x$ here** now\n", 0, (part) => writePart(part, "$y$"))).toBe("An **area $y$ here** now\n");
	});
});

describe("mergeDoc", () => {
	const merge = (mine: (tr: Transaction) => Transaction, theirSource: string, source = page) => {
		const { file, state } = open(source);
		const typed = state.apply(mine(state.tr));
		const theirs = readDoc(theirSource)!;
		const merged = mergeDoc(() => typed.tr, file.nodes, theirs.nodes)!;
		const next = typed.apply(merged.tr.setMeta("addToHistory", false));
		return { both: merged.both, next, source: write(theirs, next.doc)!, theirs };
	};

	it("keeps both sides' changes to different blocks and ends of a paragraph", () => {
		const theirs = page.replace("draft", "final").replace("<details>", "New\n\n<details>").replace("We run", "They run");
		const { both, source } = merge((tr) => replaceText(replaceText(tr, "End", "The end"), "sessions", "logins"), theirs);
		expect(source).toBe(theirs.replace("End\n", "The end\n").replace("sessions", "logins"));
		expect(both).toBe(false);
	});

	it("keeps both versions of the same words, the agent's first", () => {
		const { both, next } = merge((tr) => replaceText(tr, "End", "My end"), page.replace("End\n", "Their finish\n"));
		expect(both).toBe(true);
		expect(childrenOf(next.doc).slice(-2).map((node) => node.textContent)).toEqual(["Their finish", "My end"]);
	});

	it("keeps a second paragraph of the agent's that reads as the person's", () => {
		const { next } = merge((tr) => replaceText(tr, "End", "New"), page.replace("End\n", "New\n\nNew\n"));
		expect(childrenOf(next.doc).slice(-2).map((node) => node.textContent)).toEqual(["New", "New"]);
		const pair = merge((tr) => tr.replaceWith(0, tr.doc.content.size, docSchema.nodes.paragraph!.create(null, docSchema.text("New"))), "New\n\nNew\n", "A\n\nB\n");
		expect(childrenOf(pair.next.doc).map((node) => node.textContent)).toEqual(["New", "New"]);
	});

	it("undoes the person's change and not the agent's", () => {
		const { next, theirs } = merge((tr) => replaceText(tr, "End", "My end"), page.replace("draft", "final"));
		let undone = next;
		undo(next, (tr) => { undone = next.apply(tr); });
		expect(write(theirs, undone.doc)).toBe(page.replace("draft", "final"));
	});
});

describe("typed Markdown", () => {
	const handles = (plugin: Plugin, view: unknown, from: number, to: number, key: string, insert: () => Transaction): boolean =>
		Boolean(plugin.props.handleTextInput?.call(plugin, view as EditorView, from, to, key, insert));
	/** What the file has after `keys` are typed into an empty document. */
	const typed = (keys: string): string => {
		const plugins = [markdownTyping(() => true), addressLinks, history()];
		let state = EditorState.create({ doc: docSchema.node("doc", null, [docSchema.node("paragraph")]), plugins });
		const view = { composing: false, isDestroyed: false, get state() { return state; }, dispatch: (tr: Transaction) => { state = state.apply(tr); } };
		for (const key of keys) {
			const { from, to } = state.selection;
			if (key === "\n") enterTyped(state, view.dispatch, view as unknown as EditorView);
			else if (!handles(plugins[0]!, view, from, to, key, () => state.tr.insertText(key, from, to))) view.dispatch(state.tr.insertText(key, from, to));
		}
		const blank = readDoc("")!;
		return writeDoc(blank, childrenOf(state.doc), blank, new Map())!.source.trimEnd();
	};

	it("links an address with signs in it to that address", () => {
		const address = "https://a.example/?filter[name]=*x";
		const state = EditorState.create({ doc: docSchema.nodes.doc!.create(null, readDoc(`See ${address} now\n`)!.nodes), plugins: [addressLinks] });
		const hrefs: string[] = [];
		state.apply(state.tr.insertText("Go ", 1)).doc.descendants((node) => { for (const mark of node.marks) hrefs.push(mark.attrs.href as string); });
		expect(hrefs).toEqual([address]);
	});

	it.each([
		["## Title", "## Title"],
		["1) one", "1) one"],
		["[x] done", "- [x] done"],
		["```js\na **b**", "```js\na **b**\n```"],
		["a ***both*** b", "a ***both*** b"],
		["a **bo *it* ld** b", "a **bo *it* ld** b"],
		["a `**x**` b", "a `**x**` b"],
		["see [text](https://a.example/x_(y) \"T\") now", "see [text](<https://a.example/x_(y)> \"T\") now"],
		["see https://a.example/x_y_z ok", "see https://a.example/x_y_z ok"],
		["2*3*4 and my_var_name", "2\\*3\\*4 and my_var_name"],
		["costs $5 and $6", "costs $5 and $6"],
		["costs $5/$n", "costs \\$5/\\$n"],
		["the $x$5 case", "the $x$&#53; case"],
		["\\*not\\* it", "\\*not* it"],
	])("reads %j as the file's parser does", (keys, markdown) => {
		expect(typed(keys)).toBe(markdown);
	});
});
