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
