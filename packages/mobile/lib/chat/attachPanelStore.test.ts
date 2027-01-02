import { afterEach, describe, expect, it, vi } from "vitest";
import { beginPanelAsk, currentAttachPanel, endPanelAsk, handPanelOrigin, hasAttachPanelHost, openCameraPanel, openPhotoPanel, registerAttachPanelHost, subscribeAttachPanel, type PanelOrigin } from "./attachPanelStore";

const photo = { uri: "file:///photo.jpg", width: 3, height: 4, mimeType: "image/jpeg" };

afterEach(() => currentAttachPanel()?.resolve(null));

describe("attach panel store", () => {
	it("tells the host when a panel opens and when it closes", async () => {
		const listener = vi.fn();
		const unsubscribe = subscribeAttachPanel(listener);
		const taken = openCameraPanel({ base64: true });
		expect(listener).toHaveBeenCalledTimes(1);
		expect(currentAttachPanel()?.base64).toBe(true);
		currentAttachPanel()!.resolve(photo);
		expect(listener).toHaveBeenCalledTimes(2);
		expect(currentAttachPanel()).toBeNull();
		await expect(taken).resolves.toEqual(photo);
		unsubscribe();
	});

	it("counts the mounted hosts, not everyone listening", () => {
		const unsubscribe = subscribeAttachPanel(() => {});
		expect(hasAttachPanelHost()).toBe(false);
		const unregister = registerAttachPanelHost();
		expect(hasAttachPanelHost()).toBe(true);
		unregister();
		unregister();
		expect(hasAttachPanelHost()).toBe(false);
		unsubscribe();
	});

	it("gives the attach menu's origin to the next panel only", async () => {
		const origin: PanelOrigin = { card: { x: 16, y: 600, width: 248, height: 184 }, cardCorner: 28, cardColor: "#27272a", measureButton: async () => null, buttonColor: "#27272a", backToMenu: async () => null };
		handPanelOrigin(origin);
		const first = openCameraPanel({ base64: true });
		expect(currentAttachPanel()?.origin).toBe(origin);
		currentAttachPanel()!.resolve(null);
		await first;
		const second = openCameraPanel({ base64: true });
		expect(currentAttachPanel()?.origin).toBeNull();
		currentAttachPanel()!.resolve(null);
		await second;
	});

	it("drops a handed origin when the ask ends without a panel", () => {
		handPanelOrigin({ card: { x: 0, y: 0, width: 1, height: 1 }, cardCorner: 0, cardColor: "", measureButton: async () => null, buttonColor: "", backToMenu: async () => null });
		beginPanelAsk();
		endPanelAsk();
		void openCameraPanel({ base64: true });
		expect(currentAttachPanel()?.origin).toBeNull();
	});

	it("closes an open panel without a photo when another is asked for", async () => {
		const first = openCameraPanel({ base64: true });
		const firstRequest = currentAttachPanel()!;
		const second = openCameraPanel({ base64: false });
		const secondRequest = currentAttachPanel()!;
		await expect(first).resolves.toBeNull();
		expect(secondRequest.id).not.toBe(firstRequest.id);
		// The first request is settled: a late shutter on it reaches nobody.
		firstRequest.resolve(photo);
		expect(currentAttachPanel()).toBe(secondRequest);
		secondRequest.resolve(photo);
		await expect(second).resolves.toEqual(photo);
	});

	it("settles a request once", async () => {
		const taken = openCameraPanel({ base64: true });
		const request = currentAttachPanel()!;
		request.reject(new Error("failed"));
		request.resolve(photo);
		await expect(taken).rejects.toThrow("failed");
	});

	it("hands the photo over while the panel stays up, and closes it later without a second answer", async () => {
		const listener = vi.fn();
		const unsubscribe = subscribeAttachPanel(listener);
		const taken = openCameraPanel({ base64: true });
		const request = currentAttachPanel()!;
		request.deliver(photo);
		await expect(taken).resolves.toEqual(photo);
		expect(currentAttachPanel()).toBe(request);
		request.resolve(null);
		expect(currentAttachPanel()).toBeNull();
		await expect(taken).resolves.toEqual(photo);
		unsubscribe();
	});

	it("opens the photos panel and answers All Photos as the library", async () => {
		const chosen = openPhotoPanel({ base64: false });
		const request = currentAttachPanel()!;
		expect(request.kind).toBe("photos");
		expect(request.base64).toBe(false);
		request.browse();
		expect(currentAttachPanel()).toBeNull();
		await expect(chosen).resolves.toBe("library");
	});

	it("opens the camera as the camera kind", async () => {
		const taken = openCameraPanel({ base64: true });
		expect(currentAttachPanel()?.kind).toBe("camera");
		currentAttachPanel()!.resolve(null);
		await expect(taken).resolves.toBeNull();
	});
});
