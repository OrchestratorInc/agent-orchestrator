import * as ImagePicker from "expo-image-picker";
import { beginPanelAsk, endPanelAsk, hasAttachPanelHost, openPhotoPanel, type CapturedPhoto } from "./attachPanelStore";
import { askForPhotoLibrary, PHOTO_PANEL_AVAILABLE } from "./photoLibrary";
import type { ComposerImageAsset } from "./composerImages";
import { pickWithPreviews } from "./pickedPhotos";
import type { PickedVideo } from "./pickedVideo";

/** A photo from the panel or the system picker, in the shape the composers' image gates read. */
export type PickedPhoto = CapturedPhoto | ImagePicker.ImagePickerAsset;

export type PhotoPickOptions = {
	/** Reads a photo's data, for the chat composers, which send it inline. */
	base64: boolean;
	/** How many the system picker may return; the panel takes one. */
	selectionLimit: number;
	/** Asks the system picker for a JPEG rather than the library's HEIC original. */
	compatible?: boolean;
};

type PhotoPreview = (assets: ComposerImageAsset[]) => void;
type PhotoPick = { picked: (PickedPhoto | PickedVideo)[] | null; previewed: boolean };

/**
 * Picks saved photos and videos to attach. On iOS, with access to the whole library, that
 * is the app's own recent photos panel (see ./PhotoPanel), which grows out of
 * the attach menu as the camera does; its All Photos opens the system picker.
 * With limited or no access the system picker opens straight away: it shows
 * every photo without needing access, where the panel would only ever have the
 * few that were shared once. Android always uses the system picker: Google Play keeps a
 * chat app out of the library itself. `picked` is null when
 * nothing is. The system picker's choices reach `preview` as soon as they are
 * made, each with a `prepare` that waits for its data; `previewed` says it was called.
 */
export async function pickAttachmentPhotos(options: PhotoPickOptions, preview: PhotoPreview): Promise<PhotoPick> {
	// Begun before the first await, so the attach menu that asked sees it at once.
	beginPanelAsk();
	try {
		if (PHOTO_PANEL_AVAILABLE && hasAttachPanelHost()) {
			const access = await askForPhotoLibrary().catch(() => "none" as const);
			if (access === "all") {
				const choice = await openPhotoPanel({ base64: options.base64 });
				if (choice !== "library") return { picked: choice ? [choice] : null, previewed: false };
			}
		}
		// The attach menu closes as the system picker comes up over it.
		endPanelAsk();
		return await launchSystemPicker(options, preview);
	} finally {
		endPanelAsk();
	}
}

async function launchSystemPicker({ base64, selectionLimit, compatible }: PhotoPickOptions, preview: PhotoPreview): Promise<PhotoPick> {
	const { assets, previewed } = await pickWithPreviews({
		mediaTypes: ["images", "videos"],
		base64,
		quality: 0.82,
		allowsMultipleSelection: true,
		selectionLimit,
		...(compatible ? { preferredAssetRepresentationMode: ImagePicker.UIImagePickerPreferredAssetRepresentationMode.Compatible } : {}),
	}, preview);
	return { picked: assets, previewed };
}
