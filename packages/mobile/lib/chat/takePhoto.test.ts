import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fixtures = vi.hoisted(() => ({
	requestCameraPermissionsAsync: vi.fn(),
}));
vi.mock("expo-image-picker", () => ({
	requestCameraPermissionsAsync: fixtures.requestCameraPermissionsAsync,
}));

import { currentCameraPanel, isAskingForCamera, registerCameraPanelHost } from "./cameraPanelStore";
import { CAMERA_CAPTURE_FAILED, CAMERA_DENIED, CAMERA_UNAVAILABLE, takeAttachmentPhoto } from "./takePhoto";

const photo = { uri: "file:///photo.jpg", width: 3024, height: 4032, mimeType: "image/jpeg", base64: "aGVsbG8=" };

/** Stands in for the mounted CameraPanelHost. */
let unsubscribeHost: (() => void) | undefined;

/** Waits for the panel request the permission prompt leads to. */
async function openedPanel() {
	await vi.waitFor(() => expect(currentCameraPanel()).not.toBeNull());
	return currentCameraPanel()!;
}

beforeEach(() => {
	fixtures.requestCameraPermissionsAsync.mockReset().mockResolvedValue({ granted: true });
	unsubscribeHost = registerCameraPanelHost();
});
afterEach(() => {
	currentCameraPanel()?.resolve(null);
	unsubscribeHost?.();
});

describe("takeAttachmentPhoto", () => {
	it("asks for the camera, then opens the app's camera panel and returns the photo taken", async () => {
		const taken = takeAttachmentPhoto({ base64: true });
		const panel = await openedPanel();
		expect(fixtures.requestCameraPermissionsAsync).toHaveBeenCalledOnce();
		expect(panel.base64).toBe(true);
		panel.resolve(photo);
		await expect(taken).resolves.toEqual([photo]);
		expect(currentCameraPanel()).toBeNull();
	});

	it("is asking for a photo from the first moment until the panel closes", async () => {
		const taken = takeAttachmentPhoto({ base64: true });
		// Synchronously: the attach menu checks right after the tap.
		expect(isAskingForCamera()).toBe(true);
		(await openedPanel()).resolve(null);
		await taken;
		expect(isAskingForCamera()).toBe(false);
	});

	it("stops asking when access is refused", async () => {
		fixtures.requestCameraPermissionsAsync.mockResolvedValue({ granted: false });
		await expect(takeAttachmentPhoto({ base64: true })).rejects.toThrow(CAMERA_DENIED);
		expect(isAskingForCamera()).toBe(false);
	});

	it("leaves the photo's data unread when the caller reads the file itself", async () => {
		const taken = takeAttachmentPhoto({ base64: false });
		const panel = await openedPanel();
		expect(panel.base64).toBe(false);
		panel.resolve({ ...photo, base64: null });
		await taken;
	});

	it("resolves to null when the panel is closed without a photo", async () => {
		const taken = takeAttachmentPhoto({ base64: true });
		(await openedPanel()).resolve(null);
		await expect(taken).resolves.toBeNull();
	});

	it("says camera access is off, without opening the panel, when access is refused", async () => {
		fixtures.requestCameraPermissionsAsync.mockResolvedValue({ granted: false });
		await expect(takeAttachmentPhoto({ base64: true })).rejects.toThrow(CAMERA_DENIED);
		expect(currentCameraPanel()).toBeNull();
	});

	it("passes on why the panel couldn't take a photo", async () => {
		const taken = takeAttachmentPhoto({ base64: true });
		(await openedPanel()).reject(new Error(CAMERA_CAPTURE_FAILED));
		await expect(taken).rejects.toThrow(CAMERA_CAPTURE_FAILED);
	});

	it("says there is no camera, without asking for access, when no panel is mounted to open", async () => {
		unsubscribeHost?.();
		await expect(takeAttachmentPhoto({ base64: true })).rejects.toThrow(CAMERA_UNAVAILABLE);
		expect(fixtures.requestCameraPermissionsAsync).not.toHaveBeenCalled();
	});
});
