import type { CapturedPhoto } from "./attachPanelStore";
import type { LibraryAccess, LibraryPage, LibraryPhoto } from "./photoLibrary.types";
import type { PickedVideo } from "./pickedVideo";
import { AoError } from "../../../shared/telemetry/ao-error";

// Android has no photos panel: Google Play only lets a chat app read photos
// through the system picker, which needs no access, so the library module is
// not linked there and nothing here reads the library (see ./photoLibrary.ios).

/** Whether this platform draws the app's own recent photos panel. */
export const PHOTO_PANEL_AVAILABLE = false;

export async function askForPhotoLibrary(): Promise<LibraryAccess> {
	return "none";
}

export async function recentPhotos(_after?: string | null): Promise<LibraryPage> {
	return { photos: [], next: null };
}

export async function readLibraryPhoto(_photo: LibraryPhoto, _options: { base64: boolean }): Promise<CapturedPhoto | PickedVideo> {
	throw new AoError("PHOTO_LIBRARY_UNAVAILABLE", "The photo library isn't available here.");
}
