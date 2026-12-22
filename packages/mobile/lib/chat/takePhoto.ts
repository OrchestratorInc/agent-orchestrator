import * as ImagePicker from "expo-image-picker";
import { Alert, Linking } from "react-native";
import { beginPanelAsk, CAMERA_DENIED, CAMERA_UNAVAILABLE, endPanelAsk, hasAttachPanelHost, openCameraPanel, type CapturedPhoto } from "./attachPanelStore";
import { AoError } from "../../../shared/telemetry/ao-error";

export { CAMERA_CAPTURE_FAILED, CAMERA_DENIED, CAMERA_UNAVAILABLE, type CapturedPhoto } from "./attachPanelStore";

/**
 * Takes one photo to attach in the app's own camera panel (see ./CameraPanel),
 * which grows over the page it was asked from (out of the attach menu, when
 * that is where Camera was tapped) rather than leaving it for the system
 * camera's full-screen page. Asks for camera access first. Resolves to
 * the photo in a list, as the library pickers do, or to null when the panel is
 * closed without one. Rejects with a message ready to show when there is no
 * camera or access is refused; when it was refused before, so that the system
 * no longer asks, it offers Settings instead and resolves to null.
 *
 * `base64` reads the photo's data, for the chat composers, which send it
 * inline; New task reads the file itself.
 */
export async function takeAttachmentPhoto({ base64 }: { base64: boolean }): Promise<CapturedPhoto[] | null> {
	// Begun before the first await, so the attach menu that asked sees it at once.
	beginPanelAsk();
	try {
		if (!hasAttachPanelHost()) throw new AoError("CAMERA_UNAVAILABLE", CAMERA_UNAVAILABLE);
		// The system camera permission, which the panel's preview needs too.
		// Checked before it is asked for: on Android asking always starts the
		// system's permission page, granted or not, and the page taking focus
		// for that moment puts the keyboard down under the panel.
		const known = await ImagePicker.getCameraPermissionsAsync();
		const permission = known.granted ? known : await ImagePicker.requestCameraPermissionsAsync();
		if (!permission.granted && refusedForGood(known) && refusedForGood(permission)) {
			offerCameraSettings();
			return null;
		}
		if (!permission.granted) throw new AoError("CAMERA_PERMISSION_DENIED", CAMERA_DENIED);
		const photo = await openCameraPanel({ base64 });
		return photo ? [photo] : null;
	} finally {
		endPanelAsk();
	}
}

/**
 * Whether the system will no longer ask for the camera. Read both before and
 * after asking: before alone, Android says the same of an "Only this time"
 * that has run out, which it does still ask about.
 */
function refusedForGood({ status, canAskAgain }: ImagePicker.CameraPermissionResponse): boolean {
	return status === ImagePicker.PermissionStatus.DENIED && !canAskAgain;
}

function offerCameraSettings() {
	Alert.alert("Camera access is off", "Turn it on in Settings to take a photo.", [
		{ text: "Not now", style: "cancel" },
		{ text: "Open Settings", onPress: () => void Linking.openSettings().catch(() => {}) },
	]);
}
