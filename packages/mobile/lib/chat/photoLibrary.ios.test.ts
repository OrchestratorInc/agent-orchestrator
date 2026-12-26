import { beforeEach, describe, expect, it, vi } from "vitest";

const fixtures = vi.hoisted(() => ({
	requestPermissionsAsync: vi.fn(),
	getAssetsAsync: vi.fn(),
	manipulate: vi.fn(),
	saveAsync: vi.fn(),
	released: [] as string[],
}));
vi.mock("expo-media-library/legacy", () => ({
	requestPermissionsAsync: fixtures.requestPermissionsAsync,
	getAssetsAsync: fixtures.getAssetsAsync,
	MediaType: { photo: "photo" },
	SortBy: { creationTime: "creationTime" },
}));
vi.mock("expo-image-manipulator", () => ({
	ImageManipulator: { manipulate: fixtures.manipulate },
	SaveFormat: { JPEG: "jpeg" },
}));

import { askForPhotoLibrary, jpegName, LIBRARY_PAGE_SIZE, MAX_PHOTO_SIDE, readLibraryPhoto, recentPhotos } from "./photoLibrary.ios";

const asset = { id: "A1/L0/001", uri: "ph://A1/L0/001", width: 4032, height: 3024, filename: "IMG_0001.HEIC", mediaType: "photo", creationTime: 1, modificationTime: 1, duration: 0 };

beforeEach(() => {
	fixtures.released = [];
	fixtures.saveAsync.mockReset().mockResolvedValue({ uri: "file:///cache/out.jpg", width: 4032, height: 3024, base64: "aGVsbG8=" });
	fixtures.manipulate.mockReset().mockImplementation(() => ({
		renderAsync: async () => ({ saveAsync: fixtures.saveAsync, release: () => fixtures.released.push("image") }),
		release: () => fixtures.released.push("context"),
	}));
});

describe("photo library (iOS)", () => {
	it("asks for read access to photos only and reports how much was given", async () => {
		fixtures.requestPermissionsAsync.mockResolvedValue({ granted: true, accessPrivileges: "all" });
		await expect(askForPhotoLibrary()).resolves.toBe("all");
		expect(fixtures.requestPermissionsAsync).toHaveBeenCalledWith(false, ["photo"]);
		fixtures.requestPermissionsAsync.mockResolvedValue({ granted: true, accessPrivileges: "limited" });
		await expect(askForPhotoLibrary()).resolves.toBe("limited");
		fixtures.requestPermissionsAsync.mockResolvedValue({ granted: false, accessPrivileges: "none" });
		await expect(askForPhotoLibrary()).resolves.toBe("none");
	});

	it("pages through photos newest first", async () => {
		fixtures.getAssetsAsync.mockResolvedValue({ assets: [asset], endCursor: "A1/L0/001", hasNextPage: true, totalCount: 2 });
		await expect(recentPhotos()).resolves.toEqual({
			photos: [{ id: "A1/L0/001", uri: "ph://A1/L0/001", width: 4032, height: 3024, fileName: "IMG_0001.HEIC" }],
			next: "A1/L0/001",
		});
		expect(fixtures.getAssetsAsync).toHaveBeenCalledWith({ first: LIBRARY_PAGE_SIZE, after: undefined, mediaType: "photo", sortBy: [["creationTime", false]] });
		fixtures.getAssetsAsync.mockResolvedValue({ assets: [], endCursor: "", hasNextPage: false, totalCount: 2 });
		await expect(recentPhotos("A1/L0/001")).resolves.toEqual({ photos: [], next: null });
		expect(fixtures.getAssetsAsync).toHaveBeenLastCalledWith(expect.objectContaining({ after: "A1/L0/001" }));
	});

	it("reads a photo as a JPEG, with its data when asked, and lets the native image go", async () => {
		const photo = { id: asset.id, uri: asset.uri, width: 4032, height: 3024, fileName: "IMG_0001.HEIC" };
		await expect(readLibraryPhoto(photo, { base64: true })).resolves.toEqual({
			uri: "file:///cache/out.jpg",
			width: 4032,
			height: 3024,
			mimeType: "image/jpeg",
			base64: "aGVsbG8=",
			fileName: "IMG_0001.jpg",
		});
		expect(fixtures.manipulate).toHaveBeenCalledWith("ph://A1/L0/001", expect.anything());
		expect(fixtures.saveAsync).toHaveBeenCalledWith({ format: "jpeg", compress: 0.82, base64: true });
		expect(fixtures.released).toEqual(["image", "context"]);
	});

	it("decodes a large photo no bigger than an attachment can be, and reports the size it came out", async () => {
		fixtures.saveAsync.mockResolvedValue({ uri: "file:///cache/out.jpg", width: 4096, height: 3072, base64: null });
		const photo = { id: "x", uri: "ph://x", width: 8064, height: 6048, fileName: "IMG_0048.HEIC" };
		await expect(readLibraryPhoto(photo, { base64: false })).resolves.toMatchObject({ width: 4096, height: 3072 });
		expect(fixtures.manipulate).toHaveBeenCalledWith("ph://x", { maxWidth: MAX_PHOTO_SIDE, maxHeight: MAX_PHOTO_SIDE });
	});

	it("lets the native image go when saving fails", async () => {
		fixtures.saveAsync.mockRejectedValue(new Error("no space"));
		await expect(readLibraryPhoto({ id: "x", uri: "ph://x", width: 1, height: 1, fileName: "x.png" }, { base64: false })).rejects.toThrow("no space");
		expect(fixtures.released).toEqual(["image", "context"]);
	});

	it("names the JPEG after the original", () => {
		expect(jpegName("IMG_0001.HEIC")).toBe("IMG_0001.jpg");
		expect(jpegName("scan.final.png")).toBe("scan.final.jpg");
		expect(jpegName("noext")).toBe("noext.jpg");
		expect(jpegName("")).toBe("photo.jpg");
	});
});
