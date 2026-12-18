import * as ImagePicker from "expo-image-picker";
import { beginCameraAsk, CAMERA_DENIED, CAMERA_UNAVAILABLE, endCameraAsk, hasCameraPanelHost, openCameraPanel, type CapturedPhoto } from "./cameraPanelStore";

export { CAMERA_CAPTURE_FAILED, CAMERA_DENIED, CAMERA_UNAVAILABLE, type CapturedPhoto } from "./cameraPanelStore";

/**
 * Takes one photo to attach in the app's own camera panel (see ./CameraPanel),
 * which grows over the page it was asked from (out of the attach menu, when
 * that is where Camera was tapped) rather than leaving it for the system
 * camera's full-screen page. Asks for camera access first. Resolves to
 * the photo in a list, as the library pickers do, or to null when the panel is
 * closed without one. Rejects with a message ready to show when there is no
 * camera or no access.
 *
 * `base64` reads the photo's data, for the chat composers, which send it
 * inline; New task reads the file itself.
 */
export async function takeAttachmentPhoto({ base64 }: { base64: boolean }): Promise<CapturedPhoto[] | null> {
	// Begun before the first await, so the attach menu that asked sees it at once.
	beginCameraAsk();
	try {
		if (!hasCameraPanelHost()) throw new Error(CAMERA_UNAVAILABLE);
		// The system camera permission, which the panel's preview needs too.
		const permission = await ImagePicker.requestCameraPermissionsAsync();
		if (!permission.granted) throw new Error(CAMERA_DENIED);
		const photo = await openCameraPanel({ base64 });
		return photo ? [photo] : null;
	} finally {
		endCameraAsk();
	}
}
