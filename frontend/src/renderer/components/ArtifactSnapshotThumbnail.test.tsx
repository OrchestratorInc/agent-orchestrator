import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { invalidatePaints } from "../lib/chat-artifact-paints";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ArtifactRow } from "../lib/artifacts";
import { ArtifactSnapshotThumbnail, ArtifactTileThumbnail } from "./ArtifactSnapshotThumbnail";

const mocks = vi.hoisted(() => ({ userId: "alice", renew: vi.fn(), head: vi.fn(), paint: vi.fn(), request: vi.fn(), state: "content" }));

vi.mock("../lib/bridge", () => ({ aoBridge: { artifactSnapshot: { paint: mocks.paint, request: mocks.request } } }));
vi.mock("../lib/cloud-cp/renderer-client", () => ({ cloudCpFetch: mocks.head }));
vi.mock("../hooks/useCloudCp", () => ({
	useCloudCp: () => ({ client: { createSessionArtifactAccess: mocks.renew }, ready: true, baseUrl: "https://example.test", userId: mocks.userId }),
}));
vi.mock("./ArtifactThumbnail", () => ({
	ArtifactThumbnail: ({ pageHeight }: { pageHeight?: number }) => <div data-testid="live-thumbnail" data-page-height={pageHeight} data-preview-state={mocks.state} />,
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
	vi.stubGlobal("IntersectionObserver", FakeObserver);
	// A rendered image decodes before the cards swap to it.
	Object.defineProperty(HTMLImageElement.prototype, "decode", { configurable: true, value: () => Promise.resolve() });
});

afterEach(() => {
	invalidatePaints(() => true);
	vi.restoreAllMocks();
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

	it("asks for a 16:9 snapshot when no shape is named, with a URL that names none", async () => {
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

it("draws the decoded chat tile on remount and never reuses it for a recycled row or another account", async () => {
	const client = new QueryClient();
	const file = row({ path: "report.html", kind: "html", cloud: { orgId: "org" } as ArtifactRow["cloud"] });
	client.setQueryData(["cloud-artifact-access", "https://example.test", "org", "s1"], { root: "https://example.test/files/", expiresAt: Date.now() + 600_000 });
	const drawImage = vi.fn();
	vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);
	const bitmap = { width: 640, height: 512, close: vi.fn() };
	vi.stubGlobal("createImageBitmap", async () => bitmap);
	mocks.paint.mockResolvedValue(new Uint8Array([1]));
	const tile = (artifact: ArtifactRow) => <QueryClientProvider client={client}><ArtifactTileThumbnail chat row={artifact} /></QueryClientProvider>;
	const cold = render(tile(file));
	scrollIntoView();
	await act(() => vi.advanceTimersByTimeAsync(16));
	expect(mocks.paint).toHaveBeenCalledWith(expect.objectContaining({ size: "5:4", path: file.path }), "alice");
	cold.unmount();
	drawImage.mockClear();
	const warm = render(tile(file));
	expect(drawImage).toHaveBeenCalledWith(bitmap, 0, 0);
	expect(screen.queryByTestId("live-thumbnail")).toBeNull();
	for (const change of [{ cloud: { orgId: "org", shared: true } }, { updatedAt: "new" }, { id: "different" }, { hostId: "remote" }, { sessionId: "other" }, { cloud: { orgId: "other" } as ArtifactRow["cloud"] }]) {
		warm.rerender(tile({ ...file, ...change }));
		expect(warm.container.querySelector("canvas")).toBeNull();
	}
	mocks.userId = "bob";
	warm.rerender(tile(file));
	expect(warm.container.querySelector("canvas")).toBeNull();
	mocks.userId = "alice";
	warm.rerender(tile({ ...file }));
	mocks.head.mockResolvedValueOnce(new Response(null, { status: 503 })).mockResolvedValueOnce(new Response(null, { status: 403 }));
	scrollIntoView();
	await act(() => vi.advanceTimersByTimeAsync(1));
	expect(warm.container.querySelector("canvas")).toBeTruthy();
	await act(() => vi.advanceTimersByTimeAsync(2_000));
	expect(mocks.head).toHaveBeenCalledTimes(2);
	expect(warm.container.querySelector("canvas")).toBeNull();
	expect(screen.queryByTestId("live-thumbnail")).toBeNull();
	expect(bitmap.close).toHaveBeenCalledOnce();
	warm.unmount();
	client.clear();
});

it("keeps local and remote chat images separate across host and theme changes", async () => {
	const client = new QueryClient();
	const file = row({ path: "map.png", kind: "file" });
	const drawImage = vi.fn();
	vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);
	vi.stubGlobal("createImageBitmap", async () => ({ width: 640, height: 512, close: vi.fn() }));
	mocks.paint.mockResolvedValue(new Uint8Array([1]));
	const tile = (hostId?: string) => <QueryClientProvider client={client}><ArtifactTileThumbnail chat row={{ ...file, hostId }} /></QueryClientProvider>;
	const view = render(tile());
	scrollIntoView();
	await act(() => vi.advanceTimersByTimeAsync(200));
	expect(view.container.querySelector("canvas")).toBeTruthy();
	view.rerender(tile("host"));
	expect(view.container.querySelector("canvas")).toBeNull();
	scrollIntoView();
	await act(() => vi.advanceTimersByTimeAsync(200));
	expect(view.container.querySelector("canvas")).toBeTruthy();
	expect(mocks.paint).toHaveBeenLastCalledWith(expect.objectContaining({ hostId: "host", path: "map.png" }), "alice");
	const theme = document.documentElement.dataset.styleTheme;
	try {
		await act(async () => { document.documentElement.dataset.styleTheme = "nord"; });
		expect(view.container.querySelector("canvas")).toBeNull();
	} finally {
		view.unmount();
		if (theme === undefined) delete document.documentElement.dataset.styleTheme;
		else document.documentElement.dataset.styleTheme = theme;
		client.clear();
	}
});

it("skips passing chat cards and keeps the delayed live fallback mounted across snapshot retries", async () => {
	const client = new QueryClient();
	const file = row({ path: "report.html", kind: "html", cloud: { orgId: "org" } as ArtifactRow["cloud"] });
	client.setQueryData(["cloud-artifact-access", "https://example.test", "org", "s1"], { root: "https://example.test/files/", expiresAt: Date.now() + 600_000 });
	mocks.paint.mockResolvedValue(null);
	const tile = (id: string) => <QueryClientProvider client={client}><ArtifactTileThumbnail chat row={{ ...file, id }} /></QueryClientProvider>;
	const view = render(tile("first"));
	scrollIntoView();
	scrollIntoView(false);
	await act(() => vi.advanceTimersByTimeAsync(300));
	expect.soft(mocks.paint).not.toHaveBeenCalled();
	expect.soft(screen.queryByTestId("live-thumbnail")).toBeNull();
	scrollIntoView();
	await act(() => vi.advanceTimersByTimeAsync(12));
	await act(() => vi.advanceTimersByTimeAsync(149));
	expect(screen.queryByTestId("live-thumbnail")).toBeNull();
	await act(() => vi.advanceTimersByTimeAsync(1));
	const live = screen.getByTestId("live-thumbnail");
	for (const [index, delay] of [2_000 - 150, 4_000, 6_000].entries()) {
		await act(() => vi.advanceTimersByTimeAsync(delay));
		expect(mocks.paint).toHaveBeenCalledTimes(index + 2);
		expect.soft(screen.queryByTestId("live-thumbnail")).toBe(live);
	}
	await act(() => vi.advanceTimersByTimeAsync(150));
	expect(screen.getByTestId("live-thumbnail")).toBe(live);
	act(() => {
		client.setQueryData(["cloud-artifact-access", "https://example.test", "org", "s1"], { root: "https://example.test/renewed/", expiresAt: Date.now() + 600_000 });
	});
	await act(() => vi.advanceTimersByTimeAsync(1));
	expect(screen.queryByTestId("live-thumbnail")).toBe(live);
	view.rerender(tile("second"));
	expect(screen.queryByTestId("live-thumbnail")).toBeNull();
	view.unmount();
	client.clear();
});

it.each(["visible", "hidden", "expired grant"])("restores an expired Cloud thumbnail only with visibility and access (%s)", async (state) => {
	const client = new QueryClient();
	const file = row({ path: "report.html", kind: "html", cloud: { orgId: "org" } as ArtifactRow["cloud"] });
	client.setQueryData(["cloud-artifact-access", "https://example.test", "org", "s1"], { root: "https://example.test/files/", expiresAt: Date.now() + (state === "expired grant" ? 300_100 : 600_000) });
	vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage: vi.fn() } as unknown as CanvasRenderingContext2D);
	vi.stubGlobal("createImageBitmap", async () => ({ width: 640, height: 512, close: vi.fn() }));
	mocks.paint.mockResolvedValue(new Uint8Array([1]));
	const view = render(<QueryClientProvider client={client}><ArtifactTileThumbnail chat row={file} /></QueryClientProvider>);
	scrollIntoView();
	await act(() => vi.advanceTimersByTimeAsync(12));
	expect(view.container.querySelector("canvas")).toBeTruthy();
	if (state === "hidden") scrollIntoView(false);
	await act(() => vi.advanceTimersByTimeAsync(5 * 60_000));
	expect(view.container.querySelector("canvas")).toBeNull();
	await act(() => vi.advanceTimersByTimeAsync(150));
	expect(Boolean(screen.queryByTestId("live-thumbnail"))).toBe(state === "visible");
	view.unmount();
	client.clear();
});

it("rearms a missing live preview when Cloud access renews after the fallback deadline", async () => {
	const client = new QueryClient();
	const file = row({ path: "report.html", kind: "html", cloud: { orgId: "org" } as ArtifactRow["cloud"] });
	const grantKey = ["cloud-artifact-access", "https://example.test", "org", "s1"];
	client.setQueryData(grantKey, { root: "https://example.test/files/", expiresAt: Date.now() + 100 });
	mocks.paint.mockResolvedValue(null);
	const view = render(<QueryClientProvider client={client}><ArtifactTileThumbnail chat row={file} /></QueryClientProvider>);
	scrollIntoView();
	await act(() => vi.advanceTimersByTimeAsync(12));
	await act(() => vi.advanceTimersByTimeAsync(150));
	expect(screen.queryByTestId("live-thumbnail")).toBeNull();
	act(() => {
		client.setQueryData(grantKey, { root: "https://example.test/renewed/", expiresAt: Date.now() + 600_000 });
	});
	await act(() => vi.advanceTimersByTimeAsync(1));
	await act(() => vi.advanceTimersByTimeAsync(150));
	expect(screen.queryByTestId("live-thumbnail")).toBeTruthy();
	view.unmount();
	client.clear();
});

it.each(["allowed", "same URL", "denied", "hidden"])("rechecks a denied Cloud thumbnail once after renewal (%s)", async (state) => {
	const client = new QueryClient();
	const file = row({ path: "report.html", kind: "html", cloud: { orgId: "org" } as ArtifactRow["cloud"] });
	client.setQueryData(["cloud-artifact-access", "https://example.test", "org", "s1"], { root: "https://example.test/files/", expiresAt: Date.now() + 600_000 });
	vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage: vi.fn() } as unknown as CanvasRenderingContext2D);
	vi.stubGlobal("createImageBitmap", async () => ({ width: 640, height: 512, close: vi.fn() }));
	mocks.paint.mockResolvedValue(new Uint8Array([1]));
	const view = render(<QueryClientProvider client={client}><ArtifactTileThumbnail chat row={file} /></QueryClientProvider>);
	scrollIntoView();
	await act(() => vi.advanceTimersByTimeAsync(16));
	expect(view.container.querySelector("canvas")).toBeTruthy();
	scrollIntoView(false);
	let renew!: (grant: { filesPrefix: string; expiresAt: string }) => void;
	mocks.renew.mockReturnValueOnce(new Promise((resolve) => { renew = resolve; }));
	mocks.head.mockResolvedValueOnce(new Response(null, { status: 401 }))
		.mockResolvedValue(new Response(null, { status: state === "denied" ? 401 : 200 }));
	scrollIntoView();
	await act(() => vi.advanceTimersByTimeAsync(16));
	expect(view.container.querySelector("canvas")).toBeNull();
	if (state === "hidden") scrollIntoView(false);
	const filesPrefix = state === "same URL" ? "/files/" : "/renewed/";
	await act(async () => {
		renew({ filesPrefix, expiresAt: new Date(Date.now() + 600_000).toISOString() });
		await vi.advanceTimersByTimeAsync(16);
	});
	expect(mocks.renew).toHaveBeenCalledTimes(1);
	expect(mocks.head).toHaveBeenCalledTimes(state === "hidden" ? 1 : 2);
	if (state !== "hidden") expect(mocks.head.mock.calls[1][0]).toContain(filesPrefix);
	expect(Boolean(view.container.querySelector("canvas"))).toBe(state === "allowed" || state === "same URL");
	expect(screen.queryByTestId("live-thumbnail")).toBeNull();
	view.unmount();
	client.clear();
});
