import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { type SessionCanvas, sessionCanvasQueryKey, storeCanvas } from "./useSessionCanvas";

const canvas = (revision: number): SessionCanvas => ({ revision, frames: [], comments: [] });

describe("storeCanvas", () => {
	it("keeps a newer canvas over a late, older answer", () => {
		const client = new QueryClient();
		const key = sessionCanvasQueryKey("s1");
		storeCanvas(client, "s1", canvas(9));
		storeCanvas(client, "s1", canvas(8));
		expect(client.getQueryData<SessionCanvas>(key)?.revision).toBe(9);
		storeCanvas(client, "s1", canvas(10));
		expect(client.getQueryData<SessionCanvas>(key)?.revision).toBe(10);
	});
});

describe("held canvas comments", () => {
	it("stay held apart from the canvas a reply brings", async () => {
		const { renderHook, act } = await import("@testing-library/react");
		const { holdCanvasComments, useHeldCanvasComments } = await import("./useSessionCanvas");
		const { result } = renderHook(() => useHeldCanvasComments("held-1"));
		act(() => holdCanvasComments("held-1", ["a", "b"], true));
		expect([...result.current]).toEqual(["a", "b"]);
		storeCanvas(new QueryClient(), "held-1", { revision: 3, frames: [], comments: [] });
		expect(result.current.has("a")).toBe(true);
		act(() => holdCanvasComments("held-1", ["a"], false));
		expect([...result.current]).toEqual(["b"]);
	});
});
