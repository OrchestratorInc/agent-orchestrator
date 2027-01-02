import { act, fireEvent, render as baseRender, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement, useState, type ReactElement, type ReactNode } from "react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useArtifactCommentQueue } from "../../hooks/useArtifactCommentQueue";
import { forgetMediaPlayback } from "../../lib/media-playback";
import { imageCommentAnchor, videoCommentAnchor } from "../../../shared/artifact-comments";
import { artifactCommentsKey, useArtifactCommentsStore } from "../../stores/artifact-comments-store";
import { TooltipProvider } from "../ui/tooltip";
import { LocalArtifactMediaComments } from "./LocalArtifactMediaComments";

const testQueryClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });
function QueryWrapper({ children }: { children: ReactNode }) {
	const [client] = useState(testQueryClient);
	return createElement(QueryClientProvider, { client }, children);
}
const render = ((ui: ReactElement, options?: Parameters<typeof baseRender>[1]) => baseRender(ui, { wrapper: QueryWrapper, ...options })) as typeof baseRender;


const KEY = artifactCommentsKey("sess-1", "shot.png");
const sendMessage = vi.fn<(message: string) => Promise<void>>();

function View({ version }: { version?: string }) {
	const queue = useArtifactCommentQueue({ artifact: { version }, name: "shot.png", path: "shot.png", sendMessage, sessionId: "sess-1" });
	return <LocalArtifactMediaComments kind="image" queue={queue} src="https://files.test/shot.png" title="shot.png" />;
}

/** A 200×100 picture in a 400×400 element: drawn 400×200, 100 px down. */
function stubSizes() {
	vi.spyOn(HTMLImageElement.prototype, "naturalWidth", "get").mockReturnValue(200);
	vi.spyOn(HTMLImageElement.prototype, "naturalHeight", "get").mockReturnValue(100);
	vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(400);
	vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(400);
	vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
		const rect = (left: number, top: number, width: number, height: number) => ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON() {} }) as DOMRect;
		if (this.dataset.testid === "artifact-comments-media-overlay") return rect(0, 100, 400, 200);
		return rect(0, 0, 0, 0);
	});
}

const click = (clientX = 100) => {
	const overlay = screen.getByTestId("artifact-comments-media-overlay");
	fireEvent.pointerDown(overlay, { button: 0, clientX, clientY: 150 });
	fireEvent.pointerUp(overlay, { button: 0, clientX, clientY: 150 });
};

beforeEach(() => {
	vi.restoreAllMocks();
	sendMessage.mockReset().mockResolvedValue(undefined);
	forgetMediaPlayback();
	stubSizes();
});
afterEach(() => {
	vi.restoreAllMocks();
	useArtifactCommentsStore.setState({ pending: {}, sending: [], pickingFor: null, shown: null });
});

describe("LocalArtifactMediaComments", () => {
	it("opens a comment on a click only in comment mode, sends it in chat, and Esc leaves comment mode", async () => {
		render(<TooltipProvider><View /></TooltipProvider>);
		const image = screen.getByRole("img");
		fireEvent.load(image);

		click();
		expect(screen.queryByTestId("artifact-note-box")).not.toBeInTheDocument();

		act(() => useArtifactCommentsStore.getState().setPicking(KEY));
		click();
		await userEvent.type(await screen.findByRole("textbox"), "Crop this");
		await userEvent.click(screen.getByRole("button", { name: "Send to the agent" }));
		await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1));
		expect(sendMessage.mock.calls[0]![0]).toContain("Crop this");
		expect(useArtifactCommentsStore.getState().pending[KEY]?.threads?.map((thread) => thread.place)).toMatchObject([{ kind: "media", anchor: { kind: "image" } }]);
		expect(screen.queryByTestId("artifact-note-box")).not.toBeInTheDocument();

		// Claimed, so full screen around it stays open.
		expect(fireEvent.keyDown(document.body, { key: "Escape" })).toBe(false);
		expect(useArtifactCommentsStore.getState().pickingFor).toBeNull();
	});

	it("keeps a written comment where it is when another spot is clicked", async () => {
		render(<TooltipProvider><View /></TooltipProvider>);
		fireEvent.load(screen.getByRole("img"));
		act(() => useArtifactCommentsStore.getState().setPicking(KEY));
		click();
		await userEvent.type(await screen.findByRole("textbox"), "Crop this");
		click(300);
		expect(screen.getByRole("textbox")).toHaveValue("Crop this");
		await userEvent.type(screen.getByRole("textbox"), "{Enter}");
		const [thread] = useArtifactCommentsStore.getState().pending[KEY]!.threads!;
		expect(thread).toMatchObject({ comments: [{ body: "Crop this" }], place: { anchor: { region: { x: 0.25 } } } });
	});

	it("brings a half-typed comment back with the image, and after Escape at the next pick, until it is added", async () => {
		const open = () => {
			const view = render(<TooltipProvider><View /></TooltipProvider>);
			fireEvent.load(screen.getByRole("img"));
			return view;
		};
		const first = open();
		act(() => useArtifactCommentsStore.getState().setPicking(KEY));
		click();
		await userEvent.type(await screen.findByRole("textbox"), "Crop this");
		first.unmount();

		const second = open();
		expect(screen.getByRole("textbox")).toHaveValue("Crop this");
		fireEvent.keyDown(screen.getByRole("textbox"), { key: "Escape" });
		expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
		click(300);
		expect(screen.getByRole("textbox")).toHaveValue("Crop this");
		await userEvent.type(screen.getByRole("textbox"), "{Enter}");
		expect(useArtifactCommentsStore.getState().pending[KEY]?.threads?.map((thread) => thread.comments[0]!.body)).toEqual(["Crop this"]);
		second.unmount();

		open();
		expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
	});

	it("marks a comment brought back after the image changed with the version it was written on", async () => {
		const first = render(<TooltipProvider><View version="v1" /></TooltipProvider>);
		fireEvent.load(screen.getByRole("img"));
		act(() => useArtifactCommentsStore.getState().setPicking(KEY));
		click();
		await userEvent.type(await screen.findByRole("textbox"), "Crop this");
		first.unmount();
		render(<TooltipProvider><View version="v2" /></TooltipProvider>);
		await userEvent.type(screen.getByRole("textbox"), "{Enter}");
		expect(useArtifactCommentsStore.getState().pending[KEY]?.threads?.map((thread) => thread.stamp)).toEqual(["v1"]);
	});

	it("adds no note on a point of the image without a comment", async () => {
		render(<TooltipProvider><View /></TooltipProvider>);
		fireEvent.load(screen.getByRole("img"));
		act(() => useArtifactCommentsStore.getState().setPicking(KEY));
		click();
		await userEvent.type(await screen.findByRole("textbox"), "{Enter}");
		expect(screen.getByRole("button", { name: "Add comment to the file" })).toBeDisabled();
		expect(useArtifactCommentsStore.getState().pending[KEY]).toBeUndefined();
	});

	it("opens a pinned thread from its pin state, and closes its pin with the thread once its one comment is deleted", async () => {
		const owner = { sessionId: "sess-1", path: "shot.png", name: "shot.png" };
		const id = useArtifactCommentsStore.getState().addThread(KEY, owner, { place: { kind: "media", anchor: imageCommentAnchor({ x: 0.2, y: 0.2, w: 0.2, h: 0.2 }) }, body: "Crop this" })!;
		render(<TooltipProvider><View /></TooltipProvider>);
		fireEvent.load(screen.getByRole("img"));
		act(() => useArtifactCommentsStore.getState().setShown({ key: KEY, id }));

		const card = await screen.findByTestId("local-thread-card");
		expect(within(card).getByText("Crop this")).toBeInTheDocument();
		await userEvent.click(within(card).getByRole("button", { name: "Comment actions" }));
		await userEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
		await userEvent.click(await screen.findByRole("button", { name: "Delete" }));
		await waitFor(() => expect(useArtifactCommentsStore.getState().pending[KEY]).toBeUndefined());
	});

	it("numbers each thread's pin, and names it so", async () => {
		const owner = { sessionId: "sess-1", path: "shot.png", name: "shot.png" };
		useArtifactCommentsStore.getState().addThread(KEY, owner, { place: { kind: "media", anchor: imageCommentAnchor({ x: 0.1, y: 0.1, w: 0, h: 0 }) }, body: "One" });
		useArtifactCommentsStore.getState().addThread(KEY, owner, { place: { kind: "media", anchor: imageCommentAnchor({ x: 0.6, y: 0.6, w: 0, h: 0 }) }, body: "Two" });
		render(<TooltipProvider><View /></TooltipProvider>);
		fireEvent.load(screen.getByRole("img"));
		expect(await screen.findByRole("button", { name: "Annotation 1" })).toHaveTextContent("1");
		expect(screen.getByRole("button", { name: "Annotation 2" })).toHaveTextContent("2");
		// A pin opens its thread, and closes it when clicked again.
		await userEvent.click(screen.getByRole("button", { name: "Annotation 1" }));
		expect(within(await screen.findByTestId("local-thread-card")).getByText("One")).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Annotation 1" }));
		await waitFor(() => expect(screen.queryByTestId("local-thread-card")).not.toBeInTheDocument());
	});

	it("opens each thread on the same point in turn from its one pin, marked with a +", async () => {
		const owner = { sessionId: "sess-1", path: "shot.png", name: "shot.png" };
		const anchor = imageCommentAnchor({ x: 0.3, y: 0.3, w: 0, h: 0 });
		useArtifactCommentsStore.getState().addThread(KEY, owner, { place: { kind: "media", anchor }, body: "First" });
		useArtifactCommentsStore.getState().addThread(KEY, owner, { place: { kind: "media", anchor }, body: "Second" });
		render(<TooltipProvider><View /></TooltipProvider>);
		fireEvent.load(screen.getByRole("img"));
		const pin = await screen.findByRole("button", { name: "Annotation 1+" });
		expect(pin).toHaveTextContent("1+");
		await userEvent.click(pin);
		expect(within(await screen.findByTestId("local-thread-card")).getByText("First")).toBeInTheDocument();
		await userEvent.click(pin);
		expect(within(await screen.findByTestId("local-thread-card")).getByText("Second")).toBeInTheDocument();
		await userEvent.click(pin);
		await waitFor(() => expect(screen.queryByTestId("local-thread-card")).not.toBeInTheDocument());
	});

	it("opens a video thread from its timeline marker, and closes it when the marker is pressed again", async () => {
		vi.spyOn(HTMLMediaElement.prototype, "readyState", "get").mockReturnValue(1);
		vi.spyOn(HTMLMediaElement.prototype, "duration", "get").mockReturnValue(20);
		vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
		vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
		const key = artifactCommentsKey("sess-1", "clip.mp4");
		useArtifactCommentsStore.getState().addThread(key, { sessionId: "sess-1", path: "clip.mp4", name: "clip.mp4" }, { place: { kind: "media", anchor: videoCommentAnchor(9) }, body: "Keep yours" });
		render(<TooltipProvider><VideoView /></TooltipProvider>);
		act(() => { document.querySelector("video")!.dispatchEvent(new Event("loadedmetadata")); });

		const marker = await screen.findByTestId("artifact-comments-timeline-point");
		await userEvent.click(marker);
		expect(within(await screen.findByTestId("local-thread-card")).getByText("Keep yours")).toBeInTheDocument();
		await userEvent.click(marker);
		await waitFor(() => expect(screen.queryByTestId("local-thread-card")).not.toBeInTheDocument());
	});

	it("numbers a marker shared by notes made out of time order by its lowest note, which it opens first", async () => {
		vi.spyOn(HTMLMediaElement.prototype, "readyState", "get").mockReturnValue(1);
		vi.spyOn(HTMLMediaElement.prototype, "duration", "get").mockReturnValue(20);
		vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
		vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
		const key = artifactCommentsKey("sess-1", "clip.mp4");
		const owner = { sessionId: "sess-1", path: "clip.mp4", name: "clip.mp4" };
		useArtifactCommentsStore.getState().addThread(key, owner, { place: { kind: "media", anchor: videoCommentAnchor(9.1) }, body: "Later moment" });
		useArtifactCommentsStore.getState().addThread(key, owner, { place: { kind: "media", anchor: videoCommentAnchor(9) }, body: "Earlier moment" });
		render(<TooltipProvider><VideoView /></TooltipProvider>);
		act(() => { document.querySelector("video")!.dispatchEvent(new Event("loadedmetadata")); });

		const marker = await screen.findByTestId("artifact-comments-timeline-point");
		expect(marker).toHaveTextContent("1+");
		await userEvent.click(marker);
		expect(within(await screen.findByTestId("local-thread-card")).getByText("Later moment")).toBeInTheDocument();
	});

	it("leaves playback alone when pressing a single-note badge again to close it", async () => {
		const { state, pause } = stubVideoPlayback(100);
		const key = artifactCommentsKey("sess-1", "clip.mp4");
		useArtifactCommentsStore.getState().addThread(key, { sessionId: "sess-1", path: "clip.mp4", name: "clip.mp4" }, { place: { kind: "media", anchor: videoCommentAnchor(12.5) }, body: "Check frame" });
		render(<TooltipProvider><VideoView /></TooltipProvider>);
		const video = document.querySelector("video")!;
		act(() => { video.dispatchEvent(new Event("loadedmetadata")); });

		const badge = await screen.findByTestId("artifact-comments-timeline-point");
		await userEvent.click(badge);
		expect(within(await screen.findByTestId("local-thread-card")).getByText("Check frame")).toBeInTheDocument();
		expect(pause).toHaveBeenCalled();
		expect(video.currentTime).toBe(12.5);

		pause.mockClear();
		state.paused = false;
		video.currentTime = 48;
		fireEvent.timeUpdate(video);

		await userEvent.click(badge);
		await waitFor(() => expect(screen.queryByTestId("local-thread-card")).not.toBeInTheDocument());
		expect(pause).not.toHaveBeenCalled();
		expect(state.paused).toBe(false);
		expect(video.currentTime).toBe(48);
	});

	it("seeks to each note's own timestamp when stepping through a shared badge, and leaves playback alone when closing", async () => {
		const { state, pause } = stubVideoPlayback(600);
		const key = artifactCommentsKey("sess-1", "clip.mp4");
		const owner = { sessionId: "sess-1", path: "clip.mp4", name: "clip.mp4" };
		useArtifactCommentsStore.getState().addThread(key, owner, { place: { kind: "media", anchor: videoCommentAnchor(120) }, body: "First" });
		useArtifactCommentsStore.getState().addThread(key, owner, { place: { kind: "media", anchor: videoCommentAnchor(125) }, body: "Second" });
		useArtifactCommentsStore.getState().addThread(key, owner, { place: { kind: "media", anchor: videoCommentAnchor(125) }, body: "Third" });
		render(<TooltipProvider><VideoView /></TooltipProvider>);
		const video = document.querySelector("video")!;
		act(() => { video.dispatchEvent(new Event("loadedmetadata")); });

		const badge = await screen.findByTestId("artifact-comments-timeline-point");
		await userEvent.click(badge);
		expect(within(await screen.findByTestId("local-thread-card")).getByText("First")).toBeInTheDocument();
		expect(video.currentTime).toBe(120);

		await userEvent.click(badge);
		expect(within(await screen.findByTestId("local-thread-card")).getByText("Second")).toBeInTheDocument();
		expect(video.currentTime).toBe(125);

		pause.mockClear();
		state.paused = false;
		video.currentTime = 200;
		fireEvent.timeUpdate(video);

		await userEvent.click(badge);
		expect(within(await screen.findByTestId("local-thread-card")).getByText("Third")).toBeInTheDocument();
		expect(pause).toHaveBeenCalled();
		expect(video.currentTime).toBe(125);

		pause.mockClear();
		state.paused = false;
		video.currentTime = 250;
		fireEvent.timeUpdate(video);

		await userEvent.click(badge);
		await waitFor(() => expect(screen.queryByTestId("local-thread-card")).not.toBeInTheDocument());
		expect(pause).not.toHaveBeenCalled();
		expect(state.paused).toBe(false);
		expect(video.currentTime).toBe(250);
	});
});

function stubVideoPlayback(duration: number) {
	const state = { currentTime: 0, paused: true };
	vi.spyOn(HTMLMediaElement.prototype, "readyState", "get").mockReturnValue(4);
	vi.spyOn(HTMLMediaElement.prototype, "duration", "get").mockReturnValue(duration);
	vi.spyOn(HTMLMediaElement.prototype, "currentTime", "get").mockImplementation(() => state.currentTime);
	vi.spyOn(HTMLMediaElement.prototype, "currentTime", "set").mockImplementation((value) => {
		state.currentTime = value;
	});
	vi.spyOn(HTMLMediaElement.prototype, "paused", "get").mockImplementation(() => state.paused);
	const pause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {
		state.paused = true;
	});
	vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(async () => {
		state.paused = false;
	});
	return { state, pause };
}

function VideoView() {
	const queue = useArtifactCommentQueue({ name: "clip.mp4", path: "clip.mp4", sessionId: "sess-1" });
	return <LocalArtifactMediaComments kind="video" queue={queue} src="https://files.test/clip.mp4" title="clip.mp4" />;
}
