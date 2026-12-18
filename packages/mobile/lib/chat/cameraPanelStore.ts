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

/** A box on screen, in window coordinates. */
export type WindowRect = { x: number; y: number; width: number; height: number };

/**
 * Where the camera grows from and goes back to: the attach menu's card, as it
 * was drawn when Camera was tapped, and the composer's plus that opened it.
 */
export type CameraOrigin = {
	card: WindowRect;
	/** The card's corner radius and fill, so the panel starts as the card. */
	cardCorner: number;
	cardColor: string;
	/** Where the plus is now. It moves when the keyboard goes down. */
	measureButton(): Promise<WindowRect | null>;
	/** The plus's fill, so the panel ends as the plus. */
	buttonColor: string;
};

/** The camera panel's one open request. Settling it closes the panel. */
export type CameraPanelRequest = {
	/** Tells one opening of the panel from the next. */
	id: number;
	base64: boolean;
	/** Null when the camera was opened from anywhere but the attach menu. */
	origin: CameraOrigin | null;
	/** Settles the request and closes the panel. */
	resolve(photo: CapturedPhoto | null): void;
	reject(error: Error): void;
	/**
	 * Hands the photo to the composer while the panel stays up, so the panel
	 * can carry it to the tile it becomes. A later resolve only closes.
	 */
	deliver(photo: CapturedPhoto): void;
};

let current: CameraPanelRequest | null = null;
let nextId = 1;
let handedOrigin: CameraOrigin | null = null;
let asking = false;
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
		let settled = false;
		const answer = (finish: () => void) => {
			if (settled) return;
			settled = true;
			finish();
		};
		const close = () => {
			if (current !== request) return;
			current = null;
			emit();
		};
		const request: CameraPanelRequest = {
			id: nextId++,
			base64,
			origin: handedOrigin,
			resolve: (photo) => {
				close();
				answer(() => resolve(photo));
			},
			reject: (error) => {
				close();
				answer(() => reject(error));
			},
			deliver: (photo) => answer(() => resolve(photo)),
		};
		handedOrigin = null;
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

let hosts = 0;

/** The panel's host registers while it is mounted; returns its unregister. */
export function registerCameraPanelHost(): () => void {
	hosts += 1;
	let registered = true;
	return () => {
		if (!registered) return;
		registered = false;
		hosts -= 1;
	};
}

/** Whether a panel host is mounted to answer a request. */
export function hasCameraPanelHost(): boolean {
	return hosts > 0;
}

/**
 * The attach menu hands the camera where it should grow from, just before it
 * asks the composer for a photo. The next panel to open takes it.
 */
export function handCameraOrigin(origin: CameraOrigin | null) {
	handedOrigin = origin;
}

/**
 * Brackets takeAttachmentPhoto, permission prompt included, so the attach
 * menu can tell a camera that is on its way from a tap that opened nothing
 * (a full composer, a refused permission) and close itself.
 */
export function beginCameraAsk() {
	asking = true;
	emit();
}

export function endCameraAsk() {
	asking = false;
	handedOrigin = null;
	emit();
}

/** Whether a photo is being asked for: the permission prompt or the panel is up. */
export function isAskingForCamera(): boolean {
	return asking;
}
