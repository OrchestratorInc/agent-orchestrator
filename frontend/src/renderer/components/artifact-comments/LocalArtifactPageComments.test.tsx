import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ArtifactCommentQueue } from "../../hooks/useArtifactCommentQueue";
import { artifactCommentsKey, useArtifactCommentsStore, type PendingArtifactComment } from "../../stores/artifact-comments-store";
import { TooltipProvider } from "../ui/tooltip";
import type { FileAnnotationModel } from "../WorkspaceDiffView";
import { LocalArtifactPageComments } from "./LocalArtifactPageComments";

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
});
