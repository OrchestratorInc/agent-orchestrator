import { isPickedVideo, type PickedVideo } from "./pickedVideo";

export const CAMERA_UNAVAILABLE = "Camera isn't available on this device.";
export const CAMERA_DENIED = "Camera access is off for Orchestrator. Turn it on in Settings to take a photo.";
export const CAMERA_CAPTURE_FAILED = "Couldn't take the photo. Try again.";

/** A photo from the camera or photos panel, in the shape the composers' image gates read. */
export type CapturedPhoto = {
	uri: string;
	width: number;
	height: number;
	mimeType: string;
	/** Only when the request asked for it. */
	base64?: string | null;
	/** The library's name for a chosen photo; none for one just taken. */
	fileName?: string | null;
};

/** A box on screen, in window coordinates. */
export type WindowRect = { x: number; y: number; width: number; height: number };

/** The attach menu's card as it would be drawn now, and the way to open it there. */
export type MenuReturn = {
	card: WindowRect;
	corner: number;
	color: string;
	/** Opens the card where `card` says, already grown, its rows fading in. */
	open(): void;
};

/**
 * Where a panel grows from and goes back to: the attach menu's card, as it
 * was drawn when Camera or Photos was tapped, and the composer's plus that
 * opened it.
 */
export type PanelOrigin = {
	card: WindowRect;
	/** The card's corner radius and fill, so the panel starts as the card. */
	cardCorner: number;
	cardColor: string;
	/** Where the plus is now. It moves when the keyboard goes down. */
	measureButton(): Promise<WindowRect | null>;
	/** The plus's fill, so the panel ends as the plus. */
	buttonColor: string;
	/**
	 * Back to the menu: where its card would be drawn now (the plus moves when
	 * the keyboard goes down), or null when the menu can't open (the composer
	 * is gone, or attaching turned off).
	 */
	backToMenu(): Promise<MenuReturn | null>;
};

/** Which panel a request opens: the camera, or the recent photos grid. */
export type AttachPanelKind = "camera" | "photos";

/** What the photos panel answers: a photo or video, "library" for the full picker, or null. */
export type PhotoPanelChoice = CapturedPhoto | PickedVideo | "library" | null;

/** The one open panel's request. Settling it closes the panel. */
export type AttachPanelRequest = {
	/** Tells one opening of the panel from the next. */
	id: number;
	kind: AttachPanelKind;
	base64: boolean;
	/** Null when the panel was opened from anywhere but the attach menu. */
	origin: PanelOrigin | null;
	/** Settles the request and closes the panel. */
	resolve(photo: CapturedPhoto | PickedVideo | null): void;
	reject(error: Error): void;
	/**
	 * Hands the photo to the composer while the panel stays up, so the panel
	 * can carry it to the tile it becomes. A later resolve only closes.
	 */
	deliver(photo: CapturedPhoto | PickedVideo): void;
	/** The photos panel's "All Photos": closes and asks for the system picker. */
	browse(): void;
};

let current: AttachPanelRequest | null = null;
let nextId = 1;
let handedOrigin: PanelOrigin | null = null;
let asking = false;
let drawnId: number | null = null;
const listeners = new Set<() => void>();

function emit() {
	for (const listener of listeners) listener();
}

/**
 * Opens the camera panel (see ./CameraPanel) and resolves to the photo taken,
 * or null when it is closed without one. Only one panel is open at a time: a
 * new request closes the one before it, which resolves to null.
 */
export async function openCameraPanel({ base64 }: { base64: boolean }): Promise<CapturedPhoto | null> {
	const choice = await openPanel("camera", base64);
	return choice === "library" || (choice && isPickedVideo(choice)) ? null : choice;
}

/**
 * Opens the recent photos panel (see ./PhotoPanel) and resolves to the photo or video
 * chosen, "library" when All Photos was asked for, or null when it is closed.
 */
export function openPhotoPanel({ base64 }: { base64: boolean }): Promise<PhotoPanelChoice> {
	return openPanel("photos", base64);
}

function openPanel(kind: AttachPanelKind, base64: boolean): Promise<PhotoPanelChoice> {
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
		const request: AttachPanelRequest = {
			id: nextId++,
			kind,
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
			browse: () => {
				close();
				answer(() => resolve("library"));
			},
		};
		handedOrigin = null;
		current = request;
		emit();
	});
}

/**
 * The host says the open panel is on screen. Over the keyboard it is in a
 * window of its own, which can show a frame or more after the panel mounts:
 * the attach menu's card stays until then, so nothing blinks between them.
 */
export function markAttachPanelDrawn(id: number) {
	if (current?.id !== id || drawnId === id) return;
	drawnId = id;
	emit();
}

/** Whether the open panel is on screen (see markAttachPanelDrawn). */
export function isAttachPanelDrawn(): boolean {
	return current !== null && drawnId === current.id;
}

/** The open request, for the panel's host. */
export function currentAttachPanel(): AttachPanelRequest | null {
	return current;
}

export function subscribeAttachPanel(listener: () => void): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

let hosts = 0;

/** The panel's host registers while it is mounted; returns its unregister. */
export function registerAttachPanelHost(): () => void {
	hosts += 1;
	let registered = true;
	return () => {
		if (!registered) return;
		registered = false;
		hosts -= 1;
	};
}

/** Whether a panel host is mounted to answer a request. */
export function hasAttachPanelHost(): boolean {
	return hosts > 0;
}

/**
 * The attach menu hands a panel where it should grow from, just before it
 * asks the composer for a photo. The next panel to open takes it.
 */
export function handPanelOrigin(origin: PanelOrigin | null) {
	handedOrigin = origin;
}

/**
 * Brackets takeAttachmentPhoto and pickAttachmentPhotos, permission prompt
 * included, so the attach menu can tell a panel that is on its way from a tap
 * that opened nothing (a full composer, a refused permission) and close itself.
 */
export function beginPanelAsk() {
	asking = true;
	emit();
}

export function endPanelAsk() {
	asking = false;
	handedOrigin = null;
	emit();
}

/** Whether a photo is being asked for: a permission prompt, a panel or a picker is up. */
export function isAskingForPanel(): boolean {
	return asking;
}
