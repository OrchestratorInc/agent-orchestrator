import { describe, expect, it, vi } from "vitest";
import { runAppHighlight } from "./app-highlight";

describe("runAppHighlight", () => {
	it("asks the renderer and passes its answer through", async () => {
		const executeJavaScript = vi.fn().mockResolvedValue("shown");
		await expect(runAppHighlight({ executeJavaScript }, "ao-1", { target: "add-project", note: 'Say "hi"' })).resolves.toEqual({ outcome: "shown" });
		expect(executeJavaScript.mock.calls[0][0]).toContain('__aoAppHighlight("add-project", "Say \\"hi\\"", "ao-1")');
	});

	it("reads anything but shown, including an unregistered renderer, as not visible", async () => {
		await expect(runAppHighlight({ executeJavaScript: vi.fn().mockResolvedValue("not_visible") }, "ao-1", { target: "board" })).resolves.toEqual({ outcome: "not_visible" });
		await expect(runAppHighlight({ executeJavaScript: vi.fn().mockResolvedValue(undefined) }, "ao-1", { target: "board" })).resolves.toEqual({ outcome: "not_visible" });
	});

	it("refuses unknown targets and long notes before touching the window", async () => {
		const executeJavaScript = vi.fn();
		await expect(runAppHighlight({ executeJavaScript }, "ao-1", { target: "#sidebar" })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
		await expect(runAppHighlight({ executeJavaScript }, "ao-1", { target: "board", note: "x".repeat(81) })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
		expect(executeJavaScript).not.toHaveBeenCalled();
	});
});
