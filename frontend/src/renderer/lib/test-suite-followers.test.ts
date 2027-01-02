import { beforeEach, describe, expect, it, vi } from "vitest";
import { tellTestSuite } from "./test-suite-followers";

describe("tellTestSuite", () => {
	beforeEach(() => window.localStorage.clear());

	it("switches off only what this computer switched on, once", async () => {
		const send = vi.fn().mockResolvedValue(undefined);
		await tellTestSuite("box", false, send);
		expect(send).not.toHaveBeenCalled();
		await tellTestSuite("box", true, send);
		await tellTestSuite("other", false, send);
		await tellTestSuite("box", false, send);
		await tellTestSuite("box", false, send);
		expect(send.mock.calls).toEqual([[true], [false]]);
	});

	it("switches off later what could not be told now", async () => {
		const send = vi.fn().mockRejectedValue(new Error("offline"));
		await tellTestSuite("box", true, send);
		await tellTestSuite("box", false, send);
		send.mockResolvedValue(undefined);
		await tellTestSuite("box", false, send);
		await tellTestSuite("box", false, send);
		expect(send.mock.calls).toEqual([[true], [false], [false]]);
	});

	it("sends quick changes in order, and remembers the last one", async () => {
		const sent: boolean[] = [];
		const send = async (enabled: boolean) => {
			await new Promise((done) => setTimeout(done, sent.length === 0 ? 20 : 0));
			sent.push(enabled);
		};
		await Promise.all([tellTestSuite("box", true, send), tellTestSuite("box", false, send), tellTestSuite("box", true, send)]);
		expect(sent).toEqual([true, false, true]);
		await tellTestSuite("box", false, send);
		expect(sent).toEqual([true, false, true, false]);
	});
});
