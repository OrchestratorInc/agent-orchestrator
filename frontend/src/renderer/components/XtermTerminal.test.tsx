import { act, createEvent, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ILink } from "@xterm/xterm";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { TerminalMux } from "../lib/terminal-mux";
import type { WorkspaceSession } from "../types/workspace";
import { markTerminalHandleFresh } from "../lib/fresh-terminal-handles";
import { resetWakeKeysForTests, WAKE_KEYS_DROPPED_NOTICE, WAKE_KEYS_MAX_AGE_MS } from "../lib/terminal-wake-keys";
import { useTerminalSession, type AttachableTerminal } from "../hooks/useTerminalSession";
import { useUiStore } from "../stores/ui-store";
import { contrastRatio, mixColor } from "../lib/theme-color";
import { safeTerminalFind } from "./TerminalSearch";
import { XtermTerminal } from "./XtermTerminal";

const state = vi.hoisted(() => ({
	fit: vi.fn(),
	lifecycle: [] as string[],
	linkHandler: null as null | ((event: MouseEvent, uri: string) => void),
	queueViewportSyncOnOpen: false,
	sessionLinkProvider: null as null | {
		provideLinks: (
			line: number,
			callback: (
				links?: Array<{
					text: string;
					range: { start: { x: number; y: number }; end: { x: number; y: number } };
					activate: (event: MouseEvent) => void;
				}>,
			) => void,
		) => void;
	},
	searchAddon: null as null | {
		clearDecorations: ReturnType<typeof vi.fn>;
		findNext: ReturnType<typeof vi.fn>;
		findPrevious: ReturnType<typeof vi.fn>;
		resultListeners: Set<(results: { resultCount: number; resultIndex: number }) => void>;
	},
	mouseMoveListener: vi.fn(),
	lastTerminal: null as null | {
		write(data: Uint8Array, done?: () => void): void;
		cols: number;
		screenElement: HTMLElement;
		keyHandler?: (event: KeyboardEvent) => boolean;
		wheelHandler?: (event: WheelEvent) => boolean;
		selection: string;
		options: Record<string, unknown>;
		rows: number;
		dimensions?: { css: { cell: { width: number; height: number } } };
		resize: ReturnType<typeof vi.fn>;
		modes: { bracketedPasteMode: boolean; mouseTrackingMode: string };
		buffer: {
			active: {
				baseY: number;
				type: string;
				viewportY: number;
				length: number;
				getNullCell: () => {
					chars: string;
					width: number;
					getChars: () => string;
					getWidth: () => number;
				};
				getLine: (
					row: number,
				) =>
					| {
							translateToString: (trimRight: boolean, startColumn?: number, endColumn?: number) => string;
							isWrapped: boolean;
							length?: number;
							getCell?: (column: number, cell: { chars: string; width: number }) => unknown;
					  }
					| undefined;
			};
		};
		bufferLines: Array<{
			translateToString: (trimRight: boolean, startColumn?: number, endColumn?: number) => string;
			isWrapped: boolean;
		}>;
		selectionRange?: { start: { x: number; y: number }; end: { x: number; y: number } };
		getSelectionPosition():
			| { start: { x: number; y: number }; end: { x: number; y: number } }
			| undefined;
		scrollLines: ReturnType<typeof vi.fn>;
		scrollToBottom: ReturnType<typeof vi.fn>;
		scrollToLine: ReturnType<typeof vi.fn>;
		refresh: ReturnType<typeof vi.fn>;
		clear: ReturnType<typeof vi.fn>;
		dispose: ReturnType<typeof vi.fn>;
		focus: ReturnType<typeof vi.fn>;
		selectAll: ReturnType<typeof vi.fn>;
		dataListeners: Set<(data: string) => void>;
		binaryListeners: Set<(data: string) => void>;
		oscHandlers: Map<number, (data: string) => boolean>;
		renderListeners: Set<() => void>;
		csiHandlers: Array<{
			callback: (params: (number | number[])[]) => boolean | Promise<boolean>;
			id: { final: string; intermediates?: string; prefix?: string };
		}>;
		keyListeners: Set<(event: { key: string }) => void>;
		selectionListeners: Set<() => void>;
		scrollListeners: Set<() => void>;
		_core: {
			element: {
				classList: { add: ReturnType<typeof vi.fn>; remove: ReturnType<typeof vi.fn> };
				getBoundingClientRect: () => DOMRect;
			};
			viewport: { scrollBarWidth: number };
			_selectionService: {
				enable: ReturnType<typeof vi.fn>;
				disable: ReturnType<typeof vi.fn>;
				shouldForceSelection: (event: MouseEvent) => boolean;
				_mouseMoveListener?: EventListener;
				_dragScrollAmount?: number;
			};
		};
	},
}));

vi.mock("@xterm/xterm", () => ({
	Terminal: class FakeTerminal {
		options: Record<string, unknown>;
		cols = 80;
		screenElement = Object.assign(document.createElement("div"), {
			getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 240 }) as DOMRect,
		});
		rows = 24;
		dimensions?: { css: { cell: { width: number; height: number } } };
		resize = vi.fn((cols: number, rows: number) => { this.cols = cols; this.rows = rows; });
		selection = "";
		keyHandler?: (event: KeyboardEvent) => boolean;
		wheelHandler?: (event: WheelEvent) => boolean;
		modes = { bracketedPasteMode: false, mouseTrackingMode: "vt200" };
		bufferLines: Array<{
			translateToString: (trimRight: boolean, startColumn?: number, endColumn?: number) => string;
			isWrapped: boolean;
		}> = [];
		buffer = {
			active: {
				baseY: 0,
				type: "normal",
				viewportY: 0,
				length: 1,
				getNullCell: () => ({
					chars: "",
					width: 1,
					getChars() {
						return this.chars;
					},
					getWidth() {
						return this.width;
					},
				}),
				getLine: (row: number) => this.bufferLines[row],
			},
		};
		selectionRange?: { start: { x: number; y: number }; end: { x: number; y: number } };
		getSelectionPosition() {
			return this.selectionRange;
		}
		scrollLines = vi.fn();
		scrollToBottom = vi.fn();
		scrollToLine = vi.fn();
		refresh = vi.fn();
		clear = vi.fn();
		focus = vi.fn();
		selectAll = vi.fn();
		dataListeners = new Set<(data: string) => void>();
		binaryListeners = new Set<(data: string) => void>();
		oscHandlers = new Map<number, (data: string) => boolean>();
		renderListeners = new Set<() => void>();
		csiHandlers: Array<{
			callback: (params: (number | number[])[]) => boolean | Promise<boolean>;
			id: { final: string; intermediates?: string; prefix?: string };
		}> = [];
		parser = {
			registerOscHandler: (ident: number, callback: (data: string) => boolean) => {
				this.oscHandlers.set(ident, callback);
				return { dispose: () => this.oscHandlers.delete(ident) };
			},
			registerCsiHandler: (
				id: { final: string; intermediates?: string; prefix?: string },
				callback: (params: (number | number[])[]) => boolean | Promise<boolean>,
			) => {
				const handler = { callback, id };
				this.csiHandlers.push(handler);
				return {
					dispose: () => {
						this.csiHandlers = this.csiHandlers.filter((candidate) => candidate !== handler);
					},
				};
			},
		};
		keyListeners = new Set<(event: { key: string }) => void>();
		selectionListeners = new Set<() => void>();
		scrollListeners = new Set<() => void>();
		writeBuffer = "";
		_core = {
			element: {
				classList: { add: vi.fn(), remove: vi.fn() },
				getBoundingClientRect: () => ({ left: 0, right: 800 }) as DOMRect,
			},
			viewport: { scrollBarWidth: 15 },
			_selectionService: {
				enable: vi.fn(),
				disable: vi.fn(),
				shouldForceSelection: () => false,
				_mouseMoveListener: state.mouseMoveListener,
				_dragScrollAmount: 0,
			},
		};

		constructor(options: Record<string, unknown>) {
			this.options = options;
			state.lastTerminal = this;
		}

		loadAddon() {}
		open(host: HTMLElement) {
			host.appendChild(document.createElement("textarea"));
			if (state.queueViewportSyncOnOpen) {
				window.setTimeout(() => state.lifecycle.push("viewport-sync"), 0);
			}
		}
		write(data: Uint8Array, done?: () => void) {
			this.writeBuffer += new TextDecoder().decode(data);
			if (this.writeBuffer.includes("\x1b[6n")) {
				this.dataListeners.forEach((listener) => listener("\x1b[7;21R"));
				this.writeBuffer = "";
			}
			done?.();
		}
		writeln() {}
		dispose = vi.fn(() => {
			state.lifecycle.push("dispose");
		});
		onData(listener: (data: string) => void) {
			this.dataListeners.add(listener);
			return { dispose: () => this.dataListeners.delete(listener) };
		}
		onBinary(listener: (data: string) => void) {
			this.binaryListeners.add(listener);
			return { dispose: () => this.binaryListeners.delete(listener) };
		}
		onResize() {
			return { dispose: () => undefined };
		}
		onRender(listener: () => void) {
			this.renderListeners.add(listener);
			return { dispose: () => this.renderListeners.delete(listener) };
		}
		onScroll(listener: () => void) {
			this.scrollListeners.add(listener);
			return { dispose: () => this.scrollListeners.delete(listener) };
		}
		onKey(listener: (event: { key: string }) => void) {
			this.keyListeners.add(listener);
			return { dispose: () => this.keyListeners.delete(listener) };
		}
		onSelectionChange(listener: () => void) {
			this.selectionListeners.add(listener);
			return { dispose: () => this.selectionListeners.delete(listener) };
		}
		hasSelection() {
			return this.selection.length > 0;
		}
		getSelection() {
			return this.selection;
		}
		attachCustomKeyEventHandler(listener: (event: KeyboardEvent) => boolean) {
			this.keyHandler = listener;
		}
		attachCustomWheelEventHandler(listener: (event: WheelEvent) => boolean) {
			this.wheelHandler = listener;
		}
		registerLinkProvider(provider: typeof state.sessionLinkProvider) {
			state.sessionLinkProvider = provider;
			return { dispose: () => undefined };
		}
		unicode = { activeVersion: "" };
	},
}));

vi.mock("@xterm/addon-fit", () => ({
	FitAddon: class FakeFitAddon {
		proposeDimensions() {
			return state.fit();
		}
	},
}));

vi.mock("@xterm/addon-search", () => ({
	SearchAddon: class FakeSearchAddon {
		clearDecorations = vi.fn();
		findNext = vi.fn(() => true);
		findPrevious = vi.fn(() => true);
		resultListeners = new Set<(results: { resultCount: number; resultIndex: number }) => void>();

		constructor() {
			state.searchAddon = this;
		}

		onDidChangeResults(listener: (results: { resultCount: number; resultIndex: number }) => void) {
			this.resultListeners.add(listener);
			return { dispose: () => this.resultListeners.delete(listener) };
		}
	},
}));

vi.mock("@xterm/addon-unicode11", () => ({
	Unicode11Addon: class FakeUnicode11Addon {},
}));

vi.mock("@xterm/addon-web-links", () => ({
	WebLinksAddon: class FakeWebLinksAddon {
		constructor(handler?: (event: MouseEvent, uri: string) => void) {
			state.linkHandler = handler ?? null;
		}
	},
}));

vi.mock("@xterm/addon-webgl", () => ({
	WebglAddon: class FakeWebglAddon {
		onContextLoss() {}
		dispose() {}
	},
}));

function setNavigatorPlatform(platform: string) {
	Object.defineProperty(window.navigator, "platform", {
		configurable: true,
		value: platform,
	});
	Object.defineProperty(window.navigator, "userAgentData", {
		configurable: true,
		value: { platform },
	});
}

type TestBufferCell = { chars: string; width: number };

function asciiCells(text: string): TestBufferCell[] {
	return [...text].map((chars) => ({ chars, width: 1 }));
}

function testBufferLine(cells: TestBufferCell[], isWrapped = false) {
	return {
		isWrapped,
		length: cells.length,
		getCell(column: number, target: { chars: string; width: number }) {
			const cell = cells[column];
			if (!cell) return undefined;
			target.chars = cell.chars;
			target.width = cell.width;
			return target;
		},
		translateToString(trimRight: boolean, startColumn = 0, endColumn = cells.length) {
			const text = cells
				.slice(startColumn, endColumn)
				.filter((cell) => cell.width > 0)
				.map((cell) => cell.chars || " ")
				.join("");
			return trimRight ? text.trimEnd() : text;
		},
	};
}

describe("XtermTerminal", () => {
	it("reports visible text only after xterm renders nonblank cells", () => {
		const onVisibleContent = vi.fn();
		render(<XtermTerminal onVisibleContent={onVisibleContent} theme="dark" />);
		const terminal = state.lastTerminal!;
		terminal.bufferLines = [{ translateToString: () => "   ", isWrapped: false }];
		act(() => terminal.renderListeners.forEach((listener) => listener()));
		expect(onVisibleContent).not.toHaveBeenCalled();
		terminal.bufferLines = [{ translateToString: () => "Codex", isWrapped: false }];
		act(() => terminal.renderListeners.forEach((listener) => listener()));
		expect(onVisibleContent).toHaveBeenCalledTimes(1);
		act(() => terminal.renderListeners.forEach((listener) => listener()));
		expect(onVisibleContent).toHaveBeenCalledTimes(1);
	});
	beforeEach(() => {
		state.fit.mockReset();
		state.lifecycle.length = 0;
		state.lastTerminal = null;
		state.linkHandler = null;
		state.queueViewportSyncOnOpen = false;
		state.sessionLinkProvider = null;
		state.searchAddon = null;
		state.mouseMoveListener.mockClear();
		setNavigatorPlatform("Linux x86_64");
		window.ao!.clipboard.writeText = vi.fn().mockResolvedValue(undefined);
		window.ao!.clipboard.readText = vi.fn().mockResolvedValue("");
		window.ao!.terminal.setFocused = vi.fn();
		window.ao!.terminal.onFontSizeShortcut = () => () => undefined;
		localStorage.removeItem("ao.terminalClickMode");
		localStorage.removeItem("ao.terminalSelectHintShown");
		useUiStore.setState({ terminalClickMode: "app", terminalSelectHintShown: false });
	});

	// FitAddon proposes its 2-column minimum for a host with no layout box (a
	// tab parked before it was laid out). Adopting it would start the shell at
	// 2 columns.
	it("never adopts a fitted grid from a host with no layout box", async () => {
		state.fit.mockReturnValue({ cols: 2, rows: 5 });
		let terminal!: AttachableTerminal;
		render(<XtermTerminal theme="dark" onReady={(ready) => { terminal = ready; }} />);

		act(() => { window.dispatchEvent(new Event("resize")); });
		await act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)); });

		expect(state.lastTerminal!.resize).not.toHaveBeenCalledWith(2, 5);
		expect(terminal.hasMeasuredGrid).toBe(false);
	});

	it("publishes its first measured grid even when it equals xterm's default", async () => {
		const width = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
		const height = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
		try {
			let terminal!: AttachableTerminal;
			const onVisibleSize = vi.fn();
			render(<XtermTerminal theme="dark" onVisibleSize={onVisibleSize} onReady={(ready) => { terminal = ready; }} />);
			const { cols, rows } = state.lastTerminal!;
			state.fit.mockReturnValue({ cols, rows });

			await waitFor(() => expect(onVisibleSize).toHaveBeenCalledWith(cols, rows));
			expect(terminal.hasMeasuredGrid).toBe(true);
			expect(state.lastTerminal!.resize).not.toHaveBeenCalled();
		} finally {
			width.mockRestore();
			height.mockRestore();
		}
	});

	it("coalesces live terminal resize observer deliveries into the next frame", () => {
		const callbacks: ResizeObserverCallback[] = [];
		const frames: FrameRequestCallback[] = [];
		const originalResizeObserver = window.ResizeObserver;
		const requestAnimationFrameSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
			frames.push(callback);
			return frames.length;
		});
		class CapturingResizeObserver implements ResizeObserver {
			constructor(callback: ResizeObserverCallback) {
				callbacks.push(callback);
			}
			disconnect() {}
			observe() {}
			unobserve() {}
		}
		Object.defineProperty(window, "ResizeObserver", {
			configurable: true,
			writable: true,
			value: CapturingResizeObserver,
		});
		const width = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
		const height = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
		try {
			render(
				<div data-terminal-live-resize="true">
					<XtermTerminal theme="dark" />
				</div>,
			);
			state.fit.mockClear();
			frames.length = 0;

			act(() => callbacks.at(-1)?.([], {} as ResizeObserver));
			act(() => callbacks.at(-1)?.([], {} as ResizeObserver));

			expect(state.fit).not.toHaveBeenCalled();
			expect(frames).toHaveLength(1);
			act(() => frames.shift()?.(performance.now()));
			expect(state.fit).toHaveBeenCalledTimes(1);
		} finally {
			width.mockRestore();
			height.mockRestore();
			requestAnimationFrameSpy.mockRestore();
			Object.defineProperty(window, "ResizeObserver", {
				configurable: true,
				writable: true,
				value: originalResizeObserver,
			});
		}
	});

	it.each([
		["Linux x86_64", 100],
		["MacIntel", 99],
	])("resizes before paint from the observer box on %s without reading layout", (platform, cols) => {
		setNavigatorPlatform(platform);
		const callbacks: ResizeObserverCallback[] = [];
		const original = window.ResizeObserver;
		class CapturingResizeObserver implements ResizeObserver {
			constructor(callback: ResizeObserverCallback) { callbacks.push(callback); }
			disconnect() {}
			observe() {}
			unobserve() {}
		}
		window.ResizeObserver = CapturingResizeObserver;
		try {
			const { container, rerender } = render(<XtermTerminal theme="dark" />);
			const host = container.querySelector(".terminal-xterm-host")!;
			const terminal = state.lastTerminal!;
			terminal.dimensions = { css: { cell: { width: 8, height: 16 } } };
			const entry = (width: number, height = 640) => [{ target: host, contentRect: { width, height } }] as ResizeObserverEntry[];
			const styleSpy = vi.spyOn(window, "getComputedStyle");
			const rectSpy = vi.spyOn(host, "getBoundingClientRect");
			state.fit.mockClear();
			try {
				act(() => callbacks.at(-1)?.(entry(800.9), {} as ResizeObserver));
				expect(terminal.resize).toHaveBeenLastCalledWith(cols, 40);
				act(() => callbacks.at(-1)?.(entry(801), {} as ResizeObserver));
				act(() => callbacks.at(-1)?.(entry(0, 0), {} as ResizeObserver));
				expect(terminal.resize).toHaveBeenCalledTimes(1);
				expect(state.fit).not.toHaveBeenCalled();
				expect(styleSpy).not.toHaveBeenCalled();
				expect(rectSpy).not.toHaveBeenCalled();
			} finally { styleSpy.mockRestore(); rectSpy.mockRestore(); }
			rerender(<XtermTerminal theme="dark" isVisible={false} />);
			act(() => callbacks.at(-1)?.(entry(1000), {} as ResizeObserver));
			expect(terminal.resize).toHaveBeenCalledTimes(1);
		} finally { window.ResizeObserver = original; }
	});

	it("finishes retained activation when xterm emits no render event", async () => {
		vi.useFakeTimers();
		vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
			window.setTimeout(() => callback(performance.now()), 0),
		);
		vi.stubGlobal("cancelAnimationFrame", (id: number) => window.clearTimeout(id));
		try {
			let terminal: AttachableTerminal | undefined;
			render(<XtermTerminal theme="dark" onReady={(ready) => { terminal = ready; }} />);
			state.lastTerminal!.buffer.active.baseY = 1;
			const preparation = terminal!.prepareForActivation();
			await act(async () => {
				vi.advanceTimersByTime(250);
				vi.runAllTimers();
				await preparation;
			});
			expect(state.lastTerminal!.scrollToBottom).toHaveBeenCalled();
			expect(state.lastTerminal!.refresh).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
			vi.unstubAllGlobals();
		}
	});

	it.each([true, false])("lets xterm drain viewport initialization before disposal (DEV=%s)", (development) => {
		vi.stubEnv("DEV", development);
		vi.useFakeTimers();
		state.queueViewportSyncOnOpen = true;
		try {
			const view = render(<XtermTerminal theme="dark" />);
			const terminal = state.lastTerminal!;
			view.unmount();

			expect(terminal.dispose).not.toHaveBeenCalled();
			expect(state.lifecycle).toEqual([]);
			act(() => vi.runOnlyPendingTimers());
			expect(state.lifecycle).toEqual(["viewport-sync", "dispose"]);
			expect(terminal.dispose).toHaveBeenCalledOnce();
		} finally {
			vi.useRealTimers();
			vi.unstubAllEnvs();
		}
	});

	it("preserves the agent TUI palette without contrast remapping", () => {
		render(<XtermTerminal theme="dark" />);

		expect(state.lastTerminal!.options.drawBoldTextInBrightColors).toBe(true);
		expect(state.lastTerminal!.options.minimumContrastRatio).toBe(1);
	});

	it("focuses the terminal when human input is requested", async () => {
		const { rerender } = render(<XtermTerminal theme="dark" />);

		rerender(<XtermTerminal focusRequested theme="dark" />);

		await waitFor(() => expect(state.lastTerminal!.focus).toHaveBeenCalled());
	});

	it("defers an already-permitted focus outside the discrete render update", () => {
		vi.useFakeTimers();
		try {
			const { rerender } = render(<XtermTerminal theme="dark" />);
			state.lastTerminal!.focus.mockClear();

			rerender(<XtermTerminal focusRequested theme="dark" />);
			expect(state.lastTerminal!.focus).not.toHaveBeenCalled();

			act(() => vi.runOnlyPendingTimers());
			expect(state.lastTerminal!.focus).toHaveBeenCalledOnce();
		} finally {
			vi.useRealTimers();
		}
	});

	it("does not steal focus from an open dialog or another control", () => {
		const { rerender } = render(<XtermTerminal theme="dark" />);
		const dialog = document.createElement("div");
		dialog.setAttribute("role", "dialog");
		dialog.dataset.state = "open";
		const dialogInput = document.createElement("input");
		dialog.appendChild(dialogInput);
		document.body.appendChild(dialog);
		dialogInput.focus();
		state.lastTerminal!.focus.mockClear();

		rerender(<XtermTerminal focusRequested theme="dark" />);

		expect(state.lastTerminal!.focus).not.toHaveBeenCalled();

		dialog.remove();
		const control = document.createElement("button");
		document.body.appendChild(control);
		control.focus();
		rerender(<XtermTerminal theme="dark" />);
		state.lastTerminal!.focus.mockClear();
		rerender(<XtermTerminal focusRequested theme="dark" />);

		expect(state.lastTerminal!.focus).not.toHaveBeenCalled();
		control.remove();
	});

	it("allows the session navigation button to hand focus to the destination TUI", async () => {
		const { rerender } = render(<XtermTerminal theme="dark" />);
		const sessionButton = document.createElement("button");
		sessionButton.setAttribute("aria-current", "page");
		document.body.appendChild(sessionButton);
		sessionButton.focus();
		state.lastTerminal!.focus.mockClear();

		rerender(<XtermTerminal focusRequested theme="dark" />);

		await waitFor(() => expect(state.lastTerminal!.focus).toHaveBeenCalled());
		sessionButton.remove();
	});

	it("allows a PTY-launching button to hand focus to the opened terminal", async () => {
		const { rerender } = render(<XtermTerminal theme="dark" />);
		const loginButton = document.createElement("button");
		loginButton.dataset.terminalFocusHandoff = "true";
		document.body.appendChild(loginButton);
		loginButton.focus();
		state.lastTerminal!.focus.mockClear();

		rerender(<XtermTerminal focusRequested theme="dark" />);

		await waitFor(() => expect(state.lastTerminal!.focus).toHaveBeenCalled());
		loginButton.remove();
	});

	it("allows an in-pane terminal tab to hand focus to the destination TUI", async () => {
		const { rerender } = render(<XtermTerminal theme="dark" />);
		const topbar = document.createElement("div");
		topbar.dataset.testid = "session-workspace-topbar";
		const tab = document.createElement("button");
		tab.setAttribute("aria-current", "true");
		tab.setAttribute("role", "tab");
		topbar.appendChild(tab);
		document.body.appendChild(topbar);
		tab.focus();
		state.lastTerminal!.focus.mockClear();

		rerender(<XtermTerminal focusRequested theme="dark" />);

		await waitFor(() => expect(state.lastTerminal!.focus).toHaveBeenCalled());
		topbar.remove();
	});

	it("retries terminal focus after a closing dialog releases focus", async () => {
		const frames: FrameRequestCallback[] = [];
		const requestAnimationFrameSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
			frames.push(callback);
			return frames.length;
		});
		const { rerender } = render(<XtermTerminal theme="dark" />);
		frames.length = 0;
		const dialog = document.createElement("div");
		dialog.setAttribute("role", "dialog");
		dialog.dataset.state = "open";
		const dialogInput = document.createElement("input");
		dialog.appendChild(dialogInput);
		document.body.appendChild(dialog);
		dialogInput.focus();
		state.lastTerminal!.focus.mockClear();

		rerender(<XtermTerminal focusRequested theme="dark" />);
		dialogInput.blur();
		dialog.remove();
		expect(frames).toHaveLength(1);
		act(() => frames.shift()?.(performance.now()));

		expect(state.lastTerminal!.focus).toHaveBeenCalled();
		requestAnimationFrameSpy.mockRestore();
	});

	it("focuses a retained terminal when it becomes visible", async () => {
		const { rerender } = render(<XtermTerminal focusRequested isVisible={false} theme="dark" />);
		state.lastTerminal!.focus.mockClear();

		rerender(<XtermTerminal focusRequested isVisible theme="dark" />);

		await waitFor(() => expect(state.lastTerminal!.focus).toHaveBeenCalled());
	});

	it("restores focus when the cache requests activation focus", async () => {
		let terminal: AttachableTerminal | undefined;
		render(<XtermTerminal theme="dark" onReady={(ready) => { terminal = ready; }} />);
		state.lastTerminal!.focus.mockClear();

		act(() => terminal!.requestActivationFocus());

		await waitFor(() => expect(state.lastTerminal!.focus).toHaveBeenCalled());
	});

	it("respects an explicit focus opt-out when the cache requests activation focus", () => {
		vi.useFakeTimers();
		try {
			let terminal: AttachableTerminal | undefined;
			render(<XtermTerminal focusRequested={false} theme="dark" onReady={(ready) => { terminal = ready; }} />);
			state.lastTerminal!.focus.mockClear();

			act(() => terminal!.requestActivationFocus());
			act(() => vi.runOnlyPendingTimers());

			expect(state.lastTerminal!.focus).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	});

	it("rechecks the focus opt-out before a queued activation focus runs", () => {
		vi.useFakeTimers();
		try {
			let terminal: AttachableTerminal | undefined;
			const onReady = (ready: AttachableTerminal) => { terminal = ready; };
			const { rerender } = render(<XtermTerminal focusRequested theme="dark" onReady={onReady} />);
			act(() => vi.runOnlyPendingTimers());
			state.lastTerminal!.focus.mockClear();

			act(() => terminal!.requestActivationFocus());
			rerender(<XtermTerminal focusRequested={false} theme="dark" onReady={onReady} />);
			act(() => vi.runOnlyPendingTimers());

			expect(state.lastTerminal!.focus).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	});

	it("does not steal focus from a dialog when the cache requests activation focus", () => {
		vi.useFakeTimers();
		try {
			let terminal: AttachableTerminal | undefined;
			render(<XtermTerminal theme="dark" onReady={(ready) => { terminal = ready; }} />);
			state.lastTerminal!.focus.mockClear();
			const dialog = document.createElement("div");
			dialog.setAttribute("role", "dialog");
			dialog.dataset.state = "open";
			const dialogInput = document.createElement("input");
			dialog.appendChild(dialogInput);
			document.body.appendChild(dialog);
			dialogInput.focus();

			act(() => terminal!.requestActivationFocus());
			act(() => vi.runAllTimers());

			expect(state.lastTerminal!.focus).not.toHaveBeenCalled();
			dialog.remove();
		} finally {
			vi.useRealTimers();
		}
	});

	it("allows a tab close button marked as a tab action to hand focus to the terminal", async () => {
		const { rerender } = render(<XtermTerminal theme="dark" />);
		const topbar = document.createElement("div");
		topbar.dataset.testid = "session-workspace-topbar";
		const close = document.createElement("button");
		close.setAttribute("data-terminal-tab-action", "true");
		topbar.appendChild(close);
		document.body.appendChild(topbar);
		close.focus();
		state.lastTerminal!.focus.mockClear();

		rerender(<XtermTerminal focusRequested theme="dark" />);

		await waitFor(() => expect(state.lastTerminal!.focus).toHaveBeenCalled());
		topbar.remove();
	});

	it("does not steal focus from other topbar buttons like the session-actions trigger", async () => {
		const frames: FrameRequestCallback[] = [];
		const requestAnimationFrameSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
			frames.push(callback);
			return frames.length;
		});
		try {
			const { rerender } = render(<XtermTerminal theme="dark" />);
			const topbar = document.createElement("div");
			topbar.dataset.testid = "session-workspace-topbar";
			// ⋮ trigger and embedded shell chrome are plain buttons in the
			// topbar with no opt-in marker — they must keep focus.
			const actionsTrigger = document.createElement("button");
			actionsTrigger.setAttribute("data-session-actions-trigger", "");
			topbar.appendChild(actionsTrigger);
			document.body.appendChild(topbar);
			actionsTrigger.focus();
			state.lastTerminal!.focus.mockClear();

			rerender(<XtermTerminal focusRequested theme="dark" />);
			act(() => frames.splice(0).forEach((callback) => callback(performance.now())));

			expect(state.lastTerminal!.focus).not.toHaveBeenCalled();
			topbar.remove();
		} finally {
			requestAnimationFrameSpy.mockRestore();
		}
	});

	it("updates the live terminal palette when the named color theme changes", () => {
		const style = document.createElement("style");
		style.textContent = `
			:root {
				--color-bg-terminal-opaque: #101317;
				--color-text-terminal: #d7d7d2;
				--color-working: #60a5fa;
			}
		`;
		document.head.appendChild(style);
		delete document.documentElement.dataset.styleTheme;
		useUiStore.setState({ themeStyle: "orchestrate" });

		try {
			render(<XtermTerminal theme="dark" />);
			expect(state.lastTerminal!.options.theme).toMatchObject({ background: "#101317" });

			act(() => useUiStore.getState().setThemeStyle("github"));

			// Named palettes come from the injected theme catalog stylesheet.
			expect(state.lastTerminal!.options.theme).toMatchObject({
				background: "#0d1117",
				cursor: "#4493f8",
				foreground: "#e6edf3",
				red: "#f85149",
			});
		} finally {
			style.remove();
			delete document.documentElement.dataset.styleTheme;
			act(() => useUiStore.setState({ themeStyle: "orchestrate" }));
		}
	});

	it.each(["dark", "light"] as const)("toggles transparency on a retained %s terminal", (theme) => {
		setNavigatorPlatform("MacIntel");
		useUiStore.setState({ windowTranslucency: true, themeStyle: "github" });
		const view = render(<XtermTerminal theme={theme} />);
		const terminal = state.lastTerminal!;
		const background = theme === "dark" ? "#0d1117" : "#ffffff";
		try {
			expect(terminal.options.allowTransparency).toBe(true);
			expect(terminal.options.theme).toMatchObject({
				background: "#00000000",
				black: background,
				cursorAccent: background,
			});

			act(() => useUiStore.getState().setWindowTranslucency(false));
			expect(terminal.options.theme).toMatchObject({ background });
			act(() => useUiStore.getState().setWindowTranslucency(true));
			expect(terminal.options.theme).toMatchObject({ background: "#00000000" });
			act(() => useUiStore.getState().setThemeStyle("orchestrate"));
			expect(terminal.options.theme).toMatchObject({ background: "#00000000" });
			expect(state.lastTerminal).toBe(terminal);
			expect(terminal.dispose).not.toHaveBeenCalled();
			expect(terminal.clear).not.toHaveBeenCalled();
		} finally {
			view.unmount();
			act(() => useUiStore.setState({ windowTranslucency: false, themeStyle: "orchestrate" }));
		}
	});

	it("keeps terminals opaque outside macOS even with a saved transparency preference", () => {
		useUiStore.setState({ windowTranslucency: true, themeStyle: "github" });
		const view = render(<XtermTerminal theme="dark" />);
		try {
			expect(state.lastTerminal!.options.allowTransparency).toBe(false);
			expect(state.lastTerminal!.options.theme).toMatchObject({ background: "#0d1117" });
		} finally {
			view.unmount();
			act(() => useUiStore.setState({ windowTranslucency: false, themeStyle: "orchestrate" }));
		}
	});

	it("uses the terminal foreground for the light-mode block cursor", () => {
		const style = document.createElement("style");
		style.textContent = `
			:root {
				--color-bg-terminal-opaque: #f5f5f4;
				--color-text-terminal: #24292f;
				--color-working: #2563eb;
			}
		`;
		document.head.appendChild(style);
		delete document.documentElement.dataset.styleTheme;
		useUiStore.setState({ themeStyle: "orchestrate" });

		try {
			render(<XtermTerminal theme="light" />);
			expect(state.lastTerminal!.options.theme).toMatchObject({
				background: "#f5f5f4",
				foreground: "#24292f",
				cursor: "#24292f",
				cursorAccent: "#f5f5f4",
			});
		} finally {
			style.remove();
			delete document.documentElement.dataset.styleTheme;
			act(() => useUiStore.setState({ themeStyle: "orchestrate" }));
		}
	});

	it("keeps current Cline device-auth output readable after a dark-to-light theme switch", () => {
		// Sanitized from a Cline 3.0.75 PTY on Windows. Cline ignores NO_COLOR
		// and dims both lines; the actual device code is deliberately omitted.
		const authOutput = "\x1b[2m[auth] Enter this code in your browser: <CODE>\r\n\x1b[22m" +
			"\x1b[2m[auth] https://authkit.cline.bot/device?user_code=<CODE>\r\n\x1b[22m";
		const sgr = [...authOutput.matchAll(/\x1b\[([\d;]+)m/g)].map((match) => Number(match[1]));
		expect(sgr).toEqual([2, 22, 2, 22]);
		// xterm renders SGR 2 at 50% opacity. Without the scoped handler, the
		// light terminal's #3d3d3d foreground falls below WCAG AA contrast.
		expect(contrastRatio(mixColor("#3d3d3d", "#fafafa", 0.5), "#fafafa")).toBeLessThan(4.5);

		const view = render(<XtermTerminal theme="dark" suppressLoginDim />);
		const terminal = state.lastTerminal!;
		const handler = terminal.csiHandlers.find(({ id }) => id.final === "m" && !id.prefix);
		// Cline prints the code once. It must be parsed without dim even when
		// the login starts dark, so the retained buffer stays readable in light.
		expect(handler?.callback([sgr[0]])).toBe(true);
		expect(handler?.callback([22])).toBe(false);
		expect(handler?.callback([2, 31])).toBe(false);
		view.rerender(<XtermTerminal theme="light" suppressLoginDim />);
		expect(state.lastTerminal).toBe(terminal);
		expect(handler?.callback([2])).toBe(true);
		view.unmount();

		const ordinaryView = render(<XtermTerminal theme="light" />);
		const ordinaryHandler = state.lastTerminal!.csiHandlers.find(({ id }) => id.final === "m" && !id.prefix);
		expect(ordinaryHandler?.callback([2])).toBe(false);
		ordinaryView.rerender(<XtermTerminal theme="dark" />);
		expect(ordinaryHandler?.callback([2])).toBe(false);
	});

	it("does not reserve width for the hidden terminal scrollbar outside macOS", () => {
		const { container } = render(<XtermTerminal theme="dark" />);

		expect(state.lastTerminal!.options.scrollbar).toEqual({ showScrollbar: false, width: 7 });
		expect(container.querySelector(".terminal-scrollbar")).toBeNull();
	});

	it("reserves a slim draggable scrollbar gutter on macOS", () => {
		setNavigatorPlatform("MacIntel");
		const { container } = render(<XtermTerminal theme="dark" />);

		expect(state.lastTerminal!.options.scrollbar).toEqual({ showScrollbar: true, width: 7 });
		expect(container.querySelector(".terminal-xterm-host--mac")).not.toBeNull();
		expect(container.querySelector(".terminal-scrollbar")).not.toBeNull();
	});

	function renderScrollableMacTerminal() {
		setNavigatorPlatform("MacIntel");
		vi.useFakeTimers();
		const { container } = render(<XtermTerminal theme="dark" />);
		const scrollbar = container.querySelector<HTMLElement>(".terminal-scrollbar")!;
		Object.defineProperty(scrollbar, "clientHeight", { configurable: true, value: 400 });
		state.lastTerminal!.buffer.active.baseY = 100;
		// Settle mount-time frames and timers so the test starts idle.
		act(() => vi.runOnlyPendingTimers());
		// The scrollbar follows scrolling once per frame, not once per line feed.
		const scroll = () => act(() => state.lastTerminal!.scrollListeners.forEach((listener) => listener()));
		const nextFrame = () => act(() => vi.advanceTimersToNextFrame());
		return { scrollbar, scroll, nextFrame };
	}

	it("fades the macOS scrollbar after scrolling goes idle", () => {
		const { scrollbar, scroll, nextFrame } = renderScrollableMacTerminal();

		scroll();
		nextFrame();
		expect(scrollbar.dataset.active).toBe("true");

		act(() => vi.advanceTimersByTime(699));
		expect(scrollbar.dataset.active).toBe("true");
		act(() => vi.advanceTimersByTime(1));
		expect(scrollbar.dataset.active).toBe("false");

		vi.useRealTimers();
	});

	// Streaming output scrolls continuously; the scrollbar stays up until the
	// last scroll goes idle, and per-scroll work stays cheap (one frame, then
	// one pending timer).
	it("keeps the macOS scrollbar up through continuous scrolling with one pending timer", () => {
		const { scrollbar, scroll, nextFrame } = renderScrollableMacTerminal();

		const idleTimers = vi.getTimerCount();
		for (let i = 0; i < 50; i++) scroll();
		expect(vi.getTimerCount()).toBe(idleTimers + 1);
		nextFrame();
		expect(scrollbar.dataset.active).toBe("true");
		for (let i = 0; i < 50; i++) scroll();
		nextFrame();
		expect(vi.getTimerCount()).toBe(idleTimers + 1);
		act(() => vi.advanceTimersByTime(400));
		scroll();
		nextFrame();
		act(() => vi.advanceTimersByTime(400));
		scroll();
		nextFrame();
		act(() => vi.advanceTimersByTime(699));
		expect(scrollbar.dataset.active).toBe("true");
		act(() => vi.advanceTimersByTime(1));
		expect(scrollbar.dataset.active).toBe("false");

		vi.useRealTimers();
	});

	it("copies selected terminal text on the terminal copy shortcut", () => {
		render(<XtermTerminal theme="dark" />);
		state.lastTerminal!.selection = "copied selection";

		const event = {
			key: "c",
			metaKey: true,
			ctrlKey: false,
			shiftKey: false,
			preventDefault: vi.fn(),
			stopPropagation: vi.fn(),
		} as unknown as KeyboardEvent;
		const allowed = state.lastTerminal!.keyHandler!(event);

		expect(allowed).toBe(false);
		expect(event.preventDefault).toHaveBeenCalled();
		expect(window.ao!.clipboard.writeText).toHaveBeenCalledWith("copied selection");
	});

	it.each([
		["Command", "MacIntel", false, true],
		["Ctrl", "Linux x86_64", true, false],
	])("uses %s plus/minus for terminal font size on %s", (_label, platform, ctrlKey, metaKey) => {
		setNavigatorPlatform(platform);
		const onChangeFontSize = vi.fn();
		render(<XtermTerminal onChangeFontSize={onChangeFontSize} theme="dark" />);

		const increase = {
			altKey: false,
			code: "Equal",
			ctrlKey,
			key: "=",
			metaKey,
			preventDefault: vi.fn(),
			shiftKey: false,
			stopPropagation: vi.fn(),
			type: "keydown",
		} as unknown as KeyboardEvent;
		const decrease = {
			...increase,
			code: "Minus",
			key: "-",
			preventDefault: vi.fn(),
			stopPropagation: vi.fn(),
		} as unknown as KeyboardEvent;
		const otherPlatformModifier = { ...increase, ctrlKey: !ctrlKey, metaKey: !metaKey };

		expect(state.lastTerminal!.keyHandler!(increase)).toBe(false);
		expect(state.lastTerminal!.keyHandler!(decrease)).toBe(false);
		expect(state.lastTerminal!.keyHandler!(otherPlatformModifier)).toBe(true);
		expect(onChangeFontSize).toHaveBeenNthCalledWith(1, 1);
		expect(onChangeFontSize).toHaveBeenNthCalledWith(2, -1);
		expect(increase.preventDefault).toHaveBeenCalledOnce();
		expect(decrease.preventDefault).toHaveBeenCalledOnce();
	});

	it.each([
		["Command", { metaKey: true }],
		["Ctrl", { ctrlKey: true }],
	])("resizes the terminal with %s+wheel over xterm and preserves plain scrolling", (_label, modifier) => {
		const onChangeFontSize = vi.fn();
		const { container } = render(<XtermTerminal onChangeFontSize={onChangeFontSize} theme="dark" />);
		const textarea = container.querySelector("textarea")!;

		expect(fireEvent.wheel(textarea, { deltaY: -80, cancelable: true })).toBe(true);
		expect(onChangeFontSize).not.toHaveBeenCalled();

		expect(fireEvent.wheel(textarea, { ...modifier, deltaY: -40, cancelable: true })).toBe(false);
		expect(onChangeFontSize).not.toHaveBeenCalled();
		expect(fireEvent.wheel(textarea, { ...modifier, deltaY: -40, cancelable: true })).toBe(false);
		expect(onChangeFontSize).toHaveBeenLastCalledWith(1);

		expect(fireEvent.wheel(textarea, { ...modifier, deltaY: 80, cancelable: true })).toBe(false);
		expect(onChangeFontSize.mock.calls).toEqual([[1], [-1]]);
	});

	it.each([
		["line", WheelEvent.DOM_DELTA_LINE, 3],
		["page", WheelEvent.DOM_DELTA_PAGE, 1],
	] as const)("zooms one step for each %s-mode wheel event", (_unit, deltaMode, deltaY) => {
		const onChangeFontSize = vi.fn();
		const { container } = render(<XtermTerminal onChangeFontSize={onChangeFontSize} theme="dark" />);
		const textarea = container.querySelector("textarea")!;

		fireEvent.wheel(textarea, { ctrlKey: true, deltaMode, deltaY: -deltaY });
		fireEvent.wheel(textarea, { ctrlKey: true, deltaMode, deltaY });
		fireEvent.wheel(textarea, { ctrlKey: true, deltaMode, deltaY: 0, deltaX: deltaY });
		expect(onChangeFontSize.mock.calls).toEqual([[1], [-1]]);
	});

	it("reports terminal focus and applies main-process font-size shortcuts only there", () => {
		let fontSizeShortcut: ((delta: -1 | 1) => void) | undefined;
		window.ao!.terminal.onFontSizeShortcut = (listener) => {
			fontSizeShortcut = listener;
			return () => undefined;
		};
		const onChangeFontSize = vi.fn();
		const { container } = render(<XtermTerminal onChangeFontSize={onChangeFontSize} theme="dark" />);
		const textarea = container.querySelector("textarea")!;

		textarea.focus();
		expect(window.ao!.terminal.setFocused).toHaveBeenLastCalledWith(true, true);
		fontSizeShortcut?.(1);
		expect(onChangeFontSize).toHaveBeenCalledWith(1);

		const outside = document.createElement("button");
		document.body.appendChild(outside);
		outside.focus();
		expect(window.ao!.terminal.setFocused).toHaveBeenLastCalledWith(false, false);
		fontSizeShortcut?.(-1);
		expect(onChangeFontSize).toHaveBeenCalledTimes(1);
		outside.remove();
	});

	it("reports focus for a terminal that does not resize its font, without claiming the zoom chords", () => {
		const { container } = render(<XtermTerminal theme="dark" />);
		container.querySelector("textarea")!.focus();
		expect(window.ao!.terminal.setFocused).toHaveBeenLastCalledWith(true, false);
	});

	it("handles native copy events from inside the terminal", () => {
		const { container } = render(<XtermTerminal theme="dark" />);
		state.lastTerminal!.selection = "native copied selection";
		const setData = vi.fn();
		const event = new Event("copy", { bubbles: true, cancelable: true }) as ClipboardEvent;
		Object.defineProperty(event, "clipboardData", {
			value: { setData },
		});

		container.firstElementChild!.dispatchEvent(event);

		expect(event.defaultPrevented).toBe(true);
		expect(setData).toHaveBeenCalledWith("text/plain", "native copied selection");
		expect(window.ao!.clipboard.writeText).toHaveBeenCalledWith("native copied selection");
	});

	it("copies from the focused xterm textarea when the window receives the copy shortcut", () => {
		const { container } = render(<XtermTerminal theme="dark" />);
		state.lastTerminal!.selection = "focused copied selection";
		container.querySelector("textarea")!.focus();

		const event = new KeyboardEvent("keydown", {
			bubbles: true,
			cancelable: true,
			key: "c",
			metaKey: true,
		});
		window.dispatchEvent(event);

		expect(event.defaultPrevented).toBe(true);
		expect(window.ao!.clipboard.writeText).toHaveBeenCalledWith("focused copied selection");
	});

	it("opens a themed context menu on right-click and disables Copy without a selection", async () => {
		const { container } = render(<XtermTerminal theme="dark" />);
		const host = container.firstElementChild!;

		expect(fireEvent.contextMenu(host, { clientX: 120, clientY: 88 })).toBe(false);

		expect(await screen.findByText("Paste")).toBeInTheDocument();
		expect(screen.getByText("Copy")).toHaveAttribute("data-disabled");
		const trigger = container.querySelector("button[aria-hidden='true']") as HTMLButtonElement;
		expect(trigger.style.left).toBe("120px");
		expect(trigger.style.top).toBe("88px");
	});

	it("opens terminal search from the context menu with readable light-theme query text", async () => {
		const { container } = render(<XtermTerminal theme="light" />);

		fireEvent.contextMenu(container.firstElementChild!);
		fireEvent.click(await screen.findByText("Search terminal"));

		const input = await screen.findByRole("searchbox", { name: "Search terminal" });
		expect(input).toHaveFocus();
		expect(input).toHaveClass("text-foreground");
		expect(input).not.toHaveClass("text-terminal");
	});

	it.each([
		["Command+F", "MacIntel", false, true],
		["Ctrl+F", "Linux x86_64", true, false],
	])("opens search with %s and consumes the terminal shortcut", async (_label, platform, ctrlKey, metaKey) => {
		setNavigatorPlatform(platform);
		render(<XtermTerminal theme="dark" />);
		const event = {
			altKey: false,
			ctrlKey,
			key: "f",
			metaKey,
			preventDefault: vi.fn(),
			shiftKey: false,
			stopPropagation: vi.fn(),
			type: "keydown",
		} as unknown as KeyboardEvent;

		let allowed = true;
		act(() => {
			allowed = state.lastTerminal!.keyHandler!(event);
		});

		expect(allowed).toBe(false);
		expect(event.preventDefault).toHaveBeenCalledOnce();
		expect(event.stopPropagation).toHaveBeenCalledOnce();
		expect(await screen.findByRole("searchbox", { name: "Search terminal" })).toHaveFocus();
	});

	it("searches incrementally, reports matches, and navigates in both directions", async () => {
		setNavigatorPlatform("MacIntel");
		render(<XtermTerminal theme="dark" />);
		const frames = new Map<number, FrameRequestCallback>();
		let nextFrame = 0;
		const requestAnimationFrameSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
			const id = ++nextFrame;
			frames.set(id, callback);
			return id;
		});
		const cancelAnimationFrameSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
			frames.delete(id);
		});
		const flushSearchFrame = () => {
			const frame = frames.entries().next().value as [number, FrameRequestCallback] | undefined;
			expect(frame).toBeDefined();
			if (!frame) return;
			frames.delete(frame[0]);
			act(() => frame[1](performance.now()));
		};
		try {
		const shortcut = {
			altKey: false,
			ctrlKey: false,
			key: "f",
			metaKey: true,
			preventDefault: vi.fn(),
			shiftKey: false,
			stopPropagation: vi.fn(),
			type: "keydown",
		} as unknown as KeyboardEvent;
		act(() => state.lastTerminal!.keyHandler!(shortcut));
		const input = await screen.findByRole("searchbox", { name: "Search terminal" });
		state.searchAddon!.findNext.mockClear();

		fireEvent.change(input, { target: { value: "needle" } });
		flushSearchFrame();
		expect(state.searchAddon!.findNext).toHaveBeenLastCalledWith(
			"needle",
			expect.objectContaining({ incremental: true, caseSensitive: false, regex: false }),
		);

		fireEvent.click(screen.getByRole("button", { name: "Match case" }));
		fireEvent.click(screen.getByRole("button", { name: "Use regular expression" }));
		flushSearchFrame();
		expect(state.searchAddon!.findNext).toHaveBeenLastCalledWith(
			"needle",
			expect.objectContaining({ incremental: true, caseSensitive: true, regex: true }),
		);

		act(() =>
			state.searchAddon!.resultListeners.forEach((listener) => listener({ resultCount: 3, resultIndex: 1 })),
		);
		expect(screen.getByText("2/3")).toHaveAccessibleName("Match 2 of 3");

		state.searchAddon!.findNext.mockClear();
		fireEvent.keyDown(input, { key: "Enter" });
		expect(state.searchAddon!.findNext).toHaveBeenCalledWith(
			"needle",
			expect.objectContaining({ incremental: false, caseSensitive: true, regex: true }),
		);
		state.lastTerminal!.selection = "needle";
		state.lastTerminal!.selectionListeners.forEach((listener) => listener());
		await new Promise((resolve) => window.setTimeout(resolve, 0));
		expect(window.ao!.clipboard.writeText).not.toHaveBeenCalled();
		expect(screen.queryByRole("status")).not.toBeInTheDocument();

		fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
		expect(state.searchAddon!.findPrevious).toHaveBeenCalledWith(
			"needle",
			expect.objectContaining({ incremental: false, caseSensitive: true, regex: true }),
		);

		state.searchAddon!.findNext.mockClear();
		fireEvent.keyDown(input, { key: "g", metaKey: true });
		expect(state.searchAddon!.findNext).toHaveBeenCalledWith("needle", expect.anything());
		state.searchAddon!.findPrevious.mockClear();
		fireEvent.keyDown(input, { key: "g", metaKey: true, shiftKey: true });
		expect(state.searchAddon!.findPrevious).toHaveBeenCalledWith("needle", expect.anything());
		} finally {
			requestAnimationFrameSpy.mockRestore();
			cancelAnimationFrameSpy.mockRestore();
		}
	});

	it("coalesces rapid terminal-search input into the latest per-frame xterm scan", async () => {
		setNavigatorPlatform("MacIntel");
		render(<XtermTerminal theme="dark" />);
		const frames = new Map<number, FrameRequestCallback>();
		let nextFrame = 0;
		const requestAnimationFrameSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
			const id = ++nextFrame;
			frames.set(id, callback);
			return id;
		});
		const cancelAnimationFrameSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
			frames.delete(id);
		});
		try {
		act(() =>
			state.lastTerminal!.keyHandler!({
				altKey: false,
				ctrlKey: false,
				key: "f",
				metaKey: true,
				preventDefault: vi.fn(),
				shiftKey: false,
				stopPropagation: vi.fn(),
				type: "keydown",
			} as unknown as KeyboardEvent),
		);
		const input = await screen.findByRole("searchbox", { name: "Search terminal" });
		state.searchAddon!.findNext.mockClear();

		fireEvent.change(input, { target: { value: "n" } });
		fireEvent.change(input, { target: { value: "ne" } });
		fireEvent.change(input, { target: { value: "needle" } });

		expect(frames.size).toBe(1);
		const frame = frames.entries().next().value as [number, FrameRequestCallback];
		frames.delete(frame[0]);
		act(() => frame[1](performance.now()));
		expect(state.searchAddon!.findNext).toHaveBeenCalledTimes(1);
		expect(state.searchAddon!.findNext).toHaveBeenCalledWith(
			"needle",
			expect.objectContaining({ incremental: true }),
		);
		} finally {
			requestAnimationFrameSpy.mockRestore();
			cancelAnimationFrameSpy.mockRestore();
		}
	});

	it("marks an invalid regular expression without calling xterm search", async () => {
		setNavigatorPlatform("MacIntel");
		render(<XtermTerminal theme="dark" />);
		act(() =>
			state.lastTerminal!.keyHandler!({
				altKey: false,
				ctrlKey: false,
				key: "f",
				metaKey: true,
				preventDefault: vi.fn(),
				shiftKey: false,
				stopPropagation: vi.fn(),
				type: "keydown",
			} as unknown as KeyboardEvent),
		);
		const input = await screen.findByRole("searchbox", { name: "Search terminal" });
		fireEvent.click(screen.getByRole("button", { name: "Use regular expression" }));
		state.searchAddon!.findNext.mockClear();

		fireEvent.change(input, { target: { value: "[" } });

		expect(input).toHaveAttribute("aria-invalid", "true");
		expect(screen.getByText("—")).toHaveAccessibleName("Invalid regular expression");
		expect(state.searchAddon!.findNext).not.toHaveBeenCalledWith("[", expect.anything());
	});

	it("clears search highlights and returns focus to xterm on Escape", async () => {
		setNavigatorPlatform("MacIntel");
		render(<XtermTerminal theme="dark" />);
		act(() =>
			state.lastTerminal!.keyHandler!({
				altKey: false,
				ctrlKey: false,
				key: "f",
				metaKey: true,
				preventDefault: vi.fn(),
				shiftKey: false,
				stopPropagation: vi.fn(),
				type: "keydown",
			} as unknown as KeyboardEvent),
		);
		const input = await screen.findByRole("searchbox", { name: "Search terminal" });

		fireEvent.keyDown(input, { key: "Escape" });

		expect(screen.queryByRole("searchbox", { name: "Search terminal" })).not.toBeInTheDocument();
		expect(state.searchAddon!.clearDecorations).toHaveBeenCalled();
		await waitFor(() => expect(state.lastTerminal!.focus).toHaveBeenCalled());
	});

	it("contains xterm's known decoration failure without hiding other search failures", () => {
		expect(
			safeTerminalFind(() => {
				throw new Error("This API only accepts positive integers");
			}, "needle"),
		).toBe(false);
		expect(() =>
			safeTerminalFind(() => {
				throw new Error("unexpected search failure");
			}, "needle"),
		).toThrow("unexpected search failure");
	});

	it("toggles terminal fullscreen from the right-click menu", async () => {
		const onToggleFullscreen = vi.fn();
		const { container, rerender } = render(
			<div className="terminal-pane-frame">
				<XtermTerminal isFullscreen={false} onToggleFullscreen={onToggleFullscreen} theme="dark" />
			</div>,
		);

		fireEvent.contextMenu(container.querySelector(".terminal-pane-frame")!.firstElementChild!);
		fireEvent.click(await screen.findByText("Fullscreen terminal"));
		expect(onToggleFullscreen).toHaveBeenCalledOnce();

		const pane = container.querySelector(".terminal-pane-frame") as HTMLElement;
		Object.defineProperty(document, "fullscreenElement", { configurable: true, value: pane });
		rerender(
			<div className="terminal-pane-frame">
				<XtermTerminal isFullscreen onToggleFullscreen={onToggleFullscreen} theme="dark" />
			</div>,
		);
		fireEvent.contextMenu(pane.firstElementChild!);
		const exitFullscreenItem = await screen.findByText("Exit fullscreen");
		expect(pane.contains(exitFullscreenItem.closest<HTMLElement>("[role='menu']"))).toBe(true);
		Object.defineProperty(document, "fullscreenElement", { configurable: true, value: null });
	});


	it.each([true, false])("preserves newer focus after deferred fullscreen completion when visible=%s", async (isVisible) => {
		let complete!: () => void;
		const onToggleFullscreen = vi.fn(() => new Promise<void>((resolve) => { complete = resolve; }));
		const frames: FrameRequestCallback[] = [];
		const frameSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
			frames.push(callback);
			return frames.length;
		});
		const { container, rerender } = render(<XtermTerminal onToggleFullscreen={onToggleFullscreen} theme="dark" />);
		const control = document.createElement("button");
		document.body.appendChild(control);
		try {
			fireEvent.contextMenu(container.firstElementChild!);
			fireEvent.click(await screen.findByText("Fullscreen terminal"));
			rerender(<XtermTerminal isVisible={isVisible} onToggleFullscreen={onToggleFullscreen} theme="dark" />);
			control.focus();
			state.lastTerminal!.focus.mockClear();
			frames.length = 0;
			await act(async () => complete());
			expect(control).toHaveFocus();
			act(() => { while (frames.length) frames.shift()!(performance.now()); });
			expect(control).toHaveFocus();
			expect(state.lastTerminal!.focus).not.toHaveBeenCalled();
		} finally {
			control.remove();
			frameSpy.mockRestore();
		}
	});
	it("returns focus to xterm after entering and exiting fullscreen from the menu", async () => {
		const onToggleFullscreen = vi.fn(async () => undefined);
		const frames: FrameRequestCallback[] = [];
		const requestAnimationFrameSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
			frames.push(callback);
			return frames.length;
		});
		const { container, rerender } = render(
			<div className="terminal-pane-frame">
				<XtermTerminal onToggleFullscreen={onToggleFullscreen} theme="dark" />
			</div>,
		);
		const trigger = document.createElement("button");
		document.body.appendChild(trigger);
		state.lastTerminal!.focus.mockClear();
		frames.length = 0;

		try {
			fireEvent.contextMenu(container.querySelector(".terminal-pane-frame")!.firstElementChild!);
			fireEvent.click(await screen.findByText("Fullscreen terminal"));
			await act(async () => undefined);

			expect(onToggleFullscreen).toHaveBeenCalledOnce();
			expect(frames).toHaveLength(1);
			act(() => frames.shift()?.(performance.now()));
			expect(frames).toHaveLength(1);
			act(() => frames.shift()?.(performance.now()));
			expect(state.lastTerminal!.focus).toHaveBeenCalledOnce();

			const pane = container.querySelector(".terminal-pane-frame")!;
			Object.defineProperty(document, "fullscreenElement", { configurable: true, value: pane });
			rerender(
				<div className="terminal-pane-frame">
					<XtermTerminal isFullscreen onToggleFullscreen={onToggleFullscreen} theme="dark" />
				</div>,
			);
			frames.length = 0;
			state.lastTerminal!.focus.mockClear();

			fireEvent.contextMenu(pane.querySelector("div")!);
			fireEvent.click(await screen.findByText("Exit fullscreen"));
			await act(async () => undefined);
			expect(onToggleFullscreen).toHaveBeenCalledTimes(2);
			expect(frames).toHaveLength(1);
			act(() => frames.shift()?.(performance.now()));
			act(() => frames.shift()?.(performance.now()));
			expect(state.lastTerminal!.focus).toHaveBeenCalledOnce();
		} finally {
			Object.defineProperty(document, "fullscreenElement", { configurable: true, value: null });
			requestAnimationFrameSpy.mockRestore();
			trigger.remove();
		}
	});

	it("runs context menu copy and select all against the xterm instance", async () => {
		const { container } = render(<XtermTerminal theme="dark" />);
		const host = container.firstElementChild!;
		state.lastTerminal!.selection = "menu copy";

		fireEvent.contextMenu(host);
		fireEvent.click(await screen.findByText("Copy"));
		await waitFor(() => expect(window.ao!.clipboard.writeText).toHaveBeenCalledWith("menu copy"));
		expect(state.lastTerminal!.focus).toHaveBeenCalled();

		fireEvent.contextMenu(host);
		fireEvent.click(await screen.findByText("Select All"));
		expect(state.lastTerminal!.selectAll).toHaveBeenCalled();
	});

	it("pastes from the context menu through the terminal paste path", async () => {
		const onInput = vi.fn();
		window.ao!.clipboard.readText = vi.fn().mockResolvedValue("menu\npaste");
		const { container } = render(<XtermTerminal theme="dark" onReady={(terminal) => terminal.onUserInput(onInput)} />);

		fireEvent.contextMenu(container.firstElementChild!);
		fireEvent.click(await screen.findByText("Paste"));

		await waitFor(() => expect(onInput).toHaveBeenCalledWith("menu\rpaste", "paste"));
		expect(window.ao!.clipboard.readText).toHaveBeenCalledTimes(1);
	});

	it("honors bracketed paste mode from the context menu", async () => {
		const onInput = vi.fn();
		window.ao!.clipboard.readText = vi.fn().mockResolvedValue("bracketed\npaste");
		const { container } = render(<XtermTerminal theme="dark" onReady={(terminal) => terminal.onUserInput(onInput)} />);
		state.lastTerminal!.modes.bracketedPasteMode = true;

		fireEvent.contextMenu(container.firstElementChild!);
		fireEvent.click(await screen.findByText("Paste"));

		await waitFor(() => expect(onInput).toHaveBeenCalledWith("\x1b[200~bracketed\rpaste\x1b[201~", "paste"));
	});

	it("does not copy terminal selections without an explicit copy action", async () => {
		render(<XtermTerminal theme="dark" />);

		state.lastTerminal!.selection = "selected text";
		state.lastTerminal!.selectionListeners.forEach((listener) => listener());
		await new Promise((resolve) => window.setTimeout(resolve, 0));

		expect(window.ao!.clipboard.writeText).not.toHaveBeenCalled();
		expect(screen.queryByRole("status")).not.toBeInTheDocument();
	});

	it("copies the selection to the clipboard when the mouse button is released", async () => {
		const { container } = render(<XtermTerminal theme="dark" />);
		const host = container.querySelector(".terminal-xterm-host")!;
		state.lastTerminal!.selection = "released selection";
		state.lastTerminal!.modes.mouseTrackingMode = "none";

		fireEvent.pointerDown(host, { button: 0 });
		fireEvent.pointerUp(document, { button: 0 });

		await waitFor(() => expect(window.ao!.clipboard.writeText).toHaveBeenCalledWith("released selection"));
		expect(await screen.findByRole("status")).toHaveTextContent("Copied to clipboard");
	});

	it("does not copy on release when the copy-on-select setting is off", async () => {
		const { container } = render(<XtermTerminal theme="dark" />);
		state.lastTerminal!.selection = "keep out of the clipboard";
		act(() => useUiStore.getState().setTerminalCopyOnSelect(false));

		try {
			fireEvent.pointerDown(container.querySelector(".terminal-xterm-host")!, { button: 0 });
			fireEvent.pointerUp(document, { button: 0 });
			await new Promise((resolve) => window.setTimeout(resolve, 0));

			expect(window.ao!.clipboard.writeText).not.toHaveBeenCalled();
			expect(screen.queryByRole("status")).not.toBeInTheDocument();
		} finally {
			act(() => useUiStore.getState().setTerminalCopyOnSelect(true));
		}
	});

	it("ignores releases that did not follow a left-button press inside the terminal", async () => {
		const { container } = render(<XtermTerminal theme="dark" />);
		state.lastTerminal!.selection = "should stay out";
		const host = container.querySelector(".terminal-xterm-host")!;

		fireEvent.pointerUp(document, { button: 0 });
		fireEvent.pointerDown(host, { button: 2 });
		fireEvent.pointerUp(document, { button: 2 });
		fireEvent.pointerDown(host, { button: 2 });
		fireEvent.pointerUp(document, { button: 0 });
		await new Promise((resolve) => window.setTimeout(resolve, 0));

		expect(window.ao!.clipboard.writeText).not.toHaveBeenCalled();
	});

	it("copies on the left release even when a right-button release happened mid-drag", async () => {
		const { container } = render(<XtermTerminal theme="dark" />);
		const host = container.querySelector(".terminal-xterm-host")!;
		state.lastTerminal!.selection = "kept armed";
		state.lastTerminal!.modes.mouseTrackingMode = "none";

		fireEvent.pointerDown(host, { button: 0 });
		fireEvent.pointerUp(document, { button: 2 });
		fireEvent.pointerUp(document, { button: 0 });

		await waitFor(() => expect(window.ao!.clipboard.writeText).toHaveBeenCalledWith("kept armed"));
	});

	it.each([
		["pointercancel", () => fireEvent.pointerCancel(document)],
		["window blur", () => window.dispatchEvent(new Event("blur"))],
	])("disarms the pending selection on %s so a later release does not copy", async (_name, cancel) => {
		const { container } = render(<XtermTerminal theme="dark" />);
		state.lastTerminal!.selection = "stale selection";

		fireEvent.pointerDown(container.querySelector(".terminal-xterm-host")!, { button: 0 });
		cancel();
		fireEvent.pointerUp(document, { button: 0 });
		await new Promise((resolve) => window.setTimeout(resolve, 0));

		expect(window.ao!.clipboard.writeText).not.toHaveBeenCalled();
		expect(screen.queryByRole("status")).not.toBeInTheDocument();
	});

	it("joins selected TUI rows that fill the whole grid width when copying", () => {
		render(<XtermTerminal theme="dark" />);
		const terminal = state.lastTerminal!;
		terminal.cols = 5;
		terminal.bufferLines = [
			{ isWrapped: false, translateToString: (t) => (t ? "hello" : "hello") },
			{ isWrapped: false, translateToString: (t) => (t ? "wo" : "wo   ") },
			{ isWrapped: false, translateToString: (t) => (t ? "next" : "next") },
		];
		terminal.selectionRange = { start: { x: 0, y: 0 }, end: { x: 3, y: 2 } };
		terminal.selection = "hello\nwo\nnext";

		terminal.keyHandler!({
			key: "c",
			metaKey: true,
			ctrlKey: false,
			shiftKey: false,
			preventDefault: vi.fn(),
			stopPropagation: vi.fn(),
		} as unknown as KeyboardEvent);

		expect(window.ao!.clipboard.writeText).toHaveBeenCalledWith("hellowo\nnext");
	});

	it.each([
		["joins a visibly full row despite stale backing padding", "hello   ", "hello\nwo", "hellowo"],
		["keeps a visibly short row separate despite stale backing text", "hi   stale", "hi\nwo", "hi\nwo"],
	])("%s after a terminal resize", (_name, backingText, selection, expected) => {
		render(<XtermTerminal theme="dark" />);
		const terminal = state.lastTerminal!;
		terminal.cols = 5;
		terminal.bufferLines = [
			{
				isWrapped: false,
				translateToString: (trimRight, startColumn = 0, endColumn = backingText.length) => {
					const text = backingText.slice(startColumn, endColumn);
					return trimRight ? text.trimEnd() : text;
				},
			},
			{ isWrapped: false, translateToString: (trimRight) => (trimRight ? "wo" : "wo   ") },
		];
		terminal.selectionRange = { start: { x: 0, y: 0 }, end: { x: 2, y: 1 } };
		terminal.selection = selection;

		terminal.keyHandler!({
			key: "c",
			metaKey: true,
			ctrlKey: false,
			shiftKey: false,
			altKey: false,
			preventDefault: vi.fn(),
			stopPropagation: vi.fn(),
		} as unknown as KeyboardEvent);

		expect(window.ao!.clipboard.writeText).toHaveBeenCalledWith(expected);
	});

	it("joins Windows CRLF rows without changing preserved row breaks", () => {
		setNavigatorPlatform("Win32");
		render(<XtermTerminal theme="dark" />);
		const terminal = state.lastTerminal!;
		terminal.cols = 5;
		terminal.bufferLines = [
			{ isWrapped: false, translateToString: (t) => (t ? "hello" : "hello") },
			{ isWrapped: false, translateToString: (t) => (t ? "wo" : "wo   ") },
			{ isWrapped: false, translateToString: (t) => (t ? "next" : "next") },
		];
		terminal.selectionRange = { start: { x: 0, y: 0 }, end: { x: 3, y: 2 } };
		terminal.selection = "hello\r\nwo\r\nnext";

		terminal.keyHandler!({
			key: "c",
			metaKey: false,
			ctrlKey: true,
			shiftKey: false,
			altKey: false,
			preventDefault: vi.fn(),
			stopPropagation: vi.fn(),
		} as unknown as KeyboardEvent);

		expect(window.ao!.clipboard.writeText).toHaveBeenCalledWith("hellowo\r\nnext");
	});

	it.each([
		["Linux x86_64", "bc\nhi"],
		["Win32", "bc\r\nhi"],
	])("preserves one row per buffer line for Alt-drag column selections on %s", async (platform, selection) => {
		setNavigatorPlatform(platform);
		const { container } = render(<XtermTerminal theme="dark" />);
		const terminal = state.lastTerminal!;
		terminal.cols = 5;
		terminal.bufferLines = [
			{ isWrapped: false, translateToString: (t) => (t ? "hello" : "hello") },
			{ isWrapped: false, translateToString: (t) => (t ? "thing" : "thing") },
		];
		terminal.selectionRange = { start: { x: 1, y: 0 }, end: { x: 3, y: 1 } };
		terminal.selection = selection;
		terminal.modes.mouseTrackingMode = "none";

		const host = container.querySelector(".terminal-xterm-host")!;
		fireEvent.pointerDown(host, { altKey: true, button: 0 });
		fireEvent.pointerUp(document, { altKey: true, button: 0 });

		await waitFor(() => expect(window.ao!.clipboard.writeText).toHaveBeenCalledWith(selection));
	});

	it("joins full-width rows of wide characters by cell coverage, not string length", () => {
		render(<XtermTerminal theme="dark" />);
		const terminal = state.lastTerminal!;
		// "你好你" occupies all 6 grid cells (3 wide chars) but is only 3 UTF-16
		// code units long — fullness must not compare string length to cols.
		terminal.cols = 6;
		terminal.bufferLines = [
			{ isWrapped: false, translateToString: (t) => (t ? "你好你" : "你好你") },
			{ isWrapped: false, translateToString: (t) => (t ? "ab" : "ab    ") },
		];
		terminal.selectionRange = { start: { x: 0, y: 0 }, end: { x: 0, y: 1 } };
		terminal.selection = "你好你\nab";

		terminal.keyHandler!({
			key: "c",
			metaKey: true,
			ctrlKey: false,
			shiftKey: false,
			preventDefault: vi.fn(),
			stopPropagation: vi.fn(),
		} as unknown as KeyboardEvent);

		expect(window.ao!.clipboard.writeText).toHaveBeenCalledWith("你好你ab");
	});

	it("keeps xterm-wrapped rows merged instead of re-splitting them", () => {
		render(<XtermTerminal theme="dark" />);
		const terminal = state.lastTerminal!;
		terminal.cols = 5;
		terminal.bufferLines = [
			{ isWrapped: false, translateToString: () => "hello" },
			{ isWrapped: true, translateToString: () => "world" },
			{ isWrapped: false, translateToString: () => "tail" },
		];
		terminal.selectionRange = { start: { x: 0, y: 0 }, end: { x: 4, y: 2 } };
		terminal.selection = "helloworld\ntail";

		terminal.keyHandler!({
			key: "c",
			metaKey: true,
			ctrlKey: false,
			shiftKey: false,
			preventDefault: vi.fn(),
			stopPropagation: vi.fn(),
		} as unknown as KeyboardEvent);

		expect(window.ao!.clipboard.writeText).toHaveBeenCalledWith("helloworldtail");
	});

	it("shows a copied toast after an explicit copy", async () => {
		render(<XtermTerminal theme="dark" />);
		state.lastTerminal!.selection = "toast selection";
		state.lastTerminal!.keyHandler!({
			key: "c",
			metaKey: true,
			ctrlKey: false,
			shiftKey: false,
			preventDefault: vi.fn(),
			stopPropagation: vi.fn(),
		} as unknown as KeyboardEvent);

		expect(await screen.findByRole("status")).toHaveTextContent("Copied to clipboard");
	});

	it("does not show a copied toast when clipboard write fails", async () => {
		window.ao!.clipboard.writeText = vi.fn().mockRejectedValue(new Error("clipboard failed"));
		render(<XtermTerminal theme="dark" />);
		state.lastTerminal!.selection = "failed selection";
		state.lastTerminal!.keyHandler!({
			key: "c",
			metaKey: true,
			ctrlKey: false,
			shiftKey: false,
			preventDefault: vi.fn(),
			stopPropagation: vi.fn(),
		} as unknown as KeyboardEvent);
		await Promise.resolve();

		expect(screen.queryByRole("status")).not.toBeInTheDocument();
	});

	it("hides the copied toast after a short delay", async () => {
		vi.useFakeTimers();
		try {
			render(<XtermTerminal theme="dark" />);
			state.lastTerminal!.selection = "timed selection";
			await act(async () => {
				state.lastTerminal!.keyHandler!({
					key: "c",
					metaKey: true,
					ctrlKey: false,
					shiftKey: false,
					preventDefault: vi.fn(),
					stopPropagation: vi.fn(),
				} as unknown as KeyboardEvent);
				await Promise.resolve();
			});

			expect(screen.getByRole("status")).toHaveTextContent("Copied to clipboard");

			await act(async () => {
				await vi.advanceTimersByTimeAsync(1600);
			});
			expect(screen.queryByRole("status")).not.toBeInTheDocument();
		} finally {
			vi.useRealTimers();
		}
	});

	it("leaves plain Ctrl+C as terminal input on non-Windows even when text is selected", () => {
		render(<XtermTerminal theme="dark" />);
		state.lastTerminal!.selection = "selected text";

		const event = {
			key: "c",
			metaKey: false,
			ctrlKey: true,
			shiftKey: false,
			altKey: false,
			preventDefault: vi.fn(),
			stopPropagation: vi.fn(),
		} as unknown as KeyboardEvent;
		const allowed = state.lastTerminal!.keyHandler!(event);

		expect(allowed).toBe(true);
		expect(event.preventDefault).not.toHaveBeenCalled();
		expect(event.stopPropagation).not.toHaveBeenCalled();
		expect(window.ao!.clipboard.writeText).not.toHaveBeenCalled();
	});

	it("copies selected text with plain Ctrl+C on Windows", () => {
		setNavigatorPlatform("Win32");
		render(<XtermTerminal theme="dark" />);
		state.lastTerminal!.selection = "windows copy";

		const event = {
			key: "c",
			metaKey: false,
			ctrlKey: true,
			shiftKey: false,
			altKey: false,
			preventDefault: vi.fn(),
			stopPropagation: vi.fn(),
		} as unknown as KeyboardEvent;
		const allowed = state.lastTerminal!.keyHandler!(event);

		expect(allowed).toBe(false);
		expect(event.preventDefault).toHaveBeenCalled();
		expect(event.stopPropagation).toHaveBeenCalled();
		expect(window.ao!.clipboard.writeText).toHaveBeenCalledWith("windows copy");
	});

	it("leaves plain Ctrl+C as terminal input on Windows when nothing is selected", () => {
		setNavigatorPlatform("Win32");
		render(<XtermTerminal theme="dark" />);
		state.lastTerminal!.selection = "";

		const event = {
			key: "c",
			metaKey: false,
			ctrlKey: true,
			shiftKey: false,
			altKey: false,
			preventDefault: vi.fn(),
			stopPropagation: vi.fn(),
		} as unknown as KeyboardEvent;
		const allowed = state.lastTerminal!.keyHandler!(event);

		expect(allowed).toBe(true);
		expect(event.preventDefault).not.toHaveBeenCalled();
		expect(event.stopPropagation).not.toHaveBeenCalled();
		expect(window.ao!.clipboard.writeText).not.toHaveBeenCalled();
	});

	it.each(["Linux x86_64", "Win32"])(
		"pastes once from the Electron clipboard on Ctrl+Shift+V for %s",
		async (platform) => {
			setNavigatorPlatform(platform);
			const onInput = vi.fn();
			window.ao!.clipboard.readText = vi.fn().mockResolvedValue("hello\nworld");
			const { container } = render(
				<XtermTerminal theme="dark" onReady={(terminal) => terminal.onUserInput(onInput)} />,
			);

			const event = {
				key: "v",
				metaKey: false,
				ctrlKey: true,
				shiftKey: true,
				altKey: false,
				preventDefault: vi.fn(),
				stopPropagation: vi.fn(),
			} as unknown as KeyboardEvent;
			const allowed = state.lastTerminal!.keyHandler!(event);
			const pasteEvent = new Event("paste", { bubbles: true, cancelable: true }) as ClipboardEvent;
			Object.defineProperty(pasteEvent, "clipboardData", {
				value: { getData: vi.fn().mockReturnValue("native paste") },
			});
			container.firstElementChild!.dispatchEvent(pasteEvent);
			await Promise.resolve();

			expect(allowed).toBe(false);
			expect(event.preventDefault).toHaveBeenCalled();
			expect(event.stopPropagation).toHaveBeenCalled();
			expect(window.ao!.clipboard.readText).toHaveBeenCalledTimes(1);
			expect(pasteEvent.defaultPrevented).toBe(true);
			expect(onInput).toHaveBeenCalledTimes(1);
			expect(onInput).toHaveBeenCalledWith("hello\rworld", "paste");
		},
	);

	it("supports plain Ctrl+V paste on Windows", async () => {
		setNavigatorPlatform("Win32");
		const onInput = vi.fn();
		window.ao!.clipboard.readText = vi.fn().mockResolvedValue("windows paste");
		render(<XtermTerminal theme="dark" onReady={(terminal) => terminal.onUserInput(onInput)} />);

		const event = {
			key: "v",
			metaKey: false,
			ctrlKey: true,
			shiftKey: false,
			altKey: false,
			preventDefault: vi.fn(),
			stopPropagation: vi.fn(),
		} as unknown as KeyboardEvent;
		const allowed = state.lastTerminal!.keyHandler!(event);
		await Promise.resolve();

		expect(allowed).toBe(false);
		expect(event.preventDefault).toHaveBeenCalled();
		expect(event.stopPropagation).toHaveBeenCalled();
		expect(window.ao!.clipboard.readText).toHaveBeenCalled();
		expect(onInput).toHaveBeenCalledWith("windows paste", "paste");
	});

	it("suppresses a queued native paste event after a handled paste shortcut", async () => {
		const onInput = vi.fn();
		window.ao!.clipboard.readText = vi.fn().mockResolvedValue("shortcut paste");
		const { container } = render(<XtermTerminal theme="dark" onReady={(terminal) => terminal.onUserInput(onInput)} />);

		const event = {
			key: "v",
			metaKey: false,
			ctrlKey: true,
			shiftKey: true,
			altKey: false,
			preventDefault: vi.fn(),
			stopPropagation: vi.fn(),
		} as unknown as KeyboardEvent;
		expect(state.lastTerminal!.keyHandler!(event)).toBe(false);
		await new Promise((resolve) => window.setTimeout(resolve, 0));

		const pasteEvent = new Event("paste", { bubbles: true, cancelable: true }) as ClipboardEvent;
		Object.defineProperty(pasteEvent, "clipboardData", {
			value: { getData: vi.fn().mockReturnValue("native paste") },
		});
		container.firstElementChild!.dispatchEvent(pasteEvent);
		await Promise.resolve();

		expect(pasteEvent.defaultPrevented).toBe(true);
		expect(onInput).toHaveBeenCalledTimes(1);
		expect(onInput).toHaveBeenCalledWith("shortcut paste", "paste");
	});

	describe("while the terminal search box has focus", () => {
		async function openSearch() {
			const onInput = vi.fn();
			const { container } = render(<XtermTerminal theme="dark" onReady={(terminal) => terminal.onUserInput(onInput)} />);
			const shell = container.firstElementChild!;
			fireEvent.contextMenu(shell);
			fireEvent.click(await screen.findByText("Search terminal"));
			const input = await screen.findByRole("searchbox", { name: "Search terminal" });
			await waitFor(() => expect(screen.queryByText("Paste")).not.toBeInTheDocument());
			return { input, onInput, shell };
		}

		function clipboardEvent(type: "copy" | "paste", text = "") {
			const event = new Event(type, { bubbles: true, cancelable: true }) as ClipboardEvent;
			Object.defineProperty(event, "clipboardData", {
				value: { getData: vi.fn().mockReturnValue(text), setData: vi.fn() },
			});
			return event;
		}

		it("leaves a paste to the input and never sends it to the terminal", async () => {
			const { input, onInput } = await openSearch();
			const event = clipboardEvent("paste", "secret\nrm -rf /");

			input.dispatchEvent(event);
			await Promise.resolve();

			expect(event.defaultPrevented).toBe(false);
			expect(onInput).not.toHaveBeenCalled();
		});

		it("still sends a paste aimed at the terminal itself to the terminal", async () => {
			const { onInput, shell } = await openSearch();
			const event = clipboardEvent("paste", "for the terminal");

			shell.firstElementChild!.dispatchEvent(event);

			expect(event.defaultPrevented).toBe(true);
			expect(onInput).toHaveBeenCalledWith("for the terminal", "paste");
		});

		it("does not send committed IME text to the terminal", async () => {
			const { input, onInput } = await openSearch();

			fireEvent.compositionEnd(input, { data: "検索" });

			expect(onInput).not.toHaveBeenCalled();
		});

		it("copies the input's text, not the terminal's selected match", async () => {
			const { input } = await openSearch();
			state.lastTerminal!.selection = "terminal match";

			const copy = clipboardEvent("copy");
			input.dispatchEvent(copy);
			const shortcut = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "c", metaKey: true });
			input.dispatchEvent(shortcut);

			expect(copy.defaultPrevented).toBe(false);
			expect(shortcut.defaultPrevented).toBe(false);
			expect(window.ao!.clipboard.writeText).not.toHaveBeenCalled();
		});

		it("does not open the terminal context menu, whose Paste writes to the terminal", async () => {
			const { input } = await openSearch();

			fireEvent.contextMenu(input);
			await new Promise((resolve) => window.setTimeout(resolve, 0));

			expect(screen.queryByText("Paste")).not.toBeInTheDocument();
		});
	});

	it("supports classic Windows terminal copy and paste shortcuts", async () => {
		const onInput = vi.fn();
		window.ao!.clipboard.readText = vi.fn().mockResolvedValue("insert paste");
		render(<XtermTerminal theme="dark" onReady={(terminal) => terminal.onUserInput(onInput)} />);
		state.lastTerminal!.selection = "insert copy";

		const copyEvent = {
			key: "Insert",
			metaKey: false,
			ctrlKey: true,
			shiftKey: false,
			altKey: false,
			preventDefault: vi.fn(),
			stopPropagation: vi.fn(),
		} as unknown as KeyboardEvent;
		expect(state.lastTerminal!.keyHandler!(copyEvent)).toBe(false);
		expect(window.ao!.clipboard.writeText).toHaveBeenCalledWith("insert copy");

		const pasteEvent = {
			key: "Insert",
			metaKey: false,
			ctrlKey: false,
			shiftKey: true,
			altKey: false,
			preventDefault: vi.fn(),
			stopPropagation: vi.fn(),
		} as unknown as KeyboardEvent;
		expect(state.lastTerminal!.keyHandler!(pasteEvent)).toBe(false);
		await Promise.resolve();

		expect(window.ao!.clipboard.readText).toHaveBeenCalled();
		expect(onInput).toHaveBeenCalledWith("insert paste", "paste");
	});

	it.each([
		["Option/Alt+Left", { key: "ArrowLeft", altKey: true }, "\x1bb"],
		["Option/Alt+Right", { key: "ArrowRight", altKey: true }, "\x1bf"],
		["Option/Alt+Backspace", { key: "Backspace", altKey: true }, "\x1b\x7f"],
		["Option/Alt+Delete", { key: "Delete", altKey: true }, "\x1bd"],
		["Ctrl+Left", { key: "ArrowLeft", ctrlKey: true }, "\x1b[1;5D"],
		["Ctrl+Right", { key: "ArrowRight", ctrlKey: true }, "\x1b[1;5C"],
		["Ctrl+Backspace", { key: "Backspace", ctrlKey: true }, "\x1b\x7f"],
		["Ctrl+Delete", { key: "Delete", ctrlKey: true }, "\x1bd"],
	])("normalizes %s into terminal input", (_name, init, expected) => {
		const onInput = vi.fn();
		render(<XtermTerminal theme="dark" onReady={(terminal) => terminal.onUserInput(onInput)} />);

		const event = {
			metaKey: false,
			ctrlKey: false,
			shiftKey: false,
			altKey: false,
			preventDefault: vi.fn(),
			stopPropagation: vi.fn(),
			...init,
		} as unknown as KeyboardEvent;
		const allowed = state.lastTerminal!.keyHandler!(event);

		expect(allowed).toBe(false);
		expect(event.preventDefault).toHaveBeenCalled();
		expect(event.stopPropagation).toHaveBeenCalled();
		expect(onInput).toHaveBeenCalledWith(expected, "shortcut");
	});

	it.each([
		["Cmd+Left", { key: "ArrowLeft", metaKey: true }, "\x01"],
		["Cmd+Right", { key: "ArrowRight", metaKey: true }, "\x05"],
		["Cmd+Backspace", { key: "Backspace", metaKey: true }, "\x15"],
	])("normalizes macOS %s into readline input", (_name, init, expected) => {
		setNavigatorPlatform("MacIntel");
		const onInput = vi.fn();
		render(<XtermTerminal theme="dark" onReady={(terminal) => terminal.onUserInput(onInput)} />);

		const event = {
			type: "keydown",
			ctrlKey: false,
			shiftKey: false,
			altKey: false,
			preventDefault: vi.fn(),
			stopPropagation: vi.fn(),
			...init,
		} as unknown as KeyboardEvent;
		const allowed = state.lastTerminal!.keyHandler!(event);

		expect(allowed).toBe(false);
		expect(event.preventDefault).toHaveBeenCalled();
		expect(event.stopPropagation).toHaveBeenCalled();
		expect(onInput).toHaveBeenCalledWith(expected, "shortcut");
	});

	it.each(["ArrowLeft", "Backspace"])("does not re-fire macOS Cmd+%s on the following keyup", (key) => {
		setNavigatorPlatform("MacIntel");
		const onInput = vi.fn();
		render(<XtermTerminal theme="dark" onReady={(terminal) => terminal.onUserInput(onInput)} />);

		const keyDown = {
			type: "keydown",
			key,
			metaKey: true,
			ctrlKey: false,
			shiftKey: false,
			altKey: false,
			preventDefault: vi.fn(),
			stopPropagation: vi.fn(),
		} as unknown as KeyboardEvent;
		expect(state.lastTerminal!.keyHandler!(keyDown)).toBe(false);
		expect(onInput).toHaveBeenCalledTimes(1);

		const keyUp = { ...keyDown, type: "keyup" } as unknown as KeyboardEvent;
		expect(state.lastTerminal!.keyHandler!(keyUp)).toBe(true);
		expect(onInput).toHaveBeenCalledTimes(1);
	});

	it("leaves Windows Home and End to xterm instead of rewriting them to Ctrl+A/E", () => {
		setNavigatorPlatform("Win32");
		const onInput = vi.fn();
		render(<XtermTerminal theme="dark" onReady={(terminal) => terminal.onUserInput(onInput)} />);

		for (const key of ["Home", "End"]) {
			const event = {
				type: "keydown",
				key,
				metaKey: false,
				ctrlKey: false,
				shiftKey: false,
				altKey: false,
				preventDefault: vi.fn(),
				stopPropagation: vi.fn(),
			} as unknown as KeyboardEvent;
			expect(state.lastTerminal!.keyHandler!(event)).toBe(true);
			expect(event.preventDefault).not.toHaveBeenCalled();
			expect(onInput).not.toHaveBeenCalled();
		}
	});

	it.each([
		["Option/Alt+Backspace", { key: "Backspace", altKey: true }, "\x1b\x7f"],
		["Ctrl+Backspace", { key: "Backspace", ctrlKey: true }, "\x1b\x7f"],
	])("keeps macOS %s as word-backwards deletion", (_name, init, expected) => {
		setNavigatorPlatform("MacIntel");
		const onInput = vi.fn();
		render(<XtermTerminal theme="dark" onReady={(terminal) => terminal.onUserInput(onInput)} />);

		const event = {
			type: "keydown",
			metaKey: false,
			ctrlKey: false,
			shiftKey: false,
			altKey: false,
			preventDefault: vi.fn(),
			stopPropagation: vi.fn(),
			...init,
		} as unknown as KeyboardEvent;
		expect(state.lastTerminal!.keyHandler!(event)).toBe(false);
		expect(onInput).toHaveBeenCalledWith(expected, "shortcut");
	});

	it("keeps Windows Ctrl+Left and Ctrl+Right as word movement", () => {
		setNavigatorPlatform("Win32");
		const onInput = vi.fn();
		render(<XtermTerminal theme="dark" onReady={(terminal) => terminal.onUserInput(onInput)} />);

		const left = {
			type: "keydown",
			key: "ArrowLeft",
			ctrlKey: true,
			metaKey: false,
			shiftKey: false,
			altKey: false,
			preventDefault: vi.fn(),
			stopPropagation: vi.fn(),
		} as unknown as KeyboardEvent;
		expect(state.lastTerminal!.keyHandler!(left)).toBe(false);
		expect(onInput).toHaveBeenCalledWith("\x1b[1;5D", "shortcut");

		const right = { ...left, key: "ArrowRight", preventDefault: vi.fn(), stopPropagation: vi.fn() } as unknown as KeyboardEvent;
		expect(state.lastTerminal!.keyHandler!(right)).toBe(false);
		expect(onInput).toHaveBeenCalledWith("\x1b[1;5C", "shortcut");
	});

	it("keeps Windows Ctrl+Backspace as word-backwards deletion", () => {
		setNavigatorPlatform("Win32");
		const onInput = vi.fn();
		render(<XtermTerminal theme="dark" onReady={(terminal) => terminal.onUserInput(onInput)} />);

		const event = {
			type: "keydown",
			key: "Backspace",
			ctrlKey: true,
			metaKey: false,
			shiftKey: false,
			altKey: false,
			preventDefault: vi.fn(),
			stopPropagation: vi.fn(),
		} as unknown as KeyboardEvent;
		expect(state.lastTerminal!.keyHandler!(event)).toBe(false);
		expect(onInput).toHaveBeenCalledWith("\x1b\x7f", "shortcut");
	});

	it.each(["ArrowLeft", "Backspace"])(
		"does not treat the Windows key plus %s as a macOS readline shortcut",
		(key) => {
			setNavigatorPlatform("Win32");
			const onInput = vi.fn();
			render(<XtermTerminal theme="dark" onReady={(terminal) => terminal.onUserInput(onInput)} />);

			const event = {
				type: "keydown",
				key,
				metaKey: true,
				ctrlKey: false,
				shiftKey: false,
				altKey: false,
				preventDefault: vi.fn(),
				stopPropagation: vi.fn(),
			} as unknown as KeyboardEvent;
			expect(state.lastTerminal!.keyHandler!(event)).toBe(true);
			expect(event.preventDefault).not.toHaveBeenCalled();
			expect(onInput).not.toHaveBeenCalled();
		},
	);

	it("does not re-fire a shortcut on the keyup that follows its keydown", () => {
		// xterm.js invokes attachCustomKeyEventHandler on keydown, keyup, AND
		// keypress for the same physical key press. Without gating on event.type,
		// releasing Ctrl+Backspace would emit the escape sequence a second time.
		const onInput = vi.fn();
		render(<XtermTerminal theme="dark" onReady={(terminal) => terminal.onUserInput(onInput)} />);

		const keyDown = {
			type: "keydown",
			key: "Backspace",
			ctrlKey: true,
			metaKey: false,
			shiftKey: false,
			altKey: false,
			preventDefault: vi.fn(),
			stopPropagation: vi.fn(),
		} as unknown as KeyboardEvent;
		expect(state.lastTerminal!.keyHandler!(keyDown)).toBe(false);
		expect(onInput).toHaveBeenCalledTimes(1);

		const keyUp = { ...keyDown, type: "keyup" } as unknown as KeyboardEvent;
		expect(state.lastTerminal!.keyHandler!(keyUp)).toBe(true);
		expect(onInput).toHaveBeenCalledTimes(1);
	});

	it("does not re-paste on the keyup that follows a Cmd+V keydown", async () => {
		window.ao!.clipboard.readText = vi.fn().mockResolvedValue("pasted once");
		const onInput = vi.fn();
		render(<XtermTerminal theme="dark" onReady={(terminal) => terminal.onUserInput(onInput)} />);

		const keyDown = {
			type: "keydown",
			key: "v",
			ctrlKey: false,
			metaKey: true,
			shiftKey: false,
			altKey: false,
			preventDefault: vi.fn(),
			stopPropagation: vi.fn(),
		} as unknown as KeyboardEvent;
		expect(state.lastTerminal!.keyHandler!(keyDown)).toBe(false);
		await Promise.resolve();

		const keyUp = { ...keyDown, type: "keyup" } as unknown as KeyboardEvent;
		expect(state.lastTerminal!.keyHandler!(keyUp)).toBe(true);
		await Promise.resolve();

		expect(window.ao!.clipboard.readText).toHaveBeenCalledTimes(1);
		expect(onInput).toHaveBeenCalledTimes(1);
	});

	it("sends the meta-return escape sequence for Shift+Enter and consumes the event", () => {
		const onInput = vi.fn();
		render(<XtermTerminal theme="dark" onReady={(terminal) => terminal.onUserInput(onInput)} />);

		const event = {
			type: "keydown",
			key: "Enter",
			metaKey: false,
			ctrlKey: false,
			shiftKey: true,
			altKey: false,
			preventDefault: vi.fn(),
			stopPropagation: vi.fn(),
		} as unknown as KeyboardEvent;
		const allowed = state.lastTerminal!.keyHandler!(event);

		expect(allowed).toBe(false);
		expect(event.preventDefault).toHaveBeenCalled();
		expect(event.stopPropagation).toHaveBeenCalled();
		expect(onInput).toHaveBeenCalledTimes(1);
		expect(onInput).toHaveBeenCalledWith("\x1b\r", "keyboard");
	});

	it("does not re-send the meta-return sequence on the keyup that follows Shift+Enter", () => {
		const onInput = vi.fn();
		render(<XtermTerminal theme="dark" onReady={(terminal) => terminal.onUserInput(onInput)} />);

		const keyDown = {
			type: "keydown",
			key: "Enter",
			metaKey: false,
			ctrlKey: false,
			shiftKey: true,
			altKey: false,
			preventDefault: vi.fn(),
			stopPropagation: vi.fn(),
		} as unknown as KeyboardEvent;
		expect(state.lastTerminal!.keyHandler!(keyDown)).toBe(false);
		expect(onInput).toHaveBeenCalledTimes(1);

		const keyUp = { ...keyDown, type: "keyup" } as unknown as KeyboardEvent;
		expect(state.lastTerminal!.keyHandler!(keyUp)).toBe(true);
		expect(onInput).toHaveBeenCalledTimes(1);
	});

	it("leaves plain Enter as normal terminal input rather than intercepting it", () => {
		const onInput = vi.fn();
		render(<XtermTerminal theme="dark" onReady={(terminal) => terminal.onUserInput(onInput)} />);

		const event = {
			type: "keydown",
			key: "Enter",
			metaKey: false,
			ctrlKey: false,
			shiftKey: false,
			altKey: false,
			preventDefault: vi.fn(),
			stopPropagation: vi.fn(),
		} as unknown as KeyboardEvent;
		const allowed = state.lastTerminal!.keyHandler!(event);

		expect(allowed).toBe(true);
		expect(event.preventDefault).not.toHaveBeenCalled();
		expect(event.stopPropagation).not.toHaveBeenCalled();
		expect(onInput).not.toHaveBeenCalled();
	});

	it("forwards keyboard input from explicit key events", () => {
		const onInput = vi.fn();
		render(<XtermTerminal theme="dark" onReady={(terminal) => terminal.onUserInput(onInput)} />);

		state.lastTerminal!.keyListeners.forEach((listener) => listener({ key: "a" }));

		expect(onInput).toHaveBeenCalledWith("a", "keyboard");
	});

	it("does not forward raw xterm data/control bytes as user input", () => {
		const onInput = vi.fn();
		render(
			<XtermTerminal
				theme="dark"
				supportsCursorColorScheme
				onReady={(terminal) => terminal.onUserInput(onInput)}
			/>,
		);

		// One onData hook exists for OSC 10/11/12 color replies (Cursor theme probes).
		expect(state.lastTerminal!.dataListeners.size).toBe(1);
		state.lastTerminal!.dataListeners.forEach((listener) => listener("\x1b[A"));
		expect(onInput).not.toHaveBeenCalled();

		state.lastTerminal!.dataListeners.forEach((listener) =>
			listener("\x1b]11;rgb:f5f5/f5f5/f4f4\x07"),
		);
		expect(onInput).toHaveBeenCalledWith("\x1b]11;rgb:f5f5/f5f5/f4f4\x07", "protocol");
	});

	it("forwards validated OSC replies for generic terminals without forwarding raw control bytes", () => {
		const onInput = vi.fn();
		render(
			<XtermTerminal
				theme="dark"
				paneScrollsByKeyboard
				onReady={(terminal) => terminal.onUserInput(onInput)}
			/>,
		);

		state.lastTerminal!.dataListeners.forEach((listener) => listener("\x1b[?997;1n"));
		expect(onInput).not.toHaveBeenCalled();
		state.lastTerminal!.dataListeners.forEach((listener) =>
			listener("\x1b]4;196;rgb:ffff/0000/8000\x07"),
		);
		expect(onInput).toHaveBeenCalledWith("\x1b]4;196;rgb:ffff/0000/8000\x07", "protocol");
	});

	it("forwards the cursor-position reply generated for a PTY request", () => {
		const onInput = vi.fn();
		let terminal: AttachableTerminal | undefined;
		render(<XtermTerminal theme="dark" onReady={(ready) => {
			terminal = ready;
			return ready.onUserInput(onInput);
		}} />);

		terminal!.write(new TextEncoder().encode("prompt\x1b"));
		terminal!.write(new TextEncoder().encode("[6n"));

		expect(onInput).toHaveBeenCalledWith("\x1b[7;21R", "protocol");
	});

	it("keeps pending cursor credits when more output is queued before parsing", () => {
		const onInput = vi.fn();
		let terminal: AttachableTerminal | undefined;
		render(<XtermTerminal theme="dark" onReady={(ready) => {
			terminal = ready;
			return ready.onUserInput(onInput);
		}} />);
		vi.spyOn(state.lastTerminal!, "write").mockImplementation(() => {});
		terminal!.write(new TextEncoder().encode("\x1b[6n"));
		terminal!.write(new TextEncoder().encode("tail"));
		state.lastTerminal!.dataListeners.forEach((listener) => listener("\x1b[7;21R"));
		expect(onInput).toHaveBeenCalledWith("\x1b[7;21R", "protocol");
	});

	it("answers Cursor color-scheme output queries", () => {
		const onInput = vi.fn();
		let terminal: AttachableTerminal | undefined;
		render(<XtermTerminal theme="light" supportsCursorColorScheme onReady={(ready) => {
			terminal = ready;
			return ready.onUserInput(onInput);
		}} />);
		onInput.mockClear();
		terminal!.write(new TextEncoder().encode("\x1b[?2031h"));
		expect(onInput).toHaveBeenCalledWith(expect.stringContaining("\x1b[?997;2n"), "protocol");
	});

	it("returns a CPR to a fresh shell PTY through coverInitialReplay", async () => {
		markTerminalHandleFresh("fresh-login");
		let output: (data: Uint8Array) => void = () => {};
		let opened: () => void = () => {};
		const sendInput = vi.fn();
		const mux: TerminalMux = {
			open: vi.fn(), close: vi.fn(), resize: vi.fn(), dispose: vi.fn(), sendInput,
			onData: (_id, listener) => { output = listener; return () => {}; },
			onOpened: (_id, listener) => { opened = listener; return () => {}; },
			onExit: () => () => {}, onError: () => () => {}, onConnectionChange: () => () => {},
		};
		function Shell() {
			const session = useTerminalSession(undefined, { daemonReady: true, coverInitialReplay: true, shellTerminalHandleId: "fresh-login", createMux: () => mux });
			return <XtermTerminal theme="dark" onReady={session.attach} />;
		}
		render(<QueryClientProvider client={new QueryClient()}><Shell /></QueryClientProvider>);
		act(() => {
			opened();
			output(new TextEncoder().encode("prompt\x1b"));
			output(new TextEncoder().encode("[6n"));
		});
		await waitFor(() => expect(sendInput).toHaveBeenCalledWith("fresh-login", "\x1b[7;21R"));
	});

	it("stops treating covered output as live after a fresh handle reconnects", async () => {
		markTerminalHandleFresh("fresh-then-reconnected");
		const outputs: Array<(data: Uint8Array) => void> = [];
		const opened: Array<() => void> = [];
		const connectionChanges: Array<(state: "open" | "closed") => void> = [];
		const sendInputs = [vi.fn(), vi.fn()];
		const createMux = vi.fn((): TerminalMux => {
			const index = outputs.length;
			return {
				open: vi.fn(), close: vi.fn(), resize: vi.fn(), dispose: vi.fn(), sendInput: sendInputs[index],
				onData: (_id, listener) => { outputs[index] = listener; return () => {}; },
				onOpened: (_id, listener) => { opened[index] = listener; return () => {}; },
				onExit: () => () => {}, onError: () => () => {},
				onConnectionChange: (listener) => { connectionChanges[index] = listener; return () => {}; },
			};
		});
		function Shell() {
			const session = useTerminalSession(undefined, { daemonReady: true, coverInitialReplay: true, shellTerminalHandleId: "fresh-then-reconnected", createMux });
			return <XtermTerminal theme="dark" onReady={session.attach} />;
		}
		render(<QueryClientProvider client={new QueryClient()}><Shell /></QueryClientProvider>);
		act(() => {
			opened[0]();
			connectionChanges[0]("closed");
		});
		await waitFor(() => expect(createMux).toHaveBeenCalledTimes(2), { timeout: 2_000 });
		const xtermWrite = vi.spyOn(state.lastTerminal!, "write");
		act(() => {
			opened[1]();
			outputs[1](new TextEncoder().encode("history\x1b[6n"));
		});
		await waitFor(() => expect(xtermWrite).toHaveBeenCalled());
		expect(sendInputs[1]).not.toHaveBeenCalled();
	});

	it.each(["remount", "existing"])("discards historical CPRs on %s pane mount", async (scenario) => {
		const outputs: Array<(data: Uint8Array) => void> = [];
		const opened: Array<() => void> = [];
		const sendInputs = [vi.fn(), vi.fn()];
		const createMux = vi.fn((): TerminalMux => {
			const index = outputs.length;
			return {
				open: vi.fn(), close: vi.fn(), resize: vi.fn(), dispose: vi.fn(), sendInput: sendInputs[index],
				onData: (_id, listener) => { outputs[index] = listener; return () => {}; },
				onOpened: (_id, listener) => { opened[index] = listener; return () => {}; },
				onExit: () => () => {}, onError: () => () => {},
				onConnectionChange: () => () => {},
			};
		});
		function Shell() {
			const session = useTerminalSession(undefined, { daemonReady: true, coverInitialReplay: true, shellTerminalHandleId: "mounted-existing", createMux });
			return <XtermTerminal theme="dark" onReady={session.attach} />;
		}
		if (scenario === "remount") {
			markTerminalHandleFresh("mounted-existing");
			const first = render(<QueryClientProvider client={new QueryClient()}><Shell /></QueryClientProvider>);
			act(() => opened[0]());
			first.unmount();
		}
		render(<QueryClientProvider client={new QueryClient()}><Shell /></QueryClientProvider>);
		const index = outputs.length - 1;
		const xtermWrite = vi.spyOn(state.lastTerminal!, "write");
		act(() => {
			opened[index]();
			outputs[index](new TextEncoder().encode("history\x1b[6n"));
		});
		await waitFor(() => expect(xtermWrite).toHaveBeenCalled());
		expect(sendInputs[index]).not.toHaveBeenCalled();
	});

	it("does not forward colour replies xterm makes while parsing a replayed scrollback", () => {
		const onInput = vi.fn();
		let terminal: AttachableTerminal | undefined;
		render(<XtermTerminal theme="dark" onReady={(handle) => { terminal = handle; handle.onUserInput(onInput); }} />);
		// The replay is still being parsed: its write has not called back yet.
		vi.spyOn(state.lastTerminal!, "write").mockImplementation(() => {});
		terminal!.write(new TextEncoder().encode("old output\x1b]11;?\x07"), undefined, "replay");
		state.lastTerminal!.dataListeners.forEach((listener) => listener("\x1b]11;rgb:f5f5/f5f5/f4f4\x07"));
		expect(onInput).not.toHaveBeenCalled();
	});

	it("does not forward an unsolicited cursor-position-shaped input", () => {
		const onInput = vi.fn();
		render(<XtermTerminal theme="dark" onReady={(terminal) => terminal.onUserInput(onInput)} />);

		state.lastTerminal!.dataListeners.forEach((listener) => listener("\x1b[7;21R"));

		expect(onInput).not.toHaveBeenCalled();
	});

	it("updates protocol handling when a retained terminal becomes a Cursor terminal", () => {
		const onInput = vi.fn();
		const { rerender } = render(
			<XtermTerminal theme="dark" onReady={(terminal) => terminal.onUserInput(onInput)} />,
		);
		onInput.mockClear();
		rerender(
			<XtermTerminal
				theme="dark"
				supportsCursorColorScheme
				onReady={(terminal) => terminal.onUserInput(onInput)}
			/>,
		);
		onInput.mockClear();
		state.lastTerminal!.dataListeners.forEach((listener) =>
			listener("\x1b]11;rgb:f5f5/f5f5/f4f4\x07"),
		);

		expect(onInput).toHaveBeenCalledWith("\x1b]11;rgb:f5f5/f5f5/f4f4\x07", "protocol");
	});

	it("reports live light and dark changes to mode 2031 subscribers", () => {
		const onInput = vi.fn();
		const view = render(
			<XtermTerminal theme="light" onReady={(terminal) => terminal.onUserInput(onInput)} />,
		);
		const setMode = state.lastTerminal!.csiHandlers.find(
			({ id }) => id.prefix === "?" && id.final === "h",
		);
		const resetMode = state.lastTerminal!.csiHandlers.find(
			({ id }) => id.prefix === "?" && id.final === "l",
		);

		expect(setMode?.callback([2031])).toBe(true);
		view.rerender(
			<XtermTerminal theme="dark" onReady={(terminal) => terminal.onUserInput(onInput)} />,
		);
		expect(onInput).toHaveBeenLastCalledWith("\x1b[?997;1n", "protocol");

		view.rerender(
			<XtermTerminal theme="light" onReady={(terminal) => terminal.onUserInput(onInput)} />,
		);
		expect(onInput).toHaveBeenLastCalledWith("\x1b[?997;2n", "protocol");

		expect(resetMode?.callback([2031])).toBe(true);
		onInput.mockClear();
		view.rerender(
			<XtermTerminal theme="dark" onReady={(terminal) => terminal.onUserInput(onInput)} />,
		);
		expect(onInput).not.toHaveBeenCalled();
	});

	it("reports named palette changes to mode 2031 subscribers", () => {
		const onInput = vi.fn();
		useUiStore.setState({ themeStyle: "orchestrate" });

		try {
			render(<XtermTerminal theme="dark" onReady={(terminal) => terminal.onUserInput(onInput)} />);
			const setMode = state.lastTerminal!.csiHandlers.find(
				({ id }) => id.prefix === "?" && id.final === "h",
			);

			expect(setMode?.callback([2031])).toBe(true);
			onInput.mockClear();
			act(() => useUiStore.getState().setThemeStyle("github"));

			expect(onInput).toHaveBeenLastCalledWith("\x1b[?997;1n", "protocol");
		} finally {
			act(() => useUiStore.setState({ themeStyle: "orchestrate" }));
		}
	});

	it("leaves unrelated private modes for xterm to handle", () => {
		render(<XtermTerminal theme="light" />);
		const setMode = state.lastTerminal!.csiHandlers.find(
			({ id }) => id.prefix === "?" && id.final === "h",
		);

		expect(setMode?.callback([25])).toBe(false);
	});

	it("enables color-scheme updates from mixed private mode sets without consuming them", () => {
		const onInput = vi.fn();
		const view = render(
			<XtermTerminal theme="light" onReady={(terminal) => terminal.onUserInput(onInput)} />,
		);
		const setMode = state.lastTerminal!.csiHandlers.find(
			({ id }) => id.prefix === "?" && id.final === "h",
		);

		expect(setMode?.callback([2031, 25])).toBe(false);
		view.rerender(
			<XtermTerminal theme="dark" onReady={(terminal) => terminal.onUserInput(onInput)} />,
		);
		expect(onInput).toHaveBeenLastCalledWith("\x1b[?997;1n", "protocol");
	});

	it("disables color-scheme updates from mixed private mode resets without consuming them", () => {
		const onInput = vi.fn();
		const view = render(
			<XtermTerminal theme="light" onReady={(terminal) => terminal.onUserInput(onInput)} />,
		);
		const setMode = state.lastTerminal!.csiHandlers.find(
			({ id }) => id.prefix === "?" && id.final === "h",
		);
		const resetMode = state.lastTerminal!.csiHandlers.find(
			({ id }) => id.prefix === "?" && id.final === "l",
		);

		expect(setMode?.callback([2031])).toBe(true);
		expect(resetMode?.callback([2031, 25])).toBe(false);
		view.rerender(
			<XtermTerminal theme="dark" onReady={(terminal) => terminal.onUserInput(onInput)} />,
		);
		expect(onInput).not.toHaveBeenCalled();
	});

	it("answers mixed color-scheme capability queries without consuming them", () => {
		const onInput = vi.fn();
		render(<XtermTerminal theme="light" onReady={(terminal) => terminal.onUserInput(onInput)} />);
		const capabilityQuery = state.lastTerminal!.csiHandlers.find(
			({ id }) => id.prefix === "?" && id.intermediates === "$" && id.final === "p",
		);

		expect(capabilityQuery?.callback([2031, 25])).toBe(false);
		expect(onInput).toHaveBeenCalledWith("\x1b[?2031;2$y", "protocol");
	});

	it("answers mixed color-scheme mode queries without consuming them", () => {
		const onInput = vi.fn();
		render(<XtermTerminal theme="light" onReady={(terminal) => terminal.onUserInput(onInput)} />);
		const modeQuery = state.lastTerminal!.csiHandlers.find(
			({ id }) => id.prefix === "?" && id.final === "n",
		);

		expect(modeQuery?.callback([996, 25])).toBe(false);
		expect(onInput).toHaveBeenCalledWith("\x1b[?997;2n", "protocol");
	});

	it("answers color-scheme capability and current-mode queries", () => {
		const onInput = vi.fn();
		render(<XtermTerminal theme="light" onReady={(terminal) => terminal.onUserInput(onInput)} />);
		const capabilityQuery = state.lastTerminal!.csiHandlers.find(
			({ id }) => id.prefix === "?" && id.intermediates === "$" && id.final === "p",
		);
		const modeQuery = state.lastTerminal!.csiHandlers.find(
			({ id }) => id.prefix === "?" && id.final === "n",
		);

		expect(capabilityQuery?.callback([2031])).toBe(true);
		expect(modeQuery?.callback([996])).toBe(true);
		expect(onInput.mock.calls).toEqual([
			["\x1b[?2031;2$y", "protocol"],
			["\x1b[?997;2n", "protocol"],
		]);
	});

	it("translates wheel motion into SGR wheel reports for zellij scrollback", () => {
		const onInput = vi.fn();
		render(<XtermTerminal theme="dark" onReady={(terminal) => terminal.onUserInput(onInput)} />);
		// rowHeight = fontSize(12) * lineHeight(1.35) = 16.2px; -50px => 3 lines up.
		const suppressed = state.lastTerminal!.wheelHandler!({ clientX: 0, clientY: 0, deltaY: -50 } as WheelEvent);

		expect(suppressed).toBe(false);
		expect(onInput).toHaveBeenCalledWith("\x1b[<64;1;1M\x1b[<64;1;1M\x1b[<64;1;1M", "wheel");
	});

	it.each([
		["transcript body", 180, 70, 5, 2],
		["pinned header", 180, 50, 5, 1],
		["outside top-left", 90, 40, 1, 1],
		["outside bottom-right", 2000, 2000, 80, 24],
	])("reports actual one-based wheel coordinates over %s", (_name, clientX, clientY, column, row) => {
		const onInput = vi.fn();
		render(<XtermTerminal theme="dark" onReady={(terminal) => terminal.onUserInput(onInput)} />);
		// Offset grid with 20px cells: models a moved and CSS-scaled terminal.
		vi.spyOn(state.lastTerminal!.screenElement, "getBoundingClientRect").mockReturnValue({
			left: 100, top: 50, width: 1600, height: 480,
		} as DOMRect);
		for (const [deltaY, button] of [[-1, 64], [1, 65]]) {
			state.lastTerminal!.wheelHandler!({ clientX, clientY, deltaY, deltaMode: 1 } as WheelEvent);
			expect(onInput).toHaveBeenLastCalledWith(`\x1b[<${button};${column};${row}M`, "wheel");
		}
	});

	it("does not invent mouse coordinates for an unmeasured terminal", () => {
		const onInput = vi.fn();
		render(<XtermTerminal theme="dark" onReady={(terminal) => terminal.onUserInput(onInput)} />);
		vi.spyOn(state.lastTerminal!.screenElement, "getBoundingClientRect").mockReturnValue({ width: 0, height: 0 } as DOMRect);
		state.lastTerminal!.wheelHandler!({ clientX: 100, clientY: 100, deltaY: -1, deltaMode: 1 } as WheelEvent);
		expect(onInput).not.toHaveBeenCalled();
	});

	it("handles line- and page-mode wheels (Linux/Windows mice), not just pixel deltas", () => {
		const onInput = vi.fn();
		render(<XtermTerminal theme="dark" onReady={(terminal) => terminal.onUserInput(onInput)} />);

		// DOM_DELTA_LINE: deltaY is already in lines, so one notch up => one report.
		expect(state.lastTerminal!.wheelHandler!({ clientX: 0, clientY: 0, deltaY: -1, deltaMode: 1 } as WheelEvent)).toBe(false);
		expect(onInput).toHaveBeenLastCalledWith("\x1b[<64;1;1M", "wheel");

		// DOM_DELTA_PAGE: one page down => rows (24) line reports down.
		onInput.mockClear();
		expect(state.lastTerminal!.wheelHandler!({ clientX: 0, clientY: 0, deltaY: 1, deltaMode: 2 } as WheelEvent)).toBe(false);
		expect(onInput).toHaveBeenLastCalledWith("\x1b[<65;1;1M".repeat(24), "wheel");
	});

	it("scrolls down on positive wheel delta and leaves zoom (ctrl/meta) wheel alone", () => {
		const onInput = vi.fn();
		render(<XtermTerminal theme="dark" onReady={(terminal) => terminal.onUserInput(onInput)} />);

		expect(state.lastTerminal!.wheelHandler!({ clientX: 0, clientY: 0, deltaY: 20 } as WheelEvent)).toBe(false);
		expect(onInput).toHaveBeenCalledWith("\x1b[<65;1;1M", "wheel");

		onInput.mockClear();
		expect(state.lastTerminal!.wheelHandler!({ clientX: 0, clientY: 0, deltaY: -50, ctrlKey: true } as WheelEvent)).toBe(false);
		expect(onInput).not.toHaveBeenCalled();
	});

	it("scrolls xterm's own viewport for normal-buffer panes with mouse tracking off (codex, plain shell)", () => {
		const onInput = vi.fn();
		render(<XtermTerminal theme="dark" onReady={(terminal) => terminal.onUserInput(onInput)} />);
		state.lastTerminal!.modes.mouseTrackingMode = "none";
		state.lastTerminal!.buffer.active.type = "normal";

		// rowHeight = 16.2px; -50px => 3 lines up. The pane never sees these bytes;
		// we scroll the terminal's retained scrollback locally instead.
		expect(state.lastTerminal!.wheelHandler!({ clientX: 0, clientY: 0, deltaY: -50 } as WheelEvent)).toBe(false);
		expect(state.lastTerminal!.scrollLines).toHaveBeenLastCalledWith(-3);
		expect(onInput).not.toHaveBeenCalled();

		expect(state.lastTerminal!.wheelHandler!({ clientX: 0, clientY: 0, deltaY: 20 } as WheelEvent)).toBe(false);
		expect(state.lastTerminal!.scrollLines).toHaveBeenLastCalledWith(1);
		expect(onInput).not.toHaveBeenCalled();
	});

	it("falls back to PageUp/PageDown for alt-buffer panes with mouse tracking off", () => {
		const onInput = vi.fn();
		render(<XtermTerminal theme="dark" onReady={(terminal) => terminal.onUserInput(onInput)} />);
		state.lastTerminal!.modes.mouseTrackingMode = "none";
		// Alt buffer: no local scrollback to move, and no keyboard-scroll hint, so a
		// page key per notch is the best fallback.
		state.lastTerminal!.buffer.active.type = "alternate";

		expect(state.lastTerminal!.wheelHandler!({ clientX: 0, clientY: 0, deltaY: -50 } as WheelEvent)).toBe(false);
		expect(onInput).toHaveBeenLastCalledWith("\x1b[5~", "wheel");
		expect(state.lastTerminal!.scrollLines).not.toHaveBeenCalled();

		expect(state.lastTerminal!.wheelHandler!({ clientX: 0, clientY: 0, deltaY: 20 } as WheelEvent)).toBe(false);
		expect(onInput).toHaveBeenLastCalledWith("\x1b[6~", "wheel");
	});

	it("sends SGR reports on Windows when the pane tracks the mouse (conpty delivers them to the app)", () => {
		setNavigatorPlatform("Win32");
		const onInput = vi.fn();
		render(<XtermTerminal theme="dark" onReady={(terminal) => terminal.onUserInput(onInput)} />);
		// A mouse-tracking pane gets SGR reports on every platform; on Windows conpty
		// forwards them straight to the app. Keyboard-scroll panes (opencode) opt out
		// via the paneScrollsByKeyboard hint, tested separately.
		state.lastTerminal!.modes.mouseTrackingMode = "any";

		expect(state.lastTerminal!.wheelHandler!({ clientX: 0, clientY: 0, deltaY: -50 } as WheelEvent)).toBe(false);
		expect(onInput).toHaveBeenLastCalledWith("\x1b[<64;1;1M".repeat(3), "wheel");
	});

	it("sends PageUp/PageDown for keyboard-scroll panes even under a mux (opencode on macOS/Linux)", () => {
		const onInput = vi.fn();
		render(<XtermTerminal theme="dark" paneScrollsByKeyboard onReady={(terminal) => terminal.onUserInput(onInput)} />);
		// Linux (beforeEach) + mouse tracking on: without the paneScrollsByKeyboard
		// hint this would send SGR reports; the hint forces page keys.
		state.lastTerminal!.modes.mouseTrackingMode = "any";

		expect(state.lastTerminal!.wheelHandler!({ clientX: 0, clientY: 0, deltaY: -50 } as WheelEvent)).toBe(false);
		expect(onInput).toHaveBeenLastCalledWith("\x1b[5~", "wheel");
	});

	it("routes web links to the AO browser and does not open the system browser", () => {
		const open = vi.spyOn(window, "open").mockReturnValue(null);
		const onLinkOpen = vi.fn();
		render(<XtermTerminal onLinkOpen={onLinkOpen} theme="dark" />);

		// A left-click on an http(s) link is reported to the parent (which shows it
		// in the AO Browser panel); it must NOT spawn a system-browser window.
		expect(state.linkHandler).toBeTypeOf("function");
		state.linkHandler!({} as MouseEvent, "https://example.com");

		expect(onLinkOpen).toHaveBeenCalledWith("https://example.com");
		expect(open).not.toHaveBeenCalled();
		open.mockRestore();
	});

	it("routes OSC 8 web links to the AO browser without a system-browser window", () => {
		const open = vi.spyOn(window, "open").mockReturnValue(null);
		const onLinkOpen = vi.fn();
		render(<XtermTerminal onLinkOpen={onLinkOpen} theme="dark" />);
		const oscLinkHandler = state.lastTerminal!.options.linkHandler as {
			activate: (event: MouseEvent, uri: string) => void;
		};

		oscLinkHandler.activate({} as MouseEvent, "http://localhost:3000");

		expect(onLinkOpen).toHaveBeenCalledWith("http://localhost:3000");
		expect(open).not.toHaveBeenCalled();
		open.mockRestore();
	});

	it.each(["plain", "OSC 8"])("activates %s session links inside AO", (kind) => {
		const onSessionLinkOpen = vi.fn();
		render(<XtermTerminal onSessionLinkOpen={onSessionLinkOpen} theme="dark" />);
		state.lastTerminal!.modes.mouseTrackingMode = "none";
		const osc = state.lastTerminal!.options.linkHandler as {
			activate: (event: MouseEvent, uri: string) => void;
		};
		if (kind === "OSC 8") {
			osc.activate({} as MouseEvent, "ao://sessions/project/session");
		} else {
			state.lastTerminal!.buffer.active.getLine = () =>
				testBufferLine(asciiCells("ao://sessions/project/session"));
			state.sessionLinkProvider!.provideLinks(1, (links) =>
				links![0]!.activate({} as MouseEvent),
			);
		}
		expect(onSessionLinkOpen).toHaveBeenCalledWith("ao://sessions/project/session");
	});

	it("opens a session link on a plain click while an application captures mouse input", () => {
		const onSessionLinkOpen = vi.fn();
		render(<XtermTerminal onSessionLinkOpen={onSessionLinkOpen} theme="dark" />);
		state.lastTerminal!.modes.mouseTrackingMode = "any";
		const handler = (state.lastTerminal!.options.linkHandler as {
			activate: (event: MouseEvent, uri: string) => void;
		}).activate;
		handler({ ctrlKey: false, metaKey: false } as MouseEvent, "ao://sessions/project/session");
		expect(onSessionLinkOpen).toHaveBeenCalledWith("ao://sessions/project/session");
	});

	it("routes malformed AO OSC links to in-app feedback without external dispatch", () => {
		const open = vi.spyOn(window, "open").mockReturnValue(null);
		const onSessionLinkOpen = vi.fn();
		render(<XtermTerminal onSessionLinkOpen={onSessionLinkOpen} theme="dark" />);
		state.lastTerminal!.modes.mouseTrackingMode = "none";
		const handler = (state.lastTerminal!.options.linkHandler as {
			activate: (event: MouseEvent, uri: string) => void;
		}).activate;
		handler({} as MouseEvent, "ao://sessions/project/session/kill");
		expect(onSessionLinkOpen).toHaveBeenCalledWith("ao://sessions/project/session/kill");
		expect(open).not.toHaveBeenCalled();
		open.mockRestore();
	});

	it("detects a session URL wrapped across terminal rows without consuming punctuation", () => {
		const onSessionLinkOpen = vi.fn();
		render(<XtermTerminal onSessionLinkOpen={onSessionLinkOpen} theme="dark" />);
		state.lastTerminal!.modes.mouseTrackingMode = "none";
		state.lastTerminal!.cols = 16;
		const rows = ["ao://sessions/pr", "oject/session)."];
		state.lastTerminal!.buffer.active.length = rows.length;
		state.lastTerminal!.buffer.active.getLine = (line) =>
			line >= rows.length
				? undefined
				: testBufferLine(asciiCells(rows[line]!), line === 1);
		state.sessionLinkProvider!.provideLinks(2, (links) => {
			expect(links?.[0]?.text).toBe("ao://sessions/project/session");
			expect(links?.[0]?.range).toEqual({
				start: { x: 1, y: 1 },
				end: { x: 13, y: 2 },
			});
			links?.[0]?.activate({} as MouseEvent);
		});
		expect(onSessionLinkOpen).toHaveBeenCalledWith("ao://sessions/project/session");
	});

	it.each([
		{
			name: "wide",
			prefix: [{ chars: "中", width: 2 }, { chars: "", width: 0 }, { chars: " ", width: 1 }],
			expected: { start: { x: 4, y: 1 }, end: { x: 20, y: 1 } },
		},
		{
			name: "combining",
			prefix: [{ chars: "e\u0301", width: 1 }, { chars: " ", width: 1 }],
			expected: { start: { x: 3, y: 1 }, end: { x: 19, y: 1 } },
		},
	])("maps a session link after $name characters to terminal cells", ({ prefix, expected }) => {
		render(<XtermTerminal onSessionLinkOpen={vi.fn()} theme="dark" />);
		const line = testBufferLine([
			...prefix,
			...asciiCells("ao://sessions/p/s"),
			{ chars: "", width: 1 },
		]);
		state.lastTerminal!.buffer.active.length = 1;
		state.lastTerminal!.buffer.active.getLine = (row) => (row === 0 ? line : undefined);

		state.sessionLinkProvider!.provideLinks(1, (links) => {
			expect(links?.[0]?.range).toEqual(expected);
		});
	});

	it("maps a wrapped session link with a wide character prefix to terminal cells", () => {
		render(<XtermTerminal onSessionLinkOpen={vi.fn()} theme="dark" />);
		state.lastTerminal!.cols = 10;
		const rows = [
			testBufferLine([
				{ chars: "中", width: 2 },
				{ chars: "", width: 0 },
				{ chars: " ", width: 1 },
				...asciiCells("ao://se"),
			]),
			testBufferLine(asciiCells("ssions/p/s"), true),
		];
		state.lastTerminal!.buffer.active.length = rows.length;
		state.lastTerminal!.buffer.active.getLine = (row) => rows[row];

		state.sessionLinkProvider!.provideLinks(2, (links) => {
			expect(links?.[0]?.range).toEqual({
				start: { x: 4, y: 1 },
				end: { x: 10, y: 2 },
			});
		});
	});

	it.each([
		["plain", "Option/Alt", { altKey: true }],
		["OSC 8", "Option/Alt", { altKey: true }],
		["plain", "Command", { metaKey: true }],
		["OSC 8", "Command", { metaKey: true }],
	])("opens %s web links in the system browser on %s+Click", (kind, _modifier, event) => {
		const openExternal = vi.fn().mockResolvedValue(undefined);
		window.ao!.app.openExternal = openExternal;
		const onLinkOpen = vi.fn();
		render(<XtermTerminal onLinkOpen={onLinkOpen} theme="dark" />);
		const oscHandler = state.lastTerminal!.options.linkHandler as { activate: (event: MouseEvent, uri: string) => void };
		const handler = kind === "plain" ? state.linkHandler! : oscHandler.activate;
		handler(event as unknown as MouseEvent, "https://example.com");
		expect(openExternal).toHaveBeenCalledWith("https://example.com");
		expect(onLinkOpen).not.toHaveBeenCalled();
	});

	it("opens non-web links (mailto:) in the system browser, not the AO browser", () => {
		const open = vi.spyOn(window, "open").mockReturnValue(null);
		const onLinkOpen = vi.fn();
		render(<XtermTerminal onLinkOpen={onLinkOpen} theme="dark" />);

		expect(state.linkHandler).toBeTypeOf("function");
		state.linkHandler!({} as MouseEvent, "mailto:dev@example.com");

		expect(open).toHaveBeenCalledWith("mailto:dev@example.com", "_blank", "noopener");
		expect(onLinkOpen).not.toHaveBeenCalled();
		open.mockRestore();
	});

	describe("mouse routing", () => {
		const press = (init: MouseEventInit = {}) => new MouseEvent("mousedown", { button: 0, ...init });
		type HoverHandler = { hover: (event: MouseEvent, uri: string) => void; leave: () => void };

		it("reports plain left presses to a mouse-tracking program and keeps Shift, other buttons and links local", () => {
			render(<XtermTerminal theme="dark" />);
			const terminal = state.lastTerminal!;
			const shouldForce = terminal._core._selectionService.shouldForceSelection;

			expect(terminal.options.macOptionClickForcesSelection).toBe(true);
			expect(terminal._core._selectionService.enable).not.toHaveBeenCalled();
			expect(terminal._core.element.classList.remove).not.toHaveBeenCalledWith("enable-mouse-events");
			expect(shouldForce(press())).toBe(false);
			expect(shouldForce(press({ shiftKey: true }))).toBe(true);
			// Alt stays xterm's column-selection modifier off macOS, so it is reported.
			expect(shouldForce(press({ altKey: true }))).toBe(false);
			expect(shouldForce(press({ button: 1 }))).toBe(true);
			expect(shouldForce(press({ button: 2 }))).toBe(true);

			const links = terminal.options.linkHandler as HoverHandler;
			act(() => links.hover(press(), "https://example.com"));
			expect(shouldForce(press())).toBe(true);
			act(() => links.leave());
			expect(shouldForce(press())).toBe(false);
		});

		it("forces selection with Option on macOS", () => {
			setNavigatorPlatform("MacIntel");
			render(<XtermTerminal theme="dark" />);
			const shouldForce = state.lastTerminal!._core._selectionService.shouldForceSelection;

			expect(shouldForce(press())).toBe(false);
			expect(shouldForce(press({ altKey: true }))).toBe(true);
			expect(shouldForce(press({ shiftKey: true }))).toBe(false);
		});

		it("keeps a press on an ao: session link local", () => {
			render(<XtermTerminal theme="dark" />);
			const shouldForce = state.lastTerminal!._core._selectionService.shouldForceSelection;
			state.lastTerminal!.buffer.active.getLine = () => testBufferLine(asciiCells("ao://sessions/project/session"));
			let links: ILink[] | undefined;
			state.sessionLinkProvider!.provideLinks(1, (provided) => {
				links = provided;
			});

			links![0].hover!(press(), links![0].text);
			expect(shouldForce(press())).toBe(true);
			links![0].leave!(press(), links![0].text);
			expect(shouldForce(press())).toBe(false);
		});

		it("always selects text when the setting says so, exactly as before", () => {
			act(() => useUiStore.getState().setTerminalClickMode("select"));
			render(<XtermTerminal theme="dark" />);
			const terminal = state.lastTerminal!;

			expect(terminal._core._selectionService.enable).toHaveBeenCalled();
			expect(terminal._core.element.classList.remove).toHaveBeenCalledWith("enable-mouse-events");
			expect(terminal._core._selectionService.shouldForceSelection(press())).toBe(true);
			expect(terminal._core._selectionService.shouldForceSelection({} as MouseEvent)).toBe(true);
		});

		it("applies a live change of the click setting", () => {
			render(<XtermTerminal theme="dark" />);
			const terminal = state.lastTerminal!;
			const shouldForce = terminal._core._selectionService.shouldForceSelection;

			act(() => useUiStore.getState().setTerminalClickMode("select"));
			expect(shouldForce(press())).toBe(true);
			expect(terminal._core._selectionService.enable).toHaveBeenCalled();
			expect(terminal._core.element.classList.remove).toHaveBeenCalledWith("enable-mouse-events");

			act(() => useUiStore.getState().setTerminalClickMode("app"));
			expect(shouldForce(press())).toBe(false);
			expect(terminal._core._selectionService.disable).toHaveBeenCalled();
			expect(terminal._core.element.classList.add).toHaveBeenCalledWith("enable-mouse-events");
		});

		it("forwards xterm's mouse reports, and nothing else, only during real mouse input", () => {
			const onInput = vi.fn();
			render(<XtermTerminal theme="dark" onReady={(terminal) => terminal.onUserInput(onInput)} />);
			const terminal = state.lastTerminal!;
			const emitData = (data: string) => terminal.dataListeners.forEach((listener) => listener(data));
			const emitBinary = (data: string) => terminal.binaryListeners.forEach((listener) => listener(data));

			// No mouse event has been dispatched yet: a report-shaped string is not user input.
			emitData("\x1b[<0;5;3M");
			expect(onInput).not.toHaveBeenCalled();

			window.dispatchEvent(new MouseEvent("mousedown"));
			emitData("\x1b[<0;5;3M");
			emitData("\x1b[<32;6;3M");
			emitData("\x1b[<0;6;3m");
			emitData("\x1b[<35;7;3M");
			emitBinary("\x1b[M !!");
			// Wheel reports are AO's own job; X10 bytes above 0x7f cannot cross the text path.
			emitData("\x1b[<64;5;3M");
			emitBinary("\x1b[M \x80!");
			emitData("plain typed text");
			emitData("\x1b[<0;5;3M\x1b[<0;5;3m");
			expect(onInput.mock.calls).toEqual([
				["\x1b[<0;5;3M", "mouse"],
				["\x1b[<32;6;3M", "mouse"],
				["\x1b[<0;6;3m", "mouse"],
				["\x1b[<35;7;3M", "hover"],
				["\x1b[M !!", "mouse"],
			]);

			onInput.mockClear();
			act(() => useUiStore.getState().setTerminalClickMode("select"));
			window.dispatchEvent(new MouseEvent("mousedown"));
			emitData("\x1b[<0;5;3M");
			expect(onInput).not.toHaveBeenCalled();
		});

		it("copies an OSC 52 write that follows a gesture sent to the program, and nothing else", async () => {
			const { container } = render(<XtermTerminal theme="dark" />);
			const host = container.querySelector(".terminal-xterm-host")!;
			const osc52 = state.lastTerminal!.oscHandlers.get(52)!;
			const write = (text: string) => osc52(`c;${btoa(text)}`);

			expect(write("unprompted")).toBe(true);
			expect(osc52("c;?")).toBe(true);
			fireEvent.pointerDown(host, { button: 0, clientX: 10, clientY: 10 });
			fireEvent.pointerUp(document, { button: 0 });
			expect(osc52("c;?")).toBe(true);
			write("copied by tmux");
			write("second write after the same gesture");

			await waitFor(() => expect(window.ao!.clipboard.writeText).toHaveBeenCalledWith("copied by tmux"));
			expect(window.ao!.clipboard.writeText).toHaveBeenCalledTimes(1);
			expect(window.ao!.clipboard.readText).not.toHaveBeenCalled();
		});

		it("does not let a late OSC 52 write replace a newer local copy", async () => {
			const { container } = render(<XtermTerminal theme="dark" />);
			const host = container.querySelector(".terminal-xterm-host")!;
			const terminal = state.lastTerminal!;

			// A drag goes to the program, then a Shift-drag copies a local selection.
			fireEvent.pointerDown(host, { button: 0 });
			fireEvent.pointerUp(document, { button: 0 });
			terminal.selection = "newer local selection";
			fireEvent.pointerDown(host, { button: 0, shiftKey: true });
			fireEvent.pointerUp(document, { button: 0, shiftKey: true });
			await waitFor(() => expect(window.ao!.clipboard.writeText).toHaveBeenCalledWith("newer local selection"));

			terminal.oscHandlers.get(52)!(`c;${btoa("late program copy")}`);
			await new Promise((resolve) => window.setTimeout(resolve, 0));
			expect(window.ao!.clipboard.writeText).toHaveBeenCalledTimes(1);
		});

		it("does not let a late OSC 52 write replace a copy made with the copy shortcut", async () => {
			const { container } = render(<XtermTerminal theme="dark" />);
			const terminal = state.lastTerminal!;

			fireEvent.pointerDown(container.querySelector(".terminal-xterm-host")!, { button: 0 });
			fireEvent.pointerUp(document, { button: 0 });
			terminal.selection = "copied with the shortcut";
			terminal.keyHandler!({
				key: "c",
				metaKey: true,
				ctrlKey: false,
				shiftKey: false,
				preventDefault: vi.fn(),
				stopPropagation: vi.fn(),
			} as unknown as KeyboardEvent);
			expect(window.ao!.clipboard.writeText).toHaveBeenCalledWith("copied with the shortcut");

			terminal.oscHandlers.get(52)!(`c;${btoa("late program copy")}`);
			await new Promise((resolve) => window.setTimeout(resolve, 0));
			expect(window.ao!.clipboard.writeText).toHaveBeenCalledTimes(1);
		});

		it("does not let a late OSC 52 write from another terminal replace a newer copy", async () => {
			const first = render(<XtermTerminal theme="dark" />);
			const programTerminal = state.lastTerminal!;
			const second = render(<XtermTerminal theme="dark" />);
			const copyingTerminal = state.lastTerminal!;
			expect(copyingTerminal).not.toBe(programTerminal);

			// A drag goes to the program in the first terminal...
			fireEvent.pointerDown(first.container.querySelector(".terminal-xterm-host")!, { button: 0 });
			fireEvent.pointerUp(document, { button: 0 });
			// ...then the user copies a selection in the second one.
			copyingTerminal.selection = "copied in the other terminal";
			copyingTerminal.keyHandler!({
				key: "c",
				metaKey: true,
				ctrlKey: false,
				shiftKey: false,
				preventDefault: vi.fn(),
				stopPropagation: vi.fn(),
			} as unknown as KeyboardEvent);
			expect(window.ao!.clipboard.writeText).toHaveBeenCalledWith("copied in the other terminal");

			programTerminal.oscHandlers.get(52)!(`c;${btoa("late program copy")}`);
			await new Promise((resolve) => window.setTimeout(resolve, 0));
			expect(window.ao!.clipboard.writeText).toHaveBeenCalledTimes(1);
			second.unmount();
		});

		it("ignores OSC 52 writes when copy on select is off", async () => {
			const { container } = render(<XtermTerminal theme="dark" />);
			act(() => useUiStore.getState().setTerminalCopyOnSelect(false));
			try {
				fireEvent.pointerDown(container.querySelector(".terminal-xterm-host")!, { button: 0 });
				fireEvent.pointerUp(document, { button: 0 });
				state.lastTerminal!.oscHandlers.get(52)!(`c;${btoa("nope")}`);
				await new Promise((resolve) => window.setTimeout(resolve, 0));
				expect(window.ao!.clipboard.writeText).not.toHaveBeenCalled();
			} finally {
				act(() => useUiStore.getState().setTerminalCopyOnSelect(true));
			}
		});

		it("does not re-copy an old selection when the program received the gesture", async () => {
			const { container } = render(<XtermTerminal theme="dark" />);
			state.lastTerminal!.selection = "older selection";

			fireEvent.pointerDown(container.querySelector(".terminal-xterm-host")!, { button: 0 });
			fireEvent.pointerUp(document, { button: 0 });
			await new Promise((resolve) => window.setTimeout(resolve, 0));

			expect(window.ao!.clipboard.writeText).not.toHaveBeenCalled();
		});

		it("shows the select-text hint once, on the first drag that goes to the program", async () => {
			const { container, unmount } = render(<XtermTerminal theme="dark" />);
			const host = container.querySelector(".terminal-xterm-host")!;

			fireEvent.pointerDown(host, { button: 0, clientX: 10, clientY: 10 });
			fireEvent.pointerMove(document, { buttons: 1, clientX: 12, clientY: 10 });
			expect(screen.queryByTestId("terminal-select-hint")).not.toBeInTheDocument();
			fireEvent.pointerMove(document, { buttons: 1, clientX: 40, clientY: 10 });
			const hint = await screen.findByTestId("terminal-select-hint");
			expect(hint).toHaveTextContent("Hold Shift and drag to select text");
			expect(useUiStore.getState().terminalSelectHintShown).toBe(true);
			expect(localStorage.getItem("ao.terminalSelectHintShown")).toBe("true");

			fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
			expect(screen.queryByTestId("terminal-select-hint")).not.toBeInTheDocument();
			fireEvent.pointerUp(document, { button: 0 });
			unmount();

			const { container: next } = render(<XtermTerminal theme="dark" />);
			const nextHost = next.querySelector(".terminal-xterm-host")!;
			fireEvent.pointerDown(nextHost, { button: 0, clientX: 10, clientY: 10 });
			fireEvent.pointerMove(document, { buttons: 1, clientX: 40, clientY: 10 });
			expect(screen.queryByTestId("terminal-select-hint")).not.toBeInTheDocument();
		});

		it("shows no hint for a drag that selects text", () => {
			const { container } = render(<XtermTerminal theme="dark" />);
			const host = container.querySelector(".terminal-xterm-host")!;

			fireEvent.pointerDown(host, { button: 0, shiftKey: true, clientX: 10, clientY: 10 });
			fireEvent.pointerMove(document, { buttons: 1, clientX: 40, clientY: 10 });
			state.lastTerminal!.modes.mouseTrackingMode = "none";
			fireEvent.pointerDown(host, { button: 0, clientX: 10, clientY: 10 });
			fireEvent.pointerMove(document, { buttons: 1, clientX: 40, clientY: 10 });

			expect(screen.queryByTestId("terminal-select-hint")).not.toBeInTheDocument();
		});
	});

	function dropTransfer(entry: { isDirectory: boolean }, files: File[]) {
		return { items: [{ webkitGetAsEntry: () => entry }], files, types: ["Files"] };
	}

	it("attaches a real dropped file's saved path, and still lets the drop bubble to the window", async () => {
		const saveDroppedFile = vi.fn().mockResolvedValue("/tmp/ao-dropped/notes.txt");
		window.ao!.terminal.saveDroppedFile = saveDroppedFile;
		const onInput = vi.fn();
		const { container } = render(
			<XtermTerminal theme="dark" onReady={(terminal) => terminal.onUserInput(onInput)} />,
		);
		const host = container.firstElementChild!;
		const bubbled = vi.fn();
		window.addEventListener("drop", bubbled);
		const file = new File(["hello"], "notes.txt", { type: "text/plain" });

		fireEvent.drop(host, { dataTransfer: dropTransfer({ isDirectory: false }, [file]) });
		await waitFor(() => expect(saveDroppedFile).toHaveBeenCalledWith({ name: "notes.txt", bytes: expect.any(Uint8Array) }));
		await waitFor(() => expect(onInput).toHaveBeenCalledWith("/tmp/ao-dropped/notes.txt ", "paste"));

		window.removeEventListener("drop", bubbled);
		// Regression: no stopPropagation here — _shell.tsx's window-level listener
		// still needs this drop to reset the drag-depth counter its preceding
		// dragenter bumped, or the next folder drag inherits a stale depth and
		// never shows the overlay.
		expect(bubbled).toHaveBeenCalledTimes(1);
	});

	it("types a sandbox path quoted for its shell, so a file name is never run", async () => {
		const saveDroppedFile = vi.fn().mockResolvedValue("/workspace/.ao/attachments/it's a $(id) `id`; x & y | z.txt");
		const onInput = vi.fn();
		const { container } = render(
			<XtermTerminal theme="dark" saveDroppedFile={saveDroppedFile} onReady={(terminal) => terminal.onUserInput(onInput)} />,
		);
		const file = new File(["hello"], "it's a $(id) `id`; x & y | z.txt", { type: "text/plain" });

		fireEvent.drop(container.firstElementChild!, { dataTransfer: dropTransfer({ isDirectory: false }, [file]) });
		await waitFor(() => expect(onInput).toHaveBeenCalledWith("'/workspace/.ao/attachments/it'\\''s a $(id) `id`; x & y | z.txt' ", "paste"));
	});

	it("takes no dropped files when the session cannot take them", async () => {
		const saveDroppedFile = vi.fn();
		window.ao!.terminal.saveDroppedFile = saveDroppedFile;
		const onInput = vi.fn();
		const { container } = render(<XtermTerminal theme="dark" saveDroppedFile={null} onReady={(terminal) => terminal.onUserInput(onInput)} />);
		const file = new File(["hello"], "notes.txt", { type: "text/plain" });
		const event = createEvent.drop(container.firstElementChild!, { dataTransfer: dropTransfer({ isDirectory: false }, [file]) });
		fireEvent(container.firstElementChild!, event);
		// Left to the window, which ignores a dropped file.
		expect(event.defaultPrevented).toBe(false);
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(saveDroppedFile).not.toHaveBeenCalled();
		expect(onInput).not.toHaveBeenCalled();
	});

	it("refuses a dropped file over the session's limit before reading it", async () => {
		const saveDroppedFile = vi.fn().mockResolvedValue("/workspace/.ao/attachments/small.txt");
		const onInput = vi.fn();
		const { container } = render(
			<XtermTerminal theme="dark" saveDroppedFile={saveDroppedFile} droppedFileMaxBytes={4} onReady={(terminal) => terminal.onUserInput(onInput)} />,
		);
		const big = new File(["hello"], "big.txt", { type: "text/plain" });
		const small = new File(["hi"], "small.txt", { type: "text/plain" });
		fireEvent.drop(container.firstElementChild!, { dataTransfer: dropTransfer({ isDirectory: false }, [big, small]) });
		await waitFor(() => expect(onInput).toHaveBeenCalledWith("'/workspace/.ao/attachments/small.txt' ", "paste"));
		expect(saveDroppedFile).toHaveBeenCalledTimes(1);
		expect(saveDroppedFile).toHaveBeenCalledWith({ name: "small.txt", bytes: expect.any(Uint8Array) });
	});

	it("shows that a dropped file is being placed, then says why one could not be, without blocking the terminal", async () => {
		let finishPlacing!: (path: string) => void;
		const saveDroppedFile = vi.fn(({ name }: { name: string }) => name === "notes.txt"
			? new Promise<string>((resolve) => (finishPlacing = resolve))
			: Promise.reject(new Error("This session does not allow workspace writes.")));
		const onInput = vi.fn();
		const { container } = render(
			<XtermTerminal theme="dark" saveDroppedFile={saveDroppedFile} droppedFileMaxBytes={1024 * 1024} onReady={(terminal) => terminal.onUserInput(onInput)} />,
		);
		const files = [
			new File(["hello"], "notes.txt", { type: "text/plain" }),
			new File(["hello"], "locked.txt", { type: "text/plain" }),
			new File([new Uint8Array(1024 * 1024 + 1)], "huge.bin", { type: "application/octet-stream" }),
		];
		fireEvent.drop(container.firstElementChild!, { dataTransfer: dropTransfer({ isDirectory: false }, files) });
		const placing = await screen.findByRole("status");
		expect(placing).toHaveTextContent("Attaching 3 files…");
		expect(placing).toHaveClass("pointer-events-none");
		finishPlacing("/workspace/.ao/attachments/notes.txt");
		const alert = await screen.findByRole("alert");
		expect(alert).toHaveTextContent("Couldn’t attach locked.txt: This session does not allow workspace writes.");
		expect(alert).toHaveTextContent("Couldn’t attach huge.bin: The file is larger than 1 MB, the most this session takes.");
		expect(screen.queryByRole("status")).not.toBeInTheDocument();
		// The file that was placed is still typed.
		expect(onInput).toHaveBeenCalledWith("'/workspace/.ao/attachments/notes.txt' ", "paste");
		fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
	});

	it("shows a local save's progress only when it is slow", async () => {
		vi.useFakeTimers();
		try {
			let finish!: (path: string) => void;
			window.ao!.terminal.saveDroppedFile = vi.fn(() => new Promise<string>((resolve) => (finish = resolve)));
			const { container } = render(<XtermTerminal theme="dark" />);
			fireEvent.drop(container.firstElementChild!, { dataTransfer: dropTransfer({ isDirectory: false }, [new File(["x"], "quick.txt")]) });
			await act(async () => {
				await vi.advanceTimersByTimeAsync(100);
			});
			expect(screen.queryByRole("status")).not.toBeInTheDocument();
			await act(async () => {
				await vi.advanceTimersByTimeAsync(400);
			});
			expect(screen.getByRole("status")).toHaveTextContent("Attaching quick.txt…");
			await act(async () => {
				finish("/tmp/ao-dropped/quick.txt");
				await vi.advanceTimersByTimeAsync(0);
			});
			expect(screen.queryByRole("status")).not.toBeInTheDocument();
			expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		} finally {
			vi.useRealTimers();
		}
	});

	// Regression: a dropped folder is the app-wide "open as project" gesture
	// (_shell.tsx's window-level drop handler), not a file to attach — dropping
	// one over an active terminal pane must not be swallowed as a file-attach.
	it("lets a dropped folder bubble to the window instead of attaching it as a file", () => {
		const saveDroppedFile = vi.fn();
		window.ao!.terminal.saveDroppedFile = saveDroppedFile;
		const { container } = render(<XtermTerminal theme="dark" />);
		const host = container.firstElementChild!;
		const bubbled = vi.fn();
		window.addEventListener("drop", bubbled);
		const folder = new File([], "my-project");

		fireEvent.drop(host, { dataTransfer: dropTransfer({ isDirectory: true }, [folder]) });

		window.removeEventListener("drop", bubbled);
		expect(bubbled).toHaveBeenCalledTimes(1);
		expect(saveDroppedFile).not.toHaveBeenCalled();
	});

	it("does not extend a drag selection into a neighboring pane or keep auto-scrolling", () => {
		render(<XtermTerminal theme="dark" />);
		const selectionService = state.lastTerminal!._core._selectionService;
		const listener = selectionService._mouseMoveListener!;

		// Simulate xterm's timer having been armed by a previous drag below the
		// terminal before the pointer crosses horizontally into the sidebar.
		selectionService._dragScrollAmount = 1;
		listener(new MouseEvent("mousemove", { clientX: 801 }));
		expect(state.mouseMoveListener).not.toHaveBeenCalled();
		expect(selectionService._dragScrollAmount).toBe(0);

		listener(new MouseEvent("mousemove", { clientX: 800 }));
		expect(state.mouseMoveListener).toHaveBeenCalledTimes(1);
	});
});

describe("useTerminalSession cloud wake", () => {
	// A cloud pane whose mux connections are recorded: whether each asked to
	// wake the session, and its connection, open and input seams.
	function cloudPane(desiredState = "running") {
		const session = {
			id: "cloud-1", provider: "opencode", terminalHandleId: "cloud-pane",
			cloud: { orgId: "org-1", desiredState, observedState: desiredState === "paused" ? "stopped" : "running" },
		} as unknown as WorkspaceSession;
		const wakes: boolean[] = [];
		const changes: Array<(state: "open" | "closed" | "waiting" | "paused") => void> = [];
		const opened: Array<() => void> = [];
		const sendInputs: Array<ReturnType<typeof vi.fn<TerminalMux["sendInput"]>>> = [];
		const ready: { terminal?: AttachableTerminal; wake?: () => void } = {};
		const createMux = vi.fn(({ wake }: { wake: boolean }): TerminalMux => {
			const index = wakes.length;
			wakes.push(wake);
			sendInputs[index] = vi.fn<TerminalMux["sendInput"]>();
			return {
				open: vi.fn(), close: vi.fn(), resize: vi.fn(), dispose: vi.fn(), sendInput: sendInputs[index],
				onData: () => () => {},
				onOpened: (_id, listener) => { opened[index] = listener; return () => {}; },
				onExit: () => () => {}, onError: () => () => {},
				onConnectionChange: (listener) => { changes[index] = listener; return () => {}; },
			};
		});
		function Pane({ visible }: { visible: boolean }) {
			const terminal = useTerminalSession(session, { daemonReady: true, isVisible: visible, createMux });
			ready.wake = terminal.wake;
			return <XtermTerminal theme="dark" onReady={(attachable) => { ready.terminal = attachable; return terminal.attach(attachable); }} />;
		}
		const client = new QueryClient();
		const view = render(<QueryClientProvider client={client}><Pane visible /></QueryClientProvider>);
		const show = (visible: boolean) => view.rerender(<QueryClientProvider client={client}><Pane visible={visible} /></QueryClientProvider>);
		return { createMux, wakes, changes, opened, sendInputs, show, ready };
	}
	const pastFirstRetry = () => act(() => new Promise((resolve) => setTimeout(resolve, 1_200)));

	it("does not reconnect a pane off screen on its own, and reconnects once it is shown, asking to wake only a paused session", async () => {
		const pane = cloudPane();
		// A running session's pane never asks to wake it: a waking ticket counts
		// as using the session.
		expect(pane.wakes).toEqual([false]);
		act(() => pane.opened[0]());
		pane.show(false);
		act(() => pane.changes[0]("closed"));
		await pastFirstRetry();
		expect(pane.createMux).toHaveBeenCalledTimes(1);
		pane.show(true);
		await waitFor(() => expect(pane.createMux).toHaveBeenCalledTimes(2));
		expect(pane.wakes).toEqual([false, false]);

		// A paused session's pane shown (opened) asks to wake it.
		const paused = cloudPane("paused");
		expect(paused.wakes).toEqual([true]);
	});

	// A stream the control plane dropped on a running session is reconnected
	// without asking to wake, so it neither wakes the session nor counts as
	// someone using it.
	it("reconnects a shown pane by itself without asking to wake", async () => {
		const pane = cloudPane();
		act(() => pane.opened[0]());
		act(() => pane.changes[0]("closed"));
		await waitFor(() => expect(pane.createMux).toHaveBeenCalledTimes(2), { timeout: 3_000 });
		expect(pane.wakes).toEqual([false, false]);
	});

	it("waits on a paused session without polling, and typing in it wakes it and then delivers the keys", async () => {
		const pane = cloudPane();
		act(() => pane.opened[0]());
		act(() => pane.changes[0]("closed"));
		await waitFor(() => expect(pane.createMux).toHaveBeenCalledTimes(2), { timeout: 3_000 });
		// The control plane says paused though the app still shows it running:
		// the person's key wakes it all the same.
		act(() => pane.changes[1]("paused"));
		await pastFirstRetry();
		expect(pane.createMux).toHaveBeenCalledTimes(2);
		act(() => { pane.ready.terminal!.sendUserInput("ls\r", "keyboard"); });
		await waitFor(() => expect(pane.createMux).toHaveBeenCalledTimes(3));
		expect(pane.wakes).toEqual([false, false, true]);
		act(() => pane.opened[2]());
		await waitFor(() => expect(pane.sendInputs[2]).toHaveBeenCalledWith("cloud-pane", "ls\r"));
	});
});

describe("useTerminalSession cloud wake by click", () => {
	it("wakes a pane waiting on its paused session when the person clicks into it, and does nothing for a live one", async () => {
		const session = {
			id: "cloud-2", provider: "opencode", terminalHandleId: "cloud-pane-2",
			cloud: { orgId: "org-1", desiredState: "running", observedState: "running" },
		} as unknown as WorkspaceSession;
		const wakes: boolean[] = [];
		const changes: Array<(state: "open" | "closed" | "waiting" | "paused") => void> = [];
		const opened: Array<() => void> = [];
		const createMux = vi.fn(({ wake }: { wake: boolean }): TerminalMux => {
			const index = wakes.length;
			wakes.push(wake);
			return {
				open: vi.fn(), close: vi.fn(), resize: vi.fn(), dispose: vi.fn(), sendInput: vi.fn(),
				onData: () => () => {},
				onOpened: (_id, listener) => { opened[index] = listener; return () => {}; },
				onExit: () => () => {}, onError: () => () => {},
				onConnectionChange: (listener) => { changes[index] = listener; return () => {}; },
			};
		});
		const hook: { wake?: () => void } = {};
		function Pane() {
			const terminal = useTerminalSession(session, { daemonReady: true, isVisible: true, createMux });
			hook.wake = terminal.wake;
			return <XtermTerminal theme="dark" onReady={terminal.attach} />;
		}
		render(<QueryClientProvider client={new QueryClient()}><Pane /></QueryClientProvider>);
		act(() => opened[0]());
		act(() => hook.wake!());
		expect(createMux).toHaveBeenCalledTimes(1);
		act(() => changes[0]("paused"));
		act(() => hook.wake!());
		await waitFor(() => expect(createMux).toHaveBeenCalledTimes(2));
		expect(wakes).toEqual([false, true]);
	});
});

describe("useTerminalSession follows its session pausing", () => {
	// A cloud pane of either kind whose session lifecycle the test sets, as the
	// session list reports it, with its mux connections recorded: the session's
	// agent pane (the hook gets the session), and a workspace shell of the
	// session (the hook gets no session, only its handle and the session's
	// lifecycle, as TerminalPane passes them).
	function pausablePane(kind: "agent" | "shell") {
		const lifecycleFor = (desiredState: string, observedState?: string) => ({
			desiredState, observedState: observedState ?? (desiredState === "paused" ? "stopped" : "running"),
		});
		const sessionFor = (desiredState: string, observedState?: string) => ({
			id: "cloud-3", provider: "opencode", terminalHandleId: "cloud-pane-3",
			cloud: { orgId: "org-1", ...lifecycleFor(desiredState, observedState) },
		}) as unknown as WorkspaceSession;
		const handle = kind === "agent" ? "cloud-pane-3" : "cloud-shell-3";
		const wakes: boolean[] = [];
		const changes: Array<(state: "open" | "closed" | "waiting" | "paused") => void> = [];
		const opened: Array<() => void> = [];
		const sendInputs: Array<ReturnType<typeof vi.fn<TerminalMux["sendInput"]>>> = [];
		const createMux = vi.fn(({ wake }: { wake: boolean }): TerminalMux => {
			const index = wakes.length;
			wakes.push(wake);
			sendInputs[index] = vi.fn<TerminalMux["sendInput"]>();
			return {
				open: vi.fn(), close: vi.fn(), resize: vi.fn(), dispose: vi.fn(), sendInput: sendInputs[index],
				onData: () => () => {},
				onOpened: (_id, listener) => { opened[index] = listener; return () => {}; },
				onExit: () => () => {}, onError: () => () => {},
				onConnectionChange: (listener) => { changes[index] = listener; return () => {}; },
			};
		});
		const hook: { terminal?: AttachableTerminal; wake?: () => void; paused?: boolean } = {};
		function Pane({ desired, observed }: { desired: string; observed?: string }) {
			const terminal = useTerminalSession(
				kind === "agent" ? sessionFor(desired, observed) : undefined,
				{
					daemonReady: true, isVisible: true, createMux,
					...(kind === "shell" ? { shellTerminalHandleId: handle, cloudLifecycle: lifecycleFor(desired, observed) } : {}),
				},
			);
			hook.wake = terminal.wake;
			hook.paused = terminal.paused;
			return <XtermTerminal theme="dark" onReady={(attachable) => { hook.terminal = attachable; return terminal.attach(attachable); }} />;
		}
		const client = new QueryClient();
		const view = render(<QueryClientProvider client={client}><Pane desired="running" /></QueryClientProvider>);
		const set = (desired: string, observed?: string) =>
			view.rerender(<QueryClientProvider client={client}><Pane desired={desired} observed={observed} /></QueryClientProvider>);
		return { createMux, wakes, changes, opened, sendInputs, hook, set, handle };
	}

	// The paused sandbox's stream stayed open for minutes after the pause: the
	// pane looked connected, showed no paused state, and a click or a key did
	// nothing. Every kind of cloud pane now follows the session status the app
	// tracks.
	for (const kind of ["agent", "shell"] as const) {
		it(`shows the session paused as soon as it pauses, though its stream is still open, and a key wakes it (${kind} pane)`, async () => {
			const pane = pausablePane(kind);
			act(() => pane.opened[0]());
			expect(pane.hook.paused).toBe(false);
			pane.set("paused");
			await waitFor(() => expect(pane.hook.paused).toBe(true));
			// The old stream ending later is no reason to reconnect: it would only be refused.
			act(() => pane.changes[0]("closed"));
			await act(() => new Promise((resolve) => setTimeout(resolve, 1_200)));
			expect(pane.createMux).toHaveBeenCalledTimes(1);
			// A key wakes it, and is delivered once the woken terminal takes input.
			act(() => { pane.hook.terminal!.sendUserInput("ls\r", "keyboard"); });
			await waitFor(() => expect(pane.createMux).toHaveBeenCalledTimes(2));
			expect(pane.wakes).toEqual([false, true]);
			act(() => pane.opened[1]());
			await waitFor(() => expect(pane.sendInputs[1]).toHaveBeenCalledWith(pane.handle, "ls\r"));
			expect(pane.hook.paused).toBe(false);
		});

		it(`wakes a pane its session paused under on a click (${kind} pane)`, async () => {
			const pane = pausablePane(kind);
			act(() => pane.opened[0]());
			pane.set("paused");
			await waitFor(() => expect(pane.hook.paused).toBe(true));
			act(() => pane.hook.wake!());
			await waitFor(() => expect(pane.createMux).toHaveBeenCalledTimes(2));
			expect(pane.wakes).toEqual([false, true]);
		});

		// A pause the scanner set and a resume cancelled before the sandbox
		// stopped never reached the pane: it does not flash "Paused".
		it(`does not show a pause that never stopped the sandbox (${kind} pane)`, async () => {
			const pane = pausablePane(kind);
			act(() => pane.opened[0]());
			pane.set("paused", "running");
			pane.set("running");
			await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
			expect(pane.hook.paused).toBe(false);
			expect(pane.createMux).toHaveBeenCalledTimes(1);
		});
	}
});

describe("useTerminalSession keeps the keys typed while its session wakes", () => {
	beforeEach(() => resetWakeKeysForTests());

	// A cloud agent pane whose mux connections are recorded, which the test can
	// mount again (as a woken worker's new epoch does).
	function wakingPane(sessionId = "cloud-4", provider = "opencode") {
		const session = {
			id: sessionId, provider, terminalHandleId: sessionId,
			cloud: { orgId: "org-1", desiredState: "running", observedState: "running" },
		} as unknown as WorkspaceSession;
		const wakes: boolean[] = [];
		const changes: Array<(state: "open" | "closed" | "waiting" | "paused") => void> = [];
		const opened: Array<() => void> = [];
		const errors: Array<(message: string) => void> = [];
		const sendInputs: Array<ReturnType<typeof vi.fn<TerminalMux["sendInput"]>>> = [];
		const createMux = vi.fn(({ wake }: { wake: boolean }): TerminalMux => {
			const index = wakes.length;
			wakes.push(wake);
			sendInputs[index] = vi.fn<TerminalMux["sendInput"]>();
			return {
				open: vi.fn(), close: vi.fn(), resize: vi.fn(), dispose: vi.fn(), sendInput: sendInputs[index],
				onData: () => () => {},
				onOpened: (_id, listener) => { opened[index] = listener; return () => {}; },
				onExit: () => () => {},
				onError: (_id, listener) => { errors[index] = listener; return () => {}; },
				onConnectionChange: (listener) => { changes[index] = listener; return () => {}; },
			};
		});
		const hook: { terminal?: AttachableTerminal; writeln?: ReturnType<typeof vi.fn> } = {};
		function Pane() {
			const terminal = useTerminalSession(session, { daemonReady: true, isVisible: true, createMux });
			return <XtermTerminal theme="dark" onReady={(attachable) => {
				hook.terminal = attachable;
				hook.writeln = vi.spyOn(attachable, "writeln") as unknown as ReturnType<typeof vi.fn>;
				return terminal.attach(attachable);
			}} />;
		}
		const client = new QueryClient();
		const view = render(<QueryClientProvider client={client}><Pane key="1" /></QueryClientProvider>);
		const remount = () => view.rerender(<QueryClientProvider client={client}><Pane key="2" /></QueryClientProvider>);
		const type = (text: string) => {
			for (const character of text) act(() => { hook.terminal!.sendUserInput(character, "keyboard"); });
		};
		const sent = (index: number) => (sendInputs[index]?.mock.calls ?? []).map((call) => call[1]);
		return { createMux, wakes, changes, opened, errors, sendInputs, hook, remount, type, sent, view };
	}

	it("delivers every key typed while paused, once and in order, after a wake whose first ticket is refused while the session resumes", async () => {
		const pane = wakingPane();
		act(() => pane.opened[0]());
		act(() => pane.changes[0]("paused"));
		// The first key wakes it; the keys typed while it wakes are held too.
		pane.type("echo hi4\r");
		await waitFor(() => expect(pane.createMux).toHaveBeenCalledTimes(2));
		expect(pane.wakes).toEqual([false, true]);
		// The waking session's worker is not up yet: the control plane answers
		// the ticket 409 and the pane asks again.
		act(() => pane.changes[1]("waiting"));
		pane.type("!");
		await waitFor(() => expect(pane.createMux).toHaveBeenCalledTimes(3), { timeout: 3_000 });
		act(() => pane.opened[2]());
		expect(pane.sent(2)).toEqual(["echo hi4\r!"]);
		expect(pane.sent(1)).toEqual([]);
		// Once: a later reconnect sends none of them again.
		act(() => pane.changes[2]("closed"));
		await waitFor(() => expect(pane.createMux).toHaveBeenCalledTimes(4), { timeout: 3_000 });
		act(() => pane.opened[3]());
		expect(pane.sent(3)).toEqual([]);
	});

	it("delivers them after the pane is mounted again for the woken worker, past the line-buffered echo", async () => {
		// codex panes buffer a typed line locally until Enter; held keys go to the
		// terminal itself, so a line without Enter is not left on this side.
		const pane = wakingPane("cloud-4", "codex");
		act(() => pane.opened[0]());
		act(() => pane.changes[0]("paused"));
		pane.type("zz9");
		await waitFor(() => expect(pane.createMux).toHaveBeenCalledTimes(2));
		// The woken worker comes back under a new epoch: the pane mounts again.
		pane.remount();
		await waitFor(() => expect(pane.createMux).toHaveBeenCalledTimes(3));
		act(() => pane.opened[2]());
		expect(pane.sent(2)).toEqual(["zz9"]);
		expect(pane.sent(1)).toEqual([]);
	});

	it("never delivers them to another terminal", async () => {
		const first = wakingPane("cloud-4");
		act(() => first.opened[0]());
		act(() => first.changes[0]("paused"));
		first.type("ab");
		await waitFor(() => expect(first.createMux).toHaveBeenCalledTimes(2));
		const other = wakingPane("cloud-5");
		act(() => other.opened[0]());
		expect(other.sent(0)).toEqual([]);
		act(() => first.opened[1]());
		expect(first.sent(1)).toEqual(["ab"]);
	});

	it("drops them with a notice when the wake fails, or when no terminal takes them in time", async () => {
		const failed = wakingPane("cloud-4");
		act(() => failed.opened[0]());
		act(() => failed.changes[0]("paused"));
		failed.type("ls");
		await waitFor(() => expect(failed.createMux).toHaveBeenCalledTimes(2));
		act(() => failed.errors[1]("The plan's session hours are used up."));
		expect(failed.hook.writeln).toHaveBeenCalledWith(WAKE_KEYS_DROPPED_NOTICE);
		failed.view.unmount();

		const late = wakingPane("cloud-6");
		act(() => late.opened[0]());
		act(() => late.changes[0]("paused"));
		late.type("pwd");
		await waitFor(() => expect(late.createMux).toHaveBeenCalledTimes(2));
		const now = Date.now();
		vi.spyOn(Date, "now").mockReturnValue(now + WAKE_KEYS_MAX_AGE_MS + 1_000);
		try {
			act(() => late.opened[1]());
			expect(late.sent(1)).toEqual([]);
			expect(late.hook.writeln).toHaveBeenCalledWith(WAKE_KEYS_DROPPED_NOTICE);
		} finally {
			vi.restoreAllMocks();
		}
	});
});

describe("useTerminalSession keeps one ordered queue of the keys typed while its session wakes", () => {
	beforeEach(() => resetWakeKeysForTests());

	// A cloud pane of either kind (the session's agent pane, or a workspace
	// shell of it, as TerminalPane passes them), paused, with its mux
	// connections recorded.
	function pausedPane(kind: "agent" | "shell") {
		const session = {
			id: "cloud-7", provider: "opencode", terminalHandleId: "cloud-7",
			cloud: { orgId: "org-1", desiredState: "paused", observedState: "stopped" },
		} as unknown as WorkspaceSession;
		const handle = kind === "agent" ? "cloud-7" : "cloud-shell-7";
		const changes: Array<(state: "open" | "closed" | "waiting" | "paused") => void> = [];
		const opened: Array<() => void> = [];
		const sendInputs: Array<ReturnType<typeof vi.fn<TerminalMux["sendInput"]>>> = [];
		const wakes: boolean[] = [];
		const createMux = vi.fn(({ wake }: { wake: boolean }): TerminalMux => {
			const index = wakes.length;
			wakes.push(wake);
			sendInputs[index] = vi.fn<TerminalMux["sendInput"]>();
			return {
				open: vi.fn(), close: vi.fn(), resize: vi.fn(), dispose: vi.fn(), sendInput: sendInputs[index],
				onData: () => () => {},
				onOpened: (_id, listener) => { opened[index] = listener; return () => {}; },
				onExit: () => () => {}, onError: () => () => {},
				onConnectionChange: (listener) => { changes[index] = listener; return () => {}; },
			};
		});
		const hook: { terminal?: AttachableTerminal } = {};
		function Pane() {
			const terminal = useTerminalSession(kind === "agent" ? session : undefined, {
				daemonReady: true, isVisible: true, createMux,
				...(kind === "shell" ? { shellTerminalHandleId: handle, cloudLifecycle: session.cloud } : {}),
			});
			return <XtermTerminal theme="dark" onReady={(attachable) => { hook.terminal = attachable; return terminal.attach(attachable); }} />;
		}
		render(<QueryClientProvider client={new QueryClient()}><Pane /></QueryClientProvider>);
		// Keys typed in one go reach the pane before it reacts to the first one.
		const burst = (text: string) => act(() => {
			for (const character of text) hook.terminal!.sendUserInput(character, "keyboard");
		});
		const sentBytes = () => sendInputs.flatMap((send) => send.mock.calls.map((call) => call[1])).join("");
		return { createMux, changes, opened, wakes, burst, sentBytes, handle, sendInputs };
	}

	// A shell got "echo ", then "echo hi7\r", then "hi6\r", and a wrong command
	// ran. The first key started the wake, the rest of the first burst was typed
	// before the pane reacted, the second burst while the waking worker's
	// ticket was refused and asked again; then the pane sent the held keys one
	// input each, back to back. The control plane hands each input to the
	// worker either in memory or through its durable queue, so inputs sent back
	// to back can take different paths and arrive out of order. The held keys
	// go as one input, in the order typed.
	for (const kind of ["shell", "agent"] as const) {
		it(`delivers the keys of every burst in the order typed (${kind} pane)`, async () => {
			const pane = pausedPane(kind);
			await waitFor(() => expect(pane.createMux).toHaveBeenCalledTimes(1));
			act(() => pane.opened[0]?.());
			act(() => pane.changes[0]("paused"));
			pane.burst("echo hi6\r");
			await waitFor(() => expect(pane.wakes).toContain(true));
			const waking = pane.wakes.lastIndexOf(true);
			act(() => pane.changes[waking]("waiting"));
			pane.burst("echo hi7\r");
			await waitFor(() => expect(pane.createMux.mock.calls.length).toBeGreaterThan(waking + 1), { timeout: 3_000 });
			act(() => pane.changes[waking + 1]("waiting"));
			await waitFor(() => expect(pane.createMux.mock.calls.length).toBeGreaterThan(waking + 2), { timeout: 4_000 });
			const attached = pane.createMux.mock.calls.length - 1;
			act(() => pane.opened[attached]());
			expect(pane.sentBytes()).toBe("echo hi6\recho hi7\r");
			expect(pane.sendInputs[attached].mock.calls).toEqual([[pane.handle, "echo hi6\recho hi7\r"]]);
			// Typing after it goes as before, behind it.
			pane.burst("x");
			expect(pane.sendInputs[attached].mock.calls.map((call) => call[1])).toEqual(["echo hi6\recho hi7\r", "x"]);
		});
	}
});
