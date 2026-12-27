import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { pierreFileLanguage, usePierreFileHighlightReady } from "./usePierreFileHighlight";

const highlighter = vi.hoisted(() => ({
	loaded: false,
	preload: vi.fn<(options: { langs: string[] }) => Promise<void>>(),
}));

vi.mock("@pierre/diffs", () => ({
	getFiletypeFromFileName: (path: string) => {
		if (path.endsWith(".ts")) return "typescript";
		if (path.endsWith(".md")) return "markdown";
		return "text";
	},
	getHighlighterIfLoaded: () => highlighter.loaded ? {} : undefined,
	preloadHighlighter: (options: { langs: string[] }) => highlighter.preload(options),
}));

describe("usePierreFileHighlightReady", () => {
	beforeEach(() => {
		highlighter.loaded = false;
		highlighter.preload.mockReset();
	});

	it("holds the first source render until its lazy grammar settles", async () => {
		let finish!: () => void;
		highlighter.preload.mockImplementation(() => new Promise<void>((resolve) => {
			finish = resolve;
		}));
		const { result } = renderHook(() => usePierreFileHighlightReady("src/App.ts"));

		expect(result.current).toBe(false);
		expect(highlighter.preload).toHaveBeenCalledTimes(1);
		act(() => finish());
		await waitFor(() => expect(result.current).toBe(true));
	});

	it("renders immediately when the grammar is already warm", () => {
		highlighter.loaded = true;
		const { result } = renderHook(() => usePierreFileHighlightReady("src/App.ts"));

		expect(result.current).toBe(true);
		expect(highlighter.preload).not.toHaveBeenCalled();
	});

	it("falls back to readable plain text when grammar loading fails", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => undefined);
		highlighter.preload.mockRejectedValue(new Error("grammar unavailable"));
		const { result } = renderHook(() => usePierreFileHighlightReady("src/App.ts"));

		await waitFor(() => expect(result.current).toBe(true));
	});

	it("maps Containerfile names to dockerfile and keeps recognized suffixes on their current language", () => {
		expect(pierreFileLanguage("Containerfile")).toBe("dockerfile");
		expect(pierreFileLanguage("infra/containerfile")).toBe("dockerfile");
		expect(pierreFileLanguage("infra/Containerfile.dev")).toBe("dockerfile");
		expect(pierreFileLanguage("Containerfile.md")).toBe("markdown");
		expect(pierreFileLanguage("LICENSE")).toBe("text");
	});

	it("preloads the dockerfile grammar for Containerfile", async () => {
		highlighter.preload.mockResolvedValue(undefined);
		renderHook(() => usePierreFileHighlightReady("infra/Containerfile"));

		expect(highlighter.preload).toHaveBeenCalledWith(expect.objectContaining({ langs: ["dockerfile"] }));
		await waitFor(() => expect(highlighter.preload).toHaveBeenCalledTimes(1));
	});
});
