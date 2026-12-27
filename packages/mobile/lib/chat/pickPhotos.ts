import * as ImagePicker from "expo-image-picker";
import { beginPanelAsk, endPanelAsk, hasAttachPanelHost, openPhotoPanel, type CapturedPhoto } from "./attachPanelStore";
import { askForPhotoLibrary, PHOTO_PANEL_AVAILABLE } from "./photoLibrary";
import { videoPoster, type PickedVideo } from "./pickedVideo";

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

/**
 * Picks saved photos and videos to attach. On iOS, with access to the whole library, that
 * is the app's own recent photos panel (see ./PhotoPanel), which grows out of
 * the attach menu as the camera does; its All Photos opens the system picker.
 * With limited or no access the system picker opens straight away: it shows
 * every photo without needing access, where the panel would only ever have the
 * few that were shared once. Android always uses the system picker: Google Play keeps a
 * chat app out of the library itself. Resolves to null when nothing is picked.
 */
export async function pickAttachmentPhotos(options: PhotoPickOptions): Promise<(PickedPhoto | PickedVideo)[] | null> {
	// Begun before the first await, so the attach menu that asked sees it at once.
	beginPanelAsk();
	try {
		if (PHOTO_PANEL_AVAILABLE && hasAttachPanelHost()) {
			const access = await askForPhotoLibrary().catch(() => "none" as const);
			if (access === "all") {
				const choice = await openPhotoPanel({ base64: options.base64 });
				if (choice !== "library") return choice ? [choice] : null;
			}
		}
		// The attach menu closes as the system picker comes up over it.
		endPanelAsk();
		return await launchSystemPicker(options);
	} finally {
		endPanelAsk();
	}
}

async function launchSystemPicker({ base64, selectionLimit, compatible }: PhotoPickOptions): Promise<(ImagePicker.ImagePickerAsset | PickedVideo)[] | null> {
	const result = await ImagePicker.launchImageLibraryAsync({
		mediaTypes: ["images", "videos"],
		base64,
		quality: 0.82,
		allowsMultipleSelection: true,
		selectionLimit,
		...(compatible ? { preferredAssetRepresentationMode: ImagePicker.UIImagePickerPreferredAssetRepresentationMode.Compatible } : {}),
	});
	return result.canceled ? null : Promise.all(result.assets.map((asset) => asset.type === "video" ? pickedVideo(asset) : asset));
}

async function pickedVideo(asset: ImagePicker.ImagePickerAsset): Promise<PickedVideo> {
	const mimeType = asset.mimeType || "video/mp4";
	return {
		kind: "video",
		uri: asset.uri,
		width: asset.width,
		height: asset.height,
		mimeType,
		fileName: asset.fileName || `video.${mimeType === "video/quicktime" ? "mov" : "mp4"}`,
		bytes: asset.fileSize ?? 0,
		seconds: asset.duration ? asset.duration / 1000 : null,
		poster: await videoPoster(asset.uri),
	};
}
