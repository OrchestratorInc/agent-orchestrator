import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Activity } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { artifactCommentAnchorKey, videoCommentAnchor } from "../../../shared/artifact-comments";
import { forgetMediaPlayback, mediaPlaybackKey, mediaPlayerState, rememberMediaSource, rememberMediaTime } from "../../lib/media-playback";
import { artifactCommentsKind } from "./ArtifactComments";
import { ArtifactCommentsMedia, ArtifactVideoPlayer } from "./ArtifactCommentsMedia";

function stubVideo(duration = 250) {
	const state = { time: 0, paused: true };
	// Its metadata is in: it can seek.
	vi.spyOn(HTMLMediaElement.prototype, "readyState", "get").mockReturnValue(1);
	vi.spyOn(HTMLMediaElement.prototype, "duration", "get").mockReturnValue(duration);
	vi.spyOn(HTMLMediaElement.prototype, "currentTime", "get").mockImplementation(() => state.time);
	vi.spyOn(HTMLMediaElement.prototype, "currentTime", "set").mockImplementation((value: number) => { state.time = value; });
	vi.spyOn(HTMLMediaElement.prototype, "paused", "get").mockImplementation(() => state.paused);
	vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(function (this: HTMLMediaElement) { state.paused = true; this.dispatchEvent(new Event("pause")); });
	vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (this: HTMLMediaElement) { state.paused = false; this.dispatchEvent(new Event("play")); return Promise.resolve(); });
	return state;
}

beforeEach(() => {
	vi.restoreAllMocks();
	forgetMediaPlayback();
});
afterEach(() => vi.restoreAllMocks());

describe("artifactCommentsKind", () => {
	it("follows the share host: elements, lines, images and videos; no audio, PDF or Mermaid", () => {
		expect(artifactCommentsKind("docs/guide.md")).toBe("markdown");
		expect(artifactCommentsKind("site/index.HTML")).toBe("html");
		for (const path of ["server.log", "data.csv", "config.json", "main.go", "Makefile"]) expect(artifactCommentsKind(path)).toBe("text");
		for (const path of ["shot.PNG", "logo.svg", "pic.webp"]) expect(artifactCommentsKind(path)).toBe("image");
		for (const path of ["demo.mp4", "clip.webm", "take.mov"]) expect(artifactCommentsKind(path)).toBe("video");
		for (const path of ["memo.mp3", "report.pdf", "flow.mmd"]) expect(artifactCommentsKind(path)).toBeNull();
	});
});

describe("artifact video playback, like the app's VideoPlayer", () => {
	it("the viewer's player autoplays at half volume, and stops autoplaying once the person pauses it", () => {
		const view = render(<ArtifactVideoPlayer src="https://share.test/a.mp4" title="a.mp4" />);
		const video = screen.getByLabelText<HTMLVideoElement>("a.mp4");
		expect(video).toHaveAttribute("autoplay");
		expect(video.volume).toBe(0.5);
		act(() => { video.dispatchEvent(new Event("pause")); });
		view.rerender(<ArtifactVideoPlayer src="https://share.test/a.mp4" title="a.mp4" />);
		expect(screen.getByLabelText("a.mp4")).not.toHaveAttribute("autoplay");
	});

	it("doesn't start, and pauses if playing, while its view is hidden", () => {
		const pause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
		try {
			const view = render(<ArtifactVideoPlayer active src="https://share.test/a.mp4" title="a.mp4" />);
			const video = screen.getByLabelText<HTMLVideoElement>("a.mp4");
			Object.defineProperty(video, "paused", { configurable: true, value: false });
			view.rerender(<ArtifactVideoPlayer active={false} src="https://share.test/a.mp4" title="a.mp4" />);
			expect(screen.getByLabelText("a.mp4")).toBe(video);
			expect(pause).toHaveBeenCalledTimes(1);
			expect(video).not.toHaveAttribute("autoplay");
		} finally {
			pause.mockRestore();
		}
	});

	it("comes back as the person left it when the inspector rebuilds it after another session was shown", async () => {
		const key = mediaPlaybackKey("sess-1", "a.mp4");
		const src = "https://share.test/a.mp4";
		rememberMediaSource(key, src);
		const first = render(<ArtifactVideoPlayer positionKey={key} src={src} title="a.mp4" />);
		const video = screen.getByLabelText<HTMLVideoElement>("a.mp4");
		await userEvent.click(screen.getByRole("button", { name: "Playback speed" }));
		await userEvent.click(screen.getByRole("menuitemradio", { name: "1.5×" }));
		act(() => { video.dispatchEvent(new Event("play")); });
		act(() => { video.dispatchEvent(new Event("pause")); });
		rememberMediaTime(key, 42);
		first.unmount();

		render(<ArtifactVideoPlayer positionKey={key} src={src} title="a.mp4" />);
		const again = screen.getByLabelText<HTMLVideoElement>("a.mp4");
		// Paused by the person: it stays paused, at the same moment and speed.
		expect(again).not.toHaveAttribute("autoplay");
		expect(again.playbackRate).toBe(1.5);
		expect(screen.getByRole("button", { name: "Playback speed" })).toHaveTextContent("1.5×");
		expect(screen.getByText(/^00:42 \//)).toBeInTheDocument();
	});

	it("keeps playing a video that was playing when the inspector was rebuilt", () => {
		const key = mediaPlaybackKey("sess-1", "b.mp4");
		const src = "https://share.test/b.mp4";
		rememberMediaSource(key, src);
		const first = render(<ArtifactVideoPlayer positionKey={key} src={src} title="b.mp4" />);
		act(() => { screen.getByLabelText<HTMLVideoElement>("b.mp4").dispatchEvent(new Event("play")); });
		// Switching sessions unmounts it without a pause of the person's.
		first.unmount();
		render(<ArtifactVideoPlayer positionKey={key} src={src} title="b.mp4" />);
		expect(screen.getByLabelText("b.mp4")).toHaveAttribute("autoplay");
	});

	it("keeps playing a video the person paused and then played again", () => {
		const key = mediaPlaybackKey("sess-1", "d.mp4");
		const src = "https://share.test/d.mp4";
		rememberMediaSource(key, src);
		const first = render(<ArtifactVideoPlayer positionKey={key} src={src} title="d.mp4" />);
		const video = screen.getByLabelText<HTMLVideoElement>("d.mp4");
		act(() => { video.dispatchEvent(new Event("play")); });
		act(() => { video.dispatchEvent(new Event("pause")); });
		act(() => { video.dispatchEvent(new Event("play")); });
		first.unmount();
		render(<ArtifactVideoPlayer positionKey={key} src={src} title="d.mp4" />);
		expect(screen.getByLabelText("d.mp4")).toHaveAttribute("autoplay");
	});

	it("doesn't save one file's settings under another file the same player is reused for", async () => {
		const first = mediaPlaybackKey("sess-1", "e.mp4");
		const second = mediaPlaybackKey("sess-1", "f.mp4");
		const view = render(<ArtifactVideoPlayer positionKey={first} src="https://share.test/e.mp4" title="e.mp4" />);
		await userEvent.click(screen.getByRole("button", { name: "Playback speed" }));
		await userEvent.click(screen.getByRole("menuitemradio", { name: "1.5×" }));
		expect(mediaPlayerState(first)?.speed).toBe(1.5);
		view.rerender(<ArtifactVideoPlayer positionKey={second} src="https://share.test/e.mp4" title="e.mp4" />);
		expect(mediaPlayerState(second)).toBeUndefined();
	});

	it("pauses when a hidden <Activity> keeps it, without taking that as the person's pause", () => {
		const pause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(function (this: HTMLMediaElement) { this.dispatchEvent(new Event("pause")); });
		const player = (mode: "visible" | "hidden") => <Activity mode={mode}><ArtifactVideoPlayer src="https://share.test/c.mp4" title="c.mp4" /></Activity>;
		const view = render(player("visible"));
		const video = screen.getByLabelText<HTMLVideoElement>("c.mp4");
		act(() => { video.dispatchEvent(new Event("play")); });
		Object.defineProperty(video, "paused", { configurable: true, value: false });
		view.rerender(player("hidden"));
		expect(pause).toHaveBeenCalledTimes(1);
		Object.defineProperty(video, "paused", { configurable: true, value: true });
		view.rerender(player("visible"));
		expect(screen.getByRole("button", { name: "Play" })).toBeInTheDocument();
		expect(video).toHaveAttribute("autoplay");
	});

	it("the comment workspace's video doesn't autoplay, but still pauses when hidden", () => {
		const pause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
		const props = { kind: "video" as const, onSelect: () => undefined, onSelection: () => undefined, picked: null, selected: null, src: "https://share.test/a.mp4", threads: [], title: "a.mp4" };
		try {
			const view = render(<ArtifactCommentsMedia {...props} />);
			const video = screen.getByLabelText<HTMLVideoElement>("a.mp4");
			expect(video).not.toHaveAttribute("autoplay");
			Object.defineProperty(video, "paused", { configurable: true, value: false });
			view.rerender(<ArtifactCommentsMedia {...props} active={false} />);
			expect(pause).toHaveBeenCalledTimes(1);
		} finally {
			pause.mockRestore();
		}
	});

	it("preloads the whole video only while it is shown and autoplays", () => {
		const view = render(<ArtifactVideoPlayer src="https://share.test/a.mp4" title="a.mp4" />);
		const video = screen.getByLabelText("a.mp4");
		expect(video).toHaveAttribute("preload", "auto");
		view.rerender(<ArtifactVideoPlayer active={false} src="https://share.test/a.mp4" title="a.mp4" />);
		expect(video).toHaveAttribute("preload", "metadata");
		view.unmount();
		const props = { kind: "video" as const, onSelect: () => undefined, onSelection: () => undefined, picked: null, selected: null, src: "https://share.test/a.mp4", threads: [], title: "a.mp4" };
		render(<ArtifactCommentsMedia {...props} />);
		expect(screen.getByLabelText("a.mp4")).toHaveAttribute("preload", "metadata");
	});

	it("shows how much has loaded behind the seek bar, and starts over with a new load", () => {
		stubVideo(200);
		vi.spyOn(HTMLMediaElement.prototype, "buffered", "get").mockReturnValue({ length: 1, start: () => 0, end: () => 50 });
		render(<ArtifactVideoPlayer src="https://share.test/a.mp4" title="a.mp4" />);
		const video = screen.getByLabelText("a.mp4");
		const loaded = () => document.querySelector<HTMLElement>("[data-video-buffered]");
		expect(loaded()).toBeNull();
		fireEvent.loadedMetadata(video);
		fireEvent.progress(video);
		expect(loaded()).toHaveStyle({ left: "0%", width: "25%" });
		fireEvent.loadStart(video);
		expect(loaded()).toBeNull();
	});

	it("keeps a timestamp selected before the first playable frame paused without a pause event", () => {
		const state = stubVideo();
		vi.mocked(HTMLMediaElement.prototype.pause).mockImplementation(() => {});
		const anchor = videoCommentAnchor(12);
		const player = (selected: string | null) => (
			<ArtifactCommentsMedia autoPlay kind="video" onSelect={() => undefined} onSelection={() => undefined} picked={anchor} selected={selected} src="https://share.test/a.mp4" threads={[]} title="a.mp4" />
		);
		const view = render(player(null));
		const video = screen.getByLabelText("a.mp4");
		fireEvent.loadedMetadata(video);
		view.rerender(player(artifactCommentAnchorKey(anchor)));
		fireEvent.canPlay(video);
		expect(state.time).toBe(12);
		expect(state.paused).toBe(true);
		expect(video).not.toHaveAttribute("autoplay");
	});

	it("offers manual play after browser refusal and respects a pause through rebuffering", async () => {
		const state = stubVideo();
		vi.mocked(HTMLMediaElement.prototype.play).mockRejectedValueOnce(new DOMException("", "NotAllowedError"));
		render(<ArtifactVideoPlayer src="https://share.test/a.mp4" title="a.mp4" />);
		const video = screen.getByLabelText("a.mp4");
		await act(async () => { fireEvent.canPlay(video); });
		fireEvent.canPlay(video);
		expect(state.paused).toBe(true);
		expect(document.querySelector('[data-video-status="paused"]')).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Play" }));
		expect(state.paused).toBe(false);
		fireEvent.waiting(video);
		await userEvent.click(screen.getByRole("button", { name: "Pause" }));
		fireEvent.canPlay(video);
		expect(state.paused).toBe(true);
	});

	it("shows the spinner until a pending autoplay starts, and whenever playback waits for data", () => {
		const state = stubVideo();
		const ready = vi.spyOn(HTMLMediaElement.prototype, "readyState", "get").mockReturnValue(0);
		render(<ArtifactVideoPlayer src="https://share.test/a.mp4" title="a.mp4" />);
		const video = screen.getByLabelText("a.mp4");
		// The mark in the middle of the frame is a spinner while it loads.
		const loading = () => document.querySelector('[data-video-status="waiting"]') !== null;
		expect(loading()).toBe(true);
		// The first frame is in, but autoplay is still waiting for more.
		fireEvent.loadedData(video);
		fireEvent.canPlay(video);
		expect(loading()).toBe(true);
		state.paused = false;
		for (const done of [fireEvent.playing, fireEvent.canPlay, fireEvent.canPlayThrough, fireEvent.loadedData, fireEvent.error]) {
			fireEvent.waiting(video);
			expect(loading()).toBe(true);
			done(video);
			expect(loading()).toBe(false);
		}
		fireEvent.stalled(video);
		expect(loading()).toBe(true);
		ready.mockReturnValue(2);
		fireEvent.pause(video);
		expect(loading()).toBe(false);
		fireEvent.stalled(video);
		expect(loading()).toBe(false);
		fireEvent.loadStart(video);
		expect(loading()).toBe(true);
	});

	it("clears the spinner at the first frame of a video that doesn't autoplay", () => {
		render(<ArtifactCommentsMedia kind="video" onSelect={() => undefined} onSelection={() => undefined} picked={null} selected={null} src="https://share.test/a.mp4" threads={[]} title="a.mp4" />);
		expect(screen.getByRole("status")).toHaveAttribute("data-video-status", "waiting");
		fireEvent.loadedData(screen.getByLabelText("a.mp4"));
		expect(screen.queryByRole("status")).not.toBeInTheDocument();
		// Loaded and not playing: the play mark instead.
		expect(document.querySelector('[data-video-status="paused"]')).toBeInTheDocument();
	});

	it("pauses and seeks back to the original timestamp when clicking the same timeline badge again", () => {
		const state = stubVideo(100);
		vi.spyOn(HTMLMediaElement.prototype, "readyState", "get").mockReturnValue(4);
		const pause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {
			state.paused = true;
		});
		const threads = [{
			id: "t-1",
			status: "open",
			anchor: { kind: "video", path: "time:12.5", time: 12.5, x: 0.5, y: 0.5 },
			comments: [{ id: "c-1", body: "Check frame" }],
		}] as unknown as Parameters<typeof ArtifactCommentsMedia>[0]["threads"];

		let selected: string | null = null;
		const view = render(
			<ArtifactCommentsMedia
				kind="video"
				onSelect={(path) => {
					selected = path;
				}}
				onSelection={() => undefined}
				picked={null}
				selected={selected}
				src="https://share.test/review.mp4"
				threads={threads}
				title="review.mp4"
			/>,
		);
		const video = screen.getByLabelText<HTMLVideoElement>("review.mp4");
		fireEvent.loadedMetadata(video);

		const badge = screen.getByTestId("artifact-comments-timeline-point");
		fireEvent.click(badge);
		view.rerender(
			<ArtifactCommentsMedia
				kind="video"
				onSelect={(path) => {
					selected = path;
				}}
				onSelection={() => undefined}
				picked={null}
				selected={selected}
				src="https://share.test/review.mp4"
				threads={threads}
				title="review.mp4"
			/>,
		);
		expect(pause).toHaveBeenCalled();
		expect(video.currentTime).toBe(12.5);

		pause.mockClear();
		state.paused = false;
		video.currentTime = 48;
		fireEvent.timeUpdate(video);

		fireEvent.click(badge);
		expect(pause).toHaveBeenCalledTimes(1);
		expect(video.currentTime).toBe(12.5);
	});
});
