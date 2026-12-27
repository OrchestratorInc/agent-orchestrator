import { act, renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { markTerminalHandleFresh } from "../lib/fresh-terminal-handles";
import type { MuxConnectionState, TerminalMux, TerminalOpenedInfo } from "../lib/terminal-mux";
import { STALL_REBUILD_COOLDOWN_MS, useTerminalResetStore } from "../stores/terminal-reset-store";
import type { WorkspaceSession } from "../types/workspace";
import {
	EARLY_INPUT_MAX_BYTES,
	REPLAY_MAX_BYTES,
	REPLAY_WRITE_BATCH_BYTES,
	REPLAY_WRITE_DEADLINE_MS,
	useTerminalSession,
	type AttachableTerminal,
	type TerminalWriteSource,
} from "./useTerminalSession";
import { workspaceQueryKey } from "./useWorkspaceQuery";
import { recordDirectWorkerInteraction } from "../lib/session-management-telemetry";

vi.mock("../lib/session-management-telemetry", async (importOriginal) => ({
	...(await importOriginal<typeof import("../lib/session-management-telemetry")>()),
	recordDirectWorkerInteraction: vi.fn(),
}));

const session: WorkspaceSession = {
	id: "sess-1",
	terminalHandleId: "handle-1",
	workspaceId: "ws-1",
	workspaceName: "demo",
	title: "fix the tests",
	provider: "claude-code",
	branch: "main",
	status: "working",
	updatedAt: "now",
	prs: [],
};

type FakeMux = {
	mux: TerminalMux;
	opens: Array<[string, number, number]>;
	resizes: Array<[string, number, number]>;
	inputs: Array<[string, string]>;
	closes: string[];
	events: string[];
	disposed: boolean;
	emitData(id: string, text: string): void;
	emitOpened(id: string, info?: TerminalOpenedInfo): void;
	emitReplayEnd(id: string): void;
	emitExit(id: string): void;
	emitError(id: string, message: string): void;
	emitConnection(state: MuxConnectionState): void;
};

function subscribe<T>(map: Map<string, Set<T>>, id: string, listener: T): () => void {
	const set = map.get(id) ?? new Set<T>();
	set.add(listener);
	map.set(id, set);
	return () => set.delete(listener);
}

function createFakeMux(): FakeMux {
	const data = new Map<string, Set<(bytes: Uint8Array) => void>>();
	const exit = new Map<string, Set<() => void>>();
	const opened = new Map<string, Set<(info?: TerminalOpenedInfo) => void>>();
	const replayEnd = new Map<string, Set<() => void>>();
	const error = new Map<string, Set<(message: string) => void>>();
	const connection = new Set<(state: MuxConnectionState) => void>();

	const fake: FakeMux = {
		opens: [],
		resizes: [],
		inputs: [],
		closes: [],
		events: [],
		disposed: false,
		mux: {
			open: (id, cols, rows) => fake.opens.push([id, cols, rows]),
			sendInput: (id, input) => fake.inputs.push([id, input]),
			resize: (id, cols, rows) => fake.resizes.push([id, cols, rows]),
			close: (id) => {
				fake.closes.push(id);
				fake.events.push(`close:${id}`);
			},
			onData: (id, listener) => subscribe(data, id, listener),
			onExit: (id, listener) => subscribe(exit, id, listener),
			onOpened: (id, listener) => subscribe(opened, id, listener),
			onReplayEnd: (id, listener) => subscribe(replayEnd, id, listener),
			onError: (id, listener) => subscribe(error, id, listener),
			onConnectionChange: (listener) => {
				connection.add(listener);
				return () => connection.delete(listener);
			},
			dispose: () => {
				fake.disposed = true;
				fake.events.push("dispose");
			},
		},
		emitData: (id, text) => data.get(id)?.forEach((listener) => listener(new TextEncoder().encode(text))),
		emitOpened: (id, info) => opened.get(id)?.forEach((listener) => listener(info)),
		emitReplayEnd: (id) => replayEnd.get(id)?.forEach((listener) => listener()),
		emitExit: (id) => exit.get(id)?.forEach((listener) => listener()),
		emitError: (id, message) => error.get(id)?.forEach((listener) => listener(message)),
		emitConnection: (state) => connection.forEach((listener) => listener(state)),
	};
	return fake;
}

type FakeTerminal = AttachableTerminal & {
	activeBufferType: "normal" | "alternate";
	autoCompleteWrites: boolean;
	throwOnWrite: boolean;
	lines: string[];
	/** The write source of each entry in lines written through write(). */
	sources: TerminalWriteSource[];
	pendingWriteCallbacks: Array<() => void>;
	latestOutputRequests: number;
	typeKeys(data: string): void;
	paste(data: string): void;
	compose(data: string): void;
	shortcut(data: string): void;
	wheel(data: string): void;
	hover(data: string): void;
	protocol(data: string): void;
	emitResize(cols: number, rows: number): void;
	completeWrites(): void;
	completeOneWrite(): void;
};

function createFakeTerminal(): FakeTerminal {
	const inputListeners = new Set<Parameters<AttachableTerminal["onUserInput"]>[0]>();
	const resizeListeners = new Set<(size: { cols: number; rows: number }) => void>();
	const terminal: FakeTerminal = {
		cols: 80,
		rows: 24,
		activeBufferType: "normal",
		autoCompleteWrites: true,
		throwOnWrite: false,
		lines: [],
		sources: [],
		pendingWriteCallbacks: [],
		latestOutputRequests: 0,
		// Mirrors xterm: the callback fires once the chunk has been parsed.
		write: (bytes, done, source = "live") => {
			// A renderer addon throwing out of write is the shape the guarded
			// writer has to absorb: the chunk is lost either way, but the write
			// accounting must not be.
			if (terminal.throwOnWrite) throw new Error("write failed");
			terminal.lines.push(new TextDecoder().decode(bytes));
			terminal.sources.push(source);
			if (done) {
				if (terminal.autoCompleteWrites) done();
				else terminal.pendingWriteCallbacks.push(done);
			}
		},
		writeln: (line) => terminal.lines.push(line),
		showLatestOutput: () => {
			terminal.latestOutputRequests += 1;
		},
		hasMeasuredGrid: true,
		prepareForActivation: async () => undefined,
		requestActivationFocus: () => undefined,
		notifyCursorColorScheme: () => undefined,
		sendUserInput: (data, source = "shortcut") => {
			let accepted = false;
			for (const listener of inputListeners) {
				if (listener(data, source) === true) accepted = true;
			}
			return accepted;
		},
		onUserInput: (listener) => {
			inputListeners.add(listener);
			return { dispose: () => inputListeners.delete(listener) };
		},
		onResize: (listener) => {
			resizeListeners.add(listener);
			return { dispose: () => resizeListeners.delete(listener) };
		},
		typeKeys: (data) => inputListeners.forEach((listener) => listener(data, "keyboard")),
		paste: (data) => inputListeners.forEach((listener) => listener(data, "paste")),
		compose: (data) => inputListeners.forEach((listener) => listener(data, "composition")),
		shortcut: (data) => inputListeners.forEach((listener) => listener(data, "shortcut")),
		wheel: (data) => inputListeners.forEach((listener) => listener(data, "wheel")),
		hover: (data) => inputListeners.forEach((listener) => listener(data, "hover")),
		protocol: (data) => inputListeners.forEach((listener) => listener(data, "protocol")),
		emitResize: (cols, rows) => resizeListeners.forEach((listener) => listener({ cols, rows })),
		completeWrites: () => {
			for (const callback of terminal.pendingWriteCallbacks.splice(0)) callback();
		},
		completeOneWrite: () => {
			const callback = terminal.pendingWriteCallbacks.shift();
			callback?.();
		},
	};
	return terminal;
}

type SetupOptions = {
	coverInitialReplay?: boolean;
	waitForInitialOutput?: boolean;
	exitNotice?: string;
	daemonReady?: boolean;
	attachedSession?: WorkspaceSession;
	isVisible?: boolean;
	inputDisabled?: boolean;
	hasMeasuredGrid?: boolean;
	shellTerminalHandleId?: string;
	awaitingHandle?: boolean;
	attachOnSetup?: boolean;
};

type SetupProps = {
	daemonReady: boolean;
	isVisible?: boolean;
	inputDisabled?: boolean;
	shellTerminalHandleId?: string;
	awaitingHandle?: boolean;
	attachedSession?: WorkspaceSession;
};

function setup({
	coverInitialReplay = true,
	waitForInitialOutput = false,
	exitNotice,
	daemonReady = true,
	attachedSession = session as WorkspaceSession | undefined,
	isVisible = true,
	inputDisabled = false,
	hasMeasuredGrid = true,
	shellTerminalHandleId,
	awaitingHandle,
	attachOnSetup = true,
}: SetupOptions = {}) {
	const muxes: FakeMux[] = [];
	const createMux = () => {
		const fake = createFakeMux();
		muxes.push(fake);
		return fake.mux;
	};
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
	const wrapper = ({ children }: { children: ReactNode }) => (
		<QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
	);
	const initialProps: SetupProps = { daemonReady, isVisible, inputDisabled };
	const view = renderHook(
		({
			daemonReady: ready,
			isVisible: visible = true,
			inputDisabled: blocked = false,
			shellTerminalHandleId: shellHandle = shellTerminalHandleId,
			awaitingHandle: awaiting = awaitingHandle,
			attachedSession: shown = attachedSession,
		}: SetupProps) =>
			useTerminalSession(shown, {
				coverInitialReplay,
				waitForInitialOutput,
				exitNotice,
				daemonReady: ready,
				createMux,
				inputDisabled: blocked,
				isVisible: visible,
				shellTerminalHandleId: shellHandle,
				awaitingHandle: awaiting,
			}),
		{ initialProps, wrapper },
	);
	const terminal = createFakeTerminal();
	terminal.hasMeasuredGrid = hasMeasuredGrid;
	let detach: () => void = () => undefined;
	if (attachOnSetup) {
		act(() => {
			detach = view.result.current.attach(terminal);
		});
	}
	return { view, terminal, muxes, invalidateSpy, detach: () => detach() };
}

beforeEach(() => {
	// Date is faked with the timers: the store's rebuild cooldown measures
	// Date.now(), and the cooldown-retry test advances past it.
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "setImmediate", "clearImmediate", "Date"] });
	// The store persists across tests: a rebuild in one test must not leave its
	// cooldown behind to swallow the next test's escalation.
	useTerminalResetStore.setState({ stallNonces: {}, lastStallRebuildAt: {} });
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("useTerminalSession", () => {
	it("opens the pane at the terminal's size and reaches attached on the server ack", () => {
		const { view, muxes } = setup();
		expect(view.result.current.state).toBe("connecting");
		expect(muxes).toHaveLength(1);
		expect(muxes[0].opens).toEqual([["handle-1", 80, 24]]);
		act(() => muxes[0].emitOpened("handle-1"));
		expect(view.result.current.state).toBe("attached");
	});

	it("stays idle when the session has no terminal handle", () => {
		const { view, muxes } = setup({ attachedSession: { ...session, terminalHandleId: undefined } });
		expect(view.result.current.state).toBe("idle");
		expect(muxes).toHaveLength(0);
	});

	it("forwards PTY output, keystrokes, and resizes across the attachment", () => {
		const { terminal, muxes } = setup();
		act(() => muxes[0].emitOpened("handle-1"));
		act(() => muxes[0].emitData("handle-1", "hello"));
		// The first burst is held by the replay gate; it lands once the stream
		// goes quiet (see REPLAY_QUIET_MS).
		act(() => void vi.advanceTimersByTime(60));
		expect(terminal.lines).toContain("hello");
		terminal.typeKeys("ls\r");
		expect(muxes[0].inputs).toEqual([["handle-1", "ls\r"]]);
		terminal.paste("echo pasted\r");
		expect(muxes[0].inputs).toEqual([
			["handle-1", "ls\r"],
			["handle-1", "echo pasted\r"],
		]);
		terminal.emitResize(120, 40);
		expect(muxes[0].resizes).toContainEqual(["handle-1", 120, 40]);
	});

	it("forwards every explicit input source after the attachment opens", () => {
		const { terminal, muxes } = setup();
		act(() => muxes[0].emitOpened("handle-1"));

		terminal.typeKeys("a");
		terminal.paste("paste\r");
		terminal.compose("é");
		terminal.shortcut("\x1b[1;5D");
		terminal.wheel("\x1b[<64;1;1M");

		expect(muxes[0].inputs).toEqual([
			["handle-1", "a"],
			["handle-1", "paste\r"],
			["handle-1", "é"],
			["handle-1", "\x1b[1;5D"],
			["handle-1", "\x1b[<64;1;1M"],
		]);
	});

	it("sends hover reports without counting them as the user acting on the session", () => {
		const { view, terminal, muxes } = setup();
		act(() => muxes[0].emitOpened("handle-1"));
		// Replay is still being buffered behind the gate.
		act(() => muxes[0].emitData("handle-1", "prompt$ "));
		expect(view.result.current.replaySettled).toBe(false);
		vi.mocked(recordDirectWorkerInteraction).mockClear();
		const revealsBefore = terminal.latestOutputRequests;

		act(() => terminal.hover("\x1b[<35;4;2M"));
		expect(muxes[0].inputs).toEqual([["handle-1", "\x1b[<35;4;2M"]]);
		expect(recordDirectWorkerInteraction).not.toHaveBeenCalled();
		// Hover neither ends the gate nor flushes the buffered replay.
		expect(view.result.current.replaySettled).toBe(false);
		expect(terminal.lines).toEqual([]);
		expect(terminal.latestOutputRequests).toBe(revealsBefore);

		// Typing is the user acting: it counts and ends the gate.
		act(() => terminal.typeKeys("a"));
		expect(recordDirectWorkerInteraction).toHaveBeenCalledTimes(1);
		expect(view.result.current.replaySettled).toBe(true);
		expect(terminal.lines).toEqual(["prompt$ "]);
	});

	it("keeps the attachment live but refuses input while a controller handoff owns it", () => {
		const { view, terminal, muxes } = setup({ inputDisabled: true });
		act(() => muxes[0].emitOpened("handle-1"));

		terminal.typeKeys("must not run\r");
		expect(muxes[0].inputs).toEqual([]);
		expect(view.result.current.state).toBe("attached");

		view.rerender({ daemonReady: true, isVisible: true, inputDisabled: false });
		terminal.typeKeys("safe now\r");
		expect(muxes[0].inputs).toEqual([["handle-1", "safe now\r"]]);
	});

	it("forwards protocol bytes while hidden or while a controller owns typing", () => {
		const { view, terminal, muxes } = setup({ inputDisabled: true, isVisible: false });
		act(() => muxes[0].emitOpened("handle-1"));

		terminal.protocol("\x1b[?997;2n");
		expect(muxes[0].inputs).toEqual([["handle-1", "\x1b[?997;2n"]]);

		view.rerender({ daemonReady: true, isVisible: false, inputDisabled: true });
		terminal.typeKeys("blocked");
		expect(muxes[0].inputs).toEqual([["handle-1", "\x1b[?997;2n"]]);
	});

	it("queues protocol bytes until the mux opens, then flushes them", () => {
		const { terminal, muxes } = setup();

		terminal.protocol("\x1b[?997;1n");
		expect(muxes[0].inputs).toEqual([]);

		act(() => muxes[0].emitOpened("handle-1"));
		expect(muxes[0].inputs).toEqual([["handle-1", "\x1b[?997;1n"]]);
	});

	it("keeps receiving output while hidden without accepting input or resizing the PTY", () => {
		const { view, terminal, muxes } = setup();
		act(() => muxes[0].emitOpened("handle-1"));
		const initialResizes = muxes[0].resizes.length;

		// A visible grid change publishes immediately. Parking then ignores later
		// fits, including ones already measured while the pane was on screen.
		terminal.emitResize(120, 40);
		view.rerender({ daemonReady: true, isVisible: false });
		terminal.typeKeys("hidden input");
		terminal.paste("hidden paste");
		terminal.emitResize(140, 50);
		act(() => muxes[0].emitData("handle-1", "output while hidden"));
		act(() => void vi.advanceTimersByTime(500));

		expect(muxes[0].inputs).toEqual([]);
		// The only frame parking sends gives the grid up; it carries no size.
		expect(muxes[0].resizes.slice(initialResizes)).toEqual([
			["handle-1", 120, 40],
			["handle-1", 0, 0],
		]);
		expect(terminal.lines).toContain("output while hidden");
		expect(muxes).toHaveLength(1);
		expect(muxes[0].closes).toEqual([]);

		// The same attachment becomes interactive again on return.
		view.rerender({ daemonReady: true, isVisible: true });
		terminal.typeKeys("visible\r");
		terminal.emitResize(150, 55);
		expect(muxes[0].inputs).toEqual([["handle-1", "visible\r"]]);
		expect(muxes[0].resizes.slice(initialResizes)).toEqual([
			["handle-1", 120, 40],
			["handle-1", 0, 0],
			["handle-1", 150, 55],
		]);
	});

	// The daemon reads a client without a grid as "not showing this terminal".
	it("gives its grid up when hidden and claims the same grid again when shown", () => {
		const { view, terminal, muxes } = setup();
		act(() => muxes[0].emitOpened("handle-1"));

		view.rerender({ daemonReady: true, isVisible: false });
		view.rerender({ daemonReady: true, isVisible: false, inputDisabled: true });
		expect(muxes[0].resizes).toEqual([["handle-1", 0, 0]]);

		view.rerender({ daemonReady: true, isVisible: true });
		act(() => view.result.current.syncVisibleSize(terminal.cols, terminal.rows));
		act(() => view.result.current.syncVisibleSize(terminal.cols, terminal.rows));
		terminal.emitResize(80, 24);
		expect(muxes[0].resizes).toEqual([
			["handle-1", 0, 0],
			["handle-1", 80, 24],
		]);

		// Rapid switching sends one frame per change and nothing else.
		view.rerender({ daemonReady: true, isVisible: false });
		view.rerender({ daemonReady: true, isVisible: true });
		act(() => view.result.current.syncVisibleSize(terminal.cols, terminal.rows));
		expect(muxes[0].resizes.slice(2)).toEqual([
			["handle-1", 0, 0],
			["handle-1", 80, 24],
		]);
		expect(muxes).toHaveLength(1);
	});

	it("gives its grid up while the window is hidden and claims it again on return", () => {
		const { view, muxes } = setup();
		act(() => muxes[0].emitOpened("handle-1"));
		const visibility = vi.spyOn(document, "visibilityState", "get");
		const setWindowShown = (shown: boolean) => {
			visibility.mockReturnValue(shown ? "visible" : "hidden");
			act(() => void document.dispatchEvent(new Event("visibilitychange")));
		};

		setWindowShown(false);
		setWindowShown(false);
		expect(muxes[0].resizes).toEqual([["handle-1", 0, 0]]);
		setWindowShown(true);
		setWindowShown(true);
		expect(muxes[0].resizes).toEqual([
			["handle-1", 0, 0],
			["handle-1", 80, 24],
		]);

		// A pane parked behind another tab stays parked when the window returns.
		view.rerender({ daemonReady: true, isVisible: false });
		setWindowShown(false);
		setWindowShown(true);
		expect(muxes[0].resizes.slice(2)).toEqual([["handle-1", 0, 0]]);
	});

	it("sends no parking frame for a pane that never claimed a grid, or to a cloud terminal", () => {
		const parked = setup({ isVisible: false });
		parked.view.rerender({ daemonReady: true, isVisible: false, inputDisabled: true });
		expect(parked.muxes[0].opens).toEqual([["handle-1", 0, 0]]);
		expect(parked.muxes[0].resizes).toEqual([]);

		const cloud = setup({ attachedSession: { ...session, cloud: { orgId: "org-1" } } });
		cloud.view.rerender({ daemonReady: true, isVisible: false });
		cloud.view.rerender({ daemonReady: true, isVisible: true });
		act(() => cloud.view.result.current.syncVisibleSize(80, 24));
		expect(cloud.muxes[0].resizes).toEqual([]);
	});

	it("publishes a locally refitted parked grid when the terminal becomes visible", () => {
		const { view, terminal, muxes } = setup();
		act(() => muxes[0].emitOpened("handle-1"));
		const initialResizes = muxes[0].resizes.length;

		view.rerender({ daemonReady: true, isVisible: false });
		// prepareForActivation refits xterm while resize forwarding is suppressed.
		// Model the resulting live getters without emitting onResize.
		terminal.cols = 132;
		terminal.rows = 47;
		view.rerender({ daemonReady: true, isVisible: true });
		act(() => view.result.current.syncVisibleSize(terminal.cols, terminal.rows));

		expect(muxes[0].resizes.slice(initialResizes)).toEqual([
			["handle-1", 0, 0],
			["handle-1", 132, 47],
		]);
	});

	// A tab opened and immediately covered by the next one attaches before it
	// has measured its slot. Claiming xterm's default grid would start the shell
	// at the wrong width; its first measurement sizes it instead.
	it("claims no size until the terminal has measured its slot", () => {
		const { view, muxes } = setup({ hasMeasuredGrid: false });
		expect(muxes[0].opens).toEqual([["handle-1", 0, 0]]);
		act(() => muxes[0].emitOpened("handle-1"));

		act(() => view.result.current.syncVisibleSize(80, 24));
		expect(muxes[0].resizes).toEqual([["handle-1", 80, 24]]);
	});

	it("publishes each grid in a drag as it happens and does not re-send the settled grid", () => {
		const { terminal, muxes } = setup();
		const initialResizes = muxes[0].resizes.length;
		terminal.emitResize(100, 30);
		terminal.emitResize(110, 34);
		terminal.emitResize(120, 40);
		expect(muxes[0].resizes.slice(initialResizes)).toEqual([
			["handle-1", 100, 30],
			["handle-1", 110, 34],
			["handle-1", 120, 40],
		]);
		terminal.emitResize(120, 40);
		expect(muxes[0].resizes.slice(initialResizes)).toEqual([
			["handle-1", 100, 30],
			["handle-1", 110, 34],
			["handle-1", 120, 40],
		]);
	});

	it("deduplicates the same visible grid across independent synchronization paths", () => {
		const { terminal, muxes } = setup();
		const initialResizes = muxes[0].resizes.length;
		terminal.emitResize(120, 40);
		terminal.emitResize(120, 40);

		expect(muxes[0].resizes.slice(initialResizes)).toEqual([["handle-1", 120, 40]]);
	});

	describe("input typed before the PTY accepts writes", () => {
		it("holds it until the attachment opens, then sends it in order in one write", () => {
			const { terminal, muxes } = setup();
			vi.mocked(recordDirectWorkerInteraction).mockClear();
			terminal.typeKeys("ec");
			terminal.paste("ho ");
			terminal.compose("é");
			terminal.shortcut("\x1b[D");
			terminal.protocol("\x1b[?997;1n");
			expect(muxes[0].inputs).toEqual([]);

			act(() => muxes[0].emitOpened("handle-1"));
			expect(muxes[0].inputs).toEqual([["handle-1", "\x1b[?997;1necho é\x1b[D"]]);
			expect(recordDirectWorkerInteraction).toHaveBeenCalledTimes(1);

			terminal.typeKeys("\r");
			expect(muxes[0].inputs).toEqual([
				["handle-1", "\x1b[?997;1necho é\x1b[D"],
				["handle-1", "\r"],
			]);
		});

		it("refuses what would pass the cap and keeps what fits, in order", () => {
			const { terminal, muxes } = setup();
			expect(terminal.sendUserInput("a".repeat(EARLY_INPUT_MAX_BYTES - 2), "keyboard")).toBe(true);
			expect(terminal.sendUserInput("ééé", "paste")).toBe(false);
			expect(terminal.sendUserInput("é", "keyboard")).toBe(true);
			expect(terminal.sendUserInput("b", "keyboard")).toBe(false);

			act(() => muxes[0].emitOpened("handle-1"));
			expect(muxes[0].inputs).toEqual([["handle-1", `${"a".repeat(EARLY_INPUT_MAX_BYTES - 2)}é`]]);
		});

		it("does not hold pointer reports for a screen the user has not seen", () => {
			const { terminal, muxes } = setup();
			expect(terminal.sendUserInput("\x1b[<64;1;1M", "wheel")).toBe(false);
			expect(terminal.sendUserInput("\x1b[<35;2;2M", "hover")).toBe(false);
			act(() => muxes[0].emitOpened("handle-1"));
			expect(muxes[0].inputs).toEqual([]);
		});

		it("drops it when typing is disabled, hidden, or disabled by the time the pane opens", () => {
			const blocked = setup({ inputDisabled: true });
			expect(blocked.terminal.sendUserInput("rm", "keyboard")).toBe(false);
			act(() => blocked.muxes[0].emitOpened("handle-1"));
			expect(blocked.muxes[0].inputs).toEqual([]);

			const hidden = setup({ isVisible: false });
			expect(hidden.terminal.sendUserInput("rm", "keyboard")).toBe(false);

			const handedOff = setup();
			handedOff.terminal.typeKeys("rm -rf build\r");
			handedOff.view.rerender({ daemonReady: true, isVisible: true, inputDisabled: true });
			handedOff.view.rerender({ daemonReady: true, isVisible: true, inputDisabled: false });
			act(() => handedOff.muxes[0].emitOpened("handle-1"));
			expect(handedOff.muxes[0].inputs).toEqual([]);

			const parked = setup();
			parked.terminal.typeKeys("ls\r");
			parked.view.rerender({ daemonReady: true, isVisible: false, inputDisabled: false });
			parked.view.rerender({ daemonReady: true, isVisible: true, inputDisabled: false });
			act(() => parked.muxes[0].emitOpened("handle-1"));
			expect(parked.muxes[0].inputs).toEqual([]);
		});

		it("holds keys typed after the terminal mounts but before it attaches", () => {
			const { view, terminal, muxes } = setup({ attachOnSetup: false });
			act(() => view.result.current.captureInput(terminal));
			terminal.typeKeys("ls");
			expect(muxes).toHaveLength(0);

			act(() => void view.result.current.attach(terminal));
			act(() => muxes[0].emitOpened("handle-1"));
			expect(muxes[0].inputs).toEqual([["handle-1", "ls"]]);
		});

		it("holds input across a socket drop and sends it once, to the new attachment", () => {
			const { terminal, muxes } = setup();
			act(() => muxes[0].emitOpened("handle-1"));
			act(() => muxes[0].emitConnection("closed"));
			terminal.typeKeys("ls\r");
			act(() => void vi.advanceTimersByTime(500));
			expect(muxes).toHaveLength(2);

			act(() => muxes[0].emitOpened("handle-1"));
			expect(muxes[0].inputs).toEqual([]);
			expect(muxes[1].inputs).toEqual([]);

			act(() => muxes[1].emitOpened("handle-1"));
			act(() => muxes[1].emitOpened("handle-1"));
			expect(muxes[0].inputs).toEqual([]);
			expect(muxes[1].inputs).toEqual([["handle-1", "ls\r"]]);
		});

		it("keeps the reattach replay covered until its boundary, with the held input already sent", () => {
			const { view, terminal, muxes } = setup();
			terminal.typeKeys("x");
			act(() => muxes[0].emitOpened("handle-1", { replayBoundary: true }));
			expect(muxes[0].inputs).toEqual([["handle-1", "x"]]);
			act(() => muxes[0].emitData("handle-1", "history\r\n"));
			expect(view.result.current.replaySettled).toBe(false);
			expect(terminal.lines).toEqual([]);

			act(() => muxes[0].emitReplayEnd("handle-1"));
			act(() => muxes[0].emitData("handle-1", "x"));
			expect(terminal.lines).toEqual(["history\r\n", "x"]);
			expect(view.result.current.replaySettled).toBe(true);
		});

		it("discards it when the pane fails or exits instead of sending it later", () => {
			const failed = setup();
			failed.terminal.typeKeys("a");
			act(() => failed.muxes[0].emitError("handle-1", "no such pane"));
			expect(failed.terminal.sendUserInput("b", "keyboard")).toBe(false);
			expect(failed.muxes[0].inputs).toEqual([]);

			const exited = setup();
			exited.terminal.typeKeys("a");
			act(() => exited.muxes[0].emitExit("handle-1"));
			expect(exited.terminal.sendUserInput("b", "keyboard")).toBe(false);
			expect(exited.muxes[0].inputs).toEqual([]);
		});

		it("holds input for a shell whose handle is still being created and sends it to that shell", () => {
			const pending = { attachedSession: { ...session, terminalHandleId: undefined }, awaitingHandle: true };
			const { view, terminal, muxes, detach } = setup(pending);
			expect(muxes).toHaveLength(0);
			expect(view.result.current.state).toBe("idle");
			expect(terminal.sendUserInput("pwd\r", "keyboard")).toBe(true);

			act(() => detach());
			view.rerender({ daemonReady: true, isVisible: true, inputDisabled: false, shellTerminalHandleId: "shell-1", awaitingHandle: false });
			terminal.typeKeys("ls\r");
			act(() => void view.result.current.attach(terminal));
			expect(muxes).toHaveLength(1);
			expect(muxes[0].opens).toEqual([["shell-1", 80, 24]]);

			act(() => muxes[0].emitOpened("shell-1"));
			expect(muxes[0].inputs).toEqual([["shell-1", "pwd\rls\r"]]);
		});

		it("refuses input for a pane with no handle on the way", () => {
			const { terminal } = setup({ attachedSession: { ...session, terminalHandleId: undefined } });
			expect(terminal.sendUserInput("a", "keyboard")).toBe(false);
		});
	});

	it("forwards each distinct settled grid once", () => {
		const { terminal, muxes } = setup();
		const initialResizes = muxes[0].resizes.length;
		terminal.emitResize(100, 30);
		terminal.emitResize(120, 40);
		expect(muxes[0].resizes.slice(initialResizes)).toEqual([
			["handle-1", 100, 30],
			["handle-1", 120, 40],
		]);
	});

	// Initial-replay gate (issue #3160). The pane must appear already drawn at
	// the tail; writing the burst frame-by-frame paints every intermediate
	// scroll position on the way down.
	describe("initial replay gate", () => {
		it("never reveals before xterm finishes parsing the buffered replay", () => {
			const { view, terminal, muxes } = setup();
			terminal.autoCompleteWrites = false;
			act(() => muxes[0].emitOpened("handle-1"));
			act(() => muxes[0].emitData("handle-1", "large replay"));
			act(() => void vi.advanceTimersByTime(60 + 750));
			expect(view.result.current.replaySettled).toBe(false);
			expect(terminal.latestOutputRequests).toBe(0);
			act(() => terminal.completeWrites());
			expect(view.result.current.replaySettled).toBe(true);
			expect(terminal.latestOutputRequests).toBe(1);
		});

		// A write callback that never arrives used to strand the pane forever:
		// pendingReplayWrites stayed positive, so every later PTY frame queued
		// behind it instead of reaching xterm and the cover was never lifted.
		// The session stayed healthy on the backend while its pane showed
		// nothing — the black-pane report. The no-progress deadline now rebuilds
		// the pane instead of trying to recover in place.
		it("rebuilds the pane when the replay write makes no progress", () => {
			const { view, terminal, muxes } = setup();
			terminal.autoCompleteWrites = false;
			const noncesBefore = useTerminalResetStore.getState().stallNonces["handle-1"] ?? 0;
			act(() => muxes[0].emitOpened("handle-1"));
			act(() => muxes[0].emitData("handle-1", "replay"));
			act(() => void vi.advanceTimersByTime(60 + 750));
			// The batch is in flight with its callback pending: the cover holds.
			expect(view.result.current.replaySettled).toBe(false);
			// The no-progress deadline fires once and rebuilds the pane; the cover
			// stays on — the rebuilt terminal owns the reveal.
			act(() => void vi.advanceTimersByTime(REPLAY_WRITE_DEADLINE_MS));
			expect(view.result.current.replaySettled).toBe(false);
			expect(useTerminalResetStore.getState().stallNonces["handle-1"] ?? 0).toBe(noncesBefore + 1);
		});

		it("re-arms the write deadline on batch progress instead of total replay time", () => {
			const { view, terminal, muxes } = setup();
			terminal.autoCompleteWrites = false;
			const noncesBefore = useTerminalResetStore.getState().stallNonces["handle-1"] ?? 0;
			act(() => muxes[0].emitOpened("handle-1"));
			// Just under the byte cap, large enough for several bounded batches.
			act(() => muxes[0].emitData("handle-1", "x".repeat(REPLAY_MAX_BYTES - REPLAY_WRITE_BATCH_BYTES)));
			act(() => void vi.advanceTimersByTime(60));
			// Each parsed batch re-arms the deadline: 1.5s per batch stays under
			// the 2s stall bound while the replay crosses 2s several times over.
			// Progress must never trip the rebuild.
			act(() => terminal.completeOneWrite());
			act(() => void vi.advanceTimersByTime(1_500));
			expect(view.result.current.replaySettled).toBe(false);
			expect(useTerminalResetStore.getState().stallNonces["handle-1"] ?? 0).toBe(noncesBefore);
			act(() => terminal.completeOneWrite());
			act(() => void vi.advanceTimersByTime(1_500));
			expect(view.result.current.replaySettled).toBe(false);
			// The final batch's callback finishes the replay normally.
			act(() => terminal.completeOneWrite());
			act(() => void vi.advanceTimersByTime(300));
			expect(view.result.current.replaySettled).toBe(true);
			expect(useTerminalResetStore.getState().stallNonces["handle-1"] ?? 0).toBe(noncesBefore);
		});

		it("rebuilds the pane when a live write makes no progress", () => {
			const { terminal, muxes } = setup({ coverInitialReplay: false });
			terminal.autoCompleteWrites = false;
			const noncesBefore = useTerminalResetStore.getState().stallNonces["handle-1"] ?? 0;
			act(() => muxes[0].emitOpened("handle-1"));
			act(() => muxes[0].emitData("handle-1", "first chunk"));
			act(() => muxes[0].emitData("handle-1", "second chunk"));
			// One write in flight: the second chunk waits on the in-flight flag.
			expect(terminal.lines).toEqual(["first chunk"]);
			// The deadline fires once and rebuilds the pane; this attachment never
			// writes again, so the queued chunk stays queued.
			act(() => void vi.advanceTimersByTime(REPLAY_WRITE_DEADLINE_MS));
			expect(useTerminalResetStore.getState().stallNonces["handle-1"] ?? 0).toBe(noncesBefore + 1);
			expect(terminal.lines).toEqual(["first chunk"]);
		});

		it("cooldown-blocks a repeat rebuild, then retries it after the cooldown", () => {
			const noncesBefore = useTerminalResetStore.getState().stallNonces["handle-1"] ?? 0;
			// First attachment stalls: the trip rebuilds the pane immediately.
			const first = setup();
			first.terminal.autoCompleteWrites = false;
			act(() => first.muxes[0].emitOpened("handle-1"));
			act(() => first.muxes[0].emitData("handle-1", "history"));
			act(() => void vi.advanceTimersByTime(60));
			act(() => void vi.advanceTimersByTime(REPLAY_WRITE_DEADLINE_MS));
			expect(useTerminalResetStore.getState().stallNonces["handle-1"] ?? 0).toBe(noncesBefore + 1);
			// The pane remounts and stalls again within the cooldown — specific
			// bytes wedge xterm's parser, the case this deadline targets. The
			// store refuses this rebuild so a repeating stall cannot loop
			// remounts.
			const second = setup();
			second.terminal.autoCompleteWrites = false;
			act(() => second.muxes[0].emitOpened("handle-1"));
			act(() => second.muxes[0].emitData("handle-1", "history"));
			act(() => void vi.advanceTimersByTime(60));
			act(() => void vi.advanceTimersByTime(REPLAY_WRITE_DEADLINE_MS));
			expect(useTerminalResetStore.getState().stallNonces["handle-1"] ?? 0).toBe(noncesBefore + 1);
			// The refusal scheduled a retry for after the cooldown; without it no
			// deadline re-arms and the pane would stay black forever.
			act(() => void vi.advanceTimersByTime(STALL_REBUILD_COOLDOWN_MS + 1_000));
			expect(useTerminalResetStore.getState().stallNonces["handle-1"] ?? 0).toBe(noncesBefore + 2);
		});

		it("does not rebuild a pane this attachment detached from mid-replay", () => {
			const { terminal, muxes, detach } = setup();
			terminal.autoCompleteWrites = false;
			const noncesBefore = useTerminalResetStore.getState().stallNonces["handle-1"] ?? 0;
			act(() => muxes[0].emitOpened("handle-1"));
			act(() => muxes[0].emitData("handle-1", "history"));
			act(() => void vi.advanceTimersByTime(60));
			// Switching away supersedes the attachment: every later replay
			// callback returns early, so nothing clears the deadline — teardown
			// must. Firing it would rebuild a healthy pane for no reason.
			act(() => detach());
			act(() => void vi.advanceTimersByTime(REPLAY_WRITE_DEADLINE_MS));
			expect(useTerminalResetStore.getState().stallNonces["handle-1"] ?? 0).toBe(noncesBefore);
		});

		it("does not rebuild while the window is hidden, and trips once it is visible", () => {
			const { terminal, muxes } = setup();
			terminal.autoCompleteWrites = false;
			const noncesBefore = useTerminalResetStore.getState().stallNonces["handle-1"] ?? 0;
			const hiddenSpy = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
			act(() => muxes[0].emitOpened("handle-1"));
			act(() => muxes[0].emitData("handle-1", "history"));
			act(() => void vi.advanceTimersByTime(60));
			// A hidden window throttles xterm's parse timers: a large burst can
			// cross the bound while parsing is merely slow. The trip re-arms
			// instead of rebuilding.
			act(() => void vi.advanceTimersByTime(REPLAY_WRITE_DEADLINE_MS));
			expect(useTerminalResetStore.getState().stallNonces["handle-1"] ?? 0).toBe(noncesBefore);
			// Visible again: the next trip owns the rebuild.
			hiddenSpy.mockReturnValue(false);
			act(() => void vi.advanceTimersByTime(REPLAY_WRITE_DEADLINE_MS));
			expect(useTerminalResetStore.getState().stallNonces["handle-1"] ?? 0).toBe(noncesBefore + 1);
		});

		it("rebuilds a stalled shell by its handle, with no session behind it", () => {
			// A shell pane attaches with no session, so its handle is all a
			// rebuild can be keyed on.
			const { terminal, muxes } = setup({ attachedSession: undefined, shellTerminalHandleId: "shell-1" });
			terminal.autoCompleteWrites = false;
			act(() => muxes[0].emitOpened("shell-1"));
			act(() => muxes[0].emitData("shell-1", "history"));
			act(() => void vi.advanceTimersByTime(60));
			act(() => void vi.advanceTimersByTime(REPLAY_WRITE_DEADLINE_MS));
			expect(useTerminalResetStore.getState().stallNonces["shell-1"] ?? 0).toBe(1);
		});

		it("rebuilds the terminal when every write is rejected", () => {
			const { terminal, muxes } = setup();
			terminal.throwOnWrite = true;
			act(() => muxes[0].emitOpened("handle-1"));
			act(() => muxes[0].emitData("handle-1", "history"));
			act(() => void vi.advanceTimersByTime(60));
			// A rejected write counts as a stall: counting it as progress would
			// let a terminal that refuses everything strand the pane forever.
			act(() => void vi.advanceTimersByTime(REPLAY_WRITE_DEADLINE_MS));
			expect(useTerminalResetStore.getState().stallNonces["handle-1"] ?? 0).toBe(1);
		});

		it("streams reviewer-style attachments without the replay gate", () => {
			const { view, terminal, muxes } = setup({ coverInitialReplay: false });
			expect(view.result.current.replaySettled).toBe(true);
			act(() => muxes[0].emitData("handle-1", "review output"));
			expect(terminal.lines).toEqual(["review output"]);
			expect(view.result.current.replaySettled).toBe(true);
		});

		it("streams a freshly created terminal's first output without the replay gate", () => {
			// A shell this renderer just created has no history: its first bytes
			// are the prompt, which should appear as soon as it arrives.
			markTerminalHandleFresh("handle-1");
			const { view, terminal, muxes } = setup();
			expect(view.result.current.replaySettled).toBe(true);
			act(() => muxes[0].emitOpened("handle-1"));
			act(() => muxes[0].emitData("handle-1", "user@host ~ % "));
			expect(terminal.lines).toEqual(["user@host ~ % "]);
			expect(view.result.current.replaySettled).toBe(true);
		});

		it("keeps a cloud-style startup covered until terminal output arrives", () => {
			const { view, muxes } = setup({ waitForInitialOutput: true });
			act(() => muxes[0].emitOpened("handle-1"));
			act(() => void vi.advanceTimersByTime(1_000));
			expect(view.result.current.replaySettled).toBe(false);
			act(() => muxes[0].emitData("handle-1", "Codex is ready\\r\\n"));
			act(() => void vi.advanceTimersByTime(60 + 180));
			expect(view.result.current.replaySettled).toBe(true);
		});

		it("keeps the parsed replay covered through a quiet tail, then reveals at latest", () => {
			const { view, terminal, muxes } = setup();
			expect(view.result.current.replaySettled).toBe(false);

			act(() => muxes[0].emitOpened("handle-1"));
			act(() => muxes[0].emitData("handle-1", "line one\r\n"));
			act(() => void vi.advanceTimersByTime(30));
			act(() => muxes[0].emitData("handle-1", "line two\r\n"));
			act(() => void vi.advanceTimersByTime(30));
			act(() => muxes[0].emitData("handle-1", "line three\r\n"));

			// Still buffered: each frame restarted the quiet window.
			expect(terminal.lines).toEqual([]);
			expect(view.result.current.replaySettled).toBe(false);

			act(() => void vi.advanceTimersByTime(60));
			expect(terminal.lines).toEqual(["line one\r\nline two\r\nline three\r\n"]);
			expect(view.result.current.replaySettled).toBe(false);
			expect(terminal.latestOutputRequests).toBe(0);

			act(() => void vi.advanceTimersByTime(180));
			expect(view.result.current.replaySettled).toBe(true);
			expect(terminal.latestOutputRequests).toBe(1);
		});

		it("restarts the hidden-tail window when a late replay frame arrives", () => {
			const { view, terminal, muxes } = setup();
			act(() => muxes[0].emitOpened("handle-1"));
			act(() => muxes[0].emitData("handle-1", "initial replay"));
			act(() => void vi.advanceTimersByTime(60)); // coalesced write lands

			act(() => void vi.advanceTimersByTime(170));
			act(() => muxes[0].emitData("handle-1", " late tail"));
			act(() => void vi.advanceTimersByTime(10)); // original tail deadline
			expect(view.result.current.replaySettled).toBe(false);
			expect(terminal.lines).toEqual(["initial replay", " late tail"]);

			act(() => void vi.advanceTimersByTime(170));
			expect(view.result.current.replaySettled).toBe(true);
			expect(terminal.latestOutputRequests).toBe(1);
		});

		it("streams live output straight through once the gate has closed", () => {
			const { terminal, muxes } = setup();
			act(() => muxes[0].emitOpened("handle-1"));
			act(() => muxes[0].emitData("handle-1", "replay"));
			act(() => void vi.advanceTimersByTime(60 + 180));

			act(() => muxes[0].emitData("handle-1", "live-1"));
			expect(terminal.lines).toEqual(["replay", "live-1"]);
			act(() => muxes[0].emitData("handle-1", "live-2"));
			expect(terminal.lines).toEqual(["replay", "live-1", "live-2"]);
		});

		// A burst arrives as many messages; output that lands while xterm is still
		// parsing the previous write goes in as one batch, in order, instead of a
		// write (and parse/render cycle) per message.
		it("joins live output that arrives while a write is being parsed", () => {
			const { terminal, muxes } = setup({ coverInitialReplay: false });
			terminal.autoCompleteWrites = false;
			act(() => muxes[0].emitData("handle-1", "a"));
			act(() => muxes[0].emitData("handle-1", "b"));
			act(() => muxes[0].emitData("handle-1", "c"));
			expect(terminal.lines).toEqual(["a"]);

			act(() => terminal.completeWrites());
			expect(terminal.lines).toEqual(["a", "bc"]);
			act(() => muxes[0].emitData("handle-1", "d"));
			expect(terminal.lines).toEqual(["a", "bc"]);
			act(() => terminal.completeWrites());
			expect(terminal.lines).toEqual(["a", "bc", "d"]);
		});

		it("hands held live output to xterm when the attachment is torn down", () => {
			const { terminal, muxes, detach } = setup({ coverInitialReplay: false });
			terminal.autoCompleteWrites = false;
			act(() => muxes[0].emitData("handle-1", "a"));
			act(() => muxes[0].emitData("handle-1", "held"));
			act(() => detach());
			expect(terminal.lines).toEqual(["a", "held"]);
		});

		it("reveals a pane that replays nothing instead of holding the cover to the cap", () => {
			const { view, muxes } = setup();
			act(() => muxes[0].emitOpened("handle-1"));

			// A pane that has produced nothing has no walk to hide, so the cover
			// must come off on the first-byte grace rather than the full cap —
			// otherwise the pane sits blank behind a "Loading latest output…"
			// label with nothing to load.
			act(() => void vi.advanceTimersByTime(250));
			expect(view.result.current.replaySettled).toBe(true);

			act(() => void vi.advanceTimersByTime(500));
			expect(view.result.current.replaySettled).toBe(true);
		});

		it("keeps coalescing after an empty-replay reveal, so a late burst still lands as one write", () => {
			const { terminal, muxes } = setup();
			act(() => muxes[0].emitOpened("handle-1"));

			// Uncovering early must NOT end the gate. Flushing an empty buffer here
			// would clear replayBuffering and leave every later frame to go straight
			// to xterm one at a time — the frame-by-frame walk this gate exists to
			// remove, now with no cover over it either.
			act(() => void vi.advanceTimersByTime(250));

			act(() => muxes[0].emitData("handle-1", "late one "));
			act(() => muxes[0].emitData("handle-1", "late two "));
			act(() => muxes[0].emitData("handle-1", "late three"));
			expect(terminal.lines).toEqual([]);

			act(() => void vi.advanceTimersByTime(60));
			expect(terminal.lines).toEqual(["late one late two late three"]);
		});

		it("flushes at the cap but keeps late replay frames covered until quiet", () => {
			const { view, terminal, muxes } = setup();
			act(() => muxes[0].emitOpened("handle-1"));
			// A stream trickling faster than the first quiet window would keep the
			// coalesced buffer growing. The cap flushes it during chunk-18's gap;
			// chunk-19 streams into xterm but remains behind the same cover.
			for (let i = 0; i < 20; i += 1) {
				act(() => muxes[0].emitData("handle-1", `chunk-${i} `));
				act(() => void vi.advanceTimersByTime(40));
			}
			expect(view.result.current.replaySettled).toBe(false);
			act(() => void vi.advanceTimersByTime(180));
			expect(view.result.current.replaySettled).toBe(true);
			// Everything buffered up to the cap goes out as one write; the late tail
			// is a separate write, but neither intermediate state is exposed.
			expect(terminal.lines).toHaveLength(2);
			expect(terminal.lines[0]).toContain("chunk-0 ");
			expect(terminal.lines[0]).toContain("chunk-18 ");
			expect(terminal.lines[1]).toBe("chunk-19 ");
		});

		it("bounds the hidden tail when the worker is continuously producing output", () => {
			const { view, terminal, muxes } = setup();
			act(() => muxes[0].emitOpened("handle-1"));

			for (let i = 0; i < 40; i += 1) {
				act(() => muxes[0].emitData("handle-1", `chunk-${i} `));
				act(() => void vi.advanceTimersByTime(40));
			}

			// The first cap ends buffering at 750ms; the tail cap reveals at
			// 1500ms even though the worker never produced a quiet window.
			expect(view.result.current.replaySettled).toBe(true);
			expect(terminal.latestOutputRequests).toBe(1);
		});

		describe("with a replay boundary", () => {
			const promised: TerminalOpenedInfo = { replayBoundary: true };

			it("reveals at the boundary instead of waiting for a quiet window", () => {
				const { view, terminal, muxes } = setup();
				act(() => muxes[0].emitOpened("handle-1", promised));
				act(() => muxes[0].emitData("handle-1", "line one\r\n"));
				act(() => muxes[0].emitData("handle-1", "line two\r\n"));
				// Past the old quiet window: still coalescing, nothing exposed.
				act(() => void vi.advanceTimersByTime(100));
				expect(terminal.lines).toEqual([]);
				expect(view.result.current.replaySettled).toBe(false);

				act(() => muxes[0].emitReplayEnd("handle-1"));
				expect(terminal.lines).toEqual(["line one\r\nline two\r\n"]);
				expect(terminal.sources).toEqual(["replay"]);
				expect(view.result.current.replaySettled).toBe(true);
				expect(terminal.latestOutputRequests).toBe(1);
			});

			it("reveals a busy pane once its history is parsed while live output keeps streaming", () => {
				const { view, terminal, muxes } = setup();
				terminal.autoCompleteWrites = false;
				act(() => muxes[0].emitOpened("handle-1", promised));
				act(() => muxes[0].emitData("handle-1", "history"));
				act(() => muxes[0].emitReplayEnd("handle-1"));
				// Live output arrives while xterm is still parsing the history.
				act(() => muxes[0].emitData("handle-1", "live-1"));
				expect(terminal.lines).toEqual(["history"]);
				expect(view.result.current.replaySettled).toBe(false);

				act(() => terminal.completeWrites());
				// Revealed right after the history, before the live backlog drains.
				expect(view.result.current.replaySettled).toBe(true);
				expect(terminal.latestOutputRequests).toBe(1);
				expect(terminal.lines).toEqual(["history", "live-1"]);
				expect(terminal.sources).toEqual(["replay", "live"]);

				act(() => terminal.completeWrites());
				act(() => muxes[0].emitData("handle-1", "live-2"));
				act(() => void vi.advanceTimersByTime(2_000));
				expect(terminal.lines).toEqual(["history", "live-1", "live-2"]);
				// No second jump to the bottom once revealed.
				expect(terminal.latestOutputRequests).toBe(1);
			});

			it("settles an empty replay at the boundary without any timer", () => {
				const { view, terminal, muxes } = setup();
				act(() => muxes[0].emitOpened("handle-1", promised));
				act(() => muxes[0].emitReplayEnd("handle-1"));
				expect(view.result.current.replaySettled).toBe(true);
				act(() => muxes[0].emitData("handle-1", "prompt$ "));
				expect(terminal.lines).toEqual(["prompt$ "]);
				expect(terminal.sources).toEqual(["live"]);
			});

			it("keeps history covered past the byte cap until the boundary arrives", () => {
				const { view, terminal, muxes } = setup();
				act(() => muxes[0].emitOpened("handle-1", promised));
				const chunk = "x".repeat(64 * 1024);
				for (let i = 0; i < 17; i += 1) {
					act(() => muxes[0].emitData("handle-1", chunk));
				}
				act(() => void vi.advanceTimersByTime(5)); // bounded batches land
				// The 17th chunk is history queued behind the cap flush.
				act(() => void vi.advanceTimersByTime(300));
				expect(view.result.current.replaySettled).toBe(false);
				expect(terminal.sources.at(-1)).toBe("replay");

				act(() => muxes[0].emitReplayEnd("handle-1"));
				expect(view.result.current.replaySettled).toBe(true);
				expect(terminal.lines.join("").length).toBe(17 * chunk.length);
				for (const line of terminal.lines) {
					expect(line.length).toBeLessThanOrEqual(256 * 1024);
				}
			});

			it("ignores a boundary it was not promised and keeps the quiet windows", () => {
				const { view, terminal, muxes } = setup();
				act(() => muxes[0].emitOpened("handle-1"));
				act(() => muxes[0].emitData("handle-1", "replay"));
				act(() => muxes[0].emitReplayEnd("handle-1"));
				expect(terminal.lines).toEqual([]);
				act(() => void vi.advanceTimersByTime(60 + 180));
				expect(view.result.current.replaySettled).toBe(true);
			});

			it("ignores the boundary of a daemon re-attach that sent no new opened", () => {
				const { view, terminal, muxes } = setup();
				act(() => muxes[0].emitOpened("handle-1", promised));
				act(() => muxes[0].emitData("handle-1", "history"));
				act(() => muxes[0].emitReplayEnd("handle-1"));
				expect(view.result.current.replaySettled).toBe(true);
				expect(terminal.latestOutputRequests).toBe(1);

				// A daemon-side re-attach: its replay and boundary arrive as live output.
				act(() => muxes[0].emitData("handle-1", "re-attach replay"));
				act(() => muxes[0].emitReplayEnd("handle-1"));
				act(() => muxes[0].emitData("handle-1", "live"));
				act(() => void vi.advanceTimersByTime(2_000));
				expect(terminal.lines).toEqual(["history", "re-attach replay", "live"]);
				expect(terminal.sources).toEqual(["replay", "live", "live"]);
				expect(view.result.current.replaySettled).toBe(true);
				expect(terminal.latestOutputRequests).toBe(1);
			});
		});

		it("lands buffered output and lifts the cover when the pane exits mid-replay", () => {
			const { view, terminal, muxes } = setup();
			act(() => muxes[0].emitOpened("handle-1"));
			act(() => muxes[0].emitData("handle-1", "half a replay"));
			act(() => muxes[0].emitExit("handle-1"));
			expect(view.result.current.replaySettled).toBe(true);
			expect(terminal.lines[0]).toBe("half a replay");
			expect(terminal.lines.some((line) => line.includes("[process exited]"))).toBe(true);
		});

		it("lands buffered output and lifts the cover when the pane errors mid-replay", () => {
			const { view, terminal, muxes } = setup();
			act(() => muxes[0].emitOpened("handle-1"));
			act(() => muxes[0].emitData("handle-1", "half a replay"));
			act(() => muxes[0].emitError("handle-1", "pane died"));
			expect(view.result.current.replaySettled).toBe(true);
			expect(terminal.lines[0]).toBe("half a replay");
			expect(terminal.lines.some((line) => line.includes("[terminal error] pane died"))).toBe(true);
		});

		it("re-arms the gate on reattach so the replayed screen is covered again", () => {
			const { view, terminal, muxes } = setup();
			act(() => muxes[0].emitOpened("handle-1"));
			act(() => muxes[0].emitData("handle-1", "first"));
			act(() => void vi.advanceTimersByTime(60 + 180));
			expect(view.result.current.replaySettled).toBe(true);

			act(() => muxes[0].emitConnection("closed"));
			act(() => void vi.advanceTimersByTime(500));
			expect(muxes).toHaveLength(2);
			expect(view.result.current.replaySettled).toBe(false);

			act(() => muxes[1].emitOpened("handle-1"));
			act(() => muxes[1].emitData("handle-1", "second"));
			act(() => void vi.advanceTimersByTime(60 + 180));
			expect(view.result.current.replaySettled).toBe(true);
			expect(terminal.lines).toContain("second");
		});

		it("does not duplicate a settled resize while replay is in flight", () => {
			const { terminal, muxes } = setup();
			const initial = muxes[0].resizes.length;
			act(() => muxes[0].emitOpened("handle-1"));

			// A resize during a long replay publishes once. Flushing the replay must
			// not send that grid again.
			terminal.emitResize(120, 40);
			for (let elapsed = 0; elapsed < 150; elapsed += 30) {
				act(() => muxes[0].emitData("handle-1", "x"));
				act(() => void vi.advanceTimersByTime(30));
			}
			expect(muxes[0].resizes.slice(initial)).toEqual([["handle-1", 120, 40]]);

			act(() => void vi.advanceTimersByTime(30)); // quiet window elapses -> flush
			expect(muxes[0].resizes.slice(initial)).toEqual([["handle-1", 120, 40]]);

			act(() => void vi.advanceTimersByTime(250));
			expect(muxes[0].resizes.slice(initial)).toEqual([["handle-1", 120, 40]]);
		});

		it("keeps the gate armed when the server acks slowly, instead of spending the cap on the handshake", () => {
			const { view, terminal, muxes } = setup();

			// The daemon probes liveness and spawns the runtime client before the
			// first byte — OPEN_TIMEOUT_MS budgets 3s for it. If the cap ran from
			// connect() it would expire here, flush nothing, and leave the gate
			// permanently off, so the replay would land frame-by-frame.
			act(() => void vi.advanceTimersByTime(1200));
			act(() => muxes[0].emitOpened("handle-1"));

			act(() => muxes[0].emitData("handle-1", "one "));
			act(() => muxes[0].emitData("handle-1", "two "));
			act(() => muxes[0].emitData("handle-1", "three"));
			expect(terminal.lines).toEqual([]);

			act(() => void vi.advanceTimersByTime(60 + 180));
			expect(terminal.lines).toEqual(["one two three"]);
			expect(view.result.current.replaySettled).toBe(true);
		});

		it("ends the gate as soon as the user types, so their echo is not held behind the cover", () => {
			const { view, terminal, muxes } = setup();
			act(() => muxes[0].emitOpened("handle-1"));
			act(() => muxes[0].emitData("handle-1", "prompt$ "));
			expect(view.result.current.replaySettled).toBe(false);

			act(() => terminal.typeKeys("l"));

			expect(view.result.current.replaySettled).toBe(true);
			expect(terminal.lines).toEqual(["prompt$ "]);
			expect(muxes[0].inputs).toEqual([["handle-1", "l"]]);
			// Subsequent output is live, so the echo shows up immediately.
			act(() => muxes[0].emitData("handle-1", "l"));
			expect(terminal.lines).toEqual(["prompt$ ", "l"]);
		});

		it("does not resend a stale grid after a newer resize supersedes it", () => {
			const { terminal, muxes } = setup();
			const initial = muxes[0].resizes.length;
			act(() => muxes[0].emitOpened("handle-1"));

			// Resize A settles while a burst is in flight.
			terminal.emitResize(120, 40);
			for (let elapsed = 0; elapsed < 150; elapsed += 30) {
				act(() => muxes[0].emitData("handle-1", "x"));
				act(() => void vi.advanceTimersByTime(30));
			}
			expect(muxes[0].resizes.slice(initial)).toEqual([["handle-1", 120, 40]]);

			// The user keeps dragging: B must supersede A as the final grid.
			terminal.emitResize(100, 30);
			act(() => void vi.advanceTimersByTime(300)); // replay flushes

			// A's stale 120x40 must never be sent again — landing it after B would
			// cost a SIGWINCH repaint at the wrong size just as the cover lifts.
			expect(muxes[0].resizes.slice(initial)).toEqual([
				["handle-1", 120, 40],
				["handle-1", 100, 30],
			]);
		});

		it("flushes early once the buffered burst passes the byte cap", () => {
			const { view, terminal, muxes } = setup();
			act(() => muxes[0].emitOpened("handle-1"));

			// Attaching to a session that is actively spewing output: frames keep
			// restarting the quiet window, so time-based bounds alone would hold
			// everything until the cap and then land it as one multi-MB parse —
			// a visible main-thread freeze, worse than the scroll being fixed.
			const chunk = "x".repeat(64 * 1024);
			for (let i = 0; i < 24; i += 1) {
				act(() => muxes[0].emitData("handle-1", chunk));
				act(() => void vi.advanceTimersByTime(5));
			}

			expect(view.result.current.replaySettled).toBe(false);
			act(() => void vi.advanceTimersByTime(180));
			expect(view.result.current.replaySettled).toBe(true);
			// Never hand xterm one unbounded parser task, even when the replay gate
			// collected a full megabyte before flushing.
			for (const line of terminal.lines) {
				expect(line.length).toBeLessThanOrEqual(256 * 1024);
			}
		});

		it("preserves wire order when output arrives between bounded replay writes", () => {
			const { terminal, muxes } = setup();
			act(() => muxes[0].emitOpened("handle-1"));
			const replay = "a".repeat(300 * 1024);
			act(() => muxes[0].emitData("handle-1", replay));

			// The quiet flush writes the first bounded batch and yields before the
			// remainder. A live PTY frame arriving in that yield must queue behind it.
			act(() => void vi.advanceTimersByTime(60));
			expect(terminal.lines).toEqual(["a".repeat(256 * 1024)]);
			act(() => muxes[0].emitData("handle-1", "TAIL"));
			act(() => void vi.runOnlyPendingTimers());

			expect(terminal.lines.join("")).toBe(`${replay}TAIL`);
		});

		it("queues an unfinished replay before an exit marker and attachment teardown", () => {
			const { terminal, muxes } = setup();
			act(() => muxes[0].emitOpened("handle-1"));
			const replay = "a".repeat(300 * 1024);
			act(() => muxes[0].emitData("handle-1", replay));
			act(() => void vi.advanceTimersByTime(60));

			act(() => muxes[0].emitData("handle-1", "\x1b[6n\x1b[?996n"));

			// Exit lands while the next replay batch is waiting for its event-loop
			// turn. The unwritten remainder must be submitted before the marker and
			// before teardown invalidates this attachment's generation.
			act(() => muxes[0].emitExit("handle-1"));
			const output = terminal.lines.join("");
			expect(output.startsWith(replay)).toBe(true);
			expect(output).toContain("[process exited]");
		});

		it("lifts the cover when the attachment is torn down with no reconnect scheduled", () => {
			const { view, muxes } = setup({ daemonReady: true });
			expect(view.result.current.replaySettled).toBe(false);
			expect(muxes).toHaveLength(1);

			// Daemon goes away before the server ever acks the open.
		view.rerender({ daemonReady: false, isVisible: true });

			// Well past REPLAY_CAP_MS and REPLAY_FIRST_BYTE_MS, and still covered:
			// both are armed from `opened`, so neither is running. This is what
			// fails if either one is ever moved back to connect().
			act(() => void vi.advanceTimersByTime(2_999));
			expect(view.result.current.replaySettled).toBe(false);

			act(() => void vi.advanceTimersByTime(1)); // OPEN_TIMEOUT_MS

			// The cap plays no part here: it is armed from `opened`, which never
			// fired, so no replay timer ever existed. What lifts the cover is
			// teardownMux, which settles unconditionally — and since
			// scheduleReattach bailed out (no daemon ready), nothing re-arms the
			// gate afterwards. That is the whole guarantee for a pane whose server
			// never acks, so pin the timing rather than just the end state.
			expect(view.result.current.state).toBe("reattaching");
			expect(view.result.current.replaySettled).toBe(true);
		});

		it("lifts the cover when the socket dies before the server ever acks", () => {
			const { view, muxes } = setup();
			expect(view.result.current.replaySettled).toBe(false);

			// The cap is armed from `opened`, so it never started. The `closed`
			// handler clears the open timeout and scheduleReattach declines to
			// retry while the daemon is down — leaving no timer to lift the cover.
		view.rerender({ daemonReady: false, isVisible: true });
			act(() => muxes[0].emitConnection("closed"));
			act(() => void vi.advanceTimersByTime(120_000));

			expect(view.result.current.state).toBe("reattaching");
			expect(view.result.current.replaySettled).toBe(true);
		});

		it("does not hold the cover down across a reconnect storm", () => {
			const { view, muxes } = setup();
			for (let cycle = 0; cycle < 6; cycle += 1) {
				const latest = muxes[muxes.length - 1];
				act(() => latest.emitConnection("closed"));
				expect(view.result.current.replaySettled).toBe(true);
				act(() => void vi.advanceTimersByTime(10_000)); // outlast the backoff
			}
			expect(muxes.length).toBeGreaterThan(1);
		});

		it("lands buffered bytes on teardown rather than discarding them", () => {
			const { terminal, muxes } = setup();
			act(() => muxes[0].emitOpened("handle-1"));
			act(() => muxes[0].emitData("handle-1", "https://example.com/pr/1"));

			// Socket drops mid-burst and the backoff reconnects. Bytes already
			// received must still reach the terminal rather than being discarded.
			act(() => muxes[0].emitConnection("closed"));
			act(() => void vi.advanceTimersByTime(500));

			expect(muxes).toHaveLength(2);
			expect(terminal.lines).toContain("https://example.com/pr/1");
		});

		it("drops a superseded connection's frames instead of folding them into the new replay", () => {
			const { view, terminal, muxes } = setup();
			act(() => muxes[0].emitOpened("handle-1"));
			act(() => muxes[0].emitConnection("closed"));
			act(() => void vi.advanceTimersByTime(500));
			expect(muxes).toHaveLength(2);

			// A late frame from the dead socket must not be concatenated into the
			// new attachment's replay, nor uncover it.
			act(() => muxes[0].emitData("handle-1", "stale"));
			act(() => muxes[1].emitData("handle-1", "fresh"));
			act(() => void vi.advanceTimersByTime(60 + 180));

			expect(terminal.lines).toEqual(["fresh"]);
			expect(view.result.current.replaySettled).toBe(true);
		});
	});

	it("marks exit in the terminal and refetches workspace state instead of writing status", () => {
		const { view, terminal, muxes, invalidateSpy } = setup();
		act(() => muxes[0].emitExit("handle-1"));
		expect(view.result.current.state).toBe("exited");
		expect(terminal.lines.some((line) => line.includes("[process exited]"))).toBe(true);
		expect(muxes[0].disposed).toBe(true);
		expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: workspaceQueryKey });
	});

	it("refetches the shell terminal list when a shell exits, so its tab closes", () => {
		const { view, muxes, invalidateSpy } = setup({ shellTerminalHandleId: "shell-1" });
		act(() => muxes[0].emitExit("shell-1"));
		expect(view.result.current.state).toBe("exited");
		expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["shell-terminals"] });
		expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: workspaceQueryKey });
	});

	it("uses a contextual exit notice for intentionally short-lived terminals", () => {
		const { terminal, muxes } = setup({ exitNotice: "[reviewer terminal finished]" });
		act(() => muxes[0].emitExit("handle-1"));
		expect(terminal.lines).toContain("[reviewer terminal finished]");
		expect(terminal.lines.some((line) => line.includes("[process exited]"))).toBe(false);
	});

	it("reconnects when a merged terminated session is restored with the same terminal handle", () => {
		const muxes: FakeMux[] = [];
		const createMux = () => {
			const fake = createFakeMux();
			muxes.push(fake);
			return fake.mux;
		};
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const wrapper = ({ children }: { children: ReactNode }) => (
			<QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
		);
		const view = renderHook(
			({ attachedSession }) => useTerminalSession(attachedSession, { daemonReady: true, createMux }),
			{ initialProps: { attachedSession: session }, wrapper },
		);
		const terminal = createFakeTerminal();
		act(() => {
			view.result.current.attach(terminal);
		});
		act(() => muxes[0].emitOpened("handle-1"));
		act(() => muxes[0].emitExit("handle-1"));
		expect(view.result.current.state).toBe("exited");

		view.rerender({
			attachedSession: { ...session, status: "merged", isTerminated: true, updatedAt: "terminated" },
		});
		expect(muxes).toHaveLength(1);

		view.rerender({
			attachedSession: { ...session, status: "merged", isTerminated: false, updatedAt: "restored" },
		});
		expect(view.result.current.state).toBe("connecting");
		expect(muxes).toHaveLength(2);
		expect(muxes[0].disposed).toBe(true);
		expect(muxes[1].opens).toEqual([["handle-1", 80, 24]]);
		act(() => muxes[1].emitOpened("handle-1"));
		expect(view.result.current.state).toBe("attached");
		terminal.typeKeys("echo ok\r");
		expect(muxes[1].inputs).toEqual([["handle-1", "echo ok\r"]]);
	});

	it("reconnects when an exited agent is resumed with the same terminal handle", () => {
		const muxes: FakeMux[] = [];
		const createMux = () => {
			const fake = createFakeMux();
			muxes.push(fake);
			return fake.mux;
		};
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const wrapper = ({ children }: { children: ReactNode }) => (
			<QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
		);
		const exitedSession: WorkspaceSession = {
			...session,
			status: "exited",
			activity: { state: "exited", lastActivityAt: "exited" },
		};
		const resumedSession: WorkspaceSession = {
			...exitedSession,
			status: "review_pending",
			activity: { state: "idle", lastActivityAt: "resumed" },
		};
		const view = renderHook(
			({ attachedSession }) => useTerminalSession(attachedSession, { daemonReady: true, createMux }),
			{ initialProps: { attachedSession: exitedSession }, wrapper },
		);
		const terminal = createFakeTerminal();
		act(() => {
			view.result.current.attach(terminal);
		});
		act(() => muxes[0].emitOpened("handle-1"));
		act(() => muxes[0].emitExit("handle-1"));
		expect(view.result.current.state).toBe("exited");

		view.rerender({ attachedSession: resumedSession });

		expect(view.result.current.state).toBe("connecting");
		expect(muxes).toHaveLength(2);
		expect(muxes[0].disposed).toBe(true);
		expect(muxes[1].opens).toEqual([["handle-1", 80, 24]]);
	});

	it("does not reconnect a broken live pane on ordinary session updates", () => {
		const muxes: FakeMux[] = [];
		const createMux = () => {
			const fake = createFakeMux();
			muxes.push(fake);
			return fake.mux;
		};
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const wrapper = ({ children }: { children: ReactNode }) => (
			<QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
		);
		const view = renderHook(
			({ attachedSession }) => useTerminalSession(attachedSession, { daemonReady: true, createMux }),
			{ initialProps: { attachedSession: session }, wrapper },
		);
		const terminal = createFakeTerminal();
		act(() => {
			view.result.current.attach(terminal);
		});
		act(() => muxes[0].emitError("handle-1", "no such pane"));
		expect(view.result.current.state).toBe("error");

		view.rerender({ attachedSession: { ...session, status: "idle", updatedAt: "tick-1" } });
		view.rerender({ attachedSession: { ...session, status: "working", updatedAt: "tick-2" } });

		expect(view.result.current.state).toBe("error");
		expect(muxes).toHaveLength(1);
	});

	it("surfaces pane errors and refetches, with no automatic retry", () => {
		const { view, muxes, invalidateSpy } = setup();
		act(() => muxes[0].emitError("handle-1", "no such pane"));
		expect(view.result.current.state).toBe("error");
		expect(view.result.current.error).toBe("no such pane");
		expect(muxes[0].disposed).toBe(true);
		expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: workspaceQueryKey });
		act(() => muxes[0].emitConnection("closed"));
		act(() => void vi.advanceTimersByTime(60_000));
		expect(muxes).toHaveLength(1);
	});

	it("reattaches with a fresh mux after a socket drop", () => {
		const { view, muxes } = setup();
		act(() => muxes[0].emitOpened("handle-1"));
		act(() => muxes[0].emitConnection("closed"));
		expect(view.result.current.state).toBe("reattaching");
		act(() => void vi.advanceTimersByTime(500));
		expect(muxes).toHaveLength(2);
		expect(muxes[0].disposed).toBe(true);
		expect(muxes[1].opens).toEqual([["handle-1", 80, 24]]);
		act(() => muxes[1].emitOpened("handle-1"));
		expect(view.result.current.state).toBe("attached");
	});

	it("ignores stale frames after a reconnect starts", () => {
		const { view, terminal, muxes } = setup();
		act(() => muxes[0].emitConnection("closed"));
		act(() => void vi.advanceTimersByTime(500));
		expect(muxes).toHaveLength(2);
		act(() => muxes[0].emitOpened("handle-1"));
		act(() => muxes[0].emitData("handle-1", "stale"));
		expect(view.result.current.state).toBe("reattaching");
		expect(terminal.lines).not.toContain("stale");
		act(() => muxes[1].emitOpened("handle-1"));
		expect(view.result.current.state).toBe("attached");
	});

	it("hard-reconnects when the server never acknowledges open", () => {
		const { view, muxes } = setup();
		act(() => void vi.advanceTimersByTime(2_999));
		expect(muxes).toHaveLength(1);
		act(() => void vi.advanceTimersByTime(1));
		expect(view.result.current.state).toBe("reattaching");
		expect(muxes[0].disposed).toBe(true);
		act(() => void vi.advanceTimersByTime(500));
		expect(muxes).toHaveLength(2);
		expect(muxes[1].opens).toEqual([["handle-1", 80, 24]]);
		act(() => muxes[1].emitOpened("handle-1"));
		expect(view.result.current.state).toBe("attached");
	});

	it("has no client open timeout for a cloud pane: a slow open never storms", () => {
		// A cloud pane opens its socket directly; readiness is server-driven (the
		// CP holds it in "starting" until the terminal opens). There is NO client
		// open timeout — the 3s/30s band-aids only ever tore a healthy slow open
		// down mid-attach and rebuilt the mux, a self-sustaining storm. So however
		// long the CP takes, the pane keeps its single mux and stays "connecting".
		const cloudSession: WorkspaceSession = { ...session, cloud: { orgId: "org-1" } };
		const { view, muxes } = setup({ attachedSession: cloudSession });
		expect(view.result.current.state).toBe("connecting");
		// Far past any old timeout: no teardown, no rebuild, no storm.
		act(() => void vi.advanceTimersByTime(120_000));
		expect(muxes).toHaveLength(1);
		expect(muxes[0].disposed).toBe(false);
		expect(view.result.current.state).toBe("connecting");
		// The server finally acks: one clean attach, no rebuild.
		act(() => muxes[0].emitOpened("handle-1"));
		expect(view.result.current.state).toBe("attached");
		expect(muxes).toHaveLength(1);
	});

	it("recovers a stalled cloud pane only when the socket closes (server-driven)", () => {
		// With no client timer, a stalled cloud pane is recovered by the transport,
		// not a clock: the CP closes the socket at its own ready deadline, which
		// reaches onConnectionChange("closed") and schedules exactly one flat
		// reattach. No client-side timeout ever fires to rebuild the mux.
		const cloudSession: WorkspaceSession = { ...session, cloud: { orgId: "org-1" } };
		const { view, muxes } = setup({ attachedSession: cloudSession });
		act(() => void vi.advanceTimersByTime(120_000));
		expect(muxes).toHaveLength(1); // no client teardown while the socket lives
		act(() => muxes[0].emitConnection("closed")); // CP ready deadline closes it
		act(() => void vi.advanceTimersByTime(1_000)); // flat cloud reconnect
		expect(muxes).toHaveLength(2); // exactly one rebuild, not a storm
		expect(view.result.current.state).not.toBe("attached");
	});

	it("backs off between failed reconnect attempts", () => {
		const { muxes } = setup();
		act(() => muxes[0].emitConnection("closed"));
		act(() => void vi.advanceTimersByTime(500)); // attempt 1 after 500ms
		expect(muxes).toHaveLength(2);
		act(() => muxes[1].emitConnection("closed"));
		act(() => void vi.advanceTimersByTime(500)); // attempt 2 needs 1000ms
		expect(muxes).toHaveLength(2);
		act(() => void vi.advanceTimersByTime(500));
		expect(muxes).toHaveLength(3);
	});

	it("waits for daemon readiness instead of retrying, then reconnects when it flips", () => {
		const { view, muxes } = setup({ daemonReady: false });
		expect(view.result.current.state).toBe("reattaching");
		act(() => void vi.advanceTimersByTime(60_000));
		expect(muxes).toHaveLength(0); // no initial attach or retries against a dead daemon
		view.rerender({ daemonReady: true, isVisible: true });
		expect(muxes).toHaveLength(1); // connects immediately, without backoff debt
		act(() => muxes[0].emitOpened("handle-1"));
		expect(view.result.current.state).toBe("attached");
	});

	it("detach disposes the mux, stops reattach, and returns to idle", () => {
		const { view, muxes, detach } = setup();
		act(() => detach());
		expect(view.result.current.state).toBe("idle");
		expect(muxes[0].disposed).toBe(true);
		expect(muxes[0].closes).toEqual(["handle-1"]);
		expect(muxes[0].events).toEqual(["close:handle-1", "dispose"]);
		act(() => muxes[0].emitConnection("closed"));
		act(() => void vi.advanceTimersByTime(60_000));
		expect(muxes).toHaveLength(1);
	});

	describe("line-buffered local input (cloud sessions)", () => {
		const cloudSession: WorkspaceSession = { ...session, cloud: { orgId: "org-1" } };

		it("renders typing immediately and sends the complete line on Enter", () => {
			const { terminal, muxes } = setup({ attachedSession: cloudSession });
			act(() => muxes[0].emitConnection("open"));
			act(() => muxes[0].emitOpened("handle-1"));
			act(() => terminal.typeKeys("a"));
			act(() => terminal.typeKeys("b"));
			// The draft landed locally before any server round trip…
			expect(terminal.lines).toEqual(["\x1b[Ka", "b"]);
			// …while nothing was streamed character by character.
			expect(muxes[0].inputs).toEqual([]);
			act(() => terminal.typeKeys("\r"));
			expect(muxes[0].inputs).toEqual([
				["handle-1", "ab"],
				["handle-1", "\r"],
			]);
			// The authoritative echo of what is already on screen renders nothing.
			act(() => muxes[0].emitData("handle-1", "ab"));
			expect(terminal.lines).toEqual(["\x1b[Ka", "b"]);
			// Output beyond the echo flows through verbatim.
			act(() => muxes[0].emitData("handle-1", "$ "));
			expect(terminal.lines).toEqual(["\x1b[Ka", "b", "$ "]);
		});

		it("buffers input inside alternate-buffer agent TUIs", () => {
			const { terminal, muxes } = setup({ attachedSession: cloudSession });
			terminal.activeBufferType = "alternate";
			act(() => muxes[0].emitConnection("open"));
			act(() => muxes[0].emitOpened("handle-1"));
			act(() => terminal.typeKeys("a"));
			expect(terminal.lines).toEqual(["\x1b[Ka"]);
			expect(muxes[0].inputs).toEqual([]);
			act(() => terminal.typeKeys("\r"));
			expect(muxes[0].inputs).toEqual([
				["handle-1", "a"],
				["handle-1", "\r"],
			]);
		});

		it("does not locally echo keystrokes on local sessions", () => {
			const { terminal, muxes } = setup();
			act(() => muxes[0].emitConnection("open"));
			act(() => muxes[0].emitOpened("handle-1"));
			terminal.typeKeys("a");
			expect(terminal.lines).toEqual([]);
			expect(muxes[0].inputs).toEqual([["handle-1", "a"]]);
		});
	});
});

// Cloud connect-failure circuit breaker (issue #4668) with the false-positive
// fix: only genuine post-mint socket failures ("closed") count; a worker that
// is still provisioning (mint 409, surfaced as "waiting") must never trip it.
describe("cloud connect breaker (issue #4668)", () => {
	const cloudSession: WorkspaceSession = { ...session, cloud: { orgId: "org-1" } };

	function latest(muxes: FakeMux[]) {
		return muxes[muxes.length - 1];
	}
	// One reconnect cycle: emit a state on the current mux, then let the flat
	// 1s retry fire so the hook builds the next mux.
	function cycle(muxes: FakeMux[], state: MuxConnectionState) {
		act(() => latest(muxes).emitConnection(state));
		act(() => void vi.advanceTimersByTime(1_100));
	}

	it("trips into error after 8 genuine socket failures", () => {
		const { view, muxes } = setup({ attachedSession: cloudSession, coverInitialReplay: false });
		for (let i = 0; i < 8; i++) cycle(muxes, "closed");
		expect(view.result.current.state).toBe("error");
		expect(view.result.current.error).toContain("WebSocket cannot connect");
		expect(view.result.current.error).toContain("proxy");
	});

	it("never trips while the worker is still provisioning (mint 409 -> waiting)", () => {
		const { view, muxes } = setup({ attachedSession: cloudSession, coverInitialReplay: false });
		// Far more than the threshold: a slow cold start must not false-fire.
		for (let i = 0; i < 20; i++) cycle(muxes, "waiting");
		expect(view.result.current.state).toBe("reattaching");
		expect(view.result.current.error).toBeUndefined();
	});

	it("does not count provisioning waits mixed in with socket failures", () => {
		const { view, muxes } = setup({ attachedSession: cloudSession, coverInitialReplay: false });
		// 7 real failures interleaved with waits that must not add to the count.
		for (let i = 0; i < 7; i++) {
			cycle(muxes, "waiting");
			cycle(muxes, "closed");
		}
		// 7 closed < 8, plus 7 waits that don't count -> still retrying.
		expect(view.result.current.state).toBe("reattaching");
		expect(view.result.current.error).toBeUndefined();
	});

	it("polls fast while the worker starts, then falls back to the flat 1s poll", () => {
		const { muxes } = setup({ attachedSession: cloudSession, coverInitialReplay: false });
		// A mint 409 ("waiting") early in a cold start retries after 250ms.
		act(() => latest(muxes).emitConnection("waiting"));
		act(() => void vi.advanceTimersByTime(249));
		expect(muxes).toHaveLength(1);
		act(() => void vi.advanceTimersByTime(1));
		expect(muxes).toHaveLength(2);
		// Past the startup window the poll is the flat 1s one again.
		act(() => void vi.advanceTimersByTime(15_000));
		act(() => latest(muxes).emitConnection("waiting"));
		act(() => void vi.advanceTimersByTime(999));
		expect(muxes).toHaveLength(2);
		act(() => void vi.advanceTimersByTime(1));
		expect(muxes).toHaveLength(3);
	});

	it("keeps genuine socket failures on the 1s poll so the breaker still needs ~8s", () => {
		const { muxes } = setup({ attachedSession: cloudSession, coverInitialReplay: false });
		act(() => latest(muxes).emitConnection("closed"));
		act(() => void vi.advanceTimersByTime(999));
		expect(muxes).toHaveLength(1);
		act(() => void vi.advanceTimersByTime(1));
		expect(muxes).toHaveLength(2);
	});

	it("asks a stopped session only now and then, and at once when it starts again", () => {
		const cloud = { orgId: "org-1", sandboxProvider: "freestyle", desiredState: "running" };
		const stopped: WorkspaceSession = {
			...session, runtimeConnected: false,
			cloud: { ...cloud, observedState: "terminated", runtimeState: "terminated", startupError: { code: "resume_failed", message: "AO stopped trying.", at: "2026-12-26T00:00:00Z" } },
		};
		const starting: WorkspaceSession = { ...session, runtimeConnected: false, cloud: { ...cloud, observedState: "provisioning", runtimeState: "provisioning" } };
		const { view, muxes } = setup({ attachedSession: stopped, coverInitialReplay: false });
		act(() => latest(muxes).emitConnection("waiting"));
		act(() => void vi.advanceTimersByTime(14_999));
		expect(muxes).toHaveLength(1);
		act(() => void vi.advanceTimersByTime(1));
		expect(muxes).toHaveLength(2);
		// Someone retried it: the terminal asks right away, then at a start's pace.
		act(() => latest(muxes).emitConnection("waiting"));
		view.rerender({ daemonReady: true, attachedSession: starting });
		expect(muxes).toHaveLength(3);
		act(() => latest(muxes).emitConnection("waiting"));
		act(() => void vi.advanceTimersByTime(250));
		expect(muxes).toHaveLength(4);

		// Started again while a request was under way: no second one, but the start's pace after it.
		view.rerender({ daemonReady: true, attachedSession: stopped });
		act(() => latest(muxes).emitConnection("waiting"));
		act(() => void vi.advanceTimersByTime(15_000));
		expect(muxes).toHaveLength(5);
		view.rerender({ daemonReady: true, attachedSession: starting });
		expect(muxes).toHaveLength(5);
		act(() => latest(muxes).emitConnection("waiting"));
		act(() => void vi.advanceTimersByTime(250));
		expect(muxes).toHaveLength(6);
	});

	it("resets the failure count after a successful attach", () => {
		const { view, muxes } = setup({ attachedSession: cloudSession, coverInitialReplay: false });
		for (let i = 0; i < 5; i++) cycle(muxes, "closed");
		expect(view.result.current.state).toBe("reattaching");
		act(() => latest(muxes).emitOpened("handle-1"));
		expect(view.result.current.state).toBe("attached");
		// After a real attach the breaker no longer applies (hasAttachedOnce),
		// so further drops reconnect via backoff without ever erroring.
		for (let i = 0; i < 5; i++) {
			act(() => latest(muxes).emitConnection("closed"));
			act(() => void vi.advanceTimersByTime(10_000));
		}
		expect(view.result.current.state).toBe("reattaching");
		expect(view.result.current.error).toBeUndefined();
	});
});
