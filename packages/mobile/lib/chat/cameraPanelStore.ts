export const CAMERA_UNAVAILABLE = "Camera isn't available on this device.";
export const CAMERA_DENIED = "Camera access is off for Orchestrator. Turn it on in Settings to take a photo.";
export const CAMERA_CAPTURE_FAILED = "Couldn't take the photo. Try again.";

/** A photo taken in the camera panel, in the shape the composers' image gates read. */
export type CapturedPhoto = {
	uri: string;
	width: number;
	height: number;
	mimeType: string;
	/** Only when the request asked for it. */
	base64?: string | null;
};

/** The camera panel's one open request. Settling it closes the panel. */
export type CameraPanelRequest = {
	/** Tells one opening of the panel from the next. */
	id: number;
	base64: boolean;
	resolve(photo: CapturedPhoto | null): void;
	reject(error: Error): void;
};

let current: CameraPanelRequest | null = null;
let nextId = 1;
const listeners = new Set<() => void>();

function emit() {
	for (const listener of listeners) listener();
}

/**
 * Opens the camera panel (see ./CameraPanel) and resolves to the photo taken,
 * or null when it is closed without one. Only one panel is open at a time: a
 * new request closes the one before it, which resolves to null.
 */
export function openCameraPanel({ base64 }: { base64: boolean }): Promise<CapturedPhoto | null> {
	current?.resolve(null);
	return new Promise((resolve, reject) => {
		const settle = (finish: () => void) => {
			if (current !== request) return;
			current = null;
			emit();
			finish();
		};
		const request: CameraPanelRequest = {
			id: nextId++,
			base64,
			resolve: (photo) => settle(() => resolve(photo)),
			reject: (error) => settle(() => reject(error)),
		};
		current = request;
		emit();
	});
}

/** The open request, for the panel's host. */
export function currentCameraPanel(): CameraPanelRequest | null {
	return current;
}

export function subscribeCameraPanel(listener: () => void): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

/** Whether a panel host is mounted to answer a request. */
export function hasCameraPanelHost(): boolean {
	return listeners.size > 0;
}
