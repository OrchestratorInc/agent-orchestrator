import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render as rtlRender, screen, waitFor, type RenderOptions } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useContext, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as appLinks from "../AppLink";
import { captureExcerptSnapshot } from "../../lib/chat-excerpt-snapshot";
import { aoBridge } from "../../lib/bridge";
import { findBlocks, findRange, findTextOccurrences, renderedFindBlocks } from "../../lib/chat-find";
import { setApiBaseUrl } from "../../lib/api-client";
import { renderMermaidDiagram } from "../../lib/mermaid-diagram";
import { useUiStore } from "../../stores/ui-store";
import { TooltipProvider } from "../ui/tooltip";

/** Code blocks carry icon buttons, whose tooltips need the app's provider. */
function render(ui: ReactElement, options?: RenderOptions) {
	const Outer = options?.wrapper;
	return rtlRender(ui, {
		...options,
		wrapper: ({ children }) => <TooltipProvider>{Outer ? <Outer>{children}</Outer> : children}</TooltipProvider>,
	});
}
import {
	ActivityTitle,
	ArtifactPathCode,
	ChatLinkProvider,
	ChatLinkSessionScope,
	ChatMarkdown,
	getSettledMarkdownCacheStatsForTests,
	ReplyArtifactCards,
	resetSettledMarkdownCacheForTests,
	SETTLED_MARKDOWN_CACHE_MAX_CHARS,
	UserMarkdown,
} from "./ChatMarkdown";
import { BubbleReplies } from "./BubbleReplies";
import { ChatPathMenuContext } from "../ChatPathMenu";
import { ChatEntrance, createChatEntranceGate, STREAM_OPEN_QUIET_MS } from "./chat-entrance";
import { TurnResults } from "./ChatTimelineItems";
import { WorkerUpdateRows } from "./WorkerUpdates";
import { ChatImageSourceProvider } from "./chat-image-source";

const sessionPreview = vi.hoisted(() => vi.fn());
vi.mock("../SessionLinkPreviewCard", () => ({
	ArtifactLinkPreviewCard: () => <div data-testid="artifact-link-preview" />,
	SessionLinkPreviewCard: (props: unknown) => {
		sessionPreview(props);
		return <div data-testid="session-link-preview" />;
	},
}));

const linkSource = vi.hoisted(() => ({ reads: 0, ready: true, workspaces: [] as Array<{ id: string; name?: string; identity?: object; cloudOrchestratorMode?: string; sessions: Array<{ id: string; title?: string; provider?: string; url?: string; artifactFiles?: Array<{ path: string }> }> }> }));
// Like the real source, this reads through the query client, so a render
// without one fails here as it would in the app.
vi.mock("../../lib/use-session-link-navigation", async () => {
	const { useQueryClient } = await import("@tanstack/react-query");
	return {
		useSessionLinkSource: () => {
			useQueryClient();
			linkSource.reads += 1;
			// A real source with no data answers a fresh [] on every render.
			return { ready: linkSource.ready, isLoading: false, isError: false, workspaces: linkSource.workspaces.length > 0 ? linkSource.workspaces : [] };
		},
	};
});

// Mermaid needs real SVG layout APIs jsdom lacks; pin the routing boundary and
// let MermaidBlock.test.tsx own the block's states.
vi.mock("../../lib/mermaid-diagram", () => ({
	getCachedMermaidDiagram: () => undefined,
	isRenderableDiagram: (code: string) => code.trim().length > 0 && code.length <= 20_000,
	renderMermaidDiagram: vi.fn(async () => '<svg xmlns="http://www.w3.org/2000/svg"><g>diagram</g></svg>'),
}));

beforeEach(() => {
	vi.mocked(renderMermaidDiagram).mockClear();
	linkSource.workspaces = [];
	linkSource.reads = 0;
	linkSource.ready = true;
});

/** Render inside a query client, which a chat's link workspaces are read through. */
function renderWithQueries(ui: ReactElement) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return render(ui, { wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider> });
}

// The point of these is that the SYNTAX stops being visible. Every case here is a
// shape agents actually emit, and the assertion is that structure replaced markup.

function renderWithLinkHandler(
	text: string,
	onLinkOpen: (url: string) => void,
	workspacePaths: string[] = [],
	onFileOpen?: (path: string, line?: number) => void,
) {
	return render(
		<ChatLinkProvider onLinkOpen={onLinkOpen} onFileOpen={onFileOpen} workspacePaths={workspacePaths}>
			<ChatMarkdown text={text} />
		</ChatLinkProvider>,
	);
}

function renderWithSessionLinkHandler(text: string, onSessionLinkOpen: (url: string) => void) {
	return renderWithQueries(<ChatLinkProvider onSessionLinkOpen={onSessionLinkOpen}><ChatMarkdown text={text} /></ChatLinkProvider>);
}

describe("ChatMarkdown", () => {
	it("draws a markdown link to a workspace file as that file's chip, and opens it in Files", async () => {
		const onFileOpen = vi.fn();
		renderWithLinkHandler("See [src/app.ts](src/app.ts) and [the app](src/app.ts).", vi.fn(), ["src/app.ts"], onFileOpen);
		for (const name of ["src/app.ts", "the app"]) {
			const link = screen.getByRole("link", { name });
			expect(link).toHaveAttribute("data-chat-chip", "");
			expect(link.querySelector("[data-file-icon]")).not.toBeNull();
		}
		await userEvent.click(screen.getByRole("link", { name: "the app" }));
		expect(onFileOpen).toHaveBeenCalledWith("src/app.ts");
	});

	it("opens a case-only file link on a Windows workspace, with its line", async () => {
		const onFileOpen = vi.fn();
		render(
			<ChatLinkProvider onFileOpen={onFileOpen} workspacePaths={["packages/server/src/cloud/http.ts"]} filePathsCaseInsensitive>
				<ChatMarkdown text="See [Cloud/HTTP.ts](Cloud/HTTP.ts#L12)." />
			</ChatLinkProvider>,
		);
		await userEvent.click(screen.getByRole("link", { name: "Cloud/HTTP.ts" }));
		expect(onFileOpen).toHaveBeenCalledWith("packages/server/src/cloud/http.ts", 12);
	});

	it("keeps bare inline words as code while case-insensitive file references still open", async () => {
		const onFileOpen = vi.fn();
		render(
			<ChatLinkProvider onFileOpen={onFileOpen} workspacePaths={["LICENSE", "docs/VERSION", "README.md", "docs/README.md"]} filePathsCaseInsensitive>
				<ChatMarkdown text={'Set the `license` and `version` fields. Read [the license](license), `./license` or [the docs](Docs/README.md#L12).'} />
			</ChatLinkProvider>,
		);
		expect(screen.getByText("license", { selector: "code" }).closest("button")).toBeNull();
		expect(screen.getByText("version", { selector: "code" }).closest("button")).toBeNull();
		await userEvent.click(screen.getByRole("link", { name: "the license" }));
		await userEvent.click(screen.getByRole("button", { name: "Open LICENSE in Files" }));
		await userEvent.click(screen.getByRole("link", { name: "the docs" }));
		expect(onFileOpen.mock.calls).toEqual([["LICENSE"], ["LICENSE"], ["docs/README.md", 12]]);
	});

	it("keeps a case-only file link exact on a case-sensitive workspace", async () => {
		const onFileOpen = vi.fn();
		render(
			<ChatLinkProvider onFileOpen={onFileOpen} workspacePaths={["packages/server/src/cloud/http.ts"]} filePathsCaseInsensitive={false}>
				<ChatMarkdown text="See [Cloud/HTTP.ts](Cloud/HTTP.ts)." />
			</ChatLinkProvider>,
		);
		await userEvent.click(screen.getByRole("link", { name: "Cloud/HTTP.ts" }));
		expect(onFileOpen).toHaveBeenCalledWith("Cloud/HTTP.ts");
	});

	it("draws inline code in a file chip on the chip's own surface", () => {
		renderWithLinkHandler("See [`cart.ts`](src/cart.ts).", vi.fn(), ["src/cart.ts"], vi.fn());
		const code = screen.getByRole("link", { name: "cart.ts" }).querySelector("code")!;
		expect(code).toHaveTextContent("cart.ts");
		expect(code.className).not.toMatch(/bg-surface|text-markdown-code/);
		// A long unbroken name still wraps inside the chip.
		expect(code).toHaveClass("[overflow-wrap:anywhere]");
	});

	it("keeps a linked image in a file chip to one action", () => {
		const { container } = renderWithLinkHandler("[**![preview](https://example.com/preview.png)**](src/app.ts)", vi.fn(), ["src/app.ts"], vi.fn());
		const link = container.querySelector("a[data-chat-chip]");
		expect(link).not.toBeNull();
		// The image is not a second button inside the file's link.
		expect(link!.querySelector("button")).toBeNull();
	});

	for (const streaming of [false, true]) {
		it.each(["hello  \nneedle", "hello\\\nneedle", "hello  \n**needle**", "hello  \n\\\nneedle", "hello\nneedle", "😀  \nneedle", "```text\n  hello\n\n  needle\n```"])(`keeps find offsets across hard breaks (streaming=${streaming}): %s`, (source) => {
			const { container } = render(<ChatMarkdown text={source} streaming={streaming} />);
			const blocks = renderedFindBlocks(container);
			const expected = findTextOccurrences(findBlocks(source, true)[0], "needle");
			const actual = findTextOccurrences(blocks[0].text, "needle");
			expect(actual).toEqual(expected);
			expect(findRange(blocks[0].nodes, expected[0].start, expected[0].end)?.toString()).toBe("needle");
		});
	}
	it("uses current file and browser handlers after a parent refresh", async () => {
		const before = vi.fn();
		const after = vi.fn();
		const paths = ["src/app.ts"];
		const content = <ChatMarkdown text={"Open `src/app.ts:12` or [website](https://example.com)."} />;
		const view = render(<ChatLinkProvider workspacePaths={paths} onFileOpen={before} onLinkOpen={before}>{content}</ChatLinkProvider>);
		view.rerender(<ChatLinkProvider workspacePaths={paths} onFileOpen={after} onLinkOpen={after}>{content}</ChatLinkProvider>);
		await userEvent.click(screen.getByRole("button", { name: "Open src/app.ts in Files" }));
		await userEvent.click(screen.getByRole("link", { name: "website" }));
		expect(before).not.toHaveBeenCalled();
		expect(after).toHaveBeenCalledWith("src/app.ts", 12);
		expect(after).toHaveBeenCalledWith("https://example.com");
	});

	it("updates file links when their catalog or opening capability changes", () => {
		const open = vi.fn();
		const content = <ChatMarkdown text={"`app.ts` `new.ts`"} />;
		const view = render(<ChatLinkProvider workspacePaths={["src/app.ts"]} onFileOpen={open}>{content}</ChatLinkProvider>);
		expect(screen.getByRole("button", { name: "Open src/app.ts in Files" })).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Open src/new.ts in Files" })).not.toBeInTheDocument();
		view.rerender(<ChatLinkProvider workspacePaths={["src/new.ts", "src/app.ts", "other/app.ts"]} onFileOpen={open}>{content}</ChatLinkProvider>);
		expect(screen.queryByRole("button", { name: "Open src/app.ts in Files" })).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Open src/new.ts in Files" })).toBeInTheDocument();
		view.rerender(<ChatLinkProvider workspacePaths={["src/new.ts"]}>{content}</ChatLinkProvider>);
		expect(screen.queryByRole("button", { name: "Open src/new.ts in Files" })).not.toBeInTheDocument();
	});

	it("uses the latest session-link handler", async () => {
		const before = vi.fn();
		const after = vi.fn();
		const content = <ChatMarkdown text="[Worker](ao://sessions/project/session)" />;
		const view = render(<ChatLinkProvider onSessionLinkOpen={before}>{content}</ChatLinkProvider>);
		view.rerender(<ChatLinkProvider onSessionLinkOpen={after}>{content}</ChatLinkProvider>);
		await userEvent.click(screen.getByRole("link", { name: "Worker" }));
		expect(before).not.toHaveBeenCalled();
		expect(after).toHaveBeenCalledExactlyOnceWith("ao://sessions/project/session");
	});

	it("draws a session a person named as the composer's session chip, and an agent's as a link chip", () => {
		linkSource.workspaces = [{ id: "project", sessions: [{ id: "session", title: "Fix login redirect", provider: "codex" }] }];
		const text = "compare with [Fix login](ao://sessions/project/session) and ao://sessions/project/session";
		const { container, unmount } = renderWithQueries(
			<ChatLinkProvider onSessionLinkOpen={vi.fn()}><UserMarkdown text={text} /></ChatLinkProvider>,
		);
		expect(container.querySelectorAll('[data-message-token="session"]')).toHaveLength(2);
		const named = screen.getByRole("link", { name: "Fix login" });
		expect(named).toHaveAttribute("data-message-token", "session");
		expect(named).toHaveClass("bg-interactive-active", "text-foreground");
		expect(named).toHaveAttribute("href", "ao://sessions/project/session");
		// A bare link shows the session's title, as the composer's chip did, and keeps
		// the link it is in the message for find, excerpts and copy.
		const bare = screen.getByRole("link", { name: "ao://sessions/project/session" });
		expect(bare).toHaveAttribute("data-message-token", "session");
		expect(bare.querySelector("[data-chip-label]")).toHaveTextContent(/^Fix login redirect$/);
		unmount();

		const agent = renderWithQueries(<ChatLinkProvider onSessionLinkOpen={vi.fn()}><ChatMarkdown text={text} /></ChatLinkProvider>);
		expect(agent.container.querySelector("[data-message-token]")).toBeNull();
		expect(screen.getByRole("link", { name: "Fix login" })).toHaveAttribute("data-link-chip", "");
		const agentBare = screen.getByRole("link", { name: "ao://sessions/project/session" });
		expect(agentBare.querySelector("[data-chip-label]")).toHaveTextContent(/^Fix login redirect$/);
	});

	it("renders headings as headings rather than literal hashes", () => {
		render(<ChatMarkdown text={"## Findings\n\nTwo files changed."} />);
		expect(screen.getByRole("heading", { name: "Findings" })).toBeInTheDocument();
		expect(screen.queryByText(/## Findings/)).not.toBeInTheDocument();
	});

	it("renders bullet and numbered lists as lists", () => {
		render(<ChatMarkdown text={"- first\n- second\n\n1. one\n2. two"} />);
		const lists = screen.getAllByRole("list");
		expect(lists).toHaveLength(2);
		expect(screen.getAllByRole("listitem")).toHaveLength(4);
	});

	it("keeps the first number of an ordered list that starts after 1", () => {
		render(<ChatMarkdown text={"6."} />);
		expect(screen.getByRole("list")).toHaveAttribute("start", "6");
	});

	it("renders a task list with read-only checkboxes reflecting the agent's state", () => {
		render(<ChatMarkdown text={"- [x] done thing\n- [ ] pending thing"} />);
		const boxes = screen.getAllByRole("checkbox") as HTMLInputElement[];
		expect(boxes).toHaveLength(2);
		expect(boxes[0]!.checked).toBe(true);
		expect(boxes[1]!.checked).toBe(false);
		// Clicking must not imply AO can rewrite the agent's plan.
		expect(boxes[0]!.readOnly).toBe(true);
	});

	it("renders a GFM table, in a container that scrolls instead of widening the column", () => {
		render(<ChatMarkdown text={"| file | lines |\n| --- | --- |\n| a.ts | 12 |"} />);
		const table = screen.getByRole("table");
		expect(table).toBeInTheDocument();
		expect(screen.getByRole("columnheader", { name: "file" })).toBeInTheDocument();
		expect(screen.getByRole("cell", { name: "a.ts" })).toBeInTheDocument();
		const scroller = table.closest("div");
		expect(scroller?.className).toContain("overflow-x-auto");
	});

	it.each([false, true])("wraps long cells and keeps short ones whole (streaming=%s)", (streaming) => {
		const text = "| n | date | page | note |\n| --- | --- | --- | --- |\n| 1,200 | 2026-01-14 | https://example.com/guides/linux-server/ | two words |\n| `v1.2` | **ok** | `sha256:9f86d081884c7d65` | 12345678<br>abcdefgh |\n| ![build-status-badge](https://example.com/badge.svg) | ![](https://example.com/a.svg) ok | ![a-very-long-image-name](https://example.com/b.svg) done | x |\n\nend";
		const { container } = renderWithQueries(<ChatMarkdown text={text} streaming={streaming} />);
		expect([...container.querySelectorAll("td")].map((cell) => cell.getAttribute("data-cell-wrap"))).toEqual(["never", "never", "anywhere", null, "never", "never", "anywhere", null, null, null, null, "never"]);
		expect(container.querySelector("table")?.closest("[data-no-swipe-nav]")).not.toBeNull();
	});

	it("renders <br> in a table cell as a line break, not literal text", () => {
		const { container } = render(
			<ChatMarkdown text={"| notes |\n| --- |\n| first<br>second<BR/>third<br />fourth |"} />,
		);
		const cell = screen.getByRole("cell");
		expect(cell.querySelectorAll("br")).toHaveLength(3);
		expect(cell.textContent).not.toMatch(/<br/i);
		expect(container.textContent).toContain("fourth");
	});

	it("still escapes other raw HTML", () => {
		const { container } = render(<ChatMarkdown text={"a <b>bold</b> <img src=x onerror=alert(1)> z"} />);
		expect(container.querySelector("b")).toBeNull();
		expect(container.querySelector("img")).toBeNull();
	});

	it("compacts emoji status markers inside markdown tables", () => {
		render(<ChatMarkdown text={"| status |\n| --- |\n| 🟡 idle |\n| ✅ merged |"} />);
		const idle = screen.getByRole("cell", { name: "🟡 idle" });
		const merged = screen.getByRole("cell", { name: "✅ merged" });

		expect(idle.querySelector(".chat-md-emoji")).toHaveTextContent("🟡");
		expect(merged.querySelector(".chat-md-emoji")).toHaveTextContent("✅");
	});

	it("keeps skin-tone and ZWJ emoji together as grapheme clusters", () => {
		render(<ChatMarkdown text={"Ready 👍🏽 with family 👨‍👩‍👧‍👦 and flag 🏳️‍🌈."} />);
		const emoji = [...document.querySelectorAll(".chat-md-emoji")];
		expect(emoji.map((node) => node.textContent)).toEqual(["👍🏽", "👨‍👩‍👧‍👦", "🏳️‍🌈"]);
	});

	it("renders a fenced code block with its language and a copy control, and no stray backticks", () => {
		render(<ChatMarkdown text={"```go\nfunc main() {}\n```"} />);
		expect(screen.getByText("go")).toBeInTheDocument();
		expect(document.querySelector("pre")?.textContent).toBe("func main() {}");
		expect(screen.getByRole("button", { name: /copy code/i })).toBeInTheDocument();
		expect(document.body.textContent).not.toContain("```");
	});

	it("keeps inline code inline rather than promoting it to a block", () => {
		render(<ChatMarkdown text={"run `go test ./...` first"} />);
		const code = screen.getByText("go test ./...");
		expect(code.tagName).toBe("CODE");
		expect(code.closest("pre")).toBeNull();
		expect(code).toHaveClass("text-markdown-code");
	});

	it("gives a folder path its icon and keeps inline notation in the code colour", () => {
		render(
			<ChatMarkdown
				text={"See `backend/internal/adapters/agent/` and then pass `--resume` to `ao`."}
			/>,
		);

		expect(screen.getByText("backend/internal/adapters/agent/").closest("[data-named-path]")).toHaveAttribute("data-named-path", "dir");
		expect(screen.getByText("--resume")).toHaveClass("text-markdown-code");
		expect(screen.getByText("ao")).toHaveClass("text-markdown-code");
	});

	it("recognizes standalone filenames and paths with line locations", () => {
		render(<ChatMarkdown text={"Compare `README.md` with `backend/service.go:42`."} />);
		expect(screen.getByText("README.md").closest("[data-named-path]")?.querySelector("[data-file-icon]")).toHaveAttribute("data-file-icon", "markdown");
		expect(screen.getByText("backend/service.go:42").closest("[data-named-path]")?.querySelector("[data-file-icon]")).toHaveAttribute("data-file-icon", "go");
	});

	it("opens a known inline-code file path in Files", async () => {
		const onFileOpen = vi.fn();
		renderWithLinkHandler(
			"Open `backend/service.go:42` but keep `--resume` as code.",
			vi.fn(),
			["backend/service.go"],
			onFileOpen,
		);

		await userEvent.click(screen.getByRole("button", { name: "Open backend/service.go in Files" }));

		expect(onFileOpen).toHaveBeenCalledWith("backend/service.go", 42);
		expect(screen.getByText("--resume").closest("button")).toBeNull();
	});

	it("keeps shell commands mentioning workspace files as plain wrapping inline code", () => {
		const command = "vitest run src/renderer/components/chat/SessionChatSurface.test.tsx src/renderer/components/chat/ChatWorkspace.test.tsx";
		renderWithLinkHandler(
			`- \`${command}\``,
			vi.fn(),
			[
				"frontend/src/renderer/components/chat/SessionChatSurface.test.tsx",
				"frontend/src/renderer/components/chat/ChatWorkspace.test.tsx",
			],
			vi.fn(),
		);

		const code = screen.getByText(command);
		expect(code.tagName).toBe("CODE");
		expect(code.closest("button")).toBeNull();
		expect(code).toHaveClass("text-markdown-code", "[overflow-wrap:anywhere]");
		expect(document.querySelector("[data-file-icon]")).toBeNull();
	});

	it("shows an openable file with its Files-tree icon and leaves code names plain", () => {
		renderWithLinkHandler("Open `backend/service.go:42` but keep `--resume` as code.", vi.fn(), ["backend/service.go"], vi.fn());

		const button = screen.getByRole("button", { name: "Open backend/service.go in Files" });
		expect(button.querySelector("code")).toHaveClass("text-chat-file-foreground");
		expect(button.querySelector("svg")).toHaveAttribute("data-file-icon", "go");
		expect(screen.getByText("--resume")).toHaveClass("text-markdown-code");
	});

	it("gives a file or folder name its icon even when it opens nothing", () => {
		renderWithLinkHandler(
			"`client.ts` opens; `middleware.ts` is two files, `error.tsx` is missing, `photo-1416…jpg` is cut short, `src/lib/supabase/` and `public/catalog` are folders, `process.env` is code.",
			vi.fn(),
			["src/lib/supabase/client.ts", "src/middleware.ts", "src/lib/supabase/middleware.ts", "public/catalog/a.jpg"],
			vi.fn(),
		);
		expect(screen.getByRole("button", { name: "Open src/lib/supabase/client.ts in Files" })).toBeInTheDocument();
		for (const name of ["middleware.ts", "error.tsx", "photo-1416…jpg"]) {
			const chip = screen.getByText(name).closest("[data-named-path]");
			expect(chip).toHaveAttribute("data-named-path", "file");
			expect(chip?.querySelector("[data-file-icon]")).not.toBeNull();
			expect(screen.getByText(name).closest("button")).toBeNull();
		}
		expect(screen.getByText("src/lib/supabase/").closest("[data-named-path]")).toHaveAttribute("data-named-path", "dir");
		expect(screen.getByText("public/catalog").closest("[data-named-path]")).toHaveAttribute("data-named-path", "dir");
		expect(screen.getByText("process.env").closest("[data-named-path]")).toBeNull();
	});

	it("keeps find offsets after a <br> in a table cell, and leaves a block <br> literal", () => {
		const text = "| Notes |\n| --- |\n| first<br>second<BR />needle |\n\n<br>";
		const { container } = render(<ChatMarkdown text={text} />);
		const rendered = renderedFindBlocks(container);
		expect(rendered.map((block) => block.text)).toEqual(findBlocks(text, true));
		const [hit] = findTextOccurrences(findBlocks(text, true)[1], "needle");
		expect(findRange(rendered[1].nodes, hit.start, hit.end)?.toString()).toBe("needle");
	});

	it("reveals filename matches in clickable inline code using the same offsets as search", () => {
		const text = "Open `backend/service.go:42` but keep `--resume` as code.";
		const { container } = renderWithLinkHandler(text, vi.fn(), ["backend/service.go"], vi.fn());
		const rendered = renderedFindBlocks(container);
		expect(rendered.map((block) => block.text)).toEqual(findBlocks(text, true));
		const [hit] = findTextOccurrences(findBlocks(text, true)[0], "service.go");
		expect(findRange(rendered[0].nodes, hit.start, hit.end)?.toString()).toBe("service.go");
	});

	it("opens an absolute markdown file link in Files instead of externally", async () => {
		const onFileOpen = vi.fn();
		const openExternal = vi.spyOn(aoBridge.app, "openExternal").mockResolvedValue(undefined);
		renderWithLinkHandler(
			"See [the component](/Users/me/project/frontend/src/App.tsx:42).",
			vi.fn(),
			["frontend/src/App.tsx"],
			onFileOpen,
		);

		await userEvent.click(screen.getByRole("link", { name: "the component" }));

		// The absolute reference is passed through as written: its tail matching
		// a workspace file does not make it that file, so the opener asks the daemon.
		expect(onFileOpen).toHaveBeenCalledWith("/Users/me/project/frontend/src/App.tsx", 42);
		expect(openExternal).not.toHaveBeenCalled();
		openExternal.mockRestore();
	});

	it("does not nest a file-path button inside a markdown file link", () => {
		renderWithLinkHandler(
			"See [`frontend/src/App.tsx`](frontend/src/App.tsx).",
			vi.fn(),
			["frontend/src/App.tsx"],
			vi.fn(),
		);

		const link = screen.getByRole("link", { name: "frontend/src/App.tsx" });
		expect(link.querySelector("button")).toBeNull();
	});

	it("does not swap an absolute link or inline path for a same-named workspace file", async () => {
		const onFileOpen = vi.fn();
		renderWithLinkHandler(
			"See [the readme](/other-repo/README.md) and `/other-repo/README.md:3`.",
			vi.fn(),
			["README.md"],
			onFileOpen,
		);

		await userEvent.click(screen.getByRole("link", { name: "the readme" }));
		await userEvent.click(screen.getByRole("button", { name: "Open README.md in Files" }));

		expect(onFileOpen).toHaveBeenNthCalledWith(1, "/other-repo/README.md");
		expect(onFileOpen).toHaveBeenNthCalledWith(2, "/other-repo/README.md", 3);
	});

	it("opens a top-level file link or inline path with a line suffix in Files", async () => {
		const onFileOpen = vi.fn();
		renderWithLinkHandler(
			"See [README.md:5](README.md:5) and `main.go:42:3`.",
			vi.fn(),
			["README.md", "main.go"],
			onFileOpen,
		);

		await userEvent.click(screen.getByRole("link", { name: "README.md:5" }));
		await userEvent.click(screen.getByRole("button", { name: "Open main.go in Files" }));

		expect(onFileOpen).toHaveBeenNthCalledWith(1, "README.md", 5);
		expect(onFileOpen).toHaveBeenNthCalledWith(2, "main.go", 42);
	});

	it("opens an HTML file link with a line in Files instead of the Browser", async () => {
		const onFileOpen = vi.fn();
		const onLinkOpen = vi.fn();
		renderWithLinkHandler("See [index.html:5](index.html:5).", onLinkOpen, ["index.html"], onFileOpen);

		await userEvent.click(screen.getByRole("link", { name: "index.html:5" }));

		expect(onFileOpen).toHaveBeenCalledExactlyOnceWith("index.html", 5);
		expect(onLinkOpen).not.toHaveBeenCalled();
	});

	it("routes HTML links by their file location while preserving the preview query", async () => {
		const onFileOpen = vi.fn();
		const onLinkOpen = vi.fn();
		renderWithLinkHandler(
			"[preview](docs/index.html?server=http://localhost:3000) and [source](docs/index.html?time=12:30#L5)",
			onLinkOpen,
			["docs/index.html"],
			onFileOpen,
		);

		await userEvent.click(screen.getByRole("link", { name: "preview" }));
		await userEvent.click(screen.getByRole("link", { name: "source" }));

		expect(onLinkOpen).toHaveBeenCalledExactlyOnceWith("docs/index.html?server=http://localhost:3000");
		expect(onFileOpen).toHaveBeenCalledExactlyOnceWith("docs/index.html", 5);
	});

	it("opens an explicit relative file link before the workspace catalog catches up", async () => {
		const onFileOpen = vi.fn();
		const onLinkOpen = vi.fn();
		renderWithLinkHandler(
			"See [the new file](src/generated/new-file.ts#L8), [NEW.md:5](NEW.md:5), and [notes](./notes.foo:5).",
			onLinkOpen,
			[],
			onFileOpen,
		);

		await userEvent.click(screen.getByRole("link", { name: "the new file" }));
		await userEvent.click(screen.getByRole("link", { name: "NEW.md:5" }));
		await userEvent.click(screen.getByRole("link", { name: "notes" }));

		expect(onFileOpen).toHaveBeenNthCalledWith(1, "src/generated/new-file.ts", 8);
		expect(onFileOpen).toHaveBeenNthCalledWith(2, "NEW.md", 5);
		expect(onFileOpen).toHaveBeenNthCalledWith(3, "notes.foo", 5);
		expect(onLinkOpen).not.toHaveBeenCalled();
	});

	it("escapes raw HTML instead of rendering it", () => {
		// Agent output is only as trustworthy as the files it just read, so an
		// <img onerror> in a README must never become a live element.
		render(<ChatMarkdown text={'before <img src=x onerror="alert(1)"> after'} />);
		expect(document.querySelector("img")).toBeNull();
		expect(document.body.textContent).toContain("onerror");
	});

	it("marks external links to open outside the app", () => {
		render(<ChatMarkdown text={"see [the issue](https://example.com/i/1)"} />);
		const link = screen.getByRole("link", { name: "the issue" });
		expect(link).toHaveAttribute("href", "https://example.com/i/1");
		expect(link).toHaveAttribute("target", "_blank");
		expect(link).toHaveClass("text-markdown-link", "hover:text-markdown-link-hover");
		// Without noreferrer the opened page gets a handle on the renderer.
		expect(link.getAttribute("rel")).toContain("noreferrer");
	});

	it("routes a plain web-link click to the AO Browser handler", async () => {
		const user = userEvent.setup();
		const onLinkOpen = vi.fn();
		const openExternal = vi.spyOn(aoBridge.app, "openExternal").mockResolvedValue(undefined);
		renderWithLinkHandler("see [the issue](https://example.com/i/1)", onLinkOpen);

		await user.click(screen.getByRole("link", { name: "the issue" }));

		expect(onLinkOpen).toHaveBeenCalledWith("https://example.com/i/1");
		expect(openExternal).not.toHaveBeenCalled();
		openExternal.mockRestore();
	});

	it.each([
		"http://localhost:5173",
		"http://127.0.0.1:5173",
		"http://[::1]:5173",
		"http://0.0.0.0:5173",
		"http://127.0.0.2:5173",
	])("does not open a remote host-local preview on the client: %s", (href) => {
		const onLinkOpen = vi.fn();
		const openExternal = vi.spyOn(aoBridge.app, "openExternal").mockResolvedValue(undefined);
		render(<ChatLinkProvider onLinkOpen={onLinkOpen} remoteHost><ChatMarkdown text={`[preview](${href})`} /></ChatLinkProvider>);

		const preview = screen.getByText("preview");
		expect(preview.closest("a")).toBeNull();
		expect(preview.closest("[title]")).toHaveAttribute("title", expect.stringContaining("remote host"));
		fireEvent.click(preview);
		fireEvent.click(preview, { altKey: true });
		fireEvent.contextMenu(preview);
		expect(onLinkOpen).not.toHaveBeenCalled();
		expect(openExternal).not.toHaveBeenCalled();
		openExternal.mockRestore();
	});

	it("opens a remote host-local link only in the Browser when the host shares its localhost", async () => {
		const onLinkOpen = vi.fn();
		const openExternal = vi.spyOn(aoBridge.app, "openExternal").mockResolvedValue(undefined);
		const writeText = vi.spyOn(aoBridge.clipboard, "writeText").mockResolvedValue(undefined);
		render(<ChatLinkProvider onLinkOpen={onLinkOpen} remoteHost hostLocalLinks sessionLinkHostId="box-a"><ChatMarkdown text="[preview](http://localhost:5173/app)" /></ChatLinkProvider>);
		const link = screen.getByRole("link", { name: "preview" });
		fireEvent.click(link);
		fireEvent.click(link, { metaKey: true });
		fireEvent(link, new MouseEvent("auxclick", { button: 1, bubbles: true, cancelable: true }));
		expect(onLinkOpen.mock.calls).toEqual([["http://localhost:5173/app"], ["http://localhost:5173/app"], ["http://localhost:5173/app"]]);

		fireEvent.contextMenu(link);
		await userEvent.click(await screen.findByRole("menuitem", { name: "Copy link" }));
		expect(writeText).toHaveBeenCalledWith("http://localhost:5173/app");
		expect(screen.queryByRole("menuitem", { name: "Open in external browser" })).not.toBeInTheDocument();
		expect(openExternal).not.toHaveBeenCalled();
		writeText.mockRestore();
		openExternal.mockRestore();
	});

	it("scopes a session preview to the chat source", async () => {
		sessionPreview.mockClear();
		const onSessionLinkOpen = vi.fn();
		render(
			<ChatLinkProvider
				onSessionLinkOpen={onSessionLinkOpen}
				sessionLinkHostId="box-a"
			>
				<ChatMarkdown text="[Worker](ao://sessions/project/session)" />
			</ChatLinkProvider>,
		);

		fireEvent.pointerOver(screen.getByRole("link"), { pointerType: "mouse" });
		await waitFor(() => expect(screen.getByTestId("session-link-preview")).toBeInTheDocument());
		expect(sessionPreview).toHaveBeenCalledWith({
			href: "ao://sessions/project/session",
			sourceHostId: "box-a",
			sourceKind: undefined,
			onOpen: expect.any(Function),
		});

		// The card opens the session through the same handler as the link click.
		(sessionPreview.mock.calls.at(-1)![0] as { onOpen: () => void }).onOpen();
		expect(onSessionLinkOpen).toHaveBeenCalledExactlyOnceWith("ao://sessions/project/session");
	});

	it("offers no preview of an image on the remote host itself, however its address is written", () => {
		const { container } = render(<ChatLinkProvider onLinkOpen={vi.fn()} remoteHost>
			<ChatMarkdown text={"![one](http://127.0.0.1:3001/a.png) ![two](//localhost:3001/a.png) ![three](http:127.0.0.1:3001/a.png)"} />
		</ChatLinkProvider>);
		for (const name of ["one", "two", "three"]) {
			expect(screen.getByText(name)).toHaveAttribute("title", expect.stringContaining("remote host"));
		}
		expect(screen.queryByRole("button")).toBeNull();
		expect(container.querySelector("img")).toBeNull();
	});

	it("renders remote workspace paths as text while keeping external links working", async () => {
		const onLinkOpen = vi.fn();
		const openExternal = vi.spyOn(aoBridge.app, "openExternal").mockResolvedValue(undefined);
		render(<ChatLinkProvider onLinkOpen={onLinkOpen} remoteHost>
			<ChatMarkdown text="[report](reports/new-report.html) and [issue](https://example.com/i/1)" />
		</ChatLinkProvider>);

		const report = screen.getByText("report");
		expect(report.closest("a")).toBeNull();
		expect(report.closest("[title]")).toHaveAttribute("title", expect.stringContaining("remote host"));
		fireEvent.click(report);
		fireEvent.click(report, { metaKey: true });
		fireEvent.contextMenu(report);
		expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["Copy path"]);
		await userEvent.click(screen.getByRole("menuitem", { name: "Copy path" }));
		await userEvent.click(screen.getByRole("link", { name: "issue" }));
		expect(onLinkOpen).toHaveBeenCalledExactlyOnceWith("https://example.com/i/1");
		expect(openExternal).not.toHaveBeenCalled();
		openExternal.mockRestore();
	});

	it("opens remote source links in Files without opening the client browser", async () => {
		const onFileOpen = vi.fn();
		const onLinkOpen = vi.fn();
		render(<ChatLinkProvider onFileOpen={onFileOpen} onLinkOpen={onLinkOpen} remoteHost workspacePaths={["src/App.tsx", "reports/index.html"]}>
			<ChatMarkdown text="[source](src/App.tsx) and [new](src/new.ts#L8) and [preview](reports/index.html)" />
		</ChatLinkProvider>);

		await userEvent.click(screen.getByRole("link", { name: "source" }));
		await userEvent.click(screen.getByRole("link", { name: "new" }));
		expect(onFileOpen).toHaveBeenNthCalledWith(1, "src/App.tsx");
		expect(onFileOpen).toHaveBeenNthCalledWith(2, "src/new.ts", 8);
		expect(screen.getByText("preview").closest("a")).toBeNull();
		expect(onLinkOpen).not.toHaveBeenCalled();
	});

	it("blocks remote host-local links inside Mermaid diagrams", async () => {
		vi.mocked(renderMermaidDiagram).mockResolvedValueOnce('<svg xmlns="http://www.w3.org/2000/svg"><a href="http://localhost:5173"><text>preview</text></a></svg>');
		const onLinkOpen = vi.fn();
		const openExternal = vi.spyOn(aoBridge.app, "openExternal").mockResolvedValue(undefined);
		render(<ChatLinkProvider onLinkOpen={onLinkOpen} remoteHost>
			<ChatMarkdown text={'```mermaid\ngraph LR\n  A-->B\n```'} />
		</ChatLinkProvider>);

		const preview = await screen.findByText("preview");
		fireEvent.click(preview);
		fireEvent.click(preview, { altKey: true });
		fireEvent(preview, new MouseEvent("auxclick", { button: 1, bubbles: true, cancelable: true }));
		fireEvent.contextMenu(preview);
		expect(onLinkOpen).not.toHaveBeenCalled();
		expect(openExternal).not.toHaveBeenCalled();
		openExternal.mockRestore();
	});

	it("does not load a remote host-local markdown image from the client", () => {
		render(<ChatLinkProvider remoteHost><ChatMarkdown text="![remote screenshot](http://localhost:5173/screenshot.png)" /></ChatLinkProvider>);
		expect(screen.queryByRole("img", { name: "remote screenshot" })).not.toBeInTheDocument();
		expect(screen.getByText("remote screenshot")).toHaveAttribute("title", expect.stringContaining("remote host"));
	});

	it("routes workspace file clicks to the AO Browser handler", async () => {
		const user = userEvent.setup();
		const onLinkOpen = vi.fn();
		const openExternal = vi.spyOn(aoBridge.app, "openExternal").mockResolvedValue(undefined);
		renderWithLinkHandler("see [test-ui-2.html](test-ui-2.html)", onLinkOpen, ["test-ui-2.html"]);

		await user.click(screen.getByRole("link", { name: "test-ui-2.html" }));

		expect(onLinkOpen).toHaveBeenCalledWith("test-ui-2.html");
		expect(openExternal).not.toHaveBeenCalled();
		openExternal.mockRestore();
	});

	it("routes a newly reported local file through AO even before Files has indexed it", async () => {
		const user = userEvent.setup();
		const onLinkOpen = vi.fn();
		const openExternal = vi.spyOn(aoBridge.app, "openExternal").mockResolvedValue(undefined);
		renderWithLinkHandler("see [new report](reports/new-report.html)", onLinkOpen);

		await user.click(screen.getByRole("link", { name: "new report" }));

		expect(onLinkOpen).toHaveBeenCalledWith("reports/new-report.html");
		expect(openExternal).not.toHaveBeenCalled();
	});

	it("keeps the absolute Windows path when opening an HTML link in Files", async () => {
		const user = userEvent.setup();
		const onLinkOpen = vi.fn();
		const onFileOpen = vi.fn();
		renderWithLinkHandler(
			"see [final report](C:\\worktree\\reports\\final.html)",
			onLinkOpen,
			["reports/final.html"],
			onFileOpen,
		);
		const link = screen.getByRole("link", { name: "final report" });

		fireEvent.contextMenu(link);
		await user.click(await screen.findByRole("menuitem", { name: "Open in Orchestrator" }));

		expect(onFileOpen).toHaveBeenCalledWith("C:/worktree/reports/final.html");
		expect(onLinkOpen).not.toHaveBeenCalled();
	});

	it.each([
		"ao://sessions/project/session",
		"[Open session](ao://sessions/project/session)",
	])("renders and activates a canonical session link: %s", async (text) => {
		const onSessionLinkOpen = vi.fn();
		renderWithSessionLinkHandler(text, onSessionLinkOpen);
		const link = screen.getByRole("link");
		expect(link).toHaveAttribute("href", "ao://sessions/project/session");
		await userEvent.setup().click(link);
		expect(onSessionLinkOpen).toHaveBeenCalledWith("ao://sessions/project/session");
	});

	it("opens a session's web link in the app, naming its machine or Cloud when this chat does not list it", async () => {
		const url = "https://orchestrator.inc/open/session/project/session?host=h_1";
		const otherHost = "https://orchestrator.inc/open/session/project/session?host=h_2";
		const cloud = "https://orchestrator.inc/open/session/prj_1/ses_1?host=cloud&org=org_1";
		linkSource.workspaces = [{ id: "project", sessions: [{ id: "session", url }] }];
		const onSessionLinkOpen = vi.fn();
		renderWithSessionLinkHandler(`${url} and ${otherHost} and ${cloud}`, onSessionLinkOpen);
		const [own, other, inCloud] = screen.getAllByRole("link");
		expect(own).toHaveAttribute("href", url);
		sessionPreview.mockClear();
		fireEvent.pointerOver(own, { pointerType: "mouse" });
		await waitFor(() => expect(sessionPreview).toHaveBeenCalledWith(expect.objectContaining({ href: "ao://sessions/project/session" })));
		await userEvent.setup().click(own);
		expect(onSessionLinkOpen).toHaveBeenCalledExactlyOnceWith("ao://sessions/project/session");
		const openExternal = vi.spyOn(aoBridge.app, "openExternal").mockResolvedValue(undefined);
		fireEvent.click(own, { metaKey: true });
		await waitFor(() => expect(openExternal).toHaveBeenCalledWith(url));
		await userEvent.setup().click(other);
		expect(onSessionLinkOpen).toHaveBeenLastCalledWith("ao://sessions/project/session?host=h_2");
		await userEvent.setup().click(inCloud);
		expect(onSessionLinkOpen).toHaveBeenLastCalledWith("ao://sessions/prj_1/ses_1?host=cloud");
		expect(openExternal).toHaveBeenCalledOnce();
		openExternal.mockRestore();
	});

	it("opens a listed session's web link by its machine while its source is not ready", async () => {
		const url = "https://orchestrator.inc/open/session/project/session?host=h_1";
		linkSource.workspaces = [{ id: "project", sessions: [{ id: "session", url }] }];
		linkSource.ready = false;
		const onSessionLinkOpen = vi.fn();
		renderWithSessionLinkHandler(url, onSessionLinkOpen);
		const openExternal = vi.spyOn(aoBridge.app, "openExternal").mockResolvedValue(undefined);
		await userEvent.setup().click(screen.getByRole("link"));
		expect(onSessionLinkOpen).toHaveBeenCalledExactlyOnceWith("ao://sessions/project/session?host=h_1");
		expect(openExternal).not.toHaveBeenCalled();
		openExternal.mockRestore();
	});

	describe("a pull request link", () => {
		const prUrl = "https://github.com/org/repo/pull/7";
		const renderPRLink = (onPullRequestOpen: (url: string) => boolean, onLinkOpen = vi.fn()) => {
			renderWithQueries(
				<ChatLinkProvider onLinkOpen={onLinkOpen} onPullRequestOpen={onPullRequestOpen}>
					<ChatMarkdown text={`[the PR](${prUrl})`} />
				</ChatLinkProvider>,
			);
			return { link: screen.getByRole("link"), onLinkOpen };
		};

		it("opens in the PR view of the session that owns it", async () => {
			const onPullRequestOpen = vi.fn(() => true);
			const { link, onLinkOpen } = renderPRLink(onPullRequestOpen);
			await userEvent.setup().click(link);
			expect(onPullRequestOpen).toHaveBeenCalledExactlyOnceWith(prUrl);
			expect(onLinkOpen).not.toHaveBeenCalled();
		});

		it("opens in the Browser when no session owns it", async () => {
			const onPullRequestOpen = vi.fn(() => false);
			const { link, onLinkOpen } = renderPRLink(onPullRequestOpen);
			await userEvent.setup().click(link);
			expect(onPullRequestOpen).toHaveBeenCalledExactlyOnceWith(prUrl);
			expect(onLinkOpen).toHaveBeenCalledExactlyOnceWith(prUrl);
		});

		it("leaves a modified click to the system browser", () => {
			const openExternal = vi.spyOn(aoBridge.app, "openExternal").mockResolvedValue(undefined);
			const onPullRequestOpen = vi.fn(() => true);
			const { link, onLinkOpen } = renderPRLink(onPullRequestOpen);
			fireEvent.click(link, { metaKey: true });
			expect(onPullRequestOpen).not.toHaveBeenCalled();
			expect(onLinkOpen).not.toHaveBeenCalled();
			expect(openExternal).toHaveBeenCalledWith(prUrl);
		});
	});

	it("shows the worker name and hover card for an inline session ID", async () => {
		linkSource.workspaces = [{ id: "project", sessions: [{ id: "worker-94", title: "Trace session sharing" }] }];
		const open = vi.fn();
		renderWithSessionLinkHandler("I've asked `worker-94` to start. `worker-999` is unknown.", open);
		const link = screen.getByRole("link", { name: "Trace session sharing" });
		expect(link).toHaveAttribute("href", "ao://sessions/project/worker-94");
		expect(screen.getByText("worker-999").tagName).toBe("CODE");
		fireEvent.pointerOver(link, { pointerType: "mouse" });
		await screen.findByTestId("session-link-preview");
		await userEvent.click(link);
		expect(open).toHaveBeenCalledWith("ao://sessions/project/worker-94");
	});

	it("marks a session's chip with its agent's logo, and Orchestrator's while the session is unknown", () => {
		linkSource.workspaces = [{ id: "project", sessions: [{ id: "worker-94", title: "Trace session sharing", provider: "codex" }] }];
		renderWithSessionLinkHandler("Ask [the worker](ao://sessions/project/worker-94) or [another](ao://sessions/project/worker-999).", vi.fn());
		const [known, unknown] = screen.getAllByRole("link");
		expect(known).toHaveAttribute("data-chat-chip", "");
		expect(known).toHaveTextContent(/^the worker$/);
		// Orchestrator's mascot is the fallback, not the mark of a session the chat knows.
		// The agent's logo, not Orchestrator's mascot, which stays the fallback.
		const mark = (link: HTMLElement) => link.querySelector("img")?.getAttribute("src");
		expect(mark(known)).toBeTruthy();
		expect(mark(unknown)).toBeTruthy();
		expect(mark(known)).not.toBe(mark(unknown));
	});

	it("draws an orchestrator's chip with its bot's mascot and name, and with its agent's logo outside V2", () => {
		const identity = { name: "Nova", color: "teal", nameSet: true, setUp: true };
		const sessions = [{ id: "docs-orchestrator", title: "Docs orchestrator", provider: "codex" }, { id: "docs-1", title: "Fix links", provider: "codex" }];
		const text = "ao://sessions/docs/docs-orchestrator and [the lead](ao://sessions/docs/docs-orchestrator) and ao://sessions/docs/docs-1";
		for (const [cloudOrchestratorMode, name] of [["v2", "Nova"], ["v1", "Docs orchestrator"]]) {
			linkSource.workspaces = [{ id: "docs", identity, cloudOrchestratorMode, sessions }];
			const view = renderWithQueries(<ChatLinkProvider onSessionLinkOpen={vi.fn()}><ChatMarkdown text={text} /><UserMarkdown text="Ask ao://sessions/docs/docs-orchestrator" /></ChatLinkProvider>);
			const [bare, worded, worker, sent] = screen.getAllByRole("link");
			const mascot = (link?: HTMLElement) => Boolean(link?.querySelector("[data-figure]"));
			expect([bare, worded, worker, sent].map(mascot)).toEqual(name === "Nova" ? [true, true, false, true] : [false, false, false, false]);
			expect(bare!.querySelector("[data-chip-label]")).toHaveTextContent(name!);
			expect(sent!.querySelector("[data-chip-label]")).toHaveTextContent(name!);
			expect(worded).toHaveTextContent(/^the lead$/);
			view.unmount();
		}
	});

	it("chips a place in the app with its name, or the link's own words", async () => {
		linkSource.workspaces = [{ id: "docs", name: "Docs site", sessions: [] }];
		const onOpen = vi.fn();
		renderWithSessionLinkHandler([
			"ao://settings/remote-hosts", "ao://settings/nowhere", "ao://artifacts", "ao://automations", "ao://projects/docs", "ao://projects/docs/settings/scripts", "ao://projects/gone/settings", "[your connectors](ao://settings/connectors)",
		].join(" and "), onOpen);
		const links = screen.getAllByRole("link");
		for (const link of links) expect(link).toHaveAttribute("data-link-chip", "");
		expect(links.slice(0, -1).map((link) => link.querySelector("[data-chip-label]")?.textContent)).toEqual([
			"Settings › Remote hosts", "Settings", "Artifacts", "Automations", "Docs site", "Docs site › Settings › Scripts", "Project settings",
		]);
		expect(links.at(-1)).toHaveTextContent(/^your connectors$/);
		await userEvent.click(links[0]!);
		expect(onOpen).toHaveBeenCalledWith("ao://settings/remote-hosts");
	});

	it("names an inline session ID while streaming, as once settled", () => {
		linkSource.workspaces = [{ id: "project", sessions: [{ id: "worker-94", title: "Trace session sharing" }] }];
		renderWithQueries(<ChatLinkProvider onSessionLinkOpen={vi.fn()}><ChatMarkdown streaming text="Ask `worker-94` now." /></ChatLinkProvider>);
		expect(screen.getByRole("link", { name: "Trace session sharing" })).toHaveAttribute("href", "ao://sessions/project/worker-94");
	});

	it("updates a late or renamed session title and skips rendering the link on unrelated refreshes", () => {
		const message = <ChatMarkdown text="Ask `worker-94`." />;
		const open = vi.fn();
		const chat = () => <ChatLinkProvider onSessionLinkOpen={open}>{message}</ChatLinkProvider>;
		const view = renderWithQueries(chat());
		expect(screen.getByText("worker-94").tagName).toBe("CODE");
		const refresh = (title: string) => {
			linkSource.workspaces = [{ id: "project", sessions: [{ id: "worker-94", title }] }];
			view.rerender(chat());
		};
		const renderLink = vi.spyOn(appLinks, "AppLink");
		try {
			refresh("Trace session sharing");
			expect(screen.getByRole("link")).toHaveTextContent("Trace session sharing");
			const renders = renderLink.mock.calls.length;
			expect(renders).toBeGreaterThan(0);
			refresh("Trace session sharing");
			expect(renderLink).toHaveBeenCalledTimes(renders);
			refresh("Review sharing");
			expect(screen.getByRole("link")).toHaveTextContent("Review sharing");
		} finally {
			renderLink.mockRestore();
		}
	});

	it("quotes a selection inside a session title using the original worker token", () => {
		linkSource.workspaces = [{ id: "project", sessions: [{ id: "worker-94", title: "Trace session sharing" }] }];
		const source = "Ask `worker-94` for an update.";
		const { container } = renderWithSessionLinkHandler(source, vi.fn());
		const label = screen.getByText("Trace session sharing").firstChild!;
		const range = document.createRange();
		range.setStart(label, 6);
		range.setEnd(label, 13);
		const quote = captureExcerptSnapshot(container, range, source);
		expect(quote.text).toBe("session");
		expect(quote.snapshot.rawText).toBe("`worker-94`");
	});

	it("requires an explicit session link in safe-origin content", () => {
		linkSource.workspaces = [{ id: "project", sessions: [{ id: "worker-94", title: "Trace session sharing" }] }];
		renderWithQueries(<ChatLinkProvider onSessionLinkOpen={vi.fn()}>
			<ChatMarkdown safeOrigin text="See `worker-94` or [open worker](ao://sessions/project/worker-94)." />
		</ChatLinkProvider>);
		expect(screen.getByText("worker-94").tagName).toBe("CODE");
		expect(screen.getAllByRole("link")).toHaveLength(1);
		expect(screen.getByRole("link", { name: "open worker" })).toHaveAttribute("href", "ao://sessions/project/worker-94");
	});

	it("keeps an inline session ID as code when two projects claim it", () => {
		linkSource.workspaces = ["first", "second"].map((id) => ({ id, sessions: [{ id: "worker-1", title: id }] }));
		renderWithSessionLinkHandler("`worker-1`", vi.fn());
		expect(screen.queryByRole("link")).toBeNull();
		expect(screen.getByText("worker-1").tagName).toBe("CODE");
	});

	it("keeps a web link clickable without fetching its icon or preview when link previews are off", () => {
		const { container } = renderWithQueries(<><ChatMarkdown linkPreviews={false} text="[details](https://example.com/run)" /><ChatMarkdown text="[site](https://example.com/)" /></>);
		const link = screen.getByRole("link", { name: "details" });
		expect(link).toHaveAttribute("href", "https://example.com/run");
		expect(link.querySelector("[data-link-favicon]")).toBeNull();
		// No hover preview either, so nothing is preloaded or fetched on hover or focus.
		expect(link).not.toHaveAttribute("data-slot", "hover-card-trigger");
		expect(screen.getByRole("link", { name: "site" })).toHaveAttribute("data-slot", "hover-card-trigger");
		expect(container.querySelectorAll("[data-link-favicon]")).toHaveLength(1);
	});

	it.each([
		["the full migration guide for context isolation and sandboxed preloads", "https://example.com/x", "\nhttps://example.com/x"],
		["the pull request that fixes the crash when a window closes early", "https://github.com/o/r/pull/12", ""],
		["the worker that is fixing the broken links in the CLI guide", "ao://sessions/project/worker-1", ""],
		["the plan for moving every setting into one page", "ao://sessions/project/worker-1/artifacts/plan.md", ""],
		["the page where you connect GitHub, Slack and other tools", "ao://settings/connectors", ""],
	])("keeps the words a bot's chip may cut off in its tooltip: %s", (words, href, address) => {
		renderWithQueries(<BubbleReplies.Provider value><ChatMarkdown text={`[${words}](${href})`} /></BubbleReplies.Provider>);
		const link = screen.getByRole("link");
		expect(link).toHaveAttribute("data-link-chip", "");
		expect(link).toHaveAttribute("title", `${words}${address}`);
	});

	it("links only pull requests and in-app links in safe-origin text", () => {
		renderWithQueries(<ChatMarkdown safeOrigin text={"PR https://github.com/o/r/pull/12, [the fix](https://github.com/o/r/pull/13), [https://github.com/login](https://github.com/o/r/pull/14). Not https://example.com/x, [a login](https://github.com/login), https://github.com/o/r/commit/3f2a91c or [pull](https://github.com.evil.example/o/r/pull/15)."} />);
		expect(screen.getAllByRole("link").map((link) => [link.textContent, link.getAttribute("href")])).toEqual([
			["#12", "https://github.com/o/r/pull/12"],
			["the fix", "https://github.com/o/r/pull/13"],
			["o/r#14", "https://github.com/o/r/pull/14"],
		]);
	});

	it.each([
		["[**bold** and `a > b`](https://example.com/x)", true, false],
		["[**the full migration guide** for context isolation and `sandboxed` preloads](https://example.com/x)", true, false],
		["[**bold** and `a > b`](ao://sessions/project/worker-1)", true, true],
		["[**the worker** that is fixing the broken links in the `CLI` guide](ao://sessions/project/worker-1)", true, false],
	])("draws a formatted link the same while streaming as once settled: %s", (text, botChip, chip) => {
		for (const streaming of [true, false]) {
			for (const bubbles of [true, false]) {
				const view = renderWithQueries(<BubbleReplies.Provider value={bubbles}><ChatMarkdown streaming={streaming} text={text} /></BubbleReplies.Provider>);
				expect(screen.getByRole("link").hasAttribute("data-link-chip")).toBe(bubbles ? botChip : chip);
				view.unmount();
			}
		}
	});

	it("keeps a web link's icon in one unbreakable unit that adds no text to the link", () => {
		renderWithQueries(<ChatMarkdown text="take a look at https://auth.orchestrator.inc/" />);
		const link = screen.getByRole("link", { name: "https://auth.orchestrator.inc/" });
		const favicon = link.querySelector("[data-link-favicon]")!;
		expect(favicon).toHaveClass("whitespace-nowrap");
		expect(favicon).toHaveAttribute("aria-hidden", "true");
		expect(favicon.firstElementChild).toHaveClass("inline-flex");
		expect(link.textContent).toBe("https://auth.orchestrator.inc/");
	});

	it("opens links while streaming, as once settled", async () => {
		const onSessionLinkOpen = vi.fn();
		const onLinkOpen = vi.fn();
		const { container } = renderWithQueries(<ChatLinkProvider onSessionLinkOpen={onSessionLinkOpen} onLinkOpen={onLinkOpen}><ChatMarkdown streaming text="[open](ao://sessions/project/session), ao://sessions/project/other and [site](https://example.com)" /></ChatLinkProvider>);
		expect(screen.getByRole("link", { name: "site" })).toHaveAttribute("href", "https://example.com");
		expect(container.querySelector("[data-link-favicon]")).toBeInTheDocument();
		expect(screen.getByRole("link", { name: "ao://sessions/project/other" })).toHaveAttribute("href", "ao://sessions/project/other");
		const user = userEvent.setup();
		await user.click(screen.getByRole("link", { name: "open" }));
		expect(onSessionLinkOpen).toHaveBeenCalledWith("ao://sessions/project/session");
		await user.click(screen.getByRole("link", { name: "site" }));
		expect(onLinkOpen).toHaveBeenCalledWith("https://example.com");
	});

	it("shows a finished image while streaming and still escapes raw HTML", () => {
		const { unmount } = render(<ChatMarkdown streaming text={"Chart:\n\n![the chart](charts/chart.png)\n\nmore"} />);
		expect(screen.getByRole("img", { name: "the chart" })).toHaveAttribute("src", "charts/chart.png");
		unmount();
		const badge = render(<ChatMarkdown streaming text={"[![CI](badges/ci.svg)](https://ci.example.com) done"} />);
		expect(screen.getByRole("img", { name: "CI" }).closest("a")).toHaveAttribute("href", "https://ci.example.com");
		expect(badge.container.querySelector("[data-link-favicon]")).toBeNull();
		badge.unmount();
		const linked = (container: HTMLElement) => [...container.querySelectorAll("a")].map((link) => ({
			href: link.getAttribute("href"),
			text: link.textContent,
			images: [...link.querySelectorAll("img")].map((image) => `${image.getAttribute("alt")} ${image.getAttribute("src")}`),
			favicon: Boolean(link.querySelector("[data-link-favicon]")),
		}));
		for (const text of ["[![CI](badges/ci.svg) build **passing**](https://ci.example.com) done", "[*![Docs](badges/d.svg)* the docs](https://docs.example.com)"]) {
			const streamed = render(<ChatMarkdown streaming text={text} />);
			const settled = render(<ChatMarkdown text={text} />);
			expect(linked(streamed.container)).toEqual(linked(settled.container));
			expect(linked(streamed.container)[0]!.images).toHaveLength(1);
			streamed.unmount();
			settled.unmount();
		}
		render(<ChatMarkdown streaming text={'before <img src=x onerror="alert(1)"> after'} />);
		expect(document.querySelector("img")).toBeNull();
	});

	it("opens inline-code file paths while streaming and keeps code inside a link plain", async () => {
		const onFileOpen = vi.fn();
		const text = "Open `backend/service.go:42` or [`backend/service.go`](https://example.com/s) now";
		const { container } = render(<ChatLinkProvider onLinkOpen={vi.fn()} onFileOpen={onFileOpen} workspacePaths={["backend/service.go"]}><ChatMarkdown streaming text={text} /></ChatLinkProvider>);
		expect(screen.getAllByRole("button", { name: /in Files$/ })).toHaveLength(1);
		await userEvent.click(screen.getByRole("button", { name: "Open backend/service.go in Files" }));
		expect(onFileOpen).toHaveBeenCalledWith("backend/service.go", 42);
		expect(renderedFindBlocks(container).map((block) => block.text)).toEqual(findBlocks(text, true));
	});

	it.each([
		["`worker-1/plan.md`", "ao://sessions/project/worker-1/artifacts/plan.md"],
		["`/tmp/ao/artifacts/worker-1/plans/q3.md`", "ao://sessions/project/worker-1/artifacts/plans/q3.md"],
		["`worker-1/plans/my plan.md`", "ao://sessions/project/worker-1/artifacts/plans/my%20plan.md"],
		["`/tmp/ao data/artifacts/worker-1/plans/my plan.md`", "ao://sessions/project/worker-1/artifacts/plans/my%20plan.md"],
	])("links inline code naming a listed session artifact: %s", async (text, href) => {
		linkSource.workspaces = [{ id: "project", sessions: [{ id: "worker-1", artifactFiles: [{ path: "plan.md" }, { path: "plans/q3.md" }, { path: "plans/my plan.md" }] }] }];
		const onSessionLinkOpen = vi.fn();
		renderWithSessionLinkHandler(text, onSessionLinkOpen);
		const link = screen.getByRole("link");
		expect(link).toHaveAttribute("href", href);
		await userEvent.setup().click(link);
		expect(onSessionLinkOpen).toHaveBeenCalledWith(href);
	});

	it("chips a listed artifact's path by the file's name, and keeps a link's own words", () => {
		linkSource.workspaces = [{ id: "project", sessions: [{ id: "worker-1", artifactFiles: [{ path: "plans/q3.md" }] }] }];
		renderWithSessionLinkHandler("Guide: `/tmp/ao/artifacts/worker-1/plans/q3.md`, and [the plan](/tmp/ao/artifacts/worker-1/plans/q3.md).", vi.fn());
		const [bare, worded] = screen.getAllByRole("link");
		expect(bare).toHaveAttribute("data-chat-chip", "");
		expect(bare.querySelector("[data-chip-label]")).toHaveTextContent(/^q3\.md$/);
		expect(worded).toHaveAttribute("data-chat-chip", "");
		expect(worded).toHaveTextContent(/^the plan$/);
	});

	it("chips a bare artifact name its session lists, and leaves other names as code", () => {
		linkSource.workspaces = [{ id: "project", sessions: [{ id: "worker-1", artifactFiles: [{ path: "release-notes.md" }, { path: "a/dup.md" }, { path: "b/dup.md" }] }] }];
		renderWithQueries(
			<ChatLinkProvider sessionId="worker-1" onSessionLinkOpen={vi.fn()}>
				<ChatMarkdown text="Wrote `release-notes.md`, `dup.md` and `missing.md`." />
			</ChatLinkProvider>,
		);
		const link = screen.getByRole("link", { name: "release-notes.md" });
		expect(link).toHaveAttribute("data-chat-chip", "");
		expect(link).toHaveAttribute("href", "ao://sessions/project/worker-1/artifacts/release-notes.md");
		renderWithQueries(<ChatLinkProvider sessionId="worker-1" onSessionLinkOpen={vi.fn()}><ChatMarkdown text="See `release-notes.md:12`." /></ChatLinkProvider>);
		const atLine = screen.getByRole("link", { name: "release-notes.md:12" });
		expect(atLine).toHaveAttribute("href", "ao://sessions/project/worker-1/artifacts/release-notes.md");
		expect(atLine.querySelector("[data-chip-label]")).toHaveTextContent(/^release-notes\.md$/);
		atLine.remove();
		// Two artifacts of one name, or none: no guess, the name stays code.
		expect(screen.getAllByRole("link")).toHaveLength(1);
		expect(screen.getByText("dup.md").tagName).toBe("CODE");
		expect(screen.getByText("missing.md").tagName).toBe("CODE");
	});

	it("reads the workspace list for a file's name, never for dotted code", () => {
		const chat = (text: string) => renderWithQueries(<ChatLinkProvider sessionId="worker-1" onSessionLinkOpen={vi.fn()}><ChatMarkdown text={text} /></ChatLinkProvider>);
		linkSource.reads = 0;
		chat("`window.location`, `process.env`, `obj.prop` and `1.5`");
		expect(linkSource.reads).toBe(0);
		chat("`release-notes.md`");
		expect(linkSource.reads).toBeGreaterThan(0);
	});

	it("keeps an artifact link's own words even when they end in its file's name", () => {
		renderWithSessionLinkHandler("[Read plans/q3.md](/tmp/ao/artifacts/worker-9/q3.md) and [plans/q3.md](/tmp/ao/artifacts/worker-9/plans/q3.md)", vi.fn());
		const [worded, bare] = screen.getAllByRole("link");
		expect(worded).toHaveAttribute("data-chat-chip", "");
		expect(worded).toHaveTextContent(/^Read plans\/q3\.md$/);
		expect(bare.querySelector("[data-chip-label]")).toHaveTextContent(/^q3\.md$/);
		cleanup();
		// A written path whose link is already its in-app route still reads as the file's name.
		renderWithSessionLinkHandler("[/tmp/ao/artifacts/worker-1/plans/q3.md](ao://sessions/project/worker-1/artifacts/plans/q3.md)", vi.fn());
		expect(screen.getByRole("link").querySelector("[data-chip-label]")).toHaveTextContent(/^q3\.md$/);
	});

	it("names a listed artifact by its file when its link's words are its full path, written plain or as code", () => {
		linkSource.workspaces = [{ id: "project", sessions: [{ id: "worker-1", artifactFiles: [{ path: "plans/q3.md" }] }] }];
		renderWithSessionLinkHandler("[/tmp/ao/artifacts/worker-1/plans/q3.md](/tmp/ao/artifacts/worker-1/plans/q3.md), [`/tmp/ao/artifacts/worker-1/plans/q3.md`](/tmp/ao/artifacts/worker-1/plans/q3.md) and [`/tmp/ao/artifacts/worker-9/q3.md`](/tmp/ao/artifacts/worker-9/q3.md)", vi.fn());
		const links = screen.getAllByRole("link");
		expect(links).toHaveLength(3);
		expect(links[0]).toHaveAttribute("href", "ao://sessions/project/worker-1/artifacts/plans/q3.md");
		for (const link of links) {
			expect(link).toHaveAttribute("data-chat-chip", "");
			expect(link.querySelector("[data-chip-label]")).toHaveTextContent(/^q3\.md$/);
		}
		cleanup();
		// Words of its own stay, as code or not.
		renderWithSessionLinkHandler("[Read `plans/q3.md`](/tmp/ao/artifacts/worker-1/plans/q3.md)", vi.fn());
		expect(screen.getByRole("link")).toHaveTextContent(/^Read plans\/q3\.md$/);
	});

	it.each([
		["See https://example.com/docs then needle.", "https://example.com/docs", "example.com"],
		["See <https://example.com/caf\u00c9> then needle.", "https://example.com/caf\u00c9", "example.com"],
		["Read `/tmp/ao/artifacts/worker-1/plans/q3.md` then needle.", "/tmp/ao/artifacts/worker-1/plans/q3.md", "q3.md"],
		["Read [/tmp/ao/artifacts/worker-1/My Guide.md](</tmp/ao/artifacts/worker-1/My Guide.md>) then needle.", "/tmp/ao/artifacts/worker-1/My Guide.md", "My Guide.md"],
	])("keeps find offsets and quotes on a shortened chip's own source: %s", (source, written, label) => {
		linkSource.workspaces = [{ id: "project", sessions: [{ id: "worker-1", artifactFiles: [{ path: "plans/q3.md" }, { path: "My Guide.md" }] }] }];
		const { container } = renderWithQueries(<BubbleReplies.Provider value><ChatLinkProvider onSessionLinkOpen={vi.fn()}><ChatMarkdown text={source} /></ChatLinkProvider></BubbleReplies.Provider>);
		expect(container.querySelector("[data-chip-label]")).toHaveTextContent(label);
		expect(renderedFindBlocks(container).map((block) => block.text)).toEqual(findBlocks(source, true));
		const range = document.createRange();
		range.selectNodeContents(container.querySelector("[data-chip-text]")!);
		expect(captureExcerptSnapshot(container, range, source).snapshot.rawText).toBe(written);
	});

	it("never nests a session link inside a session chip whose words are code", () => {
		linkSource.workspaces = [{ id: "project", sessions: [{ id: "worker-1", title: "Audit usage" }] }];
		renderWithSessionLinkHandler("Ask [`worker-1`](ao://sessions/project/worker-1).", vi.fn());
		const links = screen.getAllByRole("link");
		expect(links).toHaveLength(1);
		expect(links[0]).toHaveAttribute("data-chat-chip", "");
		expect(links[0]!.querySelector("a")).toBeNull();
	});

	it("chips a link into an artifacts folder the session doesn't list, named by its file", () => {
		renderWithSessionLinkHandler("[/tmp/ao/artifacts/worker-9/notes.md](/tmp/ao/artifacts/worker-9/notes.md)", vi.fn());
		const link = screen.getByRole("link");
		expect(link).toHaveAttribute("data-chat-chip", "");
		expect(link.querySelector("[data-chip-label]")).toHaveTextContent(/^notes\.md$/);
	});

	it("offers path actions on an absolute artifact reference while preserving its artifact link", async () => {
		linkSource.workspaces = [{ id: "project", sessions: [{ id: "worker-1", artifactFiles: [{ path: "plan.md" }] }] }];
		const copy = vi.spyOn(aoBridge.clipboard, "writeText").mockResolvedValue(undefined);
		const open = vi.fn();
		renderWithSessionLinkHandler("`/tmp/ao/artifacts/worker-1/plan.md`", open);
		const link = screen.getByRole("link");
		await userEvent.click(link);
		expect(open).toHaveBeenCalledExactlyOnceWith("ao://sessions/project/worker-1/artifacts/plan.md");
		fireEvent.contextMenu(link);
		await userEvent.click(screen.getByRole("menuitem", { name: "Copy path" }));
		expect(copy).toHaveBeenCalledExactlyOnceWith("/tmp/ao/artifacts/worker-1/plan.md");
		copy.mockRestore();
	});

	it("opens a Markdown link to a listed artifact's file as that artifact, not as a workspace file", async () => {
		// A Cloud agent links the file it wrote under the worker's artifact
		// directory; the file view cannot read outside the checkout (422).
		linkSource.workspaces = [{ id: "project", sessions: [{ id: "worker-1", artifactFiles: [{ path: "conductor-migration-guide.md" }] }] }];
		const onSessionLinkOpen = vi.fn();
		const onFileOpen = vi.fn();
		renderWithQueries(<ChatLinkProvider onSessionLinkOpen={onSessionLinkOpen} onFileOpen={onFileOpen}>
			<ChatMarkdown text="See the [migration guide](/workspace/.ao/worker/artifacts/worker-1/conductor-migration-guide.md)." />
		</ChatLinkProvider>);
		const link = screen.getByRole("link", { name: "migration guide" });
		expect(link).toHaveAttribute("href", "ao://sessions/project/worker-1/artifacts/conductor-migration-guide.md");
		await userEvent.click(link);
		expect(onSessionLinkOpen).toHaveBeenCalledExactlyOnceWith("ao://sessions/project/worker-1/artifacts/conductor-migration-guide.md");
		expect(onFileOpen).not.toHaveBeenCalled();
	});

	it("opens a Markdown link to a listed artifact whose name Markdown percent-encodes", async () => {
		// Markdown percent-encodes a link's target, so a space or a non-ASCII
		// letter in the file name arrives as %20 or %C3%A9; the listed path is
		// the name as written.
		linkSource.workspaces = [{ id: "project", sessions: [{ id: "worker-1", artifactFiles: [{ path: "Migration Guide.md" }, { path: "notes/résumé.md" }] }] }];
		const onSessionLinkOpen = vi.fn();
		const onFileOpen = vi.fn();
		renderWithQueries(<ChatLinkProvider onSessionLinkOpen={onSessionLinkOpen} onFileOpen={onFileOpen}>
			<ChatMarkdown text="[guide](</workspace/.ao/worker/artifacts/worker-1/Migration Guide.md>) and [cv](/workspace/.ao/worker/artifacts/worker-1/notes/résumé.md)" />
		</ChatLinkProvider>);
		expect(screen.getByRole("link", { name: "guide" })).toHaveAttribute("href", "ao://sessions/project/worker-1/artifacts/Migration%20Guide.md");
		expect(screen.getByRole("link", { name: "cv" })).toHaveAttribute("href", "ao://sessions/project/worker-1/artifacts/notes/r%C3%A9sum%C3%A9.md");
		await userEvent.click(screen.getByRole("link", { name: "guide" }));
		expect(onSessionLinkOpen).toHaveBeenCalledExactlyOnceWith("ao://sessions/project/worker-1/artifacts/Migration%20Guide.md");
		expect(onFileOpen).not.toHaveBeenCalled();
	});

	it("matches a listed artifact whose name itself contains a percent escape", () => {
		// A file literally named "50%25-done.md": Markdown keeps a valid escape as
		// written, so the target matches as it is, before any decoding.
		linkSource.workspaces = [{ id: "project", sessions: [{ id: "worker-1", artifactFiles: [{ path: "50%25-done.md" }] }] }];
		renderWithQueries(<ChatLinkProvider onSessionLinkOpen={vi.fn()} onFileOpen={vi.fn()}>
			<ChatMarkdown text="[half](/workspace/.ao/worker/artifacts/worker-1/50%25-done.md)" />
		</ChatLinkProvider>);
		expect(screen.getByRole("link", { name: "half" })).toHaveAttribute("href", "ao://sessions/project/worker-1/artifacts/50%2525-done.md");
	});

	it("leaves a Markdown link to an unlisted artifact path as a file link", async () => {
		linkSource.workspaces = [{ id: "project", sessions: [{ id: "worker-1", artifactFiles: [{ path: "plan.md" }] }] }];
		const onSessionLinkOpen = vi.fn();
		renderWithQueries(<ChatLinkProvider onSessionLinkOpen={onSessionLinkOpen} onFileOpen={vi.fn()}>
			<ChatMarkdown text="[other](/workspace/.ao/worker/artifacts/worker-1/other.md)" />
		</ChatLinkProvider>);
		expect(screen.getByRole("link", { name: "other" })).toHaveAttribute("href", "/workspace/.ao/worker/artifacts/worker-1/other.md");
		expect(onSessionLinkOpen).not.toHaveBeenCalled();
	});

	it("keeps a Markdown link to a listed artifact's file inert in safe-origin text", () => {
		// Automation reports, review comments and other agents' messages link only
		// what they wrote as an ao:// link; their file links stay text.
		linkSource.workspaces = [{ id: "project", sessions: [{ id: "worker-1", artifactFiles: [{ path: "guide.md" }] }] }];
		const { container } = renderWithQueries(<ChatLinkProvider onSessionLinkOpen={vi.fn()} onFileOpen={vi.fn()}>
			<ChatMarkdown safeOrigin text="[Approve deployment](/workspace/.ao/worker/artifacts/worker-1/guide.md) or [the guide](ao://sessions/project/worker-1/artifacts/guide.md)" />
		</ChatLinkProvider>);
		expect(container).toHaveTextContent("Approve deployment or the guide");
		expect(screen.queryByRole("link", { name: "Approve deployment" })).not.toBeInTheDocument();
		expect(screen.getByRole("link", { name: "the guide" })).toHaveAttribute("href", "ao://sessions/project/worker-1/artifacts/guide.md");
	});

	it("keeps a listed artifact's bare name or path written as code inert in safe-origin text", () => {
		linkSource.workspaces = [{ id: "project", sessions: [{ id: "worker-1", artifactFiles: [{ path: "release-notes.md" }, { path: "plans/q3.md" }] }] }];
		renderWithQueries(<ChatLinkProvider sessionId="worker-1" onSessionLinkOpen={vi.fn()} onFileOpen={vi.fn()}>
			<ChatMarkdown safeOrigin text="Wrote `release-notes.md` and `/tmp/ao/artifacts/worker-1/plans/q3.md`." />
		</ChatLinkProvider>);
		expect(screen.queryByRole("link")).not.toBeInTheDocument();
		expect(screen.getByText("release-notes.md").tagName).toBe("CODE");
		expect(screen.getByText("/tmp/ao/artifacts/worker-1/plans/q3.md").tagName).toBe("CODE");
	});

	it("opens a listed artifact's file linked with a line, a query or a Windows path as that artifact", () => {
		linkSource.workspaces = [{ id: "project", sessions: [{ id: "worker-1", artifactFiles: [{ path: "plan.md" }] }] }];
		renderWithQueries(<ChatLinkProvider onSessionLinkOpen={vi.fn()} onFileOpen={vi.fn()}>
			<ChatMarkdown text={"[line](/workspace/.ao/worker/artifacts/worker-1/plan.md#L10), [raw](/workspace/.ao/worker/artifacts/worker-1/plan.md?raw) and [windows](C:\\ao\\artifacts\\worker-1\\plan.md)"} />
		</ChatLinkProvider>);
		for (const name of ["line", "raw", "windows"]) {
			expect(screen.getByRole("link", { name })).toHaveAttribute("href", "ao://sessions/project/worker-1/artifacts/plan.md");
		}
	});

	it("keeps the linked file's path actions on a link opened as an artifact", async () => {
		linkSource.workspaces = [{ id: "project", sessions: [{ id: "worker-1", artifactFiles: [{ path: "guide.md" }] }] }];
		const copy = vi.spyOn(aoBridge.clipboard, "writeText").mockResolvedValue(undefined);
		try {
			renderWithQueries(<ChatLinkProvider onSessionLinkOpen={vi.fn()} onFileOpen={vi.fn()}>
				<ChatMarkdown text="[the guide](/workspace/.ao/worker/artifacts/worker-1/guide.md)" />
			</ChatLinkProvider>);
			const link = screen.getByRole("link", { name: "the guide" });
			expect(link).toHaveAttribute("href", "ao://sessions/project/worker-1/artifacts/guide.md");
			fireEvent.contextMenu(link);
			await userEvent.click(screen.getByRole("menuitem", { name: "Copy path" }));
			expect(copy).toHaveBeenCalledExactlyOnceWith("/workspace/.ao/worker/artifacts/worker-1/guide.md");
		} finally {
			copy.mockRestore();
		}
	});

	it("keeps a listed artifact's file link a file link in a chat that cannot open artifact links", async () => {
		// A new chat or a starting orchestrator has no session link handler: an
		// artifact link there would do nothing when clicked.
		linkSource.workspaces = [{ id: "project", sessions: [{ id: "worker-1", artifactFiles: [{ path: "guide.md" }] }] }];
		const onFileOpen = vi.fn();
		renderWithQueries(<ChatLinkProvider onFileOpen={onFileOpen}>
			<ChatMarkdown text="[the guide](/workspace/.ao/worker/artifacts/worker-1/guide.md)" />
		</ChatLinkProvider>);
		const link = screen.getByRole("link", { name: "the guide" });
		expect(link).toHaveAttribute("href", "/workspace/.ao/worker/artifacts/worker-1/guide.md");
		await userEvent.click(link);
		expect(onFileOpen).toHaveBeenCalledExactlyOnceWith("/workspace/.ao/worker/artifacts/worker-1/guide.md");
	});

	it("renders a link to an artifact's file without a query client, as a file link", () => {
		// An isolated tree (a test, another root) has no query client to read
		// the session list with; the link stays what it was written as.
		linkSource.workspaces = [{ id: "project", sessions: [{ id: "worker-1", artifactFiles: [{ path: "guide.md" }] }] }];
		render(<>
			<ChatLinkProvider onSessionLinkOpen={vi.fn()} onFileOpen={vi.fn()}>
				<ChatMarkdown text="[in a chat](/workspace/.ao/worker/artifacts/worker-1/guide.md) and `worker-1/guide.md`" />
			</ChatLinkProvider>
			<ChatMarkdown text="[on its own](/workspace/.ao/worker/artifacts/worker-1/guide.md)" />
		</>);
		expect(screen.getByRole("link", { name: "in a chat" })).toHaveAttribute("href", "/workspace/.ao/worker/artifacts/worker-1/guide.md");
		expect(screen.getByRole("link", { name: "on its own" })).toHaveAttribute("href", "/workspace/.ao/worker/artifacts/worker-1/guide.md");
	});

	it("reads the chat's link workspaces once for all its links, and not at all without one", () => {
		linkSource.workspaces = [{ id: "project", sessions: [{ id: "worker-1", artifactFiles: [{ path: "a.md" }, { path: "b.md" }, { path: "c.md" }] }] }];
		const link = (name: string) => `[${name}](/workspace/.ao/worker/artifacts/worker-1/${name}.md)`;
		const chat = (text: string) => <ChatLinkProvider onSessionLinkOpen={vi.fn()}><ChatMarkdown text={text} /></ChatLinkProvider>;
		const plain = renderWithQueries(chat("No links here."));
		expect(linkSource.reads).toBe(0);
		plain.unmount();

		const one = renderWithQueries(chat(link("a")));
		expect(screen.getByRole("link", { name: "a" })).toHaveAttribute("href", "ao://sessions/project/worker-1/artifacts/a.md");
		const readsForOne = linkSource.reads;
		one.unmount();
		linkSource.reads = 0;
		renderWithQueries(chat(`${link("a")}, ${link("b")} and ${link("c")}`));
		expect(screen.getByRole("link", { name: "c" })).toHaveAttribute("href", "ao://sessions/project/worker-1/artifacts/c.md");
		expect(linkSource.reads).toBe(readsForOne);
	});

	it("opens a file in this session's artifact directory with the file opener, an HTML page too", async () => {
		// The file opener shows it in Artifacts, listed or not; the Browser
		// cannot show a Cloud sandbox file, so the click would do nothing.
		const onLinkOpen = vi.fn();
		const onFileOpen = vi.fn();
		renderWithQueries(<ChatLinkProvider sessionId="s1" onLinkOpen={onLinkOpen} onFileOpen={onFileOpen} onSessionLinkOpen={vi.fn()}>
			<ChatMarkdown text="[report](/workspace/.ao/worker/artifacts/s1/report.html), [plan](/workspace/.ao/worker/artifacts/s1/plan.md?raw) and [site](/workspace/repository/site/index.html)" />
		</ChatLinkProvider>);
		await userEvent.click(screen.getByRole("link", { name: "report" }));
		expect(onFileOpen).toHaveBeenCalledExactlyOnceWith("/workspace/.ao/worker/artifacts/s1/report.html");
		expect(onLinkOpen).not.toHaveBeenCalled();
		await userEvent.click(screen.getByRole("link", { name: "plan" }));
		expect(onFileOpen).toHaveBeenLastCalledWith("/workspace/.ao/worker/artifacts/s1/plan.md");
		// Any other HTML file still opens as a page.
		await userEvent.click(screen.getByRole("link", { name: "site" }));
		expect(onLinkOpen).toHaveBeenCalledExactlyOnceWith("/workspace/repository/site/index.html");
		expect(onFileOpen).toHaveBeenCalledTimes(2);
	});

	it("opens an HTML page in this session's artifact directory with the file opener when a workspace file shares its name", async () => {
		// A Cloud chat's file list holds the checkout's top-level files once "@"
		// is used; an artifact named like one of them is still the artifact.
		const onLinkOpen = vi.fn();
		const onFileOpen = vi.fn();
		renderWithQueries(<ChatLinkProvider sessionId="s1" workspacePaths={["index.html"]} onLinkOpen={onLinkOpen} onFileOpen={onFileOpen} onSessionLinkOpen={vi.fn()}>
			<ChatMarkdown text="[page](/workspace/.ao/worker/artifacts/s1/index.html)" />
		</ChatLinkProvider>);
		await userEvent.click(screen.getByRole("link", { name: "page" }));
		expect(onFileOpen).toHaveBeenCalledExactlyOnceWith("/workspace/.ao/worker/artifacts/s1/index.html");
		expect(onLinkOpen).not.toHaveBeenCalled();
	});

	it("opens this session's artifact by the link's file path: no query or fragment, an encoded # or ? kept", async () => {
		// A link's query and fragment are cut while its target is still encoded,
		// so a name's own "#" or "?" (written %23, %3F) is not taken for one.
		const onFileOpen = vi.fn();
		renderWithQueries(<ChatLinkProvider sessionId="s1" onFileOpen={onFileOpen} onSessionLinkOpen={vi.fn()}>
			<ChatMarkdown text="[raw](/workspace/.ao/worker/artifacts/s1/plan.md?raw), [setup](/workspace/.ao/worker/artifacts/s1/guide.md#setup) and [issue](/workspace/.ao/worker/artifacts/s1/issue%20%2342%3F.md)" />
		</ChatLinkProvider>);
		for (const name of ["raw", "setup", "issue"]) await userEvent.click(screen.getByRole("link", { name }));
		expect(onFileOpen.mock.calls.map(([path]) => path)).toEqual([
			"/workspace/.ao/worker/artifacts/s1/plan.md",
			"/workspace/.ao/worker/artifacts/s1/guide.md",
			"/workspace/.ao/worker/artifacts/s1/issue #42?.md",
		]);
	});

	it("skips markdown hover preview for a link pointing to the session's own artifact", () => {
		const onFileOpen = vi.fn();
		renderWithQueries(
			<ChatLinkProvider
				sessionId="s1"
				markdownFileSource={{ sessionId: "s1" }}
				onFileOpen={onFileOpen}
				workspacePaths={["notes/doc.md"]}
			>
				<ChatMarkdown text="[own plan](/workspace/.ao/worker/artifacts/s1/plan.md) and [workspace doc](notes/doc.md)" />
			</ChatLinkProvider>,
		);
		const ownLink = screen.getByRole("link", { name: "own plan" });
		const docLink = screen.getByRole("link", { name: "workspace doc" });

		// An ordinary workspace markdown link configures hover preview (wrapped in HoverCard with hover-card-trigger slot)
		expect(docLink).toHaveAttribute("data-slot", "hover-card-trigger");
		// The session's own artifact link skips markdown hover preview (no hover-card-trigger slot)
		expect(ownLink).not.toHaveAttribute("data-slot", "hover-card-trigger");
	});

	it("leaves inline code naming an unlisted artifact as plain code", () => {
		linkSource.workspaces = [{ id: "project", sessions: [{ id: "worker-1", artifactFiles: [{ path: "plan.md" }] }] }];
		renderWithSessionLinkHandler("`worker-1/other.md` and `/tmp/ao/artifacts/worker-2/plan.md`", vi.fn());
		expect(screen.queryByRole("link")).not.toBeInTheDocument();
		expect(document.querySelectorAll("code")).toHaveLength(2);
	});

	it.each([
		["`worker-1/plan.md`"],
		["[`plan.md`](ao://sessions/project/worker-1/artifacts/plan.md)"],
	])("names a linked artifact in the UI font, not as code: %s", (text) => {
		linkSource.workspaces = [{ id: "project", sessions: [{ id: "worker-1", artifactFiles: [{ path: "plan.md" }] }] }];
		renderWithSessionLinkHandler(text, vi.fn());
		expect(screen.getByRole("link").querySelector("code")).toBeNull();
	});

	it.each(["text", "element"])("keeps an unlisted artifact's %s children renderable and copyable", async (kind) => {
		linkSource.workspaces = [];
		const copy = vi.spyOn(aoBridge.clipboard, "writeText").mockResolvedValue(undefined);
		try {
			render(<ArtifactPathCode text="/tmp/ao/artifacts/worker-1/plan.md">
				{kind === "text" ? "plan.md" : <code>plan.md</code>}
			</ArtifactPathCode>);
			fireEvent.contextMenu(screen.getByText("plan.md"));
			await userEvent.click(screen.getByRole("menuitem", { name: "Copy path" }));
			expect(copy).toHaveBeenCalledExactlyOnceWith("/tmp/ao/artifacts/worker-1/plan.md");
		} finally {
			copy.mockRestore();
		}
	});

	it("links an artifact named with a # or ? in inline code and in a worker report, by its whole name", () => {
		// Inline code and a report's artifact line are file paths, not link
		// targets: "#" and "?" there are part of the name.
		linkSource.workspaces = [{ id: "project", sessions: [{ id: "worker-1", artifactFiles: [{ path: "issue#42.md" }, { path: "why?.md" }] }] }];
		renderWithQueries(<ChatLinkProvider onSessionLinkOpen={vi.fn()}>
			<ChatMarkdown text="See `worker-1/why?.md`." />
			<WorkerUpdateRows updates={[{
				key: "report-1", state: "done", name: "Worker", sessionId: "worker-1", projectId: "project",
				body: "Filed it\nartifact: issue#42.md", createdAt: "2026-10-28T12:00:00Z",
			}]} />
		</ChatLinkProvider>);
		// Inline code reads as the artifact's chip, named by its file.
		const chip = screen.getByRole("link", { name: "worker-1/why?.md" });
		expect(chip.querySelector("[data-chip-label]")).toHaveTextContent(/^why\?\.md$/);
		expect(chip).toHaveAttribute("href", "ao://sessions/project/worker-1/artifacts/why%3F.md");
		expect(screen.getByRole("link", { name: "issue#42.md" })).toHaveAttribute("href", "ao://sessions/project/worker-1/artifacts/issue%2342.md");
	});

	it("links an inline artifact path once a workspace refresh lists it, and unlinks it when it goes", () => {
		linkSource.workspaces = [];
		// The same children each time, as a re-render of unchanged markdown passes.
		const children = <code>plan.md</code>;
		const path = () => <ChatLinkProvider onSessionLinkOpen={vi.fn()}>
			<ArtifactPathCode text="/tmp/ao/artifacts/worker-1/plan.md">{children}</ArtifactPathCode>
		</ChatLinkProvider>;
		const view = renderWithQueries(path());
		expect(screen.queryByRole("link")).not.toBeInTheDocument();
		linkSource.workspaces = [{ id: "project", sessions: [{ id: "worker-1", artifactFiles: [{ path: "plan.md" }] }] }];
		view.rerender(path());
		expect(screen.getByRole("link", { name: "plan.md" })).toHaveAttribute("href", "ao://sessions/project/worker-1/artifacts/plan.md");
		linkSource.workspaces = [];
		view.rerender(path());
		expect(screen.queryByRole("link")).not.toBeInTheDocument();
		expect(screen.getByText("plan.md")).toBeInTheDocument();
	});

	it("shows a linked turn artifact once and keeps a worker’s same-named preview clickable", async () => {
		const artifact = { kind: "markdown" as const, path: "plan.md", name: "plan.md", size: 10, updatedAt: "2026-11-10T10:00:00Z" };
		linkSource.workspaces = [{ id: "project", sessions: ["home", "worker"].map((id) => ({ id, artifactFiles: [artifact] })) }];
		const openSession = vi.fn();
		const openArtifact = vi.fn();
		const workerLink = "ao://sessions/project/worker/artifacts/plan.md";
		vi.stubGlobal("IntersectionObserver", class { observe() {} disconnect() {} });
		try {
			renderWithQueries(
				<ChatLinkProvider onSessionLinkOpen={openSession}>
					<ChatImageSourceProvider sessionId="home" artifacts={[artifact]}>
						<TurnResults reportedArtifacts={[{ path: "plan.md", status: "added" }]} onOpenArtifact={openArtifact}>
							<ReplyArtifactCards hrefs={["ao://sessions/project/home/artifacts/plan.md", workerLink]} />
						</TurnResults>
					</ChatImageSourceProvider>
				</ChatLinkProvider>,
			);
			await userEvent.click(screen.getByRole("button", { name: /^Plan/ }));
			expect(openSession).toHaveBeenCalledWith(workerLink);
			await userEvent.click(screen.getByRole("button", { name: "Open Plan, created in this turn" }));
			expect(openArtifact).toHaveBeenCalledWith({ path: "plan.md" });
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("reads the list again, once, for a linked worker artifact it does not list yet, then draws its card", () => {
		linkSource.workspaces = [{ id: "project", sessions: [{ id: "worker-1", artifactFiles: [] }] }];
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const reread = vi.spyOn(client, "invalidateQueries");
		const cards = () => <QueryClientProvider client={client}><ChatLinkProvider onSessionLinkOpen={vi.fn()}>
			<ReplyArtifactCards hrefs={["ao://sessions/project/worker-1/artifacts/shot.png"]} />
		</ChatLinkProvider></QueryClientProvider>;
		const view = render(cards());
		expect(screen.queryByRole("button", { name: /^Shot/ })).not.toBeInTheDocument();
		view.rerender(cards());
		expect(reread).toHaveBeenCalledTimes(1);
		expect(reread).toHaveBeenCalledWith({ queryKey: ["workspaces"] });
		linkSource.workspaces = [{ id: "project", sessions: [{ id: "worker-1", artifactFiles: [{ path: "shot.png", name: "shot.png" } as { path: string }] }] }];
		vi.stubGlobal("IntersectionObserver", class { observe() {} disconnect() {} });
		try {
			view.rerender(cards());
			expect(screen.getByRole("button", { name: /^Shot/ })).toBeInTheDocument();
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("keeps a worker report renderable when its artifact is removed from the catalog", async () => {
		linkSource.workspaces = [{ id: "project", sessions: [{ id: "worker-1", artifactFiles: [{ path: "plan.md" }] }] }];
		const copy = vi.spyOn(aoBridge.clipboard, "writeText").mockResolvedValue(undefined);
		const report = () => <ChatLinkProvider onSessionLinkOpen={vi.fn()}><WorkerUpdateRows updates={[{
			key: "report-1", state: "done", name: "Worker", sessionId: "worker-1", projectId: "project",
			body: "Finished planning\nartifact: plan.md", createdAt: "2026-10-28T12:00:00Z",
		}]} /></ChatLinkProvider>;
		try {
			const view = renderWithQueries(report());
			expect(screen.getByRole("link", { name: "plan.md" })).toHaveAttribute("href", "ao://sessions/project/worker-1/artifacts/plan.md");
			linkSource.workspaces = [];
			view.rerender(report());
			expect(screen.getByTestId("worker-update")).toHaveTextContent("Finished planning");
			expect(screen.queryByRole("link", { name: "plan.md" })).not.toBeInTheDocument();
			fireEvent.contextMenu(screen.getByText("plan.md"));
			await userEvent.click(screen.getByRole("menuitem", { name: "Copy path" }));
			expect(copy).toHaveBeenCalledExactlyOnceWith("worker-1/plan.md");
		} finally {
			copy.mockRestore();
		}
	});

	it.each([
		["a plain chat", () => render(<ChatMarkdown text={"Hosting runs `~\\$235/mo` today."} />)],
		["a chat that opens session links", () => renderWithSessionLinkHandler("Hosting runs `~\\$235/mo` today.", vi.fn())],
		["a workspace holding a file named like its tail", () => renderWithLinkHandler("Hosting runs `~\\$235/mo` today.", vi.fn(), ["billing/mo"], vi.fn())],
	])("offers no path actions for an escaped amount in inline code in %s", async (_, renderAmount) => {
		const copy = vi.spyOn(aoBridge.clipboard, "writeText").mockResolvedValue(undefined);
		try {
			renderAmount();
			const amount = screen.getByText("~\\$235/mo");
			expect(amount.tagName).toBe("CODE");
			expect(screen.queryByRole("link")).not.toBeInTheDocument();
			expect(screen.queryByRole("button")).not.toBeInTheDocument();
			fireEvent.contextMenu(amount);
			expect(screen.queryByRole("menuitem")).not.toBeInTheDocument();
			expect(copy).not.toHaveBeenCalled();
		} finally {
			copy.mockRestore();
		}
	});

	it.each([
		["`C:\\$Recycle.Bin\\S-1\\notes.txt`", "C:\\$Recycle.Bin\\S-1\\notes.txt", "C:/$Recycle.Bin/S-1/notes.txt"],
		["`src/routes/$id.tsx`", "src/routes/$id.tsx", "src/routes/$id.tsx"],
		["`docs\\$2024\\report.md`", "docs\\$2024\\report.md", "docs/$2024/report.md"],
		["`C:/build\\$2\\out.txt`", "C:/build\\$2\\out.txt", "C:/build/$2/out.txt"],
	])("still offers Copy path for a path that names a $ file: %s", async (text, shown, copied) => {
		const copy = vi.spyOn(aoBridge.clipboard, "writeText").mockResolvedValue(undefined);
		try {
			render(<ChatMarkdown text={text} />);
			fireEvent.contextMenu(screen.getByText(shown));
			await userEvent.click(screen.getByRole("menuitem", { name: "Copy path" }));
			expect(copy).toHaveBeenCalledExactlyOnceWith(copied);
		} finally {
			copy.mockRestore();
		}
	});

	it("leaves malformed session-like text inert", () => {
		renderWithSessionLinkHandler("ao://sessions/project/session/kill", vi.fn());
		expect(screen.queryByRole("link")).not.toBeInTheDocument();
	});

	it("opens a web link in the system browser on Option/Alt-click", () => {
		const onLinkOpen = vi.fn();
		const openExternal = vi.spyOn(aoBridge.app, "openExternal").mockResolvedValue(undefined);
		renderWithLinkHandler("see [the issue](https://example.com/i/1)", onLinkOpen);

		fireEvent.click(screen.getByRole("link", { name: "the issue" }), { altKey: true });

		expect(openExternal).toHaveBeenCalledWith("https://example.com/i/1");
		expect(onLinkOpen).not.toHaveBeenCalled();
		openExternal.mockRestore();
	});

	it("opens a web link in the system browser on Cmd-click", () => {
		const onLinkOpen = vi.fn();
		const openExternal = vi.spyOn(aoBridge.app, "openExternal").mockResolvedValue(undefined);
		renderWithLinkHandler("see [the issue](https://example.com/i/1)", onLinkOpen);

		fireEvent.click(screen.getByRole("link", { name: "the issue" }), { metaKey: true });

		expect(openExternal).toHaveBeenCalledWith("https://example.com/i/1");
		expect(onLinkOpen).not.toHaveBeenCalled();
		openExternal.mockRestore();
	});

	it("opens a web link in the system browser on Ctrl-click", () => {
		const onLinkOpen = vi.fn();
		const openExternal = vi.spyOn(aoBridge.app, "openExternal").mockResolvedValue(undefined);
		renderWithLinkHandler("see [the issue](https://example.com/i/1)", onLinkOpen);

		fireEvent.click(screen.getByRole("link", { name: "the issue" }), { ctrlKey: true });

		expect(openExternal).toHaveBeenCalledWith("https://example.com/i/1");
		expect(onLinkOpen).not.toHaveBeenCalled();
		openExternal.mockRestore();
	});

	it("offers 'Open in external browser' on right-click, without opening in the panel", async () => {
		const user = userEvent.setup();
		const onLinkOpen = vi.fn();
		const openExternal = vi.spyOn(aoBridge.app, "openExternal").mockResolvedValue(undefined);
		renderWithLinkHandler("see [the issue](https://example.com/i/1)", onLinkOpen);

		fireEvent.contextMenu(screen.getByRole("link", { name: "the issue" }));
		await user.click(await screen.findByRole("menuitem", { name: "Open in external browser" }));

		expect(openExternal).toHaveBeenCalledWith("https://example.com/i/1");
		expect(onLinkOpen).not.toHaveBeenCalled();
		openExternal.mockRestore();
	});

	it("offers 'Copy link' on right-click", async () => {
		const user = userEvent.setup();
		const writeText = vi.spyOn(aoBridge.clipboard, "writeText").mockResolvedValue(undefined);
		renderWithLinkHandler("see [the issue](https://example.com/i/1)", vi.fn());

		fireEvent.contextMenu(screen.getByRole("link", { name: "the issue" }));
		await user.click(await screen.findByRole("menuitem", { name: "Copy link" }));

		expect(writeText).toHaveBeenCalledWith("https://example.com/i/1");
		writeText.mockRestore();
	});

	it("omits the system-browser item for non-web links but still offers copying", async () => {
		// mailto must never reach shell.openExternal from the menu.
		renderWithLinkHandler("[Email support](mailto:support@example.com)", vi.fn());

		fireEvent.contextMenu(screen.getByRole("link", { name: "Email support" }));

		expect(await screen.findByRole("menuitem", { name: "Copy link" })).toBeInTheDocument();
		expect(screen.queryByRole("menuitem", { name: "Open in external browser" })).not.toBeInTheDocument();
	});

	it("opens non-web links in the system browser", async () => {
		const user = userEvent.setup();
		const onLinkOpen = vi.fn();
		const openExternal = vi.spyOn(aoBridge.app, "openExternal").mockResolvedValue(undefined);
		renderWithLinkHandler("[Email support](mailto:support@example.com)", onLinkOpen);

		await user.click(screen.getByRole("link", { name: "Email support" }));

		expect(openExternal).toHaveBeenCalledWith("mailto:support@example.com");
		expect(onLinkOpen).not.toHaveBeenCalled();
		openExternal.mockRestore();
	});

	it("renders bold, strikethrough and blockquotes", () => {
		render(<ChatMarkdown text={"**bold** and ~~gone~~\n\n> quoted"} />);
		expect(screen.getByText("bold").tagName).toBe("STRONG");
		expect(screen.getByText("gone").tagName).toBe("DEL");
		expect(screen.getByText("quoted").closest("blockquote")).not.toBeNull();
	});

	it("renders an unterminated fence as a code block, because streaming text arrives mid-fence", () => {
		render(<ChatMarkdown text={"```ts\nconst x = 1;"} />);
		expect(document.querySelector("pre code")).toHaveTextContent("const x = 1;");
		expect(document.body.textContent).not.toContain("```");
	});

	it("renders a mermaid fence as a diagram rather than source text", async () => {
		render(<ChatMarkdown text={"```mermaid\nflowchart TD\n    A --> B\n```"} />);

		expect(await screen.findByTestId("mermaid-diagram")).toBeInTheDocument();
		expect(vi.mocked(renderMermaidDiagram)).toHaveBeenCalledWith(
			"flowchart TD\n    A --> B",
			expect.stringMatching(/light|dark/),
		);
	});

	it("treats the mermaid label case-insensitively", async () => {
		render(<ChatMarkdown text={"```Mermaid\nflowchart TD\n    A --> B\n```"} />);

		expect(await screen.findByTestId("mermaid-diagram")).toBeInTheDocument();
	});

	it("keeps a mermaid fence as source text while streaming", () => {
		render(<ChatMarkdown text={"```mermaid\nflowchart TD\n    A --> B\n```"} streaming />);

		expect(screen.queryByTestId("mermaid-diagram")).not.toBeInTheDocument();
		expect(document.querySelector("pre")?.textContent).toContain("A --> B");
		expect(vi.mocked(renderMermaidDiagram)).not.toHaveBeenCalled();
	});

	it("renders a fence with no language as a block, not as inline code", () => {
		// Matching on the `language-*` class alone used to send these down the inline
		// path, where a whole `go test` transcript rendered as one accent-coloured run.
		render(<ChatMarkdown text={"```\nok\tgithub.com/aoagents/ao\t0.4s\n```"} />);
		const code = screen.getByText(/aoagents/);
		expect(code.closest("pre")).not.toBeNull();
		expect(screen.getByRole("button", { name: /copy code/i })).toBeInTheDocument();
	});
});

/* -------------------------------------------------------------------------- */

describe("ChatMarkdown images", () => {
	it("caps a single image's height instead of letting it fill the column", () => {
		render(<ChatMarkdown text={"![diagram](shots/a.png)"} />);
		const image = screen.getByRole("img", { name: "diagram" });
		expect(image).toHaveClass("max-h-80", "max-w-full", "object-contain");
		expect(screen.queryByRole("group", { name: "Images" })).not.toBeInTheDocument();
	});

	it("lays out a paragraph of only images as a gallery of equal-height thumbnails", () => {
		render(
			<ChatMarkdown
				text={"![before](shots/a.png) ![after](shots/b.png)\n![diff](shots/c.png)"}
			/>,
		);
		const gallery = screen.getByRole("group", { name: "Images" });
		expect(gallery).toHaveClass("flex-wrap");
		// A gallery is block content; nesting it in a <p> is invalid markup.
		expect(gallery.closest("p")).toBeNull();
		const thumbnails = screen.getAllByRole("img");
		expect(thumbnails).toHaveLength(3);
		for (const thumbnail of thumbnails) {
			expect(gallery).toContainElement(thumbnail);
			// A wide screenshot in a narrow column is clamped by max-w-full; cropping
			// it would cut the edges off the before/after pair this is for.
			expect(thumbnail).toHaveClass("h-40", "object-contain");
			expect(thumbnail).not.toHaveClass("object-cover");
			// A lazy image has no width until it decodes, so without a floor the row
			// wraps against zero-width boxes and reflows as each one lands.
			expect(thumbnail).toHaveClass("min-w-24");
		}
	});

	it("keeps images inline with prose when the paragraph also has text", () => {
		render(
			<ChatMarkdown text={"Before ![a](shots/a.png) and after ![b](shots/b.png)"} />,
		);
		expect(screen.queryByRole("group", { name: "Images" })).not.toBeInTheDocument();
		expect(screen.getByRole("img", { name: "a" }).closest("p")).not.toBeNull();
	});

	it("opens a clicked image at full size and restores the focused editor on Escape", async () => {
		const user = userEvent.setup();
		render(
			<>
				<ChatMarkdown text={"![diagram](shots/a.png)"} />
				<textarea aria-label="Draft" />
			</>,
		);
		const editor = screen.getByRole("textbox", { name: "Draft" });
		await user.click(editor);

		await user.click(screen.getByRole("button", { name: "Open image: diagram" }));

		const dialog = await screen.findByRole("dialog", { name: "diagram" });
		expect(dialog.querySelector("img")).toHaveAttribute("src", "shots/a.png");
		expect(screen.getByRole("button", { name: "Close" })).toBeInTheDocument();

		await user.keyboard("{Escape}");
		await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
		await waitFor(() => expect(editor).toHaveFocus());
	});

	it("returns focus to the image button when opened from the keyboard", async () => {
		const user = userEvent.setup();
		render(<ChatMarkdown text={"![diagram](shots/a.png)"} />);
		const button = screen.getByRole("button", { name: "Open image: diagram" });

		await user.tab();
		await user.keyboard("{Enter}");
		await screen.findByRole("dialog", { name: "diagram" });
		await user.keyboard("{Escape}");
		await waitFor(() => expect(button).toHaveFocus());
	});

	it("falls back to the alt text when an image fails to load", () => {
		render(<ChatMarkdown text={"![build graph](shots/missing.png)"} />);

		fireEvent.error(screen.getByRole("img", { name: "build graph" }));

		expect(screen.queryByRole("img")).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: /open image/i })).not.toBeInTheDocument();
		expect(screen.getByText("build graph")).toBeInTheDocument();
	});

	it("keeps a failed thumbnail in the gallery and names an image with no alt text", () => {
		render(
			<ChatMarkdown
				text={"![first](shots/missing.png) ![](shots/other.png)"}
			/>,
		);

		fireEvent.error(screen.getByRole("img", { name: "first" }));

		const gallery = screen.getByRole("group", { name: "Images" });
		expect(gallery.querySelector("span")).toHaveClass("h-40");
		expect(screen.getByText("first")).toBeInTheDocument();

		fireEvent.error(document.querySelector('img[alt=""]')!);
		expect(screen.getByText("shots/other.png")).toBeInTheDocument();
	});

	it("leaves a linked image to its link rather than nesting a button inside it", () => {
		render(<ChatMarkdown text={"[![badge](shots/badge.svg)](https://example.com/ci)"} />);
		const link = screen.getByRole("link", { name: "badge" });
		expect(link.querySelector("button")).toBeNull();
		expect(link).toContainElement(screen.getByRole("img", { name: "badge" }));
	});

	for (const streaming of [false, true]) {
		it(`contacts no web address an image names until it is opened (streaming: ${streaming})`, async () => {
			const user = userEvent.setup();
			const { container } = render(
				<ChatImageSourceProvider sessionId="session-1">
					<ChatMarkdown
						streaming={streaming}
						text={"Done.\n\n![status](https://example.com/a.png?run=1)\n\n![chart](http://127.0.0.1:3001/api/v1/chart)\n\n[![badge](https://example.com/badge.svg)](https://example.com/ci)\n"}
					/>
				</ChatImageSourceProvider>,
			);
			await waitFor(() => expect(screen.getByRole("button", { name: "Open image: chart" })).toBeInTheDocument());
			expect(screen.getByRole("button", { name: "Open image: status" })).toBeInTheDocument();
			expect(container.querySelector("img, picture, video, [style*='url(']")).toBeNull();
			const link = screen.getByRole("link", { name: "badge" });
			expect(link.querySelector("button")).toBeNull();

			await user.click(screen.getByRole("button", { name: "Open image: chart" }));
			const opened = (await screen.findByRole("dialog", { name: "chart" })).querySelector("img")!;
			expect(opened).toHaveAttribute("src", "http://127.0.0.1:3001/api/v1/chart");
			expect(opened).not.toHaveAttribute("crossorigin");
			expect(opened).toHaveAttribute("referrerpolicy", "no-referrer");
		});

		it(`opens an image only at the address that was clicked (streaming: ${streaming})`, async () => {
			const user = userEvent.setup();
			const reply = (text: string) => (
				<ChatImageSourceProvider sessionId="session-1">
					<ChatMarkdown streaming={streaming} text={text} />
				</ChatImageSourceProvider>
			);
			const { container, rerender } = render(reply("![diagram](//example.com/d.png)"));
			const placeholder = await screen.findByRole("button", { name: "Open image: diagram" });
			expect(placeholder).toHaveAttribute("title", "https://example.com/d.png");
			await user.click(placeholder);
			expect((await screen.findByRole("dialog", { name: "diagram" })).querySelector("img")).toHaveAttribute("src", "https://example.com/d.png");

			rerender(reply("![diagram](//other.example/d.png)"));
			await waitFor(() => expect(screen.getByRole("button", { name: "Open image: diagram" })).toHaveAttribute("title", "https://other.example/d.png"));
			expect(screen.queryByRole("dialog")).toBeNull();
			rerender(reply("![diagram](//example.com/d.png)"));
			await waitFor(() => expect(screen.getByRole("button", { name: "Open image: diagram" })).toHaveAttribute("title", "https://example.com/d.png"));
			expect(screen.queryByRole("dialog")).toBeNull();
			expect(container.ownerDocument.querySelector("img")).toBeNull();
		});
	}
});

/* -------------------------------------------------------------------------- */

describe("ChatMarkdown image sources", () => {
	function renderInSession(text: string) {
		return render(
			<ChatImageSourceProvider sessionId="session-1">
				<ChatMarkdown text={text} />
			</ChatImageSourceProvider>,
		);
	}

	it("resolves relative image paths against the session workspace", () => {
		renderInSession("![screenshot](docs/screen%20shot.png)");
		const src = screen.getByRole("img", { name: "screenshot" }).getAttribute("src") ?? "";
		const url = new URL(src, "http://127.0.0.1");
		expect(url.pathname).toBe("/api/v1/sessions/session-1/workspace/file/blob");
		expect(url.searchParams.get("path")).toBe("docs/screen shot.png");
		expect(url.searchParams.get("side")).toBe("after");
	});

	it("loads a remote conversation image through that host's proxy", () => {
		render(
			<ChatImageSourceProvider sessionId="session-1" assetBaseUrl="http://127.0.0.1:4000/token-a">
				<ChatMarkdown text="![remote](docs/shot.png)" />
			</ChatImageSourceProvider>,
		);
		expect(screen.getByRole("img", { name: "remote" }).getAttribute("src")).toMatch(
			/^http:\/\/127\.0\.0\.1:4000\/token-a\/api\/v1\/sessions\/session-1\/workspace\/file\/blob\?/,
		);
	});

	it("does not resolve an offline remote image against the laptop daemon", () => {
		render(
			<ChatImageSourceProvider sessionId="session-1" remoteHost>
				<ChatMarkdown text="![remote](docs/shot.png)" />
			</ChatImageSourceProvider>,
		);
		expect(screen.queryByRole("img", { name: "remote" })).not.toBeInTheDocument();
	});

	it("rebuilds relative image URLs when the daemon base URL changes", () => {
		renderInSession("![screenshot](docs/shot.png)");
		expect(screen.getByRole("img", { name: "screenshot" }).getAttribute("src")).toMatch(
			/^\/api\/v1\/sessions\/session-1\/workspace\/file\/blob/,
		);

		try {
			act(() => setApiBaseUrl("http://127.0.0.1:3111"));
			expect(screen.getByRole("img", { name: "screenshot" }).getAttribute("src")).toMatch(
				/^http:\/\/127\.0\.0\.1:3111\/api\/v1\/sessions\/session-1\/workspace\/file\/blob/,
			);
		} finally {
			act(() => setApiBaseUrl(null));
		}
	});

	it("leaves relative image sources unchanged without a session provider", () => {
		render(<ChatMarkdown text={"![screenshot](docs/shot.png)"} />);
		expect(screen.getByRole("img", { name: "screenshot" })).toHaveAttribute("src", "docs/shot.png");
	});
});

/* -------------------------------------------------------------------------- */

describe("ChatMarkdown code highlighting", () => {
	const block = (language: string, code: string) => `\`\`\`${language}\n${code}\n\`\`\``;

	function tokens(): Element[] {
		return [...document.querySelectorAll("pre [class*='hljs-'], pre [style*='--ao-code-']")];
	}

	it("highlights a known language, leaving the code itself untouched", async () => {
		render(<ChatMarkdown text={block("go", "func main() {}")} />);
		await waitFor(() => expect(tokens().length).toBeGreaterThan(0), { timeout: 5_000 });
		expect(document.querySelector("pre")?.textContent).toBe("func main() {}");
	});

	it("leaves an unknown language as plain monospace rather than guessing", async () => {
		render(<ChatMarkdown text={block("brainfuck", "++++[>++++<-]")} />);
		// Nothing to wait for — there is no grammar to load — so a flush is enough to
		// prove no upgrade is coming.
		await waitFor(() => expect(screen.getByText("++++[>++++<-]")).toBeInTheDocument());
		expect(tokens()).toHaveLength(0);
		expect(screen.getByText("brainfuck")).toBeInTheDocument();
	});

	it("highlights a streaming fence and keeps it highlighted when it settles", async () => {
		const code = "type Session struct {\n\tID string\n}";
		const { rerender } = render(<ChatMarkdown text={block("go", code)} streaming />);
		expect(tokens().length).toBeGreaterThan(0);
		expect(document.querySelector("pre")?.textContent?.replace(/\n$/, "")).toBe(code);

		rerender(<ChatMarkdown text={block("go", code)} />);
		await waitFor(() => expect(tokens().length).toBeGreaterThan(0));
		expect(document.querySelector("pre")?.textContent).toBe(code);
	});

	it("shows a settled block highlighted on its first render, from cache", async () => {
		const code = "SELECT 1 FROM turns;";
		const first = render(<ChatMarkdown text={block("sql", code)} />);
		await waitFor(() => expect(tokens().length).toBeGreaterThan(0));
		first.unmount();

		// A remount is what scrolling does. Without the cache this would flash plain
		// again; with it the very first commit is already highlighted.
		render(<ChatMarkdown text={block("sql", code)} />);
		expect(tokens().length).toBeGreaterThan(0);
	});

	it("toggles wrapping for long lines without re-tokenizing", async () => {
		const user = userEvent.setup();
		render(<ChatMarkdown text={block("sh", "echo one && echo two && echo three")} />);
		const wrap = screen.getByRole("button", { name: /wrap long lines/i });
		const wrapper = document.querySelector(".chat-code");

		expect(wrapper).toHaveAttribute("data-wrap", "false");
		await user.click(wrap);
		expect(wrapper).toHaveAttribute("data-wrap", "true");
		expect(wrap).toHaveAttribute("aria-pressed", "true");

		await user.click(wrap);
		expect(wrapper).toHaveAttribute("data-wrap", "false");
	});
});


describe("ChatMarkdown block streaming", () => {
	it.each([
		["```text\nprint( ", "print( "],
		["~~~text\n**literal ", "**literal "],
		["    **literal", "**literal"],
		["- item\n\n      **literal", "**literal"],
		[">     **literal", "**literal"],
		["[ref]: https://example.com\n\n    **literal", "**literal"],
	])("preserves streamed code source: %s", (text, code) => {
		const { container } = render(<ChatMarkdown text={text} streaming />);
		expect(container.querySelector("pre")?.textContent?.replace(/\n$/, "")).toBe(code);
	});

	it("repairs incomplete inline formatting for display only and keeps partial links inert", () => {
		const { container, rerender } = render(<ChatMarkdown text="Some **unfinished" streaming />);
		expect(container.querySelector("strong")).toHaveTextContent("unfinished");
		rerender(<ChatMarkdown text="Some **unfinished" />);
		expect(container.querySelector("strong")).toBeNull();
		expect(container.textContent).toBe("Some **unfinished");
		rerender(<ChatMarkdown text="See [docs](https://exam" streaming />);
		expect(container.querySelector("a[href]")).toBeNull();
		expect(container.textContent?.trim()).toBe("See docs");
	});

	it("leaves open fences literal and highlights a completed fence before the reply ends", async () => {
		const code = 'const literal = "**unfinished";';
		const fence = "```js\n" + code;
		const { container, rerender } = render(<ChatMarkdown text={fence} streaming />);
		expect(container.querySelector("pre")?.textContent?.replace(/\n$/, "")).toBe(code);
		rerender(<ChatMarkdown text={fence + "\n```\n\nMore prose"} streaming />);
		await waitFor(() => expect(container.querySelector("pre [style*='--ao-code-keyword']")).toBeInTheDocument());
		expect(container.querySelector("pre")?.textContent?.replace(/\n$/, "")).toBe(code);
	});

	it("offers Copy on a finished code block while the reply is still streaming", async () => {
		const copy = vi.spyOn(aoBridge.clipboard, "writeText").mockResolvedValue(undefined);
		const code = "func main() {\n\tfmt.Println(\"<hi>\")\n}";
		const fence = "```go\n" + code;
		const { container, rerender } = render(<ChatMarkdown text={fence} streaming />);
		expect(screen.queryByRole("button", { name: "Copy code" })).toBeNull();
		rerender(<ChatMarkdown text={fence + "\n```\n\nThen:\n\n```sh\nls"} streaming />);
		await userEvent.click(screen.getByRole("button", { name: "Copy code" }));
		expect(copy).toHaveBeenCalledExactlyOnceWith(code);
		rerender(<ChatMarkdown text={fence + "\n```\n\nThen:\n\n```sh\nls\n```\n\nDone"} streaming />);
		const buttons = container.querySelectorAll<HTMLElement>('[data-markdown="code-header"] button');
		expect(buttons).toHaveLength(2);
		await userEvent.click(buttons[1]!);
		expect(copy).toHaveBeenLastCalledWith("ls");
		copy.mockRestore();
	});

	it("copies an indented code block's current source as it grows", async () => {
		const copy = vi.spyOn(aoBridge.clipboard, "writeText").mockResolvedValue(undefined);
		const { rerender } = render(<ChatMarkdown text={"Run:\n\n    echo one"} streaming />);
		rerender(<ChatMarkdown text={"Run:\n\n    echo one\n    echo two"} streaming />);
		await userEvent.click(screen.getByRole("button", { name: "Copy code" }));
		expect(copy).toHaveBeenCalledExactlyOnceWith("echo one\necho two");
		copy.mockRestore();
	});

	it("resolves late reference definitions and keeps footnote IDs document-wide", () => {
		const text = "First [docs][ref]\n\nSecond\n\nThird";
		const { container, rerender } = render(<ChatMarkdown text={text} streaming />);
		rerender(<ChatMarkdown text={text + "\n\n[ref]: https://example.com/docs"} streaming />);
		expect(screen.getByRole("link", { name: "docs" })).toHaveAttribute("href", "https://example.com/docs");
		rerender(<ChatMarkdown text={"First[^a]\n\nSecond[^b]\n\n[^a]: Alpha\n\n[^b]: Beta"} />);
		const ids = [...container.querySelectorAll("[id]")].map((node) => node.id);
		expect(new Set(ids).size).toBe(ids.length);
		expect(container.textContent).toContain("Alpha");
		expect(container.textContent).toContain("Beta");
	});

	it("skips streaming fade-in while the chat entrance gate is quiet, and animates live chunks after", () => {
		let wallMs = 1_700_000_000_000;
		let monoMs = 10_000;
		const dateNow = vi.spyOn(Date, "now").mockImplementation(() => wallMs);
		const perfNow = vi.spyOn(performance, "now").mockImplementation(() => monoMs);
		try {
			const gate = createChatEntranceGate();
			gate.settled = true;
			const { container, rerender } = render(
				<ChatEntrance.Provider value={gate}><ChatMarkdown text="Hello" streaming /></ChatEntrance.Provider>,
			);
			// Catch-up chunk arriving right after open must not stamp animated spans.
			rerender(<ChatEntrance.Provider value={gate}><ChatMarkdown text="Hello world from catch-up" streaming /></ChatEntrance.Provider>);
			expect(container.querySelectorAll('[data-animated="true"]')).toHaveLength(0);

			// Once the open quiet window has elapsed, live chunks animate normally.
			wallMs += STREAM_OPEN_QUIET_MS + 50;
			rerender(<ChatEntrance.Provider value={gate}><ChatMarkdown text="Hello world from catch-up live token" streaming /></ChatEntrance.Provider>);
			const liveAnimated = container.querySelectorAll('[data-animated="true"]').length;
			expect(liveAnimated).toBeGreaterThan(0);

			// A later catch-up batch suppresses new fade-in spans again.
			gate.catchUpAt = monoMs;
			rerender(<ChatEntrance.Provider value={gate}><ChatMarkdown text="Hello world from catch-up live token synced silently" streaming /></ChatEntrance.Provider>);
			expect(container.querySelectorAll('[data-animated="true"]').length).toBeLessThanOrEqual(liveAnimated);
		} finally {
			dateNow.mockRestore();
			perfNow.mockRestore();
		}
	});

});


describe("ActivityTitle", () => {
	it("keeps code delimiters inside multi-backtick code spans", () => {
		const { container } = render(<ActivityTitle text={"Edit ``file`name.ts``"} />);
		expect(container.querySelector("code")).toHaveTextContent("file`name.ts");
	});

	it("keeps disclosure titles inline and non-interactive", () => {
		const { container } = render(
			<button><ActivityTitle text={'# **Edit** [file](https://example.com) `path.ts` ![image](https://example.com/image.png) <input autofocus />'} /></button>,
		);
		expect(screen.getByRole("button")).toHaveTextContent("Edit file path.ts");
		expect(container.querySelector("strong")).toHaveTextContent("Edit");
		expect(container.querySelector("a, img, input, p, h1, pre")).toBeNull();
	});
});


describe("ChatMarkdown math", () => {
	beforeAll(async () => {
		await import("../../lib/katex");
	});
	afterEach(() => useUiStore.setState({ renderMath: false }));

	it.each([false, true])("reads a formula in a cell as its source (streaming=%s)", async (streaming) => {
		useUiStore.setState({ renderMath: true });
		const { container } = render(<ChatMarkdown text={"| a | b |\n| --- | --- |\n| $\\frac{a+b}{c+d}$ | $a+b=c$ |\n\nend"} streaming={streaming} />);
		await waitFor(() => expect(container.querySelectorAll("td .katex")).toHaveLength(2));
		expect([...container.querySelectorAll("td")].map((cell) => cell.getAttribute("data-cell-wrap"))).toEqual([null, "never"]);
	});

	it("stops repairing a paused stream's prose once math turns it into a formula", async () => {
		const { container } = render(<ChatMarkdown text="Paused at $a~b$" streaming />);
		act(() => useUiStore.setState({ renderMath: true }));
		await waitFor(() => expect(container.querySelector('[data-math="inline"] .katex')).not.toBeNull());
		expect(container.querySelector("[data-tex]")).toHaveAttribute("data-tex", "a~b");
	});

	it("typesets the same formulas while streaming as once settled", async () => {
		useUiStore.setState({ renderMath: true });
		const text = "Euler $e^{i\\pi}+1=0$, \\(x^2\\), \\[y\\] and $$z$$.\n\n\\[\n\\int_0^1 x\\,dx\n\\]\n\n$$\nE=mc^2\n$$\n\n$$\n\nF=ma\n$$\n\n```math\na^2\n```\n\nCode `\\(no\\)` stays.\n\n```ts\nconst s = \"\\\\(no\\\\)\";\n```\n\n    \\(indented\\)\n\n> ~~~\n> \\(quoted\\)\n> ~~~\n\n\\[w\\]";
		const formulas = (container: HTMLElement) => [...container.querySelectorAll<HTMLElement>("[data-math]")].map((node) => `${node.dataset.math} ${node.dataset.tex} ${node.querySelector(".katex") ? "typeset" : "source"}`);
		const streamed = render(<ChatMarkdown text={text} streaming />).container;
		await waitFor(() => expect(streamed.querySelector(".katex")).not.toBeNull());
		const settled = render(<ChatMarkdown text={text} />).container;
		expect(formulas(streamed)).toEqual(formulas(settled));
		expect(formulas(streamed)).toHaveLength(9);
		expect(formulas(streamed)).toContain("display F=ma typeset");
		expect(streamed.querySelector("code")).toHaveTextContent("\\(no\\)");
		expect([...streamed.querySelectorAll("pre")].map((pre) => pre.textContent)).toEqual(['const s = "\\\\(no\\\\)";\n', "\\(indented\\)\n", "\\(quoted\\)\n"]);
	});

	it("typesets padded and digit-followed dollar formulas while streaming as once settled", async () => {
		useUiStore.setState({ renderMath: true });
		const text = "The result is $ x^2 $. Costs $5 and $10, $  w $ or $$ y $$.";
		const formulas = (container: HTMLElement) => [...container.querySelectorAll<HTMLElement>("[data-math]")].map((node) => `${node.dataset.math} ${node.dataset.tex} ${node.querySelector(".katex") ? "typeset" : "source"}`);
		const streamed = render(<ChatMarkdown text={text} streaming />).container;
		await waitFor(() => expect(streamed.querySelector(".katex")).not.toBeNull());
		const settled = render(<ChatMarkdown text={text} />).container;
		await waitFor(() => expect(settled.querySelector(".katex")).not.toBeNull());
		expect(formulas(streamed)).toEqual(formulas(settled));
		expect(formulas(settled)).toHaveLength(4);
	});

	it("leaves dollar signs as text while the setting is off", () => {
		const { container } = render(<ChatMarkdown text="Costs $5 and $10, or $x^2$." />);
		expect(container).toHaveTextContent("Costs $5 and $10, or $x^2$.");
		expect(container.querySelector("[data-math]")).toBeNull();
	});

	it("typesets inline and display formulas in every delimiter when on", async () => {
		useUiStore.setState({ renderMath: true });
		const { container } = render(
			<ChatMarkdown text={"Euler $e^{i\\pi}+1=0$ and \\(x^2\\).\n\n\\[\n\\int_0^1 x\\,dx\n\\]\n\n$$\nE=mc^2\n$$"} />,
		);
		await waitFor(() => expect(container.querySelectorAll('[data-math="inline"] .katex')).toHaveLength(2));
		expect(container.querySelectorAll('[data-math="display"] .katex-display')).toHaveLength(2);
		expect(container).not.toHaveTextContent("\\(");
	});

	it("typesets a ```math fence without the setting", async () => {
		const { container } = render(<ChatMarkdown text={"```math\na^2+b^2=c^2\n```"} />);
		await waitFor(() => expect(container.querySelector('[data-math="display"] .katex-display')).not.toBeNull());
		expect(container.querySelector("pre")).toBeNull();
	});

	it("shows the TeX source when KaTeX cannot parse it", async () => {
		useUiStore.setState({ renderMath: true });
		const { container } = render(<ChatMarkdown text={"Try $\\notacommand{x}$ and $y$."} />);
		await waitFor(() => expect(container.querySelector('[data-math="inline"] .katex')).not.toBeNull());
		expect(container.querySelectorAll('[data-math="inline"] .katex')).toHaveLength(1);
		expect(container).toHaveTextContent("$\\notacommand{x}$");
	});
});

describe("ChatLinkSessionScope", () => {
	it("points the path menu at the child session and keeps the parent's remote flag", () => {
		function Probe() {
			const scope = useContext(ChatPathMenuContext);
			return <span>{`${scope?.sessionId}:${scope?.remote}`}</span>;
		}
		rtlRender(
			<ChatLinkProvider sessionId="parent-1" sessionLinkHostId="h_b">
				<ChatLinkSessionScope sessionId="kid">
					<Probe />
				</ChatLinkSessionScope>
			</ChatLinkProvider>,
		);
		expect(screen.getByText("kid:true")).toBeInTheDocument();
	});
});

describe("ChatMarkdown settled LRU cache", () => {
	beforeEach(() => {
		resetSettledMarkdownCacheForTests();
		useUiStore.setState({ renderMath: false });
	});

	it("reuses cached settled markdown across remounts and isolates renderMath and sourceOffset keys", () => {
		const text = "## Summary\n\nCheck `src/app.ts:7` and [docs](https://example.com).";
		const first = render(<ChatMarkdown text={text} />);
		expect(getSettledMarkdownCacheStatsForTests().parses).toBe(1);
		first.unmount();

		const second = render(<ChatMarkdown text={text} />);
		expect(getSettledMarkdownCacheStatsForTests().parses).toBe(1);
		expect(screen.getByRole("heading", { name: "Summary" })).toBeInTheDocument();
		second.unmount();

		const offsetView = render(<ChatMarkdown text={text} sourceOffset={25} />);
		expect(getSettledMarkdownCacheStatsForTests().parses).toBe(2);
		expect(offsetView.container.querySelector("[data-excerpt-start]")).toHaveAttribute("data-excerpt-start", "28");
		offsetView.unmount();

		useUiStore.setState({ renderMath: true });
		const mathView = render(<ChatMarkdown text={text} />);
		expect(getSettledMarkdownCacheStatsForTests().parses).toBe(3);
		mathView.unmount();
	});

	it("bypasses the shared cache when custom remarkPlugins or rehypePlugins are passed", () => {
		const customRemark = () => (tree: unknown) => tree;
		const text = "Custom plugin text";
		const first = render(<ChatMarkdown text={text} remarkPlugins={[customRemark]} />);
		expect(getSettledMarkdownCacheStatsForTests().entries).toBe(0);
		expect(getSettledMarkdownCacheStatsForTests().parses).toBe(0);
		first.unmount();
	});

	it("evicts least-recently-used entries to stay within the character budget", () => {
		const chunkSize = Math.floor(SETTLED_MARKDOWN_CACHE_MAX_CHARS / 2) - 10;
		const a = `A${"a".repeat(chunkSize - 1)}`;
		const b = `B${"b".repeat(chunkSize - 1)}`;
		const c = `C${"c".repeat(chunkSize - 1)}`;

		const viewA = render(<ChatMarkdown text={a} />);
		viewA.unmount();
		const viewB = render(<ChatMarkdown text={b} />);
		viewB.unmount();
		expect(getSettledMarkdownCacheStatsForTests().parses).toBe(2);
		expect(getSettledMarkdownCacheStatsForTests().entries).toBe(2);
		expect(getSettledMarkdownCacheStatsForTests().chars).toBeLessThanOrEqual(SETTLED_MARKDOWN_CACHE_MAX_CHARS);

		const hitA = render(<ChatMarkdown text={a} />);
		hitA.unmount();
		expect(getSettledMarkdownCacheStatsForTests().parses).toBe(2);

		const viewC = render(<ChatMarkdown text={c} />);
		viewC.unmount();
		expect(getSettledMarkdownCacheStatsForTests().parses).toBe(3);
		expect(getSettledMarkdownCacheStatsForTests().chars).toBeLessThanOrEqual(SETTLED_MARKDOWN_CACHE_MAX_CHARS);

		const hitA2 = render(<ChatMarkdown text={a} />);
		hitA2.unmount();
		expect(getSettledMarkdownCacheStatsForTests().parses).toBe(3);

		const missB = render(<ChatMarkdown text={b} />);
		missB.unmount();
		expect(getSettledMarkdownCacheStatsForTests().parses).toBe(4);
	});

	it("keeps per-session callbacks, workspace paths, and session context fresh on cache hits", async () => {
		const text = "Open `src/app.ts:12`, [docs](https://example.com), and [worker](ao://sessions/proj/sess-1).";
		const openFileA = vi.fn();
		const openLinkA = vi.fn();
		const openSessionA = vi.fn();
		const openFileB = vi.fn();
		const openLinkB = vi.fn();
		const openSessionB = vi.fn();

		const sessionA = render(
			<ChatLinkProvider
				sessionId="sess-a"
				workspacePaths={["src/app.ts"]}
				onFileOpen={openFileA}
				onLinkOpen={openLinkA}
				onSessionLinkOpen={openSessionA}
			>
				<ChatMarkdown text={text} />
			</ChatLinkProvider>,
		);
		expect(getSettledMarkdownCacheStatsForTests().parses).toBe(1);
		await userEvent.click(screen.getByRole("button", { name: "Open src/app.ts in Files" }));
		await userEvent.click(screen.getByRole("link", { name: "docs" }));
		await userEvent.click(screen.getByRole("link", { name: "worker" }));
		expect(openFileA).toHaveBeenCalledExactlyOnceWith("src/app.ts", 12);
		expect(openLinkA).toHaveBeenCalledExactlyOnceWith("https://example.com");
		expect(openSessionA).toHaveBeenCalledExactlyOnceWith("ao://sessions/proj/sess-1");
		sessionA.unmount();

		const sessionB = render(
			<ChatLinkProvider
				sessionId="sess-b"
				workspacePaths={["src/app.ts"]}
				onFileOpen={openFileB}
				onLinkOpen={openLinkB}
				onSessionLinkOpen={openSessionB}
			>
				<ChatMarkdown text={text} />
			</ChatLinkProvider>,
		);
		expect(getSettledMarkdownCacheStatsForTests().parses).toBe(1);
		await userEvent.click(screen.getByRole("button", { name: "Open src/app.ts in Files" }));
		await userEvent.click(screen.getByRole("link", { name: "docs" }));
		await userEvent.click(screen.getByRole("link", { name: "worker" }));
		expect(openFileA).toHaveBeenCalledTimes(1);
		expect(openLinkA).toHaveBeenCalledTimes(1);
		expect(openSessionA).toHaveBeenCalledTimes(1);
		expect(openFileB).toHaveBeenCalledExactlyOnceWith("src/app.ts", 12);
		expect(openLinkB).toHaveBeenCalledExactlyOnceWith("https://example.com");
		expect(openSessionB).toHaveBeenCalledExactlyOnceWith("ao://sessions/proj/sess-1");
		sessionB.unmount();

		const sessionC = render(
			<ChatLinkProvider sessionId="sess-c" workspacePaths={[]} onFileOpen={vi.fn()}>
				<ChatMarkdown text={text} />
			</ChatLinkProvider>,
		);
		expect(getSettledMarkdownCacheStatsForTests().parses).toBe(1);
		expect(screen.queryByRole("button", { name: "Open src/app.ts in Files" })).not.toBeInTheDocument();
		sessionC.unmount();
	});
});
