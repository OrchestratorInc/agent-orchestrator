import { act, fireEvent, render as baseRender, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement, useState, type ReactElement, type ReactNode } from "react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useArtifactCommentQueue, type ArtifactCommentQueue } from "../../hooks/useArtifactCommentQueue";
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

function View() {
	const queue = useArtifactCommentQueue({ name: "shot.png", path: "shot.png", sendMessage, sessionId: "sess-1" });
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

const click = () => {
	const overlay = screen.getByTestId("artifact-comments-media-overlay");
	fireEvent.pointerDown(overlay, { button: 0, clientX: 100, clientY: 150 });
	fireEvent.pointerUp(overlay, { button: 0, clientX: 100, clientY: 150 });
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

	it("adds a note on a point of the image with no comment, as a chat annotation can be the part alone", async () => {
		render(<TooltipProvider><View /></TooltipProvider>);
		fireEvent.load(screen.getByRole("img"));
		act(() => useArtifactCommentsStore.getState().setPicking(KEY));
		click();
		await userEvent.click(await screen.findByRole("button", { name: "Add comment to the file" }));
		expect(useArtifactCommentsStore.getState().pending[KEY]?.threads?.map((thread) => thread.comments.map((comment) => comment.body))).toEqual([[""]]);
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

	it("indexes the full mixed queue and rebuilds the shared marker after resolving or removing notes", async () => {
		vi.spyOn(HTMLMediaElement.prototype, "readyState", "get").mockReturnValue(1);
		vi.spyOn(HTMLMediaElement.prototype, "duration", "get").mockReturnValue(20);
		vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
		vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
		const key = artifactCommentsKey("sess-1", "clip.mp4");
		const owner = { sessionId: "sess-1", path: "clip.mp4", name: "clip.mp4" };
		const anchor = videoCommentAnchor(9);
		const fileId = useArtifactCommentsStore.getState().addThread(key, owner, { place: { kind: "file" }, body: "File note" })!;
		const firstId = useArtifactCommentsStore.getState().addThread(key, owner, { place: { kind: "media", anchor }, body: "First" })!;
		const otherId = useArtifactCommentsStore.getState().addThread(key, owner, { place: { kind: "file" }, body: "Another file note" })!;
		const secondId = useArtifactCommentsStore.getState().addThread(key, owner, { place: { kind: "media", anchor }, body: "Second" })!;
		render(<TooltipProvider><VideoView /></TooltipProvider>);
		act(() => { document.querySelector("video")!.dispatchEvent(new Event("loadedmetadata")); });

		const marker = await screen.findByRole("button", { name: "Annotation 2+" });
		await userEvent.click(marker);
		expect(within(await screen.findByTestId("local-thread-card")).getByText("First")).toBeInTheDocument();
		await userEvent.click(marker);
		expect(within(await screen.findByTestId("local-thread-card")).getByText("Second")).toBeInTheDocument();
		await userEvent.click(marker);
		await waitFor(() => expect(screen.queryByTestId("local-thread-card")).not.toBeInTheDocument());

		act(() => useArtifactCommentsStore.getState().setThreadResolved(key, firstId, true));
		await waitFor(() => expect(screen.getByRole("button", { name: "Annotation 3" })).toHaveTextContent("3"));
		let addedId = "";
		act(() => { addedId = useArtifactCommentsStore.getState().addThread(key, owner, { place: { kind: "media", anchor }, body: "Third" })!; });
		await waitFor(() => expect(screen.getByRole("button", { name: "Annotation 3+" })).toHaveTextContent("3+"));
		act(() => useArtifactCommentsStore.getState().deleteThread(key, secondId));
		await waitFor(() => expect(screen.getByRole("button", { name: "Annotation 3" })).toHaveTextContent("3"));
		act(() => useArtifactCommentsStore.getState().deleteThread(key, addedId));
		await waitFor(() => expect(screen.queryByRole("button", { name: "Annotation 3" })).not.toBeInTheDocument());
		expect(useArtifactCommentsStore.getState().pending[key]?.threads?.some((thread) => thread.id === fileId || thread.id === otherId)).toBe(true);
	});

	it("numbers a shared anchor across the published-then-local queue without counting file notes as anchors", async () => {
		vi.spyOn(HTMLMediaElement.prototype, "readyState", "get").mockReturnValue(1);
		vi.spyOn(HTMLMediaElement.prototype, "duration", "get").mockReturnValue(20);
		vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
		vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
		const anchor = videoCommentAnchor(9);
		const comments: ArtifactCommentQueue["comments"] = [
			{ id: "published-file", place: { kind: "file" }, feedback: "Published file note", createdAt: "2026-01-01T00:00:00.000Z" },
			{ id: "published-media", place: { kind: "media", anchor }, feedback: "Published marker", createdAt: "2026-01-02T00:00:00.000Z" },
			{ id: "local-file", place: { kind: "file" }, feedback: "Local file note", createdAt: "2026-01-03T00:00:00.000Z" },
			{ id: "local-media", place: { kind: "media", anchor }, feedback: "Local marker", createdAt: "2026-01-04T00:00:00.000Z" },
		];
		const queue = { key: artifactCommentsKey("sess-1", "clip.mp4"), canSend: true, comments, addAt: vi.fn(), noFeedback: false } as ArtifactCommentQueue;
		render(<TooltipProvider><LocalArtifactMediaComments kind="video" queue={queue} src="https://files.test/clip.mp4" title="clip.mp4" /></TooltipProvider>);
		act(() => { document.querySelector("video")!.dispatchEvent(new Event("loadedmetadata")); });
		expect(await screen.findByRole("button", { name: "Annotation 2+" })).toHaveTextContent("2+");
	});
});

function VideoView() {
	const queue = useArtifactCommentQueue({ name: "clip.mp4", path: "clip.mp4", sessionId: "sess-1" });
	return <LocalArtifactMediaComments kind="video" queue={queue} src="https://files.test/clip.mp4" title="clip.mp4" />;
}
