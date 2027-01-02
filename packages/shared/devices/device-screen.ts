// What the device hub says about an iOS simulator's screen, on its input
// socket: a config frame on connect and again on every change (which display
// is lit, which way up it is, whether it folds), and the answers to fold
// requests. The geometry mirrors the hub's own viewer.

export type ScreenOrientation = "portrait" | "portrait_upside_down" | "landscape_left" | "landscape_right";
export type FoldPose = "closed" | "open";
/** Degrees clockwise the picture is turned to stand upright. */
export type ScreenTurn = 0 | 90 | -90 | 180;

export type ScreenConfig = {
	/** The stream's frame size, as it arrives. */
	width: number;
	height: number;
	orientation: ScreenOrientation;
	/** The lit display, for a device with more than one. */
	screenId?: number;
	/** The frames already arrive turned upright. */
	framesUpright: boolean;
	foldable: boolean;
	/** The hinge, in degrees: 0 closed, 180 open. */
	hingeAngle?: number;
};

const CONFIG = 130;
const FOLD_REPLY = 144;
const FOLD = 16;

const ORIENTATIONS: ScreenOrientation[] = ["portrait", "portrait_upside_down", "landscape_left", "landscape_right"];

const record = (value: unknown): Record<string, unknown> | undefined => (value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined);
const finite = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) ? value : undefined);

function config(value: unknown): ScreenConfig | undefined {
	const c = record(value);
	const width = finite(c?.width);
	const height = finite(c?.height);
	if (!c || !width || !height || width <= 0 || height <= 0) return undefined;
	const orientation = ORIENTATIONS.find((o) => o === c.orientation) ?? "portrait";
	// What the simulator reports now, ahead of the last angle the hub was asked for.
	const hingeAngle = finite(record(c.observedDeviceState)?.hingeAngle) ?? finite(c.hingeAngle);
	return {
		width,
		height,
		orientation,
		screenId: finite(c.screenId),
		framesUpright: c.framesUpright === true,
		foldable: c.supportsHingeAngle === true,
		hingeAngle,
	};
}

export type HubMessage = { kind: "config"; config: ScreenConfig } | { kind: "fold"; requestId: number; ok: boolean; error?: string };

/** Reads a message the hub sent on the input socket; undefined for any other. */
export function readHubMessage(data: unknown): HubMessage | undefined {
	if (!(data instanceof ArrayBuffer) || data.byteLength < 2) return undefined;
	const bytes = new Uint8Array(data);
	if (bytes[0] !== CONFIG && bytes[0] !== FOLD_REPLY) return undefined;
	let body: unknown;
	try {
		body = JSON.parse(new TextDecoder().decode(bytes.subarray(1)));
	} catch {
		return undefined;
	}
	if (bytes[0] === CONFIG) {
		const parsed = config(body);
		return parsed ? { kind: "config", config: parsed } : undefined;
	}
	const reply = record(body);
	const requestId = finite(reply?.requestId);
	if (requestId === undefined) return undefined;
	return { kind: "fold", requestId, ok: reply?.ok === true, error: typeof reply?.error === "string" ? reply.error : undefined };
}

/**
 * How far to turn the picture so it stands upright, as the hub's viewer does:
 * the simulator sends its display as it is wired, portrait, while iOS draws a
 * landscape window across it (iPhone Duo opened, an iPhone turned on its side).
 * Frames that already arrive landscape are left as they are.
 */
export function screenTurn(screen?: ScreenConfig): ScreenTurn {
	if (!screen || screen.framesUpright) return 0;
	const turn: ScreenTurn = screen.orientation === "landscape_left" ? 90 : screen.orientation === "landscape_right" ? -90 : screen.orientation === "portrait_upside_down" ? 180 : 0;
	if (turn === 180) return turn;
	return turn !== 0 && screen.width <= screen.height ? turn : 0;
}

/** A point on the turned picture (0..1 of what is shown), as 0..1 of the stream's own frame. */
export function rawPoint(turn: ScreenTurn, x: number, y: number): { x: number; y: number } {
	switch (turn) {
		case 90:
			return { x: y, y: 1 - x };
		case -90:
			return { x: 1 - y, y: x };
		case 180:
			return { x: 1 - x, y: 1 - y };
		default:
			return { x, y };
	}
}

/** The fold pose the hinge is in, or none part of the way. */
export function foldPose(screen?: ScreenConfig): FoldPose | undefined {
	const angle = screen?.foldable ? screen.hingeAngle : undefined;
	if (angle === undefined) return undefined;
	if (angle <= 10) return "closed";
	if (angle >= 170) return "open";
	return undefined;
}

/** A request to fold or unfold the device; the hub answers with its id. */
export function encodeFold(requestId: number, pose: FoldPose): Uint8Array<ArrayBuffer> {
	const json = new TextEncoder().encode(JSON.stringify({ requestId, command: { control: "pose", value: pose } }));
	const out = new Uint8Array(json.length + 1);
	out[0] = FOLD;
	out.set(json, 1);
	return out;
}
