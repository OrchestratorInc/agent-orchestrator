import { act, fireEvent, render, renderHook, screen, within } from "@testing-library/react";
import { useLayoutEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ARTIFACT_SNAPSHOT_RETRY_MS } from "../../shared/artifact-snapshot";
import { useSnapshotsAhead } from "../hooks/useSnapshotsAhead";
import { discardDeletedSnapshots } from "../lib/artifact-preview";
import type { ArtifactRow } from "../lib/artifacts";
import type { WorkspaceSummary } from "../types/workspace";
import { ArtifactSnapshotThumbnail, ArtifactTileThumbnail } from "./ArtifactSnapshotThumbnail";

const mocks = vi.hoisted(() => ({ request: vi.fn(), discard: vi.fn(), state: "content" }));

vi.mock("../lib/bridge", () => ({ aoBridge: { artifactSnapshot: { request: mocks.request, discard: mocks.discard } } }));
vi.mock("./ArtifactThumbnail", () => ({
	ArtifactThumbnail: ({ onPreviewState, pageHeight }: { onPreviewState?: (state: string) => void; pageHeight?: number }) => {
		const { state } = mocks;
		useLayoutEffect(() => onPreviewState?.(state), [onPreviewState, state]);
		return <div data-testid="live-thumbnail" data-page-height={pageHeight} data-preview-state={state} />;
	},
}));

const observers: FakeObserver[] = [];
/** Like IntersectionObserver, it reports only while it observes: a disconnected one is quiet until it observes again. */
class FakeObserver {
	observing = false;
	constructor(readonly callback: (entries: Array<{ isIntersecting: boolean }>) => void) {}
	observe() {
		this.observing = true;
		if (!observers.includes(this)) observers.push(this);
	}
	disconnect() {
		this.observing = false;
	}
}

function row(overrides: Partial<ArtifactRow> = {}): ArtifactRow {
	return {
		path: "report.md",
		name: "report.md",
		kind: "markdown",
		updatedAt: "2026-11-10T10:00:00Z",
		sessionId: "s1",
		sessionTitle: "Session",
		rawUrl: "http://127.0.0.1:3002/api/v1/sessions/s1/preview/files/report.md?source=artifact&raw=true",
		...overrides,
	};
}

/** The card's <img> reports the snapshot as not cached, as main's 404 does. */
function miss(container: HTMLElement) {
	fireEvent.error(container.querySelector("img")!);
}

const scrollIntoView = (visible = true) => act(() => observers.forEach((observer) => {
	if (observer.observing) observer.callback([{ isIntersecting: visible }]);
}));

beforeEach(() => {
	vi.useFakeTimers();
	vi.clearAllMocks();
	observers.length = 0;
	mocks.state = "content";
	mocks.request.mockResolvedValue(true);
	mocks.discard.mockResolvedValue(undefined);
	vi.stubGlobal("IntersectionObserver", FakeObserver);
	// A rendered image decodes before the cards swap to it.
	Object.defineProperty(HTMLImageElement.prototype, "decode", { configurable: true, value: () => Promise.resolve() });
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe("ArtifactSnapshotThumbnail", () => {
	it("loads the cached image from the snapshot scheme, with no live preview and no request", () => {
		const { container } = render(<ArtifactSnapshotThumbnail row={row({ path: "cached.md" })} />);
		const src = container.querySelector("img")?.getAttribute("src") ?? "";
		expect(src.startsWith("ao-artifact-preview://cache/?")).toBe(true);
		expect(new URL(src).searchParams.get("p")).toBe("cached.md");
		expect(screen.queryByTestId("live-thumbnail")).toBeNull();
		expect(mocks.request).not.toHaveBeenCalled();
	});

	it("draws live at once when nothing is cached, and asks for the snapshot only after the card has stayed in view", async () => {
		const { container, unmount } = render(<ArtifactSnapshotThumbnail row={row({ path: "new.md" })} />);
		miss(container);
		expect(screen.getByTestId("live-thumbnail")).toBeTruthy();
		scrollIntoView();
		await act(() => vi.advanceTimersByTimeAsync(300));
		expect(mocks.request).not.toHaveBeenCalled();
		await act(() => vi.advanceTimersByTimeAsync(300));
		expect(mocks.request).toHaveBeenCalledTimes(1);
		expect(mocks.request.mock.calls[0]?.[0]).toMatchObject({ path: "new.md", theme: "dark" });
		unmount();
		// The next card for the file loads the image just rendered, with a fresh URL.
		const next = render(<ArtifactSnapshotThumbnail row={row({ path: "new.md" })} />);
		expect(next.container.querySelector("img")?.getAttribute("src")).toMatch(/&r=1$/);
	});

	it("does not render a card that only scrolled past", async () => {
		const { container } = render(<ArtifactSnapshotThumbnail row={row({ path: "passed.md" })} />);
		miss(container);
		scrollIntoView();
		await act(() => vi.advanceTimersByTimeAsync(300));
		scrollIntoView(false);
		await act(() => vi.advanceTimersByTimeAsync(5_000));
		expect(mocks.request).not.toHaveBeenCalled();
	});

	it("waits for the live preview to finish before asking, and skips a file with nothing to show", async () => {
		mocks.state = "loading";
		const loading = render(<ArtifactSnapshotThumbnail row={row({ path: "slow.md" })} />);
		miss(loading.container);
		scrollIntoView();
		await act(() => vi.advanceTimersByTimeAsync(4_000));
		expect(mocks.request).not.toHaveBeenCalled();
		loading.unmount();
		observers.length = 0;
		mocks.state = "unavailable";
		const empty = render(<ArtifactSnapshotThumbnail row={row({ path: "empty.md" })} />);
		miss(empty.container);
		scrollIntoView();
		await act(() => vi.advanceTimersByTimeAsync(4_000));
		expect(mocks.request).not.toHaveBeenCalled();
	});

	it("snapshots a card past the page's live-preview limit, whose only preview is the snapshot", async () => {
		mocks.state = "unavailable";
		const { container } = render(<ArtifactSnapshotThumbnail row={row({ path: "page.html", kind: "html" })} previewLive={false} />);
		miss(container);
		scrollIntoView();
		await act(() => vi.advanceTimersByTimeAsync(2_000));
		expect(mocks.request).toHaveBeenCalledTimes(1);
	});

	it("caches another host's artifact like this computer's, named by its host and read through the proxy URL", async () => {
		const rawUrl = "http://ao-preview-abc123.localhost:4100/remote.html?raw=true";
		const { container } = render(<ArtifactSnapshotThumbnail row={row({ path: "remote.html", kind: "html", hostId: "host-2", rawUrl })} />);
		expect(new URL(container.querySelector("img")?.getAttribute("src") ?? "").searchParams.get("h")).toBe("host-2");
		miss(container);
		expect(screen.getByTestId("live-thumbnail")).toBeTruthy();
		scrollIntoView();
		await act(() => vi.advanceTimersByTimeAsync(2_000));
		expect(mocks.request).toHaveBeenCalledTimes(1);
		expect(mocks.request.mock.calls[0]?.[0]).toMatchObject({ path: "remote.html", hostId: "host-2", rawUrl });
	});

	it("asks for a 16:9 snapshot for a gallery card, with a URL that names no shape", async () => {
		const { container } = render(<ArtifactSnapshotThumbnail row={row({ path: "wide.md" })} />);
		expect(new URL(container.querySelector("img")?.getAttribute("src") ?? "").searchParams.has("z")).toBe(false);
		miss(container);
		scrollIntoView();
		await act(() => vi.advanceTimersByTimeAsync(2_000));
		expect(mocks.request.mock.calls[0]?.[0].size).toBeUndefined();
	});
});

describe("ArtifactTileThumbnail", () => {
	const page = (path: string) => row({ path, name: path, kind: "html", inlineUrl: `http://s1.localhost:3001/${path}` });

	function Tiles({ path, first = true }: { path: string; first?: boolean }) {
		return (
			<>
				{first ? <span data-testid="chat"><ArtifactTileThumbnail row={page(path)} /></span> : null}
				<span data-testid="summary"><ArtifactTileThumbnail row={page(path)} /></span>
			</>
		);
	}

	it("shows a local page's 5:4 snapshot, rendered with the tile's page height", async () => {
		const { container } = render(<Tiles path="tile.html" first={false} />);
		const src = container.querySelector("img")?.getAttribute("src") ?? "";
		expect(new URL(src).searchParams.get("z")).toBe("5:4");
		miss(container);
		expect(screen.getByTestId("live-thumbnail").dataset.pageHeight).toBe("800");
		scrollIntoView();
		await act(() => vi.advanceTimersByTimeAsync(2_000));
		expect(mocks.request.mock.calls[0]?.[0]).toMatchObject({ path: "tile.html", size: "5:4" });
	});

	it("runs a page live in one tile only, shows the icon in the other, and swaps both to the one image", async () => {
		const { container } = render(<Tiles path="stars.html" />);
		const chat = screen.getByTestId("chat");
		const summary = screen.getByTestId("summary");
		// Both tiles try the same cached image first.
		expect(chat.querySelector("img")?.getAttribute("src")).toBe(summary.querySelector("img")?.getAttribute("src"));
		miss(container);
		expect(screen.getAllByTestId("live-thumbnail")).toHaveLength(1);
		expect(within(chat).getByTestId("live-thumbnail")).toBeTruthy();
		expect(within(summary).queryByTestId("live-thumbnail")).toBeNull();
		expect(summary.querySelector("img")).toBeNull();
		expect(summary.querySelector("svg")).not.toBeNull();
		scrollIntoView();
		await act(() => vi.advanceTimersByTimeAsync(2_000));
		expect(mocks.request).toHaveBeenCalled();
		const shown = chat.querySelector("img")?.getAttribute("src");
		expect(shown).toMatch(/&r=1$/);
		expect(summary.querySelector("img")?.getAttribute("src")).toBe(shown);
		expect(screen.queryByTestId("live-thumbnail")).toBeNull();
	});

	it("swaps the tiles back after a shown image breaks and is rendered again, but not without end", async () => {
		const { container } = render(<Tiles path="pruned.html" />);
		const shown = () => [...container.querySelectorAll("img")].map((image) => image.getAttribute("src"));
		const renderAgain = async () => {
			scrollIntoView();
			await act(() => vi.advanceTimersByTimeAsync(2_000));
		};
		miss(container);
		await renderAgain();
		expect(shown()).toHaveLength(2);
		// The cache pruned the file: the image fails, and a fresh render swaps both tiles back.
		miss(container);
		expect(screen.getAllByTestId("live-thumbnail")).toHaveLength(1);
		await renderAgain();
		expect(shown()).toHaveLength(2);
		// An image that fails every time stops being swapped to.
		miss(container);
		await renderAgain();
		expect(shown()).toHaveLength(0);
		expect(screen.getAllByTestId("live-thumbnail")).toHaveLength(1);
	});

	it("asks again after main's retry delay when a render fails, so an icon tile gets its image without remounting", async () => {
		mocks.request.mockResolvedValueOnce(false);
		const { container } = render(<span data-testid="icon"><ArtifactTileThumbnail previewLive={false} row={page("slow.html")} /></span>);
		miss(container);
		scrollIntoView();
		await act(() => vi.advanceTimersByTimeAsync(2_000));
		expect(mocks.request).toHaveBeenCalledTimes(1);
		expect(container.querySelector("img")).toBeNull();
		// Nothing more until main would render it again.
		await act(() => vi.advanceTimersByTimeAsync(30_000));
		expect(mocks.request).toHaveBeenCalledTimes(1);
		await act(() => vi.advanceTimersByTimeAsync(31_000));
		// The card watches its visibility again; still in view, it asks once more and swaps to the image.
		scrollIntoView();
		await act(() => vi.advanceTimersByTimeAsync(1_000));
		expect(mocks.request).toHaveBeenCalledTimes(2);
		expect(container.querySelector("img")?.getAttribute("src")).toMatch(/z=5%3A4&r=1$/);
	});

	it("stops asking after a few retries for a page that never renders", async () => {
		mocks.request.mockResolvedValue(false);
		const { container } = render(<ArtifactTileThumbnail previewLive={false} row={page("broken.html")} />);
		miss(container);
		for (let round = 0; round < 6; round++) {
			scrollIntoView();
			await act(() => vi.advanceTimersByTimeAsync(62_000));
		}
		// The first ask and three more, then the card keeps its icon until it remounts.
		expect(mocks.request).toHaveBeenCalledTimes(4);
	});

	it("keeps a tile's request budget when it takes over the live page", async () => {
		mocks.request.mockResolvedValue(false);
		const { container, rerender } = render(<Tiles path="never.html" />);
		miss(container);
		const rounds = async () => {
			for (let round = 0; round < 6; round++) {
				scrollIntoView();
				await act(() => vi.advanceTimersByTimeAsync(62_000));
			}
		};
		await rounds();
		// Four each from the live tile and the icon tile.
		expect(mocks.request).toHaveBeenCalledTimes(8);
		// The live tile goes; the icon tile draws the page now, but has asked all it may.
		rerender(<Tiles path="never.html" first={false} />);
		expect(within(screen.getByTestId("summary")).getByTestId("live-thumbnail")).toBeTruthy();
		await rounds();
		expect(mocks.request).toHaveBeenCalledTimes(8);
	});

	it("hands the live page to the next tile when the live one goes", () => {
		const { container, rerender } = render(<Tiles path="handoff.html" />);
		miss(container);
		expect(within(screen.getByTestId("chat")).getByTestId("live-thumbnail")).toBeTruthy();
		rerender(<Tiles path="handoff.html" first={false} />);
		expect(within(screen.getByTestId("summary")).getByTestId("live-thumbnail")).toBeTruthy();
	});

	it("keeps a page hidden from view out of the live slot, so a visible tile draws it", () => {
		const { container } = render(
			<>
				<span data-testid="hidden"><ArtifactTileThumbnail previewLive={false} row={page("hidden.html")} /></span>
				<span data-testid="shown"><ArtifactTileThumbnail row={page("hidden.html")} /></span>
			</>,
		);
		miss(container);
		expect(within(screen.getByTestId("shown")).getByTestId("live-thumbnail")).toBeTruthy();
		expect(within(screen.getByTestId("hidden")).queryByTestId("live-thumbnail")).toBeNull();
	});

	it("draws other kinds, Cloud pages and another host's pages live, as before", async () => {
		const rows = [
			row({ path: "notes.md" }),
			row({ path: "shot.png", kind: "file" }),
			row({ path: "cloud.html", kind: "html", cloud: { orgId: "org-1" } as ArtifactRow["cloud"] }),
			row({ path: "remote.html", kind: "html", hostId: "host-2" }),
		];
		const { container } = render(<>{rows.map((entry) => <ArtifactTileThumbnail key={entry.path} row={entry} />)}</>);
		expect(container.querySelector("img")).toBeNull();
		const live = screen.getAllByTestId("live-thumbnail");
		expect(live).toHaveLength(rows.length);
		expect(live.every((element) => element.dataset.pageHeight === "800")).toBe(true);
		scrollIntoView();
		await act(() => vi.advanceTimersByTimeAsync(2_000));
		expect(mocks.request).not.toHaveBeenCalled();
	});
});

describe("an edited file's card", () => {
	const page = (updatedAt: string) => row({ path: "kept.html", name: "kept.html", kind: "html", updatedAt });
	const earlier = (container: HTMLElement) => container.querySelector("img[data-earlier-picture]");

	it("keeps the earlier picture until the new one is ready, and drops it when the new one fails", async () => {
		const { container, rerender } = render(<ArtifactSnapshotThumbnail row={page("2026-11-10T10:00:00Z")} />);
		fireEvent.load(container.querySelector("img")!);
		const first = container.querySelector("img")!.getAttribute("src");

		rerender(<ArtifactSnapshotThumbnail row={page("2026-11-10T11:00:00Z")} />);
		expect(earlier(container)).toHaveAttribute("src", first);
		fireEvent.error(container.querySelector("img:not([data-earlier-picture])")!);
		expect(earlier(container)).toHaveAttribute("src", first);
		scrollIntoView();
		await act(() => vi.advanceTimersByTimeAsync(500));
		expect(earlier(container)).toBeNull();
		fireEvent.load(container.querySelector("img")!);

		// A request dropped from a full queue has not failed.
		mocks.request.mockResolvedValue(null);
		rerender(<ArtifactSnapshotThumbnail row={page("2026-11-10T12:00:00Z")} />);
		fireEvent.error(container.querySelector("img:not([data-earlier-picture])")!);
		scrollIntoView();
		await act(() => vi.advanceTimersByTimeAsync(500));
		expect(earlier(container)).not.toBeNull();
		mocks.request.mockResolvedValue(false);
		await act(() => vi.advanceTimersByTimeAsync(ARTIFACT_SNAPSHOT_RETRY_MS + 1_000));
		scrollIntoView();
		await act(() => vi.advanceTimersByTimeAsync(500));
		expect(earlier(container)).toBeNull();
	});

	it("shows the earlier picture only until the live preview has drawn", async () => {
		const notes = (updatedAt: string) => row({ path: "kept.md", updatedAt });
		const { container, rerender } = render(<ArtifactSnapshotThumbnail row={notes("2026-11-10T10:00:00Z")} />);
		fireEvent.load(container.querySelector("img")!);
		mocks.state = "loading";
		rerender(<ArtifactSnapshotThumbnail row={notes("2026-11-10T11:00:00Z")} />);
		fireEvent.error(container.querySelector("img:not([data-earlier-picture])")!);
		expect(earlier(container)).not.toBeNull();
		mocks.state = "content";
		rerender(<ArtifactSnapshotThumbnail row={notes("2026-11-10T11:00:00Z")} />);
		expect(earlier(container)).toBeNull();
	});

	it.each([
		["kept.pdf", "content", true],
		["kept.mmd", "content", true],
		["waiting.pdf", "unavailable", false],
		["waiting.mp4", "unavailable", false],
	])("keeps %s's earlier picture while its preview is %s (live: %s), and drops it on an error", (path, state, previewLive) => {
		const file = (updatedAt: string) => row({ path, kind: "file", updatedAt });
		const { container, rerender } = render(<ArtifactSnapshotThumbnail row={file("2026-11-10T10:00:00Z")} />);
		fireEvent.load(container.querySelector("img")!);
		mocks.state = state;
		rerender(<ArtifactSnapshotThumbnail previewLive={previewLive} row={file("2026-11-10T11:00:00Z")} />);
		fireEvent.error(container.querySelector("img:not([data-earlier-picture])")!);
		expect(earlier(container)).not.toBeNull();
		mocks.state = "error";
		rerender(<ArtifactSnapshotThumbnail row={file("2026-11-10T11:00:00Z")} />);
		expect(earlier(container)).toBeNull();
	});

	it("never shows a deleted file's picture for a new file at its path", () => {
		const { container, rerender } = render(<ArtifactSnapshotThumbnail row={page("2026-11-10T10:00:00Z")} />);
		fireEvent.load(container.querySelector("img")!);
		discardDeletedSnapshots({ sessionId: "s1", path: "kept.html" });
		expect(mocks.discard).toHaveBeenCalledWith({ sessionId: "s1", path: "kept.html" });
		rerender(<ArtifactSnapshotThumbnail row={page("2026-11-10T13:00:00Z")} />);
		expect(earlier(container)).toBeNull();
	});
});

describe("useSnapshotsAhead", () => {
	const workspace = (files: Array<[path: string, minute: number]>, extra: Partial<WorkspaceSummary> = {}) => ({
		id: "p1",
		name: "Project",
		...extra,
		sessions: [{ id: "s1", title: "Session", outputType: "artifact", artifactFiles: files.map(([path, minute]) => ({ path, name: path, kind: /html$/.test(path) ? "html" : "file", rawUrl: `http://127.0.0.1:3002/${path}`, updatedAt: `2026-11-10T10:${minute}:00Z`, registered: true })) }],
	}) as unknown as WorkspaceSummary;
	const asked = () => mocks.request.mock.calls.map(([job, ahead]) => [job.path, job.updatedAt.slice(14, 16), ahead]);

	it("asks for a settled local file, never a page's or another host's, and tells main when a file changes", async () => {
		const elsewhere = workspace([["remote.csv", 10]], { id: "p2", hostId: "host-2" });
		const { rerender, unmount } = renderHook(({ files }) => useSnapshotsAhead([workspace(files), elsewhere]), {
			initialProps: { files: [["rows.csv", 10], ["page.html", 10], ["notes.zip", 10]] as Array<[string, number]> },
		});
		await act(() => vi.advanceTimersByTimeAsync(1_500));
		rerender({ files: [["rows.csv", 11], ["page.html", 10], ["notes.zip", 10]] });
		expect(mocks.discard).toHaveBeenCalledWith({ sessionId: "s1", path: "rows.csv" }, "2026-11-10T10:11:00Z");
		await act(() => vi.advanceTimersByTimeAsync(1_500));
		expect(asked()).toEqual([]);
		await act(() => vi.advanceTimersByTimeAsync(500));
		expect(asked()).toEqual([["rows.csv", "11", true]]);
		rerender({ files: [["rows.csv", 11], ["page.html", 10], ["notes.zip", 10], ["new.md", 12]] });
		unmount();
		await act(() => vi.advanceTimersByTimeAsync(5_000));
		expect(asked()).toHaveLength(1);
	});

	it("asks for a file once it is among the newest, and not for one deleted before it settled", async () => {
		const files = Array.from({ length: 51 }, (_, index) => [`f${index}.csv`, 10 + index % 50] as [string, number]);
		const { rerender } = renderHook(({ shown }) => useSnapshotsAhead([workspace(shown)]), { initialProps: { shown: files } });
		await act(() => vi.advanceTimersByTimeAsync(1_000));
		const gone = files[50]!;
		rerender({ shown: files.slice(0, 50) });
		await act(() => vi.advanceTimersByTimeAsync(2_000));
		const paths = asked().map(([path]) => path);
		expect(paths).toHaveLength(50);
		expect(paths).not.toContain(gone[0]);
	});

	it("asks for nothing when a file is edited or removed while its text is read", async () => {
		const reads: Array<() => void> = [];
		vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => reads.push(() => resolve(new Response("# Plan"))))));
		const { rerender } = renderHook(({ files }) => useSnapshotsAhead([workspace(files)]), {
			initialProps: { files: [["edited.md", 10], ["removed.md", 10]] as Array<[string, number]> },
		});
		await act(() => vi.advanceTimersByTimeAsync(2_000));
		expect(reads).toHaveLength(2);
		rerender({ files: [["edited.md", 11]] });
		await act(async () => reads.forEach((read) => read()));
		expect(asked()).toEqual([]);
		await act(() => vi.advanceTimersByTimeAsync(2_000));
		await act(async () => reads.at(-1)!());
		expect(asked()).toEqual([["edited.md", "11", true]]);
	});

	it("leaves out a long file, and one that may load a picture from the internet", async () => {
		const texts: Record<string, string> = {
			"plain.md": "# Plan\n\nSee https://example.com",
			"local.md": "![Chart](./chart.png)",
			"remote.md": "![x][pixel]\n\n[pixel]: HTTPS://example.com/pixel.png",
			"relative.md": "![x](//example.com/pixel.png)",
			"long.md": "a".repeat(256 * 1024 + 1),
			"encoded.md": "![x](&#104;ttps://example.com/pixel.png)",
			"diagram.md": "```mermaid\nflowchart TD\n A@{ img: \"//example.com/pixel.png\" }\n```",
			"flow.mmd": "flowchart TD\n A --> B",
		};
		vi.stubGlobal("fetch", vi.fn(async (url: string) => new Response(texts[url.split("/").pop()!])));
		renderHook(() => useSnapshotsAhead([workspace(Object.keys(texts).map((path) => [path, 10]))]));
		await act(() => vi.advanceTimersByTimeAsync(2_000));
		expect(asked().map(([path]) => path).sort()).toEqual(["local.md", "plain.md"]);
	});
});
