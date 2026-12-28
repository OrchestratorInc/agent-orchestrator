import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { aoBridge } from "../lib/bridge";
import { subscribeChatComposerDesktopAnnotation, type ChatDesktopAnnotation } from "../lib/chat-context-bus";
import { TooltipProvider } from "./ui/tooltip";
import { DEAD_LINK_MS, RETRY_MAX_MS } from "../lib/desktop-stream";
import { CloudDesktopPanel, formatCloudDesktopAnnotation, HIDDEN_DISCONNECT_MS } from "./CloudDesktopPanel";
import { CloudDesktopRevealWatcher } from "./CloudDesktopRevealWatcher";
import { SignInScreen } from "./SignInScreen";

class FakeWebSocket {
	static OPEN = 1;
	static instances: FakeWebSocket[] = [];
	readyState = FakeWebSocket.OPEN;
	binaryType = "blob";
	sent: string[] = [];
	onopen: (() => void) | null = null;
	onmessage: ((ev: { data: unknown }) => void) | null = null;
	onerror: (() => void) | null = null;
	onclose: (() => void) | null = null;

	constructor(public url: string) {
		FakeWebSocket.instances.push(this);
		queueMicrotask(() => this.onopen?.());
	}

	send(data: string) {
		this.sent.push(data);
	}

	close() {
		this.readyState = 3;
	}
}

describe("CloudDesktopPanel", () => {
	const origWebSocket = globalThis.WebSocket;
	const origFetch = globalThis.fetch;

	beforeEach(() => {
		FakeWebSocket.instances = [];
		vi.stubGlobal("WebSocket", FakeWebSocket as unknown as typeof WebSocket);
		vi.spyOn(aoBridge.cloudCp, "desktopEndpoint").mockResolvedValue({
			httpUrl: "http://127.0.0.1:45555/sec/key",
			wsUrl: "ws://127.0.0.1:45555/sec/key/ws/desktop",
			signInWsUrl: "ws://127.0.0.1:45555/sec/key/ws/sign-ins/",
		});
	});

	afterEach(() => {
		vi.stubGlobal("WebSocket", origWebSocket);
		vi.stubGlobal("fetch", origFetch);
		vi.restoreAllMocks();
	});

	it("shows dormant start state when desktop is not running yet, then starts and connects", async () => {
		const fetchMock = vi.fn()
			.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ running: false, available: true }) })
			.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ running: true, available: true }) });
		vi.stubGlobal("fetch", fetchMock);

		render(
			<TooltipProvider>
				<CloudDesktopPanel baseUrl="https://cloud.example.test" isActive orgId="org-1" sessionId="ses-1" />
			</TooltipProvider>,
		);

		const startBtn = await screen.findByTestId("cloud-desktop-start-btn");
		fireEvent.click(startBtn);

		await waitFor(() => {
			expect(screen.getByTestId("cloud-desktop-canvas")).toBeInTheDocument();
		});
		expect(FakeWebSocket.instances).toHaveLength(1);

		const ws = FakeWebSocket.instances[0];
		ws.onmessage?.({
			data: JSON.stringify({ type: "state", canControl: true, owner: "none", holding: false, width: 1280, height: 800 }),
		});

		const controlBtn = await screen.findByTestId("cloud-desktop-control-btn");
		expect(controlBtn).toHaveTextContent("Take control");
		fireEvent.click(controlBtn);
		expect(ws.sent.some((msg) => msg.includes('"action":"take"'))).toBe(true);
		expect(screen.queryByTestId("cloud-desktop-control-warning")).not.toBeInTheDocument();
		ws.onmessage?.({
			data: JSON.stringify({ type: "state", canControl: true, owner: "person", holding: true, width: 1280, height: 800 }),
		});
		expect(await screen.findByTestId("cloud-desktop-control-warning")).toHaveTextContent("can read what you type here, including passwords");

		// Live HUD renders FPS & Ping sparkline cards and popover toggles.
		expect(screen.getByTestId("cloud-desktop-live-pill")).toBeInTheDocument();
		expect(screen.getByTestId("cloud-desktop-fps-card")).toBeInTheDocument();
		expect(screen.getByTestId("cloud-desktop-ping-card")).toBeInTheDocument();

		ws.onmessage?.({ data: JSON.stringify({ type: "pong", ts: performance.now() - 42 }) });
		await waitFor(() => {
			expect(screen.getByTestId("cloud-desktop-ping-value")).toHaveTextContent(/ms/);
		});

		fireEvent.click(screen.getByTestId("cloud-desktop-controls-btn"));
		const statsSwitch = await screen.findByTestId("cloud-desktop-show-stats-switch");
		fireEvent.click(statsSwitch);
		await waitFor(() => {
			expect(screen.queryByTestId("cloud-desktop-fps-card")).not.toBeInTheDocument();
		});
	});

	it("lets the user drag a selector box, write a comment, and attach the region reference to chat", async () => {
		const fetchMock = vi.fn()
			.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ running: true, available: true }) });
		vi.stubGlobal("fetch", fetchMock);

		const received: ChatDesktopAnnotation[] = [];
		const unsubscribe = subscribeChatComposerDesktopAnnotation("ses-2", (annotation) => {
			received.push(annotation);
			return true;
		});

		try {
			render(
				<TooltipProvider>
					<CloudDesktopPanel baseUrl="https://cloud.example.test" isActive orgId="org-1" sessionId="ses-2" />
				</TooltipProvider>,
			);

			const canvas = await screen.findByTestId("cloud-desktop-canvas");
			vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue({
				left: 0,
				top: 0,
				width: 640,
				height: 400,
				right: 640,
				bottom: 400,
				x: 0,
				y: 0,
				toJSON: () => ({}),
			});

			fireEvent.click(screen.getByTestId("cloud-desktop-select-btn"));
			expect(screen.getByTestId("cloud-desktop-select-hint")).toBeInTheDocument();

			fireEvent.pointerDown(canvas, { clientX: 50, clientY: 40, pointerId: 1 });
			fireEvent.pointerMove(canvas, { clientX: 250, clientY: 140, pointerId: 1 });
			fireEvent.pointerUp(canvas, { clientX: 250, clientY: 140, pointerId: 1 });

			const input = await screen.findByTestId("cloud-desktop-comment-input");
			expect(screen.getByTestId("cloud-desktop-selection-coords")).toHaveTextContent("100, 80 · 400×200");

			fireEvent.change(input, { target: { value: "Fix button alignment here" } });
			fireEvent.keyDown(input, { key: "Enter", isComposing: true });
			fireEvent.keyDown(input, { key: "Escape", keyCode: 229 });
			expect(received).toHaveLength(0);
			expect(input).toHaveValue("Fix button alignment here");
			fireEvent.click(screen.getByTestId("cloud-desktop-attach-btn"));

			await waitFor(() => {
				expect(received).toHaveLength(1);
			});
			expect(received[0].text).toBe(
				formatCloudDesktopAnnotation({ x: 100, y: 80, width: 400, height: 200 }, { width: 1280, height: 800 }, "Fix button alignment here"),
			);
			expect(received[0].text).toContain("x=100, y=80, 400×200 on 1280×800");
			expect(received[0].text).toContain("Fix button alignment here");
		} finally {
			unsubscribe();
		}
	});

	it("auto-reveals the Desktop tab when the agent transitions desktop from dormant to running", async () => {
		const fetchMock = vi.fn()
			.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ running: false, available: true }) })
			.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ running: true, available: true }) });
		vi.stubGlobal("fetch", fetchMock);

		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const onReveal = vi.fn();

		render(
			<QueryClientProvider client={client}>
				<CloudDesktopRevealWatcher
					baseUrl="https://cloud.example.test"
					enabled
					onReveal={onReveal}
					orgId="org-1"
					sessionId="ses-reveal"
					terminated={false}
					uiSessionId="ses-reveal"
				/>
			</QueryClientProvider>,
		);

		await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
		expect(onReveal).not.toHaveBeenCalled();

		await client.invalidateQueries({ queryKey: ["cloud-desktop-stats"] });
		await waitFor(() => expect(onReveal).toHaveBeenCalledTimes(1));
	});

	it("does not re-reveal Desktop after a transient failed stats probe", async () => {
		const fetchMock = vi.fn()
			.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ running: true, available: true }) })
			.mockResolvedValueOnce({ ok: false, status: 502, json: async () => ({}) })
			.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ running: true, available: true }) });
		vi.stubGlobal("fetch", fetchMock);

		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const onReveal = vi.fn();

		render(
			<QueryClientProvider client={client}>
				<CloudDesktopRevealWatcher
					baseUrl="https://cloud.example.test"
					enabled
					onReveal={onReveal}
					orgId="org-1"
					sessionId="ses-transient"
					terminated={false}
					uiSessionId="ses-transient"
				/>
			</QueryClientProvider>,
		);

		await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
		await client.invalidateQueries({ queryKey: ["cloud-desktop-stats"] });
		await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
		await client.invalidateQueries({ queryKey: ["cloud-desktop-stats"] });
		await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
		expect(onReveal).not.toHaveBeenCalled();
	});

	it("serializes dirty-rect frame draws in arrival order even when decodes finish out of order", async () => {
		const fetchMock = vi.fn()
			.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ running: true, available: true }) });
		vi.stubGlobal("fetch", fetchMock);

		const drawn: number[] = [];
		const resolvers: Array<(bmp: ImageBitmap) => void> = [];
		const origCreateImageBitmap = globalThis.createImageBitmap;
		vi.stubGlobal("createImageBitmap", vi.fn(() => new Promise<ImageBitmap>((resolve) => {
			resolvers.push(resolve);
		})));

		const makeFrame = (seq: number, x: number) => {
			const buf = new ArrayBuffer(24);
			const view = new DataView(buf);
			view.setUint32(4, seq, false);
			view.setUint16(8, x, false);
			view.setUint16(10, 0, false);
			view.setUint16(12, 100, false);
			view.setUint16(14, 100, false);
			view.setUint16(16, 1280, false);
			view.setUint16(18, 800, false);
			return buf;
		};

		try {
			render(
				<TooltipProvider>
					<CloudDesktopPanel baseUrl="https://cloud.example.test" isActive orgId="org-1" sessionId="ses-order" />
				</TooltipProvider>,
			);

			const canvas = await screen.findByTestId("cloud-desktop-canvas") as HTMLCanvasElement;
			vi.spyOn(canvas, "getContext").mockReturnValue({
				drawImage: (_bmp: unknown, x: number) => { drawn.push(x); },
			} as unknown as CanvasRenderingContext2D);

			const ws = FakeWebSocket.instances[0];
			ws.onmessage?.({ data: makeFrame(1, 10) });
			ws.onmessage?.({ data: makeFrame(2, 20) });
			expect(resolvers).toHaveLength(2);

			// Resolve second frame before first frame.
			resolvers[1]({ close: vi.fn() } as unknown as ImageBitmap);
			await Promise.resolve();
			expect(drawn).toEqual([]);

			resolvers[0]({ close: vi.fn() } as unknown as ImageBitmap);
			await waitFor(() => expect(drawn).toEqual([10, 20]));
		} finally {
			vi.stubGlobal("createImageBitmap", origCreateImageBitmap);
		}
	});

	it("hands control back when the Desktop tab is hidden", async () => {
		vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ running: true, available: true }) }));
		const panel = (isActive: boolean) => (
			<TooltipProvider>
				<CloudDesktopPanel baseUrl="https://cloud.example.test" isActive={isActive} orgId="org-1" sessionId="ses-hide" />
			</TooltipProvider>
		);
		const { rerender } = render(panel(true));
		await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
		const ws = FakeWebSocket.instances[0]!;
		ws.onmessage?.({ data: JSON.stringify({ type: "state", canControl: true, owner: "person", holding: true, width: 1280, height: 800 }) });
		await waitFor(() => expect(screen.getByTestId("cloud-desktop-control-btn")).toHaveTextContent("Give back"));

		rerender(panel(false));
		await waitFor(() => {
			const sent = ws.sent.map((raw) => JSON.parse(raw) as { type: string; action?: string; hidden?: boolean });
			expect(sent).toContainEqual({ type: "visibility", hidden: true });
			expect(sent).toContainEqual({ type: "control", action: "release" });
		});
	});

	it("connects an already-mounted idle panel when detectedRunning flips to true", async () => {
		const fetchMock = vi.fn()
			.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ running: false, available: true }) });
		vi.stubGlobal("fetch", fetchMock);

		const { rerender } = render(
			<TooltipProvider>
				<CloudDesktopPanel baseUrl="https://cloud.example.test" detectedRunning={false} isActive orgId="org-1" sessionId="ses-already-open" />
			</TooltipProvider>,
		);

		await screen.findByTestId("cloud-desktop-start-btn");
		expect(FakeWebSocket.instances).toHaveLength(0);

		rerender(
			<TooltipProvider>
				<CloudDesktopPanel baseUrl="https://cloud.example.test" detectedRunning isActive orgId="org-1" sessionId="ses-already-open" />
			</TooltipProvider>,
		);

		await waitFor(() => expect(screen.getByTestId("cloud-desktop-canvas")).toBeInTheDocument());
		expect(FakeWebSocket.instances).toHaveLength(1);
	});

	it("shows rejection feedback and preserves the crop when the composer is at attachment capacity", async () => {
		const fetchMock = vi.fn()
			.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ running: true, available: true }) });
		vi.stubGlobal("fetch", fetchMock);

		const unsubscribe = subscribeChatComposerDesktopAnnotation("ses-full", () => ({
			accepted: false,
			reason: "attachment_limit",
		}));

		try {
			render(
				<TooltipProvider>
					<CloudDesktopPanel baseUrl="https://cloud.example.test" isActive orgId="org-1" sessionId="ses-full" />
				</TooltipProvider>,
			);

			const canvas = await screen.findByTestId("cloud-desktop-canvas");
			vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue({
				left: 0,
				top: 0,
				width: 640,
				height: 400,
				right: 640,
				bottom: 400,
				x: 0,
				y: 0,
				toJSON: () => ({}),
			});

			fireEvent.click(screen.getByTestId("cloud-desktop-select-btn"));
			fireEvent.pointerDown(canvas, { clientX: 50, clientY: 40, pointerId: 1 });
			fireEvent.pointerMove(canvas, { clientX: 250, clientY: 140, pointerId: 1 });
			fireEvent.pointerUp(canvas, { clientX: 250, clientY: 140, pointerId: 1 });

			await screen.findByTestId("cloud-desktop-comment-input");
			fireEvent.click(screen.getByTestId("cloud-desktop-attach-btn"));

			const err = await screen.findByTestId("cloud-desktop-attach-error");
			expect(err).toHaveTextContent("Remove an attachment in Chat first");
			expect(screen.getByTestId("cloud-desktop-comment-composer")).toBeInTheDocument();
		} finally {
			unsubscribe();
		}
	});

	// The control plane's error envelope (writeError): its code, not the 409, says why.
	const cpError = (status: number, code: string, message: string) => ({
		ok: false,
		status,
		json: async () => ({ error: "Conflict", code, message, requestId: "req-1" }),
	});
	const dormantStats = { ok: true, status: 200, json: async () => ({ running: false, available: true }) };
	const editorsOnly = "Only people who can edit this session can start its cloud desktop.";
	const paused = "This session is paused. Send it a message to wake it, then retry.";
	const tryAgain = "The cloud desktop isn’t available right now. Try again in a moment.";

	const renderPanel = (sessionId: string) => render(
		<TooltipProvider>
			<CloudDesktopPanel baseUrl="https://cloud.example.test" isActive orgId="org-1" sessionId={sessionId} />
		</TooltipProvider>,
	);

	it("tells an editor whose session is paused to wake it when start answers 409 SESSION_PAUSED", async () => {
		vi.stubGlobal("fetch", vi.fn()
			.mockResolvedValueOnce(dormantStats)
			.mockResolvedValueOnce(cpError(409, "SESSION_PAUSED", "The session is paused. Open it, or send it a message, to wake it.")));
		renderPanel("ses-start-paused");

		fireEvent.click(await screen.findByTestId("cloud-desktop-start-btn"));

		expect(await screen.findByText(paused)).toBeInTheDocument();
		expect(screen.queryByText(editorsOnly)).not.toBeInTheDocument();
		expect(FakeWebSocket.instances).toHaveLength(0);
	});

	it("asks an editor to try again when start answers 409 CLOUD_DESKTOP_UNAVAILABLE", async () => {
		vi.stubGlobal("fetch", vi.fn()
			.mockResolvedValueOnce(dormantStats)
			.mockResolvedValueOnce(cpError(409, "CLOUD_DESKTOP_UNAVAILABLE", "The session's cloud desktop is not connected.")));
		renderPanel("ses-start-relay");

		fireEvent.click(await screen.findByTestId("cloud-desktop-start-btn"));

		expect(await screen.findByText(tryAgain)).toBeInTheDocument();
		expect(screen.queryByText(editorsOnly)).not.toBeInTheDocument();
		expect(FakeWebSocket.instances).toHaveLength(0);
	});

	it("tells a teammate why a desktop with a sign-in on it does not open", async () => {
		vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(cpError(403, "SIGN_INS_ON_DESKTOP", "Only the person who started the session can open it.")));
		renderPanel("ses-signed-in");
		expect(await screen.findByText("The person who started this session signed in on this desktop, so only they can open it now.")).toBeInTheDocument();
		expect(FakeWebSocket.instances).toHaveLength(0);
	});

	it("tells a viewer only editors can start when start answers 403", async () => {
		vi.stubGlobal("fetch", vi.fn()
			.mockResolvedValueOnce(dormantStats)
			.mockResolvedValueOnce(cpError(403, "FORBIDDEN", "Only session editors can start the cloud desktop.")));
		renderPanel("ses-start-viewer");

		fireEvent.click(await screen.findByTestId("cloud-desktop-start-btn"));

		expect(await screen.findByText(editorsOnly)).toBeInTheDocument();
		expect(FakeWebSocket.instances).toHaveLength(0);
	});

	it("says the session is paused, not that the desktop isn't connected, when stats answers 409 SESSION_PAUSED", async () => {
		vi.stubGlobal("fetch", vi.fn()
			.mockResolvedValueOnce(cpError(409, "SESSION_PAUSED", "The session is paused. Open it, or send it a message, to wake it.")));
		renderPanel("ses-probe-paused");

		expect(await screen.findByText(paused)).toBeInTheDocument();
		expect(screen.queryByText("This sandbox’s cloud desktop isn’t connected yet.")).not.toBeInTheDocument();
	});

	it("says the desktop isn't connected yet when stats answers 409 CLOUD_DESKTOP_UNAVAILABLE", async () => {
		vi.stubGlobal("fetch", vi.fn()
			.mockResolvedValueOnce(cpError(409, "CLOUD_DESKTOP_UNAVAILABLE", "The session's cloud desktop is not connected.")));
		renderPanel("ses-probe-relay");

		expect(await screen.findByText("This sandbox’s cloud desktop isn’t connected yet.")).toBeInTheDocument();
	});

	it("requests a refresh when the initial keyframe arrives before the canvas mounts", async () => {
		const fetchMock = vi.fn()
			.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ running: true, available: true }) });
		vi.stubGlobal("fetch", fetchMock);

		const makeKeyframe = () => {
			const buf = new ArrayBuffer(24);
			const view = new DataView(buf);
			view.setUint32(0, 0x414f4446, false);
			view.setUint32(4, 1, false);
			view.setUint16(8, 0, false);
			view.setUint16(10, 0, false);
			view.setUint16(12, 1280, false);
			view.setUint16(14, 800, false);
			view.setUint16(16, 1280, false);
			view.setUint16(18, 800, false);
			return buf;
		};

		class EarlyFrameWebSocket extends FakeWebSocket {
			constructor(url: string) {
				super(url);
				queueMicrotask(() => {
					this.onmessage?.({ data: makeKeyframe() });
				});
			}
		}

		const origCreateImageBitmap = globalThis.createImageBitmap;
		vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ close: vi.fn() } as unknown as ImageBitmap)));
		vi.stubGlobal("WebSocket", EarlyFrameWebSocket as unknown as typeof WebSocket);

		try {
			render(
				<TooltipProvider>
					<CloudDesktopPanel baseUrl="https://cloud.example.test" isActive orgId="org-1" sessionId="ses-early-frame" />
				</TooltipProvider>,
			);

			await screen.findByTestId("cloud-desktop-canvas");
			const ws = FakeWebSocket.instances[0]!;
			await waitFor(() => {
				expect(ws.sent.some((raw) => JSON.parse(raw).type === "refresh")).toBe(true);
			});
		} finally {
			vi.stubGlobal("createImageBitmap", origCreateImageBitmap);
		}
	});
	describe("review follow-ups", () => {
		const running = () => ({ ok: true, status: 200, json: async () => ({ running: true, available: true }) });
		const sentMessages = (ws: FakeWebSocket) => ws.sent.map((raw) => JSON.parse(raw) as Record<string, unknown>);
		const holdControl = async (sessionId: string) => {
			render(
				<TooltipProvider>
					<CloudDesktopPanel baseUrl="https://cloud.example.test" isActive orgId="org-1" sessionId={sessionId} />
				</TooltipProvider>,
			);
			await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
			const ws = FakeWebSocket.instances[0]!;
			ws.onmessage?.({ data: JSON.stringify({ type: "state", canControl: true, owner: "person", holding: true, width: 1280, height: 800 }) });
			await waitFor(() => expect(screen.getByTestId("cloud-desktop-control-btn")).toHaveTextContent("Give back"));
			return ws;
		};
		const advance = async (ms: number) => {
			await act(async () => {});
			await act(async () => {
				vi.advanceTimersByTime(ms);
			});
		};
		let visibility: DocumentVisibilityState = "visible";
		const setVisibility = (next: DocumentVisibilityState) => {
			visibility = next;
			document.dispatchEvent(new Event("visibilitychange"));
		};

		beforeEach(() => {
			visibility = "visible";
			Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
		});

		afterEach(() => {
			Reflect.deleteProperty(document, "visibilityState");
			vi.useRealTimers();
		});

		it("lifts held keys and buttons before giving control back", async () => {
			vi.stubGlobal("fetch", vi.fn().mockResolvedValue(running()));
			const ws = await holdControl("ses-keys");
			const canvas = screen.getByTestId("cloud-desktop-canvas");
			fireEvent.keyDown(canvas, { key: "Control" });
			fireEvent.pointerDown(canvas, { button: 0, clientX: 5, clientY: 5, pointerId: 1 });

			fireEvent.click(screen.getByTestId("cloud-desktop-control-btn"));

			const sent = sentMessages(ws);
			const keyUp = sent.findIndex((m) => m.type === "key" && m.key === "Control" && m.down === false);
			const buttonUp = sent.findIndex((m) => m.type === "pointer" && m.kind === "up_here" && m.button === 1);
			const release = sent.findIndex((m) => m.type === "control" && m.action === "release");
			expect(keyUp).toBeGreaterThan(-1);
			expect(buttonUp).toBeGreaterThan(-1);
			expect(release).toBeGreaterThan(Math.max(keyUp, buttonUp));
		});

		it("lifts held keys when the window loses focus and when the panel unmounts", async () => {
			vi.stubGlobal("fetch", vi.fn().mockResolvedValue(running()));
			const ws = await holdControl("ses-blur");
			const canvas = screen.getByTestId("cloud-desktop-canvas");
			const keyUps = () => sentMessages(ws).filter((m) => m.type === "key" && m.key === "Control" && m.down === false).length;

			fireEvent.keyDown(canvas, { key: "Control" });
			fireEvent.blur(window);
			expect(keyUps()).toBe(1);

			// Already lifted: a second blur sends nothing more.
			fireEvent.blur(window);
			expect(keyUps()).toBe(1);

			fireEvent.keyDown(canvas, { key: "Control" });
			cleanup();
			expect(keyUps()).toBe(2);
		});

		it("hides the stream when the window is minimized, closes it after a minute, and reopens it when shown", async () => {
			vi.useFakeTimers({ shouldAdvanceTime: true });
			vi.stubGlobal("fetch", vi.fn().mockResolvedValue(running()));
			const ws = await holdControl("ses-minimized");

			setVisibility("hidden");
			await waitFor(() => {
				expect(sentMessages(ws)).toContainEqual({ type: "visibility", hidden: true });
				expect(sentMessages(ws)).toContainEqual({ type: "control", action: "release" });
			});
			expect(ws.readyState).toBe(FakeWebSocket.OPEN);

			await act(async () => {
				vi.advanceTimersByTime(HIDDEN_DISCONNECT_MS);
			});
			expect(ws.readyState).toBe(3);

			setVisibility("visible");
			await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
			await waitFor(() => expect(sentMessages(FakeWebSocket.instances[1]!)).toContainEqual({ type: "visibility", hidden: false }));
		});

		it("reconnects an unavailable desktop the app sees running without a Retry click", async () => {
			vi.useFakeTimers({ shouldAdvanceTime: true });
			vi.stubGlobal("fetch", vi.fn()
				.mockResolvedValueOnce(cpError(409, "CLOUD_DESKTOP_UNAVAILABLE", "The session's cloud desktop is not connected."))
				.mockResolvedValue(running()));
			render(
				<TooltipProvider>
					<CloudDesktopPanel baseUrl="https://cloud.example.test" detectedRunning isActive orgId="org-1" sessionId="ses-retry" />
				</TooltipProvider>,
			);

			await screen.findByText("This sandbox’s cloud desktop isn’t connected yet.");
			await advance(1_000);
			await waitFor(() => expect(screen.getByTestId("cloud-desktop-canvas")).toBeInTheDocument());
			expect(FakeWebSocket.instances).toHaveLength(1);
		});

		it("outlines a selection in the brand accent token, not a fixed colour", async () => {
			vi.stubGlobal("fetch", vi.fn().mockResolvedValue(running()));
			const strokes: string[] = [];
			const fakeContext = {
				clearRect: () => undefined,
				fillRect: () => undefined,
				strokeRect() {
					strokes.push(String((this as { strokeStyle?: unknown }).strokeStyle));
				},
				strokeStyle: "",
				fillStyle: "",
				lineWidth: 1,
			};
			vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(fakeContext as unknown as CanvasRenderingContext2D);
			document.documentElement.style.setProperty("--color-brand-logo", "#123456");
			try {
				renderPanel("ses-accent");
				const canvas = await screen.findByTestId("cloud-desktop-canvas");
				vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue({ left: 0, top: 0, width: 640, height: 400, right: 640, bottom: 400, x: 0, y: 0, toJSON: () => ({}) });
				fireEvent.click(screen.getByTestId("cloud-desktop-select-btn"));
				fireEvent.pointerDown(canvas, { clientX: 50, clientY: 40, pointerId: 1 });
				fireEvent.pointerMove(canvas, { clientX: 250, clientY: 140, pointerId: 1 });

				await waitFor(() => expect(strokes.length).toBeGreaterThan(0));
				expect(strokes.at(-1)).toBe("#123456");
			} finally {
				document.documentElement.style.removeProperty("--color-brand-logo");
			}
		});

		it("offers the screenshot download only to someone who can control the desktop", async () => {
			vi.stubGlobal("fetch", vi.fn().mockResolvedValue(running()));
			renderPanel("ses-shot");
			await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
			const ws = FakeWebSocket.instances[0]!;
			await screen.findByTestId("cloud-desktop-canvas");

			ws.onmessage?.({ data: JSON.stringify({ type: "state", canControl: false, owner: "none", holding: false, width: 1280, height: 800 }) });
			await waitFor(() => expect(screen.queryByTestId("cloud-desktop-screenshot-btn")).not.toBeInTheDocument());

			ws.onmessage?.({ data: JSON.stringify({ type: "state", canControl: true, owner: "none", holding: false, width: 1280, height: 800 }) });
			expect(await screen.findByTestId("cloud-desktop-screenshot-btn")).toBeInTheDocument();
		});

		it("releases the key it pressed, ignores auto-repeat, and lifts keys whose key-up Cmd swallowed", async () => {
			vi.stubGlobal("fetch", vi.fn().mockResolvedValue(running()));
			const ws = await holdControl("ses-key-map");
			const canvas = screen.getByTestId("cloud-desktop-canvas");
			const keys = () => sentMessages(ws).filter((m) => m.type === "key");

			fireEvent.keyDown(canvas, { code: "Digit1", key: "&" });
			fireEvent.keyDown(canvas, { code: "Digit1", key: "&", repeat: true });
			fireEvent.keyUp(canvas, { code: "Digit1", key: "1" });
			expect(keys()).toEqual([
				{ type: "key", key: "&", down: true },
				{ type: "key", key: "&", down: false },
			]);

			ws.sent = [];
			fireEvent.keyDown(canvas, { code: "KeyC", key: "c" });
			fireEvent.keyDown(canvas, { code: "MetaLeft", key: "Meta", metaKey: true });
			fireEvent.keyUp(canvas, { code: "MetaLeft", key: "Meta" });
			expect(keys()).toEqual([
				{ type: "key", key: "c", down: true },
				{ type: "key", key: "Meta", down: true },
				{ type: "key", key: "Meta", down: false },
				{ type: "key", key: "c", down: false },
			]);
		});

		it("taps each key pressed while Cmd is held, so Cmd+Z three times undoes three times and a held Cmd+C doesn't repeat", async () => {
			vi.stubGlobal("fetch", vi.fn().mockResolvedValue(running()));
			const ws = await holdControl("ses-cmd");
			const canvas = screen.getByTestId("cloud-desktop-canvas");
			const keys = () => sentMessages(ws).filter((m) => m.type === "key");
			const tap = (key: string) => [
				{ type: "key", key, down: true },
				{ type: "key", key, down: false },
			];

			fireEvent.keyDown(canvas, { code: "MetaLeft", key: "Meta", metaKey: true });
			for (let i = 0; i < 3; i++) fireEvent.keyDown(canvas, { code: "KeyZ", key: "z", metaKey: true });
			fireEvent.keyDown(canvas, { code: "KeyC", key: "c", metaKey: true });
			fireEvent.keyDown(canvas, { code: "KeyC", key: "c", metaKey: true, repeat: true });
			fireEvent.keyDown(canvas, { code: "KeyC", key: "c", metaKey: true, repeat: true });
			fireEvent.keyUp(canvas, { code: "MetaLeft", key: "Meta" });

			expect(keys()).toEqual([{ type: "key", key: "Meta", down: true }, ...tap("z"), ...tap("z"), ...tap("z"), ...tap("c"), { type: "key", key: "Meta", down: false }]);
		});

		it("doesn't blame another viewer for control it lost when the stream dropped", async () => {
			vi.useFakeTimers({ shouldAdvanceTime: true });
			vi.stubGlobal("fetch", vi.fn().mockResolvedValue(running()));
			const ws = await holdControl("ses-drop-owner");

			act(() => ws.onclose?.());
			expect(screen.getByTestId("cloud-desktop-status")).toHaveTextContent("Offline");
			await advance(1_000);
			await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
			await waitFor(() => expect(screen.getByTestId("cloud-desktop-status")).toHaveTextContent("View-only"));
			expect(screen.getByTestId("cloud-desktop-control-btn")).toBeEnabled();
		});

		it("reconnects a paused session's desktop by itself once the session wakes and its desktop runs", async () => {
			vi.useFakeTimers({ shouldAdvanceTime: true });
			const fetchMock = vi.fn()
				.mockResolvedValueOnce(cpError(409, "SESSION_PAUSED", "The session is paused."))
				.mockResolvedValue(running());
			vi.stubGlobal("fetch", fetchMock);
			const panel = (detectedRunning: boolean) => (
				<TooltipProvider>
					<CloudDesktopPanel baseUrl="https://cloud.example.test" detectedRunning={detectedRunning} isActive orgId="org-1" sessionId="ses-wake" />
				</TooltipProvider>
			);
			const { rerender } = render(panel(false));
			await screen.findByText(paused);
			await advance(RETRY_MAX_MS * 2);
			expect(fetchMock).toHaveBeenCalledTimes(1);

			rerender(panel(true));
			await screen.findByTestId("cloud-desktop-canvas");
			expect(FakeWebSocket.instances).toHaveLength(1);
		});

		it("captures the pointer while a button is held and lifts it when capture is lost outside", async () => {
			vi.stubGlobal("fetch", vi.fn().mockResolvedValue(running()));
			const ws = await holdControl("ses-drag");
			const canvas = screen.getByTestId("cloud-desktop-canvas");
			const capture = vi.fn();
			Object.assign(canvas, { setPointerCapture: capture });

			fireEvent.pointerDown(canvas, { button: 0, clientX: 5, clientY: 5, pointerId: 7 });
			expect(capture).toHaveBeenCalledWith(7);
			fireEvent(canvas, new Event("lostpointercapture", { bubbles: true }));

			expect(sentMessages(ws).filter((m) => m.type === "pointer" && m.kind === "up_here")).toEqual([{ type: "pointer", kind: "up_here", button: 1 }]);
			fireEvent(canvas, new Event("lostpointercapture", { bubbles: true }));
			expect(sentMessages(ws).filter((m) => m.type === "pointer" && m.kind === "up_here")).toHaveLength(1);
		});

		it("wraps the toolbar onto its own line instead of cutting off Take control", async () => {
			vi.stubGlobal("fetch", vi.fn().mockResolvedValue(running()));
			renderPanel("ses-narrow");
			await screen.findByTestId("cloud-desktop-canvas");

			const header = screen.getByTestId("cloud-desktop-header");
			const toolbar = screen.getByTestId("cloud-desktop-toolbar");
			expect(header).toHaveClass("flex-wrap");
			expect(toolbar).toHaveClass("ml-auto", "flex-wrap", "min-w-0");
			expect(toolbar).toContainElement(screen.getByTestId("cloud-desktop-control-btn"));
			expect(screen.getByTestId("cloud-desktop-control-btn")).toHaveClass("shrink-0", "whitespace-nowrap");
		});

		it("retries failures that can pass with backoff and leaves ones that can't to a Retry click", async () => {
			vi.useFakeTimers({ shouldAdvanceTime: true });
			const fetchMock = vi.fn()
				.mockResolvedValueOnce({ ok: false, status: 503, json: async () => ({}) })
				.mockResolvedValueOnce({ ok: false, status: 429, headers: new Headers({ "Retry-After": "5" }), json: async () => ({}) })
				.mockResolvedValue(running());
			vi.stubGlobal("fetch", fetchMock);
			renderPanel("ses-backoff");

			await screen.findByText("Couldn’t check the cloud desktop (503).");
			await advance(1_000);
			await screen.findByText("Couldn’t check the cloud desktop (429).");
			await advance(2_000);
			expect(fetchMock).toHaveBeenCalledTimes(2);
			await advance(3_000);
			await screen.findByTestId("cloud-desktop-canvas");
			cleanup();

			for (const status of [401, 403, 404]) {
				const refused = vi.fn().mockResolvedValue({ ok: false, status, json: async () => ({}) });
				vi.stubGlobal("fetch", refused);
				renderPanel(`ses-refused-${status}`);
				await screen.findByText(`Couldn’t check the cloud desktop (${status}).`);
				await advance(RETRY_MAX_MS * 2);
				expect(refused).toHaveBeenCalledTimes(1);
				cleanup();
			}
		});

		it("drops a silent stream instead of showing it Live and Controlling, then reconnects", async () => {
			vi.useFakeTimers({ shouldAdvanceTime: true });
			vi.stubGlobal("fetch", vi.fn().mockResolvedValue(running()));
			await holdControl("ses-dead-link");
			expect(screen.getByTestId("cloud-desktop-status")).toHaveTextContent("Controlling");

			await advance(DEAD_LINK_MS + 1_000);

			expect(screen.queryByTestId("cloud-desktop-canvas")).not.toBeInTheDocument();
			expect(screen.getByTestId("cloud-desktop-status")).not.toHaveTextContent("Controlling");
			expect(FakeWebSocket.instances[0]!.readyState).toBe(3);
			await advance(1_000);
			await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
		});

		it("stops probing and closes the stream once the session ends", async () => {
			vi.useFakeTimers({ shouldAdvanceTime: true });
			const fetchMock = vi.fn().mockResolvedValue(running());
			vi.stubGlobal("fetch", fetchMock);
			const panel = (ended: boolean) => (
				<TooltipProvider>
					<CloudDesktopPanel baseUrl="https://cloud.example.test" detectedRunning={!ended} ended={ended} isActive orgId="org-1" sessionId="ses-ended" />
				</TooltipProvider>
			);
			const { rerender } = render(panel(false));
			await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));

			rerender(panel(true));
			expect(await screen.findByTestId("cloud-desktop-ended")).toBeInTheDocument();
			expect(FakeWebSocket.instances[0]!.readyState).toBe(3);
			const probes = fetchMock.mock.calls.length;
			await advance(RETRY_MAX_MS * 2);
			expect(fetchMock).toHaveBeenCalledTimes(probes);
			expect(FakeWebSocket.instances).toHaveLength(1);
		});

		it("waits out a 429's Retry-After before the running signal probes again", async () => {
			vi.useFakeTimers({ shouldAdvanceTime: true });
			const fetchMock = vi.fn()
				.mockResolvedValueOnce({ ok: false, status: 429, headers: new Headers({ "Retry-After": "120" }), json: async () => ({}) })
				.mockResolvedValue(running());
			vi.stubGlobal("fetch", fetchMock);
			const panel = (detectedRunning: boolean) => (
				<TooltipProvider>
					<CloudDesktopPanel baseUrl="https://cloud.example.test" detectedRunning={detectedRunning} isActive orgId="org-1" sessionId="ses-wake-429" />
				</TooltipProvider>
			);
			const { rerender } = render(panel(false));
			await screen.findByText("Couldn’t check the cloud desktop (429).");

			rerender(panel(true));
			await advance(60_000);
			expect(fetchMock).toHaveBeenCalledTimes(1);
			await advance(60_000);
			await screen.findByTestId("cloud-desktop-canvas");
			expect(fetchMock).toHaveBeenCalledTimes(2);
		});

		it("keeps a running signal that arrives while a probe is in flight", async () => {
			vi.useFakeTimers({ shouldAdvanceTime: true });
			let answer: (value: unknown) => void = () => undefined;
			const fetchMock = vi.fn()
				.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }))
				.mockResolvedValue(running());
			vi.stubGlobal("fetch", fetchMock);
			const panel = (detectedRunning: boolean) => (
				<TooltipProvider>
					<CloudDesktopPanel baseUrl="https://cloud.example.test" detectedRunning={detectedRunning} isActive orgId="org-1" sessionId="ses-wake-inflight" />
				</TooltipProvider>
			);
			const { rerender } = render(panel(false));
			await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

			rerender(panel(true));
			await act(async () => answer(cpError(409, "SESSION_PAUSED", "The session is paused.")));
			await advance(0);
			await screen.findByTestId("cloud-desktop-canvas");
			expect(fetchMock).toHaveBeenCalledTimes(2);
		});

		it("disables Start for someone the control plane says can't start the desktop", async () => {
			vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ running: false, available: true, canStart: false }) }));
			renderPanel("ses-viewer");

			expect(await screen.findByTestId("cloud-desktop-start-btn")).toBeDisabled();
			expect(screen.getByText("Only people who can edit this session can start its cloud desktop.")).toBeInTheDocument();
		});
	});
});

describe("SignInScreen", () => {
	const sent = (ws: FakeWebSocket, ...types: string[]) => ws.sent.map((raw) => JSON.parse(raw) as Record<string, unknown>).filter((message) => types.includes(String(message.type)));
	const take = { type: "control", action: "take" };
	const says = (ws: FakeWebSocket, message: Record<string, unknown>) => act(() => ws.onmessage?.({ data: JSON.stringify(message) }));

	beforeEach(() => {
		FakeWebSocket.instances = [];
		vi.useFakeTimers({ shouldAdvanceTime: true });
		vi.stubGlobal("WebSocket", FakeWebSocket as unknown as typeof WebSocket);
		vi.spyOn(aoBridge.cloudCp, "desktopEndpoint").mockResolvedValue({ httpUrl: "http://127.0.0.1:1/k", wsUrl: "ws://127.0.0.1:1/k/ws/desktop", signInWsUrl: "ws://127.0.0.1:1/k/ws/sign-ins/" });
	});
	afterEach(() => {
		cleanup();
		vi.useRealTimers();
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	const open = async () => {
		render(<SignInScreen baseUrl="https://cloud.test" orgId="org-1" sessionId="s-1" signInId="in-1" hintId="hint" onLeave={() => {}} onPage={() => {}} onShown={() => {}} />);
		await waitFor(() => expect(FakeWebSocket.instances[0]?.sent).toContain(JSON.stringify(take)));
		const ws = FakeWebSocket.instances[0]!;
		says(ws, { type: "state", holding: true });
		ws.sent = [];
		return { ws, keys: screen.getByTestId("sign-in-keys") as HTMLTextAreaElement };
	};

	it("takes control again before what the person does next, after the machine took it back", async () => {
		const { ws, keys } = await open();
		fireEvent.keyDown(keys, { key: "a", code: "KeyA" });
		expect(sent(ws, "control", "paste")).toEqual([{ type: "paste", text: "a" }]);
		says(ws, { type: "state", holding: false });
		ws.sent = [];
		fireEvent.keyDown(keys, { key: "b", code: "KeyB" });
		expect(sent(ws, "control", "paste")).toEqual([take, { type: "paste", text: "b" }]);

		says(ws, { type: "error", code: "CONTROL_BUSY" });
		ws.sent = [];
		await act(() => vi.advanceTimersByTimeAsync(1_000));
		expect(sent(ws, "control")).toEqual([take]);
	});

	it("takes control again after a long pause the machine has said nothing about", async () => {
		const { ws, keys } = await open();
		fireEvent.keyDown(keys, { key: "a", code: "KeyA" });
		for (let second = 0; second < 125; second += 5) {
			await act(() => vi.advanceTimersByTimeAsync(5_000));
			says(ws, { type: "pong" });
		}
		ws.sent = [];
		fireEvent.keyDown(keys, { key: "b", code: "KeyB" });
		expect(sent(ws, "control", "paste")).toEqual([take, { type: "paste", text: "b" }]);
	});

	it("sends an accent key and its letter as the one character they make, and keeps none of it", async () => {
		const { ws, keys } = await open();
		expect(fireEvent.keyDown(keys, { key: "Dead", code: "BracketLeft" })).toBe(true);
		expect(fireEvent.keyDown(keys, { key: "e", code: "KeyE" })).toBe(true);
		fireEvent.input(keys, { target: { value: "é" } });
		expect(sent(ws, "key", "paste")).toEqual([{ type: "paste", text: "é" }]);
		expect(keys.value).toBe("");
		expect(fireEvent.keyDown(keys, { key: "e", code: "KeyE" })).toBe(false);
	});

	it("leaves a dead connection and waits longer after each failure", async () => {
		const { ws } = await open();
		await act(() => vi.advanceTimersByTimeAsync(DEAD_LINK_MS + 2_500));
		expect(ws.readyState).toBe(3);
		await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
		act(() => FakeWebSocket.instances[1]!.onclose?.());
		await act(() => vi.advanceTimersByTimeAsync(1_500));
		expect(FakeWebSocket.instances).toHaveLength(2);
		await act(() => vi.advanceTimersByTimeAsync(1_000));
		expect(FakeWebSocket.instances).toHaveLength(3);
	});
});
