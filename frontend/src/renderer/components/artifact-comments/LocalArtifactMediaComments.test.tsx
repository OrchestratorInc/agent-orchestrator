import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useArtifactCommentQueue } from "../../hooks/useArtifactCommentQueue";
import { forgetMediaPlayback } from "../../lib/media-playback";
import { artifactCommentsKey, useArtifactCommentsStore } from "../../stores/artifact-comments-store";
import { TooltipProvider } from "../ui/tooltip";
import { LocalArtifactMediaComments } from "./LocalArtifactMediaComments";

const send = vi.fn().mockResolvedValue(undefined);
const KEY = artifactCommentsKey("sess-1", "shot.png");

function View() {
	const queue = useArtifactCommentQueue({ name: "shot.png", path: "shot.png", sendMessage: send, sessionId: "sess-1" });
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
	forgetMediaPlayback();
	stubSizes();
});
afterEach(() => {
	vi.restoreAllMocks();
	useArtifactCommentsStore.setState({ pending: {}, sending: {}, pickingFor: null, shown: null, reviewOpenFor: null });
});

describe("LocalArtifactMediaComments", () => {
	it("opens a comment on a click only in comment mode, and Esc leaves comment mode", async () => {
		render(<TooltipProvider><View /></TooltipProvider>);
		const image = screen.getByRole("img");
		fireEvent.load(image);

		click();
		expect(screen.queryByRole("button", { name: "Add comment" })).not.toBeInTheDocument();

		act(() => useArtifactCommentsStore.getState().setPicking(KEY));
		click();
		await userEvent.type(await screen.findByRole("textbox"), "Crop this");
		await userEvent.click(screen.getByRole("button", { name: "Add comment" }));
		expect(useArtifactCommentsStore.getState().pending[KEY]?.comments).toHaveLength(1);

		await userEvent.keyboard("{Escape}");
		expect(useArtifactCommentsStore.getState().pickingFor).toBeNull();
	});

	it("keeps a comment whose Send to agent failed on the file's list, to send again", async () => {
		send.mockRejectedValueOnce(new Error("Host is offline"));
		render(<TooltipProvider><View /></TooltipProvider>);
		fireEvent.load(screen.getByRole("img"));
		act(() => useArtifactCommentsStore.getState().setPicking(KEY));
		click();
		await userEvent.type(await screen.findByRole("textbox"), "Crop this");
		await userEvent.click(screen.getByRole("button", { name: "Send to agent" }));
		await waitFor(() => expect(send).toHaveBeenCalled());
		await waitFor(() => expect(useArtifactCommentsStore.getState().pending[KEY]?.comments.map((comment) => comment.feedback)).toEqual(["Crop this"]));
		expect(useArtifactCommentsStore.getState().sending[KEY] ?? []).toEqual([]);
	});
});
