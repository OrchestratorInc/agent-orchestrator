import * as Device from "expo-device";
import * as ImagePicker from "expo-image-picker";
import { Platform } from "react-native";

export const CAMERA_UNAVAILABLE = "Camera isn't available on this device.";
export const CAMERA_DENIED = "Camera access is off for Orchestrator. Turn it on in Settings to take a photo.";

/**
 * Opens the system camera for one photo to attach, after asking for camera
 * access. Resolves to the photo in a list, as the library pickers do, or to
 * null when the camera is closed without one. Rejects with a message ready to
 * show when there is no camera or no access.
 */
export async function takeAttachmentPhoto({ base64 }: { base64: boolean }): Promise<ImagePicker.ImagePickerAsset[] | null> {
	// UIImagePickerController raises an Objective-C exception, which takes the
	// app down, when asked for a camera the device lacks: an iOS simulator.
	if (Platform.OS === "ios" && !Device.isDevice) throw new Error(CAMERA_UNAVAILABLE);
	const permission = await ImagePicker.requestCameraPermissionsAsync();
	if (!permission.granted) throw new Error(CAMERA_DENIED);
	try {
		const result = await ImagePicker.launchCameraAsync({ mediaTypes: ["images"], quality: 0.82, base64 });
		return result.canceled ? null : result.assets;
	} catch (cause) {
		// Android hands the photo to a camera app; with none installed there is
		// nothing to open.
		if ((cause as { code?: unknown } | undefined)?.code === "ERR_MISSING_ACTIVITY_TO_HANDLE_INTENT") throw new Error(CAMERA_UNAVAILABLE);
		throw cause;
	}
}
