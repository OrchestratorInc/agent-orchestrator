import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fixtures = vi.hoisted(() => ({
	requestCameraPermissionsAsync: vi.fn(),
	getCameraPermissionsAsync: vi.fn(),
	alert: vi.fn(),
	openSettings: vi.fn(),
}));
vi.mock("react-native", () => ({ Alert: { alert: fixtures.alert }, Linking: { openSettings: fixtures.openSettings } }));
vi.mock("expo-image-picker", () => ({
	PermissionStatus: { DENIED: "denied" },
	requestCameraPermissionsAsync: fixtures.requestCameraPermissionsAsync,
	getCameraPermissionsAsync: fixtures.getCameraPermissionsAsync,
}));

import { currentAttachPanel, isAskingForPanel, registerAttachPanelHost } from "./attachPanelStore";
import { CAMERA_CAPTURE_FAILED, CAMERA_DENIED, CAMERA_UNAVAILABLE, takeAttachmentPhoto } from "./takePhoto";

const photo = { uri: "file:///photo.jpg", width: 3024, height: 4032, mimeType: "image/jpeg", base64: "aGVsbG8=" };

/** Refused, and the system won't ask again. */
const REFUSED = { granted: false, status: "denied", canAskAgain: false };

/** Stands in for the mounted AttachPanelHost. */
let unsubscribeHost: (() => void) | undefined;

/** Waits for the panel request the permission prompt leads to. */
async function openedPanel() {
	await vi.waitFor(() => expect(currentAttachPanel()).not.toBeNull());
	return currentAttachPanel()!;
}

beforeEach(() => {
	fixtures.requestCameraPermissionsAsync.mockReset().mockResolvedValue({ granted: true, status: "granted", canAskAgain: true });
	fixtures.getCameraPermissionsAsync.mockReset().mockResolvedValue({ granted: false, status: "undetermined", canAskAgain: true });
	fixtures.alert.mockReset();
	fixtures.openSettings.mockReset().mockResolvedValue(undefined);
	unsubscribeHost = registerAttachPanelHost();
});
afterEach(() => {
	currentAttachPanel()?.resolve(null);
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
		expect(currentAttachPanel()).toBeNull();
	});

	it("doesn't ask again once access is granted: on Android asking takes the keyboard down", async () => {
		fixtures.getCameraPermissionsAsync.mockResolvedValue({ granted: true });
		const taking = takeAttachmentPhoto({ base64: true });
		await vi.waitFor(() => expect(currentAttachPanel()).not.toBeNull());
		expect(fixtures.requestCameraPermissionsAsync).not.toHaveBeenCalled();
		currentAttachPanel()!.resolve(null);
		await expect(taking).resolves.toBeNull();
	});

	it("is asking for a photo from the first moment until the panel closes", async () => {
		const taken = takeAttachmentPhoto({ base64: true });
		// Synchronously: the attach menu checks right after the tap.
		expect(isAskingForPanel()).toBe(true);
		(await openedPanel()).resolve(null);
		await taken;
		expect(isAskingForPanel()).toBe(false);
	});

	it("stops asking when access is refused", async () => {
		fixtures.requestCameraPermissionsAsync.mockResolvedValue(REFUSED);
		await expect(takeAttachmentPhoto({ base64: true })).rejects.toThrow(CAMERA_DENIED);
		expect(isAskingForPanel()).toBe(false);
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
		fixtures.requestCameraPermissionsAsync.mockResolvedValue(REFUSED);
		await expect(takeAttachmentPhoto({ base64: true })).rejects.toThrow(CAMERA_DENIED);
		expect(currentAttachPanel()).toBeNull();
	});

	it("offers Settings, rather than a notice, once the system no longer asks", async () => {
		fixtures.getCameraPermissionsAsync.mockResolvedValue(REFUSED);
		fixtures.requestCameraPermissionsAsync.mockResolvedValue(REFUSED);
		await expect(takeAttachmentPhoto({ base64: true })).resolves.toBeNull();
		expect(currentAttachPanel()).toBeNull();
		expect(isAskingForPanel()).toBe(false);
		expect(fixtures.alert).toHaveBeenCalledOnce();
		const buttons = fixtures.alert.mock.calls[0][2] as { text: string; onPress?: () => void }[];
		expect(fixtures.openSettings).not.toHaveBeenCalled();
		buttons.find((button) => button.text === "Open Settings")!.onPress!();
		expect(fixtures.openSettings).toHaveBeenCalledOnce();
	});

	it("leaves Settings out of it when the person has only just refused", async () => {
		fixtures.requestCameraPermissionsAsync.mockResolvedValue(REFUSED);
		await expect(takeAttachmentPhoto({ base64: true })).rejects.toThrow(CAMERA_DENIED);
		// Android reads as refused for good once an "Only this time" runs out, yet still asks.
		fixtures.getCameraPermissionsAsync.mockResolvedValue(REFUSED);
		fixtures.requestCameraPermissionsAsync.mockResolvedValue({ ...REFUSED, canAskAgain: true });
		await expect(takeAttachmentPhoto({ base64: true })).rejects.toThrow(CAMERA_DENIED);
		expect(fixtures.alert).not.toHaveBeenCalled();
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
