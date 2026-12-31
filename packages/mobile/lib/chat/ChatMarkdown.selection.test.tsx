import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { describe, expect, it, vi } from "vitest";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, IS_REACT_NATIVE_TEST_ENVIRONMENT: true });

const { platform, theme } = vi.hoisted(() => ({
	platform: { OS: "ios" },
	theme: { accent: "#f4f5f7", accentBorder: "rgba(244,245,247,0.28)", accentTint: "rgba(244,245,247,0.14)", highlight: "#79b0dc", selection: "rgba(121,176,220,0.28)" },
}));

vi.mock("react-native", () => ({
	NativeModules: {},
	findNodeHandle: (view: unknown) => view,
	Image: "Image",
	Platform: platform,
	Pressable: "Pressable",
	ScrollView: "ScrollView",
	StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
	Text: "Text",
	View: "View",
}));
vi.mock("@bsky.app/react-native-uitextview", () => ({ UITextView: "UITextView" }));
vi.mock("expo-clipboard", () => ({ setStringAsync: vi.fn() }));
vi.mock("../haptics", () => ({ haptics: { tap: vi.fn(), select: vi.fn(), success: vi.fn() } }));
vi.mock("../openGitHub", () => ({ openGitHub: vi.fn() }));
vi.mock("../ThemeProvider", () => ({
	useTheme: () => theme,
	useThemedStyles: (factory: (theme: Record<string, string>) => unknown) => factory(theme),
}));

import { ThumbnailImages, ChatLinkProvider, ChatMarkdown, SelectableResponseText } from "./ChatMarkdown";
import { FilesNavigationContext } from "../files/navigation";
import { parseBlocks } from "./markdownBlocks";
import * as androidSelection from "./useAndroidResponseSelection";

function textOf(node: { children: Array<string | { children: unknown[] }> }): string {
	return node.children.map((child) => typeof child === "string" ? child : textOf(child as typeof node)).join("");
}

it("keeps Add to chat disabled when the surface has no registered composer", () => {
	const hook = vi.spyOn(androidSelection, "useAndroidResponseSelection").mockReturnValue(vi.fn());
	let renderer!: ReactTestRenderer;
	try {
		act(() => { renderer = create(<ChatMarkdown continuousSelection selectionSource={{ conversationId: "conversation", messageId: "response", revision: 1 }} text="Response" />); });
		expect(hook).toHaveBeenCalledWith(null);
		expect(renderer.root.find((node) => node.props.selectable === true).props.addToChatEnabled).toBe(false);
	} finally {
		act(() => renderer.unmount());
		hook.mockRestore();
	}
});

it.each(["ios", "android"])("selects a heading and adjacent paragraphs as one range on %s", (os) => {
	platform.OS = os;
	let renderer!: ReactTestRenderer;
	try {
		act(() => { renderer = create(<ChatMarkdown text={"# Getting this to production\n\nFirst paragraph.\n\nSecond paragraph."} />); });
		const selectable = renderer.root.findAll((node) => node.props.selectable === true);
		expect(selectable).toHaveLength(1);
		expect(selectable[0].props.uiTextView).toBe(true);
		expect(textOf(selectable[0])).toBe("Getting this to production\n\nFirst paragraph.\n\nSecond paragraph.");
		act(() => renderer.unmount());
	} finally {
		platform.OS = "ios";
	}
});

it.each(["ios", "android"])("offers one continuous selection across all response text on %s", (os) => {
	platform.OS = os;
	let renderer!: ReactTestRenderer;
	try {
		const blocks = parseBlocks([
			"# Title", "", "Body [link](https://example.com).", "", "- List item", "", "> Quoted text", "",
			"```text", "Code text", "```", "",
			"![Caption](https://example.com/image.png)",
		].join("\n"));
		act(() => { renderer = create(<SelectableResponseText blocks={blocks.filter((block) => block.kind !== "table")} />); });
		const selectable = renderer.root.findAll((node) => node.props.selectable === true);
		expect(selectable).toHaveLength(1);
		expect(selectable[0].props.uiTextView).toBe(true);
		const selectedText = textOf(selectable[0]);
		for (const part of ["Title", "Body link.", "List item", "Quoted text", "Code text", "Caption"]) expect(selectedText).toContain(part);
		expect(renderer.root.findAll((node) => node.props.accessibilityRole === "link")).toHaveLength(1);
		act(() => renderer.unmount());
	} finally {
		platform.OS = "ios";
	}
});

it.each(["ios", "android"])("renders the agent reply's prose as one in-place selection, with code in its own card, on %s", (os) => {
	platform.OS = os;
	const onAddToChat = vi.fn();
	let renderer!: ReactTestRenderer;
	try {
		act(() => { renderer = create(<ChatLinkProvider onLinkOpen={vi.fn()} onAddToChat={onAddToChat}><ChatMarkdown continuousSelection selectionSource={{ conversationId: "c", messageId: "m", revision: 1 }} text={[
			"# Release steps", "", "Build the app.", "", "- Check iOS", "- Check Android", "",
			"```sh", "npm test", "```",
		].join("\n")} /></ChatLinkProvider>); });
		const selectable = renderer.root.findAll((node) => node.props.selectable === true && node.props.uiTextView === true);
		expect(selectable.map(textOf)).toEqual(["Release steps\n\nBuild the app.\n\n• Check iOS\n• Check Android", "npm test"]);
		// The fence is a card with the desktop's controls, not monospace prose.
		expect(renderer.root.findAll((node) => node.props.accessibilityLabel === "Copy code")).toHaveLength(1);
		// Its text can still be quoted into the chat, with the message as its source.
		const code = selectable[1];
		expect(code.props.addToChatEnabled).toBe(true);
		act(() => code.props.onAddToChat({ nativeEvent: { text: "npm test" } }));
		expect(onAddToChat).toHaveBeenCalledWith("npm test", { conversationId: "c", messageId: "m", revision: 1 });
		act(() => renderer.unmount());
	} finally {
		platform.OS = "ios";
	}
});

it("draws a table in an agent reply as a grid between the selectable text around it", () => {
	let renderer!: ReactTestRenderer;
	act(() => { renderer = create(<ChatMarkdown continuousSelection text={[
		"Before the table.", "",
		"Job | Superset | AO",
		"--- | --- | ---",
		"Publish | `pages publish` | **Share links**",
		"Identity | workspace | session",
		"", "After the table.",
	].join("\n")} />); });
	const texts = renderer.root.findAll((node) => node.props.selectable === true).map(textOf);
	expect(texts).toEqual(["Before the table.", "Job", "Superset", "AO", "Publish", "pages publish", "Share links", "Identity", "workspace", "session", "After the table."]);
	expect(texts.join("")).not.toContain("|");
	// Every row gives a column the same width (not flexBasis, which Yoga ignores
	// in a horizontal ScrollView), so the columns line up.
	const rows = renderer.root.findAll((node) => (node.type as string) === "View" && [node.props.style].flat().some((style) => style?.flexDirection === "row"));
	expect(rows).toHaveLength(3);
	const widths = rows.map((row) => row.children.map((cell) => typeof cell === "string" ? 0 : (cell.props.style as Array<{ width?: number } | false>).find((style) => style && style.width !== undefined)));
	expect(widths[0].every((style) => typeof style === "object" && style.width! > 0)).toBe(true);
	expect(widths[1]).toEqual(widths[0]);
	expect(widths[2]).toEqual(widths[0]);
	act(() => renderer.unmount());
});

it("keeps inline links operable in the continuously selectable response", () => {
	const onLinkOpen = vi.fn();
	let renderer!: ReactTestRenderer;
	act(() => { renderer = create(<ChatLinkProvider onLinkOpen={onLinkOpen}><ChatMarkdown continuousSelection text="Read [the docs](https://example.com/docs)" /></ChatLinkProvider>); });
	const link = renderer.root.find((node) => node.props.accessibilityRole === "link");
	act(() => link.props.onPress());
	expect(onLinkOpen).toHaveBeenCalledWith("https://example.com/docs");
	act(() => renderer.unmount());
});

it("lets readers select response prose in every rendered Markdown block", () => {
	let renderer!: ReactTestRenderer;
	act(() => {
		renderer = create(<ChatMarkdown text={[
			"# Heading response",
			"",
			"- List response",
			"",
			"> Quoted response",
			"",
			"| Column response |",
			"| --- |",
			"| Cell response |",
			"",
			"![Image caption](https://example.com/image.png)",
			"",
			"```text",
			"Code response",
			"```",
			"",
			"Paragraph response",
		].join("\n")} />);
	});

	const selectableText = renderer.root.findAll((node) => node.props.selectable === true)
		.map(textOf);
	for (const response of ["Heading response", "List response", "Quoted response", "Column response", "Cell response", "Image caption", "Code response", "Paragraph response"]) {
		expect(selectableText, `${response} should support native text selection`).toContain(response);
	}
	const rangeSelectableText = renderer.root.findAll((node) => node.props.selectable === true && node.props.uiTextView === true)
		.map(textOf);
	for (const response of ["Heading response", "List response", "Quoted response", "Column response", "Cell response", "Image caption", "Code response", "Paragraph response"]) {
		expect(rangeSelectableText, `${response} should support native range selection on iOS`).toContain(response);
	}
	for (const node of renderer.root.findAll((node) => node.props.uiTextView === true)) {
		expect(node.props.selectionColor).toBe(theme.highlight);
	}

	act(() => renderer.unmount());
});

it("uses the spawn prompt's translucent selection gray on Android", () => {
	platform.OS = "android";
	let renderer!: ReactTestRenderer;
	try {
		act(() => { renderer = create(<ChatMarkdown text={"Paragraph response\n\n```text\nCode response\n```"} />); });
		const selectable = renderer.root.findAll((node) => node.props.uiTextView === true);
		expect(selectable.map(textOf)).toEqual(["Paragraph response", "Code response"]);
		for (const node of selectable) expect(node.props.selectionColor).toBe(theme.selection);
		act(() => renderer.unmount());
	} finally {
		platform.OS = "ios";
	}
});

it.each([false, true])("colors Markdown links with the theme highlight, not the hue-less accent (pressable: %s)", (pressable) => {
	let renderer!: ReactTestRenderer;
	const markdown = <ChatMarkdown text="Read the [docs](https://example.com/docs) first." />;
	act(() => { renderer = create(pressable ? <ChatLinkProvider onLinkOpen={vi.fn()}>{markdown}</ChatLinkProvider> : markdown); });
	const links = renderer.root.findAll((node) => typeof node.type === "string" && (node.props.style as { textDecorationLine?: string } | undefined)?.textDecorationLine === "underline");
	expect(links.map(textOf)).toEqual(["docs"]);
	expect(links[0].props.style.color).toBe(theme.highlight);
	expect(links[0].props.style.color).not.toBe(theme.accent);
	act(() => renderer.unmount());
});

it("keeps inline links accessible on iOS while plain prose remains range-selectable", () => {
	let renderer!: ReactTestRenderer;
	act(() => {
		renderer = create(<ChatMarkdown text={[
			"# Heading [docs](https://example.com/heading)",
			"",
			"> Quote https://example.com/quote",
			"",
			"- List [docs](https://example.com/list)",
			"",
			"Paragraph [docs](https://example.com/paragraph)",
			"",
			"Plain response",
		].join("\n")} />);
	});
	const prose = renderer.root.findAll((node) => node.props.selectable === true);
	for (const prefix of ["Heading", "Quote", "List", "Paragraph"]) {
		const block = prose.find((node) => textOf(node).startsWith(prefix));
		expect(block?.props.uiTextView, `${prefix} should preserve nested link accessibility`).toBe(false);
	}
	const plain = prose.find((node) => textOf(node) === "Plain response");
	expect(plain?.props.uiTextView).toBe(true);
	expect(renderer.root.findAll((node) => node.props.accessibilityRole === "link")).toHaveLength(4);
	act(() => renderer.unmount());
});

it("keeps Android link-containing prose range-selectable", () => {
	platform.OS = "android";
	let renderer!: ReactTestRenderer;
	try {
		act(() => { renderer = create(<ChatMarkdown text="Read [docs](https://example.com/docs)" />); });
		const prose = renderer.root.findAll((node) => node.props.selectable === true);
		expect(prose).toHaveLength(1);
		expect(prose[0].props.uiTextView).toBe(true);
		act(() => renderer.unmount());
	} finally {
		platform.OS = "ios";
	}
});


it("adds the exact native selection without changing the response or link handlers", () => {
	const onAddToChat = vi.fn();
	const source = { conversationId: "conversation", messageId: "response", revision: 2 };
	let renderer!: ReactTestRenderer;
	act(() => { renderer = create(<ChatLinkProvider onLinkOpen={vi.fn()} onAddToChat={onAddToChat}><ChatMarkdown continuousSelection selectionSource={source} text={"# Heading\n\n- One\n- Two"} /></ChatLinkProvider>); });
	const root = renderer.root.find((node) => node.props.selectable === true);
	expect(root.props.addToChatEnabled).toBe(true);
	const selection = "ding\n\n• One\n• Tw";
	act(() => root.props.onAddToChat({ nativeEvent: { target: 1, text: selection } }));
	expect(onAddToChat).toHaveBeenCalledExactlyOnceWith(selection, source);
	expect(textOf(root)).toBe("Heading\n\n• One\n• Two");
	act(() => renderer.unmount());
});

describe("list markers outside the selection surface", () => {
	// Characters standing in for controls read as text to a screen reader and
	// draw at the font's whim; the separate-block path draws them instead.
	it("draws bullets and task boxes rather than typing them", () => {
		let renderer!: ReactTestRenderer;
		act(() => { renderer = create(<ChatMarkdown text={"- Plain item\n- [x] Finished task\n- [ ] Open task"} />); });
		const text = renderer.root.findAllByType("UITextView" as never).map(textOf).join("\n");
		for (const glyph of ["•", "☑", "☐"]) expect(text).not.toContain(glyph);
		const boxes = renderer.root.findAllByType("SymbolView" as never);
		expect(boxes.map((box) => box.props.accessibilityLabel)).toEqual(["Done", "Not done"]);
		act(() => renderer.unmount());
	});

	it("keeps an ordered list's numbers as text", () => {
		let renderer!: ReactTestRenderer;
		act(() => { renderer = create(<ChatMarkdown text={"1. First\n2. Second"} />); });
		const text = renderer.root.findAllByType("UITextView" as never).map(textOf);
		expect(text).toEqual(expect.arrayContaining(["1.", "2."]));
		act(() => renderer.unmount());
	});
});

describe("code block actions", () => {
	const render = () => {
		let renderer!: ReactTestRenderer;
		act(() => { renderer = create(<ChatMarkdown text={"```ts\nconst answer = 42;\n```"} />); });
		return renderer;
	};

	// Wrap is a toggle, so its state is announced, not carried by the glyph's
	// colour alone.
	it("announces Wrap as a toggle button", () => {
		const renderer = render();
		const wrap = () => renderer.root.findByProps({ accessibilityLabel: "Wrap code" });
		expect(wrap().props.accessibilityRole).toBe("button");
		expect(wrap().props.accessibilityState).toEqual({ selected: false });
		act(() => wrap().props.onPress());
		expect(wrap().props.accessibilityState).toEqual({ selected: true });
		act(() => renderer.unmount());
	});

	it("confirms a copy with a checkmark", () => {
		const renderer = render();
		act(() => renderer.root.findByProps({ accessibilityLabel: "Copy code" }).props.onPress());
		expect(renderer.root.findByProps({ accessibilityLabel: "Copy code" }).findByType("SymbolView" as never).props.name).toMatchObject({ ios: "checkmark" });
		act(() => renderer.unmount());
	});
});

it.each([false, true])("opens an orchestrator's ao://sessions links as sessions, a bare one named for its session (continuous: %s)", (continuousSelection) => {
	const onLinkOpen = vi.fn();
	const sessionName = (id: string) => id === "ao-259" ? "Fix table rendering" : undefined;
	let renderer!: ReactTestRenderer;
	act(() => {
		renderer = create(<ChatLinkProvider onLinkOpen={onLinkOpen} sessionName={sessionName}>
			<ChatMarkdown continuousSelection={continuousSelection} text={"Done: ao://sessions/proj/ao-259. Also [the review](ao://sessions/proj/ao-241) and <ao://sessions/proj/ao-999>."} />
		</ChatLinkProvider>);
	});
	const links = renderer.root.findAll((node) => typeof node.type === "string" && node.props.accessibilityRole === "link");
	// Named for the session when the board knows it, its id otherwise; an authored label is kept. Prose punctuation stays prose.
	expect(links.map(textOf)).toEqual(["Fix table rendering", "the review", "ao-999"]);
	expect(textOf(renderer.root)).toContain("Fix table rendering. Also");
	act(() => links[0]!.props.onPress());
	expect(onLinkOpen).toHaveBeenCalledWith("ao://sessions/proj/ao-259");
	act(() => renderer.unmount());
});

it.each([false, true])("opens a file link at the line it cites (continuous: %s)", (continuousSelection) => {
	const openFile = vi.fn();
	const onLinkOpen = vi.fn();
	let renderer!: ReactTestRenderer;
	act(() => {
		renderer = create(<ChatLinkProvider onLinkOpen={onLinkOpen}>
			<FilesNavigationContext.Provider value={{ openChanges: vi.fn(), openFile }}>
				<ChatMarkdown continuousSelection={continuousSelection} text={"See [browser-view-host.ts:1748](frontend/src/main/browser-view-host.ts:1748) and [mail](mailto:a@example.com)."} />
			</FilesNavigationContext.Provider>
		</ChatLinkProvider>);
	});
	const links = renderer.root.findAll((node) => typeof node.type === "string" && node.props.accessibilityRole === "link");
	expect(links.map(textOf)).toEqual(["browser-view-host.ts:1748"]);
	// Neither a page nor a file: the Markdown stays as written.
	expect(textOf(renderer.root)).toContain("[mail](mailto:a@example.com)");
	act(() => links[0]!.props.onPress());
	expect(openFile).toHaveBeenCalledWith("frontend/src/main/browser-view-host.ts", undefined, 1748);
	expect(onLinkOpen).not.toHaveBeenCalled();
	act(() => renderer.unmount());
});

it("keeps a route group's parentheses in a file link", () => {
	const openFile = vi.fn();
	let renderer!: ReactTestRenderer;
	act(() => {
		renderer = create(<FilesNavigationContext.Provider value={{ openChanges: vi.fn(), openFile }}>
			<ChatMarkdown text={"See [index.tsx:12](app/(tabs)/index.tsx:12) here."} />
		</FilesNavigationContext.Provider>);
	});
	const links = renderer.root.findAll((node) => typeof node.type === "string" && node.props.accessibilityRole === "link");
	expect(links.map(textOf)).toEqual(["index.tsx:12"]);
	expect(textOf(renderer.root)).toContain("See index.tsx:12 here.");
	act(() => links[0]!.props.onPress());
	expect(openFile).toHaveBeenCalledWith("app/(tabs)/index.tsx", undefined, 12);
	act(() => renderer.unmount());
});

it("links a bare file name only when the session has that file", () => {
	const openFile = vi.fn();
	const wantBareFile = vi.fn();
	const files = (bareFile: (name: string) => string | null | undefined) => ({ openChanges: vi.fn(), openFile, bareFile, wantBareFile });
	const text = "See [README.md:3](README.md:3) and [docs](example.com).";
	const links = (renderer: ReactTestRenderer) => renderer.root.findAll((node) => typeof node.type === "string" && node.props.accessibilityRole === "link");
	let renderer!: ReactTestRenderer;
	// Until the file list loads, both stay words and the list is asked for.
	act(() => { renderer = create(<FilesNavigationContext.Provider value={files(() => undefined)}><ChatMarkdown text={text} /></FilesNavigationContext.Provider>); });
	expect(links(renderer)).toEqual([]);
	expect(wantBareFile).toHaveBeenCalledWith("README.md");
	act(() => renderer.update(<FilesNavigationContext.Provider value={files((name) => name === "README.md" ? "docs/README.md" : null)}><ChatMarkdown text={text} /></FilesNavigationContext.Provider>));
	expect(links(renderer).map(textOf)).toEqual(["README.md:3"]);
	expect(textOf(renderer.root)).toContain("and docs.");
	act(() => links(renderer)[0]!.props.onPress());
	expect(openFile).toHaveBeenCalledWith("docs/README.md", undefined, 3);
	act(() => renderer.unmount());
});

it("keeps prose around an unopenable file link as one native text on iOS", () => {
	platform.OS = "ios";
	let renderer!: ReactTestRenderer;
	// The Review screen, say: no session's files to open, so the link is words
	// and the paragraphs stay one range to select, as before file links existed.
	act(() => { renderer = create(<ChatMarkdown text={"First, [api.ts:12](lib/api.ts:12).\n\nSecond paragraph."} />); });
	const selectable = renderer.root.findAll((node) => node.props.selectable === true);
	expect(selectable).toHaveLength(1);
	expect(selectable[0].props.uiTextView).toBe(true);
	expect(textOf(selectable[0])).toBe("First, api.ts:12.\n\nSecond paragraph.");
	act(() => renderer.unmount());
});

it("shows a file link's label as words where no session can open it", () => {
	let renderer!: ReactTestRenderer;
	act(() => { renderer = create(<ChatMarkdown text="See [api.ts:12](lib/api.ts:12) now" />); });
	expect(renderer.root.findAll((node) => typeof node.type === "string" && node.props.accessibilityRole === "link")).toEqual([]);
	expect(textOf(renderer.root)).toContain("See api.ts:12 now");
	act(() => renderer.unmount());
});

it("leaves an ao:// link as words where nothing knows which machine it is on", () => {
	let renderer!: ReactTestRenderer;
	act(() => { renderer = create(<ChatMarkdown text="See ao://sessions/proj/ao-259 now" />); });
	expect(renderer.root.findAll((node) => typeof node.type === "string" && node.props.accessibilityRole === "link")).toEqual([]);
	expect(textOf(renderer.root)).toContain("See ao-259 now");
	act(() => renderer.unmount());
});

it("asks once for the name of a session the surface does not know, then shows it", () => {
	const wanted = vi.fn();
	const names: Record<string, string> = {};
	const tree = () => <ChatLinkProvider onLinkOpen={vi.fn()} sessionName={(id) => names[id]} onSessionNameNeeded={wanted}><ChatMarkdown text="Archived: ao://sessions/proj/ao-241" /></ChatLinkProvider>;
	let renderer!: ReactTestRenderer;
	act(() => { renderer = create(tree()); });
	const link = () => renderer.root.find((node) => typeof node.type === "string" && node.props.accessibilityRole === "link");
	expect(textOf(link())).toBe("ao-241");
	expect(wanted).toHaveBeenCalledExactlyOnceWith("ao-241");
	names["ao-241"] = "Review PR #7113";
	act(() => renderer.update(tree()));
	expect(textOf(link())).toBe("Review PR #7113");
	expect(wanted).toHaveBeenCalledTimes(1);
	act(() => renderer.unmount());
});

describe("inline Markdown nested in emphasis", () => {
	const links = (renderer: ReactTestRenderer) => renderer.root.findAll((node) => typeof node.type === "string" && node.props.accessibilityRole === "link");

	it.each(["ios", "android"])("draws a link inside bold as a link, not its source, on %s", (os) => {
		platform.OS = os;
		const open = vi.fn();
		let renderer!: ReactTestRenderer;
		try {
			act(() => { renderer = create(<ChatLinkProvider onLinkOpen={open}><ChatMarkdown text="Read **the [setup guide](https://example.com/setup) first** please." /></ChatLinkProvider>); });
			const text = renderer.root.findAll((node) => node.props.selectable === true).map(textOf).join("");
			expect(text).toBe("Read the setup guide first please.");
			const [link] = links(renderer);
			expect(textOf(link)).toBe("setup guide");
			act(() => link.props.onPress());
			expect(open).toHaveBeenCalledWith("https://example.com/setup");
			// iOS keeps a paragraph with a link on RN Text so VoiceOver can focus it, nested or not.
			let surface = link.parent;
			while (surface && surface.props.selectable !== true) surface = surface.parent;
			if (os === "ios") expect(surface?.props.uiTextView).toBe(false);
			act(() => renderer.unmount());
		} finally {
			platform.OS = "ios";
		}
	});

	it("nests code, italic and strikethrough inside bold and italic", () => {
		let renderer!: ReactTestRenderer;
		act(() => { renderer = create(<ChatMarkdown text="**run `make` *now* please** and *see ~~old~~ [new](https://x.dev)*" />); });
		const text = renderer.root.findAll((node) => node.props.selectable === true).map(textOf).join("");
		expect(text).toBe("run make now please and see old new");
		expect(links(renderer).map(textOf)).toEqual(["new"]);
		act(() => renderer.unmount());
	});
});

it("draws nested and numbered list items in a reply with their markers and the source's numbers", () => {
	let renderer!: ReactTestRenderer;
	act(() => { renderer = create(<ChatMarkdown continuousSelection text={"6. Sixth\n7. Seventh\n   - detail\n     - finer"} />); });
	const [text] = renderer.root.findAll((node) => node.props.selectable === true).map(textOf);
	expect(text).toBe("6. Sixth\n7. Seventh\n ◦ detail\n  ▪ finer");
	act(() => renderer.unmount());
});

it("gives a quote and a rule in a reply surfaces of their own between the prose", () => {
	let renderer!: ReactTestRenderer;
	act(() => { renderer = create(<ChatMarkdown continuousSelection text={"Before.\n\n> Quoted **words**\n\n---\n\nAfter."} />); });
	expect(renderer.root.findAll((node) => node.props.selectable === true).map(textOf)).toEqual(["Before.", "Quoted words", "After."]);
	const quote = renderer.root.find((node) => (node.type as string) === "View" && [node.props.style].flat().some((style) => style?.borderLeftWidth));
	expect(textOf(quote as never)).toBe("Quoted words");
	act(() => renderer.unmount());
});

it("reads backslash escapes, bold italics, and ends a bare address before its sentence's punctuation", () => {
	const onLinkOpen = vi.fn();
	let renderer!: ReactTestRenderer;
	act(() => { renderer = create(<ChatLinkProvider onLinkOpen={onLinkOpen}><ChatMarkdown text={"Use \\*args and ***both***. See https://example.com/a_(b)."} /></ChatLinkProvider>); });
	const selectable = renderer.root.find((node) => node.props.selectable === true);
	expect(textOf(selectable)).toBe("Use *args and both. See https://example.com/a_(b).");
	const link = renderer.root.find((node) => node.props.accessibilityRole === "link");
	act(() => link.props.onPress());
	expect(onLinkOpen).toHaveBeenCalledWith("https://example.com/a_(b)");
	const both = renderer.root.find((node) => (node.type as string) === "UITextView" && node.children.includes("both"));
	expect(both.props.style).toEqual([expect.objectContaining({ fontWeight: "600" }), expect.objectContaining({ fontStyle: "italic" })]);
	act(() => renderer.unmount());
});

it("steps headings down by level, keeping ## and ### semibold at prose size", () => {
	let renderer!: ReactTestRenderer;
	act(() => { renderer = create(<ChatMarkdown continuousSelection text={"# One\n\n## Two\n\n### Three\n\n#### Four"} />); });
	const flat = (style: unknown) => Object.assign({}, ...[style].flat(Infinity).filter(Boolean));
	const headings = ["One", "Two", "Three", "Four"].map((label) => flat(renderer.root.find((node) => (node.type as string) === "UITextView" && node.children.includes(label)).props.style));
	expect(headings.map((style) => [style.fontSize, style.fontFamily])).toEqual([
		[18, "DMSans_600SemiBold"], [16, "DMSans_600SemiBold"], [16, "DMSans_600SemiBold"], [14, "DMSans_600SemiBold"],
	]);
	act(() => renderer.unmount());
});

it("shows a streaming reply's unfinished bold as bold", () => {
	let renderer!: ReactTestRenderer;
	act(() => { renderer = create(<ChatMarkdown continuousSelection streaming text={"Working on **the fix"} />); });
	expect(textOf(renderer.root.find((node) => node.props.selectable === true))).toBe("Working on the fix");
	act(() => renderer.unmount());
});

it("closes italics inside bold on the bold's own closing run", () => {
	let renderer!: ReactTestRenderer;
	act(() => { renderer = create(<ChatMarkdown text={"A **bold *italic*** end, and ***both***."} />); });
	expect(textOf(renderer.root.find((node) => node.props.selectable === true))).toBe("A bold italic end, and both.");
	const italic = renderer.root.find((node) => (node.type as string) === "UITextView" && node.children.includes("italic"));
	expect(italic.props.style).toEqual(expect.objectContaining({ fontStyle: "italic" }));
	act(() => renderer.unmount());
});

it.each([
	["an unclosed ** before many italic spans", `**${"*x* ".repeat(25)}`],
	["a note whose bold never closes", `**Note: ${"abcdefghijklmnopqrstuvwxy".split("").map((letter) => `*${letter}*`).join(" ")}`],
])("renders %s without backtracking", (_name, text) => {
	let renderer!: ReactTestRenderer;
	const started = performance.now();
	act(() => { renderer = create(<ChatMarkdown text={text} />); });
	expect(performance.now() - started).toBeLessThan(250);
	// The spans still render as italics; the unclosed ** stays as written.
	expect(textOf(renderer.root.find((node) => node.props.selectable === true)).startsWith("**")).toBe(true);
	act(() => renderer.unmount());
});

it("does not open or close italics beside a space", () => {
	let renderer!: ReactTestRenderer;
	act(() => { renderer = create(<ChatMarkdown text={"2 * 3 * 4 and *real italics*"} />); });
	expect(textOf(renderer.root.find((node) => node.props.selectable === true))).toBe("2 * 3 * 4 and real italics");
	act(() => renderer.unmount());
});

it.each([
	["**hello **world", "**hello **world"],
	["~~ a ~~ and ~~struck~~", "~~ a ~~ and struck"],
	["_ a _", "_ a _"],
	["*** a ***", "*** a ***"],
	["**hello **world**", "**hello world"],
	["~~hello ~~world~~", "~~hello world"],
	["__hello __world__", "__hello world"],
	["_hello _world_", "_hello world"],
	["***italic* bold**", "italic bold"],
	["___italic_ bold__", "italic bold"],
	["___both___ and __bold__", "both and bold"],
	["a___both___b and ___", "a___both___b and ___"],
])("preserves literal delimiter runs and still reads valid emphasis in %s", (source, expected) => {
	let renderer!: ReactTestRenderer;
	act(() => { renderer = create(<ChatMarkdown text={source} />); });
	expect(textOf(renderer.root.find((node) => node.props.selectable === true))).toBe(expected);
	act(() => renderer.unmount());
});

describe("one line height per native paragraph", () => {
	type Node = { type: unknown; props: { style?: unknown }; children: Array<string | Node> };
	const lineHeightOf = (style: unknown): number | undefined => Object.assign({}, ...[style].flat(Infinity).filter(Boolean)).lineHeight;
	// Android applies a LineHeightSpan to every line of each paragraph it touches, and a
	// paragraph runs up to and including its "\n". Collect each paragraph's line heights
	// the way the native text sees them: every character inherits its nearest one.
	function paragraphs(root: Node): Array<{ text: string; lineHeights: number[] }> {
		const out = [{ text: "", lineHeights: new Set<number>() }];
		const walk = (node: Node, inherited: number | undefined) => {
			const own = typeof node.type === "string" ? lineHeightOf(node.props.style) : undefined;
			const lineHeight = own ?? inherited;
			for (const child of node.children) {
				if (typeof child !== "string") { walk(child, lineHeight); continue; }
				for (const char of child) {
					const current = out[out.length - 1];
					current.text += char;
					if (lineHeight !== undefined) current.lineHeights.add(lineHeight);
					if (char === "\n") out.push({ text: "", lineHeights: new Set() });
				}
			}
		};
		walk(root, undefined);
		return out.filter((paragraph) => paragraph.text).map((paragraph) => ({ text: paragraph.text, lineHeights: [...paragraph.lineHeights] }));
	}
	const reply = [
		"Intro paragraph.", "", "**Branch:** `orchestrator/topic`", "", "## Section", "`path/to/file.ts`", "- First item", "- Second item", "",
		"> A quote", "", "```ts", "const x = 1;", "```", "", "![Alt](https://example.com/a.png)", "", "---", "", "Closing question?",
	].join("\n");

	it.each(["ios", "android"])("keeps a block gap's line height off the paragraph it closes on %s", (os) => {
		platform.OS = os;
		let renderer!: ReactTestRenderer;
		try {
			act(() => { renderer = create(<SelectableResponseText blocks={parseBlocks(reply).filter((block) => block.kind !== "table")} />); });
			const root = renderer.root.find((node) => node.props.selectable === true) as unknown as Node;
			const mixed = paragraphs(root).filter((paragraph) => paragraph.lineHeights.length !== 1);
			expect(mixed).toEqual([]);
			expect(textOf(root as never)).toContain("Intro paragraph.\n\nBranch: orchestrator/topic\n\nSection");
			act(() => renderer.unmount());
		} finally {
			platform.OS = "ios";
		}
	});

	it("keeps a block gap's line height off the paragraph it closes in a prose group", () => {
		let renderer!: ReactTestRenderer;
		act(() => { renderer = create(<ChatMarkdown text={"# Title\n\nFirst paragraph.\n\nSecond paragraph."} />); });
		const root = renderer.root.find((node) => node.props.selectable === true) as unknown as Node;
		expect(paragraphs(root).filter((paragraph) => paragraph.lineHeights.length !== 1)).toEqual([]);
		expect(textOf(root as never)).toBe("Title\n\nFirst paragraph.\n\nSecond paragraph.");
		act(() => renderer.unmount());
	});
});

it("waits for a replacement sibling URI and renders the text when that image is unavailable", () => {
	let renderer!: ReactTestRenderer;
	const paint = vi.fn();
	const tracker = { pending: 0, ready() { if (!this.pending) paint(); } };
	const card = (version: number) => (
		<ThumbnailImages.Provider value={tracker}>
			<ChatMarkdown text={"Report\n\n![First](a.png)\n\n![Second](b.png)"} resolveImage={(url) => ({ uri: url === "a.png" ? url : url + version })} />
		</ThumbnailImages.Provider>
	);
	const images = () => renderer.root.findAll((node) => typeof node.props.onDisplay === "function");
	act(() => { renderer = create(card(1)); });
	try {
		expect(tracker.pending).toBe(2);
		act(() => images()[1].props.onDisplay());
		act(() => {
			images()[0].props.onDisplay();
			renderer.update(card(2));
		});
		expect(tracker.pending).toBe(1);
		expect(paint).not.toHaveBeenCalled();
		act(() => images()[1].props.onError());
		expect(paint).toHaveBeenCalledTimes(1);
		expect(textOf(renderer.root)).toContain("Report");
		expect(textOf(renderer.root)).toContain("Image unavailable");
	} finally {
		act(() => renderer.unmount());
	}
});
