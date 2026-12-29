import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fixtures = vi.hoisted(() => ({
	panelAvailable: true,
	access: "all" as "all" | "limited" | "none",
	launchImageLibraryAsync: vi.fn(),
	askedWhilePicking: [] as boolean[],
}));
vi.mock("expo-image-picker", () => ({
	launchImageLibraryAsync: fixtures.launchImageLibraryAsync,
	UIImagePickerPreferredAssetRepresentationMode: { Compatible: "compatible" },
}));
vi.mock("expo-video", () => ({
	createVideoPlayer: () => ({ replaceAsync: async () => {}, generateThumbnailsAsync: async () => [{ release() {} }], release() {} }),
}));
vi.mock("expo-image-manipulator", () => ({
	ImageManipulator: { manipulate: () => ({ renderAsync: async () => ({ saveAsync: async () => ({ base64: "cG9zdGVy" }), release() {} }), release() {} }) },
	SaveFormat: { JPEG: "jpeg" },
}));
vi.mock("./photoLibrary", () => ({
	get PHOTO_PANEL_AVAILABLE() {
		return fixtures.panelAvailable;
	},
	askForPhotoLibrary: async () => fixtures.access,
}));

import { currentAttachPanel, isAskingForPanel, registerAttachPanelHost } from "./attachPanelStore";
import { pickAttachmentPhotos } from "./pickPhotos";

const photo = { uri: "file:///chosen.jpg", width: 3024, height: 4032, mimeType: "image/jpeg", base64: "aGVsbG8=", fileName: "IMG_0001.jpg" };
const picked = [{ uri: "file:///picked.jpg", width: 10, height: 10, mimeType: "image/jpeg" }];

const preview = vi.fn();

let unregister: (() => void) | undefined;
beforeEach(() => {
	fixtures.panelAvailable = true;
	fixtures.access = "all";
	fixtures.askedWhilePicking = [];
	fixtures.launchImageLibraryAsync.mockReset().mockImplementation(async () => {
		fixtures.askedWhilePicking.push(isAskingForPanel());
		return { canceled: false, assets: picked };
	});
	unregister = registerAttachPanelHost();
});
afterEach(() => {
	currentAttachPanel()?.resolve(null);
	unregister?.();
});

async function openedPanel() {
	await vi.waitFor(() => expect(currentAttachPanel()).not.toBeNull());
	return currentAttachPanel()!;
}

describe("pickAttachmentPhotos", () => {
	it("opens the recent photos panel and returns the photo chosen", async () => {
		const chosen = pickAttachmentPhotos({ base64: true, selectionLimit: 4 }, preview);
		// Synchronously: the attach menu checks right after the tap.
		expect(isAskingForPanel()).toBe(true);
		const panel = await openedPanel();
		expect(panel.kind).toBe("photos");
		expect(panel.base64).toBe(true);
		panel.deliver(photo);
		await expect(chosen).resolves.toEqual({ picked: [photo], previewed: false });
		expect(fixtures.launchImageLibraryAsync).not.toHaveBeenCalled();
		expect(isAskingForPanel()).toBe(false);
	});

	it("opens the system picker for All Photos, with the caller's options", async () => {
		const chosen = pickAttachmentPhotos({ base64: false, selectionLimit: 3, compatible: true }, preview);
		(await openedPanel()).browse();
		await expect(chosen).resolves.toEqual({ picked, previewed: false });
		expect(fixtures.launchImageLibraryAsync).toHaveBeenCalledWith({
			mediaTypes: ["images", "videos"],
			base64: false,
			quality: 0.82,
			allowsMultipleSelection: true,
			selectionLimit: 3,
			preferredAssetRepresentationMode: "compatible",
			localSelectionToken: expect.any(String),
		});
	});

	it.each(["limited", "none"] as const)("goes straight to the system picker, which shows every photo, on %s access, letting the attach menu close first", async (access) => {
		fixtures.access = access;
		await expect(pickAttachmentPhotos({ base64: true, selectionLimit: 4 }, preview)).resolves.toEqual({ picked, previewed: false });
		expect(currentAttachPanel()).toBeNull();
		expect(fixtures.askedWhilePicking).toEqual([false]);
	});

	it("uses the system picker where there is no panel (Android)", async () => {
		fixtures.panelAvailable = false;
		await expect(pickAttachmentPhotos({ base64: true, selectionLimit: 4 }, preview)).resolves.toEqual({ picked, previewed: false });
		expect(fixtures.launchImageLibraryAsync).toHaveBeenCalledWith(expect.not.objectContaining({ preferredAssetRepresentationMode: expect.anything() }));
	});

	it("uses the system picker when no panel host is mounted", async () => {
		unregister?.();
		unregister = undefined;
		await expect(pickAttachmentPhotos({ base64: true, selectionLimit: 4 }, preview)).resolves.toEqual({ picked, previewed: false });
	});

	it("hands a video back as a file to upload, beside the photos picked with it", async () => {
		fixtures.panelAvailable = false;
		const clip = { type: "video", uri: "file:///cache/clip.mov", width: 1920, height: 1080, mimeType: "video/quicktime", fileName: "IMG_0002.MOV", fileSize: 5_000_000, duration: 12_400, base64: null };
		fixtures.launchImageLibraryAsync.mockResolvedValue({ canceled: false, assets: [picked[0], clip] });
		await expect(pickAttachmentPhotos({ base64: true, selectionLimit: 4 }, preview)).resolves.toEqual({ previewed: false, picked: [
			picked[0],
			{ kind: "video", uri: "file:///cache/clip.mov", width: 1920, height: 1080, mimeType: "video/quicktime", fileName: "IMG_0002.MOV", bytes: 5_000_000, seconds: 12.4, poster: "data:image/jpeg;base64,cG9zdGVy" },
		] });
	});

	it("returns null when the system picker is cancelled", async () => {
		fixtures.panelAvailable = false;
		fixtures.launchImageLibraryAsync.mockResolvedValue({ canceled: true, assets: null });
		await expect(pickAttachmentPhotos({ base64: true, selectionLimit: 4 }, preview)).resolves.toEqual({ picked: null, previewed: false });
		expect(isAskingForPanel()).toBe(false);
	});
});
