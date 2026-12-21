import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useMemo, useRef, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ArtifactCommentQueue } from "../../hooks/useArtifactCommentQueue";
import { artifactCommentsKey, useArtifactCommentsStore, type PendingArtifactComment } from "../../stores/artifact-comments-store";
import { TooltipProvider } from "../ui/tooltip";
import { fileAnnotationKey, type ActiveFileAnnotationTarget, type FileAnnotationModel } from "../WorkspaceDiffView";
import { frameScale, LocalArtifactPageComments } from "./LocalArtifactPageComments";

const key = artifactCommentsKey("sess-page", "page.html");

function queueWith(comments: PendingArtifactComment[]): ArtifactCommentQueue {
	return { key, comments, remove: vi.fn() } as unknown as ArtifactCommentQueue;
}

function annotationModel(): FileAnnotationModel & { begin: ReturnType<typeof vi.fn> } {
	return {
		targets: [],
		begin: vi.fn(),
		cancel: vi.fn(),
		draftFor: () => "",
		setDraft: vi.fn(),
		statusFor: () => "idle",
		submit: vi.fn(),
	} as unknown as FileAnnotationModel & { begin: ReturnType<typeof vi.fn> };
}

function Harness({ annotation, queue }: { annotation: FileAnnotationModel; queue: ArtifactCommentQueue }) {
	const ref = useRef<HTMLDivElement>(null);
	return (
		<TooltipProvider>
			<div ref={ref}><iframe title="page" /></div>
			<LocalArtifactPageComments annotation={annotation} path="page.html" queue={queue} wrapperRef={ref} />
		</TooltipProvider>
	);
}

function fromPage(method: string, params: object) {
	const frame = document.querySelector("iframe")!;
	act(() => {
		window.dispatchEvent(new MessageEvent("message", { data: { jsonrpc: "2.0", method, params }, source: frame.contentWindow }));
	});
}

describe("LocalArtifactPageComments", () => {
	afterEach(() => {
		cleanup();
		useArtifactCommentsStore.setState({ pending: {}, sending: {}, pickingFor: null, shown: null });
	});

	it("opens a comment on the element the page reports picked, only in comment mode", () => {
		const annotation = annotationModel();
		render(<Harness annotation={annotation} queue={queueWith([])} />);
		fromPage("ao/commentPick", { text: "What happened", tag: "h2", rect: { x: 10, y: 20, w: 200, h: 24 } });
		expect(annotation.begin).not.toHaveBeenCalled();
		act(() => useArtifactCommentsStore.getState().setPicking(key));
		fromPage("ao/commentPick", { text: "What happened", tag: "h2", rect: { x: 10, y: 20, w: 200, h: 24 } });
		expect(annotation.begin).toHaveBeenCalledWith({ path: "page.html", side: "file", surface: "focused", quote: "What happened" });
	});

	it("opens a comment on a picked element with no text by its name, not a quote the page cannot find again", () => {
		const annotation = annotationModel();
		render(<Harness annotation={annotation} queue={queueWith([])} />);
		act(() => useArtifactCommentsStore.getState().setPicking(key));
		fromPage("ao/commentPick", { text: "", name: "Revenue chart", tag: "img", rect: { x: 10, y: 20, w: 200, h: 120 } });
		expect(annotation.begin).toHaveBeenCalledWith({ path: "page.html", side: "file", surface: "focused", element: 'the picked image "Revenue chart"' });
		fromPage("ao/commentPick", { text: "", name: "", tag: "canvas", rect: { x: 10, y: 200, w: 200, h: 120 } });
		expect(annotation.begin).toHaveBeenLastCalledWith({ path: "page.html", side: "file", surface: "focused", element: "the picked canvas" });
	});

	it("tells the page its marks and opens a pinned comment's popover where the page says it is", async () => {
		const comment: PendingArtifactComment = { id: "c1", createdAt: "2026-11-29T00:00:00Z", place: { kind: "selection", quote: "What happened" }, feedback: "Rename to Impact." };
		render(<Harness annotation={annotationModel()} queue={queueWith([comment])} />);
		const frame = document.querySelector("iframe")!;
		const post = vi.spyOn(frame.contentWindow!, "postMessage");
		act(() => useArtifactCommentsStore.getState().setPicking(key));
		await waitFor(() => expect(post).toHaveBeenCalledWith(expect.objectContaining({
			params: { comments: expect.objectContaining({ on: true, picking: true, marks: [{ id: "c1", n: 1, quote: "What happened" }] }) },
		}), "*"));

		fromPage("ao/commentMark", { id: "c1" });
		expect(useArtifactCommentsStore.getState().shown).toEqual({ key, id: "c1" });
		fromPage("ao/commentRect", { id: "c1", rect: { x: 10, y: 20, w: 200, h: 24 } });
		expect(await screen.findByTestId("local-comment-card")).toHaveTextContent("Rename to Impact.");

		// Esc in the page closes the popover, then leaves comment mode.
		fromPage("ao/commentEscape", {});
		expect(useArtifactCommentsStore.getState().shown).toBeNull();
		fromPage("ao/commentEscape", {});
		expect(useArtifactCommentsStore.getState().pickingFor).toBeNull();
	});

	it("keeps each open comment's box where its element is, and a picked element's written box when it is picked again", async () => {
		const begin = vi.fn();
		const drafts: Record<string, string> = {};
		function Stateful() {
			const ref = useRef<HTMLDivElement>(null);
			const [targets, setTargets] = useState<ActiveFileAnnotationTarget[]>([]);
			const annotation = useMemo(() => ({
				targets,
				begin: (target: ActiveFileAnnotationTarget) => {
					begin(target);
					setTargets((current) => [...current, target]);
				},
				cancel: (target?: ActiveFileAnnotationTarget) => setTargets((current) => (target ? current.filter((open) => fileAnnotationKey(open) !== fileAnnotationKey(target)) : [])),
				draftFor: (target: ActiveFileAnnotationTarget) => drafts[fileAnnotationKey(target)] ?? "",
				setDraft: (target: ActiveFileAnnotationTarget, draft: string) => { drafts[fileAnnotationKey(target)] = draft; },
				statusFor: () => "idle",
				submit: vi.fn(),
				add: vi.fn(),
			}) as unknown as FileAnnotationModel, [targets]);
			return (
				<TooltipProvider>
					<div ref={ref}><iframe title="page" /></div>
					<LocalArtifactPageComments annotation={annotation} path="page.html" queue={queueWith([])} wrapperRef={ref} />
				</TooltipProvider>
			);
		}
		render(<Stateful />);
		const post = vi.spyOn(document.querySelector("iframe")!.contentWindow!, "postMessage");
		const pending = () => (post.mock.calls.at(-1)?.[0] as { params: { comments: { pending?: string | null } } }).params.comments.pending;
		act(() => useArtifactCommentsStore.getState().setPicking(key));
		expect(pending()).toBeNull();
		const heading = { path: "page.html", side: "file" as const, surface: "focused" as const, quote: "What happened" };
		fromPage("ao/commentPick", { text: "What happened", tag: "h2", rect: { x: 10, y: 20, w: 200, h: 24 } });
		expect(begin).toHaveBeenCalledTimes(1);
		await waitFor(() => expect(pending()).toBe("What happened"));
		drafts[fileAnnotationKey(heading)] = "Rename it";
		// The same element again: its written box stays open, not toggled shut.
		fromPage("ao/commentPick", { text: "What happened", tag: "h2", rect: { x: 10, y: 20, w: 200, h: 24 } });
		expect(begin).toHaveBeenCalledTimes(1);

		// Another element: its box opens; closing it brings back the first box, still where its element is.
		fromPage("ao/commentPick", { text: "Root cause", tag: "h2", rect: { x: 10, y: 300, w: 200, h: 24 } });
		expect(begin).toHaveBeenCalledTimes(2);
		await userEvent.keyboard("{Escape}");
		await waitFor(() => expect(screen.getAllByRole("textbox")).toHaveLength(1));

		// As the page scrolls, the box follows its element.
		fromPage("ao/commentPick", { text: "Next steps", tag: "h2", rect: { x: 10, y: 400, w: 200, h: 24 } });
		const box = () => screen.getAllByRole("textbox").at(-1)!.closest("[data-artifact-comment-ui]") as HTMLElement;
		const before = box().style.top;
		fromPage("ao/commentPickRect", { rect: { x: 10, y: 100, w: 200, h: 24 } });
		await waitFor(() => expect(box().style.top).not.toBe(before));

		// Picking an earlier written box's text again brings that box back, so the page tints what the box is on; both drafts stay.
		drafts[fileAnnotationKey({ ...heading, quote: "Next steps" })] = "Add owners";
		fromPage("ao/commentPick", { text: "Open questions", tag: "h2", rect: { x: 10, y: 500, w: 200, h: 24 } });
		await waitFor(() => expect(pending()).toBe("Open questions"));
		await userEvent.type(screen.getAllByRole("textbox").at(-1)!, "Who decides?");
		const calls = begin.mock.calls.length;
		fromPage("ao/commentPick", { text: "Next steps", tag: "h2", rect: { x: 10, y: 400, w: 200, h: 24 } });
		expect(begin).toHaveBeenCalledTimes(calls);
		await waitFor(() => expect(pending()).toBe("Next steps"));
		expect(drafts[fileAnnotationKey({ ...heading, quote: "Open questions" })]).toBe("Who decides?");
		// The box brought back takes the caret.
		await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("textbox")));

		// An image's box shown again after another image's box closes stays put: the page still follows the other image.
		await userEvent.keyboard("{Escape}");
		fromPage("ao/commentPick", { text: "", name: "Chart A", tag: "img", rect: { x: 10, y: 600, w: 200, h: 100 } });
		await waitFor(() => expect(screen.getAllByRole("textbox")).toHaveLength(1));
		await userEvent.type(screen.getByRole("textbox"), "Axis");
		act(() => screen.getByRole("textbox").blur());
		fromPage("ao/commentPick", { text: "", name: "Chart B", tag: "img", rect: { x: 10, y: 900, w: 200, h: 100 } });
		await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("textbox")));
		expect(screen.getByRole("textbox")).toHaveValue("");
		await userEvent.keyboard("{Escape}");
		await waitFor(() => expect(screen.getByRole("textbox")).toHaveValue("Axis"));
		const shown = box().style.top;
		fromPage("ao/commentPickRect", { rect: { x: 10, y: 50, w: 200, h: 100 } });
		expect(box().style.top).toBe(shown);
	});
});

describe("frameScale", () => {
	const frameOf = (offsetWidth: number) => {
		const frame = document.createElement("iframe");
		Object.defineProperty(frame, "offsetWidth", { configurable: true, value: offsetWidth });
		return frame;
	};

	it("is the frame's drawn width over its layout width, as a Cloud page's zoomed frame is drawn", () => {
		expect(frameScale(frameOf(500), new DOMRect(0, 0, 750, 400))).toBe(1.5);
		expect(frameScale(frameOf(800), new DOMRect(0, 0, 400, 300))).toBe(0.5);
	});

	it("is 1 for an unscaled or unlaid-out frame", () => {
		expect(frameScale(frameOf(600), new DOMRect(0, 0, 600, 400))).toBe(1);
		expect(frameScale(frameOf(0), new DOMRect(0, 0, 600, 400))).toBe(1);
		expect(frameScale(frameOf(600), new DOMRect(0, 0, 0, 0))).toBe(1);
	});
});
