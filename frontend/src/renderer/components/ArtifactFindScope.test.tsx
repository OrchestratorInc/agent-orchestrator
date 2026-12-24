import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useLayoutEffect, useRef } from "react";
import { flushSync } from "react-dom";
import userEvent from "@testing-library/user-event";
import { ArtifactFindScope, useArtifactFindRegistration } from "./ArtifactFindScope";
import { Dialog, DialogContent, DialogTitle } from "./ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "./ui/dropdown-menu";
import type { ArtifactFindAdapter, ArtifactFindResult } from "../lib/artifact-find";
import { artifactFindOwner } from "../lib/artifact-find-focus";
import { useKeybindingsStore } from "../stores/keybindings-store";

function Harness({ identity = "a", text = "hello hello", unavailable, dialog = false }: { identity?: string; text?: string; unavailable?: string; dialog?: boolean }) {
	return <div role={dialog ? "dialog" : undefined}>
		<ArtifactFindScope identity={identity}><p tabIndex={0} data-testid="content" data-artifact-find-content="" data-artifact-find-unavailable={unavailable}>{text}</p></ArtifactFindScope>
	</div>;
}
async function search(query = "hello") {
	fireEvent.pointerDown(screen.getByTestId("content"));
	fireEvent.keyDown(document.body, { key: "f", ctrlKey: true });
	const input = await screen.findByRole("searchbox", { name: "Find in artifact" });
	fireEvent.change(input, { target: { value: query } });
	return input;
}
beforeEach(() => {
	vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([{}] as unknown as DOMRectList);
	Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
	Object.defineProperty(Range.prototype, "getBoundingClientRect", { configurable: true, value: () => ({ top: 0, bottom: 10, left: 0, right: 10, width: 10, height: 10 }) });
	vi.stubGlobal("Highlight", class extends Set<Range> {});
	vi.stubGlobal("CSS", { ...CSS, escape: CSS.escape, highlights: new Map() });
	useKeybindingsStore.setState({ overrides: {} });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("find within a local artifact", () => {
	it.each(["chat-find-open", "artifact-find-open", "close", "disable", "unmount", "file", "query"])("invalidates pending work synchronously on %s", async (action) => {
		let finish!: (result: ArtifactFindResult) => void;
		let signal!: AbortSignal;
		const paint = vi.fn();
		const adapter: ArtifactFindAdapter = { search: vi.fn((_query: string, stop: AbortSignal) => { signal = stop; return new Promise<ArtifactFindResult>((resolve) => { finish = resolve; }); }) };
		function Document() {
			const register = useArtifactFindRegistration(), element = useRef<HTMLParagraphElement>(null);
			useLayoutEffect(() => element.current ? register?.(element.current, adapter) : undefined, [register]);
			return <p ref={element} data-testid="content">hello</p>;
		}
		const view = render(<ArtifactFindScope identity="a"><Document /></ArtifactFindScope>);
		const input = await search(); await waitFor(() => expect(adapter.search).toHaveBeenCalled());
		const resolveOld = finish, oldSignal = signal;
		await act(async () => {
			if (action.endsWith("-open")) document.dispatchEvent(new CustomEvent(action, { detail: document.body }));
			if (action === "close") fireEvent.click(screen.getByRole("button", { name: "Close find" }));
			if (action === "disable") flushSync(() => view.rerender(<ArtifactFindScope identity="a" enabled={false}><Document /></ArtifactFindScope>));
			if (action === "unmount") view.unmount();
			if (action === "file") flushSync(() => view.rerender(<ArtifactFindScope identity="b"><Document /></ArtifactFindScope>));
			if (action === "query") fireEvent.change(input, { target: { value: "other" } });
			resolveOld({ total: 1, paint, clear: vi.fn() });
			await Promise.resolve(); await Promise.resolve();
		});
		expect(oldSignal.aborted).toBe(true); expect(paint).not.toHaveBeenCalled();
	});
	it("leaves Find to a deeply focused shadow editor", () => {
		render(<ArtifactFindScope identity="editor"><div data-testid="editor-host" /></ArtifactFindScope>);
		const host = screen.getByTestId("editor-host"), shadow = host.attachShadow({ mode: "open" });
		shadow.innerHTML = '<input aria-label="Native editor">';
		shadow.querySelector("input")!.focus();
		const event = new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true, composed: true, cancelable: true });
		shadow.querySelector("input")!.dispatchEvent(event);
		expect(event.defaultPrevented).toBe(false); expect(screen.queryByRole("searchbox")).toBeNull();
	});
	it("preserves the iframe and its document when search is disabled and re-enabled", () => {
		const content = <iframe title="persistent document" />;
		const view = render(<ArtifactFindScope identity="html">{content}</ArtifactFindScope>);
		const frame = screen.getByTitle("persistent document") as HTMLIFrameElement;
		const doc = frame.contentDocument!;
		doc.body.innerHTML = '<input value="draft"><p>interactive state</p>';
		const post = vi.spyOn(frame.contentWindow!, "postMessage");
		view.rerender(<ArtifactFindScope identity="html" enabled={false}>{content}</ArtifactFindScope>);
		expect(screen.getByTitle("persistent document")).toBe(frame);
		expect(artifactFindOwner()).toBeUndefined();
		expect(post).toHaveBeenCalledWith(expect.objectContaining({ method: "ao/find-configure", params: expect.objectContaining({ bindings: [], open: false }) }), "*");
		expect(post).toHaveBeenCalledWith(expect.objectContaining({ method: "ao/find", params: expect.objectContaining({ query: "" }) }), "*");
		view.rerender(<ArtifactFindScope identity="html">{content}</ArtifactFindScope>);
		expect(frame.contentDocument).toBe(doc);
		expect(doc.querySelector("input")).toHaveValue("draft");
		expect(post.mock.calls.at(-1)?.[0].params.bindings.length).toBeGreaterThan(0);
	});
	it("aborts a pending adapter search when disabled and ignores its late result", async () => {
		let finish!: (result: ArtifactFindResult) => void;
		let signal!: AbortSignal;
		const paint = vi.fn();
		const adapter: ArtifactFindAdapter = { search: vi.fn((_query: string, stop: AbortSignal) => { signal = stop; return new Promise<ArtifactFindResult>((resolve) => { finish = resolve; }); }) };
		function Document() {
			const register = useArtifactFindRegistration(), element = useRef<HTMLParagraphElement>(null);
			useLayoutEffect(() => element.current ? register?.(element.current, adapter) : undefined, [register]);
			return <p ref={element} data-testid="content">hello</p>;
		}
		const view = render(<ArtifactFindScope identity="pdf"><Document /></ArtifactFindScope>);
		await search(); await waitFor(() => expect(adapter.search).toHaveBeenCalled());
		view.rerender(<ArtifactFindScope identity="pdf" enabled={false}><Document /></ArtifactFindScope>);
		expect(signal.aborted).toBe(true);
		await act(async () => finish({ total: 2, paint, clear: vi.fn() }));
		expect(paint).not.toHaveBeenCalled(); expect(screen.queryByRole("searchbox")).toBeNull();
	});
	it("dismisses a portalled menu, then Find, then its real dialog on separate Escapes", async () => {
		const user = userEvent.setup();
		render(<Dialog defaultOpen><DialogContent aria-describedby={undefined}><DialogTitle>Artifact</DialogTitle>
			<ArtifactFindScope identity="menu"><p data-testid="content" data-artifact-find-content="">hello hello</p>
				<DropdownMenu><DropdownMenuTrigger>Actions</DropdownMenuTrigger><DropdownMenuContent><DropdownMenuItem>Action</DropdownMenuItem></DropdownMenuContent></DropdownMenu>
			</ArtifactFindScope>
		</DialogContent></Dialog>);
		await search(); await screen.findByText("1/2");
		await user.click(screen.getByRole("button", { name: "Actions" }));
		await screen.findByRole("menuitem", { name: "Action" });
		await user.keyboard("{Escape}");
		expect(screen.queryByRole("menu")).toBeNull(); expect(screen.getByRole("searchbox")).toHaveValue("hello"); expect(screen.getByRole("dialog")).toBeInTheDocument();
		await user.keyboard("{Escape}");
		expect(screen.queryByRole("searchbox")).toBeNull(); expect(screen.getByRole("dialog")).toBeInTheDocument();
		await user.keyboard("{Escape}"); expect(screen.queryByRole("dialog")).toBeNull();
	});
	it("yields Escape to native prevention and IME composition", async () => {
		render(<Harness />); const input = await search(); await screen.findByText("1/2");
		const prevented = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }); prevented.preventDefault();
		fireEvent(input, prevented); expect(screen.getByRole("searchbox")).toBe(input);
		fireEvent.keyDown(input, { key: "Escape", isComposing: true }); expect(screen.getByRole("searchbox")).toBe(input);
		fireEvent.compositionStart(input); fireEvent.keyDown(input, { key: "Escape" }); expect(screen.getByRole("searchbox")).toBe(input);
		fireEvent.compositionEnd(input); fireEvent.keyDown(input, { key: "Escape" }); expect(screen.queryByRole("searchbox")).toBeNull();
	});
	it("opens only on the shortcut and navigates and wraps matches", async () => {
		render(<Harness />);
		expect(screen.queryByRole("searchbox")).toBeNull();
		const input = await search();
		await screen.findByText("1/2");
		fireEvent.keyDown(input, { key: "Enter" }); expect(screen.getByText("2/2")).toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: "Next match" })); expect(screen.getByText("1/2")).toBeInTheDocument();
		fireEvent.keyDown(input, { key: "Enter", shiftKey: true }); expect(screen.getByText("2/2")).toBeInTheDocument();
	});
	it("retains the query across files and resets the active match", async () => {
		const view = render(<Harness />);
		const input = await search(); await screen.findByText("1/2");
		fireEvent.keyDown(input, { key: "Enter" });
		view.rerender(<Harness identity="b" text="hello three hello hello" />);
		await screen.findByText("1/3"); expect(input).toHaveValue("hello");
	});
	it("closes Find before a dialog handles Escape, restoring focus", async () => {
		const escaped = vi.fn();
		render(<div onKeyDown={escaped}><Harness dialog /></div>);
		act(() => screen.getByTestId("content").focus());
		const input = await search(); await screen.findByText("1/2");
		escaped.mockClear(); fireEvent.keyDown(input, { key: "Escape" });
		expect(screen.queryByRole("searchbox")).toBeNull(); expect(escaped).not.toHaveBeenCalled();
		expect(screen.getByTestId("content")).toHaveFocus();
	});
	it("reports preview limits instead of a complete-file count", async () => {
		render(<Harness unavailable="partial" />); await search();
		await screen.findByText(/Search is incomplete/); expect(screen.queryByText("1/2")).toBeNull();
	});
	it("updates matches after document content changes", async () => {
		const view = render(<Harness />); await search(); await screen.findByText("1/2");
		view.rerender(<Harness text="hello" />);
		await screen.findByText("1/1");
	});
	it("finishes a slow search while content keeps changing, then refreshes once without clearing", async () => {
		const finishers: Array<(result: ArtifactFindResult) => void> = [], signals: AbortSignal[] = [];
		const firstClear = vi.fn(), paints: number[] = [];
		const adapter: ArtifactFindAdapter = { search: vi.fn((_query: string, stop: AbortSignal) => { signals.push(stop); return new Promise<ArtifactFindResult>((resolve) => { finishers.push(resolve); }); }) };
		function Document() {
			const register = useArtifactFindRegistration(), element = useRef<HTMLParagraphElement>(null);
			useLayoutEffect(() => element.current ? register?.(element.current, adapter) : undefined, [register]);
			return <p ref={element} data-testid="content">hello</p>;
		}
		render(<ArtifactFindScope identity="ticker"><Document /></ArtifactFindScope>);
		await search(); await waitFor(() => expect(adapter.search).toHaveBeenCalledTimes(1));
		// A ticker edits the document every 50 ms, longer than the refresh interval.
		const content = screen.getByTestId("content"); let tick = 0;
		const ticker = setInterval(() => { content.dataset.tick = String(++tick); content.className = `tick-${tick}`; }, 50);
		try {
			await act(() => new Promise((resolve) => setTimeout(resolve, 350)));
			expect(signals[0].aborted).toBe(false); expect(adapter.search).toHaveBeenCalledTimes(1);
			await act(async () => { finishers[0]({ total: 2, paint: (selected) => paints.push(selected), clear: firstClear }); });
			expect(await screen.findByText("1/2")).toBeInTheDocument(); expect(paints).toEqual([0]);
			// The stale result triggers exactly one fresh search; the old count and highlights stay meanwhile.
			await waitFor(() => expect(adapter.search).toHaveBeenCalledTimes(2));
			expect(screen.getByText("1/2")).toBeInTheDocument(); expect(firstClear).not.toHaveBeenCalled();
			await act(async () => { finishers[1]({ total: 3, paint: (selected) => paints.push(selected), clear: vi.fn() }); });
			expect(await screen.findByText("1/3")).toBeInTheDocument();
		} finally { clearInterval(ticker); }
	});
	describe("while a refresh is replacing the result", () => {
		function setup() {
			const finishers: Array<(result: ArtifactFindResult) => void> = [], failures: Array<(error: Error) => void> = [];
			const adapter: ArtifactFindAdapter = { search: vi.fn(() => new Promise<ArtifactFindResult>((resolve, reject) => { finishers.push(resolve); failures.push(reject); })) };
			function Document() {
				const register = useArtifactFindRegistration(), element = useRef<HTMLParagraphElement>(null);
				useLayoutEffect(() => element.current ? register?.(element.current, adapter) : undefined, [register]);
				return <div><p ref={element} data-testid="content">hello</p><img alt="" data-testid="image" /></div>;
			}
			render(<ArtifactFindScope identity="refresh"><Document /></ArtifactFindScope>);
			// Edit the document once, then wait for the refresh search it starts.
			const refresh = async () => { screen.getByTestId("content").textContent = "hello again"; await waitFor(() => expect(adapter.search).toHaveBeenCalledTimes(2)); };
			return { adapter, finishers, failures, refresh };
		}
		it("applies Previous/Next pressed during the refresh once it paints", async () => {
			const { finishers, refresh } = setup();
			await search(); await waitFor(() => expect(finishers).toHaveLength(1));
			await act(async () => { finishers[0]({ total: 3, paint: vi.fn(), clear: vi.fn() }); });
			await screen.findByText("1/3");
			await refresh();
			fireEvent.click(screen.getByRole("button", { name: "Next match" }));
			expect(screen.getByText("2/3")).toBeInTheDocument();
			const paint = vi.fn();
			await act(async () => { finishers[1]({ total: 3, active: 0, paint, clear: vi.fn() }); });
			expect(paint).toHaveBeenLastCalledWith(1, true); expect(screen.getByText("2/3")).toBeInTheDocument();
		});
		it("clears the previous highlights when the refresh fails", async () => {
			const { finishers, failures, refresh } = setup();
			await search(); await waitFor(() => expect(finishers).toHaveLength(1));
			const clear = vi.fn();
			await act(async () => { finishers[0]({ total: 2, paint: vi.fn(), clear }); });
			await screen.findByText("1/2");
			await refresh(); expect(clear).not.toHaveBeenCalled();
			await act(async () => { failures[1](new Error("refresh failed")); });
			expect(clear).toHaveBeenCalled(); expect(await screen.findByText(/Could not search this artifact/)).toBeInTheDocument();
		});
		it("clears the highlights still on screen when Find closes before the refresh lands", async () => {
			// A PDF paints with its own engine, so only the result it returned can clear them.
			const { finishers, refresh } = setup();
			await search(); await waitFor(() => expect(finishers).toHaveLength(1));
			const clear = vi.fn();
			await act(async () => { finishers[0]({ total: 2, paint: vi.fn(), clear }); });
			await screen.findByText("1/2");
			await refresh(); expect(clear).not.toHaveBeenCalled();
			fireEvent.click(screen.getByRole("button", { name: "Close find" }));
			expect(clear).toHaveBeenCalled(); expect(screen.queryByRole("searchbox")).toBeNull();
		});
		it("does not restart Find when an image inside the reader loads", async () => {
			const { adapter, finishers } = setup();
			await search(); await waitFor(() => expect(finishers).toHaveLength(1));
			const clear = vi.fn();
			await act(async () => { finishers[0]({ total: 2, paint: vi.fn(), clear }); });
			await screen.findByText("1/2");
			fireEvent.load(screen.getByTestId("image"));
			await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
			expect(clear).not.toHaveBeenCalled(); expect(adapter.search).toHaveBeenCalledTimes(1); expect(screen.getByText("1/2")).toBeInTheDocument();
		});
	});
	it("reconfigures frames only when an iframe is added", async () => {
		function Reader({ frames }: { frames: number }) {
			return <ArtifactFindScope identity="html"><p data-testid="text">text</p>{Array.from({ length: frames }, (_, index) => <iframe key={index} title={`frame-${index}`} />)}</ArtifactFindScope>;
		}
		const view = render(<Reader frames={1} />);
		const post = vi.spyOn((screen.getByTitle("frame-0") as HTMLIFrameElement).contentWindow!, "postMessage");
		const configures = () => post.mock.calls.filter(([message]) => message.method === "ao/find-configure").length;
		// The frame's own load event reconfigures it; let that settle first.
		await act(() => new Promise((resolve) => setTimeout(resolve, 50))); post.mockClear();
		screen.getByTestId("text").append(document.createElement("span"));
		await act(async () => { await Promise.resolve(); });
		expect(configures()).toBe(0);
		view.rerender(<Reader frames={2} />);
		await waitFor(() => expect(configures()).toBeGreaterThan(0));
	});
	it("keeps the active table occurrence when rows are sorted", async () => {
		render(<ArtifactFindScope identity="table"><table data-testid="content" data-artifact-find-content=""><tbody><tr><td>hello first</td></tr><tr><td>hello second</td></tr></tbody></table></ArtifactFindScope>);
		const input = await search(); await screen.findByText("1/2");
		fireEvent.keyDown(input, { key: "Enter" }); expect(screen.getByText("2/2")).toBeInTheDocument();
		const body = screen.getByTestId("content").querySelector("tbody")!;
		act(() => { body.prepend(body.lastElementChild!); });
		await screen.findByText("1/2");
		expect((CSS.highlights.get("artifact-find-active") as unknown as Set<Range>).values().next().value?.startContainer.parentElement?.textContent).toBe("hello second");
	});
	it("gives the last used pane Find and yields to editing", async () => {
		render(<><Harness /><div data-chat-find-scope=""><button>Chat</button></div></>);
		fireEvent.pointerDown(screen.getByTestId("content")); expect(artifactFindOwner()).toBeDefined();
		fireEvent.pointerDown(screen.getByRole("button", { name: "Chat" })); expect(artifactFindOwner()).toBeUndefined();
		const editor = document.createElement("div"); editor.className = "cm-editor"; editor.tabIndex = 0;
		screen.getByTestId("content").append(editor); act(() => editor.focus());
		expect(artifactFindOwner()).toBeUndefined();
	});
	it("claims Find when the pointer targets code inside a shadow root", async () => {
		render(<Harness />);
		const host = document.createElement("diffs-container");
		screen.getByTestId("content").append(host);
		const shadow = host.attachShadow({ mode: "open" });
		const code = document.createElement("span"); code.textContent = "shadow needle"; shadow.append(code);
		code.dispatchEvent(new Event("pointerdown", { bubbles: true, composed: true }));
		fireEvent.keyDown(document.body, { key: "f", ctrlKey: true });
		const input = await screen.findByRole("searchbox", { name: "Find in artifact" });
		fireEvent.change(input, { target: { value: "needle" } });
		await screen.findByText("1/1");
	});
	it("ignores another frame and stale request results", async () => {
		const view = render(<ArtifactFindScope identity="html"><iframe title="document" /></ArtifactFindScope>);
		const frame = screen.getByTitle("document") as HTMLIFrameElement;
		const post = vi.spyOn(frame.contentWindow!, "postMessage");
		fireEvent.pointerDown(frame); fireEvent.keyDown(document.body, { key: "f", ctrlKey: true });
		const input = await screen.findByRole("searchbox"); fireEvent.change(input, { target: { value: "hello" } });
		await waitFor(() => expect(post.mock.calls.some(([message]) => message.method === "ao/find" && message.params.query === "hello")).toBe(true));
		const request = post.mock.calls.findLast(([message]) => message.method === "ao/find" && message.params.query === "hello")![0];
		const data = { jsonrpc: "2.0", method: "ao/find-result", params: { generation: request.params.generation, total: 3 } };
		act(() => window.dispatchEvent(new MessageEvent("message", { source: window, data })));
		expect(screen.queryByText("1/3")).toBeNull();
		act(() => window.dispatchEvent(new MessageEvent("message", { source: frame.contentWindow!, data })));
		await screen.findByText("1/3"); view.unmount();
	});
	it("limits the bridge timeout to acknowledgement and invalidates results on frame reload", async () => {
		const originalTimeout = window.setTimeout.bind(window), clear = vi.spyOn(window, "clearTimeout");
		const timers: number[] = [];
		vi.spyOn(window, "setTimeout").mockImplementation(((callback: TimerHandler, delay?: number, ...args: unknown[]) => {
			const timer = originalTimeout(callback, delay, ...args);
			if (delay === 5000) timers.push(timer);
			return timer;
		}) as typeof window.setTimeout);
		render(<ArtifactFindScope identity="html"><iframe title="document" /></ArtifactFindScope>);
		const frame = screen.getByTitle("document") as HTMLIFrameElement, post = vi.spyOn(frame.contentWindow!, "postMessage");
		fireEvent.pointerDown(frame); fireEvent.keyDown(document.body, { key: "f", ctrlKey: true });
		fireEvent.change(await screen.findByRole("searchbox"), { target: { value: "hello" } });
		await waitFor(() => expect(timers.length).toBeGreaterThan(0));
		const request = post.mock.calls.findLast(([message]) => message.method === "ao/find" && message.params.query === "hello")![0];
		const started = { jsonrpc: "2.0", method: "ao/find-started", params: { generation: request.params.generation } };
		clear.mockClear(); act(() => window.dispatchEvent(new MessageEvent("message", { source: window, data: started })));
		expect(clear).not.toHaveBeenCalledWith(timers.at(-1));
		act(() => window.dispatchEvent(new MessageEvent("message", { source: frame.contentWindow!, data: started })));
		expect(clear).toHaveBeenCalledWith(timers.at(-1));
		fireEvent.load(frame);
		const obsolete = { jsonrpc: "2.0", method: "ao/find-result", params: { generation: request.params.generation, total: 7 } };
		act(() => window.dispatchEvent(new MessageEvent("message", { source: frame.contentWindow!, data: obsolete })));
		expect(screen.queryByText("1/7")).toBeNull();
		expect(post.mock.calls.some(([message]) => message.method === "ao/find-cancel")).toBe(true);
	});
});
