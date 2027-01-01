import { createElement, useState, type ReactElement, type ReactNode } from "react";
import { act, fireEvent, render as baseRender, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useArtifactCommentQueue } from "../hooks/useArtifactCommentQueue";
import { artifactCommentsKey, useArtifactCommentsStore } from "../stores/artifact-comments-store";
import { LocalMediaBoxLayerContext, LocalMediaCommentsContext } from "./artifact-comments/LocalArtifactMediaComments";
import { SvgFileView } from "./SvgFileView";
import { TooltipProvider } from "./ui/tooltip";

const testQueryClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });
function QueryWrapper({ children }: { children: ReactNode }) {
	const [client] = useState(testQueryClient);
	return createElement(QueryClientProvider, { client }, children);
}
const render = ((ui: ReactElement, options?: Parameters<typeof baseRender>[1]) => baseRender(ui, { wrapper: QueryWrapper, ...options })) as typeof baseRender;

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>';

function WithNotes({ notes, path = "logo.svg", content = SVG }: { notes: boolean; path?: string; content?: string }) {
	const queue = useArtifactCommentQueue({ name: path, path, sessionId: "sess-svg" });
	return <TooltipProvider><LocalMediaCommentsContext.Provider value={queue}><SvgFileView content={content} notes={notes} path={path} /></LocalMediaCommentsContext.Provider></TooltipProvider>;
}

/** Opens a note box with a click on the picture in comment mode. */
function startNote(path: string) {
	fireEvent.load(screen.getByTestId("svg-note-view").querySelector("img")!);
	const overlay = screen.getByTestId("artifact-comments-media-overlay");
	act(() => useArtifactCommentsStore.getState().setPicking(artifactCommentsKey("sess-svg", path)));
	fireEvent.pointerDown(overlay, { button: 0, clientX: 100, clientY: 100 });
	fireEvent.pointerUp(overlay, { button: 0, clientX: 100, clientY: 100 });
}

afterEach(() => {
	vi.restoreAllMocks();
	useArtifactCommentsStore.setState({ pending: {}, sending: [], pickingFor: null, shown: null });
});

describe("SvgFileView", () => {
	it("takes notes as an image does, in a box with a height of its own", () => {
		vi.spyOn(HTMLImageElement.prototype, "naturalWidth", "get").mockReturnValue(10);
		vi.spyOn(HTMLImageElement.prototype, "naturalHeight", "get").mockReturnValue(10);
		vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(400);
		vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(400);
		render(<WithNotes notes />);
		const view = screen.getByTestId("svg-note-view");
		// The picture fills it absolutely: without a height it would be drawn 0 px tall.
		expect(view.className).toContain("h-[70vh]");
		const picture = view.querySelector("img");
		expect(picture).toHaveAttribute("src", expect.stringContaining("data:image/svg+xml"));
		fireEvent.load(picture!);
		expect(view.querySelector("[data-testid=artifact-comments-media-overlay]")).not.toBeNull();
	});

	it("keeps a note being written when the agent rewrites the drawing, and drops it for another file", () => {
		vi.spyOn(HTMLImageElement.prototype, "naturalWidth", "get").mockReturnValue(10);
		vi.spyOn(HTMLImageElement.prototype, "naturalHeight", "get").mockReturnValue(10);
		vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(400);
		vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(400);
		const view = render(<WithNotes notes />);
		startNote("logo.svg");
		expect(screen.getByTestId("artifact-note-box")).toBeInTheDocument();
		view.rerender(<WithNotes notes content={SVG.replace("<rect", '<rect fill="red"')} />);
		expect(screen.getByTestId("artifact-note-box")).toBeInTheDocument();
		view.rerender(<WithNotes notes path="other.svg" />);
		expect(screen.queryByTestId("artifact-note-box")).not.toBeInTheDocument();
	});

	it("puts the comment box on the layer around the zoomed drawing, under the mark where it is on screen", () => {
		vi.spyOn(HTMLImageElement.prototype, "naturalWidth", "get").mockReturnValue(10);
		vi.spyOn(HTMLImageElement.prototype, "naturalHeight", "get").mockReturnValue(10);
		vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(400);
		vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(400);
		vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
			if (this.dataset.testid === "layer") return new DOMRect(0, 50, 400, 400);
			if (this.hasAttribute("data-selection-target")) return new DOMRect(100, 150, 20, 20);
			return new DOMRect(0, 0, 1200, 1200);
		});
		function Zoomed() {
			const [layer, setLayer] = useState<HTMLElement | null>(null);
			return <div data-testid="layer" ref={setLayer}><LocalMediaBoxLayerContext.Provider value={layer}><WithNotes notes /></LocalMediaBoxLayerContext.Provider></div>;
		}
		render(<Zoomed />);
		startNote("logo.svg");
		const card = screen.getByTestId("local-media-comment-card");
		expect(card.parentElement).toBe(screen.getByTestId("layer"));
		// The mark ends at 120 in the layer, and the box keeps an 8 px gap.
		expect(card).toHaveStyle({ top: "128px" });
	});

	it("shows the plain picture where notes are off, as for a saved version", () => {
		render(<WithNotes notes={false} />);
		expect(screen.queryByTestId("svg-note-view")).not.toBeInTheDocument();
		expect(screen.getByRole("img", { name: "logo.svg" })).toBeInTheDocument();
	});

	it("says when the picture fails", () => {
		render(<WithNotes notes={false} />);
		fireEvent.error(screen.getByRole("img", { name: "logo.svg" }));
		expect(screen.getByText(/preview/i)).toBeInTheDocument();
	});
});
