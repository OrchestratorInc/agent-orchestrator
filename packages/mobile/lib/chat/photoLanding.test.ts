import { afterEach, describe, expect, it, vi } from "vitest";
import { claimPhotoLanding, endPhotoLanding, expectPhotoLanding, isExpectingPhoto, landingPhotoKey, landingTileShown, photoTileShown, reportPhotoLanding, subscribePhotoLanding } from "./photoLanding";

const spot = { x: 24, y: 760, width: 80, height: 80, corner: 16 };

afterEach(() => {
	endPhotoLanding();
	vi.useRealTimers();
});

describe("photo landing", () => {
	it("goes to the first tile claimed, which stays hidden until the photo lands", async () => {
		const listener = vi.fn();
		const unsubscribe = subscribePhotoLanding(listener);
		const arriving = expectPhotoLanding(1000);
		expect(isExpectingPhoto()).toBe(true);
		expect(claimPhotoLanding("a")).toBe(true);
		expect(claimPhotoLanding("b")).toBe(false);
		expect(landingPhotoKey()).toBe("a");
		reportPhotoLanding("b", { ...spot, x: 0 });
		reportPhotoLanding("a", spot);
		await expect(arriving).resolves.toEqual(spot);
		expect(landingPhotoKey()).toBe("a");
		endPhotoLanding();
		expect(landingPhotoKey()).toBeNull();
		expect(listener).toHaveBeenCalledTimes(3);
		unsubscribe();
	});

	it("gives up when no tile turns up in time, and ignores one that turns up after", async () => {
		vi.useFakeTimers();
		const arriving = expectPhotoLanding(500);
		vi.advanceTimersByTime(500);
		await expect(arriving).resolves.toBeNull();
		expect(isExpectingPhoto()).toBe(false);
		expect(claimPhotoLanding("late")).toBe(false);
	});

	it("ends a wait still open when the landing is called off", async () => {
		const arriving = expectPhotoLanding(1000);
		claimPhotoLanding("a");
		endPhotoLanding();
		await expect(arriving).resolves.toBeNull();
		expect(claimPhotoLanding("b")).toBe(false);
	});

	it("waits for the tile to draw the photo, counting one drawn before it was claimed", async () => {
		void expectPhotoLanding(1000);
		photoTileShown("early");
		claimPhotoLanding("early");
		await expect(landingTileShown(1000)).resolves.toBeUndefined();
		endPhotoLanding();
		void expectPhotoLanding(1000);
		claimPhotoLanding("late");
		let done = false;
		const waiting = landingTileShown(1000).then(() => { done = true; });
		await Promise.resolve();
		expect(done).toBe(false);
		photoTileShown("late");
		await waiting;
		expect(done).toBe(true);
	});

	it("stops waiting for the tile after a while", async () => {
		vi.useFakeTimers();
		void expectPhotoLanding(1000);
		claimPhotoLanding("slow");
		const waiting = landingTileShown(250);
		vi.advanceTimersByTime(250);
		await expect(waiting).resolves.toBeUndefined();
	});
});
