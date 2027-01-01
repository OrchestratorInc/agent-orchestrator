import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { getDocument } from "pdfjs-dist";
import { afterEach, describe, expect, it, vi } from "vitest";
import { imageCommentAnchor } from "../../shared/artifact-comments";
import { useArtifactCommentQueue } from "../hooks/useArtifactCommentQueue";
import { ArtifactZoomContext, ArtifactZoomController } from "../lib/artifact-zoom";
import { aoBridge } from "../lib/bridge";
import { artifactCommentsKey, useArtifactCommentsStore } from "../stores/artifact-comments-store";
import { LocalMediaCommentsContext } from "./artifact-comments/LocalArtifactMediaComments";
import { FileMediaPreview } from "./FileMediaPreview";
import { TooltipProvider } from "./ui/tooltip";

vi.mock("../lib/api-client", () => ({ getApiBaseUrl: () => "http://127.0.0.1:3001" }));
vi.mock("../hooks/useHostConnection", () => ({
	useHostConnection: (hostId?: string) => ({ baseUrl: hostId === "remote" ? "http://127.0.0.1:4000/token" : undefined }),
}));

vi.mock("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "pdf.worker.js" }));
const textLayer = vi.hoisted(() => ({ render: vi.fn(async () => {}), cancel: vi.fn() }));
vi.mock("pdfjs-dist", () => ({
	GlobalWorkerOptions: {},
	getDocument: vi.fn(),
	TextLayer: class {
		render = textLayer.render;
		cancel = textLayer.cancel;
	},
}));

describe("FileMediaPreview", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
		textLayer.render.mockClear();
		textLayer.cancel.mockClear();
		useArtifactCommentsStore.setState({ pending: {}, sending: [], pickingFor: null, shown: null });
	});

	it.each(["image", "video", "audio"] as const)("uses renderer-origin CORS for protected %s", (kind) => {
		render(<FileMediaPreview kind={kind} path="media" sessionId="s1" source={{kind: "workspace"}} version={1} />);
		expect(screen.getByLabelText("media")).toHaveAttribute("crossorigin", "anonymous");
	});

	it("encodes paths and streams from the selected remote host", () => {
		render(<FileMediaPreview hostId="remote" kind="video" path="clips/a #1.mp4" sessionId="session 1" source={{ kind: "workspace" }} version={7} />);
		expect(screen.getByLabelText("clips/a #1.mp4")).toHaveAttribute("src", "http://127.0.0.1:4000/token/api/v1/sessions/session%201/preview/files/clips/a%20%231.mp4?raw=true&v=7");
	});

	it("does not fall back to local media when the selected host is offline", () => {
		render(<FileMediaPreview hostId="offline" kind="audio" path="voice.mp3" sessionId="session-1" source={{ kind: "workspace" }} version={1} />);
		expect(screen.getByText("Unable to load this file.")).toBeInTheDocument();
		expect(screen.queryByLabelText("voice.mp3")).not.toBeInTheDocument();
	});

	it("retries a changed artifact URL after a failed load", () => {
		const props = { kind: "image" as const, path: "logo.png", sessionId: "session-1", source: { kind: "artifact" as const, rawUrl: "https://artifacts.example.test/logo.png?raw=true" } };
		const view = render(<FileMediaPreview {...props} version={1} />);
		fireEvent.error(screen.getByLabelText("logo.png"));
		expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
		view.rerender(<FileMediaPreview {...props} version={2} />);
		expect(screen.getByLabelText("logo.png")).toHaveAttribute("src", `${props.source.rawUrl}&v=2`);
	});

	it("plays a cloud video from its control-plane link and asks for a fresh link when it fails", () => {
		const onAccessRefused = vi.fn();
		const source = { kind: "artifact" as const, cloud: true, rawUrl: "https://cp.test/api/cloud/v1/artifact-files/t/demo.mp4?v=1", onAccessRefused };
		render(<FileMediaPreview kind="video" path="demo.mp4" sessionId="session-1" source={source} version={1} />);
		const video = screen.getByLabelText("demo.mp4");
		expect(video.getAttribute("src")).toMatch(/^https:\/\/cp\.test\/api\/cloud\/v1\/artifact-files\/t\/demo\.mp4\?v=1/);
		fireEvent.error(video);
		expect(onAccessRefused).toHaveBeenCalledTimes(1);
	});

	it("loads cloud media without CORS, which a localhost control plane does not send", () => {
		const source = { kind: "artifact" as const, cloud: true, rawUrl: "http://127.0.0.1:8081/api/cloud/v1/artifact-files/t/demo.mp4?v=1", onAccessRefused: vi.fn() };
		render(<FileMediaPreview kind="video" path="demo.mp4" sessionId="session-1" source={source} version={1} />);
		expect(screen.getByLabelText("demo.mp4")).not.toHaveAttribute("crossorigin");
	});

	it("takes one fresh link per file version, then shows a cloud file that still fails", () => {
		const onAccessRefused = vi.fn();
		const props = { kind: "video" as const, path: "broken.mp4", sessionId: "session-1", version: 1 };
		const source = (token: string) => ({ kind: "artifact" as const, cloud: true, rawUrl: `https://cp.test/api/cloud/v1/artifact-files/${token}/broken.mp4?v=1`, onAccessRefused });
		const view = render(<FileMediaPreview {...props} source={source("t1")} />);
		fireEvent.error(screen.getByLabelText("broken.mp4"));
		view.rerender(<FileMediaPreview {...props} source={source("t2")} />);
		fireEvent.error(screen.getByLabelText("broken.mp4"));
		view.rerender(<FileMediaPreview {...props} source={source("t3")} />);
		expect(onAccessRefused).toHaveBeenCalledTimes(1);

		// The fresh link failed too: the error shows, and Retry may take one more link.
		view.rerender(<FileMediaPreview {...props} source={source("t2")} />);
		fireEvent.click(screen.getByRole("button", { name: "Retry" }));
		fireEvent.error(screen.getByLabelText("broken.mp4"));
		expect(onAccessRefused).toHaveBeenCalledTimes(2);
	});

	it("does not add a second version to a cloud file's URL", () => {
		const source = { kind: "artifact" as const, cloud: true, rawUrl: "https://cp.test/api/cloud/v1/artifact-files/t/chart.png?v=1" };
		render(<FileMediaPreview kind="image" path="chart.png" sessionId="session-1" source={source} version="2026-10-22T00:00:00Z" />);
		expect(screen.getByLabelText("chart.png")).toHaveAttribute("src", source.rawUrl);
	});

	it("shows a cloud image from its control-plane link", () => {
		const source = { kind: "artifact" as const, cloud: true, rawUrl: "https://cp.test/api/cloud/v1/artifact-files/t/chart.png?v=1" };
		render(<FileMediaPreview kind="image" path="chart.png" sessionId="session-1" source={source} version={1} />);
		expect(screen.getByLabelText("chart.png").getAttribute("src")).toContain("https://cp.test/api/cloud/v1/artifact-files/t/chart.png");
	});

	it("streams local artifacts through the explicit loopback artifact route", () => {
		render(<FileMediaPreview kind="video" path="clips/a #1.mp4" sessionId="session 1" source={{ kind: "artifact", rawUrl: "http://ao-preview-artifact.abc.localhost/clip.mp4?raw=true" }} version={7} />);
		expect(screen.getByLabelText("clips/a #1.mp4")).toHaveAttribute("src", "http://127.0.0.1:3001/api/v1/sessions/session%201/preview/files/clips/a%20%231.mp4?source=artifact&raw=true&v=7");
	});

	it("shows Retry when a PDF fails to load", async () => {
		vi.stubGlobal("fetch", vi.fn(async () => new Response("missing", { status: 404 })));
		render(<FileMediaPreview kind="pdf" path="report.pdf" sessionId="session-1" source={{ kind: "artifact", rawUrl: "http://ao-preview-artifact.abc.localhost/report.pdf?raw=true" }} version={1} />);
		expect(await screen.findByRole("button", { name: "Retry" })).toBeInTheDocument();
	});

	it("renders a cloud PDF's pages from bytes read through the main process", async () => {
		const bytes = new Uint8Array([37, 80, 68, 70]);
		const fetchFile = vi.spyOn(aoBridge.cloudArtifact, "fetch").mockResolvedValue(bytes);
		const browserFetch = vi.fn();
		vi.stubGlobal("fetch", browserFetch);
		vi.stubGlobal("ResizeObserver", class {
			constructor(private readonly callback: ResizeObserverCallback) {}
			observe() {
				this.callback([{ contentRect: { width: 600 } } as ResizeObserverEntry], this as unknown as ResizeObserver);
			}
			disconnect() {}
		});
		const page = {
			getViewport: ({ scale }: { scale: number }) => ({ width: 600 * scale, height: 800 * scale }),
			render: () => ({ promise: Promise.resolve(), cancel: () => {} }),
			streamTextContent: () => null,
			cleanup: () => true,
		};
		vi.mocked(getDocument).mockReturnValueOnce({ promise: Promise.resolve({ numPages: 2, getPage: async () => page }), destroy: async () => {} } as unknown as ReturnType<typeof getDocument>);
		const source = { kind: "artifact" as const, cloud: true, rawUrl: "https://cp.test/api/cloud/v1/artifact-files/t/report.pdf?v=1" };
		const view = render(<FileMediaPreview kind="pdf" path="report.pdf" sessionId="session-1" source={source} version={1} />);

		await waitFor(() => expect(document.querySelectorAll("[data-page-number]")).toHaveLength(2));
		await waitFor(() => expect(document.querySelectorAll(".endOfContent")).toHaveLength(2));
		expect(fetchFile).toHaveBeenCalledWith(source.rawUrl);
		expect(getDocument).toHaveBeenCalledWith({ data: bytes });
		expect(browserFetch).not.toHaveBeenCalled();
		await waitFor(() => expect(textLayer.render).toHaveBeenCalledTimes(2));
		view.unmount();
		expect(textLayer.cancel).toHaveBeenCalledTimes(2);
		fetchFile.mockRestore();
	});

	it("reads a cloud PDF through the main process and asks for a fresh link when it fails", async () => {
		const fetchFile = vi.spyOn(aoBridge.cloudArtifact, "fetch").mockRejectedValue(new Error("Artifact request failed (403)"));
		const browserFetch = vi.fn();
		vi.stubGlobal("fetch", browserFetch);
		const onAccessRefused = vi.fn();
		const source = { kind: "artifact" as const, cloud: true, rawUrl: "https://cp.test/api/cloud/v1/artifact-files/t/report.pdf?v=1", onAccessRefused };
		render(<FileMediaPreview kind="pdf" path="report.pdf" sessionId="session-1" source={source} version={1} />);
		expect(await screen.findByRole("button", { name: "Retry" })).toBeInTheDocument();
		expect(fetchFile).toHaveBeenCalledWith(source.rawUrl);
		expect(browserFetch).not.toHaveBeenCalled();
		expect(onAccessRefused).toHaveBeenCalledTimes(1);
		fetchFile.mockRestore();
	});

	it("does not read a PDF over the preview size cap", async () => {
		const cancel = vi.fn();
		vi.stubGlobal("fetch", vi.fn(async () => new Response(new ReadableStream({ cancel }), { headers: { "Content-Length": String(200 * 1024 * 1024) } })));
		render(<FileMediaPreview kind="pdf" path="huge.pdf" sessionId="session-1" source={{ kind: "artifact", rawUrl: "http://ao-preview-artifact.abc.localhost/huge.pdf?raw=true" }} version={1} />);
		expect(await screen.findByText("File is too large to preview (200.0 MB).")).toBeInTheDocument();
		expect(cancel).toHaveBeenCalled();
		expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
	});

	it("enables zoom on live image artifacts until comment mode is active", () => {
		const controller = new ArtifactZoomController();
		const key = artifactCommentsKey("session-1", "shot.png");
		function Harness() {
			const queue = useArtifactCommentQueue({ name: "shot.png", path: "shot.png", sendMessage: vi.fn().mockResolvedValue(undefined), sessionId: "session-1" });
			return (
				<TooltipProvider>
					<ArtifactZoomContext.Provider value={controller}>
						<LocalMediaCommentsContext.Provider value={queue}>
							<FileMediaPreview kind="image" path="shot.png" sessionId="session-1" source={{ kind: "artifact", rawUrl: "http://ao-preview-artifact.abc.localhost/shot.png?raw=true" }} version={1} />
						</LocalMediaCommentsContext.Provider>
					</ArtifactZoomContext.Provider>
				</TooltipProvider>
			);
		}
		render(<QueryClientProvider client={new QueryClient()}><Harness /></QueryClientProvider>);
		expect(controller.hasTarget()).toBe(true);
		act(() => { useArtifactCommentsStore.getState().setPicking(key); });
		expect(controller.hasTarget()).toBe(false);
		act(() => { useArtifactCommentsStore.getState().setPicking(null); });
		expect(controller.hasTarget()).toBe(true);
		// A thread on the image keeps its pins on show out of comment mode.
		act(() => { useArtifactCommentsStore.getState().addThread(key, { sessionId: "session-1", path: "shot.png", name: "shot.png" }, { place: { kind: "media", anchor: imageCommentAnchor({ x: 0.1, y: 0.1, w: 0.2, h: 0.2 }) }, body: "Crop this" }); });
		expect(controller.hasTarget()).toBe(false);
	});

	it("opens web PDF links externally, jumps internal links to page top, and scales link targets with zoom", async () => {
		const openExternal = vi.spyOn(aoBridge.app, "openExternal").mockResolvedValue(undefined);
		vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array([37, 80, 68, 70]))));
		vi.stubGlobal("ResizeObserver", class {
			constructor(private readonly callback: ResizeObserverCallback) {}
			observe() {
				this.callback([{ contentRect: { width: 600, height: 500 } } as ResizeObserverEntry], this as unknown as ResizeObserver);
			}
			disconnect() {}
		});
		const pageTwoRef = { num: 2, gen: 0 };
		const page = (index: number) => ({
			getViewport: ({ scale }: { scale: number }) => ({
				width: 600 * scale,
				height: 800 * scale,
				convertToViewportPoint: (x: number, y: number) => [x * scale, (800 - y) * scale],
			}),
			getAnnotations: async () => index === 0 ? [
				{ id: "web", subtype: "Link", rect: [100, 700, 260, 720], url: "https://example.com/docs" },
				{ id: "bad", subtype: "Link", rect: [100, 650, 260, 670], url: "javascript:alert(1)" },
				{ id: "broken", subtype: "Link", rect: [100, 625, 260, 640], dest: "broken-dest" },
				{ id: "toc", subtype: "Link", rect: [50, 600, 200, 620], dest: "chapter-2" },
				{ id: "fit", subtype: "Link", rect: [50, 560, 200, 580], dest: [1, { name: "Fit" }] },
			] : [],
			render: () => ({ promise: Promise.resolve(), cancel: () => {} }),
			streamTextContent: () => null,
			cleanup: () => true,
		});
		vi.mocked(getDocument).mockReturnValueOnce({
			promise: Promise.resolve({
				numPages: 2,
				getPage: async (number: number) => page(number - 1),
				getDestination: async (name: string) => {
					if (name === "broken-dest") throw new Error("malformed destination");
					return name === "chapter-2" ? [pageTwoRef] : null;
				},
				getPageIndex: async (ref: unknown) => ref === pageTwoRef ? 1 : 0,
			}),
			destroy: async () => {},
		} as unknown as ReturnType<typeof getDocument>);
		const controller = new ArtifactZoomController();

		render(
			<ArtifactZoomContext.Provider value={controller}>
				<FileMediaPreview kind="pdf" path="linked.pdf" sessionId="session-1" source={{ kind: "artifact", rawUrl: "http://ao-preview-artifact.abc.localhost/linked.pdf?raw=true" }} version={1} />
			</ArtifactZoomContext.Provider>,
		);

		const webLink = await screen.findByRole("link", { name: "https://example.com/docs" });
		const internalLinks = await screen.findAllByRole("button", { name: "Page 2" });
		expect(internalLinks).toHaveLength(2);
		expect(screen.queryByRole("link", { name: /javascript:/i })).not.toBeInTheDocument();
		expect(webLink).toHaveStyle({ left: "100px", top: "80px", width: "160px", height: "20px" });

		fireEvent.click(webLink);
		expect(openExternal).toHaveBeenCalledWith("https://example.com/docs");

		const scroller = document.querySelector<HTMLDivElement>("[data-pdf-document]")!;
		const pageTwo = document.querySelector<HTMLDivElement>('[data-page-number="2"]')!;
		vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue({ top: 100 } as DOMRect);
		vi.spyOn(pageTwo, "getBoundingClientRect").mockReturnValue({ top: 912 } as DOMRect);
		fireEvent.click(internalLinks[0]);
		expect(scroller.scrollTop).toBe(812);
		expect(pageTwo).toHaveFocus();

		act(() => { controller.setZoom(2); });
		await waitFor(() => expect(webLink).toHaveStyle({ left: "200px", top: "160px", width: "320px", height: "40px" }));
		openExternal.mockRestore();
	});
});
