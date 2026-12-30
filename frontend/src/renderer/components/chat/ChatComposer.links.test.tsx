import { act, fireEvent, render as rtlRender, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { $getRoot, $getSelection, $isRangeSelection, $isTextNode, CONTROLLED_TEXT_INSERTION_COMMAND, type LexicalEditor } from "lexical";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { writeChatComposerText } from "../../lib/chat-drafts";
import { aoBridge } from "../../lib/bridge";
import { composerReferenceTargetFor } from "../../lib/composer-drop-targets";
import { useUiStore } from "../../stores/ui-store";
import { deleteBackwardInLexicalEditor, lexicalEditorText, placeLexicalCaret, typeInLexicalEditor } from "../../test/lexical";
import { AppBrowserLinkContext } from "../AppLink";
import { TooltipProvider } from "../ui/tooltip";
import { BubbleReplies } from "./BubbleReplies";
import { ChatComposer } from "./ChatComposer";
import { ComposerChipSourcesContext } from "./ComposerChip";

function renderComposer(
	props: Partial<Parameters<typeof ChatComposer>[0]> = {},
	openBrowser = vi.fn(),
	bubbles = false,
) {
	const onSend = vi.fn();
	const wrapper = ({ children }: { children: ReactNode }) => (
		<TooltipProvider>
			<AppBrowserLinkContext.Provider value={openBrowser}>
				<BubbleReplies.Provider value={bubbles}>{children}</BubbleReplies.Provider>
			</AppBrowserLinkContext.Provider>
		</TooltipProvider>
	);
	const view = rtlRender(<ChatComposer onSend={onSend} {...props} />, { wrapper });
	return { onSend, openBrowser, view, field: screen.getByLabelText("Message the agent") as HTMLElement };
}

function pasteText(field: HTMLElement, text: string) {
	act(() => {
		field.focus();
		fireEvent.paste(field, {
			clipboardData: {
				files: [],
				types: ["text/plain"],
				getData: (type: string) => (type === "text/plain" ? text : ""),
			},
		});
	});
}

beforeEach(() => {
	localStorage.clear();
	useUiStore.setState({ chatSendKeyMode: "enter" });
});

describe("composer inline links", () => {
	it("renders a pasted URL as a clickable link with an inline favicon and sends the raw URL", async () => {
		const url = "https://katagami.kevinliu.studio/";
		const { field, onSend, openBrowser } = renderComposer();

		pasteText(field, url);

		await waitFor(() => {
			const link = field.querySelector<HTMLAnchorElement>('a[data-composer-token="link"]');
			expect(link).not.toBeNull();
			expect(link?.getAttribute("href")).toBe(url);
			expect(link?.textContent).toBe(url);
			expect(link?.querySelector("[data-link-favicon]")).not.toBeNull();
		});

		const link = field.querySelector<HTMLAnchorElement>('a[data-composer-token="link"]')!;
		const external = vi.spyOn(aoBridge.app, "openExternal").mockResolvedValue(undefined);
		fireEvent.click(link);
		expect(external).toHaveBeenCalledWith(url);
		expect(openBrowser).not.toHaveBeenCalled();
		external.mockRestore();

		act(() => field.focus());
		await userEvent.keyboard("{Enter}");
		await waitFor(() => expect(onSend).toHaveBeenCalled());
		expect(onSend.mock.calls[0]![0]).toBe(url);
	});

	it("draws a pasted web link as its site's chip in a bot's chat, and sends the raw URL", async () => {
		const url = "https://www.example.com/docs";
		const { field, onSend, openBrowser } = renderComposer({}, vi.fn(), true);
		pasteText(field, url);
		await waitFor(() => expect(field.querySelector('a[data-composer-token="link"][data-link-chip]')).not.toBeNull());
		const link = field.querySelector<HTMLAnchorElement>('a[data-composer-token="link"]')!;
		expect(link).toHaveTextContent(/^example\.com$/);
		expect(link).toHaveAttribute("title", url);
		const external = vi.spyOn(aoBridge.app, "openExternal").mockResolvedValue(undefined);
		fireEvent.click(link);
		expect(external).toHaveBeenCalledWith(url);
		expect(openBrowser).not.toHaveBeenCalled();
		external.mockRestore();
		act(() => field.focus());
		await userEvent.keyboard("{Enter}");
		await waitFor(() => expect(onSend).toHaveBeenCalled());
		expect(onSend.mock.calls[0]![0]).toBe(url);
	});

	it.each([
		["https://github.com/o/r/commit/3f2a91c04bd7e6518a90c2f4e1d7b8a6c5e40f12", "3f2a91c"],
		["https://github.com/o/r/issues/3?q=1#issuecomment-1", "r#3"],
	])("draws a pasted GitHub link %s as the chip %s in a normal chat", async (url, label) => {
		const { field } = renderComposer();
		pasteText(field, url);
		await waitFor(() => expect(field.querySelector('a[data-composer-token="link"][data-link-chip]')?.textContent).toBe(label));
	});

	it("draws a pasted in-app link as its chip and sends the raw link", async () => {
		const { field, onSend } = renderComposer();
		pasteText(field, "open ao://settings/connectors, please");
		await waitFor(() => expect(field.querySelector('[data-composer-token="link"] a[data-link-chip] [data-chip-label]')).toHaveTextContent("Settings › Connectors"));
		act(() => field.focus());
		await userEvent.keyboard("{Enter}");
		await waitFor(() => expect(onSend).toHaveBeenCalled());
		expect(onSend.mock.calls[0]![0]).toBe("open ao://settings/connectors, please");
	});

	it("opens a pasted session link through the chat", async () => {
		const openSession = vi.fn();
		rtlRender(
			<TooltipProvider>
				<ComposerChipSourcesContext.Provider value={{ openSession }}><ChatComposer onSend={vi.fn()} /></ComposerChipSourcesContext.Provider>
			</TooltipProvider>,
		);
		const field = screen.getByLabelText("Message the agent");
		pasteText(field, "ask ao://sessions/proj/other");
		await waitFor(() => expect(field.querySelector('[data-composer-token="link"] a')).not.toBeNull());
		fireEvent.click(field.querySelector('[data-composer-token="link"] a')!);
		expect(openSession).toHaveBeenCalledWith("ao://sessions/proj/other");
	});

	it("renders a pasted GitHub PR URL as a PR chip matching sent messages and sends the full URL", async () => {
		const url = "https://github.com/org/repo/pull/42";
		const { field, onSend, openBrowser } = renderComposer();

		pasteText(field, url);

		await waitFor(() => {
			const link = field.querySelector<HTMLAnchorElement>('a[data-composer-token="link"]');
			expect(link).not.toBeNull();
			expect(link?.getAttribute("href")).toBe(url);
			expect(link?.textContent).toContain("#42");
		});

		const external = vi.spyOn(aoBridge.app, "openExternal").mockResolvedValue(undefined);
		fireEvent.click(field.querySelector<HTMLAnchorElement>('a[data-composer-token="link"]')!);
		expect(external).toHaveBeenCalledWith(url);
		expect(openBrowser).not.toHaveBeenCalled();
		external.mockRestore();

		act(() => field.focus());
		await userEvent.keyboard("{Enter}");
		await waitFor(() => expect(onSend).toHaveBeenCalled());
		expect(onSend.mock.calls[0]![0]).toBe(url);
	});

	it("waits until whitespace before linkifying a typed URL", async () => {
		const { field } = renderComposer();

		await typeInLexicalEditor(field, "https://example.com/docs");
		expect(field.querySelector('a[data-composer-token="link"]')).toBeNull();

		await typeInLexicalEditor(field, " ");
		await waitFor(() => {
			const link = field.querySelector<HTMLAnchorElement>('a[data-composer-token="link"]');
			expect(link?.getAttribute("href")).toBe("https://example.com/docs");
		});
		expect(lexicalEditorText(field)).toBe("https://example.com/docs ");
	});

	it("appends a space after a pasted link chip without duplicating an existing space", async () => {
		const { field, view } = renderComposer();

		pasteText(field, "https://example.com");
		await waitFor(() => expect(field.querySelector('a[data-composer-token="link"]')).not.toBeNull());
		expect(lexicalEditorText(field)).toBe("https://example.com ");

		const editor = (field as HTMLElement & { __lexicalEditor?: LexicalEditor }).__lexicalEditor!;
		await act(async () => {
			editor.dispatchCommand(CONTROLLED_TEXT_INSERTION_COMMAND, "please");
		});
		expect(lexicalEditorText(field)).toBe("https://example.com please");
		expect(field.querySelector('a[data-composer-token="link"]')?.getAttribute("href")).toBe("https://example.com");
		view.unmount();

		const second = renderComposer();
		await typeInLexicalEditor(second.field, "Check  please");
		await placeLexicalCaret(second.field, 6);
		pasteText(second.field, "https://example.com");
		await waitFor(() => expect(second.field.querySelector('a[data-composer-token="link"]')).not.toBeNull());
		expect(lexicalEditorText(second.field)).toBe("Check https://example.com please");
		const secondEditor = (second.field as HTMLElement & { __lexicalEditor?: LexicalEditor }).__lexicalEditor!;
		await act(async () => {
			secondEditor.dispatchCommand(CONTROLLED_TEXT_INSERTION_COMMAND, "!");
		});
		expect(lexicalEditorText(second.field)).toBe("Check https://example.com !please");
	});

	it("unchips a pasted link when URL characters are typed directly after it and re-linkifies after space", async () => {
		const { field } = renderComposer();

		pasteText(field, "https://example.com");
		await waitFor(() => expect(field.querySelector('a[data-composer-token="link"]')).not.toBeNull());
		expect(lexicalEditorText(field)).toBe("https://example.com ");

		await deleteBackwardInLexicalEditor(field);
		await typeInLexicalEditor(field, "/about");
		await waitFor(() => expect(field.querySelector('a[data-composer-token="link"]')).toBeNull());
		expect(lexicalEditorText(field)).toBe("https://example.com/about");

		await typeInLexicalEditor(field, " ");
		await waitFor(() => {
			const link = field.querySelector<HTMLAnchorElement>('a[data-composer-token="link"]');
			expect(link?.getAttribute("href")).toBe("https://example.com/about");
		});
	});

	it("leaves URLs inside inline code or markdown link targets as plain text", async () => {
		const { field } = renderComposer();

		pasteText(field, "Run `https://example.com` or [docs](https://example.com/docs)");
		await waitFor(() => expect(lexicalEditorText(field)).toBe("Run `https://example.com` or [docs](https://example.com/docs)"));
		expect(field.querySelector('a[data-composer-token="link"]')).toBeNull();
	});

	it("restores saved draft URLs as clickable links", async () => {
		const sessionId = "composer-link-draft-restore";
		writeChatComposerText(sessionId, "Check https://katagami.kevinliu.studio/ please");

		const { field } = renderComposer({ draftSessionId: sessionId });

		await waitFor(() => {
			const link = field.querySelector<HTMLAnchorElement>('a[data-composer-token="link"]');
			expect(link?.getAttribute("href")).toBe("https://katagami.kevinliu.studio/");
		});
		expect(lexicalEditorText(field)).toBe("Check https://katagami.kevinliu.studio/ please");
	});

	it("steps into a link on Left Arrow without jumping to the previous line, and re-linkifies when leaving", async () => {
		const { field } = renderComposer();

		await typeInLexicalEditor(field, "top line");
		await userEvent.keyboard("{Shift>}{Enter}{/Shift}");
		pasteText(field, "https://katagami.kevinliu.studio/");
		await waitFor(() => expect(field.querySelector('a[data-composer-token="link"]')).not.toBeNull());

		await deleteBackwardInLexicalEditor(field);
		await userEvent.keyboard("{ArrowLeft}");
		await waitFor(() => expect(field.querySelector('a[data-composer-token="link"]')).toBeNull());
		expect(lexicalEditorText(field)).toBe("top line\nhttps://katagami.kevinliu.studio/");

		// Typing at the current caret edits inside the URL on the same line, not on the top line.
		const editor = (field as HTMLElement & { __lexicalEditor?: LexicalEditor }).__lexicalEditor!;
		await act(async () => {
			editor.dispatchCommand(CONTROLLED_TEXT_INSERTION_COMMAND, "x");
		});
		expect(lexicalEditorText(field)).toBe("top line\nhttps://katagami.kevinliu.studiox/");

		// Moving the caret away by selection alone (no text edit) restores the link chip.
		await placeLexicalCaret(field, 0);
		await waitFor(() => {
			const link = field.querySelector<HTMLAnchorElement>('a[data-composer-token="link"]');
			expect(link?.getAttribute("href")).toBe("https://katagami.kevinliu.studiox/");
		});
	});

	it("handles trailing ? and : without transform cycles and keeps double-backtick code plain", async () => {
		const { field } = renderComposer();

		pasteText(field, "Did you see https://example.com? Also https://foo.bar:");
		await waitFor(() => {
			const links = [...field.querySelectorAll<HTMLAnchorElement>('a[data-composer-token="link"]')];
			expect(links.map((link) => link.getAttribute("href"))).toEqual([
				"https://example.com",
				"https://foo.bar",
			]);
		});
		expect(lexicalEditorText(field)).toBe("Did you see https://example.com? Also https://foo.bar:");

		await typeInLexicalEditor(field, " ``a ` ");
		pasteText(field, "https://inside-code.example/");
		await waitFor(() => expect(lexicalEditorText(field)).toContain("``a ` https://inside-code.example/"));
		expect(field.querySelector('a[href="https://inside-code.example/"]')).toBeNull();
	});

	it("preserves a non-collapsed range selection in the same text node and re-linkifies once collapsed outside the URL", async () => {
		const { field } = renderComposer();
		await typeInLexicalEditor(field, "https://example.com");
		expect(field.querySelector('a[data-composer-token="link"]')).toBeNull();

		const editor = (field as HTMLElement & { __lexicalEditor?: LexicalEditor }).__lexicalEditor!;
		await act(async () => {
			editor.update(() => {
				const node = $getRoot().getFirstDescendant();
				if ($isTextNode(node)) node.select(19, 15);
			}, { discrete: true });
		});

		expect(field.querySelector('a[data-composer-token="link"]')).toBeNull();
		editor.getEditorState().read(() => {
			const selection = $getSelection();
			expect($isRangeSelection(selection) && !selection.isCollapsed()).toBe(true);
		});

		// Range selection on trailing text in the same node is also preserved until collapsed.
		await act(async () => {
			editor.update(() => {
				const node = $getRoot().getFirstDescendant();
				if ($isTextNode(node)) {
					node.setTextContent("https://example.com notes");
					node.select(20, 25);
				}
			}, { discrete: true });
		});
		expect(field.querySelector('a[data-composer-token="link"]')).toBeNull();
		editor.getEditorState().read(() => {
			const selection = $getSelection();
			expect($isRangeSelection(selection) && selection.getTextContent() === "notes").toBe(true);
		});

		await placeLexicalCaret(field, 25);
		await waitFor(() => {
			const link = field.querySelector<HTMLAnchorElement>('a[data-composer-token="link"]');
			expect(link?.getAttribute("href")).toBe("https://example.com");
		});
	});

	it("preserves multi-line inline code spans on paste and draft restore while linkifying outside URLs", async () => {
		const text = "Run `curl\nhttps://inside.example` and https://outside.example";
		const { field, view } = renderComposer();
		pasteText(field, text);

		await waitFor(() => {
			const links = [...field.querySelectorAll<HTMLAnchorElement>('a[data-composer-token="link"]')];
			expect(links.map((link) => link.getAttribute("href"))).toEqual(["https://outside.example"]);
		});
		expect(lexicalEditorText(field)).toBe(`${text} `);
		view.unmount();

		const sessionId = "composer-multiline-code-restore";
		writeChatComposerText(sessionId, text);
		const restored = renderComposer({ draftSessionId: sessionId });
		await waitFor(() => {
			const links = [...restored.field.querySelectorAll<HTMLAnchorElement>('a[data-composer-token="link"]')];
			expect(links.map((link) => link.getAttribute("href"))).toEqual(["https://outside.example"]);
		});
		expect(lexicalEditorText(restored.field)).toBe(text);
	});
});

describe("composer references dragged onto its chat", () => {
	// jsdom lays nothing out; a shown composer has a client rect.
	beforeEach(() => {
		vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([{}] as unknown as DOMRectList);
		return () => vi.restoreAllMocks();
	});

	it("puts a dropped pull request in the draft as its chip", async () => {
		const url = "https://github.com/OrchestratorInc/agent-orchestrator/pull/42";
		const { field } = renderComposer();
		const target = composerReferenceTargetFor(field, { kind: "link", href: url });
		expect(target).toBeDefined();
		act(() => target?.addReference?.({ kind: "link", href: url }));
		await waitFor(() => expect(field.querySelector('a[data-composer-token="link"]')?.getAttribute("href")).toBe(url));
	});

	it("puts a dropped session in the draft as its session chip", async () => {
		const reference = { kind: "session", href: "ao://sessions/proj/other", title: "Fix the login", provider: "codex" } as const;
		const { field } = renderComposer({ draftSessionId: "mine" });
		act(() => composerReferenceTargetFor(field, reference)?.addReference?.(reference));
		await waitFor(() => expect(field.querySelector('[data-composer-token="session"]')?.textContent).toContain("Fix the login"));
	});

	it("does not take its own session", () => {
		const { field } = renderComposer({ draftSessionId: "mine" });
		expect(composerReferenceTargetFor(field, { kind: "session", href: "ao://sessions/proj/mine", title: "Me", provider: "codex" })).toBeUndefined();
	});
});
