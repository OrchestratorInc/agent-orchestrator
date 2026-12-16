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

describe("useComposerCanvas", () => {
	it("reads the canvas setting without taking over the shared settings query", async () => {
		const { renderHook, waitFor } = await import("@testing-library/react");
		const { createElement } = await import("react");
		const { QueryClientProvider } = await import("@tanstack/react-query");
		const { useComposerCanvas } = await import("./useSessionCanvas");
		const client = new QueryClient();
		client.setQueryData(["settings"], { canvas: true });
		const wrapper = ({ children }: { children: React.ReactNode }) => createElement(QueryClientProvider, { client }, children);
		renderHook(() => useComposerCanvas("s1", false), { wrapper });
		await waitFor(() => expect(client.getQueryCache().find({ queryKey: ["settings"] })?.getObserversCount()).toBe(0));
		expect(client.getQueryData(["settings"])).toEqual({ canvas: true });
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
