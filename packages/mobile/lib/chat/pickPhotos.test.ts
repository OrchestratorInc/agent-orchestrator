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
		const chosen = pickAttachmentPhotos({ base64: true, selectionLimit: 4 });
		// Synchronously: the attach menu checks right after the tap.
		expect(isAskingForPanel()).toBe(true);
		const panel = await openedPanel();
		expect(panel.kind).toBe("photos");
		expect(panel.base64).toBe(true);
		panel.deliver(photo);
		await expect(chosen).resolves.toEqual([photo]);
		expect(fixtures.launchImageLibraryAsync).not.toHaveBeenCalled();
		expect(isAskingForPanel()).toBe(false);
	});

	it("shows the panel on limited access too", async () => {
		fixtures.access = "limited";
		const chosen = pickAttachmentPhotos({ base64: true, selectionLimit: 4 });
		(await openedPanel()).resolve(null);
		await expect(chosen).resolves.toBeNull();
		expect(fixtures.launchImageLibraryAsync).not.toHaveBeenCalled();
	});

	it("opens the system picker for All Photos, with the caller's options", async () => {
		const chosen = pickAttachmentPhotos({ base64: false, selectionLimit: 3, compatible: true });
		(await openedPanel()).browse();
		await expect(chosen).resolves.toEqual(picked);
		expect(fixtures.launchImageLibraryAsync).toHaveBeenCalledWith({
			mediaTypes: ["images"],
			base64: false,
			quality: 0.82,
			allowsMultipleSelection: true,
			selectionLimit: 3,
			preferredAssetRepresentationMode: "compatible",
		});
	});

	it("goes straight to the system picker without access, letting the attach menu close first", async () => {
		fixtures.access = "none";
		await expect(pickAttachmentPhotos({ base64: true, selectionLimit: 4 })).resolves.toEqual(picked);
		expect(currentAttachPanel()).toBeNull();
		expect(fixtures.askedWhilePicking).toEqual([false]);
	});

	it("uses the system picker where there is no panel (Android)", async () => {
		fixtures.panelAvailable = false;
		await expect(pickAttachmentPhotos({ base64: true, selectionLimit: 4 })).resolves.toEqual(picked);
		expect(fixtures.launchImageLibraryAsync).toHaveBeenCalledWith(expect.not.objectContaining({ preferredAssetRepresentationMode: expect.anything() }));
	});

	it("uses the system picker when no panel host is mounted", async () => {
		unregister?.();
		unregister = undefined;
		await expect(pickAttachmentPhotos({ base64: true, selectionLimit: 4 })).resolves.toEqual(picked);
	});

	it("returns null when the system picker is cancelled", async () => {
		fixtures.panelAvailable = false;
		fixtures.launchImageLibraryAsync.mockResolvedValue({ canceled: true, assets: null });
		await expect(pickAttachmentPhotos({ base64: true, selectionLimit: 4 })).resolves.toBeNull();
		expect(isAskingForPanel()).toBe(false);
	});
});
