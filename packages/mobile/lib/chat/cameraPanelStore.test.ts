import { afterEach, describe, expect, it, vi } from "vitest";
import { currentCameraPanel, hasCameraPanelHost, openCameraPanel, subscribeCameraPanel } from "./cameraPanelStore";

const photo = { uri: "file:///photo.jpg", width: 3, height: 4, mimeType: "image/jpeg" };

afterEach(() => currentCameraPanel()?.resolve(null));

describe("camera panel store", () => {
	it("tells the host when a panel opens and when it closes", async () => {
		const listener = vi.fn();
		const unsubscribe = subscribeCameraPanel(listener);
		expect(hasCameraPanelHost()).toBe(true);
		const taken = openCameraPanel({ base64: true });
		expect(listener).toHaveBeenCalledTimes(1);
		expect(currentCameraPanel()?.base64).toBe(true);
		currentCameraPanel()!.resolve(photo);
		expect(listener).toHaveBeenCalledTimes(2);
		expect(currentCameraPanel()).toBeNull();
		await expect(taken).resolves.toEqual(photo);
		unsubscribe();
		expect(hasCameraPanelHost()).toBe(false);
	});

	it("closes an open panel without a photo when another is asked for", async () => {
		const first = openCameraPanel({ base64: true });
		const firstRequest = currentCameraPanel()!;
		const second = openCameraPanel({ base64: false });
		const secondRequest = currentCameraPanel()!;
		await expect(first).resolves.toBeNull();
		expect(secondRequest.id).not.toBe(firstRequest.id);
		// The first request is settled: a late shutter on it reaches nobody.
		firstRequest.resolve(photo);
		expect(currentCameraPanel()).toBe(secondRequest);
		secondRequest.resolve(photo);
		await expect(second).resolves.toEqual(photo);
	});

	it("settles a request once", async () => {
		const taken = openCameraPanel({ base64: true });
		const request = currentCameraPanel()!;
		request.reject(new Error("failed"));
		request.resolve(photo);
		await expect(taken).rejects.toThrow("failed");
	});
});
