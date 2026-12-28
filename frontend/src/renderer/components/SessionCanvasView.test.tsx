import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { CanvasFrame, SessionCanvas } from "../hooks/useSessionCanvas";
import { apiClient } from "../lib/api-client";
import { useUiStore } from "../stores/ui-store";
import { SessionCanvasView } from "./SessionCanvasView";
import { TooltipProvider } from "./ui/tooltip";

const addCanvasCommentMock = vi.fn();
const storeCanvasMock = vi.fn();

vi.mock("../hooks/useSessionCanvas", () => ({
	addCanvasComment: (...args: unknown[]) => addCanvasCommentMock(...args),
	canvasFrameUrl: (sessionId: string, frameId: string) => `/api/v1/sessions/${sessionId}/canvas/frames/${frameId}`,
	readCanvasFramePage: vi.fn().mockResolvedValue("<html><body><h1>Hello</h1></body></html>"),
	readCanvasFrameSource: vi.fn().mockResolvedValue("<html><body><h1>Hello</h1></body></html>"),
	resolveCanvasComments: vi.fn(),
	saveCanvasFrameHtml: vi.fn(),
	storeCanvas: (...args: unknown[]) => storeCanvasMock(...args),
}));

vi.mock("../hooks/usePendingCanvasDraws", () => ({
	usePendingCanvasDraws: () => ({ pendingFrames: [], editingFrameIds: new Set<string>() }),
}));

function makeFrame(id = "frame-1"): CanvasFrame {
	return {
		id,
		title: "Home",
		x: 0,
		y: 0,
		width: 400,
		height: 300,
		revision: 1,
		updatedAt: "2026-12-01T00:00:00Z",
	} as CanvasFrame;
}

function makeCanvas(frames: CanvasFrame[] = [makeFrame()]): SessionCanvas {
	return { frames, comments: [], revision: 1 };
}

function renderCanvas(sessionId: string, options?: { hostId?: string; canvas?: SessionCanvas }) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return render(
		<QueryClientProvider client={client}>
			<TooltipProvider>
				<SessionCanvasView
					canvas={options?.canvas ?? makeCanvas()}
					hostId={options?.hostId}
					sessionId={sessionId}
				/>
			</TooltipProvider>
		</QueryClientProvider>,
	);
}

async function openDraftOnFrame() {
	const frame = document.querySelector("[data-canvas-frame='frame-1']") as HTMLElement;
	expect(frame).toBeTruthy();
	await userEvent.click(screen.getByRole("button", { name: "Annotate" }));
	const board = screen.getByRole("application", { name: "Design canvas" });
	fireEvent.pointerDown(frame, { button: 0, clientX: 50, clientY: 50, pointerId: 1 });
	fireEvent.pointerUp(board, { button: 0, clientX: 50, clientY: 50, pointerId: 1 });
	return screen.findByRole("textbox");
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

describe("SessionCanvasView comment draft persistence", () => {
	beforeEach(() => {
		addCanvasCommentMock.mockReset();
		storeCanvasMock.mockReset();
		useUiStore.setState({ globalToast: null });
		Object.defineProperty(ShadowRoot.prototype, "elementsFromPoint", {
			configurable: true,
			value: () => [],
		});
	});

	it("restores a typed draft when switching away and returning, isolated by session and host", async () => {
		const view = renderCanvas("canvas-sess-1");
		const textarea = await openDraftOnFrame();
		await userEvent.type(textarea, "Tighten the header spacing");
		view.unmount();

		const otherSession = renderCanvas("canvas-sess-2");
		expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
		otherSession.unmount();

		const otherHost = renderCanvas("canvas-sess-1", { hostId: "remote-1" });
		expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
		otherHost.unmount();

		renderCanvas("canvas-sess-1");
		const restored = screen.getByRole("textbox");
		expect(restored).toHaveValue("Tighten the header spacing");
		expect(restored).not.toHaveFocus();
	});

	it("keeps a pending POST locked across session switches and leaves the text for retry on failure", async () => {
		const firstAttempt = deferred<SessionCanvas>();
		addCanvasCommentMock.mockReturnValueOnce(firstAttempt.promise);

		const view = renderCanvas("canvas-sess-pending");
		const textarea = await openDraftOnFrame();
		await userEvent.type(textarea, "Fix button contrast");
		await userEvent.click(screen.getByRole("button", { name: "Post" }));
		expect(addCanvasCommentMock).toHaveBeenCalledTimes(1);
		view.unmount();

		const reopened = renderCanvas("canvas-sess-pending");
		const restoredInput = screen.getByRole("textbox");
		expect(restoredInput).toHaveValue("Fix button contrast");
		expect(restoredInput).toBeDisabled();
		const postButton = screen.getByRole("button", { name: "Post" });
		expect(postButton).toBeDisabled();
		fireEvent.keyDown(restoredInput, { key: "Enter" });
		expect(addCanvasCommentMock).toHaveBeenCalledTimes(1);

		await act(async () => {
			firstAttempt.reject(new Error("Network error"));
			await firstAttempt.promise.catch(() => {});
		});

		expect(screen.getByRole("textbox")).toHaveValue("Fix button contrast");
		expect(screen.getByRole("textbox")).not.toBeDisabled();
		expect(screen.getByRole("button", { name: "Post" })).not.toBeDisabled();
		expect(useUiStore.getState().globalToast?.tone).toBe("error");

		const nextCanvas: SessionCanvas = { frames: [makeFrame()], comments: [{ id: "c1", frameId: "frame-1", x: 0, y: 0, text: "Fix button contrast", createdAt: "2026-12-01T00:00:00Z" }], revision: 2 };
		addCanvasCommentMock.mockResolvedValueOnce(nextCanvas);
		await userEvent.click(screen.getByRole("button", { name: "Post" }));

		await waitFor(() => expect(screen.queryByRole("textbox")).not.toBeInTheDocument());
		expect(storeCanvasMock).toHaveBeenCalledWith(expect.anything(), "canvas-sess-pending", nextCanvas);
		reopened.unmount();
	});

	it("unlocks a send that never answers, and a retry never posts a comment that was saved", async () => {
		const { addCanvasComment } = await vi.importActual<typeof import("../hooks/useSessionCanvas")>("../hooks/useSessionCanvas");
		addCanvasCommentMock.mockImplementation(addCanvasComment);
		const deadline = new AbortController();
		const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
		let saved = makeCanvas();
		const post = vi.spyOn(apiClient, "POST").mockImplementation(((_path: string, init: { body: { frameId: string; x: number; y: number; text: string }; signal: AbortSignal }) =>
			new Promise((_resolve, reject) => {
				saved = { ...makeCanvas(), comments: [{ id: "c2", createdAt: "2026-12-01T00:00:00Z", ...init.body }], revision: 2 };
				init.signal.addEventListener("abort", () => reject(init.signal.reason));
			})) as never);
		const get = vi.spyOn(apiClient, "GET").mockImplementation((async () => ({ data: saved })) as never);
		onTestFinished(() => [timeout, post, get].forEach((spy) => spy.mockRestore()));

		const view = renderCanvas("canvas-sess-hung");
		await userEvent.type(await openDraftOnFrame(), "Fix the footer");
		await userEvent.click(screen.getByRole("button", { name: "Post" }));
		expect(screen.getByRole("textbox")).toBeDisabled();
		view.unmount();

		await act(async () => deadline.abort(new DOMException("signal timed out", "TimeoutError")));

		renderCanvas("canvas-sess-hung");
		await waitFor(() => expect(screen.getByRole("textbox")).toBeEnabled());
		expect(screen.getByRole("textbox")).toHaveValue("Fix the footer");
		await userEvent.click(screen.getByRole("button", { name: "Post" }));

		await waitFor(() => expect(screen.queryByRole("textbox")).not.toBeInTheDocument());
		expect(get).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/canvas", expect.anything());
		expect(post).toHaveBeenCalledTimes(1);
		expect(storeCanvasMock).toHaveBeenCalledWith(expect.anything(), "canvas-sess-hung", saved);
	});

	it("clears the draft when a delayed POST succeeds while away", async () => {
		const attempt = deferred<SessionCanvas>();
		addCanvasCommentMock.mockReturnValueOnce(attempt.promise);

		const view = renderCanvas("canvas-sess-success-away");
		const textarea = await openDraftOnFrame();
		await userEvent.type(textarea, "Align cards");
		await userEvent.click(screen.getByRole("button", { name: "Post" }));
		view.unmount();

		await act(async () => {
			attempt.resolve(makeCanvas());
			await attempt.promise;
		});

		renderCanvas("canvas-sess-success-away");
		expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
		expect(storeCanvasMock).toHaveBeenCalled();
	});

	it("clears the draft on cancel or when its frame is removed, and does not resurrect after a failed POST", async () => {
		const attempt = deferred<SessionCanvas>();
		addCanvasCommentMock.mockReturnValueOnce(attempt.promise);

		const view = renderCanvas("canvas-sess-cancel");
		const textarea = await openDraftOnFrame();
		await userEvent.type(textarea, "Drop this note");
		await userEvent.click(screen.getByRole("button", { name: "Post" }));
		await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
		expect(screen.queryByRole("textbox")).not.toBeInTheDocument();

		await act(async () => {
			attempt.reject(new Error("Boom"));
			await attempt.promise.catch(() => {});
		});
		expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
		view.unmount();

		const frameView = renderCanvas("canvas-sess-frame-gone");
		const frameInput = await openDraftOnFrame();
		await userEvent.type(frameInput, "Will lose frame");
		frameView.unmount();

		const withoutFrame = renderCanvas("canvas-sess-frame-gone", { canvas: makeCanvas([makeFrame("frame-2")]) });
		expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
		withoutFrame.unmount();

		renderCanvas("canvas-sess-frame-gone", { canvas: makeCanvas([makeFrame("frame-1")]) });
		expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
	});
});
