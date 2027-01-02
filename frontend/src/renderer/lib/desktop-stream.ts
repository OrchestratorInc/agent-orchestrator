import { isMacPlatform } from "./platform";

const FRAME_HEADER_BYTES = 20;
export const RETRY_BASE_MS = 1_000;
export const RETRY_MAX_MS = 60_000;
/** A stream with no message (frame, state or pong) for this long is dead. */
export const DEAD_LINK_MS = 10_000;
const MODIFIER_KEYS = new Set(["Shift", "Control", "Alt", "Meta", "AltGraph", "CapsLock", "Fn"]);

export type DesktopFrame = {
	seq: number;
	x: number;
	y: number;
	w: number;
	h: number;
	fullW: number;
	fullH: number;
	bitmap: Promise<ImageBitmap | null>;
};

/** One changed part of a Cloud machine's screen, as its host sends it. */
export function readDesktopFrame(data: unknown): DesktopFrame | undefined {
	if (!(data instanceof ArrayBuffer) || data.byteLength < FRAME_HEADER_BYTES) return undefined;
	const view = new DataView(data);
	const fullW = view.getUint16(16, false);
	const fullH = view.getUint16(18, false);
	const blob = new Blob([data.slice(FRAME_HEADER_BYTES)], { type: "image/jpeg" });
	return {
		seq: view.getUint32(4, false),
		x: view.getUint16(8, false),
		y: view.getUint16(10, false),
		w: view.getUint16(12, false),
		h: view.getUint16(14, false),
		fullW,
		fullH,
		bitmap: fullW > 0 && fullH > 0 && typeof createImageBitmap === "function"
			? createImageBitmap(blob).catch(() => null)
			: Promise.resolve(null),
	};
}

type KeyPress = { key: string; code: string; metaKey: boolean; repeat: boolean };
type SendInput = (message: Record<string, unknown>) => void;

/** The keys a person holds down on a Cloud machine's screen, each with the key it was pressed as. */
export class DesktopKeys {
	private readonly pressed = new Map<string, string>();

	down(event: KeyPress, send: SendInput): void {
		if (event.repeat) return;
		// macOS sends no key-up for a key pressed while Cmd is held, so it is tapped.
		if (event.metaKey && !MODIFIER_KEYS.has(event.key)) {
			send({ type: "key", key: event.key, down: true });
			send({ type: "key", key: event.key, down: false });
			return;
		}
		const code = event.code || event.key;
		if (this.pressed.has(code)) return;
		this.pressed.set(code, event.key);
		send({ type: "key", key: event.key, down: true });
	}

	/**
	 * Types a character as itself: pressed as a key, it lands where a US keyboard has it, and AltGr+Q arrives as 2.
	 * False for a key that types nothing and for a shortcut.
	 */
	type(event: KeyPress & { altKey: boolean; ctrlKey: boolean; getModifierState: (key: "AltGraph") => boolean }, send: SendInput): boolean {
		if (event.key === "CapsLock") return true;
		if ([...event.key].length !== 1 || event.metaKey) return false;
		if (!event.getModifierState("AltGraph") && (event.ctrlKey || (event.altKey && !isMacPlatform()))) return false;
		this.text(event.key, send);
		return true;
	}

	/** Types text with the held modifiers up, so they don't change it. */
	text(text: string, send: SendInput): void {
		const held = [...this.pressed.values()].filter((key) => MODIFIER_KEYS.has(key));
		for (const key of held) send({ type: "key", key, down: false });
		send({ type: "paste", text });
		for (const key of held) send({ type: "key", key, down: true });
	}

	up(event: KeyPress, send: SendInput): void {
		const code = event.code || event.key;
		const key = this.pressed.get(code);
		if (key === undefined) return;
		this.pressed.delete(code);
		send({ type: "key", key, down: false });
		// macOS swallows the key-up of any key pressed while Cmd is held.
		if (key !== "Meta") return;
		for (const [heldCode, heldKey] of this.pressed) {
			if (MODIFIER_KEYS.has(heldKey)) continue;
			this.pressed.delete(heldCode);
			send({ type: "key", key: heldKey, down: false });
		}
	}

	release(send: SendInput): void {
		for (const key of this.pressed.values()) send({ type: "key", key, down: false });
		this.pressed.clear();
	}

	forget(): void {
		this.pressed.clear();
	}
}

/** Where on the shown screen a pointer event is, in the screen's own pixels. */
export function desktopPoint(canvas: HTMLCanvasElement | null, event: { clientX: number; clientY: number }, width: number, height: number): { x: number; y: number } {
	const rect = canvas?.getBoundingClientRect();
	if (!rect || rect.width <= 0 || rect.height <= 0) return { x: 0, y: 0 };
	const x = Math.round(((event.clientX - rect.left) / rect.width) * width);
	const y = Math.round(((event.clientY - rect.top) / rect.height) * height);
	return { x: Math.max(0, Math.min(width - 1, x)), y: Math.max(0, Math.min(height - 1, y)) };
}
