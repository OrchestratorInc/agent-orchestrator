import { beforeEach, describe, expect, it, vi } from "vitest";

const fixtures = vi.hoisted(() => ({
	platform: { OS: "ios" as "ios" | "android" },
	device: { isDevice: true },
	requestCameraPermissionsAsync: vi.fn(),
	launchCameraAsync: vi.fn(),
}));
vi.mock("react-native", () => ({ Platform: fixtures.platform }));
vi.mock("expo-device", () => fixtures.device);
vi.mock("expo-image-picker", () => ({
	requestCameraPermissionsAsync: fixtures.requestCameraPermissionsAsync,
	launchCameraAsync: fixtures.launchCameraAsync,
}));

import { CAMERA_DENIED, CAMERA_UNAVAILABLE, takeAttachmentPhoto } from "./takePhoto";

const photo = { uri: "file:///photo.jpg", width: 4032, height: 3024, mimeType: "image/jpeg", base64: "aGVsbG8=" };

beforeEach(() => {
	fixtures.platform.OS = "ios";
	fixtures.device.isDevice = true;
	fixtures.requestCameraPermissionsAsync.mockReset().mockResolvedValue({ granted: true });
	fixtures.launchCameraAsync.mockReset().mockResolvedValue({ canceled: false, assets: [photo] });
});

describe("takeAttachmentPhoto", () => {
	it("asks for the camera, then opens it for one still photo in the composers' quality", async () => {
		await expect(takeAttachmentPhoto({ base64: true })).resolves.toEqual([photo]);
		expect(fixtures.requestCameraPermissionsAsync).toHaveBeenCalledOnce();
		expect(fixtures.launchCameraAsync).toHaveBeenCalledWith({ mediaTypes: ["images"], quality: 0.82, base64: true });
	});

	it("leaves the photo's data unread when the caller reads the file itself", async () => {
		await takeAttachmentPhoto({ base64: false });
		expect(fixtures.launchCameraAsync).toHaveBeenCalledWith({ mediaTypes: ["images"], quality: 0.82, base64: false });
	});

	it("resolves to null when the camera is closed without a photo", async () => {
		fixtures.launchCameraAsync.mockResolvedValue({ canceled: true, assets: null });
		await expect(takeAttachmentPhoto({ base64: true })).resolves.toBeNull();
	});

	// UIImagePickerController raises an Objective-C exception, which crashes the
	// app, when it is opened on a camera a simulator does not have.
	it("never opens the camera on an iOS simulator", async () => {
		fixtures.device.isDevice = false;
		await expect(takeAttachmentPhoto({ base64: true })).rejects.toThrow(CAMERA_UNAVAILABLE);
		expect(fixtures.requestCameraPermissionsAsync).not.toHaveBeenCalled();
		expect(fixtures.launchCameraAsync).not.toHaveBeenCalled();
	});

	// The emulator's camera app answers the intent; a missing one is reported, not a crash.
	it("tries the camera on an Android emulator", async () => {
		fixtures.platform.OS = "android";
		fixtures.device.isDevice = false;
		await expect(takeAttachmentPhoto({ base64: true })).resolves.toEqual([photo]);
	});

	it("says camera access is off when it is refused, without opening the camera", async () => {
		fixtures.requestCameraPermissionsAsync.mockResolvedValue({ granted: false, canAskAgain: false });
		await expect(takeAttachmentPhoto({ base64: true })).rejects.toThrow(CAMERA_DENIED);
		expect(fixtures.launchCameraAsync).not.toHaveBeenCalled();
	});

	it("says there is no camera when Android has no app to take the photo", async () => {
		fixtures.platform.OS = "android";
		fixtures.launchCameraAsync.mockRejectedValue(Object.assign(new Error("Failed to resolve activity to handle the intent of type 'image/*'"), { code: "ERR_MISSING_ACTIVITY_TO_HANDLE_INTENT" }));
		await expect(takeAttachmentPhoto({ base64: true })).rejects.toThrow(CAMERA_UNAVAILABLE);
	});

	it("passes any other camera failure through", async () => {
		const failure = new Error("Failed to write the photo");
		fixtures.launchCameraAsync.mockRejectedValue(failure);
		await expect(takeAttachmentPhoto({ base64: true })).rejects.toBe(failure);
	});
});
