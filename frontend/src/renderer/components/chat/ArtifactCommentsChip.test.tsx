import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { artifactCommentsKey, useArtifactCommentsStore } from "../../stores/artifact-comments-store";
import { ArtifactCommentsChip } from "./ArtifactCommentsChip";

describe("ArtifactCommentsChip", () => {
	afterEach(() => {
		cleanup();
		useArtifactCommentsStore.setState({ pending: {}, focused: {}, reviewOpenFor: null });
	});
	const key = artifactCommentsKey("sess-chip", "rca-template.html");
	const artifact = { key, path: "rca-template.html", name: "rca-template.html", send: vi.fn() };

	it("counts the open artifact's comments, opens their list, and drops them with its cross", async () => {
		const store = useArtifactCommentsStore.getState();
		store.add(key, "rca-template.html", { place: { kind: "file" }, feedback: "One" });
		store.add(key, "rca-template.html", { place: { kind: "file" }, feedback: "Two" });
		render(<ArtifactCommentsChip artifact={artifact} count={2} />);

		const chip = screen.getByTestId("artifact-comments-chip");
		expect(chip).toHaveTextContent("2 comments· rca-template.html");
		expect(chip.querySelector("svg")).toHaveClass("size-icon-sm", "text-muted-foreground");
		await userEvent.click(screen.getByRole("button", { name: "2 comments on rca-template.html, sent with your next message" }));
		expect(useArtifactCommentsStore.getState().reviewOpenFor).toBe(key);

		await userEvent.click(screen.getByRole("button", { name: "Discard these comments" }));
		expect(useArtifactCommentsStore.getState().pending[key]).toBeUndefined();
	});
});
